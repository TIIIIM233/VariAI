import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emptyDoc, getScope, addVariable, addModule, addSubgraph } from "../../src/vari_ai/app/static/doc.mjs";
import { groupModulesIntoSubgraph } from "../../src/vari_ai/app/static/doc.mjs";
import {
  layoutScope,
  modulesInRect,
  subgraphBoundary,
} from "../../src/vari_ai/app/static/layout.mjs";

// Matches layout.mjs VARIABLE_W/VARIABLE_H: variables are drawn as 24px boxes.
const VARIABLE_SIZE = 24;

// Every module/subgraph box and variable box must stay disjoint, so the
// renderer can draw nodes and variable circles without occluding each other.
function assertNoOverlap(layout) {
  const boxes = [
    ...layout.modules.map(({ name, x, y, w, h }) => ({ name, x, y, w, h })),
    ...layout.variables.map(({ name, x, y }) => ({
      name, x, y, w: VARIABLE_SIZE, h: VARIABLE_SIZE,
    })),
  ];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      const intersects = a.x < b.x + b.w && b.x < a.x + a.w
        && a.y < b.y + b.h && b.y < a.y + a.h;
      assert.ok(!intersects, `${a.name} overlaps ${b.name}`);
    }
  }
}

test("lays a chain left to right", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "temp", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "sum", "add", ["x", "x"], ["temp"], {});
  addModule(doc, [], "product", "mul", ["temp", "temp"], ["y"], {});
  const layout = layoutScope(doc, []);
  const sum = layout.modules.find((m) => m.name === "sum");
  const product = layout.modules.find((m) => m.name === "product");
  const temp = layout.variables.find((v) => v.name === "temp");
  assert.ok(sum.x < temp.x && temp.x < product.x);
  assert.ok(layout.edges.some((e) => e.from.name === "x" && e.to.name === "sum"));
  assert.ok(layout.edges.some((e) => e.from.name === "temp" && e.to.name === "product"));
  assert.ok(layout.width > 0 && layout.height > 0);
  // The written variable must clear its writer module, not sit inside it.
  assert.ok(temp.x >= sum.x + sum.w, "temp starts inside sum");
  assertNoOverlap(layout);
});

test("empty documents and subgraphs produce boxes", () => {
  const doc = emptyDoc();
  const empty = layoutScope(doc, []);
  assert.deepEqual(empty.modules, []);
  assert.deepEqual(empty.variables, []);
  assert.deepEqual(empty.edges, []);
  addSubgraph(doc, [], "block");
  const nested = layoutScope(doc, []);
  assert.equal(nested.modules[0].kind, "subgraph");
  assert.ok(nested.modules[0].w > 0 && nested.modules[0].h > 0);
});

test("nested scopes lay out their own nodes without overlap", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "inner", { dtype: "float32" });
  addModule(doc, [], "scale", "scale", ["x", "x"], ["y"], {});
  addModule(doc, ["block"], "inner_sum", "add", ["inner", "x"], ["y"], {});
  const nested = layoutScope(doc, ["block"]);
  assert.deepEqual(nested.modules.map((m) => m.name), ["inner_sum"]);
  // `x` is read from the parent scope; `y` is written back to it.
  assert.deepEqual(nested.variables.map((v) => v.name).sort(), ["inner", "x", "y"]);
  assertNoOverlap(nested);
});

test("a written variable clears a subgraph box in the same depth", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addModule(doc, [], "run", "copy", ["x", "x"], ["y"], {});
  const layout = layoutScope(doc, []);
  const block = layout.modules.find((m) => m.name === "block");
  const y = layout.variables.find((v) => v.name === "y");
  // Both sit at depth 0, so their boxes share the first row.
  assert.equal(block.y, y.y);
  assert.ok(y.x >= block.x + block.w, "written variable starts inside the subgraph box");
  assertNoOverlap(layout);
});

test("cyclic graphs still produce non-overlapping boxes", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "p", { dtype: "float32" });
  addVariable(doc, [], "q", { dtype: "float32" });
  addModule(doc, [], "m1", "op", ["q"], ["p"], {});
  addModule(doc, [], "m2", "op", ["p"], ["q"], {});
  const layout = layoutScope(doc, []);
  assert.equal(layout.modules.length, 2);
  assert.equal(layout.variables.length, 2);
  assertNoOverlap(layout);
});

const EXAMPLE = JSON.parse(
  readFileSync(new URL("../../examples/model.json", import.meta.url), "utf8"),
);
const SCALED_SIZE = 24;
const MIN_CLEARANCE = 24;

function clearance(a, b) {
  const dx = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.max(dx, dy);
}

function boxesOf(layout) {
  return [
    ...layout.modules,
    ...layout.variables.map((v) => ({
      name: v.name, x: v.x, y: v.y, w: SCALED_SIZE, h: SCALED_SIZE,
    })),
  ];
}

function assertClearance(layout, min) {
  const boxes = boxesOf(layout);
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const gap = clearance(boxes[i], boxes[j]);
      assert.ok(gap >= min, `${boxes[i].name} 与 ${boxes[j].name} 间距 ${gap} < ${min}`);
    }
  }
}

test("示例图给 scaled 与 join 留出标签空间", () => {
  const layout = layoutScope(EXAMPLE, []);
  const scale = layout.modules.find((m) => m.name === "scale");
  const join = layout.modules.find((m) => m.name === "join");
  const scaled = layout.variables.find((v) => v.name === "scaled");
  assert.ok(scaled.x - (scale.x + scale.w) >= 40, "scaled 离写入模块太近");
  assert.ok(join.x - (scaled.x + SCALED_SIZE) >= 40, "scaled 离读取模块太近");
  assertClearance(layout, MIN_CLEARANCE);
  // 示例布局要放进 1280×820 下 #canvas 的可用区（约 960×773）。
  assert.ok(layout.width <= 840 && layout.height <= 640, "示例图超出画布可用区");
});

test("嵌套与环状布局也保持盒间空隙", () => {
  const nested = emptyDoc();
  addVariable(nested, [], "x", { dtype: "float32" });
  addVariable(nested, [], "y", { dtype: "float32" });
  addSubgraph(nested, [], "block");
  addVariable(nested, ["block"], "inner", { dtype: "float32" });
  addModule(nested, [], "scale", "scale", ["x", "x"], ["y"], {});
  addModule(nested, ["block"], "inner_sum", "add", ["inner", "x"], ["y"], {});
  assertClearance(layoutScope(nested, []), MIN_CLEARANCE);
  assertClearance(layoutScope(nested, ["block"]), MIN_CLEARANCE);

  const cyclic = emptyDoc();
  addVariable(cyclic, [], "p", { dtype: "float32" });
  addVariable(cyclic, [], "q", { dtype: "float32" });
  addModule(cyclic, [], "m1", "op", ["q"], ["p"], {});
  addModule(cyclic, [], "m2", "op", ["p"], ["q"], {});
  assertClearance(layoutScope(cyclic, []), MIN_CLEARANCE);
});

test("marquee selects leaf modules fully contained in the rectangle", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "a", { dtype: "float32" });
  addVariable(doc, [], "b", { dtype: "float32" });
  addModule(doc, [], "alpha", "add", ["x", "x"], ["a"], {});
  addModule(doc, [], "beta", "mul", ["a", "x"], ["b"], {});
  const layout = layoutScope(doc, []);
  const alpha = layout.modules.find((m) => m.name === "alpha");
  const beta = layout.modules.find((m) => m.name === "beta");

  // Exactly the alpha box, boundaries included.
  assert.deepEqual(
    modulesInRect(layout, { x: alpha.x, y: alpha.y, w: alpha.w, h: alpha.h }),
    ["alpha"],
  );
  // Alpha plus half of beta still selects only alpha; variables never count.
  const partial = {
    x: alpha.x,
    y: Math.min(alpha.y, beta.y),
    w: beta.x + beta.w / 2 - alpha.x,
    h: Math.max(alpha.y + alpha.h, beta.y + beta.h) - Math.min(alpha.y, beta.y),
  };
  assert.deepEqual(modulesInRect(layout, partial), ["alpha"]);
  // One pixel short of alpha's left edge excludes it.
  assert.deepEqual(
    modulesInRect(layout, { x: alpha.x - 1, y: alpha.y, w: alpha.w, h: alpha.h }),
    [],
  );
  // Both boxes, returned in layout order.
  const both = {
    x: Math.min(alpha.x, beta.x),
    y: Math.min(alpha.y, beta.y),
    w: Math.max(alpha.x + alpha.w, beta.x + beta.w) - Math.min(alpha.x, beta.x),
    h: Math.max(alpha.y + alpha.h, beta.y + beta.h) - Math.min(alpha.y, beta.y),
  };
  assert.deepEqual(modulesInRect(layout, both), ["alpha", "beta"]);
  assert.deepEqual(modulesInRect(layout, { x: 0, y: 0, w: 0, h: 0 }), []);
});

test("marquee skips subgraphs and drafts and stays within the current scope", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "scale", "mul", ["x", "x"], ["z"], {});
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "inner_sum", "add", ["x", "x"], ["y"], {});

  const rootLayout = layoutScope(doc, []);
  const full = { x: -10000, y: -10000, w: 20000, h: 20000 };
  assert.deepEqual(modulesInRect(rootLayout, full), ["scale"]);
  assert.deepEqual(
    modulesInRect(layoutScope(doc, ["block"]), full),
    ["inner_sum"],
  );

  // A draft is a leaf module like any other until the caller excludes it.
  addModule(doc, [], "draft", "add", [], [], {});
  const withDraft = layoutScope(doc, []);
  assert.deepEqual(modulesInRect(withDraft, full), ["draft", "scale"]);
  assert.deepEqual(modulesInRect(withDraft, full, ["draft"]), ["scale"]);
  assert.deepEqual(modulesInRect(withDraft, full, new Set(["draft"])), ["scale"]);
});

test("subgraph boundaries are derived from internal reads and writes", () => {
  const grouped = groupModulesIntoSubgraph(EXAMPLE, [], ["scale", "join"], "subgraph");
  assert.deepEqual(subgraphBoundary(grouped, [], "subgraph"), {
    inputs: ["x", "gain"],
    outputs: ["y"],
  });
  const layout = layoutScope(grouped, []);
  const entry = layout.modules.find((m) => m.name === "subgraph");
  assert.equal(entry.kind, "subgraph");
  assert.deepEqual(entry.inputs, ["x", "gain"]);
  assert.deepEqual(entry.outputs, ["y"]);
  assert.deepEqual(layout.variables.map((v) => v.name), ["gain", "x", "y"]);
  assert.deepEqual(layout.edges, [
    { from: { kind: "variable", name: "x" }, to: { kind: "module", name: "subgraph", port: "x" } },
    { from: { kind: "variable", name: "gain" }, to: { kind: "module", name: "subgraph", port: "gain" } },
    { from: { kind: "module", name: "subgraph", port: "y" }, to: { kind: "variable", name: "y" } },
  ]);
  // The document itself never receives boundary fields.
  assert.deepEqual(Object.keys(getScope(grouped, []).modules.subgraph).sort(), [
    "modules", "variables",
  ]);
});

test("cross-boundary outputs, shared inputs and nested scopes derive parent ports", () => {
  const solo = groupModulesIntoSubgraph(EXAMPLE, [], ["scale"], "solo");
  const soloLayout = layoutScope(solo, []);
  const soloEntry = soloLayout.modules.find((m) => m.name === "solo");
  assert.deepEqual(soloEntry.inputs, ["x", "gain"]);
  assert.deepEqual(soloEntry.outputs, ["scaled"]);
  assert.ok(soloLayout.edges.some((e) => e.from.kind === "module"
    && e.from.name === "solo" && e.from.port === "scaled"
    && e.to.kind === "variable" && e.to.name === "scaled"));
  assert.ok(soloLayout.edges.some((e) => e.from.kind === "variable"
    && e.from.name === "scaled"
    && e.to.kind === "module" && e.to.name === "join"));

  const reader = groupModulesIntoSubgraph(EXAMPLE, [], ["join"], "reader");
  const readerEntry = layoutScope(reader, []).modules.find((m) => m.name === "reader");
  assert.deepEqual(readerEntry.inputs, ["x", "scaled"]);
  assert.deepEqual(readerEntry.outputs, ["y"]);

  // A private declaration inside the subgraph shadows the parent variable.
  const shadow = emptyDoc();
  addVariable(shadow, [], "x", { dtype: "float32" });
  addVariable(shadow, [], "z", { dtype: "float32" });
  addVariable(shadow, [], "y", { dtype: "float32" });
  addSubgraph(shadow, [], "outer");
  addVariable(shadow, ["outer"], "x", { dtype: "float32" });
  addModule(shadow, ["outer"], "inner", "add", ["x", "x"], ["y"], {});
  assert.deepEqual(subgraphBoundary(shadow, [], "outer"), { inputs: [], outputs: ["y"] });

  // A direct module and a nested scope both pass outer reads/writes upward.
  const direct = emptyDoc();
  addVariable(direct, [], "x", { dtype: "float32" });
  addVariable(direct, [], "z", { dtype: "float32" });
  addVariable(direct, [], "y", { dtype: "float32" });
  addSubgraph(direct, [], "outer");
  addModule(direct, ["outer"], "worker", "add", ["x", "x"], ["y"], {});
  assert.deepEqual(subgraphBoundary(direct, [], "outer"), { inputs: ["x"], outputs: ["y"] });

  const nested = emptyDoc();
  addVariable(nested, [], "x", { dtype: "float32" });
  addVariable(nested, [], "z", { dtype: "float32" });
  addVariable(nested, [], "y", { dtype: "float32" });
  addSubgraph(nested, [], "outer");
  addSubgraph(nested, ["outer"], "deep");
  addModule(nested, ["outer", "deep"], "worker", "add", ["x", "x"], ["y"], {});
  assert.deepEqual(subgraphBoundary(nested, [], "outer"), { inputs: ["x"], outputs: ["y"] });
  const outerEntry = layoutScope(nested, []).modules.find((m) => m.name === "outer");
  assert.deepEqual(outerEntry.inputs, ["x"]);
  assert.deepEqual(outerEntry.outputs, ["y"]);
});
