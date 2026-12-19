"""Budget and safety regressions for the enlarged shape-function AST budget.

Pins the 200 -> 1024 AST node change, the 400-level depth cap, unchanged
execution guards, the 64-shape broadcast cap and bounded extreme symbols.
Core broadcast semantics live in test_shape_broadcast.py.
"""

from __future__ import annotations

import ast
import unittest
from unittest import mock

from vari_ai import shape_ops
from vari_ai.shape import broadcast_shape
from vari_ai.shape_ops import (
    MAX_AST_NODES,
    MAX_EVAL_STEPS,
    MAX_LINES,
    MAX_LOCALS,
    MAX_LOOP_LENGTH,
    MAX_RANK,
    MAX_SOURCE_CHARS,
    MAX_TUPLE_ITEMS,
    ShapeOpError,
    evaluate_shape_op,
    evaluate_shape_outputs,
    parse_shape_op,
)

DYNAMIC_PORTS = {
    "inputs": {"mode": "dynamic"},
    "outputs": {"mode": "fixed", "count": 1},
}


def _node_count(source: str) -> int:
    return sum(1 for _ in ast.walk(ast.parse(source)))


def _wide_source(elements: int, chains: list[int]) -> str:
    """A shallow AST with an exact, adjustable node count."""
    lines = ["def WideShape(x):"]
    for length in chains:
        lines.append("    d = " + " + ".join(["1"] * length))
    lines.append("    return (" + ", ".join(["1"] * elements) + ")")
    return "\n".join(lines) + "\n"


def _add_chain(additions: int) -> str:
    return "def LongChain(x):\n    return (" + " + ".join(["1"] * (additions + 1)) + ",)\n"


def _concat_chain(shapes: int) -> str:
    return "def ConcatChain(x):\n    return " + " + ".join(["x"] * shapes) + "\n"


def _not_chain(depth: int) -> str:
    return (
        "def NotChain(x):\n"
        "    if " + "not " * depth + "True:\n"
        "        return x\n"
        "    return x\n"
    )


def _dynamic_op(source: str):
    return parse_shape_op(source, ports=DYNAMIC_PORTS, check_registry=False)


def _symbol_shapes(name_length: int) -> tuple:
    """64 axes x 64 unique symbolic dims (5- or 6-character names)."""
    filler = "x" if name_length == 6 else ""
    return tuple(
        tuple(f"S{axis:02d}{filler}{index:02d}" for index in range(64))
        for axis in range(64)
    )


class ShapeAstBudgetTests(unittest.TestCase):
    def test_limits_and_depth_cap(self) -> None:
        self.assertEqual(MAX_AST_NODES, 1024)
        self.assertEqual(getattr(shape_ops, "MAX_AST_DEPTH", None), 400)
        self.assertEqual(MAX_SOURCE_CHARS, 4096)
        self.assertEqual(MAX_LINES, 120)
        self.assertEqual(MAX_LOCALS, 16)
        self.assertEqual(MAX_LOOP_LENGTH, 64)
        self.assertEqual(MAX_EVAL_STEPS, 10_000)
        self.assertEqual(MAX_RANK, 64)
        self.assertEqual(MAX_TUPLE_ITEMS, 64)

    def test_old_style_programs_over_the_old_200_node_budget_run(self) -> None:
        long_add = _add_chain(80)
        self.assertEqual(_node_count(long_add), 248)
        op = parse_shape_op(long_add, check_registry=False)
        self.assertEqual(evaluate_shape_op(op, (("B",),)), (81,))

        legacy = "def Big(x):\n    return " + " + ".join(["x"] * 120) + "\n"
        self.assertEqual(_node_count(legacy), 483)
        self.assertEqual(
            evaluate_shape_op(parse_shape_op(legacy, check_registry=False), ((),)),
            (),
        )

        near_limit = _concat_chain(254)
        self.assertEqual(_node_count(near_limit), 1019)
        self.assertEqual(
            evaluate_shape_op(
                parse_shape_op(near_limit, check_registry=False), ((),)
            ),
            (),
        )

    def test_ast_node_budget_boundary_is_1024(self) -> None:
        at_limit = _wide_source(64, [64, 63, 63, 63, 63])
        self.assertEqual(_node_count(at_limit), MAX_AST_NODES)
        op = parse_shape_op(at_limit, check_registry=False)
        self.assertEqual(evaluate_shape_op(op, ((2,),)), (1,) * 64)

        over = _wide_source(63, [80, 79, 79, 79])
        self.assertEqual(_node_count(over), 1025)
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(over, check_registry=False)
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertIsNotNone(error.line, error.message)
        self.assertIsNotNone(error.column, error.message)

    def test_deep_expressions_hit_limit_without_recursion_error(self) -> None:
        allowed = _not_chain(350)
        self.assertEqual(_node_count(allowed), 712)
        self.assertEqual(
            evaluate_shape_op(parse_shape_op(allowed, check_registry=False), ((),)),
            (),
        )

        # Depth exceeds the 400 cap while the node count stays under 1024.
        too_deep = _not_chain(420)
        self.assertEqual(_node_count(too_deep), 852)
        with self.assertRaises(ShapeOpError) as raised:
            op = parse_shape_op(too_deep, check_registry=False)
            evaluate_shape_op(op, ((),))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertIsNotNone(error.line, error.message)
        self.assertIsNotNone(error.column, error.message)

        # Parser stack exhaustion is reported by CPython as MemoryError or
        # RecursionError depending on the version; both must map to limit.
        source = "def Deep(x):\n    return x\n"
        for parser_error in (RecursionError("deep"), MemoryError("stack")):
            with self.subTest(parser_error=type(parser_error).__name__):
                with mock.patch.object(
                    shape_ops.ast, "parse", side_effect=parser_error
                ):
                    with self.assertRaises(ShapeOpError) as raised:
                        parse_shape_op(source, check_registry=False)
                error = raised.exception
                self.assertEqual(error.code, "limit", error.message)
                self.assertEqual((error.line, error.column), (1, 1), error.message)

    def test_execution_guards_still_apply_in_larger_programs(self) -> None:
        steps = (
            "def StepBudget(x):\n"
            "    d = " + " + ".join(["1"] * 60) + "\n"
            "    total = 0\n"
            "    for i in range(64):\n"
            "        for j in range(64):\n"
            "            total += 1\n"
            "    return (total,)\n"
        )
        self.assertGreater(_node_count(steps), 200)
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(parse_shape_op(steps, check_registry=False), (("B",),))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertIn("步数", error.message)
        self.assertIsNotNone(error.line, error.message)
        self.assertIsNotNone(error.column, error.message)

        loop = (
            "def LoopBudget(x):\n"
            "    d = " + " + ".join(["1"] * 61) + "\n"
            "    for i in range(65):\n"
            "        d = d\n"
            "    return x\n"
        )
        self.assertGreater(_node_count(loop), 200)
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(parse_shape_op(loop, check_registry=False), (("B",),))
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (3, 5), error.message)
        self.assertIn("64", error.message)

        lines = ["def LocalBudget(x):"]
        for index in range(1, 17):
            lines.append(f"    v{index} = " + " + ".join(["1"] * 10))
        lines.append("    v17 = 1")
        lines.append("    return x")
        locals_source = "\n".join(lines) + "\n"
        self.assertGreater(_node_count(locals_source), 200)
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(locals_source, check_registry=False)
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (18, 5), error.message)
        self.assertIn("16", error.message)

    def test_broadcast_accepts_64_shapes_and_65_is_a_limit(self) -> None:
        at_cap = "def Many(x):\n    return broadcast(" + ", ".join(["x"] * 64) + ")\n"
        self.assertEqual(
            evaluate_shape_op(
                parse_shape_op(at_cap, check_registry=False), (("B", "N"),)
            ),
            ("B", "N"),
        )
        over = "def TooMany(x):\n    return broadcast(" + ", ".join(["x"] * 65) + ")\n"
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(over, check_registry=False)
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual(error.line, 2, error.message)
        self.assertIsNotNone(error.column, error.message)

    def test_broadcast_extreme_symbols_are_bounded(self) -> None:
        merge = _dynamic_op("def Merge(*inputs):\n    return broadcast(inputs)\n")

        allowed = _symbol_shapes(5)  # 64 x 64 dims, 457-char broadcast strings
        expected = broadcast_shape(*allowed)
        self.assertEqual(
            evaluate_shape_outputs(merge, allowed, output_count=1),
            (expected,),
        )
        self.assertEqual(len(expected), 64)

        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_outputs(merge, _symbol_shapes(6), output_count=1)
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual((error.line, error.column), (2, 12), error.message)
        self.assertIn("512", error.message)

        grow = _dynamic_op(
            "def Grow(*inputs):\n"
            "    r = inputs[0]\n"
            "    for i in range(64):\n"
            "        r = broadcast(r, inputs[1])\n"
            "    return r\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_outputs(grow, (("B",), ("D",)), output_count=1)
        error = raised.exception
        self.assertEqual(error.code, "limit", error.message)
        self.assertEqual(error.line, 4, error.message)
        self.assertIn("512", error.message)


if __name__ == "__main__":
    unittest.main()
