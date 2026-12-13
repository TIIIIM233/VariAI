"""Internal shared helpers for VariAI."""

from __future__ import annotations

from collections.abc import Iterable, Mapping


def as_mapping(value: object, name: str = "data") -> Mapping[str, object]:
    if not isinstance(value, Mapping):
        raise TypeError(f"{name} must be a mapping")
    return value


def as_sequence(value: object, name: str) -> tuple[object, ...]:
    if not isinstance(value, (list, tuple)):
        raise TypeError(f"{name} must be a list or tuple")
    return tuple(value)


def port_names(items: Iterable) -> set[str]:
    return {item.name for item in items}


def as_dicts(items: Iterable) -> list[dict[str, object]]:
    return [item.to_dict() for item in items]


def bind_variable(target, source) -> None:
    target.dtype = source.dtype
    target.shape = source.shape
