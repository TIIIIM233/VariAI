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
        variables, writers, ports = _wire(nodes)
        ordered = TopologicalSorter(_dependencies(ports, writers)).static_order()
        self.modules = MappingProxyType({name: nodes[name] for name in ordered})
        self.variables = MappingProxyType(variables)
        self.inputs = MappingProxyType({name: v for name, v in variables.items() if name not in writers})
        self.outputs = MappingProxyType({
            name: v for name, v in variables.items() if name not in _read_names(ports)
        })
        self.steps = tuple(step for node in self.modules.values() for step in _leaves(node))
        _check_private(self.steps, self.inputs)
        if not defer_inference:
            self.infer()

    def infer(self) -> None:
        for module in self.steps:
            module.infer()

    def to_dict(self) -> dict[str, object]:
        """Store each variable once, at the outermost scope where it is visible."""
        return {"version": 1, **self._scope(nested=False)}

    def _private(self, nested: bool) -> Mapping[str, Variable]:
        if not nested:
            return self.variables
        return {k: v for k, v in self.variables.items() if k not in self.inputs and k not in self.outputs}

    def _scope(self, *, nested: bool) -> dict[str, object]:
        variables = {}
        for name, variable in self._private(nested).items():
            spec = variable.to_dict()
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


def _ports_of(node: Module | BaseGraph) -> tuple[tuple[Variable, ...], tuple[Variable, ...]]:
    if isinstance(node, BaseGraph):
        return tuple(node.inputs.values()), tuple(node.outputs.values())
    return node.inputs, node.outputs


def _leaves(node: Module | BaseGraph) -> tuple[Module, ...]:
    return node.steps if isinstance(node, BaseGraph) else (node,)


def _wire(nodes: Mapping[str, Module | BaseGraph]):
    """Check names and identity, then record the single writer of each variable."""
    variables: dict[str, Variable] = {}
    writers: dict[str, str] = {}
    ports: dict[str, tuple[tuple[Variable, ...], tuple[Variable, ...]]] = {}
    for name, node in nodes.items():
        check_identifier(name, "module name")
        if not isinstance(node, (Module, BaseGraph)):
            raise TypeError(f"{name} must be a Module or BaseGraph")
        inputs, outputs = _ports_of(node)
        ports[name] = (inputs, outputs)
        for variable in (*inputs, *outputs):
            if variables.setdefault(variable.name, variable) is not variable:
                raise ValueError(f"different variables named {variable.name!r}")
        for variable in outputs:
            if variable.name in writers:
                raise ValueError(f"multiple writers for {variable.name!r}")
            writers[variable.name] = name
    return variables, writers, ports


def _dependencies(
    ports: Mapping[str, tuple[tuple[Variable, ...], tuple[Variable, ...]]],
    writers: Mapping[str, str],
) -> dict[str, set[str]]:
    """Every reader waits for whoever writes the variable it reads."""
    return {
        name: {writers[v.name] for v in inputs if v.name in writers}
        for name, (inputs, _) in ports.items()
    }


def _read_names(ports: Mapping[str, tuple[tuple[Variable, ...], tuple[Variable, ...]]]) -> set[str]:
    """A variable somebody reads is consumed, so it cannot be a graph output."""
    return {v.name for inputs, _ in ports.values() for v in inputs}


def _check_private(steps: tuple[Module, ...], inputs: Mapping[str, Variable]) -> None:
    seen = {id(v) for v in inputs.values()}
    for step in steps:
        for variable in step.outputs:
            if id(variable) in seen:
                raise ValueError(f"shared private variable: {variable.name!r}")
            seen.add(id(variable))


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
