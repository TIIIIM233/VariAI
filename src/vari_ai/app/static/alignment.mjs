/**
 * Page-only alignment helpers: smart snapping guides, batch arrange and nudge.
 *
 * The pure functions here are DOM-free so the geometry and position-map rules
 * run under `node --test`. `createAlignment(api)` is the thin shell that draws
 * reference lines into an SVG overlay and reads the read-only context; it never
 * records history or mutates the document. Arrange/nudge return a fresh
 * positions Map (or null when nothing changes) and the unified entry records
 * history through the existing pipeline.
 */

import { positionKey, withMovedItems } from "./positions.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const EPS = 1e-6;

/** Snapping distance in screen pixels; converted to world units by zoom. */
export const SNAP_SCREEN_PX = 5;
const GUIDE_EXT_SCREEN_PX = 6;
const TICK_SCREEN_PX = 4;

const ALIGN_MODES = new Set(["left", "center-x", "right", "top", "center-y", "bottom"]);
const DISTRIBUTE_MODES = new Set(["distribute-x", "distribute-y"]);
const MOVABLE_KINDS = new Set(["module", "subgraph", "variable"]);

function finiteNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

/** Normalise a layout node/variable into a box with edge and centre anchors. */
export function boxOf(entry, kind) {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const { x, y, w, h } = entry;
  if (![x, y, w, h].every(Number.isFinite)) {
    return null;
  }
  const resolvedKind = kind === "subgraph"
    ? "subgraph"
    : kind === "variable" ? "variable" : "module";
  return {
    name: entry.name,
    kind: resolvedKind,
    x, y, w, h,
    left: x,
    top: y,
    right: x + w,
    bottom: y + h,
    cx: x + w / 2,
    cy: y + h / 2,
  };
}

/** All movable boxes in stable layout order: modules (incl. subgraphs), then variables. */
export function layoutBoxes(layout) {
  if (!layout || typeof layout !== "object") {
    return [];
  }
  const out = [];
  const modules = Array.isArray(layout.modules) ? layout.modules : [];
  for (const module of modules) {
    if (!module || typeof module !== "object") {
      continue;
    }
    const kind = module.kind === "subgraph" ? "subgraph" : "module";
    const box = boxOf(module, kind);
    if (box) {
      out.push(box);
    }
  }
  const variables = Array.isArray(layout.variables) ? layout.variables : [];
  for (const variable of variables) {
    if (!variable || typeof variable !== "object") {
      continue;
    }
    const box = boxOf(variable, "variable");
    if (box) {
      out.push(box);
    }
  }
  return out;
}

function idOf(kind, name) {
  return JSON.stringify([kind, name]);
}

function movingIdSet(items) {
  const ids = new Set();
  if (!Array.isArray(items)) {
    return ids;
  }
  for (const item of items) {
    if (!item || typeof item !== "object" || !MOVABLE_KINDS.has(item.kind)) {
      continue;
    }
    ids.add(idOf(item.kind, item.name));
  }
  return ids;
}

/** Match selection items to their current layout boxes, skipping invalid/unknown entries. */
function resolveSelected(layout, selection) {
  const byId = new Map();
  for (const box of layoutBoxes(layout)) {
    byId.set(idOf(box.kind, box.name), box);
  }
  const result = [];
  const seen = new Set();
  if (!Array.isArray(selection)) {
    return result;
  }
  for (const item of selection) {
    if (!item || typeof item !== "object" || !MOVABLE_KINDS.has(item.kind)) {
      continue;
    }
    const id = idOf(item.kind, item.name);
    if (seen.has(id)) {
      continue;
    }
    const box = byId.get(id);
    if (!box) {
      continue;
    }
    seen.add(id);
    result.push({ item, box });
  }
  return result;
}

function xAnchors(box) {
  return [
    { at: box.left, type: "edge" },
    { at: box.cx, type: "center" },
    { at: box.right, type: "edge" },
  ];
}

function yAnchors(box) {
  return [
    { at: box.top, type: "edge" },
    { at: box.cy, type: "center" },
    { at: box.bottom, type: "edge" },
  ];
}

/**
 * Nearest edge/centre alignment for one axis. A zero-residual (already exact)
 * match is reported as `perfect`: the caller locks the axis to the current
 * delta so a nearby but worse target cannot pull the move away. Non-zero
 * candidates within threshold are returned as `candidate`, nearest first; ties
 * keep the first candidate in stable layout order.
 */
function bestAlign({ sources, statics, axis, delta, threshold }) {
  const isX = axis === "x";
  let perfect = false;
  let candidate = null;
  for (const moving of sources) {
    const movingAnchors = isX ? xAnchors(moving) : yAnchors(moving);
    for (const target of statics) {
      const targetAnchors = isX ? xAnchors(target) : yAnchors(target);
      for (const ma of movingAnchors) {
        for (const sa of targetAnchors) {
          const exact = sa.at - ma.at;
          const residual = exact - delta;
          const abs = Math.abs(residual);
          if (abs > threshold) {
            continue;
          }
          if (abs <= EPS) {
            perfect = true;
            continue;
          }
          if (candidate === null || abs < candidate.abs - EPS) {
            candidate = { exact, abs, moving, target, coord: sa.at };
          }
        }
      }
    }
  }
  return { perfect, candidate };
}

function alignGuide(axis, found, dx, dy, ext) {
  const { moving, target, coord } = found;
  if (axis === "x") {
    const from = Math.min(moving.top + dy, target.top) - ext;
    const to = Math.max(moving.bottom + dy, target.bottom) + ext;
    return { kind: "align", axis: "x", coord, from, to };
  }
  const from = Math.min(moving.left + dx, target.left) - ext;
  const to = Math.max(moving.right + dx, target.right) + ext;
  return { kind: "align", axis: "y", coord, from, to };
}

/**
 * Equal-gap smart spacing: snap a moving box centred between its nearest
 * flanking neighbours on one axis. Flanking neighbours must share the same row
 * (x spacing) or column (y spacing); far objects on another line are ignored so
 * they cannot hijack the neighbour choice. Neighbours are picked from the
 * proposed position (with threshold tolerance); snapped gaps must be
 * non-negative and equal. An already exact centre is a perfect lock (no marker,
 * blocks worse alternatives); otherwise the nearest within-threshold spacing
 * candidate is returned with its marker guide.
 */
function bestSpacing({ moving, statics, axis, delta, otherDelta, threshold }) {
  const isX = axis === "x";
  let perfect = false;
  let candidate = null;
  for (const m of moving) {
    const lead = (isX ? m.left : m.top) + delta;
    const trail = (isX ? m.right : m.bottom) + delta;
    const mPerpLead = (isX ? m.top : m.left) + otherDelta;
    const mPerpTrail = (isX ? m.bottom : m.right) + otherDelta;
    let before = null;
    let after = null;
    for (const s of statics) {
      const sPerpLead = isX ? s.top : s.left;
      const sPerpTrail = isX ? s.bottom : s.right;
      const perpGap = sPerpTrail < mPerpLead
        ? mPerpLead - sPerpTrail
        : sPerpLead > mPerpTrail
          ? sPerpLead - mPerpTrail
          : 0;
      if (perpGap > threshold) {
        continue;
      }
      const sLead = isX ? s.left : s.top;
      const sTrail = isX ? s.right : s.bottom;
      if (sTrail <= lead + threshold) {
        const beforeTrail = before ? (isX ? before.right : before.bottom) : -Infinity;
        if (before === null || sTrail > beforeTrail) {
          before = s;
        }
      }
      if (sLead >= trail - threshold) {
        const afterLead = after ? (isX ? after.left : after.top) : Infinity;
        if (after === null || sLead < afterLead) {
          after = s;
        }
      }
    }
    if (!before || !after || before === after) {
      continue;
    }
    const beforeTrail = isX ? before.right : before.bottom;
    const afterLead = isX ? after.left : after.top;
    const mStart = isX ? m.left : m.top;
    const mEnd = isX ? m.right : m.bottom;
    const exact = (beforeTrail + afterLead - mStart - mEnd) / 2;
    const residual = exact - delta;
    const abs = Math.abs(residual);
    if (abs > threshold) {
      continue;
    }
    const leadExact = mStart + exact;
    const trailExact = mEnd + exact;
    const gapBefore = leadExact - beforeTrail;
    const gapAfter = afterLead - trailExact;
    if (gapBefore < -EPS || gapAfter < -EPS || Math.abs(gapBefore - gapAfter) > EPS) {
      continue;
    }
    if (abs <= EPS) {
      perfect = true;
      continue;
    }
    if (candidate === null || abs < candidate.abs - EPS) {
      const guide = isX
        ? {
            kind: "spacing",
            axis: "x",
            y: m.cy + otherDelta,
            gaps: [[before.right, leadExact], [trailExact, after.left]],
          }
        : {
            kind: "spacing",
            axis: "y",
            x: m.cx + otherDelta,
            gaps: [[before.bottom, leadExact], [trailExact, after.top]],
          };
      candidate = { exact, abs, guide };
    }
  }
  return { perfect, candidate };
}

/**
 * Pure snap computation. `layout` is the drag start layout, `items` the dragged
 * selection, dx/dy the proposed total world deltas. Returns the snapped
 * `{ dx, dy }` and the guide descriptors to draw. Alt disables snapping.
 */
export function computeSnap(options = {}) {
  const dx = finiteNumber(options.dx, 0);
  const dy = finiteNumber(options.dy, 0);
  const threshold = finiteNumber(options.threshold, SNAP_SCREEN_PX);
  const ext = finiteNumber(options.ext, GUIDE_EXT_SCREEN_PX);
  const empty = { dx, dy, guides: [] };
  if (options.altKey === true) {
    return empty;
  }
  const boxes = layoutBoxes(options.layout);
  if (boxes.length === 0 || movingIdSet(options.items).size === 0) {
    return empty;
  }
  const ids = movingIdSet(options.items);
  const moving = [];
  const statics = [];
  for (const box of boxes) {
    if (ids.has(idOf(box.kind, box.name))) {
      moving.push(box);
    } else {
      statics.push(box);
    }
  }
  if (moving.length === 0 || statics.length === 0) {
    return empty;
  }

  // A multi-selection also snaps as a group via its aggregate bounding box;
  // individual members keep their relative positions because one delta moves all.
  const sources = [...moving];
  if (moving.length >= 2) {
    const gLeft = Math.min(...moving.map((b) => b.left));
    const gRight = Math.max(...moving.map((b) => b.right));
    const gTop = Math.min(...moving.map((b) => b.top));
    const gBottom = Math.max(...moving.map((b) => b.bottom));
    sources.push({
      left: gLeft, right: gRight, top: gTop, bottom: gBottom,
      cx: (gLeft + gRight) / 2, cy: (gTop + gBottom) / 2, isGroup: true,
    });
  }

  const guides = [];
  let snappedDx = dx;
  let snappedDy = dy;

  // Each axis: a perfect match locks the delta and blocks worse alternatives;
  // otherwise edge/centre alignment takes precedence over equal spacing.
  const xAlign = bestAlign({ sources, statics, axis: "x", delta: dx, threshold });
  const xSpace = xAlign.perfect
    ? { perfect: false, candidate: null }
    : bestSpacing({ moving, statics, axis: "x", delta: dx, otherDelta: dy, threshold });
  if (xAlign.perfect || xSpace.perfect) {
    snappedDx = dx;
  } else if (xAlign.candidate) {
    snappedDx = xAlign.candidate.exact;
    guides.push(alignGuide("x", xAlign.candidate, dx, dy, ext));
  } else if (xSpace.candidate) {
    snappedDx = xSpace.candidate.exact;
    guides.push(xSpace.candidate.guide);
  }

  const yAlign = bestAlign({ sources, statics, axis: "y", delta: dy, threshold });
  const ySpace = yAlign.perfect
    ? { perfect: false, candidate: null }
    : bestSpacing({ moving, statics, axis: "y", delta: dy, otherDelta: dx, threshold });
  if (yAlign.perfect || ySpace.perfect) {
    snappedDy = dy;
  } else if (yAlign.candidate) {
    snappedDy = yAlign.candidate.exact;
    guides.push(alignGuide("y", yAlign.candidate, dx, dy, ext));
  } else if (ySpace.candidate) {
    snappedDy = ySpace.candidate.exact;
    guides.push(ySpace.candidate.guide);
  }

  return { dx: snappedDx, dy: snappedDy, guides };
}

function selectionBBox(resolved) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const { box } of resolved) {
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.right);
    bottom = Math.max(bottom, box.bottom);
  }
  return { left, top, right, bottom, cx: (left + right) / 2, cy: (top + bottom) / 2 };
}

/**
 * Batch arrange the current selection. Alignment modes need at least two
 * items; distribution needs three. Returns a fresh positions Map with absolute
 * targets, or null when there is nothing valid to do. The input Map, layout and
 * selection are never mutated; history is recorded by the unified caller.
 */
export function arrangePositions(options = {}) {
  const { positions, path, layout, selection, mode } = options;
  if (!ALIGN_MODES.has(mode) && !DISTRIBUTE_MODES.has(mode)) {
    return null;
  }
  if (!layout || !Array.isArray(selection)) {
    return null;
  }
  const resolved = resolveSelected(layout, selection);
  const count = resolved.length;
  const distribute = DISTRIBUTE_MODES.has(mode);
  if (distribute ? count < 3 : count < 2) {
    return null;
  }

  const bbox = selectionBBox(resolved);
  const next = new Map(positions instanceof Map ? positions : []);
  let moved = 0;
  const write = (item, x, y) => {
    next.set(positionKey(path, item.kind, item.name), { x, y });
    moved += 1;
  };

  if (distribute) {
    const axisX = mode === "distribute-x";
    const sorted = [...resolved].sort((p, q) => {
      const leadP = axisX ? p.box.x : p.box.y;
      const leadQ = axisX ? q.box.x : q.box.y;
      if (leadP !== leadQ) {
        return leadP - leadQ;
      }
      const crossP = axisX ? p.box.y : p.box.x;
      const crossQ = axisX ? q.box.y : q.box.x;
      if (crossP !== crossQ) {
        return crossP - crossQ;
      }
      return String(p.item.name).localeCompare(String(q.item.name));
    });
    const spanLead = axisX ? bbox.left : bbox.top;
    const spanTrail = axisX ? bbox.right : bbox.bottom;
    const totalSize = sorted.reduce((sum, r) => sum + (axisX ? r.box.w : r.box.h), 0);
    const span = spanTrail - spanLead;
    const freeSpace = span - totalSize;
    if (freeSpace < -EPS) {
      // Overlap makes equal non-negative gaps impossible within the fixed span;
      // do not write negative spacing or push nodes into the wider graph.
      return null;
    }
    const gap = Math.max(0, freeSpace) / (sorted.length - 1);
    let cursor = spanLead;
    for (const { item, box } of sorted) {
      const targetLead = cursor;
      const currentLead = axisX ? box.x : box.y;
      if (Math.abs(targetLead - currentLead) > EPS) {
        if (axisX) {
          write(item, targetLead, box.y);
        } else {
          write(item, box.x, targetLead);
        }
      }
      cursor = targetLead + (axisX ? box.w : box.h) + gap;
    }
  } else {
    for (const { item, box } of resolved) {
      let tx = box.x;
      let ty = box.y;
      if (mode === "left") {
        tx = bbox.left;
      } else if (mode === "right") {
        tx = bbox.right - box.w;
      } else if (mode === "center-x") {
        tx = bbox.cx - box.w / 2;
      } else if (mode === "top") {
        ty = bbox.top;
      } else if (mode === "bottom") {
        ty = bbox.bottom - box.h;
      } else if (mode === "center-y") {
        ty = bbox.cy - box.h / 2;
      }
      if (Math.abs(tx - box.x) > EPS || Math.abs(ty - box.y) > EPS) {
        write(item, tx, ty);
      }
    }
  }

  if (moved === 0) {
    return null;
  }
  return next;
}

/**
 * Keyboard nudge: move every selected item by a world delta. Reuses the same
 * positions copy/match path as dragging. Returns a fresh Map or null when the
 * delta is zero or no selected item is movable.
 */
export function nudgePositions(options = {}) {
  const { positions, path, layout, selection } = options;
  const dx = finiteNumber(options.dx, 0);
  const dy = finiteNumber(options.dy, 0);
  if (dx === 0 && dy === 0) {
    return null;
  }
  if (!layout || !Array.isArray(selection)) {
    return null;
  }
  if (resolveSelected(layout, selection).length === 0) {
    return null;
  }
  return withMovedItems(positions, path, selection, layout, dx, dy);
}

/**
 * Factory for the alignment shell. The entry/integration group constructs one
 * instance with the shared api and calls snap/clear during drag and
 * arrange/nudge from menus and keys. The shell only draws guides and reads
 * context; returned Maps are committed with unified history by the caller.
 */
export function createAlignment(api) {
  let group = null;

  function svgElement() {
    return api && api.svg ? api.svg : null;
  }

  function ownerDocument() {
    const svg = svgElement();
    if (svg && svg.ownerDocument) {
      return svg.ownerDocument;
    }
    if (typeof document !== "undefined") {
      return document;
    }
    return null;
  }

  function readContext() {
    try {
      if (api && typeof api.context === "function") {
        return api.context() || {};
      }
    } catch {
      // A broken context must never break a drag or a menu action.
    }
    return {};
  }

  function currentZoom() {
    const view = readContext().view;
    const zoom = view && view.zoom;
    return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  }

  function removeGroup() {
    const svg = svgElement();
    if (!group) {
      return;
    }
    try {
      if (group.parentNode && typeof group.parentNode.removeChild === "function") {
        group.parentNode.removeChild(group);
      } else if (svg && typeof svg.removeChild === "function") {
        svg.removeChild(group);
      }
    } catch {
      // The SVG may already have been redrawn; dropping the reference is enough.
    }
    group = null;
  }

  function ensureGroup() {
    const svg = svgElement();
    const doc = ownerDocument();
    if (!svg || !doc || typeof doc.createElementNS !== "function") {
      return null;
    }
    if (group && typeof svg.contains === "function" && svg.contains(group)) {
      return group;
    }
    removeGroup();
    let g;
    try {
      g = doc.createElementNS(SVG_NS, "g");
      g.setAttribute("class", "alignment-guides");
      g.setAttribute("pointer-events", "none");
      if (g.style) {
        g.style.pointerEvents = "none";
      }
      svg.appendChild(g);
    } catch {
      return null;
    }
    group = g;
    return g;
  }

  function makeLine(parent, x1, y1, x2, y2, className) {
    const doc = ownerDocument();
    if (!doc || !parent) {
      return null;
    }
    let line;
    try {
      line = doc.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", x1);
      line.setAttribute("y1", y1);
      line.setAttribute("x2", x2);
      line.setAttribute("y2", y2);
      line.setAttribute("class", className);
      line.setAttribute("pointer-events", "none");
      if (line.style) {
        line.style.pointerEvents = "none";
        line.style.fill = "none";
      }
      parent.appendChild(line);
    } catch {
      return null;
    }
    return line;
  }

  function drawGuide(parent, guide, tick) {
    if (guide.kind === "spacing") {
      if (guide.axis === "x") {
        const y = guide.y;
        for (const gap of guide.gaps) {
          const start = gap[0];
          const end = gap[1];
          makeLine(parent, start, y, end, y, "alignment-guide-spacing");
          makeLine(parent, start, y - tick, start, y + tick, "alignment-guide-tick");
          makeLine(parent, end, y - tick, end, y + tick, "alignment-guide-tick");
        }
      } else {
        const x = guide.x;
        for (const gap of guide.gaps) {
          const start = gap[0];
          const end = gap[1];
          makeLine(parent, x, start, x, end, "alignment-guide-spacing");
          makeLine(parent, x - tick, start, x + tick, start, "alignment-guide-tick");
          makeLine(parent, x - tick, end, x + tick, end, "alignment-guide-tick");
        }
      }
      return;
    }
    if (guide.axis === "x") {
      makeLine(parent, guide.coord, guide.from, guide.coord, guide.to, "alignment-guide-line");
    } else {
      makeLine(parent, guide.from, guide.coord, guide.to, guide.coord, "alignment-guide-line");
    }
  }

  function renderGuides(guides) {
    removeGroup();
    if (!Array.isArray(guides) || guides.length === 0) {
      return;
    }
    const parent = ensureGroup();
    if (!parent) {
      return;
    }
    const zoom = currentZoom();
    const tick = TICK_SCREEN_PX / zoom;
    for (const guide of guides) {
      try {
        drawGuide(parent, guide, tick);
      } catch {
        // One bad guide must not prevent the rest from rendering.
      }
    }
  }

  function snap(payload = {}) {
    const zoom = currentZoom();
    const result = computeSnap({
      ...payload,
      threshold: SNAP_SCREEN_PX / zoom,
      ext: GUIDE_EXT_SCREEN_PX / zoom,
      tick: TICK_SCREEN_PX / zoom,
    });
    renderGuides(result.guides);
    return { dx: result.dx, dy: result.dy };
  }

  function clear() {
    renderGuides([]);
  }

  function arrange(mode) {
    const c = readContext();
    return arrangePositions({
      positions: c.positions,
      path: c.path,
      layout: c.layout,
      selection: c.selection,
      mode,
    });
  }

  function nudge(dx, dy) {
    const c = readContext();
    return nudgePositions({
      positions: c.positions,
      path: c.path,
      layout: c.layout,
      selection: c.selection,
      dx,
      dy,
    });
  }

  return { snap, clear, arrange, nudge };
}

export default { createAlignment, computeSnap, arrangePositions, nudgePositions };
