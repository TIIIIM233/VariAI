from __future__ import annotations

import unittest

from vari_ai import Add, Module, Variable, infer_output_dtype


class Bias(Module):
    name = "bias"
    parameters = (Variable("bias", "float32", ()),)
    state = ()
    arity = 1

    def infer(self, inputs, output):
        x = inputs[0]
        return Variable(output, infer_output_dtype(self.name, inputs), x.shape)


class ModuleTests(unittest.TestCase):
    def test_operator_is_empty_module(self) -> None:
        op = Add()
        self.assertIsInstance(op, Module)
        self.assertEqual(op.parameters, ())
        self.assertEqual(op.state, ())

    def test_module_parameters(self) -> None:
        module = Bias()
        self.assertEqual(module.parameters[0].name, "bias")
        self.assertEqual(module.state, ())

    def test_module_infer(self) -> None:
        x = Variable("x", "float32", ("B", 4))
        y = Bias()(x, output="y")
        self.assertEqual(y.shape, ("B", 4))
        self.assertEqual(y.dtype, "float32")


if __name__ == "__main__":
    unittest.main()
