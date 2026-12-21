// ai-live.test.mjs — AI live controller: revision, layout migration validation, prepare/commit/reply, loss recovery.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAiLive,
  computeRevision,
  migrateLayout,
  applyLayoutPatch,
} from '../../src/vari_ai/app/static/ai-live.mjs';
import { validateEditCandidate } from '../../src/vari_ai/app/static/ai-binding.mjs';

const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const pkey = (path, kind, name) => JSON.stringify([...path, kind, name]);
const ekey = (path, module, kind, index, variable) => JSON.stringify([path, module, kind, index, variable]);
const varItem = (name, path = []) => ({ kind: 'variable', path: [...path], name });
const settle = async (n = 8) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

function baseDoc() {
  return {
    version: 2,
    variables: { x: { dtype: 'float32', shape: ['N'] }, y: { dtype: 'float32' } },
    modules: { alpha: { op: 'add', inputs: ['x'], outputs: ['y'] } },
  };
}

function baseLayout() {
  return {
    positions: {
      [pkey([], 'variable', 'x')]: { x: 10, y: 20 },
      [pkey([], 'module', 'alpha')]: { x: 30, y: 40 },
    },
    edgeStyles: {
      [ekey([], 'alpha', 'inputs', 0, 'x')]: { mode: 'elbow' },
      [ekey([], 'alpha', 'outputs', 0, 'y')]: { mode: 'curve', points: [{ x: 1, y: 2 }] },
    },
  };
}

function makeTimers(start = 1000000) {
  let now = start;
  let seq = 0;
  const pending = new Map();
  return {
    now: () => now,
    setNow(value) { now = value; },
    setTimeout(fn, ms) { const id = ++seq; pending.set(id, { id, fn, ms: Number(ms) || 0 }); return id; },
    clearTimeout(id) { pending.delete(id); },
    entries() { return [...pending.values()]; },
    delays() { return [...pending.values()].map((entry) => entry.ms); },
  };
}

function makeDocument({ visible = true, menu = true } = {}) {
  const listeners = new Map();
  const doc = {
    visibilityState: visible ? 'visible' : 'hidden',
    hidden: !visible,
    getElementById(id) { return id === 'vai-ai-live' && menu ? { id } : null; },
    addEventListener(kind, fn) { if (!listeners.has(kind)) listeners.set(kind, []); listeners.get(kind).push(fn); },
    removeEventListener(kind, fn) { const list = listeners.get(kind) || []; listeners.set(kind, list.filter((it) => it !== fn)); },
    dispatch(kind, event = {}) { for (const fn of [...(listeners.get(kind) || [])]) fn(event); },
    listenerCount(kind) { return (listeners.get(kind) || []).length; },
    setVisible(value) { doc.visibilityState = value ? 'visible' : 'hidden'; doc.hidden = !value; },
  };
  return doc;
}

function makeWindow() {
  const listeners = new Map();
  return {
    addEventListener(kind, fn) { if (!listeners.has(kind)) listeners.set(kind, []); listeners.get(kind).push(fn); },
    removeEventListener(kind, fn) { const list = listeners.get(kind) || []; listeners.set(kind, list.filter((it) => it !== fn)); },
    dispatch(kind, event = {}) { for (const fn of [...(listeners.get(kind) || [])]) fn(event); },
    listenerCount(kind) { return (listeners.get(kind) || []).length; },
  };
}

function makeWorld(options = {}) {
  const state = {
    doc: options.doc === undefined ? baseDoc() : clone(options.doc),
    shapes: clone(options.shapes || {}),
    scope_shapes: clone(options.scope_shapes || {}),
    bindings: clone(options.bindings || []),
    layout: clone(options.layout || { positions: {}, edgeStyles: {} }),
    drafts: [...(options.drafts || [])],
    epoch: options.epoch === undefined ? 1 : options.epoch,
    busy: false,
    pending: null,
    dirty: options.dirty === true,
  };
  const calls = { applyEdit: [], applyInsert: [], exclusive: 0, canWrite: 0, snapshot: 0 };
  function adopt(input) {
    state.doc = clone(input.payload.doc);
    state.shapes = clone(input.payload.shapes || {});
    state.scope_shapes = clone(input.payload.scope_shapes || {});
    state.bindings = clone(input.payload.subgraphs && Array.isArray(input.payload.subgraphs.bindings)
      ? input.payload.subgraphs.bindings : (Array.isArray(input.payload.bindings) ? input.payload.bindings : []));
    state.layout = clone(input.layout);
    state.dirty = true;
  }
  const api = {
    snapshot() {
      calls.snapshot += 1;
      return clone({
        doc: state.doc, shapes: state.shapes, scope_shapes: state.scope_shapes, bindings: state.bindings,
        layout: state.layout, drafts: state.drafts, epoch: state.epoch, busy: state.busy,
        pending: state.pending, dirty: state.dirty,
      });
    },
    canWrite() {
      calls.canWrite += 1;
      return typeof options.canWrite === 'function' ? options.canWrite(state) : { ok: true };
    },
    async exclusive(work) {
      calls.exclusive += 1;
      if (typeof options.exclusive === 'function') return options.exclusive(work, state);
      const undo = { before: { doc: clone(state.doc), layout: clone(state.layout), epoch: state.epoch }, epoch: state.epoch, path: ['scope'] };
      return work({ undo });
    },
    applyEdit(input) {
      calls.applyEdit.push(input);
      if (typeof options.applyEdit === 'function') { const r = options.applyEdit(input, state); if (r) return r; }
      adopt(input);
      return { ok: true };
    },
    applyInsert(input) {
      calls.applyInsert.push(input);
      if (typeof options.applyInsert === 'function') { const r = options.applyInsert(input, state); if (r) return r; }
      adopt(input);
      return { ok: true, entry: { kind: 'ai-insert', handle: input.handle } };
    },
  };
  return { state, api, calls };
}

function makeTransport(handler) {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    const method = String(init.method || 'GET').toUpperCase();
    let body = null;
    if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    const entry = { url, method, headers: init.headers || {}, body, index: calls.length };
    calls.push(entry);
    const out = await handler(entry);
    if (out && out.__throw) throw new Error(out.message || 'network down');
    if (out && out.__response) return out.__response;
    return { ok: true, status: 200, json: async () => clone(out) };
  }
  return {
    fetch: fetchImpl, calls,
    urls: () => calls.map((c) => c.url),
    byUrl: (url) => calls.filter((c) => c.url === url),
    lastReply: () => { const list = calls.filter((c) => c.url === '/api/ai/reply'); return list.length ? list[list.length - 1].body : null; },
  };
}

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// ---- pure revision and layout helpers --------------------------------------

test('computeRevision: canonical over doc, bindings, layout, drafts only', () => {
  const snapshot = {
    doc: baseDoc(), bindings: [{ path: [], name: 'inst', ports: { p: 'x' } }],
    layout: baseLayout(), drafts: ['["b","draft"]', '["a","draft"]'],
    shapes: { x: [9] }, scope_shapes: { '': { x: [9] } }, busy: true, pending: { reasons: ['field'] }, dirty: true, epoch: 9,
  };
  const revision = computeRevision(snapshot);
  assert.equal(typeof revision, 'string');
  assert.ok(revision.length > 8);
  // Key order in objects does not matter.
  const reordered = clone(snapshot);
  reordered.doc = { modules: reordered.doc.modules, variables: reordered.doc.variables, version: reordered.doc.version };
  reordered.layout = {
    positions: Object.fromEntries(Object.entries(reordered.layout.positions).reverse()),
    edgeStyles: Object.fromEntries(Object.entries(reordered.layout.edgeStyles).reverse()),
  };
  assert.equal(computeRevision(reordered), revision);
  // Transient view/shape/busy fields are not part of the revision.
  assert.equal(computeRevision({ ...clone(snapshot), shapes: {}, scope_shapes: {}, busy: false, pending: null, dirty: false, epoch: 1 }), revision);
  // Accepted document, bindings, layout and draft set all change it.
  const docChanged = clone(snapshot); docChanged.doc.variables.y.dtype = 'float64';
  assert.notEqual(computeRevision(docChanged), revision);
  const bindChanged = clone(snapshot); bindChanged.bindings[0].ports.p = 'y';
  assert.notEqual(computeRevision(bindChanged), revision);
  const posChanged = clone(snapshot); posChanged.layout.positions[pkey([], 'module', 'alpha')].x = 31;
  assert.notEqual(computeRevision(posChanged), revision);
  const styleChanged = clone(snapshot); styleChanged.layout.edgeStyles[ekey([], 'alpha', 'inputs', 0, 'x')].mode = 'straight';
  assert.notEqual(computeRevision(styleChanged), revision);
  const draftChanged = clone(snapshot); draftChanged.drafts = ['["a","draft"]'];
  assert.notEqual(computeRevision(draftChanged), revision);
});

test('migrateLayout: subgraph rename moves nested position and edge keys', () => {
  const inner = {
    variables: { t: { dtype: 'float32' } },
    modules: {
      inner: { op: 'k', inputs: ['x'], outputs: ['t'] },
      out: { op: 'k', inputs: ['t'], outputs: ['y'] },
    },
  };
  const other = { op: 'k', inputs: [], outputs: [] };
  const oldDoc = { version: 2, variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } }, modules: { S: clone(inner), other: clone(other) } };
  const newDoc = { version: 2, variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } }, modules: { T: clone(inner), other: clone(other) } };
  const layout = {
    positions: {
      [pkey([], 'subgraph', 'S')]: { x: 1, y: 2 },
      [pkey(['S'], 'module', 'inner')]: { x: 3, y: 4 },
      [pkey(['S'], 'variable', 't')]: { x: 5, y: 6 },
      [pkey([], 'module', 'other')]: { x: 9, y: 9 },
    },
    edgeStyles: {
      [ekey([], 'S', 'inputs', 0, 'x')]: { mode: 'elbow' },
      [ekey(['S'], 'inner', 'inputs', 0, 'x')]: { mode: 'straight' },
    },
  };
  const got = migrateLayout({ oldDoc, newDoc, layout, applied: [{ op: 'rename', kind: 'module', scope: [], name: 'S', to: 'T' }] });
  assert.deepEqual(got.positions, {
    [pkey([], 'subgraph', 'T')]: { x: 1, y: 2 },
    [pkey(['T'], 'module', 'inner')]: { x: 3, y: 4 },
    [pkey(['T'], 'variable', 't')]: { x: 5, y: 6 },
    [pkey([], 'module', 'other')]: { x: 9, y: 9 },
  });
  assert.deepEqual(got.edgeStyles, {
    [ekey([], 'T', 'inputs', 0, 'x')]: { mode: 'elbow' },
    [ekey(['T'], 'inner', 'inputs', 0, 'x')]: { mode: 'straight' },
  });
  // Invalid entries for the old shell/module do not survive pruning.
  const pruned = migrateLayout({ oldDoc, newDoc, layout: { positions: { [pkey([], 'subgraph', 'S')]: { x: 1, y: 2 } }, edgeStyles: { [ekey([], 'S', 'outputs', 0, 'y')]: { mode: 'curve' } } }, applied: [] });
  assert.deepEqual(pruned, { positions: {}, edgeStyles: {} });
});

test('applyLayoutPatch: valid keys patch/delete; unknown keys, bad styles and unknown fields reject', () => {
  const doc = baseDoc();
  const ok = applyLayoutPatch(baseLayout(), {
    positions: {
      [pkey([], 'module', 'alpha')]: { x: 99, y: 98 },
      [pkey([], 'variable', 'x')]: null,
      [pkey([], 'variable', 'absent')]: null,
    },
    edgeStyles: {
      [ekey([], 'alpha', 'outputs', 0, 'y')]: { mode: 'straight' },
      [ekey([], 'alpha', 'inputs', 0, 'x')]: null,
    },
  }, doc);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.layout.positions, { [pkey([], 'module', 'alpha')]: { x: 99, y: 98 } });
  assert.deepEqual(ok.layout.edgeStyles, { [ekey([], 'alpha', 'outputs', 0, 'y')]: { mode: 'straight' } });
  const badPos = applyLayoutPatch(baseLayout(), { positions: { [pkey([], 'module', 'ghost')]: { x: 1, y: 2 } } }, doc);
  assert.equal(badPos.ok, false);
  assert.ok(badPos.errors.some((e) => e.code === 'layout-key' && String(e.message).includes('ghost')));
  const badEdge = applyLayoutPatch(baseLayout(), { edgeStyles: { [ekey([], 'alpha', 'inputs', 5, 'x')]: { mode: 'elbow' } } }, doc);
  assert.equal(badEdge.ok, false);
  const badMode = applyLayoutPatch(baseLayout(), { edgeStyles: { [ekey([], 'alpha', 'inputs', 0, 'x')]: { mode: 'zigzag' } } }, doc);
  assert.equal(badMode.ok, false);
  const badField = applyLayoutPatch(baseLayout(), { bogus: {} }, doc);
  assert.equal(badField.ok, false);
  const badPoint = applyLayoutPatch(baseLayout(), { positions: { [pkey([], 'module', 'alpha')]: { x: 'a', y: 2 } } }, doc);
  assert.equal(badPoint.ok, false);
});

// ---- controller: start / snapshot -------------------------------------------------

test('start: native menu gates status; enabled poll replies one snapshot with canonical revision', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 4, dirty: true });
  const timers = makeTimers();
  const document = makeDocument(); const window = makeWindow();
  const snapshotRequest = { reqId: 'r1', op: 'snapshot', args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  let nextCalls = 0;
  const transport = makeTransport(({ url, method }) => {
    if (url === '/api/ai/status' && method === 'GET') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { nextCalls += 1; return { ok: true, request: nextCalls === 1 ? snapshotRequest : null }; }
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected route ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document, window, timers });
  await live.start();
  await live.pollNow();
  assert.equal(transport.calls[0].url, '/api/ai/status');
  assert.equal(transport.calls[0].method, 'GET');
  const nextCall = transport.byUrl('/api/ai/next')[0];
  assert.deepEqual(nextCall.body, { bootId: 'b1' });
  assert.equal(nextCall.headers['Content-Type'], 'application/json');
  assert.equal(nextCall.headers['X-VariAI-Request'], '1');
  assert.equal(transport.byUrl('/api/ai/reply').length, 1);
  const reply = transport.lastReply();
  assert.deepEqual(Object.keys(reply).sort(), ['bootId', 'reqId', 'result']);
  assert.equal(reply.bootId, 'b1'); assert.equal(reply.reqId, 'r1');
  const result = reply.result;
  const expectedRevision = computeRevision({ doc: world.state.doc, bindings: world.state.bindings, layout: world.state.layout, drafts: world.state.drafts });
  assert.equal(result.status, 'ok');
  assert.equal(result.revision, expectedRevision);
  assert.deepEqual(result.doc, world.state.doc);
  assert.deepEqual(result.layout, world.state.layout);
  assert.deepEqual(result.shapes, {});
  assert.deepEqual(result.scope_shapes, {});
  assert.deepEqual(result.bindings, []);
  assert.equal(result.busy, false); assert.equal(result.pending, null); assert.equal(result.dirty, true);
  assert.equal(Object.hasOwn(result, 'lastApplied'), false, 'native augments lastApplied');
  assert.equal(Object.hasOwn(result, 'library'), false, 'native augments library');
  assert.equal(JSON.stringify(result).includes('token'), false);
  assert.equal(world.calls.applyEdit.length + world.calls.applyInsert.length, 0);
});

test('start: no native menu or disabled status performs no polling', async () => {
  const timers = makeTimers();
  const noMenu = makeTransport(() => { throw new Error('must not fetch'); });
  const w1 = makeWorld({ doc: baseDoc() });
  const live1 = createAiLive({ ...w1.api, fetch: noMenu.fetch, document: makeDocument({ menu: false }), window: makeWindow(), timers });
  await live1.start();
  await live1.pollNow();
  assert.equal(noMenu.calls.length, 0);
  const statusOnly = makeTransport(({ url }) => { if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: false }; throw new Error('unexpected ' + url); });
  const w2 = makeWorld({ doc: baseDoc() });
  const live2 = createAiLive({ ...w2.api, fetch: statusOnly.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live2.start();
  await live2.pollNow();
  await settle();
  assert.equal(statusOnly.calls.length, 1);
  assert.equal(statusOnly.calls[0].url, '/api/ai/status');
  assert.equal(timers.entries().length, 0);
});

// ---- controller: edit flow -------------------------------------------------------

function editScenario() {
  const doc0 = baseDoc();
  const doc1 = {
    version: 2,
    variables: { z: { dtype: 'float32', shape: ['N'] }, y: { dtype: 'float32' } },
    modules: { alpha: { op: 'add', inputs: ['z'], outputs: ['y'] } },
  };
  const patch = {
    positions: { [pkey([], 'variable', 'z')]: { x: 100, y: 21 } },
    edgeStyles: { [ekey([], 'alpha', 'inputs', 0, 'z')]: { mode: 'straight' } },
  };
  const expectedLayout = {
    positions: {
      [pkey([], 'variable', 'z')]: { x: 100, y: 21 },
      [pkey([], 'module', 'alpha')]: { x: 30, y: 40 },
    },
    edgeStyles: {
      [ekey([], 'alpha', 'inputs', 0, 'z')]: { mode: 'straight' },
      [ekey([], 'alpha', 'outputs', 0, 'y')]: { mode: 'curve', points: [{ x: 1, y: 2 }] },
    },
  };
  const applied = [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z', rewritten: 1 }];
  const payload = {
    ok: true, doc: doc1, shapes: { y: [2, 3] }, scope_shapes: { '': { y: [2, 3] } },
    subgraphs: { bindings: [], warnings: [] }, errors: [], applied,
  };
  return { doc0, doc1, patch, expectedLayout, applied, payload };
}

test('edit: prepare -> layout migration/patch -> commit -> adopt -> applied reply', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 4 });
  const oldRevision = computeRevision(world.state);
  const newRevision = computeRevision({ doc: scenario.doc1, bindings: [], layout: scenario.expectedLayout, drafts: [] });
  const timers = makeTimers();
  const request = {
    reqId: 'e1', op: 'edit',
    args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) },
    ifRevision: oldRevision, expiresAt: timers.now() + 60000,
  };
  let gave = false;
  const prepareBodies = []; const commitBodies = [];
  const transport = makeTransport(({ url, method, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { if (gave) return { ok: true, request: null }; gave = true; return { ok: true, request }; }
    if (url === '/api/ai/plan/prepare') { prepareBodies.push(body); return { ok: true, prepareId: 'p1', payload: scenario.payload, layout: clone(scenario.patch) }; }
    if (url === '/api/ai/plan/commit') { commitBodies.push(body); return { ok: true, payload: scenario.payload }; }
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start(); await live.pollNow();
  assert.deepEqual(transport.urls(), ['/api/ai/status', '/api/ai/next', '/api/ai/plan/prepare', '/api/ai/plan/commit', '/api/ai/reply']);
  assert.deepEqual(prepareBodies[0], { bootId: 'b1', reqId: 'e1', epoch: 4 });
  assert.deepEqual(commitBodies[0], { bootId: 'b1', reqId: 'e1', prepareId: 'p1', revision: newRevision });
  assert.equal(world.calls.exclusive, 1);
  assert.equal(world.calls.applyEdit.length, 1);
  assert.equal(world.calls.applyInsert.length, 0);
  const input = world.calls.applyEdit[0];
  assert.deepEqual(input.payload, scenario.payload);
  assert.deepEqual(input.layout, scenario.expectedLayout);
  assert.deepEqual(input.renames, { paths: [], variables: [{ scope: [], name: 'x', to: 'z' }] });
  assert.deepEqual(input.undo, { before: { doc: scenario.doc0, layout: baseLayout(), epoch: 4 }, epoch: 4, path: ['scope'] });
  const reply = transport.lastReply();
  assert.equal(reply.reqId, 'e1');
  assert.equal(reply.result.status, 'applied');
  assert.equal(reply.result.revision, newRevision);
  assert.deepEqual(reply.result.applied, scenario.applied);
  assert.equal(reply.result.errors, undefined);
  assert.deepEqual(world.state.doc, scenario.doc1);
  assert.deepEqual(world.state.layout, scenario.expectedLayout);
  assert.equal(world.calls.canWrite, 1);
});

test('edit: busy and stale are zero-change and never prepare/commit', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 2 });
  let block = true;
  world.api.canWrite = () => block ? { ok: false, status: 'busy', errors: [{ path: '', code: 'busy', message: '画布忙' }] } : { ok: true };
  const timers = makeTimers();
  const oldRevision = computeRevision(world.state);
  const editReq = { reqId: 'e1', op: 'edit', args: { plan: [{ op: 'solve', value: true }] }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  const snapshotReq = { reqId: 's1', op: 'snapshot', args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  const staleReq = { reqId: 'e2', op: 'edit', args: { plan: [{ op: 'solve', value: true }] }, ifRevision: 'r1-deadbeef', expiresAt: timers.now() + 60000 };
  const queue = [editReq, snapshotReq, staleReq];
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: queue.shift() || null };
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(transport.lastReply().reqId, 'e1');
  assert.equal(transport.lastReply().result.status, 'busy');
  assert.equal(transport.lastReply().result.revision, oldRevision);
  assert.deepEqual(transport.lastReply().result.errors, [{ path: '', code: 'busy', message: '画布忙' }]);
  // A snapshot is still readable while the write gate is busy.
  world.state.busy = true; world.state.pending = { reasons: ['drafts'] };
  await live.pollNow();
  assert.equal(transport.lastReply().reqId, 's1');
  assert.equal(transport.lastReply().result.status, 'ok');
  assert.equal(transport.lastReply().result.busy, true);
  assert.deepEqual(transport.lastReply().result.pending, { reasons: ['drafts'] });
  assert.equal(transport.lastReply().result.revision, oldRevision);
  // A changed revision reports stale with a fresh snapshot.
  block = false; world.state.busy = false; world.state.pending = null;
  await live.pollNow();
  const stale = transport.lastReply();
  assert.equal(stale.reqId, 'e2');
  assert.equal(stale.result.status, 'stale');
  assert.equal(stale.result.revision, oldRevision);
  assert.deepEqual(stale.result.doc, scenario.doc0);
  assert.deepEqual(stale.result.layout, baseLayout());
  assert.equal(transport.byUrl('/api/ai/plan/prepare').length, 0);
  assert.equal(transport.byUrl('/api/ai/plan/commit').length, 0);
  assert.equal(world.calls.exclusive, 0);
  assert.equal(world.calls.applyEdit.length, 0);
});

test('edit: unknown layout keys and no-op candidates are rejected before commit', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 1 });
  const revision = computeRevision(world.state);
  const timers = makeTimers();
  const reqBad = { reqId: 'bad', op: 'edit', args: { layout: { positions: { [pkey([], 'module', 'ghost')]: { x: 1, y: 2 } } } }, ifRevision: revision, expiresAt: timers.now() + 60000 };
  const reqNoop = { reqId: 'noop', op: 'edit', args: { plan: [], layout: {} }, ifRevision: revision, expiresAt: timers.now() + 60000 };
  let gave = 0; let prepareCount = 0;
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: gave++ === 0 ? reqBad : (gave === 2 ? reqNoop : null) };
    if (url === '/api/ai/plan/prepare') { prepareCount += 1; const patch = prepareCount === 1 ? reqBad.args.layout : {}; return { ok: true, prepareId: 'p' + prepareCount, payload: { ok: true, doc: baseDoc(), shapes: {}, scope_shapes: {}, subgraphs: { bindings: [] }, applied: [] }, layout: clone(patch) }; }
    if (url === '/api/ai/plan/commit') throw new Error('commit must not be called');
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  let reply = transport.lastReply();
  assert.equal(reply.reqId, 'bad'); assert.equal(reply.result.status, 'rejected');
  assert.ok(reply.result.errors.some((e) => e.code === 'layout-key'));
  await live.pollNow();
  reply = transport.lastReply();
  assert.equal(reply.reqId, 'noop'); assert.equal(reply.result.status, 'rejected');
  assert.ok(reply.result.errors.some((e) => e.code === 'noop'));
  assert.equal(transport.byUrl('/api/ai/plan/commit').length, 0);
  assert.equal(world.calls.applyEdit.length, 0);
  assert.equal(transport.byUrl('/api/ai/plan/prepare').length, 2);
});

// ---- controller: insert ---------------------------------------------------------

test('insert.preview: replies wrapped preview, validates optional revision, never commits or mutates state', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 3 });
  const revision = computeRevision(world.state);
  const timers = makeTimers();
  const previewObj = { token: 'tok-1', canApply: true, ports: [{ portId: 'p_x', name: 'x' }], errors: [], shapes: { y: [2, 3] }, layout: { positions: {} } };
  const reqs = [
    { reqId: 'pv1', op: 'insert.preview', args: { path: [], moduleId: 'm1', version: 1, name: 'pack', bindings: { p_x: 'x' } }, ifRevision: null, expiresAt: timers.now() + 60000 },
    { reqId: 'pv2', op: 'insert.preview', args: { path: [], moduleId: 'm1', version: 1, name: 'pack', bindings: { p_x: 'x' } }, ifRevision: 'r1-old', expiresAt: timers.now() + 60000 },
  ];
  const prepareBodies = [];
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: reqs.shift() || null };
    if (url === '/api/ai/plan/prepare') { prepareBodies.push(body); return { ok: true, preview: clone(previewObj) }; }
    if (url === '/api/ai/plan/commit') throw new Error('preview must not commit');
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.deepEqual(prepareBodies[0], { bootId: 'b1', reqId: 'pv1', epoch: 3 });
  let reply = transport.lastReply();
  assert.equal(reply.reqId, 'pv1');
  assert.equal(reply.result.status, 'ok');
  assert.equal(reply.result.revision, revision);
  assert.deepEqual(reply.result.preview, previewObj);
  assert.equal(reply.result.busy, undefined);
  assert.equal(world.calls.applyEdit.length + world.calls.applyInsert.length, 0);
  await live.pollNow();
  reply = transport.lastReply();
  assert.equal(reply.reqId, 'pv2');
  assert.equal(reply.result.status, 'stale');
  assert.equal(reply.result.revision, revision);
  assert.deepEqual(reply.result.doc, world.state.doc);
  assert.equal(transport.byUrl('/api/ai/plan/prepare').length, 1, 'revision mismatch is checked before prepare');
  assert.equal(transport.byUrl('/api/ai/plan/commit').length, 0);
});

test('insert.apply: commits, adopts with handle and new binding, replies applied', async () => {
  const boundNode = { variables: {}, modules: { leaf: { op: 'k', inputs: ['x'], outputs: ['pack_out'] } } };
  const doc0 = { version: 2, variables: { x: { dtype: 'float32' }, pack_out: { dtype: 'float32' } }, modules: {} };
  const doc1 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, pack_out: { dtype: 'float32' } },
    modules: { pack: clone(boundNode) },
  };
  const binding = { instanceId: 'inst_0123456789ab', moduleId: 'm1', version: 1, definitionDigest: 'd1', path: [], name: 'pack', ports: { p_x: 'x', p_out: 'pack_out' }, portOrder: [{ portId: 'p_x', direction: 'input', name: 'X' }, { portId: 'p_out', direction: 'output', name: 'OUT' }] };
  const world = makeWorld({ doc: doc0, layout: { positions: {}, edgeStyles: {} }, epoch: 5 });
  const revision = computeRevision(world.state);
  const layoutPatch = { positions: { [pkey([], 'subgraph', 'pack')]: { x: 200, y: 80 } } };
  const expectedLayout = { positions: { [pkey([], 'subgraph', 'pack')]: { x: 200, y: 80 } }, edgeStyles: {} };
  const newRevision = computeRevision({ doc: doc1, bindings: [binding], layout: expectedLayout, drafts: [] });
  const applied = { kind: 'insert', path: [], name: 'pack', instanceId: 'inst_0123456789ab', moduleId: 'm1', toVersion: 1, definitionDigest: 'd1', modelChanged: true };
  const payload = { ok: true, doc: doc1, shapes: { pack_out: [2, 3] }, scope_shapes: { '': { pack_out: [2, 3] } }, subgraphs: { bindings: [binding], warnings: [] }, errors: [], applied };
  const request = { reqId: 'ia1', op: 'insert.apply', args: { path: [], moduleId: 'm1', version: 1, name: 'pack', bindings: { p_x: 'x', p_out: 'pack_out' }, expected: 'tok-1', layout: clone(layoutPatch) }, ifRevision: revision, expiresAt: 1000000 + 60000 };
  let gave = false;
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { if (gave) return { ok: true, request: null }; gave = true; return { ok: true, request }; }
    if (url === '/api/ai/plan/prepare') return { ok: true, prepareId: 'p-insert', payload, layout: clone(layoutPatch) };
    if (url === '/api/ai/plan/commit') return { ok: true, payload, handle: 'h-opaque-1' };
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const timers = makeTimers();
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start(); await live.pollNow();
  const commit = transport.byUrl('/api/ai/plan/commit')[0];
  assert.equal(commit.body.revision, newRevision);
  assert.equal(commit.body.prepareId, 'p-insert');
  assert.equal(world.calls.applyInsert.length, 1);
  assert.equal(world.calls.applyEdit.length, 0);
  const input = world.calls.applyInsert[0];
  assert.equal(input.handle, 'h-opaque-1');
  assert.deepEqual(input.layout, expectedLayout);
  assert.deepEqual(input.payload, payload);
  assert.deepEqual(input.renames, { paths: [], variables: [] });
  const reply = transport.lastReply();
  assert.equal(reply.result.status, 'applied');
  assert.equal(reply.result.revision, newRevision);
  assert.equal(Object.hasOwn(reply.result, 'handle'), false, 'trusted handle stays on the page');
  assert.equal(JSON.stringify(reply.result).includes('h-opaque-1'), false);
  assert.deepEqual(reply.result.applied, applied);
  assert.deepEqual(world.state.bindings, [binding]);
  assert.deepEqual(world.state.layout, expectedLayout);
});

// ---- candidate protection --------------------------------------------------------

test('candidate validation: locked root mutation, extra edit binding, ancestor put and noop are rejected', async () => {
  const boundNode = { variables: {}, modules: { inner: { op: 'k', inputs: ['x'], outputs: ['y'] } } };
  const binding = { instanceId: 'inst_0123456789ab', moduleId: 'm1', version: 1, definitionDigest: 'd1', path: ['outer'], name: 'inst', ports: { p_x: 'x', p_y: 'y' }, portOrder: [{ portId: 'p_x', direction: 'input' }, { portId: 'p_y', direction: 'output' }] };
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: {
      outer: { variables: {}, modules: { inst: clone(boundNode), sib: { op: 'k', inputs: ['x'], outputs: ['y'] } } },
    },
  };
  const timers = makeTimers();
  let currentDoc = doc0; let currentBindings = [binding];
  const world = makeWorld({ doc: doc0, bindings: [binding], epoch: 1 });
  const revision0 = computeRevision(world.state);
  function request(reqId, plan) {
    return { reqId, op: 'edit', args: { plan: plan || [{ op: 'solve', value: true }] }, ifRevision: revision0, expiresAt: timers.now() + 60000 };
  }
  const scenarios = [
    { reqId: 'tamper', doc: (() => { const d = clone(doc0); d.modules.outer.modules.inst.modules.extra = { op: 'k', inputs: ['x'], outputs: ['y'] }; return d; })(), bindings: [binding], applied: [{ op: 'put', kind: 'module', scope: ['outer'], name: 'inst' }], plan: [{ op: 'put', kind: 'module', scope: ['outer'], name: 'inst' }] },
    { reqId: 'extra-bind', doc: clone(doc0), bindings: [binding, { ...binding, instanceId: 'inst_ba9876543210', name: 'other' }], applied: [], plan: [] },
    { reqId: 'ancestor', doc: (() => { const d = clone(doc0); d.modules.outer.modules.sib2 = { op: 'k', inputs: ['x'], outputs: ['y'] }; return d; })(), bindings: [binding], applied: [{ op: 'put', kind: 'module', scope: [], name: 'outer' }], plan: [{ op: 'put', kind: 'module', scope: [], name: 'outer' }] },
    { reqId: 'noop', doc: clone(doc0), bindings: [binding], applied: [], plan: [] },
  ];
  let index = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { const sc = scenarios[index]; return { ok: true, request: sc ? request(sc.reqId, sc.plan) : null }; }
    if (url === '/api/ai/plan/prepare') {
      const sc = scenarios[index]; index += 1;
      return { ok: true, prepareId: 'p-' + sc.reqId, payload: { ok: true, doc: sc.doc, shapes: {}, scope_shapes: {}, subgraphs: { bindings: sc.bindings }, applied: sc.applied }, layout: {} };
    }
    if (url === '/api/ai/plan/commit') throw new Error('commit must not be called for rejected candidates');
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  for (let i = 0; i < scenarios.length; i += 1) {
    await live.pollNow();
    const reply = transport.lastReply();
    assert.equal(reply.reqId, scenarios[i].reqId);
    assert.equal(reply.result.status, 'rejected', scenarios[i].reqId + ' should reject');
  }
  const codes = transport.byUrl('/api/ai/reply').map((c) => c.body.result.errors.map((e) => e.code).join(','));
  assert.match(codes[0], /binding-locked/);
  assert.match(codes[1], /bindings-changed/);
  assert.match(codes[2], /binding-locked/);
  assert.match(codes[3], /noop/);
  assert.equal(transport.byUrl('/api/ai/plan/commit').length, 0);
  assert.equal(world.calls.applyEdit.length, 0);
  assert.deepEqual(world.state.doc, doc0);
  assert.deepEqual(world.state.bindings, [binding]);
});

// ---- bound composite-module instances: parent-layer instance edits ----------

const HEX_A = 'a'.repeat(64);

function boundNode() {
  return {
    description: 'old',
    params: { p: 1 },
    paramDefs: { p: { type: 'int', default: 1 } },
    variables: { t: { dtype: 'float32' } },
    modules: {
      leafA: { op: 'k', inputs: ['x'], outputs: ['t'] },
      leafB: { op: 'k', inputs: ['t'], outputs: ['y'] },
    },
  };
}

function boundDoc0() {
  return {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { inst: boundNode(), other: { op: 'k', inputs: ['x'], outputs: ['y'] } },
  };
}

function boundBinding(overrides = {}) {
  return {
    instanceId: 'inst_0123456789ab', moduleId: 'mod_0123456789ab', version: 1,
    definitionDigest: HEX_A, snapshotDigest: 'b'.repeat(64), path: [], name: 'inst',
    ports: { p_x: 'x', p_y: 'y' },
    portOrder: [
      { portId: 'p_x', direction: 'input', name: 'X' },
      { portId: 'p_y', direction: 'output', name: 'Y' },
    ],
    moduleName: 'Pack', category: 'tools',
    ...overrides,
  };
}

async function runEditScenarios(doc, bindings, scenarios, options = {}) {
  const world = makeWorld({ doc, bindings, epoch: 1, layout: options.layout });
  const timers = makeTimers();
  const replies = new Map();
  const states = [];
  const prepares = [];
  const commitBodies = [];
  let nextIndex = 0;
  let prepareIndex = 0;
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b-bound', enabled: true };
    if (url === '/api/ai/next') {
      const sc = scenarios[nextIndex];
      if (!sc) return { ok: true, request: null };
      nextIndex += 1;
      const args = {};
      if (sc.plan !== undefined) args.plan = clone(sc.plan);
      if (sc.layout !== undefined) args.layout = clone(sc.layout);
      return {
        ok: true,
        request: { reqId: sc.id, op: 'edit', args, ifRevision: computeRevision(world.state), expiresAt: timers.now() + 60000 },
      };
    }
    if (url === '/api/ai/plan/prepare') {
      const sc = scenarios[prepareIndex];
      prepareIndex += 1;
      prepares.push(sc.id);
      return {
        ok: true, prepareId: 'p-' + sc.id,
        payload: {
          ok: true, doc: clone(sc.doc), shapes: {}, scope_shapes: {},
          subgraphs: { bindings: clone(sc.bindings) }, applied: clone(sc.applied),
        },
        layout: clone(sc.layout || {}),
      };
    }
    if (url === '/api/ai/plan/commit') {
      const sc = scenarios[prepareIndex - 1];
      commitBodies.push({ id: sc.id, body: clone(body) });
      const payload = {
        ok: true, doc: clone(sc.doc), shapes: {}, scope_shapes: {},
        subgraphs: { bindings: clone(sc.bindings) }, applied: clone(sc.applied),
      };
      if (sc.commitHandle === null) return { ok: true, payload };
      return { ok: true, payload, handle: sc.commitHandle === undefined ? 'h-' + sc.id : sc.commitHandle };
    }
    if (url === '/api/ai/reply') { replies.set(body.reqId, clone(body.result)); return { ok: true }; }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  for (let index = 0; index < scenarios.length; index += 1) {
    await live.pollNow();
    states.push({
      doc: clone(world.state.doc), bindings: clone(world.state.bindings),
      layout: clone(world.state.layout),
    });
  }
  live.stop();
  return {
    world, replies, states, prepares, commitBodies,
    commitCount: commitBodies.length, applyInputs: world.calls.applyEdit,
  };
}

function replyCodes(reply) {
  return (reply && Array.isArray(reply.errors) ? reply.errors : []).map((error) => error.code).join(',');
}

test('edit: top-level bound instance accepts parent describe/params/rename/delete plus external layout with a trusted handle', async () => {
  const doc0 = boundDoc0();
  const b0 = boundBinding();
  const posKey = pkey([], 'subgraph', 'inst');
  const d1 = clone(doc0); d1.modules.inst.description = 'new';
  const b1 = { ...clone(b0), snapshotDigest: 'c'.repeat(64) };
  const d2 = clone(d1); d2.modules.inst.params = { p: 2 };
  const b2 = { ...clone(b1), snapshotDigest: 'd'.repeat(64) };
  const d3 = clone(d2); d3.modules.inst2 = clone(d2.modules.inst); delete d3.modules.inst;
  const b3 = { ...clone(b2), name: 'inst2' };
  const d4 = clone(d3); delete d4.modules.inst2;
  const scenarios = [
    {
      id: 'bound-describe', doc: d1, bindings: [b1],
      layout: { positions: { [posKey]: { x: 7, y: 8 } } },
      plan: [{ op: 'describe', kind: 'module', scope: [], name: 'inst', description: 'new' }],
      applied: [{ op: 'describe', scope: [], kind: 'module', name: 'inst', set: true, deleted: false, changed: true }],
      commitHandle: 'h-bound-describe',
    },
    {
      id: 'bound-params-scope', doc: d2, bindings: [b2], layout: {},
      plan: [{ op: 'params', kind: 'scope', scope: ['inst'], value: { p: 2 } }],
      applied: [{ op: 'params', kind: 'scope', scope: ['inst'], removed: false, keys: ['p'] }],
      commitHandle: 'h-bound-params-scope',
    },
    {
      id: 'bound-rename', doc: d3, bindings: [b3], layout: {},
      plan: [{ op: 'rename', kind: 'module', scope: [], name: 'inst', to: 'inst2' }],
      applied: [{ op: 'rename', kind: 'module', scope: [], name: 'inst', to: 'inst2' }],
      commitHandle: 'h-bound-rename',
    },
    {
      id: 'bound-delete', doc: d4, bindings: [], layout: {},
      plan: [{ op: 'delete_selection', scope: [], items: [{ kind: 'subgraph', name: 'inst2' }] }],
      applied: [{ op: 'delete_selection', scope: [], items: [{ kind: 'subgraph', name: 'inst2' }] }],
      commitHandle: 'h-bound-delete',
    },
  ];
  const result = await runEditScenarios(doc0, [b0], scenarios);
  for (const sc of scenarios) {
    const reply = result.replies.get(sc.id);
    assert.equal(reply.status, 'applied', sc.id + ': ' + replyCodes(reply));
    assert.deepEqual(reply.applied, sc.applied);
    assert.equal(Object.hasOwn(reply, 'handle'), false);
  }
  assert.equal(result.commitCount, 4);
  assert.equal(result.applyInputs.length, 4);
  assert.equal(result.applyInputs[0].handle, 'h-bound-describe');
  assert.deepEqual(result.applyInputs[0].layout.positions[posKey], { x: 7, y: 8 });
  assert.deepEqual(result.applyInputs[1].handle, 'h-bound-params-scope');
  assert.deepEqual(result.applyInputs[2].handle, 'h-bound-rename');
  assert.deepEqual(result.applyInputs[2].renames.paths, [{ from: ['inst'], to: ['inst2'] }]);
  assert.deepEqual(result.applyInputs[3].handle, 'h-bound-delete');
  assert.equal(result.states[0].doc.modules.inst.description, 'new');
  assert.deepEqual(result.states[1].doc.modules.inst.params, { p: 2 });
  assert.equal(result.states[2].doc.modules.inst, undefined);
  assert.equal(result.states[2].bindings[0].name, 'inst2');
  assert.deepEqual(result.states[2].layout.positions[pkey([], 'subgraph', 'inst2')], { x: 7, y: 8 });
  assert.deepEqual(result.states[3].doc, d4);
  assert.deepEqual(result.states[3].bindings, []);
  assert.deepEqual(result.states[3].layout.positions, {});
});

test('edit: internal/ancestor/definition/paramDefs/whole-put edits and same-plan reuse of a moved root stay rejected', async () => {
  const doc0 = boundDoc0();
  const b0 = boundBinding();
  const d1 = clone(doc0); d1.modules.inst.description = 'new';
  const b1 = { ...clone(b0), snapshotDigest: 'c'.repeat(64) };
  const dInternal = clone(doc0); dInternal.modules.inst.modules.leafA.description = 'inner';
  const dParamDefs = clone(doc0); dParamDefs.modules.inst.paramDefs = { p: { type: 'int', default: 2 } };
  const dPut = clone(doc0); dPut.modules.inst = { op: 'k', inputs: ['x'], outputs: ['y'] };
  const dRenameReuse = clone(doc0);
  dRenameReuse.modules.inst2 = clone(doc0.modules.inst);
  dRenameReuse.modules.inst2.description = 'again';
  delete dRenameReuse.modules.inst;
  const bRenameReuse = { ...clone(b0), name: 'inst2', snapshotDigest: 'e'.repeat(64) };
  const describePlan = [{ op: 'describe', kind: 'module', scope: [], name: 'inst', description: 'new' }];
  const describeApplied = [{ op: 'describe', scope: [], kind: 'module', name: 'inst', set: true }];
  const nestedLayout = { positions: { [pkey(['inst'], 'module', 'leafA')]: { x: 1, y: 2 } } };
  const scenarios = [
    {
      id: 'internal-describe', doc: dInternal, bindings: [b0],
      plan: [{ op: 'describe', kind: 'module', scope: ['inst'], name: 'leafA', description: 'inner' }],
      applied: [{ op: 'describe', kind: 'module', scope: ['inst'], name: 'leafA', description: 'inner' }],
      expect: /binding-locked/,
    },
    {
      id: 'root-param-defs', doc: dParamDefs, bindings: [b0],
      plan: [{ op: 'param_defs', scope: ['inst'], value: { p: { type: 'int', default: 2 } } }],
      applied: [{ op: 'param_defs', scope: ['inst'], value: { p: { type: 'int', default: 2 } } }],
      expect: /binding-locked/,
    },
    {
      id: 'root-put', doc: dPut, bindings: [b0],
      plan: [{ op: 'put', kind: 'module', scope: [], name: 'inst', value: { op: 'k', inputs: ['x'], outputs: ['y'] } }],
      applied: [{ op: 'put', kind: 'module', scope: [], name: 'inst', value: { op: 'k', inputs: ['x'], outputs: ['y'] } }],
      expect: /binding-locked/,
    },
    {
      id: 'root-group', doc: dPut, bindings: [b0],
      plan: [{ op: 'group', scope: [], name: 'inst', members: [], private: [] }],
      applied: [{ op: 'group', scope: [], name: 'inst', members: [], private: [] }],
      expect: /binding-locked/,
    },
    {
      id: 'rename-over-root', doc: doc0, bindings: [b0],
      plan: [{ op: 'rename', kind: 'module', name: 'sibling', to: 'inst' }],
      applied: [{ op: 'rename', kind: 'module', name: 'sibling', to: 'inst', scope: [] }],
      expect: /binding-locked/,
    },
    {
      id: 'rename-reuse', doc: dRenameReuse, bindings: [bRenameReuse],
      plan: [
        { op: 'rename', kind: 'module', scope: [], name: 'inst', to: 'inst2' },
        { op: 'describe', kind: 'module', scope: [], name: 'inst2', description: 'again' },
      ],
      applied: [
        { op: 'rename', kind: 'module', scope: [], name: 'inst', to: 'inst2' },
        { op: 'describe', scope: [], kind: 'module', name: 'inst2', description: 'again' },
      ],
      expect: /binding-locked/,
    },
    {
      id: 'delete-reuse', doc: doc0, bindings: [b0],
      plan: [
        { op: 'delete_selection', scope: [], items: [{ kind: 'subgraph', name: 'inst' }] },
        { op: 'describe', kind: 'module', scope: [], name: 'inst', description: 'again' },
      ],
      applied: [
        { op: 'delete_selection', scope: [], items: [{ kind: 'subgraph', name: 'inst' }] },
        { op: 'describe', scope: [], kind: 'module', name: 'inst', description: 'again' },
      ],
      expect: /binding-locked/,
    },
    {
      id: 'forged-binding', doc: d1, bindings: [{ ...clone(b0), name: 'evil' }],
      plan: describePlan, applied: describeApplied,
      expect: /bindings-changed/,
    },
    {
      id: 'applied-mismatch', doc: clone(d1), bindings: [b1],
      plan: describePlan,
      applied: [{ op: 'params', kind: 'scope', scope: ['inst'], removed: false, keys: ['p'] }],
      expect: /applied-mismatch/,
    },
    {
      id: 'planless-applied', doc: clone(d1), bindings: [b1],
      applied: [{ op: 'describe', scope: [], kind: 'module', name: 'inst', set: true }],
      expect: /applied-mismatch/,
    },
    {
      id: 'metadata-value-forged', doc: (() => { const d = clone(doc0); d.modules.inst.description = 'other'; return d; })(),
      bindings: [b1], plan: describePlan, applied: describeApplied,
      expect: /binding-locked/,
    },
    {
      id: 'layout-inside-root', doc: d1, bindings: [b1],
      plan: describePlan, applied: describeApplied, layout: nestedLayout,
      expect: /binding-locked/,
    },
  ];
  const result = await runEditScenarios(doc0, [b0], scenarios);
  for (const sc of scenarios) {
    const reply = result.replies.get(sc.id);
    assert.equal(reply.status, 'rejected', sc.id + ' must be rejected');
    assert.match(replyCodes(reply), sc.expect, sc.id + ' codes: ' + replyCodes(reply));
  }
  assert.equal(result.commitCount, 0);
  assert.equal(result.applyInputs.length, 0);
  assert.deepEqual(result.world.state.doc, doc0);
  assert.deepEqual(result.world.state.bindings, [b0]);
});

test('edit: a binding root nested inside another locked root stays fully frozen', async () => {
  const inner = { variables: {}, modules: { leaf: { op: 'k', inputs: ['x'], outputs: ['y'] } } };
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { outer: { variables: {}, modules: { innerInst: clone(inner), sib: { op: 'k', inputs: ['x'], outputs: ['y'] } } } },
  };
  const outerBinding = boundBinding({ instanceId: 'inst_111111111111', name: 'outer', path: [], ports: {}, portOrder: [] });
  const innerBinding = boundBinding({ instanceId: 'inst_222222222222', name: 'innerInst', path: ['outer'], ports: {}, portOrder: [] });
  const dParams = clone(doc0); dParams.modules.outer.modules.innerInst.params = { p: 1 };
  const scenarios = [
    {
      id: 'nested-params', doc: dParams, bindings: [outerBinding, innerBinding],
      plan: [{ op: 'params', kind: 'scope', scope: ['outer', 'innerInst'], value: { p: 1 } }],
      applied: [{ op: 'params', kind: 'scope', scope: ['outer', 'innerInst'], value: { p: 1 } }],
    },
    {
      id: 'nested-rename', doc: clone(doc0), bindings: [outerBinding, innerBinding],
      plan: [{ op: 'rename', kind: 'module', scope: ['outer'], name: 'innerInst', to: 'renamed' }],
      applied: [{ op: 'rename', kind: 'module', scope: ['outer'], name: 'innerInst', to: 'renamed' }],
    },
    {
      id: 'nested-rebind', doc: clone(doc0), bindings: [outerBinding, innerBinding],
      plan: [{ op: 'rebind', scope: ['outer'], name: 'innerInst', ports: {} }],
      applied: [{ op: 'rebind', scope: ['outer'], name: 'innerInst', ports: {} }],
    },
  ];
  const result = await runEditScenarios(doc0, [outerBinding, innerBinding], scenarios);
  for (const sc of scenarios) {
    const reply = result.replies.get(sc.id);
    assert.equal(reply.status, 'rejected', sc.id + ' must be rejected');
    assert.match(replyCodes(reply), /binding-locked/, sc.id + ' codes: ' + replyCodes(reply));
  }
  assert.equal(result.commitCount, 0);
  assert.deepEqual(result.world.state.bindings, [outerBinding, innerBinding]);
});

// ---- bound instances inside grouping, release and plain-ancestor renames ----

function rootLeaf() {
  return { op: 'k', inputs: ['x'], outputs: ['y'] };
}

function groupSourceDoc() {
  return {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: {
      A: { variables: {}, modules: { i1: boundNode() } },
      B: boundNode(),
      C: rootLeaf(),
    },
  };
}

function groupTargetDoc() {
  return {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: {
      G: {
        variables: {},
        modules: {
          A: { variables: {}, modules: { i1: boundNode() } },
          B: boundNode(),
          C: rootLeaf(),
        },
      },
    },
  };
}

test('edit: group accepts bound instances, plain ancestors and ordinary members together', async () => {
  const doc0 = groupSourceDoc();
  const doc1 = groupTargetDoc();
  const b1 = boundBinding({ instanceId: 'inst_aaaaaaaaaaaa', path: ['A'], name: 'i1' });
  const b2 = boundBinding({ instanceId: 'inst_bbbbbbbbbbbb', path: [], name: 'B' });
  const b1After = { ...clone(b1), path: ['G', 'A'] };
  const b2After = { ...clone(b2), path: ['G'] };
  const applied = [{ op: 'group', scope: [], name: 'G', members: ['A', 'B', 'C'], private: [] }];
  const layout = {
    positions: {
      [pkey(['A'], 'subgraph', 'i1')]: { x: 1, y: 2 },
      [pkey([], 'subgraph', 'B')]: { x: 3, y: 4 },
      [pkey([], 'module', 'C')]: { x: 5, y: 6 },
    },
    edgeStyles: { [ekey(['A'], 'i1', 'inputs', 0, 'x')]: { mode: 'elbow' } },
  };
  const result = await runEditScenarios(doc0, [b1, b2], [{
    id: 'group-mixed', doc: doc1, bindings: [b1After, b2After], plan: applied, applied,
  }], { layout });
  const reply = result.replies.get('group-mixed');
  assert.equal(reply.status, 'applied', replyCodes(reply));
  assert.deepEqual(reply.applied, applied);
  assert.equal(result.commitCount, 1);
  assert.deepEqual(result.states[0].doc, doc1);
  assert.deepEqual(result.states[0].bindings, [b1After, b2After]);
  assert.deepEqual(result.states[0].layout.positions[pkey(['G', 'A'], 'subgraph', 'i1')], { x: 1, y: 2 });
  assert.deepEqual(result.states[0].layout.positions[pkey(['G'], 'subgraph', 'B')], { x: 3, y: 4 });
  assert.deepEqual(result.states[0].layout.positions[pkey(['G'], 'module', 'C')], { x: 5, y: 6 });
  assert.deepEqual(result.states[0].layout.edgeStyles[ekey(['G', 'A'], 'i1', 'inputs', 0, 'x')], { mode: 'elbow' });
});

test('edit: rename of a plain ancestor migrates a bound instance prefix and its layout', async () => {
  const makeOuter = () => ({ variables: {}, modules: { inst: boundNode(), sib: rootLeaf() } });
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { outer: makeOuter(), other: rootLeaf() },
  };
  const doc1 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { outer2: makeOuter(), other: rootLeaf() },
  };
  const binding = boundBinding({ path: ['outer'], name: 'inst' });
  const bindingAfter = { ...clone(binding), path: ['outer2'] };
  const applied = [{ op: 'rename', kind: 'module', scope: [], name: 'outer', to: 'outer2' }];
  const layout = {
    positions: {
      [pkey(['outer'], 'subgraph', 'inst')]: { x: 1, y: 2 },
      [pkey(['outer'], 'module', 'sib')]: { x: 3, y: 4 },
    },
    edgeStyles: { [ekey(['outer'], 'inst', 'inputs', 0, 'x')]: { mode: 'elbow' } },
  };
  const result = await runEditScenarios(doc0, [binding], [{
    id: 'rename-ancestor', doc: doc1, bindings: [bindingAfter], plan: applied, applied,
  }], { layout });
  const reply = result.replies.get('rename-ancestor');
  assert.equal(reply.status, 'applied', replyCodes(reply));
  assert.deepEqual(reply.applied, applied);
  assert.equal(result.commitCount, 1);
  assert.deepEqual(result.states[0].bindings, [bindingAfter]);
  assert.deepEqual(result.states[0].layout.positions[pkey(['outer2'], 'subgraph', 'inst')], { x: 1, y: 2 });
  assert.deepEqual(result.states[0].layout.positions[pkey(['outer2'], 'module', 'sib')], { x: 3, y: 4 });
  assert.deepEqual(result.states[0].layout.edgeStyles[ekey(['outer2'], 'inst', 'inputs', 0, 'x')], { mode: 'elbow' });
});

test('edit: release of a plain ancestor follows real conflict renames and migrates the binding', async () => {
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: {
      G: { variables: {}, modules: { i1: boundNode(), other: rootLeaf() } },
      other: rootLeaf(),
    },
  };
  const doc1 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { i1: boundNode(), other_2: rootLeaf(), other: rootLeaf() },
  };
  const binding = boundBinding({ path: ['G'], name: 'i1' });
  const bindingAfter = { ...clone(binding), path: [] };
  const applied = [{
    op: 'release', scope: [], name: 'G', movedVariables: [],
    movedModules: ['i1', 'other_2'], renamedVariables: [],
    renamedModules: [{ from: 'other', to: 'other_2' }],
  }];
  const layout = {
    positions: {
      [pkey(['G'], 'subgraph', 'i1')]: { x: 7, y: 8 },
      [pkey(['G'], 'module', 'other')]: { x: 9, y: 10 },
    },
    edgeStyles: {},
  };
  const plan = [{ op: 'release', scope: [], name: 'G' }];
  const result = await runEditScenarios(doc0, [binding], [{
    id: 'release-conflict', doc: doc1, bindings: [bindingAfter], plan, applied,
  }], { layout });
  const reply = result.replies.get('release-conflict');
  assert.equal(reply.status, 'applied', replyCodes(reply));
  assert.deepEqual(reply.applied, applied);
  assert.equal(result.commitCount, 1);
  assert.deepEqual(result.states[0].bindings, [bindingAfter]);
  assert.deepEqual(result.states[0].layout.positions[pkey([], 'subgraph', 'i1')], { x: 7, y: 8 });
  assert.deepEqual(result.states[0].layout.positions[pkey([], 'module', 'other_2')], { x: 9, y: 10 });
});

test('edit: a reply cannot populate an unrequested node at a vacated binding path', async () => {
  const doc = boundDoc0();
  const binding = boundBinding();
  const plan = [{ op: 'rename', kind: 'module', name: 'inst', to: 'renamed' }];
  const result = await runEditScenarios(doc, [binding], [{
    id: 'forged-vacancy', plan, applied: plan, bindings: [{ ...binding, name: 'renamed' }],
    doc: { ...doc, modules: { ...doc.modules, inst: rootLeaf(), renamed: doc.modules.inst } },
  }]);
  const reply = result.replies.get('forged-vacancy');
  assert.equal(reply.status, 'rejected');
  assert.match(replyCodes(reply), /binding-locked/);
  assert.equal(result.commitCount, 0);
});

test('edit: release after a rename validates collisions by name, not key iteration order', async () => {
  const a = boundNode(), b = rootLeaf();
  const doc = { version: 2, variables: {}, modules: {
    G: { variables: {}, modules: { old: b, b: a } }, a: b, b,
  } };
  const binding = boundBinding({ path: ['G'], name: 'b' });
  const plan = [
    { op: 'rename', kind: 'module', scope: ['G'], name: 'old', to: 'a' },
    { op: 'release', scope: [], name: 'G' },
  ];
  const applied = [plan[0], { ...plan[1], movedModules: ['a_2', 'b_2'],
    renamedModules: [{ from: 'a', to: 'a_2' }, { from: 'b', to: 'b_2' }],
    movedVariables: [], renamedVariables: [] }];
  const result = await runEditScenarios(doc, [binding], [{
    id: 'release-order', plan, applied, doc: { ...doc, modules: { a: b, b, a_2: b, b_2: a } },
    bindings: [{ ...binding, path: [], name: 'b_2' }],
  }]);
  const reply = result.replies.get('release-order');
  assert.equal(reply.status, 'applied', replyCodes(reply));
});

test('edit: multi-step group, ancestor rename and release migrate bindings by the current path', async () => {
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { inst: boundNode(), z: rootLeaf() },
  };
  const binding = boundBinding();
  const applied = [
    { op: 'group', scope: [], name: 'G', members: ['inst'], private: [] },
    { op: 'rename', kind: 'module', scope: [], name: 'G', to: 'G2' },
    { op: 'release', scope: [], name: 'G2', movedVariables: [], movedModules: ['inst'], renamedVariables: [], renamedModules: [] },
  ];
  const plan = applied.map((entry) => entry.op === 'release' ? { op: 'release', scope: [], name: 'G2' } : clone(entry));
  const layout = {
    positions: { [pkey([], 'subgraph', 'inst')]: { x: 11, y: 12 } },
    edgeStyles: { [ekey([], 'inst', 'inputs', 0, 'x')]: { mode: 'elbow' } },
  };
  const result = await runEditScenarios(doc0, [binding], [{
    id: 'group-rename-release', doc: clone(doc0), bindings: [clone(binding)], plan, applied,
    layout: { positions: { [pkey([], 'module', 'z')]: { x: 99, y: 98 } } },
  }], { layout });
  const reply = result.replies.get('group-rename-release');
  assert.equal(reply.status, 'applied', replyCodes(reply));
  assert.deepEqual(reply.applied, applied);
  assert.equal(result.commitCount, 1);
  assert.deepEqual(result.states[0].doc, doc0);
  assert.deepEqual(result.states[0].bindings, [clone(binding)]);
  assert.deepEqual(result.states[0].layout.positions[pkey([], 'subgraph', 'inst')], { x: 11, y: 12 });
  assert.deepEqual(result.states[0].layout.edgeStyles[ekey([], 'inst', 'inputs', 0, 'x')], { mode: 'elbow' });
  assert.equal(result.states[0].doc.modules.inst !== undefined, true);
  assert.equal(result.states[0].doc.modules.G, undefined);
  assert.equal(result.states[0].doc.modules.G2, undefined);
});

test('edit: a moved bound instance still accepts parent metadata edits at its current path', async () => {
  const doc0 = boundDoc0();
  const b0 = boundBinding();
  const movedNode = { ...boundNode(), description: 'moved' };
  const doc1 = { version: 2, variables: clone(doc0.variables), modules: { other: rootLeaf() } };
  doc1.modules.G = { variables: {}, modules: { inst: movedNode } };
  const b1 = { ...clone(b0), path: ['G'], snapshotDigest: 'c'.repeat(64) };
  const plan = [
    { op: 'group', scope: [], name: 'G', members: ['inst'], private: [] },
    { op: 'describe', kind: 'module', scope: ['G'], name: 'inst', description: 'moved' },
  ];
  const applied = [
    { op: 'group', scope: [], name: 'G', members: ['inst'], private: [] },
    { op: 'describe', kind: 'module', scope: ['G'], name: 'inst', set: true, deleted: false, changed: true },
  ];
  const result = await runEditScenarios(doc0, [b0], [{
    id: 'group-describe', doc: doc1, bindings: [b1], plan, applied,
  }]);
  const reply = result.replies.get('group-describe');
  assert.equal(reply.status, 'applied', replyCodes(reply));
  assert.equal(result.commitCount, 1);
  assert.equal(result.states[0].doc.modules.G.modules.inst.description, 'moved');
  assert.deepEqual(result.states[0].bindings, [b1]);
});

test('edit: release cannot dissolve a bound instance itself', async () => {
  const doc0 = boundDoc0();
  const b0 = boundBinding();
  const applied = [{ op: 'release', scope: [], name: 'inst' }];
  const result = await runEditScenarios(doc0, [b0], [{
    id: 'release-instance', doc: clone(doc0), bindings: [b0], plan: applied, applied,
  }]);
  const reply = result.replies.get('release-instance');
  assert.equal(reply.status, 'rejected', 'release of an instance must be rejected');
  assert.match(replyCodes(reply), /binding-locked/);
  assert.equal(result.commitCount, 0);
  assert.deepEqual(result.world.state.bindings, [b0]);
});

test('edit: forged release movedModules/renamedModules paths are rejected', async () => {
  const makeDoc = (modules, variables) => ({ version: 2, variables, modules });
  const vars = { x: { dtype: 'float32' }, y: { dtype: 'float32' } };
  const baseDoc = makeDoc({ G: { variables: {}, modules: { i1: boundNode() } }, z: rootLeaf() }, clone(vars));
  const binding = boundBinding({ path: ['G'], name: 'i1' });
  const forgedRenameDoc = makeDoc({ i1_2: boundNode(), z: rootLeaf() }, clone(vars));
  const forgedRenameBinding = { ...clone(binding), path: [], name: 'i1_2' };
  const conflictDoc = makeDoc({ evil: boundNode(), i1: rootLeaf(), z: rootLeaf() }, clone(vars));
  const conflictBinding = { ...clone(binding), path: [], name: 'evil' };
  const scenarios = [
    {
      id: 'forged-rename', doc: forgedRenameDoc, bindings: [forgedRenameBinding],
      plan: [{ op: 'release', scope: [], name: 'G' }],
      applied: [{ op: 'release', scope: [], name: 'G', movedVariables: [],
        movedModules: ['i1_2'], renamedVariables: [], renamedModules: [{ from: 'i1', to: 'i1_2' }] }],
      expect: /invalid-release/,
    },
    {
      id: 'forged-conflict-name', doc: conflictDoc, bindings: [conflictBinding],
      plan: [{ op: 'release', scope: [], name: 'G' }],
      applied: [{ op: 'release', scope: [], name: 'G', movedVariables: [],
        movedModules: ['evil'], renamedVariables: [], renamedModules: [{ from: 'i1', to: 'evil' }] }],
      expect: /invalid-release/,
    },
  ];
  const result = await runEditScenarios(baseDoc, [binding], scenarios);
  for (const sc of scenarios) {
    const reply = result.replies.get(sc.id);
    assert.equal(reply.status, 'rejected', sc.id + ' must be rejected');
    assert.match(replyCodes(reply), sc.expect, sc.id + ' codes: ' + replyCodes(reply));
  }
  assert.equal(result.commitCount, 0);
  assert.deepEqual(result.world.state.bindings, [binding]);

  // A forged movedModules list that omits a real sibling child is rejected too.
  const twoChildDoc = makeDoc({ G: { variables: {}, modules: { i1: boundNode(), i2: rootLeaf() } }, z: rootLeaf() }, clone(vars));
  const movedAfterDoc = makeDoc({ i1: boundNode(), i2: rootLeaf(), z: rootLeaf() }, clone(vars));
  const movedResult = await runEditScenarios(twoChildDoc, [binding], [{
    id: 'forged-moved', doc: movedAfterDoc, bindings: [{ ...clone(binding), path: [] }],
    plan: [{ op: 'release', scope: [], name: 'G' }],
    applied: [{ op: 'release', scope: [], name: 'G', movedVariables: [],
      movedModules: ['i1'], renamedVariables: [], renamedModules: [] }],
  }]);
  const movedReply = movedResult.replies.get('forged-moved');
  assert.equal(movedReply.status, 'rejected', 'forged movedModules must be rejected');
  assert.match(replyCodes(movedReply), /invalid-release/);
  assert.equal(movedResult.commitCount, 0);
  assert.deepEqual(movedResult.world.state.bindings, [binding]);
});

test('edit: release that would rewrite a binding port variable is rejected as a whole', async () => {
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: {
      G: {
        variables: { x: { dtype: 'float32' } },
        modules: { i1: { variables: {}, modules: { leaf: { op: 'k', inputs: [], outputs: [] } } } },
      },
    },
  };
  const binding = boundBinding({
    path: ['G'], name: 'i1', ports: { p_x: 'x' },
    portOrder: [{ portId: 'p_x', direction: 'input', name: 'X' }],
  });
  const doc1 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' }, x_2: { dtype: 'float32' } },
    modules: { i1: { variables: {}, modules: { leaf: { op: 'k', inputs: [], outputs: [] } } } },
  };
  const applied = [{ op: 'release', scope: [], name: 'G', movedVariables: ['x_2'],
    movedModules: ['i1'], renamedVariables: [{ from: 'x', to: 'x_2' }], renamedModules: [] }];
  const result = await runEditScenarios(doc0, [binding], [{
    id: 'release-port-rewrite', doc: doc1, bindings: [binding],
    plan: [{ op: 'release', scope: [], name: 'G' }], applied,
  }]);
  const reply = result.replies.get('release-port-rewrite');
  assert.equal(reply.status, 'rejected', 'release rewriting a binding port must be rejected');
  assert.match(replyCodes(reply), /invalid-release/);
  assert.equal(result.commitCount, 0);
  assert.deepEqual(result.world.state.bindings, [binding]);
});

test('edit: after grouping, ancestor metadata/delete/put and inside layout stay rejected', async () => {
  const doc0 = boundDoc0();
  const b0 = boundBinding();
  const groupedDoc = () => {
    return {
      version: 2,
      variables: clone(doc0.variables),
      modules: { G: { variables: {}, modules: { inst: boundNode() } }, other: rootLeaf() },
    };
  };
  const groupedBinding = { ...clone(b0), path: ['G'], snapshotDigest: 'c'.repeat(64) };
  const groupStep = { op: 'group', scope: [], name: 'G', members: ['inst'], private: [] };
  const describeTarget = groupedDoc(); describeTarget.modules.G.description = 'note';
  const paramsTarget = groupedDoc(); paramsTarget.modules.G.params = { p: 1 };
  const putTarget = groupedDoc(); putTarget.modules.G.modules.inst = rootLeaf();
  const scenarios = [
    {
      id: 'ancestor-describe', doc: describeTarget, bindings: [groupedBinding],
      plan: [clone(groupStep), { op: 'describe', kind: 'module', scope: [], name: 'G', description: 'note' }],
      applied: [clone(groupStep), { op: 'describe', kind: 'module', scope: [], name: 'G', set: true }],
      expect: /binding-locked/,
    },
    {
      id: 'ancestor-delete', doc: groupedDoc(), bindings: [groupedBinding],
      plan: [clone(groupStep), { op: 'delete_selection', scope: [], items: [{ kind: 'subgraph', name: 'G' }] }],
      applied: [clone(groupStep), { op: 'delete_selection', scope: [], items: [{ kind: 'subgraph', name: 'G' }] }],
      expect: /binding-locked/,
    },
    {
      id: 'ancestor-params', doc: paramsTarget, bindings: [groupedBinding],
      plan: [clone(groupStep), { op: 'params', kind: 'scope', scope: ['G'], value: { p: 1 } }],
      applied: [clone(groupStep), { op: 'params', kind: 'scope', scope: ['G'], value: { p: 1 } }],
      expect: /binding-locked/,
    },
    {
      id: 'moved-root-put', doc: putTarget, bindings: [groupedBinding],
      plan: [clone(groupStep), { op: 'put', kind: 'module', scope: ['G'], name: 'inst', value: rootLeaf() }],
      applied: [clone(groupStep), { op: 'put', kind: 'module', scope: ['G'], name: 'inst', value: rootLeaf() }],
      expect: /binding-locked/,
    },
    {
      id: 'moved-root-layout', doc: groupedDoc(), bindings: [groupedBinding],
      plan: [clone(groupStep)],
      applied: [clone(groupStep)],
      layout: { positions: { [pkey(['G', 'inst'], 'module', 'leafA')]: { x: 1, y: 2 } } },
      expect: /binding-locked/,
    },
  ];
  const result = await runEditScenarios(doc0, [b0], scenarios);
  for (const sc of scenarios) {
    const reply = result.replies.get(sc.id);
    assert.equal(reply.status, 'rejected', sc.id + ' must be rejected');
    assert.match(replyCodes(reply), sc.expect, sc.id + ' codes: ' + replyCodes(reply));
  }
  assert.equal(result.commitCount, 0);
  assert.equal(result.applyInputs.length, 0);
  assert.deepEqual(result.world.state.doc, doc0);
  assert.deepEqual(result.world.state.bindings, [b0]);
});

test('edit: a binding that does not follow a group move is rejected', async () => {
  const doc0 = groupSourceDoc();
  const moveDoc = groupTargetDoc();
  const b1 = boundBinding({ instanceId: 'inst_aaaaaaaaaaaa', path: ['A'], name: 'i1' });
  const b2 = boundBinding({ instanceId: 'inst_bbbbbbbbbbbb', path: [], name: 'B' });
  const keepB1 = clone(b1);
  const movedB2 = { ...clone(b2), path: ['G'] };
  const emptyG = { version: 2, variables: clone(moveDoc.variables), modules: { G: { variables: {}, modules: {} }, C: rootLeaf() } };
  const scenarios = [
    { id: 'binding-not-migrated', doc: moveDoc, bindings: [keepB1, movedB2],
      plan: [{ op: 'group', scope: [], name: 'G', members: ['A', 'B', 'C'], private: [] }],
      applied: [{ op: 'group', scope: [], name: 'G', members: ['A', 'B', 'C'], private: [] }],
      expect: /bindings-changed/ },
    { id: 'binding-target-missing', doc: emptyG, bindings: [b1, movedB2],
      plan: [{ op: 'group', scope: [], name: 'G', members: ['A', 'B', 'C'], private: [] }],
      applied: [{ op: 'group', scope: [], name: 'G', members: ['A', 'B', 'C'], private: [] }],
      expect: /binding-locked/ },
  ];
  const result = await runEditScenarios(doc0, [b1, b2], scenarios);
  for (const sc of scenarios) {
    const reply = result.replies.get(sc.id);
    assert.equal(reply.status, 'rejected', sc.id + ' must be rejected');
    assert.match(replyCodes(reply), sc.expect, sc.id + ' codes: ' + replyCodes(reply));
  }
  assert.equal(result.commitCount, 0);
  assert.equal(result.applyInputs.length, 0);
  assert.deepEqual(result.world.state.bindings, [b1, b2]);
});

test('edit: deleting a bound root does not block a later unrelated sibling step', async () => {
  const doc0 = boundDoc0();
  const b0 = boundBinding();
  const doc1 = {
    version: 2,
    variables: clone(doc0.variables),
    modules: { other: { op: 'k', inputs: ['x'], outputs: ['y'], description: 'sib' } },
  };
  const plan = [
    { op: 'delete_selection', scope: [], items: [{ kind: 'subgraph', name: 'inst' }] },
    { op: 'describe', kind: 'module', scope: [], name: 'other', description: 'sib' },
  ];
  const applied = [
    { op: 'delete_selection', scope: [], items: [{ kind: 'subgraph', name: 'inst' }] },
    { op: 'describe', kind: 'module', scope: [], name: 'other', description: 'sib' },
  ];
  const result = await runEditScenarios(doc0, [b0], [{
    id: 'delete-then-sibling', doc: doc1, bindings: [], plan, applied,
  }]);
  const reply = result.replies.get('delete-then-sibling');
  assert.equal(reply.status, 'applied', replyCodes(reply));
  assert.equal(result.commitCount, 1);
  assert.deepEqual(result.states[0].bindings, []);
  assert.equal(result.states[0].doc.modules.inst, undefined);
  assert.equal(result.states[0].doc.modules.other.description, 'sib');
});
test('edit: a double-binding outer root cannot rename directly but may move with a group', async () => {
  const innerNode = () => ({ variables: {}, modules: { leaf: rootLeaf() } });
  const outerNode = () => ({ variables: {}, modules: { inner: innerNode(), sib: rootLeaf() } });
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { outer: outerNode(), other: rootLeaf() },
  };
  const outerBinding = boundBinding({ instanceId: 'inst_111111111111', path: [], name: 'outer', ports: {}, portOrder: [] });
  const innerBinding = boundBinding({ instanceId: 'inst_222222222222', path: ['outer'], name: 'inner', ports: {}, portOrder: [] });
  const renamedDoc = {
    version: 2,
    variables: clone(doc0.variables),
    modules: { outer2: outerNode(), other: rootLeaf() },
  };
  const renamedBindings = [
    { ...clone(outerBinding), name: 'outer2' },
    { ...clone(innerBinding), path: ['outer2'] },
  ];
  const renamed = await runEditScenarios(doc0, [outerBinding, innerBinding], [{
    id: 'outer-rename', doc: renamedDoc, bindings: renamedBindings,
    plan: [{ op: 'rename', kind: 'module', scope: [], name: 'outer', to: 'outer2' }],
    applied: [{ op: 'rename', kind: 'module', scope: [], name: 'outer', to: 'outer2' }],
  }]);
  const rejected = renamed.replies.get('outer-rename');
  assert.equal(rejected.status, 'rejected', 'outer binding root with a nested binding must not rename directly');
  assert.match(replyCodes(rejected), /binding-locked/);
  assert.equal(renamed.commitCount, 0);
  assert.deepEqual(renamed.world.state.bindings, [outerBinding, innerBinding]);

  const groupedDoc = {
    version: 2,
    variables: clone(doc0.variables),
    modules: { G: { variables: {}, modules: { outer: outerNode() } }, other: rootLeaf() },
  };
  const groupStep = { op: 'group', scope: [], name: 'G', members: ['outer'], private: [] };
  const groupedBindings = [
    { ...clone(outerBinding), path: ['G'] },
    { ...clone(innerBinding), path: ['G', 'outer'] },
  ];
  const grouped = await runEditScenarios(doc0, [outerBinding, innerBinding], [{
    id: 'outer-group', doc: groupedDoc, bindings: groupedBindings,
    plan: [clone(groupStep)], applied: [clone(groupStep)],
  }]);
  const appliedGroup = grouped.replies.get('outer-group');
  assert.equal(appliedGroup.status, 'applied', replyCodes(appliedGroup));
  assert.deepEqual(grouped.states[0].bindings, groupedBindings);
});

test('edit: put of a same-name plain module then release renames the moved instance', async () => {
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { inst: boundNode(), other: rootLeaf() },
  };
  const binding = boundBinding();
  const docAfterPut = {
    version: 2,
    variables: clone(doc0.variables),
    modules: { G: { variables: {}, modules: { inst: boundNode() } }, other: rootLeaf(), inst: rootLeaf() },
  };
  const docFinal = {
    version: 2,
    variables: clone(doc0.variables),
    modules: { inst_2: boundNode(), other: rootLeaf(), inst: rootLeaf() },
  };
  const plan = [
    { op: 'group', scope: [], name: 'G', members: ['inst'], private: [] },
    { op: 'put', kind: 'module', scope: [], name: 'inst', value: rootLeaf() },
    { op: 'release', scope: [], name: 'G' },
  ];
  const applied = [
    { op: 'group', scope: [], name: 'G', members: ['inst'], private: [] },
    { op: 'put', kind: 'module', scope: [], name: 'inst', created: true, replaced: false },
    { op: 'release', scope: [], name: 'G', movedVariables: [], movedModules: ['inst_2'],
      renamedVariables: [], renamedModules: [{ from: 'inst', to: 'inst_2' }] },
  ];
  const bindingAfter = { ...clone(binding), path: [], name: 'inst_2' };
  const result = await runEditScenarios(doc0, [binding], [{
    id: 'put-release-rename', doc: docFinal, bindings: [bindingAfter], plan, applied,
  }]);
  const reply = result.replies.get('put-release-rename');
  assert.equal(reply.status, 'applied', replyCodes(reply));
  assert.equal(result.commitCount, 1);
  assert.deepEqual(result.states[0].bindings, [bindingAfter]);
  assert.deepEqual(result.states[0].doc.modules.inst_2, boundNode());
  assert.deepEqual(result.states[0].doc.modules.inst, rootLeaf());
});

test('edit: release cannot recreate a path reserved by an earlier root rename', async () => {
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { inst: boundNode(), G: { variables: {}, modules: { inst: rootLeaf() } }, other: rootLeaf() },
  };
  const binding = boundBinding();
  const docFinal = {
    version: 2,
    variables: clone(doc0.variables),
    modules: { inst2: boundNode(), inst: rootLeaf(), other: rootLeaf() },
  };
  const plan = [
    { op: 'rename', kind: 'module', scope: [], name: 'inst', to: 'inst2' },
    { op: 'release', scope: [], name: 'G' },
  ];
  const applied = [
    { op: 'rename', kind: 'module', scope: [], name: 'inst', to: 'inst2' },
    { op: 'release', scope: [], name: 'G', movedVariables: [], movedModules: ['inst'],
      renamedVariables: [], renamedModules: [] },
  ];
  const result = await runEditScenarios(doc0, [binding], [{
    id: 'release-reserved-path', doc: docFinal, bindings: [{ ...clone(binding), name: 'inst2' }], plan, applied,
  }]);
  const reply = result.replies.get('release-reserved-path');
  assert.equal(reply.status, 'rejected', 'release must not recreate a reserved root path');
  assert.match(replyCodes(reply), /binding-locked|invalid-release/);
  assert.equal(result.commitCount, 0);
  assert.deepEqual(result.world.state.bindings, [binding]);
});

test('edit: layout inside an intermediate binding path stays rejected after it moves again', async () => {
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { inst: boundNode(), z: rootLeaf() },
  };
  const binding = boundBinding();
  const plan = [
    { op: 'group', scope: [], name: 'G', members: ['inst'], private: [] },
    { op: 'release', scope: [], name: 'G' },
  ];
  const applied = [
    { op: 'group', scope: [], name: 'G', members: ['inst'], private: [] },
    { op: 'release', scope: [], name: 'G', movedVariables: [], movedModules: ['inst'],
      renamedVariables: [], renamedModules: [] },
  ];
  const layout = { positions: { [pkey(['G', 'inst'], 'module', 'leafA')]: { x: 1, y: 2 } } };
  const result = await runEditScenarios(doc0, [binding], [{
    id: 'layout-intermediate', doc: clone(doc0), bindings: [clone(binding)], plan, applied, layout,
  }]);
  const reply = result.replies.get('layout-intermediate');
  assert.equal(reply.status, 'rejected', 'layout inside a transient binding root must be rejected');
  assert.match(replyCodes(reply), /binding-locked/);
  assert.equal(result.commitCount, 0);
});


test('edit: single-step rebind rewrites external leaf uses and ports only; forged or partial rewrites are rejected', async () => {
  const makeDoc = () => ({
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' }, z: { dtype: 'float32' } },
    modules: {
      inst: {
        variables: { t: { dtype: 'float32' } },
        modules: {
          a: { op: 'k', inputs: ['x'], outputs: ['t'] },
          b: { op: 'k', inputs: ['x'], outputs: ['y'] },
        },
      },
      other: { op: 'k', inputs: ['x'], outputs: ['y'] },
    },
  });
  const doc0 = makeDoc();
  const b0 = boundBinding({ snapshotDigest: 'b'.repeat(64), ports: { p_x: 'x', p_y: 'y' } });
  const rewritten = clone(doc0);
  rewritten.modules.inst.modules.a.inputs = ['z'];
  rewritten.modules.inst.modules.b.inputs = ['z'];
  const reboundBinding = { ...clone(b0), ports: { p_x: 'z', p_y: 'y' }, snapshotDigest: 'f'.repeat(64) };
  const step = { op: 'rebind', scope: [], name: 'inst', ports: { p_x: 'z' } };
  const partial = clone(doc0);
  partial.modules.inst.modules.a.inputs = ['z'];
  const shadowDoc = clone(rewritten);
  shadowDoc.modules.inst.variables.z = { dtype: 'float32' };
  const scenarios = [
    {
      id: 'rebind-ok', doc: rewritten, bindings: [reboundBinding], plan: [clone(step)], applied: [clone(step)],
      commitHandle: 'h-rebind-ok',
    },
    {
      id: 'rebind-combined', doc: rewritten, bindings: [reboundBinding],
      plan: [clone(step), { op: 'describe', kind: 'module', scope: ['inst'], name: 'a', description: 'x' }],
      applied: [clone(step), { op: 'describe', kind: 'module', scope: ['inst'], name: 'a', description: 'x' }],
      expect: /invalid-rebind/,
    },
    {
      id: 'rebind-unknown-port', doc: rewritten, bindings: [reboundBinding],
      plan: [{ op: 'rebind', scope: [], name: 'inst', ports: { p_q: 'z' } }],
      applied: [{ op: 'rebind', scope: [], name: 'inst', ports: { p_q: 'z' } }],
      expect: /invalid-rebind/,
    },
    {
      id: 'rebind-invisible', doc: rewritten, bindings: [reboundBinding],
      plan: [{ op: 'rebind', scope: [], name: 'inst', ports: { p_x: 'w' } }],
      applied: [{ op: 'rebind', scope: [], name: 'inst', ports: { p_x: 'w' } }],
      expect: /invalid-rebind/,
    },
    {
      id: 'rebind-shadowed', doc: shadowDoc, bindings: [reboundBinding],
      plan: [clone(step)], applied: [clone(step)],
      expect: /invalid-rebind/,
    },
    {
      id: 'rebind-partial', doc: partial, bindings: [reboundBinding],
      plan: [clone(step)], applied: [clone(step)],
      expect: /invalid-rebind/,
    },
    {
      id: 'rebind-stale-ports', doc: rewritten, bindings: [b0],
      plan: [clone(step)], applied: [clone(step)],
      expect: /bindings-changed/,
    },
    {
      id: 'rebind-noop', doc: clone(doc0), bindings: [b0],
      plan: [{ op: 'rebind', scope: [], name: 'inst', ports: { p_x: 'x' } }],
      applied: [{ op: 'rebind', scope: [], name: 'inst', ports: { p_x: 'x' } }],
      expect: /invalid-rebind/,
    },
    {
      id: 'rebind-empty', doc: clone(doc0), bindings: [b0],
      plan: [{ op: 'rebind', scope: [], name: 'inst', ports: {} }],
      applied: [{ op: 'rebind', scope: [], name: 'inst', ports: {} }],
      expect: /invalid-rebind/,
    },
    {
      id: 'rebind-applied-mismatch', doc: rewritten, bindings: [reboundBinding],
      plan: [clone(step)],
      applied: [{ op: 'rebind', scope: [], name: 'inst', ports: { p_x: 'y' } }],
      expect: /applied-mismatch/,
    },
  ];
  const valid = await runEditScenarios(doc0, [b0], [scenarios[0]]);
  const result = await runEditScenarios(doc0, [b0], scenarios.slice(1));
  const ok = valid.replies.get('rebind-ok');
  assert.equal(ok.status, 'applied', replyCodes(ok));
  assert.deepEqual(ok.applied, [clone(step)]);
  assert.equal(valid.applyInputs[0].handle, 'h-rebind-ok');
  assert.deepEqual(valid.states[0].bindings[0].ports, { p_x: 'z', p_y: 'y' });
  assert.deepEqual(valid.states[0].doc.modules.inst.modules.a.inputs, ['z']);
  assert.deepEqual(valid.states[0].doc.modules.inst.modules.b.inputs, ['z']);
  assert.equal(valid.commitCount, 1);
  for (const sc of scenarios.slice(1)) {
    const reply = result.replies.get(sc.id);
    assert.equal(reply.status, 'rejected', sc.id + ' must be rejected');
    assert.match(replyCodes(reply), sc.expect, sc.id + ' codes: ' + replyCodes(reply));
  }
  assert.equal(result.commitCount, 0);
  assert.equal(result.applyInputs.length, 0);
});

test('edit: a binding-changing commit without a trusted handle is not adopted', async () => {
  const doc0 = boundDoc0();
  const b0 = boundBinding();
  const d1 = clone(doc0); d1.modules.inst.description = 'new';
  const b1 = { ...clone(b0), snapshotDigest: 'c'.repeat(64) };
  const scenario = {
    id: 'missing-handle', doc: d1, bindings: [b1], commitHandle: null,
    plan: [{ op: 'describe', kind: 'module', scope: [], name: 'inst', description: 'new' }],
    applied: [{ op: 'describe', scope: [], kind: 'module', name: 'inst', set: true }],
  };
  const result = await runEditScenarios(doc0, [b0], [scenario]);
  const reply = result.replies.get('missing-handle');
  assert.equal(reply.status, 'rejected');
  assert.match(replyCodes(reply), /commit-failed/);
  assert.equal(result.commitCount, 1);
  assert.equal(result.applyInputs.length, 0);
  assert.deepEqual(result.world.state.doc, doc0);
  assert.deepEqual(result.world.state.bindings, [b0]);
});

test('rebind: unicode and prototype-like variable names are safe mapping keys', () => {
  const base = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: { inst: { variables: {}, modules: { a: { op: 'k', inputs: ['x'], outputs: ['y'] } } } },
  };
  const binding = boundBinding({ snapshotDigest: 'b'.repeat(64), ports: { p_x: 'x', p_y: 'y' } });
  const unicodeDoc = clone(base);
  unicodeDoc.variables['新变量'] = { dtype: 'float32' };
  unicodeDoc.modules.inst.modules.a.inputs = ['新变量'];
  const unicodeBinding = { ...clone(binding), ports: { p_x: '新变量', p_y: 'y' }, snapshotDigest: 'c'.repeat(64) };
  const unicodeStep = { op: 'rebind', scope: [], name: 'inst', ports: { p_x: '新变量' } };
  assert.deepEqual(validateEditCandidate({
    oldSnapshot: { doc: base, bindings: [binding] },
    payload: { doc: unicodeDoc, subgraphs: { bindings: [unicodeBinding] } },
    plan: [clone(unicodeStep)], applied: [clone(unicodeStep)], layoutPatches: [{}],
  }), []);

  // JSON.parse creates a real own "__proto__" variable declaration; a plain
  // object mapping would silently drop that old -> new rewrite.
  const protoDoc = {
    version: 2,
    variables: JSON.parse('{"x":{"dtype":"float32"},"y":{"dtype":"float32"},"__proto__":{"dtype":"float32"}}'),
    modules: { inst: clone(base.modules.inst) },
  };
  const protoAfter = clone(protoDoc);
  protoAfter.modules.inst.modules.a.inputs = ['__proto__'];
  const protoBinding = { ...clone(binding), ports: { p_x: '__proto__', p_y: 'y' }, snapshotDigest: 'd'.repeat(64) };
  const protoStep = { op: 'rebind', scope: [], name: 'inst', ports: { p_x: '__proto__' } };
  assert.deepEqual(validateEditCandidate({
    oldSnapshot: { doc: protoDoc, bindings: [binding] },
    payload: { doc: protoAfter, subgraphs: { bindings: [protoBinding] } },
    plan: [clone(protoStep)], applied: [clone(protoStep)], layoutPatches: [{}],
  }), []);
});

// ---- loss recovery, expiry, auth and timing --------------------------------------

test('commit response loss: the same commit is retried idempotently and applied exactly once', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1 });
  const oldRevision = computeRevision(world.state);
  const newRevision = computeRevision({ doc: scenario.doc1, bindings: [], layout: scenario.expectedLayout, drafts: [] });
  const timers = makeTimers();
  const request = { reqId: 'loss1', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  let gave = false; let commitCount = 0;
  const commitBodies = [];
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { if (gave) return { ok: true, request: null }; gave = true; return { ok: true, request }; }
    if (url === '/api/ai/plan/prepare') return { ok: true, prepareId: 'p-loss', payload: scenario.payload, layout: clone(scenario.patch) };
    if (url === '/api/ai/plan/commit') { commitCount += 1; commitBodies.push(body); if (commitCount === 1) return { __throw: true, message: 'response lost' }; return { ok: true, payload: scenario.payload }; }
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start(); await live.pollNow();
  assert.equal(commitCount, 2);
  assert.deepEqual(commitBodies[0], commitBodies[1]);
  assert.equal(commitBodies[0].prepareId, 'p-loss'); assert.equal(commitBodies[0].revision, newRevision);
  assert.equal(transport.byUrl('/api/ai/plan/prepare').length, 1);
  assert.equal(world.calls.applyEdit.length, 1);
  assert.equal(transport.byUrl('/api/ai/reply').length, 1);
  assert.equal(transport.lastReply().result.status, 'applied');
  assert.equal(world.calls.exclusive, 1);
});

test('reply response loss: a redelivered request resends the same reply without rerunning prepare/commit/apply', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1 });
  const oldRevision = computeRevision(world.state);
  const timers = makeTimers();
  const request = { reqId: 'rep-loss', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  let current = request; let replyCount = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: current };
    if (url === '/api/ai/plan/prepare') return { ok: true, prepareId: 'p-rep', payload: scenario.payload, layout: clone(scenario.patch) };
    if (url === '/api/ai/plan/commit') return { ok: true, payload: scenario.payload };
    if (url === '/api/ai/reply') { replyCount += 1; if (replyCount === 1) return { __throw: true, message: 'reply lost' }; current = null; return { ok: true }; }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(world.calls.applyEdit.length, 1);
  assert.equal(transport.byUrl('/api/ai/reply').length, 1);
  assert.equal(world.calls.applyEdit[0].payload.doc.variables.z !== undefined, true);
  const firstReply = transport.byUrl('/api/ai/reply')[0].body;
  await live.pollNow();
  assert.equal(transport.byUrl('/api/ai/reply').length, 2);
  assert.deepEqual(transport.byUrl('/api/ai/reply')[1].body, firstReply, 'redelivered reply is identical');
  assert.equal(transport.byUrl('/api/ai/plan/prepare').length, 1);
  assert.equal(transport.byUrl('/api/ai/plan/commit').length, 1);
  assert.equal(world.calls.applyEdit.length, 1);
  await live.pollNow();
  assert.equal(transport.byUrl('/api/ai/reply').length, 2);
});

test('expiry: owner rejects an expired request before prepare, and a clock advance before commit stops at expired', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1 });
  const oldRevision = computeRevision(world.state);
  const timers = makeTimers();
  const expiredReq = { reqId: 'x1', op: 'edit', args: { plan: [{ op: 'solve', value: true }] }, ifRevision: oldRevision, expiresAt: timers.now() };
  const racingReq = { reqId: 'x2', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 5000 };
  const queue = [expiredReq, racingReq];
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: queue.shift() || null };
    if (url === '/api/ai/plan/prepare') { timers.setNow(timers.now() + 6000); return { ok: true, prepareId: 'p-racing', payload: scenario.payload, layout: clone(scenario.patch) }; }
    if (url === '/api/ai/plan/commit') throw new Error('expired request must not commit');
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  let reply = transport.lastReply();
  assert.equal(reply.reqId, 'x1'); assert.equal(reply.result.status, 'expired');
  assert.equal(transport.byUrl('/api/ai/plan/prepare').length, 0, 'expired before prepare');
  await live.pollNow();
  reply = transport.lastReply();
  assert.equal(reply.reqId, 'x2'); assert.equal(reply.result.status, 'expired');
  assert.equal(transport.byUrl('/api/ai/plan/prepare').length, 1);
  assert.equal(transport.byUrl('/api/ai/plan/commit').length, 0);
  assert.equal(world.calls.applyEdit.length, 0);
  assert.deepEqual(world.state.doc, scenario.doc0);
});

test('disabling authorization stops polling but keeps bootId for history restore; new boot replaces it', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 7 });
  const timers = makeTimers(); const document = makeDocument(); const window = makeWindow();
  const restorePayload = { ok: true, doc: baseDoc(), shapes: {}, scope_shapes: {}, subgraphs: { bindings: [] } };
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: null };
    if (url === '/api/ai/history/restore') return { ok: true, payload: restorePayload };
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document, window, timers });
  await live.start();
  assert.equal(timers.entries().length > 0, true);
  document.dispatch('variai-ai-status', { detail: { ok: true, bootId: 'b1', enabled: false } });
  await settle();
  assert.equal(timers.entries().length, 0, 'disable clears the poll timer');
  const beforeNext = transport.byUrl('/api/ai/next').length;
  await live.pollNow();
  assert.equal(transport.byUrl('/api/ai/next').length, beforeNext, 'disabled controller does not call next');
  // history/restore remains available while the authorization switch is off.
  const restored = await live.restore('h-opaque', 'undo', 7);
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.payload, restorePayload);
  const restoreCall = transport.byUrl('/api/ai/history/restore')[0];
  assert.deepEqual(restoreCall.body, { bootId: 'b1', handle: 'h-opaque', direction: 'undo', epoch: 7 });
  // A new enabled status with a new boot resumes polling on that boot.
  document.dispatch('variai-ai-status', { detail: { ok: true, bootId: 'b2', enabled: true } });
  await settle();
  await live.pollNow();
  const nextCalls = transport.byUrl('/api/ai/next');
  assert.equal(nextCalls[nextCalls.length - 1].body.bootId, 'b2');
  // stop() is page teardown: timers/listeners go away, but the last boot stays for restore.
  live.stop();
  const timersAfterStop = timers.entries().length;
  assert.equal(timersAfterStop, 0);
  document.dispatch('variai-ai-status', { detail: { ok: true, bootId: 'b3', enabled: true } });
  await settle();
  const afterStop = await live.restore('h-opaque', 'redo', 7);
  assert.equal(afterStop.ok, true);
  assert.equal(transport.byUrl('/api/ai/history/restore')[1].body.bootId, 'b2');
  // start() after stop refreshes status and resumes with the current boot.
  await live.start();
  await live.pollNow();
  const resumed = transport.byUrl('/api/ai/next');
  assert.equal(resumed[resumed.length - 1].body.bootId, 'b1');
});

test('timing: visible/hidden delays, focus wake, and single-flight poll reentry', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 1 });
  const timers = makeTimers(); const document = makeDocument(); const window = makeWindow();
  let nextResolve = null; let nextCalls = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { nextCalls += 1; if (nextCalls === 1) return { ok: true, request: null }; return { __response: new Promise((resolve) => { nextResolve = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, request: null }) }); }) }; }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document, window, timers });
  await live.start();
  await settle();
  assert.equal(timers.entries().length, 1);
  assert.equal(timers.entries()[0].ms, 0);
  await live.pollNow();
  assert.equal(nextCalls, 1);
  assert.equal(timers.entries().length, 1);
  assert.equal(timers.entries()[0].ms, 400, 'visible empty poll schedules 400ms');
  document.setVisible(false); document.dispatch('visibilitychange', {});
  assert.equal(timers.entries()[0].ms, 2000, 'hidden pauses to 2000ms');
  document.setVisible(true); document.dispatch('visibilitychange', {});
  assert.equal(timers.entries()[0].ms, 0, 'becoming visible wakes immediately');
  window.dispatch('focus', {});
  assert.equal(timers.entries()[0].ms, 0, 'focus wakes immediately');
  // Single-flight: a second poll while next is pending shares the first request.
  const p1 = live.pollNow();
  await settle(2);
  const p2 = live.pollNow();
  await settle(2);
  assert.equal(nextCalls, 2, 'no overlapping next request');
  nextResolve();
  await Promise.all([p1, p2]);
  assert.equal(nextCalls, 2);
});

test('cancel during prepare aborts before commit; disable after commit still adopts', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1 });
  const oldRevision = computeRevision(world.state);
  const timers = makeTimers(); const document = makeDocument(); const window = makeWindow();
  const request = { reqId: 'abort1', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  const pendingPrepare = deferred();
  let gave = false; let prepareSeen = false;
  const transport = makeTransport(async ({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { if (gave) return { ok: true, request: null }; gave = true; return { ok: true, request }; }
    if (url === '/api/ai/plan/prepare') { prepareSeen = true; return { __response: pendingPrepare.promise }; }
    if (url === '/api/ai/plan/commit') throw new Error('commit must not be called after disable');
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document, window, timers });
  await live.start();
  const polling = live.pollNow();
  await settle(4);
  assert.equal(prepareSeen, true);
  document.dispatch('variai-ai-status', { detail: { ok: true, bootId: 'b1', enabled: false } });
  pendingPrepare.resolve({ ok: true, status: 200, json: async () => ({ ok: true, prepareId: 'p-abort', payload: scenario.payload, layout: clone(scenario.patch) }) });
  await polling;
  assert.equal(transport.byUrl('/api/ai/plan/commit').length, 0);
  assert.equal(world.calls.applyEdit.length, 0);
  assert.deepEqual(world.state.doc, scenario.doc0);
  const abortReply = transport.byUrl('/api/ai/reply');
  if (abortReply.length) assert.equal(abortReply[abortReply.length - 1].body.result.status, 'expired');
});

test('restore: passes through native errors and validates malformed requests', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 2 });
  const timers = makeTimers();
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/history/restore') return { ok: false, status: 'stale', errors: [{ path: 'handle', code: 'stale', message: '句柄已失效' }] };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  const badDir = await live.restore('h1', 'sideways', 2);
  assert.equal(badDir.ok, false); assert.equal(badDir.status, 'rejected');
  assert.equal(transport.byUrl('/api/ai/history/restore').length, 0);
  const failed = await live.restore('h1', 'undo', 2);
  assert.equal(failed.ok, false); assert.equal(failed.status, 'stale');
  assert.equal(failed.errors[0].message, '句柄已失效');
  assert.equal(transport.byUrl('/api/ai/history/restore').length, 1);
});

test('edit: post-prepare re-check rejects pending/revision changes but ignores the controller own busy flag', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 4 });
  const rev0 = computeRevision(world.state);
  const timers = makeTimers();
  const requests = ['pending', 'revision', 'ownbusy'].map((id) => ({
    reqId: id, op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) },
    ifRevision: rev0, expiresAt: timers.now() + 60000,
  }));
  let nextIndex = 0; let preparePhase = 0; let commits = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') {
      if (nextIndex === 2) {
        // Reset to the same accepted revision but with busy=true (our own aiApplying).
        world.state.doc = clone(scenario.doc0); world.state.layout = baseLayout(); world.state.pending = null; world.state.busy = true;
      }
      return { ok: true, request: requests[nextIndex] || null };
    }
    if (url === '/api/ai/plan/prepare') {
      const phase = preparePhase; preparePhase += 1; nextIndex += 1;
      if (phase === 0) { world.state.pending = { reasons: ['field'] }; }
      if (phase === 1) { world.state.pending = null; world.state.doc = { ...clone(scenario.doc0), variables: { ...clone(scenario.doc0).variables, extra: { dtype: 'float32' } } }; }
      return { ok: true, prepareId: 'p-' + phase, payload: scenario.payload, layout: clone(scenario.patch) };
    }
    if (url === '/api/ai/plan/commit') { commits += 1; return { ok: true, payload: scenario.payload }; }
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(transport.lastReply().reqId, 'pending');
  assert.equal(transport.lastReply().result.status, 'busy');
  assert.equal(commits, 0);
  await live.pollNow();
  assert.equal(transport.lastReply().reqId, 'revision');
  assert.equal(transport.lastReply().result.status, 'stale');
  assert.ok(transport.lastReply().result.errors.some((e) => e.code === 'stale'));
  assert.equal(commits, 0);
  await live.pollNow();
  assert.equal(transport.lastReply().reqId, 'ownbusy');
  assert.equal(transport.lastReply().result.status, 'applied');
  assert.equal(commits, 1);
  assert.equal(world.calls.applyEdit.length, 1);
  assert.equal(world.calls.exclusive, 3);
});

test('pending commit retry: a local human edit after a lost commit response is not overwritten', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1 });
  const oldRevision = computeRevision(world.state);
  const timers = makeTimers();
  const request = { reqId: 'uncertain-edit', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  let current = request; let commits = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: current };
    if (url === '/api/ai/plan/prepare') return { ok: true, prepareId: 'p-u', payload: scenario.payload, layout: clone(scenario.patch) };
    if (url === '/api/ai/plan/commit') { commits += 1; return { __throw: true, message: 'commit response lost' }; }
    if (url === '/api/ai/reply') { current = null; return { ok: true }; }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(commits, 3, 'initial commit transport retries exhausted');
  assert.equal(world.calls.applyEdit.length, 0);
  assert.equal(transport.byUrl('/api/ai/reply').length, 0);
  // The human edits while the commit result is still uncertain.
  world.state.doc = { ...clone(scenario.doc0), variables: { ...clone(scenario.doc0).variables, userY: { dtype: 'float32' } } };
  const userRevision = computeRevision(world.state);
  await live.pollNow();
  assert.equal(commits, 3, 'stale pending retry must not re-commit or overwrite');
  assert.equal(world.calls.applyEdit.length, 0);
  assert.equal(transport.lastReply().reqId, 'uncertain-edit');
  assert.equal(transport.lastReply().result.status, 'stale');
  assert.equal(transport.lastReply().result.revision, userRevision);
  assert.deepEqual(transport.lastReply().result.doc, world.state.doc);
  assert.equal(world.state.doc.variables.userY !== undefined, true);
  assert.equal(world.state.doc.variables.z, undefined, 'AI rename must not overwrite the user edit');
  assert.equal(world.calls.exclusive, 2, 'pending retry used one exclusive section');
  assert.equal(world.calls.canWrite, 2, 'pending retry re-checks the page write gate');
});

test('pending commit retry: pending human work replies busy instead of committing or overwriting', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1 });
  const oldRevision = computeRevision(world.state);
  const timers = makeTimers();
  const request = { reqId: 'uncertain-busy', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  let current = request; let commits = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: current };
    if (url === '/api/ai/plan/prepare') return { ok: true, prepareId: 'p-b', payload: scenario.payload, layout: clone(scenario.patch) };
    if (url === '/api/ai/plan/commit') { commits += 1; return { __throw: true, message: 'commit response lost' }; }
    if (url === '/api/ai/reply') { current = null; return { ok: true }; }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(commits, 3);
  world.state.pending = { reasons: ['field', 'drafts'] };
  await live.pollNow();
  assert.equal(commits, 3, 'pending human work blocks the retry before commit');
  assert.equal(world.calls.applyEdit.length, 0);
  assert.equal(transport.lastReply().result.status, 'busy');
  assert.deepEqual(transport.lastReply().result.errors.map((e) => e.code), ['busy']);
  assert.deepEqual(world.state.doc, scenario.doc0);
  assert.deepEqual(world.state.pending, { reasons: ['field', 'drafts'] });
});

test('pending commit retry: a newly busy write gate refuses without entering exclusive or committing', async () => {
  const scenario = editScenario();
  let gateBusy = false;
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1, canWrite: () => gateBusy ? { ok: false, status: 'busy', errors: [{ path: '', code: 'busy', message: '正在拖动节点' }] } : { ok: true } });
  const oldRevision = computeRevision(world.state);
  const timers = makeTimers();
  const request = { reqId: 'uncertain-gate', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  let current = request; let commits = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: current };
    if (url === '/api/ai/plan/prepare') return { ok: true, prepareId: 'p-g', payload: scenario.payload, layout: clone(scenario.patch) };
    if (url === '/api/ai/plan/commit') { commits += 1; return { __throw: true, message: 'commit response lost' }; }
    if (url === '/api/ai/reply') { current = null; return { ok: true }; }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(commits, 3);
  assert.equal(world.calls.exclusive, 1);
  // A human dialog/drag (or lock) closes the write gate without touching the revision.
  gateBusy = true;
  await live.pollNow();
  assert.equal(commits, 3, 'busy gate blocks the pending commit retry');
  assert.equal(world.calls.exclusive, 1, 'gate refusal must not enter a second exclusive section');
  assert.equal(world.calls.applyEdit.length, 0);
  const reply = transport.lastReply();
  assert.equal(reply.result.status, 'busy');
  assert.deepEqual(reply.result.errors, [{ path: '', code: 'busy', message: '正在拖动节点' }]);
  assert.deepEqual(world.state.doc, scenario.doc0);
});

test('commit rejection: stale commit reply carries the fresh snapshot and applies nothing', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1 });
  const oldRevision = computeRevision(world.state);
  const timers = makeTimers();
  const request = { reqId: 'c-stale', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  let gave = false;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { if (gave) return { ok: true, request: null }; gave = true; return { ok: true, request }; }
    if (url === '/api/ai/plan/prepare') return { ok: true, prepareId: 'p-c', payload: scenario.payload, layout: clone(scenario.patch) };
    if (url === '/api/ai/plan/commit') return { ok: false, status: 'stale', errors: [{ path: 'prepareId', code: 'stale-base', message: 'base changed' }] };
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start(); await live.pollNow();
  const reply = transport.lastReply();
  assert.equal(reply.result.status, 'stale');
  assert.equal(reply.result.revision, oldRevision);
  assert.deepEqual(reply.result.doc, scenario.doc0);
  assert.deepEqual(reply.result.layout, baseLayout());
  assert.equal(reply.result.errors[0].code, 'stale-base');
  assert.equal(world.calls.applyEdit.length, 0);
  assert.deepEqual(world.state.doc, scenario.doc0);
  assert.deepEqual(world.state.layout, baseLayout());
});

test('transport loss on next and prepare: next is retried later and prepare is retried before commit', async () => {
  const scenario = editScenario();
  const world = makeWorld({ doc: scenario.doc0, layout: baseLayout(), epoch: 1 });
  const oldRevision = computeRevision(world.state);
  const timers = makeTimers();
  const request = { reqId: 't-loss', op: 'edit', args: { plan: [{ op: 'rename', kind: 'variable', scope: [], name: 'x', to: 'z' }], layout: clone(scenario.patch) }, ifRevision: oldRevision, expiresAt: timers.now() + 60000 };
  let nextCalls = 0; let prepareCalls = 0; let delivered = false;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { nextCalls += 1; if (nextCalls === 1) return { __throw: true, message: 'next response lost' }; if (delivered) return { ok: true, request: null }; delivered = true; return { ok: true, request }; }
    if (url === '/api/ai/plan/prepare') { prepareCalls += 1; if (prepareCalls === 1) return { __throw: true, message: 'prepare response lost' }; return { ok: true, prepareId: 'p-t', payload: scenario.payload, layout: clone(scenario.patch) }; }
    if (url === '/api/ai/plan/commit') return { ok: true, payload: scenario.payload };
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(transport.byUrl('/api/ai/next').length, 1);
  assert.equal(world.calls.applyEdit.length, 0);
  await live.pollNow();
  assert.equal(transport.byUrl('/api/ai/next').length, 2);
  assert.equal(prepareCalls, 2);
  assert.equal(transport.byUrl('/api/ai/plan/commit').length, 1);
  assert.equal(world.calls.applyEdit.length, 1);
  assert.equal(transport.lastReply().result.status, 'applied');
});

test('candidate validation: ancestor params/param_defs/describe are rejected while sibling metadata ops stay usable', async () => {
  const leaf = { op: 'k', inputs: ['x'], outputs: ['y'] };
  const boundNode = { variables: {}, modules: { leaf: clone(leaf) } };
  const doc0 = {
    version: 2,
    variables: { x: { dtype: 'float32' }, y: { dtype: 'float32' } },
    modules: {
      outer: { description: 'outer', variables: {}, modules: { inst: clone(boundNode), sib: { description: 'sib', variables: {}, modules: { leaf: clone(leaf) } } } },
    },
  };
  const binding = { instanceId: 'inst_0123456789ab', moduleId: 'm1', version: 1, definitionDigest: 'd1', path: ['outer'], name: 'inst', ports: {}, portOrder: [] };
  const world = makeWorld({ doc: doc0, bindings: [binding], epoch: 1 });
  const rev0 = computeRevision(world.state);
  const timers = makeTimers();
  const rejected = [
    { id: 'anc-params-scope', applied: [{ op: 'params', kind: 'scope', scope: ['outer'], value: { p: 1 } }] },
    { id: 'anc-params-module', applied: [{ op: 'params', kind: 'module', scope: [], name: 'outer', value: { p: 1 } }] },
    { id: 'anc-param-defs', applied: [{ op: 'param_defs', scope: ['outer'], value: { p: { type: 'int', default: 1 } } }] },
    { id: 'anc-describe', applied: [{ op: 'describe', kind: 'module', scope: [], name: 'outer', description: 'tampered' }] },
    { id: 'root-anc-params-scope', applied: [{ op: 'params', kind: 'scope', scope: [], value: { p: 1 } }] },
  ];
  const sibApplied = [
    { op: 'params', kind: 'scope', scope: ['outer', 'sib'], value: { p: 1 } },
    { op: 'params', kind: 'module', scope: ['outer'], name: 'sib', value: { p: 1 } },
    { op: 'param_defs', scope: ['outer', 'sib'], value: { p: { type: 'int', default: 1 } } },
    { op: 'describe', kind: 'module', scope: ['outer'], name: 'sib', description: 'sib-new' },
  ];
  const docSib = clone(doc0);
  docSib.modules.outer.modules.sib.description = 'sib-new';
  docSib.modules.outer.modules.sib.params = { p: 1 };
  docSib.modules.outer.modules.sib.paramDefs = { p: { type: 'int', default: 1 } };
  const scenarios = rejected.map((entry) => ({
    reqId: entry.id,
    applied: entry.applied,
    payload: { ok: true, doc: clone(doc0), shapes: {}, scope_shapes: {}, subgraphs: { bindings: [binding] }, applied: entry.applied },
  }));
  scenarios.push({
    reqId: 'sib-allowed',
    applied: sibApplied,
    payload: { ok: true, doc: docSib, shapes: {}, scope_shapes: {}, subgraphs: { bindings: [binding] }, applied: sibApplied },
  });
  const requests = scenarios.map((entry) => ({
    reqId: entry.reqId, op: 'edit', args: { plan: entry.applied }, ifRevision: rev0, expiresAt: timers.now() + 60000,
  }));
  let nextIndex = 0; let prepareIndex = 0; let commits = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: requests[nextIndex++] || null };
    if (url === '/api/ai/plan/prepare') { const sc = scenarios[prepareIndex++]; return { ok: true, prepareId: 'p-' + sc.reqId, payload: clone(sc.payload), layout: {} }; }
    if (url === '/api/ai/plan/commit') { commits += 1; const sc = scenarios[scenarios.length - 1]; return { ok: true, payload: clone(sc.payload) }; }
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  for (const entry of rejected) {
    await live.pollNow();
    const reply = transport.lastReply();
    assert.equal(reply.reqId, entry.id);
    assert.equal(reply.result.status, 'rejected', entry.id + ' must be rejected');
    assert.ok(reply.result.errors.some((e) => e.code === 'binding-locked'), entry.id + ' must be binding-locked');
  }
  assert.equal(commits, 0);
  assert.equal(world.calls.applyEdit.length, 0);
  await live.pollNow();
  const allowed = transport.lastReply();
  assert.equal(allowed.reqId, 'sib-allowed');
  assert.equal(allowed.result.status, 'applied');
  assert.equal(commits, 1);
  assert.equal(world.calls.applyEdit.length, 1);
  assert.equal(world.state.doc.modules.outer.modules.inst !== undefined, true, 'locked root stays intact');
  assert.equal(world.state.doc.modules.outer.modules.sib.description, 'sib-new');
});

test('reply HTTP 413: same reqId gets a short rejected too-large fallback and the big receipt is never resent', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 1 });
  const timers = makeTimers();
  const hugeReq = { reqId: 'huge-snap', op: 'snapshot', args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  const smallReq = { reqId: 'small-snap', op: 'snapshot', args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  let current = hugeReq; let bigSent = 0; let shortSent = 0; let smallSent = 0; let loseShortOnce = true;
  const shortResults = [];
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: current };
    if (url === '/api/ai/reply') {
      const result = body.result;
      if (body.reqId === 'huge-snap' && (Object.prototype.hasOwnProperty.call(result, 'doc') || Object.prototype.hasOwnProperty.call(result, 'layout'))) {
        bigSent += 1;
        return { __response: { ok: false, status: 413, json: async () => ({ ok: false, status: 'rejected', errors: [{ path: 'reply', code: 'too-large', message: 'request body too large' }] }) } };
      }
      if (body.reqId === 'huge-snap') {
        shortSent += 1; shortResults.push(clone(result));
        if (loseShortOnce) { loseShortOnce = false; return { __throw: true, message: 'short fallback reply lost' }; }
        current = null; return { ok: true };
      }
      if (body.reqId === 'small-snap') { smallSent += 1; current = null; return { ok: true }; }
      throw new Error('unexpected reqId ' + body.reqId);
    }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(bigSent, 1, 'the big snapshot reply was attempted once and got HTTP 413');
  assert.equal(shortSent, 1, 'same reqId immediately retried with a short rejected too-large');
  assert.equal(current, hugeReq, 'lost short fallback leaves the request pending');
  const shortResult = shortResults[0];
  assert.equal(shortResult.status, 'rejected');
  assert.ok(shortResult.errors.some((e) => e.code === 'too-large'));
  for (const forbidden of ['doc', 'layout', 'bindings', 'shapes', 'scope_shapes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(shortResult, forbidden), false, 'fallback must omit ' + forbidden);
  }
  assert.ok(JSON.stringify(shortResult).length < 500);
  // Redelivery after the lost short fallback sends only the short result again.
  await live.pollNow();
  assert.equal(bigSent, 1, 'big receipt must never be resent');
  assert.equal(shortSent, 2);
  assert.deepEqual(shortResults[1], shortResult);
  assert.equal(current, null, 'fallback finished the huge request');
  // A later small snapshot is processed normally: the channel is not permanently blocked.
  current = smallReq;
  await live.pollNow();
  assert.equal(smallSent, 1);
  assert.equal(bigSent, 1);
  assert.equal(shortSent, 2);
  assert.equal(transport.byUrl('/api/ai/reply').length, 4, 'one 413 big attempt + two short attempts + one small reply');
});

test('pollOnce: ready callback gates idle polls without copying a snapshot; missing ready keeps the legacy check', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 1 });
  const timers = makeTimers(); let readyFlag = true; let nextCalls = 0;
  const transport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { nextCalls += 1; return { ok: true, request: null }; }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, ready: () => readyFlag, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(nextCalls, 1);
  assert.equal(world.calls.snapshot, 0, 'ready idle poll must not clone the whole snapshot');
  // Not ready (loading or applying): no next call and no snapshot copy.
  readyFlag = false;
  await live.pollNow();
  assert.equal(nextCalls, 1);
  assert.equal(world.calls.snapshot, 0);
  // Ready again: still only a lightweight check on an empty poll.
  readyFlag = true;
  await live.pollNow();
  assert.equal(nextCalls, 2);
  assert.equal(world.calls.snapshot, 0);
  // Legacy api without ready falls back to snapshot.doc readiness for compatibility.
  const legacyWorld = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 1 });
  let legacyNext = 0;
  const legacyTransport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { legacyNext += 1; return { ok: true, request: null }; }
    throw new Error('unexpected ' + url);
  });
  const legacy = createAiLive({ ...legacyWorld.api, fetch: legacyTransport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await legacy.start();
  await legacy.pollNow();
  assert.equal(legacyNext, 1);
  assert.ok(legacyWorld.calls.snapshot >= 1, 'legacy callers still check snapshot.doc');
  // Legacy not-loaded model: snapshot checked, but no next request.
  const emptyWorld = makeWorld({ doc: null });
  let emptyNext = 0;
  const emptyTransport = makeTransport(({ url }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') { emptyNext += 1; return { ok: true, request: null }; }
    throw new Error('unexpected ' + url);
  });
  const emptyLive = createAiLive({ ...emptyWorld.api, fetch: emptyTransport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await emptyLive.start();
  await emptyLive.pollNow();
  assert.equal(emptyNext, 0);
  assert.ok(emptyWorld.calls.snapshot >= 1);
});

test('reply terminal too-large: N small terminal rejection is not cached in unreplied and does not block later requests', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 1 });
  const timers = makeTimers();
  const bigReq = { reqId: 'n-too-large', op: 'snapshot', args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  const afterReq = { reqId: 'after-too-large', op: 'snapshot', args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  let current = bigReq; let bigReplies = 0; let afterReplies = 0;
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: current };
    if (url === '/api/ai/reply') {
      if (body.reqId === 'n-too-large') {
        bigReplies += 1;
        current = null;
        return { ok: false, status: 'rejected', errors: [{ path: '', code: 'too-large', message: '快照回执超过信箱上限；已拒绝本次回执' }] };
      }
      if (body.reqId === 'after-too-large') { afterReplies += 1; current = null; return { ok: true }; }
      throw new Error('unexpected reply ' + body.reqId);
    }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, ready: () => true, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(bigReplies, 1, 'big snapshot reply was attempted once');
  assert.equal(current, null, 'N already wrote its small terminal receipt and finished the request');
  assert.equal(live.getState().unreplied, 0, 'terminal too-large reply must not cache the big result for resend');
  assert.equal(live.getState().pendingCommits, 0);
  assert.equal(world.calls.applyEdit.length + world.calls.applyInsert.length, 0);
  current = afterReq;
  await live.pollNow();
  assert.equal(bigReplies, 1, 'the big receipt is never retried');
  assert.equal(afterReplies, 1, 'a later request is processed normally');
  assert.equal(current, null);
  assert.equal(live.getState().unreplied, 0);
});

test('reply transport 413 whose fallback also ends as N terminal too-large caches nothing and blocks nothing', async () => {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 1 });
  const timers = makeTimers();
  const hugeReq = { reqId: 'double-too-large', op: 'snapshot', args: {}, ifRevision: null, expiresAt: timers.now() + 60000 };
  let current = hugeReq; let bigCalls = 0; let shortCalls = 0;
  const transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') return { ok: true, request: current };
    if (url === '/api/ai/reply') {
      const result = body.result;
      if (Object.prototype.hasOwnProperty.call(result, 'doc')) {
        bigCalls += 1;
        return { __response: { ok: false, status: 413, json: async () => ({ ok: false, status: 'rejected', errors: [{ path: '', code: 'too-large', message: 'transport too large' }] }) } };
      }
      shortCalls += 1;
      current = null;
      return { ok: false, status: 'rejected', errors: [{ path: '', code: 'too-large', message: 'even the small receipt is too large' }] };
    }
    throw new Error('unexpected ' + url);
  });
  const live = createAiLive({ ...world.api, ready: () => true, fetch: transport.fetch, document: makeDocument(), window: makeWindow(), timers });
  await live.start();
  await live.pollNow();
  assert.equal(bigCalls, 1);
  assert.equal(shortCalls, 1, 'transport 413 downgrades to one short fallback');
  assert.equal(current, null);
  assert.equal(live.getState().unreplied, 0, 'N terminal too-large after fallback must not cache the fallback');
  await live.pollNow();
  assert.equal(bigCalls, 1);
  assert.equal(shortCalls, 1, 'no resend after the terminal rejection');
  assert.equal(transport.byUrl('/api/ai/reply').length, 2);
});

// ---- idle catalog refresh hints -----------------------------------------------

const hint = (refreshNeeded) => ({ ok: true, request: null, refreshNeeded });

function refreshLive(responses, onRefresh) {
  const world = makeWorld({ doc: baseDoc(), layout: baseLayout(), epoch: 1 });
  const timers = makeTimers(); const document = makeDocument();
  const s = { world, timers, document, nextCalls: 0, refreshCalls: 0, bootIds: [] };
  s.transport = makeTransport(({ url, body }) => {
    if (url === '/api/ai/status') return { ok: true, bootId: 'b1', enabled: true };
    if (url === '/api/ai/next') {
      s.nextCalls += 1; s.bootIds.push(body.bootId);
      const out = responses[s.nextCalls - 1];
      return (typeof out === 'function' ? out() : out) || hint(null);
    }
    if (url === '/api/ai/reply') return { ok: true };
    throw new Error('unexpected ' + url);
  });
  s.live = createAiLive({ ...world.api, ready: () => true, fetch: s.transport.fetch, document, window: makeWindow(), timers,
    ...(onRefresh === null ? {} : { refreshCatalog: () => { s.refreshCalls += 1; return onRefresh ? onRefresh(s.refreshCalls) : undefined; } }) });
  return s;
}

function fireTimer(timers) { const entry = timers.entries()[0]; timers.clearTimeout(entry.id); entry.fn(); }

test('pollOnce: idle refreshNeeded awaits refreshCatalog; malformed, non-true hints and requests do not', async () => {
  const request = { reqId: 'prio-1', op: 'snapshot', args: {}, ifRevision: null, expiresAt: 1060000 };
  const s = refreshLive([{ ok: true, refreshNeeded: true }, { ok: true, request: undefined, refreshNeeded: true },
    hint(true), hint(false), hint('true'), hint(true), { ok: true, request, refreshNeeded: true }, hint(true)]);
  await s.live.start(); await s.live.pollNow(); await s.live.pollNow();
  assert.equal(s.refreshCalls, 0, 'a missing or undefined request is not idle');
  await s.live.pollNow(); assert.equal(s.refreshCalls, 1);
  assert.deepEqual(s.transport.urls(), ['/api/ai/status', '/api/ai/next', '/api/ai/next', '/api/ai/next']);
  assert.equal(s.world.calls.snapshot, 0); assert.equal(s.timers.entries()[0].ms, 400);
  await s.live.pollNow(); await s.live.pollNow();
  assert.equal(s.refreshCalls, 1, 'only the boolean true hint refreshes');
  await s.live.pollNow(); assert.equal(s.refreshCalls, 2, 'a later hint triggers again: the backend owns retry gating');
  await s.live.pollNow(); assert.equal(s.transport.byUrl('/api/ai/reply')[0].body.reqId, 'prio-1');
  assert.equal(s.refreshCalls, 2, 'an active request wins over refreshNeeded');
  await s.live.pollNow();
  assert.equal(s.refreshCalls, 3, 'the next idle poll refreshes');
  const legacy = refreshLive([hint(true)], null);
  await legacy.live.start(); await legacy.live.pollNow();
  assert.equal(legacy.refreshCalls, 0); assert.equal(legacy.timers.entries()[0].ms, 400);
});

test('pollOnce: a disabled controller or a superseded boot suppresses the idle refresh', async () => {
  const stale = refreshLive([() => { stale.document.dispatch('variai-ai-status', { detail: { ok: true, bootId: 'b2', enabled: true } }); return hint(true); }, hint(true)]);
  await stale.live.start(); await stale.live.pollNow();
  assert.equal(stale.refreshCalls, 0, 'a reply for a superseded boot does not refresh');
  await stale.live.pollNow();
  assert.deepEqual(stale.bootIds, ['b1', 'b2']); assert.equal(stale.refreshCalls, 1);
  const off = refreshLive([() => { off.document.dispatch('variai-ai-status', { detail: { ok: true, bootId: 'b1', enabled: false } }); return hint(true); }]);
  await off.live.start(); await off.live.pollNow();
  assert.equal(off.refreshCalls, 0, 'a disabled controller does not refresh');
  assert.equal(off.timers.entries().length, 0, 'a disabled controller schedules no poll');
});

test('pollOnce: a failed refreshCatalog is contained and later polls continue', async () => {
  const s = refreshLive([hint(true), hint(false), hint(true)], (n) => { if (n === 1) throw new Error('bad catalog'); });
  await s.live.start(); await s.live.pollNow();
  assert.equal(s.refreshCalls, 1); assert.equal(s.live.getState().lastError, 'bad catalog');
  assert.equal(s.timers.entries().length, 1); assert.equal(s.timers.entries()[0].ms, 400);
  fireTimer(s.timers); await settle(12);
  assert.equal(s.nextCalls, 2); assert.equal(s.refreshCalls, 1);
  await s.live.pollNow(); assert.equal(s.refreshCalls, 2, 'a later hint is attempted again after a failure');
});

test('pollOnce: a poll during refresh shares the single flight and wakes once on the new boot', async () => {
  const gate = deferred();
  const s = refreshLive([hint(true), hint(false)], (n) => (n === 1 ? gate.promise : undefined));
  await s.live.start();
  const first = s.live.pollNow(); await settle(4); const second = s.live.pollNow(); await settle(4);
  assert.equal(s.nextCalls, 1, 'no overlapping next while refresh is in flight');
  assert.equal(s.refreshCalls, 1, 'no overlapping refresh'); assert.equal(s.live.getState().polling, true);
  s.document.dispatch('variai-ai-status', { detail: { ok: true, bootId: 'b2', enabled: true } });
  gate.resolve(); await Promise.all([first, second]);
  assert.equal(s.nextCalls, 1, 'the queued poll waits for the refresh');
  assert.equal(s.timers.entries().length, 1); assert.equal(s.timers.entries()[0].ms, 0);
  fireTimer(s.timers); await settle(12);
  assert.equal(s.nextCalls, 2); assert.deepEqual(s.bootIds, ['b1', 'b2']);
  assert.equal(s.refreshCalls, 1); assert.equal(s.timers.entries()[0].ms, 400);
});
