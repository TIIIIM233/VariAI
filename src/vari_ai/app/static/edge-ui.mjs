// edge-ui.mjs — PPT-like edge selection, drag handles, floating toolbar and context menu.
//
// 独立交互层：只负责连线的选中、拖柄、菜单与实时预览；不写业务、不发 PUT、不反向引用 app。
// 业务与历史通过注入的回调完成：paint / changeStyle / reconnect / remove / notify 等。
// 冻结接口：edgeKey 来自 edge-edit；styledRoute / edgeAnchors / insertWaypoint 来自 edge-path；
// edgePathData 来自既有 routing。样式 Map 为 state.edgeStyles，无条目即自动，恢复自动删除键。

import { styledRoute, edgeAnchors, insertWaypoint } from './edge-path.mjs';
import { edgeKey } from './edge-edit.mjs';
import { edgePathData } from './routing.mjs';
import { planBridges } from './edge-bridges.mjs';
import { createNetUi, resolveNetRoutes } from './net-ui.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const HANDLE_INSET = 15; // 端点拖柄沿路径内缩，避开 r=10 的端口命中圆与变量手柄
const HANDLE_R = 5.5;
const DRAG_THRESHOLD = 4; // 像素，超过才算真拖
const MID_OVERLAP = 10; // 中点与已有折点重合距离（世界坐标）

export function createEdgeEditor(deps, hintsArg) {
  const { svg, canvas, point, context, clearItems, paint, changeStyle, reconnect, remove, notify, hints: hintsDeps } = deps || {};
  // 可选连线提示实例：第二参数或 deps.hints 传入同一 createWireHints 实例；缺省时控件独立工作。
  const hints = hintsArg || hintsDeps || null;
  // 网络层：共享主干、未布通提示与手动样式冲突预检；只呈现与临时交互，不写模型。
  const netUi = createNetUi({
    svg,
    canvas,
    notify,
    deselect: () => {
      clearSelectionAfterCommit();
      if (typeof clearItems === 'function') clearItems();
    },
    isReadOnly: () => { const c = safeContext(); return Boolean(c.locked || c.busy); },
    selectRoute: (index, clientX, clientY) => selectRouteIndex(index, clientX, clientY),
    resetRoute: (index) => resetRouteIndex(index),
  });

  // --- 跨重绘保留的选择状态（selectedKey 是 edgeKey 字符串）---
  let registry = new Map(); // key -> { edge, key, baseRoute, styled, style, pathEl, hitEl, handlesGroup }
  let routeRecords = []; // 与当前绘制的有效路由同序，供网络层分支列表回选
  let selectedKey = null;
  let selectedEdge = null;
  let activePointIndex = null;
  let selectClient = null;
  let menuWorldPoint = null;
  let lastAnchor = null;

  // --- 正在进行的拖动手势；active() 只在真拖（过阈值）时为 true ---
  let gesture = null;
  let isDragging = false;

  let toolbarEl = null;
  let menuEl = null;
  let toolbarHiddenForMenu = false;
  let menuAnchor = null;

  // ============ 小工具 ============
  const round = (v) => Math.round(v * 10) / 10;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const dist = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);

  function norm(dx, dy) {
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) return { x: 1, y: 0 };
    return { x: dx / len, y: dy / len };
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [name, value] of Object.entries(attrs)) {
        if (value !== null && value !== undefined) node.setAttribute(name, String(value));
      }
    }
    return node;
  }

  function htmlEl(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [name, value] of Object.entries(attrs)) {
        if (value === null || value === undefined) continue;
        if (name === 'text') node.textContent = value;
        else node.setAttribute(name, String(value));
      }
    }
    if (children) for (const child of [].concat(children)) if (child) node.appendChild(child);
    return node;
  }

  // 工具条/菜单是画布内的 HTML 浮层：自身截住 pointerdown/click 的冒泡，避免触发画布框选、平移或普通取消。
  function stopCanvasBubble(el) {
    if (!el) return;
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => { e.stopPropagation(); onUIClick(e); });
  }

  function safeContext() {
    try { return (typeof context === 'function' && context()) || {}; } catch { return {}; }
  }
  const styleMap = () => { const c = safeContext(); return c && (c.edgeStyles || c.styles); };
  const pathArr = () => { const c = safeContext(); return Array.isArray(c.path) ? c.path : []; };
  const makeKey = (edge) => edgeKey(pathArr(), edge);

  // 锁定或子图边界连线为只读：点击/右击只提示，不给编辑柄或可用菜单。
  function readOnlyReason(entry) {
    const c = safeContext();
    if (c.locked) return '当前作用域已锁定，不能编辑连线';
    const kind = entry && entry.baseRoute && entry.baseRoute.module && entry.baseRoute.module.kind;
    if (kind === 'subgraph') return '子图边界的连线为只读，请进入子图内部编辑';
    return null;
  }

  function edgeFromRoute(route) {
    return { module: route.module.name, kind: route.side, index: route.index, variable: route.variable.name };
  }

  // 注意：DOM 上 data-edge-port 存的是变量名（与 edgeEl 一致），E.variable 从它还原。
  function edgeFromDataset(ds) {
    return { module: ds.edgeModule, kind: ds.edgeKind, index: Number(ds.edgeIndex), variable: ds.edgePort };
  }

  function cloneStyle(style) {
    if (!style) return null;
    return { mode: style.mode, points: Array.isArray(style.points) ? style.points.map((p) => ({ x: p.x, y: p.y })) : [] };
  }

  // edgeAnchors 的防御性回退：正常由 edge-path 提供 start/end/middle。
  function getAnchors(styled) {
    try {
      const a = edgeAnchors(styled);
      if (a && a.start && a.end && a.middle) return a;
    } catch { /* edge-path 未就绪时走回退 */ }
    const segs = (styled && styled.segments) || [];
    const first = segs[0];
    const last = segs[segs.length - 1];
    const start = first ? first.p0 : { x: 0, y: 0 };
    const endPt = last ? (last.type === 'cubic' ? last.p3 : last.p1) : start;
    return { start: { x: start.x, y: start.y }, end: { x: endPt.x, y: endPt.y }, middle: { x: (start.x + endPt.x) / 2, y: (start.y + endPt.y) / 2 } };
  }

  // 端点沿首/末段切线内缩，避开原端口圆点；返回 variable/module/middle 三个世界坐标。
  function endpointPositions(styled, anchors) {
    const segs = (styled && styled.segments) || [];
    const first = segs[0];
    const last = segs[segs.length - 1];
    const start = (anchors && anchors.start) || (first ? first.p0 : { x: 0, y: 0 });
    const endPt = (anchors && anchors.end) || (last ? (last.type === 'cubic' ? last.p3 : last.p1) : start);
    const middle = (anchors && anchors.middle) || { x: (start.x + endPt.x) / 2, y: (start.y + endPt.y) / 2 };

    let t0 = { x: 1, y: 0 };
    if (first && first.p1) t0 = norm(first.p1.x - start.x, first.p1.y - start.y);
    let t1 = { x: -1, y: 0 };
    if (last) {
      const from = last.type === 'cubic' ? last.p2 : last.p0;
      const ep = last.type === 'cubic' ? last.p3 : last.p1;
      if (from && ep) t1 = norm(from.x - ep.x, from.y - ep.y); // 从末端指向路径内部
    }
    const startIn = { x: start.x + t0.x * HANDLE_INSET, y: start.y + t0.y * HANDLE_INSET };
    const endIn = { x: endPt.x + t1.x * HANDLE_INSET, y: endPt.y + t1.y * HANDLE_INSET };

    if (styled && styled.fromVariable === false) {
      // 输出边：模块 -> 变量，start 是模块端，end 是变量端。
      return { module: startIn, variable: endIn, middle };
    }
    // 输入边（变量 -> 模块）：start 是变量端，end 是模块端。
    return { variable: startIn, module: endIn, middle };
  }

  function buildHit(route, edge, d) {
    const hit = svgEl('path', { class: 'edge-hit', d: d || edgePathData(route.segments), fill: 'none' });
    hit.setAttribute('data-edge-module', edge.module);
    hit.setAttribute('data-edge-kind', edge.kind);
    hit.setAttribute('data-edge-index', String(edge.index));
    hit.setAttribute('data-edge-port', edge.variable);
    hit.setAttribute('data-edge-from', route.fromVariable ? 'variable' : 'module');
    return hit;
  }

  // insertWaypoint 把点投影到原路径并按顺序插入；中点拖动时先在原中点插入，再把新点移到鼠标。
  function findInsertedIndex(newPoints, oldPoints, atPoint) {
    if (!Array.isArray(newPoints)) return 0;
    let best = 0;
    let bestD = Infinity;
    newPoints.forEach((p, i) => {
      const d = dist(p.x, p.y, atPoint.x, atPoint.y);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  // ============ 浮动工具条与右键菜单 ============
  function ensureToolbar() {
    if (toolbarEl) return toolbarEl;
    const bar = htmlEl('div', { class: 'edge-toolbar', role: 'toolbar', 'aria-label': '连线编辑' });
    const defs = [
      ['auto', '自动', '恢复自动走线（清除自定义折点）'],
      ['straight', '直线', '改为直线'],
      ['elbow', '折线', '改为折线'],
      ['curve', '曲线', '改为平滑曲线'],
      ['add-point', '加折点', '在中点添加折点'],
      ['remove-point', '删折点', '删除当前选中的折点'],
      ['delete', '删除', '删除这条连接（Delete）'],
    ];
    for (const [action, label, title] of defs) {
      const b = htmlEl('button', { type: 'button', class: 'edge-btn' + (action === 'delete' ? ' edge-danger' : ''), 'data-edge-action': action, title: title, 'aria-label': title, text: label });
      bar.appendChild(b);
    }
    stopCanvasBubble(bar);
    if (canvas) canvas.appendChild(bar);
    toolbarEl = bar;
    return bar;
  }

  function ensureMenu() {
    if (menuEl) return menuEl;
    const menu = htmlEl('div', { class: 'edge-menu', role: 'menu', 'aria-label': '连线操作' });
    const mk = (action, label, extraClass) => {
      const b = htmlEl('button', { type: 'button', role: 'menuitem', class: 'edge-menu-item' + (extraClass ? ' ' + extraClass : ''), 'data-edge-action': action, text: label });
      menu.appendChild(b);
      return b;
    };
    mk('remove-point', '删除折点');
    const sepPoint = htmlEl('div', { class: 'edge-menu-sep' }); menu.appendChild(sepPoint);
    mk('auto', '自动走线');
    mk('straight', '直线');
    mk('elbow', '折线');
    mk('curve', '曲线');
    const sep2 = htmlEl('div', { class: 'edge-menu-sep' }); menu.appendChild(sep2);
    mk('add-point', '添加折点');
    mk('delete', '删除连接', 'edge-danger');
    stopCanvasBubble(menu);
    if (canvas) canvas.appendChild(menu);
    menuEl = menu;
    return menu;
  }

  function updateActionState(entry) {
    const style = entry && entry.style;
    const mode = (style && style.mode) || 'auto';
    const pointCount = style && Array.isArray(style.points) ? style.points.length : 0;
    if (toolbarEl) {
      toolbarEl.querySelectorAll('[data-edge-action]').forEach((b) => {
        const a = b.dataset.edgeAction;
        b.classList.toggle('is-active', a === mode);
        if (a === 'remove-point') b.disabled = pointCount === 0;
      });
    }
    if (menuEl) {
      const removeBtn = menuEl.querySelector('[data-edge-action=remove-point]');
      const isPoint = menuEl._pointIndex != null;
      if (removeBtn) {
        removeBtn.disabled = pointCount === 0;
        removeBtn.textContent = isPoint ? '删除此折点' : '删除折点';
        if (isPoint) removeBtn.setAttribute('data-point-index', String(menuEl._pointIndex));
        else removeBtn.removeAttribute('data-point-index');
      }
      menuEl.querySelectorAll('[data-edge-action=auto],[data-edge-action=straight],[data-edge-action=elbow],[data-edge-action=curve]').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.edgeAction === mode);
      });
    }
  }

  function positionToolbar() {
    if (!toolbarEl || !toolbarEl.classList.contains('is-visible')) return;
    const vw = window.innerWidth, vh = window.innerHeight, M = 8, GAP = 10;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, found = false;
    svg.querySelectorAll('.edge-handle').forEach((hd) => {
      const rr = hd.getBoundingClientRect();
      if (!rr || (!rr.width && !rr.height)) return;
      found = true;
      if (rr.left < minX) minX = rr.left;
      if (rr.top < minY) minY = rr.top;
      if (rr.right > maxX) maxX = rr.right;
      if (rr.bottom > maxY) maxY = rr.bottom;
    });
    let cx;
    if (found) {
      cx = (minX + maxX) / 2;
    } else if (selectClient) {
      cx = selectClient.x; minY = maxY = selectClient.y;
    } else {
      const b = canvas ? canvas.getBoundingClientRect() : { left: 0, top: 0, width: vw, height: vh };
      cx = b.left + b.width / 2; minY = maxY = b.top + 60;
    }
    toolbarEl.style.visibility = 'hidden';
    toolbarEl.style.maxWidth = (vw - 2 * M) + 'px';
    const h = toolbarEl.offsetHeight || 40;
    const w = toolbarEl.offsetWidth || 240;
    const left = clamp(cx, M + w / 2, vw - M - w / 2);
    const above = minY - h - GAP;
    const below = maxY + GAP;
    let top;
    if (above >= M) top = above;                  // 首选：全部手柄上方
    else if (below + h <= vh - M) top = below;   // 否则：全部手柄下方
    else {                                       // 极端：选空间较大一侧并夹进 viewport
      const freeAbove = minY, freeBelow = vh - maxY;
      top = freeAbove >= freeBelow ? clamp(above, M, vh - M - h) : clamp(below, M, vh - M - h);
    }
    top = clamp(top, M, Math.max(M, vh - M - h));
    toolbarEl.style.left = left + 'px';
    toolbarEl.style.top = top + 'px';
    toolbarEl.style.transform = 'translateX(-50%)';
    toolbarEl.style.visibility = '';
  }

  function showToolbar(entry, clientX, clientY) {
    ensureToolbar();
    if (clientX != null) selectClient = { x: clientX, y: clientY };
    updateActionState(entry);
    toolbarEl.classList.add('is-visible');
    toolbarEl.setAttribute('aria-hidden', 'false');
    positionToolbar();
  }

  function hideToolbar() {
    if (!toolbarEl) return;
    toolbarEl.classList.remove('is-visible');
    toolbarEl.setAttribute('aria-hidden', 'true');
  }

  function openMenu(x, y, opts) {
    ensureMenu();
    opts = opts || {};
    toolbarHiddenForMenu = !!(toolbarEl && toolbarEl.classList.contains('is-visible'));
    if (toolbarHiddenForMenu) hideToolbar();
    menuEl._pointIndex = opts.pointIndex != null ? opts.pointIndex : null;
    if (opts.pointIndex != null) activePointIndex = opts.pointIndex;
    updateActionState(registry.get(selectedKey));
    menuEl.classList.add('is-open');
    menuEl.setAttribute('aria-hidden', 'false');
    const mw = menuEl.offsetWidth || 180;
    const mh = menuEl.offsetHeight || 260;
    const left = clamp(x, 8, window.innerWidth - mw - 8);
    const top = clamp(y, 8, window.innerHeight - mh - 8);
    menuAnchor = { x, y };
    menuEl.style.left = left + 'px';
    menuEl.style.top = top + 'px';
  }

  function positionMenu() {
    if (!menuEl || !menuEl.classList.contains('is-open') || !menuAnchor) return;
    const mw = menuEl.offsetWidth || 180;
    const mh = menuEl.offsetHeight || 260;
    const left = clamp(menuAnchor.x, 8, Math.max(8, window.innerWidth - mw - 8));
    const top = clamp(menuAnchor.y, 8, Math.max(8, window.innerHeight - mh - 8));
    menuEl.style.left = left + 'px';
    menuEl.style.top = top + 'px';
  }

  function closeMenu() {
    if (!menuEl) return;
    menuEl.classList.remove('is-open');
    menuEl.setAttribute('aria-hidden', 'true');
    menuEl._pointIndex = null;
    menuAnchor = null;
    const restore = toolbarHiddenForMenu;
    toolbarHiddenForMenu = false;
    if (restore && selectedKey) {
      const entry = registry.get(selectedKey);
      if (entry) showToolbar(entry);
    }
  }

  // ============ 选中与拖柄 ============
  function removeHandles() {
    const g = svg.querySelector('.edge-handles');
    if (g) g.remove();
  }

  function removeSelectedClass() {
    svg.querySelectorAll('.edge.is-selected').forEach((p) => p.classList.remove('is-selected'));
  }

  function renderHandles(entry) {
    removeHandles();
    if (!entry) return;
    const styled = entry.styled;
    const anchors = getAnchors(styled);
    const pos = endpointPositions(styled, anchors);
    entry._pos = pos;
    const pts = entry.style && Array.isArray(entry.style.points) ? entry.style.points : [];

    const g = svgEl('g', { class: 'edge-handles' });
    g.style.pointerEvents = 'none';

    const mkCircle = (x, y, handle, extra) => {
      const c = svgEl('circle', Object.assign({ class: 'edge-handle', cx: round(x), cy: round(y), r: HANDLE_R, 'data-edge-handle': handle }, extra || {}));
      c.style.pointerEvents = 'auto';
      return c;
    };

    const v = mkCircle(pos.variable.x, pos.variable.y, 'variable');
    v.appendChild(svgEl('title', {})).textContent = '拖动以重连变量端';
    const m = mkCircle(pos.module.x, pos.module.y, 'module');
    m.appendChild(svgEl('title', {})).textContent = '拖动以重连模块端（可放到 + 追加端口）';
    g.appendChild(v);
    g.appendChild(m);

    // 中点菱形：若已有重合折点则不渲染，避免盖住该折点导致无法拖动/右键移除。
    const overlaps = pts.some((p) => dist(p.x, p.y, pos.middle.x, pos.middle.y) < MID_OVERLAP);
    if (!overlaps) {
      const s = 6;
      const d = ['M', round(pos.middle.x), round(pos.middle.y - s), 'L', round(pos.middle.x + s), round(pos.middle.y), 'L', round(pos.middle.x), round(pos.middle.y + s), 'L', round(pos.middle.x - s), round(pos.middle.y), 'Z'].join(' ');
      const dia = svgEl('path', { class: 'edge-handle edge-handle-middle', d: d, 'data-edge-handle': 'middle' });
      dia.style.pointerEvents = 'auto';
      dia.appendChild(svgEl('title', {})).textContent = '拖动添加折点';
      g.appendChild(dia);
    }

    pts.forEach((p, i) => {
      const c = mkCircle(p.x, p.y, 'point', { 'data-point-index': String(i), r: HANDLE_R - 0.5 });
      c.appendChild(svgEl('title', {})).textContent = '拖动折点改线；右键删除此折点';
      g.appendChild(c);
    });

    entry.handlesGroup = g;
    // 拖柄盖在网络层（主干命中/警示端点）之上，保证共享主干上的折点仍可抓；端点内缩在节点盒外，不会遮挡节点。
    svg.appendChild(g);
  }

  function selectEdge(edge, event, hitEl) {
    selectedKey = makeKey(edge);
    selectedEdge = edge;
    activePointIndex = null;
    menuWorldPoint = null;
    removeSelectedClass();
    const entry = registry.get(selectedKey);
    if (entry && entry.pathEl) entry.pathEl.classList.add('is-selected');
    if (entry) {
      renderHandles(entry);
      showToolbar(entry, event ? event.clientX : null, event ? event.clientY : null);
    }
    closeMenu();
  }

  function clearSelectionAfterCommit() {
    selectedKey = null;
    selectedEdge = null;
    activePointIndex = null;
    menuWorldPoint = null;
    removeHandles();
    hideToolbar();
    closeMenu();
    removeSelectedClass();
  }

  // ============ 网络层回选与手动样式冲突预检 ============
  // 分支列表/待布线列表只传索引：这里回到真实 entry，走原有选线与工具条。
  function selectRouteIndex(index, clientX, clientY) {
    const entry = routeRecords[index];
    if (!entry) return false;
    // 只读只做定位高亮，不给拖柄/工具条，避免从列表绕过锁。
    const ro = readOnlyReason(entry);
    if (ro) {
      selectedKey = entry.key;
      selectedEdge = entry.edge;
      activePointIndex = null;
      menuWorldPoint = null;
      removeSelectedClass();
      if (entry.pathEl) entry.pathEl.classList.add('is-selected');
      removeHandles();
      hideToolbar();
      closeMenu();
      notify(ro);
      return true;
    }
    if (typeof clearItems === 'function') { try { clearItems(); } catch { /* noop */ } }
    selectEdge(entry.edge, clientX != null ? { clientX, clientY } : null, entry.hitEl || null);
    return true;
  }

  function resetRouteIndex(index) {
    const entry = routeRecords[index];
    if (!entry) return false;
    const ro = readOnlyReason(entry); // 锁定/子图边界一律先拒绝
    if (ro) { notify(ro); return false; }
    const c = safeContext();
    if (c.busy) { notify('文档正在处理，请稍候再改连线'); return false; }
    try { changeStyle(entry.edge, null); }
    catch (e) { notify((e && e.message) || '恢复自动走线失败'); return false; }
    return true;
  }

  // 新样式与其它手动固定路径（含当前未布通的手动线）冲突时返回冲突描述。
  function styleConflict(key, route, style) {
    if (!style || !style.mode || style.mode === 'auto') return null;
    let styled = null;
    try { styled = styledRoute(route, style); } catch { return null; }
    if (!styled || !Array.isArray(styled.segments)) return null;
    try { return netUi.manualConflict(key, styled.segments, route && route.variable && route.variable.name); }
    catch { return null; }
  }

  function rejectStyleConflict(key, route, style) {
    const conflict = styleConflict(key, route, style);
    if (!conflict) return false;
    const where = Number.isFinite(conflict.x) && Number.isFinite(conflict.y)
      ? '（' + Math.round(conflict.x) + ', ' + Math.round(conflict.y) + '）'
      : '';
    notify('与变量「' + (conflict.other || '') + '」的手动路径冲突' + where + '，已保留上次有效走线');
    return true;
  }

  // ============ 绘制（app 用 editor.draw 代替原 edge 循环）============
  // 跨线桥按整组当次可见路径计算；segments 签名相同的重绘复用结果，避免反复重绘重复检测。
  let bridgeCacheSig = null;
  let bridgeCachePlans = [];

  function removeBridges() {
    const g = svg.querySelector('.edge-bridges');
    if (g) g.remove();
  }

  // 纯附加 overlay：只新增 .edge-bridges 组，绝不修改 pathEl 的 d、route 数据或命中路径。
  // 边色/底色直接用主题 CSS 变量（与 .graph .edge 一致），不读 getComputedStyle，避免选中色污染与强制布局。
  const BRIDGE_EDGE_W = 1.5; // 匹配 .graph .edge 线宽
  const BRIDGE_MASK_W = 4.5;  // 底色遮罩局部盖断底线/过线的宽度
  function renderBridges(anchor) {
    const items = [];
    for (const entry of registry.values()) {
      if (!entry || !entry.pathEl || !entry.drawable) continue; // 未布通路由不参与桥接
      const styled = entry.styled;
      if (!styled || !Array.isArray(styled.segments) || styled.segments.length === 0) continue;
      // 轻量几何/身份数据；共享 obstacles 盒不按边复制到 item（盒位置在下方 Set 去重后单独进缓存键）。
      items.push({
        key: entry.key,
        segments: styled.segments,
        fromVariable: styled.fromVariable,
        variableName: entry.edge ? entry.edge.variable : undefined,
        moduleName: entry.edge ? entry.edge.module : undefined,
      });
    }
    if (items.length < 2) { bridgeCacheSig = JSON.stringify(items); bridgeCachePlans = []; return; }
    const geomSig = JSON.stringify(items);

    // 共享盒按引用 Set 去重：own 端点 + 每个唯一 obstacles 容器的 modules/variables。
    // 不按边克隆整张盒表（那是 O(E*V)）；容器通常整图同一个，唯一盒只展开/签名一次。
    const boxSet = new Set();
    const obsContainers = new Set();
    for (const entry of registry.values()) {
      const st = entry && entry.styled;
      if (!st) continue;
      if (st.module) boxSet.add(st.module);
      if (st.variable) boxSet.add(st.variable);
      if (st.obstacles) obsContainers.add(st.obstacles);
    }
    for (const obs of obsContainers) {
      if (Array.isArray(obs.modules)) for (const b of obs.modules) if (b) boxSet.add(b);
      if (Array.isArray(obs.variables)) for (const b of obs.variables) if (b) boxSet.add(b);
    }
    // 盒位置进缓存键：只移动无连线的障碍物盒也必须使旧桥失效；每个唯一盒的 x,y,w,h 仅拼一次。
    let boxSig = "";
    for (const b of boxSet) {
      if (b && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.w) && Number.isFinite(b.h)) {
        boxSig += b.x + "," + b.y + "," + b.w + "," + b.h + ";";
      }
    }
    const sig = geomSig + "#boxes#" + boxSig;

    let plans;
    if (sig === bridgeCacheSig && Array.isArray(bridgeCachePlans)) {
      plans = bridgeCachePlans; // 几何与盒位置都未变：复用，不再检测
    } else {
      plans = planBridges(items, { boxes: boxSet, strokeWidth: BRIDGE_EDGE_W });
      bridgeCacheSig = sig;
      bridgeCachePlans = plans;
    }
    if (!plans || plans.length === 0) return;

    const group = svgEl('g', { class: 'edge-bridges' });
    group.style.pointerEvents = 'none';
    for (const p of plans) {
      const gap = svgEl('path', { class: 'edge-bridge-gap', d: p.gapD, fill: 'none', stroke: 'var(--canvas-bg)', 'stroke-width': BRIDGE_MASK_W, 'stroke-linecap': 'round', 'pointer-events': 'none' });
      const erase = svgEl('path', { class: 'edge-bridge-erase', d: p.eraseD, fill: 'none', stroke: 'var(--canvas-bg)', 'stroke-width': BRIDGE_MASK_W, 'stroke-linecap': 'butt', 'pointer-events': 'none' });
      const arch = svgEl('path', { class: 'edge-bridge-arch', d: p.archD, fill: 'none', stroke: 'var(--edge)', 'stroke-width': BRIDGE_EDGE_W, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'pointer-events': 'none' });
      group.appendChild(gap);
      group.appendChild(erase);
      group.appendChild(arch);
    }
    try { svg.insertBefore(group, anchor); } catch { try { svg.appendChild(group); } catch { /* noop */ } }
  }

  function draw(routes, anchor, options) {
    registry = new Map();
    routeRecords = [];
    removeHandles();
    removeBridges();
    // 上一轮的网络层（主干/提示/浮层）由 draw 自己清，后端精算回填只删旧 edge 选择器。
    try { netUi.clearLayers(); } catch { /* 网络层清理失败不影响主绘制 */ }
    // 回填时 app 传的 anchor 可能正是上一轮网络层节点（已被上一步清掉）：退回当前首子节点，
    // 否则 insertBefore 会因参照节点已脱离 svg 而抛错、整层连线画不出来。
    const drawAnchor = anchor && anchor.parentNode === svg ? anchor : (svg.firstChild || null);
    lastAnchor = drawAnchor;
    const skipBridges = !!(options && (options.quick === true || options.skipBridges === true));
    const list = Array.isArray(routes) ? routes : [];
    const st = styleMap();
    const path = pathArr();
    let selectedEntry = null;
    // 先按手动样式套出每条路线的几何；只有存在手动样式时才重新精算（fixed 优先占道）。
    const resolved = resolveNetRoutes(list, {
      styles: st,
      path,
      quick: !!(options && options.quick),
      textBoxes: options ? options.textBoxes : undefined,
    });
    const netRoutes = [];
    const netEntries = [];

    for (const record of resolved.list) {
      if (!record) continue;
      const { route, edge, key, style, styled } = record;
      const issue = styled && styled.netIssue ? styled.netIssue : null;
      let pathEl = null;
      let hit = null;
      if (!issue) {
        try { pathEl = paint(styled, drawAnchor); } catch { pathEl = null; }
        const d = pathEl && pathEl.getAttribute ? pathEl.getAttribute('d') : edgePathData(styled.segments);
        hit = buildHit(styled, edge, d);
        try { svg.insertBefore(hit, drawAnchor); } catch { try { svg.appendChild(hit); } catch { /* noop */ } }
        if (pathEl && key === selectedKey) pathEl.classList.add('is-selected');
      }
      const entry = {
        edge, key, baseRoute: route, styled, style: style || undefined,
        pathEl, hitEl: hit, handlesGroup: null, drawable: !issue, netIssue: issue,
      };
      registry.set(key, entry);
      netRoutes.push(styled);
      netEntries.push(entry);
      routeRecords.push(entry);
      if (key === selectedKey) selectedEntry = entry;
    }

    // 共享主干命中/分叉点、未布通端点提示；先于拖柄插入，保证拖柄仍在网络层之上。
    try { netUi.render(netRoutes, netEntries, drawAnchor, { quick: !!(options && options.quick) }); } catch { /* 网络层是渐进增强 */ }

    if (selectedKey) {
      if (selectedEntry) {
        selectedEdge = selectedEntry.edge;
        if (readOnlyReason(selectedEntry)) {
          // 锁定/子图边界：保留高亮但不提供拖柄与工具条（重绘不主动弹提示，避免刷屏）。
          removeHandles();
          hideToolbar();
          closeMenu();
        } else {
          renderHandles(selectedEntry);
          showToolbar(selectedEntry, selectClient ? selectClient.x : null, selectClient ? selectClient.y : null);
        }
      } else {
        // 选中的线已不在当前路由（删除/重连/导航）：丢弃陈旧选择。
        selectedKey = null;
        selectedEdge = null;
        activePointIndex = null;
        hideToolbar();
        closeMenu();
      }
    } else {
      hideToolbar();
      closeMenu();
    }

    if (skipBridges) {
      // 大图 worker 精算前的廉价快速预览不跑桥接；精算回填与静态小图正常绘制。
      bridgeCacheSig = null;
      bridgeCachePlans = [];
      return;
    }
    try { renderBridges(drawAnchor); } catch { /* 桥接为渐进增强，异常不得影响绘制/命中/拖动 */ }
  }

  // app 在普通选中、导航、撤销时调用；不能每次 redrawGraph 都调用。
  function clear() {
    toolbarHiddenForMenu = false;
    if (gesture) {
      try { rollbackPreview(gesture); } catch { /* noop */ }
      releaseGestureVisual(gesture);
      gesture = null;
      isDragging = false;
    }
    try { if (hints && typeof hints.clear === 'function') hints.clear(); } catch { /* noop */ }
    // 普通取消选线只收起临时高亮/浮层：主干、徽标和冲突预检用的 entries 留给下一次 draw。
    try { netUi.dismiss(); } catch { /* 网络层临时态清理失败不影响主清空 */ }
    closeMenu();
    hideToolbar();
    removeHandles();
    removeSelectedClass();
    selectedKey = null;
    selectedEdge = null;
    activePointIndex = null;
    menuWorldPoint = null;
  }

  function resetView() {
    clear();
    draw([], null);
  }

  const active = () => Boolean(isDragging || (gesture && gesture.dragging));
  const selected = () => selectedEdge;

  // 缩放/平移/滚动后重新定位浮动工具条、连线菜单与提示，避免浮层漂移或贴出屏幕；供 app 在视图变化时调用。
  function viewChanged() {
    try { if (toolbarEl && toolbarEl.classList.contains('is-visible')) positionToolbar(); } catch { /* noop */ }
    try { positionMenu(); } catch { /* noop */ }
    try { if (hints && typeof hints.viewChanged === 'function') hints.viewChanged(); } catch { /* noop */ }
  }

  // ============ 手势 ============
  function releaseGestureVisual(g) {
    try { if (hints && typeof hints.clear === 'function') hints.clear(); } catch { /* noop */ }
    if (!g) return;
    svg.classList.remove('net-preview-pending');
    setBridgesHidden(g, false); // 放手/取消：恢复桥接组；成功提交后 draw 会移除旧组并重建
    if (g.handleEl) {
      try { if (g.handleEl.hasPointerCapture && g.handleEl.hasPointerCapture(g.pointerId)) g.handleEl.releasePointerCapture(g.pointerId); } catch { /* 捕获已释放 */ }
      g.handleEl.style.pointerEvents = '';
    }
    svg.classList.remove('edge-gesturing', 'edge-reconnecting', 'wiring', 'edge-dragging');
    if (g.dropTarget) { g.dropTarget.classList.remove('edge-drop-hot'); g.dropTarget = null; }
    const hg = g.handlesGroup || svg.querySelector('.edge-handles');
    if (hg) hg.style.pointerEvents = '';
    removePreviewLine(g);
  }

  function rollbackPreview(g) {
    if (!g) return;
    if (g.entry && g.entry.pathEl && g.originalD != null) g.entry.pathEl.setAttribute('d', g.originalD);
    if (g.handleEl) g.handleEl.removeAttribute('transform');
    if (g.dropTarget) { g.dropTarget.classList.remove('edge-drop-hot'); g.dropTarget = null; }
    setBridgesHidden(g, false); // 还原路径后恢复临时隐藏的桥接组
  }

  function startGesture(event, handleEl, kind, entry) {
    const world = point(event.clientX, event.clientY);
    if (!world) return;
    const anchors = getAnchors(entry.styled);
    const pos = endpointPositions(entry.styled, anchors);
    let workingStyle = null;
    let activeIndex = null;
    let middlePoint = null;

    if (kind === 'middle') {
      middlePoint = pos.middle; // 原路径上的中点，插入新折点的位置（不是鼠标位置）
    } else if (kind === 'point') {
      activeIndex = Number(handleEl.dataset.pointIndex);
      const cur = entry.style;
      if (!cur || !Array.isArray(cur.points) || !Number.isInteger(activeIndex) || activeIndex < 0 || activeIndex >= cur.points.length) {
        notify('无法拖动该折点');
        return;
      }
      workingStyle = cloneStyle(cur);
    }

    gesture = {
      kind, edge: entry.edge, key: entry.key, entry, handleEl, pointerId: event.pointerId,
      startClient: { x: event.clientX, y: event.clientY }, startWorld: world,
      moved: false, dragging: false, activeIndex, workingStyle, middlePoint,
      originalD: entry.pathEl ? entry.pathEl.getAttribute('d') : null,
      drop: null, dropTarget: null,
    };
    isDragging = false;
    try { handleEl.setPointerCapture(event.pointerId); } catch { /* noop */ }
    try { svg.classList.add('edge-gesturing'); } catch { /* noop */ }
  }

  function onPointerDown(event) {
    if (event.button !== 0) return; // 仅左键；右键走 contextmenu，中键留给平移
    closeMenu();
    if (event.defaultPrevented) return; // 已有处理器（端口/变量）接管，不抢
    const el = event.target instanceof Element ? event.target : null;
    if (!el || !el.closest) return;
    // 网络层命中（主干/分叉点/待布线端点）优先处理；其它按下先收起临时高亮与浮层。
    const c = safeContext();
    if (c.spaceHeld || c.blocked) return;
    if (netUi.pointerDown(event)) return;
    netUi.dismiss();

    // 明示：端口、追加端口、衍生子图端口、变量自身的按下绝不拦截，保证普通端口点击/右键与变量手柄可用。
    if (el.closest('.port-hit, .subgraph-port, .port-group, .variable, [data-port-derived=true]')) return;

    const handleEl = el.closest('[data-edge-handle]');
    if (handleEl && svg.contains(handleEl)) {
      const entry = selectedKey ? registry.get(selectedKey) : null;
      if (!selectedEdge || !entry) return;
      if (c.locked) { notify('当前作用域已锁定，不能编辑连线'); return; }
      if (c.busy) { notify('文档正在处理，请稍候再改连线'); return; }
      event.preventDefault();
      event.stopPropagation();
      startGesture(event, handleEl, handleEl.dataset.edgeHandle, entry);
      return;
    }

    const hitEl = el.closest('.edge-hit');
    if (hitEl && svg.contains(hitEl)) {
      if (c.blocked) return;
      const edge = edgeFromDataset(hitEl.dataset);
      const ro = readOnlyReason(registry.get(makeKey(edge)));
      if (ro) {
        event.preventDefault(); event.stopPropagation();
        try { clear(); } catch { /* 清掉旧选线，避免 Delete 误删上一条 */ }
        if (typeof clearItems === 'function') { try { clearItems(); } catch { /* 清普通节点选区 */ } }
        notify(ro);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (typeof clearItems === 'function') { try { clearItems(); } catch { /* 普通选区清理失败不阻断选线 */ } }
      selectEdge(edge, event, hitEl);
      return;
    }
    // 其余空白/其它元素：交给 app 的框选、平移与普通选中；不在此 clear（app 在导航/撤销/普通选中时调 clear）。
  }

  function previewD(g, x2, y2) {
    return 'M ' + round(g.startWorld.x) + ' ' + round(g.startWorld.y) + ' L ' + round(x2) + ' ' + round(y2);
  }
  function addPreviewLine(g, world) {
    removePreviewLine(g);
    const p = svgEl('path', { class: 'edge-drag-preview', d: previewD(g, world.x, world.y), fill: 'none' });
    p.style.pointerEvents = 'none';
    try { svg.insertBefore(p, lastAnchor); } catch { svg.appendChild(p); }
    g.previewEl = p;
  }
  function updatePreviewLine(g, world) {
    if (!g.previewEl) return;
    const segments = [{ type: 'line', p0: g.startWorld, p1: world }];
    const blocked = Boolean(netUi.previewConflict(g.key, segments, g.edge.variable));
    svg.classList.toggle('net-preview-pending', blocked);
    g.previewEl.setAttribute('d', blocked ? '' : previewD(g, world.x, world.y));
  }
  function removePreviewLine(g) {
    if (g && g.previewEl) { g.previewEl.remove(); g.previewEl = null; }
  }

  function onDragStart(g, world) {
    svg.classList.add('edge-dragging');
    hideToolbar(); // 拖动中收起浮层，避免挡住上层输入口或干扰 elementFromPoint
    if (g.kind === 'variable' || g.kind === 'module') {
      // 端点重连：拖柄对命中透明，elementFromPoint 才能取到下方真实变量/端口。
      svg.classList.add('edge-reconnecting');
      if (g.handleEl) g.handleEl.style.pointerEvents = 'none';
      if (g.kind === 'module') {
        // 复用既有 .graph.wiring 视觉，让追加端口的小加号在拖到模块端时清晰可见。
        svg.classList.add('wiring');
      }
      addPreviewLine(g, world);
    }
  }

  function updateDropHover(g, clientX, clientY, kind) {
    if (g.dropTarget) { try { g.dropTarget.classList.remove('edge-drop-hot'); } catch { /* noop */ } g.dropTarget = null; g.drop = null; }
    let el = null;
    try { el = document.elementFromPoint(clientX, clientY); } catch { el = null; }
    if (!el || !el.closest) return;
    if (el.closest('.subgraph-port, [data-port-derived=true]')) return; // 禁衍生 .subgraph-port

    if (kind === 'variable') {
      const v = el.closest('.variable[data-name]');
      if (v && svg.contains(v)) {
        v.classList.add('edge-drop-hot');
        g.dropTarget = v;
        g.drop = { variable: v.dataset.name };
      }
    } else {
      const p = el.closest('.port-hit[data-port-module][data-port-kind][data-port-index][data-port-append]');
      if (p && svg.contains(p) && p.dataset.portKind === g.edge.kind) {
        p.classList.add('edge-drop-hot');
        g.dropTarget = p;
        g.drop = {
          module: p.dataset.portModule,
          kind: p.dataset.portKind,
          index: Number(p.dataset.portIndex),
          append: p.dataset.portAppend === 'true',
        };
      }
    }
  }

  function setBridgesHidden(g, hidden) {
    try {
      if (!g) return;
      if (hidden) {
        if (!g.bridgeGroup || !g.bridgeGroup.isConnected) g.bridgeGroup = svg.querySelector('.edge-bridges');
        if (g.bridgeGroup) g.bridgeGroup.style.display = 'none';
      } else if (g.bridgeGroup) {
        g.bridgeGroup.style.display = '';
      }
    } catch { /* 桥接组隐藏/恢复是纯视觉，失败不影响拖折点 */ }
  }

  function previewWaypoint(g) {
    const base = g.entry.baseRoute;
    let pr = null;
    try { pr = styledRoute(base, g.workingStyle); } catch { pr = null; }
    // 瞬时预览也不得与任何已画出的异网线路共线；会冲突就保留上一次形状，提交时再精算/拒绝。
    let blocked = true;
    if (pr && Array.isArray(pr.segments)) {
      try {
        blocked = Boolean(netUi.previewConflict(g.key, pr.segments, base && base.variable && base.variable.name));
      } catch { blocked = true; }
    }
    svg.classList.toggle('net-preview-pending', blocked);
    // Unplaced branches have handles but no permanent path. Give a repaired
    // waypoint a temporary, validated preview until release or cancellation.
    if (!g.entry.pathEl && !blocked && !g.previewEl) {
      g.previewEl = svgEl('path', { class: 'edge-drag-preview', fill: 'none' });
      svg.insertBefore(g.previewEl, lastAnchor);
    }
    if (blocked && g.previewEl) g.previewEl.setAttribute('d', '');
    if (!blocked) (g.entry.pathEl || g.previewEl).setAttribute('d', edgePathData(pr.segments));
    // 旧遮罩/拱桥停在原几何会悬空：拖折点期间临时隐藏，不逐帧重算；取消/放手恢复，提交则整组重绘。
    setBridgesHidden(g, true);
  }

  function onGestureMove(event) {
    const g = gesture;
    if (!g || event.pointerId !== g.pointerId) return;
    const world = point(event.clientX, event.clientY);
    if (!world) return;

    if (!g.moved) {
      const dx = event.clientX - g.startClient.x;
      const dy = event.clientY - g.startClient.y;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      g.moved = true;
      g.dragging = true;
      isDragging = true;
      onDragStart(g, world);
    }
    event.preventDefault();

    const dxw = world.x - g.startWorld.x;
    const dyw = world.y - g.startWorld.y;
    g.handleEl.setAttribute('transform', 'translate(' + round(dxw) + ' ' + round(dyw) + ')');

    if (g.kind === 'variable' || g.kind === 'module') {
      updatePreviewLine(g, world);
      updateDropHover(g, event.clientX, event.clientY, g.kind);
      // 实时可达性提示：纯附加、try 包住，绝不阻断拖动、旧落点高亮或最终 reconnect 提交。
      if (hints && typeof hints.show === 'function') {
        try {
          hints.show({ edge: g.edge, side: g.kind, variable: g.edge && g.edge.variable, clientX: event.clientX, clientY: event.clientY });
        } catch { /* 提示层失败不影响连线手势 */ }
      }
      return;
    }

    if (g.kind === 'middle') {
      // 首次真拖：在原中点插入折点并定位新索引；之后把该点移到实际鼠标世界坐标，避免被投影吸回原线。
      if (g.workingStyle === null) {
        let ns = null;
        try { ns = insertWaypoint(g.entry.styled, g.entry.style, g.middlePoint); } catch { ns = null; }
        if (!ns || !Array.isArray(ns.points)) {
          notify('无法在此添加折点');
          cancelGesture();
          return;
        }
        g.workingStyle = ns;
        g.activeIndex = findInsertedIndex(ns.points, g.entry.style && g.entry.style.points, g.middlePoint);
      }
      if (g.activeIndex != null && g.workingStyle.points[g.activeIndex]) {
        g.workingStyle.points[g.activeIndex] = { x: world.x, y: world.y };
      }
      previewWaypoint(g);
      return;
    }

    if (g.kind === 'point') {
      if (g.activeIndex != null && g.workingStyle && g.workingStyle.points[g.activeIndex]) {
        g.workingStyle.points[g.activeIndex] = { x: world.x, y: world.y };
      }
      previewWaypoint(g);
    }
  }

  function onGestureUp(event) {
    const g = gesture;
    if (!g || (event.pointerId != null && event.pointerId !== g.pointerId)) return;

    if (!g.moved) {
      // 未过阈值的按下/松开视为点击，不提交任何改动（中点点击不意外加折点）。
      rollbackPreview(g);
      releaseGestureVisual(g);
      gesture = null;
      isDragging = false;
      return;
    }

    const kind = g.kind;
    const edge = g.edge;
    // 松手坐标再 hit-test 一次，防止最后一次 move 的落点已过期（stale drop）。
    if ((kind === 'variable' || kind === 'module') && event.clientX != null) {
      updateDropHover(g, event.clientX, event.clientY, kind);
    }
    let commit = null;
    if (kind === 'variable' || kind === 'module') {
      if (g.drop) commit = { type: 'reconnect', drop: g.drop };
    } else if (g.workingStyle) {
      commit = { type: 'style', style: g.workingStyle };
    }

    // 调用业务/历史回调前先结束 active 拖动状态。
    isDragging = false;
    g.dragging = false;
    releaseGestureVisual(g);
    gesture = null;

    const restoreBar = () => { if (selectedKey === g.key && g.entry) showToolbar(g.entry); };

    if (!commit) {
      rollbackPreview(g); // 坏落点 / 无样式：回滚，不提交
      restoreBar();
      return;
    }

    if (commit.type === 'reconnect') {
      try { reconnect(edge, commit.drop); }
      catch (e) { notify((e && e.message) || '连线重接失败'); rollbackPreview(g); restoreBar(); return; }
      clearSelectionAfterCommit(); // 重连后边的身份变化，丢弃旧选线
    } else {
      const styleEntry = registry.get(g.key) || g.entry;
      const styleRoute = (styleEntry && styleEntry.baseRoute) || g.entry.baseRoute;
      if (rejectStyleConflict(g.key, styleRoute, commit.style)) {
        // 新增固定冲突：不提交，恢复上次有效位置并提示涉及的变量与位置。
        rollbackPreview(g);
        restoreBar();
        return;
      }
      try { changeStyle(edge, commit.style); }
      catch (e) { notify((e && e.message) || '修改走线失败'); rollbackPreview(g); restoreBar(); }
      // 样式提交保留选线：app 强制重绘后 draw 会重建拖柄与工具条。
    }
  }

  function cancelGesture() {
    const g = gesture;
    if (!g) return;
    rollbackPreview(g);
    releaseGestureVisual(g);
    gesture = null;
    isDragging = false;
    if (selectedKey === g.key && g.entry) showToolbar(g.entry);
  }

  function onGestureCancel(event) {
    const g = gesture;
    if (!g) return;
    if (event && event.pointerId != null && event.pointerId !== g.pointerId) return;
    cancelGesture(); // pointercancel / blur / Escape 全回滚
  }

  // ============ 右键菜单（冒泡；不抢端口/子图圆点右键）============
  function onContextMenu(event) {
    if (event.defaultPrevented) return; // 端口等已有处理器处理，不抢子图圆点/固定端口右键
    const el = event.target instanceof Element ? event.target : null;
    if (!el || !el.closest) return;
    try { netUi.dismiss(); } catch { /* noop */ }
    if (el.closest('.port-hit, .subgraph-port, .port-group, .variable, [data-port-derived=true]')) return; // 交给 port-context / app

    // 锁定 / 子图边界：右键只提示，不弹可用编辑菜单。
    const edgeTarget = el.closest('[data-edge-handle=point], [data-edge-handle=middle], [data-edge-handle=variable], [data-edge-handle=module], .edge-hit');
    if (edgeTarget) {
      let roEntry = null;
      const hit0 = el.closest('.edge-hit');
      if (hit0) { const e0 = edgeFromDataset(hit0.dataset); roEntry = registry.get(makeKey(e0)); }
      else if (selectedKey) { roEntry = registry.get(selectedKey); }
      const ro = readOnlyReason(roEntry);
      if (ro) {
        event.preventDefault(); event.stopPropagation();
        try { clear(); } catch { /* 清掉旧选线，避免 Delete 误删上一条 */ }
        if (typeof clearItems === 'function') { try { clearItems(); } catch { /* 清普通节点选区 */ } }
        notify(ro);
        return;
      }
    }

    const pointHandle = el.closest('[data-edge-handle=point]');
    const midHandle = !pointHandle ? el.closest('[data-edge-handle=middle]') : null;
    const hitEl = (!pointHandle && !midHandle) ? el.closest('.edge-hit') : null;

    if (pointHandle && svg.contains(pointHandle)) {
      if (!selectedEdge) return;
      event.preventDefault();
      event.stopPropagation();
      const idx = Number(pointHandle.dataset.pointIndex);
      activePointIndex = Number.isInteger(idx) ? idx : null;
      menuWorldPoint = null;
      openMenu(event.clientX, event.clientY, { pointIndex: activePointIndex, hasPoints: true });
      return;
    }

    if (hitEl && svg.contains(hitEl)) {
      const edge = edgeFromDataset(hitEl.dataset);
      if (!selectedKey || selectedKey !== makeKey(edge)) {
        if (typeof clearItems === 'function') { try { clearItems(); } catch { /* noop */ } }
        selectEdge(edge, null, hitEl);
      }
      event.preventDefault();
      event.stopPropagation();
      const entry = registry.get(selectedKey);
      menuWorldPoint = point(event.clientX, event.clientY);
      openMenu(event.clientX, event.clientY, { pointIndex: null, hasPoints: !!(entry && entry.style && entry.style.points.length) });
      return;
    }

    if (midHandle && svg.contains(midHandle)) {
      if (!selectedEdge) return;
      event.preventDefault();
      event.stopPropagation();
      menuWorldPoint = point(event.clientX, event.clientY);
      const entry = registry.get(selectedKey);
      openMenu(event.clientX, event.clientY, { pointIndex: null, hasPoints: !!(entry && entry.style && entry.style.points.length), middle: true });
    }

    // 端点柄（变量端/模块端）右键：打开当前连线菜单，而不是浏览器系统菜单。
    const endHandle = el.closest('[data-edge-handle=variable], [data-edge-handle=module]');
    if (endHandle && svg.contains(endHandle)) {
      if (!selectedEdge) return;
      event.preventDefault();
      event.stopPropagation();
      menuWorldPoint = null;
      const endEntry = registry.get(selectedKey);
      openMenu(event.clientX, event.clientY, { pointIndex: null, hasPoints: !!(endEntry && endEntry.style && endEntry.style.points.length) });
      return;
    }
    // 其它情况不 preventDefault/stopPropagation，保留浏览器与 app 默认行为。
  }

  // ============ 工具条/菜单动作 ============
  function performAction(action, opts) {
    opts = opts || {};
    const edge = selectedEdge;
    const entry = selectedKey ? registry.get(selectedKey) : null;
    if (!edge) { closeMenu(); return; }
    const ro = readOnlyReason(entry);
    if (ro) { notify(ro); closeMenu(); return; }
    const c = safeContext();
    if (c.busy) { notify('文档正在处理，请稍候再改连线'); closeMenu(); return; }

    if (gesture) { rollbackPreview(gesture); releaseGestureVisual(gesture); gesture = null; isDragging = false; }

    switch (action) {
      case 'auto': {
        // 无条目即自动；null 表示删除样式键、恢复自动且不保留旧折点。
        try { changeStyle(edge, null); } catch (e) { notify((e && e.message) || '恢复自动走线失败'); }
        closeMenu();
        break;
      }
      case 'straight':
      case 'elbow':
      case 'curve': {
        const oldPts = entry && entry.style && Array.isArray(entry.style.points) ? entry.style.points : [];
        // 直线不使用离线折点：切到 straight 清空，避免残留不可拖的旧点；折线/曲线保留。
        const pts = action === 'straight' ? [] : oldPts.map((p) => ({ x: p.x, y: p.y }));
        if (entry && rejectStyleConflict(entry.key, entry.baseRoute, { mode: action, points: pts })) { closeMenu(); break; }
        try { changeStyle(edge, { mode: action, points: pts }); } catch (e) { notify((e && e.message) || '修改线型失败'); }
        closeMenu();
        break;
      }
      case 'add-point': {
        const route = entry && entry.styled;
        const style = entry && entry.style;
        let world = opts.world;
        if (!world) { const a = getAnchors(route); world = a && a.middle; }
        if (!route || !world) { notify('无法在此添加折点'); break; }
        let ns = null;
        try { ns = insertWaypoint(route, style, world); } catch (e) { notify((e && e.message) || '添加折点失败'); break; }
        if (!ns || !Array.isArray(ns.points)) { notify('无法在此添加折点'); break; }
        if (entry && rejectStyleConflict(entry.key, entry.baseRoute, ns)) { closeMenu(); break; }
        try { changeStyle(edge, ns); } catch (e) { notify((e && e.message) || '添加折点失败'); }
        closeMenu();
        break;
      }
      case 'remove-point': {
        const style = entry && entry.style;
        if (!style || !Array.isArray(style.points) || style.points.length === 0) { notify('没有可删除的折点'); break; }
        let idx = Number(opts.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= style.points.length) {
          idx = activePointIndex != null ? activePointIndex : style.points.length - 1;
        }
        if (!Number.isInteger(idx) || idx < 0 || idx >= style.points.length) { notify('没有可删除的折点'); break; }
        const pts = style.points.filter((_, i) => i !== idx).map((p) => ({ x: p.x, y: p.y }));
        const mode = style.mode === 'auto' ? 'elbow' : (style.mode || 'elbow');
        if (entry && rejectStyleConflict(entry.key, entry.baseRoute, { mode, points: pts })) { closeMenu(); break; }
        try { changeStyle(edge, { mode, points: pts }); } catch (e) { notify((e && e.message) || '删除折点失败'); }
        activePointIndex = null;
        closeMenu();
        break;
      }
      case 'delete': {
        isDragging = false;
        if (gesture) { releaseGestureVisual(gesture); gesture = null; }
        try { remove(edge); } catch (e) { notify((e && e.message) || '删除连接失败'); }
        clearSelectionAfterCommit();
        break;
      }
      default:
        break;
    }
  }

  // 直接挂在工具条/菜单上的 click（stopCanvasBubble 已截住冒泡）；事件委托到 [data-edge-action]。
  function onUIClick(event) {
    const btn = event.target instanceof Element ? event.target.closest('[data-edge-action]') : null;
    if (!btn) return;
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return;
    event.preventDefault();
    event.stopPropagation();
    const action = btn.dataset.edgeAction;
    const idx = btn.dataset.pointIndex;
    const fromMenu = !!btn.closest('.edge-menu');
    const world = fromMenu ? menuWorldPoint : undefined;
    performAction(action, { index: idx != null ? Number(idx) : undefined, world });
  }

  // ============ 键盘（app 全局监听后调用；已处理返回 true）============
  function keydown(event) {
    if (!event) return false;
    const t = event.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return false;
    if (event.isComposing || event.keyCode === 229) return false; // IME
    const key = event.key;

    // 网络层先处理：Esc 收起主干高亮/浮层；高亮期间的 Delete 安全吞掉（不是可真删的选择）。
    if (netUi.keydown(event)) return true;

    if (key === 'Escape' || key === 'Esc') {
      if (gesture) { cancelGesture(); return true; }
      if (menuEl && menuEl.classList.contains('is-open')) { closeMenu(); return true; }
      if (selectedKey) { clear(); return true; }
      return false;
    }

    if ((key === 'Delete' || key === 'Backspace') && selectedEdge && !gesture) {
      const c = safeContext();
      const ro = readOnlyReason(registry.get(selectedKey));
      if (ro) { notify(ro); return true; }
      if (c.busy) { notify('文档正在处理，请稍候'); return true; }
      const edge = selectedEdge;
      isDragging = false;
      try { remove(edge); } catch (e) { notify((e && e.message) || '删除连接失败'); }
      clearSelectionAfterCommit();
      return true;
    }

    return false;
  }

  // ============ 挂载监听（冒泡；不反向引用 app）============
  if (svg && svg.addEventListener) {
    svg.addEventListener('pointerdown', onPointerDown, false);
    svg.addEventListener('contextmenu', onContextMenu, false);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pointermove', onGestureMove, false);
    window.addEventListener('pointerup', onGestureUp, false);
    window.addEventListener('pointercancel', onGestureCancel, false);
    window.addEventListener('blur', onGestureCancel, false);
  }

  return { draw, clear, resetView, active, keydown, selected, viewChanged, net: netUi };
}
