/**
 * Pure bounded undo history for the VariAI canvas.
 *
 * The stack stores whole-graph snapshots rather than inverse operations: the
 * editor mixes whole-document PUTs, local-only drafts and page-only positions,
 * so reversing one operation by hand would be easy to get wrong. A snapshot is
 * the deep-cloned, selection/view-independent state needed to restore one point
 * in time: the v2 document, the local draft key set, manual positions, origin
 * hints and a binding fingerprint. Bindings are only ever compared, never
 * restored from a snapshot, and this module has no DOM access.
 *
 * Every function is total and non-mutating: history and snapshot inputs are
 * treated as read-only and the functions return new objects.
 */

import { withoutModules } from "./doc.mjs";

export const HISTORY_LIMIT = 50;

// --- small helpers ----------------------------------------------------------

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function positiveLimit(limit) {
  return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : HISTORY_LIMIT;
}

/** Recursively sort object keys so equivalent content has one fingerprint. */
function normalizeStable(value) {
  if (Array.isArray(value)) {
    return value.map(normalizeStable);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = normalizeStable(value[key]);
    }
    return out;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(normalizeStable(value));
}

/** Draft keys are JSON.stringify([...scopePath, moduleName]); parse them back. */
function parseDraftKey(key) {
  if (typeof key !== "string") {
    return null;
  }
  let segments;
  try {
    segments = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(segments) || segments.length === 0) {
    return null;
  }
  const name = segments[segments.length - 1];
  const path = segments.slice(0, -1);
  if (typeof name !== "string" || name === "") {
    return null;
  }
  if (!path.every((segment) => typeof segment === "string" && segment !== "")) {
    return null;
  }
  return { path, name };
}

function draftKeysToRefs(drafts) {
  const iterable = drafts instanceof Set
    ? [...drafts]
    : Array.isArray(drafts) ? drafts : [];
  const refs = [];
  for (const key of iterable) {
    const ref = parseDraftKey(key);
    if (ref) {
      refs.push(ref);
    }
  }
  return refs;
}

/** Duck-typed scope walk that returns null instead of throwing on a bad path. */
function asScope(value) {
  return value && typeof value === "object"
    && value.modules && typeof value.modules === "object"
    ? value
    : null;
}

function walkScope(doc, path) {
  let scope = asScope(doc);
  if (!scope) {
    return null;
  }
  const segments = Array.isArray(path) ? path : [];
  for (const segment of segments) {
    if (typeof segment !== "string"
        || !Object.prototype.hasOwnProperty.call(scope.modules, segment)) {
      return null;
    }
    const next = asScope(scope.modules[segment]);
    if (!next) {
      return null;
    }
    scope = next;
  }
  return scope;
}

// --- history container ------------------------------------------------------

export function createHistory(limit = HISTORY_LIMIT) {
  return { limit: positiveLimit(limit), epoch: 0, entries: [], redo: [] };
}

function asHistory(history) {
  if (history && typeof history === "object" && Array.isArray(history.entries)) {
    return {
      limit: positiveLimit(history.limit),
      epoch: Number.isFinite(history.epoch) ? history.epoch : 0,
      entries: history.entries,
      redo: Array.isArray(history.redo) ? history.redo : [],
    };
  }
  return null;
}

/** Hard boundary: a new epoch invalidates every in-flight old-epoch entry. */
export function resetHistory(history) {
  const h = asHistory(history) || createHistory();
  return { limit: h.limit, epoch: h.epoch + 1, entries: [], redo: [] };
}

/** Append one entry; stale-epoch entries and malformed histories are ignored. */
export function pushUndo(history, entry) {
  const h = asHistory(history);
  if (!h) {
    return history;
  }
  if (!entry || typeof entry !== "object" || entry.epoch !== h.epoch) {
    return history;
  }
  const entries = h.entries.concat(entry);
  const kept = entries.length > h.limit
    ? entries.slice(entries.length - h.limit)
    : entries;
  return { limit: h.limit, epoch: h.epoch, entries: kept, redo: [] };
}

/**
 * Append a draft field-edit entry, coalescing rapid adjacent edits to the
 * same scope/module/field within windowMs into one undo step. The earliest
 * before snapshot is retained while after tracks the latest value. A strict
 * top.after === entry.before adjacency, equal coalesce key/label, current
 * epoch and the time window are all required. If the burst reverts to its
 * starting snapshot the whole top step is dropped. Anything else falls back
 * to a normal push; a net-zero standalone entry is not added.
 */
export function pushUndoCoalesced(history, entry, options = {}) {
  const h = asHistory(history);
  if (!h) {
    return history;
  }
  if (!entry || typeof entry !== "object" || entry.epoch !== h.epoch) {
    return history;
  }
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0 ? options.windowMs : 0;
  const top = h.entries.length > 0 ? h.entries[h.entries.length - 1] : null;
  const sameKey = Boolean(
    top && entry.coalesce && top.coalesce && top.label === entry.label
      && stableStringify(top.coalesce) === stableStringify(entry.coalesce),
  );
  const adjacent = sameKey && sameSnapshot(top.after, entry.before);
  let inWindow = true;
  if (windowMs > 0) {
    const timed = Number.isFinite(entry.at) && Number.isFinite(top && top.at);
    if (timed) {
      inWindow = entry.at - top.at <= windowMs;
    }
  }
  if (sameKey && adjacent && inWindow) {
    if (sameSnapshot(top.before, entry.after)) {
      return {
        limit: h.limit,
        epoch: h.epoch,
        entries: h.entries.slice(0, -1),
        redo: [],
      };
    }
    const merged = h.entries.slice();
    merged[merged.length - 1] = { ...top, after: entry.after, at: entry.at };
    return { limit: h.limit, epoch: h.epoch, entries: merged, redo: [] };
  }
  if (sameSnapshot(entry.before, entry.after)) {
    return h;
  }
  return pushUndo(h, entry);
}

export function topUndo(history) {
  const h = asHistory(history);
  if (!h || h.entries.length === 0) {
    return null;
  }
  return h.entries[h.entries.length - 1];
}

/** Newest redo entry, or null when the redo stack is empty. */
export function topRedo(history) {
  const h = asHistory(history);
  if (!h || h.redo.length === 0) {
    return null;
  }
  return h.redo[h.redo.length - 1];
}

/** Remove the top entry after a successful undo; always returns a new object. */
export function popUndo(history) {
  const h = asHistory(history) || createHistory();
  return {
    limit: h.limit,
    epoch: h.epoch,
    entries: h.entries.slice(0, -1),
    redo: h.redo,
  };
}

/**
 * Append one redo entry after a successful undo. The redo stack shares the
 * bounded HISTORY_LIMIT capacity; stale-epoch entries are ignored.
 */
export function pushRedo(history, entry) {
  const h = asHistory(history);
  if (!h) {
    return history;
  }
  if (!entry || typeof entry !== "object" || entry.epoch !== h.epoch) {
    return history;
  }
  const redo = h.redo.concat(entry);
  const kept = redo.length > h.limit
    ? redo.slice(redo.length - h.limit)
    : redo;
  return { limit: h.limit, epoch: h.epoch, entries: h.entries, redo: kept };
}

/** Remove the top redo entry after a successful redo; always returns a new object. */
export function popRedo(history) {
  const h = asHistory(history) || createHistory();
  return {
    limit: h.limit,
    epoch: h.epoch,
    entries: h.entries,
    redo: h.redo.slice(0, -1),
  };
}

/**
 * After a successful redo, pop the top redo entry and push it back onto the
 * undo stack (bounded by the same limit). If an explicit entry is passed it
 * must be the current top; anything else is ignored without mutating state.
 */
export function moveRedoToUndo(history, entry) {
  const h = asHistory(history);
  if (!h || h.redo.length === 0) {
    return history;
  }
  const top = h.redo[h.redo.length - 1];
  if (entry !== undefined && entry !== top) {
    return history;
  }
  const moved = entry === undefined ? top : entry;
  if (!moved || typeof moved !== "object" || moved.epoch !== h.epoch) {
    return history;
  }
  const entries = h.entries.concat(moved);
  const kept = entries.length > h.limit
    ? entries.slice(entries.length - h.limit)
    : entries;
  return {
    limit: h.limit,
    epoch: h.epoch,
    entries: kept,
    redo: h.redo.slice(0, -1),
  };
}

/**
 * After a successful save, replace the top undo after-snapshot and the top
 * redo before-snapshot with the server-adopted canonical state so later
 * validation does not go stale. Adds no step and never clears either stack;
 * label, epoch, path and the other snapshots stay untouched. An AI insert
 * entry is left exactly as-is: its doc+bindings snapshots live only in the
 * native host and the page keeps just the opaque handle and both layouts.
 */
export function rebaseTopAfter(history, after) {
  const h = asHistory(history) || createHistory();
  const entries = h.entries.slice();
  if (entries.length > 0 && !isAiInsertEntry(entries[entries.length - 1])) {
    const index = entries.length - 1;
    entries[index] = { ...entries[index], after };
  }
  const redo = h.redo.slice();
  if (redo.length > 0 && !isAiInsertEntry(redo[redo.length - 1])) {
    const index = redo.length - 1;
    redo[index] = { ...redo[index], before: after };
  }
  return { limit: h.limit, epoch: h.epoch, entries, redo };
}

// --- snapshots --------------------------------------------------------------

function sortedDrafts(drafts) {
  const iterable = drafts instanceof Set
    ? [...drafts]
    : Array.isArray(drafts) ? drafts : [];
  return iterable.filter((key) => typeof key === "string").slice().sort();
}

function sortedPairs(map) {
  let pairs;
  if (map instanceof Map) {
    pairs = [...map.entries()];
  } else if (Array.isArray(map)) {
    pairs = map;
  } else {
    pairs = [];
  }
  return pairs
    .filter((pair) => Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === "string")
    .map(([key, value]) => [key, cloneJson(value)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Map of cloned key -> value pairs; a missing/odd layout half is empty. */
function layoutPairsToMap(pairs) {
  return new Map(
    (Array.isArray(pairs) ? pairs : [])
      .filter((pair) => Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === "string")
      .map(([key, value]) => [key, cloneJson(value)]),
  );
}

/**
 * Page-held layout half of an AI insert history entry: cloned, sorted
 * positions and edge styles as pair arrays. Document, bindings, drafts,
 * selection and view are deliberately never read.
 */
export function captureLayoutSnapshot(input) {
  const source = input && typeof input === "object" ? input : {};
  return {
    positions: sortedPairs(source.positions),
    edgeStyles: sortedPairs(source.edgeStyles),
  };
}

/** Inverse of captureLayoutSnapshot; always returns fresh Maps. */
export function restoreLayoutSnapshot(layout) {
  const source = layout && typeof layout === "object" ? layout : {};
  return {
    positions: layoutPairsToMap(source.positions),
    edgeStyles: layoutPairsToMap(source.edgeStyles),
  };
}

/**
 * Whether a history entry is an AI insert whose doc+bindings before/after
 * snapshots live only in the native host. The page holds only this opaque
 * handle plus the two layout halves, so snapshot validation and restore for
 * such entries go through the native history/restore route instead.
 */
export function isAiInsertEntry(entry) {
  return Boolean(entry && typeof entry === "object"
    && entry.kind === "ai-insert"
    && typeof entry.handle === "string"
    && entry.handle !== "");
}

/**
 * Deep-cloned, order-stable fingerprint of everything undo restores. Drafts,
 * positions, origin hints and edge styles become sorted arrays so Set/Map
 * insertion order cannot change the fingerprint. Selection, focus, viewport
 * and path are deliberately not read. Bindings become a compare-only key.
 */
export function captureSnapshot(input) {
  const source = input && typeof input === "object" ? input : {};
  return {
    doc: cloneJson(source.doc ?? null),
    drafts: sortedDrafts(source.drafts),
    positions: sortedPairs(source.positions),
    originHints: sortedPairs(source.originHints),
    edgeStyles: sortedPairs(source.edgeStyles),
    bindingsKey: stableStringify(source.bindings ?? []),
  };
}

/** Inverse of captureSnapshot for local restore; never returns bindings. */
export function restoreSnapshot(snapshot) {
  const s = snapshot && typeof snapshot === "object" ? snapshot : {};
  return {
    doc: cloneJson(s.doc ?? null),
    drafts: new Set(
      (Array.isArray(s.drafts) ? s.drafts : []).filter((key) => typeof key === "string"),
    ),
    positions: new Map(
      (Array.isArray(s.positions) ? s.positions : [])
        .filter((pair) => Array.isArray(pair) && pair.length >= 2)
        .map(([key, value]) => [key, cloneJson(value)]),
    ),
    originHints: new Map(
      (Array.isArray(s.originHints) ? s.originHints : [])
        .filter((pair) => Array.isArray(pair) && pair.length >= 2)
        .map(([key, value]) => [key, cloneJson(value)]),
    ),
    edgeStyles: new Map(
      (Array.isArray(s.edgeStyles) ? s.edgeStyles : [])
        .filter((pair) => Array.isArray(pair) && pair.length >= 2)
        .map(([key, value]) => [key, cloneJson(value)]),
    ),
  };
}

/** The document to PUT for a snapshot: its own draft modules stripped. */
export function serverDocOf(snapshot) {
  const s = snapshot && typeof snapshot === "object" ? snapshot : {};
  const doc = cloneJson(s.doc ?? null);
  return withoutModules(doc, draftKeysToRefs(s.drafts));
}

/** Order-independent equality of two captured snapshots. */
export function sameSnapshot(a, b) {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return stableStringify(a) === stableStringify(b);
}

/**
 * Whether undoing current back to before needs a whole-document PUT.
 * Pure layout/position and draft-only changes strip to the same server doc;
 * real document edits and draft promotion/removal do not.
 */
export function undoNeedsPut(before, current) {
  const targetServer = serverDocOf(before);
  const currentServer = serverDocOf(current);
  return stableStringify(targetServer) !== stableStringify(currentServer);
}

function draftRefsMatch(snapshot) {
  const drafts = Array.isArray(snapshot.drafts) ? snapshot.drafts : [];
  for (const key of drafts) {
    const ref = parseDraftKey(key);
    if (!ref) {
      return false;
    }
    const scope = walkScope(snapshot.doc, ref.path);
    if (!scope || !scope.modules
        || !Object.prototype.hasOwnProperty.call(scope.modules, ref.name)) {
      return false;
    }
  }
  return true;
}

/**
 * Validate an undo without mutating anything. On success returns the top
 * entry, its target (entry.before) and whether a PUT is required. On failure
 * returns a machine code plus a default message; the app may substitute a
 * more specific busy/locked message. Codes:
 * empty | invalid | epoch | blocked | stale | missing.
 */
export function validateUndo(history, current, options = {}) {
  const busy = options.busy === true;
  const locked = options.locked === true;
  const fail = (code, message) => ({ ok: false, code, message });

  const h = asHistory(history);
  if (!h) {
    return fail("invalid", "撤销历史不可用");
  }
  if (h.entries.length === 0) {
    return fail("empty", "没有可撤销的操作");
  }

  const entry = h.entries[h.entries.length - 1];
  if (!entry || typeof entry !== "object" || !entry.before || !entry.after) {
    return fail("invalid", "撤销记录已损坏");
  }
  if (entry.epoch !== h.epoch) {
    return fail("epoch", "历史已因外部操作重置，无法撤销旧操作");
  }
  if (busy || locked) {
    return fail(
      "blocked",
      locked ? "锁定视图只读，不能撤销" : "正在同步修改，暂时不能撤销",
    );
  }
  if (!sameSnapshot(current, entry.after)) {
    return fail("stale", "文档已变化，最近的操作无法撤销");
  }

  const target = entry.before;
  // AI steps may rename or delete the scope they were recorded in: undo goes
  // back to the original scope (beforePath), redo to the converged one.
  const targetPath = Array.isArray(entry.beforePath) ? entry.beforePath : entry.path;
  if (!walkScope(target.doc, targetPath)) {
    return fail("missing", "操作所在的作用域已不存在，无法撤销");
  }
  if (!draftRefsMatch(target)) {
    return fail("missing", "草稿节点与记录不一致，无法撤销到该状态");
  }

  const needsPut = undoNeedsPut(target, current);
  return { ok: true, entry, target, needsPut };
}

/**
 * Validate a redo without mutating anything. This is the exact mirror of
 * validateUndo: after the matching undo the live state is entry.before, and a
 * successful redo restores entry.after. The same codes apply:
 * empty | invalid | epoch | blocked | stale | missing.
 */
export function validateRedo(history, current, options = {}) {
  const busy = options.busy === true;
  const locked = options.locked === true;
  const fail = (code, message) => ({ ok: false, code, message });

  const h = asHistory(history);
  if (!h) {
    return fail("invalid", "重做历史不可用");
  }
  if (h.redo.length === 0) {
    return fail("empty", "没有可重做的操作");
  }

  const entry = h.redo[h.redo.length - 1];
  if (!entry || typeof entry !== "object" || !entry.before || !entry.after) {
    return fail("invalid", "重做记录已损坏");
  }
  if (entry.epoch !== h.epoch) {
    return fail("epoch", "历史已因外部操作重置，无法重做旧操作");
  }
  if (busy || locked) {
    return fail(
      "blocked",
      locked ? "锁定视图只读，不能重做" : "正在同步修改，暂时不能重做",
    );
  }
  if (!sameSnapshot(current, entry.before)) {
    return fail("stale", "文档已变化，最近的操作无法重做");
  }

  const target = entry.after;
  const targetPath = Array.isArray(entry.afterPath) ? entry.afterPath : entry.path;
  if (!walkScope(target.doc, targetPath)) {
    return fail("missing", "操作所在的作用域已不存在，无法重做");
  }
  if (!draftRefsMatch(target)) {
    return fail("missing", "草稿节点与记录不一致，无法重做到该状态");
  }

  const needsPut = undoNeedsPut(target, current);
  return { ok: true, entry, target, needsPut };
}
