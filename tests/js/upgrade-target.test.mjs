// Upgrade target selection and explicit same-name rebind draft: no browser or
// server, only extracted app.mjs functions against a fake DOM and synthetic library.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { visibleVariables } from "../../src/vari_ai/app/static/doc.mjs";
import { resolveBinding } from "../../src/vari_ai/app/static/subgraph.mjs";
import { embeddedUpgradeNotes } from "../../src/vari_ai/app/static/embedded-variables.mjs";

const APP = readFileSync(new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url), "utf8");
const HTML = readFileSync(new URL("../../src/vari_ai/app/static/index.html", import.meta.url), "utf8");
const clone = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Extract one top-level app.mjs function (same pattern as the ai-live tests). */
function fn(name) {
  const at = APP.indexOf("function " + name + "(");
  assert.notEqual(at, -1, "app.mjs must define " + name);
  const start = APP.slice(Math.max(0, at - 6), at) === "async " ? at - 6 : at;
  let end = APP.indexOf("\n}\n", at);
  let len = 3;
  if (end === -1) { end = APP.indexOf("\n}\r\n", at); len = 4; }
  assert.notEqual(end, -1, "unterminated app.mjs function " + name);
  return APP.slice(start, end + len);
}

const FUNCTIONS = [
  "issue", "messageOf", "payloadErrors", "showDialogErrors",
  "upgradeDialogOpen", "clearUpgradeErrors", "showUpgradeErrors",
  "setUpgradeBusy", "markUpgradeDirty", "syncUpgradeSubmit",
  "cancelUpgradePreview", "scheduleUpgradePreview", "closeUpgradeDialog",
  "upgradeTargetVersions", "upgradeStructureDiff",
  "upgradeOutputBinding", "upgradeReuseBindings",
  "renderUpgradeTargets", "onUpgradeTargetChange",
  "applyUpgradeReuse", "openUpgradeDialog", "collectOpPaths", "structureDiff",
  "portDisplayName", "renderUpgradeDiff", "renderUpgradeRows",
  "requestUpgradePreview", "submitUpgrade",
];

// --- minimal fake DOM -------------------------------------------------------
class FakeEl {
  constructor(tag) {
    Object.assign(this, { tagName: String(tag).toUpperCase(), children: [], listeners: new Map(), attrs: new Map(),
      className: "", hidden: false, disabled: false, open: false, value: "", _text: "" });
  }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join("") : this._text; }
  set textContent(value) { this._text = String(value); this.children = []; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this._text = ""; this.children = [...nodes]; }
  add(node) { this.children.push(node); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  dispatch(type) { for (const handler of [...(this.listeners.get(type) || [])]) handler({ target: this }); }
  querySelectorAll(selector) {
    const tags = new Set(selector.split(",").map((part) => part.trim().toUpperCase()));
    return this.children.flatMap((child) => [
      ...(tags.has(child.tagName) ? [child] : []),
      ...(child.querySelectorAll ? child.querySelectorAll(selector) : []),
    ]);
  }
  showModal() { this.open = true; }
  close() { this.open = false; }
}
class FakeOption extends FakeEl {
  constructor(text, value) { super("option"); this.textContent = text; this.value = value; }
}

function makeEls(legacy = false) {
  const el = (tag) => new FakeEl(tag);
  const els = {
    upgradeDialog: el("dialog"), upgradeDiff: el("div"), upgradeImpacts: el("div"),
    upgradeBindings: el("div"), upgradeRows: el("div"), upgradePreview: el("button"),
    upgradeSubmit: el("button"), upgradeCancel: el("button"), upgradeClose: el("button"),
    upgradeErrors: el("ul"),
    upgradeTarget: legacy ? null : el("select"),
    upgradeReuse: legacy ? null : el("button"),
  };
  els.upgradeDiff.hidden = true;
  els.upgradeImpacts.hidden = true;
  els.upgradeSubmit.disabled = true;
  return els;
}

// --- synthetic library, binding and preview backend -------------------------
const MODULE_ID = "mod_aaaaaaaaaaaa";
const OTHER_ID = "mod_bbbbbbbbbbbb";
const digest = (version) => ("d" + version).padEnd(64, "a");

function snapshot(version) {
  const modules = { gate: { op: version >= 6 ? "softmax" : "add", inputs: ["q", "k"], outputs: ["out"] } };
  if (version >= 6) modules['v' + version + 'only'] = { op: "add", inputs: ["q", "k"], outputs: ["tmp"] };
  return { modules: { body: { variables: {}, modules } } };
}

const MODULES = [
  { moduleId: MODULE_ID, name: "Attention", category: "", versions: Array.from({ length: 8 }, (_, i) => {
    const version = i + 1;
    return { version, definitionDigest: digest(version), snapshot: snapshot(version) };
  }) },
  { moduleId: OTHER_ID, name: "Other", category: "", versions: [{ version: 9, definitionDigest: digest(9), snapshot: snapshot(9) }] },
];

const BINDING = {
  instanceId: "inst_aaaaaaaaaaaa", moduleId: MODULE_ID, moduleName: "Attention", category: "",
  version: 3, definitionDigest: digest(3), path: [], name: "attn_0",
  ports: { old_in_q: "q_in", old_in_k: "k_in", old_out: "attn_0_out" },
  portOrder: [
    { portId: "old_in_q", direction: "input", name: "q" },
    { portId: "old_in_k", direction: "input", name: "k" },
    { portId: "old_out", direction: "output", name: "out" },
  ],
};
const DOC = { version: 2, variables: { q_in: { dtype: "float32" }, k_in: { dtype: "float32" }, attn_0_out: { dtype: "float32" }, existing_out: { dtype: "float32" } }, modules: {} };

function targetIface(version) {
  return {
    inputs: [{ portId: `v${version}_in_q`, name: "q" }, { portId: `v${version}_in_k`, name: "k" }],
    outputs: [{ portId: `v${version}_out`, name: "out" }],
  };
}

function previewPayload(body) {
  const iface = targetIface(body.version);
  const bindings = body.bindings || {};
  const ports = [];
  const errors = [];
  const seen = new Set();
  const add = (spec, direction) => {
    const has = Object.prototype.hasOwnProperty.call(bindings, spec.portId);
    const raw = has ? bindings[spec.portId] : null;
    const binding = has && raw && typeof raw.name === "string"
      ? (direction === "output" ? { name: raw.name, create: raw.create === true } : { name: raw.name })
      : null;
    ports.push({ portId: spec.portId, direction, name: spec.name, oldName: null, oldPortId: null, status: "new", binding, needsBinding: !binding, keptBinding: false });
    if (!binding) errors.push({ path: `bindings.${spec.portId}`, message: "需要手工重绑" });
    seen.add(spec.portId);
  };
  iface.inputs.forEach((port) => add(port, "input"));
  iface.outputs.forEach((port) => add(port, "output"));
  for (const old of BINDING.portOrder) {
    ports.push({ portId: old.portId, direction: old.direction, name: old.name, oldName: old.name, oldPortId: old.portId, status: "removed", binding: null, needsBinding: false, keptBinding: false });
  }
  for (const key of Object.keys(bindings)) {
    if (!seen.has(key)) errors.push({ path: `bindings.${key}`, message: "binding-invalid: removed or unknown port" });
  }
  const canApply = errors.length === 0;
  return { ok: true, preview: {
    fromVersion: BINDING.version, toVersion: body.version, module: { moduleId: MODULE_ID, name: "Attention" },
    ports, diff: { added: [], removed: [], renamed: [], reordered: false }, outputImpacts: [], errors,
    canApply, token: canApply ? `token-${body.version}` : null,
  } };
}

function defaultHandler(url, body) {
  if (url.endsWith("/preview")) return previewPayload(body);
  if (url.endsWith("/upgrade")) {
    if (!body || body.expected !== `token-${body.version}`) return { ok: false, errors: [{ path: "expected", message: "stale-preview" }] };
    return { ok: true, applied: { kind: "upgrade", toVersion: body.version } };
  }
  return { ok: false, errors: [{ path: "", message: "unexpected " + url }] };
}

function makeHarness(options = {}) {
  const state = { doc: DOC, library: { available: true, modules: MODULES }, releasePending: false };
  const els = makeEls(Boolean(options.legacy));
  const calls = { post: [], adopt: 0, resetUndo: 0 };
  const timers = new Map();
  let nextTimer = 1;
  const handler = options.handler || defaultHandler;
  const document = { createElement: (tag) => new FakeEl(tag) };
  const setTimeout = (callback, ms) => { const id = nextTimer++; timers.set(id, { callback, ms }); return id; };
  const clearTimeout = (id) => { timers.delete(id); };
  async function postAction(url, body, kind) {
    calls.post.push({ url, body: clone(body), kind });
    return handler(url, body, kind);
  }
  const env = {
    state, els, document, setTimeout, clearTimeout, Option: FakeOption,
    anyDialogOpen: () => false, currentVersionBinding: () => BINDING,
    libraryModules: () => state.library.modules, visibleVariables, resolveBinding, embeddedUpgradeNotes,
    postAction,
    adoptApplied: () => { calls.adopt += 1; },
    resetUndo: () => { calls.resetUndo += 1; },
    renderErrors: () => {},
    render: () => {},
  };
  const names = Object.keys(env);
  const prelude = "\nlet upgradeUI = { busy: false, ctx: null };\nlet upgradePreviewTimer = null;";
  const api = new Function(...names, FUNCTIONS.map(fn).join("\n") + prelude
    + "\nreturn {" + [...FUNCTIONS, "upgradeUI"].join(", ") + "};")(...names.map((name) => env[name]));
  const fireTimers = () => {
    for (const [id, timer] of [...timers]) { timers.delete(id); timer.callback(); }
  };
  return { api, els, calls, timers, fireTimers };
}

// --- behavior regressions ---------------------------------------------------

test("same-name reuse fills only unambiguous, visible, unoccupied new ports without removed old ids", () => {
  const h = makeHarness();
  const old = [
    ["q", "input", "q_in"], ["q", "output", "q_out"], ["amb", "input", "amb_a"], ["amb", "input", "amb_b"],
    ["ambsame", "input", "same_s"], ["ambsame", "input", "same_s"], ["occ", "input", "occ_var"],
    ["hidden", "input", "hidden_var"], ["typed", "input", "typed_var"], ["taken", "input", "taken_var"],
    ["done", "input", "done_var"], ["out", "output", "out_var"], ["oldonly", "input", "removed_var"],
    ["fresh", "input", "fresh_var"],
  ];
  const binding = {
    moduleId: MODULE_ID, version: 3, definitionDigest: digest(3), path: [], name: "attn",
    portOrder: old.map(([name, direction], i) => ({ portId: "o" + i, direction, name })),
    ports: Object.fromEntries(old.map(([, , variable], i) => ["o" + i, variable])),
  };
  const port = (portId, direction, name, extra = {}) => ({ portId, direction, name, status: "new", needsBinding: true, ...extra });
  const preview = { ports: [
    port("p_q", "input", "q"), port("p_q_out", "output", "q"), port("p_amb", "input", "amb"),
    port("p_ambsame", "input", "ambsame"), port("p_occ", "input", "occ"), port("p_hidden", "input", "hidden"),
    port("p_typed", "input", "typed"), port("p_taken", "input", "taken"),
    port("p_done", "input", "done", { needsBinding: false, binding: { name: "done_user" } }),
    port("p_out", "output", "out"),
    { portId: "p_keep", direction: "input", name: "other", status: "kept", needsBinding: false, binding: { name: "occ_var" } },
    { portId: "p_removed", direction: "input", name: "oldonly", status: "removed", needsBinding: false },
    port("p_fresh", "input", "fresh"),
  ] };
  const visible = Object.fromEntries(["q_in", "q_out", "amb_a", "amb_b", "same_s", "occ_var", "typed_var", "taken_var", "done_var", "done_user", "out_var", "fresh_var", "removed_var"].map((name) => [name, { dtype: "float32" }]));
  const before = { p_typed: { name: "typed_keep" }, p_taken_else: { name: "taken_var" } };
  const result = h.api.upgradeReuseBindings(binding, preview, visible, before);
  assert.deepEqual(result.bindings.p_q, { name: "q_in" });
  assert.deepEqual(result.bindings.p_q_out, { name: "q_out", create: false });
  assert.deepEqual(result.bindings.p_out, { name: "out_var", create: false });
  assert.deepEqual(result.bindings.p_fresh, { name: "fresh_var" });
  assert.equal(result.added, 4);
  for (const skipped of ["p_amb", "p_ambsame", "p_occ", "p_hidden", "p_taken", "p_done", "p_keep", "p_removed"]) {
    assert.equal(Object.hasOwn(result.bindings, skipped), false, skipped);
  }
  assert.deepEqual(result.bindings.p_typed, { name: "typed_keep" }, "user-entered draft is not overwritten");
  assert.deepEqual(result.bindings.p_taken_else, { name: "taken_var" });
  assert.equal(Object.hasOwn(result.bindings, "o0"), false, "removed old ids are never emitted");
  assert.deepEqual(before, { p_typed: { name: "typed_keep" }, p_taken_else: { name: "taken_var" } });
  assert.equal(h.api.upgradeReuseBindings(binding, preview, visible, result.bindings).added, 0, "second pass is idempotent");
});

test("upgrade dialog defaults to latest, switches targets with explicit version and submits the chosen v6/v7", async () => {
  for (const target of [6, 7]) {
    const h = makeHarness();
    h.api.openUpgradeDialog(clone(BINDING));
    assert.equal(h.calls.post.length, 1);
    assert.equal(h.calls.post[0].url, "/api/subgraphs/upgrade/preview");
    assert.equal(h.calls.post[0].body.version, 8, "default latest is sent explicitly");
    assert.deepEqual(h.els.upgradeTarget.children.map((option) => option.value), ["4", "5", "6", "7", "8"]);
    assert.equal(h.els.upgradeTarget.value, "8");
    assert.equal(h.els.upgradeTarget.disabled, true, "target is locked while preview is pending");
    assert.equal(h.els.upgradeReuse.disabled, true);
    const busySubmit = h.api.submitUpgrade();
    assert.equal(h.calls.post.length, 1, "busy submit is ignored");
    h.els.upgradeTarget.value = String(target);
    h.api.onUpgradeTargetChange();
    assert.equal(h.els.upgradeTarget.value, "8", "busy target switch is ignored");
    assert.equal(h.api.upgradeUI.ctx.targetVersion, 8);
    await busySubmit;
    await flush();
    assert.equal(h.api.upgradeUI.busy, false);
    assert.equal(h.els.upgradeTarget.disabled, false);
    assert.equal(h.els.upgradeReuse.disabled, false);
    assert.equal(h.api.applyUpgradeReuse(), true);
    await flush();
    assert.equal(h.api.upgradeUI.ctx.canApply, true);
    assert.equal(h.els.upgradeSubmit.disabled, false);
    assert.deepEqual(Object.keys(h.api.upgradeUI.ctx.bindings).sort(), ["v8_in_k", "v8_in_q", "v8_out"]);
    h.api.scheduleUpgradePreview();
    assert.equal(h.timers.size, 1);
    h.els.upgradeTarget.value = String(target);
    h.api.onUpgradeTargetChange();
    assert.equal(h.timers.size, 0, "old debounce timer is cleared");
    assert.equal(h.api.upgradeUI.ctx.targetVersion, target);
    assert.deepEqual(h.api.upgradeUI.ctx.bindings, {}, "old bindings are cleared");
    assert.equal(h.api.upgradeUI.ctx.token, null);
    assert.equal(h.api.upgradeUI.ctx.preview, null);
    assert.equal(h.api.upgradeUI.ctx.body, null);
    assert.equal(h.els.upgradeRows.children.length, 0, "old preview rows are cleared");
    assert.equal(h.els.upgradeDiff.hidden, true);
    assert.equal(h.els.upgradeSubmit.disabled, true);
    assert.equal(h.calls.post.length, 3);
    assert.equal(h.calls.post[2].body.version, target);
    assert.deepEqual(h.calls.post[2].body.bindings, {});
    const switchingSubmit = h.api.submitUpgrade();
    assert.equal(h.calls.post.length, 3, "submit stays blocked while switching preview is busy");
    assert.equal(h.els.upgradeTarget.disabled, true);
    await switchingSubmit;
    await flush();
    assert.equal(h.api.upgradeUI.ctx.preview.toVersion, target);
    assert.equal(h.api.upgradeUI.ctx.canApply, false);
    assert.match(h.els.upgradeDiff.textContent, new RegExp("v" + target + "only"));
    assert.doesNotMatch(h.els.upgradeDiff.textContent, /v8only/);
    assert.equal(h.api.applyUpgradeReuse(), true);
    assert.equal(h.api.upgradeUI.ctx.token, null, "reuse only fills a draft; the old token is gone");
    await flush();
    const ctx = h.api.upgradeUI.ctx;
    assert.equal(ctx.canApply, true);
    assert.equal(ctx.token, "token-" + target);
    assert.ok(Object.keys(ctx.bindings).every((id) => id.startsWith("v" + target + "_")));
    assert.ok(!Object.keys(ctx.bindings).some((id) => id.startsWith("old_")));
    assert.deepEqual(ctx.bindings[`v${target}_out`], { name: "attn_0_out", create: false });
    assert.equal(h.els.upgradeSubmit.disabled, false);
    assert.equal(h.els.upgradeReuse.disabled, true, "all target ports are already bound");
    assert.match(h.els.upgradeReuse.title, /没有可复用/);
    assert.equal(ctx.token, "token-" + target, "disabling reuse keeps the canApply token intact");
    await h.api.submitUpgrade();
    assert.equal(h.calls.post.length, 5);
    const sent = h.calls.post[4];
    assert.equal(sent.url, "/api/subgraphs/upgrade");
    assert.equal(sent.body.version, target);
    assert.equal(sent.body.expected, "token-" + target);
    assert.deepEqual(sent.body.bindings, ctx.bindings);
    assert.deepEqual(Object.keys(sent.body.bindings).sort(), [`v${target}_in_k`, `v${target}_in_q`, `v${target}_out`].sort());
    assert.equal(h.calls.adopt, 1);
    assert.equal(h.calls.resetUndo, 1);
    assert.equal(h.els.upgradeDialog.open, false);
  }
});

test("stale preview responses cannot backfill a newer dialog/target context or clear its busy state", async () => {
  const pending = [];
  const h = makeHarness({ handler: (url, body) => {
    if (url.endsWith("/preview") && h.calls.post.length === 1) {
      return new Promise((resolve) => pending.push(() => resolve(previewPayload(body))));
    }
    if (url.endsWith("/preview") && body.version === 6) {
      return new Promise((resolve) => pending.push(() => resolve(previewPayload(body))));
    }
    return defaultHandler(url, body);
  } });
  h.api.openUpgradeDialog(clone(BINDING));
  const oldCtx = h.api.upgradeUI.ctx;
  h.api.closeUpgradeDialog(true);
  h.api.upgradeUI.ctx = null;
  h.api.setUpgradeBusy(false);
  h.api.openUpgradeDialog(clone(BINDING));
  await flush();
  const newCtx = h.api.upgradeUI.ctx;
  assert.notEqual(newCtx, oldCtx);
  assert.equal(h.api.upgradeUI.busy, false);
  h.els.upgradeTarget.value = "6";
  h.api.onUpgradeTargetChange();
  assert.equal(h.api.upgradeUI.ctx.targetVersion, 6);
  assert.equal(h.api.upgradeUI.busy, true);
  assert.equal(h.els.upgradeTarget.disabled, true);
  assert.equal(h.els.upgradeRows.children.length, 0);
  pending[0]();
  await flush();
  assert.equal(h.api.upgradeUI.ctx, newCtx);
  assert.equal(h.api.upgradeUI.ctx.targetVersion, 6);
  assert.equal(h.api.upgradeUI.busy, true, "stale response must not clear the newer busy state");
  assert.equal(h.els.upgradeTarget.disabled, true);
  assert.equal(h.els.upgradeTarget.value, "6");
  assert.equal(h.els.upgradeRows.children.length, 0, "stale response must not render old rows");
  assert.equal(h.api.upgradeUI.ctx.preview, null);
  assert.equal(h.api.upgradeUI.ctx.token, null);
  assert.equal(h.els.upgradeDiff.hidden, true);
  pending[1]();
  await flush();
  assert.equal(h.api.upgradeUI.busy, false);
  assert.equal(h.api.upgradeUI.ctx.preview.toVersion, 6);
  assert.equal(h.els.upgradeTarget.value, "6");
});

test("typing an output reuses a visible variable and creates only a new name after re-preview", async () => {
  const h = makeHarness();
  h.api.openUpgradeDialog(clone(BINDING));
  await flush();
  h.els.upgradeTarget.value = "6";
  h.api.onUpgradeTargetChange();
  await flush();
  for (const [name, create] of [["attn_0_out", false], ["new_out", true]]) {
    const row = h.els.upgradeRows.children.find((entry) => entry.getAttribute("data-port") === "out");
    const input = row.children[1];
    input.value = name;
    input.dispatch("input");
    assert.equal(h.timers.size, 1);
    h.fireTimers();
    await flush();
    const sent = h.calls.post[h.calls.post.length - 1].body;
    assert.equal(sent.version, 6);
    assert.deepEqual(sent.bindings, { v6_out: { name, create } });
  }
});

test("upgrade HTML adds the target/reuse controls and app wiring, while old HTML still works", async () => {
  const start = HTML.indexOf('id="upgrade-dialog"');
  const end = HTML.indexOf("</dialog>", start);
  const dialog = HTML.slice(start, end);
  for (const id of ["upgrade-target", "upgrade-reuse"]) assert.ok(dialog.includes(`id="${id}"`), id);
  const target = /<select[^>]*id="upgrade-target"[^>]*>/.exec(dialog);
  assert.ok(target);
  const reuseAt = dialog.indexOf('id="upgrade-reuse"');
  assert.ok(reuseAt > dialog.indexOf('id="upgrade-bindings"') && reuseAt < dialog.indexOf('id="upgrade-rows"'));
  const reuseButton = dialog.slice(dialog.lastIndexOf("<button", reuseAt), dialog.indexOf("</button>", reuseAt) + 9);
  assert.match(reuseButton, />\s*复用同名绑定\s*</);
  assert.match(dialog, /目标版本/);
  for (const old of ["upgrade-diff", "upgrade-impacts", "upgrade-rows", "upgrade-preview", "upgrade-submit", "upgrade-cancel", "upgrade-close", "upgrade-errors"]) assert.ok(dialog.includes(`id="${old}"`), old);
  assert.ok(APP.includes('if (els.upgradeTarget) els.upgradeTarget.addEventListener("change", onUpgradeTargetChange);'));
  assert.ok(APP.includes('if (els.upgradeReuse) els.upgradeReuse.addEventListener("click", applyUpgradeReuse);'));
  const h = makeHarness({ legacy: true });
  assert.equal(h.els.upgradeTarget, null);
  h.api.openUpgradeDialog(clone(BINDING));
  assert.equal(h.calls.post.length, 1);
  assert.equal(h.calls.post[0].body.version, 8, "old HTML still previews the explicit latest version");
  await flush();
  assert.equal(h.api.upgradeUI.ctx.preview.toVersion, 8);
  h.api.onUpgradeTargetChange();
  h.api.setUpgradeBusy(false);
  assert.equal(h.els.upgradeSubmit.disabled, true);
});