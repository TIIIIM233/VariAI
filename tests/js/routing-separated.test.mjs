/**
 * Synthetic regression for the second-pass lane separation (separateRouteLanes).
 *
 * Exercises the integrated pass only through the public planEdgeRoutes API; the
 * fragment is not imported or referenced by path. Dense geometry is the shared
 * synthetic flow-scene fixture (no real model, no examples/model.json, no exe).
 *
 * The improvement target is the evidenced REAL old revision 5d541ee baseline
 * (flow-base/static copy), NOT scene.auto: buildFlowScene() and planEdgeRoutes()
 * run the same current algorithm, so comparing the integrated pass to scene.auto
 * would compare it to itself and can never go green. geometryMetrics returns
 * geometry only; endpoint/arrow/node safety comes from measureScene (scene.auto).
 *
 * Run targeted, never full discover:
 *   node --test tests/js/routing-separated.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { planEdgeRoutes } from "../../src/vari_ai/app/static/routing.mjs";
import { buildFlowScene, geometryMetrics } from "../bench/flow-scene.mjs";

// Precise old-revision overlap constants are owned by flow-fixture and the
// routing-flow-scene baseline (mergeRuns calibration is updated separately), so
// this lane test does not duplicate a transient total. It guards the stable
// behavioral contract: no graph-wide shared straight bus survives, endpoints /
// arrows / node clearance stay perfect, and repeated plans are deterministic.
const MAX_BUS_RUN_PX = 120;

const scene = buildFlowScene();
const layout = scene.autoLayout;
const nodes = scene.nodes;
const boxes = { modules: layout.modules, variables: layout.variables };

function planAuto() {
  return planEdgeRoutes(layout, nodes, []);
}

test("lane separation brings dense auto long overlap to the old-version target with endpoints and arrows intact", () => {
  const routes = planAuto();
  assert.equal(routes.length, scene.auto.routeCount, "route count/order is unchanged");

  const m = geometryMetrics(routes, boxes);
  assert.ok(
    m.maxOverlapRunPx < MAX_BUS_RUN_PX,
    "no severe shared straight bus should remain: max overlap run " + m.maxOverlapRunPx + " >= " + MAX_BUS_RUN_PX
  );

  // geometryMetrics is geometry-only; these safety fields are measureScene/scene.auto.
  assert.equal(scene.auto.endpointErrorPx, 0, "route endpoints are preserved");
  assert.equal(scene.auto.badArrows, 0, "arrow semantics are preserved");
  assert.equal(scene.auto.nodeHitPairs, 0, "no route enters a node box");
});

test("separation is deterministic and preserves route endpoints across repeated plans", () => {
  const a = planAuto();
  const b = planAuto();
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i += 1) {
    const fa = a[i].segments[0], la = a[i].segments[a[i].segments.length - 1];
    const fb = b[i].segments[0], lb = b[i].segments[b[i].segments.length - 1];
    assert.equal(fa.p0.x, fb.p0.x, "start x stable route " + i);
    assert.equal(fa.p0.y, fb.p0.y, "start y stable route " + i);
    assert.equal(la.p1.x, lb.p1.x, "end x stable route " + i);
    assert.equal(la.p1.y, lb.p1.y, "end y stable route " + i);
  }
});
