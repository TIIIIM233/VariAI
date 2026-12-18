"""Instance values for embedded subgraph variables.

An embedded declaration is a *local* variable of a reusable subgraph body
whose optional ``embedded`` string is the stable key of the original input
variable (for example ``W``).  Its ``dtype`` and optional explicit ``shape``
are the instance's current value; no tensor data is stored.  The key is an
identifier only: it never resolves through the scope chain and never captures
an outer variable of the same name.

This module works exclusively on raw candidate nodes (``{variables, modules}``
mappings).  It never loads, mutates or inspects a live ``Document`` graph.
"""

from __future__ import annotations

import copy
from collections.abc import Mapping
from typing import Any

from . import subgraph_ports as sp
from .errors import VariError
from .shape import resolve_dim

_VALUES_PATH = "embeddedValues"
_VALUE_FIELDS = ("dtype", "shape")
_UNSAFE_MARKERS = frozenset({"__proto__", "constructor", "prototype"})


def _marker_issue(marker: Any, path: str) -> dict[str, str] | None:
    """Match the native document rule for an embedded stable key."""
    if not isinstance(marker, str) or not marker.isidentifier():
        return sp.issue(path, "embedded", f"embedded 必须是非空合法标识符字符串: {marker!r}")
    if len(marker) > sp.MAX_VARIABLE_NAME:
        return sp.issue(path, "embedded", f"embedded 标识过长（上限 {sp.MAX_VARIABLE_NAME} 字符）: {marker}")
    if marker in _UNSAFE_MARKERS or (marker.startswith("__") and marker.endswith("__")):
        return sp.issue(path, "embedded", f"embedded 不能使用保留名称: {marker!r}")
    return None


def _dtype_issue(dtype: Any, path: str, *, code: str = "embedded-invalid") -> dict[str, str] | None:
    if not isinstance(dtype, str) or not dtype.strip():
        return sp.issue(path, code, "内嵌变量的 dtype 必须是非空字符串")
    if not dtype.isidentifier():
        return sp.issue(path, code, f"内嵌变量的 dtype 必须是合法标识符: {dtype!r}")
    return None


def _shape_issues(raw: Any, path: str, *, code: str = "embedded-invalid") -> list[dict[str, str]]:
    if not isinstance(raw, (list, tuple)):
        return [sp.issue(path, code, "内嵌变量的 shape 必须是数组")]
    issues: list[dict[str, str]] = []
    for index, dim in enumerate(raw):
        try:
            resolve_dim(dim)
        except VariError as exc:
            issues.append(sp.issue(f"{path}[{index}]", code, f"shape 维度无效: {exc.message}"))
        except TypeError as exc:
            issues.append(sp.issue(f"{path}[{index}]", code, f"shape 维度无效: {exc}"))
    return issues


def _canonical_shape(raw: Any) -> list[Any]:
    return [resolve_dim(dim) for dim in raw]


def _value_issues(
    body: Any, path: str, *, code: str = "embedded-invalid"
) -> tuple[dict[str, Any] | None, list[dict[str, str]]]:
    """Validate one ``{dtype, shape?}`` value; collect every located issue."""
    if not isinstance(body, Mapping):
        return None, [sp.issue(path, code, "内嵌变量的值必须是对象")]
    issues: list[dict[str, str]] = []
    for field in sorted(set(body) - set(_VALUE_FIELDS), key=str):
        issues.append(sp.issue(f"{path}.{field}", code, f"内嵌变量的值包含未知字段: {field}"))
    value: dict[str, Any] = {}
    if "dtype" not in body:
        issues.append(sp.issue(f"{path}.dtype", code, "内嵌变量的值缺少 dtype"))
    else:
        dtype_issue = _dtype_issue(body["dtype"], f"{path}.dtype", code=code)
        if dtype_issue is not None:
            issues.append(dtype_issue)
        else:
            value["dtype"] = body["dtype"]
    if "shape" in body:
        shape_issues = _shape_issues(body["shape"], f"{path}.shape", code=code)
        if shape_issues:
            issues.extend(shape_issues)
        else:
            value["shape"] = _canonical_shape(body["shape"])
    return (value if not issues else None), issues


def _declared(node: Any) -> tuple[dict[str, dict[str, Any]], dict[str, str]]:
    """Read the direct layer's embedded declarations; never recurse into modules."""
    if not isinstance(node, Mapping):
        sp.fail(sp.issue("variables", "type", f"子图节点必须是对象，收到 {type(node).__name__}"))
    variables = node.get("variables", {})
    if not isinstance(variables, Mapping):
        sp.fail(sp.issue("variables", "type", "variables 必须是对象"))
    found: dict[str, dict[str, Any]] = {}
    names: dict[str, str] = {}
    problems: list[dict[str, str]] = []
    for name, body in variables.items():
        if not isinstance(body, Mapping) or "embedded" not in body:
            continue
        marker_path = f"variables.{name}.embedded"
        marker = body["embedded"]
        marker_issue = _marker_issue(marker, marker_path)
        if marker_issue is not None:
            problems.append(marker_issue)
            continue
        if marker in found:
            problems.append(sp.issue(
                marker_path, "embedded",
                f"同一层内嵌标识重复: {marker}（已用于变量 {names[marker]}）",
            ))
            continue
        value: dict[str, Any] = {}
        dtype_issue = _dtype_issue(body.get("dtype"), f"variables.{name}.dtype")
        if dtype_issue is not None:
            problems.append(dtype_issue)
        else:
            value["dtype"] = body["dtype"]
        if "shape" in body:
            shape_issues = _shape_issues(body["shape"], f"variables.{name}.shape")
            if shape_issues:
                problems.extend(shape_issues)
            else:
                value["shape"] = _canonical_shape(body["shape"])
        found[marker] = value
        names[marker] = name
    if problems:
        sp.fail(problems)
    return found, names


def embedded_variables(node: Any) -> dict[str, dict[str, Any]]:
    """Return ``{stable key: {dtype, shape?}}`` for a subgraph node's direct layer.

    ``node`` is the subgraph object itself (``{variables, modules}``, or an
    instance node in a document).  Only variables of this layer carrying an
    ``embedded`` marker are returned; nested subgraphs are deliberately not
    visited because their embedded values belong to their own instances.  A
    missing ``shape`` stays missing, meaning the native inference rule applies.
    Invalid markers, duplicate stable keys in one layer and invalid declared
    dtype/shape raise :class:`sp.SubgraphError` with located issues.
    """
    found, _names = _declared(node)
    return copy.deepcopy(found)


def _check_defaults(defaults: Any) -> tuple[dict[str, dict[str, Any]], list[dict[str, str]]]:
    if defaults is None:
        defaults = {}
    if not isinstance(defaults, Mapping):
        return {}, [sp.issue("defaults", "embedded-invalid", "defaults 必须是对象")]
    result: dict[str, dict[str, Any]] = {}
    issues: list[dict[str, str]] = []
    for key, body in defaults.items():
        path = f"defaults.{key}"
        marker_issue = _marker_issue(key, path)
        if marker_issue is not None:
            issues.append(marker_issue)
            continue
        value, body_issues = _value_issues(body, path)
        if body_issues:
            issues.extend(body_issues)
        else:
            assert value is not None
            result[key] = value
    return result, issues


def apply_embedded_values(
    node: Any, values: Any, defaults: Any
) -> None:
    """Apply instance values to embedded declarations of *node* in place.

    ``values`` maps stable keys to either ``{dtype, shape?}`` (a complete
    replacement: an omitted ``shape`` clears any explicit declaration) or
    ``None`` (restore the matching ``defaults`` entry).  Missing keys are
    untouched and only ``dtype`` / ``shape`` are written; ``description``,
    ``embedded`` and every nested subgraph stay as they are.

    Validation is completed for the whole batch before anything is written, so
    an invalid value, an unknown stable key or a declaration mismatch raises
    :class:`sp.SubgraphError` through :func:`sp.fail` and leaves *node*
    byte-for-byte unchanged.  Callers pass a *candidate* copy; this function
    never touches a live document or a loaded graph.
    """
    if not isinstance(node, Mapping):
        sp.fail(sp.issue("variables", "type", f"候选子图节点必须是对象，收到 {type(node).__name__}"))
    found, names = _declared(node)
    defaults_norm, default_issues = _check_defaults(defaults)
    if default_issues:
        sp.fail(default_issues)
    if values is None:
        values = {}
    if not isinstance(values, Mapping):
        sp.fail(sp.issue(_VALUES_PATH, "embedded-invalid", "embeddedValues 必须是对象或 null"))
    issues: list[dict[str, str]] = []
    plan: dict[str, dict[str, Any]] = {}
    for key, raw in values.items():
        key_path = f"{_VALUES_PATH}.{key}"
        if not isinstance(key, str) or key not in defaults_norm:
            issues.append(sp.issue(
                key_path, "embedded-unknown",
                f"不能覆盖未知的内嵌变量标识: {key!r}",
            ))
            continue
        if key not in found:
            issues.append(sp.issue(
                key_path, "embedded-invalid",
                f"候选中找不到内嵌变量 {key} 的声明",
            ))
            continue
        if raw is None:
            plan[key] = defaults_norm[key]
            continue
        value, body_issues = _value_issues(raw, key_path)
        if body_issues:
            issues.extend(body_issues)
        else:
            assert value is not None
            plan[key] = value
    if issues:
        sp.fail(issues)
    for key, value in plan.items():
        declaration = node["variables"][names[key]]
        declaration["dtype"] = value["dtype"]
        if "shape" in value:
            declaration["shape"] = copy.deepcopy(value["shape"])
        else:
            declaration.pop("shape", None)
    return None


__all__ = ["apply_embedded_values", "embedded_variables"]
