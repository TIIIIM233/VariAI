"""A graph orders modules and subgraphs by shared variables."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections import ChainMap
from collections.abc import Collection, Mapping
from graphlib import TopologicalSorter
from types import MappingProxyType

from ._util import as_mapping, check_identifier, fields
from .module import Module
from .variable import Variable


class BaseGraph(ABC):
    """Subclasses describe wiring once. The base validates and schedules the nodes."""

    @abstractmethod
    def build(self, *args, **kwargs) -> Mapping[str, Module | BaseGraph]:
        """Return named nodes referencing the provided boundary variables."""

    def __init__(self, *args, defer_inference: bool = False, **kwargs):
        nodes = as_mapping(self.build(*args, **kwargs), "modules")
        variables, writers = self._collect(nodes)
        ordered = self._sort(nodes, writers)
        self.modules = MappingProxyType({name: nodes[name] for name in ordered})
        self.variables = MappingProxyType(variables)
        self.inputs = MappingProxyType({name: v for name, v in variables.items() if name not in writers})
        self.outputs = MappingProxyType({
            name: v for name, v in variables.items() if name not in self._consumed(nodes)
        })
        self.steps = tuple(step for node in self.modules.values() for step in self._leaves(node))
        self._check_private()
        if not defer_inference:
            self.infer()

    @staticmethod
    def _inputs_of(node: Module | BaseGraph):
        return node.inputs.values() if isinstance(node, BaseGraph) else node.inputs

    @staticmethod
    def _outputs_of(node: Module | BaseGraph):
        return node.outputs.values() if isinstance(node, BaseGraph) else node.outputs

    @staticmethod
    def _leaves(node: Module | BaseGraph) -> tuple[Module, ...]:
        return node.steps if isinstance(node, BaseGraph) else (node,)

    @classmethod
    def _consumed(cls, nodes: Mapping[str, Module | BaseGraph]) -> set[str]:
        """Every variable some node reads is not a graph output."""
        return {v.name for node in nodes.values() for v in cls._inputs_of(node)}

    @classmethod
    def _collect(cls, nodes: Mapping[str, Module | BaseGraph]):
        """Check the wiring and record the single writer of every variable."""
        variables: dict[str, Variable] = {}
        writers: dict[str, str] = {}
        for name, node in nodes.items():
            check_identifier(name, "module name")
            if not isinstance(node, (Module, BaseGraph)):
                raise TypeError(f"{name} must be a Module or BaseGraph")
            for variable in (*cls._inputs_of(node), *cls._outputs_of(node)):
                if variables.setdefault(variable.name, variable) is not variable:
                    raise ValueError(f"different variables named {variable.name!r}")
            for variable in cls._outputs_of(node):
                if variable.name in writers:
                    raise ValueError(f"multiple writers for {variable.name!r}")
                writers[variable.name] = name
        return variables, writers

    @classmethod
    def _sort(cls, nodes: Mapping[str, Module | BaseGraph], writers: Mapping[str, str]):
        """Order nodes so every reader runs after whoever writes its input."""
        dependencies = {
            name: {writers[v.name] for v in cls._inputs_of(node) if v.name in writers}
            for name, node in nodes.items()
        }
        return TopologicalSorter(dependencies).static_order()

    def _check_private(self) -> None:
        """A variable is written once, and never twice across a subgraph boundary."""
        seen = {id(v) for v in self.inputs.values()}
        for step in self.steps:
            for variable in step.outputs:
                if id(variable) in seen:
                    raise ValueError(f"shared private variable: {variable.name!r}")
                seen.add(id(variable))

    def infer(self) -> None:
        for module in self.steps:
            module.infer()

    def _private(self, nested: bool) -> Mapping[str, Variable]:
        if not nested:
            return self.variables
        return {k: v for k, v in self.variables.items() if k not in self.inputs and k not in self.outputs}

    def to_dict(self) -> dict[str, object]:
        """Store each variable once, at the outermost scope where it is visible."""
        return {"version": 1, **self._scope(nested=False)}

    def _scope(self, *, nested: bool) -> dict[str, object]:
        variables = {}
        for name, var in self._private(nested).items():
            spec = var.to_dict()
            if spec.pop("name") != name:
                raise ValueError(f"rebuild graph after renaming {name!r}")
            variables[name] = spec
        modules = {
            name: node._scope(nested=True) if isinstance(node, BaseGraph) else node.to_dict()
            for name, node in self.modules.items()
        }
        return {"variables": variables, "modules": modules}

    @staticmethod
    def from_dict(
        data: Mapping[str, object], *, custom_modules: Collection[type[Module]] = (),
    ) -> Graph:
        """Rebuild graphs structurally; only explicitly supplied custom classes can run."""
        data = fields(data, {"version", "variables", "modules"})
        if type(data["version"]) is not int or data["version"] != 1:
            raise ValueError("unsupported graph version")
        return _restore(data, None, custom_modules)


def _restore(
    body: Mapping[str, object], outer: ChainMap[str, Variable] | None,
    custom_modules: Collection[type[Module]],
) -> Graph:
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
            nodes[name] = _restore(fields(node, {"variables", "modules"}), scope, custom_modules)
        else:
            nodes[name] = Module.from_dict(node, scope, custom_modules=custom_modules)
    nested = outer is not None
    graph = Graph(nodes, defer_inference=nested)
    invalid = specs.keys() ^ graph._private(nested).keys()
    if invalid:
        raise ValueError(f"unreferenced or incorrectly scoped variables: {invalid}")
    return graph


class Graph(BaseGraph):
    """A graph specified by a mapping instead of a custom build method."""

    def build(self, modules: Mapping[str, Module | BaseGraph]) -> Mapping[str, Module | BaseGraph]:
        return modules
