"""Entry wiring for the four-stage canvas tools (task 177)."""

from __future__ import annotations

import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent / "src" / "vari_ai" / "app" / "static"


def function_body(source: str, name: str) -> str:
    match = re.search(
        r"function " + re.escape(name) + r"\([^)]*\) \{(.*?)\n\}",
        source,
        re.S,
    )
    if match is None:
        raise AssertionError(f"function {name} not found")
    return match.group(1)


class CanvasToolsEntryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")

    def body(self, name: str) -> str:
        return function_body(self.app, name)

    def test_imports_factories_and_read_only_context(self) -> None:
        for module, factory in (
            ("alignment.mjs", "createAlignment(api)"),
            ("wire-hints.mjs", "createWireHints(api)"),
            ("flow-lens.mjs", "createFlowLens(api)"),
            ("graph-nav.mjs", "createGraphNav(api)"),
            ("canvas-menu.mjs", "createCanvasMenu(api)"),
        ):
            self.assertIn('from "./' + module + '"', self.app, module)
            self.assertIn(factory, self.app, factory)
        self.assertLess(self.app.index("createCanvasMenu(api)"), self.app.index("load().catch"))
        self.assertLess(self.app.index("createWireHints(api)"), self.app.index("const edgeEditor = createEdgeEditor"))
        start = self.app.index("const edgeEditor = createEdgeEditor")
        self.assertIn("hints: wireHints", self.app[start:start + 1000])
        ctx = self.body("context")
        self.assertNotIn("layoutScope(", ctx)
        self.assertNotIn("effectiveLayout(", ctx)
        for fragment in (
            "lastScopeLayout", "state.doc", "state.path", "state.selection",
            "state.positions", "state.edgeStyles", "state.drafts", "state.bindings",
            "currentScopeShapes()", "state.view", "edgeEditor.selected()",
            "documentBusy()", "isLockedView()", "state.clipboard",
            "canvasGestureActive()", "anyDialogOpen()",
        ):
            self.assertIn(fragment, ctx, fragment)
        for key in (
            "doc:", "path:", "layout:", "selection:", "positions:", "edgeStyles:",
            "drafts:", "bindings:", "shapes:", "view:", "selectedEdge:", "busy:",
            "locked:", "blocked:", "canPaste:",
        ):
            self.assertIn(key, ctx, key)
        api_start = self.app.index("const api = {")
        api_object = self.app[api_start:api_start + 320]
        for key in ("svg", "canvas: els.canvas", "context", "point", "notify", "act"):
            self.assertIn(key, api_object, key)

    def test_wire_hints_follow_drag_and_scope_switch(self) -> None:
        move = self.body("onWireDragMove")
        for fragment in (
            "wireHints.show(", "side: \"new\"", "edge: null",
            "variable: state.wireDrag.name", "clientX: event.clientX",
            "clientY: event.clientY",
        ):
            self.assertIn(fragment, move, fragment)
        self.assertIn("wireHints.clear()", self.body("cancelWireDrag"))
        for name in ("enterSubgraph", "exitScope", "goToDepth"):
            scope = self.body(name)
            for fragment in ("wireHints.clear()", "alignment.clear()", "canvasMenu.close()", "graphNav.close()"):
                self.assertIn(fragment, scope, name + ": " + fragment)

    def test_redraw_and_error_renders_reach_every_overlay(self) -> None:
        redraw = self.body("redrawGraph")
        for fragment in (
            "drawGraph(layout)", "applyGraphSelection()", "flowLens.render()",
            "graphNav.render()", "canvasMenu.render()",
        ):
            self.assertIn(fragment, redraw, fragment)
        self.assertLess(redraw.index("drawGraph(layout)"), redraw.index("flowLens.render()"))
        self.assertLess(redraw.index("applyGraphSelection()"), redraw.index("flowLens.render()"))
        self.assertIn("flowLens.errors(errors)", self.body("renderErrors"))
        self.assertIn("canvasMenu.render()", self.body("renderBusy"))

    def test_view_changed_covers_frame_scroll_and_panel_resize(self) -> None:
        self.assertIn("viewChanged()", self.body("setFrameView"))
        changed = self.body("viewChanged")
        for fragment in ("edgeEditor.viewChanged()", "flowLens.viewChanged()", "graphNav.viewChanged()"):
            self.assertIn(fragment, changed, fragment)
        self.assertIn('els.canvas.addEventListener("scroll", viewChanged', self.app)
        self.assertIn('window.addEventListener("resize", viewChanged', self.app)
        observer = self.app.index("new ResizeObserver")
        self.assertIn("viewChanged()", self.app[observer:observer + 220])
        self.assertEqual(self.app.count("passive: false"), 1)

    def test_port_menu_and_lock_hint_replace_direct_removal(self) -> None:
        hotspot = self.body("portHotspot")
        self.assertIn("右键打开菜单，选择移除连接", hotspot)
        self.assertNotIn("右键移除", hotspot)
        self.assertIn("canvasMenu.openPort(event", hotspot)
        self.assertNotIn("removePortAt", hotspot)
        self.assertIn("isLockedView()", hotspot)
        self.assertIn("当前为锁定的版本视图，端口只读", hotspot)
        edge_remove = self.body("edgeRemove")
        self.assertIn('act("remove-portNB"' if False else 'act("remove-port"', edge_remove)
        self.assertIn('act("remove-port"', edge_remove)
        self.assertIn("removePortAt(port)", self.app)
        self.assertIn("showSubgraphPortHint(hit)", self.body("onGraphContextMenu"))
        self.assertIn("进入子图", self.body("showSubgraphPortHint"))

    def test_act_dispatches_real_actions(self) -> None:
        act = self.body("act")
        for action in (
            "select", "locate", "enter", "center", "fit", "zoom-reset", "arrange",
            "copy", "paste", "delete", "details", "group", "undo", "redo",
            "connect", "remove-port", "align", "trace", "search", "minimap",
        ):
            self.assertIn(f'"{action}":', act, action)
        for fragment in (
            "setSelection([], \"action\")",
            "copySelectionKey()",
            "pasteClipboardAt()",
            "deleteSelected()",
            "setDetailsOpen(true)",
            "groupSelection()",
            "undoHistory()",
            "redoHistory()",
            "removePortAt(port)",
            "connectSelectedVariable(port)",
            "fitZoom()",
            "resetZoom()",
            "arrangeScope()",
            "enterSubgraph(name)",
            "alignment.arrange(mode)",
            "undoSnapshot()",
            'recordUndo("对齐"',
            "state.positions = nextPositions",
            "documentBusy()",
            "isLockedView()",
            "canvasGestureActive()",
            "anyDialogOpen()",
        ):
            self.assertIn(fragment, act, fragment)
        self.assertNotIn("toggleDetails", act)

    def test_locate_and_center_keep_target_visible(self) -> None:
        act = self.body("act")
        locate_case = act[act.index('case "locate":'):act.index('case "enter":')]
        self.assertIn("locateCanvasItem(data)", locate_case)
        center = act[act.index('case "center":'):act.index('case "fit":')]
        for fragment in (
            "settleViewAnchor(",
            "els.canvas.getBoundingClientRect()",
            "els.canvas.clientWidth / 2",
            "els.canvas.clientHeight / 2",
            "viewChanged()",
        ):
            self.assertIn(fragment, center, fragment)
        self.assertNotIn("setSelection", center)
        self.assertNotIn("putModel", center)
        locate = self.body("locateCanvasItem")
        for fragment in (
            "visibleVariables(",
            "getScope(",
            "isSubgraph(",
            "setSelection([resolved]",
            "setDetailsOpen(true)",
            "layoutEntryFor(",
            "settleViewAnchor(",
            "state.path =",
            "state.frame = null",
            "scrollLeft = 0",
            "scrollTop = 0",
            "lastScopeLayout",
            "viewChanged()",
        ):
            self.assertIn(fragment, locate, fragment)
        self.assertNotIn("searchPath", locate)
        self.assertNotIn("slice(0, -1)", locate)
        self.assertIn("visibleVariables(state.doc, targetPath)", locate)
        self.assertIn("Object.hasOwn(visible, item.name)", locate)
        self.assertNotIn("declaresVariable", locate)

    def test_drag_snap_and_arrow_nudge_share_one_history_step(self) -> None:
        sync = self.body("syncPointerDrag")
        for fragment in (
            "alignment.snap(",
            "layout: drag.startLayout",
            "items: drag.items",
            "altKey",
            "withMovedItems(",
            'drag.kind === "copy"',
        ):
            self.assertIn(fragment, sync, fragment)
        end = self.body("onPointerDragEnd")
        for fragment in (
            "alignment.snap(",
            "layout: drag.startLayout",
            "items: drag.items",
            "altKey",
            "withMovedItems(",
            "alignment.clear()",
        ):
            self.assertIn(fragment, end, fragment)
        self.assertIn("alignment.clear()", self.body("cancelPointerDrag"))
        arrow = self.body("onCanvasArrowKey")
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
        ):
            self.assertIn(fragment, arrow, fragment)
        self.assertIn('window.addEventListener("keydown", onCanvasArrowKey)', self.app)
        self.assertNotIn("putModel", arrow)

    def test_search_shortcut_respects_inputs_modals_and_gestures(self) -> None:
        handler = self.body("onCanvasSearchShortcut")
        for fragment in (
            "event.isComposing",
            "event.keyCode === 229",
            "ctrlKey",
            "metaKey",
            "event.key.toLowerCase()",
            'keyName !== "f"',
            "isFormControl(event.target)",
            "anyDialogOpen()",
            "canvasGestureActive()",
            "dialog[open]",
            "graphNav.search()",
            "event.preventDefault()",
        ):
            self.assertIn(fragment, handler, fragment)
        self.assertLess(handler.index("isFormControl(event.target)"), handler.index("event.preventDefault()"))
        self.assertLess(handler.index("anyDialogOpen()"), handler.index("event.preventDefault()"))
        self.assertIn('window.addEventListener("keydown", onCanvasSearchShortcut)', self.app)

    def test_toolbar_buttons_and_escape_close_overlays_first(self) -> None:
        for bid, field in (("trace-toggle", "traceToggle"), ("graph-search", "graphSearch"), ("minimap-toggle", "minimapToggle")):
            self.assertIn(f'{field}: document.getElementById("{bid}")', self.app)
        self.assertIn('els.traceToggle.addEventListener("click"', self.app)
        self.assertIn("flowLens.toggle()", self.app)
        self.assertIn('els.graphSearch.addEventListener("click"', self.app)
        self.assertIn('els.minimapToggle.addEventListener("click"', self.app)
        self.assertIn("graphNav.search()", self.app)
        self.assertIn("graphNav.toggleMap()", self.app)
        dismiss = self.body("dismissCanvasOverlays")
        for fragment in (
            "canvasMenu.close()",
            "graphSearchPanelOpen()",
            "graphNav.close()",
            "alignment.clear()",
            "event.preventDefault()",
        ):
            self.assertIn(fragment, dismiss, fragment)
        keys = self.body("onGlobalKeydown")
        self.assertIn("dismissCanvasOverlays(event)", keys)
        self.assertLess(keys.index("dismissCanvasOverlays(event)"), keys.index("edgeEditor.keydown"))
        self.assertLess(keys.index("dismissCanvasOverlays(event)"), keys.index('setSelection([], "escape")'))


if __name__ == "__main__":
    unittest.main()


