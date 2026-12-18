"""Controlled editing of embedded variables on a bound subgraph instance.

Publishing chooses which inputs become embedded; inserting a bound instance
gives them values.  This module is the one narrow exception that lets an
already-bound instance change those values later.  It reuses the existing
token, binding identity, ancestor-lock and adoption rules from
:mod:`subgraph_service`: the candidate is always a private parsed copy and
the live document, bindings and files change only after the whole candidate
loads and the token still matches.  Plain PUT never reaches this path.
"""

from __future__ import annotations

import copy
import json
import re
from collections.abc import Mapping
from typing import Any

from .. import embedded as embedded_values
from .. import subgraph_index as sidx
from .. import subgraph_ports as sp
from ..document import Document
from ..errors import VariError
from ..graph import BaseGraph

_MISSING = object()
_INSTANCE_ID_RE = re.compile(r"^inst_[0-9a-f]{12}$")
_PREVIEW_FIELDS = frozenset({"path", "name", "instanceId", "embeddedValues"})
_APPLY_FIELDS = _PREVIEW_FIELDS | {"expected"}


# --- shared helpers (also used by the insert preview in subgraph_service) ---


def find_instance_node(doc: Any, path: list[str], name: str) -> Any:
    """Return the subgraph instance node at `path / name`, or None."""
    scope = doc
    if not isinstance(scope, Mapping):
        return None
    for segment in path:
        modules = scope.get("modules")
        if not isinstance(modules, Mapping) or segment not in modules:
            return None
        scope = modules[segment]
        if not isinstance(scope, Mapping) or "op" in scope:
            return None
    modules = scope.get("modules")
    if not isinstance(modules, Mapping):
        return None
    node = modules.get(name)
    if not isinstance(node, Mapping) or "op" in node:
        return None
    return node


def embedded_names(node: Any) -> dict[str, str]:
    """Map each stable embedded key of one layer to its actual variable name."""
    names: dict[str, str] = {}
    if not isinstance(node, Mapping):
        return names
    variables = node.get("variables")
    if not isinstance(variables, Mapping):
        return names
    for actual, body in variables.items():
        if isinstance(body, Mapping) and isinstance(body.get("embedded"), str):
            names.setdefault(body["embedded"], actual)
    return names


def _shape_payloads(document: Document) -> tuple[dict[str, list[Any]],
                                                 dict[str, dict[str, list[Any]]]]:
    """Native root shapes and per-scope shape tables for a loaded candidate."""
    shapes = {name: list(shape) for name, shape in document.shapes().items()}
    table: dict[str, dict[str, list[Any]]] = {}

    def walk(graph: Any, key: str, inherited: dict[str, Any]) -> None:
        visible = dict(inherited)
        variables = [*graph.variables.values(),
                     *getattr(graph, "detached", {}).values()]
        for variable in variables:
            visible[variable.name] = variable
        table[key] = {
            name: list(variable.shape)
            for name, variable in visible.items()
            if variable.declared is not None or variable.shape
        }
        for name, node in graph.modules.items():
            if isinstance(node, BaseGraph):
                walk(node, f"{key}/{name}" if key else name, visible)

    walk(document.graph, "", {})
    return shapes, table


def candidate_shapes(doc: Any) -> tuple[dict[str, list[Any]],
                                        dict[str, dict[str, list[Any]]]]:
    """Shape tables for an already-planned candidate document (preview only)."""
    if not isinstance(doc, Mapping):
        return {}, {}
    try:
        document = Document.load(json.dumps(doc, ensure_ascii=False))
    except Exception:
        return {}, {}
    return _shape_payloads(document)


# --- request / binding checks -----------------------------------------------


def _service():
    # Imported lazily: subgraph_service imports this module for embedded_preview.
    from . import subgraph_service
    return subgraph_service


def _issues_from(exc: BaseException) -> list[dict[str, str]]:
    issues = getattr(exc, "issues", None)
    if issues:
        return [dict(item) for item in issues]
    return [sp.issue("", getattr(exc, "code", "document"), str(exc))]


def _validate_request(body: Any, *, apply: bool) -> tuple[list[str], str]:
    """Strict shape check for the dedicated embedded endpoints.

    Only the documented top-level fields are accepted.  Value contents are
    validated by :func:`vari_ai.embedded.apply_embedded_values` so previews
    report located ``errors`` instead of crashing; everything about the
    request envelope itself is rejected with a located ``SubgraphError``.
    """
    if not isinstance(body, Mapping):
        sp.fail(sp.issue("", "type", "请求体必须是 JSON 对象"))
    allowed = _APPLY_FIELDS if apply else _PREVIEW_FIELDS
    for key in sorted(set(body) - allowed, key=str):
        sp.fail(sp.issue(str(key), "unknown-field", f"请求包含未知字段: {key}"))
    if "path" not in body:
        sp.fail(sp.issue("path", "missing", "缺少 path（父作用域数组）"))
    raw_path = body["path"]
    if (isinstance(raw_path, (str, bytes)) or not isinstance(raw_path, list)
            or any(not isinstance(segment, str) for segment in raw_path)):
        sp.fail(sp.issue("path", "type", "path 必须是字符串数组"))
    if any(not segment for segment in raw_path):
        sp.fail(sp.issue("path", "path", "path 的作用域段不能为空"))
    if "name" not in body:
        sp.fail(sp.issue("name", "missing", "缺少 name（实例名）"))
    name = body["name"]
    if not isinstance(name, str) or not name.isidentifier():
        sp.fail(sp.issue("name", "name", f"实例名必须是合法标识符: {name!r}"))
    if "instanceId" not in body:
        sp.fail(sp.issue("instanceId", "missing", "缺少 instanceId"))
    instance_id = body["instanceId"]
    if not isinstance(instance_id, str) or not _INSTANCE_ID_RE.match(instance_id):
        sp.fail(sp.issue("instanceId", "instance-id",
                         f"instanceId 必须形如 inst_<12hex>: {instance_id!r}"))
    if "embeddedValues" in body:
        values = body["embeddedValues"]
        if values is not None and not isinstance(values, Mapping):
            sp.fail(sp.issue("embeddedValues", "embedded-invalid",
                             "embeddedValues 必须是对象"))
        if isinstance(values, Mapping) and any(
                not isinstance(key, str) for key in values):
            sp.fail(sp.issue("embeddedValues", "embedded-invalid",
                             "embeddedValues 的键必须是字符串"))
    return list(raw_path), name


def _binding_for_edit(state, path: list[str], name: str,
                      instance_id: str) -> dict[str, Any]:
    """The one binding the caller identified; embedded edits require one."""
    svc = _service()
    binding = sidx.binding_for(state.bindings, path, name)
    if binding is None:
        sp.fail(sp.issue(
            f"modules.{name}", "instance-not-found",
            f"找不到已绑定的组合模块实例 {name!r}；内嵌变量只能通过绑定实例编辑",
        ))
    if instance_id != binding.get("instanceId"):
        sp.fail(sp.issue("instanceId", "stale-binding", "实例标识已变化，请重新操作"))
    # Ancestor lock: no edit inside another bound instance.  The operating
    # instance itself is excluded, so an outer instance stays editable.
    svc._check_not_locked(state, tuple(path) + (name,),
                          exclude_instance_id=binding.get("instanceId"))
    return binding


# --- defaults from the pinned version --------------------------------------


def _version_embedded_variables(version_record: Any) -> dict[str, dict[str, Any]] | None:
    """Embedded defaults of one version snapshot, or None when unreadable."""
    if not isinstance(version_record, Mapping):
        return None
    snapshot = version_record.get("snapshot")
    modules = snapshot.get("modules") if isinstance(snapshot, Mapping) else None
    body = modules.get(sp.SNAPSHOT_BODY) if isinstance(modules, Mapping) else None
    if not isinstance(body, Mapping):
        return None
    try:
        return embedded_values.embedded_variables(body)
    except sp.SubgraphError:
        return None


def _defaults_for(state, binding: Mapping[str, Any]):
    """Could the pinned library version supply reset defaults?

    Returns ``(defaults, None)`` on success or ``(None, exc)`` when the
    library / source version is missing.  Explicit replacement values do not
    need the library; only ``null`` reset does (checked by the caller).
    """
    svc = _service()
    try:
        library = svc._load_library(state)
        _module, current, _target = svc._recover_versions(
            state, library, binding, binding.get("version"))
    except sp.SubgraphError as exc:
        return None, exc
    defaults = _version_embedded_variables(current)
    if defaults is None:
        return None, sp.SubgraphError(
            "无法从图库版本快照读取内嵌变量默认值",
            [sp.issue("snapshot", "source-missing",
                      "无法从图库版本快照读取内嵌变量默认值")],
        )
    return defaults, None


# --- planning (pure: only reads state; candidate is a private copy) -----------


def _plan(state, path: list[str], name: str, instance_id: str, body: Mapping[str, Any],
          *, token: Mapping[str, Any] | None = None):
    binding = _binding_for_edit(state, path, name, instance_id)
    if token is not None and (
            token.get("instanceId") != binding.get("instanceId")
            or token.get("version") != binding.get("version")
            or token.get("definitionDigest") != binding.get("definitionDigest")):
        sp.fail(sp.issue("expected", "stale-preview",
                         "实例绑定已变化，请重新预览后再应用"))

    defaults, _default_error = _defaults_for(state, binding)
    # json.loads() already produced a private tree, so it is the candidate
    # itself; nothing here can reach the live graph or the state text.
    candidate_doc = json.loads(state.text)
    if find_instance_node(candidate_doc, path, name) is None:
        sp.fail(sp.issue(f"modules.{name}", "instance-not-found",
                         f"找不到实例节点 {name}"))
    candidate_node = find_instance_node(candidate_doc, path, name)

    issues: list[dict[str, str]] = []
    try:
        current = embedded_values.embedded_variables(candidate_node)
    except sp.SubgraphError as exc:
        current = {}
        issues.extend(exc.issues)

    values = body.get("embeddedValues", _MISSING)
    if values is _MISSING:
        values = None

    if not issues:
        if defaults is None:
            # The library is only needed to interpret null (restore default).
            if isinstance(values, Mapping) and any(
                    value is None for value in values.values()):
                bad = next(key for key, value in values.items() if value is None)
                issues.append(sp.issue(
                    f"embeddedValues.{bad}", "source-missing",
                    "图库中找不到该实例的来源版本，无法恢复内嵌变量默认值",
                ))
            elif values is not None:
                try:
                    embedded_values.apply_embedded_values(
                        candidate_node, values, current)
                except sp.SubgraphError as exc:
                    issues.extend(exc.issues)
        else:
            try:
                embedded_values.apply_embedded_values(
                    candidate_node, values, defaults)
            except sp.SubgraphError as exc:
                issues.extend(exc.issues)

    document = None
    if not issues:
        try:
            document = Document.load(json.dumps(candidate_doc, ensure_ascii=False))
        except VariError as exc:
            issues.extend(_issues_from(exc))
        except (TypeError, ValueError, RecursionError) as exc:
            issues.append(sp.issue("", "document",
                                   f"修改后的文档无法加载: {exc}"))
        else:
            candidate_doc = json.loads(document.dump())
            candidate_node = find_instance_node(candidate_doc, path, name)

    # Report the values the request would leave in effect (even when a native
    # conflict blocked the apply), so the editor can show them next to errors.
    try:
        effective = embedded_values.embedded_variables(candidate_node)
    except sp.SubgraphError:
        effective = copy.deepcopy(current)
    names = embedded_names(candidate_node)
    if document is not None:
        shapes, scope_shapes = _shape_payloads(document)
    else:
        shapes, scope_shapes = {}, {}

    return {
        "ok": not issues and document is not None,
        "issues": issues,
        "binding": binding,
        "path": path,
        "name": name,
        "document": document,
        "candidate": candidate_doc,
        "node": candidate_node,
        "embeddedVariables": effective,
        "embeddedNames": names,
        "shapes": shapes,
        "scope_shapes": scope_shapes,
    }


# --- protocol service -------------------------------------------------------


def embedded_preview(state, body):
    """Preview embedded-value edits for a bound instance without adopting them."""
    svc = _service()
    path, name = _validate_request(body, apply=False)
    plan = _plan(state, path, name, body["instanceId"], body)
    binding = plan["binding"]
    token = {
        "kind": "embedded",
        **svc._baselines(state),
        "instanceId": binding.get("instanceId"),
        "version": binding.get("version"),
        "definitionDigest": binding.get("definitionDigest"),
        "requestDigest": svc._digest_body(body),
    }
    preview = {
        "path": plan["path"],
        "name": plan["name"],
        "instanceId": binding.get("instanceId"),
        "module": {
            "moduleId": binding.get("moduleId"),
            "name": binding.get("moduleName"),
            "version": binding.get("version"),
        },
        "canApply": plan["ok"],
        "errors": plan["issues"],
        "token": token,
        "embeddedVariables": plan["embeddedVariables"],
        "embeddedNames": plan["embeddedNames"],
        "shapes": plan["shapes"],
        "scope_shapes": plan["scope_shapes"],
    }
    return {"ok": True, "preview": preview}


def embedded(state, body):
    """Apply embedded-value edits after the preview token still matches.

    Only this instance's node and its binding snapshot digest change in memory;
    the model and index files stay untouched until the normal save flow runs.
    """
    svc = _service()
    path, name = _validate_request(body, apply=True)
    token = svc._verify_token(state, body, "embedded")
    plan = _plan(state, path, name, body["instanceId"], body, token=token)
    if not plan["ok"]:
        sp.fail(plan["issues"])

    binding = plan["binding"]
    document = plan["document"]
    node = plan["node"]
    new_bindings: list[dict[str, Any]] = []
    for existing in state.bindings:
        if existing.get("instanceId") == binding.get("instanceId"):
            updated = copy.deepcopy(existing)
            updated["snapshotDigest"] = sidx.binding_digest(node)
            new_bindings.append(updated)
        else:
            new_bindings.append(existing)

    model_changed = document.dump() != state.text
    state._adopt_document(document, new_bindings)
    payload = state.payload()
    payload["applied"] = {
        "kind": "embedded",
        "path": list(path),
        "name": name,
        "instanceId": binding.get("instanceId"),
        "moduleId": binding.get("moduleId"),
        "version": binding.get("version"),
        "toVersion": binding.get("version"),
        "definitionDigest": binding.get("definitionDigest"),
        "modelChanged": model_changed,
        "embeddedVariables": plan["embeddedVariables"],
        "embeddedNames": plan["embeddedNames"],
    }
    return payload


__all__ = [
    "candidate_shapes", "embedded", "embedded_names", "embedded_preview",
    "find_instance_node",
]