from __future__ import annotations

import unittest

from vari_ai import Module, Variable


class Bias(Module):
    name = "bias"
    inputs = (Variable("x", "float32", ("B", 4)),)
    outputs = (Variable("y", "float32", ("B", 4)),)
    parameters = (Variable("bias", "float32", ()),)
    state = ()

    def infer(self, inputs, output):
        x = inputs[0]
        return Variable(output, x.dtype, x.shape)


class ModuleTests(unittest.TestCase):
    def test_contract(self) -> None:
        module = Bias()
        self.assertEqual(module.arity, 1)
        self.assertEqual(module.parameters[0].name, "bias")
        self.assertEqual(module.state, ())

    def test_infer(self) -> None:
        x = Variable("x", "float32", ("B", 4))
        y = Bias()(x, output="y")
        self.assertEqual(y.shape, ("B", 4))
        self.assertEqual(y.dtype, "float32")

    def test_dict_roundtrip(self) -> None:
        data = Bias().to_dict()
        self.assertEqual(data["name"], "bias")
        self.assertEqual(data["parameters"][0]["name"], "bias")
        self.assertIsInstance(Module.from_dict(data), Bias)

    def test_from_dict_errors(self) -> None:
        with self.assertRaises(ValueError):
            Module.from_dict({"name": "missing", "inputs": [], "outputs": [], "parameters": [], "state": []})
        data = Bias().to_dict()
        data["parameters"][0]["shape"] = [4]
        with self.assertRaises(ValueError):
            Module.from_dict(data)

    def test_input_count(self) -> None:
        with self.assertRaises(TypeError):
            Bias()(Variable("x", "float32", ("B", 4)), Variable("z", "float32"), output="y")

    def test_invalid_contract(self) -> None:
        with self.assertRaises(TypeError):
            class Bad(Module):
                parameters = []

    def test_invalid_name(self) -> None:
        with self.assertRaises(ValueError):
            class BadName(Module):
                name = "bad name"


if __name__ == "__main__":
    unittest.main()
