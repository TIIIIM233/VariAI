/**
 * Pure page-session placement for releasing one subgraph level.
 *
 * `releasePlacement(plan, {doc, path, name, positions, edgeStyles, bindings,
 * scopeShapes})` turns the pre-release layout into the page-only positions and
 * edge styles for `plan.doc`. The released direct modules/subgraphs/variables
 * keep their child-layout relative coordinates, are centred on the old shell,
 * and move as one rigid group just enough to clear untouched parent boxes.
 * Only the released layer's persisted waypoints are translated; styles inside
 * intact nested scopes stay in that scope's local coordinates. Untouched
 * parent entries are preserved, old shell/child keys are removed, and stale
 * styles are pruned against the pre-release and post-release documents.
 *
 * The inputs are read only; both returned Maps are fresh. This module never
 * touches the DOM, network, history or drafts.
 */

import { getScope, isSubgraph } from "./doc.mjs";
import { edgeKey, pruneEdgeStyles } from "./edge-edit.mjs";
import { boundaryHints } from "./subgraph.mjs";
import { applyPositions, positionKey } from "./positions.mjs";
import { layoutScope, subgraphBoundary } from "./layout.mjs";

const GAP = 24;
const EPS = 1e-6;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

function isPrefix(prefix, full) {
  return Array.isArray(prefix) && Array.isArray(full)
    && prefix.length <= full.length
    && prefix.every((segment, index) => full[index] === segment);
}

function finiteBox(entry) {
  return Boolean(entry) && typeof entry === "object"
    && [entry.x, entry.y, entry.w, entry.h].every(Number.isFinite);
}

function inputMap(value) {
  if (value instanceof Map) return new Map(value);
  if (Array.isArray(value)) return new Map(value);
  if (isPlainObject(value)) return new Map(Object.entries(value));
  return new Map();
}

/** Scope tables are keyed by `path.join("/")`; a single shape table is also accepted. */
function shapesForScope(scopeShapes, scopePath) {
  if (!isPlainObject(scopeShapes)) return {};
  const key = scopePath.join("/");
  if (Object.hasOwn(scopeShapes, key) && isPlainObject(scopeShapes[key])) {
    return scopeShapes[key];
  }
  const pathKeyed = Object.values(scopeShapes).some((value) => isPlainObject(value));
  return pathKeyed ? {} : scopeShapes;
}

function parsePositionKey(key) {
  if (typeof key !== "string") return null;
  let segments;
  try {
    segments = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(segments) || segments.length < 2) return null;
  const kind = segments[segments.length - 2];
  const name = segments[segments.length - 1];
  if ((kind !== "module" && kind !== "subgraph" && kind !== "variable")
    || typeof name !== "string") {
    return null;
  }
  return { path: segments.slice(0, -2), kind, name };
}

function parseEdgeKey(key) {
  if (typeof key !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 5) return null;
  const [path, moduleName, kind, index, variable] = parsed;
  if (!Array.isArray(path) || !path.every((segment) => typeof segment === "string")) return null;
  if (typeof moduleName !== "string" || moduleName === "") return null;
  if (kind !== "inputs" && kind !== "outputs") return null;
  if (!Number.isInteger(index) || index < 0) return null;
  if (typeof variable !== "string" || variable === "") return null;
  return { path, module: moduleName, kind, index, variable };
}

/**
 * The post-release name of a visible variable. A deeper private declaration
 * of the old name shadows the released variable, so that port stays unchanged.
 */
function renamedVariableAt(doc, childPath, scopePath, variable, variableMap) {
  if (!(variableMap instanceof Map) || !variableMap.has(variable)) return variable;
  const mapped = variableMap.get(variable);
  if (typeof mapped !== "string") return variable;
  if (!isPrefix(childPath, scopePath)) return variable;
  const depth = scopePath.length - childPath.length;
  for (let index = 1; index <= depth; index += 1) {
    let scope;
    try {
      scope = getScope(doc, scopePath.slice(0, childPath.length + index));
    } catch {
      return variable;
    }
    if (isPlainObject(scope.variables) && Object.hasOwn(scope.variables, variable)) {
      return variable;
    }
  }
  return mapped;
}

/**
 * Resolve one migrated style endpoint against the post-release document.
 * Leaf ports take their actual new variable (release preserves port order);
 * derived subgraph boundaries remap the variable and its port index.
 */
function resolveEdgePort(planDoc, doc, childPath, oldPath, newPath, newModule,
  kind, index, oldVariable, variableMap) {
  let scope;
  try {
    scope = getScope(planDoc, newPath);
  } catch {
    return null;
  }
  if (!isPlainObject(scope.modules) || !Object.hasOwn(scope.modules, newModule)) return null;
  const node = scope.modules[newModule];
  if (isSubgraph(node)) {
    let boundary;
    try {
      boundary = subgraphBoundary(planDoc, newPath, newModule);
    } catch {
      return null;
    }
    const list = kind === "inputs" ? boundary.inputs : boundary.outputs;
    if (!Array.isArray(list)) return null;
    const variable = renamedVariableAt(doc, childPath, oldPath, oldVariable, variableMap);
    const migratedIndex = list.indexOf(variable);
    if (migratedIndex < 0) return null;
    return { index: migratedIndex, variable };
  }
  const ports = node[kind];
  if (!Array.isArray(ports) || index >= ports.length) return null;
  const variable = ports[index];
  if (typeof variable !== "string" || variable === "") return null;
  return { index, variable };
}

function shiftedStyle(style, dx, dy) {
  if (!isPlainObject(style) || !Array.isArray(style.points)) return style;
  return {
    ...style,
    points: style.points.map((point) => (
      isPlainObject(point) && Number.isFinite(point.x) && Number.isFinite(point.y)
        ? { ...point, x: point.x + dx, y: point.y + dy }
        : point
    )),
  };
}

function blockedAt(x, y, width, height, rects) {
  return rects.some((rect) => (
    x < rect.x1 - EPS && x + width > rect.x0 + EPS
    && y < rect.y1 - EPS && y + height > rect.y0 + EPS
  ));
}

function sortedByDistance(values, origin) {
  return [...values]
    .filter(Number.isFinite)
    .sort((left, right) => {
      const delta = Math.abs(left - origin) - Math.abs(right - origin);
      return Math.abs(delta) > EPS ? delta : left - right;
    });
}

function betterCandidate(candidate, best) {
  if (!best) return true;
  if (candidate.score < best.score - EPS) return true;
  if (candidate.score > best.score + EPS) return false;
  const candidateL1 = Math.abs(candidate.dx) + Math.abs(candidate.dy);
  const bestL1 = Math.abs(best.dx) + Math.abs(best.dy);
  if (candidateL1 < bestL1 - EPS) return true;
  if (candidateL1 > bestL1 + EPS) return false;
  if (candidate.x !== best.x) return candidate.x > best.x;
  return candidate.y > best.y;
}

/**
 * Smallest rigid shift for a width x height group that touches no expanded
 * obstacle. The optimum lies on a grid made of the initial position and each
 * obstacle's far edges, so no continuous search is needed.
 */
function findGroupShift(initialX, initialY, width, height, obstacles) {
  if (!blockedAt(initialX, initialY, width, height, obstacles)) {
    return { dx: 0, dy: 0 };
  }
  const xs = new Set([initialX]);
  const ys = new Set([initialY]);
  for (const rect of obstacles) {
    xs.add(rect.x1);
    xs.add(rect.x0 - width);
    ys.add(rect.y1);
    ys.add(rect.y0 - height);
  }
  const sortedX = sortedByDistance(xs, initialX);
  const sortedY = sortedByDistance(ys, initialY);
  let best = null;
  for (const x of sortedX) {
    const dx = x - initialX;
    if (best && dx * dx > best.score + EPS) break;
    const blockers = obstacles.filter((rect) => (
      x < rect.x1 - EPS && x + width > rect.x0 + EPS
    ));
    for (const y of sortedY) {
      const dy = y - initialY;
      const score = dx * dx + dy * dy;
      if (best && score > best.score + EPS) break;
      if (blockers.some((rect) => (
        y < rect.y1 - EPS && y + height > rect.y0 + EPS
      ))) {
        continue;
      }
      const candidate = { x, y, dx, dy, score };
      if (betterCandidate(candidate, best)) best = candidate;
    }
  }
  if (best) return { dx: best.dx, dy: best.dy };
  // Unreachable for finite obstacles, but never leave a known collision behind.
  let farX = initialX;
  for (const rect of obstacles) farX = Math.max(farX, rect.x1);
  return { dx: farX - initialX, dy: 0 };
}

function wrapperError(error) {
  const detail = error instanceof Error && error.message ? error.message : "布局计算失败";
  return new Error("无法迁移释放后的布局：" + detail);
}

/**
 * Migrate page-only positions and edge styles after `plan.doc` releases `name`
 * from the parent scope at `path`. `doc` is the pre-release document and the
 * only source of the old layout; `plan` is a planReleaseSubgraph result.
 * Returns fresh `{positions, edgeStyles}` Maps and never mutates any input.
 */
export function releasePlacement(plan, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (!isPlainObject(plan) || !isPlainObject(plan.doc)) {
    throw new Error("无法迁移释放后的布局：缺少释放后的文档");
  }
  const planDoc = plan.doc;
  const doc = opts.doc;
  if (!isPlainObject(doc)) {
    throw new Error("无法迁移释放后的布局：缺少释放前的文档");
  }
  const parentPath = Array.isArray(opts.path) ? [...opts.path] : [];
  if (!parentPath.every((segment) => typeof segment === "string")) {
    throw new Error("无法迁移释放后的布局：作用域路径不合法");
  }
  const name = opts.name;
  if (typeof name !== "string" || name === "") {
    throw new Error("无法迁移释放后的布局：缺少要释放的子图名称");
  }
  const childPath = [...parentPath, name];
  let parentScope;
  let childScope;
  try {
    parentScope = getScope(doc, parentPath);
    childScope = getScope(doc, childPath);
  } catch {
    throw new Error("无法迁移释放后的布局：找不到要释放的子图「" + name + "」");
  }
  if (!isPlainObject(parentScope.modules) || !Object.hasOwn(parentScope.modules, name)
    || !isSubgraph(parentScope.modules[name]) || !isPlainObject(childScope.modules)
    || !isPlainObject(childScope.variables)) {
    throw new Error("无法迁移释放后的布局：节点「" + name + "」不是普通子图");
  }

  const inputPositions = inputMap(opts.positions);
  const inputStyles = inputMap(opts.edgeStyles);
  const bindings = Array.isArray(opts.bindings) ? opts.bindings : [];
  const scopeShapes = isPlainObject(opts.scopeShapes) ? opts.scopeShapes : {};
  const moduleNames = inputMap(plan.moduleNames);
  const variableNames = inputMap(plan.variableNames);

  let parentLayout;
  let childLayout;
  try {
    parentLayout = applyPositions(
      layoutScope(doc, parentPath, shapesForScope(scopeShapes, parentPath), boundaryHints(bindings, parentPath)),
      inputPositions,
      parentPath,
    );
    childLayout = applyPositions(
      layoutScope(doc, childPath, shapesForScope(scopeShapes, childPath), boundaryHints(bindings, childPath)),
      inputPositions,
      childPath,
    );
  } catch (error) {
    throw wrapperError(error);
  }
  const shell = (parentLayout.modules || []).find((entry) => (
    entry && entry.kind === "subgraph" && entry.name === name && finiteBox(entry)
  )) || (parentLayout.modules || []).find((entry) => entry && entry.name === name && finiteBox(entry));
  if (!shell) {
    throw new Error("无法迁移释放后的布局：找不到子图「" + name + "」的位置");
  }
  const childModules = isPlainObject(childScope.modules) ? childScope.modules : {};

  // Direct content: old name decides the source layout entry; the plan maps
  // it to the new parent-scope name (renamed or not).
  const moved = [];
  const moduleEntries = Array.isArray(childLayout.modules) ? childLayout.modules : [];
  for (const [oldName, newName] of moduleNames) {
    if (typeof oldName !== "string" || typeof newName !== "string") continue;
    let kind = null;
    if (Object.hasOwn(childModules, oldName)) {
      kind = isSubgraph(childModules[oldName]) ? "subgraph" : "module";
    } else {
      try {
        const parentNode = getScope(planDoc, parentPath)?.modules?.[newName];
        if (parentNode !== undefined) kind = isSubgraph(parentNode) ? "subgraph" : "module";
      } catch {
        kind = null;
      }
    }
    if (kind === null) continue;
    const entry = moduleEntries.find((candidate) => (
      candidate && candidate.name === oldName && candidate.kind === kind && finiteBox(candidate)
    ));
    if (!entry) continue;
    moved.push({ kind, oldName, newName, x: entry.x, y: entry.y, w: entry.w, h: entry.h });
  }
  const variableEntries = Array.isArray(childLayout.variables) ? childLayout.variables : [];
  for (const [oldName, newName] of variableNames) {
    if (typeof oldName !== "string" || typeof newName !== "string") continue;
    const entry = variableEntries.find((candidate) => (
      candidate && candidate.name === oldName && finiteBox(candidate)
    ));
    if (!entry) continue;
    moved.push({ kind: "variable", oldName, newName, x: entry.x, y: entry.y, w: entry.w, h: entry.h });
  }
  // A port variable that was already visible in the parent layout is not a
  // new visual item even when its declaration moves here: keep the parent's
  // existing (custom or automatic) position instead of dragging it with the
  // group. Only genuinely new variable names need a fresh position.
  const existingParentVariables = new Set(
    (parentLayout.variables || []).filter(finiteBox).map((entry) => entry.name),
  );
  const activeMoved = moved.filter((item) => !(
    item.kind === "variable" && existingParentVariables.has(item.newName)
  ));
  const movedVariableNames = new Set(
    activeMoved.filter((item) => item.kind === "variable").map((item) => item.newName),
  );

  // One rigid translation for the whole released group, initially centred on
  // the shell. Untouched parent boxes stay obstacles, never moved themselves.
  let totalDx = 0;
  let totalDy = 0;
  if (activeMoved.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const item of activeMoved) {
      minX = Math.min(minX, item.x);
      minY = Math.min(minY, item.y);
      maxX = Math.max(maxX, item.x + item.w);
      maxY = Math.max(maxY, item.y + item.h);
    }
    const width = maxX - minX;
    const height = maxY - minY;
    const groupX = shell.x + shell.w / 2 - width / 2;
    const groupY = shell.y + shell.h / 2 - height / 2;
    const obstacles = [];
    for (const entry of parentLayout.modules || []) {
      if (!finiteBox(entry)) continue;
      if (entry === shell || (entry.kind === "subgraph" && entry.name === name)) continue;
      obstacles.push({
        x0: entry.x - GAP, y0: entry.y - GAP,
        x1: entry.x + entry.w + GAP, y1: entry.y + entry.h + GAP,
      });
    }
    for (const entry of parentLayout.variables || []) {
      if (!finiteBox(entry)) continue;
      // Only a genuinely new moved variable replaces an undeclared parent
      // port box of the same name; its old override disappears with it, so
      // that box is not an obstacle. An existing visible parent variable is
      // kept (custom or pinned) and stays an obstacle.
      if (movedVariableNames.has(entry.name)) continue;
      obstacles.push({
        x0: entry.x - GAP, y0: entry.y - GAP,
        x1: entry.x + entry.w + GAP, y1: entry.y + entry.h + GAP,
      });
    }
    const shift = findGroupShift(groupX, groupY, width, height, obstacles);
    totalDx = (groupX - minX) + shift.dx;
    totalDy = (groupY - minY) + shift.dy;
  }

  // --- positions -----------------------------------------------------------
  const nextPositions = new Map();
  for (const [key, value] of inputPositions) {
    const parsed = parsePositionKey(key);
    if (parsed === null) {
      nextPositions.set(key, value);
      continue;
    }
    if (samePath(parsed.path, parentPath)) {
      if (parsed.kind === "subgraph" && parsed.name === name) continue;
      nextPositions.set(key, value);
      continue;
    }
    if (!isPrefix(childPath, parsed.path)) {
      nextPositions.set(key, value);
      continue;
    }
    if (parsed.path.length === childPath.length) {
      // The old released scope disappears; its direct entries (including
      // overrides for inherited variables) are replaced below or dropped.
      continue;
    }
    const tail = parsed.path.slice(childPath.length);
    const nestedOld = tail[0];
    if (!Object.hasOwn(childModules, nestedOld) || !isSubgraph(childModules[nestedOld])) {
      continue;
    }
    const nestedNew = moduleNames.has(nestedOld) ? moduleNames.get(nestedOld) : nestedOld;
    const newPath = [...parentPath, nestedNew, ...tail.slice(1)];
    let newItemName = parsed.name;
    if (parsed.kind === "variable") {
      newItemName = renamedVariableAt(doc, childPath, parsed.path, parsed.name, variableNames);
    }
    nextPositions.set(positionKey(newPath, parsed.kind, newItemName), value);
  }
  // Releasing a subgraph changes the parent's automatic layout. Pin every
  // untouched parent item that has no explicit override to its current
  // effective position, so a reflow cannot slide a neighbour underneath the
  // released group (or move the group away from boxes it did not really have
  // to avoid). Existing custom coordinates are left exactly as they were.
  const pinParent = (entry, kind) => {
    const key = positionKey(parentPath, kind, entry.name);
    const existing = nextPositions.get(key);
    if (isPlainObject(existing) && Number.isFinite(existing.x) && Number.isFinite(existing.y)) {
      return;
    }
    nextPositions.set(key, { x: entry.x, y: entry.y });
  };
  for (const entry of parentLayout.modules || []) {
    if (!finiteBox(entry)) continue;
    if (entry === shell || (entry.kind === "subgraph" && entry.name === name)) continue;
    pinParent(entry, entry.kind === "subgraph" ? "subgraph" : "module");
  }
  for (const entry of parentLayout.variables || []) {
    if (!finiteBox(entry) || movedVariableNames.has(entry.name)) continue;
    pinParent(entry, "variable");
  }
  for (const item of activeMoved) {
    nextPositions.set(positionKey(parentPath, item.kind, item.newName), {
      x: item.x + totalDx,
      y: item.y + totalDy,
    });
  }

  // --- edge styles ---------------------------------------------------------
  const validOldStyles = pruneEdgeStyles(inputStyles, doc);
  const migratedStyles = new Map();
  for (const [key, style] of validOldStyles) {
    const parsed = parseEdgeKey(key);
    if (parsed === null) continue;
    const oldPath = parsed.path;
    if (samePath(oldPath, parentPath)) {
      // The released shell is gone; any style anchored on its boundary ports
      // is stale. Every other parent style stays byte-for-byte as it was.
      if (parsed.module === name) continue;
      migratedStyles.set(key, style);
      continue;
    }
    if (!isPrefix(childPath, oldPath)) {
      migratedStyles.set(key, style);
      continue;
    }
    const direct = oldPath.length === childPath.length;
    let newPath;
    let newModule;
    if (direct) {
      newPath = [...parentPath];
      newModule = moduleNames.has(parsed.module) ? moduleNames.get(parsed.module) : parsed.module;
    } else {
      const tail = oldPath.slice(childPath.length);
      const nestedOld = tail[0];
      if (!Object.hasOwn(childModules, nestedOld) || !isSubgraph(childModules[nestedOld])) {
        continue;
      }
      const nestedNew = moduleNames.has(nestedOld) ? moduleNames.get(nestedOld) : nestedOld;
      newPath = [...parentPath, nestedNew, ...tail.slice(1)];
      newModule = parsed.module;
    }
    if (typeof newModule !== "string" || newModule === "") continue;
    const resolved = resolveEdgePort(
      planDoc, doc, childPath, oldPath, newPath, newModule,
      parsed.kind, parsed.index, parsed.variable, variableNames,
    );
    if (!resolved) continue;
    const newKey = edgeKey(newPath, {
      module: newModule,
      kind: parsed.kind,
      index: resolved.index,
      variable: resolved.variable,
    });
    migratedStyles.set(newKey, direct ? shiftedStyle(style, totalDx, totalDy) : style);
  }

  return {
    positions: nextPositions,
    edgeStyles: pruneEdgeStyles(migratedStyles, planDoc),
  };
}
