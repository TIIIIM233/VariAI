"""Dynamic port declarations in the restricted shape language (task-249).

Only temporary synthetic shapes/text are used here; no real model or data
file is read or written.  Legacy operators keep their original contract.
"""

from __future__ import annotations

import unittest
from pathlib import Path

from vari_ai.errors import WireError
from vari_ai.module import registered
from vari_ai.shape import resolve_dim
from vari_ai.shape_ops import (
    ShapeOp,
    ShapeOpError,
    evaluate_shape_op,
    evaluate_shape_outputs,
    install_shape_op,
    installed_shape_ops,
    parse_shape_op,
)
from vari_ai.variable import Variable


def v(name: str, shape: tuple = ()) -> Variable:
    return Variable(name, "float32", shape)


def ports(inputs: dict, outputs: dict) -> dict:
    return {"inputs": inputs, "outputs": outputs}


FIXED1 = {"mode": "fixed", "count": 1}
FIXED2 = {"mode": "fixed", "count": 2}
DYN = {"mode": "dynamic", "min": 1, "max": None}
DYN0 = {"mode": "dynamic", "min": 0, "max": None}
FIXED1_DYN1 = ports(FIXED1, DYN)
FIXED1_FIXED2 = ports(FIXED1, FIXED2)
FIXED2_MATCH = ports(FIXED2, {"mode": "matchInputs"})
DYN_MATCH = ports(DYN, {"mode": "matchInputs"})
DYN0_MATCH = ports(DYN0, {"mode": "matchInputs"})
DYN_DYN = ports(DYN, DYN)
DYN_FIXED1 = ports(DYN, FIXED1)
DYN0_FIXED1 = ports(DYN0, FIXED1)


class PortTestCase(unittest.TestCase):
    def parse_error(self, source: str, port_def: object, code: str) -> ShapeOpError:
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(source, check_registry=False, ports=port_def)
        self.assertEqual(raised.exception.code, code, raised.exception.message)
        return raised.exception

    def eval_error(
        self,
        op: ShapeOp,
        shapes: tuple,
        params: dict | None = None,
        *,
        output_count: int | None = None,
        code: str,
    ) -> ShapeOpError:
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_outputs(op, shapes, params, output_count=output_count)
        self.assertEqual(raised.exception.code, code, raised.exception.message)
        return raised.exception


class LegacyUnchangedTests(PortTestCase):
    SOURCE = "def DynEngLegacyRow(x):\n    return x[:-1]\n"

    def test_old_op_has_no_ports_and_is_untouched(self) -> None:
        op = parse_shape_op(self.SOURCE, check_registry=False)
        self.assertIsNone(op.ports)
        self.assertEqual(op, ShapeOp("DynEngLegacyRow", ("x",), self.SOURCE))
        self.assertEqual(evaluate_shape_op(op, (("B", "N"),)), ("B",))
        self.assertEqual(evaluate_shape_outputs(op, (("B", "N"),)), (("B",),))
        self.assertEqual(
            evaluate_shape_outputs(op, (("B", "N"),), output_count=1), (("B",),)
        )

    def test_explicit_ports_none_is_the_old_contract(self) -> None:
        op = parse_shape_op(self.SOURCE, check_registry=False, ports=None)
        self.assertIsNone(op.ports)
        self.assertEqual(op.params, ("x",))

    def test_old_contract_still_rejects_new_syntax_and_names(self) -> None:
        cases = (
            ("def DynEngOldList(x):\n    return [x]\n", "unsupported"),
            ("def DynEngOldGen(*inputs):\n    return (8,)\n", "unsupported"),
            ("def DynEngOldSum(x):\n    return sum(x[1] for x in (x,))\n", "unsupported"),
            ("def DynEngOldCount(x):\n    return (input_count,)\n", "name"),
        )
        for source, code in cases:
            with self.subTest(source=source):
                with self.assertRaises(ShapeOpError) as raised:
                    parse_shape_op(source, check_registry=False)
                self.assertEqual(raised.exception.code, code)

    def test_old_evaluate_output_count_must_be_one(self) -> None:
        op = parse_shape_op(self.SOURCE, check_registry=False)
        error = self.eval_error(op, (("B",),), output_count=2, code="arity")
        self.assertEqual(error.path, "输出")


class PortDeclarationParsingTests(PortTestCase):
    def test_zero_input_fixed_module_with_tuple_output(self) -> None:
        source = "def DynEngZero():\n    return (4, 8)\n"
        declared = ports({"mode": "fixed", "count": 0}, FIXED1)
        op = parse_shape_op(source, check_registry=False, ports=declared)
        self.assertEqual(op.params, ())
        self.assertEqual(op.ports, declared)
        self.assertEqual(evaluate_shape_outputs(op, ()), ((4, 8),))
        self.assertEqual(evaluate_shape_op(op, ()), (4, 8))

    def test_dynamic_inputs_require_exactly_star_inputs(self) -> None:
        source = "def DynEngStar(*inputs):\n    return [x for x in inputs]\n"
        op = parse_shape_op(source, check_registry=False, ports=DYN_MATCH)
        self.assertEqual(op.params, ())
        self.assertEqual(op.ports, DYN_MATCH)
        self.parse_error(
            "def DynEngNamed(x):\n    return [x]\n", DYN_MATCH, "arity"
        )
        self.parse_error(
            "def DynEngOther(*items):\n    return (8,)\n", DYN_MATCH, "name"
        )

    def test_fixed_inputs_must_match_positional_params(self) -> None:
        self.parse_error(
            "def DynEngOne(x):\n    return [x, x]\n", ports(FIXED2, FIXED2), "arity"
        )
        self.parse_error(
            "def DynEngVar(*inputs):\n    return (8,)\n",
            ports({"mode": "fixed", "count": 0}, FIXED1),
            "unsupported",
        )

    def test_invalid_ports_become_located_shape_op_errors(self) -> None:
        source = "def DynEngBadPorts(x):\n    return x\n"
        for bad in (
            {"inputs": {"mode": "fixed", "count": 9},
             "outputs": FIXED1},
            {"inputs": FIXED1,
             "outputs": {"mode": "dynamic", "min": 0, "max": None}},
            {"inputs": FIXED1,
             "outputs": {"mode": "param", "name": "missing"}},
            {"inputs": {"mode": "fixed", "count": 0},
             "outputs": {"mode": "matchInputs"}},
            {"inputs": FIXED1},
            {"inputs": {"mode": "wat"}, "outputs": FIXED1},
        ):
            with self.subTest(ports=bad):
                with self.assertRaises(ShapeOpError) as raised:
                    parse_shape_op(source, check_registry=False, ports=bad)
                self.assertEqual(raised.exception.code, "param")
                self.assertTrue(
                    str(raised.exception.path).startswith("ports"),
                    raised.exception.path,
                )
                self.assertIn("ports", raised.exception.message)

    def test_param_output_requires_declared_int_parameter(self) -> None:
        source = "def DynEngParam(x):\n    return [x for _ in range(n)]\n"
        bad_ports = ports(FIXED1, {"mode": "param", "name": "n"})
        self.parse_error(source, bad_ports, "param")
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(
                source,
                check_registry=False,
                param_defs={"n": {"type": "dim"}},
                ports=bad_ports,
            )
        self.assertEqual(raised.exception.code, "param")
        op = parse_shape_op(
            source,
            check_registry=False,
            param_defs={"n": {"type": "int", "min": 1, "default": 2}},
            ports=bad_ports,
        )
        self.assertEqual(op.ports, bad_ports)
        self.assertEqual(evaluate_shape_outputs(op, ((5, 6),)), ((5, 6),) * 2)

    def test_reserved_read_names_cannot_be_inputs_or_declared_params(self) -> None:
        error = self.parse_error(
            "def DynEngRes(inputs):\n    return (8,)\n",
            FIXED1_FIXED2,
            "name",
        )
        self.assertIn("inputs", error.message)
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(
                "def DynEngRes2(*inputs):\n    return (8,)\n",
                check_registry=False,
                param_defs={"input_count": {"type": "int"}},
                ports=DYN_MATCH,
            )
        self.assertEqual(raised.exception.code, "name")


class NewLanguageEvaluationTests(PortTestCase):
    def test_fixed_inputs_names_and_sequence_are_both_readable(self) -> None:
        op = parse_shape_op(
            "def DynEngSwap(x, y):\n    return [inputs[1], x + y]\n",
            check_registry=False,
            ports=FIXED2_MATCH,
        )
        result = evaluate_shape_outputs(op, ((2, 3), (4,)))
        self.assertEqual(result, ((4,), (2, 3, 4)))
        self.assertEqual(len(result), 2)

    def test_for_range_and_conditional_loop_body_reads_inputs(self) -> None:
        source = (
            "def DynEngPick(*inputs):\n"
            "    out = ()\n"
            "    for i in range(input_count):\n"
            "        if i == input_count - 1:\n"
            "            out = inputs[i]\n"
            "    return [out for _ in range(output_count)]\n"
        )
        op = parse_shape_op(source, check_registry=False, ports=DYN_DYN)
        result = evaluate_shape_outputs(
            op, ((2, 3), (4, 5), (6, 7)), output_count=2
        )
        self.assertEqual(result, ((6, 7), (6, 7)))
        self.assertEqual(
            evaluate_shape_outputs(op, ((2, 3),), output_count=1), ((2, 3),)
        )
        last = parse_shape_op(
            "def DynEngLast(*inputs):\n    return inputs[-1]\n",
            check_registry=False,
            ports=DYN_FIXED1,
        )
        self.assertEqual(
            evaluate_shape_outputs(last, ((1,), (2, 3))), ((2, 3),)
        )

    def test_inputs_range_len_and_sum_over_shapes(self) -> None:
        op = parse_shape_op(
            "def DynEngSum(*inputs):\n"
            "    return [(input_count, sum(x[1] for x in inputs)) "
            "for _ in range(output_count)]\n",
            check_registry=False,
            ports=DYN_DYN,
        )
        result = evaluate_shape_outputs(
            op, ((8, 4), (8, 16), (8, 1)), output_count=2
        )
        self.assertEqual(result, ((3, 21), (3, 21)))
        op2 = parse_shape_op(
            "def DynEngLens(*inputs):\n"
            "    return (input_count + 1, sum(len(x) for x in inputs) + 1)\n",
            check_registry=False,
            ports=DYN0_FIXED1,
        )
        self.assertEqual(evaluate_shape_outputs(op2, ()), ((1, 1),))
        self.assertEqual(
            evaluate_shape_outputs(op2, ((2, 3), (4,))), ((3, 4),)
        )

    def test_dynamic_inputs_zero_is_legal_and_bounds_enforced(self) -> None:
        op = parse_shape_op(
            "def DynEngTotal(*inputs):\n"
            "    return (input_count + 1, sum(x[0] for x in inputs) + 1)\n",
            check_registry=False,
            ports=DYN0_FIXED1,
        )
        self.assertEqual(evaluate_shape_outputs(op, ()), ((1, 1),))
        error = self.eval_error(op, ((5,),), output_count=2, code="arity")
        self.assertEqual(error.path, "输出")
        many = ((1,),) * 65
        error = self.eval_error(op, many, code="arity")
        self.assertEqual(error.path, "输入")
        error = self.eval_error(op, ((1,), (2,)) * 33, code="arity")
        self.assertEqual(error.path, "输入")

    def test_dynamic_output_count_required_and_in_range(self) -> None:
        op = parse_shape_op(
            "def DynEngTile(x):\n    return [x for _ in range(output_count)]\n",
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        self.assertEqual(
            evaluate_shape_outputs(op, ((2, 3),), output_count=3),
            ((2, 3), (2, 3), (2, 3)),
        )
        self.assertEqual(
            evaluate_shape_outputs(op, ((2, 3),), output_count=1), ((2, 3),)
        )
        error = self.eval_error(op, ((2, 3),), code="arity")
        self.assertEqual(error.path, "输出")
        self.assertIn("output_count", error.message)
        error = self.eval_error(op, ((2, 3),), output_count=0, code="arity")
        self.assertEqual(error.path, "输出")
        error = self.eval_error(op, ((2, 3),), output_count=65, code="arity")
        self.assertEqual(error.path, "输出")
        bounds = parse_shape_op(
            "def DynEngBound(x):\n    return [x for _ in range(output_count)]\n",
            check_registry=False,
            ports=ports(FIXED1, {"mode": "dynamic", "min": 2, "max": 3}),
        )
        self.eval_error(bounds, ((2, 3),), output_count=1, code="arity")
        self.eval_error(bounds, ((2, 3),), output_count=4, code="arity")
        self.assertEqual(
            len(evaluate_shape_outputs(bounds, ((2, 3),), output_count=3)), 3
        )

    def test_match_inputs_fixed_and_dynamic(self) -> None:
        fixed = parse_shape_op(
            "def DynEngPair(x, y):\n    return [y, x]\n",
            check_registry=False,
            ports=FIXED2_MATCH,
        )
        self.assertEqual(
            evaluate_shape_outputs(fixed, ((2, 3), (4,))), ((4,), (2, 3))
        )
        self.assertEqual(
            evaluate_shape_outputs(fixed, ((2, 3), (4,)), output_count=2),
            ((4,), (2, 3)),
        )
        self.eval_error(fixed, ((2, 3), (4,)), output_count=1, code="arity")
        dynamic = parse_shape_op(
            "def DynEngMatch(*inputs):\n    return [x for x in inputs]\n",
            check_registry=False,
            ports=DYN0_MATCH,
        )
        self.assertEqual(
            evaluate_shape_outputs(dynamic, ((2,), (3,), (4,))),
            ((2,), (3,), (4,)),
        )
        error = self.eval_error(dynamic, (), code="arity")
        self.assertEqual(error.path, "输出")
        self.assertIn("matchInputs", error.message)
        self.assertIn("上游端口", error.message)

    def test_output_count_is_accurate_for_match_inputs_and_param(self) -> None:
        matched = parse_shape_op(
            "def DynEngEach(*inputs):\n"
            "    return [inputs[i] for i in range(input_count)]\n",
            check_registry=False,
            ports=DYN_MATCH,
        )
        self.assertEqual(
            evaluate_shape_outputs(matched, ((1,), (2,), (3,))),
            ((1,), (2,), (3,)),
        )
        param_ports = ports(FIXED1, {"mode": "param", "name": "n"})
        param = parse_shape_op(
            "def DynEngRep(x):\n    return [x for _ in range(n)]\n",
            check_registry=False,
            param_defs={"n": {"type": "int", "min": 1}},
            ports=param_ports,
        )
        self.assertEqual(
            evaluate_shape_outputs(param, ((7, 8),), {"n": 3}),
            ((7, 8), (7, 8), (7, 8)),
        )
        self.assertEqual(
            evaluate_shape_outputs(param, ((7, 8),), {"n": 2}, output_count=2),
            ((7, 8), (7, 8)),
        )
        self.eval_error(param, ((7, 8),), {"n": 2}, output_count=3, code="arity")
        permissive = parse_shape_op(
            "def DynEngRep2(x):\n    return [x for _ in range(n)]\n",
            check_registry=False,
            param_defs={"n": {"type": "int"}},
            ports=param_ports,
        )
        error = self.eval_error(
            permissive, ((7, 8),), {"n": 0}, code="param"
        )
        self.assertEqual(error.path, "params.n")

    def test_fixed_output_count_must_match_the_returned_list(self) -> None:
        self.parse_error(
            "def DynEngTooFew(x):\n    return x\n", FIXED1_FIXED2, "arity"
        )
        self.parse_error(
            "def DynEngTupleAsTwo(x):\n    return (x[0], x[1])\n",
            FIXED1_FIXED2,
            "arity",
        )
        self.parse_error(
            "def DynEngTooMany(x):\n    return [x, x, x]\n",
            FIXED1_FIXED2,
            "arity",
        )
        self.parse_error(
            "def DynEngEmpty(x):\n    return []\n",
            FIXED1_FIXED2,
            "arity",
        )
        op = parse_shape_op(
            "def DynEngOneList(x):\n    return [x]\n",
            check_registry=False,
            ports=ports(FIXED1, FIXED1),
        )
        self.assertEqual(evaluate_shape_outputs(op, ((5, 6),)), ((5, 6),))

    def test_evaluate_shape_op_convenience_for_dynamic_outputs(self) -> None:
        op = parse_shape_op(
            "def DynEngConv(x):\n    return [x for _ in range(output_count)]\n",
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        # The single-output convenience supplies output_count=1 only here.
        self.assertEqual(evaluate_shape_op(op, ((2, 3),)), (2, 3))
        dynamic_inputs = parse_shape_op(
            "def DynEngConvDyn(*inputs):\n"
            "    return [inputs[-1] for _ in range(output_count)]\n",
            check_registry=False,
            ports=DYN_DYN,
        )
        self.assertEqual(
            evaluate_shape_op(dynamic_inputs, ((1,), (2, 3))), (2, 3)
        )
        # evaluate_shape_outputs keeps requiring the actual dynamic count.
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_outputs(op, ((2, 3),))
        self.assertEqual(raised.exception.code, "arity")
        self.assertEqual(raised.exception.path, "输出")
        self.assertIn("output_count", raised.exception.message)
        # min=2 cannot satisfy the one-output convenience: natural range error.
        tight = parse_shape_op(
            "def DynEngConvTight(x):\n"
            "    return [x for _ in range(output_count)]\n",
            check_registry=False,
            ports=ports(FIXED1, {"mode": "dynamic", "min": 2, "max": 3}),
        )
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(tight, ((2, 3),))
        self.assertEqual(raised.exception.code, "arity")
        self.assertEqual(raised.exception.path, "输出")
        self.assertIn("至少需要 2 个", raised.exception.message)
        # Fixed multi-output still refuses the single-shape convenience.
        multi = parse_shape_op(
            "def DynEngConvMulti(x):\n    return [x, x]\n",
            check_registry=False,
            ports=FIXED1_FIXED2,
        )
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(multi, ((2, 3),))
        self.assertEqual(raised.exception.code, "arity")
        self.assertEqual(raised.exception.path, "输出")
        self.assertIn("evaluate_shape_outputs", raised.exception.message)
        # Fixed single and matchInputs with one actual input stay unchanged.
        one = parse_shape_op(
            "def DynEngConvOne(x):\n    return [x]\n",
            check_registry=False,
            ports=ports(FIXED1, FIXED1),
        )
        self.assertEqual(evaluate_shape_op(one, ((4, 5),)), (4, 5))
        match = parse_shape_op(
            "def DynEngConvMatch(*inputs):\n    return [x for x in inputs]\n",
            check_registry=False,
            ports=DYN_MATCH,
        )
        self.assertEqual(evaluate_shape_op(match, ((4, 5),)), (4, 5))

    def test_runtime_returned_output_count_is_checked_not_truncated(self) -> None:
        op = parse_shape_op(
            "def DynEngAlwaysTwo(x):\n    return [x, x]\n",
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        self.assertEqual(
            evaluate_shape_outputs(op, ((5,),), output_count=2), ((5,), (5,))
        )
        error = self.eval_error(op, ((5,),), output_count=3, code="arity")
        self.assertEqual(error.path, "输出")
        self.assertIsNotNone(error.line)
        self.assertIn("3", error.message)
        self.assertIn("2", error.message)

    def test_symbolic_sum_and_sliced_inputs_sequence(self) -> None:
        op = parse_shape_op(
            "def DynEngSym(*inputs):\n    return (sum(x[0] for x in inputs),)\n",
            check_registry=False,
            ports=DYN_FIXED1,
        )
        result = evaluate_shape_outputs(op, (("B", 2), ("B", 3)))
        self.assertEqual(len(result), 1)
        self.assertEqual(len(result[0]), 1)
        self.assertEqual(result[0][0], resolve_dim("B + B"))
        sliced = parse_shape_op(
            "def DynEngSlice(*inputs):\n    return inputs[1:]\n",
            check_registry=False,
            ports=DYN_DYN,
        )
        self.assertEqual(
            evaluate_shape_outputs(sliced, ((1,), (2,), (3,)), output_count=2),
            ((2,), (3,)),
        )


class NewLanguageRejectionTests(PortTestCase):
    def test_comprehension_whitelist_is_narrow(self) -> None:
        cases = (
            ("def DynEngF(x):\n    return [v for v in inputs if len(v)]\n", "unsupported"),
            ("def DynEngN(x):\n    return [y for x in inputs for y in x]\n", "unsupported"),
            ("def DynEngAT(x):\n    return [sum(v) for v in inputs]\n", "shape"),
            ("def DynEngMixed(x):\n    return [x, 1]\n", "shape"),
            ("def DynEngCall(x):\n    return [foo(x) for _ in range(2)]\n", "unsupported"),
            ("def DynEngGen(x):\n    return (y for y in inputs)\n", "unsupported"),
            ("def DynEngSumAll(x):\n    return (sum(x),)\n", "shape"),
            ("def DynEngSumKw(x):\n    return (sum((v[0] for v in inputs), start=1),)\n", "unsupported"),
        )
        for source, code in cases:
            with self.subTest(source=source):
                self.parse_error(source, FIXED1_DYN1, code)

    def test_read_only_names_builtins_and_shadowing_are_rejected(self) -> None:
        cases = (
            ("def DynEngA(*inputs):\n    input_count = 1\n    return [x for x in inputs]\n", DYN_MATCH),
            ("def DynEngB(*inputs):\n    output_count = 1\n    return [x for x in inputs]\n", DYN_MATCH),
            ("def DynEngC(*inputs):\n    sum = 1\n    return [x for x in inputs]\n", DYN_MATCH),
            ("def DynEngD(*inputs):\n    for input_count in range(2):\n        pass\n    return [x for x in inputs]\n", DYN_MATCH),
            ("def DynEngLoop(x):\n    for sum in range(2):\n        x = x\n    return [x]\n", FIXED1_DYN1),
        )
        for source, port_def in cases:
            with self.subTest(source=source):
                with self.assertRaises(ShapeOpError) as raised:
                    parse_shape_op(source, check_registry=False, ports=port_def)
                self.assertIn(
                    raised.exception.code, ("name", "unsupported", "shape", "arity")
                )

    def test_bounds_and_index_failures_are_structured(self) -> None:
        over = parse_shape_op(
            "def DynEngOver(x):\n    return [x for _ in range(65)]\n",
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_outputs(over, ((2,),), output_count=1)
        self.assertEqual(raised.exception.code, "limit")
        under = parse_shape_op(
            "def DynEngUnder(*inputs):\n    return (sum(x[1] for x in inputs),)\n",
            check_registry=False,
            ports=DYN_FIXED1,
        )
        error = self.eval_error(under, ((4,),), code="index")
        self.assertIsNotNone(error.line)
        two = parse_shape_op(
            "def DynEngTwo(x):\n    return inputs[2]\n",
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        self.eval_error(two, ((4,),), output_count=1, code="index")

    def test_bad_input_shapes_use_the_existing_input_path(self) -> None:
        op = parse_shape_op(
            "def DynEngBadIn(*inputs):\n    return [inputs[0]]\n",
            check_registry=False,
            ports=DYN_MATCH,
        )
        error = self.eval_error(op, ((2, 3), "nope"), code="shape")
        self.assertEqual(error.path, "输入 2")

    def test_sum_accepts_generator_or_list_comprehension_over_dims(self) -> None:
        op = parse_shape_op(
            "def DynEngH(*inputs):\n    return (sum(x[1] for x in inputs),)\n",
            check_registry=False,
            ports=DYN_FIXED1,
        )
        self.assertEqual(
            evaluate_shape_outputs(op, ((2, 3), (4, 5))), ((8,),)
        )
        op2 = parse_shape_op(
            "def DynEngH2(x):\n    return (sum([x[i] for i in range(len(x))]),)\n",
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        self.assertEqual(evaluate_shape_outputs(op2, ((2, 3, 4),), output_count=1), ((9,),))

    def test_comprehension_loop_name_may_shadow_outer_names(self) -> None:
        # A comprehension has its own scope: the common `sum(x[1] for x in
        # inputs)` pattern must also work when an input parameter is named x.
        op = parse_shape_op(
            "def DynEngShadow(x):\n    return (sum(x[1] for x in inputs),)\n",
            check_registry=False,
            ports=ports(FIXED1, FIXED1),
        )
        self.assertEqual(evaluate_shape_outputs(op, ((2, 3),)), ((3,),))
        op2 = parse_shape_op(
            "def DynEngShadow2(x, y):\n    return [x for x in inputs]\n",
            check_registry=False,
            ports=FIXED2_MATCH,
        )
        self.assertEqual(
            evaluate_shape_outputs(op2, ((2,), (3, 4))), ((2,), (3, 4))
        )


class MorePortEdgeTests(PortTestCase):
    def test_fixed_output_context_reads_counts_and_inputs(self) -> None:
        op = parse_shape_op(
            "def DynEngCounts(x):\n    return (input_count, output_count, len(x))\n",
            check_registry=False,
            ports=ports(FIXED1, FIXED1),
        )
        self.assertEqual(evaluate_shape_outputs(op, ((2, 3),)), ((1, 1, 2),))

    def test_zero_input_count_only_shape(self) -> None:
        op = parse_shape_op(
            "def DynEngZeroIn(*inputs):\n    return (input_count + 1, 3)\n",
            check_registry=False,
            ports=ports(DYN0, FIXED1),
        )
        self.assertEqual(evaluate_shape_outputs(op, ()), ((1, 3),))

    def test_empty_inputs_index_is_a_structured_index_error(self) -> None:
        for source in (
            "def DynEngEmptyIdx(*inputs):\n    return inputs[0]\n",
            "def DynEngEmptyNeg(*inputs):\n    return inputs[-1]\n",
        ):
            with self.subTest(source=source):
                op = parse_shape_op(
                    source, check_registry=False, ports=ports(DYN0, FIXED1)
                )
                error = self.eval_error(op, (), code="index")
                self.assertIsNotNone(error.line)
                self.assertIsNotNone(error.column)
                self.assertIn("输入形状序列", error.message)

    def test_empty_sum_is_zero_and_full_64_outputs_work(self) -> None:
        empty = parse_shape_op(
            "def DynEngEmptySum(*inputs):\n"
            "    return (sum(x[0] for x in inputs) + 1,)\n",
            check_registry=False,
            ports=ports(DYN0, FIXED1),
        )
        self.assertEqual(evaluate_shape_outputs(empty, ()), ((1,),))
        full = parse_shape_op(
            "def DynEngFull(x):\n    return [x for _ in range(output_count)]\n",
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        result = evaluate_shape_outputs(full, ((7,),), output_count=64)
        self.assertEqual(len(result), 64)

    def test_more_rejections_keep_the_whitelist_narrow(self) -> None:
        cases = (
            ("def DynEngIter(*inputs):\n    return (x for x in 3)\n", DYN_FIXED1),
            ("def DynEngList(*inputs):\n    return [x for x in 3]\n", DYN_DYN),
            ("def DynEngNest(*inputs):\n    return [[y for y in x] for x in inputs]\n", DYN_DYN),
            ("def DynEngNestIter(*inputs):\n    return [y for y in [x for x in inputs]]\n", DYN_DYN),
            ("def DynEngNestSum(*inputs):\n    return (sum(v for v in [x for x in inputs]),)\n", DYN_FIXED1),
            ("def DynEngSumShape(*inputs):\n    return (sum(x for x in inputs),)\n", DYN_FIXED1),
            ("def DynEngTarget(*inputs):\n    return [x for inputs in inputs]\n", DYN_DYN),
            ("def DynEngReserved(sum):\n    return [sum, sum]\n", FIXED1_DYN1),
            ("def DynEngCompare(*inputs):\n    return [(x if len(x) else (x,)) for x in inputs]\n", DYN_DYN),
        )
        for source, port_def in cases:
            with self.subTest(source=source):
                with self.assertRaises(ShapeOpError) as raised:
                    parse_shape_op(source, check_registry=False, ports=port_def)
                self.assertIn(
                    raised.exception.code, ("shape", "name", "unsupported")
                )


class StaticSecurityTests(PortTestCase):
    def test_new_module_never_uses_dynamic_execution_primitives(self) -> None:
        root = Path(__file__).parent.parent / "src" / "vari_ai"
        for filename in ("shape_ops.py", "dynamic_shapes.py"):
            source = (root / filename).read_text(encoding="utf-8")
            for forbidden in (
                "eval(", "exec(", "compile(", "subprocess", "importlib"
            ):
                self.assertNotIn(forbidden, source, filename)
        source = (root / "dynamic_shapes.py").read_text(encoding="utf-8")
        self.assertIn("ast", source)


class InstallAndInferenceTests(PortTestCase):
    def test_install_compares_ports_and_infers_all_outputs(self) -> None:
        source = "def DynEngInstalledPair(x):\n    return [x, x]\n"
        op = parse_shape_op(source, check_registry=False, ports=FIXED1_FIXED2)
        cls = install_shape_op(op)
        self.assertIs(install_shape_op(op), cls)
        self.assertIs(registered()["DynEngInstalledPair"], cls)
        self.assertEqual(installed_shape_ops()["DynEngInstalledPair"].ports, FIXED1_FIXED2)
        x, y, z = v("x", (2, 3)), v("y"), v("z")
        node = cls.from_dict(
            {"op": "DynEngInstalledPair", "inputs": ["x"], "outputs": ["y", "z"]},
            {"x": x, "y": y, "z": z},
        )
        node.infer()
        self.assertEqual((y.shape, z.shape), ((2, 3), (2, 3)))
        self.assertEqual(node.to_dict()["outputs"], ["y", "z"])
        self.assertNotIn("ports", node.to_dict())
        other = parse_shape_op(
            source,
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        with self.assertRaises(ShapeOpError) as raised:
            install_shape_op(other)
        self.assertEqual(raised.exception.code, "op-exists")
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(source, ports=FIXED1_FIXED2)
        self.assertEqual(raised.exception.code, "op-exists")

    def test_module_counts_are_checked_before_inference(self) -> None:
        op = parse_shape_op(
            "def DynEngInstalledTile(x):\n"
            "    return [x for _ in range(output_count)]\n",
            check_registry=False,
            ports=FIXED1_DYN1,
        )
        cls = install_shape_op(op)
        x = v("x", (4, 5))
        one, two = v("one"), v("two")
        node = cls.from_dict(
            {"op": "DynEngInstalledTile", "inputs": ["x"], "outputs": ["one", "two"]},
            {"x": x, "one": one, "two": two},
        )
        node.infer()
        self.assertEqual((one.shape, two.shape), ((4, 5), (4, 5)))
        with self.assertRaises(WireError):
            cls.from_dict(
                {"op": "DynEngInstalledTile", "inputs": [], "outputs": ["one", "two"]},
                {"x": x, "one": one, "two": two},
            )
        with self.assertRaises(WireError):
            cls.from_dict(
                {"op": "DynEngInstalledTile", "inputs": ["x"], "outputs": []},
                {"x": x, "one": one, "two": two},
            )

    def test_dynamic_match_inputs_module_and_param_output_module(self) -> None:
        source = "def DynEngInstalledMatch(*inputs):\n    return [x for x in inputs]\n"
        op = parse_shape_op(source, check_registry=False, ports=DYN_MATCH)
        cls = install_shape_op(op)
        a, b, ra, rb = v("a", (1,)), v("b", (2, 3)), v("ra"), v("rb")
        variables = {"a": a, "b": b, "ra": ra, "rb": rb}
        node = cls.from_dict(
            {"op": "DynEngInstalledMatch", "inputs": ["a", "b"], "outputs": ["ra", "rb"]},
            variables,
        )
        node.infer()
        self.assertEqual((ra.shape, rb.shape), ((1,), (2, 3)))
        with self.assertRaises(WireError):
            cls.from_dict(
                {"op": "DynEngInstalledMatch", "inputs": ["a", "b"], "outputs": ["ra"]},
                variables,
            )
        psource = "def DynEngInstalledRep(x):\n    return [x for _ in range(n)]\n"
        pop = parse_shape_op(
            psource,
            check_registry=False,
            param_defs={"n": {"type": "int", "min": 1}},
            ports=ports(FIXED1, {"mode": "param", "name": "n"}),
        )
        pcls = install_shape_op(pop)
        x = v("x", (7,))
        o1, o2, o3 = v("o1"), v("o2"), v("o3")
        pvars = {"x": x, "o1": o1, "o2": o2, "o3": o3}
        pnode = pcls.from_dict(
            {
                "op": "DynEngInstalledRep",
                "inputs": ["x"],
                "outputs": ["o1", "o2", "o3"],
                "params": {"n": 3},
            },
            pvars,
        )
        pnode.infer()
        self.assertEqual((o1.shape, o2.shape, o3.shape), ((7,), (7,), (7,)))
        with self.assertRaises(WireError):
            pcls.from_dict(
                {
                    "op": "DynEngInstalledRep",
                    "inputs": ["x"],
                    "outputs": ["o1", "o2"],
                    "params": {"n": 3},
                },
                pvars,
            )

    def test_zero_input_installed_module_infers(self) -> None:
        source = "def DynEngInstalledZero():\n    return (4, 8)\n"
        op = parse_shape_op(
            source,
            check_registry=False,
            ports=ports({"mode": "fixed", "count": 0}, FIXED1),
        )
        cls = install_shape_op(op)
        out = v("out")
        node = cls.from_dict(
            {"op": "DynEngInstalledZero", "inputs": [], "outputs": ["out"]},
            {"out": out},
        )
        node.infer()
        self.assertEqual(out.shape, (4, 8))
        with self.assertRaises(WireError):
            cls.from_dict(
                {"op": "DynEngInstalledZero", "inputs": [], "outputs": []},
                {"out": out},
            )

    def test_old_installed_class_still_requires_one_output(self) -> None:
        source = "def DynEngInstalledOld(x):\n    return x\n"
        op = parse_shape_op(source, check_registry=False)
        cls = install_shape_op(op)
        x, a, b = v("x", (2,)), v("a"), v("b")
        with self.assertRaises(WireError):
            cls((x,), (a, b))


if __name__ == "__main__":
    unittest.main()
