"""Graph primitives for module composition."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field

from ._util import as_mapping, as_sequence, port_names
from .module import Module
from .variable import Variable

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
        ports = {
            node_id: (port_names(module.inputs), port_names(module.outputs))
            for node_id, module in self.nodes.items()
        }
        for (dst_id, dst_port), (src_id, src_port) in self.edges.items():
            if dst_id != OUTPUT and dst_id not in self.nodes:
                raise ValueError(f"unknown edge target: {dst_id}")
            if src_id != INPUT and src_id not in self.nodes:
                raise ValueError(f"unknown edge source: {src_id}")
            if dst_id == INPUT or src_id == OUTPUT:
                raise ValueError("invalid boundary direction")
            if dst_id in ports and dst_port not in ports[dst_id][0]:
                raise ValueError(f"unknown input port: {dst_id}.{dst_port}")
            if src_id in ports and src_port not in ports[src_id][1]:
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

    def to_dict(self) -> dict[str, object]:
        return {
            "nodes": {node_id: module.to_dict() for node_id, module in self.nodes.items()},
            "edges": [
                {"src": src_id, "src_port": src_port, "dst": dst_id, "dst_port": dst_port}
                for (dst_id, dst_port), (src_id, src_port) in self.edges.items()
            ],
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Graph:
        data = as_mapping(data)
        nodes_raw = as_mapping(data["nodes"], "nodes")
        edges_raw = as_sequence(data["edges"], "edges")
        nodes = {node_id: Module.from_dict(module) for node_id, module in nodes_raw.items()}
        edges: dict[tuple[str, str], tuple[str, str]] = {}
        for edge in edges_raw:
            edge = as_mapping(edge, "edge")
            key = (edge["dst"], edge["dst_port"])
            if key in edges:
                raise ValueError(f"duplicate edge target: {key}")
            edges[key] = (edge["src"], edge["src_port"])
        return cls(nodes=nodes, edges=edges)

    def execute(self, values: Mapping[str, Variable]) -> dict[str, Variable]:
        """Infer graph boundary ports from any known input/output subset."""
        self.validate()
        known = dict(as_mapping(values))
        input_ports = {src_port for (_, _), (src_id, src_port) in self.edges.items() if src_id == INPUT}
        output_ports = {dst_port for (dst_id, dst_port), _ in self.edges.items() if dst_id == OUTPUT}
        if input_ports & output_ports:
            raise ValueError("ambiguous boundary port name")
        unknown = set(known) - input_ports - output_ports
        if unknown:
            raise ValueError(f"unknown boundary ports: {unknown}")
        endpoints = {(INPUT, name): value for name, value in known.items() if name in input_ports}
        endpoints.update({(OUTPUT, name): value for name, value in known.items() if name in output_ports})
        solved = self.solve(endpoints)
        return {port: value for (side, port), value in solved.items() if side in (INPUT, OUTPUT)}

    def solve(self, known: Mapping[tuple[str, str], Variable]) -> dict[tuple[str, str], Variable]:
        """Propagate known endpoint shapes through edges and module execute()."""
        values = dict(known)

        def store(key: tuple[str, str], value: Variable) -> bool:
            if key in values:
                old = values[key]
                if (old.dtype, old.shape) != (value.dtype, value.shape):
                    raise ValueError(f"inconsistent shape at {key}")
                return False
            values[key] = value
            return True

        changed = True
        while changed:
            changed = False
            for (dst_id, dst_port), (src_id, src_port) in self.edges.items():
                src, dst = (src_id, src_port), (dst_id, dst_port)
                if src in values:
                    changed |= store(dst, values[src])
                if dst in values:
                    changed |= store(src, values[dst])
            for node_id, module in self.nodes.items():
                local = {
                    port.name: values[(node_id, port.name)]
                    for port in (*module.inputs, *module.outputs)
                    if (node_id, port.name) in values
                }
                if not local:
                    continue
                try:
                    inferred = module.execute(local)
                except NotImplementedError:
                    continue
                for name, value in inferred.items():
                    changed |= store((node_id, name), value)
        return values
