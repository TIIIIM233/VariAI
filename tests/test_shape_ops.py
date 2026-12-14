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
            ("def Bad(x):\n    for i in x:\n        pass\n    return x\n", "unsupported", 2, 5),
            ("def Bad(x):\n    if x:\n        return x\n    return x\n", "unsupported", 2, 5),
            ("def Bad(x):\n    return len(x)\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return x.shape\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return lambda: x\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return 'x'\n", "unsupported", 2, 12),
            ("def Bad(x):\n    y = x\n    return y\n", "unsupported", 2, 5),
            ("def Bad(x):\n    pass\n", "unsupported", 2, 5),
            ("def Bad(x):\n    x\n", "unsupported", 2, 5),
            ("def Bad(x):\n    return [x]\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return x[::2]\n", "unsupported", 2, 16),
            ("def Bad(x):\n    return x[+1]\n", "unsupported", 2, 14),
            ("def Bad(x):\n    return x[1 - 0]\n", "unsupported", 2, None),
            ("def Bad(x):\n    return x if x else x\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return (x,)\n", "shape", 2, 13),
            ("def Bad(x):\n    return {x: 1}\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return x and y\n", "unsupported", 2, 12),
            ("def Bad(x):\n    return y\n", "unsupported", 2, 12),
        ]
        for source, code, line, column in cases:
            with self.subTest(source=source):
                self.assertOpError(source, code, line=line, column=column)

    def test_static_shape_type_errors_are_rejected_before_registration(self) -> None:
        cases = [
            ("def Bad(x, y):\n    return x[1] + y[1]\n", "shape", 2, 12),
            ("def Bad(x):\n    return x[0] + 1\n", "shape", 2, 12),
            ("def Bad(x):\n    return x + 1\n", "shape", 2, 12),
            ("def Bad(x):\n    return 1\n", "shape", 2, 12),
            ("def Bad(x):\n    return ((1,),)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (-1,)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (0,)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (x[:1],)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (x + (1,),)\n", "shape", 2, 13),
            ("def Bad(x):\n    return (x,)\n", "shape", 2, 13),
            ("def Bad(x):\n    return x[0][0]\n", "index", 2, 12),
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
        source = "def Big(x):\n    return " + " + ".join(["x"] * 120) + "\n"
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