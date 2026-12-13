from __future__ import annotations

import unittest

from vari_ai import Variable


class VariableTests(unittest.TestCase):
    def test_valid(self) -> None:
        v = Variable("P", "float32", ("B", "N_o", 2))
        self.assertEqual(v.shape, ("B", "N_o", 2))
        self.assertEqual(v.rank, 3)
        self.assertEqual(v.symbols, ("B", "N_o"))
        self.assertFalse(v.is_concrete)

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

    def test_dict_roundtrip(self) -> None:
        v = Variable("P", "float32", ("B", 4))
        self.assertEqual(Variable.from_dict(v.to_dict()), v)

    def test_scalar(self) -> None:
        v = Variable("bias", "float32")
        self.assertTrue(v.is_scalar)
        self.assertTrue(v.is_concrete)


if __name__ == "__main__":
    unittest.main()
