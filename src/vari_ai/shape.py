"""Small, integer-only language for symbolic tensor dimensions."""

from __future__ import annotations

import ast
import operator
from collections.abc import Mapping
from itertools import zip_longest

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


def _is_broadcast_call(node: ast.expr) -> bool:
    """broadcast(...) is a dimension constraint, never a Python call."""
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "broadcast"
        and len(node.args) >= 2
        and not node.keywords
    )


def _fold_broadcast(node: ast.Call, symbols: Mapping[str, int]) -> ast.expr:
    folded = [_fold(arg, symbols) for arg in node.args]
    dims = [_size(a.value) if isinstance(a, ast.Constant) else ast.unparse(a) for a in folded]
    result = _broadcast_dim(*dims)
    if isinstance(result, int):
        return ast.Constant(result)
    return ast.parse(result, mode="eval").body


def _fold_negation(node: ast.UnaryOp, symbols: Mapping[str, int]) -> ast.expr:
    value = _fold(node.operand, symbols)
    if isinstance(value, ast.Constant):
        return ast.Constant(-value.value)
    return ast.UnaryOp(node.op, value)


def _fold_term(node: ast.expr) -> tuple[int, ast.expr]:
    """Separate an integer coefficient so concat and split can cancel exactly."""
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mult):
        if isinstance(node.left, ast.Constant):
            return node.left.value, node.right
        if isinstance(node.right, ast.Constant):
            return node.right.value, node.left
    return 1, node


def _fold_binop(node: ast.expr, symbols: Mapping[str, int]) -> ast.expr:
    if not isinstance(node, ast.BinOp) or type(node.op) not in _OPS:
        raise ValueError("expected integers, names, broadcast(...) or + - * // %")
    left, right = _fold(node.left, symbols), _fold(node.right, symbols)
    if isinstance(node.op, (ast.FloorDiv, ast.Mod)) and getattr(right, "value", None) == 0:
        raise ValueError("division by zero in dimension")
    if isinstance(left, ast.Constant) and isinstance(right, ast.Constant):
        return ast.Constant(_OPS[type(node.op)](left.value, right.value))
    return _fold_algebra(node, left, right)


def _fold_algebra(node: ast.BinOp, left: ast.expr, right: ast.expr) -> ast.expr:
    """Cancel coefficients so N + N and (2 * N) // 2 stay exact."""
    if isinstance(node.op, ast.Add):
        left_factor, left_term = _fold_term(left)
        right_factor, right_term = _fold_term(right)
        if ast.unparse(left_term) == ast.unparse(right_term):
            return ast.BinOp(ast.Constant(left_factor + right_factor), ast.Mult(), left_term)
    if isinstance(node.op, ast.FloorDiv) and isinstance(right, ast.Constant):
        factor, term = _fold_term(left)
        if factor == right.value:
            return term
    return ast.BinOp(left, node.op, right)


def _fold(node: ast.expr, symbols: Mapping[str, int]) -> ast.expr:
    if isinstance(node, ast.Name):
        if node.id in symbols:
            return ast.Constant(_size(symbols[node.id]))
        return node
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return node
    if _is_broadcast_call(node):
        return _fold_broadcast(node, symbols)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        return _fold_negation(node, symbols)
    return _fold_binop(node, symbols)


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


def _broadcast_dim(*dims: Dim) -> Dim:
    # Zero is a real extent: (0, 1) broadcasts to 0, not max(0, 1).
    active = tuple(dict.fromkeys(d for d in dims if d != 1))
    if not active:
        return 1
    if len(active) == 1:
        return active[0]
    if sum(isinstance(d, int) for d in active) > 1:
        raise ValueError(f"cannot broadcast dimensions {dims}")
    return "broadcast(" + ", ".join(map(str, active)) + ")"


def broadcast_shape(*shapes: Shape) -> Shape:
    """Align trailing axes and keep ambiguous symbolic dimensions until binding."""
    axes = zip_longest(*(reversed(resolve_shape(s)) for s in shapes), fillvalue=1)
    return tuple(_broadcast_dim(*dims) for dims in axes)[::-1]
