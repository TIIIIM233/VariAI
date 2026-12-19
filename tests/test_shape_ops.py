"""The restricted shape-function subset: parse, static check, evaluate, install.

The subset is deliberately not Python execution: only ast.parse plus a small
whitelist checker and data interpreter.  Every rejection carries a machine
code and, where the source is at fault, a 1-based line and column.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

from vari_ai.errors import ShapeError, WireError
from vari_ai.module import Module, registered
from vari_ai.shape_ops import (
    MAX_EVAL_STEPS,
    MAX_LOCALS,
    MAX_LOOP_LENGTH,
    ShapeOp,
    ShapeOpError,
    evaluate_shape_op,
    install_shape_op,
    installed_shape_ops,
    parse_shape_input,
    parse_shape_op,
)
from vari_ai.variable import Variable

SOURCE_ROOT = Path(__file__).parent.parent / "src" / "vari_ai"


def v(name: str, shape: tuple = ()) -> Variable:
    return Variable(name, "float32", shape)


ROWS = "def ShapeRowSum(x):\n    return x[:-1]\n"
TRANSPOSE = "def Transpose(x):\n    return (x[1], x[0])\n"
KEEP = "def Keep(x):\n    return x\n"
ADDDIM = "def AddDim(x):\n    return x + (1,)\n"
JOIN = "def JoinDims(x, y):\n    return x + y\n"


class ShapeOpTestCase(unittest.TestCase):
    def assertOpError(
        self,
        source: str,
        code: str,
        *,
        line: int | None = None,
        column: int | None = None,
    ) -> ShapeOpError:
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(source)
        error = raised.exception
        self.assertEqual(error.code, code, error.message)
        if line is not None:
            self.assertEqual(error.line, line, error.message)
        if column is not None:
            self.assertEqual(error.column, column, error.message)
        return error


class StaticSourceTests(unittest.TestCase):
    def test_interpreter_never_uses_dynamic_execution_primitives(self) -> None:
        source = (SOURCE_ROOT / "shape_ops.py").read_text(encoding="utf-8")
        for forbidden in ("eval(", "exec(", "compile(", "subprocess", "importlib"):
            self.assertNotIn(forbidden, source)
        # Only ast.parse is used to read source text.
        self.assertIn("ast.parse", source)


class ParsePositiveTests(ShapeOpTestCase):
    def test_row_sum_parses_to_name_params_and_source(self) -> None:
        op = parse_shape_op(ROWS)
        self.assertEqual(op, ShapeOp("ShapeRowSum", ("x",), ROWS))
        self.assertEqual(op.source, ROWS)

    def test_documented_examples_all_parse(self) -> None:
        self.assertEqual(parse_shape_op(TRANSPOSE).params, ("x",))
        self.assertEqual(parse_shape_op(KEEP).params, ("x",))
        self.assertEqual(parse_shape_op(ADDDIM).params, ("x",))
        self.assertEqual(parse_shape_op(JOIN).params, ("x", "y"))

    def test_negative_index_and_slice_and_empty_tuple_are_allowed(self) -> None:
        parse_shape_op("def Last(x):\n    return (x[-1],)\n")
        parse_shape_op("def Head(x):\n    return x[:1]\n")
        parse_shape_op("def Tail(x):\n    return x[1:]\n")
        parse_shape_op("def Copy(x):\n    return x[:]\n")
        parse_shape_op("def Scalar(x):\n    return ()\n")
        parse_shape_op("def Single(x):\n    return (1,)\n")

    def test_single_line_definition_is_valid(self) -> None:
        op = parse_shape_op("def KeepOne(x): return x")
        self.assertEqual(op.params, ("x",))


class ParseRejectTests(ShapeOpTestCase):
    def test_unsupported_statements_and_nodes(self) -> None:
        cases = [
            ("import os\ndef Bad(x):\n    return x\n", "unsupported", 1, 1),
            ("class C:\n    pass\n", "unsupported", 1, 1),
            ("def Bad(x):\n    import os\n    return x\n", "unsupported", 2, 5),
            ("def Bad(x):\n    while len(x):\n        return x\n    return x\n", "unsupported", 2, 5),
            ("def Bad(x):\n    for i in x:\n        pass\n    return x\n", "unsupported", 3, 9),
            ("def Bad(x):\n    if x:\n        return x\n    return x\n", "shape", 2, 8),
            ("def Bad(x):\n    return len(x)\n", "shape", 2, 12),
            ("def Bad(x):\n    return x.shape\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return lambda: x\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return 'x'\n", "unsupported", 2, 12),
            ("def Bad(x):\n    pass\n", "unsupported", 2, 5),
            ("def Bad(x):\n    x\n", "unsupported", 2, 5),
            ("def Bad(x):\n    return [x]\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return x[::2]\n", "unsupported", 2, 16),
            ("def Bad(x):\n    return x[+1]\n", "unsupported", 2, 14),
            ("def Bad(x):\n    return x if x else x\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return (x,)\n", "shape", 2, 13),
            ("def Bad(x):\n    return {x: 1}\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return x and y\n", "shape", 2, 12),
            ("def Bad(x):\n    return y\n", "name", 2, 12),
        ]
        for source, code, line, column in cases:
            with self.subTest(source=source):
                self.assertOpError(source, code, line=line, column=column)

    def test_static_shape_type_errors_are_rejected_before_registration(self) -> None:
        cases = [
            ("def Bad(x):\n    return x + 1\n", "shape", 2, 12),
            ("def Bad(x):\n    return 1 + x\n", "shape", 2, 12),
            ("def Bad(x):\n    return x * 2\n", "shape", 2, 12),
            ("def Bad(x):\n    return x[0] + (1,)\n", "shape", 2, 12),
            ("def Bad(x):\n    return 1\n", "shape", 2, 12),
            ("def Bad(x):\n    return ((1,),)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (-1,)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (0,)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (x[:1],)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (x + (1,),)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (x,)\n", "shape", 2, 13),
            ("def Bad(x):\n    return x[0][0]\n", "index", 2, 12),
            ("def Bad(x):\n    return (True,)\n", "unsupported", 2, 13),
        ]
        for source, code, line, column in cases:
            with self.subTest(source=source):
                self.assertOpError(source, code, line=line, column=column)

    def test_return_must_be_a_shape(self) -> None:
        self.assertOpError("def Bad(x):\n    return\n", "shape", line=2, column=5)
        self.assertOpError("def Bad(x):\n    return x[0]\n", "shape", line=2, column=12)

    def test_name_and_parameter_errors(self) -> None:
        self.assertOpError("def _Bad(x):\n    return x\n", "name", line=1, column=1)
        self.assertOpError("def " + "A" * 33 + "(x):\n    return x\n", "name", line=1, column=1)
        self.assertOpError("def 算子(x):\n    return x\n", "name", line=1, column=1)
        self.assertOpError("def Bad(x, x):\n    return x\n", "name", line=1, column=12)
        self.assertOpError("def Zero():\n    return ()\n", "arity", line=1, column=1)
        self.assertOpError(
            "def Many(a, b, c, d, e, f, g, h, i):\n    return a\n",
            "limit", line=1, column=1,
        )

    def test_function_signature_restrictions(self) -> None:
        self.assertOpError("@deco\ndef Bad(x):\n    return x\n", "unsupported", line=1, column=2)
        self.assertOpError("def Bad(x=1):\n    return x\n", "unsupported", line=1, column=1)
        self.assertOpError("def Bad(x: int):\n    return x\n", "unsupported", line=1, column=1)
        self.assertOpError("def Bad(*x):\n    return x\n", "unsupported", line=1, column=1)
        self.assertOpError("def Bad(**x):\n    return x\n", "unsupported", line=1, column=1)
        self.assertOpError("def Bad(x, /):\n    return x\n", "unsupported", line=1, column=1)
        self.assertOpError(
            "def One(x):\n    return x\n\ndef Two(x):\n    return x\n",
            "unsupported", line=4, column=1,
        )
        self.assertOpError(
            "def Bad(x):\n    return x\n    return x\n", "unsupported", line=3, column=5,
        )

    def test_pep695_type_parameters_are_rejected(self) -> None:
        if sys.version_info < (3, 12):
            # Old Pythons reject the syntax before the subset checker sees it.
            self.assertOpError("def Generic[T](x):\n    return x\n", "syntax", line=1)
            return
        cases = [
            ("def Generic[T](x):\n    return x\n", 1, 13),
            ("def Generic[T: int](x):\n    return x\n", 1, 13),
            ("def Pair[T, U](x, y):\n    return x + y\n", 1, 10),
            ("def Generic[T](x):\n    return x[:-1]\n", 1, 13),
        ]
        for source, line, column in cases:
            with self.subTest(source=source):
                self.assertOpError(source, "unsupported", line=line, column=column)

    def test_syntax_errors_have_a_location(self) -> None:
        self.assertOpError("", "syntax", line=1, column=1)
        error = self.assertOpError("def Bad(x)\n    return x\n", "syntax", line=1)
        self.assertEqual(error.line, 1)
        self.assertGreaterEqual(error.column or 0, 1)

    def test_unknown_existing_names_are_rejected_as_op_exists(self) -> None:
        error = self.assertOpError("def add(x):\n    return x\n", "op-exists", line=1, column=1)
        self.assertIn("add", error.message)
        self.assertIn("已存在", error.message)

    def test_literal_limits(self) -> None:
        self.assertOpError("def Bad(x):\n    return (1000001,)\n", "limit", line=2, column=13)
        self.assertOpError(
            "def Bad(x):\n    return (x[1000001],)\n", "limit", line=2, column=15,
        )
        self.assertOpError(
            "def Big(x):\n    return (" + ", ".join(["1"] * 65) + ")\n",
            "limit", line=2, column=12,
        )
        # Exactly 64 items is still inside the limit and evaluates.
        op = parse_shape_op("def Big(x):\n    return (" + ", ".join(["1"] * 64) + ")\n")
        self.assertEqual(len(evaluate_shape_op(op, (("B",),))), 64)

    def test_source_size_limits(self) -> None:
        self.assertOpError("# " + "a" * 4100 + "\n", "limit", line=1, column=4097)
        self.assertOpError(
            "def Big(x):\n" + "\n" * 120 + "    return x\n", "limit", line=121, column=1,
        )
        # 257 operands exceed the 1024-node AST budget; the old 120-fold
        # concatenation (483 nodes) is valid again and is covered in
        # test_shape_ast_budget.py.
        source = "def Big(x):\n    return " + " + ".join(["x"] * 257) + "\n"
        error = self.assertOpError(source, "limit")
        self.assertEqual(error.line, 2)


class EvaluateTests(ShapeOpTestCase):
    def eval(self, source: str, *inputs: tuple) -> tuple:
        return evaluate_shape_op(parse_shape_op(source), inputs)

    def test_documented_shape_functions(self) -> None:
        self.assertEqual(self.eval(ROWS, ("B", "N")), ("B",))
        self.assertEqual(self.eval(TRANSPOSE, ("N", "B")), ("B", "N"))
        self.assertEqual(self.eval(KEEP, ("B", "N")), ("B", "N"))
        self.assertEqual(self.eval(ADDDIM, ("B", "N")), ("B", "N", 1))
        self.assertEqual(self.eval(JOIN, ("B", "N"), ("M",)), ("B", "N", "M"))

    def test_negative_indices_slices_and_literals(self) -> None:
        self.assertEqual(self.eval("def Last(x):\n    return (x[-1],)\n", ("B", "N", "C")), ("C",))
        self.assertEqual(self.eval("def Head(x):\n    return x[:1]\n", ("B", "N")), ("B",))
        self.assertEqual(self.eval("def Tail(x):\n    return x[1:]\n", ("B", "N")), ("N",))
        self.assertEqual(self.eval("def Inner(x):\n    return (x[1:2][0],)\n", ("B", "N", "C")), ("N",))
        self.assertEqual(self.eval("def Empty(x):\n    return ()\n", ("B", "N")), ())
        self.assertEqual(self.eval("def Swap(x):\n    return (x[1], x[0], 4)\n", ("B", "N")), ("N", "B", 4))
        self.assertEqual(self.eval("def Cut(x):\n    return x[:-1] + (2,)\n", ("B", "N", "C")), ("B", "N", 2))
        self.assertEqual(self.eval("def Out(x):\n    return x[3:]\n", ("B", "N")), ())

    def test_index_and_scalar_errors_locate_the_subscript(self) -> None:
        with self.assertRaises(ShapeOpError) as raised:
            self.eval("def Take(x):\n    return (x[2],)\n", ("B", "N"))
        error = raised.exception
        self.assertEqual((error.code, error.line, error.column), ("index", 2, 13))
        self.assertIn("越界", error.message)
        with self.assertRaises(ShapeOpError) as raised:
            self.eval("def Neg(x):\n    return (x[-3],)\n", ("B", "N"))
        self.assertEqual(raised.exception.code, "index")
        with self.assertRaises(ShapeOpError) as raised:
            self.eval("def First(x):\n    return (x[0],)\n", ())
        self.assertEqual(raised.exception.code, "index")
        self.assertIn("0 维", raised.exception.message)

    def test_input_arity_and_rank_are_checked(self) -> None:
        with self.assertRaises(ShapeOpError) as raised:
            self.eval(ROWS, ("B", "N"), ("B",))
        self.assertEqual(raised.exception.code, "arity")
        self.assertEqual(raised.exception.path, "输入")
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(parse_shape_op(ROWS), ())
        self.assertEqual(raised.exception.code, "arity")
        with self.assertRaises(ShapeOpError) as raised:
            self.eval(KEEP, tuple(range(65)))
        self.assertEqual(raised.exception.code, "limit")
        self.assertEqual(raised.exception.path, "输入 1")

    def test_output_over_64_or_invalid_dimensions_are_rejected(self) -> None:
        with self.assertRaises(ShapeOpError) as raised:
            self.eval("def Grow(x):\n    return x + x\n", tuple(range(33)))
        self.assertEqual(raised.exception.code, "limit")
        self.assertEqual((raised.exception.line, raised.exception.column), (2, 12))
        with self.assertRaises(ShapeOpError) as raised:
            self.eval(KEEP, ("1 +",))
        error = raised.exception
        self.assertEqual(error.code, "shape")
        self.assertEqual((error.line, error.column), (2, 12))
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(parse_shape_op(KEEP), (["B"],))
        self.assertEqual(raised.exception.code, "shape")

    def test_hand_built_mismatched_op_is_rejected(self) -> None:
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(ShapeOp("Other", ("x",), KEEP), (("B",),))
        self.assertEqual(raised.exception.code, "shape")


FLATTEN = (
    "def Flatten(x):\n"
    "    if len(x) <= 2:\n"
    "        return x\n"
    "    size = 1\n"
    "    for dim in x[1:]:\n"
    "        size *= dim\n"
    "    return (x[0], size)\n"
)
ADD_ONE = (
    "def AddOne(x):\n"
    "    first = x[0]\n"
    "    first += 1\n"
    "    return (first, x[1])\n"
)
GROW = (
    "def Grow(x):\n"
    "    y = x\n"
    "    y += (1,)\n"
    "    return y\n"
)
ARITH = (
    "def Arith(x):\n"
    "    return (x[0] * 2, x[0] // 2, x[0] % 4, x[0] - 1)\n"
)
RANK = (
    "def Rank(x):\n"
    "    if len(x) == 0:\n"
    "        return ()\n"
    "    elif len(x) == 1:\n"
    "        return (x[0], 1)\n"
    "    elif len(x) == 2:\n"
    "        return x\n"
    "    else:\n"
    "        return (x[0],)\n"
)
TOTAL = (
    "def Total(x):\n"
    "    size = 1\n"
    "    for i in range(len(x)):\n"
    "        size *= x[i]\n"
    "    return (size,)\n"
)
BUCKET = (
    "def Bucket(x):\n"
    "    bucket = max(1, min(len(x), 3))\n"
    "    if bucket == 1:\n"
    "        return (1,)\n"
    "    return (bucket,)\n"
)
PICK = (
    "def Pick(x, y):\n"
    "    if x[0] == y[0]:\n"
    "        return x\n"
    "    return y\n"
)


class ControlFlowEvaluateTests(ShapeOpTestCase):
    def eval(self, source: str, *inputs: tuple) -> tuple:
        return evaluate_shape_op(parse_shape_op(source, check_registry=False), inputs)

    def assertCondition(
        self, source: str, inputs: tuple, *, line: int, column: int
    ) -> ShapeOpError:
        op = parse_shape_op(source)
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(op, inputs)
        error = raised.exception
        self.assertEqual(error.code, "condition", error.message)
        self.assertEqual((error.line, error.column), (line, column), error.message)
        self.assertIn("无法证明", error.message)
        return error

    def test_flatten_multiline_example_parses_and_evaluates(self) -> None:
        op = parse_shape_op(FLATTEN, check_registry=False)
        self.assertEqual(op.name, "Flatten")
        self.assertEqual(op.params, ("x",))
        self.assertEqual(self.eval(FLATTEN, ("B", "N", "M")), ("B", "M * N"))
        self.assertEqual(self.eval(FLATTEN, (2, 3, 4)), (2, 12))
        self.assertEqual(self.eval(FLATTEN, ("B", "N")), ("B", "N"))
        self.assertEqual(self.eval(FLATTEN, ("B",)), ("B",))

    def test_flatten_install_infers_symbolic_output(self) -> None:
        op = parse_shape_op(FLATTEN, check_registry=False)
        cls = install_shape_op(op)
        x, out = v("x", ("B", "N", "M")), v("out")
        node = cls((x,), (out,))
        node.infer()
        self.assertEqual(out.shape, ("B", "M * N"))
        self.assertEqual(
            node.to_dict(), {"op": "Flatten", "inputs": ["x"], "outputs": ["out"]}
        )
        self.assertEqual(installed_shape_ops()["Flatten"], op)

    def test_locals_assignment_augassign_and_dimension_arithmetic(self) -> None:
        self.assertEqual(self.eval(ADD_ONE, ("B", "N")), ("B + 1", "N"))
        self.assertEqual(self.eval(ADD_ONE, (2, 3)), (3, 3))
        self.assertEqual(self.eval(GROW, ("B", "N")), ("B", "N", 1))
        self.assertEqual(self.eval(GROW, (2, 3)), (2, 3, 1))
        self.assertEqual(
            self.eval(ARITH, ("B",)), ("2 * B", "B // 2", "B % 4", "B - 1")
        )
        self.assertEqual(self.eval(ARITH, (5,)), (10, 2, 1, 4))

    def test_if_elif_else_and_early_return_cover_rank_branches(self) -> None:
        self.assertEqual(self.eval(RANK, ()), ())
        self.assertEqual(self.eval(RANK, ("B",)), ("B", 1))
        self.assertEqual(self.eval(RANK, ("B", "N")), ("B", "N"))
        self.assertEqual(self.eval(RANK, ("B", "N", "M")), ("B",))

    def test_for_over_range_len_and_sliced_shape_are_bounded(self) -> None:
        self.assertEqual(self.eval(TOTAL, ("N", "M")), ("M * N",))
        self.assertEqual(self.eval(TOTAL, (2, 3)), (6,))
        self.assertEqual(self.eval(TOTAL, ("B",)), ("B",))
        self.assertEqual(self.eval(TOTAL, ()), (1,))

    def test_len_range_min_max_and_boolean_conditions(self) -> None:
        self.assertEqual(self.eval(BUCKET, ()), (1,))
        self.assertEqual(self.eval(BUCKET, ("B",)), (1,))
        self.assertEqual(self.eval(BUCKET, ("B", "N")), (2,))
        self.assertEqual(self.eval(BUCKET, ("B", "N", "M")), (3,))
        self.assertEqual(self.eval(BUCKET, ("B", "N", "M", "K")), (3,))
        guarded = (
            "def Guarded(x):\n"
            "    if len(x) >= 1 and len(x) <= 2:\n"
            "        return (1,)\n"
            "    if len(x) == 0 or len(x) == 3:\n"
            "        return (2,)\n"
            "    return (3,)\n"
        )
        self.assertEqual(self.eval(guarded, ()), (2,))
        self.assertEqual(self.eval(guarded, ("B",)), (1,))
        self.assertEqual(self.eval(guarded, ("B", "N")), (1,))
        self.assertEqual(self.eval(guarded, ("B", "N", "M")), (2,))
        self.assertEqual(self.eval(guarded, ("B", "N", "M", "K")), (3,))
        negated = (
            "def Flag(x):\n"
            "    if not (len(x) >= 2):\n"
            "        return (1,)\n"
            "    return (2,)\n"
        )
        self.assertEqual(self.eval(negated, ("B",)), (1,))
        self.assertEqual(self.eval(negated, ("B", "N")), (2,))

    def test_symbolic_conditions_require_proof_and_never_compare_strings(self) -> None:
        self.assertEqual(self.eval(PICK, ("B",), ("B",)), ("B",))
        self.assertEqual(self.eval(PICK, ("B", "N"), ("B", "M")), ("B", "N"))
        self.assertEqual(self.eval(PICK, (2,), (3,)), (3,))
        self.assertEqual(self.eval(PICK, (2, 3), (2, 4)), (2, 3))
        self.assertCondition(PICK, (("B",), ("N",)), line=2, column=8)
        self.assertCondition(PICK, (("B",), (2,)), line=2, column=8)
        small = (
            "def Small(x):\n"
            "    if x[0] < 3:\n"
            "        return (1,)\n"
            "    return (2,)\n"
        )
        self.assertEqual(self.eval(small, (2,)), (1,))
        self.assertEqual(self.eval(small, (3,)), (2,))
        self.assertEqual(self.eval(small, (4,)), (2,))
        self.assertCondition(small, (("B",),), line=2, column=8)
        eq_expr = (
            "def EqExpr(x):\n"
            "    if x[0] * 2 == x[1]:\n"
            "        return (1,)\n"
            "    return (2,)\n"
        )
        self.assertEqual(self.eval(eq_expr, ("N", "2 * N")), (1,))
        self.assertEqual(self.eval(eq_expr, (2, 4)), (1,))
        self.assertEqual(self.eval(eq_expr, (2, 5)), (2,))
        self.assertCondition(eq_expr, (("N", "M"),), line=2, column=8)
        diff = (
            "def Diff(x, y):\n"
            "    if x[0] != y[0]:\n"
            "        return (1,)\n"
            "    return (2,)\n"
        )
        self.assertEqual(self.eval(diff, (2,), (3,)), (1,))
        self.assertEqual(self.eval(diff, (2,), (2,)), (2,))
        self.assertEqual(self.eval(diff, ("N",), ("N",)), (2,))
        self.assertCondition(diff, (("B",), ("N",)), line=2, column=8)
        min_pick = (
            "def MinPick(x, y):\n"
            "    return (min(x[0], y[0]),)\n"
        )
        self.assertEqual(self.eval(min_pick, (3,), (5,)), (3,))
        self.assertEqual(self.eval(min_pick, (5,), (3,)), (3,))
        self.assertCondition(min_pick, (("B",), ("N",)), line=2, column=13)
        self.assertCondition(min_pick, (("B",), (2,)), line=2, column=13)
        max_pick = (
            "def MaxPick(x, y):\n"
            "    return (max(x[0], y[0]),)\n"
        )
        self.assertEqual(self.eval(max_pick, (3,), (5,)), (5,))
        self.assertEqual(self.eval(max_pick, (5,), (3,)), (5,))
        self.assertCondition(max_pick, (("B",), ("N",)), line=2, column=13)

    def test_short_circuit_only_skips_on_a_proven_left_operand(self) -> None:
        short = (
            "def PickShort(x):\n"
            "    if len(x) >= 1 and x[0] == 4:\n"
            "        return (1,)\n"
            "    if len(x) > 3 or not (len(x) == 5):\n"
            "        return (2,)\n"
            "    return (x[0],)\n"
        )
        self.assertEqual(self.eval(short, (4,)), (1,))
        self.assertEqual(self.eval(short, (5,)), (2,))
        self.assertEqual(self.eval(short, (2, 3, 4, 5)), (2,))
        self.assertEqual(self.eval(short, ()), (2,))
        self.assertEqual(self.eval(short, (7,)), (2,))
        self.assertCondition(short, (("B",),), line=2, column=24)
        guard = (
            "def GuardAnd(x, y):\n"
            "    if x[0] == y[0] and len(x) == 2:\n"
            "        return (1,)\n"
            "    return (2,)\n"
        )
        self.assertEqual(self.eval(guard, (2, 3), (2, 4)), (1,))
        self.assertEqual(self.eval(guard, (2,), (2,)), (2,))
        self.assertEqual(self.eval(guard, ("B",), ("B",)), (2,))
        self.assertCondition(guard, (("B",), ("N",)), line=2, column=8)

    def test_for_over_shape_and_three_argument_range(self) -> None:
        every = (
            "def EveryOther(x):\n"
            "    size = 1\n"
            "    for i in range(1, len(x), 2):\n"
            "        size *= x[i]\n"
            "    return (size,)\n"
        )
        self.assertEqual(self.eval(every, (2, 3, 4, 5)), (15,))
        self.assertEqual(self.eval(every, (2, 3, 4)), (3,))
        self.assertEqual(self.eval(every, (2,)), (1,))
        product = (
            "def Product(x):\n"
            "    size = 1\n"
            "    for dim in x:\n"
            "        size *= dim\n"
            "    return (size,)\n"
        )
        self.assertEqual(self.eval(product, (2, 3, 4)), (24,))
        self.assertEqual(self.eval(product, ("N", "M")), ("M * N",))
        self.assertEqual(self.eval(product, ()), (1,))

    def test_both_branch_locals_merge_and_loop_assignments_persist(self) -> None:
        capped = (
            "def MaybeCap(x):\n"
            "    if len(x) > 2:\n"
            "        last = x[2]\n"
            "    else:\n"
            "        last = 1\n"
            "    return (last,)\n"
        )
        self.assertEqual(self.eval(capped, (2, 3, 4)), (4,))
        self.assertEqual(self.eval(capped, (2, 3)), (1,))
        self.assertEqual(self.eval(capped, ("B", "N", "M")), ("M",))
        counted = (
            "def CountNonOne(x):\n"
            "    count = 0\n"
            "    for dim in x:\n"
            "        if dim > 1:\n"
            "            count += 1\n"
            "    return (count,)\n"
        )
        self.assertEqual(self.eval(counted, (1, 3, 1, 5)), (2,))
        self.assertEqual(self.eval(counted, (1, 1)), (0,))
        self.assertEqual(self.eval(counted, ()), (0,))

    def test_legal_accumulators_and_fresh_loop_variables_still_work(self) -> None:
        summed = (
            "def SumDims(x):\n"
            "    total = 0\n"
            "    for dim in x:\n"
            "        total += dim\n"
            "    return (total,)\n"
        )
        self.assertEqual(self.eval(summed, ("B", "N")), ("B + N",))
        self.assertEqual(self.eval(summed, (2, 3)), (5,))
        self.assertEqual(self.eval(summed, ()), (0,))
        nested = (
            "def NestCount(x):\n"
            "    count = 0\n"
            "    for i in range(len(x)):\n"
            "        for j in range(2):\n"
            "            count += 1\n"
            "    return (count,)\n"
        )
        self.assertEqual(self.eval(nested, ("B", "N", "M")), (6,))
        self.assertEqual(self.eval(nested, ()), (0,))
        # After the loop the loop variable is out of scope, but the same name
        # may still be introduced again by an ordinary assignment.
        reused = (
            "def ReuseAfterLoop(x):\n"
            "    for dim in x:\n"
            "        last = dim\n"
            "    dim = x[0]\n"
            "    return (dim,)\n"
        )
        self.assertEqual(self.eval(reused, ("B", "N")), ("B",))
        self.assertEqual(self.eval(reused, (3, 4)), (3,))


class ControlFlowStaticTests(ShapeOpTestCase):
    def test_all_branches_and_loop_paths_are_statically_validated(self) -> None:
        cases = [
            (
                "def Bad(x):\n    if True:\n        return x\n    else:\n        return foo(x)\n",
                "unsupported", 5, 16,
            ),
            (
                "def Bad(x):\n    if len(x) > 1:\n        return x\n",
                "shape", 2, 5,
            ),
            (
                "def Bad(x):\n    if len(x) > 1:\n        return x\n    else:\n        size = 1\n",
                "shape", 2, 5,
            ),
            (
                "def Bad(x):\n    for d in x:\n        size = d\n    return (d,)\n",
                "name", 4, 13,
            ),
            (
                "def Bad(x):\n    for d in x:\n        size = d\n    return (size,)\n",
                "name", 4, 13,
            ),
            (
                "def Bad(x):\n    if len(x) > 1:\n        y = x\n    return y\n",
                "name", 4, 12,
            ),
            (
                "def Bad(x):\n    y = y + 1\n    return x\n",
                "name", 2, 9,
            ),
            (
                "def Bad(x):\n    return (x[x[0]],)\n",
                "index", 2, 15,
            ),
            (
                "def Bad(x):\n    return x[:x[0]]\n",
                "index", 2, 15,
            ),
            (
                "def Bad(x):\n    for i in range(x[0]):\n        size = i\n    return (1,)\n",
                "index", 2, 20,
            ),
            (
                "def Bad(x):\n    x = x\n    return x\n",
                "unsupported", 2, 5,
            ),
            (
                "def Bad(x, y):\n    x += y\n    return x\n",
                "unsupported", 2, 5,
            ),
            (
                "def Bad(x, y):\n    x -= y\n    return x\n",
                "unsupported", 2, 5,
            ),
            (
                "def Bad(x):\n    y, z = x[0], x[0]\n    return x\n",
                "unsupported", 2, 5,
            ),
            (
                "def Bad(x):\n    x[0] = 1\n    return x\n",
                "unsupported", 2, 5,
            ),
            (
                "def Bad(x):\n    y = range(3)\n    return x\n",
                "unsupported", 2, 9,
            ),
            (
                "def Bad(x):\n    return foo(x)\n",
                "unsupported", 2, 12,
            ),
            (
                "def Bad(x):\n    for a, b in x:\n        return x\n    return x\n",
                "unsupported", 2, 9,
            ),
            (
                "def Bad(x):\n    for d in x:\n        break\n    return x\n",
                "unsupported", 3, 9,
            ),
            (
                "def Bad(x):\n    for d in x:\n        continue\n    return x\n",
                "unsupported", 3, 9,
            ),
            (
                "def Bad(x):\n    for d in x:\n        return x\n    else:\n        return x\n",
                "unsupported", 2, 5,
            ),
            (
                "def Bad(x):\n    if 1 < len(x) < 3:\n        return x\n    return x\n",
                "unsupported", 2, 8,
            ),
            (
                "def Bad(x):\n    if len(x):\n        return x\n    return x\n",
                "shape", 2, 8,
            ),
            (
                "def Bad(x):\n    for i in range(1, 5, 0):\n        size = i\n    return (1,)\n",
                "shape", 2, 26,
            ),
            (
                "def Bad(x):\n    for i in range(1, 2, 3, 4):\n        size = i\n    return (1,)\n",
                "arity", 2, 14,
            ),
            (
                "def Bad(x):\n    if True:\n        return x\n    else:\n        return x\n    return x\n",
                "unsupported", 6, 5,
            ),
        ]
        for source, code, line, column in cases:
            with self.subTest(source=source):
                self.assertOpError(source, code, line=line, column=column)

    def test_loop_variables_must_not_shadow_an_existing_local(self) -> None:
        cases = [
            # The reported case: y = 1 outside, an inner loop reuses y, then
            # return (y,) used to pass static checks and raise KeyError.
            (
                "def Bad(x):\n"
                "    y = 1\n"
                "    for i in range(2):\n"
                "        for y in x[1:]:\n"
                "            z = y\n"
                "    return (y,)\n",
                4, 13, "y",
            ),
            # An inner loop may not reuse the outer loop's variable.
            (
                "def Bad(x):\n"
                "    for y in x:\n"
                "        for y in x:\n"
                "            z = y\n"
                "    return x\n",
                3, 13, "y",
            ),
            # Two consecutive loops may not share one loop variable name.
            (
                "def Bad(x):\n"
                "    for y in x:\n"
                "        z = y\n"
                "    for y in x:\n"
                "        z = y\n"
                "    return x\n",
                4, 9, "y",
            ),
            # The empty-loop form is still a shadowing declaration.
            (
                "def Bad(x):\n"
                "    y = 1\n"
                "    for y in range(0):\n"
                "        z = y\n"
                "    return (y,)\n",
                3, 9, "y",
            ),
            # A local assigned only in a branch that is never taken still owns
            # the name: all branches are statically checked.
            (
                "def Bad(x):\n"
                "    if False:\n"
                "        y = 1\n"
                "    for y in x:\n"
                "        z = y\n"
                "    return x\n",
                4, 9, "y",
            ),
            # A branch that may not be taken at runtime behaves the same way.
            (
                "def Bad(x):\n"
                "    if len(x) > 5:\n"
                "        y = 1\n"
                "    for y in x:\n"
                "        z = y\n"
                "    return x\n",
                4, 9, "y",
            ),
            # Sibling branches share the function-level local namespace.
            (
                "def Bad(x):\n"
                "    if len(x) > 1:\n"
                "        for y in x:\n"
                "            z = y\n"
                "    else:\n"
                "        for y in x:\n"
                "            z = y\n"
                "    return x\n",
                6, 13, "y",
            ),
        ]
        for source, line, column, name in cases:
            with self.subTest(source=source):
                error = self.assertOpError(source, "name", line=line, column=column)
                self.assertIn("循环变量", error.message)
                self.assertIn("已有局部名", error.message)
                self.assertIn(name, error.message)

    def test_evaluation_and_size_limits_are_located(self) -> None:
        self.assertEqual(MAX_EVAL_STEPS, 10_000)
        self.assertEqual(MAX_LOOP_LENGTH, 64)
        self.assertEqual(MAX_LOCALS, 16)
        eval = lambda source, *inputs: evaluate_shape_op(
            parse_shape_op(source, check_registry=False), inputs
        )
        range_65 = (
            "def Bad(x):\n"
            "    total = 0\n"
            "    for i in range(65):\n"
            "        total += 1\n"
            "    return (total,)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(range_65, ("B",))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (3, 5), error.message)
        self.assertIn("64", error.message)
        range_len = (
            "def Bad(x):\n"
            "    total = 0\n"
            "    for i in range(len(x) * 100):\n"
            "        total += 1\n"
            "    return (total,)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(range_len, ("B", "N", "M"))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (3, 5), error.message)
        nested = (
            "def Bad(x):\n"
            "    total = 0\n"
            "    for i in range(64):\n"
            "        for j in range(64):\n"
            "            total += 1\n"
            "    return (total,)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(nested, ("B",))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertIsNotNone(error.line, error.message)
        self.assertIsNotNone(error.column, error.message)
        self.assertIn("步数", error.message)
        big = (
            "def Bad(x):\n"
            "    size = 1000000\n"
            "    size *= 1000000\n"
            "    return (x[0], size)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(big, ("B",))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (3, 5), error.message)
        overflow = (
            "def Bad(x):\n"
            "    size = 1000000\n"
            "    size += 1\n"
            "    return (size,)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(overflow, ("B",))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (3, 5), error.message)
        growing = (
            "def Bad(x):\n"
            "    size = x[0]\n"
            "    for d in x[1:]:\n"
            "        size *= size\n"
            "    return (size,)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(growing, tuple(f"B{i}" for i in range(12)))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (4, 9), error.message)
        lines = ["def ManyLocals(x):"] + [
            f"    v{i} = 1" for i in range(1, 18)
        ] + ["    return x"]
        error = self.assertOpError("\n".join(lines) + "\n", "limit", line=18, column=5)
        self.assertIn(str(MAX_LOCALS), error.message)
        allowed = ["def ManyLocals(x):"] + [
            f"    v{i} = 1" for i in range(1, 17)
        ] + ["    return x"]
        parse_shape_op("\n".join(allowed) + "\n")
        out_of_range = (
            "def Bad(x):\n"
            "    for i in range(1, 5):\n"
            "        return (x[i],)\n"
            "    return x\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(out_of_range, ("B",))
        error = raised.exception
        self.assertEqual(error.code, "index", error.message)
        self.assertEqual((error.line, error.column), (3, 17), error.message)
        self.assertIn("越界", error.message)
        div_zero = (
            "def Bad(x):\n"
            "    return (x[0] // 0,)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(div_zero, ("B",))
        error = raised.exception
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (2, 13), error.message)
        self.assertIn("零", error.message)
        mod_zero = (
            "def Bad(x):\n"
            "    return (x[0] % 0,)\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            eval(mod_zero, ("B",))
        error = raised.exception
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (2, 13), error.message)
        self.assertIn("零", error.message)


class ShapeInputTests(ShapeOpTestCase):
    def test_valid_input_shapes(self) -> None:
        self.assertEqual(parse_shape_input(""), ())
        self.assertEqual(parse_shape_input("   "), ())
        self.assertEqual(parse_shape_input("B, N"), ("B", "N"))
        self.assertEqual(parse_shape_input("2, 3"), (2, 3))
        self.assertEqual(parse_shape_input("N + 1, 2"), ("N + 1", 2))
        self.assertEqual(parse_shape_input("broadcast(B, M)"), ("broadcast(B, M)",))

    def test_invalid_input_shapes(self) -> None:
        for text in ("B,", "B,,N", "-1", "B +", "B N"):
            with self.subTest(text=text):
                with self.assertRaises(ShapeOpError) as raised:
                    parse_shape_input(text)
                self.assertEqual(raised.exception.code, "input")
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_input(", ".join(["B"] * 65))
        self.assertEqual(raised.exception.code, "input")
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_input(None)  # type: ignore[arg-type]
        self.assertEqual(raised.exception.code, "input")


class InstallTests(ShapeOpTestCase):
    def test_installed_op_is_a_module_with_no_config_fields(self) -> None:
        op = parse_shape_op("def ShapeInstalledRowSum(x):\n    return x[:-1]\n")
        cls = install_shape_op(op)
        self.assertIs(registered()["ShapeInstalledRowSum"], cls)
        self.assertEqual(cls.name, "ShapeInstalledRowSum")
        self.assertEqual(cls.__module__, "vari_ai.shape_ops")
        self.assertEqual(installed_shape_ops()["ShapeInstalledRowSum"], op)
        x, out = v("x", ("B", "N")), v("out")
        node = cls((x,), (out,))
        node.infer()
        self.assertEqual(out.shape, ("B",))
        self.assertEqual(node.expression, "out = ShapeInstalledRowSum(x)")
        self.assertEqual(
            node.to_dict(),
            {"op": "ShapeInstalledRowSum", "inputs": ["x"], "outputs": ["out"]},
        )

    def test_installed_op_round_trips_through_from_dict(self) -> None:
        op = parse_shape_op("def ShapeInstalledJoin(x, y):\n    return x + y\n")
        cls = install_shape_op(op)
        x, y, out = v("x", ("B",)), v("y", ("N",)), v("out")
        node = Module.from_dict(
            {"op": "ShapeInstalledJoin", "inputs": ["x", "y"], "outputs": ["out"]},
            {"x": x, "y": y, "out": out},
        )
        self.assertIsInstance(node, cls)
        node.infer()
        self.assertEqual(out.shape, ("B", "N"))

    def test_port_counts_are_enforced(self) -> None:
        op = parse_shape_op("def ShapeInstalledArity(x, y):\n    return x + y\n")
        cls = install_shape_op(op)
        x, y, out = v("x", ("B",)), v("y", ("N",)), v("out")
        with self.assertRaises(WireError):
            cls((x,), (out,))
        with self.assertRaises(WireError):
            cls((x, y), (out, out))

    def test_inference_failures_become_shape_errors_with_source_location(self) -> None:
        op = parse_shape_op("def ShapeInstalledTake(x):\n    return (x[2],)\n")
        cls = install_shape_op(op)
        x, out = v("x", ("B",)), v("out")
        node = cls((x,), (out,))
        with self.assertRaises(ShapeError) as raised:
            node.infer()
        self.assertIn("第 2 行第 13 列", raised.exception.message)

    def test_same_source_reinstall_is_idempotent_and_conflicts_are_refused(self) -> None:
        source = "def ShapeInstalledIdem(x):\n    return x\n"
        op = parse_shape_op(source)
        first = install_shape_op(op)
        second = install_shape_op(parse_shape_op(source, check_registry=False))
        self.assertIs(first, second)
        other = parse_shape_op(
            "def ShapeInstalledIdem(x):\n    return x[:-1]\n", check_registry=False
        )
        with self.assertRaises(ShapeOpError) as raised:
            install_shape_op(other)
        self.assertEqual(raised.exception.code, "op-exists")
        self.assertEqual((raised.exception.line, raised.exception.column), (1, 1))
        with self.assertRaises(ShapeOpError) as raised:
            install_shape_op(parse_shape_op("def add(x):\n    return x\n", check_registry=False))
        self.assertEqual(raised.exception.code, "op-exists")


if __name__ == "__main__":
    unittest.main()
