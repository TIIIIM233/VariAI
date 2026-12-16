/**
 * Pure geometry for manually styled edges (PPT-like connector editing).
 *
 * Three exports, all side-effect free:
 *   styledRoute(route, style) -> route-like with replaced segments; never mutates.
 *   edgeAnchors(route)        -> { start, end, middle } in SVG world coordinates.
 *   insertWaypoint(route, style, point) -> updated Style; never mutates inputs.
 *
 * Segment format is identical to routing.mjs:
 *   line:  { type:"line",  p0:{x,y}, p1:{x,y} }
 *   cubic: { type:"cubic", p0,p1,p2,p3 }
 * Path direction follows the planned route: variable -> module for inputs,
 * module -> variable for outputs. Endpoints are always the first p0 and the
 * last p1 (line) / p3 (cubic), so reverse and near-zero routes behave the same.
 * Nothing here touches the DOM, so node --test can exercise it directly.
 */

const EPS = 1e-9;
// World-unit tolerance for treating a projection as an existing point/endpoint.
const DEDUP_EPS = 1.0;
const ARC_EPS = 1e-6;
const CUBIC_SAMPLES = 64;

// --- small point/segment helpers -----------------------------------------

const pt = (x, y) => ({ x, y });
const clonePoint = (p) => ({ x: p.x, y: p.y });
const isFinitePoint = (p) => !!p && Number.isFinite(p.x) && Number.isFinite(p.y);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const lineSeg = (p0, p1) => ({ type: "line", p0, p1 });
const cubicSeg = (p0, p1, p2, p3) => ({ type: "cubic", p0, p1, p2, p3 });

function segEnd(seg) {
  return seg.type === "cubic" ? seg.p3 : seg.p1;
}

/** Evaluate a cubic Bezier at parameter t (Bernstein form, same as routing). */
function cubicPoint(seg, t) {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return {
    x: a * seg.p0.x + b * seg.p1.x + c * seg.p2.x + d * seg.p3.x,
    y: a * seg.p0.y + b * seg.p1.y + c * seg.p2.y + d * seg.p3.y,
  };
}

/** Sampled polyline + cumulative arc table for one cubic. */
function cubicArcData(seg, samples = CUBIC_SAMPLES) {
  const pts = [clonePoint(seg.p0)];
  const arcs = [0];
  let prev = seg.p0;
  let acc = 0;
  for (let i = 1; i <= samples; i += 1) {
    const p = cubicPoint(seg, i / samples);
    acc += dist(prev, p);
    pts.push(p);
    arcs.push(acc);
    prev = p;
  }
  return { pts, arcs, length: acc };
}

/** Arc length of a segment; cubics are sampled, lines are exact. */
function segLength(seg) {
  if (seg.type === "cubic") {
    return cubicArcData(seg).length;
  }
  return dist(seg.p0, seg.p1);
}

/** The point at a given arc distance from the start of one segment. */
function pointAtArc(seg, localArc) {
  if (seg.type !== "cubic") {
    const len = dist(seg.p0, seg.p1);
    const t = len > EPS ? Math.max(0, Math.min(1, localArc / len)) : 0;
    return lerp(seg.p0, seg.p1, t);
  }
  const { arcs, length } = cubicArcData(seg);
  const target = Math.max(0, Math.min(length, localArc));
  let k = 0;
  while (k < arcs.length - 2 && arcs[k + 1] < target) {
    k += 1;
  }
  const a0 = arcs[k];
  const a1 = arcs[k + 1];
  const span = a1 - a0;
  const frac = span > EPS ? (target - a0) / span : 0;
  const t0 = k / CUBIC_SAMPLES;
  const t1 = (k + 1) / CUBIC_SAMPLES;
  return cubicPoint(seg, t0 + (t1 - t0) * frac);
}

// --- projection ------------------------------------------------------------

function projectToLine(seg, point) {
  const A = seg.p0;
  const B = seg.p1;
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > EPS) {
    t = ((point.x - A.x) * dx + (point.y - A.y) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
  }
  const q = lerp(A, B, t);
  return { q, distance: dist(point, q), localArc: t * Math.sqrt(len2) };
}

function projectToCubic(seg, point) {
  const { pts, arcs } = cubicArcData(seg);
  let bestIdx = 0;
  let bestD = Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const d = dist(point, pts[i]);
    if (d < bestD) {
      bestD = d;
      bestIdx = i;
    }
  }
  return {
    q: clonePoint(pts[bestIdx]),
    distance: bestD,
    localArc: arcs[bestIdx],
  };
}

/**
 * Project a world point onto the nearest spot of a drawn route.
 * Returns { q, distance, arc, segIndex } where arc is global arc length from
 * the route start, or null when the route has no usable segments / the point
 * is not finite.
 */
function projectToRoute(segments, point) {
  if (!Array.isArray(segments) || segments.length === 0 || !isFinitePoint(point)) {
    return null;
  }
  let best = null;
  let cumulative = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const len = segLength(seg);
    const proj = seg.type === "cubic" ? projectToCubic(seg, point) : projectToLine(seg, point);
    if (proj && isFinitePoint(proj.q)) {
      const arc = cumulative + proj.localArc;
      if (best === null || proj.distance < best.distance - EPS) {
        best = { q: proj.q, distance: proj.distance, arc, segIndex: i };
      }
    }
    cumulative += len;
  }
  return best;
}

// --- endpoints / anchors ---------------------------------------------------

/** Original path direction endpoints, taken from the actual segments. */
function routeEndpoints(route) {
  const segs = route && Array.isArray(route.segments) ? route.segments : null;
  if (!segs || segs.length === 0) {
    return null;
  }
  const first = segs[0];
  const last = segs[segs.length - 1];
  if (!first || !first.p0) {
    return null;
  }
  const endPoint = last.type === "cubic" ? last.p3 : last.p1;
  if (!isFinitePoint(first.p0) || !isFinitePoint(endPoint)) {
    return null;
  }
  return { start: clonePoint(first.p0), end: clonePoint(endPoint), segments: segs };
}

/** Point at half the total arc length, guaranteed to lie on the path. */
function arcMidpoint(segments) {
  const lens = segments.map(segLength);
  let total = 0;
  for (const l of lens) {
    total += l;
  }
  if (!(total > EPS)) {
    return clonePoint(segments[0].p0);
  }
  let remaining = total / 2;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const len = lens[i];
    const isLast = i === segments.length - 1;
    if (remaining <= len + EPS || isLast) {
      const local = Math.max(0, Math.min(len, remaining));
      return pointAtArc(seg, local);
    }
    remaining -= len;
  }
  return clonePoint(segEnd(segments[segments.length - 1]));
}

/**
 * Anchor handles for a drawn route: start/end circles and the arc midpoint
 * diamond. All three are fresh copies; middle sits on the actual path.
 * Returns null for an undrawable (empty) route.
 */
export function edgeAnchors(route) {
  const ep = routeEndpoints(route);
  if (!ep) {
    return null;
  }
  return {
    start: ep.start,
    end: ep.end,
    middle: arcMidpoint(ep.segments),
  };
}

// --- manual route builders -------------------------------------------------

function buildStraight(start, end) {
  return [lineSeg(clonePoint(start), clonePoint(end))];
}

/**
 * Orthogonal polyline from start through every waypoint to end. The default
 * order is horizontal then vertical; user waypoints are always kept as vertices
 * (collinear/aligned points are NOT collapsed, so a bend can be dragged out
 * even when everything lines up). For an input edge last approach from a
 * waypoint offset in both axes, the route is a short H-V-H whose vertical
 * channel sits at the midpoint x: it leaves any arrival vertical horizontally
 * (no V-up/V-down retrace spike) and still runs horizontally into the port.
 * Aligned pairs and outputs use the default horizontal-first order.
 */
function buildElbow(start, points, end, fromVariable) {
  const verts = [start, ...points, end].filter(isFinitePoint).map(clonePoint);
  const segs = [];
  if (verts.length < 2) {
    return [lineSeg(clonePoint(start), clonePoint(end))];
  }
  // variable -> module is an input; module -> variable is an output. undefined
  // is treated as input to preserve the historical (arrow-at-end) lead rule.
  const isInput = fromVariable !== false;
  let cur = clonePoint(verts[0]);
  for (let i = 1; i < verts.length; i += 1) {
    const T = verts[i];
    const isLastPair = i === verts.length - 1;
    const nonCoaxial = Math.abs(T.x - cur.x) > EPS && Math.abs(T.y - cur.y) > EPS;
    if (isInput && isLastPair && nonCoaxial) {
      // Last approach to an input port from a waypoint offset in both axes.
      // Leave horizontally first so a vertical arrival is not retraced as
      // V-up/V-down; drop the channel at the midpoint x, then run horizontally
      // into the port: a short horizontal-vertical-horizontal detour.
      const midX = (cur.x + T.x) / 2;
      if (Math.abs(midX - cur.x) > EPS) {
        const h1 = pt(midX, cur.y);
        segs.push(lineSeg(clonePoint(cur), h1));
        cur = h1;
      }
      if (Math.abs(T.y - cur.y) > EPS) {
        const v = pt(cur.x, T.y);
        segs.push(lineSeg(clonePoint(cur), v));
        cur = v;
      }
      if (Math.abs(T.x - cur.x) > EPS) {
        const h2 = pt(T.x, cur.y);
        segs.push(lineSeg(clonePoint(cur), h2));
        cur = h2;
      }
      cur = clonePoint(T);
      continue;
    }
    if (Math.abs(T.x - cur.x) > EPS) {
      const hEnd = pt(T.x, cur.y);
      segs.push(lineSeg(clonePoint(cur), hEnd));
      cur = hEnd;
    } else {
      cur = pt(T.x, cur.y);
    }
    if (Math.abs(T.y - cur.y) > EPS) {
      const vEnd = pt(T.x, T.y);
      segs.push(lineSeg(clonePoint(cur), vEnd));
      cur = clonePoint(vEnd);
    } else {
      cur = pt(T.x, T.y);
    }
  }
  if (segs.length === 0) {
    segs.push(lineSeg(clonePoint(start), clonePoint(end)));
  }
  return segs;
}

/**
 * Natural single Bezier for a manual curve with no user waypoints. A clamped
 * Catmull span over just the endpoints is collinear with the chord, which made
 * curve mode look identical to straight. Staggered levels get a gentle
 * horizontal-tangent S; same-level endpoints get a slight visible arch while
 * keeping the module/arrow end horizontal. Bulge scales with span so short
 * wires stay subtle; near-zero spans fall back to a line.
 */
function buildNaturalCurve(start, end, fromVariable) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (!(len > EPS)) {
    return [lineSeg(clonePoint(start), clonePoint(end))];
  }
  const midX = (start.x + end.x) / 2;
  const STAGGER = 0.6;
  if (Math.abs(dy) > STAGGER) {
    // Eased S / smoothstep ramp with horizontal tangents at both ends.
    const c1 = pt(midX, start.y);
    const c2 = pt(midX, end.y);
    return [cubicSeg(clonePoint(start), c1, c2, clonePoint(end))];
  }
  // Same horizontal level: the S would be flat. Arch gently above the chord,
  // but keep the module/arrow end horizontal (input: end; output: start).
  const bulge = Math.min(len * 0.15, 26);
  const lift = -bulge; // SVG y grows downward; negative lifts above the chord
  let c1;
  let c2;
  if (fromVariable === false) {
    // output: module/output port is at the start -> horizontal start tangent
    c1 = pt(midX, start.y);
    c2 = pt(midX, end.y + lift);
  } else {
    // input: module/arrow port is at the end -> horizontal end tangent
    c1 = pt(midX, start.y + lift);
    c2 = pt(midX, end.y);
  }
  return [cubicSeg(clonePoint(start), c1, c2, clonePoint(end))];
}

/**
 * Smooth Catmull-Rom spline through start, every waypoint and end, converted
 * to cubic Beziers. The curve passes through every vertex; endpoint tangents
 * are clamped. Degenerate (coincident) spans are skipped without NaN.
 */
function buildCurve(start, points, end, fromVariable) {
  const verts = [start, ...points, end].filter(isFinitePoint).map(clonePoint);
  if (verts.length < 2) {
    return [lineSeg(clonePoint(start), clonePoint(end))];
  }
  // No user waypoints: use the non-collinear natural Bezier rather than a
  // chord-collinear Catmull span.
  if (points.length === 0) {
    return buildNaturalCurve(start, end, fromVariable);
  }
  const segs = [];
  for (let i = 0; i < verts.length - 1; i += 1) {
    const P0 = verts[i - 1] || verts[i];
    const P1 = verts[i];
    const P2 = verts[i + 1];
    const P3 = verts[i + 2] || P2;
    if (dist(P1, P2) < EPS) {
      continue;
    }
    const c1 = { x: P1.x + (P2.x - P0.x) / 6, y: P1.y + (P2.y - P0.y) / 6 };
    const c2 = { x: P2.x - (P3.x - P1.x) / 6, y: P2.y - (P3.y - P1.y) / 6 };
    segs.push(cubicSeg(clonePoint(P1), c1, c2, clonePoint(P2)));
  }
  if (segs.length === 0) {
    segs.push(lineSeg(clonePoint(start), clonePoint(end)));
  }
  return segs;
}

/**
 * Return a route-like object with the same fields as `route` but segments
 * rebuilt for a manual Style. Auto / missing style returns the original route
 * untouched so planned obstacle avoidance is preserved. Inputs are never
 * mutated; returned segment points are independent copies.
 */
export function styledRoute(route, style) {
  if (!route) {
    return route;
  }
  const mode = style && style.mode;
  if (!style || mode === "auto" || mode === undefined) {
    return route;
  }
  const ep = routeEndpoints(route);
  if (!ep) {
    return route;
  }
  const { start, end } = ep;
  const points = (Array.isArray(style.points) ? style.points : [])
    .filter(isFinitePoint)
    .map(clonePoint);

  const fromVariable = route.fromVariable;
  let segments;
  if (mode === "straight") {
    segments = buildStraight(start, end);
  } else if (mode === "curve") {
    segments = buildCurve(start, points, end, fromVariable);
  } else {
    // elbow and any future manual default
    segments = buildElbow(start, points, end, fromVariable);
  }
  return { ...route, segments };
}

// --- waypoint insertion ----------------------------------------------------

function cloneStyle(style) {
  if (!style || typeof style !== "object") {
    return undefined;
  }
  const points = Array.isArray(style.points)
    ? style.points.filter(isFinitePoint).map(clonePoint)
    : [];
  return { mode: style.mode, points };
}

/**
 * Insert a waypoint at the nearest reasonable position on the drawn route.
 *
 * @param {object} route   the currently drawn route (segments are the painted ones)
 * @param {object|undefined} style current Style, or undefined for an auto edge
 * @param {{x:number,y:number}} point world-space click/drag position
 * @returns {object|undefined} an updated Style, a detached unchanged clone for a
 *   no-op on an existing style, or undefined when there is no style and no
 *   valid insertion. Never mutates route, style, or point.
 *
 * Mode rule: auto / straight / undefined become elbow; curve stays curve;
 * elbow stays elbow. Net-zero (endpoint or duplicate) adds no point. Existing
 * manual points are preserved and the new one is inserted in arc order.
 */
export function insertWaypoint(route, style, point) {
  const segments = route && Array.isArray(route.segments) ? route.segments : null;
  const projection = segments && isFinitePoint(point) ? projectToRoute(segments, point) : null;

  if (!projection) {
    return style && typeof style === "object" ? cloneStyle(style) : undefined;
  }

  const { q, arc } = projection;
  let totalLength = 0;
  for (const s of segments) {
    totalLength += segLength(s);
  }

  const currentMode = style && style.mode;
  const isManual = currentMode === "elbow" || currentMode === "curve" || currentMode === "straight";
  const existingPoints = isManual && Array.isArray(style.points)
    ? style.points.filter(isFinitePoint).map(clonePoint)
    : [];

  // Endpoints are fixed and are never stored as waypoints.
  const nearStart = arc <= DEDUP_EPS;
  const nearEnd = totalLength > EPS && arc >= totalLength - DEDUP_EPS;

  let duplicate = false;
  if (!nearStart && !nearEnd) {
    for (const p of existingPoints) {
      if (dist(p, q) <= DEDUP_EPS) {
        duplicate = true;
        break;
      }
      const pp = projectToRoute(segments, p);
      if (pp && Math.abs(pp.arc - arc) <= DEDUP_EPS) {
        duplicate = true;
        break;
      }
    }
  }

  const noChange = nearStart || nearEnd || duplicate;
  if (noChange) {
    // No net insertion. Preserve the current style content without mutating it.
    return style && typeof style === "object" ? cloneStyle(style) : undefined;
  }

  // Insert in routing (arc) order among existing manual points.
  const existingArcs = existingPoints.map((p) => {
    const pp = projectToRoute(segments, p);
    return pp ? pp.arc : Infinity;
  });
  let insertIndex = existingPoints.length;
  for (let i = 0; i < existingArcs.length; i += 1) {
    if (existingArcs[i] > arc + ARC_EPS) {
      insertIndex = i;
      break;
    }
  }

  // auto/straight/undefined -> elbow; curve and elbow keep their manual family.
  const mode = currentMode === "curve" ? "curve" : "elbow";
  const points = [
    ...existingPoints.slice(0, insertIndex),
    clonePoint(q),
    ...existingPoints.slice(insertIndex),
  ];
  return { mode, points };
}
