"""Base module contract for the model builder."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from typing import ClassVar

from .variable import Variable

_FIELDS = ("inputs", "outputs", "parameters", "state")
_REGISTRY: dict[str, type] = {}


class Module(ABC):
    """A module with input/output contracts, parameters, and persistent state."""

    name: ClassVar[str] = "module"
    inputs: ClassVar[tuple[Variable, ...]] = ()
    outputs: ClassVar[tuple[Variable, ...]] = ()
    parameters: ClassVar[tuple[Variable, ...]] = ()
    state: ClassVar[tuple[Variable, ...]] = ()

    def __init_subclass__(cls, **kwargs) -> None:
        super().__init_subclass__(**kwargs)
        if not isinstance(cls.name, str) or not cls.name.isidentifier():
            raise ValueError(f"{cls.__name__}.name must be a valid identifier")
        for field in _FIELDS:
            items = getattr(cls, field)
            if not isinstance(items, tuple) or not all(isinstance(v, Variable) for v in items):
                raise TypeError(f"{cls.__name__}.{field} must be a tuple of Variable")
            names = [v.name for v in items]
            if len(names) != len(set(names)):
                raise ValueError(f"{cls.__name__}.{field} has duplicate names")
        if cls.name in _REGISTRY:
            raise ValueError(f"duplicate module name: {cls.name}")
        _REGISTRY[cls.name] = cls

    @property
    def arity(self) -> int:
        return len(self.inputs)

    def __call__(self, *inputs: Variable, output: str) -> Variable:
        if len(inputs) != self.arity:
            raise TypeError(f"{self.name} expects {self.arity} inputs, got {len(inputs)}")
        if not all(isinstance(v, Variable) for v in inputs):
            raise TypeError("all module inputs must be Variable instances")
        return self.infer(inputs, output)

    @abstractmethod
    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        """Return a new Variable with inferred dtype and shape."""

    def to_dict(self) -> dict[str, object]:
        data: dict[str, object] = {"name": self.name}
        data.update({field: [v.to_dict() for v in getattr(self, field)] for field in _FIELDS})
        return data

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Module:
        if not isinstance(data, Mapping):
            raise TypeError("data must be a mapping")
        try:
            name = data["name"]
            raw_fields = {field: data[field] for field in _FIELDS}
        except KeyError as exc:
            raise ValueError(f"missing field: {exc.args[0]}") from exc
        if not isinstance(name, str):
            raise ValueError("name must be a string")
        module_cls = _REGISTRY.get(name)
        if module_cls is None:
            raise ValueError(f"unknown module: {name}")
        for field, raw in raw_fields.items():
            if not isinstance(raw, (list, tuple)):
                raise TypeError(f"{field} must be a list")
            values = tuple(Variable.from_dict(item) for item in raw)
            if values != getattr(module_cls, field):
                raise ValueError(f"{name}.{field} does not match the registered module")
        return module_cls()
