"""Load and dump v2 documents: JSON text in, a validated graph out.

A document is the AI-facing face of a model.  The top level owns ``version``
and an optional ``solve`` switch, plus the root scope's ``variables`` and
``modules``.  Every nested subgraph is a bare scope object which may also
carry optional beta.3 metadata: plain-text ``description``, ``paramDefs`` and
``params``.  Variables and leaf modules may carry ``description`` too, and
shape-op leaf modules may carry ``params`` bound to their operator schema.

Loading validates parameter definitions before anything is instantiated,
resolves each scope's own params against the direct parent's already
resolved values, then resolves leaf ``params`` and concat/split ``axis``
references against the containing scope before a runtime module is built.
Nested scopes may mark a local, unwritten, consumed input variable with
``embedded``: the marker stores its stable key, the declaration holds its
current dtype/shape, and only the declaring layer hides it from its exposed
inputs.  Internal readers, inference and descendant boundaries still share
the same variable object.
Runtime modules therefore only ever see resolved JSON values; the raw
references, defaults and descriptions are kept in a side table beside the
graph so dumping preserves them without materialising defaults.

Loading rebuilds the graph by name, re-infers every shape exactly once, and
reports any failure as a :class:`DocumentError` whose ``issues`` point at
the JSON path that caused it.  Dumping sorts keys, so loading and re-dumping
a document is byte-for-byte stable.  Variables declared but not yet wired are
kept per scope, so the edit flow of declare first and wire later round-trips.
"""

from __future__ import annotations

import copy
import json
from collections import ChainMap
from collections.abc import Iterator, Mapping
from types import MappingProxyType
from typing import Any

from .errors import CycleError, DocumentError, VariError, WireError
from .graph import BaseGraph, Graph
from .module import Module, registered
from .parameters import (
    ParameterError,
    resolve_params,
    resolve_ref,
    validate_defs,
    validate_description,
)
from .shape import Shape, resolve_dim, resolve_shape
from .variable import Variable

_VERSION = 2

_TOP_FIELDS = frozenset({"version", "variables", "modules", "solve"})
_SCOPE_FIELDS = frozenset(
    {"variables", "modules", "description", "paramDefs", "params"}
)
_VARIABLE_FIELDS = frozenset({"dtype", "shape", "description", "embedded"})
_UNSAFE_NAMES = frozenset({"__proto__", "constructor", "prototype"})

_Issue = dict[str, str]
_MISSING = object()
_ABSENT = object()
_UNCHANGED = object()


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


def _check_model_name(name: object, path: str, kind: str) -> None:
    """Reject reserved names that could poison prototypes in any consumer."""
    if not isinstance(name, str):
        return
    if name in _UNSAFE_NAMES or (name.startswith("__") and name.endswith("__")):
        raise _issue(
            path, "name", f"{kind}名不能使用保留或可能污染原型的名称: {name!r}"
        )


def _read_description(raw: object, path: str) -> str:
    """Validate one stored description; explicit null is a bad value."""
    if raw is None:
        raise _issue(path, "description", "description 必须是字符串，不能为 null")
    try:
        return validate_description(raw)
    except ParameterError as exc:
        raise _issue(path, "description", exc.message) from exc
    except ValueError as exc:
        raise _issue(path, "description", str(exc)) from exc


def _check_embedded_key(raw: object, path: str) -> None:
    """Validate one embedded stable key: a safe variable identifier."""
    if not isinstance(raw, str) or not raw.isidentifier():
        raise _issue(path, "embedded", f"embedded 必须是合法标识符字符串: {raw!r}")
    if raw in _UNSAFE_NAMES or (raw.startswith("__") and raw.endswith("__")):
        raise _issue(
            path,
            "embedded",
            f"embedded 不能使用保留或可能污染原型的名称: {raw!r}",
        )


def _param_issue(prefix: str, exc: ParameterError) -> DocumentError:
    """Locate a parameter-schema/value error inside the document tree."""
    rel = ".".join(str(part) for part in exc.path) if exc.path else ""
    return _issue(f"{prefix}{rel}", exc.code or "params", exc.message)


class _DocumentMeta:
    """Raw metadata kept beside the graph so dumps preserve what was written.

    ``scopes`` is keyed by graph object id (root scope and each subgraph),
    ``variables`` by Variable id, and ``modules`` by leaf Module id.  Only
    explicitly written fields are stored, so absent fields stay absent and
    defaults or references are never materialised by a dump.
    """

    __slots__ = ("scopes", "variables", "modules")

    def __init__(self) -> None:
        self.scopes: dict[int, dict[str, object]] = {}
        self.variables: dict[int, str] = {}
        self.modules: dict[int, dict[str, object]] = {}

    def copy(self) -> _DocumentMeta:
        cloned = _DocumentMeta()
        cloned.scopes = copy.deepcopy(self.scopes)
        cloned.variables = dict(self.variables)
        cloned.modules = copy.deepcopy(self.modules)
        return cloned


def _canonical_value(value: object) -> object:
    """Deep-copy one raw JSON value, keeping list order and mapping keys."""
    if isinstance(value, Mapping):
        return {str(key): _canonical_value(value[key]) for key in value}
    if isinstance(value, (list, tuple)):
        return [_canonical_value(item) for item in value]
    return value


def _canonical_defs(defs: Mapping[str, Mapping[str, object]]) -> dict[str, object]:
    """Canonical raw paramDefs for stable dumps (names/fields sorted)."""
    return {
        name: {key: _canonical_value(body[key]) for key in sorted(body)}
        for name, body in sorted(defs.items())
    }


def _canonical_params(params: Mapping[str, object]) -> dict[str, object]:
    """Canonical raw params (names sorted), references left untouched."""
    return {name: _canonical_value(params[name]) for name in sorted(params)}


class Document:
    """A loaded v2 document: one graph plus its optional solve switch."""

    def __init__(
        self, graph: Graph, solve: bool = False, *, _meta: _DocumentMeta | None = None
    ) -> None:
        self.graph = graph
        self.solve = solve
        self._meta = _meta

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
        scope = {key: payload[key] for key in ("variables", "modules") if key in payload}
        paths: dict[int, str] = {}
        meta = _DocumentMeta()
        graph = _ScopeLoader(paths, meta).load(scope, "", {}, {})
        _infer(graph, paths)
        solve = payload.get("solve", False)
        conflicts = _conflicts(graph, "", nested=False)
        if conflicts:
            if not solve:
                raise DocumentError(_summarise(conflicts), conflicts)
            conflicts = _solve_conflicts(graph, paths)
            if conflicts:
                raise DocumentError(_summarise(conflicts), conflicts)
        return cls(graph, solve, _meta=meta)

    def dump(self) -> str:
        """Serialise the graph back to deterministic v2 JSON text."""
        if self._meta is None:
            scope = _sorted_scope(self.graph.to_dict())
            data: dict[str, Any] = {"version": _VERSION}
            if self.solve:
                data["solve"] = True
            data["variables"] = scope["variables"]
            data["modules"] = scope["modules"]
            return json.dumps(data, ensure_ascii=False, indent=2)
        scope = _dump_scope(self.graph, self._meta, nested=False)
        data = {"version": _VERSION}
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

    def try_description_update(self, payload: object) -> Document | None:
        """Fast path for a description-only edit; never re-infers shapes.

        ``payload`` is the proposed decoded document object (a JSON string is
        accepted as a convenience).  It qualifies only when, after taking
        away descriptions of variables, leaf modules and subgraph instances
        (at every nesting level), it is strictly identical to this
        document's current dump: same keys, same values, same JSON types
        (``True`` is not ``1``, ``1`` is not ``1.0``), and no unknown fields
        or changed parameter definitions (a description nested inside a
        paramDefs entry is not an editable node description).  A qualified
        payload returns a new Document sharing the already-inferred graph
        with refreshed metadata; ``self`` is never modified.  Anything else
        -- invalid descriptions, null, structural edits, malformed input --
        returns ``None`` so the caller falls back to :meth:`Document.load`
        for the normal validation and error report.
        """
        if self._meta is None:
            return None
        if isinstance(payload, (str, bytes, bytearray)):
            try:
                payload = json.loads(payload)
            except (TypeError, ValueError):
                return None
        if not isinstance(payload, Mapping):
            return None
        try:
            baseline = json.loads(self.dump())
            proposed = copy.deepcopy(payload)
            expected = copy.deepcopy(baseline)
            if not isinstance(proposed, dict) or not isinstance(expected, dict):
                return None
            scope_desc: dict[tuple[object, ...], object] = {}
            var_desc: dict[tuple[object, ...], object] = {}
            mod_desc: dict[tuple[object, ...], object] = {}
            if not _strip_scope_descriptions(
                proposed, expected, (), scope_desc, var_desc, mod_desc, root=True
            ):
                return None
            if not _strict_equal(proposed, expected):
                return None
            meta = self._meta.copy()
            _apply_description_changes(
                self.graph, (), meta, scope_desc, var_desc, mod_desc, root=True
            )
            return Document(self.graph, self.solve, _meta=meta)
        except Exception:
            # The fast path must never raise: anything unexpected declines and
            # the caller falls back to the normal validating load.
            return None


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
    """Restore one lexical scope, recording JSON paths and preserved metadata."""

    def __init__(self, paths: dict[int, str], meta: _DocumentMeta) -> None:
        self._paths = paths
        self._meta = meta

    def load(
        self,
        scope: Mapping[str, Any],
        prefix: str,
        inherited: Mapping[str, Variable],
        outer_params: Mapping[str, object] | None = None,
    ) -> Graph:
        """Rebuild one scope: metadata/params first, then variables and nodes."""
        if not isinstance(scope, Mapping):
            raise _issue(_scope_path(prefix), "type", "作用域必须是对象")
        unknown = set(scope) - _SCOPE_FIELDS
        if unknown:
            key = sorted(unknown)[0]
            raise _issue(f"{prefix}{key}", "unknown-field",
                         f"作用域包含未知字段: {key}")
        description: object = _MISSING
        if "description" in scope:
            description = _read_description(
                scope["description"], f"{prefix}description"
            )
        defs: dict[str, dict[str, object]] = {}
        if "paramDefs" in scope:
            raw_defs = scope["paramDefs"]
            if raw_defs is None:
                raise _issue(f"{prefix}paramDefs", "type", "paramDefs 必须是对象")
            try:
                defs = validate_defs(raw_defs)
            except ParameterError as exc:
                raise _param_issue(prefix, exc) from exc
            except ValueError as exc:
                raise _issue(f"{prefix}paramDefs", "params", str(exc)) from exc
        params_present = "params" in scope
        raw_params: Mapping[str, object] = {}
        if params_present:
            raw_value = scope["params"]
            if not isinstance(raw_value, Mapping):
                raise _issue(f"{prefix}params", "type", "params 必须是对象")
            raw_params = raw_value
        try:
            resolved_params = resolve_params(defs, raw_params, outer_params)
        except ParameterError as exc:
            raise _param_issue(prefix, exc) from exc
        except ValueError as exc:
            raise _issue(f"{prefix}params", "params", str(exc)) from exc
        local, embedded_ids = self._variables(
            scope.get("variables", {}), prefix, root=not prefix
        )
        merged = ChainMap(local, inherited)
        nodes = self._modules(
            scope.get("modules", {}), prefix, merged, resolved_params
        )
        # Only wiring failures are caught here; a TypeError from this point
        # on would be an internal bug, not a document problem.
        try:
            graph = _ScopeGraph(nodes, local, embedded_ids)
        except (WireError, CycleError) as exc:
            raise _issue(_scope_path(prefix), exc.code, exc.message) from exc
        _check_declaration_collision(local, graph, prefix)
        _check_embedded_declarations(local, graph, prefix, embedded_ids)
        scope_meta: dict[str, object] = {}
        if description is not _MISSING:
            scope_meta["description"] = description
        if "paramDefs" in scope:
            scope_meta["paramDefs"] = _canonical_defs(defs)
        if params_present:
            scope_meta["params"] = _canonical_params(raw_params)
        self._meta.scopes[id(graph)] = scope_meta
        return graph

    def _variables(
        self, raw: Any, prefix: str, *, root: bool
    ) -> tuple[dict[str, Variable], set[int]]:
        """Create this scope's variables; also collect embedded object ids."""
        if not isinstance(raw, Mapping):
            raise _issue(f"{prefix}variables", "type", "variables 必须是对象")
        local: dict[str, Variable] = {}
        embedded_ids: set[int] = set()
        for name, body in raw.items():
            path = f"{prefix}variables.{name}"
            _check_model_name(name, path, "变量")
            variable = self._variable(name, body, path, root=root)
            local[name] = variable
            if variable.embedded is not None:
                embedded_ids.add(id(variable))
        return local, embedded_ids

    def _variable(
        self, name: str, body: Any, path: str, *, root: bool
    ) -> Variable:
        if not isinstance(body, Mapping):
            raise _issue(path, "type", "变量定义必须是对象")
        unknown = set(body) - _VARIABLE_FIELDS
        if unknown:
            key = sorted(unknown)[0]
            raise _issue(f"{path}.{key}", "unknown-field",
                         f"变量定义包含未知字段: {key}")
        description: object = _MISSING
        if "description" in body:
            description = _read_description(body["description"], f"{path}.description")
        if "embedded" in body:
            if root:
                raise _issue(
                    f"{path}.embedded",
                    "embedded",
                    "根作用域变量不能标记 embedded：内嵌变量只能声明在子图局部",
                )
            _check_embedded_key(body["embedded"], f"{path}.embedded")
        self._check_shape(body.get("shape"), path)
        payload = {key: value for key, value in body.items() if key != "description"}
        try:
            variable = Variable.from_dict({**payload, "name": name})
        except VariError as exc:
            raise _issue(path, exc.code, exc.message) from exc
        except TypeError as exc:
            raise _issue(path, "type", str(exc)) from exc
        if description is not _MISSING:
            self._meta.variables[id(variable)] = description
        return variable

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
        outer_params: Mapping[str, object],
    ) -> dict[str, Module | BaseGraph]:
        if not isinstance(raw, Mapping):
            raise _issue(f"{prefix}modules", "type", "modules 必须是对象")
        nodes: dict[str, Module | BaseGraph] = {}
        for name, body in raw.items():
            path = f"{prefix}modules.{name}"
            _check_model_name(name, path, "节点")
            nodes[name] = self._node(body, path, merged, outer_params)
        return nodes

    def _node(
        self,
        body: Any,
        path: str,
        merged: Mapping[str, Variable],
        outer_params: Mapping[str, object],
    ) -> Module | BaseGraph:
        """A node with ``op`` is a module; a bare scope object is a subgraph."""
        if not isinstance(body, Mapping):
            raise _issue(path, "type", "节点必须是对象")
        if "op" in body:
            self._check_ports(body, path)
            module, module_meta = self._module(body, path, merged, outer_params)
            self._paths[id(module)] = path
            self._meta.modules[id(module)] = module_meta
            return module
        unknown = set(body) - _SCOPE_FIELDS
        if unknown:
            key = sorted(unknown)[0]
            raise _issue(f"{path}.{key}", "unknown-field",
                         f"子图节点包含未知字段: {key}")
        return self.load(body, path + ".", merged, outer_params)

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

    def _module(
        self,
        body: Mapping[str, Any],
        path: str,
        merged: Mapping[str, Variable],
        outer_params: Mapping[str, object],
    ) -> tuple[Module, dict[str, object]]:
        """Resolve untrusted metadata/params/axis, then build one leaf module."""
        description: object = _MISSING
        if "description" in body:
            description = _read_description(body["description"], f"{path}.description")
        meta: dict[str, object] = {}
        if description is not _MISSING:
            meta["description"] = description
        data: dict[str, Any] = {
            key: value for key, value in body.items() if key != "description"
        }
        op = body.get("op")
        module_cls = registered().get(op) if isinstance(op, str) else None
        shape_def = (
            _shape_definition(op, module_cls)
            if module_cls is not None and isinstance(op, str)
            else None
        )
        if shape_def is not None:
            raw_defs = getattr(shape_def, "param_defs", None)
            try:
                param_defs = validate_defs(
                    raw_defs if isinstance(raw_defs, Mapping) else {}
                )
            except ParameterError as exc:
                raise _param_issue(path + ".", exc) from exc
            params_present = "params" in body
            raw_params = body.get("params", {}) if params_present else {}
            if not isinstance(raw_params, Mapping):
                raise _issue(f"{path}.params", "type", "params 必须是对象")
            try:
                resolved_leaf = resolve_params(param_defs, raw_params, outer_params)
            except ParameterError as exc:
                raise _param_issue(path + ".", exc) from exc
            except ValueError as exc:
                raise _issue(f"{path}.params", "params", str(exc)) from exc
            meta["shape_op"] = True
            if params_present:
                meta["params"] = _canonical_params(raw_params)
            if param_defs:
                # Runtime modules receive only resolved JSON values, never refs.
                data["params"] = resolved_leaf
            else:
                # A schema-less shape op exposes no params field on its class;
                # an explicit empty params object is still preserved for dump.
                data.pop("params", None)
        elif op in ("concat", "split") and "axis" in body:
            raw_axis = body["axis"]
            if isinstance(raw_axis, Mapping):
                try:
                    resolved_axis = resolve_ref(raw_axis, outer_params)
                except ParameterError as exc:
                    raise _issue(f"{path}.axis", exc.code or "params",
                                 exc.message) from exc
                except ValueError as exc:
                    raise _issue(f"{path}.axis", "type", str(exc)) from exc
                if type(resolved_axis) is not int:
                    ref_name = raw_axis.get("$param")
                    detail = (
                        f"axis 引用 {ref_name!r} 必须解析为整数"
                        if isinstance(ref_name, str)
                        else "axis 引用必须解析为整数"
                    )
                    raise _issue(f"{path}.axis", "type", detail)
                data["axis"] = resolved_axis
                meta["axis_ref"] = _canonical_value(raw_axis)
        try:
            module = Module.from_dict(data, merged)
        except VariError as exc:
            raise _issue(path, exc.code, exc.message) from exc
        except TypeError as exc:
            raise _issue(path, "type", str(exc)) from exc
        except ValueError as exc:
            raise _issue(path, "type", str(exc)) from exc
        return module, meta


def _shape_definition(op_name: str, module_cls: type[Module]) -> object | None:
    """Find the installed ShapeOp schema behind a registered leaf class."""
    from . import shape_ops

    shape_op = shape_ops.installed_shape_ops().get(op_name)
    if shape_op is not None:
        return shape_op
    # Fallback for a dynamically built class that exposes the same attrs.
    if (
        getattr(module_cls, "param_defs", None) is not None
        and hasattr(module_cls, "description")
    ):
        return module_cls
    return None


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
        embedded_ids: set[int] | None = None,
    ) -> None:
        super().__init__(nodes, defer_inference=True)
        # An embedded input is a local declaration of *this* scope only.  It is
        # hidden from this scope's external inputs, while descendant scopes that
        # inherit it still see it as one of their own boundary inputs.  Outputs
        # are untouched: an embedded variable may not be written at all.
        if embedded_ids is None:
            embedded_ids = {
                id(variable)
                for variable in declared.values()
                if variable.embedded is not None
            }
        if embedded_ids:
            self.inputs = MappingProxyType(
                {
                    name: variable
                    for name, variable in self.inputs.items()
                    if id(variable) not in embedded_ids
                }
            )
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


def _scope_variables(
    graph: BaseGraph, nested: bool
) -> list[tuple[str, Variable]]:
    """The variables a scope dump owns, sorted by name (boundary omitted)."""
    selected: dict[str, Variable] = {}
    for name, variable in graph.variables.items():
        if nested and (name in graph.inputs or name in graph.outputs):
            continue
        selected[name] = variable
    for name, variable in getattr(graph, "detached", {}).items():
        selected[name] = variable
    return [(name, selected[name]) for name in sorted(selected)]


def _dump_scope(
    graph: BaseGraph, meta: _DocumentMeta, *, nested: bool
) -> dict[str, object]:
    """Build one scope body from the graph plus its preserved raw metadata."""
    variables: dict[str, object] = {}
    for name, variable in _scope_variables(graph, nested):
        body = graph._variable_body(name, variable)
        ordered = {key: body[key] for key in sorted(body)}
        description = meta.variables.get(id(variable))
        if description is not None:
            ordered["description"] = description
        variables[name] = ordered
    modules: dict[str, object] = {}
    for name in sorted(graph.modules):
        node = graph.modules[name]
        if isinstance(node, BaseGraph):
            modules[name] = _dump_scope(node, meta, nested=True)
            continue
        body = node.to_dict()
        module_meta = meta.modules.get(id(node), {})
        if module_meta.get("shape_op"):
            if "params" in module_meta:
                body["params"] = copy.deepcopy(module_meta["params"])
            else:
                # Defaults filled for runtime must not be materialised on dump.
                body.pop("params", None)
        if "description" in module_meta:
            body["description"] = module_meta["description"]
        else:
            body.pop("description", None)
        if "axis_ref" in module_meta:
            body["axis"] = copy.deepcopy(module_meta["axis_ref"])
        modules[name] = body
    scope: dict[str, object] = {"variables": variables, "modules": modules}
    scope_meta = meta.scopes.get(id(graph), {})
    for key in ("description", "paramDefs", "params"):
        if key in scope_meta:
            scope[key] = copy.deepcopy(scope_meta[key])
    return scope


def _strict_equal(left: object, right: object) -> bool:
    """Structural equality that keeps JSON types apart (True is not 1)."""
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        if left.keys() != right.keys():
            return False
        return all(_strict_equal(left[key], right[key]) for key in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(
            _strict_equal(a, b) for a, b in zip(left, right)
        )
    return left == right


def _take_description(
    proposed: dict[str, object],
    expected: dict[str, object],
    store: dict[tuple[object, ...], object],
    key: tuple[object, ...],
) -> bool:
    """Remove one editable description from both sides and record the new one."""
    if "description" in proposed:
        raw = proposed.pop("description")
        try:
            text = validate_description(raw)
        except (ParameterError, ValueError, TypeError):
            return False
        store[key] = text
    else:
        store[key] = _ABSENT
    expected.pop("description", None)
    return True


def _strip_scope_descriptions(
    proposed: dict[str, object],
    expected: dict[str, object],
    scope_path: tuple[object, ...],
    scope_desc: dict[tuple[object, ...], object],
    var_desc: dict[tuple[object, ...], object],
    mod_desc: dict[tuple[object, ...], object],
    *,
    root: bool,
) -> bool:
    """Validate editable descriptions and strip them for strict comparison."""
    if not isinstance(proposed, dict) or not isinstance(expected, dict):
        return False
    if root:
        # The root scope owns no description: only its variables/modules do.
        pass
    elif not _take_description(proposed, expected, scope_desc, scope_path):
        return False
    p_vars = proposed.get("variables")
    e_vars = expected.get("variables")
    if not isinstance(p_vars, dict) or not isinstance(e_vars, dict):
        return False
    for name, e_body in e_vars.items():
        if name not in p_vars:
            return False
        p_body = p_vars[name]
        if not isinstance(p_body, dict) or not isinstance(e_body, dict):
            return False
        if not _take_description(
            p_body, e_body, var_desc, (*scope_path, "variables", name)
        ):
            return False
    p_mods = proposed.get("modules")
    e_mods = expected.get("modules")
    if not isinstance(p_mods, dict) or not isinstance(e_mods, dict):
        return False
    for name, e_body in e_mods.items():
        if name not in p_mods:
            return False
        p_body = p_mods[name]
        if not isinstance(p_body, dict) or not isinstance(e_body, dict):
            return False
        if "op" in e_body:
            if not _take_description(
                p_body, e_body, mod_desc, (*scope_path, "modules", name)
            ):
                return False
        else:
            if not _strip_scope_descriptions(
                p_body, e_body, (*scope_path, "modules", name),
                scope_desc, var_desc, mod_desc, root=False,
            ):
                return False
    return True


def _apply_description_changes(
    graph: BaseGraph,
    scope_path: tuple[object, ...],
    meta: _DocumentMeta,
    scope_desc: dict[tuple[object, ...], object],
    var_desc: dict[tuple[object, ...], object],
    mod_desc: dict[tuple[object, ...], object],
    *,
    root: bool,
) -> None:
    """Refresh a cloned metadata table from the validated description edits."""
    nested = not root
    scope_meta = meta.scopes.setdefault(id(graph), {})
    if not root:
        value = scope_desc.get(scope_path, _UNCHANGED)
        if value is _ABSENT:
            scope_meta.pop("description", None)
        elif value is not _UNCHANGED:
            scope_meta["description"] = value
    for name, variable in _scope_variables(graph, nested):
        value = var_desc.get((*scope_path, "variables", name), _UNCHANGED)
        if value is _ABSENT:
            meta.variables.pop(id(variable), None)
        elif value is not _UNCHANGED:
            meta.variables[id(variable)] = value  # type: ignore[assignment]
    for name in graph.modules:
        node = graph.modules[name]
        if isinstance(node, BaseGraph):
            _apply_description_changes(
                node, (*scope_path, "modules", name), meta,
                scope_desc, var_desc, mod_desc, root=False,
            )
            continue
        value = mod_desc.get((*scope_path, "modules", name), _UNCHANGED)
        module_meta = meta.modules.setdefault(id(node), {})
        if value is _ABSENT:
            module_meta.pop("description", None)
        elif value is not _UNCHANGED:
            module_meta["description"] = value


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


def _check_embedded_declarations(
    declared: Mapping[str, Variable],
    graph: Graph,
    prefix: str,
    embedded_ids: set[int],
) -> None:
    """Validate the local embedded-input declarations of one scope.

    An embedded variable is a *local* input declaration: it must be unique by
    its stable key inside this layer, must never be written by any leaf in the
    scope subtree, and must be read by at least one such leaf (directly or
    through nested boundaries).  Readers and writers are matched by object
    identity, so a shadowing declaration in a child never counts as a use of
    the outer embedded variable.
    """
    if not embedded_ids:
        return
    embedded = sorted(
        (
            (name, variable)
            for name, variable in declared.items()
            if variable.embedded is not None
        ),
        key=lambda item: item[0],
    )
    seen: dict[str, str] = {}
    for name, variable in embedded:
        key = variable.embedded
        assert key is not None
        previous = seen.get(key)
        if previous is not None:
            raise _issue(
                f"{prefix}variables.{name}.embedded",
                "embedded",
                f"embedded 标识 {key!r} 在同一作用域重复: 已被变量 {previous!r} 使用",
            )
        seen[key] = name
    read: set[int] = set()
    written: set[int] = set()
    for module in graph.steps:
        read.update(id(variable) for variable in module.inputs)
        written.update(id(variable) for variable in module.outputs)
    for name, variable in embedded:
        if id(variable) in written:
            raise _issue(
                f"{prefix}variables.{name}.embedded",
                "embedded",
                f"内嵌变量 {name!r} 不能被写入: 本层或子图内有算子写入它",
            )
        if id(variable) not in read:
            raise _issue(
                f"{prefix}variables.{name}.embedded",
                "embedded",
                f"内嵌变量 {name!r} 没有被任何算子读取",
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
