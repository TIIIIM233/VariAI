/**
 * Pure page-state helpers for deleting a node or a whole subgraph.
 *
 * Draft modules are tracked in a Set of JSON keys `[...scopePath, name]`,
 * manual positions in a Map keyed by `positionKey`, and edge styles in the
 * separate edge-style Map. These helpers never touch the DOM or mutate their
 * inputs, so they run under `node --test`.
 */

import { withModules, withoutModules } from "./doc.mjs";
import { positionKey } from "./positions.mjs";

function asDraftSet(drafts) {
  if (drafts instanceof Set) {
    return new Set([...drafts].filter((key) => typeof key === "string"));
  }
  if (Array.isArray(drafts)) {
    return new Set(drafts.filter((key) => typeof key === "string"));
  }
  return new Set();
}

function keyAtOrBelowRoot(key, rootPath) {
  if (typeof key !== "string") {
    return false;
  }
  let segments;
  try {
    segments = JSON.parse(key);
  } catch {
    return false;
  }
  if (!Array.isArray(segments) || segments.length < rootPath.length) {
    return false;
  }
  return rootPath.every((segment, index) => segments[index] === segment);
}

/**
 * Draft module keys owned by a deleted node: the node itself when it is a
 * draft plus every draft nested below it. Returns a fresh Set.
 */
export function draftKeysInSubtree(drafts, rootPath) {
  const root = Array.isArray(rootPath) ? rootPath : [];
  if (root.length === 0) {
    return new Set();
  }
  const found = new Set();
  for (const key of asDraftSet(drafts)) {
    if (keyAtOrBelowRoot(key, root)) {
      found.add(key);
    }
  }
  return found;
}

/** Copy of the draft set without any key at or below `rootPath`. */
export function withoutDraftSubtree(drafts, rootPath) {
  const next = asDraftSet(drafts);
  for (const key of draftKeysInSubtree(next, rootPath)) {
    next.delete(key);
  }
  return next;
}

/**
 * Drop the manual positions owned by a deleted item: a variable's own key, or
 * a module/subgraph's box and every nested scope below it. A same-named
 * variable at the same scope is a separate item and keeps its entry. The
 * shortest nested entry is `[...root, kind, name]`, so the required length is
 * root.length + 2 (root deletions at depth one have only three segments).
 */
export function prunePositionsForDelete(positions, path, name, kind) {
  const next = new Map(positions instanceof Map ? positions : []);
  if (next.size === 0) {
    return next;
  }
  const scopePath = Array.isArray(path) ? path : [];
  if (kind === "variable") {
    next.delete(positionKey(scopePath, "variable", name));
    return next;
  }
  next.delete(positionKey(scopePath, "module", name));
  next.delete(positionKey(scopePath, "subgraph", name));
  const root = [...scopePath, name];
  for (const key of [...next.keys()]) {
    if (typeof key !== "string") {
      continue;
    }
    let segments;
    try {
      segments = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(segments) || segments.length < root.length + 2) {
      continue;
    }
    const scopePart = segments.slice(0, -2);
    if (scopePart.length >= root.length
      && root.every((segment, index) => scopePart[index] === segment)) {
      next.delete(key);
    }
  }
  return next;
}

function draftRefsFrom(keys) {
  const refs = [];
  for (const key of keys) {
    if (typeof key !== "string") {
      continue;
    }
    let segments;
    try {
      segments = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(segments) || segments.length === 0
      || !segments.every((segment) => typeof segment === "string")) {
      continue;
    }
    refs.push({ path: segments.slice(0, -1), name: segments[segments.length - 1] });
  }
  return refs;
}

/**
 * Restore local page state after a rejected subtree delete. The snapshot's
 * non-draft content (including the deleted subgraph and its formal nodes) is
 * the base. The subtree drafts removed optimistically by the delete are
 * copied back from the snapshot because they no longer exist in `local`.
 * Current local drafts still win, including drafts created after the
 * snapshot and excluding drafts removed after it. Inputs are never mutated.
 *
 * Returns `{doc, drafts}` ready for state.doc / state.drafts.
 */
export function restoreLocalAfterFailedDelete(snapshot, local, currentDrafts, removedDraftKeys = []) {
  const snapshotDrafts = asDraftSet(snapshot && snapshot.drafts);
  const current = asDraftSet(currentDrafts);
  const removed = removedDraftKeys instanceof Set || Array.isArray(removedDraftKeys)
    ? [...removedDraftKeys]
    : [];
  const restoredKeys = new Set(
    removed.filter((key) => typeof key === "string" && snapshotDrafts.has(key)),
  );
  const drafts = new Set(current);
  for (const key of restoredKeys) {
    drafts.add(key);
  }
  const base = withoutModules(snapshot.doc, draftRefsFrom(snapshotDrafts));
  const withRestored = withModules(base, snapshot.doc, draftRefsFrom(restoredKeys));
  return {
    doc: withModules(withRestored, local, draftRefsFrom(drafts)),
    drafts,
  };
}
