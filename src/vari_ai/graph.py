"""A graph orders modules by shared variables; there is no separate edge table."""

from __future__ import annotations

from collections.abc import Mapping
from graphlib import TopologicalSorter
from types import MappingProxyType

from ._util import as_mapping, check_identifier, fields
from .module import Module, execute_plan
from .variable import Variable


class Graph:
    """One writer per variable. Any number of modules may read it."""

    def __init__(self, modules: Mapping[str, Module]):
        variables: dict[str, Variable] = {}
        writers: dict[str, str] = {}
        for name, module in modules.items():
            check_identifier(name, "module name")
            if not isinstance(module, Module):
                raise TypeError(f"{name} must be a Module")
            for v in (*module.inputs, *module.outputs):
                if variables.setdefault(v.name, v) is not v:
                    raise ValueError(f"different variables named {v.name!r}")
            for v in module.outputs:
                if v.name in writers:
                    raise ValueError(f"multiple writers for {v.name!r}")
                writers[v.name] = name

        dependencies = {
            name: {writers[v.name] for v in module.inputs if v.name in writers}
            for name, module in modules.items()
        }
        order = TopologicalSorter(dependencies).static_order()
        self.modules = MappingProxyType({name: modules[name] for name in order})
        self.variables = MappingProxyType(variables)
        self.inputs = MappingProxyType({k: v for k, v in variables.items() if k not in writers})
        self.infer()

    def infer(self) -> None:
        for module in self.modules.values():
            module.infer()

    def execute(self, symbols: Mapping[str, int] | None = None) -> None:
        execute_plan(self.modules.values(), self.inputs.values(), symbols)

    def to_dict(self, *, snapshot: bool = False) -> dict[str, object]:
        """Export editable source values; optionally include computed data too."""
        variables = {}
        for name, var in self.variables.items():
            spec = var.to_dict(include_data=snapshot or name in self.inputs)
            if spec.pop("name") != name:
                raise ValueError(f"rebuild graph after renaming {name!r}")
            variables[name] = spec
        return {
            "version": 1,
            "variables": variables,
            "modules": {name: m.to_dict() for name, m in self.modules.items()},
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Graph:
        data = fields(data, {"version", "variables", "modules"})
        if type(data["version"]) is not int or data["version"] != 1:
            raise ValueError("unsupported graph version")
        variables = {}
        for name, spec in as_mapping(data["variables"], "variables").items():
            spec = as_mapping(spec, "variable")
            if "name" in spec:
                raise ValueError("variable names are defined by their keys")
            variables[name] = Variable.from_dict({"name": name, **spec})
        graph = cls({
            name: Module.from_dict(spec, variables)
            for name, spec in as_mapping(data["modules"], "modules").items()
        })
        unused = variables.keys() - graph.variables.keys()
        if unused:
            raise ValueError(f"unreferenced variables: {unused}")
        return graph
