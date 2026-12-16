import test from "node:test";
import assert from "node:assert/strict";
import { edgeAnchors, styledRoute, insertWaypoint } from "../../src/vari_ai/app/static/edge-path.mjs";
import { sampleRoute } from "../../src/vari_ai/app/static/routing.mjs";

// Segment constructors matching the routing.mjs wire format:
// line:  { type:"line",  p0, p1 }
// cubic: { type:"cubic", p0, p1, p2, p3 }
const pt = (x, y) => ({ x, y });
const line = (p0, p1) => ({ type: "line", p0, p1 });
const cubic = (p0, p1, p2, p3) => ({ type: "cubic", p0, p1, p2, p3 });

const near = (a, b, eps = 1e-6) => Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;

/** Perpendicular distance from point p to segment a-b (clamped projection). */
function distToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 1e-9 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = a.x + dx * t;
  const qy = a.y + dy * t;
  return Math.hypot(p.x - qx, p.y - qy);
}

/** Evaluate a cubic Bezier at parameter t (same Bernstein form as routing). */
function cubicAt(seg, t) {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return {
    x: a * seg.p0.x + b * seg.p1.x + c * seg.p2.x + d * seg.p3.x,
    y: a * seg.p0.y + b * seg.p1.y + c * seg.p2.y + d * seg.p3.y,
  };
}

/** Minimal route-like object. Geometry reads segments; metadata mirrors planEdgeRoutes. */
function makeRoute(segments, opts = {}) {
  const fromVariable = opts.fromVariable ?? true;
  const port = opts.port ?? (fromVariable ? segments[segments.length - 1].p1 ?? segments[segments.length - 1].p3 : segments[0].p0);
  return {
    fromVariable,
    side: opts.side ?? (fromVariable ? "inputs" : "outputs"),
    index: opts.index ?? 0,
    total: opts.total ?? 1,
    port,
    variable: opts.variable ?? { name: "v", x: 0, y: 90, w: 40, h: 20 },
    module: opts.module ?? { name: "m", x: 200, y: 80, w: 60, h: 40 },
    segments,
  };
}

const straightInput = () => makeRoute([line(pt(40, 100), pt(200, 100))], {
  fromVariable: true, port: pt(200, 100),
  variable: { name: "v", x: 0, y: 90, w: 40, h: 20 },
  module: { name: "m", x: 200, y: 80, w: 60, h: 40 },
});

// ---------------------------------------------------------------------------
// edgeAnchors
// ---------------------------------------------------------------------------

test("edgeAnchors: start/end follow actual segment ends, middle is arc midpoint", () => {
  const route = straightInput();
  const a = edgeAnchors(route);
  assert.ok(a);
  assert.deepEqual(a.start, pt(40, 100));
  assert.deepEqual(a.end, pt(200, 100));
  assert.deepEqual(a.middle, pt(120, 100));
});

test("edgeAnchors: end of a cubic route is p3, start is first p0", () => {
  const seg = cubic(pt(0, 0), pt(30, 40), pt(70, 40), pt(100, 0));
  const route = makeRoute([seg], { fromVariable: true, port: pt(100, 0) });
  const a = edgeAnchors(route);
  assert.deepEqual(a.start, pt(0, 0));
  assert.deepEqual(a.end, pt(100, 0));
  // Symmetric arch: arc midpoint is the t=0.5 crown and lies on the curve.
  assert.ok(near(a.middle, pt(50, 30), 2), `middle ${JSON.stringify(a.middle)} should be on the arch`);
  const onCurve = cubicAt(seg, 0.5);
  assert.ok(near(a.middle, onCurve, 2));
});

test("edgeAnchors: middle of a polyline is the half-arc corner and stays on the path", () => {
  const route = makeRoute([line(pt(0, 0), pt(100, 0)), line(pt(100, 0), pt(100, 100))], { port: pt(100, 100) });
  const a = edgeAnchors(route);
  assert.deepEqual(a.start, pt(0, 0));
  assert.deepEqual(a.end, pt(100, 100));
  assert.ok(near(a.middle, pt(100, 0)), `middle ${JSON.stringify(a.middle)} should be the corner`);
});

test("edgeAnchors: reverse (right-to-left) and output direction keep path order", () => {
  const rev = makeRoute([line(pt(200, 100), pt(40, 100))], { fromVariable: true, port: pt(40, 100) });
  const ar = edgeAnchors(rev);
  assert.deepEqual(ar.start, pt(200, 100));
  assert.deepEqual(ar.end, pt(40, 100));
  assert.deepEqual(ar.middle, pt(120, 100));

  const out = makeRoute([line(pt(100, 100), pt(260, 100))], {
    fromVariable: false, side: "outputs", port: pt(100, 100),
    module: { name: "m", x: 40, y: 80, w: 60, h: 40 },
    variable: { name: "v", x: 260, y: 90, w: 40, h: 20 },
  });
  const ao = edgeAnchors(out);
  assert.deepEqual(ao.start, pt(100, 100));
  assert.deepEqual(ao.end, pt(260, 100));
  assert.deepEqual(ao.middle, pt(180, 100));
});

test("edgeAnchors: near-zero length does not throw and returns finite points", () => {
  const route = makeRoute([line(pt(5, 5), pt(5.0001, 5.0001))], { port: pt(5.0001, 5.0001) });
  const a = edgeAnchors(route);
  assert.ok(a);
  for (const p of [a.start, a.end, a.middle]) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
  }
});

test("edgeAnchors: returned points are copies; mutating them does not touch the route", () => {
  const route = straightInput();
  const a = edgeAnchors(route);
  a.start.x = 999;
  a.middle.y = -999;
  assert.equal(route.segments[0].p0.x, 40);
  assert.equal(route.segments[0].p0.y, 100);
});

// ---------------------------------------------------------------------------
// styledRoute
// ---------------------------------------------------------------------------

test("styledRoute: no style or auto preserves the original route (and its avoidance segments)", () => {
  // A multi-segment "auto" route standing in for an obstacle-avoiding bus path.
  const autoSegs = [
    line(pt(40, 100), pt(120, 100)),
    line(pt(120, 100), pt(120, 40)),
    line(pt(120, 40), pt(200, 40)),
    line(pt(200, 40), pt(200, 100)),
  ];
  const route = makeRoute(autoSegs, { port: pt(200, 100) });
  assert.equal(styledRoute(route, undefined), route);
  assert.equal(styledRoute(route, { mode: "auto", points: [] }), route);
  assert.equal(route.segments, autoSegs);
});

test("styledRoute: manual mode returns a same-shape copy, never mutating route or style", () => {
  const route = straightInput();
  const segSnapshot = JSON.stringify(route.segments);
  const style = { mode: "elbow", points: [pt(120, 40)] };
  const styleSnapshot = JSON.stringify(style);
  const out = styledRoute(route, style);

  assert.notEqual(out, route);
  assert.notEqual(out.segments, route.segments);
  assert.equal(out.fromVariable, route.fromVariable);
  assert.equal(out.port, route.port);
  assert.equal(out.variable, route.variable);
  assert.equal(out.module, route.module);
  assert.equal(out.side, route.side);
  assert.equal(out.index, route.index);
  assert.equal(JSON.stringify(route.segments), segSnapshot);
  assert.equal(JSON.stringify(style), styleSnapshot);
  // Output segment points are independent copies, not shared with route/style.
  out.segments[0].p0.x = -1;
  assert.equal(route.segments[0].p0.x, 40);
});

test("styledRoute: straight is one direct start-to-end line and ignores waypoints", () => {
  const route = straightInput();
  const out = styledRoute(route, { mode: "straight", points: [pt(120, 40), pt(160, 90)] });
  assert.equal(out.segments.length, 1);
  const s = out.segments[0];
  assert.equal(s.type, "line");
  assert.ok(near(s.p0, pt(40, 100)));
  assert.ok(near(s.p1, pt(200, 100)));
});

test("styledRoute: elbow is orthogonal, passes through every point, and keeps endpoints", () => {
  const route = makeRoute([line(pt(0, 0), pt(300, 0))], {
    port: pt(300, 0),
    variable: { name: "v", x: -40, y: -10, w: 40, h: 20 },
    module: { name: "m", x: 300, y: -20, w: 60, h: 40 },
  });
  const points = [pt(100, 80), pt(200, 80)];
  const out = styledRoute(route, { mode: "elbow", points });
  const segs = out.segments;

  assert.ok(segs.length >= 5);
  for (const s of segs) {
    assert.equal(s.type, "line");
    const dx = Math.abs(s.p1.x - s.p0.x);
    const dy = Math.abs(s.p1.y - s.p0.y);
    assert.ok(dx < 1e-6 || dy < 1e-6, `segment not orthogonal: ${JSON.stringify(s)}`);
  }
  assert.ok(near(segs[0].p0, pt(0, 0)));
  assert.ok(near(segs[segs.length - 1].p1, pt(300, 0)));
  for (const p of points) {
    const isJunction = segs.some((s) => near(s.p1, p)) || segs.some((s) => near(s.p0, p));
    assert.ok(isJunction, `elbow must pass through waypoint ${JSON.stringify(p)}`);
  }
});

test("styledRoute: elbow retains an aligned (collinear) dragged point as a bend junction", () => {
  const route = makeRoute([line(pt(0, 0), pt(100, 0))], { port: pt(100, 0) });
  const out = styledRoute(route, { mode: "elbow", points: [pt(50, 0)] });
  const segs = out.segments;
  // The aligned waypoint must not be collapsed away: path is split at (50,0).
  assert.ok(segs.length >= 2);
  assert.ok(segs.some((s) => near(s.p1, pt(50, 0)) || near(s.p0, pt(50, 0))));
  assert.ok(near(segs[0].p0, pt(0, 0)));
  assert.ok(near(segs[segs.length - 1].p1, pt(100, 0)));
});

test("styledRoute: elbow works in reverse and for output (module->variable) edges", () => {
  const rev = makeRoute([line(pt(200, 100), pt(40, 100))], { fromVariable: true, port: pt(40, 100) });
  const out = styledRoute(rev, { mode: "elbow", points: [pt(120, 40)] });
  const segs = out.segments;
  assert.ok(near(segs[0].p0, pt(200, 100)));
  assert.ok(near(segs[segs.length - 1].p1, pt(40, 100)));
  for (const s of segs) {
    const dx = Math.abs(s.p1.x - s.p0.x), dy = Math.abs(s.p1.y - s.p0.y);
    assert.ok(dx < 1e-6 || dy < 1e-6);
  }
  assert.ok(segs.some((s) => near(s.p1, pt(120, 40)) || near(s.p0, pt(120, 40))));

  const output = makeRoute([line(pt(100, 100), pt(260, 100))], {
    fromVariable: false, side: "outputs", port: pt(100, 100),
    module: { name: "m", x: 40, y: 80, w: 60, h: 40 },
    variable: { name: "v", x: 260, y: 90, w: 40, h: 20 },
  });
  const oo = styledRoute(output, { mode: "elbow", points: [pt(180, 60)] });
  assert.ok(near(oo.segments[0].p0, pt(100, 100)));
  assert.ok(near(oo.segments[oo.segments.length - 1].p1, pt(260, 100)));
});

test("styledRoute: curve is a smooth path through all points with endpoints fixed", () => {
  const route = makeRoute([line(pt(0, 0), pt(300, 0))], { port: pt(300, 0) });
  const points = [pt(100, 80), pt(200, 80)];
  const out = styledRoute(route, { mode: "curve", points });
  const segs = out.segments;
  assert.ok(segs.length >= 3);
  assert.ok(segs.every((s) => s.type === "cubic"));
  assert.ok(near(segs[0].p0, pt(0, 0)));
  assert.ok(near(segs[segs.length - 1].p3, pt(300, 0)));
  for (const p of points) {
    const isJunction = segs.some((s) => near(s.p3, p)) || segs.some((s) => near(s.p0, p));
    assert.ok(isJunction, `curve must pass through ${JSON.stringify(p)}`);
  }
});

test("styledRoute: near-zero and degenerate inputs stay finite", () => {
  const route = makeRoute([line(pt(5, 5), pt(5.0001, 5.0001))], { port: pt(5.0001, 5.0001) });
  for (const mode of ["straight", "elbow", "curve"]) {
    const out = styledRoute(route, { mode, points: [] });
    assert.ok(Array.isArray(out.segments) && out.segments.length >= 1, mode);
    for (const s of out.segments) {
      for (const p of [s.p0, s.p1, s.p2, s.p3].filter(Boolean)) {
        assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `${mode} finite`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// insertWaypoint
// ---------------------------------------------------------------------------

test("insertWaypoint: first point on an undefined (auto) style creates an elbow at the projection", () => {
  const route = straightInput();
  const res = insertWaypoint(route, undefined, pt(120, 100));
  assert.ok(res);
  assert.equal(res.mode, "elbow");
  assert.equal(res.points.length, 1);
  assert.ok(near(res.points[0], pt(120, 100)));
  // route is not mutated
  assert.equal(route.segments.length, 1);
  assert.deepEqual(route.segments[0].p1, pt(200, 100));
});

test("insertWaypoint: auto and straight modes switch to elbow; elbow stays elbow", () => {
  const route = straightInput();
  assert.equal(insertWaypoint(route, { mode: "auto", points: [] }, pt(120, 100)).mode, "elbow");
  assert.equal(insertWaypoint(route, { mode: "straight", points: [] }, pt(120, 100)).mode, "elbow");

  const elbow = { mode: "elbow", points: [pt(120, 40)] };
  const drawn = styledRoute(route, elbow);
  const res = insertWaypoint(drawn, elbow, pt(160, 100));
  assert.equal(res.mode, "elbow");
});

test("insertWaypoint: snaps a nearby click onto the nearest route position", () => {
  const base = makeRoute([line(pt(0, 0), pt(300, 0))], { port: pt(300, 0) });
  const style = { mode: "elbow", points: [pt(100, 80), pt(200, 80)] };
  const drawn = styledRoute(base, style);
  // Click 6 units above the top horizontal run (y=80); should snap to y=80.
  const res = insertWaypoint(drawn, style, pt(150, 86));
  assert.equal(res.mode, "elbow");
  const added = res.points.find((p) => p.x > 140 && p.x < 160);
  assert.ok(added, "a point near x=150 was added");
  assert.ok(Math.abs(added.y - 80) <= 1.5, `snapped y should be ~80, got ${added.y}`);
});

test("insertWaypoint: multiple manual points insert at the sorted arc index, not append", () => {
  const base = makeRoute([line(pt(0, 0), pt(300, 0))], {
    port: pt(300, 0),
    variable: { name: "v", x: -40, y: -10, w: 40, h: 20 },
    module: { name: "m", x: 300, y: -20, w: 60, h: 40 },
  });
  const style = { mode: "elbow", points: [pt(100, 80), pt(200, 80)] };
  const drawn = styledRoute(base, style);
  const segCount = drawn.segments.length;

  const res = insertWaypoint(drawn, style, pt(150, 80));
  assert.equal(res.mode, "elbow");
  assert.equal(res.points.length, 3);
  assert.ok(near(res.points[0], pt(100, 80)));
  assert.ok(near(res.points[1], pt(150, 80)));
  assert.ok(near(res.points[2], pt(200, 80)));

  // inputs untouched
  assert.equal(style.points.length, 2);
  assert.deepEqual(style.points, [pt(100, 80), pt(200, 80)]);
  assert.equal(drawn.segments.length, segCount);
});

test("insertWaypoint: curve mode is preserved and point is inserted in order", () => {
  const base = makeRoute([line(pt(0, 0), pt(300, 0))], { port: pt(300, 0) });
  const style = { mode: "curve", points: [pt(100, 80)] };
  const drawn = styledRoute(base, style);
  const click = cubicAt(drawn.segments[0], 0.5);

  const res = insertWaypoint(drawn, style, click);
  assert.equal(res.mode, "curve");
  assert.equal(res.points.length, 2);
  // New point lies on the first span (before the existing waypoint), then P1.
  assert.ok(near(res.points[1], pt(100, 80)));
  assert.ok(near(res.points[0], click, 2));
  assert.equal(style.points.length, 1);
});

test("insertWaypoint: net-zero insertion (duplicate or endpoint) adds nothing and does not mutate", () => {
  const base = makeRoute([line(pt(0, 0), pt(300, 0))], { port: pt(300, 0) });
  const style = { mode: "elbow", points: [pt(100, 80), pt(200, 80)] };
  const drawn = styledRoute(base, style);

  // Click exactly on an existing waypoint.
  const dup = insertWaypoint(drawn, style, pt(100, 80));
  assert.equal(dup.points.length, 2);
  assert.equal(dup.mode, "elbow");
  assert.equal(style.points.length, 2);

  // Click at the route start (an endpoint is never stored as a waypoint).
  const atEnd = insertWaypoint(drawn, style, pt(0, 0));
  assert.equal(atEnd.points.length, 2);
  assert.equal(style.points.length, 2);

  // Undefined style + endpoint click: no style is created, no throw.
  const route = straightInput();
  assert.equal(insertWaypoint(route, undefined, pt(40, 100)), undefined);
});

test("insertWaypoint: undefined / non-finite inputs are total and never throw or mutate", () => {
  const route = straightInput();
  const style = { mode: "elbow", points: [pt(120, 40)] };

  assert.doesNotThrow(() => insertWaypoint(route, undefined, undefined));
  assert.equal(insertWaypoint(route, undefined, { x: NaN, y: 100 }), undefined);
  assert.equal(insertWaypoint(undefined, undefined, pt(1, 1)), undefined);

  const bad = insertWaypoint(route, style, { x: Infinity, y: 0 });
  assert.ok(bad);
  assert.equal(bad.mode, "elbow");
  assert.equal(bad.points.length, 1);
  assert.deepEqual(bad.points, [pt(120, 40)]);
  // original style array not mutated
  assert.equal(style.points.length, 1);
});

test("insertWaypoint: successful insert never shares point arrays with the input style", () => {
  const route = straightInput();
  const style = { mode: "straight", points: [] };
  const res = insertWaypoint(route, style, pt(120, 100));
  assert.notEqual(res.points, style.points);
  res.points.push(pt(1, 1));
  assert.equal(style.points.length, 0);
});

test("RED 161: point-less curve is a natural non-collinear Bezier (horizontal and diagonal)", () => {
  // Same horizontal level: a flat Catmull would be the chord; expect a visible arch.
  const hS = pt(40, 100);
  const hE = pt(200, 100);
  const hRoute = makeRoute([line(hS, hE)], {
    fromVariable: true, port: hE,
    variable: { name: "v", x: 0, y: 90, w: 40, h: 20 },
    module: { name: "m", x: 200, y: 80, w: 60, h: 40 },
  });
  const hOut = styledRoute(hRoute, { mode: "curve", points: [] });
  const hSamples = sampleRoute(hOut.segments, 2);
  assert.ok(
    hSamples.some((p) => distToSegment(p, hS, hE) > 1.5),
    "horizontal curve should arc off the straight chord",
  );

  // Diagonal / staggered levels: expect a smooth S, not the collinear chord.
  const dS = pt(40, 100);
  const dE = pt(200, 40);
  const dRoute = makeRoute([line(dS, dE)], {
    fromVariable: true, port: dE,
    variable: { name: "v", x: 0, y: 90, w: 40, h: 20 },
    module: { name: "m", x: 200, y: 20, w: 60, h: 40 },
  });
  const dOut = styledRoute(dRoute, { mode: "curve", points: [] });
  const dSamples = sampleRoute(dOut.segments, 2);
  assert.ok(
    dSamples.some((p) => distToSegment(p, dS, dE) > 1.5),
    "diagonal curve should be an S off the chord",
  );
});

test("RED 161: input elbow ends with a horizontal lead into the port, not a wall vertical", () => {
  // Staggered levels, no manual points: the final approach must be horizontal.
  const s = pt(40, 100);
  const e = pt(200, 40);
  const route = makeRoute([line(s, e)], {
    fromVariable: true, port: e,
    variable: { name: "v", x: 0, y: 90, w: 40, h: 20 },
    module: { name: "m", x: 200, y: 20, w: 60, h: 40 },
  });
  const out = styledRoute(route, { mode: "elbow", points: [] });
  const segs = out.segments;
  const last = segs[segs.length - 1];
  assert.equal(last.type, "line");
  assert.ok(Math.abs(last.p1.y - last.p0.y) < 1e-6, "last segment must be horizontal");
  assert.ok(near(last.p1, e), "last segment ends at the input port");
  assert.ok(
    !(Math.abs(last.p0.x - e.x) < 1e-6 && Math.abs(last.p1.x - e.x) < 1e-6),
    "final run must not be a vertical on the module wall",
  );

  // With multiple manual points: the tail still approaches horizontally.
  const base = makeRoute([line(pt(0, 0), pt(300, 0))], {
    fromVariable: true, port: pt(300, 0),
    variable: { name: "v", x: -40, y: -10, w: 40, h: 20 },
    module: { name: "m", x: 300, y: -20, w: 60, h: 40 },
  });
  const out2 = styledRoute(base, { mode: "elbow", points: [pt(100, 80), pt(200, 80)] });
  const segs2 = out2.segments;
  const last2 = segs2[segs2.length - 1];
  assert.equal(last2.type, "line");
  assert.ok(Math.abs(last2.p1.y - last2.p0.y) < 1e-6, "multi-point last segment horizontal");
  assert.ok(near(last2.p1, pt(300, 0)));
  for (const seg of segs2.slice(-2)) {
    const onWall = Math.abs(seg.p0.x - 300) < 1e-6 && Math.abs(seg.p1.x - 300) < 1e-6;
    assert.ok(!onWall, "tail must not be a vertical on the module wall: " + JSON.stringify(seg));
  }
});

test("RED 165: dragged midpoint detours over without folding back along the same segment", () => {
  // Adjacent collinear segments must not reverse over the same line (the
  // V-up then V-down T-spike from 005ace1). Same-direction collinear splits are
  // an aligned retained bend, so only parallel pairs with negative dot fail.
  const assertNoReverseFoldback = (segs) => {
    for (let k = 0; k + 1 < segs.length; k += 1) {
      const a = segs[k];
      const b = segs[k + 1];
      const ax = a.p1.x - a.p0.x, ay = a.p1.y - a.p0.y;
      const bx = b.p1.x - b.p0.x, by = b.p1.y - b.p0.y;
      if (Math.hypot(ax, ay) < 1e-9 || Math.hypot(bx, by) < 1e-9) continue;
      const cross = ax * by - ay * bx;
      const dot = ax * bx + ay * by;
      assert.ok(
        !(Math.abs(cross) < 1e-6 && dot < -1e-6),
        `adjacent reverse-collinear foldback at seg ${k}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`,
      );
    }
  };
  const assertOrthogonal = (segs) => {
    for (const s of segs) {
      const dx = Math.abs(s.p1.x - s.p0.x);
      const dy = Math.abs(s.p1.y - s.p0.y);
      assert.ok(s.type === "line" && (dx < 1e-6 || dy < 1e-6), "elbow segments are H/V lines");
    }
  };
  const isJunction = (segs, p) => segs.some((s) => near(s.p0, p) || near(s.p1, p));

  // (a) the reported forward input: horizontal wire, midpoint dragged above.
  const s = pt(0, 100), e = pt(200, 100), p = pt(100, 35);
  const route = makeRoute([line(s, e)], {
    fromVariable: true, port: e,
    variable: { name: "v", x: -40, y: 90, w: 40, h: 20 },
    module: { name: "m", x: 200, y: 80, w: 60, h: 40 },
  });
  const segs = styledRoute(route, { mode: "elbow", points: [p] }).segments;
  assertNoReverseFoldback(segs);
  assertOrthogonal(segs);
  assert.ok(Math.abs(segs[0].p1.y - segs[0].p0.y) < 1e-6, "must leave start horizontally");
  const last = segs[segs.length - 1];
  assert.ok(Math.abs(last.p1.y - last.p0.y) < 1e-6, "must enter the input port horizontally");
  assert.ok(near(last.p1, e), "last point is the module port");
  assert.ok(isJunction(segs, p), "route must pass through the dragged point");
  assert.ok(near(segs[0].p0, s), "route starts at the variable anchor");

  // (b) staggered levels, dragged past the endpoint y-range: same no-foldback.
  const s2 = pt(0, 100), e2 = pt(200, 40), p2 = pt(100, 35);
  const route2 = makeRoute([line(s2, e2)], {
    fromVariable: true, port: e2,
    variable: { name: "v", x: -40, y: 90, w: 40, h: 20 },
    module: { name: "m", x: 200, y: 20, w: 60, h: 40 },
  });
  const segs2 = styledRoute(route2, { mode: "elbow", points: [p2] }).segments;
  assertNoReverseFoldback(segs2);
  assertOrthogonal(segs2);
  assert.ok(Math.abs(segs2[0].p1.y - segs2[0].p0.y) < 1e-6, "staggered: horizontal departure");
  const last2 = segs2[segs2.length - 1];
  assert.ok(Math.abs(last2.p1.y - last2.p0.y) < 1e-6, "staggered: horizontal input arrival");
  assert.ok(near(last2.p1, e2), "staggered: ends at the port");
  assert.ok(isJunction(segs2, p2), "staggered: passes through the dragged point");
});

// ---------------------------------------------------------------------------
// RED 180: manual elbow obstacle avoidance (route.obstacles)
// ---------------------------------------------------------------------------
// planEdgeRoutes may attach route.obstacles = { modules, variables } with shared
// refs shaped { name, x, y, w, h }. Manual elbow routes keep every user
// waypoint, both endpoints and the natural first/last direction while avoiding
// other boxes. Straight/curve keep explicit user intent; auto is untouched.

const box = (name, x, y, w, h) => ({ name, x, y, w, h });
const withObstacles = (route, modules = [], variables = []) => ({
  ...route,
  obstacles: { modules, variables },
});
const inputRoute = (start, end, module, variable) =>
  makeRoute([line(start, end)], { fromVariable: true, port: end, module, variable });
const outputRoute = (start, end, module, variable) =>
  makeRoute([line(start, end)], { fromVariable: false, side: 'outputs', port: start, module, variable });

/** True when a line segment enters the strict interior of a box. */
function segmentCrossesBox(seg, b, eps = 1e-6) {
  const minX = Math.min(seg.p0.x, seg.p1.x);
  const maxX = Math.max(seg.p0.x, seg.p1.x);
  const minY = Math.min(seg.p0.y, seg.p1.y);
  const maxY = Math.max(seg.p0.y, seg.p1.y);
  return maxX > b.x + eps && minX < b.x + b.w - eps &&
    maxY > b.y + eps && minY < b.y + b.h - eps;
}

/** Sorted unique names of boxes crossed by any segment. */
function hitNames(segs, boxes) {
  const names = new Set();
  for (const seg of segs) for (const b of boxes) {
    if (segmentCrossesBox(seg, b)) names.add(b.name);
  }
  return [...names].sort();
}

const isVertex = (segs, p) =>
  segs.some((s) => near(s.p0, p, 1e-6) || near(s.p1, p, 1e-6));
const segDir = (s) => [Math.sign(s.p1.x - s.p0.x), Math.sign(s.p1.y - s.p0.y)];

function assertPolyline(segs, label = '') {
  assert.ok(segs.length >= 1, label + ': route needs segments');
  for (const s of segs) {
    assert.equal(s.type, 'line', label + ': elbow must stay a line polyline');
    const dx = Math.abs(s.p1.x - s.p0.x);
    const dy = Math.abs(s.p1.y - s.p0.y);
    assert.ok((dx < 1e-6) !== (dy < 1e-6),
      label + ': segment must be horizontal or vertical: ' + JSON.stringify(s));
  }
  for (let k = 0; k + 1 < segs.length; k += 1) {
    const a = segs[k];
    const b = segs[k + 1];
    const ax = a.p1.x - a.p0.x, ay = a.p1.y - a.p0.y;
    const bx = b.p1.x - b.p0.x, by = b.p1.y - b.p0.y;
    assert.ok(!(Math.abs(ax * by - ay * bx) < 1e-6 && ax * bx + ay * by < -1e-6),
      label + ': reverse-collinear foldback at ' + k);
  }
}

function assertTerminalDirections(out, before, label = '') {
  assert.deepEqual(segDir(out.segments[0]), segDir(before.segments[0]), label + ': first dir');
  assert.deepEqual(
    segDir(out.segments[out.segments.length - 1]),
    segDir(before.segments[before.segments.length - 1]),
    label + ': last dir');
}

test("RED 180: elbow detours around one blocking module; before crosses, after clears, ports kept", () => {
  const start = pt(40, 100);
  const end = pt(300, 100);
  const module = box("m", 300, 80, 60, 40);
  const variable = box("v", 0, 90, 40, 20);
  const base = inputRoute(start, end, module, variable);
  const blocker = box("blocker", 140, 70, 80, 60);
  const style = { mode: "elbow", points: [] };
  const before = styledRoute(base, style);
  assert.deepEqual(hitNames(before.segments, [blocker]), ["blocker"]);
  const route = withObstacles(base, [module, blocker], [variable]);
  const out = styledRoute(route, style);
  assertPolyline(out.segments, "single");
  assertTerminalDirections(out, before, "single");
  assert.ok(near(out.segments[0].p0, start));
  assert.ok(near(out.segments[out.segments.length - 1].p1, end));
  const last = out.segments[out.segments.length - 1];
  assert.ok(Math.abs(last.p1.y - last.p0.y) < 1e-6 && last.p1.x > last.p0.x);
  assert.deepEqual(hitNames(out.segments, [blocker]), []);
  assert.ok(out.segments.some((s) => Math.min(s.p0.y, s.p1.y) < 70 || Math.max(s.p0.y, s.p1.y) > 130));
});

test("RED 180: manual waypoints stay junctions while the span between them is detoured", () => {
  const start = pt(40, 100);
  const end = pt(300, 100);
  const base = inputRoute(start, end, box("m", 300, 80, 60, 40), box("v", 0, 90, 40, 20));
  const style = { mode: "elbow", points: [pt(100, 50), pt(220, 50)] };
  const blocker = box("blocker", 150, 30, 50, 40);
  const before = styledRoute(base, style);
  assert.deepEqual(hitNames(before.segments, [blocker]), ["blocker"]);
  const route = withObstacles(base, [blocker], [base.variable]);
  const styleSnapshot = JSON.stringify(style);
  const out = styledRoute(route, style);
  assertPolyline(out.segments, "waypoints");
  assertTerminalDirections(out, before, "waypoints");
  for (const p of style.points) assert.ok(isVertex(out.segments, p));
  assert.ok(near(out.segments[0].p0, start));
  assert.ok(near(out.segments[out.segments.length - 1].p1, end));
  assert.deepEqual(hitNames(out.segments, [blocker]), []);
  assert.equal(JSON.stringify(style), styleSnapshot);
  assert.equal(out.obstacles, route.obstacles);
});

test("RED 180: two touching adjacent obstacles are bypassed together", () => {
  const start = pt(40, 100);
  const end = pt(420, 100);
  const base = inputRoute(start, end, box("m", 420, 80, 60, 40), box("v", 0, 90, 40, 20));
  const style = { mode: "elbow", points: [] };
  const b1 = box("b1", 120, 80, 70, 40);
  const b2 = box("b2", 190, 74, 70, 50);
  const before = styledRoute(base, style);
  assert.deepEqual(hitNames(before.segments, [b1, b2]), ["b1", "b2"]);
  const route = withObstacles(base, [b1, b2], [base.variable]);
  const out = styledRoute(route, style);
  assertPolyline(out.segments, "adjacent");
  assertTerminalDirections(out, before, "adjacent");
  assert.deepEqual(hitNames(out.segments, [b1, b2]), []);
  assert.ok(out.segments.length >= 3);
});

test("RED 180: stacked boxes over the naive lane still leave a clean way around both", () => {
  const start = pt(40, 100);
  const end = pt(420, 100);
  const base = inputRoute(start, end, box("m", 420, 80, 60, 40), box("v", 0, 90, 40, 20));
  const style = { mode: "elbow", points: [] };
  const upper = box("upper", 140, 20, 80, 70);
  const lower = box("lower", 140, 80, 80, 70);
  const before = styledRoute(base, style);
  assert.deepEqual(hitNames(before.segments, [upper, lower]), ["lower"]);
  const out = styledRoute(withObstacles(base, [upper, lower], []), style);
  assertPolyline(out.segments, "stacked");
  assertTerminalDirections(out, before, "stacked");
  assert.deepEqual(hitNames(out.segments, [upper, lower]), []);
  assert.ok(out.segments.some((s) => Math.max(s.p0.y, s.p1.y) >= 160 || Math.min(s.p0.y, s.p1.y) <= 10));
});

test("RED 180: reverse input elbow detours around a blocker and keeps its horizontal arrival", () => {
  const start = pt(300, 100);
  const end = pt(40, 100);
  const base = inputRoute(start, end, box("m", -20, 80, 60, 40), box("v", 300, 90, 40, 20));
  const style = { mode: "elbow", points: [pt(200, 40)] };
  const blocker = box("blocker", 150, 70, 80, 60);
  const before = styledRoute(base, style);
  assert.deepEqual(hitNames(before.segments, [blocker]), ["blocker"]);
  const out = styledRoute(withObstacles(base, [blocker], [base.variable]), style);
  assertPolyline(out.segments, "reverse");
  assertTerminalDirections(out, before, "reverse");
  assert.ok(near(out.segments[0].p0, start));
  assert.ok(near(out.segments[out.segments.length - 1].p1, end));
  assert.ok(isVertex(out.segments, pt(200, 40)));
  assert.deepEqual(hitNames(out.segments, [blocker]), []);
  const last = out.segments[out.segments.length - 1];
  assert.ok(last.p1.x < last.p0.x && Math.abs(last.p1.y - last.p0.y) < 1e-6);
});

test("RED 180: output elbow detours while keeping its vertical legacy arrival and waypoint", () => {
  const start = pt(100, 100);
  const end = pt(340, 100);
  const base = outputRoute(start, end, box("m", 40, 80, 60, 40), box("v", 340, 90, 40, 20));
  const style = { mode: "elbow", points: [pt(140, 40)] };
  const blocker = box("blocker", 180, 20, 80, 50);
  const before = styledRoute(base, style);
  assert.deepEqual(hitNames(before.segments, [blocker]), ["blocker"]);
  const out = styledRoute(withObstacles(base, [blocker, base.module], [base.variable]), style);
  assertPolyline(out.segments, "output");
  assertTerminalDirections(out, before, "output");
  assert.ok(near(out.segments[0].p0, start));
  assert.ok(near(out.segments[out.segments.length - 1].p1, end));
  assert.ok(isVertex(out.segments, pt(140, 40)));
  assert.deepEqual(hitNames(out.segments, [blocker]), []);
  const last = out.segments[out.segments.length - 1];
  assert.ok(last.p1.y > last.p0.y && Math.abs(last.p1.x - last.p0.x) < 1e-6);
});

test("RED 180: intentional waypoint inside a box keeps its spans; another span still avoids", () => {
  const start = pt(40, 100);
  const end = pt(300, 100);
  const base = inputRoute(start, end, box("m", 300, 80, 60, 40), box("v", 0, 90, 40, 20));
  const style = { mode: "elbow", points: [pt(100, 40), pt(170, 100), pt(240, 40)] };
  const intended = box("intended", 150, 80, 50, 40);
  const other = box("other", 255, 20, 40, 40);
  const before = styledRoute(base, style);
  assert.deepEqual(hitNames(before.segments, [intended, other]), ["intended", "other"]);
  const out = styledRoute(withObstacles(base, [intended, other], [base.variable]), style);
  assertPolyline(out.segments, "intended");
  assertTerminalDirections(out, before, "intended");
  assert.ok(isVertex(out.segments, pt(170, 100)));
  assert.deepEqual(hitNames(out.segments, [other]), []);
  assert.ok(hitNames(out.segments, [intended]).includes("intended"));
  assert.deepEqual(out.segments.slice(0, 6), before.segments.slice(0, 6));
});

test("RED 180: without obstacles, or with only own/far nodes, elbow output equals legacy", () => {
  const start = pt(40, 100);
  const end = pt(300, 100);
  const module = box("m", 300, 80, 60, 40);
  const variable = box("v", 0, 90, 40, 20);
  const base = inputRoute(start, end, module, variable);
  const style = { mode: "elbow", points: [pt(100, 40), pt(200, 80)] };
  const expected = [
    line(pt(40, 100), pt(100, 100)),
    line(pt(100, 100), pt(100, 40)),
    line(pt(100, 40), pt(200, 40)),
    line(pt(200, 40), pt(200, 80)),
    line(pt(200, 80), pt(250, 80)),
    line(pt(250, 80), pt(250, 100)),
    line(pt(250, 100), pt(300, 100)),
  ];
  assert.deepEqual(styledRoute(base, style).segments, expected);
  const variants = [
    base,
    { ...base, obstacles: undefined },
    { ...base, obstacles: {} },
    withObstacles(base, [], []),
    withObstacles(base, [module], [variable]),
    withObstacles(base, [box("far", 500, 500, 40, 40)], [variable]),
  ];
  for (const route of variants) {
    assert.deepEqual(styledRoute(route, style).segments, expected);
  }
});

test("RED 180: straight ignores obstacles, curve stays explicit, auto returns the original route", () => {
  const start = pt(40, 100);
  const end = pt(300, 100);
  const base = inputRoute(start, end, box("m", 300, 80, 60, 40), box("v", 0, 90, 40, 20));
  const blocker = box("blocker", 140, 70, 80, 60);
  const route = withObstacles(base, [blocker], [base.variable]);
  const straightStyle = { mode: "straight", points: [pt(120, 40)] };
  const straight = styledRoute(route, straightStyle);
  assert.deepEqual(straight.segments, [line(start, end)]);
  assert.deepEqual(hitNames(straight.segments, [blocker]), ["blocker"]);
  const curveStyle = { mode: "curve", points: [pt(120, 40), pt(220, 30)] };
  assert.deepEqual(styledRoute(route, curveStyle).segments, styledRoute(base, curveStyle).segments);
  assert.equal(styledRoute(route, { mode: "auto", points: [] }), route);
  assert.equal(styledRoute(route, undefined), route);
});

test("RED 180: multiple bends and three colliding spans all avoid their boxes; waypoints stay", () => {
  const start = pt(40, 100);
  const end = pt(360, 100);
  const base = inputRoute(start, end, box("m", 360, 80, 60, 40), box("v", 0, 90, 40, 20));
  const points = [pt(110, 40), pt(210, 150), pt(290, 40)];
  const style = { mode: "elbow", points };
  const o1 = box("o1", 140, 20, 40, 40);
  const o2 = box("o2", 230, 130, 40, 40);
  const o3 = box("o3", 315, 60, 30, 20);
  const all = [o1, o2, o3];
  const before = styledRoute(base, style);
  assert.deepEqual(hitNames(before.segments, all), ["o1", "o2", "o3"]);
  const out = styledRoute(withObstacles(base, [...all, base.module], [base.variable]), style);
  assertPolyline(out.segments, "multi");
  assertTerminalDirections(out, before, "multi");
  for (const p of points) assert.ok(isVertex(out.segments, p));
  assert.ok(near(out.segments[0].p0, start));
  assert.ok(near(out.segments[out.segments.length - 1].p1, end));
  assert.deepEqual(hitNames(out.segments, all), []);
  assert.ok(out.segments.length > before.segments.length);
});

test("RED 180: malformed entries are ignored; detours never mutate or share styles/obstacles", () => {
  const start = pt(40, 100);
  const end = pt(300, 100);
  const base = inputRoute(start, end, box("m", 300, 80, 60, 40), box("v", 0, 90, 40, 20));
  const style = { mode: "elbow", points: [pt(100, 40), pt(220, 50)] };
  const blocker = box("blocker", 140, 20, 50, 40);
  const dirty = {
    ...base,
    obstacles: {
      modules: [null, 42, { name: "nan", x: NaN, y: NaN, w: 40, h: 40 },
        { name: "negative", x: 0, y: 0, w: -10, h: 40 }, blocker],
      variables: undefined,
    },
  };
  const styleBefore = JSON.stringify(style);
  const before = styledRoute(base, style);
  const baseBefore = JSON.stringify(base.segments);
  assert.deepEqual(hitNames(before.segments, [blocker]), ["blocker"]);
  const out = styledRoute(dirty, style);
  assertPolyline(out.segments, "dirty");
  assert.deepEqual(hitNames(out.segments, [blocker]), []);
  assert.equal(JSON.stringify(style), styleBefore);
  assert.equal(JSON.stringify(base.segments), baseBefore);
  assert.notEqual(out.segments, style.points);
  for (const seg of out.segments) {
    assert.ok(!style.points.includes(seg.p0));
    assert.ok(!style.points.includes(seg.p1));
  }
  const snapshot = JSON.stringify({ style, baseSegments: base.segments, blocker });
  out.segments[0].p0.x = -999;
  out.segments.push(line(pt(0, 0), pt(1, 0)));
  assert.equal(JSON.stringify({ style, baseSegments: base.segments, blocker }), snapshot);
});

test("RED 180: blockers close to the start or port still leave room to turn around them", () => {
  const start = pt(40, 100);
  const end = pt(300, 100);
  const module = box("m", 300, 80, 60, 40);
  const variable = box("v", 0, 90, 40, 20);
  const style = { mode: "elbow", points: [] };
  const cases = [box("near-start", 45, 70, 60, 60), box("near-end", 240, 70, 55, 60)];
  for (const blocker of cases) {
    const base = inputRoute(start, end, module, variable);
    const before = styledRoute(base, style);
    assert.deepEqual(hitNames(before.segments, [blocker]), [blocker.name]);
    const out = styledRoute(withObstacles(base, [blocker], [variable]), style);
    assertPolyline(out.segments, blocker.name);
    assertTerminalDirections(out, before, blocker.name);
    assert.ok(near(out.segments[0].p0, start));
    assert.ok(near(out.segments[out.segments.length - 1].p1, end));
    assert.deepEqual(hitNames(out.segments, [blocker]), []);
  }
});
