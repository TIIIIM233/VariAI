// Independent fake-environment regression for native catalog refresh: one gated
// POST, catalog/library/shape-only adoption, cache/panel invalidation, busy and
// automatic handling, and AI-adoption inspector keys. No browser/server/model.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as docNS from "../../src/vari_ai/app/static/doc.mjs";
import { isPlainObject } from "../../src/vari_ai/app/static/param-schema.mjs";
import { embeddedRequestValues } from "../../src/vari_ai/app/static/embedded-variables.mjs";

const APP = readFileSync(new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url), "utf8");
const HTML = readFileSync(new URL("../../src/vari_ai/app/static/index.html", import.meta.url), "utf8");
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Extract one top-level app.mjs function (same pattern as ai-live tests). */
function fn(name) {
  const at = APP.indexOf("function " + name + "(");
  assert.notEqual(at, -1, "app.mjs must define " + name);
  const start = APP.slice(Math.max(0, at - 6), at) === "async " ? at - 6 : at;
  let end = APP.indexOf("\n}\n", at);
  let len = 3;
  if (end === -1) { end = APP.indexOf("\n}\r\n", at); len = 4; }
  assert.notEqual(end, -1, "unterminated app.mjs function " + name);
  return APP.slice(start, end + len);
}

const FUNCTIONS = [
  "issue", "messageOf", "payloadErrors", "shapeTable", "scopeTable",
  "rememberKnownShapeOps", "annotateOpOrigins", "documentBusy", "busyMessage", "isDirty",
  "canvasGestureActive", "aiTextEntryControl", "aiControlVisible", "aiUncommittedInput",
  "aiPendingState", "aiWriteBlockReason", "aiCanWrite", "embeddedPendingValues",
  "embeddedHasPending", "embeddedRefreshPending", "refreshBlockReason", "setRefreshStatus",
  "planCatalogRefresh", "catalogRefreshAvailable", "refreshCatalog", "onRefreshClick",
  "handleRefreshKey", "metaEditorSignature", "aiAdoptPayload",
];

function makeState() {
  const doc = docNS.emptyDoc();
  docNS.addVariable(doc, [], "x", { dtype: "float32", shape: ["B"] });
  docNS.addVariable(doc, [], "y", { dtype: "float32" });
  docNS.addModule(doc, [], "m", "Scale", ["x"], ["y"], {});
  return {
    doc, shapes: { x: ["old"] }, scopeShapes: { "": { x: ["old"] } },
    ops: [{ op: "Old", fields: [] }], opsRevision: 4, pendingOp: "Old", docVersion: 9,
    path: ["block"], selection: [{ kind: "module", path: ["block"], name: "m" }],
    drafts: new Set(), fieldTimer: null, fieldPromise: null, fieldSaving: false, fieldQueued: false, fieldPending: false,
    putInFlight: 0, putKind: null, aiApplying: false, aiRestoring: false, catalogRefreshing: false,
    dirty: true, savedAt: new Date(1700000000000), saving: false, serverVersion: 7,
    pendingJump: null, varSaving: false, fieldTarget: null, editBase: null, putChain: Promise.resolve(),
    wireDrag: null, pointerDrag: null, marqueeDrag: null, panDrag: null, paletteDrag: null,
    expandedSubgraphs: new Set(), previewRawLayout: false, releasePending: false, ignorePortClick: false,
    positions: new Map([["k", { x: 1, y: 2 }]]), edgeStyles: new Map([["e", { mode: "elbow" }]]),
    layoutSavedKey: "layout-key", layoutWarning: "keep-warning", frame: { x: 1, y: 2, w: 3, h: 4 },
    front: ["k"], clipboard: { token: "clip" }, view: { zoom: 1.25, panX: 3, panY: 4 },
    spaceHeld: false, panSuppressClick: false, bindings: [{ instanceId: "b0", name: "inst" }],
    library: { available: true, modules: [{ moduleId: "old", version: 1 }], warning: null },
    originHints: new Map([["h", { moduleName: "m" }]]),
    history: { entries: [{ label: "edit" }], redo: [], epoch: 3, limit: 50 },
    arrowHold: null, nudge: null, pendingDrop: null, detailsOpen: true, groupDetailsOpen: false,
    fieldRenderKey: "field-key", metaSaving: false, metaRevision: 2, metaRenderKey: "meta-key",
    portStage: null, portStageSubmitting: false,
    refreshNotice: "", refreshNoticeKind: "", refreshNoticeTitle: "",
  };
}

function success(extra = {}) {
  return {
    ok: true,
    ops: [{ op: "Scale", fields: [{ name: "factor" }], origin: "module" }, { op: "Softmax", fields: [], origin: "shape" }],
    shapes: { x: ["B", "S"], y: ["B", "S"] },
    scope_shapes: { "": { x: ["B", "S"], y: ["B", "S"] } },
    library: { ok: true, available: true, modules: [{ moduleId: "m1", version: 8 }] },
    ...extra,
  };
}

/** Bundle the real app functions against explicit fake shell dependencies. */
function harness(options = {}) {
  const calls = { fetch: [], render: 0, renderBusy: 0, renderOpPicker: 0, renderPalette: 0,
    renderErrors: [], adoptShapes: 0, withDrafts: 0, aiPlainToMap: 0, markServerChanged: 0, renderRefreshing: [] };
  const ctl = { dialog: false, edgeActive: false, locked: false, elements: null,
    native: options.native !== false, hasButton: options.button !== false, handler: options.handler || (() => success()) };
  const state = makeState();
  const graphCache = { signature: "stale" };
  let lastExactRoutes = [{ old: true }];
  let lastExactPathKey = "old-path";
  const knownShapeOps = new Set();
  const embeddedUI = { busy: false, ctx: null };
  const els = { refreshCatalog: ctl.hasButton ? { hidden: true, disabled: false } : null,
    busy: { textContent: "", hidden: true, dataset: {}, style: {}, title: "" } };
  const document = { body: { tagName: "BODY" }, activeElement: null,
    getElementById(id) { return id === "vai-ai-live" ? (ctl.native ? { id } : null) : (ctl.elements ? ctl.elements[id] || null : null); } };
  async function fetchJson(url, init = {}) {
    const entry = { url, method: init.method || "GET", headers: init.headers || {}, body: init.body };
    calls.fetch.push(entry);
    return ctl.handler(entry);
  }
  const env = {
    state, els, document, graphCache, embeddedUI, embeddedPreviewTimer: null, knownShapeOps,
    lastExactRoutes, lastExactPathKey, fetchJson, getScope: docNS.getScope, formatShape: docNS.formatShape,
    embeddedRequestValues, isPlainObject, catalogEntry: (op) => state.ops.find((entry) => entry.op === op) || null,
    metaBindingFor: () => null, isLockedView: () => ctl.locked, anyDialogOpen: () => ctl.dialog,
    edgeActive: () => ctl.edgeActive, nudgeScheduler: null, paletteBodyPress: null,
    selectedModule: () => null, selectedVariable: () => null, nextSubgraphName: () => "group_1",
    render: () => { calls.render += 1; calls.renderRefreshing.push(state.catalogRefreshing); },
    renderBusy: () => {
      calls.renderBusy += 1;
      const notice = state.refreshNotice || "";
      if (state.catalogRefreshing) {
        Object.assign(els.busy, { hidden: false, textContent: "正在刷新算子与组合模块…", title: "" });
        els.busy.dataset.state = "";
        els.busy.style.color = "";
      } else if (notice) {
        Object.assign(els.busy, { hidden: false, title: state.refreshNoticeTitle || notice,
          textContent: notice.length > 28 ? notice.slice(0, 27) + "…" : notice });
        els.busy.dataset.state = state.refreshNoticeKind || "";
        els.busy.style.color = state.refreshNoticeKind === "error" ? "var(--danger)" : "";
      } else {
        Object.assign(els.busy, { hidden: true, textContent: "", title: "" });
        els.busy.dataset.state = "";
        els.busy.style.color = "";
      }
    }, renderOpPicker: () => { calls.renderOpPicker += 1; },
    renderPalette: () => { calls.renderPalette += 1; }, renderErrors: (errors) => { calls.renderErrors.push(errors); },
    adoptShapes: (payload) => { calls.adoptShapes += 1; state.shapes = payload.shapes || {}; state.scopeShapes = payload.scope_shapes || {}; if (payload.subgraphs) state.bindings = payload.subgraphs.bindings || []; },
    withDrafts: (doc) => { calls.withDrafts += 1; return doc; },
    aiPlainToMap: (value) => { calls.aiPlainToMap += 1; return new Map(Object.entries(value || {}).map(([k, v]) => [k, clone(v)])); },
    markServerChanged: () => { calls.markServerChanged += 1; state.serverVersion += 1; state.dirty = true; state.savedAt = null; },
  };
  const names = Object.keys(env);
  const extra = "\nfunction __route() { return [lastExactRoutes, lastExactPathKey]; }";
  const api = new Function(...names, FUNCTIONS.map(fn).join("\n") + extra
    + "\nreturn {" + [...FUNCTIONS, "__route"].join(", ") + "};")(...names.map((name) => env[name]));
  return { api, state, ctl, calls, graphCache, els, document, embeddedUI, knownShapeOps, route: () => api.__route() };
}

function snap(h) {
  const s = h.state;
  return clone({ ops: s.ops, opsRevision: s.opsRevision, library: s.library, shapes: s.shapes,
    scopeShapes: s.scopeShapes, pendingOp: s.pendingOp, fieldRenderKey: s.fieldRenderKey,
    metaRenderKey: s.metaRenderKey, route: h.route(), doc: s.doc, bindings: s.bindings,
    positions: [...s.positions], history: s.history, originHints: [...s.originHints] });
}

function embeddedCtx() {
  return { rows: [{ key: "W", dtype: "int32", shapeText: "" }], current: { W: { dtype: "float32" } },
    defaults: { W: { dtype: "float32" } }, dirty: false, inFlight: 0 };
}

test("toolbar: hidden compact refresh beside save, native-only reveal, status and F5", async () => {
  const at = HTML.indexOf('id="refresh-catalog"');
  assert.ok(at > HTML.indexOf('id="save"') && at < HTML.indexOf("</header>"));
  const button = HTML.slice(HTML.lastIndexOf("<button", at), HTML.indexOf("</button>", at) + 9);
  assert.match(button, /\bhidden\b/);
  assert.match(button, /<svg[^>]*class="icon"/);
  assert.match(button, />\s*刷新\s*</);
  const title = /title="([^"]*)"/.exec(button)[1];
  for (const word of ["算子", "组合模块", "推断", "不重载模型"]) assert.ok(title.includes(word), "title mentions " + word);
  assert.ok(HTML.includes('<span id="busy" class="busy" aria-live="polite" hidden></span>'), "feedback reuses #busy");
  assert.equal((HTML.match(/<script[^>]*src="\/app\.mjs"/g) || []).length, 1);
  assert.match(APP, /refreshCatalog:\s*\(\)\s*=>\s*refreshCatalog\(true\)/);
  assert.ok(APP.includes("els.refreshCatalog.hidden = false"));
  assert.ok(APP.includes('els.refreshCatalog.addEventListener("click", onRefreshClick)'));
  for (const name of ["refreshCatalog", "planCatalogRefresh", "refreshBlockReason", "handleRefreshKey"]) {
    assert.ok(!fn(name).includes("setTimeout") && !fn(name).includes("setInterval"), name + " adds no timer");
  }
  for (const name of ["saveModel", "putModel", "postAction", "aiExclusive", "renderBusy"]) {
    assert.ok(fn(name).includes("state.catalogRefreshing"), name + " respects the refresh gate");
  }
  assert.ok(fn("renderBusy").includes("state.aiApplying"), "renderBusy blocks fields during AI apply too");
  assert.ok(fn("renderBusy").includes("state.refreshNotice"), "renderBusy owns refresh feedback");
  assert.ok(fn("renderHeader").includes("state.catalogRefreshing"), "save and refresh buttons sync with refresh");
  assert.ok(fn("aiUncommittedInput").includes("meta-editor-status"), "invalid meta draft blocks adoption");
  const old = harness({ button: false });
  assert.equal(old.api.catalogRefreshAvailable(), false);
  let prevented = 0;
  assert.equal(old.api.handleRefreshKey({ key: "F5", repeat: false, preventDefault() { prevented += 1; } }), false);
  assert.equal(prevented, 0);
  old.api.onRefreshClick();
  assert.equal(old.calls.fetch.length, 0);
  const web = harness({ native: false });
  assert.equal(web.api.catalogRefreshAvailable(), false);
  assert.equal(web.api.handleRefreshKey({ key: "F5", repeat: false, preventDefault() {} }), false);
  const h = harness();
  assert.equal(h.api.catalogRefreshAvailable(), true);
  let hit = 0;
  assert.equal(h.api.handleRefreshKey({ key: "F5", repeat: false, preventDefault() { hit += 1; } }), true);
  assert.equal(hit, 1);
  assert.equal(h.calls.fetch.length, 1);
  h.api.handleRefreshKey({ key: "F5", repeat: true, preventDefault() { hit += 1; } });
  assert.equal(hit, 2);
  assert.equal(h.calls.fetch.length, 1, "F5 repeat never re-enters");
  await new Promise((resolve) => setImmediate(resolve));
});

test("refreshCatalog: one gated POST updates only catalog/library/shapes and derived caches", async () => {
  const h = harness();
  const refs = {};
  for (const key of ["doc", "bindings", "positions", "edgeStyles", "view", "frame", "path", "selection", "clipboard", "history", "originHints", "savedAt"]) refs[key] = h.state[key];
  for (const key of ["doc", "bindings"]) Object.freeze(h.state[key]);
  const before = snap(h);
  assert.equal(await h.api.refreshCatalog(false), true);
  assert.equal(h.calls.fetch.length, 1);
  assert.deepEqual(h.calls.fetch[0], { url: "/api/desktop/refresh", method: "POST", headers: { "Content-Type": "application/json", "X-VariAI-Request": "1" }, body: "{}" });
  const expected = success();
  assert.deepEqual(h.state.ops, expected.ops);
  assert.equal(h.state.opsRevision, 5);
  assert.ok(h.knownShapeOps.has("Softmax"));
  assert.deepEqual(h.state.shapes, expected.shapes);
  assert.deepEqual(h.state.scopeShapes, expected.scope_shapes);
  assert.deepEqual(h.state.library, { available: true, modules: expected.library.modules, warning: null });
  assert.equal(h.state.pendingOp, "");
  assert.equal(h.state.fieldRenderKey, null);
  assert.equal(h.state.metaRenderKey, null);
  assert.equal(h.graphCache.signature, null);
  assert.deepEqual(h.route(), [[], null]);
  for (const kind of ["adoptShapes", "withDrafts", "aiPlainToMap", "markServerChanged"]) assert.equal(h.calls[kind], 0, kind);
  assert.equal(h.calls.renderErrors.length, 0, "existing error list is not cleared");
  assert.deepEqual([h.calls.render, h.calls.renderOpPicker, h.calls.renderPalette], [1, 1, 1]);
  assert.deepEqual(h.calls.renderRefreshing, [false]);
  for (const key of ["doc", "bindings", "positions", "edgeStyles", "view", "frame", "path", "selection", "clipboard", "history", "originHints", "savedAt"]) assert.equal(h.state[key], refs[key], key + " keeps its reference");
  const after = snap(h);
  for (const key of ["doc", "bindings", "positions", "history", "originHints"]) assert.deepEqual(after[key], before[key], key + " unchanged");
  assert.deepEqual([h.state.dirty, h.state.savedAt, h.state.serverVersion, h.state.docVersion], [true, refs.savedAt, 7, 9]);
  const status = h.els.busy;
  assert.equal(status.hidden, false);
  assert.equal(status.dataset.state, "ok");
  assert.equal(status.textContent, "算子与图库已刷新");
  assert.equal(status.style.color, "");
  assert.equal(status.title, status.textContent);
});

test("refreshCatalog keeps the old library and reports a warning when the refreshed library is unavailable", async () => {
  const oldLibrary = { available: true, modules: [{ moduleId: "old", version: 1 }], warning: null };
  for (const library of [
    { ok: true, available: false, modules: [], warning: { message: "库文件损坏" } },
    { ok: false, errors: [{ path: "", message: "无法读取库" }] },
    undefined,
  ]) {
    const h = harness({ handler: () => success({ library }) });
    h.state.library = oldLibrary;
    h.state.pendingOp = "Softmax";
    assert.equal(await h.api.refreshCatalog(false), true);
    assert.equal(h.state.library, oldLibrary, "old library preserved");
    assert.equal(h.state.pendingOp, "Softmax", "selected op survives the refreshed catalog");
    assert.deepEqual(h.state.ops.map((entry) => entry.op), ["Scale", "Softmax"]);
    assert.deepEqual(h.state.shapes, success().shapes);
    assert.equal(h.calls.adoptShapes, 0);
    const text = h.els.busy.textContent;
    assert.equal(h.els.busy.hidden, false);
    assert.match(text, /算子与推断已刷新/);
    assert.match(text, /保留原有/);
    if (library && library.warning) assert.match(text, /库文件损坏/);
  }
  const h = harness({ handler: () => success({ library: { ok: true, available: true, modules: [] } }) });
  assert.equal(await h.api.refreshCatalog(false), true);
  assert.deepEqual(h.state.library, { available: true, modules: [], warning: null });
  assert.equal(h.els.busy.textContent, "算子与图库已刷新");
});

test("refreshCatalog refuses busy/draft/dialog/input states; automatic is silent and later retries", async () => {
  const blockers = [
    ["wire put", (h) => { h.state.putInFlight = 1; h.state.putKind = "wire"; }, (h) => { h.state.putInFlight = 0; h.state.putKind = null; }],
    ["field debounce", (h) => { h.state.fieldTimer = 1; }, (h) => { h.state.fieldTimer = null; }],
    ["field edit", (h) => { h.state.editBase = { doc: {} }; }, (h) => { h.state.editBase = null; }],
    ["meta save", (h) => { h.state.metaSaving = true; }, (h) => { h.state.metaSaving = false; }],
    ["save", (h) => { h.state.saving = true; }, (h) => { h.state.saving = false; }],
    ["port stage", (h) => { h.state.portStage = { involved: new Set() }; }, (h) => { h.state.portStage = null; }],
    ["AI apply", (h) => { h.state.aiApplying = true; }, (h) => { h.state.aiApplying = false; }],
    ["drafts", (h) => { h.state.drafts.add(JSON.stringify(["d"])); }, (h) => { h.state.drafts.clear(); }],
    ["dialog", (h) => { h.ctl.dialog = true; }, (h) => { h.ctl.dialog = false; }],
    ["text input", (h) => { h.document.activeElement = { tagName: "INPUT", type: "text", isContentEditable: false }; }, (h) => { h.document.activeElement = null; }],
    ["invalid meta draft", (h) => { h.ctl.elements = { "meta-editor-status": { hidden: false, dataset: { tone: "warn" }, offsetParent: {} } }; }, (h) => { h.ctl.elements = null; }],
    ["embedded instance edit", (h) => { h.embeddedUI.ctx = embeddedCtx(); }, (h) => { h.embeddedUI.ctx = null; }],
  ];
  for (const [name, block, clear] of blockers) {
    const h = harness();
    block(h);
    const prior = [h.els.busy.textContent, h.els.busy.hidden];
    assert.equal(await h.api.refreshCatalog(true), false, name);
    assert.equal(h.calls.fetch.length, 0, name);
    assert.equal(h.calls.render, 0, name);
    assert.deepEqual([h.els.busy.textContent, h.els.busy.hidden], prior, name + " automatic is silent");
    assert.equal(await h.api.refreshCatalog(false), false, name + " manual refused");
    assert.equal(h.calls.fetch.length, 0, name + " manual no request");
    assert.equal(h.els.busy.hidden, false, name + " manual feedback visible");
    assert.ok(h.els.busy.textContent.trim().length > 0, name + " manual feedback readable");
    clear(h);
    assert.equal(await h.api.refreshCatalog(true), true, name + " later automatic succeeds");
    assert.equal(h.calls.fetch.length, 1, name + " later prompt requests");
  }
  // A clean embedded context (dirty defaults false, no edits) never blocks auto refresh.
  const clean = harness();
  clean.embeddedUI.ctx = { rows: [{ key: "W", dtype: "float32", shapeText: "" }], current: { W: { dtype: "float32" } }, defaults: { W: { dtype: "float32" } }, dirty: false, inFlight: 0 };
  assert.equal(await clean.api.refreshCatalog(true), true);
  assert.equal(clean.calls.fetch.length, 1);
});

test("refreshCatalog failures are readable, change nothing, preserve errors and allow manual retry", async () => {
  for (const entry of [
    [() => { throw new Error("网络中断"); }, /网络中断/],
    [() => ({ ok: false, errors: [{ path: "", message: "算子定义无效: boom" }] }), /算子定义无效: boom/],
    [() => ({ ok: true, ops: "nope" }), /算子目录/],
    [() => ({ ok: true, ops: [], shapes: null, scope_shapes: {} }), /形状推断/],
  ]) {
    const h = harness({ handler: entry[0] });
    const before = snap(h);
    assert.equal(await h.api.refreshCatalog(false), false);
    assert.equal(h.state.catalogRefreshing, false);
    assert.equal(h.api.documentBusy(), false);
    assert.equal(h.calls.fetch.length, 1);
    assert.deepEqual([h.calls.render, h.calls.renderOpPicker, h.calls.renderPalette, h.calls.renderErrors.length], [0, 0, 0, 0]);
    assert.deepEqual(snap(h), before, "failed refresh changes no state or errors");
    const status = h.els.busy;
    assert.equal(status.hidden, false);
    assert.equal(status.dataset.state, "error");
    assert.match(status.textContent, /刷新失败/);
    assert.match(status.textContent, entry[1]);
    assert.match(status.style.color, /danger/);
  }
  let attempt = 0;
  const h = harness({ handler: () => (++attempt === 1 ? { ok: false, errors: [{ path: "", message: "坏文件" }] } : success()) });
  assert.equal(await h.api.refreshCatalog(false), false);
  assert.equal(await h.api.refreshCatalog(false), true, "manual retry after failure works");
  assert.deepEqual([h.calls.fetch.length, h.els.busy.dataset.state, h.els.busy.textContent], [2, "ok", "算子与图库已刷新"]);
});

test("refreshCatalog owns the busy gate while pending; duplicate clicks and F5 cannot re-enter", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({ handler: async () => { await gate; return success(); } });
  h.state.dirty = false;
  h.state.savedAt = null;
  const started = h.api.refreshCatalog(false);
  assert.equal(h.state.catalogRefreshing, true);
  assert.equal(h.api.documentBusy(), true);
  assert.equal(h.api.isDirty(), false, "refresh never marks the document dirty");
  assert.equal(h.api.aiCanWrite().ok, false, "AI never mistakes refresh for idle");
  assert.match(h.api.aiCanWrite().errors[0].message, /刷新/);
  assert.ok(h.api.aiPendingState().reasons.includes("refreshing"));
  assert.match(h.els.busy.textContent, /正在刷新/);
  assert.equal(await h.api.refreshCatalog(false), false);
  h.api.onRefreshClick();
  assert.equal(h.api.handleRefreshKey({ key: "F5", repeat: false, preventDefault() {} }), true);
  assert.equal(h.calls.fetch.length, 1, "no duplicate request while pending");
  release();
  assert.equal(await started, true);
  assert.deepEqual([h.state.catalogRefreshing, h.api.documentBusy(), h.api.isDirty(), h.api.aiCanWrite().ok], [false, false, false, true]);
  assert.deepEqual([h.state.dirty, h.state.savedAt, h.calls.fetch.length], [false, null, 1]);
  assert.deepEqual(h.calls.renderRefreshing, [false]);
  h.ctl.handler = () => success();
  assert.equal(await h.api.refreshCatalog(false), true, "later manual refresh allowed again");
  assert.equal(h.calls.fetch.length, 2);
});

test("AI adoption refreshes same-selection inspector caches; variable meta key tracks dtype/shape", async () => {
  const h = harness();
  h.state.ops = [{ op: "Scale", fields: [], origin: "module" }];
  const node = h.state.doc.variables.x;
  const target = { kind: "variable", name: "x", path: [], node };
  const key0 = h.api.metaEditorSignature(target);
  node.dtype = "int16";
  assert.notEqual(h.api.metaEditorSignature(target), key0, "dtype is in the meta key");
  node.dtype = "float32";
  node.shape = ["B", "N"];
  assert.notEqual(h.api.metaEditorSignature(target), key0, "shape is in the meta key");
  for (const name of ["aiApplyEdit", "aiApplyInsert", "restoreAiInsert"]) {
    assert.ok(fn(name).includes("aiAdoptPayload("), name + " adopts through aiAdoptPayload");
  }
  const refs = { selection: h.state.selection, path: h.state.path, view: h.state.view, history: h.state.history };
  const docVersion = h.state.docVersion;
  const next = clone(h.state.doc);
  next.variables.x.dtype = "int32";
  next.variables.x.shape = ["B", "N"];
  h.api.aiAdoptPayload({ doc: next, shapes: { x: ["B", "N"] }, scope_shapes: { "": { x: ["B", "N"] } },
    subgraphs: { bindings: [{ instanceId: "b1" }], warnings: [] } }, { positions: { p: { x: 9, y: 8 } }, edgeStyles: {} });
  assert.equal(h.state.doc, next);
  assert.deepEqual([h.state.fieldRenderKey, h.state.metaRenderKey, h.graphCache.signature], [null, null, null]);
  assert.deepEqual([h.state.docVersion, h.calls.markServerChanged], [docVersion + 1, 1]);
  for (const key of Object.keys(refs)) assert.equal(h.state[key], refs[key], key + " untouched");
  const keyAfter = h.api.metaEditorSignature({ kind: "variable", name: "x", path: [], node: h.state.doc.variables.x });
  assert.notEqual(keyAfter, key0, "same-selection variable gets a fresh metadata key");
});
