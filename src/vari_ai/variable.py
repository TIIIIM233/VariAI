"""Variable descriptor."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class Variable:
    """A name, dtype, and symbolic shape."""

    name: str
    dtype: str
    shape: tuple[int | str, ...] = ()

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not self.name.isidentifier():
            raise ValueError(f"invalid variable name: {self.name!r}")
        if not isinstance(self.dtype, str) or not self.dtype.isidentifier():
            raise ValueError(f"invalid dtype: {self.dtype!r}")
        if not isinstance(self.shape, tuple):
            raise TypeError("shape must be a tuple")
        for axis, dim in enumerate(self.shape):
            if isinstance(dim, bool) or not isinstance(dim, (int, str)):
                raise TypeError(f"shape[{axis}] must be int or str")
            if isinstance(dim, int) and dim < 0:
                raise ValueError(f"shape[{axis}] must be non-negative")
            if isinstance(dim, str) and not dim.isidentifier():
                raise ValueError(f"shape[{axis}] is not a valid symbol: {dim!r}")

    def to_dict(self) -> dict[str, object]:
        return {"name": self.name, "dtype": self.dtype, "shape": list(self.shape)}

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Variable:
        if not isinstance(data, Mapping):
            raise TypeError("data must be a mapping")
        try:
            name = data["name"]
            dtype = data["dtype"]
        except KeyError as exc:
            raise ValueError(f"missing field: {exc.args[0]}") from exc
        shape = data.get("shape", ())
        if not isinstance(shape, (list, tuple)):
            raise TypeError("shape must be a list or tuple")
        return cls(name, dtype, tuple(shape))
