"""Mutable variables own both the symbolic description and the sample data."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable, Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from itertools import repeat
from math import isfinite
from typing import Self

from ._util import as_sequence, check_identifier, fields
from .shape import Shape, broadcast_shape, resolve_shape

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
        """Infer the broadcast shape without touching any input data."""
        shape = broadcast_shape(*self.input_shapes(*inputs))
        self.set_spec(shape, inputs[0].dtype)

    def broadcast(
        self, source: BaseVariable, shape: Shape, *, symbols: Mapping[str, int] | None = None,
    ) -> None:
        """Write an independent copy of source expanded to exactly shape."""
        self._broadcast(lambda value: value, (source,), shape, symbols)

    def apply(self, fn: Callable[..., Number], *inputs: BaseVariable) -> None:
        """Map a scalar function over the common broadcast shape."""
        self._broadcast(fn, inputs)

    def _broadcast(
        self, fn: Callable[..., Number], inputs: tuple[BaseVariable, ...],
        shape: Shape | None = None, symbols: Mapping[str, int] | None = None,
    ) -> None:
        if any(x is self for x in inputs):
            raise ValueError("cannot overwrite an input variable")
        self.data = None
        if not callable(fn):
            raise TypeError("fn must be callable")
        if shape is None:
            self.infer_elementwise(*inputs)
            sizes = self.bind_shapes(inputs, partial=True)
            target = self.resolve_shape(sizes)
        else:
            (source,) = self.input_shapes(*inputs)
            sizes = self.bind_shapes(inputs, symbols, partial=True)
            target = resolve_shape(shape, sizes)
            if any(isinstance(d, str) for d in target):
                raise ValueError(f"unresolved broadcast target {target}")
            source = resolve_shape(source, sizes)
            if any(isinstance(d, str) for d in source):
                # Use observed extents without solving compound expressions for symbols.
                actual = inputs[0].data_shape
                source = actual + source[len(actual):]
            if broadcast_shape(source, target) != target:
                raise ValueError(f"cannot broadcast {source} to {target}")
            self.set_spec(shape, inputs[0].dtype)
        self.data = self._map(fn, target, *inputs)

    @abstractmethod
    def _map(self, fn: Callable[..., Number], shape: Shape, *inputs: BaseVariable) -> Data:
        """Apply fn to scalar values aligned to shape in this storage format."""

    @abstractmethod
    def add(self, left: BaseVariable, right: BaseVariable) -> None:
        """Write left + right using the broadcast shape."""

    @abstractmethod
    def sub(self, left: BaseVariable, right: BaseVariable) -> None:
        """Write left - right using the broadcast shape."""

    @abstractmethod
    def mul(self, left: BaseVariable, right: BaseVariable) -> None:
        """Write left * right using the broadcast shape."""

    @abstractmethod
    def div(self, left: BaseVariable, right: BaseVariable) -> None:
        """Write left / right using the broadcast shape."""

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
            # Empty lists expose no axes after the first zero-length dimension.
            if len(shape) != len(actual) and not (actual[-1:] == (0,) and len(actual) < len(shape)):
                raise ValueError(f"{var.name}: expected shape {shape}, got {actual}")
            for dim, size in zip(shape, actual):
                if isinstance(dim, str) and dim.isidentifier():
                    sizes.setdefault(dim, size)
            checks.append((var.name, shape, actual))

        for name, shape, actual in checks:
            expected = resolve_shape(shape, sizes)
            if not partial and any(isinstance(d, str) for d in expected[len(actual):]):
                raise ValueError(f"{name}: unresolved dimension after empty axis in {expected}")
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

    def add(self, left: BaseVariable, right: BaseVariable) -> None:
        from .module import Add

        self.apply(Add.math, left, right)

    def sub(self, left: BaseVariable, right: BaseVariable) -> None:
        from .module import Sub

        self.apply(Sub.math, left, right)

    def mul(self, left: BaseVariable, right: BaseVariable) -> None:
        from .module import Mul

        self.apply(Mul.math, left, right)

    def div(self, left: BaseVariable, right: BaseVariable) -> None:
        from .module import Div

        self.apply(Div.math, left, right)

    @property
    def data_shape(self) -> tuple[int, ...] | None:
        if self.data is None:
            return None
        actual = _data_shape(self.data)
        if actual[-1:] == (0,) and len(actual) < len(self.shape):
            tail = self.resolve_shape()[len(actual):]
            if all(isinstance(d, int) for d in tail):
                return actual + tail
        return actual

    def _map(self, fn: Callable[..., Number], shape: Shape, *inputs: BaseVariable) -> Data:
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
