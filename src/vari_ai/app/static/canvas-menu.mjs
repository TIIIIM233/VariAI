// Unified canvas context menu, port menu and alignment popover.
// Pure menu model + thin DOM factory. Business actions go through api.act;
// read-only state comes from api.context(). This module never imports app.mjs
// and never mutates the document, selection or clipboard itself.

import { getScope, visibleVariables } from './doc.mjs';

export const ALIGN_MODES = [
  ['left', '左对齐'],
  ['center-x', '水平居中'],
  ['right', '右对齐'],
  ['top', '顶对齐'],
  ['center-y', '垂直居中'],
  ['bottom', '底对齐'],
  ['distribute-x', '水平分布'],
  ['distribute-y', '垂直分布'],
];

const ALIGNABLE_KINDS = new Set(['module', 'subgraph', 'variable']);
const DELETE_MULTI_REASON = '多选时暂不支持批量删除，请先取消多选或成组';
const BUSY_REASON = '文档正在处理，请稍候';
const BLOCKED_REASON = '当前有手势或弹窗进行中，请稍候';
const LOCKED_REASON = '当前为只读/锁定视图：可查看、定位与进入子图，不能修改';
const ALIGN_NEED_TWO = '至少选中两个对象才能对齐';
const ALIGN_NEED_THREE = '至少选中三个对象才能分布';

function pathEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return true;
  if (a.length !== b.length) return false;
  return a.every((x, i) => x === b[i]);
}

export function isSelectedItem(item, selection) {
  if (!item || !Array.isArray(selection)) return false;
  return selection.some((s) => s && s.kind === item.kind && s.name === item.name && pathEqual(s.path, item.path));
}

export function effectiveSelection(target, selection) {
  const sel = Array.isArray(selection) ? selection.filter(Boolean) : [];
  if (target && !isSelectedItem(target, sel)) return [target];
  // Preserve the caller's array identity when nothing was filtered out.
  return Array.isArray(selection) && sel.length === selection.length ? selection : sel;
}

// Resolve the variable name currently on a port in the active scope. The
// document is read-only here; any malformed path/ref yields an empty string.
export function resolvePortVariable(doc, path, port) {
  if (!doc || !port || !port.module || !port.kind) return '';
  try {
    const scope = getScope(doc, Array.isArray(path) ? path : []);
    const node = scope && scope.modules ? scope.modules[port.module] : null;
    if (!node || !Array.isArray(node[port.kind])) return '';
    const value = node[port.kind][port.index];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

// The port 'reconnect' action uses the app's selectedVariable(), which only
// accepts one sole, visible variable in the current scope. Mirror that guard
// so the menu never offers an action that would immediately fail.
export function selectedVariableForPort(doc, path, selection) {
  if (!doc || !Array.isArray(selection) || selection.length !== 1) return '';
  const item = selection[0];
  if (!item || item.kind !== 'variable' || typeof item.name !== 'string' || !item.name) return '';
  if (!pathEqual(item.path, path)) return '';
  try {
    const visible = visibleVariables(doc, Array.isArray(path) ? path : []);
    return Object.hasOwn(visible, item.name) ? item.name : '';
  } catch {
    return '';
  }
}

function portExists(doc, path, port) {
  if (!doc || !port) return false;
  try {
    const scope = getScope(doc, Array.isArray(path) ? path : []);
    const node = scope && scope.modules ? scope.modules[port.module] : null;
    if (!node) return false;
    const list = node[port.kind];
    return Array.isArray(list) && Number.isInteger(port.index) && port.index >= 0 && port.index < list.length;
  } catch {
    return false;
  }
}

export function alignableSelection(selection, path = []) {
  if (!Array.isArray(selection)) return [];
  const out = [];
  const seen = new Set();
  for (const item of selection) {
    if (!item || !ALIGNABLE_KINDS.has(item.kind) || typeof item.name !== 'string' || !item.name) continue;
    if (!pathEqual(item.path, path)) continue;
    const key = item.kind + '|' + item.name + '|' + JSON.stringify(Array.isArray(item.path) ? item.path : []);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function alignableCount(selection, path = []) {
  return alignableSelection(selection, path).length;
}

export function buildAlignItems(selection, path = [], mutReason = '') {
  const count = alignableSelection(selection, path).length;
  if (count < 2) return [];
  const items = [];
  for (const [mode, label] of ALIGN_MODES) {
    const distribute = mode.startsWith('distribute');
    const need = distribute ? 3 : 2;
    const tooFew = count < need;
    const reason = mutReason || (tooFew ? (distribute ? ALIGN_NEED_THREE : ALIGN_NEED_TWO) : '');
    items.push({
      type: 'item', id: 'align-' + mode, label, action: 'align', data: mode,
      disabled: tooFew || !!mutReason, reason, danger: false, grid: true,
    });
  }
  return items;
}

function mutReasonOf(input) {
  const cfg = input || {};
  if (cfg.busy) return BUSY_REASON;
  if (cfg.blocked) return BLOCKED_REASON;
  if (cfg.locked) return LOCKED_REASON;
  return '';
}

// The release planner owns the real blocking reason. A missing or throwing
// callback must never make the menu unusable; it just means "no extra block".
function safeReleaseReason(fn, name) {
  if (typeof fn !== 'function') return '';
  try {
    const value = fn(name);
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

function tidySeparators(items) {
  const out = [];
  for (const it of items) {
    if (it.type === 'sep') {
      if (!out.length) continue;
      if (out[out.length - 1].type === 'sep') continue;
      out.push(it);
    } else {
      out.push(it);
    }
  }
  while (out.length && out[out.length - 1].type === 'sep') out.pop();
  return out;
}

// Pure descriptor builder. Returns { kind, title, note, items }; the DOM layer
// only renders this and forwards item.action/data to api.act.
export function buildCanvasMenu(input) {
  const cfg = input || {};
  const menu = cfg.menu || 'blank';
  const target = cfg.target || null;
  const path = Array.isArray(cfg.path) ? cfg.path : [];
  const selection = Array.isArray(cfg.selection) ? cfg.selection.filter(Boolean) : [];
  const locked = !!cfg.locked;
  const busy = !!cfg.busy;
  const blocked = !!cfg.blocked;
  const canPaste = !!cfg.canPaste;
  const port = cfg.port || null;
  const portVariable = typeof cfg.portVariable === 'string' ? cfg.portVariable : '';
  const selectedVariableName = typeof cfg.selectedVariableName === 'string' ? cfg.selectedVariableName : '';
  const mut = locked || busy || blocked;
  const mutReason = mutReasonOf({ locked, busy, blocked });
  const members = effectiveSelection(target, selection);
  const noSelection = members.length === 0;
  const multi = members.length > 1;
  const alignItems = buildAlignItems(members, path, mutReason);
  const note = mutReason || null;

  const item = (id, label, action, opts) => {
    const o = opts || {};
    return { type: 'item', id, label, action, data: o.data, disabled: !!o.disabled, reason: o.reason || '', danger: !!o.danger, grid: !!o.grid };
  };
  const sep = () => ({ type: 'sep' });

  const copyItem = item('copy', '复制', 'copy', { disabled: noSelection || mut, reason: noSelection ? '没有可复制的选中项' : mutReason });
  const pasteItem = item('paste', '粘贴', 'paste', { disabled: mut || !canPaste, reason: mut ? mutReason : (!canPaste ? '剪贴板没有可粘贴内容' : '') });
  let deleteReason = '';
  if (noSelection) deleteReason = '没有可删除的选中项';
  else if (mut) deleteReason = mutReason;
  else if (multi) deleteReason = DELETE_MULTI_REASON;
  const deleteItem = item('delete', '删除', 'delete', { danger: true, disabled: noSelection || mut || multi, reason: deleteReason });
  const detailsItem = item('details', '详情', 'details', { disabled: noSelection || busy || blocked, reason: noSelection ? '没有可查看的选中项' : ((busy || blocked) ? mutReason : '') });
  const locateItem = target ? item('locate', '定位', 'locate', { data: target }) : null;
  const enterItem = (menu === 'subgraph' && target) ? item('enter', '进入子图', 'enter', { data: target.name }) : null;
  const viewBlockReason = busy ? BUSY_REASON : (blocked ? BLOCKED_REASON : '');
  const subgraphActions = [];
  if (menu === 'subgraph' && target && typeof target.name === 'string' && target.name) {
    const expandedKey = JSON.stringify([...path, target.name]);
    const expanded = !!(cfg.expandedSubgraphs && typeof cfg.expandedSubgraphs.has === 'function' && cfg.expandedSubgraphs.has(expandedKey));
    const specificReleaseReason = safeReleaseReason(cfg.releaseReason, target.name);
    const releaseReason = [mutReason, specificReleaseReason].filter(Boolean).join('；');
    subgraphActions.push(
      item('toggle-subgraph', expanded ? '收起子图' : '展开子图', 'toggle-subgraph', { data: target.name, disabled: !!viewBlockReason, reason: viewBlockReason }),
      item('expand-subtree', '递归展开', 'expand-subtree', { data: target.name, disabled: !!viewBlockReason, reason: viewBlockReason }),
      item('release-subgraph', '释放到上一级', 'release-subgraph', { data: target.name, disabled: mut || !!specificReleaseReason, reason: releaseReason }),
    );
  }
  const arrangeItem = item('arrange', '自动整理', 'arrange', { disabled: mut, reason: mutReason });
  const fitItem = item('fit', '适应内容', 'fit');
  const zoomResetItem = item('zoom-reset', '重置缩放', 'zoom-reset');
  const alignGroup = alignItems.length ? [{ type: 'label', label: '对齐与分布' }, ...alignItems] : [];

  let title = '';
  let items = [];

  if (menu === 'port') {
    const dir = port && port.kind === 'outputs' ? '输出' : '输入';
    const rawIndex = port ? Number(port.index) : NaN;
    const idx = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex + 1 : 0;
    title = dir + '端口 ' + idx + (portVariable ? ' · ' + portVariable : '');
    const removeDisabled = mut || !portVariable;
    const removeReason = mut ? mutReason : (!portVariable ? '该端口没有可移除的连接' : '');
    const already = !!selectedVariableName && selectedVariableName === portVariable;
    const hasSelectedVariable = selection.some((s) => s && s.kind === 'variable');
    const reconnectDisabled = mut || !selectedVariableName || already;
    let reconnectReason = '';
    if (mut) reconnectReason = mutReason;
    else if (!selectedVariableName) reconnectReason = hasSelectedVariable ? '改接前只能选中一个变量，请取消其他选择' : '先在画布点选一个变量，再改接到此端口';
    else if (already) reconnectReason = '所选变量已连接到此端口，无需改接';
    items.push(item('port-remove', '移除连接', 'remove-port', { data: port, danger: true, disabled: removeDisabled, reason: removeReason }));
    items.push(item('port-connect', selectedVariableName ? '改接为「' + selectedVariableName + '」' : '选择变量改接', 'connect', { data: port, disabled: reconnectDisabled, reason: reconnectReason }));
    if (port && port.kind === 'inputs') {
      items.push(sep());
      items.push(item('port-source', '查看来源', 'locate', { data: { path, kind: 'variable', name: portVariable }, disabled: !portVariable, reason: portVariable ? '' : '该端口没有连接的变量' }));
    }
  } else if (menu === 'blank') {
    title = '画布';
    items.push(pasteItem, sep(), arrangeItem);
    if (alignGroup.length) items.push(sep(), ...alignGroup);
    items.push(sep(), fitItem, zoomResetItem);
  } else if (menu === 'variable') {
    title = target ? target.name : '变量';
    items.push(copyItem, pasteItem, deleteItem, sep(), detailsItem);
    if (locateItem) items.push(locateItem);
    if (alignGroup.length) items.push(sep(), ...alignGroup);
  } else if (menu === 'subgraph') {
    title = target ? target.name : '子图';
    if (enterItem) items.push(enterItem);
    if (subgraphActions.length) items.push(sep(), ...subgraphActions);
    items.push(sep());
    items.push(copyItem, pasteItem, deleteItem, sep(), detailsItem);
    if (locateItem) items.push(locateItem);
    if (alignGroup.length) items.push(sep(), ...alignGroup);
  } else {
    title = target ? target.name : '节点';
    items.push(copyItem, pasteItem, deleteItem, sep(), detailsItem);
    if (locateItem) items.push(locateItem);
    if (alignGroup.length) items.push(sep(), ...alignGroup);
  }

  items = tidySeparators(items);
  return { kind: menu, title, note, items };
}

const GUARD_LIST = ['.port-hit', '.port-add', '.wire-handle-hit', '.wire-handle', '.subgraph-port', '[data-port-derived=true]', '.port-group', '.edge-hit', '.edge', '.edge-arrow', '[data-edge-handle]', '.edge-toolbar', '.edge-menu', 'input', 'textarea', 'select', '[contenteditable=true]', 'dialog[open]', '.op-dialog'];
const GUARD = GUARD_LIST.join(', ');

function closestMatch(target, selector) {
  if (!target || typeof target.closest !== 'function') return null;
  try {
    return target.closest(selector);
  } catch {
    return null;
  }
}

function collectButtons(root) {
  const out = [];
  function visit(node) {
    if (!node) return;
    if (node.tagName && String(node.tagName).toUpperCase() === 'BUTTON') out.push(node);
    const kids = node.children;
    if (kids) {
      for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
    }
  }
  visit(root);
  return out;
}


function enabledButtons(root) {
  return collectButtons(root).filter((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true');
}

function focusElement(el, doc) {
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    try { el.focus(); } catch { /* noop */ }
  }
}

function clampNumber(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

export function createCanvasMenu(api) {
  const deps = api || {};
  const svg = deps.svg || null;
  const canvas = deps.canvas || null;
  const context = typeof deps.context === 'function' ? deps.context : () => ({});
  const notify = typeof deps.notify === 'function' ? deps.notify : () => {};
  const act = typeof deps.act === 'function' ? deps.act : () => {};
  const area = (canvas && canvas.parentElement) || canvas || null;
  const ownerDoc = () => ((area && area.ownerDocument) || (svg && svg.ownerDocument) || null);
  const ownerWindow = () => { const d = ownerDoc(); return d && d.defaultView ? d.defaultView : null; };

  let menuEl = null;
  let popEl = null;
  let triggerEl = null;
  let triggerWired = false;
  let current = null;
  let currentRequest = null;
  let currentAlignItems = [];
  let lastAnchor = { clientX: undefined, clientY: undefined };
  let isOpen = false;
  let alignOpen = false;
  let priorFocus = null;
  let globalAttached = false;
  // The scroll position the current menu landed on after a synchronous
  // selection reveal. Only same-position scroll events may be its late echo.
  let quietScroll = null;

  function safeContext() {
    try { const value = context(); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
  }

  function reasonOf(ctx) {
    return mutReasonOf(ctx || {});
  }

  function findTrigger() {
    if (triggerEl) return triggerEl;
    const doc = ownerDoc();
    if (doc && typeof doc.getElementById === 'function') triggerEl = doc.getElementById('align-toggle') || null;
    return triggerEl;
  }

  function bindTrigger() {
    const btn = findTrigger();
    if (btn && !triggerWired) {
      triggerWired = true;
      btn.addEventListener('click', onAlignTriggerClick);
    }
    return btn;
  }

  function ensureEl() {
    if (menuEl) return menuEl;
    const doc = ownerDoc();
    if (!area || !doc || typeof doc.createElement !== 'function') return null;
    const el = doc.createElement('div');
    el.className = 'cm-menu';
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-label', '画布操作菜单');
    el.tabIndex = -1;
    el.setAttribute('tabindex', '-1');
    el.hidden = true;
    if (el.style) { el.style.maxHeight = 'none'; }
    area.appendChild(el);
    menuEl = el;
    el.addEventListener('click', onMenuClick);
    el.addEventListener('contextmenu', (event) => { if (event && event.preventDefault) event.preventDefault(); });
    return el;
  }

  function ensurePopover() {
    if (popEl) return popEl;
    const doc = ownerDoc();
    if (!area || !doc || typeof doc.createElement !== 'function') return null;
    const el = doc.createElement('div');
    el.id = 'align-popover';
    el.setAttribute('id', 'align-popover');
    el.className = 'cm-menu cm-align-pop';
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-label', '对齐与分布');
    el.setAttribute('aria-hidden', 'false');
    el.tabIndex = -1;
    el.setAttribute('tabindex', '-1');
    el.hidden = true;
    area.appendChild(el);
    popEl = el;
    el.addEventListener('click', onPopoverClick);
    el.addEventListener('contextmenu', (event) => { if (event && event.preventDefault) event.preventDefault(); });
    return el;
  }
  function makeSep(doc) {
    const s = doc.createElement('div');
    s.className = 'cm-sep';
    s.setAttribute('role', 'separator');
    return s;
  }

  function makeLabel(doc, it) {
    const l = doc.createElement('div');
    l.className = 'cm-label';
    l.textContent = it.label;
    return l;
  }
  function makeButton(doc, it, index) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'cm-item' + (it.danger ? ' cm-danger' : '') + (it.grid ? ' cm-grid-btn' : '');
    b.setAttribute('role', 'menuitem');
    b.dataset.cmIndex = String(index);
    b.dataset.cmId = it.id ? it.id : ('item-' + index);
    if (it.action === 'align' && it.data) b.dataset.alignMode = it.data;
    b.disabled = !!it.disabled;
    if (it.disabled) b.setAttribute('aria-disabled', 'true');
    if (it.reason) b.title = it.reason;
    const main = doc.createElement('span');
    main.className = 'cm-item-label';
    main.textContent = it.label;
    b.appendChild(main);
    if (it.disabled && it.reason && !it.grid) {
      const r = doc.createElement('span');
      r.className = 'cm-item-reason';
      r.textContent = it.reason;
      b.appendChild(r);
    }
    return b;
  }
  function renderContents(el, descriptor) {
    const doc = el.ownerDocument;
    el.textContent = '';
    el.setAttribute('aria-label', descriptor.title ? ('画布操作 · ' + descriptor.title) : '画布操作菜单');
    if (descriptor.title) {
      const t = doc.createElement('div');
      t.className = 'cm-title';
      t.textContent = descriptor.title;
      el.appendChild(t);
    }
    if (descriptor.note) {
      const n = doc.createElement('div');
      n.className = 'cm-note';
      n.textContent = descriptor.note;
      el.appendChild(n);
    }
    let gridEl = null;
    descriptor.items.forEach((it, index) => {
      if (it.type === 'sep') { gridEl = null; el.appendChild(makeSep(doc)); return; }
      if (it.type === 'label') { gridEl = null; el.appendChild(makeLabel(doc, it)); return; }
      if (it.grid) {
        if (!gridEl) {
          gridEl = doc.createElement('div');
          gridEl.className = 'cm-grid';
          gridEl.setAttribute('role', 'group');
          gridEl.setAttribute('aria-label', '对齐与分布');
          el.appendChild(gridEl);
        }
        gridEl.appendChild(makeButton(doc, it, index));
      } else {
        gridEl = null;
        el.appendChild(makeButton(doc, it, index));
      }
    });
  }
  function renderAlignContents(el, items) {
    const doc = el.ownerDocument;
    el.textContent = '';
    const title = doc.createElement('div');
    title.className = 'cm-title cm-align-title';
    title.textContent = '对齐与分布';
    el.appendChild(title);
    const grid = doc.createElement('div');
    grid.className = 'cm-grid cm-align-grid';
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', '对齐与分布');
    items.forEach((it) => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'cm-item cm-grid-btn cm-align-item' + (it.danger ? ' cm-danger' : '');
      b.setAttribute('role', 'menuitem');
      b.setAttribute('aria-label', it.label);
      b.dataset.alignMode = it.data;
      b.disabled = !!it.disabled;
      if (it.disabled) b.setAttribute('aria-disabled', 'true');
      if (it.reason) b.title = it.reason;
      const label = doc.createElement('span');
      label.className = 'cm-item-label';
      label.textContent = it.label;
      b.appendChild(label);
      grid.appendChild(b);
    });
    el.appendChild(grid);
  }
  function describeRequest(request, ctx) {
    const c = ctx || {};
    const path = Array.isArray(c.path) ? c.path : [];
    const selection = Array.isArray(c.selection) ? c.selection : [];
    const common = {
      selection, path,
      locked: !!c.locked, busy: !!c.busy, blocked: !!c.blocked, canPaste: !!c.canPaste,
      expandedSubgraphs: c.expandedSubgraphs, releaseReason: c.releaseReason,
    };
    if (request.kind === 'port') {
      return buildCanvasMenu({
        ...common, menu: 'port', target: null, port: request.port,
        portVariable: resolvePortVariable(c.doc, path, request.port),
        selectedVariableName: selectedVariableForPort(c.doc, path, selection),
      });
    }
    return buildCanvasMenu({ ...common, menu: request.kind, target: request.target || null });
  }
  function areaRectOf() {
    let rect = null;
    try {
      rect = area && typeof area.getBoundingClientRect === 'function' ? area.getBoundingClientRect() : null;
    } catch { rect = null; }
    if (!rect) rect = {};
    const left = Number.isFinite(rect.left) ? rect.left : 0;
    const top = Number.isFinite(rect.top) ? rect.top : 0;
    const width = Number.isFinite(rect.width) && rect.width > 0 ? rect.width : 800;
    const height = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 600;
    return { left, top, width, height };
  }

  function prepareSize(el, rect) {
    if (!el.style) return;
    el.style.maxWidth = Math.round(Math.max(140, Math.min(292, rect.width - 12))) + 'px';
    el.style.maxHeight = Math.round(Math.max(120, rect.height - 12)) + 'px';
  }
  function positionMenuAt(el, clientX, clientY) {
    const rect = areaRectOf();
    prepareSize(el, rect);
    const mw = (Number.isFinite(el.offsetWidth) && el.offsetWidth > 0) ? el.offsetWidth : 208;
    const mh = (Number.isFinite(el.offsetHeight) && el.offsetHeight > 0) ? el.offsetHeight : 160;
    const pad = 6;
    const x = Number.isFinite(clientX) ? clientX : rect.left + rect.width / 2;
    const y = Number.isFinite(clientY) ? clientY : rect.top + rect.height / 2;
    const maxLeft = Math.max(pad, rect.width - mw - pad);
    const maxTop = Math.max(pad, rect.height - mh - pad);
    const left = clampNumber(x - rect.left, pad, maxLeft);
    const top = clampNumber(y - rect.top, pad, maxTop);
    if (el.style) {
      el.style.left = Math.round(left) + 'px';
      el.style.top = Math.round(top) + 'px';
    }
  }
  function positionPopover(el, trigger) {
    const rect = areaRectOf();
    prepareSize(el, rect);
    const mw = (Number.isFinite(el.offsetWidth) && el.offsetWidth > 0) ? el.offsetWidth : 292;
    const mh = (Number.isFinite(el.offsetHeight) && el.offsetHeight > 0) ? el.offsetHeight : 120;
    let anchorLeft = rect.left + rect.width / 2;
    let anchorBottom = rect.top;
    if (trigger && typeof trigger.getBoundingClientRect === 'function') {
      const tr = trigger.getBoundingClientRect();
      if (tr && Number.isFinite(tr.left) && Number.isFinite(tr.bottom)) {
        anchorLeft = tr.left;
        anchorBottom = tr.bottom;
      }
    }
    const left = clampNumber(anchorLeft - rect.left, 6, Math.max(6, rect.width - mw - 6));
    const top = clampNumber(anchorBottom - rect.top + 6, 6, Math.max(6, rect.height - mh - 6));
    if (el.style) {
      el.style.left = Math.round(left) + 'px';
      el.style.top = Math.round(top) + 'px';
    }
  }
  function nodeContains(root, node) {
    return !!(root && node && typeof root.contains === 'function' && root.contains(node));
  }

  function readCanvasScroll() {
    if (!canvas) return null;
    return {
      left: Number.isFinite(canvas.scrollLeft) ? canvas.scrollLeft : 0,
      top: Number.isFinite(canvas.scrollTop) ? canvas.scrollTop : 0,
    };
  }

  function canvasScrollMoved(before, after) {
    return !!(before && after && (before.left !== after.left || before.top !== after.top));
  }

  function quietScrollMatches() {
    if (!quietScroll || !canvas) return false;
    const current = readCanvasScroll();
    return !!current && current.left === quietScroll.left && current.top === quietScroll.top;
  }

  function attachGlobal() {
    if (globalAttached) return;
    const doc = ownerDoc();
    const win = ownerWindow();
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('pointerdown', onGlobalPointerDown, true);
      doc.addEventListener('click', onGlobalClick, true);
      doc.addEventListener('contextmenu', onGlobalContextMenu, true);
      doc.addEventListener('keydown', onGlobalKeyDown, true);
    }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('blur', onWindowBlur);
      win.addEventListener('resize', onWindowResize);
    }
    if (canvas && typeof canvas.addEventListener === 'function') {
      canvas.addEventListener('scroll', onCanvasScroll, { passive: true });
      canvas.addEventListener('wheel', onCanvasScroll, { passive: true });
    }
    globalAttached = true;
  }

  function detachGlobal() {
    if (!globalAttached) return;
    const doc = ownerDoc();
    const win = ownerWindow();
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('pointerdown', onGlobalPointerDown, true);
      doc.removeEventListener('click', onGlobalClick, true);
      doc.removeEventListener('contextmenu', onGlobalContextMenu, true);
      doc.removeEventListener('keydown', onGlobalKeyDown, true);
    }
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('blur', onWindowBlur);
      win.removeEventListener('resize', onWindowResize);
    }
    if (canvas && typeof canvas.removeEventListener === 'function') {
      canvas.removeEventListener('scroll', onCanvasScroll);
      canvas.removeEventListener('wheel', onCanvasScroll);
    }
    globalAttached = false;
  }
  function closeAll() {
    quietScroll = null;
    if (!isOpen && !alignOpen) return false;
    const doc = ownerDoc();
    let shouldRestore = false;
    if (doc && doc.activeElement) {
      const active = doc.activeElement;
      if (nodeContains(menuEl, active) || nodeContains(popEl, active)) shouldRestore = true;
    }
    if (menuEl) menuEl.hidden = true;
    if (popEl) popEl.hidden = true;
    isOpen = false;
    alignOpen = false;
    current = null;
    currentRequest = null;
    if (triggerEl) triggerEl.setAttribute('aria-expanded', 'false');
    if (globalAttached) detachGlobal();
    if (shouldRestore && priorFocus && typeof priorFocus.focus === 'function' && priorFocus.isConnected !== false) {
      focusElement(priorFocus, doc);
    }
    priorFocus = null;
    return true;
  }

  function close() {
    return closeAll();
  }

  function isInsideOverlay(target) {
    return nodeContains(menuEl, target) || nodeContains(popEl, target);
  }

  function isAlignTriggerTarget(target) {
    if (!target) return false;
    if (triggerEl && target === triggerEl) return true;
    return nodeContains(triggerEl, target);
  }

  function showMenu(descriptor, request, clientX, clientY, scrollBefore) {
    closeAll();
    const el = ensureEl();
    if (!el) return false;
    const openedScroll = readCanvasScroll();
    // Selecting while opening can reveal the card synchronously and move the
    // canvas; the matching scroll event is dispatched a tick later. Remember
    // that landing position so only this stale echo is ignored, not real
    // scrolling (which changes the position), wheel, Escape or resize.
    quietScroll = canvasScrollMoved(scrollBefore, openedScroll) ? openedScroll : null;
    const doc = ownerDoc();
    current = descriptor;
    currentRequest = request;
    lastAnchor = { clientX, clientY };
    renderContents(el, descriptor);
    el.hidden = false;
    isOpen = true;
    const active = doc && doc.activeElement;
    priorFocus = active && active !== el && !nodeContains(el, active) ? active : null;
    attachGlobal();
    positionMenuAt(el, clientX, clientY);
    focusElement(el, doc);
    return true;
  }

  function openAlignPopover() {
    closeAll();
    const ctx = safeContext();
    const reason = reasonOf(ctx);
    const items = buildAlignItems(ctx.selection, Array.isArray(ctx.path) ? ctx.path : [], reason);
    if (reason || !items.length) { updateAlignTrigger(ctx); return false; }
    const el = ensurePopover();
    if (!el) return false;
    const btn = bindTrigger();
    const doc = ownerDoc();
    const active = doc && doc.activeElement;
    priorFocus = active && active !== el && !nodeContains(el, active) ? active : (btn || null);
    currentAlignItems = items;
    renderAlignContents(el, items);
    el.hidden = false;
    alignOpen = true;
    if (btn) btn.setAttribute('aria-expanded', 'true');
    attachGlobal();
    positionPopover(el, btn || triggerEl);
    const buttons = enabledButtons(el);
    focusElement(buttons.length ? buttons[0] : el, doc);
    return true;
  }

  function updateAlignTrigger(ctx) {
    const btn = bindTrigger();
    if (!btn) return false;
    const c = ctx || {};
    const reason = reasonOf(c);
    const count = alignableCount(c.selection, Array.isArray(c.path) ? c.path : []);
    let disabledReason = '';
    if (reason) disabledReason = reason;
    else if (count < 2) disabledReason = '先选中至少两个模块、子图或变量，再对齐或分布';
    btn.disabled = !!disabledReason;
    btn.setAttribute('aria-expanded', String(alignOpen));
    btn.title = disabledReason || '对齐与分布：左/右/居中、顶/底/居中与水平/垂直分布';
    if (disabledReason && alignOpen) closeAll();
    return !disabledReason;
  }

  function onAlignTriggerClick(event) {
    if (event) {
      if (event.preventDefault) event.preventDefault();
      if (event.stopPropagation) event.stopPropagation();
    }
    const ctx = safeContext();
    if (alignOpen) { closeAll(); updateAlignTrigger(ctx); return; }
    const enabled = updateAlignTrigger(ctx);
    if (!enabled) {
      const reason = reasonOf(ctx);
      const count = alignableCount(ctx.selection, Array.isArray(ctx.path) ? ctx.path : []);
      notify(reason || (count < 2 ? '先选中至少两个模块、子图或变量，再对齐或分布' : ''));
      return;
    }
    openAlignPopover();
  }

  function closeOnOutside(event) {
    if (!isOpen && !alignOpen) return;
    const target = event ? event.target : null;
    if (isInsideOverlay(target)) return;
    if (alignOpen && isAlignTriggerTarget(target)) return;
    closeAll();
  }

  function onGlobalPointerDown(event) { closeOnOutside(event); }
  function onGlobalClick(event) { closeOnOutside(event); }

  function onGlobalContextMenu(event) {
    if (!isOpen && !alignOpen) return;
    const target = event ? event.target : null;
    if (isInsideOverlay(target)) {
      if (event.preventDefault) event.preventDefault();
      return;
    }
    closeAll();
  }

  function onWindowBlur() { closeAll(); }
  function onWindowResize() { closeAll(); }
  function onCanvasScroll(event) {
    // A wheel is always a real user gesture, even at a scroll limit where the
    // position does not move, so it never gets the delayed-echo exemption.
    if (event && event.type === 'scroll' && isOpen && quietScrollMatches()) return;
    closeAll();
  }

  function onGlobalKeyDown(event) {
    if (!event || (!isOpen && !alignOpen)) return;
    const key = event.key;
    if (key === 'Escape' || key === 'Esc') {
      if (event.preventDefault) event.preventDefault();
      if (event.stopPropagation) event.stopPropagation();
      closeAll();
      return;
    }
    const doc = ownerDoc();
    const active = doc && doc.activeElement;
    const inMenu = !!(isOpen && menuEl && active && (active === menuEl || nodeContains(menuEl, active)));
    const inPop = !!(alignOpen && popEl && active && (active === popEl || nodeContains(popEl, active)));
    if (!inMenu && !inPop) return;
    const root = inMenu ? menuEl : popEl;
    const buttons = enabledButtons(root);
    const navigation = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'];
    if (navigation.indexOf(key) < 0) {
      if ((key === 'Enter' || key === ' ') && active === root && buttons.length) {
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();
        if (typeof buttons[0].click === 'function') buttons[0].click();
      }
      return;
    }
    if (event.preventDefault) event.preventDefault();
    if (event.stopPropagation) event.stopPropagation();
    if (!buttons.length) { focusElement(root, doc); return; }
    let index = buttons.indexOf(active);
    if (index < 0) index = (key === 'ArrowUp' || key === 'ArrowLeft' || key === 'End') ? buttons.length - 1 : 0;
    else if (key === 'Home') index = 0;
    else if (key === 'End') index = buttons.length - 1;
    else if (key === 'ArrowDown' || key === 'ArrowRight') index = (index + 1) % buttons.length;
    else index = (index - 1 + buttons.length) % buttons.length;
    focusElement(buttons[index], doc);
  }

  function onMenuClick(event) {
    const btn = event && event.target ? closestMatch(event.target, '[data-cm-index]') : null;
    if (!btn || !nodeContains(menuEl, btn)) return;
    const descriptor = current;
    if (!descriptor) return;
    const index = Number(btn.dataset ? btn.dataset.cmIndex : NaN);
    const it = descriptor.items[index];
    if (!it || it.type !== 'item' || it.disabled) return;
    if (event.preventDefault) event.preventDefault();
    if (event.stopPropagation) event.stopPropagation();
    const action = it.action;
    const data = it.data;
    closeAll();
    try { act(action, data); } catch (err) { notify((err && err.message) || '操作失败'); }
  }

  function onPopoverClick(event) {
    const btn = event && event.target ? closestMatch(event.target, '[data-align-mode]') : null;
    if (!btn || !nodeContains(popEl, btn)) return;
    const mode = btn.dataset ? btn.dataset.alignMode : '';
    const it = currentAlignItems.find((x) => x.data === mode);
    if (!mode || !it || it.disabled) return;
    if (event.preventDefault) event.preventDefault();
    if (event.stopPropagation) event.stopPropagation();
    closeAll();
    try { act('align', mode); } catch (err) { notify((err && err.message) || '对齐失败'); }
  }

  function refreshContextMenu(ctx) {
    if (!isOpen || !menuEl || !currentRequest) return;
    if (ctx.busy || ctx.blocked) { closeAll(); return; }
    const req = currentRequest;
    const sel = Array.isArray(ctx.selection) ? ctx.selection : [];
    if (req.kind !== 'blank' && req.kind !== 'port' && req.target && !isSelectedItem(req.target, sel)) { closeAll(); return; }
    if (req.kind === 'port' && ctx.doc && !portExists(ctx.doc, Array.isArray(ctx.path) ? ctx.path : [], req.port)) { closeAll(); return; }
    const desc = describeRequest(req, ctx);
    if (!desc || !desc.items.length) { closeAll(); return; }
    const doc = ownerDoc();
    const active = doc && doc.activeElement;
    const inside = nodeContains(menuEl, active);
    const activeId = inside && active.dataset ? active.dataset.cmId : '';
    current = desc;
    renderContents(menuEl, desc);
    positionMenuAt(menuEl, lastAnchor.clientX, lastAnchor.clientY);
    if (inside) {
      const again = activeId ? enabledButtons(menuEl).find((b) => b.dataset && b.dataset.cmId === activeId) : null;
      focusElement(again || menuEl, doc);
    }
  }

  function refreshPopover(ctx) {
    if (!alignOpen || !popEl) return;
    if (ctx.busy || ctx.blocked || reasonOf(ctx)) { closeAll(); return; }
    const items = buildAlignItems(ctx.selection, Array.isArray(ctx.path) ? ctx.path : [], '');
    if (!items.length) { closeAll(); return; }
    const doc = ownerDoc();
    const active = doc && doc.activeElement;
    const inside = nodeContains(popEl, active);
    const activeMode = inside && active.dataset ? active.dataset.alignMode : '';
    currentAlignItems = items;
    renderAlignContents(popEl, items);
    positionPopover(popEl, triggerEl);
    if (inside) {
      if (activeMode) {
        const again = enabledButtons(popEl).find((b) => b.dataset && b.dataset.alignMode === activeMode);
        focusElement(again || popEl, doc);
      } else if (active === popEl) focusElement(popEl, doc);
    }
  }

  function onContextMenu(event) {
    if (!event || event.defaultPrevented) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (closestMatch(target, GUARD)) return;
    const scrollBefore = readCanvasScroll();
    let ctx = safeContext();
    const path = Array.isArray(ctx.path) ? ctx.path : [];
    let request = null;
    const variableEl = closestMatch(target, '.variable[data-name]');
    const nodeEl = variableEl ? null : closestMatch(target, '.node[data-name]');
    if (variableEl) {
      const name = variableEl.getAttribute('data-name') || '';
      if (!name) return;
      request = { kind: 'variable', target: { path: path.slice(), kind: 'variable', name } };
    } else if (nodeEl) {
      const name = nodeEl.getAttribute('data-name') || '';
      if (!name) return;
      const kindAttr = nodeEl.getAttribute('data-kind');
      const isSub = kindAttr === 'subgraph' || !!(nodeEl.classList && typeof nodeEl.classList.contains === 'function' && nodeEl.classList.contains('subgraph'));
      request = { kind: isSub ? 'subgraph' : 'node', target: { path: path.slice(), kind: isSub ? 'subgraph' : 'module', name } };
    } else {
      request = { kind: 'blank', target: null };
    }
    if (request.target && !isSelectedItem(request.target, ctx.selection)) {
      if (isOpen || alignOpen) closeAll();
      try {
        act('select', request.target);
      } catch (err) {
        notify((err && err.message) || '选择失败');
        return;
      }
      ctx = safeContext();
    }
    const descriptor = describeRequest(request, ctx);
    if (!descriptor || !descriptor.items.length) return;
    if (event.preventDefault) event.preventDefault();
    if (event.stopPropagation) event.stopPropagation();
    showMenu(descriptor, request, event.clientX, event.clientY, scrollBefore);
  }

  function openPort(event, port) {
    if (!port || !port.module || !port.kind) return;
    const rawIndex = Number(port.index);
    const p = {
      module: String(port.module),
      kind: port.kind === 'outputs' ? 'outputs' : 'inputs',
      index: Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0,
    };
    const ctx = safeContext();
    const request = { kind: 'port', port: p, target: null };
    const descriptor = describeRequest(request, ctx);
    if (!descriptor || !descriptor.items.length) return;
    const cx = event && Number.isFinite(event.clientX) ? event.clientX : undefined;
    const cy = event && Number.isFinite(event.clientY) ? event.clientY : undefined;
    showMenu(descriptor, request, cx, cy);
  }

  function render() {
    const ctx = safeContext();
    updateAlignTrigger(ctx);
    if (isOpen) refreshContextMenu(ctx);
    if (alignOpen) refreshPopover(ctx);
  }

  bindTrigger();
  updateAlignTrigger(safeContext());
  if (svg && typeof svg.addEventListener === 'function') {
    svg.addEventListener('contextmenu', onContextMenu, false);
  }

  return { render, close, openPort };
}
