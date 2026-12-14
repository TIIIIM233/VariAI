import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyDoc, getScope, visibleVariables, addVariable, setVariable, removeVariable,
  addModule, addSubgraph, removeModule, setModuleField, isSubgraph, scopeLabel,
  parseShapeInput, formatShape,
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
