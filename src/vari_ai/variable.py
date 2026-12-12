"""Minimal variable descriptor for the model builder."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TypeAlias

Dim: TypeAlias = int | str
Shape: TypeAlias = tuple[Dim, ...]


@dataclass(frozen=True, slots=True)
class Variable:
    """A named value with a dtype and a symbolic shape.

    Args:
        name: Variable name.
        dtype: Data type, for example ``"float32"``.
        shape: One entry per axis. An entry is either a fixed non-negative
            integer or a symbol name such as ``"B"``, ``"N_o"``, or ``"H"``.
            ``()`` denotes a scalar.

    Example:
        >>> Variable("P", "float32", ("B", "N_o", "H", 2))
        Variable(name='P', dtype='float32', shape=('B', 'N_o', 'H', 2))
    """

    name: str
    dtype: str
    shape: Shape = ()

    def __post_init__(self) -> None:
        if not self.name or not self.name.isidentifier():
            raise ValueError(f"invalid variable name: {self.name!r}")
        if not self.dtype or not self.dtype.isidentifier():
            raise ValueError(f"invalid dtype: {self.dtype!r}")
        for axis, dim in enumerate(self.shape):
            if isinstance(dim, int):
                if isinstance(dim, bool) or dim < 0:
                    raise ValueError(f"shape[{axis}] must be a non-negative integer or symbol")
            elif isinstance(dim, str):
                if not dim.isidentifier():
                    raise ValueError(f"shape[{axis}] is not a valid symbol: {dim!r}")
            else:
                raise TypeError(f"shape[{axis}] must be int or str, got {type(dim).__name__}")
