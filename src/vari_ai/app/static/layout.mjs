/**
 * Deterministic layered layout for the VariAI model graph.
 *
 * `layoutScope(doc, path)` reads one scope of the v2 document and returns
 * plain coordinates: no DOM, no randomness, so the renderer can draw an SVG
 * and `node --test` can check the result. Modules are assigned to columns by
 * data depth, variables sit between their writer and their readers, and
 * subgraphs are fixed-size boxes whose read-only input/output ports are derived
 * from the reads and writes inside them. Every returned `x`/`y` is the
 * top-left corner of the element box (a variable is drawn as a box-sized
 * circle by the caller).
 */

import { getScope, isSubgraph, visibleVariables } from "./doc.mjs";

const ORIGIN = 32;
const COLUMN_GAP = 300;
const ROW_GAP = 120;
const MODULE_W = 160;
const MODULE_H = 64;
const SUBGRAPH_W = 180;
const SUBGRAPH_H = 96;
const VARIABLE_W = 24;
const VARIABLE_H = 24;
const MIN_WIDTH = 2 * ORIGIN;
const MIN_HEIGHT = 2 * ORIGIN;

/**
 * Lay out the scope at `path`.
 *
 * Returns `{ width, height, modules, variables, edges }` where
 * `modules` is `[{name, op, kind, x, y, w, h}]` (`kind` is `"module"` or
 * `"subgraph"`, `op` is `null` for a subgraph), `variables` is
 * `[{name, x, y, shape}]` (`shape` is a copied array or `null`), and `edges`
 * is `[{from: {kind, name, port?}, to: {kind, name, port?}}]`. Only modules
 * and subgraphs declared in this scope are drawn; a variable is drawn when
 * this scope declares it or one of its modules uses it as a port.
 */
export function layoutScope(doc, path) {
  const scope = getScope(doc, path);
  const visible = visibleVariables(doc, path);
  // Derive each subgraph's read-only boundary from its subtree before laying
  // out, so boundary ports take part in depth, columns and edges like any
  // other port. The document itself is never written to.
  const boundaries = new Map();
  for (const [name, node] of Object.entries(scope.modules)) {
    if (isSubgraph(node)) {
      boundaries.set(name, subgraphBoundary(doc, path, name));
    }
  }
  const modules = scopeModules(scope, boundaries);
  const writersOf = writersByVariable(modules);
  const depths = moduleDepths(modules, writersOf);
  const variables = scopeVariables(scope, modules);

  // One lane per numeric column; modules live on integer columns and
  // variables on half columns so a lane never mixes the two kinds. A lane at
  // `d + 0.5` is centered in the inter-column gap after depth `d`: the gap is
  // COLUMN_GAP wide, the widest node box in a column is SUBGRAPH_W, and the
  // 24px variable box sits at the midpoint of the remaining space, leaving
  // the same room on both sides for its labels and the wires that reach it.
  const lanes = new Map();
  const moduleEntries = new Map();
  const variableEntries = new Map();

  for (const module of modules) {
    const entry = {
      name: module.name,
      op: module.subgraph ? null : module.op,
      kind: module.subgraph ? "subgraph" : "module",
      x: 0,
      y: 0,
      w: module.subgraph ? SUBGRAPH_W : MODULE_W,
      h: module.subgraph ? SUBGRAPH_H : MODULE_H,
    };
    if (module.subgraph) {
      entry.inputs = [...module.inputs];
      entry.outputs = [...module.outputs];
    }
    moduleEntries.set(module.name, entry);
    addToLane(lanes, depths.get(module.name), { name: module.name, kind: "module", box: entry });
  }

  for (const name of variables) {
    const writers = writersOf.get(name) ?? [];
    const column = writers.length === 0
      ? 0
      : Math.max(...writers.map((writer) => depths.get(writer))) + 0.5;
    const body = visible[name];
    const entry = {
      name,
      x: 0,
      y: 0,
      w: VARIABLE_W,
      h: VARIABLE_H,
      shape: body !== undefined && Array.isArray(body.shape) ? [...body.shape] : null,
    };
    variableEntries.set(name, entry);
    addToLane(lanes, column, { name, kind: "variable", box: entry });
  }

  for (const { column, members } of [...lanes.values()].sort((a, b) => a.column - b.column)) {
    // Stable order inside a lane keeps the layout reproducible for equal names.
    members.sort(compareMembers);
    members.forEach((member, row) => {
      member.box.x = laneX(column);
      member.box.y = ORIGIN + row * ROW_GAP;
    });
  }

  const boxes = [...moduleEntries.values(), ...variableEntries.values()];
  const width = boxes.length === 0
    ? MIN_WIDTH
    : Math.max(...boxes.map((box) => box.x + box.w)) + ORIGIN;
  const height = boxes.length === 0
    ? MIN_HEIGHT
    : Math.max(...boxes.map((box) => box.y + box.h)) + ORIGIN;

  return {
    width,
    height,
    modules: [...moduleEntries.values()],
    variables: [...variableEntries.values()].map(({ name, x, y, shape }) => ({ name, x, y, shape })),
    edges: layoutEdges(modules, variables),
  };
}

/**
 * Derived read-only boundary of the subgraph `name` under `path`.
 *
 * Walks the whole subtree with lexical shadowing: a port resolves to a
 * declaration on the chain from the subgraph down to its own scope, so a
 * variable declared inside the subtree is private, while anything resolving
 * above the subgraph is a parent-visible external variable. A name read and
 * written outside is neither a pure input nor a pure output, so it is left
 * off the boundary (the parent graph never draws a self-loop for it).
 */
export function subgraphBoundary(doc, path, name) {
  const root = getScope(doc, [...path, name]);
  const externalReads = [];
  const externalWrites = [];
  const seenReads = new Set();
  const seenWrites = new Set();
  const record = (list, seen, variable) => {
    if (!seen.has(variable)) {
      seen.add(variable);
      list.push(variable);
    }
  };
  const visit = (scope, inherited) => {
    const internal = new Set(inherited);
    for (const variable of Object.keys(scope.variables)) {
      internal.add(variable);
    }
    for (const moduleName of Object.keys(scope.modules).sort(compareNames)) {
      const node = scope.modules[moduleName];
      if (isSubgraph(node)) {
        visit(node, internal);
        continue;
      }
      const inputs = Array.isArray(node.inputs) ? node.inputs : [];
      const outputs = Array.isArray(node.outputs) ? node.outputs : [];
      for (const variable of inputs) {
        if (!internal.has(variable)) {
          record(externalReads, seenReads, variable);
        }
      }
      for (const variable of outputs) {
        if (!internal.has(variable)) {
          record(externalWrites, seenWrites, variable);
        }
      }
    }
  };
  visit(root, new Set());
  return {
    inputs: externalReads.filter((variable) => !seenWrites.has(variable)),
    outputs: externalWrites.filter((variable) => !seenReads.has(variable)),
  };
}

/**
 * Leaf modules of `layout` whose whole box lies inside `rect` (boundaries
 * included), in layout order. Subgraphs and excluded names (drafts) are never
 * selected; variables, ports and edges are not modules and never count.
 */
export function modulesInRect(layout, rect, excluded = []) {
  if (!layout || !Array.isArray(layout.modules) || !rect) {
    return [];
  }
  const skip = excluded instanceof Set
    ? excluded
    : new Set(Array.isArray(excluded) ? excluded : []);
  const left = Math.min(rect.x, rect.x + rect.w);
  const right = Math.max(rect.x, rect.x + rect.w);
  const top = Math.min(rect.y, rect.y + rect.h);
  const bottom = Math.max(rect.y, rect.y + rect.h);
  return layout.modules
    .filter((module) => module.kind === "module"
      && !skip.has(module.name)
      && left <= module.x
      && top <= module.y
      && module.x + module.w <= right
      && module.y + module.h <= bottom)
    .map((module) => module.name);
}

// --- document reading -----------------------------------------------------

/**
 * Current-scope modules in name order, flagging subgraphs as boxes. A
 * subgraph entry carries the derived read-only `inputs`/`outputs` (copied onto
 * the layout entry only; the document object is never touched).
 */
function scopeModules(scope, boundaries) {
  return Object.keys(scope.modules)
    .sort(compareNames)
    .map((name) => {
      const node = scope.modules[name];
      if (isSubgraph(node)) {
        const boundary = boundaries.get(name) ?? { inputs: [], outputs: [] };
        return {
          name,
          subgraph: true,
          inputs: [...boundary.inputs],
          outputs: [...boundary.outputs],
        };
      }
      return {
        name,
        subgraph: false,
        op: typeof node.op === "string" ? node.op : "",
        inputs: Array.isArray(node.inputs) ? node.inputs : [],
        outputs: Array.isArray(node.outputs) ? node.outputs : [],
      };
    });
}

/** Name of every variable the layout draws, in stable order. */
function scopeVariables(scope, modules) {
  const names = new Set(Object.keys(scope.variables));
  for (const module of modules) {
    for (const port of [...module.inputs, ...module.outputs]) {
      names.add(port);
    }
  }
  return [...names].sort(compareNames);
}

// --- graph analysis -------------------------------------------------------

/** Variable -> modules writing it, in module-name order. */
function writersByVariable(modules) {
  const writers = new Map();
  for (const module of modules) {
    for (const output of module.outputs) {
      if (!writers.has(output)) {
        writers.set(output, []);
      }
      writers.get(output).push(module.name);
    }
  }
  return writers;
}

/**
 * Column of every module: `1 + max(depth(writer))`, or `0` with no writer.
 * A back edge on a cycle contributes nothing, so a malformed graph still
 * lays out instead of recursing forever. Subgraphs take part through their
 * derived boundary ports, so inputs pull them right and outputs push readers
 * right.
 */
function moduleDepths(modules, writersOf) {
  const byName = new Map(modules.map((module) => [module.name, module]));
  const depths = new Map();
  const visiting = new Set();

  function depthOf(name) {
    if (depths.has(name)) {
      return depths.get(name);
    }
    if (visiting.has(name)) {
      return 0;
    }
    visiting.add(name);
    let depth = 0;
    for (const input of byName.get(name).inputs) {
      for (const writer of writersOf.get(input) ?? []) {
        if (writer !== name) {
          depth = Math.max(depth, 1 + depthOf(writer));
        }
      }
    }
    visiting.delete(name);
    depths.set(name, depth);
    return depth;
  }

  for (const module of modules) {
    depths.set(module.name, depthOf(module.name));
  }
  return depths;
}

// --- edges ----------------------------------------------------------------

/** Data edges: every variable to each reader, every writer to its variable. */
function layoutEdges(modules, variables) {
  const drawn = new Set(variables);
  const edges = [];
  const seen = new Set();
  const push = (edge) => {
    const key = [edge.from.kind, edge.from.name, edge.from.port ?? "",
      edge.to.kind, edge.to.name, edge.to.port ?? ""].join("\u0000");
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    edges.push(edge);
  };

  for (const module of modules) {
    for (const input of module.inputs) {
      if (drawn.has(input)) {
        push({ from: { kind: "variable", name: input }, to: { kind: "module", name: module.name, port: input } });
      }
    }
    for (const output of module.outputs) {
      if (drawn.has(output)) {
        push({ from: { kind: "module", name: module.name, port: output }, to: { kind: "variable", name: output } });
      }
    }
  }
  return edges;
}

// --- helpers --------------------------------------------------------------

/**
 * Left edge of a column lane: integer columns start at `ORIGIN + d * GAP`.
 * Half columns are the gap after depth `d`; they sit centered between the
 * widest node box (a subgraph) in that column and the next column, so the
 * space on either side of the 24px variable box is the same.
 */
function laneX(column) {
  const depth = Math.floor(column);
  const gapLane = column - depth >= 0.5;
  const base = ORIGIN + depth * COLUMN_GAP;
  return gapLane ? base + SUBGRAPH_W + (COLUMN_GAP - SUBGRAPH_W - VARIABLE_W) / 2 : base;
}

function addToLane(lanes, column, member) {
  const key = String(column);
  if (!lanes.has(key)) {
    lanes.set(key, { column, members: [] });
  }
  lanes.get(key).members.push(member);
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareMembers(left, right) {
  const byName = compareNames(left.name, right.name);
  return byName !== 0 ? byName : compareNames(left.kind, right.kind);
}
