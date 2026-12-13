import json
import unittest
from graphlib import CycleError

from vari_ai import (
    Add, BaseGraph, BaseModule, BaseVariable, Concat, CustomModule, Graph, Module, Mul,
    Split, Variable, module_from_dict, module_to_dict,
)


class SumAndDiff(Module):
    ports = (2, 2)

    def infer(self):
        shape = self.inputs[0].shape
        self.set_output(0, shape)
        self.set_output(1, shape)


class DifferenceOfSquares(BaseGraph):
    def build(self, x, y, result):
        total = Variable("total", x.dtype)
        diff = Variable("diff", x.dtype)
        return {
            "pair": SumAndDiff((x, y), (total, diff)),
            "product": Mul(total, diff, result),
        }


class CustomTests(unittest.TestCase):
    def setUp(self):
        self.x = Variable("x", "int32", (), 3)
        self.y = Variable("y", "int32", (), 2)
        self.a = Variable("a", "float32")
        self.b = Variable("b", "float32")

    def test_abstract_contracts(self):
        with self.assertRaises(TypeError):
            BaseVariable("x", "int32")
        self.assertIsInstance(self.x, BaseVariable)

        class MissingInfer(BaseModule):
            pass

        with self.assertRaises(TypeError):
            MissingInfer((self.x,), (self.a,))
        with self.assertRaises(TypeError):
            BaseGraph({})
        self.assertIs(CustomModule, BaseModule)
        self.assertIsInstance(Add(self.x, self.y, self.a), BaseModule)
        self.assertIsInstance(Graph(modules={}), BaseGraph)

    def test_custom_module_shares_variables_with_the_graph(self):
        pair = SumAndDiff((self.x, self.y), (self.a, self.b))
        pair.infer()
        self.assertEqual((self.a.shape, self.b.shape), ((), ()))
        variables = {v.name: v for v in (*pair.inputs, *pair.outputs)}
        restored = module_from_dict(module_to_dict(pair), variables, custom_modules=[SumAndDiff])
        self.assertIsInstance(restored, SumAndDiff)
        self.assertIs(restored.outputs[1], self.b)
        self.assertEqual(restored.expression, "a, b = SumAndDiff(x, y)")
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            module_from_dict(module_to_dict(pair), variables)

    def test_custom_module_checks(self):
        with self.assertRaisesRegex(ValueError, "ports"):
            SumAndDiff((self.x,), (self.a, self.b))
        with self.assertRaisesRegex(ValueError, "overwrite"):
            SumAndDiff((self.x, self.y), (self.a, self.x))

    def test_nested_graphs_keep_private_variables(self):
        left = DifferenceOfSquares(self.x, self.y, self.a)
        right = DifferenceOfSquares(self.a, self.y, self.b)
        graph = Graph({"right": right, "left": left})
        self.assertEqual(set(graph.inputs), {"x", "y"})
        self.assertEqual(set(graph.outputs), {"b"})
        self.assertNotIn("total", graph.variables)
        self.assertIs(left.modules["pair"].outputs[0], left.modules["product"].inputs[0])
        self.assertIsNot(left.variables["total"], right.variables["total"])
        self.assertEqual(graph.variables["b"].shape, ())
        snapshot = graph.to_dict(snapshot=True)
        restored = Graph.from_dict(json.loads(json.dumps(snapshot)), custom_modules=[SumAndDiff])
        self.assertEqual(restored.to_dict(snapshot=True), snapshot)
        self.assertIsNot(
            restored.modules["left"].variables["total"],
            restored.modules["right"].variables["total"],
        )

    def test_build_once_and_defer_inference(self):
        builds = []

        class PairGraph(BaseGraph):
            def build(self, x, y, *, outputs):
                builds.append(x)
                return {"pair": SumAndDiff((x, y), outputs)}

        block = PairGraph(self.x, self.y, outputs=(self.a, self.b), defer_inference=True)
        self.assertEqual(self.a.shape, ())
        self.assertEqual(builds, [self.x])
        block.infer()
        self.assertIs(block.outputs["b"], self.b)
        self.assertEqual(block.variables["a"].dtype, "int32")

    def test_legacy_graph_constructor(self):
        class LegacyGraph(Graph):
            def __init__(self, x, y):
                super().__init__({"double": Add(x, x, y)})

        graph = LegacyGraph(self.x, self.a)
        self.assertEqual(self.a.shape, ())
        self.assertEqual(graph.steps[0].expression, "a = x + x")

    def test_storage_only_variable_survives_nested_graph_restore(self):
        class Scalar(BaseVariable):
            @property
            def data_shape(self):
                return None if self.data is None else ()

        x, y = Scalar("x", "int32", (), 3), Scalar("y", "int32", (), 2)
        temp, out = Scalar("temp", "int32"), Scalar("out", "int32")
        child = Graph({"sum": Add(x, y, temp), "product": Mul(temp, y, out)})
        graph = Graph({"block": child})
        doc = json.loads(json.dumps(graph.to_dict()))
        restored = Graph.from_dict(doc, variable_cls=Scalar)
        self.assertIsInstance(restored.modules["block"].variables["temp"], Scalar)
        self.assertIs(restored.steps[0].outputs[0], restored.steps[1].inputs[0])
        self.assertEqual(restored.to_dict(), doc)
        with self.assertRaises(TypeError):
            Graph.from_dict(doc, variable_cls=dict)

    def test_edit_structure_without_running_modules(self):
        block = DifferenceOfSquares(self.x, self.y, self.a)
        graph = Graph({"block": block})
        doc = graph.to_dict()
        nested = doc["modules"]["block"]
        self.assertEqual(set(nested["variables"]), {"total", "diff"})
        nested["modules"]["product"]["op"] = "add"
        with self.assertRaisesRegex(ValueError, "SumAndDiff"):
            Graph.from_dict(doc)
        edited = Graph.from_dict(doc, custom_modules=[SumAndDiff])
        self.assertIs(type(edited.steps[0]), SumAndDiff)
        self.assertIs(type(edited.steps[1]), Add)

    def test_subgraph_cycle_is_rejected(self):
        x, y, z = (Variable(name, "int32") for name in "xyz")
        with self.assertRaises(CycleError):
            Graph({"first": Add(x, y, z), "second": Add(z, y, x)})


if __name__ == "__main__":
    unittest.main()
