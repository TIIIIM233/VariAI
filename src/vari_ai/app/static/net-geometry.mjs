/**
 * Pure geometry for variable-network routing.
 *
 * Different variables may cross at isolated points, but their drawn paths must
 * never share a line, touch, or run closer than the minimum stroke spacing.
 * This module answers exactly that question for the *drawn* geometry (route
 * coordinates rounded to the 0.1 px drawing grid) and does nothing else.
 *
 * Curves are flattened by bounded adaptive subdivision into straight chords.
 * Every chord carries an error band that bounds how far the real cubic can lie
 * from its chord, so comparisons are conservative instead of point sampling.
 * Only locally nearby pieces are compared (spatial hash built lazily), and
 * Math.hypot is avoided on the hot path.
 *
 * API:
 *   netProfile(segments)  -> preprocessed profile used by the other functions
 *   netConflict(a, b)     -> null or { kind: "overlap" | "clearance" | "touch", x, y }
 *   netBounds(profile)    -> { left, top, right, bottom }
 */

/** Minimum stroke centre distance for different variables (1.5 px strokes must keep >= 0.5 px gap). */
export const NET_CLEARANCE = 2;
/** Contact tolerance for endpoints, tangency and T shaped junctions. */
export const NET_TOUCH = 0.15;

const DRAW_STEP = 10; // drawing rounds coordinates to 0.1 px
const FLAT_TOL = 0.02; // cubic flattening tolerance (chord error band)
const FLAT_DEPTH = 12; // bounded subdivision
const OVERLAP_BAND = 0.03; // collinear band for straight pieces
const OVERLAP_SIN = 0.02; // |sin| accepted for the collinear test (~1.1 deg)
const CLEARANCE_SIN = 0.05; // |sin| accepted for a parallel run (~2.9 deg)
const CLEARANCE_RUN = 1; // continuous parallel proximity needed to be a conflict
const INTERSECT_SQ = 1e-8; // chord distance below which the chords intersect
const CELL = 12; // spatial hash cell size (px)
const CROSS_DELTA = 0.4; // local arc offset used to tell crossings from touches
const SIDE_MIN = 1e-6;
const CELL_OFFSET = 1 << 20;
const CELL_MUL = 1 << 21;
const GRID_LIMIT = 1 << 20; // hash cell coordinates outside this range bypass it
const MAX_CELLS_PER_PIECE = 256; // longer pieces bypass the hash
const MAX_QUERY_CELLS = 256; // bigger queries fall back to a full piece scan
const NO_BOUNDS = { left: 0, top: 0, right: 0, bottom: 0 };

const clamp01 = (value) => (value < 0 ? 0 : value > 1 ? 1 : value);

const roundCoord = (value) => Math.round(value * DRAW_STEP) / DRAW_STEP;

const cellKey = (gx, gy) => (gx + CELL_OFFSET) * CELL_MUL + (gy + CELL_OFFSET);

/** Split a cubic into flat chords (bounded adaptive subdivision with error bands). */
function flattenCubic(out, seg, x0, y0, x1, y1, x2, y2, x3, y3, depth) {
  const dx = x3 - x0;
  const dy = y3 - y0;
  const chordSq = dx * dx + dy * dy;
  let d1;
  let d2;
  if (chordSq > 1e-12) {
    const inv = 1 / Math.sqrt(chordSq);
    d1 = Math.abs((x1 - x0) * dy - (y1 - y0) * dx) * inv;
    d2 = Math.abs((x2 - x0) * dy - (y2 - y0) * dx) * inv;
  } else {
    // Degenerate chord (loop or backtracking): use the control extent instead.
    const ex1 = x1 - x0;
    const ey1 = y1 - y0;
    const ex2 = x2 - x0;
    const ey2 = y2 - y0;
    d1 = Math.sqrt(ex1 * ex1 + ey1 * ey1);
    d2 = Math.sqrt(ex2 * ex2 + ey2 * ey2);
  }
  const err = d1 > d2 ? d1 : d2;
  if (err <= FLAT_TOL || depth >= FLAT_DEPTH) {
    // A zero chord at the depth cap has no drawable extent; skip it.
    if (chordSq > 1e-12) {
      pushChord(out, seg, x0, y0, x3, y3, err);
    }
    return;
  }
  const x01 = (x0 + x1) / 2;
  const y01 = (y0 + y1) / 2;
  const x12 = (x1 + x2) / 2;
  const y12 = (y1 + y2) / 2;
  const x23 = (x2 + x3) / 2;
  const y23 = (y2 + y3) / 2;
  const x012 = (x01 + x12) / 2;
  const y012 = (y01 + y12) / 2;
  const x123 = (x12 + x23) / 2;
  const y123 = (y12 + y23) / 2;
  const xm = (x012 + x123) / 2;
  const ym = (y012 + y123) / 2;
  flattenCubic(out, seg, x0, y0, x01, y01, x012, y012, xm, ym, depth + 1);
  flattenCubic(out, seg, xm, ym, x123, y123, x23, y23, x3, y3, depth + 1);
}

/** Store one chord with its unit direction, arc length and expanded bounds. */
function pushChord(out, seg, ax, ay, bx, by, err) {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (!(len > 1e-9)) return;
  out.push({
    ax,
    ay,
    bx,
    by,
    len,
    ux: dx / len,
    uy: dy / len,
    err,
    seg,
    s0: 0,
    minx: (ax < bx ? ax : bx) - err,
    miny: (ay < by ? ay : by) - err,
    maxx: (ax > bx ? ax : bx) + err,
    maxy: (ay > by ? ay : by) + err,
  });
}

/**
 * Preprocess route segments (line / cubic, already in drawn coordinates) into a
 * reusable profile. Input segments are never mutated.
 */
export function netProfile(segments) {
  const pieces = [];
  const list = Array.isArray(segments) ? segments : [];
  let start = null;
  let end = null;
  for (let index = 0; index < list.length; index += 1) {
    const segment = list[index];
    if (!segment || typeof segment !== "object") continue;
    const p0 = segment.p0;
    if (!p0) continue;
    const x0 = roundCoord(p0.x);
    const y0 = roundCoord(p0.y);
    if (!Number.isFinite(x0) || !Number.isFinite(y0)) continue;
    let x3;
    let y3;
    if (segment.type === "cubic") {
      const p1 = segment.p1;
      const p2 = segment.p2;
      const p3 = segment.p3;
      if (!p1 || !p2 || !p3) continue;
      const x1 = roundCoord(p1.x);
      const y1 = roundCoord(p1.y);
      const x2 = roundCoord(p2.x);
      const y2 = roundCoord(p2.y);
      x3 = roundCoord(p3.x);
      y3 = roundCoord(p3.y);
      if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2)
        || !Number.isFinite(y2) || !Number.isFinite(x3) || !Number.isFinite(y3)) {
        continue;
      }
      if (!start) start = { x: x0, y: y0 };
      end = { x: x3, y: y3 };
      if (x0 === x1 && y0 === y1 && x0 === x2 && y0 === y2 && x0 === x3 && y0 === y3) {
        continue; // fully degenerate
      }
      flattenCubic(pieces, index, x0, y0, x1, y1, x2, y2, x3, y3, 0);
    } else {
      const p1 = segment.p1;
      if (!p1) continue;
      x3 = roundCoord(p1.x);
      y3 = roundCoord(p1.y);
      if (!Number.isFinite(x3) || !Number.isFinite(y3)) continue;
      if (!start) start = { x: x0, y: y0 };
      end = { x: x3, y: y3 };
      if (x0 === x3 && y0 === y3) continue; // zero length segment
      pushChord(pieces, index, x0, y0, x3, y3, 0);
    }
  }

  let length = 0;
  for (const piece of pieces) {
    piece.s0 = length;
    length += piece.len;
  }

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  if (pieces.length === 0 && start) {
    left = start.x;
    top = start.y;
    right = start.x;
    bottom = start.y;
  }
  for (const piece of pieces) {
    if (piece.minx < left) left = piece.minx;
    if (piece.miny < top) top = piece.miny;
    if (piece.maxx > right) right = piece.maxx;
    if (piece.maxy > bottom) bottom = piece.maxy;
  }
  if (start) {
    if (start.x < left) left = start.x;
    if (start.y < top) top = start.y;
    if (start.x > right) right = start.x;
    if (start.y > bottom) bottom = start.y;
  }
  if (end) {
    if (end.x < left) left = end.x;
    if (end.y < top) top = end.y;
    if (end.x > right) right = end.x;
    if (end.y > bottom) bottom = end.y;
  }
  if (!Number.isFinite(left) || !Number.isFinite(right)) {
    left = NO_BOUNDS.left;
    top = NO_BOUNDS.top;
    right = NO_BOUNDS.right;
    bottom = NO_BOUNDS.bottom;
  }
  return {
    pieces,
    start,
    end,
    length,
    bounds: { left, top, right, bottom },
    grid: null,
  };
}

/** Bounding box of the drawn geometry. */
export function netBounds(profile) {
  const value = asProfile(profile);
  if (!value || !value.bounds) {
    return { left: NO_BOUNDS.left, top: NO_BOUNDS.top, right: NO_BOUNDS.right, bottom: NO_BOUNDS.bottom };
  }
  const bounds = value.bounds;
  return { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom };
}

function asProfile(value) {
  if (!value) return null;
  if (Array.isArray(value)) return netProfile(value);
  return value;
}

/**
 * Build the per-profile spatial hash once; queries stay local. Pieces that
 * would span too many cells (very long lines or absurd coordinates) are kept
 * in a small "large" list instead, so neither building nor querying the hash
 * can blow up memory; callers always add those pieces as candidates.
 */
function ensureGrid(profile) {
  if (profile.grid) return profile.grid;
  const cells = new Map();
  const large = [];
  const pieces = profile.pieces;
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index];
    const x0 = Math.floor(piece.minx / CELL);
    const x1 = Math.floor(piece.maxx / CELL);
    const y0 = Math.floor(piece.miny / CELL);
    const y1 = Math.floor(piece.maxy / CELL);
    if (x0 < -GRID_LIMIT || x1 > GRID_LIMIT || y0 < -GRID_LIMIT || y1 > GRID_LIMIT
      || (x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS_PER_PIECE) {
      large.push(index);
      continue;
    }
    for (let gx = x0; gx <= x1; gx += 1) {
      for (let gy = y0; gy <= y1; gy += 1) {
        const key = cellKey(gx, gy);
        const bucket = cells.get(key);
        if (bucket) bucket.push(index);
        else cells.set(key, [index]);
      }
    }
  }
  profile.grid = { cells, large };
  return profile.grid;
}

/** Is a cell rectangle addressable by the hash without unbounded enumeration? */
function addressable(gx0, gx1, gy0, gy1) {
  if (gx0 < -GRID_LIMIT || gx1 > GRID_LIMIT || gy0 < -GRID_LIMIT || gy1 > GRID_LIMIT) return false;
  return (gx1 - gx0 + 1) * (gy1 - gy0 + 1) <= MAX_QUERY_CELLS;
}

/** Point on the flattened path at an arc length. */
function pointAt(profile, distance) {
  const pieces = profile.pieces;
  const total = profile.length;
  let at = distance < 0 ? 0 : distance > total ? total : distance;
  let lo = 0;
  let hi = pieces.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pieces[mid].s0 <= at) lo = mid;
    else hi = mid - 1;
  }
  const piece = pieces[lo];
  const t = clamp01((at - piece.s0) / piece.len);
  return {
    x: piece.ax + (piece.bx - piece.ax) * t,
    y: piece.ay + (piece.by - piece.ay) * t,
  };
}

/** Closest points between two chords; returns parameters, point on a and squared distance. */
function closestParams(a, b) {
  const d1x = a.bx - a.ax;
  const d1y = a.by - a.ay;
  const d2x = b.bx - b.ax;
  const d2y = b.by - b.ay;
  const rx = a.ax - b.ax;
  const ry = a.ay - b.ay;
  const aa = d1x * d1x + d1y * d1y;
  const ee = d2x * d2x + d2y * d2y;
  const ff = d2x * rx + d2y * ry;
  const cc = d1x * rx + d1y * ry;
  const bb = d1x * d2x + d1y * d2y;
  const denom = aa * ee - bb * bb;
  let s = 0;
  if (denom > 1e-12) s = clamp01((bb * ff - cc * ee) / denom);
  let t = 0;
  if (ee > 1e-12) {
    t = (bb * s + ff) / ee;
    if (t < 0) {
      t = 0;
      s = aa > 1e-12 ? clamp01(-cc / aa) : 0;
    } else if (t > 1) {
      t = 1;
      s = aa > 1e-12 ? clamp01((bb - cc) / aa) : 0;
    }
  } else {
    t = 0;
    s = aa > 1e-12 ? clamp01(-cc / aa) : 0;
  }
  const px = a.ax + d1x * s;
  const py = a.ay + d1y * s;
  const qx = b.ax + d2x * t;
  const qy = b.ay + d2y * t;
  const dx = px - qx;
  const dy = py - qy;
  return { t: s, u: t, d2: dx * dx + dy * dy, px, py };
}

/**
 * Do the two paths actually pass through each other at this contact? Local arc
 * samples on both sides of the contact tell a true crossing (each path moves to
 * the other side of the other's line) from a tangency / T junction.
 */
function crossesAt(a, b, near, profileA, profileB) {
  const px = near.px;
  const py = near.py;
  const sA = a.s0 + near.t * a.len;
  const sB = b.s0 + near.u * b.len;
  const bm = pointAt(profileB, sB - CROSS_DELTA);
  const bp = pointAt(profileB, sB + CROSS_DELTA);
  const cm = a.ux * (bm.y - py) - a.uy * (bm.x - px);
  const cp = a.ux * (bp.y - py) - a.uy * (bp.x - px);
  if (!(cm * cp < 0)) return false;
  if (Math.abs(cm) < SIDE_MIN || Math.abs(cp) < SIDE_MIN) return false;
  const am = pointAt(profileA, sA - CROSS_DELTA);
  const ap = pointAt(profileA, sA + CROSS_DELTA);
  const dm = b.ux * (am.y - py) - b.uy * (am.x - px);
  const dp = b.ux * (ap.y - py) - b.uy * (ap.x - px);
  if (!(dm * dp < 0)) return false;
  return Math.abs(dm) >= SIDE_MIN && Math.abs(dp) >= SIDE_MIN;
}

/**
 * Classify one chord pair. Returns null when the pair is fine, otherwise
 * { kind } plus a representative point; clearance pairs that are too short to
 * decide on their own return { kind: "cover" } so the caller can chain runs.
 */
function classifyPair(a, b, profileA, profileB) {
  const err = a.err + b.err;
  const cross = a.ux * b.uy - a.uy * b.ux;
  const absCross = cross < 0 ? -cross : cross;
  const abx = b.ax - a.ax;
  const aby = b.ay - a.ay;
  const aex = b.bx - a.ax;
  const aey = b.by - a.ay;
  // Signed perpendicular distances: b's endpoints from a's line and reverse.
  const sb0 = a.ux * aby - a.uy * abx;
  const sb1 = a.ux * aey - a.uy * aex;
  const sa0 = b.ux * -aby - b.uy * -abx;
  const sa1 = b.ux * (a.by - b.ay) - b.uy * (a.bx - b.ax);
  const absb0 = sb0 < 0 ? -sb0 : sb0;
  const absb1 = sb1 < 0 ? -sb1 : sb1;
  const absa0 = sa0 < 0 ? -sa0 : sa0;
  const absa1 = sa1 < 0 ? -sa1 : sa1;

  // Shared span when projecting b onto a.
  const t0 = abx * a.ux + aby * a.uy;
  const t1 = aex * a.ux + aey * a.uy;
  const lo = t0 < t1 ? t0 : t1;
  const hi = t0 < t1 ? t1 : t0;
  const start = lo > 0 ? lo : 0;
  const stop = hi < a.len ? hi : a.len;
  const span = stop - start;

  // 1. Same drawn line (any direction, any partial interval).
  const band = OVERLAP_BAND + err;
  if (absCross <= OVERLAP_SIN && span > 1e-9
    && absb0 <= band && absb1 <= band && absa0 <= band && absa1 <= band) {
    const mid = (start + stop) / 2;
    return { kind: "overlap", x: a.ax + a.ux * mid, y: a.ay + a.uy * mid };
  }

  const near = closestParams(a, b);

  // 2. Parallel, same-side runs: stroke spacing and tangency.
  const sbSame = (sb0 > 0 && sb1 > 0) || (sb0 < 0 && sb1 < 0);
  const saSame = (sa0 > 0 && sa1 > 0) || (sa0 < 0 && sa1 < 0);
  if (sbSame && saSame && absCross <= CLEARANCE_SIN) {
    // Cover only the part of b whose perpendicular distance is below the
    // minimum centre distance; a converging pair must not claim the whole run.
    let from = 0;
    let to = 1;
    if (absb0 >= NET_CLEARANCE && absb1 >= NET_CLEARANCE) return null;
    if (absb0 >= NET_CLEARANCE || absb1 >= NET_CLEARANCE) {
      const sign = sb0 > 0 ? 1 : -1;
      const cross1 = (sign * NET_CLEARANCE - sb0) / (sb1 - sb0);
      if (absb0 >= NET_CLEARANCE) from = clamp01(cross1);
      else to = clamp01(cross1);
    }
    if (to - from <= 1e-3) return null;
    const cax = b.ax + (b.bx - b.ax) * from;
    const cay = b.ay + (b.by - b.ay) * from;
    const cbx = b.ax + (b.bx - b.ax) * to;
    const cby = b.ay + (b.by - b.ay) * to;
    const p0 = (cax - a.ax) * a.ux + (cay - a.ay) * a.uy;
    const p1 = (cbx - a.ax) * a.ux + (cby - a.ay) * a.uy;
    const clo = p0 < p1 ? p0 : p1;
    const chi = p0 < p1 ? p1 : p0;
    const cstart = clo > 0 ? clo : 0;
    const cstop = chi < a.len ? chi : a.len;
    const cspan = cstop - cstart;
    if (cspan >= CLEARANCE_RUN) {
      const mid = (cstart + cstop) / 2;
      return { kind: "clearance", x: a.ax + a.ux * mid, y: a.ay + a.uy * mid };
    }
    if (cspan > 1e-3) {
      return { kind: "cover", u0: cstart / a.len, u1: cstop / a.len, x: near.px, y: near.py };
    }
    return null;
  }

  // 3. Chord intersection: a real crossing passes, a junction touches. Pairs
  //    that merely come close without intersecting are not contacts (a
  //    crossing at any angle must not be rejected by its neighbouring chords).
  if (near.d2 <= INTERSECT_SQ) {
    if (crossesAt(a, b, near, profileA, profileB)) return null;
    return { kind: "touch", x: near.px, y: near.py };
  }
  return null;
}

/** Shortest point-to-path distance; used for terminal endpoint contacts. */
function pointTouch(point, target) {
  if (!point) return null;
  const grid = ensureGrid(target);
  const reach = NET_TOUCH + FLAT_TOL;
  const px = point.x;
  const py = point.y;
  const gx0 = Math.floor((px - reach) / CELL);
  const gx1 = Math.floor((px + reach) / CELL);
  const gy0 = Math.floor((py - reach) / CELL);
  const gy1 = Math.floor((py + reach) / CELL);
  const nearPiece = (index) => {
    const piece = target.pieces[index];
    const dx = piece.bx - piece.ax;
    const dy = piece.by - piece.ay;
    const lenSq = dx * dx + dy * dy;
    if (!(lenSq > 0)) return false;
    let t = ((px - piece.ax) * dx + (py - piece.ay) * dy) / lenSq;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = piece.ax + dx * t;
    const qy = piece.ay + dy * t;
    const ex = px - qx;
    const ey = py - qy;
    const limit = NET_TOUCH + piece.err;
    return ex * ex + ey * ey <= limit * limit;
  };
  if (!addressable(gx0, gx1, gy0, gy1)) {
    for (let index = 0; index < target.pieces.length; index += 1) {
      if (nearPiece(index)) return { kind: "touch", x: px, y: py };
    }
    return null;
  }
  for (let gx = gx0; gx <= gx1; gx += 1) {
    for (let gy = gy0; gy <= gy1; gy += 1) {
      const bucket = grid.cells.get(cellKey(gx, gy));
      if (!bucket) continue;
      for (let k = 0; k < bucket.length; k += 1) {
        if (nearPiece(bucket[k])) return { kind: "touch", x: px, y: py };
      }
    }
  }
  for (let k = 0; k < grid.large.length; k += 1) {
    if (nearPiece(grid.large[k])) return { kind: "touch", x: px, y: py };
  }
  return null;
}

/** Chain short parallel-proximity covers into one continuous run. */
function clearanceRun(profile, covers) {
  const pieces = profile.pieces;
  let runStart = -1;
  let runEnd = -1;
  let prevX = null;
  let prevY = null;
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i];
    const contiguous = i > 0 && prevX === piece.ax && prevY === piece.ay;
    if (!contiguous) {
      runStart = -1;
      runEnd = -1;
    }
    prevX = piece.bx;
    prevY = piece.by;
    const flat = covers[i];
    if (!flat) continue;
    const spans = [];
    for (let k = 0; k < flat.length; k += 2) spans.push([flat[k], flat[k + 1]]);
    spans.sort((l, r) => l[0] - r[0]);
    let cur0 = spans[0][0];
    let cur1 = spans[0][1];
    for (let k = 1; k < spans.length; k += 1) {
      const next = spans[k];
      if (next[0] <= cur1 + 1e-9) {
        if (next[1] > cur1) cur1 = next[1];
      } else {
        if (advance(piece, cur0, cur1)) return runConflict(profile, runStart, runEnd);
        cur0 = next[0];
        cur1 = next[1];
      }
    }
    if (advance(piece, cur0, cur1)) return runConflict(profile, runStart, runEnd);
  }
  return null;

  function advance(piece, u0, u1) {
    const s0 = piece.s0 + u0 * piece.len;
    const s1 = piece.s0 + u1 * piece.len;
    if (runStart >= 0 && Math.abs(s0 - runEnd) <= 0.02) {
      if (s1 > runEnd) runEnd = s1;
    } else {
      runStart = s0;
      runEnd = s1;
    }
    return runEnd - runStart >= CLEARANCE_RUN;
  }
}

function runConflict(profile, runStart, runEnd) {
  const point = pointAt(profile, (runStart + runEnd) / 2);
  return { kind: "clearance", x: point.x, y: point.y };
}

/**
 * Conflict between two *different* variable networks, or null.
 * Result: { kind: "overlap" | "clearance" | "touch", x, y }.
 */
export function netConflict(profileA, profileB) {
  const first = asProfile(profileA);
  const second = asProfile(profileB);
  if (!first || !second) return null;
  if (first.pieces.length === 0 || second.pieces.length === 0) return null;

  const ba = first.bounds;
  const bb = second.bounds;
  if (ba.left - NET_CLEARANCE > bb.right || bb.left - NET_CLEARANCE > ba.right
    || ba.top - NET_CLEARANCE > bb.bottom || bb.top - NET_CLEARANCE > ba.bottom) {
    return null;
  }

  // Iterate the profile with fewer pieces; the other one gets a lazy grid.
  let iter = first;
  let other = second;
  if (first.pieces.length > second.pieces.length) {
    iter = second;
    other = first;
  }
  const grid = ensureGrid(other);
  const pieces = iter.pieces;
  const seen = new Uint32Array(other.pieces.length);
  let stamp = 0;
  let covers = null;
  let touch = null;
  let clearance = null;
  let current = 0;
  let overlap = null;
  const consume = (index) => {
    if (seen[index] === stamp) return;
    seen[index] = stamp;
    const piece = pieces[current];
    const candidate = other.pieces[index];
    if (piece.minx - NET_CLEARANCE > candidate.maxx
      || candidate.minx - NET_CLEARANCE > piece.maxx
      || piece.miny - NET_CLEARANCE > candidate.maxy
      || candidate.miny - NET_CLEARANCE > piece.maxy) {
      return;
    }
    const result = classifyPair(piece, candidate, iter, other);
    if (!result) return;
    if (result.kind === "overlap") {
      if (!overlap) overlap = { kind: "overlap", x: result.x, y: result.y };
    } else if (result.kind === "touch") {
      if (!touch) touch = { kind: "touch", x: result.x, y: result.y };
    } else if (result.kind === "clearance") {
      if (!clearance) clearance = { kind: "clearance", x: result.x, y: result.y };
    } else if (result.kind === "cover") {
      if (!covers) covers = new Array(pieces.length);
      const list = covers[current];
      if (list) list.push(result.u0, result.u1);
      else covers[current] = [result.u0, result.u1];
    }
  };

  for (let i = 0; i < pieces.length && !overlap; i += 1) {
    current = i;
    stamp += 1;
    const piece = pieces[i];
    const gx0 = Math.floor((piece.minx - NET_CLEARANCE) / CELL);
    const gx1 = Math.floor((piece.maxx + NET_CLEARANCE) / CELL);
    const gy0 = Math.floor((piece.miny - NET_CLEARANCE) / CELL);
    const gy1 = Math.floor((piece.maxy + NET_CLEARANCE) / CELL);
    if (!addressable(gx0, gx1, gy0, gy1)) {
      // Huge query rectangle: fall back to a full local piece scan instead of
      // enumerating millions of cells. Slower for this piece, never misses.
      for (let index = 0; index < other.pieces.length; index += 1) {
        consume(index);
        if (overlap) break;
      }
      continue;
    }
    scan: for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const bucket = grid.cells.get(cellKey(gx, gy));
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          consume(bucket[k]);
          if (overlap) break scan;
        }
      }
    }
    if (overlap) break;
    for (let k = 0; k < grid.large.length; k += 1) {
      consume(grid.large[k]);
      if (overlap) break;
    }
  }
  if (overlap) return overlap;

  if (!touch && covers) {
    const chained = clearanceRun(iter, covers);
    if (chained) clearance = chained;
  }
  if (touch) return touch;

  // Terminal endpoints are path ends; they may not touch / join another net.
  const terminal = pointTouch(first.start, second) || pointTouch(first.end, second)
    || pointTouch(second.start, first) || pointTouch(second.end, first);
  if (terminal) return terminal;
  return clearance;
}
