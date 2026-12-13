"""Graph primitives for module composition."""

from __future__ import annotations

from dataclasses import dataclass, field

from .module import Module

INPUT = "$in"
OUTPUT = "$out"


@dataclass(slots=True)
class Graph:
    """A directed graph of module instances connected by typed ports."""

    nodes: dict[str, Module] = field(default_factory=dict)
    edges: dict[tuple[str, str], tuple[str, str]] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.validate()

    def validate(self) -> None:
        if not isinstance(self.nodes, dict) or not isinstance(self.edges, dict):
            raise TypeError("nodes and edges must be dicts")
        for node_id, module in self.nodes.items():
            if not isinstance(node_id, str) or not node_id.isidentifier() or node_id in (INPUT, OUTPUT):
                raise ValueError(f"invalid node id: {node_id!r}")
            if not isinstance(module, Module):
                raise TypeError(f"{node_id} must be a Module")
            for port in module.inputs:
                if (node_id, port.name) not in self.edges:
                    raise ValueError(f"unconnected input: {node_id}.{port.name}")
        for (dst_id, dst_port), (src_id, src_port) in self.edges.items():
            if dst_id != OUTPUT and dst_id not in self.nodes:
                raise ValueError(f"unknown edge target: {dst_id}")
            if src_id != INPUT and src_id not in self.nodes:
                raise ValueError(f"unknown edge source: {src_id}")
            if dst_id == INPUT or src_id == OUTPUT:
                raise ValueError("invalid boundary direction")
            if dst_id in self.nodes and dst_port not in {v.name for v in self.nodes[dst_id].inputs}:
                raise ValueError(f"unknown input port: {dst_id}.{dst_port}")
            if src_id in self.nodes and src_port not in {v.name for v in self.nodes[src_id].outputs}:
                raise ValueError(f"unknown output port: {src_id}.{src_port}")
        self.topological_order()

    def topological_order(self) -> tuple[str, ...]:
        ids = set(self.nodes)
        indegree = {node_id: 0 for node_id in ids}
        outgoing: dict[str, list[str]] = {node_id: [] for node_id in ids}
        for (dst_id, _), (src_id, _) in self.edges.items():
            if src_id in ids and dst_id in ids:
                outgoing[src_id].append(dst_id)
                indegree[dst_id] += 1
        queue = [node_id for node_id in self.nodes if indegree[node_id] == 0]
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
