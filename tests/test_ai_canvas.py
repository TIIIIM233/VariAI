"""Static contract for the AI live canvas glue (A: app.mjs + history.mjs).

Never starts a browser, host, service or process: reads the two source files
and asserts the callbacks, busy gates, undo/redo and navigation contracts that
the ai-live controller and the native trusted history rely on. Behavioural
coverage with extracted real functions lives in tests/js/ai-live-history.test.mjs.
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "src" / "vari_ai" / "app" / "static"


def function_body(source: str, name: str) -> str:
    match = re.search(
        r"(?:async )?function " + re.escape(name) + r"\([^)]*\) \{((?:\r?\n).*?)(?:\r?\n)\}",
        source,
        re.S,
    )
    if match is None:
        raise AssertionError("function %s not found" % name)
    return match.group(1)


class AiCanvasStaticTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = (STATIC / "app.mjs").read_text(encoding="utf-8-sig")
        cls.history = (STATIC / "history.mjs").read_text(encoding="utf-8-sig")

    def test_01_controller_is_wired_only_through_the_create_ai_live_api(self):
        self.assertIn('from "./ai-live.mjs"', self.app)
        self.assertIn("createAiLive", self.app)
        factory = self.app[self.app.index("const aiLive = createAiLive("):]
        factory = factory[:factory.index("});")]
        for hook in ("snapshot:", "canWrite:", "exclusive:", "applyEdit:",
                     "applyInsert:", "hasNativeMenu:", "ready:"):
            self.assertIn(hook, factory, "missing api hook " + hook)
        self.assertIn("ready: () => Boolean(state.doc) && !state.aiApplying", factory,
                      "the 400ms empty poll needs the cheap ready probe, not a full snapshot")
        for fn in ("aiCanvasSnapshot", "aiCanWrite", "aiExclusive",
                   "aiApplyEdit", "aiApplyInsert"):
            self.assertIn(fn, factory, fn)
        # The controller owns every /api/ai route and the status event; the
        # canvas must not talk to the routes or the native menu itself.
        self.assertNotIn("/api/ai/", self.app)
        self.assertNotIn("variai-ai-status", self.app)
        self.assertNotIn("vai-ai-live-state", self.app)
        # start() runs only after the initial load settles, and pagehide stops it.
        self.assertRegex(self.app, r"load\(\)\.catch\([\s\S]*?\)\.finally\(\(\) => \{[\s\S]*?aiLive\.start\(\)")
        self.assertIn("aiLive.stop()", self.app)

    def test_02_ai_applying_is_part_of_the_shared_busy_gate(self):
        self.assertRegex(self.app, r"aiApplying:\s*false")
        busy = function_body(self.app, "documentBusy")
        self.assertIn("state.aiApplying", busy)
        message = function_body(self.app, "busyMessage")
        self.assertIn("AI 正在应用修改", message)
        self.assertIn("AI 正在恢复插入历史", message)
        self.assertRegex(self.app, r"aiRestoring:\s*false")
        pending = function_body(self.app, "aiPendingState")
        for fragment in ("state.drafts.size > 0", "state.editBase !== null",
                         "state.fieldTimer !== null", "state.portStage !== null",
                         "anyDialogOpen()", "state.pendingDrop !== null",
                         "canvasGestureActive()", "state.releasePending",
                         "state.arrowHold", "state.putInFlight > 0"):
            self.assertIn(fragment, pending, fragment)
        self.assertIn("{ reasons }", pending, "no pending state is null, never a truthy empty object")

    def test_03_snapshot_carries_the_controller_contract_fields(self):
        body = function_body(self.app, "aiCanvasSnapshot")
        for fragment in ("withoutDrafts(state.doc)", "shapes:", "scope_shapes:",
                         "bindings:", "positions:", "edgeStyles:", "drafts:",
                         "epoch: state.history.epoch", "busy:", "pending:", "dirty:"):
            self.assertIn(fragment, body, fragment)
        self.assertIn("aiMapToPlain(state.positions)", body)
        self.assertIn("aiMapToPlain(state.edgeStyles)", body)
        self.assertIn("aiPendingState()", body)

    def test_04_can_write_reports_busy_for_pending_human_work_and_lock(self):
        reason = function_body(self.app, "aiWriteBlockReason")
        for fragment in ("!state.doc", "state.releasePending", "documentBusy()",
                         "isLockedView()", "aiPendingState()"):
            self.assertIn(fragment, reason, fragment)
        gate = function_body(self.app, "aiCanWrite")
        self.assertIn("status: \"busy\"", gate)
        self.assertIn("errors: [issue(", gate)
        self.assertIn("{ ok: true }", gate)

    def test_05_exclusive_owns_put_chain_and_passes_the_pre_work_undo_snapshot(self):
        body = function_body(self.app, "aiExclusive")
        for fragment in ("state.aiApplying = true", "state.putChain",
                         "before: undoSnapshot()", "epoch: state.history.epoch",
                         "path: [...state.path]", "work({ undo })", "finally",
                         "state.aiApplying = false", "renderBusy()"):
            self.assertIn(fragment, body, fragment)
        self.assertLess(body.index("state.aiApplying = true"), body.index("state.putChain"),
                        "busy flag must be claimed synchronously before chaining")
        self.assertNotIn("putModel", body)

    def test_06_ai_edit_is_one_uncoalesced_undo_step_and_never_saves(self):
        body = function_body(self.app, "aiApplyEdit")
        for fragment in ('recordUndo("AI 编辑", undo.before, { beforePath, afterPath }, undo.epoch)',
                         "beforePath", "afterPath", "aiConvergeAfterAi(change.renames)"):
            self.assertIn(fragment, body, fragment)
        self.assertNotIn("coalesce", body)
        adopt = function_body(self.app, "aiAdoptPayload")
        self.assertIn("adoptShapes(payload)", adopt)
        self.assertIn("withDrafts(payload.doc, state.doc)", adopt)
        self.assertIn("state.positions = aiPlainToMap(layout.positions)", adopt)
        self.assertIn("state.edgeStyles = aiPlainToMap(layout.edgeStyles)", adopt)
        self.assertIn("markServerChanged()", adopt)
        self.assertIn("graphCache.signature = null", adopt)
        for name in ("aiAdoptPayload", "aiApplyEdit", "aiApplyInsert", "aiApplyTrusted", "restoreAiInsert"):
            text = function_body(self.app, name)
            for forbidden in ("putModel", "fetchJson", "/api/model", "/api/layout",
                              "saveModel", "saveLayoutAfterModelSave", "layoutSavedKey ="):
                self.assertNotIn(forbidden, text, name + " must not implicitly save: " + forbidden)

    def test_07_binding_change_history_uses_native_handle_and_layouts(self):
        for caller in ("aiApplyInsert", "aiApplyEdit"):
            self.assertIn("aiApplyTrusted(", function_body(self.app, caller))
        body = function_body(self.app, "aiApplyTrusted")
        for fragment in ('kind: "ai-insert"', "handle,", "beforeLayout,",
                         "afterLayout,", "captureLayoutSnapshot(state)",
                         "state.history = pushUndo(state.history, entry)"):
            self.assertIn(fragment, body, fragment)
        self.assertNotIn("resetUndo", body, "AI insert appends to history, never clears it")
        self.assertNotIn("bindings", body, "the page never writes bindings from the entry")
        # The pure entry helpers are exported from history.mjs and AI-aware.
        for symbol in ("captureLayoutSnapshot", "restoreLayoutSnapshot", "isAiInsertEntry"):
            self.assertRegex(self.history, r"export function " + symbol + r"\b")
        rebase = function_body(self.history, "rebaseTopAfter")
        self.assertIn("isAiInsertEntry", rebase)

    def test_08_ai_undo_redo_use_native_restore_for_ai_insert_entries(self):
        for name in ("undoHistory", "redoHistory"):
            body = function_body(self.app, name)
            self.assertIn("isAiInsertEntry(topUndo(state.history))" if name == "undoHistory"
                          else "isAiInsertEntry(topRedo(state.history))", body)
            self.assertIn("restoreAiInsert(\"undo\")" if name == "undoHistory"
                          else "restoreAiInsert(\"redo\")", body)
            self.assertIn("documentBusy()", body)
            self.assertIn("isLockedView()", body)
            self.assertIn("state.releasePending", body)
        self.assertIn("beforePath", function_body(self.app, "undoHistory"))
        self.assertIn("afterPath", function_body(self.app, "redoHistory"))
        restore = function_body(self.app, "restoreAiInsert")
        self.assertIn("aiLive.restore(entry.handle, direction, state.history.epoch)", restore)
        # The whole native restore is one exclusive transaction and re-checks
        # the stack top + epoch before adopting or removing anything.
        self.assertIn("await aiExclusive(async () => {", restore)
        self.assertIn("state.aiRestoring = true", restore)
        self.assertIn("state.aiRestoring = false", restore)
        self.assertIn("stillTop()", restore)
        self.assertIn("entry.epoch !== state.history.epoch", restore)
        self.assertLess(restore.index("await aiExclusive("), restore.index("aiLive.restore("))
        self.assertLess(restore.index("aiLive.restore("), restore.index("aiAdoptPayload(payload, layout)"))
        self.assertLess(restore.index("aiLive.restore("), restore.index("popUndo(state.history)"))
        self.assertIn("restoreLayoutSnapshot(", restore)
        self.assertIn("direction === \"undo\" ? entry.beforeLayout : entry.afterLayout", restore)
        self.assertIn("pushRedo(popUndo(state.history), entry)", restore)
        self.assertIn("moveRedoToUndo(state.history, entry)", restore)
        self.assertIn("rebaseTopAfter(state.history, undoSnapshot())", restore)
        self.assertIn("popRedo(state.history)", restore)
        self.assertIn("popUndo(state.history)", restore)
        self.assertNotIn("enabled", restore, "history restore survives the switch being off")
        # Ordinary entries still restore snapshots; validateUndo/Redo consult the
        # before/after paths so redo after rename/delete is not reported missing.
        undo_validate = function_body(self.history, "validateUndo")
        redo_validate = function_body(self.history, "validateRedo")
        self.assertIn("entry.beforePath", undo_validate)
        self.assertIn("entry.afterPath", redo_validate)
        self.assertIn("entry.beforePath", function_body(self.app, "undoHistory"))
        self.assertIn("entry.afterPath", function_body(self.app, "redoHistory"))

    def test_09_navigation_follows_renames_and_falls_back_without_resetting_camera(self):
        converge = function_body(self.app, "aiConvergeAfterAi")
        for fragment in ("aiNearestLivePath(state.doc,", "aiMapPath(state.path, renames)",
                         "aiApplyMovePath(state.path, moves)", "aiApplyMoveItem(item, moves)",
                         "aiMapPath(oldPath, renames)", "aiRenamedVariableName",
                         "pruneSelection(mapped, state.doc, state.path, state.drafts)",
                         "applySelectionState(next, \"ai\")"):
            self.assertIn(fragment, converge, fragment)
        map_path = function_body(self.app, "aiMapPath")
        self.assertIn("aiPrefixPath", map_path)
        nearest = function_body(self.app, "aiNearestLivePath")
        self.assertIn("getScope(doc, candidate)", nearest)
        for name in ("aiAdoptPayload", "aiConvergeAfterAi"):
            body = function_body(self.app, name)
            for forbidden in ("state.frame =", "state.view =", "state.selection = []",
                              "state.path = []", "resetView()", "scrollLeft"):
                self.assertNotIn(forbidden, body, name + " must keep the camera/selection: " + forbidden)

    def test_10_load_and_manual_insert_keep_their_existing_history_semantics(self):
        load = function_body(self.app, "load")
        self.assertIn("resetUndo()", load, "reload clears AI handles/entries with the epoch bump")
        manual = function_body(self.app, "submitInsert")
        self.assertIn("resetUndo()", manual, "the manual insert dialog still resets undo")
        self.assertIn("adoptApplied(payload)", manual)

    def test_11_history_entry_shape_uses_explicit_path_fields(self):
        record = function_body(self.app, "recordUndo")
        self.assertIn("entry.beforePath", record)
        self.assertIn("entry.afterPath", record)
        self.assertIn("paths.beforePath", record)
        self.assertIn("paths.afterPath", record)
        # The legacy call shape/signature stays byte-identical for old tests;
        # AI edits pass {beforePath, afterPath} in the path parameter instead.
        self.assertIn("function recordUndo(label, before, path, startEpoch, coalesce = null)", self.app)
        self.assertIn("!Array.isArray(path)", record)

    def test_12_save_during_ai_apply_is_refused_and_uncommitted_inputs_block_writes(self):
        save = function_body(self.app, "saveModel")
        self.assertIn("state.aiApplying", save)
        self.assertIn("AI 正在应用修改，请稍候再保存", save)
        self.assertLess(save.index("if (state.aiApplying)"), save.index("state.saving = true"),
                        "refuse before claiming the save flag")
        self.assertLess(save.index("if (state.aiApplying)"), save.index("await state.putChain"),
                        "Ctrl+S must not wait for the AI transaction and then save its content")
        header = function_body(self.app, "renderHeader")
        self.assertIn("els.save.disabled = !state.doc || state.saving || state.aiApplying", header)
        pending = function_body(self.app, "aiPendingState")
        self.assertIn("aiUncommittedInput()", pending)
        entry = function_body(self.app, "aiTextEntryControl")
        for fragment in ("isContentEditable", "TEXTAREA", "\"INPUT\"", "checkbox"):
            self.assertIn(fragment, entry, fragment)
        uncommitted = function_body(self.app, "aiUncommittedInput")
        for fragment in ("document.activeElement", "aiTextEntryControl(active)",
                         "node-name", "var-dtype", "var-shape", "var-new-name", "new-var-name",
                         "subgraph-name", "meta-editor-apply"):
            self.assertIn(fragment, uncommitted, fragment)
        # F's own gate/snapshot inside exclusive must not be blocked by aiApplying.
        write = function_body(self.app, "aiWriteBlockReason")
        self.assertIn("documentBusy() && (!state.aiApplying || state.aiRestoring)", write)
        snapshot = function_body(self.app, "aiCanvasSnapshot")
        self.assertIn("(documentBusy() && (!state.aiApplying || state.aiRestoring)) || !state.doc", snapshot)
        busy_render = function_body(self.app, "renderBusy")
        self.assertIn("els.metaEditorSlot.inert = state.aiApplying === true", busy_render)
        self.assertIn("aiControlVisible", function_body(self.app, "aiUncommittedInput"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
