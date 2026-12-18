// tests/js/note-tips.test.mjs — hover notes: timing, content, nested scopes,
// viewport avoidance, safety, delegated DOM behaviour and native-title handling.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  installNoteTips,
  NOTE_TIP_DELAY,
  computeNoteTipPosition,
} from "../../src/vari_ai/app/static/note-tips.mjs";

const STATIC_DIR = fileURLToPath(new URL("../../src/vari_ai/app/static/", import.meta.url));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- tiny fake DOM -------------------------------------------------------
// The suite runs without jsdom, like the other tests/js files.  This fake keeps
// real bubbling/capture dispatch, a parent chain, attributes, textContent and
// rects so note-tips can be exercised exactly as a browser would drive it.

class FakeTarget {
  constructor() { this.listeners = []; }
  addEventListener(type, fn, opts) {
    const capture = Boolean(opts && typeof opts === "object" ? opts.capture : opts);
    this.listeners.push({ type, fn, capture });
  }
  removeEventListener(type, fn, opts) {
    const capture = Boolean(opts && typeof opts === "object" ? opts.capture : opts);
    this.listeners = this.listeners.filter((entry) => !(entry.type === type && entry.fn === fn && entry.capture === capture));
  }
  dispatchEvent(event) { dispatchOn(this, event); return !event.defaultPrevented; }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.target = init.target || null;
    this.currentTarget = null;
    this.bubbles = init.bubbles !== false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

function dispatchOn(target, event) {
  if (!event.target) event.target = target;
  const path = [];
  let node = target;
  while (node) { path.push(node); node = node.parentNode; }
  const call = (current, capture) => {
    if (event.propagationStopped) return;
    for (const entry of [...(current.listeners || [])]) {
      if (entry.type !== event.type || entry.capture !== capture) continue;
      event.currentTarget = current;
      entry.fn.call(current, event);
      if (event.propagationStopped) return;
    }
  };
  for (let i = path.length - 1; i >= 0; i -= 1) {
    call(path[i], true);
    if (event.propagationStopped) return;
  }
  if (event.bubbles === false) { call(target, false); return; }
  for (let i = 0; i < path.length; i += 1) {
    call(path[i], false);
    if (event.propagationStopped) return;
  }
}

function selectorMatches(node, selector) {
  return selector.split(",").some((part) => {
    const tokens = part.trim().match(/[.#]?[\w-]+|\[[^\]]+\]/g) || [];
    if (tokens.length === 0) return false;
    return tokens.every((token) => {
      if (token.startsWith(".")) return node.classes.has(token.slice(1));
      if (token.startsWith("#")) return node.getAttribute("id") === token.slice(1);
      if (token.startsWith("[")) {
        const match = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(token);
        if (!match) return false;
        const value = node.getAttribute(match[1]);
        return match[2] === undefined ? value !== null : value === match[2];
      }
      return node.localName === token.toLowerCase();
    });
  });
}

class FakeElement extends FakeTarget {
  constructor(tag, doc) {
    super();
    this.localName = String(tag).toLowerCase();
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.children = [];
    this.attributes = new Map();
    this.classes = new Set();
    this.style = {};
    this._text = "";
    this.hidden = false;
    this._rect = null;
    this._offsetWidth = null;
    this._offsetHeight = null;
    this.classList = {
      contains: (name) => this.classes.has(name),
      add: (...names) => { for (const name of names) this.classes.add(name); this._syncClass(); },
      remove: (...names) => { for (const name of names) this.classes.delete(name); this._syncClass(); },
      toggle: (name, force) => {
        const on = force === undefined ? !this.classes.has(name) : Boolean(force);
        if (on) this.classes.add(name); else this.classes.delete(name);
        this._syncClass();
        return on;
      },
    };
  }
  _syncClass() { this.attributes.set("class", [...this.classes].join(" ")); }
  setAttribute(name, value) {
    const key = String(name);
    const text = String(value);
    this.attributes.set(key, text);
    if (key === "class") this.classes = new Set(text.split(/\s+/).filter(Boolean));
  }
  getAttribute(name) {
    const key = String(name);
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }
  removeAttribute(name) {
    const key = String(name);
    this.attributes.delete(key);
    if (key === "class") this.classes.clear();
  }
  get className() { return this.getAttribute("class") || ""; }
  set className(value) { this.setAttribute("class", value); }
  get textContent() {
    if (this.children.length === 0) return this._text;
    let out = this._text;
    for (const child of this.children) out += child.textContent;
    return out;
  }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = value === null || value === undefined ? "" : String(value);
  }
  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (!child) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const index = ref ? this.children.indexOf(ref) : -1;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) {
      this.children.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = "";
    for (const node of nodes) this.appendChild(node);
  }
  contains(node) {
    let cur = node;
    while (cur) { if (cur === this) return true; cur = cur.parentNode; }
    return false;
  }
  get isConnected() {
    let cur = this;
    while (cur) { if (cur._isDocument) return true; cur = cur.parentNode; }
    return false;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children || [];
    return siblings[siblings.indexOf(this) + 1] || null;
  }
  get firstChild() { return this.children[0] || null; }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (selectorMatches(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() {
    if (!this._rect) return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0 };
    return { ...this._rect };
  }
  get offsetWidth() { return this._offsetWidth !== null ? this._offsetWidth : (this._rect ? this._rect.width : 0); }
  get offsetHeight() { return this._offsetHeight !== null ? this._offsetHeight : (this._rect ? this._rect.height : 0); }
}

class FakeDocument extends FakeTarget {
  constructor(win) {
    super();
    this._isDocument = true;
    this.defaultView = win;
    this.parentNode = win;
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.documentElement.parentNode = this;
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createElementNS(ns, tag) { return new FakeElement(tag, this); }
  contains(node) {
    let cur = node;
    while (cur) { if (cur === this) return true; cur = cur.parentNode; }
    return false;
  }
  querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
  querySelector(selector) { return this.documentElement.querySelector(selector); }
  get clientWidth() { return this.defaultView.innerWidth; }
  get clientHeight() { return this.defaultView.innerHeight; }
}

class FakeWindow extends FakeTarget {
  constructor(width, height) {
    super();
    this.innerWidth = width;
    this.innerHeight = height;
    this.parentNode = null;
  }
}

function rectOf(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
}
function setRect(node, left, top, width, height) { node._rect = rectOf(left, top, width, height); return node; }
function makeEnv(width = 1200, height = 800) {
  const win = new FakeWindow(width, height);
  const doc = new FakeDocument(win);
  const canvas = doc.createElement("div");
  canvas.setAttribute("id", "canvas");
  doc.body.appendChild(canvas);
  return { win, doc, canvas };
}
function ownTitle(node) {
  for (const child of node.children || []) {
    if (String(child.localName || "").toLowerCase() === "title") return child;
  }
  return null;
}
function fire(target, type, init = {}) {
  const event = new FakeEvent(type, { clientX: 200, clientY: 200, pointerId: 1, ...init });
  target.dispatchEvent(event);
  return event;
}
function el(doc, tag, attrs = {}, title) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  if (title !== undefined) {
    const titleEl = doc.createElement("title");
    titleEl.textContent = title;
    node.appendChild(titleEl);
  }
  return node;
}
function bucket(env, kind, name, path, title, cls) {
  const attrs = { "data-note-kind": kind, "data-note-name": name, "data-note-path": JSON.stringify(path) };
  if (cls) attrs.class = cls;
  return el(env.doc, "g", attrs, title);
}
function install(env, getContext, delayMs = 25) {
  const controller = installNoteTips({ root: env.canvas, getContext, delayMs });
  controller.element._offsetWidth = 320;
  controller.element._offsetHeight = 180;
  return controller;
}
const isHidden = (value) => (value && value.element ? value.element : value).hidden === true;

// ---- shared public fixtures ----------------------------------------------

function moduleFixture() {
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32", shape: [2, "N"] }, y: { dtype: "float32" } },
    modules: {
      outer: {
        description: "外层子图说明",
        paramDefs: {
          hidden: { type: "int", min: 1, default: 128, description: "隐藏宽度" },
          axisParam: { type: "int", default: 1, description: "拼接轴" },
        },
        params: { hidden: 96 },
        variables: {
          x: { dtype: "float32", shape: [2, "N"], description: "外层 x" },
          y: { dtype: "float32", shape: [2, "N"] },
        },
        modules: {
          proj: {
            op: "Project", inputs: ["x"], outputs: ["y"],
            description: "本实例\n把宽度投影出来",
            params: { width: { $param: "hidden" } },
          },
          join: { op: "concat", inputs: ["x", "x"], outputs: ["y"], axis: { $param: "axisParam" } },
          plainConcat: { op: "concat", inputs: ["x", "x"], outputs: ["y"] },
        },
      },
    },
  };
  const ops = [
    {
      op: "Project", source: "def Project(x): ...",
      description: "按 width 重新塑形。\n第二行",
      paramDefs: {
        width: { type: "int", min: 1, default: 64, description: "宽" },
        active: { type: "bool", default: true, description: "启用" },
        bias: { type: "float", required: true, description: "偏置" },
        mode: { type: "enum", choices: ["fast", "safe"], default: "safe", description: "模式" },
      },
      fields: [],
    },
    {
      op: "concat",
      description: "沿轴拼接",
      fields: [{ name: "axis", type: "int", nullable: true, required: false, default: null }],
    },
  ];
  const scopeShapes = { "": { x: [2, "N"] }, outer: { x: [2, "N"], y: [2, "N"] } };
  return { doc, ops, scopeShapes };
}

function nestedFixture() {
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32", shape: [2], description: "root x" } },
    modules: {
      outer: {
        description: "外层说明",
        paramDefs: {
          k: { type: "int", default: 7, description: "外层 k" },
          axisParam: { type: "int", default: 2, description: "仅外层" },
        },
        params: { k: 5 },
        variables: { x: { dtype: "float32", shape: [3], description: "outer x" } },
        modules: {
          m: { op: "Project", inputs: [], outputs: [], description: "outer m desc", params: { width: { $param: "k" } } },
          inner: {
            description: "内层说明",
            paramDefs: {
              k: { type: "int", default: 9, description: "内层 k" },
              width: { type: "int", description: "宽" },
            },
            params: { k: { $param: "k" }, width: 64 },
            variables: { x: { dtype: "float32", shape: [4], description: "inner x" } },
            modules: {
              deep: {
                op: "Project", inputs: [], outputs: [], description: "deep desc",
                params: { width: { $param: "width" }, extra: { $param: "k" }, leak: { $param: "axisParam" } },
              },
            },
          },
        },
      },
    },
  };
  const ops = [{
    op: "Project", description: "定义说明",
    paramDefs: {
      width: { type: "int", default: 1, description: "宽" },
      extra: { type: "int", default: 0, description: "额外" },
      leak: { type: "int", default: 0, description: "不应越级" },
    },
  }];
  const scopeShapes = { "": { x: [2] }, outer: { x: [3] }, "outer/inner": { x: [4] } };
  return { doc, ops, scopeShapes };
}

function previewFixture(env) {
  const outer = bucket(env, "subgraph", "outer", [], "outer（子图，单击选中，双击进入）", "node subgraph");
  setRect(outer, 120, 100, 260, 180);
  const preview = el(env.doc, "div", { class: "sg-preview" });
  outer.appendChild(preview);
  const content1 = el(env.doc, "g", { class: "sg-preview-content" });
  preview.appendChild(content1);
  const miniVar = el(env.doc, "g", { class: "sg-mini-var" }, "x");
  miniVar.appendChild(el(env.doc, "text", { class: "sg-mini-var-name" }, "x…"));
  setRect(miniVar, 150, 160, 80, 28);
  const miniModule = el(env.doc, "g", { class: "sg-mini-node" }, "m · Project");
  miniModule.appendChild(el(env.doc, "text", { class: "sg-mini-name" }, "m"));
  setRect(miniModule, 160, 220, 120, 60);
  content1.append(miniVar, miniModule);
  const open = el(env.doc, "g", { class: "sg-mini-node sg-mini-subgraph sg-mini-open" }, "inner");
  open.appendChild(el(env.doc, "text", { class: "sg-mini-name sg-mini-open-name" }, "inner"));
  setRect(open, 150, 300, 230, 180);
  const content2 = el(env.doc, "g", { class: "sg-preview-content" });
  open.appendChild(content2);
  const deepVar = el(env.doc, "g", { class: "sg-mini-var" }, "x");
  setRect(deepVar, 160, 380, 70, 24);
  const deepModule = el(env.doc, "g", { class: "sg-mini-node" }, "deep · Project");
  setRect(deepModule, 170, 430, 120, 60);
  content2.append(deepVar, deepModule);
  content1.appendChild(open);
  env.canvas.appendChild(outer);
  return { outer, preview, content1, miniVar, miniModule, open, deepVar, deepModule };
}

// ---- exports and contract shape ------------------------------------------

test("exports installNoteTips, the 350ms delay constant and the pure position helper", () => {
  assert.equal(typeof installNoteTips, "function");
  assert.equal(NOTE_TIP_DELAY, 350);
  assert.equal(typeof computeNoteTipPosition, "function");
});

test("missing arguments return an inert controller instead of throwing", () => {
  const controller = installNoteTips({});
  assert.equal(typeof controller.hide, "function");
  assert.equal(typeof controller.destroy, "function");
  controller.hide();
  controller.destroy();
});

test("hover computes lazily, is idempotent per root and reads the latest doc at show time", async (t) => {
  const env = makeEnv();
  const doc = { version: 2, variables: { x: { dtype: "float32", shape: [2], description: "旧说明" } }, modules: {} };
  const g = bucket(env, "variable", "x", [], "x · 2（固定）", "variable");
  env.canvas.appendChild(g);
  let calls = 0;
  const getContext = () => {
    calls += 1;
    return { doc, path: [], ops: [], shapes: { x: [2] }, scopeShapes: { "": { x: [2] } } };
  };
  const first = install(env, getContext, 25);
  const second = install(env, getContext, 25);
  t.after(() => first.destroy());
  assert.equal(first, second, "installing twice on one root reuses the controller");
  assert.equal(calls, 0);
  fire(g, "pointerover");
  assert.equal(calls, 0, "hover start does not compute anything");
  await wait(5);
  assert.equal(calls, 0);
  assert.equal(isHidden(first), true);
  doc.variables.x.description = "新说明\n第二行";
  await wait(45);
  assert.equal(calls, 1);
  assert.equal(isHidden(first), false);
  assert.match(first.element.textContent, /新说明\n第二行/);
  assert.equal(env.doc.querySelectorAll(".note-tip").length, 1);
  fire(g, "pointermove", { clientX: 210, clientY: 210 });
  fire(g, "pointermove", { clientX: 220, clientY: 220 });
  await wait(10);
  assert.equal(calls, 1, "pointer moves over the same note do not recompute");
});

test("the default delay keeps the note hidden before about 350ms and shows it after", async (t) => {
  const env = makeEnv();
  const doc = { version: 2, variables: { x: { dtype: "float32", shape: [1], description: "慢一点" } }, modules: {} };
  const g = bucket(env, "variable", "x", [], "x · 1", "variable");
  env.canvas.appendChild(g);
  let calls = 0;
  const controller = installNoteTips({ root: env.canvas, getContext: () => { calls += 1; return { doc, path: [], ops: [], shapes: { x: [1] }, scopeShapes: {} }; } });
  controller.element._offsetWidth = 320;
  controller.element._offsetHeight = 180;
  t.after(() => controller.destroy());
  fire(g, "pointerover");
  await wait(200);
  assert.equal(calls, 0, "nothing is computed during the early part of the delay");
  assert.equal(isHidden(controller), true);
  await wait(240);
  assert.equal(calls, 1);
  assert.equal(isHidden(controller), false);
});

// ---- variable notes -------------------------------------------------------

test("variable note shows name, type, pinned shape, dtype, multiline description safely and suppresses native titles", async (t) => {
  const env = makeEnv();
  const unsafe = "第一行\n第二行 <img src=x onerror=alert(1)> <script>alert(2)</script> & <b>bold</b>";
  const doc = {
    version: 2,
    variables: {
      x: { dtype: "float32", shape: [2, "N"], description: unsafe },
      y: { dtype: "float32" },
    },
    modules: {},
  };
  const x = bucket(env, "variable", "x", [], "x · 2, N（固定）", "variable");
  x.setAttribute("aria-label", "x · 2, N（固定）");
  const y = bucket(env, "variable", "y", [], "y · B, N", "variable");
  x.appendChild(el(env.doc, "rect", { class: "chip" }));
  setRect(x, 100, 100, 120, 30);
  setRect(y, 100, 160, 120, 30);
  env.canvas.append(x, y);
  const controller = install(env, () => ({
    doc, path: [], ops: [],
    shapes: { x: [2, "N"], y: ["B", "N"] },
    scopeShapes: { "": { x: [2, "N"], y: ["B", "N"] } },
  }));
  t.after(() => controller.destroy());
  fire(x, "pointerover", { clientX: 150, clientY: 115 });
  await wait(50);
  const tip = controller.element;
  assert.equal(isHidden(tip), false);
  assert.equal(tip.getAttribute("role"), "tooltip");
  const text = tip.textContent;
  assert.ok(text.includes("变量"));
  assert.ok(text.includes("x"));
  assert.ok(text.includes("2, N"));
  assert.ok(text.includes("float32"));
  assert.ok(text.includes("固定"));
  const desc = tip.querySelector(".note-tip-desc");
  assert.equal(desc.textContent, unsafe);
  assert.ok(tip.textContent.includes("第一行\n第二行"));
  assert.equal(tip.querySelectorAll("img,script,b").length, 0, "markup is text, never elements");
  assert.equal(ownTitle(x), null, "native title is suppressed while the note is open");
  assert.equal(x.getAttribute("aria-label"), "x · 2, N（固定）", "aria-label is preserved");
  assert.equal(tip.querySelector(".note-tip-hint"), null, "no duplicate hint text for a pinned variable");
  // Switching straight to y restores x and shows the derived shape for y.
  fire(y, "pointerover", { clientX: 150, clientY: 175 });
  assert.equal(ownTitle(x).textContent, "x · 2, N（固定）");
  assert.equal(isHidden(tip), true);
  await wait(50);
  assert.equal(isHidden(tip), false);
  const yText = tip.textContent;
  assert.ok(yText.includes("y"));
  assert.ok(yText.includes("B, N"));
  assert.ok(yText.includes("推导"));
  assert.ok(!yText.includes("固定"));
  assert.equal(ownTitle(y), null);
  fire(y, "pointerout", { relatedTarget: env.canvas });
  assert.equal(isHidden(tip), true);
  assert.equal(ownTitle(y).textContent, "y · B, N");
});

test("getContext failures or empty contexts are contained and restore the held title", async (t) => {
  const env = makeEnv();
  const g = bucket(env, "variable", "x", [], "x", "variable");
  env.canvas.appendChild(g);
  let mode = "throw";
  const controller = install(env, () => {
    if (mode === "throw") throw new Error("boom");
    return null;
  }, 15);
  t.after(() => controller.destroy());
  fire(g, "pointerover");
  assert.equal(ownTitle(g), null, "title is held while the delayed compute is pending");
  await wait(45);
  assert.equal(isHidden(controller), true);
  assert.equal(ownTitle(g).textContent, "x", "restored after a compute failure");
  mode = "null";
  fire(g, "pointerover");
  await wait(45);
  assert.equal(isHidden(controller), true);
  assert.equal(ownTitle(g).textContent, "x");
});

// ---- operator notes -------------------------------------------------------

test("operator note shows definition and instance descriptions, parameter values, references, defaults and required gaps", async (t) => {
  const env = makeEnv();
  const { doc, ops, scopeShapes } = moduleFixture();
  const g = bucket(env, "module", "proj", ["outer"], "proj · Project", "node module");
  env.canvas.appendChild(g);
  const controller = install(env, () => ({ doc, path: ["outer"], ops, shapes: {}, scopeShapes }));
  t.after(() => controller.destroy());
  fire(g, "pointerover");
  await wait(50);
  const tip = controller.element;
  assert.equal(isHidden(tip), false);
  const text = tip.textContent;
  assert.ok(text.includes("算子"));
  assert.ok(text.includes("proj"));
  assert.ok(text.includes("Project"));
  assert.ok(text.includes("outer"));
  assert.ok(text.includes("本实例\n把宽度投影出来"), "instance description keeps its newline");
  assert.ok(text.includes("按 width 重新塑形。\n第二行"), "operator definition description keeps its newline");
  assert.equal(tip.querySelector("[data-note-desc=\"instance\"]").textContent, "本实例\n把宽度投影出来");
  assert.equal(tip.querySelector("[data-note-desc=\"definition\"]").textContent, "按 width 重新塑形。\n第二行");
  const params = tip.querySelectorAll(".note-tip-param");
  assert.deepEqual(params.map((p) => p.getAttribute("data-param")), ["width", "active", "bias", "mode"]);
  const row = (name) => tip.querySelector(`.note-tip-param[data-param="${name}"]`);
  assert.equal(row("width").querySelector(".note-tip-param-value").textContent, "96");
  assert.match(row("width").querySelector(".note-tip-param-origin").textContent, /引用 hidden/);
  assert.equal(row("width").querySelector(".note-tip-param-desc").textContent, "宽");
  assert.ok(row("width").className.includes("is-reference"));
  assert.equal(row("active").querySelector(".note-tip-param-value").textContent, "true");
  assert.match(row("active").querySelector(".note-tip-param-origin").textContent, /默认/);
  const bias = row("bias");
  assert.match(bias.querySelector(".note-tip-param-origin").textContent, /必填/);
  assert.ok(bias.className.includes("is-missing"));
  assert.match(row("mode").textContent, /fast/);
  assert.match(row("mode").textContent, /safe/);
  assert.ok(text.includes("输入 1"), "port summary lists inputs");
  assert.ok(text.includes("输出 1"), "port summary lists outputs");
  assert.ok(text.includes("输出形状"), "known output shapes are useful extra information");
});

test("built-in concat shows its top-level axis by reference or default 0", async (t) => {
  const env = makeEnv();
  const { doc, ops, scopeShapes } = moduleFixture();
  const join = bucket(env, "module", "join", ["outer"], "join · concat", "node module");
  const plain = bucket(env, "module", "plainConcat", ["outer"], "plainConcat · concat", "node module");
  env.canvas.append(join, plain);
  const controller = install(env, () => ({ doc, path: ["outer"], ops, shapes: {}, scopeShapes }));
  t.after(() => controller.destroy());
  fire(join, "pointerover");
  await wait(50);
  let row = controller.element.querySelector(".note-tip-param[data-param=\"axis\"]");
  assert.ok(row, "axis is rendered as a parameter row");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "1");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /引用 axisParam/);
  fire(plain, "pointerover");
  await wait(50);
  row = controller.element.querySelector(".note-tip-param[data-param=\"axis\"]");
  assert.ok(row, "axis default is still shown when the node omits it");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "0");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /默认/);
});

test("hovering reads only the target scope: no sibling walk, no fetch and no computation while hidden", async (t) => {
  const env = makeEnv();
  const modules = {
    target: { op: "Project", inputs: [], outputs: [], description: "目标说明", params: { width: 8 } },
  };
  Object.defineProperty(modules, "poison", { enumerable: true, get() { throw new Error("whole graph walked"); } });
  const doc = { version: 2, variables: {}, modules };
  Object.defineProperty(doc, "solve", { enumerable: true, get() { throw new Error("solve touched"); } });
  const g = bucket(env, "module", "target", [], "target · Project", "node module");
  env.canvas.appendChild(g);
  const ops = [{ op: "Project", description: "定义", paramDefs: { width: { type: "int", default: 64 } } }];
  const savedFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => { fetchCalls += 1; throw new Error("network forbidden"); };
  t.after(() => { globalThis.fetch = savedFetch; });
  const controller = install(env, () => ({ doc, path: [], ops, shapes: {}, scopeShapes: {} }));
  t.after(() => controller.destroy());
  fire(g, "pointerover");
  await wait(50);
  assert.equal(isHidden(controller), false);
  assert.match(controller.element.textContent, /目标说明/);
  assert.equal(fetchCalls, 0);
});

// ---- nested scopes, params and expanded previews -------------------------

test("expanded preview nodes derive nested scope paths from ancestor groups and resolve isolated shapes, params and descriptions", async (t) => {
  const env = makeEnv();
  const { doc, ops, scopeShapes } = nestedFixture();
  const dom = previewFixture(env);
  let calls = 0;
  const controller = install(env, () => { calls += 1; return { doc, path: [], ops, shapes: { x: [2] }, scopeShapes }; });
  t.after(() => controller.destroy());
  // A. mini variable inside the expanded outer subgraph -> scope ["outer"].
  fire(dom.miniVar, "pointerover", { clientX: 170, clientY: 170 });
  await wait(50);
  assert.equal(isHidden(controller.element), false);
  let text = controller.element.textContent;
  assert.ok(text.includes("outer x"), "uses the outer scope description");
  assert.ok(!text.includes("root x"), "never borrows the root description");
  assert.ok(text.includes("3"), "uses the outer scope shape table");
  assert.ok(text.includes("变量"));
  assert.ok(text.includes("固定"));
  assert.equal(ownTitle(dom.outer), null, "ancestor native title is suppressed too");
  assert.equal(ownTitle(dom.miniVar), null);
  fire(dom.miniVar, "pointerout", { relatedTarget: env.canvas });
  assert.equal(isHidden(controller.element), true);
  assert.ok(ownTitle(dom.outer), "ancestor title is restored after leaving");
  assert.ok(ownTitle(dom.miniVar));
  // B. mini variable inside the nested open preview -> scope ["outer", "inner"].
  fire(dom.deepVar, "pointerover", { clientX: 180, clientY: 390 });
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("inner x"), "inner shadowing variable description wins");
  assert.ok(text.includes("outer / inner"), "scope path is shown for nested preview nodes");
  assert.ok(text.includes("4"), "innermost scope shape table wins");
  assert.ok(!text.includes("outer x"));
  assert.equal(ownTitle(dom.outer), null);
  assert.equal(ownTitle(dom.open), null);
  fire(dom.deepVar, "pointerout", { relatedTarget: env.canvas });
  assert.ok(ownTitle(dom.open));
  // C. operator mini node in the outer preview -> outer module + reference to outer params.
  fire(dom.miniModule, "pointerover", { clientX: 190, clientY: 250 });
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("算子"));
  assert.ok(text.includes("Project"));
  assert.ok(text.includes("outer m desc"));
  let row = controller.element.querySelector(".note-tip-param[data-param=\"width\"]");
  assert.ok(row);
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "5");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /引用 k/);
  // D. the nested subgraph instance itself (mini-open) -> its own resolved params.
  fire(dom.open, "pointerover", { clientX: 180, clientY: 320 });
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("子图"));
  assert.ok(text.includes("inner"));
  assert.ok(text.includes("内层说明"));
  assert.ok(text.includes("outer"));
  row = controller.element.querySelector(".note-tip-param[data-param=\"k\"]");
  assert.ok(row, "the nested instance lists k");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "5");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /引用 k/);
  row = controller.element.querySelector(".note-tip-param[data-param=\"width\"]");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "64");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /实例值/);
  // E. operator inside the inner scope: resolves direct parent params only, never leapfrogs.
  fire(dom.deepModule, "pointerover", { clientX: 190, clientY: 450 });
  await wait(50);
  row = controller.element.querySelector(".note-tip-param[data-param=\"width\"]");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "64");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /引用 width/);
  row = controller.element.querySelector(".note-tip-param[data-param=\"extra\"]");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "5", "inner k resolves through explicit passing");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /引用 k/);
  row = controller.element.querySelector(".note-tip-param[data-param=\"leak\"]");
  assert.ok(row);
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "未解析", "grandparent params are never reached directly");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /未解析/);
  assert.ok(!row.querySelector(".note-tip-param-value").textContent.includes("2"));
  assert.ok(calls >= 5);
  // F. hovering the expanded subgraph card itself keeps the useful title hint.
  fire(dom.outer, "pointerover", { clientX: 140, clientY: 130 });
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("子图"));
  assert.ok(text.includes("外层说明"));
  row = controller.element.querySelector(".note-tip-param[data-param=\"k\"]");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "5");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /实例值/);
  row = controller.element.querySelector(".note-tip-param[data-param=\"axisParam\"]");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "2");
  assert.match(row.querySelector(".note-tip-param-origin").textContent, /默认/);
  const hint = controller.element.querySelector(".note-tip-hint");
  assert.ok(hint, "the subgraph interaction text from the native title is kept");
  assert.match(hint.textContent, /单击选中/);
  assert.match(hint.textContent, /双击进入/);
});

test("expanded preview nodes are hit-tested from pointer geometry because previews ignore pointer events", async (t) => {
  const env = makeEnv();
  const { doc, ops, scopeShapes } = nestedFixture();
  const dom = previewFixture(env);
  let calls = 0;
  const controller = install(env, () => { calls += 1; return { doc, path: [], ops, shapes: { x: [2] }, scopeShapes }; });
  t.after(() => controller.destroy());
  // Real browsers deliver pointerover with the expanded group as target: the preview
  // subtree is pointer-events:none, so the mini mark under the cursor is not the event target.
  fire(dom.outer, "pointerover", { clientX: 180, clientY: 170 });
  await wait(50);
  let text = controller.element.textContent;
  assert.ok(text.includes("outer x"), "the mini variable under the pointer wins over the card");
  assert.ok(text.includes("3"));
  assert.ok(!text.includes("外层说明"));
  assert.equal(calls, 1);
  // Moving to a nested mini mark inside the SAME event target switches without pointerout/over.
  fire(dom.outer, "pointermove", { clientX: 180, clientY: 390 });
  assert.equal(isHidden(controller), true, "switching preview marks resets the dwell delay");
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("inner x"), "the innermost mini variable inside the open panel wins");
  assert.ok(text.includes("outer / inner"));
  assert.equal(calls, 2);
  // Inside the open panel but not on an inner mini mark -> the nested subgraph note.
  fire(dom.outer, "pointermove", { clientX: 200, clientY: 320 });
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("子图"));
  assert.ok(text.includes("内层说明"));
  assert.equal(calls, 3);
  // The outer header area -> the outer subgraph note with its preserved interaction hint.
  fire(dom.outer, "pointermove", { clientX: 130, clientY: 110 });
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("子图"));
  assert.ok(text.includes("外层说明"));
  assert.ok(controller.element.querySelector(".note-tip-hint"));
  assert.equal(calls, 4);
  // Moving onto empty canvas cancels it again.
  fire(env.canvas, "pointermove", { clientX: 5, clientY: 5 });
  assert.equal(isHidden(controller), true);
  assert.ok(ownTitle(dom.outer));
});

test("legacy data-kind/data-name groups, inherited variables and JSON-keyed scope tables still resolve", async (t) => {
  const env = makeEnv();
  const { doc, ops } = moduleFixture();
  doc.variables.rootonly = { dtype: "float32", shape: [8], description: "根变量" };
  const moduleGroup = el(env.doc, "g", { class: "node module", "data-kind": "module", "data-name": "proj" }, "proj · Project");
  const variableGroup = el(env.doc, "g", { class: "variable", "data-kind": "variable", "data-name": "x" }, "x · 2, N（固定）");
  const inheritedGroup = el(env.doc, "g", { class: "variable", "data-kind": "variable", "data-name": "rootonly" }, "rootonly · 8（固定）");
  env.canvas.append(moduleGroup, variableGroup, inheritedGroup);
  const tables = { "[\"outer\"]": { x: [2, "N"], rootonly: [8] } };
  const controller = install(env, () => ({ doc, path: ["outer"], ops, shapes: {}, scopeShapes: tables }));
  t.after(() => controller.destroy());
  fire(moduleGroup, "pointerover");
  await wait(50);
  let text = controller.element.textContent;
  assert.ok(text.includes("本实例\n把宽度投影出来"), "legacy groups use the context path for the scope");
  const widthRow = controller.element.querySelector(".note-tip-param[data-param=\"width\"]");
  assert.ok(widthRow);
  assert.equal(widthRow.querySelector(".note-tip-param-value").textContent, "96");
  fire(variableGroup, "pointerover");
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("2, N"), "JSON.stringify-keyed scope tables are accepted");
  assert.ok(text.includes("外层 x"));
  fire(inheritedGroup, "pointerover");
  await wait(50);
  text = controller.element.textContent;
  assert.ok(text.includes("根变量"));
  assert.ok(text.includes("8"));
  assert.match(text, /外层作用域|外层/, "an inherited variable names its declaring scope");
  assert.ok(text.includes("固定"), "pinned state comes from the declaring variable");
});

test("an explicit ancestor data-note-path on a preview node wins over derivation", async (t) => {
  const env = makeEnv();
  const { doc, ops, scopeShapes } = nestedFixture();
  const dom = previewFixture(env);
  dom.deepVar.setAttribute("data-note-kind", "variable");
  dom.deepVar.setAttribute("data-note-name", "x");
  dom.deepVar.setAttribute("data-note-path", JSON.stringify(["outer", "inner"]));
  const controller = install(env, () => ({ doc, path: [], ops, shapes: {}, scopeShapes }));
  t.after(() => controller.destroy());
  fire(dom.deepVar, "pointerover");
  await wait(50);
  assert.ok(controller.element.textContent.includes("inner x"));
  assert.ok(controller.element.textContent.includes("outer / inner"));
});

// ---- timing, hiding and delegated events ---------------------------------

test("leaving early, leaving, scroll, Escape and blur hide the note and give native titles back", async (t) => {
  const env = makeEnv();
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32", shape: [2], description: "说明 x" }, y: { dtype: "float32", shape: [3], description: "说明 y" } },
    modules: {},
  };
  const x = bucket(env, "variable", "x", [], "x · 2", "variable");
  const y = bucket(env, "variable", "y", [], "y · 3", "variable");
  const child = el(env.doc, "rect", { class: "chip" });
  x.appendChild(child);
  setRect(x, 100, 100, 100, 30);
  setRect(y, 100, 160, 100, 30);
  env.canvas.append(x, y);
  let calls = 0;
  const controller = install(env, () => { calls += 1; return { doc, path: [], ops: [], shapes: { x: [2], y: [3] }, scopeShapes: { "": { x: [2], y: [3] } } }; });
  t.after(() => controller.destroy());
  // 1. Leave before the delay: nothing computed, title restored.
  fire(x, "pointerover");
  assert.equal(ownTitle(x), null);
  fire(x, "pointerout", { relatedTarget: env.canvas });
  assert.ok(ownTitle(x));
  await wait(50);
  assert.equal(calls, 0);
  assert.equal(isHidden(controller), true);
  // 2. Show, then leave to the canvas.
  fire(x, "pointerover");
  await wait(50);
  assert.equal(calls, 1);
  assert.equal(isHidden(controller), false);
  fire(x, "pointerout", { relatedTarget: env.canvas });
  assert.equal(isHidden(controller), true);
  assert.equal(ownTitle(x).textContent, "x · 2");
  // 3. Moving onto a child of the same item keeps the note open.
  fire(x, "pointerover");
  await wait(50);
  assert.equal(calls, 2);
  fire(x, "pointerout", { relatedTarget: child });
  assert.equal(isHidden(controller), false, "a child of the same item is not a leave");
  fire(child, "pointerover");
  await wait(10);
  assert.equal(isHidden(controller), false);
  assert.equal(calls, 2);
  fire(x, "pointerout", { relatedTarget: null });
  assert.equal(isHidden(controller), true);
  assert.ok(ownTitle(x));
  // 4. Escape on the document closes a visible note; Escape while pending cancels it.
  fire(x, "pointerover");
  await wait(50);
  assert.equal(calls, 3);
  fire(env.doc, "keydown", { key: "Escape" });
  assert.equal(isHidden(controller), true);
  assert.equal(ownTitle(x).textContent, "x · 2");
  fire(x, "pointerover");
  fire(env.canvas, "keydown", { key: "Escape" });
  await wait(50);
  assert.equal(calls, 3, "cancelling a pending note never computes it");
  assert.equal(isHidden(controller), true);
  // 5. Scrolling cancels both a shown note and a pending one.
  fire(x, "pointerover");
  await wait(50);
  assert.equal(calls, 4);
  fire(env.canvas, "scroll", { bubbles: false });
  assert.equal(isHidden(controller), true);
  assert.ok(ownTitle(x));
  fire(x, "pointerover");
  fire(env.canvas, "scroll", { bubbles: false });
  await wait(50);
  assert.equal(calls, 4);
  assert.equal(isHidden(controller), true);
  // 6. Window blur hides.
  fire(x, "pointerover");
  await wait(50);
  assert.equal(calls, 5);
  fire(env.win, "blur");
  assert.equal(isHidden(controller), true);
  assert.ok(ownTitle(x));
});

test("Escape is consumed only while a note is actually visible and no dialog, form or drag owns the key", async (t) => {
  const env = makeEnv();
  const doc = { version: 2, variables: { x: { dtype: "float32", shape: [2], description: "说明" } }, modules: {} };
  const x = bucket(env, "variable", "x", [], "x · 2", "variable");
  const input = el(env.doc, "input");
  env.canvas.append(x, input);
  const controller = install(env, () => ({ doc, path: [], ops: [], shapes: { x: [2] }, scopeShapes: { "": { x: [2] } } }));
  t.after(() => controller.destroy());
  const appHandled = [];
  const onAppKey = (event) => { appHandled.push(event.key); };
  env.win.addEventListener("keydown", onAppKey, false);
  // Pending but not visible yet: Escape is never consumed and cancels the pending note.
  fire(x, "pointerover");
  await wait(5);
  let event = fire(env.canvas, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, false);
  assert.equal(event.propagationStopped, false);
  assert.deepEqual(appHandled, ["Escape"], "the app receives an Escape pressed before the note is visible");
  await wait(45);
  assert.equal(isHidden(controller), true);
  assert.ok(ownTitle(x));
  // Visible: first Escape is consumed and only closes the note; the app handler does not run.
  fire(x, "pointerover");
  await wait(50);
  assert.equal(isHidden(controller), false);
  event = fire(env.canvas, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.propagationStopped, true);
  assert.equal(isHidden(controller), true);
  assert.ok(ownTitle(x), "the held native title is restored by the consumed Escape");
  assert.deepEqual(appHandled, ["Escape"], "the app-level scope exit did not run for the visible note");
  // Second press: the note is gone, so the original navigation receives Escape.
  event = fire(env.canvas, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, false);
  assert.equal(event.propagationStopped, false);
  assert.deepEqual(appHandled, ["Escape", "Escape"], "the second fresh Escape reaches the app");
  // Held-key auto-repeat after the closing press must not navigate; keyup ends the hold.
  fire(x, "pointerover");
  await wait(50);
  event = fire(env.canvas, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, true);
  event = fire(env.canvas, "keydown", { key: "Escape", repeat: true });
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.propagationStopped, true);
  assert.deepEqual(appHandled, ["Escape", "Escape"], "repeat events from the held key do not exit the scope");
  fire(env.canvas, "keyup", { key: "Escape" });
  event = fire(env.canvas, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, false);
  assert.deepEqual(appHandled, ["Escape", "Escape", "Escape"]);
  // An open modal dialog owns Escape: the note closes, the key is never consumed.
  fire(x, "pointerover");
  await wait(50);
  const dialog = el(env.doc, "dialog");
  dialog.setAttribute("open", "");
  env.doc.body.appendChild(dialog);
  event = fire(env.canvas, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, false);
  assert.equal(event.propagationStopped, false);
  assert.equal(isHidden(controller), true);
  assert.equal(appHandled.length, 4, "the dialog/app owns this Escape");
  dialog.remove();
  // A focused form control owns Escape even while the pointer dwells on a mark.
  fire(x, "pointerover");
  await wait(50);
  event = fire(input, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, false);
  assert.equal(event.propagationStopped, false);
  assert.equal(isHidden(controller), true);
  assert.equal(appHandled.length, 5);
  // Dragging/wiring: the tooltip is already hidden on pointerdown and Escape passes through.
  fire(x, "pointerover");
  await wait(50);
  fire(x, "pointerdown", { button: 0, buttons: 1, clientX: 120, clientY: 110 });
  assert.equal(isHidden(controller), true);
  event = fire(env.canvas, "keydown", { key: "Escape" });
  assert.equal(event.defaultPrevented, false);
  assert.equal(event.propagationStopped, false);
  assert.equal(appHandled.length, 6, "Escape during a drag/wire gesture reaches the app");
  fire(env.canvas, "pointerup", { button: 0, buttons: 0, clientX: 120, clientY: 110 });
});

test("dragging hides the note immediately and suppresses it until the pointer dwells again", async (t) => {
  const env = makeEnv();
  const doc = {
    version: 2,
    variables: { x: { dtype: "float32", shape: [2], description: "x 说明" }, y: { dtype: "float32", shape: [3], description: "y 说明" } },
    modules: {},
  };
  const x = bucket(env, "variable", "x", [], "x · 2", "variable");
  const y = bucket(env, "variable", "y", [], "y · 3", "variable");
  setRect(x, 100, 100, 100, 30);
  setRect(y, 100, 160, 100, 30);
  env.canvas.append(x, y);
  let calls = 0;
  const controller = install(env, () => { calls += 1; return { doc, path: [], ops: [], shapes: { x: [2], y: [3] }, scopeShapes: { "": { x: [2], y: [3] } } }; });
  t.after(() => controller.destroy());
  fire(x, "pointerover", { clientX: 120, clientY: 110 });
  await wait(50);
  assert.equal(calls, 1);
  assert.equal(isHidden(controller), false);
  fire(x, "pointerdown", { button: 0, buttons: 1, clientX: 120, clientY: 110 });
  assert.equal(isHidden(controller), true, "press hides at once");
  assert.equal(ownTitle(x).textContent, "x · 2");
  fire(x, "pointermove", { buttons: 1, clientX: 150, clientY: 130 });
  fire(env.canvas, "pointermove", { buttons: 1, clientX: 180, clientY: 150 });
  await wait(50);
  assert.equal(calls, 1, "dragging never computes or shows a note");
  assert.equal(isHidden(controller), true);
  fire(env.doc, "pointerup", { button: 0, buttons: 0, clientX: 180, clientY: 150 });
  await wait(50);
  assert.equal(calls, 1);
  assert.equal(isHidden(controller), true);
  // Moving again with no button over another item restarts the hover.
  fire(y, "pointermove", { buttons: 0, clientX: 150, clientY: 175 });
  await wait(50);
  assert.equal(calls, 2);
  assert.equal(isHidden(controller), false);
  assert.ok(controller.element.textContent.includes("y 说明"));
  // A click without movement hides on press and returns after release.
  fire(y, "pointerdown", { button: 0, buttons: 1, clientX: 150, clientY: 175 });
  assert.equal(isHidden(controller), true);
  fire(y, "pointerup", { button: 0, buttons: 0, clientX: 150, clientY: 175 });
  await wait(50);
  assert.equal(calls, 3);
  assert.equal(isHidden(controller), false);
});

test("legacy mouse events drive the same delegated hover and drag hiding", async (t) => {
  const env = makeEnv();
  const doc = { version: 2, variables: { x: { dtype: "float32", shape: [2], description: "鼠标说明" } }, modules: {} };
  const g = bucket(env, "variable", "x", [], "x · 2", "variable");
  setRect(g, 100, 100, 100, 30);
  env.canvas.appendChild(g);
  const controller = install(env, () => ({ doc, path: [], ops: [], shapes: { x: [2] }, scopeShapes: { "": { x: [2] } } }));
  t.after(() => controller.destroy());
  fire(g, "mouseover");
  await wait(50);
  assert.equal(isHidden(controller), false);
  assert.ok(controller.element.textContent.includes("鼠标说明"));
  fire(g, "mousedown", { button: 0, buttons: 1 });
  assert.equal(isHidden(controller), true);
  fire(g, "mousemove", { buttons: 1, clientX: 140, clientY: 120 });
  await wait(50);
  assert.equal(isHidden(controller), true);
  fire(g, "mouseup", { button: 0, buttons: 0, clientX: 140, clientY: 120 });
  await wait(50);
  assert.equal(isHidden(controller), true);
  fire(g, "mouseover");
  await wait(50);
  assert.equal(isHidden(controller), false);
  fire(g, "mouseout", { relatedTarget: env.canvas });
  assert.equal(isHidden(controller), true);
});

// ---- viewport avoidance ---------------------------------------------------

test("computeNoteTipPosition prefers below, flips above, shifts horizontally and clamps to the viewport", () => {
  const below = computeNoteTipPosition({ anchor: rectOf(100, 100, 120, 40), viewport: { width: 800, height: 600 }, tipWidth: 300, tipHeight: 120 });
  assert.equal(below.placement, "below");
  assert.equal(below.top, 150);
  assert.equal(below.left, 10);
  const above = computeNoteTipPosition({ anchor: rectOf(300, 500, 80, 40), viewport: { width: 800, height: 600 }, tipWidth: 300, tipHeight: 120 });
  assert.equal(above.placement, "above");
  assert.ok(above.top >= 8);
  assert.ok(above.top + 120 <= 500 - 10);
  const right = computeNoteTipPosition({ anchor: rectOf(700, 100, 80, 40), viewport: { width: 800, height: 600 }, tipWidth: 300, tipHeight: 120 });
  assert.ok(right.left >= 8);
  assert.ok(right.left + 300 <= 800 - 8);
  assert.equal(right.left + 300, 800 - 8, "shifted just enough to stay inside the right edge");
  const left = computeNoteTipPosition({ anchor: rectOf(0, 100, 10, 40), viewport: { width: 800, height: 600 }, tipWidth: 300, tipHeight: 120 });
  assert.equal(left.left, 8);
  const tight = computeNoteTipPosition({ anchor: rectOf(200, 150, 80, 40), viewport: { width: 800, height: 220 }, tipWidth: 300, tipHeight: 160 });
  assert.ok(tight.top >= 8);
  assert.ok(tight.top + 160 <= 220 - 8);
  const tiny = computeNoteTipPosition({ anchor: rectOf(10, 10, 20, 20), viewport: { width: 320, height: 160 }, tipWidth: 300, tipHeight: 220 });
  assert.equal(tiny.left, 8);
  assert.equal(tiny.top, 8);
  const pointer = computeNoteTipPosition({ anchor: null, viewport: { width: 800, height: 600 }, tipWidth: 300, tipHeight: 150, pointer: { x: 790, y: 590 } });
  assert.equal(pointer.placement, "pointer");
  assert.ok(pointer.left >= 8);
  assert.ok(pointer.left + 300 <= 800 - 8);
  assert.ok(pointer.top >= 8);
  assert.ok(pointer.top + 150 <= 600 - 8);
});

test("a shown note is placed inside the viewport next to its anchor, flipping above near the bottom edge", async (t) => {
  const env = makeEnv(800, 600);
  const doc = { version: 2, variables: { x: { dtype: "float32", shape: [2], description: "定位" } }, modules: {} };
  const g = bucket(env, "variable", "x", [], "x · 2", "variable");
  setRect(g, 680, 400, 80, 60);
  env.canvas.appendChild(g);
  const controller = install(env, () => ({ doc, path: [], ops: [], shapes: { x: [2] }, scopeShapes: { "": { x: [2] } } }));
  controller.element._offsetWidth = 300;
  controller.element._offsetHeight = 150;
  t.after(() => controller.destroy());
  fire(g, "pointerover", { clientX: 720, clientY: 430 });
  await wait(50);
  const left = Number.parseFloat(controller.element.style.left);
  const top = Number.parseFloat(controller.element.style.top);
  assert.ok(left >= 8, `left ${left} respects the viewport margin`);
  assert.ok(left + 300 <= 800 - 8, `left ${left} keeps the card inside the viewport`);
  assert.ok(top >= 8, `top ${top} stays inside the viewport`);
  assert.ok(top + 150 <= 600 - 8, `top ${top} keeps the card inside the viewport`);
  assert.equal(controller.element.getAttribute("data-placement"), "above");
});

test("without a usable anchor geometry the note falls back to pointer coordinates and still stays inside", async (t) => {
  const env = makeEnv(800, 600);
  const doc = { version: 2, variables: { x: { dtype: "float32", shape: [1], description: "指针定位" } }, modules: {} };
  const g = bucket(env, "variable", "x", [], "x · 1", "variable");
  env.canvas.appendChild(g);
  const controller = install(env, () => ({ doc, path: [], ops: [], shapes: { x: [1] }, scopeShapes: { "": { x: [1] } } }));
  controller.element._offsetWidth = 300;
  controller.element._offsetHeight = 150;
  t.after(() => controller.destroy());
  fire(g, "pointerover", { clientX: 790, clientY: 590 });
  await wait(50);
  const left = Number.parseFloat(controller.element.style.left);
  const top = Number.parseFloat(controller.element.style.top);
  assert.ok(left >= 8 && left + 300 <= 792, `pointer fallback left ${left}`);
  assert.ok(top >= 8 && top + 150 <= 592, `pointer fallback top ${top}`);
  assert.equal(controller.element.getAttribute("data-placement"), "pointer");
});

// ---- safety, prototype pollution and static guards -----------------------

test("__proto__ names and parameter keys never touch prototypes", async (t) => {
  const env = makeEnv();
  const defs = JSON.parse('{"__proto__":{"type":"int","default":3,"description":"原型参数"},"constructor":{"type":"int","default":4}}');
  const doc = {
    version: 2,
    variables: {},
    modules: {
      outer: {
        paramDefs: defs,
        params: {},
        variables: JSON.parse('{"__proto__":{"dtype":"float32","shape":[1],"description":"proto var"}}'),
        modules: { m: { op: "Project", inputs: [], outputs: [], description: "m", params: {} } },
      },
    },
  };
  const ops = [{ op: "Project", description: "定义", paramDefs: defs }];
  const g = bucket(env, "module", "m", ["outer"], "m · Project", "node module");
  const v = bucket(env, "variable", "__proto__", ["outer"], "__proto__", "variable");
  env.canvas.append(g, v);
  const controller = install(env, () => ({ doc, path: ["outer"], ops, shapes: {}, scopeShapes: {} }));
  t.after(() => controller.destroy());
  fire(g, "pointerover");
  await wait(50);
  assert.equal(isHidden(controller), false);
  const row = controller.element.querySelector('.note-tip-param[data-param="__proto__"]');
  assert.ok(row, "a __proto__ parameter is still rendered as a row");
  assert.equal(row.querySelector(".note-tip-param-value").textContent, "3");
  assert.equal(row.querySelector(".note-tip-param-desc").textContent, "原型参数");
  assert.ok(controller.element.querySelector('.note-tip-param[data-param="constructor"]'));
  assert.equal(Object.prototype.type, undefined);
  assert.equal(Object.prototype.description, undefined);
  assert.equal(({}).type, undefined);
  fire(v, "pointerover");
  await wait(50);
  assert.equal(isHidden(controller), false);
  const text = controller.element.textContent;
  assert.ok(text.includes("__proto__"));
  assert.ok(text.includes("proto var"));
  assert.equal(Object.prototype.dtype, undefined);
  assert.equal(({}).dtype, undefined);
});

test("source and stylesheet stay static-safe: no eval, no innerHTML, no network or storage, tokenised CSS", () => {
  const source = readFileSync(`${STATIC_DIR}/note-tips.mjs`, "utf8");
  const css = readFileSync(`${STATIC_DIR}/note-tips.css`, "utf8");
  assert.doesNotMatch(source, /\beval\s*\(/);
  assert.doesNotMatch(source, /new\s+Function\b/);
  assert.doesNotMatch(source, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML/);
  assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|indexedDB/);
  assert.doesNotMatch(source, /\bprocess\b|require\s*\(|node:fs|readFile|writeFile/);
  assert.doesNotMatch(source, /from\s+["\'][^"\']*(layout|routing|subgraph-preview|subgraph-view)/, "no layout or routing module is imported");
  assert.match(css, /\.note-tip\b/);
  assert.match(css, /position:\s*fixed/);
  assert.match(css, /pointer-events:\s*none/);
  assert.match(css, /white-space:\s*pre-wrap/);
  assert.match(css, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.match(css, /\[hidden\]/);
  assert.match(css, /calc\(100vw/);
  assert.doesNotMatch(css, /url\s*\(/, "no external assets are loaded");
});
