"""Contract tests for dim expressions and dims arrays in parameter schemas."""

from __future__ import annotations

import ast
import copy
import unittest

from vari_ai.parameters import (
    MAX_DIM_EXPR_CHARS,
    MAX_DIM_EXPR_NODES,
    MAX_DIMS_ITEMS,
    MAX_SAFE_INTEGER,
    MAX_SYMBOL_CHARS,
    ParameterError,
    resolve_params,
    validate_defs,
)


def resolve_dim_value(value: object) -> object:
    return resolve_params({"d": {"type": "dim"}}, {"d": value})["d"]


def resolve_dims_value(value: object) -> object:
    return resolve_params({"target_shape": {"type": "dims"}},
                          {"target_shape": value})["target_shape"]


def dim_default(value: object) -> dict[str, object]:
    return validate_defs({"d": {"type": "dim", "default": value}})


def dims_default(value: object) -> dict[str, object]:
    return validate_defs({"target_shape": {"type": "dims", "default": value}})


class DimExpressionAcceptanceTests(unittest.TestCase):
    def test_expressions_are_accepted_and_returned_verbatim(self) -> None:
        expressions = [
            "N + 1",
            "B * H",
            "B*H*D // (B * H)",
            "(H + 2 * P - K) // S + 1",
            "N - 1",
            "B % 4",
            "B  +  1",
            "( B + 1 ) * 2 // 3",
            "B + -1",
            "-B",
            "B + 0",
            "N - N",
            "B * 0",
            f"B + {MAX_SAFE_INTEGER}",
            f"-{MAX_SAFE_INTEGER} + B",
        ]
        for expression in expressions:
            with self.subTest(expression=expression):
                self.assertEqual(resolve_dim_value(expression), expression)
                validated = dim_default(expression)
                self.assertEqual(validated["d"]["default"], expression)
                self.assertEqual(validated, {"d": {"type": "dim", "default": expression}})

    def test_single_symbol_and_positive_integer_keep_working(self) -> None:
        for value in (1, MAX_SAFE_INTEGER, "B", "seq_len", "B2",
                      "A" + "a" * 62 + "_"):
            with self.subTest(value=value):
                self.assertEqual(resolve_dim_value(value), value)
                self.assertEqual(dim_default(value)["d"]["default"], value)

    def test_expression_length_boundary_is_500_code_points(self) -> None:
        symbol = "A" * MAX_SYMBOL_CHARS
        core = " + ".join([symbol] * 6)
        padding = MAX_DIM_EXPR_CHARS - len(core) - 2
        expression = "(" + " " * padding + core + ")"
        self.assertEqual(len(expression), MAX_DIM_EXPR_CHARS)
        self.assertEqual(resolve_dim_value(expression), expression)
        too_long = "(" + " " * (padding + 1) + core + ")"
        self.assertEqual(len(too_long), MAX_DIM_EXPR_CHARS + 1)
        with self.assertRaises(ParameterError) as ctx:
            resolve_dim_value(too_long)
        self.assertIn("d", str(ctx.exception))
        self.assertIn("500", str(ctx.exception))
        self.assertEqual(ctx.exception.code, "limit")

    def test_each_symbol_name_is_limited_to_64_characters(self) -> None:
        longest = "A" * MAX_SYMBOL_CHARS
        self.assertEqual(resolve_dim_value(longest), longest)
        for bad in ("A" * (MAX_SYMBOL_CHARS + 1),
                    "A" * (MAX_SYMBOL_CHARS + 1) + " + B"):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIn("d", str(ctx.exception))
                self.assertIn("64", str(ctx.exception))

    def test_integer_literals_may_not_exceed_the_safe_integer(self) -> None:
        for bad in (f"B + {MAX_SAFE_INTEGER + 1}",
                    f"-{MAX_SAFE_INTEGER + 1} + B"):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIn("安全整数", str(ctx.exception))

    def test_integer_literals_must_be_plain_decimal_spellings(self) -> None:
        for bad in ("A+00", "A+01", "N+1_2", "A+0x10", "N+0b1", "B + 0o7",
                    "B + 1_000", "B + 000"):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIn("d", str(ctx.exception))
                if bad != "A+01":
                    self.assertIn("十进制", str(ctx.exception))
        for good in ("B + 0", "B + 9", "B + 10"):
            with self.subTest(good=good):
                self.assertEqual(resolve_dim_value(good), good)

    def test_node_budget_is_counted_over_the_whole_AST(self) -> None:
        ok_expression = " + ".join(["B"] * 50)
        self.assertLessEqual(
            len(list(ast.walk(ast.parse(ok_expression, mode="eval")))),
            MAX_DIM_EXPR_NODES,
        )
        self.assertEqual(resolve_dim_value(ok_expression), ok_expression)
        bad_expression = " + ".join(["B"] * 51)
        self.assertGreater(
            len(list(ast.walk(ast.parse(bad_expression, mode="eval")))),
            MAX_DIM_EXPR_NODES,
        )
        self.assertLessEqual(len(bad_expression), MAX_DIM_EXPR_CHARS)
        with self.assertRaises(ParameterError) as ctx:
            resolve_dim_value(bad_expression)
        self.assertIn("d", str(ctx.exception))
        self.assertIn(str(MAX_DIM_EXPR_NODES), str(ctx.exception))
        self.assertEqual(ctx.exception.code, "limit")


class DimExpressionRejectionTests(unittest.TestCase):
    def test_pure_numeric_strings_are_rejected_even_when_parenthesized(self) -> None:
        for bad in ("16", "0", "-1", "(42)", "2 * 3", "2 + 3"):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIsInstance(ctx.exception, ValueError)
                self.assertIn("d", str(ctx.exception))
                self.assertIn("必须包含至少一个符号", str(ctx.exception))

    def test_non_ascii_line_breaks_and_backslashes_are_rejected_raw(self) -> None:
        cases = [
            ("Ｂ + 1", "ASCII"),
            ("B + １", "ASCII"),
            ("中文 + 1", "ASCII"),
            ("B +\n1", "换行"),
            ("B\r+ 1", "换行"),
            ("B\\\n+ 1", "反斜杠"),
            ("B\\+ 1", "反斜杠"),
            ("B\t+\t1", "控制字符"),
            (" B + 1", "首尾"),
            ("B + 1 ", "首尾"),
        ]
        for bad, fragment in cases:
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIn("d", str(ctx.exception))
                self.assertIn(fragment, str(ctx.exception))

    def test_invalid_symbol_names_and_keywords_are_rejected(self) -> None:
        for bad in ("_x + 1", "for + 1", "class + 1", "__proto__ + 1",
                    "constructor + 1", "prototype + 1", "1B + 2",
                    "A" * 65 + " + 1"):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIn("d", str(ctx.exception))

    def test_calls_powers_attributes_indexes_and_other_nodes_are_rejected(self) -> None:
        for bad in (
            "max(B, 2)",
            "broadcast(B, C)",
            "__import__('os')",
            "B ** 2",
            "B ** H",
            "B.real",
            "B.__class__",
            "B[0]",
            "B[0:1]",
            "B / 2",
            "B @ C",
            "B << 1",
            "B & 1",
            "B | C",
            "B and C",
            "not B",
            "B == C",
            "B if C else H",
            "[B]",
            "(B, H)",
            "{B}",
            "lambda: B",
            "~B",
            "+B",
            "(B := C)",
            "f'{B}'",
            "B + '1'",
            "B + 1.5",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIn("d", str(ctx.exception))
                self.assertEqual(ctx.exception.param, "d")

    def test_constant_zero_division_and_modulo_are_rejected(self) -> None:
        for bad in (
            "B // 0",
            "B % 0",
            "B // (2 - 2)",
            "B % (2 * 3 - 6)",
            "B // (N - N)",
            "B % (N * 0)",
            "B // (4 // 5)",
            "B % (4 % 4)",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                message = str(ctx.exception)
                self.assertIn("d", message)
                self.assertIn("零", message)
                self.assertIsInstance(ctx.exception, ValueError)
                with self.assertRaises(ParameterError) as default_ctx:
                    dim_default(bad)
                self.assertIn("default", str(default_ctx.exception))
                self.assertIn("零", str(default_ctx.exception))
        for good in ("B // (N - 1)", "B % (H + 1)", "B // (2 * H)"):
            with self.subTest(good=good):
                self.assertEqual(resolve_dim_value(good), good)

    def test_constant_negative_fold_is_rejected_but_symbolic_forms_are_kept(self) -> None:
        for bad in ("0 * B - 1", "N - N - 1"):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIn("d", str(ctx.exception))
                self.assertIn("负", str(ctx.exception))
        for good in ("-B", "B + -1", "2 - N", "B - H"):
            with self.subTest(good=good):
                self.assertEqual(resolve_dim_value(good), good)

    def test_syntax_errors_and_whitespace_only_strings_are_located(self) -> None:
        for bad in ("", "   ", "B +", "(B", "B ++", "B ; H", "B\nH"):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dim_value(bad)
                self.assertIn("d", str(ctx.exception))
        with self.assertRaises(ParameterError) as ctx:
            dim_default("B +")
        exc = ctx.exception
        self.assertEqual(exc.param, "d")
        self.assertEqual(exc.field, "default")
        self.assertEqual(exc.path, ("paramDefs", "d", "default"))
        self.assertIn("default", str(exc))
        with self.assertRaises(ParameterError) as ctx:
            resolve_dim_value("B +")
        exc = ctx.exception
        self.assertEqual(exc.param, "d")
        self.assertEqual(exc.field, "参数值")
        self.assertEqual(exc.path, ("params", "d"))
        self.assertIn("参数值", str(exc))


class DimsAcceptanceTests(unittest.TestCase):
    def test_dims_accepts_empty_positive_symbols_placeholders_and_expressions(self) -> None:
        values = [
            [],
            [1],
            [1, 2, MAX_SAFE_INTEGER],
            ["B", "H", -1],
            ["B * H", "D // H", 4, -1],
            ["B + -1", -1],
            [-1],
            [-1, -1],
            ["B", -1, -1],
            ["A" * MAX_SYMBOL_CHARS],
            ["B  +  H"],
            ["( B + 1 ) // 2"],
            ["N - N"],
        ]
        for value in values:
            with self.subTest(value=value):
                snapshot = copy.deepcopy(value)
                resolved = resolve_dims_value(copy.deepcopy(value))
                self.assertIsInstance(resolved, list)
                self.assertEqual(resolved, snapshot)
                self.assertEqual(value, snapshot)
                validated = dims_default(copy.deepcopy(value))
                self.assertEqual(validated["target_shape"]["default"], snapshot)
                self.assertEqual(validated, {
                    "target_shape": {"type": "dims", "default": snapshot}
                })

    def test_dims_accepts_64_items_and_rejects_65(self) -> None:
        ok = ["B"] * MAX_DIMS_ITEMS
        self.assertEqual(resolve_dims_value(ok), ok)
        too_many = ["B"] * (MAX_DIMS_ITEMS + 1)
        with self.assertRaises(ParameterError) as ctx:
            resolve_dims_value(too_many)
        self.assertIn("target_shape", str(ctx.exception))
        self.assertIn(str(MAX_DIMS_ITEMS), str(ctx.exception))
        self.assertEqual(ctx.exception.code, "limit")
        with self.assertRaises(ParameterError) as ctx:
            dims_default(too_many)
        self.assertIn("default", str(ctx.exception))
        self.assertEqual(ctx.exception.code, "limit")

    def test_dims_rejects_non_lists_and_null(self) -> None:
        for bad in ("B", 3, True, (1, 2)):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dims_value(bad)
                self.assertIn("target_shape", str(ctx.exception))
                self.assertEqual(ctx.exception.code, "type")
        for bad in (None, {"a": 1}):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dims_value(bad)
                self.assertIn("target_shape", str(ctx.exception))
                self.assertEqual(ctx.exception.code, "value")

    def test_bad_items_report_parameter_and_zero_based_index(self) -> None:
        bad_items = [
            (True, "type"),
            (False, "type"),
            (1.0, "type"),
            (None, "type"),
            (["B"], "type"),
            ({"x": 1}, "type"),
            (0, "value"),
            (-2, "value"),
            (MAX_SAFE_INTEGER + 1, "limit"),
            (-(MAX_SAFE_INTEGER + 1), "limit"),
            ("16", "value"),
            ("-1", "value"),
            ("B +", "value"),
            ("B // 0", "value"),
            ("A" * 65, "value"),
            ("B ** 2", "value"),
            ("f(B)", "value"),
            ("B.real", "value"),
            ("B[0]", "value"),
            ("N - N - 1", "value"),
        ]
        for bad, code in bad_items:
            with self.subTest(bad=bad):
                value = ["B", bad, 4]
                with self.assertRaises(ParameterError) as ctx:
                    resolve_dims_value(value)
                exc = ctx.exception
                self.assertEqual(exc.param, "target_shape[1]")
                self.assertEqual(exc.field, "参数值[1]")
                self.assertEqual(exc.path, ("params", "target_shape[1]"))
                self.assertEqual(exc.code, code)
                message = str(exc)
                self.assertIn("target_shape", message)
                self.assertIn("参数值[1]", message)

    def test_default_item_errors_use_the_default_index_path(self) -> None:
        for bad, expected_code in ((0, "value"), ("B // 0", "value"),
                                   ("A" * 65, "value")):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError) as ctx:
                    dims_default(["B", bad])
                exc = ctx.exception
                self.assertEqual(exc.param, "target_shape[1]")
                self.assertEqual(exc.field, "default[1]")
                self.assertEqual(
                    exc.path, ("paramDefs", "target_shape", "default[1]")
                )
                self.assertEqual(exc.code, expected_code)
                self.assertIn("target_shape", str(exc))
                self.assertIn("default[1]", str(exc))

    def test_bounds_and_choices_metadata_are_still_rejected(self) -> None:
        for body in ({"type": "dims", "min": 1}, {"type": "dims", "max": 4},
                     {"type": "dims", "choices": ["B"]}):
            with self.subTest(body=body):
                with self.assertRaises(ParameterError) as ctx:
                    validate_defs({"p": body})
                self.assertIn("p", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
