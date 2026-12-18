/**
 * Bounds-filter regression for the exact clash scan in routing.mjs.
 *
 * clashWithProfile already scans only grid cells touched by the candidate's
 * own sampled points and pieces. This test pins the extra, purely geometric
 * early exit: a candidate point farther than CLASH_OVERLAP from every sampled
 * point of the other route (outside the other route's padded bounds), or a
 * candidate piece whose AABB lies outside those bounds, cannot contribute a
 * point overlap or a proper crossing. The reference below is the previous
 * full scan, kept verbatim as a differential oracle on synthetic routes
 * (negative coordinates, shared endpoints, near-boundary offsets and random
 * polylines/cubics). A proxy over the other profile's grids also pins that
 * the long partial-overlap pair stops touching unrelated cells.
 *
 * Synthetic geometry only: never reads examples/model.json or any user model.
 * Run: node --test tests/js/routing-clash.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ROUTING_SOURCE = readFileSync(
  new URL("../../src/vari_ai/app/static/routing.mjs", import.meta.url),
  "utf8",
);
// routing.mjs has no imports, so a data-URL twin can expose its unexported
// clash helpers without widening the public module interface.
const PROBE_SOURCE = ROUTING_SOURCE + [
  "",
  "globalThis.__variRoutingClashProbe = {",
  '  makeClashProfile: typeof makeClashProfile === "function" ? makeClashProfile : null,',
  '  ensureClashPoints: typeof ensureClashPoints === "function" ? ensureClashPoints : null,',
  '  ensureClashSegments: typeof ensureClashSegments === "function" ? ensureClashSegments : null,',
  '  ensureClashIndex: typeof ensureClashIndex === "function" ? ensureClashIndex : null,',
  '  clashWithProfile: typeof clashWithProfile === "function" ? clashWithProfile : null,',
  "};",
  "",
].join("\n");
await import(`data:text/javascript;base64,${Buffer.from(PROBE_SOURCE, "utf8").toString("base64")}`);
const probe = globalThis.__variRoutingClashProbe;

// --- previous full scan, kept verbatim as the differential oracle ----------

const CLASH_STEP = 4;
const CLASH_OVERLAP = 2.2;
const CLASH_CROSS = 110;
const CLASH_LOOKUP = Math.ceil(CLASH_OVERLAP / CLASH_STEP);
const CLASH_SEG_CELL = 8;

function referenceSideOf(point, a, b) {
  return (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
}

function referenceProperCross(a, b, c, d) {
  const d1 = referenceSideOf(c, a, b);
  const d2 = referenceSideOf(d, a, b);
  const d3 = referenceSideOf(a, c, d);
  const d4 = referenceSideOf(b, c, d);
  const first = (d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6);
  const second = (d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6);
  return first && second;
}

function referenceNearSharedPoint(x, y, shared) {
  for (let index = 0; index < shared.length; index += 1) {
    const point = shared[index];
    if (Math.hypot(x - point.x, y - point.y) <= 16) return true;
  }
  return false;
}

function referenceClashWithProfile(self, other, shared) {
  const selfPoints = self.points;
  const otherPoints = other.points;
  const pointGrid = other.pointGrid;
  let penalty = 0;

  for (let index = 0; index < selfPoints.length; index += 1) {
    const p = selfPoints[index];
    if (shared !== null && referenceNearSharedPoint(p.x, p.y, shared)) continue;
    const cx = Math.floor(p.x / CLASH_STEP);
    const cy = Math.floor(p.y / CLASH_STEP);
    let found = false;
    for (let dx = -CLASH_LOOKUP; dx <= CLASH_LOOKUP && !found; dx += 1) {
      const column = pointGrid.get(cx + dx);
      if (column === undefined) continue;
      for (let dy = -CLASH_LOOKUP; dy <= CLASH_LOOKUP && !found; dy += 1) {
        const bucket = column.get(cy + dy);
        if (bucket === undefined) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const q = otherPoints[bucket[k]];
          if (Math.hypot(p.x - q.x, p.y - q.y) <= CLASH_OVERLAP) {
            found = true;
            break;
          }
        }
      }
    }
    if (found) penalty += CLASH_STEP;
  }

  const starts = self.segStarts;
  const otherStarts = other.segStarts;
  const otherMinX = other.segMinX;
  const otherMaxX = other.segMaxX;
  const otherMinY = other.segMinY;
  const otherMaxY = other.segMaxY;
  const segGrid = other.segGrid;
  const stamp = other.segStamp;
  let token = other.segToken;
  for (let si = 0; si < starts.length; si += 1) {
    if (token === 0x7fffffff) {
      stamp.fill(0);
      token = 1;
    } else {
      token += 1;
    }
    const a = selfPoints[starts[si]];
    const b = selfPoints[starts[si] + 1];
    const minX = self.segMinX[si];
    const maxX = self.segMaxX[si];
    const minY = self.segMinY[si];
    const maxY = self.segMaxY[si];
    const cx0 = Math.floor(minX / CLASH_SEG_CELL);
    const cx1 = Math.floor(maxX / CLASH_SEG_CELL);
    const cy0 = Math.floor(minY / CLASH_SEG_CELL);
    const cy1 = Math.floor(maxY / CLASH_SEG_CELL);
    for (let cx = cx0; cx <= cx1; cx += 1) {
      const column = segGrid.get(cx);
      if (column === undefined) continue;
      for (let cy = cy0; cy <= cy1; cy += 1) {
        const bucket = column.get(cy);
        if (bucket === undefined) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const oi = bucket[bi];
          if (stamp[oi] === token) continue;
          stamp[oi] = token;
          if (otherMaxX[oi] < minX || otherMinX[oi] > maxX
            || otherMaxY[oi] < minY || otherMinY[oi] > maxY) continue;
          const c = otherPoints[otherStarts[oi]];
          const d = otherPoints[otherStarts[oi] + 1];
          if (!referenceProperCross(a, b, c, d)) continue;
          const mx = (a.x + b.x + c.x + d.x) / 4;
          const my = (a.y + b.y + c.y + d.y) / 4;
          if (shared !== null && referenceNearSharedPoint(mx, my, shared)) continue;
          penalty += CLASH_CROSS;
        }
      }
    }
  }
  other.segToken = token;
  return penalty;
}

// --- profile assembly and grid-access counting -----------------------------

function buildProfiles(selfSegments, otherSegments, countGets) {
  const self = probe.makeClashProfile(selfSegments);
  probe.ensureClashPoints(self);
  probe.ensureClashSegments(self);
  const other = probe.makeClashProfile(otherSegments);
  probe.ensureClashPoints(other);
  probe.ensureClashIndex(other);
  let shared = null;
  for (const p of self.ends) {
    for (const q of other.ends) {
      if (Math.hypot(p.x - q.x, p.y - q.y) < 0.5) {
        if (shared === null) shared = [];
        shared.push(p);
      }
    }
  }
  const counts = { pointGets: 0, segGets: 0 };
  if (countGets) {
    for (const key of ["pointGrid", "segGrid"]) {
      const grid = other[key];
      const counter = key === "pointGrid" ? "pointGets" : "segGets";
      other[key] = {
        get(cellX) {
          counts[counter] += 1;
          return grid.get(cellX);
        },
      };
    }
  }
  return { self, other, shared, counts };
}

function runPair(selfSegments, otherSegments, impl, countGets = false) {
  const { self, other, shared, counts } = buildProfiles(selfSegments, otherSegments, countGets);
  const penalty = impl(self, other, shared);
  return { penalty, ...counts };
}

function runCandidate(selfSegments, otherSegments, countGets = false) {
  return runPair(selfSegments, otherSegments, probe.clashWithProfile, countGets);
}

function runReference(selfSegments, otherSegments, countGets = false) {
  return runPair(selfSegments, otherSegments, referenceClashWithProfile, countGets);
}

// --- synthetic segment helpers ---------------------------------------------

const line = (x0, y0, x1, y1) => ({ type: "line", p0: { x: x0, y: y0 }, p1: { x: x1, y: y1 } });
const cubic = (x0, y0, x1, y1, x2, y2, x3, y3) => ({
  type: "cubic",
  p0: { x: x0, y: y0 },
  p1: { x: x1, y: y1 },
  p2: { x: x2, y: y2 },
  p3: { x: x3, y: y3 },
});

function assertMatchesReference(label, selfSegments, otherSegments) {
  const candidate = runCandidate(selfSegments, otherSegments);
  const reference = runReference(selfSegments, otherSegments);
  assert.equal(candidate.penalty, reference.penalty, `${label}: penalty must match the full scan`);
  return candidate.penalty;
}

// --- fixed cases -----------------------------------------------------------

// Two long, L-shaped routes whose padded bounds overlap only in a far corner:
// every sampled self point and every self piece lies outside the other
// route's padded bounds, so the exact scan must not probe the other grids.
const longSelf = [line(0, 0, 4000, 0), line(4000, 0, 4000, 1000)];
const longOther = [line(100, 300, 3990, 300), line(3990, 300, 3990, 900)];

test("long partially-overlapping routes match the full scan and skip unrelated grid cells", () => {
  const candidate = runCandidate(longSelf, longOther, true);
  const reference = runReference(longSelf, longOther, true);
  assert.equal(candidate.penalty, reference.penalty, "penalty must match the full scan");
  assert.equal(candidate.penalty, 0);
  // The full scan probes every sampled self point (3 x-cursor lookups each)
  // and hundreds of segment-grid columns; the bounds filter probes none.
  assert.ok(reference.pointGets > 3000, `oracle should probe all points, got ${reference.pointGets}`);
  assert.ok(reference.segGets > 100, `oracle should probe segment cells, got ${reference.segGets}`);
  assert.ok(candidate.pointGets <= 30, `unrelated point cells were probed: ${candidate.pointGets}`);
  assert.ok(candidate.segGets <= 10, `unrelated segment cells were probed: ${candidate.segGets}`);
  assert.ok(candidate.pointGets * 20 < reference.pointGets, "point grid work must drop sharply");
  assert.ok(candidate.segGets * 20 < reference.segGets, "segment grid work must drop sharply");
});

test("shared endpoints, crossings and negative coordinates keep the same penalty", () => {
  // Same start point, then short opposing vertical leads: shared endpoint
  // exclusion and the remaining overlap penalty must be untouched.
  const sharedSelf = [line(0, 0, 200, 0), line(200, 0, 200, 20)];
  const sharedOther = [line(0, 0, 200, 0), line(200, 0, 200, -20)];
  assertMatchesReference("shared endpoint", sharedSelf, sharedOther);

  // Proper crossing in the middle of both routes.
  const crossingSelf = [line(0, 0, 200, 200)];
  const crossingOther = [line(0, 200, 200, 0)];
  const crossing = assertMatchesReference("crossing", crossingSelf, crossingOther);
  assert.ok(crossing >= CLASH_CROSS, "a proper crossing must still be charged");

  // Negative-coordinate twin: every geometric term is shifted by a multiple
  // of the cell sizes, so the penalty must match the positive case too.
  const shift = (segments) => segments.map((segment) => (segment.type === "line"
    ? line(segment.p0.x - 8000, segment.p0.y - 400, segment.p1.x - 8000, segment.p1.y - 400)
    : cubic(
      segment.p0.x - 8000, segment.p0.y - 400, segment.p1.x - 8000, segment.p1.y - 400,
      segment.p2.x - 8000, segment.p2.y - 400, segment.p3.x - 8000, segment.p3.y - 400,
    )));
  const negative = assertMatchesReference("negative shift", shift(longSelf), shift(longOther));
  assert.equal(negative, 0);
  const negativeCrossing = assertMatchesReference("negative crossing", shift(crossingSelf), shift(crossingOther));
  assert.equal(negativeCrossing, crossing);
});

test("points just inside and outside the padded bounds are neither over- nor under-skipped", () => {
  const other = [line(0, 0, 40, 0)];
  // other.bounds.left = -2; bounds widened by CLASH_OVERLAP start at -4.2.
  // Slide a parallel self line through the boundary, including exactly on it.
  for (const delta of [-2, -1, -0.000001, 0, 0.000001, 1, 2]) {
    const startX = -2 - CLASH_OVERLAP + delta;
    const self = [line(startX, 1, startX + 40, 1)];
    assertMatchesReference(`boundary delta ${delta}`, self, other);
  }
  // Same boundary on the opposite side and in y (negative coordinates too).
  for (const delta of [-0.000001, 0, 0.000001, 1]) {
    const endX = 42 + CLASH_OVERLAP + delta;
    const self = [line(endX - 40, -1, endX, -1)];
    assertMatchesReference(`right boundary delta ${delta}`, self, other);
  }
  for (const delta of [-1, -0.000001, 0, 0.000001, 1]) {
    const y = 2 + CLASH_OVERLAP + delta;
    const self = [line(-30, y, 70, y)];
    assertMatchesReference(`y boundary delta ${delta}`, self, [line(0, 0, 40, 0)]);
  }
  // The per-column y envelope is tight around the other route's sampled
  // points, so slide a parallel line through its CLASH_OVERLAP boundary too.
  for (const delta of [-1, -0.000001, 0, 0.000001, 1]) {
    for (const sign of [-1, 1]) {
      const y = sign * CLASH_OVERLAP + delta;
      const self = [line(-30, y, 70, y)];
      assertMatchesReference(`envelope boundary ${sign} delta ${delta}`, self, other);
    }
  }
});

test("points in the column just beyond the other route's last column still match", () => {
  // other's last sampled point is at x=707 (cell 176); a self point at x=708
  // sits in cell 177, one column past its maximum, yet is still within
  // CLASH_OVERLAP and must be looked up. The envelope needs one column of
  // padding on each side to see it.
  const other = [line(0, 0, 707, 0)];
  const self = [line(708, 0, 708, 40)];
  const candidate = runCandidate(self, other, true);
  const reference = runReference(self, other, true);
  assert.equal(candidate.penalty, reference.penalty);
  assert.ok(candidate.penalty > 0, "a point one column past maxCx within CLASH_OVERLAP must still count");
});

test("column envelope narrows diagonal overlap without changing the penalty", () => {
  const diagonal = [line(0, 200, 200, 0)];
  const vertical = [line(100, 0, 100, 200)];
  const candidate = runCandidate(vertical, diagonal, true);
  const reference = runReference(vertical, diagonal, true);
  assert.equal(candidate.penalty, reference.penalty);
  assert.ok(reference.pointGets > 100, `oracle should probe all points, got ${reference.pointGets}`);
  assert.ok(candidate.pointGets * 2 < reference.pointGets, `envelope should cut point-grid probes: ${candidate.pointGets} vs ${reference.pointGets}`);
});

test("cubic routes and their control-hull bounds keep the exact crossing penalty", () => {
  // A cubic that arcs away from the other route, and one that crosses it.
  const away = [cubic(0, 0, 80, -120, 160, -120, 240, 0)];
  const other = [line(100, 30, 140, 30)];
  assertMatchesReference("cubic away", away, other);

  const arc = [cubic(0, 0, 80, -120, 160, -120, 240, 0)];
  const crossing = [line(120, -100, 120, 40)];
  assertMatchesReference("cubic crossing", arc, crossing);
});

// --- deterministic randomized differential cases ---------------------------

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function randomRoute(rand, originX, originY, maxSegments) {
  const segments = [];
  let x = originX;
  let y = originY;
  const count = 1 + Math.floor(rand() * maxSegments);
  for (let index = 0; index < count; index += 1) {
    const dx = (rand() - 0.5) * 260;
    const dy = (rand() - 0.5) * 260;
    const nx = x + dx;
    const ny = y + dy;
    if (rand() < 0.55) {
      segments.push(line(x, y, nx, ny));
    } else {
      const bend = (rand() - 0.5) * 120;
      segments.push(cubic(
        x, y,
        x + dx * 0.33, y + bend,
        x + dx * 0.66, ny + bend,
        nx, ny,
      ));
    }
    x = nx;
    y = ny;
  }
  return segments;
}

test("random synthetic route pairs keep the exact full-scan penalty", () => {
  for (let seed = 1; seed <= 160; seed += 1) {
    const rand = makeRandom(seed);
    const negative = rand() < 0.5;
    const offsetX = negative ? -8000 - Math.floor(rand() * 400) : Math.floor(rand() * 400);
    const offsetY = negative ? -400 - Math.floor(rand() * 200) : Math.floor(rand() * 200);
    const self = randomRoute(rand, offsetX + (rand() - 0.5) * 80, offsetY + (rand() - 0.5) * 80, 3);
    // Half the pairs start from the same neighbourhood so shared endpoints
    // and near-endpoint exclusions are exercised too.
    const other = rand() < 0.5
      ? randomRoute(rand, self[0].p0.x + (rand() - 0.5) * 0.8, self[0].p0.y + (rand() - 0.5) * 0.8, 3)
      : randomRoute(rand, offsetX + (rand() - 0.5) * 500, offsetY + (rand() - 0.5) * 500, 3);
    assertMatchesReference(`random pair seed ${seed}`, self, other);
  }
});
