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


if __name__ == "__main__":
    unittest.main()
