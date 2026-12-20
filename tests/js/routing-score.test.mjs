import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as routingReal from "../../src/vari_ai/app/static/routing.mjs";

// Pre-laning golden twin: the frozen digest below pins the router before the
// second-pass separateRouteLanes call. Load an in-memory copy of routing.mjs with
// that one standalone call removed (exactly one occurrence asserted); the product
// file on disk is never modified. The real public planEdgeRoutes stays on
// routingReal for the post-laning invariant check at the end of this file.
const ROUTING_URL = new URL("../../src/vari_ai/app/static/routing.mjs", import.meta.url);
const ROUTING_SOURCE = readFileSync(ROUTING_URL, "utf8");
const LANE_CALL_LINE = "separateRouteLanes(routes, obstacles);";
const preLaneLines = ROUTING_SOURCE.split("\n");
let laneCallRemovals = 0;
const preLaneSource = preLaneLines.filter((line) => {
  if (line.trim() === LANE_CALL_LINE) { laneCallRemovals += 1; return false; }
  return true;
}).join("\n");
const preLaneUrl = "data:text/javascript;base64," + Buffer.from(preLaneSource, "utf8").toString("base64");
const { planEdgeRoutes: planBeforeLane } = await import(preLaneUrl);
// The original scorer/fanout tests run on the real public router so the
// 130000 hypot budget is measured on the live path. planBeforeLane is the
// pre-laning twin, used only for the frozen fanout digest geometry.
const { planEdgeRoutes, arrowForRoute } = routingReal;

test("pre-laning golden twin strips exactly one standalone separateRouteLanes call", () => {
  assert.equal(laneCallRemovals, 1, "expected exactly one separateRouteLanes(routes, obstacles); call to remove for the pre-laning twin");
  assert.equal(typeof planBeforeLane, "function");
  assert.equal(typeof planEdgeRoutes, "function");
  assert.equal(typeof arrowForRoute, "function");
});

function fanout(count, planner = planEdgeRoutes) {
  const variables = [{ name: "shared", x: 0, y: -16, w: 96, h: 32 }];
  const modules = Array.from({ length: count }, (_, i) => ({
    name: `sink${i}`, x: 320, y: 140 * i - 300, w: 100, h: 64,
  }));
  const edges = modules.map(({ name }) => ({
    from: { kind: "variable", name: "shared" },
    to: { kind: "module", name, port: "shared" },
  }));
  const nodes = Object.fromEntries(modules.map(({ name }) => [name, { inputs: ["shared"] }]));
  return planner({ variables, modules, edges }, nodes, []);
}

test("dense fanout skips losing clash work without changing any segment or arrow", () => {
  const hypot = Math.hypot;
  let calls = 0;
  let routes;
  try {
    Math.hypot = (...args) => { calls += 1; return hypot(...args); };
    routes = fanout(12);
  } finally {
    Math.hypot = hypot;
  }
  // Frozen exhaustive scorer: raw (unrounded) geometry and 289,883 distance checks.
  const beforeRoutes = fanout(12, planBeforeLane);
  const geometry = beforeRoutes.map((route) => [route.segments, arrowForRoute(route)]);
  const digest = createHash("sha256").update(JSON.stringify(geometry)).digest("hex");
  assert.equal(digest, "cce259ea47b8f87c70789529332dc839d19a502957a7ef75b59ae5681a18fb5b");
  assert.ok(calls < 130_000, `excessive fanout work: ${calls} distance checks`);
});

test("a bounded clash scan never hides a clean route or caches a partial penalty", async () => {
  // Test-only export, as in routing-clash.test.mjs.
  const source = readFileSync(new URL("../../src/vari_ai/app/static/routing.mjs", import.meta.url), "utf8");
  const code = Buffer.from(source + "\nexport { createClashScorer };").toString("base64");
  const { createClashScorer } = await import(`data:text/javascript;base64,${code}`);
  const line = (y) => [{ type: "line", p0: { x: 0, y }, p1: { x: 100, y } }];
  const score = createClashScorer([{ segments: line(0) }, { segments: line(0) }]);
  const candidate = line(0);
  // Samples x=20..80 count after excluding the shared 16px ends: 16 * 4 per wire.
  assert.equal(score(candidate, 100, 164), Infinity);
  assert.equal(score(candidate), 128);
  assert.equal(score(line(3), 200, 164), 0);
});

test("a longer clash-free bus still beats a cheaper crossing", () => {
  const variables = [0, 110].map((x, i) => ({ name: `v${i}`, x, y: 170, w: 84, h: 30 }));
  const modules = [{ name: "sink", x: 740, y: 450, w: 134, h: 84 }];
  const edges = variables.map(({ name }) => ({
    from: { kind: "variable", name }, to: { kind: "module", name: "sink", port: name },
  }));
  const nodes = { sink: { inputs: ["v0", "v1"] } };
  const [, second] = planEdgeRoutes({ variables, modules, edges }, nodes, []);
  // The second wire must pass to the right of the sink, then return below it.
  assert.deepEqual(second.segments.filter((s) => s.type === "line").map((s) => [s.p1.x, s.p1.y]), [
    [874.5, 185], [884.5, 555], [716, 565], [706, 528], [740, 518],
  ]);
});

// --- post-laning public-path invariant on the real routed module ------------

test("public planEdgeRoutes preserves fanout endpoints, order and arrows after laning", () => {
  const makeArgs = () => {
    const variables = [{ name: "shared", x: 0, y: -16, w: 96, h: 32 }];
    const modules = Array.from({ length: 12 }, (_, i) => ({
      name: "sink" + i, x: 320, y: 140 * i - 300, w: 100, h: 64,
    }));
    const edges = modules.map(({ name }) => ({
      from: { kind: "variable", name: "shared" },
      to: { kind: "module", name, port: "shared" },
    }));
    const nodes = Object.fromEntries(modules.map(({ name }) => [name, { inputs: ["shared"] }]));
    return [{ variables, modules, edges }, nodes, []];
  };
  const preRoutes = planBeforeLane(...makeArgs());
  const postRoutes = planEdgeRoutes(...makeArgs());
  assert.equal(postRoutes.length, preRoutes.length);
  const signature = (routes, arrowFn) => routes.map((route) => ({
    variable: route.variable && route.variable.name,
    module: route.module && route.module.name,
    side: route.side,
    index: route.index,
    total: route.total,
    start: route.segments[0].p0,
    end: route.segments.at(-1).p3 ?? route.segments.at(-1).p1,
    arrow: arrowFn(route),
  }));
  assert.deepEqual(
    signature(postRoutes, arrowForRoute),
    signature(preRoutes, arrowForRoute),
    "fanout laning must not change route order, endpoints or arrows",
  );
});
