"""Internal helpers shared by VariAI modules."""

from __future__ import annotations

from collections.abc import Mapping


def as_mapping(value: object, name: str = "data") -> Mapping[str, object]:
    if not isinstance(value, Mapping):
        raise TypeError(f"{name} must be a mapping")
    return value
