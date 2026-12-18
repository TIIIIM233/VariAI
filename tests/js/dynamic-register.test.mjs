import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  DYNAMIC_EXAMPLES,
  HARD_PORT_LIMIT,
  buildPortRequest,
  createDynamicRegister,
  eligibleOutputParams,
  formatOutputsSummary,
} from "../../src/vari_ai/app/static/dynamic-register.mjs";

const root = new URL("../../src/vari_ai/app/static/", import.meta.url);

function raw(overrides = {}) {
  return {
    enabled: true,
    inputsMode: "dynamic",
    inputsCount: "1",
    inputsMin: "1",
    inputsMax: "",
    outputsMode: "dynamic",
    outputsCount: "1",
    outputsMin: "1",
    outputsMax: "",
    outputsParam: "",
    previewOutputCount: "2",
    ...overrides,
  };
}

function preview(overrides = {}, inputCount = 1, eligibleParams = []) {
  return buildPortRequest(raw(overrides), { inputCount, forPreview: true, eligibleParams });
}

function register(overrides = {}, eligibleParams = []) {
  return buildPortRequest(raw(overrides), { forPreview: false, eligibleParams });
}

test("disabled ports keep the old request and ignore hidden draft values", () => {
  const off = raw({
    enabled: false,
    inputsMode: "bogus",
    inputsCount: "99",
    outputsMode: "nonsense",
    previewOutputCount: "bad",
  });
  for (const forPreview of [true, false]) {
    const plan = buildPortRequest(off, { forPreview, inputCount: 0, eligibleParams: [] });
    assert.equal(plan.ok, true);
    assert.equal(plan.enabled, false);
    assert.equal(plan.ports, null);
    assert.equal(plan.outputCount, null);
    assert.deepEqual(plan.extra, {});
    assert.deepEqual(plan.errors, []);
  }
});

test("dynamic defaults normalize to full ports and only preview dynamic output gets outputCount", () => {
  const ports = { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "dynamic", min: 1, max: null } };
  const planned = preview({ previewOutputCount: "2" }, 3, []);
  assert.equal(planned.ok, true);
  assert.equal(planned.enabled, true);
  assert.deepEqual(planned.ports, ports);
  assert.equal(planned.outputCount, 2);
  assert.deepEqual(planned.extra, { ports, outputCount: 2 });
  assert.deepEqual(Object.keys(planned.ports.inputs), ["mode", "min", "max"]);
  assert.deepEqual(Object.keys(planned.ports.outputs), ["mode", "min", "max"]);
  const reg = register();
  assert.equal(reg.ok, true);
  assert.deepEqual(reg.ports, ports);
  assert.equal(reg.outputCount, null);
  assert.deepEqual(reg.extra, { ports });
});

test("fixed input count accepts 0..8 and fixed output count accepts 1..64", () => {
  let plan = preview({ inputsMode: "fixed", inputsCount: "0", outputsMode: "fixed", outputsCount: "1" }, 0);
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ports, { inputs: { mode: "fixed", count: 0 }, outputs: { mode: "fixed", count: 1 } });
  assert.deepEqual(plan.extra, { ports: plan.ports });
  assert.equal(plan.outputCount, null);
  assert.equal(preview({ inputsMode: "fixed", inputsCount: "8", outputsMode: "fixed", outputsCount: "64" }, 8).ok, true);
  for (const bad of ["-1", "9", "1.5", "2e1", "true", "", "  ", "1.0"]) {
    const failed = register({ inputsMode: "fixed", inputsCount: bad });
    assert.equal(failed.ok, false, `inputs count ${JSON.stringify(bad)} must be rejected`);
    assert.equal(failed.ports, null);
    assert.ok(failed.errors.some((e) => e.path === "ports.inputs.count"));
  }
  for (const bad of ["0", "-1", "65", "1.5", "alpha", ""]) {
    const failed = register({ outputsMode: "fixed", outputsCount: bad });
    assert.equal(failed.ok, false, `outputs count ${JSON.stringify(bad)} must be rejected`);
    assert.ok(failed.errors.some((e) => e.path === "ports.outputs.count"));
  }
  assert.equal(preview({ inputsMode: "fixed", inputsCount: "2" }, 1).ok, false);
});

test("dynamic ranges validate without clamping, defaulting min to 1 and max to null", () => {
  let plan = register({ inputsMin: "", inputsMax: "", outputsMin: "", outputsMax: "" });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ports, { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "dynamic", min: 1, max: null } });
  plan = register({ inputsMin: "0", inputsMax: "0", outputsMin: "3", outputsMax: "64" });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ports.inputs, { mode: "dynamic", min: 0, max: 0 });
  assert.deepEqual(plan.ports.outputs, { mode: "dynamic", min: 3, max: 64 });
  const cases = [
    [{ inputsMin: "5", inputsMax: "4" }, "ports.inputs.max"],
    [{ inputsMin: "-1" }, "ports.inputs.min"],
    [{ inputsMin: "65" }, "ports.inputs.min"],
    [{ inputsMax: "65" }, "ports.inputs.max"],
    [{ inputsMax: "-1" }, "ports.inputs.max"],
    [{ outputsMin: "0" }, "ports.outputs.min"],
    [{ outputsMin: "65" }, "ports.outputs.min"],
    [{ outputsMin: "5", outputsMax: "4" }, "ports.outputs.max"],
    [{ outputsMax: "65" }, "ports.outputs.max"],
    [{ inputsMin: "1.5" }, "ports.inputs.min"],
  ];
  for (const [overrides, path] of cases) {
    const failed = register(overrides);
    assert.equal(failed.ok, false, JSON.stringify(overrides));
    assert.ok(failed.errors.some((e) => e.path === path), `${JSON.stringify(overrides)} -> ${path}`);
  }
  assert.equal(HARD_PORT_LIMIT, 64);
});

test("matchInputs requires an input configuration that can produce at least one input", () => {
  const ports = { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "matchInputs" } };
  let plan = preview({ outputsMode: "matchInputs" }, 2);
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ports, ports);
  assert.deepEqual(plan.extra, { ports });
  assert.equal(plan.outputCount, null);
  let failed = preview({ outputsMode: "matchInputs" }, 0);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.path === "inputs"));
  failed = preview({ inputsMin: "0", inputsMax: "", outputsMode: "matchInputs" }, 0);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.path === "inputs"));
  assert.equal(preview({ inputsMin: "0", inputsMax: "", outputsMode: "matchInputs" }, 1).ok, true);
  for (const overrides of [
    { inputsMode: "fixed", inputsCount: "0", outputsMode: "matchInputs" },
    { inputsMin: "0", inputsMax: "0", outputsMode: "matchInputs" },
  ]) {
    const def = register(overrides);
    assert.equal(def.ok, false);
    assert.ok(def.errors.some((e) => e.path === "ports.outputs.mode" && /matchInputs/.test(e.message)));
  }
  assert.equal(register({ inputsMode: "fixed", inputsCount: "1", outputsMode: "matchInputs" }).ok, true);
  assert.equal(register({ inputsMode: "fixed", inputsCount: "2", outputsMode: "matchInputs" }).ok, true);
});

test("preview input rows must match the configured range and are never truncated", () => {
  let failed = preview({ inputsMode: "fixed", inputsCount: "2", outputsMode: "fixed", outputsCount: "1" }, 3);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.path === "inputs" && e.message.includes("3") && e.message.includes("2") && e.message.includes("截断")));
  failed = preview({ inputsMin: "2", inputsMax: "", outputsMode: "fixed", outputsCount: "1" }, 1);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.path === "inputs"));
  failed = preview({ inputsMin: "1", inputsMax: "2", outputsMode: "fixed", outputsCount: "1" }, 3);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.path === "inputs" && e.message.includes("3") && e.message.includes("2")));
  failed = preview({ inputsMin: "0", inputsMax: "", outputsMode: "fixed", outputsCount: "1" }, 65);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.path === "inputs" && e.message.includes("64")));
  assert.equal(preview({ inputsMin: "0", inputsMax: "", outputsMode: "fixed", outputsCount: "1" }, 0).ok, true);
  assert.equal(preview({ inputsMin: "0", inputsMax: "", outputsMode: "fixed", outputsCount: "1" }, 64).ok, true);
  // The row count is irrelevant to registration; ports alone describe the contract.
  assert.equal(register({ inputsMode: "fixed", inputsCount: "2", outputsMode: "fixed", outputsCount: "1" }).ok, true);
});

test("dynamic output preview needs an explicit outputCount within the configured range", () => {
  for (const bad of ["", "  ", "x", "1.5", "0", "65"]) {
    const failed = preview({ previewOutputCount: bad }, 1);
    assert.equal(failed.ok, false, JSON.stringify(bad));
    assert.ok(failed.errors.some((e) => e.path === "outputCount"));
  }
  let failed = preview({ outputsMin: "2", outputsMax: "4", previewOutputCount: "5" }, 1);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.path === "outputCount" && e.message.includes("5") && e.message.includes("4") && e.message.includes("截断")));
  failed = preview({ outputsMin: "2", outputsMax: "4", previewOutputCount: "1" }, 1);
  assert.equal(failed.ok, false);
  assert.ok(failed.errors.some((e) => e.path === "outputCount" && e.message.includes("1") && e.message.includes("2")));
  assert.equal(preview({ outputsMin: "2", outputsMax: "4", previewOutputCount: "2" }, 1).ok, true);
  assert.equal(preview({ outputsMin: "2", outputsMax: "4", previewOutputCount: "4" }, 1).ok, true);
  // Other output modes never send an outputCount, even if the hidden field is stale.
  for (const [outputsMode, extra] of [
    ["fixed", { outputsCount: "2" }],
    ["matchInputs", {}],
  ]) {
    const plan = preview({ outputsMode, outputsMax: "", previewOutputCount: "999", ...extra }, 2);
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert.equal(plan.outputCount, null);
    assert.deepEqual(Object.keys(plan.extra), ["ports"]);
  }
});

test("eligible param outputs are declared int params with a positive 1..64 effective value", () => {
  const paramDefs = {
    k: { type: "int", default: 2 },
    explicit: { type: "int", min: 1, max: 8 },
    zero: { type: "int", default: 0 },
    negative: { type: "int", default: -1 },
    tooBig: { type: "int", default: 65 },
    float: { type: "float", default: 2 },
    dim: { type: "dim", default: 2 },
    ints: { type: "ints", default: [2] },
    flag: { type: "bool", default: true },
    text: { type: "string", default: "2" },
    noDefault: { type: "int" },
  };
  assert.deepEqual(eligibleOutputParams(paramDefs, { explicit: 3 }), ["k", "explicit"]);
  assert.deepEqual(eligibleOutputParams(paramDefs, { explicit: 0, k: 9 }), ["k"]);
  assert.deepEqual(eligibleOutputParams(paramDefs, { explicit: 5, k: 0 }), ["explicit"]);
  assert.deepEqual(eligibleOutputParams(paramDefs, { k: 1 }), ["k"]);
  assert.deepEqual(eligibleOutputParams(paramDefs, { k: 64 }), ["k"]);
  assert.deepEqual(eligibleOutputParams(paramDefs, { k: 65 }), []);
  assert.deepEqual(eligibleOutputParams(paramDefs, { noDefault: 2 }), ["k", "noDefault"]);
  assert.deepEqual(eligibleOutputParams({ a: { type: "int", default: 2 } }, { a: true }), []);
  assert.deepEqual(eligibleOutputParams({ a: { type: "int", default: true } }, {}), []);
  assert.deepEqual(eligibleOutputParams({}, {}), []);
  // A parameter carrying min/max is only eligible while the effective value is in range too.
  assert.deepEqual(eligibleOutputParams({ bounded: { type: "int", min: 1, max: 8, default: 2 } }, { bounded: 9 }), []);
});

test("param output mode requires an eligible param name and sends no outputCount", () => {
  let plan = preview({ outputsMode: "param", outputsParam: "k", previewOutputCount: "bad" }, 1, ["k"]);
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ports.outputs, { mode: "param", name: "k" });
  assert.equal(plan.outputCount, null);
  assert.deepEqual(plan.extra, { ports: plan.ports });
  for (const [selected, eligible] of [["", ["k"]], ["other", ["k"]], ["k", ["other", "second"]]]) {
    const failed = register({ outputsMode: "param", outputsParam: selected }, eligible);
    assert.equal(failed.ok, false);
    assert.ok(failed.errors.some((e) => e.path === "ports.outputs.name"));
  }
  const noParams = register({ outputsMode: "param", outputsParam: "k" }, []);
  assert.equal(noParams.ok, false);
  assert.match(noParams.errors[0].message, /int/);
  assert.match(noParams.errors[0].message, /正整数/);
});

test("formatting shows every output including one or zero", () => {
  assert.equal(formatOutputsSummary([["B", "N"], ["B", "N"]]), '输出形状（共 2 个）：["B", "N"]；["B", "N"]');
  assert.equal(formatOutputsSummary([[2, 3]]), "输出形状（共 1 个）：[2, 3]");
  assert.equal(formatOutputsSummary([]), "输出形状（共 0 个）");
  assert.equal(formatOutputsSummary([["S"], [2, "N"]]), '输出形状（共 2 个）：["S"]；[2, "N"]');
});

test("new one-click examples cover dynamic outputs, matchInputs, zero inputs and fixed multi-output", () => {
  assert.deepEqual(Object.keys(DYNAMIC_EXAMPLES).sort(), ["dynamicout", "matchinputs", "splitpair", "zeroin"]);
  const required = {
    dynamicout: { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "dynamic", min: 1, max: null } },
    matchinputs: { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "matchInputs" } },
    zeroin: { inputs: { mode: "dynamic", min: 0, max: null }, outputs: { mode: "fixed", count: 1 } },
    splitpair: { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "fixed", count: 2 } },
  };
  for (const [key, example] of Object.entries(DYNAMIC_EXAMPLES)) {
    assert.ok(example.source.startsWith("def "), key);
    assert.ok(Array.isArray(example.inputs), key);
    assert.deepEqual(example.ports, required[key], key);
    assert.ok(example.label && example.summary, key);
    const p = example.ports;
    const plan = buildPortRequest({
      enabled: true,
      inputsMode: p.inputs.mode,
      inputsCount: p.inputs.count === undefined ? "1" : String(p.inputs.count),
      inputsMin: p.inputs.min === undefined ? "1" : String(p.inputs.min),
      inputsMax: p.inputs.max === undefined || p.inputs.max === null ? "" : String(p.inputs.max),
      outputsMode: p.outputs.mode,
      outputsCount: p.outputs.count === undefined ? "1" : String(p.outputs.count),
      outputsMin: p.outputs.min === undefined ? "1" : String(p.outputs.min),
      outputsMax: p.outputs.max === undefined || p.outputs.max === null ? "" : String(p.outputs.max),
      outputsParam: p.outputs.name || "",
      previewOutputCount: example.previewOutputCount || "2",
    }, { inputCount: example.inputs.length, forPreview: true, eligibleParams: [] });
    assert.equal(plan.ok, true, `${key}: ${JSON.stringify(plan.errors)}`);
  }
  assert.deepEqual(DYNAMIC_EXAMPLES.zeroin.inputs, []);
  assert.equal(DYNAMIC_EXAMPLES.dynamicout.previewOutputCount, "3");
});

test("registration dialog markup exposes the stable controls and defaults to the old mode", () => {
  const html = readFileSync(new URL("index.html", root), "utf8");
  const ids = [
    "op-ports", "op-ports-enabled", "op-ports-summary-text", "op-ports-hint",
    "op-inputs-mode", "op-inputs-count", "op-inputs-min", "op-inputs-max",
    "op-inputs-hint", "op-outputs-mode", "op-outputs-count", "op-outputs-min",
    "op-outputs-max", "op-outputs-param", "op-outputs-hint", "op-ports-error",
    "op-output-count", "op-output-count-label",
  ];
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  for (const field of ["inputs-fixed", "inputs-dynamic", "outputs-fixed", "outputs-dynamic", "outputs-param"]) {
    assert.ok(html.includes(`data-port-field="${field}"`), `missing data-port-field ${field}`);
  }
  assert.match(html, /href="\/dynamic-register\.css"/);
  assert.ok(html.includes('id="op-ports-enabled" type="checkbox"') || /id="op-ports-enabled"[^>]*type="checkbox"/.test(html));
  const dialog = html.slice(html.indexOf('id="op-dialog"'), html.indexOf("</dialog>", html.indexOf('id="op-dialog"')));
  assert.ok(!/id="op-ports-enabled"[^>]*checked/.test(dialog), "ports are disabled by default");
  assert.ok(/id="op-ports"[^>]*>/.test(dialog) && !/<details[^>]*id="op-ports"[^>]*open/.test(dialog), "port config starts collapsed");
  for (const mode of ["fixed", "dynamic"]) {
    assert.ok(dialog.includes(`value="${mode}"`), `missing inputs/outputs option ${mode}`);
  }
  assert.ok(dialog.includes('value="matchInputs"'), "missing matchInputs option");
  assert.ok(dialog.includes('value="param"'), "missing param option");
  for (const example of ["dynamicout", "matchinputs", "zeroin", "splitpair"]) {
    assert.ok(dialog.includes(`data-example="${example}"`), `missing example ${example}`);
  }
  assert.ok(dialog.includes('id="op-output-count"') && /id="op-output-count-label"[^>]*hidden/.test(dialog));
  assert.equal(dialog.split('placeholder="留空默认64"').length - 1, 2, "both max placeholders are short");
  assert.ok(dialog.includes("max 留空=安全上限 64，或 1–64 且不小于 min"), "output max range starts at 1, not 0");
  assert.ok(!dialog.includes("max 空或 0–64"), "old misleading output max range is gone");
  assert.ok(html.includes('src="/app.mjs"') && html.includes('href="/meta-editor.css"'), "existing links kept");
});

// --- controller DOM behaviour with a tiny in-memory DOM --------------------

class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this._text = "";
    this.value = "";
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.className = "";
    this.listeners = new Map();
  }

  get options() {
    return this.children;
  }

  set textContent(value) {
    this.children = [];
    this._text = String(value);
  }

  get textContent() {
    return this.children.length > 0
      ? this.children.map((child) => child.textContent).join("")
      : this._text;
  }

  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === "string" ? { textContent: node, parentNode: null } : node;
      child.parentNode = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentNode = null;
    }
    this.children = [];
    this.append(...nodes);
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type).push(handler);
  }

  emit(type, target = this) {
    for (const handler of this.listeners.get(type) || []) {
      handler({ target, preventDefault() {}, stopPropagation() {} });
    }
  }

  contains(node) {
    let current = node || null;
    while (current) {
      if (current === this) return true;
      current = current.parentNode || null;
    }
    return false;
  }

  querySelector(selector) {
    const doc = this.ownerDocument;
    if (selector.startsWith("#")) {
      return doc.byId.get(selector.slice(1)) || null;
    }
    const field = /^\[data-port-field="(.+)"\]$/.exec(selector);
    if (field) {
      return doc.byField.get(field[1]) || null;
    }
    return null;
  }
}

function makeDialogHarness(initialContext = { paramDefs: {}, params: {} }) {
  const doc = {
    byId: new Map(),
    byField: new Map(),
    createElement(tag) { return new FakeElement(tag, doc); },
    createTextNode(text) { return { textContent: String(text), parentNode: null }; },
  };
  const dialog = new FakeElement("dialog", doc);
  const elements = {};
  const fields = {};
  const add = (id, tag = "div", props = {}) => {
    const el = new FakeElement(tag, doc);
    Object.assign(el, props);
    doc.byId.set(id, el);
    dialog.append(el);
    elements[id] = el;
    return el;
  };
  add("op-ports", "details");
  add("op-ports-summary-text", "span");
  add("op-ports-enabled", "input", { checked: false });
  add("op-ports-hint", "p");
  add("op-inputs-mode", "select", { value: "dynamic" });
  add("op-inputs-count", "input", { value: "1" });
  add("op-inputs-min", "input", { value: "1" });
  add("op-inputs-max", "input", { value: "" });
  add("op-inputs-hint", "p");
  add("op-outputs-mode", "select", { value: "dynamic" });
  add("op-outputs-count", "input", { value: "1" });
  add("op-outputs-min", "input", { value: "1" });
  add("op-outputs-max", "input", { value: "" });
  add("op-outputs-param", "select", { value: "" });
  add("op-outputs-hint", "p");
  add("op-ports-error", "p", { hidden: true });
  add("op-output-count", "input", { value: "2" });
  add("op-output-count-label", "label", { hidden: true });
  add("op-preview-result", "span");
  add("op-registration-slot", "div");
  for (const key of ["inputs-fixed", "inputs-dynamic", "outputs-fixed", "outputs-dynamic", "outputs-param"]) {
    const field = new FakeElement("div", doc);
    field.hidden = true;
    doc.byField.set(key, field);
    dialog.append(field);
    fields[key] = field;
  }
  let context = initialContext;
  const changes = [];
  const register = createDynamicRegister({
    dialog,
    readParamContext: () => context,
    onChange: () => changes.push(true),
  });
  register.reset();
  return {
    dialog, doc, elements, fields, register, changes,
    setContext(next) { context = next; },
    editInSlot(value) {
      const target = doc.createElement("input");
      target.value = value;
      elements["op-registration-slot"].append(target);
      dialog.emit("input", target);
    },
  };
}

const EMPTY_REG = { paramDefs: {}, params: {} };

test("controller: reset is the old mode, enabling reveals dynamic fields and busy disables them", () => {
  const h = makeDialogHarness();
  const { register, elements, fields, dialog } = h;
  assert.equal(register.isEnabled(), false);
  assert.equal(elements["op-ports-enabled"].checked, false);
  assert.match(elements["op-ports-summary-text"].textContent, /旧模式/);
  for (const field of Object.values(fields)) {
    assert.equal(field.hidden, true);
  }
  assert.equal(elements["op-output-count-label"].hidden, true);
  assert.equal(register.maxInputRows(), 8);
  assert.ok(h.changes.length > 0, "reset notifies the app to resync case rows");

  elements["op-ports-enabled"].checked = true;
  dialog.emit("change", elements["op-ports-enabled"]);
  assert.equal(register.isEnabled(), true);
  assert.equal(register.maxInputRows(), 64);
  assert.equal(fields["inputs-dynamic"].hidden, false);
  assert.equal(fields["inputs-fixed"].hidden, true);
  assert.equal(fields["outputs-dynamic"].hidden, false);
  assert.equal(fields["outputs-fixed"].hidden, true);
  assert.equal(fields["outputs-param"].hidden, true);
  assert.equal(elements["op-output-count-label"].hidden, false);
  assert.equal(elements["op-inputs-mode"].disabled, false);
  assert.equal(elements["op-inputs-count"].disabled, true);
  assert.equal(elements["op-inputs-min"].disabled, false);
  assert.match(elements["op-ports-summary-text"].textContent, /dynamic/);
  assert.match(elements["op-inputs-hint"].textContent, /\*inputs/);
  assert.match(elements["op-inputs-hint"].textContent, /sum\(x\[1\]/);
  assert.match(elements["op-inputs-hint"].textContent, /1–64（安全上限）/);
  assert.doesNotMatch(elements["op-inputs-hint"].textContent, /可含 0/);
  assert.match(elements["op-outputs-hint"].textContent, /1–64（安全上限）/);
  assert.doesNotMatch(elements["op-outputs-hint"].textContent, /不限|可含 0/);
  elements["op-inputs-min"].value = "0";
  dialog.emit("input", elements["op-inputs-min"]);
  assert.match(elements["op-inputs-hint"].textContent, /0–64（安全上限）.*min=0 时允许 0 个输入/);
  elements["op-inputs-min"].value = "1";
  dialog.emit("input", elements["op-inputs-min"]);

  register.setBusy(true);
  assert.equal(elements["op-ports-enabled"].disabled, true);
  assert.equal(elements["op-inputs-mode"].disabled, true);
  assert.equal(elements["op-outputs-mode"].disabled, true);
  assert.equal(elements["op-output-count"].disabled, true);
  assert.equal(elements["op-inputs-mode"].value, "dynamic", "busy never clears values");
  register.setBusy(false);
  assert.equal(elements["op-ports-enabled"].disabled, false);
  assert.equal(elements["op-inputs-mode"].disabled, false);
  assert.equal(elements["op-output-count"].disabled, false);
});

test("controller: dynamic-output example sets ports, count and shows all preview outputs", () => {
  const h = makeDialogHarness();
  const { register, elements, fields } = h;
  assert.equal(register.applyExample(DYNAMIC_EXAMPLES.dynamicout), true);
  assert.equal(elements["op-ports-enabled"].checked, true);
  assert.equal(elements["op-ports"].open, true);
  assert.equal(elements["op-inputs-min"].value, "1");
  assert.equal(elements["op-inputs-max"].value, "");
  assert.equal(elements["op-outputs-min"].value, "1");
  assert.equal(elements["op-outputs-max"].value, "");
  assert.equal(elements["op-output-count"].value, "3");
  assert.equal(elements["op-output-count-label"].hidden, false);
  assert.equal(fields["inputs-dynamic"].hidden, false);
  assert.equal(fields["outputs-dynamic"].hidden, false);
  const plan = register.plan(EMPTY_REG, { inputCount: 1, forPreview: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.outputCount, 3);
  assert.equal(plan.extra.outputCount, 3);
  assert.equal(elements["op-ports-error"].hidden, true);
  assert.equal(register.showPreview({ outputs: [["B", "N"], ["B", "N"], ["B", "N"]] }), true);
  assert.equal(elements["op-preview-result"].textContent, '输出形状（共 3 个）：["B", "N"]；["B", "N"]；["B", "N"]');
  assert.equal(elements["op-preview-result"].dataset.outputCount, "3");
  assert.deepEqual(JSON.parse(elements["op-preview-result"].dataset.outputs), [["B", "N"], ["B", "N"], ["B", "N"]]);
  const spans = elements["op-preview-result"].children.filter((child) => child.className === "op-preview-output");
  assert.equal(spans.length, 3);
  assert.deepEqual(spans.map((span) => span.dataset.outputIndex), ["0", "1", "2"]);
  assert.equal(register.showPreview({ output: ["B", "N"] }), false, "new mode needs the outputs array");
  register.clearPreview();
  assert.equal(elements["op-preview-result"].textContent, "");
  assert.equal(elements["op-preview-result"].dataset.outputs, undefined);

  // Missing / mismatched counts are visible errors, never clamped.
  elements["op-output-count"].value = "";
  const missing = register.plan(EMPTY_REG, { inputCount: 1, forPreview: true });
  assert.equal(missing.ok, false);
  assert.equal(elements["op-ports-error"].hidden, false);
  assert.match(elements["op-ports-error"].textContent, /outputCount|动态输出/);
  elements["op-output-count"].value = "99";
  const tooMany = register.plan(EMPTY_REG, { inputCount: 1, forPreview: true });
  assert.equal(tooMany.ok, false);
  assert.match(elements["op-ports-error"].textContent, /99/);
  assert.match(elements["op-ports-error"].textContent, /截断/);
});

test("controller: zero-input, matchInputs and fixed multi-output examples need no outputCount", () => {
  const h = makeDialogHarness();
  const { register, elements, fields } = h;
  assert.equal(register.applyExample(DYNAMIC_EXAMPLES.zeroin), true);
  assert.equal(elements["op-outputs-mode"].value, "fixed");
  assert.equal(elements["op-outputs-count"].value, "1");
  assert.equal(elements["op-output-count-label"].hidden, true);
  assert.equal(fields["outputs-fixed"].hidden, false);
  assert.equal(fields["outputs-param"].hidden, true);
  let plan = register.plan(EMPTY_REG, { inputCount: 0, forPreview: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.extra, { ports: plan.ports });
  assert.equal(plan.outputCount, null);
  // With fewer rows than a fixed count, the error explains the mismatch.
  elements["op-inputs-mode"].value = "fixed";
  elements["op-inputs-count"].value = "2";
  h.dialog.emit("change", elements["op-inputs-mode"]);
  plan = register.plan(EMPTY_REG, { inputCount: 0, forPreview: true });
  assert.equal(plan.ok, false);
  assert.match(elements["op-ports-error"].textContent, /2 行|2/);
  assert.match(elements["op-ports-error"].textContent, /截断/);

  assert.equal(register.applyExample(DYNAMIC_EXAMPLES.matchinputs), true);
  assert.equal(elements["op-outputs-mode"].value, "matchInputs");
  assert.equal(elements["op-output-count-label"].hidden, true);
  assert.equal(fields["outputs-dynamic"].hidden, true);
  plan = register.plan(EMPTY_REG, { inputCount: 2, forPreview: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ports.outputs, { mode: "matchInputs" });
  assert.deepEqual(plan.extra, { ports: plan.ports });
  plan = register.plan(EMPTY_REG, { inputCount: 0, forPreview: true });
  assert.equal(plan.ok, false);
  assert.match(elements["op-ports-error"].textContent, /matchInputs.*至少 1/);

  assert.equal(register.applyExample(DYNAMIC_EXAMPLES.splitpair), true);
  assert.equal(elements["op-outputs-mode"].value, "fixed");
  assert.equal(elements["op-outputs-count"].value, "2");
  plan = register.plan(EMPTY_REG, { inputCount: 1, forPreview: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ports.outputs, { mode: "fixed", count: 2 });
  assert.equal(plan.extra.outputCount, undefined);

  // Old examples drop the ports draft and return to the untouched old mode.
  assert.equal(register.applyExample({ source: "def Keep(x):\n    return x", inputs: ["B, N"] }), true);
  assert.equal(register.isEnabled(), false);
  assert.equal(elements["op-ports-enabled"].checked, false);
  assert.match(elements["op-ports-summary-text"].textContent, /旧模式/);
  plan = register.plan(EMPTY_REG, { inputCount: 1, forPreview: true });
  assert.deepEqual(plan.extra, {});
  assert.equal(plan.enabled, false);
});

test("controller: output param candidates refresh from live metadata and never silently switch", () => {
  const h = makeDialogHarness({
    paramDefs: {
      k: { type: "int", default: 2 },
      z: { type: "int", default: 0 },
      ratio: { type: "float", default: 2 },
      tag: { type: "int", default: 7 },
    },
    params: {},
  });
  const { register, elements, fields } = h;
  const optionValues = () => elements["op-outputs-param"].options.map((option) => option.value);
  assert.deepEqual(optionValues(), ["", "k", "tag"]);
  elements["op-ports-enabled"].checked = true;
  h.dialog.emit("change", elements["op-ports-enabled"]);
  elements["op-outputs-mode"].value = "param";
  elements["op-outputs-param"].value = "k";
  h.dialog.emit("change", elements["op-outputs-mode"]);
  assert.equal(fields["outputs-param"].hidden, false);
  assert.equal(elements["op-outputs-param"].disabled, false);
  let plan = register.plan({
    paramDefs: { k: { type: "int", default: 2 }, z: { type: "int", default: 0 }, ratio: { type: "float", default: 2 }, tag: { type: "int", default: 7 } },
    params: {},
  }, { inputCount: 1, forPreview: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.ports.outputs, { mode: "param", name: "k" });
  assert.deepEqual(plan.extra, { ports: plan.ports });

  // Explicit instance value overrides the default; a zero makes the selected
  // param ineligible but the select keeps the name and validation reports it.
  h.setContext({
    paramDefs: { k: { type: "int", default: 2 }, z: { type: "int", default: 0 }, ratio: { type: "float", default: 2 }, tag: { type: "int", default: 7 } },
    params: { k: 0 },
  });
  h.editInSlot("0");
  assert.equal(elements["op-outputs-param"].value, "k", "a stale selection is never silently replaced");
  assert.ok(elements["op-outputs-param"].options.some((option) => option.value === "k" && /不可用/.test(option.textContent)));
  plan = register.plan({
    paramDefs: { k: { type: "int", default: 2 } },
    params: { k: 0 },
  }, { inputCount: 1, forPreview: true });
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some((error) => error.path === "ports.outputs.name" && /正整数/.test(error.message)));

  // Making the explicit value positive again restores the option and validity.
  h.setContext({ paramDefs: { k: { type: "int", default: 2 } }, params: { k: 5 } });
  h.editInSlot("5");
  assert.equal(elements["op-outputs-param"].value, "k");
  plan = register.plan({ paramDefs: { k: { type: "int", default: 2 } }, params: { k: 5 } }, { inputCount: 1, forPreview: true });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));

  // With no eligible candidates the placeholder is clear and preview is blocked.
  h.setContext({ paramDefs: { ratio: { type: "float", default: 2 } }, params: {} });
  h.editInSlot("x");
  assert.equal(elements["op-outputs-param"].value, "k");
  assert.ok(elements["op-outputs-param"].options.some((option) => option.value === "k" && /不可用/.test(option.textContent)));
  plan = register.plan({ paramDefs: { ratio: { type: "float", default: 2 } }, params: {} }, { inputCount: 1, forPreview: true });
  assert.equal(plan.ok, false);
  assert.match(elements["op-ports-error"].textContent, /int/);
});
