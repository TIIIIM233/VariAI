from __future__ import annotations

import unittest

from vari_ai import Module, Variable


class Bias(Module):
    name = "bias"
    inputs = (Variable("x", "float32", ("B", 4)),)
    outputs = (Variable("y", "float32", ("B", 4)),)
    parameters = (Variable("bias", "float32", ()),)
    state = ()

    def infer(self, inputs):
        x = inputs[0]
        return {"y": Variable("y", x.dtype, x.shape)}


class Invert(Module):
    name = "test_invert"
    inputs = (Variable("x", "float32", ("B", 4)),)
    outputs = (Variable("y", "float32", ("B", 4)),)

    def infer(self, inputs):
        return {"y": Variable("y", inputs[0].dtype, inputs[0].shape)}

    def infer_partial(self, known):
        result = dict(known)
        if "x" in known:
            result["y"] = Variable("y", known["x"].dtype, known["x"].shape)
        elif "y" in known:
            result["x"] = Variable("x", known["y"].dtype, known["y"].shape)
        return result


class ModuleTests(unittest.TestCase):
    def test_contract(self) -> None:
        module = Bias()
        self.assertEqual(module.arity, 1)
        self.assertEqual(module.parameters[0].name, "bias")
        self.assertEqual(module.state, ())

    def test_infer(self) -> None:
        x = Variable("x", "float32", ("B", 4))
        y = Bias()(x)["y"]
        self.assertEqual(y.shape, ("B", 4))
        self.assertEqual(y.dtype, "float32")

    def test_execute_forward(self) -> None:
        result = Bias().execute({"x": Variable("x", "float32", ("B", 4))})
        self.assertEqual(result["y"].shape, ("B", 4))

    def test_execute_mutates_known_output(self) -> None:
        y = Variable("y", "float32", ())
        Bias().execute({"x": Variable("x", "float32", ("B", 4)), "y": y})
        self.assertEqual(y.shape, ("B", 4))

    def test_execute_reuses_output_variable(self) -> None:
        module = Bias()
        x = Variable("x", "float32", ("B", 4))
        first = module.execute({"x": x})["y"]
        second = module.execute({"x": x})["y"]
        self.assertIs(first, second)

    def test_execute_partial(self) -> None:
        result = Invert().execute({"y": Variable("y", "float32", ("B", 4))})
        self.assertEqual(result["x"].shape, ("B", 4))

    def test_execute_partial_unsupported(self) -> None:
        with self.assertRaises(NotImplementedError):
            Bias().execute({"y": Variable("y", "float32", ("B", 4))})

    def test_dict_roundtrip(self) -> None:
        data = Bias().to_dict()
        self.assertEqual(data["name"], "bias")
        self.assertEqual(data["parameters"][0]["name"], "bias")
        self.assertIsInstance(Module.from_dict(data), Bias)

    def test_from_dict_errors(self) -> None:
        with self.assertRaises(ValueError):
            Module.from_dict({"name": "missing"})

    def test_input_count(self) -> None:
        with self.assertRaises(TypeError):
            Bias()(Variable("x", "float32", ("B", 4)), Variable("z", "float32"))


if __name__ == "__main__":
    unittest.main()
