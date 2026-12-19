"""Static wiring contract for the canvas edge editor integration.

Reads app.mjs and README.md as text and asserts the integration seams: the
edge style state Map, the edge-ui factory and its callbacks, editor
draw/clear/keydown/active wiring, snapshot and restore of edgeStyles, the
edgeKey / planReconnect / pruneEdgeStyles helpers, gesture and blank-target
guards, and the Chinese README usage note. It does not pin line numbers,
local variable names, whitespace or one internal implementation.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path


def function_body(source: str, name: str) -> str:
    """Return the block body of a top-level `function name(...) {...}`.

    The search starts at the literal `function name(` substring, so async
    declarations match too. Bodies are indented and the closing brace sits at
    column zero, which keeps this robust to braces inside strings/regexes.
    """
    match = re.search(
        r"function " + re.escape(name) + r"\([^)]*\) \{(.*?)\n\}",
        source,
        re.S,
    )
    if match is None:
        raise AssertionError(f"function {name} not found")
    return match.group(1)


class EdgeEditorContractTests(unittest.TestCase):
    def setUp(self):
        self.worktree = Path(__file__).parent.parent
        self.root = self.worktree / "src" / "vari_ai" / "app" / "static"
        self.app = (self.root / "app.mjs").read_text(encoding="utf-8")
        self.readme = (self.worktree / "README.md").read_text(encoding="utf-8")

    # --- state and module imports -----------------------------------

    def test_state_holds_edge_styles_map(self):
        self.assertIn("edgeStyles", self.app)

    def test_imports_edge_ui_factory(self):
        self.assertIn("createEdgeEditor", self.app)
        self.assertIn("./edge-ui.mjs", self.app)

    def test_imports_edge_edit_state_api(self):
        # edgeKey keys the state Map and reconnect style migration; the app
        # reuses the shared helper rather than redefining the key algorithm.
        for symbol in ("edgeKey", "planReconnect", "pruneEdgeStyles"):
            self.assertIn(symbol, self.app)
        self.assertIn("./edge-edit.mjs", self.app)

    def test_app_does_not_import_edge_path_geometry(self):
        # The drawing/geometry layer (styledRoute / edgeAnchors /
        # insertWaypoint) stays inside edge-ui; the app paint callback receives
        # an already styled route and only inserts the DOM path and arrows.
        self.assertNotIn("./edge-path.mjs", self.app)

    # --- editor factory config and returned handle -------------------------

    def test_editor_factory_is_called_with_callbacks(self):
        self.assertIn("createEdgeEditor", self.app)
        for key in ("svg", "canvas", "point", "context", "clearItems", "paint",
                    "changeStyle", "reconnect", "remove", "notify"):
            self.assertIn(key, self.app)

    def test_editor_lifecycle_methods_are_called(self):
        # The returned handle drives draw / clear / keydown / active.
        for call in (".draw(", ".clear(", ".keydown(", ".active("):
            self.assertIn(call, self.app)

    def test_draw_graph_uses_editor_draw_without_inline_loop(self):
        body = function_body(self.app, "drawGraph")
        self.assertIn("edgeEditor.draw(", body)
        self.assertIn("planCanvasRoutes(", body[:body.index("edgeEditor.draw(")])
        # Edge/arrow DOM insertion lives in the paint callback, not drawGraph.
        self.assertNotIn("edgeEl(", body)
        # Repaint must not clear the current edge selection.
        self.assertNotIn(".clear(", body)

    def test_global_keydown_routes_editor_and_keeps_guards(self):
        body = function_body(self.app, "onGlobalKeydown")
        self.assertIn(".keydown(", body)
        # Existing gesture Ctrl+Z swallow and IME / form guards stay in place.
        self.assertIn("undoChord", body)
        self.assertIn("isComposing", body)

    # --- context / gesture / blank-target wiring ---------------------------

    def test_context_exposes_path_styles_and_state(self):
        self.assertIn("styles: state.edgeStyles", self.app)
        for field in ("path", "busy", "locked", "blocked", "spaceHeld"):
            self.assertIn(field, self.app)

    def test_blank_target_ignores_edge_hits_and_keeps_ports(self):
        body = function_body(self.app, "isBlankCanvasTarget")
        self.assertIn(".edge-hit", body)
        self.assertIn("[data-edge-handle]", body)
        # Existing port / subgraph right-click exclusion must be preserved.
        self.assertIn(".port-hit", body)
        self.assertIn(".subgraph-port", body)

    # --- history: page-only styles ride the existing whole-graph snapshot --

    def test_undo_snapshot_passes_edge_styles(self):
        body = function_body(self.app, "undoSnapshot")
        self.assertIn("edgeStyles", body)

    def test_undo_history_restores_edge_styles(self):
        body = function_body(self.app, "undoHistory")
        self.assertIn("edgeStyles", body)

    # --- style edits, reconnect and removal --------------------------------

    def test_change_style_keys_map_and_prunes(self):
        self.assertIn("changeStyle", self.app)
        self.assertIn("edgeKey(", self.app)
        self.assertIn("edgeStyles.set", self.app)
        self.assertIn("edgeStyles.delete", self.app)
        self.assertIn("pruneEdgeStyles(", self.app)
        # History is recorded through the existing whole-graph undo path; a
        # page-only style change never PUTs and never marks the model dirty.
        self.assertIn("undoSnapshot", self.app)
        self.assertIn("recordUndo", self.app)

    def test_reconnect_and_remove_reuse_existing_mutations(self):
        self.assertIn("reconnect", self.app)
        self.assertIn("planReconnect(", self.app)
        self.assertIn("removePortAt", self.app)
        # Draft promotion, serialized PUT, rollback and read-only guards reused.
        for symbol in ("promoteDraft", "restoreAfterFailedWire",
                       "withoutDrafts", "editBlocked", "isLockedView"):
            self.assertIn(symbol, self.app)

    # --- README: short Chinese edge usage note -----------------------------

    def test_readme_documents_edge_editing_and_independent_layout(self):
        # Edge selection, waypoint and line-style documentation stays.
        for phrase in ("点击连线", "折点", "折线", "曲线", "线型"):
            self.assertIn(phrase, self.readme)
        # Styles and positions now persist through the independent layout,
        # never inside the model or the ordinary save payload.
        for phrase in ("独立布局", "布局文件", "不写模型", "自动整理"):
            self.assertIn(phrase, self.readme)
        self.assertNotIn("只作用于当前页面", self.readme)
        self.assertNotIn("刷新后恢复自动走线", self.readme)
        # Right-click on a port opens the shared menu: removal is an explicit
        # guarded action there, and reconnection remains available by drag or
        # from the menu. The old immediate-removal wording must be gone.
        for phrase in ("右键", "移除连接", "改接"):
            self.assertIn(phrase, self.readme)
        self.assertNotIn("右键已有端口圆点尝试移除", self.readme)


if __name__ == "__main__":
    unittest.main()
