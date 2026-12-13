import unittest
from xml.etree import ElementTree

from vari_ai import Variable, visualize


class VisualizationTests(unittest.TestCase):
    def test_previews(self) -> None:
        for shape, data, expected in [
            (("B",), None, []), ((), 0, ["0"]), ((0,), [], []),
            ((3,), [-1, 0, 1], ["-1", "0"]),
            ((2, 1, 2), [[[1, 2]], [[3, 4]]], ["1", "2"]),
        ]:
            with self.subTest(shape=shape):
                var = Variable("sample", "float32", shape, data)
                preview = var.visualize(limit=2)
                self.assertEqual(preview, visualize(var, limit=2))
                svg = ElementTree.fromstring(preview)
                texts = svg.findall("{*}text")
                self.assertIn("sample", texts[0].text)
                self.assertEqual([cell.text for cell in texts[2:]], expected)
