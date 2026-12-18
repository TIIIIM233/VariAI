import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  emptyDoc,
  addModule,
  addSubgraph,
  addVariable,
  getScope,
} from "../../src/vari_ai/app/static/doc.mjs";
import {
  PORT_HARD_LIMIT,
  collectPortIssues,
  portPlan,
  resolveScopeParams,
} from "../../src/vari_ai/app/static/dynamic-ports.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_SOURCE = readFileSync(
  path.join(HERE, "../../src/vari_ai/app/static/app.mjs"),
  "utf8",
);

const clone = (value) => JSON.parse(JSON.stringify(value));

/** A leaf module with `ports` metadata, rendered exactly as a catalog entry. */
function entry(ports, extra = {}) {
  return { op: extra.op || "Dyn", fields: [], ports, ...extra };
}

function docWith(module, option = {}) {
  const doc = emptyDoc();
  const count = option.vars || 8;
  for (let index = 0; index < count; index += 1) {
    addVariable(doc, [], `v${index}`, { dtype: "float32" });
  }
  addModule(doc, [], option.name || "m", option.op || "Dyn", module.inputs || [], module.outputs || [], module.fields || {});
  if (option.params) getScope(doc, []).modules[option.name || "m"].params = option.params;
  return doc;
}

function planOf(doc, portEntry, name = "m", at = []) {
  return portPlan(doc, at, name, portEntry);
}

function names(start, count) {
  return Array.from({ length: count }, (_, index) => `v${start + index}`);
}

test("legacy entries without ports keep the old unconstrained behavior", () => {
  const doc = docWith({ inputs: [], outputs: [] }, { op: "Add" });
  const plan = planOf(doc, { op: "Add", fields: [] });
  assert.equal(plan.constrained, false);
  assert.equal(plan.ready, true);
  assert.equal(plan.inputs.appendAllowed, true);
  assert.equal(plan.outputs.appendAllowed, true);
  assert.equal(plan.outputs.removeAllowed, true);
  assert.deepEqual(plan.issues, []);
});

test("entries opting into ports with malformed structure are blocked, not legacy", () => {
  const cases = [
    ["ports: null", { op: "Dyn", fields: [], ports: null }],
    ["ports: undefined (present key)", { op: "Dyn", fields: [], ports: undefined }],
    ["ports: array", { op: "Dyn", fields: [], ports: [] }],
    ["empty ports object", { op: "Dyn", fields: [], ports: {} }],
    ["ports: null sides", { op: "Dyn", fields: [], ports: { inputs: null, outputs: null } }],
    ["missing outputs", { op: "Dyn", fields: [], ports: { inputs: { mode: "dynamic", min: 1, max: null } } }],
    ["missing inputs", { op: "Dyn", fields: [], ports: { outputs: { mode: "dynamic", min: 1, max: null } } }],
    ["string inputs side", { op: "Dyn", fields: [], ports: { inputs: "dynamic", outputs: { mode: "dynamic", min: 1, max: null } } }],
  ];
  for (const [label, badEntry] of cases) {
    const doc = docWith({ inputs: ["v0", "v1"], outputs: ["v2"] }, { op: "Dyn" });
    const plan = planOf(doc, badEntry);
    assert.equal(plan.constrained, true, label + ": invalid ports must not fall back to legacy");
    assert.equal(plan.blocked, true, label + ": must be blocked");
    assert.equal(plan.ready, false, label + ": must not look ready");
    assert.equal(plan.pending, true, label + ": blocked plan still carries issues");
    assert.ok(plan.issues.length > 0, label + ": must expose an issue");
    assert.match(plan.message, /端口元数据不合法/, label + ": message explains malformed metadata");
    assert.match(plan.message, /ports/, label + ": message names the metadata");
    assert.equal(plan.inputs.appendAllowed, false, label + ": inputs append is not allowed");
    assert.equal(plan.inputs.removeAllowed, false, label + ": inputs remove is not allowed");
    assert.equal(plan.outputs.appendAllowed, false, label + ": outputs append is not allowed");
    assert.equal(plan.outputs.removeAllowed, false, label + ": outputs remove is not allowed");
    assert.match(plan.inputs.appendReason, /端口元数据不合法/, label + ": input append reason is visible");
    assert.match(plan.outputs.removeReason, /端口元数据不合法/, label + ": output remove reason is visible");
    assert.equal(plan.inputs.count, 2, label + ": reports the concrete input count");
    assert.equal(plan.outputs.count, 1, label + ": reports the concrete output count");
    assert.equal(getScope(doc, []).modules.m.inputs.length, 2, label + ": never truncates or mutates inputs");
    assert.equal(getScope(doc, []).modules.m.outputs.length, 1, label + ": never truncates or mutates outputs");
    // A malformed entry is reported by the global collector too, so staging
    // cannot silently treat the module as editable.
    const issues = collectPortIssues(doc, (op) => (op === "Dyn" ? badEntry : null));
    assert.equal(issues.length, 1, label + ": collectPortIssues must surface the blocked module");
    assert.equal(issues[0].name, "m", label);
    assert.equal(issues[0].plan.blocked, true, label);
  }
  // A genuinely legacy entry (or no catalog entry at all) still has no ports
  // metadata and keeps the old unconstrained mode.
  const legacyDoc = docWith({ inputs: ["v0"], outputs: ["v1"] }, { op: "Add" });
  for (const legacyEntry of [{ op: "Add", fields: [] }, null, undefined]) {
    const legacy = planOf(legacyDoc, legacyEntry);
    assert.equal(legacy.constrained, false);
    assert.equal(legacy.blocked, false);
    assert.equal(legacy.ready, true);
    assert.equal(legacy.inputs.appendAllowed, true);
    assert.equal(legacy.outputs.removeAllowed, true);
    assert.deepEqual(legacy.issues, []);
  }
  // A malformed ports value must not make an otherwise legacy entry look
  // unconstrained through a truthy/falsey shortcut.
  const ownNull = { op: "Add", fields: [], ports: null };
  assert.equal(Object.hasOwn(ownNull, "ports"), true);
  assert.equal(planOf(legacyDoc, ownNull).blocked, true);
  assert.equal(planOf(legacyDoc, { op: "Add", fields: [] }).constrained, false);
});

test("fixed inputs enforce an exact count in both directions, never clamping", () => {
  const spec = { inputs: { mode: "fixed", count: 2 }, outputs: { mode: "fixed", count: 1 } };
  const draft = planOf(docWith({ inputs: [], outputs: [] }), entry(spec));
  assert.equal(draft.pending, true);
  assert.equal(draft.inputs.appendAllowed, true);
  assert.equal(draft.inputs.removeAllowed, false);
  assert.match(draft.message, /固定需要 2 个输入/);
  const full = docWith({ inputs: names(0, 2), outputs: ["v4"] });
  const done = planOf(full, entry(spec));
  assert.equal(done.ready, true);
  assert.equal(done.inputs.appendAllowed, false);
  assert.equal(done.inputs.removeAllowed, false);
  assert.match(done.inputs.appendReason, /固定为 2 个输入端口/);
  assert.match(done.inputs.removeReason, /固定为 2 个输入端口/);
  assert.equal(done.outputs.appendAllowed, false);
  assert.equal(done.outputs.removeAllowed, false);
  const extra = docWith({ inputs: names(0, 3), outputs: ["v4"] });
  const over = planOf(extra, entry(spec));
  assert.equal(over.pending, true);
  assert.equal(over.inputs.removeAllowed, true);
  assert.equal(over.inputs.appendAllowed, false);
  assert.equal(getScope(extra, []).modules.m.inputs.length, 3, "planning never mutates or truncates");
});

test("dynamic ranges default min to 1, allow explicit zero, and cap at 64 without truncation", () => {
  const zeroIn = entry({ inputs: { mode: "dynamic", min: 0, max: null }, outputs: { mode: "dynamic", min: 1, max: null } });
  const start = planOf(docWith({ inputs: [], outputs: [] }), zeroIn);
  assert.equal(start.inputs.appendAllowed, true);
  assert.equal(start.inputs.removeAllowed, false);
  assert.equal(start.outputs.appendAllowed, true);
  assert.equal(start.outputs.removeAllowed, false);
  const one = planOf(docWith({ inputs: ["v0"], outputs: [] }), zeroIn);
  assert.equal(one.outputs.pending, true);
  assert.equal(one.inputs.pending, undefined);
  assert.equal(one.pending, true);
  const defaults = entry({ inputs: { mode: "dynamic", min: 0, max: 2 }, outputs: { mode: "dynamic", min: 1, max: 2 } });
  const full = planOf(docWith({ inputs: names(0, 2), outputs: names(2, 2) }), defaults);
  assert.equal(full.ready, true);
  assert.equal(full.inputs.appendAllowed, false);
  assert.match(full.inputs.appendReason, /最多 2 个/);
  assert.equal(full.outputs.appendAllowed, false);
  assert.equal(full.outputs.removeAllowed, true, "two outputs are above the dynamic min of 1");
  const hard = entry({ inputs: { mode: "dynamic", min: 0, max: null }, outputs: { mode: "dynamic", min: 1, max: null } });
  const atCap = docWith({ inputs: names(0, 64), outputs: ["v64"] }, { vars: 66 });
  const capPlan = planOf(atCap, hard);
  assert.equal(PORT_HARD_LIMIT, 64);
  assert.equal(capPlan.inputs.appendAllowed, false);
  assert.match(capPlan.inputs.appendReason, /64/);
  assert.equal(getScope(atCap, []).modules.m.inputs.length, 64);
  const pastCap = docWith({ inputs: names(0, 65), outputs: ["v65"] }, { vars: 67 });
  const pastPlan = planOf(pastCap, hard);
  assert.equal(pastPlan.pending, true);
  assert.match(pastPlan.inputs.issue, /64/);
  assert.equal(getScope(pastCap, []).modules.m.inputs.length, 65, "over-cap model is reported, not truncated");
});

test("matchInputs needs equal positive counts and reports the side to complete", () => {
  const spec = entry({ inputs: { mode: "dynamic", min: 0, max: null }, outputs: { mode: "matchInputs" } });
  const valid = docWith({ inputs: ["v0", "v1"], outputs: ["v2", "v3"] });
  assert.equal(planOf(valid, spec).ready, true);
  const oneSided = docWith({ inputs: ["v0", "v1", "v2"], outputs: ["v3", "v4"] });
  const half = planOf(oneSided, spec);
  assert.equal(half.pending, true);
  assert.equal(half.outputs.appendAllowed, true);
  assert.equal(half.inputs.removeAllowed, true);
  assert.match(half.message, /3 个输入/);
  assert.match(half.message, /2 个输出/);
  const matched = docWith({ inputs: ["v0", "v1", "v2"], outputs: ["v3", "v4", "v5"] });
  assert.equal(planOf(matched, spec).ready, true);
  const zero = planOf(docWith({ inputs: [], outputs: [] }), spec);
  assert.equal(zero.pending, true);
  assert.equal(zero.inputs.appendAllowed, true);
  assert.equal(zero.inputs.removeAllowed, false);
  assert.match(zero.message, /至少需要 1 个输入/);
  const zeroOne = planOf(docWith({ inputs: [], outputs: ["v0"] }), spec);
  assert.equal(zeroOne.inputs.appendAllowed, true);
  assert.equal(zeroOne.outputs.removeAllowed, false);
  assert.match(zeroOne.message, /至少需要 1 个输入/);
  const one = planOf(docWith({ inputs: ["v0"], outputs: ["v1"] }), spec);
  assert.equal(one.ready, true);
  assert.equal(one.inputs.removeAllowed, false);
  assert.equal(one.outputs.removeAllowed, false);
});

test("matchInputs with fixed inputs effectively fixes both sides and says why", () => {
  const spec = entry({ inputs: { mode: "fixed", count: 2 }, outputs: { mode: "matchInputs" } });
  const ok = planOf(docWith({ inputs: ["v0", "v1"], outputs: ["v2", "v3"] }), spec);
  assert.equal(ok.ready, true);
  assert.equal(ok.inputs.appendAllowed, false);
  assert.equal(ok.inputs.removeAllowed, false);
  assert.equal(ok.outputs.appendAllowed, false);
  assert.equal(ok.outputs.removeAllowed, false);
  assert.match(ok.outputs.appendReason, /matchInputs/);
  const over = planOf(docWith({ inputs: ["v0", "v1"], outputs: ["v2", "v3", "v4"] }), spec);
  assert.equal(over.pending, true);
  assert.equal(over.outputs.removeAllowed, true);
  assert.equal(over.outputs.appendAllowed, false);
  const zeroFixed = entry({ inputs: { mode: "fixed", count: 0 }, outputs: { mode: "matchInputs" } });
  const impossible = planOf(docWith({ inputs: [], outputs: [] }), zeroFixed);
  assert.equal(impossible.blocked, true);
  assert.match(impossible.message, /matchInputs/);
});

test("param outputs derive the count from literals, defaults and direct-parent references", () => {
  const spec = entry(
    { inputs: { mode: "fixed", count: 2 }, outputs: { mode: "param", name: "count" } },
    { paramDefs: { count: { type: "int" } } },
  );
  const three = docWith({ inputs: ["v0", "v1"], outputs: ["v2", "v3"] }, { params: { count: 3 } });
  const pending = planOf(three, spec);
  assert.equal(pending.pending, true);
  assert.equal(pending.outputs.appendAllowed, true);
  assert.equal(pending.outputs.removeAllowed, false);
  assert.match(pending.message, /count=3/);
  assert.match(pending.message, /还需追加 1 个输出端口/);
  const done = docWith({ inputs: ["v0", "v1"], outputs: ["v2", "v3", "v4"] }, { params: { count: 3 } });
  const ready = planOf(done, spec);
  assert.equal(ready.ready, true);
  assert.equal(ready.outputs.appendAllowed, false);
  assert.equal(ready.outputs.removeAllowed, false);
  assert.match(ready.outputs.appendReason, /由参数 count=3 决定/);
  const extra = docWith({ inputs: ["v0", "v1"], outputs: ["v2", "v3", "v4", "v5"] }, { params: { count: 3 } });
  const over = planOf(extra, spec);
  assert.equal(over.pending, true);
  assert.equal(over.outputs.removeAllowed, true);
  assert.equal(over.outputs.appendAllowed, false);
  assert.match(over.message, /移除多出的 1 个输出/);
  // An omitted instance value uses the declared default.
  const defaultSpec = entry(
    { inputs: { mode: "fixed", count: 2 }, outputs: { mode: "param", name: "count" } },
    { paramDefs: { count: { type: "int", default: 2 } } },
  );
  assert.equal(planOf(docWith({ inputs: ["v0", "v1"], outputs: ["v2", "v3"] }), defaultSpec).ready, true);
});

test("param references resolve against the direct parent scope; invalid targets block clearly", () => {
  const doc = emptyDoc();
  for (let index = 0; index < 6; index += 1) addVariable(doc, [], `v${index}`, { dtype: "float32" });
  addSubgraph(doc, [], "block");
  for (let index = 0; index < 6; index += 1) addVariable(doc, ["block"], `v${index}`, { dtype: "float32" });
  addModule(doc, ["block"], "m", "Dyn", ["v0", "v1"], ["v2", "v3"], { params: { count: { $param: "outer" } } });
  const scope = getScope(doc, ["block"]);
  scope.paramDefs = { outer: { type: "int", default: 2 } };
  scope.params = {};
  const spec = entry(
    { inputs: { mode: "fixed", count: 2 }, outputs: { mode: "param", name: "count" } },
    { op: "Dyn", paramDefs: { count: { type: "int" } } },
  );
  assert.equal(resolveScopeParams(doc, ["block"]).ok, true);
  const ready = portPlan(doc, ["block"], "m", spec);
  assert.equal(ready.ready, true);
  scope.params = { outer: 3 };
  const pending = portPlan(doc, ["block"], "m", spec);
  assert.equal(pending.pending, true);
  assert.match(pending.message, /count=3/);
  scope.params = { outer: 0 };
  const blocked = portPlan(doc, ["block"], "m", spec);
  assert.equal(blocked.blocked, true);
  assert.match(blocked.message, /1\.\.64/);
  scope.params = { outer: "two" };
  const badType = portPlan(doc, ["block"], "m", spec);
  assert.equal(badType.blocked, true);
  const nonIntSpec = entry(
    { inputs: { mode: "fixed", count: 2 }, outputs: { mode: "param", name: "count" } },
    { op: "Dyn", paramDefs: { count: { type: "dim" } } },
  );
  assert.equal(portPlan(doc, ["block"], "m", nonIntSpec).blocked, true);
});

test("collectPortIssues reports pending modules in nested scopes with their keys", () => {
  const doc = emptyDoc();
  for (let index = 0; index < 4; index += 1) addVariable(doc, [], `v${index}`, { dtype: "float32" });
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  for (let index = 0; index < 4; index += 1) {
    addVariable(doc, ["block"], `v${index}`, { dtype: "float32" });
  }
  addModule(doc, ["block"], "inner", "Dyn", ["v0"], ["v1"], { params: { count: 2 } });
  const spec = entry(
    { inputs: { mode: "fixed", count: 1 }, outputs: { mode: "param", name: "count" } },
    { paramDefs: { count: { type: "int" } } },
  );
  const issues = collectPortIssues(doc, (op) => (op === "Dyn" ? spec : null));
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].path, ["block"]);
  assert.equal(issues[0].name, "inner");
  assert.equal(issues[0].key, JSON.stringify(["block", "inner"]));
  assert.equal(issues[0].plan.pending, true);
  assert.deepEqual(collectPortIssues(doc, () => null), []);
});

test("matchInputs only offers the moves that reduce an uneven pair", () => {
  const spec = entry({ inputs: { mode: "dynamic", min: 0, max: null }, outputs: { mode: "matchInputs" } });
  const overInput = planOf(docWith({ inputs: ["v0", "v1", "v2"], outputs: ["v3", "v4"] }), spec);
  assert.equal(overInput.inputs.appendAllowed, false);
  assert.equal(overInput.inputs.removeAllowed, true);
  assert.equal(overInput.outputs.appendAllowed, true);
  assert.equal(overInput.outputs.removeAllowed, false);
  assert.match(overInput.inputs.appendReason, /当前输出少于输入/);
  const overOutput = planOf(docWith({ inputs: ["v0"], outputs: ["v1", "v2"] }), spec);
  assert.equal(overOutput.inputs.appendAllowed, true);
  assert.equal(overOutput.inputs.removeAllowed, false);
  assert.equal(overOutput.outputs.appendAllowed, false);
  assert.equal(overOutput.outputs.removeAllowed, true);
  assert.match(overOutput.outputs.appendReason, /当前输入少于输出/);
  const equal = planOf(docWith({ inputs: ["v0", "v1"], outputs: ["v2", "v3"] }), spec);
  assert.equal(equal.inputs.appendAllowed, true);
  assert.equal(equal.inputs.removeAllowed, true);
  assert.equal(equal.outputs.appendAllowed, true);
  assert.equal(equal.outputs.removeAllowed, true);
});

test("one parent parameter can stage several leaves and leaves one issue until all agree", () => {
  const doc = emptyDoc();
  for (let index = 0; index < 8; index += 1) addVariable(doc, [], `v${index}`, { dtype: "float32" });
  addSubgraph(doc, [], "block");
  for (let index = 0; index < 8; index += 1) addVariable(doc, ["block"], `v${index}`, { dtype: "float32" });
  for (const name of ["left", "right"]) {
    addModule(doc, ["block"], name, "Dyn", ["v0"], ["v1", "v2"], { params: { count: { $param: "n" } } });
  }
  const scope = getScope(doc, ["block"]);
  scope.paramDefs = { n: { type: "int", default: 2 } };
  scope.params = { n: 3 };
  const spec = entry(
    { inputs: { mode: "fixed", count: 1 }, outputs: { mode: "param", name: "count" } },
    { op: "Dyn", paramDefs: { count: { type: "int" } } },
  );
  const first = collectPortIssues(doc, (op) => (op === "Dyn" ? spec : null));
  assert.deepEqual(first.map((item) => item.name), ["left", "right"]);
  assert.ok(first.every((item) => item.plan.pending));
  getScope(doc, ["block"]).modules.left.outputs.push("v3");
  const afterLeft = collectPortIssues(doc, (op) => (op === "Dyn" ? spec : null));
  assert.deepEqual(afterLeft.map((item) => item.name), ["right"]);
  getScope(doc, ["block"]).modules.right.outputs.push("v4");
  assert.deepEqual(collectPortIssues(doc, (op) => (op === "Dyn" ? spec : null)), []);
});

test("app wiring uses the pure plan for requests, staging and Escape/undo recovery", () => {
  for (const fragment of [
    'from "./dynamic-ports.mjs"',
    "portPlan(",
    "collectPortIssues(",
    "state.portStage",
    "portStageAllows",
    "portStageMessage",
    "renderPortStageHint",
    "cancelPortStage(",
    "commitPortStage(",
    'kind === "port-stage" && state.portStageSubmitting',
    'state.portStageSubmitting && method === "PUT" && url === "/api/model"',
  ]) {
    assert.ok(APP_SOURCE.includes(fragment), "app.mjs must include " + fragment);
  }
  const fetchBody = APP_SOURCE.slice(APP_SOURCE.indexOf("async function fetchJson"), APP_SOURCE.indexOf("function payloadErrors"));
  assert.ok(fetchBody.includes("state.portStage"), "fetchJson is the single request gate");
  assert.ok(fetchBody.includes('method === "PUT" && url === "/api/model"'), "only the completion PUT is whitelisted");
  assert.ok(!fetchBody.includes("state.portStageSubmitting)"), "the flag alone never opens all POSTs");
  const commitBody = APP_SOURCE.slice(APP_SOURCE.indexOf("async function commitPortStage"), APP_SOURCE.indexOf("function ensurePortStageHint"));
  assert.ok(commitBody.includes("state.portStageSubmitting = true"));
  assert.ok(commitBody.includes("state.portStageSubmitting = false"));
  assert.ok(commitBody.indexOf("state.portStageSubmitting = false") < commitBody.lastIndexOf("renderBusy()"), "finally refreshes after the flag drops");
  const cancelBody = APP_SOURCE.slice(APP_SOURCE.indexOf("function cancelPortStage"), APP_SOURCE.indexOf("async function commitPortStage"));
  assert.ok(cancelBody.includes("state.portStageSubmitting"), "in-flight commit refuses Escape/undo cancellation");
  const keyBody = APP_SOURCE.slice(APP_SOURCE.indexOf("function onGlobalKeydown"), APP_SOURCE.indexOf("function deleteSelected"));
  assert.ok(keyBody.includes("cancelPortStage"), "Escape cancels an unfinished port stage");
  const undoBody = APP_SOURCE.slice(APP_SOURCE.indexOf("async function undoHistory"), APP_SOURCE.indexOf("async function redoHistory"));
  assert.ok(undoBody.includes("cancelPortStage"), "undo cancels an unfinished port stage");
  const saveBody = APP_SOURCE.slice(APP_SOURCE.indexOf("async function saveModel"), APP_SOURCE.indexOf("async function saveLayoutAfterModelSave"));
  assert.ok(saveBody.includes("state.portStage"), "save refuses incomplete port stages");
  const between = (start, end) => {
    const from = APP_SOURCE.indexOf(start);
    const to = APP_SOURCE.indexOf(end, from);
    assert.ok(from >= 0 && to > from, "missing source slice " + start);
    return APP_SOURCE.slice(from, to);
  };
  const wireBody = between("async function wireVariable(", "function restoreAfterFailedWire(");
  for (const fragment of ["portStageAllowsModule", "appendAllowed", "portPlanAt", "beginPortStage(", "commitPortStage(", "portIssuesNow(state.doc)", "restoreAfterFailedWire", "draft"]) {
    assert.ok(wireBody.includes(fragment), "wireVariable should wire " + fragment);
  }
  assert.ok(wireBody.indexOf("beginPortStage(") < wireBody.indexOf('commitPortStage("wire")'), "half pair is staged before committing");
  const removeBody = between("async function removePortAt(", "async function promoteDraft(");
  for (const fragment of ["portStageAllowsModule", "removeAllowed", "portPlanAt", "beginPortStage(", "commitPortStage(", "portIssuesNow(state.doc)", "withPortRewireHint"]) {
    assert.ok(removeBody.includes(fragment), "removePortAt should wire " + fragment);
  }
  const metaBody = between("async function applyMetaPatch(", "async function createNode(");
  for (const fragment of ["portStageAllowsMeta", "portIssuesNow(local)", "beginPortStage(", 'commitPortStage("meta")', "localPortIssues"]) {
    assert.ok(metaBody.includes(fragment), "applyMetaPatch should wire " + fragment);
  }
  assert.ok(commitBody.includes("portIssuesNow(state.doc)"), "commit checks every module has no remaining issue");
  assert.ok(commitBody.indexOf("portIssuesNow(state.doc)") < commitBody.indexOf("state.portStageSubmitting = true"), "remaining check precedes the sole PUT");
  const gateBody = between("function putModel(makeBody, kind)", "function postAction(");
  assert.ok(gateBody.includes('kind === "port-stage" && state.portStageSubmitting'));
  const keyBodyAll = between("function onGlobalKeydown(event)", "function deleteSelected()");
  assert.ok(keyBodyAll.includes("cancelPortStage(\"escape\")"));
});
