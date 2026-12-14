"""The operator catalog: every registered op and its configuration fields.

The web editor renders one form per registered op.  The schema comes from the
same source as serialisation: the dataclass fields besides the ports, their
type hints, and the defaults the class already declares.  Fields keep their
declaration order and ops are sorted by name, so the response is stable.
"""

from __future__ import annotations

import dataclasses
import types
import typing

from ..module import registered

_PORTS = frozenset({"inputs", "outputs"})

#: Hints the frontend can edit directly; everything else is free-form JSON.
_SCALARS = {bool: "bool", int: "int", float: "float", str: "str"}

#: Defaults the wire format can carry as-is; anything else degrades to null.
_JSON_SCALARS = (bool, int, float, str)


def catalog() -> list[dict[str, object]]:
    """Describe every registered op and its configuration fields."""
    return [
        _op_schema(op, module_cls)
        for op, module_cls in sorted(registered().items())
    ]


def _op_schema(op: str, module_cls: type) -> dict[str, object]:
    """Render one op as its name plus one entry per config field."""
    hints = typing.get_type_hints(module_cls)
    return {
        "op": op,
        "fields": [
            _field_schema(field, hints.get(field.name))
            for field in dataclasses.fields(module_cls)
            if field.name not in _PORTS
        ],
    }


def _field_schema(
    field: dataclasses.Field[object], hint: object
) -> dict[str, object]:
    """Describe one config field: its type, nullability, and default."""
    required = (
        field.default is dataclasses.MISSING
        and field.default_factory is dataclasses.MISSING
    )
    # A factory is never called: the catalog must not run user code, so the
    # field reports null and is still optional.  A default the wire cannot
    # carry degrades the same way instead of breaking the whole response.
    if field.default is dataclasses.MISSING:
        default = None
    else:
        default = _jsonable(field.default)
    payload, nullable = _optional_payload(hint)
    return {
        "name": field.name,
        "type": _SCALARS.get(payload, "json"),
        "nullable": nullable,
        "required": required,
        "default": default,
    }


def _optional_payload(hint: object) -> tuple[object, bool]:
    """Split an optional hint into the editable type and the nullable flag.

    Only a union that strips to exactly one non-None type stays editable; a
    union of several types has no single editor and falls back to JSON.
    """
    if typing.get_origin(hint) not in (typing.Union, types.UnionType):
        return hint, False
    arguments = typing.get_args(hint)
    payloads = [argument for argument in arguments if argument is not type(None)]
    if len(payloads) == len(arguments):
        return hint, False
    if len(payloads) == 1:
        return payloads[0], True
    return hint, True


def _jsonable(value: object) -> object:
    """Copy a declared default into the JSON the response can carry.

    Only scalars, lists, and scalar-keyed mappings survive; anything else (a
    ``Path``, an ``Enum``, a frozen dataclass) becomes null, so one exotic
    default can never cost the editor the whole catalog.
    """
    if value is None or isinstance(value, _JSON_SCALARS):
        return value
    if isinstance(value, list):
        return [_jsonable(item) for item in value]
    if isinstance(value, dict) and all(
        isinstance(key, _JSON_SCALARS) for key in value
    ):
        return {key: _jsonable(item) for key, item in value.items()}
    return None
