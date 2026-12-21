/**
 * Synthetic regression for the slow "open graph" freeze.
 *
 * No example model, no user data and no DOM: two hand-built layout objects
 * exercise only routing.mjs. The wide scope is about 6k pixels across, has
 * dozens of nodes, obstacles in every column, ordered duplicate input ports
 * and nine long parallel links into one far-right sink. The old planner
 * re-samples planned routes per candidate and compares every sampled segment
 * pair, so this small graph does hundreds of millions of crossing checks.
 *
 * Default run (fast, no wall-clock assertion):
 *   node --test tests/js/routing-performance.test.mjs
 *
 * The default workload guard routes the 4-route, 3000px fixture once while
 * counting Math.hypot calls. The counter is an integer, machine-independent
 * proxy for sampling/crossing work; the old implementation makes 11,958,611
 * calls on that fixture. Pin both the original pre-track snapshot and the
 * single corrected lane (1e-5), plus endpoint/lead/clearance, duplicate-port and negative
 * coordinate checks.
 *
 * Explicit wide benchmark (no hard time limit unless a budget is passed):
 *   VARI_ROUTING_BENCH=1 node --test tests/js/routing-performance.test.mjs
 *   VARI_ROUTING_BENCH=1 VARI_ROUTING_BENCH_BUDGET_MS=1000 node --test tests/js/routing-performance.test.mjs
 * On PowerShell:
 *   $env:VARI_ROUTING_BENCH = "1"; node --test tests/js/routing-performance.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { ROUTING_SOURCE, importRoutingTwin } from "./routing-probe.mjs";
import {
  PORT_APPROACH,
  PORT_RADIUS,
  VARIABLE_LEAD,
  planEdgeRoutes,
  portY,
  sampleRoute,
} from "../../src/vari_ai/app/static/routing.mjs";

// Math.hypot calls on the 4-route 3000px fixture. Old implementation:
// 11,958,611 calls (~0.2s on the baseline machine). A cached/spatially pruned
// clash pass needs a small fraction of that; a regression back to pair-sampling
// every planned route blows through this budget.
const SMALL_WORK_BUDGET = 4_000_000;

const SMALL_INPUTS = ["v0", "v1", "v0", "v2"];
const WIDE_INPUTS = ["v0", "v1", "v0", "v2", "v3", "v4", "v5", "v6", "v7"];
const WALL_ROWS = [20, 170, 320, 470, 620, 770];
const WALL_SIZE = { w: 150, h: 110 };
// Shifting both axes by multiples of CLASH_STEP keeps scan and bucket order
// identical, so the twin must match the positive geometry exactly.
const NEGATIVE_SHIFT = { x: -8000, y: -400 };

// --- synthetic fixtures ----------------------------------------------------

function makeSinkScope({
  inputs, variableCount, sinkX, wallColumns, width, height, offsetX = 0, offsetY = 0,
}) {
  const modules = [];
  const variables = [];
  const edges = [];
  const nodes = {};
  for (let index = 0; index < variableCount; index += 1) {
    variables.push({
      name: `v${index}`, x: offsetX + 20, y: offsetY + 60 + index * 80, w: 96, h: 30,
    });
  }
  const sink = {
    name: "sink",
    kind: "module",
    x: offsetX + sinkX,
    y: offsetY + 30,
    w: 170,
    h: Math.max(64, 32 + (inputs.length - 1) * 20),
  };
  modules.push(sink);
  nodes.sink = { op: "concat", inputs: [...inputs], outputs: ["out"] };
  for (const name of inputs) {
    edges.push({
      from: { kind: "variable", name },
      to: { kind: "module", name: "sink", port: name },
    });
  }
  let wallIndex = 0;
  for (const column of wallColumns) {
    for (const row of WALL_ROWS) {
      const name = `wall${wallIndex}`;
      wallIndex += 1;
      modules.push({
        name, kind: "module", x: offsetX + column, y: offsetY + row, w: WALL_SIZE.w, h: WALL_SIZE.h,
      });
      nodes[name] = { op: "mul", inputs: ["a", "b"], outputs: ["c"] };
    }
  }
  return { layout: { width, height, modules, variables, edges }, nodes, textBoxes: [] };
}

/** Default fixture: 4 long links, 3000px across, 2 obstacle columns, duplicate v0. */
function smallFixture(offsetX = 0, offsetY = 0) {
  return makeSinkScope({
    inputs: SMALL_INPUTS,
    variableCount: 4,
    sinkX: 3000,
    wallColumns: [700, 1900],
    width: 3300,
    height: 920,
    offsetX,
    offsetY,
  });
}

/** Opt-in benchmark fixture: 9 long links, 6000px across, 5 obstacle columns. */
function wideFixture() {
  return makeSinkScope({
    inputs: WIDE_INPUTS,
    variableCount: 8,
    sinkX: 6000,
    wallColumns: [700, 1700, 2700, 3700, 4700],
    width: 6300,
    height: 920,
  });
}

// --- geometry helpers ------------------------------------------------------

function chipAnchor(variable, port) {
  const right = port.x >= variable.x + variable.w / 2;
  return {
    x: right ? variable.x + variable.w : variable.x,
    y: variable.y + variable.h / 2,
  };
}

function near(a, b, tolerance = 1e-6) {
  return Math.hypot(a.x - b.x, a.y - b.y) <= tolerance;
}

function inside(point, box) {
  return point.x > box.x + 0.01 && point.x < box.x + box.w - 0.01
    && point.y > box.y + 0.01 && point.y < box.y + box.h - 0.01;
}

function portsOf(layout, nodes) {
  const ports = [];
  for (const module of layout.modules) {
    const node = nodes[module.name];
    if (!node) continue;
    for (const side of ["inputs", "outputs"]) {
      const declared = node[side] ?? [];
      declared.forEach((_, index) => {
        ports.push({
          module: module.name,
          side,
          index,
          x: side === "inputs" ? module.x : module.x + module.w,
          y: portY(module, index, declared.length),
        });
      });
    }
  }
  return ports;
}

function assertInputEndpoints(route, nodes) {
  const { variable, module, side, index, total, port, segments } = route;
  assert.equal(side, "inputs");
  assert.equal(route.fromVariable, true);
  const declared = nodes[module.name].inputs;
  assert.equal(total, declared.length, "route total must match the ordered declaration");
  assert.equal(declared[index], variable.name, `port ${index} must bind ${variable.name}`);
  assert.equal(port.x, module.x);
  assert.equal(port.y, portY(module, index, declared.length));
  const points = sampleRoute(segments, 1.5);
  assert.ok(points.length >= 2);
  assert.ok(near(points[0], chipAnchor(variable, port)), "route starts at the facing chip anchor");
  assert.ok(near(points[points.length - 1], port), "route ends at the declared port");
  const firstSegment = segments[0];
  const lastSegment = segments[segments.length - 1];
  assert.equal(firstSegment.type, "line");
  assert.equal(lastSegment.type, "line");
  assert.ok(Math.abs(firstSegment.p1.y - firstSegment.p0.y) < 1e-6, "first lead is horizontal");
  assert.ok(Math.abs(lastSegment.p1.y - lastSegment.p0.y) < 1e-6, "last lead is horizontal");
  const firstLead = Math.abs(firstSegment.p1.x - firstSegment.p0.x);
  const lastLead = Math.abs(lastSegment.p1.x - lastSegment.p0.x);
  assert.ok(firstLead >= VARIABLE_LEAD - 1e-6, `variable lead ${firstLead} < ${VARIABLE_LEAD}`);
  assert.ok(lastLead >= PORT_APPROACH - 1e-6, `arrow lead ${lastLead} < ${PORT_APPROACH}`);
}

function routeReport(route, spec, ports) {
  const points = sampleRoute(route.segments, 1.5);
  const label = `${route.variable.name}->${route.module.name}#${route.index}`;
  let minX = Infinity;
  let maxX = -Infinity;
  const defects = [];
  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    for (const module of spec.layout.modules) {
      if (point.x > module.x + 1 && point.x < module.x + module.w - 1
        && point.y > module.y + 1 && point.y < module.y + module.h - 1) {
        defects.push(`${label} enters module ${module.name}`);
      }
    }
    for (const variable of spec.layout.variables) {
      if (point.x > variable.x + 1 && point.x < variable.x + variable.w - 1
        && point.y > variable.y + 1 && point.y < variable.y + variable.h - 1) {
        defects.push(`${label} enters variable ${variable.name}`);
      }
    }
    for (const text of spec.textBoxes) {
      if (inside(point, text)) defects.push(`${label} enters text ${text.cls ?? text.owner ?? "?"}`);
    }
    for (const port of ports) {
      if (port.module === route.module.name && port.side === route.side && port.index === route.index) continue;
      if (Math.hypot(point.x - port.x, point.y - port.y) < PORT_RADIUS - 0.01) {
        defects.push(`${label} grazes ${port.module}.${port.side}[${port.index}]`);
      }
    }
  }
  return { defects: [...new Set(defects)], span: maxX - minX };
}

function assertCleanRoutes(routes, spec, minSpan) {
  const ports = portsOf(spec.layout, spec.nodes);
  for (const route of routes) {
    assertInputEndpoints(route, spec.nodes);
    const report = routeReport(route, spec, ports);
    assert.deepEqual(report.defects, [], `${route.variable.name}->${route.module.name}#${route.index} must stay clear`);
    assert.ok(report.span >= minSpan, `route span ${report.span} < ${minSpan}`);
    assert.ok(route.segments.length > 0 && route.segments.length <= 16,
      `route complexity ${route.segments.length} out of bounds`);
  }
  return ports;
}

// --- old path snapshot (rounded to 1e-5) -----------------------------------

function round5(value) {
  return Math.round(value * 1e5) / 1e5;
}

/** Compact path form: [kind, x0, y0, x1, y1, (x2, y2, x3, y3 for cubic)]. */
function pathSnapshot(routes, shiftX = 0, shiftY = 0) {
  const sx = (value) => round5(value + shiftX);
  const sy = (value) => round5(value + shiftY);
  return routes.map((route) => ({
    variable: route.variable.name,
    index: route.index,
    segments: route.segments.map((segment) => segment.type === "line"
      ? ["line", sx(segment.p0.x), sy(segment.p0.y), sx(segment.p1.x), sy(segment.p1.y)]
      : ["cubic", sx(segment.p0.x), sy(segment.p0.y), sx(segment.p1.x), sy(segment.p1.y),
        sx(segment.p2.x), sy(segment.p2.y), sx(segment.p3.x), sy(segment.p3.y)]),
  }));
}

const BEFORE_TRACKS = [
  {
    variable: "v0",
    index: 0,
    segments: [
      ["line", 116, 75, 140, 75],
      ["cubic", 140, 75, 146.66667, 75, 150, 71.66667, 150, 65],
      ["line", 150, 65, 150, 16],
      ["cubic", 150, 16, 150, 9.33333, 153.33333, 6, 160, 6],
      ["line", 160, 6, 2956, 6],
      ["cubic", 2956, 6, 2962.66667, 6, 2966, 9.33333, 2966, 16],
      ["line", 2966, 16, 2966, 36],
      ["cubic", 2966, 36, 2966, 42.66667, 2969.33333, 46, 2976, 46],
      ["line", 2976, 46, 3000, 46],
    ],
  },
  {
    variable: "v1",
    index: 1,
    segments: [
      ["line", 116, 155, 2050.5, 155],
      ["cubic", 2050.5, 155, 2057.16667, 155, 2060.5, 151.66667, 2060.5, 145],
      ["line", 2060.5, 145, 2060.5, 76],
      ["cubic", 2060.5, 76, 2060.5, 69.33333, 2063.83333, 66, 2070.5, 66],
      ["line", 2070.5, 66, 3000, 66],
    ],
  },
  {
    variable: "v0",
    index: 2,
    segments: [
      ["line", 116, 75, 691, 75],
      ["cubic", 691, 75, 692.33333, 75, 693, 74.33333, 693, 73],
      ["line", 693, 73, 693, 19],
      ["cubic", 693, 19, 693, 17.66667, 693.66667, 17, 695, 17],
      ["line", 695, 17, 2057, 17],
      ["cubic", 2057, 17, 2058.33333, 17, 2059, 17.66667, 2059, 19],
      ["line", 2059, 19, 2059, 84],
      ["cubic", 2059, 84, 2059, 85.33333, 2059.66667, 86, 2061, 86],
      ["line", 2061, 86, 3000, 86],
    ],
  },
  {
    variable: "v2",
    index: 3,
    segments: [
      ["line", 116, 235, 140, 235],
      ["cubic", 140, 235, 146.66667, 235, 150, 238.33333, 150, 245],
      ["line", 150, 245, 150, 901],
      ["cubic", 150, 901, 150, 907.66667, 153.33333, 911, 160, 911],
      ["line", 160, 911, 2956, 911],
      ["cubic", 2956, 911, 2962.66667, 911, 2966, 907.66667, 2966, 901],
      ["line", 2966, 901, 2966, 116],
      ["cubic", 2966, 116, 2966, 109.33333, 2969.33333, 106, 2976, 106],
      ["line", 2976, 106, 3000, 106],
    ],
  },
];

// The old x=2060.5 run passed x=2059 at just 1.5 px. Keep the original
// snapshot for the pre-track pass and pin the only intentional diversion.
const { planEdgeRoutes: beforeTracks } = await importRoutingTwin(
  ROUTING_SOURCE.replace("separateRouteLanes(routes, obstacles);", ""),
);
const SMALL_PATH_SNAPSHOT = structuredClone(BEFORE_TRACKS);
SMALL_PATH_SNAPSHOT[1].segments = [
  ["line", 116, 155, 2064.5, 155],
  ["cubic", 2064.5, 155, 2065.83333, 155, 2066.5, 154.33333, 2066.5, 153],
  ["line", 2066.5, 153, 2066.5, 68],
  ["cubic", 2066.5, 68, 2066.5, 66.66667, 2067.16667, 66, 2068.5, 66],
  ["line", 2068.5, 66, 3000, 66],
];

// --- default tests ---------------------------------------------------------

function countHypot(run) {
  const original = Math.hypot;
  let calls = 0;
  Math.hypot = function countedHypot(...values) {
    calls += 1;
    return original.apply(Math, values);
  };
  try {
    return { value: run(), calls };
  } finally {
    Math.hypot = original;
  }
}

test("4-route 3000px fixture binds duplicate ports to coincident anchors and clean paths", () => {
  const spec = smallFixture();
  const routes = planEdgeRoutes(spec.layout, spec.nodes, spec.textBoxes);
  assert.equal(routes.length, 4);
  assert.deepEqual(routes.map((route) => route.variable.name), SMALL_INPUTS);
  assert.deepEqual(routes.map((route) => route.index), [0, 1, 2, 3]);
  assert.ok(routes.every((route) => route.total === 4 && route.side === "inputs" && route.fromVariable === true));
  assertCleanRoutes(routes, spec, 2500);
  const sink = spec.layout.modules.find((module) => module.name === "sink");
  const [first, second] = [routes[0], routes[2]];
  assert.equal(first.variable.name, "v0");
  assert.equal(second.variable.name, "v0");
  assert.equal(first.port.y, portY(sink, 0, 4));
  assert.equal(second.port.y, portY(sink, 2, 4));
  assert.ok(Math.abs(second.port.y - first.port.y) > 10, "the two v0 occurrences end on distinct ports");
  assert.deepEqual(first.segments[0].p0, second.segments[0].p0, "duplicate bindings share one chip anchor");
  assert.notDeepEqual(first.segments[first.segments.length - 1].p1, second.segments[second.segments.length - 1].p1);
  assert.notDeepEqual(first.segments, second.segments);
});

test("4-route 3000px fixture preserves the original before tracks and separates the 1.5px pair", () => {
  const spec = smallFixture();
  const routes = planEdgeRoutes(spec.layout, spec.nodes, spec.textBoxes);
  assert.deepEqual(pathSnapshot(beforeTracks(spec.layout, spec.nodes, spec.textBoxes)), BEFORE_TRACKS);
  assert.ok(routes.every(route => !route.netIssue));
  assert.deepEqual(pathSnapshot(routes), SMALL_PATH_SNAPSHOT);
});

test("negative-coordinate twin stays clean and translates to the same geometry", () => {
  const spec = smallFixture(NEGATIVE_SHIFT.x, NEGATIVE_SHIFT.y);
  const routes = planEdgeRoutes(spec.layout, spec.nodes, spec.textBoxes);
  assert.equal(routes.length, 4);
  assertCleanRoutes(routes, spec, 2500);
  const points = sampleRoute(routes[0].segments, 1.5);
  assert.ok(points.every((point) => point.x < 0), "the twin really lives in negative x");
  assert.ok(points.some((point) => point.y < 0), "the twin really lives in negative y");
  assert.deepEqual(pathSnapshot(routes, -NEGATIVE_SHIFT.x, -NEGATIVE_SHIFT.y), SMALL_PATH_SNAPSHOT);
  const repeated = planEdgeRoutes(spec.layout, spec.nodes, spec.textBoxes);
  assert.deepEqual(repeated.map((route) => route.segments), routes.map((route) => route.segments),
    "routing must be deterministic");
});

test("4-route 3000px routing stays within the deterministic work budget", (t) => {
  const spec = smallFixture();
  const run = countHypot(() => planEdgeRoutes(spec.layout, spec.nodes, spec.textBoxes));
  assert.equal(run.value.length, 4);
  assert.deepEqual(pathSnapshot(run.value), SMALL_PATH_SNAPSHOT);
  t.diagnostic(`Math.hypot calls=${run.calls}, budget=${SMALL_WORK_BUDGET} (old slow implementation: 11958611)`);
  assert.ok(run.calls <= SMALL_WORK_BUDGET,
    `routing work regressed: Math.hypot called ${run.calls} times (budget ${SMALL_WORK_BUDGET}; old slow implementation ~11958611)`);
});

// --- explicit wide benchmark ------------------------------------------------

const BENCH = process.env.VARI_ROUTING_BENCH === "1";

test("benchmark: 9-route 6000px wide first screen (opt in with VARI_ROUTING_BENCH=1)", { skip: !BENCH }, (t) => {
  const spec = wideFixture();
  const nodeCount = spec.layout.modules.length + spec.layout.variables.length;
  assert.equal(nodeCount, 39);
  const started = performance.now();
  const routes = planEdgeRoutes(spec.layout, spec.nodes, spec.textBoxes);
  const elapsedMs = performance.now() - started;
  assert.equal(routes.length, WIDE_INPUTS.length);
  assertCleanRoutes(routes, spec, 5000);
  const edgeSpan = routes[0].port.x - routes[0].segments[0].p0.x;
  const summary = `bench wide-first-screen routes=${routes.length} nodes=${nodeCount} edgeSpan=${edgeSpan} totalMs=${elapsedMs.toFixed(1)}`;
  t.diagnostic(summary);
  console.log(summary);
  const budgetText = process.env.VARI_ROUTING_BENCH_BUDGET_MS;
  if (budgetText !== undefined && budgetText !== "") {
    const budgetMs = Number(budgetText);
    assert.ok(Number.isFinite(budgetMs) && budgetMs > 0, "VARI_ROUTING_BENCH_BUDGET_MS must be a positive number");
    assert.ok(elapsedMs <= budgetMs, `${summary}; budgetMs=${budgetMs}`);
  }
});
