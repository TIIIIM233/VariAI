import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyDoc, addVariable, setVariable, addModule, addSubgraph, getScope,
  visibleVariables, groupModulesIntoSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import { captureClipboard, pasteClipboard } from "../../src/vari_ai/app/static/clipboard.mjs";
import {
  releaseBlockReason, planReleaseSubgraph,
} from "../../src/vari_ai/app/static/subgraph-release.mjs";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function snapshot(value) {
  return JSON.stringify(value);
}

test("变量描述支持多行纯文本并按 Unicode 字符限长且修改形状不丢失", () => {
  const doc = emptyDoc();
  const text = "第一行说明\n第二行，含 emoji 😀 与制表符\t结束。";
  addVariable(doc, [], "x", { dtype: "float32", shape: ["B"], description: text });
  assert.deepEqual(getScope(doc, []).variables.x, {
    dtype: "float32", shape: ["B"], description: text,
  });
  setVariable(doc, [], "x", { dtype: "int32", shape: [4, 8] });
  assert.equal(getScope(doc, []).variables.x.description, text);
  assert.deepEqual(getScope(doc, []).variables.x, {
    dtype: "int32", shape: [4, 8], description: text,
  });
  setVariable(doc, [], "x", { description: "改后的说明\n仍可多行" });
  assert.equal(getScope(doc, []).variables.x.dtype, "int32");
  assert.deepEqual(getScope(doc, []).variables.x.shape, [4, 8]);
  assert.equal(getScope(doc, []).variables.x.description, "改后的说明\n仍可多行");
  assert.equal(visibleVariables(doc, []).x.description, "改后的说明\n仍可多行");

  const exact = "😀".repeat(4096);
  addVariable(doc, [], "emoji", { dtype: "float32", description: exact });
  assert.equal(getScope(doc, []).variables.emoji.description, exact);
  assert.equal(visibleVariables(doc, []).emoji.description, exact);
  const before = snapshot(doc);
  assert.throws(() => addVariable(doc, [], "long", { dtype: "float32", description: "a".repeat(4097) }), /4096|太长|最多/);
  assert.throws(() => addVariable(doc, [], "badNull", { dtype: "float32", description: null }), /description/);
  assert.throws(() => addVariable(doc, [], "badType", { dtype: "float32", description: 5 }), /description/);
  assert.throws(() => addVariable(doc, [], "badSurrogate", { dtype: "float32", description: "\ud800" }), /description|代理|Unicode/);
  // A rejected description patch must not partially apply dtype or shape.
  assert.throws(() => setVariable(doc, [], "x", { dtype: "int8", description: "a".repeat(4097) }), /4096|最多/);
  assert.equal(getScope(doc, []).variables.x.dtype, "int32");
  assert.equal(getScope(doc, []).variables.x.description, "改后的说明\n仍可多行");
  assert.throws(() => setVariable(doc, [], "x", { description: null }), /description/);
  assert.deepEqual(snapshot(doc), before);
  // Explicit null checks are atomic with a shape change too.
  assert.throws(() => setVariable(doc, [], "x", { shape: [1], description: 7 }), /description/);
  assert.deepEqual(getScope(doc, []).variables.x.shape, [4, 8]);
  // Clearing via "" keeps the field as an empty plain-text description.
  setVariable(doc, [], "x", { description: "" });
  assert.equal(getScope(doc, []).variables.x.description, "");
});

test("成组把模块搬进新层时为直系参数引用桥接父 paramDefs 与 params", () => {
  const doc = {
    version: 2,
    variables: {
      x: { dtype: "float32", description: "输入 x\n多行" },
      y: { dtype: "float32" },
    },
    modules: {
      outer: {
        variables: {},
        paramDefs: {
          width: { type: "int", min: 1, default: 32, description: "宽度" },
          axisParam: { type: "int", default: 0 },
          flag: { type: "bool", default: true },
          unused: { type: "bool", default: true },
        },
        params: { width: 12, axisParam: 1, flag: false },
        modules: {
          a: {
            op: "Project", inputs: ["x"], outputs: ["y"],
            params: { width: { $param: "width" }, active: true, flag: { $param: "flag" } },
            description: "投影\n保留说明",
          },
          b: {
            op: "concat", inputs: ["x", "x"], outputs: [], axis: { $param: "axisParam" },
          },
          out: {
            op: "Project", inputs: ["x"], outputs: [],
            params: { width: { $param: "width" } },
          },
        },
      },
    },
  };
  const before = snapshot(doc);
  const next = groupModulesIntoSubgraph(doc, ["outer"], ["a", "b"], "group");
  assert.equal(snapshot(doc), before);
  const outer = next.modules.outer;
  assert.deepEqual(Object.keys(outer.modules), ["out", "group"]);
  const group = outer.modules.group;
  assert.deepEqual(group.paramDefs, {
    width: { type: "int", min: 1, default: 32, description: "宽度" },
    axisParam: { type: "int", default: 0 },
    flag: { type: "bool", default: true },
  });
  // Needed keys are forwarded by reference; the parent override is never materialised.
  assert.deepEqual(group.params, {
    width: { $param: "width" }, axisParam: { $param: "axisParam" }, flag: { $param: "flag" },
  });
  assert.deepEqual(group.modules.a.params, {
    width: { $param: "width" }, active: true, flag: { $param: "flag" },
  });
  assert.deepEqual(group.modules.b.axis, { $param: "axisParam" });
  assert.equal(group.modules.a.description, "投影\n保留说明");
  assert.equal(group.modules.a.params.width.$param, "width");
  assert.equal(Object.hasOwn(outer.modules.out, "paramDefs"), false);
  // The parent scope keeps its own declarations and defaults untouched.
  assert.deepEqual(outer.paramDefs, doc.modules.outer.paramDefs);
  assert.deepEqual(outer.params, { width: 12, axisParam: 1, flag: false });
});

test("成组只需桥接直接引用参数的字面值不产生桥接，且保留私有变量描述", () => {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "outer");
  addVariable(doc, ["outer"], "t", { dtype: "float32", description: "中间量\n说明" });
  addModule(doc, ["outer"], "a", "Project", ["x"], ["t"], {});
  doc.modules.outer.modules.a.params = { width: 8 };
  addModule(doc, ["outer"], "b", "concat", ["t", "x"], [], { axis: 1 });
  doc.modules.outer.paramDefs = { width: { type: "int", default: 64 } };
  doc.modules.outer.params = { width: 4 };
  const next = groupModulesIntoSubgraph(doc, ["outer"], ["a", "b"], "group");
  const group = next.modules.outer.modules.group;
  assert.equal(Object.hasOwn(group, "paramDefs"), false);
  assert.equal(Object.hasOwn(group, "params"), false);
  assert.deepEqual(group.modules.a.params, { width: 8 });
  assert.equal(group.modules.b.axis, 1);
  assert.equal(group.variables.t.description, "中间量\n说明");
  assert.equal(Object.hasOwn(next.modules.outer.variables, "t"), false);
});

test("成组遇到坏引用时抛错且不改原图", () => {
  const cases = [
    // Missing declaration in the current scope paramDefs.
    (doc) => {
      addModule(doc, ["outer"], "a", "Project", ["x"], ["y"]);
      doc.modules.outer.modules.a.params = { width: { $param: "missing" } };
      doc.modules.outer.paramDefs = { width: { type: "int", default: 64 } };
    },
    // Malformed reference object.
    (doc) => {
      addModule(doc, ["outer"], "a", "Project", ["x"], ["y"]);
      doc.modules.outer.modules.a.params = { width: { $param: "width", extra: 1 } };
      doc.modules.outer.paramDefs = { width: { type: "int", default: 64 } };
    },
    // Referenced required parameter has neither value nor default.
    (doc) => {
      addModule(doc, ["outer"], "a", "Project", ["x"], ["y"]);
      doc.modules.outer.modules.a.params = { width: { $param: "width" } };
      doc.modules.outer.paramDefs = { width: { type: "int" } };
    },
    // Malformed axis reference.
    (doc) => {
      addModule(doc, ["outer"], "a", "concat", ["x", "x"], []);
      doc.modules.outer.modules.a.axis = { axis: 1 };
      doc.modules.outer.paramDefs = { axisParam: { type: "int", default: 0 } };
    },
    // Root scope has no parameters to bridge from.
    (doc) => {
      addModule(doc, [], "a", "Project", ["x"], ["y"]);
      doc.modules.a.params = { width: { $param: "width" } };
      doc.paramDefs = { width: { type: "int", default: 64 } };
    },
  ];
  for (const prepare of cases) {
    const doc = emptyDoc();
    addVariable(doc, [], "x", { dtype: "float32" });
    addVariable(doc, [], "y", { dtype: "float32" });
    const atPath = prepare === cases[4] ? [] : ["outer"];
    if (atPath.length > 0) addSubgraph(doc, [], "outer");
    prepare(doc);
    const before = snapshot(doc);
    assert.throws(() => groupModulesIntoSubgraph(doc, atPath, ["a"], "group"), /参数|引用|paramDefs|axis|params/);
    assert.equal(snapshot(doc), before);
  }
});

test("变量复制在剪贴板往返中保留多行描述，节点与子图元数据也不丢", () => {
  const doc = {
    version: 2,
    variables: {
      x: { dtype: "float32", shape: [2, 3], description: "变量说明\n第二行 😀" },
    },
    modules: {
      leaf: {
        op: "Project", inputs: ["x"], outputs: [], params: { width: 4 },
        description: "叶模块说明\n第二行",
      },
      sub: {
        description: "子图说明\n保留",
        paramDefs: { width: { type: "int", min: 1, default: 64, description: "宽" } },
        params: { width: 8 },
        variables: { z: { dtype: "float32", description: "本地变量\n说明" } },
        modules: {
          inner: {
            op: "Project", inputs: ["z"], outputs: [],
            params: { width: { $param: "width" } },
            description: "内层\n说明",
          },
        },
      },
    },
  };
  const before = snapshot(doc);
  const cap = captureClipboard(doc, [], [
    { kind: "variable", name: "x" },
    { kind: "module", name: "leaf" },
    { kind: "subgraph", name: "sub" },
  ]);
  assert.equal(cap.ok, true);
  assert.equal(cap.clipboard.variables.x.description, "变量说明\n第二行 😀");
  assert.equal(cap.clipboard.nodes.leaf.description, "叶模块说明\n第二行");
  assert.deepEqual(cap.clipboard.nodes.sub, doc.modules.sub);
  assert.notEqual(cap.clipboard.nodes.sub, doc.modules.sub);
  assert.equal(snapshot(doc), before);
  const pasted = pasteClipboard(doc, [], cap.clipboard);
  assert.equal(pasted.ok, true);
  assert.equal(snapshot(doc), before);
  const out = pasted.doc;
  assert.equal(out.variables.x_copy.description, "变量说明\n第二行 😀");
  assert.deepEqual(out.variables.x_copy.shape, [2, 3]);
  assert.equal(out.modules.leaf_copy.description, "叶模块说明\n第二行");
  assert.deepEqual(out.modules.leaf_copy.params, { width: 4 });
  // A self-contained subgraph copy keeps its full comment/paramDefs/params payload.
  assert.deepEqual(out.modules.sub_copy, doc.modules.sub);
  assert.notEqual(out.modules.sub_copy, doc.modules.sub);
  assert.equal(out.modules.sub_copy.description, "子图说明\n保留");
  assert.deepEqual(out.modules.sub_copy.paramDefs, doc.modules.sub.paramDefs);
  assert.deepEqual(out.modules.sub_copy.params, { width: 8 });
});

test("剪贴板跨作用域粘贴显式拒绝含自由引用的快照且不改目标文档", () => {
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: {
      a: {
        variables: {},
        paramDefs: { width: { type: "int", default: 64 } },
        params: { width: 8 },
        modules: {
          leaf: { op: "Project", inputs: ["x"], outputs: [], params: { width: { $param: "width" } } },
        },
      },
      b: {
        variables: {},
        paramDefs: { width: { type: "int", default: 64 } },
        params: { width: 8 },
        modules: {},
      },
    },
  };
  const before = snapshot(doc);
  const cap = captureClipboard(doc, ["a"], [{ kind: "module", name: "leaf" }]);
  assert.equal(cap.ok, true);
  const cross = pasteClipboard(doc, ["b"], cap.clipboard);
  assert.equal(cross.ok, false);
  assert.equal(cross.issues[0].code, "copy-scope");
  assert.match(cross.issues[0].message, /自由引用|同名|参数/);
  assert.equal(Object.hasOwn(cross, "doc"), false);
  assert.equal(snapshot(doc), before);
  // A copied self-contained subgraph pasted into another scope is still refused.
  const capSub = captureClipboard(doc, [], [{ kind: "subgraph", name: "a" }]);
  assert.equal(capSub.ok, true);
  assert.equal(capSub.clipboard.nodes.a.description, undefined);
  const crossSub = pasteClipboard(doc, ["b"], capSub.clipboard);
  assert.equal(crossSub.ok, false);
  assert.equal(crossSub.issues[0].code, "copy-scope");
  assert.equal(snapshot(doc), before);
});

test("释放子图时直系 params/axis 引用代入实际覆盖、默认值与父引用", () => {
  // Literal override 16 and literal axis 0.
  const override = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: {
      block: {
        variables: {},
        paramDefs: {
          width: { type: "int", min: 1, default: 64 },
          axisParam: { type: "int", default: 1 },
          active: { type: "bool", default: true },
          label: { type: "string", default: "default" },
        },
        params: { width: 16, axisParam: 0, active: false, label: "" },
        modules: {
          project: {
            op: "Project", inputs: ["x"], outputs: ["y"],
            params: { width: { $param: "width" }, active: { $param: "active" }, label: { $param: "label" } },
          },
          join: { op: "concat", inputs: ["x", "x"], outputs: [], axis: { $param: "axisParam" } },
          literal: { op: "Project", inputs: ["x"], outputs: [], params: { width: 5 } },
        },
      },
    },
  };
  const overrideBefore = snapshot(override);
  assert.equal(releaseBlockReason(override, [], "block"), "");
  const overridePlan = planReleaseSubgraph(override, [], "block");
  assert.equal(snapshot(override), overrideBefore);
  assert.equal(overridePlan.doc.modules.project.params.width, 16);
  assert.equal(overridePlan.doc.modules.project.params.active, false);
  assert.equal(overridePlan.doc.modules.project.params.label, "");
  assert.equal(overridePlan.doc.modules.join.axis, 0);
  assert.equal(overridePlan.doc.modules.literal.params.width, 5);
  assert.equal(Object.hasOwn(overridePlan.doc.modules.project, "paramDefs"), false);

  // Defaults are substituted only when no instance value exists.
  const defaults = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: {
      block: {
        variables: {},
        paramDefs: {
          width: { type: "int", default: 64 },
          axisParam: { type: "int", default: 1 },
        },
        modules: {
          project: { op: "Project", inputs: ["x"], outputs: ["y"], params: { width: { $param: "width" } } },
          join: { op: "concat", inputs: ["x", "x"], outputs: [], axis: { $param: "axisParam" } },
        },
      },
    },
  };
  const defaultPlan = planReleaseSubgraph(defaults, [], "block");
  assert.equal(defaultPlan.doc.modules.project.params.width, 64);
  assert.equal(defaultPlan.doc.modules.join.axis, 1);
  assert.equal(Object.hasOwn(defaultPlan.doc.modules.project.params.width, "$param"), false);

  // Parent reference survives as a reference to the parent parameter.
  const parentRef = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: {
      outer: {
        variables: {},
        paramDefs: { outerWidth: { type: "int", default: 32 } },
        params: { outerWidth: 8 },
        modules: {
          block: {
            variables: {},
            paramDefs: { width: { type: "int", default: 4 } },
            params: { width: { $param: "outerWidth" } },
            modules: {
              project: { op: "Project", inputs: ["x"], outputs: ["y"], params: { width: { $param: "width" } } },
            },
          },
        },
      },
    },
  };
  const parentBefore = snapshot(parentRef);
  assert.equal(releaseBlockReason(parentRef, ["outer"], "block"), "");
  const parentPlan = planReleaseSubgraph(parentRef, ["outer"], "block");
  assert.equal(snapshot(parentRef), parentBefore);
  const promoted = parentPlan.doc.modules.outer.modules;
  assert.equal(Object.hasOwn(promoted, "block"), false);
  assert.deepEqual(promoted.project.params.width, { $param: "outerWidth" });
  assert.deepEqual(parentPlan.doc.modules.outer.paramDefs, parentRef.modules.outer.paramDefs);
  assert.deepEqual(parentPlan.doc.modules.outer.params, { outerWidth: 8 });
});

test("释放只改写被去掉层的直系引用，不跨层误改嵌套子图自己的参数", () => {
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: {
      outer: {
        variables: {},
        paramDefs: { base: { type: "int", default: 4 } },
        params: { base: 9 },
        modules: {
          block: {
            description: "",
            variables: {},
            paramDefs: { w: { type: "int", default: 4 }, d: { type: "bool", default: false } },
            params: { w: { $param: "base" } },
            modules: {
              leaf: { op: "Project", inputs: ["x"], outputs: ["y"], params: { width: { $param: "w" }, active: { $param: "d" } } },
              mid: {
                description: "中间子图说明\n保留",
                variables: {},
                paramDefs: { h: { type: "int", default: 7 }, w: { type: "int", default: 3 } },
                // mid.params references block.w; the differently named key w
                // resolves from mid itself for its own descendants only.
                params: { h: { $param: "w" }, w: 3 },
                modules: {
                  deepLeaf: {
                    op: "concat", inputs: ["x", "x"], outputs: [],
                    axis: { $param: "h" },
                    params: { width: { $param: "w" } },
                  },
                  deepest: {
                    variables: {},
                    paramDefs: { k: { type: "int", default: 1 } },
                    params: { k: 1 },
                    modules: {
                      bottom: { op: "Project", inputs: ["x"], outputs: [], params: { width: { $param: "k" } } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  const before = snapshot(doc);
  assert.equal(releaseBlockReason(doc, ["outer"], "block"), "");
  const plan = planReleaseSubgraph(doc, ["outer"], "block");
  assert.equal(snapshot(doc), before);
  const promoted = plan.doc.modules.outer.modules;
  // block.w resolved to outer.base: both direct children get the parent reference.
  assert.deepEqual(promoted.leaf.params.width, { $param: "base" });
  assert.deepEqual(promoted.leaf.params.active, false);
  assert.deepEqual(promoted.mid.params, { h: { $param: "base" }, w: 3 });
  // Descendants still reference their own direct parent, never block.w.
  assert.deepEqual(promoted.mid.modules.deepLeaf.axis, { $param: "h" });
  assert.deepEqual(promoted.mid.modules.deepLeaf.params.width, { $param: "w" });
  assert.deepEqual(promoted.mid.modules.deepest.modules.bottom.params.width, { $param: "k" });
  assert.equal(promoted.mid.description, "中间子图说明\n保留");
  assert.deepEqual(promoted.mid.paramDefs, doc.modules.outer.modules.block.modules.mid.paramDefs);
});

test("释放遇到坏引用时报告原因、抛错且不改原图", () => {
  function base() {
    return {
      version: 2,
      variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
      modules: {
        outer: {
          variables: {},
          paramDefs: { baseWidth: { type: "int", default: 32 } },
          modules: {
            block: {
              variables: {},
              paramDefs: { width: { type: "int", default: 64 } },
              modules: {
                leaf: { op: "Project", inputs: ["x"], outputs: ["y"], params: { width: { $param: "width" } } },
              },
            },
          },
        },
      },
    };
  }
  const cases = [
    (doc) => {
      doc.modules.outer.modules.block.modules.leaf.params = { width: { $param: "missing" } };
    },
    (doc) => {
      doc.modules.outer.modules.block.params = { width: { $param: "ghost" } };
    },
    (doc) => {
      doc.modules.outer.modules.block.paramDefs = { width: { type: "int" } };
      doc.modules.outer.modules.block.params = {};
    },
    (doc) => {
      doc.modules.outer.modules.block.modules.leaf.params = { width: { $param: "width", extra: 1 } };
    },
    (doc) => {
      doc.modules.outer.modules.block.modules.join = {
        op: "concat", inputs: ["x", "x"], outputs: [], axis: { axis: 1 },
      };
    },
    (doc) => {
      // Direct leaf cannot skip block and reference the outer scope's param.
      doc.modules.outer.modules.block.paramDefs = {};
      doc.modules.outer.modules.block.modules.leaf.params = { width: { $param: "baseWidth" } };
    },
  ];
  for (const mutate of cases) {
    const doc = base();
    mutate(doc);
    const before = snapshot(doc);
    const reason = releaseBlockReason(doc, ["outer"], "block");
    assert.notEqual(reason, "");
    assert.match(reason, /参数|引用|axis|params|缺少|默认/);
    assert.throws(() => planReleaseSubgraph(doc, ["outer"], "block"), /参数|引用|axis|params|缺少|默认/);
    assert.equal(snapshot(doc), before);
  }
  // A parent reference at the root has no parent paramDefs to point at.
  const rootRef = {
    version: 2,
    variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
    modules: {
      block: {
        variables: {},
        paramDefs: { width: { type: "int", default: 4 } },
        params: { width: { $param: "outer" } },
        modules: {
          leaf: { op: "Project", inputs: ["x"], outputs: ["y"], params: { width: { $param: "width" } } },
        },
      },
    },
  };
  const rootBefore = snapshot(rootRef);
  assert.match(releaseBlockReason(rootRef, [], "block"), /参数|引用/);
  assert.throws(() => planReleaseSubgraph(rootRef, [], "block"), /参数|引用/);
  assert.equal(snapshot(rootRef), rootBefore);
});

test("成组后再释放可还原含参数桥接的原文档", () => {
  const original = {
    version: 2,
    variables: {
      x: { dtype: "float32", description: "输入\n保留" },
      y: { dtype: "float32" },
    },
    modules: {
      block: {
        variables: {},
        paramDefs: {
          width: { type: "int", min: 1, default: 32, description: "宽" },
          axisParam: { type: "int", default: 0 },
        },
        params: { width: 12, axisParam: 1 },
        modules: {
          a: { op: "Project", inputs: ["x"], outputs: ["y"], params: { width: { $param: "width" } }, description: "投影\n说明" },
          b: { op: "concat", inputs: ["x", "x"], outputs: [], axis: { $param: "axisParam" } },
        },
      },
    },
  };
  const before = snapshot(original);
  const grouped = groupModulesIntoSubgraph(original, ["block"], ["a", "b"], "group");
  assert.equal(snapshot(original), before);
  const inner = grouped.modules.block.modules.group;
  assert.deepEqual(inner.params, { width: { $param: "width" }, axisParam: { $param: "axisParam" } });
  const plan = planReleaseSubgraph(grouped, ["block"], "group");
  assert.deepEqual(plan.doc, original);
  assert.equal(snapshot(original), before);
});

test("释放保留变量描述并把描述为空的子图视为无损失", () => {
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: {
      block: {
        description: "",
        variables: { t: { dtype: "float32", description: "私有变量\n说明" } },
        paramDefs: { width: { type: "int", default: 8 } },
        params: { width: 4 },
        modules: { leaf: { op: "Project", inputs: ["x"], outputs: ["t"], params: { width: { $param: "width" } } } },
      },
    },
  };
  const before = snapshot(doc);
  assert.equal(releaseBlockReason(doc, [], "block"), "");
  const plan = planReleaseSubgraph(doc, [], "block");
  assert.equal(snapshot(doc), before);
  assert.equal(plan.doc.variables.t.description, "私有变量\n说明");
  assert.equal(plan.doc.modules.leaf.params.width, 4);
  // A non-empty description is still unmergeable metadata and blocks release.
  const described = clone(doc);
  described.modules.block.description = "不能丢的说明";
  assert.match(releaseBlockReason(described, [], "block"), /description|字段/);
  assert.throws(() => planReleaseSubgraph(described, [], "block"), /description|字段/);
});

test("释放校验壳自身未被子节点引用的参数坏值与缺失必填值", () => {
  function base() {
    return {
      version: 2,
      variables: { x: { dtype: "float32" }, y: { dtype: "float32" } },
      modules: {
        outer: {
          variables: {},
          paramDefs: { parentWidth: { type: "int", default: 32 } },
          modules: {
            block: {
              variables: {},
              paramDefs: { width: { type: "int", default: 64 } },
              params: { width: 8 },
              modules: {
                leaf: { op: "Project", inputs: ["x"], outputs: ["y"], params: { width: 5 } },
              },
            },
          },
        },
      },
    };
  }
  // A malformed / unresolvable parent reference is bad even when no child uses it.
  for (const mutate of [
    (doc) => { doc.modules.outer.modules.block.params.width = { $param: "ghost" }; },
    (doc) => { doc.modules.outer.modules.block.params.width = { $param: "parentWidth", extra: 1 }; },
    (doc) => { doc.modules.outer.modules.block.params = {}; doc.modules.outer.modules.block.paramDefs = { width: { type: "int" } }; },
    (doc) => { doc.modules.outer.modules.block.params = { stray: 1 }; doc.modules.outer.modules.block.paramDefs = { width: { type: "int", default: 4 } }; },
    (doc) => { doc.modules.outer.modules.block.params = { width: null }; },
  ]) {
    const doc = base();
    mutate(doc);
    const before = snapshot(doc);
    const reason = releaseBlockReason(doc, ["outer"], "block");
    assert.notEqual(reason, "");
    assert.match(reason, /参数|引用|paramDefs|params|缺少|默认/);
    assert.throws(() => planReleaseSubgraph(doc, ["outer"], "block"), /参数|引用|paramDefs|params|缺少|默认/);
    assert.equal(snapshot(doc), before);
  }
});

test("同路径粘贴时目标作用域缺失或漂移的自由参数引用被显式拒绝", () => {
  const source = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: {
      a: {
        variables: {},
        paramDefs: { width: { type: "int", default: 64 } },
        params: { width: 8 },
        modules: {
          leaf: { op: "Project", inputs: ["x"], outputs: [], params: { width: { $param: "width" } } },
        },
      },
    },
  };
  const cap = captureClipboard(source, ["a"], [{ kind: "module", name: "leaf" }]);
  assert.equal(cap.ok, true);
  assert.equal(cap.clipboard.nodes.leaf.params.width.$param, "width");
  const missingTarget = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: { a: { variables: {}, modules: {} } },
  };
  const missingBefore = snapshot(missingTarget);
  const missing = pasteClipboard(missingTarget, ["a"], cap.clipboard);
  assert.equal(missing.ok, false);
  assert.equal(missing.issues[0].code, "param-ref");
  assert.match(missing.issues[0].message, /自由引用|参数|同名/);
  assert.equal(Object.hasOwn(missing, "doc"), false);
  assert.equal(snapshot(missingTarget), missingBefore);
  // A same-named declaration with no value/default cannot resolve either.
  const unresolvedTarget = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: { a: { variables: {}, paramDefs: { width: { type: "int" } }, modules: {} } },
  };
  const unresolvedBefore = snapshot(unresolvedTarget);
  const unresolved = pasteClipboard(unresolvedTarget, ["a"], cap.clipboard);
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.issues[0].code, "param-ref");
  assert.equal(snapshot(unresolvedTarget), unresolvedBefore);
  // With the declaration resolvable the reference stays a reference, not a value.
  const declaredTarget = {
    version: 2,
    variables: { x: { dtype: "float32" } },
    modules: { a: { variables: {}, paramDefs: { width: { type: "int", default: 64 } }, params: { width: 4 }, modules: {} } },
  };
  const ok = pasteClipboard(declaredTarget, ["a"], cap.clipboard);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.doc.modules.a.modules.leaf_copy.params, { width: { $param: "width" } });
  assert.equal(Object.hasOwn(declaredTarget.modules.a.modules, "leaf_copy"), false);
});
