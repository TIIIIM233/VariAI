import test from "node:test";
import assert from "node:assert/strict";
import { emptyDoc, getScope, addVariable, addModule, addSubgraph } from "../../src/vari_ai/app/static/doc.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";

test("lays a chain left to right", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "temp", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "sum", "add", ["x", "x"], ["temp"], {});
  addModule(doc, [], "product", "mul", ["temp", "temp"], ["y"], {});
  const layout = layoutScope(doc, []);
  const sum = layout.modules.find((m) => m.name === "sum");
  const product = layout.modules.find((m) => m.name === "product");
  const temp = layout.variables.find((v) => v.name === "temp");
  assert.ok(sum.x < temp.x && temp.x < product.x);
  assert.ok(layout.edges.some((e) => e.from.name === "x" && e.to.name === "sum"));
  assert.ok(layout.edges.some((e) => e.from.name === "temp" && e.to.name === "product"));
  assert.ok(layout.width > 0 && layout.height > 0);
});

test("empty documents and subgraphs produce boxes", () => {
  const doc = emptyDoc();
  const empty = layoutScope(doc, []);
  assert.deepEqual(empty.modules, []);
  assert.deepEqual(empty.variables, []);
  assert.deepEqual(empty.edges, []);
  addSubgraph(doc, [], "block");
  const nested = layoutScope(doc, []);
  assert.equal(nested.modules[0].kind, "subgraph");
  assert.ok(nested.modules[0].w > 0 && nested.modules[0].h > 0);
});
