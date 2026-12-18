import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  emptyDoc,
  getScope,
  addVariable,
  addModule,
  addSubgraph,
  removeModule,
  removePort,
  removeVariable,
  setPort,
} from "../../src/vari_ai/app/static/doc.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_SOURCE = readFileSync(
  path.join(HERE, "../../src/vari_ai/app/static/app.mjs"),
  "utf8",
);

function snapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

test("deleting a leaf producer keeps its declared output and every reader unchanged", () => {
  const doc = emptyDoc();
  doc.notes = { author: "keep-me" };
  addVariable(doc, [], "x", { dtype: "float32", shape: ["B", 4], description: "input x" });
  addVariable(doc, [], "y", { dtype: "float32", shape: ["B", 4], description: "producer output" });
  addVariable(doc, [], "z", { dtype: "int32", description: "reader operand" });
  addVariable(doc, [], "a", { dtype: "float32", shape: ["B", 4], description: "reader a" });
  addVariable(doc, [], "b", { dtype: "float32", shape: ["B", 4], description: "reader b" });
  addVariable(doc, [], "c", { dtype: "float32", shape: ["B", 4], description: "reader c" });
  addModule(doc, [], "producer", "Scale", ["x"], ["y"], {
    gain: 2,
    axis: { $param: "axis" },
    params: { gain: { $param: "gain" } },
    metadata: { keep: ["nested", { value: 1 }] },
  });
  addModule(doc, [], "readerA", "Add", ["y", "y"], ["a"], {
    tags: ["duplicate-reader", "keep"],
    meta: { note: "reads y twice" },
  });
  addModule(doc, [], "readerB", "Mul", ["y", "z"], ["b"], {
    tags: ["second-reader"],
    params: { bias: { $param: "bias" } },
  });
  addModule(doc, [], "readerC", "Add", ["y"], ["c"], {
    meta: { note: "third reader" },
  });
  const scope = getScope(doc, []);
  const readerA = scope.modules.readerA;
  const readerAInputs = readerA.inputs;
  const readerB = scope.modules.readerB;
  const readerC = scope.modules.readerC;
  const expected = snapshot(doc);
  delete expected.modules.producer;

  removeModule(doc, [], "producer");

  assert.deepEqual(doc, expected);
  assert.equal(Object.hasOwn(scope.modules, "producer"), false);
  assert.equal(scope.modules.readerA, readerA);
  assert.equal(scope.modules.readerA.inputs, readerAInputs);
  assert.equal(scope.modules.readerB, readerB);
  assert.equal(scope.modules.readerC, readerC);
  assert.deepEqual(scope.modules.readerA.inputs, ["y", "y"]);
  assert.deepEqual(scope.modules.readerB.inputs, ["y", "z"]);
  assert.deepEqual(scope.modules.readerC.inputs, ["y"]);
  assert.deepEqual(scope.variables.y, {
    dtype: "float32",
    shape: ["B", 4],
    description: "producer output",
  });
  assert.equal(Object.hasOwn(scope.variables, "y"), true);
});

test("deleting a root producer keeps inherited readers nested at every depth", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32", shape: ["B"], description: "root output" });
  addModule(doc, [], "producer", "Scale", ["x"], ["y"], { metadata: { level: "root" } });
  addModule(doc, [], "rootReader", "Add", ["y", "y"], [], { tags: ["root"] });
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "childReader", "Mul", ["y"], [], { meta: { level: "child" } });
  addSubgraph(doc, ["block"], "deep");
  addModule(doc, ["block", "deep"], "grandchildReader", "Add", ["y", "y"], [], { meta: { level: "deep" } });
  addVariable(doc, ["block"], "local", { dtype: "float32", description: "stay" });
  const block = getScope(doc, ["block"]);
  const expected = snapshot(doc);
  delete expected.modules.producer;

  removeModule(doc, [], "producer");

  assert.deepEqual(doc, expected);
  assert.deepEqual(getScope(doc, []).modules.rootReader.inputs, ["y", "y"]);
  assert.deepEqual(block.modules.childReader.inputs, ["y"]);
  assert.deepEqual(getScope(doc, ["block", "deep"]).modules.grandchildReader.inputs, ["y", "y"]);
  assert.deepEqual(getScope(doc, []).variables.y, {
    dtype: "float32",
    shape: ["B"],
    description: "root output",
  });
});

test("deleting a nested leaf producer leaves its local declaration and nested readers intact", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "root", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  getScope(doc, ["block"]).metadata = { keep: ["scope-meta"] };
  addVariable(doc, ["block"], "inner_in", { dtype: "float32" });
  addVariable(doc, ["block"], "inner_out", {
    dtype: "float32",
    shape: ["B", 8],
    description: "nested output",
  });
  addModule(doc, ["block"], "innerProducer", "Scale", ["inner_in", "root"], ["inner_out"], {
    params: { gain: { $param: "gain" } },
    note: "producer meta",
  });
  addModule(doc, ["block"], "sameScopeReader", "Add", ["inner_out", "inner_out", "root"], [], {
    tags: ["same-scope"],
    meta: { keep: [1, 2, 3] },
  });
  addSubgraph(doc, ["block"], "deep");
  addVariable(doc, ["block", "deep"], "deepLocal", { dtype: "float32", description: "deep local" });
  addModule(doc, ["block", "deep"], "deepReader", "Mul", ["inner_out", "deepLocal", "inner_out"], [], {
    note: "deep reader",
    metadata: { nested: { keep: true } },
  });
  addSubgraph(doc, [], "other");
  addVariable(doc, ["other"], "inner_out", { dtype: "int32", description: "shadowed elsewhere" });
  addModule(doc, ["other"], "otherReader", "Add", ["inner_out"], [], { tags: ["other"] });
  const block = getScope(doc, ["block"]);
  const expected = snapshot(doc);
  delete expected.modules.block.modules.innerProducer;

  removeModule(doc, ["block"], "innerProducer");

  assert.deepEqual(doc, expected);
  assert.equal(Object.hasOwn(block.modules, "innerProducer"), false);
  assert.deepEqual(block.variables.inner_out, {
    dtype: "float32",
    shape: ["B", 8],
    description: "nested output",
  });
  assert.deepEqual(block.metadata, { keep: ["scope-meta"] });
  assert.deepEqual(block.modules.sameScopeReader.inputs, ["inner_out", "inner_out", "root"]);
  assert.deepEqual(getScope(doc, ["block", "deep"]).modules.deepReader.inputs, [
    "inner_out",
    "deepLocal",
    "inner_out",
  ]);
  assert.deepEqual(getScope(doc, ["other"]).variables.inner_out, {
    dtype: "int32",
    description: "shadowed elsewhere",
  });
  assert.deepEqual(getScope(doc, ["other"]).modules.otherReader.inputs, ["inner_out"]);
});

test("deleting a readerless leaf still keeps its declared outputs", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "constant", {
    dtype: "float32",
    shape: [2],
    description: "standalone declaration",
  });
  addModule(doc, [], "source", "Constant", [], ["constant"], { value: 3 });
  removeModule(doc, [], "source");
  assert.deepEqual(doc.variables.constant, {
    dtype: "float32",
    shape: [2],
    description: "standalone declaration",
  });
  assert.deepEqual(Object.keys(doc.modules), []);
});

test("readers still protect variable deletion and single-port removal after producer deletion", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addModule(doc, [], "producer", "Scale", ["x"], ["y"], {});
  addModule(doc, [], "reader", "Add", ["y", "y", "z"], [], {});
  const scope = getScope(doc, []);
  assert.throws(() => removePort(doc, [], "producer", "outputs", 0), /仍被模块 "reader".*读取/);
  assert.throws(() => removeVariable(doc, [], "y"), /仍被模块 "producer".*outputs 端口/);
  assert.throws(() => removeModule(doc, [], "missing"), /模块 "missing" 不存在/);
  removeModule(doc, [], "producer");
  assert.deepEqual(scope.modules.reader.inputs, ["y", "y", "z"]);
  assert.deepEqual(scope.variables.y, { dtype: "float32" });
  assert.throws(() => removeVariable(doc, [], "y"), /仍被模块 "reader".*inputs 端口/);
  // Rewiring still changes only the addressed port; every other reader entry stays.
  setPort(doc, [], "reader", "inputs", 0, "x");
  assert.deepEqual(scope.modules.reader.inputs, ["x", "y", "z"]);
  assert.throws(() => removeVariable(doc, [], "y"), /仍被模块 "reader".*inputs 端口/);
});

function appFunctionBody(source, name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, "function " + name + " must exist in app.mjs");
  const end = /\r?\n\}\r?\n/.exec(source.slice(start));
  assert.ok(end, "function " + name + " must have a top-level closing brace");
  return source.slice(start, start + end.index + end[0].length);
}

test("right-click port removal hint distinguishes port deletion from operator deletion", () => {
  const removePortAt = appFunctionBody(APP_SOURCE, "removePortAt");
  const required = "右键仅移除端口。要删除整个算子，请单击算子框后按 Delete 或点『删除节点』，变量和下游连接会保留。";
  const hint = removePortAt.match(/const readerHint =[^;]+;/);
  assert.ok(hint, "removePortAt should define a readerHint for rejected output removal");
  assert.ok(hint[0].includes(required), "the readerHint must carry the exact right-click vs Delete message");
  assert.match(hint[0], /target\.kind === "outputs"/);
  assert.match(hint[0], /仍被模块|读取/);
  assert.match(removePortAt, /const message = messageOf\(error\);/);
  assert.match(removePortAt, /renderErrors\(\[issue\("", message \+ readerHint\)\]\)/);
});
