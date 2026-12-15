/**
 * Pure multi-selection helpers for the canvas shell.
 *
 * Everything here is DOM-free and never mutates its inputs: selection items
 * are copied (including their scope path), and every operation returns a
 * fresh array. Scope existence, leaf/subgraph checks and variable visibility
 * reuse `doc.mjs` so the selection can never drift from the document rules.
 */

import { getScope, isSubgraph, visibleVariables } from "./doc.mjs";

export const GROUP_DRAFT_HINT = "框选范围内有草稿节点，请先完成连线后再建子图";
const GROUP_NON_LEAF_HINT = "子图和变量不能成组，请只选择当前作用域的普通模块";

function copyItem(item) {
  if (!item || typeof item !== "object") {
    return null;
  }
  const copy = { kind: item.kind, name: item.name };
  if (Array.isArray(item.path)) {
    copy.path = [...item.path];
  }
  return copy;
}

function itemPath(item) {
  return item && Array.isArray(item.path) ? item.path : [];
}

function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

function draftSetOf(drafts) {
  if (drafts instanceof Set) {
    return drafts;
  }
  return new Set(Array.isArray(drafts) ? drafts : []);
}

/** A fresh empty selection. */
export function emptySelection() {
  return [];
}

/** Stable identity of one selection item: kind, scope path and name. */
export function selectionKey(item) {
  return JSON.stringify([item.kind, ...itemPath(item), item.name]);
}

/** Preserve order, drop duplicates, and copy every path. */
export function normalizeSelection(items) {
  const result = [];
  if (!Array.isArray(items)) {
    return result;
  }
  const seen = new Set();
  for (const item of items) {
    const copy = copyItem(item);
    if (copy === null) {
      continue;
    }
    const key = selectionKey(copy);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(copy);
  }
  return result;
}

/** Whether `item` is already in the selection (same kind, scope and name). */
export function itemInSelection(selection, item) {
  if (!Array.isArray(selection) || !item || typeof item !== "object") {
    return false;
  }
  const key = selectionKey(item);
  return selection.some((entry) => entry && selectionKey(entry) === key);
}

/** Add an item to the end, or remove it; returns a fresh array. */
export function toggleSelection(selection, item) {
  const current = normalizeSelection(selection);
  const copy = copyItem(item);
  if (copy === null) {
    return current;
  }
  const key = selectionKey(copy);
  const kept = current.filter((entry) => selectionKey(entry) !== key);
  if (kept.length !== current.length) {
    return kept;
  }
  return [...current, copy];
}

/** A single-item selection, or the empty selection for no valid item. */
export function singleSelection(item) {
  const copy = copyItem(item);
  return copy === null ? [] : [copy];
}

/** The one selected item of `kind`, or null for empty / multi / other kind. */
export function soleSelection(selection, kind) {
  if (!Array.isArray(selection) || selection.length !== 1) {
    return null;
  }
  const item = selection[0];
  return item && item.kind === kind ? item : null;
}

/**
 * Keep only items that still exist in the current scope with a matching kind
 * (leaf modules and subgraphs are distinct; variables must be visible here).
 * `drafts` is accepted for call-site parity: drafts live in the local document,
 * so they pass the existence/kind checks and are only filtered when grouping.
 */
export function pruneSelection(selection, doc, path, drafts = new Set()) {
  void drafts;
  if (!doc || !Array.isArray(selection)) {
    return [];
  }
  let scope = null;
  let visible = {};
  try {
    scope = getScope(doc, path);
    visible = visibleVariables(doc, path);
  } catch {
    return [];
  }
  const result = [];
  for (const item of normalizeSelection(selection)) {
    const scopePath = itemPath(item);
    if (!samePath(scopePath, path)) {
      continue;
    }
    if (item.kind === "variable") {
      if (Object.hasOwn(visible, item.name)) {
        result.push(item);
      }
      continue;
    }
    if (item.kind !== "module" && item.kind !== "subgraph") {
      continue;
    }
    if (!Object.hasOwn(scope.modules, item.name)) {
      continue;
    }
    const node = scope.modules[item.name];
    if (item.kind === "subgraph") {
      if (isSubgraph(node)) {
        result.push(item);
      }
    } else if (!isSubgraph(node)) {
      result.push(item);
    }
  }
  return result;
}

/**
 * Every fully contained module/subgraph box and variable chip in `rect`.
 * Boxes come in layout order, then variables. Negative width/height are
 * normalised; boundaries are inclusive.
 */
export function itemsInRect(layout, rect, path = []) {
  if (!layout || !rect) {
    return [];
  }
  const left = Math.min(rect.x, rect.x + rect.w);
  const right = Math.max(rect.x, rect.x + rect.w);
  const top = Math.min(rect.y, rect.y + rect.h);
  const bottom = Math.max(rect.y, rect.y + rect.h);
  const items = [];
  for (const module of layout.modules || []) {
    if (left <= module.x && top <= module.y
      && module.x + module.w <= right && module.y + module.h <= bottom) {
      items.push({
        kind: module.kind === "subgraph" ? "subgraph" : "module",
        path: [...path],
        name: module.name,
      });
    }
  }
  for (const variable of layout.variables || []) {
    if (left <= variable.x && top <= variable.y
      && variable.x + variable.w <= right && variable.y + variable.h <= bottom) {
      items.push({ kind: "variable", path: [...path], name: variable.name });
    }
  }
  return items;
}

/**
 * Group controls derive from the unified selection instead of a separate
 * marquee set. `names` are the groupable leaf modules, `draftNames` are the
 * selected local drafts, `count` counts selected leaf modules (drafts
 * included, so the UI can explain why they cannot be grouped), and `hint` is
 * the draft or non-leaf explanation.
 */
export function groupSelectionInfo(selection, doc, path, drafts = new Set()) {
  const info = { names: [], draftNames: [], count: 0, hint: "" };
  if (!doc || !Array.isArray(selection)) {
    return info;
  }
  let scope;
  try {
    scope = getScope(doc, path);
  } catch {
    return info;
  }
  const draftKeys = draftSetOf(drafts);
  let hasNonLeaf = false;
  for (const item of normalizeSelection(selection)) {
    if (!samePath(itemPath(item), path)) {
      continue;
    }
    if (item.kind === "variable" || item.kind === "subgraph") {
      hasNonLeaf = true;
      continue;
    }
    if (item.kind !== "module" || !Object.hasOwn(scope.modules, item.name)) {
      continue;
    }
    if (isSubgraph(scope.modules[item.name])) {
      hasNonLeaf = true;
      continue;
    }
    if (draftKeys.has(JSON.stringify([...path, item.name]))) {
      info.draftNames.push(item.name);
    } else {
      info.names.push(item.name);
    }
  }
  info.count = info.names.length + info.draftNames.length;
  if (info.draftNames.length > 0) {
    info.hint = GROUP_DRAFT_HINT;
  } else if (hasNonLeaf) {
    info.hint = GROUP_NON_LEAF_HINT;
  }
  return info;
}

/** Count selection items per kind (unknown kinds are ignored). */
export function selectionSummary(selection) {
  const summary = { count: 0, module: 0, subgraph: 0, variable: 0 };
  for (const item of normalizeSelection(selection)) {
    if (item.kind === "module" || item.kind === "subgraph" || item.kind === "variable") {
      summary[item.kind] += 1;
      summary.count += 1;
    }
  }
  return summary;
}
