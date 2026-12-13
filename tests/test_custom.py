import json
import unittest
from graphlib import CycleError

from vari_ai import (
    Add, BaseGraph, BaseModule, BaseVariable, Concat, CustomModule, Graph, Module, Mul, Split, Variable,
)


class PlusMinus(Module):
    ports = (2, 2)

    def infer(self):
        self.set_output(0, ())
        self.set_output(1, ())

    def compute(self):
        a, b = self.inputs
        self.outputs[0].data = a.data + b.data
        self.outputs[1].data = a.data - b.data


class DifferenceOfSquares(BaseGraph):
    def build(self, x, y, result):
        total = Variable("total", x.dtype)
        diff = Variable("diff", x.dtype)
        return {
            "pair": PlusMinus((x, y), (total, diff)),
            "product": Mul(total, diff, result),
        }


class CustomTests(unittest.TestCase):
    def setUp(self):
        self.x = Variable("x", "int32", data=3)
        self.y = Variable("y", "int32", data=2)
        self.a = Variable("a", "float32")
        self.b = Variable("b", "float32")

    def test_abstract_contracts(self):
        with self.assertRaises(TypeError):
            BaseVariable("x", "int32")
        self.assertIsInstance(self.x, BaseVariable)

        class MissingCompute(BaseModule):
            def infer(self):
                self.set_output(0, ())

        with self.assertRaises(TypeError):
            MissingCompute((self.x,), (self.a,))
        with self.assertRaises(TypeError):
            BaseGraph({})
        self.assertIs(CustomModule, BaseModule)
        self.assertIsInstance(Add(self.x, self.y, self.a), BaseModule)
        self.assertIsInstance(Graph(modules={}), BaseGraph)

    def test_math_methods_are_required_for_new_variable_types(self):
        class MissingArithmetic(BaseVariable):
            @property
            def data_shape(self):
                return ()

            def _map(self, fn, shape, *inputs):
                return fn(*(x.data for x in inputs))

        self.assertEqual(MissingArithmetic.__abstractmethods__, {"add", "sub", "mul", "div"})
        with self.assertRaises(TypeError):
            MissingArithmetic("x", "int32")

    def test_variable_math_survives_nested_graph_restore(self):
        calls = []

        class Scalar(BaseVariable):
            @property
            def data_shape(self):
                return None if self.data is None else ()

            def _map(self, fn, shape, *inputs):
                return fn(*(x.data for x in inputs))

            def add(self, left, right):
                calls.append(("add", self.name))
                self.apply(lambda a, b: a + b, left, right)

            def sub(self, left, right):
                self.apply(lambda a, b: a - b, left, right)

            def mul(self, left, right):
                calls.append(("mul", self.name))
                self.apply(lambda a, b: a * b, left, right)

            def div(self, left, right):
                self.apply(lambda a, b: a / b, left, right)

        x, y = Scalar("x", "int32", data=3), Scalar("y", "int32", data=2)
        temp, out = Scalar("temp", "int32"), Scalar("out", "int32")
        child = Graph({"sum": Add(x, y, temp), "product": Mul(temp, y, out)})
        graph = Graph({"block": child})
        doc = json.loads(json.dumps(graph.to_dict()))
        restored = Graph.from_dict(doc, variable_cls=Scalar)
        self.assertEqual(calls, [])  # Shape inference must not execute arithmetic.
        self.assertIsInstance(restored.modules["block"].variables["temp"], Scalar)
        self.assertIs(restored.steps[0].outputs[0], restored.steps[1].inputs[0])
        for g in (graph, restored):
            g.execute()
            self.assertEqual(g.outputs["out"].data, 10)
            self.assertEqual(g.to_dict(), doc)
        self.assertEqual(calls, [("add", "temp"), ("mul", "out")] * 2)
        with self.assertRaises(TypeError):
            Graph.from_dict(doc, variable_cls=dict)

    def test_build_once_and_defer_inference(self):
        builds = []

        class PairGraph(BaseGraph):
            def build(self, x, y, *, outputs):
                builds.append(x)
                return {"pair": PlusMinus((x, y), outputs)}

        block = PairGraph(self.x, self.y, outputs=(self.a, self.b), defer_inference=True)
        self.assertEqual(self.a.dtype, "float32")
        block.infer()
        self.assertEqual(self.a.dtype, "int32")
        block.execute()
        self.assertEqual((self.a.data, self.b.data), (5, 1))
        self.x.data = 6
        block.execute()
        self.assertEqual((self.a.data, self.b.data), (8, 4))
        self.assertEqual(builds, [self.x])
        self.assertIs(block.outputs["b"], self.b)

    def test_legacy_graph_constructor(self):
        class LegacyGraph(Graph):
            def __init__(self, x, y):
                super().__init__({"double": Add(x, x, y)})

        LegacyGraph(self.x, self.a).execute()
        self.assertEqual(self.a.data, 6)

    def test_standalone_module(self):
        pair = PlusMinus((self.x, self.y), (self.a, self.b))
        pair.infer()
        self.assertEqual(self.a.dtype, "int32")
        self.assertIsNone(self.a.data)
        pair.execute()
        self.assertEqual((self.a.data, self.b.data), (5, 1))
        variables = {v.name: v for v in (*pair.inputs, *pair.outputs)}
        restored = Module.from_dict(pair.to_dict(), variables, custom_modules=[PlusMinus])
        self.assertIsInstance(restored, PlusMinus)
        self.assertIs(restored.outputs[1], self.b)
        self.x.data = 10
        restored.execute()
        self.assertEqual((self.a.data, self.b.data), (12, 8))

    def test_custom_module_checks(self):
        with self.assertRaisesRegex(ValueError, "ports"):
            PlusMinus((self.x,), (self.a, self.b))
        with self.assertRaisesRegex(ValueError, "overwrite"):
            PlusMinus((self.x, self.y), (self.a, self.x))
        self.x.data, self.x.shape = [3], (1,)

        class WrongShape(CustomModule):
            def infer(self):
                self.set_output(0, self.inputs[0].shape)

            def compute(self):
                self.outputs[0].data = 42

        with self.assertRaisesRegex(ValueError, "expected shape"):
            WrongShape((self.x,), (self.a,)).execute()

    def test_reuse_with_isolated_intermediates(self):
        left = DifferenceOfSquares(self.x, self.y, self.a)
        right = DifferenceOfSquares(self.a, self.y, self.b)
        graph = Graph({"right": right, "left": left})
        self.assertEqual(set(graph.inputs), {"x", "y"})
        self.assertEqual(set(graph.outputs), {"b"})
        self.assertNotIn("total", graph.variables)
        graph.execute()
        self.assertEqual(left.variables["total"].data, 5)
        self.assertEqual(right.variables["total"].data, 7)
        self.assertEqual((self.a.data, self.b.data), (5, 21))

        outer = Graph({"pipeline": graph})
        snapshot = outer.to_dict(snapshot=True)
        restored = Graph.from_dict(json.loads(json.dumps(snapshot)), custom_modules=[PlusMinus])
        self.assertEqual(restored.to_dict(snapshot=True), snapshot)
        nodes = restored.modules["pipeline"].modules
        self.assertIsInstance(nodes["left"].modules["pair"], PlusMinus)
        self.assertIs(nodes["left"].outputs["a"], nodes["right"].inputs["a"])
        self.assertIsNot(nodes["left"].variables["total"], nodes["right"].variables["total"])
        restored.inputs["x"].data = 4
        restored.execute()
        self.assertEqual(restored.outputs["b"].data, 140)

    def test_edit_structure_without_executing_json(self):
        block = DifferenceOfSquares(self.x, self.y, self.a)
        graph = Graph({"block": block})
        graph.execute()
        doc = graph.to_dict()
        nested = doc["modules"]["block"]
        self.assertEqual(set(nested["variables"]), {"total", "diff"})
        self.assertNotIn("data", nested["variables"]["total"])
        nested["modules"]["product"]["op"] = "add"
        with self.assertRaisesRegex(ValueError, "PlusMinus"):
            Graph.from_dict(doc)
        edited = Graph.from_dict(doc, custom_modules=[PlusMinus])
        edited.execute()
        self.assertEqual(edited.outputs["a"].data, 6)
        nested["modules"]["pair"]["custom"] = "os.system"
        with self.assertRaisesRegex(ValueError, "os.system"):
            Graph.from_dict(doc, custom_modules=[PlusMinus])

    def test_nested_input_shape_is_produced_by_parent(self):
        x = Variable("x", "int32", ("B", "N"), [[1, 2, 3]])
        wide = Variable("wide", x.dtype)
        child = Graph({
            "split": Split(wide, (self.a, self.b), axis=1),
        }, defer_inference=True)
        graph = Graph({
            "child": child,
            "join": Concat((x, x), wide, axis=1),
        })
        self.assertEqual(self.a.shape, x.shape)
        doc = graph.to_dict()
        doc["variables"]["wide"]["shape"] = []  # Derived metadata may be stale after editing.
        restored = Graph.from_dict(doc)
        restored.execute()
        self.assertEqual(restored.outputs["b"].data, x.data)

    def test_private_leak_and_subgraph_cycle(self):
        left = DifferenceOfSquares(self.x, self.y, self.a)
        leak = Add(left.variables["total"], self.y, self.b)
        with self.assertRaisesRegex(ValueError, "private"):
            Graph({"block": left, "leak": leak})
        with self.assertRaises(CycleError):
            Graph({"block": left, "cycle": Add(self.a, self.y, self.x)})
