import test from "node:test";
import assert from "node:assert/strict";
import { netProfile, netConflict, netBounds, NET_CLEARANCE } from "../../src/vari_ai/app/static/net-geometry.mjs";

const pt = (x, y) => ({ x, y });
const line = (p0, p1) => ({ type: "line", p0, p1 });
const cubic = (p0, p1, p2, p3) => ({ type: "cubic", p0, p1, p2, p3 });
const lerp = (a, b, t) => pt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
const conflict = (a, b) => netConflict(netProfile(a), netProfile(b));

/** de Casteljau split: returns the two cubics that make up seg. */
const splitCubic = (seg, t = 0.5) => {
  const a = lerp(seg.p0, seg.p1, t);
  const b = lerp(seg.p1, seg.p2, t);
  const c = lerp(seg.p2, seg.p3, t);
  const d = lerp(a, b, t);
  const e = lerp(b, c, t);
  const m = lerp(d, e, t);
  return [cubic(seg.p0, a, d, m), cubic(m, e, c, seg.p3)];
};

// ---- same drawn line: overlap (any length, direction, partial, slanted) ----

test("geometry: fresh module exposes the agreed interface", () => {
  assert.equal(typeof netProfile, "function");
  assert.equal(typeof netConflict, "function");
  assert.equal(typeof netBounds, "function");
  assert.ok(NET_CLEARANCE >= 2, "stroke centre spacing constant is exported");
});

test("geometry: full reverse overlap is detected at the middle of the interval", () => {
  const c = conflict([line(pt(0, 0), pt(100, 0))], [line(pt(100, 0), pt(0, 0))]);
  assert.equal(c?.kind, "overlap");
  assert.ok(Math.abs(c.x - 50) < 0.2 && Math.abs(c.y) < 0.2, "overlap point");
});

test("geometry: partial overlap uses the shared projection interval", () => {
  const c = conflict([line(pt(0, 0), pt(100, 0))], [line(pt(80, 0), pt(200, 0))]);
  assert.equal(c?.kind, "overlap");
  assert.ok(Math.abs(c.x - 90) < 0.2 && Math.abs(c.y) < 0.2, "overlap point");
});

test("geometry: slanted partial overlap is detected", () => {
  const c = conflict([line(pt(0, 0), pt(100, 100))], [line(pt(60, 60), pt(160, 160))]);
  assert.equal(c?.kind, "overlap");
  assert.ok(Math.abs(c.x - 80) < 0.5 && Math.abs(c.y - 80) < 0.5, "overlap point");
});

test("geometry: a sub-pixel overlap after 0.1 drawing rounding is still an overlap", () => {
  const c = conflict([line(pt(0, 0), pt(100, 0))], [line(pt(99.9, 0), pt(140, 0))]);
  assert.equal(c?.kind, "overlap");
  assert.ok(Math.abs(c.y) < 0.2);
});

test("geometry: rounded coordinates are compared, not raw ones", () => {
  // Raw y offset 0.08 rounds both lines onto y = 0.1, so they coincide. 0.08 is
  // inside the 0.05 half step, so expect the exact drawn line to be shared.
  const a = [line(pt(0, 0), pt(100, 0))];
  const b = [line(pt(20.04, 0.04), pt(59.96, -0.04))];
  const c = conflict(a, b);
  assert.equal(c?.kind, "overlap");
  assert.ok(Math.abs(c.y) < 0.05, "conflict sits on the drawn line");
});

test("geometry: collinear segments with a gap are not an overlap", () => {
  assert.equal(conflict([line(pt(0, 0), pt(40, 0))], [line(pt(60, 0), pt(100, 0))]), null);
});

test("geometry: collinear segments that only share an endpoint touch", () => {
  const c = conflict([line(pt(0, 0), pt(50, 0))], [line(pt(50, 0), pt(90, 0))]);
  assert.equal(c?.kind, "touch");
});

test("geometry: identical cubics overlap", () => {
  const curve = cubic(pt(0, 0), pt(30, 40), pt(70, 40), pt(100, 0));
  const c = conflict([curve], [curve]);
  assert.equal(c?.kind, "overlap");
  assert.ok(Number.isFinite(c.x) && Number.isFinite(c.y));
});

test("geometry: a shared sub-curve of the same cubic overlaps even with another parameterisation", () => {
  const full = cubic(pt(0, 0), pt(30, 40), pt(70, 40), pt(100, 0));
  const [left, right] = splitCubic(full, 0.5);
  assert.equal(conflict([full], [left])?.kind, "overlap");
  assert.equal(conflict([full], [right])?.kind, "overlap");
  const halves = conflict([left], [right]);
  assert.equal(halves?.kind, "touch", "the two halves only meet at the split point");
  assert.ok(Math.abs(halves.x - 50) < 0.5 && Math.abs(halves.y - 30) < 0.5);
});

test("geometry: a straight cubic and a line on the same drawn path overlap", () => {
  const flat = cubic(pt(0, 0), pt(20, 0), pt(80, 0), pt(100, 0));
  const c = conflict([flat], [line(pt(10, 0), pt(90, 0))]);
  assert.equal(c?.kind, "overlap");
});

// ---- crossings are allowed ----

test("geometry: orthogonal interior crossing passes", () => {
  assert.equal(conflict([line(pt(0, 100), pt(200, 100))], [line(pt(150, 0), pt(150, 200))]), null);
});

test("geometry: slanted interior crossing passes", () => {
  assert.equal(conflict([line(pt(0, 0), pt(100, 100))], [line(pt(0, 100), pt(100, 0))]), null);
});

test("geometry: true crossing at a polyline joint passes", () => {
  const zig = [line(pt(0, 0), pt(50, 50)), line(pt(50, 50), pt(100, 0))];
  assert.equal(conflict(zig, [line(pt(50, -10), pt(50, 60))]), null);
});

test("geometry: an S curve crossing a line three times passes", () => {
  const wave = cubic(pt(0, 0), pt(40, 100), pt(60, -100), pt(100, 0));
  assert.equal(conflict([wave], [line(pt(-20, 20), pt(120, 20))]), null);
});

test("geometry: crossings close to an interior end still pass", () => {
  assert.equal(conflict([line(pt(0, 0), pt(100, 0))], [line(pt(98, -20), pt(98, 20))]), null);
});

test("geometry: a non-parallel near miss 1 px away is not a clearance conflict", () => {
  assert.equal(conflict([line(pt(0, 0), pt(100, 0))], [line(pt(50, 20), pt(55, 1))]), null);
});

// ---- stroke spacing (parallel runs closer than 2 px) ----

test("geometry: parallel strokes closer than 2 px are a clearance conflict", () => {
  const c = conflict([line(pt(10, 0), pt(10, 100))], [line(pt(11.5, 0), pt(11.5, 100))]);
  assert.equal(c?.kind, "clearance");
  assert.ok(Math.abs(c.x - 10) < 0.5 && Math.abs(c.y - 50) < 1, "reported in the shared run");
});

test("geometry: parallel strokes exactly 2 px apart are allowed", () => {
  assert.equal(conflict([line(pt(10, 0), pt(10, 100))], [line(pt(12, 0), pt(12, 100))]), null);
});

test("geometry: a 0.1 px parallel offset after rounding is a clearance conflict", () => {
  const c = conflict([line(pt(0, 0), pt(100, 0))], [line(pt(0, 0.1), pt(100, 0.1))]);
  assert.ok(c, "sub-pixel parallel spacing is rejected");
  assert.ok(["clearance", "touch"].includes(c.kind));
});

test("geometry: a very short parallel run does not count as clearance", () => {
  assert.equal(conflict([line(pt(10, 0), pt(10, 100))], [line(pt(11.5, 60), pt(11.5, 60.5))]), null);
});

test("geometry: parallel curved strokes 1 px apart conflict but 3 px apart pass", () => {
  const base = cubic(pt(0, 0), pt(30, 0), pt(70, 5), pt(100, 5));
  const shifted = (dy) => cubic(pt(0, dy), pt(30, dy), pt(70, 5 + dy), pt(100, 5 + dy));
  assert.equal(conflict([base], [shifted(1)])?.kind, "clearance");
  assert.equal(conflict([base], [shifted(3)]), null);
});

// ---- touches / tangency / T junctions ----

test("geometry: an endpoint T junction touches", () => {
  const c = conflict([line(pt(0, 0), pt(100, 0))], [line(pt(50, 0), pt(50, 100))]);
  assert.equal(c?.kind, "touch");
});

test("geometry: two endpoints that meet touch", () => {
  const c = conflict([line(pt(0, 0), pt(100, 0))], [line(pt(100, 0), pt(200, 100))]);
  assert.equal(c?.kind, "touch");
});

test("geometry: a curve tangent to a line is rejected, not treated as a crossing", () => {
  const kiss = cubic(pt(-10, 2), pt(-3, -1), pt(3, 0), pt(10, 1));
  const c = conflict([kiss], [line(pt(-20, 0), pt(20, 0))]);
  assert.ok(c, "tangency is a conflict");
  assert.ok(Number.isFinite(c.x) && Number.isFinite(c.y));
  assert.ok(["touch", "overlap", "clearance"].includes(c.kind), "tangency is classified");
});

// ---- degenerate input ----

test("geometry: degenerate segments never create false conflicts", () => {
  const dots = [line(pt(10, 10), pt(10, 10)), cubic(pt(30, 30), pt(30, 30), pt(30, 30), pt(30, 30))];
  assert.equal(conflict(dots, [line(pt(0, 50), pt(100, 50))]), null);
  const bounds = netBounds(netProfile(dots));
  assert.ok(Number.isFinite(bounds.left) && Number.isFinite(bounds.bottom), "degenerate bounds stay finite");
});

test("geometry: degenerate segments mixed with real geometry do not break checks", () => {
  const mixed = [line(pt(0, 0), pt(0, 0)), line(pt(0, 0), pt(100, 0))];
  assert.equal(conflict(mixed, [line(pt(20, 0), pt(60, 0))])?.kind, "overlap");
});

test("geometry: a cubic that backtracks onto itself is not dropped as degenerate", () => {
  const back = cubic(pt(0, 0), pt(30, 0), pt(30, 0), pt(0, 0));
  assert.equal(conflict([back], [line(pt(10, 0), pt(20, 0))])?.kind, "overlap");
});

// ---- bounds and profile hygiene ----

test("geometry: netBounds reports the 0.1 px drawn box", () => {
  const b = netBounds(netProfile([line(pt(0.04, 5.06), pt(10.04, 5.06))]));
  assert.equal(b.left, 0);
  assert.equal(b.top, 5.1);
  assert.equal(b.right, 10);
  assert.equal(b.bottom, 5.1);
});

test("geometry: netBounds follows curved geometry instead of the control hull", () => {
  const b = netBounds(netProfile([cubic(pt(0, 0), pt(0, 100), pt(100, 100), pt(100, 0))]));
  assert.ok(Math.abs(b.left) < 0.05 && Math.abs(b.right - 100) < 0.05);
  assert.ok(Math.abs(b.top) < 0.05, "top stays on the drawing grid");
  assert.ok(b.bottom > 74.9 && b.bottom < 75.1, "arc bottom is the flattened curve, not 100");
});

test("geometry: an empty segment list is safe", () => {
  const profile = netProfile([]);
  assert.equal(netBounds(profile).left, 0);
  assert.equal(netConflict(profile, netProfile([line(pt(0, 0), pt(10, 0))])), null);
});

test("geometry: conflict detection is symmetric and profiles are reusable", () => {
  const a = [line(pt(0, 0), pt(100, 0))];
  const b = [line(pt(40, 0), pt(60, 0))];
  const snapshot = JSON.stringify([a, b]);
  const pa = netProfile(a);
  const pb = netProfile(b);
  const first = netConflict(pa, pb);
  const swapped = netConflict(pb, pa);
  assert.equal(first.kind, swapped.kind);
  assert.ok(Math.abs(first.x - swapped.x) < 0.2);
  assert.deepEqual(netConflict(pa, pb), first, "repeat calls are stable");
  assert.equal(JSON.stringify([a, b]), snapshot, "input segments are never mutated");
});

test("geometry: the far-away fast path does not touch geometry", () => {
  assert.equal(conflict([line(pt(0, 0), pt(100, 0))], [line(pt(1000, 500), pt(1100, 500))]), null);
});

// ---- crossing angles: subdivision or nearby chords must never reject them ----

test("geometry: true crossings pass at every angle from 1 to 90 degrees", () => {
  const horizontal = [line(pt(-50, 0), pt(50, 0))];
  for (const degrees of [1, 2, 5, 10, 15, 30, 45, 60, 75, 89, 90]) {
    const radians = (degrees * Math.PI) / 180;
    const dx = Math.cos(radians) * 50;
    const dy = Math.sin(radians) * 50;
    const tilted = [line(pt(-dx, -dy), pt(dx, dy))];
    assert.equal(conflict(horizontal, tilted), null, `crossing at ${degrees} degrees`);
  }
});

test("geometry: a curved path crossing a line at an angle still passes", () => {
  const diagonal = cubic(pt(0, 0), pt(30, 20), pt(70, 80), pt(100, 100));
  assert.equal(conflict([diagonal], [line(pt(-10, 50), pt(110, 50))]), null);
});

// ---- 0.1 px grid: no overlap length threshold ----

test("geometry: the smallest slanted overlap on the 0.1 grid is an overlap", () => {
  const c = conflict([line(pt(0, 0), pt(10, 10))], [line(pt(9.9, 9.9), pt(20, 20))]);
  assert.equal(c?.kind, "overlap");
});

// ---- clearance coverage uses the actual below-2 px sub-run ----

test("geometry: a slowly converging pair reports the run where it is under 2 px", () => {
  const c = conflict([line(pt(0, 0), pt(100, 0))], [line(pt(0, 2.5), pt(100, 1))]);
  assert.equal(c?.kind, "clearance");
  assert.ok(c.x > 40, "conflict sits where the strokes are closer than 2 px");
});

test("geometry: a pair that only approaches 2 px at one end does not claim a long run", () => {
  const c = conflict([line(pt(0, 0), pt(100, 0))], [line(pt(0, 1.9), pt(100, 2.5))]);
  assert.ok(c, "the 1.9 px end is still a conflict");
  assert.ok(c.kind === "clearance" || c.kind === "touch");
});

// ---- bounded work: long lines, huge coordinates, subdivision cap ----

test("geometry: very long slanted lines and huge coordinates stay bounded", () => {
  const diagonal = line(pt(-1e6, -1e6), pt(1e6, 1e6));
  assert.equal(conflict([diagonal], [line(pt(10, 10), pt(20, 20))])?.kind, "overlap");
  assert.equal(conflict([diagonal], [line(pt(-1e6, 1e6), pt(1e6, -1e6))]), null);
  const far = line(pt(1e9, 1e9), pt(1e9 + 10, 1e9));
  const nearOne = line(pt(1e9, 1e9 + 1.5), pt(1e9 + 10, 1e9 + 1.5));
  assert.ok(conflict([far], [nearOne]), "coordinates outside the hash range still compare");
});

test("geometry: adaptive subdivision has a hard piece-count bound", () => {
  const wild = cubic(pt(-1e5, -1e5), pt(1e5, 2e5), pt(-1e5, 2e5), pt(1e5, -1e5));
  const profile = netProfile([wild]);
  assert.ok(profile.pieces.length > 0);
  assert.ok(profile.pieces.length <= 4097, "subdivision is bounded, not exponential");
  const b = netBounds(profile);
  assert.ok(Number.isFinite(b.left) && Number.isFinite(b.bottom));
});

test("geometry: many long parallel lines do not explode when compared pairwise", () => {
  const routes = [];
  for (let k = 0; k < 12; k += 1) {
    routes.push(netProfile([line(pt(-5000, k * 3 + 10), pt(5000, k * 3 + 10))]));
  }
  const close = netProfile([line(pt(-5000, 11.5), pt(5000, 11.5))]);
  assert.equal(netConflict(routes[0], routes[1]), null, "3 px spacing is allowed");
  assert.equal(netConflict(routes[0], close)?.kind, "clearance");
});

test("geometry: the same cubic drawn backwards still overlaps", () => {
  const forward = cubic(pt(0, 0), pt(30, 40), pt(70, 40), pt(100, 0));
  const backward = cubic(pt(100, 0), pt(70, 40), pt(30, 40), pt(0, 0));
  assert.equal(conflict([forward], [backward])?.kind, "overlap");
});

test("geometry: two different curves only meeting at an endpoint touch", () => {
  const a = cubic(pt(0, 0), pt(20, 30), pt(30, 30), pt(50, 0));
  const b = cubic(pt(50, 0), pt(70, -30), pt(80, -30), pt(100, 0));
  const c = conflict([a], [b]);
  assert.equal(c?.kind, "touch");
  assert.ok(Math.abs(c.x - 50) < 0.5 && Math.abs(c.y) < 0.5);
});

test("geometry: a subdivided corner arc crossing a line at about 53 degrees passes", () => {
  // Rounded corner used by the router: horizontal tangent meeting a vertical one.
  const bend = 20;
  const arc = cubic(pt(-bend, 0), pt(-bend / 3, 0), pt(0, bend / 3), pt(0, bend));
  assert.equal(conflict([arc], [line(pt(-50, 10), pt(50, 10))]), null);
});
