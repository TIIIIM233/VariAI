/**
 * Synthetic dense flow-scene regression for the multi-branch ego/other attention graph.
 * Real layoutScope -> planEdgeRoutes only; no real model, examples/model.json or executable.
 * Targeted run from the worktree root:
 *   node --test tests/js/routing-flow-scene.test.mjs
 *
 * Geometry unit cases use hand-built segments and are independent of the router. Scene cases
 * compare the current router against the evidenced old-version baseline exported from the
 * benchmark (revision 5d541ee, read-only static copy, same per-pair metric). Fixed manual port
 * order can force point crossings, so fixed geometry is judged by overlap/detour/length gains,
 * safety invariants and a joint point+overlap conflict budget, never by a zero-crossing cap.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildFlowScene, geometryMetrics, FIXED_ANCHOR_COLUMNS, BASELINE_AUTO, BASELINE_FIXED } from "../bench/flow-scene.mjs";

const EPS = 1e-6;
const scene = buildFlowScene();
const { auto, fixed } = scene;

function lineRoute(name, x1, y1, x2, y2, variableName) {
  return {
    module: { name: "mod_" + name }, variable: { name: variableName || ("var_" + name) },
    side: "inputs", index: 0, fromVariable: true,
    segments: [{ type: "line", p0: { x: x1, y: y1 }, p1: { x: x2, y: y2 } }],
  };
}
function geometryOf(routes) { return geometryMetrics(routes, { modules: [], variables: [] }); }

test("geometry detects a 100px independent collinear overlap as one continuous run", () => {
  const m = geometryOf([lineRoute("a", 0, 100, 200, 100), lineRoute("b", 50, 100, 150, 100)]);
  assert.equal(m.crossings, 0);
  assert.ok(m.independentOverlapPx >= 100 - EPS && m.independentOverlapPx <= 100 + EPS, "overlap " + m.independentOverlapPx);
  assert.ok(m.longOverlapRuns >= 1);
  assert.equal(m.exemptPortLeadPx, 0);
});

test("three coincident 100px lines count as three pairs and 300 overlap px", () => {
  const m = geometryOf([
    lineRoute("a", 0, 100, 100, 100), lineRoute("b", 0, 100, 100, 100), lineRoute("c", 0, 100, 100, 100),
  ]);
  assert.equal(m.crossings, 0, "coincident lines overlap rather than cross");
  assert.ok(Math.abs(m.independentOverlapPx - 300) <= EPS, "expected 300 pair-px, got " + m.independentOverlapPx);
  assert.equal(m.longOverlapPairs, 3, "three unordered route pairs");
  assert.equal(m.longOverlapRuns, 3);
});

test("equal short overlaps: shared port lead exempt, non-shared run counted per pair", () => {
  // Same length 8 on purpose. The shared-variable reversed stub is a genuine port lead; the
  // interior unrelated run has no shared endpoint and must not inherit an exemption by length.
  const sharedA = lineRoute("s1", 108, 300, 100, 300, "sharedvar");
  const sharedB = lineRoute("s2", 100, 300, 108, 300, "sharedvar");
  const insideC = lineRoute("c", 0, 200, 100, 200);
  const insideD = lineRoute("d", 46, 200, 54, 200);
  const m = geometryOf([sharedA, sharedB, insideC, insideD]);
  assert.ok(Math.abs(m.exemptPortLeadPx - 8) <= EPS, "shared lead exempt " + m.exemptPortLeadPx);
  assert.ok(m.independentOverlapPx >= 8 - EPS && m.independentOverlapPx <= 8 + EPS, "non-shared short run counted " + m.independentOverlapPx);
});

test("geometry counts an orthogonal interior crossing once", () => {
  const m = geometryOf([lineRoute("h", 0, 100, 200, 100), lineRoute("v", 100, 0, 100, 200)]);
  assert.equal(m.crossings, 1);
  assert.equal(m.independentOverlapPx, 0);
  assert.equal(m.longOverlapRuns, 0);
});

test("geometry does not treat a shared endpoint as a crossing or overlap", () => {
  const m = geometryOf([lineRoute("in", 0, 100, 100, 100), lineRoute("out", 100, 100, 100, 200)]);
  assert.equal(m.crossings, 0);
  assert.equal(m.independentOverlapPx, 0);
  assert.equal(m.longOverlapRuns, 0);
});

test("dense flow scene covers every edge with valid endpoints and arrow direction", () => {
  assert.equal(auto.routeCount, auto.edgeCount);
  assert.ok(auto.endpointErrorPx < 1e-6, "endpoint error " + auto.endpointErrorPx);
  assert.equal(auto.badArrows, 0);
  assert.equal(auto.outputRoutesWithArrow, 0);
  assert.equal(auto.inputRoutesWithArrow, BASELINE_AUTO.inputRoutesWithArrow);
  assert.equal(auto.outputRoutesWithoutArrow, BASELINE_AUTO.outputRoutesWithoutArrow);
});

test("dense auto layout avoids unrelated node traversal", () => {
  assert.equal(auto.nodeHitSegments, 0, "segments " + auto.nodeHitSegments);
  assert.equal(auto.nodeHitPairs, 0, JSON.stringify(auto.hitExamples));
});

test("auto reduces real collinear overlap and total length versus baseline", () => {
  assert.ok(auto.independentOverlapPx < BASELINE_AUTO.independentOverlapPx, "overlap " + auto.independentOverlapPx + " vs " + BASELINE_AUTO.independentOverlapPx);
  assert.ok(auto.totalLengthPx < BASELINE_AUTO.totalLengthPx, "length " + auto.totalLengthPx + " vs " + BASELINE_AUTO.totalLengthPx);
  assert.ok(auto.maxDetourExcessPx < BASELINE_AUTO.maxDetourExcessPx, "detour excess " + auto.maxDetourExcessPx);
  assert.ok(auto.crossings - BASELINE_AUTO.crossings <= BASELINE_AUTO.longOverlapPairs, "crossing rise beyond overlap-pair budget");
  assert.equal(auto.nodeHitPairs, 0);
});

test("fixed manual geometry preserves positions, ports, arrows and avoids nodes", () => {
  assert.equal(fixed.routeCount, fixed.edgeCount);
  assert.ok(fixed.endpointErrorPx < 1e-6, "fixed endpoint error " + fixed.endpointErrorPx);
  assert.equal(fixed.badArrows, 0);
  assert.equal(fixed.outputRoutesWithArrow, 0);
  assert.equal(fixed.nodeHitPairs, 0, JSON.stringify(fixed.hitExamples));
  assert.deepEqual(scene.fixedAnchors, FIXED_ANCHOR_COLUMNS);
  assert.ok(Array.isArray(scene.fixedActualX) && scene.fixedActualX.length >= 9);
  for (let i = 1; i < scene.fixedActualX.length; i += 1) assert.ok(scene.fixedActualX[i] > scene.fixedActualX[i - 1]);
  assert.equal(fixed.routeCount, auto.routeCount);
});

test("fixed columns cut overlap and detour with joint crossing conflict budget", () => {
  // Lead acceptance: fixed independent overlap down at least 25 percent, significant detour
  // excess and total length reduction. Point crossings may rise as separated overlaps become
  // real crossings; the rise is capped by the original long-overlap pair budget (two overlap ends
  // per removed pair enter/exit), and overlap pairs themselves must not increase.
  assert.ok(fixed.independentOverlapPx <= 0.75 * BASELINE_FIXED.independentOverlapPx, "overlap " + fixed.independentOverlapPx + " vs baseline " + BASELINE_FIXED.independentOverlapPx);
  assert.ok(fixed.maxDetourExcessPx <= 0.75 * BASELINE_FIXED.maxDetourExcessPx, "detour excess " + fixed.maxDetourExcessPx + " vs " + BASELINE_FIXED.maxDetourExcessPx);
  assert.ok(fixed.totalLengthPx < BASELINE_FIXED.totalLengthPx, "length " + fixed.totalLengthPx + " vs " + BASELINE_FIXED.totalLengthPx);
  assert.ok(fixed.longOverlapPairs <= BASELINE_FIXED.longOverlapPairs, "overlap pairs " + fixed.longOverlapPairs + " vs " + BASELINE_FIXED.longOverlapPairs);
  assert.ok(fixed.crossings - BASELINE_FIXED.crossings <= BASELINE_FIXED.longOverlapPairs, "crossing rise " + (fixed.crossings - BASELINE_FIXED.crossings) + " exceeds original overlap-pair budget " + BASELINE_FIXED.longOverlapPairs);
  assert.equal(fixed.nodeHitPairs, 0);
  assert.equal(fixed.badArrows, 0);
});
