import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { addModule, addSubgraph, emptyDoc } from "../../src/vari_ai/app/static/doc.mjs";
import { panelMode } from "../../src/vari_ai/app/static/panel.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.join(HERE, "../../src/vari_ai/app/static");
const appSource = fs.readFileSync(path.join(STATIC_DIR, "app.mjs"), "utf8");

/** Extract one top-level function declaration (including the async keyword). */
function extractFunction(source, name) {
  const at = source.indexOf("function " + name + "(");
  assert.notEqual(at, -1, "function " + name + " must exist in app.mjs");
  const begin = source.slice(Math.max(0, at - 6), at) === "async " ? at - 6 : at;
  const open = source.indexOf("{", at);
  assert.notEqual(open, -1, "function " + name + " must have a body");
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = open; index < source.length; index += 1) {
    const ch = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (ch === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (ch === "\\") {
        index += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(begin, index + 1);
      }
    }
  }
  throw new Error("unterminated function " + name);
}

function events(calls, kind) {
  return calls.filter((entry) => entry[0] === kind);
}

/** Load the real createNode body against explicit shell dependencies. */
function loadCreateNode(options = {}) {
  const body = extractFunction(appSource, "createNode");
  const calls = [];
  const state = {
    doc: options.doc || emptyDoc(),
    ops: options.ops || [{ op: "Scale", fields: [] }, { op: "Add", fields: [] }],
    path: options.path || [],
    selection: options.selection || [],
    pendingOp: options.pendingOp || "",
    history: { epoch: 0 },
    drafts: new Set(),
    positions: new Map(),
    editBase: null,
  };
  const els = {
    nodeName: { value: "", dataset: { scope: JSON.stringify(state.path) } },
    nodeOp: { value: "Scale" },
  };
  if (options.name !== undefined) els.nodeName.value = options.name;
  if (options.autoName !== undefined) els.nodeName.dataset.autoName = options.autoName;
  if (options.scope !== undefined) els.nodeName.dataset.scope = options.scope;
  if (options.op !== undefined) els.nodeOp.value = options.op;
  let blocked = options.blocked === true;
  let flushed = options.flushed !== false;
  const env = {
    state,
    els,
    editBlocked: () => {
      calls.push(["blocked"]);
      return blocked;
    },
    flushFieldEdits: async () => {
      calls.push(["flush"]);
      return flushed;
    },
    undoSnapshot: () => ({ snapshot: true }),
    cloneDoc: (doc) => JSON.parse(JSON.stringify(doc)),
    addModule: (doc, ...args) => {
      calls.push(["add", ...args]);
      return addModule(doc, ...args);
    },
    catalogDefaults: () => ({}),
    pinCurrentScopePositions: () => {
      calls.push(["pin"]);
      return new Map();
    },
    draftKey: (scopePath, name) => JSON.stringify([...scopePath, name]),
    setPendingOp: (op) => {
      calls.push(["pendingOp", op]);
      state.pendingOp = op;
      els.nodeOp.value = op;
    },
    renderErrors: (errors) => {
      calls.push(["errors", errors]);
    },
    setSelection: (items, source) => {
      calls.push(["selection", source]);
      state.selection = items;
    },
    recordUndo: (...args) => {
      calls.push(["undo", ...args]);
    },
    openOperatorDialog: (op, point) => {
      calls.push(["dialog", op, point]);
      return true;
    },
    issue: (issuePath, message) => ({ path: issuePath, message }),
    messageOf: (error) => (error && error.message ? error.message : String(error)),
  };
  const names = Object.keys(env);
  const factory = new Function(...names, body + "\nreturn createNode;");
  const run = factory(...names.map((name) => env[name]));
  return { run, calls, state, els };
}

/** Load the real renderModuleForm body with a minimal inspector shell. */
function loadRenderModuleForm(options = {}) {
  const body = extractFunction(appSource, "renderModuleForm");
  let selected = options.selected || null;
  const state = {
    detailsOpen: true,
    selection: options.selection || [],
    path: options.path || [],
    doc: null,
    fieldRenderKey: null,
  };
  const els = {
    nodeName: { value: "", dataset: {} },
    fieldList: { nodes: [], replaceChildren(...nodes) { this.nodes = nodes; } },
  };
  const controls = [];
  const env = {
    state,
    els,
    panelMode,
    selectedModule: () => selected,
    catalogEntry: () => null,
    catalogFields: () => [],
    fieldRow: () => null,
    fieldHint: (text) => ({ text }),
    renderModuleControls: () => controls.push("controls"),
  };
  const names = Object.keys(env);
  const factory = new Function(...names, body + "\nreturn renderModuleForm;");
  const run = factory(...names.map((name) => env[name]));
  return {
    run,
    state,
    els,
    controls,
    setSelected(value) { selected = value; },
  };
}

test("blank toolbar add opens the operator dialog instead of reporting an empty module name", async () => {
  const h = loadCreateNode({ name: "", op: "Scale" });
  await h.run();
  assert.deepEqual(events(h.calls, "dialog"), [["dialog", "Scale", null]]);
  assert.equal(events(h.calls, "errors").length, 0);
  assert.equal(events(h.calls, "add").length, 0);
  assert.deepEqual(Object.keys(h.state.doc.modules), []);
  assert.equal(events(h.calls, "flush").length, 1);
});

test("selected module prefill opens the dialog instead of reporting that the name exists", async () => {
  const doc = emptyDoc();
  addModule(doc, [], "Scale", "Scale", [], []);
  const h = loadCreateNode({
    doc,
    name: "Scale",
    autoName: "Scale",
    scope: "[]",
    op: "Scale",
    selection: [{ kind: "module", path: [], name: "Scale" }],
  });
  await h.run();
  assert.deepEqual(events(h.calls, "dialog"), [["dialog", "Scale", null]]);
  assert.equal(events(h.calls, "errors").length, 0);
  assert.deepEqual(Object.keys(h.state.doc.modules), ["Scale"]);
  assert.equal(events(h.calls, "add").length, 0);
});

test("an explicitly typed new name still creates the local draft directly", async () => {
  const h = loadCreateNode({ name: "fresh", op: "Add" });
  await h.run();
  assert.equal(events(h.calls, "dialog").length, 0);
  assert.deepEqual(events(h.calls, "add"), [["add", [], "fresh", "Add", [], [], {}]]);
  assert.equal(h.state.doc.modules.fresh.op, "Add");
  assert.equal(h.state.drafts.has(JSON.stringify(["fresh"])), true);
  assert.deepEqual(events(h.calls, "errors"), [["errors", []]]);
  assert.deepEqual(h.state.selection, [{ kind: "module", path: [], name: "fresh" }]);
});

test("an explicit conflicting name reports exists and is never silently renamed", async () => {
  const doc = emptyDoc();
  addModule(doc, [], "taken", "Scale", [], []);
  const h = loadCreateNode({ doc, name: "taken", op: "Scale" });
  await h.run();
  assert.equal(events(h.calls, "dialog").length, 0);
  const errors = events(h.calls, "errors");
  assert.equal(errors.length, 1);
  assert.match(errors[0][1][0].message, /已存在/);
  assert.deepEqual(Object.keys(h.state.doc.modules), ["taken"]);
  assert.equal(h.state.drafts.size, 0);
});

test("explicitly retyping the selected name is a conflict, not an implicit dialog rename", async () => {
  const doc = emptyDoc();
  addModule(doc, [], "Scale", "Scale", [], []);
  const h = loadCreateNode({
    doc,
    name: "Scale",
    scope: "[]",
    op: "Scale",
    selection: [{ kind: "module", path: [], name: "Scale" }],
  });
  await h.run();
  assert.equal(events(h.calls, "dialog").length, 0);
  assert.equal(events(h.calls, "errors").length, 1);
  assert.match(events(h.calls, "errors")[0][1][0].message, /已存在/);
  assert.deepEqual(Object.keys(h.state.doc.modules), ["Scale"]);
});

test("an auto-filled name left after leaving its selection opens the dialog in the new scope", async () => {
  const doc = emptyDoc();
  addModule(doc, [], "Scale", "Scale", [], []);
  addSubgraph(doc, [], "block");
  const h = loadCreateNode({
    doc,
    path: ["block"],
    name: "Scale",
    autoName: "Scale",
    scope: "[]",
    op: "Scale",
  });
  await h.run();
  assert.deepEqual(events(h.calls, "dialog"), [["dialog", "Scale", null]]);
  assert.equal(events(h.calls, "errors").length, 0);
  assert.deepEqual(Object.keys(h.state.doc.modules.block.modules), []);
});

test("a name carried over from another scope never silently creates a node there", async () => {
  const doc = emptyDoc();
  addSubgraph(doc, [], "block");
  const h = loadCreateNode({ doc, path: ["block"], name: "carried", scope: "[]", op: "Add" });
  await h.run();
  assert.equal(events(h.calls, "dialog").length, 1);
  assert.equal(events(h.calls, "dialog")[0][2], null);
  assert.equal(events(h.calls, "errors").length, 0);
  assert.deepEqual(Object.keys(h.state.doc.modules.block.modules), []);
});

test("blank add before choosing an operator falls back to the first catalog operator", async () => {
  const h = loadCreateNode({ name: "", op: "", pendingOp: "" });
  await h.run();
  assert.deepEqual(events(h.calls, "dialog"), [["dialog", "Scale", null]]);
  assert.equal(h.state.pendingOp, "Scale");
  assert.equal(h.els.nodeOp.value, "Scale");
});

test("busy or locked views never flush, open the dialog or create a node", async () => {
  const h = loadCreateNode({ name: "", blocked: true });
  await h.run();
  assert.equal(events(h.calls, "flush").length, 0);
  assert.equal(events(h.calls, "dialog").length, 0);
  assert.equal(events(h.calls, "add").length, 0);
});

test("a rejected field flush stops the dialog path", async () => {
  const h = loadCreateNode({ name: "", flushed: false });
  await h.run();
  assert.equal(events(h.calls, "flush").length, 1);
  assert.equal(events(h.calls, "dialog").length, 0);
  assert.equal(events(h.calls, "add").length, 0);
});

test("pending field edits flush before the operator dialog opens", async () => {
  const h = loadCreateNode({ name: "", op: "Add" });
  await h.run();
  const order = h.calls.map((entry) => entry[0]);
  assert.ok(order.includes("flush"));
  assert.ok(order.includes("dialog"));
  assert.ok(order.indexOf("flush") < order.indexOf("dialog"));
  assert.equal(order.filter((kind) => kind === "dialog").length, 1);
});

test("switching scope resets the overview create form even with no selection", () => {
  const h = loadRenderModuleForm({ path: ["block"] });
  h.run();
  assert.equal(h.els.nodeName.value, "");
  h.els.nodeName.value = "typed";
  h.state.path = ["block", "deep"];
  h.run();
  assert.equal(h.els.nodeName.value, "");
  assert.equal(h.els.nodeName.dataset.autoName, undefined);
  assert.equal(h.els.nodeName.dataset.scope, JSON.stringify(["block", "deep"]));
  assert.ok(h.state.fieldRenderKey.includes("deep"));
});

test("a same-scope repaint keeps the name being typed", () => {
  const h = loadRenderModuleForm({ path: [] });
  h.run();
  h.els.nodeName.value = "typed";
  h.run();
  assert.equal(h.els.nodeName.value, "typed");
  assert.equal(h.els.nodeName.dataset.autoName, undefined);
});

test("a selected module prefill is marked as auto and cleared when the form resets", () => {
  const h = loadRenderModuleForm({ path: [] });
  h.setSelected({ name: "Scale", node: { op: "Scale" } });
  h.state.selection = [{ kind: "module", path: [], name: "Scale" }];
  h.run();
  assert.equal(h.els.nodeName.value, "Scale");
  assert.equal(h.els.nodeName.dataset.autoName, "Scale");
  assert.equal(h.els.nodeName.dataset.scope, "[]");
  h.setSelected(null);
  h.state.selection = [];
  h.state.path = ["sub"];
  h.run();
  assert.equal(h.els.nodeName.value, "");
  assert.equal(h.els.nodeName.dataset.autoName, undefined);
  assert.equal(h.els.nodeName.dataset.scope, JSON.stringify(["sub"]));
});

test("typing in the name input clears the selection-prefill marker and records the current scope", () => {
  const marker = 'els.nodeName.addEventListener("input", () => {';
  const start = appSource.indexOf(marker);
  assert.notEqual(start, -1, "nodeName input binding must exist");
  const end = appSource.indexOf("});", start);
  assert.notEqual(end, -1, "nodeName input binding must close");
  const handler = appSource.slice(start + marker.length, end);
  const state = { path: ["block", "leaf"] };
  const els = { nodeName: { value: "typed", dataset: { autoName: "Scale", scope: "[]" } } };
  const factory = new Function("state", "els", handler);
  factory(state, els);
  assert.equal(Object.hasOwn(els.nodeName.dataset, "autoName"), false);
  assert.equal(els.nodeName.dataset.scope, JSON.stringify(state.path));
});
