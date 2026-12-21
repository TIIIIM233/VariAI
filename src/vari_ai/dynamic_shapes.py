"""Port-mode extension of the restricted shape language.

New-style shape operators (those with a ``ports`` declaration) may read the
input shape sequence, the actual input count and the expected output count,
and may return an explicit list of output shapes.  This module only extends
the same whitelist: it walks the already-parsed AST and never runs, compiles
or imports user text.  The original checker and evaluator in ``shape_ops``
are untouched for legacy operators; only additive branches for the extra
static type and runtime list form live there.
"""

from __future__ import annotations

import ast
from collections.abc import Mapping, Sequence

from . import shape_ops as _core
from .errors import ShapeError
from .shape import resolve_dim

#: Read-only names available to every new-style shape function.
PORT_READ_NAMES = frozenset({"inputs", "input_count", "output_count"})
#: Names that a new-style function may not use as a parameter or local.
PORT_RESERVED_NAMES = PORT_READ_NAMES | frozenset({"sum"})

_MISSING = object()


def _collect_params(args: Sequence[ast.arg]) -> list[str]:
    params: list[str] = []
    seen: set[str] = set()
    for arg in args:
        if arg.arg in seen:
            raise _core._node_error("name", f"形参名重复: {arg.arg}", arg)
        seen.add(arg.arg)
        if arg.arg in PORT_RESERVED_NAMES:
            raise _core._node_error(
                "name", f"端口模式保留名不能用作形参名: {arg.arg}", arg
            )
        params.append(arg.arg)
    return params


def _check_reserved_param_defs(param_defs: Mapping[str, object]) -> None:
    for name in param_defs:
        if name in PORT_RESERVED_NAMES:
            raise _core.ShapeOpError(
                "name",
                f"端口模式保留名不能用作参数名: {name}",
                path=f"paramDefs.{name}",
            )


def _is_range_call(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "range"
    )


def check_port_signature(
    node: ast.FunctionDef,
    param_defs: Mapping[str, object],
    ports: Mapping[str, object],
) -> tuple[str, ...]:
    """Validate the signature required by the ports input mode.

    fixed inputs keep ordinary positional parameters (0..8, matching count);
    dynamic inputs require exactly one ``*inputs`` parameter and no positional
    parameters.  The returned tuple is ShapeOp.params (empty for dynamic).
    """
    args = node.args
    if (
        args.posonlyargs
        or args.kwonlyargs
        or args.kwarg is not None
        or args.defaults
        or any(default is not None for default in args.kw_defaults)
        or any(arg.annotation is not None for arg in args.args)
        or (
            args.vararg is not None
            and (
                args.vararg.annotation is not None
                or getattr(args.vararg, "type_comment", None)
            )
        )
        or any(getattr(arg, "type_comment", None) for arg in args.args)
    ):
        raise _core._node_error(
            "unsupported",
            "形参只允许普通位置参数（或动态输入的 *inputs），不支持默认值、注解、**kwargs 或 /",
            node,
        )
    inputs = ports["inputs"]
    if inputs["mode"] == "fixed":
        if args.vararg is not None:
            raise _core._node_error(
                "unsupported",
                "固定输入端口模式不支持 *args；动态输入请把 ports.inputs.mode 设为 dynamic 并只写 *inputs",
                args.vararg,
            )
        count = inputs["count"]
        if len(args.args) != count:
            raise _core._node_error(
                "arity",
                f"ports.inputs 固定要求 {count} 个位置形参，函数实际有 {len(args.args)} 个",
                node,
            )
        _check_reserved_param_defs(param_defs)
        params = _collect_params(args.args)
        _core._check_param_conflicts(params, param_defs)
        return tuple(params)
    if args.args or args.vararg is None:
        raise _core._node_error(
            "arity",
            "动态输入端口模式要求唯一形参 *inputs，不能有其他位置形参",
            args.vararg or node,
        )
    if args.vararg.arg != "inputs":
        raise _core._node_error(
            "name",
            f"动态输入端口模式只允许形参名 inputs，收到 *{args.vararg.arg}",
            args.vararg,
        )
    _check_reserved_param_defs(param_defs)
    _core._check_param_conflicts((), param_defs)
    return ()


class PortStaticChecker(_core._StaticChecker):
    """Static checker for the new-style port grammar.

    It reuses the legacy checker for every original expression and statement,
    and only adds the names ``inputs``/``input_count``/``output_count`` (of
    static types shapes/int/int), shape lists and one-generator, filter-free
    comprehensions plus ``sum`` over dimensions.  Every additional loop is
    bounded by the legacy MAX_LOOP_LENGTH and every expression still gets a
    static type before evaluation.
    """

    def __init__(
        self,
        params: Sequence[str],
        param_types: Mapping[str, str] | None = None,
        *,
        ports: Mapping[str, object],
    ) -> None:
        super().__init__(params, param_types)
        self._ports = ports
        self._all_param_set = self._all_param_set | PORT_RESERVED_NAMES
        outputs = ports["outputs"]
        self._fixed_outputs = (
            outputs["count"] if outputs["mode"] == "fixed" else None
        )

    def check_function(self, body: Sequence[ast.stmt]) -> None:
        env = {name: "shape" for name in self._params}
        for name, typ in self._declared_types.items():
            if typ in _core._SHAPE_PARAM_TYPES:
                env[name] = _core._static_param_type(typ)
        env["inputs"] = "shapes"
        env["input_count"] = "int"
        env["output_count"] = "int"
        terminated, _ = self._check_block(body, env)
        if not terminated:
            raise _core._node_error(
                "shape",
                "所有分支都必须返回一个形状元组或形状列表（存在未返回的路径）",
                body[-1],
            )

    def _check_statement(
        self, node: ast.stmt, env: dict[str, str]
    ) -> tuple[bool, dict[str, str]]:
        if isinstance(node, ast.Return):
            if node.value is None:
                raise _core._node_error(
                    "shape", "函数必须返回一个形状元组或形状列表", node
                )
            value_type = self._check_expr(node.value, env)
            if value_type == "shape":
                if self._fixed_outputs is not None and self._fixed_outputs != 1:
                    raise _core._node_error(
                        "arity",
                        f"该算子声明固定 {self._fixed_outputs} 个输出，但函数只返回 1 个形状元组；"
                        "多输出请返回列表 [...]",
                        node.value,
                    )
                node._vari_type = "shape"
                return True, env
            if value_type == "shapes":
                self._check_returned_list(node.value)
                node._vari_type = "shapes"
                return True, env
            raise _core._node_error(
                "shape",
                "return 必须返回一个形状元组或形状列表（不能返回单个维度、整数或布尔）",
                node.value,
            )
        return super()._check_statement(node, env)

    def _check_returned_list(self, value: ast.AST) -> None:
        if not isinstance(value, ast.List):
            return
        count = len(value.elts)
        if count == 0:
            raise _core._node_error("arity", "至少需要返回 1 个输出形状", value)
        if self._fixed_outputs is not None and count != self._fixed_outputs:
            raise _core._node_error(
                "arity",
                f"该算子声明固定 {self._fixed_outputs} 个输出，但列表包含 {count} 项",
                value,
            )

    def _check_expr(self, node: ast.AST, env: Mapping[str, str]) -> str:
        if isinstance(node, ast.List):
            if len(node.elts) > _core.MAX_TUPLE_ITEMS:
                raise _core._node_error(
                    "limit",
                    f"输出列表最多 {_core.MAX_TUPLE_ITEMS} 项",
                    node,
                )
            for element in node.elts:
                element_type = self._check_expr(element, env)
                if element_type != "shape":
                    raise _core._node_error(
                        "shape", "输出列表的元素必须是形状元组", element
                    )
            node._vari_type = "shapes"
            return "shapes"
        if isinstance(node, ast.ListComp):
            self._check_comprehension(node, env, numeric=False)
            node._vari_type = "shapes"
            return "shapes"
        if isinstance(node, ast.GeneratorExp):
            raise _core._node_error(
                "unsupported", "生成器表达式只能直接用于 sum(...)", node
            )
        return super()._check_expr(node, env)

    def _check_call(self, node: ast.Call, env: Mapping[str, str]) -> str:
        func = node.func
        if isinstance(func, ast.Name) and func.id == "sum":
            if node.keywords or any(
                isinstance(arg, ast.Starred) for arg in node.args
            ):
                raise _core._node_error(
                    "unsupported", "函数调用不支持关键字或 * 展开参数", node
                )
            if len(node.args) != 1:
                raise _core._node_error(
                    "arity", "sum 需要 1 个推导式参数（生成器或列表推导）", node
                )
            arg = node.args[0]
            if not isinstance(arg, (ast.GeneratorExp, ast.ListComp)):
                raise _core._node_error(
                    "shape", "sum 只接受生成器或列表推导式，元素必须是维度或整数", arg
                )
            return self._check_comprehension(arg, env, numeric=True)
        return super()._check_call(node, env)

    def _check_comprehension(
        self, node: ast.AST, env: Mapping[str, str], *, numeric: bool
    ) -> str:
        generators = node.generators  # type: ignore[attr-defined]
        if len(generators) != 1:
            raise _core._node_error(
                "unsupported", "推导式只允许一个 for 子句（不支持嵌套推导）", node
            )
        generator = generators[0]
        if getattr(generator, "is_async", 0):
            raise _core._node_error("unsupported", "不支持异步推导式", node)
        if generator.ifs:
            raise _core._node_error(
                "unsupported", "推导式不支持 if 过滤条件", generator.ifs[0]
            )
        target = generator.target
        if not isinstance(target, ast.Name):
            raise _core._node_error(
                "unsupported", "推导式循环变量只允许单个名称", target
            )
        if _is_range_call(generator.iter):
            self._check_range_call(generator.iter, env)
            loop_type = "int"
        else:
            if isinstance(
                generator.iter,
                (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp),
            ):
                raise _core._node_error(
                    "unsupported",
                    "推导式不支持把另一个推导式作为迭代对象（禁止嵌套）",
                    generator.iter,
                )
            iter_type = self._check_expr(generator.iter, env)
            if iter_type == "shapes":
                loop_type = "shape"
            elif iter_type == "shape":
                loop_type = "dim"
            elif iter_type == "ints":
                loop_type = "int"
            else:
                raise _core._node_error(
                    "shape",
                    "推导式只能迭代输入形状序列、形状元组、整数数组或 range(...)",
                    generator.iter,
                )
        name = target.id
        if (
            name in PORT_RESERVED_NAMES
            or name in _core._BUILTIN_NAMES
        ):
            raise _core._node_error(
                "name",
                f"推导式循环变量不能使用保留名或内建名: {name}",
                target,
            )
        # Unlike a `for` statement, a comprehension loop variable has its own
        # scope: shadowing an input parameter or local is safe because the
        # outer value is restored after the comprehension.  The evaluator
        # saves and restores the previous binding for every iteration loop.
        if name not in env and len(self._locals) >= _core.MAX_LOCALS:
            raise _core._node_error(
                "limit",
                f"局部变量过多（上限 {_core.MAX_LOCALS} 个）",
                target,
            )
        inner = dict(env)
        inner[name] = loop_type
        element_type = self._check_expr(node.elt, inner)  # type: ignore[attr-defined]
        if numeric:
            if element_type not in _core._NUMERIC_TYPES:
                raise _core._node_error(
                    "shape", "sum 的元素必须是维度或整数", node.elt  # type: ignore[attr-defined]
                )
            return "int" if element_type == "int" else "dim"
        if element_type != "shape":
            raise _core._node_error(
                "shape", "输出列表推导式必须生成形状元组", node.elt  # type: ignore[attr-defined]
            )
        return "shapes"


class PortEvaluator(_core._Evaluator):
    """Interpreter for new-style port functions; returns one or more shapes.

    The input shape sequence is a fresh list at runtime (a single shape stays
    a tuple), so a returned list is always a list of output shapes while a
    returned tuple is always one shape.  All loops share the legacy step and
    iteration budget; nothing is executed except the whitelisted AST.
    """

    def __init__(
        self,
        tree: ast.Module,
        op: _core.ShapeOp,
        shapes: Sequence[_core.Shape],
        params: Mapping[str, object] | None = None,
        *,
        output_count: int,
    ) -> None:
        super().__init__(tree, op, shapes, params)
        self._env["inputs"] = list(shapes)
        self._env["input_count"] = len(shapes)
        self._env["output_count"] = output_count

    def run_outputs(self, *, expected: int | None = None) -> tuple[_core.Shape, ...]:
        function = self._tree.body[0]
        try:
            self._exec_block(function.body)
        except _core._ReturnSignal as signal:
            value = signal.value
            ret = signal.node
        else:
            raise _core._node_error(
                "shape", "函数没有返回形状元组或形状列表", function
            )
        value_node = ret.value or ret
        if isinstance(value, tuple):
            outputs = (self._resolve_output(value, value_node, label="输出形状"),)
        elif isinstance(value, list):
            if len(value) > _core.MAX_TUPLE_ITEMS:
                raise _core._node_error(
                    "limit",
                    f"输出形状最多 {_core.MAX_TUPLE_ITEMS} 项",
                    value_node,
                )
            resolved: list[_core.Shape] = []
            for index, item in enumerate(value):
                if not isinstance(item, tuple):
                    raise _core._node_error(
                        "shape",
                        f"输出 {index + 1} 必须是形状元组",
                        value_node,
                    )
                resolved.append(
                    self._resolve_output(
                        item, value_node, label=f"输出 {index + 1} "
                    )
                )
            outputs = tuple(resolved)
        else:
            raise _core._node_error(
                "shape", "函数必须返回一个形状元组或形状列表", value_node
            )
        if expected is not None and len(outputs) != expected:
            raise _core._node_error(
                "arity",
                f"函数返回了 {len(outputs)} 个输出形状，但输出端口期望 {expected} 个",
                value_node,
                path="输出",
            )
        return outputs

    def _resolve_output(
        self, value: tuple, node: ast.AST, *, label: str
    ) -> _core.Shape:
        if len(value) > _core.MAX_TUPLE_ITEMS:
            raise _core._node_error(
                "limit",
                f"{label}最多 {_core.MAX_TUPLE_ITEMS} 项",
                node,
            )
        resolved: list[int | str] = []
        for dim in value:
            try:
                resolved.append(resolve_dim(dim))
            except ShapeError as exc:
                raise _core._node_error(
                    "shape", f"{label}维度非法: {exc.message}", node
                ) from None
            except TypeError as exc:
                raise _core._node_error(
                    "shape", f"{label}维度非法: {exc}", node
                ) from None
        return tuple(resolved)

    # -- expressions -----------------------------------------------------

    def _interpret(self, node: ast.AST) -> object:
        if isinstance(node, ast.List):
            self._tick(node)
            return self._interpret_list(node)
        if isinstance(node, ast.ListComp):
            self._tick(node)
            return self._interpret_comprehension(node)
        if isinstance(node, ast.GeneratorExp):
            raise _core._node_error(
                "unsupported", "生成器表达式只能直接用于 sum(...)", node
            )
        return super()._interpret(node)

    def _interpret_list(self, node: ast.List) -> list[tuple]:
        if len(node.elts) > _core.MAX_TUPLE_ITEMS:
            raise _core._node_error(
                "limit", f"输出列表最多 {_core.MAX_TUPLE_ITEMS} 项", node
            )
        values: list[tuple] = []
        for element in node.elts:
            value = self._interpret(element)
            if not isinstance(value, tuple):
                raise _core._node_error(
                    "shape", "输出列表的元素必须是形状元组", element
                )
            values.append(value)
        return values

    def _interpret_comprehension(self, node: ast.AST) -> list[object]:
        values: list[object] = []
        for value in self._iter_comprehension(node):
            values.append(value)
            if len(values) > _core.MAX_TUPLE_ITEMS:
                raise _core._node_error(
                    "limit",
                    f"输出列表最多 {_core.MAX_TUPLE_ITEMS} 项",
                    node,
                )
        return values

    def _iter_comprehension(self, node: ast.AST):
        generator = node.generators[0]  # type: ignore[attr-defined]
        target = generator.target.id
        if _is_range_call(generator.iter):
            bounds = [
                self._interpret_range_arg(arg) for arg in generator.iter.args
            ]
            if len(bounds) == 1:
                start, stop, step = 0, bounds[0], 1
            elif len(bounds) == 2:
                start, stop, step = bounds[0], bounds[1], 1
            else:
                start, stop, step = bounds
            if step == 0:
                raise _core._node_error(
                    "shape", "range 的步长不能为 0", generator.iter
                )
            span = range(start, stop, step)
            length = len(span)
            if length > _core.MAX_LOOP_LENGTH:
                raise _core._node_error(
                    "limit",
                    f"推导式循环次数 {length} 超过上限 {_core.MAX_LOOP_LENGTH}",
                    generator.iter,
                )
            values: Sequence = tuple(span)
        else:
            sequence = self._interpret(generator.iter)
            if not isinstance(sequence, (tuple, list)):
                raise _core._node_error(
                    "shape",
                    "推导式只能迭代输入形状序列、形状元组、整数数组或 range(...)",
                    generator.iter,
                )
            length = len(sequence)
            if length > _core.MAX_LOOP_LENGTH:
                raise _core._node_error(
                    "limit",
                    f"推导式循环次数 {length} 超过上限 {_core.MAX_LOOP_LENGTH}",
                    generator.iter,
                )
            values = sequence
        env = self._env
        previous = env.get(target, _MISSING)
        try:
            for value in values:
                self._tick(node)
                env[target] = value
                yield self._interpret(node.elt)  # type: ignore[attr-defined]
        finally:
            if previous is _MISSING:
                env.pop(target, None)
            else:
                env[target] = previous

    def _interpret_call(self, node: ast.Call) -> object:
        name = node.func.id  # type: ignore[attr-defined]
        if name == "sum":
            return self._interpret_sum(node)
        return super()._interpret_call(node)

    def _interpret_sum(self, node: ast.Call) -> object:
        if len(node.args) != 1:
            raise _core._node_error(
                "arity", "sum 需要 1 个推导式参数", node
            )
        arg = node.args[0]
        if not isinstance(arg, (ast.GeneratorExp, ast.ListComp)):
            raise _core._node_error(
                "shape", "sum 只接受生成器或列表推导式", arg
            )
        acc: object = 0
        started = False
        for value in self._iter_comprehension(arg):
            if isinstance(value, bool) or not isinstance(value, (int, str)):
                raise _core._node_error(
                    "shape", "sum 的元素必须是维度或整数", arg.elt
                )
            if isinstance(value, str):
                value = self._normalise_symbol(value, node)
            if not started:
                acc = self._check_sum_first(value, node)
                started = True
            else:
                acc = self._apply_binop(ast.Add(), acc, value, node)
        if not started:
            return 0
        return acc

    def _check_sum_first(self, value: object, node: ast.Call) -> object:
        """Apply the legacy arithmetic bound to a single sum element too."""
        if type(value) is int:
            variant = getattr(node, "_vari_type", None)
            if variant == "dim":
                if value < 0 or value > _core.MAX_DIM_LITERAL:
                    raise _core._node_error(
                        "limit",
                        f"维度计算结果 {value} 超出 0..{_core.MAX_DIM_LITERAL}"
                        "（计算所得维度须在范围内）",
                        node,
                    )
            elif abs(value) > _core.MAX_DIM_LITERAL:
                raise _core._node_error(
                    "limit",
                    f"整数结果 {value} 超过绝对值上限 {_core.MAX_DIM_LITERAL}",
                    node,
                )
        return value


__all__ = [
    "PORT_READ_NAMES",
    "PORT_RESERVED_NAMES",
    "PortEvaluator",
    "PortStaticChecker",
    "check_port_signature",
]
