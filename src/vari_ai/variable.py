"""Mutable variables own both the symbolic description and the sample data."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from math import isfinite

from ._util import as_sequence, check_identifier, fields
from .shape import Shape, resolve_shape

Data = int | float | list["Data"]


def _data_shape(data: Data) -> tuple[int, ...]:
    if isinstance(data, list):
        if not data:
            return (0,)
        items = iter(data)
        child = _data_shape(next(items))
        if any(_data_shape(item) != child for item in items):
            raise ValueError("ragged data: all items must have the same shape")
        return (len(data), *child)
    if type(data) not in (int, float):
        raise TypeError("data must contain only numbers and lists")
    if isinstance(data, float) and not isfinite(data):
        raise ValueError("sample data must be finite")
    return ()


@dataclass(slots=True)
class Variable:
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

    def visualize(self, *, limit: int = 12) -> str:
        from .visualize import visualize

        return visualize(self, limit=limit)

    @property
    def data_shape(self) -> tuple[int, ...] | None:
        return None if self.data is None else _data_shape(self.data)

    def to_dict(self, *, include_data: bool = True) -> dict[str, object]:
        self.validate()
        result = {"name": self.name, "dtype": self.dtype, "shape": list(self.shape)}
        if include_data and self.data is not None:
            result["data"] = deepcopy(self.data)
        return result

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Variable:
        data = fields(data, {"name", "dtype"}, ("shape", "data"))
        shape = as_sequence(data.get("shape", ()), "shape")
        return cls(data["name"], data["dtype"], shape, deepcopy(data.get("data")))

    @staticmethod
    def bind_shapes(
        variables: Iterable[Variable], symbols: Mapping[str, int] | None = None, *, partial: bool = False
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
