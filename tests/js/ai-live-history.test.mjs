import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as docNS from "../../src/vari_ai/app/static/doc.mjs";
import * as selectionNS from "../../src/vari_ai/app/static/selection.mjs";
import * as historyNS from "../../src/vari_ai/app/static/history.mjs";
import { migrateLayout } from "../../src/vari_ai/app/static/ai-live.mjs";
import {
  captureLayoutSnapshot,
  captureSnapshot,
  createHistory,
  isAiInsertEntry,
  moveRedoToUndo,
  popUndo,
  pushRedo,
  pushUndo,
  rebaseTopAfter,
  restoreLayoutSnapshot,
  topRedo,
  topUndo,
} from "../../src/vari_ai/app/static/history.mjs";

// Focused pure tests for the page-held half of AI insert history: an opaque
// native handle plus the before/after layout pairs. Doc+bindings snapshots
// stay with the native host and must never appear in a page history entry.

function layoutFixture() {
  return {
    positions: new Map([
      ["[\"b\"]", { x: 30, y: 40 }],
      ["[\"a\"]", { x: 10, y: 20 }],
    ]),
    edgeStyles: new Map([
      ["edge-z", { mode: "elbow" }],
      ["edge-a", { mode: "curve" }],
    ]),
  };
}

function aiEntry(epoch = 0, handle = "opaque-handle-1") {
  return {
    epoch,
    kind: "ai-insert",
    label: "AI 插入",
    path: ["block"],
    handle,
    beforeLayout: captureLayoutSnapshot(layoutFixture()),
    afterLayout: captureLayoutSnapshot({
      positions: new Map([["[\"block\"]", { x: 90, y: 80 }]]),
      edgeStyles: new Map(),
    }),
  };
}

function normalSnap(tag) {
  return captureSnapshot({
    doc: { version: 2, variables: {}, modules: { [tag]: { op: "Scale", inputs: [], outputs: [] } } },
    drafts: new Set(),
    positions: new Map([["[\"m\"]", { x: 1, y: 2 }]]),
    edgeStyles: new Map(),
    bindings: [],
  });
}

function normalEntry(epoch, tag) {
  return { epoch, path: [], label: "编辑", before: normalSnap(tag + "-b"), after: normalSnap(tag + "-a") };
}

test("captureLayoutSnapshot clones and sorts layout maps without reading canvas state", () => {
  const source = {
    ...layoutFixture(),
    doc: { modules: { shouldNeverAppear: {} } },
    drafts: new Set([JSON.stringify(["draft"])]),
    selection: [{ kind: "module", name: "m" }],
    view: { zoom: 2, panX: 9, panY: 8 },
    path: ["block"],
    bindings: [{ instanceId: "native-only" }],
  };
  const captured = captureLayoutSnapshot(source);
  assert.deepEqual(Object.keys(captured).sort(), ["edgeStyles", "positions"]);
  assert.deepEqual(captured.positions, [
    ["[\"a\"]", { x: 10, y: 20 }],
    ["[\"b\"]", { x: 30, y: 40 }],
  ]);
  assert.deepEqual(captured.edgeStyles, [
    ["edge-a", { mode: "curve" }],
    ["edge-z", { mode: "elbow" }],
  ]);
  assert.equal(JSON.stringify(captured).includes("shouldNeverAppear"), false);
  assert.equal(JSON.stringify(captured).includes("native-only"), false);
  // Deep clone in both directions: later edits cannot leak into the capture.
  source.positions.get("[\"a\"]").x = 999;
  assert.equal(captured.positions[0][1].x, 10);
  captured.positions[1][1].y = 777;
  assert.equal(source.positions.get("[\"b\"]").y, 40);
  // Empty/missing input is total and yields empty layout halves.
  assert.deepEqual(captureLayoutSnapshot(null), { positions: [], edgeStyles: [] });
  assert.deepEqual(captureLayoutSnapshot({}), { positions: [], edgeStyles: [] });

  const restored = restoreLayoutSnapshot(captured);
  assert.ok(restored.positions instanceof Map);
  assert.ok(restored.edgeStyles instanceof Map);
  assert.equal(restored.positions.get("[\"a\"]").x, 10);
  assert.equal(restored.edgeStyles.get("edge-z").mode, "elbow");
  assert.deepEqual(Object.keys(restored).sort(), ["edgeStyles", "positions"]);
  restored.positions.get("[\"a\"]").x = 5;
  assert.equal(captured.positions[0][1].x, 10);
  const empty = restoreLayoutSnapshot(null);
  assert.equal(empty.positions.size, 0);
  assert.equal(empty.edgeStyles.size, 0);
});

test("isAiInsertEntry accepts only the opaque-handle AI insert shape", () => {
  assert.equal(isAiInsertEntry({ kind: "ai-insert", handle: "h-1" }), true);
  assert.equal(isAiInsertEntry({ kind: "ai-insert", handle: "h-1", epoch: 0, path: [] }), true);
  assert.equal(isAiInsertEntry({ kind: "ai-insert", handle: "" }), false);
  assert.equal(isAiInsertEntry({ kind: "ai-insert" }), false);
  assert.equal(isAiInsertEntry({ kind: "ai-insert", handle: 7 }), false);
  assert.equal(isAiInsertEntry({ kind: "edit", handle: "h-1" }), false);
  assert.equal(isAiInsertEntry(normalEntry(0, "x")), false);
  assert.equal(isAiInsertEntry(null), false);
  assert.equal(isAiInsertEntry("ai-insert"), false);
});

test("AI insert entry stays a handle+layouts entry through push, undo and redo", () => {
  const ai = aiEntry(0, "opaque-second");
  const first = normalEntry(0, "first");
  const h = pushUndo(pushUndo(createHistory(), first), ai);
  assert.equal(topUndo(h), ai);
  assert.equal(h.entries.length, 2);
  assert.equal(h.entries[0], first, "prior history is preserved before the AI insert");
  assert.equal(Object.hasOwn(ai, "before"), false, "no page-side doc snapshot");
  assert.equal(Object.hasOwn(ai, "after"), false, "no page-side doc snapshot");
  assert.deepEqual(Object.keys(ai).sort(), [
    "afterLayout", "beforeLayout", "epoch", "handle", "kind", "label", "path",
  ]);
  assert.equal(JSON.stringify(ai).includes("native-only"), false);

  // Undo: pop the AI entry onto redo; rebase must touch only the normal
  // neighbour's after-snapshot and leave the AI entry free of doc snapshots.
  const undone = pushRedo(popUndo(h), ai);
  assert.equal(undone.entries.length, 1);
  assert.equal(undone.entries[0], first);
  assert.equal(topRedo(undone), ai);
  const canonicalUndo = normalSnap("after-undo");
  const rebasedUndo = rebaseTopAfter(undone, canonicalUndo);
  assert.equal(rebasedUndo.entries[0].after, canonicalUndo);
  assert.equal(rebasedUndo.redo[0], ai);
  assert.deepEqual(Object.keys(rebasedUndo.redo[0]).sort(), Object.keys(ai).sort());

  // Redo: move the AI entry back onto undo; rebase must not attach a full
  // after-snapshot to it (only the opaque handle and the two layouts exist).
  const redone = moveRedoToUndo(rebasedUndo, ai);
  assert.equal(redone.entries[1], ai);
  assert.equal(redone.redo.length, 0);
  const canonicalRedo = normalSnap("after-redo");
  const rebasedRedo = rebaseTopAfter(redone, canonicalRedo);
  assert.equal(rebasedRedo.entries[1], ai);
  assert.deepEqual(Object.keys(rebasedRedo.entries[1]).sort(), Object.keys(ai).sort());
  assert.equal(Object.hasOwn(rebasedRedo.entries[1], "after"), false);
});

test("an AI insert after undo is a fork: redo clears, prior entries remain", () => {
  const first = normalEntry(0, "first");
  const second = aiEntry(0, "opaque-1");
  let h = pushUndo(pushUndo(createHistory(), first), second);
  h = pushRedo(popUndo(h), second);
  assert.equal(topRedo(h), second);
  const branch = normalEntry(0, "branch");
  const forked = pushUndo(h, branch);
  assert.equal(forked.redo.length, 0, "a new edit after undo clears the redo stack");
  assert.equal(forked.entries.length, 2);
  assert.equal(forked.entries[0], first);
  assert.equal(forked.entries[1], branch);
});

test("AI insert entries obey the epoch boundary and the history limit", () => {
  const h = createHistory();
  const ai = aiEntry(0, "opaque-1");
  const stale = pushUndo(h, aiEntry(99, "opaque-stale"));
  assert.equal(stale, h, "a stale-epoch AI entry is ignored");
  let full = h;
  for (let i = 0; i < 60; i += 1) {
    full = pushUndo(full, normalEntry(0, "n" + i));
  }
  full = pushUndo(full, ai);
  assert.equal(full.entries.length, 50);
  assert.equal(full.entries[49], ai);
});

// --- real app glue harness -------------------------------------------------

const APP_SOURCE = readFileSync(
  new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url), "utf8",
);
const APP_FUNCTIONS = [
  "cloneDoc",
  "samePath",
  "aiMapToPlain", "aiPlainToMap", "aiPrefixPath", "aiMapPath", "aiNearestLivePath",
  "aiApplyMovePath", "aiApplyMoveItem",
  "aiRenamedVariableName", "aiSameSelection", "aiTextEntryControl", "aiControlVisible",
  "aiUncommittedInput",
  "aiPendingState", "aiCanvasSnapshot",
  "aiWriteBlockReason", "aiCanWrite", "aiExclusive", "aiAdoptPayload", "aiConvergeAfterAi",
  "aiApplyEdit", "aiApplyInsert", "aiApplyTrusted", "aiRestoreErrorMessage", "restoreAiInsert",
  "documentBusy", "isDirty", "busyMessage", "canvasGestureActive",
  "adoptShapes", "adoptSubgraphs", "shapeTable", "scopeTable",
  "draftRefsFrom", "withoutDrafts", "withDrafts", "markServerChanged",
  "undoSnapshot", "recordUndo", "resetUndo", "undoHistory", "redoHistory",
];

function appFunctionText(name) {
  const at = APP_SOURCE.indexOf("function " + name + "(");
  assert.notEqual(at, -1, "app.mjs must define " + name);
  const start = at >= 6 && APP_SOURCE.slice(at - 6, at) === "async " ? at - 6 : at;
  let end = APP_SOURCE.indexOf("\n}\n", at);
  let endLen = 3;
  if (end === -1) {
    end = APP_SOURCE.indexOf("\n}\r\n", at);
    endLen = 4;
  }
  assert.notEqual(end, -1, "unterminated app.mjs function " + name);
  return APP_SOURCE.slice(start, end + endLen);
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const dkey = (path, name) => JSON.stringify([...path, name]);

function baseDoc() {
  const doc = docNS.emptyDoc();
  docNS.addVariable(doc, [], "x", { dtype: "float32" });
  docNS.addVariable(doc, [], "y", { dtype: "float32" });
  docNS.addModule(doc, [], "a", "Scale", ["x"], ["y"], {});
  return doc;
}

function scopeDoc() {
  const doc = docNS.emptyDoc();
  docNS.addVariable(doc, [], "x", { dtype: "float32" });
  docNS.addSubgraph(doc, [], "block");
  docNS.addVariable(doc, ["block"], "inner", { dtype: "float32" });
  docNS.addModule(doc, ["block"], "m", "Scale", ["inner"], [], {});
  docNS.addSubgraph(doc, [], "gone");
  docNS.addVariable(doc, ["gone"], "gx", { dtype: "float32" });
  docNS.addModule(doc, ["gone"], "gm", "Scale", ["gx"], [], {});
  return doc;
}

function makeState(doc) {
  return {
    doc,
    shapes: {}, scopeShapes: {}, ops: [], path: [], selection: [], pendingOp: "",
    docVersion: 1, drafts: new Set(), fieldTimer: null, fieldPromise: null,
    fieldSaving: false, fieldQueued: false, fieldPending: false,
    putInFlight: 0, putKind: null, aiApplying: false, aiRestoring: false,
    dirty: false, savedAt: null, saving: false, serverVersion: 0,
    pendingJump: null, varSaving: false, fieldTarget: null, editBase: null,
    putChain: Promise.resolve(), wireDrag: null, pointerDrag: null,
    marqueeDrag: null, panDrag: null, paletteDrag: null, paletteSuppressClick: false,
    expandedSubgraphs: new Set(), previewRawLayout: false, releasePending: false,
    ignorePortClick: false, positions: new Map(), edgeStyles: new Map(),
    layoutSavedKey: "", layoutWarning: "", frame: { x: 3, y: 4, w: 5, h: 6 },
    front: [], clipboard: null, view: { zoom: 1.5, panX: 7, panY: 8 },
    spaceHeld: false, panSuppressClick: false, bindings: [],
    library: { available: false, modules: [], warning: null },
    originHints: new Map(), history: historyNS.createHistory(),
    arrowHold: null, nudge: null, pendingDrop: null, detailsOpen: false,
    groupDetailsOpen: false, metaSaving: false, portStage: null,
    portStageSubmitting: false,
  };
}

function makeHarness(doc) {
  const calls = {
    render: 0, errors: [], renderUndo: 0, renderBusy: 0, renderHeader: 0,
    putKinds: [], putBodies: [], restores: [], selectionSources: [], edgeClears: 0,
  };
  const ctl = {
    dialog: false, edgeActive: false, locked: false, putMode: "accept", restore: null,
  };
  const state = makeState(doc || baseDoc());
  const graphCache = { signature: "initial" };
  const edgeEditor = { clear() { calls.edgeClears += 1; } };
  const dom = {
    body: { tagName: "BODY" },
    activeElement: null,
    getElementById: () => null,
  };
  ctl.selectedModule = null;
  ctl.selectedVariable = null;
  ctl.nextSubgraphName = "group_1";
  const aiLive = {
    restore(handle, direction, epoch) {
      calls.restores.push({ handle, direction, epoch });
      return Promise.resolve(
        ctl.restore ? ctl.restore(handle, direction, epoch) : { ok: false, status: "stale", errors: [] },
      );
    },
  };
  const env = {
    state, aiLive, calls, ctl, graphCache, edgeEditor, document: dom,
    paletteBodyPress: false,
    nudgeScheduler: null,
    selectedModule: () => ctl.selectedModule,
    selectedVariable: () => ctl.selectedVariable,
    nextSubgraphName: () => ctl.nextSubgraphName,
    formatShape: docNS.formatShape,
    anyDialogOpen: () => ctl.dialog,
    edgeActive: () => ctl.edgeActive,
    isLockedView: () => ctl.locked,
    clearArrowHold: () => {},
    cancelPortStage: () => {},
    render: () => { calls.render += 1; },
    renderErrors: (errors) => { calls.errors.push(errors); },
    renderUndo: () => { calls.renderUndo += 1; },
    renderBusy: () => { calls.renderBusy += 1; },
    renderHeader: () => { calls.renderHeader += 1; },
    applySelectionState: (items, source) => {
      calls.selectionSources.push(source);
      state.selection = selectionNS.normalizeSelection(items);
    },
    putModel: async (makeBody, kind) => {
      calls.putKinds.push(kind);
      if (ctl.putMode === "reject") {
        return { ok: false, errors: [{ path: "", message: "服务器拒绝" }] };
      }
      const body = makeBody();
      calls.putBodies.push(body);
      state.serverVersion += 1;
      state.dirty = true;
      state.savedAt = null;
      return {
        ok: true,
        doc: clone(body),
        shapes: clone(state.shapes || {}),
        scope_shapes: clone(state.scopeShapes || {}),
        errors: [],
        subgraphs: { bindings: clone(state.bindings || []), warnings: [] },
      };
    },
    accepted: (payload) => Boolean(payload && payload.ok === true && payload.doc),
    issue: (path, message) => ({ path, message }),
    messageOf: (error) => (error instanceof Error ? error.message : String(error)),
    withModules: docNS.withModules,
    withoutModules: docNS.withoutModules,
    getScope: docNS.getScope,
    visibleVariables: docNS.visibleVariables,
    declaresVariable: docNS.declaresVariable,
    normalizeSelection: selectionNS.normalizeSelection,
    selectionKey: selectionNS.selectionKey,
    pruneSelection: selectionNS.pruneSelection,
    captureSnapshot: historyNS.captureSnapshot,
    captureLayoutSnapshot: historyNS.captureLayoutSnapshot,
    createHistory: historyNS.createHistory,
    isAiInsertEntry: historyNS.isAiInsertEntry,
    moveRedoToUndo: historyNS.moveRedoToUndo,
    popRedo: historyNS.popRedo,
    popUndo: historyNS.popUndo,
    pushRedo: historyNS.pushRedo,
    pushUndo: historyNS.pushUndo,
    pushUndoCoalesced: historyNS.pushUndoCoalesced,
    rebaseTopAfter: historyNS.rebaseTopAfter,
    resetHistory: historyNS.resetHistory,
    restoreLayoutSnapshot: historyNS.restoreLayoutSnapshot,
    restoreSnapshot: historyNS.restoreSnapshot,
    sameSnapshot: historyNS.sameSnapshot,
    serverDocOf: historyNS.serverDocOf,
    topRedo: historyNS.topRedo,
    topUndo: historyNS.topUndo,
    validateRedo: historyNS.validateRedo,
    validateUndo: historyNS.validateUndo,
  };
  const names = Object.keys(env);
  const bundle = APP_FUNCTIONS.map(appFunctionText).join("\n");
  const factory = new Function(...names, bundle + "\nreturn {" + APP_FUNCTIONS.join(", ") + "};");
  const api = factory(...names.map((name) => env[name]));
  return { api, state, ctl, calls, env, graphCache, edgeEditor, aiLive, dom };
}

function payloadOf(doc, bindings, shapes) {
  return {
    ok: true,
    doc,
    shapes: shapes || {},
    scope_shapes: {},
    errors: [],
    subgraphs: { bindings: bindings || [], warnings: [] },
  };
}

test("aiCanvasSnapshot: drafts-stripped doc, plain layout, epoch, busy/pending/dirty", () => {
  const h = makeHarness(baseDoc());
  h.state.drafts.add(dkey([], "draftNode"));
  h.state.doc.modules.draftNode = { op: "Scale", inputs: [], outputs: [] };
  h.state.positions.set("[\"a\"]", { x: 1, y: 2 });
  h.state.edgeStyles.set("edge-a", { mode: "elbow" });
  h.state.dirty = true;
  h.state.history.epoch = 3;
  h.state.shapes = { x: ["B"], y: ["B"] };
  h.state.scopeShapes = { "": { y: ["B"] } };
  h.state.bindings = [{ instanceId: "b1" }];

  const snap = h.api.aiCanvasSnapshot();
  assert.equal(Object.hasOwn(snap.doc.modules, "draftNode"), false, "snapshot doc never carries drafts");
  assert.deepEqual(snap.drafts, [dkey([], "draftNode")]);
  assert.equal(Object.hasOwn(snap.doc.modules, "a"), true);
  assert.deepEqual(snap.layout, {
    positions: { "[\"a\"]": { x: 1, y: 2 } },
    edgeStyles: { "edge-a": { mode: "elbow" } },
  });
  assert.deepEqual(snap.shapes, { x: ["B"], y: ["B"] });
  assert.deepEqual(snap.scope_shapes, { "": { y: ["B"] } });
  assert.deepEqual(snap.bindings, [{ instanceId: "b1" }]);
  assert.equal(snap.epoch, 3);
  assert.equal(snap.busy, false);
  assert.equal(snap.dirty, true);
  assert.ok(snap.pending && snap.pending.reasons.includes("drafts"));
  const blocked = h.api.aiCanWrite();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, "busy");
  assert.ok(blocked.errors.length > 0);

  // Changing the snapshot's cloned layout must never mutate the live Maps.
  snap.layout.positions["[\"a\"]"].x = 99;
  assert.equal(h.state.positions.get("[\"a\"]").x, 1);

  h.state.drafts.clear();
  delete h.state.doc.modules.draftNode;
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
  const idle = h.api.aiCanvasSnapshot();
  assert.equal(idle.pending, null);
  assert.deepEqual(idle.drafts, []);
});

test("aiCanWrite: pending human work and lock checks all return busy", () => {
  const h = makeHarness(baseDoc());
  const reasons = [];
  h.state.editBase = { doc: h.state.doc, drafts: new Set() };
  reasons.push(h.api.aiCanWrite());
  assert.equal(reasons[0].ok, false);
  assert.equal(reasons[0].status, "busy");
  assert.ok(h.api.aiCanvasSnapshot().pending.reasons.includes("field"));
  h.state.editBase = null;

  h.state.portStage = { name: "a" };
  reasons.push(h.api.aiCanWrite());
  h.state.portStage = null;

  h.ctl.dialog = true;
  reasons.push(h.api.aiCanWrite());
  assert.ok(h.api.aiCanvasSnapshot().pending.reasons.includes("dialog"));
  h.ctl.dialog = false;

  h.state.wireDrag = { name: "x" };
  reasons.push(h.api.aiCanWrite());
  h.state.wireDrag = null;

  h.state.pendingDrop = { item: {} };
  reasons.push(h.api.aiCanWrite());
  h.state.pendingDrop = null;

  h.ctl.locked = true;
  const locked = h.api.aiCanWrite();
  assert.equal(locked.ok, false);
  assert.ok(locked.errors[0].message.includes("锁定"));
  reasons.push(locked);
  h.ctl.locked = false;

  for (const result of reasons) {
    assert.equal(result.ok, false);
    assert.equal(result.status, "busy");
  }
  h.state.editBase = null;
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
});

test("aiExclusive: blocks human input synchronously, waits for putChain, passes tx.undo", async () => {
  const h = makeHarness(baseDoc());
  h.state.path = ["block"];
  let release;
  h.state.putChain = new Promise((resolve) => { release = resolve; });
  const order = [];
  const run = h.api.aiExclusive(async (tx) => {
    order.push("work");
    assert.equal(h.api.documentBusy(), true);
    return { ok: true, undo: tx.undo };
  });
  assert.equal(h.state.aiApplying, true, "busy flag is set synchronously");
  assert.equal(h.api.documentBusy(), true);
  assert.equal(order.length, 0, "work waits for the prior putChain");
  const duplicate = await h.api.aiExclusive(async () => order.push("second"));
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.status, "busy");
  assert.deepEqual(order, []);

  release();
  const result = await run;
  assert.equal(result.ok, true);
  assert.deepEqual(order, ["work"]);
  assert.deepEqual(result.undo.path, ["block"]);
  assert.equal(result.undo.epoch, 0);
  assert.ok(result.undo.before.doc);
  assert.equal(h.state.aiApplying, false);
  assert.equal(h.api.documentBusy(), false);
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
});

test("AI edit glue: adopt doc + full layout, one AI 编辑 undo step, then undo/redo work", async () => {
  const h = makeHarness(baseDoc());
  h.state.positions.set("[\"a\"]", { x: 1, y: 2 });
  h.state.selection = [{ kind: "module", path: [], name: "a" }];
  const frame = h.state.frame;
  const view = h.state.view;
  const candidate = clone(h.state.doc);
  docNS.addVariable(candidate, [], "z", { dtype: "float32" });
  const layout = {
    positions: { "[\"a\"]": { x: 9, y: 8 } },
    edgeStyles: { "edge-x": { mode: "elbow" } },
  };
  let applied;
  await h.api.aiExclusive(async (tx) => {
    assert.equal(h.api.documentBusy(), true, "human input is blocked while applying");
    applied = h.api.aiApplyEdit({
      payload: payloadOf(candidate, [], { x: ["B"], y: ["B"], z: [] }),
      layout,
      undo: tx.undo,
      renames: { paths: [], variables: [] },
    });
    return applied;
  });

  assert.equal(applied.ok, true);
  assert.equal(h.calls.putKinds.length, 0, "AI apply must not PUT or save anything");
  assert.equal(Object.hasOwn(h.state.doc.variables, "z"), true);
  assert.deepEqual(h.state.shapes, { x: ["B"], y: ["B"], z: [] });
  assert.deepEqual([...h.state.positions.entries()], [["[\"a\"]", { x: 9, y: 8 }]]);
  assert.deepEqual([...h.state.edgeStyles.entries()], [["edge-x", { mode: "elbow" }]]);
  assert.equal(h.state.dirty, true, "AI edit marks the canvas unsaved, never saved");
  assert.equal(h.state.savedAt, null);
  assert.equal(h.state.frame, frame, "camera frame is untouched");
  assert.equal(h.state.view, view, "viewport zoom/pan is untouched");
  assert.deepEqual(h.state.selection, [{ kind: "module", path: [], name: "a" }]);
  assert.equal(h.api.documentBusy(), false);

  assert.equal(h.state.history.entries.length, 1);
  const entry = h.state.history.entries[0];
  assert.equal(entry.label, "AI 编辑");
  assert.deepEqual(entry.path, []);
  assert.deepEqual(entry.beforePath, []);
  assert.deepEqual(entry.afterPath, []);
  assert.equal(entry.coalesce, undefined, "a whole AI plan is exactly one uncoalesced step");
  assert.equal(Object.hasOwn(entry.before.doc.variables, "z"), false);
  assert.equal(Object.hasOwn(entry.after.doc.variables, "z"), true);
  assert.ok(historyNS.sameSnapshot(entry.after, h.api.undoSnapshot()));

  await h.api.undoHistory();
  assert.deepEqual(h.calls.putKinds, ["undo"]);
  assert.equal(Object.hasOwn(h.state.doc.variables, "z"), false);
  assert.deepEqual([...h.state.positions.entries()], [["[\"a\"]", { x: 1, y: 2 }]]);
  assert.equal(h.state.edgeStyles.size, 0);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 1);
  assert.equal(h.state.dirty, true);
  assert.deepEqual(h.state.selection, []);

  await h.api.redoHistory();
  assert.deepEqual(h.calls.putKinds, ["undo", "redo"]);
  assert.equal(Object.hasOwn(h.state.doc.variables, "z"), true);
  assert.deepEqual([...h.state.positions.entries()], [["[\"a\"]", { x: 9, y: 8 }]]);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
});

test("AI edit rename: path and selection follow; beforePath/afterPath let redo succeed", async () => {
  const h = makeHarness(scopeDoc());
  h.state.path = ["block"];
  h.state.selection = [
    { kind: "variable", path: ["block"], name: "inner" },
    { kind: "module", path: ["block"], name: "m" },
  ];
  const frame = h.state.frame;
  const view = h.state.view;
  h.state.positions.set(dkey(["block"], "m"), { x: 1, y: 2 });

  const candidate = clone(h.state.doc);
  candidate.modules.renamed = candidate.modules.block;
  delete candidate.modules.block;
  const renamed = candidate.modules.renamed;
  renamed.variables.inner2 = renamed.variables.inner;
  delete renamed.variables.inner;
  renamed.modules.m.inputs = ["inner2"];
  const layout = {
    positions: { [dkey(["renamed"], "m")]: { x: 11, y: 12 } },
    edgeStyles: {},
  };
  const renames = {
    paths: [{ from: ["block"], to: ["renamed"] }],
    variables: [{ scope: ["block"], name: "inner", to: "inner2" }],
  };
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: payloadOf(candidate), layout, undo: tx.undo, renames,
  }));

  assert.deepEqual(h.state.path, ["renamed"]);
  assert.deepEqual(h.state.selection, [
    { kind: "variable", path: ["renamed"], name: "inner2" },
    { kind: "module", path: ["renamed"], name: "m" },
  ]);
  assert.equal(h.state.frame, frame, "rename never resets the camera");
  assert.equal(h.state.view, view);
  assert.deepEqual([...h.state.positions.keys()], [dkey(["renamed"], "m")]);
  const entry = h.state.history.entries[0];
  assert.deepEqual(entry.beforePath, ["block"]);
  assert.deepEqual(entry.afterPath, ["renamed"]);

  await h.api.undoHistory();
  assert.deepEqual(h.state.path, ["block"], "undo returns to the original scope name");
  assert.equal(Object.hasOwn(h.state.doc.modules, "block"), true);
  assert.equal(Object.hasOwn(h.state.doc.modules, "renamed"), false);
  assert.deepEqual([...h.state.positions.keys()], [dkey(["block"], "m")]);

  await h.api.redoHistory();
  assert.deepEqual(h.state.path, ["renamed"], "redo uses the post-rename scope, not the stale name");
  assert.equal(Object.hasOwn(h.state.doc.modules, "renamed"), true);
  assert.deepEqual([...h.state.positions.keys()], [dkey(["renamed"], "m")]);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
});

test("AI edit deleting the current scope: fall back to the nearest live ancestor, then undo/redo", async () => {
  const h = makeHarness(scopeDoc());
  h.state.path = ["gone"];
  h.state.selection = [{ kind: "module", path: ["gone"], name: "gm" }];
  const frame = h.state.frame;
  const view = h.state.view;
  const candidate = clone(h.state.doc);
  delete candidate.modules.gone;
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: payloadOf(candidate),
    layout: { positions: { [dkey([], "a")]: { x: 5, y: 6 } }, edgeStyles: {} },
    undo: tx.undo,
    renames: { paths: [], variables: [] },
  }));

  assert.deepEqual(h.state.path, [], "deleted scope falls back to the closest live ancestor");
  assert.deepEqual(h.state.selection, [], "selection inside the deleted scope is pruned");
  assert.equal(h.state.frame, frame);
  assert.equal(h.state.view, view);
  const entry = h.state.history.entries[0];
  assert.deepEqual(entry.beforePath, ["gone"]);
  assert.deepEqual(entry.afterPath, []);

  await h.api.undoHistory();
  assert.deepEqual(h.state.path, ["gone"], "undo restores the deleted scope path");
  assert.equal(Object.hasOwn(h.state.doc.modules, "gone"), true);
  await h.api.redoHistory();
  assert.deepEqual(h.state.path, [], "redo lands on the converged live ancestor");
  assert.equal(Object.hasOwn(h.state.doc.modules, "gone"), false);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
});

function seedAiInsert(h) {
  h.state.positions.set(dkey([], "a"), { x: 1, y: 1 });
  h.state.selection = [{ kind: "module", path: [], name: "a" }];
  const beforeDoc = clone(h.state.doc);
  const afterDoc = clone(h.state.doc);
  docNS.addSubgraph(afterDoc, [], "inst");
  docNS.addVariable(afterDoc, ["inst"], "iv", { dtype: "float32" });
  const binding = { path: [], name: "inst", instanceId: "inst-7", version: "1.0.0", definitionDigest: "d1" };
  const beforePayload = payloadOf(beforeDoc, [], {});
  const afterPayload = payloadOf(afterDoc, [binding], {});
  const layoutAfter = {
    positions: { [dkey([], "a")]: { x: 1, y: 1 }, [dkey([], "inst")]: { x: 40, y: 50 } },
    edgeStyles: {},
  };
  return { beforeDoc, afterDoc, binding, beforePayload, afterPayload, layoutAfter };
}

test("AI insert glue: prior history kept, handle+layouts only, native restore undo/redo, then prior undo", async () => {
  const h = makeHarness(baseDoc());
  const firstSnap = h.api.undoSnapshot();
  const edited = clone(h.state.doc);
  docNS.addVariable(edited, [], "w", { dtype: "float32" });
  h.state.doc = edited;
  h.api.recordUndo("人工编辑", firstSnap, [], 0);
  assert.equal(h.state.history.entries.length, 1);

  const seed = seedAiInsert(h);
  h.ctl.enabled = false; // the toggle being off never hides an existing handle
  let applied;
  await h.api.aiExclusive(async (tx) => {
    applied = h.api.aiApplyInsert({
      payload: seed.afterPayload,
      layout: seed.layoutAfter,
      undo: tx.undo,
      handle: "opaque-insert-1",
      renames: null,
    });
    return applied;
  });
  assert.equal(applied.ok, true);
  assert.equal(h.calls.putKinds.length, 0, "insert apply never PUTs/saves");
  assert.equal(h.state.history.entries.length, 2, "history before the AI insert is preserved");
  assert.equal(h.state.history.entries[0].label, "人工编辑");
  const entry = h.state.history.entries[1];
  assert.deepEqual(Object.keys(entry).sort(), [
    "afterLayout", "beforeLayout", "epoch", "handle", "kind", "label", "path",
  ]);
  assert.equal(entry.kind, "ai-insert");
  assert.equal(entry.handle, "opaque-insert-1");
  assert.equal(entry.label, "AI 插入");
  assert.equal(entry.epoch, 0);
  assert.deepEqual(entry.beforeLayout.positions, [[dkey([], "a"), { x: 1, y: 1 }]]);
  assert.deepEqual(entry.afterLayout.positions, [
    [dkey([], "a"), { x: 1, y: 1 }],
    [dkey([], "inst"), { x: 40, y: 50 }],
  ]);
  assert.equal(Object.hasOwn(entry, "before"), false, "native owns the doc snapshot");
  assert.equal(Object.hasOwn(entry, "after"), false);
  assert.equal(JSON.stringify(entry).includes("inst-7"), false, "no binding snapshot on the page");
  assert.deepEqual(h.state.bindings, [seed.binding]);
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), true);
  assert.ok(h.state.positions.has(dkey([], "inst")));
  assert.equal(h.state.dirty, true);

  h.ctl.restore = (handle, direction) => (
    direction === "undo"
      ? { ok: true, payload: seed.beforePayload }
      : { ok: true, payload: seed.afterPayload }
  );

  await h.api.undoHistory();
  assert.deepEqual(h.calls.restores, [{ handle: "opaque-insert-1", direction: "undo", epoch: 0 }]);
  assert.equal(h.calls.putKinds.length, 0, "trusted insert undo uses history/restore, never a PUT");
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), false);
  assert.deepEqual(h.state.bindings, []);
  assert.deepEqual([...h.state.positions.entries()], [[dkey([], "a"), { x: 1, y: 1 }]]);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 1);
  assert.equal(h.state.history.redo[0], entry);
  assert.ok(historyNS.sameSnapshot(h.state.history.entries[0].after, h.api.undoSnapshot()));
  assert.equal(h.state.dirty, true);

  // The earlier human step is now on top and undoes through the normal PUT path.
  await h.api.undoHistory();
  assert.deepEqual(h.calls.putKinds, ["undo"]);
  assert.equal(Object.hasOwn(h.state.doc.variables, "w"), false);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 2);

  await h.api.redoHistory();
  assert.deepEqual(h.calls.putKinds, ["undo", "redo"]);
  assert.equal(Object.hasOwn(h.state.doc.variables, "w"), true);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 1);

  // Redo of the AI insert asks the native host for the after snapshot by handle.
  await h.api.redoHistory();
  assert.deepEqual(h.calls.restores[1], {
    handle: "opaque-insert-1", direction: "redo", epoch: 0,
  });
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), true);
  assert.deepEqual(h.state.bindings, [seed.binding]);
  assert.deepEqual(
    [...h.state.positions.keys()].sort(),
    [dkey([], "a"), dkey([], "inst")].sort(),
  );
  assert.equal(h.state.history.entries.length, 2);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.state.history.entries[1].handle, "opaque-insert-1");
  assert.equal(h.calls.errors.flat().length, 0);
});

test("AI insert restore failures: stale retires the entry, busy keeps it, busy/locked guards skip restore", async () => {
  let h = makeHarness(baseDoc());
  const seed = seedAiInsert(h);
  await h.api.aiExclusive(async (tx) => h.api.aiApplyInsert({
    payload: seed.afterPayload, layout: seed.layoutAfter, undo: tx.undo,
    handle: "opaque-insert-1", renames: null,
  }));
  const docAfter = clone(h.state.doc);

  // Human work pending: the AI insert undo must wait, not call restore.
  h.state.editBase = { doc: h.state.doc, drafts: new Set() };
  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 0);
  assert.equal(h.state.history.entries.length, 1);
  assert.ok(h.calls.errors.flat().some((item) => item && item.message));
  h.state.editBase = null;

  // Locked view: also blocked without touching the handle.
  h.ctl.locked = true;
  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 0);
  assert.equal(h.state.history.entries.length, 1);
  h.ctl.locked = false;

  // Native busy is transient: keep the entry for a later retry.
  h.ctl.restore = () => ({ ok: false, status: "busy", errors: [{ message: "稍后再试" }] });
  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 1);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.deepEqual(clone(h.state.doc), docAfter, "failed restore leaves the canvas unchanged");

  // Native stale means the handle can never match again: retire it, zero change.
  h.ctl.restore = () => ({ ok: false, status: "stale", errors: [{ message: "句柄已失效" }] });
  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 2);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 0);
  assert.deepEqual(clone(h.state.doc), docAfter, "stale restore still changes nothing");
  assert.ok(h.calls.errors.flat().some((item) => item.message.includes("句柄已失效")));
  assert.equal(h.calls.putKinds.length, 0);

  // Retried undo after the stale entry is gone does not replay the handle.
  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 2);

  // A fresh AI insert still undoes when the native snapshot is available.
  h = makeHarness(baseDoc());
  const seed2 = seedAiInsert(h);
  await h.api.aiExclusive(async (tx) => h.api.aiApplyInsert({
    payload: seed2.afterPayload, layout: seed2.layoutAfter, undo: tx.undo,
    handle: "opaque-insert-2", renames: null,
  }));
  h.ctl.restore = () => ({ ok: true, payload: seed2.beforePayload });
  await h.api.undoHistory();
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), false);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 1);
});

test("AI insert undo inside the inserted subgraph falls back to the live ancestor, keeping camera", async () => {
  const h = makeHarness(baseDoc());
  const seed = seedAiInsert(h);
  const frame = h.state.frame;
  const view = h.state.view;
  await h.api.aiExclusive(async (tx) => h.api.aiApplyInsert({
    payload: seed.afterPayload, layout: seed.layoutAfter, undo: tx.undo,
    handle: "opaque-inside", renames: null,
  }));
  h.state.path = ["inst"];
  h.state.selection = [{ kind: "variable", path: ["inst"], name: "iv" }];
  h.ctl.restore = (handle, direction) => (direction === "undo"
    ? { ok: true, payload: seed.beforePayload }
    : { ok: true, payload: seed.afterPayload });

  await h.api.undoHistory();
  assert.deepEqual(h.state.path, [], "deleted inserted scope falls back to its live ancestor");
  assert.deepEqual(h.state.selection, [], "selection inside the removed subgraph is pruned");
  assert.equal(h.state.frame, frame);
  assert.equal(h.state.view, view);
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), false);

  await h.api.redoHistory();
  assert.deepEqual(h.state.path, [], "redo does not yank the camera into the reinserted subgraph");
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), true);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
});

test("uncommitted text entries block AI writes before render can wipe them", () => {
  const h = makeHarness(baseDoc());
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });

  // A focused text-entry control (including contenteditable) is pending input.
  h.dom.activeElement = { tagName: "INPUT", type: "text", value: "typing" };
  let gate = h.api.aiCanWrite();
  assert.equal(gate.ok, false);
  assert.equal(gate.status, "busy");
  assert.ok(gate.errors[0].message.includes("未提交"));
  assert.ok(h.api.aiCanvasSnapshot().pending.reasons.includes("input"));
  h.dom.activeElement = { tagName: "DIV", isContentEditable: true };
  assert.equal(h.api.aiCanWrite().ok, false);
  h.dom.activeElement = { tagName: "INPUT", type: "checkbox" };
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
  h.dom.activeElement = h.dom.body;
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });

  // Local typed text in the inspector that differs from the committed value.
  const controls = {};
  h.dom.getElementById = (id) => controls[id] || null;
  controls["node-name"] = { value: "typed-but-not-created" };
  h.ctl.selectedModule = { name: "a", node: { op: "Scale" } };
  gate = h.api.aiCanWrite();
  assert.equal(gate.ok, false);
  assert.ok(h.api.aiCanvasSnapshot().pending.reasons.includes("input"));
  controls["node-name"].value = "a";
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
  delete controls["node-name"];

  h.state.selection = [{ kind: "variable", path: [], name: "x" }];
  h.ctl.selectedVariable = { name: "x", body: h.state.doc.variables.x };
  controls["var-dtype"] = { value: "float64" };
  assert.equal(h.api.aiCanWrite().ok, false);
  controls["var-dtype"].value = "float32";
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
  delete controls["var-dtype"];

  controls["var-new-name"] = { value: "renamed" };
  assert.equal(h.api.aiCanWrite().ok, false);
  delete controls["var-new-name"];

  controls["new-var-name"] = { value: "fresh" };
  assert.equal(h.api.aiCanWrite().ok, false);
  delete controls["new-var-name"];

  h.ctl.nextSubgraphName = "group_1";
  controls["subgraph-name"] = { value: "my-group" };
  assert.equal(h.api.aiCanWrite().ok, false);
  controls["subgraph-name"].value = "group_1";
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
  delete controls["subgraph-name"];

  controls["meta-editor-apply"] = { disabled: false };
  assert.equal(h.api.aiCanWrite().ok, false);
  controls["meta-editor-apply"].disabled = true;
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });

  // A hidden or stale control cannot block AI: after closing the details panel
  // node-name keeps the old module text, but offsetParent is null.
  delete controls["meta-editor-apply"];
  h.ctl.selectedModule = null;
  controls["node-name"] = { value: "old-selection", offsetParent: null };
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
  controls["node-name"].offsetParent = {};
  assert.equal(h.api.aiCanWrite().ok, false);
});

test("aiExclusive does not report its own aiApplying as busy to the controller", async () => {
  const h = makeHarness(baseDoc());
  let inside = null;
  await h.api.aiExclusive(async () => {
    inside = {
      humanBusy: h.api.documentBusy(),
      gate: h.api.aiCanWrite(),
      snapshot: h.api.aiCanvasSnapshot(),
    };
    return { ok: true };
  });
  assert.equal(inside.humanBusy, true, "human mutations stay blocked while AI applies");
  assert.deepEqual(inside.gate, { ok: true }, "the controller's own gate call is not blocked");
  assert.equal(inside.snapshot.busy, false, "its own snapshot does not report itself busy");
  assert.equal(h.state.aiApplying, false);
  assert.equal(h.api.aiCanvasSnapshot().busy, false);
});

function deferredValue() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("delayed AI insert restore holds the exclusive lock: second undo, save gate and AI writes stay busy", async () => {
  const h = makeHarness(baseDoc());
  const seed = seedAiInsert(h);
  await h.api.aiExclusive(async (tx) => h.api.aiApplyInsert({
    payload: seed.afterPayload, layout: seed.layoutAfter, undo: tx.undo,
    handle: "opaque-delayed", renames: null,
  }));
  const gate = deferredValue();
  h.ctl.restore = () => gate.promise;
  const pending = h.api.undoHistory();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.calls.restores.length, 1);
  assert.equal(h.state.aiApplying, true, "restore owns the exclusive chain");
  assert.equal(h.state.aiRestoring, true);
  assert.equal(h.api.documentBusy(), true, "human mutations and saveModel check this busy state");
  assert.equal(h.api.aiCanWrite().ok, false, "AI polling/editing must see busy during a restore");
  assert.equal(h.api.aiCanvasSnapshot().busy, true);
  assert.ok(h.api.aiCanWrite().errors[0].message.includes("恢复"));

  // A second undo while the native restore is in flight must not replay it.
  const docBefore = clone(h.state.doc);
  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 1, "second undo must not call restore again");
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.ok(h.calls.errors.flat().some((item) => item.message.includes("恢复")));
  assert.deepEqual(clone(h.state.doc), docBefore);

  // The controller cannot start another exclusive transaction meanwhile.
  let ran = false;
  const refused = await h.api.aiExclusive(async () => { ran = true; return { ok: true }; });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, "busy");
  assert.equal(ran, false);

  gate.resolve({ ok: true, payload: seed.beforePayload });
  await pending;
  assert.equal(h.state.aiApplying, false);
  assert.equal(h.state.aiRestoring, false);
  assert.equal(h.api.documentBusy(), false);
  assert.deepEqual(h.api.aiCanWrite(), { ok: true });
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), false);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 1);
  assert.equal(h.calls.restores.length, 1);
  assert.equal(h.calls.putKinds.length, 0);
});

test("a delayed AI insert restore that loses its epoch or stack top is ignored without adopting or popping", async () => {
  // Epoch reset while the native reply is in flight: never adopt the old snapshot.
  let h = makeHarness(baseDoc());
  let seed = seedAiInsert(h);
  await h.api.aiExclusive(async (tx) => h.api.aiApplyInsert({
    payload: seed.afterPayload, layout: seed.layoutAfter, undo: tx.undo,
    handle: "opaque-epoch", renames: null,
  }));
  let gate = deferredValue();
  h.ctl.restore = () => gate.promise;
  let pending = h.api.undoHistory();
  await new Promise((resolve) => setImmediate(resolve));
  const beforeResetDoc = clone(h.state.doc);
  h.state.history = historyNS.resetHistory(h.state.history);
  gate.resolve({ ok: true, payload: seed.beforePayload });
  await pending;
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), true, "epoch-stale restore is not adopted");
  assert.deepEqual(clone(h.state.doc), beforeResetDoc);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.state.aiApplying, false);
  assert.equal(h.state.aiRestoring, false);
  assert.equal(h.api.aiCanWrite().ok, true);

  // Top replaced (epoch unchanged) while awaiting: never pop/move the new top.
  h = makeHarness(baseDoc());
  seed = seedAiInsert(h);
  await h.api.aiExclusive(async (tx) => h.api.aiApplyInsert({
    payload: seed.afterPayload, layout: seed.layoutAfter, undo: tx.undo,
    handle: "opaque-top", renames: null,
  }));
  gate = deferredValue();
  h.ctl.restore = () => gate.promise;
  pending = h.api.undoHistory();
  await new Promise((resolve) => setImmediate(resolve));
  const beforeTopDoc = clone(h.state.doc);
  h.state.history = historyNS.pushUndo(h.state.history, {
    epoch: 0, path: [], label: "外部", before: { doc: null }, after: { doc: null },
  });
  gate.resolve({ ok: true, payload: seed.beforePayload });
  await pending;
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), true, "stale restore is not adopted over a new top");
  assert.deepEqual(clone(h.state.doc), beforeTopDoc);
  assert.equal(h.state.history.entries.length, 2);
  assert.equal(h.state.history.entries[1].label, "外部");
  assert.equal(h.state.history.redo.length, 0, "the AI entry was not moved onto redo");
  assert.equal(h.state.aiApplying, false);
  assert.equal(h.state.aiRestoring, false);
});

// --- trusted-handle AI edit (binding-changing commits) -----------------------

function seedTrustedEdit(h) {
  h.state.positions.set(dkey([], "a"), { x: 1, y: 1 });
  h.state.selection = [{ kind: "module", path: [], name: "a" }];
  const beforeDoc = clone(h.state.doc);
  const afterDoc = clone(h.state.doc);
  docNS.addSubgraph(afterDoc, [], "inst");
  docNS.addVariable(afterDoc, ["inst"], "iv", { dtype: "float32" });
  const binding = {
    path: [], name: "inst", instanceId: "inst-7", version: "1.0.0", definitionDigest: "d1",
  };
  const beforePayload = payloadOf(beforeDoc, [], {});
  const afterPayload = payloadOf(afterDoc, [binding], {});
  const layoutAfter = {
    positions: {
      [dkey([], "a")]: { x: 1, y: 1 },
      [dkey([], "inst")]: { x: 40, y: 50 },
    },
    edgeStyles: {},
  };
  return { beforeDoc, afterDoc, binding, beforePayload, afterPayload, layoutAfter };
}

test("AI edit with a trusted handle: one native-history step, layouts, no PUT, undo/redo via restore", async () => {
  const h = makeHarness(baseDoc());
  const firstSnap = h.api.undoSnapshot();
  const edited = clone(h.state.doc);
  docNS.addVariable(edited, [], "w", { dtype: "float32" });
  h.state.doc = edited;
  h.api.recordUndo("人工编辑", firstSnap, [], 0);

  const seed = seedTrustedEdit(h);
  let applied;
  await h.api.aiExclusive(async (tx) => {
    applied = h.api.aiApplyEdit({
      payload: seed.afterPayload,
      layout: seed.layoutAfter,
      undo: tx.undo,
      handle: "opaque-edit-1",
      renames: null,
    });
    return applied;
  });
  assert.equal(applied.ok, true);
  assert.equal(h.calls.putKinds.length, 0, "trusted edit apply never PUTs/saves");
  assert.equal(h.state.history.entries.length, 2, "history before the trusted edit is preserved");
  assert.equal(h.state.history.entries[0].label, "人工编辑");
  const entry = h.state.history.entries[1];
  assert.deepEqual(Object.keys(entry).sort(), [
    "afterLayout", "afterPath", "beforeLayout", "beforePath",
    "epoch", "handle", "kind", "label", "path",
  ]);
  assert.equal(entry.kind, "ai-insert");
  assert.equal(entry.handle, "opaque-edit-1");
  assert.equal(entry.label, "AI 编辑");
  assert.equal(entry.epoch, 0);
  assert.deepEqual(entry.beforePath, []);
  assert.deepEqual(entry.afterPath, []);
  assert.deepEqual(entry.beforeLayout.positions, [[dkey([], "a"), { x: 1, y: 1 }]]);
  assert.deepEqual(entry.afterLayout.positions, [
    [dkey([], "a"), { x: 1, y: 1 }],
    [dkey([], "inst"), { x: 40, y: 50 }],
  ]);
  assert.equal(Object.hasOwn(entry, "before"), false, "native owns the doc snapshot");
  assert.equal(Object.hasOwn(entry, "after"), false);
  assert.equal(JSON.stringify(entry).includes("inst-7"), false, "no binding snapshot on the page");
  assert.deepEqual(h.state.bindings, [seed.binding]);
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), true);
  assert.ok(h.state.positions.has(dkey([], "inst")));
  assert.equal(h.state.dirty, true);

  h.ctl.restore = (handle, direction) => (direction === "undo"
    ? { ok: true, payload: seed.beforePayload }
    : { ok: true, payload: seed.afterPayload });

  await h.api.undoHistory();
  assert.deepEqual(h.calls.restores, [{ handle: "opaque-edit-1", direction: "undo", epoch: 0 }]);
  assert.equal(h.calls.putKinds.length, 0, "trusted edit undo uses history/restore, never a PUT");
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), false);
  assert.deepEqual(h.state.bindings, []);
  assert.deepEqual([...h.state.positions.entries()], [[dkey([], "a"), { x: 1, y: 1 }]]);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 1);
  assert.equal(h.state.history.redo[0], entry);

  // The earlier human step is now on top and undoes through the normal PUT path.
  await h.api.undoHistory();
  assert.deepEqual(h.calls.putKinds, ["undo"]);
  assert.equal(Object.hasOwn(h.state.doc.variables, "w"), false);

  await h.api.redoHistory();
  assert.deepEqual(h.calls.putKinds, ["undo", "redo"]);
  await h.api.redoHistory();
  assert.deepEqual(h.calls.restores[1], {
    handle: "opaque-edit-1", direction: "redo", epoch: 0,
  });
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), true);
  assert.deepEqual(h.state.bindings, [seed.binding]);
  assert.deepEqual(
    [...h.state.positions.keys()].sort(),
    [dkey([], "a"), dkey([], "inst")].sort(),
  );
  assert.equal(h.state.history.entries.length, 2);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
});

test("AI edit with a trusted handle follows a renamed scope through undo and redo", async () => {
  const h = makeHarness(scopeDoc());
  h.state.path = ["block"];
  h.state.selection = [
    { kind: "variable", path: ["block"], name: "inner" },
    { kind: "module", path: ["block"], name: "m" },
  ];
  h.state.positions.set(dkey(["block"], "m"), { x: 1, y: 2 });
  const frame = h.state.frame;
  const view = h.state.view;
  const beforeDoc = clone(h.state.doc);
  const candidate = clone(h.state.doc);
  candidate.modules.renamed = candidate.modules.block;
  delete candidate.modules.block;
  const renamed = candidate.modules.renamed;
  renamed.variables.inner2 = renamed.variables.inner;
  delete renamed.variables.inner;
  renamed.modules.m.inputs = ["inner2"];
  const layout = {
    positions: { [dkey(["renamed"], "m")]: { x: 11, y: 12 } },
    edgeStyles: {},
  };
  const renames = {
    paths: [{ from: ["block"], to: ["renamed"] }],
    variables: [{ scope: ["block"], name: "inner", to: "inner2" }],
  };
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: payloadOf(candidate),
    layout,
    undo: tx.undo,
    handle: "opaque-edit-rename",
    renames,
  }));

  assert.deepEqual(h.state.path, ["renamed"]);
  assert.deepEqual(h.state.selection, [
    { kind: "variable", path: ["renamed"], name: "inner2" },
    { kind: "module", path: ["renamed"], name: "m" },
  ]);
  assert.equal(h.state.frame, frame, "trusted edit never resets the camera");
  assert.equal(h.state.view, view);
  const entry = h.state.history.entries[0];
  assert.equal(entry.kind, "ai-insert");
  assert.equal(entry.label, "AI 编辑");
  assert.equal(entry.handle, "opaque-edit-rename");
  assert.deepEqual(entry.beforePath, ["block"]);
  assert.deepEqual(entry.afterPath, ["renamed"]);
  assert.deepEqual(entry.beforeLayout.positions, [[dkey(["block"], "m"), { x: 1, y: 2 }]]);
  assert.deepEqual(entry.afterLayout.positions, [[dkey(["renamed"], "m"), { x: 11, y: 12 }]]);

  h.ctl.restore = (handle, direction) => (direction === "undo"
    ? { ok: true, payload: payloadOf(beforeDoc) }
    : { ok: true, payload: payloadOf(candidate) });
  await h.api.undoHistory();
  assert.deepEqual(h.state.path, ["block"], "undo returns to the original scope name");
  assert.equal(Object.hasOwn(h.state.doc.modules, "block"), true);
  assert.equal(Object.hasOwn(h.state.doc.modules, "renamed"), false);
  assert.deepEqual(h.state.selection, [], "selection inside the old-name scope is pruned");
  assert.deepEqual([...h.state.positions.keys()], [dkey(["block"], "m")]);
  assert.equal(h.state.frame, frame);
  assert.equal(h.state.view, view);

  await h.api.redoHistory();
  assert.deepEqual(h.state.path, ["renamed"], "redo uses the post-rename scope, not the old name");
  assert.equal(Object.hasOwn(h.state.doc.modules, "renamed"), true);
  assert.deepEqual([...h.state.positions.keys()], [dkey(["renamed"], "m")]);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
});

test("AI edit with a trusted handle deleting the current scope: undo re-enters it, redo falls back", async () => {
  const h = makeHarness(scopeDoc());
  h.state.path = ["gone"];
  h.state.selection = [{ kind: "module", path: ["gone"], name: "gm" }];
  h.state.positions.set(dkey(["gone"], "gm"), { x: 7, y: 8 });
  const frame = h.state.frame;
  const view = h.state.view;
  const beforeDoc = clone(h.state.doc);
  const candidate = clone(h.state.doc);
  delete candidate.modules.gone;
  const layout = { positions: {}, edgeStyles: {} };
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: payloadOf(candidate),
    layout,
    undo: tx.undo,
    handle: "opaque-edit-delete",
    renames: { paths: [], variables: [] },
  }));

  assert.deepEqual(h.state.path, [], "deleted scope falls back to the closest live ancestor");
  assert.deepEqual(h.state.selection, []);
  const entry = h.state.history.entries[0];
  assert.deepEqual(entry.beforePath, ["gone"]);
  assert.deepEqual(entry.afterPath, []);
  assert.deepEqual(entry.beforeLayout.positions, [[dkey(["gone"], "gm"), { x: 7, y: 8 }]]);
  assert.deepEqual(entry.afterLayout.positions, []);

  h.ctl.restore = (handle, direction) => (direction === "undo"
    ? { ok: true, payload: payloadOf(beforeDoc) }
    : { ok: true, payload: payloadOf(candidate) });
  await h.api.undoHistory();
  assert.deepEqual(h.state.path, ["gone"], "undo restores the deleted scope path");
  assert.equal(Object.hasOwn(h.state.doc.modules, "gone"), true);
  assert.deepEqual([...h.state.positions.keys()], [dkey(["gone"], "gm")]);
  await h.api.redoHistory();
  assert.deepEqual(h.state.path, [], "redo lands on the converged live ancestor");
  assert.equal(Object.hasOwn(h.state.doc.modules, "gone"), false);
  assert.deepEqual(h.state.positions.size, 0);
  assert.equal(h.state.frame, frame);
  assert.equal(h.state.view, view);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
});

test("AI edit with a trusted handle: stale restore retires the step, busy keeps it, never a PUT", async () => {
  const h = makeHarness(baseDoc());
  const seed = seedTrustedEdit(h);
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: seed.afterPayload,
    layout: seed.layoutAfter,
    undo: tx.undo,
    handle: "opaque-edit-fail",
    renames: null,
  }));
  const docAfter = clone(h.state.doc);

  h.ctl.restore = () => ({ ok: false, status: "busy", errors: [{ message: "稍后再试" }] });
  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 1);
  assert.equal(h.state.history.entries.length, 1);
  assert.deepEqual(clone(h.state.doc), docAfter, "busy restore leaves the canvas unchanged");

  h.ctl.restore = () => ({ ok: false, status: "stale", errors: [{ message: "句柄已失效" }] });
  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 2);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 0);
  assert.deepEqual(clone(h.state.doc), docAfter, "stale restore still changes nothing");
  assert.ok(h.calls.errors.flat().some((item) => item.message.includes("句柄已失效")));
  assert.equal(h.calls.putKinds.length, 0);

  await h.api.undoHistory();
  assert.equal(h.calls.restores.length, 2, "a retired trusted step is never replayed");
});

test("aiApplyEdit without a valid handle keeps the ordinary snapshot path", async () => {
  const h = makeHarness(baseDoc());
  const first = clone(h.state.doc);
  docNS.addVariable(first, [], "z", { dtype: "float32" });
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: payloadOf(first),
    layout: { positions: {}, edgeStyles: {} },
    undo: tx.undo,
    handle: "",
    renames: null,
  }));
  const second = clone(h.state.doc);
  docNS.addVariable(second, [], "q", { dtype: "float32" });
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: payloadOf(second),
    layout: { positions: {}, edgeStyles: {} },
    undo: tx.undo,
    handle: 7,
    renames: null,
  }));
  assert.equal(h.state.history.entries.length, 2);
  for (const entry of h.state.history.entries) {
    assert.equal(entry.kind, undefined);
    assert.equal(Object.hasOwn(entry, "handle"), false);
    assert.ok(entry.before && entry.after, "ordinary AI edits keep page snapshots");
  }
  assert.equal(h.calls.putKinds.length, 0);
  assert.equal(h.calls.restores.length, 0);
});

// --- group/release layout migration and trusted-handle history ----------------

const layoutKey = (path, kind, name) => JSON.stringify([...path, kind, name]);
const edgeKey = (path, module, kind, index, variable) => JSON.stringify([[...path], module, kind, index, variable]);
const scale = () => ({ op: "Scale", inputs: ["x"], outputs: ["y"] });
const sortedEntries = (map) => [...map.entries()].sort((left, right) => (left[0] < right[0] ? -1 : (left[0] > right[0] ? 1 : 0)));

test("migrateLayout: group moves a bound instance, member subtree and port styles into the group", () => {
  const inner = () => ({ variables: { t: { dtype: "float32" } }, modules: { m: { op: "Scale", inputs: ["x"], outputs: ["t"] } } });
  const oldDoc = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: { inst: inner(), other: scale() },
  };
  const newDoc = {
    version: 2,
    variables: clone(oldDoc.variables),
    modules: { G: { variables: {}, modules: { inst: inner(), other: scale() } } },
  };
  const layout = {
    positions: {
      [layoutKey([], "subgraph", "inst")]: { x: 1, y: 2 },
      [layoutKey(["inst"], "module", "m")]: { x: 3, y: 4 },
      [layoutKey([], "module", "other")]: { x: 5, y: 6 },
      [layoutKey([], "variable", "x")]: { x: 7, y: 8 },
    },
    edgeStyles: { [edgeKey([], "inst", "inputs", 0, "x")]: { mode: "elbow" } },
  };
  const got = migrateLayout({
    oldDoc, newDoc, layout,
    applied: [{ op: "group", scope: [], name: "G", members: ["inst", "other"], private: [] }],
  });
  assert.deepEqual(got.positions, {
    [layoutKey(["G"], "subgraph", "inst")]: { x: 1, y: 2 },
    [layoutKey(["G", "inst"], "module", "m")]: { x: 3, y: 4 },
    [layoutKey(["G"], "module", "other")]: { x: 5, y: 6 },
    [layoutKey([], "variable", "x")]: { x: 7, y: 8 },
  });
  assert.deepEqual(got.edgeStyles, { [edgeKey(["G"], "inst", "inputs", 0, "x")]: { mode: "elbow" } });
});

test("migrateLayout: release moves child layout out and follows conflict renames", () => {
  const inst = () => ({ variables: { t: { dtype: "float32" } }, modules: { m: { op: "Scale", inputs: ["t"], outputs: [] } } });
  const oldDoc = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" }, v: { dtype: "float32" } },
    modules: {
      a: scale(),
      G: { variables: { v: { dtype: "float32" } }, modules: { a: scale(), inst: inst(), b: scale() } },
    },
  };
  const newDoc = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" }, v_2: { dtype: "float32" } },
    modules: { a: scale(), a_2: scale(), inst_2: inst(), b: scale() },
  };
  const layout = {
    positions: {
      [layoutKey([], "module", "a")]: { x: 1, y: 1 },
      [layoutKey([], "subgraph", "G")]: { x: 2, y: 2 },
      [layoutKey(["G"], "module", "a")]: { x: 3, y: 3 },
      [layoutKey(["G"], "subgraph", "inst")]: { x: 4, y: 4 },
      [layoutKey(["G"], "module", "b")]: { x: 5, y: 5 },
      [layoutKey(["G"], "variable", "v")]: { x: 6, y: 6 },
    },
    edgeStyles: {},
  };
  const got = migrateLayout({
    oldDoc, newDoc, layout,
    applied: [{
      op: "release", scope: [], name: "G",
      movedModules: ["a_2", "inst_2", "b"], movedVariables: ["v_2"],
      renamedModules: [{ from: "a", to: "a_2" }, { from: "inst", to: "inst_2" }],
      renamedVariables: [{ from: "v", to: "v_2" }],
    }],
  });
  assert.deepEqual(got.positions, {
    [layoutKey([], "module", "a")]: { x: 1, y: 1 },
    [layoutKey([], "module", "a_2")]: { x: 3, y: 3 },
    [layoutKey([], "subgraph", "inst_2")]: { x: 4, y: 4 },
    [layoutKey([], "module", "b")]: { x: 5, y: 5 },
    [layoutKey([], "variable", "v_2")]: { x: 6, y: 6 },
  }, "the released group tile is dropped with its scope");
});

test("migrateLayout: consecutive group -> rename ordinary group -> release composes back", () => {
  const oldDoc = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: { a: scale(), b: scale() },
  };
  const newDoc = clone(oldDoc);
  const layout = {
    positions: {
      [layoutKey([], "module", "a")]: { x: 1, y: 1 },
      [layoutKey([], "module", "b")]: { x: 2, y: 2 },
    },
    edgeStyles: { [edgeKey([], "a", "inputs", 0, "x")]: { mode: "elbow" } },
  };
  const applied = [
    { op: "group", scope: [], name: "G", members: ["a", "b"], private: [] },
    { op: "rename", kind: "module", scope: [], name: "G", to: "G2" },
    {
      op: "release", scope: [], name: "G2", movedModules: ["a", "b"], movedVariables: [],
      renamedModules: [], renamedVariables: [],
    },
  ];
  const got = migrateLayout({ oldDoc, newDoc, layout, applied });
  assert.deepEqual(got.positions, layout.positions, "member layout returns to where it started");
  assert.deepEqual(got.edgeStyles, layout.edgeStyles);
});

function boundInstanceDoc() {
  const doc = docNS.emptyDoc();
  docNS.addVariable(doc, [], "x", { dtype: "float32" });
  docNS.addVariable(doc, [], "y", { dtype: "float32" });
  docNS.addSubgraph(doc, [], "inst");
  docNS.addVariable(doc, ["inst"], "iv", { dtype: "float32" });
  docNS.addModule(doc, ["inst"], "m", "Scale", ["iv"], []);
  docNS.addModule(doc, [], "a", "Scale", ["x"], ["y"], {});
  return doc;
}

function boundInstance() {
  return {
    path: [], name: "inst", instanceId: "inst-1", version: "1.0.0", definitionDigest: "d1",
    ports: { p_x: "x" }, portOrder: [{ portId: "p_x", direction: "input", name: "X" }],
  };
}

test("AI edit group with a trusted handle: binding + layout move into the group, undo/redo restore", async () => {
  const h = makeHarness(boundInstanceDoc());
  h.state.path = ["inst"];
  h.state.selection = [{ kind: "module", path: ["inst"], name: "m" }];
  h.state.positions.set(layoutKey([], "subgraph", "inst"), { x: 30, y: 40 });
  h.state.positions.set(layoutKey(["inst"], "module", "m"), { x: 10, y: 20 });
  const beforeDoc = clone(h.state.doc);
  const binding = boundInstance();
  h.state.bindings = [clone(binding)];
  const candidate = clone(beforeDoc);
  candidate.modules.G = { variables: {}, modules: { inst: candidate.modules.inst, a: candidate.modules.a } };
  delete candidate.modules.inst;
  delete candidate.modules.a;
  const afterBinding = { ...clone(binding), path: ["G"] };
  const afterPayload = payloadOf(candidate, [afterBinding]);
  const beforePayload = payloadOf(beforeDoc, [clone(binding)]);
  const layout = {
    positions: {
      [layoutKey(["G"], "subgraph", "inst")]: { x: 30, y: 40 },
      [layoutKey(["G", "inst"], "module", "m")]: { x: 10, y: 20 },
    },
    edgeStyles: {},
  };
  let applied;
  await h.api.aiExclusive(async (tx) => {
    applied = h.api.aiApplyEdit({
      payload: afterPayload, layout, undo: tx.undo, handle: "h-group",
      renames: { paths: [{ from: ["inst"], to: ["G", "inst"] }, { from: ["a"], to: ["G", "a"] }], variables: [] },
    });
    return applied;
  });
  assert.equal(applied.ok, true);
  assert.deepEqual(h.state.bindings, [afterBinding], "only the binding path prefix changes");
  assert.deepEqual(h.state.path, ["G", "inst"], "navigation follows the moved instance into the group");
  assert.deepEqual(h.state.selection, [{ kind: "module", path: ["G", "inst"], name: "m" }]);
  assert.deepEqual(sortedEntries(h.state.positions), [
    [layoutKey(["G", "inst"], "module", "m"), { x: 10, y: 20 }],
    [layoutKey(["G"], "subgraph", "inst"), { x: 30, y: 40 }],
  ]);
  const entry = h.state.history.entries[0];
  assert.equal(entry.kind, "ai-insert");
  assert.equal(entry.handle, "h-group");
  assert.equal(entry.label, "AI 编辑");
  assert.deepEqual(entry.beforePath, ["inst"]);
  assert.deepEqual(entry.afterPath, ["G", "inst"]);
  assert.equal(JSON.stringify(entry).includes("inst-1"), false, "no binding snapshot on the page");
  assert.equal(h.calls.putKinds.length, 0);

  h.ctl.restore = (handle, direction) => (direction === "undo"
    ? { ok: true, payload: beforePayload }
    : { ok: true, payload: afterPayload });
  await h.api.undoHistory();
  assert.deepEqual(h.calls.restores, [{ handle: "h-group", direction: "undo", epoch: 0 }]);
  assert.deepEqual(h.state.bindings, [binding]);
  assert.deepEqual(sortedEntries(h.state.positions), [
    [layoutKey(["inst"], "module", "m"), { x: 10, y: 20 }],
    [layoutKey([], "subgraph", "inst"), { x: 30, y: 40 }],
  ]);
  assert.deepEqual(h.state.path, ["inst"], "undo re-enters the pre-group instance scope");
  assert.equal(h.state.history.entries.length, 0);

  await h.api.redoHistory();
  assert.deepEqual(h.calls.restores[1], { handle: "h-group", direction: "redo", epoch: 0 });
  assert.deepEqual(h.state.bindings, [afterBinding]);
  assert.deepEqual([...h.state.positions.keys()].sort(), [
    layoutKey(["G"], "subgraph", "inst"), layoutKey(["G", "inst"], "module", "m"),
  ].sort());
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.calls.errors.flat().length, 0);
});

test("AI edit release with a trusted handle: instance moves out, path/selection follow, undo/redo restore", async () => {
  const doc = docNS.emptyDoc();
  docNS.addVariable(doc, [], "x", { dtype: "float32" });
  docNS.addVariable(doc, [], "y", { dtype: "float32" });
  docNS.addSubgraph(doc, [], "G");
  docNS.addSubgraph(doc, ["G"], "inst");
  docNS.addVariable(doc, ["G", "inst"], "iv", { dtype: "float32" });
  docNS.addModule(doc, ["G", "inst"], "m", "Scale", ["iv"], []);
  docNS.addModule(doc, ["G"], "inner", "Scale", ["x"], []);
  const h = makeHarness(doc);
  h.state.path = ["G"];
  h.state.selection = [{ kind: "module", path: ["G"], name: "inner" }];
  h.state.positions.set(layoutKey(["G"], "subgraph", "inst"), { x: 30, y: 40 });
  h.state.positions.set(layoutKey(["G"], "module", "inner"), { x: 10, y: 20 });
  const beforeDoc = clone(h.state.doc);
  const binding = { ...boundInstance(), path: ["G"] };
  h.state.bindings = [clone(binding)];
  const candidate = clone(beforeDoc);
  candidate.modules.inst = candidate.modules.G.modules.inst;
  candidate.modules.inner = candidate.modules.G.modules.inner;
  delete candidate.modules.G;
  const afterBinding = { ...clone(binding), path: [] };
  const afterPayload = payloadOf(candidate, [afterBinding]);
  const beforePayload = payloadOf(beforeDoc, [clone(binding)]);
  const layout = {
    positions: {
      [layoutKey([], "subgraph", "inst")]: { x: 30, y: 40 },
      [layoutKey([], "module", "inner")]: { x: 10, y: 20 },
    },
    edgeStyles: {},
  };
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: afterPayload, layout, undo: tx.undo, handle: "h-release",
    renames: {
      paths: [
        { from: ["G"], to: [] },
        { from: ["G", "inst"], to: ["inst"] },
        { from: ["G", "inner"], to: ["inner"] },
      ],
      variables: [],
    },
  }));
  assert.deepEqual(h.state.path, [], "released scope falls back to its parent");
  assert.deepEqual(h.state.selection, [{ kind: "module", path: [], name: "inner" }], "selection follows the moved member");
  assert.deepEqual(h.state.bindings, [afterBinding]);
  assert.deepEqual([...h.state.positions.keys()].sort(), [
    layoutKey([], "subgraph", "inst"), layoutKey([], "module", "inner"),
  ].sort());
  const entry = h.state.history.entries[0];
  assert.equal(entry.kind, "ai-insert");
  assert.equal(entry.handle, "h-release");
  assert.deepEqual(entry.beforePath, ["G"]);
  assert.deepEqual(entry.afterPath, []);

  h.ctl.restore = (handle, direction) => (direction === "undo"
    ? { ok: true, payload: beforePayload }
    : { ok: true, payload: afterPayload });
  await h.api.undoHistory();
  assert.deepEqual(h.state.path, ["G"], "undo re-enters the released scope");
  assert.deepEqual(h.state.bindings, [binding]);
  assert.deepEqual([...h.state.positions.keys()].sort(), [
    layoutKey(["G"], "subgraph", "inst"), layoutKey(["G"], "module", "inner"),
  ].sort());
  await h.api.redoHistory();
  assert.deepEqual(h.state.path, []);
  assert.deepEqual(h.state.bindings, [afterBinding]);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.calls.errors.flat().length, 0);
});

function releaseVariableDoc() {
  const doc = docNS.emptyDoc();
  docNS.addVariable(doc, [], "x", { dtype: "float32" });
  docNS.addVariable(doc, [], "y", { dtype: "float32" });
  docNS.addSubgraph(doc, [], "G");
  docNS.addVariable(doc, ["G"], "x", { dtype: "float32" });
  docNS.addSubgraph(doc, ["G"], "inst");
  docNS.addVariable(doc, ["G", "inst"], "iv", { dtype: "float32" });
  docNS.addModule(doc, ["G", "inst"], "m", "Scale", ["iv"], []);
  docNS.addModule(doc, ["G"], "inner", "Scale", ["x"], []);
  return doc;
}

function releaseVariablePayloads(doc) {
  const binding = { ...boundInstance(), path: ["G"] };
  const candidate = clone(doc);
  candidate.modules.inst = candidate.modules.G.modules.inst;
  candidate.modules.inner = candidate.modules.G.modules.inner;
  candidate.variables.x_2 = candidate.modules.G.variables.x;
  delete candidate.modules.G;
  const afterBinding = { ...clone(binding), path: [] };
  return { binding, candidate, afterBinding };
}

const releaseVariableRenames = {
  paths: [],
  variables: [],
  moves: [
    { op: "variable", scope: ["G"], name: "x", to: "x_2" },
    { op: "move", from: ["G", "inst"], to: ["inst"] },
    { op: "move", from: ["G", "inner"], to: ["inner"] },
    { op: "move", from: ["G"], to: [] },
  ],
};

test("AI edit release never renames a same-name variable already selected in the parent scope", async () => {
  const doc = releaseVariableDoc();
  const h = makeHarness(doc);
  h.state.path = [];
  h.state.selection = [{ kind: "variable", path: [], name: "x" }];
  const beforeDoc = clone(h.state.doc);
  const { binding, candidate, afterBinding } = releaseVariablePayloads(doc);
  h.state.bindings = [clone(binding)];
  await h.api.aiExclusive(async (tx) => h.api.aiApplyEdit({
    payload: payloadOf(candidate, [afterBinding]), layout: { positions: {}, edgeStyles: {} },
    undo: tx.undo, handle: "h-vars", renames: releaseVariableRenames,
  }));
  assert.equal(Object.hasOwn(h.state.doc.variables, "x_2"), true);
  assert.equal(Object.hasOwn(h.state.doc.variables, "x"), true, "the pre-existing parent variable stays");
  assert.deepEqual(h.state.selection, [{ kind: "variable", path: [], name: "x" }],
    "the already-selected parent variable is not the released group's variable");

  const inside = makeHarness(clone(beforeDoc));
  inside.state.path = ["G"];
  inside.state.selection = [{ kind: "variable", path: ["G"], name: "x" }];
  inside.state.bindings = [clone(binding)];
  await inside.api.aiExclusive(async (tx) => inside.api.aiApplyEdit({
    payload: payloadOf(candidate, [afterBinding]), layout: { positions: {}, edgeStyles: {} },
    undo: tx.undo, handle: "h-vars", renames: releaseVariableRenames,
  }));
  assert.deepEqual(inside.state.path, [], "the released scope falls back to the parent");
  assert.deepEqual(inside.state.selection, [{ kind: "variable", path: [], name: "x_2" }],
    "a selection inside the released group follows its conflict rename");
  assert.equal(inside.calls.errors.flat().length, 0);
});
