"""Restricted Python shape functions: parse, statically check, evaluate, install.

The web editor lets a user declare a new operator with one tiny function::

    def RowSum(x):
        return x[:-1]

That is a shape declaration, not general Python.  This module parses the text
with ast.parse only, checks a strict whitelist of statements and expressions
and their static types, and then interprets the small AST as data: parameter
names and locals stand for input shape tuples, dimension expressions or
booleans, subscripts and slices select dimensions, tuples build shapes, + and
+= concatenate shape tuples, and bounded if/for/early-return control flow
chooses between checked branches.  Restricted user source is never run,
compiled, imported or passed to an interpreter; the evaluator itself uses only
the Python standard library, while the in-package symbolic/solver backends may
use an installed positive-integer math library when available and otherwise
keep legacy behavior.

Conditions are only decided when they can be proven: concrete integer
comparisons, structural reflexivity of identical canonical expressions, a
common positive-integer symbolic comparator, and an optional bounded proof
backend.  Symbolic dimensions are treated as positive integers; a possibly-zero
derived divisor is never cancelled or assumed nonzero.  An undecidable symbolic
comparison still raises the same located "condition" error instead of comparing
strings or picking a branch.  Loops, steps, locals,
integers and symbolic expression growth are bounded so a declaration stays a
declaration.  Every rejection carries a stable code and, when the source
itself is at fault, a 1-based line and column.
"""

from __future__ import annotations

import ast
import keyword
from collections import deque
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from types import MappingProxyType

from .errors import ShapeError, UnknownField, WireError
from .module import Module, registered
from .parameters import (
    resolve_params,
    validate_defs,
    validate_description,
)
from .port_schema import normalize_ports, validate_counts
from .shape import Shape, broadcast_shape, resolve_dim

MAX_SOURCE_CHARS = 4096
MAX_LINES = 120
MAX_AST_NODES = 1024
MAX_AST_DEPTH = 400
MAX_PARAMS = 8
MAX_OP_NAME = 32
MAX_TUPLE_ITEMS = 64
MAX_DIM_LITERAL = 1_000_000
MAX_RANK = 64
MAX_EVAL_STEPS = 10_000
MAX_LOOP_LENGTH = 64
MAX_LOCALS = 16
MAX_PARAM_NAME = 32

# Declared parameters (paramDefs) that take part in shape computation.
# The other three types (float, string, enum) are validated and echoed by the
# schema layer but never enter the shape interpreter static environment.
_SHAPE_PARAM_TYPES = frozenset({"int", "dim", "bool", "ints", "dims"})
_PARAM_TYPES = frozenset({"int", "float", "bool", "string", "enum", "ints", "dim", "dims"})
_RESERVED_PARAM_NAMES = frozenset({"__proto__", "constructor", "prototype"})


def _static_param_type(typename: str) -> str:
    """Static type of a declared parameter inside the shape function.

    A dims parameter is an immutable dimension tuple and therefore behaves
    exactly like a shape tuple (len, for, indexing, slicing, concatenation and
    returning all work); its entries may include the -1 placeholder, which is
    rejected only when it reaches an output.
    """
    return "shape" if typename == "dims" else typename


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
    condition, input or op-exists.  line and column are 1-based when the
    source is at fault.  condition marks a comparison or min/max over
    symbolic dimensions that cannot be proven.  path names a non-source
    location such as 输入 1.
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
    """One validated shape declaration: op name, positional inputs, source, and schema.

    params keeps only the positional input names (declared parameters do
    not occupy input ports).  param_defs is the validated paramDefs
    object and description is the validated definition description.
    ports is the normalized dynamic-port declaration for a new-style
    operator, or None for the original single-output contract.  A dynamic
    input operator has no positional names, so its params tuple is empty.
    """

    name: str
    params: tuple[str, ...]
    source: str
    param_defs: dict[str, dict[str, object]] = field(default_factory=dict)
    description: str = ""
    ports: dict[str, dict[str, object]] | None = None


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


def _depth_limit_error() -> ShapeOpError:
    """One stable located error for nesting that slips past the budget."""
    return ShapeOpError(
        "limit",
        f"AST 嵌套过深（上限 {MAX_AST_DEPTH} 层）",
        line=1,
        column=1,
    )


def _check_ast_budget(tree: ast.Module) -> None:
    """Enforce node count and nesting depth in one non-recursive breadth walk.

    Breadth-first order reports a node overrun before deeper nesting would be
    reached.  Every node inherits its nearest located ancestor's line/column
    (operators and context nodes carry no position); ast.Load-style singletons
    are tracked by traversal position, never by object id.
    """
    queue: deque[tuple[ast.AST, int, int, int]] = deque([(tree, 1, 1, 1)])
    count = 0
    while queue:
        node, depth, line, column = queue.popleft()
        if getattr(node, "lineno", None) is not None:
            line = node.lineno
            column = (node.col_offset or 0) + 1
        count += 1
        if count > MAX_AST_NODES:
            raise ShapeOpError(
                "limit",
                f"AST 节点过多（上限 {MAX_AST_NODES} 个）",
                line=line,
                column=column,
            )
        if depth > MAX_AST_DEPTH:
            raise ShapeOpError(
                "limit",
                f"AST 嵌套过深（上限 {MAX_AST_DEPTH} 层）",
                line=line,
                column=column,
            )
        for child in ast.iter_child_nodes(node):
            queue.append((child, depth + 1, line, column))


def _normalise_param_defs(raw: object) -> dict[str, dict[str, object]]:
    """Validate a paramDefs object and return a defensive copy."""
    if isinstance(raw, Mapping):
        for raw_name in raw:
            if (
                not isinstance(raw_name, str)
                or not _valid_name(raw_name)
                or len(raw_name) > MAX_PARAM_NAME
                or keyword.iskeyword(raw_name)
                or raw_name in _RESERVED_PARAM_NAMES
            ):
                raise ShapeOpError(
                    "name",
                    f"参数名不合法: {raw_name!r}",
                    path=f"paramDefs.{raw_name}",
                )
    try:
        validated = validate_defs(raw)
    except ValueError as exc:
        raise ShapeOpError("param", f"paramDefs 无效: {exc}", path="paramDefs") from None
    except TypeError as exc:
        raise ShapeOpError("param", f"paramDefs 无效: {exc}", path="paramDefs") from None
    if not isinstance(validated, Mapping):
        raise ShapeOpError("param", "paramDefs 必须是对象", path="paramDefs")
    defs: dict[str, dict[str, object]] = {}
    for name, body in validated.items():
        if not isinstance(name, str) or not isinstance(body, Mapping):
            raise ShapeOpError(
                "param", f"paramDefs 包含无效定义: {name!r}", path="paramDefs"
            )
        typ = body.get("type")
        if typ not in _PARAM_TYPES:
            raise ShapeOpError(
                "param",
                f"参数 {name} 的类型无效: {typ!r}",
                path=f"paramDefs.{name}",
            )
        defs[name] = dict(body)
    return defs


def _normalise_description(raw: object) -> str:
    """Validate a definition description; explicit null is not a valid value."""
    if raw is None:
        raise ShapeOpError(
            "param", "description 不能为 null；缺省请省略或传空字符串", path="description"
        )
    try:
        text = validate_description(raw)
    except ValueError as exc:
        raise ShapeOpError("param", f"description 无效: {exc}", path="description") from None
    except TypeError as exc:
        raise ShapeOpError("param", f"description 无效: {exc}", path="description") from None
    if not isinstance(text, str):
        raise ShapeOpError("param", "description 必须是字符串", path="description")
    return text


def _declared_types(
    param_defs: Mapping[str, Mapping[str, object]],
) -> dict[str, str]:
    types: dict[str, str] = {}
    for name, body in param_defs.items():
        typ = body.get("type")
        if isinstance(typ, str):
            types[name] = typ
    return types


def _check_param_conflicts(
    input_params: Sequence[str],
    param_defs: Mapping[str, Mapping[str, object]],
) -> None:
    """Reject declared names that collide with inputs, builtins, or Python names."""
    inputs = frozenset(input_params)
    for name, body in param_defs.items():
        if (
            not isinstance(name, str)
            or not _valid_name(name)
            or len(name) > MAX_PARAM_NAME
            or keyword.iskeyword(name)
            or name in _RESERVED_PARAM_NAMES
        ):
            raise ShapeOpError(
                "name", f"参数名不合法: {name!r}", path=f"paramDefs.{name}"
            )
        if name in _BUILTIN_NAMES:
            raise ShapeOpError(
                "name",
                f"参数名不能与内建名冲突: {name}",
                path=f"paramDefs.{name}",
            )
        if name in inputs:
            raise ShapeOpError(
                "name",
                f"参数名不能与输入形参重名: {name}",
                path=f"paramDefs.{name}",
            )
        typ = body.get("type")
        if typ not in _PARAM_TYPES:
            raise ShapeOpError(
                "param",
                f"参数 {name} 的类型无效: {typ!r}",
                path=f"paramDefs.{name}",
            )


def _parse_source(
    source: str,
    *,
    check_registry: bool,
    param_defs: object = None,
    description: object = "",
    ports: object = None,
) -> tuple[ShapeOp, ast.Module]:
    if not isinstance(source, str):
        raise ShapeOpError("syntax", "源码必须是字符串", line=1, column=1)
    _check_limits(source)
    normalised_defs = _normalise_param_defs(param_defs)
    normalised_description = _normalise_description(description)
    normalised_ports: dict[str, dict[str, object]] | None = None
    if ports is not None:
        try:
            normalised_ports = normalize_ports(ports, param_defs=normalised_defs)
        except ValueError as exc:
            field = getattr(exc, "path", None)
            path = field if isinstance(field, str) and field else "ports"
            raise ShapeOpError(
                "param", f"ports 无效: {exc}", path=path
            ) from None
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
    except (RecursionError, MemoryError):
        # CPython 3.12+ reports a parser stack overflow as MemoryError.
        raise _depth_limit_error() from None
    except (ValueError, TypeError) as exc:
        raise ShapeOpError(
            "syntax", f"无法解析源码: {exc}", line=1, column=1
        ) from None
    _check_ast_budget(tree)
    try:
        op, def_node = _parse_module(
            tree, source, normalised_defs, normalised_description, normalised_ports
        )
    except RecursionError:
        raise _depth_limit_error() from None
    if check_registry and op.name in registered():
        raise _node_error("op-exists", f"算子名已存在: {op.name}", def_node)
    return op, tree


def _parse_module(
    tree: ast.Module,
    source: str,
    param_defs: Mapping[str, Mapping[str, object]] | None = None,
    description: str = "",
    ports: Mapping[str, object] | None = None,
) -> tuple[ShapeOp, ast.AST]:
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
    return _parse_function(first, source, param_defs, description, ports), first


def _parse_function(
    node: ast.FunctionDef,
    source: str,
    param_defs: Mapping[str, Mapping[str, object]] | None = None,
    description: str = "",
    ports: Mapping[str, object] | None = None,
) -> ShapeOp:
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

    defs = dict(param_defs or {})
    if ports is not None:
        # New dynamic-port declarations use their own restricted signature
        # and static checker; the legacy branch below is byte-for-byte the
        # original contract and never sees `ports`.
        from .dynamic_shapes import PortStaticChecker, check_port_signature

        params = check_port_signature(node, defs, ports)
        checker = PortStaticChecker(
            params, _declared_types(defs), ports=ports
        )
        checker.check_function(node.body)
        return ShapeOp(
            name=name,
            params=tuple(params),
            source=source,
            param_defs=defs,
            description=description,
            ports=ports,  # normalized by the caller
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

    _check_param_conflicts(params, defs)
    body = node.body
    checker = _StaticChecker(params, _declared_types(defs))
    checker.check_function(body)
    return ShapeOp(
        name=name,
        params=tuple(params),
        source=source,
        param_defs=defs,
        description=description,
    )


_NUMERIC_TYPES = ("dim", "int")
_BUILTIN_NAMES = frozenset({"len", "range", "min", "max"})


class _StaticChecker:
    """Type-check the whitelisted control-flow grammar without evaluating it.

    Every expression has a static type: shape (a tuple of dimensions), dim (a
    dimension, possibly symbolic), int (a dimension proven to be a concrete
    integer: literals, len, loop indices and arithmetic over them) or bool
    (conditions).  All branches and loop bodies are checked, every path must
    return a shape, and every local must be definitely assigned before it is
    read.  Each expression node is annotated with its static type so the
    evaluator can enforce integer/dimension bounds after arithmetic.
    """

    def __init__(
        self,
        params: Sequence[str],
        param_types: Mapping[str, str] | None = None,
    ) -> None:
        self._params = tuple(params)
        self._param_set = frozenset(params)
        self._declared_types = dict(param_types or {})
        self._declared_set = frozenset(self._declared_types)
        self._all_param_set = self._param_set | self._declared_set
        self._opaque = {
            name: typ
            for name, typ in self._declared_types.items()
            if typ not in _SHAPE_PARAM_TYPES
        }
        self._locals: set[str] = set()
        self._maybe: set[str] = set()
        self._retired: set[str] = set()

    # -- statements and control flow ------------------------------------

    def check_function(self, body: Sequence[ast.stmt]) -> None:
        env = {name: "shape" for name in self._params}
        for name, typ in self._declared_types.items():
            if typ in _SHAPE_PARAM_TYPES:
                env[name] = _static_param_type(typ)
        terminated, _ = self._check_block(body, env)
        if not terminated:
            raise _node_error(
                "shape",
                "所有分支都必须返回一个形状元组（存在未返回的路径）",
                body[-1],
            )

    def _check_block(
        self, statements: Sequence[ast.stmt], env: dict[str, str]
    ) -> tuple[bool, dict[str, str]]:
        for index, statement in enumerate(statements):
            terminated, env = self._check_statement(statement, env)
            if terminated:
                if index + 1 < len(statements):
                    raise _node_error(
                        "unsupported",
                        "return 后的语句不可达",
                        statements[index + 1],
                    )
                return True, env
        return False, env

    def _check_statement(
        self, node: ast.stmt, env: dict[str, str]
    ) -> tuple[bool, dict[str, str]]:
        if isinstance(node, ast.Assign):
            if len(node.targets) != 1:
                raise _node_error(
                    "unsupported", "一次只能给一个局部变量赋值", node.targets[1]
                )
            target = node.targets[0]
            if not isinstance(target, ast.Name):
                raise _node_error(
                    "unsupported",
                    "只允许给普通局部变量赋值（不支持元组解包、下标或属性赋值）",
                    target,
                )
            value_type = self._check_expr(node.value, env)
            new_env = dict(env)
            self._bind_local(target, value_type, new_env)
            return False, new_env
        if isinstance(node, ast.AugAssign):
            return False, self._check_augassign(node, env)
        if isinstance(node, ast.Return):
            if node.value is None:
                raise _node_error("shape", "函数必须返回一个形状元组", node)
            value_type = self._check_expr(node.value, env)
            if value_type not in ("shape", "ints"):
                raise _node_error(
                    "shape",
                    "return 必须返回一个形状元组（不能返回单个维度或字面量）",
                    node.value,
                )
            node._vari_type = "shape"
            return True, env
        if isinstance(node, ast.If):
            return self._check_if(node, env)
        if isinstance(node, ast.For):
            return self._check_for(node, env)
        raise _node_error(
            "unsupported", f"不支持的语句: {_label(node)}", node
        )

    def _bind_local(
        self, target: ast.Name, typ: str, env: dict[str, str]
    ) -> None:
        name = target.id
        if name in self._all_param_set:
            raise _node_error("unsupported", f"不能给参数赋值: {name}", target)
        if name in _BUILTIN_NAMES:
            raise _node_error("unsupported", f"不能给内建名赋值: {name}", target)
        if name not in env and name not in self._locals:
            if len(self._locals) >= MAX_LOCALS:
                raise _node_error(
                    "limit", f"局部变量过多（上限 {MAX_LOCALS} 个）", target
                )
            self._locals.add(name)
        env[name] = typ
        self._retired.discard(name)
        self._maybe.discard(name)

    def _check_augassign(
        self, node: ast.AugAssign, env: dict[str, str]
    ) -> dict[str, str]:
        target = node.target
        if not isinstance(target, ast.Name):
            raise _node_error(
                "unsupported",
                "增量赋值只允许普通局部变量（不支持下标或属性赋值）",
                target,
            )
        name = target.id
        if name in self._all_param_set:
            raise _node_error("unsupported", f"不能给参数赋值: {name}", target)
        if name in _BUILTIN_NAMES:
            raise _node_error("unsupported", f"不能给内建名赋值: {name}", target)
        if not isinstance(node.op, (ast.Add, ast.Mult)):
            raise _node_error(
                "unsupported",
                f"只支持 += 和 *=，收到 {type(node.op).__name__}",
                node,
            )
        current = self._lookup(target, env)
        value_type = self._check_expr(node.value, env)
        result = self._binary_result(node.op, current, value_type, node)
        node._vari_type = result
        new_env = dict(env)
        new_env[name] = result
        return new_env

    def _check_if(
        self, node: ast.If, env: dict[str, str]
    ) -> tuple[bool, dict[str, str]]:
        test_type = self._check_expr(node.test, env)
        if test_type != "bool":
            raise _node_error(
                "shape",
                "if 条件必须是 bool（不支持把整数或形状当真值）",
                node.test,
            )
        then_term, then_env = self._check_block(node.body, dict(env))
        if node.orelse:
            else_term, else_env = self._check_block(node.orelse, dict(env))
        else:
            else_term, else_env = False, dict(env)
        if then_term and else_term:
            return True, dict(env)
        if then_term:
            reachable = dict(else_env)
        elif else_term:
            reachable = dict(then_env)
        else:
            reachable = {}
            for name in sorted(set(then_env) | set(else_env)):
                if name in then_env and name in else_env:
                    reachable[name] = self._merge_types(
                        then_env[name], else_env[name], node, name
                    )
        for name in set(then_env) | set(else_env):
            if name not in reachable:
                self._maybe.add(name)
        return False, reachable

    def _check_for(
        self, node: ast.For, env: dict[str, str]
    ) -> tuple[bool, dict[str, str]]:
        if node.orelse:
            raise _node_error("unsupported", "不支持 for-else", node)
        target = node.target
        if not isinstance(target, ast.Name):
            raise _node_error(
                "unsupported",
                "for 循环变量只允许单个名称（不支持元组解包）",
                target,
            )
        if (
            isinstance(node.iter, ast.Call)
            and isinstance(node.iter.func, ast.Name)
            and node.iter.func.id == "range"
        ):
            self._check_range_call(node.iter, env)
            loop_type = "int"
        else:
            iter_type = self._check_expr(node.iter, env)
            if iter_type == "shape":
                loop_type = "dim"
            elif iter_type == "shapes":
                # Only the dynamic-port grammar can produce this type; old
                # operators keep the exact same rejection surface.
                loop_type = "shape"
            elif iter_type == "ints":
                loop_type = "int"
            else:
                raise _node_error(
                    "shape",
                    "for 只能迭代形状元组、整数数组或 range(...)",
                    node.iter,
                )
        name = target.id
        if name in self._all_param_set:
            raise _node_error("unsupported", f"不能给参数赋值: {name}", target)
        if name in _BUILTIN_NAMES:
            raise _node_error("unsupported", f"不能给内建名赋值: {name}", target)
        # A loop variable is scoped to its own loop and is dropped when the
        # loop exits.  Reusing a name that already exists as a local (assigned
        # earlier, assigned in an untaken branch, an outer loop variable or a
        # previous loop variable) would shadow that value; reject it here so
        # static checks and evaluation agree and no name silently disappears.
        if name in self._locals:
            raise _node_error(
                "name",
                f"循环变量不能复用已有局部名: {name}"
                "（会遮蔽已有值，请换一个新的循环变量名）",
                target,
            )
        if len(self._locals) >= MAX_LOCALS:
            raise _node_error(
                "limit", f"局部变量过多（上限 {MAX_LOCALS} 个）", target
            )
        self._locals.add(name)
        body_env = dict(env)
        body_env[name] = loop_type
        self._maybe.discard(name)
        self._retired.discard(name)
        _, end_env = self._check_block(node.body, body_env)
        reachable = dict(env)
        for key, typ in env.items():
            if key != name and key in end_env and end_env[key] != typ:
                reachable[key] = self._merge_types(typ, end_env[key], node, key)
        for key in end_env:
            if key not in env and key != name:
                self._maybe.add(key)
        reachable.pop(name, None)
        self._retired.add(name)
        self._maybe.discard(name)
        return False, reachable

    def _merge_types(
        self, left: str, right: str, node: ast.AST, name: str
    ) -> str:
        if left == right:
            return left
        if left in _NUMERIC_TYPES and right in _NUMERIC_TYPES:
            return "int" if left == "int" and right == "int" else "dim"
        if left in ("shape", "ints") and right in ("shape", "ints"):
            return "shape"
        raise _node_error(
            "shape",
            f"控制流汇合处局部变量 {name} 的类型不一致（{left} / {right}）",
            node,
        )

    def _lookup(self, node: ast.Name, env: Mapping[str, str]) -> str:
        name = node.id
        if name in env:
            return env[name]
        if name in self._opaque:
            raise _node_error(
                "unsupported",
                f"参数 {name}（类型 {self._opaque[name]}）不参与形状计算；"
                "只有 int、dim、bool、ints、dims 参数可以在形状函数中使用",
                node,
            )
        if name in self._retired:
            raise _node_error("name", f"循环变量只能在循环内使用: {name}", node)
        if name in self._maybe:
            raise _node_error(
                "name", f"局部变量必须在所有路径上先赋值: {name}", node
            )
        raise _node_error("name", f"未知名称（或尚未赋值）: {name}", node)

    # -- expressions -----------------------------------------------------

    def _check_expr(self, node: ast.AST, env: Mapping[str, str]) -> str:
        if isinstance(node, ast.Name):
            typ = self._lookup(node, env)
            node._vari_type = typ
            return typ
        if isinstance(node, ast.Constant):
            value = node.value
            if isinstance(value, bool):
                node._vari_type = "bool"
                return "bool"
            if isinstance(value, int):
                if abs(value) > MAX_DIM_LITERAL:
                    raise _node_error(
                        "limit", f"整数字面量不能超过 {MAX_DIM_LITERAL}", node
                    )
                node._vari_type = "int"
                return "int"
            raise _node_error("unsupported", "只支持整数或布尔字面量", node)
        if isinstance(node, ast.Tuple):
            if len(node.elts) > MAX_TUPLE_ITEMS:
                raise _node_error(
                    "limit", f"形状元组最多 {MAX_TUPLE_ITEMS} 项", node
                )
            for element in node.elts:
                self._check_dim_element(element, env)
            node._vari_type = "shape"
            return "shape"
        if isinstance(node, ast.Subscript):
            typ = self._check_subscript(node, env)
            node._vari_type = typ
            return typ
        if isinstance(node, ast.BinOp):
            return self._check_binop(node, env)
        if isinstance(node, ast.UnaryOp):
            if isinstance(node.op, ast.Not):
                operand = self._check_expr(node.operand, env)
                if operand != "bool":
                    raise _node_error(
                        "shape", "not 的操作数必须是 bool", node.operand
                    )
                node._vari_type = "bool"
                return "bool"
            if isinstance(node.op, ast.USub):
                operand = node.operand
                if isinstance(operand, ast.Constant) and type(operand.value) is int:
                    if abs(operand.value) > MAX_DIM_LITERAL:
                        raise _node_error(
                            "limit",
                            f"整数字面量不能超过 {MAX_DIM_LITERAL}",
                            node,
                        )
                    operand._vari_type = "int"
                    node._vari_type = "int"
                    return "int"
            raise _node_error(
                "unsupported",
                "一元负号只允许用于负整数字面量，或下标、切片、range 边界",
                node,
            )
        if isinstance(node, ast.BoolOp):
            if not isinstance(node.op, (ast.And, ast.Or)):
                raise _node_error(
                    "unsupported",
                    f"不支持的逻辑运算符: {type(node.op).__name__}",
                    node,
                )
            for value in node.values:
                typ = self._check_expr(value, env)
                if typ != "bool":
                    raise _node_error(
                        "shape", "and/or 的操作数必须是 bool", value
                    )
            node._vari_type = "bool"
            return "bool"
        if isinstance(node, ast.Compare):
            return self._check_compare(node, env)
        if isinstance(node, ast.Call):
            typ = self._check_call(node, env)
            node._vari_type = typ
            return typ
        raise _node_error(
            "unsupported", f"不支持的语法: {_label(node)}", node
        )

    def _check_binop(self, node: ast.BinOp, env: Mapping[str, str]) -> str:
        left = self._check_expr(node.left, env)
        right = self._check_expr(node.right, env)
        result = self._binary_result(node.op, left, right, node)
        node._vari_type = result
        return result

    def _binary_result(
        self, op: ast.operator, left: str, right: str, node: ast.AST
    ) -> str:
        numeric = left in _NUMERIC_TYPES and right in _NUMERIC_TYPES
        if isinstance(op, ast.Add):
            if left in ("shape", "ints") and right in ("shape", "ints"):
                return "shape"
            if numeric:
                return "int" if left == "int" and right == "int" else "dim"
            raise _node_error(
                "shape",
                "+ 只能拼接两个形状元组或整数数组，或对两个维度/整数相加",
                node,
            )
        if isinstance(op, ast.Mult):
            if numeric:
                return "int" if left == "int" and right == "int" else "dim"
            raise _node_error(
                "shape", "* 只能用于维度/整数（shape 不支持乘法）", node
            )
        if isinstance(op, (ast.Sub, ast.FloorDiv, ast.Mod)):
            if numeric:
                return "int" if left == "int" and right == "int" else "dim"
            raise _node_error(
                "shape",
                f"运算符 {type(op).__name__} 只能用于维度/整数（shape 不支持）",
                node,
            )
        raise _node_error(
            "unsupported", f"不支持的运算符: {type(op).__name__}", node
        )

    def _check_compare(self, node: ast.Compare, env: Mapping[str, str]) -> str:
        if len(node.ops) != 1 or len(node.comparators) != 1:
            raise _node_error(
                "unsupported", "不支持链式比较，一次只比较两个值", node
            )
        if not isinstance(
            node.ops[0],
            (ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE),
        ):
            raise _node_error(
                "unsupported",
                f"不支持比较运算符: {type(node.ops[0]).__name__}",
                node,
            )
        left = self._check_expr(node.left, env)
        right = self._check_expr(node.comparators[0], env)
        if left not in _NUMERIC_TYPES or right not in _NUMERIC_TYPES:
            raise _node_error(
                "shape", "比较只支持维度或整数（bool 与 shape 不能比较）", node
            )
        node._vari_type = "bool"
        return "bool"

    def _check_call(self, node: ast.Call, env: Mapping[str, str]) -> str:
        func = node.func
        if not isinstance(func, ast.Name):
            raise _node_error("unsupported", "不支持方法或属性调用", node)
        if node.keywords or any(isinstance(arg, ast.Starred) for arg in node.args):
            raise _node_error(
                "unsupported", "函数调用不支持关键字或 * 展开参数", node
            )
        name = func.id
        if name == "broadcast":
            return self._check_broadcast(node, env)
        if name == "reshape":
            return self._check_reshape(node, env)
        if name == "range":
            raise _node_error(
                "unsupported", "range 只能直接作为 for 的迭代对象", node
            )
        if name == "len":
            if len(node.args) != 1:
                raise _node_error("arity", "len 需要 1 个形状参数", node)
            arg = self._check_expr(node.args[0], env)
            if arg not in ("shape", "ints", "shapes"):
                raise _node_error(
                    "shape", "len 只接受形状元组、输入形状序列或整数数组", node.args[0]
                )
            return "int"
        if name in ("min", "max"):
            if not 2 <= len(node.args) <= 8:
                raise _node_error("arity", f"{name} 需要 2–8 个维度参数", node)
            types = []
            for arg in node.args:
                typ = self._check_expr(arg, env)
                if typ not in _NUMERIC_TYPES:
                    raise _node_error(
                        "shape", f"{name} 的参数必须是维度或整数", arg
                    )
                types.append(typ)
            return "int" if all(typ == "int" for typ in types) else "dim"
        raise _node_error("unsupported", f"不支持的函数调用: {name}", node)

    def _check_broadcast(self, node: ast.Call, env: Mapping[str, str]) -> str:
        # A parameter, local or declared parameter named ``broadcast`` keeps
        # its old value semantics, but the name cannot be called: only an
        # unbound builtin call is accepted, never an arbitrary object.
        if (
            "broadcast" in env
            or "broadcast" in self._locals
            or "broadcast" in self._all_param_set
        ):
            raise _node_error(
                "unsupported",
                "broadcast 已被同名参数或局部变量占用，不能作为内建函数调用",
                node,
            )
        args = node.args
        if not args:
            raise _node_error(
                "arity",
                "broadcast 至少需要 2 个 shape，或 1 个 shapes 序列",
                node,
            )
        if len(args) == 1:
            arg = args[0]
            arg_type = self._check_expr(arg, env)
            if arg_type == "shapes":
                if isinstance(arg, ast.List) and not arg.elts:
                    raise _node_error(
                        "arity", "broadcast 的 shapes 序列不能为空", node
                    )
                return "shape"
            if arg_type == "shape":
                raise _node_error(
                    "arity",
                    "broadcast 需要 2–64 个 shape；单个 shape 不算 shapes 序列",
                    node,
                )
            raise _node_error(
                "shape",
                "broadcast 的参数必须是 shape 或 shapes 序列"
                "（不能是数字、整数数组或布尔值）",
                arg,
            )
        if len(args) > MAX_TUPLE_ITEMS:
            raise _node_error(
                "limit",
                f"broadcast 最多接受 {MAX_TUPLE_ITEMS} 个 shape",
                node,
            )
        for arg in args:
            arg_type = self._check_expr(arg, env)
            if arg_type != "shape":
                raise _node_error(
                    "shape",
                    "broadcast 的每个参数都必须是 shape"
                    "（不能是数字、整数数组或 shapes 序列）",
                    arg,
                )
        return "shape"

    def _check_reshape(self, node: ast.Call, env: Mapping[str, str]) -> str:
        # A parameter, local or declared parameter named reshape keeps its old
        # value semantics; only an unbound builtin call is accepted.
        if (
            "reshape" in env
            or "reshape" in self._locals
            or "reshape" in self._all_param_set
        ):
            raise _node_error(
                "unsupported",
                "reshape 已被同名参数或局部变量占用，不能作为内建函数调用",
                node,
            )
        args = node.args
        if len(args) != 2:
            raise _node_error(
                "arity",
                "reshape 需要正好 2 个 shape 参数: reshape(x, target_shape)",
                node,
            )
        for arg in args:
            arg_type = self._check_expr(arg, env)
            if arg_type != "shape":
                raise _node_error(
                    "shape",
                    "reshape 的两个参数都必须是 shape 元组或 dims 维度序列"
                    "（不能是整数、整数数组或 shapes 序列）",
                    arg,
                )
        return "shape"

    def _check_subscript(
        self, node: ast.Subscript, env: Mapping[str, str]
    ) -> str:
        base = self._check_expr(node.value, env)
        if base == "shapes":
            # New port-mode input sequence: indexing returns a shape tuple,
            # slicing returns another shape sequence.  Old mode never reaches
            # this branch because it cannot produce the shapes type.
            part = node.slice
            if isinstance(part, ast.Slice):
                if part.step is not None:
                    raise _node_error("unsupported", "切片不支持步长", part.step)
                if part.lower is not None:
                    self._check_index_expr(part.lower, env, "切片边界")
                if part.upper is not None:
                    self._check_index_expr(part.upper, env, "切片边界")
                return "shapes"
            self._check_index_expr(part, env, "下标")
            return "shape"
        if base == "shape":
            part = node.slice
            if isinstance(part, ast.Slice):
                if part.step is not None:
                    raise _node_error("unsupported", "切片不支持步长", part.step)
                if part.lower is not None:
                    self._check_index_expr(part.lower, env, "切片边界")
                if part.upper is not None:
                    self._check_index_expr(part.upper, env, "切片边界")
                return "shape"
            self._check_index_expr(part, env, "下标")
            return "dim"
        if base == "ints":
            part = node.slice
            if isinstance(part, ast.Slice):
                if part.step is not None:
                    raise _node_error("unsupported", "切片不支持步长", part.step)
                if part.lower is not None:
                    self._check_index_expr(part.lower, env, "切片边界")
                if part.upper is not None:
                    self._check_index_expr(part.upper, env, "切片边界")
                return "ints"
            self._check_index_expr(part, env, "下标")
            return "int"
        raise _node_error(
            "index",
            "只有形状元组或整数数组可以下标；维度不能再次下标",
            node.value,
        )

    def _check_index_expr(
        self, node: ast.AST, env: Mapping[str, str], what: str
    ) -> None:
        if isinstance(node, ast.Constant):
            if type(node.value) is not int:
                raise _node_error("unsupported", f"{what}只允许整数", node)
            if abs(node.value) > MAX_DIM_LITERAL:
                raise _node_error(
                    "limit", f"{what}绝对值不能超过 {MAX_DIM_LITERAL}", node
                )
            node._vari_type = "int"
            return
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            operand = node.operand
            if isinstance(operand, ast.Constant) and type(operand.value) is int:
                if abs(operand.value) > MAX_DIM_LITERAL:
                    raise _node_error(
                        "limit",
                        f"{what}绝对值不能超过 {MAX_DIM_LITERAL}",
                        node,
                    )
                operand._vari_type = "int"
                node._vari_type = "int"
                return
            raise _node_error("unsupported", f"负{what}只允许 -整数", node)
        typ = self._check_expr(node, env)
        if typ != "int":
            raise _node_error(
                "index",
                f"{what}必须是整数（来自 len、循环索引或整数字面量），不能是符号维度",
                node,
            )

    def _check_range_call(self, call: ast.Call, env: Mapping[str, str]) -> None:
        if call.keywords or any(isinstance(arg, ast.Starred) for arg in call.args):
            raise _node_error("unsupported", "range 只接受 1–3 个位置参数", call)
        if not 1 <= len(call.args) <= 3:
            raise _node_error("arity", "range 需要 1–3 个整数参数", call)
        for arg in call.args:
            self._check_range_arg(arg, env)
        if len(call.args) == 3:
            step = call.args[2]
            if (
                isinstance(step, ast.Constant)
                and type(step.value) is int
                and step.value == 0
            ):
                raise _node_error("shape", "range 的步长不能为 0", step)
        call._vari_type = "range"

    def _check_range_arg(self, node: ast.AST, env: Mapping[str, str]) -> None:
        if isinstance(node, ast.Constant):
            if type(node.value) is not int:
                raise _node_error("unsupported", "range 的参数只允许整数", node)
            if abs(node.value) > MAX_DIM_LITERAL:
                raise _node_error(
                    "limit", f"range 参数绝对值不能超过 {MAX_DIM_LITERAL}", node
                )
            node._vari_type = "int"
            return
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            operand = node.operand
            if isinstance(operand, ast.Constant) and type(operand.value) is int:
                if abs(operand.value) > MAX_DIM_LITERAL:
                    raise _node_error(
                        "limit",
                        f"range 参数绝对值不能超过 {MAX_DIM_LITERAL}",
                        node,
                    )
                operand._vari_type = "int"
                node._vari_type = "int"
                return
            raise _node_error("unsupported", "range 的负参数只允许 -整数", node)
        typ = self._check_expr(node, env)
        if typ != "int":
            raise _node_error(
                "index",
                "range 的参数必须是整数（来自 len、循环索引或整数字面量），不能是符号维度",
                node,
            )

    def _check_dim_element(self, node: ast.AST, env: Mapping[str, str]) -> None:
        if isinstance(node, ast.Constant):
            self._check_dim_value(node)
            node._vari_type = "int"
            return
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            raise _node_error(
                "shape", "负整数只能用作下标、切片或 range 边界", node
            )
        if isinstance(node, ast.Tuple):
            raise _node_error("shape", "不支持嵌套元组", node)
        typ = self._check_expr(node, env)
        if typ not in _NUMERIC_TYPES:
            raise _node_error(
                "shape", "元组元素必须是单个维度（shape 不能嵌套）", node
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


_MAX_SYMBOL_CHARS = 512
_MAX_SYMBOL_OPERANDS = 256


class _ReturnSignal(Exception):
    """Internal control signal: a return statement was reached."""

    def __init__(self, value: object, node: ast.Return) -> None:
        super().__init__()
        self.value = value
        self.node = node


def _symbol_operands(text: str) -> int:
    """Count identifier/number tokens in a canonical dimension expression."""
    count = 0
    inside = False
    for char in text:
        if char.isalnum() or char == "_":
            if not inside:
                count += 1
                inside = True
        else:
            inside = False
    return count


_UNKNOWN_ORDER = object()


class _Evaluator:
    """Interpret one already-validated shape function over shape tuples.

    Only the checked AST is walked: no Python is executed and no name is
    looked up dynamically.  Loops are bounded before entering, every step is
    counted, and intermediate integers and symbolic dimensions are capped.
    A comparison that cannot be proven raises a located condition error.
    """

    _COMPARE_SYMBOLS = {
        ast.Eq: "==",
        ast.NotEq: "!=",
        ast.Lt: "<",
        ast.LtE: "<=",
        ast.Gt: ">",
        ast.GtE: ">=",
    }
    _BINOP_SYMBOLS = {
        ast.Add: "+",
        ast.Sub: "-",
        ast.Mult: "*",
        ast.FloorDiv: "//",
        ast.Mod: "%",
    }

    def __init__(
        self,
        tree: ast.Module,
        op: ShapeOp,
        shapes: Sequence[Shape],
        params: Mapping[str, object] | None = None,
    ):
        self._tree = tree
        self._op = op
        self._env: dict[str, object] = dict(zip(op.params, shapes))
        for name, value in (params or {}).items():
            definition = op.param_defs.get(name, {})
            if definition.get("type") in ("ints", "dims"):
                # JSON values stay lists in the schema layer; the interpreter
                # works on immutable tuples so no parameter array is shared.
                # dims behaves like a shape tuple (values were already folded
                # by _check_resolved_value, including any -1 placeholder).
                self._env[name] = tuple(value)  # type: ignore[arg-type]
            else:
                self._env[name] = value
        self._steps = 0
        self._minmax_z3 = 6  # bounded solver tries for undecided min/max per run

    def run(self) -> Shape:
        function = self._tree.body[0]
        try:
            self._exec_block(function.body)
        except _ReturnSignal as signal:
            value = signal.value
            ret = signal.node
        else:
            raise _node_error("shape", "函数没有返回形状元组", function)
        if not isinstance(value, tuple):
            raise _node_error("shape", "函数必须返回一个形状元组", ret)
        if len(value) > MAX_TUPLE_ITEMS:
            raise _node_error(
                "limit", f"输出形状最多 {MAX_TUPLE_ITEMS} 项", ret.value or ret
            )
        resolved: list[int | str] = []
        for dim in value:
            try:
                resolved.append(resolve_dim(dim))
            except ShapeError as exc:
                raise _node_error(
                    "shape", f"输出维度非法: {exc.message}", ret.value or ret
                ) from None
            except TypeError as exc:
                raise _node_error(
                    "shape", f"输出维度非法: {exc}", ret.value or ret
                ) from None
        return tuple(resolved)

    # -- budget ----------------------------------------------------------

    def _tick(self, node: ast.AST, cost: int = 1) -> None:
        self._steps += cost
        if self._steps > MAX_EVAL_STEPS:
            raise _node_error(
                "limit",
                f"执行步数超过上限 {MAX_EVAL_STEPS}（已停止，防止循环或符号运算失控）",
                node,
            )

    # -- statements ------------------------------------------------------

    def _exec_block(self, statements: Sequence[ast.stmt]) -> None:
        for statement in statements:
            self._exec_statement(statement)

    def _exec_statement(self, node: ast.stmt) -> None:
        self._tick(node)
        if isinstance(node, ast.Assign):
            target = node.targets[0]
            self._env[target.id] = self._interpret(node.value)
            return
        if isinstance(node, ast.AugAssign):
            target = node.target
            current = self._env[target.id]
            value = self._interpret(node.value)
            self._env[target.id] = self._apply_binop(
                node.op, current, value, node
            )
            return
        if isinstance(node, ast.Return):
            if node.value is None:
                raise _node_error("shape", "函数必须返回一个形状元组", node)
            value = self._interpret(node.value)
            raise _ReturnSignal(value, node)
        if isinstance(node, ast.If):
            test = self._interpret(node.test)
            if not isinstance(test, bool):
                raise _node_error("shape", "if 条件必须是 bool", node.test)
            if test:
                self._exec_block(node.body)
            else:
                self._exec_block(node.orelse)
            return
        if isinstance(node, ast.For):
            self._run_for(node)
            return
        raise _node_error("unsupported", f"不支持的语句: {_label(node)}", node)

    def _run_for(self, node: ast.For) -> None:
        target = node.target.id
        if (
            isinstance(node.iter, ast.Call)
            and isinstance(node.iter.func, ast.Name)
            and node.iter.func.id == "range"
        ):
            bounds = [self._interpret_range_arg(arg) for arg in node.iter.args]
            if len(bounds) == 1:
                start, stop, step = 0, bounds[0], 1
            elif len(bounds) == 2:
                start, stop, step = bounds[0], bounds[1], 1
            else:
                start, stop, step = bounds
            if step == 0:
                raise _node_error("shape", "range 的步长不能为 0", node.iter)
            span = range(start, stop, step)
            length = len(span)
            if length > MAX_LOOP_LENGTH:
                raise _node_error(
                    "limit",
                    f"for 循环次数 {length} 超过上限 {MAX_LOOP_LENGTH}",
                    node,
                )
            values: tuple = tuple(span)
        else:
            sequence = self._interpret(node.iter)
            if not isinstance(sequence, (tuple, list)):
                raise _node_error(
                    "shape",
                    "for 只能迭代形状元组、整数数组或 range(...)",
                    node.iter,
                )
            length = len(sequence)
            if length > MAX_LOOP_LENGTH:
                raise _node_error(
                    "limit",
                    f"for 循环次数 {length} 超过上限 {MAX_LOOP_LENGTH}",
                    node,
                )
            values = sequence
        for value in values:
            self._tick(node)
            self._env[target] = value
            self._exec_block(node.body)
        self._env.pop(target, None)

    def _interpret_range_arg(self, node: ast.AST) -> int:
        if isinstance(node, ast.Constant) and type(node.value) is int:
            return node.value
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            operand = node.operand
            if isinstance(operand, ast.Constant) and type(operand.value) is int:
                return -operand.value
        value = self._interpret(node)
        if type(value) is not int:
            raise _node_error("index", "range 的参数必须是整数", node)
        return value

    # -- expressions -----------------------------------------------------

    def _interpret(self, node: ast.AST) -> object:
        self._tick(node)
        if isinstance(node, ast.Name):
            return self._env[node.id]
        if isinstance(node, ast.Constant):
            value = node.value
            if isinstance(value, bool) or isinstance(value, int):
                return value
            raise _node_error("unsupported", "只支持整数或布尔字面量", node)
        if isinstance(node, ast.Tuple):
            values = tuple(self._interpret_dim(element) for element in node.elts)
            if len(values) > MAX_TUPLE_ITEMS:
                raise _node_error(
                    "limit", f"形状元组最多 {MAX_TUPLE_ITEMS} 项", node
                )
            return values
        if isinstance(node, ast.UnaryOp):
            if isinstance(node.op, ast.Not):
                operand = self._interpret(node.operand)
                if not isinstance(operand, bool):
                    raise _node_error(
                        "shape", "not 的操作数必须是 bool", node.operand
                    )
                return not operand
            if isinstance(node.op, ast.USub):
                operand = node.operand
                if isinstance(operand, ast.Constant) and type(operand.value) is int:
                    return -operand.value
            raise _node_error("unsupported", "不支持的一元运算", node)
        if isinstance(node, ast.BoolOp):
            return self._interpret_boolop(node)
        if isinstance(node, ast.Compare):
            left = self._interpret(node.left)
            right = self._interpret(node.comparators[0])
            return self._prove_compare(node, left, right)
        if isinstance(node, ast.BinOp):
            left = self._interpret(node.left)
            right = self._interpret(node.right)
            return self._apply_binop(node.op, left, right, node)
        if isinstance(node, ast.Call):
            return self._interpret_call(node)
        if isinstance(node, ast.Subscript):
            return self._interpret_subscript(node)
        raise _node_error(
            "unsupported", f"不支持的语法: {_label(node)}", node
        )

    def _interpret_boolop(self, node: ast.BoolOp) -> bool:
        if isinstance(node.op, ast.And):
            for value_node in node.values:
                value = self._interpret(value_node)
                if not isinstance(value, bool):
                    raise _node_error(
                        "shape", "and 的操作数必须是 bool", value_node
                    )
                if not value:
                    return False
            return True
        for value_node in node.values:
            value = self._interpret(value_node)
            if not isinstance(value, bool):
                raise _node_error(
                    "shape", "or 的操作数必须是 bool", value_node
                )
            if value:
                return True
        return False

    def _prove_compare(
        self, node: ast.Compare, left: object, right: object
    ) -> bool:
        op = node.ops[0]
        if isinstance(left, str):
            left = self._normalise_symbol(left, node)
        if isinstance(right, str):
            right = self._normalise_symbol(right, node)
        left_int = type(left) is int
        right_int = type(right) is int
        if left_int and right_int:
            if isinstance(op, ast.Eq):
                return left == right
            if isinstance(op, ast.NotEq):
                return left != right
            if isinstance(op, ast.Lt):
                return left < right
            if isinstance(op, ast.LtE):
                return left <= right
            if isinstance(op, ast.Gt):
                return left > right
            if isinstance(op, ast.GtE):
                return left >= right
        reflexive = None
        if isinstance(left, str) and isinstance(right, str) and left == right:
            # Identical canonical expressions are structurally reflexive for
            # every comparison, except quotient/remainder text: a divisor may be
            # zero.  Checking the normalised string also catches a quotient
            # assigned earlier (t = a // (b - 1)) or carried in from an input
            # dim, which an AST walk over the compare operands would miss.
            # Unequal symbols (N vs M) never get a structural result.
            if "//" not in left and "%" not in left:
                reflexive = {
                    ast.Eq: True,
                    ast.NotEq: False,
                    ast.Lt: False,
                    ast.LtE: True,
                    ast.Gt: False,
                    ast.GtE: True,
                }.get(type(op))
        if reflexive is not None:
            return reflexive
        op_text = self._COMPARE_SYMBOLS.get(type(op), "?")
        decided = self._common_compare(left, op_text, right)
        if decided is not None:
            return decided
        symbol = op_text
        raise _node_error(
            "condition",
            f"无法证明条件：{left} {symbol} {right}（符号维度不按字符串比较，也不任选分支）",
            node,
        )

    def _interpret_call(self, node: ast.Call) -> object:
        name = node.func.id
        if name == "broadcast":
            return self._interpret_broadcast(node)
        if name == "reshape":
            return self._interpret_reshape(node)
        if name == "len":
            value = self._interpret(node.args[0])
            if not isinstance(value, (tuple, list)):
                raise _node_error(
                    "index", "len 只接受形状元组或整数数组", node.args[0]
                )
            return len(value)
        if name in ("min", "max"):
            values = [self._interpret(arg) for arg in node.args]
            for value in values:
                if isinstance(value, bool) or not isinstance(value, (int, str)):
                    raise _node_error(
                        "shape", f"{name} 的参数必须是维度或整数", node
                    )
            if all(type(value) is int for value in values):
                return min(values) if name == "min" else max(values)
            normalised = []
            for value in values:
                if isinstance(value, str):
                    value = self._normalise_symbol(value, node)
                normalised.append(value)
            winner = self._fold_minmax(name, normalised)
            if winner is _UNKNOWN_ORDER:
                raise _node_error(
                    "condition",
                    f"无法证明 {name} 的大小关系：参数含未知符号维度（不按字符串比较）",
                    node,
                )
            return winner
        raise _node_error("unsupported", f"不支持的函数调用: {name}", node)

    def _common_compare(self, left, op_text, right, *, bounded=False):
        from .symbolic import compare_dims
        decided = compare_dims(left, op_text, right)
        if decided is not None:
            return decided
        if bounded:
            if self._minmax_z3 <= 0:
                return None
            self._minmax_z3 -= 1
        from .solver import prove_condition
        decided = prove_condition(left, op_text, right)
        if decided is not None:
            return decided
        return None

    def _fold_minmax(self, name: str, values: list[object]) -> object:
        # Dominator fold: a candidate must be provably >= / <= every other arg
        # via the common comparator, with a small bounded solver opportunity
        # for undecided min/max pairs.  An undecidable candidate yields
        # _UNKNOWN_ORDER and the caller keeps the located condition error.
        want_max = name == "max"
        n = len(values)
        for i in range(n):
            cand = values[i]
            dominates = True
            for j in range(n):
                if i == j:
                    continue
                other = values[j]
                # No textual equality shortcut: identical quotient/remainder
                # expressions still need domain proof, so every ordering goes
                # through the common comparator; undecidable means no dominator.
                decided = self._common_compare(cand, ">=" if want_max else "<=", other, bounded=True)
                if decided is not True:
                    dominates = False
                    break
            if dominates:
                return cand
        return _UNKNOWN_ORDER

    def _interpret_broadcast(self, node: ast.Call) -> tuple:
        """Call the one native broadcast algorithm over all shapes at once."""
        args = node.args
        if len(args) == 1:
            value = self._interpret(args[0])
            if isinstance(value, list):
                shapes: list[object] = value
                if not shapes:
                    raise _node_error(
                        "arity", "broadcast 的 shapes 序列不能为空", node
                    )
                if len(shapes) > MAX_TUPLE_ITEMS:
                    raise _node_error(
                        "limit",
                        f"broadcast 的 shapes 序列最多 {MAX_TUPLE_ITEMS} 项",
                        node,
                    )
            elif isinstance(value, tuple):
                # Static checks already reject a lone shape; keep the runtime
                # contract identical for any hand-annotated tree.
                raise _node_error(
                    "arity",
                    "broadcast 需要 2–64 个 shape；单个 shape 不算 shapes 序列",
                    node,
                )
            else:
                raise _node_error(
                    "shape",
                    "broadcast 的参数必须是 shape 或 shapes 序列",
                    args[0],
                )
        else:
            shapes = []
            for arg in args:
                value = self._interpret(arg)
                if not isinstance(value, tuple):
                    raise _node_error(
                        "shape", "broadcast 的每个参数都必须是 shape", arg
                    )
                shapes.append(value)
        # Native broadcast resolves every axis, so charge that work to the
        # step budget before entering it; a loop cannot hide 64x64 work in
        # one ordinary Call step.
        cost = len(shapes) * max((len(shape) for shape in shapes), default=0)
        if cost:
            self._tick(node, cost)
        try:
            merged = broadcast_shape(*shapes)  # type: ignore[arg-type]
        except ShapeError as exc:
            raise self._expression_error(exc, node) from None
        except RecursionError:
            raise _node_error(
                "limit", "broadcast 的符号表达式嵌套过深", node
            ) from None
        except (MemoryError, OverflowError):
            raise _node_error(
                "limit", "broadcast 的结果超出计算预算", node
            ) from None
        except (TypeError, ValueError) as exc:
            raise _node_error(
                "shape", f"broadcast 失败: {exc}", node
            ) from None
        if len(merged) > MAX_RANK:
            raise _node_error(
                "limit",
                f"broadcast 的结果秩 {len(merged)} 超过上限 {MAX_RANK}",
                node,
            )
        resolved: list[int | str] = []
        for dim in merged:
            if isinstance(dim, str):
                resolved.append(self._normalise_symbol(dim, node))
            elif type(dim) is int and dim >= 0:
                resolved.append(dim)
            else:
                raise _node_error(
                    "shape", "broadcast 的结果包含非法维度", node
                )
        return tuple(resolved)

    def _interpret_reshape(self, node: ast.Call) -> tuple:
        """Call the explicit reshape helper; only it may infer a -1 axis."""
        from .reshape import reshape_shape

        args = node.args
        if len(args) != 2:
            raise _node_error(
                "arity",
                "reshape 需要正好 2 个 shape 参数: reshape(x, target_shape)",
                node,
            )
        first = self._interpret(args[0])
        second = self._interpret(args[1])
        if not isinstance(first, tuple) or not isinstance(second, tuple):
            bad = args[0] if not isinstance(first, tuple) else args[1]
            raise _node_error(
                "shape",
                "reshape 的两个参数都必须是 shape 元组或 dims 维度序列",
                bad,
            )
        if len(first) > MAX_RANK:
            raise _node_error(
                "limit",
                f"reshape 的输入形状秩 {len(first)} 超过上限 {MAX_RANK}",
                args[0],
            )
        if len(second) > MAX_RANK:
            raise _node_error(
                "limit", f"reshape 的目标形状最多 {MAX_RANK} 项", args[1]
            )
        for dim in first:
            if type(dim) is int and dim < 0:
                raise _node_error(
                    "shape",
                    f"reshape 的输入形状不能包含负数: {dim}",
                    args[0],
                )
        # Charge the axis work before entering the helper: comparing and
        # multiplying up to 64 axes on each side is not free, and a loop must
        # not hide that work in a single call step.
        cost = len(first) + len(second)
        if cost:
            self._tick(node, cost)
        try:
            merged = reshape_shape(tuple(first), tuple(second))
        except ShapeError as exc:
            raise _node_error("shape", exc.message, node) from None
        except RecursionError:
            raise _node_error(
                "limit", "reshape 的符号表达式嵌套过深", node
            ) from None
        except (MemoryError, OverflowError):
            raise _node_error("limit", "reshape 的结果超出计算预算", node) from None
        except (TypeError, ValueError) as exc:
            raise _node_error("shape", f"reshape 失败: {exc}", node) from None
        if not isinstance(merged, tuple):
            raise _node_error("shape", "reshape 必须返回形状元组", node)
        if len(merged) > MAX_RANK:
            raise _node_error(
                "limit",
                f"reshape 的结果秩 {len(merged)} 超过上限 {MAX_RANK}",
                node,
            )
        resolved: list[int | str] = []
        for dim in merged:
            if isinstance(dim, str):
                resolved.append(self._normalise_symbol(dim, node))
            elif type(dim) is int and 0 <= dim <= MAX_DIM_LITERAL:
                resolved.append(dim)
            elif type(dim) is int and dim < 0:
                raise _node_error(
                    "shape", f"reshape 的结果不能包含负数维度: {dim}", node
                )
            else:
                raise _node_error("shape", "reshape 的结果包含非法维度", node)
        return tuple(resolved)

    def _interpret_subscript(self, node: ast.Subscript) -> object:
        base = self._interpret(node.value)
        if not isinstance(base, (tuple, list)):
            raise _node_error(
                "index", "只有形状元组或整数数组可以下标", node.value
            )
        part = node.slice
        if isinstance(part, ast.Slice):
            lower = None if part.lower is None else self._interpret_bound(part.lower)
            upper = None if part.upper is None else self._interpret_bound(part.upper)
            return self._slice(base, lower, upper)
        index = self._interpret_bound(part)
        original = index
        if index < 0:
            index += len(base)
        if index < 0 or index >= len(base):
            if isinstance(base, list):
                raise _node_error(
                    "index",
                    f"下标 {original} 越界：输入形状序列有 {len(base)} 项",
                    node,
                )
            raise _node_error(
                "index", f"下标 {original} 越界：形状有 {len(base)} 维", node
            )
        return base[index]

    def _interpret_bound(self, node: ast.AST) -> int:
        if isinstance(node, ast.Constant) and type(node.value) is int:
            return node.value
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
            operand = node.operand
            if isinstance(operand, ast.Constant) and type(operand.value) is int:
                return -operand.value
        value = self._interpret(node)
        if type(value) is not int:
            raise _node_error("index", "下标和切片边界必须是整数", node)
        return value

    @staticmethod
    def _slice(
        base: tuple, lower: int | None, upper: int | None
    ) -> tuple:
        length = len(base)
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

    def _interpret_dim(self, node: ast.AST) -> int | str:
        value = self._interpret(node)
        if isinstance(value, bool):
            raise _node_error("shape", "元组元素必须是单个维度", node)
        if isinstance(value, int):
            if value == -1:
                raise _node_error(
                    "shape",
                    "输出形状不能包含未处理的 -1 占位；"
                    "-1 只能交给 reshape(x, target_shape) 推断",
                    node,
                )
            if value < 0:
                raise _node_error("shape", f"输出形状不能包含负数维度: {value}", node)
            if value > MAX_DIM_LITERAL:
                raise _node_error(
                    "limit",
                    f"维度计算结果 {value} 超出 0..{MAX_DIM_LITERAL}",
                    node,
                )
            return value
        if isinstance(value, str):
            return self._normalise_symbol(value, node)
        raise _node_error("shape", "元组元素必须是单个维度", node)

    def _normalise_symbol(self, text: str, node: ast.AST) -> int | str:
        if len(text) > _MAX_SYMBOL_CHARS:
            raise _node_error(
                "limit",
                f"符号维度表达式过长（上限 {_MAX_SYMBOL_CHARS} 字符）",
                node,
            )
        try:
            value = resolve_dim(text)
        except ShapeError as exc:
            raise self._expression_error(exc, node) from None
        except (TypeError, RecursionError) as exc:
            raise _node_error("shape", f"维度表达式非法: {exc}", node) from None
        if isinstance(value, str):
            if (
                len(value) > _MAX_SYMBOL_CHARS
                or _symbol_operands(value) > _MAX_SYMBOL_OPERANDS
            ):
                raise _node_error(
                    "limit",
                    f"符号维度表达式过长或运算数过多（上限 {_MAX_SYMBOL_CHARS} 字符）",
                    node,
                )
        return value

    def _expression_error(self, exc: ShapeError, node: ast.AST) -> ShapeOpError:
        message = exc.message
        if "除以零" in message or "取模" in message:
            return _node_error("shape", message, node)
        if "负数" in message or "过长" in message or "嵌套" in message:
            return _node_error("limit", message, node)
        return _node_error("shape", message, node)

    def _apply_binop(
        self, op: ast.operator, left: object, right: object, node: ast.AST
    ) -> object:
        variant = getattr(node, "_vari_type", None)
        if (
            isinstance(op, ast.Add)
            and isinstance(left, tuple)
            and isinstance(right, tuple)
        ):
            merged = left + right
            if len(merged) > MAX_TUPLE_ITEMS:
                raise _node_error(
                    "limit", f"形状最多 {MAX_TUPLE_ITEMS} 项", node
                )
            return merged
        if (
            isinstance(left, bool)
            or isinstance(right, bool)
            or not isinstance(left, (int, str))
            or not isinstance(right, (int, str))
        ):
            raise _node_error(
                "shape", "只有形状元组可以拼接；维度算术不接受 shape", node
            )
        if isinstance(op, (ast.FloorDiv, ast.Mod)) and type(right) is int and right == 0:
            message = (
                "维度表达式除以零"
                if isinstance(op, ast.FloorDiv)
                else "维度表达式对零取模"
            )
            raise _node_error("shape", message, node)
        symbol = self._BINOP_SYMBOLS.get(type(op))
        if symbol is None:
            raise _node_error(
                "unsupported", f"不支持的运算符: {type(op).__name__}", node
            )
        if type(left) is int and type(right) is int:
            value: object = self._int_binop(op, left, right)
        else:
            value = self._symbol_binop(symbol, left, right, node)
        if type(value) is int:
            if variant == "dim":
                if value < 0 or value > MAX_DIM_LITERAL:
                    raise _node_error(
                        "limit",
                        f"维度计算结果 {value} 超出 0..{MAX_DIM_LITERAL}"
                        "（计算所得维度须在范围内）",
                        node,
                    )
            elif abs(value) > MAX_DIM_LITERAL:
                raise _node_error(
                    "limit",
                    f"整数结果 {value} 超过绝对值上限 {MAX_DIM_LITERAL}",
                    node,
                )
            return value
        if not isinstance(value, str):
            raise _node_error("shape", "维度算术结果非法", node)
        if (
            len(value) > _MAX_SYMBOL_CHARS
            or _symbol_operands(value) > _MAX_SYMBOL_OPERANDS
        ):
            raise _node_error(
                "limit",
                f"符号维度表达式过长或运算数过多（上限 {_MAX_SYMBOL_CHARS} 字符）",
                node,
            )
        return value

    @staticmethod
    def _int_binop(op: ast.operator, left: int, right: int) -> int:
        if isinstance(op, ast.Add):
            return left + right
        if isinstance(op, ast.Sub):
            return left - right
        if isinstance(op, ast.Mult):
            return left * right
        if isinstance(op, ast.FloorDiv):
            return left // right
        if isinstance(op, ast.Mod):
            return left % right
        raise ShapeOpError("unsupported", "不支持的维度运算符")

    def _symbol_binop(
        self, symbol: str, left: object, right: object, node: ast.AST
    ) -> int | str:
        def operand(value: object) -> str:
            if isinstance(value, int):
                return str(value)
            return "(" + str(value) + ")"

        text = f"{operand(left)} {symbol} {operand(right)}"
        try:
            value = resolve_dim(text)
        except ShapeError as exc:
            raise self._expression_error(exc, node) from None
        except (TypeError, RecursionError) as exc:
            raise _node_error("shape", f"维度算术失败: {exc}", node) from None
        return value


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


def _same_param_defs(left: object, right: object) -> bool:
    """Compare two paramDefs mappings by content, tolerating bad values."""
    try:
        return dict(left) == dict(right)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False


def _same_shape_op(left: ShapeOp, right: ShapeOp) -> bool:
    return (
        left.name == right.name
        and left.params == right.params
        and left.source == right.source
        and left.description == right.description
        and _same_param_defs(left.param_defs, right.param_defs)
        and left.ports == right.ports
    )


def _param_error_path(
    message: str, param_defs: Mapping[str, Mapping[str, object]]
) -> str:
    for name in sorted(param_defs, key=len, reverse=True):
        if name and name in message:
            return f"params.{name}"
    return "params"


def _resolved_param_dim(name: str, text: str, path: str) -> int | str:
    """Fold one dim expression entering the interpreter through resolve_dim.

    parameters.py has already checked the restricted syntax (length, names,
    operators, node budget and constant zero division).  Folding here keeps
    the legacy symbol-expression bounds and gives the evaluator the same
    canonical spelling it uses for arithmetic; a constant expression that
    folds negative is rejected, and a concrete folded value obeys the
    interpreter dimension ceiling.
    """
    try:
        resolved = resolve_dim(text)
    except ShapeError as exc:
        raise ShapeOpError(
            "param", f"参数 {name} 的维度表达式无效: {exc.message}", path=path
        ) from None
    except (TypeError, RecursionError) as exc:
        raise ShapeOpError(
            "param", f"参数 {name} 的维度表达式无效: {exc}", path=path
        ) from None
    if isinstance(resolved, str):
        if (
            len(resolved) > _MAX_SYMBOL_CHARS
            or _symbol_operands(resolved) > _MAX_SYMBOL_OPERANDS
        ):
            raise ShapeOpError(
                "limit",
                f"参数 {name} 的符号维度表达式过长或运算数过多"
                f"（上限 {_MAX_SYMBOL_CHARS} 字符）",
                path=path,
            )
        return resolved
    if resolved < 0:
        raise ShapeOpError(
            "param", f"参数 {name} 的维度表达式不能得到负数: {resolved}", path=path
        )
    if resolved > MAX_DIM_LITERAL:
        raise ShapeOpError(
            "limit",
            f"参数 {name} 的维度 {resolved} 超过上限 {MAX_DIM_LITERAL}",
            path=path,
        )
    return resolved


def _check_resolved_value(
    name: str,
    typ: str,
    value: object,
    definition: Mapping[str, object],
) -> object:
    """Defensive checks for values that enter the shape interpreter."""
    path = f"params.{name}"
    if typ == "int":
        if type(value) is not int:
            raise ShapeOpError("param", f"参数 {name} 必须是整数", path=path)
        if abs(value) > (1 << 53) - 1:
            raise ShapeOpError(
                "param", f"参数 {name} 超出安全整数范围", path=path
            )
        return value
    if typ == "dim":
        if type(value) is int:
            if value < 1:
                raise ShapeOpError(
                    "param",
                    f"参数 {name} 必须是正整数或合法维度表达式",
                    path=path,
                )
            if value > MAX_DIM_LITERAL:
                raise ShapeOpError(
                    "limit",
                    f"参数 {name} 的维度 {value} 超过上限 {MAX_DIM_LITERAL}",
                    path=path,
                )
            return value
        if isinstance(value, str):
            return _resolved_param_dim(name, value, path)
        raise ShapeOpError(
            "param",
            f"参数 {name} 必须是正整数或合法维度表达式",
            path=path,
        )
    if typ == "bool":
        if type(value) is not bool:
            raise ShapeOpError("param", f"参数 {name} 必须是布尔值", path=path)
        return value
    if typ == "ints":
        if not isinstance(value, (list, tuple)):
            raise ShapeOpError(
                "param", f"参数 {name} 必须是整数数组", path=path
            )
        if len(value) > MAX_TUPLE_ITEMS:
            raise ShapeOpError(
                "limit",
                f"参数 {name} 的整数数组最多 {MAX_TUPLE_ITEMS} 项",
                path=path,
            )
        for item in value:
            if type(item) is not int:
                raise ShapeOpError(
                    "param",
                    f"参数 {name} 的整数数组只能包含整数",
                    path=path,
                )
        return list(value)
    if typ == "dims":
        if not isinstance(value, (list, tuple)):
            raise ShapeOpError("param", f"参数 {name} 必须是维度列表", path=path)
        if len(value) > MAX_TUPLE_ITEMS:
            raise ShapeOpError(
                "limit",
                f"参数 {name} 的维度列表最多 {MAX_TUPLE_ITEMS} 项",
                path=path,
            )
        dims: list[int | str] = []
        for index, item in enumerate(value):
            item_path = f"{path}[{index}]"
            if type(item) is int:
                if item == -1:
                    dims.append(-1)
                    continue
                if item < 1:
                    raise ShapeOpError(
                        "param",
                        f"参数 {name} 的第 {index} 项必须是正整数、"
                        "合法维度表达式或 -1 占位",
                        path=item_path,
                    )
                if item > MAX_DIM_LITERAL:
                    raise ShapeOpError(
                        "limit",
                        f"参数 {name} 的第 {index} 项维度 {item} "
                        f"超过上限 {MAX_DIM_LITERAL}",
                        path=item_path,
                    )
                dims.append(item)
                continue
            if isinstance(item, str):
                dims.append(_resolved_param_dim(name, item, item_path))
                continue
            raise ShapeOpError(
                "param",
                f"参数 {name} 的第 {index} 项必须是正整数、"
                "合法维度表达式或 -1 占位",
                path=item_path,
            )
        return tuple(dims)
    # float, string and enum are schema-only: validated by parameters.py and
    # never exposed to the shape interpreter.
    return value


def _resolve_instance_params(
    op: ShapeOp, params: object
) -> dict[str, object]:
    """Validate one instance params mapping and fill defaults, without outer refs."""
    if params is None:
        raw: Mapping[str, object] = {}
    elif isinstance(params, Mapping):
        raw = params
    else:
        raise ShapeOpError("param", "params 必须是对象", path="params")
    for key in raw:
        if not isinstance(key, str):
            raise ShapeOpError(
                "param", f"params 的参数名必须是字符串: {key!r}", path="params"
            )
    unknown = sorted(str(key) for key in raw if key not in op.param_defs)
    if unknown:
        name = unknown[0]
        raise ShapeOpError("param", f"未知参数: {name}", path=f"params.{name}")
    try:
        resolved = resolve_params(op.param_defs, dict(raw), None)
    except ValueError as exc:
        message = str(exc)
        path = _param_error_path(message, op.param_defs)
        # ParameterError carries the precise path, including an element
        # subscript such as params.target_shape[1].  Keep that location
        # instead of collapsing every value error back to params.<name>.
        raw_path = getattr(exc, "path", None)
        if isinstance(raw_path, tuple) and raw_path:
            joined = ".".join(str(part) for part in raw_path)
            if joined == "params" or joined.startswith("params."):
                path = joined
        raise ShapeOpError(
            "param",
            f"参数值无效: {message}",
            path=path,
        ) from None
    except TypeError as exc:
        raise ShapeOpError(
            "param", f"参数值无效: {exc}", path="params"
        ) from None
    if not isinstance(resolved, Mapping):
        raise ShapeOpError(
            "param", "resolve_params 必须返回参数对象", path="params"
        )
    result: dict[str, object] = {}
    for name, definition in op.param_defs.items():
        if name not in resolved:
            raise ShapeOpError(
                "param", f"缺少参数值: {name}", path=f"params.{name}"
            )
        result[name] = _check_resolved_value(
            name,
            str(definition.get("type")),
            resolved[name],
            definition,
        )
    return result


def evaluate_shape_op(
    op: ShapeOp,
    inputs: Sequence[Shape],
    params: Mapping[str, object] | None = None,
) -> Shape:
    """Interpret op over input shapes in parameter order.

    The source is re-validated against the whitelist before evaluation, so a
    hand-built ShapeOp cannot smuggle in unchecked syntax.  Failures carry the
    same code/location contract as parsing; input-count and input-shape errors
    point at 输入 / 输入 N.  params is the instance value mapping; it is
    validated against op.param_defs (unknown keys, missing required values,
    bad values and references without a direct parent all raise code param).

    Legacy operators (op.ports is None) keep exactly this single-shape
    behaviour.  For a new port-mode operator this is a convenience only: it
    delegates to evaluate_shape_outputs and requires that the call produces
    exactly one output.  When outputs.mode is dynamic this convenience asks
    evaluate_shape_outputs for output_count=1, so a declared min above 1
    fails with the normal range error.  fixed, matchInputs and param keep
    their ordinary expected counts, and any multi-output call raises arity
    on 输出.
    """
    if not isinstance(op, ShapeOp):
        raise ShapeOpError("shape", "op 必须是 ShapeOp")
    if op.ports is not None:
        declared_outputs = (
            op.ports.get("outputs") if isinstance(op.ports, Mapping) else None
        )
        dynamic_outputs = (
            isinstance(declared_outputs, Mapping)
            and declared_outputs.get("mode") == "dynamic"
        )
        outputs = evaluate_shape_outputs(
            op,
            inputs,
            params,
            output_count=1 if dynamic_outputs else None,
        )
        if len(outputs) != 1:
            raise ShapeOpError(
                "arity",
                f"算子 {op.name} 返回 {len(outputs)} 个输出形状，evaluate_shape_op 只表示单个输出；"
                "请使用 evaluate_shape_outputs",
                path="输出",
            )
        return outputs[0]
    checked, tree = _parse_source(
        op.source,
        check_registry=False,
        param_defs=op.param_defs,
        description=op.description,
        ports=op.ports,
    )
    if not _same_shape_op(checked, op):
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
    resolved = _resolve_instance_params(checked, params)
    try:
        return _Evaluator(tree, checked, shapes, resolved).run()
    except RecursionError:
        raise _depth_limit_error() from None


def _counts_error(exc: ValueError) -> ShapeOpError:
    """Convert a port_schema.validate_counts ValueError with its own path."""
    raw_path = getattr(exc, "path", None)
    path = raw_path if isinstance(raw_path, str) and raw_path else "输出"
    if path == "输入" or path == "输出":
        code = "arity"
    else:
        # A bad param-mode output count is an instance parameter problem.
        code = "param"
    return ShapeOpError(code, str(exc), path=path)


def evaluate_shape_outputs(
    op: ShapeOp,
    inputs: Sequence[Shape],
    params: Mapping[str, object] | None = None,
    *,
    output_count: int | None = None,
) -> tuple[Shape, ...]:
    """Interpret one shape operator and return all of its output shapes.

    The shape source is re-validated against the whitelist (including its
    normalized ports) before any interpretation, so a hand-built ShapeOp
    cannot smuggle unchecked syntax past the registry.  Legacy operators
    (ports is None) keep their original validation and return a 1-tuple;
    output_count may only be omitted or 1 for them.  New port-mode operators
    validate their actual input/output counts with port_schema.validate_counts
    and return a tuple whose length equals the expected output count.  A
    returned count that differs from that expectation is an arity error on
    输出 pointing at the return expression, never a silent truncation.
    """
    if not isinstance(op, ShapeOp):
        raise ShapeOpError("shape", "op 必须是 ShapeOp")
    if op.ports is None:
        if output_count is not None and (
            type(output_count) is not int or output_count != 1
        ):
            raise ShapeOpError(
                "arity",
                f"旧模式形状算子固定 1 个输出，实际为 {output_count} 个",
                path="输出",
            )
        return (evaluate_shape_op(op, inputs, params),)
    checked, tree = _parse_source(
        op.source,
        check_registry=False,
        param_defs=op.param_defs,
        description=op.description,
        ports=op.ports,
    )
    if not _same_shape_op(checked, op):
        raise ShapeOpError(
            "shape", "ShapeOp 与它的源码不一致", line=1, column=1
        )
    raw = tuple(inputs)
    resolved = _resolve_instance_params(checked, params)
    try:
        expected = validate_counts(
            checked.ports, len(raw), output_count, resolved
        )
    except ValueError as exc:
        raise _counts_error(exc) from None
    shapes = tuple(_coerce_input(index, shape) for index, shape in enumerate(raw))
    from .dynamic_shapes import PortEvaluator

    evaluator = PortEvaluator(
        tree, checked, shapes, resolved, output_count=expected
    )
    try:
        return evaluator.run_outputs(expected=expected)
    except RecursionError:
        raise _depth_limit_error() from None


# --- installing as a Module -------------------------------------------------


def _format_infer_error(op: ShapeOp, exc: ShapeOpError) -> str:
    if exc.line is not None:
        return (
            f"算子 {op.name} 推导失败：第 {exc.line} 行第 {exc.column or 1} 列："
            f"{exc.message}"
        )
    return f"算子 {op.name} 推导失败：{exc.message}"


def _build_module_class(op: ShapeOp) -> type[Module]:
    """Build the Module class for one installed op.

    Only an op with declared parameters gets a dataclass params field; the
    class inherits the base serialisation unchanged so no builtin module ever
    grows a params key.  Each instance owns its params dict and inference is
    a stateless call with that instance values, so one definition can serve
    any number of independently configured instances.
    """
    has_params = bool(op.param_defs)

    def __post_init__(self) -> None:
        Module.__post_init__(self)
        if op.ports is None:
            if len(self.outputs) != 1:
                raise WireError(
                    f"形状算子 {op.name} 必须是 1 个输出，收到 {len(self.outputs)} 个"
                )
            if len(self.inputs) != len(op.params):
                raise WireError(
                    f"形状算子 {op.name} 需要 {len(op.params)} 个输入，"
                    f"收到 {len(self.inputs)} 个"
                )
            if has_params:
                if not isinstance(self.params, Mapping):
                    raise WireError(
                        f"形状算子 {op.name} 的 params 必须是对象，收到 "
                        f"{type(self.params).__name__}"
                    )
                try:
                    _resolve_instance_params(op, self.params)
                except ShapeOpError as exc:
                    if exc.code == "param" and (
                        "未知参数" in exc.message or "缺少" in exc.message
                    ):
                        raise UnknownField(
                            f"形状算子 {op.name} 的 params 无效: {exc.message}"
                        ) from None
                    raise WireError(
                        f"形状算子 {op.name} 的参数无效: {exc.message}"
                    ) from None
            return
        resolved: dict[str, object] | None = None
        if has_params:
            if not isinstance(self.params, Mapping):
                raise WireError(
                    f"形状算子 {op.name} 的 params 必须是对象，收到 "
                    f"{type(self.params).__name__}"
                )
            try:
                resolved = _resolve_instance_params(op, self.params)
            except ShapeOpError as exc:
                if exc.code == "param" and (
                    "未知参数" in exc.message or "缺少" in exc.message
                ):
                    raise UnknownField(
                        f"形状算子 {op.name} 的 params 无效: {exc.message}"
                    ) from None
                raise WireError(
                    f"形状算子 {op.name} 的参数无效: {exc.message}"
                ) from None
        try:
            validate_counts(
                op.ports,
                len(self.inputs),
                len(self.outputs),
                resolved if resolved is not None else {},
            )
        except ValueError as exc:
            raise WireError(
                f"形状算子 {op.name} 的端口数量无效: {exc}"
            ) from None

    def infer(self) -> None:
        shapes = tuple(port.resolve_shape() for port in self.inputs)
        if op.ports is None:
            try:
                shape = evaluate_shape_op(
                    op, shapes, self.params if has_params else None
                )
            except ShapeOpError as exc:
                raise ShapeError(_format_infer_error(op, exc)) from None
            self.set_output(0, shape)
            return
        try:
            outputs = evaluate_shape_outputs(
                op,
                shapes,
                self.params if has_params else None,
                output_count=len(self.outputs),
            )
        except ShapeOpError as exc:
            raise ShapeError(_format_infer_error(op, exc)) from None
        if len(outputs) != len(self.outputs):
            raise ShapeError(f"算子 {op.name} 推导输出数量与端口不一致")
        for index, shape in enumerate(outputs):
            self.set_output(index, shape)

    def to_dict(self) -> dict[str, object]:
        data = Module.to_dict(self)
        if has_params and not self.params:
            data.pop("params", None)
        return data

    namespace: dict[str, object] = {
        "__module__": __name__,
        "__doc__": f"Web-registered restricted shape op {op.name!r}.",
        "name": op.name,
        "__post_init__": __post_init__,
        "infer": infer,
    }
    if has_params:
        namespace["to_dict"] = to_dict
        namespace["__annotations__"] = {"params": dict}
        namespace["params"] = field(default_factory=dict)
        return dataclass(type(op.name, (Module,), namespace))
    return type(op.name, (Module,), namespace)


def install_shape_op(op: ShapeOp) -> type[Module]:
    """Register op as a config-less Module and return its class.

    Installing the same definition again is idempotent (the existing class is
    returned).  Source, paramDefs, description, and ports all form the definition,
    so changing only the schema is a conflict.  Any other name conflict raises
    op-exists and leaves the registry untouched.
    """
    if not isinstance(op, ShapeOp):
        raise ShapeOpError("shape", "op 必须是 ShapeOp")
    checked, _ = _parse_source(
        op.source,
        check_registry=False,
        param_defs=op.param_defs,
        description=op.description,
        ports=op.ports,
    )
    if not _same_shape_op(checked, op):
        raise ShapeOpError(
            "shape", "ShapeOp 与它的源码不一致", line=1, column=1
        )
    installed = _INSTALLED.get(op.name)
    existing_class = registered().get(op.name)
    if installed is not None:
        if _same_shape_op(installed, checked) and existing_class is not None:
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
        cls = _build_module_class(checked)
    except WireError as exc:
        line, column = definition_position(op.source)
        raise ShapeOpError(
            "op-exists", exc.message, line=line, column=column
        ) from None
    _INSTALLED[op.name] = checked
    return cls


# --- public parsing API -----------------------------------------------------


def parse_shape_op(
    source: str,
    *,
    check_registry: bool = True,
    param_defs: object = None,
    description: object = "",
    ports: object = None,
) -> ShapeOp:
    """Parse and statically validate one shape function.

    The name is also checked against the global module registry, so a
    definition that would collide with a builtin, an --import module or an
    already installed shape op fails here with op-exists.  Internal callers
    that resolve conflicts themselves pass check_registry=False.  param_defs
    declares optional parameters visible to the restricted interpreter;
    description is validated plain text and has no effect on shapes.
    ports declares optional dynamic input/output counts (None keeps the
    legacy single-output contract); it is normalized through port_schema and
    stored as a plain dict on the ShapeOp.
    """
    op, _ = _parse_source(
        source,
        check_registry=check_registry,
        param_defs=param_defs,
        description=description,
        ports=ports,
    )
    return op


__all__ = [
    "MAX_AST_NODES",
    "MAX_AST_DEPTH",
    "MAX_DIM_LITERAL",
    "MAX_EVAL_STEPS",
    "MAX_LINES",
    "MAX_LOCALS",
    "MAX_LOOP_LENGTH",
    "MAX_OP_NAME",
    "MAX_PARAMS",
    "MAX_RANK",
    "MAX_SOURCE_CHARS",
    "MAX_TUPLE_ITEMS",
    "ShapeOp",
    "ShapeOpError",
    "definition_position",
    "evaluate_shape_op",
    "evaluate_shape_outputs",
    "install_shape_op",
    "installed_shape_ops",
    "parse_shape_input",
    "parse_shape_op",
]
