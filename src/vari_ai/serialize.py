"""JSON tags and port names for modules; execution never depends on them."""

from __future__ import annotations

from collections.abc import Collection, Mapping

from ._util import as_sequence, fields
from .module import Add, Concat, Div, Module, Mul, Split, Sub
from .variable import BaseVariable

_BUILTINS = {cls.__name__.lower(): cls for cls in (Add, Sub, Mul, Div, Concat, Split)}


def module_to_dict(module: Module) -> dict[str, object]:
    """Store the operation tag and port names, never the data."""
    name = type(module).__name__
    result: dict[str, object] = (
        {"op": name.lower()} if _BUILTINS.get(name.lower()) is type(module) else {"custom": name}
    )
    result["inputs"] = [v.name for v in module.inputs]
    result["outputs"] = [v.name for v in module.outputs]
    if module.axis is not None:
        result["axis"] = module.axis
    return result


def module_from_dict(
    data: Mapping[str, object], variables: Mapping[str, BaseVariable], *,
    custom_modules: Collection[type[Module]] = (),
) -> Module:
    """Resolve a stored operation to a class and rebuild its ports."""
    key = "custom" if "custom" in data else "op"
    data = fields(data, {key, "inputs", "outputs"}, ("axis",))

    def ports(name: str) -> tuple[BaseVariable, ...]:
        names = as_sequence(data[name], name)
        for variable in names:
            if not isinstance(variable, str) or variable not in variables:
                raise ValueError(f"unknown variable in {name}: {variable!r}")
        return tuple(variables[variable] for variable in names)

    name = data[key]
    if key == "op":
        if not isinstance(name, str) or name not in _BUILTINS:
            raise ValueError(f"unknown module: {name!r}")
        module = _BUILTINS[name]
    else:
        matches = [
            cls for cls in custom_modules
            if issubclass(cls, Module) and cls not in _BUILTINS.values() and cls.__name__ == name
        ]
        if len(matches) != 1:
            raise ValueError(f"unknown or ambiguous custom module: {name!r}")
        module = matches[0]
    return module._from_ports(ports("inputs"), ports("outputs"), data.get("axis"))
