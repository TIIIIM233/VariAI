import test from "node:test";
import assert from "node:assert/strict";

import { getScope } from "../../src/vari_ai/app/static/doc.mjs";
import { edgeKey } from "../../src/vari_ai/app/static/edge-edit.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import { applyPositions, positionKey } from "../../src/vari_ai/app/static/positions.mjs";
import { releasePlacement } from "../../src/vari_ai/app/static/subgraph-placement.mjs";

const EPS = 1e-6;

function frozen(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && Object.hasOwn(descriptor, "value")) {
        frozen(descriptor.value);
      }
    }
  }
  return value;
}

function leaf(op, inputs, outputs = []) {
  return { op, inputs: [...inputs], outputs: [...outputs] };
}

function scope(variables, modules) {
  return { variables, modules };
}

function isSubgraph(node) {
  return Boolean(node) && typeof node === "object" && !Array.isArray(node)
    && !Object.hasOwn(node, "op") && Boolean(node.variables) && Boolean(node.modules);
}

function baseDoc() {
  return {
    version: 2,
    variables: {},
    modules: {
      feed: leaf("Source", [], ["x"]),
      block: scope({ d: { dtype: "float", shape: [2] }, p: { dtype: "float", shape: [3] } }, {
        sum: leaf("Add", ["x", "d"], ["p"]),
        copy: leaf("Identity", ["p"], ["d"]),
        nested: scope({ q: { dtype: "float", shape: [3] } }, {
          deep: leaf("Mul", ["p"], ["q"]),
          emit: leaf("Identity", ["q"], ["y"]),
        }),
      }),
      use: leaf("Add", ["y", "x"], []),
    },
  };
}

function rewriteRefs(target, oldName, newName) {
  for (const name of Object.keys(target.modules)) {
    const node = target.modules[name];
    if (isSubgraph(node)) {
      if (Object.hasOwn(node.variables, oldName)) continue;
      rewriteRefs(node, oldName, newName);
      continue;
    }
    for (const kind of ["inputs", "outputs"]) {
      if (Array.isArray(node[kind])) {
        node[kind] = node[kind].map((variable) => (variable === oldName ? newName : variable));
      }
    }
  }
}

/** Build a release plan independently of the release module under test. */
function makePlan(doc, parentPath, name, options = {}) {
  const next = structuredClone(doc);
  const parent = getScope(next, parentPath);
  const released = parent.modules[name];
  const moduleOld = Object.keys(released.modules);
  const variableOld = Object.keys(released.variables);
  const moduleNames = options.moduleNames
    ?? new Map(moduleOld.map((oldName) => [oldName, oldName]));
  const variableNames = options.variableNames
    ?? new Map(variableOld.map((oldName) => [oldName, oldName]));
  for (const [oldName, newName] of variableNames) {
    if (oldName !== newName) rewriteRefs(released, oldName, newName);
  }
  const modules = {};
  for (const key of Object.keys(parent.modules)) {
    if (key === name) {
      for (const oldName of moduleOld) {
        modules[moduleNames.get(oldName)] = released.modules[oldName];
      }
    } else {
      modules[key] = parent.modules[key];
    }
  }
  parent.modules = modules;
  for (const oldName of variableOld) {
    parent.variables[variableNames.get(oldName)] = released.variables[oldName];
  }
  const items = [
    ...moduleOld.map((oldName) => ({
      kind: isSubgraph(released.modules[oldName]) ? "subgraph" : "module",
      path: [...parentPath],
      name: moduleNames.get(oldName),
    })),
    ...variableOld.map((oldName) => ({
      kind: "variable",
      path: [...parentPath],
      name: variableNames.get(oldName),
    })),
  ];
  return { doc: next, moduleNames, variableNames, items, renames: [] };
}

function layoutWith(doc, path, positions) {
  return applyPositions(layoutScope(doc, path, {}, {}), positions, path);
}

function boxOf(entry) {
  return { x: entry.x, y: entry.y, w: entry.w, h: entry.h, right: entry.x + entry.w, bottom: entry.y + entry.h };
}

function overlap(left, right) {
  return left.x < right.right - EPS && left.right > right.x + EPS
    && left.y < right.bottom - EPS && left.bottom > right.y + EPS;
}

function boxesOf(layout) {
  return [...(layout.modules || []), ...(layout.variables || [])].map(boxOf);
}

function close(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) <= EPS, `${message}: ${actual} != ${expected}`);
}

function directLayoutEntries(layout, moduleOld, moduleNames, variableOld, variableNames) {
  const moved = [];
  for (const oldName of moduleOld) {
    const oldEntry = layout.modules.find((entry) => entry.name === oldName);
    moved.push({ oldName, newName: moduleNames.get(oldName), oldEntry, kind: oldEntry.kind });
  }
  for (const oldName of variableOld) {
    const oldEntry = layout.variables.find((entry) => entry.name === oldName);
    moved.push({ oldName, newName: variableNames.get(oldName), oldEntry, kind: "variable" });
  }
  return moved;
}

function assertRigidPositions(result, parentPath, moved) {
  const base = moved[0];
  const baseKey = positionKey(parentPath, base.kind, base.newName);
  assert.ok(result.positions.has(baseKey), `missing new position ${baseKey}`);
  const basePoint = result.positions.get(baseKey);
  const baseDx = basePoint.x - base.oldEntry.x;
  const baseDy = basePoint.y - base.oldEntry.y;
  for (const item of moved) {
    const point = result.positions.get(positionKey(parentPath, item.kind, item.newName));
    assert.ok(point && Number.isFinite(point.x) && Number.isFinite(point.y), `missing position for ${item.newName}`);
    close(point.x - item.oldEntry.x, baseDx, `relative x of ${item.newName}`);
    close(point.y - item.oldEntry.y, baseDy, `relative y of ${item.newName}`);
  }
  return { dx: baseDx, dy: baseDy };
}

test("released content is grouped at the old shell centre and keeps relative distances", () => {
  const doc = baseDoc();
  const autoParent = layoutScope(doc, [], {}, {});
  const shell = autoParent.modules.find((entry) => entry.kind === "subgraph" && entry.name === "block");
  const positions = new Map([
    [positionKey([], "module", "feed"), { x: -3000, y: -3000 }],
    [positionKey([], "module", "use"), { x: 3000, y: 3000 }],
    [positionKey([], "variable", "x"), { x: -2500, y: -2500 }],
    [positionKey([], "variable", "y"), { x: 2500, y: 2500 }],
  ]);
  const before = JSON.stringify([...positions]);
  const plan = makePlan(doc, [], "block");
  frozen(doc);
  frozen(plan);
  const result = releasePlacement(plan, {
    doc, path: [], name: "block", positions, edgeStyles: new Map(), bindings: [], scopeShapes: {},
  });
  assert.ok(result.positions instanceof Map);
  assert.ok(result.edgeStyles instanceof Map);
  assert.notEqual(result.positions, positions);
  assert.equal(JSON.stringify([...positions]), before, "input positions must stay unchanged");
  const childLayout = layoutWith(doc, ["block"], positions);
  const moved = directLayoutEntries(
    childLayout,
    ["sum", "copy", "nested"], new Map([["sum", "sum"], ["copy", "copy"], ["nested", "nested"]]),
    ["d", "p"], new Map([["d", "d"], ["p", "p"]]),
  );
  const { dx, dy } = assertRigidPositions(result, [], moved);
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const item of moved) {
    const point = result.positions.get(positionKey([], item.kind, item.newName));
    left = Math.min(left, point.x);
    top = Math.min(top, point.y);
    right = Math.max(right, point.x + item.oldEntry.w);
    bottom = Math.max(bottom, point.y + item.oldEntry.h);
  }
  close((left + right) / 2, shell.x + shell.w / 2, "group centre x");
  close((top + bottom) / 2, shell.y + shell.h / 2, "group centre y");
  assert.ok(Math.abs(dx) > EPS || Math.abs(dy) > EPS);
  assert.equal(result.positions.has(positionKey([], "subgraph", "block")), false);
  for (const [key, value] of positions) {
    assert.deepEqual(result.positions.get(key), value, `untouched parent position ${key}`);
  }
});

test("a neighbour in the shell's place is avoided by moving only the released group", () => {
  const doc = baseDoc();
  const autoParent = layoutScope(doc, [], {}, {});
  const shell = autoParent.modules.find((entry) => entry.kind === "subgraph" && entry.name === "block");
  const useAt = {
    x: shell.x + shell.w / 2 - 80,
    y: shell.y + shell.h / 2 - 32,
  };
  const positions = frozen(new Map([
    [positionKey([], "module", "use"), { ...useAt }],
    [positionKey([], "module", "feed"), { x: -500, y: -500 }],
    [positionKey([], "variable", "x"), { x: -650, y: -420 }],
    [positionKey([], "variable", "y"), { x: 900, y: 700 }],
  ]));
  const before = JSON.stringify([...positions]);
  const plan = makePlan(doc, [], "block");
  const result = releasePlacement(plan, {
    doc, path: [], name: "block", positions, edgeStyles: new Map(), bindings: [], scopeShapes: {},
  });
  assert.equal(JSON.stringify([...positions]), before, "frozen input positions must stay unchanged");
  assert.deepEqual(result.positions.get(positionKey([], "module", "use")), useAt);
  const childLayout = layoutWith(doc, ["block"], positions);
  const moved = directLayoutEntries(
    childLayout,
    ["sum", "copy", "nested"], new Map([["sum", "sum"], ["copy", "copy"], ["nested", "nested"]]),
    ["d", "p"], new Map([["d", "d"], ["p", "p"]]),
  );
  assertRigidPositions(result, [], moved);
  const finalLayout = applyPositions(layoutScope(plan.doc, [], {}, {}), result.positions, []);
  const movedNames = new Set(["sum", "copy", "nested", "d", "p"]);
  const movedBoxes = [
    ...finalLayout.modules.filter((entry) => movedNames.has(entry.name)),
    ...finalLayout.variables.filter((entry) => movedNames.has(entry.name)),
  ].map(boxOf);
  const foreignBoxes = [
    ...finalLayout.modules.filter((entry) => !movedNames.has(entry.name)),
    ...finalLayout.variables.filter((entry) => !movedNames.has(entry.name)),
  ].map(boxOf);
  for (const foreign of foreignBoxes) {
    assert.equal(movedBoxes.some((box) => overlap(box, foreign)), false, "released content overlaps an untouched parent box");
  }
  const movedCenterX = (Math.min(...movedBoxes.map((box) => box.x)) + Math.max(...movedBoxes.map((box) => box.right))) / 2;
  const movedCenterY = (Math.min(...movedBoxes.map((box) => box.y)) + Math.max(...movedBoxes.map((box) => box.bottom))) / 2;
  assert.ok(Math.abs(movedCenterX - (shell.x + shell.w / 2)) > EPS
    || Math.abs(movedCenterY - (shell.y + shell.h / 2)) > EPS,
  "the group should have shifted away from the occupied centre");
});

test("renamed module and variable keys never overwrite same-named parent coordinates", () => {
  const doc = {
    version: 2,
    variables: { v: { dtype: "float", shape: [2] } },
    modules: {
      same: leaf("Add", ["v"], ["w"]),
      shell: scope({ v: { dtype: "float", shape: [2] }, z: { dtype: "float", shape: [2] } }, {
        same: leaf("Add", ["v"], ["z"]),
        emit: leaf("Identity", ["z"], ["w"]),
      }),
      tail: leaf("Identity", ["w"], []),
    },
  };
  const positions = frozen(new Map([
    [positionKey([], "subgraph", "shell"), { x: -900, y: -900 }],
    [positionKey([], "module", "same"), { x: -3000, y: -2500 }],
    [positionKey([], "variable", "v"), { x: -3200, y: -2600 }],
    [positionKey(["shell"], "module", "same"), { x: -400, y: -250 }],
    [positionKey(["shell"], "module", "emit"), { x: -100, y: -300 }],
    [positionKey(["shell"], "variable", "v"), { x: -550, y: -200 }],
    [positionKey(["shell"], "variable", "z"), { x: 40, y: -350 }],
  ]));
  const before = JSON.stringify([...positions]);
  const plan = makePlan(doc, [], "shell", {
    moduleNames: new Map([["same", "same_2"], ["emit", "emit"]]),
    variableNames: new Map([["v", "v_2"], ["z", "z"]]),
  });
  const result = releasePlacement(plan, {
    doc, path: [], name: "shell", positions, edgeStyles: new Map(), bindings: [], scopeShapes: {},
  });
  assert.equal(JSON.stringify([...positions]), before);
  assert.deepEqual(result.positions.get(positionKey([], "module", "same")), { x: -3000, y: -2500 });
  assert.deepEqual(result.positions.get(positionKey([], "variable", "v")), { x: -3200, y: -2600 });
  assert.equal(result.positions.has(positionKey([], "subgraph", "shell")), false);
  for (const key of result.positions.keys()) {
    assert.equal(key.startsWith(JSON.stringify(["shell"])),
      false, `old child-scope position leaked: ${key}`);
  }
  const childLayout = layoutWith(doc, ["shell"], positions);
  const moved = directLayoutEntries(
    childLayout,
    ["same", "emit"], plan.moduleNames,
    ["v", "z"], plan.variableNames,
  );
  const { dx, dy } = assertRigidPositions(result, [], moved);
  const samePoint = result.positions.get(positionKey([], "module", "same_2"));
  assert.ok(samePoint.x < 0 && samePoint.y < 0, "negative coordinates remain supported");
  assert.ok(dx < 0 && dy < 0);
  assert.equal(result.positions.has(positionKey([], "module", "same_2")), true);
  assert.equal(result.positions.has(positionKey([], "variable", "v_2")), true);
});

test("untouched parent nodes keep their pre-release effective positions instead of reflowing under the released group", () => {
  const doc = {
    version: 2,
    variables: {
      x: { dtype: "float32", shape: ["B", "N"] },
      b: { dtype: "float32", shape: ["B", "N"] },
      gain: { dtype: "float32", shape: [] },
      scaled: { dtype: "float32" },
      y: { dtype: "float32" },
      sout: { dtype: "float32" },
    },
    modules: {
      scale: leaf("mul", ["x", "gain"], ["scaled"]),
      join: leaf("concat", ["x", "b", "scaled"], ["y"]),
      Block: scope({ v0: { dtype: "float32" } }, {
        mul0: leaf("mul", ["x", "scaled"], ["v0"]),
        finish: leaf("mul", ["v0", "b"], ["sout"]),
      }),
    },
  };
  const positions = new Map([[positionKey([], "subgraph", "Block"), { x: 335, y: 95 }]]);
  const plan = makePlan(doc, [], "Block");
  const oldLayout = applyPositions(layoutScope(doc, [], {}, {}), positions, []);
  const result = releasePlacement(plan, {
    doc, path: [], name: "Block", positions, edgeStyles: new Map(), bindings: [], scopeShapes: {},
  });
  const finalLayout = applyPositions(layoutScope(plan.doc, [], {}, {}), result.positions, []);
  const boxes = [...finalLayout.modules, ...finalLayout.variables];
  for (let index = 0; index < boxes.length; index += 1) {
    for (const other of boxes.slice(index + 1)) {
      assert.equal(overlap(boxOf(boxes[index]), boxOf(other)), false,
        `final layout overlap: ${boxes[index].name} / ${other.name}`);
    }
  }
  // Automatic parent items do not exist as custom positions before release;
  // they are pinned at their effective old coordinates so the release cannot
  // trigger a reflow that moves a neighbour underneath the released group.
  const itemKey = (entry) => `${entry.kind === "module" || entry.kind === "subgraph" ? entry.kind : "variable"}:${entry.name}`;
  const finalByKey = new Map(boxes.map((entry) => [itemKey(entry), entry]));
  for (const entry of [...oldLayout.modules, ...oldLayout.variables]) {
    if (entry.kind === "subgraph" && entry.name === "Block") continue;
    const kept = finalByKey.get(itemKey(entry));
    assert.ok(kept, `untouched parent item disappeared: ${entry.name}`);
    close(kept.x, entry.x, `pinned x of ${entry.name}`);
    close(kept.y, entry.y, `pinned y of ${entry.name}`);
  }
});

test("nested paths, persisted edge styles and translated waypoints follow the released layer", () => {
  const doc = baseDoc();
  const positions = frozen(new Map([
    [positionKey(["block"], "module", "sum"), { x: -300, y: -200 }],
    [positionKey(["block"], "module", "copy"), { x: -50, y: -210 }],
    [positionKey(["block"], "module", "nested"), { x: 100, y: -150 }],
    [positionKey(["block"], "variable", "d"), { x: -250, y: -320 }],
    [positionKey(["block"], "variable", "p"), { x: 30, y: -320 }],
    [positionKey(["block", "nested"], "module", "deep"), { x: -700, y: -600 }],
    [positionKey(["block", "nested"], "variable", "q"), { x: -100, y: -620 }],
    [positionKey(["block", "nested"], "variable", "p"), { x: -800, y: -650 }],
  ]));
  const before = JSON.stringify([...positions]);
  const moduleNames = new Map([["sum", "sum_2"], ["copy", "copy"], ["nested", "nested_2"]]);
  const variableNames = new Map([["d", "d"], ["p", "p_2"]]);
  const plan = makePlan(doc, [], "block", { moduleNames, variableNames });
  const parentStyle = { mode: "elbow", points: [{ x: 10, y: 20 }, { x: 30, y: 40 }] };
  const feedStyle = { mode: "curve" };
  const shellInput = { mode: "straight", points: [{ x: 7, y: 8 }] };
  const shellOutput = { mode: "elbow", points: [{ x: 9, y: 10 }] };
  const childSumStyle = { mode: "elbow", points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] };
  const childNestedStyle = { mode: "curve", points: [{ x: -5, y: 6 }] };
  const childNestedInput = { mode: "elbow", points: [{ x: 11, y: 12 }] };
  const deepStyle = { mode: "curve", points: [{ x: 101, y: 102 }] };
  const nestedEmitStyle = { mode: "straight", points: [{ x: 201, y: 202 }] };
  const staleParentStyle = { mode: "curve", points: [{ x: 901, y: 902 }] };
  const edgeStyles = frozen(new Map([
    [edgeKey([], { module: "use", kind: "inputs", index: 0, variable: "y" }), parentStyle],
    [edgeKey([], { module: "feed", kind: "outputs", index: 0, variable: "x" }), feedStyle],
    [edgeKey([], { module: "block", kind: "inputs", index: 0, variable: "x" }), shellInput],
    [edgeKey([], { module: "block", kind: "outputs", index: 0, variable: "y" }), shellOutput],
    [edgeKey(["block"], { module: "sum", kind: "inputs", index: 0, variable: "x" }), childSumStyle],
    [edgeKey(["block"], { module: "nested", kind: "outputs", index: 0, variable: "y" }), childNestedStyle],
    [edgeKey(["block"], { module: "nested", kind: "inputs", index: 0, variable: "p" }), childNestedInput],
    [edgeKey(["block", "nested"], { module: "deep", kind: "inputs", index: 0, variable: "p" }), deepStyle],
    [edgeKey(["block", "nested"], { module: "emit", kind: "outputs", index: 0, variable: "y" }), nestedEmitStyle],
    // Invalid before release, but its spelling would be valid in the parent
    // after moving `copy` there: rejected styles must not come back to life.
    [edgeKey([], { module: "copy", kind: "inputs", index: 0, variable: "p_2" }), staleParentStyle],
  ]));
  const edgeBefore = JSON.stringify([...edgeStyles]);
  const result = releasePlacement(plan, {
    doc, path: [], name: "block", positions, edgeStyles, bindings: [], scopeShapes: {},
  });
  assert.equal(JSON.stringify([...positions]), before);
  assert.equal(JSON.stringify([...edgeStyles]), edgeBefore);
  const childLayout = layoutWith(doc, ["block"], positions);
  const moved = directLayoutEntries(childLayout, ["sum", "copy", "nested"], moduleNames, ["d", "p"], variableNames);
  const { dx, dy } = assertRigidPositions(result, [], moved);
  assert.ok(Math.abs(dx) > EPS || Math.abs(dy) > EPS);
  const styles = result.edgeStyles;
  assert.deepEqual(styles.get(edgeKey([], { module: "use", kind: "inputs", index: 0, variable: "y" })), parentStyle);
  assert.deepEqual(styles.get(edgeKey([], { module: "feed", kind: "outputs", index: 0, variable: "x" })), feedStyle);
  for (const stale of [
    edgeKey([], { module: "block", kind: "inputs", index: 0, variable: "x" }),
    edgeKey([], { module: "block", kind: "outputs", index: 0, variable: "y" }),
  ]) {
    assert.equal(styles.has(stale), false, `stale shell style leaked: ${stale}`);
  }
  const sumKey = edgeKey([], { module: "sum_2", kind: "inputs", index: 0, variable: "x" });
  assert.ok(styles.has(sumKey), "migrated child style missing");
  const sumStyle = styles.get(sumKey);
  assert.equal(sumStyle.mode, "elbow");
  close(sumStyle.points[0].x, 1 + dx, "translated waypoint x");
  close(sumStyle.points[0].y, 2 + dy, "translated waypoint y");
  close(sumStyle.points[1].x, 3 + dx, "translated second waypoint x");
  const nestedOut = styles.get(edgeKey([], { module: "nested_2", kind: "outputs", index: 0, variable: "y" }));
  assert.ok(nestedOut, "migrated nested boundary style missing");
  close(nestedOut.points[0].x, -5 + dx, "translated nested waypoint");
  const nestedIn = styles.get(edgeKey([], { module: "nested_2", kind: "inputs", index: 0, variable: "p_2" }));
  assert.ok(nestedIn, "renamed nested boundary variable key missing");
  close(nestedIn.points[0].x, 11 + dx, "translated nested input waypoint");
  const deepKey = edgeKey(["nested_2"], { module: "deep", kind: "inputs", index: 0, variable: "p_2" });
  assert.ok(styles.has(deepKey), "renamed variable inside nested path was not migrated");
  assert.deepEqual(styles.get(deepKey), deepStyle);
  const emitKey = edgeKey(["nested_2"], { module: "emit", kind: "outputs", index: 0, variable: "y" });
  assert.deepEqual(styles.get(emitKey), nestedEmitStyle);
  assert.equal(styles.has(edgeKey([], { module: "copy", kind: "inputs", index: 0, variable: "p_2" })), false,
    "a style that was stale before the release must not attach to the moved module");
  for (const key of styles.keys()) {
    assert.equal(key.startsWith(JSON.stringify(["block"])), false, `old child-scope edge style leaked: ${key}`);
  }
  assert.deepEqual(result.positions.get(positionKey(["nested_2"], "module", "deep")), { x: -700, y: -600 });
  assert.deepEqual(result.positions.get(positionKey(["nested_2"], "variable", "q")), { x: -100, y: -620 });
  assert.deepEqual(result.positions.get(positionKey(["nested_2"], "variable", "p_2")), { x: -800, y: -650 });
});

test("released content in a non-root scope rewrites full paths and keeps an existing visible parent variable position", () => {
  const doc = {
    version: 2,
    variables: { shared: { dtype: "float", shape: [2] } },
    modules: {
      outer: scope({}, {
        empty: scope({ privateVar: { dtype: "float", shape: [2] } }, {
          child: leaf("Identity", ["shared"], ["privateVar"]),
        }),
        stay: leaf("Identity", ["shared", "privateVar"], []),
      }),
    },
  };
  const positions = frozen(new Map([
    [positionKey(["outer"], "subgraph", "empty"), { x: 50, y: 60 }],
    [positionKey(["outer", "empty"], "variable", "shared"), { x: 70, y: 80 }],
    [positionKey(["outer"], "module", "stay"), { x: 900, y: 800 }],
  ]));
  const plan = makePlan(doc, ["outer"], "empty");
  const result = releasePlacement(plan, {
    doc, path: ["outer"], name: "empty", positions, edgeStyles: new Map(), bindings: [], scopeShapes: {},
  });
  assert.equal(result.positions.has(positionKey(["outer"], "subgraph", "empty")), false);
  assert.equal(result.positions.has(positionKey(["outer", "empty"], "variable", "shared")), false);
  assert.deepEqual(result.positions.get(positionKey(["outer"], "module", "stay")), { x: 900, y: 800 });
  assert.ok(result.positions.has(positionKey(["outer"], "module", "child")));
  assert.ok(result.positions.has(positionKey(["outer"], "variable", "privateVar")));
  const oldLayout = layoutWith(doc, ["outer"], positions);
  const oldPrivate = oldLayout.variables.find((entry) => entry.name === "privateVar");
  const finalLayout = applyPositions(layoutScope(plan.doc, ["outer"], {}, {}), result.positions, ["outer"]);
  const finalPrivate = finalLayout.variables.find((entry) => entry.name === "privateVar");
  close(finalPrivate.x, oldPrivate.x, "existing parent variable x");
  close(finalPrivate.y, oldPrivate.y, "existing parent variable y");
});

test("releasing an empty subgraph removes its shell and child-scope keys without moving parent entries", () => {
  const doc = {
    version: 2,
    variables: { shared: { dtype: "float", shape: [2] } },
    modules: {
      outer: scope({}, {
        empty: scope({}, {}),
        stay: leaf("Identity", ["shared"], []),
      }),
    },
  };
  const positions = frozen(new Map([
    [positionKey(["outer"], "subgraph", "empty"), { x: 50, y: 60 }],
    [positionKey(["outer", "empty"], "variable", "shared"), { x: 70, y: 80 }],
    [positionKey(["outer"], "module", "stay"), { x: 900, y: 800 }],
  ]));
  const plan = makePlan(doc, ["outer"], "empty");
  const result = releasePlacement(plan, {
    doc, path: ["outer"], name: "empty", positions, edgeStyles: new Map(), bindings: [], scopeShapes: {},
  });
  assert.equal(result.positions.has(positionKey(["outer"], "subgraph", "empty")), false);
  assert.equal(result.positions.has(positionKey(["outer", "empty"], "variable", "shared")), false);
  assert.deepEqual(result.positions.get(positionKey(["outer"], "module", "stay")), { x: 900, y: 800 });
  for (const key of result.positions.keys()) {
    assert.equal(key.startsWith(JSON.stringify(["outer", "empty"])), false, `old child key leaked: ${key}`);
  }
});
