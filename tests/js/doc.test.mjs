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

test("shadowed names and module removal are guarded", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "x", { dtype: "int32" });
  assert.equal(visibleVariables(doc, ["block"]).x.dtype, "int32");
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "copy", "add", ["x", "x"], ["y"], {});
  addModule(doc, [], "read", "mul", ["y", "y"], [], {});
  assert.throws(() => removeModule(doc, [], "copy"));
  removeModule(doc, [], "read");
  removeModule(doc, [], "copy");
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
