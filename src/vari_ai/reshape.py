"""Pure target-shape inference for the restricted DSL ``reshape`` helper.

The helper is deliberately independent from :mod:`vari_ai.shape_ops`: it takes
already-parsed tuples of dimensions, validates the target, checks element-count
conservation with three-valued dimension proofs, and returns a resolved tuple.
No user text is executed and no shape is guessed: an unprovable comparison is
always reported instead of being treated as equality or floor division.
"""

from __future__ import annotations

from .errors import ShapeError
from .shape import Dim, resolve_dim
from .solver import prove_condition
from .symbolic import compare_dims

__all__ = ["reshape_shape"]


def _decide(left: Dim, op: str, right: Dim) -> bool | None:
    """Return the three-valued proof outcome for one dimension comparison."""
    decided = compare_dims(left, op, right)
    if decided is not None:
        return decided
    try:
        return prove_condition(left, op, right)
    except ShapeError:
        # A malformed or over-budget comparison cannot be treated as proof.
        return None


def _axis(dim: object, label: str, index: int, *, allow_zero: bool) -> Dim:
    where = f"reshape {label}形状第 {index + 1} 项"
    if isinstance(dim, bool) or not isinstance(dim, (int, str)):
        raise ShapeError(
            f"{where}必须是整数或符号维度表达式，收到 {type(dim).__name__}"
        )
    if type(dim) is int:
        if dim < 0:
            hint = "；-1 只能作为单个推断占位" if label == "目标" else ""
            raise ShapeError(f"{where}不能为负值（实际 {dim}{hint}）")
        if dim == 0 and not allow_zero:
            raise ShapeError(
                f"{where}必须大于 0，不能为 0（仅允许单个 -1 作为推断占位）"
            )
        return dim
    try:
        resolved = resolve_dim(dim)
    except ShapeError as exc:
        raise ShapeError(f"{where}不是合法维度表达式: {exc.message}") from None
    except (TypeError, RecursionError) as exc:
        raise ShapeError(f"{where}不是合法维度表达式: {exc}") from None
    if type(resolved) is int:
        return _axis(resolved, label, index, allow_zero=allow_zero)
    if not isinstance(resolved, str):  # defensive: resolve_dim returns int | str
        raise ShapeError(f"{where}不是合法维度表达式")
    if allow_zero:
        if _decide(resolved, "<", 0) is True:
            raise ShapeError(f"{where}不能为负值（实际表达式 {resolved}）")
    else:
        # Every non-placeholder target axis itself must be proven positive;
        # a positive total product never excuses a possibly zero/negative axis.
        positive = _decide(resolved, ">", 0)
        if positive is not True:
            if positive is False:
                raise ShapeError(f"{where}不可能为正（实际表达式 {resolved}）")
            raise ShapeError(f"{where}无法证明为正（实际表达式 {resolved}）")
    return resolved


def _product(dims: tuple[Dim, ...]) -> Dim:
    """Return the canonical element count for a shape, with the scalar total 1."""
    coefficient = 1
    factors: list[str] = []
    for dim in dims:
        if type(dim) is int:
            coefficient *= dim
        else:
            factors.append(dim)
    if coefficient == 0:
        return 0
    if not factors:
        return coefficient
    pieces = [] if coefficient == 1 else [str(coefficient)]
    # Parenthesise every symbolic axis so sums and divisions keep their grouping.
    pieces.extend(f"({factor})" for factor in factors)
    try:
        return resolve_dim(" * ".join(pieces))
    except ShapeError as exc:
        raise ShapeError(f"reshape 无法计算元素总量: {exc.message}") from None


def _with_missing(target_dims: tuple[Dim, ...], index: int, value: Dim) -> tuple[Dim, ...]:
    items = list(target_dims)
    items.insert(index, value)
    return tuple(items)


def _infer_missing(total: Dim, known: Dim) -> Dim:
    """Infer the one -1 axis; every target axis was proven positive."""
    try:
        quotient = resolve_dim(f"({total}) // ({known})")
    except ShapeError as exc:
        raise ShapeError(f"reshape 无法推断 -1 维度: {exc.message}") from None
    quotient = _axis(quotient, "推断目标", 0, allow_zero=True)
    # The known product is proven positive, so floor(T/K)*K == T iff K divides T.
    # This is the single divisibility check; never accept an unproven floor.
    remainder = _product((quotient, known))
    verdict = _decide(remainder, "==", total)
    if verdict is True:
        return quotient
    if verdict is False:
        raise ShapeError(
            f"reshape 输入元素总量 {total} 不能被目标已知维度乘积 {known} "
            "整除（-1 推断不成立）"
        )
    raise ShapeError(
        f"reshape 无法证明输入元素总量 {total} 能被目标已知维度乘积 {known} "
        "整除（-1 推断不成立）"
    )


def reshape_shape(input_shape: tuple, target_shape: tuple) -> tuple:
    """Resolve ``target_shape`` for an explicit reshape of ``input_shape``.

    ``input_shape`` and ``target_shape`` are already-parsed tuples of dimensions;
    target dimensions may contain symbolic expressions and at most one integer
    ``-1`` placeholder. Target axes must be positive (a zero or negative target
    is rejected; only the single ``-1`` placeholder is allowed). A zero input
    axis may infer the missing target axis as ``0``. Empty tuples denote scalar
    shapes with total ``1``. Every total/divisibility relation must be proven;
    unknown or non-divisible cases raise :class:`~vari_ai.errors.ShapeError`.
    """
    if not isinstance(input_shape, tuple):
        raise ShapeError(
            f"reshape 输入形状必须是维度元组，收到 {type(input_shape).__name__}"
        )
    if not isinstance(target_shape, tuple):
        raise ShapeError(
            f"reshape 目标形状必须是维度元组，收到 {type(target_shape).__name__}"
        )
    placeholders = [
        index for index, dim in enumerate(target_shape)
        if type(dim) is int and dim == -1
    ]
    if len(placeholders) > 1:
        raise ShapeError(
            f"reshape 目标形状只能包含一个 -1 推断占位，实际有 {len(placeholders)} 个"
        )
    placeholder = placeholders[0] if placeholders else None

    input_dims = tuple(
        _axis(dim, "输入", index, allow_zero=True)
        for index, dim in enumerate(input_shape)
    )
    target_items: list[Dim] = []
    for index, dim in enumerate(target_shape):
        if index == placeholder:
            continue
        target_items.append(_axis(dim, "目标", index, allow_zero=False))
    target_dims = tuple(target_items)

    total = _product(input_dims)
    known = _product(target_dims)

    if placeholder is None:
        verdict = _decide(total, "==", known)
        if verdict is not True:
            if verdict is False:
                raise ShapeError(
                    f"reshape 输入与目标的元素总量不相等"
                    f"（输入乘积 {total}，目标乘积 {known}）"
                )
            raise ShapeError(
                f"reshape 无法证明输入与目标的元素总量相等"
                f"（输入乘积 {total}，目标乘积 {known}）"
            )
        return target_dims

    # Every non-placeholder target axis was individually proven positive, so
    # their product is already proven positive without another solver call.
    if _decide(total, "==", 0) is True:
        # A zero input extent is allowed to infer a zero missing axis.
        inferred: Dim = 0
    else:
        inferred = _infer_missing(total, known)
    return _with_missing(target_dims, placeholder, inferred)
