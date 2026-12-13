"""Base module contract for the model builder."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from typing import ClassVar

from .variable import Variable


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
        for field in ("inputs", "outputs", "parameters", "state"):
            items = getattr(cls, field)
            if not isinstance(items, tuple) or not all(isinstance(v, Variable) for v in items):
                raise TypeError(f"{cls.__name__}.{field} must be a tuple of Variable")
            names = [v.name for v in items]
            if len(names) != len(set(names)):
                raise ValueError(f"{cls.__name__}.{field} has duplicate names")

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
        return {
            "name": self.name,
            "inputs": [v.to_dict() for v in self.inputs],
            "outputs": [v.to_dict() for v in self.outputs],
            "parameters": [v.to_dict() for v in self.parameters],
            "state": [v.to_dict() for v in self.state],
        }
