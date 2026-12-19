import test from "node:test";
import assert from "node:assert/strict";
import { planEdgeRoutes, sampleRoute } from "../../src/vari_ai/app/static/routing.mjs";

const layout = {
  width: 420,
  height: 260,
  modules: [
    { name: "sink", kind: "module", x: 120, y: 120, w: 80, h: 60 },
    { name: "wall", kind: "module", x: 40, y: 97, w: 55, h: 65 },
  ],
  variables: [{ name: "source", x: 231, y: 121, w: 40, h: 32 }],
  edges: [{ from: { kind: "variable", name: "source" }, to: { kind: "module", name: "sink", port: "source" } }],
};
const nodes = {
  sink: { inputs: ["source"], outputs: [] },
  wall: { inputs: [], outputs: [] },
};

function inside(point, box) {
  return point.x > box.x + 0.01 && point.x < box.x + box.w - 0.01
    && point.y > box.y + 0.01 && point.y < box.y + box.h - 0.01;
}

function assertClearOf(route, boxes) {
  const points = sampleRoute(route.segments, 0.5);
  for (const point of points) {
    for (const box of boxes) {
      assert.ok(!inside(point, box), `route enters ${box.name}`);
    }
  }
}

test("reverse input keeps the 24px port lead and routes around a close wall", () => {
  const route = planEdgeRoutes(layout, nodes, [])[0];
  assert.ok(route);
  assertClearOf(route, [layout.modules[0], layout.modules[1], layout.variables[0]]);
  const last = route.segments[route.segments.length - 1];
  assert.equal(last.p1.x, 120);
  assert.ok(last.p0.x <= 96, "input arrow lead remains 24px");
  assert.equal(last.p0.y, 150);
  assert.equal(last.p1.y, 150);
});

test("output endpoint uses its 10px lead when the wall starts at the corner allowance", () => {
  const outputLayout = {
    width: 360,
    height: 260,
    modules: [
      { name: "source", kind: "module", x: 120, y: 120, w: 80, h: 60 },
      { name: "wall", kind: "module", x: 210, y: 97, w: 10, h: 65 },
    ],
    variables: [{ name: "target", x: 231, y: 121, w: 40, h: 32 }],
    edges: [{ from: { kind: "module", name: "source", port: "out" }, to: { kind: "variable", name: "target" } }],
  };
  const outputNodes = { source: { inputs: [], outputs: ["out"] }, wall: { inputs: [], outputs: [] } };
  const route = planEdgeRoutes(outputLayout, outputNodes, [])[0];
  assert.ok(route);
  assertClearOf(route, [outputLayout.modules[0], outputLayout.modules[1], outputLayout.variables[0]]);
  const outputLast = route.segments[route.segments.length - 1];
  assert.ok(outputLast.p1.x - outputLast.p0.x >= 8, "variable endpoint keeps its minimum lead");
});

test("variable endpoint keeps its 8px lead when the source-side wall is close", () => {
  const variableLayout = {
    width: 360,
    height: 260,
    modules: [
      { name: "sink", kind: "module", x: 120, y: 120, w: 80, h: 60 },
      { name: "wall", kind: "module", x: 212, y: 97, w: 10, h: 65 },
    ],
    variables: [{ name: "source", x: 231, y: 121, w: 40, h: 32 }],
    edges: [{ from: { kind: "variable", name: "source" }, to: { kind: "module", name: "sink", port: "source" } }],
  };
  const variableNodes = { sink: { inputs: ["source"], outputs: [] }, wall: { inputs: [], outputs: [] } };
  const route = planEdgeRoutes(variableLayout, variableNodes, [])[0];
  assert.ok(route);
  assertClearOf(route, [variableLayout.modules[0], variableLayout.modules[1], variableLayout.variables[0]]);
  const variableFirst = route.segments[0];
  assert.ok(Math.abs(variableFirst.p1.x - variableFirst.p0.x) >= 8, "variable endpoint keeps its minimum lead");
});
