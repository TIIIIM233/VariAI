import test from "node:test";
import assert from "node:assert/strict";

import {
  addVariable, renameVariable, setVariable, visibleVariables,
} from "../../src/vari_ai/app/static/doc.mjs";
import { captureClipboard, pasteClipboard } from "../../src/vari_ai/app/static/clipboard.mjs";
import {
  planReleaseSubgraph, releaseBlockReason,
} from "../../src/vari_ai/app/static/subgraph-release.mjs";
import { subgraphBoundary } from "../../src/vari_ai/app/static/layout.mjs";

const snapshot = (value) => JSON.stringify(value);

/** A normalized one-level subgraph with embedded W/b and nested embedded K. */
function embeddedDoc(extraRootVariables = {}) {
  return {
    version: 2,
    variables: {
      X: { dtype: "float32", shape: [8, 4] },
      Y: { dtype: "float32", shape: [8, 4] },
      ...extraRootVariables,
    },
    modules: {
      inst: {
        variables: {
          W: { dtype: "float32", shape: [8, 4], description: "权重", embedded: "W" },
          b: { dtype: "float32", shape: [1, 4], description: "偏置", embedded: "b" },
          Z: { dtype: "float32", shape: [8, 4] },
          T: { dtype: "float32", shape: [8, 4] },
        },
        modules: {
          mm: { op: "mul", inputs: ["X", "W"], outputs: ["Z"] },
          addb: { op: "add", inputs: ["Z", "b"], outputs: ["T"] },
          inner: {
            variables: {
              K: { dtype: "float32", shape: [4], description: "内部系数", embedded: "K" },
              P: { dtype: "float32", shape: [8, 4] },
              Q: { dtype: "float32", shape: [8, 4] },
            },
            modules: {
              use: { op: "mul", inputs: ["T", "K"], outputs: ["P"] },
              usew: { op: "add", inputs: ["P", "W"], outputs: ["Q"] },
              finish: { op: "add", inputs: ["Q", "Q"], outputs: ["Y"] },
            },
          },
        },
      },
    },
  };
}

/** A subgraph nested one layer below root, with its own embedded declaration. */
function nestedEmbeddedDoc() {
  return {
    version: 2,
    variables: {
      X: { dtype: "float32", shape: [8, 4] },
      Y: { dtype: "float32", shape: [8, 4] },
    },
    modules: {
      outer: {
        variables: {},
        modules: {
          block: {
            variables: {
              W: { dtype: "float32", shape: [8, 4], embedded: "W" },
              h: { dtype: "float32", shape: [8, 4] },
            },
            modules: {
              m: { op: "mul", inputs: ["X", "W"], outputs: ["h"] },
              out: { op: "add", inputs: ["h", "h"], outputs: ["Y"] },
            },
          },
        },
      },
    },
  };
}

// --- layout: embedded declarations stay local -----------------------------

test("布局边界只按局部声明排除内嵌输入：父层看不到 W、b，嵌套看不到 K", () => {
  const doc = embeddedDoc();
  assert.deepEqual(subgraphBoundary(doc, [], "inst"), { inputs: ["X"], outputs: ["Y"] });
  assert.deepEqual(subgraphBoundary(doc, ["inst"], "inner"), {
    inputs: ["T", "W"],
    outputs: ["Y"],
  });
  assert.equal(subgraphBoundary(doc, ["inst"], "inner").inputs.includes("K"), false);
});

// --- clipboard: copying a whole subgraph ----------------------------------

test("复制整子图保留 embedded、当前值与嵌套标记；父图不新增 W/b，只补输出副本", () => {
  const doc = embeddedDoc();
  doc.modules.inst.variables.W.dtype = "float64";
  doc.modules.inst.variables.W.shape = [8, 8];
  doc.modules.inst.variables.b.shape = [8, 8];
  const before = snapshot(doc);
  const captured = captureClipboard(doc, [], [{ kind: "subgraph", name: "inst" }], new Set(), [], {});
  assert.equal(captured.ok, true, JSON.stringify(captured.issues));
  assert.equal(snapshot(doc), before, "捕获不得改动原文档");
  const pasted = pasteClipboard(doc, [], captured.clipboard, new Set(), {});
  assert.equal(pasted.ok, true, JSON.stringify(pasted.issues));
  assert.equal(snapshot(doc), before, "粘贴不得改动原文档");
  const next = pasted.doc;
  // 内嵌的输入名不进入父作用域，只新增被写出的输出副本。
  assert.deepEqual(Object.keys(next.variables), ["X", "Y", "Y_copy"]);
  for (const name of ["W", "b", "Z", "T", "K", "P", "Q"]) {
    assert.equal(Object.hasOwn(next.variables, name), false, "父图不应冒出变量 " + name);
  }
  // 副本逐字段保留当前值、description、embedded 与嵌套标记。
  assert.deepEqual(next.modules.inst_copy.variables, doc.modules.inst.variables);
  assert.deepEqual(next.modules.inst_copy.modules.inner.variables.K, {
    dtype: "float32", shape: [4], description: "内部系数", embedded: "K",
  });
  assert.deepEqual(next.modules.inst_copy.variables.W, {
    dtype: "float64", shape: [8, 8], description: "权重", embedded: "W",
  });
  assert.equal(next.modules.inst_copy.modules.inner.modules.usew.inputs[1], "W");
  assert.deepEqual(subgraphBoundary(next, [], "inst_copy"), {
    inputs: ["X"], outputs: ["Y_copy"],
  });
  assert.deepEqual(subgraphBoundary(next, [], "inst"), { inputs: ["X"], outputs: ["Y"] });
  // 副本独立：改副本的形状和嵌套标记不影响原实例。
  assert.notEqual(next.modules.inst_copy.variables.W, doc.modules.inst.variables.W);
  assert.notEqual(next.modules.inst_copy.modules.inner.variables.K, doc.modules.inst.modules.inner.variables.K);
  next.modules.inst_copy.variables.W.shape[0] = 99;
  next.modules.inst_copy.variables.W.embedded = "OTHER";
  assert.deepEqual(doc.modules.inst.variables.W, {
    dtype: "float64", shape: [8, 8], description: "权重", embedded: "W",
  });
});

test("复制整子图不捕获父图同名变量，也不把内嵌项当成父层输入", () => {
  const doc = embeddedDoc({ W: { dtype: "float32", shape: [8, 4], description: "父层同名" } });
  const parentW = snapshot(doc.variables.W);
  const captured = captureClipboard(doc, [], [{ kind: "subgraph", name: "inst" }], new Set(), [], {});
  assert.equal(captured.ok, true, JSON.stringify(captured.issues));
  const pasted = pasteClipboard(doc, [], captured.clipboard, new Set(), {});
  assert.equal(pasted.ok, true, JSON.stringify(pasted.issues));
  const next = pasted.doc;
  assert.equal(snapshot(next.variables.W), parentW, "父层同名变量保持原值");
  assert.deepEqual(Object.keys(next.variables), ["X", "Y", "W", "Y_copy"]);
  assert.equal(Object.hasOwn(next.variables, "b"), false);
  assert.equal(Object.hasOwn(next.variables, "W_copy"), false);
  assert.deepEqual(next.modules.inst_copy.variables.W, {
    dtype: "float32", shape: [8, 4], description: "权重", embedded: "W",
  });
  assert.deepEqual(subgraphBoundary(next, [], "inst_copy"), {
    inputs: ["X"], outputs: ["Y_copy"],
  });
  // 再粘贴一份：两个副本彼此独立，不共享内嵌值，也不动父层 W。
  const again = pasteClipboard(next, [], captured.clipboard, new Set(), {});
  assert.equal(again.ok, true, JSON.stringify(again.issues));
  assert.ok(Object.hasOwn(again.doc.modules, "inst_copy_2"));
  assert.notEqual(again.doc.modules.inst_copy.variables.W, again.doc.modules.inst_copy_2.variables.W);
  assert.equal(snapshot(again.doc.variables.W), parentW);
  assert.equal(Object.hasOwn(again.doc.variables, "b"), false);
});

// --- clipboard: copying one variable --------------------------------------

test("复制单个内嵌变量只生成普通声明：不带 embedded、不改原值", () => {
  const doc = embeddedDoc();
  const before = snapshot(doc);
  const captured = captureClipboard(doc, ["inst"], [{ kind: "variable", name: "W" }], new Set(), [], {});
  assert.equal(captured.ok, true, JSON.stringify(captured.issues));
  assert.deepEqual(captured.clipboard.variables.W, {
    dtype: "float32", shape: [8, 4], description: "权重",
  });
  assert.equal(Object.hasOwn(captured.clipboard.variables.W, "embedded"), false);
  assert.equal(snapshot(doc), before, "捕获不得改动原声明");
  const pasted = pasteClipboard(doc, ["inst"], captured.clipboard, new Set(), {});
  assert.equal(pasted.ok, true, JSON.stringify(pasted.issues));
  assert.equal(snapshot(doc), before, "粘贴不得改动原文档");
  const next = pasted.doc.modules.inst.variables;
  assert.deepEqual(next.W_copy, { dtype: "float32", shape: [8, 4], description: "权重" });
  assert.equal(Object.hasOwn(next.W_copy, "embedded"), false);
  assert.deepEqual(next.W, {
    dtype: "float32", shape: [8, 4], description: "权重", embedded: "W",
  });
  assert.equal(next.b.embedded, "b");
  assert.equal(next.W_copy.dtype, next.W.dtype);
  assert.notEqual(next.W_copy.shape, next.W.shape, "副本形状独立");
});

// --- detached ordinary subgraph: direct declaration edits -----------------

test("解除绑定后仍可直接改内嵌声明的 dtype/shape，并保留标记与说明", () => {
  const doc = embeddedDoc();
  setVariable(doc, ["inst"], "W", { dtype: "float64", shape: [8, 8] });
  assert.deepEqual(doc.modules.inst.variables.W, {
    dtype: "float64", shape: [8, 8], description: "权重", embedded: "W",
  });
  setVariable(doc, ["inst"], "b", { shape: null });
  assert.deepEqual(doc.modules.inst.variables.b, {
    dtype: "float32", description: "偏置", embedded: "b",
  });
  // 嵌套标记与其余变量不受影响。
  assert.deepEqual(doc.modules.inst.modules.inner.variables.K, {
    dtype: "float32", shape: [4], description: "内部系数", embedded: "K",
  });
  assert.equal(visibleVariables(doc, ["inst"]).W.embedded, "W");
});

test("解除绑定后重命名内嵌声明仍保留稳定标识并改写内部读取端口", () => {
  const doc = embeddedDoc();
  renameVariable(doc, ["inst"], "W", "Wt");
  assert.equal(Object.hasOwn(doc.modules.inst.variables, "W"), false);
  assert.deepEqual(doc.modules.inst.variables.Wt, {
    dtype: "float32", shape: [8, 4], description: "权重", embedded: "W",
  });
  assert.deepEqual(doc.modules.inst.modules.mm.inputs, ["X", "Wt"]);
  assert.deepEqual(doc.modules.inst.modules.inner.modules.usew.inputs, ["P", "Wt"]);
  assert.equal(doc.modules.inst.modules.inner.variables.K.embedded, "K");
});

test("普通补丁不能写入或改写 embedded：VARIABLE_KEYS 没有放宽", () => {
  const doc = embeddedDoc();
  const before = snapshot(doc);
  assert.throws(() => setVariable(doc, ["inst"], "W", { embedded: "W2" }), /embedded|不支持字段/);
  assert.equal(snapshot(doc), before, "被拒绝的补丁不能留下任何部分修改");
  assert.throws(() => setVariable(doc, ["inst"], "W", { dtype: "int32", embedded: "W2" }), /embedded|不支持字段/);
  assert.equal(snapshot(doc), before);
  assert.throws(() => addVariable(doc, [], "E", { dtype: "float32", embedded: "E" }), /embedded|不支持字段/);
  assert.throws(() => addVariable(doc, ["inst"], "E", { dtype: "float32", embedded: "E" }), /embedded|不支持字段/);
  assert.equal(snapshot(doc), before, "新增被拒绝时文档保持原样");
});

// --- release one level: embedded declarations become ordinary ------------

test("解除一层组合：直属 embedded 变普通变量，保留 dtype/shape/description，嵌套标记原样", () => {
  const doc = embeddedDoc();
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "inst");
  assert.equal(snapshot(doc), before, "计划不得改动输入文档");
  const next = plan.doc;
  assert.deepEqual(Object.keys(next.variables), ["X", "Y", "W", "b", "Z", "T"]);
  assert.deepEqual(next.variables.W, { dtype: "float32", shape: [8, 4], description: "权重" });
  assert.deepEqual(next.variables.b, { dtype: "float32", shape: [1, 4], description: "偏置" });
  for (const body of Object.values(next.variables)) {
    assert.equal(Object.hasOwn(body, "embedded"), false, "父层直属变量不得保留 embedded");
  }
  assert.deepEqual(next.modules.inner.variables, doc.modules.inst.modules.inner.variables);
  assert.equal(next.modules.inner.variables.K.embedded, "K");
  assert.equal(Object.hasOwn(next.modules.inner.variables.P, "embedded"), false);
  assert.deepEqual(Object.keys(next.modules), ["mm", "addb", "inner"]);
  assert.deepEqual(next.modules.mm.inputs, ["X", "W"]);
  assert.deepEqual(next.modules.addb.inputs, ["Z", "b"]);
  assert.deepEqual(next.modules.inner.modules.usew.inputs, ["P", "W"]);
  assert.deepEqual([...plan.variableNames], [["W", "W"], ["b", "b"], ["Z", "Z"], ["T", "T"]]);
  assert.deepEqual(plan.renames, []);
  assert.deepEqual(subgraphBoundary(next, [], "inner"), { inputs: ["T", "W"], outputs: ["Y"] });
});

test("解除一层组合：父层同名时安全重命名并改写各层端口，原父层变量不变", () => {
  const doc = embeddedDoc({ W: { dtype: "float32", shape: [8, 4], description: "父层权重" } });
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "inst");
  assert.equal(snapshot(doc), before);
  const next = plan.doc;
  assert.deepEqual(Object.keys(next.variables), ["X", "Y", "W", "W_2", "b", "Z", "T"]);
  assert.deepEqual(next.variables.W, { dtype: "float32", shape: [8, 4], description: "父层权重" });
  assert.deepEqual(next.variables.W_2, { dtype: "float32", shape: [8, 4], description: "权重" });
  assert.equal(Object.hasOwn(next.variables.W_2, "embedded"), false);
  assert.equal(Object.hasOwn(next.variables.b, "embedded"), false);
  assert.deepEqual(next.modules.mm.inputs, ["X", "W_2"]);
  assert.deepEqual(next.modules.inner.modules.usew.inputs, ["P", "W_2"]);
  assert.deepEqual([...plan.variableNames], [["W", "W_2"], ["b", "b"], ["Z", "Z"], ["T", "T"]]);
  assert.deepEqual(plan.renames, [{ kind: "variable", from: "W", to: "W_2" }]);
  assert.equal(next.modules.inner.variables.K.embedded, "K");
  assert.deepEqual(subgraphBoundary(next, [], "inner"), { inputs: ["T", "W_2"], outputs: ["Y"] });
});

test("解除一层组合：后缀避开下方作用域已有声明，内嵌转普通后仍可安全重命名", () => {
  const doc = embeddedDoc({ W: { dtype: "float32", shape: [8, 4] } });
  doc.modules.inst.modules.inner.variables.W_2 = { dtype: "float32", shape: [4] };
  const plan = planReleaseSubgraph(doc, [], "inst");
  assert.equal(plan.variableNames.get("W"), "W_3");
  const next = plan.doc;
  assert.deepEqual(next.modules.mm.inputs, ["X", "W_3"]);
  assert.deepEqual(next.modules.inner.modules.usew.inputs, ["P", "W_3"]);
  assert.deepEqual(next.modules.inner.variables.W_2, { dtype: "float32", shape: [4] });
  assert.equal(Object.hasOwn(next.variables.W_3, "embedded"), false);
  assert.equal(next.variables.W_3.description, "权重");
});

test("解除一层组合：把内嵌声明移入非根父作用域会暴露为父层输入，明确拒绝而非默默改写", () => {
  const doc = nestedEmbeddedDoc();
  const before = snapshot(doc);
  const reason = releaseBlockReason(doc, ["outer"], "block");
  assert.notEqual(reason, "");
  assert.match(reason, /内嵌/);
  assert.match(reason, /无损|不能释放/);
  assert.throws(() => planReleaseSubgraph(doc, ["outer"], "block"), /内嵌|无损/);
  assert.equal(snapshot(doc), before, "拒绝释放不得改动文档");
  // 同一作用域里的普通子图（无直属内嵌声明）仍可释放。
  assert.equal(releaseBlockReason(doc, [], "outer"), "");
});

test("解除一层组合：兄弟子图的内嵌变量不占父层可见名，释放私有同名变量保留原名", () => {
  const doc = {
    version: 2,
    variables: {
      X: { dtype: "float32", shape: [8, 4] },
      Oa: { dtype: "float32", shape: [8, 4] },
      Ob: { dtype: "float32", shape: [8, 4] },
    },
    modules: {
      a: {
        variables: { W: { dtype: "float32", shape: [8, 4], embedded: "W" } },
        modules: { la: { op: "mul", inputs: ["X", "W"], outputs: ["Oa"] } },
      },
      b: {
        variables: { W: { dtype: "float32", shape: [8, 4] } },
        modules: {
          make: { op: "mul", inputs: ["X", "X"], outputs: ["W"] },
          use: { op: "add", inputs: ["W", "W"], outputs: ["Ob"] },
        },
      },
    },
  };
  assert.deepEqual(subgraphBoundary(doc, [], "a"), { inputs: ["X"], outputs: ["Oa"] });
  const plan = planReleaseSubgraph(doc, [], "b");
  assert.deepEqual(plan.renames, []);
  assert.deepEqual(plan.variableNames, new Map([["W", "W"]]));
  assert.deepEqual(plan.doc.variables.W, { dtype: "float32", shape: [8, 4] });
  assert.deepEqual(plan.doc.variables.W.embedded, undefined);
  assert.equal(plan.doc.modules.a.variables.W.embedded, "W");
  assert.deepEqual(plan.doc.modules.use.inputs, ["W", "W"]);
});

// --- binding lock and lossless refusal ------------------------------------

test("绑定锁优先：实例绑定、子树内绑定仍阻止释放且不改文档或内嵌标记", () => {
  const doc = embeddedDoc();
  const before = snapshot(doc);
  const instanceBindings = [{
    path: [], name: "inst", instanceId: "inst-1", moduleId: "m1", version: 1, definitionDigest: "d1",
  }];
  const bindingsBefore = snapshot(instanceBindings);
  const reason = releaseBlockReason(doc, [], "inst", { bindings: instanceBindings });
  assert.match(reason, /锁定|共享/);
  assert.throws(() => planReleaseSubgraph(doc, [], "inst", { bindings: instanceBindings }));
  assert.equal(snapshot(doc), before);
  assert.equal(snapshot(instanceBindings), bindingsBefore);
  const innerBindings = [{
    path: ["inst"], name: "inner", instanceId: "inner-1", moduleId: "m2", version: 1, definitionDigest: "d2",
  }];
  const innerReason = releaseBlockReason(doc, [], "inst", { bindings: innerBindings });
  assert.match(innerReason, /内部包含已绑定|锁定/);
  assert.throws(() => planReleaseSubgraph(doc, [], "inst", { bindings: innerBindings }));
  assert.equal(snapshot(doc), before);
  assert.equal(doc.modules.inst.variables.W.embedded, "W");
  assert.equal(doc.modules.inst.modules.inner.variables.K.embedded, "K");
});

test("无法无损迁移的直属内嵌声明（坏标记、重复标识、未知字段）明确拒绝", () => {
  const badMarker = embeddedDoc();
  badMarker.modules.inst.variables.W.embedded = 7;
  const badMarkerBefore = snapshot(badMarker);
  const badMarkerReason = releaseBlockReason(badMarker, [], "inst");
  assert.match(badMarkerReason, /内嵌|embedded/);
  assert.match(badMarkerReason, /无损|不能释放/);
  assert.throws(() => planReleaseSubgraph(badMarker, [], "inst"), /内嵌|embedded|无损/);
  assert.equal(snapshot(badMarker), badMarkerBefore);

  const duplicate = embeddedDoc();
  duplicate.modules.inst.variables.b.embedded = "W";
  const duplicateReason = releaseBlockReason(duplicate, [], "inst");
  assert.match(duplicateReason, /内嵌|embedded|重复/);
  assert.match(duplicateReason, /无损|不能释放/);
  assert.throws(() => planReleaseSubgraph(duplicate, [], "inst"), /内嵌|embedded|重复/);

  const extraField = embeddedDoc();
  extraField.modules.inst.variables.W.note = "保留我";
  const extraBefore = snapshot(extraField);
  const extraReason = releaseBlockReason(extraField, [], "inst");
  assert.match(extraReason, /字段|note/);
  assert.match(extraReason, /无损|不能释放/);
  assert.throws(() => planReleaseSubgraph(extraField, [], "inst"), /字段|note/);
  assert.equal(snapshot(extraField), extraBefore);
});
