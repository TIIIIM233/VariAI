import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  emptyDoc, getScope, addVariable, addModule, addSubgraph, groupModulesIntoSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import {
  ARROW_GAP,
  ARROW_HALF,
  ARROW_SPAN,
  MODULE_OUTPUT_LEAD,
  PORT_APPROACH,
  PORT_RADIUS,
  VARIABLE_LEAD,
  arrowForRoute,
  graphSignature,
  orderedPorts,
  planEdgeRoutes,
  portY,
  sampleRoute,
} from "../../src/vari_ai/app/static/routing.mjs";

const EXAMPLE = JSON.parse(
  readFileSync(new URL("../../examples/model.json", import.meta.url), "utf8"),
);

/** The end of an edge that touches a variable: the chip edge facing the port. */
function chipAnchor(variable, port) {
  const right = port.x >= variable.x + variable.w / 2;
  return {
    x: right ? variable.x + variable.w : variable.x,
    y: variable.y + variable.h / 2,
  };
}

function shapeTextFor(variable) {
  return Array.isArray(variable.shape) && variable.shape.length > 0
    ? variable.shape.join(", ")
    : "?";
}

// Synthetic label boxes mirroring the rendered SVG labels closely enough to
// exercise routing without a DOM. Browser acceptance checks the real measured
// text boxes separately.
function textBoxesFor(layout) {
  const boxes = [];
  for (const module of layout.modules) {
    const mid = module.y + module.h / 2;
    if (module.kind === "subgraph") {
      boxes.push({
        x: module.x + module.w / 2 - 11,
        y: mid - 19,
        w: 22,
        h: 12,
        cls: "node-eyebrow",
        owner: module.name,
      });
      const width = Math.max(20, module.name.length * 8);
      boxes.push({
        x: module.x + module.w / 2 - width / 2,
        y: mid - 3,
        w: width,
        h: 16,
        cls: "node-name",
        owner: module.name,
      });
      continue;
    }
    const nameWidth = Math.max(20, module.name.length * 8);
    boxes.push({
      x: module.x + module.w / 2 - nameWidth / 2,
      y: mid - 18,
      w: nameWidth,
      h: 16,
      cls: "node-name",
      owner: module.name,
    });
    const opWidth = Math.max(16, (module.op || "?").length * 6.3);
    boxes.push({
      x: module.x + module.w / 2 - opWidth / 2,
      y: mid + 3,
      w: opWidth,
      h: 17,
      cls: "node-op",
      owner: module.name,
    });
  }
  for (const variable of layout.variables) {
    const nameWidth = Math.max(8, variable.name.length * 6.8);
    boxes.push({
      x: variable.x + 23,
      y: variable.y + 6,
      w: nameWidth,
      h: 16,
      cls: "variable-name",
      owner: variable.name,
    });
    const shapeWidth = Math.max(6, shapeTextFor(variable).length * 6);
    boxes.push({
      x: variable.x + 23 + nameWidth + 7,
      y: variable.y + 7,
      w: shapeWidth,
      h: 14,
      cls: "variable-shape",
      owner: variable.name,
    });
  }
  return boxes;
}

function inside(point, rect) {
  return point.x > rect.x + 0.01 && point.x < rect.x + rect.w - 0.01
    && point.y > rect.y + 0.01 && point.y < rect.y + rect.h - 0.01;
}

/** Obstacles a sampled route cuts through: labels, unrelated boxes and chips. */
function routeViolations(route, layout, textBoxes) {
  const { variable, module } = route;
  const problems = [];
  for (const point of sampleRoute(route.segments, 1.5)) {
    for (const text of textBoxes) {
      if (inside(point, text)) {
        problems.push(`text ${text.cls}:${text.owner}`);
      }
    }
    for (const other of layout.modules) {
      if (other.name !== module.name && inside(point, other)) {
        problems.push(`node ${other.name}`);
      }
    }
    for (const other of layout.variables) {
      if (other.name === variable.name) continue;
      if (inside(point, other)) {
        problems.push(`variable ${other.name}`);
      }
    }
  }
  return [...new Set(problems)];
}

function near(a, b, tolerance = 0.15) {
  return Math.hypot(a.x - b.x, a.y - b.y) <= tolerance;
}

/** Each routed edge starts or ends on the indexed declared port and the facing chip edge. */
function assertEndpoints(route, nodes) {
  const { variable, module, side, index, total, port, segments } = route;
  const node = nodes[module.name];
  const declared = side === "inputs" ? node.inputs : node.outputs;
  assert.equal(total, declared.length, `${module.name}.${side} total`);
  // Duplicate names (x*x) occupy several slots: the route index must be one
  // of that variable's declared occurrences, not always the first indexOf hit.
  assert.ok(declared.indexOf(variable.name) >= 0, `${module.name}.${side} declares ${variable.name}`);
  assert.equal(declared[index], variable.name, `${module.name}.${side} port ${index} must bind ${variable.name}`);
  assert.equal(port.x, side === "inputs" ? module.x : module.x + module.w);
  assert.equal(port.y, portY(module, index, declared.length));
  const points = sampleRoute(segments, 1);
  const from = points[0];
  const to = points[points.length - 1];
  const fromIsPort = near(from, port);
  const toIsPort = near(to, port);
  assert.notEqual(fromIsPort, toIsPort, `${variable.name}->${module.name} must have one port end`);
  const chipEnd = fromIsPort ? to : from;
  const expected = chipAnchor(variable, port);
  assert.ok(near(chipEnd, expected), `${variable.name}->${module.name} must end on the chip edge facing the port: ${JSON.stringify(chipEnd)} vs ${JSON.stringify(expected)}`);
}

function joinDoc(inputs) {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "scaled", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "join", "concat", inputs, ["y"], { axis: 0 });
  return doc;
}

function chainWithHub() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  const chain = [
    ["m1", "add", ["x", "x"], ["a"]],
    ["m2", "mul", ["a", "x"], ["b"]],
    ["m3", "add", ["b", "x"], ["c"]],
    ["m4", "mul", ["c", "x"], ["d"]],
    ["m5", "add", ["d", "x"], ["e"]],
  ];
  for (const [name, op, inputs, outputs] of chain) {
    for (const output of outputs) {
      addVariable(doc, [], output, { dtype: "float32" });
    }
    addModule(doc, [], name, op, inputs, outputs, {});
  }
  return doc;
}

function groupedDoc() {
  return groupModulesIntoSubgraph(EXAMPLE, [], ["scale", "join"], "subgraph");
}

const DENSE_SHAPES = {
  a: ["8", "16"], b: ["8", "16"], c: ["8", "16"],
  t1: ["8", "16"], t2: ["8", "16"], t3: ["8", "16"], t4: ["8", "16"], out: ["16", "16"],
};

/** Mirror of the dense-1280 model whose 8,16 shapes made the old S arcs 4px wide. */
function denseDoc() {
  const doc = emptyDoc();
  for (const name of ["a", "b", "c"]) addVariable(doc, [], name, { dtype: "float32", shape: [8, 16] });
  for (const name of ["t1", "t2", "t3", "t4", "out"]) addVariable(doc, [], name, { dtype: "float32" });
  addModule(doc, [], "m1", "add", ["a", "b"], ["t1"], {});
  addModule(doc, [], "m2", "add", ["b", "c"], ["t2"], {});
  addModule(doc, [], "m3", "add", ["t1", "t2"], ["t3"], {});
  addModule(doc, [], "m4", "mul", ["t3", "c"], ["t4"], {});
  addModule(doc, [], "m5", "concat", ["t4", "t3"], ["out"], { axis: 0 });
  return doc;
}

function mergeDoc(inputs) {
  const doc = emptyDoc();
  for (const name of [...new Set(inputs), "out"]) {
    addVariable(doc, [], name, { dtype: "float32", shape: [4, 8] });
  }
  addModule(doc, [], "merge", "concat", inputs, ["out"], { axis: 0 });
  return doc;
}

function split8Doc() {
  const doc = emptyDoc();
  addVariable(doc, [], "a", { dtype: "float32", shape: [8, 16] });
  const outputs = Array.from({ length: 8 }, (_, index) => `o${index + 1}`);
  for (const name of outputs) addVariable(doc, [], name, { dtype: "float32" });
  addModule(doc, [], "split", "split", ["a"], outputs, { axis: 0 });
  return doc;
}

function subgraphPortsDoc(count) {
  const doc = emptyDoc();
  const sources = ["a", "b", "c", "d", "e", "f", "g", "h"].slice(0, count);
  for (const name of [...sources, "out"]) addVariable(doc, [], name, { dtype: "float32", shape: [4, 8] });
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "inner", "concat", sources, ["out"], { axis: 0 });
  return doc;
}

function portGraze(route, layout, boxName, count, side, anchorX) {
  const problems = [];
  const box = layout.modules.find((module) => module.name === boxName);
  for (const point of sampleRoute(route.segments, 1)) {
    for (let index = 0; index < count; index += 1) {
      if (route.module.name === boxName && route.side === side && route.index === index) continue;
      const distance = Math.hypot(point.x - anchorX(box), point.y - portY(box, index, count));
      if (distance < PORT_RADIUS - 0.01) {
        problems.push(`port ${index} at ${distance.toFixed(2)}`);
      }
    }
  }
  return [...new Set(problems)];
}

function planFor(doc, shapes = {}) {
  const layout = layoutScope(doc, [], shapes);
  const nodes = getScope(doc, []).modules;
  const textBoxes = textBoxesFor(layout);
  return { layout, nodes, textBoxes, routes: planEdgeRoutes(layout, nodes, textBoxes) };
}

function routeBy(routes, variable, module) {
  const found = routes.find((route) => route.variable.name === variable && route.module.name === module);
  assert.ok(found, `route ${variable}->${module} missing`);
  return found;
}

function routeAt(routes, variable, module, index) {
  const found = routes.find((route) => route.variable.name === variable
    && route.module.name === module && route.index === index);
  assert.ok(found, `route ${variable}->${module}@${index} missing`);
  return found;
}

/** Variable name -> sorted input port indices, keeping duplicate wires apart. */
function inputIndicesByVariable(routes, moduleName) {
  const byVariable = new Map();
  for (const route of routes) {
    if (route.module.name !== moduleName || route.side !== "inputs") {
      continue;
    }
    if (!byVariable.has(route.variable.name)) {
      byVariable.set(route.variable.name, []);
    }
    byVariable.get(route.variable.name).push(route.index);
  }
  for (const indices of byVariable.values()) {
    indices.sort((left, right) => left - right);
  }
  return byVariable;
}

function mulXXDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "mul", "mul", ["x", "x"], ["y"], {});
  return doc;
}

function xbxDoc() {
  const doc = emptyDoc();
  for (const name of ["x", "b", "y"]) {
    addVariable(doc, [], name, { dtype: "float32" });
  }
  addModule(doc, [], "m", "add", ["x", "b", "x"], ["y"], {});
  return doc;
}

function segmentLength(segment) {
  return Math.hypot(segment.p1.x - segment.p0.x, segment.p1.y - segment.p0.y);
}

function assertLeads(route) {
  const { segments, port, variable, fromVariable } = route;
  const first = segments[0];
  const last = segments[segments.length - 1];
  const label = `${variable.name}->${route.module.name}`;
  // New whitelist contract: the arrow end always keeps a full 24px horizontal
  // lead; the variable end and a non-arrow module output only need a natural
  // horizontal tangent, so their short leads leave room for a wider S arc.
  const startLead = fromVariable ? VARIABLE_LEAD : MODULE_OUTPUT_LEAD;
  const endLead = fromVariable ? PORT_APPROACH : VARIABLE_LEAD;
  assert.equal(first.type, "line", `${label} first segment must be horizontal line`);
  assert.equal(last.type, "line", `${label} last segment must be horizontal line`);
  assert.ok(Math.abs(first.p1.y - first.p0.y) < 1e-6, `${label} first lead must be horizontal`);
  assert.ok(Math.abs(last.p1.y - last.p0.y) < 1e-6, `${label} last lead must be horizontal`);
  assert.ok(segmentLength(first) >= startLead - 1e-6, `${label} first lead ${segmentLength(first)} < ${startLead}`);
  assert.ok(segmentLength(last) >= endLead - 1e-6, `${label} last lead ${segmentLength(last)} < ${endLead}`);
  if (fromVariable) {
    assert.ok(segmentLength(last) >= PORT_APPROACH - 1e-6, `${label} arrow lead ${segmentLength(last)} < ${PORT_APPROACH}`);
  }
  const anchor = chipAnchor(variable, port);
  if (fromVariable) {
    assert.ok(near(first.p0, anchor), `${label} must start at the chip edge facing the port`);
    assert.ok(near(last.p1, port), `${label} must end at the port`);
    assert.ok(Math.abs(last.p1.y - port.y) < 1e-6, `${label} port lead must lie on the port`);
    const arrow = arrowForRoute(route);
    assert.ok(arrow, `${label} needs an arrow`);
    for (const point of arrow.points) {
      assert.ok(point.x >= port.x - PORT_APPROACH - 1e-6 && point.x <= port.x + 1e-6, `${label} arrow outside the 24px port lead`);
    }
  } else {
    assert.ok(near(first.p0, port), `${label} must start at the port`);
    assert.ok(near(last.p1, anchor), `${label} must end at the chip edge facing the port`);
    assert.equal(arrowForRoute(route), null, `${label} output edges carry no arrow`);
  }
}

test("ordered duplicate input ports are part of the repaint signature", () => {
  const first = planFor(joinDoc(["x", "scaled", "scaled"]));
  const second = planFor(joinDoc(["x", "x", "scaled"]));
  // The old cache key could not tell these apart: layout and deduplicated edges match.
  assert.deepEqual(first.layout.modules, second.layout.modules);
  assert.deepEqual(first.layout.variables, second.layout.variables);
  assert.deepEqual(first.layout.edges, second.layout.edges);
  const portsFirst = orderedPorts(first.layout, first.nodes);
  const portsSecond = orderedPorts(second.layout, second.nodes);
  assert.deepEqual(portsFirst.find(([name]) => name === "join")[1], ["x", "scaled", "scaled"]);
  assert.deepEqual(portsSecond.find(([name]) => name === "join")[1], ["x", "x", "scaled"]);
  const shapes = { x: "?", scaled: "?", y: "?" };
  const signatureFirst = graphSignature({ path: [], layout: first.layout, shapes, pinned: [], ports: portsFirst });
  const signatureSecond = graphSignature({ path: [], layout: second.layout, shapes, pinned: [], ports: portsSecond });
  assert.notEqual(signatureFirst, signatureSecond, "ordered ports must change the signature");
  // The same drawn state is stable, and selection is never part of the key.
  assert.equal(signatureFirst, graphSignature({ path: [], layout: first.layout, shapes, pinned: [], ports: portsFirst }));
  // Shapes, pinned flags and the scope path also change the key.
  assert.notEqual(signatureFirst, graphSignature({
    path: [], layout: first.layout, shapes: { ...shapes, scaled: "B, N" }, pinned: [], ports: portsFirst,
  }));
  assert.notEqual(signatureFirst, graphSignature({ path: ["block"], layout: first.layout, shapes, pinned: [], ports: portsFirst }));
  assert.notEqual(signatureFirst, graphSignature({ path: [], layout: first.layout, shapes, pinned: ["x"], ports: portsFirst }));
});

test("ordered duplicate ports expand into independent wires and stay stable when one binding changes", () => {
  // ["x","scaled","scaled"]: the single logical scaled edge expands to both
  // declared scaled slots (indices 1 and 2); the x edge binds the first x slot.
  const first = planFor(joinDoc(["x", "scaled", "scaled"]));
  const firstIndices = inputIndicesByVariable(first.routes, "join");
  assert.deepEqual(firstIndices.get("x"), [0]);
  assert.deepEqual(firstIndices.get("scaled"), [1, 2]);
  assert.equal(first.routes.filter((route) => route.module.name === "join" && route.side === "inputs").length, 3);
  assert.equal(routeAt(first.routes, "x", "join", 0).total, 3);
  assert.equal(routeAt(first.routes, "scaled", "join", 1).total, 3);
  assert.equal(routeAt(first.routes, "scaled", "join", 2).total, 3);
  for (const route of first.routes) {
    assertEndpoints(route, first.nodes);
    assertLeads(route);
    assert.deepEqual(routeViolations(route, first.layout, first.textBoxes), [], `${route.variable.name}->${route.module.name}`);
  }

  // Rebinding the second input from scaled to x gives [x, x, scaled]: the two x
  // slots (0 and 1) are two independent wires and scaled keeps slot 2. The
  // unchanged slots (x@0 and scaled@2) keep their port positions; only slot 1
  // changes from a scaled wire to an x wire.
  const second = planFor(joinDoc(["x", "x", "scaled"]));
  const secondIndices = inputIndicesByVariable(second.routes, "join");
  assert.deepEqual(secondIndices.get("x"), [0, 1]);
  assert.deepEqual(secondIndices.get("scaled"), [2]);
  assert.equal(second.routes.filter((route) => route.module.name === "join" && route.side === "inputs").length, 3);
  const join = second.layout.modules.find((module) => module.name === "join");
  const x0 = routeAt(second.routes, "x", "join", 0);
  const x1 = routeAt(second.routes, "x", "join", 1);
  const scaled2 = routeAt(second.routes, "scaled", "join", 2);
  assert.equal(x0.total, 3);
  assert.equal(x1.total, 3);
  assert.equal(scaled2.total, 3);
  assert.equal(x0.port.y, portY(join, 0, 3));
  assert.equal(x1.port.y, portY(join, 1, 3));
  assert.equal(scaled2.port.y, portY(join, 2, 3));
  // First-route bindings are preserved.
  assert.equal(x0.index, 0);
  assert.equal(routeAt(first.routes, "scaled", "join", 1).index, 1);
  // Stability: unchanged slots keep the same port y after the rebind.
  assert.equal(x0.port.y, routeAt(first.routes, "x", "join", 0).port.y);
  assert.equal(scaled2.port.y, routeAt(first.routes, "scaled", "join", 2).port.y);
  // The two x wires end on distinct ports and are keyed apart by index.
  assert.notEqual(x0.port.y, x1.port.y);
  assert.notEqual(x0.segments, x1.segments);
  for (const route of second.routes) {
    assertEndpoints(route, second.nodes);
    assertLeads(route);
    assert.deepEqual(routeViolations(route, second.layout, second.textBoxes), [], `${route.variable.name}->${route.module.name}`);
  }
});

test("x*x draws two independently selectable wires from one chip to both declared ports", () => {
  const { layout, nodes, textBoxes, routes } = planFor(mulXXDoc());
  const mul = layout.modules.find((module) => module.name === "mul");
  const xWires = routes.filter((route) => route.variable.name === "x"
    && route.module.name === "mul" && route.side === "inputs");
  assert.equal(xWires.length, 2);
  assert.deepEqual(xWires.map((route) => route.index).sort((a, b) => a - b), [0, 1]);
  const ys = xWires.map((route) => route.port.y).sort((a, b) => a - b);
  assert.equal(ys[0], portY(mul, 0, 2));
  assert.equal(ys[1], portY(mul, 1, 2));
  assert.notEqual(ys[0], ys[1]);
  for (const route of xWires) {
    assert.equal(route.total, 2);
    assert.equal(route.port.x, mul.x);
    assertEndpoints(route, nodes);
    assertLeads(route);
    assert.deepEqual(routeViolations(route, layout, textBoxes), [], "x->mul");
    assert.ok(arrowForRoute(route), "each x wire carries its own input arrow");
  }
  // Shared obstacle reference for the separate manual-path avoidance group:
  // one object per repaint, the same arrays on every route (never per-route copies).
  assert.ok(routes.length >= 3);
  const ref = routes[0].obstacles;
  assert.ok(ref && Array.isArray(ref.modules) && Array.isArray(ref.variables));
  assert.equal(ref.modules, layout.modules);
  assert.equal(ref.variables, layout.variables);
  for (const route of routes) {
    assert.equal(route.obstacles, ref, "every route shares one obstacles reference");
    assert.equal(route.obstacles.modules, layout.modules);
    assert.equal(route.obstacles.variables, layout.variables);
  }
});

test("x,b,x binds the two x occurrences to slots 0 and 2 with b between them", () => {
  const { layout, nodes, textBoxes, routes } = planFor(xbxDoc());
  const m = layout.modules.find((module) => module.name === "m");
  const indices = inputIndicesByVariable(routes, "m");
  assert.deepEqual(indices.get("x"), [0, 2]);
  assert.deepEqual(indices.get("b"), [1]);
  assert.equal(routes.filter((route) => route.module.name === "m" && route.side === "inputs").length, 3);
  const x0 = routeAt(routes, "x", "m", 0);
  const x2 = routeAt(routes, "x", "m", 2);
  const b1 = routeAt(routes, "b", "m", 1);
  assert.equal(x0.port.y, portY(m, 0, 3));
  assert.equal(b1.port.y, portY(m, 1, 3));
  assert.equal(x2.port.y, portY(m, 2, 3));
  assert.notEqual(x0.port.y, x2.port.y);
  for (const route of [x0, x2, b1]) {
    assertEndpoints(route, nodes);
    assertLeads(route);
    assert.deepEqual(routeViolations(route, layout, textBoxes), [], `${route.variable.name}->m`);
  }
});

test("example routes avoid labels and boxes and land on declared ports", () => {
  const { layout, nodes, textBoxes, routes } = planFor(EXAMPLE);
  assert.equal(routes.length, 6);
  for (const route of routes) {
    assertEndpoints(route, nodes);
    assert.deepEqual(routeViolations(route, layout, textBoxes), [], `${route.variable.name}->${route.module.name}`);
  }
  const scaledToJoin = routes.find((route) => route.variable.name === "scaled" && route.module.name === "join");
  assert.equal(scaledToJoin.index, 1);
  const xToJoin = routes.find((route) => route.variable.name === "x" && route.module.name === "join");
  assert.equal(xToJoin.index, 0);
});

test("every route keeps a horizontal 24px arrow lead and natural variable/output tangents", () => {
  for (const doc of [EXAMPLE, joinDoc(["x", "scaled", "scaled"]), joinDoc(["x", "x", "scaled"]), chainWithHub(), groupedDoc()]) {
    const { routes } = planFor(doc);
    assert.ok(routes.length > 0);
    for (const route of routes) {
      assertLeads(route);
    }
  }
});

test("example routes are straight or gentle S curves without crossings or backtracking", () => {
  const { layout, textBoxes, routes } = planFor(EXAMPLE);
  // [variable, module, fromVariable]: the path is variable -> module for
  // inputs and module -> variable for outputs.
  const straight = [
    ["x", "join", true],
    ["scaled", "join", true],
    ["gain", "scale", true],
    ["y", "join", false],
  ];
  for (const [variable, module, fromVariable] of straight) {
    const route = routes.find((candidate) => candidate.variable.name === variable
      && candidate.module.name === module && candidate.fromVariable === fromVariable);
    assert.ok(route, `${variable}->${module} missing`);
    assert.equal(route.fromVariable, fromVariable);
    assert.equal(route.segments.length, 1, `${variable}->${module} should be one straight line`);
    assert.equal(route.segments[0].type, "line");
    assert.ok(Math.abs(route.segments[0].p0.y - route.segments[0].p1.y) < 1e-6, `${variable}->${module} must be horizontal`);
  }

  for (const [variable, module, fromVariable] of [["x", "scale", true], ["scaled", "scale", false]]) {
    const route = routes.find((candidate) => candidate.variable.name === variable
      && candidate.module.name === module && candidate.fromVariable === fromVariable);
    assert.ok(route, `${variable}->${module} missing`);
    const cubics = route.segments.filter((segment) => segment.type === "cubic");
    assert.ok(cubics.length >= 1 && cubics.length <= 2, `${variable}->${module} should be one gentle S`);
    for (const segment of route.segments) {
      assert.ok(segment.type === "line" || segment.type === "cubic", "only lines and cubics");
    }
    for (const cubic of cubics) {
      assert.ok(Math.abs(cubic.p0.y - cubic.p1.y) < 1e-6, "cubic starts horizontally");
      assert.ok(Math.abs(cubic.p2.y - cubic.p3.y) < 1e-6, "cubic ends horizontally");
    }
    assert.equal(route.segments[0].type, "line");
    assert.equal(route.segments[route.segments.length - 1].type, "line");
    assert.ok(Math.abs(route.segments[0].p1.y - route.segments[0].p0.y) < 1e-6);
    assert.ok(Math.abs(route.segments[route.segments.length - 1].p1.y - route.segments[route.segments.length - 1].p0.y) < 1e-6);
  }

  for (const route of routes) {
    const label = `${route.variable.name}->${route.module.name}`;
    assert.deepEqual(routeViolations(route, layout, textBoxes), [], label);
    const points = sampleRoute(route.segments, 0.5);
    for (let i = 1; i < points.length; i += 1) {
      assert.ok(points[i].x >= points[i - 1].x - 1e-6, `${label} backtracks in x`);
    }
    const anchor = chipAnchor(route.variable, route.port);
    const manhattan = Math.abs(route.port.x - anchor.x) + Math.abs(route.port.y - anchor.y);
    let length = 0;
    for (let i = 1; i < points.length; i += 1) {
      length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    }
    assert.ok(length <= manhattan + 40, `${label} detours: ${length} > ${manhattan + 40}`);
  }

  // No two routes cross outside the 16px neighbourhood of a shared endpoint.
  const cross = (origin, a, b) => (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
  const properCross = (a, b, c, d) => {
    const d1 = cross(a, b, c);
    const d2 = cross(a, b, d);
    const d3 = cross(c, d, a);
    const d4 = cross(c, d, b);
    return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6))
      && ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
  };
  for (let i = 0; i < routes.length; i += 1) {
    for (let j = i + 1; j < routes.length; j += 1) {
      const firstRoute = routes[i];
      const secondRoute = routes[j];
      const firstPoints = sampleRoute(firstRoute.segments, 0.75);
      const secondPoints = sampleRoute(secondRoute.segments, 0.75);
      const firstEnds = [firstPoints[0], firstPoints[firstPoints.length - 1]];
      const secondEnds = [secondPoints[0], secondPoints[secondPoints.length - 1]];
      const shared = [];
      for (const a of firstEnds) {
        for (const b of secondEnds) {
          if (Math.hypot(a.x - b.x, a.y - b.y) < 0.5) {
            shared.push(a);
          }
        }
      }
      for (let a = 0; a + 1 < firstPoints.length; a += 1) {
        for (let b = 0; b + 1 < secondPoints.length; b += 1) {
          if (!properCross(firstPoints[a], firstPoints[a + 1], secondPoints[b], secondPoints[b + 1])) {
            continue;
          }
          const point = function () {
            return {
              x: (firstPoints[a].x + firstPoints[a + 1].x + secondPoints[b].x + secondPoints[b + 1].x) / 4,
              y: (firstPoints[a].y + firstPoints[a + 1].y + secondPoints[b].y + secondPoints[b + 1].y) / 4,
            };
          }();
          const nearShared = shared.some((endpoint) => Math.hypot(point.x - endpoint.x, point.y - endpoint.y) <= 16);
          assert.ok(nearShared, `${firstRoute.variable.name}->${firstRoute.module.name} crosses ${secondRoute.variable.name}->${secondRoute.module.name} at ${point.x.toFixed(1)},${point.y.toFixed(1)}`);
        }
      }
    }
  }
});

test("multi-column long edges take bounded channel routes that avoid marks", () => {
  const { layout, nodes, textBoxes, routes } = planFor(chainWithHub());
  const longEdges = routes.filter((route) => route.variable.name === "x" && ["m3", "m4", "m5"].includes(route.module.name));
  assert.equal(longEdges.length, 3);
  const xToM5 = longEdges.find((route) => route.module.name === "m5");
  const variable = xToM5.variable;
  assert.ok(xToM5.port.x - (variable.x + variable.w) > 900, "fixture must span several columns");
  assert.ok(xToM5.segments.length <= 12, `expected a compact channel route, got ${xToM5.segments.length} segments`);
  // A straight wire to m5 would cut through the intermediate chain; the route must not.
  const anchor = chipAnchor(variable, xToM5.port);
  const straight = [{ type: "line", p0: anchor, p1: xToM5.port }];
  assert.ok(routeViolations({ ...xToM5, segments: straight }, layout, textBoxes).length > 0, "straight fixture must be blocked");
  for (const route of routes) {
    assertEndpoints(route, nodes);
    assertLeads(route);
    assert.deepEqual(routeViolations(route, layout, textBoxes), [], `${route.variable.name}->${route.module.name}`);
  }
});

function samplePolygon(points, step) {
  const samples = [];
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(1, Math.ceil(length / step));
    for (let k = 0; k < steps; k += 1) {
      const t = k / steps;
      samples.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return samples;
}

function finalTangent(segments) {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    const from = segment.type === "cubic" ? segment.p2 : segment.p0;
    const to = segment.type === "cubic" ? segment.p3 : segment.p1;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length > 1e-9) {
      return { x: dx / length, y: dy / length };
    }
  }
  return { x: 1, y: 0 };
}

test("open arrow sits 4px outside the port on the lead", () => {
  assert.equal(PORT_APPROACH, 24);
  assert.equal(PORT_RADIUS, 5);
  assert.equal(ARROW_GAP, 4);
  assert.equal(ARROW_SPAN, 6);
  assert.equal(ARROW_HALF, 3.4);
  const { routes } = planFor(EXAMPLE);
  for (const route of routes) {
    if (!route.fromVariable) {
      assert.equal(arrowForRoute(route), null, "output edges carry no arrow");
      continue;
    }
    const beforeSegments = JSON.stringify(route.segments);
    const beforePort = JSON.stringify(route.port);
    const arrow = arrowForRoute(route);
    assert.ok(arrow);
    assert.deepEqual(Object.keys(arrow).sort(), ["points", "tip"]);
    assert.equal(arrow.points.length, 3);
    assert.equal(arrow.style, undefined);
    assert.equal(arrow.closed, undefined);
    const tangent = finalTangent(route.segments);
    const normal = { x: -tangent.y, y: tangent.x };
    const tip = { x: route.port.x - 9 * tangent.x, y: route.port.y - 9 * tangent.y };
    const wing = { x: route.port.x - 15 * tangent.x, y: route.port.y - 15 * tangent.y };
    const expected = [
      { x: wing.x + 3.4 * normal.x, y: wing.y + 3.4 * normal.y },
      tip,
      { x: wing.x - 3.4 * normal.x, y: wing.y - 3.4 * normal.y },
    ];
    for (let index = 0; index < 3; index += 1) {
      assert.ok(near(arrow.points[index], expected[index], 0.01), `arrow point ${index} off`);
    }
    assert.ok(near(arrow.tip, tip, 0.01));
    const distances = samplePolygon(arrow.points, 0.25)
      .map((point) => Math.hypot(point.x - route.port.x, point.y - route.port.y));
    const nearest = Math.min(...distances);
    const farthest = Math.max(...distances);
    assert.ok(nearest >= PORT_RADIUS + ARROW_GAP - 0.01, `arrow point inside port: ${nearest}`);
    assert.ok(Math.abs(nearest - (PORT_RADIUS + ARROW_GAP)) <= 0.02, `arrow tip distance ${nearest}`);
    assert.ok(farthest <= 20, `arrow too far from port: ${farthest}`);
    assert.equal(JSON.stringify(route.segments), beforeSegments, "arrowForRoute never mutates segments");
    assert.equal(JSON.stringify(route.port), beforePort, "arrowForRoute never mutates the port");
  }
  assert.equal(arrowForRoute(null), null);
});

test("arrow tips follow the final tangent on curves, loops and long routes", () => {
  for (const doc of [EXAMPLE, joinDoc(["x", "scaled", "scaled"]), chainWithHub()]) {
    const { routes } = planFor(doc);
    const inputRoutes = routes.filter((route) => route.fromVariable === true);
    assert.ok(inputRoutes.length > 0);
    for (const route of inputRoutes) {
      const arrow = arrowForRoute(route);
      assert.ok(arrow);
      const tangent = finalTangent(route.segments);
      const expectedTip = {
        x: route.port.x - tangent.x * 9,
        y: route.port.y - tangent.y * 9,
      };
      assert.ok(
        Math.hypot(arrow.tip.x - expectedTip.x, arrow.tip.y - expectedTip.y) <= 0.5,
        `${route.module.name}:${route.variable.name} tip off the tangent`,
      );
      const centroid = arrow.points.reduce(
        (sum, point) => ({ x: sum.x + point.x / arrow.points.length, y: sum.y + point.y / arrow.points.length }),
        { x: 0, y: 0 },
      );
      const axis = { x: arrow.tip.x - centroid.x, y: arrow.tip.y - centroid.y };
      const axisLength = Math.hypot(axis.x, axis.y);
      const dot = (axis.x / axisLength) * tangent.x + (axis.y / axisLength) * tangent.y;
      assert.ok(dot > 0.9, `${route.module.name}:${route.variable.name} arrow axis dot ${dot}`);
      for (const point of arrow.points) {
        const distance = Math.hypot(point.x - route.port.x, point.y - route.port.y);
        assert.ok(distance >= PORT_RADIUS + ARROW_GAP - 1e-6, `arrow point at ${distance} overlaps the port`);
      }
    }
  }
});

test("arrows sit on the horizontal port lead for every input edge", () => {
  for (const doc of [EXAMPLE, joinDoc(["x", "scaled", "scaled"]), chainWithHub(), groupedDoc()]) {
    const { routes } = planFor(doc);
    for (const route of routes.filter((candidate) => candidate.fromVariable === true)) {
      const arrow = arrowForRoute(route);
      assert.ok(arrow);
      const tangent = finalTangent(route.segments);
      assert.ok(Math.abs(tangent.y) < 1e-6, `${route.module.name}:${route.variable.name} arrow must lie on a horizontal port lead`);
      const last = route.segments[route.segments.length - 1];
      assert.ok(Math.abs(last.p1.y - last.p0.y) < 1e-6);
      assert.equal(last.p1.y, route.port.y);
    }
  }
});

test("subgraph boundary edges bind derived ports and carry input arrows", () => {
  const grouped = groupedDoc();
  const layout = layoutScope(grouped, []);
  const nodes = getScope(grouped, []);
  const textBoxes = textBoxesFor(layout);
  const routes = planEdgeRoutes(layout, nodes, textBoxes);
  assert.equal(routes.length, 3);
  const subgraph = layout.modules.find((module) => module.name === "subgraph");
  const inputRoutes = routes.filter((route) => route.fromVariable === true);
  const outputRoutes = routes.filter((route) => route.fromVariable === false);
  assert.equal(inputRoutes.length, 2);
  assert.equal(outputRoutes.length, 1);

  for (const route of inputRoutes) {
    const index = subgraph.inputs.indexOf(route.variable.name);
    assert.ok(index >= 0, `${route.variable.name} is a derived input`);
    assert.equal(route.side, "inputs");
    assert.equal(route.index, index);
    assert.equal(route.total, 2);
    assert.equal(route.port.x, subgraph.x);
    assert.equal(route.port.y, portY(subgraph, index, 2));
    const arrow = arrowForRoute(route);
    assert.ok(arrow);
  }
  const out = outputRoutes[0];
  assert.equal(arrowForRoute(out), null);
  assert.equal(out.variable.name, "y");
  assert.equal(out.side, "outputs");
  assert.equal(out.index, 0);
  assert.equal(out.total, 1);
  assert.equal(out.port.x, subgraph.x + subgraph.w);
  assert.equal(out.port.y, portY(subgraph, 0, 1));

  for (const route of routes) {
    const declared = route.side === "inputs" ? subgraph.inputs : subgraph.outputs;
    assert.equal(route.total, declared.length);
    assert.equal(route.index, declared.indexOf(route.variable.name));
    assert.equal(route.port.x, route.side === "inputs" ? subgraph.x : subgraph.x + subgraph.w);
    assert.equal(route.port.y, portY(subgraph, route.index, declared.length));
    assertLeads(route);
    const points = sampleRoute(route.segments, 1);
    const from = points[0];
    const to = points[points.length - 1];
    const portDistance = (point) => Math.hypot(point.x - route.port.x, point.y - route.port.y);
    const fromIsPort = portDistance(from) <= 0.15;
    const toIsPort = portDistance(to) <= 0.15;
    assert.notEqual(fromIsPort, toIsPort, `${route.variable.name}->${route.module.name} must end on a port`);
    const chipEnd = fromIsPort ? to : from;
    assert.ok(near(chipEnd, chipAnchor(route.variable, route.port)), "other end must meet the chip edge facing the port");
    assert.deepEqual(
      routeViolations(route, layout, textBoxes),
      [],
      `${route.variable.name}->${route.module.name}`,
    );
    // Other derived boundary ports stay clear of every wire too.
    for (const point of sampleRoute(route.segments, 1.5)) {
      for (const kind of ["inputs", "outputs"]) {
        subgraph[kind].forEach((name, index) => {
          if (route.module.name === "subgraph" && route.side === kind && route.index === index) {
            return;
          }
          const px = kind === "inputs" ? subgraph.x : subgraph.x + subgraph.w;
          const py = portY(subgraph, index, subgraph[kind].length);
          const distance = Math.hypot(point.x - px, point.y - py);
          assert.ok(distance >= PORT_RADIUS - 0.01, `wire ${route.variable.name} grazes derived ${kind}:${name}`);
        });
      }
    }
  }
});

test("short S arcs stay wide on the real example and dense layouts", () => {
  const exampleShapes = { x: ["B", "N"], scaled: ["B", "N"], y: ["B", "2 * N"] };
  const cases = [
    ["example", EXAMPLE, exampleShapes, 2],
    ["dense", denseDoc(), DENSE_SHAPES, 2],
  ];
  for (const [label, doc, shapes, minArcs] of cases) {
    const { layout, routes, textBoxes } = planFor(doc, shapes);
    if (label === "example") {
      assert.ok(layout.width <= 940, `example layout ${layout.width} over 940`);
    }
    let arcs = 0;
    for (const route of routes) {
      const name = `${label}:${route.variable.name}->${route.module.name}`;
      assertLeads(route);
      assert.deepEqual(routeViolations(route, layout, textBoxes), [], name);
      const cubics = route.segments.filter((segment) => segment.type === "cubic");
      if (cubics.length > 0) arcs += 1;
      for (const cubic of cubics) {
        const span = cubic.p3.x - cubic.p0.x;
        assert.ok(span >= 36, `${name} S arc only ${span.toFixed(1)}px wide (needs room to breathe)`);
        assert.ok(span >= 0.5 * (cubic.p1.x - cubic.p0.x + cubic.p3.x - cubic.p2.x), `${name} arc narrower than half its room`);
      }
      if (route.fromVariable) {
        const last = route.segments[route.segments.length - 1];
        assert.equal(last.type, "line");
        assert.ok(segmentLength(last) >= PORT_APPROACH - 1e-6, `${name} arrow lead ${segmentLength(last)}`);
        const arrow = arrowForRoute(route);
        for (const point of arrow.points) {
          assert.ok(point.x >= route.port.x - PORT_APPROACH - 1e-6 && point.x <= route.port.x + 1e-6, `${name} arrow outside lead`);
        }
      }
    }
    assert.ok(arcs >= minArcs, `${label} should still bend via S arcs`);
  }

  // The exact short-gap arcs the review called out: they used to be 4–22px wide.
  const dense = planFor(denseDoc(), DENSE_SHAPES);
  for (const [variable, module] of [["t2", "m3"], ["t3", "m4"]]) {
    const route = dense.routes.find((candidate) => candidate.variable.name === variable
      && candidate.module.name === module && candidate.fromVariable === true);
    assert.ok(route, `${variable}->${module} route missing`);
    const cubic = route.segments.find((segment) => segment.type === "cubic");
    assert.ok(cubic, `${variable}->${module} should be an S arc, not a straight/kinked line`);
    const span = cubic.p3.x - cubic.p0.x;
    assert.ok(span >= 39.5, `${variable}->${module} arc ${span.toFixed(1)}px < 40px`);
    assert.ok(route.segments[route.segments.length - 1].type === "line");
    assert.ok(segmentLength(route.segments[route.segments.length - 1]) >= PORT_APPROACH - 1e-6);
  }
  const example = planFor(EXAMPLE, exampleShapes);
  const scaledArc = example.routes.find((candidate) => candidate.variable.name === "scaled"
    && candidate.module.name === "scale" && candidate.fromVariable === false);
  const scaledCubic = scaledArc.segments.find((segment) => segment.type === "cubic");
  assert.ok(scaledCubic, "scale->scaled should be an S arc");
  assert.ok(scaledCubic.p3.x - scaledCubic.p0.x >= 44, `scale->scaled arc ${(scaledCubic.p3.x - scaledCubic.p0.x).toFixed(1)}px < 44px`);
  const xArc = example.routes.find((candidate) => candidate.variable.name === "x" && candidate.module.name === "scale");
  const xCubic = xArc.segments.find((segment) => segment.type === "cubic");
  assert.ok(xCubic.p3.x - xCubic.p0.x >= 39.5, `x->scale arc ${(xCubic.p3.x - xCubic.p0.x).toFixed(1)}px < 40px`);
  for (const route of example.routes) {
    assert.deepEqual(routeViolations(route, example.layout, example.textBoxes), [], `${route.variable.name}->${route.module.name}`);
  }
});

test("five, six and eight-port merge modules keep every circle, lead and route clean", () => {
  const cases = [
    { label: "5-unique", inputs: ["a", "b", "c", "d", "e"], declared: 5, height: 112, routes: 6 },
    { label: "6-unique", inputs: ["a", "b", "c", "d", "e", "f"], declared: 6, height: 132, routes: 7 },
    { label: "8-unique", inputs: ["a", "b", "c", "d", "e", "f", "g", "h"], declared: 8, height: 172, routes: 9 },
    // 6 declared inputs (a,b,c,a,b,c) are six independent wires, plus the
    // single output wire: 7 routes, not 4 deduplicated logical edges.
    { label: "6-dup", inputs: ["a", "b", "c", "a", "b", "c"], declared: 6, height: 132, routes: 7 },
  ];
  for (const item of cases) {
    const { layout, nodes, textBoxes, routes } = planFor(mergeDoc(item.inputs));
    const merge = layout.modules.find((module) => module.name === "merge");
    assert.equal(merge.h, item.height, `${item.label} height`);
    const total = nodes.merge.inputs.length;
    assert.equal(total, item.declared, `${item.label} declared ports`);
    for (let index = 0; index < total; index += 1) {
      const y = portY(merge, index, total);
      assert.ok(Math.abs(y - (merge.y + 16 + index * 20)) < 0.01, `${item.label} port ${index} y`);
      if (index > 0) {
        assert.ok(y - portY(merge, index - 1, total) >= 20 - 1e-6, `${item.label} pitch`);
      }
    }
    assert.equal(routes.length, item.routes, `${item.label} route count`);
    for (const route of routes) {
      const label = `${item.label}:${route.variable.name}->${route.module.name}`;
      assertEndpoints(route, nodes);
      assertLeads(route);
      assert.deepEqual(routeViolations(route, layout, textBoxes), [], label);
      assert.deepEqual(portGraze(route, layout, "merge", total, "inputs", (box) => box.x), [], `${label} grazes a neighbour port`);
      if (route.fromVariable) {
        const arrow = arrowForRoute(route);
        assert.ok(arrow, `${label} arrow missing`);
        assert.ok(Math.abs(arrow.tip.x - (route.port.x - 9)) < 0.01, `${label} tip off the lead`);
        assert.ok(Math.abs(arrow.tip.y - route.port.y) < 0.01, `${label} tip not on port row`);
      }
    }
  }
});

test("subgraph boundary ports grow the box and keep their routes clean", () => {
  for (const [count, expected] of [[6, 132], [8, 172]]) {
    const { layout, routes, textBoxes, nodes } = planFor(subgraphPortsDoc(count));
    const block = layout.modules.find((module) => module.name === "block");
    assert.equal(block.kind, "subgraph");
    assert.equal(block.inputs.length, count);
    assert.equal(block.outputs.length, 1);
    assert.equal(block.h, expected, `${count}-input subgraph height`);
    for (let index = 1; index < count; index += 1) {
      assert.ok(portY(block, index, count) - portY(block, index - 1, count) >= 20 - 1e-6, "subgraph port pitch");
    }
    assert.equal(routes.length, count + 1, `${count}-input subgraph routes`);
    for (const route of routes) {
      const label = `${count}-sub:${route.variable.name}->${route.module.name}`;
      assertLeads(route);
      assert.deepEqual(routeViolations(route, layout, textBoxes), [], label);
      assert.deepEqual(portGraze(route, layout, "block", count, "inputs", (box) => box.x), [], `${label} grazes a boundary port`);
      if (route.fromVariable) {
        const arrow = arrowForRoute(route);
        assert.ok(arrow, `${label} needs an input arrow`);
        assert.ok(Math.abs(arrow.tip.x - (route.port.x - 9)) < 0.01, `${label} arrow tip off lead`);
        assert.ok(route.segments[route.segments.length - 1].type === "line");
        assert.ok(segmentLength(route.segments[route.segments.length - 1]) >= PORT_APPROACH - 1e-6);
      }
    }
    void nodes;
  }
});

test("eight-output modules grow downward and fan out cleanly", () => {
  const doc = split8Doc();
  const { layout, nodes, textBoxes, routes } = planFor(doc);
  const split = layout.modules.find((module) => module.name === "split");
  assert.equal(split.h, 172, "eight output ports need a taller box");
  const outputs = nodes.split.outputs;
  assert.equal(outputs.length, 8);
  for (let index = 0; index < outputs.length; index += 1) {
    assert.ok(Math.abs(portY(split, index, outputs.length) - (split.y + 16 + index * 20)) < 0.01);
  }
  assert.equal(routes.length, 9, "one input + eight output edges");
  for (const route of routes) {
    const label = `split8:${route.variable.name}@${route.module.name}`;
    assertLeads(route);
    assert.deepEqual(routeViolations(route, layout, textBoxes), [], label);
    assert.deepEqual(portGraze(route, layout, "split", outputs.length, "outputs", (box) => box.x + box.w), [], `${label} grazes a neighbour output`);
    if (!route.fromVariable) {
      assert.equal(arrowForRoute(route), null);
    }
  }
});


function duplicatedSubgraphDoc() {
  const doc = emptyDoc();
  for (const name of ["x", "b", "scaled", "y"]) addVariable(doc, [], name, { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "inner", "add", ["x", "b", "x"], ["scaled"], {});
  addModule(doc, [], "join", "concat", ["x", "scaled"], ["y"], { axis: 0 });
  return doc;
}

test("duplicate ports inside and outside a subgraph follow ordered declarations", () => {
  const doc = duplicatedSubgraphDoc();
  const innerLayout = layoutScope(doc, ["block"]);
  const innerNodes = getScope(doc, ["block"]).modules;
  const innerText = textBoxesFor(innerLayout);
  const innerRoutes = planEdgeRoutes(innerLayout, innerNodes, innerText);
  assert.deepEqual(inputIndicesByVariable(innerRoutes, "inner").get("x"), [0, 2]);
  assert.deepEqual(inputIndicesByVariable(innerRoutes, "inner").get("b"), [1]);
  assert.equal(innerRoutes.filter((route) => route.module.name === "inner" && route.side === "inputs").length, 3);
  for (const route of innerRoutes) {
    assertEndpoints(route, innerNodes);
    assertLeads(route);
    assert.deepEqual(routeViolations(route, innerLayout, innerText), [], `${route.variable.name}->inner`);
  }
  const outerLayout = layoutScope(doc, []);
  const outerNodes = getScope(doc, []).modules;
  const outerText = textBoxesFor(outerLayout);
  const outerRoutes = planEdgeRoutes(outerLayout, outerNodes, outerText);
  const block = outerLayout.modules.find((module) => module.name === "block");
  assert.deepEqual(block.inputs, ["x", "b"]);
  assert.deepEqual(inputIndicesByVariable(outerRoutes, "block").get("x"), [0]);
  assert.deepEqual(inputIndicesByVariable(outerRoutes, "block").get("b"), [1]);
  for (const route of outerRoutes) {
    const label = `${route.variable.name}->${route.module.name}`;
    assertLeads(route);
    assert.deepEqual(routeViolations(route, outerLayout, outerText), [], label);
    if (route.module.name !== "block") {
      assertEndpoints(route, outerNodes);
    } else if (route.side === "inputs") {
      assert.equal(route.total, 2);
      assert.equal(route.index, route.variable.name === "x" ? 0 : 1);
      assert.equal(route.port.x, block.x);
      assert.equal(route.port.y, portY(block, route.index, 2));
    }
  }
  const hints = { block: { inputs: [{ variable: "b", label: "B" }, { variable: "x", label: "X" }], outputs: [{ variable: "scaled", label: "S" }] } };
  const hintedLayout = layoutScope(doc, [], {}, hints);
  const hintedNodes = getScope(doc, []).modules;
  const hintedText = textBoxesFor(hintedLayout);
  const hintedRoutes = planEdgeRoutes(hintedLayout, hintedNodes, hintedText);
  const hintedBlock = hintedLayout.modules.find((module) => module.name === "block");
  assert.deepEqual(hintedBlock.inputs, ["b", "x"]);
  assert.deepEqual(inputIndicesByVariable(hintedRoutes, "block").get("b"), [0]);
  assert.deepEqual(inputIndicesByVariable(hintedRoutes, "block").get("x"), [1]);
  for (const route of hintedRoutes) {
    const label = `hinted:${route.variable.name}->${route.module.name}`;
    assertLeads(route);
    assert.deepEqual(routeViolations(route, hintedLayout, hintedText), [], label);
    if (route.module.name !== "block") assertEndpoints(route, hintedNodes);
  }
});

test("changing one duplicate binding keeps the unchanged wires identical", () => {
  const changed = planFor(joinDoc(["x", "scaled", "x"]));
  const original = planFor(joinDoc(["x", "scaled", "scaled"]));
  assert.deepEqual(changed.layout, original.layout);
  assert.deepEqual(changed.layout.edges, original.layout.edges);
  const x0Changed = routeAt(changed.routes, "x", "join", 0);
  const x0Original = routeAt(original.routes, "x", "join", 0);
  const s1Changed = routeAt(changed.routes, "scaled", "join", 1);
  const s1Original = routeAt(original.routes, "scaled", "join", 1);
  assert.deepEqual(x0Changed.segments, x0Original.segments);
  assert.deepEqual(s1Changed.segments, s1Original.segments);
  assert.equal(x0Changed.index, 0);
  assert.equal(s1Changed.index, 1);
  assert.deepEqual(inputIndicesByVariable(changed.routes, "join").get("x"), [0, 2]);
  assert.deepEqual(inputIndicesByVariable(original.routes, "join").get("scaled"), [1, 2]);
  for (const route of changed.routes) {
    assertEndpoints(route, changed.nodes);
    assertLeads(route);
  }
  for (const route of original.routes) {
    assertEndpoints(route, original.nodes);
    assertLeads(route);
  }
});

function manualLayout(modules, variables, edges) {
  return { width: 900, height: 500, modules, variables, edges };
}

test("auto routes detour around a node moved onto the path and a label", () => {
  const variable = { name: "x", x: 80, y: 100, w: 80, h: 30 };
  const target = { name: "m", kind: "module", x: 400, y: 80, w: 135, h: 72 };
  const wall = { name: "wall", kind: "module", x: 250, y: 95, w: 60, h: 40 };
  const edge = { from: { kind: "variable", name: "x" }, to: { kind: "module", name: "m", port: "x" } };
  const nodes = {
    m: { op: "add", inputs: ["x"], outputs: [] },
    wall: { op: "add", inputs: [], outputs: [] },
  };
  const moved = planEdgeRoutes(manualLayout([target, wall], [variable], [edge]), nodes, []);
  assert.equal(moved.length, 1);
  assertEndpoints(moved[0], nodes);
  assertLeads(moved[0]);
  assert.deepEqual(routeViolations(moved[0], manualLayout([target, wall], [variable], [edge]), []), []);
  assert.ok(moved[0].segments.length > 1, "the moved node should force a detour");
  assert.ok(moved[0].segments.length <= 16, `moved-node detour complexity ${moved[0].segments.length}`);
  const cleanLayout = manualLayout([target], [variable], [edge]);
  const label = { x: 240, y: 98, w: 70, h: 34, cls: "node-name", owner: "note" };
  const labeled = planEdgeRoutes(cleanLayout, nodes, [label]);
  assert.equal(labeled.length, 1);
  assertEndpoints(labeled[0], nodes);
  assertLeads(labeled[0]);
  assert.deepEqual(routeViolations(labeled[0], cleanLayout, [label]), []);
  assert.ok(labeled[0].segments.length > 1, "the label should force a detour");
  const baseline = planEdgeRoutes(cleanLayout, nodes, []);
  assert.ok(baseline[0].segments.length <= 3, "an unobstructed short gap stays a gentle S");
});

test("reverse input routes loop to the port-facing lead without crossing marks", () => {
  const variable = { name: "x", x: 560, y: 130, w: 80, h: 30 };
  const target = { name: "m", kind: "module", x: 300, y: 100, w: 135, h: 72 };
  const wall = { name: "wall", kind: "module", x: 440, y: 80, w: 70, h: 90 };
  const edge = { from: { kind: "variable", name: "x" }, to: { kind: "module", name: "m", port: "x" } };
  const nodes = {
    m: { op: "add", inputs: ["x"], outputs: [] },
    wall: { op: "add", inputs: [], outputs: [] },
  };
  const layout = manualLayout([target, wall], [variable], [edge]);
  const routes = planEdgeRoutes(layout, nodes, []);
  assert.equal(routes.length, 1);
  const route = routes[0];
  assertEndpoints(route, nodes);
  assertLeads(route);
  assert.deepEqual(routeViolations(route, layout, []), []);
  assert.ok(route.segments.length > 1, "the reverse wire must loop around the wall");
  assert.ok(route.segments.length <= 16, `reverse detour complexity ${route.segments.length}`);
});

test("staggered overlapping-column obstacles stay clear with bounded local detours", () => {
  const size = 12;
  let state = 453;
  const rnd = () => ((state = Math.imul(state, 1664525) + 1013904223 >>> 0) / 4294967296);
  let maxSegments = 0;
  let count = 0;
  for (let tt = 0; tt < 24; tt += 1) {
    const free = Array.from({ length: size * 4 }, (_, index) => index).sort(() => rnd() - 0.5);
    const n = free.pop();
    const l = free.pop();
    const x = { x: 190 * (n % size), y: 130 * Math.floor(n / size), w: 80, h: 30, name: "x" };
    const m = { x: 190 * (l % size), y: 130 * Math.floor(l / size), w: 135, h: 72, kind: "module", name: "m" };
    const walls = free.slice(0, 29).map((i) => ({
      x: 190 * (i % size) + rnd() * 44 - 22,
      y: 130 * Math.floor(i / size) + rnd() * 42 - 21,
      w: 135, h: 72, name: `w${i}`, kind: "module",
    }));
    const parts = [m, ...walls];
    const nodes = Object.fromEntries(parts.map((part) => [part.name, { op: "mul", inputs: ["x", "k"], outputs: ["y"] }]));
    const layout = {
      variables: [x], modules: parts,
      edges: [{ from: { kind: "variable", name: "x" }, to: { kind: "module", name: "m", port: "x" } }],
    };
    const routes = planEdgeRoutes(layout, nodes, []);
    assert.equal(routes.length, 1, `case ${tt} routes`);
    const route = routes[0];
    assert.ok(route.segments.length > 0, `case ${tt} incomplete`);
    assert.ok(route.segments.length <= 18, `case ${tt} complexity ${route.segments.length}`);
    assertEndpoints(route, nodes);
    assertLeads(route);
    const points = sampleRoute(route.segments, 2);
    for (const part of parts) {
      for (const point of points) {
        const hit = point.x > part.x + 2 && point.x < part.x + part.w - 1
          && point.y > part.y + 1 && point.y < part.y + part.h - 1;
        assert.ok(!hit, `case ${tt} crosses ${part.name} at ${point.x.toFixed(1)},${point.y.toFixed(1)}`);
      }
    }
    const repeated = planEdgeRoutes(layout, nodes, []);
    assert.deepEqual(repeated[0].segments, route.segments, `case ${tt} deterministic`);
    maxSegments = Math.max(maxSegments, route.segments.length);
    count += 1;
  }
  assert.equal(count, 24);
  assert.ok(maxSegments <= 18, `staggered max segments ${maxSegments}`);
});
