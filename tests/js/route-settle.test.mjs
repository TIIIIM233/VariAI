/**
 * route-settle.mjs helpers: quick chip-to-port previews, route reuse, the
 * 64-edge background threshold and deferred settlement of exact worker routes.
 *
 * All fixtures are synthetic and in memory; no example model, real service or
 * browser is touched. Run: node --test tests/js/route-settle.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BACKGROUND_ROUTE_MIN_EDGES,
  createRouteSettlement,
  planEdgeRoutes,
  planQuickEdgeRoutes,
  sampleRoute,
  shouldRouteInBackground,
} from "../../src/vari_ai/app/static/routing.mjs";
import { styledRoute } from "../../src/vari_ai/app/static/edge-path.mjs";

function simpleFixture() {
  return {
    layout: {
      width: 660,
      height: 220,
      modules: [
        { name: "add", kind: "module", op: "add", x: 280, y: 40, w: 120, h: 80 },
      ],
      variables: [
        { name: "a", x: 20, y: 50, w: 96, h: 30 },
        { name: "b", x: 20, y: 120, w: 96, h: 30 },
        { name: "c", x: 520, y: 65, w: 96, h: 30 },
      ],
      edges: [
        { from: { kind: "variable", name: "a" }, to: { kind: "module", name: "add", port: "a" } },
        { from: { kind: "variable", name: "b" }, to: { kind: "module", name: "add", port: "b" } },
        { from: { kind: "module", name: "add", port: "out" }, to: { kind: "variable", name: "c" } },
      ],
    },
    nodes: { add: { op: "add", inputs: ["a", "b"], outputs: ["out"] } },
  };
}

function blockedFixture() {
  return {
    layout: {
      width: 600,
      height: 220,
      modules: [
        { name: "wall", kind: "module", op: "id", x: 150, y: 20, w: 70, h: 110 },
        { name: "add", kind: "module", op: "add", x: 320, y: 40, w: 120, h: 80 },
      ],
      variables: [
        { name: "a", x: 20, y: 50, w: 96, h: 30 },
        { name: "c", x: 520, y: 65, w: 96, h: 30 },
      ],
      edges: [
        { from: { kind: "variable", name: "a" }, to: { kind: "module", name: "add", port: "a" } },
        { from: { kind: "module", name: "add", port: "out" }, to: { kind: "variable", name: "c" } },
      ],
    },
    nodes: {
      wall: { op: "id", inputs: [], outputs: [] },
      add: { op: "add", inputs: ["a"], outputs: ["out"] },
    },
  };
}

/** A 64-edge synthetic scope: 16 rows of one module with four inputs each. */
function wideFixture(edgeCount = 64) {
  const modules = [];
  const variables = [];
  const edges = [];
  const nodes = {};
  let made = 0;
  for (let row = 0; made < edgeCount; row += 1) {
    const name = `m${row}`;
    const inputs = [];
    const y = row * 110;
    const count = Math.min(4, edgeCount - made);
    for (let i = 0; i < count; i += 1) {
      const variable = `${name}_v${i}`;
      inputs.push(variable);
      variables.push({ name: variable, x: 20, y: y + i * 24, w: 90, h: 30 });
      edges.push({ from: { kind: "variable", name: variable }, to: { kind: "module", name, port: variable } });
      made += 1;
    }
    modules.push({ name, kind: "module", op: "add", x: 320, y: y - 10, w: 120, h: Math.max(64, count * 24 + 30) });
    nodes[name] = { op: "add", inputs, outputs: [] };
  }
  return { layout: { width: 700, height: 200 + modules.length * 110, modules, variables, edges }, nodes };
}

function pointAtStart(segments) {
  return segments[0].p0;
}
function pointAtEnd(segments) {
  const last = segments[segments.length - 1];
  return last.type === "cubic" ? last.p3 : last.p1;
}
function samePoint(a, b, eps = 1e-6) {
  return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
}
function fixtureAnchor(variable, port) {
  const right = port.x >= variable.x + variable.w / 2;
  return { x: right ? variable.x + variable.w : variable.x, y: variable.y + variable.h / 2 };
}
function translateSegments(segments, dx, dy) {
  const move = (p) => ({ x: p.x + dx, y: p.y + dy });
  return segments.map((segment) => (segment.type === "cubic"
    ? { type: "cubic", p0: move(segment.p0), p1: move(segment.p1), p2: move(segment.p2), p3: move(segment.p3) }
    : { type: "line", p0: move(segment.p0), p1: move(segment.p1) }));
}

// --- background threshold ------------------------------------------------

test("test_background_threshold_is_64_edges", () => {
  assert.equal(BACKGROUND_ROUTE_MIN_EDGES, 64);
  assert.equal(shouldRouteInBackground(0), false);
  assert.equal(shouldRouteInBackground(63), false);
  assert.equal(shouldRouteInBackground(64), true);
  assert.equal(shouldRouteInBackground(240), true);
  assert.equal(shouldRouteInBackground(Number.NaN), false);
  assert.equal(shouldRouteInBackground(undefined), false);
});

test("test_wide_scope_builds_all_quick_routes_without_exact_routing", () => {
  const { layout, nodes } = wideFixture(64);
  const quick = planQuickEdgeRoutes(layout, nodes, []);
  assert.equal(quick.length, 64);
  assert.equal(shouldRouteInBackground(quick.length), true);
  for (const route of quick) {
    assert.ok(route.module && route.variable && route.port);
    assert.ok(Array.isArray(route.segments) && route.segments.length > 0);
    assert.equal(route.obstacles.modules, layout.modules);
    assert.equal(route.obstacles.variables, layout.variables);
    const anchor = fixtureAnchor(route.variable, route.port);
    const start = route.fromVariable ? anchor : route.port;
    const end = route.fromVariable ? route.port : anchor;
    assert.ok(samePoint(pointAtStart(route.segments), start, 1e-6));
    assert.ok(samePoint(pointAtEnd(route.segments), end, 1e-6));
  }
});

// --- quick specs / cheap paths / reuse ------------------------------------

test("test_quick_routes_mirror_exact_specs_endpoints_and_metadata", () => {
  const { layout, nodes } = simpleFixture();
  const exact = planEdgeRoutes(layout, nodes, []);
  const quick = planQuickEdgeRoutes(layout, nodes, []);
  assert.equal(quick.length, exact.length);
  assert.equal(quick.length, 3);
  for (let i = 0; i < exact.length; i += 1) {
    const a = quick[i];
    const b = exact[i];
    assert.equal(a.fromVariable, b.fromVariable);
    assert.equal(a.side, b.side);
    assert.equal(a.index, b.index);
    assert.equal(a.total, b.total);
    assert.equal(a.module.name, b.module.name);
    assert.equal(a.variable.name, b.variable.name);
    assert.ok(samePoint(a.port, b.port));
    assert.ok(samePoint(pointAtStart(a.segments), pointAtStart(b.segments), 1e-6));
    assert.ok(samePoint(pointAtEnd(a.segments), pointAtEnd(b.segments), 1e-6));
    assert.ok(a.obstacles.modules === layout.modules && a.obstacles.variables === layout.variables);
  }
  // The input route starts on the chip edge facing its port and ends at the port.
  const first = quick[0];
  const anchor = fixtureAnchor(first.variable, first.port);
  assert.ok(samePoint(pointAtStart(first.segments), anchor));
  assert.ok(samePoint(pointAtEnd(first.segments), first.port));
  // The output route runs from the module output port to the chip edge.
  const out = quick[2];
  assert.equal(out.fromVariable, false);
  assert.ok(samePoint(pointAtStart(out.segments), out.port));
  assert.ok(samePoint(pointAtEnd(out.segments), fixtureAnchor(out.variable, out.port)));
});

test("test_quick_path_is_not_obstacle_aware_while_exact_avoids_the_wall", () => {
  const { layout, nodes } = blockedFixture();
  const quick = planQuickEdgeRoutes(layout, nodes, []);
  const exact = planEdgeRoutes(layout, nodes, []);
  const wall = layout.modules[0];
  const insideWall = (point) => point.x > wall.x && point.x < wall.x + wall.w
    && point.y > wall.y && point.y < wall.y + wall.h;
  assert.ok(sampleRoute(quick[0].segments, 2).some(insideWall), "the cheap path crosses the wall");
  assert.ok(!sampleRoute(exact[0].segments, 2).some(insideWall), "the exact path avoids the wall");
  assert.notDeepEqual(quick[0].segments, exact[0].segments);
  // Both still share the exact same endpoints; only the middle path is cheap.
  assert.ok(samePoint(pointAtStart(quick[0].segments), pointAtStart(exact[0].segments)));
  assert.ok(samePoint(pointAtEnd(quick[0].segments), pointAtEnd(exact[0].segments)));
});

test("test_quick_routes_reuse_unchanged_segments_and_translate_both_ends", () => {
  const { layout, nodes } = simpleFixture();
  const exact = planEdgeRoutes(layout, nodes, []);
  const untouched = planQuickEdgeRoutes(layout, nodes, exact);
  for (let i = 0; i < exact.length; i += 1) {
    assert.equal(untouched[i].segments, exact[i].segments, "unchanged exact segments are reused");
  }

  const shifted = structuredClone(layout);
  const dx = 13;
  const dy = 7;
  shifted.modules[0].x += dx;
  shifted.modules[0].y += dy;
  shifted.variables[0].x += dx;
  shifted.variables[0].y += dy;
  const quick = planQuickEdgeRoutes(shifted, nodes, exact);
  assert.deepEqual(quick[0].segments, translateSegments(exact[0].segments, dx, dy),
    "a route whose two endpoints moved together is translated, not recomputed");
  assert.equal(quick[0].module, shifted.modules[0]);
  assert.equal(quick[0].variable, shifted.variables[0]);
  // Only one endpoint moved for these edges: they get fresh chip-to-port paths.
  assert.notDeepEqual(quick[1].segments, exact[1].segments);
  assert.notDeepEqual(quick[2].segments, exact[2].segments);
  const anchorB = fixtureAnchor(quick[1].variable, quick[1].port);
  assert.ok(samePoint(pointAtStart(quick[1].segments), anchorB));
  assert.ok(samePoint(pointAtEnd(quick[1].segments), quick[1].port));
  const anchorC = fixtureAnchor(quick[2].variable, quick[2].port);
  assert.ok(samePoint(pointAtStart(quick[2].segments), quick[2].port));
  assert.ok(samePoint(pointAtEnd(quick[2].segments), anchorC));
  // Inputs are never mutated by the quick/reuse pass.
  assert.ok(samePoint(layout.modules[0], { x: 280, y: 40 }));
  assert.ok(samePoint(layout.variables[0], { x: 20, y: 50 }));
});

test("test_manual_styles_still_apply_to_quick_routes", () => {
  const { layout, nodes } = simpleFixture();
  const quick = planQuickEdgeRoutes(layout, nodes, []);
  const route = quick[0];
  const start = pointAtStart(route.segments);
  const end = pointAtEnd(route.segments);
  assert.equal(styledRoute(route, undefined), route, "auto/missing style keeps the route object");
  const straight = styledRoute(route, { mode: "straight", points: [] });
  assert.equal(straight.segments.length, 1);
  assert.equal(straight.segments[0].type, "line");
  assert.ok(samePoint(straight.segments[0].p0, start));
  assert.ok(samePoint(straight.segments[0].p1, end));
  const curve = styledRoute(route, { mode: "curve", points: [{ x: 200, y: 110 }] });
  assert.ok(curve.segments.some((segment) => segment.type === "cubic"));
  assert.ok(samePoint(pointAtStart(curve.segments), start));
  assert.ok(samePoint(pointAtEnd(curve.segments), end));
  // Obstacles travel with the quick route so elbow avoidance still has real boxes.
  const wall = layout.modules[0];
  const elbow = styledRoute(route, { mode: "elbow", points: [{ x: wall.x + wall.w / 2, y: wall.y - 20 }] });
  assert.ok(Array.isArray(elbow.segments) && elbow.segments.length > 0);
  assert.ok(samePoint(pointAtStart(elbow.segments), start));
  assert.ok(samePoint(pointAtEnd(elbow.segments), end));
});

// --- deferred settlement --------------------------------------------------

function fakeRequest({ accept = true } = {}) {
  const calls = { start: [], cancel: 0 };
  const entries = [];
  return {
    calls,
    entries,
    start(payload, onResult, onError) {
      const entry = { payload, onResult, onError };
      calls.start.push(payload);
      entries.push(entry);
      return accept;
    },
    cancel() { calls.cancel += 1; },
  };
}

function harness(options = {}) {
  const request = options.request || fakeRequest();
  const applied = [];
  const pending = [];
  const order = [];
  const timers = new Map();
  let nextTimer = 1;
  let blocked = false;
  const calls = { planExact: 0 };
  const exactRoutes = options.exactRoutes || [{ exact: true }];
  const settlement = createRouteSettlement({
    request,
    planExact: (layout, nodes, textBoxes) => {
      calls.planExact += 1;
      return exactRoutes;
    },
    isBlocked: () => blocked,
    onApply: (routes, payload) => {
      order.push("apply");
      applied.push({ routes, payload });
      if (options.onApply) options.onApply(routes, payload);
    },
    onPendingChange: (value) => {
      pending.push(value);
      order.push("pending:" + value);
    },
    setTimer: (callback, ms) => {
      const id = nextTimer++;
      timers.set(id, { callback, ms });
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
    retryMs: 25,
  });
  return {
    settlement, request, applied, pending, order, timers, calls,
    setBlocked(value) { blocked = value; },
    runTimers() {
      const pendingTimers = [...timers.entries()];
      timers.clear();
      for (const [, timer] of pendingTimers) timer.callback();
    },
  };
}

test("test_worker_result_applies_once_and_clears_pending_after_dom_update", () => {
  const h = harness();
  const payload = { layout: { marker: 1 }, nodes: {}, textBoxes: [], pathKey: "[]" };
  assert.equal(h.settlement.start(payload), true);
  assert.deepEqual(h.pending, [true]);
  assert.equal(h.settlement.pending(), true);
  assert.equal(h.request.calls.start.length, 1);
  assert.equal(h.applied.length, 0);
  const routes = [{ marker: "worker" }];
  h.request.entries[0].onResult(routes);
  assert.equal(h.applied.length, 1);
  assert.equal(h.applied[0].routes, routes);
  assert.equal(h.applied[0].payload, payload);
  assert.deepEqual(h.pending, [true, false]);
  assert.ok(h.order.indexOf("apply") < h.order.indexOf("pending:false"),
    "pending stays set until the exact DOM update finished");
  assert.equal(h.settlement.pending(), false);
  assert.equal(h.timers.size, 0);
});

test("test_result_during_nudge_or_pointer_gesture_is_deferred_not_dropped", () => {
  const h = harness();
  h.settlement.start({ layout: {}, nodes: {}, textBoxes: [] });
  h.setBlocked(true);
  h.request.entries[0].onResult([{ marker: "deferred" }]);
  assert.equal(h.applied.length, 0, "the preview DOM is never replaced while blocked");
  assert.deepEqual(h.pending, [true]);
  assert.equal(h.timers.size, 1);
  h.runTimers();
  assert.equal(h.applied.length, 0, "a still-active gesture keeps the result waiting");
  assert.equal(h.timers.size, 1, "the retry timer is re-armed, never a busy loop");
  h.setBlocked(false);
  h.runTimers();
  assert.equal(h.applied.length, 1);
  assert.equal(h.applied[0].routes[0].marker, "deferred");
  assert.deepEqual(h.pending, [true, false]);
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.planExact, 0, "a deferred worker result keeps the exact worker plan");
});

test("test_new_start_invalidates_old_callbacks_and_late_errors", () => {
  const h = harness();
  const firstPayload = { layout: { first: true }, nodes: {}, textBoxes: [] };
  const secondPayload = { layout: { second: true }, nodes: {}, textBoxes: [] };
  h.settlement.start(firstPayload);
  const first = h.request.entries[0];
  h.settlement.start(secondPayload);
  const second = h.request.entries[1];
  assert.equal(h.request.calls.start.length, 2);
  first.onResult([{ marker: "stale" }]);
  first.onError(new Error("stale failure"));
  assert.equal(h.applied.length, 0, "old graph results/errors never touch the new DOM");
  assert.equal(h.calls.planExact, 0, "a stale error does not trigger a fallback on the new graph");
  second.onResult([{ marker: "current" }]);
  assert.equal(h.applied.length, 1);
  assert.equal(h.applied[0].routes[0].marker, "current");
  assert.equal(h.applied[0].payload, secondPayload);
  assert.deepEqual(h.pending, [true, false, true, false]);
});

test("test_cancel_drops_result_timer_and_pending_state", () => {
  const h = harness();
  h.settlement.start({ layout: {}, nodes: {}, textBoxes: [] });
  h.setBlocked(true);
  h.request.entries[0].onResult([{ marker: "late" }]);
  assert.equal(h.timers.size, 1);
  h.settlement.cancel();
  assert.equal(h.settlement.pending(), false);
  assert.deepEqual(h.pending, [true, false]);
  assert.equal(h.timers.size, 0);
  h.request.entries[0].onResult([{ marker: "really late" }]);
  h.runTimers();
  assert.equal(h.applied.length, 0);
  const callsBefore = h.request.calls.cancel;
  h.settlement.cancel();
  assert.equal(h.request.calls.cancel, callsBefore + 1, "cancel still reaches the wrapper when idle");
  assert.deepEqual(h.pending, [true, false], "an idle cancel emits no pending change");
});

test("test_worker_error_falls_back_synchronously_only_once", () => {
  const h = harness();
  h.settlement.start({ layout: { one: 1 }, nodes: { two: 2 }, textBoxes: [{ three: 3 }] });
  const entry = h.request.entries[0];
  entry.onError(new Error("worker failed"));
  assert.equal(h.calls.planExact, 1);
  assert.equal(h.applied.length, 1);
  assert.deepEqual(h.applied[0].routes, [{ exact: true }]);
  assert.deepEqual(h.pending, [true, false]);
  assert.equal(h.timers.size, 0);
  entry.onError(new Error("repeat error"));
  assert.equal(h.calls.planExact, 1, "no repeated sync fallback loop");
  assert.equal(h.applied.length, 1);
});

test("test_unavailable_worker_falls_back_sync_once", () => {
  const request = fakeRequest({ accept: false });
  const h = harness({ request });
  const payload = { layout: {}, nodes: {}, textBoxes: [] };
  assert.equal(h.settlement.start(payload), false);
  assert.equal(h.request.calls.start.length, 1);
  assert.equal(h.calls.planExact, 1);
  assert.equal(h.applied.length, 1);
  assert.equal(h.applied[0].payload, payload);
  assert.deepEqual(h.pending, [true, false]);
  assert.equal(h.settlement.pending(), false);
});

test("test_worker_error_while_blocked_defers_the_single_sync_fallback", () => {
  const h = harness();
  h.setBlocked(true);
  h.settlement.start({ layout: {}, nodes: {}, textBoxes: [] });
  const entry = h.request.entries[0];
  entry.onError(new Error("worker failed"));
  assert.equal(h.calls.planExact, 1);
  assert.equal(h.applied.length, 0, "fallback routes wait for the gesture to end too");
  assert.equal(h.timers.size, 1);
  entry.onError(new Error("again"));
  assert.equal(h.calls.planExact, 1);
  h.setBlocked(false);
  h.runTimers();
  assert.equal(h.applied.length, 1);
  assert.deepEqual(h.applied[0].routes, [{ exact: true }]);
  assert.deepEqual(h.pending, [true, false]);
});

test("test_non_array_worker_result_takes_the_single_sync_fallback", () => {
  const h = harness();
  h.settlement.start({ layout: {}, nodes: {}, textBoxes: [] });
  h.request.entries[0].onResult({ bad: true });
  assert.equal(h.calls.planExact, 1);
  assert.equal(h.applied.length, 1);
  assert.deepEqual(h.applied[0].routes, [{ exact: true }]);
  assert.equal(h.settlement.pending(), false);
});

test("test_apply_that_starts_a_new_job_does_not_clear_the_new_pending_flag", () => {
  const payloads = [];
  let h = null;
  let once = true;
  h = harness({
    onApply: () => {
      if (once) {
        once = false;
        payloads.push("restart");
        h.settlement.start({ layout: {}, nodes: {}, textBoxes: [] });
      }
    },
  });
  h.settlement.start({ layout: {}, nodes: {}, textBoxes: [] });
  h.request.entries[0].onResult([{ marker: "first" }]);
  assert.equal(h.applied.length, 1);
  assert.equal(h.settlement.pending(), true, "the replacement job is still pending");
  assert.equal(h.pending[h.pending.length - 1], true);
  assert.equal(h.request.entries.length, 2);
});

// --- app wiring contract --------------------------------------------------

function appSource() {
  return readFileSync(new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url), "utf8")
    .replace(/\r\n/g, "\n");
}
function functionBlock(source, name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, "function " + name + " exists");
  const end = source.indexOf("\n}\n", start);
  assert.notEqual(end, -1, "function " + name + " has a top-level closing brace");
  return source.slice(start, end + 3);
}

test("test_app_wires_background_routing_and_pending_state", () => {
  const app = appSource();
  assert.ok(app.includes('import { createRouteRequest } from "./route-request.mjs";'));
  for (const symbol of ("createRouteSettlement", "planQuickEdgeRoutes", "shouldRouteInBackground")) {
    assert.ok(app.includes(symbol), symbol);
  }
  const draw = functionBlock(app, "drawGraph");
  assert.ok(draw.indexOf("routeSettlement.cancel()") >= 0);
  assert.ok(draw.indexOf("routeSettlement.cancel()") < draw.indexOf("svg.replaceChildren()"),
    "a new draw invalidates the old worker job before replacing the DOM");
  assert.ok(draw.includes("planQuickEdgeRoutes(layout, nodes, previousRoutes)"));
  assert.ok(draw.includes("shouldRouteInBackground(quickRoutes.length)"));
  assert.ok(draw.includes("routeSettlement.start({ layout, nodes, textBoxes, pathKey })"));
  assert.ok(draw.includes("planEdgeRoutes(layout, nodes, textBoxes)"));
  assert.ok(draw.indexOf("routeSettlement.start(") < draw.indexOf("planEdgeRoutes(layout, nodes, textBoxes)"),
    "the large-graph branch returns before the sync exact plan");
  assert.ok(draw.includes("edgeEditor.draw(quickRoutes, anchor)"));
  assert.ok(!draw.includes("edgeEl("), "edge paint stays inside the editor callback");
  assert.ok(!draw.includes(".clear("));

  const blocked = functionBlock(app, "routeApplyBlocked");
  assert.ok(blocked.includes("routePointerDown"));
  assert.ok(blocked.includes("nudgeScheduler"));
  assert.ok(blocked.includes("isActive()"));
  assert.ok(blocked.includes("canvasGestureActive()"));
  assert.ok(blocked.includes("edge-gesturing"));

  const pending = functionBlock(app, "setRoutingPending");
  assert.ok(pending.includes("data-routing-pending"));
  assert.ok(pending.includes("setAttribute"));
  assert.ok(pending.includes("removeAttribute"));

  const apply = functionBlock(app, "applyExactRoutes");
  for (const part of [
    '".edge, .edge-hit, .edge-arrow, .edge-handles"',
    'edgeEditor.draw(routes, svg.firstChild)',
    'frameGraph(payload.layout)',
    'flowLens.render()',
    'graphNav.render()',
    'canvasMenu.render()',
    'lastExactRoutes = routes',
    'lastExactPathKey = payload.pathKey',
  ]) {
    assert.ok(apply.includes(part), part);
  }
  assert.ok(app.includes("routeSettlement = createRouteSettlement({"),
    "the settlement controller is created after its helper declarations");
  assert.ok(app.includes("request: createRouteRequest(),"));
  assert.ok(app.includes("planExact: planEdgeRoutes,"));
  assert.ok(app.includes("isBlocked: routeApplyBlocked,"));
  assert.ok(app.includes("onApply: applyExactRoutes,"));
  assert.ok(app.includes("onPendingChange: setRoutingPending,"));
  assert.ok(app.includes("lastExactRoutes = [];"));
  assert.ok(app.includes("routePointerDown = true;"));
  assert.ok(app.includes("routePointerDown = false;"));
});
