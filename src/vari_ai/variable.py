"""Variable descriptor for the model builder."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import TypeAlias

Dim: TypeAlias = int | str
Shape: TypeAlias = tuple[Dim, ...]


@dataclass(frozen=True, slots=True)
class Variable:
    """A named value with a dtype and a symbolic shape."""

    name: str
    dtype: str
    shape: Shape = ()

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not self.name.isidentifier():
            raise ValueError(f"invalid variable name: {self.name!r}")
        if not isinstance(self.dtype, str) or not self.dtype.isidentifier():
            raise ValueError(f"invalid dtype: {self.dtype!r}")
        if not isinstance(self.shape, tuple):
            raise TypeError("shape must be a tuple")
        for axis, dim in enumerate(self.shape):
            if isinstance(dim, bool):
                raise TypeError(f"shape[{axis}] cannot be bool")
            if isinstance(dim, int):
                if dim < 0:
                    raise ValueError(f"shape[{axis}] must be non-negative")
            elif isinstance(dim, str):
                if not dim.isidentifier():
                    raise ValueError(f"shape[{axis}] is not a valid symbol: {dim!r}")
            else:
                raise TypeError(f"shape[{axis}] must be int or str")

    @property
    def rank(self) -> int:
        return len(self.shape)

    @property
    def is_scalar(self) -> bool:
        return not self.shape

    @property
    def symbols(self) -> tuple[str, ...]:
        return tuple(dim for dim in self.shape if isinstance(dim, str))

    @property
    def is_concrete(self) -> bool:
        return all(isinstance(dim, int) for dim in self.shape)

    def to_dict(self) -> dict[str, object]:
        return {"name": self.name, "dtype": self.dtype, "shape": list(self.shape)}

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Variable:
        try:
            name = data["name"]
            dtype = data["dtype"]
        except KeyError as exc:
            raise ValueError(f"missing field: {exc.args[0]}") from exc
        shape = data.get("shape", ())
        if not isinstance(shape, (list, tuple)):
            raise TypeError("shape must be a list or tuple")
        return cls(name, dtype, tuple(shape))
