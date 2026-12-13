"""Stateless sample operations on shapes and nested Python lists."""

from __future__ import annotations

import operator
from copy import deepcopy

from .shape import Shape, resolve_dim
from .variable import Data

ELEMENTWISE = {"add": operator.add, "mul": operator.mul}


def check_ports(op: str, inputs: int, outputs: int, axis: int | None) -> None:
    if axis is not None and type(axis) is not int:
        raise TypeError("axis must be an integer")
    if op in ELEMENTWISE:
        valid = (inputs, outputs) == (2, 1) and axis is None
    elif op == "concat":
        valid = inputs >= 2 and outputs == 1
    elif op == "split":
        valid = inputs == 1 and outputs >= 2
    else:
        raise ValueError(f"unknown operation: {op!r}")
    if not valid:
        raise ValueError(f"invalid ports or axis for {op}")


def _width(size: int, count: int) -> int:
    width, remainder = divmod(size, count)
    if remainder:
        raise ValueError(f"cannot split dimension {size} evenly into {count}")
    return width


def infer_shapes(op: str, shapes: tuple[Shape, ...], count: int, axis: int) -> tuple[Shape, ...]:
    first = shapes[0]
    if op in ELEMENTWISE:
        second = shapes[1]
        if first and second and first != second:
            raise ValueError(f"{op} requires equal shapes or a scalar: {shapes}")
        return (first or second,)

    if not -len(first) <= axis < len(first):
        raise ValueError(f"invalid axis {axis} for shape {first}")
    axis %= len(first)
    before, dim, after = first[:axis], first[axis], first[axis + 1:]
    if op == "concat":
        for shape in shapes[1:]:
            if len(shape) != len(first) or shape[:axis] != before or shape[axis + 1:] != after:
                raise ValueError(f"incompatible shapes for concat on axis {axis}: {shapes}")
            dim = resolve_dim(f"({dim}) + ({shape[axis]})")
        return ((*before, dim, *after),)

    width = _width(dim, count) if isinstance(dim, int) else resolve_dim(f"({dim}) // {count}")
    return ((*before, width, *after),) * count


def _elementwise(fn, a: Data, b: Data) -> Data:
    if isinstance(a, list) and isinstance(b, list):
        return [_elementwise(fn, x, y) for x, y in zip(a, b, strict=True)]
    if isinstance(a, list):
        return [_elementwise(fn, x, b) for x in a]
    if isinstance(b, list):
        return [_elementwise(fn, a, y) for y in b]
    return fn(a, b)


def _concat(parts, axis: int) -> list:
    if axis == 0:
        return [deepcopy(item) for part in parts for item in part]
    return [_concat(row, axis - 1) for row in zip(*parts, strict=True)]


def _split(data: list, count: int, axis: int) -> tuple[list, ...]:
    if axis == 0:
        width = _width(len(data), count)
        return tuple(deepcopy(data[i * width:(i + 1) * width]) for i in range(count))
    parts = tuple([] for _ in range(count))
    for row in data:
        for part, chunk in zip(parts, _split(row, count, axis - 1), strict=True):
            part.append(chunk)
    return parts


def compute(op: str, inputs: tuple[Data, ...], count: int, axis: int) -> tuple[Data, ...]:
    if op in ELEMENTWISE:
        return (_elementwise(ELEMENTWISE[op], *inputs),)
    if op == "concat":
        return (_concat(inputs, axis),)
    return _split(inputs[0], count, axis)
