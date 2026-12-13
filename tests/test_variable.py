from __future__ import annotations

import unittest

from vari_ai import Variable


class VariableTests(unittest.TestCase):
    def test_valid(self) -> None:
        v = Variable("P", "float32", ("B", "N_o", 2))
        self.assertEqual(v.name, "P")
        self.assertEqual(v.dtype, "float32")
        self.assertEqual(v.shape, ("B", "N_o", 2))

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

    def test_from_dict_invalid(self) -> None:
        with self.assertRaises(ValueError):
            Variable.from_dict({"name": "P"})
        with self.assertRaises(TypeError):
            Variable.from_dict({"name": "P", "dtype": "float32", "shape": 4})


if __name__ == "__main__":
    unittest.main()
