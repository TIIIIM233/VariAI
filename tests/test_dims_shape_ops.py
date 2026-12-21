"""Synthetic interpreter tests for dims parameters and reshape(x, target_shape).

These cover only the restricted-DSL wiring: dims as an immutable dimension
tuple (len/for/index/slice/concat/return), dim expressions resolved on entry,
the explicit reshape builtin, and located failures.  Schema-level validation
of dim/dims text lives in tests/test_dims_schema.py; preview/save roundtrips
live in tests/test_reshape_integration.py.
"""

from __future__ import annotations

import unittest

from vari_ai.shape_ops import (
    ShapeOpError,
    evaluate_shape_op,
    evaluate_shape_outputs,
    parse_shape_op,
)

DIMS = {"target_shape": {"type": "dims", "default": ["B", "H", -1]}}
FIXED1 = {"inputs": {"mode": "fixed", "count": 1},
          "outputs": {"mode": "fixed", "count": 1}}
DYN_IN = {"inputs": {"mode": "dynamic", "min": 1, "max": None},
          "outputs": {"mode": "matchInputs"}}

RESHAPE = (

    "def MyReshape(x):\n"
    "    return reshape(x, target_shape)\n"
)


def call_position(source: str) -> tuple[int, int]:
    offset = source.index("reshape(")
    return source.count("\n", 0, offset) + 1, offset - source.rfind("\n", 0, offset)


class DimsTupleTests(unittest.TestCase):
    def op(self, source: str, defs: object = None):
        return parse_shape_op(source, check_registry=False, param_defs=defs)

    def ev(self, source: str, shapes: tuple, defs: object = None, params=None):
        return evaluate_shape_op(self.op(source, defs), shapes, params)

    def test_dims_reads_like_a_shape_tuple(self) -> None:
        source = (
            "def DimsShape(x):\n"
            "    first = target_shape[0]\n"
            "    last = target_shape[-1]\n"
            "    return (len(target_shape), first) + target_shape[1:2]\n"
        )
        self.assertEqual(self.ev(source, (("X",),), DIMS), (3, "B", "H"))
        returned = "def DimsReturn(x):\n    return target_shape\n"
        self.assertEqual(
            self.ev(returned, (("X",),), {"target_shape": {"type": "dims", "default": ["B", 4]}}),
            ("B", 4),
        )

    def test_for_and_if_d_equals_minus_one_are_kept(self) -> None:
        source = (
            "def DimsLoop(x):\n"
            "    out = x[:1]\n"
            "    for d in target_shape:\n"
            "        if d == -1:\n"
            "            out += (1,)\n"
            "        else:\n"
            "            out += (d,)\n"
            "    return out\n"
        )
        self.assertEqual(
            self.ev(source, (("X",),), DIMS), ("X", "B", "H", 1)
        )
        self.assertEqual(
            self.ev(source, (("X",),), DIMS, {"target_shape": ["B", 8, 4]}),
            ("X", "B", 8, 4),
        )

    def test_dims_slice_concat_local_and_expression_items(self) -> None:
        source = (
            "def DimsExpr(x):\n"
            "    t = target_shape[:]\n"
            "    if len(t) == 2:\n"
            "        return x + t\n"
            "    return (t[0], t[1], len(target_shape))\n"
        )
        defs = {"target_shape": {"type": "dims",
                                  "default": ["B * H", "D // H"]}}
        self.assertEqual(
            self.ev(source, (("X",),), defs), ("X", "B * H", "D // H")
        )
        folded = "def DimsFolded(x):\n    return (target_shape[0], target_shape[1])\n"
        self.assertEqual(
            self.ev(
                folded,
                (("X",),),
                {"target_shape": {"type": "dims", "default": ["N - N", "B"]}},
            ),
            (0, "B"),
        )

    def test_empty_dims_is_a_zero_length_shape_tuple(self) -> None:
        source = (
            "def DimsEmpty(x):\n"
            "    out = (len(target_shape),)\n"
            "    for d in target_shape:\n"
            "        out += (d,)\n"
            "    return out\n"
        )
        defs = {"target_shape": {"type": "dims", "default": []}}
        self.assertEqual(self.ev(source, (("X",),), defs), (0,))

    def test_dims_values_are_immutable_and_defaults_are_not_mutated(self) -> None:
        source = (
            "def DimsAppend(x):\n"
            "    out = target_shape\n"
            "    out += (x[0],)\n"
            "    return out\n"
        )
        defs = {"target_shape": {"type": "dims", "default": ["B", 4]}}
        passed = ["B", 4]
        self.assertEqual(
            self.ev(source, (("X",),), defs, {"target_shape": passed}),
            ("B", 4, "X"),
        )
        self.assertEqual(passed, ["B", 4])
        self.assertEqual(defs["target_shape"]["default"], ["B", 4])
        self.assertEqual(self.ev(source, (("X",),), defs), ("B", 4, "X"))
        self.assertEqual(defs["target_shape"]["default"], ["B", 4])

    def test_unhandled_minus_one_cannot_be_returned(self) -> None:
        source = "def DimsBadReturn(x):\n    return target_shape\n"
        defs = {"target_shape": {"type": "dims", "default": ["B", -1]}}
        with self.assertRaises(ShapeOpError) as raised:
            self.ev(source, (("X",),), defs)
        error = raised.exception
        self.assertEqual(error.code, "shape")
        self.assertEqual((error.line, error.column), (2, 12))
        self.assertIn("-1", error.message)
        # Copying the -1 into an output tuple is rejected as well.
        copied = (
            "def DimsBadElement(x):\n"
            "    return (target_shape[0], target_shape[1])\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            self.ev(copied, (("X",),), defs)
        self.assertEqual(raised.exception.code, "shape", raised.exception.message)
        self.assertEqual(
            (raised.exception.line, raised.exception.column),
            (2, copied.splitlines()[1].index("target_shape[1]") + 1),
        )
        self.assertIn("-1", raised.exception.message)

    def test_dim_expressions_are_resolved_on_entry_and_arithmetic_still_works(self) -> None:
        source = "def DimExpr(x):\n    return (x[0], d, d2)\n"
        defs = {
            "d": {"type": "dim", "default": "N + 1"},
            "d2": {"type": "dim", "default": "M * 2"},
        }
        self.assertEqual(
            self.ev(source, (("X",),), defs), ("X", "N + 1", "2 * M")
        )
        self.assertEqual(
            self.ev(source, (("X",),), defs, {"d": "A // B", "d2": 9}),
            ("X", "A // B", 9),
        )
        arith = "def DimAdd(x):\n    return (d + 1,)\n"
        arith_defs = {"d": {"type": "dim", "default": "N + 1"}}
        self.assertEqual(self.ev(arith, (("X",),), arith_defs), ("N + 2",))
        zero = "def DimZero(x):\n    return (x[0], d)\n"
        self.assertEqual(
            self.ev(zero, (("X",),), {"d": {"type": "dim", "default": "N - N"}}),
            ("X", 0),
        )

    def test_bad_dims_values_are_parameter_errors(self) -> None:
        source = "def DimsBad(x):\n    return x + target_shape\n"
        op = self.op(source, DIMS)
        bad_values = (
            (["B", True], "params.target_shape[1]"),
            (["B", 0], "params.target_shape[1]"),
            (["B", -2], "params.target_shape[1]"),
            (["B", 1.5], "params.target_shape[1]"),
            (["B", None], "params.target_shape[1]"),
            ("B,4", "params.target_shape"),
            (["B"] * 65, "params.target_shape"),
            (["B", "2"], "params.target_shape[1]"),
            (["B", "-1"], "params.target_shape[1]"),
            (["B", "len(N)"], "params.target_shape[1]"),
        )
        for bad, expected_path in bad_values:
            with self.subTest(bad=bad):
                with self.assertRaises(ShapeOpError) as raised:
                    evaluate_shape_op(op, (("X",),), {"target_shape": bad})
                error = raised.exception
                self.assertEqual(error.code, "param", error.message)
                self.assertEqual(error.path, expected_path, error.message)
                self.assertIn("target_shape", error.message)

    def test_minus_one_is_a_dims_only_placeholder(self) -> None:
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(
                "def DimNeg(x):\n    return (d,)\n",
                check_registry=False,
                param_defs={"d": {"type": "dim", "default": -1}},
            )
        self.assertEqual(raised.exception.code, "param")
        self.assertEqual(raised.exception.path, "paramDefs")

    def test_ints_keeps_rejecting_symbols_and_expressions(self) -> None:
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(
                "def IntsBad(x):\n    return x + sizes\n",
                check_registry=False,
                param_defs={"sizes": {"type": "ints", "default": ["B"]}},
            )
        self.assertEqual(raised.exception.code, "param")


class ReshapeBuiltinTests(unittest.TestCase):
    def op(self, source: str, defs: object = None, ports=None):
        return parse_shape_op(
            source, check_registry=False, param_defs=defs, ports=ports
        )

    def ev(self, source: str, shapes: tuple, defs: object = None, params=None, ports=None):
        op = self.op(source, defs, ports)
        if ports is None:
            return evaluate_shape_op(op, shapes, params)
        outputs = evaluate_shape_outputs(op, shapes, params)
        return outputs[0] if len(outputs) == 1 else outputs

    def err(self, source: str, shapes: tuple, *, defs: object = None, params=None, ports=None):
        with self.assertRaises(ShapeOpError) as raised:
            self.ev(source, shapes, defs, params, ports)
        return raised.exception

    def test_reshape_infers_one_minus_one_axis(self) -> None:
        self.assertEqual(
            self.ev(RESHAPE, (("B", "H", "D"),), DIMS), ("B", "H", "D")
        )
        self.assertEqual(
            self.ev(RESHAPE, (("B", "H"),), DIMS, {"target_shape": ["B", -1]}),
            ("B", "H"),
        )
        self.assertEqual(
            self.ev(RESHAPE, ((6, 7),), DIMS, {"target_shape": [2, 3, -1]}),
            (2, 3, 7),
        )
        self.assertEqual(
            self.ev(RESHAPE, ((6,),), DIMS, {"target_shape": [2, 3]}),
            (2, 3),
        )
        self.assertEqual(
            self.ev(RESHAPE, ((2, 3),), DIMS, {"target_shape": [3, 2]}),
            (3, 2),
        )
        self.assertEqual(
            self.ev(RESHAPE, ((),), DIMS, {"target_shape": []}), ()
        )

    def test_reshape_works_in_fixed_and_dynamic_port_mode(self) -> None:
        self.assertEqual(
            self.ev(RESHAPE, ((6,),), DIMS, {"target_shape": [2, 3]}, ports=FIXED1),
            (2, 3),
        )
        dynamic = (
            "def DynReshape(*inputs):\n"
            "    return [reshape(x, target_shape) for x in inputs]\n"
        )
        self.assertEqual(
            self.ev(dynamic, ((6,), (12,)), DIMS, {"target_shape": [2, -1]}, ports=DYN_IN),
            ((2, 3), (2, 6)),
        )

    def test_zero_input_axis_can_infer_zero(self) -> None:
        self.assertEqual(
            self.ev(RESHAPE, (("B", 0),), DIMS, {"target_shape": ["B", -1]}),
            ("B", 0),
        )

    def test_nested_reshape_calls_compose(self) -> None:
        source = (
            "def NestedReshape(x):\n"
            "    return reshape(reshape(x, (2, 3)), (3, 2))\n"
        )
        self.assertEqual(self.ev(source, ((6,),)), (3, 2))

    def test_minus_one_is_only_inferred_by_explicit_reshape(self) -> None:
        source = "def NoReshape(x):\n    return target_shape\n"
        error = self.err(source, (("B", "H"),), defs=DIMS, params={"target_shape": ["B", -1]})
        self.assertEqual(error.code, "shape")
        self.assertEqual((error.line, error.column), (2, 12))
        self.assertIn("-1", error.message)

    def test_non_divisible_multiple_and_unprovable_targets_are_located(self) -> None:
        line, column = call_position(RESHAPE)
        error = self.err(RESHAPE, ((6,),), defs=DIMS, params={"target_shape": [4, -1]})
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (line, column))
        self.assertIn("整除", error.message)
        error = self.err(RESHAPE, ((2, 3),), defs=DIMS, params={"target_shape": [-1, -1]})
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (line, column))
        error = self.err(RESHAPE, (("B", "H"),), defs=DIMS, params={"target_shape": ["D", -1]})
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (line, column))
        self.assertIn("证明", error.message)
        error = self.err(RESHAPE, (("B", "N"),), defs=DIMS, params={"target_shape": ["B", "H"]})
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (line, column))
        self.assertIn("证明", error.message)

    def test_reshape_arity_argument_and_keyword_checks_are_located(self) -> None:
        line, column = 2, 12
        for source in (
            "def OneArg(x):\n    return reshape(x)\n",
            "def ThreeArgs(x):\n    return reshape(x, target_shape, x)\n",
        ):
            error = self.err(source, ((6,),), defs=DIMS)
            self.assertEqual(error.code, "arity", error.message)
            self.assertEqual((error.line, error.column), (line, column))
        keyword = "def Keyword(x):\n    return reshape(x, target_shape=target_shape)\n"
        error = self.err(keyword, ((6,),), defs=DIMS)
        self.assertEqual(error.code, "unsupported", error.message)
        self.assertEqual((error.line, error.column), (line, column))
        number = "def NumberTarget(x):\n    return reshape(x, 2)\n"
        error = self.err(number, ((6,),), defs=DIMS)
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual(error.line, 2)
        self.assertEqual(error.column, number.splitlines()[1].index("2)") + 1)
        ints = "def IntsTarget(x):\n    return reshape(x, sizes)\n"
        error = self.err(ints, ((6,),), defs={"sizes": {"type": "ints", "default": [2, 3]}})
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual(error.line, 2)
        literal = "def LiteralMinusOne(x):\n    return reshape(x, (2, -1))\n"
        error = self.err(literal, ((6,),))
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual(error.line, 2)
        shapes_arg = "def ShapesArg(*inputs):\n    return reshape(inputs[0], inputs)\n"
        error = self.err(shapes_arg, ((6,),), ports=DYN_IN)
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual(error.line, 2)

    def test_reshape_axis_work_is_charged_to_the_step_budget(self) -> None:
        from unittest import mock

        from vari_ai import shape_ops

        op = self.op(RESHAPE, DIMS)
        # A plain call costs 4 steps before the axis work.  A budget of 5
        # fits without the len(x) + len(target) charge and fails with it.
        with mock.patch.object(shape_ops, "MAX_EVAL_STEPS", 5):
            with self.assertRaises(ShapeOpError) as raised:
                evaluate_shape_op(op, ((6,),), {"target_shape": [2, 3]})
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (2, 12))
        self.assertIn("步数", error.message)

    def test_reshape_name_is_still_an_ordinary_value_when_shadowed(self) -> None:
        self.assertEqual(
            self.ev("def ParamNamedReshape(reshape):\n    return reshape\n", ((5, 6),)),
            (5, 6),
        )
        self.assertEqual(
            self.ev(
                "def LocalNamedReshape(x):\n    reshape = x\n    return reshape\n",
                ((5, 6),),
            ),
            (5, 6),
        )
        old = "def DeclaredNamedReshape(x):\n    return (x[0], reshape)\n"
        self.assertEqual(
            self.ev(old, (("B",),), {"reshape": {"type": "dim", "default": "N"}}),
            ("B", "N"),
        )
        shadow = "def ShadowCall(x):\n    reshape = x\n    return reshape(x, x)\n"
        error = self.err(shadow, ((2, 3),))
        self.assertEqual(error.code, "unsupported", error.message)
        self.assertEqual((error.line, error.column), (3, 12))
        self.assertIn("reshape", error.message)


if __name__ == "__main__":
    unittest.main()
