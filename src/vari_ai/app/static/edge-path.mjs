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
function buildElbowSpans(start, points, end, fromVariable) {
  const verts = [start, ...points, end].filter(isFinitePoint).map(clonePoint);
  if (verts.length < 2) return [];
  // variable -> module is an input; module -> variable is an output. undefined
  // is treated as input to preserve the historical (arrow-at-end) lead rule.
  const isInput = fromVariable !== false;
  const spans = [];
  let cur = clonePoint(verts[0]);
  for (let i = 1; i < verts.length; i += 1) {
    const T = verts[i];
    const from = clonePoint(cur);
    const isLastPair = i === verts.length - 1;
    const nonCoaxial = Math.abs(T.x - cur.x) > EPS && Math.abs(T.y - cur.y) > EPS;
    const segs = [];
    if (isInput && isLastPair && nonCoaxial) {
      // Last approach to an input port from a waypoint offset in both axes:
      // leave horizontally, drop the channel at midpoint x, run into the port.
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
    } else {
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
    spans.push({ from, to: clonePoint(T), segments: segs });
    cur = clonePoint(T);
  }
  return spans;
}

function buildElbow(start, points, end, fromVariable) {
  const segs = [];
  for (const span of buildElbowSpans(start, points, end, fromVariable)) {
    for (const seg of span.segments) segs.push(seg);
  }
  if (segs.length === 0) return [lineSeg(clonePoint(start), clonePoint(end))];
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
    const obstacles = foreignObstacles(route);
    segments = obstacles.length > 0
      ? buildElbowAvoiding(start, points, end, fromVariable, obstacles)
      : buildElbow(start, points, end, fromVariable);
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

// --- obstacle avoidance for manual elbow routes ---------------------------

const AVOID_GAP = 10;    // preferred clearance from foreign boxes
const AVOID_PAD = 2;     // margin rejected while finding a grid route
const AVOID_BEND = 28;   // bend price used when comparing grid routes
const AVOID_EPS = 1e-7;
const AVOID_MAX_GRID = 4096; // guard nx*ny before allocating grid state arrays
// Grid movement directions: east, south, west, north (+x, +y, -x, -y).
const GRID_DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]];

function dirOfSegment(seg) {
  const dx = seg.p1.x - seg.p0.x;
  const dy = seg.p1.y - seg.p0.y;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 0 : 2;
  return dy >= 0 ? 1 : 3;
}

function uniqueSorted(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const out = [];
  for (const value of sorted) {
    if (out.length === 0 || value - out[out.length - 1] > 1e-6) out.push(value);
  }
  return out;
}

function indexOfCoord(values, target) {
  for (let i = 0; i < values.length; i += 1) {
    if (Math.abs(values[i] - target) <= 1e-6) return i;
  }
  return -1;
}

function pointInBox(p, box, pad = 0) {
  return p.x > box.x - pad + AVOID_EPS && p.x < box.x + box.w + pad - AVOID_EPS &&
    p.y > box.y - pad + AVOID_EPS && p.y < box.y + box.h + pad - AVOID_EPS;
}

/** Slab test for a segment entering the open interior of a padded box. */
function segmentHitsBox(a, b, box, pad = 0) {
  const left = box.x - pad, right = box.x + box.w + pad;
  const top = box.y - pad, bottom = box.y + box.h + pad;
  const dx = b.x - a.x, dy = b.y - a.y;
  let t0 = 0, t1 = 1;
  if (Math.abs(dx) < AVOID_EPS) {
    if (a.x <= left + AVOID_EPS || a.x >= right - AVOID_EPS) return false;
  } else {
    let u1 = (left - a.x) / dx, u2 = (right - a.x) / dx;
    if (u1 > u2) { const tmp = u1; u1 = u2; u2 = tmp; }
    if (u1 > t0) t0 = u1;
    if (u2 < t1) t1 = u2;
    if (t1 <= t0 + AVOID_EPS) return false;
  }
  if (Math.abs(dy) < AVOID_EPS) {
    if (a.y <= top + AVOID_EPS || a.y >= bottom - AVOID_EPS) return false;
  } else {
    let v1 = (top - a.y) / dy, v2 = (bottom - a.y) / dy;
    if (v1 > v2) { const tmp = v1; v1 = v2; v2 = tmp; }
    if (v1 > t0) t0 = v1;
    if (v2 < t1) t1 = v2;
    if (t1 <= t0 + AVOID_EPS) return false;
  }
  return t1 > t0 + AVOID_EPS;
}

function pathHitsBox(segments, box, pad = 0) {
  for (const seg of segments) {
    if (segmentHitsBox(seg.p0, seg.p1, box, pad)) return true;
  }
  return false;
}

/** Foreign boxes from route.obstacles (shared lists, own nodes excluded). */
function foreignObstacles(route) {
  const obs = route && route.obstacles;
  if (!obs || typeof obs !== "object") return [];
  const out = [];
  const add = (list, own) => {
    if (!Array.isArray(list)) return;
    for (const box of list) {
      if (!box || typeof box !== "object") continue;
      if (box === own) continue;
      if (own && box.name != null && box.name === own.name) continue;
      if (!Number.isFinite(box.x) || !Number.isFinite(box.y) || !(box.w > 0) || !(box.h > 0)) continue;
      if (!out.includes(box)) out.push(box);
    }
  };
  add(obs.modules, route.module);
  add(obs.variables, route.variable);
  return out;
}

function segmentBounds(segments) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const seg of segments) {
    for (const p of [seg.p0, seg.p1]) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return { minX, maxX, minY, maxY };
}

function boxNearBounds(box, bounds, margin) {
  return box.x < bounds.maxX + margin && box.x + box.w > bounds.minX - margin &&
    box.y < bounds.maxY + margin && box.y + box.h > bounds.minY - margin;
}

function heapPush(heap, item) {
  let i = heap.length;
  heap.push(item);
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (heap[parent][0] <= item[0]) break;
    heap[i] = heap[parent];
    i = parent;
  }
  heap[i] = item;
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    let i = 0;
    for (;;) {
      let child = i * 2 + 1;
      if (child >= heap.length) break;
      if (child + 1 < heap.length && heap[child + 1][0] < heap[child][0]) child += 1;
      if (heap[child][0] >= last[0]) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = last;
  }
  return top;
}

function simplifyPolyline(points) {
  const clean = [points[0]];
  for (let i = 1; i < points.length; i += 1) {
    if (dist(points[i], clean[clean.length - 1]) > AVOID_EPS) clean.push(points[i]);
  }
  if (clean.length <= 2) return clean;
  const out = [clean[0]];
  for (let i = 1; i < clean.length - 1; i += 1) {
    const a = out[out.length - 1];
    const b = clean[i];
    const c = clean[i + 1];
    const abx = b.x - a.x, aby = b.y - a.y;
    const bcx = c.x - b.x, bcy = c.y - b.y;
    if (Math.abs(abx * bcy - aby * bcx) > 1e-7) out.push(b);
  }
  out.push(clean[clean.length - 1]);
  return out;
}

function routeGrid(A, B, baseSegs, obstacles, startDir, endDir, pad) {
  if (obstacles.length === 0 || dist(A, B) < AVOID_EPS) return null;
  const xsRaw = [A.x, B.x];
  const ysRaw = [A.y, B.y];
  for (const seg of baseSegs) {
    xsRaw.push(seg.p0.x, seg.p1.x);
    ysRaw.push(seg.p0.y, seg.p1.y);
  }
  const anchorXs = xsRaw.slice();
  const anchorYs = ysRaw.slice();
  const addGapMid = (list, anchor, edge) => {
    const gap = Math.abs(edge - anchor);
    if (gap > AVOID_EPS && gap < 2 * AVOID_GAP) list.push((anchor + edge) / 2);
  };
  for (const box of obstacles) {
    xsRaw.push(box.x - AVOID_GAP, box.x + box.w + AVOID_GAP, box.x, box.x + box.w);
    ysRaw.push(box.y - AVOID_GAP, box.y + box.h + AVOID_GAP, box.y, box.y + box.h);
    for (const x of anchorXs) {
      addGapMid(xsRaw, x, box.x);
      addGapMid(xsRaw, x, box.x + box.w);
    }
    for (const y of anchorYs) {
      addGapMid(ysRaw, y, box.y);
      addGapMid(ysRaw, y, box.y + box.h);
    }
  }
  const xs = uniqueSorted(xsRaw);
  const ys = uniqueSorted(ysRaw);
  const nx = xs.length;
  const ny = ys.length;
  if (nx * ny > AVOID_MAX_GRID) return null;
  const ixA = indexOfCoord(xs, A.x), iyA = indexOfCoord(ys, A.y);
  const ixB = indexOfCoord(xs, B.x), iyB = indexOfCoord(ys, B.y);
  if (ixA < 0 || iyA < 0 || ixB < 0 || iyB < 0) return null;
  const startNode = iyA * nx + ixA;
  const endNode = iyB * nx + ixB;
  if (startNode === endNode) return null;
  const stateCount = nx * ny * 4;
  const distArr = new Float64Array(stateCount).fill(Infinity);
  const prev = new Int32Array(stateCount).fill(-1);
  const heap = [];
  const openEdge = (ax, ay, bx, by) => {
    for (const box of obstacles) {
      if (segmentHitsBox({ x: ax, y: ay }, { x: bx, y: by }, box, pad)) return false;
    }
    return true;
  };
  for (let dir = 0; dir < 4; dir += 1) {
    if (startDir != null && dir !== startDir) continue;
    const dx = GRID_DIRS[dir][0], dy = GRID_DIRS[dir][1];
    const nix = ixA + dx, niy = iyA + dy;
    if (nix < 0 || nix >= nx || niy < 0 || niy >= ny) continue;
    const node = niy * nx + nix;
    if (node === startNode) continue;
    if (node === endNode && endDir != null && dir !== endDir) continue;
    const ax = xs[ixA], ay = ys[iyA], bx = xs[nix], by = ys[niy];
    if (!openEdge(ax, ay, bx, by)) continue;
    const state = node * 4 + dir;
    const cost = Math.hypot(bx - ax, by - ay);
    if (cost < distArr[state]) {
      distArr[state] = cost;
      prev[state] = -1;
      heapPush(heap, [cost, state]);
    }
  }
  let success = -1;
  while (heap.length > 0) {
    const topItem = heapPop(heap);
    const cost = topItem[0];
    const state = topItem[1];
    if (cost > distArr[state] + 1e-9) continue;
    const node = Math.floor(state / 4);
    const dir = state & 3;
    if (node === endNode) { success = state; break; }
    const ix = node % nx;
    const iy = Math.floor(node / nx);
    for (let nd = 0; nd < 4; nd += 1) {
      if (nd === (dir + 2) % 4) continue;
      const nix = ix + GRID_DIRS[nd][0];
      const niy = iy + GRID_DIRS[nd][1];
      if (nix < 0 || nix >= nx || niy < 0 || niy >= ny) continue;
      const nnode = niy * nx + nix;
      if (nnode === startNode) continue;
      if (nnode === endNode && endDir != null && nd !== endDir) continue;
      const ax = xs[ix], ay = ys[iy], bx = xs[nix], by = ys[niy];
      if (!openEdge(ax, ay, bx, by)) continue;
      const nstate = nnode * 4 + nd;
      const ncost = cost + Math.hypot(bx - ax, by - ay) + (nd !== dir ? AVOID_BEND : 0);
      if (ncost < distArr[nstate] - 1e-9) {
        distArr[nstate] = ncost;
        prev[nstate] = state;
        heapPush(heap, [ncost, nstate]);
      }
    }
  }
  if (success < 0) return null;
  const states = [];
  for (let s = success; s >= 0; s = prev[s]) states.push(s);
  states.reverse();
  const raw = [clonePoint(A)];
  for (const st of states) {
    const idx = Math.floor(st / 4);
    raw.push(pt(xs[idx % nx], ys[Math.floor(idx / nx)]));
  }
  const corners = simplifyPolyline(raw);
  const segs = [];
  for (let i = 1; i < corners.length; i += 1) {
    if (dist(corners[i - 1], corners[i]) > AVOID_EPS) {
      segs.push(lineSeg(clonePoint(corners[i - 1]), clonePoint(corners[i])));
    }
  }
  return segs.length > 0 ? segs : null;
}

/** Try to reroute one blocked elbow span around obstacles. Returns null to keep the base span. */
function avoidSpan(span, obstacles) {
  const baseSegs = span.segments;
  if (baseSegs.length === 0) return null;
  const bounds = segmentBounds(baseSegs);
  const margin = AVOID_GAP + AVOID_PAD + 2;
  const active = obstacles.filter((box) => boxNearBounds(box, bounds, margin));
  for (const box of obstacles) {
    if (!active.includes(box) && pathHitsBox(baseSegs, box, 0)) active.push(box);
  }
  const startDir = dirOfSegment(baseSegs[0]);
  const endDir = dirOfSegment(baseSegs[baseSegs.length - 1]);
  for (let attempt = 0; attempt <= obstacles.length; attempt += 1) {
    let segs = routeGrid(span.from, span.to, baseSegs, active, startDir, endDir, AVOID_PAD);
    let usedPad = AVOID_PAD;
    if (!segs) {
      segs = routeGrid(span.from, span.to, baseSegs, active, startDir, endDir, 0);
      usedPad = 0;
    }
    if (!segs) return null;
    const intruders = obstacles.filter((box) => pathHitsBox(segs, box, usedPad));
    if (intruders.length === 0) return segs;
    let added = false;
    for (const box of intruders) {
      if (!active.includes(box)) {
        active.push(box);
        added = true;
      }
    }
    if (!added) return null;
  }
  return null;
}

/**
 * Obstacle-aware elbow: legacy spans between pinned anchors are kept whenever
 * they are clear, spans that cross a foreign box are replaced by a small
 * orthogonal grid route. User waypoints, endpoints and terminal directions stay fixed.
 */
function buildElbowAvoiding(start, points, end, fromVariable, obstacles) {
  const spans = buildElbowSpans(start, points, end, fromVariable);
  if (spans.length === 0) return buildElbow(start, points, end, fromVariable);
  const anchors = [spans[0].from, ...spans.map((span) => span.to)];
  const pinned = anchors.map((p) => obstacles.some((box) => pointInBox(p, box, 0)));
  const segs = [];
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    let chosen = span.segments;
    if (chosen.length > 0 && !pinned[i] && !pinned[i + 1] &&
        obstacles.some((box) => pathHitsBox(chosen, box, 0))) {
      const rerouted = avoidSpan(span, obstacles);
      if (rerouted) chosen = rerouted;
    }
    for (const seg of chosen) segs.push(seg);
  }
  if (segs.length === 0) return buildElbow(start, points, end, fromVariable);
  return segs;
}
