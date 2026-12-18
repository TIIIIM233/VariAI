// Dynamic port-count rules for catalog entries with a `ports` metadata dict.
//
// Legacy operators (no `ports`) keep the old behavior: this module never
// invents limits for them. For the four new output modes and the two input
// modes it explains whether an instance is valid, which side still needs a
// port, and why the next append/remove is not allowed. It never edits the
// document and never truncates a list: over-limit counts are reported so the
// caller can keep the concrete ports and show the user what to fix.

import { getScope, isSubgraph } from "./doc.mjs";

/** Safety hard cap per side even when a business max is null. */
export const PORT_HARD_LIMIT = 64;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return value === null || value === undefined ? "" : String(value);
}

/** Resolve the parameter values visible in a scope (direct-parent references included). */
export function resolveScopeParams(doc, path) {
  const segments = Array.isArray(path) ? path : [];
  const chain = [doc];
  let current = doc;
  for (const segment of segments) {
    if (!isObject(current) || !isObject(current.modules) || !Object.hasOwn(current.modules, segment)) {
      return { ok: false, error: `作用域不存在: ${segments.join(".")}` };
    }
    current = current.modules[segment];
    chain.push(current);
  }
  let parent = {};
  for (const scope of chain) {
    if (!isObject(scope)) {
      return { ok: false, error: "作用域结构不合法" };
    }
    const defs = scope.paramDefs;
    if (!isObject(defs) || Object.keys(defs).length === 0) {
      if (scope.params !== undefined && !isObject(scope.params)) {
        return { ok: false, error: "作用域 params 必须是对象" };
      }
      parent = {};
      continue;
    }
    const values = scope.params === undefined ? {} : scope.params;
    if (!isObject(values)) {
      return { ok: false, error: "作用域 params 必须是对象" };
    }
    const resolved = {};
    for (const name of Object.keys(defs)) {
      const definition = defs[name];
      if (!isObject(definition)) {
        return { ok: false, error: `参数 ${name} 的定义不合法` };
      }
      let raw;
      if (Object.hasOwn(values, name)) {
        raw = values[name];
      } else if (Object.hasOwn(definition, "default") && definition.default !== undefined) {
        raw = definition.default;
      } else {
        return { ok: false, error: `参数 ${name} 缺少取值` };
      }
      if (isObject(raw)) {
        const keys = Object.keys(raw);
        if (keys.length !== 1 || !Object.hasOwn(raw, "$param")
            || typeof raw.$param !== "string" || raw.$param.trim() === "") {
          return { ok: false, error: `参数 ${name} 的引用不合法` };
        }
        if (!Object.hasOwn(parent, raw.$param)) {
          return { ok: false, error: `参数 ${name} 引用的 ${raw.$param} 不存在于直接上级作用域` };
        }
        if (parent[raw.$param] === null) {
          return { ok: false, error: `参数 ${name} 引用的 ${raw.$param} 不能为 null` };
        }
        resolved[name] = parent[raw.$param];
      } else {
        if (raw === null) {
          return { ok: false, error: `参数 ${name} 不能为 null` };
        }
        resolved[name] = raw;
      }
    }
    parent = resolved;
  }
  return { ok: true, params: parent };
}

/** Resolve the positive integer output-count parameter for one instance. */
function resolveOutputParam(node, entry, name, scope) {
  const defs = isObject(entry && entry.paramDefs) ? entry.paramDefs : {};
  const definition = Object.hasOwn(defs, name) ? defs[name] : null;
  if (!isObject(definition) || definition.type !== "int") {
    return { ok: false, error: `输出数量来源参数 ${name} 必须是已声明的 int 参数` };
  }
  const values = isObject(node.params) ? node.params : {};
  let raw;
  if (Object.hasOwn(values, name)) {
    raw = values[name];
  } else if (Object.hasOwn(definition, "default") && definition.default !== undefined) {
    raw = definition.default;
  } else {
    return { ok: false, error: `缺少参数值 ${name}，无法确定输出数量` };
  }
  if (isObject(raw)) {
    const keys = Object.keys(raw);
    if (keys.length !== 1 || !Object.hasOwn(raw, "$param")
        || typeof raw.$param !== "string" || raw.$param.trim() === "") {
      return { ok: false, error: `参数 ${name} 的引用不合法` };
    }
    if (!scope.ok) {
      return { ok: false, error: `无法解析参数 ${name} 引用的上级参数：${scope.error || ""}` };
    }
    if (!Object.hasOwn(scope.params, raw.$param)) {
      return { ok: false, error: `参数 ${name} 引用的 ${raw.$param} 不存在于直接上级作用域` };
    }
    raw = scope.params[raw.$param];
  }
  if (raw === null || raw === undefined) {
    return { ok: false, error: `参数 ${name} 不能为 null，无法确定输出数量` };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return { ok: false, error: `参数 ${name} 必须是严格整数，无法确定输出数量` };
  }
  if (raw < 1 || raw > PORT_HARD_LIMIT) {
    return { ok: false, error: `参数 ${name}=${raw} 决定输出数量，必须在 1..64 之间` };
  }
  return { ok: true, value: raw };
}

function appendReasonFor(count, limit, kind, hard) {
  const label = kind === "inputs" ? "输入" : "输出";
  if (count > limit) {
    return `当前已有 ${count} 个${label}端口，超过${hard ? "安全上限" : "上限"} ${limit}，请先移除多出的端口`;
  }
  return hard
    ? `${label}端口已达安全上限 ${limit} 个，不能继续追加`
    : `${label}端口最多 ${limit} 个，已达上限，不能继续追加`;
}

function removeReasonFor(count, min, kind, matchInputs) {
  const label = kind === "inputs" ? "输入" : "输出";
  if (count <= 0) {
    return `当前没有可移除的${label}端口`;
  }
  if (matchInputs) {
    return `matchInputs 至少需要 1 个${label}端口，不能移除`;
  }
  return `${label}端口至少需要 ${min} 个，当前 ${count} 个，不能移除`;
}

function fixedInputSide(spec, count) {
  const target = spec.count;
  if (!Number.isInteger(target) || target < 0 || target > 8) {
    const message = "fixed 输入数量必须是 0..8 的整数";
    return { mode: "fixed", count, spec, issue: message, issueCode: "port", pending: true, blocked: true,
      appendAllowed: false, appendReason: message, removeAllowed: false, removeReason: message };
  }
  let issue = null;
  if (count < target) {
    issue = `固定需要 ${target} 个输入端口（当前 ${count} 个），还需追加 ${target - count} 个输入端口`;
  } else if (count > target) {
    issue = `固定为 ${target} 个输入端口（当前 ${count} 个），请移除多出的 ${count - target} 个输入端口`;
  }
  const appendAllowed = count < target;
  const removeAllowed = count > target;
  let appendReason = "";
  let removeReason = "";
  if (!appendAllowed) {
    appendReason = count === target
      ? `固定为 ${target} 个输入端口，不能继续追加`
      : `当前已有 ${count} 个输入端口，超过固定值 ${target}，请先移除多出的端口`;
  }
  if (!removeAllowed) {
    removeReason = count === target
      ? `固定为 ${target} 个输入端口，不能移除`
      : `固定需要 ${target} 个输入端口，当前 ${count} 个，不能继续移除`;
  }
  return { mode: "fixed", count, spec, issue, issueCode: issue ? "count" : null,
    ...(issue ? { pending: true } : {}), appendAllowed, appendReason, removeAllowed, removeReason };
}

function dynamicInputSide(spec, count, matchInputs) {
  const min = Number.isInteger(spec.min) ? spec.min : 1;
  const hard = spec.max === null || spec.max === undefined;
  const max = hard ? PORT_HARD_LIMIT : Math.min(Number(spec.max), PORT_HARD_LIMIT);
  const floor = matchInputs ? Math.max(min, 1) : min;
  let issue = null;
  let issueCode = null;
  let blocked = false;
  if (!Number.isInteger(min) || min < 0 || !Number.isFinite(max) || max < floor || max < 0) {
    const message = "动态输入的下限或上限不合法";
    return { mode: "dynamic", count, spec, issue: message, issueCode: "port", pending: true, blocked: true,
      appendAllowed: false, appendReason: message, removeAllowed: false, removeReason: message };
  }
  if (count < floor) {
    issueCode = "count";
    issue = matchInputs && floor === 1
      ? `matchInputs 至少需要 1 个输入端口（当前 ${count} 个），请追加输入端口`
      : `动态输入至少需要 ${floor} 个输入端口（当前 ${count} 个），还需追加 ${floor - count} 个输入端口`;
  } else if (count > max) {
    issueCode = "limit";
    issue = hard
      ? `输入端口最多 ${max} 个（安全上限，当前 ${count} 个），请移除多出的 ${count - max} 个输入端口`
      : `输入端口最多 ${max} 个（当前 ${count} 个），请移除多出的 ${count - max} 个输入端口`;
  }
  const appendAllowed = count < max;
  const removeAllowed = count > floor;
  const appendReason = appendAllowed ? "" : appendReasonFor(count, max, "inputs", hard);
  const removeReason = removeAllowed ? "" : removeReasonFor(count, floor, "inputs", matchInputs);
  return { mode: "dynamic", count, spec, issue, issueCode,
    ...(issue ? { pending: true, ...(blocked ? { blocked: true } : {}) } : {}),
    appendAllowed, appendReason, removeAllowed, removeReason };
}

function fixedOutputSide(spec, count) {
  const target = spec.count;
  if (!Number.isInteger(target) || target < 1 || target > PORT_HARD_LIMIT) {
    const message = "fixed 输出数量必须是 1..64 的整数";
    return { mode: "fixed", count, spec, issue: message, issueCode: "port", pending: true, blocked: true,
      appendAllowed: false, appendReason: message, removeAllowed: false, removeReason: message };
  }
  let issue = null;
  if (count < target) {
    issue = `固定需要 ${target} 个输出端口（当前 ${count} 个），还需追加 ${target - count} 个输出端口`;
  } else if (count > target) {
    issue = `固定为 ${target} 个输出端口（当前 ${count} 个），请移除多出的 ${count - target} 个输出端口`;
  }
  const appendAllowed = count < target;
  const removeAllowed = count > target;
  const appendReason = appendAllowed ? "" : (count === target
    ? `输出端口已固定为 ${target} 个，不能继续追加`
    : `当前已有 ${count} 个输出端口，超过固定值 ${target}，请先移除多出的端口`);
  const removeReason = removeAllowed ? "" : (count === target
    ? `输出端口已固定为 ${target} 个，不能移除`
    : `固定需要 ${target} 个输出端口，当前 ${count} 个，不能继续移除`);
  return { mode: "fixed", count, spec, issue, issueCode: issue ? "count" : null,
    ...(issue ? { pending: true } : {}), appendAllowed, appendReason, removeAllowed, removeReason };
}

function dynamicOutputSide(spec, count) {
  const min = Number.isInteger(spec.min) ? spec.min : 1;
  const hard = spec.max === null || spec.max === undefined;
  const max = hard ? PORT_HARD_LIMIT : Math.min(Number(spec.max), PORT_HARD_LIMIT);
  let issue = null;
  let issueCode = null;
  let blocked = false;
  if (!Number.isInteger(min) || min < 1 || min > PORT_HARD_LIMIT || !Number.isFinite(max) || max < min) {
    const message = "动态输出的下限或上限不合法";
    return { mode: "dynamic", count, spec, issue: message, issueCode: "port", pending: true, blocked: true,
      appendAllowed: false, appendReason: message, removeAllowed: false, removeReason: message };
  }
  if (count < min) {
    issueCode = "count";
    issue = `动态输出至少需要 ${min} 个输出端口（当前 ${count} 个），还需追加 ${min - count} 个输出端口`;
  } else if (count > max) {
    issueCode = "limit";
    issue = hard
      ? `输出端口最多 ${max} 个（安全上限，当前 ${count} 个），请移除多出的 ${count - max} 个输出端口`
      : `输出端口最多 ${max} 个（当前 ${count} 个），请移除多出的 ${count - max} 个输出端口`;
  }
  const appendAllowed = count < max;
  const removeAllowed = count > min;
  const appendReason = appendAllowed ? "" : appendReasonFor(count, max, "outputs", hard);
  const removeReason = removeAllowed ? "" : removeReasonFor(count, min, "outputs", false);
  return { mode: "dynamic", count, spec, issue, issueCode,
    ...(issue ? { pending: true, ...(blocked ? { blocked: true } : {}) } : {}),
    appendAllowed, appendReason, removeAllowed, removeReason };
}

function paramOutputSide(spec, count, node, entry, scope) {
  const name = text(spec.name);
  const resolved = resolveOutputParam(node, entry, name, scope);
  if (!resolved.ok) {
    return { mode: "param", count, spec, issue: resolved.error, issueCode: "param", pending: true, blocked: true,
      appendAllowed: false, appendReason: resolved.error, removeAllowed: false, removeReason: resolved.error,
      target: null, param: name };
  }
  const target = resolved.value;
  let issue = null;
  if (count < target) {
    issue = `参数 ${name}=${target}，需要 ${target} 个输出端口（当前 ${count} 个），还需追加 ${target - count} 个输出端口`;
  } else if (count > target) {
    issue = `参数 ${name}=${target}，需要 ${target} 个输出端口（当前 ${count} 个），请移除多出的 ${count - target} 个输出端口`;
  }
  const appendAllowed = count < target;
  const removeAllowed = count > target;
  let appendReason = "";
  if (!appendAllowed) {
    appendReason = count === target
      ? `输出数量由参数 ${name}=${target} 决定，不能继续追加；请先把参数 ${name} 调大`
      : `当前输出 ${count} 个，多于参数 ${name}=${target}，请先移除多出的 ${count - target} 个输出端口`;
  }
  let removeReason = "";
  if (!removeAllowed) {
    removeReason = count === target
      ? `输出数量由参数 ${name}=${target} 决定，不能移除；请先把参数 ${name} 调小`
      : `当前输出 ${count} 个，少于参数 ${name}=${target}，请先追加缺少的 ${target - count} 个输出端口`;
  }
  return { mode: "param", count, spec, issue, issueCode: issue ? "count" : null,
    ...(issue ? { pending: true } : {}), appendAllowed, appendReason, removeAllowed, removeReason, target,
    param: name };
}

function matchOutputSide(spec, count, inputSide, inputSpec) {
  const inputMode = inputSpec.mode;
  const actualInputs = inputSide.count;
  let blocked = false;
  let issue = null;
  let appendAllowed;
  let removeAllowed;
  let appendReason = "";
  let removeReason = "";
  const label = "matchInputs";
  if (inputMode === "fixed") {
    const fixed = inputSpec.count;
    if (!Number.isInteger(fixed) || fixed < 1 || fixed > 8) {
      const message = "matchInputs 需要至少 1 个输入端口，固定输入数量 0 无法匹配输出";
      return { mode: "matchInputs", count, spec, issue: message, issueCode: "port", pending: true, blocked: true,
        appendAllowed: false, appendReason: message, removeAllowed: false, removeReason: message };
    }
    if (count !== fixed) {
      issue = count < fixed
        ? `matchInputs 需要输出数量等于输入数量（固定 ${fixed} 个输入，当前 ${count} 个输出），请追加 ${fixed - count} 个输出端口`
        : `matchInputs 需要输出数量等于输入数量（固定 ${fixed} 个输入，当前 ${count} 个输出），请移除多出的 ${count - fixed} 个输出端口`;
    }
    appendAllowed = count < fixed;
    removeAllowed = count > fixed;
    if (!appendAllowed) {
      appendReason = count === fixed
        ? `matchInputs：输入端口固定为 ${fixed} 个，输出数量必须相同，不能继续追加`
        : `matchInputs：当前输出 ${count} 个，多于固定输入 ${fixed} 个，请先移除多出的输出端口`;
    }
    if (!removeAllowed) {
      removeReason = count === fixed
        ? `matchInputs：输入端口固定为 ${fixed} 个，输出数量必须相同，不能移除`
        : `matchInputs：当前输出 ${count} 个，少于固定输入 ${fixed} 个，请先追加缺少的输出端口`;
    }
    return { mode: "matchInputs", count, spec, issue, issueCode: issue ? "match" : null,
      ...(issue ? { pending: true } : {}), appendAllowed, appendReason, removeAllowed, removeReason,
      blocked };
  }
  // Dynamic inputs: outputs may be any count 1..min(64, input max), and the
  // mismatch is repaired by changing either side. The final state still must
  // have at least one input and the same number of outputs.
  const inputMin = Number.isInteger(inputSpec.min) ? inputSpec.min : 1;
  const inputHard = inputSpec.max === null || inputSpec.max === undefined;
  const inputMax = inputHard ? PORT_HARD_LIMIT : Math.min(Number(inputSpec.max), PORT_HARD_LIMIT);
  if (!Number.isFinite(inputMax) || inputMax < 1 || inputMin > inputMax) {
    const message = "matchInputs 需要输入上限至少为 1 且不低于下限";
    return { mode: "matchInputs", count, spec, issue: message, issueCode: "port", pending: true, blocked: true,
      appendAllowed: false, appendReason: message, removeAllowed: false, removeReason: message };
  }
  if (actualInputs >= 1 && count !== actualInputs) {
    issue = count < actualInputs
      ? `matchInputs 需要输出数量等于输入数量（${actualInputs} 个输入，当前 ${count} 个输出），请追加 ${actualInputs - count} 个输出端口，或移除 ${actualInputs - count} 个输入端口`
      : `matchInputs 需要输出数量等于输入数量（${actualInputs} 个输入，当前 ${count} 个输出），请移除多出的 ${count - actualInputs} 个输出端口，或追加 ${count - actualInputs} 个输入端口`;
  }
  appendAllowed = count < inputMax;
  removeAllowed = count > 1;
  if (!appendAllowed) {
    appendReason = count >= inputMax
      ? `matchInputs 的输出上限为 ${inputMax}（跟随动态输入上限），已达上限，不能继续追加`
      : "";
  }
  if (!removeAllowed) {
    removeReason = removeReasonFor(count, 1, "outputs", true);
  }
  return { mode: "matchInputs", count, spec, issue, issueCode: issue ? "match" : null,
    ...(issue ? { pending: true } : {}), appendAllowed, appendReason, removeAllowed, removeReason,
    blocked };
}

/**
 * Evaluate one leaf module against its operator's port metadata.
 *
 * Returns null for a missing/subgraph node. Entries without `ports` return a
 * legacy plan with every action allowed and no issues. New-mode plans carry
 * `inputs`/`outputs` sides ({count, issue, appendAllowed, appendReason,
 * removeAllowed, removeReason}), the ordered `issues`, and the convenience
 * booleans `ready`, `pending` and `blocked`. A pending plan is completable by
 * adding/removing ports; a blocked plan needs a different parameter value.
 */
export function portPlan(doc, path, name, entry) {
  const at = Array.isArray(path) ? path : [];
  let scope;
  try {
    scope = getScope(doc, at);
  } catch {
    return null;
  }
  if (!scope || !isObject(scope.modules) || !Object.hasOwn(scope.modules, name)) {
    return null;
  }
  const node = scope.modules[name];
  if (!node || typeof node !== "object" || isSubgraph(node)) {
    return null;
  }
  const inputs = Array.isArray(node.inputs) ? node.inputs : [];
  const outputs = Array.isArray(node.outputs) ? node.outputs : [];
  // Only a genuinely legacy entry (no `ports` key at all) keeps the old
  // unconstrained mode. An entry that opts into `ports` but gives null or
  // misses the inputs/outputs structure is malformed metadata, never a
  // permission to edit freely: it is blocked with a visible issue until fixed.
  const hasPortsKey = Boolean(entry) && typeof entry === "object" && Object.hasOwn(entry, "ports");
  if (!hasPortsKey) {
    return {
      constrained: false, ready: true, pending: false, blocked: false, issues: [], message: "",
      inputs: { mode: "legacy", count: inputs.length, appendAllowed: true, appendReason: "", removeAllowed: true, removeReason: "" },
      outputs: { mode: "legacy", count: outputs.length, appendAllowed: true, appendReason: "", removeAllowed: true, removeReason: "" },
    };
  }
  const ports = entry.ports;
  let structureError = "";
  if (!isObject(ports)) {
    structureError = "端口元数据不合法：ports 必须是包含 inputs 和 outputs 的对象";
  } else {
    const problems = [];
    if (!isObject(ports.inputs)) {
      problems.push("ports.inputs 必须是对象");
    }
    if (!isObject(ports.outputs)) {
      problems.push("ports.outputs 必须是对象");
    }
    if (problems.length > 0) {
      structureError = `端口元数据不合法：${problems.join("；")}`;
    }
  }
  if (structureError) {
    const blockedSide = (count) => ({
      mode: "invalid",
      count,
      spec: null,
      issue: structureError,
      issueCode: "port",
      pending: true,
      blocked: true,
      appendAllowed: false,
      appendReason: structureError,
      removeAllowed: false,
      removeReason: structureError,
    });
    return {
      constrained: true,
      ready: false,
      pending: true,
      blocked: true,
      issues: [{ side: "ports", code: "port", message: structureError }],
      message: structureError,
      inputs: blockedSide(inputs.length),
      outputs: blockedSide(outputs.length),
    };
  }
  const inputSpec = ports.inputs;
  const outputSpec = ports.outputs;
  const matchInputs = outputSpec.mode === "matchInputs";
  let inputSide;
  if (inputSpec.mode === "fixed") {
    inputSide = fixedInputSide(inputSpec, inputs.length);
  } else if (inputSpec.mode === "dynamic") {
    inputSide = dynamicInputSide(inputSpec, inputs.length, matchInputs);
  } else {
    const message = `未知的输入端口模式: ${text(inputSpec.mode)}`;
    inputSide = { mode: text(inputSpec.mode), count: inputs.length, spec: inputSpec, issue: message, issueCode: "port",
      pending: true, blocked: true, appendAllowed: false, appendReason: message, removeAllowed: false, removeReason: message };
  }
  let outputSide;
  if (outputSpec.mode === "fixed") {
    outputSide = fixedOutputSide(outputSpec, outputs.length);
  } else if (outputSpec.mode === "dynamic") {
    outputSide = dynamicOutputSide(outputSpec, outputs.length);
  } else if (outputSpec.mode === "matchInputs") {
    outputSide = matchOutputSide(outputSpec, outputs.length, inputSide, inputSpec);
  } else if (outputSpec.mode === "param") {
    const scopeParams = resolveScopeParams(doc, at);
    outputSide = paramOutputSide(outputSpec, outputs.length, node, entry, scopeParams);
  } else {
    const message = `未知的输出端口模式: ${text(outputSpec.mode)}`;
    outputSide = { mode: text(outputSpec.mode), count: outputs.length, spec: outputSpec, issue: message, issueCode: "port",
      pending: true, blocked: true, appendAllowed: false, appendReason: message, removeAllowed: false, removeReason: message };
  }
  // While matchInputs is halfway through a pair, only the two moves that
  // reduce the mismatch stay available: from (i > o) add an output or remove
  // an input; from (i < o) add an input or remove an output. At a valid pair
  // both sides may start adding or removing a pair. Fixed-input definitions
  // already decide their own side flags, so only relaxable flags are changed.
  if (matchInputs && inputSpec.mode === "dynamic" && !inputSide.blocked && !outputSide.blocked) {
    const inCount = inputSide.count;
    const outCount = outputSide.count;
    if (inCount > outCount) {
      if (inputSide.appendAllowed) {
        inputSide.appendAllowed = false;
        inputSide.appendReason = "matchInputs 当前输出少于输入：请先追加输出端口，或移除输入端口";
      }
      if (outputSide.removeAllowed) {
        outputSide.removeAllowed = false;
        outputSide.removeReason = "matchInputs 当前输出少于输入：请先追加输出端口，或移除输入端口";
      }
    } else if (inCount > 0 && outCount > inCount) {
      if (inputSide.removeAllowed) {
        inputSide.removeAllowed = false;
        inputSide.removeReason = "matchInputs 当前输入少于输出：请先追加输入端口，或移除输出端口";
      }
      if (outputSide.appendAllowed) {
        outputSide.appendAllowed = false;
        outputSide.appendReason = "matchInputs 当前输入少于输出：请先追加输入端口，或移除输出端口";
      }
    }
  }
  // A matchInputs operator can never have zero valid inputs even when its
  // dynamic input rules allow min=0: the output side already explains it.
  if (matchInputs && inputSpec.mode === "fixed" && inputSide.issue && inputSpec.count === 0) {
    inputSide.blocked = true;
  }
  const issues = [];
  if (inputSide.issue) issues.push({ side: "inputs", code: inputSide.issueCode || "port", message: inputSide.issue });
  if (outputSide.issue) issues.push({ side: "outputs", code: outputSide.issueCode || "port", message: outputSide.issue });
  const blocked = Boolean(inputSide.blocked || outputSide.blocked);
  const pending = issues.length > 0;
  const message = issues.map((item) => item.message).filter(Boolean).join("；");
  return {
    constrained: true,
    ready: pending === false,
    pending,
    blocked,
    issues,
    message,
    inputs: inputSide,
    outputs: outputSide,
  };
}

/** All leaf modules whose port plan currently has an issue (pending or blocked). */
export function collectPortIssues(doc, entryForOp) {
  const lookup = typeof entryForOp === "function"
    ? entryForOp
    : (op) => (entryForOp && Object.hasOwn(entryForOp, op) ? entryForOp[op] : null);
  const results = [];
  const visit = (scope, at) => {
    if (!isObject(scope) || !isObject(scope.modules)) return;
    for (const name of Object.keys(scope.modules)) {
      const node = scope.modules[name];
      if (!node || typeof node !== "object") continue;
      if (isSubgraph(node)) {
        visit(node, [...at, name]);
        continue;
      }
      const plan = portPlan(doc, at, name, lookup(node.op));
      if (plan && plan.issues.length > 0) {
        results.push({ path: [...at], name, key: JSON.stringify([...at, name]), plan });
      }
    }
  };
  visit(doc, []);
  return results;
}
