import unittest

from vari_ai.shape import resolve_dim, resolve_shape
from vari_ai.errors import ShapeError


class ResolveTests(unittest.TestCase):
    def test_fold_and_cancel(self):
        self.assertEqual(resolve_dim("N + N"), "2 * N")
        self.assertEqual(resolve_dim("(2 * N) // 2"), "N")

    def test_substitute(self):
        self.assertEqual(resolve_shape(("B", "2 * N"), {"N": 3}), ("B", 6))
        self.assertEqual(resolve_dim("(H + 2 * P - K) // S + 1",
                                     {"H": 9, "P": 1, "K": 3, "S": 2}), 5)

    def test_rejects_python_and_junk(self):
        for bad in ["__import__('os')", "open('x')", "bad name", "N + ", "1 / 2", "-1", "(N"]:
            with self.subTest(bad=bad), self.assertRaises(ShapeError):
                resolve_dim(bad)
        with self.assertRaises(TypeError):
            resolve_shape([2, 3])
        for deep in ["(" * 500 + "N" + ")" * 500, "N" * 600]:
            with self.subTest(deep=deep[:8]), self.assertRaises(ShapeError):
                resolve_dim(deep)

