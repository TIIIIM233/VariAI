from __future__ import annotations

import json
import unittest
from graphlib import CycleError
from pathlib import Path

from vari_ai import Add, Concat, Div, Graph, Module, Mul, Split, Sub, Variable, resolve_shape


def example():
    path = Path(__file__).parents[1] / "examples" / "model.json"
    return json.loads(path.read_text(encoding="utf-8"))


class GraphTests(unittest.TestCase):
    def test_concat_then_split_restores_symbolic_shape(self) -> None:
        x = Variable("x", "float32", ("B", "N"), [[1, 2]])
        wide, a, b, result = (Variable(name, x.dtype) for name in ("wide", "a", "b", "result"))
        g = Graph({
            "concat": Concat((x, x), wide, axis=-1),
            "split": Split(wide, (a, b), axis=-1),
            "add": Add(x, a, result),
        })
        g.execute()
        self.assertEqual(a.shape, x.shape)
        self.assertEqual(result.data, [[2, 4]])

    def test_shared_variables_and_fresh_sizes(self) -> None:
        doc = example()
        doc["modules"] = dict(reversed(doc["modules"].items()))
        graph = Graph.from_dict(doc)
        x, y = graph.variables["x"], graph.variables["y"]
        self.assertIs(graph.modules["join"].inputs[0], x)
        self.assertIs(graph.modules["scale"].outputs[0], graph.modules["join"].inputs[1])
        self.assertEqual(y.shape, ("B", "2 * N"))
        self.assertIsNone(y.data)
        graph.execute()
        self.assertEqual(y.data, [[1, 2, 3, 2, 4, 6], [4, 5, 6, 8, 10, 12]])
        x.data = [[3, 4]]
        graph.variables["gain"].data = 3
        graph.execute()
        self.assertIs(graph.variables["y"], y)
        self.assertEqual(y.shape, ("B", "2 * N"))
        self.assertEqual(y.data_shape, (1, 4))
        self.assertEqual(y.data, [[3, 4, 9, 12]])

    def test_model_and_snapshot(self) -> None:
        graph = Graph.from_dict(example())
        graph.execute()
        self.assertEqual(graph.to_dict(), example())
        snapshot = graph.to_dict(snapshot=True)
        restored = Graph.from_dict(json.loads(json.dumps(snapshot)))
        self.assertEqual(restored.to_dict(snapshot=True), snapshot)
        self.assertIsNot(restored.variables["y"], graph.variables["y"])

    def test_edit_json_and_recompute(self) -> None:
        doc = example()
        doc["modules"]["join"]["axis"] = 0
        graph = Graph.from_dict(doc)
        y = graph.variables["y"]
        self.assertEqual(y.shape, ("2 * B", "N"))
        graph.execute()
        self.assertEqual(y.data, [[1, 2, 3], [4, 5, 6], [2, 4, 6], [8, 10, 12]])
        y.data[0][0] = -1
        self.assertEqual(graph.variables["x"].data[0][0], 1)

    def test_infer_without_samples_and_clear_stale_outputs(self) -> None:
        graph = Graph.from_dict(example())
        graph.execute()
        x, y = graph.variables["x"], graph.variables["y"]
        x.data = None
        x.shape = ("B", 3)
        graph.infer()
        self.assertEqual(y.shape, ("B", 6))
        with self.assertRaisesRegex(ValueError, "x: missing data"):
            graph.execute()
        self.assertIsNone(y.data)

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
    def test_primitives_inherit_module_directly(self) -> None:
        for cls in (Add, Sub, Mul, Div, Concat, Split):
            with self.subTest(module=cls.__name__):
                self.assertEqual(cls.__bases__, (Module,))

    def test_arithmetic_broadcast_and_roundtrip(self) -> None:
        x = Variable("x", "float32", ("B", 1), [[6], [12]])
        y = Variable("y", "float32", (3,), [1, 2, 3])
        result = Variable("result", "float32")
        before = x.to_dict(), y.to_dict()
        for cls, symbol, expected in [
            (Add, "+", [[7, 8, 9], [13, 14, 15]]),
            (Sub, "-", [[5, 4, 3], [11, 10, 9]]),
            (Mul, "*", [[6, 12, 18], [12, 24, 36]]),
            (Div, "/", [[6, 3, 2], [12, 6, 4]]),
        ]:
            with self.subTest(module=cls.__name__):
                result.data = None
                node = cls(x, y, result)
                self.assertEqual(node.expression, f"result = x {symbol} y")
                self.assertEqual(cls.math(6, 2), expected[0][1])
                graph = Graph({"op": node})
                self.assertEqual(result.shape, ("B", 3))
                self.assertIsNone(result.data)
                graph.execute()
                self.assertEqual(result.data, expected)
                self.assertEqual((x.to_dict(), y.to_dict()), before)
                doc = graph.to_dict()
                clone = Graph.from_dict(json.loads(json.dumps(doc)))
                self.assertEqual(str(clone.steps[0]), node.expression)
                self.assertIs(type(clone.steps[0]), cls)
                clone.execute()
                self.assertEqual(clone.outputs["result"].data, expected)
                self.assertEqual(clone.to_dict(), doc)

    def test_arithmetic_owns_its_rule_and_reads_live_port_names(self) -> None:
        class Power(Add):
            symbol = "**"

            @staticmethod
            def math(a, b):
                return a ** b

        x, a, y = (Variable(name, "int32") for name in ("x", "a", "y"))
        node = Power(x, a, y)
        self.assertEqual(str(node), "y = x ** a")
        a.name = "bias"
        self.assertEqual(str(node), "y = x ** bias")
        x.data, a.data = 2, 3
        node.execute()
        self.assertEqual(y.data, 8)
        with self.assertRaisesRegex(ValueError, "overwrite"):
            Add(x, a, x)
        self.assertEqual(x.data, 2)

    def test_dynamic_broadcast_rebinds_between_executions(self) -> None:
        x = Variable("x", "int32", ("N",))
        y = Variable("y", "int32", ("M",))
        total, out = (Variable(name, x.dtype) for name in ("total", "out"))
        graph = Graph({"join": Concat((total, total), out), "sum": Add(x, y, total)})
        shape = total.shape
        self.assertEqual(total.resolve_shape({"N": 1, "M": 3}), (3,))
        for x.data, y.data, expected in [([1], [2, 3, 4], [3, 4, 5]), ([5, 6], [1], [6, 7])]:
            graph.execute()
            self.assertEqual(total.shape, shape)
            self.assertEqual(out.data, expected * 2)
            snapshot = graph.to_dict(snapshot=True)
            clone = Graph.from_dict(json.loads(json.dumps(snapshot)))
            clone.execute()
            self.assertEqual(clone.to_dict(snapshot=True), snapshot)
        y.data = [1, 2, 3]
        with self.assertRaisesRegex(ValueError, "broadcast"):
            graph.execute()
        self.assertIsNone(total.data)
        self.assertIsNone(out.data)

    def test_division_preserves_order_and_rejects_zero(self) -> None:
        x = Variable("x", "float32", data=1)
        y = Variable("y", "float32", (2,), [2, 4])
        out = Variable("out", x.dtype)
        div = Div(x, y, out)
        div.execute()
        self.assertEqual(out.data, [0.5, 0.25])
        y.data = [2, 0]
        with self.assertRaises(ZeroDivisionError):
            div.execute()
        self.assertIsNone(out.data)
        y.data = [1, 2]
        div.execute()
        self.assertEqual(out.data, [1, 0.5])

    def test_elementwise_matrix_and_scalar(self) -> None:
        x = Variable("x", "int32", ("B", 2), [[1, 2], [3, 4]])
        y = Variable("y", "int32", data=2)
        result = Variable("result", "int32")
        Add(x, y, result).execute()
        self.assertEqual(result.shape, x.shape)
        self.assertEqual(result.data, [[3, 4], [5, 6]])
        product = Variable("product", "int32")
        Mul(result, x, product).execute()
        self.assertEqual(product.data, [[3, 8], [15, 24]])

    def test_atoms_share_variables_and_keep_their_types(self) -> None:
        x = Variable("x", "int32", data=2)
        a = Variable("a", "int32", data=3)
        b = Variable("b", "int32", data=4)
        temp, y = Variable("temp", "int32"), Variable("y", "int32")
        add, mul = Add(x, a, temp), Mul(temp, b, y)
        self.assertIsInstance(add, Module)
        self.assertIs(add.outputs[0], mul.inputs[0])
        add.execute()
        self.assertEqual(temp.data, 5)
        self.assertIsNone(y.data)

        child = Graph({"sum": add})
        graph = Graph({"product": mul, "child": child})
        self.assertIs(graph.modules["child"], child)
        self.assertEqual(graph.steps, (add, mul))
        graph.execute()
        self.assertEqual(y.data, 20)
        x.data = 10
        graph.execute()
        self.assertEqual((temp.data, y.data), (13, 52))

        restored = Graph.from_dict(json.loads(json.dumps(graph.to_dict())))
        first, second = restored.steps
        self.assertIs(type(first), Add)
        self.assertIs(type(second), Mul)
        self.assertIs(first.outputs[0], second.inputs[0])
        restored.execute()
        self.assertEqual(restored.outputs["y"].data, 52)

    def test_module_is_abstract_and_json_resolves_concrete_types(self) -> None:
        x = Variable("x", "float32", ("N",), [1, 2])
        scale = Variable("scale", "float32", data=3)
        y = Variable("y", "float32")
        with self.assertRaises(TypeError):
            Module((x,), (y,))
        for op, result in [(Add, [4, 5]), (Mul, [3, 6])]:
            with self.subTest(op=op):
                node = op(scale, x, y)
                node.execute()
                self.assertEqual(y.data, result)
                self.assertEqual(y.shape, x.shape)
                doc = node.to_dict()
                self.assertEqual(doc["op"], op.__name__.lower())
                variables = {v.name: v for v in (x, scale, y)}
                self.assertIs(type(Module.from_dict(doc, variables)), op)
                with self.assertRaisesRegex(ValueError, "axis"):
                    Module.from_dict({**doc, "axis": 0}, variables)

    def test_axis_modules_roundtrip_and_validate_ports(self) -> None:
        x = Variable("x", "int32", ("N",), [1, 2])
        wide = Variable("wide", "int32")
        parts = tuple(Variable(name, "int32") for name in "abc")
        with self.assertRaises(ValueError):
            Concat((x,), wide)
        with self.assertRaises(ValueError):
            Split(wide, (x,))
        graph = Graph({"join": Concat((x, x, x), wide, -1), "cut": Split(wide, parts, -1)})
        restored = Graph.from_dict(graph.to_dict())
        self.assertEqual([type(step) for step in restored.steps], [Concat, Split])
        self.assertEqual(restored.to_dict(), graph.to_dict())
        restored.execute()
        for part in restored.outputs.values():
            self.assertEqual(part.shape, x.shape)
            self.assertEqual(part.data, x.data)

    def test_compound_dimensions(self) -> None:
        a = Variable("a", "int32", ("2 * N",), [1, 2, 3, 4])
        b = Variable("b", "int32", ("N",), [5, 6])
        y = Variable("y", "float32")
        Concat((a, b), y).execute()
        self.assertEqual(resolve_shape(y.shape, {"N": 2}), (6,))
        self.assertEqual(y.dtype, "int32")
        self.assertEqual(y.data, [1, 2, 3, 4, 5, 6])
        add = Add(a, a, y)
        with self.assertRaisesRegex(ValueError, "unresolved"):
            add.execute()
        add.execute({"N": 2})
        self.assertEqual(y.data, [2, 4, 6, 8])
        with self.assertRaises(ValueError):
            add.execute({"N": 1})

    def test_split_multiple_outputs_and_odd_sizes(self) -> None:
        x = Variable("x", "int32", ("B", "N"), [[1, 2, 3, 4]])
        a, b = Variable("a", "int32"), Variable("b", "int32")
        split = Split(x, (a, b), axis=-1)
        split.execute()
        self.assertEqual(a.shape, ("B", "N // 2"))
        self.assertEqual((a.data, b.data), ([[1, 2]], [[3, 4]]))
        x.data = [[1, 2, 3]]
        with self.assertRaisesRegex(ValueError, "evenly"):
            split.execute()
        self.assertIsNone(a.data)

    def test_different_sizes_for_one_symbol(self) -> None:
        x = Variable("x", "int32", ("N",), [1, 2])
        y = Variable("y", "int32", ("N",), [1])
        out = Variable("out", "int32")
        with self.assertRaisesRegex(ValueError, "y: expected shape"):
            Concat((x, y), out).execute()
