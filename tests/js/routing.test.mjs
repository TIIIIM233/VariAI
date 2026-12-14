import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  emptyDoc, getScope, addVariable, addModule, groupModulesIntoSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import {
  ARROW_GAP,
  ARROW_HALF,
  ARROW_SPAN,
  PORT_APPROACH,
  PORT_RADIUS,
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
    if (module.kind === "subgraph") {
      boxes.push({
        x: module.x + module.w / 2 - 11,
        y: module.y + 15,
        w: 22,
        h: 12,
        cls: "node-eyebrow",
        owner: module.name,
      });
      const width = Math.max(20, module.name.length * 8);
      boxes.push({
        x: module.x + module.w / 2 - width / 2,
        y: module.y + 31,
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
      y: module.y + 14,
      w: nameWidth,
      h: 16,
      cls: "node-name",
      owner: module.name,
    });
    const opWidth = Math.max(16, (module.op || "?").length * 6.3);
    boxes.push({
      x: module.x + module.w / 2 - opWidth / 2,
      y: module.y + 35,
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
  assert.equal(index, declared.indexOf(variable.name), `${module.name}.${side} index for ${variable.name}`);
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

function planFor(doc) {
  const layout = layoutScope(doc, []);
  const nodes = getScope(doc, []).modules;
  const textBoxes = textBoxesFor(layout);
  return { layout, nodes, textBoxes, routes: planEdgeRoutes(layout, nodes, textBoxes) };
}

function routeBy(routes, variable, module) {
  const found = routes.find((route) => route.variable.name === variable && route.module.name === module);
  assert.ok(found, `route ${variable}->${module} missing`);
  return found;
}

function segmentLength(segment) {
  return Math.hypot(segment.p1.x - segment.p0.x, segment.p1.y - segment.p0.y);
}

function assertLeads(route) {
  const { segments, port, variable, fromVariable } = route;
  const first = segments[0];
  const last = segments[segments.length - 1];
  const label = `${variable.name}->${route.module.name}`;
  assert.equal(first.type, "line", `${label} first segment must be horizontal line`);
  assert.equal(last.type, "line", `${label} last segment must be horizontal line`);
  assert.ok(Math.abs(first.p1.y - first.p0.y) < 1e-6, `${label} first lead must be horizontal`);
  assert.ok(Math.abs(last.p1.y - last.p0.y) < 1e-6, `${label} last lead must be horizontal`);
  assert.ok(segmentLength(first) >= PORT_APPROACH - 1e-6, `${label} first lead ${segmentLength(first)} < ${PORT_APPROACH}`);
  assert.ok(segmentLength(last) >= PORT_APPROACH - 1e-6, `${label} last lead ${segmentLength(last)} < ${PORT_APPROACH}`);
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
    assertLeads(route);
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
    assertLeads(route);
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

test("every route keeps horizontal 24px leads at both ends", () => {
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
