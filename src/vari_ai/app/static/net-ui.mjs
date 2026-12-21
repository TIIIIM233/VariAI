// net-ui.mjs — 画布网络层：手动样式先占道精算、未布通提示、共享主干高亮与分支选择。
//
// 只负责画布呈现与临时交互；不写模型、不发请求、不反向引用 app。
// 禁共线判定由 routing.mjs#settleNetRoutes 与 net-geometry.mjs 提供，
// 共享主干只由 net-trunks.mjs#sharedTrunks 计算。
import { styledRoute } from "./edge-path.mjs";
import { edgeKey } from "./edge-edit.mjs";
import { settleNetRoutes } from "./routing.mjs";
import { netConflict, netProfile } from "./net-geometry.mjs";
import { sharedTrunks } from "./net-trunks.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const GRID = 10; // 绘制坐标按 0.1 取整（与 routing.mjs 的 round 一致）
const DOT_HIT_R = 8;
const ISSUE_HIT_R = 9;

const round = (value) => Math.round(value * GRID) / GRID;
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const pointOf = (value) => (value && finite(value.x) && finite(value.y) ? { x: value.x, y: value.y } : null);

// ---- 纯函数：把手动样式标 fixed 后交给 settleNetRoutes ----------------------

function routeEndpoints(route) {
  const segments = route && Array.isArray(route.segments) ? route.segments : [];
  if (segments.length > 0) {
    const first = segments[0];
    const last = segments[segments.length - 1];
    const end = last && (last.type === "cubic" ? last.p3 : last.p1);
    const start = first && first.p0;
    if (pointOf(start) && pointOf(end)) return { start: pointOf(start), end: pointOf(end) };
  }
  const variable = route && route.variable;
  const port = route && route.port;
  const variablePoint = variable && finite(variable.x) && finite(variable.y)
    ? { x: variable.x + (finite(variable.w) ? variable.w / 2 : 0), y: variable.y + (finite(variable.h) ? variable.h / 2 : 0) }
    : null;
  return { start: variablePoint, end: pointOf(port) };
}

/** 未布通状态文案：区分固定路径冲突与本轮未找到通路。 */
function netIssueText(issue) {
  if (!issue) return "待布线";
  if (issue.kind === "fixed") {
    return issue.other ? "固定路径与变量「" + issue.other + "」冲突" : "固定路径冲突";
  }
  if (issue.kind === "blocked") return "路径被阻塞，未布通";
  return "本轮未找到通路";
}

/**
 * 给每条路由套用当前手动样式；存在手动样式时把非 auto 路线标 fixed、清掉旧
 * netIssue，并对全体调用 settleNetRoutes（精算优先占道）。没有手动样式时保持
 * 调用方传入的结果不变（规划器已经精算过）。返回值按输入顺序对齐，非法项为 null。
 */
export function resolveNetRoutes(routes, options = {}) {
  const styles = options.styles;
  const path = Array.isArray(options.path) ? options.path : [];
  const quick = options.quick === true;
  // 缺省不要传 []：settleNetRoutes 用 route.obstacles.texts 兜底，传空数组会屏蔽它。
  const textBoxes = Array.isArray(options.textBoxes) ? options.textBoxes : undefined;
  const list = [];
  const valid = [];
  for (const route of Array.isArray(routes) ? routes : []) {
    if (!route || !route.module || !route.variable || !Array.isArray(route.segments)) {
      list.push(null);
      continue;
    }
    const edge = { module: route.module.name, kind: route.side, index: route.index, variable: route.variable.name };
    const key = edgeKey(path, edge);
    const style = styles && typeof styles.get === "function" ? styles.get(key) : undefined;
    const manual = Boolean(style && style.mode && style.mode !== "auto");
    let styled = route;
    if (style) {
      try {
        const candidate = styledRoute(route, style);
        if (candidate && Array.isArray(candidate.segments)) styled = candidate;
      } catch {
        styled = route;
      }
    }
    if (manual) {
      // 手动样式已计算：复制一份标 fixed 优先占道，旧提示一律清掉后重算；输入 route 不动。
      styled = { ...styled, fixed: true };
      delete styled.netIssue;
    }
    const record = { route, edge, key, style, manual, styled };
    list.push(record);
    valid.push(record);
  }
  if (valid.length === 0) return { list, settled: false };
  if (!valid.some((record) => record.manual)) {
    return { list, settled: false };
  }
  let output = null;
  try {
    output = settleNetRoutes(valid.map((record) => record.styled), { quick, textBoxes });
  } catch {
    output = null;
  }
  if (!Array.isArray(output) || output.length !== valid.length) {
    // 精算失败绝不把未验证的手动几何当成已连接：保留 segments 作为编辑锚点并标待布线。
    for (const record of valid) {
      if (!record.manual) continue;
      record.styled = { ...record.styled, netIssue: { kind: "pending", other: "", x: null, y: null } };
    }
    return { list, settled: false };
  }
  valid.forEach((record, index) => {
    const next = output[index];
    if (next && Array.isArray(next.segments)) record.styled = next;
  });
  return { list, settled: true };
}

/** Inspect migrated styles on the proposed layout, before the optimistic write.
 * A port swap/append can migrate more than one key. Ignore conflicts between
 * unrelated, unchanged styles in an already conflicting saved layout. */
export function reconnectConflict(routes, path, before, after) {
  const occupied = [];
  for (const route of routes) {
    const variable = route.variable.name;
    const key = edgeKey(path, { module: route.module.name, kind: route.side, index: route.index, variable });
    const style = after.get(key);
    if (!style?.mode || style.mode === "auto") continue;
    const moved = before.get(key) !== style;
    const profile = netProfile(styledRoute(route, style).segments);
    for (const other of occupied) {
      if (variable === other.variable || (!moved && !other.moved)) continue;
      const hit = netConflict(profile, other.profile);
      if (hit) return { ...hit, variable, other: other.variable };
    }
    occupied.push({ variable, moved, profile });
  }
  return null;
}

// ---- 小工具 ---------------------------------------------------------------

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (value === null || value === undefined) continue;
      node.setAttribute(name, String(value));
    }
  }
  return node;
}

function htmlEl(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (value === null || value === undefined) continue;
      if (name === "text") node.textContent = value;
      else node.setAttribute(name, String(value));
    }
  }
  if (children) for (const child of [].concat(children)) if (child) node.appendChild(child);
  return node;
}

function viewportSize() {
  if (typeof window !== "undefined" && finite(window.innerWidth) && finite(window.innerHeight)) {
    return { width: window.innerWidth, height: window.innerHeight };
  }
  return { width: 800, height: 600 };
}

function branchLabel(route) {
  if (!route) return "连接";
  const variable = route.variable && route.variable.name ? route.variable.name : "?";
  const module = route.module && route.module.name ? route.module.name : "?";
  const side = route.side === "outputs" ? "输出" : "输入";
  const total = finite(route.total) && route.total > 0 ? " · 端口 " + (route.index + 1) + "/" + route.total : "";
  return variable + " ｜ " + module + " · " + side + total;
}

function crossPath(x, y, size) {
  return "M " + round(x - size) + " " + round(y - size) + " L " + round(x + size) + " " + round(y + size)
    + " M " + round(x + size) + " " + round(y - size) + " L " + round(x - size) + " " + round(y + size);
}

function pointOnRun(run, point) {
  const a = pointOf(run && run.a);
  const b = pointOf(run && run.b);
  if (!a || !b) return false;
  const tol = 0.2;
  const minX = Math.min(a.x, b.x) - tol;
  const maxX = Math.max(a.x, b.x) + tol;
  const minY = Math.min(a.y, b.y) - tol;
  const maxY = Math.max(a.y, b.y) + tol;
  return point.x >= minX && point.x <= maxX && point.y >= minY && point.y <= maxY;
}

// ---- 画布网络层 -----------------------------------------------------------

// Only the first branch paints each shared interval. Keep d and the hit path
// intact for handles, editing and flow tracing. SVG gaps are distances along
// the rounded path, including preceding curved pieces.
function maskSharedRuns(runs, entries) {
  const byBranch = new Map();
  for (const { a, b, indices } of runs) {
    const axis = a.y === b.y ? "x" : "y";
    const fixed = axis === "x" ? "y" : "x";
    for (const index of indices.slice(1)) {
      if (!byBranch.has(index)) byBranch.set(index, []);
      byBranch.get(index).push({ axis, fixed, a, b });
    }
  }
  for (const [index, skipped] of byBranch) {
    const { pathEl, styled } = entries[index];
    if (!pathEl) continue;
    const { pieces, length } = netProfile(styled.segments);
    const gaps = [];
    for (const piece of pieces) {
      if (styled.segments[piece.seg].type !== "line") continue;
      const start = { x: piece.ax, y: piece.ay };
      const end = { x: piece.bx, y: piece.by };
      for (const { axis, fixed, a, b } of skipped) {
        if (start[fixed] !== a[fixed] || end[fixed] !== a[fixed]) continue;
        const lo = Math.max(a[axis], Math.min(start[axis], end[axis]));
        const hi = Math.min(b[axis], Math.max(start[axis], end[axis]));
        if (hi <= lo) continue;
        const from = piece.s0 + Math.min(Math.abs(lo - start[axis]), Math.abs(hi - start[axis]));
        gaps.push([from, from + (hi - lo)]);
      }
    }
    if (!gaps.length) continue;
    const pattern = [];
    let cursor = 0;
    for (const [from, to] of gaps.sort((a, b) => a[0] - b[0])) {
      pattern.push(round(Math.max(0, from - cursor)), round(to - from));
      cursor = to;
    }
    pattern.push(round(Math.max(0, length - cursor)), 0);
    pathEl.setAttribute("stroke-dasharray", pattern.join(" "));
  }
}

export function createNetUi(options = {}) {
  const { svg, canvas } = options;
  const notify = typeof options.notify === "function" ? options.notify : () => {};
  const selectRoute = typeof options.selectRoute === "function" ? options.selectRoute : () => false;
  const resetRoute = typeof options.resetRoute === "function" ? options.resetRoute : () => false;
  const deselect = typeof options.deselect === "function" ? options.deselect : () => {};
  const isReadOnly = typeof options.isReadOnly === "function" ? options.isReadOnly : () => false;
  let routes = [];
  let entries = [];
  let entryProfiles = null; // 惰性几何缓存：拖动预览/冲突预检每次重绘只建一次
  let trunkModel = { runs: [], dots: [] };
  let highlight = null; // { indices:Set<number> }
  let branchMenu = null;
  let conflictPanel = null;
  let badge = null;
  let pendingRows = [];

  // 插在节点层之下：主干热区和警示端点都不能压过节点/端口自身的命中；拖柄另行置顶。
  function insertGroup(group, anchor) {
    if (!svg) return;
    try { svg.insertBefore(group, anchor || svg.firstChild); } catch { try { svg.appendChild(group); } catch { /* noop */ } }
  }

  function removeSvgGroup(selector) {
    if (!svg || typeof svg.querySelector !== "function") return;
    const node = svg.querySelector(selector);
    if (node && node.parentNode) node.remove();
  }

  function clearGroups() {
    removeSvgGroup(".edge-net-trunks");
    removeSvgGroup(".edge-net-issues");
  }

  // ---- 共享主干：不额外叠线（同网重合本就同色，叠线会遮盖桥）；只做命中与真实分叉点 ----
  function renderTrunks(anchor, renderOptions) {
    trunkModel = { runs: [], dots: [] };
    if (!renderOptions || renderOptions.quick === true) return;
    if (routes.length < 2) return;
    let model = null;
    try { model = sharedTrunks(routes); } catch { model = null; }
    if (!model) return;
    trunkModel = {
      runs: Array.isArray(model.runs) ? model.runs : [],
      dots: Array.isArray(model.dots) ? model.dots : [],
    };
    if (trunkModel.runs.length === 0 && trunkModel.dots.length === 0) return;
    maskSharedRuns(trunkModel.runs, entries);
    const group = svgEl("g", { class: "edge-net-trunks" });
    group.style.pointerEvents = "none";
    trunkModel.runs.forEach((run, index) => {
      const a = pointOf(run && run.a);
      const b = pointOf(run && run.b);
      if (!a || !b) return;
      if (Math.abs(a.x - b.x) < 0.05 && Math.abs(a.y - b.y) < 0.05) return;
      const d = "M " + round(a.x) + " " + round(a.y) + " L " + round(b.x) + " " + round(b.y);
      const hit = svgEl("path", { class: "edge-net-trunk-hit", d, fill: "none", "data-net-run": String(index) });
      hit.style.pointerEvents = "stroke";
      group.appendChild(hit);
    });
    trunkModel.dots.forEach((dot, index) => {
      const point = pointOf(dot);
      if (!point || !Array.isArray(dot.indices) || dot.indices.length === 0) return;
      const visible = svgEl("circle", { class: "edge-net-trunk-dot", cx: round(point.x), cy: round(point.y), r: 2.4 });
      visible.style.pointerEvents = "none";
      group.appendChild(visible);
      const hit = svgEl("circle", { class: "edge-net-dot-hit", cx: round(point.x), cy: round(point.y), r: DOT_HIT_R, "data-net-dot": String(index) });
      hit.style.pointerEvents = "all";
      group.appendChild(hit);
    });
    insertGroup(group, anchor);
  }

  // ---- 未布通提示：两端警示环 + 冲突点叉号；不画线、不生成普通命中 -------
  function renderIssues(anchor) {
    if (pendingRows.length === 0) return;
    const group = svgEl("g", { class: "edge-net-issues" });
    group.style.pointerEvents = "none";
    for (const row of pendingRows) {
      const route = row.route;
      const ends = routeEndpoints(route);
      const text = netIssueText(row.issue);
      for (const endpoint of [ends.start, ends.end]) {
        if (!endpoint) continue;
        const ring = svgEl("circle", { class: "edge-net-issue-ring", cx: round(endpoint.x), cy: round(endpoint.y), r: 6.5, fill: "none" });
        ring.style.pointerEvents = "none";
        group.appendChild(ring);
        const hit = svgEl("circle", { class: "edge-net-issue-hit", cx: round(endpoint.x), cy: round(endpoint.y), r: ISSUE_HIT_R, "data-net-issue": String(row.index) });
        hit.style.pointerEvents = "all";
        hit.appendChild(svgEl("title", {})).textContent = text;
        group.appendChild(hit);
      }
      if (finite(row.issue.x) && finite(row.issue.y)) {
        const mark = svgEl("path", { class: "edge-net-issue-mark", d: crossPath(row.issue.x, row.issue.y, 4), fill: "none" });
        mark.style.pointerEvents = "none";
        group.appendChild(mark);
      }
    }
    insertGroup(group, anchor);
  }

  // ---- 共享主干 / 分叉点：临时高亮 + 分支列表 ---------------------------
  function clearHighlight() {
    if (svg && typeof svg.querySelectorAll === "function") {
      svg.querySelectorAll(".is-net-highlight").forEach((node) => node.classList.remove("is-net-highlight"));
    }
    const group = svg && svg.querySelector ? svg.querySelector(".edge-net-trunks") : null;
    if (group && group.classList) group.classList.remove("is-active");
    highlight = null;
  }

  function highlightNet(indices) {
    clearHighlight();
    const seed = (Array.isArray(indices) ? indices : []).filter((index) => Number.isInteger(index) && index >= 0 && index < routes.length);
    if (seed.length === 0) return;
    const first = routes[seed[0]];
    const net = first && first.variable ? first.variable.name : undefined;
    const marked = new Set();
    for (let index = 0; index < routes.length; index += 1) {
      const route = routes[index];
      const entry = entries[index];
      if (!entry || !entry.pathEl) continue;
      if (net !== undefined && (!route || !route.variable || route.variable.name !== net)) continue;
      entry.pathEl.classList.add("is-net-highlight");
      marked.add(index);
    }
    highlight = marked.size > 0 ? { indices: marked } : null;
    const group = svg && svg.querySelector ? svg.querySelector(".edge-net-trunks") : null;
    if (group && group.classList) group.classList.add("is-active");
  }

  function closeBranchMenu() {
    if (branchMenu && branchMenu.parentNode) branchMenu.remove();
    branchMenu = null;
  }

  function branchIndicesForDot(dot) {
    const set = new Set();
    for (const index of Array.isArray(dot.indices) ? dot.indices : []) {
      if (Number.isInteger(index) && index >= 0 && index < routes.length) set.add(index);
    }
    const point = pointOf(dot);
    if (!point) return set;
    const net = routes[[...set][0]] && routes[[...set][0]].variable ? routes[[...set][0]].variable.name : undefined;
    for (const run of trunkModel.runs) {
      if (!run || !Array.isArray(run.indices)) continue;
      const route = routes[run.indices[0]];
      if (net !== undefined && route && route.variable && route.variable.name !== net) continue;
      if (!pointOnRun(run, point)) continue;
      for (const index of run.indices) {
        if (Number.isInteger(index) && index >= 0 && index < routes.length) set.add(index);
      }
    }
    return set;
  }

  function openBranches(indices, clientX, clientY) {
    const ordered = [...indices].sort((a, b) => a - b);
    if (ordered.length === 0) return false;
    deselect();
    highlightNet(ordered);
    closeBranchMenu();
    const menu = htmlEl("div", { class: "edge-net-branches", role: "menu", "aria-label": "共享主干分支" });
    for (const index of ordered) {
      const item = htmlEl("button", { type: "button", role: "menuitem", class: "edge-net-branch-item", "data-net-branch": String(index) });
      item.textContent = branchLabel(routes[index]);
      menu.appendChild(item);
    }
    menu.addEventListener("pointerdown", (event) => event.stopPropagation());
    menu.addEventListener("click", (event) => onBranchClick(event));
    if (canvas) canvas.appendChild(menu);
    branchMenu = menu;
    const view = viewportSize();
    const width = menu.offsetWidth || 220;
    const height = menu.offsetHeight || (ordered.length * 30 + 12);
    const x = finite(clientX) ? clientX : view.width / 2;
    const y = finite(clientY) ? clientY : view.height / 2;
    menu.style.left = Math.max(8, Math.min(x, view.width - width - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(y, view.height - height - 8)) + "px";
    return true;
  }

  function onBranchClick(event) {
    const target = event.target && event.target.closest ? event.target : null;
    const item = target ? target.closest("[data-net-branch]") : null;
    if (!item) return;
    event.preventDefault();
    event.stopPropagation();
    const index = Number(item.dataset.netBranch);
    closeBranchMenu();
    clearHighlight();
    selectRoute(index, event.clientX, event.clientY);
  }

  // ---- 未布通连接列表：定位与重置折点 -----------------------------------
  function closeConflicts() {
    if (conflictPanel && conflictPanel.parentNode) {
      conflictPanel.classList.remove("is-open");
      conflictPanel.setAttribute("aria-hidden", "true");
    }
  }

  function rebuildConflicts() {
    if (!conflictPanel) return;
    for (const child of [...conflictPanel.children]) child.remove();
    const title = htmlEl("div", { class: "edge-net-conflict-title", text: "待布线连接（" + pendingRows.length + "）" });
    conflictPanel.appendChild(title);
    const readOnly = Boolean(isReadOnly());
    for (const row of pendingRows) {
      const entry = entries[row.index];
      const manual = Boolean(entry && entry.style && entry.style.mode && entry.style.mode !== "auto");
      const item = htmlEl("div", { class: "edge-net-conflict-row" });
      const label = htmlEl("span", { class: "edge-net-conflict-label", text: branchLabel(row.route) });
      const detail = htmlEl("span", { class: "edge-net-conflict-detail", text: netIssueText(row.issue) });
      const actions = htmlEl("span", { class: "edge-net-conflict-actions" });
      const locate = htmlEl("button", { type: "button", class: "edge-net-btn", "data-net-locate": String(row.index), text: "定位" });
      actions.appendChild(locate);
      if (manual) {
        const reset = htmlEl("button", { type: "button", class: "edge-net-btn", "data-net-reset": String(row.index), text: "重置折点" });
        if (readOnly) reset.disabled = true;
        actions.appendChild(reset);
      }
      item.appendChild(label);
      item.appendChild(detail);
      item.appendChild(actions);
      conflictPanel.appendChild(item);
    }
  }

  function openConflicts() {
    if (pendingRows.length === 0) return;
    if (!conflictPanel) {
      conflictPanel = htmlEl("div", { class: "edge-net-conflicts", role: "dialog", "aria-label": "待布线连接" });
      conflictPanel.addEventListener("pointerdown", (event) => event.stopPropagation());
      conflictPanel.addEventListener("click", (event) => onConflictClick(event));
      if (canvas) canvas.appendChild(conflictPanel);
    }
    rebuildConflicts();
    conflictPanel.classList.add("is-open");
    conflictPanel.setAttribute("aria-hidden", "false");
  }

  function toggleConflicts() {
    if (conflictPanel && conflictPanel.classList.contains("is-open")) closeConflicts();
    else openConflicts();
  }

  function onConflictClick(event) {
    const target = event.target && event.target.closest ? event.target : null;
    if (!target) return;
    const locate = target.closest("[data-net-locate]");
    if (locate) {
      event.preventDefault();
      event.stopPropagation();
      closeConflicts();
      selectRoute(Number(locate.dataset.netLocate));
      return;
    }
    const reset = target.closest("[data-net-reset]");
    if (reset) {
      event.preventDefault();
      event.stopPropagation();
      if (isReadOnly()) { notify("当前作用域只读，不能重置折点"); return; }
      closeConflicts();
      resetRoute(Number(reset.dataset.netReset));
    }
  }

  function updateBadge() {
    if (pendingRows.length === 0) {
      closeConflicts();
      if (badge && badge.parentNode) badge.remove();
      badge = null;
      return;
    }
    if (!badge) {
      badge = htmlEl("button", { type: "button", class: "edge-net-badge", "aria-label": "待布线连接列表" });
      badge.addEventListener("pointerdown", (event) => event.stopPropagation());
      badge.addEventListener("click", (event) => { event.stopPropagation(); toggleConflicts(); });
      if (canvas) canvas.appendChild(badge);
    }
    badge.textContent = pendingRows.length + " 条待布线";
  }

  // ---- 绘制入口 ---------------------------------------------------------
  function render(nextRoutes, nextEntries, anchor, renderOptions) {
    routes = Array.isArray(nextRoutes) ? nextRoutes : [];
    entries = Array.isArray(nextEntries) ? nextEntries : [];
    entryProfiles = null;
    pendingRows = [];
    routes.forEach((route, index) => {
      if (route && route.netIssue) pendingRows.push({ index, route, issue: route.netIssue });
    });
    clearHighlight();
    closeBranchMenu();
    if (!svg) return;
    clearGroups();
    renderTrunks(anchor, renderOptions || {});
    renderIssues(anchor);
    updateBadge();
  }

  function dismiss() {
    let changed = false;
    if (branchMenu) { closeBranchMenu(); changed = true; }
    if (conflictPanel && conflictPanel.classList.contains("is-open")) { closeConflicts(); changed = true; }
    if (highlight) { clearHighlight(); changed = true; }
    return changed;
  }

  /** draw 开头先清掉上一轮的网络层，避免本轮回填/提前返回留下悬空图层。 */
  function clearLayers() {
    clearHighlight();
    closeBranchMenu();
    closeConflicts();
    clearGroups();
    if (badge && badge.parentNode) badge.remove();
    badge = null;
    pendingRows = [];
  }

  // ---- 交互：由 edge-ui 在 svg pointerdown / keydown 里转交 --------------
  function openTrunk(index, clientX, clientY) {
    const run = trunkModel.runs[index];
    if (!run || !Array.isArray(run.indices) || run.indices.length === 0) return false;
    return openBranches(run.indices, clientX, clientY);
  }

  function openDot(index, clientX, clientY) {
    const dot = trunkModel.dots[index];
    if (!dot) return false;
    const indices = branchIndicesForDot(dot);
    return openBranches(indices, clientX, clientY);
  }

  function pointerDown(event) {
    if (!event || event.defaultPrevented) return false;
    const target = event.target && event.target.closest ? event.target : null;
    if (!target) return false;
    const trunkHit = target.closest(".edge-net-trunk-hit");
    if (trunkHit) {
      event.preventDefault();
      event.stopPropagation();
      return openTrunk(Number(trunkHit.dataset && trunkHit.dataset.netRun), event.clientX, event.clientY);
    }
    const dotHit = target.closest(".edge-net-dot-hit");
    if (dotHit) {
      event.preventDefault();
      event.stopPropagation();
      return openDot(Number(dotHit.dataset && dotHit.dataset.netDot), event.clientX, event.clientY);
    }
    const issueHit = target.closest(".edge-net-issue-hit");
    if (issueHit) {
      event.preventDefault();
      event.stopPropagation();
      const index = Number(issueHit.dataset && issueHit.dataset.netIssue);
      const row = pendingRows.find((item) => item.index === index);
      if (row) notify(netIssueText(row.issue) + "：" + branchLabel(row.route));
      selectRoute(index);
      return true;
    }
    return false;
  }

  function keydown(event) {
    if (!event) return false;
    const key = event.key;
    if (key === "Escape" || key === "Esc") {
      if (branchMenu) { closeBranchMenu(); clearHighlight(); return true; }
      if (conflictPanel && conflictPanel.classList.contains("is-open")) { closeConflicts(); return true; }
      if (highlight) { clearHighlight(); return true; }
      return false;
    }
    // 主干高亮不是可删除的选择：Delete/Backspace 一律安全吞掉，绝不批删。
    if ((key === "Delete" || key === "Backspace") && highlight) return true;
    return false;
  }

  // ---- 与当前已画出的异网线路比对：只共享已绘几何，不修改任何 route ----
  function ensureProfiles() {
    if (entryProfiles) return entryProfiles;
    entryProfiles = entries.map((entry) => {
      const segments = entry && entry.styled ? entry.styled.segments : null;
      if (!Array.isArray(segments) || segments.length === 0) return null;
      try { return netProfile(segments); } catch { return null; }
    });
    return entryProfiles;
  }

  function conflictAgainst(key, segments, variableName, drawableOnly) {
    let profile = null;
    try { profile = netProfile(segments); } catch { return null; }
    if (!profile) return null;
    const profiles = ensureProfiles();
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (!entry || entry.key === key) continue;
      // 旧的不可绘制手动线（netIssue）仍然占着编辑锚点，同样要参与新增冲突判定。
      if (drawableOnly ? !entry.drawable : !entry.styled?.fixed) continue;
      const edge = entry.edge;
      if (!edge || edge.variable === variableName) continue;
      const otherProfile = profiles[index];
      if (!otherProfile) continue;
      let conflict = null;
      try { conflict = netConflict(profile, otherProfile); } catch { conflict = null; }
      if (!conflict) continue;
      return {
        kind: conflict.kind || "overlap",
        x: finite(conflict.x) ? conflict.x : null,
        y: finite(conflict.y) ? conflict.y : null,
        other: edge.variable,
      };
    }
    return null;
  }

  // 新增固定样式提交前的预检：与其它手动固定线（含未布通锚点）冲突就拒绝。
  function manualConflict(key, segments, variableName) {
    return conflictAgainst(key, segments, variableName, false);
  }

  // 拖动瞬时预览：与任何已画出的异网线路（手动或自动）共线/过近时先不画。
  function previewConflict(key, segments, variableName) {
    return conflictAgainst(key, segments, variableName, true);
  }

  return { render, clearLayers, keydown, pointerDown, dismiss, manualConflict, previewConflict };
}
