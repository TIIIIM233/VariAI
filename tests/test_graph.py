from __future__ import annotations

import unittest

from vari_ai import INPUT, OUTPUT, Child, Connection, Graph


class GraphTests(unittest.TestCase):
    def test_chain(self) -> None:
        graph = Graph(
            children=(Child("a", "linear"), Child("b", "relu")),
            connections=(
                Connection(INPUT, "x", "a", "in"),
                Connection("a", "out", "b", "in"),
                Connection("b", "out", OUTPUT, "y"),
            ),
        )
        self.assertEqual(graph.topological_order(), ("a", "b"))

    def test_duplicate_child(self) -> None:
        with self.assertRaises(ValueError):
            Graph(children=(Child("a", "linear"), Child("a", "relu")))

    def test_unknown_endpoint(self) -> None:
        with self.assertRaises(ValueError):
            Graph(children=(Child("a", "linear"),), connections=(Connection("b", "out", "a", "in"),))

    def test_cycle(self) -> None:
        with self.assertRaises(ValueError):
            Graph(
                children=(Child("a", "linear"), Child("b", "relu")),
                connections=(Connection("a", "out", "b", "in"), Connection("b", "out", "a", "in")),
            )

    def test_invalid_boundary(self) -> None:
        with self.assertRaises(ValueError):
            Graph(children=(Child("a", "linear"),), connections=(Connection("a", "out", INPUT, "x"),))


if __name__ == "__main__":
    unittest.main()
