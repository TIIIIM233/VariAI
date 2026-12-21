import test from "node:test";
import assert from "node:assert/strict";
import { createEdgeEditor } from "../../src/vari_ai/app/static/edge-ui.mjs";
import { resolveNetRoutes, reconnectConflict } from "../../src/vari_ai/app/static/net-ui.mjs";
import { edgeKey } from "../../src/vari_ai/app/static/edge-edit.mjs";
import { edgePathData, planEdgeRoutes } from "../../src/vari_ai/app/static/routing.mjs";
import { buildFlowScene } from "../bench/flow-scene.mjs";

const pt = (x, y) => ({ x, y });
const line = (x0, y0, x1, y1) => ({ type: "line", p0: pt(x0, y0), p1: pt(x1, y1) });

// ---- 伪 DOM：只实现 edge-ui / net-ui 用到的最小表面 ---------------------

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.dataset = {};
    this._attrs = {};
    this._classes = new Set();
    this._listeners = {};
    this.textContent = "";
    this.disabled = false;
    this.offsetWidth = 120;
    this.offsetHeight = 40;
    this.classList = {
      add: (...names) => { names.forEach((name) => name && this._classes.add(name)); },
      remove: (...names) => { names.forEach((name) => this._classes.delete(name)); },
      toggle: (name, force) => {
        const want = force === undefined ? !this._classes.has(name) : Boolean(force);
        if (want) this._classes.add(name); else this._classes.delete(name);
        return want;
      },
      contains: (name) => this._classes.has(name),
    };
  }

  get firstChild() { return this.children[0] || null; }

  setAttribute(name, value) {
    name = String(name);
    const text = value === null || value === undefined ? "" : String(value);
    this._attrs[name] = text;
    if (name === "class") {
      this._classes.clear();
      text.split(/\s+/).filter(Boolean).forEach((token) => this._classes.add(token));
    }
    if (name.indexOf("data-") === 0) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_all, ch) => ch.toUpperCase());
      this.dataset[camel] = text;
    }
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this._attrs, String(name)) ? this._attrs[String(name)] : null;
  }

  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, String(name)); }

  removeAttribute(name) { delete this._attrs[String(name)]; }

  appendChild(child) { return this.insertBefore(child, null); }

  insertBefore(child, ref) {
    if (!child) return child;
    detach(child);
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at >= 0) this.children.splice(at, 0, child); else this.children.push(child);
    child.parentNode = this;
    return child;
  }

  removeChild(child) {
    const at = this.children.indexOf(child);
    if (at >= 0) this.children.splice(at, 1);
    child.parentNode = null;
    return child;
  }

  remove() { detach(this); }

  contains(node) {
    let cursor = node;
    while (cursor) { if (cursor === this) return true; cursor = cursor.parentNode; }
    return false;
  }

  addEventListener(type, handler) {
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push(handler);
  }

  removeEventListener(type, handler) {
    const list = this._listeners[type];
    if (!list) return;
    const at = list.indexOf(handler);
    if (at >= 0) list.splice(at, 1);
  }

  closest(selector) {
    let cursor = this;
    while (cursor) {
      if (matchesSelector(cursor, selector)) return cursor;
      cursor = cursor.parentNode;
    }
    return null;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  getBBox() { return { x: 0, y: 0, width: 10, height: 10 }; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }; }
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() { return false; }
}

// 同一进程里其它测试文件也会提供伪 DOM：拆链只依赖 children 数组，避免混合节点时报错。
function detach(child) {
  const parent = child && child.parentNode;
  if (!parent) return;
  if (typeof parent.removeChild === "function") {
    parent.removeChild(child);
    return;
  }
  const at = parent.children ? parent.children.indexOf(child) : -1;
  if (at >= 0) parent.children.splice(at, 1);
  child.parentNode = null;
}

function matchSimple(element, selector) {
  let index = 0;
  while (index < selector.length) {
    const rest = selector.slice(index);
    let match = /^([a-zA-Z][\w-]*)/.exec(rest);
    if (match) {
      if (element.tagName !== match[1].toUpperCase()) return false;
      index += match[0].length;
      continue;
    }
    match = /^\.([\w-]+)/.exec(rest);
    if (match) {
      if (!element.classList.contains(match[1])) return false;
      index += match[0].length;
      continue;
    }
    match = /^\[([\w-]+)(?:="([^"]*)"|='([^']*)'|=([^\]]*))?\]/.exec(rest);
    if (match) {
      const name = match[1];
      const value = match[2] !== undefined ? match[2] : match[3] !== undefined ? match[3] : match[4];
      if (!element.hasAttribute(name)) return false;
      if (value !== undefined && element.getAttribute(name) !== value) return false;
      index += match[0].length;
      continue;
    }
    return false;
  }
  return true;
}

function matchesSelector(element, selector) {
  return String(selector).split(",").some((part) => matchSimple(element, part.trim()));
}

function makeEl(tag) { return new FakeElement(tag); }

const fakeDocument = {
  createElementNS: (_ns, tag) => makeEl(tag),
  createElement: (tag) => makeEl(tag),
  elementFromPoint: () => null,
};

function makeWindow() {
  return {
    innerWidth: 1024,
    innerHeight: 768,
    _listeners: {},
    addEventListener(type, handler) {
      if (!this._listeners[type]) this._listeners[type] = [];
      this._listeners[type].push(handler);
    },
    removeEventListener() {},
  };
}

// 等价于浏览器派发：对已注册监听逐个调用。
function fireEvent(target, type, event) {
  const list = target && target._listeners ? target._listeners[type] : null;
  if (!list) return event;
  const payload = event || {};
  payload.type = type;
  if (!payload.preventDefault) payload.preventDefault = () => { payload.defaultPrevented = true; };
  if (!payload.stopPropagation) payload.stopPropagation = () => {};
  for (const handler of [...list]) handler(payload);
  return payload;
}

// ---- 合成路由 ------------------------------------------------------------

function route(id, variable, moduleName, segments, extra = {}) {
  return {
    variable: { name: variable, x: 0, y: 0, w: 40, h: 20 },
    module: { name: moduleName, x: 300, y: 90, w: 60, h: 40 },
    side: "inputs",
    index: 0,
    total: 1,
    fromVariable: true,
    port: pt(300, 100),
    segments,
    obstacles: { modules: [], variables: [], texts: [], ports: [] },
    ...extra,
  };
}

function keyOf(routeValue) {
  return edgeKey([], {
    module: routeValue.module.name,
    kind: routeValue.side,
    index: routeValue.index,
    variable: routeValue.variable.name,
  });
}

function manualStyle(routeValue) {
  return { mode: "straight", points: [] };
}

// 两条异网手动直线完全重合：settle 会把后一条标成固定冲突。
function conflictFixture() {
  const a = route("a", "vA", "mA", [line(40, 100, 300, 100)]);
  const b = route("b", "vB", "mB", [line(40, 100, 300, 100)]);
  const styles = new Map([[keyOf(a), manualStyle(a)], [keyOf(b), manualStyle(b)]]);
  return { routes: [a, b], styles };
}

// ---- 被测编辑器 ----------------------------------------------------------

function setup(routes, styles, options = {}) {
  const svg = makeEl("svg");
  const node = makeEl("g");
  svg.appendChild(node);
  const anchor = svg.firstChild;
  const canvas = makeEl("div");
  const state = {
    svg,
    node,
    canvas,
    anchor,
    styles: styles instanceof Map ? styles : new Map(),
    locked: false,
    busy: false,
    painted: [],
    changed: [],
    removed: [],
    notes: [],
  };
  state.editor = createEdgeEditor({
    svg,
    canvas,
    point: (clientX, clientY) => ({ x: clientX, y: clientY }),
    context: () => ({ path: [], styles: state.styles, locked: state.locked, busy: state.busy, blocked: false, spaceHeld: false }),
    clearItems() { state.cleared = true; },
    paint: (styled) => {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("class", "edge");
      const d = edgePathData(styled.segments);
      path.setAttribute("d", d);
      svg.insertBefore(path, anchor);
      state.painted.push({ path, d, styled });
      return path;
    },
    changeStyle: (edge, style) => { state.changed.push({ edge, style }); },
    reconnect() {},
    remove: (edge) => { state.removed.push(edge); },
    notify: (message) => { state.notes.push(message); },
    hints: null,
  }, null);
  state.editor.draw(routes, anchor, options);
  return state;
}

function hitFor(state, moduleName) {
  return state.svg.querySelectorAll(".edge-hit").find((hit) => hit.dataset.edgeModule === moduleName) || null;
}

test.beforeEach(() => {
  globalThis.document = fakeDocument;
  globalThis.Element = FakeElement;
  globalThis.window = makeWindow();
});

test.afterEach(() => {
  delete globalThis.document;
  delete globalThis.Element;
  delete globalThis.window;
});

// ---- 1. 纯函数：没有手动样式时直接沿用传入结果 --------------------------

test("resolveNetRoutes: 无手动样式时不改路、不重算、不标 fixed", () => {
  const a = route("a", "vA", "mA", [line(40, 100, 300, 100)]);
  const b = route("b", "vB", "mB", [line(40, 160, 300, 160)]);
  const resolved = resolveNetRoutes([a, b], { styles: new Map(), path: [] });
  assert.equal(resolved.settled, false);
  assert.equal(resolved.list.length, 2);
  assert.equal(resolved.list[0].styled, a, "自动路线保留规划器结果");
  assert.equal(resolved.list[0].manual, false);
  assert.equal(resolved.list[1].styled, b);
  assert.equal(a.fixed, undefined, "输入不被改写");
});

test("resolveNetRoutes: 有手动样式时标 fixed、清旧 netIssue、同序返回", () => {
  const a = route("a", "vA", "mA", [line(40, 100, 300, 100)]);
  const b = route("b", "vB", "mB", [line(40, 160, 300, 160)]);
  const styles = new Map([[keyOf(b), manualStyle(b)]]);
  const resolved = resolveNetRoutes([a, b], { styles, path: [] });
  assert.equal(resolved.settled, true);
  assert.equal(resolved.list.length, 2);
  assert.equal(resolved.list[0].manual, false);
  assert.equal(resolved.list[1].manual, true);
  assert.equal(resolved.list[1].styled.fixed, true);
  assert.equal(resolved.list[1].styled.netIssue, undefined);
  assert.equal(b.fixed, undefined, "不改输入 route");
  assert.ok(Array.isArray(resolved.list[1].styled.segments), "保留可绘制几何");
});

test("resolveNetRoutes: settle 失败时不把未验证手动几何当已连接", () => {
  const bad = route("bad", "vBad", "mBad", [line(40, 100, 300, 100)]);
  const boom = [];
  Object.defineProperty(boom, "0", { get() { throw new Error("boom"); } });
  bad.segments = boom;
  const ok = route("ok", "vOk", "mOk", [line(40, 160, 300, 160)]);
  const styles = new Map([[keyOf(bad), manualStyle(bad)]]);
  const resolved = resolveNetRoutes([bad, ok], { styles, path: [] });
  assert.equal(resolved.settled, false);
  assert.equal(resolved.list[0].styled.netIssue.kind, "pending");
  assert.equal(resolved.list[0].styled.segments, boom, "保留编辑锚点");
  assert.equal(resolved.list[1].styled, ok, "自动路线维持规划器结果");
});

// ---- 2. 主画布屏蔽未布通线路 --------------------------------------------

test("draw: 未布通路线不绘制、无命中/桥，只留两端警示与待布线角标", () => {
  const { routes, styles } = conflictFixture();
  const state = setup(routes, styles);
  assert.equal(state.painted.length, 1, "只有冲突中先占道的一条可见连接");
  assert.equal(state.painted[0].styled.variable.name, "vA");
  assert.equal(state.svg.querySelectorAll(".edge-hit").length, 1);
  assert.equal(state.svg.querySelectorAll(".edge-bridges").length, 0);
  assert.equal(state.svg.querySelectorAll(".edge-net-issue-ring").length, 2, "冲突线两端各一个警示环");
  assert.equal(state.svg.querySelectorAll(".edge-net-issue-hit").length, 2);
  assert.equal(state.svg.querySelectorAll(".edge-net-issue-mark").length, 1, "固定冲突点打叉");
  const badge = state.canvas.querySelector(".edge-net-badge");
  assert.ok(badge, "角标出现");
  assert.match(badge.textContent, /1 条待布线/);
  assert.equal(state.svg.querySelectorAll(".edge-net-trunks").length, 0, "单条主干没有主干层");
});

test("draw: 精算回填传入上一轮网络层节点作 anchor 时仍能重画", () => {
  const { routes, styles } = conflictFixture();
  const state = setup(routes, styles);
  // 模拟 app 精算回填：只删旧 edge 选择器，随后把当时 svg.firstChild（网络层组）当 anchor 传入。
  for (const el of state.svg.querySelectorAll(".edge, .edge-hit, .edge-arrow, .edge-handles")) el.remove();
  const staleAnchor = state.svg.firstChild;
  assert.ok(staleAnchor && staleAnchor.classList.contains("edge-net-issues"), "anchor 确实是上一轮网络层节点");
  assert.doesNotThrow(() => state.editor.draw(routes, staleAnchor));
  assert.equal(state.painted.length, 2, "回填后可见连接重新绘制");
  assert.equal(state.svg.querySelectorAll(".edge-hit").length, 1);
  assert.ok(state.svg.querySelector(".edge-net-issues"), "网络层重建");
});

test("draw: 无手动样式时保持原绘制与跨线桥", () => {
  const a = route("a", "vA", "mA", [line(40, 100, 300, 100)]);
  const b = route("b", "vB", "mB", [line(150, 40, 150, 200)]);
  const state = setup([a, b], new Map());
  assert.equal(state.painted.length, 2);
  assert.equal(state.svg.querySelectorAll(".edge-hit").length, 2);
  assert.equal(state.svg.querySelectorAll(".edge-bridges").length, 1);
  assert.equal(state.svg.querySelectorAll(".edge-net-issue-ring").length, 0);
  assert.equal(state.canvas.querySelector(".edge-net-badge"), null);
});

// ---- 3. 共享主干与分叉点 ------------------------------------------------

test("trunks: 同网主干只做命中，不叠画可见线；点主干列出分支并经原工具条选中", () => {
  const a = route("a", "vX", "m1", [line(40, 100, 300, 100)]);
  const b = route("b", "vX", "m2", [line(40, 100, 300, 100)]);
  const state = setup([a, b], new Map());
  assert.equal(state.painted.length, 2, "每条连接仍有自己的 path 与命中");
  assert.equal(state.svg.querySelectorAll(".edge-net-trunk").length, 0, "不叠画可见直线");
  const hits = state.svg.querySelectorAll(".edge-net-trunk-hit");
  assert.ok(hits.length >= 1, "共享区间有主干命中");
  assert.equal(state.svg.querySelectorAll(".edge-net-dot-hit").length, 0, "同起同终的直段不标实点");

  fireEvent(state.svg, "pointerdown", { target: hits[0], clientX: 120, clientY: 100, button: 0 });
  const menu = state.canvas.querySelector(".edge-net-branches");
  assert.ok(menu, "主干点击弹出分支列表");
  assert.equal(state.cleared, true, "主干选择清除模块或变量选区");
  const items = menu.querySelectorAll("[data-net-branch]");
  assert.equal(items.length, 2);
  assert.equal(state.svg.querySelectorAll(".is-net-highlight").length, 2, "临时高亮整网");

  // Esc 退出高亮，且此时 Delete 不得删除任何连接。
  assert.equal(state.editor.keydown({ key: "Escape" }), true);
  assert.equal(state.canvas.querySelector(".edge-net-branches"), null);
  assert.equal(state.svg.querySelectorAll(".is-net-highlight").length, 0);

  // 再点主干，Delete 被安全吞掉（主干高亮不是可真删的选择）。
  fireEvent(state.svg, "pointerdown", { target: state.svg.querySelectorAll(".edge-net-trunk-hit")[0], clientX: 120, clientY: 100, button: 0 });
  assert.equal(state.editor.keydown({ key: "Delete" }), true);
  assert.equal(state.removed.length, 0, "未删除任何连接");

  // 选择分支：走原有选中与工具条，高亮让位给真实选择。
  const menu2 = state.canvas.querySelector(".edge-net-branches");
  const second = menu2.querySelectorAll("[data-net-branch]")[1];
  fireEvent(menu2, "click", { target: second, clientX: 120, clientY: 100 });
  const selected = state.editor.selected();
  assert.ok(selected, "分支选择进入原单线选中");
  assert.equal(selected.module, "m2");
  assert.equal(selected.variable, "vX");
  assert.equal(state.svg.querySelectorAll(".is-net-highlight").length, 0);
  assert.ok(state.canvas.querySelector(".edge-toolbar"), "原工具条出现");
});

test("trunks: 真实分叉点标实点，点分叉点列出所有覆盖连接", () => {
  const straight = line(40, 100, 300, 100);
  const branch = [
    line(40, 100, 150, 100),
    { type: "cubic", p0: pt(150, 100), p1: pt(160, 100), p2: pt(170, 110), p3: pt(170, 130) },
  ];
  const a = route("a", "vX", "m1", [straight]);
  const b = route("b", "vX", "m2", branch);
  const state = setup([a, b], new Map());
  const dots = state.svg.querySelectorAll(".edge-net-trunk-dot");
  assert.equal(dots.length, 1, "真正分叉处一个实点");
  const dotHits = state.svg.querySelectorAll(".edge-net-dot-hit");
  assert.equal(dotHits.length, 1);
  fireEvent(state.svg, "pointerdown", { target: dotHits[0], clientX: 150, clientY: 100, button: 0 });
  const menu = state.canvas.querySelector(".edge-net-branches");
  assert.ok(menu);
  assert.equal(menu.querySelectorAll("[data-net-branch]").length, 2, "贯穿主干与转出的分支一并列出");
});

test("draw: quick 预览不计算主干叠加，只保留明确的待布线提示", () => {
  const { routes, styles } = conflictFixture();
  const state = setup(routes, styles, { quick: true });
  assert.equal(state.svg.querySelectorAll(".edge-net-trunks").length, 0);
  assert.equal(state.svg.querySelectorAll(".edge-net-issue-ring").length, 2);
});

// ---- 4. 新增固定冲突预检 ------------------------------------------------

test("manualConflict: 复用旧冲突的不可绘制手动线，同网不拦", () => {
  const { routes, styles } = conflictFixture();
  const state = setup(routes, styles);
  const conflict = state.editor.net.manualConflict(keyOf(routes[0]), [line(40, 100, 300, 100)], "vA");
  assert.ok(conflict, "与另一变量的固定（未布通）手动线冲突仍要拦");
  assert.equal(conflict.other, "vB");
  assert.equal(conflict.kind, "overlap");
  assert.equal(state.editor.net.manualConflict(keyOf(routes[0]), [line(40, 100, 300, 100)], "vB"), null, "同网允许共享");
  assert.equal(state.editor.net.manualConflict(keyOf(routes[0]), [line(40, 400, 300, 400)], "vA"), null, "无交集不拦");
});

test("clear: 普通取消选线只收起临时态，保留主干/徽标/冲突预检 entries", () => {
  const { routes, styles } = conflictFixture();
  const state = setup(routes, styles);
  state.editor.clear();
  assert.ok(state.canvas.querySelector(".edge-net-badge"), "徽标不被普通取消选线删除");
  assert.equal(state.svg.querySelectorAll(".edge-net-issue-ring").length, 2);
  assert.ok(state.editor.net.manualConflict(keyOf(routes[0]), [line(40, 100, 300, 100)], "vA"), "冲突预检数据仍有效");
});

test("z-order: 主干热区与警示端点位于节点层之下，端口仍可编辑", () => {
  const { routes, styles } = conflictFixture();
  const state = setup(routes, styles);
  const issues = state.svg.querySelector(".edge-net-issues");
  assert.ok(issues);
  assert.ok(state.svg.children.indexOf(issues) < state.svg.children.indexOf(state.node), "警示层低于节点层");
});

test("previewConflict: 拖动预览避开已画出的异网自动线", () => {
  const a = route("a", "vA", "mA", [line(40, 100, 300, 100)]);
  const b = route("b", "vB", "mB", [line(40, 160, 300, 160)]);
  const state = setup([a, b], new Map());
  const hit = state.editor.net.previewConflict(keyOf(a), [line(40, 160, 300, 160)], "vA");
  assert.ok(hit, "预览不得与异网自动线共线");
  assert.equal(hit.other, "vB");
  assert.equal(state.editor.net.previewConflict(keyOf(a), [line(40, 160, 300, 160)], "vB"), null, "同网允许预览共享");
});

test("toolbar: 样式变更新增长期冲突时不提交并提示", () => {
  const { routes, styles } = conflictFixture();
  const state = setup(routes, styles);
  const hit = hitFor(state, "mA");
  assert.ok(hit);
  fireEvent(state.svg, "pointerdown", { target: hit, button: 0, clientX: 200, clientY: 100 });
  assert.ok(state.editor.selected(), "先选中固定线");
  const toolbar = state.canvas.querySelector(".edge-toolbar");
  const button = toolbar.querySelectorAll("[data-edge-action]").find((el) => el.dataset.edgeAction === "straight");
  fireEvent(toolbar, "click", { target: button, clientX: 200, clientY: 100 });
  assert.equal(state.changed.length, 0, "冲突样式未提交");
  assert.ok(state.notes.some((note) => note.indexOf("冲突") >= 0), "提示冲突变量与位置");
  assert.ok(state.notes.some((note) => note.indexOf("vB") >= 0));
});

test("conflicts: 列表可重置折点，只读时拒绝", () => {
  const { routes, styles } = conflictFixture();
  const state = setup(routes, styles);
  const badge = state.canvas.querySelector(".edge-net-badge");
  fireEvent(badge, "click", { target: badge });
  let panel = state.canvas.querySelector(".edge-net-conflicts");
  assert.ok(panel && panel.classList.contains("is-open"), "角标打开待布线列表");
  const reset = panel.querySelectorAll("[data-net-reset]")[0];
  assert.ok(reset, "手动折点可重置");
  fireEvent(panel, "click", { target: reset, clientX: 10, clientY: 10 });
  assert.equal(state.changed.length, 1);
  assert.equal(state.changed[0].edge.variable, "vB");
  assert.equal(state.changed[0].style, null, "重置为自动走线");

  const locked = setup(routes, styles);
  locked.locked = true;
  const lockedBadge = locked.canvas.querySelector(".edge-net-badge");
  fireEvent(lockedBadge, "click", { target: lockedBadge });
  panel = locked.canvas.querySelector(".edge-net-conflicts");
  const lockedReset = panel.querySelectorAll("[data-net-reset]")[0];
  fireEvent(panel, "click", { target: lockedReset });
  assert.equal(locked.changed.length, 0, "只读不能重置折点");
  assert.ok(locked.notes.some((note) => note.indexOf("只读") >= 0 || note.indexOf("锁定") >= 0));
});

test("主干只描一次，另一条分支仍有完整命中和独立删除键", () => {
  const a = route("a", "x", "m1", [line(40, 100, 300, 100)]);
  const b = route("b", "x", "m2", [line(40, 100, 150, 100), line(150, 100, 150, 130)]);
  const state = setup([a, b], new Map());
  assert.equal(state.painted[0].path.getAttribute("stroke-dasharray"), null);
  assert.equal(state.painted[1].path.getAttribute("stroke-dasharray"), "0 110 30 0");
  assert.equal(hitFor(state, "m2").getAttribute("d"), edgePathData(b.segments));
  fireEvent(state.svg, "pointerdown", { target: state.svg.querySelector(".edge-net-trunk-hit"), button: 0 });
  const menu = state.canvas.querySelector(".edge-net-branches");
  fireEvent(menu, "click", { target: menu.querySelectorAll("[data-net-branch]")[1] });
  state.editor.keydown({ key: "Delete" });
  assert.deepEqual(state.removed.map(e => e.module), ["m2"]);
});

test("只读边界分支不能通过主干菜单选中后按 Delete 删除", () => {
  const a = route("a", "x", "normal", [line(40, 100, 300, 100)]);
  const b = route("b", "x", "sub", [line(40, 100, 300, 100)]);
  b.module.kind = "subgraph";
  const state = setup([a, b], new Map());
  fireEvent(state.svg, "pointerdown", { target: state.svg.querySelector(".edge-net-trunk-hit"), button: 0 });
  const menu = state.canvas.querySelector(".edge-net-branches");
  fireEvent(menu, "click", { target: menu.querySelectorAll("[data-net-branch]")[1] });
  state.editor.keydown({ key: "Delete" });
  assert.deepEqual(state.removed, []);
});

test("手动提交只受其它固定线约束，自动线让路；瞬时预览仍需避让", () => {
  const a = route("a", "x", "a", [line(40, 100, 300, 100)]);
  const b = route("b", "y", "b", [line(40, 150, 300, 150)]);
  const { editor } = setup([a, b], new Map());
  assert.ok(editor.net.previewConflict(keyOf(b), a.segments, "y"));
  assert.equal(editor.net.manualConflict(keyOf(b), a.segments, "y"), null);
});

test("重连迁移后只拦新增的异网固定冲突，不修改文档或折点", () => {
  const { routes, styles } = conflictFixture();
  const a = routes[0];
  const old = { ...a, variable: routes[1].variable };
  const before = new Map([[keyOf(old), manualStyle(old)], [keyOf(routes[1]), manualStyle(routes[1])]]);
  const snapshot = structuredClone({ routes, styles, before });
  const hit = reconnectConflict(routes, [], before, styles);
  assert.ok(hit && Number.isFinite(hit.x) && Number.isFinite(hit.y));
  assert.deepEqual([hit.variable, hit.other].sort(), ["vA", "vB"]);
  assert.equal(reconnectConflict(routes, [], styles, styles), null, "不让已有无关冲突阻止重连");
  assert.equal(reconnectConflict([old, routes[1]], [], styles, before), null, "同网允许");
  assert.equal(reconnectConflict(routes, [], before, new Map([[keyOf(a), manualStyle(a)]])), null, "自动让路");
  assert.deepEqual({ routes, styles, before }, snapshot);
});

test("端点预览遇异网共线时提示待布线，移开后恢复，取消不提交", () => {
  const a = route("a", "x", "a", [line(40, 100, 300, 100)]);
  const b = route("b", "y", "b", [line(40, 150, 300, 150)]);
  const state = setup([a, b], new Map());
  const down = { button: 0, pointerId: 5, clientX: 40, clientY: 100 };
  fireEvent(state.svg, "pointerdown", { ...down, target: hitFor(state, "a") });
  const handle = state.svg.querySelectorAll("[data-edge-handle]").find(el => el.dataset.edgeHandle === "variable");
  assert.ok(handle);
  fireEvent(state.svg, "pointerdown", { ...down, target: handle });
  fireEvent(window, "pointermove", { ...down, clientY: 150 });
  assert.ok(state.svg.classList.contains("net-preview-pending"));
  assert.equal(state.svg.querySelector(".edge-drag-preview").getAttribute("d"), "");
  fireEvent(window, "pointermove", { ...down, clientY: 120 });
  assert.ok(!state.svg.classList.contains("net-preview-pending"));
  assert.ok(state.svg.querySelector(".edge-drag-preview").getAttribute("d"));
  state.editor.keydown({ key: "Escape" });
  assert.equal(state.svg.querySelector(".edge-drag-preview"), null);
  assert.equal(state.changed.length, 0);
});

test("两套 53 线场景进入编辑器后仍逐条可选，主干不丢分支，原结果不变", () => {
  const scene = buildFlowScene();
  for (const layout of [scene.autoLayout, scene.fixedLayout]) {
    const routes = planEdgeRoutes(layout, scene.nodes, []);
    const paths = routes.map(r => edgePathData(r.segments));
    const state = setup(routes, new Map());
    assert.equal(state.painted.length, 53);
    assert.deepEqual(state.painted.map(p => p.d), paths);
    assert.equal(state.svg.querySelectorAll(".edge-hit").length, 53);
    assert.ok(state.svg.querySelectorAll(".edge-net-trunk-hit").length > 0);
    assert.ok(state.painted.some(p => p.path.getAttribute("stroke-dasharray")));
    assert.equal(state.canvas.querySelector(".edge-net-badge"), null);
    assert.deepEqual(routes.map(r => edgePathData(r.segments)), paths);
  }
});
