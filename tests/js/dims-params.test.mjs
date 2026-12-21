import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_DIMS_ITEMS,
  MAX_DIM_EXPR_CHARS,
  MAX_DIM_EXPR_NODES,
  PARAM_TYPES,
  TYPE_LABELS,
  constraintText,
  controlFromParamValue,
  createParamValuesForm,
  evaluateParamControls,
  formatValueText,
  parseValueText,
  rowsFromDefs,
  rowsToDefs,
  validateDefs,
  validateParamValue,
  validateParams,
} from "../../src/vari_ai/app/static/param-schema.mjs";
import {
  createMetaEditor,
  createMetaState,
  evaluateMetaState,
} from "../../src/vari_ai/app/static/meta-editor.mjs";

const clone = (value) => JSON.parse(JSON.stringify(value));
const dimDef = { type: "dim" };
const dimsDef = { type: "dims" };

test("dims is a first-class type; int and ints keep their old constraints", () => {
  assert.ok(PARAM_TYPES.includes("dims"));
  assert.ok(PARAM_TYPES.includes("dim"));
  assert.ok(PARAM_TYPES.includes("ints"));
  assert.match(TYPE_LABELS.dims, /维度数组/);
  assert.match(TYPE_LABELS.dim, /维度/);
  assert.equal(MAX_DIMS_ITEMS, 64);
  assert.equal(MAX_DIM_EXPR_CHARS, 500);
  assert.equal(MAX_DIM_EXPR_NODES, 200);
  assert.equal(validateParamValue({ type: "int" }, 3).ok, true);
  assert.equal(validateParamValue({ type: "int" }, "3").ok, false);
  assert.equal(validateParamValue({ type: "ints" }, [1, 2]).ok, true);
  assert.equal(validateParamValue({ type: "ints" }, ["B"]).ok, false);
  assert.equal(validateParamValue({ type: "ints" }, [1, -1]).ok, true);
  assert.equal(parseValueText({ type: "ints" }, "1, 2").ok, true);
  assert.equal(parseValueText({ type: "ints" }, "B, H").ok, false);
  assert.equal(validateDefs({ target_shape: { type: "dims", default: ["B", "H", -1] } }).ok, true);
  assert.equal(validateDefs({ a: { type: "dims", default: [] } }).ok, true);
});

test("dim scalar: positive ints, symbols and restricted expression strings are preserved verbatim", () => {
  assert.deepEqual(parseValueText(dimDef, "64"), { ok: true, value: 64 });
  assert.equal(parseValueText(dimDef, "N").value, "N");
  assert.equal(parseValueText(dimDef, "N_1").value, "N_1");
  for (const expr of [
    "B * H", "B*H", "(B + H) * 2", "D // H", "D % H", "B - H",
    "-B", "B * -1", "B + (H - 1)", "B // (H - 1)", "B // (N - 1)",
  ]) {
    const parsed = parseValueText(dimDef, expr);
    assert.equal(parsed.ok, true, expr + ": " + (parsed.error || ""));
    assert.equal(parsed.value, expr);
  }
  // The UI trims the field edges before parsing; inner spacing is kept verbatim.
  assert.equal(parseValueText(dimDef, "  B * H  ").value, "B * H");
  assert.equal(validateParamValue(dimDef, "B * H").ok, true);
  assert.equal(validateParamValue(dimDef, 64).ok, true);
  assert.equal(validateParamValue(dimDef, "A".repeat(64)).ok, true);
  assert.equal(validateParamValue(dimDef, "A".repeat(65)).ok, false);
  // 500 characters with a tiny node count is valid; one more character is not.
  const longExpr = "B" + " ".repeat(496) + "+ 1";
  assert.equal(longExpr.length, 500);
  assert.equal(validateParamValue(dimDef, longExpr).ok, true);
  assert.equal(validateParamValue(dimDef, longExpr + " ").ok, false);
  assert.equal(validateParamValue(dimDef, " " + longExpr).ok, false);
  for (const value of [0, -1, 1.5, NaN, Infinity, true, null, [], {}, "16", "-1", " B ", "B ", " B"]) {
    assert.equal(validateParamValue(dimDef, value).ok, false, JSON.stringify(value));
  }
  assert.equal(parseValueText(dimDef, "B * 0").ok, true, "zero constant expressions are left to inference");
  assert.equal(parseValueText(dimDef, "N - N").ok, true, "affine cancellation to zero is allowed");
  assert.equal(parseValueText(dimDef, "(N - N) * 0").ok, true);
  assert.equal(parseValueText(dimDef, "B - B + H").ok, true);
});

test("dim scalar: node budget is 200 AST nodes and strict syntax rejects execution-shaped text", () => {
  // Expression root (1) + name (2) + each " + 1" adds BinOp/Add (2) + Constant (1).
  assert.equal(validateParamValue(dimDef, "B" + " + 1".repeat(65)).ok, true);
  const tooMany = parseValueText(dimDef, "B" + " + 1".repeat(66));
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /节点|复杂/);
  const bad = [
    "0", "-1", "1.5", "01", "1N", "N M", "B, H",
    "B / H", "B ** 2", "pow(B, 2)", "foo(B)", "B.real", "B[0]", "B.__class__",
    "class + 1", "__proto__ + 1", "constructor + 1", "lambda + 1", "B and H", "B == H",
    "B +", "(B", "B)", "()", "B # comment", "B +\nH", "B\t+\tH",
    "B + 1e3", "B + 0x10", "B + 01", "B + 9007199254740992", "B + 1_000",
    "B + +1", "+B", "B -= 1", "B << 1", "B & H", "B; H", "import os", "é + B", "_B + 1",
    "B // 0", "B % 0", "B // (2 - 2)", "B % (3 - 3)", "B // (-1 + 1)", "B // (2 - 3 + 1)",
    "B // (N - N)", "B % (N - N)", "B // (N * 0)", "B // (0 * N)",
    "B // (2 * N - N - N)", "N - N - 1", "(N - N - 1) * 2", "B - B - 1",
    "(".repeat(201) + "B" + ")".repeat(201),
  ];
  for (const text of bad) {
    const result = parseValueText(dimDef, text);
    assert.equal(result.ok, false, "should reject: " + JSON.stringify(text.slice(0, 80)));
    assert.ok(result.error && result.error.length > 0);
  }
  assert.match(parseValueText(dimDef, "B // 0").error, /零除|除数为 ?0|除数为零/);
  assert.match(parseValueText(dimDef, "B // (N - N)").error, /零除|除数为 ?0|除数为零/);
  assert.match(parseValueText(dimDef, "N - N - 1").error, /负数|不能为负/);
  assert.match(parseValueText(dimDef, "foo(B)").error, /调用|函数/);
  assert.match(parseValueText(dimDef, "B ** 2").error, /幂|\*\*/);
});

test("dims parses bracket, bare and quoted UI forms into JSON symbol arrays with -1 placeholders", () => {
  const cases = [
    ["[B, H, -1]", ["B", "H", -1]],
    ["B,H,-1", ["B", "H", -1]],
    ['["B","H",-1]', ["B", "H", -1]],
    ['["B", "H", -1]', ["B", "H", -1]],
    ["['B', 'H', -1]", ["B", "H", -1]],
    ["[B*H,D//H]", ["B*H", "D//H"]],
    ["[ B * H , D // H ]", ["B * H", "D // H"]],
    ['["B * H", "D // H", -1]', ["B * H", "D // H", -1]],
    ["[]", []],
    ["[ ]", []],
    ["  []  ", []],
    ["[B]", ["B"]],
    ["B", ["B"]],
    ["-1", [-1]],
    ["[64, 1]", [64, 1]],
    ["[64, -1, B]", [64, -1, "B"]],
  ];
  for (const [text, expected] of cases) {
    const parsed = parseValueText(dimsDef, text);
    assert.equal(parsed.ok, true, text + ": " + (parsed.error || ""));
    assert.deepEqual(parsed.value, expected, text);
    const checked = validateParamValue(dimsDef, expected);
    assert.equal(checked.ok, true, text + ": " + (checked.error || ""));
  }
  const target = { type: "dims", default: ["B", "H", -1] };
  const parsed = parseValueText(target, "[B,H,-1]");
  assert.equal(JSON.stringify(parsed.value), '["B","H",-1]');
  // Defaults never materialise for an empty control; explicit [] is a real value.
  assert.deepEqual(parseValueText(target, ""), { ok: true, unset: true });
  assert.deepEqual(parseValueText(target, "[]"), { ok: true, value: [] });
  // 64 items are allowed; 65 are rejected.
  const many = Array.from({ length: 64 }, (_, index) => index + 1);
  assert.deepEqual(parseValueText(dimsDef, many.join(",")).value, many);
  const tooMany = parseValueText(dimsDef, [...many, 65].join(","));
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /64/);
});

test("dims rejects bad items and reports the parameter name and 0-based element index", () => {
  const badTexts = [
    "[B, 0]", "B,H,-2", "[B, -1, 0]", "[B, -2]", "0", "1.5",
    "['B', '16']", '[B, "-1"]', "[B, 'B // 0']", '[B, " B "]',
    "[B, B * ]", "[B, foo(H)]", "[B, H ** 2]", "[B, class]", "[B, __proto__]",
    "[true]", "[false]", "[null]", "[B, true]", "[B, null]", "[B, false]",
    '["B", true]', '["B", null]', '["B", false]', "[null, B]",
    "[B H]", "[B, H,]", "[, B]", "[B,, H]", "[1, 2",
    "[B, 01]", "[B, +1]", "[B, -0]", "[B, 9007199254740992]",
    "[B, B // (N - N)]", "[B, N - N - 1]",
    "[B, " + "N".repeat(65) + "]",
    "[B, " + "1".repeat(20) + "]",
    "[B, " + " + 1".repeat(66) + "]",
    "[B] extra", "B]", "B // 0", "[[]]", "[[B]]",
  ];
  for (const text of badTexts) {
    const result = parseValueText(dimsDef, text, "target_shape");
    assert.equal(result.ok, false, "should reject: " + JSON.stringify(text.slice(0, 90)));
    assert.match(result.error, /参数 target_shape|\u7b2c \d+|\u53c2\u6570\u503c\[\d+\]/, text);
  }
  const badValues = [
    "B,H", null, true, [0], [-2], [1.5], [true], ["16"], ["-1"], ["B // 0"],
    [" B "], ["B", 0], new Array(65).fill(1), [[]], [{}], [null], [undefined],
  ];
  for (const value of badValues) {
    assert.equal(validateParamValue(dimsDef, value, "target_shape").ok, false, JSON.stringify(value));
  }
  const indexed = validateParamValue(dimsDef, ["B", 0, "H"], "target_shape");
  assert.equal(indexed.ok, false);
  assert.match(indexed.error, /target_shape/);
  assert.match(indexed.error, /参数值\[1\]/);
  assert.match(indexed.error, /第 2 项/);
  const parsed = parseValueText(dimsDef, "[B, 0, H]", "target_shape");
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /target_shape/);
  assert.match(parsed.error, /参数值\[1\]/);
  assert.match(parsed.error, /第 2 项/);
  const negative = validateParamValue(dimsDef, ["B", -2], "target_shape");
  assert.match(negative.error, /参数值\[1\]/);
  assert.match(negative.error, /-1|正整数/);
  // Definition defaults carry the index too.
  const defs = validateDefs({ target_shape: { type: "dims", default: ["B", 0] } });
  assert.equal(defs.ok, false);
  const text = defs.errors.map((item) => item.message).join(" | ");
  assert.match(text, /target_shape/);
  assert.match(text, /default/);
  assert.match(text, /参数值\[1\]/);
  const wrong = validateDefs({ target_shape: { type: "dims", default: "B,H" } });
  assert.match(wrong.errors.map((item) => item.message).join(" "), /维度数组|dims/);
  const dimDefault = validateDefs({ ratio: { type: "dim", default: "16" } });
  assert.equal(dimDefault.ok, false);
  assert.match(dimDefault.errors.map((item) => item.message).join(" "), /default/);
});

test("real JSON arrays are validated by decoded JSON types; bare true/false/null are rejected", () => {
  for (const text of ["[true]", "[false]", "[null]", "[B, true]", "[B, null]", "[B, false]", '["B", true]', '["B", null]', '["B", false]']) {
    const parsed = parseValueText(dimsDef, text, "target_shape");
    assert.equal(parsed.ok, false, text);
    assert.match(parsed.error, /布尔值|null|符号/);
    assert.match(parsed.error, /参数值\[\d+\]（第 \d+ 项）/);
  }
  // Quoted strings with those spellings remain legal symbol names.
  assert.deepEqual(parseValueText(dimsDef, '["true", "false", "null"]').value, ["true", "false", "null"]);
  assert.deepEqual(parseValueText(dimsDef, '["B", "H", -1]').value, ["B", "H", -1]);
  // Real JSON arrays never accept floats, zero, booleans or nested arrays.
  for (const text of ["[1.5]", "[0]", "[-2]", "[[1]]", "[{}]", '["B", 1.5]', '["B", 0]']) {
    assert.equal(parseValueText(dimsDef, text).ok, false, text);
  }
  assert.equal(parseValueText(dimsDef, "[1, -1, 64]").ok, true);
});

test("dim/dims defaults echo, rows round-trip and controls never materialise defaults", () => {
  assert.equal(formatValueText(dimsDef, ["B", "H", -1]), "B, H, -1");
  assert.equal(formatValueText(dimsDef, []), "[]");
  assert.equal(formatValueText(dimsDef, ["B * H", "D // H"]), "B * H, D // H");
  assert.equal(formatValueText(dimDef, "B * H"), "B * H");
  // Real string symbols named true/false/null are quoted on echo so they are
  // not mistaken for JSON literals when the field is read back.
  assert.equal(formatValueText(dimsDef, ["true", "null", "B", -1]), '"true", "null", B, -1');
  assert.deepEqual(parseValueText(dimsDef, '"true", "null", B, -1').value, ["true", "null", "B", -1]);
  assert.deepEqual(parseValueText(dimsDef, '["true", "null"]').value, ["true", "null"]);
  assert.deepEqual(parseValueText(dimsDef, '["B", "H", -1]').value, ["B", "H", -1]);
  const defs = {
    target_shape: { type: "dims", default: ["B", "H", -1] },
    ratio: { type: "dim", default: "B * H" },
    empty_shape: { type: "dims", default: [] },
    width: { type: "int", default: 64 },
    nums: { type: "ints", default: [1, 2] },
  };
  const rows = rowsFromDefs(clone(defs));
  assert.equal(rows[0].defaultText, "B, H, -1");
  assert.equal(rows[1].defaultText, "B * H");
  assert.equal(rows[2].defaultText, "[]");
  assert.equal(rows[3].defaultText, "64");
  assert.equal(rows[4].defaultText, "1, 2");
  const built = rowsToDefs(rows);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assert.deepEqual(built.defs, defs);
  // Invalid defaults surface as located row errors, not silently coerced.
  const badRows = [{
    id: 1, name: "target_shape", type: "dims", hasDefault: true, defaultText: "[B, 0]",
    description: "", descriptionPresent: false, required: null, minText: "", maxText: "", choicesText: "",
  }];
  const badBuilt = rowsToDefs(badRows);
  assert.equal(badBuilt.ok, false);
  assert.match(badBuilt.errors[0].message, /参数值\[1\]/);
  assert.match(badBuilt.errors[0].message, /第 2 项/);
  // Edit echo for defaults and existing instance values.
  assert.deepEqual(controlFromParamValue(dimDef, "B * H"), { mode: "literal", text: "B * H", ref: "", explicitEmpty: false });
  assert.deepEqual(controlFromParamValue(dimsDef, ["B", "H", -1]), { mode: "literal", text: "B, H, -1", ref: "", explicitEmpty: false });
  assert.deepEqual(controlFromParamValue(dimsDef, []), { mode: "literal", text: "[]", ref: "", explicitEmpty: false });
  const ctrl = evaluateParamControls(defs, [], { refDefs: null });
  assert.equal(ctrl.ok, true, JSON.stringify(ctrl.errors));
  assert.deepEqual(ctrl.params, {});
  const filled = evaluateParamControls(defs, [
    { name: "target_shape", mode: "literal", text: "[B, H, -1]", ref: "" },
    { name: "ratio", mode: "literal", text: "B * H", ref: "" },
    { name: "empty_shape", mode: "literal", text: "[]", ref: "" },
  ], { refDefs: null });
  assert.equal(filled.ok, true, JSON.stringify(filled.errors));
  assert.equal(
    JSON.stringify(filled.params),
    '{"target_shape":["B","H",-1],"ratio":"B * H","empty_shape":[]}',
  );
  const bad = evaluateParamControls(defs, [
    { name: "target_shape", mode: "literal", text: "[B, 0]", ref: "" },
  ], { refDefs: null });
  assert.equal(bad.ok, false);
  assert.match(bad.errorsByName.target_shape, /target_shape/);
  assert.match(bad.errorsByName.target_shape, /参数值\[1\]/);
  assert.match(constraintText(defs.target_shape), /默认 B, H, -1/);
  assert.match(constraintText(defs.ratio), /默认 B \* H/);
});

test("validateParams keeps dim/dims expressions as JSON strings and accepts references", () => {
  const defs = { target_shape: { type: "dims" }, ratio: { type: "dim" } };
  const refDefs = { parent_shape: { type: "dims", default: ["B", "H", -1] } };
  const result = validateParams(defs, {
    target_shape: { $param: "parent_shape" },
    ratio: "D // H",
  }, { refDefs });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.params, { target_shape: { $param: "parent_shape" }, ratio: "D // H" });
  assert.equal(JSON.stringify(result.params.ratio), '"D // H"');
  const literal = validateParams(defs, { target_shape: ["B * H", "D // H", -1], ratio: "B * H" });
  assert.equal(literal.ok, true, JSON.stringify(literal.errors));
  assert.equal(JSON.stringify(literal.params.target_shape), '["B * H","D // H",-1]');
  const bad = validateParams(defs, { target_shape: ["B", 0], ratio: "B ** 2" }, { refDefs });
  assert.equal(bad.ok, false);
  const text = bad.errors.map((item) => item.message).join(" ");
  assert.match(text, /target_shape/);
  assert.match(text, /ratio/);
});

// --- tiny DOM shim (same public shape as the one in param-schema.test.mjs) --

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
    querySelectorAll(selector) { return queryAll(this, selector); }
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("createParamValuesForm echoes dims, edits literals, keeps defaults implicit and supports refs", () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const container = document.createElement("div");
    root.append(container);
    const defs = {
      target_shape: { type: "dims", default: ["B", "H", -1] },
      ratio: { type: "dim" },
    };
    const outerDefs = { parent_shape: { type: "dims", default: ["B", "H", -1] } };
    const form = createParamValuesForm({ container, defs, values: {}, outerDefs });
    form.render();
    let targetRow = container.querySelector('[data-param-name="target_shape"]');
    assert.equal(targetRow.querySelector(".meta-param-input").value, "");
    assert.match(targetRow.querySelector(".meta-param-hint").textContent, /默认 B, H, -1/);
    // Defaults stay implicit; ratio is the only required missing value.
    let read = form.read();
    assert.equal(read.valid, false);
    assert.match(read.errors.join(" "), /ratio/);
    assert.deepEqual(read.params, {});
    const ratioInput = container.querySelector('[data-param-name="ratio"] .meta-param-input');
    ratioInput.value = "B * H";
    ratioInput.dispatch("input");
    read = form.read();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { ratio: "B * H" });
    // Edit echo: an existing dims array is shown as an editable list.
    targetRow.querySelector(".meta-param-input").value = "[B*H, D//H, -1]";
    targetRow.querySelector(".meta-param-input").dispatch("input");
    read = form.read();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { ratio: "B * H", target_shape: ["B*H", "D//H", -1] });
    assert.equal(JSON.stringify(read.params.target_shape), '["B*H","D//H",-1]');
    // Bad element blocks the form with a located inline error.
    targetRow.querySelector(".meta-param-input").value = "[B, 0]";
    targetRow.querySelector(".meta-param-input").dispatch("input");
    read = form.read();
    assert.equal(read.valid, false);
    assert.match(targetRow.querySelector("[data-param-error]").textContent, /参数值\[1\]/);
    assert.match(targetRow.querySelector("[data-param-error]").textContent, /第 2 项/);

    // Existing value echo + reference to a direct-parent dims parameter.
    const refContainer = document.createElement("div");
    root.append(refContainer);
    const refForm = createParamValuesForm({
      container: refContainer,
      defs: { target_shape: { type: "dims" } },
      values: { target_shape: ["B", "H", -1] },
      outerDefs,
    });
    refForm.render();
    const refRow = refContainer.querySelector('[data-param-name="target_shape"]');
    assert.equal(refRow.querySelector(".meta-param-input").value, "B, H, -1");
    let refRead = refForm.read();
    assert.equal(refRead.valid, true, JSON.stringify(refRead.errors));
    assert.deepEqual(refRead.params, { target_shape: ["B", "H", -1] });
    const mode = refRow.querySelector(".meta-mode-select");
    mode.value = "ref";
    mode.dispatch("change");
    const refPicker = refContainer.querySelector('[data-param-name="target_shape"] .meta-param-input');
    assert.equal(refPicker.value, "parent_shape");
    refRead = refForm.read();
    assert.equal(refRead.valid, true, JSON.stringify(refRead.errors));
    assert.deepEqual(refRead.params, { target_shape: { $param: "parent_shape" } });
    form.destroy();
    refForm.destroy();
  } finally {
    delete globalThis.document;
  }
});

test("operator registration preview accepts dims definitions and preview values", () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const editor = createMetaEditor({ onApply: async () => {} });
    const slot = document.createElement("div");
    root.append(slot);
    editor.registration(slot);
    // Row 1: target_shape, type dims, default [B, H, -1].
    slot.querySelector(".meta-add-btn").dispatch("click");
    let nameInput = slot.querySelector('[data-def-row="1"] [data-def-field="name"]');
    nameInput.value = "target_shape";
    nameInput.dispatch("input");
    nameInput.dispatch("change");
    let typeSelect = slot.querySelector('[data-def-row="1"] [data-def-field="type"]');
    assert.ok(typeSelect.children.some((option) => option.value === "dims" && /维度数组/.test(option.textContent)));
    typeSelect.value = "dims";
    typeSelect.dispatch("change");
    let defInput = slot.querySelector('[data-def-row="1"] [data-def-field="default"]');
    defInput.value = "[B, H, -1]";
    defInput.dispatch("input");
    defInput.dispatch("change");
    let read = editor.readRegistration();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.paramDefs, { target_shape: { type: "dims", default: ["B", "H", -1] } });
    assert.deepEqual(read.params, {}, "the default must not be materialised into preview params");
    assert.equal(slot.querySelector('[data-def-row="1"] [data-def-field="default"]').value, "[B, H, -1]");
    // Row 2: required dim scalar without default; the preview form asks for it.
    slot.querySelector(".meta-add-btn").dispatch("click");
    nameInput = slot.querySelector('[data-def-row="2"] [data-def-field="name"]');
    nameInput.value = "ratio";
    nameInput.dispatch("input");
    nameInput.dispatch("change");
    typeSelect = slot.querySelector('[data-def-row="2"] [data-def-field="type"]');
    typeSelect.value = "dim";
    typeSelect.dispatch("change");
    read = editor.readRegistration();
    assert.equal(read.valid, false);
    assert.match(read.errors.join(" "), /ratio/);
    assert.match(read.errors.join(" "), /缺少必填参数值/);
    const ratioInput = slot.querySelector('[data-reg-param-row="2"] .meta-param-input');
    ratioInput.value = "B * H";
    ratioInput.dispatch("input");
    read = editor.readRegistration();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { ratio: "B * H" });
    // Preview value for dims uses the same parser and yields JSON symbol arrays.
    const shapeInput = slot.querySelector('[data-reg-param-row="1"] .meta-param-input');
    shapeInput.value = "[B, H, -1]";
    shapeInput.dispatch("input");
    read = editor.readRegistration();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { target_shape: ["B", "H", -1], ratio: "B * H" });
    assert.equal(JSON.stringify(read.params.target_shape), '["B","H",-1]');
    // Bad dims preview value locates the parameter and index.
    shapeInput.value = "[B, 0]";
    shapeInput.dispatch("input");
    read = editor.readRegistration();
    assert.equal(read.valid, false);
    assert.match(read.errors.join(" "), /target_shape/);
    assert.match(read.errors.join(" "), /参数值\[1\]/);
    assert.match(read.errors.join(" "), /第 2 项/);
    assert.match(slot.querySelector('[data-reg-param-row="1"] [data-reg-param-error]').textContent, /参数值\[1\]/);
    // Reset the preview value: the default is used implicitly again.
    slot.querySelector('[data-reg-param-row="1"] .meta-reset').dispatch("click");
    read = editor.readRegistration();
    assert.equal(read.valid, true, JSON.stringify(read.errors));
    assert.deepEqual(read.params, { ratio: "B * H" });
    // A bad default in the definitions table blocks validation with location.
    defInput = slot.querySelector('[data-def-row="1"] [data-def-field="default"]');
    defInput.value = "[B, 0]";
    defInput.dispatch("input");
    defInput.dispatch("change");
    read = editor.readRegistration();
    assert.equal(read.valid, false);
    assert.match(read.errors.join(" "), /default/);
    assert.match(read.errors.join(" "), /参数值\[1\]/);
    editor.resetRegistration();
  } finally {
    delete globalThis.document;
  }
});

test("meta editor module instances echo dims, patch literals and reference parent dims params", async () => {
  const { document, root } = createMiniDom();
  globalThis.document = document;
  try {
    const applied = [];
    const editor = createMetaEditor({ onApply: async (patch) => { applied.push(patch); } });
    const container = document.createElement("div");
    root.append(container);
    const ops = [{
      op: "Reshape",
      description: "重排",
      paramDefs: {
        target_shape: { type: "dims", default: ["B", "H", -1], description: "目标形状" },
        ratio: { type: "dim", default: "B * H", description: "比例" },
      },
      fields: [],
    }];
    const doc = {
      version: 2,
      variables: {},
      modules: {
        S: {
          variables: {},
          modules: {
            reshape: {
              op: "Reshape", inputs: ["x"], outputs: ["y"],
              params: { target_shape: ["B", "H", -1] },
            },
          },
          paramDefs: {
            parent_shape: { type: "dims", default: ["B", "H", -1] },
            parent_ratio: { type: "dim", default: "B * H" },
          },
        },
      },
    };
    const node = doc.modules.S.modules.reshape;
    const ctx = { container, doc, path: ["S"], kind: "module", name: "reshape", node, ops, locked: false, instanceOnly: false };
    editor.render(ctx);
    let shapeRow = container.querySelector('[data-param-name="target_shape"]');
    let shapeInput = shapeRow.querySelector(".meta-param-input");
    assert.equal(shapeInput.value, "B, H, -1", "existing dims instance value must echo as editable text");
    assert.match(shapeRow.querySelector(".meta-param-hint").textContent, /默认 B, H, -1/);
    let ratioInput = container.querySelector('[data-param-name="ratio"] .meta-param-input');
    assert.equal(ratioInput.value, "", "defaulted dim value stays implicit");
    assert.match(container.querySelector('[data-param-name="ratio"] .meta-param-hint').textContent, /默认 B \* H/);
    // Existing params are unchanged: no patch before editing.
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);
    // Edit literal dims; patch carries JSON strings + -1, not text.
    shapeInput.value = "[B*H, D//H, -1]";
    shapeInput.dispatch("input");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), { params: { target_shape: ["B*H", "D//H", -1] } });
    // Invalid value blocks apply and shows the located error.
    shapeRow = container.querySelector('[data-param-name="target_shape"]');
    shapeInput = shapeRow.querySelector(".meta-param-input");
    shapeInput.value = "[B, 0]";
    shapeInput.dispatch("input");
    assert.match(shapeRow.querySelector("[data-param-error]").textContent, /参数值\[1\]/);
    assert.match(shapeRow.querySelector("[data-param-error]").textContent, /第 2 项/);
    assert.equal(container.querySelector("#meta-editor-apply").disabled, true);

    // Re-render with the applied body: now reference the parent's dims param.
    node.params = { target_shape: ["B*H", "D//H", -1] };
    editor.render({ ...ctx, node });
    shapeRow = container.querySelector('[data-param-name="target_shape"]');
    assert.equal(shapeRow.querySelector(".meta-param-input").value, "B*H, D//H, -1");
    const mode = shapeRow.querySelector(".meta-mode-select");
    mode.value = "ref";
    mode.dispatch("change");
    shapeRow = container.querySelector('[data-param-name="target_shape"]');
    assert.equal(shapeRow.querySelector(".meta-param-input").value, "parent_shape");
    ratioInput = container.querySelector('[data-param-name="ratio"] .meta-param-input');
    ratioInput.value = "D // H";
    ratioInput.dispatch("input");
    container.querySelector("#meta-editor-apply").dispatch("click");
    await tick();
    assert.deepEqual(applied.at(-1), {
      params: { target_shape: { $param: "parent_shape" }, ratio: "D // H" },
    });
  } finally {
    delete globalThis.document;
  }
});

test("pure meta state: dims default hints, literal patch and ref resolution without DOM", () => {
  const entry = {
    op: "Reshape",
    paramDefs: {
      target_shape: { type: "dims", default: ["B", "H", -1] },
      ratio: { type: "dim", default: "B * H" },
    },
  };
  const node = { op: "Reshape", inputs: ["x"], outputs: ["y"] };
  let state = createMetaState({ node, kind: "module", entry, scopeDefs: null, pathLength: 0 });
  const shapeRow = state.rows.find((row) => row.name === "target_shape");
  const ratioRow = state.rows.find((row) => row.name === "ratio");
  assert.equal(state.controls.get(shapeRow.id).text, "");
  assert.match(constraintText(entry.paramDefs.target_shape), /默认 B, H, -1/);
  let result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, {});
  state.controls.set(shapeRow.id, { mode: "literal", text: "[B, H, -1]", ref: "" });
  state.controls.set(ratioRow.id, { mode: "literal", text: "B * H", ref: "" });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { params: { target_shape: ["B", "H", -1], ratio: "B * H" } });
  // Reference a dims parameter from the direct parent scope.
  const scopeDefs = { parent_shape: { type: "dims", default: ["B", "H", -1] } };
  state = createMetaState({ node, kind: "module", entry, scopeDefs, pathLength: 1 });
  const shapeRow2 = state.rows.find((row) => row.name === "target_shape");
  state.controls.set(shapeRow2.id, { mode: "ref", text: "", ref: "parent_shape" });
  result = evaluateMetaState(state);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.patch, { params: { target_shape: { $param: "parent_shape" } } });
  // Invalid literal reports by parameter name with index.
  state.controls.set(shapeRow2.id, { mode: "literal", text: "[B, 0]", ref: "" });
  result = evaluateMetaState(state);
  assert.equal(result.ok, false);
  assert.match(result.paramsErrorsByName.target_shape, /参数值\[1\]/);
});
