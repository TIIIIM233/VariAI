from __future__ import annotations

import json
import unittest

from vari_ai import INPUT, OUTPUT, Graph, Module, Variable


class Pass(Module):
    name = "graph_pass"
    inputs = (Variable("in", "float32", ("B", 4)),)
    outputs = (Variable("out", "float32", ("B", 4)),)

    def infer(self, inputs):
        x = inputs[0]
        return {"out": Variable("out", x.dtype, x.shape)}


class Pair(Module):
    name = "graph_pair"
    inputs = (Variable("in", "float32", ("B", 4)),)
    outputs = (Variable("a", "float32", ("B", 4)), Variable("b", "float32", ("B", 4)))

    def infer(self, inputs):
        x = inputs[0]
        return {"a": Variable("a", x.dtype, x.shape), "b": Variable("b", x.dtype, x.shape)}

    def infer_partial(self, known):
        result = dict(known)
        source = known.get("a") or known.get("b")
        if source is not None and "in" not in result:
            result["in"] = Variable("in", source.dtype, source.shape)
        return result


class Merge(Module):
    name = "graph_merge"
    inputs = (Variable("a", "float32", ("B", 4)), Variable("b", "float32", ("B", 4)))
    outputs = (Variable("out", "float32", ("B", 4)),)

    def infer(self, inputs):
        return {"out": Variable("out", inputs[0].dtype, inputs[0].shape)}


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

    def test_serialization_roundtrip(self) -> None:
        graph = Graph(
            nodes={"p": Pair()},
            edges={
                ("p", "in"): (INPUT, "x"),
                (OUTPUT, "a"): ("p", "a"),
                (OUTPUT, "b"): ("p", "b"),
            },
        )
        restored = Graph.from_dict(json.loads(json.dumps(graph.to_dict())))
        self.assertEqual(restored.topological_order(), ("p",))
        self.assertEqual([v.name for v in restored.nodes["p"].outputs], ["a", "b"])

    def test_execute_multi_input(self) -> None:
        graph = Graph(
            nodes={"m": Merge()},
            edges={
                ("m", "a"): (INPUT, "x"),
                ("m", "b"): (INPUT, "y"),
                (OUTPUT, "z"): ("m", "out"),
            },
        )
        result = graph.execute({"x": Variable("x", "float32", ("B", 4)), "y": Variable("y", "float32", ("B", 4))})
        self.assertEqual(result["z"].shape, ("B", 4))

    def test_execute_multi_output(self) -> None:
        graph = Graph(
            nodes={"p": Pair()},
            edges={
                ("p", "in"): (INPUT, "x"),
                (OUTPUT, "a"): ("p", "a"),
                (OUTPUT, "b"): ("p", "b"),
            },
        )
        result = graph.execute({"x": Variable("x", "float32", ("B", 4))})
        self.assertEqual(set(result), {"x", "a", "b"})
        self.assertEqual(result["a"].shape, ("B", 4))

    def test_execute_partial_output(self) -> None:
        graph = Graph(
            nodes={"p": Pair()},
            edges={
                ("p", "in"): (INPUT, "x"),
                (OUTPUT, "a"): ("p", "a"),
                (OUTPUT, "b"): ("p", "b"),
            },
        )
        result = graph.execute({"a": Variable("a", "float32", ("B", 4))})
        self.assertEqual(result["x"].shape, ("B", 4))
        self.assertEqual(result["b"].shape, ("B", 4))


if __name__ == "__main__":
    unittest.main()
