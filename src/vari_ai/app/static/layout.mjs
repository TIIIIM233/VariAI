/**
 * Deterministic layered layout for the VariAI model graph.
 *
 * `layoutScope(doc, path)` reads one scope of the v2 document and returns
 * plain coordinates: no DOM, no randomness, so the renderer can draw an SVG
 * and `node --test` can check the result. Modules are assigned to columns by
 * data depth, variables sit between their writer and their readers, and
 * subgraphs are treated as fixed-size boxes. Every returned `x`/`y` is the
 * top-left corner of the element box (a variable is drawn as a box-sized
 * circle by the caller).
 */

import { getScope, isSubgraph, visibleVariables } from "./doc.mjs";

const ORIGIN = 24;
const COLUMN_GAP = 220;
const ROW_GAP = 120;
const VARIABLE_INSET = 8;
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
  const modules = scopeModules(scope);
  const writersOf = writersByVariable(modules);
  const depths = moduleDepths(modules, writersOf);
  const variables = scopeVariables(scope, modules);

  // One lane per numeric column; modules live on integer columns and
  // variables on half columns so a lane never mixes the two kinds. A lane at
  // `d + 0.5` is the inter-column gap after depth `d`: it starts
  // VARIABLE_INSET past the widest node box (SUBGRAPH_W) and the 24px
  // variable box clears the next column by the same inset, so a written
  // variable never overlaps its writer or the next layer.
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

// --- document reading -----------------------------------------------------

/** Current-scope modules in name order, flagging subgraphs as boxes. */
function scopeModules(scope) {
  return Object.keys(scope.modules)
    .sort(compareNames)
    .map((name) => {
      const node = scope.modules[name];
      if (isSubgraph(node)) {
        return { name, subgraph: true, inputs: [], outputs: [] };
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
 * lays out instead of recursing forever. Subgraphs have no ports and always
 * sit in the first column.
 */
function moduleDepths(modules, writersOf) {
  const byName = new Map(modules.filter((module) => !module.subgraph).map((module) => [module.name, module]));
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
    depths.set(module.name, module.subgraph ? 0 : depthOf(module.name));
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
 * Half columns are the gap after depth `d`; they start `VARIABLE_INSET` past
 * the widest node box (a subgraph), leaving the same inset before the next
 * column (`COLUMN_GAP - SUBGRAPH_W - 24 = 2 * VARIABLE_INSET`), so a written
 * variable overlaps neither its writer nor any node in the next layer.
 */
function laneX(column) {
  const depth = Math.floor(column);
  const gapLane = column - depth >= 0.5;
  const base = ORIGIN + depth * COLUMN_GAP;
  return gapLane ? base + SUBGRAPH_W + VARIABLE_INSET : base;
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
