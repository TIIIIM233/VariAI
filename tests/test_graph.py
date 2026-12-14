from __future__ import annotations

import json
import unittest
from graphlib import CycleError
from pathlib import Path

from vari_ai import (
    Add, Concat, Div, Graph, Module, Mul, Split, Sub, Variable, resolve_shape, shapes_of,
)


def example():
    path = Path(__file__).parents[1] / "examples" / "model.json"
    return json.loads(path.read_text(encoding="utf-8"))


class GraphTests(unittest.TestCase):
    def test_concat_then_split_restores_symbolic_shape(self) -> None:
        x = Variable("x", "float32", ("B", "N"))
        wide, a, b, result = (Variable(name, x.dtype) for name in ("wide", "a", "b", "result"))
        graph = Graph({
            "concat": Concat((x, x), wide, axis=-1),
            "split": Split(wide, (a, b), axis=-1),
            "add": Add(x, a, result),
        })
        self.assertEqual(a.shape, ("B", "N"))
        self.assertEqual(result.shape, ("B", "N"))
        self.assertEqual(resolve_shape(result.shape, {"B": 2, "N": 3}), (2, 3))
        self.assertEqual([str(step) for step in graph.steps], [
            "wide = Concat(x, x, axis=-1)", "a, b = Split(wide, axis=-1)", "result = x + a",
        ])

    def test_shared_variables_and_fresh_sizes(self) -> None:
        doc = example()
        doc["modules"] = dict(reversed(doc["modules"].items()))
        graph = Graph.from_dict(doc)
        x, y = graph.variables["x"], graph.variables["y"]
        self.assertIs(graph.modules["join"].inputs[0], x)
        self.assertIs(graph.modules["scale"].outputs[0], graph.modules["join"].inputs[1])
        self.assertEqual(y.shape, ("B", "2 * N"))
        self.assertEqual(resolve_shape(y.shape, {"B": 2, "N": 3}), (2, 6))
        x.shape = ("B", 5)
        graph.infer()
        self.assertEqual(y.shape, ("B", 10))
        self.assertIs(graph.variables["y"], y)

    def test_model_roundtrip(self) -> None:
        graph = Graph.from_dict(example())
        self.assertEqual(graph.to_dict(), example())
        restored = Graph.from_dict(json.loads(json.dumps(graph.to_dict())))
        self.assertEqual(restored.to_dict(), graph.to_dict())

    def test_bad_edits_are_rejected(self) -> None:
        for change in [{"op": "import"}, {"inputs": ["x", "typo"]}, {"axes": 1},
                       {"axis": 2}, {"outputs": ["scaled"]}]:
            doc = example()
            doc["modules"]["join"].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                Graph.from_dict(doc)
        doc = example()
        doc["modules"]["scale"]["inputs"][0] = "y"
        with self.assertRaises(CycleError):
            Graph.from_dict(doc)

    def test_unique_names_and_one_writer(self) -> None:
        a, b, c = (Variable(name, "int32") for name in "abc")
        add = Add(a, b, c)
        with self.assertRaisesRegex(ValueError, "multiple writers"):
            Graph({"first": add, "second": add})
        with self.assertRaisesRegex(ValueError, "different variables"):
            Graph({"first": add, "second": Mul(a, c, Variable("b", "int32"))})


class ModuleTests(unittest.TestCase):
    def test_port_shapes_require_one_dtype(self) -> None:
        x = Variable("x", "float32", ("N",))
        a = Variable("a", "float32")
        self.assertEqual(shapes_of((x, a)), (("N",), ()))
        with self.assertRaisesRegex(ValueError, "dtype"):
            shapes_of((x, Variable("b", "int32")))
        with self.assertRaises(ValueError):
            shapes_of(())
        with self.assertRaises(TypeError):
            shapes_of((x, 2))

    def test_primitives_inherit_module_directly(self) -> None:
        for cls in (Add, Sub, Mul, Div, Concat, Split):
            with self.subTest(module=cls.__name__):
                self.assertEqual(cls.__bases__, (Module,))

    def test_arithmetic_infers_broadcast_shape_and_expression(self) -> None:
        x = Variable("x", "float32", ("B", 1))
        y = Variable("y", "float32", (3,))
        result = Variable("result", "float32")
        for cls, symbol in [(Add, "+"), (Sub, "-"), (Mul, "*"), (Div, "/")]:
            with self.subTest(module=cls.__name__):
                node = cls(x, y, result)
                node.infer()
                self.assertEqual(result.shape, ("B", 3))
                self.assertEqual(str(node), f"result = x {symbol} y")
                variables = {v.name: v for v in (x, y, result)}
                restored = Module.from_dict(node.to_dict(), variables)
                self.assertIs(type(restored), cls)
                self.assertEqual(restored.expression, node.expression)

    def test_arithmetic_rejects_incompatible_shapes(self) -> None:
        x = Variable("x", "float32", (2, 3))
        y = Variable("y", "float32", (2,))
        with self.assertRaisesRegex(ValueError, "broadcast"):
            Add(x, y, Variable("result", "float32")).infer()

    def test_axis_modules_roundtrip_and_validate_ports(self) -> None:
        x = Variable("x", "float32", ("B", 4))
        wide = Variable("wide", "float32")
        left, right = Variable("left", "float32"), Variable("right", "float32")
        graph = Graph({"concat": Concat((x, x), wide, axis=-1),
                       "split": Split(wide, (left, right), axis=-1)})
        self.assertEqual((wide.shape, left.shape), (("B", 8), ("B", 4)))
        restored = Graph.from_dict(json.loads(json.dumps(graph.to_dict())))
        self.assertEqual([type(step) for step in restored.steps], [Concat, Split])
        self.assertEqual(restored.to_dict(), graph.to_dict())
        with self.assertRaisesRegex(ValueError, "ports"):
            Concat((x,), wide)
        with self.assertRaisesRegex(ValueError, "axis"):
            Concat((x, x), wide, axis=2).infer()

    def test_compound_dimensions(self) -> None:
        a = Variable("a", "int32", ("2 * N",))
        b = Variable("b", "int32", ("N",))
        y = Variable("y", "float32")
        Concat((a, b), y).infer()
        self.assertEqual(resolve_shape(y.shape, {"N": 2}), (6,))
        Add(a, a, y).infer()
        self.assertEqual(resolve_shape(y.shape, {"N": 2}), (4,))

    def test_split_multiple_outputs_and_odd_sizes(self) -> None:
        x = Variable("x", "int32", (1, 4))
        a, b = Variable("a", "int32"), Variable("b", "int32")
        Split(x, (a, b), axis=-1).infer()
        self.assertEqual((a.shape, b.shape), ((1, 2), (1, 2)))
        x.shape = (1, 3)
        with self.assertRaisesRegex(ValueError, "evenly"):
            Split(x, (a, b), axis=-1).infer()

    def test_module_is_abstract_and_json_resolves_concrete_types(self) -> None:
        x = Variable("x", "float32", ("N",))
        scale = Variable("scale", "float32")
        y = Variable("y", "float32")
        with self.assertRaises(TypeError):
            Module((x,), (y,))
        for op in (Add, Mul):
            with self.subTest(op=op):
                node = op(scale, x, y)
                node.infer()
                self.assertEqual(y.shape, ("N",))
                doc = node.to_dict()
                self.assertEqual(doc["op"], op.__name__.lower())
                variables = {v.name: v for v in (x, scale, y)}
                self.assertIs(type(Module.from_dict(doc, variables)), op)
                with self.assertRaisesRegex(ValueError, "axis"):
                    Module.from_dict({**doc, "axis": 0}, variables)


if __name__ == "__main__":
    unittest.main()
