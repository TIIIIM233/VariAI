import test from "node:test";
import assert from "node:assert/strict";
import {
  bindingAt,
  enclosingBinding,
  isSubgraphLocked,
  bindingBadge,
  nextInstanceName,
  categoriesOf,
  originKey,
  defaultPortRows,
  portsRequest,
  boundaryHints,
  resolveBinding,
  originHintFrom,
  pruneOriginHints,
  publishTargetOptions,
  publishTargetMeta,
  publishRowsForTarget,
  switchPublishTarget,
  publishMetadataChanges,
  publishMetadataWarning,
} from "../../src/vari_ai/app/static/subgraph.mjs";

const bindings = [
  { instanceId: "i1", moduleId: "m1", version: 1, definitionDigest: "d1",
    path: [], name: "outer", ports: {}, portOrder: [] },
  { instanceId: "i2", moduleId: "m2", version: 1, definitionDigest: "d2",
    path: ["outer"], name: "inner", ports: {}, portOrder: [] },
];

test("test_binding_lookup_and_enclosing_lock_depth", () => {
  assert.equal(bindingAt(bindings, [], "outer").instanceId, "i1");
  assert.equal(bindingAt(bindings, ["outer"], "inner").instanceId, "i2");
  assert.equal(bindingAt(bindings, [], "missing"), null);

  // A scope equal to or inside a bound instance is enclosed by that root.
  assert.equal(enclosingBinding(bindings, ["outer"]).instanceId, "i1");
  assert.equal(enclosingBinding(bindings, ["outer", "leaf"]).instanceId, "i1");
  // Strict ancestor mode excludes the root itself.
  assert.equal(enclosingBinding(bindings, ["outer"], { strict: true }), null);
  // Deepest enclosing instance wins for nested bindings.
  assert.equal(enclosingBinding(bindings, ["outer", "inner", "x"]).instanceId, "i2");
  // Operating on the instance itself excludes its own id; the ancestor locks.
  const excluding = enclosingBinding(bindings, ["outer", "inner"], { excludeInstanceId: "i2" });
  assert.equal(excluding.instanceId, "i1");

  // isSubgraphLocked: own binding, ancestor lock, or free ordinary subgraph.
  assert.ok(isSubgraphLocked(bindings, [], "outer"));
  assert.ok(isSubgraphLocked(bindings, ["outer"], "inner"));
  assert.ok(isSubgraphLocked(bindings, ["outer"], "leaf"));
  assert.equal(isSubgraphLocked(bindings, [], "free"), null);
});

test("test_badge_and_resolve_binding_states", () => {
  const modules = [
    { moduleId: "m1", name: "ResidualBlock", category: "视觉", versions: [
      { version: 1, definitionDigest: "d1", dependencies: [] },
      { version: 2, definitionDigest: "d2", dependencies: [{ moduleId: "x", version: 1 }] },
    ] },
  ];
  const b = { moduleId: "m1", version: 1, definitionDigest: "d1",
    moduleName: "ResidualBlock", category: "视觉" };

  assert.equal(bindingBadge(b), "ResidualBlock · v1");
  assert.equal(bindingBadge({ moduleName: "Block" }), "Block");

  const outdated = resolveBinding(b, modules);
  assert.equal(outdated.status, "outdated");
  assert.equal(outdated.displayName, "ResidualBlock");
  assert.equal(outdated.category, "视觉");
  assert.equal(outdated.version, 1);
  assert.equal(outdated.latestVersion, 2);
  assert.ok(outdated.pinned && outdated.pinned.version === 1);
  assert.ok(outdated.latest && outdated.latest.version === 2);
  assert.deepEqual(outdated.dependencies, []);

  const current = resolveBinding({ ...b, version: 2, definitionDigest: "d2" }, modules);
  assert.equal(current.status, "up-to-date");
  assert.equal(current.latestVersion, 2);
  assert.deepEqual(current.dependencies, [{ moduleId: "x", version: 1 }]);

  const missing = resolveBinding(
    { ...b, moduleId: "gone", moduleName: "Cached", category: "缓存" }, modules);
  assert.equal(missing.status, "source-missing");
  assert.equal(missing.displayName, "Cached");
  assert.equal(missing.category, "缓存");
  assert.equal(missing.latestVersion, null);
  assert.equal(missing.pinned, null);
  assert.equal(missing.latest, null);
  assert.deepEqual(missing.dependencies, []);

  // Known module id but a digest that no version records: source not recovered.
  const mismatch = resolveBinding({ ...b, definitionDigest: "wrong" }, modules);
  assert.equal(mismatch.status, "source-missing");
  assert.equal(mismatch.displayName, "ResidualBlock");
  assert.equal(mismatch.latestVersion, null);
});

test("test_next_instance_name_sanitizes_and_avoids_collisions", () => {
  assert.equal(nextInstanceName({}, "Residual Block!"), "Residual_Block");
  assert.equal(nextInstanceName({ a: {}, b: {} }, "a"), "a_2");
  assert.equal(nextInstanceName(["m1", "m1_2"], "m1"), "m1_3");
  assert.equal(nextInstanceName(new Set(["x"]), "x"), "x_2");
  assert.equal(nextInstanceName({}, ""), "module");
  assert.equal(nextInstanceName({}, "123"), "m_123");
  assert.equal(nextInstanceName(null, null), "module");
});

test("test_categories_origin_keys_and_port_rows", () => {
  assert.deepEqual(
    categoriesOf([{ category: "B" }, { category: "A" }, { category: "B" }, { category: "" }, {}]),
    ["A", "B"]);
  const zh = categoriesOf([{ category: "视觉" }, { category: "控制" }, { category: "视觉" }]);
  assert.equal(zh.length, 2);
  assert.deepEqual([...zh].sort(), ["控制", "视觉"].sort());

  assert.equal(originKey([], "block"), JSON.stringify(["block"]));
  assert.equal(originKey(["outer"], "inner"), JSON.stringify(["outer", "inner"]));

  const candidates = [
    { key: "x", direction: "input", defaultName: "x", dtype: "float32" },
    { key: "a", direction: "input", defaultName: "a", dtype: "float32" },
    { key: "y", direction: "output", defaultName: "y", dtype: "float32" },
  ];
  const previous = {
    inputs: [{ portId: "px", name: "x" }, { portId: "pa", name: "a" }],
    outputs: [{ portId: "py", name: "y" }],
  };
  const rows = defaultPortRows(candidates, previous);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].key, "x");
  assert.equal(rows[0].inherit, "");
  assert.deepEqual(rows[0].options.map((o) => o.portId), ["px", "pa"]);
  assert.deepEqual(rows[2].options.map((o) => o.portId), ["py"]);
  assert.deepEqual(defaultPortRows(candidates, null)[0].options, []);

  assert.deepEqual(portsRequest(rows), {
    ports: {
      inputs: [{ key: "x", name: "x" }, { key: "a", name: "a" }],
      outputs: [{ key: "y", name: "y" }],
    },
    portMap: {},
  });

  rows[0].inherit = "px";
  rows[2].inherit = "py";
  assert.deepEqual(portsRequest(rows).portMap, { x: "px", y: "py" });
});

test("test_boundary_hints_follow_port_order", () => {
  const withPorts = [
    { instanceId: "i1", path: [], name: "residual_a",
      ports: { p_x: "x", p_gain: "gain", p_y: "y_a", p_z: "z_a" },
      portOrder: [
        { portId: "p_x", direction: "input", name: "x" },
        { portId: "p_gain", direction: "input", name: "gain" },
        { portId: "p_y", direction: "output", name: "y" },
        { portId: "p_z", direction: "output", name: "z" },
      ] },
    { instanceId: "i2", path: ["other"], name: "nested", ports: {}, portOrder: [] },
  ];

  const rootHints = boundaryHints(withPorts, []);
  assert.deepEqual(rootHints.residual_a.inputs, [
    { variable: "x", label: "x" },
    { variable: "gain", label: "gain" },
  ]);
  assert.deepEqual(rootHints.residual_a.outputs, [
    { variable: "y_a", label: "y" },
    { variable: "z_a", label: "z" },
  ]);
  assert.equal(rootHints.nested, undefined);
  assert.deepEqual(boundaryHints(withPorts, ["deep"]), {});

  const nested = [{
    path: ["block"], name: "inner", ports: { p1: "v" },
    portOrder: [{ portId: "p1", direction: "input", name: "in" }],
  }];
  assert.deepEqual(boundaryHints(nested, ["block"]).inner.inputs, [
    { variable: "v", label: "in" },
  ]);
});

test("test_nested_subgraph_lock_uses_current_scope_path", () => {
  // A bound instance "outer" at the root locks everything inside its scope.
  const bindings = [
    { instanceId: "i1", moduleId: "m1", version: 1, definitionDigest: "d1",
      path: [], name: "outer", ports: {}, portOrder: [] },
  ];
  // Drilled into "outer", the selected nested node "inner" has current path ["outer"].
  const currentPath = ["outer"];
  assert.equal(bindingAt(bindings, currentPath, "inner"), null);
  const locked = isSubgraphLocked(bindings, currentPath, "inner");
  assert.ok(locked);
  assert.equal(locked.instanceId, "i1");
  // The selection path is a fresh iterable array (selectedSubgraph return contract).
  assert.deepEqual([...currentPath], ["outer"]);
  // An ordinary nested subgraph in an unbound scope is not locked.
  assert.equal(isSubgraphLocked([], ["freeScope"], "inner"), null);
  // At root, the bound node itself is locked via its own binding.
  assert.ok(isSubgraphLocked(bindings, [], "outer"));
});

test("locked and ordinary views resolve lock state for key isolation", () => {
  const bindings = [
    { instanceId: "i1", moduleId: "m1", version: 1, definitionDigest: "d1",
      path: [], name: "residual_a", ports: {}, portOrder: [] },
  ];
  // Locked view: drilled into the bound instance scope.
  assert.ok(enclosingBinding(bindings, ["residual_a"]));
  assert.ok(isSubgraphLocked(bindings, [], "residual_a"));
  // Normal views: root, an unbound ordinary subgraph, or an empty library.
  assert.equal(enclosingBinding(bindings, []), null);
  assert.equal(isSubgraphLocked([], [], "ordinary"), null);
  assert.equal(enclosingBinding([], ["freeScope"]), null);
});

test("boundaryHints omits portOrder entries that have no bound variable", () => {
  const bindings = [{
    instanceId: "i1", path: [], name: "b",
    ports: { p_x: "x" }, // p_gain / p_y are cached in portOrder but absent from ports
    portOrder: [
      { portId: "p_x", direction: "input", name: "x" },
      { portId: "p_gain", direction: "input", name: "gain" },
      { portId: "p_y", direction: "output", name: "y" },
    ],
  }];
  const hints = boundaryHints(bindings, []);
  assert.deepEqual(hints.b.inputs, [{ variable: "x", label: "x" }]);
  // The unbound output is omitted rather than producing an undefined variable row.
  assert.deepEqual(hints.b.outputs, []);
});

test("test_detach_copy_origin_hints_stay_by_module_id_and_prune_deleted_subtrees", () => {
  const modules = [
    { moduleId: "m1", name: "BlockRenamed", category: "cat", versions: [] },
    { moduleId: "m2", name: "BlockRenamed", category: "other", versions: [] },
  ];
  // The hint is pinned to the response module id, never guessed from the label.
  const hint = originHintFrom({ moduleId: "m2", version: 2, definitionDigest: "d2" }, modules, "缓存的名字");
  assert.equal(hint.moduleId, "m2");
  assert.equal(hint.moduleName, "BlockRenamed");
  assert.equal(hint.version, 2);
  assert.equal(hint.definitionDigest, "d2");
  assert.equal(originHintFrom({ moduleId: "gone", version: 1 }, modules, "缓存的名字").moduleName, "缓存的名字");
  assert.equal(originHintFrom(null, modules, "缓存的名字"), null);
  assert.equal(originHintFrom({ version: 1 }, modules, "缓存的名字"), null);

  const options = publishTargetOptions(hint, modules);
  assert.deepEqual(options, [
    { value: "", label: "发布为新模块" },
    { value: "m2", label: "作为 BlockRenamed 的下一版" },
  ]);
  assert.equal(publishTargetOptions({ moduleId: "m1", moduleName: "旧名" }, modules)[1].value, "m1");
  assert.deepEqual(publishTargetOptions(null, modules), [{ value: "", label: "发布为新模块" }]);

  // Deleting a copy or any ancestor scope drops every hint under that path so a
  // same-path rebuild cannot inherit a stale source option.
  const hints = new Map([
    [originKey([], "X_copy"), { moduleId: "m1" }],
    [originKey([], "keep"), { moduleId: "m2" }],
    [originKey(["parent"], "child"), { moduleId: "m2" }],
    [originKey(["parent", "nested"], "copy"), { moduleId: "m1" }],
  ]);
  assert.equal(pruneOriginHints(hints, []), 0);
  assert.equal(hints.size, 4);
  assert.equal(pruneOriginHints(hints, ["parent"]), 2);
  assert.equal(hints.has(originKey(["parent"], "child")), false);
  assert.equal(hints.has(originKey(["parent", "nested"], "copy")), false);
  assert.equal(hints.has(originKey([], "keep")), true);
  assert.equal(pruneOriginHints(hints, ["X_copy"]), 1);
  // Same path rebuilt later starts without any old hint.
  assert.equal(hints.get(originKey([], "X_copy")), undefined);
  hints.set(originKey([], "X_copy"), { moduleId: "m2" });
  assert.equal(hints.get(originKey([], "X_copy")).moduleId, "m2");
});

test("test_publish_target_metadata_and_rows_follow_module_id_not_name", () => {
  const modules = [
    { moduleId: "m1", name: "SameName", category: "cat1", versions: [
      { version: 1, interface: { inputs: [{ portId: "old_in", name: "旧输入" }],
                                  outputs: [{ portId: "old_out", name: "旧输出" }] } },
    ] },
    { moduleId: "m2", name: "SameName", category: "cat2", versions: [
      { version: 1, interface: { inputs: [{ portId: "old_in", name: "新输入" }],
                                  outputs: [] } },
    ] },
  ];
  // Same display name, different ids: the metadata follows the requested id.
  assert.deepEqual(publishTargetMeta(modules, "m1", "fallback"), { name: "SameName", category: "cat1" });
  assert.deepEqual(publishTargetMeta(modules, "m2", "fallback"), { name: "SameName", category: "cat2" });
  assert.deepEqual(publishTargetMeta(modules, "", "fallback"), { name: "fallback", category: "" });
  assert.deepEqual(publishTargetMeta(modules, "missing", "fallback"), { name: "fallback", category: "" });

  const rows = [
    { key: "in", direction: "input", name: "用户输入名", inherit: "old_in", options: [{ portId: "old_in", name: "旧输入" }] },
    { key: "out", direction: "output", name: "用户输出名", inherit: "old_out", options: [{ portId: "old_out", name: "旧输出" }] },
  ];
  const switched = publishRowsForTarget(rows, modules, "m2");
  // Even though m2 happens to reuse old_in, old inheritance and its old option
  // labels are cleared; only explicit new choices may inherit.
  assert.deepEqual(switched.map((r) => r.key), ["in", "out"]);
  assert.deepEqual(switched.map((r) => r.name), ["用户输入名", "用户输出名"]);
  assert.deepEqual(switched[0].options, [{ portId: "old_in", name: "新输入" }]);
  assert.deepEqual(switched[1].options, []);
  assert.equal(switched[0].inherit, "");
  assert.equal(switched[1].inherit, "");
  assert.equal(rows[0].inherit, "old_in");

  const fresh = publishRowsForTarget(switched, modules, "");
  assert.deepEqual(fresh.map((r) => r.key), ["in", "out"]);
  assert.deepEqual(fresh.map((r) => r.name), ["用户输入名", "用户输出名"]);
  assert.deepEqual(fresh.map((r) => r.options), [[], []]);
  assert.deepEqual(fresh.map((r) => r.inherit), ["", ""]);
});

test("test_publish_target_switch_restores_new_draft_and_source_library_meta", () => {
  const modules = [
    { moduleId: "m1", name: "X", category: "cat", versions: [
      { version: 1, interface: { inputs: [{ portId: "p_in", name: "输入" }], outputs: [] } },
    ] },
    { moduleId: "m2", name: "Y", category: "other", versions: [] },
  ];
  const rows = [
    { key: "x", direction: "input", name: "x 显示名", inherit: "p_stale", options: [{ portId: "p_stale", name: "旧端口" }] },
    { key: "a", direction: "input", name: "a 显示名", inherit: "", options: [{ portId: "p_stale", name: "旧端口" }] },
  ];
  // The user had typed a new-module draft and already had rows from a preview.
  const startNew = {
    targetId: "", name: "X_copy", category: "我的分类", rows,
    newDraft: { name: "X_copy", category: "我的分类" },
  };
  const toSource = switchPublishTarget(startNew, modules, "m1", "X_copy");
  assert.equal(toSource.targetId, "m1");
  assert.equal(toSource.name, "X");
  assert.equal(toSource.category, "cat");
  assert.equal(toSource.dirty, true);
  assert.equal(toSource.token, null);
  assert.equal(toSource.body, null);
  assert.equal(toSource.preview, null);
  assert.deepEqual(toSource.rows.map((r) => r.name), ["x 显示名", "a 显示名"]);
  assert.deepEqual(toSource.rows.map((r) => r.inherit), ["", ""]);
  assert.deepEqual(toSource.rows[0].options, [{ portId: "p_in", name: "输入" }]);
  // Only an explicit choice made after selecting this target is sent as the
  // port map; switching target again discards that old-target choice.
  toSource.rows[0].inherit = "p_in";
  assert.deepEqual(portsRequest(toSource.rows).portMap, { x: "p_in" });

  // Editing the source target's fields and selecting another target must not
  // leak those edits into the new-target draft or into the next library fill.
  const toNew = switchPublishTarget({ ...toSource, name: "临时改名", category: "临时分类" }, modules, "", "X_copy");
  assert.equal(toNew.targetId, "");
  assert.equal(toNew.name, "X_copy");
  assert.equal(toNew.category, "我的分类");
  assert.deepEqual(toNew.newDraft, { name: "X_copy", category: "我的分类" });
  assert.deepEqual(toNew.rows[0].options, []);
  assert.equal(toNew.rows[0].inherit, "");
  const toOther = switchPublishTarget({ ...toSource, name: "临时改名", category: "临时分类" }, modules, "m2", "X_copy");
  assert.equal(toOther.name, "Y");
  assert.equal(toOther.category, "other");
  // Returning to the source reloads the library values, not the abandoned edit.
  const backToM1 = switchPublishTarget({ ...toOther, name: "又被改了", category: "也被改了" }, modules, "m1", "X_copy");
  assert.equal(backToM1.name, "X");
  assert.equal(backToM1.category, "cat");
  assert.deepEqual(backToM1.newDraft, { name: "X_copy", category: "我的分类" });
});

test("test_publish_metadata_warning_shows_explicit_old_to_new_values", () => {
  const existing = { target: { moduleId: "m1", existing: true, name: "Block", category: "cat" } };
  const renamed = publishMetadataWarning(existing, { moduleName: "BlockRenamed", category: "newcat" });
  assert.match(renamed, /模块名称“Block”→“BlockRenamed”/);
  assert.match(renamed, /分类“cat”→“newcat”/);
  assert.ok(renamed.includes("点击“发布”即确认"));
  assert.ok(renamed.includes("不会改变"));

  assert.equal(publishMetadataWarning(existing, { moduleName: "Block", category: "cat" }), "");
  assert.equal(publishMetadataWarning(existing, { moduleName: " Block ", category: " cat " }), "");
  assert.deepEqual(publishMetadataChanges(existing, { moduleName: "Block", category: "cat" }), []);

  const categoryOnly = publishMetadataWarning(existing, { moduleName: "Block", category: "" });
  assert.match(categoryOnly, /分类“cat”→“（空）”/);
  assert.ok(!categoryOnly.includes("模块名称"));

  const newTarget = { target: { moduleId: "mod_new", existing: false, name: null, category: null } };
  assert.equal(publishMetadataWarning(newTarget, { moduleName: "New", category: "fresh" }), "");
  assert.deepEqual(publishMetadataChanges(newTarget, { moduleName: "New", category: "fresh" }), []);
});
