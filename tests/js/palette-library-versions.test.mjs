// Library version folding in the component palette: paletteView keeps every
// version flat for keys/search/drag, while app.mjs groups only the rendered
// library list by moduleId. No browser, server, real library or real model:
// the real paletteView + real app.mjs palette functions run against a tiny
// fake DOM and a synthetic library.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { paletteView } from "../../src/vari_ai/app/static/palette.mjs";

const APP = readFileSync(new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url), "utf8");
const CSS = readFileSync(new URL("../../src/vari_ai/app/static/style.css", import.meta.url), "utf8");

/** Extract one top-level app.mjs function (same pattern as the other app tests). */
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

// --- tiny fake DOM ----------------------------------------------------------
class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles !== false;
    this.cancelable = init.cancelable !== false;
    this.detail = init.detail === undefined ? 1 : init.detail;
    this.key = init.key;
    this.button = init.button === undefined ? 0 : init.button;
    this.pointerId = init.pointerId === undefined ? 1 : init.pointerId;
    this.pointerType = init.pointerType || "mouse";
    this.clientX = init.clientX === undefined ? 0 : init.clientX;
    this.clientY = init.clientY === undefined ? 0 : init.clientY;
    this.target = null;
    this.currentTarget = null;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.immediateStopped = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
  stopImmediatePropagation() { this.propagationStopped = true; this.immediateStopped = true; }
}

class FakeEventTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  removeEventListener(type, listener) {
    const list = this.listeners.get(type) || [];
    const index = list.indexOf(listener);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    event.target = this;
    let node = this;
    while (node) {
      event.currentTarget = node;
      for (const listener of [...(node.listeners ? (node.listeners.get(event.type) || []) : [])]) {
        listener.call(node, event);
        if (event.immediateStopped) break;
      }
      if (event.propagationStopped || event.immediateStopped || event.bubbles === false) break;
      node = node.parentNode || null;
    }
    return !event.defaultPrevented;
  }
}

class FakeClassList {
  constructor(node) { this.node = node; }
  add(...names) { for (const name of names) if (name) this.node._classes.add(name); }
  remove(...names) { for (const name of names) this.node._classes.delete(name); }
  contains(name) { return this.node._classes.has(name); }
  toggle(name, force) {
    const next = force === undefined ? !this.contains(name) : Boolean(force);
    if (next) this.add(name); else this.remove(name);
    return next;
  }
}

function attrNameToDataset(name) {
  return name.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}
function datasetToAttrName(name) {
  return "data-" + String(name).replace(/[A-Z]/g, (char) => "-" + char.toLowerCase());
}

class FakeElement extends FakeEventTarget {
  constructor(tagName, ownerDocument) {
    super();
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument || null;
    this.parentNode = null;
    this.children = [];
    this._attrs = new Map();
    this._classes = new Set();
    this._text = "";
    this.classList = new FakeClassList(this);
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.open = false;
    this.clientWidth = 800;
    this.clientHeight = 600;
    const self = this;
    this.dataset = new Proxy({}, {
      get(_, prop) {
        if (typeof prop !== "string") return undefined;
        const attr = datasetToAttrName(prop);
        return self._attrs.has(attr) ? self._attrs.get(attr) : undefined;
      },
      set(_, prop, value) {
        if (typeof prop === "string") self._attrs.set(datasetToAttrName(prop), String(value));
        return true;
      },
      has(_, prop) { return typeof prop === "string" && self._attrs.has(datasetToAttrName(prop)); },
      deleteProperty(_, prop) {
        if (typeof prop === "string") self._attrs.delete(datasetToAttrName(prop));
        return true;
      },
      ownKeys() {
        return [...self._attrs.keys()].filter((key) => key.startsWith("data-"))
          .map((key) => attrNameToDataset(key));
      },
      getOwnPropertyDescriptor(_, prop) {
        if (typeof prop !== "string") return undefined;
        const attr = datasetToAttrName(prop);
        return self._attrs.has(attr)
          ? { configurable: true, enumerable: true, value: self._attrs.get(attr), writable: true }
          : undefined;
      },
    });
  }
  get className() { return [...this._classes].join(" "); }
  set className(value) { this._classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get title() { return this._attrs.get("title") || ""; }
  set title(value) { this._attrs.set("title", String(value)); }
  get type() { return this._attrs.get("type") || ""; }
  set type(value) { this._attrs.set("type", String(value)); }
  get textContent() {
    return this.children.length ? this.children.map((child) => child.textContent).join("") : this._text;
  }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = String(value);
  }
  setAttribute(name, value) {
    if (name === "class") { this.className = String(value); return; }
    this._attrs.set(name, String(value));
  }
  getAttribute(name) {
    if (name === "class") return this._classes.size ? [...this._classes].join(" ") : null;
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }
  removeAttribute(name) {
    if (name === "class") this._classes = new Set();
    this._attrs.delete(name);
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  appendChild(child) {
    if (child.parentNode) child.parentNode._detach(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  _detach(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = "";
    for (const node of nodes) this.appendChild(node);
  }
  remove() { if (this.parentNode) this.parentNode._detach(this); }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode || null;
    }
    return false;
  }
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let current = this;
    while (current instanceof FakeElement) {
      if (matchesSelector(current, selector)) return current;
      current = current.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child instanceof FakeElement) {
          if (matchesSelector(child, selector)) found.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  get isConnected() {
    const body = this.ownerDocument ? this.ownerDocument.body : null;
    let current = this;
    while (current) {
      if (current === body) return true;
      current = current.parentNode || null;
    }
    return false;
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; }
}

class FakeDocument extends FakeEventTarget {
  constructor(windowTarget) {
    super();
    this.parentNode = windowTarget;
    this.body = null;
    this.activeElement = null;
  }
  createElement(tagName) { return new FakeElement(tagName, this); }
}

function matchesSelector(element, selector) {
  return String(selector).split(",").some((part) => {
    const text = part.trim();
    if (!text) return false;
    let rest = text;
    const tagMatch = rest.match(/^[A-Za-z][\w-]*/);
    if (tagMatch) {
      if (element.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const re = /(?:\.([\w-]+))|(?:\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\])/g;
    let consumed = 0;
    let match;
    while ((match = re.exec(rest))) {
      consumed += match[0].length;
      if (match[1]) {
        if (!element.classList.contains(match[1])) return false;
      } else {
        const name = match[2];
        const expected = match[3] !== undefined ? match[3]
          : match[4] !== undefined ? match[4]
            : match[5] !== undefined ? match[5] : null;
        const actual = element.getAttribute(name);
        if (actual === null) return false;
        if (expected !== null && actual !== expected) return false;
      }
    }
    return consumed === rest.length;
  });
}

// --- app.mjs extraction harness ---------------------------------------------
const REQUIRED_FUNCTIONS = [
  "paletteFocusTargetOf", "paletteFocusElement", "restorePaletteFocus",
  "rememberPaletteReturnFocus", "paletteDragGhost", "paletteMoveGhost",
  "paletteDragAllowed", "detachPaletteDragListeners", "detachPaletteBodyListeners",
  "finishPaletteDrag", "suppressPaletteClick", "onPaletteDragMove", "onPaletteDragKey",
  "onPaletteDragEnd", "onPaletteDragCancel", "cancelPaletteDrag", "startPaletteDrag",
  "beginPaletteBodyDrag", "onPaletteBodyMove", "onPaletteBodyEnd", "onPaletteBodyCancel",
  "onPaletteGripPointerDown", "onPaletteItemPointerDown", "onPaletteItemClick",
  "paletteItemElement", "paletteViewState", "setPaletteStatus",
  "clearStalePaletteStatus", "renderPaletteResults", "resetPaletteSearchCollapsed",
  "onPaletteSearchInput", "onPaletteSearchKeydown", "clearPaletteSearch",
  "togglePaletteGroup", "openComponentDialog",
];
// Folding helpers are extracted when present (they are internal seams, not
// required names): the suite must still boot against the old implementation
// and fail on observable DOM behavior, not on harness setup.
const OPTIONAL_FUNCTIONS = [
  "paletteLibraryEntries", "togglePaletteVersions", "paletteVersionToggleElement",
  "onPaletteVersionsToggle", "paletteLibraryRowElements",
];
const FUNCTIONS = [...REQUIRED_FUNCTIONS, ...OPTIONAL_FUNCTIONS.filter((name) => APP.includes("function " + name + "("))];

function makeLibrary() {
  return {
    available: true,
    modules: [
      { moduleId: "m-alpha", name: "Block", category: "视觉", versions: [{ version: 9 }, { version: 10 }, { version: 2 }] },
      { moduleId: "m-beta", name: "Block", category: "音频", versions: [{ version: 1 }, { version: 3 }] },
      { moduleId: "m-solo", name: "Solo", category: "视觉", versions: [{ version: 1 }] },
    ],
  };
}

function makeEls(doc) {
  const palette = doc.createElement("aside");
  palette.setAttribute("id", "palette");
  doc.body.append(palette);
  const makeSection = (group) => {
    const section = doc.createElement("section");
    section.className = "palette-group";
    section.setAttribute("data-palette-group", group);
    const toggle = doc.createElement("button");
    toggle.type = "button";
    toggle.className = "palette-group-toggle";
    toggle.setAttribute("aria-expanded", "true");
    const list = doc.createElement("div");
    list.className = "palette-list";
    section.append(toggle, list);
    palette.append(section);
    return { toggle, list };
  };
  const builtin = makeSection("builtin");
  const shape = makeSection("shape");
  const subgraphs = makeSection("subgraphs");
  const library = makeSection("library");
  const paletteSearch = doc.createElement("input");
  paletteSearch.value = "";
  const paletteClear = doc.createElement("button");
  paletteClear.hidden = true;
  const paletteEmpty = doc.createElement("p");
  paletteEmpty.hidden = true;
  const paletteStatus = doc.createElement("p");
  paletteStatus.hidden = true;
  palette.append(paletteSearch, paletteClear, paletteEmpty, paletteStatus);
  const canvas = doc.createElement("div");
  canvas.clientWidth = 800;
  canvas.clientHeight = 600;
  const shell = doc.createElement("div");
  doc.body.append(shell, canvas);
  return {
    shell, canvas, palette, paletteSearch, paletteClear, paletteEmpty, paletteStatus,
    builtinToggle: builtin.toggle, builtinOpList: builtin.list,
    shapeToggle: shape.toggle, shapeOpList: shape.list,
    subgraphToggle: subgraphs.toggle, paletteSubgraphList: subgraphs.list,
    libraryToggle: library.toggle, paletteLibraryList: library.list,
  };
}

function makeHarness() {
  const window = new FakeEventTarget();
  const document = new FakeDocument(window);
  const body = document.createElement("body");
  body.parentNode = document;
  document.body = body;
  document.activeElement = body;
  const els = makeEls(document);
  const state = {
    doc: { version: 2, variables: {}, modules: {} },
    ops: [],
    path: [],
    bindings: [],
    drafts: new Map(),
    library: makeLibrary(),
    paletteQuery: "",
    paletteCollapsed: { builtin: false, shape: false, subgraphs: false, library: false },
    paletteSearchCollapsed: { builtin: false, shape: false, subgraphs: false, library: false },
    paletteVersionExpanded: new Set(),
    paletteDrag: null,
    paletteSuppressClick: false,
    pendingDrop: null,
    view: { zoom: 1 },
  };
  const flags = { busy: false, locked: false, dialogs: false };
  const calls = { insert: [], operator: 0, subgraph: 0 };
  const env = {
    state, els, document, window,
    Element: FakeElement, HTMLElement: FakeElement,
    POINTER_DRAG_THRESHOLD: 5,
    paletteView,
    anyDialogOpen: () => flags.dialogs,
    isLockedView: () => flags.locked,
    documentBusy: () => flags.busy,
    editBlocked: () => flags.busy || flags.locked,
    currentScope: () => ({ variables: {}, modules: {} }),
    defaultDropPoint: () => ({ x: 1, y: 2 }),
    insideCanvasClient: () => true,
    canvasPointFromClient: () => ({ x: 30, y: 40 }),
    opDialogOpen: () => flags.dialogs,
    publishDialogOpen: () => flags.dialogs,
    insertDialogOpen: () => flags.dialogs,
    upgradeDialogOpen: () => flags.dialogs,
    operatorDialogOpen: () => flags.dialogs,
    subgraphCopyDialogOpen: () => flags.dialogs,
    releaseDialogOpen: () => flags.dialogs,
    openInsertDialog: (moduleId, version, drop) => {
      calls.insert.push({ moduleId, version, drop });
      return true;
    },
    openOperatorDialog: () => { calls.operator += 1; return false; },
    openSubgraphCopyDialog: () => { calls.subgraph += 1; return false; },
  };
  const names = Object.keys(env);
  const source = FUNCTIONS.map(fn).join("\n")
    + "\nlet paletteBodyPress = null;\nlet paletteReturnFocus = null;\n"
    + "\nreturn {" + FUNCTIONS.join(", ") + "};";
  const api = new Function(...names, source)(...names.map((name) => env[name]));
  const item = (moduleId, version) => els.palette.querySelectorAll(".palette-item")
    .find((entry) => entry.dataset.key === `library:${moduleId}:${version}`) || null;
  const toggle = (moduleId) => els.palette.querySelectorAll(".palette-versions-toggle")
    .find((entry) => entry.dataset.moduleId === moduleId) || null;
  const click = (element, detail = 1) => {
    element.focus({ preventScroll: true });
    const event = new FakeEvent("click", { detail, cancelable: true });
    element.dispatchEvent(event);
    state.pendingDrop = null;
    return event;
  };
  const search = (query) => {
    els.paletteSearch.value = query;
    api.onPaletteSearchInput();
  };
  const setLibrary = (modules) => {
    state.library = { available: true, modules };
    api.renderPaletteResults();
  };
  return {
    api, state, els, document, window, flags, calls, item, toggle, click, search, setLibrary,
    history: () => els.paletteLibraryList.querySelectorAll(".palette-version-history"),
    toggles: () => els.paletteLibraryList.querySelectorAll(".palette-versions-toggle"),
  };
}

function libraryItems(state) {
  const view = paletteView({ library: state.library });
  return view.groups.find((group) => group.id === "library").items;
}

// --- tests -------------------------------------------------------------------

test("paletteView stays flat with every version while grouping is numeric by moduleId, not by name", () => {
  const h = makeHarness();
  const items = libraryItems(h.state);
  assert.deepEqual(items.map((entry) => entry.key), [
    "library:m-alpha:10", "library:m-alpha:9", "library:m-alpha:2",
    "library:m-beta:3", "library:m-beta:1", "library:m-solo:1",
  ], "palette.mjs contract keeps every version flat and keyable");
  assert.deepEqual(
    items.filter((entry) => entry.moduleName === "Block").map((entry) => [entry.moduleId, entry.version]),
    [["m-alpha", 10], ["m-alpha", 9], ["m-alpha", 2], ["m-beta", 3], ["m-beta", 1]],
    "same-name modules with different moduleIds stay separate in the flat list",
  );

  // The synthetic library stores versions out of order ([9, 10, 2] and
  // [1, 3]). With the real paletteView feeding the real render path, the
  // numeric maximum is the single main row and history is numeric descending.
  h.api.renderPaletteResults();
  const alphaMain = h.item("m-alpha", "10");
  assert.ok(alphaMain, "v10 is the main row, not lexicographic v9");
  assert.equal(alphaMain.closest(".palette-version-main").children[0], alphaMain);
  assert.equal(alphaMain.querySelector(".palette-item-label").textContent, "Block · v10");
  assert.equal(h.item("m-alpha", "9"), null, "older alpha versions are not main rows while collapsed");
  assert.equal(h.item("m-beta", "3").closest(".palette-version-main").children[0], h.item("m-beta", "3"),
    "same name with a different moduleId has its own numeric main row");
  h.click(h.toggle("m-alpha"));
  assert.deepEqual(h.history().map((entry) => entry.dataset.version), ["9", "2"], "history is numeric descending");
  h.click(h.toggle("m-beta"));
  assert.deepEqual(
    h.history().filter((entry) => entry.dataset.moduleId === "m-beta").map((entry) => entry.dataset.version),
    ["1"], "same-name module keeps its own history",
  );
  assert.deepEqual(
    h.history().filter((entry) => entry.dataset.moduleId === "m-alpha").map((entry) => entry.dataset.version),
    ["9", "2"], "expanding a same-name sibling does not regroup alpha",
  );
});

test("collapsed rendering keeps one newest main row per moduleId with a sibling toggle; single versions stay bare", () => {
  const h = makeHarness();
  h.api.renderPaletteResults();
  const list = h.els.paletteLibraryList;
  assert.equal(list.hidden, false);
  assert.equal(list.children.length, 3, "two folded main rows plus one bare single-version row");
  const [alphaWrap, betaWrap, solo] = list.children;
  assert.equal(alphaWrap.classList.contains("palette-version-main"), true);
  assert.equal(betaWrap.classList.contains("palette-version-main"), true);
  assert.equal(alphaWrap.children.length, 2);
  const alphaMain = alphaWrap.children[0];
  const alphaToggle = alphaWrap.children[1];
  assert.equal(alphaMain.classList.contains("palette-item"), true);
  assert.equal(alphaMain.dataset.key, "library:m-alpha:10");
  assert.equal(alphaMain.dataset.moduleId, "m-alpha");
  assert.equal(alphaMain.dataset.version, "10");
  assert.equal(alphaMain.querySelector(".palette-item-label").textContent, "Block · v10");
  assert.equal(alphaMain.classList.contains("palette-version-history"), false);
  assert.equal(alphaToggle.tagName, "BUTTON");
  assert.equal(alphaToggle.type, "button");
  assert.equal(alphaToggle.classList.contains("palette-versions-toggle"), true);
  assert.equal(alphaToggle.classList.contains("palette-item"), false);
  assert.equal(alphaToggle.dataset.moduleId, "m-alpha");
  assert.equal(alphaToggle.getAttribute("aria-expanded"), "false");
  const collapsedLabel = alphaToggle.getAttribute("aria-label");
  assert.match(collapsedLabel, /^展开.*Block.*历史版本.*2/, "toggle has a Chinese accessible name with module and count");
  assert.equal(alphaToggle.title, collapsedLabel);
  assert.equal(alphaToggle.textContent, "", "toggle draws its arrow without a text child");
  assert.equal(alphaToggle.parentNode, alphaWrap, "toggle sits inside the main-row flex wrapper, beside the button");
  assert.equal(alphaMain.parentNode, alphaWrap);
  assert.equal(alphaToggle.closest(".palette-item"), null, "toggle is not nested in the insert button");
  assert.equal(alphaToggle.closest(".palette-version-main"), alphaWrap);
  assert.equal(alphaToggle.getAttribute("aria-disabled"), null);
  assert.equal(alphaToggle.classList.contains("is-disabled"), false);
  assert.equal(alphaMain.getAttribute("aria-disabled"), null);

  assert.equal(betaWrap.children[0].dataset.key, "library:m-beta:3");
  assert.equal(betaWrap.children[0].querySelector(".palette-item-label").textContent, "Block · v3");
  assert.equal(betaWrap.children[1].dataset.moduleId, "m-beta", "same-name module gets its own toggle");
  assert.equal(betaWrap.children[1].getAttribute("aria-expanded"), "false");
  assert.equal(solo.classList.contains("palette-item"), true, "single-version module keeps the old bare row");
  assert.equal(solo.classList.contains("palette-version-main"), false);
  assert.equal(solo.dataset.key, "library:m-solo:1");
  assert.equal(solo.closest(".palette-version-main"), null);
  assert.equal(h.toggle("m-solo"), null, "no toggle for a single-version module");
  assert.deepEqual(h.toggles().map((entry) => entry.dataset.moduleId), ["m-alpha", "m-beta"]);
  assert.equal(h.history().length, 0, "collapsed history rows are not in the DOM");
  assert.deepEqual(list.querySelectorAll(".palette-item").map((entry) => entry.dataset.key), [
    "library:m-alpha:10", "library:m-beta:3", "library:m-solo:1",
  ], "only the latest version is a clickable main row while collapsed");
});

test("toggle expands descending history and collapses without inserting; main and old rows insert their own versions", () => {
  const h = makeHarness();
  h.api.renderPaletteResults();
  const firstToggle = h.toggle("m-alpha");
  const toggleEvent = h.click(firstToggle);
  assert.equal(h.calls.insert.length, 0, "expanding never opens an insert");
  assert.equal(toggleEvent.defaultPrevented, true, "toggle consumes its own click");
  const expandedToggle = h.toggle("m-alpha");
  assert.notEqual(expandedToggle, firstToggle, "toggle was rebuilt with the list");
  assert.equal(expandedToggle.getAttribute("aria-expanded"), "true");
  assert.match(expandedToggle.getAttribute("aria-label"), /^收起.*Block.*历史版本.*2/);
  assert.equal(h.document.activeElement, expandedToggle, "focus stays on the matching toggle after redraw");

  const history = h.history();
  assert.deepEqual(history.map((entry) => entry.dataset.version), ["9", "2"], "history rows are descending");
  for (const row of history) {
    assert.equal(row.classList.contains("palette-item"), true);
    assert.equal(row.classList.contains("palette-version-history"), true);
    assert.equal(row.closest(".palette-version-main"), null, "history rows are siblings below the main wrapper");
    assert.equal(row.parentNode, h.els.paletteLibraryList);
    assert.equal(row.dataset.moduleId, "m-alpha");
  }
  assert.deepEqual(
    h.els.paletteLibraryList.querySelectorAll(".palette-item")
      .filter((row) => row.dataset.moduleId === "m-alpha").map((row) => row.dataset.version),
    ["10", "9", "2"],
    "the newest main row plus two history rows are the only alpha rows",
  );
  assert.equal(h.toggle("m-beta").getAttribute("aria-expanded"), "false", "other modules stay folded");
  assert.equal(h.history().filter((row) => row.dataset.moduleId === "m-beta").length, 0);

  h.click(history[0]);
  assert.equal(h.calls.insert.length, 1);
  assert.equal(h.calls.insert[0].moduleId, "m-alpha");
  assert.equal(String(h.calls.insert[0].version), "9", "old history row inserts its own version");
  assert.deepEqual(h.calls.insert[0].drop, { x: 1, y: 2 });

  h.click(h.item("m-alpha", "10"));
  assert.equal(h.calls.insert.length, 2);
  assert.equal(String(h.calls.insert[1].version), "10", "main row defaults to the newest version");

  h.click(h.toggle("m-alpha"));
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "false");
  assert.equal(h.history().length, 0, "collapsing removes history rows from the DOM");
  assert.equal(h.calls.insert.length, 2, "expanding/collapsing never inserts");
  assert.match(h.toggle("m-alpha").getAttribute("aria-label"), /^展开.*Block.*历史版本.*2/);
});

test("refresh keeps expansion per moduleId and recomputes the main row and history", () => {
  const h = makeHarness();
  h.api.renderPaletteResults();
  h.click(h.toggle("m-alpha"));
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true");
  h.state.pendingDrop = null;

  h.setLibrary([
    { moduleId: "m-alpha", name: "Block", category: "视觉", versions: [{ version: 2 }, { version: 12 }, { version: 9 }, { version: 11 }, { version: 10 }] },
    { moduleId: "m-beta", name: "Block", category: "音频", versions: [{ version: 1 }, { version: 3 }] },
  ]);
  const newMain = h.item("m-alpha", "12");
  assert.ok(newMain, "the new numeric maximum becomes the main row");
  assert.equal(newMain.querySelector(".palette-item-label").textContent, "Block · v12");
  assert.equal(newMain.closest(".palette-version-main").children[0], newMain);
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true", "expansion survives a catalog refresh");
  assert.deepEqual(h.history().map((entry) => entry.dataset.version), ["11", "10", "9", "2"]);
  assert.equal(h.toggle("m-beta").getAttribute("aria-expanded"), "false", "refresh does not expand other groups");
  assert.equal(h.item("m-alpha", "10"), h.history().find((entry) => entry.dataset.version === "10"));

  h.click(h.item("m-alpha", "10"));
  assert.equal(String(h.calls.insert.at(-1).version), "10", "the former main version is now selectable as history");

  // A downgrade refresh recomputes the main row too.
  h.setLibrary([
    { moduleId: "m-alpha", name: "Block", category: "视觉", versions: [{ version: 2 }, { version: 9 }] },
  ]);
  const downgraded = h.item("m-alpha", "9");
  assert.ok(downgraded);
  assert.equal(downgraded.closest(".palette-version-main").children[0], downgraded);
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true");
  assert.deepEqual(h.history().map((entry) => entry.dataset.version), ["2"]);

  // Falling back to one version removes the wrapper and toggle; history is gone.
  h.setLibrary([
    { moduleId: "m-alpha", name: "Block", category: "视觉", versions: [{ version: 9 }] },
  ]);
  assert.equal(h.item("m-alpha", "9").closest(".palette-version-main"), null);
  assert.equal(h.toggles().length, 0);
  assert.equal(h.history().length, 0);
});

test("search shows all matching versions flat (including old ones); clearing restores expansion and group folding", () => {
  const h = makeHarness();
  h.api.renderPaletteResults();
  h.click(h.toggle("m-alpha"));
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true");
  h.api.togglePaletteGroup("library");
  assert.equal(h.state.paletteCollapsed.library, true);
  assert.equal(h.els.paletteLibraryList.hidden, true);
  assert.equal(h.els.libraryToggle.getAttribute("aria-expanded"), "false");
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true", "group folding does not erase version expansion");

  h.search("v9");
  assert.equal(h.state.paletteQuery, "v9");
  assert.equal(h.els.paletteLibraryList.hidden, false, "search opens the matching group");
  assert.equal(h.els.libraryToggle.getAttribute("aria-expanded"), "true");
  assert.deepEqual(h.els.paletteLibraryList.children.map((entry) => entry.dataset.key), ["library:m-alpha:9"]);
  const flatOld = h.item("m-alpha", "9");
  assert.equal(flatOld.classList.contains("palette-version-history"), false, "search rows are flat, not history rows");
  assert.equal(flatOld.closest(".palette-version-main"), null);
  assert.equal(h.toggles().length, 0, "search renders no version toggles");
  assert.equal(h.history().length, 0);
  h.click(flatOld);
  assert.equal(h.calls.insert.length, 1);
  assert.equal(String(h.calls.insert[0].version), "9", "an old version found by search is directly insertable");

  h.search("Block");
  assert.deepEqual(h.els.paletteLibraryList.children.map((entry) => entry.dataset.key), [
    "library:m-alpha:10", "library:m-alpha:9", "library:m-alpha:2",
    "library:m-beta:3", "library:m-beta:1",
  ], "searching a shared name lists every matching version flat, newest first");
  assert.ok(h.els.paletteLibraryList.children.every((entry) => entry.classList.contains("palette-item")));
  assert.equal(h.toggles().length, 0);
  assert.equal(h.history().length, 0);

  h.api.clearPaletteSearch();
  assert.equal(h.state.paletteQuery, "");
  assert.equal(h.els.paletteLibraryList.hidden, true, "clearing restores the pre-search group collapse");
  assert.equal(h.els.libraryToggle.getAttribute("aria-expanded"), "false");
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true", "search never erases version expansion");
  h.api.togglePaletteGroup("library");
  assert.equal(h.els.paletteLibraryList.hidden, false);
  assert.deepEqual(h.history().map((entry) => entry.dataset.version), ["9", "2"], "expanded history is restored after clearing");
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true");
  assert.equal(h.toggle("m-beta").getAttribute("aria-expanded"), "false");
});

test("locked, busy and draft states only disable insertion; browsing history stays available and old rows stay uninsertable", () => {
  const h = makeHarness();
  h.flags.locked = true;
  h.api.renderPaletteResults();
  const lockedReason = "锁定视图只读，不能添加组件";
  const main = h.item("m-alpha", "10");
  assert.equal(main.classList.contains("is-disabled"), true);
  assert.equal(main.getAttribute("aria-disabled"), "true");
  assert.equal(main.title, lockedReason);
  assert.equal(main.querySelector(".palette-item-reason").textContent, lockedReason);
  const toggle = h.toggle("m-alpha");
  assert.equal(toggle.classList.contains("is-disabled"), false, "browsing toggle is not disabled");
  assert.equal(toggle.getAttribute("aria-disabled"), null);
  assert.equal(toggle.disabled, false);

  h.click(toggle);
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true", "history can still be expanded while locked");
  assert.deepEqual(h.history().map((entry) => entry.dataset.version), ["9", "2"]);
  h.click(h.item("m-alpha", "10"));
  assert.equal(h.calls.insert.length, 0, "locked main row does not insert");
  assert.equal(h.els.paletteStatus.textContent, lockedReason);
  assert.equal(h.els.paletteStatus.hidden, false);
  const lockedOld = h.item("m-alpha", "9");
  assert.equal(lockedOld.classList.contains("palette-version-history"), true);
  assert.equal(lockedOld.classList.contains("is-disabled"), true);
  assert.equal(lockedOld.getAttribute("aria-disabled"), "true");
  assert.equal(lockedOld.querySelector(".palette-item-reason").textContent, lockedReason);
  h.click(lockedOld);
  assert.equal(h.calls.insert.length, 0, "locked history row does not insert");
  assert.equal(h.els.paletteStatus.textContent, lockedReason);
  h.click(h.toggle("m-alpha"));
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "false", "toggle still collapses while locked");
  assert.equal(h.history().length, 0);

  h.flags.locked = false;
  h.flags.busy = true;
  h.api.renderPaletteResults();
  const busyReason = "正在同步修改，稍后再添加";
  assert.equal(h.item("m-alpha", "10").title, busyReason);
  assert.equal(h.toggle("m-alpha").getAttribute("aria-disabled"), null);
  h.click(h.toggle("m-alpha"));
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true", "history can still be expanded while busy");
  h.click(h.item("m-alpha", "9"));
  assert.equal(h.calls.insert.length, 0);
  assert.equal(h.els.paletteStatus.textContent, busyReason);

  h.flags.busy = false;
  h.state.drafts.set("draft-key", { name: "draft" });
  h.api.renderPaletteResults();
  const draftReason = "当前有未连线草稿，先完成连线再插入组合模块";
  assert.equal(h.item("m-alpha", "10").title, draftReason);
  assert.equal(h.toggle("m-alpha").getAttribute("aria-disabled"), null);
  h.click(h.item("m-alpha", "9"));
  assert.equal(h.calls.insert.length, 0);
  assert.equal(h.els.paletteStatus.textContent, draftReason);

  h.state.drafts.clear();
  h.api.renderPaletteResults();
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true", "expansion survives the disabled interval");
  assert.equal(h.history().length, 2);
  const unlockedOld = h.item("m-alpha", "9");
  assert.equal(unlockedOld.classList.contains("is-disabled"), false);
  assert.equal(unlockedOld.getAttribute("aria-disabled"), null);
  h.click(unlockedOld);
  assert.equal(h.calls.insert.length, 1);
  assert.equal(String(h.calls.insert[0].version), "9");
});

test("dragging the main row or its grip carries the newest version; toggle gestures never drag or insert", () => {
  const h = makeHarness();
  h.api.renderPaletteResults();
  const main = h.item("m-alpha", "10");
  main.dispatchEvent(new FakeEvent("pointerdown", { button: 0, pointerType: "mouse", pointerId: 7, clientX: 100, clientY: 100 }));
  assert.equal(h.state.paletteDrag, null, "a press alone does not start dragging");
  h.window.dispatchEvent(new FakeEvent("pointermove", { pointerId: 7, clientX: 113, clientY: 104 }));
  assert.ok(h.state.paletteDrag, "moving past the threshold starts the drag");
  assert.equal(h.state.paletteDrag.item.moduleId, "m-alpha");
  assert.equal(h.state.paletteDrag.item.version, 10, "dragging the main row carries the newest version");
  h.window.dispatchEvent(new FakeEvent("pointerup", { pointerId: 7, clientX: 113, clientY: 104 }));
  assert.equal(h.state.paletteDrag, null);
  assert.equal(h.calls.insert.length, 1);
  assert.equal(h.calls.insert[0].moduleId, "m-alpha");
  assert.equal(String(h.calls.insert[0].version), "10");
  assert.deepEqual(h.calls.insert[0].drop, { x: 30, y: 40 });
  h.state.pendingDrop = null;

  const syntheticClick = h.click(main);
  assert.equal(syntheticClick.defaultPrevented, true, "the compatibility click after a drag is swallowed");
  assert.equal(h.calls.insert.length, 1, "a drag does not insert twice");

  const grip = h.item("m-alpha", "10").querySelector(".palette-grip");
  assert.ok(grip);
  grip.dispatchEvent(new FakeEvent("pointerdown", { button: 0, pointerType: "mouse", pointerId: 8, clientX: 100, clientY: 100 }));
  assert.ok(h.state.paletteDrag, "the grip starts dragging immediately");
  h.window.dispatchEvent(new FakeEvent("pointermove", { pointerId: 8, clientX: 102, clientY: 102 }));
  h.window.dispatchEvent(new FakeEvent("pointerup", { pointerId: 8, clientX: 102, clientY: 102 }));
  assert.equal(h.calls.insert.length, 2);
  assert.equal(String(h.calls.insert[1].version), "10", "the grip of the main row also carries the newest version");
  h.state.pendingDrop = null;

  const toggle = h.toggle("m-alpha");
  toggle.dispatchEvent(new FakeEvent("pointerdown", { button: 0, pointerType: "mouse", pointerId: 9, clientX: 50, clientY: 50 }));
  assert.equal(h.state.paletteDrag, null, "the toggle has no drag binding");
  h.window.dispatchEvent(new FakeEvent("pointermove", { pointerId: 9, clientX: 70, clientY: 70 }));
  h.window.dispatchEvent(new FakeEvent("pointerup", { pointerId: 9, clientX: 70, clientY: 70 }));
  assert.equal(h.state.paletteDrag, null);
  assert.equal(h.calls.insert.length, 2, "toggle pointer gestures never insert");
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "false");
  h.click(toggle);
  assert.equal(h.toggle("m-alpha").getAttribute("aria-expanded"), "true", "a plain toggle click only expands");
  assert.equal(h.calls.insert.length, 2);
});

test("keyboard activation and focus restoration keep the toggle, focused old row and newest version reachable", () => {
  const h = makeHarness();
  h.api.renderPaletteResults();
  const toggle0 = h.toggle("m-alpha");
  toggle0.focus({ preventScroll: true });
  assert.equal(h.document.activeElement, toggle0);
  toggle0.dispatchEvent(new FakeEvent("click", { detail: 0, cancelable: true }));
  const toggle1 = h.toggle("m-alpha");
  assert.equal(h.document.activeElement, toggle1, "focus follows the rebuilt toggle with the same moduleId");
  assert.equal(toggle1.getAttribute("aria-expanded"), "true", "keyboard activation (detail 0) expands");

  const oldRow = h.item("m-alpha", "9");
  oldRow.focus({ preventScroll: true });
  h.api.renderPaletteResults();
  assert.equal(h.document.activeElement, h.item("m-alpha", "9"), "focus returns to the keyed old row after a repaint");
  assert.equal(h.item("m-alpha", "9").classList.contains("palette-version-history"), true);

  const main10 = h.item("m-alpha", "10");
  main10.focus({ preventScroll: true });
  h.setLibrary([
    { moduleId: "m-alpha", name: "Block", category: "视觉", versions: [{ version: 2 }, { version: 9 }, { version: 10 }, { version: 11 }] },
  ]);
  assert.equal(h.document.activeElement, h.item("m-alpha", "10"),
    "a focus on the former main row follows the same version into history after refresh");
  assert.equal(h.item("m-alpha", "11").closest(".palette-version-main").children[1].getAttribute("aria-expanded"), "true");
  h.click(h.item("m-alpha", "11"), 0);
  assert.equal(String(h.calls.insert.at(-1).version), "11", "keyboard click on the main row inserts the newest version");

  h.setLibrary([
    { moduleId: "m-solo", name: "Solo", category: "视觉", versions: [{ version: 1 }] },
  ]);
  const solo = h.item("m-solo", "1");
  assert.equal(solo.closest(".palette-version-main"), null);
  assert.equal(h.toggles().length, 0);
  h.click(solo, 0);
  assert.equal(String(h.calls.insert.at(-1).version), "1", "keyboard click still works on a single-version bare row");
});

function cssRule(selector) {
  const at = CSS.indexOf(selector);
  assert.notEqual(at, -1, "style.css must define " + selector);
  const open = CSS.indexOf("{", at + selector.length);
  assert.notEqual(open, -1, "unterminated CSS rule " + selector);
  assert.match(CSS.slice(at + selector.length, open), /^\s*$/, "selector match must be complete: " + selector);
  const close = CSS.indexOf("}", open);
  return CSS.slice(open + 1, close);
}

test("version fold styles provide the flex main row, aria-expanded arrow, history indent and wrapping category tags", () => {
  const main = cssRule(".palette-version-main");
  assert.match(main, /display\s*:\s*(?:inline-)?flex/, "main row is a flex container for the button and arrow");
  assert.match(main, /min-width\s*:\s*0/, "main row can shrink inside a narrow palette");
  assert.match(cssRule(".palette-version-main .palette-item"), /flex\s*:/, "main button shares the row with the toggle");
  const toggle = cssRule(".palette-versions-toggle");
  assert.match(toggle, /flex\s*:\s*none|width\s*:/, "toggle is a fixed-size control");
  assert.match(cssRule(".palette-versions-toggle::after"), /content\s*:\s*["']▾["']/, "arrow is drawn by CSS");
  assert.match(cssRule('.palette-versions-toggle[aria-expanded="false"]::after'), /rotate\(\s*-90deg\s*\)/);
  assert.match(cssRule('.palette-versions-toggle[aria-expanded="true"]::after'), /rotate\(\s*0(?:deg)?\s*\)/);
  assert.match(cssRule(".palette-version-main .palette-versions-toggle:hover"), /background\s*:/, "hover feedback");
  assert.match(cssRule(".palette-versions-toggle:focus-visible"), /outline\s*:\s*2px\s+solid\s+var\(--accent\)/, "keyboard focus ring");
  const history = cssRule(".palette-item.palette-version-history");
  assert.match(history, /width\s*:\s*calc\(100%\s*-\s*14px\)/, "history rows are indented by 14px");
  assert.match(history, /margin-left\s*:\s*14px/);
  assert.match(history, /min-width\s*:\s*0/);
  for (const selector of [".palette-version-main .palette-item-meta", ".palette-item.palette-version-history .palette-item-meta"]) {
    const body = cssRule(selector);
    assert.match(body, /flex\s*:\s*0\s+1\s+auto/, selector + " lets the category tag shrink");
    assert.match(body, /min-width\s*:\s*0/, selector + " can shrink to zero");
    assert.match(body, /max-width\s*:\s*100%/, selector + " stays within the row");
    assert.match(body, /white-space\s*:\s*normal/, selector + " wraps instead of truncating");
    assert.match(body, /overflow-wrap\s*:\s*anywhere/, selector + " wraps long tags");
  }
});
