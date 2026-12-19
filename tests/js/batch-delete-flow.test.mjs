import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as selectionNS from "../../src/vari_ai/app/static/selection.mjs";
import * as docNS from "../../src/vari_ai/app/static/doc.mjs";
import * as deleteStateNS from "../../src/vari_ai/app/static/delete-state.mjs";
import * as edgeNS from "../../src/vari_ai/app/static/edge-edit.mjs";
import * as subgraphNS from "../../src/vari_ai/app/static/subgraph.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.join(HERE, "../../src/vari_ai/app/static");
const APP_SOURCE = readFileSync(path.join(STATIC_DIR, "app.mjs"), "utf8");

const dkey = (scopePath, name) => JSON.stringify([...scopePath, name]);
const clone = (value) => JSON.parse(JSON.stringify(value));

function extractFunction(source, name) {
  const needle = "function " + name + "(";
  const at = source.indexOf(needle);
  if (at === -1) return null;
  let start = at;
  if (source.slice(at - 6, at) === "async ") start = at - 6;
  let endIdx = source.indexOf("\n}\n", at);
  let endLen = 3;
  if (endIdx === -1) {
    endIdx = source.indexOf("\r\n}\r\n", at);
    endLen = 5;
  }
  if (endIdx === -1) return null;
  return { text: source.slice(start, endIdx + endLen) };
}

function draftRefs(drafts) {
  const refs = [];
  for (const key of drafts || []) {
    try {
      const arr = JSON.parse(key);
      if (Array.isArray(arr) && arr.length) {
        const refName = arr[arr.length - 1];
        const refPath = arr.slice(0, -1);
        if (typeof refName === "string") refs.push({ path: refPath, name: refName });
      }
    } catch { /* draft set only holds JSON keys */ }
  }
  return refs;
}

function makeEnv(overrides) {
  overrides = overrides || {};
  const calls = {
    batch: 0, moduleDel: 0, variableDel: 0, put: 0, putKind: null, payload: null,
    undo: [], errors: [], setSelection: null, rendered: 0, forget: [], renderPaths: [],
  };
  const state = {
    wireDrag: false, pointerDrag: false, marqueeDrag: false, panDrag: false, paletteDrag: false,
    selection: [], doc: docNS.emptyDoc(), path: [],
    drafts: new Set(), positions: new Map(), edgeStyles: new Map(), originHints: new Map(),
    docVersion: 1, history: { epoch: 0 }, editBase: null, varSaving: false, portStage: null,
    view: { zoom: 1, panX: 0, panY: 0 },
  };
  docNS.addVariable(state.doc, [], "x", { dtype: "float32" });
  docNS.addVariable(state.doc, [], "y", { dtype: "float32" });
  docNS.addVariable(state.doc, [], "v", { dtype: "float32" });
  docNS.addModule(state.doc, [], "a", "Scale", ["x"], ["y"], {});
  docNS.addModule(state.doc, [], "b", "Scale", ["x"], ["v"], {});

  const ctl = {
    selectedNode: () => null,
    selectedVariable: () => null,
    editBlocked: () => false,
    isLockedView: () => false,
    flush: async () => true,
    putMode: "accept",
    onPut: null,
  };
  Object.assign(ctl, overrides);

  const els = { canvas: { scrollLeft: 0, scrollTop: 0 } };
  // A real repaint walks the current scope; a deleted path must never reach it.
  const render = () => {
    calls.rendered += 1;
    calls.renderPaths.push([...(state.path || [])]);
    if (state.doc) {
      docNS.getScope(state.doc, state.path);
    }
  };

  const mocks = {
    state: state,
    issue: (p, msg) => ({ path: p, message: msg }),
    messageOf: (e) => (e && e.message) ? e.message : String(e),
    renderErrors: (errs) => { calls.errors.push(errs); },
    render: render,
    els: els,
    editBlocked: () => ctl.editBlocked(),
    isLockedView: () => ctl.isLockedView(),
    busyMessage: () => "系统忙碌，请稍候",
    selectedNode: () => ctl.selectedNode(),
    selectedVariable: () => ctl.selectedVariable(),
    deleteSelectedModule: async () => { calls.moduleDel += 1; },
    deleteSelectedVariable: async () => { calls.variableDel += 1; },
    deleteSelectedBatch: async () => { calls.batch += 1; },
    setSelection: (items, source) => {
      calls.setSelection = {
        items: clone(items), source: source, path: clone(state.path), frame: state.frame,
        panX: state.view.panX, panY: state.view.panY, zoom: state.view.zoom,
        scrollLeft: els.canvas.scrollLeft, scrollTop: els.canvas.scrollTop,
      };
      state.selection = items;
      // The real setSelection is the single selection write path and repaints.
      render();
    },
    flushFieldEdits: () => ctl.flush(),
    cloneDoc: (d) => clone(d),
    snapshotLocal: () => ({ doc: state.doc }),
    undoSnapshot: () => ({ before: true }),
    recordUndo: (label, before, p, epoch) => {
      calls.undo.push({ label: label, before: before, path: p, epoch: epoch });
    },
    samePath: (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((s, i) => s === b[i]),
    isDraft: (itemPath, name) => state.drafts.has(dkey(itemPath || [], name)),
    withoutDrafts: (doc, drafts) => docNS.withoutModules(doc, draftRefs(drafts || state.drafts)),
    withDrafts: (serverDoc, localDoc) => docNS.withModules(serverDoc, localDoc, draftRefs(state.drafts)),
    accepted: (payload) => Boolean(payload && payload.ok),
    payloadErrors: (payload, fallback) => (payload && Array.isArray(payload.errors) && payload.errors.length) ? payload.errors : fallback,
    adoptShapes: () => {},
    forgetPositionsForDelete: (itemPath, name, kind) => { calls.forget.push({ path: itemPath, name: name, kind: kind }); },
    putModel: async (makeBody, kind) => {
      calls.put += 1;
      calls.putKind = kind;
      let body;
      try { body = makeBody(); } catch (e) { body = { makeBodyError: String((e && e.message) || e) }; }
      calls.payload = body;
      if (typeof ctl.onPut === "function") await ctl.onPut(body);
      if (ctl.putMode === "stale") {
        state.docVersion += 1;
        docNS.addVariable(state.doc, [], "newerMarker", { dtype: "float32" });
      }
      if (ctl.putMode === "throw") throw new Error("network down");
      if (ctl.putMode === "reject") return { ok: false, errors: ["服务器拒绝该删除"] };
      return { ok: true, doc: body };
    },
  };

  const env = { ...selectionNS, ...docNS, ...deleteStateNS, ...edgeNS, ...subgraphNS, ...mocks };
  return { env: env, state: state, calls: calls, ctl: ctl, els: els };
}

function compileReal(name, env) {
  const fn = extractFunction(APP_SOURCE, name);
  assert.ok(fn, "app.mjs must define function " + name);
  const names = Object.keys(env).filter((n) => n !== "default");
  const factory = new Function(...names, fn.text + "\nreturn " + name + ";");
  return factory(...names.map((n) => env[n]));
}

async function runDeleteSelected(h) {
  const impl = compileReal("deleteSelected", h.env);
  return await impl();
}

async function runBatch(h) {
  const impl = compileReal("deleteSelectedBatch", h.env);
  return await impl();
}

test("多选路由到批删，单选/拖拽/只读阻止保持原行为", async () => {
  let h = makeEnv();
  h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "y", path: [] }];
  await runDeleteSelected(h);
  assert.equal(h.calls.batch, 1);
  assert.equal(h.calls.moduleDel, 0);

  h = makeEnv({ selectedNode: () => ({ kind: "module", name: "a", path: [] }) });
  h.state.selection = [{ kind: "module", name: "a", path: [] }];
  await runDeleteSelected(h);
  assert.equal(h.calls.moduleDel, 1);
  assert.equal(h.calls.batch, 0);

  h = makeEnv();
  h.state.wireDrag = true;
  h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "y", path: [] }];
  await runDeleteSelected(h);
  assert.equal(h.calls.batch, 0);
  assert.equal(h.calls.errors.length, 0);

  h = makeEnv({ editBlocked: () => true, isLockedView: () => true });
  h.state.selection = [{ kind: "module", name: "a", path: [] }];
  await runDeleteSelected(h);
  assert.equal(h.calls.moduleDel, 0);
  assert.equal(h.calls.batch, 0);
  assert.ok(h.calls.errors.flat().some((e) => e && e.message && e.message.includes("锁定视图只读")));
});

test("真实 removeSelection：a+y 同批成功，a+v 预检拒绝且整批不变", () => {
  const mk = () => {
    const d = docNS.emptyDoc();
    docNS.addVariable(d, [], "x", { dtype: "float32" });
    docNS.addVariable(d, [], "y", { dtype: "float32" });
    docNS.addVariable(d, [], "v", { dtype: "float32" });
    docNS.addModule(d, [], "a", "Scale", ["x"], ["y"], {});
    docNS.addModule(d, [], "b", "Scale", ["x"], ["v"], {});
    return d;
  };
  let d = mk();
  const ret = docNS.removeSelection(d, [], [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "y", path: [] }]);
  assert.equal(ret, d);
  assert.equal(Object.hasOwn(d.modules, "a"), false);
  assert.equal(Object.hasOwn(d.variables, "y"), false);
  assert.equal(Object.hasOwn(d.modules, "b"), true);
  assert.equal(Object.hasOwn(d.variables, "x"), true);
  assert.equal(Object.hasOwn(d.variables, "v"), true);

  d = mk();
  const before = clone(d);
  assert.throws(() => docNS.removeSelection(d, [], [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "v", path: [] }]));
  assert.deepEqual(d, before);
  assert.equal(Object.hasOwn(d.modules, "a"), true);
  assert.equal(Object.hasOwn(d.variables, "v"), true);
  assert.equal(Object.hasOwn(d.modules, "b"), true);
});

test("批删成功：真实删除、PUT 执行 makeBody 回显、一笔保存一次撤销并清选区", async () => {
  const h = makeEnv();
  h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "y", path: [] }];
  const originalDoc = h.state.doc;
  await runBatch(h);
  assert.equal(h.calls.put, 1);
  assert.equal(h.calls.putKind, "delete");
  const body = h.calls.payload;
  assert.ok(body);
  assert.equal(Object.hasOwn(body.modules, "a"), false);
  assert.equal(Object.hasOwn(body.variables, "y"), false);
  assert.equal(Object.hasOwn(body.modules, "b"), true);
  assert.equal(Object.hasOwn(body.variables, "x"), true);
  assert.equal(Object.hasOwn(body.variables, "v"), true);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), false);
  assert.equal(Object.hasOwn(h.state.doc.variables, "y"), false);
  assert.equal(Object.hasOwn(h.state.doc.modules, "b"), true);
  assert.deepEqual(h.state.doc, body);
  assert.notEqual(h.state.doc, originalDoc);
  assert.equal(h.calls.undo.length, 1);
  assert.equal(h.calls.undo[0].label, "删除选中项");
  assert.ok(h.calls.setSelection);
  assert.deepEqual(h.calls.setSelection.items, []);
  assert.equal(h.calls.setSelection.source, "delete");
  assert.equal(h.calls.errors.flat().length, 0);
  const f = h.calls.forget;
  assert.ok(f.some((x) => x.name === "a" && x.kind === "module"));
  assert.ok(f.some((x) => x.name === "y" && x.kind === "variable"));
  assert.equal(f.some((x) => x.name === "y" && x.kind !== "variable"), false);
  assert.equal(f.some((x) => x.name === "a" && x.kind === "variable"), false);
});

test("全草稿批删只改本地：不 PUT，一次撤销并清选区", async () => {
  const h = makeEnv();
  h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "module", name: "b", path: [] }];
  h.state.drafts = new Set([dkey([], "a"), dkey([], "b")]);
  await runBatch(h);
  assert.equal(h.calls.put, 0);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), false);
  assert.equal(Object.hasOwn(h.state.doc.modules, "b"), false);
  assert.equal(h.calls.undo.length, 1);
  assert.ok(h.calls.setSelection);
  assert.deepEqual(h.calls.setSelection.items, []);
  assert.equal(h.calls.errors.flat().length, 0);
});

test("混合草稿走一笔 PUT，草稿不进请求体，接受后无幽灵草稿", async () => {
  const h = makeEnv();
  h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "module", name: "b", path: [] }];
  h.state.drafts = new Set([dkey([], "a")]);
  await runBatch(h);
  assert.equal(h.calls.put, 1);
  const body = h.calls.payload;
  assert.ok(body);
  assert.equal(Object.hasOwn(body.modules, "a"), false);
  assert.equal(Object.hasOwn(body.modules, "b"), false);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), false);
  assert.equal(Object.hasOwn(h.state.doc.modules, "b"), false);
  assert.equal(h.calls.undo.length, 1);
  assert.deepEqual(h.calls.setSelection.items, []);
});

test("PUT 拒绝时原样保留、不清选区且无撤销历史", async () => {
  const h = makeEnv({ putMode: "reject" });
  h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "y", path: [] }];
  const originalDoc = h.state.doc;
  const originalSelection = clone(h.state.selection);
  await runBatch(h);
  assert.equal(h.calls.put, 1);
  assert.equal(h.state.doc, originalDoc);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), true);
  assert.equal(Object.hasOwn(h.state.doc.variables, "y"), true);
  assert.equal(h.calls.undo.length, 0);
  assert.equal(h.calls.setSelection, null);
  assert.deepEqual(h.state.selection, originalSelection);
  assert.ok(h.calls.errors.flat().length > 0);
});

test("flush 期间两个真实多选集合变更则中止，不误删新选区", async () => {
  const h = makeEnv();
  h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "y", path: [] }];
  const originalDoc = h.state.doc;
  let resolveFlush = null;
  h.ctl.flush = () => new Promise((resolve) => { resolveFlush = resolve; });
  const impl = compileReal("deleteSelectedBatch", h.env);
  const pending = impl();
  let next = selectionNS.toggleSelection([], { kind: "module", name: "b", path: [] });
  next = selectionNS.toggleSelection(next, { kind: "variable", name: "v", path: [] });
  h.state.selection = next;
  resolveFlush(true);
  await pending;
  assert.equal(h.calls.put, 0);
  assert.equal(h.calls.undo.length, 0);
  assert.equal(h.calls.setSelection, null);
  assert.equal(h.state.doc, originalDoc);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), true);
  assert.equal(Object.hasOwn(h.state.doc.variables, "y"), true);
});

test("跨层混选整批预检拒绝，不发生部分删除", async () => {
  const h = makeEnv();
  docNS.addSubgraph(h.state.doc, [], "g");
  docNS.addModule(h.state.doc, ["g"], "inner", "Scale", ["x"], ["y"], {});
  h.state.selection = [
    { kind: "module", name: "a", path: [] },
    { kind: "module", name: "inner", path: ["g"] },
  ];
  const originalDoc = h.state.doc;
  const originalSelection = clone(h.state.selection);
  await runBatch(h);
  assert.equal(h.calls.put, 0);
  assert.equal(h.calls.undo.length, 0);
  assert.equal(h.calls.setSelection, null);
  assert.deepEqual(h.state.selection, originalSelection);
  assert.equal(h.state.doc, originalDoc);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), true);
  assert.equal(Object.hasOwn(docNS.getScope(h.state.doc, ["g"]).modules, "inner"), true);
  assert.ok(h.calls.errors.flat().length > 0);
});

test("PUT 回包到达时文档已有新版本则不覆盖新文档", async () => {
  const h = makeEnv({ putMode: "stale" });
  h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "y", path: [] }];
  const originalDoc = h.state.doc;
  const originalSelection = clone(h.state.selection);
  await runBatch(h);
  assert.equal(h.calls.put, 1);
  assert.ok(h.calls.payload);
  assert.equal(Object.hasOwn(h.calls.payload.modules, "a"), false);
  assert.equal(h.state.docVersion, 2);
  assert.equal(h.state.doc, originalDoc);
  assert.equal(Object.hasOwn(h.state.doc.variables, "newerMarker"), true);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), true);
  assert.equal(Object.hasOwn(h.state.doc.variables, "y"), true);
  assert.equal(h.calls.undo.length, 0);
  assert.equal(h.calls.setSelection, null);
  assert.deepEqual(h.state.selection, originalSelection);
});

const SAVED_FRAME = { x: 11, y: -7, w: 640, h: 360 };
const SAVED_VIEW = { zoom: 1.25, panX: 44, panY: -18 };
const SAVED_SCROLL = { left: 61, top: 82 };

function saveViewState(h) {
  h.state.frame = { ...SAVED_FRAME };
  h.state.view = { ...SAVED_VIEW };
  h.els.canvas.scrollLeft = SAVED_SCROLL.left;
  h.els.canvas.scrollTop = SAVED_SCROLL.top;
}

/** Mimic the scope navigation a user can perform while the delete PUT is in flight. */
function navigateTo(h, scopePath, selection) {
  h.state.path = [...scopePath];
  saveViewState(h);
  h.state.selection = clone(selection);
}

/** Hold the PUT open so a test can navigate before the server replies. */
function gatedPut(h) {
  let enteredResolve;
  let releaseResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const gate = new Promise((resolve) => { releaseResolve = resolve; });
  h.ctl.putMode = "defer";
  h.ctl.onPut = async () => {
    enteredResolve();
    await gate;
  };
  return { entered: entered, release: () => releaseResolve() };
}

test("PUT 在途进入待删子图深层：成功时在渲染前回到原 scope 并重置取景", async () => {
  const h = makeEnv();
  docNS.addSubgraph(h.state.doc, [], "outer");
  docNS.addSubgraph(h.state.doc, ["outer"], "g");
  docNS.addSubgraph(h.state.doc, ["outer", "g"], "inner");
  docNS.addSubgraph(h.state.doc, ["outer", "g", "inner"], "deep");
  docNS.addModule(h.state.doc, ["outer", "g", "inner", "deep"], "m", "Scale", ["x"], ["y"], {});
  docNS.addModule(h.state.doc, ["outer"], "oa", "Scale", ["x"], ["y"], {});
  h.state.path = ["outer"];
  h.state.selection = [
    { kind: "subgraph", name: "g", path: ["outer"] },
    { kind: "module", name: "oa", path: ["outer"] },
  ];
  const deepPath = ["outer", "g", "inner", "deep"];
  const deepSelection = [{ kind: "module", name: "m", path: deepPath }];
  const gate = gatedPut(h);
  const pending = runBatch(h);
  await gate.entered;
  navigateTo(h, deepPath, deepSelection);
  assert.deepEqual(h.state.path, deepPath);
  gate.release();
  await pending;

  assert.equal(h.calls.put, 1);
  assert.deepEqual(h.state.path, ["outer"], "fall back to the scope where the batch was planned");
  assert.equal(h.state.frame, null);
  assert.equal(h.state.view.zoom, SAVED_VIEW.zoom);
  assert.equal(h.state.view.panX, 0);
  assert.equal(h.state.view.panY, 0);
  assert.equal(h.els.canvas.scrollLeft, 0);
  assert.equal(h.els.canvas.scrollTop, 0);
  assert.ok(h.calls.setSelection, "falling back clears the stale selection");
  assert.deepEqual(h.calls.setSelection.items, []);
  assert.equal(h.calls.setSelection.source, "delete");
  // The scope must already be valid when the clear-selection repaint starts.
  assert.deepEqual(h.calls.setSelection.path, ["outer"]);
  assert.equal(h.calls.setSelection.frame, null);
  assert.equal(h.calls.setSelection.panX, 0);
  assert.equal(h.calls.setSelection.panY, 0);
  assert.ok(h.calls.renderPaths.length >= 1);
  for (const renderedPath of h.calls.renderPaths) assert.deepEqual(renderedPath, ["outer"]);
  assert.equal(h.calls.undo.length, 1);
  assert.equal(h.calls.undo[0].label, "删除选中项");
  assert.deepEqual(h.calls.undo[0].path, ["outer"]);
  assert.equal(h.calls.errors.flat().length, 0);
  const outer = docNS.getScope(h.state.doc, ["outer"]);
  assert.equal(Object.hasOwn(outer.modules, "g"), false);
  assert.equal(Object.hasOwn(outer.modules, "oa"), false);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), true);
  assert.deepEqual(h.state.selection, []);
});

test("PUT 在途进入兄弟子图：保留有效作用域与选区，仍渲染并记一次撤销", async () => {
  const h = makeEnv();
  docNS.addSubgraph(h.state.doc, [], "g");
  docNS.addSubgraph(h.state.doc, ["g"], "inner");
  docNS.addSubgraph(h.state.doc, [], "h");
  docNS.addModule(h.state.doc, ["h"], "hm", "Scale", ["x"], ["y"], {});
  h.state.selection = [
    { kind: "subgraph", name: "g", path: [] },
    { kind: "module", name: "a", path: [] },
  ];
  const siblingSelection = [{ kind: "module", name: "hm", path: ["h"] }];
  const gate = gatedPut(h);
  const pending = runBatch(h);
  await gate.entered;
  navigateTo(h, ["h"], siblingSelection);
  gate.release();
  await pending;

  assert.equal(h.calls.put, 1);
  assert.deepEqual(h.state.path, ["h"]);
  assert.deepEqual(h.state.selection, siblingSelection, "a valid sibling scope keeps its selection");
  assert.equal(h.calls.setSelection, null);
  assert.deepEqual(h.state.frame, SAVED_FRAME);
  assert.deepEqual(h.state.view, SAVED_VIEW);
  assert.equal(h.els.canvas.scrollLeft, SAVED_SCROLL.left);
  assert.equal(h.els.canvas.scrollTop, SAVED_SCROLL.top);
  assert.equal(h.calls.undo.length, 1);
  assert.equal(h.calls.undo[0].label, "删除选中项");
  assert.deepEqual(h.calls.undo[0].path, []);
  assert.equal(h.calls.rendered, 1, "the adopted document is repainted in the sibling scope");
  assert.deepEqual(h.calls.renderPaths, [["h"]]);
  assert.equal(h.calls.errors.flat().length, 0);
  assert.equal(Object.hasOwn(h.state.doc.modules, "g"), false);
  assert.equal(Object.hasOwn(h.state.doc.modules, "a"), false);
  assert.equal(Object.hasOwn(docNS.getScope(h.state.doc, ["h"]).modules, "hm"), true);
});

test("PUT 在途进入待删子图后被拒：路径、选区与取景原样保留", async () => {
  const h = makeEnv();
  docNS.addSubgraph(h.state.doc, [], "g");
  docNS.addSubgraph(h.state.doc, ["g"], "inner");
  docNS.addModule(h.state.doc, ["g", "inner"], "leaf", "Scale", ["x"], ["y"], {});
  h.state.selection = [
    { kind: "subgraph", name: "g", path: [] },
    { kind: "module", name: "a", path: [] },
  ];
  const deepPath = ["g", "inner"];
  const deepSelection = [{ kind: "module", name: "leaf", path: deepPath }];
  const originalDoc = h.state.doc;
  h.ctl.putMode = "reject";
  h.ctl.onPut = async () => { navigateTo(h, deepPath, deepSelection); };
  await runBatch(h);

  assert.equal(h.calls.put, 1);
  assert.equal(h.state.doc, originalDoc);
  assert.deepEqual(h.state.path, deepPath);
  assert.deepEqual(h.state.selection, deepSelection);
  assert.deepEqual(h.state.frame, SAVED_FRAME);
  assert.deepEqual(h.state.view, SAVED_VIEW);
  assert.equal(h.els.canvas.scrollLeft, SAVED_SCROLL.left);
  assert.equal(h.els.canvas.scrollTop, SAVED_SCROLL.top);
  assert.equal(h.calls.setSelection, null);
  assert.equal(h.calls.undo.length, 0);
  assert.ok(h.calls.errors.flat().length > 0);
});

test("批删入口保留忙碌/锁定守卫：多选也不 PUT、不删、不记撤销", async () => {
  for (const overrides of [{ editBlocked: () => true }, { editBlocked: () => true, isLockedView: () => true }]) {
    const h = makeEnv(overrides);
    h.state.selection = [{ kind: "module", name: "a", path: [] }, { kind: "variable", name: "y", path: [] }];
    const originalDoc = h.state.doc;
    const originalSelection = clone(h.state.selection);
    await runBatch(h);
    assert.equal(h.calls.put, 0);
    assert.equal(h.calls.undo.length, 0);
    assert.equal(h.calls.setSelection, null);
    assert.equal(h.state.doc, originalDoc);
    assert.deepEqual(h.state.selection, originalSelection);
  }
});
