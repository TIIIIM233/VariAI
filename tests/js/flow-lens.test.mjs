// flow-lens.test.mjs — 上下游追踪、跨子图层级、错误路径映射与连线提示模型的纯单元测试。
// DOM 薄壳（createFlowLens 的 render/tooltip）不依赖 jsdom；图算法全部 DOM-free。
import test from "node:test";
import assert from "node:assert/strict";
import {
  createFlowLens,
  edgeKey,
  edgeFromDataset,
  findDeclaration,
  traceFlow,
  describeEdge,
  mapErrors,
} from "../../src/vari_ai/app/static/flow-lens.mjs";

// ---- fixtures ---------------------------------------------------------------

const v = (name, extra) => ({ name, ...(extra || {}) });

// 简单链：x -> alpha -> y -> beta -> z
function chainDoc() {
  return {
    version: 2,
    variables: {
      x: { dtype: "float32", shape: [2, 3] },
      y: { dtype: "float32" },
      z: { dtype: "float32" },
    },
    modules: {
      alpha: { op: "add", inputs: ["x"], outputs: ["y"] },
      beta: { op: "relu", inputs: ["y"], outputs: ["z"] },
    },
  };
}

const chainEdges = () => [
  { module: "alpha", kind: "inputs", index: 0, variable: "x", fromVariable: true },
  { module: "alpha", kind: "outputs", index: 0, variable: "y", fromVariable: false },
  { module: "beta", kind: "inputs", index: 0, variable: "y", fromVariable: true },
  { module: "beta", kind: "outputs", index: 0, variable: "z", fromVariable: false },
];

const rootItem = (kind, name) => ({ kind, path: [], name });

// 含子图 block：内部 inner 读 x 写 y；x/y 声明在外层（输入/输出边界）。
function subgraphDoc({ shadowX = false } = {}) {
  const rootVars = {
    x: { dtype: "float32" },
    y: { dtype: "float32" },
  };
  const blockVars = shadowX
    ? { x: { dtype: "float32" }, w: { dtype: "float32" } }
    : {};
  if (shadowX) {
    // 同名私有 x 遮蔽外层；inner 读私有 x、写本地 w。
    return {
      version: 2,
      variables: rootVars,
      modules: {
        block: {
          variables: blockVars,
          modules: {
            inner: { op: "k", inputs: ["x"], outputs: ["w"] },
          },
        },
      },
    };
  }
  return {
    version: 2,
    variables: rootVars,
    modules: {
      block: {
        variables: blockVars,
        modules: {
          inner: { op: "k", inputs: ["x"], outputs: ["y"] },
        },
      },
    },
  };
}

const parentBlockEdges = () => [
  { module: "block", kind: "inputs", index: 0, variable: "x", fromVariable: true },
  { module: "block", kind: "outputs", index: 0, variable: "y", fromVariable: false },
];

const insideBlockEdges = () => [
  { module: "inner", kind: "inputs", index: 0, variable: "x", fromVariable: true },
  { module: "inner", kind: "outputs", index: 0, variable: "y", fromVariable: false },
];

// ---- edgeKey / edgeFromDataset ---------------------------------------------

test("edgeKey: stable identity from module/kind/index/variable", () => {
  const e = { module: "alpha", kind: "inputs", index: 1, variable: "y" };
  assert.equal(edgeKey(e), edgeKey({ ...e }));
  assert.notEqual(
    edgeKey(e),
    edgeKey({ module: "alpha", kind: "inputs", index: 0, variable: "y" }),
  );
  assert.notEqual(
    edgeKey(e),
    edgeKey({ module: "beta", kind: "inputs", index: 1, variable: "y" }),
  );
});

test("edgeFromDataset: reads visible edge dataset and infers arrow direction", () => {
  const input = edgeFromDataset({
    edgeModule: "alpha", edgeKind: "inputs", edgeIndex: "0",
    edgePort: "x", edgeFrom: "variable",
  });
  assert.deepEqual(input, {
    module: "alpha", kind: "inputs", index: 0, variable: "x", fromVariable: true,
  });

  const output = edgeFromDataset({
    edgeModule: "beta", edgeKind: "outputs", edgeIndex: "2",
    edgePort: "z", edgeFrom: "module",
  });
  assert.equal(output.fromVariable, false);
  assert.equal(output.index, 2);

  // Arrows carry data-arrow-* and no from; inputs side implies variable->module.
  const arrowIn = edgeFromDataset({
    arrowModule: "alpha", arrowKind: "inputs", arrowIndex: "0", arrowPort: "x",
  });
  assert.equal(arrowIn.module, "alpha");
  assert.equal(arrowIn.fromVariable, true);
  const arrowOut = edgeFromDataset({
    arrowModule: "alpha", arrowKind: "outputs", arrowIndex: "0", arrowPort: "y",
  });
  assert.equal(arrowOut.fromVariable, false);

  assert.equal(edgeFromDataset(null), null);
  assert.equal(edgeFromDataset({}), null);
  assert.equal(edgeFromDataset({ edgeModule: "m", edgeKind: "inputs", edgeIndex: "bad", edgePort: "x" }), null);
});

// ---- findDeclaration --------------------------------------------------------

test("findDeclaration: root, nearest shadow, inherited boundary, missing", () => {
  const doc = subgraphDoc();
  assert.deepEqual(findDeclaration(doc, [], "x").scopePath, []);
  assert.equal(findDeclaration(doc, [], "x").inherited, false);

  // Inside block, x/y are inherited from the root (input/output boundary).
  const innerX = findDeclaration(doc, ["block"], "x");
  assert.deepEqual(innerX.scopePath, []);
  assert.equal(innerX.inherited, true);
  assert.equal(innerX.body.dtype, "float32");

  // A private same-name declaration shadows the root and is not inherited.
  const shadowed = subgraphDoc({ shadowX: true });
  const privX = findDeclaration(shadowed, ["block"], "x");
  assert.deepEqual(privX.scopePath, ["block"]);
  assert.equal(privX.inherited, false);

  assert.equal(findDeclaration(doc, ["block"], "missing"), null);
  assert.equal(findDeclaration(null, [], "x"), null);
});

// ---- traceFlow: simple chain ------------------------------------------------

test("traceFlow: multi-hop upstream blue and downstream green from one variable", () => {
  const doc = chainDoc();
  const edges = chainEdges();
  const result = traceFlow({ doc, path: [], item: rootItem("variable", "y"), edges, enabled: true });

  assert.equal(result.active, true);
  assert.equal(result.focus.name, "y");
  assert.equal(result.cycle, false);

  assert.deepEqual(result.up.variables, ["x"]);
  assert.deepEqual(result.up.modules, ["alpha"]);
  assert.deepEqual(result.down.variables, ["z"]);
  assert.deepEqual(result.down.modules, ["beta"]);

  const upKeys = new Set(result.up.edges);
  const downKeys = new Set(result.down.edges);
  assert.ok(upKeys.has(edgeKey(edges[1]))); // alpha outputs y
  assert.ok(upKeys.has(edgeKey(edges[0]))); // x -> alpha.inputs[0]
  assert.ok(downKeys.has(edgeKey(edges[2]))); // y -> beta.inputs[0]
  assert.ok(downKeys.has(edgeKey(edges[3]))); // beta outputs z
  // Focus variable is not itself classified as up/down.
  assert.ok(!result.up.variables.includes("y"));
  assert.ok(!result.down.variables.includes("y"));
});

test("traceFlow: repeated input ports keep both edge indices and dedupe variables", () => {
  const doc = {
    version: 2,
    variables: { y: { dtype: "float32" }, w: { dtype: "float32" } },
    modules: { gamma: { op: "m", inputs: ["y", "y"], outputs: ["w"] } },
  };
  const edges = [
    { module: "gamma", kind: "inputs", index: 0, variable: "y", fromVariable: true },
    { module: "gamma", kind: "inputs", index: 1, variable: "y", fromVariable: true },
    { module: "gamma", kind: "outputs", index: 0, variable: "w", fromVariable: false },
  ];
  const result = traceFlow({ doc, path: [], item: rootItem("variable", "y"), edges, enabled: true });
  assert.equal(result.active, true);
  assert.deepEqual(result.down.modules, ["gamma"]);
  assert.deepEqual(result.down.variables, ["w"]);
  const down = new Set(result.down.edges);
  assert.ok(down.has(edgeKey(edges[0])));
  assert.ok(down.has(edgeKey(edges[1])));
  assert.ok(down.has(edgeKey(edges[2])));
});

test("traceFlow: cycles terminate, set cycle flag, and still visit reachable nodes", () => {
  const doc = {
    version: 2,
    variables: { y: { dtype: "float32" }, a: { dtype: "float32" } },
    modules: {
      m1: { op: "a", inputs: ["y"], outputs: ["a"] },
      m2: { op: "b", inputs: ["a"], outputs: ["y"] },
    },
  };
  const edges = [
    { module: "m1", kind: "inputs", index: 0, variable: "y", fromVariable: true },
    { module: "m1", kind: "outputs", index: 0, variable: "a", fromVariable: false },
    { module: "m2", kind: "inputs", index: 0, variable: "a", fromVariable: true },
    { module: "m2", kind: "outputs", index: 0, variable: "y", fromVariable: false },
  ];
  const result = traceFlow({ doc, path: [], item: rootItem("variable", "y"), edges, enabled: true });
  assert.equal(result.active, true);
  assert.equal(result.cycle, true);
  assert.ok(result.down.modules.includes("m1"));
  assert.ok(result.down.modules.includes("m2"));
});

// ---- traceFlow: subgraphs ---------------------------------------------------

test("traceFlow: parent view crosses into a subgraph instance on boundary ports", () => {
  const doc = subgraphDoc();
  const edges = parentBlockEdges();

  // x -> block.inputs[0]: downstream reader is the subgraph itself.
  const down = traceFlow({ doc, path: [], item: rootItem("variable", "x"), edges, enabled: true });
  assert.deepEqual(down.down.modules, ["block"]);
  assert.equal(down.cross.length, 1);
  assert.equal(down.cross[0].direction, "downstream");
  assert.equal(down.cross[0].rel, "into");
  assert.deepEqual(down.cross[0].target, { kind: "subgraph", path: [], name: "block" });

  // block.outputs[0] -> y: upstream writer is the subgraph; source is internal.
  const up = traceFlow({ doc, path: [], item: rootItem("variable", "y"), edges, enabled: true });
  assert.deepEqual(up.up.modules, ["block"]);
  assert.equal(up.cross.length, 1);
  assert.equal(up.cross[0].direction, "upstream");
  assert.equal(up.cross[0].rel, "into");
  assert.equal(up.cross[0].port.kind, "outputs");
  assert.equal(up.cross[0].port.index, 0);
});

test("traceFlow: inside a subgraph traces internal leaf and locates outer boundary", () => {
  const doc = subgraphDoc();
  const edges = insideBlockEdges();
  const item = { kind: "variable", path: ["block"], name: "x" };
  const result = traceFlow({ doc, path: ["block"], item, edges, enabled: true });

  assert.equal(result.active, true);
  // Internal reader inner is highlighted downstream.
  assert.ok(result.down.modules.includes("inner"));
  assert.ok(result.down.variables.includes("y"));

  const out = result.cross.filter((c) => c.rel === "out");
  // x: no internal writer + inherited => outer input source; y: no internal reader + inherited => outer output.
  const byName = Object.fromEntries(out.map((c) => [c.target.name, c]));
  assert.ok(byName.x, "expected an out cross for inherited input x");
  assert.ok(byName.y, "expected an out cross for inherited output y");
  assert.equal(byName.x.direction, "upstream");
  assert.equal(byName.y.direction, "downstream");
  for (const c of out) {
    assert.equal(c.target.kind, "variable");
    assert.deepEqual(c.target.path, []);
  }
});

test("traceFlow: a private same-name shadow is not treated as an outer boundary", () => {
  const doc = subgraphDoc({ shadowX: true });
  const edges = [
    { module: "inner", kind: "inputs", index: 0, variable: "x", fromVariable: true },
    { module: "inner", kind: "outputs", index: 0, variable: "w", fromVariable: false },
  ];
  const item = { kind: "variable", path: ["block"], name: "x" };
  const result = traceFlow({ doc, path: ["block"], item, edges, enabled: true });
  assert.equal(result.active, true);
  // x is privately declared in block: no inherited/out cross.
  assert.equal(result.cross.filter((c) => c.rel === "out" && c.target.name === "x").length, 0);
});

test("traceFlow: disabled or non-variable / wrong-scope selection is inactive", () => {
  const doc = chainDoc();
  const edges = chainEdges();
  const off = traceFlow({ doc, path: [], item: rootItem("variable", "y"), edges, enabled: false });
  assert.equal(off.active, false);
  assert.equal(off.reason, "disabled");

  const mod = traceFlow({ doc, path: [], item: rootItem("module", "alpha"), edges, enabled: true });
  assert.equal(mod.active, false);
  assert.equal(mod.reason, "selection");

  const otherPath = traceFlow({
    doc, path: [], item: { kind: "variable", path: ["block"], name: "x" }, edges, enabled: true,
  });
  assert.equal(otherPath.active, false);
  assert.equal(otherPath.reason, "selection");
});

// ---- describeEdge -----------------------------------------------------------

test("describeEdge: variable, dtype, shape, source and destination with port indices", () => {
  const doc = chainDoc();
  const edges = chainEdges();
  const shapes = { y: [2, 3] };

  // Input edge x -> alpha.inputs[0]; x has no producer in scope.
  const inModel = describeEdge({ edge: edges[0], doc, path: [], edges, shapes });
  assert.equal(inModel.variable, "x");
  assert.equal(inModel.dtype, "float32");
  assert.ok(inModel.sourceText.includes("x"));
  assert.ok(inModel.destinationText.includes("alpha.inputs[0]"));
  assert.equal(inModel.boundary, false);

  // Output edge alpha.outputs[0] -> y; y readers include beta.inputs[0].
  const outModel = describeEdge({ edge: edges[1], doc, path: [], edges, shapes });
  assert.ok(outModel.sourceText.includes("alpha.outputs[0]"));
  assert.ok(outModel.destinationText.includes("y"));
  assert.ok(outModel.destinationText.includes("beta.inputs[0]"));
  assert.equal(outModel.shape, "2, 3"); // formatShape joins dims; server table wins over body.

  // Subgraph boundary edge is flagged and carries a locate cross.
  const sgEdges = parentBlockEdges();
  const sg = describeEdge({ edge: sgEdges[0], doc: subgraphDoc(), path: [], edges: sgEdges, shapes: {} });
  assert.equal(sg.boundary, true);
  assert.equal(sg.moduleKind, "subgraph");
  assert.ok(sg.destinationText.includes("block.inputs[0]"));
  assert.ok(sg.cross && sg.cross.target.name === "block");
});

// ---- mapErrors --------------------------------------------------------------

test("mapErrors: current-scope sources, related chain, subgraph cross and cleared", () => {
  const doc = subgraphDoc();
  // Add alpha at root for the module-port error and give it an edge.
  doc.modules.alpha = { op: "add", inputs: ["x"], outputs: ["y"] };
  const edges = [
    ...parentBlockEdges(),
    { module: "alpha", kind: "inputs", index: 0, variable: "x", fromVariable: true },
    { module: "alpha", kind: "outputs", index: 0, variable: "y", fromVariable: false },
  ];
  const issues = [
    { path: "variables.x", message: "变量 x 形状错误" },
    { path: "modules.alpha.inputs[0]", message: "端口类型不符" },
    { path: "modules.block.modules.inner.outputs[0]", message: "深层子图端口错误" },
    { path: "modules.block.variables.private", message: "子图变量错误" },
    { path: "version", message: "未知顶层字段" },
    { path: "", message: "纯文本错误" },
  ];

  const result = mapErrors({ doc, path: [], issues, edges });
  assert.equal(result.cleared, false);
  assert.ok(result.sources.variables.includes("x"));
  assert.ok(result.sources.modules.includes("alpha"));
  // alpha input edge is part of the related problem chain.
  const relatedEdges = new Set(result.related.edges);
  assert.ok(relatedEdges.has(edgeKey(edges[2]))); // alpha inputs[0]
  assert.ok(result.related.variables.includes("x"));

  // Two issues live inside subgraph block and are cross-scope from root.
  assert.equal(result.cross.length, 2);
  const crossByPath = Object.fromEntries(result.cross.map((c) => [c.rawPath, c]));
  const deep = crossByPath["modules.block.modules.inner.outputs[0]"];
  assert.deepEqual(deep.target.path, ["block"]);
  assert.equal(deep.target.name, "inner");
  assert.equal(deep.target.kind, "module");
  const sgVar = crossByPath["modules.block.variables.private"];
  assert.deepEqual(sgVar.target.path, ["block"]);
  assert.equal(sgVar.target.name, "private");
  assert.equal(sgVar.target.kind, "variable");

  // Non-document paths resolve to null and are neither sources nor cross.
  assert.equal(result.parsed.find((p) => p.path === "version").target, null);
  assert.ok(!result.cross.some((c) => c.rawPath === "version"));

  // Inside block the deep module error is current scope, not cross.
  const inside = mapErrors({
    doc, path: ["block"], issues: [{ path: "modules.block.modules.inner.outputs[0]", message: "deep" }], edges: insideBlockEdges(),
  });
  assert.ok(inside.sources.modules.includes("inner"));
  assert.equal(inside.cross.length, 0);

  // Empty issues clear all highlights.
  const cleared = mapErrors({ doc, path: [], issues: [], edges });
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.sources.variables.length, 0);
  assert.equal(cleared.sources.modules.length, 0);
  assert.equal(cleared.cross.length, 0);
});

test("mapErrors: tolerates null/empty input and non-array issues", () => {
  const r = mapErrors({ doc: null, path: [], issues: null, edges: [] });
  assert.equal(r.cleared, true);
  assert.deepEqual(r.sources.variables, []);
  assert.deepEqual(r.cross, []);
});

// ---- createFlowLens factory + toggle aria -----------------------------------

test("createFlowLens: returns the four lifecycle methods and toggles without DOM", () => {
  const lens = createFlowLens({});
  for (const name of ["render", "viewChanged", "errors", "toggle"]) {
    assert.equal(typeof lens[name], "function");
  }
  // Default tracing is on; toggle flips and returns the new state. No document in node.
  assert.equal(lens.toggle(), false);
  assert.equal(lens.toggle(), true);
  // Defensive no-op calls with no svg/document must not throw.
  lens.render();
  lens.viewChanged();
  lens.errors([]);
});

test("createFlowLens: toggle syncs #trace-toggle aria-pressed", () => {
  const calls = {};
  const btn = { setAttribute(k, val) { calls[k] = String(val); } };
  const fakeDocument = {
    getElementById(id) { return id === "trace-toggle" ? btn : null; },
  };
  globalThis.document = fakeDocument;
  try {
    const lens = createFlowLens({ svg: undefined, context: () => ({}), act() {} });
    assert.equal(lens.toggle(), false);
    assert.equal(calls["aria-pressed"], "false");
    assert.equal(lens.toggle(), true);
    assert.equal(calls["aria-pressed"], "true");
    // render syncs the button too and does not throw without an svg.
    lens.render();
    assert.equal(calls["aria-pressed"], "true");
  } finally {
    delete globalThis.document;
  }
});
