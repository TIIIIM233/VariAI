"""Synthetic regressions for conservative composite divisors and safe cancellation.

Only in-memory dimension expressions are used: no model files, no network and
no optional library is required for the core algebra.  `%` folds to 0 only
when divisibility is provable; partial cancellation is used solely for `//`.
"""
from __future__ import annotations

import ast
import builtins
import unittest
from unittest import mock

from vari_ai import solver, symbolic
from vari_ai.errors import ShapeError
from vari_ai.shape import resolve_dim
from vari_ai.symbolic import compare_dims, simplify_dim

HAS_Z3 = solver.SOLVER_AVAILABLE


def _ast(text):
    return ast.parse(text, mode="eval").body


class CompositeProductDivisionTests(unittest.TestCase):
    def assertCanonical(self, expression, expected):
        self.assertEqual(resolve_dim(expression), expected)
        once = resolve_dim(expression)
        self.assertEqual(resolve_dim(once), once)

    def test_products_cancel_against_composite_denominators(self):
        cases = [
            ("(B * H * W) // (B * H)", "W"),
            ("(B * H * D) // (B * H)", "D"),
            ("(B * H * W * D) // (B * H)", "D * W"),
            ("(B * H * W * D) // (H * B)", "D * W"),
            ("(B * H * D) // (H * B)", "D"),
            ("(B * H) // (H * B)", 1),
            ("(B * B * H) // (B * H)", "B"),
            ("(B * B * H) // (B * B)", "H"),
            ("(B * B * B) // (B * B)", "B"),
            ("(B * H * D) // (B * H * P)", "D // P"),
            ("(B * H) // (B * H * P)", "1 // P"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertCanonical(expression, expected)

    def test_additive_denominators_cancel_as_whole_factors(self):
        cases = [
            ("((B + H) * D) // (B + H)", "D"),
            ("(D * (B + H)) // (B + H)", "D"),
            ("((H + B) * D) // (B + H)", "D"),
            ("((B + H) * (B + H) * D) // (B + H)", "(B + H) * D"),
            ("(B + H) // (H + B)", 1),
            ("((B + H) * D) // (2 * (B + H))", "D // 2"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertCanonical(expression, expected)

    def test_numeric_coefficients_and_safe_partial_cancellation(self):
        cases = [
            ("(6 * B * H) // (2 * B)", "3 * H"),
            ("(B * 6 * H) // (2 * B)", "3 * H"),
            ("(4 * B) // (2 * B)", 2),
            ("(2 * B * H) // (4 * B)", "H // 2"),
            ("(6 * B * H) // (4 * H)", "3 * B // 2"),
            ("(6 * B * H) // (4 * B)", "3 * H // 2"),
            ("(B * H) // (2 * B * H)", 0),
            ("(B * H * D) // (B * H * P)", "D // P"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertCanonical(expression, expected)

    def test_each_term_of_a_sum_cancels_with_a_composite_divisor(self):
        cases = [
            ("(B * H * D + B * H * E) // (B * H)", "D + E"),
            ("(B * H * E + B * H * D) // (B * H)", "D + E"),
            ("(B * N + B * M) // B", "M + N"),
            ("(3 * B * H * D + 6 * B * H * E) // (3 * B * H)", "D + 2 * E"),
            ("((B + H) * D + (B + H) * E) // (B + H)", "D + E"),
            ("(B * H * D + B * H * E) // (B * H * P)", "(D + E) // P"),
            ("(B * N + B * M) // (B * H)", "(M + N) // H"),
            ("(2 * B * N + 4 * B * M) // (6 * B * H)", "(2 * M + N) // (3 * H)"),
            ("(B * H * D - B * H * E) // (B * H)", "D - E"),
            ("(B * N - B * M) // (B * H)", "(-M + N) // H"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertCanonical(expression, expected)

    def test_modulo_folds_to_zero_only_when_divisibility_is_provable(self):
        cases = [
            "(B * H * D) % (B * H)",
            "((B + H) * D) % (B + H)",
            "(B * H * D + B * H * E) % (B * H)",
            "(8 * B * H) % (2 * B)",
            "(8 * N) % 4",
            "N % N",
            "(B + H) % (H + B)",
            "(B * N + B * M) % B",
            "(6 * B * H) % (2 * B)",
            "(B * H * W * D) % (H * B)",
            "(B * H * D - B * H * E) % (B * H)",
            "(B * H) % (B * H)",
        ]
        for expression in cases:
            with self.subTest(expression=expression):
                self.assertEqual(resolve_dim(expression), 0)
                self.assertEqual(simplify_dim(expression), 0)

    def test_modulo_never_partially_cancels(self):
        # Partial cancellation is sound for // only: (B*D)%(B*H) is NOT D%H.
        cases = [
            ("(B * D) % (B * H)", "B * D % (B * H)"),
            ("(B * H * D) % (B * H * P)", "B * D * H % (B * H * P)"),
            ("(B * H * D) % (B * H * D * P)", "B * D * H % (B * D * H * P)"),
            ("(6 * B * H) % (4 * B)", "6 * B * H % (4 * B)"),
            ("(B * H) % (B * H * P)", "B * H % (B * H * P)"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertIsNone(simplify_dim(expression))
                self.assertEqual(resolve_dim(expression), expected)

    def test_unknown_quotients_are_not_guessed_or_distributed(self):
        cases = [
            ("p // (B * H)", "p // (B * H)"),
            ("((B * H) + p) // (B * H)", "(B * H + p) // (B * H)"),
            ("(p + 1) // (B * H)", "(p + 1) // (B * H)"),
            ("p // (B + H)", "p // (B + H)"),
            ("(p // (B * H)) * (B * H)", "B * H * (p // (B * H))"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertIsNone(simplify_dim(expression))
                self.assertEqual(resolve_dim(expression), expected)

    def test_cancelled_forms_match_positive_substitutions(self):
        env = {"B": 3, "H": 4, "W": 5, "D": 2, "E": 6, "N": 7, "M": 3, "P": 2, "p": 25}
        cases = [
            ("(B * H * W) // (B * H)", 5),
            ("((B + H) * D) // (B + H)", 2),
            ("(B * H * W * D) // (H * B)", 10),
            ("(B * H * D) % (B * H)", 0),
            ("(3 * B * H * D + 6 * B * H * E) // (3 * B * H)", 14),
            ("(2 * B * N + 4 * B * M) // (6 * B * H)", 1),
            ("(B * N - B * M) // (B * H)", 1),
            ("(B * D) % (B * H)", 6),
            ("p // (B * H)", 2),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertEqual(resolve_dim(expression, env), expected)
                self.assertEqual(resolve_dim(resolve_dim(expression), env), expected)

    def test_core_cancellation_does_not_import_optional_backends(self):
        real_import = builtins.__import__

        def guarded(name, *args, **kwargs):
            if name.split(".")[0] in ("sympy", "z3"):
                raise AssertionError(f"optional backend imported: {name}")
            return real_import(name, *args, **kwargs)

        with mock.patch("builtins.__import__", side_effect=guarded):
            self.assertEqual(resolve_dim("(U * V * T) // (U * V)"), "T")
            self.assertEqual(resolve_dim("((U + V) * T) // (U + V)"), "T")
            self.assertEqual(resolve_dim("(U * V * T) % (U * V)"), 0)
            self.assertEqual(resolve_dim("(U * V * T) // (U * V * Q)"), "T // Q")
            self.assertEqual(resolve_dim("(64 * U + 64) // (U + 1)"), 64)
            self.assertIs(compare_dims("U * V", ">", 0), True)
            self.assertIs(compare_dims("U + 1", ">", 0), True)
            self.assertIs(compare_dims(0, "<", "U * V"), True)
            self.assertIs(compare_dims("-U", "<", 0), True)
            self.assertIs(compare_dims("-U", ">", 0), False)
            self.assertIs(compare_dims(0, ">", "-U * V"), True)
            self.assertIsNone(compare_dims("-(U - 1)", "<", 0))


class CompositeDivisorSafetyTests(unittest.TestCase):
    def test_possibly_zero_or_negative_divisors_remain_unsimplified(self):
        cases = [
            ("(N - 1) * 4 // (N - 1)", "4 * (N - 1) // (N - 1)"),
            ("((N - 1) * 4) // (N - 1)", "4 * (N - 1) // (N - 1)"),
            ("(B * H * D) // ((B - 1) * H)", "B * D * H // ((B - 1) * H)"),
            ("(B * H * D) % ((B - 1) * H)", "B * D * H % ((B - 1) * H)"),
            ("(B * H * D) // (B * H - 1)", "B * D * H // (B * H - 1)"),
            ("(B * H * D) % (B * H - 1)", "B * D * H % (B * H - 1)"),
            ("(B * H * D) // (B * (H // 2))", "B * D * H // (B * (H // 2))"),
            ("(B * H * D) % (B * (H // 2))", "B * D * H % (B * (H // 2))"),
            ("B // -2", "B // -2"),
            ("B % -2", "B % -2"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertIsNone(simplify_dim(expression))
                self.assertEqual(resolve_dim(expression), expected)

        # Direct simplify_dim stays conservative about a literal `+ 0` divisor;
        # public resolve_dim first shape-folds `B * H + 0` to `B * H`.
        self.assertIsNone(simplify_dim("(B * H * D) // (B * H + 0)"))
        self.assertIsNone(simplify_dim("(B * H * D) % (B * H + 0)"))
        self.assertEqual(resolve_dim("(B * H * D) // (B * H + 0)"), "D")
        self.assertEqual(resolve_dim("(B * H * D) % (B * H + 0)"), 0)

    def test_constant_zero_divisors_keep_their_shape_errors(self):
        for expression in ("B // 0", "B % 0"):
            with self.subTest(expression=expression), self.assertRaises(ShapeError):
                resolve_dim(expression)

    def test_broadcast_and_nested_zero_division_preconditions_are_not_dropped(self):
        cases = [
            "(broadcast(B, H) * D) // (broadcast(B, H))",
            "(broadcast(B, H) * D) % (broadcast(B, H))",
            "(B * H * broadcast(D, E)) % (B * H)",
            "(B * H * broadcast(D, E)) // (B * H)",
            "(B * H * D) % (B * broadcast(H, D))",
            "(B * H * D) // (B * broadcast(H, D))",
        ]
        for expression in cases:
            with self.subTest(expression=expression):
                self.assertIsNone(simplify_dim(expression))
                self.assertIn("broadcast", resolve_dim(expression))

        nested = [
            "((N // (N - 1)) * 4) % 4",
            "((N // (N - 1)) * B) // B",
            "((N // (N - 1)) * B) % B",
        ]
        for expression in nested:
            with self.subTest(expression=expression):
                self.assertIsNone(simplify_dim(expression))

        # simplify_dim parses without folding, so a literal zero divisor is
        # rejected as unsafe rather than silently cancelling the outer modulus.
        self.assertIsNone(simplify_dim("((N // 0) * 4) % 4"))
        self.assertIsNone(simplify_dim("((N % 0) * 4) % 4"))


class DivisionGuardSyncTests(unittest.TestCase):
    POSITIVE_DIVISORS = [
        "B", "2", "B * H", "B + H", "(B + H) * D", "2 * B * H",
        "B * (H + 1)", "B * B",
    ]
    UNSAFE_DIVISORS = [
        "0", "-2", "B - 1", "B // H", "B % H", "broadcast(B, H)",
        "2 - 2", "B + 0", "B * (H - 1)", "-B",
    ]

    def test_positive_composite_divisors_are_guarded_as_safe(self):
        for divisor in self.POSITIVE_DIVISORS:
            for operator in ("//", "%"):
                node = _ast(f"N {operator} ({divisor})")
                with self.subTest(divisor=divisor, operator=operator):
                    self.assertFalse(symbolic._has_unsafe_divmod(node))
                    self.assertFalse(solver._unguarded_division(node))

    def test_possibly_zero_or_negative_divisors_stay_guarded(self):
        for divisor in self.UNSAFE_DIVISORS:
            for operator in ("//", "%"):
                node = _ast(f"N {operator} ({divisor})")
                with self.subTest(divisor=divisor, operator=operator):
                    self.assertTrue(symbolic._has_unsafe_divmod(node))
                    self.assertTrue(solver._unguarded_division(node))

    def test_compare_reflexive_allows_only_proven_positive_divisors(self):
        composite = "(B * H * W) // (B * H)"
        self.assertIs(compare_dims(composite, "==", composite), True)
        self.assertIs(compare_dims(composite, "!=", composite), False)
        self.assertIs(compare_dims(composite, "<=", composite), True)
        self.assertIs(
            compare_dims(resolve_dim(composite), "==", "W"), True
        )
        for unsafe in (
            "(B * H * W) // (B * H - 1)",
            "(N - 1) // (N - 1)",
            "(B * H * W) % (B * H - 1)",
        ):
            with self.subTest(unsafe=unsafe):
                self.assertIsNone(compare_dims(unsafe, "==", unsafe))


class PositiveBoundAndSumFactorTests(unittest.TestCase):
    def test_positive_expressions_compare_against_zero_on_both_sides(self):
        cases = [
            ("B * H", ">", 0, True),
            ("N + 1", ">", 0, True),
            ("B * H", ">=", 0, True),
            ("B * H", ">=", 1, True),
            ("N + 1", ">=", 1, True),
            ("B * H", "!=", 0, True),
            ("B * H", "==", 0, False),
            ("B * H", "<=", 0, False),
            ("B * H", "<", 0, False),
            ("B * H", "<", 1, False),
            (0, "<", "B * H", True),
            (0, "<", "N + 1", True),
            (0, "<=", "B * H", True),
            (1, "<=", "B * H", True),
            (0, "==", "B * H", False),
            (0, "!=", "B * H", True),
            (0, ">", "B * H", False),
        ]
        for left, op, right, expected in cases:
            with self.subTest(left=left, op=op, right=right):
                self.assertIs(compare_dims(left, op, right), expected)

    def test_positivity_boundaries_stay_conservative(self):
        # Positivity alone cannot prove sharper lower bounds (N + 1 >= 2) or
        # that a quotient is positive (B // H may be zero).
        self.assertIsNone(compare_dims("B * H", ">", 1))
        self.assertIsNone(compare_dims("N + 1", ">=", 2))
        self.assertIsNone(compare_dims("B * H", "<=", 1))
        self.assertIsNone(compare_dims("N - 1", ">", 0))
        self.assertIsNone(compare_dims("B // H", ">", 0))
        self.assertIsNone(compare_dims("B % H", ">", 0))

    def test_common_sum_factor_is_extracted_for_exact_division(self):
        cases = [
            ("(64 * N + 64) // (N + 1)", 64),
            ("(64 * N + 64) // (2 * (N + 1))", 32),
            ("(B * N + B * M) // (M + N)", "B"),
            ("(B * N + B * M) // (2 * (M + N))", "B // 2"),
            ("(64 * N + 64) // ((N + 1) * P)", "64 // P"),
            ("(B * B * N + B * B * M) // (B * (N + M))", "B"),
            ("(B * B + B) // (B + 1)", "B"),
            ("(2 * B + 2 * H) // (B + H)", 2),
            ("(B * D + H * D) // (D * (B + H))", 1),
            ("(B * D + H * D) // (B + H)", "D"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertEqual(resolve_dim(expression), expected)
                once = resolve_dim(expression)
                self.assertEqual(resolve_dim(once), once)

    def test_common_sum_factor_makes_modulo_zero(self):
        for expression in (
            "(64 * N + 64) % (N + 1)",
            "(64 * N + 64) % (2 * (N + 1))",
            "(B * N + B * M) % (M + N)",
            "((N + 1) * D * 3) % (N + 1)",
            "(B * B + B) % (B + 1)",
            "(2 * B + 2 * H) % (B + H)",
            "(B * D + H * D) % (D * (B + H))",
        ):
            with self.subTest(expression=expression):
                self.assertEqual(resolve_dim(expression), 0)

    def test_sum_factorization_never_assumes_divisibility(self):
        # 64 * N + 64 = 64 * (N + 1), but without (N + 1) *dividing* the
        # expression no quotient may be invented; and (N + 1) is only a valid
        # divisor because it is provably positive.
        cases = [
            ("(64 * N + 65) // (N + 1)", "(64 * N + 65) // (N + 1)"),
            ("(64 * N + 64) // (N + 2)", "(64 * N + 64) // (N + 2)"),
            ("(64 * N + 64) % (N + 2)", "(64 * N + 64) % (N + 2)"),
        ]
        for expression, expected in cases:
            with self.subTest(expression=expression):
                self.assertIsNone(simplify_dim(expression))
                self.assertEqual(resolve_dim(expression), expected)


class NegativeExpressionProofTests(unittest.TestCase):
    ZERO_COMPARISONS = [
        ("<", True),
        ("<=", True),
        (">", False),
        (">=", False),
        ("==", False),
        ("!=", True),
    ]
    NEGATIVE_EXPRESSIONS = [
        "-B",
        "-2 * B",
        "-B * H",
        "-B * H * D",
        "-(B * H)",
        "-(B + H)",
        "-2 * (B + H)",
        "-B - H",
        "-B + -H",
    ]

    def test_negative_expressions_compare_against_zero(self):
        cases = []
        for expression in self.NEGATIVE_EXPRESSIONS:
            for op, expected in self.ZERO_COMPARISONS:
                cases.append((expression, op, 0, expected))
        cases.extend([
            (0, ">", "-B", True),
            (0, ">=", "-B", True),
            (0, "<", "-B", False),
            (0, "<=", "-B", False),
            (0, "==", "-B", False),
            (0, "!=", "-B", True),
            (0, ">", "-B - H", True),
            (1, ">", "-B", True),
            (1, "<", "-B", False),
            (-1, ">=", "-B", True),
            ("-B", "<=", -1, True),
            ("-B", "<", -1, None),
            ("-B", "<", 1, True),
            ("-B", ">=", 1, False),
        ])
        for left, op, right, expected in cases:
            with self.subTest(left=left, op=op, right=right):
                self.assertIs(compare_dims(left, op, right), expected)

    def test_resolved_negative_forms_remain_provable(self):
        for raw in (
            "-B",
            "-2 * B",
            "-B * H",
            "-(B * H)",
            "-(B + H)",
            "-2 * (B + H)",
            "-B - H",
        ):
            resolved = resolve_dim(raw)
            with self.subTest(raw=raw, resolved=resolved):
                self.assertIs(compare_dims(resolved, "<", 0), True)
                self.assertIs(compare_dims(resolved, "<=", 0), True)
                self.assertIs(compare_dims(resolved, ">", 0), False)
                self.assertIs(compare_dims(resolved, "==", 0), False)

    def test_derived_or_possibly_zero_forms_are_not_guessed_negative(self):
        # -(B - 1) is zero at B == 1 and negative only when B > 1; likewise
        # 1 - B, -B + H and -(B // H) may be zero or positive. Never guess.
        for expression in (
            "-(B - 1)",
            "1 - B",
            "B - 1",
            "2 - B",
            "-B + 1",
            "-B + H",
            "-(B - H)",
            "-(B // H)",
            "-B // H",
        ):
            with self.subTest(expression=expression):
                self.assertIsNone(compare_dims(expression, "<", 0))
                self.assertIsNone(compare_dims(expression, ">", 0))
        for resolved in (resolve_dim("-(B - 1)"), resolve_dim("1 - B")):
            with self.subTest(resolved=resolved):
                self.assertIsNone(compare_dims(resolved, "<", 0))
                self.assertIsNone(compare_dims(resolved, ">", 0))

    def test_negative_proof_never_drops_unsafe_division_guards(self):
        for expression in (
            "-(N // (N - 1))",
            "-((N - 1) // (N - 1))",
            "-B // (H - 1)",
            "-B % (H - 1)",
        ):
            with self.subTest(expression=expression):
                self.assertIsNone(compare_dims(expression, "<", 0))
                self.assertIsNone(compare_dims(expression, ">", 0))


@unittest.skipUnless(HAS_Z3, "z3 extra not installed")
class CompositeDivisorProofTests(unittest.TestCase):
    def test_prove_condition_accepts_positive_composite_divisors(self):
        self.assertIs(
            solver.prove_condition("(B * H * W) // (B * H)", "==", "W"), True
        )
        self.assertIs(
            solver.prove_condition("((B + H) * D) // (B + H)", "==", "D"), True
        )

    def test_prove_condition_does_not_assume_unknown_quotients(self):
        self.assertIsNone(solver.prove_condition("p // (B * H)", "==", "p"))
        self.assertIsNone(solver.prove_condition("p // (B * H)", ">", "0"))
        self.assertIsNone(solver.prove_condition("N // (M - 1)", "==", "2"))
        self.assertIsNone(solver.prove_condition("N // 0", "==", "2"))


if __name__ == "__main__":
    unittest.main()