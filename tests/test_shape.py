from __future__ import annotations

import unittest

from vari_ai import Variable, resolve_dim, resolve_shape


class ShapeTests(unittest.TestCase):
    def test_fold_and_substitute(self) -> None:
        self.assertEqual(resolve_dim("N + N"), "2 * N")
        self.assertEqual(resolve_dim("(N + N + N) // 3"), "N")
        self.assertEqual(resolve_dim("(2 * N) // 3", {"N": 5}), 3)
        self.assertEqual(resolve_dim("(H + 2 * P - K) // S + 1", {"H": 9, "P": 1, "K": 3, "S": 2}), 5)
        self.assertEqual(resolve_shape(("B", "N * (M + 1)", "N % 2"), {"N": 3}), ("B", "3 * (M + 1)", 1))
        formula = resolve_dim("(P - 3) + N", {"P": 1})
        self.assertEqual(resolve_dim(formula, {"N": 2}), 0)

    def test_invalid_dimensions(self) -> None:
        for dim in ["x.y", "x[0]", "len(x)", "__import__('os')", "N / 2", "2**N",
                    "1.0", "True", "3 // 0", "N % 0", "N +", "-1"]:
            with self.subTest(dim=dim), self.assertRaises(ValueError):
                Variable("x", "float32", (dim,))
        with self.assertRaises(ValueError):
            resolve_dim("N - 1", {"N": 0})
        with self.assertRaises(TypeError):
            resolve_dim("B", {"B": True})
