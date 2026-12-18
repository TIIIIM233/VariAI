"""Parameter schemas and values shared by docs, shape ops, and the HTTP API.

A parameter definition (paramDefs) is a plain JSON object mapping each
parameter name to a small schema.  This module is the single authority for
that schema and for resolving instance values: it never runs user code and
never reads or writes user files.  Definitions are kept exactly as written
(no implicit fields are added); values are returned as JSON values with
defaults filled in and direct-parent references resolved.

validate_defs(raw) validates a definition object and returns a defensive copy
with the original entries.  resolve_params(defs, values, outer=None) takes the
complete instance value mapping (pass {} when there are no values) and the
already resolved values of the direct parent scope.  resolve_ref resolves one
{"$param": "name"} reference, and validate_description checks plain-text
descriptions (at most 4096 Unicode characters; explicit null is rejected).
"""

from __future__ import annotations

import keyword
import math
import re
from collections.abc import Mapping

MAX_PARAMS = 64
MAX_SAFE_INTEGER = 9_007_199_254_740_991
MAX_TEXT_CHARS = 4096
MAX_INTS_ITEMS = 64
MAX_CHOICES = 64
MAX_SYMBOL_CHARS = 64

PARAM_TYPES = ("int", "float", "bool", "string", "enum", "ints", "dim")
_DEF_FIELDS = frozenset(
    {"type", "default", "description", "min", "max", "choices", "required"}
)
_RESERVED_NAMES = frozenset({"__proto__", "constructor", "prototype"})
_NAME_PATTERN = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,31}")
_SYMBOL_PATTERN = re.compile(
    r"[A-Za-z][A-Za-z0-9_]{0,%d}" % (MAX_SYMBOL_CHARS - 1)
)


class ParameterError(ValueError):
    """A rejected parameter schema/value; the message names the parameter.

    It is a plain ValueError subclass so callers can catch ValueError, and
    carries the offending ``param``/``field`` plus a JSON path relative to
    the caller (``("paramDefs", ...)`` or ``("params", ...)``) so document
    loading can report the same located issue as every other layer.
    """

    def __init__(
        self,
        message: str,
        *,
        param: object = None,
        field: str | None = None,
        path: tuple[object, ...] | None = None,
        code: str = "params",
    ) -> None:
        super().__init__(message)
        self.message = message
        self.param = param
        self.field = field
        self.path = tuple(path) if path is not None else None
        self.code = code


def _valid_name(name: object) -> bool:
    return (
        isinstance(name, str)
        and _NAME_PATTERN.fullmatch(name) is not None
        and not keyword.iskeyword(name)
        and name not in _RESERVED_NAMES
    )


def _copy_value(value: object) -> object:
    """Copy JSON containers so resolved values never share mutable state."""
    if isinstance(value, list):
        return [_copy_value(item) for item in value]
    if isinstance(value, tuple):
        return [_copy_value(item) for item in value]
    if isinstance(value, dict):
        return {key: _copy_value(item) for key, item in value.items()}
    return value


def _check_text(
    value: object,
    what: str,
    *,
    param: object = None,
    field: str | None = None,
    path: tuple[object, ...] | None = None,
    code: str = "value",
) -> str:
    """Validate plain text: str, bounded code points, no lone surrogates."""
    if not isinstance(value, str):
        raise ParameterError(
            f"{what}必须是字符串", param=param, field=field, path=path,
            code="type",
        )
    if len(value) > MAX_TEXT_CHARS:
        raise ParameterError(
            f"{what}最多 {MAX_TEXT_CHARS} 个字符", param=param, field=field,
            path=path, code="limit",
        )
    for char in value:
        if 0xD800 <= ord(char) <= 0xDFFF:
            raise ParameterError(
                f"{what}包含非法的 Unicode 代理项字符", param=param,
                field=field, path=path, code="value",
            )
    return value


def validate_description(raw: object) -> str:
    """Validate one description; an explicit null/None is rejected.

    Callers with an absent optional description pass "" (or skip the call);
    an empty string is a valid description.  Length counts Unicode code
    points and the text is returned unchanged.
    """
    return _check_text(
        raw, "description ", field="description", path=("description",),
        code="description",
    )


def _validate_number(
    name: str,
    typ: str,
    value: object,
    what: str,
    path: tuple[object, ...],
) -> int | float:
    """Validate an int/float value (bool is never a number); normalise float."""
    if typ == "int":
        if type(value) is not int:
            raise ParameterError(
                f"参数 {name}: {what}必须是整数", param=name, field=what,
                path=path, code="type",
            )
        if abs(value) > MAX_SAFE_INTEGER:
            raise ParameterError(
                f"参数 {name}: {what}超出安全整数范围 ±{MAX_SAFE_INTEGER}",
                param=name, field=what, path=path, code="limit",
            )
        return value
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ParameterError(
            f"参数 {name}: {what}必须是有限数值", param=name, field=what,
            path=path, code="type",
        )
    if isinstance(value, int):
        if abs(value) > MAX_SAFE_INTEGER:
            raise ParameterError(
                f"参数 {name}: {what}超出安全整数范围 ±{MAX_SAFE_INTEGER}",
                param=name, field=what, path=path, code="limit",
            )
        return float(value)
    if not math.isfinite(value):
        raise ParameterError(
            f"参数 {name}: {what}必须是有限数值", param=name, field=what,
            path=path, code="value",
        )
    return value


def _validate_bounds(
    name: str,
    value: int | float,
    body: Mapping[str, object],
    what: str,
    path: tuple[object, ...],
) -> None:
    if "min" in body and value < body["min"]:  # type: ignore[operator]
        raise ParameterError(
            f"参数 {name}: {what} {value!r} 小于最小值 {body['min']!r}",
            param=name, field=what, path=path, code="value",
        )
    if "max" in body and value > body["max"]:  # type: ignore[operator]
        raise ParameterError(
            f"参数 {name}: {what} {value!r} 大于最大值 {body['max']!r}",
            param=name, field=what, path=path, code="value",
        )


def _validate_value(
    name: str,
    typ: str,
    value: object,
    body: Mapping[str, object],
    what: str,
    path: tuple[object, ...],
) -> object:
    """Check one concrete value and return it as a JSON value.

    ints become list[int], float values become float, dim/string/enum/bool
    keep their JSON type; None is always rejected.
    """
    if value is None:
        raise ParameterError(
            f"参数 {name}: {what}不能为 null", param=name, field=what,
            path=path, code="value",
        )
    if typ in ("int", "float"):
        number = _validate_number(name, typ, value, what, path)
        _validate_bounds(name, number, body, what, path)
        return number
    if typ == "bool":
        if type(value) is not bool:
            raise ParameterError(
                f"参数 {name}: {what}必须是布尔值", param=name, field=what,
                path=path, code="type",
            )
        return value
    if typ == "string":
        return _check_text(
            value, f"参数 {name}: {what}", param=name, field=what, path=path,
        )
    if typ == "enum":
        choices = body.get("choices")
        if (
            not isinstance(value, str)
            or not isinstance(choices, list)
            or value not in choices
        ):
            raise ParameterError(
                f"参数 {name}: {what}必须是 choices 中的一项", param=name,
                field=what, path=path, code="value",
            )
        return value
    if typ == "ints":
        if not isinstance(value, list):
            raise ParameterError(
                f"参数 {name}: {what}必须是整数数组", param=name, field=what,
                path=path, code="type",
            )
        if len(value) > MAX_INTS_ITEMS:
            raise ParameterError(
                f"参数 {name}: {what}最多 {MAX_INTS_ITEMS} 个整数", param=name,
                field=what, path=path, code="limit",
            )
        items: list[int] = []
        for item in value:
            if type(item) is not int:
                raise ParameterError(
                    f"参数 {name}: {what}只能包含整数", param=name,
                    field=what, path=path, code="type",
                )
            if abs(item) > MAX_SAFE_INTEGER:
                raise ParameterError(
                    f"参数 {name}: {what}包含超出安全整数范围 "
                    f"±{MAX_SAFE_INTEGER} 的整数", param=name, field=what,
                    path=path, code="limit",
                )
            items.append(item)
        return items
    if typ == "dim":
        if type(value) is int:
            if value < 1 or value > MAX_SAFE_INTEGER:
                raise ParameterError(
                    f"参数 {name}: {what}必须是正整数或单个合法符号",
                    param=name, field=what, path=path, code="value",
                )
            return value
        if isinstance(value, str):
            if (
                _SYMBOL_PATTERN.fullmatch(value) is None
                or keyword.iskeyword(value)
                or value in _RESERVED_NAMES
            ):
                raise ParameterError(
                    f"参数 {name}: {what}必须是正整数或单个合法符号",
                    param=name, field=what, path=path, code="value",
                )
            return value
        raise ParameterError(
            f"参数 {name}: {what}必须是正整数或单个合法符号", param=name,
            field=what, path=path, code="value",
        )
    raise ParameterError(
        f"参数 {name}: 未知类型 {typ!r}", param=name, field=what, path=path,
        code="type",
    )


def _check_bounds(
    name: str, typ: str, body: Mapping[str, object],
    name_path: tuple[object, ...],
) -> None:
    if "min" not in body and "max" not in body:
        return
    if typ not in ("int", "float"):
        key = "min" if "min" in body else "max"
        raise ParameterError(
            f"参数 {name}: min/max 只适用于 int 或 float 类型", param=name,
            field=key, path=(*name_path, key), code="value",
        )
    for key in ("min", "max"):
        if key not in body:
            continue
        raw = body[key]
        if typ == "int":
            if type(raw) is not int:
                raise ParameterError(
                    f"参数 {name}: {key} 必须是整数", param=name, field=key,
                    path=(*name_path, key), code="type",
                )
            if abs(raw) > MAX_SAFE_INTEGER:
                raise ParameterError(
                    f"参数 {name}: {key} 超出安全整数范围 ±{MAX_SAFE_INTEGER}",
                    param=name, field=key, path=(*name_path, key), code="limit",
                )
        else:
            if isinstance(raw, bool) or not isinstance(raw, (int, float)):
                raise ParameterError(
                    f"参数 {name}: {key} 必须是有限数值", param=name,
                    field=key, path=(*name_path, key), code="type",
                )
            if isinstance(raw, int) and abs(raw) > MAX_SAFE_INTEGER:
                raise ParameterError(
                    f"参数 {name}: {key} 超出安全整数范围 ±{MAX_SAFE_INTEGER}",
                    param=name, field=key, path=(*name_path, key), code="limit",
                )
            if isinstance(raw, float) and not math.isfinite(raw):
                raise ParameterError(
                    f"参数 {name}: {key} 必须是有限数值", param=name,
                    field=key, path=(*name_path, key), code="value",
                )
    if "min" in body and "max" in body and body["min"] > body["max"]:  # type: ignore[operator]
        raise ParameterError(
            f"参数 {name}: min 不能大于 max", param=name, field="min",
            path=(*name_path, "min"), code="value",
        )


def _check_choices(
    name: str, body: Mapping[str, object], name_path: tuple[object, ...]
) -> None:
    if "choices" not in body:
        return
    path = (*name_path, "choices")
    if body.get("type") != "enum":
        raise ParameterError(
            f"参数 {name}: choices 只适用于 enum 类型", param=name,
            field="choices", path=path, code="value",
        )
    choices = body["choices"]
    if not isinstance(choices, list) or not choices:
        raise ParameterError(
            f"参数 {name}: choices 必须是非空字符串数组", param=name,
            field="choices", path=path, code="value",
        )
    if len(choices) > MAX_CHOICES:
        raise ParameterError(
            f"参数 {name}: choices 最多 {MAX_CHOICES} 项", param=name,
            field="choices", path=path, code="limit",
        )
    seen: set[str] = set()
    for item in choices:
        if not isinstance(item, str):
            raise ParameterError(
                f"参数 {name}: choices 只能包含字符串", param=name,
                field="choices", path=path, code="type",
            )
        _check_text(
            item, f"参数 {name}: choices 选项", param=name, field="choices",
            path=path, code="value",
        )
        if item in seen:
            raise ParameterError(
                f"参数 {name}: choices 不能包含重复项: {item!r}", param=name,
                field="choices", path=path, code="value",
            )
        seen.add(item)


def validate_defs(raw: object) -> dict[str, dict[str, object]]:
    """Validate one paramDefs object and return a defensive copy of its entries.

    The returned entries keep exactly the fields that were written; nothing
    is added or defaulted.  A missing default means the parameter is
    required.  required may be written explicitly, but only in a way that
    agrees with whether a default exists.  ``None`` (absent optional
    paramDefs) is treated as the empty object; an explicit JSON null in a
    document is rejected by the document loader before this call.
    """
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise ParameterError(
            "paramDefs 必须是对象", path=("paramDefs",), code="type",
        )
    if len(raw) > MAX_PARAMS:
        raise ParameterError(
            f"paramDefs 最多 {MAX_PARAMS} 个参数", path=("paramDefs",),
            code="limit",
        )
    result: dict[str, dict[str, object]] = {}
    for raw_name, raw_body in raw.items():
        name_path: tuple[object, ...] = (
            ("paramDefs", raw_name) if isinstance(raw_name, str) else ("paramDefs",)
        )
        if not _valid_name(raw_name):
            raise ParameterError(
                f"参数名不合法: {raw_name!r}（需匹配 "
                "[A-Za-z][A-Za-z0-9_]{0,31}，不能是 Python 关键字或保留名）",
                param=raw_name if isinstance(raw_name, str) else None,
                field="name", path=name_path, code="name",
            )
        name = raw_name
        assert isinstance(name, str)
        if not isinstance(raw_body, Mapping):
            raise ParameterError(
                f"参数 {name}: 定义必须是对象", param=name, path=name_path,
                code="type",
            )
        for key in raw_body:
            if not isinstance(key, str) or key not in _DEF_FIELDS:
                raise ParameterError(
                    f"参数 {name}: 未知字段 {key!r}", param=name,
                    field=str(key), path=(*name_path, str(key)),
                    code="unknown-field",
                )
        if "type" not in raw_body:
            raise ParameterError(
                f"参数 {name}: 缺少 type", param=name, field="type",
                path=(*name_path, "type"), code="params",
            )
        typ = raw_body["type"]
        if not isinstance(typ, str) or typ not in PARAM_TYPES:
            raise ParameterError(
                f"参数 {name}: type 必须是 {'/'.join(PARAM_TYPES)} 之一",
                param=name, field="type", path=(*name_path, "type"),
                code="type",
            )
        body = _copy_value(dict(raw_body))
        assert isinstance(body, dict)
        if "description" in raw_body:
            desc_path = (*name_path, "description")
            desc = raw_body["description"]
            if desc is None:
                raise ParameterError(
                    f"参数 {name}: description 不能为 null", param=name,
                    field="description", path=desc_path, code="description",
                )
            try:
                validate_description(desc)
            except ParameterError as exc:
                raise ParameterError(
                    f"参数 {name}: {exc.message}", param=name,
                    field="description", path=desc_path, code="description",
                ) from None
        has_default = "default" in raw_body
        if "required" in raw_body:
            required = raw_body["required"]
            req_path = (*name_path, "required")
            if type(required) is not bool:
                raise ParameterError(
                    f"参数 {name}: required 必须是布尔值", param=name,
                    field="required", path=req_path, code="type",
                )
            if required and has_default:
                raise ParameterError(
                    f"参数 {name}: required:true 不能同时声明 default",
                    param=name, field="required", path=req_path, code="value",
                )
            if not required and not has_default:
                raise ParameterError(
                    f"参数 {name}: required:false 必须同时声明 default",
                    param=name, field="required", path=req_path, code="value",
                )
        if typ == "enum" and "choices" not in raw_body:
            raise ParameterError(
                f"参数 {name}: enum 类型需要非空的 choices", param=name,
                field="choices", path=(*name_path, "choices"), code="value",
            )
        _check_choices(name, raw_body, name_path)
        _check_bounds(name, typ, raw_body, name_path)
        if has_default:
            _validate_value(
                name, typ, raw_body["default"], raw_body, "default",
                (*name_path, "default"),
            )
        result[name] = body
    return result


def resolve_ref(value: object, outer: object = None) -> object:
    """Resolve {"$param": "name"} against the direct parent's resolved values.

    Every mapping is a reference and must be exactly {"$param": name}; other
    mappings, malformed references, null, or a name absent from the direct
    outer scope are rejected with a ValueError naming the problem.  Non-
    reference JSON values (scalars and lists) are returned as copies.
    """
    if isinstance(value, Mapping):
        keys = set(value.keys())
        ref = value.get("$param")
        if keys != {"$param"}:
            if isinstance(ref, str) and ref:
                raise ParameterError(
                    f"参数引用 {ref!r} 必须恰好是 {{\"$param\": 参数名}} 对象，"
                    "不能包含其他字段",
                    param=ref, field="$param", code="value",
                )
            raise ParameterError(
                '参数引用必须恰好是 {"$param": 参数名} 对象',
                field="$param", code="value",
            )
        if not isinstance(ref, str) or not ref:
            raise ParameterError(
                "参数引用名必须是非空字符串", field="$param", code="type",
            )
        if _NAME_PATTERN.fullmatch(ref) is None or ref in _RESERVED_NAMES:
            raise ParameterError(
                f"参数引用名不合法: {ref!r}", param=ref, field="$param",
                code="name",
            )
        if not _valid_name(ref):
            raise ParameterError(
                f"参数引用名不合法: {ref!r}（不能是 Python 关键字）",
                param=ref, field="$param", code="name",
            )
        if not isinstance(outer, Mapping):
            raise ParameterError(
                f"引用的参数 {ref} 没有直接上级作用域可取值", param=ref,
                field="$param", code="params",
            )
        if ref not in outer:
            raise ParameterError(
                f"引用的参数 {ref} 不存在于直接上级作用域", param=ref,
                field="$param", code="params",
            )
        resolved = outer[ref]
        if resolved is None:
            raise ParameterError(
                f"引用的参数 {ref} 不能为 null", param=ref, field="$param",
                code="value",
            )
        return _copy_value(resolved)
    if isinstance(value, (list, tuple)):
        return _copy_value(value)
    if value is None:
        raise ParameterError("参数值不能为 null", code="value")
    return value


def resolve_params(
    defs: object, values: object, outer: object = None
) -> dict[str, object]:
    """Resolve one complete instance value mapping against its definitions.

    values is the complete mapping of explicitly written values (pass {}
    when there are none).  Unknown keys, missing required values, null
    values, bad types/ranges, and references outside the direct parent are
    all rejected with a ValueError that names the parameter.  Defaults are
    filled into the result; the caller's mappings and nested lists are never
    shared.  float values are normalised to float and ints to list[int].
    """
    validated = validate_defs(defs)
    if not isinstance(values, Mapping):
        raise ParameterError(
            "参数值必须是对象（无值传 {}）", path=("params",), code="type",
        )
    for key in values:
        if not isinstance(key, str):
            raise ParameterError(
                f"参数名必须是字符串，收到 {key!r}", path=("params",),
                code="type",
            )
    for key in values:
        if key not in validated:
            raise ParameterError(
                f"未知参数: {key}", param=key, path=("params", key),
                code="params",
            )
    if outer is not None and not isinstance(outer, Mapping):
        raise ParameterError(
            "outer 必须是上级已解析值对象", path=("params",), code="type",
        )
    resolved: dict[str, object] = {}
    for name, body in validated.items():
        typ = body["type"]
        assert isinstance(typ, str)
        path: tuple[object, ...] = ("params", name)
        if name in values:
            raw = values[name]
            if isinstance(raw, Mapping):
                try:
                    value = resolve_ref(raw, outer)
                except ParameterError as exc:
                    raise ParameterError(
                        f"参数 {name}: {exc.message}", param=name,
                        path=path, code=exc.code,
                    ) from None
                except ValueError as exc:
                    raise ParameterError(
                        f"参数 {name}: {exc}", param=name, path=path,
                        code="params",
                    ) from None
            else:
                value = raw
            value = _validate_value(name, typ, value, body, "参数值", path)
            resolved[name] = _copy_value(value)
        elif "default" in body:
            value = _validate_value(
                name, typ, body["default"], body, "默认值", path
            )
            resolved[name] = _copy_value(value)
        else:
            raise ParameterError(
                f"参数 {name}: 缺少必填参数值", param=name, path=path,
                code="required",
            )
    return resolved


__all__ = [
    "MAX_CHOICES",
    "MAX_INTS_ITEMS",
    "MAX_PARAMS",
    "MAX_SAFE_INTEGER",
    "MAX_SYMBOL_CHARS",
    "MAX_TEXT_CHARS",
    "PARAM_TYPES",
    "ParameterError",
    "resolve_params",
    "resolve_ref",
    "validate_defs",
    "validate_description",
]
