import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emptyDoc, getScope, addVariable, addModule, addSubgraph } from "../../src/vari_ai/app/static/doc.mjs";
import { groupModulesIntoSubgraph } from "../../src/vari_ai/app/static/doc.mjs";
import {
  chipLabels,
  layoutScope,
  modulesInRect,
  subgraphBoundary,
} from "../../src/vari_ai/app/static/layout.mjs";
import { portY } from "../../src/vari_ai/app/static/routing.mjs";

// A chip is 30px high; its width is estimated by layout.mjs from the name and
// shape so the router and the renderer share exactly one box.
const CHIP_HEIGHT = 30;
const MIN_CLEARANCE = 24;

function boxesOf(layout) {
  return [
    ...layout.modules.map(({ name, x, y, w, h }) => ({ name, x, y, w, h })),
    ...layout.variables.map(({ name, x, y, w, h }) => ({ name, x, y, w, h })),
  ];
}

function clearance(a, b) {
  const dx = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.max(dx, dy);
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

function assertNoOverlap(layout) {
  const boxes = boxesOf(layout);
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

function cy(variable) {
  return variable.y + variable.h / 2;
}

function find(layout, name) {
  const found = layout.variables.find((v) => v.name === name);
  assert.ok(found, `variable ${name} missing`);
  return found;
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
  for (const variable of nested.variables) {
    assert.equal(variable.h, CHIP_HEIGHT, `${variable.name} chip height`);
    assert.ok(variable.w > 0, `${variable.name} chip width`);
  }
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
  // y is terminal: it lives in the chip column after the writer's module column.
  assert.ok(y.x >= block.x + block.w, "written variable starts inside the subgraph box");
  assert.ok(y.x >= block.x + block.w + MIN_CLEARANCE - 0.001, "written variable needs label room");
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

function exampleLayout() {
  return layoutScope(EXAMPLE, []);
}

test("示例图给 scaled 与 join 留出标签空间", () => {
  const layout = exampleLayout();
  const scale = layout.modules.find((m) => m.name === "scale");
  const join = layout.modules.find((m) => m.name === "join");
  const scaled = find(layout, "scaled");
  assert.ok(scaled.x - (scale.x + scale.w) >= 40, "scaled 离写入模块太近");
  assert.ok(join.x - (scaled.x + scaled.w) >= 40, "scaled 离读取模块太近");
  assertClearance(layout, MIN_CLEARANCE);
  // 示例布局要放进 1280×820 下 #canvas 的可用区（约 952×773）。
  assert.ok(layout.width <= 940 && layout.height <= 640, `示例图超出画布可用区: ${layout.width}×${layout.height}`);
});

test("example separates variable and module columns left to right", () => {
  const layout = exampleLayout();
  const x = find(layout, "x");
  const gain = find(layout, "gain");
  const scaled = find(layout, "scaled");
  const y = find(layout, "y");
  const scale = layout.modules.find((m) => m.name === "scale");
  const join = layout.modules.find((m) => m.name === "join");

  for (const variable of layout.variables) {
    assert.equal(variable.h, CHIP_HEIGHT, `${variable.name} chip height`);
    assert.ok(variable.w > 0, `${variable.name} chip width`);
  }
  for (const variable of layout.variables) {
    for (const module of layout.modules) {
      const overlaps = variable.x < module.x + module.w && module.x < variable.x + variable.w;
      assert.ok(!overlaps, `${variable.name} shares a column with ${module.name}`);
    }
  }
  // Source chips are right-aligned in their own column.
  assert.equal(x.x + x.w, gain.x + gain.w, "source chips share their right edge");
  assert.ok(x.x + x.w < scale.x, "source column is left of the first module column");
  assert.ok(scale.x + scale.w < scaled.x, "scaled chip sits after its writer module");
  assert.ok(scaled.x + scaled.w < join.x, "scaled chip sits before its reader");
  assert.ok(scale.x < join.x, "modules run left to right by dependency");
  assert.ok(join.x + join.w < y.x, "terminal chip sits after its writer");
  assert.ok(scaled.x - (scale.x + scale.w) >= 40, "scaled clears its writer module");
  assert.ok(join.x - (scaled.x + scaled.w) >= 40, "scaled clears its reader module");
  assertClearance(layout, MIN_CLEARANCE);
  assert.ok(layout.width <= 940 && layout.height <= 640, `示例布局 ${layout.width}×${layout.height} 超出 940×640`);
});

test("example input variables follow their target port order", () => {
  const layout = exampleLayout();
  const x = find(layout, "x");
  const gain = find(layout, "gain");
  const scaled = find(layout, "scaled");
  const y = find(layout, "y");
  const scale = layout.modules.find((m) => m.name === "scale");
  const join = layout.modules.find((m) => m.name === "join");

  assert.ok(cy(x) < cy(gain), "x sits above gain in the source column");
  assert.ok(cy(x) < cy(scaled), "x sits above scaled");
  assert.ok(Math.abs(cy(x) - portY(join, 0, 2)) <= 0.51, "x anchors join input 0");
  assert.ok(Math.abs(cy(scaled) - portY(join, 1, 2)) <= 0.51, "scaled anchors join input 1");
  assert.ok(Math.abs(cy(gain) - portY(scale, 1, 2)) <= 0.51, "gain anchors scale input 1");
  assert.ok(Math.abs(cy(y) - portY(join, 0, 1)) <= 0.51, "y anchors join output 0");

  // Within every example module, the chips follow the declared input order.
  for (const module of [scale, join]) {
    const inputs = EXAMPLE.modules[module.name].inputs;
    const chips = inputs.map((name) => find(layout, name));
    for (let i = 0; i + 1 < chips.length; i += 1) {
      assert.ok(cy(chips[i]) < cy(chips[i + 1]), `${module.name}: ${inputs[i]} should sit above ${inputs[i + 1]}`);
    }
  }
});

test("repeated inputs use the deduplicated first occurrence for order and anchors", () => {
  const joinDoc = (inputs) => {
    const doc = emptyDoc();
    addVariable(doc, [], "x", { dtype: "float32" });
    addVariable(doc, [], "scaled", { dtype: "float32" });
    addVariable(doc, [], "y", { dtype: "float32" });
    addModule(doc, [], "join", "concat", inputs, ["y"], { axis: 0 });
    return doc;
  };
  const first = layoutScope(joinDoc(["x", "scaled", "scaled"]), []);
  const second = layoutScope(joinDoc(["x", "x", "scaled"]), []);
  assert.deepEqual(first, second);
  const join = first.modules.find((m) => m.name === "join");
  const x = find(first, "x");
  const scaled = find(first, "scaled");
  assert.ok(cy(x) < cy(scaled), "source order follows the deduplicated port order");
  assert.ok(Math.abs(cy(x) - portY(join, 0, 2)) <= 0.51, "the first source chip anchors input 0");
  // Both chips live in the source column, so only the first can claim the
  // module's anchor; the second keeps the 70px row rhythm and takes a soft S.
  assert.ok(Math.abs((cy(scaled) - cy(x)) - 70) <= 0.51, "source chips keep their 70px rhythm");
});

test("example layout is generic under renaming", () => {
  const renamed = {
    version: 2,
    variables: {
      a: { dtype: "float32", shape: ["B", "N"] },
      b: { dtype: "float32" },
      c: { dtype: "float32" },
      d: { dtype: "float32" },
    },
    modules: {
      p: { op: "mul", inputs: ["a", "b"], outputs: ["c"] },
      q: { op: "concat", inputs: ["a", "c"], outputs: ["d"], axis: 1 },
    },
  };
  const layout = layoutScope(renamed, []);
  const a = find(layout, "a");
  const b = find(layout, "b");
  const c = find(layout, "c");
  const d = find(layout, "d");
  const p = layout.modules.find((m) => m.name === "p");
  const q = layout.modules.find((m) => m.name === "q");

  assert.equal(a.x + a.w, b.x + b.w, "sources stay right-aligned");
  assert.ok(a.x + a.w < p.x);
  assert.ok(p.x + p.w < c.x);
  assert.ok(c.x + c.w < q.x);
  assert.ok(q.x + q.w < d.x);
  assert.ok(cy(a) < cy(b));
  assert.ok(cy(a) < cy(c));
  assert.ok(Math.abs(cy(a) - portY(q, 0, 2)) <= 0.51);
  assert.ok(Math.abs(cy(c) - portY(q, 1, 2)) <= 0.51);
  assert.ok(Math.abs(cy(b) - portY(p, 1, 2)) <= 0.51);
  assert.ok(Math.abs(cy(d) - portY(q, 0, 1)) <= 0.51);
  assertClearance(layout, MIN_CLEARANCE);
  assert.ok(layout.width <= 940 && layout.height <= 640, `改名后的布局 ${layout.width}×${layout.height} 超出上限`);
});

test("chip width follows the displayed shape text and stays bounded", () => {
  const plain = layoutScope(EXAMPLE, []);
  const inferred = layoutScope(EXAMPLE, [], { y: ["B", "2 * N"], scaled: ["B", "N"] });
  assert.equal(find(inferred, "y").h, CHIP_HEIGHT);
  assert.ok(find(inferred, "y").w >= find(plain, "y").w);
  assert.ok(find(inferred, "scaled").w >= find(plain, "scaled").w);
  assert.ok(inferred.width <= 940 && inferred.height <= 640, `推断形状后的布局 ${inferred.width}×${inferred.height} 超出上限`);
  const longName = layoutScope(EXAMPLE, [], { x: ["B", "2 * N", "C", "D", "E"] });
  assert.ok(find(longName, "x").w <= 200, "长名称的 chip 宽度有上限");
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

test("port count drives module and subgraph height while one/two ports keep their look", () => {
  const doc = emptyDoc();
  const outputs = ["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8", "p1", "p2", "p3", "p4", "p5", "q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8"];
  for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", ...outputs]) {
    addVariable(doc, [], name, { dtype: "float32" });
  }
  addModule(doc, [], "one_in", "op", ["a"], ["o1"], {});
  addModule(doc, [], "two_in", "op", ["a", "b"], ["o2"], {});
  addModule(doc, [], "three_in", "op", ["a", "b", "c"], ["o3"], {});
  addModule(doc, [], "five_in", "op", ["a", "b", "c", "d", "e"], ["o4"], {});
  addModule(doc, [], "six_in", "op", ["a", "b", "c", "d", "e", "f"], ["o5"], {});
  addModule(doc, [], "eight_in", "op", ["a", "b", "c", "d", "e", "f", "g", "h"], ["o6"], {});
  addModule(doc, [], "five_out", "op", ["a"], ["p1", "p2", "p3", "p4", "p5"], {});
  addModule(doc, [], "eight_out", "op", ["o7"], ["q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8"], {});
  addModule(doc, [], "dup_six", "op", ["a", "a", "b", "b", "c", "c"], ["o8"], {});
  addModule(doc, [], "draft", "op", [], [], {});
  const layout = layoutScope(doc, []);
  const byName = new Map(layout.modules.map((module) => [module.name, module]));
  const height = (name) => byName.get(name).h;

  // One and two visible ports keep the original 64px box and 16/48 centres.
  assert.equal(height("one_in"), 64);
  assert.equal(height("two_in"), 64);
  assert.equal(portY(byName.get("two_in"), 0, 2) - byName.get("two_in").y, 16);
  assert.equal(portY(byName.get("two_in"), 1, 2) - byName.get("two_in").y, 48);
  assert.equal(height("draft"), 64);

  // Three or more visible ports grow the box: 16px inset + 20px pitch minimum.
  const expected = { three_in: 72, five_in: 112, six_in: 132, eight_in: 172 };
  for (const [name, h] of Object.entries(expected)) {
    assert.equal(height(name), h, `${name} height`);
    const module = byName.get(name);
    const total = { three_in: 3, five_in: 5, six_in: 6, eight_in: 8 }[name];
    const first = portY(module, 0, total);
    const last = portY(module, total - 1, total);
    assert.ok(Math.abs(first - (module.y + 16)) < 1e-6, `${name} first port inset`);
    assert.ok(Math.abs(last - (module.y + module.h - 16)) < 1e-6, `${name} last port inset`);
    const pitch = portY(module, 1, total) - first;
    assert.ok(pitch >= 20 - 1e-6, `${name} port pitch ${pitch} < 20`);
  }
  // Outputs count too, and duplicate inputs count as their visible circles.
  assert.equal(height("five_out"), 112);
  assert.equal(height("eight_out"), 172);
  assert.equal(height("dup_six"), 132, "six declared circles, not three deduplicated inputs");
  assertClearance(layout, MIN_CLEARANCE);
});

test("subgraph height follows derived boundary ports on both sides", () => {
  const doc = emptyDoc();
  for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "out"]) {
    addVariable(doc, [], name, { dtype: "float32" });
  }
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "inner6", "op", ["a", "b", "c", "d", "e", "f"], ["out"], {});
  const six = layoutScope(doc, []).modules.find((module) => module.name === "block");
  assert.equal(six.kind, "subgraph");
  assert.equal(six.inputs.length, 6);
  assert.equal(six.h, 132, "six boundary inputs need more than the 68px base");
  assert.ok(portY(six, 1, 6) - portY(six, 0, 6) >= 20 - 1e-6, "subgraph boundary pitch");

  const docEight = emptyDoc();
  for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "out"]) {
    addVariable(docEight, [], name, { dtype: "float32" });
  }
  addSubgraph(docEight, [], "block");
  addModule(docEight, ["block"], "inner8", "op", ["a", "b", "c", "d", "e", "f", "g", "h"], ["out"], {});
  const eight = layoutScope(docEight, []).modules.find((module) => module.name === "block");
  assert.equal(eight.h, 172);
  assert.ok(portY(eight, 1, 8) - portY(eight, 0, 8) >= 20 - 1e-6);

  // The two-port example subgraph keeps its 68px look (16/52 centres).
  const two = layoutScope(EXAMPLE, []).modules.find((module) => module.name === "join");
  assert.equal(two.h, 64);
  const grouped = groupModulesIntoSubgraph(EXAMPLE, [], ["scale", "join"], "subgraph");
  const boundary = layoutScope(grouped, []).modules.find((module) => module.name === "subgraph");
  assert.equal(boundary.h, 68);
  assert.equal(portY(boundary, 0, 2) - boundary.y, 16);
  assert.equal(portY(boundary, 1, 2) - boundary.y, 52);
});

test("a wider subgraph column still leaves the full chip gap after it", () => {
  const doc = emptyDoc();
  for (const name of ["x", "y", "z", "out"]) addVariable(doc, [], name, { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "inner", "op", ["x", "y"], ["z"], {});
  addModule(doc, [], "reader", "op", ["z"], ["out"], {});
  const layout = layoutScope(doc, []);
  const block = layout.modules.find((module) => module.name === "block");
  const z = find(layout, "z");
  const reader = layout.modules.find((module) => module.name === "reader");
  assert.equal(block.w, 172);
  assert.ok(z.x - (block.x + block.w) >= 64 - 1e-6, `chip after subgraph gap ${(z.x - (block.x + block.w)).toFixed(1)} < 64`);
  assert.ok(reader.x - (z.x + z.w) >= 72 - 1e-6, `reader after chip gap ${(reader.x - (z.x + z.w)).toFixed(1)} < 72`);
  // The terminal chip after the wider subgraph keeps the same 64px gap too.
  const grouped = groupModulesIntoSubgraph(EXAMPLE, [], ["scale", "join"], "subgraph");
  const parent = layoutScope(grouped, []);
  const sub = parent.modules.find((module) => module.name === "subgraph");
  const y = find(parent, "y");
  assert.ok(y.x - (sub.x + sub.w) >= 64 - 1e-6, `terminal after subgraph gap ${(y.x - (sub.x + sub.w)).toFixed(1)} < 64`);
});

test("long chips truncate the name first but always keep room for the shape", () => {
  const shape = "B, 2 * N, C";
  const labels = chipLabels("very_long_variable_name_abcdefghij", shape, 180);
  assert.ok(labels.name.endsWith("\u2026"), `name should be ellipsized: ${labels.name}`);
  assert.equal(labels.shape, shape, "the complete shape stays visible");
  assert.ok(labels.nameWidth + 7 + labels.shapeWidth <= 180 - 34 + 0.01, "both texts fit inside the chip");
  assert.ok(labels.nameWidth > 20, "the name keeps a readable prefix");

  const huge = "B, 2 * N, C, D, E, F, G, H, I, J, K, L, M";
  const clipped = chipLabels("x", huge, 180);
  assert.equal(clipped.name, "x");
  assert.ok(clipped.shape.endsWith("\u2026") && clipped.shape.length > 2, "an overlong shape is ellipsized, never hidden");
  assert.ok(clipped.nameWidth + 7 + clipped.shapeWidth <= 180 - 34 + 0.01);

  const normal = chipLabels("scaled", "B, N", 109);
  assert.equal(normal.name, "scaled");
  assert.equal(normal.shape, "B, N");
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
  assert.equal(entry.w, 172);
  assert.equal(entry.h, 68);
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
  for (const variable of layout.variables) {
    assert.ok(variable.w > 0 && variable.h === CHIP_HEIGHT);
  }
  assertClearance(layout, MIN_CLEARANCE);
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

test("bound subgraph uses portHints order and labels only when consistent", () => {
  const grouped = groupModulesIntoSubgraph(EXAMPLE, [], ["scale", "join"], "subgraph");
  // Derived boundary is inputs [x, gain], output [y] (existing contract).
  const before = layoutScope(grouped, []).modules.find((m) => m.name === "subgraph");
  assert.deepEqual(before.inputs, ["x", "gain"]);
  assert.equal(before.inputLabels, undefined);

  // A consistent hint reorders ports and supplies display labels.
  const hints = {
    subgraph: {
      inputs: [
        { variable: "gain", label: "增益" },
        { variable: "x", label: "输入 X" },
      ],
      outputs: [{ variable: "y", label: "输出 Y" }],
    },
  };
  const hinted = layoutScope(grouped, [], {}, hints);
  const sub = hinted.modules.find((m) => m.name === "subgraph");
  assert.deepEqual(sub.inputs, ["gain", "x"]);
  assert.deepEqual(sub.inputLabels, ["增益", "输入 X"]);
  assert.deepEqual(sub.outputs, ["y"]);
  assert.deepEqual(sub.outputLabels, ["输出 Y"]);
  // Reordered input ports move the chip anchors: gain (index 0) is above x (index 1).
  const gainChip = hinted.variables.find((v) => v.name === "gain");
  const xChip = hinted.variables.find((v) => v.name === "x");
  assert.ok(gainChip.y < xChip.y, "reordered hint puts gain on the first/top port");

  // Missing one input variable: the whole hint is ignored, no labels, derived order.
  const missing = { subgraph: { inputs: [{ variable: "x", label: "X" }], outputs: [{ variable: "y", label: "Y" }] } };
  const fb = layoutScope(grouped, [], {}, missing).modules.find((m) => m.name === "subgraph");
  assert.deepEqual(fb.inputs, ["x", "gain"]);
  assert.equal(fb.inputLabels, undefined);
  assert.equal(fb.outputLabels, undefined);

  // An extra / wrong-direction variable (output y listed as input) invalidates it.
  const wrong = {
    subgraph: {
      inputs: [
        { variable: "x", label: "X" },
        { variable: "gain", label: "G" },
        { variable: "y", label: "Y" },
      ],
      outputs: [],
    },
  };
  const wsub = layoutScope(grouped, [], {}, wrong).modules.find((m) => m.name === "subgraph");
  assert.deepEqual(wsub.inputs, ["x", "gain"]);
  assert.equal(wsub.inputLabels, undefined);

  // A hint for an unknown subgraph name is simply unused; three-arg calls are unchanged.
  const unknown = layoutScope(grouped, [], {}, { nope: hints.subgraph }).modules.find((m) => m.name === "subgraph");
  assert.deepEqual(unknown.inputs, ["x", "gain"]);
  assert.equal(unknown.inputLabels, undefined);
  const threeArg = layoutScope(grouped, [], {}).modules.find((m) => m.name === "subgraph");
  assert.deepEqual(threeArg.inputs, ["x", "gain"]);
});

test("duplicate internal ports stay logical in layout edges and ordered on both boundaries", () => {
  const doc = emptyDoc();
  for (const name of ["x", "b", "scaled", "y"]) addVariable(doc, [], name, { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "inner", "add", ["x", "b", "x"], ["scaled"], {});
  addModule(doc, [], "join", "concat", ["x", "scaled"], ["y"], { axis: 0 });
  // Inner scope: the leaf still declares x, b, x; layout.edges stay logical.
  const inner = layoutScope(doc, ["block"]);
  const innerNodes = getScope(doc, ["block"]).modules;
  assert.deepEqual(innerNodes.inner.inputs, ["x", "b", "x"]);
  assert.deepEqual(inner.edges, [
    { from: { kind: "variable", name: "x" }, to: { kind: "module", name: "inner", port: "x" } },
    { from: { kind: "variable", name: "b" }, to: { kind: "module", name: "inner", port: "b" } },
    { from: { kind: "module", name: "inner", port: "scaled" }, to: { kind: "variable", name: "scaled" } },
  ]);
  const xChip = find(inner, "x");
  const bChip = find(inner, "b");
  assert.ok(cy(xChip) < cy(bChip), "first x occurrence anchors above b");
  assertNoOverlap(inner);
  // Outer scope: derived boundary keeps first-occurrence order; logical edges stay deduplicated.
  const outer = layoutScope(doc, []);
  const block = outer.modules.find((module) => module.name === "block");
  assert.deepEqual(block.inputs, ["x", "b"]);
  assert.deepEqual(block.outputs, ["scaled"]);
  assert.deepEqual(outer.edges, [
    { from: { kind: "variable", name: "x" }, to: { kind: "module", name: "block", port: "x" } },
    { from: { kind: "variable", name: "b" }, to: { kind: "module", name: "block", port: "b" } },
    { from: { kind: "module", name: "block", port: "scaled" }, to: { kind: "variable", name: "scaled" } },
    { from: { kind: "variable", name: "x" }, to: { kind: "module", name: "join", port: "x" } },
    { from: { kind: "variable", name: "scaled" }, to: { kind: "module", name: "join", port: "scaled" } },
    { from: { kind: "module", name: "join", port: "y" }, to: { kind: "variable", name: "y" } },
  ]);
  assertNoOverlap(outer);
  // A consistent boundary hint reorders outside ports while inner declarations stay intact.
  const hints = { block: { inputs: [{ variable: "b", label: "B" }, { variable: "x", label: "X" }], outputs: [{ variable: "scaled", label: "S" }] } };
  const hinted = layoutScope(doc, [], {}, hints);
  const hintedBlock = hinted.modules.find((module) => module.name === "block");
  assert.deepEqual(hintedBlock.inputs, ["b", "x"]);
  assert.deepEqual(hintedBlock.inputLabels, ["B", "X"]);
  assert.equal(hinted.edges[0].from.name, "b");
  assert.equal(hinted.edges[0].to.port, "b");
  assert.equal(hinted.edges[1].from.name, "x");
  assert.equal(hinted.edges[1].to.port, "x");
  assertNoOverlap(hinted);
  assert.deepEqual(getScope(doc, ["block"]).modules.inner.inputs, ["x", "b", "x"]);
});
