import test from "node:test";
import assert from "node:assert/strict";
import { emptyDoc, addVariable, addModule, addSubgraph } from "../../src/vari_ai/app/static/doc.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import { applyPositions, positionKey } from "../../src/vari_ai/app/static/positions.mjs";
import { boundaryHints } from "../../src/vari_ai/app/static/subgraph.mjs";
import { graphSignature, planEdgeRoutes } from "../../src/vari_ai/app/static/routing.mjs";
import { previewLayout, setPreviewExpanded } from "../../src/vari_ai/app/static/subgraph-preview.mjs";

const key = (path) => JSON.stringify(path);
const sorted = (values) => [...values].sort();

function boxesOf(layout) {
  return [...layout.modules, ...layout.variables];
}

function clearance(a, b) {
  const dx = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.max(dx, dy);
}

function assertNoOverlap(layout, min = 0.5) {
  const boxes = boxesOf(layout);
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const gap = clearance(boxes[i], boxes[j]);
      assert.ok(gap >= min, `${boxes[i].name} 与 ${boxes[j].name} 间距 ${gap} < ${min}`);
    }
  }
}

function routeControlPoints(layout, nodes) {
  const points = [];
  for (const route of planEdgeRoutes(layout, nodes, [])) {
    for (const segment of route.segments || []) {
      for (const point of [segment.p0, segment.p1, segment.p2, segment.p3]) {
        if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
          points.push(point);
        }
      }
    }
  }
  return points;
}

// The mapping parent = dx + scale * inner must put every inner box and every
// routed-edge control point inside the expanded card, with a real gap below
// the 40px header, and inside preview.content's ink bounds.
function assertPreviewInsideCard(preview, card) {
  const inner = [...preview.layout.modules, ...preview.layout.variables];
  assert.ok(inner.length > 0, "fixture should have inner content");
  const checkPoint = (ix, iy, label) => {
    assert.ok(ix >= preview.content.x - 1e-6, `${label} 超出 content 左界`);
    assert.ok(iy >= preview.content.y - 1e-6, `${label} 超出 content 上界`);
    assert.ok(ix <= preview.content.x + preview.content.w + 1e-6, `${label} 超出 content 右界`);
    assert.ok(iy <= preview.content.y + preview.content.h + 1e-6, `${label} 超出 content 下界`);
    const x = preview.dx + preview.scale * ix;
    const y = preview.dy + preview.scale * iy;
    assert.ok(x >= card.x - 1e-6 && x <= card.x + card.w + 1e-6, `${label} x 越界`);
    assert.ok(y >= card.y + 40 + 12 - 1e-6, `${label} 贴近顶栏横线或进入标题区`);
    assert.ok(y <= card.y + card.h + 1e-6, `${label} y 越界`);
  };
  for (const box of inner) {
    for (const [ix, iy] of [[box.x, box.y], [box.x + box.w, box.y + box.h]]) {
      checkPoint(ix, iy, box.name);
    }
  }
  // Route control points bound the drawn cubic curves; they must be framed too.
  for (const point of routeControlPoints(preview.layout, preview.nodes)) {
    checkPoint(point.x, point.y, "route");
  }
}

// ------------------------- state: expanded Set ----------------------------

function branchingDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "v", { dtype: "float32" });
  addVariable(doc, [], "out", { dtype: "float32" });
  addModule(doc, [], "leaf", "relu", ["v"], ["out"]);
  addSubgraph(doc, [], "a");
  addSubgraph(doc, ["a"], "x");
  addSubgraph(doc, ["a", "x"], "deep");
  addSubgraph(doc, ["a"], "y");
  addSubgraph(doc, [], "b");
  addSubgraph(doc, ["b"], "x");
  return doc;
}

test("setPreviewExpanded toggles, recursively expands and clears subtrees", () => {
  const doc = branchingDoc();
  const initial = new Set([key(["a", "y"]), key(["b"])]);
  const initialSnapshot = sorted(initial);

  const toggled = setPreviewExpanded(initial, doc, ["a", "x"], "toggle");
  assert.notStrictEqual(toggled, initial);
  assert.deepEqual(sorted(toggled), sorted([key(["a", "y"]), key(["a", "x"]), key(["b"])]));
  assert.deepEqual(sorted(initial), initialSnapshot, "input Set 不得被修改");

  const all = setPreviewExpanded(initial, doc, ["a"], "all");
  assert.deepEqual(sorted(all), sorted([
    key(["a"]), key(["a", "x"]), key(["a", "x", "deep"]), key(["a", "y"]), key(["b"]),
  ]));
  assert.deepEqual(sorted(initial), initialSnapshot, "all 也不得修改输入");

  const collapsed = setPreviewExpanded(all, doc, ["a"], "toggle");
  assert.deepEqual(sorted(collapsed), [key(["b"])], "收起必须同时清掉整棵已展开子树");

  const stale = new Set([key(["a", "x"]), key(["a", "y"]), key(["b"])]);
  const closed = setPreviewExpanded(stale, doc, ["a"], "close");
  assert.deepEqual(sorted(closed), [key(["b"])], "close 即使父键缺失也清子树");
  assert.deepEqual(sorted(stale), sorted([key(["a", "x"]), key(["a", "y"]), key(["b"])]));

  // 同名作用域按完整路径区分，互不牵连。
  const left = setPreviewExpanded(new Set(), doc, ["a", "x"], "toggle");
  const both = setPreviewExpanded(left, doc, ["b", "x"], "toggle");
  assert.deepEqual(sorted(left), [key(["a", "x"])]);
  assert.deepEqual(sorted(both), sorted([key(["a", "x"]), key(["b", "x"])]));
  const justRight = setPreviewExpanded(both, doc, ["b", "x"], "toggle");
  assert.deepEqual(sorted(justRight), [key(["a", "x"])]);

  // 非子图、缺失路径、空路径和未知模式都是无副作用的拷贝。
  const base = new Set([key(["b"])]);
  for (const [path, mode] of [
    [["leaf"], "toggle"], [["missing"], "toggle"], [["a", "nope"], "all"],
    [[], "all"], [["a"], "explode"],
  ]) {
    const next = setPreviewExpanded(base, doc, path, mode);
    assert.notStrictEqual(next, base);
    assert.deepEqual(sorted(next), sorted(base), `${path.join("/")} ${mode} 不应改动集合`);
  }
});

// ------------------------------- fixtures ---------------------------------

function blockDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "mid", { dtype: "float32" });
  addModule(doc, ["block"], "first", "relu", ["x"], ["mid"]);
  addModule(doc, ["block"], "second", "relu", ["mid"], ["y"]);
  return doc;
}

// Root has only the one block, so its expansion has no competing preview.
function soloBlockDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "mid", { dtype: "float32" });
  addModule(doc, ["block"], "first", "relu", ["x"], ["mid"]);
  return doc;
}

// --------------------------- preview: basics ------------------------------

test("previewLayout is an identity when no existing subgraph is expanded", () => {
  const doc = blockDoc();
  const layout = layoutScope(doc, []);
  const opts = { doc, path: [], positions: new Map(), bindings: [], scopeShapes: {}, expanded: new Set() };
  assert.strictEqual(previewLayout(layout, opts), layout);
  assert.strictEqual(previewLayout(layout, { ...opts, expanded: new Set([key(["other"])]) }), layout);
  assert.strictEqual(previewLayout(layout, { ...opts, expanded: new Set([key(["block", "deeper"])]) }), layout);
  assert.strictEqual(previewLayout(layout, { ...opts, doc: emptyDoc(), expanded: new Set([key(["block"])]) }), layout);
  assert.strictEqual(previewLayout(null, opts), null);
  // A non-subgraph name can never create a preview.
  const branch = branchingDoc();
  const plainLayout = layoutScope(branch, []);
  assert.strictEqual(
    previewLayout(plainLayout, { ...opts, doc: branch, expanded: new Set([key(["leaf"])]) }),
    plainLayout,
  );
});

test("previewLayout expands one subgraph in place, read-only, with full geometry", () => {
  const doc = blockDoc();
  const original = layoutScope(doc, []);
  const originalSnapshot = structuredClone(original);
  const docSnapshot = structuredClone(doc);
  const expanded = new Set([key(["block"])]);
  const options = { doc, path: [], positions: new Map(), bindings: [], scopeShapes: {}, expanded };
  const result = previewLayout(original, options);
  const card = result.modules.find((module) => module.name === "block");
  const before = original.modules.find((module) => module.name === "block");
  const preview = card.preview;

  assert.notStrictEqual(result, original);
  assert.deepEqual(original, originalSnapshot, "原始布局不得被修改");
  assert.deepEqual(doc, docSnapshot, "文档不得被修改");
  assert.deepEqual(sorted(expanded), [key(["block"])]);

  assert.equal(card.kind, "subgraph");
  assert.equal(card.x, before.x);
  assert.equal(card.y, before.y);
  assert.ok(card.w > before.w && card.h > before.h);
  assert.ok(card.w >= 224 && card.h >= 96);
  assert.deepEqual(card.inputs, before.inputs);
  assert.deepEqual(card.outputs, before.outputs);
  assert.deepEqual(result.edges, original.edges, "父级边必须完整保留");
  assert.deepEqual(sorted(result.variables.map((v) => v.name)), sorted(original.variables.map((v) => v.name)));

  assert.strictEqual(preview.nodes, doc.modules.block.modules);
  assert.deepEqual(preview.path, ["block"]);
  assert.deepEqual(preview.layout, layoutScope(doc, ["block"]));
  assert.ok(preview.scale > 0 && preview.scale <= 1);
  assert.ok(Number.isFinite(preview.dx) && Number.isFinite(preview.dy));
  assertPreviewInsideCard(preview, card);
  // The simple card's routes sit inside its boxes, so only the mandatory pads
  // apply: it must not balloon just because ink bounds now include routes.
  const innerBoxes = boxesOf(preview.layout);
  const innerLeft = Math.min(...innerBoxes.map((b) => b.x));
  const innerRight = Math.max(...innerBoxes.map((b) => b.x + b.w));
  assert.ok(card.w <= Math.ceil(innerRight - innerLeft + 32), "简单卡片被路由取景过度放大");
  const mappedTop = Math.min(...innerBoxes.map((b) => preview.dy + preview.scale * b.y));
  assert.ok(mappedTop - (card.y + 40) >= 12, "内部节点与顶栏横线必须留有间距");

  const boxes = boxesOf(result);
  const right = Math.max(...boxes.map((b) => b.x + b.w));
  const bottom = Math.max(...boxes.map((b) => b.y + b.h));
  assert.ok(result.width >= right + 20 - 1e-6);
  assert.ok(result.height >= bottom + 20 - 1e-6);
  assert.ok(result.width >= original.width && result.height >= original.height);
  assertNoOverlap(result, 12);

  // .preview 会进入 graphSignature：必须是可 JSON 序列化的普通数据，不能有环。
  const signature = graphSignature({ path: [], layout: result, shapes: {}, pinned: [], ports: [] });
  assert.equal(typeof signature, "string");
  const serialized = JSON.stringify(result);
  assert.equal(JSON.parse(serialized).modules.find((m) => m.name === "block").preview.path[0], "block");
  assert.ok(!serialized.includes("circular"));
  // 内部布局与预览数据都是新对象，不与父层共享引用。
  assert.notStrictEqual(preview.layout, result);
  assert.notStrictEqual(preview.layout.modules, result.modules);
});

test("a back-folding route outside the inner boxes is framed with safe right and top padding", () => {
  const doc = emptyDoc();
  for (const name of ["x", "b", "scaled", "sout"]) {
    addVariable(doc, [], name, { dtype: "float32" });
  }
  addModule(doc, [], "scale", "scale", ["x", "scaled"], ["b"]);
  addSubgraph(doc, [], "Inner");
  addModule(doc, ["Inner"], "inner", "add", ["b", "scaled"], ["sout"]);
  // The output chip sits lower-left of the module, so its wire leaves the
  // module on the right, folds around and comes back to the left-bottom.
  const positions = new Map([
    [positionKey(["Inner"], "variable", "sout"), { x: 20, y: 260 }],
  ]);
  const original = layoutScope(doc, []);
  const options = {
    doc, path: [], positions, bindings: [], scopeShapes: {},
    expanded: new Set([key(["Inner"])]),
  };
  const result = previewLayout(original, options);
  const card = result.modules.find((module) => module.name === "Inner");
  const preview = card.preview;
  const expected = applyPositions(layoutScope(doc, ["Inner"]), positions, ["Inner"]);
  const boxRight = Math.max(...boxesOf(expected).map((b) => b.x + b.w));
  const control = routeControlPoints(expected, doc.modules.Inner.modules);
  const routeRight = Math.max(...control.map((point) => point.x));
  assert.ok(control.length > 0, "fixture should have inner routes");
  assert.ok(routeRight > boxRight + 16, `fixture must reproduce the folded route: ${routeRight} vs ${boxRight}`);

  assert.deepEqual(preview.layout, expected);
  assert.deepEqual(preview.nodes, doc.modules.Inner.modules);
  assert.deepEqual(preview.path, ["Inner"]);
  // Box-only bounds used to stop at the boxes and let the plotted route leave
  // the card: content and scale must now include the control ink.
  assert.ok(preview.content.x + preview.content.w >= routeRight - 1e-6, "回折路线超出 content 右界");
  assert.ok(preview.content.x + preview.content.w > boxRight, "取景应超过盒子右界以容纳回折线");
  assertPreviewInsideCard(preview, card);

  const mappedRouteRight = Math.max(...control.map((point) => preview.dx + preview.scale * point.x));
  const routeMargin = card.x + card.w - mappedRouteRight;
  assert.ok(routeMargin >= 8, `回折路线距卡片右框仅 ${routeMargin}px`);
  const mappedBoxRight = Math.max(...boxesOf(preview.layout).map((b) => preview.dx + preview.scale * (b.x + b.w)));
  assert.ok(mappedRouteRight > mappedBoxRight, "路线确实曾折到盒子外");
  const mappedTop = Math.min(...boxesOf(preview.layout).map((b) => preview.dy + preview.scale * b.y));
  assert.ok(mappedTop - (card.y + 40) >= 12, `顶部内部节点距顶栏横线仅 ${mappedTop - (card.y + 40)}px`);
  assertNoOverlap(result, 1);
  assert.deepEqual(result.edges, original.edges);
  assert.equal(JSON.stringify(result).includes("circular"), false);
});

// --------------------------- positions / scope ---------------------------

function nestedBlockDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "mid", { dtype: "float32" });
  addModule(doc, ["block"], "first", "relu", ["x"], ["mid"]);
  addSubgraph(doc, ["block"], "nested");
  addModule(doc, ["block", "nested"], "deep", "relu", ["mid"], ["y"]);
  return doc;
}

test("previewLayout applies inner positions, scope shapes and binding hints; negative coords still map", () => {
  const doc = nestedBlockDoc();
  const bindings = [{
    instanceId: "i1", moduleId: "m1", path: ["block"], name: "nested",
    portOrder: [
      { portId: "pin", direction: "input", name: "输入 mid" },
      { portId: "pout", direction: "output", name: "输出 y" },
    ],
    ports: { pin: "mid", pout: "y" },
  }];
  const scopeShapes = {
    "": { x: [2], y: [2] },
    block: { x: [3, 4], y: [5, 6], mid: [7, 8, 9, 10, 11, 12] },
    "block/nested": { mid: [7, 8, 9, 10, 11, 12, 13, 14], y: [5, 6] },
  };
  const positions = new Map([
    [positionKey(["block"], "module", "first"), { x: -240, y: 140 }],
    [positionKey(["block"], "subgraph", "nested"), { x: 400, y: -60 }],
  ]);
  const parentPositions = new Map([
    [positionKey([], "subgraph", "block"), { x: -180, y: 80 }],
  ]);
  const parentBase = layoutScope(doc, [], scopeShapes[""], boundaryHints(bindings, []));
  const original = applyPositions(parentBase, parentPositions, []);
  const originalSnapshot = structuredClone(original);
  const options = {
    doc, path: [], positions, bindings, scopeShapes,
    expanded: new Set([key(["block"])]),
  };
  const result = previewLayout(original, options);
  const card = result.modules.find((module) => module.name === "block");
  const preview = card.preview;
  const innerHints = boundaryHints(bindings, ["block"]);
  const expectedInner = applyPositions(
    layoutScope(doc, ["block"], scopeShapes.block, innerHints),
    positions,
    ["block"],
  );

  assert.deepEqual(original, originalSnapshot, "父层输入布局不得被修改");
  assert.equal(card.x, -180);
  assert.equal(card.y, 80);
  assert.deepEqual(preview.layout, expectedInner);
  assert.equal(preview.layout.modules.find((m) => m.name === "first").x, -240);
  assert.equal(preview.layout.modules.find((m) => m.name === "first").y, 140);
  const nested = preview.layout.modules.find((m) => m.name === "nested");
  assert.equal(nested.x, 400);
  assert.equal(nested.y, -60);
  assert.deepEqual(nested.inputLabels, ["输入 mid"]);
  assert.deepEqual(nested.outputLabels, ["输出 y"]);
  assert.equal(preview.nodes, doc.modules.block.modules);
  assert.deepEqual(preview.path, ["block"]);
  assertPreviewInsideCard(preview, card);
  assert.ok(preview.content.x <= -240 && preview.content.y <= -60);
  const boxes = boxesOf(result);
  assert.ok(result.width >= Math.max(...boxes.map((b) => b.x + b.w)) + 20 - 1e-6);
  assert.ok(result.height >= Math.max(...boxes.map((b) => b.y + b.h)) + 20 - 1e-6);
  assertNoOverlap(result, 1);
});

// ------------------------------ avoidance --------------------------------

function crowdedDoc() {
  const doc = emptyDoc();
  for (const name of ["x", "y", "z", "w", "fout"]) {
    addVariable(doc, [], name, { dtype: "float32" });
  }
  addSubgraph(doc, [], "block");
  addVariable(doc, ["block"], "mid", { dtype: "float32" });
  addModule(doc, ["block"], "first", "relu", ["x"], ["mid"]);
  addModule(doc, ["block"], "second", "relu", ["mid"], ["y"]);
  addModule(doc, [], "after", "relu", ["y"], ["z"]);
  addModule(doc, [], "tail", "relu", ["z"], ["w"]);
  addModule(doc, [], "far", "relu", ["x"], ["fout"]);
  return doc;
}

test("previewLayout moves only nearby boxes deterministically and keeps far nodes fixed", () => {
  const doc = crowdedDoc();
  const farPlace = new Map([[positionKey([], "module", "far"), { x: 5000, y: 3000 }]]);
  const original = applyPositions(layoutScope(doc, []), farPlace, []);
  const originalSnapshot = structuredClone(original);
  const options = {
    doc, path: [], positions: farPlace, bindings: [], scopeShapes: {},
    expanded: new Set([key(["block"])]),
  };
  const result = previewLayout(original, options);
  const again = previewLayout(original, options);
  assert.deepEqual(again, result, "避让必须完全确定");
  assert.deepEqual(original, originalSnapshot, "输入布局和其中的坐标不得被修改");

  const card = result.modules.find((module) => module.name === "block");
  const beforeCard = original.modules.find((module) => module.name === "block");
  assert.equal(card.x, beforeCard.x);
  assert.equal(card.y, beforeCard.y);
  assertPreviewInsideCard(card.preview, card);
  assertNoOverlap(result, 16);

  const far = result.modules.find((module) => module.name === "far");
  assert.deepEqual({ x: far.x, y: far.y }, { x: 5000, y: 3000 }, "不相干的远处节点不应移动");
  const moved = result.modules.filter((module) => {
    if (module.name === "block") return false;
    const before = original.modules.find((entry) => entry.name === module.name);
    return module.x !== before.x || module.y !== before.y;
  });
  assert.ok(moved.length > 0, "与展开块重叠的近邻应被局部移开");
  for (const module of moved) {
    const distance = Math.abs(module.x - original.modules.find((m) => m.name === module.name).x)
      + Math.abs(module.y - original.modules.find((m) => m.name === module.name).y);
    assert.ok(distance < card.w + card.h + 500, `${module.name} 被推得过远: ${distance}`);
  }
  assert.deepEqual(result.edges, original.edges);
  const right = Math.max(...boxesOf(result).map((b) => b.x + b.w));
  const bottom = Math.max(...boxesOf(result).map((b) => b.y + b.h));
  assert.ok(result.width >= right + 20 - 1e-6);
  assert.ok(result.height >= bottom + 20 - 1e-6);
});

function twoSiblingsDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "z", { dtype: "float32" });
  addSubgraph(doc, [], "a");
  addVariable(doc, ["a"], "am", { dtype: "float32" });
  addModule(doc, ["a"], "a1", "relu", ["x"], ["am"]);
  addModule(doc, ["a"], "a2", "relu", ["am"], ["y"]);
  addSubgraph(doc, [], "b");
  addVariable(doc, ["b"], "bm", { dtype: "float32" });
  addModule(doc, ["b"], "b1", "relu", ["y"], ["bm"]);
  addModule(doc, ["b"], "b2", "relu", ["bm"], ["z"]);
  return doc;
}

test("two expanded siblings never overlap and both keep a consistent mapping", () => {
  const doc = twoSiblingsDoc();
  const original = layoutScope(doc, []);
  const options = {
    doc, path: [], positions: new Map(), bindings: [], scopeShapes: {},
    expanded: new Set([key(["a"]), key(["b"])]),
  };
  const before = structuredClone(original);
  const result = previewLayout(original, options);
  assert.deepEqual(original, before);
  assert.deepEqual(previewLayout(original, options), result);
  assertNoOverlap(result, 16);
  for (const name of ["a", "b"]) {
    const card = result.modules.find((module) => module.name === name);
    assert.ok(card.preview, `${name} missing preview`);
    assert.deepEqual(card.preview.path, [name]);
    assert.strictEqual(card.preview.nodes, doc.modules[name].modules);
    assertPreviewInsideCard(card.preview, card);
  }
  assert.deepEqual(result.edges, original.edges);
  const right = Math.max(...boxesOf(result).map((b) => b.x + b.w));
  const bottom = Math.max(...boxesOf(result).map((b) => b.y + b.h));
  assert.ok(result.width >= right + 20 - 1e-6);
  assert.ok(result.height >= bottom + 20 - 1e-6);
});

// ------------------------- nested / same names ----------------------------

function nestedSameDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addSubgraph(doc, [], "outer");
  addVariable(doc, ["outer"], "mid", { dtype: "float32" });
  addModule(doc, ["outer"], "o1", "relu", ["x"], ["mid"]);
  addModule(doc, ["outer"], "o2", "relu", ["mid"], ["y"]);
  addSubgraph(doc, ["outer"], "same");
  addModule(doc, ["outer", "same"], "deep", "relu", ["mid"], ["y"]);
  addSubgraph(doc, [], "other");
  addSubgraph(doc, ["other"], "same");
  return doc;
}

test("nested and same-named scopes keep distinct keys, mappings and recursive collapse", () => {
  const doc = nestedSameDoc();
  const original = layoutScope(doc, []);
  const all = new Set([
    key(["outer"]), key(["outer", "same"]), key(["other"]), key(["other", "same"]),
  ]);
  const options = { doc, path: [], positions: new Map(), bindings: [], scopeShapes: {}, expanded: all };
  const result = previewLayout(original, options);
  assert.notStrictEqual(result, original);
  assertNoOverlap(result, 12);

  const outer = result.modules.find((module) => module.name === "outer");
  const other = result.modules.find((module) => module.name === "other");
  assert.deepEqual(outer.preview.path, ["outer"]);
  assert.deepEqual(other.preview.path, ["other"]);
  assert.strictEqual(outer.preview.nodes, doc.modules.outer.modules);
  assert.strictEqual(other.preview.nodes, doc.modules.other.modules);
  assertPreviewInsideCard(outer.preview, outer);
  assertPreviewInsideCard(other.preview, other);

  const outerSame = outer.preview.layout.modules.find((module) => module.name === "same");
  const otherSame = other.preview.layout.modules.find((module) => module.name === "same");
  assert.ok(outerSame.preview && otherSame.preview);
  assert.deepEqual(outerSame.preview.path, ["outer", "same"]);
  assert.deepEqual(otherSame.preview.path, ["other", "same"]);
  assert.notStrictEqual(outerSame.preview, otherSame.preview);
  assert.strictEqual(outerSame.preview.nodes, doc.modules.outer.modules.same.modules);
  assert.strictEqual(otherSame.preview.nodes, doc.modules.other.modules.same.modules);
  assertPreviewInsideCard(outerSame.preview, outerSame);
  assert.equal(outerSame.preview.scale, 1);
  assert.ok(outerSame.preview.layout.modules.some((module) => module.name === "deep"));
  assert.deepEqual(otherSame.preview.layout.modules, []);
  assert.equal(JSON.stringify(result).includes("circular"), false);

  // 子路径键单独存在时，父层未展开则完全无变化。
  const childOnly = new Set([key(["outer", "same"])]);
  assert.strictEqual(previewLayout(original, { ...options, expanded: childOnly }), original);

  // 输出仍可在顶层看到同名的不同预览。
  const parsed = JSON.parse(JSON.stringify(result));
  const leftSame = parsed.modules.find((m) => m.name === "outer").preview.layout.modules
    .find((m) => m.name === "same");
  const rightSame = parsed.modules.find((m) => m.name === "other").preview.layout.modules
    .find((m) => m.name === "same");
  assert.deepEqual(leftSame.preview.path, ["outer", "same"]);
  assert.deepEqual(rightSame.preview.path, ["other", "same"]);

  // 收起 outer 子树后，只保留 other 一侧。
  const closed = setPreviewExpanded(all, doc, ["outer"], "close");
  const afterClose = previewLayout(original, { ...options, expanded: closed });
  const outerClosed = afterClose.modules.find((module) => module.name === "outer");
  const otherOpen = afterClose.modules.find((module) => module.name === "other");
  assert.equal(outerClosed.preview, undefined);
  assert.ok(otherOpen.preview);
  assert.ok(otherOpen.preview.layout.modules.find((m) => m.name === "same").preview);
});

// ------------------------------ empty content -----------------------------

test("an empty subgraph still produces a readable finite card and no cycles", () => {
  const doc = emptyDoc();
  addSubgraph(doc, [], "empty");
  const original = layoutScope(doc, []);
  const result = previewLayout(original, {
    doc, path: [], positions: new Map(), bindings: [], scopeShapes: {},
    expanded: new Set([key(["empty"])]),
  });
  const card = result.modules.find((module) => module.name === "empty");
  const preview = card.preview;
  assert.deepEqual(preview.layout.modules, []);
  assert.deepEqual(preview.layout.variables, []);
  assert.deepEqual(preview.layout.edges, []);
  assert.deepEqual(preview.nodes, doc.modules.empty.modules);
  assert.deepEqual(preview.path, ["empty"]);
  assert.equal(preview.scale, 1);
  assert.ok(Number.isFinite(preview.dx) && Number.isFinite(preview.dy));
  assert.deepEqual(preview.content, { x: 0, y: 0, w: 0, h: 0 });
  assert.ok(card.w >= 224 && card.h >= 96);
  assert.equal(card.x, original.modules[0].x);
  assert.equal(card.y, original.modules[0].y);
  assert.ok(result.width >= card.x + card.w + 20 - 1e-6);
  assert.ok(result.height >= card.y + card.h + 20 - 1e-6);
  assert.equal(JSON.stringify(result).includes("circular"), false);
  assert.ok(JSON.stringify(result).length > 0);
});
