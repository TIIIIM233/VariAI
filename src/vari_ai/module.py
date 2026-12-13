"""Base module contract for the model builder."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from typing import ClassVar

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
        expected = {v.name for v in self.outputs}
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
            "inputs": [v.to_dict() for v in self.inputs],
            "outputs": [v.to_dict() for v in self.outputs],
            "parameters": [v.to_dict() for v in self.parameters],
            "state": [v.to_dict() for v in self.state],
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Module:
        """Restore a registered module by name; the class defines the contract."""
        name = data.get("name")
        if not isinstance(name, str) or name not in _REGISTRY:
            raise ValueError(f"unknown module: {name!r}")
        return _REGISTRY[name]()
