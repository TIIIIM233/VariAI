from __future__ import annotations

import unittest

from vari_ai import INPUT, OUTPUT, Graph, Module, Variable


class Pass(Module):
    name = "graph_pass"
    inputs = (Variable("in", "float32", ("B", 4)),)
    outputs = (Variable("out", "float32", ("B", 4)),)

    def infer(self, inputs, output):
        x = inputs[0]
        return Variable(output, x.dtype, x.shape)


class GraphTests(unittest.TestCase):
    def test_chain(self) -> None:
        graph = Graph(
            nodes={"a": Pass(), "b": Pass()},
            edges={
                ("a", "in"): (INPUT, "x"),
                ("b", "in"): ("a", "out"),
                (OUTPUT, "y"): ("b", "out"),
            },
        )
        self.assertEqual(graph.topological_order(), ("a", "b"))

    def test_unconnected_input(self) -> None:
        with self.assertRaises(ValueError):
            Graph(nodes={"a": Pass()})

    def test_unknown_port(self) -> None:
        with self.assertRaises(ValueError):
            Graph(nodes={"a": Pass()}, edges={("a", "bad"): (INPUT, "x")})

    def test_unknown_node(self) -> None:
        with self.assertRaises(ValueError):
            Graph(nodes={"a": Pass()}, edges={("x", "in"): (INPUT, "x"), ("a", "in"): (INPUT, "x")})

    def test_cycle(self) -> None:
        with self.assertRaises(ValueError):
            Graph(
                nodes={"a": Pass(), "b": Pass()},
                edges={("a", "in"): ("b", "out"), ("b", "in"): ("a", "out")},
            )

    def test_invalid_boundary(self) -> None:
        with self.assertRaises(ValueError):
            Graph(nodes={"a": Pass()}, edges={(INPUT, "x"): ("a", "out")})


if __name__ == "__main__":
    unittest.main()
