import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyDoc, addVariable, addModule, addSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import { classifyWireHint, createWireHints, builtinLimits } from "../../src/vari_ai/app/static/wire-hints.mjs";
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
  assert.equal(typeof h.targetFromPoint, "function");
  h.clear(); // no DOM element yet: must not throw
});

test("builtinLimits is exported for app-side port limit and draft checks", () => {
  assert.equal(builtinLimits({ op: "mul" }).inputs.max, 2);
  assert.equal(builtinLimits({ op: "Splice" }), null);
  assert.equal(builtinLimits(null), null);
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

test("moving an output writer to a same-direction + port keeps its readers and is green", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", [], ["x"], {});
  addModule(doc, [], "dst", "op", ["x"], [], {});
  addModule(doc, [], "tgt", "op", [], [], {});
  const edge = { module: "src", kind: "outputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("tgt", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "ok");
  assert.match(r.label, /迁移|追加/);
  const plan = planReconnect(doc, [], edge, { module: "tgt", kind: "outputs", index: 0, append: true }, new Set());
  assert.ok(plan);
  assert.deepEqual(plan.doc.modules.src.outputs, []);
  assert.deepEqual(plan.doc.modules.tgt.outputs, ["x"]);
  assert.deepEqual(plan.doc.modules.dst.inputs, ["x"]);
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

test("new connection: ordinary variable can bind as an output writer (no fixed direction)", () => {
  const doc = baseDoc();
  addModule(doc, [], "d", "op", [], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("d", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "ok");
  assert.match(r.label, /输出|写入|绑定/);
});

test("new connection: binding an already-written variable as output is red writer conflict", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", [], ["x"], {});
  addModule(doc, [], "d", "op", [], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("d", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /写入者|重复写|已有/);
});

test("new connection: binding output on a module that already reads the variable is red self-read", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("m", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /输入|自身|自读|回路/);
});

test("new connection: replacing an occupied output writer with no readers is blue replace", () => {
  const doc = baseDoc();
  addModule(doc, [], "tgt", "op", [], ["y"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("tgt", "outputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "replace");
  assert.match(r.label, /替换|交换/);
});

test("new connection: replacing an output writer while its old variable has readers is red", () => {
  const doc = baseDoc();
  addModule(doc, [], "tgt", "op", [], ["y"], {});
  addModule(doc, [], "reader", "op", ["y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("tgt", "outputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /读取|失去写入者/);
});

// ---- 算子输出起拖：既有输出复用绑定变量，追加输出（+）直连输入时自动新建本层变量 ----

const outSource = (module, index, append) => ({ module, kind: "outputs", index, append: append === true });

test("output drag: existing output onto an occupied input follows the normal replace rule", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: portTarget("b", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "replace");
  assert.match(r.label, /替换|交换/);
});

test("output drag: existing output onto an input append slot reuses its bound variable", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: portTarget("b", "inputs", 1, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "ok");
  assert.match(r.label, /追加|连接/);
});

test("output drag: existing output onto its own module input is red self-read", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["y"], ["x"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: portTarget("a", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /自身|回路|自读/);
});

test("output drag: shape mismatch keeps an occupied input amber pending", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: portTarget("b", "inputs", 0, false),
    ctx: ctx(doc, { shapes: { x: "float32", y: "int64", z: "float32" } }),
  });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /形状|推导|不一致/);
});

test("output drag: same output back onto its own variable is a muted no-op", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: varTarget("x"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "muted");
  assert.match(r.label, /已写入|无需|已连接/);
});

test("output drag: existing output onto another free variable chip is blue replace", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "replace");
  assert.match(r.label, /替换|写入/);
});

test("output drag: output onto a variable read by the source module is red self-read", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["y"], ["x"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /已读取|自读|回路/);
});

test("output drag: output onto a variable with another writer is red", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "c", "op", [], ["y"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /写入者|重复写|已有/);
});

test("output drag: dropping onto another output is red; its own output is a muted no-op", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", [], ["z"], {});
  const cross = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: portTarget("b", "outputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(cross.tone, "invalid");
  assert.match(cross.label, /输出.*输入|只能/);
  const own = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: portTarget("a", "outputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(own.tone, "muted");
  assert.match(own.label, /原端口|无需|不会改动/);
});

test("output+ drag: direct to an occupied input announces a fresh layer variable (amber pending)", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: null, output: outSource("a", 1, true),
    target: portTarget("b", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /新建|自动/);
  assert.match(r.label, /替换|形状|推导|服务端/);
});

test("output+ drag: direct to an input append slot announces a fresh layer variable (amber pending)", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: null, output: outSource("a", 1, true),
    target: portTarget("b", "inputs", 1, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /新建|自动/);
  assert.match(r.label, /追加|形状|推导|服务端/);
});

test("output+ drag: direct back into its own module input is red (same operator)", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["y"], ["x"], {});
  for (const target of [portTarget("a", "inputs", 0, false), portTarget("a", "inputs", 1, true)]) {
    const r = classifyWireHint({
      side: "new", edge: null, variable: null, output: outSource("a", 1, true),
      target, ctx: ctx(doc),
    });
    assert.equal(r.tone, "invalid");
    assert.match(r.label, /同一模块|自身|自读|回路/);
  }
});

test("output+ drag: direct onto a free variable chip binds the new output to it", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: null, output: outSource("a", 1, true),
    target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "ok");
  assert.match(r.label, /输出|写入/);
});

test("output+ drag: a variable already written elsewhere stays red", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "c", "op", [], ["y"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: null, output: outSource("a", 1, true),
    target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /写入者|重复写|已有/);
});

test("output drag: respect the catalog limit on both append hot spots", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "custom", [], [], {});
  addModule(doc, [], "b", "custom", [], [], {});
  for (const full of ["a", "b"]) {
    const output = outSource("a", 0, true);
    const target = portTarget("b", "inputs", 0, true);
    (full === "a" ? output : target).appendReason = "已达到数量上限";
    const result = classifyWireHint({ side: "new", output, target, ctx: ctx(doc) });
    assert.equal(result.tone, "invalid");
    assert.match(result.label, /上限/);
  }
});

test("output+ drag: a full source cannot append another output to a free input", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "mul", ["x", "x"], ["y"], {});
  addModule(doc, [], "dst", "op", [], [], {});
  const result = classifyWireHint({
    side: "new", output: outSource("src", 1, true),
    target: portTarget("dst", "inputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(result.tone, "invalid");
});

test("output+ drag: builtin limits still apply when directly connecting to an input", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "m", "mul", ["x", "y"], [], {});
  const full = classifyWireHint({
    side: "new", edge: null, variable: null, output: outSource("a", 1, true),
    target: portTarget("m", "inputs", 2, true), ctx: ctx(doc),
  });
  assert.equal(full.tone, "invalid");
  assert.match(full.label, /最多|已满|不能.*追加/);
  doc.modules.m.inputs = ["x"];
  const short = classifyWireHint({
    side: "new", edge: null, variable: null, output: outSource("a", 1, true),
    target: portTarget("m", "inputs", 1, true), ctx: ctx(doc),
  });
  assert.equal(short.tone, "pending");
  assert.match(short.label, /新建|自动/);
  assert.match(short.label, /至少|补齐|待/);
});

test("output drag: illegal target shapes are red, not silently muted", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const base = { side: "new", edge: null, variable: "x", output: outSource("a", 0, false), ctx: ctx(doc) };
  const cases = [
    { kind: "bogus" },
    { kind: "variable" },
    { kind: "port", module: "b", portKind: "bogus", index: 0, append: false },
    { kind: "port", module: "missing", portKind: "inputs", index: 0, append: false },
    portTarget("b", "inputs", 5, false),
    portTarget("b", "inputs", 3, true),
  ];
  for (const target of cases) {
    const r = classifyWireHint({ ...base, target });
    assert.equal(r.tone, "invalid", JSON.stringify(target));
    assert.ok(r.label, JSON.stringify(target));
  }
});

test("output drag: blank target yields a muted empty hint", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  for (const target of [null, { kind: "none" }]) {
    const r = classifyWireHint({
      side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
      target, ctx: ctx(doc),
    });
    assert.equal(r.tone, "muted");
    assert.equal(r.label, "");
  }
});

test("output drag: invalid output descriptors and missing source module are red", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const target = portTarget("b", "inputs", 0, false);
  const cases = [
    { module: "a", kind: "inputs", index: 0, append: false },
    { module: "a", kind: "outputs", index: 5, append: false },
    { module: "a", kind: "outputs", index: 2, append: true },
    { module: "missing", kind: "outputs", index: 0, append: false },
    { kind: "outputs", index: 0, append: false },
  ];
  for (const output of cases) {
    const r = classifyWireHint({ side: "new", edge: null, variable: null, output, target, ctx: ctx(doc) });
    assert.equal(r.tone, "invalid", JSON.stringify(output));
  }
});

test("output drag: subgraph boundary sources and targets stay read-only", () => {
  const doc = baseDoc();
  addSubgraph(doc, [], "g1");
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const fromBoundary = classifyWireHint({
    side: "new", edge: null, variable: null, output: outSource("g1", 0, false),
    target: portTarget("b", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(fromBoundary.tone, "readonly");
  const toBoundary = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: portTarget("g1", "inputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(toBoundary.tone, "readonly");
  const boundaryTarget = classifyWireHint({
    side: "new", edge: null, variable: "x", output: outSource("a", 0, false),
    target: SUBGRAPH, ctx: ctx(doc),
  });
  assert.equal(boundaryTarget.tone, "readonly");
});

test("createWireHints passes output through show and keys memoization by output", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", [], ["z"], {});
  addModule(doc, [], "c", "op", [], [], {});
  const group = wireAttrNode();
  const port = wireAttrNode();
  const variable = wireAttrNode();
  const chip = wireAttrNode();
  group.querySelector = (sel) => (sel === ".port" ? port : null);
  variable.dataset.name = "y";
  variable.querySelector = (sel) => (sel === ".chip" ? chip : null);
  const hit = {
    dataset: { portModule: "b", portKind: "outputs", portIndex: "0", portAppend: "false" },
    closest(sel) {
      if (sel.includes("subgraph-port")) return null;
      if (sel.includes(".port-hit")) return hit;
      if (sel === ".port-group") return group;
      return null;
    },
  };
  const variableHit = {
    closest(sel) {
      if (sel.includes("subgraph-port")) return null;
      if (sel.startsWith(".variable[data-name]")) return variable;
      return null;
    },
  };
  const svg = { contains: () => true, querySelectorAll: () => [group, port, variable, chip] };
  let hover = null;
  const boxes = [];
  const fakeDocument = {
    body: { appendChild(child) { boxes.push(child); return child; } },
    createElement(tag) {
      return { tagName: tag, style: {}, className: "", textContent: "", offsetWidth: 220, offsetHeight: 34, setAttribute() {} };
    },
    elementFromPoint() { return hover; },
  };
  const savedDoc = globalThis.document;
  const savedWin = globalThis.window;
  globalThis.document = fakeDocument;
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {} };
  try {
    const h = createWireHints({ svg, canvas: { parentElement: fakeDocument.body }, context: () => ctx(doc) });
    hover = hit;
    h.show({ side: "new", edge: null, variable: "x", output: { module: "a", kind: "outputs", index: 0, append: false }, clientX: 100, clientY: 100 });
    assert.equal(group.getAttribute("data-wire-tone"), "invalid");
    assert.equal(port.getAttribute("data-wire-tone"), "invalid");
    hover = variableHit;
    const atVariable = h.targetFromPoint(110, 110);
    assert.equal(atVariable.kind, "variable");
    assert.equal(atVariable.name, "y");
    h.show({ side: "new", edge: null, variable: "x", output: { module: "a", kind: "outputs", index: 0, append: false }, clientX: 110, clientY: 110 });
    assert.equal(variable.getAttribute("data-wire-tone"), "replace");
    assert.equal(chip.getAttribute("data-wire-tone"), "replace");
    // Same payload variable and hover target, only the dragged output changed:
    // memoization must not reuse the existing output's blue replace verdict.
    h.show({ side: "new", edge: null, variable: "x", output: { module: "c", kind: "outputs", index: 0, append: true }, clientX: 110, clientY: 110 });
    assert.equal(variable.getAttribute("data-wire-tone"), "ok");
    assert.equal(chip.getAttribute("data-wire-tone"), "ok");
  } finally {
    if (savedDoc === undefined) delete globalThis.document; else globalThis.document = savedDoc;
    if (savedWin === undefined) delete globalThis.window; else globalThis.window = savedWin;
  }
});

test("new connection: output binding with unknown shapes stays amber pending", () => {
  const doc = baseDoc();
  addModule(doc, [], "d", "op", [], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("d", "outputs", 0, true), ctx: ctx(doc, { shapes: {} }),
  });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /形状|推导|服务端/);
});

test("new connection: output writer replacement with unknown shapes stays amber pending", () => {
  const doc = baseDoc();
  addModule(doc, [], "tgt", "op", [], ["y"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("tgt", "outputs", 0, false), ctx: ctx(doc, { shapes: {} }),
  });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /形状|推导|服务端/);
});

test("new connection: builtin Mul rejects appending beyond two inputs (never green)", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "mul", ["x", "y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "z",
    target: portTarget("m", "inputs", 2, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /最多|已满|不能.*追加/);
});

test("new connection: builtin Mul below minimum inputs is amber pending, second input becomes green", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "mul", [], [], {});
  const first = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("m", "inputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(first.tone, "pending");
  assert.match(first.label, /至少|补齐|待/);
  doc.modules.m.inputs = ["x"];
  const second = classifyWireHint({
    side: "new", edge: null, variable: "y",
    target: portTarget("m", "inputs", 1, true), ctx: ctx(doc),
  });
  assert.equal(second.tone, "ok");
});

test("new connection: builtin Concat waits for at least two inputs and shape derivation", () => {
  const doc = baseDoc();
  addModule(doc, [], "c", "concat", [], [], {});
  const first = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("c", "inputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(first.tone, "pending");
  assert.match(first.label, /至少|补齐|待/);
  doc.modules.c.inputs = ["x"];
  const second = classifyWireHint({
    side: "new", edge: null, variable: "y",
    target: portTarget("c", "inputs", 1, true), ctx: ctx(doc),
  });
  assert.equal(second.tone, "pending");
  assert.match(second.label, /推导|兼容|服务端/);
});

test("new connection: full builtin Mul output cannot be appended (red)", () => {
  const doc = baseDoc();
  addVariable(doc, [], "w", { dtype: "float32" });
  addModule(doc, [], "m", "mul", ["x", "y"], ["z"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "w",
    target: portTarget("m", "outputs", 1, true), ctx: ctx(doc, { shapes: { x: "float32", y: "float32", z: "float32", w: "float32" } }),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /最多|已满|不能.*追加/);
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

function wireAttrNode() {
  const n = { attrs: {}, dataset: {}, style: {} };
  n.setAttribute = (key, value) => {
    n.attrs[key] = String(value);
    if (key === "data-wire-tone") n.tone = String(value);
  };
  n.removeAttribute = (key) => {
    delete n.attrs[key];
    if (key === "data-wire-tone") delete n.tone;
  };
  n.getAttribute = (key) => (Object.prototype.hasOwnProperty.call(n.attrs, key) ? n.attrs[key] : null);
  return n;
}

test("createWireHints marks hovered targets and clears on move/clear/blur", () => {
  const doc = baseDoc();
  addModule(doc, [], "b", "op", ["x"], [], {});
  const group = wireAttrNode();
  const port = wireAttrNode();
  const variable = wireAttrNode();
  const chip = wireAttrNode();
  group.querySelector = (sel) => (sel === ".port" ? port : null);
  variable.dataset.name = "y";
  variable.querySelector = (sel) => (sel === ".chip" ? chip : null);
  const hit = {
    dataset: { portModule: "b", portKind: "inputs", portIndex: "0", portAppend: "false" },
    closest(sel) {
      if (sel.includes("subgraph-port")) return null;
      if (sel.includes(".port-hit")) return hit;
      if (sel === ".port-group") return group;
      return null;
    },
  };
  const variableHit = {
    closest(sel) {
      if (sel.includes("subgraph-port")) return null;
      if (sel.startsWith(".variable[data-name]")) return variable;
      return null;
    },
  };
  const svg = { contains: () => true, querySelectorAll: () => [group, port, variable, chip] };
  let hover = null;
  let blur = null;
  const boxes = [];
  const fakeDocument = {
    body: { appendChild(child) { boxes.push(child); return child; } },
    createElement(tag) {
      return { tagName: tag, style: {}, className: "", textContent: "", offsetWidth: 220, offsetHeight: 34, setAttribute() {} };
    },
    elementFromPoint() { return hover; },
  };
  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(k, fn) { if (k === "blur") blur = fn; },
  };
  const savedDoc = globalThis.document;
  const savedWin = globalThis.window;
  globalThis.document = fakeDocument;
  globalThis.window = fakeWindow;
  try {
    const h = createWireHints({ svg, canvas: { parentElement: fakeDocument.body }, context: () => ctx(doc) });
    hover = hit;
    const atPort = h.targetFromPoint(100, 100);
    assert.equal(atPort.kind, "port");
    assert.equal(atPort.module, "b");
    h.show({ edge: null, side: "new", variable: "z", clientX: 100, clientY: 100 });
    assert.equal(group.getAttribute("data-wire-tone"), "replace");
    assert.equal(port.getAttribute("data-wire-tone"), "replace");
    hover = variableHit;
    h.show({ edge: { module: "b", kind: "inputs", index: 0, variable: "x" }, side: "variable", variable: "x", clientX: 110, clientY: 110 });
    assert.equal(group.getAttribute("data-wire-tone"), null);
    assert.equal(port.getAttribute("data-wire-tone"), null);
    assert.equal(variable.getAttribute("data-wire-tone"), "ok");
    assert.equal(chip.getAttribute("data-wire-tone"), "ok");
    hover = null;
    h.show({ edge: null, side: "new", variable: "z", clientX: 120, clientY: 120 });
    assert.equal(variable.getAttribute("data-wire-tone"), null);
    assert.equal(chip.getAttribute("data-wire-tone"), null);
    hover = hit;
    h.show({ edge: null, side: "new", variable: "z", clientX: 100, clientY: 100 });
    assert.equal(group.getAttribute("data-wire-tone"), "replace");
    blur();
    assert.equal(group.getAttribute("data-wire-tone"), null);
    assert.equal(port.getAttribute("data-wire-tone"), null);
    h.show({ edge: null, side: "new", variable: "z", clientX: 100, clientY: 100 });
    h.clear();
    assert.equal(group.getAttribute("data-wire-tone"), null);
    assert.equal(port.getAttribute("data-wire-tone"), null);
    assert.equal(boxes.length, 1);
    hover = variableHit;
    assert.equal(h.targetFromPoint(110, 110).kind, "variable");
    hover = null;
    assert.equal(h.targetFromPoint(120, 120).kind, "none");
  } finally {
    if (savedDoc === undefined) delete globalThis.document; else globalThis.document = savedDoc;
    if (savedWin === undefined) delete globalThis.window; else globalThis.window = savedWin;
  }
});

function appendGraphDoc() {
  const doc = baseDoc();
  addVariable(doc, [], "gain", { dtype: "float32" });
  addVariable(doc, [], "b", { dtype: "float32" });
  addVariable(doc, [], "scaled", { dtype: "float32" });
  addModule(doc, [], "scale", "mul", ["x", "gain"], ["scaled"], {});
  addModule(doc, [], "join", "concat", ["x", "b", "scaled"], ["y"], {});
  return doc;
}

function appendGraphCtx(doc, overrides) {
  return ctx(doc, Object.assign({
    shapes: { x: "float32", y: "float32", z: "float32", gain: "float32", b: "float32", scaled: "float32" },
  }, overrides || {}));
}

test("append reconnect: moving join b to scale.inputs+ would make a 3-input Mul (red)", () => {
  const doc = appendGraphDoc();
  const edge = { module: "join", kind: "inputs", index: 1, variable: "b" };
  const target = portTarget("scale", "inputs", 2, true);
  const r = classifyWireHint({ side: "module", edge, variable: "b", target, ctx: appendGraphCtx(doc) });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /Mul|最多|超出|上限/);
  const plan = planReconnect(doc, [], edge, { module: "scale", kind: "inputs", index: 2, append: true }, new Set());
  assert.ok(plan);
  assert.deepEqual(plan.doc.modules.scale.inputs, ["x", "gain", "b"]);
});

test("append reconnect: moving scale x to join.inputs+ leaves a 1-input Mul source (red)", () => {
  const doc = appendGraphDoc();
  const edge = { module: "scale", kind: "inputs", index: 0, variable: "x" };
  const target = portTarget("join", "inputs", 3, true);
  const r = classifyWireHint({ side: "module", edge, variable: "x", target, ctx: appendGraphCtx(doc) });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /Mul|至少|只剩|低于|不足/);
  const plan = planReconnect(doc, [], edge, { module: "join", kind: "inputs", index: 3, append: true }, new Set());
  assert.ok(plan);
  assert.deepEqual(plan.doc.modules.scale.inputs, ["gain"]);
});

test("append reconnect: same-module Mul reorder stays green", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "mul", ["x", "y"], ["z"], {});
  const edge = { module: "m", kind: "inputs", index: 0, variable: "x" };
  const target = portTarget("m", "inputs", 2, true);
  const r = classifyWireHint({ side: "module", edge, variable: "x", target, ctx: ctx(doc) });
  assert.equal(r.tone, "ok");
  assert.match(r.label, /迁移|追加/);
});

test("append reconnect: incomplete draft reorder is conservative amber pending, not red", () => {
  const doc = baseDoc();
  addModule(doc, [], "d", "mul", ["x", "y"], [], {});
  const drafts = new Set([dkey([], "d")]);
  const edge = { module: "d", kind: "inputs", index: 0, variable: "x" };
  const target = portTarget("d", "inputs", 2, true);
  const r = classifyWireHint({ side: "module", edge, variable: "x", target, ctx: ctx(doc, { drafts }) });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /缺少|至少|补齐|待/);
});

test("append reconnect: derived Concat target stays amber pending", () => {
  const doc = baseDoc();
  addVariable(doc, [], "out", { dtype: "float32" });
  addModule(doc, [], "src", "op", ["x", "y"], [], {});
  addModule(doc, [], "cat", "concat", ["x", "y"], ["out"], {});
  const edge = { module: "src", kind: "inputs", index: 0, variable: "x" };
  const target = portTarget("cat", "inputs", 2, true);
  const r = classifyWireHint({ side: "module", edge, variable: "x", target, ctx: ctx(doc) });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /推导|兼容|服务端/);
});

test("append reconnect: valid custom append stays green only with known shapes", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", ["x", "y"], [], {});
  addModule(doc, [], "dst", "op", ["y"], [], {});
  const edge = { module: "src", kind: "inputs", index: 0, variable: "x" };
  const target = portTarget("dst", "inputs", 1, true);
  const known = classifyWireHint({ side: "module", edge, variable: "x", target, ctx: ctx(doc) });
  assert.equal(known.tone, "ok");
  const unknown = classifyWireHint({ side: "module", edge, variable: "x", target, ctx: ctx(doc, { shapes: {} }) });
  assert.equal(unknown.tone, "pending");
  assert.match(unknown.label, /形状|推导|服务端/);
});

test("swap reconnect on a builtin with same shapes stays blue replace; variable reconnect stays green", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "mul", ["x", "y"], ["z"], {});
  const swap = classifyWireHint({
    side: "module", edge: { module: "m", kind: "inputs", index: 0, variable: "x" }, variable: "x",
    target: portTarget("m", "inputs", 1, false), ctx: ctx(doc),
  });
  assert.equal(swap.tone, "replace");
  const move = classifyWireHint({
    side: "variable", edge: { module: "m", kind: "inputs", index: 0, variable: "x" }, variable: "x",
    target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(move.tone, "ok");
});

test("new connection: Split output append is derived and must stay amber pending", () => {
  const doc = baseDoc();
  addModule(doc, [], "s", "split", ["x"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "y",
    target: portTarget("s", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /推导|兼容|服务端/);
});

test("append reconnect: cross-draft append is refused as draft mixing, not blamed on a builtin minimum", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "mul", ["x", "y"], [], {});
  addModule(doc, [], "dst", "op", ["y"], [], {});
  const drafts = new Set([dkey([], "src"), dkey([], "dst")]);
  const edge = { module: "src", kind: "inputs", index: 0, variable: "x" };
  const target = portTarget("dst", "inputs", 1, true);
  const r = classifyWireHint({ side: "module", edge, variable: "x", target, ctx: ctx(doc, { drafts }) });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /草稿/);
  assert.doesNotMatch(r.label, /至少需要|低于下限|服务端会拒绝/);
});

test("append reconnect: Split output move with readers to another module stays amber pending, never red", () => {
  const doc = baseDoc();
  addModule(doc, [], "s", "split", ["x"], ["y", "z"], {});
  addModule(doc, [], "r1", "op", ["y"], [], {});
  addModule(doc, [], "r2", "op", ["z"], [], {});
  addModule(doc, [], "tgt", "op", [], [], {});
  const edge = { module: "s", kind: "outputs", index: 0, variable: "y" };
  const target = portTarget("tgt", "outputs", 0, true);
  const r = classifyWireHint({ side: "module", edge, variable: "y", target, ctx: ctx(doc) });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /推导|兼容|服务端/);
  const plan = planReconnect(doc, [], edge, { module: "tgt", kind: "outputs", index: 0, append: true }, new Set());
  assert.ok(plan);
  assert.deepEqual(plan.doc.modules.s.outputs, ["z"]);
  assert.deepEqual(plan.doc.modules.tgt.outputs, ["y"]);
  assert.deepEqual(plan.doc.modules.r1.inputs, ["y"]);
  assert.deepEqual(plan.doc.modules.r2.inputs, ["z"]);
});

test("append reconnect: Split multi-output same-module reorder with readers stays amber pending, never red", () => {
  const doc = baseDoc();
  addModule(doc, [], "s", "split", ["x"], ["y", "z"], {});
  addModule(doc, [], "r1", "op", ["y"], [], {});
  addModule(doc, [], "r2", "op", ["z"], [], {});
  const edge = { module: "s", kind: "outputs", index: 0, variable: "y" };
  const target = portTarget("s", "outputs", 2, true);
  const r = classifyWireHint({ side: "module", edge, variable: "y", target, ctx: ctx(doc) });
  assert.equal(r.tone, "pending");
  assert.match(r.label, /推导|兼容|服务端/);
  const plan = planReconnect(doc, [], edge, { module: "s", kind: "outputs", index: 2, append: true }, new Set());
  assert.ok(plan);
  assert.deepEqual(plan.doc.modules.s.outputs, ["z", "y"]);
  assert.deepEqual(plan.doc.modules.r1.inputs, ["y"]);
  assert.deepEqual(plan.doc.modules.r2.inputs, ["z"]);
});

test("append reconnect: a reader in a nested layer does not block a safe custom output move", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", [], ["x"], {});
  addModule(doc, [], "tgt", "op", [], [], {});
  addSubgraph(doc, [], "g1");
  addModule(doc, ["g1"], "deep", "op", ["x"], [], {});
  const edge = { module: "src", kind: "outputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("tgt", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "ok");
  assert.match(r.label, /迁移|追加/);
});

test("append reconnect: a duplicate writer in a nested layer keeps an output move red", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", [], ["x"], {});
  addModule(doc, [], "tgt", "op", [], [], {});
  addSubgraph(doc, [], "g1");
  addModule(doc, ["g1"], "other", "op", [], ["x"], {});
  const edge = { module: "src", kind: "outputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("tgt", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /写入者|重复写/);
});

test("append reconnect: cross-layer display-name collision is still counted as a duplicate writer", () => {
  const doc = baseDoc();
  const trickyName = "top › g1 › other";
  addModule(doc, [], trickyName, "op", [], ["x"], {});
  addModule(doc, [], "tgt", "op", [], [], {});
  addSubgraph(doc, [], "g1");
  addModule(doc, ["g1"], "other", "op", [], ["x"], {});
  const edge = { module: trickyName, kind: "outputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("tgt", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /写入者|重复写/);
});

test("append reconnect: moving an output into a module that already reads it is red self-read", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", [], ["x"], {});
  addModule(doc, [], "tgt", "op", ["x"], [], {});
  const edge = { module: "src", kind: "outputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "module", edge, variable: "x",
    target: portTarget("tgt", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /同时是输入|输出|自读|回路/);
});

test("variable-end reconnect: renaming an output while a nested reader uses it stays red", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", [], ["x"], {});
  addSubgraph(doc, [], "g1");
  addModule(doc, ["g1"], "deep", "op", ["x"], [], {});
  const edge = { module: "src", kind: "outputs", index: 0, variable: "x" };
  const r = classifyWireHint({
    side: "variable", edge, variable: "x", target: varTarget("y"), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /读取|不能移除|断开/);
});

test("new connection: binding output when a nested layer already writes the variable is red", () => {
  const doc = baseDoc();
  addModule(doc, [], "d", "op", [], [], {});
  addSubgraph(doc, [], "g1");
  addModule(doc, ["g1"], "other", "op", [], ["x"], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("d", "outputs", 0, true), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /写入者|重复写/);
});

test("new connection: replacing an output writer whose old variable is read in a nested layer is red", () => {
  const doc = baseDoc();
  addModule(doc, [], "tgt", "op", [], ["y"], {});
  addSubgraph(doc, [], "g1");
  addModule(doc, ["g1"], "deep", "op", ["y"], [], {});
  const r = classifyWireHint({
    side: "new", edge: null, variable: "x",
    target: portTarget("tgt", "outputs", 0, false), ctx: ctx(doc),
  });
  assert.equal(r.tone, "invalid");
  assert.match(r.label, /读取|失去写入者/);
});
