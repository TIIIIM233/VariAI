"""Real end-to-end symbolic condition and min/max tests for the restricted evaluator.

Runs through parse_shape_op / evaluate_shape_op with the in-package symbolic and
solver backends connected directly; no module fakes, patches or skips.
"""
from __future__ import annotations

import unittest

from vari_ai.shape_ops import ShapeOpError, evaluate_shape_op, parse_shape_op


def _eval(src, *inputs):
    return evaluate_shape_op(parse_shape_op(src, check_registry=False), inputs)


class SymbolicMinMaxRealTests(unittest.TestCase):
    def test_concrete_min_max(self):
        src = "def MM(x, y):\n    return (min(x[0], y[0]), max(x[0], y[0]))\n"
        self.assertEqual(_eval(src, (3,), (5,)), (3, 5))

    def test_max_next_symbolic(self):
        src = "def Mx(x):\n    return (max(x[0], x[0] + 1),)\n"
        self.assertEqual(_eval(src, ("N",)), ("N + 1",))

    def test_min_with_zero_axis(self):
        src = "def Mn(x):\n    return (min(x[0], 0),)\n"
        self.assertEqual(_eval(src, ("N",)), (0,))

    def test_max_three_terms_returns_sum(self):
        src = "def Ms(x, y):\n    return (max(x[0], y[0], x[0] + y[0]),)\n"
        out = _eval(src, ("N",), ("M",))
        self.assertEqual(len(out), 1)
        self.assertIn(out[0].replace(" ", ""), ("N+M", "M+N"))

    def test_identical_symbol_min_returns_that_symbol(self):
        src = "def Same(x):\n    return (min(x[0], x[0]),)\n"
        self.assertEqual(_eval(src, ("B",)), ("B",))

    def test_positive_symbol_ge_one_condition(self):
        src = "def Ge(x):\n    if x[0] >= 1:\n        return (1,)\n    return (2,)\n"
        self.assertEqual(_eval(src, ("N",)), (1,))


    def test_structural_pick_and_reflexive_le(self):
        pick = "def Pick(x, y):\n    if x[0] == y[0]:\n        return x\n    return y\n"
        self.assertEqual(_eval(pick, ("B",), ("B",)), ("B",))
        le = "def Le(x):\n    if x[0] <= x[0]:\n        return (1,)\n    return (2,)\n"
        self.assertEqual(_eval(le, ("N",)), (1,))

    def test_undecidable_distinct_min_max_and_ordering_keep_condition(self):
        cases = [
            ("def Mn(x, y):\n    return (min(x[0], y[0]),)\n", (("B",), ("N",))),
            ("def Mx(x, y):\n    return (max(x[0], y[0]),)\n", (("B",), ("N",))),
            ("def Mx2(x):\n    return (max(x[0], 2),)\n", (("B",),)),
            ("def Lt(x, y):\n    if x[0] < y[0]:\n        return (1,)\n    return (2,)\n", (("B",), ("N",))),
        ]
        for src, inputs in cases:
            with self.assertRaises(ShapeOpError) as raised:
                _eval(src, *inputs)
            self.assertEqual(raised.exception.code, "condition", src)
            self.assertIn("无法证明", raised.exception.message, src)

    def test_assigned_possibly_zero_divisor_quotient_remains_unproven(self):
        assigned = (
            "def Assigned(x, y):\n"
            "    t = x[0] // (y[0] - 1)\n"
            "    if t == t:\n"
            "        return (1,)\n"
            "    return (2,)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            _eval(assigned, ("N",), ("M",))
        self.assertEqual(raised.exception.code, "condition")
        self.assertIn("无法证明", raised.exception.message)

    def test_quotient_arithmetic_still_evaluates(self):
        src = "def Half(x):\n    return (x[0] // 2,)\n"
        self.assertEqual(_eval(src, (5,)), (2,))


if __name__ == "__main__":
    unittest.main()