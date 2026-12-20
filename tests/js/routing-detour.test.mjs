import test from "node:test";
import assert from "node:assert/strict";
import { arrowForRoute, planEdgeRoutes, sampleRoute } from "../../src/vari_ai/app/static/routing.mjs";

// Screenshot pixels are ~1.25x layout pixels. Labels sit inside their boxes, so
// module/variable boxes are the real obstacles; point crossings are allowed.
const S = 0.8;
const TOL = 0.05;
const EPS = 1e-6;

function build(variables, modules) {
  const edges = modules.flatMap((m) => (m.inputs ?? []).map((port) => ({
    from: { kind: "variable", name: port }, to: { kind: "module", name: m.name, port },
  })));
  const nodes = Object.fromEntries(modules.map((m) => [m.name, { inputs: m.inputs ?? [], outputs: [] }]));
  return { layout: { variables, modules, edges }, nodes, textBoxes: [] };
}

function screenshot(keeper) {
  const variables = [["ego_init", 95, 58], ["event_rows", 85, 200], ["other_init", 56, 297],
    ["ego_pos_valid_1", 56, 384], ["pos_p_1", 69, 471]].map(([name, left, cy]) => ({
    name, x: left * S, y: (cy - 19) * S, w: (280 - left) * S, h: 38 * S }));
  const modules = [["event_encoder", 158, ["event_rows"]],
    ["time_attn_ego", 38, ["ego_init", "ego_pos_valid_1"]],
    ["time_attn_other", 278, ["other_init", "pos_p_1"]]].map(([name, top, inputs]) => ({
    name, kind: "subgraph", x: 370 * S, y: top * S, w: 215 * S, h: 84 * S, inputs, outputs: [] }));
  if (keeper) modules.push({ name: "keeper", kind: "module", x: 563 * S, y: 372 * S, w: 176 * S, h: 68 * S });
  modules.push({ name: "remote", kind: "module", x: 360, y: 734, w: 64, h: 80 });
  return build(variables, modules);
}

const anchor = (r) => ({ x: r.variable.x + r.variable.w, y: r.variable.y + r.variable.h / 2 });
const tagOf = (r) => `${r.variable.name}->${r.module.name}`;

function assertLeads(route) {
  const tag = tagOf(route);
  const { port, segments } = route;
  const first = segments[0], last = segments.at(-1);
  assert.ok(first.type === "line" && last.type === "line", `${tag}: straight ends`);
  assert.ok(Math.abs(first.p1.y - first.p0.y) < EPS && Math.abs(last.p1.y - last.p0.y) < EPS, tag);
  assert.ok(Math.hypot(first.p0.x - anchor(route).x, first.p0.y - anchor(route).y) < 0.01, tag);
  assert.ok(Math.hypot(last.p1.x - port.x, last.p1.y - port.y) < 0.01, tag);
  assert.ok(first.p1.x - first.p0.x >= 8 - EPS, `${tag}: short variable lead`);
  assert.ok(last.p1.x - last.p0.x >= 24 - EPS, `${tag}: 24px input lead shortened`);
  const arrow = arrowForRoute(route);
  assert.ok(arrow && Math.hypot(arrow.tip.x - port.x + 9, arrow.tip.y - port.y) < 0.01, `${tag}: arrow moved`);
}

function assertClear(points, layout, tag) {
  for (const b of [...layout.modules, ...layout.variables]) {
    const hit = points.some((p) => p.x > b.x + TOL && p.x < b.x + b.w - TOL
      && p.y > b.y + TOL && p.y < b.y + b.h - TOL);
    assert.ok(!hit, `${tag}: enters ${b.name}`);
  }
}

function assertShort(route, layout) {
  const tag = tagOf(route);
  assertLeads(route);
  const start = anchor(route), end = route.port;
  const points = sampleRoute(route.segments, 0.25);
  const loX = Math.min(start.x, end.x), hiX = Math.max(start.x, end.x);
  const loY = Math.min(start.y, end.y), hiY = Math.max(start.y, end.y);
  const dirX = Math.sign(end.x - start.x), dirY = Math.sign(end.y - start.y) || 1;
  const inside = points.every((p) => p.x >= loX - TOL && p.x <= hiX + TOL
    && p.y >= loY - TOL && p.y <= hiY + TOL);
  assert.ok(inside, `${tag}: leaves local corridor`);
  const steps = points.slice(1).map((p, i) => [p.x - points[i].x, p.y - points[i].y]);
  assert.ok(steps.every(([dx, dy]) => dx * dirX >= -TOL && dy * dirY >= -TOL), `${tag}: not monotone`);
  const length = steps.reduce((sum, [dx, dy]) => sum + Math.hypot(dx, dy), 0);
  assertClear(points, layout, tag);
  const straight = Math.hypot(end.x - start.x, end.y - start.y);
  assert.ok(length <= straight * 1.5 + 40, `${tag}: detoured ${length.toFixed(1)}px`);
}

function assertWires(routes) {
  let crossingPairs = 0;
  const pairs = routes.flatMap((a, i) => routes.slice(i + 1).map((b) => [a, b]));
  for (const [first, second] of pairs) {
    const a = sampleRoute(first.segments, 0.5), b = sampleRoute(second.segments, 0.5);
    const hits = a.flatMap((p, k) => (b.some((q) => Math.hypot(p.x - q.x, p.y - q.y) <= 0.75) ? [k] : []));
    const pair = `${first.variable.name}/${second.variable.name}`;
    assert.ok(hits.length <= 16, `${pair}: long collinear run`);
    assert.ok(hits.every((k, n) => n === 0 || k - hits[n - 1] <= 3), `${pair}: repeated crossing`);
    if (hits.length) crossingPairs += 1;
  }
  assert.ok(crossingPairs <= 2, `too many crossing pairs: ${crossingPairs}`);
}

function planScreenshot(keeper) {
  const { layout, nodes, textBoxes } = screenshot(keeper);
  return { layout, routes: planEdgeRoutes(layout, nodes, textBoxes) };
}

test("screenshot with keeper: all five wires stay short, local and clear", () => {
  const { layout, routes } = planScreenshot(true);
  assert.deepEqual(routes.map((r) => `${tagOf(r)}[${r.index}]`), [
    "event_rows->event_encoder[0]", "ego_init->time_attn_ego[0]",
    "ego_pos_valid_1->time_attn_ego[1]", "other_init->time_attn_other[0]",
    "pos_p_1->time_attn_other[1]", ]);
  for (const route of routes) assertShort(route, layout);
  assert.ok(Math.hypot(routes[2].port.x - 296, routes[2].port.y - 81.6) < 0.01, "target port moved");
  assertWires(routes);
});

test("without keeper: ego_pos_valid_1 and the other four stay local", () => {
  const { layout, routes } = planScreenshot(false);
  for (const route of routes) assertShort(route, layout);
  assertWires(routes);
});

test("without keeper: pos_p_1 also stays local", () => {
  const { layout, routes } = planScreenshot(false);
  assertShort(routes.find((r) => r.variable.name === "pos_p_1"), layout);
});

test("a real module wall in the corridor still forces a detour", () => {
  const fixture = build(
    [{ name: "src", x: 40, y: 120, w: 100, h: 30 }],
    [{ name: "sink", kind: "subgraph", x: 340, y: 100, w: 160, h: 70, inputs: ["src"], outputs: [] },
      { name: "wall", kind: "module", x: 190, y: 90, w: 80, h: 100 }],
  );
  const [route] = planEdgeRoutes(fixture.layout, fixture.nodes, fixture.textBoxes);
  assertLeads(route);
  const points = sampleRoute(route.segments, 0.25);
  assertClear(points, fixture.layout, "wall route");
  const wall = fixture.layout.modules.find((m) => m.name === "wall");
  assert.ok(points.some((p) => p.y < wall.y - 2 || p.y > wall.y + wall.h + 2),
    "a real wall must push the route outside its vertical band");
});
