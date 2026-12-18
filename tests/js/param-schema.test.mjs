import test from "node:test";
import assert from "node:assert/strict";
import {
  DESCRIPTION_MAX,
  MAX_SAFE_INTEGER,
  axisRefOptions,
  controlFromParamValue,
  countChars,
  decodeEnumSelection,
  deepEqual,
  descriptionIssue,
  enumChoiceLabel,
  enumDefaultOptions,
  enumValueOptions,
  evaluateParamControls,
  formatValueText,
  isValidParamName,
  parameterHintText,
  parseAxisText,
  parseChoicesText,
  parseValueText,
  rowsFromDefs,
  rowsToDefs,
  validateAxisControl,
  validateDefs,
  validateDescription,
  validateParamValue,
  validateParams,
  createParamValuesForm,
} from "../../src/vari_ai/app/static/param-schema.mjs";
import {
  createMetaState,
  evaluateMetaState,
  createMetaEditor,
} from "../../src/vari_ai/app/static/meta-editor.mjs";

const clone = (value) => JSON.parse(JSON.stringify(value));

test("description: multiline plain text, 4096 code points, explicit null rejected", () => {
  assert.equal(descriptionIssue(undefined), null);
  assert.equal(descriptionIssue(""), null);
  assert.equal(descriptionIssue("第一行\n第二行"), null);
  assert.match(descriptionIssue(null), /字符串/);
  assert.match(descriptionIssue(12), /字符串/);
  assert.equal(descriptionIssue("😀".repeat(4096)), null);
  assert.match(descriptionIssue("😀".repeat(4097)), /4096/);
  assert.equal(countChars("😀"), 1);
  assert.match(descriptionIssue("x\ud800"), /代理项/);
  assert.equal(validateDescription(undefined).value, "");
  assert.equal(validateDescription(null).ok, false);
  assert.equal(validateDescription("a\nb").value, "a\nb");
});

test("param names: ASCII identifier, keyword and prototype names rejected", () => {
  assert.equal(isValidParamName("width"), true);
  assert.equal(isValidParamName("a_1"), true);
  assert.equal(isValidParamName("A".repeat(32)), true);
  assert.equal(isValidParamName("A".repeat(33)), false);
  assert.equal(isValidParamName("1abc"), false);
  assert.equal(isValidParamName("宽度"), false);
  assert.equal(isValidParamName("a-b"), false);
  assert.equal(isValidParamName("class"), false);
  assert.equal(isValidParamName("__proto__"), false);
  assert.equal(isValidParamName("constructor"), false);
  assert.equal(isValidParamName("prototype"), false);
  assert.equal(isValidParamName(""), false);
});

test("validateDefs accepts every type with literal defaults and preserves original fields", () => {
  const raw = {
    width: { type: "int", min: 1, max: 256, default: 64, description: "宽" },
    active: { type: "bool", default: true },
    scale: { type: "float", min: 0.5, max: 4, default: 1.5 },
    label: { type: "string", default: "x", description: "标签" },
    mode: { type: "enum", choices: ["a", "b"], default: "a" },
    dims: { type: "ints", default: [1, 2, 3] },
    batch: { type: "dim", default: "N" },
    cells: { type: "dim", default: 64 },
    requiredInt: { type: "int", required: true },
    optionalInt: { type: "int", default: 0, required: false },
  };
  const result = validateDefs(raw);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.defs, raw);
  assert.deepEqual(Object.keys(result.defs.width), ["type", "min", "max", "default", "description"]);
  assert.deepEqual(validateDefs(undefined), { ok: true, defs: {}, errors: [] });
  assert.equal(validateDefs(null).ok, false);
  assert.equal(validateDefs([]).ok, false);
  assert.equal(validateDefs({ pad: { type: "int", label: "宽" } }).ok, false);
  assert.match(validateDefs({ pad: { type: "int", label: "宽" } }).errors[0].message, /未知字段/);
});

test("validateDefs enforces required/default agreement, bounds, enum and safe integers", () => {
  const bad = [
    [{ a: { type: "int", required: true, default: 1 } }, /required/],
    [{ a: { type: "int", required: false } }, /required/],
    [{ a: { type: "int", required: 1 } }, /required/],
    [{ a: { type: "int", min: 5, max: 1 } }, /min 不能大于 max/],
    [{ a: { type: "float", min: "1" } }, /min/],
    [{ a: { type: "int", min: 1.5 } }, /整数/],
    [{ a: { type: "int", min: MAX_SAFE_INTEGER + 1 } }, /安全整数/],
    [{ a: { type: "int", default: 1.5 } }, /default/],
    [{ a: { type: "int", default: "1" } }, /default/],
    [{ a: { type: "int", default: MAX_SAFE_INTEGER + 1 } }, /default/],
    [{ a: { type: "int", default: true } }, /default/],
    [{ a: { type: "float", default: 9007199254740993 } }, /default/],
    [{ a: { type: "float", default: "1" } }, /default/],
    [{ a: { type: "bool", default: 1 } }, /default/],
    [{ a: { type: "bool", default: "true" } }, /default/],
    [{ a: { type: "string", default: 5 } }, /default/],
    [{ a: { type: "string", default: "x".repeat(4097) } }, /default/],
    [{ a: { type: "string", default: null } }, /default/],
    [{ a: { type: "enum", choices: [], default: "a" } }, /choices/],
    [{ a: { type: "enum", choices: ["a", "a"], default: "a" } }, /重复/],
    [{ a: { type: "enum", choices: ["a"], default: "b" } }, /default/],
    [{ a: { type: "enum", choices: ["a", 1], default: "a" } }, /choices/],
    [{ a: { type: "enum", default: "a" } }, /choices/],
    [{ a: { type: "int", choices: ["a"] } }, /choices/],
    [{ a: { type: "bool", min: 0 } }, /min\/max/],
    [{ a: { type: "enum", choices: new Array(65).fill(0).map((_, i) => String(i)), default: "0" } }, /64/],
    [{ a: { type: "ints", default: [1, 2.5] } }, /default/],
    [{ a: { type: "ints", default: "1" } }, /default/],
    [{ a: { type: "ints", default: new Array(65).fill(1) } }, /default/],
    [{ a: { type: "int", min: 1, default: 0 } }, /default/],
    [{ a: { type: "int", max: 3, default: 4 } }, /default/],
    [{ a: { type: "ints", default: [1], min: 0 } }, /min\/max/],
    [{ a: { type: "dim", default: 0 } }, /default/],
    [{ a: { type: "dim", default: -3 } }, /default/],
    [{ a: { type: "dim", default: "1N" } }, /default/],
    [{ a: { type: "dim", default: "class" } }, /default/],
    [{ a: { type: "dim", default: "N", min: 1 } }, /min\/max/],
    [{ a: { type: "int", description: 7 } }, /description/],
    [{ a: { type: "int", description: null } }, /description/],
    [{ a: { type: "nope" } }, /type/],
    [{ a: { type: "int", extra: 1 } }, /未知字段/],
    [{ a: 3 }, /定义必须是对象/],
    [JSON.parse('{"__proto__":{"type":"int"}}'), /参数名不合法/],
  ];
  for (const [defs, pattern] of bad) {
    const result = validateDefs(defs);
    assert.equal(result.ok, false, JSON.stringify(defs));
    assert.match(result.errors.map((item) => item.message).join(" | "), pattern, JSON.stringify(defs));
  }
  const tooMany = {};
  for (let i = 0; i < 65; i += 1) tooMany["p" + i] = { type: "int" };
  assert.match(validateDefs(tooMany).errors.map((e) => e.message).join(" "), /最多 64/);
  // explicit required:false with default and required:true without default stay valid
  assert.equal(validateDefs({ a: { type: "int", required: false, default: 0 } }).ok, true);
  assert.equal(validateDefs({ a: { type: "int", required: true } }).ok, true);
});

test("parseValueText supports all types and rejects bad syntax without writing defaults", () => {
  const intDef = { type: "int", min: 1, max: 10 };
  assert.equal(parseValueText(intDef, "").unset, true);
  assert.equal(parseValueText(intDef, " 7 ").value, 7);
  assert.match(parseValueText(intDef, "1.5", "width").error, /width.*整数/);
  assert.match(parseValueText(intDef, "11", "width").error, /最大值/);
  assert.match(parseValueText(intDef, "0", "width").error, /最小值/);
  assert.match(parseValueText(intDef, String(MAX_SAFE_INTEGER + 1), "width").error, /安全整数/);

  const floatDef = { type: "float", min: -1.5, max: 2.5 };
  assert.equal(parseValueText(floatDef, "0.25").value, 0.25);
  assert.equal(parseValueText(floatDef, "-1").value, -1);
  assert.equal(parseValueText(floatDef, "1e-3").value, 0.001);
  for (const bad of ["NaN", "Infinity", "0x10", "1.2.3", "abc"]) {
    assert.equal(parseValueText(floatDef, bad).ok, false, bad);
  }
  assert.match(parseValueText(floatDef, "9007199254740993").error, /安全整数/);
  assert.equal(parseValueText(floatDef, "3").ok, false);

  const boolDef = { type: "bool" };
  assert.equal(parseValueText(boolDef, "true").value, true);
  assert.equal(parseValueText(boolDef, "false").value, false);
  assert.equal(parseValueText(boolDef, "1").ok, false);
  assert.equal(parseValueText(boolDef, "True").ok, false);
  assert.equal(parseValueText(boolDef, "").unset, true);

  const stringDef = { type: "string" };
  assert.equal(parseValueText(stringDef, "  spaced  ").value, "  spaced  ");
  assert.equal(parseValueText(stringDef, "x".repeat(4096)).ok, true);
  assert.equal(parseValueText(stringDef, "x".repeat(4097)).ok, false);
  assert.equal(parseValueText(stringDef, "").unset, true);

  const enumDef = { type: "enum", choices: ["a", "b"] };
  assert.equal(parseValueText(enumDef, "a").value, "a");
  assert.equal(parseValueText(enumDef, "c").ok, false);
  assert.equal(parseValueText(enumDef, "").unset, true);

  const intsDef = { type: "ints" };
  assert.deepEqual(parseValueText(intsDef, "1, 2, 3").value, [1, 2, 3]);
  assert.deepEqual(parseValueText(intsDef, "[1,2,3]").value, [1, 2, 3]);
  assert.deepEqual(parseValueText(intsDef, "[]").value, []);
  assert.deepEqual(parseValueText(intsDef, "4 5").value, [4, 5]);
  assert.equal(parseValueText(intsDef, "1, x").ok, false);
  assert.equal(parseValueText(intsDef, "[1, 2.5]").ok, false);
  assert.equal(parseValueText(intsDef, new Array(65).fill(1).join(",")).ok, false);
  assert.equal(parseValueText(intsDef, "1e2").ok, false);

  const dimDef = { type: "dim" };
  assert.equal(parseValueText(dimDef, "64").value, 64);
  assert.equal(parseValueText(dimDef, "N").value, "N");
  assert.equal(parseValueText(dimDef, "N_1").value, "N_1");
  for (const bad of ["0", "-1", "1.5", "N M", "1N", "class", "A".repeat(65)]) {
    assert.equal(parseValueText(dimDef, bad).ok, false, bad);
  }
});

test("validateParamValue distinguishes bool/int, ints arrays and enum membership", () => {
  assert.equal(validateParamValue({ type: "int" }, true).ok, false);
  assert.equal(validateParamValue({ type: "float" }, true).ok, false);
  assert.equal(validateParamValue({ type: "int" }, 1.5).ok, false);
  assert.equal(validateParamValue({ type: "int" }, null).ok, false);
  assert.equal(validateParamValue({ type: "bool" }, 1).ok, false);
  assert.equal(validateParamValue({ type: "ints" }, [1, true]).ok, false);
  assert.equal(validateParamValue({ type: "ints" }, "1,2").ok, false);
  assert.equal(validateParamValue({ type: "dim" }, 0).ok, false);
  assert.equal(validateParamValue({ type: "dim" }, "N").ok, true);
  assert.equal(validateParamValue({ type: "enum", choices: ["a"] }, "b").ok, false);
  assert.equal(validateParamValue({ type: "string" }, "").ok, true);
  assert.equal(validateParamValue({ type: "float" }, 1).ok, true);
  assert.equal(validateParamValue({ type: "float" }, 1e300).ok, false);
});

test("evaluateParamControls: explicit values only, missing-required and reference scope", () => {
  const defs = {
    width: { type: "int", default: 64 },
    hidden: { type: "int", default: 32 },
    active: { type: "bool", default: true },
    mode: { type: "enum", choices: ["a", "b"], default: "a" },
    requiredName: { type: "string" },
  };
  // Blank controls use defaults implicitly: params stays empty, only requiredName is missing.
  let result = evaluateParamControls(defs, [], { refDefs: defs });
  assert.equal(result.ok, false);
  assert.deepEqual(result.params, {});
  assert.match(result.errorsByName.requiredName, /缺少必填参数值/);
  assert.equal(result.errors.length, 1);

  const all = [
    { name: "width", mode: "literal", text: "128", ref: "" },
    { name: "hidden", mode: "literal", text: "", ref: "" },
    { name: "active", mode: "literal", text: "false", ref: "" },
    { name: "mode", mode: "literal", text: "b", ref: "" },
    { name: "requiredName", mode: "literal", text: "hello", ref: "" },
  ];
  result = evaluateParamControls(defs, all, { refDefs: defs });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.params, { width: 128, active: false, mode: "b", requiredName: "hello" });
  assert.equal(Object.hasOwn(result.params, "hidden"), false, "default must not be materialised");

  const ref = [
    { name: "width", mode: "ref", text: "", ref: "hidden" },
    { name: "requiredName", mode: "literal", text: "x", ref: "" },
  ];
  result = evaluateParamControls(defs, ref, { refDefs: defs });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.params.width, { $param: "hidden" });
  // Root scope: no refs allowed.
  result = evaluateParamControls(defs, ref, { refDefs: null });
  assert.equal(result.ok, false);
  assert.match(result.errorsByName.width, /未声明/);
  // A reference to an undeclared parameter or empty ref is rejected.
  result = evaluateParamControls(defs, [{ name: "width", mode: "ref", text: "", ref: "nope" }], { refDefs: defs });
  assert.match(result.errorsByName.width, /未声明/);
  result = evaluateParamControls(defs, [{ name: "width", mode: "ref", text: "", ref: "" }], { refDefs: defs });
  assert.match(result.errorsByName.width, /请选择/);
  // Bad literal values are reported with the parameter name.
  result = evaluateParamControls(defs, [
    { name: "width", mode: "literal", text: "1.5", ref: "" },
    { name: "requiredName", mode: "literal", text: "x", ref: "" },
  ], { refDefs: defs });
  assert.match(result.errorsByName.width, /整数/);
  // Unknown keys are reported (orphans on a node).
  result = evaluateParamControls({}, [], { unknownKeys: ["ghost"] });
  assert.match(result.errors.map((e) => e.message).join(" "), /未知参数: ghost/);
});

test("validateParams mirrors resolve_params checks and never fills defaults", () => {
  const defs = { width: { type: "int", default: 64 }, hidden: { type: "int" }, name: { type: "string" } };
  let result = validateParams(defs, { width: 128, hidden: 5, name: "a" }, { refDefs: defs });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.params, { width: 128, hidden: 5, name: "a" });
  assert.equal(validateParams(defs, { name: "a" }).ok, false);
  assert.match(validateParams(defs, { name: "a" }).errors.map((e) => e.message).join(" "), /hidden/);
  assert.match(validateParams(defs, { name: "a", ghost: 1 }).errors.map((e) => e.message).join(" "), /未知参数/);
  assert.match(validateParams(defs, { hidden: { $param: "x" }, name: "a" }, { refDefs: defs }).errors.map((e) => e.message).join(" "), /未声明/);
  assert.equal(validateParams(defs, { hidden: { $param: "x" }, name: "a" }, { refDefs: defs }).ok, false);
  assert.equal(validateParams(defs, null).ok, false);
  assert.match(validateParams(defs, { name: "a", width: { $param: "x", extra: 1 } }).errors.map((e) => e.message).join(" "), /恰好/);
  assert.equal(validateParams({ a: { type: "nope" } }, {}).ok, false);
});

test("rows round-trip preserves enum special characters, empty ints default, required and empty description", () => {
  const cases = [
    { a: { type: "enum", choices: ["a,b", "c"], default: "c" } },
    { a: { type: "enum", choices: [" left ", "right"], default: "right" } },
    { a: { type: "ints", default: [] } },
    { a: { type: "int", required: true } },
    { a: { type: "int", required: false, default: 0 } },
    { a: { type: "int", description: "" } },
    {
      width: { type: "int", min: 1, max: 256, default: 64, description: "宽" },
      active: { type: "bool", default: false },
      scale: { type: "float", min: 0.5, default: 1.5 },
      label: { type: "string", default: "" },
      mode: { type: "enum", choices: ["x", "y"], default: "y", required: false },
      dims: { type: "ints", default: [4, 8] },
      batch: { type: "dim", default: "N" },
      cells: { type: "dim", default: 64 },
    },
  ];
  for (const defs of cases) {
    const result = rowsToDefs(rowsFromDefs(clone(defs)));
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.deepEqual(result.defs, defs);
  }
});

test("rowsToDefs reports row-level problems and keeps best-effort defs", () => {
  let result = rowsToDefs([
    { id: 1, name: "width", type: "int", hasDefault: true, defaultText: "1.5", description: "", descriptionPresent: false, required: null, minText: "", maxText: "", choicesText: "" },
    { id: 2, name: "", type: "int", hasDefault: false, defaultText: "", description: "", descriptionPresent: false, required: null, minText: "", maxText: "", choicesText: "" },
    { id: 3, name: "width", type: "int", hasDefault: false, defaultText: "", description: "", descriptionPresent: false, required: null, minText: "", maxText: "", choicesText: "" },
  ]);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.rowId === 1 && /整数/.test(e.message)));
  assert.ok(result.errors.some((e) => e.rowId === 2 && /参数名不能为空/.test(e.message)));
  assert.ok(result.errors.some((e) => e.rowId === 3 && /重复/.test(e.message)));
  assert.deepEqual(Object.keys(result.defs), ["width"]);

  result = rowsToDefs([{ id: 1, name: "mode", type: "enum", hasDefault: true, defaultText: "a", description: "", descriptionPresent: false, required: null, minText: "", maxText: "", choicesText: "a, b" }]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.defs.mode, { type: "enum", choices: ["a", "b"], default: "a" });

  result = rowsToDefs([{ id: 1, name: "width", type: "int", hasDefault: false, defaultText: "", description: "", descriptionPresent: false, required: null, minText: "", maxText: "", choicesText: "" }]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.defs.width, { type: "int" });

  result = rowsToDefs([{ id: 1, name: "width", type: "int", hasDefault: false, defaultText: "", description: "", descriptionPresent: false, required: null, minText: "x", maxText: "", choicesText: "" }]);
  assert.equal(result.ok, false);
  assert.match(result.errors[0].message, /min/);
});

test("parseChoicesText accepts JSON string arrays (special chars) and comma lists", () => {
  assert.deepEqual(parseChoicesText('["a,b", "c"]').choices, ["a,b", "c"]);
  assert.deepEqual(parseChoicesText("a, b").choices, ["a", "b"]);
  assert.equal(parseChoicesText("").ok, false);
  assert.equal(parseChoicesText("a, a").ok, false);
  assert.equal(parseChoicesText('["a", 1]').ok, false);
  assert.equal(parseChoicesText("[" + new Array(65).fill('"x"').join(",") + "]").ok, false);
});

test("axis helpers: integer literal, int-only references and restore-friendly options", () => {
  assert.deepEqual(parseAxisText(" 1 "), { ok: true, value: 1 });
  assert.deepEqual(parseAxisText(""), { ok: true, unset: true });
  assert.equal(parseAxisText("1.5").ok, false);
  assert.equal(parseAxisText("N").ok, false);
  const scope = { axisParam: { type: "int", default: 1 }, width: { type: "dim", default: 64 }, active: { type: "bool", default: true } };
  assert.deepEqual(axisRefOptions(scope).map((item) => item.name), ["axisParam"]);
  assert.deepEqual(validateAxisControl({ mode: "literal", text: "1" }, scope), { ok: true, value: 1 });
  assert.deepEqual(validateAxisControl({ mode: "literal", text: "" }, scope), { ok: true, unset: true });
  assert.deepEqual(validateAxisControl({ mode: "ref", text: "", ref: "axisParam" }, scope), { ok: true, value: { $param: "axisParam" } });
  assert.match(validateAxisControl({ mode: "ref", text: "", ref: "width" }, scope).error, /只能引用 int/);
  assert.match(validateAxisControl({ mode: "ref", text: "", ref: "missing" }, scope).error, /未声明/);
  assert.match(validateAxisControl({ mode: "ref", text: "", ref: "axisParam" }, null).error, /未声明/);
});

// --- meta-editor pure model ------------------------------------------------

test("variable description patch: untouched, edited and cleared (undefined deletes)", () => {
  let state = createMetaState({ node: { dtype: "float32", shape: ["B", "N"], description: "旧说明" }, kind: "variable", pathLength: 0 });
  let result = evaluateMetaState(state);
  assert.equal(result.ok, true);
  assert.deepEqual(result.patch, {});
  assert.equal(result.hasChanges, false);
  state.description = "第一行\n第二行";
  result = evaluateMetaState(state);
  assert.deepEqual(result.patch, { description: "第一行\n第二行" });
  state.description = "";
  result = evaluateMetaState(state);
  assert.deepEqual(result.patch, { description: undefined });
  assert.ok(Object.hasOwn(result.patch, "description"));
  state.description = "x".repeat(4097);
  result = evaluateMetaState(state);
  assert.equal(result.ok, false);
  assert.match(result.errors[0].message, /4096/);
});

test("module params: defaults are hints only, explicit values and refs resolve to direct parent", () => {
  const entry = {
    op: "Project",
    description: "投影",
    paramDefs: {
      width: { type: "int", min: 1, default: 64, description: "宽" },
      hidden: { type: "int", default: 32 },
      active: { type: "bool", default: true },
    },
  };
  const node = { op: "Project", inputs: ["x"], outputs: ["y"] };
  const scopeDefs = { hidden: { type: "int", default: 32 } };
  let state = createMetaState({ node, kind: "module", entry, scopeDefs, pathLength: 1 });
  let result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, {}, "defaults must not be materialised");

  state.controls.set(1, { mode: "literal", text: "128", ref: "" });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { params: { width: 128 } });
  assert.equal(Object.hasOwn(result.patch.params, "hidden"), false);

  // Reset back to default removes the explicit value: no patch against the original.
  state.controls.set(1, { mode: "literal", text: "", ref: "" });
  result = evaluateMetaState(state);
  assert.deepEqual(result.patch, {});

  // Reference a parameter declared by the direct parent subgraph.
  state.controls.set(1, { mode: "ref", text: "", ref: "hidden" });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { params: { width: { $param: "hidden" } } });

  // Root scope (pathLength 0): references are rejected.
  let rootState = createMetaState({ node, kind: "module", entry, scopeDefs: null, pathLength: 0 });
  rootState.controls.set(1, { mode: "ref", text: "", ref: "hidden" });
  result = evaluateMetaState(rootState);
  assert.equal(result.ok, false);
  assert.match(result.errors.find((e) => e.scope === "param").message, /未声明/);

  // Required parameter without default: missing value blocks the apply.
  const requiredEntry = { op: "Project", paramDefs: { hidden: { type: "int" } } };
  let requiredState = createMetaState({ node, kind: "module", entry: requiredEntry, scopeDefs: null, pathLength: 0 });
  result = evaluateMetaState(requiredState);
  assert.equal(result.ok, false);
  assert.match(result.errors.map((e) => e.message).join(" "), /缺少必填参数值/);
  requiredState.controls.set(1, { mode: "literal", text: "16", ref: "" });
  result = evaluateMetaState(requiredState);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { params: { hidden: 16 } });
});

test("module axis: literal, reference and restore do not alter other fields", () => {
  const entry = { op: "concat", fields: [{ name: "axis", type: "int", required: false, default: null }], paramDefs: {} };
  const node = { op: "concat", inputs: ["a", "b"], outputs: ["c"], axis: 1 };
  let state = createMetaState({ node, kind: "module", entry, scopeDefs: { axisParam: { type: "int", default: 0 } }, pathLength: 1 });
  let result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, {});
  state.axis = { mode: "literal", text: "2", ref: "" };
  result = evaluateMetaState(state);
  assert.deepEqual(result.patch, { axis: 2 });
  state.axis = { mode: "ref", text: "", ref: "axisParam" };
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { axis: { $param: "axisParam" } });
  // Restoring the literal 0 (axisParam default) writes a number, never the ref object.
  state.axis = { mode: "literal", text: "0", ref: "" };
  result = evaluateMetaState(state);
  assert.deepEqual(result.patch, { axis: 0 });
  // A top-level (root) axis reference is not allowed.
  state = createMetaState({ node, kind: "module", entry, scopeDefs: null, pathLength: 0 });
  state.axis = { mode: "ref", text: "", ref: "axisParam" };
  result = evaluateMetaState(state);
  assert.equal(result.ok, false);
  assert.match(result.errors.find((e) => e.scope === "axis").message, /未声明/);
  // Clearing an original axis deletes the key.
  state = createMetaState({ node, kind: "module", entry, scopeDefs: null, pathLength: 0 });
  state.axis = { mode: "literal", text: "", ref: "" };
  result = evaluateMetaState(state);
  assert.equal(result.ok, true);
  assert.deepEqual(result.patch, { axis: undefined });
  assert.ok(Object.hasOwn(result.patch, "axis"));
});

test("subgraph definition and instance params: independent scopes and instanceOnly limits", () => {
  const node = {
    variables: {},
    modules: {},
    description: "子图说明",
    paramDefs: {
      width: { type: "int", default: 64, description: "宽" },
      hidden: { type: "int", default: 32 },
    },
    params: { width: 128 },
  };
  const parentDefs = { hidden: { type: "int", default: 32 }, other: { type: "bool", default: true } };
  let state = createMetaState({ node, kind: "subgraph", scopeDefs: parentDefs, pathLength: 1 });
  let result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, {}, "existing explicit width stays explicit; hidden default is not written");

  // Reference parent's hidden param for this instance: value becomes a reference.
  // Params are keyed by def row id: row 1 = width, row 2 = hidden.
  const hiddenRow = state.rows.find((row) => row.name === "hidden");
  state.controls.set(hiddenRow.id, { mode: "ref", text: "", ref: "hidden" });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { params: { width: 128, hidden: { $param: "hidden" } } });

  // Editing the definition (adding a required param) yields paramDefs patch only when changed.
  state = createMetaState({ node, kind: "subgraph", scopeDefs: parentDefs, pathLength: 1 });
  state.description = "改说明";
  result = evaluateMetaState(state);
  assert.deepEqual(result.patch, { description: "改说明" }, "description edit must not rewrite paramDefs");

  state = createMetaState({ node, kind: "subgraph", scopeDefs: parentDefs, pathLength: 1 });
  const newRow = { id: state.nextRowId, name: "scale", type: "float", hasDefault: true, defaultText: "1.5", description: "倍率", descriptionPresent: true, required: null, minText: "", maxText: "", choicesText: "" };
  state.rows.push(newRow);
  state.controls.set(newRow.id, { mode: "literal", text: "", ref: "" });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { paramDefs: { width: { type: "int", default: 64, description: "宽" }, hidden: { type: "int", default: 32 }, scale: { type: "float", description: "倍率", default: 1.5 } } });

  // instanceOnly: no paramDefs/axis edits; only description and params are allowed.
  state = createMetaState({ node, kind: "subgraph", scopeDefs: parentDefs, pathLength: 1, instanceOnly: true });
  assert.equal(state.defsEditable, false);
  state.description = "实例说明";
  const widthRow = state.rows.find((row) => row.name === "width");
  state.controls.set(widthRow.id, { mode: "literal", text: "256", ref: "" });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { description: "实例说明", params: { width: 256 } });
  for (const key of Object.keys(result.patch)) assert.ok(["description", "params"].includes(key));

  // locked: edits are not possible, but evaluation still works read-only.
  state = createMetaState({ node, kind: "subgraph", scopeDefs: parentDefs, pathLength: 1, locked: true });
  assert.equal(state.defsEditable, false);
  assert.equal(evaluateMetaState(state).patch !== null, true);
});

test("meta editor public API shape and readRegistration before a session", () => {
  const editor = createMetaEditor({ onApply: async () => {} });
  for (const key of ["render", "registration", "readRegistration", "resetRegistration", "focus"]) {
    assert.equal(typeof editor[key], "function", key);
  }
  assert.deepEqual(editor.readRegistration(), { paramDefs: {}, description: "", params: {}, valid: true, errors: [] });
});

// --- tiny DOM shim for the insert form -------------------------------------

function createMiniDom() {
  class Node {
    constructor(tag) {
      this.tagName = tag ? tag.toUpperCase() : "";
      this.children = [];
      this.parentNode = null;
      this.attrs = {};
      this.listeners = {};
      this._text = "";
      this.dataset = new Proxy({}, {
        set: (target, key, value) => {
          target[key] = value;
          this.attrs["data-" + String(key).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())] = String(value);
          return true;
        },
        get: (target, key) => target[key],
      });
      this.disabled = false;
      this.hidden = false;
      this.value = "";
      this.checked = false;
      this.className = "";
      this.isConnected = false;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node === null || node === undefined) continue;
        const child = typeof node === "string" ? new TextNode(node) : node;
        if (child.parentNode) {
          const index = child.parentNode.children.indexOf(child);
          if (index >= 0) child.parentNode.children.splice(index, 1);
        }
        child.parentNode = this;
        this.children.push(child);
        markConnected(child, this.isConnected || this === document.__attached);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (this.parentNode) {
        const index = this.parentNode.children.indexOf(this);
        if (index >= 0) this.parentNode.children.splice(index, 1);
        this.parentNode = null;
      }
      markConnected(this, false);
    }
    replaceWith(...nodes) {
      const parent = this.parentNode;
      if (!parent) return;
      const index = parent.children.indexOf(this);
      if (index < 0) return;
      parent.children.splice(index, 1);
      this.parentNode = null;
      markConnected(this, false);
      const list = nodes.map((node) => (typeof node === "string" ? new TextNode(node) : node));
      for (const node of list) {
        if (node.parentNode) {
          const oldIndex = node.parentNode.children.indexOf(node);
          if (oldIndex >= 0) node.parentNode.children.splice(oldIndex, 1);
        }
        node.parentNode = parent;
      }
      parent.children.splice(index, 0, ...list);
      for (const node of list) markConnected(node, parent.isConnected);
    }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
    get classList() {
      const self = this;
      const names = () => self.className.split(/\s+/).filter(Boolean);
      return {
        toggle(name, force) {
          const list = names();
          const has = list.includes(name);
          const on = force === undefined ? !has : Boolean(force);
          if (on && !has) list.push(name);
          if (!on && has) list.splice(list.indexOf(name), 1);
          self.className = list.join(" ");
          return on;
        },
        add(name) { if (!names().includes(name)) self.className = [...names(), name].join(" "); },
        remove(name) { self.className = names().filter((n) => n !== name).join(" "); },
        contains(name) { return names().includes(name); },
      };
    }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    dispatch(name, extra = {}) {
      const event = { target: this, preventDefault() {}, stopPropagation() {}, ...extra };
      for (const fn of this.listeners[name] || []) fn(event);
    }
    focus() { document.activeElement = this; }
    closest() { return null; }
    getClientRects() { return this.isConnected ? [{}] : []; }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
      return queryAll(this, selector);
    }
    contains(node) {
      let current = node;
      while (current) { if (current === this) return true; current = current.parentNode; }
      return false;
    }
  }
  class TextNode extends Node {
    constructor(text) { super(""); this._text = text; }
    get textContent() { return this._text; }
  }
  function markConnected(node, connected) {
    node.isConnected = connected;
    for (const child of node.children) markConnected(child, connected);
  }
  function matches(node, part) {
    if (!node || !node.tagName) return false;
    let rest = part;
    const idMatch = rest.match(/^#([A-Za-z0-9_-]+)/);
    if (idMatch) {
      if (node.getAttribute("id") !== idMatch[1]) return false;
      rest = rest.slice(idMatch[0].length);
    }
    const tagMatch = rest.match(/^[a-z]+/i);
    if (tagMatch) {
      if (node.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const attrRe = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|([^\]\s]+)))?\]/g;
    let match;
    while ((match = attrRe.exec(rest)) !== null) {
      const value = node.getAttribute(match[1]);
      if (value === null) return false;
      if (match[2] !== undefined && value !== match[2]) return false;
      if (match[3] !== undefined && value !== match[3]) return false;
    }
    rest = rest.replace(attrRe, "");
    const classMatch = rest.match(/\.([a-zA-Z0-9_-]+)/g);
    if (classMatch) {
      const classes = node.className.split(/\s+/);
      for (const cls of classMatch) if (!classes.includes(cls.slice(1))) return false;
    }
    return true;
  }
  function queryAll(root, selector) {
    const groups = selector.split(",").map((s) => s.trim());
    const out = [];
    function walk(node, chain) {
      for (const child of node.children) {
        if (!child.tagName) continue;
        for (const group of groups) {
          const parts = group.split(/\s+/).filter(Boolean);
          if (matches(child, parts[parts.length - 1])) {
            let ok = true;
            let index = chain.length - 1;
            let parent = child.parentNode;
            for (let p = parts.length - 2; p >= 0; p -= 1) {
              let found = false;
              while (parent && parent !== root.parentNode) {
                if (parent.tagName && matches(parent, parts[p])) { found = true; parent = parent.parentNode; break; }
                parent = parent.parentNode;
              }
              if (!found) { ok = false; break; }
            }
            if (ok && !out.includes(child)) out.push(child);
          }
        }
        walk(child, [...chain, child]);
      }
    }
    walk(root, []);
    return out;
  }
  const document = {
    activeElement: null,
    createElement: (tag) => new Node(tag),
    createTextNode: (text) => new TextNode(text),
  };
  const root = new Node("div");
  root.isConnected = true;
  document.__attached = root;
  return { document, root };
}

test("createParamValuesForm reads literal values, refs, defaults and required errors (DOM shim)", () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const container = document.createElement("div");
    root.append(container);
    const defs = {
      width: { type: "int", min: 1, default: 64, description: "宽" },
      active: { type: "bool", default: true },
      hidden: { type: "int", default: 32 },
      mode: { type: "enum", choices: ["a", "b"], default: "a" },
      label: { type: "string" },
      dims: { type: "ints", default: [1, 2] },
      batch: { type: "dim", default: "N" },
    };
    const outerDefs = { hidden: { type: "int", default: 32 } };
    const form = createParamValuesForm({ container, defs, values: { width: 128 }, outerDefs, description: "实例" });
    form.render();
    let read = form.read();
    assert.equal(read.valid, false, JSON.stringify(read.errors));
    assert.match(read.errors.join(" "), /label/);
    assert.deepEqual(read.params, { width: 128 }, "only explicit value, no defaults");
    assert.equal(read.description, "实例");

    // Fill the required string; then switch hidden to a parent reference.
    const labelInput = container.querySelector('[data-param-name="label"] .meta-param-input');
    labelInput.value = "hello";
    labelInput.dispatch("input");
    const hiddenRow = container.querySelector('[data-param-name="hidden"]');
    const modeSelect = hiddenRow.querySelector(".meta-mode-select");
    modeSelect.value = "ref";
    modeSelect.dispatch("change");
    read = form.read();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { width: 128, hidden: { $param: "hidden" }, label: "hello" });
    assert.equal(Object.hasOwn(read.params, "active"), false);

    // root scope (outerDefs null): reference mode is not offered and refs are rejected.
    const rootForm = createParamValuesForm({ container: document.createElement("div"), defs: { width: { type: "int", default: 64 } }, values: { width: { $param: "x" } }, outerDefs: null });
    rootForm.render();
    assert.equal(rootForm.read().valid, false);
    assert.match(rootForm.read().errors.join(" "), /未声明/);
    form.destroy();
  } finally {
    delete globalThis.document;
  }
});

// --- meta-editor DOM flow (DOM shim) ---------------------------------------

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function sampleOps() {
  return [
    { op: "Project", description: "投影算子说明", paramDefs: { width: { type: "int", default: 64, description: "宽" }, hidden: { type: "int", default: 32 } }, fields: [] },
    { op: "concat", fields: [{ name: "axis", type: "int", required: false, default: null }], paramDefs: {} },
    { op: "mul", fields: [] },
  ];
}

test("meta editor variable panel: apply, reject, preserve draft, rerender by key (DOM shim)", async () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const applied = [];
    let failNext = false;
    const editor = createMetaEditor({
      onApply: async (patch) => {
        if (failNext) { failNext = false; throw new Error("服务端拒绝：版本冲突"); }
        applied.push(patch);
      },
    });
    const container = document.createElement("div");
    root.append(container);
    const doc = { version: 2, variables: { x: { dtype: "float32", shape: ["B", "N"], description: "旧说明" } }, modules: {} };
    const ctx = { container, doc, path: [], kind: "variable", name: "x", node: doc.variables.x, ops: sampleOps(), locked: false, instanceOnly: false };
    const rootEl = editor.render(ctx);
    assert.ok(rootEl);
    assert.equal(container.querySelectorAll("#meta-description-input").length, 1);
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);
    const desc = container.querySelector("#meta-description-input");
    assert.equal(desc.value, "旧说明");
    desc.value = "第一行\n第二行";
    desc.dispatch("input");
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);
    assert.equal(container.querySelector("#meta-editor-status").hidden, true);
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied, [{ description: "第一行\n第二行" }]);
    assert.equal(container.querySelector("#meta-editor-status").textContent, "已应用更改");
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);
    // Same key rerender keeps the DOM and the focused draft untouched.
    desc.focus();
    editor.render({ ...ctx });
    assert.equal(container.querySelector("#meta-description-input"), desc);
    assert.equal(desc.value, "第一行\n第二行");
    assert.equal(editor.focus(), true);
    assert.equal(document.activeElement, desc);

    // App rejection keeps the draft and shows the error in #meta-editor-error.
    desc.value = "会被拒绝";
    desc.dispatch("input");
    failNext = true;
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.equal(container.querySelector("#meta-description-input"), desc);
    assert.equal(desc.value, "会被拒绝");
    const err = container.querySelector("#meta-editor-error");
    assert.equal(err.hidden, false);
    assert.match(err.textContent, /服务端拒绝/);
    // Retry succeeds and clears the error.
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.equal(applied.at(-1).description, "会被拒绝");
    assert.equal(container.querySelector("#meta-editor-error").hidden, true);

    // New node snapshot (external change / undo) rebuilds from the new body.
    doc.variables.x.description = "外部更新";
    editor.render({ ...ctx });
    assert.equal(container.querySelector("#meta-description-input").value, "外部更新");
    // Clearing the description sends {description: undefined} (delete key, not null).
    const desc2 = container.querySelector("#meta-description-input");
    desc2.value = "";
    desc2.dispatch("input");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { description: undefined });
    assert.ok(Object.hasOwn(applied.at(-1), "description"));

    // Overlong description is visible and blocks applying.
    desc2.value = "x".repeat(4097);
    desc2.dispatch("input");
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);
    assert.match(container.querySelector("#meta-section-description [role=alert]").textContent, /4096/);
    assert.match(container.querySelector("#meta-editor-status").textContent, /需要修正/);
  } finally {
    delete globalThis.document;
  }
});

test("meta editor module params and axis: default hints, refs and restore (DOM shim)", async () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const applied = [];
    const editor = createMetaEditor({ onApply: async (patch) => { applied.push(patch); } });
    const container = document.createElement("div");
    root.append(container);
    const ops = sampleOps();
    // --- leaf shape module at root: literal params only, defaults not materialised
    const rootDoc = { version: 2, variables: { x: { dtype: "float32", shape: ["B", "N"] }, y: { dtype: "float32", shape: ["N", "B"] } }, modules: { m: { op: "Project", inputs: ["x"], outputs: ["y"] } } };
    const moduleCtx = { container, doc: rootDoc, path: [], kind: "module", name: "m", node: rootDoc.modules.m, ops, locked: false, instanceOnly: false };
    editor.render(moduleCtx);
    assert.ok(container.querySelector("#meta-params-section"));
    assert.ok(container.querySelector(".meta-op-desc-text"));
    assert.match(container.querySelector(".meta-op-desc-text").textContent, /投影算子说明/);
    let rows = container.querySelectorAll("[data-meta-param-row]");
    assert.equal(rows.length, 2);
    const widthRow = container.querySelector('[data-param-name="width"]');
    const widthInput = widthRow.querySelector(".meta-param-input");
    assert.equal(widthInput.value, "", "default 64 must not be written into the input");
    assert.match(widthRow.querySelector(".meta-param-hint").textContent, /默认 64/);
    assert.match(widthRow.querySelector(".meta-param-hint").textContent, /宽/);
    // Root has no parent paramDefs: no reference mode selector.
    assert.equal(widthRow.querySelector(".meta-mode-select"), null);
    widthInput.value = "128";
    widthInput.dispatch("input");
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { params: { width: 128 } });
    assert.equal(Object.hasOwn(applied.at(-1).params, "hidden"), false);
    // Reset restores the empty (default) state and produces no further patch.
    const widthRow2 = container.querySelector('[data-param-name="width"]');
    widthRow2.querySelector(".meta-reset").dispatch("click");
    // After applying an explicit value, resetting means "delete it": a deletion patch.
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { params: undefined });
    assert.ok(Object.hasOwn(applied.at(-1), "params"));
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);
    // Invalid literal: visible inline error blocks applying.
    const widthInput3 = container.querySelector('[data-param-name="width"] .meta-param-input');
    widthInput3.value = "1.5";
    widthInput3.dispatch("input");
    assert.match(container.querySelector('[data-param-name="width"] [data-param-error]').textContent, /整数/);
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);

    // --- concat inside a subgraph scope: axis literal -> reference -> restore
    const doc = {
      version: 2,
      variables: { a: { dtype: "float32", shape: ["B", "N"] }, b: { dtype: "float32", shape: ["B", "N"] }, c: { dtype: "float32", shape: ["B", "M"] } },
      modules: {
        S: {
          variables: {},
          modules: { join: { op: "concat", inputs: ["a", "b"], outputs: ["c"], axis: 1 } },
          paramDefs: { axisParam: { type: "int", default: 0 } },
        },
      },
    };
    const innerCtx = { container, doc, path: ["S"], kind: "module", name: "join", node: doc.modules.S.modules.join, ops, locked: false, instanceOnly: false };
    editor.render(innerCtx);
    assert.ok(container.querySelector("#meta-axis-section"));
    const axisInput = container.querySelector(".meta-axis-input");
    assert.equal(axisInput.value, "1");
    axisInput.value = "2";
    axisInput.dispatch("input");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { axis: 2 });
    // After a successful apply the base is updated; now render a node with a ref axis.
    const refNode = { ...doc.modules.S.modules.join, axis: { $param: "axisParam" } };
    editor.render({ ...innerCtx, node: refNode });
    assert.ok(container.querySelector(".meta-axis-restore"));
    const mode = container.querySelector(".meta-axis-mode");
    assert.equal(mode.value, "ref");
    assert.equal(container.querySelector(".meta-axis-input").value, "axisParam");
    container.querySelector(".meta-axis-restore").dispatch("click");
    // Restore literal uses axisParam's default 0; apply writes a number, not the ref.
    const restored = container.querySelector(".meta-axis-input");
    assert.equal(restored.value, "0");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { axis: 0 });
    // Switch a literal back to a reference via the mode selector.
    editor.render({ ...innerCtx, node: { ...doc.modules.S.modules.join, axis: 2 } });
    const mode2 = container.querySelector(".meta-axis-mode");
    mode2.value = "ref";
    mode2.dispatch("change");
    assert.equal(container.querySelector(".meta-axis-input").value, "axisParam");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { axis: { $param: "axisParam" } });
  } finally {
    delete globalThis.document;
  }
});

test("meta editor subgraph: defs table edits, instance refs, instanceOnly and locked (DOM shim)", async () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const applied = [];
    const editor = createMetaEditor({ onApply: async (patch) => { applied.push(patch); } });
    const container = document.createElement("div");
    root.append(container);
    const ops = sampleOps();
    const doc = {
      version: 2, variables: {},
      modules: {
        P: {
          variables: {}, modules: {},
          paramDefs: { hidden: { type: "int", default: 32 } },
          modules: {},
        },
      },
    };
    doc.modules.P.modules.block = {
      variables: {}, modules: {},
      description: "子图说明",
      paramDefs: { width: { type: "int", default: 64, description: "宽" } },
      params: { width: 128 },
    };
    const block = doc.modules.P.modules.block;
    const ctx = { container, doc, path: ["P"], kind: "subgraph", name: "block", node: block, ops, locked: false, instanceOnly: false };
    editor.render(ctx);
    assert.ok(container.querySelector("#meta-paramdefs-section"));
    assert.ok(container.querySelector("#meta-instance-params-section"));
    assert.equal(container.querySelector("#meta-description-input").value, "子图说明");
    assert.equal(container.querySelectorAll("[data-def-row]").length, 1);
    assert.equal(container.querySelectorAll("[data-meta-param-row]").length, 1);
    let widthRow = container.querySelector('[data-meta-param-row]');
    assert.equal(widthRow.querySelector(".meta-param-input").value, "128");
    // Hidden (defaulted, not explicit) param is shown with an empty input + default hint.
    // The node's parent scope declares "hidden", so the instance can reference it.
    // Edit description only: patch must not touch paramDefs or params.
    const desc = container.querySelector("#meta-description-input");
    desc.value = "新的说明";
    desc.dispatch("input");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { description: "新的说明" });

    // Re-render with the updated body (as app would) and edit the paramDefs table.
    block.description = "新的说明";
    editor.render({ ...ctx, node: block });
    const addBtn = container.querySelector(".meta-add-btn");
    assert.ok(addBtn);
    addBtn.dispatch("click");
    assert.equal(container.querySelectorAll("[data-def-row]").length, 2);
    const nameInput = container.querySelector('[data-def-row="2"] [data-def-field="name"]');
    nameInput.value = "scale";
    nameInput.dispatch("input");
    nameInput.dispatch("change");
    const typeSelect = container.querySelector('[data-def-row="2"] [data-def-field="type"]');
    typeSelect.value = "float";
    typeSelect.dispatch("change");
    const defInput = container.querySelector('[data-def-row="2"] [data-def-field="default"]');
    defInput.value = "1.5";
    defInput.dispatch("input");
    defInput.dispatch("change");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), {
      paramDefs: {
        width: { type: "int", default: 64, description: "宽" },
        scale: { type: "float", default: 1.5 },
      },
    });
    assert.equal(Object.hasOwn(applied.at(-1), "params"), false);

    // Changing an instance param to a reference to the parent's declared "hidden".
    block.paramDefs = { width: { type: "int", default: 64, description: "宽" }, hidden: { type: "int", default: 32 } };
    block.params = { width: 128 };
    editor.render({ ...ctx, node: block });
    const hiddenRow = container.querySelector('[data-param-name="hidden"]');
    assert.ok(hiddenRow, "new def row appears in instance params");
    assert.equal(hiddenRow.querySelector(".meta-param-input").value, "");
    const modeSelect = hiddenRow.querySelector(".meta-mode-select");
    assert.ok(modeSelect, "direct parent paramDefs make references selectable");
    modeSelect.value = "ref";
    modeSelect.dispatch("change");
    const refRow = container.querySelector('[data-param-name="hidden"]');
    // The selector picks the same-named declared parent parameter first.
    assert.equal(refRow.querySelector(".meta-param-input").value, "hidden");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { params: { width: 128, hidden: { $param: "hidden" } } });

    // Duplicate / blank definition rows show errors and block apply.
    editor.render({ ...ctx, node: block });
    container.querySelector(".meta-add-btn").dispatch("click");
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);
    assert.match(container.querySelector('[data-def-error-row="3"] .meta-row-error').textContent, /参数名不能为空/);
    assert.match(container.querySelector("#meta-editor-status").textContent, /需要修正/);

    // instanceOnly: only description + params; hidden definition section, only desc/params in patch.
    const instanceNode = { variables: {}, modules: {}, paramDefs: { width: { type: "int", default: 64 } }, params: { width: 128 }, description: "实例说明" };
    const instCtx = { ...ctx, node: instanceNode, instanceOnly: true };
    editor.render(instCtx);
    assert.equal(container.querySelector("#meta-paramdefs-section"), null);
    assert.ok(container.querySelector("#meta-instance-params-section"));
    const instDesc = container.querySelector("#meta-description-input");
    instDesc.value = "定制实例说明";
    instDesc.dispatch("input");
    const instWidth = container.querySelector('[data-meta-param-row] .meta-param-input');
    instWidth.value = "256";
    instWidth.dispatch("input");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { description: "定制实例说明", params: { width: 256 } });

    // locked: no apply button, controls disabled, read-only hint.
    editor.render({ ...ctx, node: block, locked: true });
    assert.equal(container.querySelector("#meta-editor-apply"), null);
    assert.equal(container.querySelector("#meta-description-input").disabled, true);
    assert.ok(container.querySelector(".meta-locked-hint"));
    assert.equal(container.querySelector('[data-meta-param-row] .meta-param-input').disabled, true);
    // kind "none" clears the slot.
    editor.render({ ...ctx, kind: "none", node: null });
    assert.equal(container.children.length, 0);
  } finally {
    delete globalThis.document;
  }
});

test("meta editor registration: description, defs table, preview params and reset (DOM shim)", () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const editor = createMetaEditor({ onApply: async () => {} });
    const slot = document.createElement("div");
    root.append(slot);
    editor.registration(slot);
    assert.ok(slot.querySelector("#op-registration-description"));
    assert.equal(editor.registration(slot), editor.registration(slot), "registration() is idempotent");
    const desc = slot.querySelector("#op-registration-description");
    desc.value = "投影到指定宽度";
    desc.dispatch("input");
    slot.querySelector(".meta-add-btn").dispatch("click");
    let nameInput = slot.querySelector('[data-def-row="1"] [data-def-field="name"]');
    nameInput.value = "width";
    nameInput.dispatch("input");
    nameInput.dispatch("change");
    let defInput = slot.querySelector('[data-def-row="1"] [data-def-field="default"]');
    defInput.value = "64";
    defInput.dispatch("input");
    defInput.dispatch("change");
    slot.querySelector(".meta-add-btn").dispatch("click");
    nameInput = slot.querySelector('[data-def-row="2"] [data-def-field="name"]');
    nameInput.value = "hidden";
    nameInput.dispatch("input");
    nameInput.dispatch("change");
    // Preview params now list both defs; hidden is required (no default) and empty.
    assert.equal(slot.querySelectorAll("[data-reg-param-row]").length, 2);
    let read = editor.readRegistration();
    assert.equal(read.valid, false);
    assert.match(read.errors.join(" "), /hidden/);
    assert.deepEqual(read.params, {});
    assert.deepEqual(read.paramDefs, { width: { type: "int", default: 64 }, hidden: { type: "int" } });
    assert.equal(read.description, "投影到指定宽度");
    assert.equal(slot.querySelector("#op-registration-errors").hidden, false);
    // Fill the required preview value.
    const hiddenInput = slot.querySelector('[data-reg-param-row="2"] .meta-param-input');
    hiddenInput.value = "5";
    hiddenInput.dispatch("input");
    read = editor.readRegistration();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { hidden: 5 }, "width default 64 is not written into preview params");
    assert.equal(slot.querySelector("#op-registration-errors").hidden, true);
    // Description over the limit blocks and is visible.
    desc.value = "x".repeat(4097);
    desc.dispatch("input");
    read = editor.readRegistration();
    assert.equal(read.valid, false);
    assert.match(read.errors.join(" "), /4096/);
    desc.value = "投影到指定宽度";
    desc.dispatch("input");
    assert.equal(editor.focus(), true);
    assert.equal(document.activeElement, desc);
    // resetRegistration clears everything and read returns the empty contract.
    editor.resetRegistration();
    assert.equal(slot.querySelector("#op-registration-description").value, "");
    assert.deepEqual(editor.readRegistration(), { paramDefs: {}, description: "", params: {}, valid: true, errors: [] });
    assert.equal(slot.querySelector("#op-registration-errors").hidden, true);
  } finally {
    delete globalThis.document;
  }
});

// --- empty-string fidelity & required/default sync (review follow-up) ------

test("explicit empty strings: parse and controls distinguish explicit \"\" from unset", () => {
  const stringDef = { type: "string", default: "fallback" };
  assert.deepEqual(parseValueText(stringDef, "", "s", true), { ok: true, value: "" });
  assert.deepEqual(parseValueText(stringDef, "", "s"), { ok: true, unset: true });
  assert.equal(parseValueText({ type: "string" }, "", "s", true).ok, true);
  assert.equal(parseValueText({ type: "string" }, "line1\nline2", "s").value, "line1\nline2");
  // enum values keep exact surrounding whitespace and the empty string choice.
  const enumDef = { type: "enum", choices: ["", " left ", "right"], default: "" };
  assert.deepEqual(parseValueText(enumDef, " left ", "mode"), { ok: true, value: " left " });
  assert.deepEqual(parseValueText(enumDef, "", "mode", true), { ok: true, value: "" });
  assert.deepEqual(parseValueText(enumDef, "", "mode"), { ok: true, unset: true });
  assert.equal(parseValueText(enumDef, "left", "mode").ok, false);
  // explicit empties are invalid for types that have no empty representation.
  assert.equal(parseValueText({ type: "bool" }, "", "b", true).ok, false);
  assert.equal(parseValueText({ type: "int" }, "", "n", true).ok, false);
  assert.equal(parseValueText({ type: "enum", choices: ["a"] }, "", "e", true).ok, false);
  // controlFromParamValue marks stored "" as explicit; undefined stays unset.
  assert.equal(controlFromParamValue(stringDef, "").explicitEmpty, true);
  assert.equal(controlFromParamValue(stringDef, "x").explicitEmpty, false);
  assert.equal(controlFromParamValue(stringDef, undefined).explicitEmpty, false);
  assert.equal(controlFromParamValue(enumDef, "").explicitEmpty, true);
  assert.equal(controlFromParamValue(enumDef, " left ").text, " left ");

  // enum selects keep unset and the empty-string choice as distinct options.
  const unsetView = enumValueOptions(enumDef, { mode: "literal", text: "", explicitEmpty: false });
  const emptyView = enumValueOptions(enumDef, { mode: "literal", text: "", explicitEmpty: true });
  const spaceView = enumValueOptions(enumDef, { mode: "literal", text: " left ", explicitEmpty: false });
  assert.notEqual(unsetView.selected, emptyView.selected);
  assert.equal(decodeEnumSelection(enumDef, unsetView.selected).kind, "unset");
  assert.deepEqual(decodeEnumSelection(enumDef, emptyView.selected), { kind: "choice", value: "" });
  assert.deepEqual(decodeEnumSelection(enumDef, spaceView.selected), { kind: "choice", value: " left " });
  assert.ok(emptyView.options.some((option) => option.label === "（空字符串）"));
  assert.ok(spaceView.options.some((option) => option.label.includes('" left "')));
  // default selects also encode the empty-string choice distinctly from no-default.
  const noDefaultView = enumDefaultOptions(enumDef, { hasDefault: false, defaultText: "" });
  const emptyDefaultView = enumDefaultOptions(enumDef, { hasDefault: true, defaultText: "" });
  assert.equal(decodeEnumSelection(enumDef, noDefaultView.selected).kind, "none");
  assert.deepEqual(decodeEnumSelection(enumDef, emptyDefaultView.selected), { kind: "choice", value: "" });

  // evaluateParamControls: explicit empty is kept, non-explicit blank falls back/omits.
  const defs = {
    s: { type: "string", default: "fallback" },
    mode: { type: "enum", choices: ["", " left ", "right"], default: "" },
    note: { type: "string", default: "" },
  };
  let result = evaluateParamControls(defs, [
    { name: "s", mode: "literal", text: "", explicitEmpty: true },
    { name: "mode", mode: "literal", text: " left ", explicitEmpty: false },
  ]);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.params, { s: "", mode: " left " });
  assert.equal(Object.hasOwn(result.params, "note"), false, "default empty string must not be materialised");
  result = evaluateParamControls(defs, [{ name: "s", mode: "literal", text: "", explicitEmpty: false }]);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.params, {}, "unset blank uses default implicitly");
  result = evaluateParamControls({ s: { type: "string" } }, [{ name: "s", mode: "literal", text: "", explicitEmpty: false }]);
  assert.equal(result.ok, false);
  assert.match(result.errorsByName.s, /缺少必填参数值/);
  result = evaluateParamControls({ s: { type: "string" } }, [{ name: "s", mode: "literal", text: "", explicitEmpty: true }]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.params, { s: "" });
});

test("meta state keeps explicit empty/multiline/whitespace params through other edits and only reset clears them", () => {
  const entry = {
    op: "Project",
    paramDefs: {
      s: { type: "string", default: "fallback" },
      mode: { type: "enum", choices: ["", " left ", "right"], default: "" },
      other: { type: "int", default: 1 },
      note: { type: "string", default: "" },
    },
  };
  const node = { op: "Project", inputs: ["x"], outputs: ["y"], params: { s: "", mode: " left ", other: 1 } };
  let state = createMetaState({ node, kind: "module", entry, pathLength: 0 });
  let result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, {}, "explicit values match the baseline; defaults note is not materialised");

  // Editing the description alone must not rewrite or drop any params.
  state.description = "只改说明";
  result = evaluateMetaState(state);
  assert.deepEqual(result.patch, { description: "只改说明" });
  assert.equal(Object.hasOwn(result.patch, "params"), false);
  state.description = "";

  // Editing another parameter keeps s:"" and the whitespace enum value intact.
  // Row order in entry.paramDefs is s=1, mode=2, other=3, note=4.
  const otherRow = state.rows.find((row) => row.name === "other");
  state.controls.set(otherRow.id, { mode: "literal", text: "2", ref: "", explicitEmpty: false });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { params: { s: "", mode: " left ", other: 2 } });
  assert.equal(Object.hasOwn(result.patch.params, "note"), false, "default empty string remains implicit");

  // Multiline string value is carried verbatim alongside the empties.
  const multiNode = { ...node, params: { s: "第一行\n第二行", mode: "", other: 1 } };
  state = createMetaState({ node: multiNode, kind: "module", entry, pathLength: 0 });
  const otherRow2 = state.rows.find((row) => row.name === "other");
  state.controls.set(otherRow2.id, { mode: "literal", text: "3", ref: "", explicitEmpty: false });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { params: { s: "第一行\n第二行", mode: "", other: 3 } });

  // Clearing the explicit-empty flag truly unsets: the field falls back to its default / is omitted.
  const sRow = state.rows.find((row) => row.name === "s");
  state.controls.set(sRow.id, { mode: "literal", text: "", ref: "", explicitEmpty: false });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch.params, { mode: "", other: 3 });
  assert.equal(Object.hasOwn(result.patch.params, "s"), false);
  // Default empty-string-only param (note) never gets written unless made explicit.
  const noteRow = state.rows.find((row) => row.name === "note");
  state.controls.set(noteRow.id, { mode: "literal", text: "", ref: "", explicitEmpty: true });
  result = evaluateMetaState(state);
  assert.deepEqual(result.patch.params, { mode: "", other: 3, note: "" });
  // An explicit empty on a required enum without an empty choice is a visible error.
  const strictEntry = { op: "Project", paramDefs: { mode: { type: "enum", choices: ["a", "b"] } } };
  const strictState = createMetaState({ node: { op: "Project", params: {} }, kind: "module", entry: strictEntry, pathLength: 0 });
  strictState.controls.set(1, { mode: "literal", text: "", ref: "", explicitEmpty: true });
  result = evaluateMetaState(strictState);
  assert.equal(result.ok, false);
  assert.match(result.errors.map((item) => item.message).join(" "), /choices/);
});

test("rowsToDefs clears/syncs stale explicit required when default presence changes, preserving untouched flags", () => {
  const baseRow = {
    id: 1, name: "width", type: "int", description: "", descriptionPresent: false,
    minText: "", maxText: "", choicesText: "", required: null,
  };
  // Untouched explicit required stays in the output.
  assert.deepEqual(rowsToDefs([{ ...baseRow, hasDefault: false, defaultText: "", required: true }]).defs.width, { type: "int", required: true });
  assert.deepEqual(rowsToDefs([{ ...baseRow, hasDefault: true, defaultText: "0", required: false }]).defs.width, { type: "int", required: false, default: 0 });
  // UI adds a default to a required:true row: stale required is cleared, no conflict error.
  let result = rowsToDefs([{ ...baseRow, hasDefault: true, defaultText: "64", required: true }]);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.defs.width, { type: "int", default: 64 });
  assert.equal(Object.hasOwn(result.defs.width, "required"), false);
  // UI clears the default of a required:false row: stale required is cleared, no conflict error.
  result = rowsToDefs([{ ...baseRow, hasDefault: false, defaultText: "", required: false }]);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.defs.width, { type: "int" });
  // Editing a default while keeping the compatible explicit flag preserves it.
  result = rowsToDefs([{ ...baseRow, hasDefault: true, defaultText: "12", required: false }]);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.defs.width, { type: "int", required: false, default: 12 });
  // An explicit required flag still cannot be malformed in a raw definition.
  assert.equal(validateDefs({ width: { type: "int", required: true, default: 1 } }).ok, false);
  assert.equal(validateDefs({ width: { type: "int", required: false } }).ok, false);
});

test("meta editor DOM: explicit empty, enum empty/whitespace and multiline string survive editing other params", async () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const applied = [];
    const editor = createMetaEditor({ onApply: async (patch) => { applied.push(patch); } });
    const container = document.createElement("div");
    root.append(container);
    const entry = {
      op: "Project",
      paramDefs: {
        s: { type: "string", default: "fallback" },
        mode: { type: "enum", choices: ["", " left ", "right"], default: "" },
        other: { type: "int", default: 1 },
      },
      fields: [],
    };
    const ops = [entry];
    const doc = { version: 2, variables: {}, modules: { m: { op: "Project", inputs: [], outputs: [], params: { s: "", mode: " left ", other: 1 } } } };
    const ctx = { container, doc, path: [], kind: "module", name: "m", node: doc.modules.m, ops, locked: false, instanceOnly: false };
    editor.render(ctx);
    const sRow = container.querySelector('[data-param-name="s"]');
    const sInput = sRow.querySelector(".meta-param-input");
    assert.equal(sInput.tagName, "TEXTAREA", "string values use a textarea to preserve multiline text");
    assert.equal(sInput.value, "");
    assert.equal(sRow.querySelector(".meta-explicit-empty").checked, true);
    const modeRow = container.querySelector('[data-param-name="mode"]');
    const modeSelect = modeRow.querySelector(".meta-param-input");
    assert.equal(decodeEnumSelection(entry.paramDefs.mode, modeSelect.value).value, " left ");
    const otherInput = container.querySelector('[data-param-name="other"] .meta-param-input');
    assert.equal(otherInput.value, "1");
    otherInput.value = "2";
    otherInput.dispatch("input");
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { params: { s: "", mode: " left ", other: 2 } });
    assert.deepEqual(applied.at(-1).params, { s: "", mode: " left ", other: 2 });

    // Re-render with the applied node (as app does), then uncheck the explicit-empty box:
    // s is omitted => its default applies; enum whitespace stays explicit.
    doc.modules.m.params = { s: "", mode: " left ", other: 2 };
    editor.render({ ...ctx, node: doc.modules.m });
    const sCheck = container.querySelector('[data-param-name="s"] .meta-explicit-empty');
    assert.equal(sCheck.checked, true);
    sCheck.checked = false;
    sCheck.dispatch("change");
    const sAfter = container.querySelector('[data-param-name="s"]');
    assert.equal(sAfter.querySelector(".meta-explicit-empty").checked, false);
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { params: { mode: " left ", other: 2 } });
    assert.equal(Object.hasOwn(applied.at(-1).params, "s"), false);

    // Choosing the empty-string enum item writes "" explicitly; multiline string text is kept.
    doc.modules.m.params = { mode: " left ", other: 2, s: "第一行\n第二行" };
    editor.render({ ...ctx, node: doc.modules.m });
    const sMulti = container.querySelector('[data-param-name="s"] .meta-param-input');
    assert.equal(sMulti.tagName, "TEXTAREA");
    assert.equal(sMulti.value, "第一行\n第二行");
    assert.equal(container.querySelector('[data-param-name="s"] .meta-explicit-empty').checked, false);
    const modeSelect2 = container.querySelector('[data-param-name="mode"] .meta-param-input');
    const emptyOption = modeSelect2.children.find((option) => option.textContent === "（空字符串）");
    assert.ok(emptyOption, "empty-string choice is an independent option");
    modeSelect2.value = emptyOption.value;
    modeSelect2.dispatch("change");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { params: { s: "第一行\n第二行", mode: "", other: 2 } });
  } finally {
    delete globalThis.document;
  }
});

test("insert form (createParamValuesForm): explicit empty string, enum empty and whitespace choices, multiline", () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const container = document.createElement("div");
    root.append(container);
    const defs = {
      s: { type: "string", default: "fallback" },
      mode: { type: "enum", choices: ["", " left ", "right"], default: "" },
      n: { type: "int", default: 1 },
    };
    const form = createParamValuesForm({ container, defs, values: { s: "", mode: " left " }, outerDefs: null, description: "" });
    form.render();
    let read = form.read();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { s: "", mode: " left " });
    assert.equal(Object.hasOwn(read.params, "n"), false);
    const sRow = container.querySelector('[data-param-name="s"]');
    assert.equal(sRow.querySelector(".meta-param-input").tagName, "TEXTAREA");
    assert.equal(sRow.querySelector(".meta-explicit-empty").checked, true);
    const modeSelect = container.querySelector('[data-param-name="mode"] .meta-param-input');
    assert.equal(decodeEnumSelection(defs.mode, modeSelect.value).value, " left ");
    // Pick the empty-string enum option, then unset the string via its checkbox.
    const emptyOption = modeSelect.children.find((option) => option.textContent === "（空字符串）");
    assert.ok(emptyOption);
    modeSelect.value = emptyOption.value;
    modeSelect.dispatch("change");
    const check = container.querySelector('[data-param-name="s"] .meta-explicit-empty');
    check.checked = false;
    check.dispatch("change");
    read = form.read();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { mode: "" });
    assert.equal(Object.hasOwn(read.params, "s"), false);
    // Reset removes the remaining explicit value; defaults are never written.
    container.querySelector('[data-param-name="mode"] .meta-reset').dispatch("click");
    read = form.read();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, {});
    // Multiline text is preserved verbatim.
    const multi = createParamValuesForm({ container: document.createElement("div"), defs: { s: { type: "string" } }, values: { s: "a\nb\nc" }, outerDefs: null });
    multi.render();
    assert.equal(multi.read().valid, true);
    assert.equal(multi.read().params.s, "a\nb\nc");
    const textarea = multi.read ? multi.validate : null;
    form.destroy();
    multi.destroy();
  } finally {
    delete globalThis.document;
  }
});

test("registration preview DOM: explicit empty string and empty enum choice are valid preview params", () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const editor = createMetaEditor({ onApply: async () => {} });
    const slot = document.createElement("div");
    root.append(slot);
    editor.registration(slot);
    // Row 1: required string without default.
    slot.querySelector(".meta-add-btn").dispatch("click");
    let nameInput = slot.querySelector('[data-def-row="1"] [data-def-field="name"]');
    nameInput.value = "note";
    nameInput.dispatch("input");
    nameInput.dispatch("change");
    let typeSelect = slot.querySelector('[data-def-row="1"] [data-def-field="type"]');
    typeSelect.value = "string";
    typeSelect.dispatch("change");
    // Row 2: enum with choices JSON including "" and surrounding whitespace.
    slot.querySelector(".meta-add-btn").dispatch("click");
    nameInput = slot.querySelector('[data-def-row="2"] [data-def-field="name"]');
    nameInput.value = "mode";
    nameInput.dispatch("input");
    nameInput.dispatch("change");
    typeSelect = slot.querySelector('[data-def-row="2"] [data-def-field="type"]');
    typeSelect.value = "enum";
    typeSelect.dispatch("change");
    const choicesInput = slot.querySelector('[data-def-extra="2"] [data-def-field="choices"]');
    choicesInput.value = '[""," left ","right"]';
    choicesInput.dispatch("input");
    choicesInput.dispatch("change");
    assert.deepEqual(editor.readRegistration().valid, false); // both required and still unfilled preview values
    // Mark the string preview value as an explicit empty string.
    const noteRow = slot.querySelector('[data-reg-param-row="1"]');
    assert.ok(noteRow, "preview row for note exists");
    let check = noteRow.querySelector(".meta-explicit-empty");
    assert.equal(check.checked, false);
    check.checked = true;
    check.dispatch("change");
    // Select the empty-string enum choice for mode.
    const modeRow = slot.querySelector('[data-reg-param-row="2"]');
    const modeSelect = modeRow.querySelector(".meta-param-input");
    const emptyOption = modeSelect.children.find((option) => option.textContent === "（空字符串）");
    assert.ok(emptyOption, "empty-string enum choice exists in preview select");
    modeSelect.value = emptyOption.value;
    modeSelect.dispatch("change");
    let read = editor.readRegistration();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.paramDefs, {
      note: { type: "string" },
      mode: { type: "enum", choices: ["", " left ", "right"] },
    });
    assert.deepEqual(read.params, { note: "", mode: "" });
    // Whitespace choice also survives exact selection.
    const modeSelect2 = slot.querySelector('[data-reg-param-row="2"] .meta-param-input');
    const spaceOption = modeSelect2.children.find((option) => option.textContent.includes('" left "'));
    assert.ok(spaceOption);
    modeSelect2.value = spaceOption.value;
    modeSelect2.dispatch("change");
    read = editor.readRegistration();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { note: "", mode: " left " });
    // Reset clears the explicit empty note too (required -> invalid again).
    slot.querySelector('[data-reg-param-row="1"] .meta-reset').dispatch("click");
    read = editor.readRegistration();
    assert.equal(read.valid, false);
    assert.deepEqual(read.params, { mode: " left " });
  } finally {
    delete globalThis.document;
  }
});

test("meta editor DOM: adding a default to required:true and clearing a default from required:false stay valid", async () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const applied = [];
    const editor = createMetaEditor({ onApply: async (patch) => { applied.push(patch); } });
    const container = document.createElement("div");
    root.append(container);
    const ops = sampleOps();
    const mkDoc = (paramDefs, params) => ({
      version: 2, variables: {},
      modules: {
        P: {
          variables: {}, modules: {},
          modules2: undefined,
          modules: {
            block: {
              variables: {}, modules: {},
              paramDefs,
              ...(params ? { params } : {}),
            },
          },
        },
      },
    });
    // A: required:true without default, add default 64 => required must be dropped, not left conflicting.
    let doc = mkDoc({ width: { type: "int", required: true } });
    const block = doc.modules.P.modules.block;
    const ctx = { container, doc, path: ["P"], kind: "subgraph", name: "block", node: block, ops, locked: false, instanceOnly: false };
    editor.render(ctx);
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);
    let defInput = container.querySelector('[data-def-row="1"] [data-def-field="default"]');
    defInput.value = "64";
    defInput.dispatch("input");
    defInput.dispatch("change");
    assert.equal(container.querySelector('[data-def-error-row="1"] .meta-row-error').textContent, "");
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { paramDefs: { width: { type: "int", default: 64 } } });

    // B: required:false with default 0 and an explicit instance value; clearing the default must drop stale required:false.
    doc = mkDoc({ width: { type: "int", required: false, default: 0 } }, { width: 0 });
    editor.render({ ...ctx, node: doc.modules.P.modules.block });
    defInput = container.querySelector('[data-def-row="1"] [data-def-field="default"]');
    assert.equal(defInput.value, "0");
    defInput.value = "";
    defInput.dispatch("input");
    defInput.dispatch("change");
    assert.equal(container.querySelector('[data-def-error-row="1"] .meta-row-error').textContent, "");
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { paramDefs: { width: { type: "int" } } });

    // C: untouched explicit flags are preserved (required:true without default, required:false with default).
    doc = mkDoc({ a: { type: "int", required: true }, b: { type: "int", required: false, default: 3 } }, { a: 1 });
    editor.render({ ...ctx, node: doc.modules.P.modules.block });
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true, "no changes yet");
    const nameInput = container.querySelector('[data-def-row="1"] [data-def-field="description"]');
    nameInput.value = "说明";
    nameInput.dispatch("input");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), {
      paramDefs: {
        a: { type: "int", description: "说明", required: true },
        b: { type: "int", required: false, default: 3 },
      },
    });
  } finally {
    delete globalThis.document;
  }
});
