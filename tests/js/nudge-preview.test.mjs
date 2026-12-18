import test from 'node:test';
import assert from 'node:assert/strict';
import { createNudgePreview } from '../../src/vari_ai/app/static/nudge-preview.mjs';
import { addModule, addVariable, emptyDoc, getScope } from '../../src/vari_ai/app/static/doc.mjs';
import { layoutScope } from '../../src/vari_ai/app/static/layout.mjs';
import { arrowForRoute, edgePathData, planEdgeRoutes } from '../../src/vari_ai/app/static/routing.mjs';

// Minimal SVG-like DOM. The preview code is expected to query its root once,
// then keep element references; every attribute is a plain Map entry so the
// tests can pin exact original / restored SVG strings.
class FakeElement {
  constructor(tag, attrs = {}) {
    this.tagName = tag;
    this.attrs = new Map();
    this.writes = [];
    for (const [name, value] of Object.entries(attrs)) {
      if (value !== null && value !== undefined) this.attrs.set(name, String(value));
    }
  }

  getAttribute(name) {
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
    this.queries = [];
  }

  append(element) {
    this.elements.push(element);
    return element;
  }

  querySelectorAll(selector) {
    this.queries.push(selector);
    const parts = selector.split(',').map((part) => part.trim());
    return this.elements.filter((element) => parts.some((part) => (
      part.startsWith('.') && element.classList.contains(part.slice(1))
    )));
  }
}

function addNode(svg, kind, name, attrs = {}) {
  const cls = kind === 'variable' ? 'variable' : ('node ' + kind);
  return svg.append(new FakeElement('g', Object.assign({
    class: cls,
    'data-kind': kind,
    'data-name': name,
  }, attrs)));
}

function addPath(svg, tag, options) {
  const attrs = {
    class: tag,
    d: options.d,
    'data-edge-module': options.module,
    'data-edge-kind': options.kind || 'inputs',
    'data-edge-index': String(options.index === undefined ? 0 : options.index),
    'data-edge-port': options.port,
    'data-edge-from': options.from || ((options.kind || 'inputs') === 'outputs' ? 'module' : 'variable'),
  };
  return svg.append(new FakeElement('path', attrs));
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

test('selected groups use absolute total displacement, compose transforms and reset exactly', () => {
  const svg = new FakeSvg();
  const module = addNode(svg, 'module', 'm', { transform: 'rotate(7 10 20)' });
  const variable = addNode(svg, 'variable', 'x');
  const other = addNode(svg, 'module', 'other', { transform: 'translate(4 5)' });
  const otherVar = addNode(svg, 'variable', 'y');
  const preview = createNudgePreview(svg, select(['module', 'm'], ['variable', 'x']));

  // Safe before any move, at (0, 0), and repeated after restoration.
  preview.reset();
  assert.equal(module.getAttribute('transform'), 'rotate(7 10 20)');
  preview.move(0, 0);
  assert.equal(module.getAttribute('transform'), 'rotate(7 10 20)');
  assert.equal(variable.hasAttribute('transform'), false);

  preview.move(5, -3);
  assert.equal(module.getAttribute('transform'), 'translate(5 -3) rotate(7 10 20)');
  assert.equal(variable.getAttribute('transform'), 'translate(5 -3)');
  assert.equal(other.getAttribute('transform'), 'translate(4 5)');
  assert.equal(otherVar.hasAttribute('transform'), false);

  // The second call is the total from the preview start, not an increment.
  preview.move(12, 7);
  assert.equal(module.getAttribute('transform'), 'translate(12 7) rotate(7 10 20)');
  assert.equal(variable.getAttribute('transform'), 'translate(12 7)');
  assert.equal(other.getAttribute('transform'), 'translate(4 5)');

  // Back to the start restores the exact original attributes, including absence.
  preview.move(0, 0);
  assert.equal(module.getAttribute('transform'), 'rotate(7 10 20)');
  assert.equal(variable.hasAttribute('transform'), false);

  preview.move(-4, 8);
  assert.equal(variable.getAttribute('transform'), 'translate(-4 8)');
  preview.reset();
  assert.equal(module.getAttribute('transform'), 'rotate(7 10 20)');
  assert.equal(variable.hasAttribute('transform'), false);
  assert.equal(other.getAttribute('transform'), 'translate(4 5)');
  assert.equal(otherVar.hasAttribute('transform'), false);

  // reset is idempotent and the next session still starts from the originals.
  preview.reset();
  preview.move(3, 4);
  assert.equal(module.getAttribute('transform'), 'translate(3 4) rotate(7 10 20)');
  preview.reset();
  assert.equal(module.getAttribute('transform'), 'rotate(7 10 20)');
  assert.equal(variable.hasAttribute('transform'), false);
});

test('kind matching separates same-named module, subgraph and variable groups', () => {
  const svg = new FakeSvg();
  const moduleX = addNode(svg, 'module', 'x');
  const subgraphX = addNode(svg, 'subgraph', 'x');
  const variableX = addNode(svg, 'variable', 'x');

  let preview = createNudgePreview(svg, select(['module', 'x']));
  preview.move(4, 0);
  assert.equal(moduleX.getAttribute('transform'), 'translate(4 0)');
  assert.equal(subgraphX.hasAttribute('transform'), false);
  assert.equal(variableX.hasAttribute('transform'), false);
  preview.reset();

  preview = createNudgePreview(svg, select(['subgraph', 'x']));
  preview.move(0, 3);
  assert.equal(moduleX.hasAttribute('transform'), false);
  assert.equal(subgraphX.getAttribute('transform'), 'translate(0 3)');
  assert.equal(variableX.hasAttribute('transform'), false);
  preview.reset();

  preview = createNudgePreview(svg, select(['variable', 'x']));
  preview.move(-2, 6);
  assert.equal(moduleX.hasAttribute('transform'), false);
  assert.equal(subgraphX.hasAttribute('transform'), false);
  assert.equal(variableX.getAttribute('transform'), 'translate(-2 6)');
  preview.reset();
  assert.equal(variableX.hasAttribute('transform'), false);

  preview = createNudgePreview(svg, select(['module', 'x'], ['variable', 'x'], ['subgraph', 'x']));
  preview.move(1, 1);
  assert.equal(moduleX.getAttribute('transform'), 'translate(1 1)');
  assert.equal(subgraphX.getAttribute('transform'), 'translate(1 1)');
  assert.equal(variableX.getAttribute('transform'), 'translate(1 1)');
  preview.reset();
  assert.equal(moduleX.hasAttribute('transform'), false);
  assert.equal(subgraphX.hasAttribute('transform'), false);
  assert.equal(variableX.hasAttribute('transform'), false);
});

test('input edge follows either endpoint, syncs its hit path, keeps bends, and only the module carries the arrow', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  addNode(svg, 'module', 'other');
  addNode(svg, 'variable', 'z');
  const inputD = 'M 100 60 C 110 60 120 60 130 60 L 130 20 L 160 20 C 170 20 180 40 200 45';
  const arrowD = 'M 190 40 L 196 45 L 190 50';
  const otherD = 'M 10 10 L 30 10 C 40 10 50 20 60 25';
  const main = addPair(svg, { module: 'm', port: 'x', from: 'variable', d: inputD });
  const mainArrow = addArrow(svg, { module: 'm', port: 'x', d: arrowD });
  const other = addPair(svg, { module: 'other', port: 'z', from: 'variable', d: otherD });
  const otherArrow = addArrow(svg, { module: 'other', port: 'z', d: arrowD });

  // Variable end only: start plus its adjacent cubic handle move; the module
  // end, manual waypoints, arrow and unrelated edge stay fixed.
  let preview = createNudgePreview(svg, select(['variable', 'x']));
  preview.move(10, -5);
  const started = 'M 110 55 C 120 55 120 60 130 60 L 130 20 L 160 20 C 170 20 180 40 200 45';
  assert.equal(main.edge.getAttribute('d'), started);
  assert.equal(main.hit.getAttribute('d'), started);
  assert.equal(mainArrow.getAttribute('d'), arrowD);
  assert.equal(other.edge.getAttribute('d'), otherD);
  assert.equal(other.hit.getAttribute('d'), otherD);
  assert.equal(otherArrow.getAttribute('d'), arrowD);
  preview.reset();
  assert.equal(main.edge.getAttribute('d'), inputD);
  assert.equal(main.hit.getAttribute('d'), inputD);
  assert.equal(mainArrow.getAttribute('d'), arrowD);

  // Module end only: end plus its incoming cubic handle and the module arrow
  // move; the variable end and all manual waypoints stay fixed.
  preview = createNudgePreview(svg, select(['module', 'm']));
  preview.move(0, 10);
  const ended = 'M 100 60 C 110 60 120 60 130 60 L 130 20 L 160 20 C 170 20 180 50 200 55';
  assert.equal(main.edge.getAttribute('d'), ended);
  assert.equal(main.hit.getAttribute('d'), ended);
  assert.equal(mainArrow.getAttribute('d'), 'M 190 50 L 196 55 L 190 60');
  assert.equal(other.edge.getAttribute('d'), otherD);
  assert.equal(other.hit.getAttribute('d'), otherD);
  assert.equal(otherArrow.getAttribute('d'), arrowD);
  preview.reset();
  assert.equal(main.edge.getAttribute('d'), inputD);
  assert.equal(mainArrow.getAttribute('d'), arrowD);

  // Both ends: translate the whole line, hit path and arrow; manual bends keep
  // their shape and relative spacing instead of being rerouted.
  preview = createNudgePreview(svg, select(['module', 'm'], ['variable', 'x']));
  preview.move(5, 7);
  const both = 'M 105 67 C 115 67 125 67 135 67 L 135 27 L 165 27 C 175 27 185 47 205 52';
  assert.equal(main.edge.getAttribute('d'), both);
  assert.equal(main.hit.getAttribute('d'), both);
  assert.equal(mainArrow.getAttribute('d'), 'M 195 47 L 201 52 L 195 57');
  assert.equal(other.edge.getAttribute('d'), otherD);
  assert.equal(other.hit.getAttribute('d'), otherD);
  assert.equal(otherArrow.getAttribute('d'), arrowD);
  preview.reset();
  assert.equal(main.edge.getAttribute('d'), inputD);
  assert.equal(main.hit.getAttribute('d'), inputD);
  assert.equal(mainArrow.getAttribute('d'), arrowD);
});

test('output edges treat the module as the start and the variable as the end', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  const d = 'M 200 60 C 190 60 180 60 170 60 L 170 20 L 100 20';
  const out = addPair(svg, { module: 'm', kind: 'outputs', port: 'x', from: 'module', d });

  let preview = createNudgePreview(svg, select(['module', 'm']));
  preview.move(5, 0);
  const started = 'M 205 60 C 195 60 180 60 170 60 L 170 20 L 100 20';
  assert.equal(out.edge.getAttribute('d'), started);
  assert.equal(out.hit.getAttribute('d'), started);
  preview.reset();

  preview = createNudgePreview(svg, select(['variable', 'x']));
  preview.move(0, -5);
  const ended = 'M 200 60 C 190 60 180 60 170 60 L 170 20 L 100 15';
  assert.equal(out.edge.getAttribute('d'), ended);
  assert.equal(out.hit.getAttribute('d'), ended);
  preview.reset();

  preview = createNudgePreview(svg, select(['module', 'm'], ['variable', 'x']));
  preview.move(2, 3);
  const both = 'M 202 63 C 192 63 182 63 172 63 L 172 23 L 102 23';
  assert.equal(out.edge.getAttribute('d'), both);
  assert.equal(out.hit.getAttribute('d'), both);
  preview.reset();
  assert.equal(out.edge.getAttribute('d'), d);
  assert.equal(out.hit.getAttribute('d'), d);
});

test('duplicate connections stay separate by index and each hit follows its own edge', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  const d0 = 'M 100 60 L 150 60 L 180 40';
  const d1 = 'M 100 100 C 120 100 140 100 160 100 C 165 100 170 110 180 120';
  const hit0D = 'M 100 60  L 150 60 L 180 40';
  const edge0 = addPath(svg, 'edge', { module: 'm', index: 0, port: 'x', from: 'variable', d: d0 });
  const edge1 = addPath(svg, 'edge', { module: 'm', index: 1, port: 'x', from: 'variable', d: d1 });
  const hit0 = addPath(svg, 'edge-hit', { module: 'm', index: 0, port: 'x', from: 'variable', d: hit0D });
  const hit1 = addPath(svg, 'edge-hit', { module: 'm', index: 1, port: 'x', from: 'variable', d: d1 });
  const arrow0 = addArrow(svg, { module: 'm', index: 0, port: 'x', d: 'M 170 30 L 176 40 L 170 50' });
  const arrow1 = addArrow(svg, { module: 'm', index: 1, port: 'x', d: 'M 170 110 L 176 120 L 170 130' });

  let preview = createNudgePreview(svg, select(['module', 'm']));
  preview.move(0, 5);
  assert.equal(edge0.getAttribute('d'), 'M 100 60 L 150 60 L 180 45');
  assert.equal(edge1.getAttribute('d'), 'M 100 100 C 120 100 140 100 160 100 C 165 100 170 115 180 125');
  assert.equal(hit0.getAttribute('d'), edge0.getAttribute('d'));
  assert.equal(hit1.getAttribute('d'), edge1.getAttribute('d'));
  assert.equal(arrow0.getAttribute('d'), 'M 170 35 L 176 45 L 170 55');
  assert.equal(arrow1.getAttribute('d'), 'M 170 115 L 176 125 L 170 135');
  preview.reset();
  assert.equal(edge0.getAttribute('d'), d0);
  assert.equal(edge1.getAttribute('d'), d1);
  assert.equal(hit0.getAttribute('d'), hit0D);
  assert.equal(hit1.getAttribute('d'), d1);
  assert.equal(arrow0.getAttribute('d'), 'M 170 30 L 176 40 L 170 50');
  assert.equal(arrow1.getAttribute('d'), 'M 170 110 L 176 120 L 170 130');

  // Variable-end movement updates both duplicate starts and leaves the arrows
  // attached to the unselected module alone.
  preview = createNudgePreview(svg, select(['variable', 'x']));
  preview.move(5, 0);
  assert.equal(edge0.getAttribute('d'), 'M 105 60 L 150 60 L 180 40');
  assert.equal(edge1.getAttribute('d'), 'M 105 100 C 125 100 140 100 160 100 C 165 100 170 110 180 120');
  assert.equal(hit0.getAttribute('d'), edge0.getAttribute('d'));
  assert.equal(hit1.getAttribute('d'), edge1.getAttribute('d'));
  assert.equal(arrow0.getAttribute('d'), 'M 170 30 L 176 40 L 170 50');
  assert.equal(arrow1.getAttribute('d'), 'M 170 110 L 176 120 L 170 130');
  preview.reset();
  assert.equal(edge0.getAttribute('d'), d0);
  assert.equal(edge1.getAttribute('d'), d1);
  assert.equal(hit0.getAttribute('d'), hit0D);
});

test('same-named module and variable never lend their selection to each other\'s edges', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'x');
  addNode(svg, 'variable', 'x');
  addNode(svg, 'module', 'other');
  addNode(svg, 'variable', 'z');
  const toOther = 'M 100 60 L 100 20 L 200 20';
  const toModule = 'M 100 140 L 100 120 L 200 120';
  const arrowOther = addArrow(svg, { module: 'other', port: 'x', d: 'M 280 50 L 286 60 L 280 70' });
  const arrowModule = addArrow(svg, { module: 'x', port: 'z', d: 'M 180 110 L 186 120 L 180 130' });
  const otherEdge = addPair(svg, { module: 'other', port: 'x', from: 'variable', d: toOther });
  const moduleEdge = addPair(svg, { module: 'x', port: 'z', from: 'variable', d: toModule });

  let preview = createNudgePreview(svg, select(['module', 'x']));
  preview.move(7, 0);
  assert.equal(otherEdge.edge.getAttribute('d'), toOther);
  assert.equal(otherEdge.hit.getAttribute('d'), toOther);
  assert.equal(moduleEdge.edge.getAttribute('d'), 'M 100 140 L 100 120 L 207 120');
  assert.equal(moduleEdge.hit.getAttribute('d'), 'M 100 140 L 100 120 L 207 120');
  assert.equal(arrowOther.getAttribute('d'), 'M 280 50 L 286 60 L 280 70');
  assert.equal(arrowModule.getAttribute('d'), 'M 187 110 L 193 120 L 187 130');
  preview.reset();

  preview = createNudgePreview(svg, select(['variable', 'x']));
  preview.move(0, -6);
  assert.equal(otherEdge.edge.getAttribute('d'), 'M 100 54 L 100 20 L 200 20');
  assert.equal(otherEdge.hit.getAttribute('d'), 'M 100 54 L 100 20 L 200 20');
  assert.equal(moduleEdge.edge.getAttribute('d'), toModule);
  assert.equal(moduleEdge.hit.getAttribute('d'), toModule);
  assert.equal(arrowOther.getAttribute('d'), 'M 280 50 L 286 60 L 280 70');
  assert.equal(arrowModule.getAttribute('d'), 'M 180 110 L 186 120 L 180 130');
  preview.reset();

  preview = createNudgePreview(svg, select(['module', 'x'], ['variable', 'x']));
  preview.move(3, 4);
  assert.equal(otherEdge.edge.getAttribute('d'), 'M 103 64 L 100 20 L 200 20');
  assert.equal(moduleEdge.edge.getAttribute('d'), 'M 100 140 L 100 120 L 203 124');
  assert.equal(arrowOther.getAttribute('d'), 'M 280 50 L 286 60 L 280 70');
  assert.equal(arrowModule.getAttribute('d'), 'M 183 114 L 189 124 L 183 134');
  preview.reset();
  assert.equal(otherEdge.edge.getAttribute('d'), toOther);
  assert.equal(moduleEdge.edge.getAttribute('d'), toModule);
  assert.equal(arrowOther.getAttribute('d'), 'M 280 50 L 286 60 L 280 70');
  assert.equal(arrowModule.getAttribute('d'), 'M 180 110 L 186 120 L 180 130');
});

test('negative and fractional path coordinates move without precision noise', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  const d = 'M -10.5 2.5 L -3.2 4.1 C -3.2 4.1 0 0 5.5 8.25';
  const pair = addPair(svg, { module: 'm', port: 'x', from: 'variable', d });

  let preview = createNudgePreview(svg, select(['module', 'm']));
  preview.move(1.25, -0.5);
  assert.equal(pair.edge.getAttribute('d'), 'M -10.5 2.5 L -3.2 4.1 C -3.2 4.1 1.25 -0.5 6.75 7.75');
  preview.reset();

  preview = createNudgePreview(svg, select(['variable', 'x']));
  preview.move(-0.25, 0.25);
  assert.equal(pair.edge.getAttribute('d'), 'M -10.75 2.75 L -3.2 4.1 C -3.2 4.1 0 0 5.5 8.25');
  assert.equal(pair.hit.getAttribute('d'), pair.edge.getAttribute('d'));
  preview.reset();
  assert.equal(pair.edge.getAttribute('d'), d);
  assert.equal(pair.hit.getAttribute('d'), d);
});

test('the document is indexed once, empty selections are inert, and reset tolerates a replaced DOM', () => {
  const svg = new FakeSvg();
  const module = addNode(svg, 'module', 'm');
  const x = addNode(svg, 'variable', 'x');
  const d = 'M 100 60 L 200 60';
  const arrowD = 'M 190 55 L 196 60 L 190 65';
  const pair = addPair(svg, { module: 'm', port: 'x', from: 'variable', d });
  const arrow = addArrow(svg, { module: 'm', port: 'x', d: arrowD });

  let preview = createNudgePreview(svg, []);
  preview.move(5, 5);
  preview.reset();
  assert.equal(module.hasAttribute('transform'), false);
  assert.equal(x.hasAttribute('transform'), false);
  assert.equal(pair.edge.getAttribute('d'), d);
  assert.equal(pair.hit.getAttribute('d'), d);
  assert.equal(arrow.getAttribute('d'), arrowD);

  preview = createNudgePreview(svg, [{ kind: 'module', name: 'missing', path: [] }]);
  preview.move(5, 5);
  preview.reset();
  assert.equal(module.hasAttribute('transform'), false);
  assert.equal(pair.edge.getAttribute('d'), d);

  preview = createNudgePreview(svg, select(['module', 'm'], ['variable', 'x']));
  preview.move(5, 0);
  assert.equal(module.getAttribute('transform'), 'translate(5 0)');
  const queryCount = svg.queries.length;
  assert.ok(queryCount >= 1);
  preview.move(9, -2);
  preview.move(0, 0);
  preview.move(1, 1);
  preview.reset();
  preview.move(2, 2);
  preview.reset();
  assert.equal(svg.queries.length, queryCount, 'move/reset reuse the single index');

  // A render replacing the DOM mid-session must not make reset throw; the old
  // references return to their own originals and the fresh nodes stay untouched.
  preview.move(5, 0);
  svg.elements = [];
  assert.doesNotThrow(() => preview.reset());
  assert.equal(module.hasAttribute('transform'), false);
  assert.equal(x.hasAttribute('transform'), false);
  assert.equal(pair.edge.getAttribute('d'), d);
  assert.equal(pair.hit.getAttribute('d'), d);
  assert.equal(arrow.getAttribute('d'), arrowD);
});


function numericPairs(d) {
  const values = (d.match(/[0-9.-]+/g) || []).map(Number);
  const pairs = [];
  for (let index = 0; index + 1 < values.length; index += 2) {
    pairs.push([values[index], values[index + 1]]);
  }
  return pairs;
}

function assertPairDelta(actual, original, dx, dy, label) {
  assert.ok(Math.abs(actual[0] - (original[0] + dx)) < 1e-6, label + ' x: ' + actual[0] + ' vs ' + (original[0] + dx));
  assert.ok(Math.abs(actual[1] - (original[1] + dy)) < 1e-6, label + ' y: ' + actual[1] + ' vs ' + (original[1] + dy));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

// Build the same real node/edge/arrow attributes the app writes, using real
// layoutScope + planEdgeRoutes + edgePathData output (no example model).
function buildRenderedGraph() {
  const doc = emptyDoc();
  for (const name of ['x', 'y', 'z']) addVariable(doc, [], name, { dtype: 'float32' });
  addModule(doc, [], 'm', 'add', ['x', 'y'], ['z'], {});
  const layout = layoutScope(doc, [], {});
  const nodes = getScope(doc, []).modules;
  const routes = planEdgeRoutes(layout, nodes, []);
  const svg = new FakeSvg();
  let moduleNode = null;
  for (const module of layout.modules) {
    const node = addNode(svg, module.kind === 'subgraph' ? 'subgraph' : 'module', module.name);
    if (module.name === 'm') moduleNode = node;
  }
  for (const variable of layout.variables) addNode(svg, 'variable', variable.name);
  const entries = [];
  for (const route of routes) {
    const d = edgePathData(route.segments);
    const common = {
      module: route.module.name,
      kind: route.side,
      index: route.index,
      port: route.variable.name,
      from: route.fromVariable ? 'variable' : 'module',
      d,
    };
    const edge = addPath(svg, 'edge', common);
    const hit = addPath(svg, 'edge-hit', common);
    const arrowData = arrowForRoute(route);
    let arrow = null;
    let arrowD = null;
    if (arrowData) {
      const [wing, tip, otherWing] = arrowData.points;
      arrowD = 'M ' + round1(wing.x) + ' ' + round1(wing.y)
        + ' L ' + round1(tip.x) + ' ' + round1(tip.y)
        + ' L ' + round1(otherWing.x) + ' ' + round1(otherWing.y);
      arrow = addArrow(svg, { module: route.module.name, kind: route.side, index: route.index, port: route.variable.name, d: arrowD });
    }
    entries.push({ route, edge, hit, arrow, d, arrowD });
  }
  return { svg, entries, moduleNode };
}

test('real routing M/L/C paths move by endpoint, hit syncs, arrows follow the module, and reset is exact', () => {
  const { svg, entries, moduleNode } = buildRenderedGraph();
  const inputs = entries.filter((entry) => entry.route.side === 'inputs');
  const outputs = entries.filter((entry) => entry.route.side === 'outputs');
  assert.ok(inputs.length >= 2, 'two input routes from the real planner');
  assert.ok(outputs.length >= 1, 'one output route from the real planner');
  assert.ok(inputs.every((entry) => entry.arrow), 'input routes carry an arrow');
  assert.ok(outputs.every((entry) => entry.arrow === null), 'output routes have no arrow');

  function expectExactOriginals() {
    for (const entry of entries) {
      assert.equal(entry.edge.getAttribute('d'), entry.d);
      assert.equal(entry.hit.getAttribute('d'), entry.d);
      if (entry.arrow) assert.equal(entry.arrow.getAttribute('d'), entry.arrowD);
    }
  }

  function expectAllPairs(entry, delta, moved) {
    const before = numericPairs(entry.d);
    const after = numericPairs(entry.edge.getAttribute('d'));
    assert.equal(after.length, before.length, 'command count stays fixed');
    assert.equal(entry.hit.getAttribute('d'), entry.edge.getAttribute('d'), 'hit tracks its edge');
    for (let index = 0; index < before.length; index += 1) {
      const shift = moved(index, before.length);
      assertPairDelta(after[index], before[index], shift ? delta[0] : 0, shift ? delta[1] : 0, 'pair ' + index + ' of ' + entry.route.side);
    }
  }

  // Module only: the end of every input route and the start of the output
  // route follow it; the variable ends stay, and arrows travel with the module.
  let preview = createNudgePreview(svg, select(['module', 'm']));
  preview.move(7, -3);
  for (const entry of inputs) {
    expectAllPairs(entry, [7, -3], (index, length) => index === length - 1);
    const beforeArrow = numericPairs(entry.arrowD);
    const afterArrow = numericPairs(entry.arrow.getAttribute('d'));
    assert.equal(afterArrow.length, beforeArrow.length);
    for (let index = 0; index < beforeArrow.length; index += 1) {
      assertPairDelta(afterArrow[index], beforeArrow[index], 7, -3, 'arrow pair');
    }
  }
  for (const entry of outputs) {
    expectAllPairs(entry, [7, -3], (index) => index === 0);
  }
  assert.equal(moduleNode.getAttribute('transform'), 'translate(7 -3)');
  preview.reset();
  expectExactOriginals();
  assert.equal(moduleNode.hasAttribute('transform'), false);

  // Variables only: variable ends follow, module ends stay, arrows stay.
  preview = createNudgePreview(svg, select(['variable', 'x'], ['variable', 'y'], ['variable', 'z']));
  preview.move(-4, 6);
  for (const entry of inputs) {
    expectAllPairs(entry, [-4, 6], (index) => index === 0);
    assert.equal(entry.arrow.getAttribute('d'), entry.arrowD);
  }
  for (const entry of outputs) {
    expectAllPairs(entry, [-4, 6], (index, length) => index === length - 1);
  }
  preview.reset();
  expectExactOriginals();

  // Both ends: every control point and every arrow shifts; reset restores all.
  preview = createNudgePreview(svg, select(['module', 'm'], ['variable', 'x'], ['variable', 'y'], ['variable', 'z']));
  preview.move(6, 5);
  for (const entry of entries) {
    expectAllPairs(entry, [6, 5], () => true);
    if (entry.arrow) {
      const beforeArrow = numericPairs(entry.arrowD);
      const afterArrow = numericPairs(entry.arrow.getAttribute('d'));
      for (let index = 0; index < beforeArrow.length; index += 1) {
        assertPairDelta(afterArrow[index], beforeArrow[index], 6, 5, 'both-ends arrow');
      }
    }
  }
  preview.reset();
  expectExactOriginals();
});


test('a subgraph selection moves its boundary edges, hits and arrows', () => {
  const svg = new FakeSvg();
  addNode(svg, 'subgraph', 'block');
  addNode(svg, 'variable', 'x');
  const inputD = 'M 100 60 L 130 60 L 160 60';
  const outputD = 'M 200 50 L 240 50 L 260 50';
  const input = addPair(svg, { module: 'block', port: 'x', from: 'variable', d: inputD });
  const output = addPair(svg, { module: 'block', kind: 'outputs', port: 'x', from: 'module', d: outputD });
  const arrow = addArrow(svg, { module: 'block', port: 'x', d: 'M 150 50 L 156 55 L 150 60' });

  const preview = createNudgePreview(svg, select(['subgraph', 'block']));
  preview.move(5, -5);
  assert.equal(input.edge.getAttribute('d'), 'M 100 60 L 130 60 L 165 55');
  assert.equal(input.hit.getAttribute('d'), input.edge.getAttribute('d'));
  assert.equal(output.edge.getAttribute('d'), 'M 205 45 L 240 50 L 260 50');
  assert.equal(output.hit.getAttribute('d'), output.edge.getAttribute('d'));
  assert.equal(arrow.getAttribute('d'), 'M 155 45 L 161 50 L 155 55');
  preview.reset();
  assert.equal(input.edge.getAttribute('d'), inputD);
  assert.equal(input.hit.getAttribute('d'), inputD);
  assert.equal(output.edge.getAttribute('d'), outputD);
  assert.equal(output.hit.getAttribute('d'), outputD);
  assert.equal(arrow.getAttribute('d'), 'M 150 50 L 156 55 L 150 60');
});

test('unrelated nodes, variables, edges, hits and arrows are never written', () => {
  const svg = new FakeSvg();
  addNode(svg, 'module', 'm');
  addNode(svg, 'variable', 'x');
  addNode(svg, 'module', 'other');
  addNode(svg, 'variable', 'z');
  const touched = addPair(svg, { module: 'm', port: 'x', from: 'variable', d: 'M 100 60 L 160 60' });
  const unrelatedNode = addNode(svg, 'module', 'unrelated');
  const unrelatedVar = addNode(svg, 'variable', 'w');
  const unrelatedEdge = addPair(svg, { module: 'other', port: 'z', from: 'variable', d: 'M 20 20 L 70 20 L 90 40' });
  const unrelatedArrow = addArrow(svg, { module: 'other', port: 'z', d: 'M 70 30 L 76 40 L 70 50' });
  const unrelated = [unrelatedNode, unrelatedVar, unrelatedEdge.edge, unrelatedEdge.hit, unrelatedArrow];

  const preview = createNudgePreview(svg, select(['module', 'm'], ['variable', 'x']));
  preview.move(5, -5);
  assert.ok(touched.edge.writes.length > 0);
  assert.ok(touched.hit.writes.length > 0);
  for (const element of unrelated) assert.deepEqual(element.writes, [], 'never written while previewing');
  preview.reset();
  for (const element of unrelated) assert.deepEqual(element.writes, [], 'never written by reset either');
  assert.ok(touched.edge.writes.length >= 2);
  assert.ok(touched.hit.writes.length >= 2);
});
