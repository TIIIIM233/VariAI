"""Pure planning for instantiating and upgrading versioned subgraphs.

Plans never write files and never mutate their input.  They validate port
bindings, protect external output readers, rewrite a version snapshot into one
isolated subgraph subtree, and finally load the whole candidate document so
wiring, shapes, operators and cycles are checked by the same authority as an
ordinary model load.  Only the returned candidate document is meant to be
adopted by the caller.
"""

from __future__ import annotations

import copy
import hashlib
import inspect
import json
from collections.abc import Mapping, Sequence
from typing import Any

from . import embedded
from . import subgraph_ports as sp
from .document import Document
from .errors import VariError
from .module import registered
from .shape_ops import installed_shape_ops

INPUT, OUTPUT, SNAPSHOT_BODY = sp.INPUT, sp.OUTPUT, sp.SNAPSHOT_BODY
_MISSING = object()
#: Shared "argument was not supplied" sentinel for callers (e.g. the service).
MISSING = _MISSING


def _parameters():
    """Import the parameter semantics kernel lazily."""
    from . import parameters

    return parameters


def _param_issue(exc: Exception, defs: Mapping[str, Any], raw: Any,
                 path: str = "params", code: str = "params-invalid") -> dict[str, str]:
    """Locate a parameter ValueError at ``params.<name>`` when possible."""
    text = str(exc)
    direct = getattr(exc, "param", None)
    if isinstance(direct, str) and direct:
        return sp.issue(f"{path}.{direct}", code, text)
    candidates = []
    if isinstance(raw, Mapping):
        candidates.extend(str(key) for key in raw)
    candidates.extend(str(key) for key in defs)
    for key in candidates:
        if key and key in text:
            return sp.issue(f"{path}.{key}", code, text)
    return sp.issue(path, code, text)


def _instance_param_issues(defs: Mapping[str, Any], raw: Any, outer: Mapping[str, Any], *,
                            path: str = "params") -> list[dict[str, str]]:
    """Validate one explicit instance value mapping, reporting every mismatch.

    Unknown keys, missing required values and bad literal/reference values are
    each reported at ``<path>.<name>`` so an upgrade preview can show all
    incompatible overrides at once (not merely the first one).
    """
    issues: list[dict[str, str]] = []
    if not isinstance(raw, Mapping):
        return [sp.issue(path, "params-invalid", "params 必须是对象")]
    for key in raw:
        if not isinstance(key, str):
            issues.append(sp.issue(path, "params-invalid", f"参数名必须是字符串: {key!r}"))
        elif key not in defs:
            issues.append(sp.issue(f"{path}.{key}", "params-invalid", f"未知参数: {key}"))
    for name, definition in defs.items():
        if name in raw:
            try:
                _parameters().resolve_params(
                    {name: definition}, {name: raw[name]}, outer=outer
                )
            except (ValueError, TypeError) as exc:
                issues.append(_param_issue(exc, {name: definition}, raw, path=path))
        elif isinstance(definition, Mapping) and "default" not in definition:
            issues.append(sp.issue(
                f"{path}.{name}", "params-invalid", f"参数 {name}: 缺少必填参数值",
            ))
    return issues


# --- scope helpers ----------------------------------------------------------


def _as_doc(doc: Any) -> Mapping[str, Any]:
    """Accept a loaded Document or a raw document mapping without copying."""
    if isinstance(doc, Mapping):
        return doc
    if hasattr(doc, "dump") and callable(doc.dump):
        return json.loads(doc.dump())
    sp.fail(sp.issue("doc", "type", f"doc 必须是 Document 或文档映射，收到 {type(doc).__name__}"))


def _check_path(path: Any) -> tuple[str, ...]:
    if isinstance(path, (str, bytes)) or not isinstance(path, Sequence):
        sp.fail(sp.issue("scope_path", "type", "scope_path 必须是作用域路径数组"))
    segments: list[str] = []
    for segment in path:
        if not isinstance(segment, str):
            sp.fail(sp.issue("scope_path", "type", "scope_path 的元素必须是字符串"))
        segments.append(segment)
    return tuple(segments)


def _locate(raw: Mapping[str, Any], path: tuple[str, ...]) -> Mapping[str, Any]:
    node: Mapping[str, Any] = raw
    seen: list[str] = []
    for segment in path:
        seen.append(segment)
        modules = node.get("modules") if isinstance(node, Mapping) else None
        if not isinstance(modules, Mapping) or segment not in modules:
            sp.fail(sp.issue(f"modules.{segment}", "scope-missing", f"找不到作用域: {'.'.join(seen)}"))
        child = modules[segment]
        if not isinstance(child, Mapping) or "op" in child:
            sp.fail(sp.issue(f"modules.{segment}", "scope-missing", f"节点不是子图作用域: {segment}"))
        node = child
    return node


def _chain(raw: Mapping[str, Any], path: tuple[str, ...]):
    """Return [(path_tuple, scope), ...] from the root to the target scope."""
    chain = [(tuple(), raw)]
    node: Any = raw
    seen: tuple[str, ...] = ()
    for segment in path:
        node = node["modules"][segment]
        seen = seen + (segment,)
        chain.append((seen, node))
    return chain


def _visible(chain, variable: Any):
    """Resolve a variable from the target scope outward; None when invisible."""
    for path, scope in reversed(chain):
        variables = scope.get("variables", {}) if isinstance(scope, Mapping) else None
        if isinstance(variables, Mapping) and variable in variables:
            return (path, variable)
    return None


def _module_path(path: tuple[str, ...]) -> str:
    return "modules." + ".modules.".join(path) if path else ""


def _fmt_scope(path: tuple[str, ...]) -> str:
    return "根作用域" if not path else ".".join(path)


def _leaf_uses(raw, target_decl, excluded, *, outputs: bool):
    """Leaf inputs/outputs outside the excluded subtree that resolve to target.

    Each entry is {"path": <use JSON path>, "module": <leaf node JSON path>}.
    Resolution walks the lexical declaration chain, so a private declaration in
    a sibling scope shadows an outer variable of the same name.
    """
    found: list[dict[str, str]] = []

    def resolve(stack, name):
        for scope_path, names in reversed(stack):
            if name in names:
                return (scope_path, name)
        return None

    def walk(scope, path, stack):
        if not isinstance(scope, Mapping):
            return
        variables = scope.get("variables", {})
        stack = stack + [(path, set(variables) if isinstance(variables, Mapping) else set())]
        modules = scope.get("modules", {})
        if not isinstance(modules, Mapping):
            return
        for name in sorted(modules):
            node = modules[name]
            node_path = path + (name,)
            if excluded is not None and node_path[: len(excluded)] == excluded:
                continue
            label = _module_path(node_path)
            if isinstance(node, Mapping) and "op" in node:
                key = "outputs" if outputs else "inputs"
                ports = node.get(key, [])
                if isinstance(ports, list):
                    for index, port_name in enumerate(ports):
                        if isinstance(port_name, str) and resolve(stack, port_name) == target_decl:
                            found.append({"path": f"{label}.{key}[{index}]", "module": label})
            elif isinstance(node, Mapping):
                walk(node, node_path, stack)

    walk(raw, (), [])
    return found


def _internalize_moved_outputs(raw, candidate, canonical, path, active):
    """Drop reused-output declarations moved down by normalization, or block splits.

    Readers resolving to the same old declaration outside its new owning scope
    block the plan.  Otherwise only the old detached copy is dropped: the
    normalized declaration already carries its metadata, and shadowing
    declarations are separate identities that must stay untouched.
    """
    old_chain, new_chain = _chain(raw, path), _chain(canonical, path)
    issues = []
    for entry in active:
        binding = entry.get("binding")
        if entry.get("direction") != OUTPUT or binding is None or binding.get("create", False):
            continue
        variable = binding["name"]
        old, new = _visible(old_chain, variable), _visible(new_chain, variable)
        if old is None or new is None:
            continue
        old_path, new_path = old[0], new[0]
        if new_path == old_path or new_path[: len(old_path)] != old_path:
            continue
        readers = _leaf_uses(candidate, old, new_path, outputs=False)
        if readers:
            reader_text = ", ".join(item["path"] for item in readers)
            issues.append(sp.issue(
                f"bindings.{entry['portId']}", "output-scope-split",
                f"输出 {variable} 将成为 {_fmt_scope(new_path)} 的局部变量，"
                f"{_fmt_scope(old_path)} 中的以下读取位置将无法读取该输出：{reader_text}。"
                "请在共同父作用域插入，或为输出使用独立变量。",
            ))
        else:
            variables = _locate(canonical, old_path).get("variables")
            if isinstance(variables, dict):
                variables.pop(variable, None)
    return issues


# --- operator fingerprints, ops and dependencies ----------------------------


def _hash_source(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.replace("\r\n", "\n").encode("utf-8")).hexdigest()


def op_fingerprint(name: Any) -> str | None:
    """Fingerprint a registered operator, or None when it is not registered.

    Shape operators carry a source plus an optional parameter schema
    (``param_defs``, ``description`` and, for dynamic-port definitions,
    ``ports``).  A schema-less, port-less operator keeps the historical
    ``sha256(source)`` fingerprint, so unchanged beta.2 snapshots behave
    exactly as before.  Once an operator has a schema, the fingerprint hashes
    the canonical ``{source, paramDefs, description}`` triple; a new ports
    mode adds ``ports`` to that payload without ever adding ``ports: null``
    to the legacy triple.  Changing only help text, a parameter definition or
    the port declaration is a real mismatch.
    """
    if not isinstance(name, str) or not name:
        return None
    shape_op = installed_shape_ops().get(name)
    if shape_op is not None:
        source = shape_op.source
        param_defs = getattr(shape_op, "param_defs", None) or {}
        description = getattr(shape_op, "description", "") or ""
        ports = getattr(shape_op, "ports", None)
        if not param_defs and not description and ports is None:
            return _hash_source(source)
        payload = {
            "source": source.replace("\r\n", "\n"),
            "paramDefs": param_defs,
            "description": description,
        }
        if ports is not None:
            payload["ports"] = ports
        canonical = sp.canonical_json(payload)
        return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    cls = registered().get(name)
    if cls is None:
        return None
    module = getattr(cls, "__module__", "")
    qualname = getattr(cls, "__qualname__", getattr(cls, "__name__", ""))
    if module.startswith("vari_ai."):
        return f"module:{module}.{qualname}"
    schema_defs = getattr(cls, "param_defs", None) or {}
    schema_desc = getattr(cls, "description", "") or ""
    try:
        source_fp = _hash_source(inspect.getsource(cls))
    except (OSError, TypeError):
        return f"module:{module}.{qualname}"
    if not schema_defs and not schema_desc:
        return source_fp
    payload = {
        "source": inspect.getsource(cls).replace("\r\n", "\n"),
        "paramDefs": schema_defs,
        "description": schema_desc,
    }
    canonical = sp.canonical_json(payload)
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _leaf_ops(snapshot):
    if not isinstance(snapshot, Mapping):
        sp.fail(sp.issue("snapshot", "type", "快照必须是对象"))
    found: list[tuple[Any, str]] = []

    def walk(scope, prefix):
        if not isinstance(scope, Mapping):
            return
        modules = scope.get("modules", {})
        if not isinstance(modules, Mapping):
            return
        for name in sorted(modules, key=str):
            node = modules[name]
            location = f"{prefix}modules.{name}"
            if not isinstance(node, Mapping):
                continue
            if "op" in node:
                found.append((node["op"], location))
            else:
                walk(node, location + ".")

    walk(snapshot, "")
    return found


def collect_ops(snapshot) -> list[dict[str, Any]]:
    """Sorted leaf-op fingerprints for a snapshot; unknown ops raise unknown-op."""
    found = _leaf_ops(snapshot)
    issues: list[dict[str, str]] = []
    first_path: dict[str, str] = {}
    for name, location in found:
        if not isinstance(name, str) or not name:
            issues.append(sp.issue(f"{location}.op", "unknown-op", f"算子名必须是非空字符串，收到 {name!r}"))
            continue
        first_path.setdefault(name, location)
    ops: list[dict[str, Any]] = []
    for name in sorted(first_path):
        fingerprint = op_fingerprint(name)
        if fingerprint is None:
            issues.append(sp.issue(f"{first_path[name]}.op", "unknown-op", f"算子 {name} 未登记，无法计算指纹（使用位置 {first_path[name]}）"))
        else:
            ops.append({"name": name, "fingerprint": fingerprint})
    if issues:
        sp.fail(issues)
    return ops


def check_ops(version_record, module_name, module_id) -> list[dict[str, str]]:
    """Check a version's op list against the operators registered right now."""
    if not isinstance(version_record, Mapping):
        return [sp.issue("ops", "type", "版本记录必须是对象")]
    version = version_record.get("version")
    label = module_name or "组合模块"
    ident = f"（{module_id}）" if module_id else ""
    ops = version_record.get("ops", [])
    if not isinstance(ops, list):
        return [sp.issue("ops", "op-missing", f"模块 {label}{ident} v{version} 缺少 ops 清单")]
    issues: list[dict[str, str]] = []
    for index, entry in enumerate(ops):
        if not isinstance(entry, Mapping) or not isinstance(entry.get("name"), str):
            issues.append(sp.issue(f"ops[{index}]", "op-missing", f"模块 {label}{ident} v{version} 的 ops[{index}] 无效"))
            continue
        name = entry["name"]
        expected = entry.get("fingerprint")
        actual = op_fingerprint(name)
        if actual is None:
            issues.append(sp.issue(f"ops.{name}", "op-missing", f"模块 {label}{ident} v{version} 缺少算子 {name}：期望指纹 {expected}，当前进程未登记该算子"))
        elif expected != actual:
            issues.append(sp.issue(f"ops.{name}", "op-mismatch", f"模块 {label}{ident} v{version} 的算子 {name} 指纹不符：期望 {expected}，实际 {actual}"))
    return issues


def collect_dependencies(bindings, instance_scope_path) -> list[dict[str, Any]]:
    """Sorted, deduplicated dependencies of every binding inside one subtree."""
    scope = _check_path(instance_scope_path)
    if isinstance(bindings, (str, bytes)) or not isinstance(bindings, Sequence):
        sp.fail(sp.issue("bindings", "type", "bindings 必须是绑定数组"))
    issues: list[dict[str, str]] = []
    by_key: dict[tuple[str, int], str] = {}
    for index, binding in enumerate(bindings):
        if not isinstance(binding, Mapping):
            issues.append(sp.issue(f"bindings[{index}]", "type", "绑定必须是对象"))
            continue
        path = binding.get("path")
        if isinstance(path, (str, bytes)) or not isinstance(path, Sequence):
            issues.append(sp.issue(f"bindings[{index}].path", "type", "绑定 path 必须是路径数组"))
            continue
        segments = tuple(path)
        if len(segments) < len(scope) or segments[: len(scope)] != scope:
            continue
        module_id, version, digest = binding.get("moduleId"), binding.get("version"), binding.get("definitionDigest")
        if not isinstance(module_id, str) or not isinstance(version, int) or isinstance(version, bool) or not isinstance(digest, str):
            issues.append(sp.issue(f"bindings[{index}]", "dependency-invalid", f"作用域 {_fmt_scope(scope)} 内的绑定缺少 moduleId/version/definitionDigest"))
            continue
        key = (module_id, version)
        if key in by_key and by_key[key] != digest:
            issues.append(sp.issue(f"bindings[{index}]", "dependency-conflict", f"依赖 {module_id} v{version} 有两个不同的定义指纹: {by_key[key]} 与 {digest}"))
            continue
        by_key.setdefault(key, digest)
    if issues:
        sp.fail(issues)
    dependencies = [{"moduleId": mid, "version": ver, "definitionDigest": digest} for (mid, ver), digest in sorted(by_key.items())]
    if len(dependencies) > sp.MAX_DEPENDENCIES:
        sp.fail(sp.issue("dependencies", "limit-dependencies", f"依赖数量 {len(dependencies)} 超过上限 {sp.MAX_DEPENDENCIES}"))
    return dependencies


def default_instance_name(doc, scope_path, module_name) -> str:
    """Suggest a fresh, valid instance node name for a module display name."""
    raw = _as_doc(doc)
    scope = _locate(raw, _check_path(scope_path))
    modules = scope.get("modules", {})
    existing = set(modules) if isinstance(modules, Mapping) else set()
    text = module_name if isinstance(module_name, str) else ""
    base = "".join(ch if ("A" <= ch <= "Z" or "a" <= ch <= "z" or "0" <= ch <= "9" or ch == "_") else "_" for ch in text).strip("_")
    if not base:
        base = "module"
    if base[0].isdigit():
        base = "m_" + base
    candidate, counter = base, 2
    while candidate in existing:
        candidate, counter = f"{base}_{counter}", counter + 1
    return candidate


# --- external readers / writers ---------------------------------------------


def external_readers(doc, scope_path, instance_name, variable) -> list[dict[str, str]]:
    """Leaf-input readers outside the instance subtree that resolve to variable."""
    raw = _as_doc(doc)
    path = _check_path(scope_path)
    _locate(raw, path)
    target = _visible(_chain(raw, path), variable)
    if target is None:
        return []
    return _leaf_uses(raw, target, path + (instance_name,), outputs=False)


def _writers_outside(raw, path, instance_name, variable, chain=None):
    target = _visible(chain or _chain(raw, path), variable)
    if target is None:
        return []
    return _leaf_uses(raw, target, path + (instance_name,), outputs=True)


# --- reserved names and snapshot rewriting ----------------------------------


def _collect_reserved(raw: Mapping[str, Any], excluded: tuple[str, ...] | None) -> set[str]:
    """Names a private rewrite must not capture: outside declarations/ports."""
    reserved: set[str] = set()

    def walk(scope, path):
        if not isinstance(scope, Mapping):
            return
        variables = scope.get("variables", {})
        if isinstance(variables, Mapping):
            reserved.update(name for name in variables if isinstance(name, str))
        modules = scope.get("modules", {})
        if not isinstance(modules, Mapping):
            return
        for mod_name, node in modules.items():
            node_path = path + (mod_name,)
            if excluded is not None and node_path[: len(excluded)] == excluded:
                continue
            if not isinstance(node, Mapping):
                continue
            if "op" in node:
                for key in ("inputs", "outputs"):
                    ports = node.get(key, [])
                    if isinstance(ports, list):
                        reserved.update(item for item in ports if isinstance(item, str))
            else:
                walk(node, node_path)

    walk(raw, ())
    return reserved


def _rewrite_scope(scope, instance_name, placeholder_to_var, reserved) -> dict[str, Any]:
    """Rename every private declaration and resolve all leaf ports by scope."""
    used = set(reserved)

    def resolve(name, stack, where):
        for mapping in reversed(stack):
            if name in mapping:
                return mapping[name]
        if name in placeholder_to_var:
            return placeholder_to_var[name]
        sp.fail(sp.issue(f"{where}.{name}", "wire", f"快照引用了未声明且未绑定的变量: {name}"))

    def walk(current, stack):
        variables = current.get("variables", {})
        if not isinstance(variables, Mapping):
            variables = {}
        own: dict[str, str] = {}
        new_vars: dict[str, Any] = {}
        for old_name in sorted(variables):
            base = f"{instance_name}__{old_name}"
            candidate, counter = base, 2
            while candidate in used:
                candidate, counter = f"{base}_{counter}", counter + 1
            used.add(candidate)
            own[old_name] = candidate
            new_vars[candidate] = copy.deepcopy(variables[old_name])
        next_stack = stack + [own]
        modules = current.get("modules", {})
        if not isinstance(modules, Mapping):
            modules = {}
        new_modules: dict[str, Any] = {}
        for mod_name in sorted(modules):
            node = modules[mod_name]
            if isinstance(node, Mapping) and "op" in node:
                copied = copy.deepcopy(node)
                for key in ("inputs", "outputs"):
                    ports = node.get(key, [])
                    if isinstance(ports, list):
                        copied[key] = [resolve(item, next_stack, f"modules.{mod_name}.{key}") if isinstance(item, str) else item for item in ports]
                new_modules[mod_name] = copied
            elif isinstance(node, Mapping):
                new_modules[mod_name] = walk(node, next_stack)
            else:
                new_modules[mod_name] = copy.deepcopy(node)
        rebuilt: dict[str, Any] = {"variables": new_vars, "modules": new_modules}
        for key in ("description", "paramDefs", "params"):
            if key in current:
                rebuilt[key] = copy.deepcopy(current[key])
        return rebuilt

    return walk(scope, [])


# --- limits and binding normalization ---------------------------------------


def _check_limits(candidate, instance_label, label, version) -> list[dict[str, str]]:
    issues: list[dict[str, str]] = []
    nodes, max_depth, deepest = 0, 0, ""

    def walk(scope, path, depth):
        nonlocal nodes, max_depth, deepest
        if not isinstance(scope, Mapping):
            return
        modules = scope.get("modules", {})
        if not isinstance(modules, Mapping):
            return
        for mod_name, node in modules.items():
            if not isinstance(node, Mapping):
                continue
            nodes += 1
            node_path = path + (mod_name,)
            if "op" in node:
                continue
            if depth + 1 > max_depth:
                max_depth, deepest = depth + 1, _module_path(node_path)
            walk(node, node_path, depth + 1)

    walk(candidate, (), 0)
    prefix = f"模块 {label} v{version} 展开后"
    if max_depth > sp.MAX_DEPTH:
        issues.append(sp.issue(deepest or instance_label, "limit-depth", f"{prefix}子图嵌套深度 {max_depth} 超过上限 {sp.MAX_DEPTH}"))
    if nodes > sp.MAX_NODES:
        issues.append(sp.issue(instance_label or "modules", "limit-nodes", f"{prefix}节点数 {nodes} 超过上限 {sp.MAX_NODES}"))
    return issues


def _normalize_binding(spec, direction, port, path, issues, label, version):
    if not isinstance(spec, Mapping):
        issues.append(sp.issue(path, "binding-invalid", f"模块 {label} v{version} 的端口 {port.get('name')} 的绑定必须是对象"))
        return None
    unknown = sorted(set(spec) - ({"name"} if direction == INPUT else {"name", "create", "declareShape"}), key=str)
    if unknown:
        issues.append(sp.issue(f"{path}.{unknown[0]}", "binding-invalid", f"模块 {label} v{version} 的端口 {port.get('name')} 的绑定包含未知字段: {unknown[0]}"))
        return None
    name = spec.get("name")
    if not isinstance(name, str) or not name.isidentifier():
        issues.append(sp.issue(f"{path}.name", "binding-invalid", f"模块 {label} v{version} 的端口 {port.get('name')} 的绑定变量名必须是合法标识符: {name!r}"))
        return None
    if direction == INPUT:
        return {"name": name}
    create, declare = spec.get("create", False), spec.get("declareShape", False)
    if type(create) is not bool:
        issues.append(sp.issue(f"{path}.create", "binding-invalid", f"模块 {label} v{version} 的端口 {port.get('name')} 的 create 必须是布尔值"))
        return None
    if type(declare) is not bool:
        issues.append(sp.issue(f"{path}.declareShape", "binding-invalid", f"模块 {label} v{version} 的端口 {port.get('name')} 的 declareShape 必须是布尔值"))
        return None
    return {"name": name, "create": create, "declareShape": declare}


def _removed_port_binding_message(label, version, key, direction, old_port, target_ports):
    """Explain an old removed portId without echoing removed ids as targets."""
    old_direction = "输入" if direction == INPUT else "输出"
    old_name = old_port.get("name")
    text = (
        f"模块 {label} v{version} 没有端口 {key!r}：这是旧版本已移除的{old_direction}端口 {old_name}；"
        "请按目标版本 portId 重新绑定，不要回传 preview.ports 中 status=removed 的旧 portId"
    )
    same_name = [(d, p) for d, p in target_ports if p.get("name") == old_name]
    if not same_name:
        return text + "（目标版本没有同名端口，请从 ports 中 status 为 kept/new 的端口选择）"
    targets = "、".join(
        f"{'输入' if d == INPUT else '输出'}端口 {old_name}（{p['portId']}）" for d, p in same_name
    )
    if all(d != direction for d, _port in same_name):
        return text + f"（目标版本端口：{targets}，已改向）"
    return text + f"（目标版本端口：{targets}）"


# --- planning ---------------------------------------------------------------


def _embedded_issue_prefix(exc, prefix):
    """Re-locate embedded issues under the candidate instance path."""
    located = []
    for item in exc.issues:
        path = item.get("path", "")
        located.append(sp.issue(
            f"{prefix}{path}" if path else prefix.rstrip("."),
            item.get("code", "embedded-invalid"),
            item.get("message", ""),
        ))
    return located


def _embedded_actual_names(node):
    """Stable key -> actual local variable name for one instance layer."""
    names: dict[str, str] = {}
    variables = node.get("variables", {}) if isinstance(node, Mapping) else None
    if not isinstance(variables, Mapping):
        return names
    for variable_name, body in variables.items():
        if isinstance(body, Mapping) and isinstance(body.get("embedded"), str):
            names.setdefault(body["embedded"], variable_name)
    return names


def plan_insert(doc, scope_path, name, version_record, bindings, *, module_name=None,
                params: Any = _MISSING, description: Any = _MISSING,
                embedded_values: Any = None):
    """Plan inserting a fresh instance of a version; never mutates anything.

    ``params`` holds explicit instance values only (literals or references to
    the direct parent subgraph's declared params); omitted means no overrides,
    so declared defaults apply without ever being written into the node.
    ``description`` optionally overrides the definition's description.
    ``embedded_values`` maps embedded stable keys to ``{dtype, shape?}``
    replacements or ``None`` (restore that version's default); omitted keys
    and an omitted/``None`` mapping keep the published defaults.
    """
    return _plan(doc, scope_path, name, version_record, bindings, upgrade=False,
                 current_binding=None, current_version_record=None, module_name=module_name,
                 insert_params=params, insert_description=description,
                 insert_embedded_values=embedded_values)


def plan_upgrade(doc, scope_path, name, current_binding, current_version_record,
                 target_version_record, bindings, *, module_name=None):
    """Plan replacing one bound instance with a newer version of its module.

    The instance's explicit root params are preserved when the target
    parameter definitions still accept them; otherwise the plan carries
    located ``params-invalid`` issues and cannot be applied.  An instance
    description is preserved when customised, otherwise it follows the
    definition's new description.
    """
    return _plan(doc, scope_path, name, target_version_record, bindings, upgrade=True,
                 current_binding=current_binding, current_version_record=current_version_record,
                 module_name=module_name)


def _plan(doc, scope_path, name, version_record, bindings, *, upgrade, current_binding,
          current_version_record, module_name, insert_params: Any = _MISSING,
          insert_description: Any = _MISSING, insert_embedded_values: Any = None):
    issues: list[dict[str, str]] = []
    changes: dict[str, Any] = {"added": [], "removed": [], "renamed": [], "reordered": False, "outputImpacts": []}
    ports: list[dict[str, Any]] = []
    binding_ports: dict[str, str] = {}
    new_variables: list[str] = []
    meta_params: dict[str, Any] | None = None
    meta_description: str = ""
    meta_defs: dict[str, Any] = {}
    meta_embedded: dict[str, dict[str, Any]] = {}

    def result(document=None):
        return {"ok": not issues and document is not None, "issues": issues, "doc": document,
                "ports": ports, "binding_ports": binding_ports, "new_variables": new_variables,
                "changes": changes,
                "params": copy.deepcopy(meta_params) if meta_params else {},
                "description": meta_description,
                "paramDefs": copy.deepcopy(meta_defs),
                "embeddedVariables": copy.deepcopy(meta_embedded)}

    try:
        raw = _as_doc(doc)
        path = _check_path(scope_path)
        target_scope = _locate(raw, path)
    except sp.SubgraphError as exc:
        issues.extend(exc.issues)
        return result()

    if not isinstance(version_record, Mapping):
        issues.append(sp.issue("version", "type", "版本记录必须是对象"))
        return result()
    version, snapshot, interface = version_record.get("version"), version_record.get("snapshot"), version_record.get("interface")
    module_id = (current_binding.get("moduleId") or "") if upgrade and isinstance(current_binding, Mapping) else ""
    module_id = module_id or version_record.get("moduleId") or ""
    label = module_name or "组合模块"
    if upgrade and isinstance(current_binding, Mapping) and not module_name:
        label = current_binding.get("moduleName") or label
    if not isinstance(snapshot, Mapping) or not isinstance(interface, Mapping):
        issues.append(sp.issue("version", "type", f"模块 {label} v{version} 的版本记录缺少 snapshot/interface"))
        return result()
    modules_meta = snapshot.get("modules")
    target_body = modules_meta.get(SNAPSHOT_BODY) if isinstance(modules_meta, Mapping) else None
    if not isinstance(target_body, Mapping):
        issues.append(sp.issue(f"modules.{name}", "version", f"模块 {label} v{version} 的快照缺少 body 作用域"))
        return result()
    raw_defs = target_body.get("paramDefs", {}) if "paramDefs" in target_body else {}
    if raw_defs is None:
        raw_defs = {}
    if not isinstance(raw_defs, Mapping):
        issues.append(sp.issue(f"modules.{name}.paramDefs", "param-defs", "paramDefs 必须是对象"))
    else:
        try:
            meta_defs = dict(_parameters().validate_defs(raw_defs))
        except (ValueError, TypeError) as exc:
            issues.append(sp.issue(f"modules.{name}.paramDefs", "param-defs", f"paramDefs 无效: {exc}"))
            meta_defs = {}

    target_embedded: dict[str, dict[str, Any]] | None = None
    try:
        target_embedded = embedded.embedded_variables(target_body)
    except sp.SubgraphError as exc:
        issues.extend(_embedded_issue_prefix(exc, f"modules.{name}."))
    if target_embedded is not None:
        meta_embedded = copy.deepcopy(target_embedded)

    current_interface: Mapping[str, Any] = {"inputs": [], "outputs": []}
    if upgrade:
        if not isinstance(current_binding, Mapping) or not isinstance(current_version_record, Mapping):
            issues.append(sp.issue("version", "type", "升级需要当前绑定与当前版本记录"))
            return result()
        if isinstance(current_version_record.get("interface"), Mapping):
            current_interface = current_version_record["interface"]
        current_version = current_version_record.get("version")
        if (isinstance(current_version, int) and not isinstance(current_version, bool)
                and isinstance(version, int) and not isinstance(version, bool) and version <= current_version):
            issues.append(sp.issue("version", "upgrade-target", f"模块 {label} 的目标版本 v{version} 不高于当前版本 v{current_version}"))

    target_ports: list[tuple[str, Mapping[str, Any]]] = []
    for list_key, direction in (("inputs", INPUT), ("outputs", OUTPUT)):
        raw_ports = interface.get(list_key, [])
        if not isinstance(raw_ports, list):
            issues.append(sp.issue(f"interface.{list_key}", "type", "接口端口必须是数组"))
            continue
        for index, port in enumerate(raw_ports):
            if not isinstance(port, Mapping) or not isinstance(port.get("portId"), str):
                issues.append(sp.issue(f"interface.{list_key}[{index}]", "type", "端口缺少 portId"))
                continue
            target_ports.append((direction, port))
    target_by_id = {port["portId"]: (direction, port) for direction, port in target_ports}
    issues.extend(check_ops(version_record, label, module_id))

    modules = target_scope.get("modules", {}) if isinstance(target_scope, Mapping) else None
    if not isinstance(modules, Mapping):
        modules = {}
    if not isinstance(name, str) or not name.isidentifier():
        issues.append(sp.issue(f"modules.{name}", "name-invalid", f"实例名必须是合法标识符: {name!r}"))
    elif not upgrade and name in modules:
        issues.append(sp.issue(f"modules.{name}", "name-exists", f"作用域 {_fmt_scope(path)} 已存在节点 {name}"))
    elif upgrade and (not isinstance(modules.get(name), Mapping) or "op" in modules[name]):
        issues.append(sp.issue(f"modules.{name}", "instance-not-found", f"模块 {label} 的实例 {name} 不在作用域 {_fmt_scope(path)}"))

    # --- instance metadata: params / description -----------------------------
    try:
        outer = sp.resolved_scope_params(raw, path)
    except sp.SubgraphError as exc:
        issues.extend(exc.issues)
        outer = {}
    if not upgrade:
        raw_desc = target_body.get("description")
        meta_description = raw_desc if isinstance(raw_desc, str) else ""
        if insert_description is not _MISSING:
            try:
                meta_description = _parameters().validate_description(insert_description)
            except (ValueError, TypeError) as exc:
                issues.append(sp.issue("description", "description-invalid", f"description 无效: {exc}"))
        raw_instance_params = {} if insert_params is _MISSING else insert_params
        param_issues = _instance_param_issues(meta_defs, raw_instance_params, outer)
        if param_issues:
            issues.extend(param_issues)
        else:
            meta_params = copy.deepcopy(dict(raw_instance_params)) if raw_instance_params else None
        if target_embedded is not None:
            draft = copy.deepcopy(target_body)
            try:
                embedded.apply_embedded_values(
                    draft,
                    {} if insert_embedded_values is None else insert_embedded_values,
                    target_embedded,
                )
            except sp.SubgraphError as exc:
                issues.extend(exc.issues)
            else:
                meta_embedded = embedded.embedded_variables(draft)
    else:
        old_node = modules.get(name)
        if isinstance(old_node, Mapping) and "op" not in old_node:
            old_params = old_node.get("params", {}) if "params" in old_node else {}
            if not isinstance(old_params, Mapping):
                issues.append(sp.issue(f"modules.{name}.params", "params-invalid", "实例 params 必须是对象"))
            else:
                upgrade_issues = _instance_param_issues(
                    meta_defs, old_params, outer, path=f"modules.{name}.params"
                )
                if upgrade_issues:
                    for located in upgrade_issues:
                        located["message"] = (
                            f"模块 {label} v{version} 无法保留实例参数覆盖（{located['message']}）；"
                            "请先修改或移除不兼容的实例参数，或放弃升级"
                        )
                    issues.extend(upgrade_issues)
                else:
                    meta_params = copy.deepcopy(dict(old_params)) if old_params else None
        old_def_desc: str | None = None
        if isinstance(current_version_record, Mapping):
            cur_snap = current_version_record.get("snapshot")
            cur_mods = cur_snap.get("modules") if isinstance(cur_snap, Mapping) else None
            cur_body = cur_mods.get(SNAPSHOT_BODY) if isinstance(cur_mods, Mapping) else None
            if (isinstance(cur_body, Mapping) and isinstance(cur_body.get("description"), str)
                    and cur_body.get("description")):
                old_def_desc = cur_body["description"]
        old_desc: str | None = None
        if (isinstance(old_node, Mapping) and isinstance(old_node.get("description"), str)
                and old_node.get("description")):
            old_desc = old_node["description"]
        raw_new_desc = target_body.get("description")
        new_def_desc = raw_new_desc if isinstance(raw_new_desc, str) and raw_new_desc else None
        if old_desc == old_def_desc:
            meta_description = new_def_desc or ""
        else:
            meta_description = old_desc or ""

        if target_embedded is not None:
            old_defaults: dict[str, dict[str, Any]] = {}
            old_body = None
            cur_snap = current_version_record.get("snapshot")
            cur_mods = cur_snap.get("modules") if isinstance(cur_snap, Mapping) else None
            if isinstance(cur_mods, Mapping):
                candidate_body = cur_mods.get(SNAPSHOT_BODY)
                if isinstance(candidate_body, Mapping):
                    old_body = candidate_body
            if old_body is not None:
                try:
                    old_defaults = embedded.embedded_variables(old_body)
                except sp.SubgraphError as exc:
                    issues.extend(_embedded_issue_prefix(exc, f"modules.{name}."))
            current_values: dict[str, dict[str, Any]] = {}
            if isinstance(old_node, Mapping):
                try:
                    current_values = embedded.embedded_variables(old_node)
                except sp.SubgraphError as exc:
                    issues.extend(_embedded_issue_prefix(exc, f"modules.{name}."))
            actual_names = _embedded_actual_names(old_node)
            overrides: dict[str, dict[str, Any]] = {}
            embedded_diff: list[dict[str, Any]] = []
            for key in sorted(set(old_defaults) | set(current_values) | set(target_embedded)):
                old_value = old_defaults.get(key)
                cur_value = current_values.get(key)
                new_default = target_embedded.get(key)
                if key in target_embedded:
                    if cur_value is not None and old_value != cur_value:
                        status, overridden = "override-kept", True
                        overrides[key] = copy.deepcopy(cur_value)
                        effective = cur_value
                    else:
                        overridden = False
                        effective = copy.deepcopy(new_default)
                        if key not in old_defaults and cur_value is None:
                            status = "added"
                        elif old_value != new_default:
                            status = "default-changed"
                        else:
                            status = "unchanged"
                    embedded_diff.append({
                        "key": key, "status": status, "overridden": overridden,
                        "from": copy.deepcopy(old_value) if old_value is not None else None,
                        "to": copy.deepcopy(effective),
                        "default": copy.deepcopy(new_default),
                    })
                    continue
                overridden = cur_value is not None and old_value != cur_value
                if overridden:
                    actual = actual_names.get(key, key)
                    issues.append(sp.issue(
                        f"modules.{name}.variables.{actual}.embedded", "embedded-incompatible",
                        f"模块 {label} v{version} 不再内嵌变量 {key}，实例 {name} 对它的覆盖"
                        "与旧默认不同，无法保留；请先恢复默认或调整实例后再升级",
                    ))
                embedded_diff.append({
                    "key": key, "status": "removed", "overridden": overridden,
                    "from": copy.deepcopy(old_value) if old_value is not None else None,
                    "to": copy.deepcopy(cur_value) if overridden else None,
                    "default": None,
                })
            if embedded_diff:
                changes["embedded"] = embedded_diff
            draft = copy.deepcopy(target_body)
            try:
                embedded.apply_embedded_values(draft, overrides, target_embedded)
            except sp.SubgraphError as exc:
                issues.extend(exc.issues)
            else:
                meta_embedded = embedded.embedded_variables(draft)

    if bindings is None:
        bindings = {}
    if not isinstance(bindings, Mapping):
        issues.append(sp.issue("bindings", "type", "bindings 必须是映射"))
        bindings = {}
    old_ports_by_id: dict[str, tuple[str, Mapping[str, Any]]] = {}
    old_order: list[tuple[str, Mapping[str, Any]]] = []
    old_binding_ports: Mapping[str, Any] = {}
    if upgrade and isinstance(current_binding, Mapping):
        for list_key, direction in (("inputs", INPUT), ("outputs", OUTPUT)):
            raw_old = current_interface.get(list_key, [])
            for port in raw_old if isinstance(raw_old, list) else []:
                if isinstance(port, Mapping) and isinstance(port.get("portId"), str):
                    old_ports_by_id.setdefault(port["portId"], (direction, port))
                    old_order.append((direction, port))
        if isinstance(current_binding.get("ports"), Mapping):
            old_binding_ports = current_binding["ports"]

    for key in bindings:
        if not isinstance(key, str) or key not in target_by_id:
            old = old_ports_by_id.get(key)
            message = (
                f"模块 {label} v{version} 没有端口 {key!r}" if old is None
                else _removed_port_binding_message(label, version, key, old[0], old[1], target_ports)
            )
            issues.append(sp.issue(f"bindings.{key}", "binding-invalid", message))

    for direction, port in target_ports:
        port_id, explicit = port["portId"], port["portId"] in bindings
        old = old_ports_by_id.get(port_id) if upgrade else None
        same = old is not None and old[0] == direction
        old_name = old[1].get("name") if same else None
        old_var = old_binding_ports.get(port_id) if same and upgrade else None
        norm = None
        if explicit:
            norm = _normalize_binding(bindings[port_id], direction, port, f"bindings.{port_id}", issues, label, version)
        elif same and upgrade:
            if isinstance(old_var, str):
                norm = {"name": old_var} if direction == INPUT else {"name": old_var, "create": False, "declareShape": False}
            else:
                issues.append(sp.issue(f"bindings.{port_id}", "rebind-required",
                                       f"模块 {label} v{version} 的端口 {port.get('name')}（{port_id}）缺少旧绑定，需要手工重绑"))
        elif upgrade:
            issues.append(sp.issue(f"bindings.{port_id}", "rebind-required",
                                   f"模块 {label} v{version} 的{'新增' if old is None else '改向'}端口 {port.get('name')}（{port_id}）需要手工重绑"))
        else:
            issues.append(sp.issue(f"bindings.{port_id}", "binding-missing",
                                   f"模块 {label} v{version} 的端口 {port.get('name')}（{port_id}）缺少绑定"))
        kept_binding = bool(same and isinstance(old_var, str) and norm is not None and norm["name"] == old_var)
        ports.append({"portId": port_id, "direction": direction, "name": port.get("name"),
                      "oldName": old_name, "oldPortId": port_id if same else None,
                      "status": "kept" if same else "new", "binding": norm,
                      "needsBinding": norm is None, "keptBinding": kept_binding})

    if upgrade:
        common = set(target_by_id)
        for direction, old_port in old_order:
            if old_port["portId"] not in common:
                pid = old_port["portId"]
                ports.append({"portId": pid, "direction": direction, "name": old_port.get("name"),
                              "oldName": old_port.get("name"), "oldPortId": pid, "status": "removed",
                              "binding": None, "needsBinding": False, "keptBinding": False})

    active = [entry for entry in ports if entry["status"] != "removed"]
    binding_ports = {e["portId"]: e["binding"]["name"] for e in active if e["binding"] is not None}
    new_variables = [e["binding"]["name"] for e in active if e["direction"] == OUTPUT and e["binding"] is not None
                     and e["binding"].get("create", False)]

    # Pairwise distinct port variables, and an occupied output target is not free.
    seen_vars: dict[str, dict[str, Any]] = {}
    var_counts: dict[str, int] = {}
    for entry in active:
        if entry["binding"] is None:
            continue
        var = entry["binding"]["name"]
        var_counts[var] = var_counts.get(var, 0) + 1
        if var in seen_vars:
            previous = seen_vars[var]
            issues.append(sp.issue(f"bindings.{entry['portId']}", "duplicate-variable",
                                   f"模块 {label} v{version} 的端口 {entry['name']}（{entry['portId']}）与端口 {previous['name']}（{previous['portId']}）共用变量 {var}"))
        else:
            seen_vars[var] = entry
    for entry in active:
        if (entry["direction"] == OUTPUT and entry["binding"] is not None and not entry["binding"].get("create", False)
                and var_counts.get(entry["binding"]["name"], 0) > 1
                and not any(i["path"] == f"bindings.{entry['portId']}" and i["code"] == "output-not-free" for i in issues)):
            issues.append(sp.issue(f"bindings.{entry['portId']}", "output-not-free",
                                   f"模块 {label} v{version} 的输出端口 {entry['name']}（{entry['portId']}）的目标变量 {entry['binding']['name']} 已被其它端口占用"))

    chain = _chain(raw, path)
    port_by_id = {port_id: port for port_id, (_direction, port) in target_by_id.items()}
    for entry in active:
        norm = entry["binding"]
        if norm is None:
            continue
        var, pid = norm["name"], entry["portId"]
        port = port_by_id.get(pid, {})
        if entry["direction"] == INPUT:
            if _visible(chain, var) is None:
                issues.append(sp.issue(f"bindings.{pid}", "binding-target",
                                       f"模块 {label} v{version} 的输入端口 {entry['name']}（{pid}）绑定变量 {var} 在作用域 {_fmt_scope(path)} 不可见"))
            continue
        if norm.get("create", False):
            if _visible(chain, var) is not None:
                issues.append(sp.issue(f"bindings.{pid}", "output-name-exists",
                                       f"模块 {label} v{version} 的输出端口 {entry['name']}（{pid}）要新建变量 {var}，但该变量在作用域 {_fmt_scope(path)} 已可见"))
            if norm.get("declareShape", False) and port.get("shape") is None:
                issues.append(sp.issue(f"bindings.{pid}.declareShape", "binding-invalid",
                                       f"模块 {label} v{version} 的输出端口 {entry['name']}（{pid}）未记录显式 shape，不能 declareShape"))
            continue
        if _visible(chain, var) is None:
            issues.append(sp.issue(f"bindings.{pid}", "binding-target",
                                   f"模块 {label} v{version} 的输出端口 {entry['name']}（{pid}）绑定变量 {var} 在作用域 {_fmt_scope(path)} 不可见"))
            continue
        writers = _writers_outside(raw, path, name, var, chain)
        if writers:
            issues.append(sp.issue(f"bindings.{pid}", "output-not-free",
                                   f"模块 {label} v{version} 的输出端口 {entry['name']}（{pid}）绑定变量 {var}，但实例外仍有写者: {', '.join(w['module'] for w in writers)}"))

    try:
        diff = sp.diff_interfaces(current_interface if upgrade else {"inputs": [], "outputs": []}, interface)
    except sp.SubgraphError as exc:
        issues.extend(exc.issues)
        diff = {"added": [], "removed": [], "renamed": [], "reordered": False}
    changes.update({key: diff[key] for key in ("added", "removed", "renamed", "reordered")})

    if upgrade:
        new_out_vars: dict[str, str] = {}
        kept_same: set[str] = set()
        for entry in active:
            if entry["direction"] != OUTPUT or entry["binding"] is None:
                continue
            var = entry["binding"]["name"]
            new_out_vars.setdefault(var, entry["portId"])
            if entry["status"] == "kept" and old_binding_ports.get(entry["portId"]) == var:
                kept_same.add(var)
        impacts: list[dict[str, Any]] = []
        for direction, old_port in old_order:
            old_var = old_binding_ports.get(old_port["portId"])
            if direction != OUTPUT or not isinstance(old_var, str) or old_var in kept_same:
                continue
            replacement = new_out_vars.get(old_var)
            readers = external_readers(raw, path, name, old_var)
            impacts.append({"portId": old_port["portId"], "name": old_port.get("name"),
                            "variable": old_var, "readers": readers, "replacement": replacement})
            if replacement is None and readers:
                reader_text = ", ".join(item["path"] for item in readers)
                issues.append(sp.issue(f"bindings.{old_port['portId']}", "output-still-read",
                                       f"模块 {label} v{version} 升级会移除或改绑输出端口 {old_port.get('name')}（{old_port['portId']}），变量 {old_var} 仍被外部读取: {reader_text}；请把新输出绑回 {old_var} 或先断开读取方"))
        changes["outputImpacts"] = impacts

    if issues:
        return result()

    # Build the candidate only when validation is clean.
    try:
        candidate = copy.deepcopy(raw)
        target = _locate(candidate, path)
        reserved = _collect_reserved(candidate, (path + (name,)) if upgrade else None)
        placeholder_to_var: dict[str, str] = {}
        by_id = {entry["portId"]: entry for entry in active}
        for _direction, port in target_ports:
            placeholder = port.get("placeholder")
            if isinstance(placeholder, str):
                reserved.add(placeholder)
                if by_id[port["portId"]]["binding"] is not None:
                    placeholder_to_var[placeholder] = by_id[port["portId"]]["binding"]["name"]
        reserved.update(binding_ports.values())
        body = target_body
        new_node = _rewrite_scope(body, name, placeholder_to_var, reserved)
        if target_embedded is not None:
            embedded.apply_embedded_values(new_node, meta_embedded, target_embedded)
        if meta_params is not None:
            new_node["params"] = copy.deepcopy(meta_params)
        else:
            new_node.pop("params", None)
        if meta_description:
            new_node["description"] = meta_description
        else:
            new_node.pop("description", None)
        target_variables = target.get("variables")
        if not isinstance(target_variables, dict):
            target_variables = target["variables"] = {}
        for entry in active:
            if entry["direction"] != OUTPUT or entry["binding"] is None or not entry["binding"].get("create", False):
                continue
            port = port_by_id[entry["portId"]]
            declaration: dict[str, Any] = {"dtype": port.get("dtype")}
            if entry["binding"].get("declareShape", False):
                declaration["shape"] = copy.deepcopy(port.get("shape"))
            target_variables[entry["binding"]["name"]] = declaration
        target_modules = target.get("modules")
        if not isinstance(target_modules, dict):
            target_modules = target["modules"] = {}
        target_modules[name] = new_node
        limit_issues = _check_limits(candidate, _module_path(path + (name,)), label, version)
        if limit_issues:
            issues.extend(limit_issues)
            return result()
        loaded = Document.load(json.dumps(candidate, ensure_ascii=False))
        canonical = json.loads(loaded.dump())
        scope_issues = _internalize_moved_outputs(raw, candidate, canonical, path, active)
        if scope_issues:
            issues.extend(scope_issues)
            return result()
        return result(canonical)
    except sp.SubgraphError as exc:
        issues.extend(exc.issues)
        return result()
    except VariError as exc:
        located = getattr(exc, "issues", None)
        if located:
            issues.extend(dict(item) for item in located)
        else:
            issues.append(sp.issue("", getattr(exc, "code", "document"), str(exc)))
        return result()
    except (TypeError, ValueError, RecursionError) as exc:
        issues.append(sp.issue("", "document", f"展开后的文档无法加载: {exc}"))
        return result()


__all__ = ["check_ops", "collect_dependencies", "collect_ops", "default_instance_name",
           "external_readers", "op_fingerprint", "plan_insert", "plan_upgrade"]
