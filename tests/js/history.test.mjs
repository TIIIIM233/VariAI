import test from "node:test";
import assert from "node:assert/strict";
import {
  HISTORY_LIMIT,
  captureSnapshot,
  createHistory,
  moveRedoToUndo,
  popUndo,
  pushRedo,
  pushUndo,
  pushUndoCoalesced,
  rebaseTopAfter,
  resetHistory,
  restoreSnapshot,
  sameSnapshot,
  serverDocOf,
  topRedo,
  topUndo,
  undoNeedsPut,
  validateRedo,
  validateUndo,
} from "../../src/vari_ai/app/static/history.mjs";

// --- fixtures --------------------------------------------------------------

function makeDoc() {
  return {
    version: 2,
    variables: { rootVar: { dtype: "float", shape: [1] } },
    modules: {
      modA: { op: "add", inputs: { a: null }, outputs: { out: null } },
      sub1: {
        variables: { innerVar: { dtype: "int", shape: [] } },
        modules: {
          innerMod: { op: "mul", inputs: {}, outputs: {} },
        },
      },
    },
  };
}

function draftKey(path, name) {
  return JSON.stringify([...path, name]);
}

function makeState(overrides = {}) {
  return {
    doc: overrides.doc || makeDoc(),
    drafts: overrides.drafts || new Set(),
    positions: overrides.positions || new Map(),
    originHints: overrides.originHints || new Map(),
    edgeStyles: overrides.edgeStyles || new Map(),
    bindings: overrides.bindings || [],
    // Page/session-only fields that captureSnapshot must ignore entirely:
    selection: [{ kind: "module", name: "modA" }],
    view: { zoom: 2, panX: 10, panY: 20 },
    path: ["sub1"],
    focus: "node-name",
  };
}

function snap(overrides = {}) {
  return captureSnapshot(makeState(overrides));
}

function pushEntry(history, { epoch = 0, path = [], label = "修改", before, after }) {
  const b = before || snap();
  const a = after || b;
  return pushUndo(history, { epoch, path, label, before: b, after: a });
}

// --- tests -----------------------------------------------------------------

test("test_history_caps_at_fifty_and_ignores_stale_epoch", () => {
  let h = createHistory();
  assert.equal(h.limit, HISTORY_LIMIT);
  assert.equal(h.limit, 50);
  assert.equal(h.epoch, 0);
  assert.deepEqual(h.entries, []);

  const s = snap();
  for (let i = 0; i < 55; i += 1) {
    h = pushUndo(h, { epoch: 0, path: [], label: "op" + i, before: s, after: s });
  }
  assert.equal(h.entries.length, 50);
  assert.equal(h.entries[0].label, "op5");
  assert.equal(h.entries[49].label, "op54");

  // An entry from an old epoch is ignored without mutating the history.
  const stale = pushUndo(h, { epoch: 99, path: [], label: "stale", before: s, after: s });
  assert.equal(stale, h);
  assert.equal(h.entries.length, 50);

  // Reset bumps the epoch and clears the stack.
  const reset = resetHistory(h);
  assert.equal(reset.epoch, 1);
  assert.deepEqual(reset.entries, []);
  assert.equal(reset.limit, 50);

  // In-flight completion from the old epoch cannot enter the reset history.
  const late = pushUndo(reset, { epoch: 0, path: [], label: "late", before: s, after: s });
  assert.equal(late, reset);
  assert.equal(reset.entries.length, 0);

  // Current-epoch entries are still accepted.
  const accepted = pushUndo(reset, { epoch: 1, path: [], label: "new", before: s, after: s });
  assert.equal(accepted.entries.length, 1);

  // The original history was never mutated by push/reset.
  assert.equal(h.entries.length, 50);
  assert.equal(h.epoch, 0);
});

test("test_snapshot_deep_copies_and_ignores_selection_view_focus", () => {
  const doc = makeDoc();
  const drafts = new Set([draftKey([], "draft1")]);
  const positions = new Map([["z", { x: 9, y: 9 }], ["a", { x: 1, y: 2 }]]);
  const originHints = new Map([["h2", { moduleName: "B" }], ["h1", { moduleName: "A" }]]);
  const state = makeState({
    doc,
    drafts,
    positions,
    originHints,
    bindings: [{ id: "b1", version: 1 }],
  });
  const a = captureSnapshot(state);

  // Mutate every input after capture; the snapshot must be a detached copy.
  doc.variables.rootVar.dtype = "int";
  doc.modules.modA.op = "changed";
  drafts.add(draftKey([], "draft2"));
  positions.set("a", { x: 999, y: 999 });
  positions.set("new", { x: 0, y: 0 });
  originHints.clear();
  state.selection.push({ kind: "variable", name: "x" });
  state.view.zoom = 0.5;
  state.path = [];

  assert.equal(a.doc.variables.rootVar.dtype, "float");
  assert.equal(a.doc.modules.modA.op, "add");
  assert.deepEqual(a.drafts, [draftKey([], "draft1")]);
  assert.equal(a.positions.length, 2);
  assert.equal(a.positions[0][0], "a");
  assert.deepEqual(a.positions[0][1], { x: 1, y: 2 });
  assert.equal(a.positions[1][0], "z");
  assert.equal(a.originHints[0][0], "h1");
  assert.equal(a.originHints[1][0], "h2");
  assert.ok(a.bindingsKey.includes("b1"));

  // Selection / view / path / focus are not part of the snapshot.
  for (const key of ["selection", "view", "path", "focus"]) {
    assert.equal(Object.hasOwn(a, key), false, key);
  }

  // Map/Set insertion order does not affect the stable fingerprint.
  const positions2 = new Map([["a", { x: 1, y: 2 }], ["z", { x: 9, y: 9 }]]);
  const hints2 = new Map([["h1", { moduleName: "A" }], ["h2", { moduleName: "B" }]]);
  const b = snap({
    doc: makeDoc(),
    drafts: new Set([draftKey([], "draft1")]),
    positions: positions2,
    originHints: hints2,
    bindings: [{ id: "b1", version: 1 }],
  });
  assert.ok(sameSnapshot(a, b));

  // restoreSnapshot returns detached Set/Map and never restores bindings.
  const restored = restoreSnapshot(a);
  assert.ok(restored.drafts instanceof Set);
  assert.ok(restored.positions instanceof Map);
  assert.ok(restored.originHints instanceof Map);
  assert.equal(restored.drafts.size, 1);
  assert.equal(restored.positions.get("a").x, 1);
  restored.drafts.add("x");
  restored.positions.set("a", { x: 50, y: 50 });
  assert.equal(a.drafts.length, 1);
  assert.equal(a.positions[0][1].x, 1);
  assert.equal(Object.hasOwn(restored, "bindings"), false);
  assert.equal(Object.hasOwn(restored, "bindingsKey"), false);
});

test("test_rebase_after_save_keeps_history_and_updates_top_after", () => {
  const before = snap({ doc: makeDoc() });
  const editedDoc = makeDoc();
  editedDoc.modules.modA.op = "sub";
  const after = snap({ doc: editedDoc });

  let h = createHistory();
  h = pushUndo(h, { epoch: 0, path: [], label: "改算子", before, after });
  assert.equal(h.entries.length, 1);

  // Before save, a server-normalized canonical current differs from top.after,
  // so validation would be stale.
  const canonicalDoc = JSON.parse(JSON.stringify(editedDoc));
  canonicalDoc.modules.modA.outputs.out = "float"; // server inferred a shape
  const canonical = snap({ doc: canonicalDoc });
  assert.equal(validateUndo(h, canonical, {}).code, "stale");

  // Save rebases only the top after-snapshot; no step is added or removed.
  const rebased = rebaseTopAfter(h, canonical);
  assert.equal(rebased.entries.length, 1);
  const top = topUndo(rebased);
  assert.equal(top.label, "改算子");
  assert.equal(top.epoch, 0);
  assert.equal(top.before, before);
  assert.ok(sameSnapshot(top.after, canonical));

  // Now the canonical current validates and undo still needs a PUT.
  const result = validateUndo(rebased, canonical, {});
  assert.equal(result.ok, true);
  assert.equal(result.needsPut, true);
  assert.equal(result.target, before);

  // Rebasing an empty history is a no-op that adds no step.
  const emptyRebased = rebaseTopAfter(createHistory(), canonical);
  assert.deepEqual(emptyRebased.entries, []);
});

test("test_validate_rejects_busy_locked_stale_missing_and_epoch", () => {
  const before = snap({ doc: makeDoc() });
  const editedDoc = makeDoc();
  editedDoc.modules.modA.op = "x";
  const after = snap({ doc: editedDoc });

  let h = createHistory();
  h = pushUndo(h, { epoch: 0, path: [], label: "编辑", before, after });
  const current = after;

  let r = validateUndo(h, current, { busy: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, "blocked");

  r = validateUndo(h, current, { locked: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, "blocked");

  const epochHistory = { ...h, epoch: 5 };
  r = validateUndo(epochHistory, current, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "epoch");

  const other = snap({ doc: makeDoc() });
  r = validateUndo(h, other, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "stale");

  // Recorded scope path no longer exists in the target snapshot.
  const gone = snap({ doc: makeDoc() });
  let missingHistory = createHistory();
  missingHistory = pushUndo(missingHistory, {
    epoch: 0, path: ["gone"], label: "旧操作", before: gone, after: gone,
  });
  r = validateUndo(missingHistory, gone, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "missing");
  assert.equal(missingHistory.entries.length, 1);

  r = validateUndo(createHistory(), current, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "empty");

  const malformed = { limit: 50, epoch: 0, entries: [{ epoch: 0, path: [] }] };
  r = validateUndo(malformed, current, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "invalid");

  r = validateUndo(null, current, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "invalid");

  // Failures never pop or mutate; once busy clears the same top is retryable.
  assert.equal(h.entries.length, 1);
  const retry = validateUndo(h, current, { busy: false, locked: false });
  assert.equal(retry.ok, true);
  assert.equal(retry.entry, h.entries[0]);
  assert.equal(retry.target, before);
  assert.equal(retry.needsPut, true);
});

test("test_draft_undo_needs_no_put_and_promotion_needs_put", () => {
  const rootDraft = draftKey([], "draft1");

  // Draft create: the draft exists only locally and is stripped from the PUT doc.
  const beforeCreate = snap({ doc: makeDoc(), drafts: new Set() });
  const docWithDraft = makeDoc();
  docWithDraft.modules.draft1 = { op: "add", inputs: {}, outputs: {} };
  const afterCreate = snap({ doc: docWithDraft, drafts: new Set([rootDraft]) });
  assert.equal(undoNeedsPut(beforeCreate, afterCreate), false);
  const stripped = serverDocOf(afterCreate);
  assert.equal(Object.hasOwn(stripped.modules, "draft1"), false);
  assert.ok(Object.hasOwn(stripped.modules, "modA"));

  // Draft-only edit/wire/delete stay local: stripping drafts makes both equal.
  assert.equal(undoNeedsPut(afterCreate, afterCreate), false);

  // Nested draft path is stripped inside the subgraph scope.
  const nestedDraft = draftKey(["sub1"], "innerDraft");
  const docNested = makeDoc();
  docNested.modules.sub1.modules.innerDraft = { op: "mul", inputs: {}, outputs: {} };
  const afterNested = snap({ doc: docNested, drafts: new Set([nestedDraft]) });
  const beforeNested = snap({ doc: makeDoc(), drafts: new Set() });
  assert.equal(undoNeedsPut(beforeNested, afterNested), false);
  const strippedNested = serverDocOf(afterNested);
  assert.equal(Object.hasOwn(strippedNested.modules.sub1.modules, "innerDraft"), false);
  assert.ok(Object.hasOwn(strippedNested.modules.sub1.modules, "innerMod"));

  // Promotion: a local draft became a real wired server module.
  const beforePromoteDoc = makeDoc();
  beforePromoteDoc.modules.draft1 = { op: "add", inputs: {}, outputs: {} };
  const beforePromote = snap({
    doc: beforePromoteDoc,
    drafts: new Set([rootDraft]),
  });
  const afterPromoteDoc = makeDoc();
  afterPromoteDoc.modules.draft1 = {
    op: "add", inputs: { a: "rootVar" }, outputs: {},
  };
  const afterPromote = snap({ doc: afterPromoteDoc, drafts: new Set() });
  assert.equal(undoNeedsPut(beforePromote, afterPromote), true);
  // The PUT target is the non-draft document: the promoted draft is absent.
  const targetServer = serverDocOf(beforePromote);
  assert.equal(Object.hasOwn(targetServer.modules, "draft1"), false);
  // The current server document still carries the real module.
  const currentServer = serverDocOf(afterPromote);
  assert.ok(Object.hasOwn(currentServer.modules, "draft1"));

  // A normal real-document edit also needs a PUT.
  const realBefore = snap({ doc: makeDoc() });
  const realAfterDoc = makeDoc();
  realAfterDoc.modules.modA.op = "sub";
  const realAfter = snap({ doc: realAfterDoc });
  assert.equal(undoNeedsPut(realBefore, realAfter), true);
});

test("test_scope_paths_and_after_snapshot_prevent_wrong_graph_rollback", () => {
  const subBefore = snap({ doc: makeDoc() });
  const subAfterDoc = makeDoc();
  subAfterDoc.modules.sub1.variables.innerVar.dtype = "float";
  const subAfter = snap({ doc: subAfterDoc });

  let h = createHistory();
  h = pushUndo(h, {
    epoch: 0, path: ["sub1"], label: "子图内修改变量", before: subBefore, after: subAfter,
  });

  // Global stack records the nested path; validation does not filter by the
  // currently drilled scope and returns the recorded path/target.
  let r = validateUndo(h, subAfter, {});
  assert.equal(r.ok, true);
  assert.deepEqual(r.entry.path, ["sub1"]);
  assert.equal(r.target, subBefore);
  assert.equal(h.entries.length, 1);

  // An old entry whose scope was removed cannot be restored.
  const gone = snap({ doc: makeDoc() });
  let hGone = createHistory();
  hGone = pushUndo(hGone, {
    epoch: 0, path: ["deletedSub"], label: "旧操作", before: gone, after: gone,
  });
  r = validateUndo(hGone, gone, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "missing");
  assert.equal(hGone.entries.length, 1);

  // A current document that is not the top after-snapshot is stale; no pop.
  const otherCurrent = snap({ doc: makeDoc() });
  r = validateUndo(h, otherCurrent, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "stale");
  assert.equal(h.entries.length, 1);
  assert.equal(topUndo(h).label, "子图内修改变量");
});

test("test_binding_change_or_reset_are_hard_boundaries_and_failed_undo_keeps_entry", () => {
  const doc0 = makeDoc();
  const before = snap({ doc: doc0, bindings: [{ id: "b1", version: 1 }] });
  const doc1 = makeDoc();
  doc1.modules.modA.op = "sub";
  const after = snap({ doc: doc1, bindings: [{ id: "b1", version: 1 }] });

  let h = createHistory();
  h = pushUndo(h, { epoch: 0, path: [], label: "编辑", before, after });
  assert.equal(validateUndo(h, after, {}).ok, true);

  // External binding change makes the current snapshot stale.
  const changedBindings = snap({ doc: doc1, bindings: [{ id: "b1", version: 2 }] });
  let r = validateUndo(h, changedBindings, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "stale");
  assert.equal(h.entries.length, 1);
  assert.equal(topUndo(h).label, "编辑");

  // Hard boundary reset clears and bumps the epoch; stale in-flight push ignored.
  const reset = resetHistory(h);
  assert.equal(reset.epoch, 1);
  assert.deepEqual(reset.entries, []);
  const late = pushUndo(reset, { epoch: 0, path: [], label: "迟到", before, after });
  assert.equal(late, reset);
  assert.equal(reset.entries.length, 0);

  // A blocked undo does not pop; it stays retryable against the unchanged current.
  let h2 = createHistory();
  h2 = pushUndo(h2, { epoch: 0, path: [], label: "可重试", before, after });
  const blocked = validateUndo(h2, after, { busy: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "blocked");
  assert.equal(h2.entries.length, 1);

  const retry = validateUndo(h2, after, { busy: false, locked: false });
  assert.equal(retry.ok, true);
  const popped = popUndo(h2);
  assert.equal(popped.entries.length, 0);
  assert.equal(h2.entries.length, 1); // popUndo is immutable
});

// --- draft field edit coalescing (task-148) --------------------------------

function draftFieldDoc(value) {
  const doc = makeDoc();
  doc.modules.d1 = { op: "add", inputs: {}, outputs: {}, axis: value };
  return doc;
}

function draftFieldSnap(value) {
  return snap({ doc: draftFieldDoc(value), drafts: new Set([draftKey([], "d1")]) });
}

function fieldEntry({ before, after, at, field = "axis", name = "d1", path = [], epoch = 0 }) {
  return {
    epoch, path, label: "编辑草稿参数", before, after, at,
    coalesce: { kind: "draft-field", path, name, field },
  };
}

test("test_coalesces_rapid_draft_field_edits_keeping_earliest_before", () => {
  let h = createHistory();
  const pre = draftFieldSnap("");
  h = pushUndo(h, { epoch: 0, path: [], label: "新建节点", before: snap(), after: pre });
  const s1 = draftFieldSnap("1");
  h = pushUndoCoalesced(h, fieldEntry({ before: pre, after: s1, at: 100 }), { windowMs: 200 });
  assert.equal(h.entries.length, 2);
  const s12 = draftFieldSnap("12");
  h = pushUndoCoalesced(h, fieldEntry({ before: s1, after: s12, at: 118 }), { windowMs: 200 });
  assert.equal(h.entries.length, 2, "rapid same-field edits merge into one step");
  const burst = h.entries[1];
  assert.equal(burst.before, pre, "earliest before snapshot is retained");
  assert.ok(sameSnapshot(burst.after, s12));
  assert.equal(burst.at, 118);
});

test("test_pause_beyond_window_opens_new_burst_then_merges_rapid_keys", () => {
  let h = createHistory();
  const pre = draftFieldSnap("");
  h = pushUndo(h, { epoch: 0, path: [], label: "新建节点", before: snap(), after: pre });
  const s1 = draftFieldSnap("1");
  h = pushUndoCoalesced(h, fieldEntry({ before: pre, after: s1, at: 100 }), { windowMs: 200 });
  const s12 = draftFieldSnap("12");
  h = pushUndoCoalesced(h, fieldEntry({ before: s1, after: s12, at: 118 }), { windowMs: 200 });
  // 340ms pause, then "3": outside the 200ms window -> a new burst/step.
  const s123 = draftFieldSnap("123");
  h = pushUndoCoalesced(h, fieldEntry({ before: s12, after: s123, at: 460 }), { windowMs: 200 });
  assert.equal(h.entries.length, 3, "pause starts a separate step");
  // "4" 18ms later merges into the second burst.
  const s1234 = draftFieldSnap("1234");
  h = pushUndoCoalesced(h, fieldEntry({ before: s123, after: s1234, at: 478 }), { windowMs: 200 });
  assert.equal(h.entries.length, 3);
  assert.ok(sameSnapshot(h.entries[2].before, s12), "second burst starts from 12");
  assert.ok(sameSnapshot(h.entries[2].after, s1234));
});

test("test_different_field_or_module_key_does_not_coalesce", () => {
  let h = createHistory();
  const pre = draftFieldSnap("");
  const s1 = draftFieldSnap("1");
  h = pushUndoCoalesced(h, fieldEntry({ before: pre, after: s1, at: 100, field: "axis" }), { windowMs: 200 });
  const s1t = draftFieldSnap("1-t");
  h = pushUndoCoalesced(h, fieldEntry({ before: s1, after: s1t, at: 118, field: "title" }), { windowMs: 200 });
  assert.equal(h.entries.length, 2, "different field is a separate step");
  const s1o = draftFieldSnap("1-o");
  h = pushUndoCoalesced(h, fieldEntry({ before: s1t, after: s1o, at: 130, field: "axis", name: "other" }), { windowMs: 200 });
  assert.equal(h.entries.length, 3, "different module is a separate step");
});

test("test_broken_adjacency_does_not_coalesce_even_in_window", () => {
  let h = createHistory();
  const pre = draftFieldSnap("");
  const s1 = draftFieldSnap("1");
  h = pushUndoCoalesced(h, fieldEntry({ before: pre, after: s1, at: 100 }), { windowMs: 200 });
  // An intervening operation means the new before is not the top after.
  const s12 = draftFieldSnap("12");
  const s12x = draftFieldSnap("12x");
  h = pushUndoCoalesced(h, fieldEntry({ before: s12, after: s12x, at: 118 }), { windowMs: 200 });
  assert.equal(h.entries.length, 2, "strict after===before adjacency required");
});

test("test_revert_to_starting_value_drops_the_whole_burst", () => {
  let h = createHistory();
  const pre = draftFieldSnap("");
  h = pushUndo(h, { epoch: 0, path: [], label: "新建节点", before: snap(), after: pre });
  const s1 = draftFieldSnap("1");
  h = pushUndoCoalesced(h, fieldEntry({ before: pre, after: s1, at: 100 }), { windowMs: 200 });
  const s12 = draftFieldSnap("12");
  h = pushUndoCoalesced(h, fieldEntry({ before: s1, after: s12, at: 118 }), { windowMs: 200 });
  assert.equal(h.entries.length, 2);
  // Backspace to empty within the same burst: latest after equals earliest before.
  h = pushUndoCoalesced(h, fieldEntry({ before: s12, after: draftFieldSnap(""), at: 136 }), { windowMs: 200 });
  assert.equal(h.entries.length, 1, "net-zero burst is removed");
  assert.equal(h.entries[0].label, "新建节点");
});

test("test_coalesced_entry_stale_epoch_is_ignored", () => {
  const h = createHistory();
  const stale = fieldEntry({ before: draftFieldSnap(""), after: draftFieldSnap("1"), at: 1 });
  stale.epoch = 9;
  const ret = pushUndoCoalesced(h, stale, { windowMs: 200 });
  assert.equal(ret, h);
  assert.equal(h.entries.length, 0);
});

// --- edge style snapshots (task-154) ---------------------------------------

test("test_edge_styles_capture_restore_deep_copy_sort_and_default_empty", () => {
  const styleA = { mode: "straight", points: [] };
  const styleZ = { mode: "elbow", points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] };
  const edgeStyles = new Map([["z", styleZ], ["a", styleA]]);

  const a = snap({ edgeStyles });

  // Map becomes sorted, deep-cloned pairs; order is independent of insertion.
  assert.deepEqual(a.edgeStyles, [
    ["a", { mode: "straight", points: [] }],
    ["z", { mode: "elbow", points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }],
  ]);

  // Mutating the live Map or its style objects after capture cannot leak in.
  edgeStyles.get("a").mode = "curve";
  edgeStyles.set("new", { mode: "auto", points: [] });
  edgeStyles.clear();
  assert.equal(a.edgeStyles.length, 2);
  assert.equal(a.edgeStyles[0][0], "a");
  assert.equal(a.edgeStyles[0][1].mode, "straight");
  assert.equal(a.edgeStyles[1][0], "z");

  // restoreSnapshot returns a detached Map of cloned styles.
  const restored = restoreSnapshot(a);
  assert.ok(restored.edgeStyles instanceof Map);
  assert.equal(restored.edgeStyles.size, 2);
  assert.deepEqual(restored.edgeStyles.get("a"), { mode: "straight", points: [] });
  restored.edgeStyles.get("a").mode = "curve";
  restored.edgeStyles.set("x", { mode: "auto", points: [] });
  assert.equal(a.edgeStyles[0][1].mode, "straight");
  assert.equal(a.edgeStyles.length, 2);

  // Missing edge styles default to an empty captured array and restored Map.
  assert.deepEqual(captureSnapshot({}).edgeStyles, []);
  const emptyRestored = restoreSnapshot(captureSnapshot({}));
  assert.ok(emptyRestored.edgeStyles instanceof Map);
  assert.equal(emptyRestored.edgeStyles.size, 0);
  const legacyRestored = restoreSnapshot({
    doc: null,
    drafts: [],
    positions: [],
    originHints: [],
  });
  assert.ok(legacyRestored.edgeStyles instanceof Map);
  assert.equal(legacyRestored.edgeStyles.size, 0);

  // Reversing Map insertion order yields the same stable snapshot.
  const order1 = new Map([
    ["z", { mode: "elbow", points: [{ x: 1, y: 2 }] }],
    ["a", { mode: "straight", points: [] }],
  ]);
  const order2 = new Map([
    ["a", { mode: "straight", points: [] }],
    ["z", { mode: "elbow", points: [{ x: 1, y: 2 }] }],
  ]);
  assert.ok(sameSnapshot(snap({ edgeStyles: order1 }), snap({ edgeStyles: order2 })));
});

test("test_edge_style_edit_enters_history_without_server_put", () => {
  // Same v2 document; only the page-local edge style differs.
  const before = snap({
    doc: makeDoc(),
    edgeStyles: new Map([["e1", { mode: "straight", points: [] }]]),
  });
  const after = snap({
    doc: makeDoc(),
    edgeStyles: new Map([["e1", { mode: "curve", points: [{ x: 5, y: 6 }] }]]),
  });

  // The style change is a real snapshot difference, so it is not net-zero.
  assert.equal(sameSnapshot(before, after), false);

  // Edge styles are page-local: they never enter the PUT doc or require a PUT.
  assert.equal(undoNeedsPut(before, after), false);
  const serverBefore = serverDocOf(before);
  const serverAfter = serverDocOf(after);
  assert.deepEqual(serverAfter, serverBefore);
  assert.equal(Object.hasOwn(serverAfter, "edgeStyles"), false);

  // A coalesced push keeps the edge edit as one undo step (not net-zero).
  let h = createHistory();
  h = pushUndoCoalesced(
    h,
    { epoch: 0, path: [], label: "改连线线型", before, after },
    { windowMs: 200 },
  );
  assert.equal(h.entries.length, 1, "edge style edit must enter the undo stack");

  // Undo validates against the current after-snapshot and needs no server PUT.
  const result = validateUndo(h, after, {});
  assert.equal(result.ok, true);
  assert.equal(result.needsPut, false);
  assert.equal(result.target, before);

  // Restoring the target brings back the previous edge style as a detached Map.
  const restoredTarget = restoreSnapshot(result.target);
  assert.ok(restoredTarget.edgeStyles instanceof Map);
  assert.deepEqual(restoredTarget.edgeStyles.get("e1"), {
    mode: "straight",
    points: [],
  });
});

// --- bounded redo stack (task-170) ----------------------------------------

test("test_redo_is_bounded_symmetric_and_cleared_by_new_edit_or_reset", () => {
  const before = snap();
  const afterDoc = makeDoc();
  afterDoc.modules.modA.op = "sub";
  const after = snap({ doc: afterDoc });
  const entry = { epoch: 0, path: [], label: "改算子", before, after };

  let h = createHistory();
  h = pushUndo(h, entry);
  assert.deepEqual(h.redo, []);
  const undone = pushRedo(popUndo(h), entry);
  assert.equal(undone.entries.length, 0);
  assert.equal(undone.redo.length, 1);
  assert.equal(topRedo(undone), entry);
  assert.equal(topUndo(undone), null);

  // Symmetric success target: redo applies entry.after when current is entry.before.
  const result = validateRedo(undone, before, {});
  assert.equal(result.ok, true);
  assert.equal(result.entry, entry);
  assert.equal(result.target, after);
  assert.equal(result.needsPut, true);
  assert.equal(validateUndo(undone, before, {}).code, "empty");

  // Failures never pop or mutate anything.
  assert.equal(validateRedo(createHistory(), before, {}).code, "empty");
  assert.equal(validateRedo(null, before, {}).code, "invalid");
  assert.equal(validateRedo({ limit: 50, epoch: 0, redo: [{ epoch: 0 }] }, before, {}).code, "invalid");
  assert.equal(validateRedo(undone, before, { busy: true }).code, "blocked");
  assert.equal(validateRedo(undone, before, { locked: true }).code, "blocked");
  assert.equal(validateRedo({ ...undone, epoch: 7 }, before, {}).code, "epoch");
  assert.equal(validateRedo(undone, after, {}).code, "stale");
  const goneEntry = { ...entry, path: ["gone"] };
  const gone = pushRedo(createHistory(), goneEntry);
  assert.equal(validateRedo(gone, before, {}).code, "missing");
  assert.equal(undone.redo.length, 1);

  // Redo success pops the redo top and pushes it back on the undo stack.
  const redone = moveRedoToUndo(undone, entry);
  assert.equal(redone.redo.length, 0);
  assert.equal(redone.entries.length, 1);
  assert.equal(topUndo(redone), entry);
  assert.equal(validateUndo(redone, after, {}).ok, true);
  assert.equal(validateRedo(redone, after, {}).code, "empty");
  // A mismatched redo entry is not popped.
  assert.equal(moveRedoToUndo(undone, { ...entry, label: "other" }), undone);

  // A new edit clears redo; a hard reset clears both stacks and bumps epoch.
  const newEntry = { epoch: 0, path: [], label: "新编辑", before: after, after: snap({ doc: afterDoc }) };
  const edited = pushUndo(undone, newEntry);
  assert.equal(edited.redo.length, 0);
  assert.equal(edited.entries.length, 1);
  const reset = resetHistory(undone);
  assert.deepEqual(reset.entries, []);
  assert.deepEqual(reset.redo, []);
  assert.equal(reset.epoch, 1);

  // Bounded redo stack.
  let many = createHistory(3);
  for (let i = 0; i < 5; i += 1) {
    many = pushRedo(many, { ...entry, label: "redo" + i });
  }
  assert.equal(many.redo.length, 3);
  assert.equal(many.redo[0].label, "redo2");
  assert.equal(topRedo(many).label, "redo4");
});

test("test_redo_multistep_draft_local_and_save_normalization", () => {
  const u0 = snap();
  const d1 = makeDoc();
  d1.modules.modA.op = "sub";
  const u1 = snap({ doc: d1 });
  const d2 = makeDoc();
  d2.modules.modA.op = "mul";
  const u2 = snap({ doc: d2 });
  const e1 = { epoch: 0, path: [], label: "一", before: u0, after: u1 };
  const e2 = { epoch: 0, path: [], label: "二", before: u1, after: u2 };

  // Two undos stack redo so the next redo is the most recently undone step.
  let mh = pushUndo(pushUndo(createHistory(), e1), e2);
  const undone2 = pushRedo(popUndo(mh), e2);
  const undone1 = pushRedo(popUndo(undone2), e1);
  assert.deepEqual(undone1.redo.map((entry) => entry.label), ["二", "一"]);
  assert.equal(topRedo(undone1).label, "一");
  assert.equal(validateRedo(undone1, u0, {}).ok, true);
  assert.equal(validateRedo(undone1, u1, {}).code, "stale");

  // Save normalization on the canonical current keeps redo usable: both the
  // top undo after and the top redo before become the canonical snapshot.
  const canonicalDoc = makeDoc();
  canonicalDoc.modules.modA.op = "sub";
  canonicalDoc.modules.modA.outputs.inferred = "float";
  const canonical1 = snap({ doc: canonicalDoc });
  const rebased = rebaseTopAfter(undone2, canonical1);
  assert.equal(rebased.entries.length, 1);
  assert.equal(rebased.redo.length, 1);
  assert.ok(sameSnapshot(topUndo(rebased).after, canonical1));
  assert.ok(sameSnapshot(topRedo(rebased).before, canonical1));
  assert.equal(validateRedo(rebased, canonical1, {}).ok, true);
  const redone = moveRedoToUndo(rebased, topRedo(rebased));
  assert.equal(redone.redo.length, 0);
  assert.equal(validateUndo(redone, u2, {}).ok, true);
  assert.ok(sameSnapshot(topUndo(redone).after, u2));

  // Local-only draft redo requires no PUT and never leaks drafts into serverDocOf.
  const draftBefore = snap({ doc: makeDoc(), drafts: new Set() });
  const draftDoc = makeDoc();
  draftDoc.modules.draftX = { op: "add", inputs: {}, outputs: {} };
  const draftAfter = snap({ doc: draftDoc, drafts: new Set([draftKey([], "draftX")]) });
  const draftEntry = { epoch: 0, path: [], label: "新建节点", before: draftBefore, after: draftAfter };
  const dh = pushRedo(createHistory(), draftEntry);
  const draftRedo = validateRedo(dh, draftBefore, {});
  assert.equal(draftRedo.ok, true);
  assert.equal(draftRedo.needsPut, false);
  assert.equal(Object.hasOwn(serverDocOf(draftRedo.target).modules, "draftX"), false);

  // A net-zero coalesced edit keeps redo; a real new edit clears it.
  const pre = draftFieldSnap("");
  const s1 = draftFieldSnap("1");
  let zh = pushRedo(createHistory(), draftEntry);
  const netZero = {
    before: pre, after: pre, at: 100, epoch: 0, path: [], label: "编辑草稿参数",
    coalesce: { kind: "draft-field", path: [], name: "d1", field: "axis" },
  };
  zh = pushUndoCoalesced(zh, netZero, { windowMs: 200 });
  assert.equal(zh.redo.length, 1, "net-zero push keeps redo");
  zh = pushUndoCoalesced(zh, { ...netZero, after: s1 }, { windowMs: 200 });
  assert.equal(zh.redo.length, 0, "real new edit clears redo");
});
