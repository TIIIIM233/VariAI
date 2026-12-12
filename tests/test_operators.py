from __future__ import annotations

import unittest

from vari_ai import Add, Concat, Div, MatMul, Relu, Transpose, Variable, infer_output_dtype


class OperatorTests(unittest.TestCase):
    def test_elementwise(self) -> None:
        a = Variable("a", "float32", ("B", 4))
        b = Variable("b", "float32", ("B", 4))
        self.assertEqual(Add()(a, b, output="c").shape, ("B", 4))
        self.assertEqual(Relu()(a, output="r").shape, ("B", 4))
        self.assertEqual(Add().parameters, ())
        self.assertEqual(Add().state, ())

    def test_elementwise_shape_error(self) -> None:
        a = Variable("a", "float32", ("B", 4))
        b = Variable("b", "float32", ("B", 3))
        with self.assertRaises(ValueError):
            Add()(a, b, output="c")

    def test_matmul(self) -> None:
        a = Variable("a", "float32", ("B", 2, 4))
        b = Variable("b", "float32", ("B", 4, 8))
        self.assertEqual(MatMul()(a, b, output="c").shape, ("B", 2, 8))

    def test_transpose(self) -> None:
        a = Variable("a", "float32", ("B", 2, 4))
        self.assertEqual(Transpose((0, 2, 1))(a, output="t").shape, ("B", 4, 2))

    def test_concat(self) -> None:
        a = Variable("a", "float32", ("B", 2))
        b = Variable("b", "float32", ("B", 3))
        self.assertEqual(Concat(1)(a, b, output="c").shape, ("B", 5))

    def test_infer_output_dtype(self) -> None:
        a = Variable("a", "float32", ("B", 2))
        b = Variable("b", "float32", ("B", 2))
        self.assertEqual(infer_output_dtype("add", (a, b)), "float32")
        i = Variable("i", "int32", ("B", 2))
        with self.assertRaises(TypeError):
            infer_output_dtype("div", (i, i))

    def test_div_dtype(self) -> None:
        a = Variable("a", "bfloat16", ("B", 2))
        b = Variable("b", "bfloat16", ("B", 2))
        self.assertEqual(Div()(a, b, output="c").dtype, "bfloat16")
        i = Variable("i", "int32", ("B", 2))
        with self.assertRaises(TypeError):
            Div()(i, i, output="bad")


if __name__ == "__main__":
    unittest.main()
