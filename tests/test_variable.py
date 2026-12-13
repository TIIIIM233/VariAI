from __future__ import annotations

import unittest

from vari_ai import Variable


class VariableTests(unittest.TestCase):
    def test_valid(self) -> None:
        v = Variable("P", "float32", ("B", "N_o", 2))
        self.assertEqual((v.name, v.dtype, v.shape), ("P", "float32", ("B", "N_o", 2)))

    def test_resolve_shape_without_overwriting_symbols(self) -> None:
        x = Variable("x", "float32", ("B", "2 * N"))
        self.assertEqual(x.resolve_shape({"N": 3}), ("B", 6))
        self.assertEqual(x.shape, ("B", "2 * N"))

    def test_set_spec_updates_in_place(self) -> None:
        y = Variable("y", "float32")
        reader = y
        y.set_spec(("B", 3), "int32")
        self.assertIs(reader, y)
        self.assertEqual((y.shape, y.dtype), (("B", 3), "int32"))

    def test_normalize_axis(self) -> None:
        v = Variable("v", "float32", (2, 3, 4))
        self.assertEqual(v.normalize_axis(None), 0)
        self.assertEqual(v.normalize_axis(-1), 2)
        for bad in (3, -4):
            with self.subTest(axis=bad), self.assertRaises(ValueError):
                v.normalize_axis(bad)
        with self.assertRaises(TypeError):
            v.normalize_axis(1.0)

    def test_input_shapes_require_matching_dtypes(self) -> None:
        x = Variable("x", "float32", ("N",))
        a = Variable("a", "float32")
        self.assertEqual(Variable.input_shapes(x, a), (("N",), ()))
        with self.assertRaisesRegex(ValueError, "dtype"):
            Variable.input_shapes(x, Variable("b", "int32"))
        with self.assertRaises(ValueError):
            Variable.input_shapes()
        with self.assertRaises(TypeError):
            Variable.input_shapes(x, 2)

    def test_dict_roundtrip(self) -> None:
        v = Variable("P", "float32", ("B", "N_o", 2))
        self.assertEqual(v.to_dict(), {"name": "P", "dtype": "float32", "shape": ["B", "N_o", 2]})
        self.assertEqual(Variable.from_dict(v.to_dict()), v)

    def test_invalid_name_dtype_and_shape(self) -> None:
        with self.assertRaises(ValueError):
            Variable("", "float32")
        with self.assertRaises(ValueError):
            Variable("P", "")
        for shape in [(-1,), (True,), (2.5,), ("bad name",)]:
            with self.subTest(shape=shape), self.assertRaises((ValueError, TypeError)):
                Variable("P", "float32", shape)

    def test_mutable(self) -> None:
        v = Variable("P", "float32", ("B", 4))
        v.shape = ("B", 8)
        v.dtype = "float16"
        self.assertEqual((v.shape, v.dtype), (("B", 8), "float16"))

    def test_from_dict_invalid(self) -> None:
        with self.assertRaises(ValueError):
            Variable.from_dict({"name": "P"})
        with self.assertRaises(TypeError):
            Variable.from_dict({"name": "P", "dtype": "float32", "shape": 4})


if __name__ == "__main__":
    unittest.main()
