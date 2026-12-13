"""A module wires variables to a named operation. It never owns tensor data."""

from __future__ import annotations

from collections.abc import Collection, Iterable, Mapping
from dataclasses import dataclass

from . import _ops
from ._util import as_sequence, fields
from .shape import resolve_shape
from .variable import Variable, bind_shapes


@dataclass(frozen=True, slots=True)
class Module:
    op: str
    inputs: tuple[Variable, ...]
    outputs: tuple[Variable, ...]
    axis: int | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.inputs, tuple) or not isinstance(self.outputs, tuple):
            raise TypeError("inputs and outputs must be tuples")
        if not all(isinstance(v, Variable) for v in (*self.inputs, *self.outputs)):
            raise TypeError("module ports must reference variables")
        if len({id(v) for v in self.outputs}) != len(self.outputs):
            raise ValueError("duplicate output variable")
        if any(x is y for x in self.inputs for y in self.outputs):
            raise ValueError("a module cannot overwrite its own input")
        _ops.check_ports(self.op, len(self.inputs), len(self.outputs), self.axis)

    def infer(self) -> None:
        """Update symbolic metadata on the actual outputs, without reading data."""
        dtype = self.inputs[0].dtype
        if any(x.dtype != dtype for x in self.inputs):
            raise ValueError(f"{self.op} requires equal input dtypes")
        shapes = tuple(resolve_shape(x.shape) for x in self.inputs)
        inferred = _ops.infer_shapes(self.op, shapes, len(self.outputs), self.axis or 0)
        for output, shape in zip(self.outputs, inferred, strict=True):
            if (output.dtype, output.shape) != (dtype, shape):
                output.data = None
                output.dtype, output.shape = dtype, shape

    def execute(self, symbols: Mapping[str, int] | None = None) -> None:
        execute_plan((self,), self.inputs, symbols)

    def _compute(self) -> None:
        axis = self.axis % len(self.inputs[0].shape) if self.axis else 0
        values = _ops.compute(self.op, tuple(x.data for x in self.inputs), len(self.outputs), axis)
        for output, value in zip(self.outputs, values, strict=True):
            output.data = value

    def to_dict(self) -> dict[str, object]:
        result = {
            "op": self.op,
            "inputs": [v.name for v in self.inputs],
            "outputs": [v.name for v in self.outputs],
        }
        if self.axis is not None:
            result["axis"] = self.axis
        return result

    @classmethod
    def from_dict(cls, data: Mapping[str, object], variables: Mapping[str, Variable]) -> Module:
        data = fields(data, {"op", "inputs", "outputs"}, ("axis",))

        def ports(key: str) -> tuple[Variable, ...]:
            names = as_sequence(data[key], key)
            for name in names:
                if not isinstance(name, str) or name not in variables:
                    raise ValueError(f"unknown variable in {key}: {name!r}")
            return tuple(variables[name] for name in names)

        return cls(data["op"], ports("inputs"), ports("outputs"), data.get("axis"))


def execute_plan(
    modules: Collection[Module], inputs: Iterable[Variable], symbols: Mapping[str, int] | None
) -> None:
    """One path for a standalone module or a graph in dependency order."""
    for module in modules:
        for output in module.outputs:
            output.data = None
    sizes = bind_shapes(inputs, symbols)
    for module in modules:
        module.infer()
        module._compute()
        bind_shapes(module.outputs, sizes)
