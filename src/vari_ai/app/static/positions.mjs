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

function isSubgraphNode(node) {
  return Boolean(node) && typeof node === "object" && !Array.isArray(node)
    && !Object.hasOwn(node, "op")
    && Boolean(node.variables) && typeof node.variables === "object"
    && !Array.isArray(node.variables)
    && Boolean(node.modules) && typeof node.modules === "object"
    && !Array.isArray(node.modules);
}

function scopeItemExists(scope, kind, name) {
  if (!scope || typeof scope !== "object") {
    return false;
  }
  if (kind === "variable") {
    return Boolean(scope.variables) && typeof scope.variables === "object"
      && Object.hasOwn(scope.variables, name);
  }
  if (!scope.modules || typeof scope.modules !== "object" || !Object.hasOwn(scope.modules, name)) {
    return false;
  }
  const node = scope.modules[name];
  if (kind === "subgraph") {
    return isSubgraphNode(node);
  }
  if (kind === "module") {
    return Boolean(node) && typeof node === "object" && !Array.isArray(node) && !isSubgraphNode(node);
  }
  return false;
}

/**
 * Drop page-only positions whose item no longer exists in `scope` at `path`.
 * Only overrides owned by that exact parent scope are considered: grouping it
 * removes swallowed modules and moved private variables, so later items with
 * the same names must not inherit those old coordinates. Other scopes and
 * malformed keys are left untouched, and the input map is never mutated.
 */
export function pruneScopePositions(positions, path, scope) {
  const next = new Map(positions instanceof Map ? positions : []);
  const scopePath = scopePathOf(path);
  for (const key of [...next.keys()]) {
    const parsed = parsePositionKey(key);
    if (parsed === null || !samePath(parsed.path, scopePath)) {
      continue;
    }
    if (!scopeItemExists(scope, parsed.kind, parsed.name)) {
      next.delete(key);
    }
  }
  return next;
}

/**
 * Move every newly declared variable from its old source-layout coordinate by
 * the same world delta as the copied roots. `variableMap` is old name -> new
 * name (a Map so prototype-like names stay ordinary keys); shared inputs and
 * untouched existing variables are never in it. Missing sources stay on the
 * automatic layout. Keys in `skipKeys` (targets the caller already positioned)
 * are left alone so no item is shifted twice.
 */
export function offsetVariablePositions(
  positions,
  path,
  sourceLayout,
  variableMap,
  dx,
  dy,
  skipKeys = new Set(),
) {
  const next = new Map(positions instanceof Map ? positions : []);
  if (!sourceLayout || !(variableMap instanceof Map)) {
    return next;
  }
  const skip = skipKeys instanceof Set
    ? skipKeys
    : new Set(Array.isArray(skipKeys) ? skipKeys : []);
  const deltaX = Number.isFinite(dx) ? dx : 0;
  const deltaY = Number.isFinite(dy) ? dy : 0;
  const scopePath = scopePathOf(path);
  const sources = new Map();
  for (const variable of sourceLayout.variables || []) {
    if (variable && typeof variable.name === "string"
      && Number.isFinite(variable.x) && Number.isFinite(variable.y)) {
      sources.set(variable.name, variable);
    }
  }
  for (const [oldName, newName] of variableMap) {
    if (typeof oldName !== "string" || typeof newName !== "string") {
      continue;
    }
    const key = positionKey(scopePath, "variable", newName);
    if (skip.has(key)) {
      continue;
    }
    const source = sources.get(oldName);
    if (!source) {
      continue;
    }
    next.set(key, { x: source.x + deltaX, y: source.y + deltaY });
  }
  return next;
}

/**
 * Top-left for a new subgraph that should keep the old group's centre. The
 * group box is the union of the named leaf-module boxes in `layout`; a missing
 * or unusable target box returns null so callers can keep automatic layout.
 */
export function groupCenterPosition(layout, names, targetBox) {
  if (!layout || !Array.isArray(layout.modules) || !Array.isArray(names)) {
    return null;
  }
  if (!targetBox || !Number.isFinite(targetBox.w) || !Number.isFinite(targetBox.h)
    || targetBox.w <= 0 || targetBox.h <= 0) {
    return null;
  }
  const wanted = new Set(names.filter((name) => typeof name === "string"));
  if (wanted.size === 0) {
    return null;
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const module of layout.modules) {
    if (!module || module.kind !== "module" || !wanted.has(module.name)) {
      continue;
    }
    if (![module.x, module.y, module.w, module.h].every(Number.isFinite)) {
      continue;
    }
    left = Math.min(left, module.x);
    top = Math.min(top, module.y);
    right = Math.max(right, module.x + module.w);
    bottom = Math.max(bottom, module.y + module.h);
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) {
    return null;
  }
  return {
    x: (left + right) / 2 - targetBox.w / 2,
    y: (top + bottom) / 2 - targetBox.h / 2,
  };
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
