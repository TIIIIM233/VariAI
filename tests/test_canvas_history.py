"""Static contract for bounded redo and independent layout persistence.

Task-170. Complements test_app_static.UndoHistoryContractTests: the undo contract
there is fixed and must stay green; this file pins the redo stack, keyboard and
button wiring, symmetric validation, and the frozen layout-store entry points.
The layout storage module itself (./layout-store.mjs) is owned by another group;
the app consumes its frozen async interface and must degrade on old servers.
"""

from __future__ import annotations

import re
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


if __name__ == "__main__":
    unittest.main()
