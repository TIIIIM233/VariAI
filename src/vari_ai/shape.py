"""Small, integer-only language for symbolic tensor dimensions."""

from __future__ import annotations

import ast
import operator
from collections.abc import Mapping

Dim = int | str
Shape = tuple[Dim, ...]

_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
}


def _size(value: int) -> int:
    if type(value) is not int:
        raise TypeError("dimension must be an integer")
    if value < 0:
        raise ValueError(f"negative dimension: {value}")
    return value


def _term(node: ast.expr) -> tuple[int, ast.expr]:
    """Separate an integer coefficient so concat and split can cancel exactly."""
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mult):
        if isinstance(node.left, ast.Constant):
            return node.left.value, node.right
        if isinstance(node.right, ast.Constant):
            return node.right.value, node.left
    return 1, node


def _fold(node: ast.expr, symbols: Mapping[str, int]) -> ast.expr:
    if isinstance(node, ast.Name):
        if node.id in symbols:
            return ast.Constant(_size(symbols[node.id]))
        return node
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return node
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        value = _fold(node.operand, symbols)
        if isinstance(value, ast.Constant):
            return ast.Constant(-value.value)
    if not isinstance(node, ast.BinOp) or type(node.op) not in _OPS:
        raise ValueError("only dimension names, integers and + - * // % are allowed")

    left, right = _fold(node.left, symbols), _fold(node.right, symbols)
    if isinstance(node.op, (ast.FloorDiv, ast.Mod)) and isinstance(right, ast.Constant):
        if right.value == 0:
            raise ValueError("division by zero in dimension")
    if isinstance(left, ast.Constant) and isinstance(right, ast.Constant):
        return ast.Constant(_OPS[type(node.op)](left.value, right.value))
    if isinstance(node.op, ast.Add):
        a, x = _term(left)
        b, y = _term(right)
        if ast.unparse(x) == ast.unparse(y):
            return ast.BinOp(ast.Constant(a + b), ast.Mult(), x)
    if isinstance(node.op, ast.FloorDiv) and isinstance(right, ast.Constant):
        factor, term = _term(left)
        if factor == right.value:
            return term
    return ast.BinOp(left, node.op, right)


def resolve_dim(dim: Dim, symbols: Mapping[str, int] | None = None) -> Dim:
    """Substitute known sizes and fold arithmetic without executing Python code."""
    if not isinstance(dim, str):
        return _size(dim)
    if len(dim) > 512 or "#" in dim:
        raise ValueError("invalid dimension expression")
    try:
        node = ast.parse(dim.strip(), mode="eval").body
    except SyntaxError as exc:
        raise ValueError(f"invalid dimension: {dim!r}") from exc
    result = _fold(node, symbols or {})
    if isinstance(result, ast.Constant):
        return _size(result.value)
    return ast.unparse(result)


def resolve_shape(shape: Shape, symbols: Mapping[str, int] | None = None) -> Shape:
    if not isinstance(shape, tuple):
        raise TypeError("shape must be a tuple")
    return tuple(resolve_dim(dim, symbols) for dim in shape)
