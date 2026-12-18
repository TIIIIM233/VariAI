"""Static contract for bounded redo and independent layout persistence.

Task-170. Complements test_app_static.UndoHistoryContractTests: the undo contract
there is fixed and must stay green; this file pins the redo stack, keyboard and
button wiring, symmetric validation, and the frozen layout-store entry points.
The layout storage module itself (./layout-store.mjs) is owned by another group;
the app consumes its frozen async interface and must degrade on old servers.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent / "src" / "vari_ai" / "app" / "static"


def function_body(source: str, name: str) -> str:
    """Return the block body of a top-level (possibly async) function."""
    match = re.search(
        r"function " + re.escape(name) + r"\([^)]*\) \{(.*?)\n\}",
        source,
        re.S,
    )
    if match is None:
        raise AssertionError(f"function {name} not found")
    return match.group(1)


def function_source(source: str, name: str) -> str:
    """Return a full top-level function block (signature plus body)."""
    match = re.search(
        r"function " + re.escape(name) + r"\([^)]*\) \{.*?\n\}",
        source,
        re.S,
    )
    if match is None:
        raise AssertionError(f"function {name} not found")
    return match.group(0)


class RedoHistoryModuleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.hist = (ROOT / "history.mjs").read_text(encoding="utf-8")

    def test_redo_exports_and_stack_field(self):
        for symbol in ("validateRedo", "pushRedo", "moveRedoToUndo", "topRedo"):
            self.assertIn("export function " + symbol, self.hist, symbol)
        # Both a fresh history and a hard reset carry an empty redo stack.
        self.assertIn("redo: []", self.hist)
        reset_body = function_body(self.hist, "resetHistory")
        self.assertIn("entries: []", reset_body)
        self.assertIn("redo: []", reset_body)

    def test_validate_redo_is_symmetric(self):
        body = function_body(self.hist, "validateRedo")
        self.assertIn("h.redo.length === 0", body)
        # After the matching undo the live state is entry.before; redo applies after.
        self.assertIn("sameSnapshot(current, entry.before)", body)
        self.assertIn("const target = entry.after", body)
        self.assertIn("undoNeedsPut(target, current)", body)
        for code in ('"empty"', '"invalid"', '"epoch"', '"blocked"', '"stale"', '"missing"'):
            self.assertIn(code, body, code)


class RedoWiringContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")

    def test_history_imports_redo_symbols(self):
        for symbol in ("validateRedo", "pushRedo", "moveRedoToUndo", "topRedo"):
            self.assertIn(symbol, self.app, symbol)
        self.assertIn('from "./history.mjs"', self.app)

    def test_redo_history_function_mirrors_undo_success_tail(self):
        redo = function_body(self.app, "redoHistory")
        for fragment in (
            "validateRedo(state.history, current",
            "restoreSnapshot(target)",
            "serverDocOf(target)",
            'putModel(() => serverDocOf(target), "redo")',
            "adoptShapes(payload)",
            "withModules(payload.doc, target.doc, draftRefsFrom(target.drafts))",
            "moveRedoToUndo(state.history",
            'applySelectionState([], "redo")',
        ):
            self.assertIn(fragment, redo, fragment)
        # A rejected PUT returns before moving the redo entry back.
        self.assertIn("if (!accepted(payload))", redo)
        self.assertIn("重做失败", redo)

    def test_undo_still_moves_to_redo_and_keeps_contract(self):
        undo = function_body(self.app, "undoHistory")
        self.assertIn("popUndo(state.history)", undo)
        self.assertIn("pushRedo(", undo)
        self.assertIn('putModel(() => serverDocOf(target), "undo")', undo)
        self.assertIn('applySelectionState([], "undo")', undo)

    def test_keyboard_chords_and_guards(self):
        key = function_body(self.app, "onGlobalKeydown")
        self.assertIn("redoHistory()", key)
        self.assertIn("redoShiftZ", key)
        self.assertIn("redoY", key)
        self.assertIn('keyName === "y"', key)
        # The mid-gesture undo chord stays plain Ctrl/Cmd+Z; Shift+Z is redo.
        chord = key[key.index("const undoChord"):key.index("const gestureActive")]
        self.assertIn("!event.shiftKey", chord)
        # Redo shares the input/IME/repeat/gesture guards.
        redo_branch = key[key.index("const redoShiftZ"):]
        self.assertIn("isFormControl(event.target)", redo_branch)
        self.assertIn("event.isComposing", redo_branch)
        self.assertIn("event.repeat", redo_branch)

    def test_redo_button_is_guarded_and_rendered(self):
        self.assertIn('redo: document.getElementById("redo")', self.app)
        self.assertIn('els.redo.addEventListener("click", redoHistory)', self.app)
        render_undo = function_body(self.app, "renderUndo")
        self.assertIn("topRedo(state.history)", render_undo)
        self.assertIn("els.redo", render_undo)


class HeldArrowNudgeUndoContractTests(unittest.TestCase):
    """Held arrow bursts coalesce once; independent taps never merge."""

    @classmethod
    def setUpClass(cls):
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")

    def test_only_same_held_repeat_joins_the_active_step(self):
        arrow = function_body(self.app, "onCanvasArrowKey")
        record = function_body(self.app, "recordUndo")
        hold = function_body(self.app, "clearArrowHold")
        self.assertIn("state.arrowHold = null", hold)
        # A repeat joins only a live hold with the same key and shift/step;
        # every non-repeat keydown picks a fresh token and starts a new step.
        for fragment in (
            "event.repeat === true && Boolean(state.arrowHold)",
            "state.arrowHold.key === event.key",
            "state.arrowHold.shiftKey === (event.shiftKey === true)",
            "const continuingHold = event.repeat === true",
            "token: ++state.arrowHoldSeq",
            "const hold = continuingHold ? state.arrowHold : {",
        ):
            self.assertIn(fragment, arrow, fragment)
        # The identity covers scope path, selected item set, key/step and the
        # per-hold token so other edits can never be mis-merged into the step.
        coalesce = arrow[arrow.index('kind: "arrow-hold"'):arrow.index("event.preventDefault();")]
        for fragment in (
            "hold: hold.token",
            "key: event.key",
            "step",
            "path",
            "selection",
        ):
            self.assertIn(fragment, coalesce, fragment)
        self.assertIn("selectionKey(item)", arrow)
        self.assertIn(".sort()", arrow)
        # Reuse the pure coalescing helper with no time window: two quick taps
        # in the same millisecond still stay two separate steps.
        self.assertIn(
            "function recordUndo(label, before, path, startEpoch, coalesce = null)",
            self.app,
        )
        for fragment in (
            'coalesce && typeof coalesce === "object"',
            "entry.coalesce = coalesce",
            "pushUndoCoalesced(state.history, entry, { windowMs: 0 })",
            "pushUndo(state.history, entry)",
        ):
            self.assertIn(fragment, record, fragment)
        self.assertNotIn("FIELD_DEBOUNCE_MS", record)
        self.assertNotIn("FIELD_DEBOUNCE_MS", arrow)
        self.assertNotIn("Date.now", record)
        self.assertIn('recordUndo("移动", before, path, epoch, {', arrow)

    def test_hold_closes_on_release_blur_undo_and_input_guards(self):
        arrow = function_body(self.app, "onCanvasArrowKey")
        keyup = function_body(self.app, "onCanvasArrowKeyUp")
        for name in ("undoHistory", "redoHistory", "resetUndo"):
            self.assertIn("clearArrowHold();", function_body(self.app, name), name)
        self.assertIn("clearArrowHold();", keyup)
        self.assertIn("event.key !== state.arrowHold.key", keyup)
        self.assertIn('window.addEventListener("keyup", onCanvasArrowKeyUp)', self.app)
        blur_at = self.app.index(
            'window.addEventListener("blur", () => {\n  if (alignment) alignment.clear();'
        )
        self.assertIn("clearArrowHold();", self.app[blur_at:blur_at + 260])
        # Focus, dialog, gesture, busy and read-only early returns all close the
        # hold instead of leaving a stale identity for a later repeat keydown.
        for guard in (
            "if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {",
            "if (event.ctrlKey || event.metaKey || event.altKey) {",
            "if (!delta) {",
            "if (!state.doc || anyDialogOpen()) {",
            "if (isFormControl(event.target)) {",
            "if (event.target instanceof Element",
            "if (state.selection.length === 0 || canvasGestureActive() || paletteBodyPress) {",
            "if (documentBusy()) {",
            "if (isLockedView()) {",
            "if (!alignment) {",
            "if (!(nextPositions instanceof Map)) {",
        ):
            start = arrow.index(guard)
            self.assertIn("clearArrowHold();", arrow[start:start + 260], guard)
        self.assertGreaterEqual(arrow.count("clearArrowHold();"), 10)

    def test_arrow_nudge_keeps_guards_step_and_layout_only_behavior(self):
        arrow = function_body(self.app, "onCanvasArrowKey")
        for fragment in (
            "event.isComposing",
            "event.keyCode === 229",
            "isFormControl(event.target)",
            "anyDialogOpen()",
            "canvasGestureActive()",
            "documentBusy()",
            "isLockedView()",
            "alignment.nudge(",
            "event.shiftKey ? 10 : 1",
            "undoSnapshot()",
            'recordUndo("移动"',
            "state.positions = nextPositions",
            "event.preventDefault()",
            'notify("锁定视图只读，不能移动")',
        ):
            self.assertIn(fragment, arrow, fragment)
        self.assertIn('window.addEventListener("keydown", onCanvasArrowKey)', self.app)
        for forbidden in ("putModel", "fetch(", "saveLayout", "state.doc ="):
            self.assertNotIn(forbidden, arrow, forbidden)

    def test_arrow_preview_scheduling_and_interruption_hooks(self):
        app = self.app
        arrow = function_body(app, "onCanvasArrowKey")
        keyup = function_body(app, "onCanvasArrowKeyUp")
        # Normal keydowns only update state/undo and schedule at most one preview
        # frame; the single synchronous render is the no-preview fallback branch.
        self.assertNotIn("render();", arrow[:arrow.index("if (exactOnly)")])
        self.assertEqual(arrow.count("render();"), 1, "only the fallback may render synchronously")
        for fragment in (
            "nudgeScheduler.begin(state.selection)",
            "nudgeScheduler.move(plan.dx, plan.dy)",
            "nudgeAnchors(state.positions, nextPositions, dx, dy)",
            "translateNudgePositions(plan.base, plan.anchors, plan.dx, plan.dy)",
            "alignment.nudge(dx, dy)",
            "plan.key !== planKey",
            "finishNudgePreview();",
        ):
            self.assertIn(fragment, arrow, fragment)
        # keyup only arms the quiet timer; it must never repaint immediately.
        self.assertIn("nudgeScheduler.settleSoon()", keyup)
        self.assertNotIn("render()", keyup)
        self.assertIn("NUDGE_SETTLE_MS", app)
        self.assertIn("requestAnimationFrame(callback)", app)
        self.assertIn("cancelAnimationFrame(id)", app)
        redraw = function_body(app, "redrawGraph")
        self.assertIn("cancelNudgePreview();", redraw)
        self.assertLess(redraw.index("cancelNudgePreview();"), redraw.index("pruneExpandedSubgraphs()"))
        save = function_body(app, "saveModel")
        self.assertIn("finishNudgePreview();", save)
        pointer_down = function_body(app, "onGlobalPointerDown")
        self.assertIn("nudgeScheduler.hold()", pointer_down)
        pointer_up = function_body(app, "onGlobalPointerUp")
        self.assertIn("nudgeScheduler.settleSoon()", pointer_up)
        self.assertIn('window.addEventListener("pointerup", onGlobalPointerUp, true)', app)
        blur_at = app.index('window.addEventListener("blur", () => {')
        self.assertIn("finishNudgePreview();", app[blur_at:blur_at + 500])
        self.assertIn('document.addEventListener("visibilitychange"', app)
        self.assertIn('document.visibilityState === "hidden"', app)
        self.assertIn('from "./nudge-preview.mjs"', app)
        self.assertIn('from "./nudge-session.mjs"', app)
        self.assertIn("nudgeScheduler = createNudgeScheduler({", app)

    def test_nudge_settle_repaints_graph_without_touching_inspector_forms(self):
        app = self.app
        settle = function_body(app, "settleNudgePreview")
        for fragment in (
            "state.nudge = null",
            "redrawGraph();",
            "renderUndo();",
            "renderArrangeButton();",
            "renderLayoutStatus();",
        ):
            self.assertIn(fragment, settle, fragment)
        # A full render() re-runs renderInspector() and rewrites varName /
        # varShape / node fields from the document, discarding pending form
        # text the nudge never touched. The settle refreshes only graph, layout
        # status, arrange and undo chrome.
        for forbidden in ("render()", "renderInspector(", "renderMetaEditor("):
            self.assertNotIn(forbidden, settle, forbidden)
        scheduler = app[app.index("nudgeScheduler = createNudgeScheduler({"):]
        scheduler = scheduler[:scheduler.index("\n});")]
        self.assertIn("onSettle: settleNudgePreview,", scheduler)
        self.assertNotIn("render()", scheduler)
        # Saving still converges the preview before snapshotting inspector fields.
        save = function_body(app, "saveModel")
        self.assertLess(save.index("finishNudgePreview();"), save.index("inspectorValues"))

    def test_pointer_drag_settles_nudge_preview_before_layout_reads(self):
        app = self.app
        start = function_body(app, "startPointerDrag")
        finish_at = start.index("finishNudgePreview();")
        for read in (
            "drag.startLayout = effectiveLayout();",
            "drag.writeLayout = positionedLayout();",
            "drag.startContent = graphContentBox();",
        ):
            self.assertLess(finish_at, start.index(read), read)
        # The press already captured the nudged committed positions and the
        # world origin is re-read only after the settle, so drag layout, content
        # box, start point and startPositions all describe the same DOM.
        item = function_body(app, "startItemDrag")
        self.assertIn("startPositions: new Map(state.positions)", item)
        self.assertIn("startContent", start)
        self.assertLess(finish_at, start.index("drag.startPoint = canvasPointFromClient("))

    def test_nudge_preview_expands_frame_from_cached_selection_bounds(self):
        app = self.app
        wrapper = function_body(app, "createFrameAwareNudgePreview")
        for fragment in (
            "createNudgePreview(svg, selection)",
            "nudgeSelectionBounds(selection)",
            "expandNudgeFrame(bounds, dx, dy)",
            "preview.reset()",
        ):
            self.assertIn(fragment, wrapper, fragment)
        scheduler = app[app.index("nudgeScheduler = createNudgeScheduler({"):]
        scheduler = scheduler[:scheduler.index("\n});")]
        self.assertIn("createPreview: (selection) => createFrameAwareNudgePreview(selection)", scheduler)
        bounds = function_body(app, "nudgeSelectionBounds")
        for fragment in (
            "wanted.add(item.kind + String.fromCharCode(0) + item.name)",
            "svg.querySelectorAll(\".node, .variable\")",
            "unionBBox(",
            ".node-box", ".chip", ".node-name", ".node-op", ".node-eyebrow",
            ".variable-name", ".variable-shape",
            "box.x + box.width", "box.y + box.height",
        ):
            self.assertIn(fragment, bounds, fragment)
        expand = function_body(app, "expandNudgeFrame")
        for fragment in ("applyFrame(frame,", "GRAPH_PADDING", "box.left + dx", "box.top + dy"):
            self.assertIn(fragment, expand, fragment)
        # The per-frame path only translates the cached selected box and, once
        # it leaves the frame padding, calls applyFrame at most once; it never
        # lays out, repaints or rescans the whole graph.
        for body in (wrapper, expand):
            for forbidden in (
                "layoutScope(", "positionedLayout(", "effectiveLayout(",
                "redrawGraph(", "render()", "querySelectorAll(", "getBBox(",
            ):
                self.assertNotIn(forbidden, body, forbidden)
        move_block = wrapper[wrapper.index("move(dx, dy)"):wrapper.index("reset()")]
        for forbidden in ("nudgeSelectionBounds(", "querySelectorAll(", "getBBox(", "unionBBox("):
            self.assertNotIn(forbidden, move_block, forbidden)
        self.assertLess(wrapper.index("nudgeSelectionBounds(selection)"), wrapper.index("move(dx, dy)"))

    def test_held_arrow_nudge_undo_regression(self):
        node = shutil.which("node")
        if node is None:
            self.skipTest("node is required for the held-arrow behaviour regression")
        app = (ROOT / "app.mjs").read_text(encoding="utf-8")
        blocks = "\n\n".join(
            function_source(app, name)
            for name in (
                "cancelNudgePreview",
                "finishNudgePreview",
                "settleNudgePreview",
                "clearArrowHold",
                "recordUndo",
                "onCanvasArrowKey",
                "onCanvasArrowKeyUp",
                "expandNudgeFrame",
            )
        )
        script = r'''import assert from "node:assert/strict";
import { captureSnapshot, createHistory, moveRedoToUndo, popUndo, pushRedo, pushUndo, pushUndoCoalesced, rebaseTopAfter, restoreSnapshot, sameSnapshot, validateRedo, validateUndo } from __HISTORY_URL__;
import { createNudgeScheduler, nudgeAnchors, translateNudgePositions } from __NUDGE_URL__;

const initialDoc = { version: 2, variables: {}, modules: { a: { op: "add", inputs: {}, outputs: {} }, b: { op: "mul", inputs: {}, outputs: {} } } };
const state = {
  doc: initialDoc, drafts: new Set(), positions: new Map(), originHints: new Map(),
  edgeStyles: new Map(), bindings: [], history: createHistory(), path: [],
  selection: [{ kind: "module", name: "a" }], arrowHold: null, arrowHoldSeq: 0,
  nudge: null, docVersion: 0, previewRawLayout: false,
};
let busy = false, locked = false, gesture = false, dialog = false, allowNudge = true;
let nudgeCalls = 0;
let renderCalls = 0;
let formResets = 0;
let nudgeScheduler = null;
const previewState = { created: 0, moves: [], resets: 0 };
const frames = new Map();
const timers = new Map();
let nextId = 0;
function runFrames() { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(); }
function runTimers() { const pending = [...timers.values()]; timers.clear(); for (const callback of pending) callback(); }
const notifications = [];
function anyDialogOpen() { return dialog; }
function isLockedView() { return locked; }
function documentBusy() { return busy; }
function canvasGestureActive() { return gesture; }
const paletteBodyPress = false;
function isFormControl(target) { return Boolean(target && target.form); }
function notify(message) { notifications.push(message); }
function busyMessage() { return "busy"; }
function render() { renderCalls += 1; formResets += 1; }
function redrawGraph() { renderCalls += 1; }
function renderUndo() {}
function renderArrangeButton() {}
function renderLayoutStatus() {}
const GRAPH_PADDING = 24;
const frameCalls = [];
function applyFrame(previous, content) {
  frameCalls.push({ previous: { ...previous }, content: { ...content } });
  const left = Math.min(previous.x, content.left - GRAPH_PADDING);
  const top = Math.min(previous.y, content.top - GRAPH_PADDING);
  const right = Math.max(previous.x + previous.w, content.right + GRAPH_PADDING);
  const bottom = Math.max(previous.y + previous.h, content.bottom + GRAPH_PADDING);
  state.frame = { x: left, y: top, w: right - left, h: bottom - top };
  return { frame: { ...state.frame }, shiftX: 0, shiftY: 0 };
}
class Element { closest() { return null; } }
const document = { activeElement: null, body: {}, documentElement: {} };
const els = { canvas: { contains: () => true } };
function selectionKey(item) { return JSON.stringify([item.kind, ...(Array.isArray(item.path) ? item.path : []), item.name]); }
function undoSnapshot() {
  return captureSnapshot({ doc: state.doc, drafts: state.drafts, positions: state.positions, originHints: state.originHints, bindings: state.bindings, edgeStyles: state.edgeStyles });
}
const alignment = {
  nudge(dx, dy) {
    if (!allowNudge) return null;
    nudgeCalls += 1;
    const next = new Map(state.positions);
    for (const item of state.selection) {
      const key = JSON.stringify([...state.path, item.kind, item.name]);
      const cur = next.get(key) || { x: 0, y: 0 };
      next.set(key, { x: cur.x + dx, y: cur.y + dy });
    }
    return next;
  },
  clear() {},
};
nudgeScheduler = createNudgeScheduler({
  createPreview: () => {
    previewState.created += 1;
    return {
      move(dx, dy) { previewState.moves.push([dx, dy]); },
      reset() { previewState.resets += 1; },
    };
  },
  onSettle: settleNudgePreview,
  delayMs: 120,
  requestFrame: (callback) => { const id = ++nextId; frames.set(id, callback); return id; },
  cancelFrame: (id) => { frames.delete(id); },
  setTimer: (callback) => { const id = ++nextId; timers.set(id, callback); return id; },
  clearTimer: (id) => { timers.delete(id); },
});

__FUNCTIONS__

const KEY = JSON.stringify(["module", "a"]);
const KEY_B = JSON.stringify(["module", "b"]);
const KEY_SUB = JSON.stringify(["sub", "module", "a"]);
function pos(key = KEY) { return state.positions.get(key) || { x: 0, y: 0 }; }
function posInSnapshot(snapshot, key = KEY) { return new Map(snapshot.positions).get(key) || { x: 0, y: 0 }; }
function reset(positions = {}) {
  if (nudgeScheduler) nudgeScheduler.abort();
  state.nudge = null;
  state.doc = initialDoc; state.drafts = new Set();
  state.positions = new Map(Object.entries(positions).map(([k, v]) => [k, { ...v }]));
  state.originHints = new Map(); state.edgeStyles = new Map(); state.bindings = [];
  state.history = createHistory(); state.path = []; state.docVersion = 0;
  state.selection = [{ kind: "module", name: "a" }];
  state.arrowHold = null; state.arrowHoldSeq = 0;
  busy = false; locked = false; gesture = false; dialog = false; allowNudge = true;
  notifications.length = 0;
  document.activeElement = null;
  renderCalls = 0; formResets = 0; nudgeCalls = 0;
  state.frame = { x: 0, y: 0, w: 300, h: 300 }; frameCalls.length = 0;
  previewState.created = 0; previewState.moves.length = 0; previewState.resets = 0;
  frames.clear(); timers.clear();
}
function keyEvent(key, options = {}) {
  const { repeat = false, shift = false, target = null, ...extra } = options;
  return { key, repeat, shiftKey: shift, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 0, defaultPrevented: false, target, preventDefault() { this.defaultPrevented = true; }, ...extra };
}
function press(key, options = {}) { const event = keyEvent(key, options); onCanvasArrowKey(event); return event; }
function pressRepeat(key, options = {}) { return press(key, { repeat: true, ...options }); }
function release(key) { onCanvasArrowKeyUp(keyEvent(key)); }
function undoOnce() {
  clearArrowHold();
  cancelNudgePreview();
  const current = undoSnapshot();
  const result = validateUndo(state.history, current);
  assert.equal(result.ok, true, "undo validation failed: " + JSON.stringify(result));
  assert.equal(result.needsPut, false, "layout nudge must not PUT");
  const restored = restoreSnapshot(result.target);
  state.positions = restored.positions;
  state.history = pushRedo(popUndo(state.history), result.entry);
  state.history = rebaseTopAfter(state.history, undoSnapshot());
  state.selection = [];
}
function redoOnce() {
  clearArrowHold();
  cancelNudgePreview();
  const current = undoSnapshot();
  const result = validateRedo(state.history, current);
  assert.equal(result.ok, true, "redo validation failed: " + JSON.stringify(result));
  assert.equal(result.needsPut, false, "layout nudge redo must not PUT");
  const restored = restoreSnapshot(result.target);
  state.positions = restored.positions;
  state.history = moveRedoToUndo(state.history, result.entry);
  state.history = rebaseTopAfter(state.history, undoSnapshot());
  state.selection = [];
}

// 1. Lead scenario: tap Up once, then hold Right (12 keydowns, one keyup).
reset({ [KEY]: { x: 10, y: 10 } });
press("ArrowUp");
assert.equal(renderCalls, 0, "a keydown must not render the whole graph");
assert.equal(state.history.entries.length, 1, "single tap is its own step");
assert.deepEqual(pos(), { x: 10, y: 9 });
assert.equal(frames.size, 1, "the preview move is queued in one animation frame");
for (let i = 0; i < 12; i += 1) press("ArrowRight", { repeat: i > 0 });
assert.equal(state.history.entries.length, 2, "12 held keydowns = one undo step");
assert.deepEqual(pos(), { x: 22, y: 9 });
assert.equal(nudgeCalls, 1, "only the first keydown computes alignment; repeats translate cached anchors");
assert.equal(renderCalls, 0, "the whole hold never calls render");
assert.equal(frames.size, 1, "held repeats share the same animation frame");
runFrames();
assert.deepEqual(previewState.moves, [[12, -1]], "one frame draws the cumulative offset from the cached baseline");
assert.equal(renderCalls, 0, "drawing the preview is not an exact repaint");
const held = state.history.entries.at(-1);
assert.equal(held.label, "移动");
assert.deepEqual(posInSnapshot(held.before), { x: 10, y: 9 });
assert.deepEqual(posInSnapshot(held.after), { x: 22, y: 9 });
assert.ok(held.coalesce && held.coalesce.kind === "arrow-hold", "coalesce identity present");
assert.ok(Array.isArray(held.coalesce.path) && Array.isArray(held.coalesce.selection), "identity carries path and selection");
release("ArrowRight");
assert.equal(state.arrowHold, null, "release closes the hold");
assert.equal(renderCalls, 0, "keyup alone must not repaint");
assert.equal(timers.size, 1, "keyup arms the quiet exact repaint");
runTimers();
assert.equal(renderCalls, 1, "one exact repaint after the quiet period");
assert.equal(formResets, 0, "the quiet settle repaints the graph without re-running the full form render");
assert.equal(previewState.resets, 1, "preview attributes are restored before the exact repaint");
assert.equal(state.nudge, null, "the preview session is closed");
undoOnce();
assert.deepEqual(pos(), { x: 10, y: 9 }, "first undo reverts the whole hold once");
assert.equal(state.history.entries.length, 1);
undoOnce();
assert.deepEqual(pos(), { x: 10, y: 10 }, "second undo reverts the earlier tap");
assert.equal(state.history.redo.length, 2);
redoOnce();
assert.deepEqual(pos(), { x: 10, y: 9 });
redoOnce();
assert.deepEqual(pos(), { x: 22, y: 9 }, "redo restores the full held position");
assert.equal(state.history.redo.length, 0);
assert.equal(state.history.entries.length, 2);

// 2. Two independent quick taps stay two steps, even without any delay/keyup.
reset();
press("ArrowRight"); press("ArrowRight");
assert.equal(state.history.entries.length, 2, "two non-repeat presses are two steps");
assert.deepEqual(pos(), { x: 2, y: 0 });
assert.equal(renderCalls, 0, "quick independent keydowns do not render");
assert.equal(timers.size, 0, "no keyup yet: no quiet repaint armed");
runFrames();
assert.deepEqual(previewState.moves, [[2, 0]], "quick taps share one preview frame");
release("ArrowRight");
assert.equal(renderCalls, 0, "keyup alone must not repaint");
runTimers();
assert.equal(renderCalls, 1, "the whole quick burst ends with one exact repaint");
assert.equal(nudgeCalls, 1, "two quick non-repeat steps reuse the cached baseline");
assert.equal(previewState.created, 1, "quick independent taps share one preview index");
undoOnce(); assert.deepEqual(pos(), { x: 1, y: 0 });
undoOnce(); assert.deepEqual(pos(), { x: 0, y: 0 });
reset();
press("ArrowRight"); runFrames(); release("ArrowRight");
assert.equal(timers.size, 1, "first tap arms the quiet settle");
press("ArrowRight");
assert.equal(timers.size, 0, "next tap cancels the pending exact repaint");
assert.equal(renderCalls, 0, "the cancelled timer never rendered");
runFrames(); release("ArrowRight");
assert.equal(renderCalls, 0, "still no synchronous repaint before quiet expires");
runTimers();
assert.equal(renderCalls, 1, "rapid independent taps coalesce into one exact repaint");
assert.equal(state.history.entries.length, 2);
assert.equal(nudgeCalls, 1, "rapid taps translate the cached baseline");
undoOnce(); assert.deepEqual(pos(), { x: 1, y: 0 });
undoOnce(); assert.deepEqual(pos(), { x: 0, y: 0 });
reset();
press("ArrowRight"); release("ArrowRight"); press("ArrowRight"); release("ArrowRight");
assert.equal(state.history.entries.length, 2);
undoOnce(); assert.deepEqual(pos(), { x: 1, y: 0 });
undoOnce(); assert.deepEqual(pos(), { x: 0, y: 0 });

// 3. Same-key quick tap followed by a hold stays separate; shift moves by 10.
reset();
press("ArrowRight"); release("ArrowRight");
press("ArrowRight");
assert.equal(timers.size, 0, "a new keydown cancels the earlier tap quiet timer");
for (let i = 0; i < 5; i += 1) pressRepeat("ArrowRight");
assert.equal(state.history.entries.length, 2, "tap and hold stay separate steps");
assert.deepEqual(pos(), { x: 7, y: 0 });
assert.equal(renderCalls, 0, "tap plus hold never rendered synchronously");
assert.equal(nudgeCalls, 1);
undoOnce(); assert.deepEqual(pos(), { x: 1, y: 0 });
undoOnce(); assert.deepEqual(pos(), { x: 0, y: 0 });
reset();
press("ArrowRight", { shift: true });
for (let i = 0; i < 2; i += 1) pressRepeat("ArrowRight", { shift: true });
assert.equal(state.history.entries.length, 1);
assert.deepEqual(pos(), { x: 30, y: 0 });
assert.equal(renderCalls, 0);
assert.equal(nudgeCalls, 1);

// 4. A changed selection or path during a hold never merges into the old step.
reset();
press("ArrowRight");
state.selection = [{ kind: "module", name: "b" }];
pressRepeat("ArrowRight"); pressRepeat("ArrowRight");
assert.equal(state.history.entries.length, 2, "selection change splits the hold");
assert.deepEqual(pos(KEY), { x: 1, y: 0 });
assert.deepEqual(pos(KEY_B), { x: 2, y: 0 });
assert.equal(renderCalls, 1, "a changed selection converges the old preview exactly once");
assert.equal(nudgeCalls, 2, "the new selection starts a fresh baseline at committed positions");
assert.ok(state.nudge && state.nudge.anchors.some((anchor) => anchor.key === KEY_B), "the new baseline anchors the new selection");
undoOnce(); assert.deepEqual(pos(KEY_B), { x: 0, y: 0 });
undoOnce(); assert.deepEqual(pos(KEY), { x: 0, y: 0 });
reset();
press("ArrowRight");
state.path = ["sub"];
pressRepeat("ArrowRight");
assert.equal(state.history.entries.length, 2, "path change splits the hold");
assert.deepEqual(pos(KEY), { x: 1, y: 0 });
assert.deepEqual(pos(KEY_SUB), { x: 1, y: 0 });
assert.equal(renderCalls, 1, "a path change converges the old preview exactly once");
assert.equal(nudgeCalls, 2);

// 5. Release, undo/blur hold reset and input focus end the hold cleanly.
reset();
press("ArrowRight");
clearArrowHold();
pressRepeat("ArrowRight");
assert.equal(state.history.entries.length, 2, "repeat after hold reset starts a step");
assert.deepEqual(pos(), { x: 2, y: 0 });
assert.equal(nudgeCalls, 1, "hold reset keeps the shared preview baseline");
reset();
press("ArrowRight");
release("ArrowLeft");
pressRepeat("ArrowRight");
assert.equal(state.history.entries.length, 1, "other-key keyup keeps the hold");
release("ArrowRight");
assert.equal(timers.size, 1, "matching keyup arms the quiet settle");
pressRepeat("ArrowRight");
assert.equal(timers.size, 0, "a repeat keydown cancels the quiet settle");
assert.equal(state.history.entries.length, 2, "matching keyup closes the hold");
assert.deepEqual(pos(), { x: 3, y: 0 });
reset();
press("ArrowRight");
pressRepeat("ArrowRight", { target: { form: true } });
assert.equal(state.history.entries.length, 1, "input target is ignored");
assert.deepEqual(pos(), { x: 1, y: 0 });
assert.equal(renderCalls, 1, "a non-navigation focus target converges the preview exactly");
assert.equal(state.nudge, null, "ignoring a key clears the preview session");
pressRepeat("ArrowRight");
assert.equal(state.history.entries.length, 2, "repeat after leaving input is a new step");
assert.deepEqual(pos(), { x: 2, y: 0 });
assert.equal(nudgeCalls, 2, "after convergence the next press starts from committed positions");

// 5b. A non-arrow key or an interrupting repaint converges, never leaves a stale preview.
reset();
press("ArrowRight"); runFrames(); release("ArrowRight");
assert.equal(timers.size, 1);
assert.equal(renderCalls, 0);
press("Delete");
assert.equal(renderCalls, 1, "a non-navigation key repaints the committed position exactly once");
assert.equal(timers.size, 0, "the pending quiet timer is gone");
assert.equal(state.nudge, null);
assert.equal(previewState.resets, 1);
assert.deepEqual(pos(), { x: 1, y: 0 });
reset();
press("ArrowRight"); runFrames(); release("ArrowRight");
assert.equal(timers.size, 1);
cancelNudgePreview();
assert.equal(timers.size, 0, "an interrupting repaint cancels the pending quiet timer");
assert.equal(previewState.resets, 1);
assert.equal(state.nudge, null);
assert.equal(renderCalls, 0);
press("ArrowRight"); runFrames();
assert.deepEqual(pos(), { x: 2, y: 0 });
assert.equal(nudgeCalls, 2, "the next press starts from the committed position after an interrupt");
assert.equal(state.history.entries.length, 2);
/* guards */
reset(); busy = true; press("ArrowRight"); assert.equal(state.history.entries.length, 0, "busy blocks nudge"); busy = false;
locked = true; press("ArrowRight"); assert.equal(state.history.entries.length, 0, "locked blocks nudge"); locked = false;
gesture = true; press("ArrowRight"); assert.equal(state.history.entries.length, 0, "gesture blocks nudge"); gesture = false;
dialog = true; press("ArrowRight"); assert.equal(state.history.entries.length, 0, "dialog blocks nudge"); dialog = false;
state.selection = []; press("ArrowRight"); assert.equal(state.history.entries.length, 0, "empty selection blocks nudge");

// 6. Preview frame growth only when the cached selection box leaves the padding.
state.frame = { x: 0, y: 0, w: 300, h: 300 };
frameCalls.length = 0;
const previewBox = { left: 100, top: 100, right: 140, bottom: 140 };
assert.equal(expandNudgeFrame(previewBox, 0, 0), false, "a selection inside the padding leaves the frame alone");
assert.equal(expandNudgeFrame(previewBox, 100, 0), false, "still inside the right padding: 240 + 24 <= 300");
assert.equal(frameCalls.length, 0, "no applyFrame while the moved selection fits the padding");
assert.equal(expandNudgeFrame(previewBox, 150, 0), true, "crossing the padding expands the frame once");
assert.equal(frameCalls.length, 1, "one applyFrame per expanding preview frame");
assert.deepEqual(frameCalls[0].content, { left: 250, top: 100, right: 290, bottom: 140 }, "uses the cached box translated by the cumulative offset");
assert.equal(state.frame.x + state.frame.w, 314, "frame grows to the translated box plus padding");
assert.equal(expandNudgeFrame(previewBox, 150, 0), false, "the expanded frame already contains that offset");
assert.equal(frameCalls.length, 1, "repeated frames do not call applyFrame until they cross padding again");
assert.equal(expandNudgeFrame(previewBox, -90, 0), true, "moving left past the left padding expands too");
assert.deepEqual(frameCalls[1].content, { left: 10, top: 100, right: 50, bottom: 140 });

console.log(JSON.stringify({ ok: true }));'''
        script = script.replace(
            "__HISTORY_URL__", json.dumps((ROOT / "history.mjs").resolve().as_uri())
        )
        script = script.replace(
            "__NUDGE_URL__", json.dumps((ROOT / "nudge-session.mjs").resolve().as_uri())
        )
        script = script.replace("__FUNCTIONS__", blocks)
        with tempfile.TemporaryDirectory() as tmp:
            harness = Path(tmp) / "held_arrow_nudge_regression.mjs"
            harness.write_text(script, encoding="utf-8")
            proc = subprocess.run(
                [node, str(harness)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=60,
            )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
        self.assertIn('"ok":true', proc.stdout)


class LayoutStoreEntryContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")

    def test_lazy_layout_store_and_header_detection(self):
        # Lazy dynamic import so an unlanded storage module never breaks app load.
        self.assertIn('import("./layout-store.mjs")', self.app)
        fetch_json = function_body(self.app, "fetchJson")
        self.assertIn("X-VariAI-Layout", fetch_json)
        self.assertIn("setLayoutSupport", fetch_json)
        self.assertIn('response.headers.get("X-VariAI-Layout") === "1"', fetch_json)
        # Only the initial model GET advertises layout support.
        self.assertIn('url === "/api/model"', fetch_json)

    def test_load_applies_layout_after_positions_reset(self):
        load_body = function_body(self.app, "load")
        reset_at = load_body.index("state.positions = new Map()")
        load_at = load_body.index("await loadInitialLayout()")
        self.assertLess(reset_at, load_at)
        init_layout = function_body(self.app, "loadInitialLayout")
        self.assertIn("loadLayout(", init_layout)
        self.assertIn("withoutDrafts(state.doc)", init_layout)

    def test_save_persists_layout_only_after_model_save(self):
        save_body = function_body(self.app, "saveModel")
        rebase_at = save_body.index("rebaseTopAfter(state.history, undoSnapshot())")
        layout_at = save_body.index("await saveLayoutAfterModelSave(warnings)")
        self.assertLess(rebase_at, layout_at)
        save_layout = function_body(self.app, "saveLayoutAfterModelSave")
        self.assertIn("saveLayout(", save_layout)
        self.assertIn("layoutServerSupported", save_layout)
        # A layout failure sets a visible warning and must not claim it was saved.
        self.assertIn("layoutWarning", save_layout)

    def test_layout_status_span_and_separation_from_model_dirty(self):
        self.assertIn(
            'layoutStatus: document.getElementById("layout-status")', self.app
        )
        status = function_body(self.app, "renderLayoutStatus")
        self.assertIn("els.layoutStatus", status)
        self.assertIn("hidden", status)
        # Model dirty flag and the no-reset-on-save contract are untouched.
        save_body = function_body(self.app, "saveModel")
        self.assertIn("state.dirty = false", save_body)
        self.assertNotIn("resetUndo()", save_body)

    def test_edge_style_change_refreshes_layout_dirty_status(self):
        style = function_body(self.app, "edgeChangeStyle")
        # Custom line/curve/waypoint edits set an edge style entry; restoring
        # auto deletes it. Both paths must refresh the layout badge immediately.
        self.assertIn("state.edgeStyles.delete(key)", style)
        self.assertIn("state.edgeStyles.set(key, style)", style)
        self.assertIn("isAuto", style)
        self.assertEqual(style.count("renderLayoutStatus()"), 1)
        self.assertLess(
            style.index("state.edgeStyles.set(key, style)"),
            style.index("renderLayoutStatus()"),
        )
        self.assertLess(style.index("recordUndo("), style.index("renderLayoutStatus()"))
        self.assertIn("changeStyle: edgeChangeStyle", self.app)
        # Style edits stay page-local: no whole-document PUT or direct write.
        for forbidden in ("putModel", "fetch(", "saveLayout", "/api/"):
            self.assertNotIn(forbidden, style, forbidden)
        # Auto removal makes layoutKey match the saved key again; the shared
        # badge renderer hides "布局未保存" when warning and dirty are both false.
        status = function_body(self.app, "renderLayoutStatus")
        self.assertIn("dirty = key !== state.layoutSavedKey", status)
        self.assertIn("el.hidden = true", status)


if __name__ == "__main__":
    unittest.main()
