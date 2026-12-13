from __future__ import annotations

import unittest

from vari_ai import Variable


class VariableTests(unittest.TestCase):
    def test_storage_has_no_broadcast_or_arithmetic_methods(self) -> None:
        x = Variable("x", "float32")
        for method in ("broadcast", "apply", "add", "sub", "mul", "div"):
            self.assertFalse(hasattr(x, method), method)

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
