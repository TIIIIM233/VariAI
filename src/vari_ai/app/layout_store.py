"""Independent layout sidecar storage for the web editor.

Positions and edge styles are page-only layout state.  They live beside the
model in an optional `model.layout.json` sidecar and never enter the v2
document, its history, signature, bindings or the ordinary model PUT/save.

The store is total for file problems: a missing file is an empty layout, while
unreadable, corrupt, oversized, too-deep, symlinked or incompatible files
become a non-empty warning plus an empty layout.  A bad sidecar therefore
never stops the model from opening or saving.  Writes use a unique temp file
in the same directory and an atomic replace.  The sidecar path is always
derived from the model path; client paths and unrelated files are never
written or removed.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import stat
import tempfile
from pathlib import Path
from typing import Any

LAYOUT_VERSION = 1
MAX_LAYOUT_BYTES = 256 * 1024
MAX_LAYOUT_DEPTH = 32

_LAYOUT_SUFFIX = ".layout.json"
_FINGERPRINT_PREFIX = "sha256:"


def layout_path(model_path: Path) -> Path:
    """Return the layout sidecar for a model: model.json -> model.layout.json."""
    path = Path(model_path)
    if path.suffix == ".json":
        return path.with_suffix(_LAYOUT_SUFFIX)
    return path.with_name(path.name + _LAYOUT_SUFFIX)


def _result(ok: bool, saved: bool, cleared: bool, noop: bool, warning: str = "") -> dict[str, Any]:
    return {
        "ok": ok,
        "saved": saved,
        "cleared": cleared,
        "noop": noop,
        "warning": warning,
    }


def _failure(warning: str) -> dict[str, Any]:
    return _result(False, False, False, False, warning)


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        try:
            return math.isfinite(float(value))
        except OverflowError:
            return False
    if isinstance(value, float):
        return math.isfinite(value)
    return False


def _is_scope(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and isinstance(value.get("variables"), dict)
        and isinstance(value.get("modules"), dict)
    )


def _is_subgraph_node(node: Any) -> bool:
    return _is_scope(node) and "op" not in node


def _valid_name(name: Any) -> bool:
    return isinstance(name, str) and name != ""


def _scope_chain(doc: Any, path: Any) -> list[dict[str, Any]] | None:
    if not _is_scope(doc) or not isinstance(path, list):
        return None
    chain = [doc]
    scope = doc
    for segment in path:
        if not isinstance(segment, str) or segment == "":
            return None
        modules = scope.get("modules")
        if not isinstance(modules, dict) or segment not in modules:
            return None
        node = modules[segment]
        if not _is_subgraph_node(node):
            return None
        chain.append(node)
        scope = node
    return chain


def _parse_json_key(key: str) -> list[Any] | None:
    if not isinstance(key, str):
        return None
    try:
        parsed = json.loads(key)
    except (ValueError, RecursionError, TypeError):
        return None
    return parsed if isinstance(parsed, list) else None


def _position_key_ok(doc: Any, key: Any) -> bool:
    parsed = _parse_json_key(key)
    if parsed is None or len(parsed) < 2:
        return False
    kind, name = parsed[-2], parsed[-1]
    if kind not in ("module", "subgraph", "variable"):
        return False
    if not _valid_name(name):
        return False
    path = parsed[:-2]
    if doc is None:
        return all(isinstance(segment, str) for segment in path)
    chain = _scope_chain(doc, path)
    if chain is None:
        return False
    scope = chain[-1]
    modules = scope.get("modules")
    if not isinstance(modules, dict):
        return False
    if kind == "variable":
        return any(
            isinstance(item.get("variables"), dict) and name in item["variables"]
            for item in chain
        )
    if name not in modules:
        return False
    node = modules[name]
    if kind == "subgraph":
        return _is_subgraph_node(node)
    return isinstance(node, dict) and not _is_subgraph_node(node)


def _edge_key_ok(doc: Any, key: Any) -> bool:
    parsed = _parse_json_key(key)
    if parsed is None or len(parsed) != 5:
        return False
    path, module_name, kind, index, variable = parsed
    if not isinstance(path, list) or not all(isinstance(seg, str) for seg in path):
        return False
    if not _valid_name(module_name) or kind not in ("inputs", "outputs"):
        return False
    if isinstance(index, bool) or not isinstance(index, int) or index < 0:
        return False
    if not _valid_name(variable):
        return False
    if doc is None:
        return True
    chain = _scope_chain(doc, path)
    if chain is None:
        return False
    scope = chain[-1]
    modules = scope.get("modules")
    if not isinstance(modules, dict) or module_name not in modules:
        return False
    node = modules[module_name]
    if _is_subgraph_node(node):
        return True
    if not isinstance(node, dict):
        return False
    ports = node.get(kind)
    if not isinstance(ports, list) or index >= len(ports):
        return False
    return ports[index] == variable


def _clean_positions(raw: Any, doc: Any = None) -> dict[str, dict[str, float]]:
    result: dict[str, dict[str, float]] = {}
    if not isinstance(raw, dict):
        return result
    for key, value in raw.items():
        if not _position_key_ok(doc, key):
            continue
        if not isinstance(value, dict):
            continue
        x = value.get("x")
        y = value.get("y")
        if not _is_finite_number(x) or not _is_finite_number(y):
            continue
        result[key] = {"x": x, "y": y}
    return result


def _clean_style(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    mode = raw.get("mode")
    if mode not in ("straight", "elbow", "curve"):
        return None
    clean: dict[str, Any] = {"mode": mode}
    if "points" in raw:
        points = raw.get("points")
        if not isinstance(points, list):
            return None
        cleaned_points: list[dict[str, float]] = []
        for point in points:
            if not isinstance(point, dict):
                return None
            x = point.get("x")
            y = point.get("y")
            if not _is_finite_number(x) or not _is_finite_number(y):
                return None
            cleaned_points.append({"x": x, "y": y})
        clean["points"] = cleaned_points
    return clean


def _clean_styles(raw: Any, doc: Any = None) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    if not isinstance(raw, dict):
        return result
    for key, value in raw.items():
        if not _edge_key_ok(doc, key):
            continue
        style = _clean_style(value)
        if style is None:
            continue
        result[key] = style
    return result


def _scope_structure(scope: Any) -> dict[str, Any]:
    """Layout-relevant structure of one v2 scope dict.

    Variable names, module/subgraph names with their kind, the ordered leaf
    port arrays (duplicate ports and indices matter for edge styles), and
    nested subgraph scopes (hierarchy and inherited/parent variables).
    """
    if not isinstance(scope, dict):
        return {"v": [], "m": {}}
    variables = scope.get("variables")
    var_names = sorted(variables.keys()) if isinstance(variables, dict) else []
    modules_out: dict[str, Any] = {}
    modules = scope.get("modules")
    if isinstance(modules, dict):
        for name in sorted(modules.keys()):
            node = modules[name]
            if not isinstance(node, dict):
                continue
            if _is_subgraph_node(node):
                modules_out[name] = {"k": "s", "c": _scope_structure(node)}
            else:
                inputs = node.get("inputs")
                outputs = node.get("outputs")
                modules_out[name] = {
                    "k": "m",
                    "i": [str(v) for v in inputs] if isinstance(inputs, list) else [],
                    "o": [str(v) for v in outputs] if isinstance(outputs, list) else [],
                }
    return {"v": var_names, "m": modules_out}


def model_fingerprint(canonical_text: str) -> str:
    """Stable short id for the layout-relevant model structure."""
    basis: Any = canonical_text
    try:
        doc = json.loads(canonical_text)
    except (ValueError, TypeError, RecursionError):
        doc = None
    if isinstance(doc, dict):
        basis = _scope_structure(doc)
    text = json.dumps(basis, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return _FINGERPRINT_PREFIX + hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _empty(warning: str = "") -> dict[str, Any]:
    return {
        "version": LAYOUT_VERSION,
        "model": "",
        "positions": {},
        "edgeStyles": {},
        "warning": warning,
    }


def _json_within_depth(text: str, limit: int) -> bool:
    depth = 0
    in_string = False
    escaped = False
    for char in text:
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char in "[{":
            depth += 1
            if depth > limit:
                return False
        elif char in "]}":
            depth -= 1
    return True


def _read_regular(path: Path) -> tuple[bytes | None, str]:
    """Read the fixed sidecar without following a symlink; failure is a warning."""
    try:
        if path.is_symlink():
            return None, "布局文件是符号链接，已拒绝读取并忽略保存的布局"
        info = path.lstat()
    except FileNotFoundError:
        return None, ""
    except OSError as exc:
        return None, f"无法读取布局文件，已忽略保存的布局: {exc}"
    if not stat.S_ISREG(info.st_mode):
        return None, "布局路径不是普通文件，已忽略保存的布局"
    if info.st_size > MAX_LAYOUT_BYTES:
        return None, "布局文件过大，已忽略保存的布局"
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(os.fspath(path), flags)
    except FileNotFoundError:
        return None, ""
    except OSError as exc:
        return None, f"无法读取布局文件，已忽略保存的布局: {exc}"
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            return None, "布局路径不是普通文件，已忽略保存的布局"
        if opened.st_size > MAX_LAYOUT_BYTES:
            return None, "布局文件过大，已忽略保存的布局"
        with os.fdopen(fd, "rb", closefd=True) as handle:
            data = handle.read(MAX_LAYOUT_BYTES + 1)
    except OSError as exc:
        return None, f"无法读取布局文件，已忽略保存的布局: {exc}"
    if len(data) > MAX_LAYOUT_BYTES:
        return None, "布局文件过大，已忽略保存的布局"
    return data, ""


def _classify_sidecar(path: Path) -> tuple[str, dict[str, Any] | None, str]:
    """Return (missing|invalid|valid, payload, warning) for the fixed sidecar."""
    data, warning = _read_regular(path)
    if data is None:
        if warning:
            return "invalid", None, warning
        return "missing", None, ""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        return "invalid", None, f"布局文件编码无法识别，已忽略保存的布局: {exc}"
    if not _json_within_depth(text, MAX_LAYOUT_DEPTH):
        return "invalid", None, "布局文件嵌套层级过深，已忽略保存的布局"
    try:
        payload = json.loads(text)
    except (ValueError, RecursionError) as exc:
        return "invalid", None, f"布局文件已损坏，已忽略保存的布局: {exc}"
    if not isinstance(payload, dict):
        return "invalid", None, "布局文件已损坏（顶层必须是对象），已忽略保存的布局"
    version = payload.get("version")
    if type(version) is not int or version != LAYOUT_VERSION:
        return (
            "invalid",
            None,
            f"布局文件版本不兼容（仅支持 v{LAYOUT_VERSION}），已忽略保存的布局",
        )
    positions = payload.get("positions")
    styles = payload.get("edgeStyles")
    model_id = payload.get("model")
    if not isinstance(positions, dict) or not isinstance(styles, dict):
        return "invalid", None, "布局文件已损坏（positions/edgeStyles 必须是对象），已忽略保存的布局"
    if (
        not isinstance(model_id, str)
        or not model_id.startswith(_FINGERPRINT_PREFIX)
        or len(model_id) <= len(_FINGERPRINT_PREFIX)
    ):
        return "invalid", None, "布局文件格式不正确（缺少模型结构标识），已忽略保存的布局"
    return "valid", payload, ""


def _doc_from_text(canonical_text: Any) -> Any:
    if not isinstance(canonical_text, str):
        return None
    try:
        return json.loads(canonical_text)
    except (ValueError, RecursionError, TypeError):
        return None


def load_layout(model_path: Path, canonical_text: str | None = None) -> dict[str, Any]:
    """Read and validate the optional sidecar without ever raising for file problems.

    When `canonical_text` is supplied (the server always supplies the current
    canonical model text), the stored model-structure fingerprint is verified
    and stale entries are dropped.  A missing/corrupt/incompatible sidecar is
    an empty layout plus a non-empty warning; it never blocks the model.
    """
    path = layout_path(model_path)
    kind, payload, warning = _classify_sidecar(path)
    if kind != "valid" or payload is None:
        return _empty(warning)
    doc: Any = None
    if canonical_text is not None:
        if not isinstance(canonical_text, str):
            return _empty("模型文本无效，已忽略保存的布局")
        expected = model_fingerprint(canonical_text)
        if payload.get("model") != expected:
            return _empty("布局与当前模型结构不匹配，已忽略保存的布局")
        doc = _doc_from_text(canonical_text)
    positions = _clean_positions(payload.get("positions"), doc)
    edge_styles = _clean_styles(payload.get("edgeStyles"), doc)
    return {
        "version": LAYOUT_VERSION,
        "model": payload.get("model", ""),
        "positions": positions,
        "edgeStyles": edge_styles,
        "warning": "",
    }


def _atomic_write(path: Path, text: str) -> None:
    """Write through a unique same-directory temp file, then replace atomically."""
    temporary: str | None = None
    try:
        fd, temporary = tempfile.mkstemp(
            prefix=path.name + ".", suffix=".tmp", dir=os.fspath(path.parent)
        )
        with os.fdopen(fd, "wb") as handle:
            handle.write(text.encode("utf-8"))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, os.fspath(path))
        temporary = None
    except BaseException:
        if temporary is not None:
            with contextlib.suppress(OSError):
                os.unlink(temporary)
        raise


def _write_target_warning(path: Path) -> str:
    try:
        if path.is_symlink():
            return "布局文件是符号链接，已拒绝写入"
        try:
            info = path.lstat()
        except FileNotFoundError:
            return ""
        if not stat.S_ISREG(info.st_mode):
            return "布局路径不是普通文件，已拒绝写入"
    except OSError as exc:
        return f"无法检查布局文件: {exc}"
    return ""


def _clear_layout(path: Path) -> dict[str, Any]:
    try:
        if path.is_symlink():
            return _result(True, False, False, False, "布局文件是符号链接，已拒绝访问，未清除该文件")
        try:
            info = path.lstat()
        except FileNotFoundError:
            return _result(True, False, False, True, "")
        except OSError as exc:
            return _failure(f"无法读取布局文件，未清除: {exc}")
        if not stat.S_ISREG(info.st_mode):
            return _result(True, False, False, False, "布局路径不是普通文件，未清除该路径")
        kind, _payload, warning = _classify_sidecar(path)
        if kind != "valid":
            detail = warning or "布局文件无法识别"
            return _result(True, False, False, False, f"{detail}；未清除无法识别的文件")
        try:
            path.unlink()
        except OSError as exc:
            return _failure(f"无法清除布局文件: {exc}")
    except OSError as exc:
        return _failure(f"无法清除布局文件: {exc}")
    return _result(True, False, True, False, "")


def save_layout(
    model_path: Path,
    canonical_text: str,
    positions: Any,
    edge_styles: Any,
) -> dict[str, Any]:
    """Validate, fingerprint and atomically persist the layout sidecar.

    Empty cleaned layout clears a previously saved valid layout; a missing or
    unreadable/corrupt/incompatible file is not silently deleted and no empty
    file is created.  Only the fixed adjacent path is written, only cleaned
    known fields are stored, and write failures become a warning (never an
    exception) so the layout cannot block model editing or saving.
    """
    path = layout_path(model_path)
    if not isinstance(canonical_text, str):
        return _failure("模型文本无效，布局未保存")
    if not isinstance(positions, dict) or not isinstance(edge_styles, dict):
        return _failure("布局数据格式不正确（positions/edgeStyles 必须是对象），未保存")
    doc = _doc_from_text(canonical_text)
    clean_positions = _clean_positions(positions, doc)
    clean_styles = _clean_styles(edge_styles, doc)
    if not clean_positions and not clean_styles:
        return _clear_layout(path)
    fingerprint = model_fingerprint(canonical_text)
    payload = {
        "version": LAYOUT_VERSION,
        "model": fingerprint,
        "positions": clean_positions,
        "edgeStyles": clean_styles,
    }
    text = json.dumps(payload, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
    if len(text.encode("utf-8")) > MAX_LAYOUT_BYTES:
        text = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
        if len(text.encode("utf-8")) > MAX_LAYOUT_BYTES:
            return _failure("布局数据过大，未保存")
    warning = _write_target_warning(path)
    if warning:
        return _failure(warning)
    kind, existing, _existing_warning = _classify_sidecar(path)
    if kind == "valid" and existing is not None:
        same = (
            existing.get("model") == fingerprint
            and _clean_positions(existing.get("positions"), doc) == clean_positions
            and _clean_styles(existing.get("edgeStyles"), doc) == clean_styles
        )
        if same:
            return _result(True, False, False, True, "")
    try:
        _atomic_write(path, text)
    except OSError as exc:
        return _failure(f"无法写入布局文件: {exc}")
    return _result(True, True, False, False, "")


__all__ = [
    "LAYOUT_VERSION",
    "MAX_LAYOUT_BYTES",
    "MAX_LAYOUT_DEPTH",
    "layout_path",
    "load_layout",
    "model_fingerprint",
    "save_layout",
]
