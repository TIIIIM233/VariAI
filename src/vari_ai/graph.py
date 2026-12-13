"""Graph primitives for module composition."""

from __future__ import annotations

from dataclasses import dataclass

INPUT = "$in"
OUTPUT = "$out"


@dataclass(frozen=True, slots=True)
class Child:
    """A module instance inside a graph."""

    id: str
    module: str

    def __post_init__(self) -> None:
        if not isinstance(self.id, str) or not self.id.isidentifier() or self.id in (INPUT, OUTPUT):
            raise ValueError(f"invalid child id: {self.id!r}")
        if not isinstance(self.module, str) or not self.module.isidentifier():
            raise ValueError(f"invalid module name: {self.module!r}")


@dataclass(frozen=True, slots=True)
class Connection:
    """A directed port connection between children or graph boundaries."""

    src: str
    src_port: str
    dst: str
    dst_port: str


@dataclass(frozen=True, slots=True)
class Graph:
    """A directed graph of child modules and port connections."""

    children: tuple[Child, ...] = ()
    connections: tuple[Connection, ...] = ()

    def __post_init__(self) -> None:
        self.validate()

    def validate(self) -> None:
        ids = [child.id for child in self.children]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate child id")
        known = set(ids)
        for edge in self.connections:
            if edge.src != INPUT and edge.src not in known:
                raise ValueError(f"unknown connection source: {edge.src}")
            if edge.dst != OUTPUT and edge.dst not in known:
                raise ValueError(f"unknown connection target: {edge.dst}")
            if edge.src == OUTPUT or edge.dst == INPUT:
                raise ValueError("invalid boundary direction")
        self.topological_order()

    def topological_order(self) -> tuple[str, ...]:
        ids = {child.id for child in self.children}
        indegree = {child_id: 0 for child_id in ids}
        outgoing: dict[str, list[str]] = {child_id: [] for child_id in ids}
        for edge in self.connections:
            if edge.src in ids and edge.dst in ids:
                outgoing[edge.src].append(edge.dst)
                indegree[edge.dst] += 1
        queue = [child.id for child in self.children if indegree[child.id] == 0]
        order: list[str] = []
        while queue:
            current = queue.pop(0)
            order.append(current)
            for nxt in outgoing[current]:
                indegree[nxt] -= 1
                if indegree[nxt] == 0:
                    queue.append(nxt)
        if len(order) != len(ids):
            raise ValueError("graph contains a cycle")
        return tuple(order)
