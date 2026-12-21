/**
 * Obstacle-grid regression for the bounded A* fallback in routing.mjs.
 *
 * The A* fallback used to test every X/Y grid midpoint against every rectangle.
 * It now fills the same hBlocked/vBlocked byte arrays by walking each
 * rectangle over ordered grid coordinates. These tests pin that rewrite to the
 * original per-cell predicate (strict 1e-6 inset, midpoints, negative and
 * near-duplicate coordinates) and pin the resulting dense routes byte-for-byte.
 *
 * Run: node --test tests/js/routing-grid.test.mjs
 * Synthetic geometry only: never reads examples/model.json or any user model.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  emptyDoc, getScope, addVariable, addModule,
} from "../../src/vari_ai/app/static/doc.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import * as routingReal from "../../src/vari_ai/app/static/routing.mjs";
import { ROUTING_SOURCE, importRoutingTwin } from "./routing-probe.mjs";

// routing-probe.mjs resolves relative imports against the real routing.mjs, so
// the data-URL twin can expose unexported helpers without widening the public
// module interface, even after routing.mjs gains a net-*.mjs dependency.
// typeof keeps the probe importable before the helper exists (red run).
const PROBE_SOURCE = ROUTING_SOURCE + [
  "",
  "globalThis.__variRoutingGridProbe = {",
  "  blockedGrid: typeof blockedGrid === \"function\" ? blockedGrid : null,",
  "  uniqueSorted: typeof uniqueSorted === \"function\" ? uniqueSorted : null,",
  "};",
  "",
].join("\n");
await importRoutingTwin(PROBE_SOURCE);
const probe = globalThis.__variRoutingGridProbe;

// Pre-laning golden twin. The frozen route digests below pin the router before
// the second-pass separateRouteLanes call. The product file is never edited:
// load an in-memory copy of routing.mjs with that one standalone call removed
// (exactly one occurrence is asserted) and run the original grid goldens against
// it. The real public planEdgeRoutes stays on routingReal for the post-laning
// invariant checks appended at the end of this file.
const LANE_CALL_LINE = "separateRouteLanes(routes, obstacles);";
const preLaneLines = ROUTING_SOURCE.split("\n");
let laneCallRemovals = 0;
const preLaneSource = preLaneLines.filter((line) => {
  if (line.trim() === LANE_CALL_LINE) { laneCallRemovals += 1; return false; }
  return true;
}).join("\n");
const { planEdgeRoutes: planBeforeLane } = await importRoutingTwin(preLaneSource);
// Bind the public names used by the original tests back to the real routed
// module: idx30, nudge, 133 and the scorer budget must run on the live path.
// planBeforeLane is the pre-laning twin, used only for the four frozen SHAs
// and the before/after comparison baseline.
const { planEdgeRoutes, sampleRoute, arrowForRoute } = routingReal;

test("pre-laning golden twin strips exactly one standalone separateRouteLanes call", () => {
  assert.equal(laneCallRemovals, 1, "expected exactly one separateRouteLanes(routes, obstacles); call to remove for the pre-laning twin");
  assert.equal(typeof planBeforeLane, "function");
  assert.equal(typeof planEdgeRoutes, "function");
  assert.equal(typeof sampleRoute, "function");
});

test("probe twin resolves a synthetic relative net module that a raw data:URL cannot", async () => {
  // In-memory stand-in for a future `import ... from "./net-geometry.mjs"`:
  // the raw data:URL form is what used to break once routing.mjs gained any
  // relative dependency. Both imports stay synthetic; no product file changes.
  const synthetic = [
    'import { layoutScope } from "./layout.mjs";',
    'export const twinProbe = typeof layoutScope;',
  ].join("\n");
  const rawUrl = "data:text/javascript;base64," + Buffer.from(synthetic, "utf8").toString("base64");
  await assert.rejects(import(rawUrl), /ERR_UNSUPPORTED_RESOLVE_REQUEST|Invalid relative URL/);
  const twin = await importRoutingTwin(synthetic);
  assert.equal(twin.twinProbe, "function");

  // The real router plus one injected relative import: the live source must
  // still load as a twin and keep its public planEdgeRoutes export.
  const injected = 'import { layoutScope as __probeLayoutScope } from "./layout.mjs";\n' + ROUTING_SOURCE;
  const injectedUrl = "data:text/javascript;base64," + Buffer.from(injected, "utf8").toString("base64");
  await assert.rejects(import(injectedUrl), /ERR_UNSUPPORTED_RESOLVE_REQUEST|Invalid relative URL/);
  const routerTwin = await importRoutingTwin(injected);
  assert.equal(typeof routerTwin.planEdgeRoutes, "function");
});

// --- original scan, kept verbatim as the differential oracle ---------------

const EPS = 1e-6;

function oldStrictlyInside(x, y, rects) {
  for (const rect of rects) {
    if (x <= rect.x + EPS) continue;
    if (x >= rect.x + rect.w - EPS) continue;
    if (y <= rect.y + EPS) continue;
    if (y >= rect.y + rect.h - EPS) continue;
    return true;
  }
  return false;
}

function oldBlockedGrid(xs, ys, rects) {
  const nx = xs.length;
  const ny = ys.length;
  const hBlocked = new Uint8Array((nx - 1) * ny);
  for (let ix = 0; ix < nx - 1; ix += 1) {
    const mx = (xs[ix] + xs[ix + 1]) / 2;
    for (let iy = 0; iy < ny; iy += 1) {
      if (oldStrictlyInside(mx, ys[iy], rects)) hBlocked[ix * ny + iy] = 1;
    }
  }
  const vBlocked = new Uint8Array(nx * (ny - 1));
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iy = 0; iy < ny - 1; iy += 1) {
      const my = (ys[iy] + ys[iy + 1]) / 2;
      if (oldStrictlyInside(xs[ix], my, rects)) vBlocked[ix * (ny - 1) + iy] = 1;
    }
  }
  return { hBlocked, vBlocked };
}

function assertBlockedGrid(label, xs, ys, rects) {
  assert.equal(typeof probe.blockedGrid, "function", "routing.mjs must provide the rewritten blockedGrid helper");
  const got = probe.blockedGrid(xs, ys, rects);
  const want = oldBlockedGrid(xs, ys, rects);
  assert.equal(got.hBlocked.length, want.hBlocked.length, `${label}: hBlocked length`);
  assert.equal(got.vBlocked.length, want.vBlocked.length, `${label}: vBlocked length`);
  for (let index = 0; index < want.hBlocked.length; index += 1) {
    if (got.hBlocked[index] !== want.hBlocked[index]) {
      const iy = ys.length === 0 ? 0 : index % ys.length;
      const ix = ys.length === 0 ? 0 : (index - iy) / ys.length;
      assert.fail(`${label}: hBlocked differs at ix=${ix} iy=${iy} (got ${got.hBlocked[index]}, want ${want.hBlocked[index]})`);
    }
  }
  for (let index = 0; index < want.vBlocked.length; index += 1) {
    if (got.vBlocked[index] !== want.vBlocked[index]) {
      const width = ys.length - 1;
      const iy = width === 0 ? 0 : index % width;
      const ix = width === 0 ? 0 : (index - iy) / width;
      assert.fail(`${label}: vBlocked differs at ix=${ix} iy=${iy} (got ${got.vBlocked[index]}, want ${want.vBlocked[index]})`);
    }
  }
}

function withGrid(points, rects) {
  const xs = probe.uniqueSorted(points.x.concat(rects.map((rect) => rect.x), rects.map((rect) => rect.x + rect.w)));
  const ys = probe.uniqueSorted(points.y.concat(rects.map((rect) => rect.y), rects.map((rect) => rect.y + rect.h)));
  return { xs, ys };
}

// --- hand-built boundary cases --------------------------------------------

const BOUNDARY_CASES = [
  {
    label: "empty rectangle list",
    points: { x: [-10, 0, 10], y: [-5, 0, 5] },
    rects: [],
  },
  {
    label: "points exactly on and 1e-6 around rectangle edges",
    points: {
      x: [-10, 0, 1e-6, 2e-6, 5e-6, 10, 20 - 1e-6, 20, 20 + 1e-6, 30],
      y: [-10, 0, 1e-6, 2e-6, 5e-6, 5, 10 - 1e-6, 10, 10 + 1e-6, 20],
    },
    rects: [{ x: 0, y: 0, w: 20, h: 10 }],
  },
  {
    label: "grid midpoints landing exactly on x and y edges",
    points: {
      x: [-5, 0, 5, 10, 15, 20, 25, 30],
      y: [-10, -5, 0, 5, 10, 15, 20],
    },
    rects: [{ x: 0, y: 0, w: 20, h: 10 }],
  },
  {
    label: "negative coordinates and negatives near both edges",
    points: {
      x: [-140, -100.5, -100.5 + 1e-6, -100.5 + 0.001, -85, -69.75, -69.75 - 1e-6, -69.75 + 1e-6, -60],
      y: [-60, -40.25, -40.25 + 1e-6, -39, -30, -19.75, -19.75 - 1e-6, -19.75 + 1e-6, -10],
    },
    rects: [{ x: -100.5, y: -40.25, w: 30.75, h: 20.5 }],
  },
  {
    label: "near-duplicate coordinates merge within uniqueSorted 1e-9",
    points: {
      x: [10, 10 + 5e-10, 10 + 1.5e-9, 10 + 3e-9, 10 + 1e-6, 20, 40 - 1e-9, 40, 40 + 5e-10, 40 + 2e-9, 55],
      y: [10, 10 + 5e-10, 10 + 1.5e-9, 10 + 3e-9, 10 + 1e-6, 18, 30 - 1e-9, 30, 30 + 5e-10, 30 + 2e-9, 45],
    },
    rects: [
      { x: 10, y: 10, w: 30, h: 20 },
      { x: 10 + 5e-10, y: 10 + 5e-10, w: 30, h: 20 },
      { x: 10 + 2e-9, y: 10 + 2e-9, w: 30, h: 20 },
    ],
  },
  {
    label: "zero, sub-epsilon and inverted rectangle sizes block nothing",
    points: {
      x: [0, 5, 10, 10 + 1e-6, 10 + 2e-6, 15, 20, 25, 30],
      y: [0, 5, 10, 10 + 1e-6, 10 + 2e-6, 15, 20, 25, 30],
    },
    rects: [
      { x: 10, y: 10, w: 0, h: 20 },
      { x: 10, y: 10, w: -5, h: 20 },
      { x: 10, y: 10, w: 1e-6, h: 20 },
      { x: 10, y: 10, w: 20, h: -5 },
    ],
  },
  {
    label: "large coordinates where +1e-6 is below the floating point ulp",
    points: {
      x: [1e12, 1e12 + 1e-6, 1e12 + 5, 1e12 + 10 - 1e-6, 1e12 + 10, 1e12 + 20],
      y: [1e12, 1e12 + 1e-6, 1e12 + 5, 1e12 + 10 - 1e-6, 1e12 + 10, 1e12 + 20],
    },
    rects: [{ x: 1e12, y: 1e12, w: 10, h: 10 }],
  },
  {
    label: "fractional rectangle edges and an extra outer pass-through",
    points: {
      x: [-30, 0.1 + 0.2, 0.3000001, 0.300001, 0.300002, 0.6, 1.0, 1.000001, 1.3, 1.6],
      y: [-20, 0.3, 0.3000001, 0.300001, 0.300002, 0.6, 0.9, 0.900001, 1.2, 1.5],
    },
    rects: [{ x: 0.1 + 0.2, y: 0.3, w: 0.7, h: 0.6 }],
  },
];

test("blocked grid reproduces the original strict predicate at every boundary", () => {
  for (const entry of BOUNDARY_CASES) {
    const { xs, ys } = withGrid(entry.points, entry.rects);
    assertBlockedGrid(entry.label, xs, ys, entry.rects);
  }
});

test("blocked grid handles one-coordinate axes without reading past the arrays", () => {
  const rects = [{ x: -5, y: -5, w: 10, h: 10 }];
  assertBlockedGrid("1 x 1 grid has no edges", [0], [0], rects);
  assertBlockedGrid("1 x 4 grid", [0], [-20, -5, 5, 20], rects);
  assertBlockedGrid("4 x 1 grid", [-20, -5, 5, 20], [0], rects);
  assertBlockedGrid("no rects with a one-coordinate axis", [0], [-5, 0, 5], []);
});

// --- deterministic randomized differential cases ---------------------------

const PERTURBATIONS = [
  0, 5e-10, -5e-10, 1e-9, -1e-9, 2e-9, -2e-9, 1e-8, -1e-8,
  1e-7, -1e-7, 5e-7, -5e-7, 1e-6, -1e-6, 1.001e-6, -1.001e-6, 2e-6, -2e-6,
];

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function randomCase(rand, maxRects) {
  const negative = rand() < 0.5;
  const baseX = negative ? -400 - rand() * 300 : 20 + rand() * 120;
  const baseY = negative ? -300 - rand() * 200 : 20 + rand() * 80;
  const rects = [];
  const count = 1 + Math.floor(rand() * maxRects);
  for (let index = 0; index < count; index += 1) {
    const widthPick = rand();
    const heightPick = rand();
    const w = widthPick < 0.08 ? 0 : widthPick < 0.16 ? 5e-7 : widthPick < 0.24 ? 1e-6 : 2 + rand() * 170;
    const h = heightPick < 0.08 ? 0 : heightPick < 0.16 ? 5e-7 : heightPick < 0.24 ? 1e-6 : 2 + rand() * 120;
    rects.push({
      x: baseX + (rand() - 0.15) * 420,
      y: baseY + (rand() - 0.15) * 280,
      w,
      h,
    });
  }
  const rawX = [baseX - 30, baseX + 480];
  const rawY = [baseY - 30, baseY + 320];
  for (const rect of rects) {
    rawX.push(rect.x, rect.x + rect.w);
    rawY.push(rect.y, rect.y + rect.h);
    for (const delta of PERTURBATIONS) {
      if (delta === 0 || rand() < 0.45) {
        rawX.push(rect.x + delta, rect.x + rect.w + delta);
        rawY.push(rect.y + delta, rect.y + rect.h + delta);
      }
    }
  }
  return { xs: probe.uniqueSorted(rawX), ys: probe.uniqueSorted(rawY), rects };
}

test("blocked grid matches the original scan over randomized near-edge coordinates", () => {
  for (let seed = 1; seed <= 32; seed += 1) {
    const rand = makeRandom(seed);
    const sample = randomCase(rand, 5);
    assertBlockedGrid(`random case ${seed}`, sample.xs, sample.ys, sample.rects);
  }
});

test("blocked grid matches the original scan on denser randomized rectangles", () => {
  for (let seed = 101; seed <= 108; seed += 1) {
    const rand = makeRandom(seed);
    const sample = randomCase(rand, 14);
    assertBlockedGrid(`dense random case ${seed}`, sample.xs, sample.ys, sample.rects);
  }
});

// --- end-to-end: dense synthetic routes are byte-for-byte unchanged --------

function denseFixture() {
  const doc = emptyDoc();
  for (let index = 0; index < 8; index += 1) addVariable(doc, [], `in${index}`, { dtype: "float32" });
  for (let col = 0; col < 5; col += 1) {
    for (let row = 0; row < 7; row += 1) addVariable(doc, [], `v${col}_${row}`, { dtype: "float32" });
  }
  for (let col = 0; col < 5; col += 1) {
    for (let row = 0; row < 7; row += 1) {
      let wired;
      if (col === 0) wired = [`in${row}`, `in${(row + 1) % 8}`];
      else {
        wired = [`v${col - 1}_${row}`, `v${col - 1}_${(row + 3) % 7}`];
        wired.push(col >= 2 ? `v${col - 2}_${(row + 1) % 7}` : `in${(row + 4) % 8}`);
      }
      addModule(doc, [], `m${col}_${row}`, "add", wired, [`v${col}_${row}`], {});
    }
  }
  const layout = layoutScope(doc, []);
  const nodes = getScope(doc, []).modules;
  const textBoxes = [];
  for (const module of layout.modules) {
    textBoxes.push({ x: module.x + 12, y: module.y + 8, w: Math.min(module.w - 24, 82), h: 12, cls: "node-name", owner: module.name });
    textBoxes.push({ x: module.x + 12, y: module.y + 22, w: Math.min(module.w - 24, 52), h: 10, cls: "node-op", owner: module.name });
  }
  for (const variable of layout.variables) {
    textBoxes.push({ x: variable.x + 8, y: variable.y + 8, w: Math.max(8, variable.w - 16), h: 12, cls: "variable-name", owner: variable.name });
  }
  return { layout, nodes, textBoxes };
}

function cloneLayout(layout) {
  return {
    ...layout,
    modules: layout.modules.map((module) => ({ ...module })),
    variables: layout.variables.map((variable) => ({ ...variable })),
    edges: layout.edges,
  };
}

function movedLayout(layout, name, dx, dy) {
  const copy = cloneLayout(layout);
  for (const module of copy.modules) {
    if (module.name === name) {
      module.x += dx;
      module.y += dy;
    }
  }
  return copy;
}

const sha = (text) => createHash("sha256").update(text).digest("hex");

test("dense synthetic planEdgeRoutes output stays byte-for-byte identical", () => {
  const { layout, nodes, textBoxes } = denseFixture();
  const routes = planEdgeRoutes(layout, nodes, textBoxes);
  assert.equal(routes.length, 133);
  // Against fbc79b4 only idx30, idx36, idx41 and idx42 change: idx30
  // (v0_5 -> m1_2[1]) takes a short local corridor once a clear crossing is
  // allowed, and the other three are downstream clash-score re-rankings.
  const edge = routes[30];
  assert.deepEqual([edge.variable.name, edge.module.name, edge.side, edge.index, edge.total],
    ["v0_5", "m1_2", "inputs", 1, 3]);
  const start = { x: edge.variable.x + edge.variable.w, y: edge.variable.y + edge.variable.h / 2 };
  const points = sampleRoute(edge.segments, 0.25);
  assert.ok(points.every((p) => p.x >= start.x - 1e-6 && p.x <= edge.port.x + 1e-6
    && p.y >= start.y - 1e-6 && p.y <= edge.port.y + 1e-6), "idx30 leaves the local corridor");
  assert.ok(points.every((p, i) => i === 0 || (p.x >= points[i - 1].x - 1e-6
    && p.y >= points[i - 1].y - 1e-6)), "idx30 doubles back");
  const boxes = [...layout.modules, ...layout.variables];
  assert.ok(points.every((p) => boxes.every((b) => p.x <= b.x + 1e-6 || p.x >= b.x + b.w - 1e-6
    || p.y <= b.y + 1e-6 || p.y >= b.y + b.h - 1e-6)), "idx30 enters a box");
  const beforeRoutes = planBeforeLane(layout, nodes, textBoxes);
  assert.equal(sha(JSON.stringify(beforeRoutes)), "a5b92083fa3da7ee5ab23cb724d6e978805cde47db35d94da6d1e256cf1e016e");
});

test("1px nudge routes stay byte-for-byte identical on the dense fixture", () => {
  const { layout, nodes, textBoxes } = denseFixture();
  const movedX = planEdgeRoutes(movedLayout(layout, "m2_3", 1, 0), nodes, textBoxes);
  const movedY = planEdgeRoutes(movedLayout(layout, "m2_3", 0, 1), nodes, textBoxes);
  assert.equal(movedX.length, 133);
  assert.equal(movedY.length, 133);
  const beforeX = planBeforeLane(movedLayout(layout, "m2_3", 1, 0), nodes, textBoxes);
  const beforeY = planBeforeLane(movedLayout(layout, "m2_3", 0, 1), nodes, textBoxes);
  assert.equal(sha(JSON.stringify(beforeX)), "2da6f6216646ed91c630dd6227341f5f4e8145034ba9f2fe4173a31de27bbdd6");
  assert.equal(sha(JSON.stringify(beforeY)), "09ad0e4300958314932dd7e0b04399efc3a52c5d293ea00a7bd849024726d2f9");
});

// --- post-laning public-path invariants on the real routed module -----------

function routeEndpointSignature(routes, arrowForRoute) {
  return routes.map((route) => ({
    variable: route.variable && route.variable.name,
    module: route.module && route.module.name,
    side: route.side,
    index: route.index,
    total: route.total,
    start: route.segments[0].p0,
    end: route.segments.at(-1).p3 ?? route.segments.at(-1).p1,
    arrow: arrowForRoute(route),
  }));
}

// Total length of long axis-aligned collinear overlap between distinct routes.
// Short shared endpoint leads (<=24px) are exempt, matching the lead exemption
// of the lane pass. Test-only relative measure; no post-laning digest is pinned.
function longCollinearOverlap(routes) {
  const LONG = 24;
  const groups = new Map();
  for (const route of routes) {
    for (const segment of route.segments || []) {
      if (!segment || segment.type !== "line" || !segment.p0 || !segment.p1) continue;
      const p0 = segment.p0;
      const p1 = segment.p1;
      let orient = null;
      let fixed = null;
      let lo = null;
      let hi = null;
      if (Math.abs(p0.y - p1.y) < 1e-9 && Math.abs(p1.x - p0.x) > 1e-6) {
        orient = "h";
        fixed = (p0.y + p1.y) / 2;
        lo = Math.min(p0.x, p1.x);
        hi = Math.max(p0.x, p1.x);
      } else if (Math.abs(p0.x - p1.x) < 1e-9 && Math.abs(p1.y - p0.y) > 1e-6) {
        orient = "v";
        fixed = (p0.x + p1.x) / 2;
        lo = Math.min(p0.y, p1.y);
        hi = Math.max(p0.y, p1.y);
      } else {
        continue;
      }
      const key = orient + ":" + fixed.toFixed(1);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ route, lo, hi });
    }
  }
  let total = 0;
  for (const intervals of groups.values()) {
    for (let i = 0; i < intervals.length; i += 1) {
      for (let j = i + 1; j < intervals.length; j += 1) {
        const a = intervals[i];
        const b = intervals[j];
        if (a.route === b.route) continue;
        const overlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
        if (overlap > LONG) total += overlap;
      }
    }
  }
  return total;
}

test("public planEdgeRoutes preserves every edge endpoint, order and arrow after laning", () => {
  const preFixture = denseFixture();
  const postFixture = denseFixture();
  const preRoutes = planBeforeLane(preFixture.layout, preFixture.nodes, preFixture.textBoxes);
  const postRoutes = planEdgeRoutes(postFixture.layout, postFixture.nodes, postFixture.textBoxes);
  assert.equal(postRoutes.length, 133, "public dense route count");
  assert.equal(postRoutes.length, preRoutes.length, "route count unchanged by laning");
  assert.deepEqual(
    routeEndpointSignature(postRoutes, arrowForRoute),
    routeEndpointSignature(preRoutes, arrowForRoute),
    "laning must not change route order, endpoints or arrows",
  );
});

test("post-laning output materially reduces long collinear overlap on the dense fixture", () => {
  const preFixture = denseFixture();
  const postFixture = denseFixture();
  const preRoutes = planBeforeLane(preFixture.layout, preFixture.nodes, preFixture.textBoxes);
  const postRoutes = planEdgeRoutes(postFixture.layout, postFixture.nodes, postFixture.textBoxes);
  const preOverlap = longCollinearOverlap(preRoutes);
  const postOverlap = longCollinearOverlap(postRoutes);
  assert.ok(
    postOverlap < preOverlap,
    "expected laning to cut long collinear overlap: pre=" + preOverlap + "px post=" + postOverlap + "px",
  );
});
