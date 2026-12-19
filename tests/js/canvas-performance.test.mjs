/** Real synthetic contracts for one-pass canvas route planning. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planCanvasRoutes, planEdgeRoutes, planQuickEdgeRoutes } from "../../src/vari_ai/app/static/routing.mjs";

function scope(edgeCount, duplicate = false) {
  const modules = []; const variables = []; const edges = []; const nodes = {};
  for (let index = 0; index < edgeCount; index += 1) {
    const name = `m${index}`; const variable = duplicate ? "x" : `v${index}`;
    const inputs = duplicate ? ["x", "x"] : [variable];
    modules.push({ name, kind: "module", op: "id", x: 300, y: index * 80, w: 120, h: 64 });
    variables.push({ name: variable, x: 20, y: index * 80 + 10, w: 96, h: 30 });
    nodes[name] = { op: "id", inputs, outputs: [] };
    edges.push({ from: { kind: "variable", name: variable }, to: { kind: "module", name, port: "x" } });
  }
  return { layout: { width: 600, height: Math.max(220, edgeCount * 80), modules, variables, edges }, nodes };
}

function appSource() {
  return readFileSync(new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url), "utf8")
    .replace(/\r\n/g, "\n");
}
function functionBlock(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} exists`);
  const end = source.indexOf("\n}\n", start);
  assert.notEqual(end, -1, `${name} closes`);
  return source.slice(start, end + 3);
}

test("planCanvasRoutes uses exact routes below 64 and quick routes at 64", () => {
  const small = scope(63);
  const exact = planEdgeRoutes(small.layout, small.nodes, []);
  const plannedSmall = planCanvasRoutes(small.layout, small.nodes, [], [], true);
  assert.equal(plannedSmall.background, false);
  assert.deepEqual(plannedSmall.routes, exact);

  const wide = scope(64);
  const quick = planQuickEdgeRoutes(wide.layout, wide.nodes, []);
  const plannedWide = planCanvasRoutes(wide.layout, wide.nodes, [], [], true);
  assert.equal(plannedWide.background, true);
  assert.deepEqual(plannedWide.routes, quick);
});

test("duplicate x declarations produce 64 visible routes from 32 logical edges", () => {
  const fixture = scope(32, true);
  const planned = planCanvasRoutes(fixture.layout, fixture.nodes, [], [], true);
  assert.equal(planned.background, true);
  assert.equal(planned.routes.length, 64);
});

test("background unavailable never returns quick routes and preserves exact output", () => {
  const fixture = scope(64);
  const planned = planCanvasRoutes(fixture.layout, fixture.nodes, [], [], false);
  assert.equal(planned.background, false);
  assert.deepEqual(planned.routes, planEdgeRoutes(fixture.layout, fixture.nodes, []));
});

test("unmatched edges retain the exact planner fallback", () => {
  const fixture = scope(1);
  fixture.layout.edges.push({
    from: { kind: "variable", name: "v0" },
    to: { kind: "module", name: "m0", port: "missing" },
  });
  const planned = planCanvasRoutes(fixture.layout, fixture.nodes, [], [], false);
  assert.deepEqual(planned.routes, planEdgeRoutes(fixture.layout, fixture.nodes, []));
  assert.equal(planned.routes.length, 2);
});

function countedPlan(edgeCount, planner) {
  const fixture = scope(edgeCount);
  let inputReads = 0; let outputReads = 0;
  for (const [name, node] of Object.entries(fixture.nodes)) {
    fixture.nodes[name] = {
      op: node.op,
      get inputs() { inputReads += 1; return node.inputs; },
      get outputs() { outputReads += 1; return node.outputs; },
    };
  }
  planner(fixture, inputReads, outputReads);
  return { inputReads, outputReads };
}

function runCanvasPlan(edgeCount) {
  return countedPlan(edgeCount, (fixture) => {
    planCanvasRoutes(fixture.layout, fixture.nodes, [], [], true);
  });
}

function runExactPlan(edgeCount) {
  return countedPlan(edgeCount, (fixture) => {
    planEdgeRoutes(fixture.layout, fixture.nodes, []);
  });
}

function runQuickPlan(edgeCount) {
  return countedPlan(edgeCount, (fixture) => {
    planQuickEdgeRoutes(fixture.layout, fixture.nodes, []);
  });
}

test("canvas planning matches one direct enumeration at small and large sizes", () => {
  for (const edgeCount of [8, 63]) {
    assert.deepEqual(runCanvasPlan(edgeCount), runExactPlan(edgeCount));
    const quick = runQuickPlan(edgeCount);
    const exact = runExactPlan(edgeCount);
    const canvas = runCanvasPlan(edgeCount);
    assert.ok(quick.inputReads + exact.inputReads > canvas.inputReads);
    assert.ok(quick.outputReads + exact.outputReads > canvas.outputReads);
  }
  assert.deepEqual(runCanvasPlan(64), runQuickPlan(64));
});

test("drawGraph delegates threshold and route construction to one planner", () => {
  const draw = functionBlock(appSource(), "drawGraph");
  assert.ok(draw.includes("planCanvasRoutes(layout, nodes, textBoxes, previousRoutes, Boolean(routeSettlement))"));
  assert.ok(draw.indexOf("planCanvasRoutes(") < draw.indexOf("routeSettlement.start("));
  assert.ok(!draw.includes("routeCountUpperBound"));
  assert.ok(!draw.includes("planQuickEdgeRoutes"));
});
