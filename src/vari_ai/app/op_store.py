"""Sidecar storage for web-registered shape ops and the preview/register flow.

Definitions live beside the model in <model>.ops.json and never inside the v2
document, so a model file stays data-only.  Loading happens before the model:
the whole file is validated first and then installed, with no partial
registration on failure.  Registering writes the file atomically (a temporary
file in the same directory and a replace) and installs only after the write
succeeds; an install failure restores the previous bytes.

beta.3 entries may add two optional metadata fields: ``description`` (plain
multi-line text up to 4096 characters) and ``paramDefs`` (parameter
definitions shared with parameterized subgraphs).  Both are validated with
the same rules as the rest of the document before any op is installed, kept on
the ShapeOp, and surfaced by the catalog.  The sidecar version stays 1 and an
entry without metadata is stored exactly as before.
"""

from __future__ import annotations

import contextlib
import copy
import json
from collections.abc import Mapping, Sequence
from pathlib import Path

from .. import parameters
from ..errors import DocumentError
from ..module import registered
from ..shape_ops import (
    ShapeOp,
    ShapeOpError,
    definition_position,
    evaluate_shape_op,
    evaluate_shape_outputs,
    install_shape_op,
    installed_shape_ops,
    parse_shape_input,
    parse_shape_op,
)

OPS_VERSION = 1

_OPS_FIELDS = frozenset({"version", "ops"})
_ENTRY_FIELDS = frozenset({"name", "source", "description", "paramDefs", "ports"})
_MISSING = object()


def ops_path(model_path: Path) -> Path:
    """Return the ops sidecar path for a model: <model> + .ops.json."""
    path = Path(model_path)
    return path.with_name(path.name + ".ops.json")


def _temporary(path: Path) -> Path:
    return path.with_name(path.name + ".tmp")


def _location(path: Path, line: int | None, column: int | None) -> str:
    if line is None:
        return str(path)
    return f"{path}:{line}:{column or 1}"


def _error(path: Path, code: str, message: str, *, line: int | None = None,
           column: int | None = None, suffix: str = "") -> DocumentError:
    location = _location(path, line, column)
    if suffix:
        location = f"{location}:{suffix}"
    return DocumentError(message, [{"path": location, "code": code, "message": message}])


def _summarise(issues: list[dict[str, str]]) -> str:
    if len(issues) == 1:
        return issues[0]["message"]
    detail = "; ".join(issue["message"] for issue in issues)
    return f"算子定义包含 {len(issues)} 个问题: {detail}"


def _raise_issues(issues: list[dict[str, str]]) -> None:
    raise DocumentError(_summarise(issues), issues)


def _same_definition(left: ShapeOp, right: ShapeOp) -> bool:
    """Whether two parsed definitions agree on source, parameters and text."""
    return (
        left.source == right.source
        and getattr(left, "param_defs", {}) == getattr(right, "param_defs", {})
        and getattr(left, "description", "") == getattr(right, "description", "")
        and getattr(left, "ports", None) == getattr(right, "ports", None)
    )


def _metadata_issue(entry_path: str, field: str, message: str) -> dict[str, str]:
    """Locate one bad metadata value at ops[i].<field>."""
    return {
        "path": f"{entry_path}.{field}",
        "code": "param",
        "message": message,
    }


def load_ops(model_path: Path) -> dict[str, ShapeOp]:
    """Load, validate, and install the ops sidecar for a model.

    A missing file is an empty table.  Every entry (source plus optional
    description/paramDefs/ports) is parsed and checked, and conflicts with builtins,
    --import modules, or a previously installed op with another definition are
    collected, before any op is installed.  Re-loading the same definition
    already installed in this process is idempotent.
    """
    path = ops_path(model_path)
    try:
        if not path.exists():
            return {}
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise _error(path, "encoding", f"无法读取算子定义: {exc}") from exc
    except OSError as exc:
        raise _error(path, "io", f"无法读取算子定义: {exc}") from exc
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        message = f"算子定义不是合法 JSON: {exc.msg}"
        location = f"{path}:{exc.lineno}:{exc.colno}"
        raise DocumentError(
            message, [{"path": location, "code": "json", "message": message}]
        ) from None
    except ValueError as exc:
        raise _error(path, "json", f"算子定义不是合法 JSON: {exc}") from None

    if not isinstance(payload, dict):
        raise _error(path, "json", "算子定义顶层必须是对象")
    issues: list[dict[str, str]] = []
    for key in sorted(set(payload) - _OPS_FIELDS):
        issues.append(
            {
                "path": f"{path}:{key}",
                "code": "unknown-field",
                "message": f"算子定义包含未知字段: {key}",
            }
        )
    version = payload.get("version", _MISSING)
    if type(version) is not int or version != OPS_VERSION:
        received = "缺失" if version is _MISSING else repr(version)
        issues.append(
            {
                "path": _location(path, None, None) + ":version",
                "code": "version",
                "message": f"仅支持 ops version {OPS_VERSION}，收到 {received}",
            }
        )
    raw_ops = payload.get("ops", _MISSING)
    if not isinstance(raw_ops, list):
        issues.append(
            {
                "path": f"{path}:ops",
                "code": "json",
                "message": "ops 必须是数组",
            }
        )
        _raise_issues(issues)

    parsed: dict[str, tuple[ShapeOp, int, int]] = {}
    entry_issues: list[dict[str, str]] = []
    for index, raw in enumerate(raw_ops):
        entry_path = f"{path}:ops[{index}]"
        if not isinstance(raw, dict):
            entry_issues.append(
                {
                    "path": entry_path,
                    "code": "json",
                    "message": f"ops[{index}] 必须是对象",
                }
            )
            continue
        unknown = sorted(set(raw) - _ENTRY_FIELDS)
        for key in unknown:
            entry_issues.append(
                {
                    "path": f"{entry_path}.{key}",
                    "code": "unknown-field",
                    "message": f"ops[{index}] 包含未知字段: {key}",
                }
            )
        name = raw.get("name")
        source = raw.get("source")
        if not isinstance(name, str) or not name:
            entry_issues.append(
                {
                    "path": f"{entry_path}.name",
                    "code": "json",
                    "message": f"ops[{index}].name 必须是非空字符串",
                }
            )
            continue
        if not isinstance(source, str):
            entry_issues.append(
                {
                    "path": f"{entry_path}.source",
                    "code": "json",
                    "message": f"ops[{index}].source 必须是字符串",
                }
            )
            continue
        # Metadata is optional, but an explicit null is not a valid value:
        # optional means the key is absent, never null (storage forbids null).
        metadata_ok = True
        if "paramDefs" in raw and raw["paramDefs"] is None:
            entry_issues.append(
                _metadata_issue(
                    entry_path,
                    "paramDefs",
                    f"ops[{index}].paramDefs 不能为 null；请省略该字段或给出对象",
                )
            )
            metadata_ok = False
        if "description" in raw and raw["description"] is None:
            entry_issues.append(
                _metadata_issue(
                    entry_path,
                    "description",
                    f"ops[{index}].description 不能为 null；请省略该字段或给出字符串",
                )
            )
            metadata_ok = False
        if "ports" in raw and raw["ports"] is None:
            entry_issues.append(
                _metadata_issue(
                    entry_path,
                    "ports",
                    f"ops[{index}].ports 不能为 null；请省略该字段（旧模式）或给出端口对象",
                )
            )
            metadata_ok = False
        if not metadata_ok:
            continue
        raw_param_defs = raw.get("paramDefs")
        raw_description = raw.get("description", "")
        try:
            op = parse_shape_op(
                source,
                check_registry=False,
                param_defs=raw_param_defs,
                description=raw_description,
                ports=raw.get("ports"),
            )
        except ShapeOpError as exc:
            if exc.path is not None:
                # Parameter definitions and descriptions report their logical
                # location (paramDefs.width, description) rather than a source
                # line, so keep that path anchored at the ops entry.
                entry_issues.append(
                    {
                        "path": f"{entry_path}.{exc.path}",
                        "code": exc.code,
                        "message": f"算子 {name} 的定义无效: {exc.message}",
                    }
                )
            else:
                entry_issues.append(
                    {
                        "path": _location(path, exc.line, exc.column),
                        "code": exc.code,
                        "message": f"算子 {name} 的定义无效: {exc.message}",
                    }
                )
            continue
        except ValueError as exc:
            # parameters.validate_defs/validate_description raise ValueError;
            # normally parse_shape_op wraps them as ShapeOpError, but keep the
            # sidecar error envelope even if a raw ValueError slips through.
            entry_issues.append(
                {
                    "path": entry_path,
                    "code": "param",
                    "message": f"算子 {name} 的参数定义、说明或端口规则无效: {exc}",
                }
            )
            continue
        line, column = definition_position(source)
        if op.name != name:
            entry_issues.append(
                {
                    "path": _location(path, line, column),
                    "code": "name",
                    "message": f"条目 name {name!r} 与源码函数名 {op.name!r} 不一致",
                }
            )
            continue
        if name in parsed:
            entry_issues.append(
                {
                    "path": _location(path, line, column),
                    "code": "op-exists",
                    "message": f"算子定义重名: {name}",
                }
            )
            continue
        parsed[name] = (op, line, column)

    issues.extend(entry_issues)
    if issues:
        _raise_issues(issues)

    pending: list[tuple[ShapeOp, int, int]] = []
    installed = installed_shape_ops()
    for name in sorted(parsed):
        op, line, column = parsed[name]
        current = installed.get(name)
        existing_class = registered().get(name)
        if current is not None and _same_definition(current, op):
            # Already installed from the same definition in this process.
            continue
        if current is not None or existing_class is not None:
            if current is not None and current.source == op.source:
                if getattr(current, "ports", None) != getattr(op, "ports", None):
                    message = (
                        f"算子 {name} 的端口规则（含参数定义或说明）与已登记版本不一致"
                    )
                else:
                    message = f"算子 {name} 的参数定义或说明与已登记版本不一致"
            else:
                message = f"算子名与已登记模块冲突: {name}"
            issues.append(
                {
                    "path": _location(path, line, column),
                    "code": "op-exists",
                    "message": message,
                }
            )
            continue
        pending.append((op, line, column))
    if issues:
        _raise_issues(issues)

    install_issues: list[dict[str, str]] = []
    for op, line, column in pending:
        try:
            install_shape_op(op)
        except ShapeOpError as exc:
            install_issues.append(
                {
                    "path": _location(
                        path, exc.line or line, exc.column or column
                    ),
                    "code": exc.code,
                    "message": f"无法登记算子 {op.name}: {exc.message}",
                }
            )
    if install_issues:
        _raise_issues(install_issues)
    return {name: parsed[name][0] for name in parsed}


def _params_error_path(
    defs: Mapping[str, object], values: Mapping[str, object], message: str
) -> str:
    """Name the offending parameter in a failed value validation, when known."""
    for name in (*defs.keys(), *values.keys()):
        if isinstance(name, str) and name and name in message:
            return f"params.{name}"
    return "params"


def _validate_instance_params(op: ShapeOp, params: object) -> None:
    """Check optional preview values against the definition without storing them."""
    if not isinstance(params, Mapping):
        raise ShapeOpError("param", "params 必须是对象（参数名到值的映射）", path="params")
    defs = getattr(op, "param_defs", None) or {}
    values = dict(params)
    try:
        resolved = parameters.resolve_params(defs, values, outer=None)
    except ValueError as exc:
        message = str(exc)
        # ParameterError carries the offending parameter name directly; fall
        # back to matching the message for any plain ValueError.
        param = getattr(exc, "param", None)
        path = (
            f"params.{param}"
            if isinstance(param, str) and param
            else _params_error_path(defs, values, message)
        )
        raise ShapeOpError("param", message, path=path) from None
    # A param-driven output count is a port contract even before an instance
    # exists: an explicitly supplied (or defaulted) resolved value must be an
    # integer in 1..64.  Ordinary dimension parameters may still allow 0/65;
    # only the parameter named as the output count is constrained here.
    ports = getattr(op, "ports", None)
    outputs = ports.get("outputs") if isinstance(ports, Mapping) else None
    if isinstance(outputs, Mapping) and outputs.get("mode") == "param":
        name = outputs.get("name")
        if isinstance(name, str):
            if name not in resolved:
                raise ShapeOpError(
                    "param",
                    f"输出数量参数 {name} 未解析出实例值",
                    path=f"params.{name}",
                )
            from ..port_schema import validate_output_param

            try:
                validate_output_param(resolved[name], name=name)
            except ValueError as exc:
                raise ShapeOpError(
                    "param", str(exc), path=f"params.{name}"
                ) from None


def preview_op(
    source: str,
    inputs: Sequence[str],
    param_defs: Mapping[str, object] | None = None,
    description: str = "",
    params: Mapping[str, object] | None = None,
    ports: Mapping[str, object] | None = None,
    output_count: int | None = None,
) -> dict[str, object]:
    """Validate source, parameter definitions and input shapes; return output shape.

    Pure: nothing is written or registered.  ``params`` carries preview instance
    values for ``paramDefs``; references are resolved relative to no outer
    scope here (an operator definition is standalone), defaults are applied by
    the evaluator, and bad, missing, unknown or reference values are rejected.
    The response keeps the pre-beta.3 keys: ``params`` always names the
    positional input shapes, never the parameter values.

    A request with ports returns the new-mode shape: ``outputs`` holds every
    output shape in order while ``output`` stays the first one.
    ``output_count`` is the actual output count for dynamic outputs and must
    match the declaration when supplied for the other modes.  Without ports
    the legacy single-output result is returned exactly as before.
    """
    if output_count is not None and (
        type(output_count) is not int or output_count < 0
    ):
        raise ShapeOpError(
            "param",
            "outputCount 必须是非负整数（严格整数，不含布尔值）",
            path="outputCount",
        )
    op = parse_shape_op(
        source,
        check_registry=True,
        param_defs=param_defs,
        description=description,
        ports=ports,
    )
    new_mode = getattr(op, "ports", None) is not None
    if not new_mode and len(inputs) != len(op.params):
        raise ShapeOpError(
            "arity",
            f"{op.name} 需要 {len(op.params)} 个输入形状"
            f"（{', '.join(op.params)}），收到 {len(inputs)} 个",
            path="输入",
        )
    shapes = []
    for index, text in enumerate(inputs):
        label = f"输入 {index + 1}"
        if not isinstance(text, str):
            raise ShapeOpError("input", f"{label} 的形状必须是字符串", path=label)
        try:
            shapes.append(parse_shape_input(text))
        except ShapeOpError as exc:
            raise ShapeOpError(
                exc.code,
                exc.message,
                line=exc.line,
                column=exc.column,
                path=label,
            ) from None
    if params is not None and not isinstance(params, Mapping):
        raise ShapeOpError("param", "params 必须是对象（参数名到值的映射）", path="params")
    values = None if params is None else dict(params)
    if new_mode:
        outputs = evaluate_shape_outputs(
            op, tuple(shapes), params=values, output_count=output_count
        )
        rendered = [list(shape) for shape in outputs]
        return {
            "name": op.name,
            "params": list(op.params),
            "output": rendered[0],
            "outputs": rendered,
        }
    if output_count is not None and output_count != 1:
        raise ShapeOpError(
            "arity",
            f"旧模式形状算子固定 1 个输出，实际 outputCount 为 {output_count}",
            path="输出",
        )
    output = evaluate_shape_op(op, tuple(shapes), params=values)
    return {
        "name": op.name,
        "params": list(op.params),
        "output": list(output),
    }


def _dump_ops(ops: Mapping[str, ShapeOp]) -> str:
    entries: list[dict[str, object]] = []
    for name in sorted(ops):
        op = ops[name]
        entry: dict[str, object] = {"name": name, "source": op.source}
        description = getattr(op, "description", "") or ""
        if description:
            entry["description"] = description
        param_defs = getattr(op, "param_defs", None) or {}
        if param_defs:
            entry["paramDefs"] = copy.deepcopy(dict(param_defs))
        ports = getattr(op, "ports", None)
        if ports is not None:
            entry["ports"] = copy.deepcopy(dict(ports))
        entries.append(entry)
    payload = {"version": OPS_VERSION, "ops": entries}
    return json.dumps(payload, ensure_ascii=False, indent=2) + "\n"


def _restore(path: Path, old_bytes: bytes | None) -> None:
    """Best-effort rollback of the ops file after a failed install."""
    temporary = _temporary(path)
    try:
        if old_bytes is None:
            with contextlib.suppress(OSError):
                path.unlink()
            return
        temporary.write_bytes(old_bytes)
        temporary.replace(path)
    except OSError:
        with contextlib.suppress(OSError):
            temporary.unlink()


def register_op(
    path: Path,
    existing: Mapping[str, ShapeOp],
    source: str,
    param_defs: Mapping[str, object] | None = None,
    description: str = "",
    params: Mapping[str, object] | None = None,
    ports: Mapping[str, object] | None = None,
) -> ShapeOp:
    """Validate, persist, and install one new shape op.

    ``param_defs``/``description`` become part of the persistent definition and
    are written only when non-empty; ``ports``, when given, is written
    normalized only for new-mode definitions, so old definitions keep their
    canonical shape.  ``params``, when given, are preview instance values: they are
    validated (including defaults and reference resolution) but never written
    into the sidecar.  The caller owns the existing table; it is never mutated
    here.  The file is written atomically before installation, and if
    installation fails the previous file bytes (or absence) are restored.
    """
    path = Path(path)
    op = parse_shape_op(
        source,
        check_registry=True,
        param_defs=param_defs,
        description=description,
        ports=ports,
    )
    if op.name in existing:
        line, column = definition_position(op.source)
        raise ShapeOpError(
            "op-exists", f"算子已存在: {op.name}", line=line, column=column
        )
    if params is not None:
        if not isinstance(params, Mapping):
            raise ShapeOpError("param", "params 必须是对象（参数名到值的映射）", path="params")
        # An empty mapping means "no preview values" and is not an instance,
        # so a definition with required parameters can still be registered;
        # any supplied values are validated as a complete instance.
        if params:
            _validate_instance_params(op, params)
    merged = dict(existing)
    merged[op.name] = op
    text = _dump_ops(merged)
    old_bytes = path.read_bytes() if path.exists() else None
    temporary = _temporary(path)
    try:
        temporary.write_text(text, encoding="utf-8")
        temporary.replace(path)
    except OSError:
        with contextlib.suppress(OSError):
            temporary.unlink()
        raise
    try:
        install_shape_op(op)
    except Exception:
        _restore(path, old_bytes)
        raise
    return op


__all__ = [
    "OPS_VERSION",
    "load_ops",
    "ops_path",
    "preview_op",
    "register_op",
]
