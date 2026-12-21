/**
 * Synthetic regression for the second-pass lane separation (separateRouteLanes).
 *
 * Exercises the integrated pass only through the public planEdgeRoutes API; the
 * fragment is not imported or referenced by path. Dense geometry is the shared
 * synthetic flow-scene fixture (no real model, no examples/model.json, no exe).
 *
 * The new limit is zero for different variables, including short leads. Same
 * variable branches are allowed to share runs of any length.
 *
 * Run targeted, never full discover:
 *   node --test tests/js/routing-separated.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { planEdgeRoutes } from "../../src/vari_ai/app/static/routing.mjs";
import { buildFlowScene, geometryMetrics } from "../bench/flow-scene.mjs";



const scene = buildFlowScene();
const layout = scene.autoLayout;
const nodes = scene.nodes;
const boxes = { modules: layout.modules, variables: layout.variables };

function planAuto() {
  return planEdgeRoutes(layout, nodes, []);
}

test("dense auto rejects all foreign straight buses with endpoints and arrows intact", () => {
  const routes = planAuto();
  assert.equal(routes.length, scene.auto.routeCount, "route count/order is unchanged");

  for (const [i, route] of routes.entries()) {
    assert.ok(!route.netIssue);
    for (const other of routes.slice(0, i)) {
      if (other.variable.name === route.variable.name) continue;
      assert.equal(geometryMetrics([other, route], boxes).maxOverlapRunPx, 0,
        `${other.variable.name} and ${route.variable.name} must not share a run`);
    }
  }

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
