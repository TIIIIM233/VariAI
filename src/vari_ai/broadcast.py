"""Read-only broadcasting for variables and scalar functions."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import replace
from itertools import repeat
from typing import TypeVar

from .shape import Shape, broadcast_shape, resolve_shape
from .variable import BaseVariable, Data, Number, _number

V = TypeVar("V", bound=BaseVariable)


def broadcast(
    source: V, shape: Shape, *, name: str | None = None, symbols: Mapping[str, int] | None = None,
) -> V:
    """Return a new variable expanded to shape, leaving source and its rows untouched."""
    (original,) = BaseVariable.input_shapes(source)
    sizes = BaseVariable.bind_shapes((source,), symbols, partial=True)
    target = resolve_shape(shape, sizes)
    if any(isinstance(d, str) for d in target):
        raise ValueError(f"unresolved broadcast target {target}")
    original = resolve_shape(original, sizes)
    if any(isinstance(d, str) for d in original):
        # Use observed extents without solving compound expressions for symbols.
        actual = source.data_shape
        original = actual + original[len(actual):]
    if broadcast_shape(original, target) != target:
        raise ValueError(f"cannot broadcast {original} to {target}")
    return replace(
        source, name=f"{source.name}_broadcast" if name is None else name,
        shape=resolve_shape(shape), data=_map(lambda x: x, target, source),
    )


def map_broadcast(fn: Callable[..., Number], *inputs: BaseVariable) -> Data:
    """Map a scalar rule without materializing an expanded copy of each input."""
    if not callable(fn):
        raise TypeError("fn must be callable")
    shape = broadcast_shape(*BaseVariable.input_shapes(*inputs))
    sizes = BaseVariable.bind_shapes(inputs, partial=True)
    return _map(fn, resolve_shape(shape, sizes), *inputs)


def _map(fn: Callable[..., Number], shape: Shape, *inputs: BaseVariable) -> Data:
    # Pad only the leading axes. Singleton rows are read repeatedly, not copied.
    aligned = []
    for x in inputs:
        value = x.data
        for _ in range(len(shape) - len(x.shape)):
            value = [value]
        aligned.append(value)

    def visit(axis, *values):
        if axis == len(shape):
            return _number(fn(*values))
        width = shape[axis]
        if isinstance(width, str):  # A compound dimension may lack a local binding.
            width = next((len(v) for v in values if len(v) != 1), 1)
        if any(len(v) not in (1, width) for v in values):
            raise ValueError(f"cannot broadcast input sizes on axis {axis}")
        rows = (repeat(v[0], width) if len(v) == 1 else v for v in values)
        return [visit(axis + 1, *row) for row in zip(*rows, strict=True)]

    return visit(0, *aligned)
