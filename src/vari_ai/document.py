"""Load and dump v2 documents: JSON text in, a validated graph out.

A document is the AI-facing face of a model.  The top level owns ``version``
and an optional ``solve`` switch; every scope owns ``variables`` and
``modules``, and a subgraph is just a bare scope object.  Loading rebuilds the
graph by name, re-infers every shape exactly once, and reports any failure as
a :class:`DocumentError` whose ``issues`` point at the JSON path that caused
it.  Dumping sorts keys, so loading and re-dumping a document is
byte-for-byte stable.  Variables declared but not yet wired are kept per
scope, so the edit flow of declare first and wire later round-trips.
"""

from __future__ import annotations

import json
from collections import ChainMap
from collections.abc import Iterator, Mapping
from typing import Any

from .errors import CycleError, DocumentError, VariError, WireError
from .graph import BaseGraph, Graph
from .module import Module
from .shape import Shape, resolve_dim, resolve_shape
from .variable import Variable

_VERSION = 2

_TOP_FIELDS = frozenset({"version", "variables", "modules", "solve"})
_SCOPE_FIELDS = frozenset({"variables", "modules"})
_VARIABLE_FIELDS = frozenset({"dtype", "shape"})

_Issue = dict[str, str]
_MISSING = object()


def _issue(path: str, code: str, message: str) -> DocumentError:
    """Build the single-issue error for one located failure."""
    return DocumentError(
        message, [{"path": path, "code": code, "message": message}]
    )


def _summarise(issues: list[_Issue]) -> str:
    """Fold several located issues into one message."""
    if len(issues) == 1:
        return issues[0]["message"]
    detail = "; ".join(issue["message"] for issue in issues)
    return f"文档包含 {len(issues)} 个问题: {detail}"


def _scope_path(prefix: str) -> str:
    """A scope prefix ends in a dot; the scope itself is the prefix without it."""
    return prefix[:-1] if prefix else ""


class Document:
    """A loaded v2 document: one graph plus its optional solve switch."""

    def __init__(self, graph: Graph, solve: bool = False) -> None:
        self.graph = graph
        self.solve = solve

    @classmethod
    def load(cls, text: str) -> Document:
        """Parse, rebuild, and infer one document; failures carry JSON paths."""
        try:
            payload = json.loads(text)
        except (TypeError, ValueError) as exc:
            raise _issue("", "json", f"文档不是合法 JSON: {exc}") from exc
        if not isinstance(payload, dict):
            raise _issue("", "json", "文档顶层必须是对象")
        issues = _top_level_issues(payload)
        if issues:
            raise DocumentError(_summarise(issues), issues)
        scope = {key: payload[key] for key in _SCOPE_FIELDS if key in payload}
        paths: dict[int, str] = {}
        graph = _ScopeLoader(paths).load(scope, "", {})
        _infer(graph, paths)
        solve = payload.get("solve", False)
        conflicts = _conflicts(graph, "", nested=False)
        if conflicts:
            if not solve:
                raise DocumentError(_summarise(conflicts), conflicts)
            conflicts = _solve_conflicts(graph, paths)
            if conflicts:
                raise DocumentError(_summarise(conflicts), conflicts)
        return cls(graph, solve)

    def dump(self) -> str:
        """Serialise the graph back to deterministic v2 JSON text."""
        scope = _sorted_scope(self.graph.to_dict())
        data: dict[str, Any] = {"version": _VERSION}
        if self.solve:
            data["solve"] = True
        data["variables"] = scope["variables"]
        data["modules"] = scope["modules"]
        return json.dumps(data, ensure_ascii=False, indent=2)

    def shapes(self) -> dict[str, Shape]:
        """Return the current shape of every root-scope variable that has one.

        A shape counts as known when the variable was declared with one (a
        rank-0 ``()`` declaration included) or when inference produced a
        non-empty current shape; declarations not yet wired into any node
        still count, so the declare-first-wire-later flow keeps its shapes.
        This is deliberately a partial view: rank-0 placeholders that were
        never declared are omitted, and so are variables that only exist
        inside nested scopes.
        """
        detached = getattr(self.graph, "detached", {})
        variables = [*self.graph.variables.values(), *detached.values()]
        return {
            variable.name: variable.shape
            for variable in variables
            if variable.declared is not None or variable.shape
        }


def _top_level_issues(payload: Mapping[str, Any]) -> list[_Issue]:
    """Validate the document envelope: keys, version, and solve flag."""
    issues: list[_Issue] = []
    for key in sorted(set(payload) - _TOP_FIELDS):
        issues.append({"path": key, "code": "unknown-field",
                       "message": f"文档包含未知字段: {key}"})
    version = payload.get("version", _MISSING)
    if type(version) is not int or version != _VERSION:
        issues.append({"path": "version", "code": "version",
                       "message": f"仅支持 version {_VERSION}，收到 {version!r}"})
    if "solve" in payload and not isinstance(payload["solve"], bool):
        issues.append({"path": "solve", "code": "json",
                       "message": "solve 必须是布尔值"})
    return issues


class _ScopeLoader:
    """Restore one lexical scope, recording the JSON path of each module."""

    def __init__(self, paths: dict[int, str]) -> None:
        self._paths = paths

    def load(
        self,
        scope: Mapping[str, Any],
        prefix: str,
        inherited: Mapping[str, Variable],
    ) -> Graph:
        """Rebuild one scope: local variables first, then its nodes."""
        if not isinstance(scope, Mapping):
            raise _issue(_scope_path(prefix), "type", "作用域必须是对象")
        unknown = set(scope) - _SCOPE_FIELDS
        if unknown:
            key = sorted(unknown)[0]
            raise _issue(f"{prefix}{key}", "unknown-field",
                         f"作用域包含未知字段: {key}")
        local = self._variables(scope.get("variables", {}), prefix)
        merged = ChainMap(local, inherited)
        nodes = self._modules(scope.get("modules", {}), prefix, merged)
        # Only wiring failures are caught here; a TypeError from this point
        # on would be an internal bug, not a document problem.
        try:
            graph = _ScopeGraph(nodes, local)
        except (WireError, CycleError) as exc:
            raise _issue(_scope_path(prefix), exc.code, exc.message) from exc
        _check_declaration_collision(local, graph, prefix)
        return graph

    def _variables(self, raw: Any, prefix: str) -> dict[str, Variable]:
        """Create every variable declared in this scope; names live in keys."""
        if not isinstance(raw, Mapping):
            raise _issue(f"{prefix}variables", "type", "variables 必须是对象")
        local: dict[str, Variable] = {}
        for name, body in raw.items():
            local[name] = self._variable(name, body,
                                         f"{prefix}variables.{name}")
        return local

    def _variable(self, name: str, body: Any, path: str) -> Variable:
        if not isinstance(body, Mapping):
            raise _issue(path, "type", "变量定义必须是对象")
        unknown = set(body) - _VARIABLE_FIELDS
        if unknown:
            key = sorted(unknown)[0]
            raise _issue(f"{path}.{key}", "unknown-field",
                         f"变量定义包含未知字段: {key}")
        self._check_shape(body.get("shape"), path)
        try:
            return Variable.from_dict({**body, "name": name})
        except VariError as exc:
            raise _issue(path, exc.code, exc.message) from exc
        except TypeError as exc:
            raise _issue(path, "type", str(exc)) from exc

    @staticmethod
    def _check_shape(raw: Any, path: str) -> None:
        """Validate each axis separately so a bad one gets its index."""
        if raw is None:
            return
        if not isinstance(raw, (list, tuple)):
            raise _issue(f"{path}.shape", "type", "shape 必须是数组")
        for index, dim in enumerate(raw):
            try:
                resolve_dim(dim)
            except VariError as exc:
                raise _issue(f"{path}.shape[{index}]", exc.code,
                             exc.message) from exc
            except TypeError as exc:
                raise _issue(f"{path}.shape[{index}]", "type",
                             str(exc)) from exc

    def _modules(
        self,
        raw: Any,
        prefix: str,
        merged: Mapping[str, Variable],
    ) -> dict[str, Module | BaseGraph]:
        if not isinstance(raw, Mapping):
            raise _issue(f"{prefix}modules", "type", "modules 必须是对象")
        nodes: dict[str, Module | BaseGraph] = {}
        for name, body in raw.items():
            path = f"{prefix}modules.{name}"
            nodes[name] = self._node(body, path, merged)
        return nodes

    def _node(
        self,
        body: Any,
        path: str,
        merged: Mapping[str, Variable],
    ) -> Module | BaseGraph:
        """A node with ``op`` is a module; a bare scope object is a subgraph."""
        if not isinstance(body, Mapping):
            raise _issue(path, "type", "节点必须是对象")
        if "op" in body:
            self._check_ports(body, path)
            module = self._module(body, path, merged)
            self._paths[id(module)] = path
            return module
        unknown = set(body) - _SCOPE_FIELDS
        if unknown:
            key = sorted(unknown)[0]
            raise _issue(f"{path}.{key}", "unknown-field",
                         f"子图节点包含未知字段: {key}")
        return self.load(body, path + ".", merged)

    @staticmethod
    def _check_ports(body: Mapping[str, Any], path: str) -> None:
        """Reject wrong-typed port lists before the module layer sees them."""
        for key in ("inputs", "outputs"):
            if key not in body:
                continue
            raw = body[key]
            if not isinstance(raw, (list, tuple)):
                raise _issue(f"{path}.{key}", "type",
                             f"{key} 必须是变量名数组")
            for index, name in enumerate(raw):
                if not isinstance(name, str):
                    raise _issue(f"{path}.{key}[{index}]", "type",
                                 f"{key} 的元素必须是变量名")

    @staticmethod
    def _module(
        body: Mapping[str, Any],
        path: str,
        merged: Mapping[str, Variable],
    ) -> Module:
        try:
            return Module.from_dict(body, merged)
        except VariError as exc:
            raise _issue(path, exc.code, exc.message) from exc
        except TypeError as exc:
            raise _issue(path, "type", str(exc)) from exc


class _ScopeGraph(Graph):
    """A graph that also remembers variables declared but not yet wired.

    The editor flow is declare first, wire later: an unwired declaration is
    real document content even though no port references it.  It stays out
    of ``variables`` (which describes the wiring) and is re-emitted by
    ``_scope``, so dump never loses it and reload never invents it.

    A declaration whose name already resolved to a *different* wired object
    cannot be represented at all — v2 keeps one variable entry per name per
    scope — so the loader rejects that collision instead of dropping the
    declaration (see ``_check_declaration_collision``).
    """

    def __init__(
        self,
        nodes: Mapping[str, Module | BaseGraph],
        declared: Mapping[str, Variable],
    ) -> None:
        super().__init__(nodes, defer_inference=True)
        self.detached = {
            name: variable
            for name, variable in declared.items()
            if name not in self.variables
        }

    def _scope(self, *, nested: bool) -> dict[str, object]:
        scope = super()._scope(nested=nested)
        variables = scope["variables"]
        if isinstance(variables, dict):
            for name, variable in self.detached.items():
                variables[name] = self._variable_body(name, variable)
            scope["variables"] = variables
        return scope


def _check_declaration_collision(
    declared: Mapping[str, Variable], graph: Graph, prefix: str
) -> None:
    """Reject a declaration that a different wired variable shadows.

    The ``variables`` table of a scope is both where declarations live and
    where module ports resolve names from.  When wiring resolved a name to a
    different object — the only way is a nested scope declaring its own
    boundary variable of that name — the document would hold two competing
    variables for one entry, and re-emitting it would silently drop the
    declaration.  The document error points at the declaration instead.
    """
    for name in sorted(declared):
        variable = declared[name]
        wired = graph.variables.get(name)
        if wired is None or wired is variable:
            continue
        raise _issue(
            f"{prefix}variables.{name}",
            "wire",
            f"变量 {name!r} 在同一作用域内既有声明又被接线到另一个变量对象: "
            "声明会被静默丢弃，v2 无法同时表示两者",
        )


def _infer(graph: BaseGraph, paths: Mapping[int, str]) -> None:
    """Infer every leaf module once, locating any failure by its node name."""
    for module in graph.steps:
        try:
            module.infer()
        except VariError as exc:
            raise _issue(paths.get(id(module), ""), exc.code,
                         exc.message) from exc
        except ValueError as exc:
            # A user module may leak a plain ValueError; the document boundary
            # still reports it as a located shape problem instead of crashing.
            raise _issue(paths.get(id(module), ""), "shape", str(exc)) from exc
        except TypeError as exc:
            raise _issue(paths.get(id(module), ""), "type", str(exc)) from exc


def _conflict_pairs(
    graph: BaseGraph, prefix: str, *, nested: bool
) -> Iterator[tuple[str, str, Shape, Shape]]:
    """Yield each declared-vs-inferred disagreement, most local first."""
    for name in sorted(graph.variables):
        variable = graph.variables[name]
        if nested and (name in graph.inputs or name in graph.outputs):
            continue
        conflict = variable.conflict()
        if conflict is None:
            continue
        computed, declared = conflict
        yield f"{prefix}variables.{name}", name, computed, declared
    for name in sorted(graph.modules):
        node = graph.modules[name]
        if isinstance(node, BaseGraph):
            yield from _conflict_pairs(node, f"{prefix}modules.{name}.",
                                       nested=True)


def _conflicts(
    graph: BaseGraph, prefix: str, *, nested: bool
) -> list[_Issue]:
    """Collect every declared-vs-inferred disagreement, most local first."""
    issues: list[_Issue] = []
    for path, name, computed, declared in _conflict_pairs(
        graph, prefix, nested=nested
    ):
        message = f"{name}: 推导得到 {computed}，固定为 {declared}"
        issues.append({"path": path, "code": "shape-conflict",
                       "message": message})
    return issues


def _solve_conflicts(
    graph: BaseGraph, paths: Mapping[int, str]
) -> list[_Issue]:
    """Turn shape conflicts into equations, solve, and infer once more.

    Each conflicting axis becomes one equation unless both sides already
    agree.  The solved symbols specialise every declaration (wired or not),
    then inference runs again; whatever still disagrees is returned.
    """
    pairs = list(_conflict_pairs(graph, "", nested=False))
    equations = [
        f"{axis} = {pinned}"
        for _, _, computed, declared in pairs
        for axis, pinned in zip(computed, declared)
        if axis != pinned
    ]
    if not equations:
        return _conflicts(graph, "", nested=False)
    from . import solver

    try:
        bindings = solver.solve(equations)
    except VariError as exc:
        raise _issue(pairs[0][0], exc.code, exc.message) from exc

    try:
        _specialise_declarations(graph, bindings)
    except VariError as exc:
        # The solution puts a declaration outside the dimension domain.
        raise _issue(pairs[0][0], "unsolved", exc.message) from exc
    _infer(graph, paths)
    return _conflicts(graph, "", nested=False)


def _specialise_declarations(
    graph: BaseGraph, bindings: Mapping[str, int]
) -> None:
    """Substitute solved symbols into every declaration in every scope."""
    for variable in _variables_in(graph):
        if variable.declared is None:
            continue
        declared = resolve_shape(variable.declared, bindings)
        variable.declared = declared
        variable.set_shape(declared)


def _variables_in(graph: BaseGraph) -> list[Variable]:
    """Every variable in this scope tree, including unwired declarations."""
    seen: dict[int, Variable] = {}
    pending = [graph]
    while pending:
        current = pending.pop()
        for variable in current.variables.values():
            seen.setdefault(id(variable), variable)
        detached = getattr(current, "detached", {})
        for variable in detached.values():
            seen.setdefault(id(variable), variable)
        for node in current.modules.values():
            if isinstance(node, BaseGraph):
                pending.append(node)
    return list(seen.values())


def _sorted_scope(scope: Mapping[str, Any]) -> dict[str, Any]:
    """Sort variable and module keys inside one scope, recursively."""
    raw_variables = scope["variables"]
    variables = {
        name: {
            key: raw_variables[name][key]
            for key in sorted(raw_variables[name])
        }
        for name in sorted(raw_variables)
    }
    raw_modules = scope["modules"]
    modules: dict[str, Any] = {}
    for name in sorted(raw_modules):
        body = raw_modules[name]
        modules[name] = body if "op" in body else _sorted_scope(body)
    return {"variables": variables, "modules": modules}


__all__ = ["Document"]
