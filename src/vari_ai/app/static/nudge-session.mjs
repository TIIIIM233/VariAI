/**
 * Keyboard nudge preview scheduling (page-only, DOM-free).
 *
 * Holding an arrow key must not rebuild the graph on every repeat. The app
 * updates `state.positions` and the undo entry synchronously, while this
 * scheduler owns only the cheap part: it coalesces preview moves into one
 * animation frame, then waits for a short quiet period after key-up before
 * asking the app for ONE exact repaint. Every timer/frame is cancelled (and
 * its callback ignores a replaced session), so a stale timer can never move a
 * later preview or repaint stale content.
 *
 * The pure anchor helpers cache the first move as a baseline: later repeats
 * only translate those anchors (from the cached starting positions), never
 * recomputing layout or accumulating rounding drift.
 */

/** Quiet period after the last key-up before the exact repaint is scheduled. */
export const NUDGE_SETTLE_MS = 120;

function finitePoint(value) {
  return Boolean(value) && typeof value === "object"
    && Number.isFinite(value.x) && Number.isFinite(value.y);
}

/**
 * Derive fixed anchors from the first `alignment.nudge` result. `first` is
 * the fresh positions Map (selected items already offset by dx/dy); `base` is
 * the cached starting Map. Anchors keep the selected items' pre-move
 * coordinates, so every later repeat can start from `base` and add the
 * cumulative offset. Unchanged entries and malformed points are ignored.
 */
export function nudgeAnchors(base, first, dx, dy) {
  const anchors = [];
  if (!(first instanceof Map)) {
    return anchors;
  }
  const source = base instanceof Map ? base : new Map();
  for (const [key, value] of first) {
    if (typeof key !== "string" || !finitePoint(value)) {
      continue;
    }
    const before = source.get(key);
    if (finitePoint(before) && before.x === value.x && before.y === value.y) {
      continue;
    }
    anchors.push({ key, x: value.x - dx, y: value.y - dy });
  }
  return anchors;
}

/**
 * Build the positions for one cumulative offset from the cached start Map.
 * The start Map and anchors are never mutated; items outside the anchors stay
 * exactly as they were before the preview began.
 */
export function translateNudgePositions(base, anchors, dx, dy) {
  const next = new Map(base instanceof Map ? base : []);
  if (!Array.isArray(anchors)) {
    return next;
  }
  for (const anchor of anchors) {
    if (!anchor || typeof anchor.key !== "string" || !finitePoint(anchor)) {
      continue;
    }
    next.set(anchor.key, { x: anchor.x + dx, y: anchor.y + dy });
  }
  return next;
}

/**
 * Create the preview/settle controller. All timing and DOM are injected:
 * `createPreview(selection)` returns the { move(dx,dy), reset() } preview,
 * `onSettle()` performs the one exact repaint, and frame/timer functions
 * default to the browser globals (or a short timeout fallback).
 */
export function createNudgeScheduler(options = {}) {
  const createPreview = typeof options.createPreview === "function" ? options.createPreview : null;
  const onSettle = typeof options.onSettle === "function" ? options.onSettle : () => {};
  const delayMs = Number.isFinite(options.delayMs) && options.delayMs >= 0
    ? options.delayMs
    : NUDGE_SETTLE_MS;
  const requestFrame = typeof options.requestFrame === "function"
    ? options.requestFrame
    : (callback) => setTimeout(callback, 16);
  const cancelFrame = typeof options.cancelFrame === "function"
    ? options.cancelFrame
    : (id) => clearTimeout(id);
  const setTimer = typeof options.setTimer === "function"
    ? options.setTimer
    : (callback, ms) => setTimeout(callback, ms);
  const clearTimer = typeof options.clearTimer === "function"
    ? options.clearTimer
    : (id) => clearTimeout(id);

  let session = null;

  function isActive() {
    return session !== null;
  }

  /** Cumulative offset submitted to the current preview, or null when idle. */
  function offset() {
    return session ? { dx: session.dx, dy: session.dy } : null;
  }

  function clearPending(current) {
    if (current.frame !== null && current.frame !== undefined) {
      cancelFrame(current.frame);
      current.frame = null;
    }
    if (current.timer !== null && current.timer !== undefined) {
      clearTimer(current.timer);
      current.timer = null;
    }
  }

  function draw() {
    if (!session) {
      return;
    }
    session.frame = null;
    try {
      session.preview.move(session.dx, session.dy);
      session.applied = true;
    } catch {
      // A preview problem must never block key repeat; the exact repaint follows.
    }
  }

  function cancelQuiet() {
    if (session && session.timer !== null && session.timer !== undefined) {
      clearTimer(session.timer);
      session.timer = null;
    }
  }

  /**
   * Start a preview session for `selection`. Returns false when no preview is
   * available so the caller can fall back to its previous exact path.
   */
  function begin(selection) {
    if (session) {
      return true;
    }
    if (!createPreview) {
      return false;
    }
    let preview = null;
    try {
      preview = createPreview(selection);
    } catch {
      preview = null;
    }
    if (!preview || typeof preview.move !== "function" || typeof preview.reset !== "function") {
      return false;
    }
    session = {
      preview,
      dx: 0,
      dy: 0,
      frame: null,
      timer: null,
      applied: false,
    };
    return true;
  }

  /**
   * Submit the absolute cumulative offset (relative to the session start).
   * Coalesces to one preview.move per animation frame and cancels any pending
   * quiet repaint, because the keydown means the burst is still going.
   */
  function move(dx, dy) {
    if (!session || !Number.isFinite(dx) || !Number.isFinite(dy)) {
      return false;
    }
    session.dx = dx;
    session.dy = dy;
    cancelQuiet();
    if (session.frame === null || session.frame === undefined) {
      const mine = session;
      session.frame = requestFrame(() => {
        if (session !== mine) {
          return;
        }
        draw();
      });
    }
    return true;
  }

  /** A pointer gesture temporarily owns the canvas: pause (not cancel) the quiet timer. */
  function hold() {
    if (!session) {
      return false;
    }
    cancelQuiet();
    return true;
  }

  /**
   * Key-up: do NOT repaint now. Start (or restart) the quiet timer; a new
   * keydown (`move`) or pointer gesture (`hold`) cancels it. The callback is
   * bound to this session so a stale timer can never settle a later one.
   */
  function settleSoon() {
    if (!session) {
      return false;
    }
    cancelQuiet();
    const mine = session;
    session.timer = setTimer(() => {
      if (session !== mine) {
        return;
      }
      session.timer = null;
      finish();
    }, delayMs);
    return true;
  }

  /**
   * Converge now: cancel timers, restore the preview to its original DOM, then
   * invoke the one exact repaint. Returns false when nothing was active.
   */
  function finish() {
    if (!session) {
      return false;
    }
    const current = session;
    session = null;
    clearPending(current);
    try {
      current.preview.reset();
    } catch {
      // The exact repaint below rebuilds the DOM anyway.
    }
    onSettle();
    return true;
  }

  /**
   * Drop the preview without repainting (the caller is about to redraw exact
   * graph from state). Pending frame/timer callbacks become inert.
   */
  function abort() {
    if (!session) {
      return false;
    }
    const current = session;
    session = null;
    clearPending(current);
    try {
      current.preview.reset();
    } catch {
      // The caller repaints next; a broken preview must not block that.
    }
    return true;
  }

  return { isActive, offset, begin, move, hold, settleSoon, finish, abort };
}
