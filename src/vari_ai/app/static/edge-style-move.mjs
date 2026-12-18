/**
 * Pure edge-style migrations for port reconnects, variable rewires and removals.
 *
 * Edge styles are keyed by `edgeKey(path, edge)` = [path, module, kind, index,
 * variable]. Port edits change those coordinates: a swap exchanges two ports, a
 * removal/append shifts later indices, and a variable-end rewire replaces only
 * the variable in the key. Every helper below rebuilds a NEW Map in one pass
 * from the complete old Map, so colliding keys (duplicate input variables at
 * different indices, swaps, a removed first x and a surviving second x) never
 * overwrite each other, styles keep their full payload (mode, points, ...), and
 * scopes with the same module name stay isolated by their JSON path. Nothing
 * here mutates the input Map or the style values, so callers can keep the old
 * Map for an atomic rollback when the server rejects the document change.
 */

import { getScope } from "./doc.mjs";
import { edgeKey } from "./edge-edit.mjs";

function entriesOf(styles) {
  if (styles instanceof Map) {
    return [...styles.entries()];
  }
  if (Array.isArray(styles)) {
    const entries = [];
    for (const entry of styles) {
      if (Array.isArray(entry) && entry.length >= 2) {
        entries.push([entry[0], entry[1]]);
      }
    }
    return entries;
  }
  return [];
}

function copyStyles(styles) {
  return new Map(entriesOf(styles));
}

function parseStyleKey(key) {
  if (typeof key !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 5) return null;
  const [path, moduleName, kind, index, variable] = parsed;
  if (!Array.isArray(path)) return null;
  if (typeof moduleName !== "string") return null;
  if (kind !== "inputs" && kind !== "outputs") return null;
  if (!Number.isInteger(index) || index < 0) return null;
  if (typeof variable !== "string") return null;
  return { path, module: moduleName, kind, index, variable };
}

function samePath(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function portVariableAt(doc, path, target) {
  if (!doc || !target || typeof target.module !== "string") return undefined;
  let scope;
  try {
    scope = getScope(doc, path);
  } catch {
    return undefined;
  }
  if (!scope || !scope.modules
      || !Object.prototype.hasOwnProperty.call(scope.modules, target.module)) {
    return undefined;
  }
  const node = scope.modules[target.module];
  const ports = node && Array.isArray(node[target.kind]) ? node[target.kind] : null;
  if (!ports || !Number.isInteger(target.index) || target.index < 0
      || target.index >= ports.length) {
    return undefined;
  }
  return ports[target.index];
}

function styleAtPort(styles, path, target) {
  for (const [key] of entriesOf(styles)) {
    const parsed = parseStyleKey(key);
    if (!parsed || !samePath(parsed.path, path)) continue;
    if (parsed.module !== target.module || parsed.kind !== target.kind
        || parsed.index !== target.index) {
      continue;
    }
    return { key, variable: parsed.variable };
  }
  return null;
}

/** Re-key one port style, dropping a stale style already at the destination. */
function moveSingle(styles, fromKey, toKey) {
  if (fromKey === toKey) return copyStyles(styles);
  const result = new Map();
  for (const [key, value] of entriesOf(styles)) {
    if (key === fromKey) {
      result.set(toKey, value);
    } else if (key !== toKey) {
      result.set(key, value);
    }
  }
  return result;
}

/** Exchange two old port keys without letting either overwrite the other. */
function swapStyles(styles, sourceOldKey, targetOldKey, targetNewKey, sourceNewKey) {
  if (!targetOldKey) {
    return moveSingle(styles, sourceOldKey, targetNewKey);
  }
  const result = new Map();
  for (const [key, value] of entriesOf(styles)) {
    if (key === sourceOldKey) {
      result.set(targetNewKey, value);
    } else if (key === targetOldKey) {
      result.set(sourceNewKey, value);
    } else if (key !== targetNewKey && key !== sourceNewKey) {
      // A stale style at either destination key must not reappear as the moved
      // port's style, nor shadow one that actually migrates.
      result.set(key, value);
    }
  }
  return result;
}

/**
 * Move styles for one planReconnect result. `drop` is the original drop
 * descriptor, `newEdge` is `planned.edge`, and `oldDoc` is the document before
 * the change (only needed to know the target port's old variable for a swap;
 * without it the target's styled port is located from the Map).
 */
export function reconnectEdgeStyles(styles, path, edge, drop, newEdge, oldDoc) {
  if (!Array.isArray(path) || !edge || typeof edge !== "object"
      || !newEdge || typeof newEdge !== "object"
      || !drop || typeof drop !== "object") {
    return copyStyles(styles);
  }
  if (typeof edge.module !== "string" || typeof edge.variable !== "string"
      || (edge.kind !== "inputs" && edge.kind !== "outputs")
      || !Number.isInteger(edge.index) || edge.index < 0) {
    return copyStyles(styles);
  }
  const sourceOldKey = edgeKey(path, edge);
  const newKey = edgeKey(path, newEdge);

  // Variable-end reconnect: same port, only its variable follows the drop.
  if (typeof drop.variable === "string") {
    return moveSingle(styles, sourceOldKey, newKey);
  }
  if (typeof drop.module !== "string") return copyStyles(styles);
  if (drop.kind !== "inputs" && drop.kind !== "outputs") return copyStyles(styles);

  if (drop.append !== true) {
    // Swap on an existing port: both wired ports exchange variables and styles.
    if (sourceOldKey === newKey) return copyStyles(styles);
    const target = { module: drop.module, kind: drop.kind, index: drop.index };
    let targetOldVariable = portVariableAt(oldDoc, path, target);
    if (typeof targetOldVariable !== "string") {
      const found = styleAtPort(styles, path, target);
      if (found) targetOldVariable = found.variable;
    }
    let targetOldKey = null;
    let sourceNewKey = null;
    if (typeof targetOldVariable === "string") {
      targetOldKey = edgeKey(path, { ...target, variable: targetOldVariable });
      sourceNewKey = edgeKey(path, {
        module: edge.module, kind: edge.kind, index: edge.index, variable: targetOldVariable,
      });
      if (targetOldKey === newKey || sourceNewKey === sourceOldKey) {
        return copyStyles(styles);
      }
    }
    return swapStyles(styles, sourceOldKey, targetOldKey, newKey, sourceNewKey);
  }

  // Append (+): remove the source port and add it at the target end. Later
  // indices in the same module/kind shift down by one; unrelated lists keep
  // their indices. Index, not variable name, identifies a duplicate-input port.
  const sameList = drop.module === edge.module && drop.kind === edge.kind;
  const sourceIndex = edge.index;
  const result = new Map();
  for (const [key, value] of entriesOf(styles)) {
    const parsed = parseStyleKey(key);
    const inSourceList = Boolean(parsed)
      && samePath(parsed.path, path)
      && parsed.module === edge.module
      && parsed.kind === edge.kind;
    if (inSourceList) {
      if (parsed.index === sourceIndex) {
        result.set(newKey, value);
      } else if (parsed.index > sourceIndex) {
        result.set(edgeKey(path, {
          module: parsed.module,
          kind: parsed.kind,
          index: parsed.index - 1,
          variable: parsed.variable,
        }), value);
      } else {
        result.set(key, value);
      }
      continue;
    }
    if (!sameList && key === newKey) {
      // A stale old key at the newly appended target index must not shadow
      // (or replace) the style moved with the source port.
      continue;
    }
    result.set(key, value);
  }
  return result;
}

/**
 * Move the style of one port when wiring changes its variable at the same
 * index. Appends (no previous variable) and same-variable clicks are copies.
 */
export function wireEdgeStyles(styles, path, target, previousVariable, nextVariable) {
  if (!Array.isArray(path) || !target || typeof target !== "object"
      || typeof target.module !== "string"
      || (target.kind !== "inputs" && target.kind !== "outputs")
      || !Number.isInteger(target.index) || target.index < 0) {
    return copyStyles(styles);
  }
  if (typeof previousVariable !== "string" || typeof nextVariable !== "string"
      || previousVariable === nextVariable) {
    return copyStyles(styles);
  }
  const fromKey = edgeKey(path, { ...target, variable: previousVariable });
  const toKey = edgeKey(path, { ...target, variable: nextVariable });
  return moveSingle(styles, fromKey, toKey);
}

/**
 * Drop the removed port style and shift styles at later indices in the same
 * module/kind down by one. The remaining style at a colliding key (for example
 * inputs [x, x] removing index 0) comes from the surviving old index, never
 * from the deleted port.
 */
export function removePortStyles(styles, path, target) {
  if (!Array.isArray(path) || !target || typeof target !== "object"
      || typeof target.module !== "string"
      || (target.kind !== "inputs" && target.kind !== "outputs")
      || !Number.isInteger(target.index) || target.index < 0) {
    return copyStyles(styles);
  }
  const result = new Map();
  for (const [key, value] of entriesOf(styles)) {
    const parsed = parseStyleKey(key);
    if (!parsed || !samePath(parsed.path, path)
        || parsed.module !== target.module || parsed.kind !== target.kind) {
      result.set(key, value);
      continue;
    }
    if (parsed.index === target.index) continue;
    if (parsed.index > target.index) {
      result.set(edgeKey(path, {
        module: parsed.module,
        kind: parsed.kind,
        index: parsed.index - 1,
        variable: parsed.variable,
      }), value);
    } else {
      result.set(key, value);
    }
  }
  return result;
}
