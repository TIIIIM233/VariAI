"""A graph wires named nodes through shared variables and schedules them.

A graph only knows wiring, ordering, boundaries, and serialisation; operators
keep their own shape rules.  Variables are identities: a name may appear on
many ports, but it must always be the same object, and exactly one node may
write it.  A subgraph is a node whose boundary is its ``inputs``/``outputs``;
its private variables stay inside it.

Identity is enforced per scope.  Only a graph's boundary variables are visible
to its parent, so a child graph may privately reuse an outer variable's name
for a different object (lexical shadowing); the outer object is untouched and
the two scopes stay separate in ``to_dict``.  An embedded variable is a local
input whose marker is hidden from the declaring scope's exposed inputs by
``_ScopeGraph``; descendants that inherit it still see it as a boundary input.
"""

from __future__ import annotations

import graphlib
from abc import ABC, abstractmethod
from collections.abc import Mapping
from types import MappingProxyType

from .errors import CycleError, WireError
from .module import Module
from .variable import Variable

_Ports = tuple[tuple[Variable, ...], tuple[Variable, ...]]


class BaseGraph(ABC):
    """Subclasses describe one layer; the base validates and orders it."""

    @abstractmethod
    def build(
        self, *args: object, **kwargs: object
    ) -> Mapping[str, Module | BaseGraph]:
        """Return this layer's named nodes, already wired to its variables."""

    def __init__(
        self, *args: object, defer_inference: bool = False, **kwargs: object
    ) -> None:
        nodes = self.build(*args, **kwargs)
        if not isinstance(nodes, Mapping):
            raise TypeError(
                f"build() 必须返回映射，收到 {type(nodes).__name__}"
            )
        variables, writers, ports = _wire(nodes)
        ordered = _order(ports, writers)
        self.modules: Mapping[str, Module | BaseGraph] = MappingProxyType(
            {name: nodes[name] for name in ordered}
        )
        self.variables: Mapping[str, Variable] = MappingProxyType(variables)
        self.inputs: Mapping[str, Variable] = MappingProxyType(
            {
                name: variable
                for name, variable in variables.items()
                if name not in writers
            }
        )
        read = {
            variable.name
            for inputs, _ in ports.values()
            for variable in inputs
        }
        self.outputs: Mapping[str, Variable] = MappingProxyType(
            {
                name: variable
                for name, variable in variables.items()
                if name not in read
            }
        )
        self.steps: tuple[Module, ...] = tuple(
            step
            for name in ordered
            for step in _leaves(nodes[name])
        )
        if not defer_inference:
            self.infer()

    def infer(self) -> None:
        """Infer every leaf module once, in dependency order.

        A parent's ``infer`` drives its subgraphs' flattened steps, so a
        child built with ``defer_inference=True`` is inferred from here.
        """
        for module in self.steps:
            module.infer()

    def to_dict(self) -> dict[str, object]:
        """Store this layer: boundary variables here, private ones in the child."""
        return self._scope(nested=False)

    def _scope(self, *, nested: bool) -> dict[str, object]:
        # Lexical shadowing is preserved: the child keeps its own private
        # variable entries, while the parent keeps the outer ones.
        variables: dict[str, object] = {}
        for name, variable in self.variables.items():
            # A nested graph leaves its boundary variables to the outer scope.
            if nested and (name in self.inputs or name in self.outputs):
                continue
            variables[name] = self._variable_body(name, variable)
        modules: dict[str, object] = {}
        for name, node in self.modules.items():
            if isinstance(node, BaseGraph):
                modules[name] = node._scope(nested=True)
            else:
                modules[name] = node.to_dict()
        return {"variables": variables, "modules": modules}

    def _variable_body(self, name: str, variable: Variable) -> dict[str, object]:
        """Inputs and pinned variables are declarations, so they keep a shape."""
        data: dict[str, object] = {"dtype": variable.dtype}
        if name in self.inputs:
            data["shape"] = list(variable.shape)
        elif variable.pinned:
            declared = variable.declared
            data["shape"] = list(
                declared if declared is not None else variable.shape
            )
        if variable.embedded is not None:
            data["embedded"] = variable.embedded
        return data


class Graph(BaseGraph):
    """A graph specified by a mapping instead of a custom build method."""

    def build(
        self, modules: Mapping[str, Module | BaseGraph]
    ) -> Mapping[str, Module | BaseGraph]:
        return modules


def _wire(
    nodes: Mapping[str, Module | BaseGraph],
) -> tuple[dict[str, Variable], dict[str, str], dict[str, _Ports]]:
    """Check names and identity, then record the single writer of each variable.

    Only this layer's boundary variables are checked: a nested graph's private
    variables are invisible here, so their names may shadow outer names.
    """
    variables: dict[str, Variable] = {}
    writers: dict[str, str] = {}
    ports: dict[str, _Ports] = {}
    for name, node in nodes.items():
        if not isinstance(name, str) or not name.isidentifier():
            raise WireError(f"节点名必须是合法标识符: {name!r}")
        if not isinstance(node, (Module, BaseGraph)):
            raise TypeError(
                f"节点 {name!r} 必须是 Module 或 BaseGraph，"
                f"收到 {type(node).__name__}"
            )
        inputs, outputs = _ports_of(node)
        ports[name] = (inputs, outputs)
        input_names = {variable.name for variable in inputs}
        for variable in outputs:
            if variable.name in input_names:
                raise WireError(
                    f"节点 {name!r} 同时读写变量 {variable.name!r}: "
                    "一个节点不能既读又写同一个变量"
                )
        for variable in (*inputs, *outputs):
            if variables.setdefault(variable.name, variable) is not variable:
                raise WireError(
                    f"同名变量必须是同一对象: {variable.name!r}"
                )
        for variable in outputs:
            if variable.name in writers:
                raise WireError(
                    f"变量最多只能有一个写者: {variable.name!r}"
                )
            writers[variable.name] = name
    return variables, writers, ports


def _ports_of(node: Module | BaseGraph) -> _Ports:
    """A subgraph exposes its boundary; a module exposes its ports."""
    if isinstance(node, BaseGraph):
        return tuple(node.inputs.values()), tuple(node.outputs.values())
    return node.inputs, node.outputs


def _leaves(node: Module | BaseGraph) -> tuple[Module, ...]:
    """Flatten a node into the leaf modules that actually infer shapes."""
    return node.steps if isinstance(node, BaseGraph) else (node,)


def _dependencies(
    ports: Mapping[str, _Ports], writers: Mapping[str, str]
) -> dict[str, set[str]]:
    """Every reader waits for whoever writes the variable it reads."""
    return {
        name: {
            writers[variable.name]
            for variable in inputs
            if variable.name in writers
        }
        for name, (inputs, _) in ports.items()
    }


def _order(
    ports: Mapping[str, _Ports], writers: Mapping[str, str]
) -> tuple[str, ...]:
    """Return node names in dependency order, reporting cycles as ``CycleError``."""
    try:
        return tuple(
            graphlib.TopologicalSorter(_dependencies(ports, writers)).static_order()
        )
    except graphlib.CycleError as exc:
        cycle = exc.args[1] if len(exc.args) > 1 else ()
        raise CycleError(f"图中存在环: {cycle}") from exc


__all__ = ["BaseGraph", "Graph"]
