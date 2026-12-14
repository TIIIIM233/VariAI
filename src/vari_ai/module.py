"""Module: a dataclass-backed operator class with structural ports.

A module class owns its ports (``inputs``/``outputs``), its own configuration
fields, and an ``infer()`` method that writes output metadata only.  The base
class validates structure and nothing else: constructors are free to have any
signature.  Serialisation knows only fields, so anything that must survive a
round trip has to be declared as a dataclass field.
"""

from __future__ import annotations

import dataclasses
from abc import ABC, abstractmethod
from collections.abc import Mapping
from types import MappingProxyType
from typing import ClassVar

from .errors import ShapeError, TypeMismatch, UnknownField, UnknownOp, WireError
from .shape import Dim, Shape, broadcast_shape, resolve_dim
from .variable import Variable

_PORTS = ("inputs", "outputs")
_RESERVED_CONFIG_FIELDS = frozenset({"op", *_PORTS})
_REGISTRY: dict[str, type[Module]] = {}


def registered() -> Mapping[str, type[Module]]:
    """Return the read-only table of module classes by serialised op name."""
    return MappingProxyType(_REGISTRY)


@dataclasses.dataclass
class Module(ABC):
    """Base class for operators: identity ports plus configuration fields."""

    inputs: tuple[Variable, ...]
    outputs: tuple[Variable, ...]

    name: ClassVar[str | None] = None

    def __init_subclass__(cls, **kwargs: object) -> None:
        super().__init_subclass__(**kwargs)
        infer = getattr(cls, "infer", None)
        if infer is None or getattr(infer, "__isabstractmethod__", False):
            return
        key = cls.name or cls.__name__
        existing = _REGISTRY.get(key)
        if existing is not None and existing is not cls:
            raise WireError(f"模块名已登记: {key}")
        _REGISTRY[key] = cls

    def __post_init__(self) -> None:
        # The field schema is validated first: a config field that shadows the
        # wire keys or the port fields would otherwise break serialisation.
        _config_fields(type(self))
        for port in _PORTS:
            value = getattr(self, port)
            if not isinstance(value, tuple):
                raise TypeError(
                    f"{port} 必须是变量元组，收到 {type(value).__name__}"
                )
            for element in value:
                if not isinstance(element, Variable):
                    raise TypeError(
                        f"{port} 的元素必须是 Variable，收到 {type(element).__name__}"
                    )
        for index, output in enumerate(self.outputs):
            if any(output is other for other in self.outputs[:index]):
                raise WireError(f"输出重复: {output.name}")
            if any(output is source for source in self.inputs):
                raise WireError(f"输出不能是输入: {output.name}")

    @abstractmethod
    def infer(self) -> None:
        """Write output metadata; never read or write data."""

    def set_output(self, index: int, shape: Shape) -> None:
        """Write the shape of one output port."""
        self.outputs[index].set_shape(shape)

    @property
    def expression(self) -> str:
        """Render the computation using port names only."""
        outputs = ", ".join(port.name for port in self.outputs)
        sources = ", ".join(port.name for port in self.inputs)
        op = self.name or type(self).__name__
        return f"{outputs} = {op}({sources})"

    def to_dict(self) -> dict[str, object]:
        """Serialise the op key, port names, and every configuration field."""
        data: dict[str, object] = {
            "op": self.name or type(self).__name__,
            "inputs": [port.name for port in self.inputs],
            "outputs": [port.name for port in self.outputs],
        }
        for name in _config_fields(type(self)):
            data[name] = getattr(self, name)
        return data

    @classmethod
    def from_dict(
        cls, data: Mapping[str, object], variables: Mapping[str, Variable]
    ) -> Module:
        """Rebuild a module by fields; the constructor is never replayed."""
        if not isinstance(data, Mapping):
            raise TypeError(f"模块数据必须是映射，收到 {type(data).__name__}")
        if "op" not in data:
            raise UnknownField("模块数据缺少 op 字段")
        op = data["op"]
        if not isinstance(op, str):
            raise UnknownOp(f"op 必须是字符串，收到 {type(op).__name__}")
        module_cls = registered().get(op)
        if module_cls is None:
            raise UnknownOp(f"未登记的模块: {op}")

        fields = _config_fields(module_cls)
        provided = set(data) - {"op", *_PORTS}
        unknown = provided - set(fields)
        if unknown:
            names = ", ".join(sorted(unknown))
            raise UnknownField(f"模块配置包含未知字段: {names}")

        missing = [
            name
            for name, field in fields.items()
            if name not in data
            and field.default is dataclasses.MISSING
            and field.default_factory is dataclasses.MISSING
        ]
        if missing:
            names = ", ".join(missing)
            raise UnknownField(f"模块配置缺少必需字段: {names}")

        node = module_cls.__new__(module_cls)
        object.__setattr__(node, "inputs", _resolve_ports(data, "inputs", variables))
        object.__setattr__(
            node, "outputs", _resolve_ports(data, "outputs", variables)
        )
        for name, field in fields.items():
            if name in data:
                value = data[name]
            elif field.default is not dataclasses.MISSING:
                value = field.default
            else:
                value = field.default_factory()
            object.__setattr__(node, name, value)
        node.__post_init__()
        return node


def _config_fields(cls: type[Module]) -> dict[str, dataclasses.Field[object]]:
    """Return configuration fields by name: every dataclass field but the ports.

    The dataclass fields are the single schema source for both ``to_dict`` and
    ``from_dict``; there is deliberately no overridable hook here.  Field names
    that the wire format already owns (the op key and the port keys) are
    rejected: a config field with one of those names could not round-trip.
    """
    fields: dict[str, dataclasses.Field[object]] = {}
    for field in dataclasses.fields(cls):
        base = Module.__dataclass_fields__.get(field.name)
        if field.name in _PORTS and field is base:
            continue
        fields[field.name] = field
    reserved = sorted(set(fields) & _RESERVED_CONFIG_FIELDS)
    if reserved:
        names = ", ".join(reserved)
        raise WireError(f"模块配置字段不能使用保留名: {names}")
    return fields


def _resolve_ports(
    data: Mapping[str, object],
    key: str,
    variables: Mapping[str, Variable],
) -> tuple[Variable, ...]:
    raw = data.get(key, ())
    if not isinstance(raw, (list, tuple)):
        raise WireError(f"{key} 必须是变量名数组，收到 {type(raw).__name__}")
    ports: list[Variable] = []
    for name in raw:
        if not isinstance(name, str):
            raise WireError(f"{key} 的元素必须是变量名，收到 {type(name).__name__}")
        port = variables.get(name)
        if port is None:
            raise WireError(f"未知变量: {name}")
        ports.append(port)
    return tuple(ports)


class _Elementwise:
    """Shared contract for the four elementwise binary operators.

    A plain mixin, deliberately not a ``Module`` subclass: it adds the
    ``symbol``, the 2-in/1-out plus single-dtype validation, and infix
    expression rendering, while each concrete operator keeps its own ``infer``
    so only those four classes reach the registry.  ``__post_init__`` is the
    only hook ``from_dict`` is guaranteed to run, so every check lives here.
    """

    symbol: ClassVar[str] = ""

    def __post_init__(self) -> None:
        super().__post_init__()
        if len(self.inputs) != 2 or len(self.outputs) != 1:
            raise WireError(
                f"{type(self).__name__} 必须是 2 进 1 出，"
                f"收到 {len(self.inputs)} 进 {len(self.outputs)} 出"
            )
        dtypes = {port.dtype for port in (*self.inputs, *self.outputs)}
        if len(dtypes) != 1:
            names = ", ".join(sorted(dtypes))
            raise WireError(f"逐元素算子要求端口 dtype 一致，收到: {names}")

    @property
    def expression(self) -> str:
        """Render infix arithmetic from port names only."""
        outputs = ", ".join(port.name for port in self.outputs)
        left, right = (port.name for port in self.inputs)
        return f"{outputs} = {left} {self.symbol} {right}"


class Add(_Elementwise, Module):
    """Elementwise addition with trailing-axis broadcasting."""

    name = "add"
    symbol = "+"

    def __init__(
        self, left: Variable, right: Variable, output: Variable
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(
            0, broadcast_shape(*[port.resolve_shape() for port in self.inputs])
        )


class Sub(_Elementwise, Module):
    """Elementwise subtraction with trailing-axis broadcasting."""

    name = "sub"
    symbol = "-"

    def __init__(
        self, left: Variable, right: Variable, output: Variable
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(
            0, broadcast_shape(*[port.resolve_shape() for port in self.inputs])
        )


class Mul(_Elementwise, Module):
    """Elementwise multiplication with trailing-axis broadcasting."""

    name = "mul"
    symbol = "*"

    def __init__(
        self, left: Variable, right: Variable, output: Variable
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(
            0, broadcast_shape(*[port.resolve_shape() for port in self.inputs])
        )


class Div(_Elementwise, Module):
    """Elementwise division with trailing-axis broadcasting."""

    name = "div"
    symbol = "/"

    def __init__(
        self, left: Variable, right: Variable, output: Variable
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(
            0, broadcast_shape(*[port.resolve_shape() for port in self.inputs])
        )


def _validate_axis(axis: int | None) -> None:
    """Reject an axis that is neither an integer nor ``None``."""
    if axis is not None and (isinstance(axis, bool) or not isinstance(axis, int)):
        raise TypeMismatch(f"axis 必须是整数或 None，收到 {type(axis).__name__}")


def _axis_for(variable: Variable, shape: Shape, axis: int | None) -> int:
    """Normalise one axis, reporting every misuse as a ``ShapeError``.

    A rank-0 shape is either a scalar or an input whose shape is still unknown;
    neither has an axis to operate on, so ``normalize_axis`` must not be asked
    to index one.  Its out-of-range ``ValueError`` is translated here so the
    module boundary only ever raises ``VariError`` subclasses.
    """
    if not shape:
        raise ShapeError(
            f"变量 {variable.name!r} 的形状未知或为标量，无法确定 axis"
        )
    try:
        return variable.normalize_axis(axis)
    except ValueError as exc:
        raise ShapeError(str(exc)) from exc


def _axis_expression(node: Module) -> str:
    """Render ports by name, appending the ``axis`` field when it is set."""
    outputs = ", ".join(port.name for port in node.outputs)
    arguments = [port.name for port in node.inputs]
    if node.axis is not None:
        arguments.append(f"axis={node.axis}")
    op = node.name or type(node).__name__
    return f"{outputs} = {op}({', '.join(arguments)})"


@dataclasses.dataclass
class Concat(Module):
    """Concatenate inputs along one axis, adding that axis' lengths."""

    name = "concat"

    axis: int | None = None

    def __init__(
        self,
        inputs: tuple[Variable, ...],
        output: Variable,
        axis: int | None = None,
    ) -> None:
        # The base has no ``axis`` parameter: set the field first so the
        # ``__post_init__`` that the base initialiser dispatches sees it.
        self.axis = axis
        super().__init__(inputs, (output,))

    def __post_init__(self) -> None:
        super().__post_init__()
        _validate_axis(self.axis)
        if len(self.outputs) != 1:
            raise WireError(
                f"Concat 必须是 N 进 1 出，收到 {len(self.outputs)} 出"
            )
        if len(self.inputs) < 2:
            raise ShapeError(
                f"Concat 至少需要两个输入，收到 {len(self.inputs)} 个"
            )

    @property
    def expression(self) -> str:
        """Render the concatenation, including the axis when set."""
        return _axis_expression(self)

    def infer(self) -> None:
        first, *others = (port.resolve_shape() for port in self.inputs)
        axis = _axis_for(self.inputs[0], first, self.axis)
        total = first[axis]
        for shape in others:
            self._check_compatible(first, shape, axis)
            total = resolve_dim(f"({total}) + ({shape[axis]})")
        self.set_output(0, (*first[:axis], total, *first[axis + 1:]))

    @staticmethod
    def _check_compatible(first: Shape, other: Shape, axis: int) -> None:
        """Every axis but ``axis`` must match the first input exactly."""
        if (
            len(other) != len(first)
            or other[:axis] != first[:axis]
            or other[axis + 1:] != first[axis + 1:]
        ):
            raise ShapeError(f"axis {axis} 两侧形状不兼容: {first} 与 {other}")


@dataclasses.dataclass
class Split(Module):
    """Split one axis into equal parts, one per output."""

    name = "split"

    axis: int | None = None

    def __init__(
        self,
        source: Variable,
        outputs: tuple[Variable, ...],
        axis: int | None = None,
    ) -> None:
        # Same staging as ``Concat``: the field exists before ``__post_init__``.
        self.axis = axis
        super().__init__((source,), outputs)

    def __post_init__(self) -> None:
        super().__post_init__()
        _validate_axis(self.axis)
        if len(self.inputs) != 1:
            raise WireError(
                f"Split 必须是 1 进 N 出，收到 {len(self.inputs)} 进"
            )
        if not self.outputs:
            raise ShapeError("Split 至少需要一个输出")

    @property
    def expression(self) -> str:
        """Render the split, including the axis when set."""
        return _axis_expression(self)

    def infer(self) -> None:
        shape = self.inputs[0].resolve_shape()
        axis = _axis_for(self.inputs[0], shape, self.axis)
        width = self._width(shape[axis], len(self.outputs))
        piece = (*shape[:axis], width, *shape[axis + 1:])
        for index in range(len(self.outputs)):
            self.set_output(index, piece)

    @staticmethod
    def _width(size: Dim, count: int) -> Dim:
        """Even share of one concrete size, or its symbolic division."""
        if not isinstance(size, int):
            return resolve_dim(f"({size}) // {count}")
        width, remainder = divmod(size, count)
        if remainder:
            raise ShapeError(f"维度 {size} 无法被 {count} 等分")
        return width


__all__ = [
    "Add",
    "Concat",
    "Div",
    "Module",
    "Mul",
    "Split",
    "Sub",
    "registered",
]
