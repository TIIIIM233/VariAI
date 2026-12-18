/**
 * Dynamic port configuration for the restricted Python shape-op dialog.
 *
 * The old mode (no ports) is the default and stays untouched: nothing is sent
 * and the source signature alone drives counts. When the user enables the
 * optional port configuration, this module reads and validates its controls,
 * applies one-click examples, offers only positive-integer instance params as
 * output-count sources, and renders every preview output. Validation never
 * clamps, wraps or truncates a count.
 */

export const HARD_PORT_LIMIT = 64;
const FIXED_INPUT_LIMIT = 8;
const DYNAMIC_INPUT_MIN = 0;
const DYNAMIC_OUTPUT_MIN = 1;
const PARAM_COUNT_MIN = 1;
const PARAM_COUNT_MAX = 64;
const DEFAULT_DYNAMIC_MIN = 1;

function own(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function integerField(raw) {
  if (raw === undefined || raw === null) {
    return { state: "empty", value: null, text: "" };
  }
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw)
      ? { state: "ok", value: raw, text: String(raw) }
      : { state: "bad", value: null, text: String(raw) };
  }
  if (typeof raw !== "string") {
    return { state: "bad", value: null, text: String(raw) };
  }
  const text = raw.trim();
  if (text === "") {
    return { state: "empty", value: null, text: "" };
  }
  if (!/^-?\d+$/.test(text)) {
    return { state: "bad", value: null, text };
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    return { state: "bad", value: null, text };
  }
  return { state: "ok", value, text };
}

/** Names of declared int params whose effective value is a positive 1..64 integer. */
export function eligibleOutputParams(paramDefs, params) {
  const defs = isRecord(paramDefs) ? paramDefs : {};
  const values = isRecord(params) ? params : {};
  const names = [];
  for (const name of Object.keys(defs)) {
    const def = defs[name];
    if (!isRecord(def) || def.type !== "int") {
      continue;
    }
    let value;
    if (own(values, name)) {
      value = values[name];
    } else if (own(def, "default")) {
      value = def.default;
    } else {
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value)) {
      continue;
    }
    if (value < PARAM_COUNT_MIN || value > PARAM_COUNT_MAX) {
      continue;
    }
    if (own(def, "min") && typeof def.min === "number" && value < def.min) {
      continue;
    }
    if (own(def, "max") && typeof def.max === "number" && value > def.max) {
      continue;
    }
    names.push(name);
  }
  return names;
}

function boundText(value) {
  return value === null ? "64（安全上限）" : String(value);
}

function readBounded(raw, label, low, high, options = {}) {
  const allowEmpty = options.allowEmpty === true;
  const fallback = options.fallback === undefined ? null : options.fallback;
  const parsed = integerField(raw);
  if (parsed.state === "empty") {
    if (allowEmpty) {
      return { ok: true, value: null };
    }
    if (fallback !== null) {
      return { ok: true, value: fallback };
    }
    return { ok: false, message: label + "不能为空，必须是 " + low + "–" + high + " 的整数" };
  }
  if (parsed.state !== "ok") {
    return { ok: false, message: label + "必须是 " + low + "–" + high + " 的整数（当前值 " + parsed.text + "）；不会自动修正" };
  }
  if (parsed.value < low || parsed.value > high) {
    return { ok: false, message: label + "必须在 " + low + "–" + high + " 之间（当前 " + parsed.value + "）；不会自动截断或夹取" };
  }
  return { ok: true, value: parsed.value };
}

/**
 * Validate the raw dialog values and produce the normalized ports payload.
 * Raw keys mirror the controls (strings are fine). Returns {ok, enabled,
 * errors, ports, outputCount, extra} without ever changing the input values.
 */
export function buildPortRequest(raw, context = {}) {
  const source = isRecord(raw) ? raw : {};
  const enabled = source.enabled === true;
  if (!enabled) {
    return {
      enabled: false,
      ok: true,
      errors: [],
      ports: null,
      outputCount: null,
      extra: {},
      inputsMode: null,
      outputsMode: null,
    };
  }
  const errors = [];
  const add = (path, message) => errors.push({ path, message });
  let inputs = null;
  let outputs = null;
  let outputsMode = null;
  let inputsMode = null;
  const eligible = Array.isArray(context.eligibleParams)
    ? context.eligibleParams.map((name) => String(name))
    : eligibleOutputParams(context.paramDefs, context.params);
  const eligibleSet = new Set(eligible);

  const rawInputsMode = typeof source.inputsMode === "string" ? source.inputsMode : "";
  if (rawInputsMode === "fixed") {
    inputsMode = "fixed";
    const result = readBounded(source.inputsCount, "固定输入数量", 0, FIXED_INPUT_LIMIT);
    if (!result.ok) {
      add("ports.inputs.count", result.message);
    } else {
      inputs = { mode: "fixed", count: result.value };
    }
  } else if (rawInputsMode === "dynamic") {
    inputsMode = "dynamic";
    const minResult = readBounded(
      source.inputsMin, "动态最少输入", DYNAMIC_INPUT_MIN, HARD_PORT_LIMIT,
      { fallback: DEFAULT_DYNAMIC_MIN },
    );
    const maxResult = readBounded(
      source.inputsMax, "动态最多输入", DYNAMIC_INPUT_MIN, HARD_PORT_LIMIT,
      { allowEmpty: true },
    );
    if (!minResult.ok) {
      add("ports.inputs.min", minResult.message);
    }
    if (!maxResult.ok) {
      add("ports.inputs.max", maxResult.message);
    } else if (minResult.ok && maxResult.value !== null && maxResult.value < minResult.value) {
      add("ports.inputs.max", "动态最多输入不能小于最少输入（min=" + minResult.value + "，max=" + maxResult.value + "）；不会自动截断");
    }
    if (minResult.ok && maxResult.ok && !errors.some((item) => item.path === "ports.inputs.max" && item.message.includes("不能小于"))) {
      inputs = { mode: "dynamic", min: minResult.value, max: maxResult.value };
    }
  } else {
    add("ports.inputs.mode", "输入模式只能是 fixed 或 dynamic");
  }

  const rawOutputsMode = typeof source.outputsMode === "string" ? source.outputsMode : "";
  outputsMode = rawOutputsMode;
  if (rawOutputsMode === "fixed") {
    const result = readBounded(source.outputsCount, "固定输出数量", 1, HARD_PORT_LIMIT);
    if (!result.ok) {
      add("ports.outputs.count", result.message);
    } else {
      outputs = { mode: "fixed", count: result.value };
    }
  } else if (rawOutputsMode === "dynamic") {
    const minResult = readBounded(
      source.outputsMin, "动态最少输出", DYNAMIC_OUTPUT_MIN, HARD_PORT_LIMIT,
      { fallback: DEFAULT_DYNAMIC_MIN },
    );
    const maxResult = readBounded(
      source.outputsMax, "动态最多输出", 0, HARD_PORT_LIMIT,
      { allowEmpty: true },
    );
    if (!minResult.ok) {
      add("ports.outputs.min", minResult.message);
    }
    if (!maxResult.ok) {
      add("ports.outputs.max", maxResult.message);
    } else if (minResult.ok && maxResult.value !== null && maxResult.value < minResult.value) {
      add("ports.outputs.max", "动态最多输出不能小于最少输出（min=" + minResult.value + "，max=" + maxResult.value + "）；不会自动截断");
    }
    if (minResult.ok && maxResult.ok && !errors.some((item) => item.path === "ports.outputs.max" && item.message.includes("不能小于"))) {
      outputs = { mode: "dynamic", min: minResult.value, max: maxResult.value };
    }
  } else if (rawOutputsMode === "matchInputs") {
    outputs = { mode: "matchInputs" };
    if (inputs !== null) {
      const impossible = (inputs.mode === "fixed" && inputs.count === 0)
        || (inputs.mode === "dynamic" && inputs.max === 0);
      if (impossible) {
        add("ports.outputs.mode", "matchInputs 至少需要 1 个输入：当前 inputs 配置不可能产生正数个输入（fixed count=0 或 dynamic max=0）");
      }
    }
  } else if (rawOutputsMode === "param") {
    const name = typeof source.outputsParam === "string" ? source.outputsParam.trim() : "";
    if (name === "") {
      add("ports.outputs.name", "输出参数模式需要选择一个已声明的正整数 int 参数（当前为空）");
    } else if (!eligibleSet.has(name)) {
      add("ports.outputs.name", "输出参数 " + JSON.stringify(name) + " 不可用：必须已在参数定义中声明为 int，且当前实例值为 1–64 的正整数");
    } else {
      outputs = { mode: "param", name };
    }
  } else {
    add("ports.outputs.mode", "输出模式只能是 fixed、dynamic、matchInputs 或 param");
  }

  const configOk = errors.length === 0 && inputs !== null && outputs !== null;
  const ports = configOk ? { inputs, outputs } : null;
  let outputCount = null;
  const forPreview = context.forPreview === true;
  if (configOk && forPreview) {
    const rawCount = context.inputCount;
    const validRowCount = typeof rawCount === "number" && Number.isInteger(rawCount) && rawCount >= 0;
    if (!validRowCount) {
      add("inputs", "用例输入形状数量必须是非负整数");
    } else if (inputs.mode === "fixed" && rawCount !== inputs.count) {
      add("inputs", "用例输入有 " + rawCount + " 行，但 inputs fixed count 为 " + inputs.count + "；请调整为 " + inputs.count + " 行（不会自动截断）");
    } else if (inputs.mode === "dynamic") {
      const max = inputs.max === null ? HARD_PORT_LIMIT : inputs.max;
      if (rawCount < inputs.min) {
        add("inputs", "用例输入有 " + rawCount + " 行，少于 inputs 最少 " + inputs.min + " 行；请补齐（不会自动补行）");
      } else if (rawCount > max) {
        add("inputs", "用例输入有 " + rawCount + " 行，超过 inputs 上限 " + max + "；请移除多余行（不会自动截断）");
      }
    }
    if (outputs.mode === "matchInputs") {
      if (validRowCount && rawCount < 1) {
        add("inputs", "matchInputs 需要至少 1 个实际输入；当前用例为 0 行（不会自动补输入）");
      }
    } else if (outputs.mode === "dynamic") {
      const parsed = integerField(source.previewOutputCount);
      if (parsed.state === "empty") {
        add("outputCount", "动态输出预览必须填写 outputCount（实际输出数量，1–64）");
      } else if (parsed.state !== "ok") {
        add("outputCount", "outputCount 必须是 1–64 的整数（当前值 " + parsed.text + "）");
      } else {
        const max = outputs.max === null ? HARD_PORT_LIMIT : outputs.max;
        if (parsed.value < outputs.min || parsed.value > max) {
          add("outputCount", "预览 outputCount 为 " + parsed.value + "，但 outputs dynamic 要求 " + outputs.min + "–" + max + "；请调整预览数量或端口配置（不会自动截断）");
        } else {
          outputCount = parsed.value;
        }
      }
    }
  }
  const ok = errors.length === 0 && configOk;
  let extra = {};
  if (enabled && ok) {
    extra = { ports: copyPorts(ports) };
    if (forPreview && outputs.mode === "dynamic") {
      extra.outputCount = outputCount;
    }
  }
  return {
    enabled: true,
    ok,
    errors,
    ports: configOk ? ports : null,
    outputCount: forPreview && outputs && outputs.mode === "dynamic" ? outputCount : null,
    extra,
    inputsMode,
    outputsMode,
  };
}

function copyPorts(ports) {
  const inputs = { ...ports.inputs };
  const outputs = { ...ports.outputs };
  return { inputs, outputs };
}

/** Same shape list syntax as the old preview, for every output in order. */
function formatOneShape(shape) {
  if (typeof shape === "string") {
    return shape;
  }
  if (!Array.isArray(shape)) {
    return JSON.stringify(shape);
  }
  return "[" + shape.map((dim) => JSON.stringify(dim)).join(", ") + "]";
}

export function formatOutputsSummary(outputs) {
  if (!Array.isArray(outputs)) {
    return "";
  }
  if (outputs.length === 0) {
    return "输出形状（共 0 个）";
  }
  return "输出形状（共 " + outputs.length + " 个）：" + outputs.map(formatOneShape).join("；");
}

/** One-click examples for the new modes; old examples live in app.mjs. */
export const DYNAMIC_EXAMPLES = {
  dynamicout: {
    label: "FanOut · 动态输出",
    summary: "动态输入 → 动态输出；预览 3 个输出",
    source: "def FanOut(*inputs):\n    return [inputs[0] for _ in range(output_count)]",
    inputs: ["B, N"],
    ports: { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "dynamic", min: 1, max: null } },
    previewOutputCount: "3",
  },
  matchinputs: {
    label: "Mirror · 随输入数量",
    summary: "动态输入 → matchInputs；2 个输入得到 2 个输出",
    source: "def Mirror(*inputs):\n    return [x for x in inputs]",
    inputs: ["B, N", "M"],
    ports: { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "matchInputs" } },
    previewOutputCount: "2",
  },
  zeroin: {
    label: "ZeroIn · 零输入",
    summary: "0 行输入也可预览的新建形状",
    source: "def ZeroIn(*inputs):\n    return (input_count + 1, 3)",
    inputs: [],
    ports: { inputs: { mode: "dynamic", min: 0, max: null }, outputs: { mode: "fixed", count: 1 } },
    previewOutputCount: "1",
  },
  splitpair: {
    label: "SplitPair · 固定多输出",
    summary: "动态输入 → fixed 2 输出；列表两项即两个输出",
    source: "def SplitPair(*inputs):\n    return [inputs[0], inputs[0] + (1,)]",
    inputs: ["B, N"],
    ports: { inputs: { mode: "dynamic", min: 1, max: null }, outputs: { mode: "fixed", count: 2 } },
    previewOutputCount: "2",
  },
};

// --- DOM controller --------------------------------------------------------

const PORT_DEFAULTS = {
  enabled: false,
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
};

const FIELD_KEYS = [
  "inputs-fixed", "inputs-dynamic",
  "outputs-fixed", "outputs-dynamic", "outputs-param",
];

function hintForInputs(raw, enabled) {
  if (!enabled) {
    return "未启用：输入数量沿用旧规则——函数声明 1–8 个位置形参，按形参数量推导输入。";
  }
  if (raw.inputsMode === "fixed") {
    const count = raw.inputsCount.trim();
    if (count === "0") {
      return "fixed 0：函数写成 def Name():（无位置形参）；预览时须移除全部输入行，用例行数必须等于 0。";
    }
    if (/^\d+$/.test(count)) {
      return "fixed " + count + "：函数须声明 " + count + " 个位置形参（例如 def Name(x, y):）；预览用例行数必须等于 " + count + "，不匹配会报错而不会截断。";
    }
    return "fixed：固定输入数量（0–8）须与函数位置形参数量一致；预览用例行数必须等于 count。";
  }
  if (raw.inputsMode === "dynamic") {
    const low = raw.inputsMin.trim() || "1";
    const high = raw.inputsMax.trim() || "64（安全上限）";
    const zero = raw.inputsMin.trim() === "0" ? "，min=0 时允许 0 个输入" : "";
    return "dynamic：函数只能有一个 *inputs 形参，例如 def Name(*inputs):；可用 len(inputs)、inputs[i]、range 与 sum(x[1] for x in inputs)。允许输入数量 " + low + "–" + high + zero + "。";
  }
  return "请选择输入模式。";
}

function hintForOutputs(raw, enabled) {
  if (!enabled) {
    return "未启用：返回一个 shape 元组代表 1 个输出（旧模式保持不变）。";
  }
  if (raw.outputsMode === "fixed") {
    return "fixed：函数须返回 " + (raw.outputsCount.trim() || "count") + " 个输出；一个 shape 元组算 1 个，多输出须用显式列表 [x, y]（仅 1 项也用列表）。";
  }
  if (raw.outputsMode === "dynamic") {
    const low = raw.outputsMin.trim() || "1";
    const high = raw.outputsMax.trim() || "64（安全上限）";
    return "dynamic：函数用显式列表返回，例如 [x for _ in range(output_count)]；可读 input_count 与 output_count。允许输出 " + low + "–" + high + "；预览必须填写“动态输出数量”。";
  }
  if (raw.outputsMode === "matchInputs") {
    return "matchInputs：输出数量等于输入数量，实际至少 1 个输入；函数返回 [x for x in inputs]。inputs 为 fixed 0 或 dynamic max=0 时不可用。";
  }
  if (raw.outputsMode === "param") {
    return "param：输出数量取自已声明的正整数 int 实例参数（运行时 1–64）；函数用 [x for _ in range(output_count)] 生成。仅列出 type=int 且有效实例值为 1–64 的参数；无候选时请先在“参数定义”声明 int 并填正整数实例值。";
  }
  return "请选择输出模式。";
}

function summaryText(raw, enabled) {
  if (!enabled) {
    return "旧模式 · 不发送 ports";
  }
  const input = raw.inputsMode === "fixed"
    ? "fixed " + (raw.inputsCount.trim() || "?")
    : raw.inputsMode === "dynamic"
      ? "dynamic " + (raw.inputsMin.trim() || "1") + "–" + (raw.inputsMax.trim() || "64")
      : raw.inputsMode;
  const output = raw.outputsMode === "fixed"
    ? "fixed " + (raw.outputsCount.trim() || "?")
    : raw.outputsMode === "dynamic"
      ? "dynamic " + (raw.outputsMin.trim() || "1") + "–" + (raw.outputsMax.trim() || "64")
      : raw.outputsMode === "param"
        ? "param " + (raw.outputsParam.trim() || "（未选）")
        : raw.outputsMode === "matchInputs" ? "matchInputs" : raw.outputsMode;
  return "输入 " + input + " · 输出 " + output;
}

export function createDynamicRegister(options = {}) {
  const dialog = options.dialog || null;
  const readParamContext = typeof options.readParamContext === "function"
    ? options.readParamContext
    : () => ({});
  const onChange = typeof options.onChange === "function" ? options.onChange : () => {};
  const q = (selector) => (dialog && typeof dialog.querySelector === "function" ? dialog.querySelector(selector) : null);
  const el = {
    ports: q("#op-ports"),
    registrationSlot: q("#op-registration-slot"),
    summary: q("#op-ports-summary-text"),
    enabled: q("#op-ports-enabled"),
    portsHint: q("#op-ports-hint"),
    inputsMode: q("#op-inputs-mode"),
    inputsCount: q("#op-inputs-count"),
    inputsMin: q("#op-inputs-min"),
    inputsMax: q("#op-inputs-max"),
    inputsHint: q("#op-inputs-hint"),
    outputsMode: q("#op-outputs-mode"),
    outputsCount: q("#op-outputs-count"),
    outputsMin: q("#op-outputs-min"),
    outputsMax: q("#op-outputs-max"),
    outputsParam: q("#op-outputs-param"),
    outputsHint: q("#op-outputs-hint"),
    portError: q("#op-ports-error"),
    previewOutputCount: q("#op-output-count"),
    previewOutputCountLabel: q("#op-output-count-label"),
    previewResult: q("#op-preview-result"),
  };
  const fields = {};
  for (const key of FIELD_KEYS) {
    fields[key] = q("[data-port-field=\"" + key + "\"]");
  }
  const state = { busy: false };

  function doc() {
    return (el.previewResult && el.previewResult.ownerDocument) || dialog && dialog.ownerDocument || document;
  }

  function contextFromRegistration(registration) {
    if (registration && typeof registration === "object") {
      const paramDefs = isRecord(registration.paramDefs) ? registration.paramDefs : {};
      const params = isRecord(registration.params) ? registration.params : {};
      return { paramDefs, params, eligibleParams: eligibleOutputParams(paramDefs, params) };
    }
    return readContext();
  }

  function readContext() {
    let context = null;
    try {
      context = readParamContext();
    } catch {
      context = null;
    }
    const raw = isRecord(context) ? context : {};
    const paramDefs = isRecord(raw.paramDefs) ? raw.paramDefs : {};
    const params = isRecord(raw.params) ? raw.params : {};
    return { paramDefs, params, eligibleParams: eligibleOutputParams(paramDefs, params) };
  }

  function refreshParamOptions(context) {
    if (!el.outputsParam) {
      return context.eligibleParams;
    }
    const eligible = context.eligibleParams;
    const previous = el.outputsParam.value || "";
    const documentRef = doc();
    const nodes = [];
    const addOption = (value, label) => {
      const option = documentRef.createElement("option");
      option.value = value;
      option.textContent = label;
      nodes.push(option);
    };
    if (eligible.length === 0) {
      addOption("", "（无可用参数：请先声明 int 参数并填 1–64 的正整数实例值）");
    } else {
      addOption("", "请选择已声明的正整数参数");
      for (const name of eligible) {
        addOption(name, name + "（int）");
      }
    }
    if (previous !== "" && !eligible.includes(previous)) {
      addOption(previous, previous + "（当前不可用：需变更参数定义或实例值）");
    }
    el.outputsParam.replaceChildren(...nodes);
    el.outputsParam.value = previous;
    return eligible;
  }

  function readRaw() {
    return {
      enabled: Boolean(el.enabled && el.enabled.checked),
      inputsMode: el.inputsMode ? el.inputsMode.value : PORT_DEFAULTS.inputsMode,
      inputsCount: el.inputsCount ? el.inputsCount.value : PORT_DEFAULTS.inputsCount,
      inputsMin: el.inputsMin ? el.inputsMin.value : PORT_DEFAULTS.inputsMin,
      inputsMax: el.inputsMax ? el.inputsMax.value : PORT_DEFAULTS.inputsMax,
      outputsMode: el.outputsMode ? el.outputsMode.value : PORT_DEFAULTS.outputsMode,
      outputsCount: el.outputsCount ? el.outputsCount.value : PORT_DEFAULTS.outputsCount,
      outputsMin: el.outputsMin ? el.outputsMin.value : PORT_DEFAULTS.outputsMin,
      outputsMax: el.outputsMax ? el.outputsMax.value : PORT_DEFAULTS.outputsMax,
      outputsParam: el.outputsParam ? el.outputsParam.value : PORT_DEFAULTS.outputsParam,
      previewOutputCount: el.previewOutputCount ? el.previewOutputCount.value : PORT_DEFAULTS.previewOutputCount,
    };
  }

  function clearPortError() {
    if (!el.portError) {
      return;
    }
    el.portError.hidden = true;
    el.portError.textContent = "";
  }

  function showPortError(errors) {
    if (!el.portError) {
      return;
    }
    if (Array.isArray(errors) && errors.length > 0) {
      el.portError.hidden = false;
      el.portError.textContent = errors.map((item) => item.message).join("；");
    } else {
      clearPortError();
    }
  }

  function clearPreview() {
    if (!el.previewResult) {
      return;
    }
    el.previewResult.replaceChildren();
    delete el.previewResult.dataset.outputs;
    delete el.previewResult.dataset.outputCount;
    el.previewResult.textContent = "";
  }

  function showPreview(payload) {
    if (!el.previewResult) {
      return false;
    }
    const outputs = payload && Array.isArray(payload.outputs) ? payload.outputs : null;
    if (!outputs) {
      return false;
    }
    const documentRef = doc();
    const nodes = [];
    const label = documentRef.createElement("span");
    label.className = "op-preview-outputs-label";
    label.textContent = outputs.length === 0 ? "输出形状（共 0 个）" : "输出形状（共 " + outputs.length + " 个）：";
    nodes.push(label);
    outputs.forEach((shape, index) => {
      const item = documentRef.createElement("span");
      item.className = "op-preview-output";
      item.dataset.outputIndex = String(index);
      item.textContent = formatOneShape(shape);
      nodes.push(item);
      if (index < outputs.length - 1) {
        nodes.push(documentRef.createTextNode("；"));
      }
    });
    el.previewResult.replaceChildren(...nodes);
    el.previewResult.dataset.outputs = JSON.stringify(outputs);
    el.previewResult.dataset.outputCount = String(outputs.length);
    return true;
  }

  function sync() {
    const enabled = Boolean(el.enabled && el.enabled.checked);
    const raw = readRaw();
    const busy = state.busy;
    if (el.enabled) {
      el.enabled.disabled = busy;
    }
    if (el.summary) {
      el.summary.textContent = summaryText(raw, enabled);
    }
    if (el.portsHint) {
      el.portsHint.textContent = enabled
        ? "已启用：下面配置会作为 ports 随预览和注册提交；实际数量须符合所选模式，超界或数量不配会报错，不会截断。"
        : "未启用（默认旧模式）：输入数量由函数位置形参推导，返回一个 shape 元组即 1 个输出；预览和注册不会发送 ports。";
    }
    if (el.inputsHint) {
      el.inputsHint.textContent = hintForInputs(raw, enabled);
    }
    if (el.outputsHint) {
      el.outputsHint.textContent = hintForOutputs(raw, enabled);
    }
    const show = {
      "inputs-fixed": enabled && raw.inputsMode === "fixed",
      "inputs-dynamic": enabled && raw.inputsMode === "dynamic",
      "outputs-fixed": enabled && raw.outputsMode === "fixed",
      "outputs-dynamic": enabled && raw.outputsMode === "dynamic",
      "outputs-param": enabled && raw.outputsMode === "param",
    };
    for (const key of FIELD_KEYS) {
      if (fields[key]) {
        fields[key].hidden = !show[key];
      }
    }
    const disable = (control, disabled) => {
      if (control) {
        control.disabled = Boolean(disabled);
      }
    };
    const off = !enabled;
    disable(el.inputsMode, busy || off);
    disable(el.inputsCount, busy || off || raw.inputsMode !== "fixed");
    disable(el.inputsMin, busy || off || raw.inputsMode !== "dynamic");
    disable(el.inputsMax, busy || off || raw.inputsMode !== "dynamic");
    disable(el.outputsMode, busy || off);
    disable(el.outputsCount, busy || off || raw.outputsMode !== "fixed");
    disable(el.outputsMin, busy || off || raw.outputsMode !== "dynamic");
    disable(el.outputsMax, busy || off || raw.outputsMode !== "dynamic");
    disable(el.outputsParam, busy || off || raw.outputsMode !== "param");
    const showOutputCount = enabled && raw.outputsMode === "dynamic";
    if (el.previewOutputCountLabel) {
      el.previewOutputCountLabel.hidden = !showOutputCount;
    }
    disable(el.previewOutputCount, busy || !showOutputCount);
  }

  function notifyChange() {
    clearPortError();
    sync();
    try {
      onChange();
    } catch {
      // A UI refresh failure must not swallow the dialog event.
    }
  }

  function handleEdit(event) {
    const target = event && event.target ? event.target : null;
    const inSlot = el.registrationSlot && target
      && typeof el.registrationSlot.contains === "function"
      && el.registrationSlot.contains(target);
    if (inSlot) {
      const context = readContext();
      refreshParamOptions(context);
    }
    notifyChange();
  }

  if (dialog && typeof dialog.addEventListener === "function") {
    dialog.addEventListener("input", handleEdit);
    dialog.addEventListener("change", handleEdit);
  }

  function reset() {
    state.busy = false;
    if (el.enabled) {
      el.enabled.checked = PORT_DEFAULTS.enabled;
    }
    if (el.ports) {
      el.ports.open = false;
    }
    const put = (control, value) => {
      if (control) {
        control.value = value;
      }
    };
    put(el.inputsMode, PORT_DEFAULTS.inputsMode);
    put(el.inputsCount, PORT_DEFAULTS.inputsCount);
    put(el.inputsMin, PORT_DEFAULTS.inputsMin);
    put(el.inputsMax, PORT_DEFAULTS.inputsMax);
    put(el.outputsMode, PORT_DEFAULTS.outputsMode);
    put(el.outputsCount, PORT_DEFAULTS.outputsCount);
    put(el.outputsMin, PORT_DEFAULTS.outputsMin);
    put(el.outputsMax, PORT_DEFAULTS.outputsMax);
    put(el.previewOutputCount, PORT_DEFAULTS.previewOutputCount);
    if (el.outputsParam) {
      el.outputsParam.value = "";
    }
    refreshParamOptions(readContext());
    clearPortError();
    clearPreview();
    notifyChange();
  }

  function refresh() {
    refreshParamOptions(readContext());
    sync();
  }

  function setBusy(busy) {
    state.busy = Boolean(busy);
    sync();
  }

  function applyExample(example) {
    if (!example || typeof example !== "object") {
      return false;
    }
    if (!example.ports) {
      reset();
      return true;
    }
    const ports = example.ports;
    const input = isRecord(ports.inputs) ? ports.inputs : {};
    const output = isRecord(ports.outputs) ? ports.outputs : {};
    if (el.enabled) {
      el.enabled.checked = true;
    }
    if (el.ports) {
      el.ports.open = true;
    }
    const put = (control, value) => {
      if (control) {
        control.value = String(value);
      }
    };
    put(el.inputsMode, input.mode || "dynamic");
    put(el.inputsCount, input.count === undefined ? "1" : input.count);
    put(el.inputsMin, input.min === undefined ? "1" : input.min);
    put(el.inputsMax, input.max === undefined || input.max === null ? "" : input.max);
    put(el.outputsMode, output.mode || "dynamic");
    put(el.outputsCount, output.count === undefined ? "1" : output.count);
    put(el.outputsMin, output.min === undefined ? "1" : output.min);
    put(el.outputsMax, output.max === undefined || output.max === null ? "" : output.max);
    put(el.previewOutputCount, example.previewOutputCount === undefined ? "2" : example.previewOutputCount);
    const paramName = output.mode === "param" && typeof output.name === "string" ? output.name : "";
    refreshParamOptions(readContext());
    if (el.outputsParam) {
      if (paramName !== "" && ![...el.outputsParam.options].some((option) => option.value === paramName)) {
        const option = doc().createElement("option");
        option.value = paramName;
        option.textContent = paramName + "（示例参数，需先声明为 int）";
        el.outputsParam.append(option);
      }
      el.outputsParam.value = paramName;
    }
    clearPortError();
    clearPreview();
    sync();
    try {
      onChange();
    } catch {
      // see notifyChange
    }
    return true;
  }

  function plan(registration, context = {}) {
    const resolved = contextFromRegistration(registration);
    refreshParamOptions(resolved);
    const result = buildPortRequest(readRaw(), {
      eligibleParams: resolved.eligibleParams,
      inputCount: context.inputCount,
      forPreview: context.forPreview === true,
    });
    showPortError(result.errors);
    sync();
    return result;
  }

  function isEnabled() {
    return Boolean(el.enabled && el.enabled.checked);
  }

  function maxInputRows() {
    return isEnabled() ? HARD_PORT_LIMIT : FIXED_INPUT_LIMIT;
  }

  function example(key) {
    return own(DYNAMIC_EXAMPLES, key) ? DYNAMIC_EXAMPLES[key] : null;
  }

  return {
    readRaw, readContext, refreshParamOptions, refresh, reset, setBusy, sync,
    plan, showPortError, clearPortError, showPreview, clearPreview,
    applyExample, example, isEnabled, maxInputRows,
  };
}
