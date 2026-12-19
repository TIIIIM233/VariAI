"""Static contract of the browser shell: required controls and API wiring."""

from __future__ import annotations

import re
import unittest
from pathlib import Path


def function_body(source: str, name: str) -> str:
    """Return the block body of a top-level `function name(...) {...}`."""
    match = re.search(
        r"function " + re.escape(name) + r"\([^)]*\) \{(.*?)\n\}",
        source,
        re.S,
    )
    if match is None:
        raise AssertionError(f"function {name} not found")
    return match.group(1)


def css_rule(css: str, selector: str) -> str:
    """Return the declaration block of one CSS rule matched by `selector`."""
    match = re.search(selector + r"\s*\{([^}]*)\}", css, re.S)
    if match is None:
        raise AssertionError(f"CSS rule {selector} not found")
    return match.group(1)


class StaticTestCase(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).parent.parent / "src" / "vari_ai" / "app" / "static"

    def assert_port_ids_are_registration_controls(self, html: str):
        """Only the registration dialog's own op-ports controls may carry port ids."""
        port_ids = re.findall(r'id="([^"]*port[^"]*)"', html)
        self.assertTrue(port_ids, "expected the op-ports registration controls")
        dialog_start = html.index('id="op-dialog"')
        dialog_end = html.index("</dialog>", dialog_start)
        dialog_html = html[dialog_start:dialog_end]
        for element_id in port_ids:
            self.assertTrue(
                element_id == "op-ports" or element_id.startswith("op-ports-"),
                f"port-bearing id outside the registration op-ports controls: {element_id}",
            )
            self.assertIn('id="' + element_id + '"', dialog_html, element_id)


class StaticContractTests(StaticTestCase):
    def test_shell_has_required_ids_and_api_calls(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        for element_id in ("canvas", "inspector", "errors", "breadcrumb", "save",
                           "op-picker", "add-node", "remove-node", "variable-form", "module-form"):
            self.assertIn('id="' + element_id + '"', html)
        self.assertIn('type="module"', html)
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        self.assertIn("/api/model", app)
        self.assertIn("/api/ops", app)
        self.assertIn("layoutScope", app)


class VariablePanelContractTests(StaticTestCase):
    def test_variable_form_controls_exist(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        for control in ("var-name", "var-dtype", "var-shape", "var-apply"):
            self.assertIn('id="' + control + '"', html)
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        self.assertIn("setVariable", app)
        self.assertIn("parseShapeInput", app)


class NodePanelContractTests(StaticTestCase):
    def test_node_controls_exist(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        for control in ("node-name", "node-op", "node-create", "node-delete", "field-list"):
            self.assertIn('id="' + control + '"', html)


class ModuleEditContractTests(StaticTestCase):
    def test_draft_and_catalog_helpers_are_wired(self):
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        for symbol in ("seedModuleFields", "withoutModules", "withModules",
                       "emptyFieldValue", "isFactoryField"):
            self.assertIn(symbol, app)


class SerializedMutationContractTests(StaticTestCase):
    def test_busy_hint_and_serialized_puts_are_wired(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="busy"', html)
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        for symbol in ("documentBusy", "renderBusy", "putInFlight", "putKind"):
            self.assertIn(symbol, app)


class WiringContractTests(StaticTestCase):
    def test_wiring_and_variable_controls_are_wired(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        for control in ("add-var", "var-rename", "new-var-name", "var-new-name"):
            self.assertIn('id="' + control + '"', html)
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        for symbol in ("setPort", "renameVariable", "wireVariable", "promoteDraft"):
            self.assertIn(symbol, app)


class ScopeContractTests(StaticTestCase):
    def test_scope_controls_exist(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        for control in ("breadcrumb", "add-subgraph", "subgraph-name", "var-hint"):
            self.assertIn('id="' + control + '"', html)
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        for symbol in ("addSubgraph", "visibleVariables", "declaresVariable",
                       "isLocalVariable"):
            self.assertIn(symbol, app)

    def test_scope_behavior_is_wired(self):
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        # Every Task 10 behavior leaves a recognizable trace in the shell.
        for fragment in (
            'addEventListener("dblclick"',
            "onGlobalKeydown",
            '"Escape"',
            'setAttribute("aria-current"',
            'state.putKind === "subgraph"',
            "els.subgraphName.blur()",
        ):
            self.assertIn(fragment, app)
        # R11: Escape must not be suppressed for focused form controls.
        self.assertNotIn('closest("input', app)

        doc = (self.root / "doc.mjs").read_text(encoding="utf-8")
        self.assertIn("export function declaresVariable", doc)


class UXContractTests(StaticTestCase):
    def test_save_and_error_controls_exist(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        for control in ("save", "dirty", "errors", "error-list"):
            self.assertIn('id="' + control + '"', html)
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        self.assertIn("/api/model/save", app)
        self.assertIn("keydown", app)

    def test_dirty_state_covers_local_and_pending_work(self):
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        # A local draft, a typed field edit, and an in-flight PUT are all
        # work the saved file does not contain yet (R6/R7/R9/R12).
        dirty = function_body(app, "isDirty")
        for fragment in ("state.dirty", "state.drafts.size", "state.editBase",
                         "state.putInFlight", "state.varSaving"):
            self.assertIn(fragment, dirty)
        busy = function_body(app, "documentBusy")
        # R12: a running save is a mutation, so the controls stay locked.
        self.assertIn("state.saving", busy)
        self.assertIn("state.saving", app)
        self.assertIn("renderHeader", app)

    def test_errors_are_clickable_and_keyboard_shortcuts_are_wired(self):
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        # Located errors become buttons carrying the server JSON path.
        for fragment in ("data-path", "error-jump", "resolveErrorPath", "jumpToError"):
            self.assertIn(fragment, app)
        # Keyboard: Escape (R11) plus Delete and Ctrl/Cmd+S for this task.
        self.assertIn('"Escape"', app)
        self.assertIn('"Delete"', app)
        self.assertIn("metaKey", app)
        self.assertIn("ctrlKey", app)
        self.assertIn("saveModel", app)
        self.assertIn("isFormControl", app)

    def test_error_path_parsing_is_dom_free_and_unit_tested(self):
        paths = (self.root / "paths.mjs").read_text(encoding="utf-8")
        self.assertIn("export function resolveErrorPath", paths)
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        self.assertIn('from "./paths.mjs"', app)
        self.assertNotIn("function resolveErrorPath", app)
        unit_test = Path(__file__).parent / "js" / "paths.test.mjs"
        self.assertTrue(unit_test.is_file())
        self.assertIn("resolveErrorPath", unit_test.read_text(encoding="utf-8"))

    def test_save_flushes_and_serializes_through_the_mutation_chain(self):
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        save = function_body(app, "saveModel")
        # R12: pending field edits go out before the POST, the save joins the
        # shared chain, and the reply is adopted only while it is not stale.
        self.assertLess(save.index("flushFieldEdits"), save.index("/api/model/save"))
        self.assertIn("state.putChain", save)
        self.assertIn("state.saving = true", save)
        self.assertIn("state.serverVersion !== version", save)
        self.assertIn("state.docVersion += 1", save)
        # A repeated save while one runs is answered, never silently dropped.
        self.assertIn("正在保存模型，请稍候", save)
        # R13: Escape may not clear a selection while an edit is pending.
        keys = function_body(app, "onGlobalKeydown")
        self.assertLess(keys.index('"Escape"'), keys.index("documentBusy()"))
        # A busy error click is queued and replayed, not silently dropped.
        jump = function_body(app, "jumpToError")
        self.assertIn("state.pendingJump", jump)
        self.assertIn("flushPendingJump", app)


class SolveSwitchContractTests(StaticTestCase):
    def test_solve_toggle_edits_the_document_field(self) -> None:
        html = (self.root / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="solve-toggle"', html)
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        toggle = function_body(app, "toggleSolve")
        # The switch edits the document, not UI-private state; drafts never
        # ride in its PUT and R9's busy state gates it.
        self.assertIn("documentBusy()", toggle)
        self.assertIn("draft.solve", toggle)
        self.assertIn("withoutDrafts", toggle)
        self.assertIn('putModel(', toggle)
        self.assertIn("failSolveToggle", toggle)
        self.assertIn("withDrafts(payload.doc", toggle)
        self.assertIn("renderSolveToggle", app)
        self.assertIn("scope_shapes", app)


class ScopeShapeContractTests(StaticTestCase):
    def test_shapes_are_looked_up_in_the_current_scope_only(self) -> None:
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        self.assertIn("scopeShapes", app)
        shape = function_body(app, "displayedShape")
        self.assertIn("currentScopeShapes()", shape)
        self.assertNotIn("state.shapes", shape)
        lookup = function_body(app, "currentScopeShapes")
        self.assertIn("state.path.join", lookup)
        server = (
            Path(__file__).parent.parent / "src" / "vari_ai" / "app" / "server.py"
        ).read_text(encoding="utf-8")
        self.assertIn('"scope_shapes": self.scope_shapes', server)


class SubgraphNodeContractTests(StaticTestCase):
    def test_subgraphs_can_be_selected_and_deleted(self) -> None:
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        for fragment in (
            "function selectSubgraph",
            "function selectedSubgraph",
            "selectedSubgraph()",
            'selectSubgraph(module.name)',
            'addEventListener("dblclick"',
        ):
            self.assertIn(fragment, app)
        delete = function_body(app, "deleteSelectedModule")
        self.assertIn("selectedNode()", delete)
        self.assertIn("removeModule", delete)
        self.assertIn("adoptShapes(payload)", delete)


class PortRemovalContractTests(StaticTestCase):
    def test_ports_can_be_removed_from_the_context_menu(self) -> None:
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        doc = (self.root / "doc.mjs").read_text(encoding="utf-8")
        menu = (self.root / "canvas-menu.mjs").read_text(encoding="utf-8")
        readme = (Path(__file__).resolve().parents[1] / "README.md").read_text(encoding="utf-8")
        self.assertIn("export function removePort", doc)
        self.assertIn("removePort,", app)
        # Ordinary editable ports open the shared port menu on right-click;
        # they no longer call removePortAt directly or show the old title.
        self.assertIn('import { createCanvasMenu } from "./canvas-menu.mjs"', app)
        self.assertIn("canvasMenu = createCanvasMenu(api)", app)
        port = function_body(app, "portHotspot")
        self.assertIn("右键打开菜单，选择移除连接", port)
        self.assertNotIn("右键移除", app)
        self.assertIn('hit.addEventListener("contextmenu", (event) => {', port)
        handler = port[port.index('hit.addEventListener("contextmenu"'):]
        for fragment in (
            "event.preventDefault()",
            "event.stopPropagation()",
            "const port = { module: module.name, kind, index };",
            "canvasMenu.openPort(event, port)",
        ):
            self.assertIn(fragment, handler, fragment)
        self.assertNotIn("removePortAt", handler)
        self.assertNotIn("removePort(", handler)
        self.assertNotIn('act("remove-port"', handler)
        # Locked views stay read-only: they explain why before any menu opens.
        locked = handler[handler.index("if (isLockedView())"):handler.index("if (canvasMenu")]
        for fragment in ("renderErrors", "锁定", "只读", "编辑副本"):
            self.assertIn(fragment, locked, fragment)
        self.assertLess(handler.index("if (isLockedView())"), handler.index("if (canvasMenu"))
        # The menu's explicit removal item is the only path from the port menu
        # into removePortAt: shared action -> normalize -> guarded helper.
        for fragment in (
            "item('port-remove', '移除连接', 'remove-port'",
            "item('port-connect'",
            "'改接为「'",
            "item('port-source', '查看来源', 'locate'",
        ):
            self.assertIn(fragment, menu, fragment)
        self.assertIn("function openPort(event, port)", menu)
        self.assertIn("return { render, close, openPort };", menu)
        action = app[app.index('case "remove-port":'):app.index('case "align":')]
        for fragment in ("if (blocked)", "normalizeCanvasPort(data)", "removePortAt(port)"):
            self.assertIn(fragment, action, fragment)
        self.assertEqual(
            app.count("removePortAt("), 2,
            "removePortAt must be reachable only through the shared remove-port action",
        )
        # Edge deletion is wired through the same shared action, not a direct call.
        edge = function_body(app, "edgeRemove")
        self.assertIn('act("remove-port"', edge)
        for fragment in ("module: edge.module", "kind: edge.kind", "index: edge.index"):
            self.assertIn(fragment, edge, fragment)
        self.assertNotIn("removePortAt", edge)
        # README: right-click opens the menu; only "移除连接" attempts removal.
        for phrase in (
            "右键端口", "不再直接删除", "打开端口菜单",
            "选「移除连接」才会尝试移除", "锁定视图的端口右键只给原因",
            "右键不会直接删端口",
        ):
            self.assertIn(phrase, readme, phrase)
        self.assertNotIn("**右键**已有端口圆点尝试移除", readme)
        self.assertNotIn("右键移除", readme)
        self.assertIn("function removePortAt", app)
        remove = function_body(app, "removePortAt")
        self.assertIn("removePort(", remove)
        self.assertIn("withoutDrafts", remove)
        self.assertIn("restoreAfterFailedWire", remove)

    def test_rejected_removal_appends_actionable_rewire_hint(self) -> None:
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        remove = function_body(app, "removePortAt")
        # Server validation rejection keeps the located payload errors and the
        # restore path, appending a rewire hint instead of replacing them.
        self.assertIn(
            'withPortRewireHint(payloadErrors(payload, "无法移除端口"))',
            remove,
        )
        hint = function_body(app, "withPortRewireHint")
        self.assertIn("连接已保留", hint)
        self.assertIn("蓝色圆点", hint)
        self.assertIn("改接", hint)
        # The in-use output local rejection keeps the reader reason and adds
        # the rewire-the-reader guidance.
        self.assertIn("messageOf(error)", remove)
        self.assertIn("请先改接读取它的输入端口", remove)
        # Locked/busy right-click is refused without writing and explains why.
        self.assertIn("editBlocked", remove)
        self.assertIn("isLockedView", remove)
        self.assertIn("编辑副本", remove)
        # The network/exception branch keeps its real failure wording rather
        # than claiming a port-count or validation limit.
        self.assertIn("无法移除端口:", remove)


class FactoryDefaultContractTests(StaticTestCase):
    def test_factory_defaults_are_omitted_not_substituted(self) -> None:
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        defaults = function_body(app, "catalogDefaults")
        self.assertIn("isFactoryField", defaults)
        self.assertIn("continue", defaults)
        self.assertIn("function omitFactoryNulls", app)
        self.assertNotIn("function fillFactoryNulls", app)
        seed = function_body(app, "applyFieldInput")
        self.assertIn("fieldName)", seed)
        doc = (self.root / "doc.mjs").read_text(encoding="utf-8")
        self.assertIn("emptyFieldValue(field.type)", doc)


class AccessibleNameContractTests(StaticTestCase):
    def test_forms_are_named_by_legends_even_when_visually_hidden(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        # Every create/edit form names its fieldset through a legend; the
        # compact layout hides three of them without dropping the a11y name.
        for form_id, legend in (
            ("variable-create", "新建变量"),
            ("variable-form", "选中变量"),
            ("module-form", "模块"),
            ("subgraph-form", "子图"),
        ):
            form = re.search(r'<form id="' + form_id + r'".*?</form>', html, re.S)
            self.assertIsNotNone(form, form_id)
            self.assertRegex(form.group(0), r"<legend[^>]*>" + legend + r"</legend>", form_id)
        self.assertGreaterEqual(html.count('<legend class="sr-only">'), 3)
        css = (self.root / "style.css").read_text(encoding="utf-8")
        rule = re.search(r"\.sr-only\s*\{([^}]*)\}", css)
        self.assertIsNotNone(rule, ".sr-only rule missing")
        for fragment in ("position: absolute", "width: 1px", "height: 1px", "overflow: hidden"):
            self.assertIn(fragment, rule.group(1))


class GraphFlowContractTests(StaticTestCase):
    def test_input_edges_render_pointer_transparent_arrows(self):
        routing = (self.root / "routing.mjs").read_text(encoding="utf-8")
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        css = (self.root / "style.css").read_text(encoding="utf-8")
        self.assertIn("export function arrowForRoute", routing)
        for fragment in ("arrowForRoute", "edge-arrow", "data-arrow-port"):
            self.assertIn(fragment, app)
        arrow_rule = css_rule(css, r"\.graph \.edge-arrow")
        # Final style A: an open chevron in the wire's own colour.
        self.assertIn("fill: none", arrow_rule)
        self.assertIn("stroke: var(--edge)", arrow_rule)
        self.assertIn("stroke-width: 1.75", arrow_rule)
        self.assertIn("pointer-events: none", arrow_rule)
        self.assertNotIn("var(--accent)", arrow_rule)
        self.assertNotIn("stroke-dasharray", css)
        # Only A ships: no compact-solid B branch or switch.
        self.assertNotIn("arrow-b", routing)
        self.assertNotIn("arrow-b", css)
        self.assertNotIn("closed", routing)
        self.assertNotIn("arrowStyle", routing + app)
        for constant in (
            "PORT_APPROACH = 24",
            "PORT_RADIUS = 5",
            "ARROW_GAP = 4",
            "ARROW_SPAN = 6",
            "ARROW_HALF = 3.4",
        ):
            self.assertIn(constant, routing)
        # The edge path itself stays pointer transparent as well.
        self.assertIn("pointer-events: none", css_rule(css, r"\.graph \.edge"))

    def test_subgraph_boundaries_are_derived_and_readonly(self):
        layout = (self.root / "layout.mjs").read_text(encoding="utf-8")
        routing = (self.root / "routing.mjs").read_text(encoding="utf-8")
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        css = (self.root / "style.css").read_text(encoding="utf-8")
        html = (self.root / "index.html").read_text(encoding="utf-8")
        self.assertIn("export function subgraphBoundary", layout)
        self.assertIn("subgraphBoundary", function_body(layout, "layoutScope"))
        self.assertIn('"subgraph"', routing)
        self.assertIn("module.inputs", routing)
        self.assertIn("module.outputs", routing)
        for fragment in ("subgraph-port", "data-port-derived"):
            self.assertIn(fragment, app)
        # Derived ports are painted only: no click, context menu or wire drag.
        port_body = function_body(app, "subgraphPort")
        self.assertNotIn("addEventListener", port_body)
        self.assertIn("pointer-events: none", css_rule(css, r"\.graph \.subgraph-port"))
        # No new subgraph-port editor form was added to the page.
        self.assertNotIn("subgraph-port", html)
        self.assert_port_ids_are_registration_controls(html)

    def test_subgraph_boundary_right_click_is_delegated_and_readonly(self):
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        # One delegated contextmenu listener handles the pointer-transparent
        # derived boundary dots; the dots themselves keep no listener.
        self.assertIn('svg.addEventListener("contextmenu", onGraphContextMenu, true)', app)
        handler = function_body(app, "onGraphContextMenu")
        self.assertIn("hitDerivedSubgraphPort", handler)
        self.assertIn("preventDefault", handler)
        # Capture phase gives a derived boundary dot priority over an overlapping
        # edge hit area; the editable .port-hit guard keeps its own remove menu.
        self.assertIn("stopPropagation", handler)
        self.assertIn(".port-hit", handler)
        self.assertNotIn("removePortAt", handler)
        self.assertNotIn("putModel", handler)
        hit = function_body(app, "hitDerivedSubgraphPort")
        self.assertIn("getBoundingClientRect", hit)
        self.assertIn(".subgraph-port", hit)
        # The hint explains the derived boundary and offers an explicit enter
        # action; it is read-only (no write, history or auto navigation).
        show = function_body(app, "showSubgraphPortHint")
        self.assertIn("由内部连线决定", show)
        self.assertIn("进入子图", show)
        self.assertIn("data-subgraph-enter", show)
        self.assertIn("isLockedView", show)
        self.assertIn("bindingAt(state.bindings", show)
        self.assertIn("JSON.stringify", show)
        self.assertIn("编辑副本", show)
        self.assertNotIn("putModel", show)
        self.assertNotIn("recordUndo", show)
        # The enter action validates layer path and target before navigating.
        click = function_body(app, "onSubgraphHintClick")
        self.assertIn("samePath(state.path", click)
        self.assertIn("currentScope()", click)
        self.assertIn("isSubgraph", click)
        self.assertIn("enterSubgraph", click)
        self.assertIn("JSON.parse", click)
        # The transient button is destroyed on every layer change.
        for name in ("enterSubgraph", "exitScope", "goToDepth"):
            self.assertIn("dismissSubgraphPortHint", function_body(app, name))
        # Derived port painting still carries no listener of its own.
        port_body = function_body(app, "subgraphPort")
        self.assertNotIn("addEventListener", port_body)

    def test_python_op_registration_entry_and_dialog_replace_help(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        readme = (Path(__file__).parent.parent / "README.md").read_text(encoding="utf-8")
        section = re.search(r'<section[^>]*data-group="nodes".*?</section>', html, re.S)
        self.assertIsNotNone(section, "nodes group section missing")
        nodes = section.group(0)
        self.assertNotIn("op-help", html)
        self.assertNotIn("<details", nodes)
        entry = re.search(r'<button[^>]*id="op-register-open"[^>]*>', nodes)
        self.assertIsNotNone(entry, "op-register-open button missing")
        self.assertIn('type="button"', entry.group(0))
        self.assertIn('aria-haspopup="dialog"', entry.group(0))
        self.assertIn('aria-controls="op-dialog"', entry.group(0))
        self.assertIn("注册 Python 算子", nodes)
        self.assertLess(nodes.index('id="op-register-open"'), nodes.index('id="module-form"'))
        self.assertNotIn('type="file"', html)
        self.assertIn("注册 Python 算子", readme)
        for fragment in ("算子下拉", "--import", ".ops.json"):
            self.assertIn(fragment, readme)

    def test_marquee_and_group_controls_are_wired(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        app = (self.root / "app.mjs").read_text(encoding="utf-8")
        doc = (self.root / "doc.mjs").read_text(encoding="utf-8")
        layout = (self.root / "layout.mjs").read_text(encoding="utf-8")
        for control in ("group-selection", "group-count", "group-hint"):
            self.assertIn('id="' + control + '"', html)
        self.assertIn("由选区建子图", html)
        self.assertIn("export function groupModulesIntoSubgraph", doc)
        self.assertIn("export function modulesInRect", layout)
        for fragment in (
            "groupModulesIntoSubgraph",
            "itemsInRect",
            "function groupSelection",
            "groupSelectionInfo",
            "marquee",
            "state.wireDrag",
            "isDraft",
            'state.putKind === "group"',
            "setSelection",
        ):
            self.assertIn(fragment, app)
        body = function_body(app, "groupSelection")
        for fragment in (
            "documentBusy",
            "groupModulesIntoSubgraph",
            "withoutDrafts",
            "putModel",
            '"group"',
            "withDrafts",
            "adoptShapes",
            "payloadErrors",
        ):
            self.assertIn(fragment, body)

    def test_marquee_and_group_styles(self):
        html = (self.root / "index.html").read_text(encoding="utf-8")
        css = (self.root / "style.css").read_text(encoding="utf-8")
        marquee = css_rule(css, r"\.graph \.marquee")
        self.assertIn("pointer-events: none", marquee)
        self.assertIn("stroke: var(--accent)", marquee)
        self.assertIn("var(--accent)", css_rule(css, r"\.graph \.node\.selected \.node-box"))
        self.assertRegex(css, r"#op-register-open\s*\{")
        self.assertRegex(css, r"#group-selection\s*\{")
        button = re.search(r'<button[^>]*id="group-selection"[^>]*>', html)
        self.assertIsNotNone(button, "group-selection button missing")
        self.assertIn("disabled", button.group(0))


class GraphPolishContractTests(StaticTestCase):
    """Visual grammar of the polished graph: chips, two-level nodes, quiet ports."""

    def _sources(self) -> dict[str, str]:
        return {
            "app": (self.root / "app.mjs").read_text(encoding="utf-8"),
            "css": (self.root / "style.css").read_text(encoding="utf-8"),
            "html": (self.root / "index.html").read_text(encoding="utf-8"),
            "layout": (self.root / "layout.mjs").read_text(encoding="utf-8"),
            "routing": (self.root / "routing.mjs").read_text(encoding="utf-8"),
        }

    def test_variable_chips_module_levels_and_quiet_ports(self):
        s = self._sources()
        app, css = s["app"], s["css"]
        variable = function_body(app, "variableNode")
        for fragment in (
            "variable.w",
            "variable.h",
            "rx: 15",
            "chip-dot",
            "chip-halo",
            "variable-name",
            "variable-shape",
            'addEventListener("click"',
            'addEventListener("pointerdown"',
            "startWireDrag(variable.name, origin, event)",
            "startItemDrag",
        ):
            self.assertIn(fragment, variable)
        self.assertIn("chipLabels", app)
        module = function_body(app, "moduleNode")
        for fragment in ("node-name", "node-op-chip", "node-op", "node-eyebrow", "子图"):
            self.assertIn(fragment, module)
        # Default ports are neutral: the accent returns on hover, selection and
        # while a wire drag is looking for a target.
        port_rule = css_rule(css, r"\.graph \.port")
        self.assertIn("var(--port-stroke)", port_rule)
        self.assertNotIn("var(--accent)", port_rule)
        self.assertIn("var(--accent)", css_rule(css, r"\.graph \.port-group:hover \.port"))
        self.assertIn("var(--accent)", css_rule(css, r"\.graph \.node\.selected \.port"))
        self.assertIn(
            "var(--accent)",
            css_rule(css, r'\.graph\.wiring \.port-group\[data-port-kind="inputs"\] \.port'),
        )
        # Generous transparent hit circle, quiet default "+" that appears on hover.
        self.assertIn("PORT_HIT_RADIUS = 10", app)
        self.assertIn('class: "port-hit"', app)
        self.assertIn("r: PORT_HIT_RADIUS", app)
        self.assertIn("pointer-events: all", css_rule(css, r"\.graph \.port-hit"))
        self.assertIn("opacity: 0", css_rule(css, r"\.graph \.port-add"))
        self.assertRegex(css, r"\.graph \.node:hover \.port-add")
        # Port hotspot keeps the same data hooks whether it is painted or hit.
        self.assertIn('"data-port-append": "false"', app)
        self.assertIn('"data-port-append": "true"', app)
        # Edge paths carry the route identity so browser checks can address them.
        for fragment in ('"data-edge-module"', '"data-edge-port"', '"data-edge-from"', "edgeEl(route)"):
            self.assertIn(fragment, app)

    def test_graph_marks_are_quiet_and_keep_affordances(self):
        s = self._sources()
        app, css, layout, routing = s["app"], s["css"], s["layout"], s["routing"]
        # No decorative dashes: subgraphs, append "+", drag wires and marquee are solid.
        self.assertNotIn("stroke-dasharray", css)
        canvas = css_rule(css, r"#canvas")
        self.assertIn("background-size: 24px 24px", canvas)
        self.assertIn("var(--grid)", canvas)
        subgraph = function_body(app, "moduleNode")
        self.assertNotIn("stroke-dasharray", subgraph)
        self.assertIn("node-eyebrow", subgraph)
        # Selected and drag feedback keep the accent.
        self.assertIn("var(--accent)", css_rule(css, r"\.graph \.variable\.selected \.chip"))
        self.assertIn("var(--accent)", css_rule(css, r"\.graph \.node\.selected \.node-box"))
        self.assertIn("var(--accent)", css_rule(css, r"\.graph \.drag-edge"))
        self.assertIn("outline: 2px solid var(--accent)", css)
        self.assertRegex(css, r":focus-visible")
        # Layout owns chip width; routing owns port geometry and the 24px lead.
        for symbol in (
            "export function chipWidth",
            "export function chipLabels",
            "w: chipWidth(name, shapeText)",
            "h: CHIP_H",
            "export function layoutScope(doc, path, shapes = {}, portHints = {})",
        ):
            self.assertIn(symbol, layout)
        for symbol in (
            "export function portY",
            "export function appendY",
            "export function arrowForRoute",
            "PORT_APPROACH",
            "LEAD = PORT_APPROACH + ROUTE_CORNER",
        ):
            self.assertIn(symbol, routing)
        # Shell rhythm: 52px toolbar, 304px inspector, 264px on narrow screens,
        # and nothing lets the page itself scroll sideways.
        self.assertIn("height: 52px", css_rule(css, r"#toolbar"))
        self.assertIn("width: 304px", css_rule(css, r"#inspector"))
        narrow = css[css.index("@media (max-width: 900px)"):]
        self.assertIn("width: 264px", narrow)
        self.assertRegex(css, r"\nbody \{[^}]*overflow: hidden")
        self.assertIn("min-width: 0", css_rule(css, r"#canvas"))
        # Inspector hierarchy: icons + counts, hairline groups instead of cards.
        for control in ("variable-count", "node-count"):
            self.assertIn('id="' + control + '"', s["html"])
        self.assertIn("group-icon", s["html"])
        self.assertIn("group-count", s["html"])
        self.assertIn("renderScopeCounts", app)
        group = css_rule(css, r"\.inspector-group")
        self.assertIn("border-bottom", group)
        self.assertNotIn("background: var(--canvas-bg)", group)
        self.assertIn("var(--switch-track)", css)
        self.assertIn('id="solve-toggle"', s["html"])
        # Chips are rendered at layout's own width; long text stays reachable.
        self.assertIn("variable.w", function_body(app, "variableNode"))


    def test_port_heights_whitespace_contract_and_accessible_long_chips(self):
        s = self._sources()
        app, css, layout, routing = s["app"], s["css"], s["layout"], s["routing"]
        # Dynamic height: base look for <=2 ports, 20px pitch minimum above that.
        for symbol in (
            "PORT_INSET = 16",
            "PORT_MIN_PITCH = 20",
            "PORT_HEIGHT_THRESHOLD = 2",
            "function portDrivenHeight",
            "module.inputs.length",
            "module.outputs.length",
        ):
            self.assertIn(symbol, layout)
        # Long chips: width cap + ellipsis, but the shape keeps reserved room.
        for symbol in ("CHIP_NAME_MIN = 34", "CHIP_MAX_WIDTH = 180", "shapeRoom", "nameRoom", "fittedShape"):
            self.assertIn(symbol, layout)
        labels = function_body(layout, "chipLabels")
        self.assertNotIn('shape: ""', labels)
        self.assertIn("chipShapeWidth(shape)", labels)
        # New whitespace contract: 24px only at the arrow; short natural tangents
        # at the variable and non-arrow output ends; wide S arcs; no blind shortest fallback.
        for symbol in (
            "VARIABLE_LEAD = 8",
            "MODULE_OUTPUT_LEAD = 10",
            "MIN_CURVE_SPAN = 12",
            "smoothRoute(start, end, startLead, endLead)",
            "routePenalty",
            "fallbackPenalty",
        ):
            self.assertIn(symbol, routing)
        self.assertIn("startLead + endLead + MIN_CURVE_SPAN", routing)
        self.assertNotRegex(routing, r"sort\(\(left, right\) => routeLength\(left\) - routeLength\(right\)\)\[0\]")
        self.assertIn("startLead = fromVariable ? VARIABLE_LEAD : MODULE_OUTPUT_LEAD", routing)
        self.assertIn("endLead = fromVariable ? PORT_APPROACH : VARIABLE_LEAD", routing)
        # Labels stay centred in taller boxes; variable keeps full title + aria-label.
        module = function_body(app, "moduleNode")
        for fragment in ("midY - 5", "midY + 3", "midY + 14.6", "midY - 9", "midY + 10"):
            self.assertIn(fragment, module)
        variable = function_body(app, "variableNode")
        self.assertIn('role: "img"', variable)
        self.assertIn('"aria-label": accessibleLabel', variable)
        self.assertIn("accessibleLabel", variable)
        self.assertRegex(variable, r"accessibleLabel\s*=")
        self.assertIn("title.textContent = accessibleLabel", variable)

class PythonOpRegistrationContractTests(StaticTestCase):
    """The web registration panel: entry, accessible dialog, preview, wiring."""

    def _html(self) -> str:
        return (self.root / "index.html").read_text(encoding="utf-8")

    def _app(self) -> str:
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def _css(self) -> str:
        return (self.root / "style.css").read_text(encoding="utf-8")

    def _tag(self, html: str, element_id: str) -> str:
        match = re.search(r'<[^>]*\bid="' + re.escape(element_id) + r'"[^>]*>', html)
        self.assertIsNotNone(match, f"element {element_id} missing")
        return match.group(0)

    def test_dialog_is_a_native_modal_with_all_required_hooks(self):
        html = self._html()
        dialog = self._tag(html, "op-dialog")
        self.assertTrue(dialog.startswith("<dialog"))
        self.assertIn('aria-labelledby="op-dialog-title"', dialog)
        self.assertIn('aria-describedby="op-dialog-lead"', dialog)
        self.assertIn('id="op-dialog-title"', html)
        self.assertIn('id="op-dialog-lead"', html)
        for element_id in (
            "op-examples", "op-source", "op-cases", "op-add-case",
            "op-preview", "op-preview-result", "op-errors",
            "op-cancel", "op-close", "op-submit", "op-status",
        ):
            self.assertIn('id="' + element_id + '"', html, element_id)
        source = self._tag(html, "op-source")
        self.assertTrue(source.startswith("<textarea"), source)
        self.assertIn('spellcheck="false"', source)
        result = self._tag(html, "op-preview-result")
        self.assertIn('aria-live="polite"', result)
        errors = self._tag(html, "op-errors")
        self.assertIn('role="alert"', errors)
        status = self._tag(html, "op-status")
        self.assertIn('role="status"', status)
        # One default input row, with an add button; 1..8 rows are managed in JS.
        self.assertEqual(html.count('class="op-case"'), 1)
        self.assertIn('class="op-case-input"', html)
        self.assertIn('id="op-add-case"', html)
        # The modal sits at the end of the body, outside the inspector.
        self.assertGreater(html.index('id="op-dialog"'), html.index('id="inspector"'))
        self.assertLess(html.index('id="op-dialog"'), html.index('src="/app.mjs"'))

    def test_tutorial_and_eleven_one_click_examples_cover_the_subset(self):
        html = self._html()
        app = self._app()
        tutorial = html[html.index('id="op-dialog-lead"'):html.index('id="op-source"')]
        # The dialog opens short: lead + two steps, then a collapsed native
        # reference so the examples, editor and preview stay in view.
        self.assertIn("<details", tutorial)
        self.assertNotRegex(tutorial, r"<details[^>]*\bopen\b")
        self.assertIn("<summary>支持的语法与限制</summary>", tutorial)
        visible, _, reference = tutorial.partition("<details")
        # At most one accent emphasis in the short opening copy.
        self.assertEqual(visible.count("<strong>"), 1)
        self.assertIn("<strong>受限 Python</strong>", visible)
        self.assertEqual(visible.count("<li>"), 2, "two compact steps outside the reference")
        for fragment in (
            "描述输入形状如何变成输出形状",
            "不执行任意脚本",
            "行号",
            "预览形状",
            ".ops.json",
            "算子下拉",
        ):
            self.assertIn(fragment, visible)
        for fragment in (
            "不是通用 Python",
            "不会执行任意代码",
            "只解析形状数据",
            "也不会把 Python 写进模型文件",
        ):
            self.assertNotIn(fragment, visible)
            self.assertIn(fragment, reference)
        self.assertLess(len(visible), 600, "dialog must open with only a short hint")
        for fragment in (
            "受限 Python 形状函数",
            "1–8",
            "局部变量",
            "if/elif/else",
            "for",
            "len",
            "min",
            "max",
            "and/or/not",
            "Flatten",
            "B, M * N",
            "broadcast(x, y, …)",
            "B, 128, 256",
            "AST ≤ 1,024",
            "嵌套深度 ≤ 400",
            "10,000 步",
            "64 次循环",
            "16 个局部变量",
            "任意调用",
            "无法证明",
            "预览形状",
            "行号",
            "--import",
        ):
            self.assertIn(fragment, reference)
        for name in ("RowSum", "Transpose", "Keep", "AddDim", "JoinDims", "Flatten"):
            self.assertIn(name, html)
            self.assertIn("def " + name + "(", app)
        for fragment in (
            "return x[:-1]",
            "return (x[1], x[0])",
            "return x + (1,)",
            "return x + y",
            "return x",
            "if len(x) <= 2:",
            "for dim in x[1:]:",
            "size *= dim",
            "return (x[0], size)",
        ):
            self.assertIn(fragment, app)
        self.assertIn('data-example="rowsum"', html)
        self.assertIn('data-example="flatten"', html)
        self.assertEqual(html.count('data-example="'), 11)
        self.assertEqual(
            re.findall(r'data-example="([^"]+)"', html),
            [
                "rowsum", "transpose", "keep", "adddim", "joindims", "flatten", "broadcast",
                "dynamicout", "matchinputs", "zeroin", "splitpair",
            ],
        )
        for label in (
            "RowSum · 行求和",
            "Transpose · 转置",
            "Keep · 保形",
            "AddDim · 扩维",
            "JoinDims · 拼接多输入",
            "Flatten · 展平尾维",
            "Broadcast · 广播",
            "FanOut · 动态输出",
            "Mirror · 随输入数量",
            "ZeroIn · 零输入",
            "SplitPair · 固定多输出",
        ):
            self.assertIn(label, html)
        self.assertIn("OP_EXAMPLES", app)
        self.assertIn('inputs: ["B, N, M"]', app)
        dynamic_examples = (self.root / "dynamic-register.mjs").read_text(encoding="utf-8")
        self.assertIn("DYNAMIC_EXAMPLES", dynamic_examples)
        for fragment in (
            "def FanOut(*inputs):",
            "return [inputs[0] for _ in range(output_count)]",
            "def Mirror(*inputs):",
            "return [x for x in inputs]",
            "def ZeroIn(*inputs):",
            "return (input_count + 1, 3)",
            "def SplitPair(*inputs):",
            "return [inputs[0], inputs[0] + (1,)]",
        ):
            self.assertIn(fragment, dynamic_examples)
        apply_example = function_body(app, "applyOpExample")
        self.assertIn("els.opSource.value", apply_example)
        self.assertIn("setOpCases", apply_example)
        # Switching examples clears the previous error jump's scroll/selection
        # and never steals focus back to the textarea.
        self.assertIn("els.opSource.setSelectionRange(0, 0)", apply_example)
        self.assertIn("els.opSource.scrollTop = 0", apply_example)
        self.assertIn("els.opSource.scrollLeft = 0", apply_example)
        self.assertNotIn(".focus(", apply_example)
        locate = function_body(app, "locateOpLine")
        self.assertIn("els.opSource.focus()", locate)
        self.assertIn("setSelectionRange", locate)
        self.assertIn("scrollTop", locate)

    def test_source_editor_rows_fit_the_longest_one_click_example(self):
        html = self._html()
        app = self._app()
        source = self._tag(html, "op-source")
        rows = re.search(r'\brows="(\d+)"', source)
        self.assertIsNotNone(rows, source)
        start = app.index("const OP_EXAMPLES = {")
        block = app[start:app.index("\n};", start)]
        examples = re.findall(r'source: "((?:[^"\\]|\\.)*)"', block)
        self.assertEqual(len(examples), 7)
        self.assertIn("  broadcast: {", block)
        self.assertEqual(examples[6], "def BroadcastPair(x, y):\\n    return broadcast(x, y)")
        self.assertIn('inputs: ["B, 1, 256", "1, 128, 256"]', block)
        line_counts = [text.count("\\n") + 1 for text in examples]
        # The tallest built-in example (Flatten, 7 lines) must be fully visible
        # in the default textarea without internal scrolling after a reset.
        self.assertEqual(max(line_counts), 7)
        self.assertGreaterEqual(
            int(rows.group(1)),
            max(line_counts),
            f"textarea rows={rows.group(1)} must fit the tallest example: {line_counts}",
        )

    def test_preview_and_register_use_bounded_api_without_touching_the_model(self):
        app = self._app()
        self.assertIn('"/api/ops/preview"', app)
        self.assertIn('"/api/ops"', app)
        self.assertIn('"X-VariAI-Request": "1"', app)
        self.assertIn('"Content-Type": "application/json"', app)
        headers = function_body(app, "opHeaders")
        self.assertIn("X-VariAI-Request", headers)
        self.assertIn("Content-Type", headers)

        preview = function_body(app, "previewShapeOp")
        self.assertIn("/api/ops/preview", preview)
        self.assertIn("opHeaders()", preview)
        self.assertIn("payloadErrors", preview)
        self.assertIn("opPreviewResult", preview)
        self.assertNotIn("/api/model", preview)
        self.assertNotIn("putModel", preview)
        self.assertNotIn("renderOpPicker", preview)
        self.assertNotIn("state.doc", preview)

        register = function_body(app, "registerShapeOp")
        self.assertIn("/api/ops", register)
        self.assertIn("opHeaders()", register)
        self.assertIn("renderOpPicker", register)
        self.assertIn("state.ops", register)
        self.assertIn("closeOpDialog", register)
        self.assertIn("showOpStatus", register)
        # Registering must never reload the document or throw away local edits.
        for fragment in (
            "putModel", "/api/model", "adoptShapes", "state.doc",
            "state.drafts", "state.selection", "setSelection", "state.pendingOp", "render()",
        ):
            self.assertNotIn(fragment, register)
        self.assertIn("state.pendingOp", function_body(app, "renderOpPicker"))

    def test_cancel_escape_and_shortcuts_do_not_write_or_clear_edits(self):
        app = self._app()
        close = function_body(app, "closeOpDialog")
        self.assertIn(".close()", close)
        self.assertNotIn("fetch", close)
        self.assertNotIn("/api/", close)
        self.assertIn('els.opDialog.addEventListener("cancel"', app)
        cancel_block = app[app.index('els.opDialog.addEventListener("cancel"'):]
        self.assertIn("preventDefault", cancel_block[:400])
        self.assertIn("opDialog.busy", cancel_block[:400])
        self.assertIn('els.opCancel.addEventListener("click"', app)
        self.assertIn('els.opClose.addEventListener("click"', app)
        self.assertIn('els.opDialog.addEventListener("close"', app)
        close_block = app[app.index('els.opDialog.addEventListener("close"'):]
        self.assertIn("opRegisterOpen.focus()", close_block[:400])

        open_dialog = function_body(app, "openOpDialog")
        self.assertIn("showModal", open_dialog)
        self.assertIn("focus", open_dialog)

        keys = function_body(app, "onGlobalKeydown")
        self.assertIn("opDialogOpen()", keys)
        self.assertLess(keys.index("opDialogOpen()"), keys.index('"Escape"'))
        self.assertLess(keys.index('"Escape"'), keys.index("documentBusy()"))

        # Errors are located by line and clicking one selects that editor line.
        self.assertIn("locateOpLine", app)
        self.assertIn("data-op-line", app)
        self.assertIn("setSelectionRange", app)
        self.assertIn('els.opErrors.addEventListener("click"', app)
        self.assertIn("opDialog.busy", function_body(app, "setOpBusy"))

        # Old mode keeps 1..8 case rows; the dynamic ports branch uses its own
        # 64-row safety cap and allows zero rows when inputs.min is 0.
        self.assertIn("MAX_OP_CASES = 8", app)
        sync_cases = function_body(app, "syncOpCases")
        self.assertIn("rows.length <= 1", sync_cases)
        self.assertIn("dynamicRegister.isEnabled()", sync_cases)
        self.assertIn("dynamicRegister.maxInputRows()", sync_cases)
        add_case = function_body(app, "addOpCase")
        self.assertIn("MAX_OP_CASES", add_case)
        self.assertIn("dynamicRegister.isEnabled()", add_case)
        self.assertIn("dynamicRegister.maxInputRows()", add_case)

    def test_entry_and_dialog_styles_use_tokens_in_light_and_dark(self):
        css = self._css()
        entry = css_rule(css, r"#op-register-open")
        self.assertIn("var(--accent)", entry)
        self.assertIn("var(--accent-soft)", entry)
        self.assertIn("width: 100%", entry)
        self.assertIn("font-weight: 600", entry)
        dialog = css_rule(css, r"\.op-dialog")
        self.assertIn("var(--panel-bg)", dialog)
        self.assertIn("var(--text)", dialog)
        self.assertRegex(css, r"\.op-dialog::backdrop\s*\{")
        self.assertRegex(css, r"\.op-dialog\[open\]\s*\{")
        self.assertRegex(css, r"\.op-case-input\s*\{")
        self.assertRegex(css, r"\.op-preview-result\s*\{")
        self.assertRegex(css, r"\.op-errors\s*\{")
        reference = css_rule(css, r"\.op-reference")
        self.assertNotIn("background", reference)
        self.assertNotIn("border", reference)
        summary = css_rule(css, r"\.op-reference summary")
        self.assertIn("var(--text)", summary)
        self.assertIn("cursor: pointer", summary)
        self.assertRegex(css, r"\.op-reference summary:focus-visible\s*\{")
        self.assertIn("outline: 2px solid var(--accent)", css_rule(css, r"\.op-reference summary:focus-visible"))
        examples = css_rule(css, r"\.op-examples")
        self.assertIn("display: grid", examples)
        self.assertIn("repeat(3, minmax(0, 1fr))", examples)
        example = css_rule(css, r"\.op-example")
        self.assertIn("min-width: 0", example)
        self.assertIn("white-space: nowrap", example)
        self.assertIn("overflow: hidden", example)
        self.assertIn("text-overflow: ellipsis", example)
        self.assertRegex(
            css,
            r"@media \(max-width: 540px\)\s*\{\s*\.op-examples\s*\{[^}]*repeat\(2, minmax\(0, 1fr\)\)",
        )
        self.assertRegex(
            css,
            r"@media \(max-width: 360px\)\s*\{\s*\.op-examples\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)",
        )
        self.assertGreaterEqual(css.count("--accent-soft:"), 2)
        self.assertGreaterEqual(css.count("--accent-soft-border:"), 2)
        self.assertRegex(css, r"#op-register-open:focus-visible|#op-register-open\s*\{")
        self.assertIn("outline: 2px solid var(--accent)", css)
        # Register reuses the form primary style; save remains the unique header CTA.
        action = css_rule(css, r'\.form-actions button\[type="submit"\]')
        self.assertIn("var(--accent)", action)
        self.assertRegex(css, r"#save\s*\{")
        self.assertNotRegex(css, r"#op-submit\s*\{")
        self.assertNotIn(".op-help", css)

    def test_readme_documents_the_web_registration_path_and_limits(self):
        readme = (Path(__file__).parent.parent / "README.md").read_text(encoding="utf-8")
        for fragment in (
            "注册 Python 算子",
            "受限 Python 形状函数",
            "不是通用 Python",
            "不会执行任意代码",
            ".ops.json",
            "RowSum",
            "def RowSum(x):",
            "Transpose",
            "Keep",
            "AddDim",
            "JoinDims",
            "Flatten",
            "def Flatten(x):",
            "B, M * N",
            "if",
            "for",
            "len",
            "min",
            "max",
            "无法证明",
            "10,000",
            "broadcast",
            "BroadcastPair",
            "1,024",
            "64",
            "16",
            "X-VariAI-Request",
            "16 KiB",
            "第 N 行",
            "--import",
            "算子下拉",
            "预览形状",
            "回环",
        ):
            self.assertIn(fragment, readme)
        self.assertNotIn("没有上传或执行 Python 的入口", readme)


class VersionedSubgraphLibraryContractTests(StaticTestCase):
    """Task 5: publish/insert dialogs and pure helpers; T3 moved the library
    entries into the left component palette."""

    NEW_IDS = (
        "publish-subgraph", "publish-dialog", "publish-dialog-title",
        "publish-name", "publish-category", "publish-target", "publish-map",
        "publish-preview", "publish-rows", "publish-diff", "publish-errors",
        "publish-submit", "publish-cancel", "publish-close",
        "insert-dialog", "insert-dialog-title", "insert-name", "insert-module",
        "insert-version", "insert-map", "insert-preview", "insert-rows",
        "insert-diff", "insert-errors", "insert-submit", "insert-cancel",
        "insert-close",
    )

    def _html(self):
        return (self.root / "index.html").read_text(encoding="utf-8")

    def _app(self):
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def _subgraph(self):
        return (self.root / "subgraph.mjs").read_text(encoding="utf-8")

    def test_publish_entry_and_dialog_ids_exist_without_port_in_any_id(self):
        html = self._html()
        for element_id in self.NEW_IDS:
            self.assertIn('id="' + element_id + '"', html, element_id)
        self.assert_port_ids_are_registration_controls(html)
        button = re.search(r'<button[^>]*id="publish-subgraph"[^>]*>', html)
        self.assertIsNotNone(button)
        self.assertIn("disabled", button.group(0))
        for dialog_id, title_id in (
            ("publish-dialog", "publish-dialog-title"),
            ("insert-dialog", "insert-dialog-title"),
        ):
            tag = re.search(r'<dialog[^>]*id="' + dialog_id + r'"[^>]*>', html)
            self.assertIsNotNone(tag, dialog_id)
            self.assertIn("<dialog", tag.group(0))
            self.assertIn('aria-labelledby="' + title_id + '"', tag.group(0))
            self.assertIn('id="' + title_id + '"', html)
        self.assertGreater(html.index('id="publish-dialog"'), html.index('id="inspector"'))
        self.assertLess(html.index('id="publish-dialog"'), html.index('src="/app.mjs"'))

    def test_pure_module_exports_the_full_helper_api(self):
        subgraph = self._subgraph()
        for symbol in (
            "bindingAt", "enclosingBinding", "isSubgraphLocked", "bindingBadge",
            "nextInstanceName", "categoriesOf", "originKey", "defaultPortRows",
            "portsRequest", "boundaryHints", "resolveBinding",
        ):
            self.assertRegex(subgraph, r"export function " + symbol + r"\b", symbol)
        self.assertIn('from "./subgraph.mjs"', self._app())

    def test_endpoint_calls_and_post_action_contract(self):
        app = self._app()
        for fragment in (
            '"/api/library"',
            '"/api/subgraphs/publish/preview"',
            '"/api/subgraphs/publish"',
            '"/api/subgraphs/insert/preview"',
            '"/api/subgraphs/insert"',
        ):
            self.assertIn(fragment, app, fragment)
        action = function_body(app, "postAction")
        self.assertIn("X-VariAI-Request", action)
        self.assertIn("Content-Type", action)
        for fragment in ("state.putChain", "state.putInFlight", "state.putKind"):
            self.assertIn(fragment, action)
        for symbol in (
            "adoptSubgraphs", "adoptApplied", "renderPalette",
            "openInsertDialog", "openPublishDialog",
        ):
            self.assertIn("function " + symbol, app, symbol)
        self.assertIn("payload.subgraphs.bindings", function_body(app, "adoptSubgraphs"))

    def test_publish_entry_is_disabled_by_default(self):
        html = self._html()
        button = re.search(r'<button[^>]*id="publish-subgraph"[^>]*>', html)
        self.assertIsNotNone(button)
        self.assertIn("disabled", button.group(0))


class Task5RegressionContractTests(StaticTestCase):
    """T5 acceptance hotfix: els bindings and subgraph selection path."""

    def _app(self) -> str:
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def test_every_els_reference_is_mapped(self):
        app = self._app()
        mapped = set(re.findall(
            r"^\s*([A-Za-z0-9_]+):\s*document\.getElementById", app, re.M))
        used = set(re.findall(r"\bels\.([A-Za-z0-9_]+)", app))
        missing = used - mapped
        self.assertEqual(missing, set(), f"els used but not mapped: {sorted(missing)}")
        self.assertIn('paletteSearch: document.getElementById("palette-search")', app)

    def test_selected_subgraph_returns_current_path(self):
        app = self._app()
        body = function_body(app, "selectedSubgraph")
        self.assertIn("path:", body)
        self.assertIn("[...state.path]", body)
        publish_button = function_body(app, "renderPublishButton")
        self.assertIn("selected.path", publish_button)
        open_publish = function_body(app, "openPublishDialog")
        self.assertIn("[...path]", open_publish)


class VersionedSubgraphTask6ContractTests(StaticTestCase):
    """Task 6: version hints, locked read-only view, upgrade diff/rebind, copy/detach,
    publish row reorder, and the outer-variable wiring dropdown."""

    VERSION_IDS = (
        "version-panel", "version-name", "version-status", "version-source",
        "version-boundary", "version-deps", "version-upgrade", "version-copy",
        "version-detach",
    )
    UPGRADE_IDS = (
        "upgrade-dialog", "upgrade-dialog-title", "upgrade-diff", "upgrade-impacts",
        "upgrade-bindings", "upgrade-rows", "upgrade-preview", "upgrade-submit",
        "upgrade-cancel", "upgrade-close", "upgrade-errors",
    )

    def _html(self) -> str:
        return (self.root / "index.html").read_text(encoding="utf-8")

    def _app(self) -> str:
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def _css(self) -> str:
        return (self.root / "style.css").read_text(encoding="utf-8")

    def test_version_panel_upgrade_dialog_and_outer_variable_ids(self):
        html = self._html()
        for element_id in self.VERSION_IDS + self.UPGRADE_IDS + ("outer-variable",):
            self.assertIn('id="' + element_id + '"', html, element_id)
        # Every port-bearing id is one of the registration dialog's own controls.
        self.assert_port_ids_are_registration_controls(html)
        panel = re.search(r'<section[^>]*id="version-panel"[^>]*>', html)
        self.assertIsNotNone(panel, "version-panel must be a section")
        self.assertIn("hidden", panel.group(0))
        for element_id in ("version-copy", "version-detach"):
            tag = re.search(r'<button[^>]*id="' + element_id + r'"[^>]*>', html)
            self.assertIsNotNone(tag, element_id)
            self.assertIn("hidden", tag.group(0), element_id + " hidden by default")
        dialog = re.search(r'<dialog[^>]*id="upgrade-dialog"[^>]*>', html)
        self.assertIsNotNone(dialog, "upgrade-dialog must be a native modal")
        self.assertIn("<dialog", dialog.group(0))
        self.assertIn('aria-labelledby="upgrade-dialog-title"', dialog.group(0))
        self.assertIn('id="upgrade-dialog-title"', html)
        # Panel lives in the inspector (not buried after it); dialog with the others.
        self.assertGreater(html.index('id="version-panel"'), html.index('id="error-list"'))
        self.assertLess(html.index('id="version-panel"'), html.index('id="publish-subgraph"'))
        self.assertGreater(html.index('id="upgrade-dialog"'), html.index('id="inspector"'))
        self.assertLess(html.index('id="upgrade-dialog"'), html.index('src="/app.mjs"'))

    def test_lock_predicate_and_version_render_wiring(self):
        app = self._app()
        self.assertIn("function isLockedView", app)
        self.assertIn("function editBlocked", app)
        blocked = function_body(app, "editBlocked")
        self.assertIn("documentBusy()", blocked)
        self.assertIn("isLockedView()", blocked)
        for symbol in (
            "renderVersionPanel", "node-upgrade-hint", "markerSignature",
            "boundaryHints", "bindingBadge", "data-port-label", "enclosingBinding",
            "renderOuterVariableSelect",
        ):
            self.assertIn(symbol, app, symbol)
        # The version panel buttons stay on documentBusy only: a locked view must
        # still allow copy / detach / upgrade (they are the locked-view actions).
        panel = function_body(app, "renderVersionPanel")
        self.assertIn("documentBusy()", panel)

    def test_edit_entries_use_the_lock_aware_block_predicate(self):
        app = self._app()
        for name in (
            "deleteSelected", "startWireDrag", "startMarquee", "createNode",
            "addSubgraphFromForm", "deleteSelectedModule", "deleteSelectedVariable",
            "applyVariableEdit", "wireVariable", "removePortAt",
            "addVariableFromForm", "renameSelectedVariable", "renderSolveToggle",
            "renderVariableControls", "renderModuleControls", "renderGroupControls",
            "openPublishDialog", "openInsertDialog",
        ):
            body = function_body(app, name)
            self.assertIn("editBlocked", body, name + " must gate edits with editBlocked")
        # toggleSolve / groupSelection keep their serialized documentBusy guard
        # (existing contract assertions) and additionally refuse a locked view.
        for name in ("toggleSolve", "groupSelection"):
            body = function_body(app, name)
            self.assertIn("documentBusy", body, name)
            self.assertIn("editBlocked", body, name)
        # Escape stays ahead of the busy guard and Ctrl+S / selection are preserved.
        keys = function_body(app, "onGlobalKeydown")
        self.assertLess(keys.index('"Escape"'), keys.index("documentBusy()"))
        self.assertIn("saveModel", keys)

    def test_canvas_badge_upgrade_hint_and_port_labels(self):
        app = self._app()
        module = function_body(app, "moduleNode")
        for fragment in ("node-name", "node-eyebrow", "子图", "bindingBadge", "node-upgrade-hint"):
            self.assertIn(fragment, module, fragment)
        # Bound nodes carry the data-bound marker and keep a <title>.
        self.assertIn("data-bound", module)
        port = function_body(app, "subgraphPort")
        self.assertIn("data-port-label", port)
        self.assertIn("inputLabels", port)
        # Derived ports stay display-only: no new listener on the port circle.
        self.assertNotIn("addEventListener", port)
        redraw = function_body(app, "redrawGraph")
        self.assertIn("boundaryHints", redraw)
        self.assertIn("layoutScope", redraw)
        signature = function_body(app, "currentGraphSignature")
        self.assertIn("markerSignature", signature)

    def test_copy_detach_upgrade_and_outer_variable_actions(self):
        app = self._app()
        for symbol in (
            "editCopy", "detachBinding", "openUpgradeDialog", "submitUpgrade",
            "renderUpgradeDiff", "renderOuterVariableSelect",
        ):
            self.assertIn("function " + symbol, app, symbol)
        copy_body = function_body(app, "editCopy")
        self.assertIn("/api/subgraphs/edit-copy", copy_body)
        self.assertIn("adoptApplied", copy_body)
        self.assertIn("originHints", copy_body)
        detach_body = function_body(app, "detachBinding")
        self.assertIn("/api/subgraphs/detach", detach_body)
        self.assertIn("adoptApplied", detach_body)
        upgrade_body = function_body(app, "submitUpgrade")
        self.assertIn("/api/subgraphs/upgrade", upgrade_body)
        self.assertIn("expected", upgrade_body)
        # Outer-variable dropdown lists visible-but-not-local names and reuses
        # the existing selectVariable click-to-connect mode (no direct doc edit).
        outer = function_body(app, "renderOuterVariableSelect")
        self.assertIn("visibleVariables", outer)
        self.assertIn("isLockedView", outer)
        self.assertIn("state.path.length", outer)
        self.assertIn("selectVariable", app)
        # Publish rows carry key/direction and compact same-direction reorder controls.
        rows = function_body(app, "renderPublishRows")
        self.assertIn("上移", rows)
        self.assertIn("下移", rows)
        self.assertIn("data-direction", rows)
        self.assertIn("data-key", rows)
        self.assertIn("row-up", rows)
        self.assertIn("row-down", rows)

    def test_upgrade_render_uses_real_diff_and_binding_shapes(self):
        app = self._app()
        diff_body = function_body(app, "renderUpgradeDiff")
        # diff_interfaces renamed entries are {from,to}; reordered is a boolean.
        self.assertIn(".from", diff_body)
        self.assertIn(".to", diff_body)
        self.assertNotIn("r.oldName", diff_body)
        self.assertIn("reordered === true", diff_body)
        # outputImpacts readers are objects carrying a path.
        self.assertIn("x.readers", diff_body)
        self.assertIn(".path", diff_body)
        rows_body = function_body(app, "renderUpgradeRows")
        # The bound variable is binding.name; keptBinding is a boolean flag, never a name.
        self.assertIn("binding.name", rows_body)
        self.assertNotIn("p.keptBinding ||", rows_body)
        self.assertIn('p.status === "kept"', rows_body)

    def test_global_keydown_isolates_all_modals(self):
        app = self._app()
        keys = function_body(app, "onGlobalKeydown")
        # One unconditional modal guard isolates every native dialog from the
        # window shortcuts (Delete/Escape/Ctrl+S), in both locked and normal views.
        for predicate in (
            "opDialogOpen()", "publishDialogOpen()",
            "insertDialogOpen()", "upgradeDialogOpen()",
            "operatorDialogOpen()", "subgraphCopyDialogOpen()",
        ):
            self.assertIn(predicate, keys, predicate)
        pos = keys.index("subgraphCopyDialogOpen()")
        # The early return precedes every shortcut that could leak to the canvas.
        self.assertLess(pos, keys.index("saveModel"))
        self.assertLess(pos, keys.index("exitScope"))
        self.assertLess(pos, keys.index("deleteSelected()"))
        guard_start = keys.rfind("if (", 0, pos)
        guard_end = keys.index("}", pos)
        guard = keys[guard_start:guard_end]
        self.assertIn("return", guard)
        # Isolation is pure dialog state, not narrowed by lock/busy: same in both views.
        self.assertNotIn("isLockedView", guard)
        self.assertNotIn("editBlocked", guard)

    def test_outer_variable_control_is_hidden_by_default_with_help(self):
        html = self._html()
        wrap = re.search(r'<div[^>]*id="outer-variable-wrap"[^>]*>', html)
        self.assertIsNotNone(wrap, "outer-variable-wrap missing")
        self.assertIn("hidden", wrap.group(0))
        select = re.search(r'<select[^>]*id="outer-variable"[^>]*>', html)
        self.assertIsNotNone(select)
        self.assertIn("disabled", select.group(0))
        # One short help sentence exists in the panel.
        self.assertIn("外层变量", html)

    def test_help_and_readme_document_versioned_subgraphs(self):
        html = self._html()
        self.assertIn('id="palette-library-list"', html)
        readme = (Path(__file__).parent.parent / "README.md").read_text(encoding="utf-8")
        for fragment in (
            "VARI_AI_LIBRARY_DIR", "portOrder", "组合模块", "升级", "副本", "解除关联",
            "外层变量",
        ):
            self.assertIn(fragment, readme, fragment)


class VersionedSubgraphFinalFixContractTests(StaticTestCase):
    """Publish-target metadata, session origin hints and stale target rows."""

    def _app(self):
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def test_origin_hints_use_success_origin_and_are_cleared_on_delete_and_load(self):
        app = self._app()
        copy_body = function_body(app, "editCopy")
        self.assertIn("copy.origin", copy_body)
        self.assertIn("originHintFrom", copy_body)
        self.assertIn("originHints", copy_body)
        detach_body = function_body(app, "detachBinding")
        self.assertIn("payload.detached", detach_body)
        self.assertIn("originHintFrom", detach_body)
        self.assertIn("originHints", detach_body)
        self.assertIn("adoptApplied", detach_body)
        load_body = function_body(app, "load")
        self.assertIn("originHints.clear()", load_body)
        delete_body = function_body(app, "deleteSelectedModule")
        self.assertIn("pruneOriginHints", delete_body)
        self.assertIn("selected.name", delete_body)

    def test_publish_target_switch_uses_library_metadata_and_clears_stale_rows(self):
        app = self._app()
        for symbol in (
            "onPublishTargetChange", "publishTargetOptions",
            "switchPublishTarget", "publishMetadataWarning",
        ):
            self.assertIn(symbol, app, symbol)
        self.assertIn('els.publishTarget.addEventListener("change", onPublishTargetChange)', app)
        change_body = function_body(app, "onPublishTargetChange")
        self.assertIn("switchPublishTarget", change_body)
        self.assertIn("els.publishName.value", change_body)
        self.assertIn("els.publishCategory.value", change_body)
        self.assertIn("renderPublishRows", change_body)
        self.assertIn("renderPublishDiff", change_body)
        self.assertIn("syncPublishSubmit", change_body)
        open_body = function_body(app, "openPublishDialog")
        self.assertIn("publishTargetOptions", open_body)
        self.assertIn("newDraft", open_body)
        preview_body = function_body(app, "requestPublishPreview")
        self.assertIn("renderPublishDiff(preview, body)", preview_body)
        diff_body = function_body(app, "renderPublishDiff")
        self.assertIn("publishMetadataWarning", diff_body)



class DirectCanvasTask2ContractTests(StaticTestCase):
    """Task 2: multi-selection, gestures, position overrides, copy and PUT."""

    def _app(self) -> str:
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def _html(self) -> str:
        return (self.root / "index.html").read_text(encoding="utf-8")

    def _css(self) -> str:
        return (self.root / "style.css").read_text(encoding="utf-8")

    def _selection(self) -> str:
        return (self.root / "selection.mjs").read_text(encoding="utf-8")

    def _positions(self) -> str:
        return (self.root / "positions.mjs").read_text(encoding="utf-8")

    def _body(self, source: str, name: str, asynchronous: bool = False) -> str:
        prefix = ("async " if asynchronous else "") + "function " + name + "("
        start = source.index(prefix)
        brace = source.index(") {", start)
        body_start = source.index("\n", brace) + 1
        end = source.index("\n}\n", body_start)
        return source[body_start:end]

    def _imported(self, source: str, module: str) -> str:
        match = re.search(r'import\s*\{(.*?)\}\s*from\s*"' + re.escape(module) + r'"', source, re.S)
        self.assertIsNotNone(match, f"import from {module} missing")
        return match.group(1)

    def test_pure_modules_export_the_task2_api(self):
        selection = self._selection()
        positions = self._positions()
        app = self._app()
        for symbol in (
            "emptySelection", "selectionKey", "normalizeSelection", "itemInSelection",
            "toggleSelection", "singleSelection", "soleSelection", "pruneSelection",
            "itemsInRect", "groupSelectionInfo", "selectionSummary",
        ):
            self.assertRegex(selection, r"export function " + symbol + r"\b", symbol)
        self.assertIn(
            'export const GROUP_DRAFT_HINT = "框选范围内有草稿节点，请先完成连线后再建子图";',
            selection,
        )
        for fragment in ('from "./doc.mjs"', "visibleVariables", "getScope", "isSubgraph"):
            self.assertIn(fragment, selection, fragment)
        for symbol in (
            "positionKey", "applyPositions", "withMovedItems", "clearScopePositions", "stableFrame",
            "pruneScopePositions", "offsetVariablePositions", "groupCenterPosition",
        ):
            self.assertRegex(positions, r"export function " + symbol + r"\b", symbol)
        for source in (selection, positions):
            self.assertNotIn("document.", source)
            self.assertNotIn("window.", source)
        clipboard_import = self._imported(app, "./clipboard.mjs")
        for symbol in ("captureClipboard", "pasteClipboard"):
            self.assertIn(symbol, clipboard_import, symbol)
        selection_import = self._imported(app, "./selection.mjs")
        for symbol in (
            "emptySelection", "normalizeSelection", "itemInSelection", "toggleSelection",
            "singleSelection", "soleSelection", "pruneSelection", "itemsInRect",
            "groupSelectionInfo",
        ):
            self.assertIn(symbol, selection_import, symbol)
        positions_import = self._imported(app, "./positions.mjs")
        for symbol in (
            "positionKey", "applyPositions", "withMovedItems", "clearScopePositions", "stableFrame",
            "pruneScopePositions", "offsetVariablePositions", "groupCenterPosition",
        ):
            self.assertIn(symbol, positions_import, symbol)
        self.assertNotIn("const GROUP_DRAFT_HINT", app)
        self.assertNotIn("框选范围内有草稿节点", app)

    def test_state_uses_unified_selection_and_page_only_maps(self):
        app = self._app()
        for dead in ("state.selected", "state.marqueeNames", "state.marqueePath", "state.marqueeHint"):
            self.assertNotIn(dead, app, dead)
        for fragment in (
            "selection: []", "positions: new Map()", "frame: null", "clipboard: null",
            "pointerDrag: null", "ignoreClick: false", "state.marqueeDrag",
        ):
            self.assertIn(fragment, app, fragment)
        set_sel = self._body(app, "setSelection")
        for fragment in ("applySelectionState(items, source)", "render()", "return next"):
            self.assertIn(fragment, set_sel, fragment)
        self.assertNotIn("normalizeSelection", set_sel)
        self.assertIn("function applySelectionState(items, source)", app)
        transition = self._body(app, "applySelectionState")
        for fragment in (
            "normalizeSelection", "state.selection", "rememberFront",
            "onSelectionChanged(previous, next, source)",
        ):
            self.assertIn(fragment, transition, fragment)
        self.assertNotIn("render()", transition, "shared transition must not repaint inside render")
        self.assertIn("function onSelectionChanged(previous, next, source)", app)
        for name in ("selectedVariable", "selectedModule", "selectedSubgraph"):
            self.assertIn("soleSelection(state.selection", self._body(app, name), name)
        self.assertIn("itemInSelection", self._body(app, "isSelected"))
        self.assertIn("function reconcileSelection", app)
        reconcile = self._body(app, "reconcileSelection")
        self.assertIn("pruneSelection", reconcile)
        self.assertIn('applySelectionState([], "reconcile")', reconcile)
        self.assertIn('applySelectionState(pruned, "reconcile")', reconcile)
        self.assertNotIn("state.selection =", reconcile, "reconcile must use the shared selection transition")
        self.assertNotIn("render()", reconcile, "reconcile runs inside a repaint and must not recurse")

    def test_frame_viewport_subtracts_only_canvas_padding(self):
        css = self._css()
        app = self._app()
        canvas = css_rule(css, r"#canvas")
        self.assertIn("padding: 12px", canvas)
        self.assertRegex(app, r"const CANVAS_GUTTER = 24;")
        apply_frame = self._body(app, "applyFrame")
        viewport_box = self._body(app, "effectiveViewport")
        # The content box is computed once in effectiveViewport and shared by
        # applyFrame, setFrameView and zoom/fit; it subtracts only the gutter.
        self.assertIn("effectiveViewport()", apply_frame)
        self.assertIn("els.canvas.clientWidth - CANVAS_GUTTER", viewport_box)
        self.assertIn("els.canvas.clientHeight - CANVAS_GUTTER", viewport_box)
        self.assertIn("Math.max(1", viewport_box)
        self.assertNotIn("2 * GRAPH_PADDING", apply_frame)

    def test_arrange_button_css_positions_and_frame_contract(self):
        html = self._html()
        css = self._css()
        app = self._app()
        button = (
            '<button id="arrange" type="button" disabled title="清除当前作用域的手动位置，恢复自动整理（不保存到模型）">'
            "自动整理</button>"
        )
        self.assertIn(button, html)
        self.assertEqual(html.count('id="arrange"'), 1)
        rule = css_rule(css, r"#canvas \.graph")
        self.assertIn("margin: 0", rule)
        self.assertNotIn("margin: auto", rule)
        self.assertIn("pointer-events: none", css_rule(css, r"\.graph \.drag-ghost"))
        self.assertIn("var(--accent)", css_rule(css, r"\.graph \.drag-ghost-box"))
        self.assertRegex(css, r"#arrange:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)")
        arrange_button = self._body(app, "renderArrangeButton")
        for fragment in (
            "state.positions", "els.arrange.disabled", "title", "documentBusy", "arrangeBusyReason",
        ):
            self.assertIn(fragment, arrange_button, fragment)
        arrange = self._body(app, "arrangeScope")
        for fragment in (
            "clearScopePositions", "state.frame = null", "state.positions", "render()",
            "documentBusy", "arrangeBusyReason", "renderErrors",
        ):
            self.assertIn(fragment, arrange, fragment)
        self.assertNotIn("putModel", arrange)
        self.assertIn('els.arrange.addEventListener("click", arrangeScope)', app)
        self.assertIn("renderArrangeButton()", self._body(app, "render"))
        # Busy updates the button without a full repaint; arranging after a drag
        # resets the canvas scroll only after the fresh auto frame is painted.
        self.assertIn("renderArrangeButton()", self._body(app, "renderBusy"))
        self.assertLess(arrange.index("render()"), arrange.index("els.canvas.scrollLeft = 0"))
        self.assertIn("els.canvas.scrollTop = 0", arrange)
        busy_reason = self._body(app, "arrangeBusyReason")
        self.assertIn("正在同步修改，暂时不能自动整理", busy_reason)
        self.assertIn("正在保存模型，暂时不能自动整理", busy_reason)
        redraw = self._body(app, "redrawGraph")
        for fragment in ("layoutScope", "applyPositions", "state.positions", "state.path", "currentGraphSignature"):
            self.assertIn(fragment, redraw, fragment)
        frame = self._body(app, "frameGraph")
        for fragment in ("applyFrame", "graphContentBox", "state.frame"):
            self.assertIn(fragment, frame, fragment)
        apply_frame = self._body(app, "applyFrame")
        for fragment in (
            "stableFrame", "state.frame", "shiftX", "scrollLeft", "scrollTop",
        ):
            self.assertIn(fragment, apply_frame, fragment)
        self.assertIn("viewBox", self._body(app, "setFrameView"))
        self.assertIn("unionBBox", self._body(app, "graphContentBox"))
        self.assertNotIn("state.selection", self._body(app, "currentGraphSignature"))
        for name in ("load", "enterSubgraph", "exitScope", "goToDepth"):
            self.assertIn("state.frame = null", self._body(app, name), name)

    def test_selection_entrypoints_and_render_callbacks(self):
        app = self._app()
        for name in ("renderInspector", "renderGroupControls", "renderPublishButton"):
            self.assertIn("state.selection", self._body(app, name), name)
        self.assertIn("soleSelection(state.selection", self._body(app, "renderInspector"))
        self.assertIn("soleSelection(state.selection", self._body(app, "renderPublishButton"))
        group = self._body(app, "renderGroupControls")
        for fragment in (
            "groupSelectionInfo(state.selection", "info.names", "info.count", "info.hint",
            "els.groupSelection.disabled", "editBlocked",
        ):
            self.assertIn(fragment, group, fragment)
        group_sel = self._body(app, "groupSelection")
        for fragment in ("groupSelectionInfo", "setSelection(", 'kind: "subgraph"', "names"):
            self.assertIn(fragment, group_sel, fragment)
        self.assertIn("setSelection(", self._body(app, "applyErrorJump"))
        self.assertIn("setSelection(", self._body(app, "enterSubgraph"))
        self.assertIn("setSelection(", self._body(app, "exitScope"))

    def test_gesture_and_copy_entrypoints_gate_on_edit_blocked(self):
        app = self._app()
        for name in (
            "startPointerDrag", "startCopyGesture", "pasteClipboardAt", "copySelectionKey",
            "arrangeScope", "startMarquee", "deleteSelected", "applyCopyPlan",
        ):
            body = self._body(app, name, asynchronous=(name == "applyCopyPlan"))
            self.assertIn("editBlocked", body, name)
        # Multi-select is no longer hard-blocked: the existing entry keeps its
        # guards and both single-selection branches, and delegates a multi
        # selection to the atomic batch transaction. Detailed batch behavior
        # (flush re-validation, save/undo, rollback, drafts) lives in tests/js.
        delete = self._body(app, "deleteSelected")
        for fragment in (
            "editBlocked", "state.selection.length > 1", "deleteSelectedBatch()",
            "deleteSelectedModule", "deleteSelectedVariable", "selectedNode()",
            "selectedVariable()",
        ):
            self.assertIn(fragment, delete, fragment)
        self.assertNotIn("多选时暂不支持批量删除", delete)
        batch = self._body(app, "deleteSelectedBatch", asynchronous=True)
        self.assertIn("removeSelection", batch)
        # The top remove button shares the entry and offers a multi tooltip.
        self.assertIn('els.removeNode.addEventListener("click", deleteSelected)', app)
        self.assertIn("删除选中项", self._body(app, "renderModuleControls"))

    def test_pointer_gesture_symbols_and_drag_ghost(self):
        app = self._app()
        for symbol in (
            "startItemDrag", "startPointerDrag", "startCopyGesture", "copyDragGhost",
            "syncPointerDrag", "cancelPointerDrag", "onPointerDragMove", "onPointerDragEnd",
            "onPointerDragCancel",
        ):
            self.assertIn("function " + symbol, app, symbol)
        for fragment in (
            'addEventListener("pointermove"', 'addEventListener("pointerup"',
            'addEventListener("pointercancel"', 'addEventListener("blur"',
            "state.ignoreClick", "withMovedItems", "copyDestinationPositions",
            "drag-ghost-box", "drag-ghost",
        ):
            self.assertIn(fragment, app, fragment)
        variable = self._body(app, "variableNode")
        for fragment in (
            'addEventListener("click"', 'addEventListener("pointerdown"',
            "startWireDrag(variable.name, origin, event)",
            "startItemDrag", "ignoreClick",
        ):
            self.assertIn(fragment, variable, fragment)
        # Plain move vs Ctrl/Cmd copy is decided inside the shared item drag,
        # not in the variable pointerdown branch (the body always starts a drag).
        item_drag = self._body(app, "startItemDrag")
        self.assertIn("event.ctrlKey", item_drag)
        self.assertIn("event.metaKey", item_drag)
        module = self._body(app, "moduleNode")
        for fragment in (
            'addEventListener("click"', 'addEventListener("pointerdown"',
            "startItemDrag", "ignoreClick", "dblclick",
        ):
            self.assertIn(fragment, module, fragment)
        sync = self._body(app, "syncPointerDrag")
        for fragment in (
            "withMovedItems", "startPositions", "startLayout", "state.positions",
            "previewMovedGroups", "ghost", "transform",
        ):
            self.assertIn(fragment, sync, fragment)
        self.assertNotIn("render()", sync, "a move drag must not rebuild the SVG before pointerup")
        self.assertNotIn("render()", self._body(app, "onPointerDragMove"))
        cancel = self._body(app, "cancelPointerDrag")
        for fragment in ("state.pointerDrag = null", "startPositions", ".remove()", "render()"):
            self.assertIn(fragment, cancel, fragment)
        self.assertIn("clearMovedPreview", cancel)
        start = self._body(app, "startPointerDrag")
        for fragment in ("editBlocked", "startCopyGesture", "setSelection", "startLayout"):
            self.assertIn(fragment, start, fragment)
        copy_g = self._body(app, "startCopyGesture")
        for fragment in ("editBlocked", "copyDragGhost", '"copy"'):
            self.assertIn(fragment, copy_g, fragment)
        ghost = self._body(app, "copyDragGhost")
        for fragment in ("drag-ghost", "startLayout", "drag-ghost-box"):
            self.assertIn(fragment, ghost, fragment)
        # Layering: moved/placed items are raised in paint order without any
        # inner SVG rebuild; selection stays on top and the remembered front
        # order survives the next full repaint.
        for name in (
            "previewMovedGroups", "clearMovedPreview", "orderGraphLayers", "rememberFront", "findGraphGroup",
        ):
            self.assertIn("function " + name, app, name)
        self.assertIn("front: []", app)
        self.assertIn("rememberFront", self._body(app, "applySelectionState"))
        self.assertIn("orderGraphLayers", self._body(app, "applyGraphSelection"))
        self.assertIn("orderGraphLayers", self._body(app, "drawGraph"))
        self.assertIn("previewMovedGroups", self._body(app, "syncPointerDrag"))
        self.assertIn("movedContentBox", self._body(app, "syncPointerDrag"))
        self.assertIn("applyFrame", self._body(app, "syncPointerDrag"))
        self.assertIn("clearMovedPreview", self._body(app, "onPointerDragEnd"))
        self.assertIn("startFrame", self._body(app, "startPointerDrag"))
        self.assertIn("setFrameView", self._body(app, "cancelPointerDrag"))
        self.assertIn("function movedContentBox", app)

    def test_clipboard_keyboard_and_copy_transaction_contract(self):
        app = self._app()
        build = self._body(app, "buildCopyPlan")
        for fragment in (
            "captureClipboard(state.doc, state.path", "normalizeSelection(items)", "state.drafts",
            "state.bindings", "currentScopeShapes()", "pasteClipboard(state.doc, state.path", "names",
        ):
            self.assertIn(fragment, build, fragment)
        paste_plan = self._body(app, "pasteFromClipboardPlan")
        for fragment in (
            "state.clipboard", ".snapshot", "pasteClipboard(state.doc, state.path", "state.drafts", "names",
        ):
            self.assertIn(fragment, paste_plan, fragment)
        copy_key = self._body(app, "copySelectionKey")
        for fragment in (
            "editBlocked", "state.selection", "captureClipboard(", "currentScopeShapes()",
            "state.clipboard = { snapshot", "step: 0", "renderErrors",
        ):
            self.assertIn(fragment, copy_key, fragment)
        paste_at = self._body(app, "pasteClipboardAt")
        for fragment in (
            "editBlocked", "pasteFromClipboardPlan", "copyDestinationPositions", "applyCopyPlan",
            "state.clipboard", "24", "step", "renderErrors",
        ):
            self.assertIn(fragment, paste_at, fragment)
        apply = self._body(app, "applyCopyPlan", asynchronous=True)
        for fragment in (
            "editBlocked", "plan.ok !== true", "plan.needsPut",
            'putModel(() => withoutDrafts(plan.doc, plan.drafts), "copy")',
            "adoptShapes(payload)", "state.drafts = new Set(plan.drafts)",
            "withDrafts(payload.doc, plan.doc)", "state.docVersion += 1", "originHints",
            "state.positions", 'setSelection(plan.selection, "action")', "renderErrors",
            "pinCurrentScopePositions", "pinnedPositions",
            "state.doc = previous.doc", "state.drafts = new Set(previous.drafts)",
            "state.docVersion = previous.docVersion", "state.positions = new Map(previous.positions)",
            "state.originHints = new Map(previous.originHints)",
            'applySelectionState(previous.selection, "restore")', "previous.selection",
        ):
            self.assertIn(fragment, apply, fragment)
        self.assertNotIn("withoutDrafts(plan.doc)", app,
                         "copy PUT must strip plan.drafts (old drafts + draft copies)")
        self.assertNotIn("state.selection =", apply, "rollback must use the shared selection transition")
        for name in ("adoptApplied", "createNode", "addSubgraphFromForm"):
            self.assertIn("pinCurrentScopePositions", self._body(app, name), name)
        dest = self._body(app, "copyDestinationPositions")
        for fragment in ("normalizeSelection", "plan.selection", "positionKey", "new Map(state.positions)"):
            self.assertIn(fragment, dest, fragment)
        self.assertIn("function snapshotSelection", app)
        self.assertIn("snapshotSelection()", app)

    def test_drop_point_placement_and_reveal_contract(self):
        app = self._app()
        point = self._body(app, "canvasPointFromClient")
        for fragment in ("getScreenCTM()", "DOMPoint", "matrixTransform", ".inverse()", "clientX", "clientY"):
            self.assertIn(fragment, point, fragment)
        inside = self._body(app, "insideCanvasClient")
        for fragment in ("getBoundingClientRect()", "clientWidth", "clientHeight", "clientX", "clientY"):
            self.assertIn(fragment, inside, fragment)
        drop = self._body(app, "defaultDropPoint")
        for fragment in ("clientWidth", "clientHeight", "canvasPointFromClient"):
            self.assertIn(fragment, drop, fragment)
        place = self._body(app, "placeItemAt")
        for fragment in ("state.positions", "positionKey", '"center"', '"topLeft"', "state.path"):
            self.assertIn(fragment, place, fragment)
        select = self._body(app, "selectAndLocate")
        for fragment in ("setSelection([item]", "revealSelection"):
            self.assertIn(fragment, select, fragment)
        reveal = self._body(app, "revealSelectionIfClipped")
        for fragment in ("getBoundingClientRect", "scrollLeft", "scrollTop"):
            self.assertIn(fragment, reveal, fragment)
        self.assertNotIn("scrollIntoView", app)
        self.assertNotIn("function revealSelection(", app, "dead center helper was removed")
        self.assertIn('setSelection([], "blank")', app)
        self.assertIn("itemsInRect", self._body(app, "onMarqueeEnd"))
        self.assertIn('setSelection([], "escape")', self._body(app, "onGlobalKeydown"))

    def test_keyboard_clipboard_and_escape_guards(self):
        app = self._app()
        keys = self._body(app, "onGlobalKeydown")
        self.assertLess(keys.index("opDialogOpen()"), keys.index("copySelectionKey"))
        self.assertLess(keys.index("upgradeDialogOpen()"), keys.index("copySelectionKey"))
        self.assertIn("state.pointerDrag", keys)
        self.assertLess(keys.index("state.pointerDrag"), keys.index("saveModel"))
        self.assertLess(keys.index("state.pointerDrag"), keys.index("copySelectionKey"))
        self.assertIn("cancelPointerDrag", keys)
        self.assertIn("isFormControl", keys)
        self.assertLess(keys.index("isFormControl"), keys.index("copySelectionKey"))
        self.assertLess(keys.index("isFormControl"), keys.index("pasteClipboardAt"))
        main_escape = keys.rfind('"Escape"')
        self.assertGreater(main_escape, keys.index("pasteClipboardAt"))
        self.assertLess(main_escape, keys.index("documentBusy()"))
        self.assertLess(keys.index("cancelMarqueeDrag"), keys.index('setSelection([], "escape")'))
        self.assertLess(keys.index('setSelection([], "escape")'), keys.index("exitScope()"))
        self.assertLess(keys.index("cancelPointerDrag"), keys.index('setSelection([], "escape")'))
        self.assertIn("deleteSelected()", keys)
        self.assertNotIn("clearMarqueeSelection", app)
        self.assertNotIn("applyMarqueeHighlight", app)




class DirectCanvasTask3ContractTests(StaticTestCase):
    """Task 3: searchable component palette, drop dialogs and HTTP op origin."""

    def _app(self) -> str:
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def _html(self) -> str:
        return (self.root / "index.html").read_text(encoding="utf-8")

    def _css(self) -> str:
        return (self.root / "style.css").read_text(encoding="utf-8")

    def _palette(self) -> str:
        return (self.root / "palette.mjs").read_text(encoding="utf-8")

    def _body(self, source: str, name: str, asynchronous: bool = False) -> str:
        prefix = ("async " if asynchronous else "") + "function " + name + "("
        start = source.index(prefix)
        brace = source.index(") {", start)
        body_start = source.index("\n", brace) + 1
        end = source.index("\n}\n", body_start)
        return source[body_start:end]

    def _imported(self, source: str, module: str) -> str:
        match = re.search(r'import\s*\{(.*?)\}\s*from\s*"' + re.escape(module) + r'"', source, re.S)
        self.assertIsNotNone(match, f"import from {module} missing")
        return match.group(1)

    def test_palette_and_dialog_ids_exist_without_port_in_any_id(self):
        html = self._html()
        for element_id in (
            "palette", "palette-toggle", "palette-search", "palette-clear",
            "palette-status", "palette-empty",
            "builtin-ops", "builtin-toggle", "builtin-op-list",
            "shape-ops", "shape-toggle", "shape-op-list",
            "palette-subgraphs", "subgraph-toggle", "palette-subgraph-list",
            "palette-library", "library-toggle", "palette-library-list",
            "operator-dialog", "operator-dialog-title", "operator-name",
            "operator-fields", "operator-errors", "operator-submit",
            "operator-cancel", "operator-close",
            "subgraph-copy-dialog", "subgraph-copy-title", "subgraph-copy-form",
            "subgraph-copy-name", "subgraph-copy-content", "subgraph-copy-summary",
            "subgraph-copy-errors", "subgraph-copy-submit", "subgraph-copy-cancel",
            "subgraph-copy-close",
        ):
            self.assertIn('id="' + element_id + '"', html, element_id)
        for old_id in (
            "library-panel", "library-status", "library-category", "library-module",
            "library-version", "library-insert", "library-help",
        ):
            self.assertNotIn('id="' + old_id + '"', html, old_id)
        self.assert_port_ids_are_registration_controls(html)
        shell = html.index('id="shell"')
        self.assertLess(shell, html.index('id="palette"'))
        self.assertLess(html.index('id="palette"'), html.index('id="canvas"'))
        self.assertLess(html.index('id="toolbar"'), html.index('id="palette-toggle"'))
        self.assertLess(html.index('id="palette-toggle"'), shell)
        toggle = re.search(r'<button[^>]*id="palette-toggle"[^>]*>', html)
        self.assertIsNotNone(toggle)
        self.assertIn('aria-controls="palette"', toggle.group(0))
        self.assertIn('aria-expanded="true"', toggle.group(0))
        search = re.search(r'<input[^>]*id="palette-search"[^>]*>', html)
        self.assertIsNotNone(search)
        self.assertIn('type="search"', search.group(0))
        status = re.search(r'<[^>]*id="palette-status"[^>]*>', html)
        self.assertIsNotNone(status, "palette-status missing")
        self.assertIn('aria-live="polite"', status.group(0))
        for group_id, button_id, list_id in (
            ("builtin-ops", "builtin-toggle", "builtin-op-list"),
            ("shape-ops", "shape-toggle", "shape-op-list"),
            ("palette-subgraphs", "subgraph-toggle", "palette-subgraph-list"),
            ("palette-library", "library-toggle", "palette-library-list"),
        ):
            self.assertIn('id="' + group_id + '"', html)
            header = re.search(r'<button[^>]*id="' + button_id + r'"[^>]*>', html)
            self.assertIsNotNone(header, button_id)
            self.assertIn('aria-controls="' + list_id + '"', header.group(0))
            self.assertIn('aria-expanded="true"', header.group(0))
            self.assertLess(html.index('id="' + button_id + '"'), html.index('id="' + list_id + '"'))
        for dialog_id, title_id, hook_ids in (
            ("operator-dialog", "operator-dialog-title", (
                "operator-name", "operator-fields", "operator-errors",
                "operator-submit", "operator-cancel", "operator-close",
            )),
            ("subgraph-copy-dialog", "subgraph-copy-title", (
                "subgraph-copy-form", "subgraph-copy-name", "subgraph-copy-content",
                "subgraph-copy-summary", "subgraph-copy-errors",
                "subgraph-copy-submit", "subgraph-copy-cancel", "subgraph-copy-close",
            )),
        ):
            tag = re.search(r'<dialog[^>]*id="' + dialog_id + r'"[^>]*>', html)
            self.assertIsNotNone(tag, dialog_id)
            self.assertTrue(tag.group(0).startswith("<dialog"))
            self.assertIn('aria-labelledby="' + title_id + '"', tag.group(0))
            self.assertGreater(html.index('id="' + dialog_id + '"'), html.index('id="inspector"'))
            self.assertLess(html.index('id="' + dialog_id + '"'), html.index('src="/app.mjs"'))
            for hook in hook_ids:
                self.assertIn('id="' + hook + '"', html, hook)

    def test_palette_module_exports_and_shell_imports(self):
        palette = self._palette()
        for symbol in ("nextNodeName", "operatorFieldValues", "paletteView"):
            self.assertRegex(palette, r"export function " + symbol + r"\b", symbol)
        for fragment in ('from "./doc.mjs"', 'from "./subgraph.mjs"', "isSubgraph", "bindingAt"):
            self.assertIn(fragment, palette, fragment)
        self.assertNotIn("document.", palette)
        self.assertNotIn("window.", palette)
        app = self._app()
        imported = self._imported(app, "./palette.mjs")
        for symbol in ("paletteView", "nextNodeName", "operatorFieldValues"):
            self.assertIn(symbol, imported, symbol)
        clipboard_import = self._imported(app, "./clipboard.mjs")
        for symbol in ("captureClipboard", "pasteClipboard", "copyName"):
            self.assertIn(symbol, clipboard_import, symbol)
        view_state = self._body(app, "paletteViewState")
        for fragment in (
            "paletteView(", "state.ops", "currentScope()", "state.path", "state.bindings",
            "state.library", "state.drafts.size", "documentBusy()", "isLockedView()",
            "state.paletteQuery",
        ):
            self.assertIn(fragment, view_state, fragment)
        open_operator = self._body(app, "openOperatorDialog")
        for fragment in (
            "catalogEntry(op)", "catalogFields(op)", "catalogDefaults(op)",
            "nextNodeName(op, currentOccupiedModuleNames())", "fieldRow(defaults, field)",
            "els.operatorFields.replaceChildren", "showModal()", "els.operatorName.focus()",
        ):
            self.assertIn(fragment, open_operator, fragment)
        raw_fields = self._body(app, "collectOperatorRawFields")
        for fragment in (
            "input[data-field]", "fieldType(", "readFieldValue(input, type)",
            "Boolean(parsed)", "raw[input.dataset.field]",
        ):
            self.assertIn(fragment, raw_fields, fragment)
        submit_operator = self._body(app, "submitOperatorDialog")
        for fragment in (
            "operatorFieldValues(ctx.fields, collectOperatorRawFields())",
            "currentOccupiedModuleNames().has(name)",
            "addModule(draft, state.path, name, ctx.op, [], [], result.values)",
            "state.drafts.add(draftKey(path, name))",
            'placeItemAt(item, point, "center")',
            "selectAndLocate(item)",
            "clearPendingDrop()",
            "closeOperatorDialog(true)",
        ):
            self.assertIn(fragment, submit_operator, fragment)
        for forbidden in (
            "putModel", "markServerChanged", "docVersion", "state.selection =",
            "state.positions =", "openConfirm",
        ):
            self.assertNotIn(forbidden, submit_operator, forbidden)
        self.assertLess(
            submit_operator.index("state.drafts.add"),
            submit_operator.index("placeItemAt(item, point"),
        )
        self.assertLess(
            submit_operator.index("placeItemAt(item, point"),
            submit_operator.index("selectAndLocate(item)"),
        )

    def test_palette_state_render_and_search_contract(self):
        app = self._app()
        for fragment in (
            "paletteOpen: true", 'paletteQuery: ""',
            "paletteCollapsed: { builtin: false, shape: false, subgraphs: false, library: false }",
            "paletteDrag: null", "paletteSuppressClick: false", "pendingDrop: null",
        ):
            self.assertIn(fragment, app, fragment)
        render = self._body(app, "render")
        self.assertNotIn("renderPalette()", render, "renderBusy already repaints the palette")
        self.assertTrue(render.rstrip().endswith("renderOuterVariableSelect();"))
        self.assertIn("renderPalette()", self._body(app, "renderBusy"))
        self.assertNotIn("renderLibrary", app)
        for dead in (
            "libraryPanel", "libraryStatus", "libraryCategory", "els.libraryModule",
            "libraryVersion", "libraryInsert", "libraryHelp", "librarySig",
            "populateLibraryOptions", "populateModuleOptions", "populateVersionOptions",
        ):
            self.assertNotIn(dead, app, dead)
        render_palette = self._body(app, "renderPalette")
        for fragment in ("els.palette.hidden", "aria-expanded", "renderPaletteResults()", "renderPublishButton()"):
            self.assertIn(fragment, render_palette, fragment)
        for forbidden in ("render()", ".focus()", "replaceChildren"):
            self.assertNotIn(forbidden, render_palette, forbidden)
        results = self._body(app, "renderPaletteResults")
        for fragment in (
            "paletteViewState()", "els.builtinOpList", "els.shapeOpList",
            "els.paletteSubgraphList", "els.paletteLibraryList", "els.paletteEmpty",
            "state.paletteCollapsed", "aria-expanded", "hidden", "paletteItemElement",
            "els.paletteClear.hidden",
        ):
            self.assertIn(fragment, results, fragment)
        for forbidden in (
            "render()", ".focus()", "els.paletteSearch.value =",
            "els.paletteSearch.replaceChildren",
        ):
            self.assertNotIn(forbidden, results, forbidden)
        toggle = self._body(app, "togglePalette")
        for fragment in ("state.paletteOpen = !state.paletteOpen", "els.palette.hidden", "aria-expanded"):
            self.assertIn(fragment, toggle, fragment)
        self.assertNotIn("render()", toggle)
        self.assertNotIn(".focus()", toggle)
        search = self._body(app, "onPaletteSearchInput")
        self.assertIn("state.paletteQuery = els.paletteSearch.value", search)
        self.assertIn("renderPaletteResults()", search)
        self.assertNotIn("render()", search)
        clear = self._body(app, "clearPaletteSearch")
        for fragment in ('state.paletteQuery = ""', 'els.paletteSearch.value = ""', "renderPaletteResults()"):
            self.assertIn(fragment, clear, fragment)
        keydown = self._body(app, "onPaletteSearchKeydown")
        for fragment in ('"Escape"', "preventDefault()", "clearPaletteSearch()"):
            self.assertIn(fragment, keydown, fragment)
        self.assertNotIn("exitScope", keydown)
        group = self._body(app, "togglePaletteGroup")
        for fragment in (
            "Object.hasOwn(state.paletteCollapsed, group)",
            "state.paletteCollapsed[group] = !state.paletteCollapsed[group]",
            "renderPaletteResults()",
        ):
            self.assertIn(fragment, group, fragment)
        for fragment in (
            'els.paletteToggle.addEventListener("click", togglePalette)',
            'els.paletteSearch.addEventListener("input", onPaletteSearchInput)',
            'els.paletteSearch.addEventListener("keydown", onPaletteSearchKeydown)',
            'els.paletteClear.addEventListener("click"',
            'els.builtinToggle.addEventListener("click", () => togglePaletteGroup("builtin"))',
            'els.shapeToggle.addEventListener("click", () => togglePaletteGroup("shape"))',
            'els.subgraphToggle.addEventListener("click", () => togglePaletteGroup("subgraphs"))',
            'els.libraryToggle.addEventListener("click", () => togglePaletteGroup("library"))',
            "els.paletteSearch.focus()",
        ):
            self.assertIn(fragment, app, fragment)
        register = self._body(app, "registerShapeOp", asynchronous=True)
        for fragment in (
            "knownShapeOps.add(name)", "annotateOpOrigins(ops)", "renderOpPicker()", "renderPalette()",
        ):
            self.assertIn(fragment, register, fragment)
        self.assertLess(register.index("state.ops ="), register.index("renderPalette()"))
        self.assertLess(register.index("renderOpPicker()"), register.index("renderPalette()"))
        publish = self._body(app, "submitPublish", asynchronous=True)
        self.assertIn("renderPalette()", publish)
        self.assertLess(publish.index("state.library ="), publish.index("renderPalette()"))
        self.assertNotIn("renderLibrary", publish)
        self.assertIn("rememberKnownShapeOps(", self._body(app, "load", asynchronous=True))
        self.assertIn("annotateOpOrigins(", self._body(app, "load", asynchronous=True))
        self.assertIn("renderPalette()", self._body(app, "renderBusy"))

    def test_palette_status_expiry_and_search_collapse_contract(self):
        app = self._app()
        self.assertIn(
            "paletteSearchCollapsed: { builtin: false, shape: false, subgraphs: false, library: false }",
            app,
        )
        # The drag's compatibility click can arrive after Esc and a long hold:
        # the flag stays until that pointer click (or a new pointerdown/keyboard click).
        suppress = self._body(app, "suppressPaletteClick")
        self.assertIn("state.paletteSuppressClick = true", suppress)
        self.assertNotIn("setTimeout", suppress)
        self.assertNotIn("state.paletteSuppressClick = false", suppress)
        for name in ("onPaletteItemPointerDown", "onPaletteGripPointerDown"):
            body = self._body(app, name)
            self.assertIn("state.paletteSuppressClick = false", body, name)
            self.assertIn("focus(", body, name)
        pointerdown = self._body(app, "onPaletteItemPointerDown")
        self.assertLess(
            pointerdown.index("state.paletteSuppressClick = false"),
            pointerdown.index('event.pointerType === "touch"'),
        )
        click = self._body(app, "onPaletteItemClick")
        self.assertIn("event.detail > 0", click)
        self.assertIn("state.paletteSuppressClick = false", click)
        self.assertLess(click.index("event.detail > 0"), click.index("state.paletteSuppressClick = false"))
        self.assertIn("event.preventDefault()", click)

        # Search-mode collapse is a separate state: pre-search flags are untouched
        # until the query clears, then the original collapse state is restored.
        reset = self._body(app, "resetPaletteSearchCollapsed")
        self.assertIn(
            "state.paletteSearchCollapsed = { builtin: false, shape: false, subgraphs: false, library: false }",
            reset,
        )
        for name in ("clearPaletteSearch", "onPaletteSearchInput"):
            self.assertIn("resetPaletteSearchCollapsed()", self._body(app, name), name)
        group = self._body(app, "togglePaletteGroup")
        for fragment in (
            'state.paletteQuery.trim() !== ""',
            "paletteViewState()",
            "state.paletteSearchCollapsed[group] = !state.paletteSearchCollapsed[group]",
            "state.paletteCollapsed[group] = !state.paletteCollapsed[group]",
            "该分组在当前搜索下没有可折叠的结果",
            "renderPaletteResults()",
        ):
            self.assertIn(fragment, group, fragment)
        search_branch = group[group.index('state.paletteQuery.trim() !== "'):group.index("} else {")]
        self.assertIn("state.paletteSearchCollapsed[group]", search_branch)
        self.assertNotIn("state.paletteCollapsed[group] =", search_branch)
        results = self._body(app, "renderPaletteResults")
        for fragment in (
            'const searching = view.query !== "";',
            "group.items.length > 0 && !state.paletteSearchCollapsed[group.id]",
            "state.paletteCollapsed[group.id]",
            "clearStalePaletteStatus(view)",
        ):
            self.assertIn(fragment, results, fragment)
        self.assertLess(results.index("const view = paletteViewState()"), results.index("clearStalePaletteStatus(view)"))

        # Stale disabled reasons expire once no visible item still carries them;
        # a successful drop also clears the status and a fresh drag clears it too.
        stale = self._body(app, "clearStalePaletteStatus")
        for fragment in (
            "els.paletteStatus.hidden", "els.paletteStatus.textContent",
            "view.groups.some", "item.disabled && item.reason === text",
            'setPaletteStatus("")',
        ):
            self.assertIn(fragment, stale, fragment)
        open_dialog = self._body(app, "openComponentDialog")
        self.assertIn('setPaletteStatus("")', open_dialog)
        self.assertLess(open_dialog.index('setPaletteStatus("")'), open_dialog.index("state.pendingDrop = {"))
        self.assertIn('setPaletteStatus("")', self._body(app, "startPaletteDrag"))

    def test_palette_click_drag_and_whole_row_drag_contract(self):
        app = self._app()
        for name in (
            "paletteItemElement", "paletteDragGhost", "paletteMoveGhost",
            "paletteDragAllowed", "startPaletteDrag", "onPaletteDragMove",
            "onPaletteDragEnd", "onPaletteDragCancel", "onPaletteDragKey",
            "finishPaletteDrag", "suppressPaletteClick", "cancelPaletteDrag",
            "detachPaletteDragListeners", "onPaletteGripPointerDown",
            "onPaletteItemPointerDown", "beginPaletteBodyDrag", "onPaletteBodyMove",
            "onPaletteBodyEnd", "onPaletteBodyCancel", "detachPaletteBodyListeners",
            "onPaletteItemClick", "setPaletteStatus",
        ):
            self.assertIn("function " + name, app, name)
        item = self._body(app, "paletteItemElement")
        for fragment in (
            'button.className = "palette-item"', 'button.type = "button"',
            "palette-grip", "拖到画布", 'grip.setAttribute("aria-hidden", "true")',
            "aria-disabled", "palette-item-reason", "item.reason",
            "onPaletteItemClick(event, item)", "onPaletteItemPointerDown(event, item)",
            "onPaletteGripPointerDown(event, item)", "item.label",
        ):
            self.assertIn(fragment, item, fragment)
        click = self._body(app, "onPaletteItemClick")
        for fragment in (
            "state.paletteSuppressClick", "state.paletteSuppressClick = false",
            'closest(".palette-grip")', "item.disabled", "setPaletteStatus(item.reason)",
            "openComponentDialog(item, defaultDropPoint())",
        ):
            self.assertIn(fragment, click, fragment)
        pointerdown = self._body(app, "onPaletteItemPointerDown")
        for fragment in (
            "event.button !== 0", 'closest(".palette-grip")',
            "state.paletteDrag || paletteBodyPress", "item.disabled",
            'event.pointerType === "touch"', "beginPaletteBodyDrag(event, item)",
        ):
            self.assertIn(fragment, pointerdown, fragment)
        self.assertLess(
            pointerdown.index('event.pointerType === "touch"'),
            pointerdown.index("beginPaletteBodyDrag(event, item)"),
        )
        begin = self._body(app, "beginPaletteBodyDrag")
        for fragment in (
            "paletteDragAllowed(item)", "paletteBodyPress = {", "startX: event.clientX",
            "startY: event.clientY", 'addEventListener("pointermove", onPaletteBodyMove)',
            'addEventListener("pointerup", onPaletteBodyEnd)',
            'addEventListener("pointercancel", onPaletteBodyCancel)',
            'addEventListener("blur", onPaletteBodyCancel)',
        ):
            self.assertIn(fragment, begin, fragment)
        move = self._body(app, "onPaletteBodyMove")
        for fragment in (
            "POINTER_DRAG_THRESHOLD", "startPaletteDrag(event, item)",
            "onPaletteDragMove(event)", "event.preventDefault()",
        ):
            self.assertIn(fragment, move, fragment)
        grip = self._body(app, "onPaletteGripPointerDown")
        for fragment in (
            "event.button !== 0", "event.stopPropagation()", "paletteDragAllowed(item)",
            "event.preventDefault()", "startPaletteDrag(event, item)",
        ):
            self.assertIn(fragment, grip, fragment)
        allowed = self._body(app, "paletteDragAllowed")
        for fragment in (
            "state.paletteDrag", "item.disabled", "setPaletteStatus(item.reason)",
            "state.pendingDrop", "anyDialogOpen()", "editBlocked()", "isLockedView()",
            "正在同步修改，稍后再添加", "锁定视图只读，不能添加组件",
        ):
            self.assertIn(fragment, allowed, fragment)
        start = self._body(app, "startPaletteDrag")
        for fragment in (
            "state.paletteDrag", "paletteDragAllowed(item)", "paletteDragGhost(item)",
            "state.paletteDrag = {", "drop-ready",
            'addEventListener("pointermove", onPaletteDragMove)',
            'addEventListener("pointerup", onPaletteDragEnd)',
            'addEventListener("pointercancel", onPaletteDragCancel)',
            'addEventListener("blur", onPaletteDragCancel)',
            'addEventListener("keydown", onPaletteDragKey)',
        ):
            self.assertIn(fragment, start, fragment)
        ghost = self._body(app, "paletteDragGhost")
        for fragment in ('className = "palette-ghost"', "aria-hidden", "item.label"):
            self.assertIn(fragment, ghost, fragment)
        drag_move = self._body(app, "onPaletteDragMove")
        for fragment in ("paletteMoveGhost", "insideCanvasClient", "drop-ready"):
            self.assertIn(fragment, drag_move, fragment)
        drag_end = self._body(app, "onPaletteDragEnd")
        for fragment in (
            "insideCanvasClient", "canvasPointFromClient", "finishPaletteDrag()",
            "suppressPaletteClick()", "openComponentDialog(item, point)",
        ):
            self.assertIn(fragment, drag_end, fragment)
        cancel = self._body(app, "cancelPaletteDrag")
        for fragment in ("finishPaletteDrag()", "suppressPaletteClick()"):
            self.assertIn(fragment, cancel, fragment)
        drag_key = self._body(app, "onPaletteDragKey")
        for fragment in ('"Escape"', "preventDefault()", "cancelPaletteDrag()"):
            self.assertIn(fragment, drag_key, fragment)
        keys = self._body(app, "onGlobalKeydown")
        self.assertIn("state.paletteDrag", keys)
        self.assertIn("cancelPaletteDrag()", keys)
        self.assertLess(keys.index("state.paletteDrag"), keys.index("saveModel"))

    def test_component_dialogs_and_operator_draft_contract(self):
        app = self._app()
        comp = self._body(app, "openComponentDialog")
        for fragment in (
            "state.pendingDrop", "Symbol()", "editBlocked", "item.disabled",
            "opDialogOpen()", "publishDialogOpen()", "insertDialogOpen()",
            "upgradeDialogOpen()", "operatorDialogOpen()", "subgraphCopyDialogOpen()",
            "state.paletteDrag", 'item.kind === "operator"', "openOperatorDialog(item.op",
            '"subgraph-blank"', '"subgraph-copy"', "openSubgraphCopyDialog(item.source || null",
            '"library-insert"', "openInsertDialog(item.moduleId, String(item.version)",
            "state.pendingDrop = null",
        ):
            self.assertIn(fragment, comp, fragment)
        any_dialog = self._body(app, "anyDialogOpen")
        for predicate in (
            "opDialogOpen()", "publishDialogOpen()", "insertDialogOpen()",
            "upgradeDialogOpen()", "operatorDialogOpen()", "subgraphCopyDialogOpen()",
        ):
            self.assertIn(predicate, any_dialog, predicate)
        keys = self._body(app, "onGlobalKeydown")
        for predicate in (
            "opDialogOpen()", "publishDialogOpen()", "insertDialogOpen()",
            "upgradeDialogOpen()", "operatorDialogOpen()", "subgraphCopyDialogOpen()",
        ):
            self.assertIn(predicate, keys, predicate)
        pos = keys.index("subgraphCopyDialogOpen()")
        for shortcut in (
            "saveModel", "exitScope()", "deleteSelected()", "copySelectionKey", "pasteClipboardAt",
        ):
            self.assertLess(pos, keys.index(shortcut), shortcut)
        self.assertIn("els.operatorDialog && els.operatorDialog.open", self._body(app, "operatorDialogOpen"))
        self.assertIn("els.subgraphCopyDialog && els.subgraphCopyDialog.open", self._body(app, "subgraphCopyDialogOpen"))
        open_dialog = self._body(app, "openOperatorDialog")
        for fragment in (
            "anyDialogOpen()", "editBlocked()", "operatorUI.ctx = {", "token: pending ? pending.token : null",
            "clearOperatorErrors()", "添加算子", "els.operatorDialog.showModal()",
            "fieldHint(operatorFieldHint(field))",
        ):
            self.assertIn(fragment, open_dialog, fragment)
        hint = self._body(app, "operatorFieldHint")
        for fragment in ("fieldType(field)", "整数", "小数", "布尔", "文本", "JSON", "可留空"):
            self.assertIn(fragment, hint, fragment)
        html = self._html()
        self.assertIn("先设置名称和参数", html)
        self.assertIn("接好输入和输出才能保存", html)
        self.assertNotIn("连线提升后才会写入模型", html)
        close_dialog = self._body(app, "closeOperatorDialog")
        for fragment in ("operatorUI.busy", "els.operatorDialog.close()"):
            self.assertIn(fragment, close_dialog, fragment)
        for forbidden in ("state.doc =", "state.positions =", "state.selection =", "state.drafts"):
            self.assertNotIn(forbidden, close_dialog, forbidden)
        self.assertIn('els.operatorDialog.addEventListener("cancel"', app)
        self.assertIn("operatorUI.busy", app)
        self.assertIn('els.operatorDialog.addEventListener("close"', app)
        self.assertIn('els.operatorForm.addEventListener("submit", submitOperatorDialog)', app)
        self.assertIn('els.operatorCancel.addEventListener("click"', app)
        self.assertIn('els.operatorClose.addEventListener("click"', app)

    def test_subgraph_copy_insert_and_http_origin_contract(self):
        app = self._app()
        open_copy = self._body(app, "openSubgraphCopyDialog")
        for fragment in (
            "anyDialogOpen()", "editBlocked()", "nextSubgraphName()",
            "copyName(source, currentOccupiedModuleNames())", '"复制子图"', '"新建空白子图"',
            "subgraphCopyUI.ctx = {", "refreshSubgraphCopySummary()",
            "els.subgraphCopyDialog.showModal()", "subgraphCopyContent",
        ):
            self.assertIn(fragment, open_copy, fragment)
        summary = self._body(app, "refreshSubgraphCopySummary")
        for fragment in (
            'buildCopyPlan([{ kind: "subgraph", name: ctx.source }], { modules: { [ctx.source]: name } })',
            "created.variables", "输出变量将新建：", "仅创建空白子图",
        ):
            self.assertIn(fragment, summary, fragment)
        for forbidden in ("applyCopyPlan", "render()", "state.doc =", "state.positions =", "state.selection ="):
            self.assertNotIn(forbidden, summary, forbidden)
        busy = self._body(app, "setSubgraphCopyBusy")
        for fragment in (
            "subgraphCopyUI.busy", "els.subgraphCopyName.disabled",
            "els.subgraphCopyContent.disabled", "els.subgraphCopyCancel.disabled",
            "els.subgraphCopyClose.disabled", "els.subgraphCopySubmit.disabled",
        ):
            self.assertIn(fragment, busy, fragment)
        submit = self._body(app, "submitSubgraphCopy", asynchronous=True)
        for fragment in (
            "subgraphCopyUI.busy", "editBlocked()", "els.subgraphCopyContent.checked",
            "currentScopeDraftNames()", "名称必填", "addSubgraph(cloneDoc(state.doc), state.path, name)",
            "putModel(() => {", "withoutDrafts(state.doc)", '"subgraph"',
            "adoptShapes(payload)", "withDrafts(payload.doc, state.doc)", "state.docVersion += 1",
            'placeItemAt(item, point, "center")', "selectAndLocate(item)",
            'buildCopyPlan([{ kind: "subgraph", name: source }], { modules: { [source]: name } })',
            "layoutScope(plan.doc, path)", 'positionKey(path, "subgraph", name)',
            "point.x - entry.w / 2", "point.y - entry.h / 2",
            "applyCopyPlan(plan, positions)", "showSubgraphCopyErrors", "clearPendingDrop()",
        ):
            self.assertIn(fragment, submit, fragment)
        self.assertLess(
            submit.index("buildCopyPlan([{ kind:"),
            submit.index("applyCopyPlan(plan, positions)"),
        )
        self.assertLess(
            submit.index("applyCopyPlan(plan, positions)"),
            submit.rindex("selectAndLocate(item)"),
        )
        close_copy = self._body(app, "closeSubgraphCopyDialog")
        for fragment in ("subgraphCopyUI.busy", "els.subgraphCopyDialog.close()"):
            self.assertIn(fragment, close_copy, fragment)
        self.assertIn('els.subgraphCopyDialog.addEventListener("cancel"', app)
        self.assertIn('els.subgraphCopyDialog.addEventListener("close"', app)
        self.assertIn('els.subgraphCopyForm.addEventListener("submit", submitSubgraphCopy)', app)
        self.assertIn('els.subgraphCopyName.addEventListener("input", refreshSubgraphCopySummary)', app)
        self.assertIn('els.subgraphCopyContent.addEventListener("change", refreshSubgraphCopySummary)', app)
        for element_id in ("subgraphCopyCancel", "subgraphCopyClose"):
            self.assertIn("els." + element_id + '.addEventListener("click"', app)

        sig = re.search(r"function openInsertDialog\(([^)]*)\)", app)
        self.assertIsNotNone(sig, "openInsertDialog missing")
        self.assertEqual(sig.group(1).strip(), "moduleId, version, drop = null")
        open_insert = self._body(app, "openInsertDialog")
        for fragment in (
            "anyDialogOpen()", "libraryModules()", "editBlocked()", "enclosingBinding(",
            "state.drafts.size > 0", "drop", "els.insertModule.textContent = mod.name",
            'els.insertVersion.textContent = "v"', "els.insertDialog.showModal()",
            "requestInsertPreview()",
        ):
            self.assertIn(fragment, open_insert, fragment)
        insert_ctx = re.search(r"insertUI\.ctx = \{(.*?)\n  \};", open_insert, re.S)
        self.assertIsNotNone(insert_ctx, "insertUI.ctx assignment missing")
        self.assertIn("drop", insert_ctx.group(1))
        self.assertIn("insertUI.ctx.drop = drop", open_insert)
        submit_insert = self._body(app, "submitInsert", asynchronous=True)
        for fragment in (
            "const drop = ctx.drop", "adoptApplied(payload)", "placeItemAt(",
            'drop, "center")', "selectAndLocate(",
        ):
            self.assertIn(fragment, submit_insert, fragment)
        self.assertLess(submit_insert.index("adoptApplied(payload)"), submit_insert.index("placeItemAt("))
        self.assertLess(submit_insert.index("placeItemAt("), submit_insert.index("selectAndLocate("))
        self.assertNotIn("libraryInsert", app)
        self.assertNotIn('els.insertDialog.addEventListener("close", () => { insertUI.ctx = null; setInsertBusy(false); els.libraryInsert', app)

        server = (Path(__file__).parent.parent / "src" / "vari_ai" / "app" / "server.py").read_text(encoding="utf-8")
        self.assertIn("def _ops_with_origin(", server)
        self.assertIn("installed_shape_ops", server)
        respond = server[server.index("def _respond_ops"):server.index("def _respond_static")]
        self.assertIn("_ops_with_origin(ops)", respond)
        post = server[server.index("def _handle_ops_post"):server.index("def _handle_subgraph_post")]
        self.assertIn('"ops": _ops_with_origin(ops)', post)

    def test_palette_and_dialog_styles_contract(self):
        css = self._css()
        palette = css_rule(css, r"#palette")
        width = re.search(r"width:\s*(\d+)px", palette)
        self.assertIsNotNone(width, "palette must declare a pixel width")
        self.assertTrue(236 <= int(width.group(1)) <= 248, width.group(0))
        self.assertIn("var(--panel-bg)", palette)
        self.assertIn("border-right", palette)
        self.assertIn("overflow-y: auto", palette)
        self.assertIn("position: relative", css_rule(css, r"#shell"))
        toggle = css_rule(css, r"#palette-toggle")
        self.assertIn("var(", toggle)
        item = css_rule(css, r"\.palette-item")
        min_height = re.search(r"min-height:\s*(\d+)px", item)
        self.assertIsNotNone(min_height, "palette items need a touch-sized minimum height")
        self.assertGreaterEqual(int(min_height.group(1)), 32)
        self.assertIn("white-space: normal", item)
        grip = css_rule(css, r"\.palette-grip")
        self.assertIn("touch-action: none", grip)
        self.assertIn("cursor: grab", grip)
        self.assertRegex(css, r"\.palette-item:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)")
        ghost = css_rule(css, r"\.palette-ghost")
        self.assertIn("position: fixed", ghost)
        self.assertIn("pointer-events: none", ghost)
        self.assertIn("var(--accent", ghost)
        self.assertRegex(css, r"#canvas\.drop-ready\s*\{[^}]*var\(--accent\)")
        self.assertIn("palette-item-reason", css)
        self.assertIn("palette-group-empty", css)
        self.assertIn("var(--warning)", css_rule(css, r"\.palette-item-reason"))
        # Narrow screens turn the palette into an overlay drawer instead of squeezing.
        narrow = css[css.rindex("@media (max-width: 900px)"):]
        drawer = re.search(r"#palette\s*\{([^}]*)\}", narrow, re.S)
        self.assertIsNotNone(drawer, "narrow palette drawer rule missing")
        self.assertIn("position: absolute", drawer.group(1))
        self.assertIn("z-index", drawer.group(1))
        self.assertIn("var(--panel-bg)", drawer.group(1))
        self.assertIn("overflow-x: hidden", css_rule(css, r"#inspector"))





class DirectCanvasTask4ContractTests(StaticTestCase):
    """Task 4: on-demand details panel, error overlay and direct-canvas README."""

    def _app(self) -> str:
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def _html(self) -> str:
        return (self.root / "index.html").read_text(encoding="utf-8")

    def _css(self) -> str:
        return (self.root / "style.css").read_text(encoding="utf-8")

    def _body(self, source: str, name: str, asynchronous: bool = False) -> str:
        prefix = ("async " if asynchronous else "") + "function " + name + "("
        start = source.index(prefix)
        brace = source.index(") {", start)
        body_start = source.index("\n", brace) + 1
        end = source.index("\n}\n", body_start)
        return source[body_start:end]

    def _imported(self, source: str, module: str) -> str:
        match = re.search(r'import\s*\{(.*?)\}\s*from\s*"' + re.escape(module) + r'"', source, re.S)
        self.assertIsNotNone(match, f"import from {module} missing")
        return match.group(1)

    def test_details_ids_defaults_and_error_overlay_location(self):
        html = self._html()
        for element_id in (
            "details-toggle", "details-close", "details-title", "inspector",
            "selection-panel", "selection-summary", "group-details", "group-slot",
            "subgraph-create", "error-list", "errors", "group-selection",
            "group-count", "group-hint", "subgraph-name", "canvas-area",
        ):
            self.assertIn('id="' + element_id + '"', html, element_id)
        inspector = re.search(r'<aside id="inspector"[^>]*>.*?</aside>', html, re.S)
        self.assertIsNotNone(inspector, "inspector aside missing")
        inspector_tag = re.search(r'<aside id="inspector"[^>]*>', html).group(0)
        self.assertIn("hidden", inspector_tag)
        self.assertIn('aria-labelledby="details-title"', inspector_tag)
        self.assertIn('aria-hidden="true"', inspector_tag)
        inside = inspector.group(0)
        for inner in (
            "selection-panel", "selection-summary", "group-details", "group-slot",
            "group-selection", "group-count", "group-hint", "subgraph-name",
            "version-panel", "publish-subgraph", "outer-variable",
            "variable-create", "variable-form", "module-form", "subgraph-form",
            "op-register-open",
        ):
            self.assertIn('id="' + inner + '"', inside, inner + " must live in inspector")
        # The error list is an overlay on the canvas, never inside the details panel.
        self.assertNotIn('id="error-list"', inside)
        self.assertNotIn('id="errors"', inside)
        shell = re.search(r'<main id="shell".*?</main>', html, re.S)
        self.assertIsNotNone(shell)
        self.assertIn('id="error-list"', shell.group(0))
        self.assertLess(html.index('id="canvas-area"'), html.index('id="error-list"'))
        self.assertLess(html.index('id="error-list"'), html.index('id="canvas"'))
        error_tag = re.search(r'<div id="error-list"[^>]*>', html)
        self.assertIsNotNone(error_tag)
        self.assertIn("hidden", error_tag.group(0))
        # Toolbar toggle: a secondary control with explicit expanded state.
        toggle = re.search(r'<button[^>]*id="details-toggle"[^>]*>.*?</button>', html, re.S)
        self.assertIsNotNone(toggle, "details-toggle missing")
        self.assertIn('aria-controls="inspector"', toggle.group(0))
        self.assertIn('aria-expanded="false"', toggle.group(0))
        self.assertIn("详情", toggle.group(0))
        self.assertLess(html.index('id="details-toggle"'), html.index('id="shell"'))
        close = re.search(r'<button[^>]*id="details-close"[^>]*>', html)
        self.assertIsNotNone(close)
        self.assertIn('aria-label="收起详情"', close.group(0))
        # The palette now says how entries are added, and the canvas title hints gestures.
        self.assertIn("拖到画布，或点击添加", html)
        canvas_tag = re.search(r'<div id="canvas"[^>]*>', html)
        self.assertIsNotNone(canvas_tag)
        for fragment in ("Ctrl", "多选", "拖动复制", "框选"):
            self.assertIn(fragment, canvas_tag.group(0), fragment)
        # Single-module grouping reuses the one #group-selection/#subgraph-name pair.
        self.assertEqual(html.count('id="group-selection"'), 1)
        self.assertEqual(html.count('id="subgraph-name"'), 1)
        self.assertEqual(html.count('id="selection-summary"'), 1)
        selection = re.search(r'<section[^>]*id="selection-panel"[^>]*>.*?</section>', inside, re.S)
        self.assertIsNotNone(selection, "selection-panel must be a section inside inspector")
        for inner in ("selection-summary", "group-details", "group-slot", "group-selection", "group-count", "group-hint", "subgraph-name"):
            self.assertIn('id="' + inner + '"', selection.group(0), inner)
        self.assertIn("hidden", re.search(r'<section[^>]*id="selection-panel"[^>]*>', inside).group(0))
        # The no-selection create entry still reaches the same #subgraph-name input.
        subgraph_form = re.search(r'<form id="subgraph-form"[^>]*>.*?</form>', inside, re.S)
        self.assertIsNotNone(subgraph_form)
        self.assertRegex(subgraph_form.group(0), r"<legend[^>]*>子图</legend>")

    def test_panel_pure_module_and_shell_wiring(self):
        panel = (self.root / "panel.mjs").read_text(encoding="utf-8")
        for symbol in ("detailsOpenForSelection", "panelMode", "panelTitle", "panelSummary"):
            self.assertRegex(panel, r"export function " + symbol + r"\b", symbol)
        self.assertIn('from "./selection.mjs"', panel)
        self.assertNotIn("document.", panel)
        self.assertNotIn("window.", panel)
        app = self._app()
        imported = self._imported(app, "./panel.mjs")
        for symbol in ("detailsOpenForSelection", "panelMode", "panelTitle", "panelSummary"):
            self.assertIn(symbol, imported, symbol)
        for fragment in ("detailsOpen: false", "fieldRenderKey: null", "groupDetailsOpen: false"):
            self.assertIn(fragment, app, fragment)
        self.assertIn("function setDetailsOpen", app)
        self.assertIn("function syncDetailsChrome", app)
        changed = self._body(app, "onSelectionChanged")
        for fragment in (
            "detailsOpenForSelection(next)", "state.detailsOpen",
            "state.fieldRenderKey = null", "state.groupDetailsOpen",
            '"marquee"',
        ):
            self.assertIn(fragment, changed, fragment)
        open_panel = self._body(app, "setDetailsOpen")
        for fragment in (
            "state.detailsOpen", "els.inspector.hidden = !", "els.inspector.setAttribute(\"aria-hidden\"",
            'els.detailsToggle.setAttribute("aria-expanded"',
            'els.detailsToggle.setAttribute("aria-controls", "inspector")',
            "renderInspector()", "renderOuterVariableSelect()",
            "els.inspector.contains", "els.detailsToggle.focus()",
        ):
            self.assertIn(fragment, open_panel, fragment)
        self.assertNotIn("render()", open_panel, "setDetailsOpen must not repaint the whole shell")
        inspector = self._body(app, "renderInspector")
        for fragment in (
            "panelMode(state.detailsOpen, state.selection)", "panelTitle(",
            "soleSelection(state.selection", "renderModuleForm()",
            "els.detailsTitle.textContent", "els.selectionPanel.hidden",
            "renderVersionPanel()", "renderOuterVariableSelect()",
            "els.groupSlot.append(els.subgraphCreate)", "els.subgraphForm.append(els.subgraphCreate)",
        ):
            self.assertIn(fragment, inspector, fragment)
        module_form = self._body(app, "renderModuleForm")
        for fragment in (
            "state.fieldRenderKey", "JSON.stringify", "catalogEntry(", "replaceChildren",
        ):
            self.assertIn(fragment, module_form, fragment)
        self.assertRegex(module_form, r"===\s*state\.fieldRenderKey|state\.fieldRenderKey\s*===")
        self.assertIn("renderModuleControls()", module_form)
        errors = self._body(app, "renderErrors")
        self.assertIn("els.errorList.hidden", errors)
        outer = self._body(app, "renderOuterVariableSelect")
        for fragment in ("visibleVariables", "isLockedView", "state.path.length", "state.detailsOpen"):
            self.assertIn(fragment, outer, fragment)
        self.assertIn('els.detailsToggle.addEventListener("click"', app)
        self.assertIn('els.detailsClose.addEventListener("click"', app)
        self.assertIn('els.subgraphName.addEventListener("input", renderGroupControls)', app)
        self.assertIn('els.groupDetails.addEventListener("toggle"', app)
        self.assertIn("setDetailsOpen(false)", app)

    def test_grouping_single_module_name_and_lock_publish_gating(self):
        app = self._app()
        group = self._body(app, "renderGroupControls")
        for fragment in (
            "groupSelectionInfo(state.selection", "panelSummary(state.selection",
            "info.names", "info.count", "info.hint",
            "els.groupSelection.disabled", "editBlocked",
            "els.subgraphName.value.trim()", "els.groupCount", "els.groupHint",
            "els.selectionSummary",
        ):
            self.assertIn(fragment, group, fragment)
        self.assertIn("先填写子图名称", group)
        group_sel = self._body(app, "groupSelection", asynchronous=True)
        for fragment in (
            "groupSelectionInfo", "groupModulesIntoSubgraph", "nextSubgraphName",
            'setSelection([{ kind: "subgraph", path: [...path], name }], "action")',
            "els.subgraphName.value = \"\"",
        ):
            self.assertIn(fragment, group_sel, fragment)
        publish = self._body(app, "renderPublishButton")
        for fragment in (
            "soleSelection(state.selection", "selected.path", "editBlocked",
            "isLockedView", "title",
        ):
            self.assertIn(fragment, publish, fragment)
        self.assertIn("锁定视图只读", publish)
        # Locked-view version actions still show because the version panel only
        # requires a binding from isLockedView()/selected subgraph and busy state.
        version = self._body(app, "renderVersionPanel")
        self.assertIn("documentBusy()", version)
        self.assertIn("isLockedView()", version)
        self.assertNotIn("editBlocked()", version)
        self.assertIn("currentVersionBinding", version)

    def test_escape_and_modal_guards_with_details(self):
        app = self._app()
        keys = self._body(app, "onGlobalKeydown")
        for predicate in (
            "opDialogOpen()", "publishDialogOpen()", "insertDialogOpen()",
            "upgradeDialogOpen()", "operatorDialogOpen()", "subgraphCopyDialogOpen()",
        ):
            self.assertIn(predicate, keys, predicate)
        pos = keys.index("subgraphCopyDialogOpen()")
        for shortcut in ("saveModel", "exitScope()", "deleteSelected()", "copySelectionKey", "pasteClipboardAt"):
            self.assertLess(pos, keys.index(shortcut), shortcut)
        self.assertLess(keys.rfind('"Escape"'), keys.index("documentBusy()"))
        self.assertIn('setSelection([], "escape")', keys)
        self.assertIn("state.detailsOpen", keys)
        self.assertIn("setDetailsOpen(false)", keys)
        self.assertLess(keys.index('setSelection([], "escape")'), keys.index("setDetailsOpen(false)"))
        self.assertLess(keys.index("setDetailsOpen(false)"), keys.index("exitScope()"))
        selection_guard = keys[keys.index('setSelection([], "escape")') - 260:keys.index('setSelection([], "escape")')]
        self.assertIn("documentBusy()", selection_guard)
        self.assertIn("state.selection.length > 0", selection_guard)
        for name in ("removeNode", "nodeDelete", "deleteSelectedModule", "deleteSelectedVariable"):
            self.assertIn(name, app)
        # Both delete entry points use the sole-selection helpers, never a list.
        for name in ("deleteSelectedModule", "deleteSelectedVariable"):
            body = self._body(app, name, asynchronous=True)
            self.assertIn("selectedNode()" if name == "deleteSelectedModule" else "selectedVariable()", body)
            self.assertNotIn("for (", body)

    def test_details_and_error_overlay_styles_and_narrow_drawers(self):
        css = self._css()
        self.assertIn("display: none", css_rule(css, r"#inspector\[hidden\]"))
        error = css_rule(css, r"#error-list")
        for fragment in ("position: absolute", "z-index", "max-width"):
            self.assertIn(fragment, error, fragment)
        self.assertIn("var(", error)
        self.assertIn("display: flex", css_rule(css, r"\.inspector-head"))
        self.assertIn("var(", css_rule(css, r"#details-close"))
        self.assertIn("var(", css_rule(css, r"#details-toggle"))
        self.assertRegex(css, r'#details-toggle\[aria-expanded="true"\]\s*\{[^}]*var\(')
        self.assertRegex(css, r"#details-close:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)")
        self.assertRegex(css, r"#details-toggle:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)")
        self.assertIn("var(", css_rule(css, r"#selection-summary"))
        self.assertIn("var(", css_rule(css, r"\.palette-tip"))
        # Narrow screens: both columns become overlay drawers, so the canvas is
        # never squeezed between two open panels and nothing scrolls sideways.
        narrow = css[css.index("@media (max-width: 900px)"):]
        self.assertIn("width: 264px", narrow)
        drawer = re.search(r"#inspector\s*\{([^}]*)\}", narrow, re.S)
        self.assertIsNotNone(drawer, "narrow inspector drawer rule missing")
        for fragment in ("position: absolute", "z-index", "var(--panel-bg)", "right: 0"):
            self.assertIn(fragment, drawer.group(1), fragment)
        self.assertIn("background: var(--save-bg)", css_rule(css, r"#save"))

    def test_followup_placement_lock_context_focus_and_single_grouping(self):
        app = self._app()
        # Placement lands at the pointer: no unconditional center on select/drop.
        locate = self._body(app, "selectAndLocate")
        self.assertIn("revealSelectionIfClipped", locate)
        self.assertNotIn("revealSelection(item)", locate)
        self.assertNotIn("scrollIntoView", locate)
        # Single-module grouping keeps using the one #group-details disclosure,
        # but moves it out of #selection-panel so module mode hides the multi area.
        inspector = self._body(app, "renderInspector")
        self.assertIn("showSingleGroup", inspector)
        self.assertIn("singleGroupSlot", inspector)
        self.assertIn("els.selectionPanel.hidden = !showSelection", inspector)
        self.assertIn("els.groupDetails.hidden", inspector)
        # Entering/navigating inside a bound read-only scope opens a locked
        # version context instead of pushing the create forms.
        changed = self._body(app, "onSelectionChanged")
        self.assertIn('source === "scope"', changed)
        self.assertIn("isLockedView()", changed)
        self.assertIn("state.detailsOpen = true", changed)
        self.assertIn("nextSubgraphName()", changed)
        self.assertIn("lockedContext", inspector)
        self.assertIn("锁定视图", inspector)
        self.assertIn("showOverviewCreate", inspector)
        # Error jump must reopen details even when the target is still selected.
        jump = self._body(app, "applyErrorJump")
        self.assertIn("if (!state.detailsOpen)", jump)
        self.assertGreaterEqual(jump.count("setDetailsOpen(true)"), 2)
        # Ctrl/Cmd+S restores the field focus that the busy disable took away.
        save = self._body(app, "saveModel", asynchronous=True)
        self.assertIn("focusedField", save)
        self.assertIn("focusedField.focus({ preventScroll: true })", save)
        # Locked views allow a plain blank click to dismiss details, not a marquee.
        marquee = self._body(app, "startMarquee")
        self.assertIn("editBlocked", marquee)
        self.assertIn("isLockedView()", marquee)
        self.assertIn("locked: Boolean(isLockedView())", marquee)
        self.assertIn("drag.locked", self._body(app, "onMarqueeMove"))
        self.assertIn("drag.locked", self._body(app, "onMarqueeEnd"))

    def test_subgraph_name_enter_close_tip_lock_titles_and_readme(self):
        html = self._html()
        close = re.search(r'<button[^>]*id="details-close"[^>]*>', html)
        self.assertIsNotNone(close)
        self.assertIn('aria-label="收起详情"', close.group(0))
        self.assertIn('title="仅收起详情并保留当前选择"', close.group(0))
        self.assertNotIn("Esc", close.group(0))
        app = self._app()
        imported = self._imported(app, "./panel.mjs")
        self.assertIn("subgraphNameEnterAction", imported)
        panel = (self.root / "panel.mjs").read_text(encoding="utf-8")
        self.assertRegex(panel, r"export function subgraphNameEnterAction\b")
        for fragment in ('"create"', '"group"', '"none"', "composing", "keyCode === 229", "repeat", 'mode === "overview"', 'mode === "module"', 'mode === "multi"'):
            self.assertIn(fragment, panel, fragment)
        self.assertIn("function onSubgraphNameKeydown", app)
        handler = self._body(app, "onSubgraphNameKeydown")
        for fragment in (
            'event.key !== "Enter"', "event.isComposing", "229", "event.repeat",
            "event.preventDefault()", "panelMode(state.detailsOpen, state.selection)",
            "subgraphNameEnterAction(", "els.addSubgraph.disabled",
            "els.groupSelection.disabled", "documentBusy()",
            "subgraphNameEnterPending", "groupSelection()", "addSubgraphFromForm(event)",
        ):
            self.assertIn(fragment, handler, fragment)
        self.assertIn('els.subgraphName.addEventListener("keydown", onSubgraphNameKeydown)', app)
        self.assertNotIn('els.subgraphName.addEventListener("keydown", (event)', app)
        # Locked read-only node controls carry a clear reason and normal titles come back.
        controls = self._body(app, "renderModuleControls")
        for element in (
            "els.addNode.title", "els.removeNode.title", "els.nodeCreate.title",
            "els.nodeDelete.title", "els.nodeOp.title", "els.nodeName.title",
            "els.opPicker.title",
        ):
            self.assertIn(element, controls, element)
        for reason in (
            "锁定视图只读，不能添加节点", "锁定视图只读，不能删除节点",
            "锁定视图只读，不能修改节点算子", "锁定视图只读，不能修改节点名称",
            "锁定视图只读，不能操作节点",
        ):
            self.assertIn(reason, controls, reason)
        for normal in ("用所选算子添加一个新节点", "先单选一个节点或子图", "删除选中的节点或子图"):
            self.assertIn(normal, controls, normal)
        self.assertIn("els.opPicker.disabled = noOps || busy", controls)
        css = self._css()
        self.assertIn(".group-details:not([open]) > :not(summary)", css)
        self.assertRegex(css, r"\.group-details:not\(\[open\]\) > :not\(summary\)\s*\{[^}]*display: none")
        solve = self._body(app, "renderSolveToggle")
        self.assertIn("锁定视图只读，不能切换 solve", solve)
        self.assertIn("声明与推导的差交给 z3 当方程解", solve)
        self.assertIn("isLockedView()", solve)
        # README: manual close keeps the selection; canvas Esc clears it (drag first).
        readme = (Path(__file__).parent.parent / "README.md").read_text(encoding="utf-8")
        self.assertNotIn("`收起详情`或 `Esc` 收起并保留选择轮廓", readme)
        self.assertIn("仅收起详情并保留当前选择", readme)
        self.assertIn("在画布上按 `Esc`", readme)
        self.assertIn("清空选择并收起详情", readme)
        self.assertIn("撤销", readme)
        self.assertIn("跨作用域", readme)
        self.assertIn("共享输入", readme)
        self.assertIn("pin", readme)
        section = re.search(r"^## 直接操作画布\s*$.*?(?=^## |\Z)", readme, re.S | re.M).group(0)
        self.assertLessEqual(len(section.strip().splitlines()), 30)

    def test_readme_direct_canvas_section_and_esc(self):
        readme = (Path(__file__).parent.parent / "README.md").read_text(encoding="utf-8")
        for keyword in (
            "直接操作", "Ctrl+C", "Ctrl+V", "Ctrl+拖动", "自动整理", "组件",
            "详情", "选区、视图偏移和剪贴板只在本页保存", "组合模块", "未连线草稿",
            "锁定", "ScaleBlock", "由选区建子图", "编辑副本", "解除关联",
            "拖到画布，或点击添加", "独立布局", "不写进模型 JSON", "重载或刷新后会读回",
        ):
            self.assertIn(keyword, readme, keyword)
        # "只在本页" is now scoped to selection/view/clipboard only. Positions,
        # line styles and waypoints persist in the independent layout; the old
        # page-only-position claims must stay gone.
        for stale in (
            "框选、移动、视图偏移和剪贴板只在本页保存",
            "位置只存在本次打开的图里",
            "保存并重载或刷新后位置回自动布局",
            "只作用于当前页面",
            "刷新后恢复自动走线",
        ):
            self.assertNotIn(stale, readme, stale)
        match = re.search(r"^## 直接操作画布\s*$.*?(?=^## |\Z)", readme, re.S | re.M)
        self.assertIsNotNone(match, "README section 直接操作画布 missing")
        section = match.group(0).strip().splitlines()
        self.assertLessEqual(len(section), 30, f"section is {len(section)} lines")
        text = "\n".join(section)
        for keyword in (
            "Ctrl+C", "Ctrl+V", "Ctrl+拖动", "自动整理",
            "选区、视图偏移和剪贴板只在本页保存", "未连线草稿",
            "组合模块", "详情", "锁定", "保存", "ScaleBlock", "由选区建子图",
            "独立布局", "不写进模型 JSON", "重载或刷新后会读回",
        ):
            self.assertIn(keyword, text, keyword)
        self.assertIn("视图偏移", text)
        self.assertIn("视图偏移不写模型或布局，刷新回默认", text)
        self.assertIn("节点位置、线型与折点改由独立布局保存，不写进模型 JSON", text)
        self.assertIn("错误浮层", readme)
        self.assertNotIn("右侧错误列表", readme)
        self.assertNotIn("`Esc` 退出作用域（根作用域下取消选择）", readme)

    def test_final_wave_drag_focus_positions_and_cleanup_contract(self):
        app = self._app()
        start_item = self._body(app, "startItemDrag")
        for fragment in ("startSelection", "startDetailsOpen", "selectionChanged"):
            self.assertIn(fragment, start_item, fragment)
        start = self._body(app, "startPointerDrag")
        for fragment in ('setSelection([drag.item], "drag")', "drag.selectionChanged = true"):
            self.assertIn(fragment, start, fragment)
        changed = self._body(app, "onSelectionChanged")
        for fragment in ('source === "drag" && !wasOpen', "state.detailsOpen = false"):
            self.assertIn(fragment, changed, fragment)
        end = self._body(app, "onPointerDragEnd")
        for fragment in (
            "drag.selectionChanged", "setDetailsOpen(true)",
            "revealSelectionIfClipped()", "clearMovedPreview(drag)",
        ):
            self.assertIn(fragment, end, fragment)
        cancel = self._body(app, "cancelPointerDrag")
        for fragment in (
            "drag.selectionChanged", 'applySelectionState(drag.startSelection, "restore")',
            "state.detailsOpen = drag.startDetailsOpen === true", "startPositions",
        ):
            self.assertIn(fragment, cancel, fragment)
        dest = self._body(app, "copyDestinationPositions")
        for fragment in (
            "offsetVariablePositions", "plan.variableMap", "placed", "new Map(state.positions)",
        ):
            self.assertIn(fragment, dest, fragment)
        copy = self._body(app, "submitSubgraphCopy", asynchronous=True)
        for fragment in (
            "sourceLayout", "sourceRoot", "offsetVariablePositions", "plan.variableMap",
            "targetLeft - sourceRoot.x", "targetTop - sourceRoot.y",
        ):
            self.assertIn(fragment, copy, fragment)
        group_sel = self._body(app, "groupSelection", asynchronous=True)
        for fragment in (
            "manualGroup", "groupCenterPosition", "pruneScopePositions",
            "nextPositions.delete(positionKey(path, \"subgraph\", name))",
            "state.positions = nextPositions",
        ):
            self.assertIn(fragment, group_sel, fragment)
        save = self._body(app, "saveModel", asynchronous=True)
        for fragment in (
            "els.inspector.contains", "inspectorValues", "focusedContext",
            "currentContext === focusedContext", "entry.control.value = entry.value",
            "entry.control.checked = entry.checked",
            "focusedField.focus({ preventScroll: true })",
        ):
            self.assertIn(fragment, save, fragment)
        for name in (
            "paletteFocusTargetOf", "paletteFocusElement", "restorePaletteFocus",
            "rememberPaletteReturnFocus", "restorePaletteReturnFocus",
        ):
            self.assertIn("function " + name, app, name)
        results = self._body(app, "renderPaletteResults")
        for fragment in (
            "paletteFocusTargetOf(document.activeElement)", "restorePaletteFocus(focusTarget)",
            "replaceChildren",
        ):
            self.assertIn(fragment, results, fragment)
        restore = self._body(app, "restorePaletteFocus")
        for fragment in ("anyDialogOpen()", "preventScroll: true", "document.activeElement === element"):
            self.assertIn(fragment, restore, fragment)
        comp = self._body(app, "openComponentDialog")
        for fragment in ("rememberPaletteReturnFocus(item)", "paletteReturnFocus = null"):
            self.assertIn(fragment, comp, fragment)
        self.assertGreaterEqual(app.count("restorePaletteReturnFocus();"), 3)
        controls = self._body(app, "renderModuleControls")
        self.assertIn('noOps ? "没有可用算子"', controls)
        self.assertIn("els.opPicker.title", controls)
        self.assertNotIn("function revealSelection(", app)


class CanvasNavigationContractTests(StaticTestCase):
    """Persistent wire handles, variable body drag and page-only viewport navigation."""

    def _app(self) -> str:
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def _html(self) -> str:
        return (self.root / "index.html").read_text(encoding="utf-8")

    def _css(self) -> str:
        return (self.root / "style.css").read_text(encoding="utf-8")

    def _viewport(self) -> str:
        return (self.root / "viewport.mjs").read_text(encoding="utf-8")

    def _body(self, source: str, name: str, asynchronous: bool = False) -> str:
        prefix = ("async " if asynchronous else "") + "function " + name + "("
        start = source.index(prefix)
        brace = source.index(") {", start)
        body_start = source.index("\n", brace) + 1
        end = source.index("\n}\n", body_start)
        return source[body_start:end]

    def _imported(self, source: str, module: str) -> str:
        match = re.search(r'import\s*\{(.*?)\}\s*from\s*"' + re.escape(module) + r'"', source, re.S)
        self.assertIsNotNone(match, f"import from {module} missing")
        return match.group(1)
    def test_variable_handles_and_body_gestures_contract(self):
        app, css, html = self._app(), self._css(), self._html()
        variable = self._body(app, "variableNode")
        # Both sockets are rendered inside the variable group at its edge midpoints.
        self.assertIn('[ ["left", variable.x], ["right", variable.x + variable.w]]'.replace('[ ', '['), variable)
        for fragment in (
            '"data-wire-handle": side',
            'class: "wire-handle"',
            "wire-handle-hit",
            "wire-handle-ring",
            "wire-handle-core",
            "WIRE_HANDLE_HIT_RADIUS",
            "WIRE_HANDLE_RADIUS",
            "WIRE_HANDLE_CORE_RADIUS",
            "title",
        ):
            self.assertIn(fragment, variable, fragment)
        self.assertLess(variable.index('class: "chip"'), variable.index("wire-handle-ring"))
        # Handle pointerdown starts a wire from that side's socket; body presses
        # always start an item drag (plain move or Ctrl/Cmd copy handled inside).
        pointer = variable[variable.index('addEventListener("pointerdown"'):]
        self.assertIn('closest("[data-wire-handle]")', pointer)
        self.assertIn("handle.dataset.wireHandle", pointer)
        self.assertLess(pointer.index("startWireDrag("), pointer.index("startItemDrag("))
        self.assertNotIn("startWireDrag", pointer[pointer.index("startItemDrag("):])
        self.assertNotIn("ctrlKey", variable)
        self.assertNotIn("metaKey", variable)
        self.assertRegex(app, r"function startWireDrag\(name, origin, event\)")
        wire = self._body(app, "startWireDrag")
        for fragment in (
            'addEventListener("pointermove", onWireDragMove)',
            'addEventListener("pointerup", onWireDragEnd)',
            'addEventListener("pointercancel", onWireDragCancel)',
            'addEventListener("blur", onWireDragCancel)',
        ):
            self.assertIn(fragment, wire, fragment)
        self.assertIn("function onWireDragCancel", app)
        cancel_wire = self._body(app, "cancelWireDrag")
        self.assertIn('removeEventListener("pointercancel", onWireDragCancel)', cancel_wire)
        self.assertIn('removeEventListener("blur", onWireDragCancel)', cancel_wire)
        connect = self._body(app, "connectSelectedVariable")
        self.assertIn("selectedVariable()", connect)
        self.assertIn("wireVariable(source.name, target)", connect)
        for name in ("portHotspot", "portAppend"):
            body = self._body(app, name)
            self.assertIn("ignorePortClick", body, name)
            self.assertIn("connectSelectedVariable", body, name)
        self.assertIn('"data-port-kind": kind', app)
        ring = css_rule(css, r"\.graph \.wire-handle-ring")
        core = css_rule(css, r"\.graph \.wire-handle-core")
        hit = css_rule(css, r"\.graph \.wire-handle-hit")
        self.assertIn("stroke: var(--accent)", ring)
        self.assertIn("fill: var(--wire-handle-fill)", ring)
        self.assertIn("fill: var(--accent)", core)
        self.assertIn("pointer-events: none", ring)
        self.assertIn("pointer-events: none", core)
        self.assertIn("pointer-events: all", hit)
        self.assertIn("cursor: crosshair", hit)
        self.assertIn("fill: transparent", hit)
        self.assertIn("cursor: crosshair", css_rule(css, r"\.graph \.wire-handle"))
        hover_ring = css_rule(css, r"\.graph \.wire-handle:hover \.wire-handle-ring")
        hover_core = css_rule(css, r"\.graph \.wire-handle:hover \.wire-handle-core")
        self.assertIn("fill: var(--accent)", hover_ring)
        self.assertIn("fill: var(--wire-handle-inverse)", hover_core)
        selected_ring = css_rule(css, r"\.graph \.variable\.selected \.wire-handle-ring")
        selected_core = css_rule(css, r"\.graph \.variable\.selected \.wire-handle-core")
        self.assertIn("var(--accent)", selected_ring)
        self.assertIn("var(--accent-soft)", selected_ring)
        self.assertIn("var(--accent-deep)", selected_core)
        dark_start = css.index("@media (prefers-color-scheme: dark)")
        light_root = css[:dark_start]
        dark_block = css[dark_start:]
        for token in ("--wire-handle-fill", "--wire-handle-inverse"):
            self.assertIn(token + ":", light_root, token)
            self.assertIn(token + ":", dark_block, token)
        self.assertIn("WIRE_HANDLE_HIT_RADIUS = 11", app)
        self.assertIn("WIRE_HANDLE_RADIUS = 5.4", app)
        self.assertIn("WIRE_HANDLE_CORE_RADIUS = 2.4", app)
        self.assertIn('class: "chip"', variable)
        self.assertIn('class: "chip-dot"', variable)
        self.assertIn("fill: var(--variable-fill)", css_rule(css, r"\.graph \.chip"))
        module = self._body(app, "moduleNode")
        self.assertIn('class: "node-box"', module)
        self.assertRegex(css, r"\.graph \.node-box\s*\{")

    def test_zoom_pan_controls_and_event_contract(self):
        app, css, html = self._app(), self._css(), self._html()
        for element_id in ("zoom-controls", "zoom-out", "zoom-reset", "zoom-in", "zoom-fit", "zoom-hint"):
            self.assertIn('id="' + element_id + '"', html, element_id)
        reset = re.search(r'<button[^>]*id="zoom-reset"[^>]*>([^<]*)</button>', html)
        self.assertIsNotNone(reset)
        self.assertEqual(reset.group(1).strip(), "100%")
        area = html[html.index('<div id="canvas-area">'):html.index('<aside id="inspector"')]
        self.assertIn('id="zoom-controls"', area)
        self.assertIn('id="canvas"', area)
        self.assertGreater(html.index('id="zoom-controls"'), html.index('id="canvas"'))
        canvas_only = re.search(r'<div id="canvas"[^>]*></div>', html).group(0)
        self.assertNotIn('id="zoom-controls"', canvas_only)
        canvas_tag = re.search(r'<div id="canvas"[^>]*>', html).group(0)
        for fragment in ("滚轮", "中键", "Space"):
            self.assertIn(fragment, canvas_tag, fragment)
        hint = re.search(r'id="zoom-hint"[^>]*>([^<]*)<', html)
        self.assertIsNotNone(hint)
        self.assertIn("滚轮", hint.group(1))
        self.assertIn("中键", hint.group(1))
        self.assertTrue("空格" in hint.group(1) or "Space" in hint.group(1))
        self.assertEqual(app.count("passive: false"), 1)
        self.assertIn('els.canvas.addEventListener("wheel", onCanvasWheel, { passive: false })', app)
        wheel = self._body(app, "onCanvasWheel")
        for fragment in (
            "preventDefault", "Math.exp(-event.deltaY * 0.0015)", "zoomAtClient",
            "canvasGestureActive", "state.frame",
        ):
            self.assertIn(fragment, wheel, fragment)
        for forbidden in ("ctrlKey", "metaKey", "shiftKey", "altKey"):
            self.assertNotIn(forbidden, wheel)
        self.assertIn('els.canvas.addEventListener("pointerdown", startPan, true)', app)
        self.assertLess(
            app.index('addEventListener("pointerdown", startPan, true)'),
            app.index('addEventListener("pointerdown", startMarquee)'),
        )
        pan = self._body(app, "startPan")
        for fragment in (
            "event.button === 1", "state.spaceHeld", "event.button === 0",
            "canvasGestureActive()", "stopPropagation()", "preventDefault()",
            "state.panDrag =", "insideCanvasClient", "state.ignoreClick = true",
        ):
            self.assertIn(fragment, pan, fragment)
        for fragment in (
            'addEventListener("pointermove", onPanMove)',
            'addEventListener("pointerup", onPanEnd)',
            'addEventListener("pointercancel", onPanCancel)',
            'addEventListener("blur", onPanCancel)',
        ):
            self.assertIn(fragment, pan, fragment)
        move = self._body(app, "onPanMove")
        for fragment in ("panBy(pan.startView", "applyView()", "event.clientX", "event.clientY"):
            self.assertIn(fragment, move, fragment)
        cancel = self._body(app, "cancelPanDrag")
        for fragment in ("startView", "applyView()", "state.panDrag = null", 'removeEventListener("pointermove"'):
            self.assertIn(fragment, cancel, fragment)
        gesture = self._body(app, "canvasGestureActive")
        for name in ("state.pointerDrag", "state.wireDrag", "state.marqueeDrag", "state.paletteDrag", "state.panDrag"):
            self.assertIn(name, gesture, name)
        marquee = self._body(app, "startMarquee")
        for fragment in ("event.button !== 0", "state.panDrag", "isBlankCanvasTarget", "svgPoint(event)", "MARQUEE_THRESHOLD"):
            self.assertIn(fragment, marquee, fragment)
        keydown = self._body(app, "onSpaceKeydown")
        for fragment in ('event.code !== "Space"', "spacePanBlocked(event.target)", "state.spaceHeld = true", "preventDefault()"):
            self.assertIn(fragment, keydown, fragment)
        blocked = self._body(app, "spacePanBlocked")
        for fragment in ("anyDialogOpen()", "isFormControl(target)", "button", "dialog"):
            self.assertIn(fragment, blocked, fragment)
        self.assertIn("clearSpaceHeld()", self._body(app, "onSpaceKeyup"))
        self.assertIn("clearSpaceHeld()", self._body(app, "onSpaceBlur"))
        controls = self._body(app, "renderZoomControls")
        for fragment in (
            "zoomPercent(state.view)", "els.zoomReset.textContent",
            "els.zoomOut.disabled", "els.zoomIn.disabled", "els.zoomFit.disabled",
        ):
            self.assertIn(fragment, controls, fragment)
        for event in (
            'els.zoomOut.addEventListener("click"',
            'els.zoomIn.addEventListener("click"',
            'els.zoomReset.addEventListener("click", resetZoom)',
            'els.zoomFit.addEventListener("click", fitZoom)',
        ):
            self.assertIn(event, app, event)
        self.assertIn("renderZoomControls()", self._body(app, "render"))
        self.assertIn("renderZoomControls()", self._body(app, "renderBusy"))
        fit = self._body(app, "fitZoom")
        for fragment in ("fitView(graphContentBox()", "effectiveViewport()", "state.view =", "scrollLeft = 0", "scrollTop = 0", "applyView()"):
            self.assertIn(fragment, fit, fragment)
        reset = self._body(app, "resetZoom")
        for fragment in ("resetView()", "scrollLeft = 0", "scrollTop = 0", "applyView()"):
            self.assertIn(fragment, reset, fragment)
        controls_css = css_rule(css, r"#zoom-controls")
        for fragment in ("position: absolute", "bottom:", "right:", "var(--panel-bg)", "var(--border)", "z-index:"):
            self.assertIn(fragment, controls_css, fragment)
        self.assertNotIn("var(--save-bg)", controls_css)
        buttons_css = css_rule(css, r"#zoom-controls button")
        self.assertNotIn("var(--save-bg)", buttons_css)
        self.assertIn("var(--button-bg)", buttons_css)
        hint_css = css_rule(css, r"#zoom-hint")
        self.assertIn("var(--muted)", hint_css)
        self.assertIn("font-size", hint_css)
        narrow_start = css.index("@media (max-width: 680px)")
        narrow = css[narrow_start:css.index("@media", narrow_start + 1)]
        self.assertIn("#zoom-hint", narrow)
        self.assertIn("display: none", narrow)

    def test_pan_esc_release_click_suppression_contract(self):
        app = self._app()
        key = self._body(app, "onGlobalKeydown")
        # Esc during an active pan cancels through the Esc-specific reason.
        self.assertIn('cancelPanDrag("esc")', key)
        cancel = self._body(app, "cancelPanDrag")
        self.assertIn("function cancelPanDrag(reason)", app)
        self.assertIn('reason === "esc"', cancel)
        # pointercancel and window blur use the abort reason (no trailing click).
        self.assertIn('cancelPanDrag("abort")', app)
        # Esc restores the view but keeps the release-click gate ARMED; the
        # abort/blur/pointercancel branch releases both gates immediately.
        esc_branch = cancel[cancel.index('reason === "esc"'):]
        self.assertIn("state.panSuppressClick = true", esc_branch)
        self.assertIn("state.ignoreClick = true", esc_branch)
        self.assertIn("state.panSuppressClick = false", cancel)
        self.assertIn("state.ignoreClick = false", cancel)
        # The capture handler swallows the one trailing click and releases the
        # group gate so a later genuine click is not eaten.
        capture = self._body(app, "onPanClickCapture")
        self.assertIn("state.panSuppressClick", capture)
        self.assertIn("stopImmediatePropagation", capture)
        self.assertIn("state.ignoreClick = false", capture)
        # A fresh press with no active pan disarms a stale Esc-release gate.
        start = self._body(app, "startPan")
        self.assertIn("if (!state.panDrag)", start)
        fresh_reset = start[start.index("if (!state.panDrag)"):]
        self.assertIn("state.panSuppressClick = false", fresh_reset)
        self.assertIn("state.ignoreClick = false", fresh_reset)

    def test_viewport_is_page_only_and_coordinate_safe_contract(self):
        app, css = self._app(), self._css()
        viewport = self._viewport()
        imported = self._imported(app, "./viewport.mjs")
        for symbol in ("ZOOM_STEP", "initialView", "resetView", "zoomPercent", "zoomAt", "panBy", "viewBoxFor", "viewSize", "fitView"):
            self.assertIn(symbol, imported, symbol)
        for forbidden in ("document.", "window.", "getScreenCTM", "DOMPoint", "state.", "fetch("):
            self.assertNotIn(forbidden, viewport, forbidden)
        for symbol in ("ZOOM_MIN", "ZOOM_MAX", "ZOOM_STEP", "initialView", "resetView", "clampZoom", "zoomPercent", "worldToLocal", "localToWorld", "zoomAt", "panBy", "viewBoxFor", "viewSize", "fitView"):
            self.assertRegex(viewport, r"export (?:const|function) " + symbol + r"\b")
        set_frame = self._body(app, "setFrameView")
        for fragment in ("viewBoxFor(", "viewSize(", "effectiveViewport()", "viewBox", "width", "height"):
            self.assertIn(fragment, set_frame, fragment)
        apply_frame = self._body(app, "applyFrame")
        for fragment in ("effectiveViewport()", "stableFrame", "state.frame", "setFrameView", "settleViewAnchor"):
            self.assertIn(fragment, apply_frame, fragment)
        viewport_fn = self._body(app, "effectiveViewport")
        self.assertIn("els.canvas.clientWidth - CANVAS_GUTTER", viewport_fn)
        self.assertIn("els.canvas.clientHeight - CANVAS_GUTTER", viewport_fn)
        self.assertIn("getScreenCTM()", self._body(app, "canvasPointFromClient"))
        self.assertIn("DOMPoint", self._body(app, "canvasPointFromClient"))
        self.assertIn(".inverse()", self._body(app, "canvasPointFromClient"))
        for name in ("startItemDrag", "onPointerDragMove", "syncPointerDrag", "onPointerDragEnd"):
            self.assertIn("canvasPointFromClient(", self._body(app, name), name)
        for name in ("startMarquee", "onMarqueeMove", "onMarqueeEnd", "onWireDragMove"):
            self.assertIn("svgPoint(", self._body(app, name), name)
        self.assertIn("canvasPointFromClient(", self._body(app, "onPaletteDragEnd"))
        for name in ("startItemDrag", "startMarquee", "startWireDrag"):
            self.assertIn("state.panDrag", self._body(app, name), name)
        for name in ("onCanvasWheel", "startPan", "zoomAtClient", "fitZoom"):
            self.assertIn("canvasGestureActive()", self._body(app, name), name)
        put = self._body(app, "putModel")
        for forbidden in ("state.view", "zoom", "panX", "panY", "state.frame", "state.positions"):
            self.assertNotIn(forbidden, put, forbidden)
        for name in ("positions", "layout", "doc"):
            source = (self.root / (name + ".mjs")).read_text(encoding="utf-8")
            for forbidden in ("zoom", "panX", "panY", "viewBox"):
                self.assertNotIn(forbidden, source, name + ".mjs: " + forbidden)
        for fragment in ("view: initialView()", "spaceHeld: false", "panDrag: null", "panSuppressClick: false"):
            self.assertIn(fragment, app, fragment)
        self.assertIn("state.view = resetView()", self._body(app, "load", asynchronous=True))
        for name in ("enterSubgraph", "exitScope", "goToDepth"):
            body = self._body(app, name)
            for fragment in ("...state.view", "panX: 0", "panY: 0", "scrollLeft = 0", "scrollTop = 0"):
                self.assertIn(fragment, body, name + ": " + fragment)

class UndoHistoryContractTests(StaticTestCase):
    """Bounded whole-graph undo: pure history module, wiring, keyboard and docs."""

    def _app(self):
        return (self.root / "app.mjs").read_text(encoding="utf-8")

    def _html(self):
        return (self.root / "index.html").read_text(encoding="utf-8")

    def _css(self):
        return (self.root / "style.css").read_text(encoding="utf-8")

    def _history(self):
        return (self.root / "history.mjs").read_text(encoding="utf-8")

    def _readme(self):
        repo = Path(__file__).resolve().parents[1]
        return (repo / "README.md").read_text(encoding="utf-8")

    def test_undo_history_is_wired_without_direct_saves(self):
        app = self._app()
        history_src = self._history()
        for symbol in (
            "HISTORY_LIMIT", "createHistory", "resetHistory", "captureSnapshot",
            "restoreSnapshot", "serverDocOf", "sameSnapshot", "pushUndo",
            "popUndo", "rebaseTopAfter", "undoNeedsPut", "validateUndo",
        ):
            self.assertIn(symbol, history_src, symbol)
        self.assertIn('from "./history.mjs"', app)
        for symbol in (
            "captureSnapshot", "createHistory", "pushUndo", "resetHistory",
            "popUndo", "rebaseTopAfter", "restoreSnapshot", "serverDocOf",
            "validateUndo", "topUndo", "sameSnapshot",
        ):
            self.assertIn(symbol, app, symbol)
        self.assertIn("history: createHistory()", app)
        for fn in ("undoSnapshot", "recordUndo", "resetUndo", "renderUndo", "undoHistory"):
            self.assertIn("function " + fn, app, fn)
        self.assertIn("renderUndo()", function_body(app, "renderBusy"))
        self.assertIn('els.undo.addEventListener("click", undoHistory)', app)

        undo = function_body(app, "undoHistory")
        for fragment in (
            "validateUndo(state.history, current",
            "serverDocOf(target)",
            'putModel(() => serverDocOf(target), "undo")',
            "adoptShapes(payload)",
            "withModules(payload.doc, target.doc, draftRefsFrom(target.drafts))",
            "restoreSnapshot(target)",
            "popUndo(state.history)",
            'applySelectionState([], "undo")',
        ):
            self.assertIn(fragment, undo, fragment)
        # Undo writes only through the serialized PUT chain; never the save file,
        # and never restores server bindings from a local snapshot.
        self.assertNotIn("/api/model/save", undo)
        self.assertNotIn("state.bindings =", undo)

        save = function_body(app, "saveModel")
        self.assertIn("rebaseTopAfter(state.history, undoSnapshot())", save)
        self.assertNotIn("resetUndo()", save)

        # Hard external boundaries clear the stack only after a successful action.
        self.assertGreaterEqual(app.count("resetUndo()"), 8)
        for fn in ("load", "registerShapeOp", "submitPublish", "submitInsert",
                   "editCopy", "detachBinding", "submitUpgrade"):
            self.assertIn("resetUndo()", function_body(app, fn), fn)

    def test_undo_keyboard_guards_and_gesture_z_contract(self):
        app, html, css = self._app(), self._html(), self._css()
        self.assertIn('id="undo"', html)
        self.assertIn("aria-keyshortcuts", html)
        self.assertIn("Ctrl+Z", html)
        self.assertTrue(css_rule(css, "#undo"))
        self.assertTrue(css_rule(css, "#undo:disabled"))

        key = function_body(app, "onGlobalKeydown")
        # Active-gesture text-undo guard: swallow Ctrl/Cmd+Z mid-drag in a
        # non-editing area, before the wireDrag early return; no app undo/focus move.
        self.assertIn("const undoChord", key)
        self.assertIn("const gestureActive", key)
        self.assertIn("state.wireDrag || state.pointerDrag || state.panDrag", key)
        self.assertIn("state.marqueeDrag || state.paletteDrag", key)
        self.assertIn("!isFormControl(event.target)", key)
        self.assertIn("event.isComposing", key)
        self.assertIn("event.keyCode !== 229", key)
        guard = key[key.index("const undoChord"):key.index("if (event.defaultPrevented || state.wireDrag)")]
        self.assertIn("event.preventDefault()", guard)
        self.assertIn("return;", guard)
        self.assertLess(key.index("const undoChord"), key.index("if (event.defaultPrevented || state.wireDrag)"))
        # Existing Escape cancellation for every gesture stays intact.
        for fragment in ('cancelPanDrag("esc")', "cancelPointerDrag()", "cancelPaletteDrag()"):
            self.assertIn(fragment, key, fragment)

        # Normal (non-gesture) Ctrl/Cmd+Z runs app undo after the modal/gesture guards.
        z_start = key.index('keyName === "z"')
        self.assertLess(key.index("if (state.panDrag)"), z_start)
        branch = key[z_start:]
        self.assertLess(branch.index("isFormControl(event.target)"), branch.index("event.preventDefault()"))
        self.assertIn("event.repeat", branch)
        self.assertIn("undoHistory()", branch)
        self.assertIn("!event.shiftKey", key)

        # Esc-abort stale click gate: any new press anywhere disarms it, while the
        # aborted gesture's own trailing click (no new pointerdown) stays swallowed.
        self.assertIn("function onGlobalPointerDown", app)
        self.assertIn('window.addEventListener("pointerdown", onGlobalPointerDown, true)', app)
        disarm = function_body(app, "onGlobalPointerDown")
        self.assertIn("!state.panDrag", disarm)
        self.assertIn("state.panSuppressClick = false", disarm)
        self.assertIn("state.ignoreClick = false", disarm)

    def test_undo_transactions_gap_regressions_and_readme_contract(self):
        app, readme = self._app(), self._readme()
        # One recorded step per completed mutation category (Chinese labels).
        for label in (
            "切换解方程", "自动整理", "移动", "复制或粘贴", "编辑模块参数",
            "编辑草稿参数", "新建节点", "新建子图", "新建空白子图", "删除草稿",
            "删除节点", "删除变量", "修改变量", "连线", "移除端口", "新建变量",
            "重命名变量", "选区成组",
        ):
            self.assertIn(label, app, label)
        # Lead-found regressions: real before-snapshot + record after the change lands.
        # Draft field edits coalesce per path+module+field within a short window.
        self.assertIn("recordDraftFieldUndo(", app)
        self.assertIn("pushUndoCoalesced", app)
        self.assertIn('kind: "draft-field"', app)
        self.assertIn("FIELD_DEBOUNCE_MS", app)
        draft_fn = function_body(app, "applyFieldInput")
        self.assertIn("recordDraftFieldUndo(fieldName, selected.name,", draft_fn)
        self.assertNotIn('recordUndo("编辑草稿参数"', draft_fn)
        # Minor1: the mid-gesture undo chord must not swallow Shift+Z (redo chord).
        chord = app[app.index("const undoChord"):app.index("const gestureActive")]
        self.assertIn("!event.shiftKey", chord)
        self.assertIn("addModule(draft, state.path, name, ctx.op, [], [], result.values)", app)
        self.assertIn("closeOperatorDialog(true)", app)
        self.assertIn("closeSubgraphCopyDialog(true)", app)
        self.assertIn('recordUndo("新建空白子图"', app)
        # Save rebase never clears; pure local undo sends no save (covered in wiring).
        for word in ("插孔", "中键", "空格", "滚轮", "撤销", "Ctrl+Z", "50", "版本"):
            self.assertIn(word, readme, word)
        self.assertIn("tests/js/history.test.mjs", readme)
        self.assertIn("tests/js/viewport.test.mjs", readme)


if __name__ == "__main__":
    unittest.main()
