/**
 * Read-only, in-place subgraph previews: pure hierarchy state and geometry.
 *
 * `previewLayout(layout, options)` takes the parent layer layout that the
 * editor already painted (with parent positions applied) and turns each
 * expanded subgraph module into a larger preview card. It never mutates the
 * document, the layout, positions or the expanded Set, and it never writes to
 * the model/history. Collapsing returns the input layout by identity.
 *
 * Each expanded card is a module entry whose `x/y/w/h` describe the full card
 * in parent-world coordinates (40px header included), with the usual port
 * lists and parent edges untouched. Its `.preview` is plain data:
 *   { layout, nodes, path, scale, dx, dy, content }
 * where `layout` is the inner-world layout (layoutScope + inner positions +
 * recursive previews), `nodes` is the child scope modules object, `path` is
 * the full child scope path, and every inner point maps to parent-world as
 *   parent = (dx + scale * inner.x, dy + scale * inner.y).
 * `content` is the unscaled inner ink bounds: the module/variable boxes plus
 * every routed edge's control polygon (lines and cubic control points), so a
 * route that folds outside the boxes is still framed even with negative
 * positions. The view and this measurement use the same `planEdgeRoutes`.
 *
 * `scale` is clamped to [0.4, 1]; content shrinks toward a 960x640 target and
 * cards keep at least 224x96 with a 16px pad on the left, right, top of the
 * body (below the 40px header) and bottom. Cards stay anchored
 * where they were unless they collide with another expanded card; only boxes
 * that overlap a card (plus their deterministic push chain) move, by the
 * smaller positive x/y displacement, keeping a 24px clearance. Unrelated
 * nodes, parent edges and all port declarations are preserved.
 */

import { getScope, isSubgraph } from "./doc.mjs";
import { layoutScope } from "./layout.mjs";
import { applyPositions } from "./positions.mjs";
import { planEdgeRoutes } from "./routing.mjs";
import { boundaryHints } from "./subgraph.mjs";

const FRAME_TAIL = 20;
const HEADER_HEIGHT = 40;
const CARD_PAD_X = 16;
const CARD_PAD_TOP = 16;
const CARD_PAD_BOTTOM = 16;
const CARD_MIN_WIDTH = 224;
const CARD_MIN_HEIGHT = 96;
const MIN_CONTENT_HEIGHT = 40;
const MAX_CONTENT_WIDTH = 960;
const MAX_CONTENT_HEIGHT = 640;
const MIN_SCALE = 0.4;
const MAX_SCALE = 1;
const AVOID_GAP = 24;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

// --- expanded-set state ---------------------------------------------------

/** Whether a parsed position key lies at or under the full path. */
function isPathUnder(key, fullPath) {
  if (typeof key !== "string") {
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(key);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length < fullPath.length) {
    return false;
  }
  return fullPath.every((segment, index) => parsed[index] === segment);
}

/** The subgraph scope at `fullPath`, or null when any step is not a subgraph. */
function subgraphScopeAt(doc, fullPath) {
  if (!isPlainObject(doc) || !Array.isArray(fullPath)) {
    return null;
  }
  let scope = doc;
  for (const segment of fullPath) {
    if (typeof segment !== "string" || !isPlainObject(scope)
      || !isPlainObject(scope.modules) || !Object.hasOwn(scope.modules, segment)) {
      return null;
    }
    const node = scope.modules[segment];
    if (!isSubgraph(node)) {
      return null;
    }
    scope = node;
  }
  return scope;
}

/** Every subgraph key at or below `basePath`, target included, deterministic. */
function subgraphKeys(scope, basePath) {
  const keys = [];
  const visit = (node, path) => {
    keys.push(JSON.stringify(path));
    if (!isPlainObject(node.modules)) {
      return;
    }
    for (const name of Object.keys(node.modules).sort(compareNames)) {
      const child = node.modules[name];
      if (isSubgraph(child)) {
        visit(child, [...path, name]);
      }
    }
  };
  visit(scope, basePath);
  return keys;
}

/**
 * Return a new expanded Set for the subgraph at `fullPath` (root to leaf).
 * `toggle` opens a closed target or collapses it together with its whole
 * subtree; `all` adds the target and every nested subgraph; `close` always
 * clears the subtree, even when only stale descendant keys exist. Invalid
 * paths, non-subgraph targets, an empty path and unknown modes are no-ops
 * that still return a fresh Set; the input Set is never mutated.
 */
export function setPreviewExpanded(expanded, doc, fullPath, mode) {
  const next = new Set(expanded instanceof Set ? expanded : []);
  const target = Array.isArray(fullPath) ? fullPath : [];
  if (target.length === 0 || target.some((segment) => typeof segment !== "string")) {
    return next;
  }
  if (mode === "close") {
    return new Set([...next].filter((key) => !isPathUnder(key, target)));
  }
  const scope = subgraphScopeAt(doc, target);
  if (scope === null) {
    return next;
  }
  if (mode === "toggle") {
    const targetKey = JSON.stringify(target);
    if (next.has(targetKey)) {
      return new Set([...next].filter((key) => !isPathUnder(key, target)));
    }
    next.add(targetKey);
    return next;
  }
  if (mode === "all") {
    for (const key of subgraphKeys(scope, target)) {
      next.add(key);
    }
    return next;
  }
  return next;
}

// --- preview geometry -----------------------------------------------------

/** Shape table for one scope: the server scope table, or a legacy root table. */
function shapeTableFor(scopeShapes, scopePath) {
  if (!isPlainObject(scopeShapes)) {
    return {};
  }
  const key = scopePath.join("/");
  if (Object.hasOwn(scopeShapes, key) && isPlainObject(scopeShapes[key])) {
    return scopeShapes[key];
  }
  if (scopePath.length === 0) {
    const values = Object.values(scopeShapes);
    if (values.every((value) => Array.isArray(value) || value === null || typeof value === "string")) {
      return scopeShapes;
    }
  }
  return {};
}

/**
 * Bounding box of everything the inner view paints, or null for empty content.
 * It unions the module/variable boxes with the control polygons of the routes
 * `planEdgeRoutes` plans for exactly this layout/nodes pair: a folding route
 * can leave the boxes, and cubic control points bound the drawn Bezier.
 */
function inkBoundsOf(layout, nodes) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const includePoint = (point) => {
    if (!isPlainObject(point) || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return;
    }
    left = Math.min(left, point.x);
    top = Math.min(top, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  };
  for (const box of [...(layout.modules || []), ...(layout.variables || [])]) {
    if (!isPlainObject(box)) {
      continue;
    }
    if (![box.x, box.y, box.w, box.h].every(Number.isFinite)) {
      continue;
    }
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.w);
    bottom = Math.max(bottom, box.y + box.h);
  }
  // One route pass per expanded inner scope, shared with what the view draws.
  try {
    const routes = planEdgeRoutes(layout, isPlainObject(nodes) ? nodes : {}, []);
    for (const route of Array.isArray(routes) ? routes : []) {
      for (const segment of route && Array.isArray(route.segments) ? route.segments : []) {
        if (!segment) {
          continue;
        }
        includePoint(segment.p0);
        includePoint(segment.p1);
        if (segment.type === "cubic") {
          includePoint(segment.p2);
          includePoint(segment.p3);
        }
      }
    }
  } catch {
    // A malformed inner layout keeps box bounds; the view likewise falls back.
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) {
    return null;
  }
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/** Card dimensions and scale from the already-recursed inner layout and its routes. */
function measurePreview(inner, nodes) {
  const bounds = inkBoundsOf(inner, nodes);
  if (bounds === null) {
    return {
      bounds: null,
      content: { x: 0, y: 0, w: 0, h: 0 },
      scale: 1,
      bodyWidth: 0,
      bodyHeight: 0,
      width: CARD_MIN_WIDTH,
      height: CARD_MIN_HEIGHT,
    };
  }
  const contentWidth = bounds.width;
  const contentHeight = bounds.height;
  const fit = Math.min(
    MAX_SCALE,
    contentWidth > 0 ? MAX_CONTENT_WIDTH / contentWidth : MAX_SCALE,
    contentHeight > 0 ? MAX_CONTENT_HEIGHT / contentHeight : MAX_SCALE,
  );
  const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, fit));
  const bodyWidth = contentWidth * scale;
  const bodyHeight = contentHeight * scale;
  return {
    bounds,
    content: { x: bounds.left, y: bounds.top, w: contentWidth, h: contentHeight },
    scale,
    bodyWidth,
    bodyHeight,
    width: Math.max(CARD_MIN_WIDTH, Math.ceil(bodyWidth + 2 * CARD_PAD_X)),
    height: Math.max(
      CARD_MIN_HEIGHT,
      Math.ceil(
        HEADER_HEIGHT + CARD_PAD_TOP + Math.max(bodyHeight, MIN_CONTENT_HEIGHT) + CARD_PAD_BOTTOM,
      ),
    ),
  };
}

/** Offsets making parent = dx + scale * inner for every inner point. */
function previewOffsets(card, metrics) {
  if (metrics.bounds === null) {
    return {
      dx: card.x + card.w / 2,
      dy: card.y + HEADER_HEIGHT + CARD_PAD_TOP
        + (card.h - HEADER_HEIGHT - CARD_PAD_TOP - CARD_PAD_BOTTOM) / 2,
    };
  }
  const originX = card.x + (card.w - metrics.bodyWidth) / 2;
  const originY = card.y + HEADER_HEIGHT + CARD_PAD_TOP + Math.max(
    0,
    (card.h - HEADER_HEIGHT - CARD_PAD_TOP - CARD_PAD_BOTTOM - metrics.bodyHeight) / 2,
  );
  return {
    dx: originX - metrics.scale * metrics.bounds.left,
    dy: originY - metrics.scale * metrics.bounds.top,
  };
}

// --- local avoidance ------------------------------------------------------

/** Two boxes are too close when both axes are less than `gap` apart (or overlap). */
function tooClose(box, other, gap) {
  return box.x < other.x + other.w + gap
    && other.x < box.x + box.w + gap
    && box.y < other.y + other.h + gap
    && other.y < box.y + box.h + gap;
}

/**
 * Move a box by the smaller positive right/down displacement until it clears
 * every obstacle with `gap` to spare. Each push permanently clears the hit
 * obstacle on one axis and positions only increase, so this terminates after
 * at most one push per obstacle; the final fallback is a safety net only.
 */
function settleBox(box, obstacles, gap) {
  let x = box.x;
  let y = box.y;
  const guard = obstacles.length + 4;
  for (let step = 0; step < guard; step += 1) {
    const current = { x, y, w: box.w, h: box.h };
    let hit = null;
    for (const obstacle of obstacles) {
      if (tooClose(current, obstacle, gap)) {
        hit = obstacle;
        break;
      }
    }
    if (hit === null) {
      return { x, y };
    }
    const pushRight = Math.max(0, hit.x + hit.w + gap - x);
    const pushDown = Math.max(0, hit.y + hit.h + gap - y);
    if (pushRight < pushDown) {
      x += pushRight;
    } else {
      y += pushDown;
    }
  }
  // Unreachable with finite boxes; still guarantees clearance if it ever is.
  for (const obstacle of obstacles) {
    x = Math.max(x, obstacle.x + obstacle.w + gap);
  }
  return { x, y };
}

// --- public layout --------------------------------------------------------

/**
 * Expand the requested subgraphs of this layer, leaving everything else alone.
 * See the module header for the exact preview shape and mapping. Returns the
 * input layout unchanged (same object) when no subgraph of this scope is
 * expanded; the input layout, doc, positions and Set are never mutated.
 */
export function previewLayout(layout, options = {}) {
  if (!layout || typeof layout !== "object") {
    return layout;
  }
  const settings = isPlainObject(options) ? options : {};
  const { doc, bindings, positions, scopeShapes } = settings;
  const expanded = settings.expanded;
  const scopePath = Array.isArray(settings.path) ? settings.path : [];
  if (!doc || !(expanded instanceof Set) || expanded.size === 0) {
    return layout;
  }
  let scope;
  try {
    scope = getScope(doc, scopePath);
  } catch {
    return layout;
  }
  if (!isPlainObject(scope) || !isPlainObject(scope.modules)) {
    return layout;
  }
  const modules = Array.isArray(layout.modules) ? layout.modules : [];
  const variables = Array.isArray(layout.variables) ? layout.variables : [];

  // 1. Which module entries are real expanded subgraphs of this layer?
  const expandedAt = new Map();
  modules.forEach((module, index) => {
    if (!isPlainObject(module) || module.kind !== "subgraph" || typeof module.name !== "string") {
      return;
    }
    const childPath = [...scopePath, module.name];
    if (!expanded.has(JSON.stringify(childPath))) {
      return;
    }
    if (!Object.hasOwn(scope.modules, module.name)) {
      return;
    }
    const child = scope.modules[module.name];
    if (!isSubgraph(child)) {
      return;
    }
    expandedAt.set(index, { child, childPath });
  });
  if (expandedAt.size === 0) {
    return layout;
  }

  // 2. Inner layout = layoutScope + inner positions + recursive expansions.
  const built = new Map();
  for (const [index, info] of expandedAt) {
    const innerBase = layoutScope(
      doc,
      info.childPath,
      shapeTableFor(scopeShapes, info.childPath),
      boundaryHints(bindings, info.childPath),
    );
    const innerPositioned = applyPositions(innerBase, positions, info.childPath);
    const inner = previewLayout(innerPositioned, {
      doc,
      path: info.childPath,
      positions,
      bindings,
      scopeShapes,
      expanded,
    });
    built.set(index, {
      module: modules[index],
      info,
      inner,
      metrics: measurePreview(inner, info.child.modules),
    });
  }

  // 3. Anchor cards. The first one keeps its original top-left; a later card
  // only moves when it collides with an earlier expanded card.
  const cardOrder = [...expandedAt.keys()].sort((left, right) => {
    const a = modules[left];
    const b = modules[right];
    return a.y - b.y || a.x - b.x || left - right;
  });
  const cardBoxes = new Map();
  const placedCards = [];
  for (const index of cardOrder) {
    const original = modules[index];
    const metrics = built.get(index).metrics;
    const start = {
      x: Number.isFinite(original.x) ? original.x : 0,
      y: Number.isFinite(original.y) ? original.y : 0,
      w: metrics.width,
      h: metrics.height,
    };
    const settled = settleBox(start, placedCards, AVOID_GAP);
    const box = { x: settled.x, y: settled.y, w: metrics.width, h: metrics.height };
    cardBoxes.set(index, box);
    placedCards.push(box);
  }

  // 4. Everything else keeps its coordinates unless it is within the card
  // clearance. Only those near boxes are settled, always against every other
  // current box, so untouched nodes never become overlapped by a move.
  const current = new Map();
  const order = [];
  modules.forEach((module, index) => {
    const key = `m:${index}`;
    const box = cardBoxes.get(index) || { x: module.x, y: module.y, w: module.w, h: module.h };
    current.set(key, { ...box });
    order.push({ key, kind: "module", index, box: current.get(key), y: box.y, x: box.x });
  });
  variables.forEach((variable, index) => {
    const key = `v:${index}`;
    const box = { x: variable.x, y: variable.y, w: variable.w, h: variable.h };
    current.set(key, { ...box });
    order.push({ key, kind: "variable", index, box: current.get(key), y: box.y, x: box.x });
  });
  const toMove = order.filter((item) => (
    item.kind === "variable" || !expandedAt.has(item.index)
  ) && placedCards.some((card) => tooClose(item.box, card, AVOID_GAP)));
  toMove.sort((left, right) => (
    left.y - right.y || left.x - right.x || left.index - right.index || compareNames(left.kind, right.kind)
  ));
  for (const item of toMove) {
    const self = current.get(item.key);
    const obstacles = [];
    for (const [key, box] of current) {
      if (key !== item.key) {
        obstacles.push(box);
      }
    }
    const settled = settleBox(self, obstacles, AVOID_GAP);
    current.set(item.key, { ...self, x: settled.x, y: settled.y });
  }

  // 5. Copy the layer entries; parent edges and port declarations stay intact.
  const nextModules = modules.map((module, index) => {
    const box = current.get(`m:${index}`);
    const entry = built.get(index);
    if (!entry) {
      return { ...module, x: box.x, y: box.y };
    }
    const offsets = previewOffsets(box, entry.metrics);
    const preview = {
      layout: entry.inner,
      nodes: entry.info.child.modules,
      path: [...entry.info.childPath],
      scale: entry.metrics.scale,
      dx: offsets.dx,
      dy: offsets.dy,
      content: { ...entry.metrics.content },
    };
    return { ...module, x: box.x, y: box.y, w: box.w, h: box.h, preview };
  });
  const nextVariables = variables.map((variable, index) => {
    const box = current.get(`v:${index}`);
    return { ...variable, x: box.x, y: box.y };
  });

  // 6. Grow the layer frame (never shrink it) to cover every box + tail.
  const boxes = [...nextModules, ...nextVariables];
  let right = -Infinity;
  let bottom = -Infinity;
  for (const box of boxes) {
    if (![box.x, box.y, box.w, box.h].every(Number.isFinite)) {
      continue;
    }
    right = Math.max(right, box.x + box.w);
    bottom = Math.max(bottom, box.y + box.h);
  }
  const baseWidth = Number.isFinite(layout.width) ? layout.width : 0;
  const baseHeight = Number.isFinite(layout.height) ? layout.height : 0;
  const width = Number.isFinite(right) ? Math.max(baseWidth, right + FRAME_TAIL) : baseWidth;
  const height = Number.isFinite(bottom) ? Math.max(baseHeight, bottom + FRAME_TAIL) : baseHeight;
  return { ...layout, width, height, modules: nextModules, variables: nextVariables };
}
