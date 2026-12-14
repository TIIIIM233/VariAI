"""Sidecar storage for web-registered shape ops and the preview/register flow.

Definitions live beside the model in <model>.ops.json and never inside the v2
document, so a model file stays data-only.  Loading happens before the model:
the whole file is validated first and then installed, with no partial
registration on failure.  Registering writes the file atomically (a temporary
file in the same directory and a replace) and installs only after the write
succeeds; an install failure restores the previous bytes.
"""

from __future__ import annotations

import contextlib
import json
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from ..errors import DocumentError
from ..module import registered
from ..shape_ops import (
    ShapeOp,
    ShapeOpError,
    definition_position,
    evaluate_shape_op,
    install_shape_op,
    installed_shape_ops,
    parse_shape_input,
    parse_shape_op,
)

OPS_VERSION = 1

_OPS_FIELDS = frozenset({"version", "ops"})
_ENTRY_FIELDS = frozenset({"name", "source"})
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


def load_ops(model_path: Path) -> dict[str, ShapeOp]:
    """Load, validate, and install the ops sidecar for a model.

    A missing file is an empty table.  Every entry is parsed and checked, and
    conflicts with builtins, --import modules, or a previously installed op
    with another source are collected, before any op is installed.  Re-loading
    the same source already installed in this process is idempotent.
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
        try:
            op = parse_shape_op(source, check_registry=False)
        except ShapeOpError as exc:
            entry_issues.append(
                {
                    "path": _location(path, exc.line, exc.column),
                    "code": exc.code,
                    "message": f"算子 {name} 的定义无效: {exc.message}",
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
        if current is not None and current.source == op.source:
            # Already installed from the same source in this process.
            continue
        if current is not None or existing_class is not None:
            issues.append(
                {
                    "path": _location(path, line, column),
                    "code": "op-exists",
                    "message": f"算子名与已登记模块冲突: {name}",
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


def preview_op(source: str, inputs: Sequence[str]) -> dict[str, object]:
    """Validate source and input shapes and return the previewed output shape.

    Pure: nothing is written or registered.  A missing input or an unparsable
    input shape points at 输入 / 输入 N; source problems keep their source
    location, except that a name already in use reports op-exists.
    """
    op = parse_shape_op(source)
    if len(inputs) != len(op.params):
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
    output = evaluate_shape_op(op, tuple(shapes))
    return {
        "name": op.name,
        "params": list(op.params),
        "output": list(output),
    }


def _dump_ops(ops: Mapping[str, ShapeOp]) -> str:
    payload = {
        "version": OPS_VERSION,
        "ops": [
            {"name": name, "source": ops[name].source}
            for name in sorted(ops)
        ],
    }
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


def register_op(path: Path, existing: Mapping[str, ShapeOp], source: str) -> ShapeOp:
    """Validate, persist, and install one new shape op.

    The caller owns the existing table; it is never mutated here.  The file is
    written atomically before installation, and if installation fails the
    previous file bytes (or absence) are restored.
    """
    path = Path(path)
    op = parse_shape_op(source)
    if op.name in existing:
        line, column = definition_position(op.source)
        raise ShapeOpError(
            "op-exists", f"算子已存在: {op.name}", line=line, column=column
        )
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
