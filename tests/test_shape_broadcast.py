"""Core semantics of the restricted DSL ``broadcast`` builtin.

Native ``broadcast_shape`` is the oracle for symbols, scalars and incompatible
axes.  This file covers legacy/ports call validation, shadowing, result
composition and the broadcast step cost; AST budgets live in
tests/test_shape_ast_budget.py and end-to-end preview/reload in
tests/test_broadcast_integration.py.
"""

from __future__ import annotations

import unittest

from vari_ai.shape import broadcast_shape
from vari_ai.shape_ops import (
    ShapeOpError, evaluate_shape_op, evaluate_shape_outputs, parse_shape_op,
)

DYN1 = {"inputs": {"mode": "dynamic", "min": 1, "max": None},
        "outputs": {"mode": "fixed", "count": 1}}
FIXED2 = {"inputs": {"mode": "fixed", "count": 2},
          "outputs": {"mode": "fixed", "count": 1}}


def call_position(source: str) -> tuple[int, int]:
    offset = source.index("broadcast(")
    return source.count("\n", 0, offset) + 1, offset - source.rfind("\n", 0, offset)


def argument_position(source: str, token: str) -> int:
    return source.splitlines()[1].index(token) + 1


class BroadcastCase(unittest.TestCase):
    def parse_error(self, source: str, code: str, *, ports=None, **kwargs):
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(source, check_registry=False, ports=ports, **kwargs)
        self.assertEqual(raised.exception.code, code, raised.exception.message)
        return raised.exception

    def eval_error(self, source: str, shapes: tuple, code: str, *, ports=None):
        op = parse_shape_op(source, check_registry=False, ports=ports)
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_outputs(op, shapes, None)
        self.assertEqual(raised.exception.code, code, raised.exception.message)
        return raised.exception

    def eval_old(self, source: str, *shapes: tuple, **kwargs) -> tuple:
        op = parse_shape_op(source, check_registry=False, **kwargs)
        return evaluate_shape_op(op, shapes)

    def eval_ports(self, source: str, port_def: dict, shapes: tuple):
        op = parse_shape_op(source, check_registry=False, ports=port_def)
        outputs = evaluate_shape_outputs(op, shapes, None)
        return outputs[0] if len(outputs) == 1 else outputs


class LegacyBroadcastTests(BroadcastCase):
    SOURCE = "def B(x, y):\n    return broadcast(x, y)\n"
    THREE = "def B(x, y, z):\n    return broadcast(x, y, z)\n"

    def test_result_matches_native_broadcast_for_symbols_scalars_and_zeros(self) -> None:
        cases = [((2, 1), (3,)), (("B", 1), (3,)), (("B",), ("M",)),
                 (("B", "N"), ("N",)), ((), ()), ((), (2, 3)), ((0, 1), (1,)),
                 ((2, 1, 4), (1, 3, 4))]
        for left, right in cases:
            with self.subTest(left=left, right=right):
                self.assertEqual(self.eval_old(self.SOURCE, left, right),
                                 broadcast_shape(left, right))

    def test_three_shapes_merge_together_not_pairwise_or_max(self) -> None:
        shapes = (("B", 1, 4), (1, "N", 4), ("B", "N", 1))
        self.assertEqual(self.eval_old(self.THREE, *shapes), broadcast_shape(*shapes))
        with self.assertRaises(ShapeOpError) as raised:
            self.eval_old(self.THREE, (2,), (3,), (1,))
        self.assertEqual(raised.exception.code, "shape")
        self.assertEqual((raised.exception.line, raised.exception.column),
                         call_position(self.THREE))

    def test_incompatible_axes_are_shape_errors_at_the_call(self) -> None:
        for left, right in (((2,), (3,)), ((2, 3), (2, 4))):
            with self.subTest(left=left, right=right):
                with self.assertRaises(ShapeOpError) as raised:
                    self.eval_old(self.SOURCE, left, right)
                error = raised.exception
                self.assertEqual(error.code, "shape", error.message)
                self.assertEqual((error.line, error.column), call_position(self.SOURCE))
                self.assertIn("广播", error.message)

    def test_arity_and_non_shape_arguments_are_rejected_with_locations(self) -> None:
        for source in ("def B(x, y):\n    return broadcast()\n",
                       "def B(x, y):\n    return broadcast(x)\n"):
            with self.subTest(source=source):
                error = self.parse_error(source, "arity")
                self.assertEqual((error.line, error.column), call_position(source))
        number = "def B(x, y):\n    return broadcast(x, 2)\n"
        error = self.parse_error(number, "shape")
        self.assertEqual((error.line, error.column), (2, argument_position(number, "2)")))
        ints_param = "def B(x):\n    return broadcast(x, sizes)\n"
        error = self.parse_error(ints_param, "shape",
                                 param_defs={"sizes": {"type": "ints", "default": [2, 3]}})
        self.assertEqual((error.line, error.column),
                         (2, argument_position(ints_param, "sizes")))

    def test_unsupported_call_forms_are_rejected_before_evaluation(self) -> None:
        for source in ("def B(x, y):\n    return broadcast(x, y=y)\n",
                       "def B(x, y):\n    return broadcast(*x)\n",
                       "def B(x, y):\n    return broadcast(x, other(y))\n",
                       "def B(x, y):\n    return broadcast([x, y])\n"):
            with self.subTest(source=source):
                error = self.parse_error(source, "unsupported")
                self.assertEqual(error.line, 2)
                self.assertIsNotNone(error.column)

    def test_result_composes_with_slicing_concatenation_loops_and_nesting(self) -> None:
        self.assertEqual(self.eval_old(
            "def B(x, y):\n    s = broadcast(x, y)\n    return s[:2] + (9,)\n",
            ("B", 2, 1), (1, 2, 4)), ("B", 2, 9))
        self.assertEqual(self.eval_old(
            "def B(x, y):\n    return broadcast(x, y)[1:]\n",
            ("B", 2, 1), (1, 2, 4)), (2, 4))
        summed = ("def B(x, y):\n    total = 0\n"
                  "    for d in broadcast(x, y):\n        total += d\n    return (total,)\n")
        self.assertEqual(self.eval_old(summed, (2, 1), (3,)), (5,))
        nested = "def B(x, y, z):\n    return broadcast(broadcast(x, y), z)\n"
        self.assertEqual(self.eval_old(nested, ("B",), ("M",), ("N",)),
                         broadcast_shape(broadcast_shape(("B",), ("M",)), ("N",)))

    def test_broadcast_name_still_reads_as_an_ordinary_value(self) -> None:
        self.assertEqual(self.eval_old(
            "def B(broadcast, y):\n    return broadcast + y\n", ("B",), ("N",)), ("B", "N"))
        self.assertEqual(self.eval_old(
            "def B(x):\n    broadcast = x + (1,)\n    return broadcast\n", ("B",)), ("B", 1))
        self.assertEqual(self.eval_old(
            "def B(x):\n    total = 0\n    for broadcast in x:\n"
            "        total += broadcast\n    return (total,)\n", (2, 3)), (5,))
        read_def = "def B(x):\n    return x + (broadcast,)\n"
        self.assertEqual(self.eval_old(
            read_def, ("B",), param_defs={"broadcast": {"type": "dim", "default": 7}}),
            ("B", 7))

    def test_a_bound_broadcast_name_cannot_be_called_as_the_builtin(self) -> None:
        cases = (("def B(x, y):\n    broadcast = x\n    return broadcast(y, x)\n", None),
                 ("def B(broadcast, y):\n    return broadcast(y, y)\n", None),
                 ("def B(x):\n    return broadcast(x, x)\n",
                  {"broadcast": {"type": "dim", "default": 7}}))
        for source, param_defs in cases:
            with self.subTest(source=source):
                error = self.parse_error(source, "unsupported", param_defs=param_defs)
                self.assertEqual((error.line, error.column), call_position(source))


class PortsBroadcastTests(BroadcastCase):
    WHOLE = "def B(*inputs):\n    return broadcast(inputs)\n"

    def test_ports_reuse_native_broadcast_for_the_inputs_sequence(self) -> None:
        for shapes in (((2, 1), (3,)), (("B", 1), (3,)), (("B",), ("M",)), ((), ()),
                       ((), (2, 3))):
            with self.subTest(shapes=shapes):
                self.assertEqual(self.eval_ports(self.WHOLE, DYN1, shapes),
                                 broadcast_shape(*shapes))

    def test_ports_reject_empty_or_mixed_shapes_and_accept_fixed_multi_shape(self) -> None:
        empty = "def B(*inputs):\n    return broadcast(inputs[:0])\n"
        error = self.eval_error(empty, (("B",), ("N",)), "arity", ports=DYN1)
        self.assertEqual((error.line, error.column), call_position(empty))
        mixed = "def B(*inputs):\n    return broadcast(inputs, inputs[0])\n"
        error = self.parse_error(mixed, "shape", ports=DYN1)
        self.assertEqual((error.line, error.column),
                         (2, argument_position(mixed, "inputs,")))
        fixed = "def B(x, y):\n    return broadcast(x, y)\n"
        self.assertEqual(self.eval_ports(fixed, FIXED2, (("B", 1), (3,))), ("B", 3))

    def test_wide_broadcast_is_charged_to_the_step_budget(self) -> None:
        inputs = tuple(tuple(f"S{axis:02d}{dim:02d}" for dim in range(64))
                       for axis in range(64))
        once = "def B(*inputs):\n    return broadcast(inputs)\n"
        op = parse_shape_op(once, check_registry=False, ports=DYN1)
        self.assertEqual(evaluate_shape_outputs(op, inputs, None),
                         (broadcast_shape(*inputs),))
        looped = ("def B(*inputs):\n    r = inputs[0]\n"
                  "    for i in range(10):\n        r = broadcast(inputs)\n    return r\n")
        op = parse_shape_op(looped, check_registry=False, ports=DYN1)
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_outputs(op, inputs, None)
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertIn("步数", error.message)
        self.assertEqual((error.line, error.column), (4, 13))


if __name__ == "__main__":
    unittest.main()
