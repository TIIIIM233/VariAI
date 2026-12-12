"""Minimal variable descriptor."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TypeAlias

Dim: TypeAlias = int | str
Shape: TypeAlias = tuple[Dim, ...]


@dataclass(frozen=True, slots=True)
class Variable:
    """A name, dtype, and symbolic shape."""

    name: str
    dtype: str
    shape: Shape = ()
