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
  estimateTextWidth,
  buildNearDetails,
  fitNearText,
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

// ---- 高倍率（near）细节：端口名、参数与变量形状 -----------------------------

function nearDoc() {
  return {
    version: 2,
    variables: {
      x: { dtype: "float32", shape: [5, 7] },
      plain: { dtype: "float32" },
      pinned: { dtype: "int64", shape: ["batch", 4] },
    },
    modules: {
      scale: { op: "add", inputs: ["x", "x"], outputs: ["y"], axis: 1, keepdims: true },
      empty: { op: "noop", inputs: [], outputs: [], note: "hello" },
      pack: {
        variables: {
          local: { dtype: "int32", shape: ["batch", 4] },
          x: { dtype: "float32" },
        },
        modules: { calc: { op: "mul", inputs: ["local"], outputs: ["q"] } },
      },
    },
  };
}

function nearLayout() {
  return {
    modules: [
      { name: "scale", kind: "module", x: -200, y: -60, w: 160, h: 64 },
      { name: "empty", kind: "module", x: 20, y: -60, w: 160, h: 64 },
      {
        name: "pack", kind: "subgraph", x: 240, y: -60, w: 172, h: 68,
        inputs: ["x", "local"], outputs: ["q"],
        inputLabels: ["批量", "局部"], outputLabels: ["输出 q"],
      },
    ],
    variables: [
      { name: "x", x: -120, y: 0, w: 80, h: 30, shape: null },
      { name: "plain", x: -120, y: 70, w: 80, h: 30, shape: null },
      { name: "pinned", x: -120, y: 140, w: 80, h: 30, shape: ["batch", 4] },
    ],
  };
}

function nearInput() {
  return {
    doc: nearDoc(),
    path: [],
    layout: nearLayout(),
    shapes: { x: [5, 7], plain: [] },
    bindings: [{ path: [], name: "pack", moduleName: "Pack", version: 2, instanceId: "inst-1" }],
  };
}

test("test_near_details_port_fields_and_variables_are_derived_in_safe_gaps", () => {
  const input = frozen(nearInput());
  const snapshot = JSON.stringify(input);
  const details = buildNearDetails(input);
  assert.equal(JSON.stringify(input), snapshot, "near detail derivation must not mutate inputs");
  const find = (name, slot) => details.find((detail) => detail.name === name && detail.slot === slot);

  const scaleTop = find("scale", "top");
  assert.ok(scaleTop);
  assert.equal(scaleTop.text, "入 x, x · 出 y");
  assert.equal(scaleTop.x, -120);
  assert.equal(scaleTop.y, -49.5);
  assert.ok(scaleTop.y <= -48, "port line stays above the original node name");
  assert.ok(scaleTop.maxWidth <= 160 - 32, "port line stays inside the horizontal safe inset");
  assert.ok(estimateTextWidth(scaleTop.text, 7.6) <= scaleTop.maxWidth);

  const scaleMeta = find("scale", "bottom");
  assert.ok(scaleMeta);
  assert.equal(scaleMeta.text, "axis=1 · keepdims=true");
  assert.ok(scaleMeta.y >= -60 + 64 - 6, "meta stays in the bottom band below the op chip");
  assert.ok(scaleMeta.y < -60 + 64 - 4);
  assert.ok(scaleMeta.maxWidth <= 160 - 32);

  assert.equal(find("empty", "top"), undefined, "an unported module does not get an empty port stamp");
  const emptyMeta = find("empty", "bottom");
  assert.ok(emptyMeta);
  assert.equal(emptyMeta.text, "note=hello");

  const packTop = find("pack", "top");
  assert.ok(packTop);
  assert.equal(packTop.text, "入 批量, 局部 · 出 输出 q");
  assert.ok(packTop.maxWidth <= 172 - 32);
  const packMeta = find("pack", "bottom");
  assert.ok(packMeta);
  assert.equal(packMeta.text, "绑定 Pack · v2");

  const xDetail = find("x", "variable");
  assert.ok(xDetail);
  assert.equal(xDetail.text, "float32 · 推导 5×7");
  assert.equal(xDetail.x, -80);
  assert.ok(xDetail.y >= 30 + 10, "variable detail sits below the chip, not on top of it");
  assert.equal(find("plain", "variable").text, "float32 · 形状未定");
  assert.equal(find("pinned", "variable").text, "int64 · 固定 batch×4");
});

test("test_near_details_in_nested_scope_read_server_shape_before_pinned_shape", () => {
  const doc = frozen(nearDoc());
  const layout = frozen({
    modules: [],
    variables: [
      { name: "local", x: -100, y: 30, w: 80, h: 30, shape: ["batch", 4] },
      { name: "x", x: -100, y: 100, w: 80, h: 30, shape: null },
    ],
  });
  const details = buildNearDetails({ doc, path: ["pack"], layout, shapes: frozen({ local: [8] }), bindings: [] });
  assert.equal(details.find((entry) => entry.name === "local").text, "int32 · 推导 8");
  assert.equal(details.find((entry) => entry.name === "x").text, "float32 · 形状未定");
  const pinnedOnly = buildNearDetails({ doc, path: ["pack"], layout, shapes: {}, bindings: [] });
  assert.equal(pinnedOnly.find((entry) => entry.name === "local").text, "int32 · 固定 batch×4");
});

test("test_near_details_tolerate_malformed_input_and_truncate_long_ports", () => {
  assert.deepEqual(buildNearDetails(null), []);
  assert.deepEqual(buildNearDetails({ layout: null }), []);
  assert.doesNotThrow(() => buildNearDetails({ doc: null, path: ["missing"], layout: { modules: [{}], variables: [{}] } }));
  const doc = {
    version: 2,
    variables: {},
    modules: {
      m: {
        op: "add",
        inputs: ["very_long_input_name_one", "very_long_input_name_two"],
        outputs: ["a_very_long_output_name"],
        epsilon: 0.001,
      },
    },
  };
  const layout = { modules: [{ name: "m", x: 10, y: 20, w: 160, h: 64 }], variables: [] };
  const details = buildNearDetails({ doc, path: [], layout, shapes: {}, bindings: [] });
  const top = details.find((entry) => entry.slot === "top");
  assert.ok(top);
  assert.ok(top.text.startsWith("入 "), "input side stays visible");
  assert.ok(top.text.includes("出 "), "output side stays present");
  assert.ok(top.text.endsWith("…"));
  assert.ok(estimateTextWidth(top.text, 7.6) <= top.maxWidth + 1e-9);
  const meta = details.find((entry) => entry.slot === "bottom");
  assert.equal(meta.text, "epsilon=0.001");
});

test("test_near_text_measurement_and_fit_keep_chinese_special_chars_literal", () => {
  assert.equal(fitNearText("x+y[0](a)", 100, 10), "x+y[0](a)");
  assert.equal(fitNearText("", 10, 10), "");
  assert.equal(fitNearText("短名", 100, 10), "短名");
  assert.ok(estimateTextWidth("中文名", 10) > estimateTextWidth("abc", 10));
  assert.ok(estimateTextWidth("中文", 10) >= 10);
  const source = "模块与算子[a+b](c)很长很长";
  const fitted = fitNearText(source, 42, 10);
  assert.ok(fitted.endsWith("…"));
  assert.ok(fitted.length < source.length);
  assert.ok(estimateTextWidth(fitted, 10) <= 42 + 1e-9);
  assert.equal(fitNearText(source, 0, 10), "");
});
