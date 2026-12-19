"""Static and entry contracts for the unified canvas context menu."""

from __future__ import annotations

import re
import unittest
from pathlib import Path


ROOT = Path(__file__).parent.parent / "src" / "vari_ai" / "app" / "static"


class CanvasMenuEntryTests(unittest.TestCase):
    def read(self, name: str) -> str:
        return (ROOT / name).read_text(encoding="utf-8")

    def test_index_links_all_stylesheets_in_order(self):
        html = self.read("index.html")
        order = [
            "/style.css",
            "/edge-editor.css",
            "/alignment.css",
            "/wire-hints.css",
            "/flow-lens.css",
            "/graph-nav.css",
            "/canvas-menu.css",
        ]
        positions = []
        for href in order:
            self.assertIn(href, html)
            positions.append(html.index(href))
        self.assertEqual(positions, sorted(positions))
        self.assertTrue((ROOT / "canvas-menu.css").is_file())
        self.assertTrue((ROOT / "edge-editor.css").is_file())

    def test_redo_sits_after_undo_and_is_disabled(self):
        html = self.read("index.html")
        undo = html.index('id="undo"')
        redo = html.index('id="redo"')
        save = html.index('id="save"')
        self.assertLess(undo, redo)
        self.assertLess(redo, save)
        start = html.rfind("<button", 0, redo)
        end = html.index("</button>", redo)
        segment = html[start:end]
        self.assertIn('type="button"', segment)
        self.assertIn("disabled", segment)
        self.assertIn("Control+Y", segment)
        self.assertIn("重做", segment)

    def test_layout_status_span_exists_hidden(self):
        html = self.read("index.html")
        self.assertIn('<span id="layout-status" class="layout-status" hidden></span>', html)

    def test_canvas_tools_cluster_has_three_light_buttons(self):
        html = self.read("index.html")
        area = html.index('id="canvas-area"')
        tools = html.index('id="canvas-tools"')
        inspector = html.index('id="inspector"')
        self.assertLess(area, tools)
        self.assertLess(tools, inspector)
        self.assertIn('role="group"', html[tools:tools + 500])
        for bid in ("graph-search", "trace-toggle", "minimap-toggle"):
            self.assertIn('<button id="' + bid + '"', html)
        for bid in ("trace-toggle", "minimap-toggle"):
            pos = html.index('id="' + bid + '"')
            self.assertIn("aria-pressed", html[pos:pos + 260])

    def test_new_ids_present_and_have_no_port_substring(self):
        html = self.read("index.html")
        for new_id in ("redo", "layout-status", "graph-search", "trace-toggle", "minimap-toggle", "canvas-tools"):
            self.assertIn('id="' + new_id + '"', html)
            self.assertNotIn("port", new_id)

    def test_module_exports_factory_and_pure_helpers(self):
        mjs = self.read("canvas-menu.mjs")
        for fragment in (
            "export function createCanvasMenu",
            "export function buildCanvasMenu",
            "export function isSelectedItem",
            "export function effectiveSelection",
            "export function resolvePortVariable",
            "function openPort(",
            "function close(",
            "function render(",
            "return { render, close, openPort }",
        ):
            self.assertIn(fragment, mjs, fragment)

    def test_module_uses_real_act_actions_and_align_modes(self):
        mjs = self.read("canvas-menu.mjs")
        for action in ("copy", "paste", "delete", "details", "locate", "enter", "arrange", "fit", "zoom-reset", "align", "connect", "remove-port", "select"):
            self.assertIn("'" + action + "'", mjs, action)
        for mode in ("left", "center-x", "right", "top", "center-y", "bottom", "distribute-x", "distribute-y"):
            self.assertIn(mode, mjs, mode)

    def test_port_menu_labels_reason_and_event_guards(self):
        mjs = self.read("canvas-menu.mjs")
        for fragment in ("移除连接", "改接", "查看来源", "只读", ".port-hit", ".subgraph-port", ".edge-hit", "defaultPrevented", "Escape", "contextmenu", "addEventListener"):
            self.assertIn(fragment, mjs, fragment)

    def test_canvas_menu_css_contract(self):
        css = self.read("canvas-menu.css")
        for fragment in (".cm-menu", "[hidden]", "position: absolute", "z-index", "var(--accent)", ":focus-visible", "#canvas-tools", "#redo", "#layout-status", "@media (max-width: 900px)"):
            self.assertIn(fragment, css, fragment)

    def test_align_trigger_history_group_and_toolbar_order(self):
        html = self.read("index.html")
        trigger = re.search(r'<button[^>]*id="align-toggle"[^>]*>.*?</button>', html, re.S)
        self.assertIsNotNone(trigger, "align-toggle missing")
        tag = trigger.group(0)
        for fragment in ('type="button"', 'aria-haspopup="menu"', 'aria-expanded="false"', 'aria-controls="align-popover"', "disabled", "对齐"):
            self.assertIn(fragment, tag, fragment)
        self.assertGreater(html.index('id="align-toggle"'), html.index('id="arrange"'))
        self.assertLess(html.index('id="align-toggle"'), html.index('id="details-toggle"'))
        controls = html[html.index('<div class="toolbar-controls"'):html.index('id="details-toggle"')]
        self.assertIn('role="group"', controls)
        self.assertIn('aria-label="节点与布局工具"', controls)
        self.assertIn('aria-label="状态与文件操作"', controls)
        block = html[html.index('<span class="toolbar-history"'):html.index('<button id="save"')]
        self.assertIn('role="group"', block)
        self.assertIn("撤销与重做", block)
        self.assertIn('id="undo"', block)
        self.assertIn('id="redo"', block)
        self.assertIn("</span>", block)
        self.assertIn('id="dirty"', html[:html.index('id="layout-status"')])
        self.assertLess(html.index('id="layout-status"'), html.index('id="details-toggle"'))

    def test_canvas_tools_have_three_light_icon_buttons_before_zoom(self):
        html = self.read("index.html")
        cluster = html[html.index('<div id="canvas-tools"'):html.index('<div id="zoom-controls"')]
        self.assertIn('role="group"', cluster)
        self.assertIn('aria-label="画布工具"', cluster)
        self.assertEqual(cluster.count("<button"), 3)
        for bid in ("graph-search", "trace-toggle", "minimap-toggle"):
            self.assertIn('<button id="' + bid + '"', cluster)
        self.assertIn('<svg class="icon"', cluster)
        search = re.search(r'<button id="graph-search"[^>]*>', cluster).group(0)
        self.assertIn('aria-controls="graph-search-panel"', search)
        self.assertIn('aria-expanded="false"', search)
        self.assertIn("Ctrl/Cmd+F", search)
        for bid, pressed in (("trace-toggle", "true"), ("minimap-toggle", "false")):
            pos = cluster.index('id="' + bid + '"')
            window = cluster[pos:pos + 260]
            self.assertIn('aria-pressed="' + pressed + '"', window)
        self.assertLess(html.index('id="canvas"'), html.index('id="canvas-tools"'))
        self.assertLess(html.index('id="canvas-tools"'), html.index('id="zoom-controls"'))

    def test_unique_stable_ids_and_all_linked_styles_exist(self):
        html = self.read("index.html")
        ids = re.findall(r'\bid="([^"]+)"', html)
        duplicates = sorted({value for value in ids if ids.count(value) > 1})
        self.assertEqual(duplicates, [])
        for kept in ("save", "undo", "redo", "details-toggle", "op-picker", "add-node", "remove-node", "solve-toggle", "arrange", "busy", "dirty", "inspector", "palette-toggle", "zoom-controls"):
            self.assertIn('id="' + kept + '"', html, kept)
        for name in ("style.css", "edge-editor.css", "alignment.css", "wire-hints.css", "flow-lens.css", "graph-nav.css", "canvas-menu.css"):
            self.assertTrue((ROOT / name).is_file(), name)

    def test_toolbar_responsive_rules_and_popover_css(self):
        style = self.read("style.css")
        start = style.index(".toolbar-primary {")
        end = style.index("}", start)
        primary = style[start:end]
        for fragment in ("display: flex", "flex-wrap: wrap", "min-width: 0", "justify-content: flex-end"):
            self.assertIn(fragment, primary, fragment)
        self.assertIn(".toolbar-history {", style)
        for fragment in ("#align-toggle {", '#align-toggle[aria-expanded="true"]', "#align-toggle:focus-visible"):
            self.assertIn(fragment, style, fragment)
        narrow = style[style.index("@media (max-width: 900px)"):]
        self.assertIn(".toolbar-primary {", narrow)
        self.assertIn("flex: 1 0 100%", narrow)
        menu_css = self.read("canvas-menu.css")
        for fragment in (".cm-align-pop", ".cm-align-grid", ".cm-align-item", "#layout-status:not(:empty)::before", "#canvas-tools .canvas-tool-btn:disabled", "@media (max-width: 380px)"):
            self.assertIn(fragment, menu_css, fragment)

    def test_alignment_helpers_variable_multi_selection_and_factory_contract(self):
        mjs = self.read("canvas-menu.mjs")
        for fragment in ("export function alignableSelection", "export function alignableCount", "export function buildAlignItems", "export function selectedVariableForPort", "删除选中（", "至少选中三个对象", "buildAlignItems(members", "alignableSelection(", "svg.addEventListener('contextmenu', onContextMenu, false)"):
            self.assertIn(fragment, mjs, fragment)
        self.assertNotIn("from './app.mjs'", mjs)
        self.assertNotIn("DELETE_MULTI_REASON", mjs)
        self.assertNotIn("多选时暂不支持批量删除", mjs)
        self.assertNotIn("document.write", mjs)

    def test_menu_items_auto_height_and_soft_container_focus(self):
        css = self.read("canvas-menu.css")
        item_start = css.index(".cm-item {")
        item = css[item_start:css.index("}", item_start)]
        self.assertIn("height: auto;", item)
        self.assertIn("min-height: 32px;", item)
        self.assertIn(".cm-menu:focus {", css)
        self.assertIn("outline: none;", css)
        focus_start = css.index(".cm-menu:focus-visible {")
        focus = css[focus_start:css.index("}", focus_start)]
        self.assertIn("outline: 2px solid var(--accent);", focus)
        self.assertIn("outline-offset: 2px;", focus)
        grid_start = css.index(".cm-grid .cm-grid-btn {")
        grid = css[grid_start:css.index("}", grid_start)]
        self.assertIn("align-items: center;", grid)
        self.assertNotIn("height: auto", grid)
        align_start = css.index(".cm-align-item {")
        align = css[align_start:css.index("}", align_start)]
        self.assertIn("min-height: 34px;", align)

    def test_toolbar_wrapped_history_group_aligns_right_without_hairline(self):
        style = self.read("style.css")
        media = re.search(r"@media \(min-width: 901px\) and \(max-width: 1135px\)\s*\{(.*?)\n\}", style, re.S)
        self.assertIsNotNone(media, "wrapped toolbar media rule missing")
        block = media.group(1)
        self.assertIn(".toolbar-primary { margin-left: auto; }", block)
        self.assertIn(".toolbar-divider-primary { display: none; }", block)
        self.assertIn(".toolbar-divider-primary { display: none; }", style)

    def test_narrow_inspector_open_controls_stay_in_left_strip(self):
        style = self.read("style.css")
        menu = self.read("canvas-menu.css")
        nav = self.read("graph-nav.css")
        selector = "#shell:not(.palette-open):has(#inspector:not([hidden]))"
        for fragment in (
            "@media (max-width: 480px)",
            selector + " #zoom-controls {",
            "width: min(168px, calc(100% - 280px));",
            "flex-wrap: wrap;",
            "right: auto;",
            selector + " #zoom-controls .zoom-divider { display: none; }",
            "@media (max-width: 374px)",
        ):
            self.assertIn(fragment, style, fragment)
        for fragment in (
            "@media (max-width: 480px)",
            selector + " #graph-minimap.gnav-map {",
            "width: min(168px, calc(100% - 280px));",
            "bottom: 88px;",
            selector + " .gnav-map-title {",
            "text-overflow: ellipsis;",
            selector + " .gnav-map-close { flex: none; }",
            selector + " .gnav-map-body { padding: 4px; }",
            "@media (max-width: 374px)",
            "bottom: 150px;",
        ):
            self.assertIn(fragment, nav, fragment)
        self.assertIn("width: 100%;", nav)
        for fragment in (
            selector + " #canvas-tools {",
            "left: 8px;",
            "right: auto;",
            "z-index: 38;",
            "@media (max-width: 374px)",
            "flex-direction: column;",
            "width: 34px;",
        ):
            self.assertIn(fragment, menu, fragment)
        self.assertIn("#error-list { top: 102px; }", style)

    def test_no_temporary_task_numbers_in_owned_assets(self):
        for name in ("canvas-menu.css", "canvas-menu.mjs", "style.css", "graph-nav.css"):
            self.assertNotRegex(self.read(name), r"(?i)task\s*176", name)
        source = Path(__file__).read_text(encoding="utf-8")
        self.assertNotRegex(source, r"(?i)task\s*176")


if __name__ == "__main__":
    unittest.main()
