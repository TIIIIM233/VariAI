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
