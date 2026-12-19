import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyDoc, addVariable, addModule } from '../../src/vari_ai/app/static/doc.mjs';
import {
  buildCanvasMenu,
  createCanvasMenu,
  buildAlignItems,
  alignableSelection,
  alignableCount,
  isSelectedItem,
  effectiveSelection,
  resolvePortVariable,
  selectedVariableForPort,
  ALIGN_MODES,
} from '../../src/vari_ai/app/static/canvas-menu.mjs';

const it = (kind, name, path = []) => ({ kind, name, path });
const base = (over = {}) => ({
  menu: 'blank', target: null, selection: [], path: [], locked: false, busy: false,
  blocked: false, canPaste: true, port: null, portVariable: '', selectedVariableName: '',
  expandedSubgraphs: new Set(), releaseReason: () => '',
  ...over,
});
const itemById = (d, id) => d.items.find((x) => x.type === 'item' && x.id === id);
const actions = (d) => d.items.filter((x) => x.type === 'item').map((x) => x.action);
const aligns = (d) => d.items.filter((x) => x.action === 'align');
const alignByMode = (d, mode) => aligns(d).find((x) => x.data === mode);

test('selection helpers match kind/name/path and tolerate a missing path', () => {
  const a = it('module', 'a');
  assert.equal(isSelectedItem(a, [a]), true);
  assert.equal(isSelectedItem(a, [it('module', 'b')]), false);
  assert.equal(isSelectedItem(a, [it('variable', 'a')]), false);
  assert.equal(isSelectedItem(a, [{ kind: 'module', name: 'a' }]), true);
  assert.equal(isSelectedItem(a, [it('module', 'a', ['g'])]), false);
  assert.equal(isSelectedItem(null, [a]), false);
});

test('effectiveSelection keeps a multi-selection, narrows to a right-clicked target, passes blank through', () => {
  const a = it('module', 'a');
  const b = it('module', 'b');
  const sel = [a, b];
  assert.equal(effectiveSelection(a, sel), sel);
  assert.equal(effectiveSelection(null, sel), sel);
  const c = it('module', 'c');
  assert.deepEqual(effectiveSelection(c, sel), [c]);
  assert.deepEqual(effectiveSelection(a, null), [a]);
  assert.deepEqual(effectiveSelection(a, [a, null]), [a]);
});

test('blank menu offers paste/arrange/view and gates paste on clipboard and read-only state', () => {
  const d = buildCanvasMenu(base({ canPaste: false }));
  assert.equal(itemById(d, 'paste').disabled, true);
  assert.match(itemById(d, 'paste').reason, /剪贴板/);
  assert.equal(itemById(d, 'arrange').disabled, false);
  assert.ok(actions(d).includes('fit'));
  assert.ok(actions(d).includes('zoom-reset'));
  assert.equal(aligns(d).length, 0);

  const locked = buildCanvasMenu(base({ locked: true, canPaste: true }));
  assert.equal(itemById(locked, 'paste').disabled, true);
  assert.match(itemById(locked, 'paste').reason, /只读/);
  assert.equal(itemById(locked, 'arrange').disabled, true);
  assert.equal(itemById(locked, 'fit').disabled, false);
  assert.match(locked.note, /只读/);
});

test('alignable selection counts modules, subgraphs and variables in the current scope', () => {
  const mixed = [it('variable', 'x'), it('module', 'a'), it('subgraph', 'g'), it('variable', 'x'), it('module', 'far', ['other'])];
  assert.equal(alignableCount(mixed, []), 3);
  assert.deepEqual(alignableSelection(mixed, []).map((x) => x.name), ['x', 'a', 'g']);
  assert.equal(alignableCount(null, []), 0);
  assert.equal(alignableCount([it('module', 'a')], []), 1);
});

test('align and distribute appear for variables too, with two/three minimums and read-only gating', () => {
  const two = [it('variable', 'x'), it('module', 'a')];
  const d2 = buildCanvasMenu(base({ selection: two }));
  assert.equal(aligns(d2).length, ALIGN_MODES.length);
  assert.equal(aligns(d2).length, 8);
  assert.equal(alignByMode(d2, 'left').disabled, false);
  assert.equal(alignByMode(d2, 'left').action, 'align');
  assert.equal(alignByMode(d2, 'left').data, 'left');
  assert.equal(alignByMode(d2, 'distribute-x').disabled, true);
  assert.match(alignByMode(d2, 'distribute-x').reason, /三个/);

  const three = [...two, it('subgraph', 'g')];
  const d3 = buildCanvasMenu(base({ selection: three }));
  assert.equal(alignByMode(d3, 'distribute-y').disabled, false);
  assert.equal(alignByMode(d3, 'left').grid, true);

  const locked = buildCanvasMenu(base({ selection: two, locked: true }));
  assert.equal(alignByMode(locked, 'left').disabled, true);
  assert.match(alignByMode(locked, 'left').reason, /只读/);

  const items = buildAlignItems(two, []);
  assert.equal(items.length, 8);
  assert.equal(items.filter((x) => !x.disabled).length, 6);
  const refused = buildAlignItems(two, [], '当前为只读');
  assert.equal(refused.every((x) => x.disabled && /只读/.test(x.reason)), true);
});

test('node menu exposes view and edit actions; locked views only allow viewing', () => {
  const t = it('module', 'm');
  const d = buildCanvasMenu(base({ menu: 'node', target: t, selection: [t] }));
  for (const a of ['copy', 'paste', 'delete', 'details', 'locate']) {
    assert.ok(actions(d).includes(a), a);
  }
  assert.equal(actions(d).includes('enter'), false);
  assert.equal(itemById(d, 'delete').disabled, false);
  assert.deepEqual(itemById(d, 'locate').data, t);

  const locked = buildCanvasMenu(base({ menu: 'node', target: t, selection: [t], locked: true }));
  assert.equal(itemById(locked, 'delete').disabled, true);
  assert.match(itemById(locked, 'delete').reason, /只读/);
  assert.equal(itemById(locked, 'copy').disabled, true);
  assert.match(itemById(locked, 'copy').reason, /只读/);
  assert.equal(itemById(locked, 'paste').disabled, true);
  assert.equal(itemById(locked, 'details').disabled, false);
  assert.equal(itemById(locked, 'locate').disabled, false);

  const busy = buildCanvasMenu(base({ menu: 'node', target: t, selection: [t], busy: true }));
  assert.equal(itemById(busy, 'delete').disabled, true);
  assert.match(itemById(busy, 'delete').reason, /正在处理/);
  assert.equal(itemById(busy, 'copy').disabled, true);

  const blocked = buildCanvasMenu(base({ menu: 'node', target: t, selection: [t], blocked: true }));
  assert.equal(itemById(blocked, 'delete').disabled, true);
  assert.match(itemById(blocked, 'details').reason, /手势或弹窗/);
});

test('subgraph menu leads with enter(name) and keeps node actions', () => {
  const t = it('subgraph', 'g');
  const d = buildCanvasMenu(base({ menu: 'subgraph', target: t, selection: [t] }));
  assert.equal(d.items[0].action, 'enter');
  assert.equal(d.items[0].data, 'g');
  assert.ok(actions(d).includes('copy'));
  assert.ok(actions(d).includes('paste'));
  assert.ok(actions(d).includes('delete'));
  assert.ok(actions(d).includes('details'));
  assert.ok(actions(d).includes('locate'));
});

test('subgraph menu adds view-only expand actions and gated release for the target only', () => {
  const t = it('subgraph', 'g');
  const asked = [];
  const releaseReason = (name) => { asked.push(name); return ''; };
  const d = buildCanvasMenu(base({ menu: 'subgraph', target: t, selection: [t], releaseReason }));
  assert.deepEqual(asked, ['g']);
  assert.equal(d.items[0].action, 'enter');
  assert.equal(itemById(d, 'enter').data, 'g');

  const toggle = itemById(d, 'toggle-subgraph');
  assert.equal(toggle.action, 'toggle-subgraph');
  assert.equal(toggle.label, '展开子图');
  assert.equal(toggle.data, 'g');
  assert.equal(toggle.disabled, false);

  const expand = itemById(d, 'expand-subtree');
  assert.equal(expand.action, 'expand-subtree');
  assert.equal(expand.label, '递归展开');
  assert.equal(expand.data, 'g');
  assert.equal(expand.disabled, false);

  const release = itemById(d, 'release-subgraph');
  assert.equal(release.action, 'release-subgraph');
  assert.equal(release.label, '释放到上一级');
  assert.equal(release.data, 'g');
  assert.equal(release.disabled, false);

  const expanded = buildCanvasMenu(base({
    menu: 'subgraph', target: t, selection: [t], path: ['outer'],
    expandedSubgraphs: new Set([JSON.stringify(['outer', 'g'])]),
  }));
  assert.equal(itemById(expanded, 'toggle-subgraph').label, '收起子图');
  assert.equal(itemById(expanded, 'toggle-subgraph').action, 'toggle-subgraph');
  assert.equal(itemById(expanded, 'toggle-subgraph').data, 'g');

  const anotherScope = buildCanvasMenu(base({
    menu: 'subgraph', target: t, selection: [t], path: ['outer'],
    expandedSubgraphs: new Set([JSON.stringify(['g'])]),
  }));
  assert.equal(itemById(anotherScope, 'toggle-subgraph').label, '展开子图');

  const locked = buildCanvasMenu(base({ menu: 'subgraph', target: t, selection: [t], locked: true }));
  assert.equal(itemById(locked, 'enter').disabled, false);
  assert.equal(itemById(locked, 'toggle-subgraph').disabled, false);
  assert.equal(itemById(locked, 'expand-subtree').disabled, false);
  assert.equal(itemById(locked, 'release-subgraph').disabled, true);
  assert.match(itemById(locked, 'release-subgraph').reason, /只读/);

  const busy = buildCanvasMenu(base({ menu: 'subgraph', target: t, selection: [t], busy: true }));
  assert.equal(itemById(busy, 'toggle-subgraph').disabled, true);
  assert.match(itemById(busy, 'toggle-subgraph').reason, /正在处理/);
  assert.equal(itemById(busy, 'expand-subtree').disabled, true);
  assert.equal(itemById(busy, 'release-subgraph').disabled, true);

  const blank = buildCanvasMenu(base({ selection: [t] }));
  for (const id of ['toggle-subgraph', 'expand-subtree', 'release-subgraph']) {
    assert.equal(itemById(blank, id), undefined, id);
  }
});

test('release reason explains the actual block for the target and only gates release', () => {
  const t = it('subgraph', 'g');
  const reason = '子图内有未保存草稿，暂不能释放';
  const d = buildCanvasMenu(base({
    menu: 'subgraph', target: t, selection: [it('subgraph', 'other'), t],
    releaseReason: (name) => (name === 'g' ? reason : '不该问其它子图'),
  }));
  const release = itemById(d, 'release-subgraph');
  assert.equal(release.disabled, true);
  assert.equal(release.reason, reason);
  assert.equal(itemById(d, 'toggle-subgraph').disabled, false);
  assert.equal(itemById(d, 'expand-subtree').disabled, false);

  const locked = buildCanvasMenu(base({
    menu: 'subgraph', target: t, selection: [t], locked: true, releaseReason: () => reason,
  }));
  assert.equal(itemById(locked, 'release-subgraph').disabled, true);
  assert.match(itemById(locked, 'release-subgraph').reason, /只读/);
  assert.match(itemById(locked, 'release-subgraph').reason, /草稿/);
  assert.equal(itemById(locked, 'toggle-subgraph').disabled, false);

  const thrower = buildCanvasMenu(base({
    menu: 'subgraph', target: t, selection: [t], releaseReason: () => { throw new Error('boom'); },
  }));
  assert.equal(itemById(thrower, 'release-subgraph').disabled, false);
  assert.equal(itemById(thrower, 'release-subgraph').reason, '');

  const asked = [];
  const node = buildCanvasMenu(base({
    menu: 'node', target: it('module', 'g'), selection: [it('module', 'g')],
    releaseReason: (name) => { asked.push(name); return '不该调用'; },
  }));
  assert.deepEqual(asked, []);
  for (const id of ['toggle-subgraph', 'expand-subtree', 'release-subgraph']) {
    assert.equal(itemById(node, id), undefined, id);
  }
});

test('variable menu supports edit/view/paste; multi-selection keeps align actions and enables batch delete with a count label', () => {
  const x = it('variable', 'x');
  const single = buildCanvasMenu(base({ menu: 'variable', target: x, selection: [x] }));
  assert.deepEqual(actions(single).sort(), ['copy', 'delete', 'details', 'locate', 'paste'].sort());
  assert.equal(actions(single).includes('enter'), false);
  assert.equal(aligns(single).length, 0);
  assert.equal(itemById(single, 'delete').label, '删除');
  assert.equal(itemById(single, 'delete').disabled, false);
  assert.deepEqual(itemById(single, 'locate').data, { path: [], kind: 'variable', name: 'x' });

  const a = it('module', 'a');
  const mixed = buildCanvasMenu(base({ menu: 'variable', target: x, selection: [a, x] }));
  assert.equal(aligns(mixed).length, 8);
  assert.equal(alignByMode(mixed, 'left').disabled, false);
  const mixedDelete = itemById(mixed, 'delete');
  assert.equal(mixedDelete.action, 'delete');
  assert.equal(mixedDelete.disabled, false);
  assert.equal(mixedDelete.reason, '');
  assert.match(mixedDelete.label, /删除选中/);
  assert.match(mixedDelete.label, /2/);
  assert.equal(alignByMode(mixed, 'distribute-y').disabled, true);

  const nodeMixed = buildCanvasMenu(base({ menu: 'node', target: a, selection: [a, x] }));
  assert.equal(aligns(nodeMixed).length, 8);
  const nodeDelete = itemById(nodeMixed, 'delete');
  assert.equal(nodeDelete.disabled, false);
  assert.equal(nodeDelete.reason, '');
  assert.match(nodeDelete.label, /删除选中/);
  assert.match(nodeDelete.label, /2/);

  const lockedMixed = buildCanvasMenu(base({ menu: 'node', target: a, selection: [a, x], locked: true }));
  assert.equal(itemById(lockedMixed, 'delete').disabled, true);
  assert.match(itemById(lockedMixed, 'delete').reason, /只读/);
  const busyMixed = buildCanvasMenu(base({ menu: 'node', target: a, selection: [a, x], busy: true }));
  assert.equal(itemById(busyMixed, 'delete').disabled, true);
  assert.match(itemById(busyMixed, 'delete').reason, /正在处理/);
});

test('delete entry is unavailable with an empty selection and explains why', () => {
  const d = buildCanvasMenu(base({ menu: 'node', target: null, selection: [] }));
  const del = itemById(d, 'delete');
  assert.equal(del.disabled, true);
  assert.match(del.reason, /没有可删除/);
  assert.equal(del.label, '删除');
});

test('input port menu offers remove/reconnect/source with read-only and empty explanations', () => {
  const port = { module: 'm', kind: 'inputs', index: 0 };
  const d = buildCanvasMenu(base({ menu: 'port', port, portVariable: 'x' }));
  assert.match(d.title, /输入端口 1/);
  assert.match(d.title, /x/);
  const remove = itemById(d, 'port-remove');
  assert.equal(remove.action, 'remove-port');
  assert.deepEqual(remove.data, port);
  assert.equal(remove.disabled, false);
  const connect = itemById(d, 'port-connect');
  assert.equal(connect.action, 'connect');
  assert.equal(connect.disabled, true);
  assert.match(connect.reason, /先在画布点选/);
  const source = itemById(d, 'port-source');
  assert.equal(source.action, 'locate');
  assert.deepEqual(source.data, { path: [], kind: 'variable', name: 'x' });

  const picked = buildCanvasMenu(base({ menu: 'port', port, portVariable: 'x', selectedVariableName: 'y' }));
  assert.equal(itemById(picked, 'port-connect').disabled, false);
  assert.match(itemById(picked, 'port-connect').label, /「y」/);
  assert.equal(itemById(picked, 'port-connect').data, port);

  const same = buildCanvasMenu(base({ menu: 'port', port, portVariable: 'x', selectedVariableName: 'x' }));
  assert.equal(itemById(same, 'port-connect').disabled, true);
  assert.match(itemById(same, 'port-connect').reason, /已连接/);

  const locked = buildCanvasMenu(base({ menu: 'port', port, portVariable: 'x', selectedVariableName: 'y', locked: true }));
  assert.equal(itemById(locked, 'port-remove').disabled, true);
  assert.match(itemById(locked, 'port-remove').reason, /只读/);
  assert.equal(itemById(locked, 'port-connect').disabled, true);
  assert.match(itemById(locked, 'port-connect').reason, /只读/);
  assert.equal(itemById(locked, 'port-source').disabled, false);
  assert.match(locked.note, /只读/);

  const empty = buildCanvasMenu(base({ menu: 'port', port, portVariable: '' }));
  assert.equal(itemById(empty, 'port-remove').disabled, true);
  assert.match(itemById(empty, 'port-remove').reason, /没有可移除/);
  assert.equal(itemById(empty, 'port-source').disabled, true);

  const multi = buildCanvasMenu(base({ menu: 'port', port, portVariable: 'x', selection: [it('module', 'm'), it('variable', 'y')] }));
  assert.equal(itemById(multi, 'port-connect').disabled, true);
  assert.match(itemById(multi, 'port-connect').reason, /只能选中一个变量/);
});

test('output port menu has no variable source item and labels the direction', () => {
  const port = { module: 'm', kind: 'outputs', index: 0 };
  const d = buildCanvasMenu(base({ menu: 'port', port, portVariable: 'y' }));
  assert.match(d.title, /输出端口 1/);
  assert.equal(itemById(d, 'port-source'), undefined);
  assert.ok(actions(d).includes('remove-port'));
  assert.ok(actions(d).includes('connect'));
});

test('resolvePortVariable reads the current scope and is defensive on bad refs', () => {
  const doc = emptyDoc();
  addVariable(doc, [], 'x', { dtype: 'float32' });
  addModule(doc, [], 'm', 'op', ['x'], [], {});
  assert.equal(resolvePortVariable(doc, [], { module: 'm', kind: 'inputs', index: 0 }), 'x');
  assert.equal(resolvePortVariable(doc, [], { module: 'nope', kind: 'inputs', index: 0 }), '');
  assert.equal(resolvePortVariable(doc, [], { module: 'm', kind: 'inputs', index: 9 }), '');
  assert.equal(resolvePortVariable(doc, [], { module: 'm', kind: 'outputs', index: 0 }), '');
  assert.equal(resolvePortVariable(null, [], { module: 'm', kind: 'inputs', index: 0 }), '');
});

test('selectedVariableForPort mirrors the app sole-variable guard', () => {
  const doc = emptyDoc();
  addVariable(doc, [], 'x', { dtype: 'float32' });
  addModule(doc, [], 'm', 'op', ['x'], [], {});
  const x = { kind: 'variable', name: 'x', path: [] };
  assert.equal(selectedVariableForPort(doc, [], [x]), 'x');
  assert.equal(selectedVariableForPort(doc, [], [x, it('module', 'm')]), '');
  assert.equal(selectedVariableForPort(doc, [], [it('module', 'm')]), '');
  assert.equal(selectedVariableForPort(doc, ['inside'], [x]), '');
  assert.equal(selectedVariableForPort(doc, [], [it('variable', 'missing')]), '');
  assert.equal(selectedVariableForPort(null, [], [x]), '');
});

// --- minimal DOM harness for the factory wiring tests (no external deps). ---
class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles !== false;
    this.cancelable = true;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.immediateStopped = false;
    this.target = null;
    this.currentTarget = null;
    this.clientX = 0;
    this.clientY = 0;
    Object.assign(this, init);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
  stopImmediatePropagation() { this.propagationStopped = true; this.immediateStopped = true; }
}

class FakeTarget {
  constructor() { this._listeners = new Map(); }
  addEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push({ fn, capture });
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    this._listeners.set(type, list.filter((entry) => entry.fn !== fn));
  }
  invoke(type, event, capture) {
    const list = this._listeners.get(type) || [];
    for (const entry of [...list]) {
      if (entry.capture !== capture) continue;
      event.currentTarget = this;
      entry.fn.call(this, event);
      if (event.immediateStopped || event.propagationStopped) break;
    }
  }
}


class FakeElement extends FakeTarget {
  constructor(tag, doc) {
    super();
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.parentElement = null;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this._text = '';
    this.className = '';
    this.id = '';
    this.type = '';
    this.title = '';
    this.hidden = false;
    this.disabled = false;
    this.tabIndex = 0;
    this.isConnected = true;
    this.offsetWidth = 0;
    this.offsetHeight = 0;
    this._rect = { left: 0, top: 0, width: 0, height: 0 };
  }
  get textContent() { return this._text; }
  set textContent(value) {
    this._text = String(value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }
  appendChild(child) {
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  setAttribute(name, value) {
    const v = String(value);
    this.attributes.set(name, v);
    if (name === 'id') this.id = v;
    else if (name === 'class') this.className = v;
    else if (name === 'hidden') this.hidden = true;
    else if (name === 'disabled') this.disabled = true;
    else if (name === 'tabindex') this.tabIndex = Number(v);
    else if (name.indexOf('data-') === 0) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[key] = v;
    }
  }

  getAttribute(name) {
    if (name === 'class') return this.className || null;
    if (name === 'id') return this.id || null;
    if (name === 'disabled') return this.disabled ? '' : null;
    if (name === 'hidden') return this.hidden ? '' : null;
    if (name.indexOf('data-') === 0) {
      const key = name.slice(5).replace(/-([a-z])/g, function (_, ch) { return ch.toUpperCase(); });
      if (Object.prototype.hasOwnProperty.call(this.dataset, key)) return String(this.dataset[key]);
    }
    const v = this.attributes.get(name);
    return v === undefined ? null : v;
  }  getBoundingClientRect() { return this._rect; }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  click() { return dispatchFake(this, new FakeEvent('click', { bubbles: true })); }
  dispatchEvent(event) { return dispatchFake(this, event); }
}


function matchesSelector(el, selector) {
  if (!el || !selector) return false;
  for (const raw of String(selector).split(',')) {
    if (matchesCompound(el, raw.trim())) return true;
  }
  return false;
}

function matchesCompound(el, selector) {
  if (!selector || !el || el.nodeType !== 1) return false;
  let s = selector;
  const attrs = [];
  s = s.replace(/\[([^\]]+)\]/g, function (_, inner) { attrs.push(inner); return ''; });
  let id = null;
  s = s.replace(/#([\w-]+)/g, function (_, value) { id = value; return ''; });
  const classes = [];
  s = s.replace(/\.([\w-]+)/g, function (_, value) { classes.push(value); return ''; });
  const tag = s.trim();
  if (tag && tag.toLowerCase() !== el.tagName.toLowerCase()) return false;
  if (id !== null && el.id !== id) return false;
  const own = String(el.className || '').split(/\s+/).filter(Boolean);
  for (const c of classes) { if (own.indexOf(c) < 0) return false; }
  for (const raw of attrs) {
    const eq = raw.indexOf('=');
    const name = eq < 0 ? raw : raw.slice(0, eq);
    const wanted = eq < 0 ? null : raw.slice(eq + 1).replace(/^["']|["']$/g, '');
    const actual = el.getAttribute(name);
    if (wanted === null) { if (actual === null) return false; }
    else if (actual !== wanted) return false;
  }
  return true;
}


class FakeWindow extends FakeTarget {
  constructor(doc) {
    super();
    this.document = doc;
    this.innerWidth = 800;
    this.innerHeight = 600;
  }
}

class FakeDocument extends FakeTarget {
  constructor() {
    super();
    this.nodeType = 9;
    this.defaultView = null;
    this.body = new FakeElement('body', this);
    this.body.parentNode = this;
    this.activeElement = this.body;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  getElementById(id) {
    let found = null;
    function visit(node) {
      if (found || !node) return;
      if (node.id === id) { found = node; return; }
      const kids = node.children || [];
      for (const child of kids) visit(child);
    }
    visit(this.body);
    return found;
  }
}

function dispatchFake(target, event) {
  const doc = target.ownerDocument || (target.nodeType === 9 ? target : null);
  const path = [];
  let cur = target;
  while (cur) {
    path.push(cur);
    if (cur === doc) break;
    if (cur.parentNode) { cur = cur.parentNode; continue; }
    if (doc && cur !== doc) { cur = doc; continue; }
    break;
  }
  if (doc && doc.defaultView && path[path.length - 1] === doc) path.push(doc.defaultView);
  event.target = target;
  for (let i = path.length - 1; i > 0; i -= 1) {
    if (path[i] === target) continue;
    path[i].invoke(event.type, event, true);
    if (event.propagationStopped || event.immediateStopped) break;
  }
  if (!event.propagationStopped && !event.immediateStopped) {
    target.invoke(event.type, event, true);
  }
  if (!event.propagationStopped && !event.immediateStopped) {
    target.invoke(event.type, event, false);
  }
  if (!event.propagationStopped && !event.immediateStopped) {
    for (let i = 1; i < path.length; i += 1) {
      path[i].invoke(event.type, event, false);
      if (event.propagationStopped || event.immediateStopped) break;
    }
  }
  return !event.defaultPrevented;
}

function makeEnv(over = {}) {
  const doc = new FakeDocument();
  const win = new FakeWindow(doc);
  doc.defaultView = win;
  const toolbar = doc.createElement('div');
  toolbar.className = 'toolbar';
  doc.body.appendChild(toolbar);
  const trigger = doc.createElement('button');
  trigger.id = 'align-toggle';
  trigger.setAttribute('id', 'align-toggle');
  trigger.type = 'button';
  trigger.disabled = true;
  trigger.setAttribute('aria-expanded', 'false');
  trigger._rect = { left: 340, top: 8, width: 56, height: 32 };
  toolbar.appendChild(trigger);
  const area = doc.createElement('div');
  area.id = 'canvas-area';
  area.setAttribute('id', 'canvas-area');
  area._rect = { left: 0, top: 60, width: 800, height: 600 };
  doc.body.appendChild(area);
  const canvas = doc.createElement('div');
  canvas.id = 'canvas';
  area.appendChild(canvas);
  const svg = doc.createElement('svg');
  svg.className = 'graph';
  canvas.appendChild(svg);
  const model = emptyDoc();
  addVariable(model, [], 'x', { dtype: 'float32' });
  addModule(model, [], 'm', 'op', ['x'], [], {});
  const ctx = {
    doc: model, path: [], layout: null, selection: [], positions: null, edgeStyles: null,
    drafts: new Set(), bindings: null, shapes: {}, view: { zoom: 1 },
    expandedSubgraphs: new Set(), releaseReason: () => '',
    selectedEdge: null, busy: false, locked: false, blocked: false, canPaste: true,
    ...over,
  };
  const calls = [];
  const notes = [];
  const act = (action, data) => {
    calls.push({ action, data });
    if (action === 'select') ctx.selection = data ? [data] : [];
  };
  const api = { svg, canvas, point: () => ({ x: 0, y: 0 }), context: () => ctx, notify: (msg) => notes.push(msg), act };
  const menu = createCanvasMenu(api);
  return { doc, win, toolbar, trigger, area, canvas, svg, ctx, calls, notes, menu, api };
}

function addNodeEl(env, kind, name, parent = env.svg) {
  const el = env.doc.createElement('g');
  const isSub = kind === 'subgraph';
  el.className = isSub ? 'node subgraph' : 'node module';
  el.setAttribute('data-kind', isSub ? 'subgraph' : 'module');
  el.setAttribute('data-name', name);
  const child = env.doc.createElement('text');
  el.appendChild(child);
  parent.appendChild(el);
  return { el, child };
}

function addVariableEl(env, name) {
  const el = env.doc.createElement('g');
  el.className = 'variable';
  el.setAttribute('data-kind', 'variable');
  el.setAttribute('data-name', name);
  const child = env.doc.createElement('text');
  el.appendChild(child);
  env.svg.appendChild(el);
  return { el, child };
}

function menuRoot(env) {
  return env.area.children.find(function (node) { return node.className === 'cm-menu'; });
}

function popoverRoot(env) {
  return env.area.children.find(function (node) { return node.id === 'align-popover'; });
}

function buttonsUnder(root) {
  const out = [];
  function visit(node) {
    if (!node) return;
    if (String(node.tagName).toUpperCase() === 'BUTTON') out.push(node);
    for (const child of node.children || []) visit(child);
  }
  visit(root);
  return out;
}

function menuButton(env, id) {
  const root = menuRoot(env);
  if (!root) return undefined;
  return buttonsUnder(root).find(function (b) { return b.dataset.cmId === id; });
}

function fireContext(target, clientX = 200, clientY = 260) {
  const event = new FakeEvent('contextmenu', { clientX, clientY, bubbles: true });
  dispatchFake(target, event);
  return event;
}

function firePointer(target, type = 'pointerdown', capture = true) {
  const event = new FakeEvent(type, { bubbles: true });
  dispatchFake(target, event);
  return event;
}

function fireKey(target, key) {
  const event = new FakeEvent('keydown', { key, bubbles: true });
  dispatchFake(target, event);
  return event;
}

function clickEl(target) {
  const event = new FakeEvent('click', { bubbles: true });
  dispatchFake(target, event);
  return event;
}

test('factory right-clicks an unselected node, selects it, opens a menu and dispatches act', () => {
  const env = makeEnv();
  const n = addNodeEl(env, 'module', 'a');
  const ev = fireContext(n.child, 240, 300);
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(env.calls[0], { action: 'select', data: { path: [], kind: 'module', name: 'a' } });
  assert.deepEqual(env.ctx.selection, [{ path: [], kind: 'module', name: 'a' }]);
  const root = menuRoot(env);
  assert.ok(root);
  assert.equal(root.hidden, false);
  assert.equal(root.getAttribute('role'), 'menu');
  assert.equal(env.doc.activeElement, root);
  const copy = menuButton(env, 'copy');
  assert.ok(copy);
  clickEl(copy);
  assert.equal(root.hidden, true);
  assert.deepEqual(env.calls[1], { action: 'copy', data: undefined });
  assert.equal(env.menu.close(), false);
});

function alignOption(env, mode) {
  const root = menuRoot(env);
  if (!root) return undefined;
  return buttonsUnder(root).find(function (b) { return b.dataset.alignMode === mode; });
}

function popButton(env, mode) {
  const root = popoverRoot(env);
  if (!root) return undefined;
  return buttonsUnder(root).find(function (b) { return b.dataset.alignMode === mode; });
}

function noteText(env) {
  const root = menuRoot(env);
  if (!root) return '';
  const note = root.children.find(function (n) { return n.className === 'cm-note'; });
  return note ? note.textContent : '';
}

test('right-click on a selected variable in a multi-selection keeps the selection and enables batch delete with a count label', () => {
  const env = makeEnv();
  const xv = addVariableEl(env, 'x');
  addNodeEl(env, 'module', 'b');
  env.ctx.selection = [{ path: [], kind: 'module', name: 'b' }, { path: [], kind: 'variable', name: 'x' }];
  const ev = fireContext(xv.child, 220, 280);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(env.calls.length, 0);
  const root = menuRoot(env);
  assert.ok(root);
  const del = menuButton(env, 'delete');
  assert.equal(del.disabled, false);
  assert.equal(del.title, '');
  assert.match(del.children[0].textContent, /删除选中/);
  assert.match(del.children[0].textContent, /2/);
  const dist = alignOption(env, 'distribute-x');
  assert.equal(dist.disabled, true);
  assert.match(dist.title, /三个/);
  const left = alignOption(env, 'left');
  assert.equal(left.disabled, false);
  clickEl(left);
  assert.deepEqual(env.calls, [{ action: 'align', data: 'left' }]);
  assert.equal(root.hidden, true);
});

test('multi-selection delete cancels on Escape, dispatches the unified delete action, and outside right-click narrows to one target', () => {
  const env = makeEnv();
  const an = addNodeEl(env, 'module', 'a');
  addNodeEl(env, 'module', 'b');
  const xv = addVariableEl(env, 'x');
  env.ctx.selection = [{ path: [], kind: 'module', name: 'b' }, { path: [], kind: 'variable', name: 'x' }];

  // Right-click inside the current selection keeps all members and opens the batch menu.
  fireContext(xv.child, 220, 280);
  let root = menuRoot(env);
  assert.equal(root.hidden, false);
  let del = menuButton(env, 'delete');
  assert.equal(del.disabled, false);
  assert.match(del.children[0].textContent, /删除选中/);

  // Escape cancels: the menu closes and no action is dispatched.
  const esc = fireKey(env.doc, 'Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(root.hidden, true);
  assert.deepEqual(env.calls, []);

  // Reopen and click delete: one unified delete dispatch closes the menu.
  fireContext(xv.child, 220, 280);
  root = menuRoot(env);
  del = menuButton(env, 'delete');
  clickEl(del);
  assert.equal(root.hidden, true);
  assert.deepEqual(env.calls, [{ action: 'delete', data: undefined }]);

  // Right-click outside the multi-selection selects only that node and narrows
  // the menu to a single-target delete without a count label.
  fireContext(an.child, 120, 160);
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'select', data: { path: [], kind: 'module', name: 'a' } });
  assert.deepEqual(env.ctx.selection, [{ path: [], kind: 'module', name: 'a' }]);
  root = menuRoot(env);
  del = menuButton(env, 'delete');
  assert.equal(del.disabled, false);
  assert.equal(del.children[0].textContent, '删除');
  clickEl(del);
  assert.equal(root.hidden, true);
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'delete', data: undefined });
});

test('locked node menu explains read-only state and disables mutations while view actions stay usable', () => {
  const env = makeEnv({ locked: true });
  const n = addNodeEl(env, 'module', 'a');
  fireContext(n.child, 180, 220);
  const root = menuRoot(env);
  assert.ok(root);
  assert.match(noteText(env), /只读/);
  const del = menuButton(env, 'delete');
  assert.equal(del.disabled, true);
  assert.match(del.title, /只读/);
  const reason = del.children.find(function (c) { return c.className === 'cm-item-reason'; });
  assert.ok(reason);
  assert.match(reason.textContent, /只读/);
  assert.equal(menuButton(env, 'copy').disabled, true);
  assert.equal(menuButton(env, 'details').disabled, false);
  clickEl(menuButton(env, 'copy'));
  assert.equal(root.hidden, false);
  assert.deepEqual(env.calls.map(function (c) { return c.action; }), ['select']);
  clickEl(menuButton(env, 'details'));
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'details', data: undefined });
  assert.equal(root.hidden, true);
});

test('contextmenu guard leaves ports, edges, sockets and boundary dots to their owners', () => {
  const env = makeEnv();
  const cases = ['port-hit', 'port-add', 'edge-hit', 'edge', 'edge-arrow', 'subgraph-port', 'wire-handle-hit', 'wire-handle', 'edge-menu', 'edge-toolbar'];
  for (const cls of cases) {
    const el = env.doc.createElement('g');
    el.className = cls;
    env.svg.appendChild(el);
    const ev = fireContext(el, 100, 120);
    assert.equal(ev.defaultPrevented, false, cls);
    assert.equal(env.calls.length, 0, cls);
  }
  const xv = addVariableEl(env, 'x');
  const socket = env.doc.createElement('circle');
  socket.className = 'wire-handle-hit';
  xv.el.appendChild(socket);
  assert.equal(fireContext(socket, 110, 130).defaultPrevented, false);
  assert.equal(env.calls.length, 0);
  assert.equal(menuRoot(env), undefined);
  const n = addNodeEl(env, 'module', 'a');
  const pre = new FakeEvent('contextmenu', { clientX: 10, clientY: 20, defaultPrevented: true, bubbles: true });
  dispatchFake(n.child, pre);
  assert.equal(env.calls.length, 0);
  assert.equal(menuRoot(env), undefined);
});

test('blank canvas menu exposes paste/arrange/view with clipboard gating and acts on click', () => {
  const env = makeEnv({ canPaste: false });
  const ev = fireContext(env.svg, 180, 240);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(env.calls.length, 0);
  const root = menuRoot(env);
  assert.ok(root);
  const paste = menuButton(env, 'paste');
  assert.equal(paste.disabled, true);
  assert.match(paste.title, /剪贴板/);
  assert.equal(alignOption(env, 'left'), undefined);
  clickEl(paste);
  assert.equal(env.calls.length, 0);
  clickEl(menuButton(env, 'fit'));
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'fit', data: undefined });
  assert.equal(root.hidden, true);

  env.ctx.canPaste = true;
  fireContext(env.svg, 180, 240);
  assert.equal(menuButton(env, 'paste').disabled, false);
  clickEl(menuButton(env, 'paste'));
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'paste', data: undefined });

  fireContext(env.svg, 180, 240);
  clickEl(menuButton(env, 'arrange'));
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'arrange', data: undefined });
});

test('outside presses close, inside presses stay, Escape closes first and render syncs busy', () => {
  const env = makeEnv();
  const n = addNodeEl(env, 'module', 'a');
  fireContext(n.child, 200, 260);
  let root = menuRoot(env);
  assert.ok(root);
  assert.equal(env.doc.activeElement, root);
  let winKeys = 0;
  env.win.addEventListener('keydown', function () { winKeys += 1; });
  firePointer(root, 'pointerdown');
  assert.equal(root.hidden, false);
  const esc = fireKey(env.doc, 'Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(esc.propagationStopped, true);
  assert.equal(root.hidden, true);
  assert.equal(winKeys, 0);
  assert.equal(env.doc.activeElement, env.doc.body);
  assert.equal(env.menu.close(), false);

  fireContext(n.child, 200, 260);
  assert.equal(root.hidden, false);
  firePointer(env.svg, 'pointerdown');
  assert.equal(root.hidden, true);
  assert.equal(env.menu.close(), false);

  fireContext(n.child, 200, 260);
  clickEl(env.svg);
  assert.equal(root.hidden, true);

  fireContext(n.child, 200, 260);
  env.ctx.locked = true;
  env.menu.render();
  assert.equal(root.hidden, false);
  assert.equal(menuButton(env, 'delete').disabled, true);
  env.ctx.locked = false;
  env.menu.render();
  assert.equal(root.hidden, false);
  assert.equal(menuButton(env, 'delete').disabled, false);
  env.ctx.busy = true;
  env.menu.render();
  assert.equal(root.hidden, true);
  env.ctx.busy = false;
  env.menu.render();
  assert.equal(root.hidden, true);

  fireContext(n.child, 200, 260);
  assert.equal(root.hidden, false);
  assert.equal(env.menu.close(), true);
  assert.equal(root.hidden, true);
  assert.equal(env.menu.close(), false);
});

test('openPort builds a port menu, clamps near edges and dispatches remove/connect/source', () => {
  const env = makeEnv();
  const port = { module: 'm', kind: 'inputs', index: 0 };
  const at = (x, y) => new FakeEvent('contextmenu', { clientX: x, clientY: y, bubbles: true });
  env.menu.openPort(at(300, 320), port);
  let root = menuRoot(env);
  assert.ok(root);
  assert.equal(root.hidden, false);
  const title = root.children.find(function (c) { return c.className === 'cm-title'; });
  assert.match(title.textContent, /输入端口 1/);
  assert.match(title.textContent, /x/);
  const remove = menuButton(env, 'port-remove');
  assert.equal(remove.disabled, false);
  assert.equal(menuButton(env, 'port-connect').disabled, true);
  assert.equal(menuButton(env, 'port-source').disabled, false);
  clickEl(remove);
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'remove-port', data: port });
  assert.equal(root.hidden, true);

  env.menu.openPort(at(790, 650), port);
  root = menuRoot(env);
  assert.equal(root.style.left, '586px');
  assert.equal(root.style.top, '434px');
  fireKey(env.doc, 'Escape');

  addVariable(env.ctx.doc, [], 'y', { dtype: 'float32' });
  env.ctx.selection = [{ path: [], kind: 'variable', name: 'y' }];
  env.menu.openPort(at(300, 320), port);
  root = menuRoot(env);
  const connect = menuButton(env, 'port-connect');
  assert.equal(connect.disabled, false);
  assert.match(connect.children[0].textContent, /「y」/);
  clickEl(connect);
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'connect', data: port });
  assert.equal(root.hidden, true);

  env.ctx.selection = [{ path: [], kind: 'module', name: 'm' }, { path: [], kind: 'variable', name: 'x' }];
  env.menu.openPort(at(300, 320), port);
  assert.equal(menuButton(env, 'port-connect').disabled, true);
  fireKey(env.doc, 'Escape');

  env.ctx.locked = true;
  env.ctx.selection = [];
  env.menu.openPort(at(300, 320), port);
  root = menuRoot(env);
  assert.match(noteText(env), /只读/);
  assert.equal(menuButton(env, 'port-remove').disabled, true);
  assert.match(menuButton(env, 'port-remove').title, /只读/);
  assert.equal(menuButton(env, 'port-connect').disabled, true);
  const source = menuButton(env, 'port-source');
  assert.equal(source.disabled, false);
  clickEl(source);
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'locate', data: { path: [], kind: 'variable', name: 'x' } });
  assert.equal(root.hidden, true);

  env.ctx.locked = false;
  env.menu.openPort(at(300, 320), { module: 'm', kind: 'outputs', index: 0 });
  assert.equal(menuButton(env, 'port-source'), undefined);
  assert.ok(menuButton(env, 'port-remove'));
  assert.equal(menuButton(env, 'port-remove').disabled, true);
  fireKey(env.doc, 'Escape');
});

test('subgraph right-click leads with enter and dispatches enter(name)', () => {
  const env = makeEnv();
  const g = addNodeEl(env, 'subgraph', 'g');
  fireContext(g.child, 150, 180);
  assert.deepEqual(env.calls[0], { action: 'select', data: { path: [], kind: 'subgraph', name: 'g' } });
  const root = menuRoot(env);
  const buttons = buttonsUnder(root);
  assert.equal(buttons[0].dataset.cmId, 'enter');
  clickEl(buttons[0]);
  assert.deepEqual(env.calls[1], { action: 'enter', data: 'g' });
  assert.equal(root.hidden, true);
});

test('alignment trigger opens a compact popover only for an eligible mixed selection and applies a mode', () => {
  const env = makeEnv();
  const t = env.trigger;
  assert.equal(t.disabled, true);
  env.ctx.selection = [{ path: [], kind: 'module', name: 'm' }, { path: [], kind: 'variable', name: 'x' }];
  env.menu.render();
  assert.equal(t.disabled, false);
  assert.match(t.title, /对齐与分布/);
  t.focus();
  clickEl(t);
  const pop = popoverRoot(env);
  assert.ok(pop);
  assert.equal(pop.hidden, false);
  assert.equal(t.getAttribute('aria-expanded'), 'true');
  assert.equal(pop.getAttribute('role'), 'menu');
  const opts = buttonsUnder(pop);
  assert.equal(opts.length, 8);
  assert.equal(popButton(env, 'left').disabled, false);
  const dist = popButton(env, 'distribute-x');
  assert.equal(dist.disabled, true);
  assert.match(dist.title, /三个/);
  assert.equal(env.doc.activeElement, popButton(env, 'left'));
  clickEl(popButton(env, 'left'));
  assert.deepEqual(env.calls, [{ action: 'align', data: 'left' }]);
  assert.equal(pop.hidden, true);
  assert.equal(t.getAttribute('aria-expanded'), 'false');
});

test('alignment popover closes on Escape, trigger toggle or an ineligible render; locked/busy explain', () => {
  const env = makeEnv();
  const t = env.trigger;
  env.ctx.selection = [{ path: [], kind: 'module', name: 'm' }, { path: [], kind: 'variable', name: 'x' }];
  env.menu.render();
  t.focus();
  clickEl(t);
  const pop = popoverRoot(env);
  assert.equal(pop.hidden, false);
  assert.equal(env.doc.activeElement, popButton(env, 'left'));
  const esc = fireKey(env.doc, 'Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(pop.hidden, true);
  assert.equal(t.getAttribute('aria-expanded'), 'false');
  assert.equal(env.doc.activeElement, t);

  t.focus();
  clickEl(t);
  assert.equal(pop.hidden, false);
  clickEl(t);
  assert.equal(pop.hidden, true);
  assert.equal(t.getAttribute('aria-expanded'), 'false');

  t.focus();
  clickEl(t);
  assert.equal(pop.hidden, false);
  env.ctx.selection = [{ path: [], kind: 'module', name: 'm' }];
  env.menu.render();
  assert.equal(pop.hidden, true);
  assert.equal(t.disabled, true);

  env.ctx.selection = [{ path: [], kind: 'module', name: 'm' }, { path: [], kind: 'variable', name: 'x' }];
  env.ctx.locked = true;
  env.menu.render();
  assert.equal(t.disabled, true);
  assert.match(t.title, /只读/);
  t.focus();
  clickEl(t);
  assert.equal(pop.hidden, true);
  assert.match(env.notes[env.notes.length - 1], /只读/);

  env.ctx.locked = false;
  env.ctx.busy = true;
  env.menu.render();
  assert.equal(t.disabled, true);
  assert.match(t.title, /正在处理/);
  clickEl(t);
  assert.equal(pop.hidden, true);
  assert.match(env.notes[env.notes.length - 1], /正在处理/);
});

test('render refreshes an open menu for clipboard and lock changes, and closes when the target loses selection', () => {
  const env = makeEnv({ canPaste: false });
  const n = addNodeEl(env, 'module', 'a');
  fireContext(n.child, 200, 260);
  const root = menuRoot(env);
  assert.equal(menuButton(env, 'paste').disabled, true);
  env.ctx.canPaste = true;
  env.menu.render();
  assert.equal(root.hidden, false);
  assert.equal(menuButton(env, 'paste').disabled, false);
  env.ctx.locked = true;
  env.menu.render();
  assert.equal(root.hidden, false);
  assert.equal(menuButton(env, 'delete').disabled, true);
  assert.equal(menuButton(env, 'copy').disabled, true);
  env.ctx.locked = false;
  env.ctx.selection = [];
  env.menu.render();
  assert.equal(root.hidden, true);
  env.menu.render();
  assert.equal(root.hidden, true);
});

test('arrow keys move focus inside an open menu and Home/End wrap to edges', () => {
  const env = makeEnv();
  const n = addNodeEl(env, 'module', 'a');
  fireContext(n.child, 200, 260);
  const root = menuRoot(env);
  assert.equal(env.doc.activeElement, root);
  fireKey(env.doc, 'ArrowDown');
  assert.equal(env.doc.activeElement.dataset.cmId, 'copy');
  fireKey(env.doc, 'ArrowDown');
  assert.equal(env.doc.activeElement.dataset.cmId, 'paste');
  fireKey(env.doc, 'ArrowUp');
  assert.equal(env.doc.activeElement.dataset.cmId, 'copy');
  fireKey(env.doc, 'End');
  assert.equal(env.doc.activeElement.dataset.cmId, 'locate');
  fireKey(env.doc, 'Home');
  assert.equal(env.doc.activeElement.dataset.cmId, 'copy');
  const esc = fireKey(env.doc, 'Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(root.hidden, true);
});

test('subgraph menu dispatches expand and release actions with the target name and refreshes from context', () => {
  const env = makeEnv();
  env.ctx.expandedSubgraphs = new Set([JSON.stringify(['g'])]);
  let release = '';
  const releaseNames = [];
  env.ctx.releaseReason = (name) => { releaseNames.push(name); return release; };
  const g = addNodeEl(env, 'subgraph', 'g');
  fireContext(g.child, 150, 180);
  const root = menuRoot(env);
  assert.equal(root.hidden, false);
  assert.equal(menuButton(env, 'enter').disabled, false);
  assert.equal(menuButton(env, 'toggle-subgraph').children[0].textContent, '收起子图');
  assert.equal(menuButton(env, 'expand-subtree').disabled, false);
  assert.equal(menuButton(env, 'release-subgraph').disabled, false);

  clickEl(menuButton(env, 'toggle-subgraph'));
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'toggle-subgraph', data: 'g' });
  assert.equal(root.hidden, true);

  fireContext(g.child, 150, 180);
  clickEl(menuButton(env, 'expand-subtree'));
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'expand-subtree', data: 'g' });
  assert.equal(root.hidden, true);

  fireContext(g.child, 150, 180);
  clickEl(menuButton(env, 'release-subgraph'));
  assert.deepEqual(env.calls[env.calls.length - 1], { action: 'release-subgraph', data: 'g' });
  assert.equal(typeof env.calls[env.calls.length - 1].data, 'string');
  assert.equal(root.hidden, true);

  fireContext(g.child, 150, 180);
  env.ctx.expandedSubgraphs.delete(JSON.stringify(['g']));
  env.menu.render();
  assert.equal(root.hidden, false);
  assert.equal(menuButton(env, 'toggle-subgraph').children[0].textContent, '展开子图');
  release = '嵌套子图不支持在这里释放';
  env.menu.render();
  const blocked = menuButton(env, 'release-subgraph');
  assert.equal(blocked.disabled, true);
  assert.match(blocked.title, /嵌套子图不支持在这里释放/);
  const before = env.calls.length;
  clickEl(blocked);
  assert.equal(env.calls.length, before);
  assert.equal(root.hidden, false);

  env.ctx.locked = true;
  env.menu.render();
  assert.equal(root.hidden, false);
  assert.equal(menuButton(env, 'toggle-subgraph').disabled, false);
  assert.equal(menuButton(env, 'expand-subtree').disabled, false);
  assert.equal(menuButton(env, 'enter').disabled, false);
  const lockedRelease = menuButton(env, 'release-subgraph');
  assert.equal(lockedRelease.disabled, true);
  assert.match(lockedRelease.title, /只读/);
  assert.match(lockedRelease.title, /嵌套子图/);
  assert.ok(releaseNames.every((name) => name === 'g'));
  assert.ok(releaseNames.length >= 3);
  fireKey(env.doc, 'Escape');
  assert.equal(root.hidden, true);
});

test('a delayed scroll from the selection reveal at the open position keeps the fresh menu open; a moved scroll closes it', async () => {
  const env = makeEnv();
  env.canvas.scrollLeft = 22;
  env.canvas.scrollTop = 0;
  let selectionValue = [];
  let lateScroll = null;
  Object.defineProperty(env.ctx, 'selection', {
    configurable: true,
    get: () => selectionValue,
    set: (value) => {
      selectionValue = value;
      if (Array.isArray(value) && value.length) {
        // Opening the details panel reveals the card: the scroll position
        // settles synchronously here, but its scroll event is delivered later.
        env.canvas.scrollLeft = 326;
        lateScroll = setTimeout(() => {
          lateScroll = null;
          dispatchFake(env.canvas, new FakeEvent('scroll'));
        }, 10);
      }
    },
  });
  try {
    const g = addNodeEl(env, 'subgraph', 'g');
    fireContext(g.child, 150, 180);
    const root = menuRoot(env);
    assert.ok(root);
    assert.equal(root.hidden, false);
    assert.equal(env.canvas.scrollLeft, 326);
    assert.deepEqual(env.calls[0], { action: 'select', data: { path: [], kind: 'subgraph', name: 'g' } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(lateScroll, null, 'the delayed scroll event should have fired');
    assert.equal(root.hidden, false, 'the late scroll for the reveal position must not dismiss this menu');
    assert.equal(env.doc.activeElement, root);

    env.canvas.scrollLeft = 364;
    dispatchFake(env.canvas, new FakeEvent('scroll'));
    assert.equal(root.hidden, true);
    assert.equal(env.menu.close(), false);
  } finally {
    if (lateScroll) clearTimeout(lateScroll);
  }
});

test('wheel and resize still close at the recorded position, and a scroll to new coordinates closes too', () => {
  const env = makeEnv();
  env.canvas.scrollLeft = 22;
  env.canvas.scrollTop = 0;
  let selectionValue = [];
  Object.defineProperty(env.ctx, 'selection', {
    configurable: true,
    get: () => selectionValue,
    set: (value) => {
      selectionValue = value;
      if (Array.isArray(value) && value.length) env.canvas.scrollLeft = 326;
    },
  });
  const g = addNodeEl(env, 'subgraph', 'g');

  // Wheel is a real gesture even at the exact position the reveal landed on.
  fireContext(g.child, 150, 180);
  let root = menuRoot(env);
  assert.equal(root.hidden, false);
  assert.equal(env.canvas.scrollLeft, 326);
  dispatchFake(env.canvas, new FakeEvent('wheel', { deltaY: 40 }));
  assert.equal(root.hidden, true);

  selectionValue = [];
  env.canvas.scrollLeft = 22;
  fireContext(g.child, 150, 180);
  root = menuRoot(env);
  assert.equal(root.hidden, false);
  dispatchFake(env.win, new FakeEvent('resize'));
  assert.equal(root.hidden, true);

  selectionValue = [];
  env.canvas.scrollLeft = 22;
  fireContext(g.child, 150, 180);
  root = menuRoot(env);
  assert.equal(root.hidden, false);
  env.canvas.scrollLeft = 364;
  dispatchFake(env.canvas, new FakeEvent('scroll'));
  assert.equal(root.hidden, true);
});

test('a menu opened without a synchronous reveal scroll has no scroll-echo exemption', () => {
  const env = makeEnv();
  env.canvas.scrollLeft = 120;
  env.canvas.scrollTop = 40;
  const g = addNodeEl(env, 'subgraph', 'g');
  env.ctx.selection = [{ path: [], kind: 'subgraph', name: 'g' }];
  fireContext(g.child, 150, 180);
  const root = menuRoot(env);
  assert.equal(root.hidden, false);
  assert.equal(env.calls.length, 0);
  dispatchFake(env.canvas, new FakeEvent('scroll'));
  assert.equal(root.hidden, true);
});
