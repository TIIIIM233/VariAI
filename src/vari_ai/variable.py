"""Mutable variables own both the symbolic description and the sample data."""

from __future__ import annotations

import operator
from abc import ABC, abstractmethod
from collections.abc import Callable, Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from itertools import repeat
from math import isfinite
from typing import Self

from ._util import as_sequence, check_identifier, fields
from .shape import Shape, resolve_shape

Number = int | float
Data = Number | list["Data"]


def _data_shape(data: Data) -> tuple[int, ...]:
    if isinstance(data, list):
        if not data:
            return (0,)
        items = iter(data)
        child = _data_shape(next(items))
        if any(_data_shape(item) != child for item in items):
            raise ValueError("ragged data: all items must have the same shape")
        return (len(data), *child)
    _number(data)
    return ()


def _number(value: Number) -> Number:
    if type(value) not in (int, float):
        raise TypeError("a scalar must be an int or float")
    if isinstance(value, float) and not isfinite(value):
        raise ValueError("sample data must be finite")
    return value


@dataclass(slots=True)
class BaseVariable(ABC):
    """A symbolic shape survives changes of the concrete data between runs."""

    name: str
    dtype: str
    shape: Shape = ()
    data: Data | None = None

    def __post_init__(self) -> None:
        self.validate()

    def validate(self) -> None:
        check_identifier(self.name, "variable name")
        check_identifier(self.dtype, "dtype")
        if self.data is None:
            self.resolve_shape()
        else:
            self.bind_shapes((self,), partial=True)

    def resolve_shape(self, symbols: Mapping[str, int] | None = None) -> Shape:
        """Resolve known dimensions without specializing the stored formula."""
        return resolve_shape(self.shape, symbols)

    def set_spec(self, shape: Shape, dtype: str) -> None:
        """Keep the same variable, dropping data only when its contract changes."""
        check_identifier(dtype, "dtype")
        shape = resolve_shape(shape)
        if (self.dtype, self.shape) != (dtype, shape):
            self.data = None
            self.dtype, self.shape = dtype, shape

    def normalize_axis(self, axis: int | None) -> int:
        axis = 0 if axis is None else axis
        if type(axis) is not int:
            raise TypeError("axis must be an integer")
        rank = len(self.shape)
        if not -rank <= axis < rank:
            raise ValueError(f"invalid axis {axis} for shape {self.shape}")
        return axis % rank

    @staticmethod
    def input_shapes(*inputs: BaseVariable) -> tuple[Shape, ...]:
        if not inputs:
            raise ValueError("at least one input is required")
        if not all(isinstance(x, BaseVariable) for x in inputs):
            raise TypeError("inputs must be variables")
        if any(x.dtype != inputs[0].dtype for x in inputs):
            raise ValueError("input dtypes must be equal")
        return tuple(x.resolve_shape() for x in inputs)

    def infer_elementwise(self, *inputs: BaseVariable) -> None:
        """Infer a shared shape with scalar broadcasting, without reading data."""
        shapes = self.input_shapes(*inputs)
        shape = next((s for s in shapes if s), ())
        if any(s and s != shape for s in shapes):
            raise ValueError(f"expected equal shapes or scalars, got {shapes}")
        self.set_spec(shape, inputs[0].dtype)

    def apply(self, fn: Callable[..., Number], *inputs: BaseVariable) -> None:
        """Map a scalar function over inputs, writing only to this variable."""
        if any(x is self for x in inputs):
            raise ValueError("cannot overwrite an input variable")
        self.data = None
        if not callable(fn):
            raise TypeError("fn must be callable")
        self.infer_elementwise(*inputs)
        self.bind_shapes(inputs, partial=True)
        self.data = self._map(fn, *(x.data for x in inputs))

    @abstractmethod
    def _map(self, fn: Callable[..., Number], *values: Data) -> Data:
        """Apply fn to corresponding scalar values in this storage format."""

    def add(self, left: BaseVariable, right: BaseVariable) -> None:
        self.apply(operator.add, left, right)

    def mul(self, left: BaseVariable, right: BaseVariable) -> None:
        self.apply(operator.mul, left, right)

    def visualize(self, *, limit: int = 12) -> str:
        from .visualize import visualize

        return visualize(self, limit=limit)

    @property
    @abstractmethod
    def data_shape(self) -> tuple[int, ...] | None:
        """Return the shape of the current data, or None when not populated."""

    def to_dict(self, *, include_data: bool = True) -> dict[str, object]:
        self.validate()
        result = {"name": self.name, "dtype": self.dtype, "shape": list(self.shape)}
        if include_data and self.data is not None:
            result["data"] = deepcopy(self.data)
        return result

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Self:
        data = fields(data, {"name", "dtype"}, ("shape", "data"))
        shape = as_sequence(data.get("shape", ()), "shape")
        return cls(data["name"], data["dtype"], shape, deepcopy(data.get("data")))

    @staticmethod
    def bind_shapes(
        variables: Iterable[BaseVariable], symbols: Mapping[str, int] | None = None, *,
        partial: bool = False,
    ) -> dict[str, int]:
        """Bind bare names across variables first, then check compound dimensions."""
        sizes = dict(symbols or {})
        checks = []
        for var in variables:
            actual = var.data_shape
            if actual is None:
                raise ValueError(f"{var.name}: missing data")
            shape = var.resolve_shape()
            if len(shape) != len(actual):
                raise ValueError(f"{var.name}: expected shape {shape}, got {actual}")
            for dim, size in zip(shape, actual):
                if isinstance(dim, str) and dim.isidentifier():
                    sizes.setdefault(dim, size)
            checks.append((var.name, shape, actual))

        for name, shape, actual in checks:
            expected = resolve_shape(shape, sizes)
            for dim, size in zip(expected, actual):
                if isinstance(dim, str):
                    if not partial:
                        raise ValueError(f"{name}: unresolved dimension {dim!r}")
                elif dim != size:
                    raise ValueError(f"{name}: expected shape {expected}, got {actual}")
        return sizes


class Variable(BaseVariable):
    """Default storage: numbers and rectangular nested Python lists."""

    __slots__ = ()

    @property
    def data_shape(self) -> tuple[int, ...] | None:
        return None if self.data is None else _data_shape(self.data)

    def _map(self, fn: Callable[..., Number], *values: Data) -> Data:
        width = next((len(v) for v in values if isinstance(v, list)), None)
        if width is None:
            return _number(fn(*values))
        rows = (v if isinstance(v, list) else repeat(v, width) for v in values)
        return [self._map(fn, *row) for row in zip(*rows, strict=True)]
