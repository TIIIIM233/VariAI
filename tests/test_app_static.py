"""Static contract of the browser shell: required controls and API wiring."""

from __future__ import annotations

import unittest
from pathlib import Path


class StaticTestCase(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).parent.parent / "src" / "vari_ai" / "app" / "static"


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


if __name__ == "__main__":
    unittest.main()
