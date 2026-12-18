import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  emptyDoc,
  getScope,
  addModule,
  addSubgraph,
  addVariable,
  removeModule,
} from "../../src/vari_ai/app/static/doc.mjs";
import { edgeKey, pruneEdgeStyles } from "../../src/vari_ai/app/static/edge-edit.mjs";
import {
  captureSnapshot,
  restoreSnapshot,
  sameSnapshot,
} from "../../src/vari_ai/app/static/history.mjs";
import { positionKey } from "../../src/vari_ai/app/static/positions.mjs";
import { pruneOriginHints } from "../../src/vari_ai/app/static/subgraph.mjs";
import {
  draftKeysInSubtree,
  prunePositionsForDelete,
  restoreLocalAfterFailedDelete,
  withoutDraftSubtree,
} from "../../src/vari_ai/app/static/delete-state.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_SOURCE = readFileSync(
  path.join(HERE, "../../src/vari_ai/app/static/app.mjs"),
  "utf8",
);

const dkey = (scopePath, name) => JSON.stringify([...scopePath, name]);
const clone = (value) => JSON.parse(JSON.stringify(value));
const sorted = (values) => [...values].sort();

function appFunctionBody(source, name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, "function " + name + " must exist in app.mjs");
  const end = /\r?\n\}\r?\n/.exec(source.slice(start));
  assert.ok(end, "function " + name + " must have a top-level closing brace");
  return source.slice(start, start + end.index + end[0].length);
}

test("successful subtree delete drops ghost drafts, deep positions and stale styles; undo restores them", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addVariable(doc, [], "w", { dtype: "float32" });
  addModule(doc, [], "keep", "Scale", ["x"], ["y"], { gain: 2 });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "inner", { dtype: "float32" });
  addModule(doc, ["block"], "innerKeep", "Add", ["inner"], ["z"], {});
  addModule(doc, ["block"], "innerDraft", "Add", ["x", "y"], ["w"], { metadata: { draft: "keep me" } });
  addSubgraph(doc, ["block"], "deep");
  addModule(doc, ["block", "deep"], "deepDraft", "Scale", ["x"], ["y"], {});
  addSubgraph(doc, [], "other");
  addModule(doc, ["other"], "otherDraft", "Add", ["x"], ["y"], {});
  addModule(doc, [], "rootDraft", "Add", ["x"], ["y"], {});

  const drafts = new Set([
    dkey(["block"], "innerDraft"),
    dkey(["block", "deep"], "deepDraft"),
    dkey(["other"], "otherDraft"),
    dkey([], "rootDraft"),
  ]);
  const positions = new Map([
    [positionKey([], "module", "block"), { x: 1, y: 1 }],
    [positionKey([], "subgraph", "block"), { x: 2, y: 2 }],
    [positionKey(["block"], "module", "innerKeep"), { x: 3, y: 3 }],
    [positionKey(["block"], "variable", "inner"), { x: 4, y: 4 }],
    [positionKey(["block"], "subgraph", "deep"), { x: 5, y: 5 }],
    [positionKey(["block", "deep"], "module", "deepDraft"), { x: 6, y: 6 }],
    [positionKey([], "variable", "block"), { x: 7, y: 7 }],
    [positionKey([], "subgraph", "other"), { x: 8, y: 8 }],
    [positionKey(["other"], "module", "otherDraft"), { x: 9, y: 9 }],
    [positionKey([], "module", "block2"), { x: 10, y: 10 }],
    [positionKey(["block2"], "module", "inside"), { x: 11, y: 11 }],
  ]);
  const blockStyle = edgeKey([], { module: "block", kind: "inputs", index: 0, variable: "x" });
  const innerStyle = edgeKey(["block"], { module: "innerKeep", kind: "inputs", index: 0, variable: "inner" });
  const deepStyle = edgeKey(["block", "deep"], { module: "deepDraft", kind: "inputs", index: 0, variable: "x" });
  const keepStyle = edgeKey([], { module: "keep", kind: "inputs", index: 0, variable: "x" });
  const otherStyle = edgeKey(["other"], { module: "otherDraft", kind: "inputs", index: 0, variable: "x" });
  const edgeStyles = new Map([
    [blockStyle, { mode: "elbow", points: [{ x: 1, y: 2 }] }],
    [innerStyle, { mode: "straight", points: [] }],
    [deepStyle, { mode: "curve", points: [] }],
    [keepStyle, { mode: "straight", points: [] }],
    [otherStyle, { mode: "elbow", points: [] }],
  ]);
  const originHints = new Map([
    [JSON.stringify(["block"]), { moduleId: "old-block", version: 1 }],
    [JSON.stringify(["block", "deep"]), { moduleId: "old-deep", version: 1 }],
    [JSON.stringify(["other"]), { moduleId: "other", version: 1 }],
  ]);
  const before = captureSnapshot({ doc, drafts, positions, originHints, edgeStyles });

  const removed = draftKeysInSubtree(drafts, ["block"]);
  assert.deepEqual(sorted(removed), sorted(new Set([
    dkey(["block"], "innerDraft"),
    dkey(["block", "deep"], "deepDraft"),
  ])));
  const draftsAfter = withoutDraftSubtree(drafts, ["block"]);
  assert.notEqual(draftsAfter, drafts);
  assert.equal(drafts.size, 4, "input draft set is untouched");
  assert.deepEqual(sorted(draftsAfter), sorted(new Set([
    dkey(["other"], "otherDraft"),
    dkey([], "rootDraft"),
  ])));
  assert.equal(draftsAfter.has(dkey(["block"], "innerDraft")), false,
    "a same-name rebuild inside the recreated subgraph must not become a draft");
  assert.equal(draftsAfter.has(dkey(["block", "deep"], "deepDraft")), false);

  const docAfter = clone(doc);
  removeModule(docAfter, [], "block");
  assert.equal(Object.hasOwn(getScope(docAfter, []).modules, "block"), false);
  const positionsAfter = prunePositionsForDelete(positions, [], "block", "subgraph");
  assert.equal(positionsAfter instanceof Map, true);
  assert.notEqual(positionsAfter, positions);
  assert.equal(positions.size, 11, "input position map is untouched");
  for (const removedKey of [
    positionKey([], "module", "block"),
    positionKey([], "subgraph", "block"),
    positionKey(["block"], "module", "innerKeep"),
    positionKey(["block"], "variable", "inner"),
    positionKey(["block"], "subgraph", "deep"),
    positionKey(["block", "deep"], "module", "deepDraft"),
  ]) {
    assert.equal(positionsAfter.has(removedKey), false, "deleted subtree position removed: " + removedKey);
  }
  for (const keptKey of [
    positionKey([], "variable", "block"),
    positionKey([], "subgraph", "other"),
    positionKey(["other"], "module", "otherDraft"),
    positionKey([], "module", "block2"),
    positionKey(["block2"], "module", "inside"),
  ]) {
    assert.equal(positionsAfter.has(keptKey), true, "unrelated position kept: " + keptKey);
  }

  const stylesAfter = pruneEdgeStyles(edgeStyles, docAfter);
  for (const removedStyle of [blockStyle, innerStyle, deepStyle]) {
    assert.equal(stylesAfter.has(removedStyle), false, "stale style removed: " + removedStyle);
  }
  for (const keptStyle of [keepStyle, otherStyle]) {
    assert.equal(stylesAfter.has(keptStyle), true, "unrelated style kept: " + keptStyle);
  }
  assert.equal(edgeStyles.size, 5, "input style map is untouched");
  const rebuilt = clone(docAfter);
  addSubgraph(rebuilt, [], "block");
  addVariable(rebuilt, ["block"], "inner", { dtype: "float32" });
  addModule(rebuilt, ["block"], "innerKeep", "Add", ["inner"], ["z"], {});
  addSubgraph(rebuilt, ["block"], "deep");
  addModule(rebuilt, ["block", "deep"], "deepDraft", "Scale", ["x"], ["y"], {});
  assert.equal(pruneEdgeStyles(stylesAfter, rebuilt).size, 2,
    "a same-name subgraph and nodes rebuilt with the same ports must not revive old styles");

  const hintsAfter = new Map(originHints);
  pruneOriginHints(hintsAfter, ["block"]);
  assert.equal(hintsAfter.has(JSON.stringify(["block"])), false);
  assert.equal(hintsAfter.has(JSON.stringify(["block", "deep"])), false);
  assert.equal(hintsAfter.has(JSON.stringify(["other"])), true);

  const after = captureSnapshot({
    doc: docAfter, drafts: draftsAfter, positions: positionsAfter, originHints: hintsAfter, edgeStyles: stylesAfter,
  });
  assert.equal(sameSnapshot(before, after), false);
  const restored = restoreSnapshot(before);
  assert.deepEqual(restored.doc, doc);
  assert.equal(restored.drafts.has(dkey(["block"], "innerDraft")), true);
  assert.equal(restored.drafts.has(dkey(["block", "deep"], "deepDraft")), true);
  assert.equal(restored.drafts.has(dkey(["other"], "otherDraft")), true);
  assert.equal(restored.drafts.has(dkey([], "rootDraft")), true);
  assert.deepEqual(restored.positions, positions);
  assert.deepEqual(restored.originHints, originHints);
  assert.deepEqual(restored.edgeStyles, edgeStyles);
});

test("rejected subtree delete restores the deleted subtree draft content, not just its badge", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "build_history", "Add", ["x"], ["y"], { meta: { formal: true } });
  addModule(doc, ["block"], "Pending", "Scale", ["x"], ["z"], {
    gain: 3,
    metadata: { keep: ["draft-content", { deep: 1 }] },
    note: "pending",
  });
  addSubgraph(doc, ["block"], "deep");
  addModule(doc, ["block", "deep"], "deepPending", "Add", ["x"], ["y"], {});
  addModule(doc, [], "rootDraft", "Add", ["x"], ["y"], {});
  addModule(doc, [], "rootKeep", "Scale", ["x"], ["z"], { gain: 1 });
  const pendingBefore = clone(getScope(doc, ["block"]).modules.Pending);
  const buildBefore = clone(getScope(doc, ["block"]).modules.build_history);
  const deepBefore = clone(getScope(doc, ["block", "deep"]).modules.deepPending);
  const drafts = new Set([
    dkey(["block"], "Pending"),
    dkey(["block", "deep"], "deepPending"),
    dkey([], "rootDraft"),
  ]);
  const before = { doc: clone(doc), drafts: new Set(drafts) };
  const removed = draftKeysInSubtree(drafts, ["block"]);

  const local = clone(doc);
  removeModule(local, [], "block");
  const currentDrafts = withoutDraftSubtree(drafts, ["block"]);
  addModule(local, [], "lateDraft", "Add", ["x"], ["y"], {});
  currentDrafts.add(dkey([], "lateDraft"));
  removeModule(local, [], "rootDraft");
  currentDrafts.delete(dkey([], "rootDraft"));
  const localBefore = clone(local);
  const currentBefore = new Set(currentDrafts);

  const restored = restoreLocalAfterFailedDelete(before, local, currentDrafts, removed);

  assert.equal(Object.hasOwn(getScope(restored.doc, []).modules, "block"), true);
  assert.deepEqual(getScope(restored.doc, ["block"]).modules.Pending, pendingBefore);
  assert.deepEqual(getScope(restored.doc, ["block"]).modules.build_history, buildBefore);
  assert.deepEqual(getScope(restored.doc, ["block", "deep"]).modules.deepPending, deepBefore);
  assert.equal(Object.hasOwn(getScope(restored.doc, []).modules, "rootKeep"), true);
  assert.equal(Object.hasOwn(getScope(restored.doc, []).modules, "lateDraft"), true);
  assert.equal(Object.hasOwn(getScope(restored.doc, []).modules, "rootDraft"), false);
  assert.equal(restored.drafts.has(dkey(["block"], "Pending")), true);
  assert.equal(restored.drafts.has(dkey(["block", "deep"], "deepPending")), true);
  assert.equal(restored.drafts.has(dkey([], "lateDraft")), true);
  assert.equal(restored.drafts.has(dkey([], "rootDraft")), false,
    "a draft removed after the snapshot stays removed");
  assert.deepEqual(local, localBefore, "input local doc untouched");
  assert.deepEqual(sorted(currentDrafts), sorted(currentBefore), "input drafts untouched");
  assert.deepEqual(before.doc, doc, "input snapshot doc untouched");
  assert.deepEqual(sorted(before.drafts), sorted(drafts));
});

test("position pruning handles the shortest depth-1 keys and keeps same-named variables and siblings", () => {
  const positions = new Map([
    [positionKey([], "module", "block"), { x: 1, y: 1 }],
    [positionKey([], "subgraph", "block"), { x: 2, y: 2 }],
    [positionKey(["block"], "module", "child"), { x: 3, y: 3 }],
    [positionKey(["block"], "variable", "inner"), { x: 4, y: 4 }],
    [positionKey(["block"], "subgraph", "deep"), { x: 5, y: 5 }],
    [positionKey(["block", "deep"], "module", "grand"), { x: 6, y: 6 }],
    [positionKey(["block"], "module", "block"), { x: 7, y: 7 }],
    [positionKey([], "variable", "block"), { x: 8, y: 8 }],
    [positionKey([], "module", "block2"), { x: 9, y: 9 }],
    [positionKey(["block2"], "module", "child"), { x: 10, y: 10 }],
    ["not-json", { x: 11, y: 11 }],
  ]);
  const after = prunePositionsForDelete(positions, [], "block", "subgraph");
  assert.equal(after instanceof Map, true);
  assert.notEqual(after, positions);
  assert.equal(positions.size, 11);
  assert.deepEqual(sorted(after.keys()), sorted([
    positionKey([], "variable", "block"),
    positionKey([], "module", "block2"),
    positionKey(["block2"], "module", "child"),
    "not-json",
  ]));

  const nested = new Map([
    [positionKey(["outer"], "subgraph", "block"), { x: 1, y: 1 }],
    [positionKey(["outer", "block"], "subgraph", "deep"), { x: 2, y: 2 }],
    [positionKey(["outer", "block"], "module", "child"), { x: 3, y: 3 }],
    [positionKey(["outer", "block"], "variable", "inner"), { x: 4, y: 4 }],
    [positionKey(["outer"], "subgraph", "block2"), { x: 5, y: 5 }],
    [positionKey(["outer", "block2"], "module", "child"), { x: 6, y: 6 }],
  ]);
  const nestedAfter = prunePositionsForDelete(nested, ["outer"], "block", "subgraph");
  assert.deepEqual(sorted(nestedAfter.keys()), sorted([
    positionKey(["outer"], "subgraph", "block2"),
    positionKey(["outer", "block2"], "module", "child"),
  ]));

  const byVariable = new Map([
    [positionKey(["block"], "variable", "inner"), { x: 1, y: 1 }],
    [positionKey(["block"], "module", "inner"), { x: 2, y: 2 }],
    [positionKey(["block", "deep"], "variable", "inner"), { x: 3, y: 3 }],
  ]);
  const variableAfter = prunePositionsForDelete(byVariable, ["block"], "inner", "variable");
  assert.deepEqual(sorted(variableAfter.keys()), sorted([
    positionKey(["block"], "module", "inner"),
    positionKey(["block", "deep"], "variable", "inner"),
  ]));
});

test("deleteSelectedModule wires edge-style pruning on both local draft delete and accepted delete", () => {
  const body = appFunctionBody(APP_SOURCE, "deleteSelectedModule");
  const pruneCalls = body.match(
    /state\.edgeStyles = pruneEdgeStyles\(state\.edgeStyles, state\.doc\)/g,
  ) || [];
  assert.ok(pruneCalls.length >= 2,
    "both the local draft-delete path and the accepted-delete path prune stale edge styles");
});

test("deleteSelectedModule wires subtree draft cleanup and rollback helpers", () => {
  const body = appFunctionBody(APP_SOURCE, "deleteSelectedModule");
  assert.match(body, /draftKeysInSubtree\(state\.drafts, deletedPath\)/);
  assert.match(body, /withoutDraftSubtree\(state\.drafts, deletedPath\)/);
  const rollback = appFunctionBody(APP_SOURCE, "restoreAfterFailedDelete");
  assert.match(rollback, /restoreLocalAfterFailedDelete\(/);
  assert.match(rollback, /state\.drafts = restored\.drafts/);
});
