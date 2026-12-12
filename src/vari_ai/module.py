"""Base module contract for the model builder."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from typing import ClassVar

from .variable import Variable


class Module(ABC):
    """A module with typed Variables, optional parameters, and persistent state.

    Variables are the only value type. Membership in ``parameters`` or
    ``state`` is the marker: there are no separate Parameter or State classes.
    Subclasses implement ``infer`` to map input Variables to one output
    Variable. Operators are Modules whose ``parameters`` and ``state`` are
    empty.
    """

    name: ClassVar[str]
    arity: ClassVar[int | tuple[int, int]] = 1
    # Markers only: Variables listed here are parameters or persistent state.
    parameters: ClassVar[tuple[Variable, ...]] = ()
    state: ClassVar[tuple[Variable, ...]] = ()

    def __call__(self, *inputs: Variable, output: str) -> Variable:
        self._check_arity(len(inputs))
        if not all(isinstance(x, Variable) for x in inputs):
            raise TypeError("all module inputs must be Variable instances")
        return self.infer(inputs, output)

    def _check_arity(self, count: int) -> None:
        if isinstance(self.arity, int):
            ok = count == self.arity
        else:
            low, high = self.arity
            ok = low <= count <= high
        if not ok:
            raise TypeError(f"{self.name} expects arity {self.arity}, got {count}")

    @abstractmethod
    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        """Return a new Variable with inferred dtype and shape."""
