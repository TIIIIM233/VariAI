import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyDoc, addVariable, addModule, addSubgraph, groupModulesIntoSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import {
  releaseBlockReason, planReleaseSubgraph,
} from "../../src/vari_ai/app/static/subgraph-release.mjs";
import * as releaseModule from "../../src/vari_ai/app/static/subgraph-release.mjs";
import { originKey, publishTargetOptions } from "../../src/vari_ai/app/static/subgraph.mjs";
import { captureSnapshot, restoreSnapshot, sameSnapshot } from "../../src/vari_ai/app/static/history.mjs";

function snapshot(value) {
  return JSON.stringify(value);
}

function hintsSnapshot(hints) {
  return JSON.stringify([...hints.entries()]);
}

function originRecord(id, name, version = 1) {
  return {
    moduleId: "module-" + id,
    moduleName: name,
    version,
    definitionDigest: "digest-" + id,
  };
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value, enumerable: true, writable: true, configurable: true,
  });
  return target;
}

function blockingReason(doc, path, name, options) {
  const reason = releaseBlockReason(doc, path, name, options);
  assert.equal(typeof reason, "string");
  assert.notEqual(reason, "");
  assert.match(reason, /[\u4e00-\u9fff]/);
  return reason;
}

function assertRejected(doc, path, name, options) {
  const before = snapshot(doc);
  const reason = blockingReason(doc, path, name, options);
  assert.throws(
    () => planReleaseSubgraph(doc, path, name, options),
    (error) => error instanceof Error && /[\u4e00-\u9fff]/.test(error.message),
  );
  assert.equal(snapshot(doc), before, "拒绝释放不得改动文档");
  return reason;
}

function basicDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32", shape: ["B", "N"] });
  addVariable(doc, [], "y", { dtype: "float32", shape: ["B", "N"] });
  addVariable(doc, [], "out", { dtype: "float32" });
  addModule(doc, [], "pre", "scale", ["x"], ["out"], { alpha: 0.5, nested: { k: [1, 2] } });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "t", { dtype: "float32", shape: ["B", 4] });
  addVariable(doc, ["block"], "q", { dtype: "int32" });
  addModule(doc, ["block"], "scale", "scale", ["x", "x"], ["t"], {});
  addModule(doc, ["block"], "join", "join", ["t", "q"], ["y"], { axis: 3 });
  addSubgraph(doc, ["block"], "inner");
  addVariable(doc, ["block", "inner"], "innerV", { dtype: "float32" });
  addModule(doc, ["block", "inner"], "deep", "mul", ["t", "innerV"], [], {});
  addModule(doc, [], "post", "sink", ["y"], [], {});
  return doc;
}

function lockDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "rootLeaf", "sink", ["x"], [], {});
  addSubgraph(doc, [], "outer");
  addVariable(doc, ["outer"], "v", { dtype: "int32" });
  addModule(doc, ["outer"], "outerLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["outer"], "block");
  addVariable(doc, ["outer", "block"], "t", { dtype: "float32" });
  addModule(doc, ["outer", "block"], "leaf", "op", ["t", "x"], [], {});
  addSubgraph(doc, ["outer", "block"], "inner");
  addModule(doc, ["outer", "block", "inner"], "deepLeaf", "op", ["t"], [], {});
  addSubgraph(doc, [], "sibling");
  addModule(doc, ["sibling"], "sibLeaf", "op", ["x"], [], {});
  return doc;
}

function draftDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addModule(doc, [], "parentDraft", "draftOp", [], [], {});
  addSubgraph(doc, [], "block");
  addModule(doc, ["block"], "leaf", "add", ["x", "x"], [], {});
  addSubgraph(doc, ["block"], "inner");
  addModule(doc, ["block", "inner"], "nestedDraft", "draftOp", [], [], {});
  addSubgraph(doc, [], "sibling");
  addModule(doc, ["sibling"], "sibDraft", "draftOp", [], [], {});
  return doc;
}

test("释放把直接下级模块和私有变量移到上一级，保留顺序、原字段并返回上级选区", () => {
  const doc = basicDoc();
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.equal(snapshot(doc), before, "计划不得改动输入文档");
  const next = plan.doc;
  assert.notEqual(next, doc);
  assert.deepEqual(Object.keys(next), ["version", "variables", "modules"]);
  assert.deepEqual(Object.keys(next.variables), ["x", "y", "out", "t", "q"]);
  assert.deepEqual(Object.keys(next.modules), ["pre", "scale", "join", "inner", "post"]);
  assert.equal(Object.hasOwn(next.modules, "block"), false);
  assert.deepEqual([...plan.moduleNames], [["scale", "scale"], ["join", "join"], ["inner", "inner"]]);
  assert.deepEqual([...plan.variableNames], [["t", "t"], ["q", "q"]]);
  assert.deepEqual(plan.items, [
    { kind: "module", path: [], name: "scale" },
    { kind: "module", path: [], name: "join" },
    { kind: "subgraph", path: [], name: "inner" },
    { kind: "variable", path: [], name: "t" },
    { kind: "variable", path: [], name: "q" },
  ]);
  assert.deepEqual(plan.renames, []);
  assert.deepEqual(next.modules.scale, doc.modules.block.modules.scale);
  assert.deepEqual(next.modules.join, doc.modules.block.modules.join);
  assert.deepEqual(next.modules.inner, doc.modules.block.modules.inner);
  assert.deepEqual(next.variables.t, { dtype: "float32", shape: ["B", 4] });
  assert.deepEqual(next.variables.q, { dtype: "int32" });
  assert.deepEqual(next.variables.x, doc.variables.x);
  assert.deepEqual(next.variables.y, doc.variables.y);
  assert.deepEqual(next.variables.out, doc.variables.out);
  assert.deepEqual(next.modules.pre, doc.modules.pre);
  assert.deepEqual(next.modules.post, doc.modules.post);
  assert.deepEqual(JSON.parse(snapshot(next)), next, "结果必须可 JSON 往返");
  next.variables.t.shape[0] = "mutated";
  assert.equal(snapshot(doc), before, "返回文档必须与输入完全独立");
});

test("父作用域冲突按顺序确定改名，保留未冲突原名且只改写真正引用私有变量的端口", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "b", { dtype: "float32", shape: [2] });
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addModule(doc, [], "m", "existing", ["x"], [], { keep: true });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "b", { dtype: "float32", shape: ["B"] });
  addVariable(doc, ["block"], "b_2", { dtype: "float32", shape: ["K"] });
  addVariable(doc, ["block"], "v", { dtype: "int32" });
  addModule(doc, ["block"], "m", "opA", ["b", "b_2", "x"], ["v"], { alpha: 0.5 });
  addModule(doc, ["block"], "m_2", "opB", ["v", "b"], [], {});
  addSubgraph(doc, ["block"], "sub");
  addModule(doc, ["block", "sub"], "deep", "opC", ["b_2", "b"], [], {});
  addModule(doc, [], "after", "sink", ["y"], [], {});
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.equal(snapshot(doc), before);
  const next = plan.doc;
  assert.deepEqual(Object.keys(next.variables), ["b", "x", "y", "b_3", "b_2", "v"]);
  assert.deepEqual(Object.keys(next.modules), ["m", "m_3", "m_2", "sub", "after"]);
  assert.deepEqual([...plan.moduleNames], [["m", "m_3"], ["m_2", "m_2"], ["sub", "sub"]]);
  assert.deepEqual([...plan.variableNames], [["b", "b_3"], ["b_2", "b_2"], ["v", "v"]]);
  assert.deepEqual(plan.renames, [
    { kind: "module", from: "m", to: "m_3" },
    { kind: "variable", from: "b", to: "b_3" },
  ]);
  assert.deepEqual(plan.items, [
    { kind: "module", path: [], name: "m_3" },
    { kind: "module", path: [], name: "m_2" },
    { kind: "subgraph", path: [], name: "sub" },
    { kind: "variable", path: [], name: "b_3" },
    { kind: "variable", path: [], name: "b_2" },
    { kind: "variable", path: [], name: "v" },
  ]);
  assert.deepEqual(next.modules.m_3.inputs, ["b_3", "b_2", "x"]);
  assert.deepEqual(next.modules.m_3.outputs, ["v"]);
  assert.equal(next.modules.m_3.alpha, 0.5);
  assert.deepEqual(next.modules.m_2.inputs, ["v", "b_3"]);
  assert.deepEqual(next.modules.sub.modules.deep.inputs, ["b_2", "b_3"]);
  assert.deepEqual(next.variables.b, { dtype: "float32", shape: [2] });
  assert.deepEqual(next.variables.b_3, { dtype: "float32", shape: ["B"] });
  assert.deepEqual(next.variables.b_2, { dtype: "float32", shape: ["K"] });
  assert.deepEqual(next.variables.v, { dtype: "int32" });
  assert.deepEqual(next.modules.m, doc.modules.m);
  assert.deepEqual(next.modules.after, doc.modules.after);
});

test("改名候选避让所有祖先可见变量", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "b", { dtype: "float32" });
  addVariable(doc, [], "b_2", { dtype: "float32" });
  addModule(doc, [], "keep", "sink", ["b_2"], [], {});
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "b", { dtype: "int32" });
  addModule(doc, ["block"], "use", "op", ["b"], [], {});
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.deepEqual([...plan.variableNames], [["b", "b_3"]]);
  assert.deepEqual(plan.renames, [{ kind: "variable", from: "b", to: "b_3" }]);
  assert.deepEqual(Object.keys(plan.doc.variables), ["b", "b_2", "b_3"]);
  assert.deepEqual(plan.doc.modules.use.inputs, ["b_3"]);
  assert.deepEqual(plan.doc.variables.b, { dtype: "float32" });
  assert.deepEqual(plan.doc.variables.b_2, { dtype: "float32" });
  assert.deepEqual(plan.doc.variables.b_3, { dtype: "int32" });
  assert.deepEqual(plan.doc.modules.keep.inputs, ["b_2"]);
});

test("父层 b 与内层私有 b_2 都引用原 b 时改名为 b_3，嵌套组和影子声明各自不受影响", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "b", { dtype: "float32", shape: [2] });
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "b", { dtype: "float32", shape: ["B"] });
  addModule(doc, ["block"], "direct", "op", ["b", "x"], [], {});
  addSubgraph(doc, ["block"], "wrapper");
  addSubgraph(doc, ["block", "wrapper"], "deeper");
  addVariable(doc, ["block", "wrapper", "deeper"], "b_2", { dtype: "int32" });
  addModule(doc, ["block", "wrapper", "deeper"], "deepRef", "op", ["b", "x"], [], {});
  addModule(doc, ["block", "wrapper", "deeper"], "ownRef", "op", ["b_2"], [], {});
  addModule(doc, ["block", "wrapper"], "wrapperRef", "op", ["b"], [], {});
  addSubgraph(doc, ["block"], "shadow");
  addVariable(doc, ["block", "shadow"], "b", { dtype: "int16" });
  addModule(doc, ["block", "shadow"], "usesOwn", "op", ["b"], [], {});
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.equal(snapshot(doc), before);
  const next = plan.doc;
  assert.deepEqual([...plan.variableNames], [["b", "b_3"]]);
  assert.deepEqual([...plan.moduleNames], [["direct", "direct"], ["wrapper", "wrapper"], ["shadow", "shadow"]]);
  assert.deepEqual(plan.renames, [{ kind: "variable", from: "b", to: "b_3" }]);
  assert.deepEqual(Object.keys(next.variables), ["b", "x", "y", "b_3"]);
  assert.equal(Object.hasOwn(next.variables, "b_2"), false);
  assert.deepEqual(next.variables.b, { dtype: "float32", shape: [2] });
  assert.deepEqual(next.variables.b_3, { dtype: "float32", shape: ["B"] });
  assert.deepEqual(Object.keys(next.modules), ["direct", "wrapper", "shadow"]);
  assert.deepEqual(next.modules.direct.inputs, ["b_3", "x"]);
  const wrapper = next.modules.wrapper;
  assert.deepEqual(wrapper.modules.wrapperRef.inputs, ["b_3"]);
  assert.deepEqual(Object.keys(wrapper.modules.deeper.variables), ["b_2"]);
  assert.deepEqual(wrapper.modules.deeper.variables.b_2, { dtype: "int32" });
  assert.deepEqual(wrapper.modules.deeper.modules.deepRef.inputs, ["b_3", "x"]);
  assert.deepEqual(wrapper.modules.deeper.modules.ownRef.inputs, ["b_2"]);
  assert.deepEqual(next.modules.shadow, doc.modules.block.modules.shadow);
  assert.deepEqual(plan.items, [
    { kind: "module", path: [], name: "direct" },
    { kind: "subgraph", path: [], name: "wrapper" },
    { kind: "subgraph", path: [], name: "shadow" },
    { kind: "variable", path: [], name: "b_3" },
  ]);
});

test("后代任意作用域声明的 b_2 也避开，变量改名为 b_3", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "b", { dtype: "float32" });
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "b", { dtype: "int32" });
  addModule(doc, ["block"], "writer", "opW", ["x"], ["b"], {});
  addModule(doc, ["block"], "reader", "opR", ["b"], [], {});
  addSubgraph(doc, ["block"], "inner");
  addVariable(doc, ["block", "inner"], "b_2", { dtype: "float32", shape: ["B"] });
  addModule(doc, ["block", "inner"], "own", "opO", ["b_2"], [], {});
  addModule(doc, ["block", "inner"], "other", "opX", ["x"], [], {});
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.deepEqual([...plan.variableNames], [["b", "b_3"]]);
  assert.deepEqual(plan.renames, [{ kind: "variable", from: "b", to: "b_3" }]);
  assert.deepEqual(plan.doc.variables.b, { dtype: "float32" });
  assert.deepEqual(plan.doc.variables.b_3, { dtype: "int32" });
  assert.deepEqual(Object.keys(plan.doc.variables), ["b", "x", "b_3"]);
  assert.equal(Object.hasOwn(plan.doc.variables, "b_2"), false);
  assert.deepEqual(plan.doc.modules.writer.outputs, ["b_3"]);
  assert.deepEqual(plan.doc.modules.reader.inputs, ["b_3"]);
  assert.deepEqual(plan.doc.modules.inner.variables.b_2, { dtype: "float32", shape: ["B"] });
  assert.deepEqual(plan.doc.modules.inner.modules.own.inputs, ["b_2"]);
  assert.deepEqual(plan.doc.modules.inner.modules.other.inputs, ["x"]);
});

test("锁定本体、祖先或内部含绑定时拒绝释放，外部兄弟绑定不误阻", () => {
  let doc = lockDoc();
  const own = [{ path: ["outer"], name: "block", moduleId: "mod-1", version: 1, definitionDigest: "d" }];
  let reason = assertRejected(doc, ["outer"], "block", { bindings: own });
  assert.match(reason, /锁定|绑定/);
  assert.ok(reason.includes("block"));
  doc = lockDoc();
  reason = assertRejected(doc, ["outer"], "block", {
    bindings: [{ path: [], name: "outer", moduleId: "mod-2", version: 2, definitionDigest: "d" }],
  });
  assert.match(reason, /锁定|绑定/);
  assert.ok(reason.includes("outer") || reason.includes("block"));
  doc = lockDoc();
  reason = assertRejected(doc, ["outer"], "block", {
    bindings: [{ path: ["outer", "block"], name: "inner", moduleId: "mod-3", version: 1, definitionDigest: "d" }],
  });
  assert.match(reason, /锁定|绑定/);
  assert.ok(reason.includes("inner") || reason.includes("block"));
  doc = lockDoc();
  assertRejected(doc, ["outer"], "block", {
    bindings: [{ path: ["outer", "block", "inner"], name: "deepInstance", moduleId: "mod-4", version: 1, definitionDigest: "d" }],
  });
  doc = lockDoc();
  const before = snapshot(doc);
  const siblingBindings = [
    { path: [], name: "sibling", moduleId: "mod-5", version: 1, definitionDigest: "d" },
    { path: ["sibling"], name: "sibLeaf", moduleId: "mod-6", version: 1, definitionDigest: "d" },
  ];
  assert.equal(releaseBlockReason(doc, ["outer"], "block", { bindings: siblingBindings }), "");
  const plan = planReleaseSubgraph(doc, ["outer"], "block", { bindings: siblingBindings });
  assert.equal(snapshot(doc), before);
  assert.equal(Object.hasOwn(plan.doc.modules.outer.modules, "block"), false);
  assert.deepEqual(Object.keys(plan.doc.modules.outer.modules), ["outerLeaf", "leaf", "inner"]);
  assert.deepEqual(Object.keys(plan.doc.modules.outer.variables), ["v", "t"]);
  assert.deepEqual(plan.doc.modules.outer.modules.leaf.inputs, ["t", "x"]);
  assert.deepEqual(plan.doc.modules.sibling, doc.modules.sibling);
});

test("子树内有草稿时拒绝；父层和兄弟的无关草稿不误阻也不丢失", () => {
  let doc = draftDoc();
  let reason = assertRejected(doc, [], "block", {
    drafts: new Set([JSON.stringify(["block", "inner", "nestedDraft"])]),
  });
  assert.match(reason, /草稿/);
  assert.ok(reason.includes("nestedDraft"));
  doc = draftDoc();
  reason = assertRejected(doc, [], "block", { drafts: new Set([JSON.stringify(["block"])]) });
  assert.match(reason, /草稿/);
  doc = draftDoc();
  reason = assertRejected(doc, [], "block", { drafts: new Set([JSON.stringify(["block", "leaf"])]) });
  assert.match(reason, /草稿/);
  doc = draftDoc();
  const unrelated = new Set([
    JSON.stringify(["parentDraft"]),
    JSON.stringify(["sibling"]),
    JSON.stringify(["sibling", "sibDraft"]),
    "not-json",
  ]);
  assert.equal(releaseBlockReason(doc, [], "block", { drafts: unrelated }), "");
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "block", { drafts: unrelated });
  assert.equal(snapshot(doc), before);
  assert.equal(unrelated.size, 4, "不得改动草稿集合");
  assert.deepEqual(Object.keys(plan.doc.modules), ["parentDraft", "leaf", "inner", "sibling"]);
  assert.deepEqual(plan.doc.modules.parentDraft, doc.modules.parentDraft);
  assert.deepEqual(plan.doc.modules.sibling, doc.modules.sibling);
  assert.deepEqual([...plan.moduleNames], [["leaf", "leaf"], ["inner", "inner"]]);
  assert.equal(plan.variableNames.size, 0);
  assert.deepEqual(plan.items, [
    { kind: "module", path: [], name: "leaf" },
    { kind: "subgraph", path: [], name: "inner" },
  ]);
});

test("空子图可直接移除", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addModule(doc, [], "before", "opB", ["x"], [], {});
  addSubgraph(doc, [], "empty");
  addModule(doc, [], "after", "opA", ["x"], [], {});
  const before = snapshot(doc);
  assert.equal(releaseBlockReason(doc, [], "empty"), "");
  const plan = planReleaseSubgraph(doc, [], "empty");
  assert.equal(snapshot(doc), before);
  assert.deepEqual(Object.keys(plan.doc.modules), ["before", "after"]);
  assert.deepEqual(plan.doc.variables, doc.variables);
  assert.equal(plan.moduleNames.size, 0);
  assert.equal(plan.variableNames.size, 0);
  assert.deepEqual(plan.items, []);
  assert.deepEqual(plan.renames, []);
  assert.deepEqual(JSON.parse(snapshot(plan.doc)), plan.doc);
});

test("释放后子图自身名称可被移出的同名模块和变量直接复用", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "block", { dtype: "float32" });
  addModule(doc, ["block"], "block", "op", ["x", "block"], [], {});
  addSubgraph(doc, [], "other");
  addModule(doc, ["other"], "o", "op", ["x"], [], {});
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.deepEqual([...plan.moduleNames], [["block", "block"]]);
  assert.deepEqual([...plan.variableNames], [["block", "block"]]);
  assert.deepEqual(plan.renames, []);
  assert.deepEqual(Object.keys(plan.doc.modules), ["block", "other"]);
  assert.equal(plan.doc.modules.block.op, "op");
  assert.equal(Object.hasOwn(plan.doc.modules.block, "variables"), false);
  assert.deepEqual(plan.doc.modules.block.inputs, ["x", "block"]);
  assert.deepEqual(plan.doc.variables.block, { dtype: "float32" });
  assert.deepEqual(plan.items, [
    { kind: "module", path: [], name: "block" },
    { kind: "variable", path: [], name: "block" },
  ]);
});

test("子图携带无法无损合并的额外字段时明确拒绝", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "t", { dtype: "float32" });
  addModule(doc, ["block"], "leaf", "op", ["t", "x"], [], {});
  doc.modules.block.meta = { owner: "x" };
  doc.modules.block.description = "hello";
  const reason = assertRejected(doc, [], "block");
  assert.match(reason, /字段/);
  assert.ok(reason.includes("meta"));
  assert.ok(reason.includes("description"));
});

test("不存在目标、普通模块和坏路径返回中文阻止原因且计划抛中文错误", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addModule(doc, [], "leaf", "op", ["x"], [], {});
  addSubgraph(doc, [], "block");
  const before = snapshot(doc);
  let reason = assertRejected(doc, [], "missing");
  assert.match(reason, /不存在/);
  assert.ok(reason.includes("missing"));
  reason = assertRejected(doc, [], "leaf");
  assert.match(reason, /不是.*子图/);
  assert.ok(reason.includes("leaf"));
  reason = assertRejected(doc, ["nope"], "block");
  assert.match(reason, /作用域|不存在/);
  reason = assertRejected(doc, "bad", "block");
  assert.match(reason, /路径/);
  reason = assertRejected(doc, [], "  ");
  assert.match(reason, /名称/);
  assert.equal(snapshot(doc), before);
});

test("特殊名按自有属性处理，冲突确定性改名且不污染原型", () => {
  const doc = { version: 2, variables: {}, modules: {} };
  setOwn(doc.variables, "x", { dtype: "float32" });
  setOwn(doc.variables, "__proto__", { dtype: "float32" });
  setOwn(doc.variables, "constructor", { dtype: "float32" });
  setOwn(doc.modules, "__proto__", { op: "existing", inputs: ["x"], outputs: [] });
  const block = { variables: {}, modules: {} };
  setOwn(doc.modules, "block", block);
  setOwn(block.variables, "__proto__", { dtype: "int32", shape: ["N"] });
  setOwn(block.variables, "toString", { dtype: "float32" });
  setOwn(block.modules, "constructor", { op: "op", inputs: ["x"], outputs: [] });
  setOwn(block.modules, "hasOwnProperty", { op: "op", inputs: ["__proto__", "toString"], outputs: [] });
  setOwn(block.modules, "__proto__", { op: "movedProto", inputs: ["__proto__", "x"], outputs: [] });
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.equal(snapshot(doc), before);
  const next = plan.doc;
  assert.deepEqual([...plan.variableNames], [["__proto__", "__proto___2"], ["toString", "toString"]]);
  assert.deepEqual([...plan.moduleNames], [
    ["constructor", "constructor"], ["hasOwnProperty", "hasOwnProperty"], ["__proto__", "__proto___2"],
  ]);
  assert.deepEqual(plan.renames, [
    { kind: "module", from: "__proto__", to: "__proto___2" },
    { kind: "variable", from: "__proto__", to: "__proto___2" },
  ]);
  assert.deepEqual(Object.keys(next.variables), ["x", "__proto__", "constructor", "__proto___2", "toString"]);
  assert.deepEqual(Object.keys(next.modules), ["__proto__", "constructor", "hasOwnProperty", "__proto___2"]);
  assert.equal(Object.getPrototypeOf(next.variables), Object.prototype);
  assert.equal(Object.getPrototypeOf(next.modules), Object.prototype);
  assert.equal(Object.hasOwn(next.variables, "__proto__"), true);
  assert.deepEqual(next.variables.__proto__, { dtype: "float32" });
  assert.deepEqual(next.variables.constructor, { dtype: "float32" });
  assert.deepEqual(next.variables.__proto___2, { dtype: "int32", shape: ["N"] });
  assert.deepEqual(next.variables.toString, { dtype: "float32" });
  assert.deepEqual(next.modules.__proto__, { op: "existing", inputs: ["x"], outputs: [] });
  assert.deepEqual(next.modules.__proto___2.inputs, ["__proto___2", "x"]);
  assert.deepEqual(next.modules.constructor, { op: "op", inputs: ["x"], outputs: [] });
  assert.deepEqual(next.modules.hasOwnProperty.inputs, ["__proto___2", "toString"]);
  const parsed = JSON.parse(snapshot(next));
  assert.equal(Object.hasOwn(parsed.variables, "__proto__"), true);
  assert.equal(snapshot(parsed), snapshot(next));
  assert.equal(Object.hasOwn(Object.prototype, "__proto___2"), false);
});

test("成组后再释放可还原原文档，JSON 往返稳定", () => {
  const original = emptyDoc();
  addVariable(original, [], "x", { dtype: "float32", shape: ["B"] });
  addVariable(original, [], "y", { dtype: "float32" });
  addVariable(original, [], "t", { dtype: "float32" });
  addModule(original, [], "other", "sink", ["x"], [], { flag: true });
  addModule(original, [], "a", "scale", ["x", "x"], ["t"], { alpha: 0.25 });
  addModule(original, [], "b", "join", ["t", "x"], ["y"], { axis: 1 });
  const grouped = groupModulesIntoSubgraph(original, [], ["a", "b"], "block");
  assert.deepEqual(Object.keys(grouped.modules), ["other", "block"]);
  assert.deepEqual(Object.keys(grouped.variables), ["x", "y"]);
  const plan = planReleaseSubgraph(grouped, [], "block");
  assert.deepEqual(plan.doc, original);
  assert.deepEqual([...plan.moduleNames], [["a", "a"], ["b", "b"]]);
  assert.deepEqual([...plan.variableNames], [["t", "t"]]);
  assert.equal(plan.renames.length, 0);
  assert.deepEqual(JSON.parse(snapshot(plan.doc)), plan.doc);
});

test("释放迁移来源：清除壳自身和失效项，嵌套子图及子孙按新路径保留，无关来源不改", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "Block");
  addModule(doc, ["Block"], "leaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Block"], "inner");
  addModule(doc, ["Block", "inner"], "midLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Block", "inner"], "deep");
  addModule(doc, ["Block", "inner", "deep"], "deepLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Block", "inner", "deep"], "deeper");
  addModule(doc, ["Block", "inner", "deep", "deeper"], "deeperLeaf", "op", ["x"], [], {});
  addSubgraph(doc, [], "keep");
  addModule(doc, ["keep"], "keepLeaf", "op", ["x"], [], {});
  addSubgraph(doc, [], "BlockExtra");
  addSubgraph(doc, ["BlockExtra"], "inner");
  addModule(doc, ["BlockExtra", "inner"], "extraLeaf", "op", ["x"], [], {});

  const shellHint = originRecord("shell", "ResidualBlock", 3);
  const innerHint = originRecord("inner", "Inner", 2);
  const deepHint = originRecord("deep", "Deep", 1);
  const deeperHint = originRecord("deeper", "Deeper", 1);
  const leafHint = originRecord("leaf", "Leaf", 1);
  const innerLeafHint = originRecord("inner-leaf", "InnerLeaf", 1);
  const ghostHint = originRecord("ghost", "Ghost", 1);
  const ghostDeepHint = originRecord("ghost-deep", "GhostDeep", 1);
  const keepHint = originRecord("keep", "Keep", 4);
  const prefixHint = originRecord("prefix", "BlockExtraInner", 1);
  const opaqueHint = originRecord("opaque", "Opaque", 1);
  const hints = new Map([
    [originKey([], "Block"), shellHint],
    [originKey(["Block"], "inner"), innerHint],
    [originKey(["Block", "inner"], "deep"), deepHint],
    [originKey(["Block", "inner", "deep"], "deeper"), deeperHint],
    [originKey(["Block"], "leaf"), leafHint],
    [originKey(["Block", "inner"], "midLeaf"), innerLeafHint],
    [originKey(["Block"], "ghost"), ghostHint],
    [originKey(["Block", "inner"], "ghostDeep"), ghostDeepHint],
    [originKey([], "keep"), keepHint],
    [originKey(["BlockExtra"], "inner"), prefixHint],
    ["opaque-key", opaqueHint],
  ]);
  const before = hintsSnapshot(hints);
  const plan = planReleaseSubgraph(doc, [], "Block");
  assert.deepEqual([...plan.moduleNames], [["leaf", "leaf"], ["inner", "inner"]]);

  const next = releaseModule.releaseOriginHints(plan, { path: [], name: "Block", originHints: hints });

  assert.ok(next instanceof Map);
  assert.notEqual(next, hints);
  assert.equal(hintsSnapshot(hints), before, "原 Map 及其中条目必须保持原样");
  assert.equal(next.get(originKey([], "inner")), innerHint);
  assert.equal(next.get(originKey(["inner"], "deep")), deepHint);
  assert.equal(next.get(originKey(["inner", "deep"], "deeper")), deeperHint);
  assert.equal(next.get(originKey([], "keep")), keepHint);
  assert.equal(next.get(originKey(["BlockExtra"], "inner")), prefixHint);
  assert.equal(next.get("opaque-key"), opaqueHint);
  for (const oldKey of [
    originKey([], "Block"),
    originKey(["Block"], "inner"),
    originKey(["Block", "inner"], "deep"),
    originKey(["Block", "inner", "deep"], "deeper"),
    originKey(["Block"], "leaf"),
    originKey(["Block", "inner"], "midLeaf"),
    originKey(["Block"], "ghost"),
    originKey(["Block", "inner"], "ghostDeep"),
  ]) {
    assert.equal(next.has(oldKey), false, "旧路径或失效来源应清除: " + oldKey);
  }
  assert.equal(next.size, 6);
  assert.equal(hints.size, 11);
  assert.equal(hints.get(originKey([], "Block")), shellHint);
});

test("冲突改名时嵌套来源迁到新首段，既有同名子图及其子孙来源保持不动", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "Block");
  addModule(doc, ["Block"], "leaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Block"], "inner");
  addModule(doc, ["Block", "inner"], "movedLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Block", "inner"], "deep");
  addModule(doc, ["Block", "inner", "deep"], "movedDeepLeaf", "op", ["x"], [], {});
  addSubgraph(doc, [], "inner");
  addModule(doc, ["inner"], "existingLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["inner"], "existingChild");
  addModule(doc, ["inner", "existingChild"], "existingChildLeaf", "op", ["x"], [], {});
  addSubgraph(doc, [], "keep");
  addModule(doc, ["keep"], "keepLeaf", "op", ["x"], [], {});
  const shellHint = originRecord("shell", "ResidualBlock", 2);
  const innerHint = originRecord("moved-inner", "Inner", 2);
  const deepHint = originRecord("moved-deep", "Deep", 1);
  const leafHint = originRecord("moved-leaf", "Leaf", 1);
  const missingHint = originRecord("missing", "Missing", 1);
  const existingHint = originRecord("existing-inner", "ExistingInner", 5);
  const existingChildHint = originRecord("existing-child", "ExistingChild", 1);
  const keepHint = originRecord("keep", "Keep", 1);
  const hints = new Map([
    [originKey([], "Block"), shellHint],
    [originKey(["Block"], "inner"), innerHint],
    [originKey(["Block", "inner"], "deep"), deepHint],
    [originKey(["Block"], "leaf"), leafHint],
    [originKey(["Block", "inner"], "missing"), missingHint],
    [originKey([], "inner"), existingHint],
    [originKey(["inner"], "existingChild"), existingChildHint],
    [originKey([], "keep"), keepHint],
  ]);
  const before = hintsSnapshot(hints);
  const plan = planReleaseSubgraph(doc, [], "Block");
  assert.deepEqual([...plan.moduleNames], [["leaf", "leaf"], ["inner", "inner_2"]]);
  assert.deepEqual(Object.keys(plan.doc.modules), ["leaf", "inner_2", "inner", "keep"]);
  const next = releaseModule.releaseOriginHints(plan, { path: [], name: "Block", originHints: hints });
  assert.equal(hintsSnapshot(hints), before);
  assert.equal(next.get(originKey([], "inner_2")), innerHint);
  assert.equal(next.get(originKey(["inner_2"], "deep")), deepHint);
  assert.equal(next.get(originKey([], "inner")), existingHint);
  assert.equal(next.get(originKey(["inner"], "existingChild")), existingChildHint);
  assert.equal(next.get(originKey([], "keep")), keepHint);
  for (const oldKey of [
    originKey([], "Block"),
    originKey(["Block"], "inner"),
    originKey(["Block", "inner"], "deep"),
    originKey(["Block"], "leaf"),
    originKey(["Block", "inner"], "missing"),
  ]) {
    assert.equal(next.has(oldKey), false);
  }
  assert.equal(next.size, 5);
  assert.equal(hints.size, 8);
  assert.equal(hints.get(originKey([], "Block")), shellHint);
});

test("同名旧壳被嵌套子图复用时，内层来源迁到同路径且旧壳来源不继承", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "Block");
  addSubgraph(doc, ["Block"], "Block");
  addModule(doc, ["Block", "Block"], "leaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Block", "Block"], "deep");
  addModule(doc, ["Block", "Block", "deep"], "deepLeaf", "op", ["x"], [], {});
  addSubgraph(doc, [], "keep");
  addModule(doc, ["keep"], "keepLeaf", "op", ["x"], [], {});
  const shellHint = originRecord("same-shell", "ResidualBlock", 1);
  const childHint = originRecord("same-child", "ResidualBlock", 2);
  const deepHint = originRecord("same-deep", "Deep", 1);
  const leafHint = originRecord("same-leaf", "Leaf", 1);
  const missingHint = originRecord("same-missing", "Missing", 1);
  const keepHint = originRecord("same-keep", "Keep", 1);
  const hints = new Map([
    [originKey([], "Block"), shellHint],
    [originKey(["Block"], "Block"), childHint],
    [originKey(["Block", "Block"], "deep"), deepHint],
    [originKey(["Block", "Block"], "leaf"), leafHint],
    [originKey(["Block", "Block"], "missing"), missingHint],
    [originKey([], "keep"), keepHint],
  ]);
  const before = hintsSnapshot(hints);
  const plan = planReleaseSubgraph(doc, [], "Block");
  assert.deepEqual([...plan.moduleNames], [["Block", "Block"]]);
  assert.deepEqual(Object.keys(plan.doc.modules), ["Block", "keep"]);
  assert.deepEqual(Object.keys(plan.doc.modules.Block.modules), ["leaf", "deep"]);
  const next = releaseModule.releaseOriginHints(plan, { path: [], name: "Block", originHints: hints });
  assert.equal(hintsSnapshot(hints), before);
  assert.equal(next.get(originKey([], "Block")), childHint);
  assert.notEqual(next.get(originKey([], "Block")), shellHint);
  assert.equal(next.get(originKey(["Block"], "deep")), deepHint);
  assert.equal(next.get(originKey([], "keep")), keepHint);
  for (const oldKey of [
    originKey(["Block"], "Block"),
    originKey(["Block", "Block"], "deep"),
  ]) {
    assert.equal(next.has(oldKey), false);
  }
  const staleKeys = [
    originKey(["Block", "Block"], "leaf"),
    originKey(["Block", "Block"], "missing"),
    originKey(["Block"], "leaf"),
    originKey(["Block"], "missing"),
  ];
  for (const key of staleKeys) {
    assert.equal(next.has(key), false);
  }
  assert.equal(next.size, 3);
  assert.equal(hints.size, 6);
  const onlyShell = new Map([
    [originKey([], "Block"), shellHint],
    [originKey([], "keep"), keepHint],
  ]);
  const onlyBefore = hintsSnapshot(onlyShell);
  const inherited = releaseModule.releaseOriginHints(
    plan, { path: [], name: "Block", originHints: onlyShell },
  );
  assert.equal(hintsSnapshot(onlyShell), onlyBefore);
  assert.equal(inherited.has(originKey([], "Block")), false);
  assert.equal(inherited.get(originKey([], "keep")), keepHint);
  assert.equal(inherited.size, 1);
});

test("父层不在根时按完整父路径迁移，祖先、兄弟与前缀相近路径来源不动", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "Outer");
  addModule(doc, ["Outer"], "outerLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Outer"], "inner");
  addModule(doc, ["Outer", "inner"], "existingLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Outer"], "Block");
  addModule(doc, ["Outer", "Block"], "leaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Outer", "Block"], "inner");
  addModule(doc, ["Outer", "Block", "inner"], "movedLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Outer", "Block", "inner"], "deep");
  addModule(doc, ["Outer", "Block", "inner", "deep"], "deepLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Outer", "Block"], "plain");
  addModule(doc, ["Outer", "Block", "plain"], "plainLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Outer", "Block"], "Block");
  addModule(doc, ["Outer", "Block", "Block"], "reusedLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Outer"], "sibling");
  addModule(doc, ["Outer", "sibling"], "siblingLeaf", "op", ["x"], [], {});
  addSubgraph(doc, [], "BlockExtra");
  addSubgraph(doc, ["BlockExtra"], "inner");
  addModule(doc, ["BlockExtra", "inner"], "extraLeaf", "op", ["x"], [], {});
  const outerHint = originRecord("outer", "Outer", 1);
  const existingInnerHint = originRecord("existing-inner", "ExistingInner", 4);
  const shellHint = originRecord("nested-shell", "ResidualBlock", 2);
  const movedInnerHint = originRecord("moved-inner", "MovedInner", 1);
  const deepHint = originRecord("moved-deep", "MovedDeep", 1);
  const plainHint = originRecord("moved-plain", "MovedPlain", 1);
  const reusedBlockHint = originRecord("reused-block", "ReusedBlock", 1);
  const siblingHint = originRecord("outer-sibling", "Sibling", 1);
  const leafHint = originRecord("nested-leaf", "Leaf", 1);
  const ghostHint = originRecord("nested-ghost", "Ghost", 1);
  const prefixHint = originRecord("prefix-nested", "Prefix", 1);
  const hints = new Map([
    [originKey([], "Outer"), outerHint],
    [originKey(["Outer"], "inner"), existingInnerHint],
    [originKey(["Outer"], "Block"), shellHint],
    [originKey(["Outer", "Block"], "inner"), movedInnerHint],
    [originKey(["Outer", "Block", "inner"], "deep"), deepHint],
    [originKey(["Outer", "Block"], "plain"), plainHint],
    [originKey(["Outer", "Block"], "Block"), reusedBlockHint],
    [originKey(["Outer", "Block"], "leaf"), leafHint],
    [originKey(["Outer", "Block"], "ghost"), ghostHint],
    [originKey(["Outer"], "sibling"), siblingHint],
    [originKey(["BlockExtra"], "inner"), prefixHint],
  ]);
  const before = hintsSnapshot(hints);
  const plan = planReleaseSubgraph(doc, ["Outer"], "Block");
  assert.deepEqual([...plan.moduleNames], [
    ["leaf", "leaf"], ["inner", "inner_2"], ["plain", "plain"], ["Block", "Block"],
  ]);
  const next = releaseModule.releaseOriginHints(plan, { path: ["Outer"], name: "Block", originHints: hints });
  assert.equal(hintsSnapshot(hints), before);
  assert.equal(next.get(originKey([], "Outer")), outerHint);
  assert.equal(next.get(originKey(["Outer"], "inner")), existingInnerHint);
  assert.equal(next.get(originKey(["Outer"], "sibling")), siblingHint);
  assert.equal(next.get(originKey(["BlockExtra"], "inner")), prefixHint);
  assert.equal(next.get(originKey(["Outer"], "inner_2")), movedInnerHint);
  assert.equal(next.get(originKey(["Outer", "inner_2"], "deep")), deepHint);
  assert.equal(next.get(originKey(["Outer"], "plain")), plainHint);
  assert.equal(next.get(originKey(["Outer"], "Block")), reusedBlockHint);
  assert.equal([...next.values()].includes(shellHint), false);
  for (const oldKey of [
    originKey(["Outer", "Block"], "inner"),
    originKey(["Outer", "Block", "inner"], "deep"),
    originKey(["Outer", "Block"], "plain"),
    originKey(["Outer", "Block"], "Block"),
    originKey(["Outer", "Block"], "leaf"),
    originKey(["Outer", "Block"], "ghost"),
    originKey(["Outer"], "leaf"),
  ]) {
    assert.equal(next.has(oldKey), false, "旧路径或失效来源应清除: " + oldKey);
  }
  assert.equal(next.size, 8);
});

test("撤销链约定：迁移后的来源快照与旧快照独立，撤销和重做各自恢复释放前/后的完整来源", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addModule(doc, [], "keep", "sink", ["x"], [], {});
  addSubgraph(doc, [], "Block");
  addSubgraph(doc, ["Block"], "inner");
  addModule(doc, ["Block", "inner"], "movedLeaf", "op", ["x"], [], {});
  addSubgraph(doc, ["Block", "inner"], "deep");
  addModule(doc, ["Block", "inner", "deep"], "deepLeaf", "op", ["x"], [], {});
  const shellHint = originRecord("undo-shell", "ResidualBlock", 5);
  const innerHint = originRecord("undo-inner", "Inner", 1);
  const deepHint = originRecord("undo-deep", "Deep", 1);
  const keepHint = originRecord("undo-keep", "Keep", 1);
  const hints = new Map([
    [originKey([], "Block"), shellHint],
    [originKey(["Block"], "inner"), innerHint],
    [originKey(["Block", "inner"], "deep"), deepHint],
    [originKey([], "keep"), keepHint],
  ]);
  const historyState = (docValue, originHints) => ({
    doc: docValue,
    drafts: new Set(),
    positions: new Map(),
    originHints,
    edgeStyles: new Map(),
    bindings: [],
  });
  const beforeSnap = captureSnapshot(historyState(doc, hints));
  const plan = planReleaseSubgraph(doc, [], "Block");
  const nextHints = releaseModule.releaseOriginHints(plan, { path: [], name: "Block", originHints: hints });
  const afterSnap = captureSnapshot(historyState(plan.doc, nextHints));
  assert.equal(sameSnapshot(beforeSnap, afterSnap), false);
  // A later live edit must not rewrite the captured redo snapshot.
  nextHints.set(originKey([], "keep"), originRecord("tampered", "Tampered", 9));
  assert.equal(hints.get(originKey([], "keep")), keepHint);
  const restoredBefore = restoreSnapshot(beforeSnap);
  const restoredAfter = restoreSnapshot(afterSnap);
  assert.deepEqual(restoredBefore.originHints.get(originKey([], "Block")), shellHint);
  assert.deepEqual(restoredBefore.originHints.get(originKey(["Block"], "inner")), innerHint);
  assert.equal(restoredBefore.originHints.has(originKey([], "inner")), false);
  assert.equal(restoredAfter.originHints.has(originKey([], "Block")), false);
  assert.deepEqual(restoredAfter.originHints.get(originKey([], "inner")), innerHint);
  assert.deepEqual(restoredAfter.originHints.get(originKey(["inner"], "deep")), deepHint);
  assert.deepEqual(restoredAfter.originHints.get(originKey([], "keep")), keepHint);
  assert.ok(sameSnapshot(beforeSnap, captureSnapshot(historyState(doc, restoredBefore.originHints))));
  assert.ok(sameSnapshot(afterSnap, captureSnapshot(historyState(plan.doc, restoredAfter.originHints))));
});

test("未规范化原件：兄弟只读边界 c 已外露时，子图私有 c 改名 c_2 并同步端口", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "out", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "c", { dtype: "float32", shape: ["B"] });
  addModule(doc, ["block"], "writeC", "add", ["x", "x"], ["c"], {});
  addModule(doc, ["block"], "readC", "add", ["c", "c"], ["out"], {});
  addSubgraph(doc, [], "sibling");
  addVariable(doc, ["sibling"], "c", { dtype: "float32" });
  addModule(doc, ["sibling"], "readS", "add", ["c", "c"], ["x"], {});
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.equal(snapshot(doc), before);
  assert.deepEqual([...plan.variableNames], [["c", "c_2"]]);
  assert.deepEqual(plan.renames, [{ kind: "variable", from: "c", to: "c_2" }]);
  assert.deepEqual(Object.keys(plan.doc.variables), ["x", "out", "c_2"]);
  assert.equal(Object.hasOwn(plan.doc.variables, "c"), false);
  assert.deepEqual(plan.doc.variables.c_2, { dtype: "float32", shape: ["B"] });
  assert.deepEqual(plan.doc.modules.writeC.outputs, ["c_2"]);
  assert.deepEqual(plan.doc.modules.readC.inputs, ["c_2", "c_2"]);
  assert.deepEqual(plan.doc.modules.sibling, doc.modules.sibling);
  assert.deepEqual(plan.items.map((item) => item.name), ["writeC", "readC", "c_2"]);
});

test("兄弟边界占用 c 与 c_2 时改名 c_3；私有兄弟 c_3 不算边界冲突", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "out", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "c", { dtype: "float32" });
  addModule(doc, ["block"], "writeC", "add", ["x", "x"], ["c"], {});
  addModule(doc, ["block"], "readC", "add", ["c", "c"], ["out"], {});
  addSubgraph(doc, [], "siblingRead");
  addVariable(doc, ["siblingRead"], "c", { dtype: "float32" });
  addModule(doc, ["siblingRead"], "readS", "add", ["c", "c"], ["x"], {});
  addSubgraph(doc, [], "siblingWrite");
  addVariable(doc, ["siblingWrite"], "c_2", { dtype: "float32" });
  addModule(doc, ["siblingWrite"], "writeS2", "add", ["x", "x"], ["c_2"], {});
  addSubgraph(doc, [], "siblingPrivate");
  addVariable(doc, ["siblingPrivate"], "c_3", { dtype: "float32" });
  addModule(doc, ["siblingPrivate"], "writeP", "add", ["x", "x"], ["c_3"], {});
  addModule(doc, ["siblingPrivate"], "readP", "add", ["c_3", "c_3"], [], {});
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.equal(snapshot(doc), before);
  assert.deepEqual([...plan.variableNames], [["c", "c_3"]]);
  assert.deepEqual(plan.renames, [{ kind: "variable", from: "c", to: "c_3" }]);
  assert.deepEqual(Object.keys(plan.doc.variables), ["x", "out", "c_3"]);
  assert.deepEqual(plan.doc.modules.writeC.outputs, ["c_3"]);
  assert.deepEqual(plan.doc.modules.readC.inputs, ["c_3", "c_3"]);
  assert.deepEqual(plan.doc.modules.siblingRead, doc.modules.siblingRead);
  assert.deepEqual(plan.doc.modules.siblingWrite, doc.modules.siblingWrite);
  assert.deepEqual(plan.doc.modules.siblingPrivate, doc.modules.siblingPrivate);
});

test("兄弟私有（写后读）或未用变量不占边界，释放后保留私有 c 原名", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "out", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "c", { dtype: "float32" });
  addModule(doc, ["block"], "writeC", "add", ["x", "x"], ["c"], {});
  addModule(doc, ["block"], "readC", "add", ["c", "c"], ["out"], {});
  addSubgraph(doc, [], "siblingPrivate");
  addVariable(doc, ["siblingPrivate"], "c", { dtype: "float32" });
  addModule(doc, ["siblingPrivate"], "writeP", "add", ["x", "x"], ["c"], {});
  addModule(doc, ["siblingPrivate"], "readP", "add", ["c", "c"], [], {});
  addSubgraph(doc, [], "siblingUnused");
  addVariable(doc, ["siblingUnused"], "c", { dtype: "float32" });
  addSubgraph(doc, [], "siblingNestedPrivate");
  addSubgraph(doc, ["siblingNestedPrivate"], "innerPrivate");
  addVariable(doc, ["siblingNestedPrivate", "innerPrivate"], "c", { dtype: "float32" });
  addModule(doc, ["siblingNestedPrivate", "innerPrivate"], "writeNP", "add", ["x", "x"], ["c"], {});
  addModule(doc, ["siblingNestedPrivate", "innerPrivate"], "readNP", "add", ["c", "c"], [], {});
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.equal(snapshot(doc), before);
  assert.deepEqual([...plan.variableNames], [["c", "c"]]);
  assert.deepEqual(plan.renames, []);
  assert.deepEqual(Object.keys(plan.doc.variables), ["x", "out", "c"]);
  assert.deepEqual(plan.doc.variables.c, { dtype: "float32" });
  assert.deepEqual(plan.doc.modules.writeC.outputs, ["c"]);
  assert.deepEqual(plan.doc.modules.readC.inputs, ["c", "c"]);
  assert.deepEqual(plan.doc.modules.siblingPrivate, doc.modules.siblingPrivate);
  assert.deepEqual(plan.doc.modules.siblingUnused, doc.modules.siblingUnused);
  assert.deepEqual(plan.doc.modules.siblingNestedPrivate, doc.modules.siblingNestedPrivate);
});

test("父层不在根且兄弟边界位于更深嵌套时也外露：c 避让 c 与 c_2 改 c_3", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "out", { dtype: "float32" });
  addSubgraph(doc, [], "Outer");
  addSubgraph(doc, ["Outer"], "block");
  addVariable(doc, ["Outer", "block"], "c", { dtype: "float32" });
  addModule(doc, ["Outer", "block"], "writeC", "add", ["x", "x"], ["c"], {});
  addModule(doc, ["Outer", "block"], "readC", "add", ["c", "c"], ["out"], {});
  addSubgraph(doc, ["Outer"], "siblingRead");
  addVariable(doc, ["Outer", "siblingRead"], "c", { dtype: "float32" });
  addSubgraph(doc, ["Outer", "siblingRead"], "innerRead");
  addModule(doc, ["Outer", "siblingRead", "innerRead"], "deepRead", "add", ["c", "c"], [], {});
  addSubgraph(doc, ["Outer"], "siblingWrite");
  addVariable(doc, ["Outer", "siblingWrite"], "c_2", { dtype: "float32" });
  addSubgraph(doc, ["Outer", "siblingWrite"], "innerWrite");
  addModule(doc, ["Outer", "siblingWrite", "innerWrite"], "deepWrite", "add", ["x", "x"], ["c_2"], {});
  const before = snapshot(doc);
  const plan = planReleaseSubgraph(doc, ["Outer"], "block");
  assert.equal(snapshot(doc), before);
  assert.deepEqual([...plan.variableNames], [["c", "c_3"]]);
  assert.deepEqual(plan.renames, [{ kind: "variable", from: "c", to: "c_3" }]);
  assert.deepEqual(Object.keys(plan.doc.variables), ["x", "out"]);
  assert.deepEqual(Object.keys(plan.doc.modules.Outer.variables), ["c_3"]);
  assert.deepEqual(Object.keys(plan.doc.modules.Outer.modules), ["writeC", "readC", "siblingRead", "siblingWrite"]);
  assert.deepEqual(plan.doc.modules.Outer.modules.writeC.outputs, ["c_3"]);
  assert.deepEqual(plan.doc.modules.Outer.modules.readC.inputs, ["c_3", "c_3"]);
  assert.deepEqual(plan.doc.modules.Outer.modules.siblingRead, doc.modules.Outer.modules.siblingRead);
  assert.deepEqual(plan.doc.modules.Outer.modules.siblingWrite, doc.modules.Outer.modules.siblingWrite);
  assert.deepEqual(plan.items, [
    { kind: "module", path: ["Outer"], name: "writeC" },
    { kind: "module", path: ["Outer"], name: "readC" },
    { kind: "variable", path: ["Outer"], name: "c_3" },
  ]);
});
