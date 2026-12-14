"""Load and dump v2 documents: JSON text in, a validated graph out.

A document is the AI-facing face of a model.  The top level owns ``version``
and an optional ``solve`` switch; every scope owns ``variables`` and
``modules``, and a subgraph is just a bare scope object.  Loading rebuilds the
graph by name, re-infers every shape exactly once, and reports any failure as
a :class:`DocumentError` whose ``issues`` point at the JSON path that caused
it.  Dumping sorts keys, so loading and re-dumping a document is
byte-for-byte stable.
"""

from __future__ import annotations

import json
from collections import ChainMap
from collections.abc import Mapping
from typing import Any

from .errors import DocumentError, VariError
from .graph import BaseGraph, Graph
from .module import Module
from .shape import Shape, resolve_dim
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
        if conflicts and not solve:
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
        """Return the known shape of every variable that has one."""
        return {
            variable.name: variable.shape
            for variable in self.graph.variables.values()
            if variable.shape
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
            raise _issue(_scope_path(prefix), "json", "作用域必须是对象")
        unknown = set(scope) - _SCOPE_FIELDS
        if unknown:
            key = sorted(unknown)[0]
            raise _issue(f"{prefix}{key}", "unknown-field",
                         f"作用域包含未知字段: {key}")
        local = self._variables(scope.get("variables", {}), prefix)
        merged = ChainMap(local, inherited)
        nodes = self._modules(scope.get("modules", {}), prefix, merged)
        try:
            return Graph(nodes, defer_inference=True)
        except VariError as exc:
            raise _issue(_scope_path(prefix), exc.code, exc.message) from exc
        except TypeError as exc:
            raise _issue(_scope_path(prefix), "json", str(exc)) from exc

    def _variables(self, raw: Any, prefix: str) -> dict[str, Variable]:
        """Create every variable declared in this scope; names live in keys."""
        if not isinstance(raw, Mapping):
            raise _issue(f"{prefix}variables", "json", "variables 必须是对象")
        local: dict[str, Variable] = {}
        for name, body in raw.items():
            local[name] = self._variable(name, body,
                                         f"{prefix}variables.{name}")
        return local

    def _variable(self, name: str, body: Any, path: str) -> Variable:
        if not isinstance(body, Mapping):
            raise _issue(path, "json", "变量定义必须是对象")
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
            raise _issue(path, "json", str(exc)) from exc

    @staticmethod
    def _check_shape(raw: Any, path: str) -> None:
        """Validate each axis separately so a bad one gets its index."""
        if raw is None:
            return
        if not isinstance(raw, (list, tuple)):
            raise _issue(f"{path}.shape", "json", "shape 必须是数组")
        for index, dim in enumerate(raw):
            try:
                resolve_dim(dim)
            except VariError as exc:
                raise _issue(f"{path}.shape[{index}]", exc.code,
                             exc.message) from exc
            except TypeError as exc:
                raise _issue(f"{path}.shape[{index}]", "json",
                             str(exc)) from exc

    def _modules(
        self,
        raw: Any,
        prefix: str,
        merged: Mapping[str, Variable],
    ) -> dict[str, Module | BaseGraph]:
        if not isinstance(raw, Mapping):
            raise _issue(f"{prefix}modules", "json", "modules 必须是对象")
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
            raise _issue(path, "json", "节点必须是对象")
        if "op" in body:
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
            raise _issue(path, "json", str(exc)) from exc


def _infer(graph: BaseGraph, paths: Mapping[int, str]) -> None:
    """Infer every leaf module once, locating any failure by its node name."""
    for module in graph.steps:
        try:
            module.infer()
        except VariError as exc:
            raise _issue(paths.get(id(module), ""), exc.code,
                         exc.message) from exc
        except TypeError as exc:
            raise _issue(paths.get(id(module), ""), "type", str(exc)) from exc


def _conflicts(
    graph: BaseGraph, prefix: str, *, nested: bool
) -> list[_Issue]:
    """Collect every declared-vs-inferred disagreement, most local first."""
    issues: list[_Issue] = []
    for name in sorted(graph.variables):
        variable = graph.variables[name]
        if nested and (name in graph.inputs or name in graph.outputs):
            continue
        conflict = variable.conflict()
        if conflict is None:
            continue
        computed, declared = conflict
        message = f"{name}: 推导得到 {computed}，固定为 {declared}"
        issues.append({"path": f"{prefix}variables.{name}",
                       "code": "shape-conflict", "message": message})
    for name in sorted(graph.modules):
        node = graph.modules[name]
        if isinstance(node, BaseGraph):
            issues.extend(_conflicts(node, f"{prefix}modules.{name}.",
                                     nested=True))
    return issues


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
