import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyDoc, addVariable, addModule, addSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import { classifyWireHint, createWireHints } from "../../src/vari_ai/app/static/wire-hints.mjs";
import { planReconnect } from "../../src/vari_ai/app/static/edge-edit.mjs";

// Draft keys are JSON.stringify([...scopePath, moduleName]); mirrors edge-edit tests.
const dkey = (path, name) => JSON.stringify([...path, name]);

function baseDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  return doc;
}

// Default context: root scope, no drafts, concrete equal shapes, unlocked.
function ctx(doc, overrides) {
  return Object.assign({
    doc,
    path: [],
    drafts: new Set(),
    shapes: { x: "float32", y: "float32", z: "float32" },
    locked: false,
  }, overrides || {});
}

const portTarget = (module, portKind, index, append) => ({
  kind: "port", module, portKind, index, append: append === true,
});
const varTarget = (name) => ({ kind: "variable", name });
const SUBGRAPH = { kind: "subgraph" };
const NONE = { kind: "none" };

test("createWireHints exposes show/clear and clear() is safe before first show", () => {
  const h = createWireHints({});
  assert.equal(typeof h.show, "function");
  assert.equal(typeof h.clear, "function");
  assert.equal(typeof h.viewChanged, "function");
  h.clear(); // no DOM element yet: must not throw
});

test("locked scope is read-only gray and takes precedence over the target", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], [], {});
  const edge = { module: "a", kind: "inputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("a", "inputs", 0, false),
    ctx: ctx(doc, { locked: true }),
  });
  assert.equal(r.tone, "readonly");
});

test("subgraph boundary target is read-only gray, not a droppable port", () => {
  const doc = baseDoc();
  addSubgraph(doc, [], "g1");
  const edge = { module: "g1", kind: "inputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x", target: SUBGRAPH, ctx: ctx(doc),
  });
  assert.equal(r.tone, "readonly");
});

test("empty target yields a muted non-label so the overlay can hide", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], [], {});
  const edge = { module: "a", kind: "inputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x", target: NONE, ctx: ctx(doc),
  });
  assert.equal(r.tone, "muted");
  assert.equal(r.label, "");
});

test("variable-end reconnect of the SECOND x*x input uses index 1 and is green when shapes match", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x"], [], {});
  // Drag the variable handle of the index-1 edge onto y.
  const edge = { module: "m", kind: "inputs", index: 1, variable: "x" };
  const r = classifyWireHint({
    side: "variable", edge, variable: "x", target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "ok");
  assert.match(r.label, /改接|可以|连接/);
  // The underlying plan really moves index 1, leaving index 0 as x.
  const plan = planReconnect(doc, [], edge, { variable: "y" }, new Set());
  assert.deepEqual(plan.doc.modules.m.inputs, ["x", "y"]);
});

test("a stale descriptor whose index/variable no longer matches is red, never silently first port", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x"], [], {});
  // index 0 holds x, but the dragged descriptor claims variable z: stale.
  const edge = { module: "m", kind: "inputs", index: 0, variable: "z" };
  const r = classifyWireHint({
    side: "variable", edge, variable: "z", target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /变化|匹配|不存在|端口/);
});

test("module-end occupied swap on x*x second input is blue replace and preserves index", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x"], [], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  // Drag module handle of m index-1 (x) onto b input 0 (y): cross-module swap.
  const edge = { module: "m", kind: "inputs", index: 1, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("b", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "replace");
  assert.match(r.label, /交换|替换/);
  const plan = planReconnect(
    doc, [], edge, { module: "b", kind: "inputs", index: 0, append: false }, new Set(),
  );
  // index 0 stays x; only index 1 becomes y. A first-port bug would yield ["y","x"].
  assert.deepEqual(plan.doc.modules.m.inputs, ["x", "y"]);
  assert.deepEqual(plan.doc.modules.b.inputs, ["x"]);
});

test("dropping back onto the exact same port is a muted no-op, not green", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], [], {});
  const edge = { module: "a", kind: "inputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("a", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "muted");
  assert.match(r.label, /原端口|原口|无需变更|没有变化|未变化|不会改动/);
});

test("same-module self-read (input to a variable the module outputs) is red", () => {
  const doc = baseDoc();
  addVariable(doc, [], "a", { dtype: "float32" });
  addModule(doc, [], "m", "op", ["a"], ["y"], {});
  const edge = { module: "m", kind: "inputs", index: 0, variable: "a" };
  const r = classifyWireHint({
    side: "variable", edge, variable: "a", target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /同时是输入|输出|自身|回路/);
});

test("direction mismatch (input edge over an output port) is red", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], ["z"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const edge = { module: "a", kind: "inputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("b", "outputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /同向|方向/);
});

test("draft/formal cross-module mixing is red with the draft reason", () => {
  const doc = baseDoc();
  addModule(doc, [], "d", "op", ["x"], [], {});
  addModule(doc, [], "f", "op", ["y"], [], {});
  const edge = { module: "d", kind: "inputs", index: 0, variable: "x" };
  const drafts = new Set([dkey([], "d")]);
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("f", "inputs", 0, false), ctx: ctx(doc, { drafts }),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /草稿/);
});

test("moving an output writer while readers still use it is red", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", [], ["x"], {});
  addModule(doc, [], "dst", "op", ["x"], [], {});
  addModule(doc, [], "tgt", "op", [], [], {});
  const edge = { module: "src", kind: "outputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("tgt", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /读取|不能移除|断开/);
});

test("unknown shapes downgrade an otherwise valid reconnect to amber pending", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x"], [], {});
  const edge = { module: "m", kind: "inputs", index: 1, variable: "x" };
  const r = classifyWireHint({
    side: "variable", edge, variable: "x", target: varTarget("y"),
    ctx: ctx(doc, { shapes: {} }),
  });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /形状|推导|服务端/);
});

test("new connection: valid output-to-input on an append slot is green", () => {
  const doc = baseDoc();
  addModule(doc, [], "b", "op", [], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("b", "inputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "ok");
});

test("new connection: dropping on an occupied input is blue replace", () => {
  const doc = baseDoc();
  addModule(doc, [], "b", "op", ["y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("b", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "replace");
  assert.match(r.label, /替换|交换/);
});

test("new connection: same module reading its own output is red self-read", () => {
  const doc = baseDoc();
  addVariable(doc, [], "a", { dtype: "float32" });
  addModule(doc, [], "m", "op", ["a"], ["x"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("m", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /自身|回路|同时是输入/);
});

test("new connection: output dragged onto an output port is red direction", () => {
  const doc = baseDoc();
  addModule(doc, [], "b", "op", [], ["z"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("b", "outputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /同向|方向|输出/);
});

test("new connection: dropping a variable onto its existing port is muted no-op", () => {
  const doc = baseDoc();
  addModule(doc, [], "b", "op", ["x"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("b", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "muted");
  assert.match(r.label, /已连接|无需|未变化/);
});
