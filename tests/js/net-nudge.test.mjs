import test from 'node:test';
import assert from 'node:assert/strict';

import { createNudgePreview } from '../../src/vari_ai/app/static/nudge-preview.mjs';

// Independently synthetic coverage for the foreign-network guard inside the
// arrow-key nudge preview. No model, layout or router is involved: each test
// pins one drawn geometry and the exact attributes the preview may touch.

class FakeElement {
  constructor(tag, attrs = {}) {
    this.tagName = tag;
    this.attrs = new Map();
    this.writes = [];
    this.reads = new Map();
    for (const [name, value] of Object.entries(attrs)) {
      if (value !== null && value !== undefined) this.attrs.set(name, String(value));
    }
  }

  noteRead(name) {
    this.reads.set(name, (this.reads.get(name) || 0) + 1);
  }

  getAttribute(name) {
    this.noteRead(name);
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }

  hasAttribute(name) {
    return this.attrs.has(name);
  }

  setAttribute(name, value) {
    this.writes.push([name, String(value)]);
    this.attrs.set(name, String(value));
  }

  removeAttribute(name) {
    this.writes.push([name, null]);
    this.attrs.delete(name);
  }

  dReads() {
    return this.reads.get('d') || 0;
  }

  get classList() {
    const self = this;
    const classes = () => (self.attrs.get('class') || '').split(/[ ]+/).filter(Boolean);
    return { contains: (name) => classes().includes(name) };
  }

  get dataset() {
    const result = {};
    for (const [name, value] of this.attrs) {
      if (!name.startsWith('data-')) continue;
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      result[key] = value;
    }
    return result;
  }
}

class FakeSvg {
  constructor() {
    this.elements = [];
  }

  append(element) {
    this.elements.push(element);
    return element;
  }

  querySelectorAll(selector) {
    const parts = selector.split(',').map((part) => part.trim());
    return this.elements.filter((element) => parts.some((part) => (
      part.startsWith('.') && element.classList.contains(part.slice(1))
    )));
  }
}

function addNode(svg, kind, name) {
  return svg.append(new FakeElement('g', {
    class: kind === 'variable' ? 'variable' : ('node ' + kind),
    'data-kind': kind,
    'data-name': name,
  }));
}

function addPath(svg, tag, options) {
  return svg.append(new FakeElement('path', {
    class: tag,
    d: options.d,
    'data-edge-module': options.module,
    'data-edge-kind': options.kind || 'inputs',
    'data-edge-index': String(options.index === undefined ? 0 : options.index),
    'data-edge-port': options.port,
    'data-edge-from': options.from || ((options.kind || 'inputs') === 'outputs' ? 'module' : 'variable'),
  }));
}

function addPair(svg, options) {
  return {
    edge: addPath(svg, 'edge', options),
    hit: addPath(svg, 'edge-hit', options),
  };
}

function addArrow(svg, options) {
  return svg.append(new FakeElement('path', {
    class: 'edge-arrow',
    d: options.d,
    'data-arrow-module': options.module,
    'data-arrow-kind': options.kind || 'inputs',
    'data-arrow-index': String(options.index === undefined ? 0 : options.index),
    'data-arrow-port': options.port,
  }));
}

function select(...pairs) {
  return pairs.map(([kind, name]) => ({ kind, name, path: [] }));
}

function assertPending(element, label) {
  assert.equal(element.getAttribute('visibility'), 'hidden', label + ' must be temporarily hidden');
  assert.equal(element.getAttribute('data-net-issue'), 'pending', label + ' must be marked pending');
}

function assertDrawable(element, label) {
  assert.equal(element.hasAttribute('visibility'), false, label + ' must stay visible');
  assert.equal(element.hasAttribute('data-net-issue'), false, label + ' must not be marked');
}

test('a nudge that puts a moved line on a foreign line hides it, its hit and its arrow until cleared', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  addNode(svg, 'module', 'f');
  addNode(svg, 'variable', 'z');
  const movedD = 'M 100 60 L 200 60';
  const movedArrowD = 'M 190 55 L 196 60 L 190 65';
  const moved = addPair(svg, { module: 'm', port: 'x', from: 'variable', d: movedD });
  const movedArrow = addArrow(svg, { module: 'm', port: 'x', d: movedArrowD });
  const foreignD = 'M 300 60 L 400 60';
  const foreignArrowD = 'M 390 55 L 396 60 L 390 65';
  const foreign = addPair(svg, { module: 'f', port: 'z', from: 'variable', d: foreignD });
  const foreignArrow = addArrow(svg, { module: 'f', port: 'z', d: foreignArrowD });

  const preview = createNudgePreview(svg, select(['variable', 'x']));
  assertDrawable(moved.edge, 'edge before the move');
  assert.deepEqual(moved.edge.writes, [], 'indexing alone writes nothing');
  assert.equal(foreign.edge.dReads(), 1, 'static paths are parsed exactly once');

  preview.move(230, 0);
  assert.equal(moved.edge.getAttribute('d'), 'M 330 60 L 200 60');
  assert.equal(moved.hit.getAttribute('d'), moved.edge.getAttribute('d'));
  assertPending(moved.edge, 'overlapping edge');
  assertPending(moved.hit, 'overlapping hit');
  assertPending(movedArrow, 'arrow of the pending line');
  assert.equal(movedArrow.getAttribute('d'), movedArrowD, 'a variable nudge leaves the module arrow in place');
  assertDrawable(foreign.edge, 'foreign edge');
  assertDrawable(foreign.hit, 'foreign hit');
  assertDrawable(foreignArrow, 'foreign arrow');
  assert.deepEqual(foreign.edge.writes, [], 'foreign edge is never written');
  assert.deepEqual(foreign.hit.writes, [], 'foreign hit is never written');
  assert.deepEqual(foreignArrow.writes, [], 'foreign arrow is never written');
  assert.equal(foreign.edge.dReads(), 1, 'moves reuse the cached static profile');

  // Moving back until the line no longer shares the foreign span removes the
  // markers instead of keeping a stale pending state.
  preview.move(100, 0);
  assert.equal(moved.edge.getAttribute('d'), 'M 200 60 L 200 60');
  assertDrawable(moved.edge, 'edge after the line clears');
  assertDrawable(moved.hit, 'hit after the line clears');
  assertDrawable(movedArrow, 'arrow after the line clears');
  assert.equal(movedArrow.getAttribute('d'), movedArrowD);

  preview.move(230, 0);
  assertPending(moved.edge, 'edge that conflicts again');
  preview.move(0, 0);
  assert.equal(moved.edge.getAttribute('d'), movedD);
  assert.equal(moved.hit.getAttribute('d'), movedD);
  assert.equal(movedArrow.getAttribute('d'), movedArrowD);
  assertDrawable(moved.edge, 'restored edge');
  assertDrawable(moved.hit, 'restored hit');
  assertDrawable(movedArrow, 'restored arrow');
  assert.deepEqual(foreign.edge.writes, []);
  assert.deepEqual(foreignArrow.writes, []);
});

test('same-network overlap is allowed while a moved end touching another network stays pending', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  addNode(svg, 'module', 'm2');
  addNode(svg, 'module', 'f');
  addNode(svg, 'variable', 'z');
  const movedD = 'M 100 60 L 200 60';
  const movedArrowD = 'M 190 55 L 196 60 L 190 65';
  const moved = addPair(svg, { module: 'm', port: 'x', from: 'variable', d: movedD });
  const movedArrow = addArrow(svg, { module: 'm', port: 'x', d: movedArrowD });
  const sameNetD = 'M 250 60 L 400 60';
  const sameNet = addPair(svg, { module: 'm2', port: 'x', from: 'variable', d: sameNetD });
  const foreignD = 'M 300 40 L 300 200';
  const foreign = addPair(svg, { module: 'f', port: 'z', from: 'variable', d: foreignD });

  const preview = createNudgePreview(svg, select(['module', 'm']));
  preview.move(100, 0);
  assert.equal(moved.edge.getAttribute('d'), 'M 100 60 L 300 60');
  assertPending(moved.edge, 'moved end touching a foreign line');
  assertPending(movedArrow, 'arrow of the moved end');
  assertDrawable(sameNet.edge, 'same-network overlap');
  assertDrawable(sameNet.hit, 'same-network hit');
  assert.deepEqual(sameNet.edge.writes, [], 'a same-network twin is never written');
  assert.deepEqual(sameNet.hit.writes, [], 'a same-network hit is never written');
  assertDrawable(foreign.edge, 'foreign vertical');
  assert.deepEqual(foreign.edge.writes, [], 'the touched foreign line is never written');

  preview.move(50, 0);
  assert.equal(moved.edge.getAttribute('d'), 'M 100 60 L 250 60');
  assertDrawable(moved.edge, 'edge after leaving the foreign line');
  assertDrawable(movedArrow, 'arrow after leaving the foreign line');
  assert.equal(movedArrow.getAttribute('d'), 'M 240 55 L 246 60 L 240 65');

  preview.reset();
  assert.equal(moved.edge.getAttribute('d'), movedD);
  assert.equal(moved.hit.getAttribute('d'), movedD);
  assert.equal(movedArrow.getAttribute('d'), movedArrowD);
});

test('a moved line running parallel within the clearance is pending and clears when separated', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  addNode(svg, 'module', 'f');
  addNode(svg, 'variable', 'z');
  const movedD = 'M 100 60 L 200 88';
  const moved = addPair(svg, { module: 'm', port: 'x', from: 'variable', d: movedD });
  const movedArrow = addArrow(svg, { module: 'm', port: 'x', d: 'M 190 83 L 196 88 L 190 93' });
  addPair(svg, { module: 'f', port: 'z', from: 'variable', d: 'M 120 89 L 300 89' });

  const preview = createNudgePreview(svg, select(['variable', 'x']));
  assertDrawable(moved.edge, 'edge before the move');
  preview.move(0, 28);
  assert.equal(moved.edge.getAttribute('d'), 'M 100 88 L 200 88');
  assertPending(moved.edge, 'parallel run inside the 2px clearance');
  assertPending(moved.hit, 'hit of the parallel run');
  assertPending(movedArrow, 'arrow of the parallel run');
  preview.move(0, 5);
  assert.equal(moved.edge.getAttribute('d'), 'M 100 65 L 200 88');
  assertDrawable(moved.edge, 'edge after the clearance opens');
  assertDrawable(movedArrow, 'arrow after the clearance opens');
});

test('a rigidly moved cubic is compared against foreign lines like any other path', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  addNode(svg, 'module', 'f');
  addNode(svg, 'variable', 'z');
  const movedD = 'M 100 60 C 130 60 160 60 200 60';
  const moved = addPair(svg, { module: 'm', port: 'x', from: 'variable', d: movedD });
  const movedArrowD = 'M 190 55 L 196 60 L 190 65';
  const movedArrow = addArrow(svg, { module: 'm', port: 'x', d: movedArrowD });
  addPair(svg, { module: 'f', port: 'z', from: 'variable', d: 'M 150 80 L 250 80' });

  const preview = createNudgePreview(svg, select(['module', 'm'], ['variable', 'x']));
  preview.move(0, 20);
  assert.equal(moved.edge.getAttribute('d'), 'M 100 80 C 130 80 160 80 200 80');
  assertPending(moved.edge, 'moved cubic sharing a foreign line');
  assertPending(movedArrow, 'arrow of the moved cubic');
  preview.reset();
  assert.equal(moved.edge.getAttribute('d'), movedD);
  assert.equal(moved.hit.getAttribute('d'), movedD);
  assert.equal(movedArrow.getAttribute('d'), movedArrowD);
  assertDrawable(moved.edge, 'reset cubic');
  assertDrawable(movedArrow, 'reset cubic arrow');
});

test('a crossing with another network stays visible, as only shared lines are forbidden', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  addNode(svg, 'module', 'f');
  addNode(svg, 'variable', 'z');
  const moved = addPair(svg, { module: 'm', port: 'x', from: 'variable', d: 'M 100 60 L 200 60' });
  const movedArrow = addArrow(svg, { module: 'm', port: 'x', d: 'M 190 55 L 196 60 L 190 65' });
  addPair(svg, { module: 'f', port: 'z', from: 'variable', d: 'M 150 40 L 150 80' });

  const preview = createNudgePreview(svg, select(['variable', 'x']));
  preview.move(10, 0);
  assert.equal(moved.edge.getAttribute('d'), 'M 110 60 L 200 60');
  assertDrawable(moved.edge, 'crossing edge');
  assertDrawable(moved.hit, 'crossing hit');
  assertDrawable(movedArrow, 'crossing arrow');
});
