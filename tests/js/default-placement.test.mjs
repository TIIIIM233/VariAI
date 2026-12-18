import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_NODE_FOOTPRINT,
  defaultDropFootprint,
  findDefaultDropPoint,
  placementSearchDistance,
} from "../../src/vari_ai/app/static/default-placement.mjs";

const CENTER = Object.freeze({ x: 0, y: 0 });
const TARGET = Object.freeze({ kind: "module", name: "new", w: 160, h: 64 });

function node(name, x, y, w = 160, h = 64, kind = "module") {
  return { kind, name, x, y, w, h };
}

function chip(name, x, y, w = 120, h = 30) {
  return { name, x, y, w, h };
}

function frozen(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && Object.hasOwn(descriptor, "value")) {
        frozen(descriptor.value);
      }
    }
  }
  return value;
}

function layout(modules = [], variables = []) {
  return frozen({ modules, variables });
}

test("an empty canvas (or only the not-yet-positioned target) keeps the screen-centre drop point", () => {
  assert.deepEqual(findDefaultDropPoint({ center: CENTER }), CENTER);
  assert.deepEqual(findDefaultDropPoint({ center: CENTER, layout: layout() }), CENTER);
  const target = node("new", 20, 30);
  assert.deepEqual(
    findDefaultDropPoint({ center: CENTER, layout: layout([target]), target }),
    CENTER,
  );
  assert.deepEqual(
    findDefaultDropPoint({ center: { x: 12.5, y: -8 }, layout: layout([target]), target }),
    { x: 12.5, y: -8 },
  );
});

test("an occupied centre moves to the nearest clear module slot without moving the obstacle", () => {
  const obstacle = node("old", -80, -32);
  const placed = layout([obstacle]);
  const point = findDefaultDropPoint({ center: CENTER, layout: placed, target: TARGET });
  // The target is 160x64: the nearer clear sides are above/below at 100px.
  assert.deepEqual(point, { x: 0, y: 100 });
  // New target box [top=68..132] leaves the old node's bottom edge at 32.
  assert.ok(point.y - TARGET.h / 2 >= obstacle.y + obstacle.h + 22);
  // The module padding already protects side ports and the append '+' hotspot.
  assert.ok(obstacle.y + obstacle.h + 20 < point.y - TARGET.h / 2);
});

test("the nearer side stays clear when another node already sits above the centre", () => {
  const below = node("below", -80, -32);
  const above = node("above", -80, -132);
  const point = findDefaultDropPoint({
    center: CENTER,
    layout: layout([below, above]),
    target: TARGET,
  });
  assert.deepEqual(point, { x: 0, y: 100 });
  // Reject the closer side already blocked by the second obstacle.
  assert.notDeepEqual(point, { x: 0, y: -100 });
});

test("a side slot leaves the full port-hit clearance between two nodes", () => {
  const tall = node("tall", -80, -500, 160, 1000);
  const point = findDefaultDropPoint({
    center: CENTER,
    layout: layout([tall]),
    target: TARGET,
  });
  // Vertical exits are far away on this tall node; the nearest side is 184px right.
  assert.deepEqual(point, { x: 184, y: 0 });
  const targetLeft = point.x - TARGET.w / 2;
  const obstacleRight = tall.x + tall.w;
  assert.equal(targetLeft - obstacleRight, 24);
  // Input/output hit circles are radius 10: their centres stay 24px apart here.
  assert.ok(targetLeft - obstacleRight >= 10 + 10 + 4);
});

test("a variable chip is an obstacle for its full handle-hit and halo extent", () => {
  const variable = chip("x", -60, -15);
  const point = findDefaultDropPoint({
    center: CENTER,
    layout: layout([], [variable]),
    target: TARGET,
  });
  // Variable pads are 6px vertically; the module target pads 14px on top.
  assert.deepEqual(point, { x: 0, y: 67 });
  const targetTop = point.y - TARGET.h / 2;
  assert.equal(targetTop - (variable.y + variable.h), 20);
  // The wire handles have an 11px hit radius: old handle bottom is 11, target top 35.
  assert.ok(targetTop > variable.y + variable.h / 2 + 11);
  // Horizontal exits are farther and would still include the 13px side padding.
  assert.ok(60 + 13 + 12 + TARGET.w / 2 > point.y);
});

test("the current target already added to the document is excluded from the obstacles", () => {
  const old = node("old", -80, -32);
  const target = node("new", 0, 0);
  const withTarget = findDefaultDropPoint({
    center: CENTER,
    layout: layout([old, target]),
    target,
  });
  const withoutTarget = findDefaultDropPoint({
    center: CENTER,
    layout: layout([old]),
    target,
  });
  assert.deepEqual(withTarget, withoutTarget);
  assert.deepEqual(withTarget, { x: 0, y: 100 });
  // The target's automatic slot next to/on the centre is not an obstacle itself.
  assert.deepEqual(
    findDefaultDropPoint({ center: CENTER, layout: layout([target]), target }),
    CENTER,
  );
});

test("nearest search is bounded and falls back to the requested centre", () => {
  const huge = node("huge", -200, -200, 400, 400);
  const free = findDefaultDropPoint({
    center: CENTER,
    layout: layout([huge]),
    target: TARGET,
  });
  assert.deepEqual(free, { x: 0, y: 268 });
  assert.deepEqual(
    findDefaultDropPoint({
      center: CENTER,
      layout: layout([huge]),
      target: TARGET,
      maxDistance: 267,
    }),
    CENTER,
  );
  assert.deepEqual(
    findDefaultDropPoint({
      center: { x: 3, y: 4 },
      layout: layout([huge]),
      target: TARGET,
      maxDistance: 1,
    }),
    { x: 3, y: 4 },
  );
});

test("the fallback footprint covers existing boxes and defaults to a safe module/subgraph size", () => {
  assert.deepEqual(defaultDropFootprint(null), DEFAULT_NODE_FOOTPRINT);
  assert.deepEqual(DEFAULT_NODE_FOOTPRINT, { w: 172, h: 64 });
  assert.deepEqual(
    defaultDropFootprint(layout([node("a", 0, 0, 160, 112), node("s", 0, 0, 172, 68, "subgraph")], [chip("long", 0, 0, 180, 30)])),
    { w: 180, h: 112 },
  );
  // A palette click happens before the new node exists: size stays conservative and
  // the already-laid-out nodes still decide the first free slot.
  const anchors = layout([node("a", -80, -32), node("b", -80, 68)]);
  assert.deepEqual(
    findDefaultDropPoint({ center: CENTER, layout: anchors }),
    { x: 0, y: -100 },
  );
});

test("zoom scales the bounded search distance in world units", () => {
  const zoomOne = placementSearchDistance(4000, 3000, 1);
  const zoomTwo = placementSearchDistance(4000, 3000, 2);
  const zoomHalf = placementSearchDistance(4000, 3000, 0.5);
  assert.ok(Math.abs(zoomOne - 6250) < 1e-9);
  assert.ok(Math.abs(zoomTwo - 3125) < 1e-9);
  assert.ok(Math.abs(zoomHalf - 12500) < 1e-9);
  assert.equal(placementSearchDistance(1000, 800, 8), 640);
  assert.ok(Math.abs(placementSearchDistance(1000, 800, 0) - 1600.7810593582121) < 1e-9);
  assert.ok(Math.abs(placementSearchDistance(1000, 800, NaN) - 1600.7810593582121) < 1e-9);
});

test("inputs are never mutated and sweeps stay deterministic", () => {
  const modules = [node("a", -80, -32), node("b", -80, 68), node("c", 104, -32), node("d", 104, 68)];
  const variables = [chip("x", -60, 180)];
  const frozenLayout = layout(modules, variables);
  const snapshot = JSON.stringify(frozenLayout);
  const first = findDefaultDropPoint({ center: CENTER, layout: frozenLayout, target: TARGET });
  const second = findDefaultDropPoint({ center: CENTER, layout: frozenLayout, target: TARGET });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(frozenLayout), snapshot);
  // The four nodes touch through their padded bounds around the centre; the sweep
  // still finds the free slot just above the local wall.
  assert.deepEqual(first, { x: 0, y: -100 });
});

test("a target slot chosen from an offset centre remains relative to that centre", () => {
  const point = findDefaultDropPoint({
    center: { x: 1000, y: -400 },
    layout: layout([node("a", 920, -432), node("b", 920, -332)]),
    target: TARGET,
  });
  assert.deepEqual(point, { x: 1000, y: -500 });
});

function paddedModuleBox(entry) {
  return {
    left: entry.x - 12,
    right: entry.x + entry.w + 12,
    top: entry.y - 14,
    bottom: entry.y + entry.h + 22,
  };
}

function overlaps(left, right) {
  return left.left < right.right && right.left < left.right
    && left.top < right.bottom && right.top < left.bottom;
}

test("four consecutive default-created instances are all reachable without a tidy-up", () => {
  // Fan1, Fan2, Mirror, SplitBy, created one after another from the same centre.
  // Palette clicks ask before the new node exists; the toolbar dialog asks after.
  for (const withTarget of [false, true]) {
    const modules = [];
    const placed = [];
    const points = [];
    const expected = withTarget
      ? [{ x: 0, y: 0 }, { x: 0, y: 100 }, { x: 0, y: -100 }, { x: 184, y: 0 }]
      : [{ x: 0, y: 0 }, { x: 0, y: 100 }, { x: 0, y: -100 }, { x: 190, y: 0 }];
    for (const name of ["Fan1", "Fan2", "Mirror", "SplitBy"]) {
      const target = { kind: "module", name, w: 160, h: 64 };
      const point = findDefaultDropPoint({
        center: CENTER,
        layout: layout([...modules]),
        ...(withTarget ? { target } : {}),
      });
      assert.deepEqual(point, expected[placed.length], `${withTarget ? "dialog" : "palette"} ${name}`);
      assert.equal(points.filter((other) => other.x === point.x && other.y === point.y).length, 0);
      points.push(point);
      modules.push(node(name, point.x - 80, point.y - 32));
      placed.push(name);
    }
    for (let i = 0; i < modules.length; i += 1) {
      for (let j = i + 1; j < modules.length; j += 1) {
        assert.equal(
          overlaps(paddedModuleBox(modules[i]), paddedModuleBox(modules[j])),
          false,
          `${placed[i]} and ${placed[j]} must keep their port/append zones apart`,
        );
      }
    }
  }
});
