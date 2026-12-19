import test from "node:test";
import assert from "node:assert/strict";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import { portY } from "../../src/vari_ai/app/static/routing.mjs";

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
const right = (entry) => entry.x + entry.w;
const cy = (entry) => entry.y + entry.h / 2;

test("a late source and an early terminal hug opposite sides of their own gaps", () => {
  const doc = graph({
    first: leaf(["x"], ["a", "tap"]),
    middle: leaf(["a"], ["b"]),
    last: leaf(["b", "k"], ["result"]),
  }, { idle: { dtype: "float32" } });
  const layout = layoutScope(doc, [], { b: ["a_long_inferred_dimension", 16] });
  const tap = chip(layout, "tap");
  const k = chip(layout, "k");
  const gaps = [tap.x - right(box(layout, "first")), box(layout, "last").x - right(k)];
  assert.deepEqual(gaps, [64, 72]);
  assert.ok(box(layout, "middle").x - right(tap) >= 72);
  assert.ok(k.x - right(box(layout, "middle")) >= 64);
  assert.ok(right(chip(layout, "idle")) < box(layout, "first").x);
  assert.ok(cy(chip(layout, "idle")) - cy(chip(layout, "x")) >= 70);
});

test("mixed columns interleave early terminals with readers in port order", () => {
  const doc = graph({
    split: leaf(["x"], ["tap", "a"]),
    merge: leaf(["a", "gain"], ["out"]),
  });
  const layout = layoutScope(doc, []);
  const [tap, a, gain] = ["tap", "a", "gain"].map((name) => chip(layout, name));
  assert.ok(cy(a) - cy(tap) >= 70, `tap ${cy(tap)} must precede a ${cy(a)}`);
  assert.ok(cy(gain) - cy(a) >= 70);
  assert.equal(cy(tap), portY(box(layout, "split"), 0, 2));
  assert.equal(cy(a), portY(box(layout, "merge"), 0, 2));
});

test("a source before a shared chip does not reverse its writer outputs", () => {
  const layout = layoutScope(graph({
    split: leaf(["x"], ["a", "tap"]),
    merge: leaf(["gain", "a"], ["out"]),
  }), []);
  assert.ok(cy(chip(layout, "gain")) < cy(chip(layout, "a")));
  assert.ok(cy(chip(layout, "a")) < cy(chip(layout, "tap")));
});

test("a deep source shared by multiple readers uses the earliest safe column and a real port", () => {
  const doc = graph({
    start: leaf(["x"], ["a"]),
    first: leaf(["bias", "a"], ["b"]),
    next: leaf(["b", "b", "bias", "c"], ["out"]),
  });
  const layout = layoutScope(doc, []);
  const bias = chip(layout, "bias");
  assert.equal(box(layout, "first").x - right(bias), 72);
  assert.ok(bias.x - right(box(layout, "start")) >= 64);
  assert.equal(cy(bias), portY(box(layout, "next"), 2, 4));
  assert.equal(layout.edges.filter((edge) => edge.from.name === "b").length, 1);
});

test("embedded sources stay local inside a subgraph, with deterministic spacing at depth", () => {
  const modules = {};
  for (let i = 0; i < 30; i++) {
    modules[`m${i}`] = leaf([`x${i}`, `gain${i}`], [`x${i + 1}`, `tap${i}`]);
  }
  const inner = graph(modules);
  inner.variables.gain29.embedded = "weight";
  delete inner.variables.x0;
  delete inner.variables.x30;
  const doc = { version: 2, variables: { x0: {}, x30: {} }, modules: { block: inner } };
  const before = JSON.stringify(doc);
  const parent = layoutScope(doc, []);
  assert.deepEqual(box(parent, "block").inputs, ["x0"]);
  assert.deepEqual(box(parent, "block").outputs, ["x30"]);
  const layout = layoutScope(doc, ["block"]);
  assert.deepEqual(layoutScope(doc, ["block"]), layout);
  assert.equal(JSON.stringify(doc), before);
  for (let i = 0; i < 30; i++) {
    const module = box(layout, `m${i}`);
    assert.equal(module.x - right(chip(layout, `gain${i}`)), 72);
    assert.equal(chip(layout, `tap${i}`).x - right(module), 64);
  }
  const boxes = [...layout.modules, ...layout.variables];
  for (const [index, a] of boxes.entries()) {
    for (const b of boxes.slice(index + 1)) {
      assert.ok(Math.max(a.x - right(b), b.x - right(a), a.y - b.y - b.h, b.y - a.y - a.h) >= 24,
        `${a.name} too close to ${b.name}`);
    }
  }
});
