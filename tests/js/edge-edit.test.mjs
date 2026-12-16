import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyDoc, addVariable, addModule, addSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import { edgeKey, planReconnect, pruneEdgeStyles } from "../../src/vari_ai/app/static/edge-edit.mjs";

// Draft keys are JSON.stringify([...scopePath, moduleName]); see app.mjs / history.mjs.
const dkey = (path, name) => JSON.stringify([...path, name]);
const clone = (value) => JSON.parse(JSON.stringify(value));

function baseDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  return doc;
}

test("edgeKey is the frozen [path, module, kind, index, variable] JSON tuple", () => {
  const e = { module: "a", kind: "inputs", index: 0, variable: "x" };
  assert.equal(edgeKey([], e), '[[],"a","inputs",0,"x"]');
  assert.equal(edgeKey(["g1"], e), '[["g1"],"a","inputs",0,"x"]');
  // path and edge fields are the only things that matter; extra edge fields are ignored.
  assert.equal(
    edgeKey([], { ...e, extra: "ignored" }),
    JSON.stringify([[], "a", "inputs", 0, "x"]),
  );
});

test("variable-end reconnect changes only the matched port, even with duplicate inputs", () => {
  const doc = baseDoc();
  // Two inputs both named x: indices 0 and 1 are distinct ports on purpose.
  addModule(doc, [], "m", "op", ["x", "x"], [], {});
  const before = clone(doc);

  const edge = { module: "m", kind: "inputs", index: 1, variable: "x" };
  const result = planReconnect(doc, [], edge, { variable: "y" }, new Set());

  assert.ok(result, "a real change returns a result");
  assert.deepEqual(result.changed, ["m"]);
  assert.deepEqual(result.edge, { module: "m", kind: "inputs", index: 1, variable: "y" });
  // Returned document is a fresh clone with only index 1 changed; index 0 stays x.
  assert.deepEqual(result.doc.modules.m.inputs, ["x", "y"]);
  // Original input document is never mutated.
  assert.deepEqual(doc, before);
  assert.deepEqual(doc.modules.m.inputs, ["x", "x"]);
});

test("module-end swap on duplicate x inputs uses the dragged index, not the first port", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "x"], [], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const before = clone(doc);

  // Drag the MODULE end of the second x input (index 1) onto b input 0.
  const edge = { module: "m", kind: "inputs", index: 1, variable: "x" };
  const drop = { module: "b", kind: "inputs", index: 0, append: false };
  const result = planReconnect(doc, [], edge, drop, new Set());

  assert.ok(result);
  assert.deepEqual(result.edge, { module: "b", kind: "inputs", index: 0, variable: "x" });
  // index 0 stays x; only index 1 receives y. A first-port bug would write ["y","x"].
  assert.deepEqual(result.doc.modules.m.inputs, ["x", "y"]);
  assert.deepEqual(result.doc.modules.b.inputs, ["x"]);
  assert.deepEqual(doc, before);
});

test("variable-end reconnect to the same variable is a no-op (null)", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], [], {});
  const edge = { module: "a", kind: "inputs", index: 0, variable: "x" };
  assert.equal(planReconnect(doc, [], edge, { variable: "x" }, new Set()), null);
});

test("module-end drop on an existing input port swaps the two variables", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], [], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const before = clone(doc);

  const edge = { module: "a", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "b", kind: "inputs", index: 0, append: false };
  const result = planReconnect(doc, [], edge, drop, new Set());

  assert.ok(result);
  assert.deepEqual(result.changed, ["a", "b"]);
  // The dragged wire (x) now lands on b's port 0.
  assert.deepEqual(result.edge, { module: "b", kind: "inputs", index: 0, variable: "x" });
  assert.deepEqual(result.doc.modules.a.inputs, ["y"]);
  assert.deepEqual(result.doc.modules.b.inputs, ["x"]);
  assert.deepEqual(doc, before);
});

test("module-end output swap transfers writers without orphaning readers", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", [], ["x"], {});
  addModule(doc, [], "b", "op", [], ["y"], {});
  // x is fanned out to a reader; the atomic swap moves the writer a->b.
  addModule(doc, [], "r", "op", ["x"], [], {});
  const before = clone(doc);

  const edge = { module: "a", kind: "outputs", index: 0, variable: "x" };
  const drop = { module: "b", kind: "outputs", index: 0, append: false };
  const result = planReconnect(doc, [], edge, drop, new Set());

  assert.ok(result);
  assert.deepEqual(result.edge, { module: "b", kind: "outputs", index: 0, variable: "x" });
  assert.deepEqual(result.doc.modules.a.outputs, ["y"]);
  assert.deepEqual(result.doc.modules.b.outputs, ["x"]);
  // The reader is untouched and still reads variable x, now written by b.
  assert.deepEqual(result.doc.modules.r.inputs, ["x"]);
  assert.deepEqual(doc, before);
});

test("same-module swap exchanges two ports; same port or equal variable is no-op", () => {
  const doc = baseDoc();
  addModule(doc, [], "m", "op", ["x", "y"], ["z"], {});
  const before = clone(doc);

  // Swap the two inputs x and y within m.
  const edge = { module: "m", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "m", kind: "inputs", index: 1, append: false };
  const result = planReconnect(doc, [], edge, drop, new Set());
  assert.ok(result);
  assert.deepEqual(result.changed, ["m"]);
  assert.deepEqual(result.edge, { module: "m", kind: "inputs", index: 1, variable: "x" });
  assert.deepEqual(result.doc.modules.m.inputs, ["y", "x"]);
  assert.deepEqual(doc, before);

  // Dropping back onto the exact same port is no change.
  const samePort = planReconnect(
    doc, [], { module: "m", kind: "inputs", index: 0, variable: "x" },
    { module: "m", kind: "inputs", index: 0, append: false }, new Set(),
  );
  assert.equal(samePort, null);

  // Two equal variables (duplicate inputs) swapped cross-port change nothing.
  const dup = baseDoc();
  addModule(dup, [], "d", "op", ["x", "x"], [], {});
  const equalVar = planReconnect(
    dup, [], { module: "d", kind: "inputs", index: 0, variable: "x" },
    { module: "d", kind: "inputs", index: 1, append: false }, new Set(),
  );
  assert.equal(equalVar, null);
});

test("append (+) move removes the source port and appends at the target end", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", ["x"], [], {});
  addModule(doc, [], "tgt", "op", [], [], {});
  const before = clone(doc);

  const edge = { module: "src", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "tgt", kind: "inputs", index: 0, append: true };
  const result = planReconnect(doc, [], edge, drop, new Set());

  assert.ok(result);
  assert.deepEqual(result.changed, ["src", "tgt"]);
  assert.deepEqual(result.doc.modules.src.inputs, []);
  assert.deepEqual(result.doc.modules.tgt.inputs, ["x"]);
  assert.deepEqual(result.edge, { module: "tgt", kind: "inputs", index: 0, variable: "x" });
  assert.deepEqual(doc, before);
});

test("output append-move is refused while readers use the variable, and stays atomic", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", [], ["x"], {});
  addModule(doc, [], "dst", "op", ["x"], [], {});
  addModule(doc, [], "tgt", "op", [], [], {});
  const before = clone(doc);

  const edge = { module: "src", kind: "outputs", index: 0, variable: "x" };
  const drop = { module: "tgt", kind: "outputs", index: 0, append: true };
  assert.throws(() => planReconnect(doc, [], edge, drop, new Set()), /读取|不能移除|断开/);
  // Failure atomicity: original document is byte-for-byte unchanged.
  assert.deepEqual(doc, before);
  assert.deepEqual(doc.modules.src.outputs, ["x"]);
  assert.deepEqual(doc.modules.tgt.outputs, []);
  assert.deepEqual(doc.modules.dst.inputs, ["x"]);

  // Without readers the same output move is allowed.
  const quiet = baseDoc();
  addModule(quiet, [], "src", "op", [], ["x"], {});
  addModule(quiet, [], "tgt", "op", [], [], {});
  const ok = planReconnect(
    quiet, [], { module: "src", kind: "outputs", index: 0, variable: "x" },
    { module: "tgt", kind: "outputs", index: 0, append: true }, new Set(),
  );
  assert.ok(ok);
  assert.deepEqual(ok.doc.modules.src.outputs, []);
  assert.deepEqual(ok.doc.modules.tgt.outputs, ["x"]);
  assert.deepEqual(ok.edge, { module: "tgt", kind: "outputs", index: 0, variable: "x" });
});

test("append (+) rejects an index not equal to the original port count, without mutation", () => {
  const doc = baseDoc();
  addModule(doc, [], "src", "op", ["x"], [], {});
  addModule(doc, [], "tgt", "op", ["y"], [], {}); // tgt has one input, so its "+" index is 1
  const before = clone(doc);
  const edge = { module: "src", kind: "inputs", index: 0, variable: "x" };

  // tgt input count is 1: the hotspot index must be 1; index 0 is inconsistent.
  assert.throws(
    () => planReconnect(doc, [], edge, { module: "tgt", kind: "inputs", index: 0, append: true }, new Set()),
    /追加|下标|端口数/,
  );
  // Non-integer and negative append indices are rejected too.
  assert.throws(
    () => planReconnect(doc, [], edge, { module: "tgt", kind: "inputs", index: 1.5, append: true }, new Set()),
    /追加|下标|端口数/,
  );
  assert.throws(
    () => planReconnect(doc, [], edge, { module: "tgt", kind: "inputs", index: -1, append: true }, new Set()),
    /追加|下标|端口数/,
  );

  // The correct hotspot index (tgt original input count = 1) is accepted and migrates.
  const ok = planReconnect(doc, [], edge, { module: "tgt", kind: "inputs", index: 1, append: true }, new Set());
  assert.ok(ok);
  assert.deepEqual(ok.doc.modules.src.inputs, []);
  assert.deepEqual(ok.doc.modules.tgt.inputs, ["y", "x"]);
  assert.deepEqual(ok.edge, { module: "tgt", kind: "inputs", index: 1, variable: "x" });
  assert.deepEqual(doc, before);
});

test("draft/formal mixing and multi-draft cross-module migration are refused", () => {
  const doc = baseDoc();
  addModule(doc, [], "d", "op", ["x"], [], {});
  addModule(doc, [], "f", "op", ["y"], [], {});
  const before = clone(doc);

  // One draft, one formal: mixing across modules is refused.
  const oneDraft = new Set([dkey([], "d")]);
  const edge = { module: "d", kind: "inputs", index: 0, variable: "x" };
  const drop = { module: "f", kind: "inputs", index: 0, append: false };
  assert.throws(() => planReconnect(doc, [], edge, drop, oneDraft), /草稿/);
  assert.deepEqual(doc, before);

  // Two drafts: multi-draft cross-module migration is refused.
  const bothDraft = baseDoc();
  addModule(bothDraft, [], "d1", "op", ["x"], [], {});
  addModule(bothDraft, [], "d2", "op", ["y"], [], {});
  const drafts2 = new Set([dkey([], "d1"), dkey([], "d2")]);
  assert.throws(
    () => planReconnect(
      bothDraft, [], { module: "d1", kind: "inputs", index: 0, variable: "x" },
      { module: "d2", kind: "inputs", index: 0, append: false }, drafts2,
    ),
    /草稿/,
  );

  // A single-module (same port) draft edit is not a cross-module migration and is allowed.
  const solo = baseDoc();
  addModule(solo, [], "d", "op", ["x"], [], {});
  const soloDraft = new Set([dkey([], "d")]);
  const res = planReconnect(
    solo, [], { module: "d", kind: "inputs", index: 0, variable: "x" },
    { variable: "y" }, soloDraft,
  );
  assert.ok(res);
  assert.deepEqual(res.doc.modules.d.inputs, ["y"]);
});

test("nested scope resolves against its own layer and refuses cross-layer/subgraph targets", () => {
  const doc = baseDoc(); // root has x, y, z
  addModule(doc, [], "rootMod", "op", ["x"], [], {});
  addSubgraph(doc, [], "g1");
  addVariable(doc, ["g1"], "inner", { dtype: "float32" });
  addModule(doc, ["g1"], "n", "op", ["inner"], [], {});
  const before = clone(doc);

  // Reconnect inside g1 onto an inherited root variable: same layer, allowed.
  const edge = { module: "n", kind: "inputs", index: 0, variable: "inner" };
  const res = planReconnect(doc, ["g1"], edge, { variable: "x" }, new Set());
  assert.ok(res);
  assert.deepEqual(res.doc.modules.g1.modules.n.inputs, ["x"]);
  assert.deepEqual(doc, before);

  // Target module living in the root layer is not reachable from path g1: cross-layer refused.
  const nestedEdge = { module: "n", kind: "inputs", index: 0, variable: "inner" };
  assert.throws(
    () => planReconnect(
      doc, ["g1"], nestedEdge,
      { module: "rootMod", kind: "inputs", index: 0, append: false }, new Set(),
    ),
    /图层|跨层|不存在/,
  );

  // A subgraph boundary port is never a reconnect source.
  assert.throws(
    () => planReconnect(
      doc, [], { module: "g1", kind: "inputs", index: 0, variable: "x" },
      { variable: "y" }, new Set(),
    ),
    /子图/,
  );
  assert.deepEqual(doc, before);
});

test("direction mismatch, illegal index and stale edge descriptors throw without mutation", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], ["z"], {});
  addModule(doc, [], "b", "op", ["y"], [], {});
  const before = clone(doc);

  // Input edge dropped onto an output port: direction mismatch.
  assert.throws(
    () => planReconnect(
      doc, [], { module: "a", kind: "inputs", index: 0, variable: "x" },
      { module: "b", kind: "outputs", index: 0, append: false }, new Set(),
    ),
    /同向|方向/,
  );

  // Existing-port drop with an out-of-range index.
  assert.throws(
    () => planReconnect(
      doc, [], { module: "a", kind: "inputs", index: 0, variable: "x" },
      { module: "b", kind: "inputs", index: 9, append: false }, new Set(),
    ),
    /下标|越界|已有端口/,
  );

  // Stale descriptor: index 0 no longer holds x (it holds z? no, inputs are x; use wrong variable).
  assert.throws(
    () => planReconnect(
      doc, [], { module: "a", kind: "inputs", index: 0, variable: "z" },
      { variable: "y" }, new Set(),
    ),
    /变化|匹配|不存在/,
  );

  assert.deepEqual(doc, before);
});

test("pruneEdgeStyles keeps valid keys across layers, removes orphans, and never mutates the input Map", () => {
  const doc = baseDoc();
  addModule(doc, [], "a", "op", ["x"], [], {});
  addSubgraph(doc, [], "g1");
  addVariable(doc, ["g1"], "inner", { dtype: "float32" });
  addModule(doc, ["g1"], "n", "op", ["inner"], [], {});

  const validRoot = edgeKey([], { module: "a", kind: "inputs", index: 0, variable: "x" });
  const staleVar = edgeKey([], { module: "a", kind: "inputs", index: 0, variable: "OLD" });
  const staleIndex = edgeKey([], { module: "a", kind: "inputs", index: 5, variable: "x" });
  const missingModule = edgeKey([], { module: "ghost", kind: "inputs", index: 0, variable: "x" });
  const missingLayer = edgeKey(["gone"], { module: "a", kind: "inputs", index: 0, variable: "x" });
  const validNested = edgeKey(["g1"], { module: "n", kind: "inputs", index: 0, variable: "inner" });
  // An existing subgraph boundary key is owned by port-context; pruning must not drop it.
  const subgraphBoundary = edgeKey([], { module: "g1", kind: "inputs", index: 0, variable: "x" });

  const styles = new Map([
    [validRoot, { mode: "auto" }],
    [staleVar, { mode: "straight" }],
    [staleIndex, { mode: "elbow" }],
    [missingModule, { mode: "curve" }],
    [missingLayer, { mode: "auto" }],
    [validNested, { mode: "auto" }],
    [subgraphBoundary, { mode: "elbow" }],
  ]);
  const originalSize = styles.size;

  const pruned = pruneEdgeStyles(styles, doc);

  assert.ok(pruned instanceof Map);
  assert.notEqual(pruned, styles, "returns a new Map");
  assert.equal(pruned.has(validRoot), true);
  assert.equal(pruned.has(validNested), true, "other (nested) layer styles are retained");
  assert.equal(pruned.has(subgraphBoundary), true, "existing subgraph boundary style is retained");
  assert.equal(pruned.has(staleVar), false);
  assert.equal(pruned.has(staleIndex), false);
  assert.equal(pruned.has(missingModule), false);
  assert.equal(pruned.has(missingLayer), false);
  // Original Map is untouched.
  assert.equal(styles.size, originalSize);
  for (const key of [validRoot, staleVar, staleIndex, missingModule, missingLayer, validNested, subgraphBoundary]) {
    assert.equal(styles.has(key), true);
  }
});
