/**
 * Pure page-only viewport math for the canvas: zoom, pan, world/local
 * mapping and fitting. Contains no DOM access and never mutates its inputs;
 * the rendered SVG and scroll container are owned by app.mjs.
 */

export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 3;
export const ZOOM_STEP = 1.25;

function finite(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function clampNumber(value, low, high, fallback) {
  return Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback;
}

export function clampZoom(value) {
  return clampNumber(value, ZOOM_MIN, ZOOM_MAX, 1);
}

export function initialView() {
  return { zoom: 1, panX: 0, panY: 0 };
}

export function resetView() {
  return initialView();
}

export function zoomPercent(view) {
  return Math.round(clampZoom(view && view.zoom) * 100) + "%";
}

function normalView(view) {
  const source = view && typeof view === "object" ? view : {};
  return {
    zoom: clampZoom(source.zoom),
    panX: finite(source.panX, 0),
    panY: finite(source.panY, 0),
  };
}

function normalFrame(frame) {
  const source = frame && typeof frame === "object" ? frame : {};
  return {
    x: finite(source.x, 0),
    y: finite(source.y, 0),
    w: Math.max(0, finite(source.w, 0)),
    h: Math.max(0, finite(source.h, 0)),
  };
}

function normalViewport(viewport) {
  const source = viewport && typeof viewport === "object" ? viewport : {};
  return {
    width: Math.max(0, finite(source.width, 0)),
    height: Math.max(0, finite(source.height, 0)),
  };
}

/** SVG viewBox window in world units, always covering viewport / zoom. */
export function viewBoxFor(frame, view, viewport) {
  const f = normalFrame(frame);
  const v = normalView(view);
  const vp = normalViewport(viewport);
  const w = Math.max(f.w, vp.width / v.zoom);
  const h = Math.max(f.h, vp.height / v.zoom);
  return {
    x: f.x + (f.w - w) * 0.5 + v.panX,
    y: f.y + (f.h - h) * 0.5 + v.panY,
    w,
    h,
  };
}

/** CSS size of the SVG element: never smaller than the visible viewport. */
export function viewSize(frame, view, viewport) {
  const v = normalView(view);
  const box = viewBoxFor(frame, v, viewport);
  return { width: box.w * v.zoom, height: box.h * v.zoom };
}

/** World point -> local CSS pixel offset inside the SVG content box. */
export function worldToLocal(view, frame, viewport, world) {
  const v = normalView(view);
  const box = viewBoxFor(frame, v, viewport);
  const point = world && typeof world === "object" ? world : {};
  return {
    x: (finite(point.x, 0) - box.x) * v.zoom,
    y: (finite(point.y, 0) - box.y) * v.zoom,
  };
}

/** Local CSS pixel offset inside the SVG content box -> world point. */
export function localToWorld(view, frame, viewport, local) {
  const v = normalView(view);
  const box = viewBoxFor(frame, v, viewport);
  const point = local && typeof local === "object" ? local : {};
  return {
    x: box.x + finite(point.x, 0) / v.zoom,
    y: box.y + finite(point.y, 0) / v.zoom,
  };
}

export function panBy(view, dx, dy) {
  const v = normalView(view);
  return {
    zoom: v.zoom,
    panX: v.panX - finite(dx, 0) / v.zoom,
    panY: v.panY - finite(dy, 0) / v.zoom,
  };
}

/** Zoom about a world anchor, keeping it at the same local pixel offset. */
export function zoomAt(view, factor, anchorWorld, frame, viewport) {
  const v = normalView(view);
  const nextZoom = clampZoom(v.zoom * (Number.isFinite(factor) && factor > 0 ? factor : 1));
  if (nextZoom === v.zoom) {
    return { zoom: v.zoom, panX: v.panX, panY: v.panY };
  }
  const anchor = anchorWorld && typeof anchorWorld === "object" ? anchorWorld : {};
  const before = worldToLocal(v, frame, viewport, anchor);
  const f = normalFrame(frame);
  const vp = normalViewport(viewport);
  const w = Math.max(f.w, vp.width / nextZoom);
  const h = Math.max(f.h, vp.height / nextZoom);
  const baseX = f.x + (f.w - w) * 0.5;
  const baseY = f.y + (f.h - h) * 0.5;
  return {
    zoom: nextZoom,
    panX: finite(anchor.x, 0) - before.x / nextZoom - baseX,
    panY: finite(anchor.y, 0) - before.y / nextZoom - baseY,
  };
}

export function fitView(contentBox, frame, viewport, padding = 24, maxZoom = 1) {
  const box = contentBox && typeof contentBox === "object"
    && Number.isFinite(contentBox.left) && Number.isFinite(contentBox.top)
    && Number.isFinite(contentBox.right) && Number.isFinite(contentBox.bottom)
    ? contentBox
    : null;
  if (box === null) {
    return initialView();
  }
  const f = normalFrame(frame);
  const vp = normalViewport(viewport);
  const pad = Number.isFinite(padding) ? Math.max(0, padding) : 24;
  const cap = clampNumber(Math.min(1, maxZoom), ZOOM_MIN, 1, 1);
  const cw = Math.max(0, box.right - box.left);
  const ch = Math.max(0, box.bottom - box.top);
  const availW = Math.max(1, vp.width - pad * 2);
  const availH = Math.max(1, vp.height - pad * 2);
  let zoom = cap;
  if (cw > 0) {
    zoom = Math.min(zoom, availW / cw);
  }
  if (ch > 0) {
    zoom = Math.min(zoom, availH / ch);
  }
  zoom = clampZoom(zoom);
  const cx = (box.left + box.right) * 0.5;
  const cy = (box.top + box.bottom) * 0.5;
  const w = Math.max(f.w, vp.width / zoom);
  const h = Math.max(f.h, vp.height / zoom);
  const baseX = f.x + (f.w - w) * 0.5;
  const baseY = f.y + (f.h - h) * 0.5;
  return {
    zoom,
    panX: cx - vp.width / (2 * zoom) - baseX,
    panY: cy - vp.height / (2 * zoom) - baseY,
  };
}
