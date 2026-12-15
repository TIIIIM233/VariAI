import test from "node:test";
import assert from "node:assert/strict";
import {
  detailsOpenForSelection,
  panelMode,
  panelSummary,
  panelTitle,
  subgraphNameEnterAction,
} from "../../src/vari_ai/app/static/panel.mjs";

function item(kind, name, path = []) {
  return { kind, path: [...path], name };
}

test("test_details_open_only_for_nonempty_selection", () => {
  assert.equal(detailsOpenForSelection([]), false);
  assert.equal(detailsOpenForSelection(null), false);
  assert.equal(detailsOpenForSelection(undefined), false);
  assert.equal(detailsOpenForSelection("nope"), false);
  assert.equal(detailsOpenForSelection([item("module", "scale")]), true);
  assert.equal(detailsOpenForSelection([item("variable", "x"), item("module", "scale")]), true);
  // Frozen input: the helper only reads and never mutates the selection.
  const selection = Object.freeze([Object.freeze(item("subgraph", "block"))]);
  assert.equal(detailsOpenForSelection(selection), true);
});

test("test_panel_mode_covers_closed_overview_single_kinds_and_multi", () => {
  const variable = [item("variable", "x")];
  assert.equal(panelMode(false, variable), "closed");
  assert.equal(panelMode(undefined, variable), "closed");
  assert.equal(panelMode("true", variable), "closed");
  assert.equal(panelMode(true, []), "overview");
  assert.equal(panelMode(true, null), "overview");
  assert.equal(panelMode(true, undefined), "overview");
  assert.equal(panelMode(true, "nope"), "overview");
  assert.equal(panelMode(true, [item("variable", "x")]), "variable");
  assert.equal(panelMode(true, [item("module", "scale")]), "module");
  assert.equal(panelMode(true, [item("subgraph", "block")]), "subgraph");
  assert.equal(panelMode(true, [item("module", "a"), item("variable", "x")]), "multi");
  assert.equal(panelMode(true, [item("module", "a"), item("subgraph", "b")]), "multi");
  // Malformed items never throw and never open an edit form for an unknown kind.
  assert.equal(panelMode(true, [{ name: "x" }]), "overview");
  assert.equal(panelMode(true, [{ kind: "bogus", name: "x" }]), "overview");
  assert.equal(panelMode(true, [null]), "overview");
  assert.equal(panelMode(true, [item("module", "a"), null]), "multi");
  assert.equal(panelMode(true, [item("variable", "x"), item("module", "a")]), "multi");
});

test("test_panel_title_names_single_and_multi", () => {
  assert.equal(panelTitle("closed", [item("module", "scale")]), "");
  assert.equal(panelTitle("overview", []), "创建与导入");
  assert.equal(panelTitle("variable", [item("variable", "x")]), "变量 · x");
  assert.equal(panelTitle("module", [item("module", "scale")]), "节点 · scale");
  assert.equal(panelTitle("subgraph", [item("subgraph", "block")]), "子图 · block");
  assert.equal(panelTitle("multi", [item("module", "a"), item("module", "b")]), "已选 2 项");
  assert.equal(panelTitle("multi", [item("module", "a"), item("variable", "x"), item("subgraph", "b")]), "已选 3 项");
  // Titles stay readable when a name is missing instead of printing undefined.
  assert.equal(panelTitle("variable", [item("variable", "")]), "变量");
  assert.equal(panelTitle("module", [{ kind: "module" }]), "节点");
  assert.equal(panelTitle("multi", []), "已选 0 项");
  assert.equal(panelTitle("module", []), "创建与导入");
});

test("test_panel_summary_counts_and_draft_hint_independent_of_dom", () => {
  const empty = panelSummary([]);
  assert.equal(empty.text, "未选择");
  assert.deepEqual(empty.counts, { count: 0, module: 0, subgraph: 0, variable: 0 });
  assert.equal(empty.draftHint, undefined);

  const one = panelSummary([item("module", "scale")]);
  assert.equal(one.text, "已选 1 项：1 个节点");
  assert.deepEqual(one.counts, { count: 1, module: 1, subgraph: 0, variable: 0 });

  const oneVariable = panelSummary([item("variable", "x")]);
  assert.equal(oneVariable.text, "已选 1 项：1 个变量");

  const many = panelSummary([
    item("module", "a"),
    item("module", "b"),
    item("subgraph", "block"),
    item("variable", "x"),
  ]);
  assert.equal(many.text, "已选 4 项：2 个节点 · 1 个子图 · 1 个变量");
  assert.deepEqual(many.counts, { count: 4, module: 2, subgraph: 1, variable: 1 });
  assert.equal(many.draftHint, undefined);

  const hint = "框选范围内有草稿节点，请先完成连线后再建子图";
  const withHint = panelSummary([item("module", "draft")], hint);
  assert.equal(withHint.text, "已选 1 项：1 个节点");
  assert.equal(withHint.draftHint, hint);
  // Draft items marked by callers also surface the shared hint; no DOM involved.
  const marked = panelSummary([{ ...item("module", "draft"), draft: true }]);
  assert.equal(marked.text, "已选 1 项：1 个节点");
  assert.equal(typeof marked.draftHint, "string");
  assert.ok(marked.draftHint.includes("草稿"));
  assert.equal(panelSummary(null).text, "未选择");
});

test("test_subgraph_name_enter_resolves_by_mode_and_guards_ime_repeat", () => {
  const base = {
    key: "Enter", composing: false, keyCode: 13, repeat: false,
    addDisabled: false, groupDisabled: false, busy: false,
  };
  // Only the no-selection overview creates a blank subgraph.
  assert.equal(subgraphNameEnterAction({ ...base, mode: "overview" }), "create");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "overview", addDisabled: false, groupDisabled: true }), "create");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "overview", addDisabled: true }), "none");
  // Single-module and multi selection run the visible group action, not create.
  assert.equal(subgraphNameEnterAction({ ...base, mode: "module" }), "group");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "multi" }), "group");
  // A disabled group button is inert: no blank subgraph fallback and no request.
  assert.equal(subgraphNameEnterAction({ ...base, mode: "multi", groupDisabled: true }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "module", groupDisabled: true }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "multi", addDisabled: true }), "group");
  for (const mode of ["variable", "subgraph", "closed", "other", ""]) {
    assert.equal(subgraphNameEnterAction({ ...base, mode }), "none", mode);
  }
  // IME composition (isComposing or keyCode 229), held repeats, other keys and
  // a busy document never trigger an action.
  assert.equal(subgraphNameEnterAction({ ...base, mode: "overview", composing: true }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "multi", composing: true }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "overview", keyCode: 229 }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "module", keyCode: 229 }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "overview", repeat: true }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "multi", repeat: true }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "overview", key: "a" }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "overview", busy: true }), "none");
  assert.equal(subgraphNameEnterAction({ ...base, mode: "multi", busy: true }), "none");
  assert.equal(subgraphNameEnterAction(), "none");
});
