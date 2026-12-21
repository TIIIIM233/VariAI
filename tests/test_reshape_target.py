"""Target-shape validation and -1 inference for explicit ``reshape``."""

import unittest

from vari_ai.errors import ShapeError
from vari_ai.reshape import reshape_shape


class TargetValidationTests(unittest.TestCase):
    def assert_shape_error(self, *needles, input_shape, target_shape):
        with self.assertRaises(ShapeError) as caught:
            reshape_shape(input_shape, target_shape)
        message = caught.exception.message
        for needle in needles:
            self.assertIn(needle, message)
        return message

    def test_requires_tuples(self):
        for bad in ([2, 3], "(2, 3)", None, 6):
            with self.subTest(input=bad):
                self.assert_shape_error("输入", "元组", input_shape=bad, target_shape=(6,))
        for bad in ([6], "6", None, 6):
            with self.subTest(target=bad):
                self.assert_shape_error("目标", "元组", input_shape=(2, 3), target_shape=bad)

    def test_multiple_minus_one_placeholders_are_rejected(self):
        for target in [(-1, -1), (2, -1, -1), (-1, 3, -1, 1)]:
            with self.subTest(target=target):
                self.assert_shape_error("只能", "一个", "-1", input_shape=(2, 3), target_shape=target)

    def test_target_zero_or_negative_is_rejected_even_without_placeholder(self):
        cases = [
            ((2, 3), (0, -1), 0, 1),
            ((2, 3), (-1, 0), 0, 2),
            ((0, 3), (0, 3), 0, 1),
            ((2, 3), (6, 0), 0, 2),
            ((2, 3), ("0", -1), 0, 1),
            ((2, 3), ("B - B", -1), 0, 1),
            ((2, 3), (2, -3), 3, 2),
            ((2, 3), ("-2", 3), 2, 1),
            ((2, 3), ("-B", 6), 1, 1),
        ]
        for input_shape, target_shape, bad, index in cases:
            with self.subTest(target=target_shape):
                self.assert_shape_error(
                    "目标", f"第 {index} 项", input_shape=input_shape, target_shape=target_shape
                )

    def test_target_rejects_non_dimension_values(self):
        for bad in (3.0, True, False, None, [3], object()):
            with self.subTest(bad=bad):
                self.assert_shape_error(
                    "目标", "第 2 项", "整数",
                    input_shape=(2, 3), target_shape=(2, bad),
                )

    def test_input_negative_axes_are_rejected_but_zero_is_allowed(self):
        for input_shape in [(-1, 2), (2, -3), ("-2", 2), ("-B", 2)]:
            with self.subTest(input=input_shape):
                self.assert_shape_error("输入", input_shape=input_shape, target_shape=(-1,))
        self.assertEqual(reshape_shape((0,), (-1,)), (0,))
        self.assertEqual(reshape_shape(("B - B",), (-1,)), (0,))

    def test_invalid_target_expression_reports_target_position(self):
        for bad in ["B +", "f(B)", "B ** 2", "B[0]"]:
            with self.subTest(bad=bad):
                self.assert_shape_error(
                    "目标", "第 1 项", "维度",
                    input_shape=(2, 3), target_shape=(bad, -1),
                )

    def test_string_minus_one_is_not_a_placeholder(self):
        self.assert_shape_error(
            "目标", "第 1 项", input_shape=(2, 3), target_shape=("-1", 6)
        )

    def test_possibly_zero_divisor_is_not_swallowed(self):
        # B // (B - 1) is undefined at B == 1 and cannot prove positivity.
        for target in [("B // (B - 1)", -1), (2, "B // (B - 1)", -1)]:
            with self.subTest(target=target):
                message = self.assert_shape_error(
                    "无法证明", input_shape=("B",), target_shape=target
                )
                self.assertNotIn("ZeroDivision", message)
        self.assert_shape_error(
            "目标", "第 1 项", "无法证明", "为正",
            input_shape=("B",), target_shape=("B // (B - 1)",),
        )

    def test_zero_numerator_does_not_swallow_possibly_zero_divisor(self):
        # 0 // (B - 1) is undefined at B == 1; it must not be folded to a
        # zero total that would silently accept the reshape.
        self.assert_shape_error(
            "无法证明", "整除",
            input_shape=("0 // (B - 1)",), target_shape=(-1,),
        )
        self.assert_shape_error(
            "目标", "第 1 项", "无法证明", "为正",
            input_shape=("0 // (B - 1)",), target_shape=("0 // (B - 1)",),
        )
        self.assert_shape_error(
            "无法证明", "总量",
            input_shape=("0 // (B - 1)",), target_shape=("C",),
        )

    def test_each_target_axis_must_be_proven_positive(self):
        cases = [
            (("B - 1",), ("B - 1",), 1),
            (("B", "H"), ("B", "H - 1"), 2),
            (("B",), ("B - 1", -1), 1),
            (("B", "H"), ("B - 1", "H", -1), 1),
            (("B", "H"), ("B // 2", "H"), 1),
            (("B", "H"), ("B - H", "H"), 1),
        ]
        for input_shape, target_shape, index in cases:
            with self.subTest(input=input_shape, target=target_shape):
                self.assert_shape_error(
                    "目标", f"第 {index} 项", "为正",
                    input_shape=input_shape, target_shape=target_shape,
                )

    def test_zero_inside_broadcast_target_cannot_pass_positive_fast_path(self):
        self.assert_shape_error(
            "目标", "第 1 项", "为正",
            input_shape=(2,), target_shape=("broadcast(0, B)",),
        )
        self.assert_shape_error(
            "目标", "第 2 项", "为正",
            input_shape=(2,), target_shape=(-1, "broadcast(0, B)"),
        )

    def test_two_negative_target_axes_cannot_pass_as_a_positive_product(self):
        # The algebra layer may reject -B before the positivity comparison; either
        # way the axis is rejected at its position, never accepted via a positive
        # product of two negative expressions.
        self.assert_shape_error(
            "目标", "第 1 项",
            input_shape=("B", "H"), target_shape=("-B", "-H"),
        )
        self.assert_shape_error(
            "目标", "第 2 项",
            input_shape=("B", "H"), target_shape=("B", "-H"),
        )


class InferenceTests(unittest.TestCase):
    def assert_shape_error(self, *needles, input_shape, target_shape):
        with self.assertRaises(ShapeError) as caught:
            reshape_shape(input_shape, target_shape)
        message = caught.exception.message
        for needle in needles:
            self.assertIn(needle, message)
        return message

    def test_b_h_minus_one_and_each_position(self):
        self.assertEqual(reshape_shape(("B", "H"), ("B", "H", -1)), ("B", "H", 1))
        self.assertEqual(reshape_shape(("B", "H"), ("B", -1, "H")), ("B", 1, "H"))
        self.assertEqual(reshape_shape(("B", "H"), (-1, "B", "H")), (1, "B", "H"))
        self.assertEqual(reshape_shape(("B", "H"), ("B", -1)), ("B", "H"))
        self.assertEqual(reshape_shape(("B", "H"), (-1, "H")), ("B", "H"))

    def test_product_and_reordered_product_targets(self):
        self.assertEqual(reshape_shape(("B", "H"), ("H", "B")), ("H", "B"))
        self.assertEqual(reshape_shape(("B * H",), ("B", "H")), ("B", "H"))
        self.assertEqual(reshape_shape(("B", "H"), ("H * B",)), ("B * H",))
        self.assertEqual(reshape_shape(("B", "H"), ("B * H", -1)), ("B * H", 1))
        self.assertEqual(reshape_shape(("B", "H"), (-1, "H * B")), (1, "B * H"))
        self.assertEqual(reshape_shape(("B", "H"), ("B", "H", 1)), ("B", "H", 1))

    def test_inference_cancels_product_factors(self):
        self.assertEqual(
            reshape_shape(("B", "H", "W"), ("B", "H", -1)),
            ("B", "H", "W"),
        )
        self.assertEqual(
            reshape_shape(("B", "H", "W"), (-1, "H", "B")),
            ("W", "H", "B"),
        )
        self.assertEqual(
            reshape_shape(("B", "H", "W"), ("B * H", -1)),
            ("B * H", "W"),
        )
        self.assertEqual(
            reshape_shape(("B", "H", "W", "D"), ("H", "B", -1)),
            ("H", "B", "D * W"),
        )

    def test_parentheses_keep_sum_factors_grouped(self):
        self.assertEqual(
            reshape_shape(("(B + H) * D",), ("B + H", -1)),
            ("B + H", "D"),
        )
        self.assertEqual(
            reshape_shape(("(B + H) * D",), ("D", -1)),
            ("D", "B + H"),
        )
        self.assertEqual(
            reshape_shape(("(B + H) * D",), ("D * (B + H)",)),
            ("(B + H) * D",),
        )

    def test_numeric_factors_are_cancelled(self):
        self.assertEqual(reshape_shape((4, 6, 5), (8, -1)), (8, 15))
        self.assertEqual(reshape_shape(("B", 6), (2, -1)), (2, "3 * B"))

    def test_non_divisible_concrete_totals_raise(self):
        for input_shape, target in [
            ((5,), (2, -1)),
            ((2, 3), (4, -1)),
            ((2, 3), (-1, 2, 2)),
            ((6,), (-1, 4)),
        ]:
            with self.subTest(input=input_shape, target=target):
                message = self.assert_shape_error(
                    "不能", "整除", input_shape=input_shape, target_shape=target
                )
                self.assertNotIn("无法证明", message)

    def test_floor_quotient_is_never_accepted_as_divisible(self):
        # 5 // 2 == 2, but 2 * 2 != 5.
        self.assert_shape_error("不能", "整除", input_shape=(5,), target_shape=(-1, 2))
        self.assert_shape_error("不能", "整除", input_shape=(5,), target_shape=(2, -1))

    def test_undecidable_divisibility_raises_instead_of_guessing(self):
        for input_shape, target in [
            (("B",), (2, -1)),
            (("B",), (-1, 2)),
            (("B", "H"), ("K", -1)),
            (("B", "H"), (-1, "K")),
            (("B", "H"), ("B * K", -1)),
        ]:
            with self.subTest(input=input_shape, target=target):
                self.assert_shape_error(
                    "无法证明", "整除", input_shape=input_shape, target_shape=target
                )

    def test_proven_positive_symbolic_quotient(self):
        self.assertEqual(
            reshape_shape(("B", "H"), ("B", -1)),
            ("B", "H"),
        )
        self.assertEqual(
            reshape_shape(("6 * B",), (3, -1)),
            (3, "2 * B"),
        )

    def test_unknown_positive_known_product_is_rejected(self):
        self.assert_shape_error(
            "无法证明", "为正", input_shape=("B",), target_shape=("B - 1", -1)
        )
        self.assert_shape_error(
            "无法证明", "为正", input_shape=("B",), target_shape=("B // 2", -1)
        )


class TotalsEqualityTests(unittest.TestCase):
    def assert_shape_error(self, *needles, input_shape, target_shape):
        with self.assertRaises(ShapeError) as caught:
            reshape_shape(input_shape, target_shape)
        message = caught.exception.message
        for needle in needles:
            self.assertIn(needle, message)
        return message

    def test_equal_totals_without_placeholder(self):
        self.assertEqual(reshape_shape((2, 3), (6,)), (6,))
        self.assertEqual(reshape_shape((2, 3), (3, 2)), (3, 2))
        self.assertEqual(reshape_shape(("B", "H"), ("H", "B")), ("H", "B"))
        self.assertEqual(reshape_shape(("N + N",), ("2 * N",)), ("2 * N",))
        self.assertEqual(reshape_shape(("B", "H"), ("B * H",)), ("B * H",))

    def test_provably_unequal_totals_raise(self):
        for input_shape, target in [
            ((2, 3), (5,)),
            ((2, 3), (4,)),
            (("B",), ("B + 1",)),
        ]:
            with self.subTest(input=input_shape, target=target):
                message = self.assert_shape_error(
                    "不相等", input_shape=input_shape, target_shape=target
                )
                self.assertNotIn("无法证明", message)

    def test_unprovable_equal_totals_raise(self):
        for input_shape, target in [
            (("B",), ("C",)),
            (("B", "H"), ("B * K",)),
        ]:
            with self.subTest(input=input_shape, target=target):
                self.assert_shape_error(
                    "无法证明", "总量", input_shape=input_shape, target_shape=target
                )

    def test_known_target_dims_are_resolved_and_canonicalised(self):
        self.assertEqual(reshape_shape(("N + N",), ("2 * N",)), ("2 * N",))
        self.assertEqual(reshape_shape(("H * B",), ("B * H",)), ("B * H",))


def _has_optional_proof_backend() -> bool:
    """Whether SymPy or z3 can prove polynomial dimension equalities here."""
    for module in ("z3", "sympy"):
        try:
            __import__(module)
        except ImportError:
            continue
        return True
    return False


class OptionalProofBackendTests(unittest.TestCase):
    """Polynomial total equality is an optional-backend inference capability."""

    def test_polynomial_total_equality_requires_a_supported_backend(self):
        input_shape = ("(B + H) * D",)
        target_shape = ("B * D + H * D",)
        if _has_optional_proof_backend():
            self.assertEqual(
                reshape_shape(input_shape, target_shape),
                ("B * D + D * H",),
            )
            return
        # Without SymPy and z3 this polynomial identity is genuinely
        # unprovable; a conservative rejection is the correct outcome.
        with self.assertRaises(ShapeError) as caught:
            reshape_shape(input_shape, target_shape)
        self.assertIn("无法证明", caught.exception.message)


class ScalarAndZeroTests(unittest.TestCase):
    def assert_shape_error(self, *needles, input_shape, target_shape):
        with self.assertRaises(ShapeError) as caught:
            reshape_shape(input_shape, target_shape)
        message = caught.exception.message
        for needle in needles:
            self.assertIn(needle, message)
        return message

    def test_empty_tuple_is_a_scalar_with_total_one(self):
        self.assertEqual(reshape_shape((), ()), ())
        self.assertEqual(reshape_shape((), (1,)), (1,))
        self.assertEqual(reshape_shape((), (1, 1)), (1, 1))
        self.assertEqual(reshape_shape((1,), ()), ())
        self.assertEqual(reshape_shape((1, 1), ()), ())
        self.assertEqual(reshape_shape((), (-1,)), (1,))
        self.assertEqual(reshape_shape((), (-1, 1)), (1, 1))

    def test_empty_tuple_rejects_non_unit_totals(self):
        self.assert_shape_error("不相等", input_shape=(2,), target_shape=())
        self.assert_shape_error("不相等", input_shape=(), target_shape=(2,))
        self.assert_shape_error("不能", "整除", input_shape=(), target_shape=(2, -1))

    def test_zero_input_axis_infers_zero(self):
        self.assertEqual(reshape_shape((0,), (-1,)), (0,))
        self.assertEqual(reshape_shape((0, 3), (-1, 3)), (0, 3))
        self.assertEqual(reshape_shape((0, 3), (3, -1)), (3, 0))
        self.assertEqual(reshape_shape((0, 3), (2, -1, 4)), (2, 0, 4))
        self.assertEqual(reshape_shape((0, 3, 5), ("B", -1, "H")), ("B", 0, "H"))
        self.assertEqual(reshape_shape(("0 // B",), (-1,)), (0,))
        self.assert_shape_error(
            "目标", "第 1 项", "0",
            input_shape=(2,), target_shape=("0 // B",),
        )

    def test_zero_input_with_unknown_positive_product_still_rejected(self):
        self.assert_shape_error(
            "无法证明", "为正", input_shape=(0, 3), target_shape=("B - 1", -1)
        )

    def test_zero_target_axis_is_never_an_inferred_output_placeholder(self):
        self.assert_shape_error("目标", "第 2 项", input_shape=(0, 3), target_shape=(-1, 0))


class SecondInferenceTests(unittest.TestCase):
    def test_inferred_shape_can_be_inferred_again(self):
        first = reshape_shape(("B", "H", "W"), ("B", -1))
        self.assertEqual(first, ("B", "H * W"))
        second = reshape_shape(first, ("B * H", -1))
        self.assertEqual(second, ("B * H", "W"))
        third = reshape_shape(second, ("W", "H", "B"))
        self.assertEqual(third, ("W", "H", "B"))

    def test_second_inference_with_known_numeric_factors(self):
        first = reshape_shape((2, 3, 4), (3, -1))
        self.assertEqual(first, (3, 8))
        self.assertEqual(reshape_shape(first, (-1, 6)), (4, 6))
        self.assertEqual(reshape_shape(first, (2, 2, -1)), (2, 2, 6))

    def test_second_inference_preserves_zero(self):
        first = reshape_shape((0, 6, 4), (3, -1))
        self.assertEqual(first, (3, 0))
        self.assertEqual(reshape_shape(first, (-1, 4)), (0, 4))
        self.assertEqual(reshape_shape(first, (2, 2, -1)), (2, 2, 0))


if __name__ == "__main__":
    unittest.main()