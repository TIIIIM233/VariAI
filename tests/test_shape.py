import unittest

from vari_ai.shape import broadcast_shape, resolve_dim, resolve_shape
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

    def test_negative_terms_keep_their_grouping(self):
        canonical = resolve_dim("2 - N // M")
        self.assertEqual(canonical, "-(N // M) + 2")
        self.assertEqual(resolve_dim("2 - N // M", {"N": 3, "M": 2}), 1)
        self.assertEqual(resolve_dim(canonical, {"N": 3, "M": 2}), 1)
        self.assertEqual(resolve_dim("2 - N % M", {"N": 5, "M": 3}), 0)
        self.assertEqual(resolve_dim("2 - 2 * (N // M)"), "-2 * (N // M) + 2")
        self.assertEqual(resolve_dim("2 + -1 * (N + M)"), "-(M + N) + 2")
        self.assertEqual(resolve_dim("2 + -1 * (N + M)", {"N": 1, "M": 1}), 0)

    def test_broadcast_and_global_limits(self):
        self.assertEqual(resolve_dim("broadcast(B, M)"), "broadcast(B, M)")
        self.assertEqual(resolve_dim("B"), "B")
        self.assertEqual(resolve_dim("B", {"B": 4}), 4)
        self.assertEqual(resolve_dim("broadcast(B, 1) + 1", {"B": 2}), 3)
        with self.assertRaises(ShapeError):
            resolve_dim("N # comment")
        too_long = "N + " * 128 + "N"
        self.assertEqual(len(too_long), 513)
        with self.assertRaises(ShapeError):
            resolve_dim(too_long)
        with self.assertRaises(ShapeError):
            resolve_dim("f(N)")
        with self.assertRaises(TypeError):
            resolve_dim("N", {"N": "3"})

    def test_canonical_output_is_stable(self):
        for expression in ["2 * N", "N + M", "(N + M) // 2", "2 - N // M",
                           "2 - 2 * (N // M)", "broadcast(B, M)"]:
            with self.subTest(expression=expression):
                once = resolve_dim(expression)
                self.assertEqual(resolve_dim(once), once)
        self.assertEqual(resolve_dim(resolve_dim("N + N"), {"N": 3}),
                         resolve_dim("N + N", {"N": 3}))
        self.assertEqual(resolve_dim(resolve_dim("2 - N // M"),
                                    {"N": 3, "M": 2}),
                         resolve_dim("2 - N // M", {"N": 3, "M": 2}))


class BroadcastTests(unittest.TestCase):
    def test_aligns_trailing_axes(self):
        self.assertEqual(broadcast_shape((2, 1), (3,)), (2, 3))
        self.assertEqual(broadcast_shape(("B", 1), (3,)), ("B", 3))

    def test_zero_is_a_real_extent(self):
        self.assertEqual(broadcast_shape((0,), (1,)), (0,))

    def test_symbolic_axes_become_a_constraint(self):
        self.assertEqual(broadcast_shape(("B",), ("M",)), ("broadcast(B, M)",))

    def test_incompatible_lengths_raise(self):
        for a, b in [((2,), (3,)), ((2, 3), (2,)), ((2,), (2, 3))]:
            with self.subTest(a=a, b=b), self.assertRaises(ShapeError):
                broadcast_shape(a, b)

    def test_rejects_axes_the_dimension_contract_rejects(self):
        with self.assertRaises(ShapeError):
            broadcast_shape((-1,), (1,))
        with self.assertRaises(TypeError):
            broadcast_shape((True,), ())

    def test_canonicalises_axes_before_merging(self):
        self.assertEqual(broadcast_shape(("N + N",), ("M",)),
                         ("broadcast(2 * N, M)",))
        self.assertEqual(broadcast_shape(("1",), ("2",)), (2,))
        with self.assertRaises(ShapeError):
            broadcast_shape(("2",), ("3",))

    def test_symbolic_constraints_fold_once_known(self):
        self.assertEqual(resolve_dim("broadcast(B, M)"), "broadcast(B, M)")
        self.assertEqual(resolve_dim("broadcast(B, M)", {"B": 2, "M": 1}), 2)
        self.assertEqual(resolve_dim("broadcast(B, M)", {"B": 2, "M": 2}), 2)
        self.assertEqual(resolve_dim("broadcast(B, 1)"), "B")
        with self.assertRaises(ShapeError):
            resolve_dim("broadcast(B, M)", {"B": 2, "M": 3})


class CommutativeCanonicalTests(unittest.TestCase):
    """R19: commutative operands fold in one order, so equal shapes render alike."""

    def test_addition_folds_its_terms_in_one_order(self):
        self.assertEqual(resolve_dim("N + M"), resolve_dim("M + N"))
        self.assertEqual(resolve_dim("N + M"), "M + N")
        self.assertEqual(resolve_dim("2 + N + M"), resolve_dim("M + 2 + N"))

    def test_multiplication_folds_its_factors_in_one_order(self):
        self.assertEqual(resolve_dim("N * M"), resolve_dim("M * N"))
        self.assertEqual(resolve_dim("N * M"), "M * N")
        self.assertEqual(resolve_dim("2 * (N + M)"),
                         resolve_dim("2 * (M + N)"))

    def test_broadcast_arguments_fold_and_dedupe_in_one_order(self):
        self.assertEqual(resolve_dim("broadcast(B, M)"),
                         resolve_dim("broadcast(M, B)"))
        self.assertEqual(resolve_dim("broadcast(M, B)"), "broadcast(B, M)")
        self.assertEqual(resolve_dim("broadcast(N + M, B)"),
                         resolve_dim("broadcast(B, N + M)"))

    def test_nested_expressions_canonicalise_bottom_up(self):
        self.assertEqual(resolve_dim("(N + M) // 2"),
                         resolve_dim("(M + N) // 2"))
        self.assertEqual(resolve_dim("2 - (N + M)"),
                         resolve_dim("2 - (M + N)"))
