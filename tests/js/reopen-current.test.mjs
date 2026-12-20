import test from "node:test";
import assert from "node:assert/strict";
import {
  createReopenController,
  reopenModalKeyDecision,
  REOPEN_ACTION,
  REOPEN_EVENT,
} from "../../src/vari_ai/app/static/reopen-current.mjs";

function makeDeps(overrides = {}) {
  const calls = { post: 0, save: 0, confirm: 0, notify: [] };
  const postArgs = [];
  let dirty = false;
  let busy = false;
  const userConfirm = overrides.confirmDirty;
  const deps = {
    isDirty: () => dirty,
    isBusy: () => busy,
    saveModel: async () => { calls.save += 1; return true; },
    postReopen: async (...args) => { postArgs.push(args); calls.post += 1; },
    confirmDirty: async (...args) => {
      calls.confirm += 1;
      if (typeof userConfirm === "function") return userConfirm(...args);
      return "cancel";
    },
    notify: (msg, kind) => { calls.notify.push([msg, kind]); },
    _setDirty: (v) => { dirty = v; },
    _setBusy: (v) => { busy = v; },
    _calls: calls,
    _postArgs: postArgs,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (key === "confirmDirty") continue;
    deps[key] = value;
  }
  return deps;
}

test("reopen action/event constants are the fixed native-only contract", () => {
  assert.equal(REOPEN_ACTION, "reopen");
  assert.equal(REOPEN_EVENT, "vai:reopen-request");
});

test("clean idle model reopens immediately without a dialog or save", async () => {
  const d = makeDeps();
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, true);
  assert.equal(d._calls.post, 1);
  assert.equal(d._calls.confirm, 0);
  assert.equal(d._calls.save, 0);
  assert.deepEqual(d._postArgs[0], [], "postReopen is parameterless: no path can be supplied");
});

test("an in-flight busy guard blocks reopen before the dirty dialog", async () => {
  const d = makeDeps();
  d._setBusy(true); d._setDirty(true);
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, false);
  assert.equal(r.reason, "busy");
  assert.equal(d._calls.post, 0);
  assert.equal(d._calls.confirm, 0);
});

test("dirty + cancel aborts with no save and no reopen", async () => {
  const d = makeDeps({ confirmDirty: async () => "cancel" });
  d._setDirty(true);
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, false);
  assert.equal(r.reason, "cancel");
  assert.equal(d._calls.confirm, 1);
  assert.equal(d._calls.save, 0);
  assert.equal(d._calls.post, 0);
});

test("dirty + explicit discard reopens without saving (single confirmation)", async () => {
  const d = makeDeps({ confirmDirty: async () => "discard" });
  d._setDirty(true);
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, true);
  assert.equal(d._calls.confirm, 1);
  assert.equal(d._calls.save, 0, "discard must not invoke saveModel");
  assert.equal(d._calls.post, 1);
});

test("dirty + save that explicitly succeeds (true) clears and reopens", async () => {
  const d = makeDeps({ confirmDirty: async () => "save" });
  d._setDirty(true);
  d.saveModel = async () => { d._calls.save += 1; d._setDirty(false); d._setBusy(false); return true; };
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, true);
  assert.equal(d._calls.save, 1);
  assert.equal(d._calls.post, 1);
});

test("saveModel throwing aborts reopen and never posts", async () => {
  const d = makeDeps({ confirmDirty: async () => "save" });
  d._setDirty(true);
  d.saveModel = async () => { d._calls.save += 1; throw new Error("PUT 500"); };
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, false);
  assert.equal(r.reason, "save-failed");
  assert.equal(d._calls.post, 0);
  assert.ok(d._calls.notify.length >= 1);
});

test("save not explicitly confirmed (false/undefined: early return or layout warning) aborts", async () => {
  const d = makeDeps({ confirmDirty: async () => "save" });
  d._setDirty(true);
  d.saveModel = async () => { d._calls.save += 1; /* returns undefined */ };
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, false);
  assert.equal(r.reason, "save-not-confirmed");
  assert.equal(d._calls.post, 0);
});

test("busy starting while the dirty dialog is open blocks reopen after choice", async () => {
  const d = makeDeps({ confirmDirty: async () => { d._setBusy(true); return "discard"; } });
  d._setDirty(true);
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, false);
  assert.equal(r.reason, "busy-after-choice");
  assert.equal(d._calls.post, 0);
});

test("mid-flight change after a successful save (busy again) aborts reopen", async () => {
  const d = makeDeps({ confirmDirty: async () => "save" });
  d._setDirty(true);
  d.saveModel = async () => { d._calls.save += 1; d._setDirty(false); d._setBusy(true); return true; };
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, false);
  assert.equal(r.reason, "busy-after-save");
  assert.equal(d._calls.post, 0);
});

test("a brand-new dirty change after an acknowledged save still blocks reopen", async () => {
  const d = makeDeps({ confirmDirty: async () => "save" });
  d._setDirty(true);
  d.saveModel = async () => {
    d._calls.save += 1;
    d._setDirty(false);
    d._setBusy(false);
    d._setDirty(true); // a new edit/PUT landed during the save tail
    return true;
  };
  const r = await createReopenController(d).requestReopen();
  assert.equal(r.allowed, false);
  assert.equal(r.reason, "dirty-after-save");
  assert.equal(d._calls.post, 0);
});

test("duplicate reopen request while one dialog is pending is ignored (one modal)", async () => {
  let resolveConfirm;
  const d = makeDeps({ confirmDirty: () => new Promise((res) => { resolveConfirm = res; }) });
  d._setDirty(true);
  const c = createReopenController(d);
  const p1 = c.requestReopen();
  const p2 = c.requestReopen();
  const r2 = await p2;
  assert.equal(r2.allowed, false);
  assert.equal(r2.reason, "already-pending");
  resolveConfirm("cancel");
  const r1 = await p1;
  assert.equal(r1.allowed, false);
  assert.equal(r1.reason, "cancel");
  assert.equal(d._calls.confirm, 1);
});

test("modal key guard blocks Esc/Ctrl+S/Delete/F5 but leaves Enter/Tab", () => {
  const esc = reopenModalKeyDecision({ key: "Escape" });
  assert.equal(esc.block, true); assert.equal(esc.cancel, true);
  for (const e of [{ key: "F5" }, { key: "Delete" }, { key: "s", ctrlKey: true }, { key: "S", metaKey: true }]) {
    const g = reopenModalKeyDecision(e);
    assert.equal(g.block, true, "expected block for " + e.key);
    assert.equal(g.cancel, false);
  }
  for (const e of [{ key: "Enter" }, { key: "Tab" }, { key: "a" }, null]) {
    const g = reopenModalKeyDecision(e);
    assert.equal(g.block, false);
    assert.equal(g.cancel, false);
  }
});
