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
import { readFileSync } from "node:fs";
import {
  emptyDoc, getScope, addVariable, addModule,
} from "../../src/vari_ai/app/static/doc.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import {
  arrowForRoute, planEdgeRoutes, sampleRoute,
} from "../../src/vari_ai/app/static/routing.mjs";

const ROUTING_URL = new URL("../../src/vari_ai/app/static/routing.mjs", import.meta.url);
const ROUTING_SOURCE = readFileSync(ROUTING_URL, "utf8");
// routing.mjs has no imports, so a data-URL twin can expose its unexported
// grid builder to this test without widening the public module interface.
// typeof keeps the probe importable before the helper exists (red run).
const PROBE_SOURCE = ROUTING_SOURCE + [
  "",
  "globalThis.__variRoutingGridProbe = {",
  "  blockedGrid: typeof blockedGrid === \"function\" ? blockedGrid : null,",
  "  uniqueSorted: typeof uniqueSorted === \"function\" ? uniqueSorted : null,",
  "};",
  "",
].join("\n");
await import(`data:text/javascript;base64,${Buffer.from(PROBE_SOURCE, "utf8").toString("base64")}`);
const probe = globalThis.__variRoutingGridProbe;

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

function polylineLength(points) {
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    length += Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y);
  }
  return length;
}

test("dense idx30 v0_5 -> m1_2[1] takes the short local corridor clear of boxes", () => {
  const { layout, nodes, textBoxes } = denseFixture();
  const routes = planEdgeRoutes(layout, nodes, textBoxes);
  const route = routes[30];
  assert.equal(route.variable.name, "v0_5");
  assert.equal(route.module.name, "m1_2");
  assert.equal(route.side, "inputs");
  assert.equal(route.index, 1);
  assert.equal(route.total, 3);
  assert.deepEqual(route.port, { x: 536, y: 456 });
  const start = {
    x: route.variable.x + route.variable.w,
    y: route.variable.y + route.variable.h / 2,
  };
  assert.deepEqual(start, { x: 464, y: 315 });

  const first = route.segments[0];
  const last = route.segments[route.segments.length - 1];
  assert.ok(first.type === "line" && last.type === "line");
  assert.ok(Math.abs(first.p0.x - start.x) < 1e-6 && Math.abs(first.p0.y - start.y) < 1e-6);
  assert.ok(Math.abs(last.p1.x - route.port.x) < 1e-6 && Math.abs(last.p1.y - route.port.y) < 1e-6);
  // The input arrow keeps its full 24px horizontal approach; the variable end
  // keeps its natural 8px lead.
  assert.ok(Math.abs(last.p1.y - last.p0.y) < 1e-6);
  assert.ok(Math.abs(last.p1.x - last.p0.x - 24) < 1e-6);
  assert.ok(Math.abs(first.p1.y - first.p0.y) < 1e-6);
  assert.ok(Math.abs(first.p1.x - first.p0.x - 8) < 1e-6);
  const arrow = arrowForRoute(route);
  assert.ok(arrow !== null);
  assert.ok(Math.abs(arrow.tip.x - (route.port.x - 9)) < 1e-6);
  assert.ok(Math.abs(arrow.tip.y - route.port.y) < 1e-6);

  const points = sampleRoute(route.segments, 0.25);
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  // Local corridor only: from the chip edge (x=464, y=315) straight across
  // the gap to the m1_2 input (x=536, y=456), never along the outer bus.
  assert.ok(Math.min(...xs) >= start.x - 1e-6 && Math.max(...xs) <= route.port.x + 1e-6);
  assert.ok(Math.min(...ys) >= start.y - 1e-6 && Math.max(...ys) <= route.port.y + 1e-6);
  // Monotone in both axes, so the S cannot double back or loop.
  for (let index = 1; index < points.length; index += 1) {
    assert.ok(points[index].x >= points[index - 1].x - 1e-6);
    assert.ok(points[index].y >= points[index - 1].y - 1e-6);
  }
  const length = polylineLength(points);
  assert.ok(length > 180 && length < 190, `idx30 should be ~183px, got ${length.toFixed(1)}px`);
  assert.ok(length < Math.hypot(route.port.x - start.x, route.port.y - start.y) * 1.25);

  // Real obstacles are modules and variable chips; crossings with other wires
  // are allowed, but no sampled point may land inside a box.
  for (const box of [...layout.modules, ...layout.variables]) {
    const hit = points.some((point) => point.x > box.x + 1e-6
      && point.x < box.x + box.w - 1e-6
      && point.y > box.y + 1e-6
      && point.y < box.y + box.h - 1e-6);
    assert.ok(!hit, `idx30 enters ${box.name}`);
  }
});

test("dense synthetic planEdgeRoutes output stays byte-for-byte identical", () => {
  const { layout, nodes, textBoxes } = denseFixture();
  const routes = planEdgeRoutes(layout, nodes, textBoxes);
  assert.equal(routes.length, 133);
  // Post-fix snapshot. Against fbc79b4 only four of the 133 routes change,
  // in the original layout and in both 1px nudges: idx30, idx36, idx41 and
  // idx42. idx30 (v0_5 -> m1_2[1]) is the direct detour-budget effect: the
  // 1140.9px bus loop at x~706.5 becomes a ~182.9px local S between the v0_5
  // chip and the m1_2 input. The other three are downstream re-rankings,
  // because earlier planned wires contribute to later clash scores: idx36's
  // x=708 grid no longer meets idx30's old loop, idx41's grid gains a crossing
  // with the new S, and idx42's S loses one crossing with idx30. All other
  // 129 routes stay byte-identical, and none of the four enters a real box.
  // (Pre-fix hash: d09522f88c38f5eabab0389cbd0404f2f06bfcd9da690c7b5012c314bf8a679c.)
  assert.equal(sha(JSON.stringify(routes)), "a5b92083fa3da7ee5ab23cb724d6e978805cde47db35d94da6d1e256cf1e016e");
  // The 1px X/Y nudge hashes below pin exact paths after a small move; both
  // have the same four-route delta set (idx30, idx36, idx41, idx42).
});

test("1px nudge routes stay byte-for-byte identical on the dense fixture", () => {
  const { layout, nodes, textBoxes } = denseFixture();
  const movedX = planEdgeRoutes(movedLayout(layout, "m2_3", 1, 0), nodes, textBoxes);
  const movedY = planEdgeRoutes(movedLayout(layout, "m2_3", 0, 1), nodes, textBoxes);
  assert.equal(movedX.length, 133);
  assert.equal(movedY.length, 133);
  assert.equal(sha(JSON.stringify(movedX)), "2da6f6216646ed91c630dd6227341f5f4e8145034ba9f2fe4173a31de27bbdd6");
  assert.equal(sha(JSON.stringify(movedY)), "09ad0e4300958314932dd7e0b04399efc3a52c5d293ea00a7bd849024726d2f9");
});
