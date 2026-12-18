import test from "node:test";
import assert from "node:assert/strict";

import {
  emptyDoc,
  getScope,
  addVariable,
  addModule,
  addSubgraph,
  setPort,
  removePort,
  portUsers,
} from "../../src/vari_ai/app/static/doc.mjs";

function snapshot(value) {
  return JSON.parse(JSON.stringify(value));
}

// Root y is written by rootWriter and read by rootReader, a same-layer reader,
// a grandchild reader, a sibling-branch reader, and a private same-name scope.
function layeredDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "rootWriter", "scale", ["x"], ["y"], {});
  addModule(doc, [], "rootReader", "add", ["y", "y"], [], {});
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "blockReader", "add", ["y"], [], {});
  addSubgraph(doc, ["block"], "deep");
  addModule(doc, ["block", "deep"], "deepReader", "add", ["y"], [], {});
  addSubgraph(doc, [], "other");
  addModule(doc, ["other"], "otherReader", "add", ["y"], [], {});
  addSubgraph(doc, [], "shadow");
  addVariable(doc, ["shadow"], "y", { dtype: "int32" });
  addModule(doc, ["shadow"], "shadowWriter", "scale", [], ["y"], {});
  addModule(doc, ["shadow"], "shadowReader", "add", ["y"], [], {});
  addSubgraph(doc, ["shadow"], "inner");
  addModule(doc, ["shadow", "inner"], "shadowInnerReader", "add", ["y"], [], {});
  return doc;
}

test("portUsers lists same-scope leaf modules once by plain name", () => {
  const doc = layeredDoc();
  const users = portUsers(doc, [], "y");
  assert.deepEqual(users, {
    readers: [
      "rootReader",
      "top › block › blockReader",
      "top › block › deep › deepReader",
      "top › other › otherReader",
    ],
    writers: ["rootWriter"],
  });
  // The subgraph node "shadow" is not a leaf, and its private y shadows root y,
  // so neither it nor anything under it is reported for the root declaration.
  assert.equal(users.readers.includes("shadow"), false);
  assert.equal(users.writers.includes("shadow"), false);
  assert.equal(users.readers.some((name) => name.includes("shadow")), false);
  assert.equal(users.writers.some((name) => name.includes("shadow")), false);
});

test("portUsers keeps distinct leaves whose display labels collide", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "y", { dtype: "float32" });
  // A same-layer name may literally match another path's located label; the two
  // leaf modules are still different readers and must both be counted.
  addModule(doc, [], "top › block › reader", "add", ["y"], [], {});
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "reader", "add", ["y"], [], {});
  const users = portUsers(doc, [], "y");
  assert.equal(users.readers.length, 2);
  assert.deepEqual(users.readers, ["top › block › reader", "top › block › reader"]);
});

test("portUsers reports ancestor, sibling and descendant users relative to a nested path", () => {
  const doc = layeredDoc();
  assert.deepEqual(portUsers(doc, ["block"], "y"), {
    readers: [
      "top › rootReader",
      "blockReader",
      "top › block › deep › deepReader",
      "top › other › otherReader",
    ],
    writers: ["top › rootWriter"],
  });
  // Calling from inside the shadowing scope resolves only its private y.
  assert.deepEqual(portUsers(doc, ["shadow"], "y"), {
    readers: ["shadowReader", "top › shadow › inner › shadowInnerReader"],
    writers: ["shadowWriter"],
  });
  // The scope itself is an ancestor when asking from its child scope.
  assert.deepEqual(portUsers(doc, ["shadow", "inner"], "y"), {
    readers: ["top › shadow › shadowReader", "shadowInnerReader"],
    writers: ["top › shadow › shadowWriter"],
  });
});

test("portUsers reports no users for an undeclared variable and rejects a missing scope", () => {
  const doc = layeredDoc();
  assert.deepEqual(portUsers(doc, ["block"], "missing"), { readers: [], writers: [] });
  assert.throws(() => portUsers(doc, ["missing"], "y"), /不存在/);
});

function producerDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "solo", { dtype: "float32" });
  addVariable(doc, [], "fresh", { dtype: "float32" });
  addModule(doc, [], "producer", "scale", ["x"], ["y", "solo"], {});
  addModule(doc, [], "localReader", "add", ["y"], [], {});
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "nestedReader", "add", ["y"], [], {});
  addSubgraph(doc, [], "other");
  addModule(doc, ["other"], "otherReader", "add", ["y"], [], {});
  addSubgraph(doc, [], "shadow");
  addVariable(doc, ["shadow"], "solo", { dtype: "int32" });
  addModule(doc, ["shadow"], "shadowReader", "add", ["solo"], [], {});
  return doc;
}

test("removePort refuses an output still read in another scope and ignores shadowed readers", () => {
  const doc = producerDoc();
  const before = snapshot(doc);
  assert.throws(
    () => removePort(doc, [], "producer", "outputs", 0),
    (error) => {
      assert.match(error.message, /仍被模块/);
      assert.match(error.message, /读取/);
      assert.match(error.message, /"localReader"/);
      assert.match(error.message, /"top › block › nestedReader"/);
      assert.match(error.message, /"top › other › otherReader"/);
      return true;
    },
  );
  assert.deepEqual(doc, before);
  // "solo" is only read by shadow's private declaration, which does not resolve
  // to the root variable, so removing that output is allowed.
  removePort(doc, [], "producer", "outputs", 1);
  assert.deepEqual(getScope(doc, []).modules.producer.outputs, ["y"]);
  assert.deepEqual(getScope(doc, ["shadow"]).modules.shadowReader.inputs, ["solo"]);
});

test("setPort refuses replacing an output whose old variable still has readers", () => {
  const doc = producerDoc();
  const before = snapshot(doc);
  assert.throws(
    () => setPort(doc, [], "producer", "outputs", 0, "fresh"),
    (error) => {
      assert.match(error.message, /仍被模块/);
      assert.match(error.message, /读取/);
      assert.match(error.message, /"localReader"/);
      assert.match(error.message, /"top › block › nestedReader"/);
      return true;
    },
  );
  assert.deepEqual(doc, before);
});

test("setPort allows replacing an output whose same-name readers are shadowed", () => {
  const doc = producerDoc();
  setPort(doc, [], "producer", "outputs", 1, "fresh");
  assert.deepEqual(getScope(doc, []).modules.producer.outputs, ["y", "fresh"]);
  assert.deepEqual(getScope(doc, ["shadow"]).modules.shadowReader.inputs, ["solo"]);
});

test("setPort refuses a second writer for a variable, across layers and on append", () => {
  const same = emptyDoc();
  addVariable(same, [], "x", { dtype: "float32" });
  addVariable(same, [], "y", { dtype: "float32" });
  addVariable(same, [], "z", { dtype: "float32" });
  addModule(same, [], "writerA", "scale", ["x"], ["y"], {});
  addModule(same, [], "writerB", "scale", ["x"], ["z"], {});
  const sameBefore = snapshot(same);
  assert.throws(
    () => setPort(same, [], "writerA", "outputs", 0, "z"),
    /已有写入者.*writerB.*不能重复写入/,
  );
  assert.deepEqual(same, sameBefore);

  const layered = emptyDoc();
  addVariable(layered, [], "y", { dtype: "float32" });
  addVariable(layered, [], "z", { dtype: "float32" });
  addModule(layered, [], "rootWriter", "scale", [], ["z"], {});
  addSubgraph(layered, [], "block");
  addModule(layered, ["block"], "blockWriter", "scale", [], ["y"], {});
  const layeredBefore = snapshot(layered);
  assert.throws(
    () => setPort(layered, ["block"], "blockWriter", "outputs", 0, "z"),
    (error) => {
      assert.match(error.message, /已有写入者/);
      assert.match(error.message, /"top › rootWriter"/);
      assert.match(error.message, /重复写/);
      return true;
    },
  );
  assert.deepEqual(layered, layeredBefore);

  const append = emptyDoc();
  addVariable(append, [], "x", { dtype: "float32" });
  addVariable(append, [], "y", { dtype: "float32" });
  addModule(append, [], "writer", "scale", ["x"], ["y"], {});
  addModule(append, [], "target", "scale", ["x"], [], {});
  const appendBefore = snapshot(append);
  assert.throws(
    () => setPort(append, [], "target", "outputs", 0, "y"),
    /已有写入者.*writer.*不能重复写入/,
  );
  assert.deepEqual(append, appendBefore);
});

test("setPort keeps same-value no-ops and allows legal replacement or input rewire", () => {
  const doc = producerDoc();
  const before = snapshot(doc);
  const producer = getScope(doc, []).modules.producer;
  const outputs = producer.outputs;
  assert.equal(setPort(doc, [], "producer", "outputs", 0, "y"), doc);
  assert.equal(producer.outputs, outputs);
  assert.deepEqual(doc, before);

  const legal = emptyDoc();
  addVariable(legal, [], "x", { dtype: "float32" });
  addVariable(legal, [], "y", { dtype: "float32" });
  addVariable(legal, [], "z", { dtype: "float32" });
  addModule(legal, [], "writer", "scale", ["x"], ["y"], {});
  addModule(legal, [], "reader", "add", ["x"], [], {});
  setPort(legal, [], "writer", "outputs", 0, "z");
  assert.deepEqual(getScope(legal, []).modules.writer.outputs, ["z"]);
  // An input may read a variable that already has a writer: that is a reader,
  // not a duplicate writer, so the new output guard must not block it.
  setPort(legal, [], "reader", "inputs", 0, "z");
  assert.deepEqual(getScope(legal, []).modules.reader.inputs, ["z"]);
});

test("setPort transfer option bypasses only the new global checks", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "a", "scale", [], ["x"], {});
  addModule(doc, [], "b", "scale", [], ["y"], {});
  addModule(doc, [], "readX", "add", ["x"], [], {});
  addModule(doc, [], "readY", "add", ["y"], [], {});
  const before = snapshot(doc);
  assert.throws(() => setPort(doc, [], "a", "outputs", 0, "y"), /仍被模块|已有写入者/);
  assert.throws(
    () => setPort(doc, [], "a", "outputs", 0, "y", { transfer: false }),
    /仍被模块|已有写入者/,
  );
  assert.deepEqual(doc, before);

  setPort(doc, [], "a", "outputs", 0, "y", { transfer: true });
  setPort(doc, [], "b", "outputs", 0, "x", { transfer: true });
  assert.deepEqual(getScope(doc, []).modules.a.outputs, ["y"]);
  assert.deepEqual(getScope(doc, []).modules.b.outputs, ["x"]);
  assert.deepEqual(getScope(doc, []).modules.readX.inputs, ["x"]);
  assert.deepEqual(getScope(doc, []).modules.readY.inputs, ["y"]);
  const after = snapshot(doc);
  setPort(doc, [], "a", "outputs", 0, "y");
  assert.deepEqual(doc, after);
});

test("setPort transfer still enforces visibility, self-read and duplicate outputs", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addModule(doc, [], "m", "concat", ["x"], ["y", "z"], {});
  const before = snapshot(doc);
  assert.throws(() => setPort(doc, [], "m", "outputs", 0, "missing", { transfer: true }), /不可见/);
  assert.throws(() => setPort(doc, [], "m", "outputs", 0, "x", { transfer: true }), /同时是输入/);
  assert.throws(() => setPort(doc, [], "m", "outputs", 0, "z", { transfer: true }), /输出重复/);
  assert.deepEqual(doc, before);
});
