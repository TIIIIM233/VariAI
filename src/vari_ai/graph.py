"""A graph orders modules and subgraphs by shared variables."""

from __future__ import annotations

from collections import ChainMap
from collections.abc import Collection, Mapping
from graphlib import TopologicalSorter
from types import MappingProxyType

from ._util import as_mapping, check_identifier, fields
from .module import CustomModule, Module, execute_plan
from .variable import Variable


class Graph:
    """Sources and terminal outputs cross graph boundaries. Intermediates stay local."""

    def __init__(self, modules: Mapping[str, Module | Graph], *, defer_inference: bool = False):
        variables: dict[str, Variable] = {}
        writers: dict[str, str] = {}
        reads: dict[str, set[str]] = {}
        for name, node in modules.items():
            check_identifier(name, "module name")
            if isinstance(node, Graph):
                inputs, outputs = node.inputs.values(), node.outputs.values()
            elif isinstance(node, Module):
                inputs, outputs = node.inputs, node.outputs
            else:
                raise TypeError(f"{name} must be a Module or Graph")
            reads[name] = {v.name for v in inputs}
            for v in (*inputs, *outputs):
                if variables.setdefault(v.name, v) is not v:
                    raise ValueError(f"different variables named {v.name!r}")
            for v in outputs:
                if v.name in writers:
                    raise ValueError(f"multiple writers for {v.name!r}")
                writers[v.name] = name

        dependencies = {k: {writers[v] for v in ports if v in writers} for k, ports in reads.items()}
        order = TopologicalSorter(dependencies).static_order()
        self.modules = MappingProxyType({name: modules[name] for name in order})
        self.variables = MappingProxyType(variables)
        self.inputs = MappingProxyType({k: v for k, v in variables.items() if k not in writers})
        consumed = set().union(*reads.values())
        self.outputs = MappingProxyType({k: v for k, v in variables.items() if k not in consumed})

        # Keep the hierarchy for editing, but run every leaf exactly once.
        self._plan = tuple(
            step for node in self.modules.values()
            for step in (node._plan if isinstance(node, Graph) else (node,))
        )
        seen = {id(v) for v in self.inputs.values()}
        for step in self._plan:
            for v in step.outputs:
                if id(v) in seen:
                    raise ValueError(f"shared private variable: {v.name!r}")
                seen.add(id(v))
        if not defer_inference:
            self.infer()

    def infer(self) -> None:
        for module in self._plan:
            module.infer()

    def execute(self, symbols: Mapping[str, int] | None = None) -> None:
        execute_plan(self._plan, self.inputs.values(), symbols)

    def _local(self, nested: bool) -> Mapping[str, Variable]:
        if not nested:
            return self.variables
        return {k: v for k, v in self.variables.items() if k not in self.inputs and k not in self.outputs}

    def to_dict(self, *, snapshot: bool = False) -> dict[str, object]:
        """Store each variable once, at the outermost scope where it is visible."""
        return {"version": 1, **self._body(snapshot, nested=False)}

    def _body(self, snapshot: bool, *, nested: bool) -> dict[str, object]:
        variables = {}
        for name, var in self._local(nested).items():
            spec = var.to_dict(include_data=snapshot or name in self.inputs)
            if spec.pop("name") != name:
                raise ValueError(f"rebuild graph after renaming {name!r}")
            variables[name] = spec
        modules = {
            name: node._body(snapshot, nested=True) if isinstance(node, Graph) else node.to_dict()
            for name, node in self.modules.items()
        }
        return {"variables": variables, "modules": modules}

    @staticmethod
    def from_dict(
        data: Mapping[str, object], *, custom_modules: Collection[type[CustomModule]] = (),
    ) -> Graph:
        """Rebuild graphs structurally; only explicitly supplied custom classes can run."""
        data = fields(data, {"version", "variables", "modules"})
        if type(data["version"]) is not int or data["version"] != 1:
            raise ValueError("unsupported graph version")

        def build(body: Mapping[str, object], outer: ChainMap[str, Variable] | None = None) -> Graph:
            specs = as_mapping(body["variables"], "variables")
            scope = ChainMap() if outer is None else outer.new_child()
            for name, spec in specs.items():
                spec = as_mapping(spec, "variable")
                if "name" in spec:
                    raise ValueError("variable names are defined by their keys")
                scope[name] = Variable.from_dict({"name": name, **spec})
            nodes = {}
            for name, node in as_mapping(body["modules"], "modules").items():
                node = as_mapping(node, "module")
                if "modules" in node:
                    nodes[name] = build(fields(node, {"variables", "modules"}), scope)
                else:
                    nodes[name] = Module.from_dict(node, scope, custom_modules=custom_modules)
            nested = outer is not None
            graph = Graph(nodes, defer_inference=nested)
            invalid = specs.keys() ^ graph._local(nested).keys()
            if invalid:
                raise ValueError(f"unreferenced or incorrectly scoped variables: {invalid}")
            return graph

        return build(data)
