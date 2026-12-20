"""Isolated synthetic tests for bounded Z3 condition proving.

No examples/model.json, no network, no real model: only in-memory dimension
expressions and the optional z3 prover. Missing z3 / timeout / unknown must be
safe None; a single satisfying model is never a proof.
"""

from __future__ import annotations

import unittest
from unittest import mock

from vari_ai import solver
from vari_ai.errors import ShapeError, Unsolved


@unittest.skipUnless(solver.SOLVER_AVAILABLE, "z3 extra not installed")
class ProveConditionTests(unittest.TestCase):
    def p(self, left, op, right):
        return solver.prove_condition(left, op, right)

    def test_positive_base_symbols_imply_simple_facts(self):
        self.assertIs(self.p("N", ">=", "1"), True)
        self.assertIs(self.p("N", ">", "0"), True)
        self.assertIs(self.p("N - 1", ">=", "0"), True)
        self.assertIs(self.p("N + M", ">", "N"), True)

    def test_true_false_and_contingent(self):
        self.assertIs(self.p("N", ">=", "1"), True)
        self.assertIs(self.p("N", "<", "0"), False)
        self.assertIs(self.p("N", ">", "3"), None)

    def test_derived_zero_is_possible_not_forced_positive(self):
        # N-1 is derived: it may be 0 (N=1), is not assumed >0, yet is not
        # identically 0. Neither a vacuous True nor a False.
        self.assertIs(self.p("N - 1", "==", "0"), None)

    def test_independent_names_are_not_assumed_distinct(self):
        # No Distinct(N, M): they may be equal, so inequality is not valid and
        # equality is not impossible. A name difference alone is not proof.
        self.assertIs(self.p("N", "!=", "M"), None)
        self.assertIs(self.p("N", "==", "M"), None)

    def test_same_name_is_one_shared_variable(self):
        # Repeated occurrences of one name associate with the same z3 symbol.
        self.assertIs(self.p("N + N", "==", "2 * N"), True)

    def test_floor_division_with_positive_divisor(self):
        self.assertIs(self.p("N // 4", ">=", "0"), True)
        # A bare base-symbol divisor is positive by the base domain (>=1).
        self.assertIs(self.p("N // M", ">=", "0"), True)

    def test_unguarded_division_is_none_without_assuming_nonzero(self):
        # Derived divisor that could be zero or negative: never add a nonzero
        # assumption to force a proof, and do not mis-translate Python // %.
        self.assertIsNone(self.p("N // (M - 1)", "==", "2"))
        self.assertIsNone(self.p("N // 0", "==", "2"))
        self.assertIsNone(self.p("N // -4", "==", "2"))
        self.assertIsNone(self.p("N % (M - 1)", "==", "1"))

    def test_broadcast_constraints_are_translated_not_dropped(self):
        # broadcast(N, 1) broadcasts to N; its Or(...) premise is added.
        self.assertIs(self.p("broadcast(N, 1)", "==", "N"), True)

    def test_invalid_operator_and_ast_are_rejected(self):
        with self.assertRaises(ShapeError):
            self.p("N", "~=", "1")
        # A non-broadcast call is outside the expression AST whitelist; the
        # parser/translator rejects it without evaluating it.
        with self.assertRaises(ShapeError):
            self.p("(lambda: 1)()", ">=", "1")


class ProveFallbackTests(unittest.TestCase):
    def test_missing_z3_returns_none(self):
        with mock.patch.object(solver, "_load_z3", side_effect=ImportError):
            self.assertIsNone(solver.prove_condition("N", ">=", "1"))

    @unittest.skipUnless(solver.SOLVER_AVAILABLE, "z3 extra not installed")
    def test_unknown_check_returns_none(self):
        z3 = solver._load_z3()
        with mock.patch.object(z3.Solver, "check", return_value=z3.unknown):
            self.assertIsNone(solver.prove_condition("QZX_UNKNOWN", ">=", "3", limit_seconds=0.5))


@unittest.skipUnless(solver.SOLVER_AVAILABLE, "z3 extra not installed")
class SolveDomainTests(unittest.TestCase):
    def test_base_symbol_zero_is_outside_positive_domain(self):
        with self.assertRaises(Unsolved):
            solver.solve(["N = 0"])

    def test_concrete_zero_equation_is_preserved(self):
        self.assertEqual(solver.solve(["0 = 0"]), {})

    def test_derived_zero_divisor_is_no_solution(self):
        # 4 // (N - 1) with N = 1 divides by zero; the nonzero domain N - 1 != 0
        # contradicts N = 1, so there is no Python-valid solution.
        with self.assertRaises(Unsolved):
            solver.solve(["4 // (N - 1) = 7", "N = 1"])

    def test_negative_divisor_python_floor_and_modulo(self):
        # N = 1 -> divisor N - 3 = -2; Python 5 // -2 = -3, 5 % -2 = -1.
        self.assertEqual(solver.solve(["5 // (N - 3) = -3", "N = 1"]), {"N": 1})
        self.assertEqual(solver.solve(["5 % (N - 3) = -1", "N = 1"]), {"N": 1})

if __name__ == "__main__":
    unittest.main()