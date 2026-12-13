"""Base module contract for the model builder."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from typing import ClassVar

from ._util import as_dicts, as_mapping, port_names
from .variable import Variable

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
        if cls.name in _REGISTRY:
            raise ValueError(f"duplicate module name: {cls.name}")
        _REGISTRY[cls.name] = cls

    @property
    def arity(self) -> int:
        return len(self.inputs)

    def __call__(self, *inputs: Variable) -> dict[str, Variable]:
        if len(inputs) != self.arity:
            raise TypeError(f"{self.name} expects {self.arity} inputs, got {len(inputs)}")
        if not all(isinstance(v, Variable) for v in inputs):
            raise TypeError("all module inputs must be Variable instances")
        outputs = self.infer(inputs)
        expected = port_names(self.outputs)
        if set(outputs) != expected:
            raise ValueError(f"{self.name} returned {set(outputs)}, expected {expected}")
        if not all(isinstance(v, Variable) for v in outputs.values()):
            raise TypeError("all module outputs must be Variable instances")
        return outputs

    @abstractmethod
    def infer(self, inputs: Sequence[Variable]) -> dict[str, Variable]:
        """Return Variables keyed by output port name."""

    def to_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "inputs": as_dicts(self.inputs),
            "outputs": as_dicts(self.outputs),
            "parameters": as_dicts(self.parameters),
            "state": as_dicts(self.state),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Module:
        """Restore a registered module by name; the class defines the contract."""
        data = as_mapping(data)
        name = data.get("name")
        if not isinstance(name, str) or name not in _REGISTRY:
            raise ValueError(f"unknown module: {name!r}")
        return _REGISTRY[name]()
