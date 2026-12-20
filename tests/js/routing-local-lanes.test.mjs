import test from 'node:test';
import assert from 'node:assert/strict';
import { arrowForRoute, planEdgeRoutes, sampleRoute } from '../../src/vari_ai/app/static/routing.mjs';

// Synthetic geometry only. No examples/model.json, no fs, no user models.
// Local-lane / bounded-detour regression for task-141 (flow-local).
const TOL = 0.05;
const EPS = 1e-6;

function build(variables, modules) {
  const edges = modules.flatMap((m) => (m.inputs ?? []).map((port) => ({
    from: { kind: 'variable', name: port },
    to: { kind: 'module', name: m.name, port },
  })));
  const nodes = Object.fromEntries(modules.map((m) => [m.name, { inputs: m.inputs ?? [], outputs: m.outputs ?? [] }]));
  return { layout: { variables, modules, edges }, nodes, textBoxes: [] };
}

const tagOf = (r) => `${r.variable.name}->${r.module.name}`;

function measure(route) {
  const points = sampleRoute(route.segments, 2);
  let len = 0;
  for (let k = 1; k < points.length; k++) len += Math.hypot(points[k].x - points[k - 1].x, points[k].y - points[k - 1].y);
  const head = points[0];
  const tail = points.at(-1);
  const direct = head && tail ? Math.hypot(head.x - tail.x, head.y - tail.y) : NaN;
  return { points, len, direct };
}

function assertNoBoxHit(points, layout, tag) {
  for (const b of [...layout.modules, ...layout.variables]) {
    const hit = points.some((p) => p.x > b.x + TOL && p.x < b.x + b.w - TOL
      && p.y > b.y + TOL && p.y < b.y + b.h - TOL);
    assert.ok(!hit, `${tag} enters box ${b.name}`);
  }
}

test('a close blocked-local edge keeps a short local rail instead of a graph-spanning bus', () => {
  // src chip lower-right, a blocker variable above it, sink module to the right
  // with its port high and a small horizontal gap (dx < lead+S span). The global
  // top/bottom bus used to return before the bounded local grid, sending this
  // ~90px-direct edge on a >1000px loop (and sometimes through the blocker).
  const fixture = build(
    [
      { name: 'src', x: 300, y: 320, w: 120, h: 30 },
      { name: 'blk', x: 300, y: 170, w: 120, h: 40 },
    ],
    [
      { name: 'sink', kind: 'subgraph', x: 440, y: 190, w: 150, h: 120, inputs: ['src'], outputs: [] },
    ],
  );
  const routes = planEdgeRoutes(fixture.layout, fixture.nodes, fixture.textBoxes);
  assert.equal(routes.length, 1, 'one drawable edge');
  const route = routes[0];
  assert.equal(tagOf(route), 'src->sink');
  const { points, len, direct } = measure(route);
  assertNoBoxHit(points, fixture.layout, tagOf(route));
  // QA long-route criterion (reference.mjs): an edge is a pathological detour
  // only when length > direct*1.8 + 45. The global bus is ~10x; a local rail ~1.2x.
  assert.ok(Number.isFinite(direct) && direct > 0, 'finite direct distance');
  assert.ok(len <= direct * 1.8 + 45, `${tagOf(route)} detoured ${len.toFixed(0)}px vs direct ${direct.toFixed(0)}px (graph-spanning bus?)`);
  // Preserve port semantics, horizontal leads, anchor/port pins and arrow.
  const { port, segments } = route;
  const first = segments[0];
  const last = segments.at(-1);
  assert.ok(first && last, 'has end segments');
  assert.ok(first.type === 'line' && last.type === 'line', `${tagOf(route)} straight end leads`);
  assert.ok(Math.abs(first.p1.y - first.p0.y) < EPS && Math.abs(last.p1.y - last.p0.y) < EPS, `${tagOf(route)} horizontal leads`);
  assert.ok(Math.hypot(first.p0.x - (route.variable.x + route.variable.w), first.p0.y - (route.variable.y + route.variable.h / 2)) < 0.01, `${tagOf(route)} variable anchor pinned`);
  assert.ok(Math.hypot(last.p1.x - port.x, last.p1.y - port.y) < 0.01, `${tagOf(route)} port pinned`);
  const arrow = arrowForRoute(route);
  assert.ok(arrow && Math.hypot(arrow.tip.x - port.x + 9, arrow.tip.y - port.y) < 0.01, `${tagOf(route)} arrow stays on input lead`);
});

test('an aligned unblocked edge stays one short straight line', () => {
  const fixture = build(
    [{ name: 'src', x: 80, y: 200, w: 100, h: 30 }],
    [{ name: 'sink', kind: 'subgraph', x: 360, y: 180, w: 150, h: 70, inputs: ['src'], outputs: [] }],
  );
  const [route] = planEdgeRoutes(fixture.layout, fixture.nodes, fixture.textBoxes);
  const { len, direct } = measure(route);
  assert.equal(route.segments.length, 1, 'single straight segment');
  assert.ok(len <= direct * 1.5 + 40, `clean edge not short: ${len.toFixed(0)} vs ${direct.toFixed(0)}`);
  assertNoBoxHit(sampleRoute(route.segments, 2), fixture.layout, tagOf(route));
});

test('tight 22px port gap keeps a compact arrow lead instead of a box-crossing loop', () => {
  // Dense-QA failure class: the input port sits inside a neighbouring variable's
  // y-band with only ~22.5px free to its left. The hard 24/26px lead enters that
  // box, the regular relaxed grids give up, and fallback loops graph-wide
  // (1782/2378px) while grazing the box. A compact 16-18px arrow lead (tip 9 /
  // wings 15 still on the final horizontal segment, endpoints fixed) threads it.
  const fixture = build(
    [
      { name: 'src', x: 257.5, y: 320, w: 120, h: 30 },
      { name: 'blk', x: 257.5, y: 210, w: 120, h: 60 },
    ],
    [
      { name: 'sink', kind: 'subgraph', x: 400, y: 180, w: 150, h: 120, inputs: ['src'], outputs: [] },
    ],
  );
  const routes = planEdgeRoutes(fixture.layout, fixture.nodes, fixture.textBoxes);
  assert.equal(routes.length, 1, 'one drawable edge');
  const route = routes[0];
  assert.equal(tagOf(route), 'src->sink');
  const { points, len, direct } = measure(route);
  assertNoBoxHit(points, fixture.layout, tagOf(route));
  assert.ok(Number.isFinite(direct) && direct > 0, 'finite direct distance');
  assert.ok(len <= direct * 1.8 + 45, `${tagOf(route)} looped ${len.toFixed(0)}px vs direct ${direct.toFixed(0)} in a tight port gap`);
  const { port, segments } = route;
  const last = segments.at(-1);
  assert.ok(last && last.type === 'line' && Math.abs(last.p1.y - last.p0.y) < EPS, `${tagOf(route)} horizontal arrow lead`);
  assert.ok(Math.hypot(last.p1.x - port.x, last.p1.y - port.y) < 0.01, `${tagOf(route)} port endpoint fixed`);
  const arrow = arrowForRoute(route);
  assert.ok(arrow && Math.hypot(arrow.tip.x - port.x + 9, arrow.tip.y - port.y) < 0.01, `${tagOf(route)} arrow tip stays 9px before port`);
  const leadLeft = Math.min(last.p0.x, last.p1.x);
  assert.ok(leadLeft <= port.x - 15 + EPS, `${tagOf(route)} final lead still spans the arrow wings`);
});
