"""Wiring, ordering, boundaries, and serialisation of graphs."""

from __future__ import annotations

import unittest

from vari_ai.errors import CycleError, WireError
from vari_ai.graph import BaseGraph, Graph
from vari_ai.module import Add, Module, Mul
from vari_ai.variable import Variable


class _Bridge(BaseGraph):
    """A hand-wired node exposing one variable as both boundary ports."""

    def __init__(self, variable: Variable) -> None:
        self.inputs = {"bridge": variable}
        self.outputs = {"bridge": variable}
        self.variables = {"bridge": variable}
        self.modules = {}
        self.steps = ()

    def build(self):
        raise AssertionError("_Bridge is hand-wired")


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


class ScopeTests(unittest.TestCase):
    def test_flattens_child_steps_and_keeps_private_variables(self) -> None:
        source = Variable("source", "float32", ("B", "N"))
        inner = Variable("inner", "float32")
        out = Variable("out", "float32")
        child = Graph(
            {"double": Add(source, source, inner), "square": Mul(inner, inner, out)}
        )
        parent = Graph({"child": child})
        self.assertEqual(
            [module.expression for module in parent.steps],
            ["inner = source + source", "out = inner * inner"],
        )
        self.assertIs(parent.modules["child"], child)
        self.assertIs(child.variables["inner"], inner)
        self.assertEqual(tuple(parent.variables), ("source", "out"))
        self.assertNotIn("inner", parent.variables)
        body = parent.to_dict()
        self.assertEqual(set(body["variables"]), {"source", "out"})
        self.assertEqual(set(body["modules"]["child"]["variables"]), {"inner"})

    def test_defer_inference_leaves_shapes_untouched(self) -> None:
        x = Variable("x", "float32", ("B", "N"))
        y = Variable("y", "float32")
        graph = Graph({"sum": Add(x, x, y)}, defer_inference=True)
        self.assertEqual(y.shape, ())
        graph.infer()
        self.assertEqual(y.shape, ("B", "N"))

    def test_private_variable_may_shadow_an_outer_name(self) -> None:
        outer_x = Variable("x", "float32", (2, 3))
        source = Variable("source", "float32", ("B", "N"))
        shadow = Variable("x", "float32")
        child_out = Variable("out", "float32")
        child = Graph(
            {
                "double": Add(source, source, shadow),
                "square": Mul(shadow, shadow, child_out),
            }
        )
        sink = Variable("sink", "float32")
        parent = Graph({"keep": Mul(outer_x, outer_x, sink), "child": child})
        self.assertIs(parent.variables["x"], outer_x)
        self.assertIs(child.variables["x"], shadow)
        self.assertIsNot(child.variables["x"], parent.variables["x"])
        self.assertEqual(shadow.shape, ("B", "N"))
        self.assertEqual(outer_x.shape, (2, 3))
        body = parent.to_dict()
        self.assertEqual(
            body["variables"]["x"], {"dtype": "float32", "shape": [2, 3]}
        )
        self.assertEqual(
            body["modules"]["child"]["variables"]["x"], {"dtype": "float32"}
        )

    def test_node_cannot_read_and_write_the_same_variable(self) -> None:
        x = Variable("x", "float32", (2,))
        with self.assertRaisesRegex(WireError, "同时读写"):
            Graph({"bridge": _Bridge(x)})


class BlockRowSum(Module):
    """Reduce a block to its leading axis, like a row-wise sum."""

    def infer(self) -> None:
        (x,) = self.inputs
        self.set_output(0, x.shape[:1])


class Block(BaseGraph):
    """A reusable subgraph that owns one private variable per instance."""

    def build(self, x: Variable, y: Variable) -> dict[str, Module]:
        sums = Variable("sums", x.dtype)
        return {
            "reduce": BlockRowSum((x,), (sums,)),
            "square": Mul(sums, sums, y),
        }


class SubgraphTests(unittest.TestCase):
    def test_boundary_and_private_variables(self) -> None:
        x = Variable("x", "float32", ("B", "N"))
        a, b, out = (Variable(n, "float32") for n in ("a", "b", "out"))
        g = Graph(
            {"one": Block(x, a), "two": Block(x, b), "sum": Add(a, b, out)}
        )
        self.assertEqual(out.shape, ("B",))
        self.assertEqual(tuple(g.variables), ("x", "a", "b", "out"))
        one, two = g.modules["one"], g.modules["two"]
        self.assertIsInstance(one, BaseGraph)
        self.assertEqual(one.variables["sums"].name, "sums")
        self.assertIsNot(one.variables["sums"], two.variables["sums"])

    def test_defer_inference(self) -> None:
        x = Variable("x", "float32", ("B", "N"))
        y = Variable("y", "float32")
        block = Block(x, y, defer_inference=True)
        self.assertEqual(y.shape, ())
        block.infer()
        self.assertEqual(y.shape, ("B",))


if __name__ == "__main__":
    unittest.main()
