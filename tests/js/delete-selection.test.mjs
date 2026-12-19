import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyDoc,
  getScope,
  addVariable,
  addModule,
  addSubgraph,
  isSubgraph,
  removeSelection,
  removeVariable,
} from "../../src/vari_ai/app/static/doc.mjs";

// Focused, fully synthetic tests for atomic multi-selection deletion.
// Every document is built in memory from emptyDoc(); no files or services.
const clone = (value) => JSON.parse(JSON.stringify(value));
const scopeAt = (doc, path) => getScope(doc, path);
const sel = (kind, name, path = []) => ({ kind, name, path: [...path] });

test("batch deletes selected modules, subgraphs and variables, returning the same doc", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addVariable(doc, [], "w", { dtype: "float32" });
  addModule(doc, [], "leaf", "Add", ["x"], [], {});
  addSubgraph(doc, [], "group");

  const result = removeSelection(doc, [], [
    sel("module", "leaf"),
    sel("subgraph", "group"),
    sel("variable", "z"),
  ]);

  assert.equal(result, doc);
  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.modules, "leaf"), false);
  assert.equal(Object.hasOwn(s.modules, "group"), false);
  assert.equal(Object.hasOwn(s.variables, "z"), false);
  // Unselected variables and the leaf reader's own input declaration stay.
  assert.equal(Object.hasOwn(s.variables, "x"), true);
  assert.equal(Object.hasOwn(s.variables, "w"), true);
});

test("modules are removed before variables, so a selected producer and its output delete together", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "producer", "Scale", ["x"], ["y"], {});

  // Items are deliberately listed variable-first: the doc layer must order
  // module/subgraph deletion before local variable deletion regardless.
  const result = removeSelection(doc, [], [
    sel("variable", "y"),
    sel("module", "producer"),
  ]);

  assert.equal(result, doc);
  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.modules, "producer"), false);
  assert.equal(Object.hasOwn(s.variables, "y"), false);
  assert.equal(Object.hasOwn(s.variables, "x"), true);
});

test("a variable still read by an unselected remaining module blocks the whole batch atomically", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "producer", "Scale", ["x"], ["y"], {});
  addModule(doc, [], "reader", "Add", ["y"], [], {});
  const before = clone(doc);

  assert.throws(
    () => removeSelection(doc, [], [sel("module", "producer"), sel("variable", "y")]),
    /仍被模块 "reader"/,
  );

  // Producer deletion was staged but never committed; nothing changed.
  assert.deepEqual(doc, before);
  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.modules, "producer"), true);
  assert.equal(Object.hasOwn(s.modules, "reader"), true);
  assert.equal(Object.hasOwn(s.variables, "y"), true);
});

test("a remaining descendant scope reading the variable blocks deletion", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "childReader", "Add", ["y"], [], {});
  const before = clone(doc);

  assert.throws(
    () => removeSelection(doc, [], [sel("variable", "y")]),
    /仍被模块 "childReader"/,
  );

  assert.deepEqual(doc, before);
  assert.equal(Object.hasOwn(scopeAt(doc, []).variables, "y"), true);
  assert.equal(Object.hasOwn(scopeAt(doc, []).modules, "block"), true);
});

test("deleting the selected containing subgraph removes its descendant readers and unblocks its variable", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "childReader", "Add", ["y"], [], {});

  const result = removeSelection(doc, [], [
    sel("subgraph", "block"),
    sel("variable", "y"),
  ]);

  assert.equal(result, doc);
  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.modules, "block"), false);
  assert.equal(Object.hasOwn(s.variables, "y"), false);
});

test("nested scope: an inherited outer variable is protected and only the current scope is deleted", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "inner", { dtype: "float32" });
  addModule(doc, ["block"], "reader", "Add", ["inner"], [], {});
  const before = clone(doc);

  // x is declared at root, not in block: removeVariable/localVariable refuses it.
  assert.throws(
    () => removeSelection(doc, ["block"], [sel("variable", "x", ["block"])]),
    /变量 "x" 不存在/,
  );
  assert.deepEqual(doc, before);
  assert.equal(Object.hasOwn(scopeAt(doc, []).variables, "x"), true);

  // Local block module + local variable delete together, confined to block.
  const result = removeSelection(doc, ["block"], [
    sel("module", "reader", ["block"]),
    sel("variable", "inner", ["block"]),
  ]);
  assert.equal(result, doc);
  const block = scopeAt(doc, ["block"]);
  assert.deepEqual(Object.keys(block.modules), []);
  assert.deepEqual(Object.keys(block.variables), []);
  // The block node itself and root data are untouched.
  assert.equal(Object.hasOwn(scopeAt(doc, []).modules, "block"), true);
  assert.equal(Object.hasOwn(scopeAt(doc, []).variables, "x"), true);
});

test("same-name module and variable are independent dictionaries", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "foo", { dtype: "float32" });
  addModule(doc, [], "foo", "Op", [], [], {});

  removeSelection(doc, [], [sel("module", "foo")]);
  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.modules, "foo"), false);
  assert.equal(Object.hasOwn(s.variables, "foo"), true);
});

test("same-name variable alone deletes the variable, not the module", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "foo", { dtype: "float32" });
  // The module is named foo but has no port wired to variable foo, so the
  // module name itself is never a variable reference.
  addModule(doc, [], "foo", "Op", [], [], {});

  removeSelection(doc, [], [sel("variable", "foo")]);
  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.variables, "foo"), false);
  assert.equal(Object.hasOwn(s.modules, "foo"), true);
});

test("same-name module reading its same-name variable deletes both when co-selected", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "foo", { dtype: "float32" });
  addModule(doc, [], "foo", "Op", ["foo"], [], {});

  const result = removeSelection(doc, [], [
    sel("variable", "foo"),
    sel("module", "foo"),
  ]);
  assert.equal(result, doc);
  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.modules, "foo"), false);
  assert.equal(Object.hasOwn(s.variables, "foo"), false);
});

test("invalid selection input is rejected before any change", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  const before = clone(doc);

  assert.throws(() => removeSelection(doc, [], null), /数组/);
  assert.throws(() => removeSelection(doc, [], [null]), /对象/);
  assert.throws(() => removeSelection(doc, [], [sel("bogus", "x")]), /subgraph/);
  assert.throws(() => removeSelection(doc, [], [{ kind: "module", name: "", path: [] }]), /名称/);
  assert.throws(() => removeSelection(doc, [], [{ kind: "module", name: "a" }]), /路径/);
  assert.deepEqual(doc, before);
});

test("a missing selected module aborts the batch and keeps valid selections", () => {
  const doc = emptyDoc();
  addModule(doc, [], "a", "Op", [], [], {});
  const before = clone(doc);

  assert.throws(
    () => removeSelection(doc, [], [sel("module", "a"), sel("module", "ghost")]),
    /模块 "ghost" 不存在/,
  );
  assert.deepEqual(doc, before);
  assert.equal(Object.hasOwn(scopeAt(doc, []).modules, "a"), true);
});

test("a missing selected variable aborts and leaves the doc unchanged", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  const before = clone(doc);

  assert.throws(
    () => removeSelection(doc, [], [sel("variable", "ghost")]),
    /变量 "ghost" 不存在/,
  );
  assert.deepEqual(doc, before);
  assert.equal(Object.hasOwn(scopeAt(doc, []).variables, "x"), true);
});

test("a stale current scope path aborts before deletion", () => {
  const doc = emptyDoc();
  addModule(doc, [], "a", "Op", [], [], {});
  const before = clone(doc);

  assert.throws(
    () => removeSelection(doc, ["deleted"], [sel("module", "a", ["deleted"])]),
    /作用域 "deleted" 不存在/,
  );
  assert.deepEqual(doc, before);
  assert.equal(Object.hasOwn(scopeAt(doc, []).modules, "a"), true);
});

test("an item from another scope layer is refused and changes nothing", () => {
  const doc = emptyDoc();
  addModule(doc, [], "a", "Op", [], [], {});
  const before = clone(doc);

  // Current scope is root [] but the item claims to live under ["block"].
  assert.throws(
    () => removeSelection(doc, [], [sel("module", "a", ["block"])]),
    /其他作用域/,
  );
  assert.deepEqual(doc, before);
  assert.equal(Object.hasOwn(scopeAt(doc, []).modules, "a"), true);
});

test("deleting one selected module keeps unselected readers, variables and modules", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "producer", "Scale", ["x"], ["y"], {});
  addModule(doc, [], "reader", "Add", ["y"], [], {});
  addModule(doc, [], "keep", "Op", ["x"], [], {});

  removeSelection(doc, [], [sel("module", "producer")]);

  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.modules, "producer"), false);
  assert.equal(Object.hasOwn(s.modules, "reader"), true);
  assert.equal(Object.hasOwn(s.modules, "keep"), true);
  assert.deepEqual(s.modules.reader.inputs, ["y"]);
  assert.equal(Object.hasOwn(s.variables, "x"), true);
  assert.equal(Object.hasOwn(s.variables, "y"), true);
});

test("a stale module selection that is now a subgraph aborts the batch and keeps the subtree", () => {
  const doc = emptyDoc();
  addSubgraph(doc, [], "g");
  addVariable(doc, ["g"], "inner", { dtype: "float32" });
  addModule(doc, ["g"], "child", "Add", ["inner"], [], {});
  addModule(doc, [], "keep", "Op", [], [], {});
  const before = clone(doc);

  // keep is staged first; the stale "module" g is actually a subgraph, so the
  // mismatch aborts before commit and the staged keep deletion is rolled back.
  assert.throws(
    () => removeSelection(doc, [], [sel("module", "keep"), sel("module", "g")]),
    /是子图，不是模块/,
  );
  assert.deepEqual(doc, before);
  const root = scopeAt(doc, []);
  assert.equal(Object.hasOwn(root.modules, "g"), true);
  assert.equal(isSubgraph(root.modules.g), true);
  assert.equal(Object.hasOwn(root.modules, "keep"), true);
  assert.equal(Object.hasOwn(scopeAt(doc, ["g"]).modules, "child"), true);
  assert.equal(Object.hasOwn(scopeAt(doc, ["g"]).variables, "inner"), true);
});

test("a stale subgraph selection that is now a leaf module aborts the whole batch", () => {
  const doc = emptyDoc();
  addModule(doc, [], "m", "Op", [], [], {});
  addModule(doc, [], "keep", "Op", [], [], {});
  const before = clone(doc);

  assert.throws(
    () => removeSelection(doc, [], [sel("module", "keep"), sel("subgraph", "m")]),
    /是模块，不是子图/,
  );
  assert.deepEqual(doc, before);
  const root = scopeAt(doc, []);
  assert.equal(Object.hasOwn(root.modules, "m"), true);
  assert.equal(isSubgraph(root.modules.m), false);
  assert.equal(Object.hasOwn(root.modules, "keep"), true);
});

test("single removeVariable shares the batch local and reference guards", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "reader", "Add", ["y"], [], {});

  assert.throws(() => removeVariable(doc, [], "y"), /仍被模块 "reader"/);
  assert.equal(Object.hasOwn(scopeAt(doc, []).variables, "y"), true);

  removeVariable(doc, [], "x");
  const s = scopeAt(doc, []);
  assert.equal(Object.hasOwn(s.variables, "x"), false);
  assert.equal(Object.hasOwn(s.variables, "y"), true);
  assert.equal(Object.hasOwn(s.modules, "reader"), true);
});
