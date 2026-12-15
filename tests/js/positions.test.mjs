import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPositions,
  clearScopePositions,
  groupCenterPosition,
  offsetVariablePositions,
  positionKey,
  pruneScopePositions,
  stableFrame,
  withMovedItems,
} from "../../src/vari_ai/app/static/positions.mjs";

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

function sampleLayout() {
  return {
    width: 500,
    height: 300,
    modules: [
      { name: "a", kind: "module", op: "add", x: 20, y: 30, w: 100, h: 40 },
      { name: "s", kind: "subgraph", op: null, x: 150, y: 30, w: 140, h: 50, inputs: ["x"], outputs: ["y"] },
    ],
    variables: [
      { name: "v", x: 10, y: 120, w: 60, h: 24, shape: [2] },
      { name: "w", x: 40, y: 120, w: 70, h: 24, shape: null },
    ],
    edges: [
      { from: { kind: "variable", name: "v" }, to: { kind: "module", name: "a", port: "inputs", index: 0 } },
    ],
  };
}

test("test_position_key_isolates_scope_kind_and_name", () => {
  assert.equal(positionKey([], "module", "x"), JSON.stringify(["module", "x"]));
  assert.equal(
    positionKey(["block", "nested"], "subgraph", "x"),
    JSON.stringify(["block", "nested", "subgraph", "x"]),
  );
  const keys = new Set([
    positionKey([], "module", "x"),
    positionKey([], "subgraph", "x"),
    positionKey([], "variable", "x"),
    positionKey(["block"], "module", "x"),
    positionKey([], "module", "x,y"),
    positionKey(["x"], "module", "y"),
    positionKey(["a", "b"], "module", "c"),
    positionKey(["a"], "module", "b,module,c"),
  ]);
  assert.equal(keys.size, 8);
  assert.equal(positionKey(["a"], "variable", "b"), JSON.stringify(["a", "variable", "b"]));
});

test("test_apply_positions_leaves_layout_untouched_and_allows_negative_coords", () => {
  const layout = frozen(sampleLayout());
  const positions = frozen(new Map([
    [positionKey([], "module", "a"), frozen({ x: -20, y: -10 })],
    [positionKey([], "variable", "v"), frozen({ x: 300, y: 40 })],
    [positionKey([], "module", "w"), frozen({ x: Number.NaN, y: 5 })],
    [positionKey([], "subgraph", "s"), frozen({ x: Infinity, y: -30 })],
    [positionKey(["nested"], "module", "a"), frozen({ x: 700, y: 800 })],
  ]));
  const result = applyPositions(layout, positions, []);
  assert.notStrictEqual(result, layout);
  assert.notStrictEqual(result.modules, layout.modules);
  assert.notStrictEqual(result.variables, layout.variables);
  assert.deepEqual(layout, sampleLayout(), "input layout must stay untouched");
  assert.equal(positions.size, 5);

  const a = result.modules.find((entry) => entry.name === "a");
  const s = result.modules.find((entry) => entry.name === "s");
  const v = result.variables.find((entry) => entry.name === "v");
  const w = result.variables.find((entry) => entry.name === "w");
  assert.deepEqual({ x: a.x, y: a.y }, { x: -20, y: -10 });
  assert.equal(a.w, 100);
  assert.equal(a.h, 40);
  assert.equal(a.op, "add");
  assert.equal(s.x, 150, "non-finite overrides are ignored");
  assert.equal(s.y, 30);
  assert.equal(s.w, 140);
  assert.deepEqual(s.inputs, ["x"]);
  assert.deepEqual({ x: v.x, y: v.y }, { x: 300, y: 40 });
  assert.equal(v.w, 60);
  assert.equal(v.h, 24);
  assert.deepEqual(v.shape, [2]);
  assert.deepEqual({ x: w.x, y: w.y }, { x: 40, y: 120 });
  assert.equal(w.shape, null);
  assert.deepEqual(result.edges, layout.edges);
  // Boxes now span x -20..360 and y -10..144: the layout is the outer right
  // and bottom edge plus 20, never a fixed minimum.
  assert.equal(result.width, 380);
  assert.equal(result.height, 164);
  assert.equal(result.modules.length, 2);
  assert.equal(result.variables.length, 2);

  const same = applyPositions(layout, new Map([[positionKey(["nested"], "module", "a"), { x: 1, y: 2 }]]), []);
  assert.strictEqual(same, layout, "no entry for the current scope returns the layout itself");
  const nested = applyPositions(layout, new Map([
    [positionKey(["s"], "variable", "v"), { x: -5, y: -6 }],
  ]), ["s"]);
  assert.notStrictEqual(nested, layout);
  assert.equal(nested.variables.find((entry) => entry.name === "v").x, -5);
  assert.equal(nested.variables.find((entry) => entry.name === "v").y, -6);
  assert.equal(nested.width, 310);
  assert.equal(nested.height, 164);
  const rootEntries = new Map([
    [positionKey(["s"], "module", "a"), { x: 1, y: 2 }],
  ]);
  assert.strictEqual(applyPositions(layout, rootEntries, []), layout);
  assert.deepEqual(
    applyPositions(layout, new Map(), []),
    layout,
  );
  assert.equal(applyPositions(layout, new Map(), []), layout);

  const onlyMissing = applyPositions(layout, new Map([
    [positionKey([], "module", "ghost"), { x: 1, y: 2 }],
  ]), []);
  assert.notStrictEqual(onlyMissing, layout);
  assert.deepEqual(onlyMissing.modules, layout.modules);
  assert.deepEqual(onlyMissing.variables, layout.variables);
  assert.equal(onlyMissing.width, 310);
  assert.equal(onlyMissing.height, 164);
});

test("test_with_moved_items_preserves_group_offsets_and_does_not_mutate", () => {
  const startLayout = frozen({
    modules: [
      { name: "a", kind: "module", x: 40, y: 50, w: 100, h: 40 },
      { name: "s", kind: "subgraph", x: 150, y: 30, w: 140, h: 50 },
    ],
    variables: [{ name: "v", x: 100, y: 80, w: 60, h: 24 }],
    edges: [],
  });
  const positions = frozen(new Map([
    [positionKey([], "module", "a"), frozen({ x: 40, y: 50 })],
    [positionKey([], "variable", "v"), frozen({ x: 100, y: 80 })],
    [positionKey([], "module", "other"), frozen({ x: 1, y: 2 })],
    [positionKey(["nested"], "module", "a"), frozen({ x: 7, y: 8 })],
  ]));
  const items = frozen([
    { kind: "module", path: [], name: "a" },
    { kind: "subgraph", path: [], name: "s" },
    { kind: "variable", path: [], name: "v" },
    { kind: "module", path: [], name: "missing" },
    { kind: "subgraph", path: [], name: "a" },
  ]);
  const moved = withMovedItems(positions, [], items, startLayout, 25, -10);
  assert.notStrictEqual(moved, positions);
  assert.equal(positions.size, 4);
  assert.deepEqual(positions.get(positionKey([], "module", "a")), { x: 40, y: 50 });
  assert.deepEqual(moved.get(positionKey([], "module", "a")), { x: 65, y: 40 });
  assert.deepEqual(moved.get(positionKey([], "subgraph", "s")), { x: 175, y: 20 });
  assert.deepEqual(moved.get(positionKey([], "variable", "v")), { x: 125, y: 70 });
  assert.deepEqual(moved.get(positionKey([], "module", "other")), { x: 1, y: 2 });
  assert.deepEqual(moved.get(positionKey(["nested"], "module", "a")), { x: 7, y: 8 });
  assert.equal(moved.has(positionKey([], "module", "missing")), false);
  assert.equal(moved.has(positionKey([], "subgraph", "a")), false);
  assert.notStrictEqual(moved.get(positionKey([], "module", "a")), positions.get(positionKey([], "module", "a")));

  const nestedStart = frozen({
    modules: [{ name: "a", kind: "module", x: 7, y: 8, w: 100, h: 40 }],
    variables: [],
    edges: [],
  });
  const nested = withMovedItems(positions, ["nested"], [
    { kind: "module", path: ["nested"], name: "a" },
  ], nestedStart, -5, 3);
  assert.deepEqual(nested.get(positionKey(["nested"], "module", "a")), { x: 2, y: 11 });
  assert.deepEqual(nested.get(positionKey([], "module", "a")), { x: 40, y: 50 });

  const empty = withMovedItems(positions, [], [{ kind: "module", path: [], name: "missing" }], startLayout, 1, 1);
  assert.deepEqual([...empty.entries()], [...positions.entries()]);
  assert.notStrictEqual(empty, positions);
});

test("test_clear_scope_positions_only_removes_that_scope", () => {
  const keyRootA = positionKey([], "module", "a");
  const keyRootX = positionKey([], "variable", "x");
  const keyRootS = positionKey([], "subgraph", "s");
  const keyRootS2 = positionKey([], "subgraph", "s2");
  const keyNestedInner = positionKey(["s"], "module", "inner");
  const keyNestedX = positionKey(["s"], "variable", "x");
  const keyDeep = positionKey(["s", "d"], "module", "y");
  const keyOther = positionKey(["other"], "module", "a");
  const positions = frozen(new Map([
    [keyRootA, frozen({ x: 1, y: 1 })],
    [keyRootX, frozen({ x: 2, y: 2 })],
    [keyRootS, frozen({ x: 3, y: 3 })],
    [keyRootS2, frozen({ x: 4, y: 4 })],
    [keyNestedInner, frozen({ x: 5, y: 5 })],
    [keyNestedX, frozen({ x: 6, y: 6 })],
    [keyDeep, frozen({ x: 7, y: 7 })],
    [keyOther, frozen({ x: 8, y: 8 })],
    ["not-json", frozen({ x: 9, y: 9 })],
    [JSON.stringify({ path: [] }), frozen({ x: 10, y: 10 })],
  ]));

  const clearedRoot = clearScopePositions(positions, []);
  assert.notStrictEqual(clearedRoot, positions);
  assert.equal(positions.size, 10);
  assert.equal(clearedRoot.has(keyRootA), false);
  assert.equal(clearedRoot.has(keyRootX), false);
  assert.equal(clearedRoot.has(keyRootS), false);
  assert.equal(clearedRoot.has(keyRootS2), false);
  assert.equal(clearedRoot.has(keyNestedInner), true, "a root scope with a same-named subgraph keeps descendant positions");
  assert.equal(clearedRoot.has(keyNestedX), true);
  assert.equal(clearedRoot.has(keyDeep), true);
  assert.equal(clearedRoot.has(keyOther), true);
  assert.equal(clearedRoot.has("not-json"), true);
  assert.equal(clearedRoot.has(JSON.stringify({ path: [] })), true);

  const clearedNested = clearScopePositions(positions, ["s"]);
  assert.equal(clearedNested.has(keyNestedInner), false);
  assert.equal(clearedNested.has(keyNestedX), false);
  assert.equal(clearedNested.has(keyDeep), true, "deeper scopes are not removed by clearing their parent");
  assert.equal(clearedNested.has(keyRootA), true);
  assert.equal(clearedNested.has(keyRootS), true, "a root subgraph named like the scope keeps its own entry");
  assert.equal(clearedNested.has(keyRootS2), true);
  assert.equal(clearedNested.size, 8);

  const clearedMissing = clearScopePositions(positions, ["missing"]);
  assert.deepEqual([...clearedMissing.entries()], [...positions.entries()]);
  assert.notStrictEqual(clearedMissing, positions);
});

test("test_stable_frame_centers_first_expansion_compensates_and_never_recenters", () => {
  const viewport = { width: 800, height: 600 };
  const padding = 24;
  const content = { left: 100, top: 50, right: 300, bottom: 150 };
  const first = stableFrame(null, content, viewport, padding);
  assert.deepEqual(first.frame, { x: -200, y: -200, w: 800, h: 600 });
  assert.equal(first.shiftX, 0);
  assert.equal(first.shiftY, 0);
  assert.equal((content.left + content.right) / 2, first.frame.x + first.frame.w / 2);
  assert.equal((content.top + content.bottom) / 2, first.frame.y + first.frame.h / 2);

  const large = stableFrame(null, { left: 100, top: 50, right: 1200, bottom: 900 }, viewport, padding);
  assert.deepEqual(large.frame, { x: 76, y: 26, w: 1148, h: 898 });
  assert.equal(large.frame.x, 100 - padding);
  assert.equal(large.frame.y, 50 - padding);
  assert.equal(large.frame.x + large.frame.w, 1200 + padding);
  assert.equal(large.frame.y + large.frame.h, 900 + padding);
  assert.equal(large.shiftX, 0);
  assert.equal(large.shiftY, 0);
  assert.deepEqual(stableFrame(first.frame, content, viewport, padding), {
    frame: first.frame,
    shiftX: 0,
    shiftY: 0,
  });

  // Content expanding right/down grows the frame without moving its x/y.
  const right = stableFrame(first.frame, { left: 100, top: 50, right: 900, bottom: 700 }, viewport, padding);
  assert.deepEqual(right.frame, { x: -200, y: -200, w: 1124, h: 924 });
  assert.equal(right.shiftX, 0);
  assert.equal(right.shiftY, 0);
  assert.equal(right.frame.x, first.frame.x);
  assert.equal(right.frame.y, first.frame.y);

  // Content expanding left/top moves the frame origin left/up and reports the
  // positive scroll compensation; the box still covers everything with padding.
  const left = stableFrame(right.frame, { left: -250, top: -240, right: 900, bottom: 700 }, viewport, padding);
  assert.deepEqual(left.frame, { x: -274, y: -264, w: 1198, h: 988 });
  assert.equal(left.shiftX, 74);
  assert.equal(left.shiftY, 64);
  assert.ok(left.shiftX > 0 && left.shiftY > 0);
  assert.ok(left.frame.x <= -250 - padding);
  assert.ok(left.frame.y <= -240 - padding);
  assert.ok(left.frame.x + left.frame.w >= 900 + padding);
  assert.ok(left.frame.y + left.frame.h >= 700 + padding);
  assert.deepEqual(stableFrame(left.frame, { left: -250, top: -240, right: 900, bottom: 700 }, viewport, padding), {
    frame: left.frame,
    shiftX: 0,
    shiftY: 0,
  });

  // Smaller content never shrinks or re-centers an established frame.
  const small = stableFrame(left.frame, { left: 0, top: 0, right: 10, bottom: 10 }, viewport, padding);
  assert.deepEqual(small.frame, left.frame);
  assert.equal(small.shiftX, 0);
  assert.equal(small.shiftY, 0);

  const negative = stableFrame(null, { left: -300, top: -250, right: -100, bottom: -150 }, viewport, padding);
  assert.deepEqual(negative.frame, { x: -600, y: -500, w: 800, h: 600 });
  assert.equal(negative.shiftX, 0);
  assert.equal(negative.shiftY, 0);
  const negativeShift = stableFrame(negative.frame, { left: -620, top: -560, right: -100, bottom: -150 }, viewport, padding);
  assert.equal(negativeShift.shiftX, 44);
  assert.equal(negativeShift.shiftY, 84);
  assert.deepEqual(negativeShift.frame, { x: -644, y: -584, w: 844, h: 684 });

  // A small viewport yields the padding minimum; null content still centers at 0.
  const tiny = stableFrame(null, { left: 0, top: 0, right: 120, bottom: 80 }, { width: 100, height: 60 }, padding);
  assert.deepEqual(tiny.frame, { x: -24, y: -24, w: 168, h: 128 });
  const empty = stableFrame(null, null, viewport, padding);
  assert.deepEqual(empty.frame, { x: -400, y: -300, w: 800, h: 600 });
  assert.deepEqual(stableFrame(left.frame, null, viewport, padding), { frame: left.frame, shiftX: 0, shiftY: 0 });
  assert.deepEqual(stableFrame(null, content, viewport), first);
});

test("test_offset_variable_positions_uses_the_same_delta_for_new_outputs_only", () => {
  const layout = frozen({
    modules: [
      { name: "scale", kind: "module", x: 300, y: 120, w: 120, h: 56 },
    ],
    variables: [
      { name: "scaled", x: 430, y: 130, w: 80, h: 24 },
      { name: "x", x: 180, y: 130, w: 50, h: 24 },
      { name: "shared", x: 180, y: 180, w: 70, h: 24 },
    ],
    edges: [],
  });
  const positions = frozen(new Map([
    [positionKey([], "module", "scale"), frozen({ x: 300, y: 120 })],
    [positionKey([], "variable", "x"), frozen({ x: 180, y: 130 })],
    [positionKey(["nested"], "variable", "scaled"), frozen({ x: 7, y: 8 })],
  ]));
  const mapping = new Map([
    ["scaled", "scaled_copy"],
    ["__proto__", "__proto___copy"],
  ]);
  const moved = offsetVariablePositions(positions, [], layout, mapping, 15, -193);
  assert.notStrictEqual(moved, positions);
  assert.equal(moved.size, positions.size + 1, "only existing sources get new entries");
  assert.deepEqual(moved.get(positionKey([], "variable", "scaled_copy")), { x: 445, y: -63 });
  assert.deepEqual(moved.get(positionKey([], "variable", "x")), { x: 180, y: 130 });
  assert.equal(moved.has(positionKey([], "variable", "x_copy")), false);
  assert.equal(moved.has(positionKey([], "variable", "shared_copy")), false);
  assert.equal(moved.has(positionKey([], "variable", "__proto___copy")), false, "missing sources stay automatic");
  assert.deepEqual(moved.get(positionKey(["nested"], "variable", "scaled")), { x: 7, y: 8 });
  assert.deepEqual(positions.get(positionKey([], "variable", "x")), { x: 180, y: 130 });
  assert.deepEqual(layout.variables[0], { name: "scaled", x: 430, y: 130, w: 80, h: 24 });

  // A target the caller already positioned (for example a selected variable)
  // is skipped so the same delta is never applied twice.
  const skipKey = positionKey([], "variable", "scaled_copy");
  const skipped = offsetVariablePositions(positions, [], layout, mapping, 15, -193, new Set([skipKey]));
  assert.equal(skipped.has(skipKey), false);

  // Stable names work for prototype-like old names when the layout carries them.
  const specialLayout = { modules: [], variables: [{ name: "__proto__", x: 20, y: 30, w: 40, h: 20 }] };
  const special = offsetVariablePositions(new Map(), [], specialLayout, mapping, 5, 6);
  assert.deepEqual(special.get(positionKey([], "variable", "__proto___copy")), { x: 25, y: 36 });
});

test("test_prune_scope_positions_drops_only_missing_items_in_that_parent_scope", () => {
  const positions = frozen(new Map([
    [positionKey([], "module", "m"), frozen({ x: 1, y: 1 })],
    [positionKey([], "module", "swallowed"), frozen({ x: 2, y: 2 })],
    [positionKey([], "subgraph", "group"), frozen({ x: 3, y: 3 })],
    [positionKey([], "variable", "keep"), frozen({ x: 4, y: 4 })],
    [positionKey([], "variable", "movedPrivate"), frozen({ x: 5, y: 5 })],
    [positionKey([], "subgraph", "m"), frozen({ x: 6, y: 6 })],
    [positionKey(["nested"], "module", "inner"), frozen({ x: 7, y: 7 })],
    [positionKey([], "variable", "ghost"), frozen({ x: 8, y: 8 })],
    ["not-json", frozen({ x: 9, y: 9 })],
  ]));
  const scope = {
    variables: { keep: { dtype: "float32" } },
    modules: {
      m: { op: "add", inputs: [], outputs: [] },
      group: { variables: {}, modules: {} },
    },
  };
  const pruned = pruneScopePositions(positions, [], scope);
  assert.notStrictEqual(pruned, positions);
  assert.deepEqual([...pruned.keys()], [
    positionKey([], "module", "m"),
    positionKey([], "subgraph", "group"),
    positionKey([], "variable", "keep"),
    positionKey(["nested"], "module", "inner"),
    "not-json",
  ]);
  assert.equal(pruned.has(positionKey([], "subgraph", "m")), false, "kind must match the real item");
  assert.equal(pruned.has(positionKey([], "module", "swallowed")), false);
  assert.equal(pruned.has(positionKey([], "variable", "movedPrivate")), false);
  assert.equal(pruned.has(positionKey([], "variable", "ghost")), false);
  assert.deepEqual(positions.get(positionKey([], "module", "swallowed")), { x: 2, y: 2 });
  assert.equal(positions.size, 9);

  // The same item names in another scope are untouched.
  const nested = pruneScopePositions(pruned, ["nested"], { variables: {}, modules: {} });
  assert.equal(nested.has(positionKey(["nested"], "module", "inner")), false);
  assert.equal(nested.has(positionKey([], "module", "m")), true);
});

test("test_group_center_position_centers_new_subgraph_on_the_original_group_box", () => {
  const layout = frozen({
    modules: [
      { name: "a", kind: "module", x: 100, y: 50, w: 100, h: 40 },
      { name: "scale", kind: "module", x: 400, y: 250, w: 120, h: 60 },
      { name: "b", kind: "module", x: 300, y: 100, w: 80, h: 40 },
      { name: "other", kind: "module", x: -500, y: -500, w: 50, h: 50 },
      { name: "sink", kind: "subgraph", x: 900, y: 900, w: 200, h: 80 },
    ],
    variables: [],
    edges: [],
  });
  // The grouped boxes span (300,100)..(520,310): center (410,205).
  const placed = groupCenterPosition(layout, ["scale", "b"], { w: 180, h: 90 });
  assert.deepEqual(placed, { x: 320, y: 160 });
  assert.equal(placed.x + 180 / 2, 410);
  assert.equal(placed.y + 90 / 2, 205);
  assert.deepEqual(groupCenterPosition(layout, ["missing"], { w: 180, h: 90 }), null);
  assert.equal(groupCenterPosition(layout, [], { w: 180, h: 90 }), null);
  assert.equal(groupCenterPosition(layout, ["scale", "b"], null), null);
  assert.equal(groupCenterPosition(layout, ["scale", "b"], { w: 0, h: 90 }), null);
});
