import test from "node:test";
import assert from "node:assert/strict";
import {
  GROUP_DRAFT_HINT,
  emptySelection,
  groupSelectionInfo,
  itemInSelection,
  itemsInRect,
  normalizeSelection,
  pruneSelection,
  selectionKey,
  selectionSummary,
  singleSelection,
  soleSelection,
  toggleSelection,
} from "../../src/vari_ai/app/static/selection.mjs";

function frozen(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && Object.hasOwn(descriptor, "value")) {
        frozen(descriptor.value);
      }
    }
  }
  return value;
}

function sampleDoc() {
  return {
    version: 2,
    variables: {
      x: { dtype: "float32", shape: [2, 3] },
      y: { dtype: "float32" },
      shared: { dtype: "float32" },
    },
    modules: {
      alpha: { op: "add", inputs: ["x", "shared"], outputs: ["y"] },
      beta: { op: "relu", inputs: ["y"], outputs: ["z"] },
      block: {
        variables: { private: { dtype: "float32" } },
        modules: {
          inner: { op: "scale", inputs: ["private"], outputs: ["shared"] },
          nested: {
            variables: {},
            modules: { deep: { op: "keep", inputs: ["x"], outputs: ["y"] } },
          },
        },
      },
    },
  };
}

function rootItem(kind, name) {
  return { kind, path: [], name };
}

function nestedItem(kind, name, path = ["block"]) {
  return { kind, path: [...path], name };
}

test("test_selection_toggle_replaces_and_preserves_order", () => {
  const a = { kind: "module", path: [], name: "alpha" };
  const b = { kind: "variable", path: [], name: "x" };
  const c = { kind: "subgraph", path: ["block"], name: "block" };

  const emptyA = emptySelection();
  const emptyB = emptySelection();
  assert.deepEqual(emptyA, []);
  assert.notStrictEqual(emptyA, emptyB);

  const added = toggleSelection(frozen([]), frozen(a));
  assert.deepEqual(added, [a]);
  assert.notStrictEqual(added, a.path);
  assert.notStrictEqual(added[0], a);
  assert.notStrictEqual(added[0].path, a.path);

  const both = toggleSelection(added, b);
  assert.deepEqual(both, [a, b]);
  const withoutA = toggleSelection(both, a);
  assert.deepEqual(withoutA, [b]);
  assert.deepEqual(toggleSelection(withoutA, a), [b, a]);
  assert.deepEqual(both, [a, b], "toggle must not mutate its input");

  const duplicate = toggleSelection([a, { ...a, path: [] }, b], a);
  assert.deepEqual(duplicate, [b], "toggle removes every duplicate of the item");

  const single = singleSelection(b);
  assert.deepEqual(single, [b]);
  assert.notStrictEqual(single[0], b);
  assert.notStrictEqual(single[0].path, b.path);
  assert.deepEqual(singleSelection(null), []);
  assert.deepEqual(singleSelection(undefined), []);

  const rootSameName = { kind: "module", path: [], name: "x" };
  assert.equal(selectionKey(a), JSON.stringify(["module", "alpha"]));
  assert.equal(selectionKey(c), JSON.stringify(["subgraph", "block", "block"]));
  assert.equal(selectionKey(rootSameName), selectionKey({ kind: "module", name: "x" }));
  assert.notEqual(selectionKey(rootSameName), selectionKey(b));
  assert.equal(itemInSelection(both, { kind: "module", path: [], name: "alpha" }), true);
  assert.equal(itemInSelection(both, { kind: "module", path: ["block"], name: "alpha" }), false);
  assert.equal(itemInSelection(both, { kind: "subgraph", path: [], name: "alpha" }), false);
  assert.equal(itemInSelection(both, { kind: "module", path: [], name: "gamma" }), false);

  assert.equal(soleSelection([a], "module"), a);
  assert.equal(soleSelection([a], "variable"), null);
  assert.equal(soleSelection([a, b], "module"), null);
  assert.equal(soleSelection([], "module"), null);
  assert.equal(soleSelection([a], "subgraph"), null);
});

test("test_normalise_and_prune_drop_duplicates_stale_and_other_scope", () => {
  const doc = sampleDoc();
  const first = { kind: "module", path: [], name: "alpha" };
  const second = { kind: "variable", path: [], name: "y" };
  const originalPath = first.path;
  const normalized = normalizeSelection([
    first,
    { kind: "variable", path: [], name: "x" },
    { ...first, path: [] },
    second,
    { kind: "subgraph", path: ["block"], name: "block" },
  ]);
  assert.deepEqual(normalized, [
    first,
    rootItem("variable", "x"),
    second,
    { kind: "subgraph", path: ["block"], name: "block" },
  ]);
  assert.notStrictEqual(normalized[0].path, originalPath);
  normalized[0].path.push("mutated");
  assert.deepEqual(first.path, []);
  assert.deepEqual(normalizeSelection(null), []);

  const drafts = new Set([JSON.stringify(["alpha"])]);
  const selection = frozen([
    rootItem("module", "alpha"),
    rootItem("module", "alpha"),
    rootItem("module", "block"),
    rootItem("subgraph", "alpha"),
    rootItem("subgraph", "block"),
    rootItem("module", "missing"),
    rootItem("variable", "x"),
    rootItem("variable", "missing"),
    rootItem("variable", "private"),
    nestedItem("module", "alpha"),
    nestedItem("variable", "y", ["other"]),
    { kind: "topic", path: [], name: "alpha" },
  ]);
  const pruned = pruneSelection(selection, doc, [], drafts);
  assert.deepEqual(pruned, [
    rootItem("module", "alpha"),
    rootItem("subgraph", "block"),
    rootItem("variable", "x"),
  ]);
  assert.notStrictEqual(pruned[0].path, first.path);

  const nested = pruneSelection(frozen([
    nestedItem("module", "inner"),
    nestedItem("module", "alpha"),
    nestedItem("subgraph", "inner"),
    nestedItem("variable", "private"),
    nestedItem("variable", "x"),
    nestedItem("variable", "y"),
    nestedItem("subgraph", "nested"),
    nestedItem("module", "deep", ["block", "nested"]),
  ]), doc, ["block"], new Set());
  assert.deepEqual(nested, [
    nestedItem("module", "inner"),
    nestedItem("variable", "private"),
    nestedItem("variable", "x"),
    nestedItem("variable", "y"),
    nestedItem("subgraph", "nested"),
  ]);
  assert.deepEqual(pruneSelection(selection, null, [], drafts), []);
  assert.deepEqual(pruneSelection(selection, doc, ["missing"], drafts), []);
});

test("test_items_in_rect_requires_full_containment_for_nodes_subgraphs_and_variables", () => {
  const layout = {
    modules: [
      { name: "m1", kind: "module", x: 10, y: 10, w: 100, h: 40 },
      { name: "s1", kind: "subgraph", x: 130, y: 10, w: 140, h: 50 },
      { name: "m2", kind: "module", x: 300, y: 10, w: 100, h: 40 },
    ],
    variables: [
      { name: "v1", x: 20, y: 100, w: 80, h: 30 },
      { name: "v2", x: 200, y: 100, w: 80, h: 30 },
    ],
  };
  const rect = frozen({ x: 5, y: 5, w: 270, h: 180 });
  const path = ["block"];
  const items = itemsInRect(layout, rect, path);
  assert.deepEqual(items, [
    { kind: "module", path: ["block"], name: "m1" },
    { kind: "subgraph", path: ["block"], name: "s1" },
    { kind: "variable", path: ["block"], name: "v1" },
  ]);
  assert.notStrictEqual(items[0].path, path);
  path.push("mutated");
  assert.deepEqual(items[0].path, ["block"]);

  // A partially overlapped box is not selected.
  assert.deepEqual(
    itemsInRect(layout, { x: 10, y: 10, w: 50, h: 40 }, []),
    [],
  );
  // Boundaries are inclusive: an exact box contains the item.
  assert.deepEqual(
    itemsInRect(layout, { x: 10, y: 10, w: 100, h: 40 }, []).map((item) => item.name),
    ["m1"],
  );
  assert.deepEqual(
    itemsInRect(layout, { x: 130, y: 10, w: 140, h: 50 }, []).map((item) => item.name),
    ["s1"],
  );
  assert.deepEqual(
    itemsInRect(layout, { x: 20, y: 100, w: 80, h: 30 }, []).map((item) => item.name),
    ["v1"],
  );
  // Negative width/height are normalised, not treated as an empty rect.
  assert.deepEqual(
    itemsInRect(layout, { x: 275, y: 185, w: -270, h: -180 }, []),
    itemsInRect(layout, { x: 5, y: 5, w: 270, h: 180 }, []),
  );
  // Drafts are just module boxes at layout time; grouping filters them later.
  assert.deepEqual(
    itemsInRect(layout, rect, []).map((item) => item.name),
    ["m1", "s1", "v1"],
  );
  // Negative coordinates and zero-size rects behave.
  assert.deepEqual(itemsInRect(layout, { x: 0, y: 0, w: 0, h: 0 }, []), []);
  assert.deepEqual(itemsInRect(null, rect, []), []);
  assert.deepEqual(
    itemsInRect({ ...layout, modules: [{ name: "neg", kind: "module", x: -80, y: -50, w: 60, h: 30 }] },
      { x: -100, y: -70, w: 120, h: 70 }, []).map((item) => item.name),
    ["neg"],
  );
});

test("test_group_selection_info_excludes_drafts_and_non_leaf", () => {
  const doc = sampleDoc();
  const drafts = new Set([JSON.stringify(["alpha"])]);
  const info = groupSelectionInfo(frozen([
    rootItem("module", "beta"),
    rootItem("module", "alpha"),
    rootItem("subgraph", "block"),
    rootItem("variable", "x"),
  ]), doc, [], drafts);
  assert.deepEqual(info.names, ["beta"]);
  assert.deepEqual(info.draftNames, ["alpha"]);
  assert.equal(info.count, 2);
  assert.equal(info.hint, GROUP_DRAFT_HINT);
  assert.equal(GROUP_DRAFT_HINT, "框选范围内有草稿节点，请先完成连线后再建子图");

  const draftOnly = groupSelectionInfo([rootItem("module", "alpha")], doc, [], drafts);
  assert.deepEqual(draftOnly.names, []);
  assert.deepEqual(draftOnly.draftNames, ["alpha"]);
  assert.equal(draftOnly.count, 1);
  assert.equal(draftOnly.hint, GROUP_DRAFT_HINT);

  const nonLeaf = groupSelectionInfo([
    rootItem("module", "beta"),
    rootItem("subgraph", "block"),
    rootItem("variable", "x"),
  ], doc, [], drafts);
  assert.deepEqual(nonLeaf.names, ["beta"]);
  assert.deepEqual(nonLeaf.draftNames, []);
  assert.equal(nonLeaf.count, 1);
  assert.ok(nonLeaf.hint.length > 0);
  assert.notEqual(nonLeaf.hint, GROUP_DRAFT_HINT);

  const onlyNonLeaf = groupSelectionInfo([rootItem("variable", "x"), rootItem("subgraph", "block")], doc, [], drafts);
  assert.deepEqual(onlyNonLeaf.names, []);
  assert.deepEqual(onlyNonLeaf.draftNames, []);
  assert.equal(onlyNonLeaf.count, 0);
  assert.ok(onlyNonLeaf.hint.length > 0);

  const plain = groupSelectionInfo([
    rootItem("module", "beta"),
    rootItem("module", "alpha"),
  ], doc, [], new Set());
  assert.deepEqual(plain.names, ["beta", "alpha"]);
  assert.deepEqual(plain.draftNames, []);
  assert.equal(plain.count, 2);
  assert.equal(plain.hint, "");

  const nested = groupSelectionInfo([
    nestedItem("module", "inner"),
    rootItem("module", "beta"),
    nestedItem("subgraph", "nested"),
    nestedItem("module", "deep", ["block", "nested"]),
  ], doc, ["block"], new Set());
  assert.deepEqual(nested.names, ["inner"]);
  assert.equal(nested.count, 1);
  assert.ok(nested.hint.length > 0);

  const empty = groupSelectionInfo([], doc, [], drafts);
  assert.deepEqual(empty, { names: [], draftNames: [], count: 0, hint: "" });
  assert.deepEqual(groupSelectionInfo([rootItem("module", "alpha")], null, [], drafts), { names: [], draftNames: [], count: 0, hint: "" });
});

test("test_selection_summary_counts_each_kind", () => {
  assert.deepEqual(selectionSummary([]), { count: 0, module: 0, subgraph: 0, variable: 0 });
  assert.deepEqual(selectionSummary(frozen([
    rootItem("module", "alpha"),
    rootItem("module", "beta"),
    rootItem("subgraph", "block"),
    rootItem("variable", "x"),
    rootItem("module", "alpha"),
  ])), { count: 4, module: 2, subgraph: 1, variable: 1 });
  assert.deepEqual(selectionSummary([
    nestedItem("variable", "private"),
    nestedItem("subgraph", "nested"),
    nestedItem("subgraph", "inner"),
  ]), { count: 3, module: 0, subgraph: 2, variable: 1 });
  assert.deepEqual(selectionSummary(null), { count: 0, module: 0, subgraph: 0, variable: 0 });
});
