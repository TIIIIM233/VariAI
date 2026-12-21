import test from "node:test";
import assert from "node:assert/strict";
import {
  BACKGROUND_ROUTE_MIN_EDGES,
  planEdgeRoutes,
} from "../../src/vari_ai/app/static/routing.mjs";
import { planPreviewRoutes } from "../../src/vari_ai/app/static/subgraph-preview.mjs";
import { appendSubgraphView } from "../../src/vari_ai/app/static/subgraph-view.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

// --------------------------- synthetic scopes -----------------------------

/**
 * `count` distinct variable nets feeding one module, one drawable edge each:
 * the minimal 12/13 edge boundary fixture for the preview routing branch.
 */
function fanScope(count) {
  const variables = [];
  const inputs = [];
  const edges = [];
  for (let index = 0; index < count; index += 1) {
    const name = "v" + index;
    variables.push({ name, x: 40, y: 20 + index * 26, w: 90, h: 20 });
    inputs.push("in" + index);
    edges.push({
      from: { kind: "variable", name },
      to: { kind: "module", name: "sink", port: "in" + index },
    });
  }
  const height = Math.max(160, 60 + count * 26);
  const layout = {
    width: 600,
    height,
    modules: [{
      name: "sink", kind: "module", op: "sum",
      x: 300, y: 20, w: 150, h: height - 40,
      inputs, outputs: [],
    }],
    variables,
    edges,
  };
  const nodes = { sink: { op: "sum", inputs, outputs: [] } };
  return { layout, nodes };
}

/**
 * A spread-out grid of small modules with one short input wire each: a large
 * but clean preview where the cost is the branch count, not parallelism.
 */
function gridScope(count) {
  const columns = 8;
  const modules = [];
  const variables = [];
  const edges = [];
  for (let index = 0; index < count; index += 1) {
    const name = "m" + index;
    const variableName = "v" + index;
    const x = 60 + (index % columns) * 200;
    const y = 20 + Math.floor(index / columns) * 84;
    modules.push({
      name, kind: "module", op: "relu",
      x, y, w: 90, h: 44, inputs: ["in"], outputs: [],
    });
    variables.push({ name: variableName, x: x - 130, y: y + 12, w: 60, h: 20 });
    edges.push({
      from: { kind: "variable", name: variableName },
      to: { kind: "module", name, port: "in" },
    });
  }
  const layout = {
    width: 60 + columns * 200 + 130,
    height: 40 + Math.ceil(count / columns) * 84,
    modules,
    variables,
    edges,
  };
  const nodes = {};
  for (const module of modules) {
    nodes[module.name] = { op: module.op, inputs: module.inputs, outputs: module.outputs };
  }
  return { layout, nodes };
}

function portShape(route) {
  return {
    fromVariable: route.fromVariable,
    module: route.module.name,
    side: route.side,
    index: route.index,
    total: route.total,
    variable: route.variable.name,
    port: route.port,
  };
}

function segmentsOf(route) {
  return JSON.parse(JSON.stringify(route.segments));
}

function assertIssueShape(route) {
  const issue = route.netIssue;
  assert.ok(issue && typeof issue === "object", "未布通路线必须带 netIssue");
  assert.ok(["pending", "fixed", "blocked"].includes(issue.kind), "netIssue.kind 必须是三种状态之一");
  assert.equal(typeof issue.other, "string", "netIssue.other 必须是变量名或空串");
  assert.ok(Number.isFinite(issue.x) && Number.isFinite(issue.y), "netIssue 必须带有限坐标");
}

/** Endpoint conventions every dense fallback must keep, whatever the status. */
function assertRouteEnds(route) {
  const first = route.segments[0];
  const last = route.segments[route.segments.length - 1];
  assert.ok(first && last, "每条逻辑边都要有可编辑锚点");
  assert.equal(first.type, "line");
  assert.equal(last.type, "line");
  const variable = route.variable;
  const centerY = variable.y + variable.h / 2;
  const towardRight = route.port.x >= variable.x + variable.w / 2;
  const edgeX = towardRight ? variable.x + variable.w : variable.x;
  if (route.fromVariable) {
    assert.equal(first.p0.x, edgeX, "输入线应从面向端口的变量边缘出发");
    assert.equal(first.p0.y, centerY);
    assert.deepEqual(last.p1, route.port, "输入线应落在声明的端口中心");
    assert.ok(last.p1.x > last.p0.x, "输入线以水平向右的进线方向抵达端口");
  } else {
    assert.deepEqual(first.p0, route.port, "输出线应从声明的端口中心出发");
    assert.ok(first.p1.x > first.p0.x, "输出线先水平向右离开端口");
    assert.equal(last.p1.x, edgeX);
    assert.equal(last.p1.y, centerY);
  }
}

// ---------------------- 12/13 edge branch boundary ------------------------

test("12 条边仍走精算，13 条边转入缩略校验分支且逐条保留逻辑边", () => {
  const twelve = fanScope(12);
  const plan12 = planPreviewRoutes(twelve.layout, twelve.nodes);
  assert.equal(plan12.thumbnail, false, "12 条边必须保留小图精算");
  assert.equal(plan12.settled, true);
  assert.equal(plan12.quick, false);
  assert.equal(plan12.routes.length, 12);
  const exact12 = planEdgeRoutes(twelve.layout, twelve.nodes, []);
  assert.deepEqual(plan12.routes.map(portShape), exact12.map(portShape));
  assert.deepEqual(
    plan12.routes.map((route) => [portShape(route), segmentsOf(route)]),
    exact12.map((route) => [portShape(route), segmentsOf(route)]),
    "小图路线必须与精算结果完全一致",
  );

  const thirteen = fanScope(13);
  const plan13 = planPreviewRoutes(thirteen.layout, thirteen.nodes);
  assert.equal(plan13.thumbnail, true, "13 条边必须转入有界缩略分支");
  assert.equal(plan13.quick, false, "13 条边远低于快速校验阈值");
  assert.equal(plan13.routes.length, 13, "缩略分支不得丢任何逻辑边");
  const exact13 = planEdgeRoutes(thirteen.layout, thirteen.nodes, []);
  assert.deepEqual(
    plan13.routes.map(portShape),
    exact13.map(portShape),
    "缩略分支必须逐条保留端口对应与顺序",
  );
  for (const route of plan13.routes) {
    assert.equal(route.thumbnail, true);
    assert.ok(Array.isArray(route.segments) && route.segments.length > 0, "缩略线必须有几何锚点");
    assert.strictEqual(route.obstacles.modules, thirteen.layout.modules, "缩略线沿用共享障碍引用");
    assert.strictEqual(route.obstacles.variables, thirteen.layout.variables);
  }
});

test("缩略分支把全量 routes 交给 settleNetRoutes 校验，未布通保留锚点并标状态", () => {
  const { layout, nodes } = fanScope(13);
  const plan = planPreviewRoutes(layout, nodes);
  assert.equal(plan.settled, true, "静态接入的 settleNetRoutes 必须完成全量校验");
  assert.equal(plan.routes.length, 13, "校验不得增删逻辑边");
  for (const route of plan.routes) {
    assert.equal(route.thumbnail, true);
    if (route.netIssue) {
      assertIssueShape(route);
      assert.ok(route.segments.length > 0, "未布通路线必须保留原 segments 作为编辑锚点");
    }
  }
});

// ----------------------------- failure paths ------------------------------

test("网格超限或预算耗尽时逐条有界兜底并明确待布线，绝不丢边", () => {
  const { layout, nodes } = fanScope(13);
  const shapes = planPreviewRoutes(layout, nodes).routes.map(portShape);
  for (const limits of [{ gridVertices: 1 }, { workBudget: 0 }]) {
    const plan = planPreviewRoutes(layout, nodes, limits);
    assert.equal(plan.thumbnail, true);
    assert.equal(plan.settled, true, "超预算兜底仍要经过全量校验");
    assert.equal(plan.routes.length, 13, "兜底不得丢逻辑边");
    assert.deepEqual(plan.routes.map(portShape), shapes, "兜底仍保持端口对应与顺序");
    for (const route of plan.routes) {
      assert.equal(route.fallback, true);
      assert.equal(route.netIssue.kind, "pending", "未被校验重布的兜底路径必须明确标为待布线");
      assert.equal(route.netIssue.other, "");
      assert.ok(route.segments.length > 0);
      assertRouteEnds(route);
    }
  }
});

test("几何无效导致网格退化的密集图：每条逻辑边都标未布通，不残留已验证路径", () => {
  const { layout, nodes } = fanScope(13);
  // One variable without a box makes the whole grid unusable: every branch
  // degrades to a lane fallback, and none may be painted as connected.
  layout.variables[0] = { name: layout.variables[0].name };
  const plan = planPreviewRoutes(layout, nodes);
  assert.equal(plan.thumbnail, true);
  assert.equal(plan.routes.length, 13, "退化不得丢逻辑边");
  for (const route of plan.routes) {
    assert.equal(route.fallback, true);
    assertIssueShape(route);
    assert.equal(route.netIssue.kind, "pending");
  }
});

// -------------------------------- stress ----------------------------------

test("63/64 边压力：quick 只在达到画布后台阈值后启用，路线与预算内完成", () => {
  for (const count of [63, 64, 80]) {
    const { layout, nodes } = gridScope(count);
    const started = Date.now();
    const plan = planPreviewRoutes(layout, nodes);
    const elapsed = Date.now() - started;
    assert.equal(plan.thumbnail, true);
    assert.equal(plan.routes.length, count, `${count} 条边不得丢线`);
    assert.equal(
      plan.quick,
      count >= BACKGROUND_ROUTE_MIN_EDGES,
      `${count} 条边应按既有后台阈值决定是否快速校验`,
    );
    assert.ok(elapsed < 20000, `${count} 条边缩略图耗时 ${elapsed}ms，超出既有预算`);
    for (const route of plan.routes) {
      assert.equal(route.thumbnail, true);
      assert.ok(Array.isArray(route.segments), "每条逻辑边都保留锚点");
      if (route.netIssue) assertIssueShape(route);
    }
  }
});

// ------------------------------- fake DOM ---------------------------------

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

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName;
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
    if (name === "class") {
      this._setClasses(new Set(String(value).split(/\s+/).filter(Boolean)));
      return;
    }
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
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  get textContent() {
    return this.children.length ? this.children.map((child) => child.textContent).join("") : this._text;
  }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = String(value);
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
  createElementNS(_namespaceURI, tagName) { return new FakeElement(tagName, this); }
}

function makeGroup(doc, module) {
  const group = doc.createElementNS(SVG_NS, "g");
  group.setAttribute("class", "node subgraph");
  group.append(
    plain(doc, "rect", { class: "node-box", x: module.x, y: module.y, width: module.w, height: module.h }),
    plain(doc, "text", { class: "node-name", x: module.x + module.w / 2, y: module.y + 25 }, module.name),
  );
  return group;
}

function plain(doc, tag, attrs, text) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

const line = (x0, y0, x1, y1) => ({ type: "line", p0: { x: x0, y: y0 }, p1: { x: x1, y: y1 } });

function viewLayout() {
  return {
    width: 520,
    height: 240,
    modules: [{
      name: "m", kind: "module", op: "add",
      x: 220, y: 40, w: 120, h: 140,
      inputs: ["a", "b", "c"], outputs: ["d"],
    }],
    variables: [
      { name: "a", x: 20, y: 50, w: 60, h: 20 },
      { name: "b", x: 20, y: 100, w: 60, h: 20 },
      { name: "c", x: 20, y: 150, w: 60, h: 20 },
      { name: "d", x: 400, y: 100, w: 60, h: 20 },
    ],
    edges: [],
  };
}

function viewNodes() {
  return { m: { op: "add", inputs: ["a", "b", "c"], outputs: ["d"] } };
}

function viewRoute(layout, { variable, port, segments, issue, fromVariable = true }) {
  const route = {
    fromVariable,
    variable: layout.variables.find((entry) => entry.name === variable),
    module: layout.modules[0],
    side: fromVariable ? "inputs" : "outputs",
    index: 0,
    total: 1,
    port,
    segments,
  };
  if (issue) route.netIssue = issue;
  return route;
}

function viewCard({ layout = viewLayout(), nodes = viewNodes(), routes, thumbnail = false, settled = true }) {
  const module = {
    name: "outer", kind: "subgraph", op: null,
    x: 40, y: 30, w: 560, h: 320,
    inputs: [], outputs: [],
    preview: {
      path: ["outer"],
      scale: 1,
      dx: 60,
      dy: 90,
      nodes,
      layout,
      routePlan: { layout, nodes, routes, thumbnail, settled },
    },
  };
  return module;
}

function renderCard(module) {
  const doc = new FakeDocument();
  const group = makeGroup(doc, module);
  appendSubgraphView(group, module, { onToggle: () => {} });
  const previewEl = group.querySelector(".sg-preview");
  assert.ok(previewEl, "展开卡片应画出预览层");
  return { doc, group, previewEl };
}

function edgesOf(previewEl) {
  const content = previewEl.querySelector(".sg-preview-content");
  const layer = content.children.find((child) => child.classList.contains("sg-mini-edges"));
  return layer ? layer.children : [];
}

// --------------------------- unplaced drawing -----------------------------

test("未布通路线只画两端断开的短标记或小环，不生成箭头，正常路线保持原样", () => {
  const layout = viewLayout();
  const routes = [
    viewRoute(layout, { variable: "a", port: { x: 220, y: 60 }, segments: [line(80, 60, 190, 60)] }),
    viewRoute(layout, {
      variable: "b", port: { x: 220, y: 110 }, segments: [line(80, 110, 190, 110)],
      issue: { kind: "pending", other: "c", x: 150, y: 110 },
    }),
    viewRoute(layout, {
      variable: "c", port: { x: 220, y: 160 }, segments: [line(80, 160, 190, 160)],
      issue: { kind: "blocked", other: "a", x: 160, y: 160 },
    }),
    viewRoute(layout, {
      variable: "d", port: { x: 340, y: 110 }, fromVariable: false,
      segments: [line(340, 110, 400, 110)],
    }),
    viewRoute(layout, {
      variable: "b", port: { x: 220, y: 200 }, segments: [line(120, 200, 120, 200)],
      issue: { kind: "pending", other: "", x: 120, y: 200 },
    }),
    viewRoute(layout, {
      variable: "a", port: { x: 220, y: 190 }, segments: [],
      issue: { kind: "pending", other: "", x: 220, y: 190 },
    }),
  ];
  const { previewEl } = renderCard(viewCard({ layout, routes, thumbnail: true }));
  const painted = edgesOf(previewEl);
  const paths = previewEl.querySelectorAll(".sg-mini-edge");
  // 每条有几何的逻辑边仍对应一个 sg-mini-edge path，类名不变。
  assert.equal(paths.length, 5, "四条有锚点路线加一条正常输出线");
  const pending = previewEl.querySelectorAll(".sg-mini-edge-pending");
  assert.equal(pending.length, 3, "三条未布通路线必须走待布线样式");
  for (const path of pending) {
    assert.equal(path.getAttribute("stroke-dasharray"), "3 2.6");
    assert.equal(path.getAttribute("opacity"), "0.62");
    assert.ok(path.querySelector("title").textContent.length > 0, "待布线要说明状态");
  }
  const stubbed = pending.filter((path) => !path.getAttribute("d").includes(" A "));
  assert.equal(stubbed.length, 2, "有几何的未布通路线用两端短标记");
  const expectedStubs = [
    "M 80 110 L 87 110 M 190 110 L 183 110",
    "M 80 160 L 87 160 M 190 160 L 183 160",
  ];
  assert.deepEqual(stubbed.map((path) => path.getAttribute("d")).sort(), expectedStubs.sort());
  for (const path of stubbed) {
    const xs = (path.getAttribute("d").match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
      .filter((_value, index) => index % 2 === 0);
    assert.ok(Math.max(...xs.filter((x) => x < 120)) - Math.min(...xs) <= 8, "起点短标记必须很短");
    assert.ok(Math.max(...xs) - Math.min(...xs.filter((x) => x > 150)) <= 8, "终点短标记必须很短");
    assert.equal(
      xs.some((x) => x > 95 && x < 175),
      false,
      "未布通路线中间必须断开，不能画出整条线",
    );
  }
  const ringed = pending.filter((path) => path.getAttribute("d").includes(" A "));
  assert.equal(ringed.length, 1, "没有方向信息的未布通路线用一个小环");
  assert.match(ringed[0].getAttribute("d"), /^M 117\.4 200 A 2\.6 2\.6 0 1 1 122\.6 200/);
  assert.equal(previewEl.querySelectorAll(".sg-mini-arrow").length, 2, "未布通路线不得画箭头");
  const normal = paths.filter((path) => !path.classList.contains("sg-mini-edge-pending"));
  assert.equal(normal.length, 2);
  const normalData = normal.map((path) => path.getAttribute("d")).sort();
  assert.deepEqual(normalData, ["M 340 110 L 400 110", "M 80 60 L 190 60"], "正常路线仍画完整线");
  for (const path of normal) {
    assert.equal(path.getAttribute("stroke-dasharray"), null, "正常路线不得被降级样式污染");
  }
  const titles = pending.map((path) => path.querySelector("title").textContent);
  assert.ok(titles.some((text) => text.includes("待布线")), "待布线状态要可读");
  assert.ok(titles.some((text) => text.includes("本轮未找到通路")), "无解状态要可读");
  const anchors = previewEl.querySelectorAll(".sg-mini-edge-anchor");
  assert.equal(anchors.length, 1, "没有几何的未布通路线仍要留一个锚点标记");
  const circle = anchors[0].querySelector("circle");
  assert.equal(Number(circle.getAttribute("cx")), 220);
  assert.equal(Number(circle.getAttribute("cy")), 190);
  assert.equal(anchors[0].querySelector("title").textContent, "a：待布线");
  // Five route paths + two arrows + one anchor mark, in paint order.
  assert.equal(painted.length, 8, "边层包含五条路线、两个箭头和一个锚点");
});

// ------------------------------- count badge ------------------------------

function manyRoutes(layout, count, issues = {}) {
  const routes = [];
  for (let index = 0; index < count; index += 1) {
    const y = 60 + index * 4;
    routes.push(viewRoute(layout, {
      variable: "a",
      port: { x: 220, y },
      segments: [line(80, y, 190, y)],
      issue: issues[index],
    }));
  }
  return routes;
}

test("卡片角标标出总边数与未布通状态，全部布通时保持安静", () => {
  const layout = viewLayout();
  const mixed = renderCard(viewCard({
    layout,
    routes: manyRoutes(layout, 13, {
      3: { kind: "pending", other: "b", x: 150, y: 72 },
      9: { kind: "blocked", other: "a", x: 160, y: 96 },
    }),
    thumbnail: true,
    settled: true,
  }));
  const badge = mixed.previewEl.querySelector(".sg-preview-issue");
  assert.ok(badge, "有未布通分支时卡片要标数量 " + JSON.stringify(mixed.previewEl.children.map((child) => [child.tagName, child.getAttribute("class")])));
  assert.equal(badge.textContent, "13 条线 · 2 条未布通");
  assert.match(badge.getAttribute("aria-label"), /待布线 1/);
  assert.match(badge.getAttribute("aria-label"), /本轮未找到通路 1/);
  assert.equal(badge.getAttribute("role"), null);
  assert.equal(badge.getAttribute("tabindex"), null);

  const clean = renderCard(viewCard({
    layout, routes: manyRoutes(layout, 13), thumbnail: true, settled: true,
  }));
  assert.equal(clean.previewEl.querySelector(".sg-preview-issue"), null, "全部布通时不打扰");

  const unvalidated = renderCard(viewCard({
    layout,
    routes: manyRoutes(layout, 7, Object.fromEntries(
      Array.from({ length: 7 }, (_entry, index) => [index, { kind: "pending", other: "", x: 150, y: 60 + index * 4 }]),
    )),
    thumbnail: true,
    settled: false,
  }));
  const warning = unvalidated.previewEl.querySelector(".sg-preview-issue");
  assert.ok(warning, "没有完成校验时卡片必须明说");
  assert.equal(warning.textContent, "7 条线 · 7 条未布通", "校验失败的预览要按未布通数量标出");
  assert.match(warning.getAttribute("aria-label"), /本轮未做冲突校验/);

  const small = renderCard(viewCard({
    layout,
    routes: manyRoutes(layout, 2, { 1: { kind: "fixed", other: "x", x: 150, y: 64 } }),
    thumbnail: false,
  }));
  const smallBadge = small.previewEl.querySelector(".sg-preview-issue");
  assert.ok(smallBadge, "小图的固定冲突同样要标出");
  assert.equal(smallBadge.textContent, "2 条线 · 1 条未布通");
  assert.match(smallBadge.getAttribute("aria-label"), /固定路径冲突 1/);
});

// --------------------------- failure safety -------------------------------

test("缺失、陈旧或畸形路由计划不抛错，按当前布局重算并保留逻辑边", () => {
  const layout = viewLayout();
  const nodes = viewNodes();
  const stale = viewCard({ layout, routes: manyRoutes(layout, 3) });
  stale.preview.routePlan = {
    layout: { ...layout },
    nodes,
    routes: [{ segments: [] }],
    thumbnail: false,
  };
  const staleCard = renderCard(stale);
  assert.equal(
    staleCard.previewEl.querySelectorAll(".sg-mini-edge").length,
    planEdgeRoutes(layout, nodes, []).length,
    "身份不匹配时必须重算当前布局的线",
  );

  const broken = viewCard({ layout, routes: [null, { segments: "nope" }, { netIssue: {} }] });
  const brokenCard = renderCard(broken);
  assert.equal(brokenCard.previewEl.querySelectorAll(".sg-mini-edge").length, 0, "畸形路线只跳过，不抛错");
  assert.ok(brokenCard.previewEl.querySelector(".sg-mini-node"), "畸形路线不影响节点绘制");

  const empty = viewCard({ layout: null, nodes: {}, routes: [], thumbnail: false, settled: true });
  const emptyCard = renderCard(empty);
  assert.ok(emptyCard.previewEl.querySelector(".sg-empty-hint"), "空布局仍画出空子图提示");
  assert.equal(emptyCard.previewEl.querySelectorAll(".sg-mini-edge").length, 0);
});
