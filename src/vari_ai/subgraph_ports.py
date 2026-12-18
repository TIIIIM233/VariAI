"""Pure helpers for versioned shared subgraphs.

This module owns the JSON-shaped data contract shared by the library, the
service and the editor: canonical digests, boundary candidates, the fully
expanded v2 snapshot, port interfaces (identity, inheritance and diffs) and
structural definition validation.

It deliberately depends only on the standard library, :class:`SubgraphError`
and :func:`vari_ai.shape.resolve_dim`: it never imports the document loader or
the operator registry, so validating a snapshot never registers or instantiates
an operator.  Every function treats its inputs as read-only.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
from collections.abc import Mapping, Sequence
from typing import Any, NoReturn

from .errors import VariError
from .shape import resolve_dim

# --- shared contract constants --------------------------------------------

MAX_PORTS = 64
MAX_PORT_NAME = 80
MAX_VARIABLE_NAME = 64
MAX_DEPTH = 32
MAX_NODES = 2000
MAX_SNAPSHOT_BYTES = 512 * 1024
MAX_DEPENDENCIES = 64
MAX_DEPENDENCY_DEPTH = 32
SNAPSHOT_BODY = "body"
_MAX_SUBGRAPH_BODY = 64 * 1024
LIBRARY_VERSION = 1
INDEX_VERSION = 1
LOCK_FILE = "library.lock"

INPUT = "input"
OUTPUT = "output"
DIRECTIONS = (INPUT, OUTPUT)

_PORT_ID_RE = re.compile(r"^p_[0-9a-f]{12}$")
_MODULE_ID_RE = re.compile(r"^mod_[0-9a-f]{12}$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_FINGERPRINT_SHA_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_FINGERPRINT_MODULE_RE = re.compile(
    r"^module:[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$"
)
_LIBRARY_FIELDS = frozenset(
    {
        "moduleId",
        "portId",
        "instanceId",
        "definitionDigest",
        "semanticDigest",
        "snapshotDigest",
        "portOrder",
        "moduleName",
        "category",
        "bindings",
        "library",
    }
)
_DEFINITION_FIELDS = ("snapshot", "interface", "dependencies", "ops")
_VERSION_EXTRA_FIELDS = frozenset({"version", "definitionDigest", "semanticDigest"})
_MISSING = object()
_SCOPE_META_FIELDS = ("description", "paramDefs", "params")
_SCOPE_FIELDS = frozenset({"variables", "modules", "description", "paramDefs", "params"})
_LEAF_FIELDS = frozenset({"op", "inputs", "outputs", "params", "description"})
_VARIABLE_FIELDS = frozenset({"dtype", "shape", "description", "embedded"})


# --- errors -----------------------------------------------------------------


class SubgraphError(VariError):
    """A subgraph operation failed; every issue carries a JSON path.

    ``issues`` entries are ``{"path": ..., "code": ..., "message": ...}``;
    an error raised without issues gets a single path-less one.
    """

    code = "subgraph"

    def __init__(
        self, message: str, issues: list[dict[str, str]] | None = None
    ) -> None:
        super().__init__(message)
        self.issues: list[dict[str, str]] = (
            list(issues)
            if issues is not None
            else [{"path": "", "code": self.code, "message": message}]
        )


def issue(path: str, code: str, message: str) -> dict[str, str]:
    """Build one located issue."""
    return {"path": path, "code": code, "message": message}


def fail(
    issues: "Mapping[str, str] | Sequence[Mapping[str, str]]",
    message: str | None = None,
) -> NoReturn:
    """Raise a :class:`SubgraphError` carrying one or more located issues."""
    if isinstance(issues, Mapping):
        items = [dict(issues)]
    else:
        items = [dict(item) for item in issues]
    if not items:
        items = [{"path": "", "code": "subgraph", "message": message or "子图操作失败"}]
    if message is None:
        if len(items) == 1:
            message = str(items[0].get("message", "子图操作失败"))
        else:
            detail = "; ".join(str(item.get("message", "")) for item in items)
            message = f"子图包含 {len(items)} 个问题: {detail}"
    raise SubgraphError(message, items)


# --- canonical JSON and digests ---------------------------------------------


def canonical_json(value: Any) -> str:
    """Serialise a JSON value canonically: sorted keys, compact, UTF-8 kept."""
    return json.dumps(
        value, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    )


def digest_json(value: Any) -> str:
    """SHA-256 of the canonical JSON text, as 64 lowercase hex characters."""
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def model_digest(text: str) -> str:
    """SHA-256 of the exact model text, as 64 lowercase hex characters."""
    if not isinstance(text, str):
        raise TypeError(f"model_digest 需要字符串，收到 {type(text).__name__}")
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def content_digest(
    snapshot: Any,
    dependencies: Any = _MISSING,
    ops: Any = _MISSING,
) -> str:
    """Digest of the version content without the interface.

    Accepts either a definition/version mapping (its snapshot, dependencies and
    ops are used) or the three values positionally or by keyword.
    """
    if (
        dependencies is _MISSING
        and ops is _MISSING
        and isinstance(snapshot, Mapping)
        and "snapshot" in snapshot
    ):
        dependencies = snapshot["dependencies"]
        ops = snapshot["ops"]
        snapshot = snapshot["snapshot"]
    elif dependencies is _MISSING or ops is _MISSING:
        raise TypeError("content_digest 需要 snapshot、dependencies 和 ops")
    return digest_json(
        {"snapshot": snapshot, "dependencies": dependencies, "ops": ops}
    )


def definition_digest(definition: Mapping[str, Any]) -> str:
    """Digest of snapshot, interface, dependencies and ops."""
    return digest_json(
        {
            "snapshot": definition["snapshot"],
            "interface": definition["interface"],
            "dependencies": definition["dependencies"],
            "ops": definition["ops"],
        }
    )


def semantic_digest(
    definition: Mapping[str, Any], port_origins: Mapping[str, str | None] | None = None
) -> str:
    """Digest of a definition with new port ids replaced by their origin.

    ``port_origins`` is the mapping returned by :func:`build_interface`:
    new port id -> inherited old port id or ``None``.  A port that inherited
    an old id contributes that old id; a new port contributes ``None``, so
    re-numbering new ports does not change the semantic digest.
    """
    origins = port_origins or {}
    semantic_interface: dict[str, list[dict[str, Any]]] = {
        "inputs": [],
        "outputs": [],
    }
    for list_key, direction in (("inputs", INPUT), ("outputs", OUTPUT)):
        for port in definition["interface"].get(list_key, ()):
            semantic_interface[list_key].append(
                {
                    "portId": origins.get(port["portId"]),
                    "direction": direction,
                    "name": port["name"],
                    "placeholder": port["placeholder"],
                    "dtype": port["dtype"],
                    "shape": port["shape"],
                    "uses": list(port["uses"]),
                }
            )
    return digest_json(
        {
            "snapshot": definition["snapshot"],
            "interface": semantic_interface,
            "dependencies": definition["dependencies"],
            "ops": definition["ops"],
        }
    )


# --- small helpers ----------------------------------------------------------


def _join(prefix: str, rest: str) -> str:
    return f"{prefix}.{rest}" if prefix else rest


def _parameters():
    """Import the parameter semantics kernel lazily (avoids import cycles)."""
    from . import parameters

    return parameters


def _is_param_ref(value: Any) -> bool:
    return isinstance(value, Mapping) and len(value) == 1 and "$param" in value


def _validate_description(raw: Any, path: str, issues: list[dict[str, str]]) -> None:
    try:
        _parameters().validate_description(raw)
    except (ValueError, TypeError) as exc:
        issues.append(issue(path, "description", f"description 无效: {exc}"))


def _validate_defs(raw: Any, path: str, issues: list[dict[str, str]]) -> dict[str, Any]:
    """Validate optional paramDefs; return the declared definitions or {}."""
    if not isinstance(raw, Mapping):
        issues.append(issue(path, "param-defs", "paramDefs 必须是对象"))
        return {}
    try:
        defs = _parameters().validate_defs(raw)
    except (ValueError, TypeError) as exc:
        issues.append(issue(path, "param-defs", f"paramDefs 无效: {exc}"))
        return {}
    return dict(defs) if isinstance(defs, Mapping) else {}


def _validate_param_entry(defs: Mapping[str, Any], key: str, value: Any, path: str,
                          parent_names: "frozenset[str] | None", issues: list[dict[str, str]]) -> None:
    """Validate one raw param value: a literal (against its def) or a direct-parent ref."""
    if _is_param_ref(value):
        name = value["$param"]
        if not isinstance(name, str) or not name.isidentifier():
            issues.append(issue(f"{path}.$param", "param-ref", f"参数引用的名称必须是合法标识符: {name!r}"))
            return
        if parent_names is not None and name not in parent_names:
            issues.append(issue(
                path, "param-ref-scope",
                f"参数 {key} 引用 {name} 不在直接父级子图的 paramDefs 中（不可越级引用）",
            ))
        return
    if isinstance(value, Mapping):
        issues.append(issue(path, "param-value", "参数值只能是字面值或 {\"$param\": 名称}"))
        return
    if key not in defs:
        return
    try:
        _parameters().resolve_params({key: defs[key]}, {key: copy.deepcopy(value)}, outer={})
    except (ValueError, TypeError) as exc:
        issues.append(issue(path, "param-value", f"参数 {key} 无效: {exc}"))


def _validate_leaf_params(raw: Any, path: str, parent_names: "frozenset[str] | None",
                          issues: list[dict[str, str]]) -> None:
    """Check leaf param syntax and direct-parent refs; op schema is checked later."""
    if not isinstance(raw, Mapping):
        issues.append(issue(path, "param-value", "params 必须是对象"))
        return
    for key in sorted(raw, key=str):
        key_path = f"{path}.{key}"
        if not isinstance(key, str) or not key.isidentifier():
            issues.append(issue(key_path, "param-name", f"参数名必须是合法标识符: {key!r}"))
            continue
        value = raw[key]
        if _is_param_ref(value):
            _validate_param_entry({}, key, value, key_path, parent_names, issues)
        elif isinstance(value, Mapping):
            issues.append(issue(key_path, "param-value", "参数值只能是字面值或 {\"$param\": 名称}"))
        elif value is None:
            issues.append(issue(key_path, "param-value", "参数值不能为 null"))


def _resolve_dims(raw: list[Any], path: str, issues: list[dict[str, str]]) -> list[Any]:
    """Validate and canonicalise one JSON shape; append located issues."""
    resolved: list[Any] = []
    for index, dim in enumerate(raw):
        try:
            resolved.append(resolve_dim(dim))
        except VariError as exc:
            issues.append(issue(f"{path}[{index}]", exc.code, exc.message))
        except TypeError as exc:
            issues.append(issue(f"{path}[{index}]", "type", str(exc)))
    return resolved


_UNSAFE_EMBEDDED_NAMES = frozenset({"__proto__", "constructor", "prototype"})


def _valid_embedded_marker(value: Any) -> bool:
    """Whether a value is a safe stable key for an embedded declaration."""
    return (
        isinstance(value, str)
        and bool(value)
        and value.isidentifier()
        and value not in _UNSAFE_EMBEDDED_NAMES
        and not (value.startswith("__") and value.endswith("__"))
    )


def _validate_variables(
    raw: Any, base_path: str, issues: list[dict[str, str]], *,
    allow_embedded: bool = True,
) -> dict[str, tuple[str, list[Any] | None, bool]]:
    """Validate one scope's variable table; return name -> (dtype, shape, has_shape)."""
    result: dict[str, tuple[str, list[Any] | None, bool]] = {}
    if not isinstance(raw, Mapping):
        issues.append(issue(base_path, "type", "variables 必须是对象"))
        return result
    for name, body in raw.items():
        path = f"{base_path}.{name}"
        if not isinstance(name, str) or not name.isidentifier():
            issues.append(issue(path, "wire", f"变量名必须是合法标识符: {name!r}"))
            continue
        if len(name) > MAX_VARIABLE_NAME:
            issues.append(
                issue(
                    path,
                    "limit-name",
                    f"变量名过长（上限 {MAX_VARIABLE_NAME} 字符）: {name}",
                )
            )
        if not isinstance(body, Mapping):
            issues.append(issue(path, "type", "变量定义必须是对象"))
            continue
        ok = True
        for key in sorted(set(body) - _VARIABLE_FIELDS):
            issues.append(
                issue(
                    f"{path}.{key}",
                    "unknown-field",
                    f"变量定义包含未知字段: {key}",
                )
            )
        if "description" in body:
            _validate_description(body["description"], f"{path}.description", issues)
        if "embedded" in body:
            marker = body["embedded"]
            if not allow_embedded:
                issues.append(issue(
                    f"{path}.embedded", "embedded",
                    "根层变量不允许声明 embedded",
                ))
                ok = False
            elif not _valid_embedded_marker(marker):
                issues.append(issue(
                    f"{path}.embedded", "embedded",
                    "embedded 必须是非空安全标识符字符串，不能使用保留名",
                ))
                ok = False
        dtype = body.get("dtype", _MISSING)
        if dtype is _MISSING:
            issues.append(issue(f"{path}.dtype", "missing", "变量定义缺少 dtype"))
            ok = False
        elif not isinstance(dtype, str) or not dtype.strip():
            issues.append(issue(f"{path}.dtype", "dtype", "dtype 必须是非空字符串"))
            ok = False
        has_shape = "shape" in body
        shape: list[Any] | None = None
        if has_shape:
            raw_shape = body["shape"]
            if not isinstance(raw_shape, list):
                issues.append(issue(f"{path}.shape", "type", "shape 必须是数组"))
                ok = False
            else:
                shape = _resolve_dims(raw_shape, f"{path}.shape", issues)
                if len(shape) != len(raw_shape):
                    ok = False
        if ok:
            result[name] = (dtype, shape, has_shape)
    return result


# --- graph -> document adapter ---------------------------------------------


def _decl_body(variable: Any) -> dict[str, Any]:
    """Raw declaration body for one graph variable: only explicit shape."""
    body: dict[str, Any] = {"dtype": variable.dtype}
    declared = getattr(variable, "declared", None)
    if declared is not None:
        body["shape"] = list(declared)
    embedded = getattr(variable, "embedded", None)
    if isinstance(embedded, str) and embedded:
        body["embedded"] = embedded
    return body


def _doc_from_graph(graph: Any) -> dict[str, Any]:
    """Rebuild a document-shaped tree whose declarations keep their owner scope.

    A variable object shared with an ancestor stays declared there; only
    objects first seen in a scope are emitted as that scope's declarations.
    That preserves read/write ambiguity which a plain dump would privatise.
    """

    def convert(scope: Any, parent_objects: set[Any]) -> dict[str, Any]:
        own: dict[str, Any] = {}
        visible = set(parent_objects)
        for name, variable in scope.variables.items():
            visible.add(variable)
            if variable not in parent_objects:
                own[name] = _decl_body(variable)
        for name, variable in getattr(scope, "detached", {}).items():
            visible.add(variable)
            if variable not in parent_objects:
                own[name] = _decl_body(variable)
        modules: dict[str, Any] = {}
        for name, node in scope.modules.items():
            if hasattr(node, "modules") and hasattr(node, "variables"):
                modules[name] = convert(node, visible)
            else:
                modules[name] = node.to_dict()
        return {"variables": own, "modules": modules}

    scope = convert(graph, set())
    return {
        "version": 2,
        "variables": scope["variables"],
        "modules": scope["modules"],
    }


_SCOPE_RAW_META = ("description", "paramDefs", "params")
_LEAF_RAW_META = ("params", "description", "axis")


def _overlay_document_meta(base: dict[str, Any], raw: Mapping[str, Any]) -> dict[str, Any]:
    """Copy explicitly written metadata from a dump onto the ownership-preserving base.

    ``_doc_from_graph`` is the structural authority (it keeps boundary variable
    ownership, lexical shadowing and declared-only shapes, which ``dump()``
    cannot express for shared boundary variables or never-declared inputs).
    ``dump()`` is the authority for raw metadata: descriptions, paramDefs, raw
    params references, axis references, etc.  The two agree on paths, so each
    explicitly present metadata field is copied by scope/module path; shape and
    wiring stay from the base.
    """
    if not isinstance(base, dict) or not isinstance(raw, Mapping):
        return base
    if "solve" in raw:
        base["solve"] = copy.deepcopy(raw["solve"])
    raw_vars = raw.get("variables")
    if isinstance(base.get("variables"), dict) and isinstance(raw_vars, Mapping):
        for name, body in base["variables"].items():
            source = raw_vars.get(name)
            if not isinstance(body, dict) or not isinstance(source, Mapping):
                continue
            if "description" in source:
                body["description"] = copy.deepcopy(source["description"])
            if "embedded" in source:
                body["embedded"] = copy.deepcopy(source["embedded"])
    base_mods = base.get("modules")
    raw_mods = raw.get("modules")
    if isinstance(base_mods, dict) and isinstance(raw_mods, Mapping):
        for name, child in base_mods.items():
            source = raw_mods.get(name)
            if not isinstance(child, dict) or not isinstance(source, Mapping):
                continue
            if "op" in child:
                for key in _LEAF_RAW_META:
                    if key in source:
                        child[key] = copy.deepcopy(source[key])
                    else:
                        # A to_dict() default must never be materialised when the
                        # raw document did not write it (params, description).
                        child.pop(key, None)
            else:
                for key in _SCOPE_RAW_META:
                    if key in source:
                        child[key] = copy.deepcopy(source[key])
                    else:
                        child.pop(key, None)
                _overlay_document_meta(child, source)
    return base


def _as_document(doc: Any) -> Mapping[str, Any]:
    """Accept a loaded Document/graph or a raw canonical document mapping.

    A loaded :class:`Document` is read back through ``dump()`` rather than
    rebuilt from its graph, so descriptions, parameter definitions and raw
    parameter references survive publishing untouched.  Only bare graph
    objects fall back to the graph-to-document adapter.
    """
    if isinstance(doc, Mapping):
        return doc
    if hasattr(doc, "dump") and callable(doc.dump):
        try:
            loaded = json.loads(doc.dump())
        except (TypeError, ValueError) as exc:
            fail(issue("doc", "type", f"文档无法序列化为 JSON: {exc}"))
        if isinstance(loaded, Mapping):
            graph = getattr(doc, "graph", None)
            if graph is not None and hasattr(graph, "variables") and hasattr(graph, "modules"):
                # Ownership-preserving structure base + raw metadata overlay.
                return _overlay_document_meta(_doc_from_graph(graph), loaded)
            return loaded
    if hasattr(doc, "graph"):
        return _doc_from_graph(doc.graph)
    if hasattr(doc, "modules") and hasattr(doc, "variables"):
        return _doc_from_graph(doc)
    fail(
        issue(
            "",
            "type",
            f"doc 必须是文档对象或映射，收到 {type(doc).__name__}",
        )
    )


def resolved_scope_params(doc: Any, path: Any) -> dict[str, Any]:
    """Resolve the parameters a node placed at scope ``path`` may reference.

    The root scope declares no params (``{}``).  For a path ``[a, b]`` this is
    the resolved value of subgraph ``b``'s own params inside ``a``: the values
    a direct child of ``b`` may reference with ``{"$param": name}``.  Each
    ancestor's raw params are resolved against its own direct parent's values,
    so nested passing is explicit and never skips a level.
    """
    raw = _as_document(doc)
    if isinstance(path, (str, bytes)) or not isinstance(path, Sequence):
        fail(issue("path", "type", "path 必须是作用域路径数组"))
    params_mod = _parameters()
    # The root document is not a parameterized scope: it declares no params,
    # so any reference at root level is rejected by resolve_params (outer {}).
    resolved: dict[str, Any] = {}
    node: Any = raw
    seen: list[str] = []
    for segment in path:
        if not isinstance(segment, str):
            fail(issue("path", "type", "path 的元素必须是字符串"))
        seen.append(segment)
        location = "modules." + ".modules.".join(seen)
        modules = node.get("modules") if isinstance(node, Mapping) else None
        if not isinstance(modules, Mapping) or segment not in modules:
            fail(issue(location, "scope-missing", f"找不到作用域: {'.'.join(seen)}"))
        child = modules[segment]
        if not isinstance(child, Mapping) or "op" in child:
            fail(issue(location, "scope-missing", f"节点不是子图作用域: {segment}"))
        raw_defs = child.get("paramDefs", {})
        if raw_defs is None:
            raw_defs = {}
        if not isinstance(raw_defs, Mapping):
            fail(issue(f"{location}.paramDefs", "param-defs", "paramDefs 必须是对象"))
        raw_params = child.get("params", {})
        if raw_params is None:
            raw_params = {}
        if not isinstance(raw_params, Mapping):
            fail(issue(f"{location}.params", "param-value", "params 必须是对象"))
        try:
            defs = params_mod.validate_defs(raw_defs)
            resolved = params_mod.resolve_params(defs, raw_params, outer=resolved)
        except (ValueError, TypeError) as exc:
            fail(issue(
                f"{location}.params", "params-invalid",
                f"作用域 {'.'.join(seen)} 的参数无效: {exc}",
            ))
        node = child
    return resolved


def _locate(
    doc: Mapping[str, Any], path: Any, name: Any
) -> tuple[Mapping[str, Any], list[Mapping[str, Any]]]:
    """Find the target subgraph scope and the root..parent ancestor scopes."""
    if isinstance(path, (str, bytes)) or not isinstance(path, Sequence):
        fail(issue("path", "type", "path 必须是作用域路径数组"))
    segments: list[str] = []
    for segment in path:
        if not isinstance(segment, str):
            fail(issue("path", "type", "path 的元素必须是字符串"))
        segments.append(segment)
    if not isinstance(name, str) or not name:
        fail(issue("name", "type", "name 必须是非空字符串"))
    node: Mapping[str, Any] = doc
    prefix = ""
    ancestors: list[Mapping[str, Any]] = [doc]
    for segment in segments:
        modules = node.get("modules") if isinstance(node, Mapping) else None
        location = f"{prefix}modules.{segment}" if prefix else f"modules.{segment}"
        if not isinstance(modules, Mapping) or segment not in modules:
            fail(issue(location, "subgraph-missing", f"找不到子图路径: {segment}"))
        child = modules[segment]
        if not isinstance(child, Mapping) or "op" in child:
            fail(issue(location, "subgraph-missing", f"节点不是子图: {segment}"))
        prefix = f"{prefix}modules.{segment}."
        node = child
        ancestors.append(child)
    modules = node.get("modules") if isinstance(node, Mapping) else None
    location = f"{prefix}modules.{name}" if prefix else f"modules.{name}"
    if not isinstance(modules, Mapping) or name not in modules:
        fail(issue(location, "subgraph-missing", f"找不到子图: {name}"))
    target = modules[name]
    if not isinstance(target, Mapping) or "op" in target:
        fail(issue(location, "subgraph-missing", f"节点不是子图: {name}"))
    return target, ancestors


# --- body inspection --------------------------------------------------------


def _inspect_body(
    body: Any,
    prefix: str,
    issues: list[dict[str, str]],
    info: dict[str, Any] | None = None,
    *,
    depth: int = 1,
    chain: tuple[frozenset[str], ...] = (),
    base_prefix: str | None = None,
    parent_param_names: "frozenset[str] | None" = frozenset(),
    definition_root: bool = False,
) -> dict[str, Any]:
    """Validate one snapshot body scope tree and collect uses, ops and limits.

    ``parent_param_names`` is the set of parameters declared by the direct
    enclosing subgraph scope (``None`` only for the root body of a reusable
    definition, whose own instance params are supplied by each caller).
    Parallel parameter references are checked against that direct parent only.
    """
    if base_prefix is None:
        base_prefix = prefix
    if info is None:
        info = {
            "declared": set(),
            "uses": [],
            "leaf_ops": set(),
            "nodes": 0,
        }
    if not isinstance(body, Mapping):
        issues.append(issue(prefix or f"modules.{SNAPSHOT_BODY}", "type", "作用域必须是对象"))
        return info
    for key in sorted(set(body) - _SCOPE_FIELDS):
        issues.append(
            issue(_join(prefix, key), "unknown-field", f"作用域包含未知字段: {key}")
        )
    if "description" in body:
        _validate_description(body["description"], _join(prefix, "description"), issues)
    defs: dict[str, Any] = {}
    scope_param_names: frozenset[str] = frozenset()
    if "paramDefs" in body:
        defs = _validate_defs(body["paramDefs"], _join(prefix, "paramDefs"), issues)
        scope_param_names = frozenset(defs)
    # This scope's own instance params: values for its own paramDefs, with
    # references resolved against the direct parent subgraph's declarations.
    params_path = _join(prefix, "params")
    if "params" in body:
        raw_scope_params = body["params"]
        if not isinstance(raw_scope_params, Mapping):
            issues.append(issue(params_path, "param-value", "params 必须是对象"))
        else:
            for key in sorted(raw_scope_params, key=str):
                key_path = f"{params_path}.{key}"
                if not isinstance(key, str) or not key.isidentifier():
                    issues.append(issue(key_path, "param-name", f"参数名必须是合法标识符: {key!r}"))
                    continue
                if key not in defs:
                    issues.append(issue(key_path, "param-unknown", f"参数 {key} 未在 paramDefs 中声明"))
                    continue
                _validate_param_entry(defs, key, raw_scope_params[key], key_path,
                                      parent_param_names, issues)
    if not definition_root and defs:
        # Inside a reusable definition, nested instances must explicitly satisfy
        # every required parameter of their own definitions.  The definition's
        # own root params are per-instance values supplied by each caller, so
        # they are validated only at build/publish/insert time.
        raw_supplied = body.get("params", {})
        supplied = raw_supplied if isinstance(raw_supplied, Mapping) else {}
        for def_name in sorted(defs):
            def_body = defs[def_name]
            if (isinstance(def_body, Mapping) and "default" not in def_body
                    and def_name not in supplied):
                issues.append(issue(
                    f"{params_path}.{def_name}", "param-value",
                    f"参数 {def_name}: 缺少必填参数值",
                ))
    raw_vars = body.get("variables", {})
    var_base = _join(prefix, "variables")
    if not isinstance(raw_vars, Mapping):
        issues.append(issue(var_base, "type", "variables 必须是对象"))
        raw_vars = {}
    validated = _validate_variables(raw_vars, var_base, issues)
    scope_names = set(validated)
    info["declared"].update(scope_names)
    new_chain = chain + (frozenset(scope_names),)
    raw_modules = body.get("modules", {})
    mod_base = _join(prefix, "modules")
    if not isinstance(raw_modules, Mapping):
        issues.append(issue(mod_base, "type", "modules 必须是对象"))
        raw_modules = {}
    for module_name in sorted(raw_modules):
        node = raw_modules[module_name]
        module_path = f"{mod_base}.{module_name}" if mod_base else f"modules.{module_name}"
        if not isinstance(module_name, str) or not module_name.isidentifier():
            issues.append(
                issue(module_path, "wire", f"节点名必须是合法标识符: {module_name!r}")
            )
        info["nodes"] += 1
        if info["nodes"] == MAX_NODES + 1:
            issues.append(
                issue(
                    module_path,
                    "limit-nodes",
                    f"快照节点数超过上限 {MAX_NODES}",
                )
            )
        if not isinstance(node, Mapping):
            issues.append(issue(module_path, "type", "节点必须是对象"))
            continue
        if "op" in node:
            op = node["op"]
            if not isinstance(op, str) or not op.strip():
                issues.append(
                    issue(f"{module_path}.op", "name", "op 必须是非空字符串")
                )
            else:
                info["leaf_ops"].add(op)
            for key in sorted(set(node) & _LIBRARY_FIELDS):
                issues.append(
                    issue(
                        f"{module_path}.{key}",
                        "unknown-field",
                        f"快照节点不能包含图库字段: {key}",
                    )
                )
            if "description" in node:
                _validate_description(node["description"], f"{module_path}.description", issues)
            if "params" in node:
                _validate_leaf_params(node["params"], f"{module_path}.params",
                                      scope_param_names, issues)
            for key, kind in (("inputs", "input"), ("outputs", "output")):
                raw_ports = node.get(key, [])
                if not isinstance(raw_ports, list):
                    issues.append(
                        issue(
                            f"{module_path}.{key}",
                            "type",
                            f"{key} 必须是变量名数组",
                        )
                    )
                    continue
                for index, port_name in enumerate(raw_ports):
                    port_path = f"{module_path}.{key}[{index}]"
                    if not isinstance(port_name, str):
                        issues.append(
                            issue(
                                port_path,
                                "type",
                                f"{key} 的元素必须是变量名",
                            )
                        )
                        continue
                    resolved_local = any(
                        port_name in names for names in reversed(new_chain)
                    )
                    rel_path = (
                        port_path[len(base_prefix) + 1:]
                        if base_prefix and port_path.startswith(base_prefix + ".")
                        else port_path
                    )
                    info["uses"].append(
                        {
                            "path": port_path,
                            "rel": rel_path,
                            "kind": kind,
                            "name": port_name,
                            "root": not resolved_local,
                        }
                    )
        else:
            for key in sorted(set(node) & _LIBRARY_FIELDS):
                issues.append(
                    issue(
                        _join(module_path, key),
                        "unknown-field",
                        f"子图节点不能包含图库字段: {key}",
                    )
                )
            child_depth = depth + 1
            if child_depth > MAX_DEPTH:
                issues.append(
                    issue(
                        module_path,
                        "limit-depth",
                        f"子图嵌套深度超过上限 {MAX_DEPTH}",
                    )
                )
                continue
            _inspect_body(
                node,
                module_path,
                issues,
                info,
                depth=child_depth,
                chain=new_chain,
                base_prefix=base_prefix,
                parent_param_names=scope_param_names,
            )
    return info


def _check_embedded(body: Any, prefix: str, issues: list[dict[str, str]]) -> None:
    """Validate optional local embedded declarations in one scope tree.

    An embedded marker is only valid on a non-root local declaration that has
    no writer in its layer and is consumed by at least one reader.  Stable keys
    must be unique inside a layer; nested layers are independent and lexical
    shadowing decides which declaration a use resolves to.
    """
    if not isinstance(body, Mapping):
        return
    records: list[dict[str, Any]] = []

    def resolve_embedded(
        chain: list[tuple[set[str], dict[str, dict[str, Any]]]], name: str
    ) -> dict[str, Any] | None:
        for names, marked in reversed(chain):
            if name in names:
                return marked.get(name)
        return None

    def walk(
        scope: Mapping[str, Any],
        scope_path: str,
        chain: list[tuple[set[str], dict[str, dict[str, Any]]]],
    ) -> None:
        raw_vars = scope.get("variables")
        names: set[str] = set(raw_vars) if isinstance(raw_vars, Mapping) else set()
        marked: dict[str, dict[str, Any]] = {}
        var_base = _join(scope_path, "variables")
        seen_keys: dict[str, str] = {}
        if isinstance(raw_vars, Mapping):
            for name in sorted(raw_vars, key=str):
                var_body = raw_vars[name]
                if not isinstance(var_body, Mapping) or "embedded" not in var_body:
                    continue
                marker = var_body.get("embedded")
                if not _valid_embedded_marker(marker):
                    continue  # reported by _validate_variables
                var_path = f"{var_base}.{name}"
                if marker in seen_keys:
                    issues.append(issue(
                        f"{var_path}.embedded", "embedded",
                        f'同层 embedded 标识重复: "{marker}" 已用于 '
                        f"{seen_keys[marker]} 与 {name}",
                    ))
                    continue
                seen_keys[marker] = name
                record = {
                    "path": f"{var_path}.embedded",
                    "name": name,
                    "key": marker,
                    "reads": 0,
                    "writers": [],
                }
                marked[name] = record
                records.append(record)
        next_chain = chain + [(names, marked)]
        raw_modules = scope.get("modules")
        if not isinstance(raw_modules, Mapping):
            return
        for module_name in sorted(raw_modules, key=str):
            node = raw_modules[module_name]
            module_path = _join(scope_path, f"modules.{module_name}")
            if not isinstance(node, Mapping):
                continue
            if "op" in node:
                for field, is_write in (("inputs", False), ("outputs", True)):
                    ports = node.get(field, [])
                    if not isinstance(ports, list):
                        continue
                    for index, port_name in enumerate(ports):
                        if not isinstance(port_name, str):
                            continue
                        record = resolve_embedded(next_chain, port_name)
                        if record is None:
                            continue
                        if is_write:
                            record["writers"].append(
                                f"{module_path}.{field}[{index}]"
                            )
                        else:
                            record["reads"] += 1
            else:
                walk(node, module_path, next_chain)

    walk(body, prefix, [])
    for record in records:
        if record["writers"]:
            issues.append(issue(
                record["path"], "embedded",
                f'内嵌变量 {record["name"]} 不能在本层有写者: '
                f"{record['writers'][0]}",
            ))
        if record["reads"] == 0:
            issues.append(issue(
                record["path"], "embedded",
                f'内嵌变量 {record["name"]} 没有被任何模块消费',
            ))


# --- snapshot building ------------------------------------------------------


def _copy_scope(
    scope: Mapping[str, Any],
    chain: list[frozenset[str]],
    placeholder_by_name: Mapping[str, str],
    *,
    root: bool = False,
) -> dict[str, Any]:
    """Copy a body scope, renaming only real boundary uses to placeholders.

    Description, parameter definitions and (for nested scopes) raw parameter
    references travel with the definition untouched.  The published root's
    own ``params`` are its instance configuration in the source model, so they
    are deliberately not frozen into the reusable definition snapshot.
    """
    variables: dict[str, Any] = {}
    for name in sorted(scope.get("variables", {})):
        variables[name] = copy.deepcopy(scope["variables"][name])
    modules: dict[str, Any] = {}
    for module_name in sorted(scope.get("modules", {})):
        node = scope["modules"][module_name]
        if isinstance(node, Mapping) and "op" in node:
            copied: dict[str, Any] = {}
            for key in sorted(node):
                if key in ("inputs", "outputs"):
                    continue
                copied[key] = copy.deepcopy(node[key])
            for key in ("inputs", "outputs"):
                raw = node.get(key, [])
                names: list[str] = []
                for name in raw if isinstance(raw, list) else []:
                    if any(name in declared for declared in chain):
                        names.append(name)
                    else:
                        names.append(placeholder_by_name[name])
                copied[key] = names
            modules[module_name] = copied
        else:
            child_names = (
                frozenset(node.get("variables", {}))
                if isinstance(node, Mapping)
                else frozenset()
            )
            modules[module_name] = _copy_scope(
                node, chain + [child_names], placeholder_by_name
            )
    copied: dict[str, Any] = {"variables": variables, "modules": modules}
    for key in _SCOPE_META_FIELDS:
        if key == "params" and root:
            continue
        if key in scope:
            copied[key] = copy.deepcopy(scope[key])
    return copied


def _resolve_boundary(
    info: Mapping[str, Any], ancestors: Sequence[Mapping[str, Any]]
) -> tuple[list[str], list[str], dict[str, dict[str, list[str]]], dict[str, Any]]:
    """Group external uses, locate declarations, reject undeclared/ambiguous names."""
    external_order: list[str] = []
    grouped: dict[str, dict[str, list[str]]] = {}
    for use in info["uses"]:
        if not use["root"]:
            continue
        if use["name"] not in grouped:
            grouped[use["name"]] = {"inputs": [], "outputs": []}
            external_order.append(use["name"])
        grouped[use["name"]]["inputs" if use["kind"] == "input" else "outputs"].append(
            use["path"]
        )

    problems: list[dict[str, str]] = []
    declarations: dict[str, Any] = {}
    for variable_name in external_order:
        entry = grouped[variable_name]
        declared: Any = _MISSING
        for ancestor in reversed(ancestors):
            raw_vars = (
                ancestor.get("variables", {}) if isinstance(ancestor, Mapping) else {}
            )
            if isinstance(raw_vars, Mapping) and variable_name in raw_vars:
                declared = raw_vars[variable_name]
                break
        if declared is _MISSING:
            first = (entry["inputs"] or entry["outputs"])[0]
            problems.append(
                issue(
                    first,
                    "boundary-undeclared",
                    f'边界变量 "{variable_name}" 未在父作用域链中声明: {first}',
                )
            )
            continue
        if entry["inputs"] and entry["outputs"]:
            reads = ", ".join(entry["inputs"])
            writes = ", ".join(entry["outputs"])
            problems.append(
                issue(
                    entry["inputs"][0],
                    "boundary-ambiguous",
                    f'变量 "{variable_name}" 在子图内既读又写，无法判定端口方向: '
                    f"读 {reads}；写 {writes}",
                )
            )
            continue
        declarations[variable_name] = declared
    if problems:
        fail(problems)
    inputs = [
        name for name in external_order
        if grouped[name]["inputs"] and not grouped[name]["outputs"]
    ]
    outputs = [
        name for name in external_order
        if grouped[name]["outputs"] and not grouped[name]["inputs"]
    ]
    return inputs, outputs, grouped, declarations


def _parse_embedded_inputs(
    embedded_inputs: Any, inputs: Sequence[str]
) -> list[str]:
    """Validate the original candidate keys selected for embedding."""
    if embedded_inputs is None:
        return []
    if isinstance(embedded_inputs, (str, bytes)) or not isinstance(
        embedded_inputs, (list, tuple)
    ):
        fail(issue(
            "embeddedInputs", "embedded-input",
            "embeddedInputs 必须是候选 key 的字符串数组",
        ))
    selected: list[str] = []
    seen: set[str] = set()
    allowed = set(inputs)
    for index, key in enumerate(embedded_inputs):
        path = f"embeddedInputs[{index}]"
        if not isinstance(key, str) or not key:
            fail(issue(path, "embedded-input", "embeddedInputs 的元素必须是非空字符串"))
        if key in seen:
            fail(issue(path, "embedded-input", f"embeddedInputs 重复选择了: {key}"))
        if key not in allowed:
            fail(issue(
                path, "embedded-input",
                f"embeddedInputs 只能选择输入候选: {key!r}",
            ))
        seen.add(key)
        selected.append(key)
    return selected


def build_snapshot(
    doc: Any, path: Sequence[str], name: str, *,
    embedded_inputs: Sequence[str] = (),
) -> dict[str, Any]:
    """Build the fully expanded v2 snapshot and boundary candidates.

    The target is the subgraph node name under the scope at path (root is
    []).  doc may be a loaded Document/Graph or a raw canonical document
    mapping; it is never modified.

    embedded_inputs selects original input candidate keys that become local
    declarations carrying the stable key instead of external input ports.
    Existing body-layer embedded declarations are kept and reported too.
    """
    raw = _as_document(doc)
    target, ancestors = _locate(raw, path, name)
    issues: list[dict[str, str]] = []
    parent_defs: Any = {}
    if ancestors and len(ancestors) > 1:
        parent_defs = ancestors[-1].get("paramDefs", {})
    parent_param_names: "frozenset[str] | None" = (
        frozenset(parent_defs) if isinstance(parent_defs, Mapping) else frozenset()
    )
    info = _inspect_body(target, "", issues, parent_param_names=parent_param_names)
    _check_embedded(target, "", issues)
    if issues:
        fail(issues)

    inputs, outputs, grouped, declarations = _resolve_boundary(info, ancestors)
    if len(inputs) > MAX_PORTS or len(outputs) > MAX_PORTS:
        fail(
            issue(
                f"modules.{SNAPSHOT_BODY}",
                "limit-ports",
                f"边界端口数量超过上限 {MAX_PORTS}/方向",
            )
        )
    selected = _parse_embedded_inputs(embedded_inputs, inputs)
    selected_set = set(selected)

    declared_fields: dict[str, tuple[str, list[Any] | None, bool]] = {}
    var_issues: list[dict[str, str]] = []
    for variable_name in inputs + outputs:
        validated = _validate_variables(
            {variable_name: declarations[variable_name]}, "variables", var_issues
        )
        if variable_name in validated:
            declared_fields[variable_name] = validated[variable_name]
    if var_issues:
        fail(var_issues)

    # Existing direct body-layer embedded declarations keep their defaults and
    # are reported on every publish, not only when newly selected.
    target_vars = target.get("variables", {})
    validated_target = _validate_variables(target_vars, "", [])
    existing_embedded: dict[str, dict[str, Any]] = {}
    existing_by_name: dict[str, tuple[str, dict[str, Any]]] = {}
    if isinstance(target_vars, Mapping):
        for var_name in sorted(target_vars, key=str):
            var_body = target_vars[var_name]
            marker = var_body.get("embedded") if isinstance(var_body, Mapping) else None
            if not isinstance(marker, str) or var_name not in validated_target:
                continue
            dtype, shape, _has_shape = validated_target[var_name]
            default: dict[str, Any] = {"dtype": dtype}
            if shape is not None:
                default["shape"] = list(shape)
            existing_embedded[marker] = default
            existing_by_name[var_name] = (marker, default)
    for index, key in enumerate(selected):
        if key in existing_embedded:
            fail(issue(
                f"embeddedInputs[{index}]", "embedded-input",
                f'原输入 {key} 与 body 层已有 embedded 标识重名，不能重复内嵌',
            ))

    used_names = set(info["declared"]) | set(inputs) | set(outputs)
    taken: set[str] = set()

    def next_placeholder(base: str) -> str:
        candidate = base
        counter = 2
        while candidate in used_names or candidate in taken:
            candidate = f"{base}_{counter}"
            counter += 1
        taken.add(candidate)
        return candidate

    candidates: list[dict[str, Any]] = []
    placeholder_by_name: dict[str, str] = {}

    def add_candidates(names: list[str], direction: str, base: str) -> None:
        uses_key = "inputs" if direction == INPUT else "outputs"
        for index, variable_name in enumerate(names):
            placeholder = next_placeholder(f"{base}{index}")
            placeholder_by_name[variable_name] = placeholder
            dtype, shape, _has_shape = declared_fields[variable_name]
            candidates.append(
                {
                    "key": variable_name,
                    "direction": direction,
                    "placeholder": placeholder,
                    "dtype": dtype,
                    "shape": list(shape) if shape is not None else None,
                    "uses": list(grouped[variable_name][uses_key]),
                    "defaultName": variable_name,
                }
            )

    add_candidates(inputs, INPUT, "in")
    add_candidates(outputs, OUTPUT, "out")

    # Pick a local name for each embedded input.  The original candidate key is
    # used unless it collides with a name declared anywhere in the target tree
    # (which could capture or be shadowed), another boundary name or a
    # generated placeholder; then the usual _2, _3 suffix is tried.
    boundary_names = set(inputs) | set(outputs)
    placeholder_values = set(placeholder_by_name.values())
    actual_by_key: dict[str, str] = {}
    actual_taken: set[str] = set()
    for key in selected:
        actual = key
        counter = 2
        while (
            actual in info["declared"]
            or actual in placeholder_values
            or actual in actual_taken
            or (actual != key and actual in boundary_names)
        ):
            actual = f"{key}_{counter}"
            counter += 1
        actual_by_key[key] = actual
        actual_taken.add(actual)
        placeholder_by_name[key] = actual

    candidates = [c for c in candidates if c["key"] not in selected_set]

    root_variables: dict[str, Any] = {}
    for candidate in candidates:
        body: dict[str, Any] = {"dtype": candidate["dtype"]}
        if candidate["shape"] is not None:
            body["shape"] = list(candidate["shape"])
        root_variables[candidate["placeholder"]] = body
    ordered_root = {key: root_variables[key] for key in sorted(root_variables)}
    body_copy = _copy_scope(
        target, [frozenset(target.get("variables", {}))], placeholder_by_name, root=True
    )
    new_by_name: dict[str, tuple[str, dict[str, Any]]] = {}
    for key in selected:
        actual = actual_by_key[key]
        dtype, shape, _has_shape = declared_fields[key]
        default: dict[str, Any] = {"dtype": dtype}
        if shape is not None:
            default["shape"] = list(shape)
        declaration = copy.deepcopy(default)
        declaration["embedded"] = key
        body_copy["variables"][actual] = declaration
        new_by_name[actual] = (key, default)
    body_copy["variables"] = {
        var_name: body_copy["variables"][var_name]
        for var_name in sorted(body_copy["variables"])
    }
    by_actual = {**existing_by_name, **new_by_name}
    embedded_variables = {
        marker: copy.deepcopy(default)
        for _name, (marker, default) in sorted(by_actual.items())
    }

    snapshot = {
        "version": 2,
        "variables": ordered_root,
        "modules": {SNAPSHOT_BODY: body_copy},
    }
    if len(canonical_json(snapshot).encode("utf-8")) > MAX_SNAPSHOT_BYTES:
        fail(
            issue(
                f"modules.{SNAPSHOT_BODY}",
                "limit-bytes",
                f"快照超过大小上限 {MAX_SNAPSHOT_BYTES} 字节",
            )
        )
    return {
        "snapshot": snapshot,
        "candidates": candidates,
        "embeddedVariables": embedded_variables,
    }


# --- interface building, inheritance and diffs ------------------------------


def _port_id(seed: str, direction: str, key: str) -> str:
    digest = hashlib.sha256(f"{seed}:{direction}:{key}".encode("utf-8")).hexdigest()
    return "p_" + digest[:12]


def _validate_candidates(candidates: Any) -> list[dict[str, Any]]:
    issues: list[dict[str, str]] = []
    if not isinstance(candidates, (list, tuple)):
        fail(issue("candidates", "type", "candidates 必须是数组"))
    seen_keys: set[str] = set()
    seen_placeholders: set[str] = set()
    counts = {INPUT: 0, OUTPUT: 0}
    for index, candidate in enumerate(candidates):
        path = f"candidates[{index}]"
        if not isinstance(candidate, Mapping):
            issues.append(issue(path, "type", "候选必须是对象"))
            continue
        for field in (
            "key",
            "direction",
            "placeholder",
            "dtype",
            "shape",
            "uses",
            "defaultName",
        ):
            if field not in candidate:
                issues.append(issue(f"{path}.{field}", "missing", f"候选缺少字段: {field}"))
        key = candidate.get("key")
        if not isinstance(key, str) or not key:
            issues.append(issue(f"{path}.key", "name", "候选 key 必须是非空字符串"))
        elif key in seen_keys:
            issues.append(issue(f"{path}.key", "duplicate-key", f"候选 key 重复: {key}"))
        else:
            seen_keys.add(key)
        direction = candidate.get("direction")
        if direction not in DIRECTIONS:
            issues.append(
                issue(f"{path}.direction", "direction", "候选方向必须是 input 或 output")
            )
        else:
            counts[direction] += 1
        placeholder = candidate.get("placeholder")
        if not isinstance(placeholder, str) or not placeholder.isidentifier():
            issues.append(
                issue(f"{path}.placeholder", "placeholder", "候选占位名必须是合法标识符")
            )
        elif placeholder in seen_placeholders:
            issues.append(
                issue(f"{path}.placeholder", "placeholder", f"候选占位名重复: {placeholder}")
            )
        else:
            seen_placeholders.add(placeholder)
        dtype = candidate.get("dtype")
        if not isinstance(dtype, str) or not dtype.strip():
            issues.append(issue(f"{path}.dtype", "dtype", "候选 dtype 必须是非空字符串"))
        default_name = candidate.get("defaultName")
        if not isinstance(default_name, str) or not default_name.strip():
            issues.append(
                issue(f"{path}.defaultName", "name", "候选 defaultName 必须是非空字符串")
            )
        uses = candidate.get("uses")
        if not isinstance(uses, list) or not all(isinstance(item, str) for item in uses):
            issues.append(issue(f"{path}.uses", "type", "候选 uses 必须是字符串数组"))
    if issues:
        fail(issues)
    if counts[INPUT] > MAX_PORTS:
        fail(
            issue(
                f"interface.inputs[{MAX_PORTS}]",
                "limit-ports",
                f"inputs 数量超过上限 {MAX_PORTS}",
            )
        )
    if counts[OUTPUT] > MAX_PORTS:
        fail(
            issue(
                f"interface.outputs[{MAX_PORTS}]",
                "limit-ports",
                f"outputs 数量超过上限 {MAX_PORTS}",
            )
        )
    return [dict(candidate) for candidate in candidates]


def _parse_previous_ports(previous_ports: Any) -> dict[str, dict[str, Any]]:
    """Normalise the previous interface/ports to portId -> {direction, name}."""
    if previous_ports is None:
        return {}
    records: list[tuple[Any, str | None, str]] = []
    if isinstance(previous_ports, Mapping):
        if "inputs" not in previous_ports and "outputs" not in previous_ports:
            fail(
                issue(
                    "previous_ports",
                    "type",
                    "previous_ports 必须是接口对象或带 direction 的端口数组",
                )
            )
        for list_key, direction in (("inputs", INPUT), ("outputs", OUTPUT)):
            raw = previous_ports.get(list_key, [])
            if not isinstance(raw, (list, tuple)):
                fail(issue(f"previous_ports.{list_key}", "type", f"{list_key} 必须是数组"))
            for index, port in enumerate(raw):
                records.append((port, direction, f"previous_ports.{list_key}[{index}]"))
    elif isinstance(previous_ports, (list, tuple)):
        for index, port in enumerate(previous_ports):
            records.append((port, None, f"previous_ports[{index}]"))
    else:
        fail(
            issue(
                "previous_ports",
                "type",
                "previous_ports 必须是接口对象或带 direction 的端口数组",
            )
        )
    result: dict[str, dict[str, Any]] = {}
    for port, direction, path in records:
        if not isinstance(port, Mapping):
            fail(issue(path, "type", "旧端口必须是对象"))
        if direction is None:
            raw_direction = port.get("direction")
            if raw_direction not in DIRECTIONS:
                fail(
                    issue(
                        f"{path}.direction",
                        "direction",
                        "旧端口缺少合法 direction（input/output）",
                    )
                )
            direction = raw_direction
        port_id = port.get("portId")
        if not isinstance(port_id, str) or not _PORT_ID_RE.match(port_id):
            fail(issue(f"{path}.portId", "port-id", f"旧 portId 非法: {port_id!r}"))
        if port_id in result:
            fail(issue(f"{path}.portId", "duplicate-port", f"旧 portId 重复: {port_id}"))
        result[port_id] = {
            "portId": port_id,
            "direction": direction,
            "name": port.get("name"),
        }
    return result


def _parse_override(
    spec: Any,
    direction: str,
    candidates: list[dict[str, Any]],
) -> list[tuple[str, Any]]:
    """Return the ordered (key, name) list for one direction's override."""
    list_key = "inputs" if direction == INPUT else "outputs"
    base = f"interface.{list_key}"
    by_key = {candidate["key"]: candidate for candidate in candidates}
    by_direction = {
        candidate["key"]: candidate
        for candidate in candidates
        if candidate["direction"] == direction
    }
    if spec is None:
        return [
            (candidate["key"], candidate["defaultName"])
            for candidate in candidates
            if candidate["direction"] == direction
        ]
    entries: list[tuple[Any, Any, str]] = []
    if isinstance(spec, Mapping):
        for index, (key, name) in enumerate(spec.items()):
            entries.append((key, name, f"{base}[{index}]"))
    elif isinstance(spec, (list, tuple)):
        for index, item in enumerate(spec):
            path = f"{base}[{index}]"
            if isinstance(item, str):
                entries.append((item, None, path))
            elif isinstance(item, Mapping):
                entries.append((item.get("key"), item.get("name"), path))
            else:
                fail(
                    issue(
                        path,
                        "type",
                        "端口覆盖项必须是候选 key 字符串或 {key, name} 对象",
                    )
                )
    else:
        fail(issue(base, "type", f"{list_key} 必须是数组或映射"))
    result: list[tuple[str, Any]] = []
    seen: set[str] = set()
    for key, name, path in entries:
        if not isinstance(key, str) or key not in by_direction:
            if isinstance(key, str) and key in by_key and by_key[key]["direction"] != direction:
                fail(
                    issue(
                        path,
                        "direction",
                        f'候选 "{key}" 的方向是 {by_key[key]["direction"]}，不能放入 {list_key}',
                    )
                )
            fail(issue(path, "unknown-key", f"未知候选: {key!r}"))
        if key in seen:
            fail(issue(path, "duplicate-key", f"候选重复: {key}"))
        seen.add(key)
        if name is None:
            name = by_direction[key]["defaultName"]
        result.append((key, name))
    missing = [
        candidate["key"]
        for candidate in candidates
        if candidate["direction"] == direction and candidate["key"] not in seen
    ]
    if missing:
        fail(
            issue(
                base,
                "missing-port",
                f"{list_key} 未覆盖候选: {', '.join(missing)}",
            )
        )
    return result


def build_interface(
    candidates: Sequence[Mapping[str, Any]],
    *,
    seed: str,
    inputs: Any = None,
    outputs: Any = None,
    previous_ports: Any = None,
    port_map: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Build an interface from candidates with optional overrides/inheritance.

    ``inputs``/``outputs``: None keeps every candidate of that direction in
    candidate order.  Otherwise a list of candidate keys / ``{"key", "name"}``
    objects or a ``{key: name}`` mapping, in the desired order; it must cover
    every candidate of that direction exactly once and respect its direction.

    ``previous_ports``: the previous interface ``{"inputs": [...], "outputs":[...]}``
    (or a flat list of ports carrying ``direction``).

    ``port_map``: ``{candidate key: old portId}``; omitted means no
    inheritance.  Mapping is one-to-one and same-direction only.  A new id is
    ``"p_" + sha256(seed:direction:key)[:12]`` and must not collide with any
    previous/historical id or another id of this version.
    """
    if not isinstance(seed, str) or not seed:
        fail(issue("seed", "type", "seed 必须是非空字符串"))
    validated = _validate_candidates(candidates)
    by_key = {candidate["key"]: candidate for candidate in validated}

    ordered: dict[str, list[tuple[str, Any]]] = {}
    for direction, list_key in ((INPUT, "inputs"), (OUTPUT, "outputs")):
        spec = inputs if direction == INPUT else outputs
        ordered[list_key] = _parse_override(spec, direction, validated)

    seen_names: dict[str, str] = {}
    for list_key in ("inputs", "outputs"):
        for index, (_key, name) in enumerate(ordered[list_key]):
            path = f"interface.{list_key}[{index}].name"
            if not isinstance(name, str) or not name.strip():
                fail(issue(path, "name", "端口显示名必须是非空字符串"))
            if len(name) > MAX_PORT_NAME:
                fail(
                    issue(
                        path,
                        "limit-name",
                        f"端口显示名过长（上限 {MAX_PORT_NAME} 字符）: {name}",
                    )
                )
            if name in seen_names:
                fail(
                    issue(
                        path,
                        "duplicate-name",
                        f"端口显示名重复: {name}（已用于 {seen_names[name]}）",
                    )
                )
            seen_names[name] = path

    old_ports = _parse_previous_ports(previous_ports)
    if port_map is None:
        port_map = {}
    if not isinstance(port_map, Mapping):
        fail(issue("port_map", "type", "port_map 必须是映射"))

    final: list[dict[str, Any]] = []
    for direction, list_key in ((INPUT, "inputs"), (OUTPUT, "outputs")):
        for index, (key, name) in enumerate(ordered[list_key]):
            final.append(
                {
                    "list_key": list_key,
                    "index": index,
                    "key": key,
                    "name": name,
                    "direction": direction,
                    "candidate": by_key[key],
                    "path": f"interface.{list_key}[{index}]",
                }
            )
    candidate_paths = {item["key"]: item for item in final}
    mapped: dict[str, str] = {}
    old_used: dict[str, str] = {}
    for key, old_id in port_map.items():
        if not isinstance(key, str) or key not in candidate_paths:
            fail(issue(f"port_map.{key}", "unknown-key", f"port_map 的候选不存在: {key!r}"))
        item = candidate_paths[key]
        if not isinstance(old_id, str) or old_id not in old_ports:
            fail(
                issue(
                    item["path"],
                    "unknown-port",
                    f"port_map 引用了不存在的旧 portId: {old_id!r}",
                )
            )
        old = old_ports[old_id]
        if old["direction"] != item["direction"]:
            fail(
                issue(
                    item["path"],
                    "direction",
                    f'改向端口不能继承旧 portId（{key}: {old["direction"]} -> '
                    f'{item["direction"]}），须删旧建新并重绑',
                )
            )
        if old_id in old_used:
            fail(
                issue(
                    item["path"],
                    "duplicate-map",
                    f"旧 portId {old_id} 已被候选 {old_used[old_id]} 继承，"
                    "端口映射必须一对一",
                )
            )
        old_used[old_id] = key
        mapped[key] = old_id

    reserved = set(old_ports)
    assigned: set[str] = set()
    interface: dict[str, list[dict[str, Any]]] = {"inputs": [], "outputs": []}
    origins: dict[str, str | None] = {}
    for item in final:
        key = item["key"]
        candidate = item["candidate"]
        path = item["path"]
        if key in mapped:
            port_id = mapped[key]
            origin: str | None = port_id
        else:
            port_id = _port_id(seed, item["direction"], key)
            origin = None
            if port_id in reserved or port_id in assigned:
                fail(
                    issue(
                        f"{path}.portId",
                        "port-id-conflict",
                        f"新 portId 与历史或本版冲突: {port_id}",
                    )
                )
        if port_id in assigned:
            fail(issue(f"{path}.portId", "duplicate-port", f"portId 重复: {port_id}"))
        assigned.add(port_id)
        origins[port_id] = origin
        interface[item["list_key"]].append(
            {
                "portId": port_id,
                "name": item["name"],
                "placeholder": candidate["placeholder"],
                "dtype": candidate["dtype"],
                "shape": list(candidate["shape"])
                if candidate.get("shape") is not None
                else None,
                "uses": list(candidate["uses"]),
            }
        )
    return {"interface": interface, "port_origins": origins}


def diff_interfaces(
    old: Mapping[str, Any], new: Mapping[str, Any]
) -> dict[str, Any]:
    """Classify how a new interface differs from an old one by portId.

    ``kept``: unchanged ports (same id, direction and display name);
    ``renamed``: same id/direction, display name changed;
    ``added``: ids absent from the old interface (or whose direction changed);
    ``removed``: old ids absent from the new interface (or direction changed);
    ``reordered``: whether the relative order of common ports changed in
    either direction.
    """

    def flatten(interface: Any, label: str) -> list[dict[str, str]]:
        if not isinstance(interface, Mapping):
            fail(issue(label, "type", "接口必须是对象"))
        items: list[dict[str, str]] = []
        for list_key, direction in (("inputs", INPUT), ("outputs", OUTPUT)):
            raw = interface.get(list_key, [])
            if not isinstance(raw, (list, tuple)):
                fail(issue(f"{label}.{list_key}", "type", f"{list_key} 必须是数组"))
            for index, port in enumerate(raw):
                if (
                    not isinstance(port, Mapping)
                    or "portId" not in port
                    or "name" not in port
                ):
                    fail(
                        issue(
                            f"{label}.{list_key}[{index}]",
                            "type",
                            "端口缺少 portId/name",
                        )
                    )
                items.append(
                    {
                        "direction": direction,
                        "portId": port["portId"],
                        "name": port["name"],
                    }
                )
        return items

    old_items = flatten(old, "old")
    new_items = flatten(new, "new")
    old_by_id: dict[Any, dict[str, str]] = {}
    for item in old_items:
        old_by_id.setdefault(item["portId"], item)
    common_ids: set[Any] = set()
    for item in new_items:
        previous = old_by_id.get(item["portId"])
        if previous is not None and previous["direction"] == item["direction"]:
            common_ids.add(item["portId"])

    kept: list[dict[str, str]] = []
    renamed: list[dict[str, str]] = []
    added: list[dict[str, str]] = []
    for item in new_items:
        previous = old_by_id.get(item["portId"])
        if item["portId"] in common_ids and previous is not None:
            if previous["name"] == item["name"]:
                kept.append(
                    {
                        "portId": item["portId"],
                        "direction": item["direction"],
                        "name": item["name"],
                    }
                )
            else:
                renamed.append(
                    {
                        "portId": item["portId"],
                        "direction": item["direction"],
                        "from": previous["name"],
                        "to": item["name"],
                    }
                )
        else:
            added.append(
                {
                    "portId": item["portId"],
                    "direction": item["direction"],
                    "name": item["name"],
                }
            )
    removed = [
        {
            "portId": item["portId"],
            "direction": item["direction"],
            "name": item["name"],
        }
        for item in old_items
        if item["portId"] not in common_ids
    ]
    reordered = False
    for direction in DIRECTIONS:
        old_order = [
            item["portId"]
            for item in old_items
            if item["direction"] == direction and item["portId"] in common_ids
        ]
        new_order = [
            item["portId"]
            for item in new_items
            if item["direction"] == direction and item["portId"] in common_ids
        ]
        if old_order != new_order:
            reordered = True
    return {
        "kept": kept,
        "renamed": renamed,
        "added": added,
        "removed": removed,
        "reordered": reordered,
    }


# --- definition validation --------------------------------------------------


def _validate_snapshot(
    snapshot: Any,
) -> tuple[
    dict[str, tuple[str, list[Any] | None, bool]],
    dict[str, Any],
]:
    issues: list[dict[str, str]] = []
    if not isinstance(snapshot, Mapping):
        fail(issue("snapshot", "type", "snapshot 必须是对象"))
    for key in sorted(set(snapshot) - {"version", "variables", "modules"}):
        issues.append(issue(str(key), "unknown-field", f"快照包含未知字段: {key}"))
    for key in ("version", "variables", "modules"):
        if key not in snapshot:
            issues.append(issue(key, "missing", f"快照缺少字段: {key}"))
    version = snapshot.get("version", _MISSING)
    if version is not _MISSING and (type(version) is not int or version != 2):
        issues.append(issue("version", "version", f"仅支持 version 2，收到 {version!r}"))
    root_vars_raw = snapshot.get("variables", {})
    if "variables" in snapshot and not isinstance(root_vars_raw, Mapping):
        issues.append(issue("variables", "type", "variables 必须是对象"))
    root_vars = (
        _validate_variables(root_vars_raw, "variables", issues, allow_embedded=False)
        if isinstance(root_vars_raw, Mapping)
        else {}
    )
    body: Any = _MISSING
    modules = snapshot.get("modules")
    if isinstance(modules, Mapping):
        for key in sorted(set(modules) - {SNAPSHOT_BODY}):
            issues.append(
                issue(
                    f"modules.{key}",
                    "snapshot",
                    f"快照根作用域只能包含 {SNAPSHOT_BODY} 模块: {key}",
                )
            )
        if SNAPSHOT_BODY not in modules:
            issues.append(
                issue(
                    f"modules.{SNAPSHOT_BODY}",
                    "missing",
                    f"快照缺少 {SNAPSHOT_BODY} 模块",
                )
            )
        else:
            body = modules[SNAPSHOT_BODY]
    elif "modules" in snapshot:
        issues.append(issue("modules", "type", "modules 必须是对象"))
    info: dict[str, Any] | None = None
    if body is not _MISSING:
        info = _inspect_body(
            body, f"modules.{SNAPSHOT_BODY}", issues,
            parent_param_names=frozenset(), definition_root=True,
        )
        _check_embedded(body, f"modules.{SNAPSHOT_BODY}", issues)
    if issues:
        fail(issues)
    assert info is not None
    for use in info["uses"]:
        if use["root"] and use["name"] not in root_vars:
            issues.append(
                issue(use["path"], "wire", f"未知变量: {use['name']}")
            )
    if issues:
        fail(issues)
    if (
        len(canonical_json(snapshot).encode("utf-8"))
        > MAX_SNAPSHOT_BYTES
    ):
        fail(
            issue(
                f"modules.{SNAPSHOT_BODY}",
                "limit-bytes",
                f"快照超过大小上限 {MAX_SNAPSHOT_BYTES} 字节",
            )
        )
    return root_vars, info


_PORT_FIELDS = ("portId", "name", "placeholder", "dtype", "shape", "uses")


def _check_interface_shape(
    interface: Any, info: Mapping[str, Any]
) -> tuple[dict[str, str], dict[str, tuple[str, str, Mapping[str, Any]]]]:
    """Validate port fields and uniqueness; return placeholder bookkeeping."""
    issues: list[dict[str, str]] = []
    if not isinstance(interface, Mapping):
        fail(issue("interface", "type", "interface 必须是对象"))
    for key in sorted(set(interface) - {"inputs", "outputs"}):
        issues.append(issue(f"interface.{key}", "unknown-field", f"接口包含未知字段: {key}"))
    for key in ("inputs", "outputs"):
        if key not in interface:
            issues.append(issue(f"interface.{key}", "missing", f"接口缺少 {key}"))
    if issues:
        fail(issues)

    all_names: dict[str, str] = {}
    all_ids: dict[str, str] = {}
    all_placeholders: dict[str, str] = {}
    ports_by_placeholder: dict[str, tuple[str, str, Mapping[str, Any]]] = {}
    for list_key, direction in (("inputs", INPUT), ("outputs", OUTPUT)):
        raw = interface.get(list_key)
        base = f"interface.{list_key}"
        if not isinstance(raw, list):
            issues.append(issue(base, "type", f"{list_key} 必须是数组"))
            continue
        if len(raw) > MAX_PORTS:
            issues.append(issue(f"{base}[{MAX_PORTS}]", "limit-ports", f"{list_key} 数量超过上限 {MAX_PORTS}"))
        for index, port in enumerate(raw):
            path = f"{base}[{index}]"
            if not isinstance(port, Mapping):
                issues.append(issue(path, "type", "端口必须是对象"))
                continue
            for field in sorted(set(port) - set(_PORT_FIELDS)):
                issues.append(issue(f"{path}.{field}", "unknown-field", f"端口包含未知字段: {field}"))
            for field in _PORT_FIELDS:
                if field not in port:
                    issues.append(issue(f"{path}.{field}", "missing", f"端口缺少字段: {field}"))
            port_id = port.get("portId")
            if "portId" in port:
                if not isinstance(port_id, str) or not _PORT_ID_RE.match(port_id):
                    issues.append(issue(f"{path}.portId", "port-id", f"portId 必须形如 p_<12hex>: {port_id!r}"))
                elif port_id in all_ids:
                    issues.append(issue(f"{path}.portId", "duplicate-port", f"portId 重复: {port_id}"))
                else:
                    all_ids[port_id] = path
            name = port.get("name")
            if "name" in port:
                if not isinstance(name, str) or not name.strip():
                    issues.append(issue(f"{path}.name", "name", "显示名必须是非空字符串"))
                elif len(name) > MAX_PORT_NAME:
                    issues.append(issue(f"{path}.name", "limit-name", f"显示名过长（上限 {MAX_PORT_NAME} 字符）"))
                elif name in all_names:
                    issues.append(issue(f"{path}.name", "duplicate-name", f"显示名重复: {name}"))
                else:
                    all_names[name] = path
            placeholder = port.get("placeholder")
            if "placeholder" in port:
                if not isinstance(placeholder, str) or not placeholder.isidentifier():
                    issues.append(issue(f"{path}.placeholder", "placeholder", f"占位名必须是合法标识符: {placeholder!r}"))
                elif len(placeholder) > MAX_VARIABLE_NAME:
                    issues.append(issue(f"{path}.placeholder", "limit-name", f"占位名过长（上限 {MAX_VARIABLE_NAME} 字符）: {placeholder}"))
                elif placeholder in all_placeholders:
                    issues.append(issue(f"{path}.placeholder", "placeholder", f"占位名重复: {placeholder}"))
                else:
                    all_placeholders[placeholder] = path
                    ports_by_placeholder[placeholder] = (direction, path, port)
                    if placeholder in info["declared"]:
                        issues.append(issue(f"{path}.placeholder", "placeholder", f"占位名与快照私有变量重名: {placeholder}"))
            dtype = port.get("dtype")
            if "dtype" in port and (not isinstance(dtype, str) or not dtype.strip()):
                issues.append(issue(f"{path}.dtype", "dtype", "dtype 必须是非空字符串"))
            if "shape" in port:
                raw_shape = port["shape"]
                if raw_shape is not None:
                    if not isinstance(raw_shape, list):
                        issues.append(issue(f"{path}.shape", "type", "shape 必须是数组或 null"))
                    else:
                        _resolve_dims(raw_shape, f"{path}.shape", issues)
            if "uses" in port:
                raw_uses = port["uses"]
                if not isinstance(raw_uses, list):
                    issues.append(issue(f"{path}.uses", "type", "uses 必须是数组"))
                else:
                    for use_index, item in enumerate(raw_uses):
                        if not isinstance(item, str):
                            issues.append(issue(f"{path}.uses[{use_index}]", "type", "uses 的元素必须是字符串"))
    if issues:
        fail(issues)
    return all_placeholders, ports_by_placeholder


def _check_placeholder_links(
    root_vars: Mapping[str, tuple[str, list[Any] | None, bool]],
    all_placeholders: Mapping[str, str],
    ports_by_placeholder: Mapping[str, tuple[str, str, Mapping[str, Any]]],
) -> list[dict[str, str]]:
    """Root placeholder variables must match the interface's frozen ports."""
    issues: list[dict[str, str]] = []
    for placeholder in all_placeholders:
        if placeholder not in root_vars:
            issues.append(issue(f"variables.{placeholder}", "placeholder", f"接口占位名在快照根变量中缺失: {placeholder}"))
    for name in root_vars:
        if name not in all_placeholders:
            issues.append(issue(f"variables.{name}", "placeholder", f"快照根变量不是任何端口占位名: {name}"))
    for placeholder, (_direction, _path, port) in ports_by_placeholder.items():
        if placeholder not in root_vars:
            continue
        dtype, shape, has_shape = root_vars[placeholder]
        if port.get("dtype") != dtype:
            issues.append(issue(f"variables.{placeholder}.dtype", "placeholder", f'占位名 {placeholder} 的 dtype 与端口不一致: {dtype!r} != {port.get("dtype")!r}'))
        port_shape = port.get("shape")
        if port_shape is None:
            if has_shape:
                issues.append(issue(f"variables.{placeholder}.shape", "placeholder", f"端口未声明 shape，但快照根变量声明了 shape: {placeholder}"))
            continue
        if not has_shape:
            issues.append(issue(f"variables.{placeholder}.shape", "placeholder", f"端口声明了 shape，但快照根变量缺失 shape: {placeholder}"))
        elif isinstance(port_shape, list) and shape is not None:
            try:
                port_canon = [resolve_dim(dim) for dim in port_shape]
            except (VariError, TypeError):
                port_canon = None
            if port_canon is not None and port_canon != list(shape):
                issues.append(issue(f"variables.{placeholder}.shape", "placeholder", f"占位名 {placeholder} 的 shape 与端口不一致"))
    return issues


def _check_port_uses(
    interface: Mapping[str, Any], info: Mapping[str, Any]
) -> list[dict[str, str]]:
    """Uses must be exactly the resolved boundary uses, in traversal order."""
    issues: list[dict[str, str]] = []
    for list_key, direction in (("inputs", INPUT), ("outputs", OUTPUT)):
        for index, port in enumerate(interface.get(list_key, [])):
            path = f"interface.{list_key}[{index}]"
            placeholder = port.get("placeholder")
            matching = [use for use in info["uses"] if use["root"] and use["name"] == placeholder]
            expected = [use["rel"] for use in matching]
            provided = port.get("uses")
            if provided != expected:
                missing = [item for item in expected if item not in (provided or [])]
                extra = [item for item in (provided or []) if item not in expected]
                detail = []
                if missing:
                    detail.append(f"缺少 {', '.join(missing)}")
                if extra:
                    detail.append(f"多出/错位 {', '.join(extra)}")
                suffix = f"（{'；'.join(detail)}）" if detail else ""
                issues.append(issue(f"{path}.uses", "uses", f"占位名 {placeholder} 的 uses 必须覆盖全部真实边界使用且按规范顺序{suffix}"))
            elif not expected:
                issues.append(issue(f"{path}.uses", "uses", f"占位名 {placeholder} 在快照中没有真实边界使用"))
            elif any(use["kind"] != direction for use in matching):
                first = next(use for use in matching if use["kind"] != direction)
                issues.append(issue(f"{path}.uses", "direction", f"端口方向 {direction} 与使用位置 {first['rel']} 不一致"))
    return issues


def _validate_interface(
    interface: Any,
    root_vars: Mapping[str, tuple[str, list[Any] | None, bool]],
    info: Mapping[str, Any],
) -> None:
    all_placeholders, ports_by_placeholder = _check_interface_shape(interface, info)
    issues = _check_placeholder_links(root_vars, all_placeholders, ports_by_placeholder)
    issues += _check_port_uses(interface, info)
    if issues:
        fail(issues)


def _validate_dependencies(dependencies: Any) -> None:
    if not isinstance(dependencies, list):
        fail(issue("dependencies", "type", "dependencies 必须是数组"))
    issues: list[dict[str, str]] = []
    if len(dependencies) > MAX_DEPENDENCIES:
        issues.append(
            issue(
                f"dependencies[{MAX_DEPENDENCIES}]",
                "limit-dependencies",
                f"dependencies 数量超过上限 {MAX_DEPENDENCIES}",
            )
        )
    previous: tuple[str, int] | None = None
    for index, entry in enumerate(dependencies):
        path = f"dependencies[{index}]"
        if not isinstance(entry, Mapping):
            issues.append(issue(path, "type", "依赖必须是对象"))
            previous = None
            continue
        for key in sorted(set(entry) - {"moduleId", "version", "definitionDigest"}):
            issues.append(
                issue(f"{path}.{key}", "unknown-field", f"依赖包含未知字段: {key}")
            )
        for key in ("moduleId", "version", "definitionDigest"):
            if key not in entry:
                issues.append(issue(f"{path}.{key}", "missing", f"依赖缺少字段: {key}"))
        module_id = entry.get("moduleId")
        if "moduleId" in entry and (
            not isinstance(module_id, str) or not _MODULE_ID_RE.match(module_id)
        ):
            issues.append(
                issue(
                    f"{path}.moduleId",
                    "module-id",
                    f"moduleId 必须形如 mod_<12hex>: {module_id!r}",
                )
            )
        version = entry.get("version")
        if "version" in entry and (type(version) is not int or version < 1):
            issues.append(
                issue(f"{path}.version", "version", f"依赖 version 必须是正整数: {version!r}")
            )
        digest = entry.get("definitionDigest")
        if "definitionDigest" in entry and (
            not isinstance(digest, str) or not _HEX64_RE.match(digest)
        ):
            issues.append(
                issue(
                    f"{path}.definitionDigest",
                    "digest",
                    f"definitionDigest 必须是 64 位小写十六进制: {digest!r}",
                )
            )
        if isinstance(module_id, str) and type(version) is int:
            current = (module_id, version)
            if previous is not None and current <= previous:
                issues.append(
                    issue(
                        path,
                        "dependencies",
                        "dependencies 必须按 (moduleId, version) 严格升序且不重复",
                    )
                )
            previous = current
        else:
            previous = None
    if issues:
        fail(issues)


def _validate_ops(ops: Any, leaf_ops: set[str]) -> None:
    if not isinstance(ops, list):
        fail(issue("ops", "type", "ops 必须是数组"))
    issues: list[dict[str, str]] = []
    previous_name: str | None = None
    names: list[str] = []
    for index, entry in enumerate(ops):
        path = f"ops[{index}]"
        if not isinstance(entry, Mapping):
            issues.append(issue(path, "type", "算子记录必须是对象"))
            previous_name = None
            continue
        for key in sorted(set(entry) - {"name", "fingerprint"}):
            issues.append(
                issue(f"{path}.{key}", "unknown-field", f"算子记录包含未知字段: {key}")
            )
        for key in ("name", "fingerprint"):
            if key not in entry:
                issues.append(issue(f"{path}.{key}", "missing", f"算子记录缺少字段: {key}"))
        name = entry.get("name")
        if "name" in entry and (not isinstance(name, str) or not name.strip()):
            issues.append(issue(f"{path}.name", "name", "算子名必须是非空字符串"))
        fingerprint = entry.get("fingerprint")
        if "fingerprint" in entry and fingerprint is not None:
            if not isinstance(fingerprint, str) or not (
                _FINGERPRINT_SHA_RE.match(fingerprint)
                or _FINGERPRINT_MODULE_RE.match(fingerprint)
            ):
                issues.append(
                    issue(
                        f"{path}.fingerprint",
                        "fingerprint",
                        f"算子指纹格式非法: {fingerprint!r}",
                    )
                )
        if isinstance(name, str) and name.strip():
            if previous_name is not None and name <= previous_name:
                issues.append(
                    issue(
                        path,
                        "ops",
                        "ops 必须按 name 严格升序且不重复",
                    )
                )
            previous_name = name
            names.append(name)
    if issues:
        fail(issues)
    present = set(names)
    missing = sorted(leaf_ops - present)
    extra = sorted(present - leaf_ops)
    if missing:
        issues.append(
            issue(
                "ops",
                "ops-mismatch",
                f"ops 缺少快照叶子算子: {', '.join(missing)}",
            )
        )
    if extra:
        for index, entry in enumerate(ops):
            if entry["name"] in extra:
                issues.append(
                    issue(
                        f"ops[{index}]",
                        "ops-mismatch",
                        f"ops 包含快照未使用的算子: {entry['name']}",
                    )
                )
    if issues:
        fail(issues)


def validate_definition(definition: Mapping[str, Any]) -> None:
    """Validate the structure, limits and uses consistency of a definition.

    ``definition`` is ``{snapshot, interface, dependencies, ops}`` (a
    version mapping with its three derived fields is also accepted).  The check
    is structural only: it never loads the document, never requires the ops to
    be registered and never registers anything.
    """
    if not isinstance(definition, Mapping):
        fail(issue("", "type", "definition 必须是对象"))
    issues: list[dict[str, str]] = []
    for key in sorted(
        set(definition) - set(_DEFINITION_FIELDS) - _VERSION_EXTRA_FIELDS
    ):
        issues.append(issue(str(key), "unknown-field", f"定义包含未知字段: {key}"))
    for key in _DEFINITION_FIELDS:
        if key not in definition:
            issues.append(issue(key, "missing", f"定义缺少字段: {key}"))
    if issues:
        fail(issues)
    root_vars, info = _validate_snapshot(definition["snapshot"])
    _validate_interface(definition["interface"], root_vars, info)
    _validate_dependencies(definition["dependencies"])
    _validate_ops(definition["ops"], info["leaf_ops"])
    return None


__all__ = [
    "DIRECTIONS",
    "INDEX_VERSION",
    "INPUT",
    "LIBRARY_VERSION",
    "LOCK_FILE",
    "MAX_DEPENDENCIES",
    "MAX_DEPENDENCY_DEPTH",
    "MAX_DEPTH",
    "MAX_NODES",
    "MAX_PORTS",
    "MAX_PORT_NAME",
    "MAX_SNAPSHOT_BYTES",
    "MAX_VARIABLE_NAME",
    "OUTPUT",
    "SNAPSHOT_BODY",
    "SubgraphError",
    "build_interface",
    "build_snapshot",
    "canonical_json",
    "content_digest",
    "definition_digest",
    "diff_interfaces",
    "digest_json",
    "fail",
    "issue",
    "model_digest",
    "resolved_scope_params",
    "semantic_digest",
    "validate_definition",
]
