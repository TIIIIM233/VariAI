import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { confirmRelease } from '../../src/vari_ai/app/static/subgraph-actions.mjs';

const STATIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/vari_ai/app/static');

// --- minimal DOM harness for the release confirmation dialog (no dependencies). ---
class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.target = null;
    Object.assign(this, init);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

class FakeNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.ownerDocument = doc;
    this.parentNode = null;
    this.children = [];
    this._text = '';
    this._attributes = new Map();
    this._listeners = new Map();
    this.dataset = {};
    this.id = '';
    this.className = '';
    this.type = '';
    this.hidden = false;
    this.open = false;
    this.isConnected = true;
    this.showModalCalls = 0;
    this.focusCalls = 0;
  }
  get textContent() {
    return this.children.length ? this.children.map((child) => child.textContent).join('') : this._text;
  }
  set textContent(value) {
    this._text = String(value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }
  set innerHTML(_) { throw new Error('innerHTML must not be used for user-visible names'); }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  setAttribute(name, value) {
    const v = String(value);
    this._attributes.set(name, v);
    if (name === 'id') this.id = v;
    else if (name === 'class') this.className = v;
    else if (name === 'hidden') this.hidden = true;
    else if (name === 'open') this.open = true;
  }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    if (name === 'hidden') return this.hidden ? '' : null;
    if (name === 'open') return this.open ? '' : null;
    return this._attributes.has(name) ? this._attributes.get(name) : null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  removeAttribute(name) {
    this._attributes.delete(name);
    if (name === 'hidden') this.hidden = false;
    else if (name === 'open') this.open = false;
    else if (name === 'id') this.id = '';
    else if (name === 'class') this.className = '';
  }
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
  dispatch(type, init = {}) {
    const event = init instanceof FakeEvent ? init : new FakeEvent(type, init);
    if (!event.target) event.target = this;
    event.currentTarget = this;
    for (const entry of [...(this._listeners.get(type) || [])]) {
      if (event.propagationStopped) break;
      entry.fn.call(this, event);
    }
    return event;
  }
  click() {
    const event = new FakeEvent('click');
    event.target = this;
    let cur = this;
    while (cur && cur.nodeType === 1) {
      cur.currentTarget = cur;
      for (const entry of [...(cur._listeners.get('click') || [])]) {
        if (event.propagationStopped) break;
        entry.fn.call(cur, event);
      }
      if (event.propagationStopped) break;
      cur = cur.parentNode;
    }
    return event;
  }
  focus() {
    this.focusCalls += 1;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  showModal() {
    if (this.open) throw new Error('dialog already open');
    this.showModalCalls += 1;
    this.open = true;
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.dispatch('close');
  }
}

class FakeDocument {
  constructor() {
    this.nodeType = 9;
    this.body = new FakeNode('body', this);
    this.body.parentNode = this;
    this.activeElement = this.body;
    this.defaultView = {};
  }
  createElement(tag) { return new FakeNode(tag, this); }
  getElementById(id) {
    const stack = [this.body];
    while (stack.length) {
      const node = stack.pop();
      if (node.id === id) return node;
      for (const child of node.children) stack.push(child);
    }
    return null;
  }
}

function makeUi() {
  const doc = new FakeDocument();
  const opener = doc.createElement('button');
  opener.id = 'release-opener';
  doc.body.appendChild(opener);
  const dialog = doc.createElement('dialog');
  dialog.id = 'release-dialog';
  doc.body.appendChild(dialog);
  const add = (tag, id, parent) => {
    const el = doc.createElement(tag);
    el.id = id;
    parent.appendChild(el);
    return el;
  };
  const inner = add('div', 'release-inner', dialog);
  const head = add('header', 'release-dialog-head', inner);
  const title = add('h2', 'release-dialog-title', head);
  const close = add('button', 'release-close', head);
  close.type = 'button';
  const body = add('div', 'release-dialog-body', inner);
  add('p', 'release-lead', body);
  const target = add('div', 'release-target', body);
  add('strong', 'release-name', target);
  add('p', 'release-summary', body);
  const renamesWrap = add('div', 'release-renames-wrap', body);
  add('h3', 'release-renames-title', renamesWrap);
  add('p', 'release-rename-none', renamesWrap);
  add('ul', 'release-renames', renamesWrap);
  const undo = add('p', 'release-undo-note', body);
  undo.textContent = '确认释放后可用工具栏「撤销」恢复；取消则不会改动模型、布局或历史。';
  const actions = add('div', 'release-actions', body);
  const cancel = add('button', 'release-cancel', actions);
  cancel.type = 'button';
  const confirm = add('button', 'release-confirm', actions);
  confirm.type = 'button';
  return {
    doc, dialog, opener, close, cancel, confirm, title,
    lead: doc.getElementById('release-lead'),
    name: doc.getElementById('release-name'),
    summary: doc.getElementById('release-summary'),
    renamesTitle: doc.getElementById('release-renames-title'),
    renames: doc.getElementById('release-renames'),
    none: doc.getElementById('release-rename-none'),
    undo,
  };
}

function listenerCount(node) {
  let total = 0;
  for (const list of node._listeners.values()) total += list.length;
  for (const child of node.children) total += listenerCount(child);
  return total;
}

const samplePlan = () => ({
  doc: { version: 2, variables: {}, modules: {} },
  moduleNames: new Map([['a', 'a'], ['inner', 'inner'], ['sub', 'sub_2']]),
  variableNames: new Map([['x', 'x_2'], ['y', 'y']]),
  items: [{ kind: 'module', path: ['g'], name: 'a' }],
  renames: [{ kind: 'variable', from: 'x', to: 'x_2' }, { kind: 'module', from: 'sub', to: 'sub_2' }],
});

const emptyPlan = () => ({
  doc: { version: 2, variables: {}, modules: {} },
  moduleNames: new Map(),
  variableNames: new Map(),
  items: [],
  renames: [],
});

test('confirmRelease shows the modal with target, one-level scope, counts, renames and undo, focused on cancel', async () => {
  const ui = makeUi();
  globalThis.document = ui.doc;
  try {
    ui.opener.focus();
    let settled = null;
    const promise = confirmRelease({ name: 'block', plan: samplePlan() });
    promise.then((value) => { settled = value; });
    await Promise.resolve();
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.dialog.showModalCalls, 1);
    assert.equal(ui.doc.activeElement, ui.cancel);
    assert.notEqual(ui.doc.activeElement, ui.confirm);
    assert.equal(ui.name.textContent, 'block');
    assert.match(ui.lead.textContent, /只解除这一层/);
    assert.match(ui.lead.textContent, /嵌套子图保留/);
    assert.match(ui.lead.textContent, /block/);
    assert.match(ui.summary.textContent, /3 个直接下级模块\/子图/);
    assert.match(ui.summary.textContent, /2 个私有变量/);
    assert.match(ui.renamesTitle.textContent, /自动改名（2 项）/);
    assert.deepEqual(ui.renames.children.map((li) => li.textContent), ['变量「x」→「x_2」', '模块「sub」→「sub_2」']);
    assert.equal(ui.none.hidden, true);
    assert.match(ui.undo.textContent, /撤销/);

    const enter = ui.dialog.dispatch('keydown', new FakeEvent('keydown', { key: 'Enter' }));
    assert.equal(enter.defaultPrevented, true);
    assert.equal(ui.dialog.open, true);
    assert.equal(settled, null);

    ui.cancel.click();
    assert.equal(await promise, false);
    assert.equal(settled, false);
    assert.equal(ui.dialog.open, false);
    assert.equal(ui.doc.activeElement, ui.opener);
    assert.equal(listenerCount(ui.dialog), 0);
  } finally {
    delete globalThis.document;
  }
});

test('Escape, cancel event, close button, dialog close and backdrop clicks all resolve false and restore focus', async () => {
  const kinds = ['cancel-event', 'escape-key', 'close-button', 'dialog-close', 'backdrop'];
  for (const kind of kinds) {
    const ui = makeUi();
    globalThis.document = ui.doc;
    try {
      ui.opener.focus();
      const promise = confirmRelease({ name: 'g', plan: emptyPlan() });
      assert.equal(ui.dialog.open, true, kind);
      assert.equal(ui.doc.activeElement, ui.cancel, kind);
      if (kind === 'cancel-event') {
        const event = ui.dialog.dispatch('cancel', new FakeEvent('cancel', { cancelable: true }));
        assert.equal(event.defaultPrevented, true, kind);
      } else if (kind === 'escape-key') {
        const event = ui.dialog.dispatch('keydown', new FakeEvent('keydown', { key: 'Escape' }));
        assert.equal(event.defaultPrevented, true, kind);
      } else if (kind === 'close-button') {
        ui.close.click();
      } else if (kind === 'dialog-close') {
        ui.dialog.close();
      } else {
        ui.dialog.click();
      }
      assert.equal(await promise, false, kind);
      assert.equal(ui.dialog.open, false, kind);
      assert.equal(ui.doc.activeElement, ui.opener, kind);
      assert.equal(listenerCount(ui.dialog), 0, kind);
    } finally {
      delete globalThis.document;
    }
  }
});

test('only the confirm button resolves true; closing is safe, repeat opens are clean and the plan is untouched', async () => {
  const ui = makeUi();
  globalThis.document = ui.doc;
  try {
    const plan = samplePlan();
    const moduleSnapshot = [...plan.moduleNames.entries()];
    const variableSnapshot = [...plan.variableNames.entries()];
    const renamesSnapshot = [...plan.renames];
    ui.opener.focus();
    const promise = confirmRelease({ name: 'g', plan });
    assert.equal(ui.doc.activeElement, ui.cancel);
    ui.confirm.click();
    assert.equal(await promise, true);
    assert.equal(ui.dialog.open, false);
    assert.equal(ui.doc.activeElement, ui.opener);
    assert.equal(listenerCount(ui.dialog), 0);
    assert.deepEqual([...plan.moduleNames.entries()], moduleSnapshot);
    assert.deepEqual([...plan.variableNames.entries()], variableSnapshot);
    assert.deepEqual(plan.renames, renamesSnapshot);
    // A late native close event must not change anything or throw.
    assert.doesNotThrow(() => ui.dialog.dispatch('close', new FakeEvent('close')));

    // Reopening with an empty plan resets every previous content block.
    const second = confirmRelease({ name: 'empty', plan: emptyPlan() });
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.dialog.showModalCalls, 2);
    assert.equal(ui.name.textContent, 'empty');
    assert.match(ui.summary.textContent, /0 个直接下级模块\/子图/);
    assert.match(ui.summary.textContent, /0 个私有变量/);
    assert.match(ui.renamesTitle.textContent, /自动改名（0 项）/);
    assert.equal(ui.renames.children.length, 0);
    assert.equal(ui.none.hidden, false);
    assert.equal(ui.doc.activeElement, ui.cancel);

    // A second request while the dialog is already open is refused, not stacked.
    assert.equal(await confirmRelease({ name: 'other', plan: emptyPlan() }), false);
    assert.equal(ui.name.textContent, 'empty');
    ui.cancel.click();
    assert.equal(await second, false);
    assert.equal(ui.doc.activeElement, ui.opener);
  } finally {
    delete globalThis.document;
  }
});

test('missing document or dialog resolves false, and user-visible names stay literal text', async () => {
  assert.equal(await confirmRelease({ name: 'g', plan: emptyPlan() }), false);
  const bare = new FakeDocument();
  globalThis.document = bare;
  try {
    assert.equal(await confirmRelease({ name: 'g', plan: emptyPlan() }), false);
  } finally {
    delete globalThis.document;
  }

  const ui = makeUi();
  globalThis.document = ui.doc;
  try {
    const hostile = '<img src=x onerror=alert(1)>';
    const promise = confirmRelease({
      name: hostile,
      plan: {
        moduleNames: new Map([['m', 'm']]),
        variableNames: new Map(),
        items: [],
        renames: [{ kind: 'module', from: '<b>old</b>', to: 'old_2' }],
      },
    });
    assert.ok(ui.lead.textContent.includes(hostile));
    assert.equal(ui.renames.children.length, 1);
    assert.ok(ui.renames.children[0].textContent.includes('<b>old</b>'));
    ui.cancel.click();
    assert.equal(await promise, false);
  } finally {
    delete globalThis.document;
  }
});

test('index.html loads the subgraph styles and keeps the release dialog and scope entries safe', () => {
  const html = fs.readFileSync(path.join(STATIC_DIR, 'index.html'), 'utf8');
  const hrefs = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
  const canvasMenuAt = hrefs.indexOf('/canvas-menu.css');
  assert.ok(canvasMenuAt >= 0);
  assert.ok(hrefs.indexOf('/subgraph-view.css') > canvasMenuAt);
  assert.ok(hrefs.indexOf('/subgraph-actions.css') > canvasMenuAt);

  const scope = html.match(/<section id="group-scope"[^>]*>[\s\S]*?<\/section>/);
  assert.ok(scope, 'group-scope section missing');
  const scopeHtml = scope[0];
  const form = scopeHtml.match(/<form id="subgraph-form"[^>]*>[\s\S]*?<\/form>/);
  assert.ok(form, 'subgraph-form missing');
  const publishAt = scopeHtml.indexOf('id="publish-subgraph"');
  const toggleAt = scopeHtml.indexOf('id="toggle-subgraph"');
  const releaseAt = scopeHtml.indexOf('id="release-subgraph"');
  assert.ok(publishAt >= 0 && toggleAt > publishAt && releaseAt > toggleAt);
  assert.ok(!form[0].includes('toggle-subgraph'));
  assert.ok(!form[0].includes('release-subgraph'));
  for (const id of ['toggle-subgraph', 'release-subgraph']) {
    const tag = scopeHtml.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
    assert.ok(tag, id + ' button missing');
    assert.match(tag[0], /type="button"/, id);
    assert.match(tag[0], /\bhidden\b/, id);
    assert.match(tag[0], /\bdisabled\b/, id);
    assert.ok(!/\bport\b/i.test(id), id + ' must not carry a port name');
  }

  const dialogTag = html.match(/<dialog[^>]*id="release-dialog"[^>]*>/);
  assert.ok(dialogTag, 'release-dialog must be a native dialog');
  assert.match(dialogTag[0], /aria-labelledby="release-dialog-title"/);
  const start = html.indexOf(dialogTag[0]);
  const end = html.indexOf('</dialog>', start);
  const dialogHtml = html.slice(start, end);
  assert.ok(!/<form[\s>]/.test(dialogHtml), 'release dialog must not submit like a form');
  assert.ok(html.indexOf('id="release-dialog"') > html.indexOf('id="inspector"'));
  assert.ok(html.indexOf('id="release-dialog"') < html.indexOf('src="/app.mjs"'));
  for (const id of [
    'release-dialog-title', 'release-close', 'release-cancel', 'release-confirm',
    'release-lead', 'release-name', 'release-summary', 'release-renames-title',
    'release-renames', 'release-rename-none', 'release-undo-note',
  ]) {
    assert.ok(dialogHtml.includes('id="' + id + '"'), id + ' missing from the dialog');
  }
  for (const id of ['release-close', 'release-cancel', 'release-confirm']) {
    const tag = dialogHtml.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
    assert.ok(tag, id);
    assert.match(tag[0], /type="button"/, id);
  }
  assert.ok(dialogHtml.indexOf('id="release-cancel"') < dialogHtml.indexOf('id="release-confirm"'));
  assert.match(dialogHtml, /draft|草稿|嵌套子图|只解除/);
  assert.match(dialogHtml, /撤销/);
});

test('subgraph-actions.css matches the existing dialog system and adapts to narrow screens', () => {
  const css = fs.readFileSync(path.join(STATIC_DIR, 'subgraph-actions.css'), 'utf8');
  for (const fragment of ['.release-dialog', 'var(--', 'max-width', 'max-height', '@media (max-width: 560px)', '100vw', 'overflow-wrap', ':focus-visible']) {
    assert.ok(css.includes(fragment), fragment);
  }
  const js = fs.readFileSync(path.join(STATIC_DIR, 'subgraph-actions.mjs'), 'utf8');
  assert.ok(!/\bimport\b[^;\n]*subgraph-release\.mjs/.test(js), 'the confirmation UI must not statically import the planning module');
  assert.ok(!/\bimport\b[^;\n]*subgraph-view/.test(js), 'the confirmation UI must not statically import another group module');
});
