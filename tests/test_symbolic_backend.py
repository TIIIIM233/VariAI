"""Synthetic dimension algebra tests for vari_ai.symbolic and shape folding."""
import unittest

from vari_ai.shape import resolve_dim
from vari_ai.symbolic import simplify_dim, compare_dims

try:
    import sympy  # noqa: F401  (offline optional backend, provided on PYTHONPATH)
    HAS_SYMPY = True
except Exception:  # pragma: no cover - optional dependency
    HAS_SYMPY = False


class SymbolicBackendTests(unittest.TestCase):
    def test_mul_div_cancel(self):
        self.assertEqual(simplify_dim("N * M // N"), "M")
        self.assertEqual(simplify_dim("(N * M + N) // N"), "M + 1")

    def test_mod_zero_and_coefficient_multiple(self):
        self.assertEqual(simplify_dim("N % N"), 0)
        self.assertEqual(simplify_dim("(8 * N) % 4"), 0)

    def test_possibly_zero_divisor_is_not_cancelled(self):
        # N - 1 may be zero (N == 1): never force 1 / 0 or 0 / 0.
        self.assertIsNone(simplify_dim("(N - 1) // (N - 1)"))
        self.assertIsNone(simplify_dim("(N - 1) % (N - 1)"))

    def test_unknown_denominator_skips_equality_fast_path(self):
        expr = "(N - 1) // (N - 1)"
        self.assertIsNone(compare_dims(expr, "==", expr))

    def test_compare_positive_symbols_and_added_constant(self):
        self.assertIs(compare_dims(0, "<", "N"), True)
        self.assertIs(compare_dims(0, "<=", "N"), True)
        self.assertIs(compare_dims("N", ">=", 1), True)
        self.assertIs(compare_dims("N", ">", 0), True)
        self.assertIs(compare_dims("N + 1", ">", "N"), True)

    def test_compare_concrete_ints(self):
        self.assertIs(compare_dims(3, ">", 2), True)
        self.assertIs(compare_dims(2, "==", 2), True)
        self.assertIs(compare_dims(1, "<=", 0), False)
        self.assertIs(compare_dims(2, "!=", 2), False)

    def test_derived_zero_and_distinct_names_are_not_inequality(self):
        # N - 1 is derived and may be zero: do not assume it is positive.
        self.assertIsNone(compare_dims("N - 1", ">", 0))
        # Distinct independent symbols are not proven unequal just by name.
        self.assertIsNone(compare_dims("N", "==", "M"))
        self.assertIsNone(compare_dims("N", "!=", "M"))

    def test_positive_integer_substitutions_fold(self):
        self.assertEqual(resolve_dim("N * 2", {"N": 3}), 6)
        self.assertEqual(resolve_dim("N + M", {"N": 2, "M": 3}), 5)

    def test_non_positive_or_bool_substitutions_rejected(self):
        for bad in (0, -2, False, "3"):
            with self.subTest(bad=bad):
                with self.assertRaises(TypeError):
                    resolve_dim("N", {"N": bad})

    def test_bare_zero_and_derived_zero_remain_legal(self):
        self.assertEqual(resolve_dim(0), 0)
        self.assertEqual(resolve_dim("0"), 0)
        # N = 1 is a positive binding; N - 1 derives zero arithmetically, not
        # through a Name substitution, so the concrete zero axis stays legal.
        self.assertEqual(resolve_dim("N - 1", {"N": 1}), 0)

    @unittest.skipUnless(HAS_SYMPY, "offline SymPy backend unavailable")
    def test_optional_sympy_polynomial_equivalence(self):
        result = compare_dims("(N + 1) * (M + 1)", "==", "N * M + N + M + 1")
        self.assertIs(result, True)

    def test_nested_unsafe_divisor_product_mod_rejected(self):
        self.assertIsNone(simplify_dim("((N // (N - 1)) * 4) % 4"))

    def test_broadcast_call_mod_rejected(self):
        self.assertIsNone(simplify_dim("(broadcast(N, M) * 4) % 4"))

    def test_multi_factor_cancel_canonical_and_idempotent(self):
        once = simplify_dim("(N * M * P) // N")
        self.assertIsNotNone(once)
        self.assertEqual(once, "M * P")
        self.assertEqual(resolve_dim(once), once)

    @unittest.skipUnless(HAS_SYMPY, "offline SymPy backend unavailable")
    def test_polynomial_directed_expansion(self):
        self.assertEqual(simplify_dim("(M + N) * 2 - 2 * N"), "2 * M")
        self.assertEqual(simplify_dim("N * (N + 1) - N * N"), "N")

    def test_negative_cancelled_coefficient_is_shape_error(self):
        from vari_ai.shape import ShapeError
        with self.assertRaises(ShapeError):
            resolve_dim("(N * (1 - 3)) // N")

    @unittest.skipUnless(HAS_SYMPY, "offline SymPy backend unavailable")
    def test_derived_zero_quotient_via_sympy_is_shape_error(self):
        from vari_ai.shape import ShapeError
        with self.assertRaises(ShapeError):
            resolve_dim("2 * (N - 1) - 2 * N")

    def test_nested_mod_cancels_in_one_pass(self):
        self.assertEqual(resolve_dim("(N * (M // M)) // N"), 1)


if __name__ == "__main__":
    unittest.main()
