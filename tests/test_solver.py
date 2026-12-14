"""Optional z3 equation solving over the dimension language."""

from __future__ import annotations

import unittest
from unittest import mock

from vari_ai import solver
from vari_ai.errors import Ambiguous, SolverMissing, Unsolved


@unittest.skipUnless(solver.SOLVER_AVAILABLE, "需要 pip install vari_ai[solver]")
class SolveTests(unittest.TestCase):
    def test_unique_solution(self):
        self.assertEqual(solver.solve(["2 * N = 6", "M = N + 1"]), {"M": 4, "N": 3})

    def test_unsatisfiable(self):
        with self.assertRaises(Unsolved):
            solver.solve(["N = 3", "N = 4"])

    def test_underdetermined(self):
        with self.assertRaises(Ambiguous):
            solver.solve(["N + M = 10"])

    def test_broadcast_is_translated(self):
        self.assertEqual(solver.solve(["broadcast(N, 1) = 6"]), {"N": 6})

    def test_floor_division_and_modulo_follow_python(self):
        self.assertEqual(solver.solve(["N // 4 = 2", "N = 9"]), {"N": 9})
        self.assertEqual(solver.solve(["N % 4 = 1", "N = 9"]), {"N": 9})

    def test_no_equations_solves_to_nothing(self):
        self.assertEqual(solver.solve([]), {})

    def test_negative_values_are_outside_the_dimension_domain(self):
        with self.assertRaises(Unsolved):
            solver.solve(["N = -1"])


class MissingDepTests(unittest.TestCase):
    def test_missing_z3_is_reported(self):
        with mock.patch.object(solver, "_load_z3", side_effect=ImportError):
            with self.assertRaises(SolverMissing):
                solver.solve(["N = 3"])


if __name__ == "__main__":
    unittest.main()
