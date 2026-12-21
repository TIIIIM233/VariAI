// ai-live-integration.test.mjs — cross-end acceptance: the real ai-live controller
// wired to the real app.mjs canvas callbacks (extracted without a browser) and a
// strict fake native transport. No server, browser, host or process is started.
//
// The extraction harness is intentionally the same one A uses in
// tests/js/ai-live-history.test.mjs; only the app.mjs functions needed by the
// live controller and history glue are bundled into a new Function scope.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as docNS from "../../src/vari_ai/app/static/doc.mjs";
import * as selectionNS from "../../src/vari_ai/app/static/selection.mjs";
import * as historyNS from "../../src/vari_ai/app/static/history.mjs";
import {
  createAiLive,
  computeRevision,
} from "../../src/vari_ai/app/static/ai-live.mjs";

const clone = (value) => JSON.parse(JSON.stringify(value));
const pkey = (path, kind, name) => JSON.stringify([...path, kind, name]);
const settle = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

// --- fake browser environment (from F's controller tests) ------------------

function makeTimers(start = 1000000) {
  let now = start;
  let seq = 0;
  const pending = new Map();
  return {
    now: () => now,
    setNow(value) { now = value; },
    setTimeout(fn, ms) {
      const id = ++seq;
      pending.set(id, { id, fn, ms: Number(ms) || 0 });
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
    entries() { return [...pending.values()]; },
  };
}

function makeDocument({ visible = true, menu = true } = {}) {
  const listeners = new Map();
  const doc = {
    visibilityState: visible ? "visible" : "hidden",
    hidden: !visible,
    getElementById(id) { return id === "vai-ai-live" && menu ? { id } : null; },
    addEventListener(kind, fn) {
      if (!listeners.has(kind)) listeners.set(kind, []);
      listeners.get(kind).push(fn);
    },
    removeEventListener(kind, fn) {
      const list = listeners.get(kind) || [];
      listeners.set(kind, list.filter((it) => it !== fn));
    },
    dispatch(kind, event = {}) {
      for (const fn of [...(listeners.get(kind) || [])]) fn(event);
    },
  };
  return doc;
}

function makeWindow() {
  const listeners = new Map();
  return {
    addEventListener(kind, fn) {
      if (!listeners.has(kind)) listeners.set(kind, []);
      listeners.get(kind).push(fn);
    },
    removeEventListener(kind, fn) {
      const list = listeners.get(kind) || [];
      listeners.set(kind, list.filter((it) => it !== fn));
    },
    dispatch(kind, event = {}) {
      for (const fn of [...(listeners.get(kind) || [])]) fn(event);
    },
  };
}

function makeTransport(handler) {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    const method = String(init.method || "GET").toUpperCase();
    let body = null;
    if (typeof init.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const entry = { url, method, headers: init.headers || {}, body, index: calls.length };
    calls.push(entry);
    const out = await handler(entry);
    if (out && out.__throw) throw new Error(out.message || "network down");
    if (out && out.__response) return out.__response;
    return { ok: true, status: 200, json: async () => clone(out) };
  }
  return {
    fetch: fetchImpl,
    calls,
    urls: () => calls.map((entry) => entry.url),
    byUrl: (url) => calls.filter((entry) => entry.url === url),
  };
}

// --- real app.mjs glue extraction (same fixture shape as A's tests) ---------

const APP_SOURCE = readFileSync(
  new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url), "utf8",
);
const APP_FUNCTIONS = [
  "cloneDoc",
  "samePath",
  "aiMapToPlain", "aiPlainToMap", "aiPrefixPath", "aiMapPath", "aiNearestLivePath",
  "aiApplyMovePath", "aiApplyMoveItem",
  "aiRenamedVariableName", "aiSameSelection", "aiTextEntryControl", "aiControlVisible",
  "aiUncommittedInput", "aiPendingState", "aiCanvasSnapshot",
  "aiWriteBlockReason", "aiCanWrite", "aiExclusive", "aiAdoptPayload", "aiConvergeAfterAi",
  "aiApplyEdit", "aiApplyTrusted", "aiApplyInsert", "aiRestoreErrorMessage", "restoreAiInsert",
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

function baseDoc() {
  const doc = docNS.emptyDoc();
  docNS.addVariable(doc, [], "x", { dtype: "float32" });
  docNS.addVariable(doc, [], "y", { dtype: "float32" });
  docNS.addModule(doc, [], "a", "Scale", ["x"], ["y"], {});
  return doc;
}

function makeState(doc) {
  return {
    doc, shapes: {}, scopeShapes: {}, ops: [], path: [], selection: [], pendingOp: "",
    docVersion: 1, drafts: new Set(), fieldTimer: null, fieldPromise: null,
    fieldSaving: false, fieldQueued: false, fieldPending: false,
    putInFlight: 0, putKind: null, aiApplying: false,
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
  const ctl = { dialog: false, edgeActive: false, locked: false, putMode: "accept", restore: null };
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
        ctl.restore ? ctl.restore(handle, direction, epoch)
          : { ok: false, status: "stale", errors: [] },
      );
    },
  };
  const env = {
    state, aiLive, calls, ctl, graphCache, edgeEditor, document: dom,
    paletteBodyPress: false, nudgeScheduler: null,
    selectedModule: () => ctl.selectedModule,
    selectedVariable: () => ctl.selectedVariable,
    nextSubgraphName: () => ctl.nextSubgraphName,
    formatShape: docNS.formatShape,
    anyDialogOpen: () => ctl.dialog,
    edgeActive: () => ctl.edgeActive,
    isLockedView: () => ctl.locked,
    clearArrowHold: () => {}, cancelPortStage: () => {},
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
        ok: true, doc: clone(body), shapes: clone(state.shapes || {}),
        scope_shapes: clone(state.scopeShapes || {}), errors: [],
        subgraphs: { bindings: clone(state.bindings || []), warnings: [] },
      };
    },
    accepted: (payload) => Boolean(payload && payload.ok === true && payload.doc),
    issue: (path, message) => ({ path, message }),
    messageOf: (error) => (error instanceof Error ? error.message : String(error)),
    withModules: docNS.withModules, withoutModules: docNS.withoutModules,
    getScope: docNS.getScope, visibleVariables: docNS.visibleVariables,
    declaresVariable: docNS.declaresVariable,
    normalizeSelection: selectionNS.normalizeSelection,
    selectionKey: selectionNS.selectionKey, pruneSelection: selectionNS.pruneSelection,
    captureSnapshot: historyNS.captureSnapshot,
    captureLayoutSnapshot: historyNS.captureLayoutSnapshot,
    createHistory: historyNS.createHistory,
    isAiInsertEntry: historyNS.isAiInsertEntry,
    moveRedoToUndo: historyNS.moveRedoToUndo,
    popRedo: historyNS.popRedo, popUndo: historyNS.popUndo,
    pushRedo: historyNS.pushRedo, pushUndo: historyNS.pushUndo,
    pushUndoCoalesced: historyNS.pushUndoCoalesced,
    rebaseTopAfter: historyNS.rebaseTopAfter,
    resetHistory: historyNS.resetHistory,
    restoreLayoutSnapshot: historyNS.restoreLayoutSnapshot,
    restoreSnapshot: historyNS.restoreSnapshot,
    sameSnapshot: historyNS.sameSnapshot,
    serverDocOf: historyNS.serverDocOf,
    topRedo: historyNS.topRedo, topUndo: historyNS.topUndo,
    validateRedo: historyNS.validateRedo, validateUndo: historyNS.validateUndo,
  };
  const names = Object.keys(env);
  const bundle = APP_FUNCTIONS.map(appFunctionText).join("\n");
  const factory = new Function(...names, bundle + "\nreturn {" + APP_FUNCTIONS.join(", ") + "};");
  const api = factory(...names.map((name) => env[name]));
  return { api, state, ctl, calls, env, graphCache, edgeEditor, aiLive, dom };
}

function payloadOf(doc, bindings, shapes) {
  return {
    ok: true, doc, shapes: shapes || {}, scope_shapes: {}, errors: [],
    subgraphs: { bindings: bindings || [], warnings: [] },
  };
}

function initLayout(h) {
  h.state.positions.set(pkey([], "module", "a"), { x: 10, y: 20 });
  h.state.positions.set(pkey([], "variable", "x"), { x: 5, y: 6 });
}

function mapLayout(h) {
  return { positions: Object.fromEntries(h.state.positions), edgeStyles: Object.fromEntries(h.state.edgeStyles) };
}

// --- normal edit, stale and busy through the real controller + app glue -----

test("integration: real app callbacks commit one edit; stale and busy are zero-change and undo/redo use the recorded step", async () => {
  const h = makeHarness(baseDoc());
  initLayout(h);
  const pA = pkey([], "module", "a");
  const pX = pkey([], "variable", "x");
  const frame = h.state.frame;
  const view = h.state.view;
  const beforeDoc = clone(h.state.doc);
  const beforeLayout = mapLayout(h);
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const patch = { positions: { [pA]: { x: 99, y: 88 } } };
  const candidate = clone(beforeDoc);
  candidate.variables.x.description = "AI 集成描述";
  const appliedEntry = {
    op: "describe", scope: [], kind: "variable", name: "x", description: "AI 集成描述",
  };
  const payload = payloadOf(candidate, [], {});
  payload.applied = [appliedEntry];
  const snapshotReq = { reqId: "int-s1", op: "snapshot", args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  const editReq = {
    reqId: "int-e1", op: "edit",
    args: { plan: [appliedEntry], layout: clone(patch) },
    ifRevision: null, expiresAt: timers.now() + 60000,
  };
  const staleReq = {
    reqId: "int-x1", op: "edit",
    args: { plan: [appliedEntry], layout: clone(patch) },
    ifRevision: null, expiresAt: timers.now() + 60000,
  };
  const busyReq = {
    reqId: "int-b1", op: "edit",
    args: { plan: [appliedEntry], layout: clone(patch) },
    ifRevision: null, expiresAt: timers.now() + 60000,
  };
  let current = snapshotReq;
  let snapshotRevision = null;
  let commitRevision = null;
  const prepareBodies = [];
  const commitBodies = [];
  const replyBodies = [];
  const replyById = new Map();
  const transport = makeTransport(({ url, method, body }) => {
    if (url === "/api/ai/status" && method === "GET") {
      return { ok: true, bootId: "boot-int-edit", enabled: true };
    }
    if (url === "/api/ai/next" && method === "POST") {
      assert.deepEqual(body, { bootId: "boot-int-edit" });
      return { ok: true, request: current };
    }
    if (url === "/api/ai/plan/prepare") {
      assert.deepEqual(body, { bootId: "boot-int-edit", reqId: editReq.reqId, epoch: 0 });
      prepareBodies.push(body);
      return { ok: true, prepareId: "p-int-edit", payload: clone(payload), layout: clone(patch) };
    }
    if (url === "/api/ai/plan/commit") {
      assert.deepEqual(Object.keys(body).sort(), ["bootId", "prepareId", "reqId", "revision"]);
      assert.equal(body.bootId, "boot-int-edit");
      assert.equal(body.reqId, editReq.reqId);
      assert.equal(body.prepareId, "p-int-edit");
      assert.equal(typeof body.revision, "string");
      assert.ok(body.revision.length > 0);
      assert.notEqual(body.revision, snapshotRevision);
      commitBodies.push(body);
      commitRevision = body.revision;
      return { ok: true, payload: clone(payload) };
    }
    if (url === "/api/ai/reply") {
      assert.deepEqual(Object.keys(body).sort(), ["bootId", "reqId", "result"]);
      assert.equal(body.bootId, "boot-int-edit");
      replyBodies.push(body);
      replyById.set(body.reqId, body.result);
      assert.equal(Object.hasOwn(body.result, "lastApplied"), false, "native augments lastApplied");
      assert.equal(Object.hasOwn(body.result, "library"), false, "native augments library");
      if (body.reqId === snapshotReq.reqId) {
        assert.equal(body.result.status, "ok");
        snapshotRevision = body.result.revision;
        assert.equal(snapshotRevision, computeRevision(h.api.aiCanvasSnapshot()));
        editReq.ifRevision = snapshotRevision;
        staleReq.ifRevision = snapshotRevision;
        current = editReq;
      } else if (body.reqId === editReq.reqId) {
        assert.equal(body.result.status, "applied");
        assert.equal(body.result.revision, commitRevision);
        assert.deepEqual(body.result.applied, [appliedEntry]);
        assert.equal(Object.hasOwn(body.result, "handle"), false, "plain edit has no handle");
        busyReq.ifRevision = commitRevision;
        current = staleReq;
      } else if (body.reqId === staleReq.reqId) {
        assert.equal(body.result.status, "stale");
        assert.equal(body.result.revision, commitRevision, "stale reports the current post-edit revision");
        assert.ok(Array.isArray(body.result.errors) && body.result.errors.length > 0);
        h.ctl.locked = true; // next valid edit is blocked by the real canWrite gate
        current = busyReq;
      } else if (body.reqId === busyReq.reqId) {
        assert.equal(body.result.status, "busy");
        assert.equal(body.result.revision, commitRevision);
        assert.ok(Array.isArray(body.result.errors) && body.result.errors.length > 0);
        current = null;
      } else {
        throw new Error("unexpected reply " + body.reqId);
      }
      return { ok: true };
    }
    throw new Error("unexpected " + method + " " + url);
  });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot,
    canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive,
    applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: transport.fetch, document, window, timers,
  });
  await live.start();
  await live.pollNow();
  assert.equal(replyById.get(snapshotReq.reqId)?.status, "ok");
  assert.deepEqual(Object.keys(replyById.get(snapshotReq.reqId)).sort(), [
    "bindings", "busy", "dirty", "doc", "layout", "pending", "revision", "scope_shapes", "shapes", "status",
  ]);
  assert.equal(typeof snapshotRevision, "string");
  assert.equal(replyById.get(snapshotReq.reqId).pending, null, "no pending reason stays null, not false");
  assert.equal(replyById.get(snapshotReq.reqId).busy, false);
  assert.equal(replyById.get(snapshotReq.reqId).dirty, false);
  assert.equal(h.state.history.entries.length, 0);
  assert.deepEqual(h.state.doc, beforeDoc);
  assert.deepEqual(mapLayout(h), beforeLayout);

  await live.pollNow(); // valid edit: prepare -> commit -> applyEdit -> reply
  assert.equal(prepareBodies.length, 1);
  assert.equal(commitBodies.length, 1);
  assert.equal(replyById.get(editReq.reqId)?.status, "applied");
  assert.equal(h.state.doc.variables.x.description, "AI 集成描述");
  assert.deepEqual(h.state.positions.get(pA), { x: 99, y: 88 });
  assert.deepEqual(h.state.positions.get(pX), { x: 5, y: 6 });
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.entries[0].label, "AI 编辑");
  assert.equal(h.state.history.entries[0].coalesce, undefined);
  assert.equal(h.state.dirty, true);
  assert.equal(h.state.savedAt, null);
  assert.equal(h.state.frame, frame);
  assert.equal(h.state.view, view);
  assert.equal(h.calls.putKinds.length, 0, "the controller never PUTs or saves");
  assert.equal(h.calls.errors.flat().length, 0);
  const afterEdit = { doc: clone(h.state.doc), layout: mapLayout(h), historyLen: 1, bindings: clone(h.state.bindings) };
  const transportUrlsBeforeStale = transport.urls().slice();

  await live.pollNow(); // stale: old ifRevision, no prepare/commit/apply
  assert.equal(replyById.get(staleReq.reqId)?.status, "stale");
  assert.equal(prepareBodies.length, 1);
  assert.equal(commitBodies.length, 1);
  assert.deepEqual(h.state.doc, afterEdit.doc);
  assert.deepEqual(mapLayout(h), afterEdit.layout);
  assert.equal(h.state.history.entries.length, afterEdit.historyLen);
  assert.deepEqual(h.state.bindings, afterEdit.bindings);

  await live.pollNow(); // busy: real aiCanWrite gate (locked view), no prepare
  assert.equal(replyById.get(busyReq.reqId)?.status, "busy");
  assert.equal(prepareBodies.length, 1);
  assert.equal(commitBodies.length, 1);
  assert.deepEqual(h.state.doc, afterEdit.doc);
  assert.deepEqual(mapLayout(h), afterEdit.layout);
  assert.equal(h.state.history.entries.length, afterEdit.historyLen);
  assert.deepEqual(h.state.bindings, afterEdit.bindings);
  assert.equal(transport.byUrl("/api/ai/plan/prepare").length, 1);
  assert.equal(transport.byUrl("/api/ai/plan/commit").length, 1);
  assert.equal(transport.byUrl("/api/ai/reply").length, 4);
  assert.equal(transport.urls().some((url) => url.includes("/api/model") || url.includes("/api/layout")), false);
  assert.deepEqual(transport.urls().slice(0, 1), ["/api/ai/status"]);
  assert.ok(transportUrlsBeforeStale.includes("/api/ai/plan/prepare"));
  live.stop();
  assert.equal(timers.entries().length, 0);

  // The recorded step is a normal, uncoalesced history entry: the real
  // undo/redo glue restores it through the existing PUT path (never AI again).
  h.ctl.locked = false;
  await h.api.undoHistory();
  assert.deepEqual(h.calls.putKinds, ["undo"]);
  assert.equal(Object.hasOwn(h.state.doc.variables.x, "description"), false);
  assert.deepEqual(h.state.positions.get(pA), { x: 10, y: 20 });
  assert.deepEqual(h.state.positions.get(pX), { x: 5, y: 6 });
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 1);
  await h.api.redoHistory();
  assert.deepEqual(h.calls.putKinds, ["undo", "redo"]);
  assert.equal(h.state.doc.variables.x.description, "AI 集成描述");
  assert.deepEqual(h.state.positions.get(pA), { x: 99, y: 88 });
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
});

// --- AI insert handle, disable authorization, then real undo/redo restore ---

test("integration: insert.apply handle enters real history; disabling stops polling while real undo/redo restore the native snapshot", async () => {
  const h = makeHarness(baseDoc());
  initLayout(h);
  const pA = pkey([], "module", "a");
  const pX = pkey([], "variable", "x");
  const pInst = pkey([], "subgraph", "inst");
  const beforeDoc = clone(h.state.doc);
  const beforeLayout = mapLayout(h);
  const beforePayload = payloadOf(beforeDoc, [], {});
  const afterDoc = clone(beforeDoc);
  docNS.addSubgraph(afterDoc, [], "inst");
  docNS.addVariable(afterDoc, ["inst"], "iv", { dtype: "float32" });
  const binding = {
    path: [], name: "inst", instanceId: "inst-int-7", moduleId: "m1", version: 1,
    definitionDigest: "d1", ports: { p_x: "x", p_out: "iv" },
    portOrder: [{ portId: "p_x", direction: "input", name: "X" },
      { portId: "p_out", direction: "output", name: "OUT" }],
  };
  const afterPayload = payloadOf(afterDoc, [binding], {});
  afterPayload.applied = {
    kind: "insert", path: [], name: "inst", instanceId: "inst-int-7",
    moduleId: "m1", version: 1, definitionDigest: "d1", modelChanged: true,
  };
  const patch = { positions: { [pInst]: { x: 40, y: 50 } } };
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const snapshotReq = { reqId: "int-s2", op: "snapshot", args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  const insertReq = {
    reqId: "int-i1", op: "insert.apply",
    args: {
      path: [], moduleId: "m1", version: 1, name: "inst",
      bindings: { p_x: "x", p_out: "iv" }, expected: "tok-1", layout: clone(patch),
    },
    ifRevision: null, expiresAt: timers.now() + 60000,
  };
  let current = snapshotReq;
  let snapshotRevision = null;
  let commitRevision = null;
  const prepareBodies = [];
  const commitBodies = [];
  const restoreBodies = [];
  const replyById = new Map();
  const transport = makeTransport(({ url, method, body }) => {
    if (url === "/api/ai/status" && method === "GET") {
      return { ok: true, bootId: "boot-int-insert", enabled: true };
    }
    if (url === "/api/ai/next" && method === "POST") {
      assert.deepEqual(body, { bootId: "boot-int-insert" });
      return { ok: true, request: current };
    }
    if (url === "/api/ai/plan/prepare") {
      assert.deepEqual(body, { bootId: "boot-int-insert", reqId: insertReq.reqId, epoch: 0 });
      prepareBodies.push(body);
      return { ok: true, prepareId: "p-int-insert", payload: clone(afterPayload), layout: clone(patch) };
    }
    if (url === "/api/ai/plan/commit") {
      assert.deepEqual(Object.keys(body).sort(), ["bootId", "prepareId", "reqId", "revision"]);
      assert.equal(body.bootId, "boot-int-insert");
      assert.equal(body.reqId, insertReq.reqId);
      assert.equal(body.prepareId, "p-int-insert");
      assert.equal(typeof body.revision, "string");
      assert.notEqual(body.revision, snapshotRevision);
      commitBodies.push(body);
      commitRevision = body.revision;
      return { ok: true, payload: clone(afterPayload), handle: "h-int-opaque" };
    }
    if (url === "/api/ai/reply") {
      assert.deepEqual(Object.keys(body).sort(), ["bootId", "reqId", "result"]);
      assert.equal(body.bootId, "boot-int-insert");
      replyById.set(body.reqId, body.result);
      if (body.reqId === snapshotReq.reqId) {
        assert.equal(body.result.status, "ok");
        snapshotRevision = body.result.revision;
        insertReq.ifRevision = snapshotRevision;
        current = insertReq;
      } else if (body.reqId === insertReq.reqId) {
        assert.equal(body.result.status, "applied");
        assert.equal(body.result.revision, commitRevision);
        assert.equal(Object.hasOwn(body.result, "handle"), false, "trusted handle stays page/native-only");
        current = null;
      } else {
        throw new Error("unexpected reply " + body.reqId);
      }
      return { ok: true };
    }
    if (url === "/api/ai/history/restore") {
      assert.deepEqual(Object.keys(body).sort(), ["bootId", "direction", "epoch", "handle"]);
      assert.equal(body.bootId, "boot-int-insert");
      assert.equal(body.handle, "h-int-opaque");
      assert.equal(body.epoch, 0);
      assert.ok(body.direction === "undo" || body.direction === "redo");
      restoreBodies.push(body);
      return { ok: true, payload: clone(body.direction === "undo" ? beforePayload : afterPayload) };
    }
    throw new Error("unexpected " + method + " " + url);
  });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot,
    canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive,
    applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: transport.fetch, document, window, timers,
  });
  // Real app.mjs undo/redo calls the shared aiLive.restore; point it at our controller.
  h.aiLive.restore = async (handle, direction, epoch) => {
    h.calls.restores.push({ handle, direction, epoch });
    return live.restore(handle, direction, epoch);
  };
  await live.start();
  await live.pollNow(); // snapshot
  assert.equal(typeof snapshotRevision, "string");
  await live.pollNow(); // insert.apply: prepare -> commit -> applyInsert -> reply
  assert.equal(prepareBodies.length, 1);
  assert.equal(commitBodies.length, 1);
  assert.equal(replyById.get(insertReq.reqId)?.status, "applied");
  assert.equal(Object.hasOwn(replyById.get(insertReq.reqId), "handle"), false);
  assert.equal(Object.hasOwn(h.state.doc.modules, "inst"), true);
  assert.deepEqual(h.state.bindings, [binding]);
  assert.deepEqual(h.state.positions.get(pInst), { x: 40, y: 50 });
  assert.deepEqual(h.state.positions.get(pA), { x: 10, y: 20 });
  assert.equal(h.calls.putKinds.length, 0);
  assert.equal(h.state.history.entries.length, 1);
  const entry = h.state.history.entries[0];
  assert.deepEqual(Object.keys(entry).sort(), [
    "afterLayout", "beforeLayout", "epoch", "handle", "kind", "label", "path",
  ]);
  assert.equal(entry.kind, "ai-insert");
  assert.equal(entry.label, "AI 插入");
  assert.equal(entry.handle, "h-int-opaque");
  assert.equal(JSON.stringify(entry).includes("inst-int-7"), false, "no binding snapshot on the page");
  const afterDocState = clone(h.state.doc);
  const afterLayout = mapLayout(h);

  // The native toggle is turned off: polling stops immediately, boot survives.
  const nextBeforeDisable = transport.byUrl("/api/ai/next").length;
  document.dispatch("variai-ai-status", {
    detail: { ok: true, bootId: "boot-int-insert", enabled: false },
  });
  await settle();
  assert.equal(live.getState().enabled, false);
  assert.equal(live.getState().bootId, "boot-int-insert");
  assert.equal(timers.entries().length, 0);
  await live.pollNow();
  assert.equal(transport.byUrl("/api/ai/next").length, nextBeforeDisable,
    "disabled controller does not call next");
  assert.equal(transport.byUrl("/api/ai/history/restore").length, 0);

  // Closing authorization does not destroy the current page history: real
  // undoHistory/redoHistory ask the controller/native handle for snapshots.
  await h.api.undoHistory();
  assert.deepEqual(h.calls.restores, [{ handle: "h-int-opaque", direction: "undo", epoch: 0 }]);
  assert.equal(restoreBodies.length, 1);
  assert.deepEqual(restoreBodies[0], {
    bootId: "boot-int-insert", handle: "h-int-opaque", direction: "undo", epoch: 0,
  });
  assert.deepEqual(h.state.doc, beforeDoc);
  assert.deepEqual(h.state.bindings, []);
  assert.deepEqual(mapLayout(h), beforeLayout);
  assert.equal(h.state.positions.has(pInst), false);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.state.history.redo.length, 1);
  assert.equal(h.calls.putKinds.length, 0, "trusted insert undo never PUTs");
  assert.equal(h.state.dirty, true);

  await h.api.redoHistory();
  assert.deepEqual(h.calls.restores[1], { handle: "h-int-opaque", direction: "redo", epoch: 0 });
  assert.equal(restoreBodies.length, 2);
  assert.deepEqual(restoreBodies[1], {
    bootId: "boot-int-insert", handle: "h-int-opaque", direction: "redo", epoch: 0,
  });
  assert.deepEqual(h.state.doc, afterDocState);
  assert.deepEqual(h.state.bindings, [binding]);
  assert.deepEqual(mapLayout(h), afterLayout);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.redo.length, 0);
  assert.equal(h.state.history.entries[0].handle, "h-int-opaque");
  assert.equal(h.calls.putKinds.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
  assert.equal(transport.urls().some((url) => url.includes("/api/model") || url.includes("/api/layout")), false);
  live.stop();
});

// --- ancestor metadata locks and the 413 short-receipt fallback -----------------

test("integration: locked-root ancestor metadata is rejected while unrelated sibling metadata applies once", async () => {
  const leaf = { op: "Scale", inputs: ["x"], outputs: ["y"] };
  const doc0 = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: {
      outer: { description: "outer", variables: {}, modules: {
        inst: { variables: {}, modules: { leaf: clone(leaf) } },
        sib: { description: "sib", variables: {}, modules: { leaf: clone(leaf) } },
      } },
    },
  };
  const binding = {
    instanceId: "inst_0123456789ab", moduleId: "m1", version: 1, definitionDigest: "d1",
    path: ["outer"], name: "inst", ports: {}, portOrder: [],
  };
  const h = makeHarness(doc0);
  h.state.bindings = [binding];
  const rev0 = computeRevision(h.api.aiCanvasSnapshot());
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const rejected = [
    { id: "anc-params-scope", applied: [{ op: "params", kind: "scope", scope: ["outer"], value: { p: 1 } }] },
    { id: "anc-params-module", applied: [{ op: "params", kind: "module", scope: [], name: "outer", value: { p: 1 } }] },
    { id: "anc-param-defs", applied: [{ op: "param_defs", scope: ["outer"], value: { p: { type: "int", default: 1 } } }] },
    { id: "anc-describe", applied: [{ op: "describe", kind: "module", scope: [], name: "outer", description: "tampered" }] },
    { id: "root-anc-params-scope", applied: [{ op: "params", kind: "scope", scope: [], value: { p: 1 } }] },
  ];
  const sibApplied = [
    { op: "params", kind: "scope", scope: ["outer", "sib"], value: { p: 1 } },
    { op: "params", kind: "module", scope: ["outer"], name: "sib", value: { p: 1 } },
    { op: "param_defs", scope: ["outer", "sib"], value: { p: { type: "int", default: 1 } } },
    { op: "describe", kind: "module", scope: ["outer"], name: "sib", description: "sib-new" },
  ];
  const docSib = clone(doc0);
  docSib.modules.outer.modules.sib.description = "sib-new";
  docSib.modules.outer.modules.sib.params = { p: 1 };
  docSib.modules.outer.modules.sib.paramDefs = { p: { type: "int", default: 1 } };
  const scenarios = rejected.map((entry) => {
    const payload = payloadOf(clone(doc0), [binding], {});
    payload.applied = entry.applied;
    return { id: entry.id, applied: entry.applied, payload };
  });
  const sibPayload = payloadOf(docSib, [binding], {});
  sibPayload.applied = sibApplied;
  scenarios.push({ id: "sib-allowed", applied: sibApplied, payload: sibPayload });
  const requests = scenarios.map((sc) => ({
    reqId: sc.id, op: "edit", args: { plan: sc.applied },
    ifRevision: rev0, expiresAt: timers.now() + 60000,
  }));
  let nextIndex = 0;
  let prepareIndex = 0;
  let commitCount = 0;
  const replyById = new Map();
  const commitBodies = [];
  const transport = makeTransport(({ url, method, body }) => {
    if (url === "/api/ai/status" && method === "GET") {
      return { ok: true, bootId: "boot-int-lock", enabled: true };
    }
    if (url === "/api/ai/next") {
      assert.deepEqual(body, { bootId: "boot-int-lock" });
      return { ok: true, request: requests[nextIndex++] || null };
    }
    if (url === "/api/ai/plan/prepare") {
      const sc = scenarios[prepareIndex++];
      assert.deepEqual(body, { bootId: "boot-int-lock", reqId: sc.id, epoch: 0 });
      return { ok: true, prepareId: "p-" + sc.id, payload: clone(sc.payload), layout: {} };
    }
    if (url === "/api/ai/plan/commit") {
      commitCount += 1;
      commitBodies.push(body);
      assert.deepEqual(Object.keys(body).sort(), ["bootId", "prepareId", "reqId", "revision"]);
      assert.equal(body.reqId, "sib-allowed");
      assert.equal(body.prepareId, "p-sib-allowed");
      assert.notEqual(body.revision, rev0);
      return { ok: true, payload: clone(sibPayload) };
    }
    if (url === "/api/ai/reply") {
      assert.deepEqual(Object.keys(body).sort(), ["bootId", "reqId", "result"]);
      replyById.set(body.reqId, body.result);
      return { ok: true };
    }
    throw new Error("unexpected " + method + " " + url);
  });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot, canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive, applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: transport.fetch, document, window, timers,
  });
  await live.start();
  for (const entry of rejected) {
    await live.pollNow();
    const reply = replyById.get(entry.id);
    assert.equal(reply.status, "rejected", entry.id + " must be rejected");
    assert.ok(reply.errors.some((error) => error.code === "binding-locked"), entry.id + " must be binding-locked");
  }
  assert.equal(prepareIndex, rejected.length);
  assert.equal(commitCount, 0, "no rejected ancestor metadata step may commit");
  assert.equal(h.state.history.entries.length, 0, "no rejected step may apply");
  assert.deepEqual(h.state.doc, doc0);
  assert.deepEqual(h.state.bindings, [binding]);

  await live.pollNow(); // only the unrelated sibling metadata plan is allowed
  assert.equal(replyById.get("sib-allowed").status, "applied");
  assert.equal(prepareIndex, rejected.length + 1);
  assert.equal(commitCount, 1);
  assert.equal(transport.byUrl("/api/ai/plan/commit").length, 1);
  const outer = h.state.doc.modules.outer;
  assert.deepEqual(outer.modules.inst, doc0.modules.outer.modules.inst, "locked root stays intact");
  assert.equal(outer.modules.sib.description, "sib-new");
  assert.deepEqual(outer.modules.sib.params, { p: 1 });
  assert.equal(outer.modules.sib.paramDefs.p.default, 1);
  assert.deepEqual(h.state.bindings, [binding]);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.entries[0].label, "AI 编辑");
  assert.equal(h.calls.putKinds.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
  live.stop();
});

test("integration: binding-changing group reaches the trusted handle, migrates layout and undo/redo restores the native snapshot", async () => {
  const doc0 = boundIntegrationDoc();
  const binding = boundIntegrationBinding();
  const h = makeHarness(doc0);
  h.state.bindings = [binding];
  h.state.path = ["inst"];
  h.state.selection = [{ kind: "module", path: ["inst"], name: "a" }];
  h.state.positions.set(pkey([], "subgraph", "inst"), { x: 11, y: 22 });
  h.state.positions.set(pkey([], "module", "other"), { x: 33, y: 44 });
  const grouped = clone(doc0);
  grouped.modules.G = {
    variables: {},
    modules: { inst: clone(doc0.modules.inst), other: clone(doc0.modules.other) },
  };
  delete grouped.modules.inst;
  delete grouped.modules.other;
  const afterBinding = { ...clone(binding), path: ["G"] };
  const groupEntry = { op: "group", scope: [], name: "G", members: ["inst", "other"], private: [] };
  const afterPayload = payloadOf(grouped, [afterBinding], {});
  afterPayload.applied = [groupEntry];
  const beforePayload = payloadOf(clone(doc0), [clone(binding)], {});
  const scenarios = [{
    reqId: "int-bgroup", plan: [clone(groupEntry)], applied: [clone(groupEntry)],
    payload: afterPayload, beforePayload, afterPayload, handle: "h-int-bgroup",
  }];
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const built = makeEditScenarioTransport({ bootId: "boot-int-bgroup", timers, scenarios });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot, canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive, applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: built.transport.fetch, document, window, timers,
  });
  await live.start();
  await live.pollNow();
  await live.pollNow();
  const reply = built.replyById.get("int-bgroup");
  assert.equal(reply.status, "applied", JSON.stringify(reply));
  assert.equal(Object.hasOwn(reply, "handle"), false, "the trusted handle stays page/native-only");
  assert.deepEqual(h.state.bindings, [afterBinding], "only the binding path prefix moves");
  assert.deepEqual(h.state.path, ["G", "inst"], "navigation follows the moved instance into the group");
  assert.deepEqual(h.state.selection, [{ kind: "module", path: ["G", "inst"], name: "a" }]);
  assert.deepEqual(h.state.positions.get(pkey(["G"], "subgraph", "inst")), { x: 11, y: 22 });
  assert.deepEqual(h.state.positions.get(pkey(["G"], "module", "other")), { x: 33, y: 44 });
  assert.equal(h.state.positions.has(pkey([], "subgraph", "inst")), false);
  assert.equal(h.state.history.entries.length, 1);
  const entry = h.state.history.entries[0];
  assert.equal(entry.kind, "ai-insert");
  assert.equal(entry.handle, "h-int-bgroup");
  assert.equal(entry.label, "AI 编辑");
  assert.equal(JSON.stringify(entry).includes("inst_0123456789ab"), false, "no binding snapshot on the page");
  assert.equal(h.calls.putKinds.length, 0);

  h.aiLive.restore = async (handle, direction, epoch) => {
    h.calls.restores.push({ handle, direction, epoch });
    return live.restore(handle, direction, epoch);
  };
  await h.api.undoHistory();
  assert.deepEqual(h.calls.restores, [{ handle: "h-int-bgroup", direction: "undo", epoch: 0 }]);
  assert.deepEqual(h.state.bindings, [binding]);
  assert.deepEqual(h.state.doc.modules.inst, doc0.modules.inst);
  assert.deepEqual(h.state.path, ["inst"], "undo re-enters the pre-group instance scope");
  assert.deepEqual(h.state.positions.get(pkey([], "subgraph", "inst")), { x: 11, y: 22 });
  assert.deepEqual(h.state.positions.get(pkey([], "module", "other")), { x: 33, y: 44 });
  assert.equal(h.state.history.entries.length, 0);

  await h.api.redoHistory();
  assert.deepEqual(h.calls.restores[1], { handle: "h-int-bgroup", direction: "redo", epoch: 0 });
  assert.deepEqual(h.state.bindings, [afterBinding]);
  assert.deepEqual(h.state.positions.get(pkey(["G"], "subgraph", "inst")), { x: 11, y: 22 });
  assert.equal(h.calls.putKinds.length, 0, "trusted binding group undo/redo never PUTs");
  assert.equal(h.calls.errors.flat().length, 0);
  live.stop();
});

test("integration: releasing a binding group follows conflict renames and restores the released scope on undo", async () => {
  const base = boundIntegrationDoc();
  const doc0 = {
    version: 2,
    variables: clone(base.variables),
    modules: {
      G: { variables: {}, modules: { inst: clone(base.modules.inst), other: clone(base.modules.other) } },
      other: clone(base.modules.other),
    },
  };
  const binding = boundIntegrationBinding({ path: ["G"], name: "inst" });
  const h = makeHarness(doc0);
  h.state.bindings = [binding];
  h.state.path = ["G"];
  h.state.selection = [{ kind: "module", path: ["G"], name: "other" }];
  h.state.positions.set(pkey(["G"], "subgraph", "inst"), { x: 7, y: 8 });
  h.state.positions.set(pkey(["G"], "module", "other"), { x: 9, y: 10 });
  const released = {
    version: 2,
    variables: clone(base.variables),
    modules: {
      inst: clone(base.modules.inst),
      other_2: clone(base.modules.other),
      other: clone(base.modules.other),
    },
  };
  const afterBinding = { ...clone(binding), path: [] };
  const appliedEntry = {
    op: "release", scope: [], name: "G", movedModules: ["inst", "other_2"],
    movedVariables: [], renamedModules: [{ from: "other", to: "other_2" }], renamedVariables: [],
  };
  const afterPayload = payloadOf(released, [afterBinding], {});
  afterPayload.applied = [appliedEntry];
  const beforePayload = payloadOf(clone(doc0), [clone(binding)], {});
  const scenarios = [{
    reqId: "int-brelease", plan: [{ op: "release", scope: [], name: "G" }],
    applied: [appliedEntry], payload: afterPayload, beforePayload, afterPayload, handle: "h-int-brelease",
  }];
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const built = makeEditScenarioTransport({ bootId: "boot-int-brelease", timers, scenarios });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot, canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive, applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: built.transport.fetch, document, window, timers,
  });
  await live.start();
  await live.pollNow();
  await live.pollNow();
  const reply = built.replyById.get("int-brelease");
  assert.equal(reply.status, "applied", JSON.stringify(reply));
  assert.deepEqual(h.state.bindings, [afterBinding]);
  assert.deepEqual(h.state.path, [], "navigation climbs out of the released group");
  assert.deepEqual(h.state.selection, [{ kind: "module", path: [], name: "other_2" }],
    "the moved member follows its real conflict rename");
  assert.deepEqual(h.state.positions.get(pkey([], "subgraph", "inst")), { x: 7, y: 8 });
  assert.deepEqual(h.state.positions.get(pkey([], "module", "other_2")), { x: 9, y: 10 });
  assert.equal(h.state.positions.has(pkey([], "subgraph", "G")), false);
  assert.equal(h.state.history.entries[0].handle, "h-int-brelease");
  assert.equal(h.calls.putKinds.length, 0);

  h.aiLive.restore = async (handle, direction, epoch) => {
    h.calls.restores.push({ handle, direction, epoch });
    return live.restore(handle, direction, epoch);
  };
  await h.api.undoHistory();
  assert.deepEqual(h.calls.restores, [{ handle: "h-int-brelease", direction: "undo", epoch: 0 }]);
  assert.deepEqual(h.state.bindings, [binding]);
  assert.deepEqual(h.state.path, ["G"], "undo re-enters the released scope");
  assert.deepEqual(h.state.positions.get(pkey(["G"], "subgraph", "inst")), { x: 7, y: 8 });
  assert.deepEqual(h.state.positions.get(pkey(["G"], "module", "other")), { x: 9, y: 10 });
  await h.api.redoHistory();
  assert.deepEqual(h.state.bindings, [afterBinding]);
  assert.deepEqual(h.state.path, []);
  assert.equal(h.calls.errors.flat().length, 0);
  live.stop();
});

// --- bound instance rename/delete/rebind through the trusted native handle ----

function boundIntegrationDoc() {
  return {
    version: 2,
    variables: {
      x: { dtype: "float32" }, y: { dtype: "float32" }, z: { dtype: "float32" },
    },
    modules: {
      inst: {
        description: "old",
        variables: { t: { dtype: "float32" } },
        modules: {
          a: { op: "Scale", inputs: ["x"], outputs: ["t"] },
          b: { op: "Scale", inputs: ["t"], outputs: ["y"] },
        },
      },
      other: { op: "Scale", inputs: ["x"], outputs: ["y"] },
    },
  };
}

function boundIntegrationBinding(overrides = {}) {
  return {
    instanceId: "inst_0123456789ab", moduleId: "mod_0123456789ab", version: 1,
    definitionDigest: "a".repeat(64), snapshotDigest: "b".repeat(64),
    path: [], name: "inst", ports: { p_x: "x", p_y: "y" },
    portOrder: [
      { portId: "p_x", direction: "input", name: "X" },
      { portId: "p_y", direction: "output", name: "Y" },
    ],
    moduleName: "Pack", category: "tools",
    ...overrides,
  };
}

function makeBoundTransport(options) {
  const { doc0, binding, payload, beforePayload, editedReqId, handle, bootId } = options;
  const timers = options.timers;
  const snapshotReq = {
    reqId: "int-bs-" + editedReqId, op: "snapshot", args: {},
    ifRevision: null, expiresAt: timers.now() + 60000,
  };
  const editReq = {
    reqId: editedReqId, op: "edit", args: clone(options.args),
    ifRevision: null, expiresAt: timers.now() + 60000,
  };
  let current = snapshotReq;
  const replyById = new Map();
  const prepareBodies = [];
  const commitBodies = [];
  const restoreBodies = [];
  const transport = makeTransport(({ url, method, body }) => {
    if (url === "/api/ai/status" && method === "GET") {
      return { ok: true, bootId, enabled: true };
    }
    if (url === "/api/ai/next" && method === "POST") {
      return { ok: true, request: current };
    }
    if (url === "/api/ai/plan/prepare") {
      prepareBodies.push(clone(body));
      return { ok: true, prepareId: "p-" + editedReqId, payload: clone(payload), layout: {} };
    }
    if (url === "/api/ai/plan/commit") {
      commitBodies.push(clone(body));
      return { ok: true, payload: clone(payload), handle };
    }
    if (url === "/api/ai/reply") {
      assert.deepEqual(Object.keys(body).sort(), ["bootId", "reqId", "result"]);
      replyById.set(body.reqId, clone(body.result));
      if (body.reqId === snapshotReq.reqId) {
        editReq.ifRevision = body.result.revision;
        current = editReq;
      } else if (body.reqId === editedReqId) {
        current = null;
      }
      return { ok: true };
    }
    if (url === "/api/ai/history/restore") {
      restoreBodies.push(clone(body));
      return { ok: true, payload: clone(body.direction === "undo" ? beforePayload : payload) };
    }
    throw new Error("unexpected " + method + " " + url);
  });
  return { transport, snapshotReq, editReq, replyById, prepareBodies, commitBodies, restoreBodies, doc0, binding };
}

test("integration: bound instance rename commits with the trusted handle, migrates layout and enters real history", async () => {
  const doc0 = boundIntegrationDoc();
  const binding = boundIntegrationBinding();
  const h = makeHarness(doc0);
  h.state.bindings = [binding];
  const pInst = pkey([], "subgraph", "inst");
  h.state.positions.set(pInst, { x: 11, y: 22 });
  const renamedDoc = clone(doc0);
  renamedDoc.modules.inst2 = clone(doc0.modules.inst);
  delete renamedDoc.modules.inst;
  const renamedBinding = { ...clone(binding), name: "inst2" };
  const appliedEntry = { op: "rename", kind: "module", scope: [], name: "inst", to: "inst2" };
  const payload = payloadOf(renamedDoc, [renamedBinding], {});
  payload.applied = [appliedEntry];
  const beforePayload = payloadOf(clone(doc0), [binding], {});
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const built = makeBoundTransport({
    doc0, binding, payload, beforePayload, editedReqId: "int-rename",
    handle: "h-int-rename", bootId: "boot-int-bound", timers,
    args: { plan: [clone(appliedEntry)] },
  });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot, canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive, applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: built.transport.fetch, document, window, timers,
  });
  h.aiLive.restore = async (handle, direction, epoch) => {
    h.calls.restores.push({ handle, direction, epoch });
    return live.restore(handle, direction, epoch);
  };
  await live.start();
  await live.pollNow();
  await live.pollNow();
  const reply = built.replyById.get("int-rename");
  assert.equal(reply.status, "applied");
  assert.equal(Object.hasOwn(reply, "handle"), false, "trusted handle stays page/native-only");
  assert.deepEqual(reply.applied, [appliedEntry]);
  assert.equal(built.commitBodies.length, 1);
  assert.equal(h.state.doc.modules.inst, undefined);
  assert.equal(h.state.doc.modules.inst2.modules.a.inputs[0], "x");
  assert.deepEqual(h.state.bindings, [renamedBinding]);
  assert.deepEqual(h.state.positions.get(pkey([], "subgraph", "inst2")), { x: 11, y: 22 });
  assert.equal(h.state.positions.has(pInst), false);
  assert.equal(h.state.history.entries.length, 1);
  const entry = h.state.history.entries[0];
  assert.equal(entry.kind, "ai-insert");
  assert.equal(entry.label, "AI 编辑");
  assert.equal(entry.handle, "h-int-rename");
  assert.equal(JSON.stringify(entry).includes("inst_0123456789ab"), false, "no binding snapshot on the page");
  assert.equal(h.calls.putKinds.length, 0);
  assert.equal(h.state.dirty, true);

  await h.api.undoHistory();
  assert.deepEqual(h.calls.restores, [{ handle: "h-int-rename", direction: "undo", epoch: 0 }]);
  assert.equal(built.restoreBodies.length, 1);
  assert.deepEqual(built.restoreBodies[0], {
    bootId: "boot-int-bound", handle: "h-int-rename", direction: "undo", epoch: 0,
  });
  assert.equal(h.state.doc.modules.inst2, undefined);
  assert.deepEqual(h.state.doc.modules.inst, doc0.modules.inst);
  assert.deepEqual(h.state.bindings, [binding]);
  assert.equal(h.state.history.entries.length, 0);
  assert.equal(h.calls.putKinds.length, 0, "trusted binding edit undo never PUTs");
  assert.equal(h.calls.errors.flat().length, 0);
  live.stop();
});

test("integration: bound instance deletion commits with the trusted handle and drops the binding immediately", async () => {
  const doc0 = boundIntegrationDoc();
  const binding = boundIntegrationBinding();
  const h = makeHarness(doc0);
  h.state.bindings = [binding];
  const pInst = pkey([], "subgraph", "inst");
  h.state.positions.set(pInst, { x: 5, y: 6 });
  const afterDoc = clone(doc0);
  delete afterDoc.modules.inst;
  const appliedEntry = { op: "delete_selection", scope: [], items: [{ kind: "subgraph", name: "inst" }] };
  const payload = payloadOf(afterDoc, [], {});
  payload.applied = [appliedEntry];
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const built = makeBoundTransport({
    doc0, binding, payload, beforePayload: payloadOf(clone(doc0), [binding], {}),
    editedReqId: "int-delete", handle: "h-int-delete", bootId: "boot-int-bound", timers,
    args: { plan: [clone(appliedEntry)] },
  });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot, canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive, applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: built.transport.fetch, document, window, timers,
  });
  await live.start();
  await live.pollNow();
  await live.pollNow();
  assert.equal(built.replyById.get("int-delete").status, "applied");
  assert.equal(h.state.doc.modules.inst, undefined);
  assert.deepEqual(h.state.bindings, []);
  assert.equal(h.state.positions.has(pInst), false);
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.entries[0].handle, "h-int-delete");
  assert.equal(h.state.history.entries[0].label, "AI 编辑");
  assert.equal(h.calls.putKinds.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
  live.stop();
});

test("integration: explicit rebind adopts the rewritten leaves and updated ports through the trusted handle", async () => {
  const doc0 = boundIntegrationDoc();
  doc0.modules.inst.modules.b.inputs = ["x"];
  const binding = boundIntegrationBinding({ snapshotDigest: "b".repeat(64) });
  const h = makeHarness(doc0);
  h.state.bindings = [binding];
  const afterDoc = clone(doc0);
  afterDoc.modules.inst.modules.a.inputs = ["z"];
  afterDoc.modules.inst.modules.b.inputs = ["z"];
  const reboundBinding = {
    ...clone(binding), ports: { p_x: "z", p_y: "y" }, snapshotDigest: "f".repeat(64),
  };
  const appliedEntry = { op: "rebind", scope: [], name: "inst", ports: { p_x: "z" } };
  const payload = payloadOf(afterDoc, [reboundBinding], {});
  payload.applied = [appliedEntry];
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const built = makeBoundTransport({
    doc0, binding, payload, beforePayload: payloadOf(clone(doc0), [binding], {}),
    editedReqId: "int-rebind", handle: "h-int-rebind", bootId: "boot-int-bound", timers,
    args: { plan: [clone(appliedEntry)] },
  });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot, canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive, applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: built.transport.fetch, document, window, timers,
  });
  await live.start();
  await live.pollNow();
  await live.pollNow();
  const reply = built.replyById.get("int-rebind");
  assert.equal(reply.status, "applied");
  assert.deepEqual(reply.applied, [appliedEntry]);
  assert.deepEqual(h.state.doc.modules.inst.modules.a.inputs, ["z"]);
  assert.deepEqual(h.state.doc.modules.inst.modules.b.inputs, ["z"]);
  assert.deepEqual(h.state.bindings[0].ports, { p_x: "z", p_y: "y" });
  assert.equal(h.state.history.entries.length, 1);
  assert.equal(h.state.history.entries[0].handle, "h-int-rebind");
  assert.equal(h.state.history.entries[0].label, "AI 编辑");
  assert.equal(h.calls.putKinds.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
  live.stop();
});

test("integration: HTTP 413 gets a same-reqId short rejected receipt, redelivers only it, and ready empty polls avoid snapshots", async () => {
  const h = makeHarness(baseDoc());
  initLayout(h);
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const hugeReq = { reqId: "huge-s1", op: "snapshot", args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  const smallReq = { reqId: "small-s1", op: "snapshot", args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  let current = hugeReq;
  let bigSent = 0;
  let shortSent = 0;
  let smallSent = 0;
  let loseShortOnce = true;
  let snapshotCalls = 0;
  const shortResults = [];
  const transport = makeTransport(({ url, method, body }) => {
    if (url === "/api/ai/status" && method === "GET") {
      return { ok: true, bootId: "boot-int-413", enabled: true };
    }
    if (url === "/api/ai/next") {
      assert.deepEqual(body, { bootId: "boot-int-413" });
      return { ok: true, request: current };
    }
    if (url === "/api/ai/reply") {
      const result = body.result;
      if (body.reqId === hugeReq.reqId && Object.prototype.hasOwnProperty.call(result, "doc")) {
        bigSent += 1;
        return { __response: { ok: false, status: 413, json: async () => ({
          ok: false, status: "rejected",
          errors: [{ path: "reply", code: "too-large", message: "request body too large" }],
        }) } };
      }
      if (body.reqId === hugeReq.reqId) {
        shortSent += 1;
        shortResults.push(clone(result));
        if (loseShortOnce) { loseShortOnce = false; return { __throw: true, message: "short fallback reply lost" }; }
        current = null;
        return { ok: true };
      }
      if (body.reqId === smallReq.reqId) {
        smallSent += 1;
        current = null;
        return { ok: true };
      }
      throw new Error("unexpected reply " + body.reqId);
    }
    throw new Error("unexpected " + method + " " + url);
  });
  const live = createAiLive({
    snapshot: () => { snapshotCalls += 1; return h.api.aiCanvasSnapshot(); },
    canWrite: h.api.aiCanWrite, exclusive: h.api.aiExclusive,
    applyEdit: h.api.aiApplyEdit, applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: transport.fetch, document, window, timers,
  });
  await live.start();
  await live.pollNow();
  assert.equal(bigSent, 1, "the big snapshot reply was attempted once and got HTTP 413");
  assert.equal(shortSent, 1, "the same reqId immediately retried with a short rejected too-large receipt");
  assert.equal(current, hugeReq, "a lost short fallback leaves the request pending");
  const shortResult = shortResults[0];
  assert.equal(shortResult.status, "rejected");
  assert.ok(shortResult.errors.some((error) => error.code === "too-large"));
  for (const forbidden of ["doc", "layout", "bindings", "shapes", "scope_shapes"]) {
    assert.equal(Object.hasOwn(shortResult, forbidden), false, "fallback must omit " + forbidden);
  }
  assert.ok(JSON.stringify(shortResult).length < 500);
  assert.equal(h.state.history.entries.length, 0);
  await live.pollNow(); // redelivery after the lost short fallback
  assert.equal(bigSent, 1, "the oversized receipt must never be resent");
  assert.equal(shortSent, 2);
  assert.deepEqual(shortResults[1], shortResult);
  assert.equal(current, null);
  current = smallReq;
  await live.pollNow(); // a later small request still flows normally
  assert.equal(smallSent, 1);
  assert.equal(bigSent, 1);
  assert.equal(shortSent, 2);
  assert.equal(transport.byUrl("/api/ai/reply").length, 4, "one 413 big attempt + two short attempts + one small reply");
  assert.equal(h.state.history.entries.length, 0);
  // ready makes an idle poll avoid snapshot copies while still asking next.
  const snapshotsBefore = snapshotCalls;
  const nextBefore = transport.byUrl("/api/ai/next").length;
  await live.pollNow();
  assert.equal(snapshotCalls, snapshotsBefore, "ready empty poll must not copy the snapshot");
  assert.equal(transport.byUrl("/api/ai/next").length, nextBefore + 1);
  assert.equal(live.getState().unreplied, 0);
  assert.equal(live.getState().pendingCommits, 0);
  live.stop();
});

// --- group / rename-ancestor / release navigation and layout --------------

function groupIntegrationDoc() {
  const doc = docNS.emptyDoc();
  docNS.addVariable(doc, [], "x", { dtype: "float32" });
  docNS.addVariable(doc, [], "y", { dtype: "float32" });
  docNS.addModule(doc, [], "a", "Scale", ["x"], ["y"], {});
  docNS.addModule(doc, [], "b", "Scale", ["x"], ["y"], {});
  docNS.addSubgraph(doc, [], "sub");
  docNS.addModule(doc, ["sub"], "inner", "Scale", ["x"], [], {});
  return doc;
}

function makeEditScenarioTransport({ bootId, timers, scenarios }) {
  const snapshotReq = {
    reqId: "snap-" + bootId, op: "snapshot", args: {}, ifRevision: null,
    expiresAt: timers.now() + 60000,
  };
  const byId = new Map(scenarios.map((sc) => [sc.reqId, sc]));
  const order = scenarios.slice();
  const editReqs = new Map(order.map((sc) => [sc.reqId, {
    reqId: sc.reqId, op: "edit",
    args: { plan: clone(sc.plan), ...(sc.layout ? { layout: clone(sc.layout) } : {}) },
    ifRevision: null, expiresAt: timers.now() + 60000,
  }]));
  let current = snapshotReq;
  const replyById = new Map();
  const prepareBodies = [];
  const commitBodies = [];
  const restoreBodies = [];
  const transport = makeTransport(({ url, method, body }) => {
    if (url === "/api/ai/status" && method === "GET") return { ok: true, bootId, enabled: true };
    if (url === "/api/ai/next") return { ok: true, request: current };
    if (url === "/api/ai/plan/prepare") {
      prepareBodies.push(clone(body));
      const sc = byId.get(body.reqId);
      assert.ok(sc, "prepare for a known scenario " + body.reqId);
      return { ok: true, prepareId: "p-" + sc.reqId, payload: clone(sc.payload), layout: sc.layout ? clone(sc.layout) : {} };
    }
    if (url === "/api/ai/plan/commit") {
      commitBodies.push(clone(body));
      const sc = byId.get(body.reqId);
      const out = { ok: true, payload: clone(sc.payload) };
      if (sc.handle) out.handle = sc.handle;
      return out;
    }
    if (url === "/api/ai/reply") {
      replyById.set(body.reqId, clone(body.result));
      if (body.reqId === snapshotReq.reqId) {
        editReqs.get(order[0].reqId).ifRevision = body.result.revision;
        current = editReqs.get(order[0].reqId);
      } else {
        const at = order.findIndex((sc) => sc.reqId === body.reqId);
        const next = order[at + 1];
        if (next) {
          editReqs.get(next.reqId).ifRevision = body.result.revision;
          current = editReqs.get(next.reqId);
        } else {
          current = null;
        }
      }
      return { ok: true };
    }
    if (url === "/api/ai/history/restore") {
      restoreBodies.push(clone(body));
      const sc = [...byId.values()].find((entry) => entry.handle === body.handle);
      assert.ok(sc, "restore for a known handle " + body.handle);
      return { ok: true, payload: clone(body.direction === "undo" ? sc.beforePayload : sc.afterPayload) };
    }
    throw new Error("unexpected " + method + " " + url);
  });
  return { transport, snapshotReq, replyById, prepareBodies, commitBodies, restoreBodies, editReqs };
}

test("integration: group, rename of the group ancestor and release converge path/selection/layout through the real controller", async () => {
  const doc0 = groupIntegrationDoc();
  const h = makeHarness(doc0);
  h.state.path = ["sub"];
  h.state.selection = [{ kind: "module", path: ["sub"], name: "inner" }];
  h.state.positions.set(pkey([], "module", "a"), { x: 10, y: 10 });
  h.state.positions.set(pkey([], "module", "b"), { x: 20, y: 20 });
  h.state.positions.set(pkey([], "subgraph", "sub"), { x: 30, y: 30 });
  h.state.positions.set(pkey(["sub"], "module", "inner"), { x: 40, y: 40 });
  const groupedDoc = clone(doc0);
  groupedDoc.modules.G = {
    variables: {},
    modules: { a: clone(doc0.modules.a), b: clone(doc0.modules.b), sub: clone(doc0.modules.sub) },
  };
  delete groupedDoc.modules.a;
  delete groupedDoc.modules.b;
  delete groupedDoc.modules.sub;
  const groupEntry = { op: "group", scope: [], name: "G", members: ["a", "b", "sub"], private: [] };
  const releaseEntry = {
    op: "release", scope: [], name: "G", movedModules: ["a", "b", "sub"], movedVariables: [],
    renamedModules: [], renamedVariables: [],
  };
  const scenarios = [
    { reqId: "int-group", plan: [groupEntry], applied: [groupEntry], payload: payloadOf(groupedDoc, [], {}) },
    { reqId: "int-release", plan: [{ op: "release", scope: [], name: "G" }], applied: [releaseEntry], payload: payloadOf(doc0, [], {}) },
    {
      reqId: "int-cycle",
      plan: [groupEntry, { op: "rename", kind: "module", scope: [], name: "G", to: "G2" }, { op: "release", scope: [], name: "G2" }],
      applied: [
        groupEntry,
        { op: "rename", kind: "module", scope: [], name: "G", to: "G2" },
        { ...releaseEntry, name: "G2" },
      ],
      layout: { positions: { [pkey([], "module", "a")]: { x: 71, y: 72 } } },
      payload: payloadOf(doc0, [], {}),
    },
  ];
  for (const scenario of scenarios) scenario.payload.applied = scenario.applied;
  const timers = makeTimers();
  const document = makeDocument();
  const window = makeWindow();
  const built = makeEditScenarioTransport({ bootId: "boot-int-group", timers, scenarios });
  const live = createAiLive({
    snapshot: h.api.aiCanvasSnapshot, canWrite: h.api.aiCanWrite,
    exclusive: h.api.aiExclusive, applyEdit: h.api.aiApplyEdit,
    applyInsert: h.api.aiApplyInsert,
    ready: () => Boolean(h.state.doc) && !h.state.aiApplying,
    fetch: built.transport.fetch, document, window, timers,
  });
  await live.start();
  await live.pollNow(); // snapshot
  await live.pollNow();
  assert.equal(built.replyById.get("int-group").status, "applied");
  assert.equal(h.state.doc.modules.a, undefined);
  assert.deepEqual(h.state.path, ["G", "sub"], "navigation follows the member into the new group");
  assert.deepEqual(h.state.selection, [{ kind: "module", path: ["G", "sub"], name: "inner" }]);
  assert.deepEqual(h.state.positions.get(pkey(["G"], "module", "a")), { x: 10, y: 10 });
  assert.deepEqual(h.state.positions.get(pkey(["G", "sub"], "module", "inner")), { x: 40, y: 40 });
  assert.equal(h.calls.putKinds.length, 0);

  await live.pollNow();
  assert.equal(built.replyById.get("int-release").status, "applied");
  assert.deepEqual(h.state.path, ["sub"], "release lands back on the member scope");
  assert.deepEqual(h.state.selection, [{ kind: "module", path: ["sub"], name: "inner" }]);
  assert.deepEqual(h.state.positions.get(pkey([], "module", "a")), { x: 10, y: 10 });
  assert.deepEqual(h.state.positions.get(pkey(["sub"], "module", "inner")), { x: 40, y: 40 });

  await live.pollNow();
  assert.equal(built.replyById.get("int-cycle").status, "applied");
  assert.deepEqual(h.state.path, ["sub"], "group -> rename -> release leaves navigation unchanged");
  assert.deepEqual(h.state.selection, [{ kind: "module", path: ["sub"], name: "inner" }]);
  assert.deepEqual(h.state.positions.get(pkey([], "module", "a")), { x: 71, y: 72 }, "layout patch applies on the composed layout");
  assert.deepEqual(h.state.positions.get(pkey(["sub"], "module", "inner")), { x: 40, y: 40 });
  assert.equal(h.state.history.entries.length, 3);
  assert.equal(h.calls.putKinds.length, 0);
  assert.equal(h.calls.errors.flat().length, 0);
  live.stop();
});
