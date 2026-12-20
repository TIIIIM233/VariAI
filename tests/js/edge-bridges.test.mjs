import test from "node:test";
import assert from "node:assert/strict";
import { planBridges } from "../../src/vari_ai/app/static/edge-bridges.mjs";
import { createEdgeEditor } from "../../src/vari_ai/app/static/edge-ui.mjs";
import { edgePathData } from "../../src/vari_ai/app/static/routing.mjs";

const pt = (x, y) => ({ x, y });
const line = (p0, p1) => ({ type: "line", p0, p1 });
const cubic = (p0, p1, p2, p3) => ({ type: "cubic", p0, p1, p2, p3 });

// Planner path input: plain data, never mutated.
const P = (key, segments, extra) => {
  const e = extra || {};
  return {
    key,
    segments,
    fromVariable: e.fromVariable !== false,
    variableName: e.variableName,
    moduleName: e.moduleName,
    boxes: Array.isArray(e.boxes) ? e.boxes : [],
  };
};

// ---- pure geometry -------------------------------------------------------

test("bridges: two orthogonal crossing lines yield exactly one arch plan", () => {
  const a = [line(pt(40, 100), pt(260, 100))];
  const b = [line(pt(150, 30), pt(150, 190))];
  const plans = planBridges([P("A", a), P("B", b)]);
  assert.equal(plans.length, 1);
  const p = plans[0];
  assert.ok(Math.abs(p.x - 150) < 1 && Math.abs(p.y - 100) < 1, "crossing point");
  assert.equal(p.overKey, "A");
  assert.equal(p.underKey, "B");
  assert.ok(p.archD && p.archD.indexOf("M") === 0, "arch d");
  assert.ok(p.gapD && p.eraseD, "gap/erase d");
  assert.ok(Number.isFinite(p.peak.x) && Number.isFinite(p.peak.y));
  assert.ok(p.feet.length === 2);
  assert.equal(p.gapD, p.archD, "gap mask follows the arch contour");
  assert.ok(p.gapD.indexOf(" C ") >= 0, "gapD is the arch cubic contour, not a long straight line");
  assert.equal(p.gapD.indexOf(" L "), -1, "gapD has no long straight under-line segment");
  assert.equal(p.gapHalf, undefined, "long straight gapHalf/reachV geometry removed");
});

test("bridges: detects a real crossing involving an S-curve cubic", () => {
  const s = cubic(pt(120, 30), pt(60, 70), pt(180, 130), pt(120, 190));
  const h = line(pt(40, 100), pt(260, 100));
  const plans = planBridges([P("A", [s]), P("B", [h])]);
  assert.ok(plans.length >= 1, "S curve crosses the horizontal wire");
  const keys = plans.map((p) => [p.overKey, p.underKey].sort().join("|"));
  assert.ok(keys.some((k) => k === "A|B"));
});

test("bridges: no bridge when the crossing is near an endpoint or arrow", () => {
  // crossing (95,100) is 5px from the end of horizontal A -> port/arrow zone
  const a = [line(pt(0, 100), pt(100, 100))];
  const b = [line(pt(95, 0), pt(95, 200))];
  assert.equal(planBridges([P("A", a), P("B", b)]).length, 0);
});

test("bridges: no bridge when the crossing lies on a node box", () => {
  const a = [line(pt(40, 100), pt(260, 100))];
  const b = [line(pt(150, 30), pt(150, 190))];
  const box = { x: 130, y: 80, w: 40, h: 40 };
  const plans = planBridges([P("A", a), P("B", b)], { boxes: [box] });
  assert.equal(plans.length, 0);
});

test("bridges: collinear overlap and parallel distinct lines produce no crossing", () => {
  const a = [line(pt(40, 100), pt(260, 100))];
  const overlap = [line(pt(60, 100), pt(200, 100))];
  assert.equal(planBridges([P("A", a), P("B", overlap)]).length, 0);
  const parallel = [line(pt(40, 140), pt(260, 140))];
  assert.equal(planBridges([P("A", a), P("C", parallel)]).length, 0);
});

test("bridges: crossing close to a real elbow bend is avoided", () => {
  // A turns at (100,100); B vertical x94 crosses the horizontal run 6px before the corner
  const a = [line(pt(40, 100), pt(100, 100)), line(pt(100, 100), pt(100, 170))];
  const b = [line(pt(94, 30), pt(94, 190))];
  const plans = planBridges([P("A", a), P("B", b)]);
  assert.equal(plans.length, 0, "bend-adjacent crossing must not be bridged");
});

test("bridges: shared fan-out identity near a common node is suppressed", () => {
  // Two sibling edges share variable v and cross while still inside the fan radius.
  const a = [line(pt(100, 100), pt(260, 60))];
  const b = [line(pt(100, 100), pt(260, 150))];
  // They only meet at the shared start (100,100); endpoint filter already rejects.
  const plans = planBridges([
    P("A", a, { variableName: "v", moduleName: "mA" }),
    P("B", b, { variableName: "v", moduleName: "mB" }),
  ]);
  assert.equal(plans.length, 0);
});

test("bridges: input paths and segments are never mutated", () => {
  const paths = [
    P("A", [line(pt(40, 100), pt(260, 100))]),
    P("B", [line(pt(150, 30), pt(150, 190))]),
  ];
  const before = JSON.stringify(paths);
  planBridges(paths);
  assert.equal(JSON.stringify(paths), before);
});

test("bridges: malformed and empty inputs are total", () => {
  assert.deepEqual(planBridges([]), []);
  assert.deepEqual(planBridges(null), []);
  assert.deepEqual(planBridges([{ key: "x" }]), []);
  assert.deepEqual(planBridges([P("A", [line(pt(0, 0), pt(50, 0))]), P("B", [line(pt(200, 200), pt(200, 260))])]), []);
});

test("bridges: dense close crossings are deduplicated and kept separated (bounded)", () => {
  const paths = [];
  let k = 0;
  for (let y = 100; y <= 200; y += 10) paths.push(P("H" + (k++), [line(pt(40, y), pt(300, y))]));
  for (let x = 100; x <= 200; x += 10) paths.push(P("V" + (k++), [line(pt(x, 40), pt(x, 300))]));
  const plans = planBridges(paths);
  assert.ok(plans.length > 0, "some bridges in a dense mesh");
  assert.ok(plans.length < 121, "close crossings merged/suppressed, got " + plans.length);
  for (let i = 0; i < plans.length; i += 1) {
    for (let j = i + 1; j < plans.length; j += 1) {
      const d = Math.hypot(plans[i].x - plans[j].x, plans[i].y - plans[j].y);
      assert.ok(d >= 14, "selected bridges must not overlap: " + d);
    }
  }
});

test("bridges: work caps bound huge coordinates, long lines and coincident overlap", () => {
  const huge = [
    P("HA", [line(pt(-1e8, 0), pt(1e8, 0))]),
    P("HB", [line(pt(0, -1e8), pt(0, 1e8))]),
  ];
  let r1;
  assert.doesNotThrow(() => { r1 = planBridges(huge, { boxes: [] }); });
  assert.ok(Array.isArray(r1));
  assert.ok(r1.length <= 200);

  const many = [];
  for (let i = 0; i < 400; i += 1) many.push(P("MH" + i, [line(pt(90, 100), pt(110, 100))]));
  for (let i = 0; i < 400; i += 1) many.push(P("MV" + i, [line(pt(100, 90), pt(100, 110))]));
  let r2;
  assert.doesNotThrow(() => { r2 = planBridges(many, { boxes: [] }); });
  assert.ok(Array.isArray(r2));
  assert.ok(r2.length <= 200);

  const mesh = [];
  let k = 0;
  for (let y = 60; y <= 340; y += 12) mesh.push(P("MY" + (k++), [line(pt(40, y), pt(400, y))]));
  for (let x = 60; x <= 340; x += 12) mesh.push(P("MX" + (k++), [line(pt(x, 40), pt(x, 400))]));
  let r3;
  assert.doesNotThrow(() => { r3 = planBridges(mesh, { boxes: [] }); });
  assert.ok(Array.isArray(r3));
  assert.ok(r3.length <= 200);
});
test("bridges: non-finite and beyond-safe coordinates degrade without hanging", () => {
  const bad = [
    P("A", [line(pt(NaN, 0), pt(100, 0))]),
    P("B", [line(pt(50, -1e8), pt(50, 1e8))]),
  ];
  let r;
  assert.doesNotThrow(() => { r = planBridges(bad, { boxes: [] }); });
  assert.deepEqual(r, []);
  const huge = [
    P("HA", [line(pt(1e24, 0), pt(2e24, 0))]),
    P("HB", [line(pt(1.5e24, -1e24), pt(1.5e24, 1e24))]),
  ];
  let r2;
  assert.doesNotThrow(() => { r2 = planBridges(huge, { boxes: [] }); });
  assert.deepEqual(r2, []);
});

test("bridges: a line over the piece budget aborts without filling the array", () => {
  const long = [
    P("LA", [line(pt(0, 0), pt(1e6, 0))]),
    P("LB", [line(pt(5e5, -100), pt(5e5, 100))]),
  ];
  let r;
  assert.doesNotThrow(() => { r = planBridges(long, { boxes: [] }); });
  assert.deepEqual(r, []);
});

test("bridges: many collinear same-key pieces in one cell stay bounded", () => {
  const segs = [];
  for (let i = 0; i < 500; i += 1) segs.push(line(pt(100, 100), pt(101, 100)));
  const paths = [P("K", segs), P("X", [line(pt(100.5, 60), pt(100.5, 140))])];
  let r;
  assert.doesNotThrow(() => { r = planBridges(paths, { boxes: [] }); });
  assert.ok(Array.isArray(r));
  assert.ok(r.length <= 200);
});
test("bridges: many tiny rounded corners leave a far clear crossing bridged", () => {
  const segs = [];
  // Dense cluster of very small (about 2px-radius) rounded cubic corners in one grid
  // region. At the old fixed 20 samples each became ~20 pieces and the same-key pair
  // checks hit the global cap, starving crossings in later cells.
  for (let i = 0; i < 60; i += 1) {
    segs.push(cubic(pt(100, 100), pt(101.1, 100), pt(102, 100.9), pt(102, 102)));
  }
  // long straight run leaving the corner cluster, crossed orthogonally far away
  segs.push(line(pt(104, 100), pt(400, 100)));
  const paths = [
    P("A", segs),
    P("B", [line(pt(300, 40), pt(300, 160))]),
  ];
  const plans = planBridges(paths, { boxes: [] });
  assert.ok(plans.length >= 1, "far orthogonal crossing still bridged after tiny-corner sampling, got " + plans.length);
  assert.ok(plans.some((p) => Math.abs(p.x - 300) < 3 && Math.abs(p.y - 100) < 3), "bridge located at the far crossing");
});
// ---- fake DOM integration with createEdgeEditor --------------------------

function makeEl(tag) {
  const children = [];
  const attrs = {};
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    children,
    attrs,
    style: {},
    dataset: {},
    parentNode: null,
    classList: {
      add(...cs) { cs.forEach((c) => c && classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      toggle(c, force) { const want = force === undefined ? !classes.has(c) : force; if (want) classes.add(c); else classes.delete(c); return want; },
      contains(c) { return classes.has(c); },
    },
    setAttribute(n, v) {
      n = String(n); v = String(v); attrs[n] = v;
      if (n === "class") { classes.clear(); v.split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); }
      if (n.indexOf("data-") === 0) {
        const camel = n.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        el.dataset[camel] = v;
      }
    },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; },
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n); },
    appendChild(c) { el.insertBefore(c, null); return c; },
    insertBefore(c, ref) {
      if (!c) return c;
      if (c.parentNode) { const i = c.parentNode.children.indexOf(c); if (i >= 0) c.parentNode.children.splice(i, 1); }
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx >= 0) children.splice(idx, 0, c); else children.push(c);
      c.parentNode = el;
      return c;
    },
    remove() { if (el.parentNode) { const i = el.parentNode.children.indexOf(el); if (i >= 0) el.parentNode.children.splice(i, 1); el.parentNode = null; } },
    contains(node) { let p = node; while (p) { if (p === el) return true; p = p.parentNode; } return false; },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) { return collect(el, sel)[0] || null; },
    querySelectorAll(sel) { return collect(el, sel); },
    getBBox() { return { x: 0, y: 0, width: 10, height: 10 }; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }; },
    closest() { return null; },
  };
  Object.defineProperty(el, "firstChild", { get() { return children[0] || null; }, configurable: true });
  return el;
}

function collect(root, sel) {
  const tokens = sel.split(".").filter(Boolean);
  const out = [];
  const walk = (node) => {
    for (const c of node.children) {
      let ok = true;
      for (const t of tokens) { if (!c.classList || !c.classList.contains(t)) { ok = false; break; } }
      if (ok) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

const fakeDocument = {
  createElementNS: (_ns, tag) => makeEl(tag),
  createElement: (tag) => makeEl(tag),
  elementFromPoint: () => null,
};

function routeA() {
  return {
    fromVariable: true, side: "inputs", index: 0,
    variable: { name: "vA", x: 0, y: 90, w: 40, h: 20 },
    module: { name: "mA", x: 260, y: 80, w: 60, h: 40 },
    segments: [line(pt(40, 100), pt(260, 100))],
  };
}
function routeB() {
  return {
    fromVariable: true, side: "inputs", index: 0,
    variable: { name: "vB", x: 130, y: 10, w: 40, h: 20 },
    module: { name: "mB", x: 120, y: 190, w: 60, h: 40 },
    segments: [line(pt(150, 30), pt(150, 190))],
  };
}

function makePaint(svg, record) {
  return function paint(styled, anchor) {
    const path = globalThis.document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("class", "edge");
    const d = edgePathData(styled.segments);
    path.setAttribute("d", d);
    svg.insertBefore(path, anchor);
    record.push({ path, d });
    return path;
  };
}

function makeEditor(svg, paint) {
  const canvas = makeEl("div");
  const deps = {
    svg, canvas,
    point: () => ({ x: 0, y: 0 }),
    context: () => ({ path: [], edgeStyles: new Map(), locked: false, busy: false }),
    clearItems() {},
    paint,
    changeStyle() {}, reconnect() {}, remove() {}, notify() {},
    hints: null,
  };
  return createEdgeEditor(deps, null);
}

test.beforeEach(() => { globalThis.document = fakeDocument; });
test.afterEach(() => { delete globalThis.document; });

test("integration: draw adds one bridge overlay, keeps route and path d unchanged", () => {
  const svg = makeEl("svg");
  const box = makeEl("g"); svg.appendChild(box);
  const anchor = svg.firstChild;
  const record = [];
  const editor = makeEditor(svg, makePaint(svg, record));
  const routes = [routeA(), routeB()];
  const snap = JSON.stringify(routes);

  editor.draw(routes, anchor);

  assert.equal(JSON.stringify(routes), snap, "route data not mutated");
  const group = svg.querySelector(".edge-bridges");
  assert.ok(group, "bridges overlay group added");
  assert.equal(group.querySelectorAll(".edge-bridge-arch").length, 1, "exactly one arch");
  assert.ok(group.querySelectorAll(".edge-bridge-gap").length >= 1, "under-line gap mask");
  assert.ok(group.querySelectorAll(".edge-bridge-erase").length >= 1, "chord erase mask");
  for (const rec of record) {
    assert.equal(rec.path.getAttribute("d"), rec.d, "painted path d untouched by bridges");
  }
  const hits = svg.querySelectorAll(".edge-hit");
  assert.equal(hits.length, 2);
  for (const h of hits) {
    const d = h.getAttribute("d");
    assert.ok(record.some((r) => r.d === d), "hit path keeps original d");
    assert.ok(h.getAttribute("data-edge-module"));
  }
});

test("integration: quick and skipBridges omit overlay; redraw never duplicates group", () => {
  const svg = makeEl("svg");
  const box = makeEl("g"); svg.appendChild(box);
  const anchor = svg.firstChild;
  const editor = makeEditor(svg, makePaint(svg, []));

  editor.draw([routeA(), routeB()], anchor, { quick: true });
  assert.equal(svg.querySelector(".edge-bridges"), null, "quick preview skips bridges");

  editor.draw([routeA(), routeB()], anchor);
  assert.ok(svg.querySelector(".edge-bridges"), "exact draw shows bridges");

  editor.draw([routeA(), routeB()], anchor);
  assert.equal(svg.querySelectorAll(".edge-bridges").length, 1, "old overlay removed on redraw");

  const svg2 = makeEl("svg");
  const box2 = makeEl("g"); svg2.appendChild(box2);
  const editor2 = makeEditor(svg2, makePaint(svg2, []));
  editor2.draw([routeA(), routeB()], svg2.firstChild, { skipBridges: true });
  assert.equal(svg2.querySelector(".edge-bridges"), null);
});

test("integration: paint returning null does not throw and adds no overlay", () => {
  const svg = makeEl("svg");
  const box = makeEl("g"); svg.appendChild(box);
  const anchor = svg.firstChild;
  const editor = makeEditor(svg, () => null);
  assert.doesNotThrow(() => editor.draw([routeA(), routeB()], anchor));
  assert.equal(svg.querySelector(".edge-bridges"), null);
});

test("integration: moving an unconnected obstacle box invalidates cached bridges", () => {
  const svg = makeEl("svg");
  const boxG = makeEl("g"); svg.appendChild(boxG);
  const anchor = svg.firstChild;
  const editor = makeEditor(svg, makePaint(svg, []));
  const obstacle = { name: "obs", x: 0, y: 0, w: 10, h: 10 };
  const sharedObs = { modules: [obstacle], variables: [] };
  const mk = () => [
    Object.assign(routeA(), { obstacles: sharedObs }),
    Object.assign(routeB(), { obstacles: sharedObs }),
  ];
  editor.draw(mk(), anchor);
  const g1 = svg.querySelector(".edge-bridges");
  assert.ok(g1, "bridge overlay present before box moves onto the crossing");
  assert.equal(g1.querySelectorAll(".edge-bridge-arch").length, 1);
  obstacle.x = 130; obstacle.y = 80; obstacle.w = 40; obstacle.h = 40;
  editor.draw(mk(), anchor);
  const g2 = svg.querySelector(".edge-bridges");
  assert.ok(!g2 || g2.querySelectorAll(".edge-bridge-arch").length === 0, "cached bridge must be recomputed away over the moved box");
});
