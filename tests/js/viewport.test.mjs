import test from "node:test";
import assert from "node:assert/strict";
import {
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STEP,
  clampZoom,
  fitView,
  initialView,
  localToWorld,
  panBy,
  resetView,
  viewBoxFor,
  viewSize,
  worldToLocal,
  zoomAt,
  zoomPercent,
} from "../../src/vari_ai/app/static/viewport.mjs";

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

const FRAME = frozen({ x: 20, y: 30, w: 1000, h: 1000 });
const VIEWPORT = frozen({ width: 800, height: 600 });

function near(actual, expected, epsilon = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= epsilon, actual + " != " + expected);
}

test("test_zoom_clamps_to_25_300_and_keeps_pointer_anchor", () => {
  const view = frozen({ zoom: 1, panX: 0, panY: 0 });
  const anchor = frozen({ x: 470, y: 310 });
  const before = worldToLocal(view, FRAME, VIEWPORT, anchor);
  const zoomedIn = zoomAt(view, 10, anchor, FRAME, VIEWPORT);
  assert.equal(zoomedIn.zoom, ZOOM_MAX);
  assert.equal(zoomedIn.zoom, 3);
  const localIn = worldToLocal(zoomedIn, FRAME, VIEWPORT, anchor);
  near(localIn.x, before.x, 1e-6);
  near(localIn.y, before.y, 1e-6);
  assert.notEqual(zoomedIn, view, "zoomAt returns a new view object");
  const zoomedOut = zoomAt(view, 0.01, anchor, FRAME, VIEWPORT);
  assert.equal(zoomedOut.zoom, ZOOM_MIN);
  assert.equal(zoomedOut.zoom, 0.25);
  const localOut = worldToLocal(zoomedOut, FRAME, VIEWPORT, anchor);
  near(localOut.x, before.x, 1e-6);
  near(localOut.y, before.y, 1e-6);
  assert.deepEqual(view, { zoom: 1, panX: 0, panY: 0 });
  assert.deepEqual(anchor, { x: 470, y: 310 });
});

test("test_pan_moves_by_client_pixels_scaled_by_zoom", () => {
  const view = frozen({ zoom: 2, panX: 0, panY: 0 });
  const world = frozen({ x: 400, y: 300 });
  const before = worldToLocal(view, FRAME, VIEWPORT, world);
  const moved = panBy(view, 30, -20);
  assert.equal(moved.panX, -15);
  assert.equal(moved.panY, 10);
  const after = worldToLocal(moved, FRAME, VIEWPORT, world);
  near(after.x - before.x, 30, 1e-9);
  near(after.y - before.y, -20, 1e-9);
  assert.notEqual(moved, view);
  assert.deepEqual(view, { zoom: 2, panX: 0, panY: 0 });
});

test("test_view_size_and_viewbox_cover_viewport_at_low_zoom", () => {
  const low = frozen({ zoom: 0.5, panX: 0, panY: 0 });
  const lowBox = viewBoxFor(FRAME, low, VIEWPORT);
  assert.ok(lowBox.w * 0.5 >= VIEWPORT.width - 1e-9);
  assert.ok(lowBox.h * 0.5 >= VIEWPORT.height - 1e-9);
  near(lowBox.w, 1600);
  near(lowBox.h, 1200);
  near(lowBox.x + lowBox.w * 0.5, FRAME.x + FRAME.w * 0.5);
  near(lowBox.y + lowBox.h * 0.5, FRAME.y + FRAME.h * 0.5);
  const lowSize = viewSize(FRAME, low, VIEWPORT);
  near(lowSize.width, 800);
  near(lowSize.height, 600);
  assert.ok(lowSize.width >= VIEWPORT.width - 1e-9);
  assert.ok(lowSize.height >= VIEWPORT.height - 1e-9);
  assert.deepEqual(FRAME, { x: 20, y: 30, w: 1000, h: 1000 });
  const high = frozen({ zoom: 2, panX: 30, panY: -18 });
  const highView = viewBoxFor(FRAME, high, VIEWPORT);
  assert.deepEqual(highView, { x: FRAME.x + 30, y: FRAME.y - 18, w: FRAME.w, h: FRAME.h });
  const highSize = viewSize(FRAME, high, VIEWPORT);
  near(highSize.width, 2000);
  near(highSize.height, 2000);
  for (const view of [low, high, { zoom: 0.75, panX: 120, panY: -40 }, { zoom: 1, panX: 0, panY: 0 }]) {
    const world = frozen({ x: -123.5, y: 456.25 });
    const round = localToWorld(view, FRAME, VIEWPORT, worldToLocal(view, FRAME, VIEWPORT, world));
    near(round.x, world.x, 1e-6);
    near(round.y, world.y, 1e-6);
    const size = viewSize(FRAME, view, VIEWPORT);
    assert.ok(size.width >= VIEWPORT.width - 1e-9);
    assert.ok(size.height >= VIEWPORT.height - 1e-9);
  }
});

test("test_fit_centers_content_within_padding_and_caps_at_100_percent", () => {
  const small = frozen({ left: 480, top: 280, right: 520, bottom: 320 });
  const fittedSmall = fitView(small, FRAME, VIEWPORT, 24, 1);
  assert.equal(fittedSmall.zoom, 1);
  const smallCentre = worldToLocal(fittedSmall, FRAME, VIEWPORT, { x: 500, y: 300 });
  near(smallCentre.x, 400, 1e-6);
  near(smallCentre.y, 300, 1e-6);
  const huge = frozen({ left: 0, top: 0, right: 5000, bottom: 5000 });
  const fittedHuge = fitView(huge, FRAME, VIEWPORT, 24, 1);
  assert.equal(fittedHuge.zoom, 0.25);
  const hugeCentre = worldToLocal(fittedHuge, FRAME, VIEWPORT, { x: 2500, y: 2500 });
  near(hugeCentre.x, 400, 1e-6);
  near(hugeCentre.y, 300, 1e-6);
  const medium = frozen({ left: 100, top: 100, right: 800, bottom: 500 });
  const fittedMedium = fitView(medium, FRAME, VIEWPORT, 24, 1);
  assert.equal(fittedMedium.zoom, 1);
  const mediumCentre = worldToLocal(fittedMedium, FRAME, VIEWPORT, { x: 450, y: 300 });
  near(mediumCentre.x, 400, 1e-6);
  near(mediumCentre.y, 300, 1e-6);
  const wide = frozen({ left: 50, top: 50, right: 1550, bottom: 950 });
  const fittedWide = fitView(wide, FRAME, VIEWPORT, 24, 1);
  near(fittedWide.zoom, 752 / 1500);
  const wideCentre = worldToLocal(fittedWide, FRAME, VIEWPORT, { x: 800, y: 500 });
  near(wideCentre.x, 400, 1e-6);
  near(wideCentre.y, 300, 1e-6);
  const leftEdge = worldToLocal(fittedWide, FRAME, VIEWPORT, { x: 50, y: 500 });
  const rightEdge = worldToLocal(fittedWide, FRAME, VIEWPORT, { x: 1550, y: 500 });
  near(leftEdge.x, 24, 1e-6);
  near(rightEdge.x, 776, 1e-6);
  const topEdge = worldToLocal(fittedWide, FRAME, VIEWPORT, { x: 800, y: 50 });
  const bottomEdge = worldToLocal(fittedWide, FRAME, VIEWPORT, { x: 800, y: 950 });
  assert.ok(topEdge.y >= 24 - 1e-6 && bottomEdge.y <= 576 + 1e-6);
  const capped = fitView(small, FRAME, VIEWPORT, 24, 0.8);
  assert.equal(capped.zoom, 0.8);
  assert.deepEqual(initialView(), { zoom: 1, panX: 0, panY: 0 });
  assert.deepEqual(fitView(null, FRAME, VIEWPORT), resetView());
  assert.deepEqual(medium, { left: 100, top: 100, right: 800, bottom: 500 });
});

test("test_initial_reset_percent_and_inputs_are_not_mutated", () => {
  assert.equal(ZOOM_MIN, 0.25);
  assert.equal(ZOOM_MAX, 3);
  assert.equal(ZOOM_STEP, 1.25);
  assert.deepEqual(initialView(), { zoom: 1, panX: 0, panY: 0 });
  assert.deepEqual(resetView(), { zoom: 1, panX: 0, panY: 0 });
  assert.notEqual(initialView(), initialView());
  assert.equal(zoomPercent({ zoom: 1, panX: 0, panY: 0 }), "100%");
  assert.equal(zoomPercent({ zoom: 0.25, panX: 99, panY: -5 }), "25%");
  assert.equal(zoomPercent({ zoom: 3, panX: 0, panY: 0 }), "300%");
  assert.equal(zoomPercent({ zoom: 1.25, panX: 0, panY: 0 }), "125%");
  assert.equal(clampZoom(10), 3);
  assert.equal(clampZoom(0.01), 0.25);
  assert.equal(clampZoom(1.5), 1.5);
  assert.equal(clampZoom(Number.NaN), 1);
  const frame = frozen({ x: 0, y: 0, w: 1000, h: 1000 });
  const viewport = frozen({ width: 800, height: 600 });
  const view = frozen({ zoom: 1.25, panX: 12, panY: -8 });
  const anchor = frozen({ x: 300, y: 200 });
  const content = frozen({ left: 10, top: 20, right: 610, bottom: 420 });
  const snapshots = [frame, viewport, view, anchor, content].map((value) => JSON.stringify(value));
  clampZoom(view.zoom);
  zoomPercent(view);
  worldToLocal(view, frame, viewport, anchor);
  localToWorld(view, frame, viewport, anchor);
  zoomAt(view, 1.25, anchor, frame, viewport);
  panBy(view, 10, -4);
  viewBoxFor(frame, view, viewport);
  viewSize(frame, view, viewport);
  fitView(content, frame, viewport);
  assert.deepEqual([frame, viewport, view, anchor, content].map((value) => JSON.stringify(value)), snapshots);
});
