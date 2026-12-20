/**
 * Deterministic layered layout for the VariAI model graph.
 *
 * `layoutScope(doc, path, shapes?)` reads one scope of the v2 document and
 * returns plain coordinates: no DOM, no randomness, so the renderer can draw
 * an SVG and `node --test` can check the result.
 *
 * Modules are assigned to columns by data depth, left to right. Variables are
 * horizontal chips in their own columns, never sharing an x-range with a
 * module: sources and intermediate values sit before their first reader,
 * terminal values just after their writer, unused variables at the left.
 * Rows follow declared port order: a
 * module's inputs run top to bottom, same-column chips are at least 70px
 * apart, multi-reader variables anchor their rightmost reader, single-reader
 * variables anchor their reader's port, and terminal values anchor their
 * writer's output port. Anchors are solved as difference constraints so the
 * example lands on its declared rows without any name special-casing.
 *
 * `shapes` is the server-derived shape table for this scope (name -> array or
 * string). When present its text sets the chip width exactly as the renderer
 * will draw it; without it the declared pin (or "?") is used. Every variable
 * entry carries `w`/`h` so the renderer and the router share one geometry.
 */

import {
  formatShape,
  getScope,
  isSubgraph,
  visibleVariables,
} from "./doc.mjs";
import { portY } from "./routing.mjs";

const ORIGIN = 20;
// Each column gap has a floor and a content-driven minimum: a chip column
// needs room for its widest chip plus its own leads on both sides.
const SOURCE_GAP = 72;
const MODULE_PITCH = 372;
const CHIP_GAP_AFTER_MODULE = 64;
const CHIP_GAP_BEFORE_MODULE = 72;
const TERMINAL_GAP = 64;
const MODULE_W = 160;
const MODULE_H = 64;
const SUBGRAPH_W = 172;
const SUBGRAPH_H = 68;
const CHIP_H = 30;
const CHIP_SPACING = 70;
const MODULE_ROW_GAP = 28;
// Port-driven height: one or two ports keep the base look; every extra
// visible circle adds 20px of pitch between the 16px insets, so the 10px
// visual circle and its 20px transparent hit area never overlap. The counts
// come from the real declared port lists (duplicates included), on both sides.
const PORT_INSET = 16;
const PORT_MIN_PITCH = 20;
const PORT_HEIGHT_THRESHOLD = 2;
const MIN_WIDTH = 2 * ORIGIN;
const MIN_HEIGHT = 2 * ORIGIN;

// Chip metrics shared in spirit with the renderer: left/right padding, the
// status dot and its gaps, then the name and the monospaced shape text.
const CHIP_PAD_LEFT = 23;
const CHIP_PAD_RIGHT = 11;
const CHIP_GAP = 7;
const CHIP_MIN_SHAPE_WIDTH = 7;
const CHIP_NAME_MIN = 34;
const CHIP_MAX_WIDTH = 180;
// Establishes the rendered width: proportional name text, monospaced shape
// text. Wide glyphs (CJK, W/M, capitals) are budgeted generously so a name
// never spills over its chip; the renderer fits its label with the same
// functions before painting.
const NAME_NARROW = "iljtfrI.,:;'!|()[] ";
const NAME_NARROW_WIDTH = 4.2;
const NAME_SPACE_WIDTH = 3.8;
const NAME_LOWER_WIDTH = 7.1;
const NAME_UPPER_WIDTH = 9.0;
const NAME_DIGIT_WIDTH = 7.4;
const NAME_WIDE_WIDTH = 12.8;
const NAME_CJK_WIDTH = 13.2;
const SHAPE_CHAR_WIDTH = 6.4;
const SHAPE_CJK_WIDTH = 10.6;
const CHIP_SAFETY = 2;

/** Deterministic estimated advance of one proportional name glyph. */
function nameGlyphWidth(char) {
  const code = char.codePointAt(0);
  if (code >= 0x2e80) return NAME_CJK_WIDTH;
  if (char === " ") return NAME_SPACE_WIDTH;
  if (char === "W" || char === "M") return NAME_WIDE_WIDTH;
  if (char === "w" || char === "m") return NAME_WIDE_WIDTH - 2;
  if (char >= "A" && char <= "Z") return NAME_UPPER_WIDTH;
  if (char >= "0" && char <= "9") return NAME_DIGIT_WIDTH;
  if (NAME_NARROW.includes(char)) return NAME_NARROW_WIDTH;
  return NAME_LOWER_WIDTH;
}

/** Deterministic estimated advance of one monospaced shape glyph. */
function shapeGlyphWidth(char) {
  return char.codePointAt(0) >= 0x2e80 ? SHAPE_CJK_WIDTH : SHAPE_CHAR_WIDTH;
}

/** Estimated rendered width of a name in the chip's 12.6px semibold face. */
export function chipNameWidth(text) {
  let width = 0;
  for (const char of String(text)) {
    width += nameGlyphWidth(char);
  }
  return width;
}

/** Estimated rendered width of a shape in the chip's 10.4px mono face. */
export function chipShapeWidth(text) {
  let width = 0;
  for (const char of String(text)) {
    width += shapeGlyphWidth(char);
  }
  return width;
}

/**
 * Smallest box height that keeps every visible ordered port circle and its
 * 20px hit target apart. One/two ports keep the base (64 module / 68 subgraph)
 * so the accepted look is unchanged; three or more grow by 20px per circle.
 */
function portDrivenHeight(base, inputCount, outputCount) {
  const most = Math.max(inputCount, outputCount);
  if (most <= PORT_HEIGHT_THRESHOLD) {
    return base;
  }
  return Math.max(base, 2 * PORT_INSET + (most - 1) * PORT_MIN_PITCH);
}

/** Width of the horizontal chip the renderer draws for `name` and `shapeText`. */
export function chipWidth(name, shapeText) {
  const nameWidth = Math.max(6, chipNameWidth(name));
  const shapeWidth = Math.max(CHIP_MIN_SHAPE_WIDTH, chipShapeWidth(shapeText));
  const natural = CHIP_PAD_LEFT + nameWidth + CHIP_GAP + shapeWidth + CHIP_PAD_RIGHT + CHIP_SAFETY;
  return Math.min(CHIP_MAX_WIDTH, Math.ceil(natural));
}

/** Shape text a chip shows when the server has not supplied an inferred shape. */
export function chipShapeText(name, shapes, body) {
  let shape = null;
  if (shapes && Object.hasOwn(shapes, name) && Array.isArray(shapes[name])) {
    shape = shapes[name];
  } else if (body && Array.isArray(body.shape)) {
    shape = body.shape;
  }
  return formatShape(shape) || "?";
}

/**
 * Text that fits the chip's fixed width: the name comes first, then the shape
 * on the same line; a very long name is shortened with an ellipsis (its full
 * value stays available in the element's title).
 */
export function chipLabels(name, shapeText, width) {
  const available = width - CHIP_PAD_LEFT - CHIP_PAD_RIGHT - CHIP_SAFETY;
  const fullNameWidth = chipNameWidth(name);
  const fullShapeWidth = Math.max(CHIP_MIN_SHAPE_WIDTH, chipShapeWidth(shapeText));
  if (fullNameWidth + CHIP_GAP + fullShapeWidth <= available + 1e-6) {
    return { name, shape: shapeText, nameWidth: fullNameWidth, shapeWidth: fullShapeWidth };
  }
  const fit = (text, room, kind) => {
    const glyph = kind === "name" ? nameGlyphWidth : shapeGlyphWidth;
    if ((kind === "name" ? chipNameWidth(text) : chipShapeWidth(text)) <= room + 1e-6) {
      return text;
    }
    const ellipsis = glyph("\u2026");
    let used = 0;
    let out = "";
    for (const char of text) {
      const advance = glyph(char);
      if (used + advance + ellipsis > room + 1e-6) {
        break;
      }
      used += advance;
      out += char;
    }
    if (out === "") {
      return room + 1e-6 >= ellipsis ? "\u2026" : "";
    }
    return out + "\u2026";
  };
  // A name that fits on its own keeps its full text and gives the remaining
  // room to the shape (an overlong shape is ellipsized, never hidden).
  if (fullNameWidth + CHIP_GAP + CHIP_MIN_SHAPE_WIDTH <= available + 1e-6) {
    const shape = fit(shapeText, available - CHIP_GAP - fullNameWidth, "shape");
    return {
      name,
      shape,
      nameWidth: fullNameWidth,
      shapeWidth: chipShapeWidth(shape),
    };
  }
  // Both are long: reserve room for the shape first (when it fits beside a
  // readable name), then ellipsize the name into the rest. The shape is never
  // silently dropped; the full name and shape stay in the native title and
  // accessible label.
  const shapeRoom = Math.min(
    fullShapeWidth,
    Math.max(CHIP_MIN_SHAPE_WIDTH, available - CHIP_GAP - CHIP_NAME_MIN),
  );
  const nameRoom = available - CHIP_GAP - shapeRoom;
  const fittedName = fit(name, nameRoom, "name");
  const fittedShape = fit(shapeText, shapeRoom, "shape");
  return {
    name: fittedName,
    shape: fittedShape,
    nameWidth: chipNameWidth(fittedName),
    shapeWidth: chipShapeWidth(fittedShape),
  };
}

/**
 * Lay out the scope at `path`.
 *
 * Returns `{ width, height, modules, variables, edges }` where
 * `modules` is `[{name, op, kind, x, y, w, h}]` (`kind` is `"module"` or
 * `"subgraph"`, `op` is `null` for a subgraph), `variables` is
 * `[{name, x, y, shape, w, h}]` (`shape` is a copied array or `null`), and
 * `edges` is `[{from: {kind, name, port?}, to: {kind, name, port?}}]`. Only
 * modules and subgraphs declared in this scope are drawn; a variable is drawn
 * when this scope declares it or one of its modules uses it as a port.
 */
export function layoutScope(doc, path, shapes = {}, portHints = {}) {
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
  applyPortHints(modules, boundaries, portHints);
  const variableNames = scopeVariables(scope, modules);

  // Logical ports: duplicates only count at their first declared position for
  // ordering and anchors; the renderer still draws every declared entry.
  const ports = new Map();
  for (const module of modules) {
    ports.set(module.name, {
      declared: module,
      inputs: dedupe(module.inputs),
      outputs: dedupe(module.outputs),
    });
  }
  const readersOf = new Map();
  const writerPorts = new Map();
  for (const module of modules) {
    const logical = ports.get(module.name);
    logical.inputs.forEach((name, index) => {
      addToMap(readersOf, name, { module: module.name, index });
    });
    logical.outputs.forEach((name, index) => {
      addToMap(writerPorts, name, { module: module.name, index });
    });
  }
  // Variable -> module names writing it (deduplicated, in module order).
  const writersOf = new Map();
  for (const [name, writers] of writerPorts) {
    writersOf.set(name, [...new Set(writers.map((writer) => writer.module))]);
  }
  const depths = moduleDepths(modules, writersOf);
  const maxDepth = modules.length === 0
    ? -1
    : Math.max(...modules.map((module) => depths.get(module.name)));

  // --- entries -------------------------------------------------------------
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
      h: portDrivenHeight(
        module.subgraph ? SUBGRAPH_H : MODULE_H,
        module.inputs.length,
        module.outputs.length,
      ),
    };
    if (module.subgraph) {
      entry.inputs = [...module.inputs];
      entry.outputs = [...module.outputs];
      if (Array.isArray(module.inputLabels)) {
        entry.inputLabels = [...module.inputLabels];
      }
      if (Array.isArray(module.outputLabels)) {
        entry.outputLabels = [...module.outputLabels];
      }
    }
    moduleEntries.set(module.name, entry);
  }
  for (const name of variableNames) {
    const body = visible[name];
    const shapeText = chipShapeText(name, shapes, body);
    variableEntries.set(name, {
      name,
      x: 0,
      y: 0,
      w: chipWidth(name, shapeText),
      h: CHIP_H,
      shape: body !== undefined && Array.isArray(body.shape) ? [...body.shape] : null,
    });
  }

  // --- variable columns ----------------------------------------------------
  // A slot is a half-integer chip column: -0.5 before module column 0,
  // k + 0.5 in the gap after module column k. Keep backward edges on the
  // far right when a malformed cycle leaves no forward reader.
  const slotOf = new Map();
  for (const name of variableNames) {
    const writers = writersOf.get(name) ?? [];
    const readers = readersOf.get(name) ?? [];
    const lastWriter = Math.max(-1, ...writers.map((writer) => depths.get(writer)));
    let slot = readers.length ? maxDepth + 0.5 : lastWriter + 0.5;
    for (const reader of readers) {
      const depth = depths.get(reader.module);
      if (depth > lastWriter) slot = Math.min(slot, depth - 0.5);
    }
    slotOf.set(name, slot);
  }
  const columns = new Map();
  for (const name of variableNames) {
    const key = String(slotOf.get(name));
    if (!columns.has(key)) {
      columns.set(key, { slot: slotOf.get(name), names: [] });
    }
    columns.get(key).names.push(name);
  }

  // --- module rows (top to bottom within each depth column) ----------------
  const sourceOrder = new Map();
  const sourceColumn = columns.get("-0.5");
  if (sourceColumn) {
    const sourceNames = [...sourceColumn.names].sort((left, right) => {
      const keyLeft = sourceKey(left, readersOf, depths);
      const keyRight = sourceKey(right, readersOf, depths);
      return compareTuples(keyLeft, keyRight) || compareNames(left, right);
    });
    sourceColumn.names = sourceNames;
    sourceNames.forEach((name, index) => sourceOrder.set(name, index));
  }

  const moduleRows = new Map();
  const moduleColumns = new Map();
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const names = modules
      .filter((module) => depths.get(module.name) === depth)
      .map((module) => module.name);
    names.sort((left, right) => {
      const keyLeft = [moduleArrivalHint(left, ports, readersOf, writersOf, depths, moduleRows, sourceOrder), left];
      const keyRight = [moduleArrivalHint(right, ports, readersOf, writersOf, depths, moduleRows, sourceOrder), right];
      return compareTuples(keyLeft, keyRight) || compareNames(left, right);
    });
    names.forEach((name, index) => moduleRows.set(name, index));
    moduleColumns.set(depth, names);
  }

  // Stable row-aware re-sort of the source column now that reader module rows
  // exist. The bootstrap order above only knew reader depth + input port index;
  // the row-aware sourceKey inserts the real sorted reader row. Equal keys keep
  // bootstrap order via stable Array.sort; sourceOrder is not rebuilt because
  // moduleArrivalHint, its only reader, has already finished the row loop.
  if (sourceColumn) {
    const rowKeys = new Map(
      sourceColumn.names.map((name) => [name, sourceKey(name, readersOf, depths, moduleRows)]),
    );
    sourceColumn.names.sort((left, right) => compareTuples(rowKeys.get(left), rowKeys.get(right)));
  }

  // --- chip orders inside their columns ------------------------------------
  const chipOrder = new Map();
  for (const name of variableNames) {
    if (slotOf.get(name) !== -0.5) {
      chipOrder.set(name, chipOrderKey(name, readersOf, writerPorts, depths, moduleRows));
    }
  }
  // A chip shared between the two sides of a gap already follows its
  // reader. Insert terminal siblings around it in writer order, even if
  // extra sources shifted its input index on the other side.
  for (const { name } of modules) {
    let previous = null;
    const pending = [];
    for (const output of ports.get(name).outputs) {
      if (slotOf.get(output) !== depths.get(name) + 0.5) continue;
      if (readersOf.has(output)) {
        previous = chipOrder.get(output).slice(0, 3);
        pending.forEach((item, i) => chipOrder.set(item, [...previous, -1, i]));
        pending.length = 0;
      } else {
        pending.push(output);
      }
    }
    if (previous) pending.forEach((item, i) => chipOrder.set(item, [...previous, 1, i]));
  }
  const chipColumns = new Map();
  for (const [key, column] of columns) {
    if (column.slot === -0.5) {
      chipColumns.set(key, [...column.names]);
      continue;
    }
    const names = [...column.names].sort((left, right) => {
      return compareTuples(chipOrder.get(left), chipOrder.get(right)) || compareNames(left, right);
    });
    column.names = names;
    chipColumns.set(key, names);
  }

  // --- horizontal placement -------------------------------------------------
  for (const [name, entry] of moduleEntries) {
    entry.x = 0;
    entry.y = 0;
    void name;
  }
  const source = chipColumns.get("-0.5") ?? [];
  const sourceMax = source.reduce((max, name) => Math.max(max, variableEntries.get(name).w), 0);
  const sourceRight = ORIGIN + sourceMax;
  for (const name of source) {
    variableEntries.get(name).x = sourceRight - variableEntries.get(name).w;
  }
  // The reservoir after a module column starts past its widest box: a
  // subgraph column is 172px wide, not 160, so its following chip column must
  // still keep the full CHIP_GAP_AFTER_MODULE gap (and its S arc room).
  const columnWidth = (depth) => {
    let width = 0;
    for (const name of moduleColumns.get(depth) ?? []) {
      width = Math.max(width, moduleEntries.get(name).w);
    }
    return width || MODULE_W;
  };
  const moduleX = new Map();
  let previousModuleX = null;
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    let x;
    if (depth === 0) {
      x = sourceRight + SOURCE_GAP;
    } else {
      const midKey = String(depth - 0.5);
      const midNames = chipColumns.get(midKey) ?? [];
      const midX = previousModuleX + columnWidth(depth - 1) + CHIP_GAP_AFTER_MODULE;
      const midMax = midNames.reduce((max, name) => Math.max(max, variableEntries.get(name).w), 0);
      const afterChip = midNames.length > 0 ? midX + midMax + CHIP_GAP_BEFORE_MODULE : -Infinity;
      x = Math.max(previousModuleX + MODULE_PITCH, afterChip);
      for (const name of midNames) {
        const chip = variableEntries.get(name);
        chip.x = writersOf.has(name) ? midX : x - CHIP_GAP_BEFORE_MODULE - chip.w;
      }
    }
    moduleX.set(depth, x);
    for (const name of moduleColumns.get(depth) ?? []) {
      moduleEntries.get(name).x = x;
    }
    previousModuleX = x;
  }
  if (maxDepth >= 0) {
    const terminalKey = String(maxDepth + 0.5);
    const terminalNames = chipColumns.get(terminalKey) ?? [];
    const terminalX = moduleX.get(maxDepth) + columnWidth(maxDepth) + TERMINAL_GAP;
    for (const name of terminalNames) {
      variableEntries.get(name).x = terminalX;
    }
  }

  // --- anchors and vertical placement --------------------------------------
  const anchors = chooseAnchors(variableNames, chipColumns, readersOf, writerPorts, depths, moduleRows);
  const solveWith = (candidateAnchors) => {
    const built = buildGroups(moduleEntries, variableEntries, candidateAnchors, ports);
    const constraints = buildConstraints({
      moduleColumns,
      chipColumns,
      moduleEntries,
      variableEntries,
      groupOf: built.groupOf,
      relTop: built.relTop,
      maxDepth,
    });
    const values = solveGroups(built.groupList, constraints);
    return values === null ? null : { ...built, values };
  };
  // Try every anchor first. If the requested orderings contradict each other
  // (possible after hand edits), relax the least important tier first: terminal
  // chips, then source chips, then every non-terminal chip. Anchors on
  // the remaining tiers still keep the main rows steady.
  const terminalNames = new Set(variableNames.filter((name) => !readersOf.has(name)));
  const sourceNames = new Set(variableNames.filter((name) => !writersOf.has(name)));
  const withoutTerminal = new Map([...anchors].map(([name, anchor]) => [name, terminalNames.has(name) ? null : anchor]));
  const withoutSource = new Map([...anchors].map(([name, anchor]) => [name, sourceNames.has(name) ? null : anchor]));
  const terminalOnly = new Map([...anchors].map(([name, anchor]) => [name, terminalNames.has(name) ? anchor : null]));
  const noAnchors = new Map([...anchors.keys()].map((name) => [name, null]));
  const attempts = [anchors, withoutTerminal, withoutSource, terminalOnly, noAnchors];
  let solved = null;
  for (const attempt of attempts) {
    solved = solveWith(attempt);
    if (solved !== null) {
      break;
    }
  }
  const { groupOf, relTop, values: groupY } = solved;
  const cycleFree = groupY !== null;
  for (const [name, entry] of moduleEntries) {
    if (cycleFree) {
      entry.y = groupY.get(groupOf.get(`module:${name}`));
    }
  }
  for (const [name, entry] of variableEntries) {
    if (cycleFree) {
      entry.y = groupY.get(groupOf.get(`variable:${name}`)) + relTop.get(`variable:${name}`);
    }
  }
  if (!cycleFree) {
    // A contradictory ordering (only possible in odd cyclic graphs) falls back
    // to independent column lanes: no anchors, but still non-overlapping and
    // fully deterministic.
    for (const names of chipColumns.values()) {
      names.forEach((name, row) => {
        variableEntries.get(name).y = ORIGIN + row * CHIP_SPACING;
      });
    }
    for (const names of moduleColumns.values()) {
      let y = ORIGIN;
      for (const name of names) {
        const entry = moduleEntries.get(name);
        entry.y = y;
        y += entry.h + MODULE_ROW_GAP;
      }
    }
  }

  // Normalize so the topmost mark sits at ORIGIN.
  let minTop = Infinity;
  for (const entry of moduleEntries.values()) {
    minTop = Math.min(minTop, entry.y);
  }
  for (const entry of variableEntries.values()) {
    minTop = Math.min(minTop, entry.y);
  }
  if (Number.isFinite(minTop) && minTop !== ORIGIN) {
    const shift = ORIGIN - minTop;
    for (const entry of moduleEntries.values()) {
      entry.y += shift;
    }
    for (const entry of variableEntries.values()) {
      entry.y += shift;
    }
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
    variables: [...variableEntries.values()].map(({ name, x, y, shape, w, h }) => ({ name, x, y, shape, w, h })),
    edges: layoutEdges(modules, variableNames),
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

/**
 * Apply cached display order/labels for bound subgraph instances.
 *
 * A hint is keyed by subgraph name and carries, per direction, the ordered
 * bound variables with their display labels. It is used only when its variable
 * set exactly matches the derived read-only boundary for that subgraph, each
 * variable appears once, and both directions are consistent. Any mismatch
 * (missing/extra/wrong-direction variable, duplicate, unknown name) ignores the
 * whole hint for that subgraph: layout falls back to derived boundary order
 * with no labels, so a stale or tampered cache can never rewire or rename ports.
 */
function applyPortHints(modules, boundaries, portHints) {
  if (!portHints || typeof portHints !== "object") {
    return;
  }
  for (const module of modules) {
    if (!module || !module.subgraph) {
      continue;
    }
    const hint = portHints[module.name];
    if (!hint) {
      continue;
    }
    const boundary = boundaries.get(module.name);
    if (!boundary) {
      continue;
    }
    const resolveSide = (derived, rows) => {
      const list = Array.isArray(rows) ? rows : [];
      const variables = list.map((row) => (row && typeof row.variable === "string" ? row.variable : null));
      if (variables.some((value) => value === null)) {
        return null;
      }
      if (variables.length !== derived.length) {
        return null;
      }
      if (new Set(variables).size !== variables.length) {
        return null;
      }
      const derivedSet = new Set(derived);
      if (variables.some((value) => !derivedSet.has(value))) {
        return null;
      }
      const labels = list.map((row, index) => {
        const label = row && typeof row.label === "string" ? row.label : "";
        return label || variables[index];
      });
      return { variables, labels };
    };
    const inputs = resolveSide(boundary.inputs, hint.inputs);
    const outputs = resolveSide(boundary.outputs, hint.outputs);
    // Both directions must validate; an absent/empty side still matches an
    // empty derived boundary. Any invalid side drops the entire hint.
    if (!inputs || !outputs) {
      continue;
    }
    module.inputs = inputs.variables;
    module.inputLabels = inputs.labels;
    module.outputs = outputs.variables;
    module.outputLabels = outputs.labels;
  }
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
    for (const input of uniqueInputs(byName.get(name).inputs)) {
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

function uniqueInputs(inputs) {
  return [...new Set(inputs)];
}

// --- anchors and rows -----------------------------------------------------

/**
 * Source-column order: by the earliest reader's column and declared port,
 * so a source feeding the first input of an early module sits at the top.
 */
function sourceKey(name, readersOf, depths, moduleRows = null) {
  const readers = readersOf.get(name) ?? [];
  if (readers.length === 0) {
    return moduleRows ? [1, 0, 0, 0] : [1, 0, 0];
  }
  let best = null;
  for (const reader of readers) {
    const depth = depths.get(reader.module);
    const key = moduleRows
      ? [depth, moduleRows.get(reader.module), reader.index]
      : [depth, reader.index];
    if (best === null || compareTuples(key, best) < 0) {
      best = key;
    }
  }
  return moduleRows ? [0, best[0], best[1], best[2]] : [0, best[0], best[1]];
}

/**
 * Row hint of a module within its column: the topmost row of its inputs.
 * Writers are already placed in earlier columns; sources use their source
 * column order; anything else sinks below (ties break by name).
 */
function moduleArrivalHint(name, ports, readersOf, writersOf, depths, moduleRows, sourceOrder) {
  const depth = depths.get(name);
  let best = Infinity;
  for (const input of ports.get(name).inputs) {
    const writers = (writersOf.get(input) ?? []).filter((writer) => depths.get(writer) < depth);
    if (writers.length > 0) {
      for (const writer of writers) {
        const row = moduleRows.get(writer);
        if (row !== undefined) {
          best = Math.min(best, row);
        }
      }
    } else if (sourceOrder.has(input)) {
      best = Math.min(best, 1000 + sourceOrder.get(input));
    }
  }
  return best;
}

function chipOrderKey(name, readersOf, writerPorts, depths, moduleRows) {
  const readers = readersOf.get(name) ?? [];
  const ports = readers.length ? readers : writerPorts.get(name) ?? [];
  const keys = ports.map((port) => [
    depths.get(port.module),
    moduleRows.get(port.module) ?? 0,
    port.index,
  ]);
  keys.sort(compareTuples);
  // A gap can serve both sides. Interleave by local row and port rather
  // than sinking every terminal below the entire next module column.
  const [depth, row, index] = keys[0];
  return [row, index, depth, 0];
}

/**
 * Pick at most one anchor variable per (module, chip column). The same
 * module's ports only sit 16-32px apart, while two chips in one column need
 * 70px between their centers, so only the first chip in each column can
 * claim its anchor; later ones take a soft S curve instead.
 */
function chooseAnchors(variableNames, chipColumns, readersOf, writerPorts, depths, moduleRows) {
  const anchors = new Map();
  const columnNames = [...chipColumns.values()];
  for (const names of columnNames) {
    const claimed = new Set();
    for (const name of names) {
      const candidate = anchorCandidate(name, readersOf, writerPorts, depths, moduleRows);
      if (candidate === null || claimed.has(candidate.module)) {
        anchors.set(name, null);
        continue;
      }
      claimed.add(candidate.module);
      anchors.set(name, candidate);
    }
  }
  void variableNames;
  return anchors;
}

/** Rightmost reader's first port, or the writer's output port for a terminal. */
function anchorCandidate(name, readersOf, writerPorts, depths, moduleRows) {
  const readers = readersOf.get(name) ?? [];
  const pick = (entries, side) => {
    let best = null;
    for (const entry of entries) {
      const key = [depths.get(entry.module), moduleRows.get(entry.module) ?? 0, entry.index];
      if (best === null || compareTuples(key, best.key) > 0) {
        best = { ...entry, key, side };
      }
    }
    return best;
  };
  if (readers.length > 0) {
    return pick(readers, "inputs");
  }
  const writers = writerPorts.get(name) ?? [];
  if (writers.length > 0) {
    return pick(writers, "outputs");
  }
  return null;
}

/** Build anchor groups: each module and every chip anchored to it share a base. */
function buildGroups(moduleEntries, variableEntries, anchors, ports) {
  const groupOf = new Map();
  const relTop = new Map();
  const groupList = [];
  for (const [name, entry] of moduleEntries) {
    const key = `module:${name}`;
    groupOf.set(key, `group:${name}`);
    relTop.set(key, 0);
    groupList.push(`group:${name}`);
    void entry;
  }
  for (const [name, entry] of variableEntries) {
    const key = `variable:${name}`;
    relTop.set(key, 0);
    groupOf.set(key, `group:free:${name}`);
  }
  // Anchored variables inherit their module's group and port-relative offset.
  for (const [name, anchor] of anchors) {
    if (!anchor) {
      continue;
    }
    const variable = variableEntries.get(name);
    const moduleEntry = moduleEntries.get(anchor.module);
    // Ordering is logical, but a preceding duplicate still occupies a
    // visible port. Keep a single repeated value centred across its fan.
    const logical = ports.get(anchor.module);
    const side = logical.declared[anchor.side];
    const total = logical[anchor.side].length === 1 ? 1 : side.length;
    const offset = portY(moduleEntry, side.indexOf(name), total) - moduleEntry.y;
    groupOf.set(`variable:${name}`, `group:${anchor.module}`);
    relTop.set(`variable:${name}`, offset - variable.h / 2);
  }
  // Free variables need their own entry in the group list.
  for (const name of variableEntries.keys()) {
    const group = groupOf.get(`variable:${name}`);
    if (group.startsWith("group:free:") && !groupList.includes(group)) {
      groupList.push(group);
    }
  }
  return { groupOf, relTop, groupList };
}

/** Ordering constraints as `to >= from + weight` edges between group bases. */
function buildConstraints({
  moduleColumns, chipColumns, moduleEntries, variableEntries, groupOf, relTop, maxDepth,
}) {
  const edges = [];
  const add = (fromKey, toKey, weight) => {
    const from = groupOf.get(fromKey);
    const to = groupOf.get(toKey);
    if (from === undefined || to === undefined || from === to) {
      return;
    }
    edges.push({ from, to, weight });
  };
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const names = moduleColumns.get(depth) ?? [];
    for (let index = 1; index < names.length; index += 1) {
      const previous = moduleEntries.get(names[index - 1]);
      add(`module:${previous.name}`, `module:${names[index]}`, previous.h + MODULE_ROW_GAP);
    }
  }
  for (const names of chipColumns.values()) {
    for (let index = 1; index < names.length; index += 1) {
      const previous = names[index - 1];
      const current = names[index];
      const previousTop = relTop.get(`variable:${previous}`);
      const currentTop = relTop.get(`variable:${current}`);
      add(
        `variable:${previous}`,
        `variable:${current}`,
        previousTop - currentTop + CHIP_SPACING,
      );
    }
  }
  void variableEntries;
  return edges;
}

/** Longest-path solution of `to >= from + weight`; null when the order cycles. */
function solveGroups(groupList, edges) {
  const values = new Map(groupList.map((group) => [group, 0]));
  const count = groupList.length;
  let changed = false;
  for (let pass = 0; pass < count; pass += 1) {
    changed = false;
    for (const edge of edges) {
      const candidate = values.get(edge.from) + edge.weight;
      if (candidate > values.get(edge.to) + 1e-9) {
        values.set(edge.to, candidate);
        changed = true;
      }
    }
    if (!changed) {
      return values;
    }
  }
  return changed ? null : values;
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

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function addToMap(map, key, value) {
  if (!map.has(key)) {
    map.set(key, []);
  }
  map.get(key).push(value);
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareTuples(left, right) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === b) {
      continue;
    }
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    return a < b ? -1 : 1;
  }
  return 0;
}
