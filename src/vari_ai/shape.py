"""The dimension language: parse, fold, and substitute symbolic shape expressions.

A dimension is a non-negative integer or an expression built from integers,
names, ``broadcast(...)`` calls, and the operators ``+ - * // %``. Expressions
are parsed with :func:`ast.parse`, so Python code is never executed.
"""

from __future__ import annotations

import ast
from collections.abc import Mapping
from dataclasses import dataclass
from itertools import zip_longest
from typing import Callable

from .errors import ShapeError

Dim = int | str
Shape = tuple[Dim, ...]

_MAX_EXPRESSION_LENGTH = 512


class _Expr:
    """Base class for folded symbolic expressions."""


@dataclass(frozen=True)
class _Name(_Expr):
    name: str


@dataclass(frozen=True)
class _Mul(_Expr):
    coeff: int
    factors: tuple[_Expr, ...]


@dataclass(frozen=True)
class _Div(_Expr):
    left: _Value
    right: _Value


@dataclass(frozen=True)
class _Mod(_Expr):
    left: _Value
    right: _Value


@dataclass(frozen=True)
class _Call(_Expr):
    name: str
    args: tuple[_Value, ...]


@dataclass(frozen=True)
class _Term:
    coeff: int
    body: _Expr


@dataclass(frozen=True)
class _Sum(_Expr):
    const: int
    terms: tuple[_Term, ...]


_Value = int | _Expr


# --- canonical order -------------------------------------------------------


def _order_key(value: _Value) -> tuple[int, int | str]:
    """Give one operand a total, deterministic sort position.

    Integers come first and sort numerically; expressions follow and sort by
    their canonical rendering.  The key is derived only from the folded
    structure, so it is stable across processes (unlike object hashes) and
    makes commutative operands fold to one canonical spelling.
    """
    if isinstance(value, int):
        return (0, value)
    return (1, _render(value))


def _canonical_order(values: tuple[_Expr, ...]) -> tuple[_Expr, ...]:
    """Return the operands of a commutative operation in canonical order."""
    return tuple(sorted(values, key=_order_key))


# --- folding ---------------------------------------------------------------


def _product_parts(value: _Value) -> tuple[int, tuple[_Expr, ...]]:
    """Split a value into a coefficient and its multiplicative factors."""
    if isinstance(value, int):
        return value, ()
    if isinstance(value, _Mul):
        return value.coeff, value.factors
    return 1, (value,)


def _make_mul(coeff: int, factors: tuple[_Expr, ...]) -> _Value:
    factors = _canonical_order(factors)
    if coeff == 0 or not factors:
        return coeff
    if coeff == 1 and len(factors) == 1:
        return factors[0]
    return _Mul(coeff, factors)


def _mul(left: _Value, right: _Value) -> _Value:
    left_coeff, left_factors = _product_parts(left)
    right_coeff, right_factors = _product_parts(right)
    return _make_mul(left_coeff * right_coeff, left_factors + right_factors)


def _term_of(value: _Expr) -> _Term:
    """Normalise an expression so its coefficient lives in the term."""
    if isinstance(value, _Mul):
        if len(value.factors) == 1:
            return _Term(value.coeff, value.factors[0])
        return _Term(value.coeff, _make_mul(1, value.factors))
    return _Term(1, value)


def _to_sum(value: _Value) -> tuple[int, tuple[_Term, ...]]:
    if isinstance(value, int):
        return value, ()
    if isinstance(value, _Sum):
        return value.const, value.terms
    return 0, (_term_of(value),)


def _make_sum(const: int, terms: tuple[_Term, ...]) -> _Value:
    terms = tuple(sorted(terms, key=lambda term: _order_key(term.body)))
    if not terms:
        return const
    if const == 0 and len(terms) == 1 and terms[0].coeff == 1:
        return terms[0].body
    return _Sum(const, terms)


def _add(left: _Value, right: _Value) -> _Value:
    left_const, left_terms = _to_sum(left)
    right_const, right_terms = _to_sum(right)
    terms = list(left_terms)
    for term in right_terms:
        for index, existing in enumerate(terms):
            if existing.body == term.body:
                coeff = existing.coeff + term.coeff
                if coeff == 0:
                    terms.pop(index)
                else:
                    terms[index] = _Term(coeff, existing.body)
                break
        else:
            terms.append(term)
    return _make_sum(left_const + right_const, tuple(terms))


def _neg(value: _Value) -> _Value:
    if isinstance(value, int):
        return -value
    if isinstance(value, _Mul):
        return _make_mul(-value.coeff, value.factors)
    if isinstance(value, _Sum):
        return _Sum(-value.const,
                    tuple(_Term(-term.coeff, term.body) for term in value.terms))
    return _make_mul(-1, (value,))


def _sub(left: _Value, right: _Value) -> _Value:
    return _add(left, _neg(right))


def _div(left: _Value, right: _Value) -> _Value:
    if isinstance(right, int) and right == 0:
        raise ShapeError("维度表达式除以零")
    if isinstance(left, int) and isinstance(right, int):
        return left // right
    if isinstance(right, int) and right > 0:
        if right == 1:
            return left
        if isinstance(left, _Mul) and left.coeff % right == 0:
            return _make_mul(left.coeff // right, left.factors)
        if isinstance(left, _Sum):
            divisible = left.const % right == 0 and all(
                term.coeff % right == 0 for term in left.terms)
            if divisible:
                terms = tuple(_Term(term.coeff // right, term.body)
                              for term in left.terms)
                return _make_sum(left.const // right, terms)
    return _Div(left, right)


def _mod(left: _Value, right: _Value) -> _Value:
    if isinstance(right, int):
        if right == 0:
            raise ShapeError("维度表达式对零取模")
        if right == 1:
            return 0
    if isinstance(left, int) and isinstance(right, int):
        return left % right
    return _Mod(left, right)


# --- rendering -------------------------------------------------------------

_SUM_PRECEDENCE = 2
_PRODUCT_PRECEDENCE = 4
_ATOM_PRECEDENCE = 8


def _precedence(expr: _Expr) -> int:
    if isinstance(expr, _Sum):
        return _SUM_PRECEDENCE
    if isinstance(expr, (_Mul, _Div, _Mod)):
        return _PRODUCT_PRECEDENCE
    return _ATOM_PRECEDENCE


def _render(value: _Value) -> str:
    if isinstance(value, int):
        return str(value)
    return _render_expression(value)


def _render_child(value: _Value, minimum: int) -> str:
    if isinstance(value, int):
        return str(value)
    text = _render_expression(value)
    if _precedence(value) < minimum:
        return "(" + text + ")"
    return text


def _render_expression(expr: _Expr) -> str:
    if isinstance(expr, _Name):
        return expr.name
    if isinstance(expr, _Mul):
        return _render_product(expr)
    if isinstance(expr, _Div):
        return _render_division(expr, " // ")
    if isinstance(expr, _Mod):
        return _render_division(expr, " % ")
    if isinstance(expr, _Call):
        return _render_call(expr)
    return _render_sum(expr)


def _render_product(expr: _Mul) -> str:
    factors = [_render_child(factor, _PRODUCT_PRECEDENCE + 1)
               for factor in expr.factors]
    body = " * ".join(factors)
    if expr.coeff == 1:
        return body
    if expr.coeff == -1:
        return "-" + body
    return f"{expr.coeff} * {body}"


def _render_division(expr: _Div | _Mod, operator: str) -> str:
    left = _render_child(expr.left, _PRODUCT_PRECEDENCE)
    right = _render_child(expr.right, _PRODUCT_PRECEDENCE + 1)
    return left + operator + right


def _render_call(expr: _Call) -> str:
    arguments = ", ".join(_render(argument) for argument in expr.args)
    return f"{expr.name}({arguments})"


def _render_term(coeff: int, body: _Expr) -> str:
    magnitude = abs(coeff)
    text = _render_expression(body)
    if isinstance(body, _Sum) or (magnitude != 1 and isinstance(body, (_Div, _Mod))):
        text = "(" + text + ")"
    if magnitude == 1:
        return text
    return f"{magnitude} * {text}"


def _render_sum(expr: _Sum) -> str:
    # A leading unary minus binds tighter than ``//``/``%``, so a negative
    # coefficient-one term whose body is a division or modulo needs parentheses:
    # ``2 - N // M`` must render as ``-(N // M) + 2``, not ``-N // M + 2``.
    pieces: list[tuple[bool, str, bool]] = []
    for index, term in enumerate(expr.terms):
        group_first = (index == 0 and term.coeff == -1
                       and isinstance(term.body, (_Div, _Mod)))
        pieces.append((term.coeff < 0, _render_term(term.coeff, term.body),
                       group_first))
    if expr.const != 0:
        pieces.append((expr.const < 0, str(abs(expr.const)), False))
    text = ""
    for index, (negative, magnitude, group_first) in enumerate(pieces):
        if group_first:
            magnitude = "(" + magnitude + ")"
        if index == 0:
            text = ("-" if negative else "") + magnitude
        else:
            text += (" - " if negative else " + ") + magnitude
    return text


# --- broadcasting ----------------------------------------------------------


def _to_value(dim: Dim) -> _Value:
    """Lift a public dimension into an expression value."""
    if isinstance(dim, int):
        return dim
    return _Name(dim)


def _to_dim(value: _Value) -> Dim:
    """Render an expression value back into a public dimension."""
    if isinstance(value, int):
        return value
    return _render(value)


def _broadcast_dim(*dims: _Value) -> _Value:
    """Merge one axis: ``1`` yields, equal extents collapse, the rest constrain."""
    distinct: list[_Value] = []
    for dim in dims:
        if dim == 1:
            continue
        if dim not in distinct:
            distinct.append(dim)
    distinct.sort(key=_order_key)
    if not distinct:
        return 1
    if len(distinct) == 1:
        return distinct[0]
    if sum(1 for dim in distinct if isinstance(dim, int)) > 1:
        lengths = ", ".join(_render(dim) for dim in distinct)
        raise ShapeError(f"无法广播的维度: {lengths}")
    return _Call("broadcast", tuple(distinct))


# --- parsing ---------------------------------------------------------------


def _fold_name(node: ast.Name, symbols: Mapping[str, int] | None) -> _Value:
    if symbols is not None and node.id in symbols:
        value = symbols[node.id]
        # Bound dimension symbols are positive integers: bool is an int
        # subclass (False == 0), and 0/negative substitutions would make
        # N // N cancellation and modulo semantics unsound. Bare literal 0
        # and derived zero (N - 1 with N == 1) do not pass through this Name
        # binding and remain legal concrete zero axes.
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise TypeError(f"符号 {node.id!r} 的值必须是整数且为正（正整数，>= 1）")
        return value
    return _Name(node.id)


def _fold_constant(node: ast.Constant, symbols: Mapping[str, int] | None) -> _Value:
    value = node.value
    if type(value) is not int:
        raise ShapeError("维度表达式只允许整数常量")
    return value


def _fold_unary(node: ast.UnaryOp, symbols: Mapping[str, int] | None) -> _Value:
    if not isinstance(node.op, ast.USub):
        raise ShapeError("维度表达式只允许一元负号")
    return _neg(_fold(node.operand, symbols))


_BINARY_OPERATORS: dict[type, Callable[[_Value, _Value], _Value]] = {
    ast.Add: _add,
    ast.Sub: _sub,
    ast.Mult: _mul,
    ast.FloorDiv: _div,
    ast.Mod: _mod,
}


def _fold_binary(node: ast.BinOp, symbols: Mapping[str, int] | None) -> _Value:
    operator = _BINARY_OPERATORS.get(type(node.op))
    if operator is None:
        raise ShapeError(f"维度表达式不允许运算符 {type(node.op).__name__}")
    left = _fold(node.left, symbols)
    right = _fold(node.right, symbols)
    return operator(left, right)


def _fold_call(node: ast.Call, symbols: Mapping[str, int] | None) -> _Value:
    function = node.func
    if not isinstance(function, ast.Name) or function.id != "broadcast":
        raise ShapeError("维度表达式只允许 broadcast(...) 调用")
    if node.keywords or len(node.args) < 2:
        raise ShapeError("broadcast 需要至少两个位置参数")
    arguments = tuple(_fold(argument, symbols) for argument in node.args)
    return _broadcast_dim(*arguments)


_DISPATCH: dict[type, Callable[..., _Value]] = {
    ast.Name: _fold_name,
    ast.Constant: _fold_constant,
    ast.UnaryOp: _fold_unary,
    ast.BinOp: _fold_binary,
    ast.Call: _fold_call,
}


def _fold(node: ast.AST, symbols: Mapping[str, int] | None) -> _Value:
    handler = _DISPATCH.get(type(node))
    if handler is None:
        raise ShapeError(f"维度表达式不允许 {type(node).__name__} 节点")
    return handler(node, symbols)


# --- public API ------------------------------------------------------------


def resolve_dim(dim: Dim, symbols: Mapping[str, int] | None = None) -> Dim:
    """Fold one dimension, substituting integer symbols when given."""
    if isinstance(dim, str):
        return _resolve_expression(dim, symbols)
    if not isinstance(dim, int) or isinstance(dim, bool):
        raise TypeError(f"维度必须是 int 或 str，收到 {type(dim).__name__}")
    if dim < 0:
        raise ShapeError(f"维度不能为负数: {dim}")
    return dim


def _resolve_expression(text: str, symbols: Mapping[str, int] | None) -> Dim:
    if len(text) > _MAX_EXPRESSION_LENGTH:
        raise ShapeError(f"维度表达式过长（上限 {_MAX_EXPRESSION_LENGTH} 字符）")
    if "#" in text:
        raise ShapeError("维度表达式不允许注释")
    try:
        tree = ast.parse(text, mode="eval")
    except (SyntaxError, ValueError, RecursionError):
        raise ShapeError(f"非法维度表达式: {text!r}") from None
    try:
        value = _fold(tree.body, symbols)
    except RecursionError:
        raise ShapeError(f"维度表达式嵌套过深: {text!r}") from None
    if isinstance(value, int):
        if value < 0:
            raise ShapeError(f"维度不能为负数: {value}")
        return value
    rendered = _render(value)
    # Bounded cached simplification of the already-whitelisted canonical text.
    # Local import avoids an import cycle; simplify_dim never calls back into
    # resolve_dim (no recursion). Iterate a few times so a nested cancellation
    # (e.g. M // M inside a product divided by N) settles in one resolve_dim call.
    from vari_ai.symbolic import simplify_dim
    for _ in range(8):
        simplified = simplify_dim(rendered)
        if simplified is None or simplified == rendered:
            return rendered
        if isinstance(simplified, int):
            if simplified < 0:
                raise ShapeError(f"维度不能为负数: {simplified}")
            return simplified
        rendered = simplified
    return rendered


def resolve_shape(shape: Shape, symbols: Mapping[str, int] | None = None) -> Shape:
    """Fold every axis of a shape, substituting integer symbols when given."""
    if not isinstance(shape, tuple):
        raise TypeError(f"形状必须是元组，收到 {type(shape).__name__}")
    return tuple(resolve_dim(dim, symbols) for dim in shape)


def broadcast_shape(*shapes: Shape) -> Shape:
    """Broadcast shapes together, aligning axes from the trailing side."""
    merged: list[Dim] = []
    for axis in zip_longest(*(reversed(shape) for shape in shapes), fillvalue=1):
        # Every axis goes through the public dimension contract first, so
        # invalid values are rejected and expressions are canonicalised before
        # they can leak into the broadcast constraint.
        merged.append(_to_dim(_broadcast_dim(
            *(_to_value(resolve_dim(dim)) for dim in axis))))
    merged.reverse()
    return tuple(merged)


__all__ = ["Dim", "Shape", "broadcast_shape", "resolve_dim", "resolve_shape"]
