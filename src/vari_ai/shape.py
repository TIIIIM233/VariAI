"""Symbolic dimension expressions: parse, fold, broadcast."""

from __future__ import annotations

import ast
import operator
from collections.abc import Callable, Mapping
from itertools import zip_longest

Dim = int | str
Shape = tuple[Dim, ...]

_OPS: dict[type[ast.operator], Callable[[int, int], int]] = {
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


def _fold_name(node: ast.Name, symbols: Mapping[str, int]) -> ast.expr:
    if node.id not in symbols:
        return node
    return ast.Constant(_size(symbols[node.id]))


def _fold_constant(node: ast.Constant, symbols: Mapping[str, int]) -> ast.expr:
    if type(node.value) is not int:
        raise ValueError(f"unsupported literal in dimension: {node.value!r}")
    return node


def _fold_broadcast(node: ast.Call, symbols: Mapping[str, int]) -> ast.expr:
    """broadcast(a, b, ...) is a dimension constraint, never a Python call."""
    name = node.func.id if isinstance(node.func, ast.Name) else None
    if name != "broadcast" or len(node.args) < 2 or node.keywords:
        raise ValueError("expected integers, names, broadcast(...) or + - * // %")
    folded = [_fold(arg, symbols) for arg in node.args]
    dims = [_size(arg.value) if isinstance(arg, ast.Constant) else ast.unparse(arg) for arg in folded]
    result = _broadcast_dim(*dims)
    if isinstance(result, int):
        return ast.Constant(result)
    return ast.parse(result, mode="eval").body


def _fold_negation(node: ast.UnaryOp, symbols: Mapping[str, int]) -> ast.expr:
    if not isinstance(node.op, ast.USub):
        raise ValueError("only unary minus is allowed in a dimension")
    operand = _fold(node.operand, symbols)
    if isinstance(operand, ast.Constant):
        return ast.Constant(-operand.value)
    return ast.UnaryOp(node.op, operand)


def _coefficient(node: ast.expr) -> tuple[int, ast.expr]:
    """Split an integer coefficient so sums and divisions cancel exactly."""
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mult):
        if isinstance(node.left, ast.Constant):
            return node.left.value, node.right
        if isinstance(node.right, ast.Constant):
            return node.right.value, node.left
    return 1, node


def _fold_binary(node: ast.BinOp, symbols: Mapping[str, int]) -> ast.expr:
    if type(node.op) not in _OPS:
        raise ValueError("expected integers, names, broadcast(...) or + - * // %")
    left = _fold(node.left, symbols)
    right = _fold(node.right, symbols)
    if isinstance(node.op, (ast.FloorDiv, ast.Mod)) and getattr(right, "value", None) == 0:
        raise ValueError("division by zero in dimension")
    if isinstance(left, ast.Constant) and isinstance(right, ast.Constant):
        return ast.Constant(_OPS[type(node.op)](left.value, right.value))
    return _cancel(node, left, right)


def _cancel(node: ast.BinOp, left: ast.expr, right: ast.expr) -> ast.expr:
    """Keep N + N and (2 * N) // 2 exact instead of leaving them unsimplified."""
    if isinstance(node.op, ast.Add):
        left_factor, left_term = _coefficient(left)
        right_factor, right_term = _coefficient(right)
        if ast.unparse(left_term) == ast.unparse(right_term):
            return ast.BinOp(ast.Constant(left_factor + right_factor), ast.Mult(), left_term)
    if isinstance(node.op, ast.FloorDiv) and isinstance(right, ast.Constant):
        factor, term = _coefficient(left)
        if factor == right.value:
            return term
    return ast.BinOp(left, node.op, right)


_FOLDERS = {
    ast.Name: _fold_name,
    ast.Constant: _fold_constant,
    ast.Call: _fold_broadcast,
    ast.UnaryOp: _fold_negation,
    ast.BinOp: _fold_binary,
}


def _fold(node: ast.expr, symbols: Mapping[str, int]) -> ast.expr:
    folder = _FOLDERS.get(type(node))
    if folder is None:
        raise ValueError("expected integers, names, broadcast(...) or + - * // %")
    return folder(node, symbols)


def _parse(dim: str) -> ast.expr:
    if len(dim) > 512 or "#" in dim:
        raise ValueError("invalid dimension expression")
    try:
        return ast.parse(dim.strip(), mode="eval").body
    except SyntaxError as exc:
        raise ValueError(f"invalid dimension: {dim!r}") from exc


def resolve_dim(dim: Dim, symbols: Mapping[str, int] | None = None) -> Dim:
    """Substitute known sizes and fold arithmetic without executing Python code."""
    if not isinstance(dim, str):
        return _size(dim)
    result = _fold(_parse(dim), symbols or {})
    if isinstance(result, ast.Constant):
        return _size(result.value)
    return ast.unparse(result)


def resolve_shape(shape: Shape, symbols: Mapping[str, int] | None = None) -> Shape:
    if not isinstance(shape, tuple):
        raise TypeError("shape must be a tuple")
    return tuple(resolve_dim(dim, symbols) for dim in shape)


def _broadcast_dim(*dims: Dim) -> Dim:
    # Zero is a real extent: (0, 1) broadcasts to 0, not max(0, 1).
    active = tuple(dict.fromkeys(dim for dim in dims if dim != 1))
    if not active:
        return 1
    if len(active) == 1:
        return active[0]
    if sum(isinstance(dim, int) for dim in active) > 1:
        raise ValueError(f"cannot broadcast dimensions {dims}")
    return "broadcast(" + ", ".join(map(str, active)) + ")"


def broadcast_shape(*shapes: Shape) -> Shape:
    """Align trailing axes, keeping ambiguous symbolic axes as a constraint."""
    axes = zip_longest(*(reversed(resolve_shape(shape)) for shape in shapes), fillvalue=1)
    return tuple(_broadcast_dim(*dims) for dims in axes)[::-1]
