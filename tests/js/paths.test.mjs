import test from "node:test";
import assert from "node:assert/strict";
import { resolveErrorPath } from "../../src/vari_ai/app/static/paths.mjs";

test("document variable paths resolve to a scope plus a variable", () => {
  assert.deepEqual(resolveErrorPath("variables.x"), {
    kind: "variable", scope: [], name: "x",
  });
  // Shape axes and other suffixes still point at the declaration itself.
  assert.deepEqual(resolveErrorPath("variables.x.shape[0]"), {
    kind: "variable", scope: [], name: "x",
  });
  assert.deepEqual(resolveErrorPath("variables.x.shape"), {
    kind: "variable", scope: [], name: "x",
  });
});

test("document module paths resolve to a scope plus a module", () => {
  assert.deepEqual(resolveErrorPath("modules.conv"), {
    kind: "module", scope: [], name: "conv",
  });
  // Ports, list indexes, and unknown fields belong to the owning module.
  assert.deepEqual(resolveErrorPath("modules.conv.inputs[0]"), {
    kind: "module", scope: [], name: "conv",
  });
  assert.deepEqual(resolveErrorPath("modules.conv.outputs"), {
    kind: "module", scope: [], name: "conv",
  });
  assert.deepEqual(resolveErrorPath("modules.conv.kernel"), {
    kind: "module", scope: [], name: "conv",
  });
});

test("nested scope paths walk every subgraph segment", () => {
  assert.deepEqual(resolveErrorPath("modules.block.modules.conv"), {
    kind: "module", scope: ["block"], name: "conv",
  });
  assert.deepEqual(resolveErrorPath("modules.block.variables.r"), {
    kind: "variable", scope: ["block"], name: "r",
  });
  assert.deepEqual(resolveErrorPath("modules.block.variables.r.shape[1]"), {
    kind: "variable", scope: ["block"], name: "r",
  });
  assert.deepEqual(resolveErrorPath("modules.a.modules.b.modules.c.inputs"), {
    kind: "module", scope: ["a", "b"], name: "c",
  });
  assert.deepEqual(resolveErrorPath("modules.a.modules.b.variables.x"), {
    kind: "variable", scope: ["a", "b"], name: "x",
  });
});

test("uncertainty stays text-only: unknown and malformed paths are null", () => {
  for (const path of [
    "",
    "version",
    "solve",
    "variables",
    "modules",
    "modules.a.variables",
    "modules.a.modules",
    "C:\\tmp\\nope.json",
    "/tmp/model.json",
    "unknown.deep.path",
  ]) {
    assert.equal(resolveErrorPath(path), null, path);
  }
  assert.equal(resolveErrorPath(null), null);
  assert.equal(resolveErrorPath(undefined), null);
  assert.equal(resolveErrorPath(42), null);
});
