import test from "node:test";
import assert from "node:assert/strict";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";

// Synthetic ordering only: never reads examples/model.json or any user model.
// Neutral names; assertions are structural (real reader row / declared port order).

function graph(modules, extra = {}) {
  const names = Object.values(modules).flatMap(({ inputs, outputs }) => [...inputs, ...outputs]);
  const variables = Object.fromEntries(names.map((name) => [name, { dtype: "float32" }]));
  return { version: 2, variables: { ...variables, ...extra }, modules };
}
function leaf(inputs, outputs) {
  return { op: "op", inputs, outputs };
}
const chip = (layout, name) => layout.variables.find((entry) => entry.name === name);
const box = (layout, name) => layout.modules.find((entry) => entry.name === name);
const cy = (entry) => entry.y + entry.h / 2;

// Ordered (reader module, input port index) for source chips by vertical
// position. Source variable names are deliberately absent: this is the
// name-independent port grouping the row-aware sort must produce.
function sourcePortSequence(layout, doc) {
  const writerNames = new Set(
    Object.values(doc.modules).flatMap((module) => module.outputs ?? []),
  );
  const readerOf = new Map();
  for (const edge of layout.edges) {
    if (edge.from.kind === "variable" && edge.to.kind === "module") {
      readerOf.set(edge.from.name, edge.to.name);
    }
  }
  return layout.variables
    .filter((entry) => !writerNames.has(entry.name))
    .sort((left, right) => cy(left) - cy(right))
    .map((entry) => {
      const reader = readerOf.get(entry.name);
      const index = doc.modules[reader].inputs.indexOf(entry.name);
      return `${reader}.${index}`;
    });
}

function buildAB(names) {
  return graph({
    A: leaf([names.a0, names.a1], ["aOut"]),
    B: leaf([names.b0], ["bOut"]),
  });
}

test("source grouping follows reader rows and port index, not source variable names", () => {
  // Variant 1: bootstrap [depth,index]+name interleaves the B source between the
  // two A idx0/idx1 sources; the row-aware re-sort groups A.0,A.1 then B.0.
  // Variant 2 renames sources so the A idx1 name alphabetically precedes its
  // idx0 name (aa1 < za0); a naive name sort would reverse the A port order.
  // The structural (reader,port) sequence must be identical after the rename.
  const variants = [
    { a0: "sA0", a1: "sA1", b0: "sB0" },
    { a0: "za0", a1: "aa1", b0: "zb0" },
  ];
  const sequences = variants.map((names) => {
    const doc = buildAB(names);
    const layout = layoutScope(doc, []);
    assert.ok(box(layout, "A").y < box(layout, "B").y, "reader A row above B");
    assert.ok(
      cy(chip(layout, names.a1)) < cy(chip(layout, names.b0)),
      `A second source ${names.a1} must stay above B source ${names.b0}`,
    );
    const sequence = sourcePortSequence(layout, doc);
    assert.deepEqual(sequence, ["A.0", "A.1", "B.0"]);
    return sequence;
  });
  assert.deepEqual(sequences[0], sequences[1]);
});

test("layout is deterministic with unused sources, which trail readers in stable name order", () => {
  const doc = graph({
    A: leaf(["sA0", "sA1"], ["aOut"]),
    B: leaf(["sB0"], ["bOut"]),
  }, { idle: { dtype: "float32" }, orphan: { dtype: "float32" } });
  const first = layoutScope(doc, []);
  const second = layoutScope(doc, []);
  assert.deepEqual(first, second);
  const y = (name) => cy(chip(first, name));
  // connected reader sources precede no-reader sources; unused ones keep the
  // deterministic bootstrap name order (idle < orphan) with no reader anchors.
  assert.ok(y("sA1") < y("orphan"));
  assert.ok(y("sB0") < y("idle"));
  assert.ok(y("idle") < y("orphan"));
});
