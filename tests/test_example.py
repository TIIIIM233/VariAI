"""The shipped example model loads, infers, and exposes the public surface."""

import pathlib
import unittest

import vari_ai
from vari_ai import Document

_EXAMPLES = pathlib.Path(__file__).parent.parent / "examples"

# The package-level names Task 12 promises to export.
_PUBLIC_NAMES = (
    "Variable",
    "Module",
    "Add",
    "Sub",
    "Mul",
    "Div",
    "Concat",
    "Split",
    "BaseGraph",
    "Graph",
    "Document",
    "resolve_dim",
    "resolve_shape",
    "broadcast_shape",
)


class ExampleTests(unittest.TestCase):
    def test_example_model_loads(self):
        path = _EXAMPLES / "model.json"
        doc = Document.load(path.read_text(encoding="utf-8"))
        self.assertEqual(doc.shapes()["y"], ("B", "2 * N"))


class ExportTests(unittest.TestCase):
    def test_every_public_name_is_exported(self):
        for name in _PUBLIC_NAMES:
            with self.subTest(name=name):
                self.assertIn(name, vari_ai.__all__)
                self.assertTrue(hasattr(vari_ai, name))
