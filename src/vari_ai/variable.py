"""A variable is a name, a dtype and a symbolic shape."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Self

from ._util import as_sequence, check_identifier, fields
from .shape import Shape, resolve_shape


@dataclass(slots=True)
class Variable:
    """Shared by reference: updating one variable updates every reader."""

    name: str
    dtype: str
    shape: Shape = ()

    def __post_init__(self) -> None:
        check_identifier(self.name, "variable name")
        check_identifier(self.dtype, "dtype")
        resolve_shape(self.shape)

    def resolve_shape(self, symbols: Mapping[str, int] | None = None) -> Shape:
        """Resolve known dimensions without specializing the stored formula."""
        return resolve_shape(self.shape, symbols)

    def set_shape(self, shape: Shape, dtype: str | None = None) -> None:
        """Update in place so every reader keeps the same reference."""
        if dtype is not None:
            check_identifier(dtype, "dtype")
            self.dtype = dtype
        self.shape = resolve_shape(shape)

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
