"""Wiring, ordering, boundaries, and serialisation of graphs."""

from __future__ import annotations

import unittest

from vari_ai.errors import CycleError, WireError
from vari_ai.graph import Graph
from vari_ai.module import Add, Mul
from vari_ai.variable import Variable


class GraphTests(unittest.TestCase):
    def test_orders_steps_by_reads(self) -> None:
        x = Variable("x", "float32", ("B", "N"))
        a = Variable("a", "float32")
        temp, y = Variable("temp", "float32"), Variable("y", "float32")
        g = Graph({"sum": Add(x, a, temp), "product": Mul(temp, a, y)})
        self.assertEqual(
            [m.expression for m in g.steps],
            ["temp = x + a", "y = temp * a"],
        )
        self.assertEqual(tuple(g.inputs), ("x", "a"))
        self.assertEqual(tuple(g.outputs), ("y",))
        self.assertEqual(y.shape, ("B", "N"))

    def test_rejects_name_clashes_and_double_writers(self) -> None:
        x = Variable("x", "float32", (2,))
        twin = Variable("x", "float32", (2,))
        y, z = Variable("y", "float32"), Variable("z", "float32")
        with self.assertRaises(WireError):
            Graph({"a": Add(x, x, y), "b": Add(twin, twin, z)})
        with self.assertRaises(WireError):
            Graph({"a": Add(x, x, y), "b": Add(x, x, y)})

    def test_cycle_is_reported(self) -> None:
        x, y = Variable("x", "float32", (2,)), Variable("y", "float32", (2,))
        with self.assertRaises(CycleError):
            Graph({"a": Add(y, y, x), "b": Add(x, x, y)})

    def test_nodes_must_be_modules_or_graphs(self) -> None:
        with self.assertRaises(TypeError):
            Graph({"not_a_node": object()})

    def test_to_dict_declares_inputs_and_pinned_shapes(self) -> None:
        x = Variable("x", "float32", ("B", "N"))
        a = Variable("a", "float32")
        temp = Variable("temp", "float32")
        y = Variable("y", "float32", (2,), pinned=True)
        body = Graph(
            {"sum": Add(x, a, temp), "product": Mul(temp, a, y)}
        ).to_dict()
        self.assertEqual(body["variables"]["x"], {"dtype": "float32", "shape": ["B", "N"]})
        self.assertEqual(body["variables"]["a"], {"dtype": "float32", "shape": []})
        self.assertEqual(body["variables"]["temp"], {"dtype": "float32"})
        self.assertEqual(body["variables"]["y"], {"dtype": "float32", "shape": [2]})
        self.assertEqual(body["modules"]["sum"]["op"], "add")
        self.assertEqual(body["modules"]["product"]["op"], "mul")


if __name__ == "__main__":
    unittest.main()
