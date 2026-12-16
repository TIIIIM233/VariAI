'''Entry-level contract for in-place subgraph previews and one-level release.

The pure preview/release/placement/DOM modules have their own unit tests. This
file pins the shell wiring that makes those parts one editor action: the
page-only expanded set, previewed layout, subgraph view mounts, targeted
context-menu/detail actions, the confirmation gate and the single accepted PUT.
'''

from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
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


def function_source(source: str, name: str) -> str:
    """Return a full top-level (possibly async) function block."""
    match = re.search(
        r"(?:async )?function " + re.escape(name) + r"\([^)]*\) \{.*?\n\}",
        source,
        re.S,
    )
    if match is None:
        raise AssertionError(f"function {name} not found")
    return match.group(0)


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



class DisplacedPreviewDragRegressionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")

    def test_mouse_move_commits_visible_start_plus_delta_only_for_dragged_items(self):
        node = shutil.which("node")
        if node is None:
            self.skipTest("node is required for the displaced-drag regression")
        blocks = function_source(self.app, "moveCommitLayout")
        script = r'''import assert from "node:assert/strict";
import { withMovedItems } from __POSITIONS_URL__;
__FUNCTIONS__

const key = JSON.stringify(["module", "join"]);
const otherKey = JSON.stringify(["module", "other"]);
const closePoint = (actual, expected, message) => {
  assert.ok(actual && expected, message);
  assert.ok(Math.abs(actual.x - expected.x) < 1e-9, message + " x");
  assert.ok(Math.abs(actual.y - expected.y) < 1e-9, message + " y");
};
const join = { kind: "module", path: [], name: "join" };
const rawLayout = {
  modules: [
    { kind: "module", name: "join", x: 1008, y: 280, w: 120, h: 56 },
    { kind: "module", name: "other", x: 10, y: 10, w: 120, h: 56 },
  ],
  variables: [],
};
const visibleLayout = {
  modules: [
    { kind: "module", name: "join", x: 988.6, y: 394.1, w: 120, h: 56 },
    { kind: "module", name: "other", x: 50, y: 60, w: 120, h: 56 },
  ],
  variables: [],
};
const rawPositions = new Map([[key, { x: 1008, y: 280 }]]);
const drag = {
  kind: "move",
  startLayout: visibleLayout,
  writeLayout: rawLayout,
  startPositions: rawPositions,
  items: [join],
};
const next = withMovedItems(rawPositions, [], drag.items, moveCommitLayout(drag), -65, 110);
closePoint(next.get(key), { x: 923.6, y: 504.1 }, "visible start plus pointer delta lands at the ghost");
assert.equal(next.has(otherKey), false, "an untouched displaced item stays preview-only");
assert.equal(next.size, 1, "only the user-moved item is written");
closePoint(rawPositions.get(key), { x: 1008, y: 280 }, "drag input map is not mutated");

// An ordinary drag without preview displacement keeps its previous raw result.
const plainVisible = { modules: [{ ...rawLayout.modules[0] }], variables: [] };
const plainDrag = { ...drag, startLayout: plainVisible };
const plain = withMovedItems(new Map(), [], plainDrag.items, moveCommitLayout(plainDrag), 7, -3);
assert.deepEqual(plain.get(key), { x: 1015, y: 277 });

// A moved expanded shell persists only its visible top-left, never the card size.
const shellKey = JSON.stringify(["subgraph", "Twin"]);
const shellItem = { kind: "subgraph", path: [], name: "Twin" };
const shellVisible = {
  modules: [{ kind: "subgraph", name: "Twin", x: 40, y: 50, w: 600, h: 420 }],
  variables: [],
};
const shellDrag = {
  kind: "move",
  startLayout: shellVisible,
  writeLayout: rawLayout,
  startPositions: new Map(),
  items: [shellItem],
};
const shellNext = withMovedItems(new Map(), [], [shellItem], moveCommitLayout(shellDrag), 12, 8);
assert.deepEqual(shellNext.get(shellKey), { x: 52, y: 58 });
assert.deepEqual(Object.keys(shellNext.get(shellKey)), ["x", "y"]);
console.log(JSON.stringify({ ok: true }));
'''
        script = script.replace("__POSITIONS_URL__", json.dumps((ROOT / "positions.mjs").resolve().as_uri()))
        script = script.replace("__FUNCTIONS__", blocks)
        with tempfile.TemporaryDirectory() as tmp:
            harness = Path(tmp) / "displaced_drag_regression.mjs"
            harness.write_text(script, encoding="utf-8")
            proc = subprocess.run(
                [node, str(harness)], capture_output=True, text=True,
                encoding="utf-8", timeout=60,
            )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
        self.assertIn('"ok":true', proc.stdout)

    def test_drag_wiring_uses_visible_layout_while_nudge_and_copy_stay_raw(self):
        app = self.app
        for name in ("syncPointerDrag", "onPointerDragEnd"):
            body = function_body(app, name)
            self.assertIn("moveCommitLayout(drag)", body, name)
            call = body.index("withMovedItems(")
            self.assertLess(
                call,
                body.index("moveCommitLayout(drag)", call),
                name + " must pass the visible start layout into withMovedItems",
            )
            call_block = body[call:body.index(");", call) + 2]
            self.assertNotIn("drag.writeLayout", call_block, name)
            self.assertNotIn("state.doc =", body, name)
            self.assertNotIn("putModel", body, name)
        nudge = function_body(app, "onCanvasArrowKey")
        self.assertIn("state.previewRawLayout = true", nudge)
        self.assertIn("alignment.nudge(", nudge)
        self.assertNotIn("moveCommitLayout", nudge)
        copy = function_body(app, "finishCopyDrag")
        self.assertIn("drag.writeLayout || drag.startLayout", copy)
        self.assertNotIn("moveCommitLayout", copy)


class StaleExpandedPreviewRegressionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")

    def test_stale_full_paths_are_dropped_while_live_expansions_survive(self):
        node = shutil.which("node")
        if node is None:
            self.skipTest("node is required for the stale-expansion regression")
        blocks = function_source(self.app, "liveExpandedSubgraphs")
        script = r'''import assert from "node:assert/strict";
import { isSubgraph } from __DOC_URL__;
__FUNCTIONS__

const keep = { variables: {}, modules: {} };
const child = { variables: {}, modules: {} };
const plain = { op: "add", inputs: {}, outputs: {} };
const noTwin = { variables: {}, modules: { Keep: keep } };
const withTwin = {
  variables: {},
  modules: {
    Twin: { variables: {}, modules: { Child: child } },
    Keep: keep,
    Plain: plain,
  },
};
const expanded = new Set([
  JSON.stringify(["Twin"]),
  JSON.stringify(["Keep"]),
  JSON.stringify(["Twin", "Child"]),
  JSON.stringify(["Keep", "Missing"]),
  JSON.stringify(["Ghost", "Child"]),
  JSON.stringify(["Plain"]),
  "not-json",
]);
const snapshot = [...expanded];
const pruned = liveExpandedSubgraphs(noTwin, expanded);
assert.deepEqual([...pruned], [JSON.stringify(["Keep"])]);
assert.deepEqual([...expanded], snapshot, "the page Set input is not mutated");
assert.notEqual(pruned, expanded);
// Recreating Twin after its stale key was dropped does not resurrect the expansion.
const recreated = liveExpandedSubgraphs(withTwin, pruned);
assert.deepEqual([...recreated], [JSON.stringify(["Keep"])]);
assert.equal(recreated, pruned, "no allocation when every remaining path is live");
const stable = new Set([JSON.stringify(["Keep"])]);
assert.equal(liveExpandedSubgraphs(noTwin, stable), stable);
const liveNested = new Set([JSON.stringify(["Twin"]), JSON.stringify(["Twin", "Child"])]);
assert.equal(liveExpandedSubgraphs(withTwin, liveNested), liveNested);
assert.equal(liveExpandedSubgraphs(withTwin, new Set([JSON.stringify(["Twin", "Missing"])])).size, 0);
assert.equal(liveExpandedSubgraphs(withTwin, new Set([JSON.stringify(["Plain"])])).size, 0,
  "a plain module is not a subgraph scope");
console.log(JSON.stringify({ ok: true }));
'''
        script = script.replace("__DOC_URL__", json.dumps((ROOT / "doc.mjs").resolve().as_uri()))
        script = script.replace("__FUNCTIONS__", blocks)
        with tempfile.TemporaryDirectory() as tmp:
            harness = Path(tmp) / "stale_expansion_regression.mjs"
            harness.write_text(script, encoding="utf-8")
            proc = subprocess.run(
                [node, str(harness)], capture_output=True, text=True,
                encoding="utf-8", timeout=60,
            )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
        self.assertIn('"ok":true', proc.stdout)

    def test_render_and_redraw_prune_before_preview_and_pointer_moves_do_not(self):
        app = self.app
        render = function_body(app, "render")
        redraw = function_body(app, "redrawGraph")
        self.assertIn("pruneExpandedSubgraphs()", render)
        self.assertIn("pruneExpandedSubgraphs()", redraw)
        self.assertLess(render.index("pruneExpandedSubgraphs()"), render.index("renderInspector()"))
        self.assertLess(redraw.index("pruneExpandedSubgraphs()"), redraw.index("previewLayout("))
        helper = function_body(app, "pruneExpandedSubgraphs")
        self.assertIn("liveExpandedSubgraphs(state.doc, state.expandedSubgraphs)", helper)
        self.assertIn("state.expandedSubgraphs = live", helper)
        for name in ("syncPointerDrag", "onPointerDragMove", "onPointerDragEnd"):
            self.assertNotIn("pruneExpandedSubgraphs", function_body(app, name), name)


class ReleaseOriginHintWiringRegressionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = (ROOT / "app.mjs").read_text(encoding="utf-8")

    def test_release_migrates_hints_before_put_and_only_commits_on_adoption(self):
        node = shutil.which("node")
        if node is None:
            self.skipTest("node is required for the release origin-hint regression")
        blocks = function_source(self.app, "releaseSubgraph")
        script = r'''import assert from "node:assert/strict";
import { emptyDoc, addVariable, addModule, addSubgraph } from __DOC_URL__;
import { releaseBlockReason, planReleaseSubgraph, releaseOriginHints } from __RELEASE_URL__;
import { releasePlacement } from __PLACEMENT_URL__;
import { originKey } from __SUBGRAPH_URL__;
import { setPreviewExpanded as computePreviewExpanded } from __PREVIEW_URL__;
import { captureSnapshot, restoreSnapshot, sameSnapshot } from __HISTORY_URL__;
__FUNCTIONS__

const local = { a: 1 };
const target = { kind: "module", path: [], name: "join" };
function hint(id) {
  return {
    moduleId: "module-" + id,
    moduleName: "Name-" + id,
    version: 1,
    definitionDigest: "digest-" + id,
  };
}
function makeDoc(parent) {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  if (parent.length > 0) addSubgraph(doc, [], parent[0]);
  addSubgraph(doc, parent, "Block");
  addVariable(doc, [...parent, "Block"], "v", { dtype: "float32" });
  addModule(doc, [...parent, "Block"], "leaf", "add", ["x", "v"], ["y"], {});
  addSubgraph(doc, [...parent, "Block"], "inner");
  addModule(doc, [...parent, "Block", "inner"], "movedLeaf", "add", ["x"], ["y"], {});
  addSubgraph(doc, [...parent, "Block", "inner"], "deep");
  addModule(doc, [...parent, "Block", "inner", "deep"], "deepLeaf", "add", ["x"], ["y"], {});
  addSubgraph(doc, parent, "inner");
  addModule(doc, [...parent, "inner"], "existingLeaf", "add", ["x"], ["y"], {});
  addSubgraph(doc, [...parent, "inner"], "existingChild");
  addModule(doc, [...parent, "inner", "existingChild"], "existingChildLeaf", "add", ["x"], ["y"], {});
  addSubgraph(doc, parent, "keep");
  addModule(doc, [...parent, "keep"], "keepLeaf", "add", ["x"], ["y"], {});
  return doc;
}
function makeHints(parent) {
  return new Map([
    [originKey(parent, "Block"), hint("shell")],
    [originKey([...parent, "Block"], "inner"), hint("inner")],
    [originKey([...parent, "Block", "inner"], "deep"), hint("deep")],
    [originKey([...parent, "Block"], "leaf"), hint("leaf")],
    [originKey([...parent, "Block", "inner"], "missing"), hint("missing")],
    [originKey(parent, "inner"), hint("existing")],
    [originKey([...parent, "inner"], "existingChild"), hint("existingChild")],
    [originKey(parent, "keep"), hint("keep")],
  ]);
}
function oldHintKeys(parent) {
  return [
    originKey(parent, "Block"),
    originKey([...parent, "Block"], "inner"),
    originKey([...parent, "Block", "inner"], "deep"),
    originKey([...parent, "Block"], "leaf"),
    originKey([...parent, "Block", "inner"], "missing"),
  ];
}
function hintsSnapshot(hints) {
  return JSON.stringify([...hints.entries()]);
}
function sameHints(left, right) {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (JSON.stringify(value) !== JSON.stringify(right.get(key))) return false;
  }
  return true;
}

let confirmAnswer = true;
let rejectPut = false;
let staleOnPut = false;
let busy = false;
let paletteBodyPress = false;
let putCalls = [];
let confirmCalls = 0;
let errorBatches = [];
let undoRecords = [];
let selections = [];
let adopted = 0;
let layoutStatusCalls = 0;
let state;
function reset(parent, options = {}) {
  confirmAnswer = options.confirm !== false;
  rejectPut = options.reject === true;
  staleOnPut = options.stale === true;
  busy = false;
  paletteBodyPress = false;
  putCalls = [];
  confirmCalls = 0;
  errorBatches = [];
  undoRecords = [];
  selections = [];
  adopted = 0;
  layoutStatusCalls = 0;
  state = {
    doc: makeDoc(parent),
    drafts: new Set(),
    positions: new Map(),
    edgeStyles: new Map(),
    originHints: makeHints(parent),
    bindings: [],
    docVersion: 4,
    path: [...parent],
    selection: [],
    releasePending: false,
    history: { epoch: 7 },
    expandedSubgraphs: new Set([
      JSON.stringify([...parent, "Block"]),
      JSON.stringify([...parent, "Block", "inner"]),
      JSON.stringify([...parent, "keep"]),
    ]),
    scopeShapes: {},
  };
}
function undoSnapshot() {
  return captureSnapshot({
    doc: state.doc,
    drafts: state.drafts,
    positions: state.positions,
    originHints: state.originHints,
    bindings: state.bindings,
    edgeStyles: state.edgeStyles,
  });
}
function recordUndo(label, before, path, startEpoch) {
  undoRecords.push({ label, before, after: undoSnapshot(), path, startEpoch });
}
function releaseReasonFor(name) {
  return releaseBlockReason(state.doc, state.path, name, {
    bindings: state.bindings,
    drafts: state.drafts,
  });
}
async function confirmRelease(payload) {
  confirmCalls += 1;
  assert.equal(payload.name, "Block");
  assert.ok(payload.plan && payload.plan.doc);
  return confirmAnswer;
}
async function putModel(makeBody, kind) {
  const body = makeBody();
  putCalls.push({ kind, body });
  if (rejectPut) return { ok: false, errors: [{ path: "", message: "rejected" }] };
  if (staleOnPut) state.docVersion += 1;
  return { ok: true, doc: JSON.parse(JSON.stringify(body)) };
}
function withoutDrafts(doc) { return doc; }
function withDrafts(doc) { return doc; }
function accepted(payload) { return Boolean(payload && payload.ok === true && payload.doc); }
function payloadErrors(payload, fallback) { return [{ path: "", message: fallback }]; }
function adoptShapes() { adopted += 1; }
function normalizeSelection(items) { return items; }
function setSelection(items) { selections.push(items); state.selection = items; }
function renderErrors(batch) { errorBatches.push(batch); }
function renderLayoutStatus() { layoutStatusCalls += 1; }
function renderSubgraphActions() {}
function documentBusy() { return busy; }
function anyDialogOpen() { return false; }
function canvasGestureActive() { return false; }
function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}
function previewScopeTables() { return {}; }
function messageOf(error) { return error && error.message ? error.message : String(error); }
function issue(path, message) { return { path, message }; }

// --- 1. accepted release: hints migrate once, from the same plan that was PUT ---
reset([]);
const beforeHints = state.originHints;
const beforeHintsSnapshot = hintsSnapshot(beforeHints);
assert.equal(await releaseSubgraph("Block"), true);
assert.equal(confirmCalls, 1);
assert.equal(putCalls.length, 1);
assert.equal(putCalls[0].kind, "release");
assert.equal(adopted, 1);
assert.equal(undoRecords.length, 1);
assert.equal(undoRecords[0].label, "释放子图");
assert.equal(state.originHints === beforeHints, false, "accepted release adopts a fresh Map");
assert.equal(hintsSnapshot(beforeHints), beforeHintsSnapshot, "the pre-release Map is untouched");
assert.equal(beforeHints.get(originKey([], "Block")).definitionDigest, "digest-shell");
assert.equal(state.originHints.has(originKey([], "Block")), false);
assert.equal(state.originHints.get(originKey([], "inner_2")).definitionDigest, "digest-inner");
assert.equal(state.originHints.get(originKey(["inner_2"], "deep")).definitionDigest, "digest-deep");
assert.equal(state.originHints.get(originKey([], "inner")).definitionDigest, "digest-existing");
assert.equal(state.originHints.get(originKey(["inner"], "existingChild")).definitionDigest, "digest-existingChild");
assert.equal(state.originHints.get(originKey([], "keep")).definitionDigest, "digest-keep");
for (const key of oldHintKeys([])) assert.equal(state.originHints.has(key), false, key);
assert.equal(state.originHints.size, 5);
assert.equal(state.docVersion, 5);
assert.deepEqual([...state.expandedSubgraphs], [JSON.stringify(["keep"])]);
assert.ok(state.doc.modules.inner_2 && state.doc.modules.inner_2.modules.deep);
assert.equal(state.releasePending, false);
assert.deepEqual(selections.at(-1).map((item) => item.name).sort(), ["inner_2", "leaf", "v"]);
assert.equal(layoutStatusCalls, 1);

// The existing history snapshot carries both Maps, so undo/redo need no special path.
const recorded = undoRecords[0];
assert.equal(sameSnapshot(recorded.before, recorded.after), false);
const undone = restoreSnapshot(recorded.before);
const redone = restoreSnapshot(recorded.after);
assert.equal(undone.originHints.get(originKey([], "Block")).definitionDigest, "digest-shell");
assert.equal(undone.originHints.get(originKey(["Block"], "inner")).definitionDigest, "digest-inner");
assert.equal(undone.originHints.has(originKey([], "inner_2")), false);
assert.equal(redone.originHints.has(originKey([], "Block")), false);
assert.equal(redone.originHints.get(originKey([], "inner_2")).definitionDigest, "digest-inner");
assert.equal(redone.originHints.get(originKey(["inner_2"], "deep")).definitionDigest, "digest-deep");
assert.ok(sameHints(redone.originHints, state.originHints), "redo restores the migrated hints");
assert.ok(sameHints(undone.originHints, beforeHints), "undo restores the pre-release hints");

// --- 2. cancel: no PUT, no hint work, no state/history change ---
reset([], { confirm: false });
const cancelHints = state.originHints;
const cancelExpanded = [...state.expandedSubgraphs];
assert.equal(await releaseSubgraph("Block"), false);
assert.equal(confirmCalls, 1);
assert.equal(putCalls.length, 0);
assert.equal(state.originHints, cancelHints);
assert.equal(hintsSnapshot(cancelHints), beforeHintsSnapshot);
assert.equal(state.docVersion, 4);
assert.equal(undoRecords.length, 0);
assert.equal(state.releasePending, false);
assert.deepEqual([...state.expandedSubgraphs], cancelExpanded);

// --- 3. rejected PUT: computed hints must not leak into the live state ---
reset([], { reject: true });
const rejectHints = state.originHints;
const rejectSnapshot = hintsSnapshot(rejectHints);
const rejectExpanded = [...state.expandedSubgraphs];
assert.equal(await releaseSubgraph("Block"), false);
assert.equal(putCalls.length, 1);
assert.equal(state.originHints, rejectHints);
assert.equal(hintsSnapshot(rejectHints), rejectSnapshot);
assert.equal(rejectHints.has(originKey([], "Block")), true);
assert.equal(state.docVersion, 4);
assert.equal(undoRecords.length, 0);
assert.equal(state.releasePending, false);
assert.deepEqual([...state.expandedSubgraphs], rejectExpanded);

// --- 4. accepted reply becomes stale before adoption: leave hints untouched ---
reset([], { stale: true });
const staleHints = state.originHints;
const staleSnapshot = hintsSnapshot(staleHints);
const staleExpanded = [...state.expandedSubgraphs];
assert.equal(await releaseSubgraph("Block"), false);
assert.equal(putCalls.length, 1);
assert.equal(state.originHints, staleHints);
assert.equal(hintsSnapshot(staleHints), staleSnapshot);
assert.equal(staleHints.has(originKey([], "Block")), true);
assert.equal(state.docVersion, 5);
assert.equal(undoRecords.length, 0);
assert.equal(state.releasePending, false);
assert.deepEqual([...state.expandedSubgraphs], staleExpanded);

// --- 5. nested parent path: only the released subtree's hints follow its new paths ---
reset(["Outer"]);
const nestedBefore = state.originHints;
const nestedBeforeSnapshot = hintsSnapshot(nestedBefore);
assert.equal(await releaseSubgraph("Block"), true);
assert.equal(putCalls.length, 1);
assert.equal(state.originHints.has(originKey(["Outer"], "Block")), false);
assert.equal(state.originHints.has(originKey(["Outer", "Block"], "inner")), false);
assert.equal(state.originHints.has(originKey(["Outer", "Block", "inner"], "deep")), false);
assert.equal(state.originHints.get(originKey(["Outer"], "inner_2")).definitionDigest, "digest-inner");
assert.equal(state.originHints.get(originKey(["Outer", "inner_2"], "deep")).definitionDigest, "digest-deep");
assert.equal(state.originHints.get(originKey(["Outer"], "inner")).definitionDigest, "digest-existing");
assert.equal(state.originHints.get(originKey(["Outer", "inner"], "existingChild")).definitionDigest, "digest-existingChild");
assert.equal(state.originHints.get(originKey(["Outer"], "keep")).definitionDigest, "digest-keep");
assert.equal(state.originHints.size, 5);
assert.equal(hintsSnapshot(nestedBefore), nestedBeforeSnapshot);
assert.deepEqual([...state.expandedSubgraphs], [JSON.stringify(["Outer", "keep"])]);
assert.ok(state.doc.modules.Outer.modules.inner_2 && state.doc.modules.Outer.modules.inner_2.modules.deep);
assert.equal(undoRecords.length, 1);
assert.equal(undoRecords[0].path.join("/"), "Outer");
const nestedUndone = restoreSnapshot(undoRecords[0].before);
const nestedRedone = restoreSnapshot(undoRecords[0].after);
assert.equal(nestedUndone.originHints.get(originKey(["Outer"], "Block")).definitionDigest, "digest-shell");
assert.equal(nestedRedone.originHints.has(originKey(["Outer"], "Block")), false);
assert.equal(nestedRedone.originHints.get(originKey(["Outer"], "inner_2")).definitionDigest, "digest-inner");
assert.ok(sameHints(nestedUndone.originHints, nestedBefore), "nested undo restores the pre-release hints");
console.log(JSON.stringify({ ok: true }));
'''
        replacements = {
            "__DOC_URL__": (ROOT / "doc.mjs").resolve().as_uri(),
            "__RELEASE_URL__": (ROOT / "subgraph-release.mjs").resolve().as_uri(),
            "__PLACEMENT_URL__": (ROOT / "subgraph-placement.mjs").resolve().as_uri(),
            "__SUBGRAPH_URL__": (ROOT / "subgraph.mjs").resolve().as_uri(),
            "__PREVIEW_URL__": (ROOT / "subgraph-preview.mjs").resolve().as_uri(),
            "__HISTORY_URL__": (ROOT / "history.mjs").resolve().as_uri(),
        }
        for key, value in replacements.items():
            script = script.replace(key, json.dumps(value))
        script = script.replace("__FUNCTIONS__", blocks)
        with tempfile.TemporaryDirectory() as tmp:
            harness = Path(tmp) / "release_origin_hints_regression.mjs"
            harness.write_text(script, encoding="utf-8")
            proc = subprocess.run(
                [node, str(harness)], capture_output=True, text=True,
                encoding="utf-8", timeout=60,
            )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
        self.assertIn('"ok":true', proc.stdout)

    def test_release_entry_imports_hint_conversion_and_commits_it_before_undo(self):
        app = self.app
        self.assertRegex(
            app,
            r'import \{[^}]*releaseOriginHints[^}]*\} from "\./subgraph-release\.mjs"',
        )
        body = function_body(app, "releaseSubgraph")
        accepted = body.index("if (!accepted(payload))")
        computed = body.index("migratedOriginHints = releaseOriginHints(plan, {")
        computed_call = body[computed:body.index("});", computed)]
        for fragment in ("path,", "name: target", "originHints: state.originHints"):
            self.assertIn(fragment, computed_call, fragment)
        put = body.index("putModel(")
        committed = body.index("state.originHints = new Map(")
        undo = body.index('recordUndo("释放子图"')
        self.assertLess(computed, put, "hints are computed before the PUT")
        self.assertLess(put, accepted, "the PUT reply is checked before adoption")
        self.assertLess(accepted, committed, "only an accepted reply adopts the hints")
        self.assertLess(committed, undo, "the undo snapshot records the adopted hints")
        self.assertNotIn("state.history =", body)


if __name__ == "__main__":
    unittest.main()
