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
import { bindingAt } from "../../src/vari_ai/app/static/subgraph.mjs";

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

// ---- bound composition-library fixtures ------------------------------------

const F = () => ({ dtype: "float32" });
const L = (inputs, outputs) => ({ op: "m", inputs, outputs });
const E = (module, kind, index, variable) => ({ module, kind, index, variable, fromVariable: kind === "inputs" });
const traceAt = (doc, edges, name, bindings, path = []) => traceFlow({
  doc, path, item: { kind: "variable", path: [...path], name }, edges, enabled: true, bindings,
});

function libraryBinding(name, inputs, outputs, id = "inst_0123456789ab", basePath = []) {
  return {
    instanceId: id, moduleId: "mod_0123456789ab", version: 1,
    definitionDigest: "a".repeat(64), snapshotDigest: "a".repeat(64),
    path: [...basePath], name, moduleName: "组合模块", category: "",
    ports: Object.fromEntries([...inputs, ...outputs]),
    portOrder: [
      ...inputs.map(([portId], i) => ({ portId, direction: "input", name: "in" + i })),
      ...outputs.map(([portId], i) => ({ portId, direction: "output", name: "out" + i })),
    ],
  };
}

function edgeKeyAt(edges, module, kind, index) {
  const found = edges.find((e) => e.module === module && e.kind === kind && e.index === index);
  assert.ok(found, "missing fixture edge " + module + "." + kind + "[" + index + "]");
  return edgeKey(found);
}

// x -> inst -> a -> afterA -> a2 and y -> inst -> b -> afterB -> b2 in one bound
// instance, beside a second bound instance k -> other -> m -> afterM -> m2.
// Root p / root module left are decoys sharing names with inst's private p / leaf.
function boundBranches() {
  return {
    version: 2,
    variables: Object.fromEntries(
      ["src", "x", "y", "a", "b", "a2", "b2", "p", "other", "z", "k", "m", "m2"]
        .map((name) => [name, F()]),
    ),
    modules: {
      before: L(["src"], ["x"]),
      inst: {
        variables: { p: F(), q: F() },
        modules: {
          left: L(["x"], ["p"]), left2: L(["p"], ["a"]),
          right: L(["y"], ["q"]), right2: L(["q"], ["b"]),
        },
      },
      afterA: L(["a"], ["a2"]),
      afterB: L(["b"], ["b2"]),
      left: L(["other"], ["z"]),
      other: {
        variables: { r: F() },
        modules: { oleaf: L(["k"], ["r"]), oleaf2: L(["r"], ["m"]) },
      },
      afterM: L(["m"], ["m2"]),
    },
  };
}

const branchEdges = [
  E("before", "inputs", 0, "src"), E("before", "outputs", 0, "x"),
  E("inst", "inputs", 0, "x"), E("inst", "inputs", 1, "y"),
  E("inst", "outputs", 0, "a"), E("inst", "outputs", 1, "b"),
  E("afterA", "inputs", 0, "a"), E("afterA", "outputs", 0, "a2"),
  E("afterB", "inputs", 0, "b"), E("afterB", "outputs", 0, "b2"),
  E("left", "inputs", 0, "other"), E("left", "outputs", 0, "z"),
  E("other", "inputs", 0, "k"), E("other", "outputs", 0, "m"),
  E("afterM", "inputs", 0, "m"), E("afterM", "outputs", 0, "m2"),
];

const branchBindings = () => [
  libraryBinding("inst", [["p_x", "x"], ["p_y", "y"]], [["p_a", "a"], ["p_b", "b"]]),
  libraryBinding("other", [["p_k", "k"]], [["p_m", "m"]], "inst_ba9876543210"),
];

// Two bound instances in a row: t -> first -> u -> second -> v -> tail -> w.
function chainedBound() {
  return {
    version: 2,
    variables: Object.fromEntries(["s", "t", "u", "v", "w"].map((name) => [name, F()])),
    modules: {
      head: L(["s"], ["t"]),
      first: { variables: { f: F() }, modules: { fa: L(["t"], ["f"]), fb: L(["f"], ["u"]) } },
      second: { variables: { g: F() }, modules: { ga: L(["u"], ["g"]), gb: L(["g"], ["v"]) } },
      tail: L(["v"], ["w"]),
    },
  };
}

const chainBoundEdges = [
  E("head", "inputs", 0, "s"), E("head", "outputs", 0, "t"),
  E("first", "inputs", 0, "t"), E("first", "outputs", 0, "u"),
  E("second", "inputs", 0, "u"), E("second", "outputs", 0, "v"),
  E("tail", "inputs", 0, "v"), E("tail", "outputs", 0, "w"),
];

const chainBoundBindings = [
  libraryBinding("first", [["p_in", "t"]], [["p_out", "u"]]),
  libraryBinding("second", [["p_in", "u"]], [["p_out", "v"]], "inst_ba9876543210"),
];

// Nested inner subgraph with embedded private W/b at inst and K in inner.
// X/Y are real parent names substituted at the boundary.
function embeddedBound() {
  return {
    version: 2,
    variables: Object.fromEntries(["src", "X", "Y", "OUT"].map((name) => [name, F()])),
    modules: {
      before: L(["src"], ["X"]),
      inst: {
        variables: {
          W: { dtype: "float32", embedded: "W" }, b: { dtype: "float32", embedded: "b" },
          Z: F(), T: F(),
        },
        modules: {
          mm: L(["X", "W"], ["Z"]), addb: L(["Z", "b"], ["T"]),
          inner: {
            variables: { K: { dtype: "float32", embedded: "K" }, P: F(), Q: F() },
            modules: {
              use: L(["T", "K"], ["P"]), usew: L(["P", "W"], ["Q"]),
              finish: L(["Q", "Q"], ["Y"]),
            },
          },
        },
      },
      after: L(["Y"], ["OUT"]),
    },
  };
}

const embeddedEdges = [
  E("before", "inputs", 0, "src"), E("before", "outputs", 0, "X"),
  E("inst", "inputs", 0, "X"), E("inst", "outputs", 0, "Y"),
  E("after", "inputs", 0, "Y"), E("after", "outputs", 0, "OUT"),
];

const embeddedBindings = [libraryBinding("inst", [["p_x", "X"]], [["p_y", "Y"]])];

// Bound instance nested at ["outer"], boundary names declared at the root;
// inner privately declares a, shadowing root a.
function shadowBound() {
  return {
    version: 2,
    variables: Object.fromEntries(
      ["x", "a", "y", "b", "y2", "b2", "x0"].map((name) => [name, F()]),
    ),
    modules: {
      outer: {
        variables: {},
        modules: {
          before: L(["x0"], ["x"]),
          inst: {
            variables: { t: F() },
            modules: {
              useX: L(["x"], ["t"]), toY: L(["t"], ["y"]),
              inner: {
                variables: { a: F(), h: F() },
                modules: { shadowIn: L(["a"], ["h"]), shadowOut: L(["h"], ["b"]) },
              },
            },
          },
          afterY: L(["y"], ["y2"]),
          afterB: L(["b"], ["b2"]),
        },
      },
    },
  };
}

const shadowEdges = [
  E("before", "inputs", 0, "x0"), E("before", "outputs", 0, "x"),
  E("inst", "inputs", 0, "x"), E("inst", "inputs", 1, "a"),
  E("inst", "outputs", 0, "y"), E("inst", "outputs", 1, "b"),
  E("afterY", "inputs", 0, "y"), E("afterY", "outputs", 0, "y2"),
  E("afterB", "inputs", 0, "b"), E("afterB", "outputs", 0, "b2"),
];

const shadowBindings = [libraryBinding(
  "inst", [["p_x", "x"], ["p_a", "a"]], [["p_y", "y"], ["p_b", "b"]],
  "inst_0123456789ab", ["outer"],
)];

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

// ---- DOM shell helpers -----------------------------------------------------

function fakeElement(tag, opts = {}) {
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    dataset: { ...(opts.dataset || {}) },
    style: {},
    hidden: false,
    textContent: "",
    children: [],
    listeners: new Map(),
    attrs: new Map(),
    offsetWidth: 200,
    offsetHeight: 120,
    classList: {
      add: (...ns) => ns.forEach((n) => classes.add(n)),
      remove: (...ns) => ns.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
      toggle(n, on) { const v = on === undefined ? !classes.has(n) : !!on; if (v) classes.add(n); else classes.delete(n); return v; },
    },
    setAttribute(k, v) { el.attrs.set(k, String(v)); if (k === "class") el.className = String(v); },
    getAttribute(k) { return el.attrs.has(k) ? el.attrs.get(k) : null; },
    addEventListener(k, fn) { if (!el.listeners.has(k)) el.listeners.set(k, []); el.listeners.get(k).push(fn); },
    dispatch(k, ev = {}) { (el.listeners.get(k) || []).forEach((fn) => fn(ev)); },
    appendChild(c) { el.children.push(c); return c; },
    append(...cs) { el.children.push(...cs); },
    replaceChildren(...cs) { el.children.length = 0; el.children.push(...cs); },
    contains() { return true; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; },
  };
  Object.defineProperty(el, "className", {
    get() { return [...classes].join(" "); },
    set(v) { classes.clear(); String(v || "").split(/\s+/).filter(Boolean).forEach((n) => classes.add(n)); },
  });
  if (opts.className) el.className = opts.className;
  return el;
}

function withFakeDocument(run) {
  const saved = globalThis.document;
  globalThis.document = { getElementById() { return null; }, createElement(tag) { return fakeElement(tag); } };
  try { return run(); } finally {
    if (saved === undefined) delete globalThis.document; else globalThis.document = saved;
  }
}

function buildLensRig(spec) {
  const area = fakeElement("div");
  const svg = fakeElement("svg");
  const edges = [], arrows = [], vars = [], nodes = [], all = [];
  for (const e of spec.edges || []) {
    const edge = fakeElement("path", {
      className: "edge" + (e.selected ? " is-selected" : ""),
      dataset: { edgeModule: e.module, edgeKind: e.kind, edgeIndex: String(e.index), edgePort: e.variable, edgeFrom: e.fromVariable ? "variable" : "module" },
    });
    edges.push(edge); all.push(edge);
    if (e.kind === "inputs" && e.arrow !== false) {
      const ds = { arrowModule: e.module, arrowKind: e.kind, arrowIndex: String(e.index) };
      const arrowPort = Object.prototype.hasOwnProperty.call(e, "arrowPort") ? e.arrowPort : e.variable;
      if (arrowPort !== undefined && arrowPort !== null) ds.arrowPort = arrowPort;
      const arrow = fakeElement("path", { className: "edge-arrow", dataset: ds });
      arrows.push(arrow); all.push(arrow);
    }
  }
  for (const name of spec.variables || []) { const v = fakeElement("g", { className: "variable", dataset: { name } }); vars.push(v); all.push(v); }
  for (const name of spec.nodes || []) { const n = fakeElement("g", { className: "node", dataset: { name } }); nodes.push(n); all.push(n); }
  svg.querySelectorAll = (selector) => {
    const out = [];
    for (const raw of String(selector).split(",")) {
      const part = raw.trim();
      if (part.startsWith(".")) {
        const cls = part.slice(1);
        all.forEach((el) => { if (el.classList.contains(cls)) out.push(el); });
      } else if (part === "path.edge[data-edge-module]") {
        edges.forEach((el) => { if (el.dataset.edgeModule !== undefined) out.push(el); });
      } else if (part === "path.edge-arrow[data-arrow-module]") {
        arrows.forEach((el) => { if (el.dataset.arrowModule !== undefined) out.push(el); });
      } else if (part === "g.variable[data-name]") {
        out.push(...vars);
      } else if (part === "g.node[data-name]") {
        out.push(...nodes);
      } else if (part === "path.edge.is-selected" || part === "path.edge.selected") {
        edges.forEach((el) => { if (el.classList.contains("is-selected") || el.classList.contains("selected")) out.push(el); });
      } else {
        throw new Error("unexpected selector: " + part);
      }
    }
    return [...new Set(out)];
  };
  svg.contains = () => true;
  const state = {
    doc: spec.doc, path: spec.path || [], selection: spec.selection || [],
    shapes: spec.shapes || {}, bindings: spec.bindings || [], selectedEdge: null, blocked: false,
  };
  const calls = { act: [], notify: [] };
  const lens = createFlowLens({
    svg, canvas: { parentElement: area }, context: () => state, point: () => ({ x: 0, y: 0 }),
    notify: (t) => calls.notify.push(t), act: (a, d) => calls.act.push({ action: a, data: d }),
  });
  return { lens, svg, area, edges, arrows, vars, nodes, all, state, calls };
}

function lensClasses(el) { return el.className.split(/\s+/).filter((c) => c.startsWith("lens-")); }
const crossBarOf = (rig) => rig.area.children.find((c) => c.className === "lens-cross-bar");
const tooltipOf = (rig) => rig.area.children.find((c) => c.className === "lens-tooltip");

test("traceFlow/describeEdge: a shadowed inner variable is not an into target", () => {
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: {
      block: {
        variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
        modules: { inner: { op: "k", inputs: ["x"], outputs: ["y"] } },
      },
    },
  };
  const edges = parentBlockEdges();
  const down = traceFlow({ doc, path: [], item: rootItem("variable", "x"), edges, enabled: true });
  assert.deepEqual(down.down.modules, ["block"]);
  assert.equal(down.cross.filter((c) => c.rel === "into").length, 0);
  const up = traceFlow({ doc, path: [], item: rootItem("variable", "y"), edges, enabled: true });
  assert.deepEqual(up.up.modules, ["block"]);
  assert.equal(up.cross.filter((c) => c.rel === "into").length, 0);
  const tip = describeEdge({ edge: edges[0], doc, path: [], edges, shapes: {} });
  assert.equal(tip.boundary, true);
  assert.equal(tip.cross, null);
});

test("createFlowLens: into button locates the inner boundary variable item", () => withFakeDocument(() => {
  const rig = buildLensRig({
    doc: subgraphDoc(), edges: parentBlockEdges(), variables: ["x", "y"], nodes: ["block"],
    selection: [rootItem("variable", "x")],
  });
  rig.lens.render();
  const bar = crossBarOf(rig);
  assert.ok(bar);
  assert.equal(bar.hidden, false);
  const btn = bar.children[0].children[1];
  assert.equal(btn.textContent, "进入");
  btn.dispatch("click", { stopPropagation() {} });
  assert.deepEqual(rig.calls.act, [{ action: "locate", data: { kind: "variable", path: ["block"], name: "x" } }]);
  rig.state.selection = [];
  rig.lens.render();
  assert.equal(bar.hidden, true);
  assert.equal(bar.children.length, 0);
}));

test("createFlowLens: outer button locates the parent boundary variable", () => withFakeDocument(() => {
  const rig = buildLensRig({
    doc: subgraphDoc(), edges: insideBlockEdges(), variables: ["x", "y"], nodes: ["inner"],
    path: ["block"], selection: [{ kind: "variable", path: ["block"], name: "x" }],
  });
  rig.lens.render();
  const bar = crossBarOf(rig);
  assert.ok(bar);
  assert.equal(bar.children.length, 2);
  const first = bar.children[0].children[1];
  const second = bar.children[1].children[1];
  assert.equal(first.textContent, "定位外层");
  assert.equal(second.textContent, "定位外层");
  first.dispatch("click", { stopPropagation() {} });
  second.dispatch("click", { stopPropagation() {} });
  const targets = rig.calls.act.map((call) => call.data);
  assert.deepEqual(targets, [
    { kind: "variable", path: [], name: "y" },
    { kind: "variable", path: [], name: "x" },
  ]);
}));

test("createFlowLens: errors highlight independently of the trace toggle", () => withFakeDocument(() => {
  const rig = buildLensRig({
    doc: chainDoc(), edges: chainEdges(), variables: ["x", "y", "z"], nodes: ["alpha", "beta"],
    selection: [rootItem("variable", "y")],
  });
  rig.lens.render();
  assert.equal(rig.vars[0].classList.contains("lens-up"), true);
  assert.equal(rig.edges[2].classList.contains("lens-down"), true);
  assert.equal(rig.lens.toggle(), false);
  rig.lens.errors([{ path: "modules.alpha.inputs[0]", message: "例子" }]);
  assert.equal(rig.nodes[0].classList.contains("lens-error-source"), true);
  assert.equal(rig.nodes[1].classList.contains("lens-error-source"), false);
  assert.equal(rig.vars[0].classList.contains("lens-error-related"), true);
  assert.equal(rig.vars[2].classList.contains("lens-error-related"), false);
  assert.equal(rig.edges[0].classList.contains("lens-error-related"), true);
  assert.equal(rig.edges[2].classList.contains("lens-error-related"), false);
  assert.equal(rig.arrows[0].classList.contains("lens-error-related"), true);
  assert.equal(rig.lens.toggle(), true);
  assert.equal(rig.nodes[0].classList.contains("lens-error-source"), true);
  assert.equal(rig.vars[0].classList.contains("lens-up"), true);
  rig.lens.errors([]);
  assert.equal(rig.nodes[0].classList.contains("lens-error-source"), false);
  assert.equal(rig.vars[0].classList.contains("lens-up"), true);
  assert.equal(rig.lens.toggle(), false);
  rig.lens.errors([{ path: "variables.z", message: "错误" }]);
  assert.equal(rig.vars[2].classList.contains("lens-error-source"), true);
}));

test("createFlowLens: errors drop lens-dim from sources and related marks", () => withFakeDocument(() => {
  const doc = chainDoc();
  doc.variables.w = { dtype: "float32" };
  doc.variables.v = { dtype: "float32" };
  doc.modules.gamma = { op: "noop", inputs: ["w"], outputs: ["v"] };
  const edges = chainEdges().concat([
    { module: "gamma", kind: "inputs", index: 0, variable: "w", fromVariable: true },
    { module: "gamma", kind: "outputs", index: 0, variable: "v", fromVariable: false },
  ]);
  const rig = buildLensRig({ doc, edges, variables: ["x", "y", "z", "w", "v"], nodes: ["alpha", "beta", "gamma"], selection: [rootItem("variable", "y")] });
  rig.lens.render();
  const gNode = rig.nodes[2];
  const w = rig.vars[3];
  const gEdge = rig.edges[4];
  const gArrow = rig.arrows[2];
  assert.equal(gNode.classList.contains("lens-dim"), true);
  assert.equal(w.classList.contains("lens-dim"), true);
  assert.equal(gEdge.classList.contains("lens-dim"), true);
  rig.lens.errors([{ path: "modules.gamma.inputs[0]", message: "bad" }]);
  assert.equal(gNode.classList.contains("lens-error-source"), true);
  assert.equal(w.classList.contains("lens-error-related"), true);
  assert.equal(gEdge.classList.contains("lens-error-related"), true);
  assert.equal(gArrow.classList.contains("lens-error-related"), true);
  assert.equal(gNode.classList.contains("lens-dim"), false);
  assert.equal(gEdge.classList.contains("lens-dim"), false);
  assert.equal(gArrow.classList.contains("lens-dim"), false);
  rig.lens.errors([]);
  assert.equal(gNode.classList.contains("lens-error-source"), false);
  assert.equal(w.classList.contains("lens-error-related"), false);
  assert.equal(gEdge.classList.contains("lens-error-related"), false);
  assert.equal(gArrow.classList.contains("lens-error-related"), false);
  assert.equal(gNode.classList.contains("lens-dim"), true);
  assert.equal(w.classList.contains("lens-dim"), true);
  assert.equal(gEdge.classList.contains("lens-dim"), true);
  assert.equal(gArrow.classList.contains("lens-dim"), true);
  assert.equal(rig.lens.toggle(), false);
  for (const el of rig.all) assert.deepEqual(lensClasses(el), []);
}));

test("createFlowLens: arrows color by dataset or port match, selected edges stay protected", () => withFakeDocument(() => {
  const edges = chainEdges();
  edges[0] = { ...edges[0], arrowPort: undefined };
  edges[2] = { ...edges[2], selected: true };
  const rig = buildLensRig({
    doc: chainDoc(), edges, variables: ["x", "y", "z"], nodes: ["alpha", "beta"],
    selection: [rootItem("variable", "y")],
  });
  rig.lens.render();
  assert.equal(rig.edges[0].classList.contains("lens-up"), true);
  assert.equal(rig.arrows[0].classList.contains("lens-up"), true);
  assert.equal(rig.edges[1].classList.contains("lens-up"), true);
  assert.equal(rig.edges[3].classList.contains("lens-down"), true);
  assert.equal(rig.edges[2].classList.contains("is-selected"), true);
  assert.equal(rig.edges[2].classList.contains("lens-down"), false);
  assert.deepEqual(lensClasses(rig.arrows[1]), []);
  rig.state.selection = [];
  rig.lens.render();
  for (const el of rig.all) assert.deepEqual(lensClasses(el), []);
}));

test("createFlowLens: blocked gestures suppress the edge hover tooltip", () => withFakeDocument(() => {
  const rig = buildLensRig({
    doc: chainDoc(), edges: chainEdges(), variables: ["x", "y", "z"], nodes: ["alpha", "beta"],
  });
  rig.lens.render();
  const hover = () => rig.svg.dispatch("pointerover", {
    target: { closest: (sel) => (sel.includes("path.edge") ? rig.edges[0] : null) },
    clientX: 100, clientY: 100,
  });
  rig.state.blocked = true;
  hover();
  assert.ok(!tooltipOf(rig) || tooltipOf(rig).hidden === true);
  rig.state.blocked = false;
  hover();
  assert.ok(tooltipOf(rig));
  assert.equal(tooltipOf(rig).hidden, false);
  assert.equal(tooltipOf(rig).children.length, 4);
  rig.state.blocked = true;
  hover();
  assert.equal(tooltipOf(rig).hidden, true);
  rig.state.blocked = false;
  hover();
  assert.equal(tooltipOf(rig).hidden, false);
  rig.svg.dispatch("pointerdown", {});
  assert.equal(tooltipOf(rig).hidden, true);
}));

// ---- bound composition-library pass-through ---------------------------------

test("traceFlow: a bound instance passes through independent branches and parent chains", () => {
  const doc = boundBranches();
  const edges = branchEdges;
  const bindings = branchBindings();
  assert.equal(bindingAt(bindings, [], "inst").name, "inst");
  const key = (module, kind, index) => edgeKeyAt(edges, module, kind, index);

  // x -> left -> p -> left2 -> a -> afterA -> a2 only; the right branch stays off.
  const xDown = traceAt(doc, edges, "x", bindings);
  assert.equal(xDown.active, true);
  assert.equal(xDown.cycle, false);
  assert.deepEqual(xDown.down.variables, ["a", "a2"]);
  assert.deepEqual(xDown.down.modules, ["afterA", "inst"]);
  assert.deepEqual(new Set(xDown.down.edges), new Set([
    key("inst", "inputs", 0), key("inst", "outputs", 0),
    key("afterA", "inputs", 0), key("afterA", "outputs", 0),
  ]));
  assert.deepEqual(xDown.up.variables, ["src"]);
  assert.deepEqual(xDown.up.modules, ["before"]);
  assert.deepEqual(xDown.up.edges, [key("before", "inputs", 0), key("before", "outputs", 0)]);
  assert.deepEqual(xDown.cross, []);
  assert.ok(!xDown.down.modules.includes("left"), "internal leaf must not light its parent namesake");
  assert.ok(!xDown.down.modules.includes("afterB"));
  assert.ok(!xDown.down.variables.includes("b"));

  // Reverse from b reaches y, not x or the left branch; its downstream stays b2.
  const bUp = traceAt(doc, edges, "b", bindings);
  assert.deepEqual(bUp.up.variables, ["y"]);
  assert.deepEqual(bUp.up.modules, ["inst"]);
  assert.deepEqual(bUp.up.edges, [key("inst", "inputs", 1), key("inst", "outputs", 1)]);
  assert.deepEqual(bUp.down.variables, ["b2"]);
  assert.deepEqual(bUp.down.modules, ["afterB"]);
  assert.deepEqual(bUp.down.edges, [key("afterB", "inputs", 0), key("afterB", "outputs", 0)]);
  assert.deepEqual(bUp.cross, []);
  assert.ok(!bUp.up.variables.includes("x"));
  assert.ok(!bUp.up.variables.includes("a"));
});

test("traceFlow: chained bound instances continue through several levels", () => {
  const doc = chainedBound();
  const edges = chainBoundEdges;
  const bindings = chainBoundBindings;
  const key = (module, kind, index) => edgeKeyAt(edges, module, kind, index);

  const down = traceAt(doc, edges, "t", bindings);
  assert.deepEqual(down.down.variables, ["u", "v", "w"]);
  assert.deepEqual(down.down.modules, ["first", "second", "tail"]);
  assert.deepEqual(new Set(down.down.edges), new Set([
    key("first", "inputs", 0), key("first", "outputs", 0),
    key("second", "inputs", 0), key("second", "outputs", 0),
    key("tail", "inputs", 0), key("tail", "outputs", 0),
  ]));
  assert.deepEqual(down.cross, []);

  const up = traceAt(doc, edges, "w", bindings);
  assert.deepEqual(up.up.variables, ["s", "t", "u", "v"]);
  assert.deepEqual(up.up.modules, ["first", "head", "second", "tail"]);
  assert.deepEqual(new Set(up.up.edges), new Set([
    key("head", "inputs", 0), key("head", "outputs", 0),
    key("first", "inputs", 0), key("first", "outputs", 0),
    key("second", "inputs", 0), key("second", "outputs", 0),
    key("tail", "inputs", 0), key("tail", "outputs", 0),
  ]));
  assert.deepEqual(up.cross, []);
});

test("traceFlow: nested bound body keeps embedded and local names out of parent results", () => {
  const doc = embeddedBound();
  const edges = embeddedEdges;
  const bindings = embeddedBindings;
  const key = (module, kind) => edgeKeyAt(edges, module, kind, 0);

  const down = traceAt(doc, edges, "X", bindings);
  assert.deepEqual(down.down.variables, ["OUT", "Y"]);
  assert.deepEqual(down.down.modules, ["after", "inst"]);
  assert.deepEqual(new Set(down.down.edges), new Set([
    key("inst", "inputs"), key("inst", "outputs"),
    key("after", "inputs"), key("after", "outputs"),
  ]));
  assert.deepEqual(down.cross, []);

  // Y's upstream reaches real X and its parent producer, not embedded W/b/K.
  const up = traceAt(doc, edges, "Y", bindings);
  assert.deepEqual(up.up.variables, ["X", "src"]);
  assert.deepEqual(up.up.modules, ["before", "inst"]);
  assert.deepEqual(new Set(up.up.edges), new Set([
    key("inst", "inputs"), key("inst", "outputs"),
    key("before", "inputs"), key("before", "outputs"),
  ]));
  assert.deepEqual(up.cross, []);
});

test("traceFlow: nearest shadowing and ancestor declarations inside a nested bound instance", () => {
  const doc = shadowBound();
  const edges = shadowEdges;
  const bindings = shadowBindings;
  const path = ["outer"];
  const run = (name) => traceAt(doc, edges, name, bindings, path);
  const key = (module, kind, index) => edgeKeyAt(edges, module, kind, index);
  const crossNames = (trace) => trace.cross.map((c) => c.target.name).sort();

  // x -> inst -> y -> afterY -> y2 through root-declared names; inherited out
  // crosses for x0/y2 stay as before.
  const xDown = run("x");
  assert.deepEqual(xDown.down.variables, ["y", "y2"]);
  assert.deepEqual(xDown.down.modules, ["afterY", "inst"]);
  assert.deepEqual(crossNames(xDown), ["x0", "y2"]);
  assert.deepEqual(xDown.up.variables, ["x0"]);

  // inner's private a shadows root a: neither direction reaches across it.
  const aDown = run("a");
  assert.deepEqual(aDown.down.variables, []);
  assert.deepEqual(aDown.down.modules, ["inst"]);
  assert.deepEqual(aDown.down.edges, [key("inst", "inputs", 1)]);
  assert.deepEqual(crossNames(aDown), ["a"]);

  const bUp = run("b");
  assert.deepEqual(bUp.up.variables, []);
  assert.deepEqual(bUp.up.modules, ["inst"]);
  assert.deepEqual(bUp.up.edges, [key("inst", "outputs", 1)]);
  assert.deepEqual(crossNames(bUp), ["b2"]);
});

test("traceFlow: ordinary, unmatched and malformed bindings stay safe and boundary-only", () => {
  const doc = boundBranches();
  const edges = branchEdges;
  const bindings = branchBindings();
  const x = traceAt(doc, edges, "x", []);
  assert.deepEqual(x.down.variables, []);
  assert.deepEqual(x.down.modules, ["inst"]);
  assert.deepEqual(x.down.edges, [edgeKeyAt(edges, "inst", "inputs", 0)]);
  assert.equal(x.cross.length, 1);
  assert.deepEqual(x.cross[0].target, { kind: "subgraph", path: [], name: "inst" });
  for (const wrong of [undefined, null, "nope", 7, {}, [null, 0],
    [{ ...bindings[0], path: ["outer"] }], [{ ...bindings[0], name: "other" }]]) {
    const got = traceAt(doc, edges, "x", wrong);
    assert.deepEqual(got.down, x.down);
    assert.deepEqual(got.cross, x.cross);
  }
  // Sparse/empty metadata still uses the parent's real boundary edges, branch-scoped.
  for (const sparse of [[{ path: [], name: "inst" }],
    [{ ...bindings[0], ports: undefined, portOrder: undefined }],
    [{ ...bindings[0], ports: {}, portOrder: [] }]]) {
    const got = traceAt(doc, edges, "x", sparse);
    assert.deepEqual(got.down.variables, ["a", "a2"]);
    assert.deepEqual(got.down.modules, ["afterA", "inst"]);
    assert.deepEqual(got.cross, []);
  }
  // A plain subgraph is unaffected while unrelated bindings are present.
  const plain = traceAt(subgraphDoc(), parentBlockEdges(), "x", bindings);
  assert.deepEqual(plain.down.variables, []);
  assert.deepEqual(plain.down.modules, ["block"]);
  assert.equal(plain.cross.length, 1);
});

test("traceFlow: a cycle inside a bound instance terminates and still reaches the boundary", () => {
  const doc = {
    version: 2,
    variables: { x: F(), y: F(), z: F() },
    modules: {
      inst: {
        variables: { p: F(), q: F() },
        modules: { n1: L(["p"], ["q"]), n2: L(["x", "q"], ["p"]), n3: L(["q"], ["y"]) },
      },
      after: L(["y"], ["z"]),
    },
  };
  const edges = [
    E("inst", "inputs", 0, "x"), E("inst", "outputs", 0, "y"),
    E("after", "inputs", 0, "y"), E("after", "outputs", 0, "z"),
  ];
  const res = traceAt(doc, edges, "x", [libraryBinding("inst", [["p_in", "x"]], [["p_out", "y"]])]);
  assert.equal(res.cycle, true);
  assert.deepEqual(res.down.variables, ["y", "z"]);
  assert.deepEqual(res.down.modules, ["after", "inst"]);
  assert.ok(!res.down.variables.includes("p"));
  assert.ok(!res.down.variables.includes("q"));
});

test("createFlowLens: ctx.bindings passes through and data-bound nodes get up/down, dim and cleanup", () => withFakeDocument(() => {
  const doc = boundBranches();
  const edges = branchEdges;
  const bindings = branchBindings();
  const rig = buildLensRig({
    doc, edges, bindings,
    variables: Object.keys(doc.variables), nodes: Object.keys(doc.modules),
    selection: [rootItem("variable", "x")],
  });
  const node = (name) => rig.nodes.find((el) => el.dataset.name === name);
  const variable = (name) => rig.vars.find((el) => el.dataset.name === name);
  const edge = (module, kind, index) => rig.edges.find((el) => (
    el.dataset.edgeModule === module && el.dataset.edgeKind === kind
    && Number(el.dataset.edgeIndex) === index
  ));
  const inst = node("inst");
  const other = node("other");
  // The canvas marks bound instances with real data-* attributes (getAttribute).
  inst.setAttribute("data-bound", "true");
  inst.setAttribute("data-instance", "inst_0123456789ab");
  other.setAttribute("data-bound", "true");
  inst.classList.add("version-pill");
  assert.equal(inst.getAttribute("data-bound"), "true");
  assert.equal(other.getAttribute("data-bound"), "true");

  rig.lens.render();
  assert.deepEqual(lensClasses(inst), ["lens-down"], "related bound instance is highlighted");
  assert.deepEqual(lensClasses(other), ["lens-dim"], "unrelated bound instance is dimmed");
  assert.deepEqual(lensClasses(node("before")), ["lens-up"]);
  assert.deepEqual(lensClasses(node("afterA")), ["lens-down"]);
  assert.deepEqual(lensClasses(node("afterB")), ["lens-dim"]);
  assert.deepEqual(lensClasses(node("left")), ["lens-dim"], "internal leaf name must not light parent decoy");
  assert.deepEqual(lensClasses(variable("src")), ["lens-up"]);
  assert.deepEqual(lensClasses(variable("a")), ["lens-down"]);
  assert.deepEqual(lensClasses(variable("a2")), ["lens-down"]);
  assert.deepEqual(lensClasses(variable("p")), ["lens-dim"]);
  assert.deepEqual(lensClasses(edge("inst", "inputs", 0)), ["lens-down"]);
  assert.deepEqual(lensClasses(edge("inst", "outputs", 0)), ["lens-down"]);
  assert.deepEqual(lensClasses(edge("inst", "outputs", 1)), ["lens-dim"]);
  assert.equal(crossBarOf(rig), undefined, "bound pass-through has no into cross bar");
  assert.equal(inst.getAttribute("data-bound"), "true");
  assert.equal(other.getAttribute("data-bound"), "true");
  assert.equal(inst.classList.contains("version-pill"), true);

  // Removing just the binding returns to the old boundary stop (with its cross bar).
  rig.state.bindings = [];
  rig.lens.render();
  assert.deepEqual(lensClasses(inst), ["lens-down"]);
  assert.deepEqual(lensClasses(node("afterA")), ["lens-dim"]);
  assert.deepEqual(lensClasses(variable("a")), ["lens-dim"]);
  assert.equal(crossBarOf(rig).children.length, 1);
  // Missing ctx.bindings is safe and equivalent.
  rig.state.bindings = undefined;
  rig.lens.render();
  assert.deepEqual(lensClasses(node("afterA")), ["lens-dim"]);

  // Switch to the other bound branch: inst dims, other highlights; then select
  // the upstream output a: inst is lens-up and the unrelated other stays dim.
  rig.state.bindings = bindings;
  rig.state.selection = [rootItem("variable", "k")];
  rig.lens.render();
  assert.deepEqual(lensClasses(inst), ["lens-dim"]);
  assert.deepEqual(lensClasses(other), ["lens-down"]);
  assert.deepEqual(lensClasses(node("afterM")), ["lens-down"]);
  assert.deepEqual(lensClasses(node("afterB")), ["lens-dim"]);
  rig.state.selection = [rootItem("variable", "a")];
  rig.lens.render();
  assert.deepEqual(lensClasses(inst), ["lens-up"]);
  assert.deepEqual(lensClasses(other), ["lens-dim"]);
  assert.deepEqual(lensClasses(node("afterA")), ["lens-down"]);

  // Clearing the selection clears every highlight but keeps bound/version markers.
  rig.state.selection = [];
  rig.lens.render();
  for (const el of rig.all) assert.deepEqual(lensClasses(el), []);
  assert.equal(inst.getAttribute("data-bound"), "true");
  assert.equal(other.getAttribute("data-bound"), "true");
  assert.equal(inst.classList.contains("version-pill"), true);

  // Toggling tracing off clears highlights; on restores them.
  rig.state.selection = [rootItem("variable", "x")];
  rig.lens.render();
  assert.deepEqual(lensClasses(inst), ["lens-down"]);
  assert.equal(rig.lens.toggle(), false);
  for (const el of rig.all) assert.deepEqual(lensClasses(el), []);
  assert.equal(rig.lens.toggle(), true);
  assert.deepEqual(lensClasses(inst), ["lens-down"]);
  assert.deepEqual(lensClasses(other), ["lens-dim"]);

  // A selected node stays protected.
  inst.classList.add("selected");
  rig.lens.render();
  assert.deepEqual(lensClasses(inst), []);
  assert.equal(inst.classList.contains("selected"), true);
}));
