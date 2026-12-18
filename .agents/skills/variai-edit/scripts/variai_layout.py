#!/usr/bin/env python3
'''离线布局 sidecar 核验与生成：variai_build.py 同目录导入的库模块。

只提供 layout_bytes(doc, raw, *, allow_stale_model=False) -> bytes。
依据发布版 layout_store.py 的布局 v1 合约与前端原生键：严格验证版本、大小、
嵌套深度、位置/连线键、坐标有限性、线型与折点，并用与发布版一致的
_scope_structure 算法从模型文档计算 model = "sha256:" + sha256(...)[:16]。
任何无效条目都抛 ValueError（LayoutError 是其子类），绝不静默忽略。
子图边界连线的原生键无法仅凭文档精确核对边界序号/变量，因此一律拒绝。
本模块不读写文件、不访问网络、不 import vari_ai，也不执行自定义算子源码。
'''
from __future__ import annotations

import hashlib
import json
import math
import sys
from typing import Any

LAYOUT_VERSION = 1
MAX_LAYOUT_BYTES = 256 * 1024
MAX_LAYOUT_DEPTH = 32
FINGERPRINT_PREFIX = 'sha256:'
POSITION_KINDS = ('module', 'subgraph', 'variable')
STYLE_MODES = ('straight', 'elbow', 'curve')


class LayoutError(ValueError):
    '''布局无效。继承自 ValueError，调用方只需捕获 ValueError。'''


# --- 与发布版 layout_store._scope_structure / model_fingerprint 一致 ---------


def _is_scope(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and isinstance(value.get('variables'), dict)
        and isinstance(value.get('modules'), dict)
    )


def _is_subgraph_node(node: Any) -> bool:
    return _is_scope(node) and 'op' not in node


def _valid_name(name: Any) -> bool:
    return isinstance(name, str) and name != ''


def _scope_structure(scope: Any) -> dict[str, Any]:
    '''布局相关结构：变量名、模块/子图类型、叶模块有序端口、嵌套作用域。'''
    if not isinstance(scope, dict):
        return {'v': [], 'm': {}}
    variables = scope.get('variables')
    var_names = sorted(variables.keys()) if isinstance(variables, dict) else []
    modules_out: dict[str, Any] = {}
    modules = scope.get('modules')
    if isinstance(modules, dict):
        for name in sorted(modules.keys()):
            node = modules[name]
            if not isinstance(node, dict):
                continue
            if _is_subgraph_node(node):
                modules_out[name] = {'k': 's', 'c': _scope_structure(node)}
            else:
                inputs = node.get('inputs')
                outputs = node.get('outputs')
                modules_out[name] = {
                    'k': 'm',
                    'i': [str(v) for v in inputs] if isinstance(inputs, list) else [],
                    'o': [str(v) for v in outputs] if isinstance(outputs, list) else [],
                }
    return {'v': var_names, 'm': modules_out}


def model_fingerprint(doc: dict) -> str:
    '''按发布版算法返回布局结构指纹 sha256:<16 位十六进制>。'''
    if not isinstance(doc, dict):
        raise LayoutError('模型文档必须是 JSON 对象，无法计算布局指纹')
    text = json.dumps(
        _scope_structure(doc), ensure_ascii=False, sort_keys=True, separators=(',', ':')
    )
    return FINGERPRINT_PREFIX + hashlib.sha256(text.encode('utf-8')).hexdigest()[:16]


# --- 严格 JSON 读取 -------------------------------------------------------------


def _json_within_depth(text: str, limit: int) -> bool:
    '''与发布版相同的括号深度预检（字符串内括号不计）。'''
    depth = 0
    in_string = False
    escaped = False
    for char in text:
        if in_string:
            if escaped:
                escaped = False
            elif char == '\\':
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
        elif char in '[{':
            depth += 1
            if depth > limit:
                return False
        elif char in ']}':
            depth -= 1
    return True


def _reject_non_finite(value: Any, label: str = '布局 JSON') -> None:
    if isinstance(value, float) and not math.isfinite(value):
        raise LayoutError(label + ' 含非有限数: ' + repr(value) + '（坐标与折点必须是有限数）')
    if isinstance(value, dict):
        for item in value.values():
            _reject_non_finite(item, label)
    elif isinstance(value, list):
        for item in value:
            _reject_non_finite(item, label)


def _strict_json(text: str, label: str = '布局 JSON') -> Any:
    def pairs_hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        obj: dict[str, Any] = {}
        for key, value in pairs:
            if key in obj:
                raise LayoutError(label + ' 含重复键: ' + repr(key))
            obj[key] = value
        return obj

    def constant(name: str) -> Any:
        raise LayoutError(label + ' 含非有限数: ' + name + '（不允许 NaN/Infinity）')

    try:
        payload = json.loads(text, object_pairs_hook=pairs_hook, parse_constant=constant)
    except LayoutError:
        raise
    except (ValueError, TypeError, RecursionError) as exc:
        raise LayoutError(label + ' 无效: ' + str(exc)) from None
    _reject_non_finite(payload, label)
    return payload


def _parse_array_key(key: Any, label: str) -> list[Any]:
    if not isinstance(key, str):
        raise LayoutError(label + ' 必须是字符串（JSON 数组文本）: ' + repr(key))
    try:
        parsed = json.loads(key)
    except (ValueError, TypeError, RecursionError) as exc:
        raise LayoutError(label + ' 不是合法 JSON 数组: ' + repr(key) + '（' + str(exc) + '）') from None
    if not isinstance(parsed, list):
        raise LayoutError(label + ' 解析后必须是 JSON 数组: ' + repr(key))
    return parsed


# --- 文档引用校验 ---------------------------------------------------------------


def _scope_chain(doc: Any, path: Any, label: str) -> list[dict[str, Any]]:
    if not _is_scope(doc):
        raise LayoutError(label + ' 无法解析作用域：模型顶层不是 v2 作用域（需要 variables/modules 对象）')
    if not isinstance(path, list):
        raise LayoutError(label + ' 的作用域路径必须是数组')
    chain: list[dict[str, Any]] = [doc]
    scope = doc
    for segment in path:
        if not isinstance(segment, str) or segment == '':
            raise LayoutError(label + ' 的作用域路径含非法段（必须是非空字符串）: ' + repr(segment))
        modules = scope.get('modules')
        if not isinstance(modules, dict) or segment not in modules:
            raise LayoutError(label + ' 指向不存在的子图作用域: ' + repr(segment))
        node = modules[segment]
        if not _is_subgraph_node(node):
            raise LayoutError(label + ' 的作用域段不是普通子图: ' + repr(segment))
        chain.append(node)
        scope = node
    return chain


def _check_position_key(doc: Any, key: Any) -> None:
    label = 'positions 键 ' + repr(key)
    parsed = _parse_array_key(key, 'positions 键')
    if len(parsed) < 2:
        raise LayoutError(label + ' 必须形如 [作用域路径..., kind, name]，至少 2 项')
    kind, name = parsed[-2], parsed[-1]
    if kind not in POSITION_KINDS:
        raise LayoutError(label + ' 的 kind 必须是 module|subgraph|variable，收到 ' + repr(kind))
    if not _valid_name(name):
        raise LayoutError(label + ' 的 name 必须是非空字符串')
    path = parsed[:-2]
    for segment in path:
        if not isinstance(segment, str):
            raise LayoutError(label + ' 的作用域路径段必须是字符串: ' + repr(segment))
    chain = _scope_chain(doc, path, label)
    scope = chain[-1]
    modules = scope.get('modules')
    if not isinstance(modules, dict):
        raise LayoutError(label + ' 所在作用域缺少 modules 对象')
    if kind == 'variable':
        if not any(
            isinstance(item.get('variables'), dict) and name in item['variables']
            for item in chain
        ):
            raise LayoutError(label + ' 引用的变量在当前作用域及其外层均未声明: ' + repr(name))
        return
    if name not in modules:
        raise LayoutError(label + ' 引用的模块不存在: ' + repr(name))
    node = modules[name]
    if kind == 'subgraph':
        if not _is_subgraph_node(node):
            raise LayoutError(label + ' 声明为 subgraph，但目标是算子节点: ' + repr(name))
    else:
        if not (isinstance(node, dict) and not _is_subgraph_node(node)):
            raise LayoutError(label + ' 声明为 module，但目标是子图: ' + repr(name))


def _check_edge_key(doc: Any, key: Any) -> None:
    label = 'edgeStyles 键 ' + repr(key)
    parsed = _parse_array_key(key, 'edgeStyles 键')
    if len(parsed) != 5:
        raise LayoutError(label + ' 必须恰好 5 项: [作用域路径, 模块名, inputs|outputs, 端口下标, 变量名]')
    path, module_name, kind, index, variable = parsed
    if not isinstance(path, list):
        raise LayoutError(label + ' 的第 1 项必须是作用域路径数组')
    for segment in path:
        if not isinstance(segment, str):
            raise LayoutError(label + ' 的作用域路径段必须是字符串: ' + repr(segment))
    if not _valid_name(module_name):
        raise LayoutError(label + ' 的模块名必须是非空字符串')
    if kind not in ('inputs', 'outputs'):
        raise LayoutError(label + ' 的端口方向必须是 inputs|outputs，收到 ' + repr(kind))
    if isinstance(index, bool) or not isinstance(index, int) or index < 0:
        raise LayoutError(label + ' 的端口下标必须是非负整数，收到 ' + repr(index))
    if not _valid_name(variable):
        raise LayoutError(label + ' 的变量名必须是非空字符串')
    chain = _scope_chain(doc, path, label)
    modules = chain[-1].get('modules')
    if not isinstance(modules, dict) or module_name not in modules:
        raise LayoutError(label + ' 引用的模块不存在: ' + repr(module_name))
    node = modules[module_name]
    if _is_subgraph_node(node):
        raise LayoutError(
            label + ' 指向子图边界端口：子图边界由内部读写派生，离线无法按文档精确核对边界序与变量，拒绝猜测；'
            '请删除该条目（子图边界连线样式由网页管理）。'
        )
    if not isinstance(node, dict):
        raise LayoutError(label + ' 引用的模块不是对象: ' + repr(module_name))
    ports = node.get(kind)
    if not isinstance(ports, list):
        raise LayoutError(label + ' 引用的模块没有 ' + kind + ' 端口数组')
    if index >= len(ports):
        raise LayoutError(label + ' 的端口下标越界: ' + repr(index) + '，实际 ' + kind + ' 端口数 ' + str(len(ports)))
    if ports[index] != variable:
        raise LayoutError(
            label + ' 的变量与文档端口不一致: 端口 ' + kind + '[' + str(index) + '] 是 ' + repr(ports[index])
            + '，键中写的是 ' + repr(variable)
        )


# --- 值与样式清洗（保留数字原值，与发布版保存一致） ------------------------------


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


def _clean_point(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise LayoutError(label + ' 必须是含 x、y 的坐标对象')
    extra = sorted(set(value) - {'x', 'y'})
    if extra:
        raise LayoutError(label + ' 含未知字段: ' + ', '.join(extra))
    if 'x' not in value or 'y' not in value:
        raise LayoutError(label + ' 必须同时包含 x 与 y')
    for axis in ('x', 'y'):
        if not _is_finite_number(value[axis]):
            raise LayoutError(label + '.' + axis + ' 必须是有限数（不能是布尔、字符串、NaN 或 Infinity）: ' + repr(value[axis]))
    return {'x': value['x'], 'y': value['y']}


def _clean_style(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise LayoutError(label + ' 必须是对象 {mode, points?}')
    extra = sorted(set(value) - {'mode', 'points'})
    if extra:
        raise LayoutError(label + ' 含未知字段: ' + ', '.join(extra))
    if 'mode' not in value:
        raise LayoutError(label + ' 缺少 mode（straight|elbow|curve；自动走线请删除该条目）')
    mode = value['mode']
    if not isinstance(mode, str) or mode not in STYLE_MODES:
        raise LayoutError(label + '的 mode 必须是 straight|elbow|curve，收到 ' + repr(mode))
    clean: dict[str, Any] = {'mode': mode}
    if 'points' in value:
        points = value['points']
        if not isinstance(points, list):
            raise LayoutError(label + '.points 必须是坐标数组')
        clean['points'] = [
            _clean_point(point, label + '.points[' + str(i) + ']')
            for i, point in enumerate(points)
        ]
    return clean


# --- 对外合约 -------------------------------------------------------------------


def layout_bytes(doc: dict, raw: bytes, *, allow_stale_model: bool = False) -> bytes:
    '''严格验证布局并返回规范 sidecar 字节。

    doc 是候选 v2 模型文档（dict）；raw 是布局 JSON 的 UTF-8 字节。
    raw 可省略 positions 和 edgeStyles（视为空对象），可省略 model（由 doc 派生）；
    若给出 model，默认必须等于 doc 的布局结构指纹，否则 ValueError。
    只有继承旧模型布局时调用方才传 allow_stale_model=True：仍要求 model 是字符串，
    但不与其比较，输出写新指纹；其余所有校验照常进行。
    任何问题都抛 LayoutError（ValueError 的子类），不做逐键静默丢弃。
    成功返回规范 UTF-8 JSON 字节，不写文件、不打印。
    '''
    if not isinstance(doc, dict):
        raise LayoutError('模型文档必须是 JSON 对象（dict），无法校验或派生布局')
    if not isinstance(raw, (bytes, bytearray, memoryview)):
        raise LayoutError('布局内容必须是 bytes（UTF-8 编码的 JSON 字节），收到 ' + type(raw).__name__)
    data = bytes(raw)
    if len(data) > MAX_LAYOUT_BYTES:
        raise LayoutError('布局文件过大: ' + str(len(data)) + ' 字节，上限 ' + str(MAX_LAYOUT_BYTES) + ' 字节')
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError as exc:
        raise LayoutError('布局文件不是有效 UTF-8: ' + str(exc)) from None
    if text.startswith('\ufeff'):
        raise LayoutError('布局文件带 UTF-8 BOM；请保存为无 BOM 的 UTF-8（发布版布局读取会拒绝 BOM）')
    if not _json_within_depth(text, MAX_LAYOUT_DEPTH):
        raise LayoutError('布局文件嵌套层级过深（上限 ' + str(MAX_LAYOUT_DEPTH) + ' 层）')
    payload = _strict_json(text, '布局 JSON')
    if not isinstance(payload, dict):
        raise LayoutError('布局顶层必须是 JSON 对象')
    extra = sorted(set(payload) - {'version', 'model', 'positions', 'edgeStyles'})
    if extra:
        raise LayoutError('布局包含未知顶层字段: ' + ', '.join(extra))
    if 'version' not in payload:
        raise LayoutError('布局缺少 version（仅支持整数 ' + str(LAYOUT_VERSION) + '）')
    version = payload['version']
    if type(version) is not int or version != LAYOUT_VERSION:
        raise LayoutError('布局版本不兼容：仅支持整数 ' + str(LAYOUT_VERSION) + '，收到 ' + repr(version))
    derived = model_fingerprint(doc)
    if 'model' in payload:
        stored_model = payload['model']
        if not isinstance(stored_model, str):
            raise LayoutError('布局 model 必须是字符串指纹（' + FINGERPRINT_PREFIX + '…）或省略，收到 ' + repr(stored_model))
        if not allow_stale_model and stored_model != derived:
            raise LayoutError(
                '布局 model 指纹与当前模型结构不匹配（布局来自旧模型或已损坏）: 收到 '
                + repr(stored_model) + '，当前应为 ' + repr(derived)
            )
    raw_positions = payload.get('positions', {})
    raw_styles = payload.get('edgeStyles', {})
    if not isinstance(raw_positions, dict):
        raise LayoutError('布局 positions 必须是对象（键为原生位置键，值为 {x, y}）')
    if not isinstance(raw_styles, dict):
        raise LayoutError('布局 edgeStyles 必须是对象（键为原生连线键，值为 {mode, points?}）')
    positions: dict[str, dict[str, Any]] = {}
    for key, value in raw_positions.items():
        _check_position_key(doc, key)
        label = 'positions[' + json.dumps(key, ensure_ascii=False) + ']'
        positions[key] = _clean_point(value, label)
    styles: dict[str, dict[str, Any]] = {}
    for key, value in raw_styles.items():
        _check_edge_key(doc, key)
        label = 'edgeStyles[' + json.dumps(key, ensure_ascii=False) + ']'
        styles[key] = _clean_style(value, label)
    out = {
        'version': LAYOUT_VERSION,
        'model': derived,
        'positions': positions,
        'edgeStyles': styles,
    }
    text = json.dumps(out, ensure_ascii=False, allow_nan=False, indent=2) + '\n'
    encoded = text.encode('utf-8')
    if len(encoded) > MAX_LAYOUT_BYTES:
        text = json.dumps(out, ensure_ascii=False, allow_nan=False, separators=(',', ':')) + '\n'
        encoded = text.encode('utf-8')
        if len(encoded) > MAX_LAYOUT_BYTES:
            raise LayoutError('布局数据过大: 规范化后 ' + str(len(encoded)) + ' 字节，上限 ' + str(MAX_LAYOUT_BYTES) + ' 字节')
    return encoded


# --- 仅帮助：本模块不是独立编辑工具 ---------------------------------------------


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args in (['--help'], ['-h']):
        sys.stdout.write(json.dumps({
            'ok': True,
            'name': 'variai_layout.py',
            'kind': 'library',
            'usage': '由同目录 variai_build.py import 并调用 layout_bytes(doc: dict, raw: bytes, *, allow_stale_model: bool = False) -> bytes；本身不是命令行编辑工具。',
            'description': '严格校验布局 sidecar v1（版本、大小、深度、原生位置/连线键、文档引用、有限坐标、straight|elbow|curve 与折点），从模型文档派生 sha256:<16hex> 结构指纹并返回规范布局字节。无效输入抛 ValueError；子图边界连线条目拒绝猜测。',
            'issues': [],
        }, ensure_ascii=True) + '\n')
        return 0
    sys.stdout.write(json.dumps({
        'ok': False,
        'error': 'variai_layout.py 是库模块，不提供独立命令行；请用 variai_build.py preview/apply 的 --layout，或加 --help 查看说明。',
        'issues': [],
    }, ensure_ascii=True) + '\n')
    return 2


if __name__ == '__main__':
    raise SystemExit(main())
