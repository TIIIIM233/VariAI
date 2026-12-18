import test from "node:test";
import assert from "node:assert/strict";
import { positionKey } from "../../src/vari_ai/app/static/positions.mjs";
import {
  NUDGE_SETTLE_MS,
  createNudgeScheduler,
  nudgeAnchors,
  translateNudgePositions,
} from "../../src/vari_ai/app/static/nudge-session.mjs";

function harness(options = {}) {
  const frames = new Map();
  const timers = new Map();
  const log = [];
  let nextFrame = 1;
  let nextTimer = 1;
  const preview = {
    moves: [],
    resets: 0,
    move(dx, dy) { this.moves.push([dx, dy]); log.push(`move:${dx},${dy}`); },
    reset() { this.resets += 1; log.push("reset"); },
  };
  let settleCount = 0;
  let created = 0;
  const scheduler = createNudgeScheduler({
    createPreview: () => { created += 1; return preview; },
    onSettle: () => { settleCount += 1; log.push("settle"); },
    delayMs: 120,
    requestFrame: (callback) => { const id = nextFrame++; frames.set(id, callback); return id; },
    cancelFrame: (id) => { frames.delete(id); },
    setTimer: (callback, ms) => { const id = nextTimer++; timers.set(id, { callback, ms }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    ...options,
  });
  return {
    scheduler, preview, frames, timers, log,
    stats: () => ({ created, settleCount }),
    runFrames() { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(); },
    runTimers() { const pending = [...timers.values()]; timers.clear(); for (const entry of pending) entry.callback(); },
    frameCount: () => frames.size,
    timerCount: () => timers.size,
  };
}

// --- pure anchors / cumulative translation -------------------------------

test("test_nudge_anchors_seed_from_first_move_and_translate_without_drift", () => {
  const a = positionKey([], "module", "a");
  const b = positionKey([], "module", "b");
  const c = positionKey([], "module", "c");
  const base = new Map([
    [a, { x: 10, y: 20 }],
    [c, { x: 500, y: 600 }],
  ]);
  // The first alignment.nudge moved a manual item and gave an automatic one a
  // fresh manual position; unrelated c is present but unchanged.
  const first = new Map([
    [a, { x: 11, y: 20 }],
    [b, { x: 105, y: 70 }],
    [c, { x: 500, y: 600 }],
  ]);
  const anchors = nudgeAnchors(base, first, 1, 0);
  assert.deepEqual(anchors, [
    { key: a, x: 10, y: 20 },
    { key: b, x: 104, y: 70 },
  ]);
  const moved = translateNudgePositions(base, anchors, 31, -14);
  assert.deepEqual(moved.get(a), { x: 41, y: 6 });
  assert.deepEqual(moved.get(b), { x: 135, y: 56 });
  assert.deepEqual(moved.get(c), { x: 500, y: 600 }, "unrelated entries stay put");
  // Cached start and anchors remain untouched across cumulative moves.
  assert.deepEqual(base.get(a), { x: 10, y: 20 });
  assert.deepEqual(anchors[0], { key: a, x: 10, y: 20 });
  assert.notEqual(moved, base);
  // Returning to the origin restores the exact starting coordinates: no drift.
  const back = translateNudgePositions(base, anchors, 0, 0);
  assert.deepEqual(back.get(a), { x: 10, y: 20 });
  assert.deepEqual(back.get(b), { x: 104, y: 70 }, "an auto-placed item returns to its layout anchor, not the old map");
});

test("test_nudge_anchors_ignore_unchanged_invalid_and_malformed_entries", () => {
  const base = new Map([["k", { x: 1, y: 2 }]]);
  const first = new Map([
    ["k", { x: 1, y: 2 }],
    ["n", { x: 4, y: 5 }],
    ["bad", { x: NaN, y: 1 }],
    ["weird", null],
  ]);
  assert.deepEqual(nudgeAnchors(base, first, 1, 0), [{ key: "n", x: 3, y: 5 }]);
  assert.deepEqual(nudgeAnchors(null, null, 1, 0), []);
  assert.deepEqual(nudgeAnchors(base, new Map(), 1, 0), []);
  const translated = translateNudgePositions(null, [{ key: "n", x: 3, y: 5 }], 2, 2);
  assert.deepEqual(translated.get("n"), { x: 5, y: 7 });
  assert.deepEqual(translateNudgePositions(base, null, 1, 1), new Map(base));
});

// --- frame coalescing and quiet settle -----------------------------------

test("test_move_coalesces_preview_into_one_frame_and_uses_absolute_offset", () => {
  const h = harness();
  assert.equal(h.scheduler.begin([{ kind: "module", name: "a" }]), true);
  assert.equal(h.scheduler.move(1, 0), true);
  assert.equal(h.scheduler.move(2, 0), true);
  assert.equal(h.scheduler.move(3, 10), true);
  assert.equal(h.frameCount(), 1, "one animation frame is queued for the whole burst");
  assert.equal(h.preview.moves.length, 0, "nothing is drawn synchronously in keydown");
  assert.equal(h.stats().settleCount, 0);
  assert.deepEqual(h.scheduler.offset(), { dx: 3, dy: 10 });
  h.runFrames();
  assert.deepEqual(h.preview.moves, [[3, 10]], "only the last cumulative offset is drawn");
  assert.equal(h.frameCount(), 0);
  h.scheduler.move(4, 10);
  h.runFrames();
  assert.deepEqual(h.preview.moves, [[3, 10], [4, 10]]);
  assert.equal(h.preview.resets, 0);
  assert.equal(h.stats().settleCount, 0, "moving never repaints exactly");
});

test("test_keyup_schedules_quiet_settle_and_does_not_repaint_immediately", () => {
  const h = harness();
  h.scheduler.begin([]);
  h.scheduler.move(5, 0);
  h.runFrames();
  assert.equal(h.scheduler.settleSoon(), true);
  assert.equal(h.stats().settleCount, 0, "keyup must not run the exact path");
  assert.equal(h.preview.resets, 0);
  assert.equal(h.timerCount(), 1);
  assert.equal([...h.timers.values()][0].ms, NUDGE_SETTLE_MS);
  h.runTimers();
  assert.deepEqual(h.log.slice(-2), ["reset", "settle"], "preview is restored before the one exact repaint");
  assert.equal(h.stats().settleCount, 1);
  assert.equal(h.scheduler.isActive(), false);
  // Advancing more time or firing stale callbacks cannot repaint twice.
  h.runTimers();
  assert.equal(h.stats().settleCount, 1);
});

test("test_rapid_independent_taps_cancel_pending_settle_and_share_one_preview", () => {
  const h = harness();
  h.scheduler.begin([]);
  h.scheduler.move(1, 0);
  h.runFrames();
  h.scheduler.settleSoon();
  assert.equal(h.timerCount(), 1);
  // A fresh tap arrives before the quiet delay: keep the same preview, cancel
  // the pending exact repaint, and only settle after the final keyup.
  h.scheduler.move(2, 0);
  assert.equal(h.timerCount(), 0, "new keydown cancels the pending exact repaint");
  h.runFrames();
  h.scheduler.settleSoon();
  h.scheduler.move(3, 0);
  assert.equal(h.timerCount(), 0);
  h.runFrames();
  h.scheduler.settleSoon();
  h.runTimers();
  assert.deepEqual(h.preview.moves, [[1, 0], [2, 0], [3, 0]]);
  assert.equal(h.stats().created, 1, "quick independent taps share one preview index");
  assert.equal(h.stats().settleCount, 1, "the burst ends with exactly one exact repaint");
  assert.equal(h.preview.resets, 1);
});

test("test_hold_blocks_quiet_repaint_until_the_matching_keyup", () => {
  const h = harness();
  h.scheduler.begin([]);
  h.scheduler.move(1, 0);
  h.runFrames();
  h.scheduler.settleSoon(); // e.g. keyup from an earlier tap
  assert.equal(h.scheduler.hold(), true); // first keydown of the next hold
  assert.equal(h.timerCount(), 0, "a keydown pause must not exact-repaint mid-hold");
  // A long initial delay before OS key repeat produces no timer at all.
  for (let i = 0; i < 4; i += 1) h.scheduler.move(2 + i, 0);
  assert.equal(h.timerCount(), 0);
  h.runFrames();
  assert.equal(h.stats().settleCount, 0);
  h.scheduler.settleSoon();
  h.runTimers();
  assert.deepEqual(h.preview.moves.at(-1), [5, 0]);
  assert.equal(h.stats().settleCount, 1);
});

test("test_pointer_hold_pauses_quiet_timer_and_release_reschedules_it", () => {
  const h = harness();
  h.scheduler.begin([]);
  h.scheduler.move(7, 0);
  h.runFrames();
  h.scheduler.settleSoon();
  h.scheduler.hold();
  assert.equal(h.timerCount(), 0, "no exact repaint while a pointer gesture owns the canvas");
  h.runTimers();
  assert.equal(h.stats().settleCount, 0);
  assert.equal(h.scheduler.isActive(), true, "the preview stays live for hit-testing");
  h.scheduler.settleSoon();
  h.runTimers();
  assert.equal(h.stats().settleCount, 1);
});

// --- stale timers / aborts / exact finish --------------------------------

test("test_stale_settle_timer_cannot_finish_a_new_session", () => {
  const h = harness();
  h.scheduler.begin([{ name: "old" }]);
  h.scheduler.move(1, 0);
  h.scheduler.settleSoon();
  const staleTimer = [...h.timers.values()][0].callback;
  h.scheduler.abort(); // e.g. an interruption reset the preview
  assert.equal(h.preview.resets, 1);
  h.scheduler.begin([{ name: "new" }]);
  h.scheduler.move(9, 0);
  h.runFrames();
  assert.equal(h.stats().settleCount, 0);
  staleTimer(); // the old closure still runs, but must not touch the new session
  assert.equal(h.stats().settleCount, 0, "stale timer is inert");
  assert.equal(h.scheduler.isActive(), true, "new session survives the stale timer");
  assert.equal(h.preview.resets, 1);
  h.scheduler.settleSoon();
  h.runTimers();
  assert.equal(h.stats().settleCount, 1);
  assert.equal(h.preview.resets, 2);
});

test("test_abort_resets_preview_without_settle_and_inert_frame", () => {
  const h = harness();
  h.scheduler.begin([]);
  h.scheduler.move(4, 0);
  const staleFrame = [...h.frames.values()][0];
  h.scheduler.settleSoon();
  assert.equal(h.scheduler.abort(), true);
  assert.equal(h.preview.resets, 1);
  assert.equal(h.stats().settleCount, 0);
  assert.equal(h.scheduler.isActive(), false);
  staleFrame(); // late rAF callback after abort/repaint must not move old DOM
  assert.deepEqual(h.preview.moves, []);
  assert.equal(h.scheduler.move(9, 9), false);
  assert.equal(h.scheduler.finish(), false);
  assert.equal(h.stats().settleCount, 0);
});

test("test_finish_runs_exact_path_now_and_cancels_pending_frame_and_timer", () => {
  const h = harness();
  h.scheduler.begin([]);
  h.scheduler.move(6, 0);
  h.scheduler.settleSoon();
  const staleFrame = [...h.frames.values()][0];
  assert.equal(h.scheduler.finish(), true);
  assert.deepEqual(h.log, ["reset", "settle"]);
  assert.equal(h.stats().settleCount, 1);
  assert.equal(h.scheduler.isActive(), false);
  staleFrame();
  assert.deepEqual(h.preview.moves, [], "cancelled frame does not run after finish");
  assert.equal(h.stats().settleCount, 1);
});

test("test_finish_clears_session_even_if_on_settle_render_throws", () => {
  let calls = 0;
  const h = harness({ onSettle: () => { calls += 1; throw new Error("render failed"); } });
  h.scheduler.begin([]);
  h.scheduler.move(1, 0);
  assert.throws(() => h.scheduler.finish(), /render failed/);
  assert.equal(calls, 1);
  assert.equal(h.scheduler.isActive(), false);
  assert.equal(h.preview.resets, 1);
});

test("test_missing_or_broken_preview_degrades_to_false_without_throwing", () => {
  const none = harness({ createPreview: () => null });
  assert.equal(none.scheduler.begin([]), false);
  assert.equal(none.scheduler.isActive(), false);
  assert.equal(none.scheduler.move(1, 0), false);
  assert.equal(none.scheduler.settleSoon(), false);
  const broken = harness({ createPreview: () => { throw new Error("boom"); } });
  assert.equal(broken.scheduler.begin([]), false);
  const invalid = harness({ createPreview: () => ({ move() {} }) });
  assert.equal(invalid.scheduler.begin([]), false, "a preview without reset is unusable");
});

test("test_preview_errors_never_block_repeat_or_reset", async () => {
  const moves = [];
  let resets = 0;
  let settleCount = 0;
  const scheduler = createNudgeScheduler({
    createPreview: () => ({
      move(dx, dy) { moves.push([dx, dy]); throw new Error("move failed"); },
      reset() { resets += 1; throw new Error("reset failed"); },
    }),
    onSettle: () => { settleCount += 1; },
    requestFrame: (callback) => { queueMicrotask(callback); return 1; },
    cancelFrame: () => {},
    setTimer: (callback) => { queueMicrotask(callback); return 7; },
    clearTimer: () => {},
  });
  assert.equal(scheduler.begin([]), true);
  assert.equal(scheduler.move(2, 0), true);
  await Promise.resolve();
  assert.deepEqual(moves, [[2, 0]], "a throwing preview.move does not break the frame");
  assert.equal(scheduler.settleSoon(), true);
  assert.equal(scheduler.finish(), true);
  await Promise.resolve();
  assert.equal(settleCount, 1, "the cancelled microtask timer is inert");
  assert.equal(resets, 1, "a throwing preview.reset still allows the exact repaint");
  assert.equal(moves.length, 1);
});
