import test from "node:test";
import assert from "node:assert/strict";
import { appendSubgraphView } from "../../src/vari_ai/app/static/subgraph-view.mjs";
import { planEdgeRoutes, portY } from "../../src/vari_ai/app/static/routing.mjs";
import { chipNameWidth } from "../../src/vari_ai/app/static/layout.mjs";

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
    plain(doc, "title", {}, `${module.name}（子图，单击选中，双击进入）`),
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
      modules: [{ name: "<script>alert(1)</script>", kind: "module", op: "<b>mul</b>", x: 80, y: 12, w: 200, h: 56, inputs: [], outputs: [] }],
      variables: [{ name: "<img src=x onerror=alert(1)>", x: 10, y: 100, w: 180, h: 22, shape: null }],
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

function allElements(root) {
  const found = [];
  const visit = (node) => {
    for (const child of node.children) {
      found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

function findMiniNode(root, name) {
  return root.querySelectorAll(".sg-mini-node").find((node) => {
    const title = node.querySelector("title");
    return Boolean(title && title.textContent.includes(name));
  });
}

function headerTextWidth(text) { return chipNameWidth(text) * (13.2 / 12.6); }
function eyebrowTextWidth(text) {
  return chipNameWidth(text) * (9.2 / 12.6) + Array.from(text).length * 0.16 * 9.2;
}
function prefixAndSuffix(displayed, original) {
  return displayed.startsWith(original.slice(0, 4)) && displayed.endsWith(original.slice(-3));
}

const LONG_NODE = "Transformer_Encoder_Multi_Scale_Attention_Fusion_1";
const LONG_OP = "SwiGLUFeedForwardWithRotaryEmbeddingAndScale";
const LONG_VAR = "CrossAttention_Weights_Reference_Snapshot_Private";
const LONG_CJK = "多头自注意力融合模块第一层多头自注意力融合模块第一层";
const LONG_CAPS = "TRANSFORMERENCODERMULTISCALEATTENTIONFUSIONONE";

function longLabelFixture({ width = 160 } = {}) {
  const module = {
    name: "outer", kind: "subgraph", op: null, x: 100, y: 60, w: 760, h: 360,
    inputs: [], outputs: [],
    preview: {
      path: ["outer"], scale: 1, dx: 120, dy: 100,
      nodes: { [LONG_NODE]: { op: LONG_OP, inputs: [], outputs: [] } },
      layout: {
        modules: [
          { name: LONG_NODE, kind: "module", op: LONG_OP, x: 20, y: 20, w: width, h: 64, inputs: [], outputs: [] },
          { name: "ShortLayer", kind: "module", op: "add", x: 420, y: 20, w: 160, h: 64, inputs: [], outputs: [] },
          { name: LONG_CJK, kind: "module", op: "", x: 20, y: 120, w: 160, h: 64, inputs: [], outputs: [] },
          { name: LONG_CAPS, kind: "module", op: "", x: 20, y: 210, w: 160, h: 64, inputs: [], outputs: [] },
        ],
        variables: [
          { name: LONG_VAR, x: 420, y: 120, w: 180, h: 30, shape: null },
          { name: "short_var", x: 420, y: 175, w: 100, h: 30, shape: null },
        ],
        edges: [],
      },
    },
  };
  return module;
}

test("long preview labels ellipsize inside their own boxes while full names stay in tooltips", () => {
  const doc = new FakeDocument();
  const module = longLabelFixture();
  const group = makeGroup(doc, module);
  appendSubgraphView(group, module, { onToggle: () => {} });
  const previewEl = group.querySelector(".sg-preview");
  assert.equal(previewEl.querySelector(".sg-empty-hint"), null, "a populated preview gets no empty hint");

  const longNode = findMiniNode(previewEl, LONG_NODE);
  assert.ok(longNode, "the long node is still present");
  const longNameLabel = longNode.querySelector(".sg-mini-name");
  assert.notEqual(longNameLabel.textContent, LONG_NODE, "the long name is not painted at full width");
  assert.ok(longNameLabel.textContent.includes("…"), "the shortened label keeps a visible ellipsis");
  assert.ok(prefixAndSuffix(longNameLabel.textContent, LONG_NODE), `kept the distinguishing ends: ${longNameLabel.textContent}`);
  assert.equal(longNameLabel.getAttribute("aria-label"), LONG_NODE);
  assert.ok(longNode.querySelector("title").textContent.includes(LONG_NODE), "the native tooltip still has the full name");
  assert.ok(longNode.querySelector("title").textContent.includes(LONG_OP), "the native tooltip also has the full operator");

  const longOpLabel = longNode.querySelector(".sg-mini-op");
  assert.notEqual(longOpLabel.textContent, LONG_OP, "an overlong operator is fitted too");
  assert.ok(longOpLabel.textContent.includes("…"));
  assert.ok(prefixAndSuffix(longOpLabel.textContent, LONG_OP), `kept the distinguishing ends: ${longOpLabel.textContent}`);
  assert.equal(longOpLabel.getAttribute("aria-label"), LONG_OP);

  const shortNode = findMiniNode(previewEl, "ShortLayer");
  assert.equal(shortNode.querySelector(".sg-mini-name").textContent, "ShortLayer", "ordinary short names are untouched");
  assert.equal(shortNode.querySelector(".sg-mini-name").getAttribute("aria-label"), null);
  assert.equal(shortNode.querySelector(".sg-mini-op").textContent, "add", "ordinary short operators are untouched");

  for (const [fullName, sample] of [[LONG_CJK, "中文长名"], [LONG_CAPS, "长大写名"]]) {
    const node = findMiniNode(previewEl, fullName);
    assert.ok(node, `${sample} should be drawn`);
    const label = node.querySelector(".sg-mini-name");
    assert.notEqual(label.textContent, fullName, `${sample} should be fitted`);
    assert.ok(label.textContent.includes("…"));
    assert.ok(prefixAndSuffix(label.textContent, fullName), `${sample} keeps its ends: ${label.textContent}`);
    assert.equal(label.getAttribute("aria-label"), fullName);
    assert.equal(node.querySelector("title").textContent, fullName);
  }

  const longVar = previewEl.querySelectorAll(".sg-mini-var").find((node) => node.querySelector("title").textContent === LONG_VAR);
  assert.ok(longVar, "the long variable chip is still present");
  const longVarLabel = longVar.querySelector(".sg-mini-var-name");
  assert.notEqual(longVarLabel.textContent, LONG_VAR, "the long variable name is fitted to its chip");
  assert.ok(longVarLabel.textContent.includes("…"));
  assert.ok(prefixAndSuffix(longVarLabel.textContent, LONG_VAR), `kept the distinguishing ends: ${longVarLabel.textContent}`);
  assert.equal(longVarLabel.getAttribute("aria-label"), LONG_VAR);
  assert.equal(longVar.querySelector("title").textContent, LONG_VAR);
  const shortVar = previewEl.querySelectorAll(".sg-mini-var").find((node) => node.querySelector("title").textContent === "short_var");
  assert.equal(shortVar.querySelector(".sg-mini-var-name").textContent, "short_var", "short variable names are untouched");
  assert.equal(shortVar.querySelector(".sg-mini-var-name").getAttribute("aria-label"), null);

  for (const el of allElements(previewEl)) {
    assert.equal(el.getAttribute("role"), null, `${el.tagName} inside the preview is not a control`);
    assert.equal(el.getAttribute("tabindex"), null, `${el.tagName} inside the preview is not focusable`);
  }

  const wideDoc = new FakeDocument();
  const wideModule = longLabelFixture({ width: 520 });
  const wideGroup = makeGroup(wideDoc, wideModule);
  appendSubgraphView(wideGroup, wideModule, { onToggle: () => {} });
  const wideLabel = findMiniNode(wideGroup.querySelector(".sg-preview"), LONG_NODE).querySelector(".sg-mini-name");
  assert.equal(wideLabel.textContent, LONG_NODE, "a wider box keeps the full name");
  assert.ok(wideLabel.textContent.length > longNameLabel.textContent.length, "the fit follows the actual box width");
  assert.equal(wideLabel.getAttribute("aria-label"), null);
});

test("the expanded top bar fits long names before the version badge and hints only when there is room", () => {
  const doc = new FakeDocument();
  const narrow = {
    name: LONG_NODE, kind: "subgraph", op: null, x: 100, y: 60, w: 360, h: 160, inputs: [], outputs: [],
    preview: { path: [LONG_NODE], scale: 1, dx: 112, dy: 100, nodes: {}, layout: { modules: [], variables: [], edges: [] } },
  };
  const group = makeGroup(doc, narrow);
  const nameEl = group.querySelector(".node-name");
  const eyebrow = group.querySelector(".node-eyebrow");
  appendSubgraphView(group, narrow, { onToggle: () => {} });
  assert.notEqual(nameEl.textContent, LONG_NODE, "a long header name is shortened before it reaches the badge");
  assert.ok(nameEl.textContent.includes("…"));
  assert.ok(prefixAndSuffix(nameEl.textContent, LONG_NODE));
  assert.equal(nameEl.getAttribute("aria-label"), LONG_NODE, "the full header name remains available");
  assert.equal(nameEl.getAttribute("x"), String(narrow.x + 42), "the name still starts clear of the expand control");
  assert.equal(eyebrow.textContent, "ResidualBlock · v1", "the version badge is preserved");
  assert.ok(group.querySelector("title").textContent.includes(LONG_NODE), "the node tooltip keeps the full name");
  const nameRight = Number(nameEl.getAttribute("x")) + headerTextWidth(nameEl.textContent);
  const badgeLeft = Number(eyebrow.getAttribute("x")) - eyebrowTextWidth(eyebrow.textContent);
  assert.ok(nameRight <= badgeLeft - 8, "truncated header text stays clear of the version badge");
  assert.equal(group.querySelector(".sg-preview-hint"), null, "no hint is shown when the long name already needs the room");

  const wide = {
    name: "outer", kind: "subgraph", op: null, x: 100, y: 60, w: 520, h: 160, inputs: [], outputs: [],
    preview: { path: ["outer"], scale: 1, dx: 112, dy: 100, nodes: {}, layout: { modules: [], variables: [], edges: [] } },
  };
  const wideGroup = makeGroup(doc, wide);
  const wideName = wideGroup.querySelector(".node-name");
  const wideEyebrow = wideGroup.querySelector(".node-eyebrow");
  appendSubgraphView(wideGroup, wide, { onToggle: () => {} });
  const eyebrowX = Number(wideEyebrow.getAttribute("x"));
  const previewEl = wideGroup.querySelector(".sg-preview");
  const hint = previewEl.querySelector(".sg-preview-hint");
  assert.ok(hint, "a roomy header shows the read-only preview hint");
  assert.equal(hint.textContent, "只读预览");
  assert.equal(hint.getAttribute("text-anchor"), "end");
  assert.equal(hint.getAttribute("role"), null, "the hint is a read-only label, not a button");
  assert.equal(hint.getAttribute("tabindex"), null);
  assert.ok(Number(hint.getAttribute("y")) > wide.y && Number(hint.getAttribute("y")) <= wide.y + 40);
  assert.ok(Number(hint.getAttribute("x")) <= eyebrowX - 8, "the hint stays left of the version badge");
  const hintLeft = Number(hint.getAttribute("x")) - chipNameWidth("只读预览") * (9.4 / 12.6);
  const wideNameRight = Number(wideName.getAttribute("x")) + headerTextWidth(wideName.textContent);
  assert.ok(wideNameRight <= hintLeft - 8, "the hint does not squeeze the name");
  assert.equal(wideName.textContent, "outer", "a normal short header name stays untouched when the hint is added");
  assert.equal(wideName.getAttribute("aria-label"), null);
  assert.equal(wideEyebrow.textContent, "ResidualBlock · v1");
  assert.equal(wideEyebrow.getAttribute("x"), String(eyebrowX), "the version badge keeps its place");
});

test("empty previews show a quiet hint and long nested headers fit their own card", () => {
  const doc = new FakeDocument();
  const nestedLong = "DecoderFeedForwardMultiScaleAttentionBlockWithPrivateCache";
  const emptyPreview = (name) => ({
    path: ["outer", name], scale: 1, dx: 60, dy: 60, nodes: {}, layout: { modules: [], variables: [], edges: [] },
  });
  const longCard = { name: nestedLong, kind: "subgraph", op: null, x: 30, y: 20, w: 172, h: 96, inputs: [], outputs: [], preview: emptyPreview(nestedLong) };
  const shortCard = { name: "inner", kind: "subgraph", op: null, x: 30, y: 140, w: 172, h: 96, inputs: [], outputs: [], preview: emptyPreview("inner") };
  const module = {
    name: "outer", kind: "subgraph", op: null, x: 100, y: 60, w: 420, h: 300, inputs: [], outputs: [],
    preview: { path: ["outer"], scale: 1, dx: 120, dy: 90, nodes: {}, layout: { modules: [longCard, shortCard], variables: [], edges: [] } },
  };
  const group = makeGroup(doc, module);
  appendSubgraphView(group, module, { onToggle: () => {} });
  const previewEl = group.querySelector(".sg-preview");
  const longNode = findMiniNode(previewEl, nestedLong);
  assert.ok(longNode, "the nested open card is drawn");
  const longTitle = longNode.querySelector(".sg-mini-open-name");
  assert.notEqual(longTitle.textContent, nestedLong, "the nested header name is fitted to its own card");
  assert.ok(longTitle.textContent.includes("…"));
  assert.ok(prefixAndSuffix(longTitle.textContent, nestedLong), `kept the distinguishing ends: ${longTitle.textContent}`);
  assert.equal(longTitle.getAttribute("aria-label"), nestedLong);
  assert.equal(longNode.querySelector("title").textContent, nestedLong);
  assert.equal(longNode.querySelector(".sg-preview-hint"), null, "an overlong nested title leaves no room for the hint");
  const nestedLongHint = longNode.querySelector(".sg-empty-hint");
  assert.ok(nestedLongHint, "an empty nested card also shows the empty hint");
  assert.equal(nestedLongHint.textContent, "空子图");

  const shortNode = findMiniNode(previewEl, "inner");
  assert.equal(shortNode.querySelector(".sg-mini-open-name").textContent, "inner", "short nested titles stay untouched");
  const nestedHint = shortNode.querySelector(".sg-preview-hint");
  assert.ok(nestedHint, "a nested card with room shows the read-only hint");
  assert.equal(nestedHint.textContent, "只读预览");
  assert.equal(nestedHint.getAttribute("role"), null);
  assert.equal(nestedHint.getAttribute("tabindex"), null);
  assert.equal(shortNode.querySelector(".sg-empty-hint").textContent, "空子图");

  const emptyModule = {
    name: "empty", kind: "subgraph", op: null, x: 100, y: 60, w: 224, h: 120, inputs: [], outputs: [],
    preview: { path: ["empty"], scale: 1, dx: 112, dy: 100, nodes: {}, layout: { modules: [], variables: [], edges: [] } },
  };
  const emptyGroup = makeGroup(doc, emptyModule);
  appendSubgraphView(emptyGroup, emptyModule, { onToggle: () => {} });
  const emptyEl = emptyGroup.querySelector(".sg-preview");
  const emptyHint = emptyEl.querySelector(".sg-empty-hint");
  assert.ok(emptyHint, "an empty expanded preview explains itself");
  assert.equal(emptyHint.textContent, "空子图");
  assert.equal(emptyHint.getAttribute("role"), null);
  assert.equal(emptyHint.getAttribute("tabindex"), null);
  assert.ok(Number(emptyHint.getAttribute("y")) > emptyModule.y + 40, "the hint sits under the header");
  assert.equal(emptyEl.querySelectorAll(".sg-mini-node").length, 0);
  assert.equal(emptyEl.querySelectorAll(".sg-mini-var").length, 0);
  for (const el of allElements(emptyEl)) {
    assert.equal(el.getAttribute("role"), null);
    assert.equal(el.getAttribute("tabindex"), null);
  }
});

// ------------------------ route plan reuse / stale guard -----------------

test("preview drawing uses a route plan only while it matches the exact inner layout and nodes", () => {
  const sentinelPath = "M 1 2 L 71 2";
  const sentinelRoute = {
    fromVariable: false,
    variable: { name: "out", x: 0, y: 0, w: 1, h: 1 },
    module: { name: "sentinel", kind: "module", op: "add", x: 0, y: 0, w: 1, h: 1, inputs: [], outputs: [] },
    side: "outputs",
    index: 0,
    total: 1,
    port: { x: 0, y: 0 },
    segments: [{ type: "line", p0: { x: 1, y: 2 }, p1: { x: 71, y: 2 } }],
  };
  const edgesOf = (group) => {
    const content = group.querySelector(".sg-preview-content");
    const layer = content.children.find((child) => child.classList.contains("sg-mini-edges"));
    return layer.children.filter((child) => child.classList.contains("sg-mini-edge"));
  };

  const reusedDoc = new FakeDocument();
  const reusedModule = expandedFixture();
  reusedModule.preview.routePlan = {
    layout: reusedModule.preview.layout,
    nodes: reusedModule.preview.nodes,
    routes: [sentinelRoute],
    thumbnail: true,
  };
  const reusedGroup = makeGroup(reusedDoc, reusedModule);
  appendSubgraphView(reusedGroup, reusedModule, { onToggle: () => {} });
  const reusedEdges = edgesOf(reusedGroup);
  assert.equal(reusedEdges.length, 1, "画线直接使用随预览携带的路由表");
  assert.equal(reusedEdges[0].getAttribute("d"), sentinelPath);

  for (const mismatch of ["layout", "nodes"]) {
    const staleDoc = new FakeDocument();
    const staleModule = expandedFixture();
    const layout = staleModule.preview.layout;
    const nodes = staleModule.preview.nodes;
    staleModule.preview.routePlan = {
      layout: mismatch === "layout" ? { ...layout } : layout,
      nodes: mismatch === "nodes" ? { ...nodes } : nodes,
      routes: [sentinelRoute],
      thumbnail: true,
    };
    const staleGroup = makeGroup(staleDoc, staleModule);
    appendSubgraphView(staleGroup, staleModule, { onToggle: () => {} });
    const staleEdges = edgesOf(staleGroup);
    assert.equal(
      staleEdges.length,
      planEdgeRoutes(layout, nodes, []).length,
      `${mismatch} 身份不匹配时必须重新布线，不能复用旧路由`,
    );
    assert.ok(
      staleEdges.every((edge) => edge.getAttribute("d") !== sentinelPath),
      `${mismatch} 不匹配时不能画出旧路由`,
    );
  }
});

// ------------------- header-safe boundary connectors ---------------------

function sampleSvgPath(d, steps = 28) {
  const tokens = d.match(/[MLC]|-?\d+(?:\.\d+)?/g) || [];
  const points = [];
  let index = 0;
  let current = null;
  const number = () => Number(tokens[index++]);
  while (index < tokens.length) {
    const command = tokens[index++];
    if (command === "M") {
      current = { x: number(), y: number() };
      points.push(current);
    } else if (command === "L") {
      const next = { x: number(), y: number() };
      for (let step = 1; step <= steps; step += 1) {
        const t = step / steps;
        points.push({
          x: current.x + (next.x - current.x) * t,
          y: current.y + (next.y - current.y) * t,
        });
      }
      current = next;
    } else if (command === "C") {
      const p1 = { x: number(), y: number() };
      const p2 = { x: number(), y: number() };
      const next = { x: number(), y: number() };
      for (let step = 1; step <= steps; step += 1) {
        const t = step / steps;
        const u = 1 - t;
        points.push({
          x: u * u * u * current.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * next.x,
          y: u * u * u * current.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * next.y,
        });
      }
      current = next;
    } else {
      throw new Error(`unexpected path command ${command}`);
    }
  }
  return points;
}

test("header-band boundary wires hug the side gutter and turn into content after leaving the title row", () => {
  const doc = new FakeDocument();
  const module = expandedFixture();
  const inner = module.preview.layout.modules.find((entry) => entry.name === "inner");
  // Two inputs and two outputs put one port on each side inside the 40px header.
  inner.inputs = ["scaled", "out"];
  inner.outputs = ["out", "scaled"];
  const group = makeGroup(doc, module);
  appendSubgraphView(group, module, { onToggle: () => {} });

  const innerOpen = group.querySelector(".sg-mini-open");
  assert.ok(innerOpen, "nested expanded card is drawn");
  const boundaryLayer = innerOpen.children.find((child) => child.classList.contains("sg-preview-boundaries"));
  assert.ok(boundaryLayer, "the nested card keeps its own boundary layer");
  const paths = boundaryLayer.children
    .filter((child) => child.classList.contains("sg-mini-boundary"))
    .map((child) => ({ d: child.getAttribute("d"), points: sampleSvgPath(child.getAttribute("d")) }));
  const innerPreview = inner.preview;
  const mapPoint = (point) => ({ x: innerPreview.dx + innerPreview.scale * point.x, y: innerPreview.dy + innerPreview.scale * point.y });
  const variableCenter = (variable) => ({ x: variable.x + variable.w / 2, y: variable.y + variable.h / 2 });
  const variable = (name) => innerPreview.layout.variables.find((entry) => entry.name === name);
  const headerBottom = inner.y + 40;
  const titleStart = inner.x + 12;
  const titleEnd = inner.x + inner.w - 12;

  const inputPath = paths.find(({ points }) => points[0].x === inner.x && points[0].y < headerBottom);
  assert.ok(inputPath, "expected an input boundary wire whose outer port is in the header");
  const inputStart = inputPath.points[0];
  const inputEnd = inputPath.points[inputPath.points.length - 1];
  const expectedInputEnd = mapPoint(variableCenter(variable("scaled")));
  assert.deepEqual(inputStart, { x: inner.x, y: portY(inner, 0, 2) }, "外部输入端口不能移动");
  assert.ok(Math.abs(inputEnd.x - expectedInputEnd.x) < 0.02 && Math.abs(inputEnd.y - expectedInputEnd.y) < 0.02, "仍在变量中心收尾");
  const inputInHeader = inputPath.points.filter((point) => point.y <= headerBottom + 1e-6);
  for (const point of inputInHeader) {
    assert.ok(point.x <= inner.x + 9, `标题区内的入线应贴左侧留白，实际 x=${point.x}`);
  }
  assert.ok(inputInHeader.some((point) => point.x > inner.x + 4), "入线应进入侧边留白而不是压在边框上");
  assert.ok(
    inputPath.points.some((point) => point.y > headerBottom + 1 && point.x > inner.x + 10),
    "转入内容区后才向节点引出",
  );
  assert.ok(inputInHeader.every((point) => point.x < titleStart), "入线不能穿过标题文字");

  const outputPath = paths.find(({ points }) => {
    const end = points[points.length - 1];
    return end.x === inner.x + inner.w && end.y < headerBottom;
  });
  assert.ok(outputPath, "expected an output boundary wire whose outer port is in the header");
  const outputStart = outputPath.points[0];
  const outputEnd = outputPath.points[outputPath.points.length - 1];
  const expectedOutputStart = mapPoint(variableCenter(variable("out")));
  assert.ok(Math.abs(outputStart.x - expectedOutputStart.x) < 0.02 && Math.abs(outputStart.y - expectedOutputStart.y) < 0.02);
  assert.deepEqual(outputEnd, { x: inner.x + inner.w, y: portY(inner, 0, 2) }, "外部输出端口不能移动");
  const outputInHeader = outputPath.points.filter((point) => point.y <= headerBottom + 1e-6);
  for (const point of outputInHeader) {
    assert.ok(point.x >= inner.x + inner.w - 9, `标题区内的出线应贴右侧留白，实际 x=${point.x}`);
  }
  assert.ok(outputInHeader.some((point) => point.x < inner.x + inner.w - 4), "出线应进入侧边留白而不是压在边框上");
  assert.ok(
    outputPath.points.some((point) => point.y > headerBottom + 1 && point.x < inner.x + inner.w - 10),
    "出线从内容区才离开节点",
  );
  assert.ok(outputInHeader.every((point) => point.x > titleEnd), "出线不能穿过右侧标题/提示文字");
});
