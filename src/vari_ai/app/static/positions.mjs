/**
 * Pure page-session positions for the canvas.
 *
 * Positions are manual world-coordinate overrides keyed by scope path, item
 * kind and name. They never enter the document, never mutate inputs, and the
 * automatic layout remains the base: entries only replace `x`/`y` when the
 * value is finite. `stableFrame` keeps the SVG window from jumping when a
 * node moves or the graph grows.
 */

const FRAME_TAIL = 20;

function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

function scopePathOf(path) {
  return Array.isArray(path) ? path : [];
}

function parsePositionKey(key) {
  if (typeof key !== "string") {
    return null;
  }
  let segments;
  try {
    segments = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(segments) || segments.length < 2) {
    return null;
  }
  const kind = segments[segments.length - 2];
  const name = segments[segments.length - 1];
  if ((kind !== "module" && kind !== "subgraph" && kind !== "variable")
    || typeof name !== "string") {
    return null;
  }
  return { path: segments.slice(0, -2), kind, name };
}

function finitePoint(entry) {
  return Boolean(entry) && typeof entry === "object"
    && Number.isFinite(entry.x) && Number.isFinite(entry.y);
}

function finiteBox(content) {
  return Boolean(content) && typeof content === "object"
    && Number.isFinite(content.left) && Number.isFinite(content.top)
    && Number.isFinite(content.right) && Number.isFinite(content.bottom);
}

/** Key for one scope's manual position: `[...path, kind, name]`. */
export function positionKey(path, kind, name) {
  return JSON.stringify([...scopePathOf(path), kind, name]);
}

/**
 * Apply the manual positions for `path` on top of an automatic layout.
 * Returns the same layout when no entry belongs to this scope; otherwise a
 * fresh layout with copied entries, overridden finite `x`/`y`, untouched
 * `w`/`h`/`edges`, and `width`/`height` recomputed as the boxes' outer
 * right/bottom edge plus 20. Negative coordinates are supported.
 */
export function applyPositions(layout, positions, path) {
  if (!layout) {
    return layout;
  }
  const scopePath = scopePathOf(path);
  let hasScopeEntry = false;
  if (positions instanceof Map) {
    for (const key of positions.keys()) {
      const parsed = parsePositionKey(key);
      if (parsed !== null && samePath(parsed.path, scopePath)) {
        hasScopeEntry = true;
        break;
      }
    }
  }
  if (!hasScopeEntry) {
    return layout;
  }
  const modules = (layout.modules || []).map((module) => {
    const entry = positions.get(positionKey(scopePath, module.kind, module.name));
    return finitePoint(entry)
      ? { ...module, x: entry.x, y: entry.y }
      : { ...module };
  });
  const variables = (layout.variables || []).map((variable) => {
    const entry = positions.get(positionKey(scopePath, "variable", variable.name));
    return finitePoint(entry)
      ? { ...variable, x: entry.x, y: entry.y }
      : { ...variable };
  });
  let right = -Infinity;
  let bottom = -Infinity;
  for (const box of [...modules, ...variables]) {
    right = Math.max(right, box.x + box.w);
    bottom = Math.max(bottom, box.y + box.h);
  }
  return {
    ...layout,
    width: Number.isFinite(right) ? right + FRAME_TAIL : layout.width,
    height: Number.isFinite(bottom) ? bottom + FRAME_TAIL : layout.height,
    modules,
    variables,
  };
}

/**
 * Copy `positions` and write `startLayout`'s entry for each item offset by
 * `dx`/`dy`. Items absent from the start layout are skipped; the input map,
 * its entries and the start layout are never mutated.
 */
export function withMovedItems(positions, path, items, startLayout, dx, dy) {
  const next = new Map(positions instanceof Map ? positions : []);
  if (!startLayout || !Array.isArray(items)) {
    return next;
  }
  const scopePath = scopePathOf(path);
  for (const item of items) {
    if (!item || typeof item !== "object") {
      continue;
    }
    let entry = null;
    if (item.kind === "variable") {
      entry = (startLayout.variables || []).find((variable) => variable.name === item.name) || null;
    } else if (item.kind === "module" || item.kind === "subgraph") {
      entry = (startLayout.modules || []).find((module) => (
        module.name === item.name && module.kind === item.kind
      )) || null;
    }
    if (!entry || !Number.isFinite(entry.x) || !Number.isFinite(entry.y)) {
      continue;
    }
    next.set(positionKey(scopePath, item.kind, item.name), {
      x: entry.x + dx,
      y: entry.y + dy,
    });
  }
  return next;
}

/** Drop exactly the entries whose parsed scope path equals `path`. */
export function clearScopePositions(positions, path) {
  const next = new Map(positions instanceof Map ? positions : []);
  const scopePath = scopePathOf(path);
  for (const key of [...next.keys()]) {
    const parsed = parsePositionKey(key);
    if (parsed !== null && samePath(parsed.path, scopePath)) {
      next.delete(key);
    }
  }
  return next;
}

/**
 * Compute the SVG world frame for `content` inside `viewport`.
 *
 * The first frame is at least the viewport and centers the content (so a
 * small graph keeps its quiet centered look). Once a frame exists it never
 * shrinks, never moves right/down, and only expands outward: a left/top
 * expansion returns the positive world shift that the DOM adds to the
 * canvas scroll offset, keeping the world-to-screen mapping stable.
 */
export function stableFrame(previous, content, viewport, padding = 24) {
  const pad = Number.isFinite(padding) ? Math.max(0, padding) : 0;
  const box = finiteBox(content) ? content : null;
  const cw = box ? box.right - box.left : 0;
  const ch = box ? box.bottom - box.top : 0;
  const vw = viewport && Number.isFinite(viewport.width) ? viewport.width : 0;
  const vh = viewport && Number.isFinite(viewport.height) ? viewport.height : 0;
  const prev = Boolean(previous) && typeof previous === "object"
    && Number.isFinite(previous.x) && Number.isFinite(previous.y)
    && Number.isFinite(previous.w) && Number.isFinite(previous.h)
    ? previous
    : null;
  if (prev === null) {
    const w = Math.max(cw + 2 * pad, vw);
    const h = Math.max(ch + 2 * pad, vh);
    const left = box ? box.left : 0;
    const top = box ? box.top : 0;
    return {
      frame: { x: left - (w - cw) / 2, y: top - (h - ch) / 2, w, h },
      shiftX: 0,
      shiftY: 0,
    };
  }
  let left = prev.x;
  let top = prev.y;
  let right = prev.x + prev.w;
  let bottom = prev.y + prev.h;
  if (box !== null) {
    left = Math.min(left, box.left - pad);
    top = Math.min(top, box.top - pad);
    right = Math.max(right, box.right + pad);
    bottom = Math.max(bottom, box.bottom + pad);
  }
  return {
    frame: { x: left, y: top, w: right - left, h: bottom - top },
    shiftX: prev.x - left,
    shiftY: prev.y - top,
  };
}
