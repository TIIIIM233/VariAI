"""Validation for optional dynamic input/output port declarations.

A shape operator without ``ports`` keeps the original single-output contract.
New declarations describe how many input and output positions an instance
may have.  This module is deliberately standalone: it only uses the standard
library and never evaluates user text.  ``normalize_ports`` validates a
declaration and returns a fresh plain dictionary; ``validate_counts`` checks
actual counts against that declaration and returns the expected output count.
Both the declaration-time default and the resolved instance value of a
param-driven output count go through ``validate_output_param``.
Both report every problem as a plain Chinese ``ValueError`` with a ``path``
attribute for callers that locate errors; signature and shape-function checks
belong to the shape-op layer.
"""

from __future__ import annotations

from collections.abc import Mapping

MAX_PORTS = 64
MAX_FIXED_INPUTS = 8
MIN_FIXED_OUTPUTS = 1
MAX_FIXED_OUTPUTS = MAX_PORTS
MIN_DYNAMIC_OUTPUTS = 1
DEFAULT_DYNAMIC_MIN = 1
PARAM_OUTPUT_TYPES = ("int",)


def _fail(message: str, path: str | None = None) -> None:
    error = ValueError(message)
    if path is not None:
        error.path = path  # type: ignore[attr-defined]
    raise error


def _mapping(value: object, path: str) -> Mapping:
    if not isinstance(value, Mapping):
        _fail(f"{path} 必须是对象（普通 dict）", path)
    return value


def _check_unknown_keys(raw: Mapping, allowed: tuple[str, ...], path: str) -> None:
    unknown = [str(key) for key in raw if key not in allowed]
    if unknown:
        _fail(
            f"{path} 包含未知键: {'、'.join(unknown)}（仅允许 {'、'.join(allowed)}）",
            path,
        )


def _mode(raw: Mapping, path: str) -> str:
    if "mode" not in raw:
        _fail(f"{path}.mode 缺失", f"{path}.mode")
    mode = raw["mode"]
    if not isinstance(mode, str):
        _fail(f"{path}.mode 必须是字符串", f"{path}.mode")
    return mode


def _plain_int(value: object, path: str, minimum: int, maximum: int) -> int:
    if type(value) is not int:
        _fail(f"{path} 必须是 {minimum}..{maximum} 的整数", path)
    if value < minimum or value > maximum:
        _fail(f"{path} 必须在 {minimum}..{maximum} 之间，实际为 {value}", path)
    return value


def _dynamic_bounds(
    raw: Mapping, path: str, minimum_minimum: int
) -> tuple[int, int | None]:
    low = raw.get("min", DEFAULT_DYNAMIC_MIN)
    high = raw.get("max", None)
    low = _plain_int(low, f"{path}.min", minimum_minimum, MAX_PORTS)
    if high is not None:
        high = _plain_int(high, f"{path}.max", 0, MAX_PORTS)
        if high < low:
            _fail(f"{path}.max 不能小于 min（{high} < {low}）", f"{path}.max")
    return low, high


def _param_defs_map(param_defs: object) -> Mapping | None:
    if param_defs is None:
        return None
    if not isinstance(param_defs, Mapping):
        _fail("param_defs 必须是对象或 null", "param_defs")
    return param_defs


def _inputs_can_be_positive(inputs: Mapping) -> bool:
    if inputs["mode"] == "fixed":
        return inputs["count"] >= 1
    return inputs["max"] is None or inputs["max"] >= 1


def _normalize_inputs(raw: object) -> dict:
    raw = _mapping(raw, "ports.inputs")
    mode = _mode(raw, "ports.inputs")
    if mode == "fixed":
        _check_unknown_keys(raw, ("mode", "count"), "ports.inputs")
        if "count" not in raw:
            _fail("ports.inputs.count 缺失", "ports.inputs.count")
        count = _plain_int(raw["count"], "ports.inputs.count", 0, MAX_FIXED_INPUTS)
        return {"mode": "fixed", "count": count}
    if mode == "dynamic":
        _check_unknown_keys(raw, ("mode", "min", "max"), "ports.inputs")
        low, high = _dynamic_bounds(raw, "ports.inputs", 0)
        return {"mode": "dynamic", "min": low, "max": high}
    _fail(
        f"ports.inputs.mode 取值无效: {mode!r}（仅支持 fixed、dynamic）",
        "ports.inputs.mode",
    )


def _normalize_outputs(
    raw: object, normalized_inputs: Mapping, param_defs: object,
    check_param_decl: bool,
) -> dict:
    raw = _mapping(raw, "ports.outputs")
    mode = _mode(raw, "ports.outputs")
    if mode == "fixed":
        _check_unknown_keys(raw, ("mode", "count"), "ports.outputs")
        if "count" not in raw:
            _fail("ports.outputs.count 缺失", "ports.outputs.count")
        count = _plain_int(
            raw["count"], "ports.outputs.count", MIN_FIXED_OUTPUTS, MAX_FIXED_OUTPUTS
        )
        return {"mode": "fixed", "count": count}
    if mode == "dynamic":
        _check_unknown_keys(raw, ("mode", "min", "max"), "ports.outputs")
        low, high = _dynamic_bounds(raw, "ports.outputs", MIN_DYNAMIC_OUTPUTS)
        return {"mode": "dynamic", "min": low, "max": high}
    if mode == "matchInputs":
        _check_unknown_keys(raw, ("mode",), "ports.outputs")
        if not _inputs_can_be_positive(normalized_inputs):
            _fail(
                "ports.outputs 为 matchInputs 时，ports.inputs 必须可能产生至少 1 个输入"
                "（不能固定为 0 个，max 也不能为 0）",
                "ports.outputs.mode",
            )
        return {"mode": "matchInputs"}
    if mode == "param":
        _check_unknown_keys(raw, ("mode", "name"), "ports.outputs")
        if "name" not in raw:
            _fail("ports.outputs.name 缺失", "ports.outputs.name")
        name = raw["name"]
        if not isinstance(name, str) or not name:
            _fail("ports.outputs.name 必须是非空字符串", "ports.outputs.name")
        if check_param_decl:
            declared = _param_defs_map(param_defs)
            if declared is None or name not in declared:
                _fail(
                    f"输出数量参数 {name} 未声明（param_defs 中找不到该参数）",
                    "ports.outputs.name",
                )
            body = declared[name]
            if not isinstance(body, Mapping):
                _fail(
                    f"输出数量参数 {name} 的声明必须是对象",
                    "ports.outputs.name",
                )
            typ = body.get("type")
            if typ not in PARAM_OUTPUT_TYPES:
                _fail(
                    f"输出数量参数 {name} 的声明类型必须是 int，实际为 {typ!r}",
                    "ports.outputs.name",
                )
            if "default" in body:
                default = body["default"]
                if type(default) is not int or default < 1 or default > MAX_PORTS:
                    _fail(
                        f"param_defs.{name}.default 是输出数量参数 {name} 的默认值，"
                        f"必须是 1..64 的整数，实际为 {default!r}",
                        f"param_defs.{name}.default",
                    )
        return {"mode": "param", "name": name}
    _fail(
        f"ports.outputs.mode 取值无效: {mode!r}（仅支持 fixed、dynamic、matchInputs、param）",
        "ports.outputs.mode",
    )


def _normalize_ports(
    ports: object, *, param_defs: object, check_param_decl: bool
) -> dict | None:
    if ports is None:
        return None
    raw = _mapping(ports, "ports")
    missing = [key for key in ("inputs", "outputs") if key not in raw]
    if missing:
        _fail(
            "ports 必须同时包含 inputs 和 outputs，缺少 "
            + "、".join(missing),
            "ports",
        )
    _check_unknown_keys(raw, ("inputs", "outputs"), "ports")
    if check_param_decl:
        _param_defs_map(param_defs)
    inputs = _normalize_inputs(raw["inputs"])
    outputs = _normalize_outputs(
        raw["outputs"], inputs, param_defs, check_param_decl
    )
    return {"inputs": inputs, "outputs": outputs}


def normalize_ports(ports: object, *, param_defs: object = None) -> dict | None:
    """Validate an optional ports declaration and return a fresh plain dict.

    ``None`` means the old operator contract and stays ``None``.  Otherwise
    both ``inputs`` and ``outputs`` are required.  Dynamic bounds default to
    min 1 and max null (no business limit; runtime enforces the 64 safety cap).
    ``fixed`` stores only ``count``, ``matchInputs`` only ``mode`` and
    ``param`` only ``mode`` and ``name``.  A ``param`` output must name a
    parameter declared in ``param_defs`` with type ``int``; parameter
    references are resolved by the caller before ``validate_counts``.
    """
    return _normalize_ports(
        ports, param_defs=param_defs, check_param_decl=True
    )


def _check_actual_range(
    what: str, actual: int, minimum: int, maximum: int | None, path: str
) -> None:
    if actual < minimum:
        _fail(f"{what}至少需要 {minimum} 个，实际为 {actual} 个", path)
    if maximum is None:
        if actual > MAX_PORTS:
            _fail(f"{what}超过安全硬上限 {MAX_PORTS} 个，实际为 {actual} 个", path)
    elif actual > maximum:
        _fail(f"{what}最多允许 {maximum} 个，实际为 {actual} 个", path)


def _check_declared_output(
    expected: int, output_count: int | None, prefix: str
) -> int:
    if output_count is not None and output_count != expected:
        _fail(
            f"输出数量不匹配：{prefix} {expected} 个，实际 output_count 为 {output_count} 个",
            "输出",
        )
    return expected


def validate_output_param(value: object, *, name: str) -> int:
    """Validate one resolved (or declared default) output-count parameter value.

    The output-count parameter is always a strict integer in 1..64, regardless
    of any wider bounds its ordinary parameter definition allows.  Booleans,
    floats, strings, containers, null and out-of-range integers are rejected
    with a Chinese ValueError whose path names the instance value.
    """
    if type(value) is not int or value < 1 or value > MAX_PORTS:
        _fail(
            f"输出数量参数 {name} 必须是 1..64 的整数，实际为 {value!r}",
            f"params.{name}",
        )
    return value


def validate_counts(
    ports: object,
    input_count: int,
    output_count: int | None = None,
    params: Mapping | None = None,
) -> int:
    """Check actual input/output counts and return the expected output count.

    ``ports`` is normally the result of ``normalize_ports``; raw declaration
    shapes are also accepted and checked structurally.  For the old ``None``
    contract the expected output count is 1.  Dynamic outputs require the
    actual ``output_count`` because it is the declared variable.  A ``param``
    output reads a resolved literal value: a strict integer in 1..64.  When
    ``output_count`` is supplied for any non-dynamic mode it must match.
    """
    if type(input_count) is not int or input_count < 0:
        _fail(f"输入数量 input_count 必须是非负整数，实际为 {input_count!r}", "输入")
    if output_count is not None and (
        type(output_count) is not int or output_count < 0
    ):
        _fail(f"output_count 必须是非负整数或 null，实际为 {output_count!r}", "输出")
    if ports is None:
        if output_count is not None and output_count != 1:
            _fail(
                f"旧模式形状算子固定 1 个输出，实际为 {output_count} 个", "输出"
            )
        return 1
    normalized = _normalize_ports(
        ports, param_defs=None, check_param_decl=False
    )
    inputs = normalized["inputs"]
    outputs = normalized["outputs"]
    if inputs["mode"] == "fixed":
        expected = inputs["count"]
        if input_count != expected:
            _fail(
                f"输入数量不匹配：ports.inputs 固定要求 {expected} 个，"
                f"实际为 {input_count} 个",
                "输入",
            )
    else:
        _check_actual_range(
            "输入数量（ports.inputs）", input_count, inputs["min"], inputs["max"], "输入",
        )
    mode = outputs["mode"]
    if mode == "fixed":
        return _check_declared_output(
            outputs["count"], output_count, "ports.outputs 固定要求"
        )
    if mode == "dynamic":
        if output_count is None:
            _fail("ports.outputs 为 dynamic 时必须提供实际 output_count", "输出")
        _check_actual_range(
            "输出数量（ports.outputs）", output_count, outputs["min"], outputs["max"], "输出",
        )
        return output_count
    if mode == "matchInputs":
        if input_count < 1:
            _fail(
                f"ports.outputs 为 matchInputs 时至少需要 1 个上游端口，实际为 {input_count} 个",
                "输出",
            )
        return _check_declared_output(
            input_count, output_count, "ports.outputs 为 matchInputs 时要求"
        )
    name = outputs["name"]
    if not isinstance(params, Mapping):
        _fail(
            f"输出数量参数 {name} 需要 params 对象提供已解析的实例值",
            f"params.{name}",
        )
    if name not in params:
        _fail(f"输出数量参数 {name} 未在 params 中提供", f"params.{name}")
    value = validate_output_param(params[name], name=name)
    return _check_declared_output(
        value, output_count, f"ports.outputs 为 param 参数 {name} 时要求"
    )


__all__ = ["normalize_ports", "validate_counts", "validate_output_param"]
