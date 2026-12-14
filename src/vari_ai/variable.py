"""A variable is a name, a dtype and a symbolic shape."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Self

from ._util import as_sequence, check_identifier, fields
from .shape import Shape, resolve_shape


@dataclass(slots=True)
class Variable:
    """Two modules share one object; updating it updates every reader."""

    name: str
    dtype: str
    shape: Shape = ()

    def __post_init__(self) -> None:
        check_identifier(self.name, "variable name")
        check_identifier(self.dtype, "dtype")
        self.resolve_shape()

    def resolve_shape(self, symbols: Mapping[str, int] | None = None) -> Shape:
        """Resolve known dimensions without specializing the stored formula."""
        return resolve_shape(self.shape, symbols)

    def set_spec(self, shape: Shape, dtype: str) -> None:
        """Update this object so every reader keeps the same reference."""
        check_identifier(dtype, "dtype")
        self.dtype, self.shape = dtype, resolve_shape(shape)

    def normalize_axis(self, axis: int | None) -> int:
        axis = 0 if axis is None else axis
        if type(axis) is not int:
            raise TypeError("axis must be an integer")
        rank = len(self.shape)
        if not -rank <= axis < rank:
            raise ValueError(f"invalid axis {axis} for shape {self.shape}")
        return axis % rank

    def to_dict(self) -> dict[str, object]:
        return {"name": self.name, "dtype": self.dtype, "shape": list(self.shape)}

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Self:
        data = fields(data, {"name", "dtype"}, ("shape",))
        shape = as_sequence(data.get("shape", ()), "shape")
        return cls(data["name"], data["dtype"], shape)
