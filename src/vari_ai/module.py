"""Base module contract for the model builder."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from typing import ClassVar

from ._util import as_dicts, as_mapping, bind_variable, port_names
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

    def _variables(self) -> dict[str, Variable]:
        if not hasattr(self, "_port_vars"):
            self._port_vars = {
                var.name: Variable(var.name, var.dtype, var.shape)
                for var in (*self.inputs, *self.outputs)
            }
        return self._port_vars

    def __call__(self, *inputs: Variable) -> dict[str, Variable]:
        if len(inputs) != self.arity:
            raise TypeError(f"{self.name} expects {self.arity} inputs, got {len(inputs)}")
        if not all(isinstance(v, Variable) for v in inputs):
            raise TypeError("all module inputs must be Variable instances")
        known = {port.name: value for port, value in zip(self.inputs, inputs)}
        result = self.execute(known)
        return {port.name: result[port.name] for port in self.outputs}

    def execute(self, values: Mapping[str, Variable]) -> dict[str, Variable]:
        """Infer ports from any known input/output subset.

        With all inputs known, this runs ``infer``. Otherwise, subclasses may
        override ``infer_partial`` to infer the remaining input/output shapes.
        """
        known = dict(as_mapping(values))
        input_names = port_names(self.inputs)
        output_names = port_names(self.outputs)
        if not set(known) <= input_names | output_names:
            raise ValueError(f"unknown ports: {set(known) - input_names - output_names}")
        if not input_names <= set(known):
            inferred = self.infer_partial(known)
            for name, value in inferred.items():
                if name in known:
                    bind_variable(known[name], value)
                else:
                    target = self._variables().get(name)
                    if target is None:
                        known[name] = value
                    else:
                        bind_variable(target, value)
                        known[name] = target
            return known
        inferred = self.infer([known[port.name] for port in self.inputs])
        if set(inferred) != output_names:
            raise ValueError(f"{self.name} returned {set(inferred)}, expected {output_names}")
        result = dict(known)
        for port in self.outputs:
            if port.name in known:
                bind_variable(known[port.name], inferred[port.name])
            else:
                target = self._variables()[port.name]
                bind_variable(target, inferred[port.name])
                result[port.name] = target
        return result

    def infer_partial(self, known: Mapping[str, Variable]) -> dict[str, Variable]:
        """Override for modules that can infer from a partial port set."""
        raise NotImplementedError(f"{self.name} cannot infer partially")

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
