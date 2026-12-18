/**
 * Exact fallback-scoring regression for routePenalty and the routeForEdge
 * fallback loop in routing.mjs.
 *
 * routePenalty narrows the blocker lists once per segment and samples each
 * segment on its own. The fallback loop also skips clashOf for a candidate
 * whose collision penalty is already strictly worse than the best so far.
 * Both rewrites must preserve the exact sampled point count and the route
 * selection: the oracle below is the previous whole-path routePenalty, and the
 * dense fallback snapshot pins the chosen routes when expensive clash scoring
 * is skipped. clashOf only memoizes clash profiles and uses a per-profile
 * token/stamp counter to dedupe crossings, so skipping it for a candidate that
 * cannot win changes no later score (the chosen fallback also ends the search).
 *
 * Synthetic geometry only: never reads examples/model.json or any user model.
 * Run: node --test tests/js/routing-penalty.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { planEdgeRoutes } from "../../src/vari_ai/app/static/routing.mjs";

const ROUTING_SOURCE = readFileSync(
  new URL("../../src/vari_ai/app/static/routing.mjs", import.meta.url),
  "utf8",
);
// routing.mjs has no imports, so a data-URL twin can expose its unexported
// scoring helpers to this test without widening the public module interface.
const PROBE_SOURCE = ROUTING_SOURCE + [
  "",
  "globalThis.__variRoutingPenaltyProbe = {",
  "  routePenalty: typeof routePenalty === \"function\" ? routePenalty : null,",
  "  narrowBlockers: typeof narrowBlockers === \"function\" ? narrowBlockers : null,",
  "  isEmptyNear: typeof isEmptyNear === \"function\" ? isEmptyNear : null,",
  "  sampleRoute,",
  "  pointBlocked: typeof pointBlocked === \"function\" ? pointBlocked : null,",
  "  ROUTE_STEP: typeof ROUTE_STEP === \"number\" ? ROUTE_STEP : null,",
  "};",
  "",
].join("\n");
await import(`data:text/javascript;base64,${Buffer.from(PROBE_SOURCE, "utf8").toString("base64")}`);
const probe = globalThis.__variRoutingPenaltyProbe;

// --- previous whole-path routePenalty, kept verbatim as the differential oracle ---

function referenceRoutePenalty(segments, blockers) {
  const near = probe.narrowBlockers(segments, blockers);
  if (probe.isEmptyNear(near)) {
    return 0;
  }
  let penalty = 0;
  for (const point of probe.sampleRoute(segments, probe.ROUTE_STEP)) {
    if (probe.pointBlocked(point.x, point.y, near)) {
      penalty += 1;
    }
  }
  return penalty;
}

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

function blockers({ texts = [], modules = [], variables = [], ports = [] }) {
  return { texts, modules, variables, ports };
}

function pseudo(seed) {
  let state = seed >>> 0;
  return () => ((state = Math.imul(state, 1664525) + 1013904223 >>> 0) / 4294967296);
}

function randomBlockers(rnd) {
  const box = (prefix) => ({
    x: -200 + rnd() * 1000,
    y: -100 + rnd() * 600,
    w: 20 + rnd() * 140,
    h: 16 + rnd() * 80,
    name: prefix,
  });
  return blockers({
    texts: Array.from({ length: 4 }, (_, index) => ({ ...box(`t${index}`), w: 20 + rnd() * 70, h: 10 + rnd() * 22 })),
    modules: Array.from({ length: 4 }, (_, index) => box(`m${index}`)),
    variables: Array.from({ length: 4 }, (_, index) => box(`v${index}`)),
    ports: Array.from({ length: 8 }, () => ({ x: -200 + rnd() * 1000, y: -100 + rnd() * 600, r: 2 + rnd() * 6 })),
  });
}

function randomSegments(rnd) {
  const count = 1 + Math.floor(rnd() * 5);
  const segments = [];
  let cursor = { x: -200 + rnd() * 800, y: -100 + rnd() * 500 };
  for (let index = 0; index < count; index += 1) {
    const next = { x: cursor.x + (rnd() - 0.5) * 500, y: cursor.y + (rnd() - 0.5) * 400 };
    if (rnd() < 0.45) {
      segments.push({
        type: "cubic",
        p0: cursor,
        p1: { x: cursor.x + (rnd() - 0.5) * 300, y: cursor.y + (rnd() - 0.5) * 300 },
        p2: { x: next.x + (rnd() - 0.5) * 300, y: next.y + (rnd() - 0.5) * 300 },
        p3: next,
      });
    } else {
      segments.push({ type: "line", p0: cursor, p1: next });
    }
    cursor = next;
  }
  return segments;
}

// --- differential and work-budget tests ------------------------------------

test("routePenalty matches the old whole-path sampler on lines, cubics, ports and shared boundaries", () => {
  assert.equal(probe.routePenalty([], blockers({})), 0, "no segments / no blockers is zero");
  assert.equal(probe.routePenalty([{ type: "line", p0: { x: 0, y: 0 }, p1: { x: 100, y: 0 } }], blockers({})), 0);

  // The point shared by two collinear segments is sampled by both; the old
  // whole-path sampler counted it twice and that duplicate must stay.
  const boundary = [
    { type: "line", p0: { x: 0, y: 0 }, p1: { x: 100, y: 0 } },
    { type: "line", p0: { x: 100, y: 0 }, p1: { x: 200, y: 0 } },
  ];
  const boundaryBox = blockers({ texts: [{ x: 95, y: -10, w: 10, h: 20 }] });
  assert.equal(referenceRoutePenalty(boundary, boundaryBox), 10);
  assert.equal(probe.routePenalty(boundary, boundaryBox), 10);

  // A zero-length line still samples its endpoint twice (steps = max(1, 0)).
  const zeroLength = [{ type: "line", p0: { x: 100, y: 0 }, p1: { x: 100, y: 0 } }];
  assert.equal(referenceRoutePenalty(zeroLength, boundaryBox), 2);
  assert.equal(probe.routePenalty(zeroLength, boundaryBox), 2);

  const cubic = [{
    type: "cubic",
    p0: { x: 0, y: 100 },
    p1: { x: 100, y: 100 },
    p2: { x: 200, y: 100 },
    p3: { x: 300, y: 100 },
  }];
  const cubicBox = blockers({ modules: [{ x: 120, y: 80, w: 50, h: 40, name: "m" }] });
  assert.ok(referenceRoutePenalty(cubic, cubicBox) > 0, "cubic fixture must hit the module");
  assert.equal(probe.routePenalty(cubic, cubicBox), referenceRoutePenalty(cubic, cubicBox));

  const negativePorts = blockers({ ports: [{ x: -120, y: -50, r: 5 }, { x: -80, y: -50, r: 3 }] });
  const negativeLines = [{ type: "line", p0: { x: -200, y: -50 }, p1: { x: -20, y: -50 } }];
  assert.ok(referenceRoutePenalty(negativeLines, negativePorts) > 0, "negative port fixture must hit");
  assert.equal(probe.routePenalty(negativeLines, negativePorts), referenceRoutePenalty(negativeLines, negativePorts));

  let nonzero = 0;
  for (let seed = 1; seed <= 80; seed += 1) {
    const rnd = pseudo(seed);
    const segments = randomSegments(rnd);
    const pool = randomBlockers(rnd);
    const expected = referenceRoutePenalty(segments, pool);
    const actual = probe.routePenalty(segments, pool);
    assert.equal(actual, expected, `seed ${seed}: routePenalty must equal the old whole-path count`);
    if (expected > 0) nonzero += 1;
  }
  assert.ok(nonzero > 20, `random differential must include real collisions (got ${nonzero})`);
});

test("routePenalty narrows blockers per segment while keeping every sampled point", (t) => {
  // Two long straight segments; 40 port dots fill the vertical leg only. The
  // old whole-path narrowing tested every sample of the horizontal leg
  // against all 40 ports; per-segment narrowing can skip those ports.
  const segments = [
    { type: "line", p0: { x: 0, y: 0 }, p1: { x: 2000, y: 0 } },
    { type: "line", p0: { x: 2000, y: 0 }, p1: { x: 2000, y: 1000 } },
  ];
  const ports = Array.from({ length: 40 }, (_, index) => ({ x: 2000, y: 100 + index * 20, r: 5 }));
  const onlyPorts = blockers({ ports });
  const oracle = countHypot(() => referenceRoutePenalty(segments, onlyPorts));
  const narrowed = countHypot(() => probe.routePenalty(segments, onlyPorts));
  assert.equal(narrowed.value, oracle.value, "the sampled collision count must not change");
  assert.ok(oracle.value > 0, "fixture must produce collisions");
  t.diagnostic(`Math.hypot calls: whole-path ${oracle.calls}, per-segment ${narrowed.calls}`);
  assert.ok(narrowed.calls * 2 <= oracle.calls,
    `per-segment narrowing should test far fewer port dots: ${narrowed.calls} vs ${oracle.calls}`);
  assert.ok(narrowed.calls <= 25_000,
    `routePenalty work regressed to ${narrowed.calls} Math.hypot calls (budget 25000; pre-narrowing ${oracle.calls})`);
});

// --- dense fallback fixture -------------------------------------------------

/**
 * Four left-hand variables feed one right-hand concat through ten seeded walls.
 * All four links end in the fallback pool; the first is planned with no clash
 * profile while the later ones clash with planned routes, so the fallback
 * loop sees both losing and tied collision penalties across many candidates.
 */
function fallbackFixture(seed) {
  let state = seed >>> 0;
  const rnd = () => ((state = Math.imul(state, 1664525) + 1013904223 >>> 0) / 4294967296);
  const cols = 6;
  const rows = 4;
  const cw = 190;
  const ch = 130;
  const inputs = ["a", "b", "c", "d"];
  const variables = inputs.map((_, index) => ({ x: 40, y: 60 + index * 115, w: 80, h: 30, name: `v${index}` }));
  const mx = (cols - 1) * cw + 70;
  const my = 60 + Math.floor(rnd() * 2) * ch;
  const sink = { x: mx, y: my, w: 135, h: 84, kind: "module", name: "m" };
  const wallCount = 10 + Math.floor(rnd() * 10);
  const walls = [];
  for (let index = 0; index < wallCount; index += 1) {
    const c = Math.floor(rnd() * cols);
    const r = Math.floor(rnd() * rows);
    walls.push({
      x: c * cw + 30 + rnd() * 80,
      y: r * ch + 20 + rnd() * 60,
      w: 135,
      h: 72,
      name: `w${index}`,
      kind: "module",
    });
  }
  const parts = [sink, ...walls];
  const nodes = Object.fromEntries(parts.map((part) => [part.name, { op: "mul", inputs: ["x", "k"], outputs: ["y"] }]));
  nodes.m = { op: "concat", inputs, outputs: ["out"] };
  const edges = inputs.map((port, index) => ({
    from: { kind: "variable", name: `v${index}` },
    to: { kind: "module", name: "m", port },
  }));
  return {
    layout: { width: cols * cw + 200, height: rows * ch + 160, variables, modules: parts, edges },
    nodes,
  };
}

const FALLBACK_ROUTE_SHA256 = "327db655c046b086dd9eaf032d73dc572aa4fd674e9b08cf7b1a1bfeb0a56871";
// Before routePenalty narrowing and the losing-candidate skips this fixture
// made ~4,183,171 Math.hypot calls; narrowing alone ~205,608; narrowing plus
// the clash skip ~150,218; adding the early box-penalty skip ~67,443. Keep a
// frozen integer budget instead of a wall clock.
const FALLBACK_WORK_BUDGET = 90_000;

test("dense fallback keeps its chosen routes while skipping scoring for losing candidates", (t) => {
  const spec = fallbackFixture(8);
  const first = countHypot(() => planEdgeRoutes(spec.layout, spec.nodes, []));
  const routes = first.value;
  assert.equal(routes.length, 4);
  assert.deepEqual(routes.map((route) => route.segments.length), [9, 5, 5, 9]);
  const sha = createHash("sha256").update(JSON.stringify(routes.map((route) => route.segments))).digest("hex");
  assert.equal(sha, FALLBACK_ROUTE_SHA256, "fallback tie-break order and geometry must stay identical");
  t.diagnostic(`Math.hypot calls=${first.calls}, budget=${FALLBACK_WORK_BUDGET} (pre-change ~4183171, narrowing only ~205608, clash skip only ~150218)`);
  assert.ok(first.calls <= FALLBACK_WORK_BUDGET,
    `fallback scoring work regressed: ${first.calls} Math.hypot calls (budget ${FALLBACK_WORK_BUDGET}; pre-change ~4183171)`);

  const second = countHypot(() => planEdgeRoutes(spec.layout, spec.nodes, []));
  assert.equal(second.calls, first.calls, "fallback work count must be deterministic");
  assert.deepEqual(second.value.map((route) => route.segments), routes.map((route) => route.segments),
    "fallback routing must be deterministic");
});
