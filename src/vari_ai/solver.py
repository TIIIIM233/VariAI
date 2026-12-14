"""Optional z3-backed solving of dimension equations.

Importing this module never imports ``z3`` eagerly: :data:`SOLVER_AVAILABLE`
records whether the optional extra is installed, and :func:`solve` loads it on
first use.  An equation is written ``"<expression> = <expression>"`` in the
dimension language; both sides are translated straight onto z3 integer terms
without folding, so ``broadcast`` can become a constraint instead of a value.
"""

from __future__ import annotations

import ast
import math
from collections.abc import Callable, Sequence
from numbers import Real
from typing import Any

from .errors import Ambiguous, ShapeError, SolverMissing, Unsolved

# Two dimension expressions (512 characters each) plus the separator.
_MAX_EQUATION_LENGTH = 2 * 512 + 16

# z3's timeout is a C unsigned int; clamp longer waits instead of overflowing.
_MAX_TIMEOUT_MILLISECONDS = 2**31 - 1


def _load_z3() -> Any:
    """Import z3 on demand; callers translate the ImportError."""
    import z3

    return z3


def _probe() -> bool:
    """Report whether the optional z3 extra is installed."""
    try:
        _load_z3()
    except ImportError:
        return False
    return True


SOLVER_AVAILABLE = _probe()


def _timeout_milliseconds(limit_seconds: object) -> int:
    """Validate a timeout and turn it into a positive z3 millisecond value.

    z3 treats ``timeout=0`` as "no timeout" and rejects negative values, so
    the public contract never hands it anything but a positive integer.
    """
    message = f"limit_seconds 必须是有限正数，收到 {limit_seconds!r}"
    if isinstance(limit_seconds, bool) or not isinstance(limit_seconds, Real):
        raise Unsolved(message)
    if limit_seconds <= 0:
        raise Unsolved(message)
    try:
        seconds = float(limit_seconds)
    except (TypeError, ValueError, OverflowError):
        # A positive integer too large for a float is still an enormous wait.
        return _MAX_TIMEOUT_MILLISECONDS
    if not math.isfinite(seconds):
        raise Unsolved(message)
    if seconds >= _MAX_TIMEOUT_MILLISECONDS / 1000:
        return _MAX_TIMEOUT_MILLISECONDS
    return math.ceil(seconds * 1000)


def _parse_expression(text: str) -> ast.expr:
    """Parse one side of an equation without ever executing it."""
    text = text.strip()
    if "#" in text:
        raise ShapeError("方程不允许注释")
    try:
        return ast.parse(text, mode="eval").body
    except (SyntaxError, ValueError, RecursionError):
        raise ShapeError(f"非法方程表达式: {text!r}") from None


def _split(equation: str) -> tuple[ast.expr, ast.expr]:
    """Split one equation at its first ``=`` and parse both sides."""
    if not isinstance(equation, str):
        raise TypeError(f"方程必须是字符串，收到 {type(equation).__name__}")
    if len(equation) > _MAX_EQUATION_LENGTH:
        raise ShapeError(f"方程过长（上限 {_MAX_EQUATION_LENGTH} 字符）")
    left, separator, right = equation.partition("=")
    if not separator or not left.strip() or not right.strip():
        raise ShapeError(f"方程必须是 '<表达式> = <表达式>': {equation!r}")
    return _parse_expression(left), _parse_expression(right)


def _translate(
    node: ast.expr,
    z3: Any,
    symbols: dict[str, Any],
    constraints: list[Any],
) -> Any:
    """Translate one expression node onto a z3 integer term."""
    if isinstance(node, ast.Name):
        symbol = symbols.get(node.id)
        if symbol is None:
            symbol = z3.Int(node.id)
            symbols[node.id] = symbol
        return symbol
    if isinstance(node, ast.Constant):
        if type(node.value) is not int:
            raise ShapeError("方程只允许整数常量")
        return z3.IntVal(node.value)
    if isinstance(node, ast.UnaryOp):
        if not isinstance(node.op, ast.USub):
            raise ShapeError("方程只允许一元负号")
        return -_translate(node.operand, z3, symbols, constraints)
    if isinstance(node, ast.BinOp):
        return _translate_binary(node, z3, symbols, constraints)
    if isinstance(node, ast.Call):
        return _translate_call(node, z3, symbols, constraints)
    raise ShapeError(f"方程不允许 {type(node).__name__} 节点")


_BINARY_OPERATORS: dict[type, Callable[[Any, Any], Any]] = {
    ast.Add: lambda left, right: left + right,
    ast.Sub: lambda left, right: left - right,
    ast.Mult: lambda left, right: left * right,
    # z3-solver 5.5.0 no longer re-exports the ``Div``/``Mod`` helpers; the
    # overloaded operators are the same integer division and modulo.
    ast.FloorDiv: lambda left, right: left / right,
    ast.Mod: lambda left, right: left % right,
}


def _translate_binary(
    node: ast.BinOp,
    z3: Any,
    symbols: dict[str, Any],
    constraints: list[Any],
) -> Any:
    """Translate one binary arithmetic operation."""
    operator = _BINARY_OPERATORS.get(type(node.op))
    if operator is None:
        raise ShapeError(f"方程不允许运算符 {type(node.op).__name__}")
    left = _translate(node.left, z3, symbols, constraints)
    right = _translate(node.right, z3, symbols, constraints)
    return operator(left, right)


def _translate_call(
    node: ast.Call,
    z3: Any,
    symbols: dict[str, Any],
    constraints: list[Any],
) -> Any:
    """Translate ``broadcast(...)`` into a z3 constraint plus a value term."""
    function = node.func
    if not isinstance(function, ast.Name) or function.id != "broadcast":
        raise ShapeError("方程只允许 broadcast(...) 调用")
    if node.keywords or len(node.args) < 2:
        raise ShapeError("broadcast 需要至少两个位置参数")
    arguments = [
        _translate(argument, z3, symbols, constraints)
        for argument in node.args
    ]
    merged = arguments[0]
    for argument in arguments[1:]:
        constraints.append(
            z3.Or(merged == 1, argument == 1, merged == argument)
        )
        merged = z3.If(
            merged == 1, argument, z3.If(argument == 1, merged, merged)
        )
    return merged


def _model_value(model: Any, symbol: Any) -> int:
    """Read one integer assignment out of a z3 model."""
    return int(model.eval(symbol, model_completion=True).as_long())


def solve(
    equations: Sequence[str], limit_seconds: float = 2.0
) -> dict[str, int]:
    """Solve dimension equations and return every symbol's unique value.

    Raises :class:`SolverMissing` when z3 is not installed, :class:`Unsolved`
    when the equations have no solution, the search times out, or
    ``limit_seconds`` is not a finite positive number, and :class:`Ambiguous`
    when more than one assignment satisfies them.
    """
    timeout_milliseconds = _timeout_milliseconds(limit_seconds)
    try:
        z3 = _load_z3()
    except ImportError:
        raise SolverMissing("pip install vari_ai[solver]") from None
    symbols: dict[str, Any] = {}
    constraints: list[Any] = []
    solver = z3.Solver()
    solver.set("timeout", timeout_milliseconds)
    for equation in equations:
        left, right = _split(equation)
        solver.add(
            _translate(left, z3, symbols, constraints)
            == _translate(right, z3, symbols, constraints)
        )
    # Dimensions are non-negative, so a solution outside that domain is not a
    # usable one; keep every symbol inside it.
    for symbol in symbols.values():
        solver.add(symbol >= 0)
    for constraint in constraints:
        solver.add(constraint)
    result = solver.check()
    if result == z3.unsat:
        raise Unsolved("方程无解")
    if result != z3.sat:
        raise Unsolved("求解超时")
    model = solver.model()
    values = {
        name: _model_value(model, symbol) for name, symbol in symbols.items()
    }
    if values:
        solver.add(z3.Or(*[
            symbol != z3.IntVal(values[name])
            for name, symbol in symbols.items()
        ]))
        again = solver.check()
        if again == z3.sat:
            raise Ambiguous("方程有多解")
        if again != z3.unsat:
            raise Unsolved("求解超时")
    return values


__all__ = ["SOLVER_AVAILABLE", "solve"]
