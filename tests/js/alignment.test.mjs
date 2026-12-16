import test from "node:test";
import assert from "node:assert/strict";
import { positionKey } from "../../src/vari_ai/app/static/positions.mjs";
import {
  SNAP_SCREEN_PX,
  boxOf,
  layoutBoxes,
  computeSnap,
  arrangePositions,
  nudgePositions,
  createAlignment,
} from "../../src/vari_ai/app/static/alignment.mjs";

// --- builders ---------------------------------------------------------------

function item(kind, name, path = []) {
  return { kind, path: [...path], name };
}

function mod(name, x, y, w, h, kind = "module") {
  return { name, kind, x, y, w, h };
}

function chip(name, x, y, w, h) {
  return { name, x, y, w, h };
}

function layout(modules = [], variables = []) {
  return { width: 1200, height: 900, modules, variables };
}

function keyOf(kind, name, path = []) {
  return positionKey(path, kind, name);
}

// --- geometry ---------------------------------------------------------------

test("test_box_of_normalises_anchors_and_rejects_invalid_entries", () => {
  const b = boxOf({ name: "a", kind: "module", x: 10, y: 20, w: 30, h: 40 }, "module");
  assert.ok(b);
  assert.equal(b.left, 10);
  assert.equal(b.top, 20);
  assert.equal(b.right, 40);
  assert.equal(b.bottom, 60);
  assert.equal(b.cx, 25);
  assert.equal(b.cy, 40);
  // Negative coordinates are ordinary finite boxes.
  const neg = boxOf({ name: "n", x: -120, y: -30, w: 50, h: 20 }, "module");
  assert.equal(neg.left, -120);
  assert.equal(neg.right, -70);
  assert.equal(neg.cx, -95);
  // Missing / malformed geometry is invalid rather than throwing.
  assert.equal(boxOf(null), null);
  assert.equal(boxOf(undefined), null);
  assert.equal(boxOf({ x: 1, y: 2, w: 3 }), null); // missing h
  assert.equal(boxOf({ x: "x", y: 2, w: 3, h: 4 }), null);
  assert.equal(boxOf({ x: 1, y: NaN, w: 3, h: 4 }), null);
});

test("test_layout_boxes_keep_stable_module_then_variable_order_and_kinds", () => {
  const L = layout([
    mod("a", 0, 0, 10, 10),
    mod("s", 20, 0, 30, 10, "subgraph"),
    { name: "broken", kind: "module", x: 0, y: 0, w: 10 }, // invalid, skipped
  ], [chip("v", 5, 5, 8, 6)]);
  const boxes = layoutBoxes(L);
  assert.deepEqual(boxes.map((b) => [b.kind, b.name]), [
    ["module", "a"],
    ["subgraph", "s"],
    ["variable", "v"],
  ]);
  assert.equal(boxes[1].right, 50);
  // Null / empty layouts yield no boxes, never a throw.
  assert.deepEqual(layoutBoxes(null), []);
  assert.deepEqual(layoutBoxes({}), []);
});

// --- interactive snapping ----------------------------------------------------

test("test_snap_constant_is_about_five_screen_pixels", () => {
  assert.equal(SNAP_SCREEN_PX, 5);
});

test("test_compute_snap_pulls_nearby_left_edges_and_draws_one_guide", () => {
  // Moving m starts at x=0; static a is at x=200. Equal 100-wide boxes share y.
  const L = layout([mod("m", 0, 100, 100, 40), mod("a", 200, 100, 100, 40)]);
  const items = [item("module", "m")];
  const res = computeSnap({ layout: L, items, dx: 198, dy: 0 });
  assert.equal(res.dx, 200); // pulled the last 2 units to exact alignment
  assert.equal(res.dy, 0);
  assert.equal(res.guides.length, 1);
  const g = res.guides[0];
  assert.equal(g.kind, "align");
  assert.equal(g.axis, "x");
  assert.equal(g.coord, 200);
  assert.ok(g.from < g.to); // spans the two boxes on the perpendicular axis
});

test("test_compute_snap_releases_when_dragged_far_and_skips_resting_axis", () => {
  const L = layout([mod("m", 0, 100, 100, 40), mod("a", 200, 100, 100, 40)]);
  const items = [item("module", "m")];
  // Far beyond the 5-unit threshold: no correction, no guides.
  const far = computeSnap({ layout: L, items, dx: 100, dy: 0 });
  assert.equal(far.dx, 100);
  assert.equal(far.dy, 0);
  assert.deepEqual(far.guides, []);
  // Already exactly aligned at rest (zero delta): no spurious guide.
  const rest = computeSnap({ layout: L, items, dx: 200, dy: 0 });
  assert.equal(rest.dx, 200);
  assert.deepEqual(rest.guides, []);
});

test("test_compute_snap_alt_key_disables_snapping_and_guides", () => {
  const L = layout([mod("m", 0, 100, 100, 40), mod("a", 200, 100, 100, 40)]);
  const items = [item("module", "m")];
  const res = computeSnap({ layout: L, items, dx: 198, dy: 0, altKey: true });
  assert.equal(res.dx, 198); // raw delta untouched
  assert.equal(res.dy, 0);
  assert.deepEqual(res.guides, []);
});

test("test_compute_snap_threshold_scales_with_world_units", () => {
  const L = layout([mod("m", 0, 100, 100, 40), mod("a", 200, 100, 100, 40)]);
  const items = [item("module", "m")];
  // residual is 2 world units. At zoom=2 the 5px threshold is 2.5 world, so it
  // still snaps; a tighter 1-world threshold must release.
  assert.equal(computeSnap({ layout: L, items, dx: 198, threshold: 2.5 }).dx, 200);
  assert.equal(computeSnap({ layout: L, items, dx: 198, threshold: 1 }).dx, 198);
});

test("test_compute_snap_covers_negative_coordinates_and_invalid_items", () => {
  const L = layout([mod("m", -300, 0, 60, 40), mod("a", -120, 0, 60, 40)]);
  // m.left=-300, a.left=-120 -> exact dx = 180. Nearby dx=178 snaps.
  const res = computeSnap({ layout: L, items: [item("module", "m")], dx: 178, dy: 0 });
  assert.equal(res.dx, 180);
  assert.equal(res.guides[0].coord, -120);
  // Unknown / malformed dragged items are ignored, not thrown on.
  const bad = computeSnap({ layout: L, items: [null, { kind: "module" }, item("module", "ghost")], dx: 178 });
  assert.equal(bad.dx, 178);
  assert.deepEqual(bad.guides, []);
});

test("test_compute_snap_multi_drag_moves_group_as_one_and_keeps_relative_layout", () => {
  // Two moving boxes m1,m2 and one static target. Both translate by one dx.
  const L = layout([
    mod("m1", 0, 0, 60, 40),
    mod("m2", 0, 120, 60, 40),
    mod("a", 200, 0, 100, 40),
  ]);
  const items = [item("module", "m1"), item("module", "m2")];
  const res = computeSnap({ layout: L, items, dx: 198, dy: 0 });
  assert.equal(res.dx, 200); // single group delta; relative m1/m2 positions unchanged
  assert.equal(res.dy, 0);
  assert.ok(res.guides.length >= 1);
});

test("test_compute_snap_equal_spacing_between_two_flanking_neighbours", () => {
  // A=[0,80], moving m w60 at x150..210, B=[300,380]. Centered gaps are 80/80
  // at dx=10 (m 160..220). Proposed dx=8 is within threshold of that.
  const L = layout([
    mod("a", 0, 100, 80, 40),
    mod("m", 150, 100, 60, 40),
    mod("b", 300, 100, 80, 40),
  ]);
  const items = [item("module", "m")];
  const near = computeSnap({ layout: L, items, dx: 8, dy: 0 });
  assert.equal(near.dx, 10);
  assert.equal(near.guides.length, 1);
  const g = near.guides[0];
  assert.equal(g.kind, "spacing");
  assert.equal(g.axis, "x");
  assert.equal(g.y, 120); // moving box vertical centre after dy=0
  assert.deepEqual(g.gaps, [[80, 160], [220, 300]]);
  // Far from the centered position: no spacing snap.
  const far = computeSnap({ layout: L, items, dx: 40, dy: 0 });
  assert.equal(far.dx, 40);
  assert.deepEqual(far.guides, []);
});

test("test_perfect_match_blocks_nearby_alternative_target", () => {
  // Two equal-width targets at x=200 and x=203. At dx=200 the moving box is
  // exactly aligned with A; the 3-unit residual to B must not pull it to 203.
  const L = layout([
    mod("m", 0, 100, 100, 40),
    mod("a", 200, 100, 100, 40),
    mod("b", 203, 100, 100, 40),
  ]);
  const items = [item("module", "m")];
  const res = computeSnap({ layout: L, items, dx: 200, dy: 0 });
  assert.equal(res.dx, 200); // stays on the perfect target, not pulled to 203
  assert.equal(res.dy, 0);
  assert.deepEqual(res.guides, []); // perfect lock draws no line and blocks B
});

test("test_spacing_ignores_far_objects_in_another_row", () => {
  // Same row y=100: A=[0,80], m=[150,210], B=[300,380]. C is in a far row
  // y=500 with right edge 120 (closer to m than A right=80); without the
  // same-row gate C would hijack the left neighbour and kill the A-m-B
  // equal-gap snap. C stays far enough in x that it never edge-snaps (~38).
  const L = layout([
    mod("a", 0, 100, 80, 40),
    mod("m", 150, 100, 60, 40),
    mod("b", 300, 100, 80, 40),
    mod("c", 60, 500, 60, 40),
  ]);
  const items = [item("module", "m")];
  const res = computeSnap({ layout: L, items, dx: 8, dy: 0 });
  assert.equal(res.dx, 10); // A-m-B centering still wins; far-row C did not interfere
  const spacing = res.guides.find((g) => g.kind === "spacing");
  assert.ok(spacing, "expected a same-row spacing guide");
  assert.equal(spacing.axis, "x");
  assert.deepEqual(spacing.gaps, [[80, 160], [220, 300]]);
});
test("test_compute_snap_does_not_mutate_frozen_inputs", () => {
  const L = layout([mod("m", 0, 100, 100, 40), mod("a", 200, 100, 100, 40)]);
  const items = [item("module", "m")];
  Object.freeze(L.modules);
  Object.freeze(items);
  const res = computeSnap({ layout: L, items, dx: 198, dy: 0 });
  assert.equal(res.dx, 200);
});

// --- arrange: alignment ------------------------------------------------------

function alignLayout() {
  return layout([
    mod("a", 0, 0, 100, 40),
    mod("b", 150, 50, 80, 30),
    mod("c", 300, 100, 120, 50),
  ]);
}
function alignSelection() {
  return [item("module", "a"), item("module", "b"), item("module", "c")];
}

test("test_arrange_left_aligns_to_selection_bbox_and_preserves_y", () => {
  const positions = new Map();
  const L = alignLayout();
  const next = arrangePositions({ positions, path: [], layout: L, selection: alignSelection(), mode: "left" });
  assert.ok(next instanceof Map);
  assert.equal(next.size, 2); // a already at left=0; b,c move
  assert.deepEqual(next.get(keyOf("module", "b")), { x: 0, y: 50 });
  assert.deepEqual(next.get(keyOf("module", "c")), { x: 0, y: 100 });
  assert.equal(next.has(keyOf("module", "a")), false);
  assert.equal(positions.size, 0); // input map untouched
});

test("test_arrange_right_center_x_and_vertical_modes", () => {
  const L = alignLayout();
  const sel = alignSelection();
  const right = arrangePositions({ positions: new Map(), path: [], layout: L, selection: sel, mode: "right" });
  assert.deepEqual(right.get(keyOf("module", "a")), { x: 320, y: 0 });
  assert.deepEqual(right.get(keyOf("module", "b")), { x: 340, y: 50 });
  assert.equal(right.has(keyOf("module", "c")), false); // c.right=420 is the anchor

  const cx = arrangePositions({ positions: new Map(), path: [], layout: L, selection: sel, mode: "center-x" });
  assert.deepEqual(cx.get(keyOf("module", "a")), { x: 160, y: 0 });
  assert.deepEqual(cx.get(keyOf("module", "b")), { x: 170, y: 50 });
  assert.deepEqual(cx.get(keyOf("module", "c")), { x: 150, y: 100 });

  const top = arrangePositions({ positions: new Map(), path: [], layout: L, selection: sel, mode: "top" });
  assert.deepEqual(top.get(keyOf("module", "b")), { x: 150, y: 0 });
  assert.deepEqual(top.get(keyOf("module", "c")), { x: 300, y: 0 });
  assert.equal(top.has(keyOf("module", "a")), false);

  const bottom = arrangePositions({ positions: new Map(), path: [], layout: L, selection: sel, mode: "bottom" });
  assert.deepEqual(bottom.get(keyOf("module", "a")), { x: 0, y: 110 });
  assert.deepEqual(bottom.get(keyOf("module", "b")), { x: 150, y: 120 });
  assert.equal(bottom.has(keyOf("module", "c")), false);

  const cy = arrangePositions({ positions: new Map(), path: [], layout: L, selection: sel, mode: "center-y" });
  assert.deepEqual(cy.get(keyOf("module", "a")), { x: 0, y: 55 });
  assert.deepEqual(cy.get(keyOf("module", "b")), { x: 150, y: 60 });
  assert.deepEqual(cy.get(keyOf("module", "c")), { x: 300, y: 50 });
});

test("test_arrange_returns_null_when_too_few_or_already_aligned_or_unknown_mode", () => {
  const L = alignLayout();
  assert.equal(arrangePositions({ positions: new Map(), path: [], layout: L, selection: [item("module", "a")], mode: "left" }), null);
  assert.equal(arrangePositions({ positions: new Map(), path: [], layout: L, selection: alignSelection(), mode: "bogus" }), null);
  // Already all at x=0: left align is a no-op.
  const aligned = layout([mod("a", 0, 0, 40, 20), mod("b", 0, 40, 40, 20)]);
  assert.equal(arrangePositions({ positions: new Map(), path: [], layout: aligned, selection: [item("module", "a"), item("module", "b")], mode: "left" }), null);
  // Missing layout / selection never throws.
  assert.equal(arrangePositions({ positions: new Map(), path: [], layout: null, selection: alignSelection(), mode: "left" }), null);
  assert.equal(arrangePositions({ positions: new Map(), path: [], layout: L, selection: null, mode: "left" }), null);
});

test("test_arrange_skips_invalid_items_and_includes_variables_and_subgraphs", () => {
  const L = layout([
    mod("a", 0, 0, 60, 30),
    mod("s", 140, 0, 80, 40, "subgraph"),
  ], [
    chip("v", 260, 0, 50, 20),
  ]);
  // ghost is not in the layout and is skipped; three real items still align.
  const sel = [item("module", "a"), item("subgraph", "s"), item("variable", "v"), item("module", "ghost")];
  const next = arrangePositions({ positions: new Map(), path: [], layout: L, selection: sel, mode: "left" });
  assert.ok(next instanceof Map);
  assert.equal(next.size, 2); // a anchored; s and v move to x=0
  assert.deepEqual(next.get(keyOf("subgraph", "s")), { x: 0, y: 0 });
  assert.deepEqual(next.get(keyOf("variable", "v")), { x: 0, y: 0 });
  // Only one valid item after skipping ghost: below the two-item minimum.
  const onlyGhost = arrangePositions({ positions: new Map(), path: [], layout: L, selection: [item("module", "a"), item("module", "ghost")], mode: "left" });
  assert.equal(onlyGhost, null);
});

test("test_arrange_negative_coordinates_use_selection_bbox", () => {
  const L = layout([mod("a", -200, 0, 60, 30), mod("b", -50, 10, 60, 30)]);
  const next = arrangePositions({ positions: new Map(), path: [], layout: L, selection: [item("module", "a"), item("module", "b")], mode: "left" });
  assert.deepEqual(next.get(keyOf("module", "b")), { x: -200, y: 10 });
  assert.equal(next.has(keyOf("module", "a")), false);
});

test("test_arrange_preserves_existing_position_entries_and_never_mutates_map", () => {
  const positions = new Map([[keyOf("module", "z"), { x: 1, y: 2 }]]);
  const L = alignLayout();
  const next = arrangePositions({ positions, path: [], layout: L, selection: alignSelection(), mode: "left" });
  assert.equal(positions.size, 1);
  assert.deepEqual(positions.get(keyOf("module", "z")), { x: 1, y: 2 });
  assert.equal(next.size, 3); // preserved z + moved b,c
  assert.deepEqual(next.get(keyOf("module", "z")), { x: 1, y: 2 });
});

// --- arrange: distribution ---------------------------------------------------

test("test_distribute_x_equalises_gaps_and_keeps_endpoints", () => {
  // gaps 80 then 40 -> equal 60; B moves 120 -> 100, endpoints fixed.
  const L = layout([
    mod("a", 0, 0, 40, 40),
    mod("b", 120, 0, 40, 40),
    mod("c", 200, 0, 40, 40),
  ]);
  const sel = [item("module", "a"), item("module", "b"), item("module", "c")];
  const next = arrangePositions({ positions: new Map(), path: [], layout: L, selection: sel, mode: "distribute-x" });
  assert.ok(next instanceof Map);
  assert.equal(next.size, 1);
  assert.deepEqual(next.get(keyOf("module", "b")), { x: 100, y: 0 });
});

test("test_distribute_y_equalises_vertical_gaps", () => {
  const L = layout([
    mod("a", 0, 0, 40, 40),
    mod("b", 0, 120, 40, 40),
    mod("c", 0, 200, 40, 40),
  ]);
  const sel = [item("module", "a"), item("module", "b"), item("module", "c")];
  const next = arrangePositions({ positions: new Map(), path: [], layout: L, selection: sel, mode: "distribute-y" });
  assert.equal(next.size, 1);
  assert.deepEqual(next.get(keyOf("module", "b")), { x: 0, y: 100 });
});

test("test_distribute_requires_three_items_and_rejects_negative_gap_overlap", () => {
  const two = layout([mod("a", 0, 0, 40, 40), mod("b", 100, 0, 40, 40)]);
  assert.equal(arrangePositions({ positions: new Map(), path: [], layout: two, selection: [item("module", "a"), item("module", "b")], mode: "distribute-x" }), null);

  // Overlapping boxes whose total widths exceed the span: negative gap -> null,
  // never write negative spacing or blow up the graph.
  const overlap = layout([
    mod("a", 0, 0, 100, 40),
    mod("b", 50, 0, 100, 40),
    mod("c", 120, 0, 100, 40),
  ]);
  const sel = [item("module", "a"), item("module", "b"), item("module", "c")];
  assert.equal(arrangePositions({ positions: new Map(), path: [], layout: overlap, selection: sel, mode: "distribute-x" }), null);

  // Already evenly distributed: no change -> null.
  const even = layout([mod("a", 0, 0, 40, 40), mod("b", 100, 0, 40, 40), mod("c", 200, 0, 40, 40)]);
  const evenSel = [item("module", "a"), item("module", "b"), item("module", "c")];
  assert.equal(arrangePositions({ positions: new Map(), path: [], layout: even, selection: evenSel, mode: "distribute-x" }), null);
});

// --- nudge -------------------------------------------------------------------

test("test_nudge_moves_every_selected_item_by_world_delta_via_positions", () => {
  const L = layout([mod("a", 0, 0, 100, 40), mod("b", 150, 50, 80, 30)]);
  const sel = [item("module", "a"), item("module", "b")];
  const positions = new Map();
  const next = nudgePositions({ positions, path: [], layout: L, selection: sel, dx: 10, dy: 0 });
  assert.ok(next instanceof Map);
  assert.equal(next.size, 2);
  assert.deepEqual(next.get(keyOf("module", "a")), { x: 10, y: 0 });
  assert.deepEqual(next.get(keyOf("module", "b")), { x: 160, y: 50 });
  assert.equal(positions.size, 0); // original map not mutated
});

test("test_nudge_zero_delta_or_no_valid_items_returns_null", () => {
  const L = layout([mod("a", 0, 0, 100, 40)]);
  const sel = [item("module", "a")];
  assert.equal(nudgePositions({ positions: new Map(), path: [], layout: L, selection: sel, dx: 0, dy: 0 }), null);
  assert.equal(nudgePositions({ positions: new Map(), path: [], layout: null, selection: sel, dx: 10, dy: 0 }), null);
  assert.equal(nudgePositions({ positions: new Map(), path: [], layout: L, selection: [item("module", "ghost")], dx: 10, dy: 0 }), null);
  // A valid item alongside an invalid one still nudges the valid item.
  const mixed = nudgePositions({ positions: new Map(), path: [], layout: L, selection: [item("module", "a"), item("module", "ghost")], dx: 5, dy: 0 });
  assert.ok(mixed instanceof Map);
  assert.equal(mixed.size, 1);
  assert.deepEqual(mixed.get(keyOf("module", "a")), { x: 5, y: 0 });
});

// --- factory / DOM wiring ----------------------------------------------------

function fakeSvg() {
  function makeNode(tag) {
    const n = {
      tag, attributes: {}, style: {}, children: [], parentNode: null,
      setAttribute(k, v) { this.attributes[k] = String(v); },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      removeChild(c) {
        const i = this.children.indexOf(c);
        if (i >= 0) { this.children.splice(i, 1); c.parentNode = null; }
        return c;
      },
      contains(c) { return this.children.includes(c); },
    };
    return n;
  }
  const svg = makeNode("svg");
  svg.ownerDocument = { createElementNS: (_ns, tag) => makeNode(tag) };
  return svg;
}

test("test_factory_snap_draws_guides_clear_removes_and_alt_clears", () => {
  const svg = fakeSvg();
  const dragLayout = layout([mod("m", 0, 100, 100, 40), mod("a", 200, 100, 100, 40)]);
  const arrangeL = alignLayout();
  const ctx = {
    view: { zoom: 1 },
    positions: new Map(),
    path: [],
    layout: dragLayout,
    selection: [item("module", "m")],
  };
  const api = {
    svg,
    canvas: {},
    context: () => ctx,
    point: () => ({ x: 0, y: 0 }),
    notify: () => {},
    act: () => {},
  };
  const alignment = createAlignment(api);
  assert.equal(typeof alignment.snap, "function");
  assert.equal(typeof alignment.clear, "function");
  assert.equal(typeof alignment.arrange, "function");
  assert.equal(typeof alignment.nudge, "function");

  const res = alignment.snap({ layout: dragLayout, items: [item("module", "m")], dx: 198, dy: 0 });
  assert.equal(res.dx, 200);
  assert.equal(svg.children.length, 1); // one overlay group
  const g = svg.children[0];
  assert.equal(g.attributes["pointer-events"], "none");
  assert.ok(g.children.length >= 1); // guide lines

  alignment.clear();
  assert.equal(svg.children.length, 0);

  // Re-draw then Alt: snapping disabled and overlay cleared.
  alignment.snap({ layout: dragLayout, items: [item("module", "m")], dx: 198, dy: 0 });
  assert.equal(svg.children.length, 1);
  const alt = alignment.snap({ layout: dragLayout, items: [item("module", "m")], dx: 198, dy: 0, altKey: true });
  assert.equal(alt.dx, 198);
  assert.equal(svg.children.length, 0);

  // arrange/nudge read context and return Maps; switch to a multi selection.
  ctx.layout = arrangeL;
  ctx.selection = alignSelection();
  const arranged = alignment.arrange("left");
  assert.ok(arranged instanceof Map);
  assert.equal(arranged.size, 2);
  const nudged = alignment.nudge(10, 0);
  assert.ok(nudged instanceof Map);
  assert.equal(nudged.size, 3);
});

test("test_factory_without_svg_or_api_is_inert_and_does_not_throw", () => {
  const alignment = createAlignment(undefined);
  assert.doesNotThrow(() => alignment.clear());
  const snap = alignment.snap({ layout: null, items: [], dx: 3, dy: 4 });
  assert.equal(snap.dx, 3);
  assert.equal(snap.dy, 4);
  assert.equal(alignment.arrange("left"), null);
  assert.equal(alignment.nudge(5, 5), null);
});

