"""Internal shared helpers for VariAI."""

from __future__ import annotations

from collections.abc import Mapping


def check_identifier(value: str, kind: str) -> None:
    if not isinstance(value, str) or not value.isidentifier():
        raise ValueError(f"invalid {kind}: {value!r}")


def as_mapping(value: object, name: str = "data") -> Mapping[str, object]:
    if not isinstance(value, Mapping):
        raise TypeError(f"{name} must be a mapping")
    return value


def as_sequence(value: object, name: str) -> tuple[object, ...]:
    if not isinstance(value, (list, tuple)):
        raise TypeError(f"{name} must be a list or tuple")
    return tuple(value)


def fields(value: object, required: set[str], optional: tuple[str, ...] = ()) -> Mapping[str, object]:
    data = as_mapping(value)
    missing = required - data.keys()
    unknown = data.keys() - required - set(optional)
    if missing:
        raise ValueError(f"missing fields: {missing}")
    if unknown:
        raise ValueError(f"unknown fields: {unknown}")
    return data
