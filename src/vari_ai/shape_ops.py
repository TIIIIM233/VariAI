"""Restricted Python shape functions: parse, statically check, evaluate, install.

The web editor lets a user declare a new operator with one tiny function::

    def RowSum(x):
        return x[:-1]

That is a shape declaration, not general Python.  This module parses the text
with ast.parse only, checks a strict whitelist of expression forms and their
static types, and then interprets the small AST as data: parameter names stand
for input shape tuples, integers for dimensions, subscripts and slices for
selecting dimensions, tuples for literal shapes, and + for concatenating two
shape tuples.  Source text is never run, compiled, imported or passed to any
interpreter, and no third-party dependency is involved.

Limits are deliberately small (source size, lines, AST nodes, parameter count,
tuple size, literal size and rank) so a shape declaration stays a declaration.
Every rejection carries a stable code and, when the source itself is at fault,
a 1-based line and column.
"""

from __future__ import annotations

import ast
import keyword
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType

from .errors import ShapeError, WireError
from .module import Module, registered
from .shape import Shape, resolve_dim

MAX_SOURCE_CHARS = 4096
MAX_LINES = 120
MAX_AST_NODES = 200
MAX_PARAMS = 8
MAX_OP_NAME = 32
MAX_TUPLE_ITEMS = 64
MAX_DIM_LITERAL = 1_000_000
MAX_RANK = 64

_DEF_NODES = (ast.FunctionDef, ast.AsyncFunctionDef)
_DEF_LABELS = {
    ast.Import: "import",
    ast.ImportFrom: "from ... import",
    ast.ClassDef: "class",
    ast.For: "for 循环",
    ast.AsyncFor: "async for 循环",
    ast.While: "while 循环",
    ast.If: "if 条件",
    ast.With: "with 语句",
    ast.AsyncWith: "async with 语句",
    ast.Try: "try 语句",
    ast.Raise: "raise 语句",
    ast.Assert: "assert 语句",
    ast.Global: "global 语句",
    ast.Nonlocal: "nonlocal 语句",
    ast.Delete: "del 语句",
    ast.Pass: "pass 语句",
    ast.Expr: "表达式语句",
    ast.Assign: "赋值",
    ast.AugAssign: "增量赋值",
    ast.AnnAssign: "类型注解赋值",
    ast.Call: "函数调用",
    ast.Attribute: "属性访问",
    ast.Lambda: "lambda",
    ast.IfExp: "条件表达式",
    ast.Compare: "比较",
    ast.BoolOp: "逻辑运算",
    ast.List: "列表",
    ast.Dict: "字典",
    ast.Set: "集合",
    ast.ListComp: "列表推导",
    ast.SetComp: "集合推导",
    ast.DictComp: "字典推导",
    ast.GeneratorExp: "生成器表达式",
    ast.Yield: "yield",
    ast.YieldFrom: "yield from",
    ast.Await: "await",
    ast.JoinedStr: "f-string",
    ast.Starred: "星号展开",
    ast.NamedExpr: "海象运算符",
    ast.UnaryOp: "一元运算",
    ast.BinOp: "二元运算",
    ast.Subscript: "下标",
}


class ShapeOpError(Exception):
    """One rejected shape op, with a stable code and optional location.

    code is one of syntax, unsupported, limit, name, arity, index, shape,
    input or op-exists.  line and column are 1-based when the source is at
    fault.  path names a non-source location such as 输入 1.
    """

    def __init__(
        self,
        code: str,
        message: str,
        *,
        line: int | None = None,
        column: int | None = None,
        path: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.line = line
        self.column = column
        self.path = path


@dataclass(frozen=True)
class ShapeOp:
    """One validated shape declaration: its op name, parameter order and source."""

    name: str
    params: tuple[str, ...]
    source: str


_INSTALLED: dict[str, ShapeOp] = {}


def installed_shape_ops() -> Mapping[str, ShapeOp]:
    """Return a read-only snapshot of the shape ops installed in this process."""
    return MappingProxyType(dict(_INSTALLED))


# --- locating helpers -------------------------------------------------------


def _valid_name(name: str) -> bool:
    if not name or not ("A" <= name[0] <= "Z" or "a" <= name[0] <= "z"):
        return False
    for char in name[1:]:
        if not (
            "A" <= char <= "Z"
            or "a" <= char <= "z"
            or "0" <= char <= "9"
            or char == "_"
        ):
            return False
    return True


def definition_position(source: str) -> tuple[int, int]:
    """Return the 1-based line and column of the top-level def in source."""
    try:
        tree = ast.parse(source, mode="exec")
    except (SyntaxError, ValueError, MemoryError, RecursionError):
        return (1, 1)
    for node in tree.body:
        if isinstance(node, _DEF_NODES):
            return (node.lineno, node.col_offset + 1)
    return (1, 1)


def _node_error(
    code: str, message: str, node: ast.AST | None, *, path: str | None = None
) -> ShapeOpError:
    if node is None:
        return ShapeOpError(code, message, path=path)
    line = getattr(node, "lineno", None)
    column = getattr(node, "col_offset", None)
    if column is not None:
        column += 1
    return ShapeOpError(code, message, line=line, column=column, path=path)


def _label(node: ast.AST) -> str:
    text = _DEF_LABELS.get(type(node))
    if text is not None:
        return f"{text}（{type(node).__name__}）"
    return type(node).__name__


# --- parsing and static checks ---------------------------------------------


def _check_limits(source: str) -> None:
    if len(source) > MAX_SOURCE_CHARS:
        last = source.rfind("\n", 0, MAX_SOURCE_CHARS)
        line = source.count("\n", 0, MAX_SOURCE_CHARS) + 1
        column = MAX_SOURCE_CHARS + 1 if last < 0 else MAX_SOURCE_CHARS - last
        raise ShapeOpError(
            "limit",
            f"源码过长（上限 {MAX_SOURCE_CHARS} 字符）",
            line=line,
            column=column,
        )
    lines = source.splitlines()
    if len(lines) > MAX_LINES:
        raise ShapeOpError(
            "limit",
            f"源码行数过多（上限 {MAX_LINES} 行）",
            line=MAX_LINES + 1,
            column=1,
        )


def _check_node_count(tree: ast.Module) -> None:
    nodes = list(ast.walk(tree))
    if len(nodes) > MAX_AST_NODES:
        for node in nodes[MAX_AST_NODES:]:
            if hasattr(node, "lineno"):
                raise _node_error(
                    "limit", f"AST 节点过多（上限 {MAX_AST_NODES} 个）", node
                )
        raise ShapeOpError(
            "limit", f"AST 节点过多（上限 {MAX_AST_NODES} 个）", line=1, column=1
        )


def _parse_source(source: str, *, check_registry: bool) -> tuple[ShapeOp, ast.Module]:
    if not isinstance(source, str):
        raise ShapeOpError("syntax", "源码必须是字符串", line=1, column=1)
    _check_limits(source)
    try:
        tree = ast.parse(source, mode="exec")
    except SyntaxError as exc:
        message = exc.msg or "语法错误"
        code = "name" if "duplicate argument" in message else "syntax"
        raise ShapeOpError(
            code,
            f"Python 语法错误: {message}",
            line=exc.lineno or 1,
            column=exc.offset or 1,
        ) from None
    except (ValueError, TypeError, MemoryError, RecursionError) as exc:
        raise ShapeOpError(
            "syntax", f"无法解析源码: {exc}", line=1, column=1
        ) from None
    _check_node_count(tree)
    op, def_node = _parse_module(tree, source)
    if check_registry and op.name in registered():
        raise _node_error("op-exists", f"算子名已存在: {op.name}", def_node)
    return op, tree


def _parse_module(tree: ast.Module, source: str) -> tuple[ShapeOp, ast.AST]:
    body = tree.body
    if not body:
        raise ShapeOpError(
            "syntax", "源码必须包含一个顶层 def 函数", line=1, column=1
        )
    first = body[0]
    if not isinstance(first, ast.FunctionDef):
        raise _node_error(
            "unsupported",
            f"顶层只允许一个 def 函数，收到 {_label(first)}",
            first,
        )
    if len(body) > 1:
        raise _node_error(
            "unsupported", "顶层只允许一个 def 函数", body[1]
        )
    return _parse_function(first, source), first


def _parse_function(node: ast.FunctionDef, source: str) -> ShapeOp:
    if node.decorator_list:
        raise _node_error("unsupported", "不支持装饰器", node.decorator_list[0])
    if node.returns is not None or getattr(node, "type_comment", None):
        raise _node_error("unsupported", "不支持返回类型注解", node)
    # PEP 695 generic signatures (def f[T](...)) are not part of the subset.
    # getattr keeps this module importable and runnable on pre-3.12 Pythons,
    # where the syntax is already a SyntaxError before this check.
    type_params = getattr(node, "type_params", ())
    if type_params:
        target = type_params[0]
        if getattr(target, "lineno", None) is None:
            target = node
        raise _node_error(
            "unsupported", "不支持泛型类型参数（PEP 695）", target
        )
    name = node.name
    if len(name) > MAX_OP_NAME:
        raise _node_error(
            "name", f"函数名过长（上限 {MAX_OP_NAME} 字符）", node
        )
    if not _valid_name(name) or keyword.iskeyword(name):
        raise _node_error(
            "name",
            f"函数名不合法（需匹配 [A-Za-z][A-Za-z0-9_]{{0,31}}）: {name}",
            node,
        )

    args = node.args
    if (
        args.posonlyargs
        or args.vararg is not None
        or args.kwonlyargs
        or args.kwarg is not None
        or args.defaults
        or any(default is not None for default in args.kw_defaults)
        or any(arg.annotation is not None for arg in args.args)
        or any(getattr(arg, "type_comment", None) for arg in args.args)
    ):
        raise _node_error(
            "unsupported",
            "形参只允许普通位置参数列表，不支持默认值、注解、*args、**kwargs 或 /",
            node,
        )

    params: list[str] = []
    seen: set[str] = set()
    for arg in args.args:
        if arg.arg in seen:
            raise _node_error("name", f"形参名重复: {arg.arg}", arg)
        seen.add(arg.arg)
        params.append(arg.arg)
    if not params:
        raise _node_error("arity", "形状函数至少需要 1 个形参", node)
    if len(params) > MAX_PARAMS:
        raise _node_error(
            "limit", f"形参过多（上限 {MAX_PARAMS} 个）", node
        )

    body = node.body
    if len(body) != 1 or not isinstance(body[0], ast.Return):
        for statement in body:
            if not isinstance(statement, ast.Return):
                raise _node_error(
                    "unsupported",
                    f"函数体只允许一条 return，收到 {_label(statement)}",
                    statement,
                )
        raise _node_error(
            "unsupported", "函数体只允许一条 return", body[1]
        )
    ret = body[0]
    if ret.value is None:
        raise _node_error("shape", "函数必须返回一个形状元组", ret)
    checker = _StaticChecker(params)
    result_type = checker.check(ret.value)
    if result_type != "shape":
        raise _node_error(
            "shape",
            "return 必须返回一个形状元组（不能返回单个维度或字面量）",
            ret.value,
        )
    return ShapeOp(name=name, params=tuple(params), source=source)


class _StaticChecker:
    """Type-check the whitelisted expression grammar without evaluating it.

    Every expression has type shape (a tuple of dimensions) or dim (a single
    dimension).  Subscripts check their base and bounds; + requires two shape
    tuples; a return value must be a shape tuple.  Constants are only positive
    integers and only appear as shape items or as slice/index bounds, which
    the dedicated helpers validate.
    """

    def __init__(self, params: Sequence[str]) -> None:
        self._params = frozenset(params)

    def check(self, node: ast.AST) -> str:
        if isinstance(node, ast.Name):
            if node.id not in self._params:
                raise _node_error(
                    "unsupported",
                    f"只允许引用形参，未知名称: {node.id}",
                    node,
                )
            return "shape"
        if isinstance(node, ast.Constant):
            self._check_dim_value(node)
            return "dim"
        if isinstance(node, ast.Tuple):
            if len(node.elts) > MAX_TUPLE_ITEMS:
                raise _node_error(
                    "limit",
                    f"形状元组最多 {MAX_TUPLE_ITEMS} 项",
                    node,
                )
            for element in node.elts:
                self._check_dim_element(element)
            return "shape"
        if isinstance(node, ast.Subscript):
            return self._check_subscript(node)
        if isinstance(node, ast.BinOp):
            return self._check_binop(node)
        raise _node_error(
            "unsupported", f"不支持的语法: {_label(node)}", node
        )

    def _check_dim_value(self, node: ast.Constant) -> int:
        value = node.value
        if isinstance(value, bool) or not isinstance(value, int):
            raise _node_error(
                "unsupported", "维度只允许正整数或下标/切片整数", node
            )
        if value < 1:
            raise _node_error(
                "shape",
                f"维度字面量必须是 1..{MAX_DIM_LITERAL} 的正整数，收到 {value}",
                node,
            )
        if value > MAX_DIM_LITERAL:
            raise _node_error(
                "limit",
                f"维度字面量不能超过 {MAX_DIM_LITERAL}",
                node,
            )
        return value

    def _check_dim_element(self, node: ast.AST) -> None:
        if isinstance(node, ast.Constant):
            self._check_dim_value(node)
            return
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            raise _node_error(
                "shape", "负整数只能用作下标或切片边界", node
            )
        if isinstance(node, ast.Subscript):
            result = self._check_subscript(node)
            if result != "dim":
                raise _node_error(
                    "shape", "元组元素不能是切片（会产生嵌套形状）", node
                )
            return
        if isinstance(node, ast.Tuple):
            raise _node_error("shape", "不支持嵌套元组", node)
        if isinstance(node, ast.BinOp):
            raise _node_error(
                "shape", "元组元素必须是单个维度，不能拼接形状", node
            )
        if isinstance(node, ast.Name):
            raise _node_error(
                "shape", "元组元素必须是单个维度，不能直接放入形状元组", node
            )
        raise _node_error(
            "unsupported", f"不支持的元组元素: {_label(node)}", node
        )

    def _check_subscript(self, node: ast.Subscript) -> str:
        base = self.check(node.value)
        if base != "shape":
            raise _node_error(
                "index", "只有形状元组可以下标；维度不能再次下标", node.value
            )
        part = node.slice
        if isinstance(part, ast.Slice):
            if part.step is not None:
                raise _node_error("unsupported", "切片不支持步长", part.step)
            if part.lower is not None:
                self._check_bound(part.lower)
            if part.upper is not None:
                self._check_bound(part.upper)
            return "shape"
        self._check_index(part)
        return "dim"

    def _check_index(self, node: ast.AST) -> None:
        if isinstance(node, ast.Constant):
            value = node.value
            if isinstance(value, bool) or not isinstance(value, int):
                raise _node_error("unsupported", "下标只允许整数", node)
            if abs(value) > MAX_DIM_LITERAL:
                raise _node_error(
                    "limit", f"下标绝对值不能超过 {MAX_DIM_LITERAL}", node
                )
            return
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            operand = node.operand
            if (
                isinstance(operand, ast.Constant)
                and not isinstance(operand.value, bool)
                and isinstance(operand.value, int)
            ):
                if abs(operand.value) > MAX_DIM_LITERAL:
                    raise _node_error(
                        "limit",
                        f"下标绝对值不能超过 {MAX_DIM_LITERAL}",
                        node,
                    )
                return
            raise _node_error(
                "unsupported", "负下标只允许 -整数", node
            )
        raise _node_error(
            "unsupported", f"下标只允许整数，收到 {_label(node)}", node
        )

    def _check_bound(self, node: ast.AST) -> None:
        if isinstance(node, ast.Constant):
            value = node.value
            if isinstance(value, bool) or not isinstance(value, int):
                raise _node_error("unsupported", "切片边界只允许整数", node)
            if abs(value) > MAX_DIM_LITERAL:
                raise _node_error(
                    "limit", f"切片边界绝对值不能超过 {MAX_DIM_LITERAL}", node
                )
            return
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            operand = node.operand
            if (
                isinstance(operand, ast.Constant)
                and not isinstance(operand.value, bool)
                and isinstance(operand.value, int)
            ):
                if abs(operand.value) > MAX_DIM_LITERAL:
                    raise _node_error(
                        "limit",
                        f"切片边界绝对值不能超过 {MAX_DIM_LITERAL}",
                        node,
                    )
                return
            raise _node_error("unsupported", "切片负边界只允许 -整数", node)
        raise _node_error(
            "unsupported", f"切片边界只允许整数，收到 {_label(node)}", node
        )

    def _check_binop(self, node: ast.BinOp) -> str:
        if not isinstance(node.op, ast.Add):
            raise _node_error(
                "unsupported",
                f"只支持 + 拼接形状元组，收到运算符 {type(node.op).__name__}",
                node,
            )
        left = self.check(node.left)
        right = self.check(node.right)
        if left != "shape" or right != "shape":
            raise _node_error(
                "shape", "+ 只能拼接两个形状元组；整数相加不支持", node
            )
        return "shape"


# --- input shape parsing ----------------------------------------------------


def _split_dims(text: str) -> list[str]:
    """Split on top-level commas so broadcast(B, M) stays one dimension."""
    parts: list[str] = []
    current: list[str] = []
    depth = 0
    for char in text:
        if char == "(":
            depth += 1
            current.append(char)
        elif char == ")":
            depth -= 1
            if depth < 0:
                raise ShapeOpError("input", "输入形状的括号不匹配")
            current.append(char)
        elif char == "," and depth == 0:
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
    if depth != 0:
        raise ShapeOpError("input", "输入形状的括号不匹配")
    parts.append("".join(current))
    return parts


def parse_shape_input(text: str) -> Shape:
    """Parse one comma-separated input shape such as B, N.

    An empty (or whitespace-only) string is the scalar shape ().  Each piece is
    folded with resolve_dim, so integers and symbolic dimension expressions are
    both accepted.
    """
    if not isinstance(text, str):
        raise ShapeOpError("input", "输入形状必须是字符串")
    stripped = text.strip()
    if stripped == "":
        return ()
    dims: list[int | str] = []
    for piece in _split_dims(stripped):
        token = piece.strip()
        if not token:
            raise ShapeOpError("input", f"输入形状包含空维度: {text!r}")
        try:
            dims.append(resolve_dim(token))
        except ShapeError as exc:
            raise ShapeOpError("input", f"输入形状无效: {exc.message}") from None
        except TypeError as exc:
            raise ShapeOpError("input", f"输入形状无效: {exc}") from None
    if len(dims) > MAX_RANK:
        raise ShapeOpError(
            "input", f"输入形状最多 {MAX_RANK} 维，收到 {len(dims)} 维"
        )
    return tuple(dims)


# --- data evaluation --------------------------------------------------------


def _literal_index(node: ast.AST) -> int:
    if (
        isinstance(node, ast.Constant)
        and isinstance(node.value, int)
        and not isinstance(node.value, bool)
    ):
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        operand = node.operand
        if (
            isinstance(operand, ast.Constant)
            and isinstance(operand.value, int)
            and not isinstance(operand.value, bool)
        ):
            return -operand.value
    raise ShapeOpError("unsupported", "下标或切片边界只允许整数字面量")


class _Evaluator:
    """Interpret one already-validated shape function over shape tuples."""

    def __init__(self, tree: ast.Module, op: ShapeOp, shapes: Sequence[Shape]):
        self._tree = tree
        self._op = op
        self._env = dict(zip(op.params, shapes))

    def run(self) -> Shape:
        function = self._tree.body[0]
        ret = function.body[0]
        value = self._interpret(ret.value)
        if not isinstance(value, tuple):
            raise _node_error("shape", "函数必须返回一个形状元组", ret.value)
        if len(value) > MAX_TUPLE_ITEMS:
            raise _node_error(
                "limit", f"输出形状最多 {MAX_TUPLE_ITEMS} 项", ret.value
            )
        resolved: list[int | str] = []
        for dim in value:
            try:
                resolved.append(resolve_dim(dim))
            except ShapeError as exc:
                raise _node_error(
                    "shape", f"输出维度非法: {exc.message}", ret.value
                ) from None
            except TypeError as exc:
                raise _node_error(
                    "shape", f"输出维度非法: {exc}", ret.value
                ) from None
        return tuple(resolved)

    def _interpret(self, node: ast.AST) -> object:
        if isinstance(node, ast.Name):
            return self._env[node.id]
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Tuple):
            return tuple(self._interpret_dim(element) for element in node.elts)
        if isinstance(node, ast.Subscript):
            base = self._interpret(node.value)
            if not isinstance(base, tuple):
                raise _node_error(
                    "index", "只有形状元组可以下标", node.value
                )
            if isinstance(node.slice, ast.Slice):
                return self._slice(base, node.slice)
            index = _literal_index(node.slice)
            original = index
            if index < 0:
                index += len(base)
            if index < 0 or index >= len(base):
                raise _node_error(
                    "index",
                    f"下标 {original} 越界：形状有 {len(base)} 维",
                    node,
                )
            return base[index]
        if isinstance(node, ast.BinOp):
            left = self._interpret(node.left)
            right = self._interpret(node.right)
            if not isinstance(left, tuple) or not isinstance(right, tuple):
                raise _node_error(
                    "shape", "只有形状元组可以拼接", node
                )
            merged = left + right
            if len(merged) > MAX_TUPLE_ITEMS:
                raise _node_error(
                    "limit", f"形状最多 {MAX_TUPLE_ITEMS} 项", node
                )
            return merged
        raise _node_error(
            "unsupported", f"不支持的语法: {_label(node)}", node
        )

    def _interpret_dim(self, node: ast.AST) -> int | str:
        value = self._interpret(node)
        if isinstance(value, bool) or not isinstance(value, (int, str)):
            raise _node_error("shape", "元组元素必须是单个维度", node)
        return value

    @staticmethod
    def _slice(base: tuple, part: ast.Slice) -> tuple:
        length = len(base)
        lower = None if part.lower is None else _literal_index(part.lower)
        upper = None if part.upper is None else _literal_index(part.upper)
        if lower is None:
            start = 0
        elif lower < 0:
            start = max(0, length + lower)
        else:
            start = min(lower, length)
        if upper is None:
            stop = length
        elif upper < 0:
            stop = max(0, length + upper)
        else:
            stop = min(upper, length)
        if stop < start:
            stop = start
        return base[start:stop]


def _coerce_input(index: int, shape: object) -> Shape:
    label = f"输入 {index + 1}"
    if not isinstance(shape, tuple):
        raise ShapeOpError(
            "shape", f"{label} 必须是形状元组", path=label
        )
    if len(shape) > MAX_RANK:
        raise ShapeOpError(
            "limit",
            f"{label} 的秩 {len(shape)} 超过上限 {MAX_RANK}",
            path=label,
        )
    for dim in shape:
        if isinstance(dim, bool) or not isinstance(dim, (int, str)):
            raise ShapeOpError(
                "shape", f"{label} 的维度类型非法", path=label
            )
        if isinstance(dim, int) and dim < 0:
            raise ShapeOpError(
                "shape", f"{label} 的维度不能为负数: {dim}", path=label
            )
    return shape


def evaluate_shape_op(op: ShapeOp, inputs: Sequence[Shape]) -> Shape:
    """Interpret op over input shapes in parameter order.

    The source is re-validated against the whitelist before evaluation, so a
    hand-built ShapeOp cannot smuggle in unchecked syntax.  Failures carry the
    same code/location contract as parsing; input-count and input-shape errors
    point at 输入 / 输入 N.
    """
    if not isinstance(op, ShapeOp):
        raise ShapeOpError("shape", "op 必须是 ShapeOp")
    checked, tree = _parse_source(op.source, check_registry=False)
    if checked.name != op.name or checked.params != op.params:
        raise ShapeOpError(
            "shape", "ShapeOp 与它的源码不一致", line=1, column=1
        )
    raw = tuple(inputs)
    if len(raw) != len(op.params):
        raise ShapeOpError(
            "arity",
            f"{op.name} 需要 {len(op.params)} 个输入形状"
            f"（{', '.join(op.params)}），收到 {len(raw)} 个",
            path="输入",
        )
    shapes = tuple(_coerce_input(index, shape) for index, shape in enumerate(raw))
    return _Evaluator(tree, op, shapes).run()


# --- installing as a Module -------------------------------------------------


def _format_infer_error(op: ShapeOp, exc: ShapeOpError) -> str:
    if exc.line is not None:
        return (
            f"算子 {op.name} 推导失败：第 {exc.line} 行第 {exc.column or 1} 列："
            f"{exc.message}"
        )
    return f"算子 {op.name} 推导失败：{exc.message}"


def _build_module_class(op: ShapeOp) -> type[Module]:
    def __post_init__(self) -> None:
        Module.__post_init__(self)
        if len(self.outputs) != 1:
            raise WireError(
                f"形状算子 {op.name} 必须是 1 个输出，收到 {len(self.outputs)} 个"
            )
        if len(self.inputs) != len(op.params):
            raise WireError(
                f"形状算子 {op.name} 需要 {len(op.params)} 个输入，"
                f"收到 {len(self.inputs)} 个"
            )

    def infer(self) -> None:
        shapes = tuple(port.resolve_shape() for port in self.inputs)
        try:
            shape = evaluate_shape_op(op, shapes)
        except ShapeOpError as exc:
            raise ShapeError(_format_infer_error(op, exc)) from None
        self.set_output(0, shape)

    return type(
        op.name,
        (Module,),
        {
            "__module__": __name__,
            "__doc__": f"Web-registered restricted shape op {op.name!r}.",
            "name": op.name,
            "__post_init__": __post_init__,
            "infer": infer,
        },
    )


def install_shape_op(op: ShapeOp) -> type[Module]:
    """Register op as a config-less Module and return its class.

    Installing the same name and source again is idempotent (the existing
    class is returned).  Any other name conflict raises op-exists and leaves
    the registry untouched.
    """
    if not isinstance(op, ShapeOp):
        raise ShapeOpError("shape", "op 必须是 ShapeOp")
    checked, _ = _parse_source(op.source, check_registry=False)
    if checked.name != op.name or checked.params != op.params:
        raise ShapeOpError(
            "shape", "ShapeOp 与它的源码不一致", line=1, column=1
        )
    installed = _INSTALLED.get(op.name)
    existing_class = registered().get(op.name)
    if installed is not None:
        if installed.source == op.source and existing_class is not None:
            return existing_class
        line, column = definition_position(op.source)
        raise ShapeOpError(
            "op-exists", f"算子名已存在: {op.name}", line=line, column=column
        )
    if existing_class is not None:
        line, column = definition_position(op.source)
        raise ShapeOpError(
            "op-exists",
            f"算子名与已登记模块冲突: {op.name}",
            line=line,
            column=column,
        )
    try:
        cls = _build_module_class(op)
    except WireError as exc:
        line, column = definition_position(op.source)
        raise ShapeOpError(
            "op-exists", exc.message, line=line, column=column
        ) from None
    _INSTALLED[op.name] = op
    return cls


# --- public parsing API -----------------------------------------------------


def parse_shape_op(source: str, *, check_registry: bool = True) -> ShapeOp:
    """Parse and statically validate one shape function.

    The name is also checked against the global module registry, so a
    definition that would collide with a builtin, an --import module or an
    already installed shape op fails here with op-exists.  Internal callers
    that resolve conflicts themselves pass check_registry=False.
    """
    op, _ = _parse_source(source, check_registry=check_registry)
    return op


__all__ = [
    "MAX_AST_NODES",
    "MAX_DIM_LITERAL",
    "MAX_LINES",
    "MAX_OP_NAME",
    "MAX_PARAMS",
    "MAX_RANK",
    "MAX_SOURCE_CHARS",
    "MAX_TUPLE_ITEMS",
    "ShapeOp",
    "ShapeOpError",
    "definition_position",
    "evaluate_shape_op",
    "install_shape_op",
    "installed_shape_ops",
    "parse_shape_input",
    "parse_shape_op",
]
