import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  emptyDoc, addVariable, addModule, addSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import { edgeKey, planReconnect } from "../../src/vari_ai/app/static/edge-edit.mjs";
import {
  reconnectEdgeStyles, removePortStyles, wireEdgeStyles,
} from "../../src/vari_ai/app/static/edge-style-move.mjs";

const key = (path, module, kind, index, variable) => edgeKey(path, {
  module, kind, index, variable,
});

function baseDoc() {
  const doc = emptyDoc();
  for (const name of ["x", "y", "z"]) {
    addVariable(doc, [], name, { dtype: "float32" });
  }
  return doc;
}

function style(mode, points = []) {
  return { mode, points: points.map(([x, y]) => ({ x, y })) };
}

const rootKey = (moduleName, kind, index, variable) => key([], moduleName, kind, index, variable);

test("variable-end reconnect with duplicate inputs moves only the matched index style", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x"], [], {});
  const edge = { module: "m", kind: "inputs", index: 1, variable: "x" };
  const drop = { variable: "y" };
  const planned = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(planned);
  const first = style("curve", [[1, 2], [3, 4]]);
  const second = style("straight", [[5, 6]]);
  const styles = new Map([
    [rootKey("m", "inputs", 0, "x"), first],
    [rootKey("m", "inputs", 1, "x"), second],
  ]);
  const next = reconnectEdgeStyles(styles, [], edge, drop, planned.edge, doc);
  assert.ok(next instanceof Map);
  assert.notEqual(next, styles, "rebuilds a new Map");
  assert.equal(next.get(rootKey("m", "inputs", 0, "x")), first);
  assert.equal(next.get(rootKey("m", "inputs", 1, "y")), second);
  assert.equal(next.has(rootKey("m", "inputs", 1, "x")), false);
  assert.equal(next.size, 2);
  // The complete old Map remains intact for rollback on server rejection.
  assert.equal(styles.get(rootKey("m", "inputs", 0, "x")), first);
  assert.equal(styles.get(rootKey("m", "inputs", 1, "x")), second);
  assert.equal(styles.has(rootKey("m", "inputs", 1, "y")), false);
});

test("same-module swap exchanges both styles, using index identity for duplicate inputs", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x", "y"], [], {});
  const edge = { module: "m", kind: "inputs", index: 1, variable: "x" };
  const drop = { module: "m", kind: "inputs", index: 2, append: false };
  const planned = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(planned);
  assert.deepEqual(planned.doc.modules.m.inputs, ["x", "y", "x"]);
  const curve = style("curve", [[2, 3]]);
  const straight = style("straight", [[4, 5], [6, 7]]);
  const elbow = style("elbow", [[8, 9]]);
  const styles = new Map([
    [rootKey("m", "inputs", 0, "x"), curve],
    [rootKey("m", "inputs", 1, "x"), straight],
    [rootKey("m", "inputs", 2, "y"), elbow],
  ]);
  const next = reconnectEdgeStyles(styles, [], edge, drop, planned.edge, doc);
  // The duplicate x at index 0 is unrelated: only indices 1 and 2 swap.
  assert.equal(next.get(rootKey("m", "inputs", 0, "x")), curve);
  assert.equal(next.get(rootKey("m", "inputs", 1, "y")), elbow);
  assert.equal(next.get(rootKey("m", "inputs", 2, "x")), straight);
  assert.equal(next.has(rootKey("m", "inputs", 1, "x")), false);
  assert.equal(next.has(rootKey("m", "inputs", 2, "y")), false);
  assert.equal(next.size, 3);
  assert.deepEqual(styles.get(rootKey("m", "inputs", 1, "x")), { mode: "straight", points: [{ x: 4, y: 5 }, { x: 6, y: 7 }] });
});

test("cross-module swap preserves both directions and leaves unrelated styles alone", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], [], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  addModule(doc, [], "other", "op", ["z"], [], {});
  const edge = { module: "a", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "b", kind: "inputs", index: 0, append: false };
  const planned = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(planned);
  assert.deepEqual(planned.doc.modules.a.inputs, ["y"]);
  assert.deepEqual(planned.doc.modules.b.inputs, ["x"]);
  const curve = style("curve", [[11, 12]]);
  const straight = style("straight", [[13, 14]]);
  const idle = style("elbow", [[15, 16]]);
  const styles = new Map([
    [rootKey("a", "inputs", 0, "x"), curve],
    [rootKey("b", "inputs", 0, "y"), straight],
    [rootKey("other", "inputs", 0, "z"), idle],
  ]);
  const next = reconnectEdgeStyles(styles, [], edge, drop, planned.edge, doc);
  assert.equal(next.get(rootKey("b", "inputs", 0, "x")), curve);
  assert.equal(next.get(rootKey("a", "inputs", 0, "y")), straight);
  assert.equal(next.get(rootKey("other", "inputs", 0, "z")), idle);
  assert.equal(next.has(rootKey("a", "inputs", 0, "x")), false);
  assert.equal(next.has(rootKey("b", "inputs", 0, "y")), false);
  assert.equal(next.size, 3);
});

test("swap moves a one-sided target style back to the source port", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], [], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const edge = { module: "a", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "b", kind: "inputs", index: 0, append: false };
  const planned = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(planned);
  const targetOnly = style("straight", [[131, 132]]);
  const styles = new Map([[rootKey("b", "inputs", 0, "y"), targetOnly]]);
  const next = reconnectEdgeStyles(styles, [], edge, drop, planned.edge, doc);
  assert.equal(next.get(rootKey("a", "inputs", 0, "y")), targetOnly);
  assert.equal(next.has(rootKey("b", "inputs", 0, "y")), false);
  assert.equal(next.has(rootKey("b", "inputs", 0, "x")), false);
  assert.equal(next.size, 1);
});

test("same-module append keeps a duplicate-input style at its new index for rollback", () => {
  // Reproduces the dropped-style case: inputs [x, x], only the second x is styled,
  // and the first x is appended to the end. The surviving second x shifts to 0.
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x"], [], {});
  const edge = { module: "m", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "m", kind: "inputs", index: 2, append: true };
  const planned = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(planned);
  assert.deepEqual(planned.doc.modules.m.inputs, ["x", "x"]);
  assert.deepEqual(planned.edge, { module: "m", kind: "inputs", index: 1, variable: "x" });
  const straight = style("straight", [[21, 22], [23, 24]]);
  const styles = new Map([[rootKey("m", "inputs", 1, "x"), straight]]);
  const migrated = reconnectEdgeStyles(styles, [], edge, drop, planned.edge, doc);
  assert.equal(migrated.get(rootKey("m", "inputs", 0, "x")), straight);
  assert.equal(migrated.has(rootKey("m", "inputs", 1, "x")), false);
  assert.equal(migrated.size, 1);
  // A full-Map rollback restores the original second-port style; deleting the
  // new key alone would have destroyed it.
  assert.equal(styles.get(rootKey("m", "inputs", 1, "x")), straight);
  assert.equal(styles.size, 1);
});

test("same-module append rotates styles for every shifted and moved index", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x", "y"], [], {});
  const edge = { module: "m", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "m", kind: "inputs", index: 3, append: true };
  const planned = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(planned);
  assert.deepEqual(planned.doc.modules.m.inputs, ["x", "y", "x"]);
  const first = style("curve", [[31, 32]]);
  const second = style("straight", [[33, 34]]);
  const third = style("elbow", [[35, 36]]);
  const styles = new Map([
    [rootKey("m", "inputs", 0, "x"), first],
    [rootKey("m", "inputs", 1, "x"), second],
    [rootKey("m", "inputs", 2, "y"), third],
  ]);
  const next = reconnectEdgeStyles(styles, [], edge, drop, planned.edge, doc);
  assert.equal(next.get(rootKey("m", "inputs", 0, "x")), second);
  assert.equal(next.get(rootKey("m", "inputs", 1, "y")), third);
  assert.equal(next.get(rootKey("m", "inputs", 2, "x")), first);
  assert.equal(next.size, 3);
});

test("cross-module append shifts later source indices, preserves target indices, and moves the dragged style", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", ["x", "x"], [], {});
  addModule(doc, [], "tgt", "op", ["y"], [], {});
  const edge = { module: "src", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "tgt", kind: "inputs", index: 1, append: true };
  const planned = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(planned);
  assert.deepEqual(planned.doc.modules.src.inputs, ["x"]);
  assert.deepEqual(planned.doc.modules.tgt.inputs, ["y", "x"]);
  const dragged = style("curve", [[41, 42]]);
  const shifted = style("straight", [[43, 44]]);
  const target = style("elbow", [[45, 46]]);
  const styles = new Map([
    [rootKey("src", "inputs", 0, "x"), dragged],
    [rootKey("src", "inputs", 1, "x"), shifted],
    [rootKey("tgt", "inputs", 0, "y"), target],
  ]);
  const next = reconnectEdgeStyles(styles, [], edge, drop, planned.edge, doc);
  assert.equal(next.get(rootKey("src", "inputs", 0, "x")), shifted);
  assert.equal(next.get(rootKey("tgt", "inputs", 0, "y")), target);
  assert.equal(next.get(rootKey("tgt", "inputs", 1, "x")), dragged);
  assert.equal(next.has(rootKey("src", "inputs", 1, "x")), false);
  assert.equal(next.size, 3);
});

test("same-module output append reorder rotates styles while readers stay attached", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", [], ["x", "y"], {});
  addModule(doc, [], "r", "op", ["x"], [], {});
  const edge = { module: "m", kind: "outputs", index: 0, variable: "x" };
  const drop = { module: "m", kind: "outputs", index: 2, append: true };
  const planned = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(planned);
  assert.deepEqual(planned.doc.modules.m.outputs, ["y", "x"]);
  assert.deepEqual(planned.doc.modules.r.inputs, ["x"]);
  const curve = style("curve", [[101, 102]]);
  const straight = style("straight", [[103, 104], [105, 106]]);
  const styles = new Map([
    [rootKey("m", "outputs", 0, "x"), curve],
    [rootKey("m", "outputs", 1, "y"), straight],
  ]);
  const next = reconnectEdgeStyles(styles, [], edge, drop, planned.edge, doc);
  assert.equal(next.get(rootKey("m", "outputs", 0, "y")), straight);
  assert.equal(next.get(rootKey("m", "outputs", 1, "x")), curve);
  assert.equal(next.size, 2);
  assert.equal(styles.get(rootKey("m", "outputs", 0, "x")), curve);
});

test("removePortStyles shifts a surviving output style after index 0 is removed", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", [], ["x", "y"], {});
  const first = style("curve", [[51, 52]]);
  const second = style("straight", [[53, 54], [55, 56]]);
  const styles = new Map([
    [rootKey("m", "outputs", 0, "x"), first],
    [rootKey("m", "outputs", 1, "y"), second],
  ]);
  const next = removePortStyles(styles, [], { module: "m", kind: "outputs", index: 0 });
  assert.ok(next instanceof Map);
  assert.notEqual(next, styles);
  assert.equal(next.get(rootKey("m", "outputs", 0, "y")), second);
  assert.equal(next.has(rootKey("m", "outputs", 0, "x")), false);
  assert.equal(next.has(rootKey("m", "outputs", 1, "y")), false);
  assert.equal(next.size, 1);
  assert.equal(styles.get(rootKey("m", "outputs", 1, "y")), second);
});

test("removePortStyles resolves duplicate-input key collisions from the old Map", () => {
  // inputs [x, x]; both indices share the variable, so the surviving second
  // style is written to key (index 0, x), the same key as the deleted first.
  const removed = style("curve", [[61, 62]]);
  const survivor = style("straight", [[63, 64], [65, 66]]);
  const styles = new Map([
    [rootKey("m", "inputs", 0, "x"), removed],
    [rootKey("m", "inputs", 1, "x"), survivor],
  ]);
  const next = removePortStyles(styles, [], { module: "m", kind: "inputs", index: 0 });
  assert.equal(next.get(rootKey("m", "inputs", 0, "x")), survivor);
  assert.equal(next.size, 1);
  assert.equal(styles.get(rootKey("m", "inputs", 0, "x")), removed);
  assert.equal(styles.get(rootKey("m", "inputs", 1, "x")), survivor);
});

test("wireEdgeStyles follows a variable change at one index and leaves unrelated entries alone", () => {
  const target = { module: "m", kind: "inputs", index: 1 };
  const curve = style("curve", [[71, 72]]);
  const straight = style("straight", [[73, 74], [75, 76]]);
  const stale = style("elbow", [[77, 78]]);
  const styles = new Map([
    [rootKey("m", "inputs", 0, "x"), curve],
    [rootKey("m", "inputs", 1, "x"), straight],
    [rootKey("m", "inputs", 1, "y"), stale],
  ]);
  const next = wireEdgeStyles(styles, [], target, "x", "y");
  assert.equal(next.get(rootKey("m", "inputs", 0, "x")), curve);
  assert.equal(next.get(rootKey("m", "inputs", 1, "y")), straight);
  assert.equal(next.has(rootKey("m", "inputs", 1, "x")), false);
  assert.equal(next.size, 2);
  // Appending a brand-new index or clicking the same variable is a pure copy.
  const appended = wireEdgeStyles(styles, [], { ...target, index: 2 }, undefined, "x");
  assert.notEqual(appended, styles);
  assert.deepEqual([...appended], [...styles]);
  const same = wireEdgeStyles(styles, [], target, "x", "x");
  assert.notEqual(same, styles);
  assert.deepEqual([...same], [...styles]);
  assert.equal(styles.size, 3);
});

test("migrations never touch same-named modules in other scopes or path prefixes", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "y"], [], {});
  addSubgraph(doc, [], "g1");
  addSubgraph(doc, [], "g10");
  addModule(doc, ["g1"], "m", "op", ["x", "y"], [], {});
  addModule(doc, ["g10"], "m", "op", ["x", "y"], [], {});
  const pathKey = (path, index, variable) => key(path, "m", "inputs", index, variable);
  const styles = new Map([
    [pathKey([], 0, "x"), style("curve", [[81, 82]])],
    [pathKey([], 1, "y"), style("straight", [[83, 84]])],
    [pathKey(["g1"], 0, "x"), style("elbow", [[85, 86]])],
    [pathKey(["g1"], 1, "y"), style("curve", [[87, 88], [89, 90]])],
    [pathKey(["g10"], 0, "x"), style("straight", [[91, 92]])],
    [pathKey(["g10"], 1, "y"), style("elbow", [[93, 94]])],
  ]);
  const edge = { module: "m", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "m", kind: "inputs", index: 1, append: false };
  const planned = planReconnect(doc, ["g1"], edge, drop, new Set());
  assert.ok(planned);
  const swapped = reconnectEdgeStyles(styles, ["g1"], edge, drop, planned.edge, doc);
  assert.deepEqual(swapped.get(pathKey(["g1"], 0, "y")), style("curve", [[87, 88], [89, 90]]));
  assert.deepEqual(swapped.get(pathKey(["g1"], 1, "x")), style("elbow", [[85, 86]]));
  for (const [k, v] of styles) {
    if (!k.includes('["g1"]')) {
      assert.equal(swapped.get(k), v, "other scope/key prefix untouched");
    }
  }
  const rootRemoved = removePortStyles(styles, [], { module: "m", kind: "inputs", index: 0 });
  assert.deepEqual(rootRemoved.get(pathKey([], 0, "y")), style("straight", [[83, 84]]));
  assert.equal(rootRemoved.has(pathKey([], 0, "x")), false);
  assert.deepEqual(rootRemoved.get(pathKey(["g1"], 0, "x")), style("elbow", [[85, 86]]));
  assert.deepEqual(rootRemoved.get(pathKey(["g10"], 0, "x")), style("straight", [[91, 92]]));
  const rewired = wireEdgeStyles(styles, ["g1"], { module: "m", kind: "inputs", index: 0 }, "x", "z");
  assert.deepEqual(rewired.get(pathKey(["g1"], 0, "z")), style("elbow", [[85, 86]]));
  assert.equal(rewired.has(pathKey(["g1"], 0, "x")), false);
  assert.deepEqual(rewired.get(pathKey([], 0, "x")), style("curve", [[81, 82]]));
  assert.deepEqual(rewired.get(pathKey(["g10"], 0, "x")), style("straight", [[91, 92]]));
});

test("app.mjs wires the pure migrations and rolls back with the complete previous Map", () => {
  const source = readFileSync(
    new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url),
    "utf8",
  );
  assert.match(source, /import\s*\{[^}]*reconnectEdgeStyles[^}]*\}\s*from\s*"\.\/edge-style-move\.mjs"/);
  for (const call of ["reconnectEdgeStyles(", "wireEdgeStyles(", "removePortStyles("]) {
    assert.ok(source.includes(call), `missing integration call ${call}`);
  }
  assert.ok(source.includes("state.edgeStyles = previousStyles;"), "must restore the whole previous Map");
  assert.equal(source.includes("state.edgeStyles.delete(newKey)"), false, "old per-key rollback loses duplicate inputs");
  assert.equal(source.includes("state.edgeStyles.delete(oldKey)"), false, "old per-key rollback mutates the Map in place");
});
