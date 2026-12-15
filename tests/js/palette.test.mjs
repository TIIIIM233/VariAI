import test from "node:test";
import assert from "node:assert/strict";
import {
  nextNodeName,
  operatorFieldValues,
  paletteView,
} from "../../src/vari_ai/app/static/palette.mjs";

function allItems(view) {
  return view.groups.flatMap((group) => group.items);
}

test("test_groups_split_builtin_and_registered_shapes_with_origin", () => {
  const view = paletteView({
    ops: [
      { op: "add", origin: "module" },
      { op: "RowSum", origin: "shape" },
      { op: "legacy" },
      { op: "concat", origin: "module" },
      { op: "Transpose", origin: "shape" },
    ],
  });
  assert.deepEqual(view.groups.map((group) => group.id), ["builtin", "shape", "subgraphs", "library"]);
  const builtin = view.groups.find((group) => group.id === "builtin");
  const shape = view.groups.find((group) => group.id === "shape");
  assert.equal(builtin.label, "内置与导入算子");
  assert.equal(shape.label, "注册的形状算子");
  assert.deepEqual(builtin.items.map((item) => item.op), ["add", "legacy", "concat"]);
  assert.deepEqual(shape.items.map((item) => item.op), ["RowSum", "Transpose"]);
  for (const item of builtin.items) {
    assert.equal(item.kind, "operator");
    assert.equal(item.origin, "module");
    assert.equal(item.label, item.op);
    assert.equal(item.key, "operator:" + item.op);
    assert.equal(typeof item.searchText, "string");
  }
  for (const item of shape.items) {
    assert.equal(item.kind, "operator");
    assert.equal(item.origin, "shape");
    assert.equal(item.label, item.op);
    assert.equal(item.key, "operator:" + item.op);
    assert.equal(typeof item.searchText, "string");
  }
  for (const item of allItems(view)) {
    assert.equal(item.disabled, false);
    assert.equal(item.reason, "");
  }
  assert.equal(view.empty, false);
  assert.equal(view.query, "");
  assert.equal(builtin.emptyText, "暂无可用算子");
  assert.equal(shape.emptyText, "还没有网页注册的算子");

  const emptyView = paletteView({ ops: [] });
  // The blank-subgraph entry always exists, so empty means "no items at all"
  // and is normally reached by a query that matches nothing.
  assert.equal(emptyView.empty, false);
  assert.equal(emptyView.groups.find((group) => group.id === "subgraphs").items[0].kind, "subgraph-blank");
  assert.equal(emptyView.groups.find((group) => group.id === "builtin").emptyText, "暂无可用算子");
  assert.equal(emptyView.groups.find((group) => group.id === "shape").emptyText, "还没有网页注册的算子");
  assert.deepEqual(emptyView.groups.find((group) => group.id === "shape").items, []);
  assert.equal(emptyView.groups.find((group) => group.id === "library").emptyText, "组合模块库不可用");
});

test("test_only_unbound_subgraphs_in_current_scope_and_blank_entry", () => {
  const leaf = { op: "add", inputs: [], outputs: [] };
  const scope = {
    variables: {},
    modules: {
      zeta: { variables: { z: { dtype: "float32" } }, modules: {} },
      leaf,
      bound: { variables: {}, modules: {} },
      nested: { variables: {}, modules: { inside: { variables: {}, modules: {} } } },
      alpha: { variables: {}, modules: {} },
    },
  };
  const bindings = [{ path: ["block"], name: "bound", instanceId: "b1", moduleId: "m", version: 1 }];
  const view = paletteView({ scope, path: ["block"], bindings });
  const group = view.groups.find((entry) => entry.id === "subgraphs");
  assert.equal(group.items[0].kind, "subgraph-blank");
  assert.equal(group.items[0].key, "subgraph-blank");
  assert.equal(group.items[0].label, "新建空白子图");
  assert.equal(group.items[0].disabled, false);
  assert.deepEqual(group.items.slice(1).map((item) => item.source), ["alpha", "nested", "zeta"]);
  const alpha = group.items[1];
  assert.equal(alpha.kind, "subgraph-copy");
  assert.equal(alpha.key, "subgraph-copy:alpha");
  assert.equal(alpha.label, "alpha");
  assert.equal(alpha.disabled, false);
  assert.equal(alpha.reason, "");
  assert.ok(!group.items.some((item) => item.source === "inside"));
  assert.ok(!group.items.some((item) => item.source === "leaf"));
  assert.ok(!group.items.some((item) => item.source === "bound"));
  // The nested subgraph itself is an ordinary member of this scope; its inner
  // scope is not listed at this level.
  assert.ok(group.items.some((item) => item.source === "nested"));

  // A search never promotes the blank entry above a matching copy.
  const searched = paletteView({ scope, path: ["block"], bindings, query: "zeta" });
  assert.deepEqual(
    searched.groups.find((entry) => entry.id === "subgraphs").items.map((item) => item.key),
    ["subgraph-copy:zeta"],
  );

  // The list follows the given scope/path: another scope sees its own subgraphs,
  // and a binding at a different path does not hide a same-named ordinary one.
  const root = {
    variables: {},
    modules: {
      block: scope,
      other: { variables: {}, modules: {} },
      libre: { variables: {}, modules: {} },
    },
  };
  const moved = paletteView({
    scope: root,
    path: [],
    bindings: [
      { path: [], name: "other", instanceId: "o1" },
      { path: ["block"], name: "zeta", instanceId: "z1" },
    ],
  });
  assert.deepEqual(
    moved.groups.find((entry) => entry.id === "subgraphs").items.slice(1).map((item) => item.source),
    ["block", "libre"],
  );
  const none = paletteView({ scope: { variables: {}, modules: { leaf } }, path: [] });
  assert.deepEqual(
    none.groups.find((entry) => entry.id === "subgraphs").items.map((item) => item.kind),
    ["subgraph-blank"],
  );
  assert.equal(
    paletteView({ scope: null }).groups.find((entry) => entry.id === "subgraphs").emptyText,
    "当前作用域没有普通子图",
  );
});

test("test_library_lists_explicit_versions_with_category_and_search", () => {
  const library = {
    available: true,
    modules: [
      { moduleId: "m-res", name: "Residual", category: "视觉", versions: [{ version: 1 }, { version: 2 }] },
      { moduleId: "m-mix", name: "Mixer", category: "音频", versions: [{ version: 3 }] },
    ],
  };
  const view = paletteView({ library });
  const group = view.groups.find((entry) => entry.id === "library");
  const items = group.items;
  assert.deepEqual(items.map((item) => item.key), ["library:m-res:2", "library:m-res:1", "library:m-mix:3"]);
  assert.deepEqual(items.map((item) => item.label), ["Residual · v2", "Residual · v1", "Mixer · v3"]);
  assert.equal(items[0].kind, "library-insert");
  assert.equal(items[0].moduleId, "m-res");
  assert.equal(items[0].moduleName, "Residual");
  assert.equal(items[0].version, 2);
  assert.equal(items[0].category, "视觉");
  assert.match(items[0].searchText, /视觉/);
  assert.match(items[0].searchText, /v2/);
  assert.equal(items[2].category, "音频");
  for (const item of items) {
    assert.equal(item.disabled, false);
    assert.equal(item.reason, "");
  }

  const libraryItems = (query) => paletteView({ library, query }).groups
    .find((entry) => entry.id === "library").items.map((item) => item.key);
  assert.deepEqual(libraryItems("音频"), ["library:m-mix:3"]);
  assert.deepEqual(libraryItems("residual"), ["library:m-res:2", "library:m-res:1"]);
  assert.deepEqual(libraryItems("v1"), ["library:m-res:1"]);
  assert.deepEqual(libraryItems("V3"), ["library:m-mix:3"]);

  const emptyLibrary = paletteView({ library: { available: true, modules: [] } });
  assert.deepEqual(emptyLibrary.groups.find((entry) => entry.id === "library").items, []);
  assert.equal(emptyLibrary.groups.find((entry) => entry.id === "library").emptyText, "还没有组合模块");

  const unavailable = paletteView({
    ops: [{ op: "add", origin: "module" }],
    library: { available: false, modules: [{ moduleId: "m", name: "Ghost", versions: [{ version: 1 }] }] },
  });
  assert.deepEqual(unavailable.groups.find((entry) => entry.id === "library").items, []);
  assert.equal(unavailable.groups.find((entry) => entry.id === "library").emptyText, "组合模块库不可用");
  assert.deepEqual(unavailable.groups.find((entry) => entry.id === "builtin").items.map((item) => item.op), ["add"]);
});

test("test_search_filters_case_insensitive_across_groups_and_reports_empty", () => {
  const ops = [{ op: "Add", origin: "module" }, { op: "RowSum", origin: "shape" }];
  const scope = {
    variables: {},
    modules: {
      Block: { variables: {}, modules: {} },
      plain: { op: "add", inputs: [], outputs: [] },
    },
  };
  const library = {
    available: true,
    modules: [{ moduleId: "m1", name: "Residual", category: "Vision", versions: [{ version: 1 }, { version: 2 }] }],
  };
  const full = paletteView({ ops, scope, library });
  assert.deepEqual(full.groups.map((group) => group.id), ["builtin", "shape", "subgraphs", "library"]);
  assert.deepEqual(full.groups[0].items.map((item) => item.op), ["Add"]);
  assert.deepEqual(full.groups[1].items.map((item) => item.op), ["RowSum"]);
  assert.deepEqual(full.groups[2].items.map((item) => item.key), ["subgraph-blank", "subgraph-copy:Block"]);
  assert.deepEqual(full.groups[3].items.map((item) => item.key), ["library:m1:2", "library:m1:1"]);
  assert.equal(full.empty, false);

  const shapeOnly = paletteView({ ops, scope, library, query: "  ROWSUM  " });
  assert.equal(shapeOnly.query, "rowsum");
  assert.equal(shapeOnly.groups.length, 4);
  assert.deepEqual(shapeOnly.groups.map((group) => group.items.length), [0, 1, 0, 0]);
  assert.deepEqual(shapeOnly.groups[1].items.map((item) => item.op), ["RowSum"]);
  assert.equal(shapeOnly.empty, false);

  const builtinOnly = paletteView({ ops, scope, library, query: "aDd" });
  assert.deepEqual(builtinOnly.groups[0].items.map((item) => item.op), ["Add"]);
  assert.ok(builtinOnly.groups.slice(1).every((group) => group.items.length === 0));

  const byName = paletteView({ ops, scope, library, query: "bLoCk" });
  assert.deepEqual(byName.groups[2].items.map((item) => item.key), ["subgraph-copy:Block"]);
  const byTag = paletteView({ ops, scope, library, query: "子图" });
  assert.deepEqual(byTag.groups[2].items.map((item) => item.key), ["subgraph-blank", "subgraph-copy:Block"]);

  const libraryKeys = (query) => paletteView({ ops, scope, library, query }).groups
    .find((group) => group.id === "library").items.map((item) => item.key);
  assert.deepEqual(libraryKeys("vision"), ["library:m1:2", "library:m1:1"]);
  assert.deepEqual(libraryKeys("V2"), ["library:m1:2"]);
  const byLibraryTag = paletteView({ ops, scope, library, query: "组合模块" });
  assert.deepEqual(byLibraryTag.groups.map((group) => group.items.length), [0, 0, 0, 2]);

  assert.deepEqual(paletteView({ ops, scope, library, query: "   " }), full);

  const none = paletteView({ ops, scope, library, query: "nothing-matches" });
  assert.equal(none.empty, true);
  assert.equal(none.query, "nothing-matches");
  assert.equal(none.groups.length, 4);
  assert.ok(none.groups.every((group) => group.items.length === 0));
  assert.ok(none.groups.every((group) => typeof group.emptyText === "string" && group.emptyText.length > 0));
});

test("test_busy_locked_and_draft_reasons_disable_with_explanation", () => {
  const ops = [{ op: "add", origin: "module" }, { op: "RowSum", origin: "shape" }];
  const scope = { variables: {}, modules: { sub: { variables: {}, modules: {} } } };
  const library = {
    available: true,
    modules: [{ moduleId: "m", name: "Res", category: "C", versions: [{ version: 1 }] }],
  };
  const ready = allItems(paletteView({ ops, scope, library }));
  assert.equal(ready.length, 5);
  for (const item of ready) {
    assert.equal(item.disabled, false);
    assert.equal(item.reason, "");
  }

  const busy = allItems(paletteView({ ops, scope, library, busy: true, locked: true, draftsCount: 3 }));
  assert.equal(busy.length, 5);
  for (const item of busy) {
    assert.equal(item.disabled, true);
    assert.equal(item.reason, "正在同步修改，稍后再添加");
  }

  const locked = allItems(paletteView({ ops, scope, library, locked: true }));
  for (const item of locked) {
    assert.equal(item.disabled, true);
    assert.equal(item.reason, "锁定视图只读，不能添加组件");
  }

  const draftView = paletteView({ ops, scope, library, draftsCount: 2 });
  const draftItems = allItems(draftView);
  const draftReason = "当前有未连线草稿，先完成连线再插入组合模块";
  for (const item of draftItems.filter((entry) => entry.kind !== "library-insert")) {
    assert.equal(item.disabled, false);
    assert.equal(item.reason, "");
  }
  const libraryItems = draftView.groups.find((group) => group.id === "library").items;
  assert.equal(libraryItems.length, 1);
  assert.equal(libraryItems[0].disabled, true);
  assert.equal(libraryItems[0].reason, draftReason);

  const offline = paletteView({ ops, scope, library: { available: false, modules: [] } });
  const offlineItems = allItems(offline);
  assert.ok(offlineItems.length > 0);
  for (const item of offlineItems) {
    assert.equal(item.disabled, false);
    assert.equal(item.reason, "");
  }
  assert.equal(offline.groups.find((group) => group.id === "library").items.length, 0);

  const lockedDraft = paletteView({ ops, scope, library, locked: true, draftsCount: 1 });
  assert.equal(
    lockedDraft.groups.find((group) => group.id === "library").items[0].reason,
    "锁定视图只读，不能添加组件",
  );
  const busyDraft = paletteView({ ops, scope, library, busy: true, draftsCount: 1 });
  assert.equal(
    busyDraft.groups.find((group) => group.id === "library").items[0].reason,
    "正在同步修改，稍后再添加",
  );

  for (const view of [paletteView({ ops, scope, library }), { groups: [{ items: busy }] }, { groups: [{ items: locked }] }, draftView, offline]) {
    for (const item of allItems(view)) {
      assert.equal(typeof item.disabled, "boolean");
      assert.equal(typeof item.reason, "string");
    }
  }
});

test("test_next_node_name_is_unique_and_operator_fields_are_type_checked", () => {
  assert.equal(nextNodeName("RowSum", []), "RowSum");
  assert.equal(nextNodeName("add-node", []), "add_node");
  assert.equal(nextNodeName(" add.node ", []), "add_node");
  assert.equal(nextNodeName("--__--", []), "node");
  assert.equal(nextNodeName("", []), "node");
  assert.equal(nextNodeName("9lives", []), "m_9lives");
  assert.equal(nextNodeName("bad name!", new Set()), "bad_name");
  assert.equal(nextNodeName("_a__b_", []), "a__b");
  assert.equal(nextNodeName("add", ["add"]), "add_2");
  assert.equal(nextNodeName("add", new Set(["add", "add_2"])), "add_3");
  assert.equal(nextNodeName("add", ["add_2"]), "add");
  assert.equal(nextNodeName("m_9", ["m_9"]), "m_9_2");
  assert.equal(nextNodeName("x-y-z", ["x_y_z"]), "x_y_z_2");

  const fields = [
    { name: "axis", type: "int", nullable: true, required: false, default: 0 },
    { name: "scale", type: "float", nullable: true, required: false, default: 1.5 },
    { name: "kernel", type: "int", nullable: false, required: true, default: null },
    { name: "flag", type: "bool", nullable: false, required: false, default: false },
    { name: "mode", type: "str", nullable: true, required: false, default: "avg" },
    { name: "tags", type: "json", nullable: true, required: false, default: [] },
    { name: "note", type: "str", nullable: false, required: true, default: null },
  ];

  const blanks = operatorFieldValues(fields, {
    axis: "", scale: "   ", kernel: "", flag: false, mode: "", tags: "",
  });
  assert.equal(blanks.ok, false);
  assert.deepEqual(blanks.issues.map((entry) => [entry.field, entry.message]), [
    ["kernel", "必填"],
    ["note", "必填"],
  ]);
  assert.deepEqual(blanks.values, { flag: false, mode: "" });

  const omitted = operatorFieldValues(fields, { kernel: "1", note: "ok" });
  assert.equal(omitted.ok, true);
  assert.deepEqual(omitted.issues, []);
  assert.equal(Object.hasOwn(omitted.values, "flag"), true);
  assert.equal(omitted.values.flag, false);
  assert.equal(Object.hasOwn(omitted.values, "axis"), false);
  assert.equal(Object.hasOwn(omitted.values, "mode"), false);

  const raw = {
    note: " hi ", tags: '{"a":[1,2]}', mode: "sum", flag: true,
    kernel: "4", scale: "2.5", axis: "3",
  };
  const good = operatorFieldValues(fields, raw);
  assert.equal(good.ok, true);
  assert.deepEqual(good.issues, []);
  assert.deepEqual(Object.keys(good.values), ["axis", "scale", "kernel", "flag", "mode", "tags", "note"]);
  assert.deepEqual(good.values, {
    axis: 3, scale: 2.5, kernel: 4, flag: true, mode: "sum", tags: { a: [1, 2] }, note: " hi ",
  });

  const jsonZero = operatorFieldValues(
    [{ name: "tags", type: "json", nullable: true, required: false, default: [] }],
    { tags: "0" },
  );
  assert.deepEqual(jsonZero, { ok: true, values: { tags: 0 }, issues: [] });
  const boolFalse = operatorFieldValues(
    [{ name: "flag", type: "bool", nullable: false, required: false, default: true }],
    { flag: false },
  );
  assert.deepEqual(boolFalse, { ok: true, values: { flag: false }, issues: [] });

  const bad = operatorFieldValues(fields, {
    axis: "2.5", scale: "Infinity", kernel: "x", flag: true,
    mode: "avg", tags: "{oops", note: "ok",
  });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.issues.map((entry) => entry.field), ["axis", "scale", "kernel", "tags"]);
  assert.match(bad.issues[0].message, /整数/);
  assert.match(bad.issues[1].message, /有效数字/);
  assert.match(bad.issues[2].message, /有效数字/);
  assert.match(bad.issues[3].message, /JSON/);
  assert.deepEqual(bad.values, { flag: true, mode: "avg", note: "ok" });
});
