"""Model-adjacent binding index for versioned shared subgraphs.

The index lives in ``<model>.subgraphs.json``.  It never stores absolute
paths and never guesses a version from names or structure: a binding exists
only when the complete index validates against the current model text,
including each instance snapshot digest, port variables visible in the parent
scope, and the portOrder cache.  Any inconsistency ignores the whole index
and reports one warning; loading the model itself is never affected.
"""

from __future__ import annotations

import copy
import json
import os
import re
import secrets
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from . import subgraph_ports as sp
from .errors import VariError

_INDEX_FIELDS = frozenset({"version", "modelDigest", "bindings"})
_BINDING_FIELDS = frozenset({
    "instanceId", "moduleId", "version", "definitionDigest", "snapshotDigest",
    "path", "name", "ports", "portOrder", "moduleName", "category",
})
_PORT_ORDER_FIELDS = frozenset({"portId", "direction", "name", "dtype", "shape"})
_INSTANCE_RE = re.compile(r"^inst_[0-9a-f]{12}$")
_MODULE_RE = re.compile(r"^mod_[0-9a-f]{12}$")
_PORT_RE = re.compile(r"^p_[0-9a-f]{12}$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


class _Reject(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _Locked(Exception):
    pass


class _MetaInvalid(Exception):
    """Root instance params/description failed validation during reconcile."""

    def __init__(self, field: str, message: str, param: str | None = None) -> None:
        super().__init__(message)
        self.field = field
        self.message = message
        self.param = param


def _reject(code: str, message: str) -> None:
    raise _Reject(code, message)


# --- paths and small helpers ------------------------------------------------


def index_path(model_path: Any) -> Path:
    """Return the sidecar index path ``<model>.subgraphs.json``."""
    path = Path(model_path)
    return path.with_name(path.name + ".subgraphs.json")


def binding_digest(instance_node: Any) -> str:
    """Digest of one instance node JSON (the binding snapshotDigest)."""
    return sp.digest_json(instance_node)


def binding_for(bindings: Sequence[Any], path: Sequence[str], name: str) -> Any:
    """Return the binding at (path, name) in a binding list, or None."""
    try:
        wanted = list(path)
    except TypeError:
        return None
    for binding in bindings:
        if not isinstance(binding, Mapping):
            continue
        raw_path = binding.get("path")
        if binding.get("name") == name and isinstance(raw_path, list) and raw_path == wanted:
            return binding
    return None


def _path_list(path: Any, label: str = "path") -> list[str]:
    if isinstance(path, (str, bytes)) or not isinstance(path, Sequence):
        sp.fail(sp.issue(label, "type", f"{label} 必须是作用域路径数组"))
    result = list(path)
    if any(not isinstance(segment, str) for segment in result):
        sp.fail(sp.issue(label, "type", f"{label} 的元素必须是字符串"))
    return result


def _as_doc(doc: Any) -> Mapping[str, Any]:
    if isinstance(doc, Mapping):
        return doc
    if isinstance(doc, str):
        try:
            loaded = json.loads(doc)
        except ValueError as exc:
            sp.fail(sp.issue("doc", "json", f"文档不是合法 JSON: {exc}"))
        if not isinstance(loaded, Mapping):
            sp.fail(sp.issue("doc", "type", "文档顶层必须是对象"))
        return loaded
    if hasattr(doc, "dump") and callable(doc.dump):
        loaded = json.loads(doc.dump())
        if isinstance(loaded, Mapping):
            return loaded
    sp.fail(sp.issue("doc", "type", f"doc 必须是文档对象或映射，收到 {type(doc).__name__}"))


def _module_label(path: Sequence[str], name: str) -> str:
    return "modules." + ".modules.".join([*path, name]) if path else f"modules.{name}"


def _scope_label(path: Sequence[str]) -> str:
    return "根作用域" if not path else ".".join(path)


def _locate_scope(doc: Any, path: Sequence[str]) -> tuple[Mapping[str, Any], list[Mapping[str, Any]]] | None:
    """Return (parent scope, root..parent scopes) for a relative scope path."""
    if not isinstance(doc, Mapping):
        return None
    scope: Mapping[str, Any] = doc
    ancestors = [scope]
    for segment in path:
        modules = scope.get("modules")
        if not isinstance(modules, Mapping) or segment not in modules:
            return None
        child = modules[segment]
        if not isinstance(child, Mapping) or "op" in child:
            return None
        scope = child
        ancestors.append(scope)
    return scope, ancestors


def _locate_node(doc: Any, path: Sequence[str], name: Any) -> Any:
    located = _locate_scope(doc, path)
    if located is None or not isinstance(name, str):
        return None
    parent, _ancestors = located
    modules = parent.get("modules")
    if not isinstance(modules, Mapping):
        return None
    node = modules.get(name)
    if not isinstance(node, Mapping) or "op" in node:
        return None
    return node


def _visible_names(ancestors: Sequence[Mapping[str, Any]]) -> set[str]:
    names: set[str] = set()
    for scope in ancestors:
        variables = scope.get("variables", {})
        if isinstance(variables, Mapping):
            names.update(key for key in variables if isinstance(key, str))
    return names


def _resolve_declaration(doc: Any, path: Sequence[str],
                         variable: str) -> tuple[tuple[str, ...], Mapping[str, Any]] | None:
    """Return (scope path, scope) of the nearest declaration visible from path."""
    located = _locate_scope(doc, path)
    if located is None:
        return None
    _parent, ancestors = located
    for depth in range(len(ancestors) - 1, -1, -1):
        scope = ancestors[depth]
        variables = scope.get("variables", {})
        if isinstance(variables, Mapping) and variable in variables:
            return tuple(path[:depth]), scope
    return None


# --- make_binding ------------------------------------------------------------


def make_binding(version_record: Mapping[str, Any], *, module_id: str, module_name: str,
                 category: str, path: Sequence[str], name: str, ports: Mapping[str, str],
                 doc: Any, instance_id: str | None = None) -> dict[str, Any]:
    """Build a binding and its cached portOrder/snapshotDigest for an instance node."""
    if not isinstance(version_record, Mapping):
        sp.fail(sp.issue("version", "type", "版本记录必须是对象"))
    version = version_record.get("version")
    digest = version_record.get("definitionDigest")
    interface = version_record.get("interface")
    if type(version) is not int or version < 1:
        sp.fail(sp.issue("version", "version", f"版本号必须是正整数: {version!r}"))
    if not isinstance(digest, str) or not _HEX64_RE.match(digest):
        sp.fail(sp.issue("definitionDigest", "digest", "definitionDigest 必须是 64 位小写十六进制"))
    if not isinstance(interface, Mapping):
        sp.fail(sp.issue("interface", "type", "版本记录缺少 interface"))
    if not isinstance(module_id, str) or not _MODULE_RE.match(module_id):
        sp.fail(sp.issue("moduleId", "module-id", f"moduleId 必须形如 mod_<12hex>: {module_id!r}"))
    if not isinstance(module_name, str) or not module_name.strip() or len(module_name) > 80:
        sp.fail(sp.issue("moduleName", "name", "模块名必须是非空字符串且不超过 80 字符"))
    if not isinstance(category, str) or len(category) > 40:
        sp.fail(sp.issue("category", "category", "分类必须是不超过 40 字符的字符串"))
    if instance_id is None:
        instance_id = "inst_" + secrets.token_hex(6)
    elif not isinstance(instance_id, str) or not _INSTANCE_RE.match(instance_id):
        sp.fail(sp.issue("instanceId", "instance-id", f"instanceId 必须形如 inst_<12hex>: {instance_id!r}"))
    if not isinstance(name, str) or not name.isidentifier():
        sp.fail(sp.issue("name", "name", f"实例名必须是合法标识符: {name!r}"))
    scope_path = _path_list(path)
    raw_doc = _as_doc(doc)
    node = _locate_node(raw_doc, scope_path, name)
    if node is None:
        sp.fail(sp.issue(_module_label(scope_path, name), "instance-missing",
                         f"找不到子图实例: {_module_label(scope_path, name)}"))
    if not isinstance(ports, Mapping):
        sp.fail(sp.issue("ports", "type", "ports 必须是 portId 到变量名的映射"))
    port_order: list[dict[str, Any]] = []
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        raw_ports = interface.get(list_key)
        if not isinstance(raw_ports, list):
            sp.fail(sp.issue(f"interface.{list_key}", "type", f"interface.{list_key} 必须是数组"))
        for port in raw_ports:
            if not isinstance(port, Mapping) or not isinstance(port.get("portId"), str):
                sp.fail(sp.issue(f"interface.{list_key}", "type", "端口缺少 portId"))
            port_order.append({
                "portId": port["portId"],
                "direction": direction,
                "name": port.get("name"),
                "dtype": port.get("dtype"),
                "shape": copy.deepcopy(port.get("shape")),
            })
    expected = {item["portId"] for item in port_order}
    if set(ports) != expected:
        missing = sorted(expected - set(ports))
        extra = sorted(str(key) for key in set(ports) - expected)
        sp.fail(sp.issue("ports", "binding-invalid",
                         f"ports 必须覆盖全部端口且不多不少（缺少 {missing}，多出 {extra}）"))
    ordered_ports: dict[str, str] = {}
    for item in port_order:
        port_id = item["portId"]
        variable = ports[port_id]
        if not isinstance(variable, str) or not variable.isidentifier():
            sp.fail(sp.issue(f"ports.{port_id}", "binding-invalid",
                             f"端口 {port_id} 绑定的变量名必须是合法标识符: {variable!r}"))
        ordered_ports[port_id] = variable
    return {
        "instanceId": instance_id,
        "moduleId": module_id,
        "version": version,
        "definitionDigest": digest,
        "snapshotDigest": binding_digest(node),
        "path": scope_path,
        "name": name,
        "ports": ordered_ports,
        "portOrder": port_order,
        "moduleName": module_name,
        "category": category,
    }


# --- read / write ------------------------------------------------------------


def _validate_binding(raw: Any, doc: Mapping[str, Any], base: str) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        _reject("index-invalid", f"{base} 必须是对象")
    unknown = sorted(set(raw) - _BINDING_FIELDS)
    missing = sorted(_BINDING_FIELDS - set(raw))
    if unknown or missing:
        _reject("index-invalid", f"{base} 字段不符（缺少 {missing}，多出 {unknown}）")
    instance_id = raw.get("instanceId")
    if not isinstance(instance_id, str) or not _INSTANCE_RE.match(instance_id):
        _reject("index-invalid", f"{base}.instanceId 非法: {instance_id!r}")
    module_id = raw.get("moduleId")
    if not isinstance(module_id, str) or not _MODULE_RE.match(module_id):
        _reject("index-invalid", f"{base}.moduleId 非法: {module_id!r}")
    version = raw.get("version")
    if type(version) is not int or version < 1:
        _reject("index-invalid", f"{base}.version 必须是正整数: {version!r}")
    for key in ("definitionDigest", "snapshotDigest"):
        value = raw.get(key)
        if not isinstance(value, str) or not _HEX64_RE.match(value):
            _reject("index-invalid", f"{base}.{key} 必须是 64 位小写十六进制")
    module_name = raw.get("moduleName")
    if not isinstance(module_name, str) or not module_name.strip() or len(module_name) > 80:
        _reject("index-invalid", f"{base}.moduleName 非法: {module_name!r}")
    category = raw.get("category")
    if not isinstance(category, str) or len(category) > 40:
        _reject("index-invalid", f"{base}.category 非法: {category!r}")
    raw_path = raw.get("path")
    if not isinstance(raw_path, list) or any(not isinstance(item, str) for item in raw_path):
        _reject("index-invalid", f"{base}.path 必须是字符串数组")
    name = raw.get("name")
    if not isinstance(name, str) or not name.isidentifier():
        _reject("index-invalid", f"{base}.name 必须是合法标识符: {name!r}")
    ports = raw.get("ports")
    if not isinstance(ports, Mapping):
        _reject("index-invalid", f"{base}.ports 必须是映射")
    seen_vars: set[str] = set()
    for port_id, variable in ports.items():
        if not isinstance(port_id, str) or not _PORT_RE.match(port_id):
            _reject("index-invalid", f"{base}.ports 含非法 portId: {port_id!r}")
        if not isinstance(variable, str) or not variable.isidentifier():
            _reject("index-invalid", f"{base}.ports.{port_id} 变量名非法: {variable!r}")
        if variable in seen_vars:
            _reject("index-invalid", f"{base}.ports 重复使用变量: {variable}")
        seen_vars.add(variable)
    port_order = raw.get("portOrder")
    if not isinstance(port_order, list):
        _reject("index-invalid", f"{base}.portOrder 必须是数组")
    order_ids: list[str] = []
    seen_output = False
    for item_index, item in enumerate(port_order):
        label = f"{base}.portOrder[{item_index}]"
        if not isinstance(item, Mapping):
            _reject("index-invalid", f"{label} 必须是对象")
        unknown = sorted(set(item) - _PORT_ORDER_FIELDS)
        missing = sorted(_PORT_ORDER_FIELDS - set(item))
        if unknown or missing:
            _reject("index-invalid", f"{label} 字段不符（缺少 {missing}，多出 {unknown}）")
        port_id = item.get("portId")
        if not isinstance(port_id, str) or not _PORT_RE.match(port_id):
            _reject("index-invalid", f"{label}.portId 非法: {port_id!r}")
        direction = item.get("direction")
        if direction not in (sp.INPUT, sp.OUTPUT):
            _reject("index-invalid", f"{label}.direction 非法: {direction!r}")
        if direction == sp.INPUT and seen_output:
            _reject("index-invalid", f"{label}.direction 与输入再输出的次序不符")
        if direction == sp.OUTPUT:
            seen_output = True
        if not isinstance(item.get("name"), str) or not item["name"].strip():
            _reject("index-invalid", f"{label}.name 必须是非空字符串")
        if not isinstance(item.get("dtype"), str) or not item["dtype"].strip():
            _reject("index-invalid", f"{label}.dtype 必须是非空字符串")
        shape = item.get("shape")
        if shape is not None and not isinstance(shape, list):
            _reject("index-invalid", f"{label}.shape 必须是数组或 null")
        if port_id in order_ids:
            _reject("index-invalid", f"{label}.portId 重复: {port_id}")
        order_ids.append(port_id)
    if set(order_ids) != set(ports):
        _reject("index-invalid", f"{base}.portOrder 与 ports 的键集不符")

    located = _locate_scope(doc, raw_path)
    if located is None:
        _reject("index-invalid", f"{base}.path 在模型中不存在或不是子图作用域")
    parent, ancestors = located
    modules = parent.get("modules")
    node = modules.get(name) if isinstance(modules, Mapping) else None
    if not isinstance(node, Mapping) or "op" in node:
        _reject("index-invalid", f"{base} 指向的实例节点不存在或不是子图: {_module_label(raw_path, name)}")
    if binding_digest(node) != raw.get("snapshotDigest"):
        _reject("index-stale", f"{base}.snapshotDigest 与模型中的实例节点不符")
    visible = _visible_names(ancestors)
    for port_id, variable in ports.items():
        if variable not in visible:
            _reject("index-invalid", f"{base}.ports.{port_id} 的变量 {variable} 在父作用域不可见")
    return {
        "instanceId": instance_id,
        "moduleId": module_id,
        "version": version,
        "definitionDigest": raw["definitionDigest"],
        "snapshotDigest": raw["snapshotDigest"],
        "path": list(raw_path),
        "name": name,
        "ports": {key: ports[key] for key in order_ids},
        "portOrder": copy.deepcopy(port_order),
        "moduleName": module_name,
        "category": category,
    }


def read_index(model_path: Any, model_text: str) -> dict[str, Any]:
    """Read and validate the whole index; never raises, invalid means empty."""
    path = index_path(model_path)
    warning_path = path.name

    def warn(code: str, message: str) -> dict[str, Any]:
        return {"bindings": [], "warning": {"path": warning_path, "code": code, "message": message}}

    try:
        try:
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return {"bindings": [], "warning": None}
        except (OSError, UnicodeError) as exc:
            return warn("index-unavailable", f"无法读取绑定索引: {exc}")
        try:
            payload = json.loads(text)
        except (TypeError, ValueError) as exc:
            return warn("index-invalid", f"绑定索引不是合法 JSON: {exc}")
        if not isinstance(payload, Mapping):
            return warn("index-invalid", "绑定索引顶层必须是对象")
        unknown = sorted(set(payload) - _INDEX_FIELDS)
        missing = sorted(_INDEX_FIELDS - set(payload))
        if unknown or missing:
            return warn("index-invalid", f"绑定索引字段不符（缺少 {missing}，多出 {unknown}）")
        if type(payload.get("version")) is not int or payload["version"] != sp.INDEX_VERSION:
            return warn("index-invalid", f"仅支持索引 version {sp.INDEX_VERSION}")
        if not isinstance(model_text, str):
            return warn("index-invalid", "模型文本必须是字符串")
        if payload.get("modelDigest") != sp.model_digest(model_text):
            return warn("index-stale", "绑定索引的 modelDigest 与当前模型不符，整份索引已忽略")
        try:
            doc = json.loads(model_text)
        except (TypeError, ValueError) as exc:
            return warn("index-invalid", f"模型文本无法解析: {exc}")
        if not isinstance(doc, Mapping):
            return warn("index-invalid", "模型顶层必须是对象")
        raw_bindings = payload.get("bindings")
        if not isinstance(raw_bindings, list):
            return warn("index-invalid", "bindings 必须是数组")
        bindings: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        seen_paths: set[tuple[tuple[str, ...], str]] = set()
        for index, raw in enumerate(raw_bindings):
            try:
                binding = _validate_binding(raw, doc, f"bindings[{index}]")
            except _Reject as exc:
                return warn(exc.code, exc.message)
            if binding["instanceId"] in seen_ids:
                return warn("index-invalid", f"instanceId 重复: {binding['instanceId']}")
            key = (tuple(binding["path"]), binding["name"])
            if key in seen_paths:
                return warn("index-invalid", f"绑定路径与实例名重复: {binding['path']} / {binding['name']}")
            seen_ids.add(binding["instanceId"])
            seen_paths.add(key)
            bindings.append(binding)
        return {"bindings": bindings, "warning": None}
    except Exception as exc:
        return warn("index-invalid", f"绑定索引无效: {exc}")


def write_index(model_path: Any, model_text: str, bindings: Sequence[Mapping[str, Any]]) -> None:
    """Atomically write the canonical index sorted by (path, name)."""
    if isinstance(bindings, (str, bytes)) or not isinstance(bindings, Sequence):
        raise TypeError("bindings 必须是绑定数组")
    if not isinstance(model_text, str):
        raise TypeError("model_text 必须是字符串")
    copied = copy.deepcopy(list(bindings))

    def order(binding: Any) -> tuple[tuple[str, ...], str]:
        if not isinstance(binding, Mapping):
            return ((), "")
        raw_path = binding.get("path")
        path_tuple = tuple(str(item) for item in raw_path) if isinstance(raw_path, list) else ()
        return (path_tuple, str(binding.get("name", "")))

    copied.sort(key=order)
    payload = {"version": sp.INDEX_VERSION, "modelDigest": sp.model_digest(model_text),
               "bindings": copied}
    text = sp.canonical_json(payload) + "\n"
    path = index_path(model_path)
    tmp = path.with_name(path.name + ".tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except OSError:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


# --- reconcile on model PUT --------------------------------------------------


def _external_uses(node: Mapping[str, Any]) -> dict[tuple[tuple[str, ...], str, int], str]:
    """Leaf port uses that resolve outside the instance subtree.

    Keys are (module path inside the instance, "inputs"/"outputs", index).

    Uses shadowed by a private declaration inside the instance are skipped.

    """
    found: dict[tuple[tuple[str, ...], str, int], str] = {}

    def walk(scope: Any, module_path: tuple[str, ...], stack: list[set[str]]) -> None:
        if not isinstance(scope, Mapping):
            return
        variables = scope.get("variables", {})
        names = set(variables) if isinstance(variables, Mapping) else set()
        stack = stack + [names]
        modules = scope.get("modules", {})
        if not isinstance(modules, Mapping):
            return
        for module_name in sorted(modules):
            child = modules[module_name]
            if not isinstance(child, Mapping):
                continue
            child_path = module_path + (module_name,)
            if "op" in child:
                for kind in ("inputs", "outputs"):
                    items = child.get(kind, [])
                    if isinstance(items, list):
                        for index, item in enumerate(items):
                            if isinstance(item, str) and not any(item in declared for declared in stack):
                                found[(child_path, kind, index)] = item
            else:
                walk(child, child_path, stack)

    walk(node, (), [])
    return found


def _rewrite_node(node: Mapping[str, Any], mapping: Mapping[str, str]) -> dict[str, Any]:
    """Rewrite real external uses of the old node through an old->new map."""
    def walk(scope: Any, stack: list[set[str]]) -> Any:
        if not isinstance(scope, Mapping):
            return copy.deepcopy(scope)
        variables = scope.get("variables", {})
        names = set(variables) if isinstance(variables, Mapping) else set()
        stack = stack + [names]
        result = {key: copy.deepcopy(value) for key, value in scope.items() if key != "modules"}
        modules = scope.get("modules", {})
        new_modules: dict[str, Any] = {}
        if isinstance(modules, Mapping):
            for module_name, child in modules.items():
                if not isinstance(child, Mapping):
                    new_modules[module_name] = copy.deepcopy(child)
                    continue
                if "op" in child:
                    copied = copy.deepcopy(dict(child))
                    for kind in ("inputs", "outputs"):
                        items = child.get(kind, [])
                        if isinstance(items, list):
                            copied[kind] = [
                                mapping.get(item, item)
                                if isinstance(item, str) and not any(item in declared for declared in stack)
                                else item
                                for item in items
                            ]
                    new_modules[module_name] = copied
                else:
                    new_modules[module_name] = walk(child, stack)
        result["modules"] = new_modules
        return result

    return walk(node, [])


# --- root instance metadata ---------------------------------------------------


_ROOT_MUTABLE_FIELDS = ("params", "description")


def _without_root_mutable(node: Mapping[str, Any]) -> dict[str, Any]:
    """The definition-locked core of a bound instance node."""
    core = copy.deepcopy(dict(node))
    for key in _ROOT_MUTABLE_FIELDS:
        core.pop(key, None)
    return core


def _validate_root_meta(doc: Mapping[str, Any], path: Sequence[str], name: Any,
                        node: Mapping[str, Any]) -> None:
    """Validate the two root-mutable fields of a bound instance.

    Params are checked against the node's own paramDefs with references
    resolved in the direct parent subgraph's scope.  Description is plain
    text.  Any failure becomes :class:`_MetaInvalid` so the PUT is rejected
    instead of silently bypassing parameter validation.
    """
    from . import parameters

    try:
        raw_defs = node.get("paramDefs", {})
        if raw_defs is None:
            raw_defs = {}
        if not isinstance(raw_defs, Mapping):
            raise _MetaInvalid("paramDefs", "paramDefs 必须是对象")
        try:
            defs = parameters.validate_defs(raw_defs)
        except (ValueError, TypeError) as exc:
            raise _MetaInvalid("paramDefs", str(exc)) from exc
        if "params" in node:
            raw_params = node["params"]
            if not isinstance(raw_params, Mapping):
                raise _MetaInvalid("params", "params 必须是对象")
        else:
            raw_params = {}
        try:
            outer = sp.resolved_scope_params(doc, path)
        except sp.SubgraphError as exc:
            raise _MetaInvalid("params", exc.message) from exc
        try:
            parameters.resolve_params(defs, raw_params, outer=outer)
        except (ValueError, TypeError) as exc:
            param_name = getattr(exc, "param", None)
            raise _MetaInvalid("params", str(exc), param_name if isinstance(param_name, str) else None) from exc
        if "description" in node:
            raw_desc = node["description"]
            if raw_desc is None:
                raise _MetaInvalid("description", "description 不能为 null")
            try:
                parameters.validate_description(raw_desc)
            except (ValueError, TypeError) as exc:
                raise _MetaInvalid("description", str(exc)) from exc
    except _MetaInvalid:
        raise



def _rename_binding(old_doc: Mapping[str, Any], new_doc: Mapping[str, Any],
                    binding: Mapping[str, Any], old_node: Mapping[str, Any],
                    new_node: Mapping[str, Any]) -> dict[str, Any]:
    path = _path_list(binding.get("path", []))
    # The root instance may change only its own params/description.  Anything
    # else (paramDefs, variables, modules, nested params/description) belongs
    # to the locked definition core and still trips _Locked below.
    _validate_root_meta(new_doc, path, binding.get("name"), new_node)
    old_core = _without_root_mutable(old_node)
    new_core = _without_root_mutable(new_node)
    if old_core == new_core:
        updated = copy.deepcopy(dict(binding))
        updated["snapshotDigest"] = binding_digest(new_node)
        return updated
    old_uses = _external_uses(old_node)
    new_uses = _external_uses(new_node)
    raw_ports = binding.get("ports")
    if not isinstance(raw_ports, Mapping) or not raw_ports:
        raise _Locked("实例定义内容发生变化，但绑定缺少端口映射，无法识别外层改名")
    new_ports: dict[str, str] = {}
    for port_id, old_var in raw_ports.items():
        if not isinstance(old_var, str):
            raise _Locked(f"端口 {port_id} 的旧变量名无效")
        positions = [location for location, used in old_uses.items() if used == old_var]
        if not positions:
            raise _Locked(f"端口变量 {old_var} 在实例内容中没有真实使用位置")
        names = {new_uses.get(location) for location in positions}
        if len(names) != 1 or None in names:
            raise _Locked(f"端口变量 {old_var} 的全部使用位置未一致改名")
        new_var = next(iter(names))
        if not isinstance(new_var, str) or not new_var.isidentifier():
            raise _Locked(f"端口变量 {old_var} 的新名字不是合法标识符: {new_var!r}")
        new_ports[port_id] = new_var
    if len(set(new_ports.values())) != len(new_ports):
        raise _Locked("改名后多个端口共用同一变量，不是合法外层改名")
    for port_id, old_var in raw_ports.items():
        if not isinstance(old_var, str):
            continue
        new_var = new_ports[port_id]
        old_decl = _resolve_declaration(old_doc, path, old_var)
        new_decl = _resolve_declaration(new_doc, path, new_var)
        if old_decl is None:
            raise _Locked(f"旧端口变量 {old_var} 在旧父作用域不可见")
        if new_decl is None:
            raise _Locked(f"新端口变量 {new_var} 在父作用域不可见")
        old_scope_path, old_scope = old_decl
        new_scope_path, new_scope = new_decl
        if old_scope_path != new_scope_path:
            raise _Locked(
                f"端口变量 {old_var} 的声明作用域发生变化"
                f"（{_scope_label(old_scope_path)} -> {_scope_label(new_scope_path)}），只接受同一层改名"
            )
        if new_var != old_var:
            old_vars = old_scope.get("variables", {})
            new_vars = new_scope.get("variables", {})
            if not isinstance(old_vars, Mapping) or not isinstance(new_vars, Mapping):
                raise _Locked("声明作用域缺少 variables 映射，无法确认同一层改名")
            if old_var in new_vars:
                raise _Locked(f"旧端口变量 {old_var} 在原声明作用域仍然声明，不是同一层改名")
            if new_var in old_vars:
                raise _Locked(f"新端口变量 {new_var} 在原声明作用域已经存在，不是同一层改名")
    mapping = {old_var: new_ports[port_id] for port_id, old_var in raw_ports.items()
               if isinstance(old_var, str)}
    rewritten = _rewrite_node(old_node, mapping)
    if _without_root_mutable(rewritten) != new_core:
        raise _Locked("实例定义内容不是旧节点按端口改名后的等价结果（只允许根级 params/description 变化与合法外层改名）")
    updated = copy.deepcopy(dict(binding))
    updated["ports"] = new_ports
    updated["snapshotDigest"] = binding_digest(new_node)
    return updated


def reconcile_on_put(old_doc: Any, new_doc: Any,
                     bindings: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Reconcile bindings after a successful model PUT; inputs are not mutated."""
    old = _as_doc(old_doc)
    new = _as_doc(new_doc)
    if isinstance(bindings, (str, bytes)) or not isinstance(bindings, Sequence):
        sp.fail(sp.issue("bindings", "type", "bindings 必须是绑定数组"))
    result_bindings: list[dict[str, Any]] = []
    issues: list[dict[str, str]] = []
    for index, binding in enumerate(bindings):
        label = f"bindings[{index}]"
        if not isinstance(binding, Mapping):
            issues.append(sp.issue(label, "binding-locked", "绑定记录必须是对象"))
            continue
        path = binding.get("path")
        name = binding.get("name")
        try:
            segments = _path_list(path)
        except sp.SubgraphError:
            issues.append(sp.issue(label, "binding-locked", "绑定路径无效"))
            continue
        if not isinstance(name, str):
            issues.append(sp.issue(label, "binding-locked", "绑定实例名无效"))
            continue
        old_node = _locate_node(old, segments, name)
        new_node = _locate_node(new, segments, name)
        if new_node is None:
            # Deleted or moved away: drop the binding (and nested ones with it).
            continue
        if old_node is None:
            if binding_digest(new_node) == binding.get("snapshotDigest"):
                result_bindings.append(copy.deepcopy(dict(binding)))
            else:
                issues.append(sp.issue(_module_label(segments, name), "binding-locked",
                                       f"实例 {_module_label(segments, name)} 的绑定无法对照旧模型校验"))
            continue
        if binding_digest(new_node) == binding.get("snapshotDigest"):
            result_bindings.append(copy.deepcopy(dict(binding)))
            continue
        try:
            result_bindings.append(_rename_binding(old, new, binding, old_node, new_node))
        except _MetaInvalid as exc:
            located_field = exc.field
            if getattr(exc, "param", None):
                located_field = f"{located_field}.{exc.param}"
            issues.append(sp.issue(
                f"{_module_label(segments, name)}.{located_field}", "params-invalid",
                f"实例 {_module_label(segments, name)} 的根 {exc.field} 无效: {exc.message}",
            ))
            result_bindings.append(copy.deepcopy(dict(binding)))
        except _Locked as exc:
            issues.append(sp.issue(_module_label(segments, name), "binding-locked",
                                   f"实例 {_module_label(segments, name)} 被锁定: {exc}"))
            result_bindings.append(copy.deepcopy(dict(binding)))
    return {"bindings": result_bindings, "issues": issues}


# --- one-instance external port rebinding ------------------------------------


def _rebind_binding(binding: Any, doc: Mapping[str, Any]) -> dict[str, Any]:
    """Validate and canonicalise the binding that is about to be rebound."""
    if not isinstance(binding, Mapping):
        sp.fail(sp.issue("binding", "index-invalid", "绑定记录必须是对象"))
    try:
        return _validate_binding(binding, doc, "binding")
    except _Reject as exc:
        sp.fail(sp.issue("binding", exc.code, exc.message))


def _rebind_request(ports: Any, order: Mapping[str, Mapping[str, Any]]) -> dict[str, str]:
    """Validate the partial portId -> external variable name mapping."""
    if not isinstance(ports, Mapping):
        sp.fail(sp.issue("ports", "binding-invalid", "ports 必须是 portId 到变量名的映射"))
    if not ports:
        sp.fail(sp.issue("ports", "binding-invalid", "ports 至少需要指定一个端口"))
    requested: dict[str, str] = {}
    issues: list[dict[str, str]] = []
    for port_id, variable in ports.items():
        if not isinstance(port_id, str) or port_id not in order:
            issues.append(sp.issue(f"ports.{port_id}", "binding-invalid",
                                   f"绑定没有端口 {port_id!r}"))
            continue
        if not isinstance(variable, str) or not variable.isidentifier():
            issues.append(sp.issue(f"ports.{port_id}", "binding-invalid",
                                   f"端口 {port_id} 的目标变量名必须是合法标识符: {variable!r}"))
            continue
        requested[port_id] = variable
    if issues:
        sp.fail(issues)
    return requested


def _rebind_shape_compatible(expected: Any, actual: Any) -> bool:
    """Shapes may differ only on symbolic axes; known integers must agree."""
    if expected is None or actual is None:
        return True
    if not isinstance(expected, list) or not isinstance(actual, list):
        return False
    if len(expected) != len(actual):
        return False
    for left, right in zip(expected, actual):
        try:
            first, second = sp.resolve_dim(left), sp.resolve_dim(right)
        except (VariError, TypeError):
            return False
        if first == second:
            continue
        if isinstance(first, int) and isinstance(second, int):
            return False
    return True


def _rebind_private_names(node: Mapping[str, Any],
                          module_path: Sequence[str]) -> list[set[str]]:
    """Private declarations visible at one leaf inside the instance subtree."""
    stack: list[set[str]] = []
    scope: Any = node
    remaining = list(module_path)
    while True:
        variables = scope.get("variables", {}) if isinstance(scope, Mapping) else None
        stack.append(set(variables) if isinstance(variables, Mapping) else set())
        if not remaining:
            return stack
        segment = remaining.pop(0)
        modules = scope.get("modules", {}) if isinstance(scope, Mapping) else None
        child = modules.get(segment) if isinstance(modules, Mapping) else None
        if not isinstance(child, Mapping) or "op" in child:
            return stack
        scope = child


def _rebind_outside_uses(doc: Mapping[str, Any], path: Sequence[str], name: str,
                         variable: str, *, outputs: bool) -> list[dict[str, str]]:
    """External readers/writers of variable outside the instance subtree.

    Reuses the expansion planner's lexical resolution so shadowing declarations
    inside sibling scopes never count as an outside use.
    """
    from . import subgraph_expand as expand

    chain = expand._chain(doc, tuple(path))
    target = expand._visible(chain, variable)
    if target is None:
        return []
    return expand._leaf_uses(doc, target, tuple(path) + (name,), outputs=outputs)


def rebind_instance(doc: Any, binding: Any, ports: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    """Rebind external ports of one bound instance to other visible variables.

    ``ports`` is a partial ``portId -> existing external variable name`` map:
    one or more ports may change while every other port keeps its binding.  The
    instance snapshot is rewritten exactly where its real external uses resolve
    to the old variable, so private or shadowed names inside the subtree are
    never touched.  Neither ``doc`` nor ``binding`` is mutated; the returned
    document and binding are fresh objects and the binding still validates
    against the returned document.
    """
    raw = _as_doc(doc)
    current = _rebind_binding(binding, raw)
    path = _path_list(current.get("path"))
    name = current.get("name")
    if not isinstance(name, str):
        sp.fail(sp.issue("binding", "index-invalid", "绑定实例名无效"))
    located = _locate_scope(raw, path)
    node = _locate_node(raw, path, name)
    if located is None or node is None:
        sp.fail(sp.issue(_module_label(path, name), "index-invalid",
                         f"绑定指向的实例不存在: {_module_label(path, name)}"))
    order = {item["portId"]: item for item in current["portOrder"]}
    requested = _rebind_request(ports, order)
    old_ports = dict(current["ports"])
    final_ports = dict(old_ports)
    final_ports.update(requested)
    issues: list[dict[str, str]] = []

    seen: dict[str, str] = {}
    for port_id, variable in final_ports.items():
        previous = seen.get(variable)
        if previous is not None:
            issues.append(sp.issue(
                f"ports.{port_id}", "duplicate-variable",
                f"端口 {port_id} 与端口 {previous} 共用变量 {variable}"))
        else:
            seen[variable] = port_id

    old_uses = _external_uses(node)
    used_vars, bound_vars = set(old_uses.values()), set(old_ports.values())
    if used_vars != bound_vars:
        missing = sorted(bound_vars - used_vars)
        extra = sorted(used_vars - bound_vars)
        issues.append(sp.issue(
            _module_label(path, name), "binding-invalid",
            f"实例内容的外部使用与端口映射不一致（端口未使用 {missing}，未绑定使用 {extra}）"))

    for port_id, target in requested.items():
        info = order[port_id]
        label = f"ports.{port_id}"
        found = _resolve_declaration(raw, path, target)
        if found is None:
            issues.append(sp.issue(
                label, "binding-target",
                f"端口 {port_id} 的目标变量 {target} 在作用域 {_scope_label(path)} 不可见"))
            continue
        _decl_path, scope = found
        variables = scope.get("variables", {})
        body = variables.get(target) if isinstance(variables, Mapping) else None
        if not isinstance(body, Mapping):
            issues.append(sp.issue(label, "binding-target",
                                   f"端口 {port_id} 的目标变量 {target} 声明无效"))
            continue
        if isinstance(body.get("embedded"), str):
            issues.append(sp.issue(
                label, "embedded-invalid",
                f"端口 {port_id} 的目标变量 {target} 是内嵌变量，不能被外部端口绑定"))
            continue
        dtype = body.get("dtype")
        if not isinstance(dtype, str) or not dtype:
            issues.append(sp.issue(label, "binding-target",
                                   f"端口 {port_id} 的目标变量 {target} 声明缺少 dtype"))
        elif info.get("dtype") != dtype:
            issues.append(sp.issue(
                label, "dtype-mismatch",
                f"端口 {port_id} 的 dtype 是 {info.get('dtype')!r}，"
                f"目标变量 {target} 的 dtype 是 {dtype!r}"))
        shape = body.get("shape")
        if shape is not None and not isinstance(shape, list):
            issues.append(sp.issue(label, "binding-target",
                                   f"端口 {port_id} 的目标变量 {target} 的 shape 必须是数组或 null"))
        elif not _rebind_shape_compatible(info.get("shape"), shape):
            issues.append(sp.issue(
                label, "shape-mismatch",
                f"端口 {port_id} 的 shape {info.get('shape')} 与"
                f"目标变量 {target} 的 shape {shape} 不兼容"))
        if order[port_id].get("direction") == sp.OUTPUT:
            writers = _rebind_outside_uses(raw, path, name, target, outputs=True)
            if writers:
                issues.append(sp.issue(
                    label, "output-not-free",
                    f"端口 {port_id} 改绑到变量 {target}，但实例外仍有写者: "
                    f"{', '.join(item['module'] for item in writers)}"))
        old_var = old_ports[port_id]
        if old_var != target:
            positions = [location for location, used in old_uses.items() if used == old_var]
            if not positions:
                issues.append(sp.issue(
                    label, "binding-invalid",
                    f"端口 {port_id} 的旧变量 {old_var} 在实例内容中没有真实外部使用"))
            for module_path, _kind, _index in positions:
                if any(target in names for names in _rebind_private_names(node, module_path)):
                    issues.append(sp.issue(
                        label, "binding-target",
                        f"端口 {port_id} 改绑到 {target} 会在实例内部被同名私有声明捕获: "
                        f"{'.'.join(module_path)}"))
                    break

    output_vars = {variable for port_id, variable in final_ports.items()
                   if order[port_id].get("direction") == sp.OUTPUT}
    for port_id, target in requested.items():
        if order[port_id].get("direction") != sp.OUTPUT:
            continue
        old_var = old_ports[port_id]
        if old_var == target or old_var in output_vars:
            continue
        readers = _rebind_outside_uses(raw, path, name, old_var, outputs=False)
        if readers:
            issues.append(sp.issue(
                f"ports.{port_id}", "output-still-read",
                f"端口 {port_id} 改绑后旧输出变量 {old_var} 仍被外部读取: "
                f"{', '.join(item['path'] for item in readers)}"))
    if issues:
        sp.fail(issues)

    mapping = {old_ports[port_id]: target for port_id, target in requested.items()
               if old_ports[port_id] != target}
    rewritten = _rewrite_node(node, mapping)
    if set(_external_uses(rewritten).values()) != set(final_ports.values()):
        sp.fail(sp.issue(_module_label(path, name), "binding-invalid",
                         "重绑后的实例外部使用与端口映射不一致"))

    new_doc = copy.deepcopy(dict(raw))
    new_located = _locate_scope(new_doc, path)
    if new_located is None:
        sp.fail(sp.issue(_module_label(path, name), "index-invalid",
                         f"绑定指向的实例作用域不存在: {_module_label(path, name)}"))
    new_parent, _ancestors = new_located
    new_parent["modules"][name] = rewritten
    new_binding = copy.deepcopy(current)
    new_binding["ports"] = {item["portId"]: final_ports[item["portId"]]
                            for item in current["portOrder"]}
    new_binding["snapshotDigest"] = binding_digest(rewritten)
    try:
        validated = _validate_binding(new_binding, new_doc, "binding")
    except _Reject as exc:
        sp.fail(sp.issue("binding", exc.code, exc.message))
    return new_doc, validated


# --- cloning bindings into an edit-copy subtree ------------------------------


def clone_bindings_under(bindings: Sequence[Mapping[str, Any]], new_doc: Any,
                         old_prefix: Sequence[str], new_prefix: Sequence[str], *,
                         rename_ports: Mapping[str, str] | None = None) -> list[dict[str, Any]]:
    """Clone bindings whose path lies in the copied subtree under new_prefix."""
    old_path = _path_list(old_prefix, "old_prefix")
    new_path = _path_list(new_prefix, "new_prefix")
    doc = _as_doc(new_doc)
    if isinstance(bindings, (str, bytes)) or not isinstance(bindings, Sequence):
        sp.fail(sp.issue("bindings", "type", "bindings 必须是绑定数组"))
    if rename_ports is None:
        renames: Mapping[str, str] = {}
    elif isinstance(rename_ports, Mapping):
        renames = rename_ports
    else:
        sp.fail(sp.issue("rename_ports", "type", "rename_ports 必须是映射"))
    used_ids = {b.get("instanceId") for b in bindings if isinstance(b, Mapping)}
    cloned: list[dict[str, Any]] = []
    for index, binding in enumerate(bindings):
        if not isinstance(binding, Mapping):
            sp.fail(sp.issue(f"bindings[{index}]", "type", "绑定记录必须是对象"))
        path = _path_list(binding.get("path", []))
        if len(path) < len(old_path) or path[:len(old_path)] != old_path:
            continue
        target_path = new_path + path[len(old_path):]
        new_binding = copy.deepcopy(dict(binding))
        while True:
            instance_id = "inst_" + secrets.token_hex(6)
            if instance_id not in used_ids:
                break
        used_ids.add(instance_id)
        new_binding["instanceId"] = instance_id
        new_binding["path"] = target_path
        ports = binding.get("ports")
        if isinstance(ports, Mapping):
            new_binding["ports"] = {port_id: renames.get(variable, variable)
                                    for port_id, variable in ports.items()}
        name = binding.get("name")
        node = _locate_node(doc, target_path, name) if isinstance(name, str) else None
        if node is None:
            sp.fail(sp.issue(_module_label(target_path, str(name)), "snapshot-missing",
                             f"克隆目标处找不到子图实例: {_module_label(target_path, str(name))}"))
        new_binding["snapshotDigest"] = binding_digest(node)
        cloned.append(new_binding)
    return cloned


__all__ = [
    "binding_digest", "binding_for", "clone_bindings_under", "index_path",
    "make_binding", "read_index", "rebind_instance", "reconcile_on_put",
    "write_index",
]
