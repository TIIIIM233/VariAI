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
}


def _translate_binary(
    node: ast.BinOp,
    z3: Any,
    symbols: dict[str, Any],
    constraints: list[Any],
) -> Any:
    """Translate one binary arithmetic operation."""
    left = _translate(node.left, z3, symbols, constraints)
    right = _translate(node.right, z3, symbols, constraints)
    if isinstance(node.op, ast.FloorDiv):
        # Python definedness: divisor != 0. z3 Div/Mod match Python for a positive
        # divisor; for b < 0, a//b = (-a)//(-b), switched by sign If.
        constraints.append(right != 0)
        return z3.If(right < 0, (-left) / (-right), left / right)
    if isinstance(node.op, ast.Mod):
        constraints.append(right != 0)
        return z3.If(right < 0, -((-left) % (-right)), left % right)
    operator = _BINARY_OPERATORS.get(type(node.op))
    if operator is None:
        raise ShapeError(f"方程不允许运算符 {type(node.op).__name__}")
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
    # Free dimension symbols are positive base axes. Literal values, including
    # concrete 0, are IntVals rather than symbols, so 0 = 0 is unaffected; a free
    # symbol forced to 0 is outside the positive shape domain.
    for symbol in symbols.values():
        solver.add(symbol >= 1)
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


_PROVE_OPS = ("==", "!=", "<", "<=", ">", ">=")

_PROVE_CACHE_MAX = 256
_PROVE_MAX_SIDE = 512
_PROVE_CACHE: dict[tuple[str, str, str], bool | None] = {}


def _prove_compare_term(left: Any, op: str, right: Any) -> Any:
    if op == "==":
        return left == right
    if op == "!=":
        return left != right
    if op == "<":
        return left < right
    if op == "<=":
        return left <= right
    if op == ">":
        return left > right
    return left >= right


def _unguarded_division(node: ast.expr) -> bool:
    # Safe only for a structurally positive divisor: positive int literal or a
    # base Name (>= 1). Compound/zero/negative divisors are unguarded; callers
    # return None rather than assuming nonzero to force a proof.
    for child in ast.walk(node):
        if isinstance(child, ast.BinOp) and isinstance(child.op, (ast.FloorDiv, ast.Mod)):
            divisor = child.right
            if isinstance(divisor, ast.Name):
                continue
            if (
                isinstance(divisor, ast.Constant)
                and type(divisor.value) is int
                and not isinstance(divisor.value, bool)
                and divisor.value > 0
            ):
                continue
            return True
    return False


def _parse_proof_side(side: int | str) -> ast.expr:
    if isinstance(side, bool):
        raise ShapeError("证明表达式不允许布尔值")
    if isinstance(side, int):
        return _parse_expression(str(side))
    if isinstance(side, str):
        return _parse_expression(side)
    raise ShapeError(f"证明表达式必须是 int 或 str，收到 {type(side).__name__}")


def prove_condition(
    left: int | str,
    op: str,
    right: int | str,
    *,
    limit_seconds: float = 0.05,
) -> bool | None:
    """Prove one comparison under the positive base dimension domain.

    True if forced, False if impossible, else None (missing z3, timeout/unknown,
    empty premise domain, unguarded // or % divisor, or contingency). A model is
    not a proof; independent Names are not distinct; equal Names share a symbol.
    """
    if op not in _PROVE_OPS:
        raise ShapeError(f"不支持的比较运算符: {op!r}")
    if (isinstance(left, str) and len(left) > _PROVE_MAX_SIDE) or (
        isinstance(right, str) and len(right) > _PROVE_MAX_SIDE
    ):
        return None

    left_ast = _parse_proof_side(left)
    right_ast = _parse_proof_side(right)
    if _unguarded_division(left_ast) or _unguarded_division(right_ast):
        return None

    left_key = left if isinstance(left, str) else str(left)
    right_key = right if isinstance(right, str) else str(right)
    cache_key = (left_key, op, right_key)

    try:
        z3 = _load_z3()
    except ImportError:
        return None

    if cache_key in _PROVE_CACHE:
        return _PROVE_CACHE[cache_key]

    try:
        timeout_ms = _timeout_milliseconds(limit_seconds)
    except Exception:
        return None

    symbols: dict[str, Any] = {}
    constraints: list[Any] = []
    try:
        left_term = _translate(left_ast, z3, symbols, constraints)
        right_term = _translate(right_ast, z3, symbols, constraints)
    except ShapeError:
        raise
    except Exception:
        return None

    solver = z3.Solver()
    solver.set("timeout", timeout_ms)

    assumptions: list[Any] = []
    # Base symbols are positive; derived terms and concrete literals (incl. 0)
    # are not bounded, so derived/concrete zero is never forced positive.
    for symbol in symbols.values():
        assumptions.append(symbol >= 1)
    # broadcast(...) premises become Or(...) constraints and must not be dropped.
    assumptions.extend(constraints)

    result: bool | None = None
    try:
        if assumptions:
            solver.add(*assumptions)
        base = solver.check()
        if base != z3.sat:
            # unknown/timeout, or an inconsistent/empty premise domain: never
            # prove by vacuous unsat-of-negation over an empty assumption set.
            return None

        condition = _prove_compare_term(left_term, op, right_term)

        solver.push()
        solver.add(z3.Not(condition))
        counterexample = solver.check()
        solver.pop()
        if counterexample == z3.unsat:
            result = True
        elif counterexample == z3.unknown:
            return None
        else:
            # A satisfiable counterexample only blocks True; it is not proof of
            # False. Prove False only if the condition itself is impossible.
            solver.push()
            solver.add(condition)
            impossible = solver.check()
            solver.pop()
            if impossible == z3.unsat:
                result = False
            elif impossible == z3.unknown:
                return None
            else:
                result = None
    except ShapeError:
        raise
    except Exception:
        return None

    # Reaching here with result None means both the counterexample and the
    # condition were satisfiable (a stable contingency); cache it. Timeout,
    # unknown, missing z3 and unguarded divisors return early and are not cached.
    if len(_PROVE_CACHE) >= _PROVE_CACHE_MAX:
        _PROVE_CACHE.pop(next(iter(_PROVE_CACHE)), None)
    _PROVE_CACHE[cache_key] = result
    return result


__all__ = ["SOLVER_AVAILABLE", "solve", "prove_condition"]
