import test from "node:test";
import assert from "node:assert/strict";
import {
  copyName,
  captureClipboard,
  pasteClipboard,
} from "../../src/vari_ai/app/static/clipboard.mjs";

function clone(value) {
  if (Array.isArray(value)) {
    return value.map((item) => clone(item));
  }
  if (value !== null && typeof value === "object") {
    const copy = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, {
        value: clone(value[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return copy;
  }
  return value;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && Object.hasOwn(descriptor, "value")) {
        deepFreeze(descriptor.value);
      }
    }
  }
  return value;
}

function expectFailure(result, code, messagePattern) {
  assert.equal(result.ok, false);
  assert.equal(Array.isArray(result.issues), true);
  assert.ok(result.issues.length > 0, "expected at least one issue");
  assert.equal(result.issues[0].code, code);
  assert.equal(typeof result.issues[0].message, "string");
  if (messagePattern) {
    assert.match(result.issues[0].message, messagePattern);
  }
  assert.equal(Object.hasOwn(result, "doc"), false);
  assert.equal(Object.hasOwn(result, "drafts"), false);
}

function baseDoc() {
  return {
    version: 2,
    variables: {
      x: { dtype: "float32", shape: [2, 3] },
      y: { dtype: "float32" },
      z: { dtype: "float32", shape: [2, 3] },
      w: { dtype: "int64" },
    },
    modules: {
      m: { op: "add", inputs: ["x", "y"], outputs: ["z"], alpha: 0.5 },
      sink: { op: "sink", inputs: ["z"], outputs: ["w"] },
    },
  };
}

function isScopeNode(node) {
  return node !== null && typeof node === "object" && !Array.isArray(node)
    && Object.hasOwn(node, "variables") && Object.hasOwn(node, "modules")
    && !Object.hasOwn(node, "op");
}

function writersOf(doc) {
  const map = new Map();
  function walk(scope, path) {
    for (const name of Object.keys(scope.modules)) {
      const node = scope.modules[name];
      if (isScopeNode(node)) {
        walk(node, [...path, name]);
        continue;
      }
      const outputs = Array.isArray(node.outputs) ? node.outputs : [];
      for (const port of outputs) {
        if (!map.has(port)) {
          map.set(port, []);
        }
        map.get(port).push([...path, name]);
      }
    }
  }
  walk(doc, []);
  return map;
}

test("test_copies_single_and_group_modules_with_shared_inputs_and_selected_input_self_wire", () => {
  const original = baseDoc();
  const before = clone(original);
  const drafts = new Set();
  const bindings = [];
  const capped = captureClipboard(original, [], [{ kind: "module", name: "m" }], drafts, bindings);
  assert.equal(capped.ok, true);
  assert.deepEqual(original, before);
  assert.deepEqual(capped.clipboard, {
    version: 1,
    sourcePath: [],
    selection: [{ kind: "module", name: "m" }],
    variables: {},
    nodes: { m: before.modules.m },
    drafts: [],
    origins: [],
  });
  assert.notEqual(capped.clipboard.nodes.m, original.modules.m);

  const single = pasteClipboard(original, [], capped.clipboard, drafts, bindings);
  assert.equal(single.ok, true);
  assert.deepEqual(original, before);
  assert.deepEqual(single.doc.modules.m_copy, {
    op: "add", inputs: ["x", "y"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.deepEqual(single.doc.modules.m, before.modules.m);
  assert.deepEqual(single.doc.modules.sink, before.modules.sink);
  assert.deepEqual(single.doc.variables.z_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(single.selection, [{ kind: "module", name: "m_copy", path: [] }]);
  assert.deepEqual(single.created, { modules: ["m_copy"], variables: ["z_copy"], drafts: [] });
  assert.deepEqual(single.origins, []);
  assert.equal(single.needsPut, true);
  assert.ok(single.drafts instanceof Set);
  assert.equal(single.drafts.size, 0);
  assert.notEqual(single.drafts, drafts);
  const singleWriters = writersOf(single.doc);
  assert.deepEqual(singleWriters.get("z"), [["m"]]);
  assert.deepEqual(singleWriters.get("z_copy"), [["m_copy"]]);
  assert.deepEqual(singleWriters.get("w"), [["sink"]]);

  const original2 = baseDoc();
  const before2 = clone(original2);
  const capped2 = captureClipboard(original2, [], [
    { kind: "module", name: "m" },
    { kind: "module", name: "sink" },
    { kind: "variable", name: "x" },
  ], new Set(), []);
  assert.equal(capped2.ok, true);
  assert.deepEqual(capped2.clipboard.selection, [
    { kind: "module", name: "m" },
    { kind: "module", name: "sink" },
    { kind: "variable", name: "x" },
  ]);
  assert.deepEqual(capped2.clipboard.variables, { x: { dtype: "float32", shape: [2, 3] } });
  assert.deepEqual(capped2.clipboard.nodes.m, before2.modules.m);
  assert.deepEqual(capped2.clipboard.nodes.sink, before2.modules.sink);

  const grouped = pasteClipboard(original2, [], capped2.clipboard);
  assert.equal(grouped.ok, true);
  assert.deepEqual(original2, before2);
  assert.deepEqual(grouped.doc.modules.m_copy, {
    op: "add", inputs: ["x_copy", "y"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.deepEqual(grouped.doc.modules.sink_copy, {
    op: "sink", inputs: ["z_copy"], outputs: ["w_copy"],
  });
  assert.deepEqual(grouped.doc.modules.m, before2.modules.m);
  assert.deepEqual(grouped.doc.modules.sink, before2.modules.sink);
  for (const name of ["x", "y", "z", "w"]) {
    assert.deepEqual(grouped.doc.variables[name], before2.variables[name]);
  }
  assert.deepEqual(grouped.doc.variables.x_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(grouped.doc.variables.z_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(grouped.doc.variables.w_copy, { dtype: "int64" });
  assert.equal(Object.hasOwn(grouped.doc.variables.w_copy, "shape"), false);
  assert.deepEqual(grouped.selection, [
    { kind: "module", name: "m_copy", path: [] },
    { kind: "module", name: "sink_copy", path: [] },
    { kind: "variable", name: "x_copy", path: [] },
  ]);
  assert.deepEqual(grouped.created, {
    modules: ["m_copy", "sink_copy"],
    variables: ["x_copy", "z_copy", "w_copy"],
    drafts: [],
  });
  assert.deepEqual(grouped.origins, []);
  assert.equal(grouped.needsPut, true);
  const groupedWriters = writersOf(grouped.doc);
  assert.deepEqual(groupedWriters.get("z"), [["m"]]);
  assert.deepEqual(groupedWriters.get("z_copy"), [["m_copy"]]);
  assert.deepEqual(groupedWriters.get("w"), [["sink"]]);
  assert.deepEqual(groupedWriters.get("w_copy"), [["sink_copy"]]);
});

test("test_all_new_writes_are_independent_of_original_readers", () => {
  const original = {
    version: 2,
    variables: {
      a: { dtype: "float32" },
      out: { dtype: "float32", shape: [4] },
      out2: { dtype: "float32", shape: [7] },
    },
    modules: {
      writer: {
        variables: { p: { dtype: "float32", shape: [4] } },
        modules: {
          make: { op: "make", inputs: ["a"], outputs: ["out"] },
          relay: { op: "relay", inputs: ["out", "p"], outputs: ["out2"] },
        },
      },
      outReader: { op: "outReader", inputs: ["out"], outputs: [] },
      out2Reader: { op: "out2Reader", inputs: ["out2"], outputs: [] },
    },
  };
  const before = clone(original);
  const capped = captureClipboard(original, [], [{ kind: "subgraph", name: "writer" }], new Set(), []);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.clipboard.nodes.writer, before.modules.writer);
  assert.deepEqual(capped.clipboard.variables, {});
  const result = pasteClipboard(original, [], capped.clipboard);
  assert.equal(result.ok, true);
  assert.deepEqual(original, before);
  assert.deepEqual(result.doc.modules.writer_copy.variables, { p: { dtype: "float32", shape: [4] } });
  assert.deepEqual(result.doc.modules.writer_copy.modules.make, {
    op: "make", inputs: ["a"], outputs: ["out_copy"],
  });
  assert.deepEqual(result.doc.modules.writer_copy.modules.relay, {
    op: "relay", inputs: ["out_copy", "p"], outputs: ["out2_copy"],
  });
  assert.deepEqual(result.doc.modules.writer, before.modules.writer);
  assert.deepEqual(result.doc.modules.outReader, before.modules.outReader);
  assert.deepEqual(result.doc.modules.out2Reader, before.modules.out2Reader);
  assert.deepEqual(result.doc.variables.out, before.variables.out);
  assert.deepEqual(result.doc.variables.out2, before.variables.out2);
  assert.deepEqual(result.doc.variables.out_copy, { dtype: "float32", shape: [4] });
  assert.deepEqual(result.doc.variables.out2_copy, { dtype: "float32", shape: [7] });
  assert.equal(Object.hasOwn(result.doc.variables, "a_copy"), false);
  const writers = writersOf(result.doc);
  assert.deepEqual(writers.get("out"), [["writer", "make"]]);
  assert.deepEqual(writers.get("out_copy"), [["writer_copy", "make"]]);
  assert.deepEqual(writers.get("out2"), [["writer", "relay"]]);
  assert.deepEqual(writers.get("out2_copy"), [["writer_copy", "relay"]]);
  assert.deepEqual(result.selection, [{ kind: "subgraph", name: "writer_copy", path: [] }]);
  assert.deepEqual(result.created, {
    modules: ["writer_copy"], variables: ["out_copy", "out2_copy"], drafts: [],
  });
  assert.deepEqual(result.origins, []);
  assert.equal(result.needsPut, true);
});

test("test_internal_connections_rewire_and_external_inputs_stay_shared", () => {
  const original = baseDoc();
  const before = clone(original);
  const capped = captureClipboard(original, [], [
    { kind: "module", name: "m" },
    { kind: "module", name: "sink" },
  ], new Set(), []);
  assert.equal(capped.ok, true);
  const result = pasteClipboard(original, [], capped.clipboard);
  assert.equal(result.ok, true);
  assert.deepEqual(original, before);
  assert.deepEqual(result.doc.modules.m_copy, {
    op: "add", inputs: ["x", "y"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.deepEqual(result.doc.modules.sink_copy, {
    op: "sink", inputs: ["z_copy"], outputs: ["w_copy"],
  });
  assert.equal(Object.hasOwn(result.doc.variables, "x_copy"), false);
  assert.equal(Object.hasOwn(result.doc.variables, "y_copy"), false);
  assert.deepEqual(result.doc.variables.x, before.variables.x);
  assert.deepEqual(result.doc.variables.y, before.variables.y);
  assert.deepEqual(result.doc.variables.z, before.variables.z);
  assert.deepEqual(result.doc.variables.w, before.variables.w);
  assert.deepEqual(result.doc.variables.z_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(result.doc.variables.w_copy, { dtype: "int64" });
  assert.deepEqual(result.created, {
    modules: ["m_copy", "sink_copy"], variables: ["z_copy", "w_copy"], drafts: [],
  });

  const original2 = baseDoc();
  const before2 = clone(original2);
  const capped2 = captureClipboard(original2, [], [{ kind: "module", name: "sink" }], new Set(), []);
  assert.equal(capped2.ok, true);
  const sinkOnly = pasteClipboard(original2, [], capped2.clipboard);
  assert.equal(sinkOnly.ok, true);
  assert.deepEqual(original2, before2);
  assert.deepEqual(sinkOnly.doc.modules.sink_copy, {
    op: "sink", inputs: ["z"], outputs: ["w_copy"],
  });
  assert.deepEqual(sinkOnly.doc.modules.m, before2.modules.m);
  assert.deepEqual(sinkOnly.doc.modules.sink, before2.modules.sink);
  assert.deepEqual(sinkOnly.doc.variables.z, before2.variables.z);
  assert.deepEqual(sinkOnly.doc.variables.w, before2.variables.w);
  assert.equal(Object.hasOwn(sinkOnly.doc.variables, "z_copy"), false);
  assert.deepEqual(sinkOnly.doc.variables.w_copy, { dtype: "int64" });
  assert.deepEqual(sinkOnly.created, {
    modules: ["sink_copy"], variables: ["w_copy"], drafts: [],
  });
});

test("test_shadowing_keeps_private_references_and_avoids_capture", () => {
  const original = {
    version: 2,
    variables: { x_copy: { dtype: "float64", shape: [9] } },
    modules: {
      a: {
        variables: { x: { dtype: "float32", shape: [2] } },
        modules: {
          sub: {
            variables: {
              x: { dtype: "int64", shape: [3] },
              x_copy: { dtype: "int64", shape: [4] },
            },
            modules: {
              usePrivateX: { op: "useX", inputs: ["x"], outputs: [] },
              usePrivateXCopy: { op: "useXCopy", inputs: ["x_copy"], outputs: [] },
              nested: {
                variables: {},
                modules: {
                  deepUseX: { op: "deepUseX", inputs: ["x"], outputs: [] },
                  deepUseXCopy: { op: "deepXCopy", inputs: ["x_copy"], outputs: [] },
                },
              },
            },
          },
          m: { op: "outerReader", inputs: ["x"], outputs: [] },
        },
      },
    },
  };
  const before = clone(original);
  const capped = captureClipboard(original, ["a"], [
    { kind: "variable", name: "x", path: ["a"] },
    { kind: "subgraph", name: "sub" },
    { kind: "module", name: "m" },
  ], new Set(), []);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.clipboard.variables, { x: { dtype: "float32", shape: [2] } });
  const result = pasteClipboard(original, ["a"], capped.clipboard);
  assert.equal(result.ok, true);
  assert.deepEqual(original, before);
  const scope = result.doc.modules.a;
  assert.deepEqual(scope.variables.x_copy_2, { dtype: "float32", shape: [2] });
  assert.equal(Object.hasOwn(scope.variables, "x_copy"), false);
  assert.deepEqual(scope.variables.x, before.modules.a.variables.x);
  assert.deepEqual(result.doc.variables.x_copy, before.variables.x_copy);
  assert.deepEqual(scope.modules.sub_copy, before.modules.a.modules.sub);
  assert.equal(scope.modules.sub_copy.modules.usePrivateX.inputs[0], "x");
  assert.equal(scope.modules.sub_copy.modules.usePrivateXCopy.inputs[0], "x_copy");
  assert.equal(scope.modules.sub_copy.modules.nested.modules.deepUseX.inputs[0], "x");
  assert.equal(scope.modules.sub_copy.modules.nested.modules.deepUseXCopy.inputs[0], "x_copy");
  assert.deepEqual(scope.modules.m_copy, { op: "outerReader", inputs: ["x_copy_2"], outputs: [] });
  assert.deepEqual(result.selection, [
    { kind: "variable", name: "x_copy_2", path: ["a"] },
    { kind: "subgraph", name: "sub_copy", path: ["a"] },
    { kind: "module", name: "m_copy", path: ["a"] },
  ]);
  assert.deepEqual(result.created, {
    modules: ["sub_copy", "m_copy"], variables: ["x_copy_2"], drafts: [],
  });
  assert.equal(result.needsPut, true);
});

test("test_copy_of_subgraph_isolates_external_outputs_and_keeps_private_variables", () => {
  const original = {
    version: 2,
    variables: {
      a: { dtype: "float32" },
      out: { dtype: "float32", shape: [5] },
    },
    modules: {
      sub: {
        variables: {
          p: { dtype: "float32", shape: [5] },
          q: { dtype: "float32", shape: [5] },
        },
        modules: {
          seed: { op: "seed", inputs: ["a"], outputs: ["p"] },
          scale: { op: "scale", inputs: ["a", "p"], outputs: ["q"] },
          emit: { op: "emit", inputs: ["q"], outputs: ["out"] },
        },
      },
      reader: { op: "readOut", inputs: ["out"], outputs: [] },
    },
  };
  const before = clone(original);
  const capped = captureClipboard(original, [], [{ kind: "subgraph", name: "sub" }], new Set(), []);
  assert.equal(capped.ok, true);
  const result = pasteClipboard(original, [], capped.clipboard);
  assert.equal(result.ok, true);
  assert.deepEqual(original, before);
  const copy = result.doc.modules.sub_copy;
  assert.deepEqual(copy.variables, before.modules.sub.variables);
  assert.deepEqual(copy.modules.seed, { op: "seed", inputs: ["a"], outputs: ["p"] });
  assert.deepEqual(copy.modules.scale, { op: "scale", inputs: ["a", "p"], outputs: ["q"] });
  assert.deepEqual(copy.modules.emit, { op: "emit", inputs: ["q"], outputs: ["out_copy"] });
  assert.deepEqual(result.doc.modules.sub, before.modules.sub);
  assert.deepEqual(result.doc.modules.reader, before.modules.reader);
  assert.deepEqual(result.doc.variables.out, before.variables.out);
  assert.deepEqual(result.doc.variables.out_copy, { dtype: "float32", shape: [5] });
  assert.equal(Object.hasOwn(result.doc.variables, "p_copy"), false);
  assert.equal(Object.hasOwn(result.doc.variables, "q_copy"), false);
  assert.equal(Object.hasOwn(result.doc.variables, "p"), false);
  assert.equal(Object.hasOwn(result.doc.variables, "q"), false);
  const writers = writersOf(result.doc);
  assert.deepEqual(writers.get("out"), [["sub", "emit"]]);
  assert.deepEqual(writers.get("out_copy"), [["sub_copy", "emit"]]);
  assert.deepEqual(result.created, { modules: ["sub_copy"], variables: ["out_copy"], drafts: [] });
  assert.deepEqual(result.origins, []);
  assert.equal(result.needsPut, true);
});

test("test_variable_and_mixed_selection_are_deep_copied_and_original_objects_untouched", () => {
  const doc = deepFreeze(baseDoc());
  const beforeDoc = clone(doc);
  const drafts = deepFreeze(new Set());
  const bindings = deepFreeze([]);
  const capped = captureClipboard(doc, [], [
    { kind: "variable", name: "x" },
    { kind: "variable", name: "y" },
    { kind: "module", name: "m" },
  ], drafts, bindings);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.clipboard.variables, {
    x: { dtype: "float32", shape: [2, 3] },
    y: { dtype: "float32" },
  });
  assert.equal(Object.hasOwn(capped.clipboard.variables.y, "shape"), false);
  assert.deepEqual(capped.clipboard.nodes.m, beforeDoc.modules.m);
  deepFreeze(capped.clipboard);
  const clipBefore = clone(capped.clipboard);

  const first = pasteClipboard(doc, [], capped.clipboard, drafts, bindings);
  assert.equal(first.ok, true);
  assert.deepEqual(doc, beforeDoc);
  assert.deepEqual(capped.clipboard, clipBefore);
  assert.deepEqual(first.doc.variables.x_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(first.doc.variables.y_copy, { dtype: "float32" });
  assert.equal(Object.hasOwn(first.doc.variables.y_copy, "shape"), false);
  assert.deepEqual(first.doc.modules.m_copy, {
    op: "add", inputs: ["x_copy", "y_copy"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.deepEqual(first.selection, [
    { kind: "variable", name: "x_copy", path: [] },
    { kind: "variable", name: "y_copy", path: [] },
    { kind: "module", name: "m_copy", path: [] },
  ]);
  assert.deepEqual(first.created, {
    modules: ["m_copy"], variables: ["x_copy", "y_copy", "z_copy"], drafts: [],
  });
  assert.notEqual(first.doc, doc);
  assert.notEqual(first.doc.variables, doc.variables);
  assert.notEqual(first.doc.variables.x, doc.variables.x);
  assert.notEqual(first.doc.variables.x_copy.shape, doc.variables.x.shape);
  assert.notEqual(first.doc.modules.m, doc.modules.m);
  assert.notEqual(first.doc.modules.m_copy.inputs, capped.clipboard.nodes.m.inputs);
  assert.notEqual(first.selection[0], first.selection[1]);
  assert.notEqual(first.selection[0].path, first.selection[1].path);

  const second = pasteClipboard(first.doc, [], capped.clipboard, first.drafts, bindings);
  assert.equal(second.ok, true);
  assert.deepEqual(second.selection.map((item) => item.name), [
    "x_copy_2", "y_copy_2", "m_copy_2",
  ]);
  assert.deepEqual(second.doc.modules.m_copy_2, {
    op: "add", inputs: ["x_copy_2", "y_copy_2"], outputs: ["z_copy_2"], alpha: 0.5,
  });
  assert.deepEqual(second.doc.variables.x_copy_2, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(second.created, {
    modules: ["m_copy_2"], variables: ["x_copy_2", "y_copy_2", "z_copy_2"], drafts: [],
  });
  assert.notEqual(second.doc, first.doc);
  assert.notEqual(second.doc.variables.x_copy_2, first.doc.variables.x_copy);
  assert.notEqual(second.doc.modules.m_copy_2, first.doc.modules.m_copy);
  assert.notEqual(second.selection[0], first.selection[0]);
  assert.notEqual(second.selection[0].path, first.selection[0].path);
  assert.deepEqual(capped.clipboard, clipBefore);
  assert.deepEqual(doc, beforeDoc);

  second.doc.variables.x_copy_2.shape.push(99);
  second.doc.modules.m_copy_2.inputs.push("hack");
  second.selection[0].path.push("hack");
  assert.deepEqual(first.doc.variables.x_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(first.doc.modules.m_copy, {
    op: "add", inputs: ["x_copy", "y_copy"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.deepEqual(first.selection[0], { kind: "variable", name: "x_copy", path: [] });
  assert.deepEqual(capped.clipboard, clipBefore);
  assert.deepEqual(doc, beforeDoc);

  first.doc.modules.m_copy.inputs.push("hack");
  first.doc.variables.y_copy.shape = [1];
  first.doc.variables.x_copy.shape[0] = 77;
  assert.deepEqual(capped.clipboard.variables.x, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(capped.clipboard.nodes.m, beforeDoc.modules.m);
  assert.deepEqual(doc, beforeDoc);
});

test("test_inherited_variable_selection_declares_copy_in_target_scope", () => {
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32", shape: [6] } },
    modules: { a: { variables: {}, modules: {} } },
  };
  const before = clone(doc);
  const capped = captureClipboard(doc, ["a"], [{ kind: "variable", name: "x", path: ["a"] }]);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.clipboard.sourcePath, ["a"]);
  assert.deepEqual(capped.clipboard.variables, { x: { dtype: "float32", shape: [6] } });
  assert.deepEqual(capped.clipboard.nodes, {});
  const result = pasteClipboard(doc, ["a"], capped.clipboard);
  assert.equal(result.ok, true);
  assert.deepEqual(doc, before);
  assert.deepEqual(result.doc.modules.a.variables.x_copy, { dtype: "float32", shape: [6] });
  assert.equal(Object.hasOwn(result.doc.modules.a.variables, "x"), false);
  assert.deepEqual(result.doc.variables.x, before.variables.x);
  assert.deepEqual(result.selection, [{ kind: "variable", name: "x_copy", path: ["a"] }]);
  assert.deepEqual(result.created, { modules: [], variables: ["x_copy"], drafts: [] });
  assert.equal(result.needsPut, true);
});

test("test_copy_of_version_instance_is_an_unbound_snapshot_with_origin_hint", () => {
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32", shape: [8] } },
    modules: {
      sub: {
        variables: { inner: { dtype: "float32", shape: [2] } },
        modules: {
          leaf: { op: "consume", inputs: ["x", "inner"], outputs: [] },
          innerSub: {
            variables: { v: { dtype: "float32" } },
            modules: { deepLeaf: { op: "deep", inputs: ["v"], outputs: [] } },
          },
        },
      },
      other: { variables: {}, modules: {} },
    },
  };
  const bindings = [
    { instanceId: "i1", moduleId: "mod-1", version: 2, definitionDigest: "dig-1", moduleName: "组合A", category: "c", path: [], name: "sub", ports: {}, portOrder: [] },
    { instanceId: "i2", moduleId: "mod-2", version: 1, definitionDigest: "dig-2", moduleName: "内层", category: "c2", path: ["sub"], name: "innerSub", ports: {}, portOrder: [] },
    { instanceId: "i3", moduleId: "mod-3", version: 1, definitionDigest: "dig-3", moduleName: "其他", category: "", path: [], name: "other", ports: {}, portOrder: [] },
  ];
  const beforeDoc = clone(doc);
  const beforeBindings = clone(bindings);
  const capped = captureClipboard(doc, [], [{ kind: "subgraph", name: "sub" }], new Set(), bindings);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.clipboard.origins, [
    { segments: [], name: "sub", moduleId: "mod-1", version: 2, definitionDigest: "dig-1", moduleName: "组合A" },
    { segments: ["sub"], name: "innerSub", moduleId: "mod-2", version: 1, definitionDigest: "dig-2", moduleName: "内层" },
  ]);
  assert.deepEqual(capped.clipboard.nodes, { sub: beforeDoc.modules.sub });
  const clipBefore = clone(capped.clipboard);
  const result = pasteClipboard(doc, [], capped.clipboard, new Set(), bindings);
  assert.equal(result.ok, true);
  assert.deepEqual(doc, beforeDoc);
  assert.deepEqual(bindings, beforeBindings);
  assert.deepEqual(capped.clipboard, clipBefore);
  assert.deepEqual(result.doc.modules.sub_copy, beforeDoc.modules.sub);
  assert.deepEqual(result.origins, [
    { path: [], name: "sub_copy", moduleId: "mod-1", version: 2, definitionDigest: "dig-1", moduleName: "组合A" },
    { path: ["sub_copy"], name: "innerSub", moduleId: "mod-2", version: 1, definitionDigest: "dig-2", moduleName: "内层" },
  ]);
  assert.deepEqual(result.selection, [{ kind: "subgraph", name: "sub_copy", path: [] }]);
  assert.deepEqual(result.created, { modules: ["sub_copy"], variables: [], drafts: [] });
  assert.equal(result.needsPut, true);
  const copyText = JSON.stringify(result.doc.modules.sub_copy);
  assert.equal(copyText.includes("instanceId"), false);
  assert.equal(copyText.includes("definitionDigest"), false);
  assert.equal(copyText.includes("moduleId"), false);
  assert.equal(copyText.includes("moduleName"), false);
  assert.equal(Object.hasOwn(result, "bindings"), false);

  const ordinaryCap = captureClipboard(doc, [], [{ kind: "subgraph", name: "sub" }], new Set(), []);
  assert.equal(ordinaryCap.ok, true);
  assert.deepEqual(ordinaryCap.clipboard.origins, []);
  const ordinary = pasteClipboard(doc, [], ordinaryCap.clipboard, new Set(), []);
  assert.equal(ordinary.ok, true);
  assert.deepEqual(ordinary.origins, []);
  assert.deepEqual(ordinary.doc.modules.sub_copy, beforeDoc.modules.sub);

  const nestedDoc = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: {
      holder: {
        variables: {},
        modules: { sub: { variables: {}, modules: { live: { op: "live", inputs: ["x"], outputs: [] } } } },
      },
    },
  };
  const nestedBindings = [
    { instanceId: "i4", moduleId: "mod-4", version: 3, definitionDigest: "dig-4", moduleName: "嵌套", path: ["holder"], name: "sub" },
  ];
  const nestedCap = captureClipboard(nestedDoc, ["holder"], [{ kind: "subgraph", name: "sub" }], new Set(), nestedBindings);
  assert.equal(nestedCap.ok, true);
  assert.deepEqual(nestedCap.clipboard.origins, [
    { segments: [], name: "sub", moduleId: "mod-4", version: 3, definitionDigest: "dig-4", moduleName: "嵌套" },
  ]);
  const nestedResult = pasteClipboard(nestedDoc, ["holder"], nestedCap.clipboard, new Set(), nestedBindings);
  assert.equal(nestedResult.ok, true);
  assert.deepEqual(nestedResult.origins, [
    { path: ["holder"], name: "sub_copy", moduleId: "mod-4", version: 3, definitionDigest: "dig-4", moduleName: "嵌套" },
  ]);
  assert.deepEqual(nestedResult.created, { modules: ["sub_copy"], variables: [], drafts: [] });
});

test("test_draft_and_mixed_copies_remap_drafts_and_report_needsput", () => {
  const draftDoc = {
    version: 2,
    variables: {},
    modules: {
      m: { op: "draftop", inputs: [], outputs: [], beta: 1 },
      other: { op: "saved", inputs: [], outputs: [] },
    },
  };
  const draftSet = new Set([JSON.stringify(["m"])]);
  const draftBefore = clone(draftDoc);
  const capped = captureClipboard(draftDoc, [], [{ kind: "module", name: "m" }], draftSet);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.clipboard.drafts, [["m"]]);
  const result = pasteClipboard(draftDoc, [], capped.clipboard, draftSet);
  assert.equal(result.ok, true);
  assert.deepEqual(draftDoc, draftBefore);
  assert.deepEqual(result.doc.modules.m_copy, { op: "draftop", inputs: [], outputs: [], beta: 1 });
  assert.deepEqual(result.drafts, new Set([JSON.stringify(["m"]), JSON.stringify(["m_copy"])]));
  assert.notEqual(result.drafts, draftSet);
  assert.equal(draftSet.size, 1);
  assert.deepEqual(result.selection, [{ kind: "module", name: "m_copy", path: [] }]);
  assert.deepEqual(result.created, { modules: ["m_copy"], variables: [], drafts: [JSON.stringify(["m_copy"])] });
  assert.deepEqual(result.origins, []);
  assert.equal(result.needsPut, false);

  const outputDraftDoc = baseDoc();
  const beforeOutput = clone(outputDraftDoc);
  const outputDraftSet = new Set([JSON.stringify(["m"])]);
  const outputCap = captureClipboard(outputDraftDoc, [], [{ kind: "module", name: "m" }], outputDraftSet);
  assert.equal(outputCap.ok, true);
  assert.deepEqual(outputCap.clipboard.drafts, [["m"]]);
  const outputResult = pasteClipboard(outputDraftDoc, [], outputCap.clipboard, outputDraftSet);
  assert.equal(outputResult.ok, true);
  assert.deepEqual(outputDraftDoc, beforeOutput);
  assert.deepEqual(outputResult.doc.variables.z_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(outputResult.doc.modules.m_copy, {
    op: "add", inputs: ["x", "y"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.deepEqual(outputResult.drafts, new Set([
    JSON.stringify(["m"]), JSON.stringify(["m_copy"]),
  ]));
  assert.deepEqual(outputResult.created, {
    modules: ["m_copy"], variables: ["z_copy"], drafts: [JSON.stringify(["m_copy"])],
  });
  assert.equal(outputResult.needsPut, true);

  const mixedDoc = {
    version: 2,
    variables: {
      x: { dtype: "float32" },
      o: { dtype: "float32", shape: [3] },
    },
    modules: {
      d: { op: "drafting", inputs: [], outputs: [] },
      m: { op: "saved", inputs: ["x"], outputs: ["o"] },
    },
  };
  const mixedBefore = clone(mixedDoc);
  const mixedDrafts = new Set([JSON.stringify(["d"])]);
  const mixedCap = captureClipboard(mixedDoc, [], [
    { kind: "module", name: "d" },
    { kind: "module", name: "m" },
    { kind: "variable", name: "x" },
  ], mixedDrafts);
  assert.equal(mixedCap.ok, true);
  assert.deepEqual(mixedCap.clipboard.drafts, [["d"]]);
  const mixed = pasteClipboard(mixedDoc, [], mixedCap.clipboard, mixedDrafts);
  assert.equal(mixed.ok, true);
  assert.deepEqual(mixedDoc, mixedBefore);
  assert.deepEqual(mixed.doc.modules.d_copy, { op: "drafting", inputs: [], outputs: [] });
  assert.deepEqual(mixed.doc.modules.m_copy, { op: "saved", inputs: ["x_copy"], outputs: ["o_copy"] });
  assert.deepEqual(mixed.doc.variables.x_copy, { dtype: "float32" });
  assert.deepEqual(mixed.doc.variables.o_copy, { dtype: "float32", shape: [3] });
  assert.deepEqual(mixed.drafts, new Set([JSON.stringify(["d"]), JSON.stringify(["d_copy"])]));
  assert.equal(mixed.drafts.has(JSON.stringify(["m_copy"])), false);
  assert.deepEqual(mixed.selection, [
    { kind: "module", name: "d_copy", path: [] },
    { kind: "module", name: "m_copy", path: [] },
    { kind: "variable", name: "x_copy", path: [] },
  ]);
  assert.deepEqual(mixed.created, {
    modules: ["d_copy", "m_copy"], variables: ["x_copy", "o_copy"], drafts: [JSON.stringify(["d_copy"])],
  });
  assert.equal(mixed.needsPut, true);

  const nestedDoc = {
    version: 2,
    variables: {},
    modules: {
      sub: {
        variables: {},
        modules: {
          innerSaved: { op: "innerSaved", inputs: [], outputs: [] },
          innerDraft: { op: "innerDraft", inputs: [], outputs: [] },
        },
      },
    },
  };
  const nestedBefore = clone(nestedDoc);
  const nestedDrafts = new Set([JSON.stringify(["sub", "innerDraft"])]);
  const nestedCap = captureClipboard(nestedDoc, [], [{ kind: "subgraph", name: "sub" }], nestedDrafts);
  assert.equal(nestedCap.ok, true);
  assert.deepEqual(nestedCap.clipboard.drafts, [["sub", "innerDraft"]]);
  const nested = pasteClipboard(nestedDoc, [], nestedCap.clipboard, nestedDrafts);
  assert.equal(nested.ok, true);
  assert.deepEqual(nestedDoc, nestedBefore);
  assert.deepEqual(nested.doc.modules.sub_copy, nestedBefore.modules.sub);
  assert.deepEqual(nested.drafts, new Set([
    JSON.stringify(["sub", "innerDraft"]),
    JSON.stringify(["sub_copy", "innerDraft"]),
  ]));
  assert.deepEqual(nested.created, {
    modules: ["sub_copy"], variables: [], drafts: [JSON.stringify(["sub_copy", "innerDraft"])],
  });
  assert.equal(nested.needsPut, true);
});

test("test_names_skip_existing_and_draft_collisions", () => {
  assert.equal(copyName("m", []), "m_copy");
  assert.equal(copyName("m", ["m_copy"]), "m_copy_2");
  assert.equal(copyName("m", ["m_copy", "m_copy_2"]), "m_copy_3");
  assert.equal(copyName("m", new Set(["m_copy", "m_copy_2", "m_copy_3"])), "m_copy_4");
  assert.equal(copyName("m", new Set(["unrelated"])), "m_copy");
  assert.equal(copyName("m_copy", new Set()), "m_copy_copy");

  const collisionDoc = {
    version: 2,
    variables: {
      x: { dtype: "float32" },
      x_copy: { dtype: "float32" },
      m_copy: { dtype: "float32" },
    },
    modules: {
      m: { op: "m", inputs: ["x"], outputs: [] },
      m_copy: { op: "existing", inputs: [], outputs: [] },
      m_copy_2: { op: "existing2", inputs: [], outputs: [] },
      m_copy_3: { op: "draftExisting", inputs: [], outputs: [] },
      x_copy_2: { op: "draftX", inputs: [], outputs: [] },
      x_copy_3: { op: "moduleX3", inputs: [], outputs: [] },
    },
  };
  const collisionDrafts = new Set([JSON.stringify(["m_copy_3"]), JSON.stringify(["x_copy_2"])]);
  const collisionBefore = clone(collisionDoc);
  const moduleCap = captureClipboard(collisionDoc, [], [{ kind: "module", name: "m" }], collisionDrafts);
  assert.equal(moduleCap.ok, true);
  const moduleCopy = pasteClipboard(collisionDoc, [], moduleCap.clipboard, collisionDrafts);
  assert.equal(moduleCopy.ok, true);
  assert.deepEqual(collisionDoc, collisionBefore);
  assert.deepEqual(moduleCopy.doc.modules.m_copy_4, { op: "m", inputs: ["x"], outputs: [] });
  assert.deepEqual(moduleCopy.selection, [{ kind: "module", name: "m_copy_4", path: [] }]);
  assert.deepEqual(moduleCopy.created.modules, ["m_copy_4"]);
  assert.equal(moduleCopy.needsPut, true);

  const variableCap = captureClipboard(collisionDoc, [], [{ kind: "variable", name: "x" }], collisionDrafts);
  assert.equal(variableCap.ok, true);
  const variableCopy = pasteClipboard(collisionDoc, [], variableCap.clipboard, collisionDrafts);
  assert.equal(variableCopy.ok, true);
  assert.deepEqual(collisionDoc, collisionBefore);
  assert.deepEqual(variableCopy.doc.variables.x_copy_3, { dtype: "float32" });
  assert.equal(Object.hasOwn(collisionDoc.variables, "x_copy_3"), false);
  assert.deepEqual(variableCopy.selection, [{ kind: "variable", name: "x_copy_3", path: [] }]);
  assert.deepEqual(variableCopy.created.variables, ["x_copy_3"]);
  assert.equal(variableCopy.needsPut, true);

  const namespaceDoc = {
    version: 2,
    variables: { x: { dtype: "float32" }, m_copy: { dtype: "float32" } },
    modules: { m: { op: "m", inputs: ["x"], outputs: [] } },
  };
  const namespaceCap = captureClipboard(namespaceDoc, [], [{ kind: "module", name: "m" }]);
  assert.equal(namespaceCap.ok, true);
  const namespaceCopy = pasteClipboard(namespaceDoc, [], namespaceCap.clipboard);
  assert.equal(namespaceCopy.ok, true);
  assert.equal(Object.hasOwn(namespaceCopy.doc.modules, "m_copy"), true);
  assert.deepEqual(namespaceCopy.selection, [{ kind: "module", name: "m_copy", path: [] }]);
  assert.deepEqual(namespaceDoc.variables.m_copy, { dtype: "float32" });

  const staleDraftDoc = {
    version: 2,
    variables: {},
    modules: { m: { op: "m", inputs: [], outputs: [] } },
  };
  const staleDrafts = new Set([JSON.stringify(["m_copy"])]);
  const staleCap = captureClipboard(staleDraftDoc, [], [{ kind: "module", name: "m" }], staleDrafts);
  assert.equal(staleCap.ok, true);
  const staleCopy = pasteClipboard(staleDraftDoc, [], staleCap.clipboard, staleDrafts);
  assert.equal(staleCopy.ok, true);
  assert.equal(Object.hasOwn(staleCopy.doc.modules, "m_copy_2"), true);
  assert.deepEqual(staleCopy.created.modules, ["m_copy_2"]);

  const base = baseDoc();
  const overrideCap = captureClipboard(base, [], [
    { kind: "module", name: "m" },
    { kind: "module", name: "sink" },
    { kind: "variable", name: "x" },
  ]);
  assert.equal(overrideCap.ok, true);
  const override = pasteClipboard(base, [], overrideCap.clipboard, new Set(), {
    modules: { m: "mm" },
    variables: { x: "vx" },
  });
  assert.equal(override.ok, true);
  assert.deepEqual(override.doc.modules.mm, {
    op: "add", inputs: ["vx", "y"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.deepEqual(override.doc.modules.sink_copy, {
    op: "sink", inputs: ["z_copy"], outputs: ["w_copy"],
  });
  assert.equal(Object.hasOwn(override.doc.variables, "x_copy"), false);
  assert.deepEqual(override.doc.variables.vx, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(override.selection.map((item) => item.name), ["mm", "sink_copy", "vx"]);
  assert.deepEqual(override.created, {
    modules: ["mm", "sink_copy"], variables: ["vx", "z_copy", "w_copy"], drafts: [],
  });
  assert.equal(Object.hasOwn(base.modules, "mm"), false);
  assert.equal(Object.hasOwn(base.variables, "vx"), false);

  const defaultBase = baseDoc();
  const defaultBefore = clone(defaultBase);
  const occupiedModule = pasteClipboard(defaultBase, [], overrideCap.clipboard, new Set(), { modules: { m: "sink" } });
  expectFailure(occupiedModule, "name-exists", /sink/);
  assert.match(occupiedModule.issues[0].message, /模块/);
  assert.match(occupiedModule.issues[0].message, /top/);
  assert.deepEqual(defaultBase, defaultBefore);
  const occupiedVariableCap = captureClipboard(defaultBase, [], [{ kind: "variable", name: "x" }]);
  assert.equal(occupiedVariableCap.ok, true);
  const occupiedVariable = pasteClipboard(defaultBase, [], occupiedVariableCap.clipboard, new Set(), { variables: { x: "z" } });
  expectFailure(occupiedVariable, "name-exists", /z/);
  assert.match(occupiedVariable.issues[0].message, /变量/);
  assert.deepEqual(defaultBase, defaultBefore);
  const emptyModule = pasteClipboard(defaultBase, [], overrideCap.clipboard, new Set(), { modules: { m: "   " } });
  expectFailure(emptyModule, "name-invalid", /模块/);
  assert.deepEqual(defaultBase, defaultBefore);
  const emptyVariable = pasteClipboard(defaultBase, [], occupiedVariableCap.clipboard, new Set(), { variables: { x: "" } });
  expectFailure(emptyVariable, "name-invalid", /变量/);
  assert.deepEqual(defaultBase, defaultBefore);
  const draftOverride = pasteClipboard(collisionDoc, [], moduleCap.clipboard, collisionDrafts, { modules: { m: "m_copy_3" } });
  expectFailure(draftOverride, "name-exists", /m_copy_3/);
  assert.deepEqual(collisionDoc, collisionBefore);
  const ignoredOverride = pasteClipboard(defaultBase, [], overrideCap.clipboard, new Set(), { modules: { other: "hacked" }, variables: { y: "hacked_y" } });
  assert.equal(ignoredOverride.ok, true);
  assert.equal(Object.hasOwn(ignoredOverride.doc.modules, "sink_copy"), true);
  assert.equal(Object.hasOwn(ignoredOverride.doc.modules, "hacked"), false);
  assert.equal(Object.hasOwn(ignoredOverride.doc.variables, "y_copy"), false);
  assert.equal(Object.hasOwn(ignoredOverride.doc.variables, "hacked_y"), false);
  const fallback = pasteClipboard(defaultBase, [], overrideCap.clipboard);
  assert.equal(fallback.ok, true);
  assert.deepEqual(fallback.selection.map((item) => item.name), ["m_copy", "sink_copy", "x_copy"]);
  assert.deepEqual(fallback.created, {
    modules: ["m_copy", "sink_copy"], variables: ["x_copy", "z_copy", "w_copy"], drafts: [],
  });
});

test("test_cross_scope_paste_and_invalid_selection_are_explicitly_rejected", () => {
  const scopedDoc = {
    version: 2,
    variables: {},
    modules: {
      a: { variables: {}, modules: { ma: { op: "ma", inputs: [], outputs: [] } } },
      b: { variables: {}, modules: {} },
    },
  };
  const scopedBefore = clone(scopedDoc);
  const capped = captureClipboard(scopedDoc, ["a"], [{ kind: "module", name: "ma" }], new Set(), []);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.clipboard.sourcePath, ["a"]);
  const cross = pasteClipboard(scopedDoc, ["b"], capped.clipboard, new Set(), []);
  expectFailure(cross, "copy-scope", /ma|a|b/);
  assert.match(cross.issues[0].message, /a/);
  assert.match(cross.issues[0].message, /b/);
  assert.deepEqual(scopedDoc, scopedBefore);
  const crossRoot = pasteClipboard(scopedDoc, [], capped.clipboard, new Set(), []);
  expectFailure(crossRoot, "copy-scope", /top/);
  assert.deepEqual(scopedDoc, scopedBefore);

  const invalidDoc = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: {
      m: { op: "m", inputs: ["x"], outputs: [] },
      sub: { variables: {}, modules: {} },
    },
  };
  const invalidBefore = clone(invalidDoc);
  const captureCases = [
    [[], undefined],
    [[], { kind: "module", name: "m" }],
    [[], [{ kind: "module", name: "nope" }]],
    [[], [{ kind: "module", name: "sub" }]],
    [[], [{ kind: "subgraph", name: "m" }]],
    [[], [{ kind: "variable", name: "x_copy" }]],
    [[], [{ kind: "module", name: "m" }, { kind: "module", name: "m" }]],
    [[], [{ kind: "node", name: "m" }]],
    [[], [{ kind: "module", name: "" }]],
    [[], [{ kind: "module", name: "m", path: ["b"] }]],
    ["top", [{ kind: "module", name: "m" }]],
    [[""], [{ kind: "module", name: "m" }]],
    [["missing"], [{ kind: "module", name: "m" }]],
  ];
  for (const [path, selection] of captureCases) {
    const result = captureClipboard(invalidDoc, path, selection);
    expectFailure(result, "copy-invalid");
    assert.deepEqual(invalidDoc, invalidBefore);
  }
  const duplicateVar = captureClipboard(invalidDoc, [], [
    { kind: "variable", name: "x" }, { kind: "variable", name: "x" },
  ]);
  expectFailure(duplicateVar, "copy-invalid");
  const matchedPath = captureClipboard(invalidDoc, [], [{ kind: "module", name: "m", path: [] }]);
  assert.equal(matchedPath.ok, true);

  const missingDoc = baseDoc();
  const missingCap = captureClipboard(missingDoc, [], [{ kind: "module", name: "m" }]);
  assert.equal(missingCap.ok, true);
  const clipBefore = clone(missingCap.clipboard);
  const withoutX = clone(missingDoc);
  delete withoutX.variables.x;
  const withoutBefore = clone(withoutX);
  const missing = pasteClipboard(withoutX, [], missingCap.clipboard);
  expectFailure(missing, "external-missing", /x/);
  assert.match(missing.issues[0].message, /top/);
  assert.deepEqual(withoutX, withoutBefore);
  assert.deepEqual(missingCap.clipboard, clipBefore);
  assert.deepEqual(missingDoc, baseDoc());

  const wrongVersion = clone(missingCap.clipboard);
  wrongVersion.version = 2;
  const versionFailure = pasteClipboard(missingDoc, [], wrongVersion);
  expectFailure(versionFailure, "copy-invalid");
  assert.deepEqual(missingDoc, baseDoc());
});

test("test_paste_empty_selection_is_rejected", () => {
  const doc = baseDoc();
  const before = clone(doc);
  const capped = captureClipboard(doc, [], [{ kind: "module", name: "m" }]);
  assert.equal(capped.ok, true);
  const empty = clone(capped.clipboard);
  empty.selection = [];
  const result = pasteClipboard(doc, [], empty);
  expectFailure(result, "copy-invalid", /选中|粘贴/);
  assert.deepEqual(doc, before);
  assert.deepEqual(capped.clipboard.selection, [{ kind: "module", name: "m" }]);
  const emptyClipboard = clone(capped.clipboard);
  delete emptyClipboard.selection;
  expectFailure(pasteClipboard(doc, [], emptyClipboard), "copy-invalid");
  expectFailure(pasteClipboard(doc, [], null), "copy-invalid");
  assert.deepEqual(doc, before);
});

test("test_paste_survives_deleting_original_nodes_when_shared_inputs_remain", () => {
  const doc = baseDoc();
  const before = clone(doc);
  const capped = captureClipboard(doc, [], [
    { kind: "module", name: "m" },
    { kind: "module", name: "sink" },
  ]);
  assert.equal(capped.ok, true);
  const trimmed = clone(doc);
  delete trimmed.modules.m;
  delete trimmed.modules.sink;
  const trimmedBefore = clone(trimmed);
  const result = pasteClipboard(trimmed, [], capped.clipboard);
  assert.equal(result.ok, true);
  assert.deepEqual(doc, before);
  assert.deepEqual(trimmed, trimmedBefore);
  assert.deepEqual(result.doc.modules.m_copy, {
    op: "add", inputs: ["x", "y"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.deepEqual(result.doc.modules.sink_copy, {
    op: "sink", inputs: ["z_copy"], outputs: ["w_copy"],
  });
  assert.deepEqual(result.doc.variables.z_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(result.doc.variables.w_copy, { dtype: "int64" });
  assert.equal(Object.hasOwn(result.doc.modules, "m"), false);
  assert.equal(Object.hasOwn(result.doc.modules, "sink"), false);
  assert.deepEqual(result.created, {
    modules: ["m_copy", "sink_copy"], variables: ["z_copy", "w_copy"], drafts: [],
  });
  assert.equal(result.needsPut, true);

  const varDoc = baseDoc();
  const varBefore = clone(varDoc);
  const varCap = captureClipboard(varDoc, [], [{ kind: "variable", name: "x" }]);
  assert.equal(varCap.ok, true);
  const varTrimmed = clone(varDoc);
  delete varTrimmed.variables.x;
  const varTrimmedBefore = clone(varTrimmed);
  const varResult = pasteClipboard(varTrimmed, [], varCap.clipboard);
  assert.equal(varResult.ok, true);
  assert.deepEqual(varDoc, varBefore);
  assert.deepEqual(varTrimmed, varTrimmedBefore);
  assert.deepEqual(varResult.doc.variables.x_copy, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(varResult.created, { modules: [], variables: ["x_copy"], drafts: [] });
  assert.equal(varResult.needsPut, true);
});

test("test_prototype_like_names_are_read_and_written_as_own_keys_without_pollution", () => {
  const source = JSON.parse(
    "{\"version\":2,\"variables\":{\"__proto__\":{\"dtype\":\"float32\",\"shape\":[3]},\"constructor\":{\"dtype\":\"int64\"}},\"modules\":{\"__proto__\":{\"op\":\"p\",\"inputs\":[\"__proto__\"],\"outputs\":[\"constructor\"]},\"constructor\":{\"op\":\"c\",\"inputs\":[\"constructor\"],\"outputs\":[\"__proto__\"]}}}",
  );
  assert.equal(Object.hasOwn(source.variables, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(source.variables), Object.prototype);
  const before = clone(source);
  const capped = captureClipboard(source, [], [
    { kind: "variable", name: "__proto__" },
    { kind: "module", name: "__proto__" },
    { kind: "module", name: "constructor" },
  ]);
  assert.equal(capped.ok, true);
  assert.deepEqual(capped.clipboard.selection, [
    { kind: "variable", name: "__proto__" },
    { kind: "module", name: "__proto__" },
    { kind: "module", name: "constructor" },
  ]);
  assert.equal(Object.hasOwn(capped.clipboard.variables, "__proto__"), true);
  assert.deepEqual(capped.clipboard.variables.__proto__, { dtype: "float32", shape: [3] });
  assert.equal(Object.hasOwn(capped.clipboard.nodes, "__proto__"), true);
  assert.deepEqual(capped.clipboard.nodes.__proto__, before.modules.__proto__);
  assert.deepEqual(capped.clipboard.nodes.constructor, before.modules.constructor);
  const result = pasteClipboard(source, [], capped.clipboard);
  assert.equal(result.ok, true);
  assert.deepEqual(source, before);
  assert.equal(Object.getPrototypeOf(result.doc.variables), Object.prototype);
  assert.equal(Object.getPrototypeOf(result.doc.modules), Object.prototype);
  assert.equal(Object.hasOwn(result.doc.variables, "__proto___copy"), true);
  assert.equal(Object.hasOwn(result.doc.variables, "constructor_copy"), true);
  assert.deepEqual(result.doc.variables.__proto___copy, { dtype: "float32", shape: [3] });
  assert.deepEqual(result.doc.variables.constructor_copy, { dtype: "int64" });
  assert.equal(Object.hasOwn(result.doc.modules, "__proto___copy"), true);
  assert.equal(Object.hasOwn(result.doc.modules, "constructor_copy"), true);
  assert.deepEqual(result.doc.modules.__proto___copy, {
    op: "p", inputs: ["__proto___copy"], outputs: ["constructor_copy"],
  });
  assert.deepEqual(result.doc.modules.constructor_copy, {
    op: "c", inputs: ["constructor_copy"], outputs: ["__proto___copy"],
  });
  assert.equal(Object.hasOwn(result.doc.modules, "__proto__"), true);
  assert.deepEqual(result.doc.modules.__proto__, before.modules.__proto__);
  assert.deepEqual(result.doc.variables.__proto__, before.variables.__proto__);
  assert.deepEqual(result.selection, [
    { kind: "variable", name: "__proto___copy", path: [] },
    { kind: "module", name: "__proto___copy", path: [] },
    { kind: "module", name: "constructor_copy", path: [] },
  ]);
  assert.deepEqual(result.created, {
    modules: ["__proto___copy", "constructor_copy"],
    variables: ["__proto___copy", "constructor_copy"],
    drafts: [],
  });
  assert.equal(result.needsPut, true);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);

  const target = baseDoc();
  const targetBefore = clone(target);
  const overrideCap = captureClipboard(target, [], [
    { kind: "module", name: "m" },
    { kind: "variable", name: "x" },
  ]);
  assert.equal(overrideCap.ok, true);
  const names = JSON.parse('{"modules":{"m":"__proto__"},"variables":{"x":"constructor"}}');
  assert.equal(Object.hasOwn(names.modules, "m"), true);
  assert.equal(Object.hasOwn(names.modules, "__proto__"), false);
  const override = pasteClipboard(target, [], overrideCap.clipboard, new Set(), names);
  assert.equal(override.ok, true);
  assert.deepEqual(target, targetBefore);
  assert.equal(Object.getPrototypeOf(override.doc.modules), Object.prototype);
  assert.equal(Object.getPrototypeOf(override.doc.variables), Object.prototype);
  assert.equal(Object.hasOwn(override.doc.modules, "__proto__"), true);
  assert.deepEqual(override.doc.modules.__proto__, {
    op: "add", inputs: ["constructor", "y"], outputs: ["z_copy"], alpha: 0.5,
  });
  assert.equal(Object.hasOwn(override.doc.variables, "constructor"), true);
  assert.deepEqual(override.doc.variables.constructor, { dtype: "float32", shape: [2, 3] });
  assert.deepEqual(override.selection, [
    { kind: "module", name: "__proto__", path: [] },
    { kind: "variable", name: "constructor", path: [] },
  ]);
  assert.deepEqual(override.created, {
    modules: ["__proto__"], variables: ["constructor", "z_copy"], drafts: [],
  });
  assert.equal(Object.hasOwn(override.doc.modules, "m"), true);
  assert.deepEqual(override.doc.modules.m, targetBefore.modules.m);
  assert.equal(Object.hasOwn(target.modules, "__proto__"), false);
  assert.equal(({}).polluted, undefined);
});

test("test_inferred_shapes_pin_independent_selected_declarations_only", () => {
  const doc = {
    version: 2,
    variables: {
      scaled: { dtype: "float32" },
      pinned: { dtype: "float32", shape: [8] },
      blank: { dtype: "float32", shape: [] },
      out: { dtype: "float32" },
      derived: { dtype: "float32" },
      innerOut: { dtype: "float32" },
    },
    modules: {
      join: { op: "concat", inputs: ["scaled", "pinned", "blank"], outputs: ["out"], axis: 1 },
      writer: { op: "scale", inputs: ["pinned"], outputs: ["derived"] },
      group: {
        variables: {},
        modules: {
          nestedWriter: { op: "nested", inputs: ["pinned"], outputs: ["innerOut"] },
        },
      },
    },
  };
  const sourceShapes = {
    scaled: [2, 4],
    pinned: [99],
    blank: [2, 4],
    out: [5],
    derived: [6],
    innerOut: [7],
  };
  const before = clone(doc);
  const capped = captureClipboard(doc, [], [
    { kind: "variable", name: "scaled" },
    { kind: "variable", name: "pinned" },
    { kind: "variable", name: "blank" },
    { kind: "variable", name: "derived" },
    { kind: "variable", name: "innerOut" },
    { kind: "module", name: "join" },
    { kind: "module", name: "writer" },
    { kind: "subgraph", name: "group" },
  ], new Set(), [], sourceShapes);
  assert.equal(capped.ok, true);
  assert.deepEqual(doc, before);
  assert.deepEqual(capped.clipboard.variables.scaled, { dtype: "float32", shape: [2, 4] });
  assert.deepEqual(capped.clipboard.variables.pinned, { dtype: "float32", shape: [8] });
  assert.deepEqual(capped.clipboard.variables.blank, { dtype: "float32", shape: [2, 4] });
  assert.deepEqual(capped.clipboard.variables.derived, { dtype: "float32" });
  assert.equal(Object.hasOwn(capped.clipboard.variables.derived, "shape"), false);
  assert.deepEqual(capped.clipboard.variables.innerOut, { dtype: "float32" });
  assert.equal(Object.hasOwn(capped.clipboard.variables.innerOut, "shape"), false);
  assert.notEqual(capped.clipboard.variables.scaled.shape, sourceShapes.scaled);
  assert.equal(Object.hasOwn(capped.clipboard.variables, "out"), false);
  assert.deepEqual(sourceShapes.scaled, [2, 4]);

  const result = pasteClipboard(doc, [], capped.clipboard);
  assert.equal(result.ok, true);
  assert.deepEqual(doc, before);
  assert.deepEqual(result.doc.variables.scaled_copy, { dtype: "float32", shape: [2, 4] });
  assert.deepEqual(result.doc.variables.pinned_copy, { dtype: "float32", shape: [8] });
  assert.deepEqual(result.doc.variables.blank_copy, { dtype: "float32", shape: [2, 4] });
  assert.deepEqual(result.doc.variables.derived_copy, { dtype: "float32" });
  assert.equal(Object.hasOwn(result.doc.variables.derived_copy, "shape"), false);
  assert.deepEqual(result.doc.variables.innerOut_copy, { dtype: "float32" });
  assert.equal(Object.hasOwn(result.doc.variables.innerOut_copy, "shape"), false);
  assert.deepEqual(result.doc.variables.out_copy, { dtype: "float32" });
  assert.equal(Object.hasOwn(result.doc.variables.out_copy, "shape"), false);
  assert.equal(Object.hasOwn(doc.variables.scaled, "shape"), false);
  assert.deepEqual(doc.variables.blank, { dtype: "float32", shape: [] });
  assert.deepEqual(doc.variables.pinned, { dtype: "float32", shape: [8] });
  assert.equal(Object.hasOwn(doc.variables.out, "shape"), false);
  assert.equal(Object.hasOwn(doc.variables.derived, "shape"), false);
  assert.equal(Object.hasOwn(doc.variables.innerOut, "shape"), false);
  assert.deepEqual(result.doc.modules.join_copy, {
    op: "concat", inputs: ["scaled_copy", "pinned_copy", "blank_copy"], outputs: ["out_copy"], axis: 1,
  });
  assert.deepEqual(result.doc.modules.writer_copy, {
    op: "scale", inputs: ["pinned_copy"], outputs: ["derived_copy"],
  });
  assert.deepEqual(result.doc.modules.group_copy.modules.nestedWriter, {
    op: "nested", inputs: ["pinned_copy"], outputs: ["innerOut_copy"],
  });
  assert.deepEqual(result.created.modules, ["join_copy", "writer_copy", "group_copy"]);
  assert.deepEqual(result.created.variables, [
    "scaled_copy", "pinned_copy", "blank_copy", "derived_copy", "innerOut_copy", "out_copy",
  ]);
  assert.equal(result.needsPut, true);
  result.doc.variables.scaled_copy.shape[0] = 777;
  result.doc.variables.pinned_copy.shape[0] = 111;
  assert.deepEqual(capped.clipboard.variables.scaled, { dtype: "float32", shape: [2, 4] });
  assert.deepEqual(capped.clipboard.variables.pinned, { dtype: "float32", shape: [8] });
  assert.deepEqual(doc, before);
});

test("test_inferred_shape_pin_skips_draft_writers_and_accepts_only_valid_nonempty_shapes", () => {
  const draftDoc = {
    version: 2,
    variables: { d: { dtype: "float32" }, untouched: { dtype: "float32" } },
    modules: {
      dWriter: { op: "dop", inputs: ["untouched"], outputs: ["d"] },
    },
  };
  const draftBefore = clone(draftDoc);
  const drafts = new Set([JSON.stringify(["dWriter"])]);
  const capped = captureClipboard(draftDoc, [], [
    { kind: "variable", name: "d" },
    { kind: "module", name: "dWriter" },
  ], drafts, [], { d: [7, 2], untouched: [3] });
  assert.equal(capped.ok, true);
  assert.deepEqual(draftDoc, draftBefore);
  assert.deepEqual(capped.clipboard.variables.d, { dtype: "float32", shape: [7, 2] });
  const result = pasteClipboard(draftDoc, [], capped.clipboard, drafts);
  assert.equal(result.ok, true);
  assert.deepEqual(draftDoc, draftBefore);
  assert.deepEqual(result.doc.variables.d_copy, { dtype: "float32", shape: [7, 2] });
  assert.deepEqual(result.doc.modules.dWriter_copy, {
    op: "dop", inputs: ["untouched"], outputs: ["d_copy"],
  });
  assert.deepEqual(result.created, {
    modules: ["dWriter_copy"], variables: ["d_copy"], drafts: [JSON.stringify(["dWriter_copy"])],
  });
  assert.deepEqual(result.drafts, new Set([JSON.stringify(["dWriter"]), JSON.stringify(["dWriter_copy"])]));
  assert.equal(result.needsPut, true);

  const plain = {
    version: 2,
    variables: { scaled: { dtype: "float32" }, blank: { dtype: "float32", shape: [] } },
    modules: { reader: { op: "reader", inputs: ["scaled"], outputs: [] } },
  };
  const plainBefore = clone(plain);
  const emptyShapes = captureClipboard(plain, [], [{ kind: "variable", name: "scaled" }], new Set(), [], {});
  assert.equal(emptyShapes.ok, true);
  assert.deepEqual(emptyShapes.clipboard.variables.scaled, { dtype: "float32" });
  assert.equal(Object.hasOwn(emptyShapes.clipboard.variables.scaled, "shape"), false);
  const missingShapes = captureClipboard(plain, [], [{ kind: "variable", name: "scaled" }]);
  assert.equal(missingShapes.ok, true);
  assert.deepEqual(missingShapes.clipboard, emptyShapes.clipboard);
  const emptyResult = pasteClipboard(plain, [], emptyShapes.clipboard);
  assert.equal(emptyResult.ok, true);
  assert.deepEqual(emptyResult.doc.variables.scaled_copy, { dtype: "float32" });
  assert.equal(Object.hasOwn(emptyResult.doc.variables.scaled_copy, "shape"), false);
  assert.deepEqual(plain, plainBefore);

  const invalidTables = [
    { scaled: [] },
    { scaled: "2,4" },
    { scaled: null },
    { scaled: [null] },
    { scaled: [-1] },
    { scaled: [2, ""] },
    null,
    [],
  ];
  for (const shapes of invalidTables) {
    const invalid = captureClipboard(plain, [], [{ kind: "variable", name: "scaled" }], new Set(), [], shapes);
    assert.equal(invalid.ok, true);
    assert.deepEqual(invalid.clipboard.variables.scaled, { dtype: "float32" });
    assert.equal(Object.hasOwn(invalid.clipboard.variables.scaled, "shape"), false);
  }
  const blankCap = captureClipboard(plain, [], [{ kind: "variable", name: "blank" }], new Set(), [], { blank: [] });
  assert.equal(blankCap.ok, true);
  assert.deepEqual(blankCap.clipboard.variables.blank, { dtype: "float32", shape: [] });
  assert.deepEqual(plain, plainBefore);
});

test("test_paste_reports_new_variable_mapping_for_selected_and_implicit_outputs", () => {
  const source = {
    version: 2,
    variables: {
      x: { dtype: "float32", shape: [2] },
      shared: { dtype: "float32" },
      scaled: { dtype: "float32", shape: [2] },
    },
    modules: {
      scale: { op: "scale", inputs: ["x", "shared"], outputs: ["scaled"] },
    },
  };
  const before = clone(source);
  const capped = captureClipboard(source, [], [{ kind: "module", name: "scale" }]);
  assert.equal(capped.ok, true);
  const result = pasteClipboard(source, [], capped.clipboard);
  assert.equal(result.ok, true);
  assert.ok(result.variableMap instanceof Map);
  assert.deepEqual([...result.variableMap.entries()], [["scaled", "scaled_copy"]]);
  assert.equal(result.variableMap.has("x"), false, "shared inputs are not new variables");
  assert.equal(result.variableMap.has("shared"), false, "shared inputs are not new variables");
  assert.deepEqual(source, before);

  const withSelected = captureClipboard(source, [], [
    { kind: "variable", name: "x" },
    { kind: "module", name: "scale" },
  ]);
  const both = pasteClipboard(source, [], withSelected.clipboard);
  assert.equal(both.ok, true);
  assert.deepEqual([...both.variableMap.entries()], [
    ["x", "x_copy"], ["scaled", "scaled_copy"],
  ]);
  assert.equal(Object.hasOwn(both.doc.variables, "x_copy"), true);
  assert.equal(Object.hasOwn(both.doc.variables, "scaled_copy"), true);
  assert.equal(Object.hasOwn(both.doc.variables, "shared_copy"), false);

  const again = pasteClipboard(source, [], capped.clipboard);
  assert.equal(again.ok, true);
  assert.deepEqual([...again.variableMap.entries()], [["scaled", "scaled_copy"]]);
  assert.notEqual(again.variableMap, result.variableMap);

  const special = JSON.parse(
    "{\"version\":2,\"variables\":{\"shared\":{\"dtype\":\"float32\"},\"__proto__\":{\"dtype\":\"float32\"},\"constructor\":{\"dtype\":\"float32\"}},\"modules\":{\"scale\":{\"op\":\"scale\",\"inputs\":[\"shared\"],\"outputs\":[\"__proto__\",\"constructor\"]}}}",
  );
  const specialCap = captureClipboard(special, [], [{ kind: "module", name: "scale" }]);
  assert.equal(specialCap.ok, true);
  const specialResult = pasteClipboard(special, [], specialCap.clipboard);
  assert.equal(specialResult.ok, true);
  assert.ok(specialResult.variableMap instanceof Map);
  assert.equal(Object.getPrototypeOf(specialResult.variableMap), Map.prototype);
  assert.deepEqual([...specialResult.variableMap.entries()], [
    ["__proto__", "__proto___copy"], ["constructor", "constructor_copy"],
  ]);
  assert.equal(specialResult.variableMap.get("__proto__"), "__proto___copy");
  assert.equal(specialResult.variableMap.get("constructor"), "constructor_copy");
  assert.equal(specialResult.variableMap.has("shared"), false);
  assert.equal(specialResult.variableMap.has("toString"), false);
  assert.equal(({}).polluted, undefined);
});
