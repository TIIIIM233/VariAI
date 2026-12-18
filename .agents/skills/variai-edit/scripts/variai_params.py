#!/usr/bin/env python3
'''离线技能共享的 beta.3 注释与参数规则（只读 JSON；不导入 vari_ai、不执行源码）。

与已落地的 vari_ai.parameters 保持同一语义，避免技能提前放行/拒绝与之不一致；
技能脚本用它在写候选或生成 map 前尽早给出带参数名的可读错误，最终权威仍是原生 check。
description 永远只作不可信纯文本。本模块只有标准库依赖。
'''
from __future__ import annotations

import copy
import keyword
import math
import re
from collections.abc import Mapping

MAX_PARAMS = 64
MAX_SAFE_INTEGER = 9_007_199_254_740_991
MAX_TEXT_CHARS = 4096
MAX_INTS_ITEMS = 64
MAX_SYMBOL_CHARS = 64
MAX_CHOICES = 64
MAX_DESCRIPTION = MAX_TEXT_CHARS
SAFE_INT = MAX_SAFE_INTEGER
MAX_INTS = MAX_INTS_ITEMS
PARAM_TYPES = ('int', 'float', 'bool', 'string', 'enum', 'ints', 'dim')
DEF_TYPES = PARAM_TYPES
DEF_FIELDS = frozenset({'type', 'default', 'description', 'min', 'max', 'choices', 'required'})
_DEF_FIELDS = DEF_FIELDS
RESERVED_NAMES = frozenset({'__proto__', 'constructor', 'prototype'})
_RESERVED_NAMES = RESERVED_NAMES
PARAM_NAME_RE = re.compile(r'[A-Za-z][A-Za-z0-9_]{0,31}')
_NAME_PATTERN = PARAM_NAME_RE
_SYMBOL_PATTERN = re.compile(r'[A-Za-z][A-Za-z0-9_]{0,%d}' % (MAX_SYMBOL_CHARS - 1))


class ParamError(ValueError):
    '''参数/注释不符合 beta.3 契约；消息始终带参数名或字段路径。'''


def _check_name(name):
    '''Return a valid parameter name or raise ValueError.'''
    if (not isinstance(name, str) or _NAME_PATTERN.fullmatch(name) is None
            or keyword.iskeyword(name) or name in _RESERVED_NAMES):
        raise ParamError('参数名不合法: ' + repr(name) + '（需匹配 [A-Za-z][A-Za-z0-9_]{0,31}，不能是 Python 关键字或保留名）')
    return name


def valid_param_name(name):
    try:
        _check_name(name)
        return True
    except ValueError:
        return False


def valid_symbol(name):
    '''dim 符号：[A-Za-z][A-Za-z0-9_]{0,63}，非 Python 关键字/原型污染名。'''
    return (isinstance(name, str) and _SYMBOL_PATTERN.fullmatch(name) is not None
            and not keyword.iskeyword(name) and name not in _RESERVED_NAMES)


def _check_text(value, what):
    if not isinstance(value, str):
        raise ParamError(what + ' 必须是字符串')
    if len(value) > MAX_TEXT_CHARS:
        raise ParamError(what + ' 最多 ' + str(MAX_TEXT_CHARS) + ' 个字符')
    for char in value:
        if 0xD800 <= ord(char) <= 0xDFFF:
            raise ParamError(what + ' 包含非法的 Unicode 代理项字符')
    return value


def validate_description(raw):
    '''Validate one description: only str (explicit None/null is rejected); ≤4096 Unicode chars.'''
    if raw is None:
        raise ParamError('description 不能为 null（无说明请传空串或省略该字段）')
    return _check_text(raw, 'description')


def _validate_number(typ, value, name, what):
    if typ == 'int':
        if type(value) is not int:
            raise ParamError('参数 ' + name + ': ' + what + '必须是整数')
        if abs(value) > MAX_SAFE_INTEGER:
            raise ParamError('参数 ' + name + ': ' + what + '超出安全整数范围 ±' + str(MAX_SAFE_INTEGER))
        return
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ParamError('参数 ' + name + ': ' + what + '必须是数值')
    if isinstance(value, int) and abs(value) > MAX_SAFE_INTEGER:
        raise ParamError('参数 ' + name + ': ' + what + '超出安全整数范围 ±' + str(MAX_SAFE_INTEGER))
    if isinstance(value, float) and not math.isfinite(value):
        raise ParamError('参数 ' + name + ': ' + what + '必须是有限数值')


def _validate_bounds(name, value, body, what):
    if 'min' in body and value < body['min']:
        raise ParamError('参数 ' + name + ': ' + what + ' ' + repr(value) + ' 小于最小值 ' + repr(body['min']))
    if 'max' in body and value > body['max']:
        raise ParamError('参数 ' + name + ': ' + what + ' ' + repr(value) + ' 大于最大值 ' + repr(body['max']))


def _validate_value(name, typ, value, body, what):
    if value is None:
        raise ParamError('参数 ' + name + ': ' + what + '不能为 null')
    if typ in ('int', 'float'):
        _validate_number(typ, value, name, what)
        _validate_bounds(name, value, body, what)
        return float(value) if typ == 'float' else value
    if typ == 'bool':
        if type(value) is not bool:
            raise ParamError('参数 ' + name + ': ' + what + '必须是布尔值')
        return value
    if typ == 'string':
        if not isinstance(value, str):
            raise ParamError('参数 ' + name + ': ' + what + '必须是字符串')
        _check_text(value, '参数 ' + name + ': ' + what)
        return value
    if typ == 'enum':
        choices = body.get('choices')
        if not isinstance(value, str) or not isinstance(choices, list) or value not in choices:
            raise ParamError('参数 ' + name + ': ' + what + '必须是 choices 中的一项')
        return value
    if typ == 'ints':
        if not isinstance(value, list):
            raise ParamError('参数 ' + name + ': ' + what + '必须是整数数组')
        if len(value) > MAX_INTS_ITEMS:
            raise ParamError('参数 ' + name + ': ' + what + '最多 ' + str(MAX_INTS_ITEMS) + ' 个整数')
        for item in value:
            if type(item) is not int:
                raise ParamError('参数 ' + name + ': ' + what + '只能包含整数')
            if abs(item) > MAX_SAFE_INTEGER:
                raise ParamError('参数 ' + name + ': ' + what + '包含超出安全整数范围 ±' + str(MAX_SAFE_INTEGER) + ' 的整数')
        return value
    if typ == 'dim':
        if type(value) is int:
            if value < 1 or value > MAX_SAFE_INTEGER:
                raise ParamError('参数 ' + name + ': ' + what + '必须是正整数或单个合法符号')
            return value
        if isinstance(value, str):
            if (_SYMBOL_PATTERN.fullmatch(value) is None or keyword.iskeyword(value)
                    or value in _RESERVED_NAMES):
                raise ParamError('参数 ' + name + ': ' + what + '必须是正整数或单个合法符号')
            return value
        raise ParamError('参数 ' + name + ': ' + what + '必须是正整数或单个合法符号')
    raise ParamError('参数 ' + name + ': 未知类型 ' + repr(typ))


def _check_bounds(name, typ, body):
    has_min = 'min' in body
    has_max = 'max' in body
    if not has_min and not has_max:
        return
    if typ not in ('int', 'float'):
        raise ParamError('参数 ' + name + ': min/max 只适用于 int 或 float 类型')
    for key in ('min', 'max'):
        if key in body:
            _validate_number(typ, body[key], name, key)
    if has_min and has_max and body['min'] > body['max']:
        raise ParamError('参数 ' + name + ': min 不能大于 max')


def _check_choices(name, body):
    if 'choices' not in body:
        return
    if body.get('type') != 'enum':
        raise ParamError('参数 ' + name + ': choices 只适用于 enum 类型')
    choices = body['choices']
    if not isinstance(choices, list) or not choices:
        raise ParamError('参数 ' + name + ': choices 必须是非空字符串数组')
    if len(choices) > MAX_CHOICES:
        raise ParamError('参数 ' + name + ': choices 最多 ' + str(MAX_CHOICES) + ' 项')
    seen = set()
    for item in choices:
        if not isinstance(item, str):
            raise ParamError('参数 ' + name + ': choices 只能包含字符串')
        _check_text(item, '参数 ' + name + ': choices 选项')
        if item in seen:
            raise ParamError('参数 ' + name + ': choices 不能包含重复项: ' + repr(item))
        seen.add(item)


def validate_defs(raw):
    '''Validate one paramDefs object and return a copy of its entries (no fields added).'''
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise ParamError('paramDefs 必须是对象')
    if len(raw) > MAX_PARAMS:
        raise ParamError('paramDefs 最多 ' + str(MAX_PARAMS) + ' 个参数')
    result = {}
    for raw_name, raw_body in raw.items():
        name = _check_name(raw_name)
        if not isinstance(raw_body, Mapping):
            raise ParamError('参数 ' + name + ': 定义必须是对象')
        for key in raw_body:
            if not isinstance(key, str) or key not in _DEF_FIELDS:
                raise ParamError('参数 ' + name + ': 未知字段 ' + repr(key))
        if 'type' not in raw_body:
            raise ParamError('参数 ' + name + ': 缺少 type')
        typ = raw_body['type']
        if not isinstance(typ, str) or typ not in PARAM_TYPES:
            raise ParamError('参数 ' + name + ': type 必须是 ' + '/'.join(PARAM_TYPES) + ' 之一')
        body = dict(raw_body)
        if 'description' in body:
            if body['description'] is None:
                raise ParamError('参数 ' + name + ': description 不能为 null')
            try:
                _check_text(body['description'], '参数 ' + name + ': description')
            except ValueError as exc:
                raise ParamError(str(exc)) from None
        has_default = 'default' in body
        if 'required' in body:
            required = body['required']
            if type(required) is not bool:
                raise ParamError('参数 ' + name + ': required 必须是布尔值')
            if required and has_default:
                raise ParamError('参数 ' + name + ': required:true 不能同时声明 default')
            if not required and not has_default:
                raise ParamError('参数 ' + name + ': required:false 必须同时声明 default')
        if typ == 'enum' and 'choices' not in body:
            raise ParamError('参数 ' + name + ': enum 类型需要非空的 choices')
        _check_choices(name, body)
        _check_bounds(name, typ, body)
        if has_default:
            _validate_value(name, typ, body['default'], body, 'default')
        result[name] = copy.deepcopy(body)
    return result


def _copy_value(value):
    if isinstance(value, list):
        return [_copy_value(item) for item in value]
    if isinstance(value, dict):
        return {key: _copy_value(item) for key, item in value.items()}
    return value


def resolve_ref(value, outer=None):
    '''Resolve {"$param": "name"} against the direct parent's values.'''
    if isinstance(value, Mapping):
        if set(value.keys()) != {'$param'}:
            raise ParamError('参数引用必须恰好是 {"$param": 参数名}')
        ref = value['$param']
        if not isinstance(ref, str) or not ref:
            raise ParamError('参数引用名必须是非空字符串')
        if ref in _RESERVED_NAMES or _NAME_PATTERN.fullmatch(ref) is None:
            raise ParamError('参数引用名不合法: ' + repr(ref))
        if not isinstance(outer, Mapping) or ref not in outer:
            raise ParamError('引用的参数 ' + ref + ' 不存在于直接上级作用域')
        resolved = outer[ref]
        if resolved is None:
            raise ParamError('引用的参数 ' + ref + ' 不能为 null')
        return _copy_value(resolved)
    if isinstance(value, list):
        return _copy_value(value)
    if value is None:
        raise ParamError('参数值不能为 null')
    return value


def resolve_params(defs, values, outer=None):
    '''Resolve one complete instance value mapping; returns JSON values with defaults filled.'''
    validated = validate_defs(defs)
    if not isinstance(values, Mapping):
        raise ParamError('参数值必须是对象')
    for key in values:
        if not isinstance(key, str):
            raise ParamError('参数名必须是字符串，收到 ' + repr(key))
    for key in values:
        if key not in validated:
            raise ParamError('未知参数: ' + key)
    if outer is not None and not isinstance(outer, Mapping):
        raise ParamError('outer 必须是上级已解析值对象')
    resolved = {}
    for name, body in validated.items():
        if name in values:
            raw = values[name]
            if isinstance(raw, Mapping):
                try:
                    value = resolve_ref(raw, outer)
                except ValueError as exc:
                    raise ParamError('参数 ' + name + ': ' + str(exc)) from None
            else:
                value = raw
            if value is None:
                raise ParamError('参数 ' + name + ': 参数值不能为 null')
            value = _validate_value(name, str(body['type']), value, body, '参数值')
            resolved[name] = _copy_value(value)
        elif 'default' in body:
            default_value = _copy_value(body['default'])
            if str(body['type']) == 'float' and isinstance(default_value, int) and not isinstance(default_value, bool):
                default_value = float(default_value)
            resolved[name] = default_value
        else:
            raise ParamError('参数 ' + name + ': 缺少必填参数值')
    return resolved


def validate_param_values_shape(raw, *, label='params'):
    '''技能用的轻量形状校验（不替代 resolve_params）：对象、键名、无 null、引用形状。'''
    if not isinstance(raw, Mapping):
        raise ParamError(label + ' 必须是对象（参数名 -> 值或 {"$param": "上级参数名"}）')
    out = {}
    for key, value in raw.items():
        if not isinstance(key, str) or PARAM_NAME_RE.fullmatch(key) is None or keyword.iskeyword(key) or key in RESERVED_NAMES:
            raise ParamError(label + ' 含非法参数名: ' + repr(key))
        if value is None:
            raise ParamError(label + '.' + key + ' 不能为 null；删除参数请移除该键或用 delete 操作')
        if isinstance(value, Mapping):
            if set(value.keys()) != {'$param'}:
                raise ParamError(label + '.' + key + ' 的引用必须是恰好 {"$param": "上级参数名"} 的对象')
            ref = value.get('$param')
            if not valid_param_name(ref):
                raise ParamError(label + '.' + key + ' 引用了非法参数名: ' + repr(ref))
            out[key] = {'$param': ref}
        elif isinstance(value, list):
            for item in value:
                if item is None or isinstance(item, (Mapping, list)):
                    raise ParamError(label + '.' + key + ' 的数组只能包含非 null 标量')
            out[key] = copy.deepcopy(value)
        elif isinstance(value, float):
            if not math.isfinite(value):
                raise ParamError(label + '.' + key + ' 含非有限数')
            out[key] = value
        elif isinstance(value, (str, bool, int)):
            out[key] = value
        else:
            raise ParamError(label + '.' + key + ' 的值类型不受支持: ' + type(value).__name__)
    return out


__all__ = [
    'MAX_DESCRIPTION', 'MAX_PARAMS', 'MAX_SAFE_INTEGER', 'MAX_TEXT_CHARS', 'MAX_INTS_ITEMS', 'MAX_CHOICES',
    'MAX_SYMBOL_CHARS', 'SAFE_INT', 'MAX_INTS', 'DEF_TYPES', 'DEF_FIELDS', 'PARAM_TYPES',
    'RESERVED_NAMES', 'PARAM_NAME_RE', 'ParamError', 'validate_description', 'valid_param_name',
    'valid_symbol', 'validate_param_values_shape', 'validate_defs', 'resolve_ref', 'resolve_params',
]
