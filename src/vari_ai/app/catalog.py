"""The operator catalog: every registered op and its configuration fields.

The web editor renders one form per registered op.  The schema comes from the
same source as serialisation: the dataclass fields besides the ports, their
type hints, and the defaults the class already declares.  Fields keep their
declaration order and ops are sorted by name, so the response is stable.
Shape ops in the new dynamic-port mode also expose their normalized `ports`
declaration; legacy ops omit the key.
"""

from __future__ import annotations

import copy
import dataclasses
import types
import typing

from ..module import registered
from ..shape_ops import installed_shape_ops

_PORTS = frozenset({"inputs", "outputs"})

#: Hints the frontend can edit directly; everything else is free-form JSON.
_SCALARS = {bool: "bool", int: "int", float: "float", str: "str"}

#: Defaults the wire format can carry as-is; anything else degrades to null.
_JSON_SCALARS = (bool, int, float, str)


def catalog() -> list[dict[str, object]]:
    """Describe every registered op and its configuration fields."""
    installed = installed_shape_ops()
    return [
        _op_schema(op, module_cls, installed.get(op))
        for op, module_cls in sorted(registered().items())
    ]


def _op_schema(
    op: str, module_cls: type, shape_op: object | None = None
) -> dict[str, object]:
    """Render one op as its name, config fields, and optional parameter metadata.

    Web-registered shape ops carry a private ``params`` dataclass field that
    holds the instance parameter values resolved from their ``paramDefs``.
    It is never an ordinary configuration field: those instances are edited
    through ``params`` + ``paramDefs`` metadata instead of a free-form JSON
    form control, so the field is hidden from ``fields`` even when empty.
    The definition's own metadata (``paramDefs``/``description``) is copied
    onto the entry only when present, keeping the pre-parameter catalog shape
    for every existing op.
    """
    hints = typing.get_type_hints(module_cls)
    fields = [
        _field_schema(field, hints.get(field.name))
        for field in dataclasses.fields(module_cls)
        if field.name not in _PORTS
        and not (shape_op is not None and field.name == "params")
    ]
    entry: dict[str, object] = {"op": op, "fields": fields}
    if shape_op is not None:
        param_defs = getattr(shape_op, "param_defs", None) or {}
        description = getattr(shape_op, "description", "") or ""
        if param_defs:
            entry["paramDefs"] = copy.deepcopy(param_defs)
        if description:
            entry["description"] = description
        ports = getattr(shape_op, "ports", None)
        if ports is not None:
            entry["ports"] = copy.deepcopy(ports)
    return entry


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
