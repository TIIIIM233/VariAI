// edge-bridges.mjs - pure crossing detection + bridge geometry for visible SVG edges.
//
// Side-effect free: no DOM, no mutation. edge-ui.mjs calls planBridges() after the
// final styledRoute pass for one whole visible draw group. Each accepted crossing gets
// exactly one over-line arch descriptor plus an under-line gap mask and an over-chord
// erase mask. Boxes are a shared read-only iterable passed via options.boxes (never copied
// per edge). Work is bounded by piece / pair-check / raw-crossing caps so absurd inputs
// degrade to no bridges instead of allocating unbounded samples or tested pairs.

const EPS = 1e-9;
const END_PAD = 18;
const FAN_RADIUS = 48;
const MIN_SIN = 0.34;
const CORNER_PAD = 9;
const BOX_PAD = 6;
const MERGE_DIST = 7;
const MIN_BRIDGE_SEP = 20;
const MAX_BRIDGES = 200;
const MAX_PIECES = 24000;
const MAX_PAIR_CHECKS = 60000;
const MAX_RAW = 512;
const CELL = 48;
const CUBIC_SAMPLES = 20;
const MAX_PIECE_LEN = 36;
const ARCH_HALF = 8;
const ARCH_HEIGHT = 4.5;

const dist = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);
const r1 = (n) => Math.round(n * 10) / 10;
const f2 = (p) => ({ x: r1(p.x), y: r1(p.y) });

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

function sampleCubic(seg, n) {
  const pts = [seg.p0];
  for (let i = 1; i <= n; i += 1) pts.push(cubicPoint(seg, i / n));
  return pts;
}

// Control-polygon length is a cheap upper bound on the cubic arc length. Tiny rounded
// routing corners (e.g. 2px radius) have very short polygons; sampling them at the full
// curve budget created thousands of pieces per staircase and exhausted the pair cap.
function cubicControlLength(seg) {
  const d = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);
  return d(seg.p0.x, seg.p0.y, seg.p1.x, seg.p1.y)
    + d(seg.p1.x, seg.p1.y, seg.p2.x, seg.p2.y)
    + d(seg.p2.x, seg.p2.y, seg.p3.x, seg.p3.y);
}
function cubicSampleCount(seg) {
  const len = cubicControlLength(seg);
  if (len <= 6) return 2;   // tiny rounded corner: 1-2 segments; nearJoints already excludes the bend
  if (len <= 24) return 4;  // small corner
  return CUBIC_SAMPLES;     // larger / natural curves keep full accuracy
}

const MAX_SAFE_COORD = Number.MAX_SAFE_INTEGER;
function finiteSafePoint(p) {
  return !!p && Number.isFinite(p.x) && Number.isFinite(p.y) &&
    Math.abs(p.x) <= MAX_SAFE_COORD && Math.abs(p.y) <= MAX_SAFE_COORD;
}
// Bounded subdivision. Rejects non-finite / beyond-safe coordinates (the spatial hash
// floor/cx++ loop can stop advancing for finite values around 1e24), and aborts without
// filling the array when one segment would exceed the remaining global piece budget.
function addPieces(pieces, key, a, b, work) {
  if (!finiteSafePoint(a) || !finiteSafePoint(b)) { work.aborted = true; return; }
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (!Number.isFinite(len)) { work.aborted = true; return; }
  const ideal = Math.max(1, Math.ceil(len / MAX_PIECE_LEN));
  const remaining = MAX_PIECES - work.pieces;
  if (remaining <= 0 || ideal > remaining) { work.aborted = true; return; }
  const n = ideal;
  let prev = a;
  for (let i = 1; i <= n; i += 1) {
    const t = i / n;
    const p = i === n ? b : { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    pieces.push({ key, a: prev, b: p });
    prev = p;
  }
  work.pieces += n;
}

function pathEndpoints(segs) {
  const first = segs[0];
  const last = segs[segs.length - 1];
  return { start: first.p0, end: last.type === "cubic" ? last.p3 : last.p1 };
}

function realJoints(segs) {
  const joints = [];
  for (let i = 1; i < segs.length; i += 1) {
    const prev = segs[i - 1];
    const e = prev.type === "cubic" ? prev.p3 : prev.p1;
    if (e) joints.push(e);
  }
  return joints;
}

function segIntersect(p1, p2, p3, p4) {
  const x1 = p1.x, y1 = p1.y, x2 = p2.x, y2 = p2.y;
  const x3 = p3.x, y3 = p3.y, x4 = p4.x, y4 = p4.y;
  const den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(den) < 1e-12) return null;
  const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den;
  const u = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / den;
  if (t < -EPS || t > 1 + EPS || u < -EPS || u > 1 + EPS) return null;
  const tc = Math.max(0, Math.min(1, t));
  const uc = Math.max(0, Math.min(1, u));
  return { x: x1 + tc * (x2 - x1), y: y1 + tc * (y2 - y1), t: tc, u: uc };
}

function nearEndpoints(x, y, info, pad) {
  const e = info.endpoints;
  if (!e || !e.start || !e.end) return false;
  return dist(x, y, e.start.x, e.start.y) < pad || dist(x, y, e.end.x, e.end.y) < pad;
}

function nearJoints(x, y, info, pad) {
  for (const j of info.joints) if (dist(x, y, j.x, j.y) < pad) return true;
  return false;
}

// boxes is a shared Set/array of {x,y,w,h}; iterated read-only, never copied or mutated.
function pointInAnyBox(x, y, boxes, pad) {
  if (!boxes) return false;
  for (const b of boxes) {
    if (x > b.x - pad && x < b.x + b.w + pad && y > b.y - pad && y < b.y + b.h + pad) return true;
  }
  return false;
}

function isFanShared(a, b, x, y, radius) {
  const sameVar = a.variableName && b.variableName && a.variableName === b.variableName;
  const sameMod = a.moduleName && b.moduleName && a.moduleName === b.moduleName;
  if (!sameVar && !sameMod) return false;
  return [a, b].some((info) => {
    const e = info.endpoints;
    if (!e) return false;
    return (e.start && dist(x, y, e.start.x, e.start.y) < radius) ||
           (e.end && dist(x, y, e.end.x, e.end.y) < radius);
  });
}

function buildDescriptor(c) {
  let overKey, underKey, u, v;
  if (c.keyA <= c.keyB) { overKey = c.keyA; underKey = c.keyB; u = c.dirA; v = c.dirB; }
  else { overKey = c.keyB; underKey = c.keyA; u = c.dirB; v = c.dirA; }
  const n = { x: -u.y, y: u.x };
  const L = ARCH_HALF, H = ARCH_HEIGHT;
  const X = { x: c.x, y: c.y };
  const F1 = { x: X.x - L * u.x, y: X.y - L * u.y };
  const F2 = { x: X.x + L * u.x, y: X.y + L * u.y };
  const lift = (4 * H) / 3;
  const p1 = { x: X.x + (-L / 2) * u.x + lift * n.x, y: X.y + (-L / 2) * u.y + lift * n.y };
  const p2 = { x: X.x + ( L / 2) * u.x + lift * n.x, y: X.y + ( L / 2) * u.y + lift * n.y };
  const peak = { x: X.x + H * n.x, y: X.y + H * n.y };
  const a = f2(F1), b = f2(F2), q1 = f2(p1), q2 = f2(p2);
  const archD = "M " + a.x + " " + a.y + " C " + q1.x + " " + q1.y + " " + q2.x + " " + q2.y + " " + b.x + " " + b.y;
  return {
    x: r1(c.x), y: r1(c.y), overKey, underKey,
    overDir: u, underDir: v, feet: [F1, F2], peak,
    archD,
    eraseD: "M " + a.x + " " + a.y + " L " + b.x + " " + b.y,
    // 底线遮罩不再用沿 under 方向的超长直线（相邻交叉会连成断线）；gap 直接沿拱桥自身轮廓
    // 描背景色 halo，只在拱与底线实际相交处留白；原过线弦仍由 eraseD 单独覆盖。
    gapD: archD,
    archHalf: L, height: H,
  };
}

/**
 * planBridges(paths, options) -> bridge descriptors for one visible draw group.
 * paths: [{ key, segments, variableName, moduleName, fromVariable }] (no per-edge boxes).
 * options.boxes: shared Set/array of node/variable obstacle boxes, read-only.
 * Pure and total; never mutates inputs. Returns [] for fewer than two drawable paths,
 * degenerate geometry, or when a hard work cap is hit (safe degrade: no bridges).
 */
export function planBridges(paths, options) {
  const opts = options || {};
  const sharedBoxes = opts.boxes || [];
  if (!Array.isArray(paths)) return [];

  const infos = new Map();
  const pieces = [];
  const work = { pieces: 0, pairChecks: 0, raw: 0, aborted: false };

  for (const rawPath of paths) {
    if (!rawPath || !rawPath.key || !Array.isArray(rawPath.segments)) continue;
    const segs = rawPath.segments.filter((s) => {
      if (!s) return false;
      if (s.type === "cubic") return !!(s.p0 && s.p1 && s.p2 && s.p3);
      return !!(s.p0 && s.p1);
    });
    if (segs.length === 0) continue;
    const key = String(rawPath.key);
    infos.set(key, {
      key,
      endpoints: pathEndpoints(segs),
      joints: realJoints(segs),
      variableName: rawPath.variableName,
      moduleName: rawPath.moduleName,
      fromVariable: rawPath.fromVariable,
    });
    for (const seg of segs) {
      const pts = seg.type === "cubic" ? sampleCubic(seg, cubicSampleCount(seg)) : [seg.p0, seg.p1];
      for (let i = 0; i + 1 < pts.length; i += 1) {
        addPieces(pieces, key, pts[i], pts[i + 1], work);
        if (work.aborted) break;
      }
      if (work.aborted) break;
    }
    if (work.aborted) return [];
  }

  if (infos.size < 2 || pieces.length < 2) return [];

  const grid = new Map();
  pieces.forEach((pc, idx) => {
    const minX = Math.min(pc.a.x, pc.b.x), maxX = Math.max(pc.a.x, pc.b.x);
    const minY = Math.min(pc.a.y, pc.b.y), maxY = Math.max(pc.a.y, pc.b.y);
    const x0 = Math.floor(minX / CELL), x1 = Math.floor(maxX / CELL);
    const y0 = Math.floor(minY / CELL), y1 = Math.floor(maxY / CELL);
    for (let cx = x0; cx <= x1; cx += 1) {
      for (let cy = y0; cy <= y1; cy += 1) {
        const ck = cx + "," + cy;
        let arr = grid.get(ck);
        if (!arr) { arr = []; grid.set(ck, arr); }
        arr.push(idx);
      }
    }
  });

  const tested = new Set();
  const raw = [];

  cellLoop:
  for (const arr of grid.values()) {
    for (let i = 0; i < arr.length; i += 1) {
      for (let j = i + 1; j < arr.length; j += 1) {
        // 每个考虑到的片段对都先扣工作预算（含同 key），避免同一条线大量同格片段免费 continue 造成 O(n^2)。
        if (work.pairChecks >= MAX_PAIR_CHECKS || work.raw >= MAX_RAW) break cellLoop;
        work.pairChecks += 1;
        const ia = arr[i], ib = arr[j];
        const pa = pieces[ia], pb = pieces[ib];
        if (pa.key === pb.key) continue;
        const pairKey = ia < ib ? ia + "|" + ib : ib + "|" + ia;
        if (tested.has(pairKey)) continue;
        tested.add(pairKey);

        const hit = segIntersect(pa.a, pa.b, pb.a, pb.b);
        if (!hit) continue;
        const dax = pa.b.x - pa.a.x, day = pa.b.y - pa.a.y;
        const dbx = pb.b.x - pb.a.x, dby = pb.b.y - pb.a.y;
        const la = Math.hypot(dax, day), lb = Math.hypot(dbx, dby);
        if (la < EPS || lb < EPS) continue;
        const uax = dax / la, uay = day / la, ubx = dbx / lb, uby = dby / lb;
        if (Math.abs(uax * uby - uay * ubx) < MIN_SIN) continue;

        const infoA = infos.get(pa.key), infoB = infos.get(pb.key);
        if (!infoA || !infoB) continue;
        const X = hit.x, Y = hit.y;
        if (nearEndpoints(X, Y, infoA, END_PAD) || nearEndpoints(X, Y, infoB, END_PAD)) continue;
        if (isFanShared(infoA, infoB, X, Y, FAN_RADIUS)) continue;
        if (nearJoints(X, Y, infoA, CORNER_PAD) || nearJoints(X, Y, infoB, CORNER_PAD)) continue;
        if (pointInAnyBox(X, Y, sharedBoxes, BOX_PAD)) continue;

        raw.push({ x: X, y: Y, keyA: pa.key, keyB: pb.key, dirA: { x: uax, y: uay }, dirB: { x: ubx, y: uby } });
        work.raw += 1;
        if (work.raw >= MAX_RAW) break cellLoop;
      }
    }
  }

  const clusters = [];
  for (const c of raw) {
    let dup = false;
    for (const cl of clusters) if (dist(c.x, c.y, cl.x, cl.y) <= MERGE_DIST) { dup = true; break; }
    if (!dup) clusters.push(c);
  }

  const selected = [];
  for (const c of clusters) {
    let ok = true;
    for (const s of selected) if (dist(c.x, c.y, s.x, s.y) < MIN_BRIDGE_SEP) { ok = false; break; }
    if (ok) { selected.push(c); if (selected.length >= MAX_BRIDGES) break; }
  }

  return selected.map((c) => buildDescriptor(c));
}
