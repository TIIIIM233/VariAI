import test from "node:test";
import assert from "node:assert/strict";
import {
  LOD_FAR_BELOW,
  LOD_NEAR_ABOVE,
  MAP_DEFAULT_OPEN,
  navItemKey,
  samePath,
  isSubgraphNode,
  breadcrumbOf,
  buildSearchIndex,
  queryIndex,
  moveActive,
  lodLevel,
  contentBounds,
  makeMapView,
  worldToMap,
  mapToWorld,
  clientToMapPoint,
  normalizeWorldRect,
  worldRectToMap,
  selectionKeys,
  isNodeSelected,
} from "../../src/vari_ai/app/static/graph-nav.mjs";

const SEP = " › ";

function near(actual, expected, epsilon = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= epsilon, actual + " != " + expected);
}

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

function sampleDoc() {
  return {
    version: 2,
    variables: {
      x: { dtype: "float32" },
      "x.y": { dtype: "int32" },
    },
    modules: {
      scale: { op: "add", inputs: ["x"], outputs: ["y"] },
      pack: {
        variables: {
          x: { dtype: "float32" },
          local: { dtype: "float32" },
          "总和": { dtype: "float32" },
        },
        modules: {
          calc: { op: "mul", inputs: ["x"], outputs: ["p"] },
          deep: {
            variables: { z: { dtype: "float32" } },
            modules: {
              leaf: { op: "add", inputs: ["z"], outputs: ["q"] },
            },
          },
        },
      },
    },
  };
}

test("test_nav_item_key_path_and_scope_helpers_are_stable", () => {
  assert.equal(navItemKey([], "module", "x"), JSON.stringify(["module", "x"]));
  assert.equal(navItemKey(["pack"], "variable", "v"), JSON.stringify(["pack", "variable", "v"]));
  assert.notEqual(navItemKey([], "module", "x"), navItemKey(["pack"], "module", "x"));
  assert.equal(samePath(["a", "b"], ["a", "b"]), true);
  assert.equal(samePath(["a"], ["a", "b"]), false);
  assert.equal(samePath(null, []), true);
  assert.equal(samePath(undefined, ["x"]), false);
  assert.equal(breadcrumbOf([]), "");
  assert.equal(breadcrumbOf(["pack", "deep"]), "pack" + SEP + "deep");
  assert.equal(isSubgraphNode({ variables: {}, modules: {} }), true);
  assert.equal(isSubgraphNode({ op: "add", inputs: [], outputs: [] }), false);
  assert.equal(isSubgraphNode(null), false);
  assert.equal(isSubgraphNode({ variables: [], modules: {} }), false);
});

test("test_build_search_index_walks_every_scope_with_breadcrumb", () => {
  const doc = frozen(sampleDoc());
  const index = buildSearchIndex(doc);
  assert.equal(index.length, 11);
  const leaf = index.find((entry) => entry.name === "leaf");
  assert.ok(leaf);
  assert.equal(leaf.kind, "module");
  assert.equal(leaf.op, "add");
  assert.deepEqual(leaf.path, ["pack", "deep"]);
  assert.equal(leaf.breadcrumb, "pack" + SEP + "deep");
  assert.deepEqual(leaf.item, { path: ["pack", "deep"], kind: "module", name: "leaf" });
  const pack = index.find((entry) => entry.name === "pack");
  assert.ok(pack);
  assert.equal(pack.kind, "subgraph");
  assert.equal(pack.op, null);
  assert.deepEqual(pack.path, []);
  const deepVariable = index.find((entry) => entry.name === "z");
  assert.ok(deepVariable);
  assert.equal(deepVariable.kind, "variable");
  assert.deepEqual(deepVariable.path, ["pack", "deep"]);
  assert.equal(buildSearchIndex(null).length, 0);
  assert.deepEqual(doc, sampleDoc(), "indexing must not mutate the document");
});

test("test_search_matches_operator_name_chinese_and_literal_special_chars", () => {
  const index = frozen(buildSearchIndex(sampleDoc()));
  const add = queryIndex(index, "add", { currentPath: [] });
  assert.deepEqual(add.map((entry) => entry.name).sort(), ["leaf", "scale"]);
  assert.equal(add[0].name, "scale", "current scope operator match ranks first");
  assert.deepEqual(add[0].path, []);
  assert.deepEqual(add[1].path, ["pack", "deep"]);
  const calc = queryIndex(index, "calc");
  assert.equal(calc.length, 1);
  assert.equal(calc[0].name, "calc");
  const zh = queryIndex(index, "总和");
  assert.equal(zh.length, 1);
  assert.equal(zh[0].kind, "variable");
  assert.deepEqual(zh[0].path, ["pack"]);
  assert.equal(queryIndex(index, "总").length, 1);
  const dotted = queryIndex(index, ".");
  assert.equal(dotted.length, 1, "dot is a literal substring, not a regex wildcard");
  assert.equal(dotted[0].name, "x.y");
  assert.doesNotThrow(() => queryIndex(index, "("));
  assert.doesNotThrow(() => queryIndex(index, "+"));
  assert.doesNotThrow(() => queryIndex(index, "["));
  assert.deepEqual(queryIndex(index, "("), []);
  assert.deepEqual(queryIndex(index, ""), []);
  assert.deepEqual(queryIndex(index, "   "), []);
  assert.deepEqual(queryIndex(index, null), []);
});

test("test_same_name_across_scopes_keeps_distinct_locate_items_and_breadcrumb", () => {
  const index = frozen(buildSearchIndex(sampleDoc()));
  const rootFirst = queryIndex(index, "x", { currentPath: [] });
  assert.equal(rootFirst.length, 3);
  assert.equal(rootFirst[0].name, "x");
  assert.deepEqual(rootFirst[0].path, []);
  assert.equal(rootFirst[0].breadcrumb, "");
  assert.deepEqual(rootFirst[0].item, { path: [], kind: "variable", name: "x" });
  assert.equal(rootFirst[1].name, "x");
  assert.deepEqual(rootFirst[1].path, ["pack"]);
  assert.equal(rootFirst[1].breadcrumb, "pack");
  assert.deepEqual(rootFirst[1].item, { path: ["pack"], kind: "variable", name: "x" });
  assert.equal(rootFirst[2].name, "x.y");
  const inPack = queryIndex(index, "x", { currentPath: ["pack"] });
  assert.equal(inPack[0].name, "x");
  assert.deepEqual(inPack[0].path, ["pack"], "the scope being viewed ranks first");
  const packScope = queryIndex(index, "pack", { currentPath: [] });
  assert.equal(packScope[0].name, "pack");
  assert.equal(packScope[0].kind, "subgraph");
  const deepLeaf = queryIndex(index, "leaf", { currentPath: [] });
  assert.equal(deepLeaf[0].item.path.join("/"), "pack/deep");
});

test("test_keyboard_active_index_moves_and_clamps", () => {
  assert.equal(moveActive(-1, 1, 0), -1);
  assert.equal(moveActive(0, 1, 0), -1);
  assert.equal(moveActive(-1, 1, 3), 0);
  assert.equal(moveActive(-1, -1, 3), 2);
  assert.equal(moveActive(0, 1, 3), 1);
  assert.equal(moveActive(1, -1, 3), 0);
  assert.equal(moveActive(0, -1, 3), 0);
  assert.equal(moveActive(2, 1, 3), 2);
  assert.equal(moveActive(1, 1, 3), 2);
});

test("test_lod_levels_use_zoom_bands_and_never_throw", () => {
  assert.equal(LOD_FAR_BELOW, 0.75);
  assert.equal(LOD_NEAR_ABOVE, 1.5);
  assert.equal(lodLevel(0.25), "far");
  assert.equal(lodLevel(0.5), "far");
  assert.equal(lodLevel(LOD_FAR_BELOW - 0.01), "far");
  assert.equal(lodLevel(LOD_FAR_BELOW), "normal");
  assert.equal(lodLevel(1), "normal");
  assert.equal(lodLevel(LOD_NEAR_ABOVE - 0.01), "normal");
  assert.equal(lodLevel(LOD_NEAR_ABOVE), "near");
  assert.equal(lodLevel(3), "near");
  assert.equal(lodLevel(undefined), "normal");
  assert.equal(lodLevel(NaN), "normal");
});

test("test_content_bounds_union_supports_negative_coordinates", () => {
  assert.equal(contentBounds(null), null);
  assert.equal(contentBounds({ modules: [], variables: [] }), null);
  const layout = {
    modules: [{ name: "a", kind: "module", x: -100, y: -50, w: 200, h: 100 }],
    variables: [{ name: "v", x: 0, y: 200, w: 50, h: 20 }],
  };
  const bounds = contentBounds(layout);
  assert.deepEqual(
    { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom },
    { left: -100, top: -50, right: 100, bottom: 220 },
  );
  assert.equal(bounds.width, 200);
  assert.equal(bounds.height, 270);
  const invalid = contentBounds({ modules: [{ x: NaN, y: 0, w: 10, h: 10 }], variables: [] });
  assert.equal(invalid, null);
});

test("test_minimap_transform_maps_negative_world_and_roundtrips", () => {
  const bounds = { left: -100, top: -50, right: 100, bottom: 50, width: 200, height: 100 };
  const view = makeMapView(bounds, 200, 150, 10);
  assert.ok(view);
  near(view.scale, 0.9);
  near(view.originX, 10);
  near(view.originY, 30);
  assert.equal(view.boundsLeft, -100);
  assert.equal(view.boundsTop, -50);
  const topLeft = worldToMap(view, -100, -50);
  near(topLeft.x, 10);
  near(topLeft.y, 30);
  const bottomRight = worldToMap(view, 100, 50);
  near(bottomRight.x, 190);
  near(bottomRight.y, 120);
  const back = mapToWorld(view, topLeft.x, topLeft.y);
  near(back.x, -100);
  near(back.y, -50);
  const farBack = mapToWorld(view, bottomRight.x, bottomRight.y);
  near(farBack.x, 100);
  near(farBack.y, 50);
  const world = { x: 37.5, y: -12.25 };
  const mapPoint = worldToMap(view, world.x, world.y);
  const roundtrip = mapToWorld(view, mapPoint.x, mapPoint.y);
  near(roundtrip.x, world.x);
  near(roundtrip.y, world.y);
  assert.ok(worldToMap(view, -100, -50).x >= 0, "negative world stays inside the map panel");
});

test("test_client_point_world_rect_and_viewport_indicator_math", () => {
  const rect = { left: 100, top: 200, width: 200, height: 150 };
  const at = clientToMapPoint(110, 215, rect, 200, 150);
  near(at.x, 10);
  near(at.y, 15);
  const origin = clientToMapPoint(100, 200, rect, 200, 150);
  near(origin.x, 0);
  near(origin.y, 0);
  const normalized = normalizeWorldRect({ x: -10, y: 40 }, { x: 30, y: -20 });
  assert.deepEqual(normalized, { left: -10, top: -20, right: 30, bottom: 40 });
  assert.equal(normalizeWorldRect(null, { x: 0, y: 0 }), null);
  assert.equal(normalizeWorldRect({ x: NaN, y: 0 }, { x: 1, y: 1 }), null);
  const view = makeMapView(
    { left: -100, top: -50, right: 100, bottom: 50, width: 200, height: 100 },
    200, 150, 10,
  );
  const full = worldRectToMap(view, { left: -100, top: -50, right: 100, bottom: 50 });
  near(full.x, 10);
  near(full.y, 30);
  near(full.width, 180);
  near(full.height, 90);
  const visible = worldRectToMap(view, { left: 0, top: 0, right: 50, bottom: 25 });
  near(visible.x, 100);
  near(visible.y, 75);
  near(visible.width, 45);
  near(visible.height, 22.5);
});

test("test_selection_keys_distinguish_same_name_in_different_scopes", () => {
  const selection = frozen([
    { path: [], kind: "module", name: "x" },
    { path: ["pack"], kind: "variable", name: "v" },
  ]);
  const keys = selectionKeys(selection);
  assert.equal(keys.size, 2);
  assert.equal(keys.has(navItemKey([], "module", "x")), true);
  assert.equal(keys.has(navItemKey(["pack"], "variable", "v")), true);
  assert.equal(isNodeSelected({ name: "x", kind: "module" }, [], selection), true);
  assert.equal(isNodeSelected({ name: "x", kind: "module" }, ["pack"], selection), false);
  assert.equal(isNodeSelected({ name: "v", kind: "variable" }, ["pack"], selection), true);
  assert.equal(isNodeSelected({ name: "v", kind: "variable" }, [], selection), false);
  const loose = [{ kind: "module", name: "m" }];
  assert.equal(isNodeSelected({ name: "m", kind: "module" }, ["any"], loose), true);
  assert.equal(isNodeSelected(null, [], selection), false);
});

test("test_minimap_starts_collapsed_for_small_models", () => {
  assert.equal(MAP_DEFAULT_OPEN, false);
});

test("test_query_does_not_mutate_frozen_index", () => {
  const index = frozen(buildSearchIndex(sampleDoc()));
  const before = index.map((entry) => entry.name).join(",");
  queryIndex(index, "x", { currentPath: [] });
  queryIndex(index, "", {});
  queryIndex(index, "add", { currentPath: ["pack"] });
  const after = index.map((entry) => entry.name).join(",");
  assert.equal(after, before);
});
