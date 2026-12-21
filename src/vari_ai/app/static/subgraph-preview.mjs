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
 * plus a non-enumerable `routePlan` snapshot bound to that exact layout/nodes
 * pair (never serialized into the JSON graph signature).
 * where `layout` is the inner-world layout (layoutScope + inner positions +
 * recursive previews), `nodes` is the child scope modules object, `path` is
 * the full child scope path, and every inner point maps to parent-world as
 *   parent = (dx + scale * inner.x, dy + scale * inner.y).
 * `content` is the unscaled inner ink bounds: the module/variable boxes plus
 * every routed edge's control polygon (lines and cubic control points), so a
 * route that folds outside the boxes is still framed even with negative
 * positions. Measurement and view share that one route plan: ordinary scopes
 * use `planEdgeRoutes`; scopes above 12 edges use a bounded thumbnail router
 * with per-edge approximate fallback under explicit grid/work ceilings, then
 * revalidate the whole route set with `settleNetRoutes` (quick once the scope
 * reaches the canvas background-route threshold) so a preview only paints
 * conflict-free nets. Every route settlement cannot place keeps its segments as
 * the edit anchor and reports `netIssue`; the view paints those as pending and
 * counts them instead of drawing them as connected wires.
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
import {
  BACKGROUND_ROUTE_MIN_EDGES,
  MODULE_OUTPUT_LEAD,
  PORT_APPROACH,
  VARIABLE_LEAD,
  planEdgeRoutes,
  portY,
  settleNetRoutes,
  variableCenter,
} from "./routing.mjs";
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
// Dense cards use a coarse, bounded thumbnail router; smaller cards keep the
// exact full router so ordinary previews paint and frame exactly as before.
const THUMBNAIL_EDGE_LIMIT = 12;
const THUMBNAIL_OBSTACLE_PAD = 3;
const THUMBNAIL_LANE_INSET = 14;
const THUMBNAIL_CORNER = 4;
const THUMBNAIL_BEND_COST = 6;
// Hard ceilings keep even a manually scrambled dense layer bounded: an
// oversized coordinate grid is skipped, and A* stops after a fixed total work
// budget. Anything over budget degrades per edge to a bounded approximate lane
// route instead of re-planning the whole dense layer with the full router.
const THUMBNAIL_GRID_VERTEX_LIMIT = 20000;
const THUMBNAIL_WORK_BUDGET = 120000;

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

// --- preview routing ------------------------------------------------------

/** Declared ports for a preview module: derived for subgraphs, node ports for leaves. */
function previewDeclaredPorts(module, nodes, side) {
  if (module.kind === "subgraph") {
    return Array.isArray(module[side]) ? module[side] : [];
  }
  const node = nodes && typeof nodes === "object" ? nodes[module.name] : null;
  return node && Array.isArray(node[side]) ? node[side] : [];
}

/**
 * Route specifications for one inner scope, in the same module/port order as
 * planEdgeRoutes (declared duplicates included, then the legacy fallback for
 * unmatched manual edges). Only the port/edge bookkeeping is repeated here;
 * geometry for dense scopes stays local to this read-only thumbnail.
 */
function previewRouteSpecs(layout, nodes) {
  const moduleList = Array.isArray(layout.modules) ? layout.modules : [];
  const variableList = Array.isArray(layout.variables) ? layout.variables : [];
  const edgeList = Array.isArray(layout.edges) ? layout.edges : [];
  const modules = new Map();
  for (const module of moduleList) {
    if (isPlainObject(module) && typeof module.name === "string") modules.set(module.name, module);
  }
  const variables = new Map();
  for (const variable of variableList) {
    if (isPlainObject(variable) && typeof variable.name === "string") variables.set(variable.name, variable);
  }
  const inputTotals = new Map();
  const outputTotals = new Map();
  const wiredInputs = new Map();
  const wiredOutputs = new Map();
  const wire = (table, moduleName, portName, variableName) => {
    if (!table.has(moduleName)) table.set(moduleName, new Map());
    if (!table.get(moduleName).has(portName)) table.get(moduleName).set(portName, variableName);
  };
  for (const edge of edgeList) {
    if (!isPlainObject(edge) || !isPlainObject(edge.from) || !isPlainObject(edge.to)) continue;
    if (edge.from.kind === "variable" && edge.to.kind === "module") {
      inputTotals.set(edge.to.name, (inputTotals.get(edge.to.name) ?? 0) + 1);
      if (modules.has(edge.to.name) && variables.has(edge.from.name)) {
        wire(wiredInputs, edge.to.name, edge.to.port, edge.from.name);
      }
    }
    if (edge.from.kind === "module" && edge.to.kind === "variable") {
      outputTotals.set(edge.from.name, (outputTotals.get(edge.from.name) ?? 0) + 1);
      if (modules.has(edge.from.name) && variables.has(edge.to.name)) {
        wire(wiredOutputs, edge.from.name, edge.from.port, edge.to.name);
      }
    }
  }
  const devices = new Map();
  for (const module of moduleList) {
    if (!isPlainObject(module)) continue;
    devices.set(module.name, {
      inputs: previewDeclaredPorts(module, nodes, "inputs"),
      outputs: previewDeclaredPorts(module, nodes, "outputs"),
    });
  }
  const specs = [];
  const emitInput = (module, declared, index, variableName) => {
    const variable = variables.get(variableName);
    if (!variable) return;
    const total = Math.max(declared.length, inputTotals.get(module.name) ?? 0);
    specs.push({
      fromVariable: true,
      variable,
      module,
      side: "inputs",
      index,
      total,
      port: { x: module.x, y: portY(module, index, total) },
    });
  };
  const emitOutput = (module, declared, index, variableName) => {
    const variable = variables.get(variableName);
    if (!variable) return;
    const total = Math.max(declared.length, outputTotals.get(module.name) ?? 0);
    specs.push({
      fromVariable: false,
      variable,
      module,
      side: "outputs",
      index,
      total,
      port: { x: module.x + module.w, y: portY(module, index, total) },
    });
  };
  for (const module of moduleList) {
    if (!isPlainObject(module)) continue;
    const declared = devices.get(module.name);
    const inputs = wiredInputs.get(module.name);
    if (inputs && declared) {
      declared.inputs.forEach((name, index) => {
        if (inputs.has(name)) emitInput(module, declared.inputs, index, inputs.get(name));
      });
    }
    const outputs = wiredOutputs.get(module.name);
    if (outputs && declared) {
      declared.outputs.forEach((name, index) => {
        if (outputs.has(name)) emitOutput(module, declared.outputs, index, outputs.get(name));
      });
    }
  }
  const takePort = (seen, name) => {
    const index = seen.get(name) ?? 0;
    seen.set(name, index + 1);
    return index;
  };
  const inputSeen = new Map();
  for (const edge of edgeList) {
    if (!isPlainObject(edge) || !isPlainObject(edge.from) || !isPlainObject(edge.to)) continue;
    if (edge.from.kind === "variable" && edge.to.kind === "module") {
      const variable = variables.get(edge.from.name);
      const module = modules.get(edge.to.name);
      if (!variable || !module) continue;
      const declared = devices.get(module.name)?.inputs ?? [];
      if (declared.includes(edge.to.port)) continue;
      emitInput(module, declared, takePort(inputSeen, module.name), edge.from.name);
    }
  }
  const outputSeen = new Map();
  for (const edge of edgeList) {
    if (!isPlainObject(edge) || !isPlainObject(edge.from) || !isPlainObject(edge.to)) continue;
    if (edge.from.kind === "module" && edge.to.kind === "variable") {
      const variable = variables.get(edge.to.name);
      const module = modules.get(edge.from.name);
      if (!variable || !module) continue;
      const declared = devices.get(module.name)?.outputs ?? [];
      if (declared.includes(edge.from.port)) continue;
      emitOutput(module, declared, takePort(outputSeen, module.name), edge.to.name);
    }
  }
  return specs;
}

/** Endpoints and horizontal leads for one thumbnail route. */
function previewRouteEnds(spec) {
  const { module, variable, port, fromVariable } = spec;
  const finite = [module, variable, port].every((value) => value && typeof value === "object");
  if (!finite || ![variable.x, variable.y, variable.w, variable.h, port.x, port.y].every(Number.isFinite)) {
    return null;
  }
  const center = variableCenter(variable);
  const rightHalf = port.x >= center.x;
  const variablePoint = { x: rightHalf ? variable.x + variable.w : variable.x, y: center.y };
  if (fromVariable) {
    return {
      start: variablePoint,
      end: { x: port.x, y: port.y },
      startDir: rightHalf ? 1 : -1,
      endDir: 1,
      startLead: VARIABLE_LEAD,
      endLead: PORT_APPROACH,
    };
  }
  return {
    start: { x: port.x, y: port.y },
    end: variablePoint,
    startDir: 1,
    endDir: rightHalf ? -1 : 1,
    startLead: MODULE_OUTPUT_LEAD,
    endLead: VARIABLE_LEAD,
  };
}

function lineSegment(p0, p1) {
  return { type: "line", p0: { x: p0.x, y: p0.y }, p1: { x: p1.x, y: p1.y } };
}

function cubicSegment(p0, p1, p2, p3) {
  return {
    type: "cubic",
    p0: { x: p0.x, y: p0.y },
    p1: { x: p1.x, y: p1.y },
    p2: { x: p2.x, y: p2.y },
    p3: { x: p3.x, y: p3.y },
  };
}

function pointDistance(left, right) {
  return Math.hypot(left.x - right.x, left.y - right.y);
}

function uniqueCoordinates(values) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  const out = [];
  for (const value of sorted) {
    if (out.length === 0 || value !== out[out.length - 1]) out.push(value);
  }
  return out;
}

function nearestCoordinate(values, target) {
  let low = 0;
  let high = values.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (values[mid] < target) low = mid + 1;
    else high = mid;
  }
  if (low > 0 && Math.abs(values[low - 1] - target) < Math.abs(values[low] - target)) return low - 1;
  return low;
}

function insideInflated(x, y, box) {
  return x > box.x + 1e-6 && x < box.x + box.w - 1e-6
    && y > box.y + 1e-6 && y < box.y + box.h - 1e-6;
}

function blockedAt(x, y, boxes) {
  for (const box of boxes) if (insideInflated(x, y, box)) return true;
  return false;
}

/**
 * Coarse orthogonal grid: every inflated box edge, every lead endpoint and an
 * outside lane on all four sides. That is enough for stamped thumbnails to
 * fold around boxes within the framed card without the full router's dense grid.
 */
function buildThumbnailGrid(items, boxes, vertexLimit) {
  const inflated = boxes.map((box) => ({
    x: box.x - THUMBNAIL_OBSTACLE_PAD,
    y: box.y - THUMBNAIL_OBSTACLE_PAD,
    w: box.w + 2 * THUMBNAIL_OBSTACLE_PAD,
    h: box.h + 2 * THUMBNAIL_OBSTACLE_PAD,
  }));
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const include = (x, y) => {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  };
  for (const box of boxes) {
    include(box.x, box.y);
    include(box.x + box.w, box.y + box.h);
  }
  for (const item of items) {
    for (const point of [item.start, item.a, item.b, item.end]) include(point.x, point.y);
  }
  if (!Number.isFinite(minX)) return null;
  const xs = [minX - THUMBNAIL_LANE_INSET, maxX + THUMBNAIL_LANE_INSET];
  const ys = [minY - THUMBNAIL_LANE_INSET, maxY + THUMBNAIL_LANE_INSET];
  for (const box of inflated) {
    xs.push(box.x, box.x + box.w);
    ys.push(box.y, box.y + box.h);
  }
  for (const item of items) {
    xs.push(item.a.x, item.b.x);
    ys.push(item.a.y, item.b.y);
  }
  const xcoords = uniqueCoordinates(xs);
  const ycoords = uniqueCoordinates(ys);
  const nx = xcoords.length;
  const ny = ycoords.length;
  if (nx < 2 || ny < 2) return null;
  if (nx * ny > vertexLimit) return null;
  const hBlocked = new Uint8Array((nx - 1) * ny);
  for (let ix = 0; ix < nx - 1; ix += 1) {
    const mx = (xcoords[ix] + xcoords[ix + 1]) / 2;
    for (let iy = 0; iy < ny; iy += 1) {
      if (blockedAt(mx, ycoords[iy], inflated)) hBlocked[ix * ny + iy] = 1;
    }
  }
  const vBlocked = new Uint8Array(nx * (ny - 1));
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iy = 0; iy < ny - 1; iy += 1) {
      const my = (ycoords[iy] + ycoords[iy + 1]) / 2;
      if (blockedAt(xcoords[ix], my, inflated)) vBlocked[ix * (ny - 1) + iy] = 1;
    }
  }
  return { xs: xcoords, ys: ycoords, nx, ny, inflated, hBlocked, vBlocked };
}

/** Bounded A* over the coarse grid with a small bend cost. */
function orthogonalPath(a, b, startDir, endDir, grid, budget) {
  const { xs, ys, nx, ny, inflated, hBlocked, vBlocked } = grid;
  if (blockedAt(a.x, a.y, inflated) || blockedAt(b.x, b.y, inflated)) return null;
  const ia = nearestCoordinate(xs, a.x);
  const ja = nearestCoordinate(ys, a.y);
  const ib = nearestCoordinate(xs, b.x);
  const jb = nearestCoordinate(ys, b.y);
  const states = nx * ny * 4;
  const dist = new Float64Array(states);
  dist.fill(Infinity);
  const prev = new Int32Array(states);
  prev.fill(-1);
  const startState = (ia * ny + ja) * 4 + startDir;
  dist[startState] = 0;
  const backDir = (endDir + 2) % 4;
  const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  const heuristic = (ix, iy) => Math.abs(xs[ix] - b.x) + Math.abs(ys[iy] - b.y);
  const heap = [];
  const less = (left, right) => left[0] < right[0] - 1e-9
    || (Math.abs(left[0] - right[0]) <= 1e-9 && left[1] < right[1]);
  const push = (f, state) => {
    let index = heap.length;
    heap.push([f, state]);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!less(heap[index], heap[parent])) break;
      const tmp = heap[parent];
      heap[parent] = heap[index];
      heap[index] = tmp;
      index = parent;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let best = index;
        if (left < heap.length && less(heap[left], heap[best])) best = left;
        if (right < heap.length && less(heap[right], heap[best])) best = right;
        if (best === index) break;
        const tmp = heap[index];
        heap[index] = heap[best];
        heap[best] = tmp;
        index = best;
      }
    }
    return top;
  };
  push(heuristic(ia, ja), startState);
  while (heap.length > 0) {
    if (!budget || budget.used >= budget.limit) return null;
    budget.used += 1;
    const top = pop();
    const state = top[1];
    const cell = state >> 2;
    const dir = state & 3;
    const ix = Math.floor(cell / ny);
    const iy = cell - ix * ny;
    if (top[0] > dist[state] + heuristic(ix, iy) + 1e-6) continue;
    if (ix === ib && iy === jb) {
      if (dir === backDir) continue;
      const points = [];
      let cursor = state;
      while (cursor !== -1) {
        const c = cursor >> 2;
        const cx = Math.floor(c / ny);
        const cy = c - cx * ny;
        points.push({ x: xs[cx], y: ys[cy] });
        cursor = prev[cursor];
      }
      points.reverse();
      return points;
    }
    for (let d = 0; d < 4; d += 1) {
      if (d === (dir + 2) % 4) continue;
      const dx = dirs[d][0];
      const dy = dirs[d][1];
      const nix = ix + dx;
      const niy = iy + dy;
      if (nix < 0 || nix >= nx || niy < 0 || niy >= ny) continue;
      let blocked = 0;
      if (dx === 1) blocked = hBlocked[ix * ny + iy];
      else if (dx === -1) blocked = hBlocked[(ix - 1) * ny + iy];
      else if (dy === 1) blocked = vBlocked[ix * (ny - 1) + iy];
      else blocked = vBlocked[ix * (ny - 1) + (iy - 1)];
      if (blocked) continue;
      const step = dx !== 0 ? Math.abs(xs[nix] - xs[ix]) : Math.abs(ys[niy] - ys[iy]);
      const cost = dist[state] + step + (d === dir ? 0 : THUMBNAIL_BEND_COST);
      const nextState = (nix * ny + niy) * 4 + d;
      if (cost >= dist[nextState] - 1e-9) continue;
      dist[nextState] = cost;
      prev[nextState] = state;
      push(cost + heuristic(nix, niy), nextState);
    }
  }
  return null;
}

function collapseOrthogonal(points) {
  const out = [];
  for (const point of points) {
    if (out.length > 0 && pointDistance(out[out.length - 1], point) < 1e-6) continue;
    if (out.length >= 2) {
      const before = out[out.length - 2];
      const current = out[out.length - 1];
      const sameX = Math.abs(before.x - current.x) < 1e-6 && Math.abs(current.x - point.x) < 1e-6;
      const sameY = Math.abs(before.y - current.y) < 1e-6 && Math.abs(current.y - point.y) < 1e-6;
      if (sameX || sameY) {
        out[out.length - 1] = { x: point.x, y: point.y };
        continue;
      }
    }
    out.push({ x: point.x, y: point.y });
  }
  return out;
}

/** Turn an orthogonal path into line/cubic segments with small rounded interior corners. */
function roundedOrthogonalPath(points) {
  const clean = collapseOrthogonal(points);
  if (clean.length < 2) return [];
  if (clean.length === 2) return [lineSegment(clean[0], clean[1])];
  const segments = [];
  let cursor = clean[0];
  let previous = clean[0];
  for (let index = 1; index < clean.length - 1; index += 1) {
    const corner = clean[index];
    const next = clean[index + 1];
    const inLength = pointDistance(previous, corner);
    const outLength = pointDistance(corner, next);
    const radius = Math.min(THUMBNAIL_CORNER, inLength / 2, outLength / 2);
    if (radius < 0.5) {
      if (pointDistance(cursor, corner) > 1e-6) segments.push(lineSegment(cursor, corner));
      cursor = corner;
      previous = corner;
      continue;
    }
    const before = {
      x: corner.x - (corner.x - previous.x) / inLength * radius,
      y: corner.y - (corner.y - previous.y) / inLength * radius,
    };
    const after = {
      x: corner.x + (next.x - corner.x) / outLength * radius,
      y: corner.y + (next.y - corner.y) / outLength * radius,
    };
    if (pointDistance(cursor, before) > 1e-6) segments.push(lineSegment(cursor, before));
    segments.push(cubicSegment(
      before,
      { x: before.x + (2 / 3) * (corner.x - before.x), y: before.y + (2 / 3) * (corner.y - before.y) },
      { x: after.x + (2 / 3) * (corner.x - after.x), y: after.y + (2 / 3) * (corner.y - after.y) },
      after,
    ));
    cursor = after;
    previous = corner;
  }
  const last = clean[clean.length - 1];
  if (pointDistance(cursor, last) > 1e-6) segments.push(lineSegment(cursor, last));
  return segments;
}

function segmentCrossesBoxInterior(from, to, box) {
  const eps = 0.5;
  if (Math.abs(from.y - to.y) < 1e-6) {
    if (from.y <= box.y + eps || from.y >= box.y + box.h - eps) return false;
    return Math.max(from.x, to.x) > box.x + eps && Math.min(from.x, to.x) < box.x + box.w - eps;
  }
  if (Math.abs(from.x - to.x) < 1e-6) {
    if (from.x <= box.x + eps || from.x >= box.x + box.w - eps) return false;
    return Math.max(from.y, to.y) > box.y + eps && Math.min(from.y, to.y) < box.y + box.h - eps;
  }
  return false;
}

function fallbackLanes(boxes, items) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const include = (x, y) => {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  };
  for (const box of boxes) {
    include(box.x, box.y);
    include(box.x + box.w, box.y + box.h);
  }
  for (const item of items) {
    if (!item || item.invalid) continue;
    for (const point of [item.start, item.a, item.b, item.end]) include(point.x, point.y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    left: minX - THUMBNAIL_LANE_INSET,
    right: maxX + THUMBNAIL_LANE_INSET,
    top: minY - THUMBNAIL_LANE_INSET,
    bottom: maxY + THUMBNAIL_LANE_INSET,
  };
}

/**
 * Bounded single-edge fallback for when the grid is too large, unreachable, or
 * out of work budget: try a few fixed orthogonal lane elbows and keep the
 * least box-crossing, shortest one. Endpoints and lead tangents stay intact.
 */
function fallbackSegments(item, boxes, lanes) {
  if (!item || item.invalid || !lanes) return [];
  const { start, a, b, end } = item;
  const candidates = [
    [a, { x: a.x, y: lanes.top }, { x: b.x, y: lanes.top }, b],
    [a, { x: a.x, y: lanes.bottom }, { x: b.x, y: lanes.bottom }, b],
    [a, { x: lanes.left, y: a.y }, { x: lanes.left, y: b.y }, b],
    [a, { x: lanes.right, y: a.y }, { x: lanes.right, y: b.y }, b],
    [a, { x: b.x, y: a.y }, b],
    [a, { x: a.x, y: b.y }, b],
    [a, b],
  ];
  let best = null;
  let bestCrossings = Infinity;
  let bestLength = Infinity;
  for (const candidate of candidates) {
    const full = [start, ...candidate, end];
    let crossings = 0;
    let length = 0;
    for (let index = 0; index < full.length - 1; index += 1) {
      const from = full[index];
      const to = full[index + 1];
      if (pointDistance(from, to) < 1e-6) continue;
      length += Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
      for (const box of boxes) {
        if (segmentCrossesBoxInterior(from, to, box)) crossings += 1;
      }
    }
    if (crossings < bestCrossings || (crossings === bestCrossings && length < bestLength - 1e-6)) {
      best = candidate;
      bestCrossings = crossings;
      bestLength = length;
    }
  }
  if (!best) return [];
  const segments = [];
  if (pointDistance(start, a) > 1e-6) segments.push(lineSegment(start, a));
  segments.push(...roundedOrthogonalPath(best));
  if (pointDistance(b, end) > 1e-6) segments.push(lineSegment(b, end));
  return segments;
}

/**
 * Low-cost routing for dense thumbnails: same endpoints, port indices, arrow
 * tangents and obstacle clearance as the full router, but one shared coarse
 * grid instead of a per-edge dense grid search. A grid that is too large, an
 * unreachable/blocked route, or an exhausted work budget degrades only that
 * edge to a bounded approximate lane path; it never falls back to the full
 * router for the whole dense layer.
 */
function thumbnailEdgeRoutes(layout, nodes, limits) {
  const specs = previewRouteSpecs(layout, nodes);
  if (specs.length === 0) return [];
  // Same shared obstacle references every canvas route carries: settlement
  // rechecks and repairs dense probes against the real module/variable boxes.
  const obstacles = {
    modules: Array.isArray(layout.modules) ? layout.modules : [],
    variables: Array.isArray(layout.variables) ? layout.variables : [],
    texts: [],
  };
  const boxes = [];
  for (const box of [...(layout.modules || []), ...(layout.variables || [])]) {
    if (!isPlainObject(box) || ![box.x, box.y, box.w, box.h].every(Number.isFinite)) continue;
    boxes.push({ x: box.x, y: box.y, w: box.w, h: box.h });
  }
  const items = [];
  for (const spec of specs) {
    const ends = previewRouteEnds(spec);
    if (!ends) {
      items.push({ spec, invalid: true });
      continue;
    }
    const a = { x: ends.start.x + ends.startDir * ends.startLead, y: ends.start.y };
    const b = { x: ends.end.x - ends.endDir * ends.endLead, y: ends.end.y };
    if (![a.x, a.y, b.x, b.y].every(Number.isFinite)) {
      items.push({ spec, invalid: true });
      continue;
    }
    items.push({ spec, ...ends, a, b });
  }
  const validItems = items.filter((item) => !item.invalid);
  let grid = null;
  if (validItems.length === items.length && validItems.length > 0) {
    grid = buildThumbnailGrid(validItems, boxes, limits.gridVertices);
  }
  const lanes = fallbackLanes(boxes, validItems);
  const budget = { limit: Math.max(0, Math.floor(limits.workBudget)), used: 0 };
  const routes = [];
  for (const item of items) {
    let segments = null;
    let approximate = false;
    if (!item.invalid && grid) {
      const path = orthogonalPath(
        item.a,
        item.b,
        item.startDir > 0 ? 0 : 2,
        item.endDir > 0 ? 0 : 2,
        grid,
        budget,
      );
      if (path) {
        const built = [];
        if (pointDistance(item.start, item.a) > 1e-6) built.push(lineSegment(item.start, item.a));
        built.push(...roundedOrthogonalPath(path));
        if (pointDistance(item.b, item.end) > 1e-6) built.push(lineSegment(item.b, item.end));
        if (built.length > 0) segments = built;
      }
    }
    if (!segments) {
      approximate = true;
      segments = item.invalid ? [] : fallbackSegments(item, boxes, lanes);
    }
    const route = {
      fromVariable: item.spec.fromVariable,
      variable: item.spec.variable,
      module: item.spec.module,
      side: item.spec.side,
      index: item.spec.index,
      total: item.spec.total,
      port: item.spec.port,
      obstacles,
      segments,
      thumbnail: true,
    };
    if (approximate) route.fallback = true;
    routes.push(route);
  }
  return routes;
}

function lastResortRoutes(layout, nodes) {
  const routes = [];
  const obstacles = {
    modules: Array.isArray(layout.modules) ? layout.modules : [],
    variables: Array.isArray(layout.variables) ? layout.variables : [],
    texts: [],
  };
  let specs = [];
  try {
    specs = previewRouteSpecs(layout, nodes);
  } catch {
    specs = [];
  }
  for (const spec of specs) {
    let segments = [];
    try {
      const ends = previewRouteEnds(spec);
      if (ends) segments = [lineSegment(ends.start, ends.end)];
    } catch {
      segments = [];
    }
    routes.push({
      fromVariable: spec.fromVariable,
      variable: spec.variable,
      module: spec.module,
      side: spec.side,
      index: spec.index,
      total: spec.total,
      port: spec.port,
      obstacles,
      segments,
      thumbnail: true,
      fallback: true,
    });
  }
  return routes;
}

/** First finite anchor of a route: its own segments, then its port, then origin. */
function routeAnchor(route) {
  const segments = Array.isArray(route.segments) ? route.segments : [];
  for (const segment of segments) {
    for (const point of [segment && segment.p0, segment && segment.p1]) {
      if (isPlainObject(point) && Number.isFinite(point.x) && Number.isFinite(point.y)) {
        return { x: point.x, y: point.y };
      }
    }
  }
  const port = route.port;
  if (isPlainObject(port) && Number.isFinite(port.x) && Number.isFinite(port.y)) {
    return { x: port.x, y: port.y };
  }
  return { x: 0, y: 0 };
}

/**
 * One route settlement cannot place. The segments stay as the edit anchor; the
 * view treats `netIssue` as the only reason not to paint a connected net, so an
 * unplaced branch is never drawn as a normal wire, arrow or bridge.
 */
function markRoutePending(route) {
  if (isPlainObject(route.netIssue)) return route;
  const anchor = routeAnchor(route);
  route.netIssue = { kind: "pending", other: "", x: anchor.x, y: anchor.y };
  return route;
}

/** Every route of a plan no validator could check is unplaced, never painted. */
function markAllRoutesPending(routes) {
  for (const route of routes) {
    if (route) markRoutePending(route);
  }
}

/**
 * Revalidate the complete dense route set with the same settlement the canvas
 * uses. It returns the routes in input order, keeps the segments of a route it
 * cannot place and adds `netIssue`; a branch it repairs comes back as a new
 * object without an issue, so a fallback that was rebuilt counts as placed.
 * Thumbnail/fallback markers stay attached so framing, drawing and the existing
 * degradation contract keep seeing the same routes. Returns false when the
 * shared settlement throws or returns an unusable table; the caller then marks
 * every route pending, because an unvalidated path must never be painted as a
 * connected wire.
 */
function settleThumbnailRoutes(routes, quick) {
  let settled;
  try {
    settled = settleNetRoutes(routes, { quick });
  } catch {
    return false;
  }
  if (!Array.isArray(settled) || settled.length !== routes.length) return false;
  for (let index = 0; index < routes.length; index += 1) {
    const base = routes[index];
    const next = settled[index];
    if (!isPlainObject(next)) continue;
    next.thumbnail = true;
    if (base.fallback === true) {
      next.fallback = true;
      // Same object means the settlement kept the approximate geometry; a new
      // object without an issue means it rebuilt a real path for the branch.
      if (next === base && !isPlainObject(next.netIssue)) markRoutePending(next);
    }
    routes[index] = next;
  }
  return true;
}

/**
 * One route plan for a read-only preview: small scopes keep the exact full
 * router; scopes with more than THUMBNAIL_EDGE_LIMIT edges use the bounded
 * thumbnail router. Dense scopes never re-run the full router for the whole
 * layer: oversized grids or exhausted work budget degrade one edge at a time to
 * a bounded approximate path. The whole dense route set is then revalidated by
 * the shared net settlement the canvas uses — exact local repairs below the
 * canvas background-route threshold, quick marking above it — so a preview
 * paints only routes that are proven conflict free; everything else keeps its
 * anchors and reports `netIssue`. Public limits are optional and only exist so
 * an embedder or test can lower the ceilings; production uses the constants.
 * The returned plan is bound to the exact layout/nodes objects it planned for,
 * so callers never reuse a stale route table after those change.
 */
export function planPreviewRoutes(layout, nodes, limits = {}) {
  const safeNodes = isPlainObject(nodes) ? nodes : {};
  const settings = isPlainObject(limits) ? limits : {};
  const edges = isPlainObject(layout) && Array.isArray(layout.edges) ? layout.edges : [];
  if (edges.length <= THUMBNAIL_EDGE_LIMIT) {
    return {
      layout,
      nodes: safeNodes,
      routes: planEdgeRoutes(layout, safeNodes, []),
      thumbnail: false,
      settled: true,
      quick: false,
    };
  }
  const caps = {
    gridVertices: Number.isFinite(settings.gridVertices)
      ? Math.max(0, settings.gridVertices)
      : THUMBNAIL_GRID_VERTEX_LIMIT,
    workBudget: Number.isFinite(settings.workBudget)
      ? Math.max(0, settings.workBudget)
      : THUMBNAIL_WORK_BUDGET,
  };
  // Above the canvas threshold exact local repairs would defeat the point of a
  // bounded thumbnail: quick revalidation keeps the cost flat and leaves the
  // conflicts explicitly pending.
  const quick = edges.length >= BACKGROUND_ROUTE_MIN_EDGES;
  let routes;
  let degraded = false;
  try {
    routes = thumbnailEdgeRoutes(layout, safeNodes, caps);
  } catch {
    degraded = true;
    routes = lastResortRoutes(layout, safeNodes);
  }
  let settled = false;
  if (!degraded) settled = settleThumbnailRoutes(routes, quick);
  // Over-budget lane fallbacks and a failed validation keep their segments as
  // edit anchors only: every branch of such a plan is explicitly unplaced.
  if (!settled) markAllRoutesPending(routes);
  return { layout, nodes: safeNodes, routes, thumbnail: true, settled, quick };
}

/**
 * Bounding box of everything the inner view paints, or null for empty content.
 * It unions the module/variable boxes with the control polygons of the routes
 * in the preview's route plan (computed once for this layout/nodes pair): a
 * folding route can leave the boxes, and cubic control points bound the drawn
 * Bezier. The view paints that same plan, so geometry and ink agree.
 */
function inkBoundsOf(layout, routePlan) {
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
  // Reuse the same route pass the view paints for this expanded inner scope.
  const routes = routePlan && Array.isArray(routePlan.routes) ? routePlan.routes : [];
  for (const route of routes) {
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
  if (!Number.isFinite(left) || !Number.isFinite(top)) {
    return null;
  }
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/** Card dimensions and scale from the already-recursed inner layout and its route plan. */
function measurePreview(inner, routePlan) {
  const bounds = inkBoundsOf(inner, routePlan);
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
    const routePlan = planPreviewRoutes(inner, info.child.modules);
    built.set(index, {
      module: modules[index],
      info,
      inner,
      routePlan,
      metrics: measurePreview(inner, routePlan),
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
    // One inner route pass serves both framing and painting. It is a
    // non-enumerable snapshot bound to this exact layout/nodes pair: never
    // serialized into the JSON graph signature and never a path/global cache.
    Object.defineProperty(preview, "routePlan", { value: entry.routePlan, enumerable: false });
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
