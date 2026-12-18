import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyDoc, getScope, visibleVariables, addVariable, setVariable, removeVariable,
  addModule, addSubgraph, removeModule, setModuleField, isSubgraph, scopeLabel,
  declaresVariable,
  parseShapeInput, formatShape,
  catalogFieldDefault, isFactoryField, emptyFieldValue, seedModuleFields,
  withoutModules, withModules,
  setPort, removePort, renameVariable,
  groupModulesIntoSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";

test("variables live in a scope and round-trip shape text", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32", shape: ["B", "N"] });
  assert.deepEqual(getScope(doc, []).variables.x, { dtype: "float32", shape: ["B", "N"] });
  assert.deepEqual(parseShapeInput(""), null);
  assert.deepEqual(parseShapeInput("B, 2 * N, 4"), ["B", "2 * N", 4]);
  assert.equal(formatShape(["B", 4]), "B, 4");
  assert.throws(() => addVariable(doc, [], "x", { dtype: "int32" }));
  setVariable(doc, [], "x", { shape: null });
  assert.equal(getScope(doc, []).variables.x.shape, undefined);
});

test("modules and subgraphs have distinct scopes", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "copy", "add", ["x", "x"], ["y"], {});
  assert.equal(isSubgraph(getScope(doc, []).modules.copy), false);
  addSubgraph(doc, [], "block");
  assert.equal(isSubgraph(getScope(doc, []).modules.block), true);
  assert.equal(scopeLabel(doc, ["block"]), "top › block");
  addVariable(doc, ["block"], "inner", { dtype: "float32" });
  assert.deepEqual(Object.keys(getScope(doc, ["block"]).variables), ["inner"]);
  assert.equal(visibleVariables(doc, ["block"]).x.dtype, "float32");
  assert.throws(() => removeVariable(doc, [], "x"));
});

test("shadowed names are guarded and removing a leaf keeps its readers", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "x", { dtype: "int32" });
  assert.equal(visibleVariables(doc, ["block"]).x.dtype, "int32");
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "copy", "add", ["x", "x"], ["y"], {});
  addModule(doc, [], "read", "mul", ["y", "y"], [], {});
  // A reader never blocks deleting its producer: the output is an independently
  // declared variable and the reader's connection, duplicates included, stays.
  removeModule(doc, [], "copy");
  assert.deepEqual(Object.keys(getScope(doc, []).modules), ["block", "read"]);
  assert.deepEqual(getScope(doc, []).modules.read.inputs, ["y", "y"]);
  assert.deepEqual(getScope(doc, []).variables.y, { dtype: "float32" });
  // Variable deletion still refuses while any port wires the variable.
  assert.throws(() => removeVariable(doc, [], "y"), /仍被模块 "read"/);
  removeModule(doc, [], "read");
  removeModule(doc, [], "block");
  assert.deepEqual(Object.keys(getScope(doc, []).modules), []);
});

test("subgraph creation gives an editable empty scope", () => {
  const doc = emptyDoc();
  addSubgraph(doc, [], "block");
  assert.deepEqual(getScope(doc, ["block"]), { variables: {}, modules: {} });
  addVariable(doc, ["block"], "inner", { dtype: "float32" });
  assert.deepEqual(Object.keys(visibleVariables(doc, ["block"])), ["inner"]);
});

test("a nested scope distinguishes local declarations from inherited ones", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "inner", { dtype: "float32" });
  assert.equal(declaresVariable(doc, ["block"], "inner"), true);
  assert.equal(declaresVariable(doc, ["block"], "x"), false);
  assert.equal(declaresVariable(doc, [], "x"), true);
  assert.equal(declaresVariable(doc, [], "inner"), false);
  assert.throws(() => declaresVariable(doc, ["missing"], "x"));
});

test("a rejected patch leaves the variable untouched", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32", shape: ["B"] });
  assert.throws(() => setVariable(doc, [], "x", { dtype: "int32", shape: [1.5] }));
  assert.deepEqual(getScope(doc, []).variables.x, { dtype: "float32", shape: ["B"] });
});

test("module fields update through doc.mjs", () => {
  const doc = emptyDoc();
  addModule(doc, [], "conv", "CatalogProbe", [], [], { kernel: 3, tags: [] });
  setModuleField(doc, [], "conv", "kernel", 5);
  assert.equal(getScope(doc, []).modules.conv.kernel, 5);
  assert.throws(() => setModuleField(doc, [], "conv", "missing", 1));
});

test("catalog defaults seed missing fields while setModuleField stays strict", () => {
  const fields = [
    { name: "kernel", type: "int", nullable: false, required: false, default: 3 },
    { name: "tags", type: "json", nullable: false, required: false, default: null },
    { name: "axis", type: "int", nullable: true, required: false, default: null },
    { name: "note", type: "str", nullable: true, required: true, default: null },
  ];
  assert.equal(catalogFieldDefault(fields[0]), 3);
  assert.equal(catalogFieldDefault(fields[1]), null);
  assert.deepEqual(fields.map(isFactoryField), [false, true, false, false]);
  assert.deepEqual(
    ["bool", "int", "float", "str", "json", "other"].map(emptyFieldValue),
    [false, 0, 0, "", [], null],
  );

  const doc = emptyDoc();
  addModule(doc, [], "conv", "CatalogProbe", [], [], { kernel: 3 });
  seedModuleFields(doc, [], "conv", fields);
  assert.deepEqual(getScope(doc, []).modules.conv, {
    op: "CatalogProbe", inputs: [], outputs: [], kernel: 3, axis: null, note: null,
  });
  // R8: a factory default is omitted, never materialised as a substitute.
  assert.equal(Object.hasOwn(getScope(doc, []).modules.conv, "tags"), false);
  setModuleField(doc, [], "conv", "kernel", 9);
  seedModuleFields(doc, [], "conv", fields);
  assert.equal(getScope(doc, []).modules.conv.kernel, 9);
  assert.throws(() => seedModuleFields(doc, [], "missing", fields));

  // Editing seeds only the targeted field; a factory field gets a
  // type-appropriate empty placeholder that the edit overwrites at once.
  const edit = emptyDoc();
  addModule(edit, [], "conv", "CatalogProbe", [], [], {});
  seedModuleFields(edit, [], "conv", fields, "tags");
  assert.deepEqual(getScope(edit, []).modules.conv.tags, []);
  assert.equal(Object.hasOwn(getScope(edit, []).modules.conv, "kernel"), false);
  setModuleField(edit, [], "conv", "tags", [64]);
  assert.deepEqual(getScope(edit, []).modules.conv.tags, [64]);
  seedModuleFields(edit, [], "conv", fields, "kernel");
  assert.equal(getScope(edit, []).modules.conv.kernel, 3);
  assert.deepEqual(getScope(edit, []).modules.conv.tags, [64]);
});

test("draft helpers strip and re-merge modules at scoped paths", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addModule(doc, [], "keep", "add", ["x", "x"], [], {});
  addModule(doc, [], "draft", "mul", [], [], {});
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "inner", "mul", [], [], {});
  const refs = [{ path: [], name: "draft" }, { path: ["block"], name: "inner" }];

  const wire = withoutModules(doc, refs);
  assert.deepEqual(Object.keys(getScope(wire, []).modules), ["keep", "block"]);
  assert.deepEqual(Object.keys(getScope(wire, ["block"]).modules), []);
  assert.deepEqual(Object.keys(getScope(doc, []).modules), ["keep", "draft", "block"]);

  const server = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: {
      keep: { op: "add", inputs: [], outputs: [] },
      block: { variables: {}, modules: {} },
    },
  };
  const merged = withModules(server, doc, refs);
  assert.deepEqual(Object.keys(getScope(merged, []).modules), ["keep", "block", "draft"]);
  assert.deepEqual(Object.keys(getScope(merged, ["block"]).modules), ["inner"]);
  assert.deepEqual(Object.keys(getScope(server, []).modules), ["keep", "block"]);

  const emptySource = { version: 2, variables: {}, modules: {} };
  assert.deepEqual(
    Object.keys(getScope(withModules(server, emptySource, refs), []).modules),
    ["keep", "block"],
  );
  assert.deepEqual(
    Object.keys(getScope(withModules(server, doc, [{ path: ["nope"], name: "inner" }]), []).modules),
    ["keep", "block"],
  );
});

test("ports and renames update visible references", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "a", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "copy", "add", ["x", "x"], ["y"], {});
  setPort(doc, [], "copy", "inputs", 1, "a");
  assert.deepEqual(getScope(doc, []).modules.copy.inputs, ["x", "a"]);
  renameVariable(doc, [], "x", "z");
  assert.deepEqual(getScope(doc, []).modules.copy.inputs, ["z", "a"]);
  assert.throws(() => setPort(doc, [], "copy", "inputs", 0, "missing"));
});

test("rename stops at a shadowing private declaration", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "x", { dtype: "int32" });
  addModule(doc, ["block"], "inner", "add", ["x", "x"], [], {});
  renameVariable(doc, [], "x", "z");
  assert.deepEqual(getScope(doc, ["block"]).modules.inner.inputs, ["x", "x"]);
});

test("rename refuses to rebind a wire onto a descendant private new name", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "z", { dtype: "int32" });
  addModule(doc, ["block"], "inner", "add", ["x", "x"], ["z"], {});
  assert.throws(() => renameVariable(doc, [], "x", "z"), /top › block/);
  assert.deepEqual(getScope(doc, []).variables, { x: { dtype: "float32" } });
  assert.deepEqual(getScope(doc, ["block"]).variables, { z: { dtype: "int32" } });
  assert.deepEqual(getScope(doc, ["block"]).modules.inner.inputs, ["x", "x"]);
});

test("rename refuses to shadow an ancestor declaration", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "z", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "x", { dtype: "float32" });
  addModule(doc, ["block"], "inner", "add", ["x", "z"], [], {});
  assert.throws(() => renameVariable(doc, ["block"], "x", "z"), /top › block/);
  assert.deepEqual(Object.keys(getScope(doc, ["block"]).variables), ["x"]);
  assert.deepEqual(getScope(doc, ["block"]).modules.inner.inputs, ["x", "z"]);
});

test("rename may shadow an unreferenced private new name below", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "z", { dtype: "int32" });
  renameVariable(doc, [], "x", "z");
  assert.deepEqual(Object.keys(getScope(doc, []).variables), ["z"]);
  assert.deepEqual(getScope(doc, ["block"]).variables, { z: { dtype: "int32" } });
});

test("setPort appends a port and rejects bad indices and ports", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "a", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "copy", "add", ["x", "x"], ["y"], {});
  const node = getScope(doc, []).modules.copy;

  setPort(doc, [], "copy", "inputs", 2, "a");
  assert.deepEqual(node.inputs, ["x", "x", "a"]);

  // index == length is the append slot; anything past it is out of bounds.
  assert.throws(() => setPort(doc, [], "copy", "inputs", 4, "a"));
  assert.throws(() => setPort(doc, [], "copy", "inputs", -1, "a"));
  assert.throws(() => setPort(doc, [], "copy", "inputs", 1.5, "a"));
  assert.throws(() => setPort(doc, [], "copy", "inputs", 0, "missing"));
  assert.throws(() => setPort(doc, [], "bogus", "inputs", 0, "a"));
  assert.throws(() => setPort(doc, [], "missing", "inputs", 0, "a"));
  // Port invariants: no duplicate outputs, no name that is also an input.
  assert.throws(() => setPort(doc, [], "copy", "outputs", 1, "y"));
  assert.throws(() => setPort(doc, [], "copy", "outputs", 0, "x"));
  assert.deepEqual(node.inputs, ["x", "x", "a"]);
  assert.deepEqual(node.outputs, ["y"]);
});

test("removePort removes a port, shifts indices, and guards references", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "a", { dtype: "float32" });
  addVariable(doc, [], "b", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addModule(doc, [], "join", "concat", ["x", "a", "b"], ["y"], { axis: 1 });
  addModule(doc, [], "read", "add", ["y", "y"], ["z"], {});
  const join = getScope(doc, []).modules.join;

  removePort(doc, [], "join", "inputs", 1);
  assert.deepEqual(join.inputs, ["x", "b"]);
  assert.throws(() => removePort(doc, [], "join", "ports", 0));
  assert.throws(() => removePort(doc, [], "join", "inputs", 2));
  assert.throws(() => removePort(doc, [], "join", "inputs", -1));
  assert.throws(() => removePort(doc, [], "join", "inputs", 0.5));
  assert.throws(() => removePort(doc, [], "bogus", "inputs", 0));
  // An output still read by another module in this scope cannot be removed.
  assert.throws(() => removePort(doc, [], "join", "outputs", 0), /仍被/);
  removeModule(doc, [], "read");
  removePort(doc, [], "join", "outputs", 0);
  assert.deepEqual(join.outputs, []);
  assert.deepEqual(join.inputs, ["x", "b"]);

  // A node loaded without a port key gets the new array attached back.
  const sparse = emptyDoc();
  addVariable(sparse, [], "q", { dtype: "float32" });
  addModule(sparse, [], "m", "add", [], [], {});
  delete getScope(sparse, []).modules.m.inputs;
  setPort(sparse, [], "m", "inputs", 0, "q");
  assert.deepEqual(getScope(sparse, []).modules.m.inputs, ["q"]);
});

function exampleDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32", shape: ["B", "N"] });
  addVariable(doc, [], "gain", { dtype: "float32" });
  addVariable(doc, [], "scaled", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "scale", "mul", ["x", "gain"], ["scaled"], {});
  addModule(doc, [], "join", "concat", ["x", "scaled"], ["y"], { axis: 1 });
  return doc;
}

function fanoutDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "t", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addModule(doc, [], "a", "add", ["x", "x"], ["t"], {});
  addModule(doc, [], "b", "mul", ["t", "x"], ["y"], {});
  addModule(doc, [], "c", "add", ["t", "t"], ["z"], {});
  return doc;
}

function draftGroupDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "t", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "a", "add", ["x", "x"], ["t"], {});
  addModule(doc, [], "b", "mul", ["t", "x"], ["y"], {});
  addModule(doc, [], "draft", "add", [], [], {});
  return doc;
}

test("grouping moves selected modules and infers inputs, outputs and private variables", () => {
  const doc = exampleDoc();
  const before = JSON.parse(JSON.stringify(doc));
  const next = groupModulesIntoSubgraph(doc, [], ["scale", "join"], "block");
  assert.notEqual(next, doc);
  assert.deepEqual(doc, before, "the input document must not be mutated");

  const root = getScope(next, []);
  assert.deepEqual(Object.keys(root.variables).sort(), ["gain", "x", "y"]);
  assert.deepEqual(Object.keys(root.modules), ["block"]);
  const block = root.modules.block;
  assert.deepEqual(Object.keys(block).sort(), ["modules", "variables"]);
  assert.deepEqual(Object.keys(block.variables), ["scaled"]);
  assert.deepEqual(block.variables.scaled, { dtype: "float32" });
  assert.equal(Object.hasOwn(block.variables.scaled, "shape"), false);
  assert.deepEqual(Object.keys(block.modules), ["scale", "join"]);
  assert.deepEqual(block.modules.scale, getScope(doc, []).modules.scale);
  assert.deepEqual(block.modules.join, getScope(doc, []).modules.join);
  assert.deepEqual(root.variables.x.shape, ["B", "N"]);
});

test("grouping rejects fan-out when an outside module reads a private variable", () => {
  const doc = fanoutDoc();
  const before = JSON.stringify(doc);
  let message = "";
  assert.throws(
    () => groupModulesIntoSubgraph(doc, [], ["a", "b"], "block"),
    (error) => { message = error.message; return true; },
  );
  assert.match(message, /top/);
  assert.match(message, /"t"/);
  assert.match(message, /"c"/);
  assert.match(message, /选入/);
  assert.equal(JSON.stringify(doc), before, "a rejected grouping must not mutate");

  const next = groupModulesIntoSubgraph(doc, [], ["a", "b", "c"], "block");
  const root = getScope(next, []);
  assert.deepEqual(Object.keys(root.variables).sort(), ["x", "y", "z"]);
  assert.deepEqual(Object.keys(root.modules), ["block"]);
  assert.deepEqual(root.modules.block.variables, { t: { dtype: "float32" } });
  assert.deepEqual(Object.keys(root.modules.block.modules), ["a", "b", "c"]);
  assert.equal(JSON.stringify(doc), before, "grouping never mutates its input");
});

test("grouping rejects a private declaration inherited from an outer scope", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "q", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "outer");
  addModule(doc, ["outer"], "a", "add", ["x", "x"], ["q"], {});
  addModule(doc, ["outer"], "b", "mul", ["q", "x"], ["y"], {});
  const before = JSON.stringify(doc);
  let message = "";
  assert.throws(
    () => groupModulesIntoSubgraph(doc, ["outer"], ["a", "b"], "inner"),
    (error) => { message = error.message; return true; },
  );
  assert.match(message, /top › outer/);
  assert.match(message, /"q"/);
  assert.match(message, /外层|当前作用域/);
  assert.equal(JSON.stringify(doc), before);

  // Once the scope declares q itself, the same grouping can privatize it.
  const declared = JSON.parse(JSON.stringify(doc));
  addVariable(declared, ["outer"], "q", { dtype: "float32" });
  const next = groupModulesIntoSubgraph(declared, ["outer"], ["a", "b"], "inner");
  const outer = getScope(next, ["outer"]);
  assert.deepEqual(Object.keys(outer.modules), ["inner"]);
  assert.deepEqual(outer.modules.inner.variables, { q: { dtype: "float32" } });
  assert.deepEqual(outer.variables, {});
  assert.deepEqual(Object.keys(getScope(next, []).variables).sort(), ["q", "x", "y"]);
});

test("grouping rejects a private declaration still referenced by a descendant scope", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "t", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "a", "add", ["x", "x"], ["t"], {});
  addModule(doc, [], "b", "mul", ["t", "x"], ["y"], {});
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "probe", "add", ["t", "t"], [], {});
  const before = JSON.stringify(doc);
  let message = "";
  assert.throws(
    () => groupModulesIntoSubgraph(doc, [], ["a", "b"], "group"),
    (error) => { message = error.message; return true; },
  );
  assert.match(message, /top/);
  assert.match(message, /block/);
  assert.match(message, /"t"/);
  assert.equal(JSON.stringify(doc), before);
});

test("grouping allows a private declaration shadowed inside a descendant scope", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "t", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "a", "add", ["x", "x"], ["t"], {});
  addModule(doc, [], "b", "mul", ["t", "x"], ["y"], {});
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "probe", "add", ["t", "t"], [], {});
  addVariable(doc, ["block"], "t", { dtype: "float32" });

  const next = groupModulesIntoSubgraph(doc, [], ["a", "b"], "group");
  const root = getScope(next, []);
  assert.deepEqual(root.modules.group.variables, { t: { dtype: "float32" } });
  assert.deepEqual(getScope(next, ["block"]).variables, { t: { dtype: "float32" } });
  assert.deepEqual(getScope(next, ["block"]).modules.probe, {
    op: "add", inputs: ["t", "t"], outputs: [],
  });
});

test("grouping rejects subgraphs, unknown names, empty selection and name collisions without mutating", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "a", "add", ["x", "x"], ["y"], {});
  addModule(doc, [], "b", "mul", ["y", "y"], [], {});
  addSubgraph(doc, [], "sq");
  const before = JSON.stringify(doc);
  const cases = [
    { names: [], name: "block", pattern: /至少|未选|空/, mentions: [] },
    { names: ["sq"], name: "block", pattern: /子图|不是模块/, mentions: ["sq"] },
    { names: ["missing"], name: "block", pattern: /不存在/, mentions: ["missing"] },
    { names: ["a", "a"], name: "block", pattern: /重复/, mentions: ["a"] },
    { names: ["a"], name: "b", pattern: /已存在/, mentions: ["b"] },
    { names: ["a"], name: "sq", pattern: /已存在/, mentions: ["sq"] },
    { names: ["a"], name: "  ", pattern: /名称/, mentions: [] },
  ];
  for (const item of cases) {
    let message = "";
    assert.throws(
      () => groupModulesIntoSubgraph(doc, [], item.names, item.name),
      (error) => { message = error.message; return true; },
      JSON.stringify(item),
    );
    assert.match(message, /top/);
    assert.match(message, item.pattern);
    for (const mention of item.mentions) {
      assert.ok(message.includes(mention), message);
    }
    assert.equal(JSON.stringify(doc), before);
  }
});

test("grouping refuses drafts while allowing the same selection once real", () => {
  const doc = draftGroupDoc();
  const before = JSON.stringify(doc);
  let message = "";
  assert.throws(
    () => groupModulesIntoSubgraph(doc, [], ["a", "b", "draft"], "block", ["draft"]),
    (error) => { message = error.message; return true; },
  );
  assert.match(message, /草稿/);
  assert.match(message, /"draft"/);
  assert.match(message, /连线/);
  assert.equal(JSON.stringify(doc), before);

  // Four arguments skip the draft guard; the draft has no ports and stays put.
  const withoutList = groupModulesIntoSubgraph(doc, [], ["a", "b"], "block");
  assert.deepEqual(Object.keys(getScope(withoutList, []).modules).sort(), ["block", "draft"]);
  assert.deepEqual(getScope(withoutList, []).modules.block.variables, { t: { dtype: "float32" } });
  assert.equal(JSON.stringify(doc), before);

  // Passing the draft list while selecting only real modules also succeeds.
  const withList = groupModulesIntoSubgraph(doc, [], ["a", "b"], "block", ["draft"]);
  assert.deepEqual(Object.keys(getScope(withList, []).modules).sort(), ["block", "draft"]);
});

test("grouping preserves module order, all fields and declared shapes verbatim", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32", shape: ["B", 2] });
  addVariable(doc, [], "t", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32", shape: ["B", 2] });
  addVariable(doc, [], "z", { dtype: "float32", shape: ["B"] });
  addVariable(doc, [], "w", { dtype: "int32" });
  addModule(doc, [], "m1", "add", ["x", "x"], ["t"], { alpha: 1, flag: true, nested: { k: [1, 2] } });
  addModule(doc, [], "m2", "mul", ["t", "x"], ["y"], { axis: 2, tags: ["a"] });
  addModule(doc, [], "m3", "add", ["x", "x"], ["z"], {});
  addModule(doc, [], "m4", "mul", ["z", "z"], ["w"], {});
  const original = JSON.parse(JSON.stringify(doc));

  const next = groupModulesIntoSubgraph(doc, [], ["m4", "m2", "m1"], "block");
  assert.deepEqual(doc, original);
  const root = getScope(next, []);
  assert.deepEqual(Object.keys(root.modules), ["m3", "block"]);
  assert.deepEqual(root.modules.m3, original.modules.m3);
  const block = root.modules.block;
  assert.deepEqual(Object.keys(block).sort(), ["modules", "variables"]);
  assert.deepEqual(Object.keys(block.modules), ["m1", "m2", "m4"]);
  for (const name of ["m1", "m2", "m4"]) {
    assert.deepEqual(block.modules[name], original.modules[name]);
  }
  assert.deepEqual(Object.keys(block.variables), ["t"]);
  assert.deepEqual(block.variables.t, { dtype: "float32" });
  assert.equal(Object.hasOwn(block.variables.t, "shape"), false);
  assert.deepEqual(Object.keys(root.variables).sort(), ["w", "x", "y", "z"]);
  assert.deepEqual(root.variables.x, original.variables.x);
  assert.deepEqual(root.variables.y, original.variables.y);
  assert.deepEqual(root.variables.z, original.variables.z);
  assert.deepEqual(root.variables.w, original.variables.w);
});

test("grouping allows a cross-boundary output and a shared input", () => {
  const doc = exampleDoc();
  const before = JSON.stringify(doc);

  const solo = groupModulesIntoSubgraph(doc, [], ["scale"], "solo");
  assert.equal(JSON.stringify(doc), before);
  let root = getScope(solo, []);
  assert.deepEqual(root.modules.solo.variables, {});
  assert.deepEqual(Object.keys(root.modules.solo.modules), ["scale"]);
  assert.deepEqual(Object.keys(root.modules.solo).sort(), ["modules", "variables"]);
  assert.deepEqual(Object.keys(root.modules), ["join", "solo"]);
  assert.ok(Object.hasOwn(root.variables, "scaled"));
  assert.deepEqual(root.modules.join, getScope(doc, []).modules.join);

  const reader = groupModulesIntoSubgraph(doc, [], ["join"], "reader");
  root = getScope(reader, []);
  assert.deepEqual(root.modules.reader.variables, {});
  assert.deepEqual(Object.keys(root.modules.reader.modules), ["join"]);
  assert.deepEqual(Object.keys(root.modules.reader).sort(), ["modules", "variables"]);
  assert.deepEqual(Object.keys(root.variables).sort(), ["gain", "scaled", "x", "y"]);
  assert.equal(JSON.stringify(doc), before);
});
