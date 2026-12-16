import test from "node:test";
import assert from "node:assert/strict";
import { appendSubgraphView } from "../../src/vari_ai/app/static/subgraph-view.mjs";
import { portY } from "../../src/vari_ai/app/static/routing.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

class FakeClassList {
  constructor(node) { this.node = node; }
  add(...names) {
    const classes = new Set(this.node._classes);
    for (const name of names) if (name) classes.add(name);
    this.node._setClasses(classes);
  }
  remove(...names) {
    const classes = new Set(this.node._classes);
    for (const name of names) classes.delete(name);
    this.node._setClasses(classes);
  }
  contains(name) { return this.node._classes.has(name); }
  toggle(name, force) {
    const next = force === undefined ? !this.contains(name) : Boolean(force);
    if (next) this.add(name); else this.remove(name);
    return next;
  }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.key = init.key;
    this.repeat = Boolean(init.repeat);
    this.button = init.button ?? 0;
    this.propagationStopped = false;
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
  }
  stopPropagation() { this.propagationStopped = true; }
  stopImmediatePropagation() { this.propagationStopped = true; }
  preventDefault() { this.defaultPrevented = true; }
}

class FakeElement {
  constructor(tagName, namespaceURI, ownerDocument) {
    this.tagName = tagName;
    this.namespaceURI = namespaceURI;
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this._text = "";
    this._classes = new Set();
    this.classList = new FakeClassList(this);
  }
  _setClasses(classes) {
    this._classes = classes;
    if (classes.size) this.attributes.set("class", [...classes].join(" "));
    else this.attributes.delete("class");
  }
  setAttribute(name, value) {
    if (name === "class") { this._setClasses(new Set(String(value).split(/\s+/).filter(Boolean))); return; }
    this.attributes.set(name, String(value));
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) {
    if (name === "class") this._setClasses(new Set());
    this.attributes.delete(name);
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  appendChild(child) {
    if (child.parentNode) child.parentNode._detach(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, reference) {
    if (child.parentNode) child.parentNode._detach(child);
    child.parentNode = this;
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  _detach(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
  }
  get firstChild() { return this.children[0] || null; }
  get textContent() {
    return this.children.length ? this.children.map((child) => child.textContent).join("") : this._text;
  }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = String(value);
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    event.target = this;
    let node = this;
    while (node) {
      event.currentTarget = node;
      for (const listener of [...(node.listeners.get(event.type) || [])]) listener.call(node, event);
      if (event.propagationStopped) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }
  _matches(selector) {
    const parts = selector.trim().split(".");
    if (parts[0] && parts[0] !== this.tagName) return false;
    for (const name of parts.slice(1)) if (name && !this._classes.has(name)) return false;
    if (!parts[0] && parts.length === 1) return false;
    return true;
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child._matches(selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class FakeDocument {
  createElementNS(namespaceURI, tagName) { return new FakeElement(tagName, namespaceURI, this); }
  createElement(tagName) { return new FakeElement(tagName, null, this); }
}

function svgText(doc, attrs, text) {
  const node = doc.createElementNS(SVG_NS, "text");
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.textContent = text;
  return node;
}

function plain(doc, tag, attrs, text) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeGroup(doc, module, withHint = true) {
  const group = doc.createElementNS(SVG_NS, "g");
  group.setAttribute("class", "node subgraph");
  group.setAttribute("data-kind", "subgraph");
  group.setAttribute("data-name", module.name);
  group.append(
    plain(doc, "rect", { class: "node-box", x: module.x, y: module.y, width: module.w, height: module.h }),
    svgText(doc, { class: "node-eyebrow node-eyebrow-bound", x: module.x + module.w / 2, y: module.y + module.h / 2 - 9, "text-anchor": "middle" }, "ResidualBlock · v1"),
    svgText(doc, { class: "node-name", x: module.x + module.w / 2, y: module.y + module.h / 2 + 10, "text-anchor": "middle" }, module.name),
  );
  if (withHint) {
    group.append(svgText(doc, { class: "node-upgrade-hint", x: module.x + module.w - 2, y: module.y - 7, "text-anchor": "end" }, "↑ v2"));
  }
  return group;
}

function nestedFixture(module) {
  module.preview = {
    path: ["outer", "inner"],
    scale: 0.45,
    dx: 390,
    dy: 84,
    nodes: { leaf: { op: "add", inputs: ["scaled"], outputs: ["out"] } },
    layout: {
      width: 240,
      height: 120,
      modules: [{ name: "leaf", kind: "module", op: "add", x: 60, y: 20, w: 96, h: 56, inputs: ["scaled"], outputs: ["out"] }],
      variables: [
        { name: "scaled", x: 4, y: 32, w: 44, h: 22, shape: null },
        { name: "out", x: 176, y: 32, w: 40, h: 22, shape: null },
      ],
      edges: [
        { from: { kind: "variable", name: "scaled" }, to: { kind: "module", name: "leaf", port: "scaled" } },
        { from: { kind: "module", name: "leaf", port: "out" }, to: { kind: "variable", name: "out" } },
      ],
    },
  };
}

function expandedFixture() {
  const inner = { name: "inner", kind: "subgraph", op: null, x: 360, y: 44, w: 130, h: 96, inputs: ["scaled"], outputs: ["out"] };
  nestedFixture(inner);
  const layout = {
    width: 600,
    height: 220,
    modules: [
      { name: "scale", kind: "module", op: "mul", x: 140, y: 50, w: 100, h: 64, inputs: ["x"], outputs: ["scaled"] },
      inner,
    ],
    variables: [
      { name: "x", x: 20, y: 70, w: 60, h: 24, shape: null },
      { name: "scaled", x: 268, y: 70, w: 68, h: 24, shape: null },
      { name: "out", x: 520, y: 70, w: 60, h: 24, shape: null },
    ],
    edges: [
      { from: { kind: "variable", name: "x" }, to: { kind: "module", name: "scale", port: "x" } },
      { from: { kind: "module", name: "scale", port: "scaled" }, to: { kind: "variable", name: "scaled" } },
      { from: { kind: "variable", name: "scaled" }, to: { kind: "module", name: "inner", port: "scaled" } },
      { from: { kind: "module", name: "inner", port: "out" }, to: { kind: "variable", name: "out" } },
    ],
  };
  const module = {
    name: "outer", kind: "subgraph", op: null, x: 100, y: 60, w: 520, h: 280,
    inputs: ["x"], outputs: ["out"], inputLabels: ["x"], outputLabels: ["out"],
  };
  module.preview = {
    path: ["outer"],
    scale: 0.75,
    dx: 112,
    dy: 84,
    content: { x: 20, y: 20, w: 560, h: 120 },
    nodes: { scale: { op: "mul", inputs: ["x"], outputs: ["scaled"] } },
    layout,
  };
  return module;
}

function rounded(value) { return Math.round(value * 10) / 10; }

function pathStart(d) {
  const numbers = d.match(/-?\d+(?:\.\d+)?/g).map(Number);
  return numbers.slice(0, 2);
}

function pathEnd(d) {
  const numbers = d.match(/-?\d+(?:\.\d+)?/g).map(Number);
  return numbers.slice(-2);
}

function attrsOf(node) { return [...node.attributes.keys()]; }

test("collapsed subgraph shows an accessible toggle that consumes its gestures", () => {
  const doc = new FakeDocument();
  const module = { name: "outer", kind: "subgraph", x: 100, y: 60, w: 200, h: 70, inputs: ["x"], outputs: ["y"] };
  const group = makeGroup(doc, module, false);
  const originalName = group.querySelector(".node-name");
  const originalNameX = originalName.getAttribute("x");
  const originalNameY = originalName.getAttribute("y");
  const originalAnchor = originalName.getAttribute("text-anchor");
  const toggles = [];
  let groupClicks = 0;
  let groupPointerDowns = 0;
  let groupMouseDowns = 0;
  let groupDoubleClicks = 0;
  let groupKeys = 0;
  group.addEventListener("click", () => { groupClicks += 1; });
  group.addEventListener("pointerdown", () => { groupPointerDowns += 1; });
  group.addEventListener("mousedown", () => { groupMouseDowns += 1; });
  group.addEventListener("dblclick", () => { groupDoubleClicks += 1; });
  group.addEventListener("keydown", () => { groupKeys += 1; });
  appendSubgraphView(group, module, { onToggle: (event) => toggles.push(event) });
  const toggle = group.querySelector(".sg-toggle");
  assert.ok(toggle, "collapsed subgraph gets a toggle");
  assert.equal(group.querySelector(".sg-preview"), null, "collapsed subgraph draws no preview");
  assert.equal(toggle.getAttribute("role"), "button");
  assert.equal(toggle.getAttribute("tabindex"), "0");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.match(toggle.getAttribute("aria-label"), /展开.*outer/);
  assert.equal(toggle.textContent, "+");
  assert.equal(originalName.getAttribute("x"), originalNameX, "collapse leaves the title position alone");
  assert.equal(originalName.getAttribute("y"), originalNameY);
  assert.equal(originalName.getAttribute("text-anchor"), originalAnchor);
  assert.equal(group.querySelectorAll(".sg-preview").length, 0);

  const glyph = toggle.querySelector(".sg-toggle-glyph");
  assert.ok(glyph, "the toggle has a visible glyph target");
  const click = new FakeEvent("click");
  glyph.dispatchEvent(click);
  assert.equal(toggles.length, 1);
  assert.equal(toggles[0], click, "onToggle receives the original event");
  assert.equal(groupClicks, 0, "the toggle click never reaches the node");
  assert.equal(click.propagationStopped, true);

  glyph.dispatchEvent(new FakeEvent("pointerdown", { button: 0 }));
  glyph.dispatchEvent(new FakeEvent("mousedown", { button: 0 }));
  glyph.dispatchEvent(new FakeEvent("dblclick"));
  assert.equal(groupPointerDowns, 0, "pointer drag on the toggle never starts a node drag");
  assert.equal(groupMouseDowns, 0);
  assert.equal(groupDoubleClicks, 0, "double-clicking the toggle never enters the subgraph");
  assert.equal(toggles.length, 1, "non-click gestures do not toggle");

  const enter = new FakeEvent("keydown", { key: "Enter" });
  toggle.dispatchEvent(enter);
  const space = new FakeEvent("keydown", { key: " " });
  toggle.dispatchEvent(space);
  assert.equal(toggles.length, 3, "Enter and Space activate the button");
  assert.equal(enter.defaultPrevented, true);
  assert.equal(space.defaultPrevented, true);
  assert.equal(groupKeys, 0, "handled keys stay on the toggle");
  const tab = new FakeEvent("keydown", { key: "Tab" });
  toggle.dispatchEvent(tab);
  assert.equal(toggles.length, 3, "Tab is not an activation key");
  assert.equal(tab.defaultPrevented, false);
  assert.equal(tab.propagationStopped, false, "unrelated keys may still move focus");
});

test("expanded preview draws internal modules, variable labels and routed wires inside the card", () => {
  const doc = new FakeDocument();
  const module = expandedFixture();
  const group = makeGroup(doc, module);
  const eyebrow = group.querySelector(".node-eyebrow");
  const name = group.querySelector(".node-name");
  const hint = group.querySelector(".node-upgrade-hint");
  appendSubgraphView(group, module, { onToggle: () => {} });

  const toggle = group.querySelector(".sg-toggle");
  assert.ok(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.textContent, "−");

  const previewEl = group.querySelector(".sg-preview");
  assert.ok(previewEl, "an expanded subgraph gets a preview layer");
  assert.equal(previewEl.getAttribute("pointer-events"), "none");
  assert.equal(previewEl.getAttribute("aria-hidden"), "true");
  const box = group.querySelector(".node-box");
  assert.ok(group.children.indexOf(box) < group.children.indexOf(previewEl), "the preview paints over the base box");
  assert.ok(group.children.indexOf(previewEl) < group.children.indexOf(eyebrow), "the existing titles remain above the preview");
  const frame = previewEl.querySelector(".sg-preview-frame");
  assert.ok(frame);
  assert.equal(Number(frame.getAttribute("x")), module.x);
  assert.equal(Number(frame.getAttribute("y")), module.y);
  assert.equal(Number(frame.getAttribute("width")), module.w);
  assert.equal(Number(frame.getAttribute("height")), module.h);
  const rule = previewEl.querySelector(".sg-preview-rule");
  assert.equal(Number(rule.getAttribute("y1")), module.y + 40, "the header reserves 40px");

  assert.equal(name.getAttribute("text-anchor"), "start", "the name moves to the top bar");
  assert.ok(Number(name.getAttribute("x")) >= module.x + 38 && Number(name.getAttribute("x")) < module.x + module.w / 2);
  assert.ok(Number(name.getAttribute("y")) > module.y && Number(name.getAttribute("y")) <= module.y + 40);
  assert.equal(eyebrow.getAttribute("text-anchor"), "end", "the version badge sits at the right of the top bar");
  assert.ok(Number(eyebrow.getAttribute("x")) >= module.x + module.w - 30);
  assert.ok(Number(eyebrow.getAttribute("y")) > module.y && Number(eyebrow.getAttribute("y")) <= module.y + 40);
  assert.equal(eyebrow.textContent, "ResidualBlock · v1", "the version badge is preserved");
  assert.ok(eyebrow.classList.contains("node-eyebrow-bound"), "the locked binding styling is preserved");
  assert.equal(group.querySelector(".node-upgrade-hint"), hint, "the upgrade hint stays in place as the same element");
  assert.equal(hint.textContent, "↑ v2");
  assert.ok(Number(hint.getAttribute("y")) <= module.y + 40, "the upgrade hint also stays inside the header");

  const content = previewEl.querySelector(".sg-preview-content");
  assert.ok(content);
  assert.match(content.getAttribute("transform"), /translate\(112 84\)/);
  assert.match(content.getAttribute("transform"), /scale\(0\.75\)/);
  assert.equal(content.querySelectorAll(".sg-toggle").length, 0, "no edit controls are drawn inside the preview");
  assert.equal(content.querySelectorAll(".sg-mini-node").length >= 3, true, "real modules, including nested content, are drawn");
  const miniNames = content.querySelectorAll(".sg-mini-name").map((node) => node.textContent);
  assert.ok(miniNames.includes("scale"));
  assert.ok(miniNames.includes("inner"));
  assert.ok(miniNames.includes("leaf"), "recursive previews follow the nested preview.layout");
  const vars = content.querySelectorAll(".sg-mini-var-name").map((node) => node.textContent);
  assert.ok(vars.includes("x"));
  assert.ok(vars.includes("scaled"));
  assert.ok(vars.includes("out"));
  assert.equal(vars.includes("leaf"), false, "an internal module name is not mistaken for a variable");

  const inner = content.querySelector(".sg-mini-open");
  assert.ok(inner, "the nested expanded subgraph is drawn as an open mini card");
  const innerContent = inner.querySelector(".sg-preview-content");
  assert.match(innerContent.getAttribute("transform"), /translate\(390 84\)/);
  assert.match(innerContent.getAttribute("transform"), /scale\(0\.45\)/);
  assert.ok(innerContent.querySelectorAll(".sg-mini-name").some((node) => node.textContent === "leaf"));
  assert.equal(previewEl.querySelectorAll(".sg-toggle").length, 0, "nested previews never get edit buttons");

  const edges = content.querySelectorAll(".sg-mini-edge");
  assert.ok(edges.length >= 8, `expected routed inner wires, got ${edges.length}`);
  for (const edge of edges) assert.match(edge.getAttribute("d"), /^M /);
  assert.ok(previewEl.querySelectorAll(".sg-mini-arrow").length >= 4, "flow direction is marked");

  const boundaryLayer = previewEl.children.find((child) => child.classList.contains("sg-preview-boundaries"));
  assert.ok(boundaryLayer, "boundary connectors live in their own layer");
  const boundaries = boundaryLayer.querySelectorAll(".sg-mini-boundary");
  assert.equal(boundaries.length, 2, "the outer card draws one connector per boundary port");
  const expectedY = rounded(portY(module, 0, 1));
  assert.ok(boundaries.some((path) => { const [x, y] = pathStart(path.getAttribute("d")); return x === module.x && Math.abs(y - expectedY) < 0.11; }), "the input connector starts at the left boundary port");
  assert.ok(boundaries.some((path) => { const [x, y] = pathEnd(path.getAttribute("d")); return x === module.x + module.w && Math.abs(y - expectedY) < 0.11; }), "the output connector ends at the right boundary port");

  for (const selector of [".node", ".edge", ".port", ".chip", ".variable", ".node-box", ".node-name"]) {
    assert.equal(previewEl.querySelector(selector), null, `preview must not reuse business class ${selector}`);
  }
  const forbiddenAttributes = [];
  const visit = (node) => {
    for (const attr of attrsOf(node)) if (attr.startsWith("data-")) forbiddenAttributes.push(attr);
    for (const child of node.children) visit(child);
  };
  visit(previewEl);
  assert.deepEqual(forbiddenAttributes, [], "preview content carries no business data attributes");
});

test("preview labels render untrusted text as text, never as markup", () => {
  const doc = new FakeDocument();
  const module = { name: "outer", kind: "subgraph", x: 40, y: 40, w: 300, h: 180, inputs: [], outputs: [], preview: {
    path: ["outer"], scale: 1, dx: 50, dy: 90, nodes: {},
    layout: {
      modules: [{ name: "<script>alert(1)</script>", kind: "module", op: "<b>mul</b>", x: 80, y: 12, w: 100, h: 56, inputs: [], outputs: [] }],
      variables: [{ name: "<img src=x onerror=alert(1)>", x: 10, y: 12, w: 60, h: 22, shape: null }],
      edges: [],
    },
  } };
  const group = makeGroup(doc, module, false);
  appendSubgraphView(group, module, { onToggle: () => {} });
  const previewEl = group.querySelector(".sg-preview");
  assert.equal(previewEl.querySelectorAll("script").length, 0);
  assert.equal(previewEl.querySelectorAll("img").length, 0);
  assert.ok(previewEl.querySelectorAll(".sg-mini-name").some((node) => node.textContent === "<script>alert(1)</script>"));
  assert.ok(previewEl.querySelectorAll(".sg-mini-var-name").some((node) => node.textContent === "<img src=x onerror=alert(1)>"));
  assert.equal(previewEl.querySelectorAll(".sg-mini-var").length, 1);
});
