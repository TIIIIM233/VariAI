"""Variable descriptor."""

from __future__ import annotations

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
