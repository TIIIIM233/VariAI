/**
 * Pure default-placement geometry for the editor canvas.
 *
 * A palette click or toolbar-created operator lands near the visible canvas
 * centre without covering existing nodes, ports or variable handles. The
 * caller supplies the already-positioned page layout (positionedLayout()) so
 * manual positions, automatic positions and variables all act as obstacles.
 *
 * The target box is padded for the real port hit targets: a module's side
 * ports and append "+" hotspot reach 10px beyond the box and 20px below it;
 * variable wire handles reach 11px past each side. Obstacles and the moving
 * target both receive that padding, so a free slot keeps the pointer targets
 * of both sides apart, not merely the painted boxes.
 *
 * When the centre is occupied, the exact nearest clear centre is found from
 * the obstacle edges: a closest feasible point lies on a horizontal or
 * vertical boundary of one expanded obstacle. No timer, randomness or DOM
 * access is involved. If that clear slot lies beyond `maxDistance` (the zoom-
 * scaled viewport bound), the old centre is returned as a bounded fallback.
 */

export const DEFAULT_NODE_FOOTPRINT = Object.freeze({ w: 172, h: 64 });

// Extra space beyond the 10px port hit circle/append hotspot and the 11px
// variable wire handles. Top padding covers the node halo/upgrade hint;
// module bottom padding covers the append "+" at box.bottom + 10 (r = 10).
const MODULE_PADDING = Object.freeze({ left: 12, right: 12, top: 14, bottom: 22 });
const VARIABLE_PADDING = Object.freeze({ left: 13, right: 13, top: 6, bottom: 6 });
const VIEWPORT_FLOOR = 640;
const VIEWPORT_FACTOR = 1.25;
const EPSILON = 1e-9;

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function finitePoint(value) {
  return Boolean(value) && finiteNumber(value.x) && finiteNumber(value.y);
}

function positiveBox(value) {
  return Boolean(value)
    && finiteNumber(value.x) && finiteNumber(value.y)
    && finiteNumber(value.w) && finiteNumber(value.h)
    && value.w > 0 && value.h > 0;
}

function paddingFor(kind) {
  return kind === "variable" ? VARIABLE_PADDING : MODULE_PADDING;
}

/**
 * Footprint used before the new node exists in the document (palette click):
 * the largest already-positioned box, with a conservative module/subgraph
 * floor. The inbox target, once present, supplies its real w/h instead.
 */
export function defaultDropFootprint(layout) {
  let width = DEFAULT_NODE_FOOTPRINT.w;
  let height = DEFAULT_NODE_FOOTPRINT.h;
  if (layout && typeof layout === "object") {
    for (const box of [
      ...(Array.isArray(layout.modules) ? layout.modules : []),
      ...(Array.isArray(layout.variables) ? layout.variables : []),
    ]) {
      if (positiveBox(box)) {
        width = Math.max(width, box.w);
        height = Math.max(height, box.h);
      }
    }
  }
  return { w: width, h: height };
}

/** World-space distance bound for the nearest-free-slot sweep at this zoom. */
export function placementSearchDistance(viewportWidth, viewportHeight, zoom) {
  const width = finiteNumber(viewportWidth) && viewportWidth > 0 ? viewportWidth : 0;
  const height = finiteNumber(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  const scale = finiteNumber(zoom) && zoom > 0 ? zoom : 1;
  const diagonal = Math.hypot(width, height) / scale;
  return Math.max(VIEWPORT_FLOOR, diagonal * VIEWPORT_FACTOR);
}

function obstacleKind(entry, fallback) {
  if (fallback === "variable") return "variable";
  return entry && entry.kind === "subgraph" ? "subgraph" : "module";
}

function matchesTarget(target, kind, name) {
  return Boolean(target) && typeof target.name === "string" && target.name !== ""
    && kind === (target.kind === "subgraph" || target.kind === "variable" ? target.kind : "module")
    && name === target.name;
}

function isBlocked(x, y, forbidden) {
  for (const rect of forbidden) {
    if (x > rect.left && x < rect.right && y > rect.top && y < rect.bottom) {
      return true;
    }
  }
  return false;
}

// Nearest point not inside any open forbidden interval, preferring the larger
// coordinate on an exact tie (below/right, matching the placement order).
function nearestFeasibleCoordinate(intervals, value) {
  if (intervals.length === 0) {
    return value;
  }
  const sorted = intervals
    .filter(([start, end]) => end > start)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (!last || start >= last[1]) {
      merged.push([start, end]);
    } else if (end > last[1]) {
      last[1] = end;
    }
  }
  for (const [start, end] of merged) {
    if (value > start && value < end) {
      if (end - value <= value - start) {
        return end;
      }
      return start;
    }
  }
  return value;
}

/**
 * Find the nearest clear centre to `center` for the target box.
 *
 * `layout` is a positioned layout ({ modules, variables }); `target` is an
 * optional { kind, name, w, h } hint. When its name matches an entry already
 * in `layout` (submitOperatorDialog has added the new draft before asking),
 * that entry is excluded from the obstacles so it never blocks its own slot.
 * The input layout and target are never mutated.
 */
export function findDefaultDropPoint({
  center,
  layout = null,
  target = null,
  maxDistance = Infinity,
} = {}) {
  const origin = finitePoint(center) ? { x: center.x, y: center.y } : { x: 0, y: 0 };
  const modules = layout && Array.isArray(layout.modules) ? layout.modules : [];
  const variables = layout && Array.isArray(layout.variables) ? layout.variables : [];
  const hasTargetSize = target && finiteNumber(target.w) && finiteNumber(target.h)
    && target.w > 0 && target.h > 0;
  const size = hasTargetSize
    ? { w: target.w, h: target.h }
    : defaultDropFootprint(layout);
  const targetKind = target && target.kind === "variable" ? "variable" : "module";
  const targetPad = paddingFor(targetKind);
  const halfW = size.w / 2;
  const halfH = size.h / 2;
  const forbidden = [];
  const addObstacle = (box, kind) => {
    if (!positiveBox(box)) return;
    const pad = paddingFor(kind);
    forbidden.push({
      left: box.x - pad.left - targetPad.right - halfW,
      right: box.x + box.w + pad.right + targetPad.left + halfW,
      top: box.y - pad.top - targetPad.bottom - halfH,
      bottom: box.y + box.h + pad.bottom + targetPad.top + halfH,
    });
  };
  for (const entry of modules) {
    if (!entry || typeof entry !== "object") continue;
    const kind = obstacleKind(entry, "module");
    if (matchesTarget(target, kind === "subgraph" ? "subgraph" : "module", entry.name)) continue;
    addObstacle(entry, kind);
  }
  for (const entry of variables) {
    if (!entry || typeof entry !== "object") continue;
    if (matchesTarget(target, "variable", entry.name)) continue;
    addObstacle(entry, "variable");
  }

  if (forbidden.length === 0 || !isBlocked(origin.x, origin.y, forbidden)) {
    return origin;
  }

  const xCandidates = new Set([origin.x]);
  const yCandidates = new Set([origin.y]);
  for (const rect of forbidden) {
    xCandidates.add(rect.left);
    xCandidates.add(rect.right);
    yCandidates.add(rect.top);
    yCandidates.add(rect.bottom);
  }

  let best = null;
  const consider = (x, y) => {
    if (!finiteNumber(x) || !finiteNumber(y) || isBlocked(x, y, forbidden)) {
      return;
    }
    const distance = (x - origin.x) ** 2 + (y - origin.y) ** 2;
    if (!best || distance < best.distance - EPSILON) {
      best = { x, y, distance };
      return;
    }
    if (Math.abs(distance - best.distance) <= EPSILON) {
      if (y > best.y + EPSILON || (Math.abs(y - best.y) <= EPSILON && x > best.x + EPSILON)) {
        best = { x, y, distance };
      }
    }
  };

  // Vertical boundary sweep: fix every obstacle-edge x and solve for the
  // nearest feasible y. A closest free point lies on such a boundary or on a
  // horizontal boundary handled below; the origin's own row/column covers
  // the cardinal exits (above, below, left, right).
  for (const x of xCandidates) {
    const intervals = [];
    for (const rect of forbidden) {
      if (x > rect.left && x < rect.right) {
        intervals.push([rect.top, rect.bottom]);
      }
    }
    consider(x, nearestFeasibleCoordinate(intervals, origin.y));
  }
  for (const y of yCandidates) {
    const intervals = [];
    for (const rect of forbidden) {
      if (y > rect.top && y < rect.bottom) {
        intervals.push([rect.left, rect.right]);
      }
    }
    consider(nearestFeasibleCoordinate(intervals, origin.x), y);
  }

  if (!best) {
    return origin;
  }
  const limit = finiteNumber(maxDistance) && maxDistance >= 0 ? maxDistance : Infinity;
  if (limit !== Infinity && Math.sqrt(best.distance) > limit + EPSILON) {
    return origin;
  }
  return { x: best.x, y: best.y };
}
