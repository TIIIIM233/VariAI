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

from .errors import UnknownField, UnknownOp, WireError
from .shape import Shape
from .variable import Variable

_PORTS = ("inputs", "outputs")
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
        infer = cls.__dict__.get("infer")
        if infer is None or getattr(infer, "__isabstractmethod__", False):
            return
        key = cls.name or cls.__name__
        existing = _REGISTRY.get(key)
        if existing is not None and existing is not cls:
            raise WireError(f"模块名已登记: {key}")
        _REGISTRY[key] = cls

    def __post_init__(self) -> None:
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

    @classmethod
    def config_fields(cls) -> tuple[str, ...]:
        """Return the configuration field names: every field except the ports."""
        return tuple(
            field.name
            for field in dataclasses.fields(cls)
            if field.name not in _PORTS
        )

    def to_dict(self) -> dict[str, object]:
        """Serialise the op key, port names, and every configuration field."""
        data: dict[str, object] = {
            "op": self.name or type(self).__name__,
            "inputs": [port.name for port in self.inputs],
            "outputs": [port.name for port in self.outputs],
        }
        for field in dataclasses.fields(type(self)):
            if field.name not in _PORTS:
                data[field.name] = getattr(self, field.name)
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

        config_names = module_cls.config_fields()
        provided = set(data) - {"op", *_PORTS}
        unknown = provided - set(config_names)
        if unknown:
            names = ", ".join(sorted(unknown))
            raise UnknownField(f"模块配置包含未知字段: {names}")

        fields = {
            field.name: field
            for field in dataclasses.fields(module_cls)
            if field.name not in _PORTS
        }
        missing = [
            name
            for name in config_names
            if name not in data
            and fields[name].default is dataclasses.MISSING
            and fields[name].default_factory is dataclasses.MISSING
        ]
        if missing:
            names = ", ".join(missing)
            raise UnknownField(f"模块配置缺少必需字段: {names}")

        node = module_cls.__new__(module_cls)
        object.__setattr__(node, "inputs", _resolve_ports(data, "inputs", variables))
        object.__setattr__(
            node, "outputs", _resolve_ports(data, "outputs", variables)
        )
        for name in config_names:
            field = fields[name]
            if name in data:
                value = data[name]
            elif field.default is not dataclasses.MISSING:
                value = field.default
            else:
                value = field.default_factory()
            object.__setattr__(node, name, value)
        node.__post_init__()
        return node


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


__all__ = ["Module", "registered"]
