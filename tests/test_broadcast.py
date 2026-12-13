from __future__ import annotations

import unittest

from vari_ai import Variable, broadcast, map_broadcast


class BroadcastTests(unittest.TestCase):
    def test_returns_a_fresh_variable_and_independent_rows(self) -> None:
        x = Variable("x", "int32", (3,), [1, 2, 3])
        before, data = x.to_dict(), x.data
        out = broadcast(x, ("B", 3), symbols={"B": 2}, name="out")
        self.assertIsNot(out, x)
        self.assertEqual((out.name, out.dtype, out.shape), ("out", x.dtype, ("B", 3)))
        self.assertEqual(out.data, [[1, 2, 3], [1, 2, 3]])
        out.data[0][0] = 10
        self.assertEqual(out.data[1][0], 1)
        same = broadcast(x, x.shape)
        self.assertIsNot(same.data, x.data)
        self.assertIs(x.data, data)
        self.assertEqual(x.to_dict(), before)

    def test_zero_extent_and_invalid_targets_do_not_mutate_input(self) -> None:
        x = Variable("x", "int32", (3,), [1, 2, 3])
        before = x.to_dict()
        out = broadcast(x, (0, 3))
        self.assertEqual((out.data, out.data_shape), ([], (0, 3)))
        for shape in [(3, 1), (2,), (), ("B", 3), (-1, 3)]:
            with self.subTest(shape=shape), self.assertRaises(ValueError):
                broadcast(x, shape)
            self.assertEqual(x.to_dict(), before)
        with self.assertRaises(TypeError):
            broadcast(x, None)

    def test_bound_and_compound_extents(self) -> None:
        x = Variable("x", "int32", ("2 * N",), [1, 2, 3, 4])
        out = broadcast(x, (2, 4))
        self.assertEqual(out.data, [[1, 2, 3, 4], [1, 2, 3, 4]])
        with self.assertRaises(ValueError):
            broadcast(x, (2, 3))
        self.assertEqual(x.shape, ("2 * N",))
        y = Variable("y", "int32", ("B", 1), [[1], [2]])
        self.assertEqual(broadcast(y, ("B", 3)).data, [[1, 1, 1], [2, 2, 2]])
        self.assertEqual(y.shape, ("B", 1))

    def test_multi_input_broadcast_aligns_trailing_axes(self) -> None:
        x = Variable("x", "int32", ("B", 1, 1), [[[1]], [[2]]])
        y = Variable("y", "int32", (2, 1), [[10], [20]])
        z = Variable("z", "int32", (3,), [1, 2, 3])
        result = map_broadcast(lambda a, b, c: a * b - c, x, y, z)
        self.assertEqual(result, [[[9, 8, 7], [19, 18, 17]], [[19, 18, 17], [39, 38, 37]]])
        empty = Variable("empty", "int32", (0, 1), [])
        self.assertEqual(map_broadcast(lambda a, b: a + b, z, empty), [])

    def test_mapping_checks_compatibility_before_evaluating(self) -> None:
        x = Variable("x", "int32", ("N",), [1, 2])
        for bad in [
            Variable("a", "float32", data=2), Variable("b", "int32", (3,), [1, 2, 3]),
            Variable("c", "int32", ("N",), [1]), Variable("d", "int32"),
        ]:
            with self.subTest(var=bad.name), self.assertRaises(ValueError):
                map_broadcast(lambda *_: self.fail("should not evaluate"), x, bad)
        with self.assertRaises(TypeError):
            map_broadcast(abs, x, 2)
        with self.assertRaises(ValueError):
            map_broadcast(abs)

    def test_mapping_scalar_results_and_empty_dimensions(self) -> None:
        x = Variable("x", "float32", ("N",), [])
        a = Variable("a", "float32", data=-10)
        self.assertEqual(map_broadcast(abs, a), 10)
        self.assertEqual(map_broadcast(lambda u, v: u + v, a, x), [])
        with self.assertRaises(TypeError):
            map_broadcast(None, x)
        for bad in [True, [1], None, float("inf"), float("nan")]:
            with self.subTest(value=bad), self.assertRaises((TypeError, ValueError)):
                map_broadcast(lambda _: bad, a)
