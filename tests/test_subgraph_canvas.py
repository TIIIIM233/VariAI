'''Entry-level contract for in-place subgraph previews and one-level release.

The pure preview/release/placement/DOM modules have their own unit tests. This
file pins the shell wiring that makes those parts one editor action: the
page-only expanded set, previewed layout, subgraph view mounts, targeted
context-menu/detail actions, the confirmation gate and the single accepted PUT.
'''

from __future__ import annotations

import re
import unittest
from html.parser import HTMLParser
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent / "src" / "vari_ai" / "app" / "static"
VOID_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
}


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


class PageStructure(HTMLParser):
    """Elements by id with nearest id ancestor; enough to verify nesting."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.records = []
        self.stack = []

    def handle_starttag(self, tag, attrs):
        attrs = {name: value if value is not None else "" for name, value in attrs}
        ancestors = [ancestor_id for _, ancestor_id, _ in self.stack if ancestor_id]
        record = {
            "tag": tag,
            "attrs": attrs,
            "parent_id": ancestors[-1] if ancestors else None,
            "ancestors": ancestors,
            "text": "",
        }
        self.records.append(record)
        if tag not in VOID_TAGS:
            self.stack.append((tag, attrs.get("id"), record))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS and self.stack and self.stack[-1][0] == tag:
            self.stack.pop()

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                return

    def handle_data(self, data):
        if self.stack:
            self.stack[-1][2]["text"] += data

    def by_id(self, element_id: str):
        for record in self.records:
            if record["attrs"].get("id") == element_id:
                return record
        raise AssertionError(f"element #{element_id} not found")


class MarkupTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = (ROOT / "index.html").read_text(encoding="utf-8")
        cls.page = PageStructure()
        cls.page.feed(cls.html)

    def test_detail_actions_are_top_level_scope_siblings_of_publish(self):
        publish = self.page.by_id("publish-subgraph")
        toggle = self.page.by_id("toggle-subgraph")
        release = self.page.by_id("release-subgraph")
        # The selected-subgraph form is hidden in #group-scope, so these must
        # live outside it as direct siblings of the publish button.
        page = self.page
        for button in (toggle, release):
            self.assertEqual(button["tag"], "button")
            self.assertEqual(button["attrs"].get("type"), "button")
            self.assertEqual(button["parent_id"], "group-scope")
            self.assertEqual(button["parent_id"], publish["parent_id"])
            self.assertNotIn("subgraph-form", button["ancestors"])
            self.assertIn("hidden", button["attrs"])
            self.assertIn("disabled", button["attrs"])
        self.assertEqual(toggle["text"].strip(), "展开子图")
        self.assertEqual(release["text"].strip(), "释放到上一级")

    def test_confirmation_uses_native_dialog_and_registers_assets(self):
        dialog = self.page.by_id("release-dialog")
        self.assertEqual(dialog["tag"], "dialog")
        self.assertEqual(dialog["parent_id"], None)
        self.assertIn("release-cancel", self.html)
        self.assertIn("release-confirm", self.html)
        links = [r["attrs"].get("href") for r in self.page.records if r["tag"] == "link"]
        self.assertIn("/subgraph-view.css", links)
        self.assertIn("/subgraph-actions.css", links)


class PreviewWiringTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")

    def test_render_and_effective_layout_wrap_positions_with_preview(self):
        app = self.app
        for name in ("redrawGraph", "effectiveLayout"):
            body = function_body(app, name)
            self.assertIn("applyPositions(", body, name)
            self.assertIn("previewLayout(", body, name)
            self.assertLess(body.index("applyPositions("), body.index("previewLayout("), name)
        options = function_body(app, "previewOptions")
        for fragment in (
            "doc: state.doc", "path: state.path", "positions: state.positions",
            "bindings: state.bindings", "scopeShapes:", "expanded: state.expandedSubgraphs",
        ):
            self.assertIn(fragment, options, fragment)
        # Preview is display-only: the draw path must not write positions/styles back.
        redraw = function_body(app, "redrawGraph")
        self.assertNotRegex(redraw, r"state\.positions\s*=")
        self.assertNotRegex(redraw, r"state\.edgeStyles\s*=")
        self.assertIn("previewScopeTables", app)

    def test_expanded_set_is_page_only_and_cleared_on_load(self):
        app = self.app
        self.assertIn("expandedSubgraphs: new Set()", app)
        load = function_body(app, "load")
        self.assertIn("state.expandedSubgraphs = new Set()", load)
        self.assertIn("state.positions = new Map()", load)
        # Saving never reads or writes the page-only expanded set or a preview
        # layout: they stay out of the model and independent layout sidecar.
        self.assertNotIn("expanded_subgraphs", app)
        save = function_body(app, "saveModel")
        self.assertNotIn("expandedSubgraphs", save)
        self.assertNotIn("previewLayout", save)
        self.assertNotIn("effectiveLayout", save)

    def test_toggle_preview_redraws_only_and_reveals_the_card(self):
        app = self.app
        wrapper = function_body(app, "setPreviewExpanded")
        self.assertIn("computePreviewExpanded(", wrapper)
        self.assertIn("state.expandedSubgraphs =", wrapper)
        self.assertIn("redrawGraph()", wrapper)
        self.assertIn("revealGraphGroupIfClipped", wrapper)
        self.assertIn("renderSubgraphActions()", wrapper)
        self.assertNotRegex(wrapper, r"(?<!redraw)render\(\)")
        for forbidden in (
            "putModel", "recordUndo", "state.dirty", "fetchJson", "withoutDrafts",
            "state.doc =", "state.positions =", "state.history =",
        ):
            self.assertNotIn(forbidden, wrapper, forbidden)
        request = function_body(app, "requestSubgraphPreview")
        self.assertIn("documentBusy()", request)
        self.assertIn("anyDialogOpen()", request)
        self.assertIn("canvasGestureActive()", request)
        self.assertIn("setPreviewExpanded([...state.path, name], mode, restoreFocus)", request)
        self.assertNotIn("state.frame = null", request)
        self.assertNotIn("state.view =", request)
        reveal = function_body(app, "revealGraphGroupIfClipped")
        for fragment in ("getBoundingClientRect", "scrollLeft", "scrollTop"):
            self.assertIn(fragment, reveal, fragment)
        self.assertNotIn("scrollIntoView", reveal)

    def test_every_subgraph_mounts_the_view_before_its_ports(self):
        module = function_body(self.app, "moduleNode")
        mount = module.index("appendSubgraphView(group, module")
        ports = module.index("subgraphPorts(module)")
        self.assertEqual(module.count("appendSubgraphView("), 1)
        self.assertGreater(mount, module.index('class: "node-box"'))
        self.assertGreater(mount, module.index('class: "node-upgrade-hint"'))
        self.assertLess(mount, ports)
        call = module[mount:ports]
        self.assertIn("onToggle", call)
        self.assertIn("module.name", call)
        self.assertIn('"toggle"', call)
        # All subgraphs get the view, not only those with a preview.
        self.assertNotIn("module.preview", module)
        excluded = function_body(self.app, "isPointerDragExcluded")
        self.assertIn(".sg-toggle", excluded)

    def test_context_exposes_expanded_set_and_release_reason(self):
        app = self.app
        ctx = function_body(app, "context")
        self.assertIn("expandedSubgraphs: state.expandedSubgraphs", ctx)
        self.assertIn("releaseReason:", ctx)
        self.assertIn("releaseReasonFor(", ctx)
        reason = function_body(app, "releaseReasonFor")
        self.assertIn("releaseBlockReason(state.doc, state.path, name", reason)
        self.assertIn("bindings: state.bindings", reason)
        self.assertIn("drafts: state.drafts", reason)

    def test_menu_actions_act_only_on_the_named_target(self):
        act = function_body(self.app, "act")
        for case in ("toggle-subgraph", "expand-subtree", "release-subgraph"):
            self.assertIn('case "' + case + '":', act, case)
        start = act.index('case "toggle-subgraph":')
        end = act.index('case "align":')
        block = act[start:end]
        self.assertIn("typeof data === 'string'", block.replace('"', "'"))
        self.assertIn("requestSubgraphPreview(name, previewMode)", block)
        self.assertIn('"all"', block)
        self.assertIn('"toggle"', block)
        self.assertIn("releaseSubgraph(name)", block)
        self.assertNotIn("selectedSubgraph()", block)
        self.assertNotIn("state.selection", block)
        self.assertIn("documentBusy()", block)
        # The menu receives data as the target name string for all three actions.

    def test_detail_buttons_render_and_null_guard_for_old_cached_html(self):
        app = self.app
        render = function_body(app, "renderSubgraphActions")
        self.assertIn("selectedSubgraph()", render)
        self.assertIn("if (els.toggleSubgraph) {", render)
        self.assertIn("if (els.releaseSubgraph) {", render)
        self.assertIn(".hidden =", render)
        self.assertIn(".disabled =", render)
        self.assertIn("展开子图", render)
        self.assertIn("收起子图", render)
        self.assertIn("释放到上一级", render)
        self.assertIn("releaseReasonFor(name)", render)
        self.assertIn("documentBusy()", render)
        self.assertIn("busyMessage()", render)
        # Dialog and pointer ownership are transient; they are checked when
        # an action executes. Painting them into disabled state can strand the
        # buttons after a dialog closes without another repaint.
        for transient in (
            "anyDialogOpen()", "canvasGestureActive()", "paletteBodyPress",
            "state.releasePending",
        ):
            self.assertNotIn(transient, render, transient)
        self.assertIn("renderSubgraphActions()", function_body(app, "renderInspector"))
        self.assertIn("renderSubgraphActions()", function_body(app, "renderBusy"))
        self.assertRegex(app, r"if \(els\.toggleSubgraph\) \{\n\s*els\.toggleSubgraph\.addEventListener\(\"click\"")
        self.assertRegex(app, r"if \(els\.releaseSubgraph\) \{\n\s*els\.releaseSubgraph\.addEventListener\(\"click\"")
        toggle_click = function_body(app, "onToggleSubgraphButton")
        self.assertIn("selectedSubgraph()", toggle_click)
        self.assertIn('requestSubgraphPreview(selected.name, "toggle")', toggle_click)
        release_click = function_body(app, "onReleaseSubgraphButton")
        self.assertIn("selectedSubgraph()", release_click)
        self.assertIn("releaseSubgraph(selected.name)", release_click)

    def test_keyboard_toggle_refocuses_the_same_replacement_toggle(self):
        app = self.app
        module = function_body(app, "moduleNode")
        mount = module.index("appendSubgraphView(group, module")
        callback = module[mount:module.index("for (const hotspot of subgraphPorts(module))", mount)]
        self.assertIn('event.type === "keydown"', callback)
        self.assertIn('requestSubgraphPreview(module.name, "toggle",', callback)
        # Detail and context-menu activations keep the default: only the
        # toggle's own keyboard activation refocuses its replacement.
        toggle_click = function_body(app, "onToggleSubgraphButton")
        self.assertNotIn("restoreFocus", toggle_click)
        self.assertNotIn("restoreFocus", function_body(app, "act"))
        request = function_body(app, "requestSubgraphPreview")
        self.assertRegex(app, r"function requestSubgraphPreview\(name, mode, restoreFocus = false\) \{")
        self.assertIn("setPreviewExpanded([...state.path, name], mode, restoreFocus)", request)
        wrapper = function_body(app, "setPreviewExpanded")
        self.assertRegex(app, r"function setPreviewExpanded\(fullPath, mode, restoreFocus = false\) \{")
        redraw_at = wrapper.index("redrawGraph()")
        reveal_at = wrapper.index("revealGraphGroupIfClipped(group)")
        restore_at = wrapper.index("if (restoreFocus)")
        self.assertLess(redraw_at, reveal_at)
        self.assertLess(reveal_at, restore_at)
        self.assertIn("restoreSubgraphToggleFocus(scopePath, name)", wrapper[restore_at:])
        # Focus is limited to the same scope and name, and never scrolls.
        helper = function_body(app, "restoreSubgraphToggleFocus")
        self.assertIn("samePath(scopePath, state.path)", helper)
        self.assertIn(".node.subgraph", helper)
        self.assertIn(".sg-toggle", helper)
        self.assertIn("focus({ preventScroll: true })", helper)
        self.assertIn("document.activeElement === toggle", helper)

    def test_transient_blockers_are_checked_at_action_time_not_painted(self):
        app = self.app
        render = function_body(app, "renderSubgraphActions")
        self.assertIn("const viewBlocked = documentBusy();", render)
        self.assertIn("const viewReason = busyMessage();", render)
        self.assertIn("els.toggleSubgraph.disabled = !visible || viewBlocked;", render)
        self.assertIn("els.releaseSubgraph.disabled = !visible || viewBlocked || Boolean(reason);", render)
        for action in ("requestSubgraphPreview", "releaseSubgraph"):
            body = function_body(app, action)
            for guard in ("anyDialogOpen()", "canvasGestureActive()", "paletteBodyPress", "documentBusy()"):
                self.assertIn(guard, body, action + " " + guard)
        self.assertIn("state.releasePending", function_body(app, "releaseSubgraph"))
        self.assertIn("state.releasePending", function_body(app, "requestSubgraphPreview"))
        keys = function_body(app, "onGlobalKeydown")
        self.assertIn("publishDialogOpen()", keys)
        self.assertIn("if (event.defaultPrevented || state.wireDrag) {", keys)

    def test_release_dialog_is_an_open_dialog_for_every_guard(self):
        app = self.app
        any_dialog = function_body(app, "anyDialogOpen")
        self.assertIn("releaseDialogOpen()", any_dialog)
        dialog = function_body(app, "releaseDialogOpen")
        self.assertIn("els.releaseDialog && els.releaseDialog.open", dialog)
        self.assertIn("releaseDialogOpen()", function_body(app, "onGlobalKeydown"))
        self.assertIn("releaseDialogOpen()", function_body(app, "openComponentDialog"))


class ReleaseWiringTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")
        cls.release = function_body(cls.app, "releaseSubgraph")

    def test_imports_and_button_edits_commit_only_after_acceptance(self):
        app = self.app
        for import_line in (
            'from "./subgraph-preview.mjs"',
            'from "./subgraph-view.mjs"',
            'from "./subgraph-actions.mjs"',
            'from "./subgraph-release.mjs"',
            'from "./subgraph-placement.mjs"',
        ):
            self.assertIn(import_line, app, import_line)
        for symbol in ("previewLayout", "appendSubgraphView", "confirmRelease", "releaseBlockReason", "planReleaseSubgraph", "releasePlacement"):
            self.assertIn(symbol, app, symbol)
        body = self.release
        self.assertIn('putModel(() => withoutDrafts(plan.doc, state.drafts), "release")', body)
        self.assertEqual(body.count("putModel("), 1)
        accepted = body.index("if (!accepted(payload))" )
        committed_doc = body.index("state.doc = withDrafts(payload.doc, state.doc)")
        committed_positions = body.index("state.positions = new Map(placement.positions)")
        committed_styles = body.index("state.edgeStyles = new Map(placement.edgeStyles)")
        self.assertLess(accepted, committed_doc)
        self.assertLess(committed_doc, committed_positions)
        self.assertLess(committed_doc, committed_styles)
        self.assertIn("adoptShapes(payload)", body)
        self.assertIn("state.docVersion += 1", body)
        self.assertLess(body.index("adoptShapes(payload)"), committed_doc)

    def test_plan_confirm_recheck_placement_and_version_race_guards(self):
        body = self.release
        options = "planReleaseSubgraph(state.doc, path, target, { bindings: state.bindings, drafts: state.drafts })"
        self.assertEqual(body.count(options), 2)
        self.assertIn("confirmRelease({ name: target, plan })", body)
        confirm = body.index("await confirmRelease({ name: target, plan })")
        cancel_guard = body.index("if (!confirmed) return false;")
        self.assertLess(confirm, cancel_guard)
        # Nothing is committed before the explicit confirmation.
        for commit in ("state.doc = withDrafts", "state.positions =", "state.edgeStyles =", "state.expandedSubgraphs =", "recordUndo("):
            self.assertGreater(body.index(commit), cancel_guard, commit)
        placement = body.index("releasePlacement(plan, {")
        put = body.index("putModel(")
        self.assertGreater(placement, cancel_guard)
        self.assertLess(placement, put)
        call = body[placement:body.index("})", placement)]
        for fragment in (
            "doc: state.doc", "path,", "name: target", "positions: state.positions",
            "edgeStyles: state.edgeStyles", "bindings: state.bindings", "scopeShapes:",
        ):
            self.assertIn(fragment, body[placement:placement + 700], fragment)
        # Version, epoch and exact scope are rechecked after the awaited dialog
        # and again after the PUT reply before any local commit.
        self.assertGreaterEqual(body.count("state.docVersion !== version"), 2)
        self.assertGreaterEqual(body.count("state.history.epoch !== undoEpoch"), 2)
        self.assertGreaterEqual(body.count("samePath(state.path, path)"), 2)
        self.assertGreaterEqual(body.count("releaseReasonFor(target)"), 2)
        self.assertIn("const version = state.docVersion;", body)
        self.assertIn("const undoEpoch = state.history.epoch;", body)
        self.assertIn("const path = [...state.path];", body)
        self.assertIn("const undoBefore = undoSnapshot();", body)
        self.assertIn("renderErrors([issue(", body)
        self.assertIn("return false;", body)

    def test_success_clears_preview_selects_moved_items_and_records_one_undo(self):
        body = self.release
        cleared = body.index("state.expandedSubgraphs =")
        selection = body.index("setSelection(normalizeSelection(plan.items), \"action\")")
        undo = body.index('recordUndo("释放子图", undoBefore, path, undoEpoch)')
        self.assertIn("computePreviewExpanded(", body)
        self.assertIn('"close"', body[cleared:selection])
        committed_styles = body.index("state.edgeStyles = new Map(placement.edgeStyles)")
        layout_status = body.index("renderLayoutStatus()")
        self.assertLess(cleared, selection)
        self.assertLess(selection, undo)
        self.assertLess(committed_styles, layout_status)
        self.assertLess(layout_status, selection)
        self.assertEqual(body.count('recordUndo("释放子图"'), 1)
        # Unrelated drafts survive by merging the server reply over the local doc.
        self.assertIn("withDrafts(payload.doc, state.doc)", body)
        self.assertNotRegex(body, r"state\.doc = payload\.doc")
        self.assertNotRegex(body, r"state\.drafts\s*=")
        self.assertNotIn("state.bindings =", body)

    def test_release_flight_locks_navigation_and_rechecks_busy_after_confirm(self):
        app = self.app
        body = self.release
        confirm = body.index("if (!confirmed) return false;")
        busy_recheck = body.index("if (documentBusy()) {", confirm)
        placement = body.index("releasePlacement(plan, {")
        pending_set = body.index("state.releasePending = true;")
        put = body.index("putModel(")
        self.assertLess(confirm, busy_recheck)
        self.assertLess(busy_recheck, placement)
        self.assertLess(placement, pending_set)
        self.assertLess(pending_set, put)
        # The lock covers the whole accepted reply through adoption, selection
        # and undo; it is always cleared in finally, including on failure.
        finally_at = body.index("} finally {", put)
        tail = body[finally_at:]
        self.assertIn("state.releasePending = false", tail)
        self.assertIn("renderSubgraphActions()", tail)
        # Entering by double-click, breadcrumb, Esc and locate jumps must not
        # move state.path while the release reply is on its way back.
        for name in ("enterSubgraph", "exitScope", "goToDepth", "locateCanvasItem", "applyErrorJump"):
            self.assertIn("state.releasePending", function_body(app, name), name)
        keys = function_body(app, "onGlobalKeydown")
        escape = keys.index("if (state.releasePending)")
        self.assertIn('event.key === "Escape"', keys[escape - 120:escape + 120])
        self.assertIn("state.releasePending", function_body(app, "saveModel"))
        for name in ("selectSubgraph", "selectModule", "selectVariable"):
            self.assertIn("state.releasePending", function_body(app, name), name)
        # Canvas tools, context blockers, zoom/search/minimap navigation wait too.
        self.assertIn("state.releasePending", function_body(app, "context"))
        act = function_body(app, "act")
        self.assertIn("const blocked = anyDialogOpen() || canvasGestureActive() || paletteBodyPress || state.releasePending", act)
        self.assertIn("state.releasePending", function_body(app, "requestSubgraphPreview"))
        for name in ("zoomAtClient", "onCanvasWheel", "resetZoom", "fitZoom", "onCanvasSearchShortcut", "startPan", "startMarquee"):
            self.assertIn("state.releasePending", function_body(app, name), name)
        for control in ("graphSearch", "minimapToggle"):
            self.assertRegex(
                app,
                r"if \(els\." + control + r"\) \{\n\s*els\." + control
                + r"\.addEventListener\(\"click\", \(\) => \{\n\s*if \(state\.releasePending\) \{\n\s*return;",
            )


if __name__ == "__main__":
    unittest.main()
