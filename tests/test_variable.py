from __future__ import annotations

import unittest

from vari_ai import Variable


class VariableTests(unittest.TestCase):
    def test_explicit_broadcast_copies_only_into_output(self) -> None:
        x = Variable("x", "int32", (3,), [1, 2, 3])
        out = Variable("out", "float32")
        out.broadcast(x, ("B", 3), symbols={"B": 2})
        self.assertEqual(out.data, [[1, 2, 3], [1, 2, 3]])
        self.assertEqual((out.dtype, out.shape), (x.dtype, ("B", 3)))
        out.data[0][0] = 10
        self.assertEqual(x.data[0], 1)
        self.assertEqual(out.data[1][0], 1)
        out.broadcast(x, (0, 3))
        self.assertEqual((out.data, out.data_shape), ([], (0, 3)))
        for shape in [(3, 1), (2,), (), ("B", 3), (-1, 3)]:
            out.data = []
            with self.subTest(shape=shape), self.assertRaises(ValueError):
                out.broadcast(x, shape)
            self.assertIsNone(out.data)
        with self.assertRaises(ValueError):
            x.broadcast(x, (2, 3))

    def test_explicit_broadcast_uses_observed_compound_extent(self) -> None:
        x = Variable("x", "int32", ("2 * N",), [1, 2, 3, 4])
        out = Variable("out", "int32")
        out.broadcast(x, (2, 4))
        self.assertEqual(out.data, [[1, 2, 3, 4], [1, 2, 3, 4]])
        self.assertEqual(x.shape, ("2 * N",))
        with self.assertRaises(ValueError):
            out.broadcast(x, (2, 3))
        self.assertIsNone(out.data)

    def test_multi_input_broadcast_aligns_trailing_axes(self) -> None:
        x = Variable("x", "int32", ("B", 1, 1), [[[1]], [[2]]])
        y = Variable("y", "int32", (2, 1), [[10], [20]])
        z = Variable("z", "int32", (3,), [1, 2, 3])
        out = Variable("out", "int32")
        out.apply(lambda a, b, c: a * b - c, x, y, z)
        self.assertEqual(out.shape, ("B", 2, 3))
        self.assertEqual(out.data, [[[9, 8, 7], [19, 18, 17]], [[19, 18, 17], [39, 38, 37]]])
        out.apply(lambda a, b: a + b, z, Variable("empty", "int32", (0, 1), []))
        self.assertEqual((out.shape, out.data), ((0, 3), []))

    def test_output_variable_owns_elementwise_math(self) -> None:
        x = Variable("x", "int32", ("B", 2), [[1, 2], [3, 4]])
        a = Variable("a", "int32", data=3)
        y = Variable("y", "float32")
        y.add(x, a)
        self.assertEqual((y.shape, y.dtype), (x.shape, x.dtype))
        self.assertEqual(y.data, [[4, 5], [6, 7]])
        y.mul(a, x)
        self.assertEqual(y.data, [[3, 6], [9, 12]])
        y.data[0][0] = -1
        self.assertEqual(x.data, [[1, 2], [3, 4]])
        x.data = [[5, 6]]
        y.apply(lambda u, v, w: u * v - w, x, a, x)
        self.assertEqual((y.shape, y.data), (("B", 2), [[10, 12]]))
        y.apply(abs, a)
        self.assertEqual((y.shape, y.data), ((), 3))

    def test_mapping_validates_inputs_and_never_overwrites_them(self) -> None:
        x = Variable("x", "int32", ("N",), [1, 2])
        y = Variable("y", "int32")
        with self.assertRaisesRegex(ValueError, "overwrite"):
            x.add(x, x)
        self.assertEqual(x.data, [1, 2])
        for bad in [
            Variable("a", "float32", data=2), Variable("b", "int32", (3,), [1, 2, 3]),
            Variable("c", "int32", ("N",), [1]), Variable("d", "int32"),
        ]:
            with self.subTest(var=bad.name):
                y.add(x, x)
                with self.assertRaises(ValueError):
                    y.mul(x, bad)
                self.assertIsNone(y.data)
        with self.assertRaises(TypeError):
            y.add(x, 2)
        with self.assertRaises(ValueError):
            y.apply(abs)

    def test_mapping_scalar_results_and_empty_dimensions(self) -> None:
        x = Variable("x", "float32", ("N",), [])
        a = Variable("a", "float32", data=10)
        y = Variable("y", "float32")
        y.add(a, x)
        self.assertEqual((y.shape, y.data), (("N",), []))
        with self.assertRaises(TypeError):
            y.apply(None, x)
        for bad in [True, [1], None, float("inf"), float("nan")]:
            with self.subTest(value=bad), self.assertRaises((TypeError, ValueError)):
                y.apply(lambda _: bad, a)
            self.assertIsNone(y.data)

    def test_valid(self) -> None:
        v = Variable("P", "float32", ("B", "N_o", 2))
        self.assertEqual(v.name, "P")
        self.assertEqual(v.dtype, "float32")
        self.assertEqual(v.shape, ("B", "N_o", 2))

    def test_resolve_shape_without_overwriting_symbols(self) -> None:
        x = Variable("x", "float32", ("B", "2 * N"))
        self.assertEqual(x.resolve_shape({"N": 3}), ("B", 6))
        self.assertEqual(x.shape, ("B", "2 * N"))

    def test_invalid_name(self) -> None:
        with self.assertRaises(ValueError):
            Variable("", "float32")

    def test_invalid_dtype(self) -> None:
        with self.assertRaises(ValueError):
            Variable("P", "")

    def test_invalid_shape(self) -> None:
        for shape in [(-1,), (True,), (2.5,), ("bad name",)]:
            with self.assertRaises((ValueError, TypeError)):
                Variable("P", "float32", shape)

    def test_mutable(self) -> None:
        v = Variable("P", "float32", ("B", 4))
        v.shape = ("B", 8)
        v.dtype = "float16"
        self.assertEqual(v.shape, ("B", 8))
        self.assertEqual(v.dtype, "float16")

    def test_dict_roundtrip(self) -> None:
        v = Variable("P", "float32", ("B", "N_o", 2))
        self.assertEqual(v.to_dict(), {"name": "P", "dtype": "float32", "shape": ["B", "N_o", 2]})
        self.assertEqual(Variable.from_dict(v.to_dict()), v)

    def test_data_roundtrip_is_independent(self) -> None:
        x = Variable("x", "float32", ("B", "N"), [[1, 2], [3, 4]])
        self.assertEqual(x.data_shape, (2, 2))
        doc = x.to_dict()
        y = Variable.from_dict(doc)
        self.assertEqual(x, y)
        doc["data"][0][0] = 99
        self.assertEqual(x.data[0][0], 1)
        self.assertEqual(y.data[0][0], 1)
        self.assertNotIn("data", x.to_dict(include_data=False))
        x.data = [[0]]
        self.assertEqual(x.data_shape, (1, 1))
        self.assertEqual(x.shape, ("B", "N"))

    def test_scalar_empty_and_missing_are_distinct(self) -> None:
        self.assertEqual(Variable("s", "int32", (), 0).data_shape, ())
        self.assertEqual(Variable("v", "int32", (0,), []).data_shape, (0,))
        self.assertIsNone(Variable("x", "int32").data_shape)

    def test_data_validation(self) -> None:
        for data in [True, 1, [[1], []], [[1, 2]], [[1], [float("inf")]], [["1"]]]:
            with self.subTest(data=data), self.assertRaises((TypeError, ValueError)):
                Variable("x", "float32", ("B", "B"), data)
        with self.assertRaises(ValueError):
            Variable("x", "float32", ("B", "2 * B"), [[1]])

    def test_from_dict_invalid(self) -> None:
        with self.assertRaises(ValueError):
            Variable.from_dict({"name": "P"})
        with self.assertRaises(TypeError):
            Variable.from_dict({"name": "P", "dtype": "float32", "shape": 4})


if __name__ == "__main__":
    unittest.main()
