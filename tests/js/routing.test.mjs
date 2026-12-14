import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { emptyDoc, getScope, addVariable, addModule } from "../../src/vari_ai/app/static/doc.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import {
  graphSignature,
  orderedPorts,
  planEdgeRoutes,
  portY,
  sampleRoute,
} from "../../src/vari_ai/app/static/routing.mjs";

const EXAMPLE = JSON.parse(
  readFileSync(new URL("../../examples/model.json", import.meta.url), "utf8"),
);
const VARIABLE_RADIUS = 12;

// Synthetic label boxes mirroring the rendered SVG labels closely enough to
// exercise routing without a DOM. Browser acceptance checks the real measured
// text boxes separately.
function textBoxesFor(layout) {
  const boxes = [];
  for (const module of layout.modules) {
    const label = module.kind === "subgraph" ? module.name : `${module.name} · ${module.op || "?"}`;
    const width = Math.max(20, label.length * 8);
    boxes.push({
      x: module.x + module.w / 2 - width / 2,
      y: module.y + module.h / 2 - 8,
      w: width,
      h: 16,
      cls: "node-label",
      owner: module.name,
    });
  }
  for (const variable of layout.variables) {
    const nameWidth = Math.max(8, variable.name.length * 7);
    boxes.push({
      x: variable.x + VARIABLE_RADIUS - nameWidth / 2,
      y: variable.y + 29,
      w: nameWidth,
      h: 14,
      cls: "variable-name",
      owner: variable.name,
    });
    boxes.push({
      x: variable.x + VARIABLE_RADIUS - 12,
      y: variable.y + 49,
      w: 24,
      h: 12,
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

/** Obstacles a sampled route cuts through: labels, unrelated boxes and circles. */
function routeViolations(route, layout, textBoxes) {
  const { variable, module } = route;
  const center = { x: variable.x + VARIABLE_RADIUS, y: variable.y + VARIABLE_RADIUS };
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
      const ox = other.x + VARIABLE_RADIUS;
      const oy = other.y + VARIABLE_RADIUS;
      if (Math.hypot(point.x - ox, point.y - oy) < VARIABLE_RADIUS - 0.01) {
        problems.push(`variable ${other.name}`);
      }
    }
  }
  return [...new Set(problems)];
}

/** Each routed edge starts or ends on the indexed declared port and the variable rim. */
function assertEndpoints(route, nodes) {
  const { variable, module, side, index, total, port, segments } = route;
  const node = nodes[module.name];
  const declared = side === "inputs" ? node.inputs : node.outputs;
  assert.equal(total, declared.length, `${module.name}.${side} total`);
  assert.equal(index, declared.indexOf(variable.name), `${module.name}.${side} index for ${variable.name}`);
  assert.equal(port.x, side === "inputs" ? module.x : module.x + module.w);
  assert.equal(port.y, portY(module, index, declared.length));
  const points = sampleRoute(segments, 2);
  const from = points[0];
  const to = points[points.length - 1];
  const portDistance = (point) => Math.hypot(point.x - port.x, point.y - port.y);
  const center = { x: variable.x + VARIABLE_RADIUS, y: variable.y + VARIABLE_RADIUS };
  const rimError = (point) => Math.abs(Math.hypot(point.x - center.x, point.y - center.y) - VARIABLE_RADIUS);
  const fromIsPort = portDistance(from) <= 0.15;
  const toIsPort = portDistance(to) <= 0.15;
  assert.notEqual(fromIsPort, toIsPort, `${variable.name}->${module.name} must have one port end`);
  assert.ok(rimError(fromIsPort ? to : from) <= 0.15, `${variable.name}->${module.name} must end on the circle rim`);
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

function planFor(doc) {
  const layout = layoutScope(doc, []);
  const nodes = getScope(doc, []).modules;
  const textBoxes = textBoxesFor(layout);
  return { layout, nodes, textBoxes, routes: planEdgeRoutes(layout, nodes, textBoxes) };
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

test("edges bind to the first matching ordered port and move when bindings change", () => {
  const first = planFor(joinDoc(["x", "scaled", "scaled"]));
  const firstJoin = Object.fromEntries(
    first.routes.filter((route) => route.module.name === "join" && route.side === "inputs")
      .map((route) => [route.variable.name, route]),
  );
  assert.equal(firstJoin.x.index, 0);
  assert.equal(firstJoin.x.total, 3);
  assert.equal(firstJoin.scaled.index, 1);
  assert.equal(firstJoin.scaled.total, 3);
  for (const route of first.routes) {
    assertEndpoints(route, first.nodes);
    assert.deepEqual(routeViolations(route, first.layout, first.textBoxes), [], `${route.variable.name}->${route.module.name}`);
  }

  // Rebinding the second input to x gives [x, x, scaled]: the scaled wire must
  // move to port 2, while the single x wire keeps the first matching port.
  const second = planFor(joinDoc(["x", "x", "scaled"]));
  const secondJoin = Object.fromEntries(
    second.routes.filter((route) => route.module.name === "join" && route.side === "inputs")
      .map((route) => [route.variable.name, route]),
  );
  const join = second.layout.modules.find((module) => module.name === "join");
  assert.equal(secondJoin.x.index, 0);
  assert.equal(secondJoin.x.total, 3);
  assert.equal(secondJoin.scaled.index, 2);
  assert.equal(secondJoin.scaled.total, 3);
  assert.equal(secondJoin.scaled.port.y, portY(join, 2, 3));
  assert.notEqual(firstJoin.scaled.port.y, secondJoin.scaled.port.y);
  for (const route of second.routes) {
    assertEndpoints(route, second.nodes);
    assert.deepEqual(routeViolations(route, second.layout, second.textBoxes), [], `${route.variable.name}->${route.module.name}`);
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

test("multi-column long edges take bounded channel routes that avoid marks", () => {
  const { layout, nodes, textBoxes, routes } = planFor(chainWithHub());
  const longEdges = routes.filter((route) => route.variable.name === "x" && ["m3", "m4", "m5"].includes(route.module.name));
  assert.equal(longEdges.length, 3);
  const xToM5 = longEdges.find((route) => route.module.name === "m5");
  assert.ok(xToM5.port.x - (xToM5.variable.x + VARIABLE_RADIUS) > 900, "fixture must span several columns");
  assert.ok(xToM5.segments.length <= 12, `expected a compact channel route, got ${xToM5.segments.length} segments`);
  // A straight wire to m5 would cut through the intermediate chain; the route must not.
  const rim = { x: xToM5.variable.x + 2 * VARIABLE_RADIUS, y: xToM5.variable.y + VARIABLE_RADIUS };
  const straight = [{ type: "line", p0: rim, p1: xToM5.port }];
  assert.ok(routeViolations({ ...xToM5, segments: straight }, layout, textBoxes).length > 0, "straight fixture must be blocked");
  for (const route of routes) {
    assertEndpoints(route, nodes);
    assert.deepEqual(routeViolations(route, layout, textBoxes), [], `${route.variable.name}->${route.module.name}`);
  }
});
