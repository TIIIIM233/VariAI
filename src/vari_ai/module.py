"""Shared variable wiring for built-in and user-defined modules."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Collection, Iterable, Mapping
from dataclasses import dataclass, field

from . import _ops
from ._util import as_sequence, check_identifier, fields
from .shape import Shape, resolve_shape
from .variable import Variable, bind_shapes


@dataclass(frozen=True, slots=True)
class BaseModule(ABC):
    """Implement infer and compute; the base owns the port and execution contract."""

    ports = (1, 1)
    _key = "custom"

    inputs: tuple[Variable, ...]
    outputs: tuple[Variable, ...]
    axis: int | None = None
    _op: str | None = field(default=None, kw_only=True)

    @property
    def op(self) -> str:
        return self._op if self._op is not None else type(self).__name__

    def __post_init__(self) -> None:
        if not isinstance(self.inputs, tuple) or not isinstance(self.outputs, tuple):
            raise TypeError("inputs and outputs must be tuples")
        if not all(isinstance(v, Variable) for v in (*self.inputs, *self.outputs)):
            raise TypeError("module ports must reference variables")
        if len({id(v) for v in self.outputs}) != len(self.outputs):
            raise ValueError("duplicate output variable")
        if any(x is y for x in self.inputs for y in self.outputs):
            raise ValueError("a module cannot overwrite its own input")
        if self.axis is not None and type(self.axis) is not int:
            raise TypeError("axis must be an integer")
        self._check_ports()

    def _check_ports(self) -> None:
        if (len(self.inputs), len(self.outputs)) != self.ports:
            raise ValueError(f"{self.op} expects {self.ports} (input, output) ports")

    @abstractmethod
    def infer(self) -> None:
        """Set metadata with set_output(index, shape, dtype) without reading data."""

    @abstractmethod
    def compute(self) -> None:
        """Read input data and write to self.outputs[i].data."""

    def set_output(self, index: int, shape: Shape, dtype: str | None = None) -> None:
        """Update metadata in place, invalidating data only if the contract changed."""
        output = self.outputs[index]
        dtype = self.inputs[0].dtype if dtype is None else dtype
        check_identifier(dtype, "dtype")
        shape = resolve_shape(shape)
        if (output.dtype, output.shape) != (dtype, shape):
            output.data = None
            output.dtype, output.shape = dtype, shape

    def execute(self, symbols: Mapping[str, int] | None = None) -> None:
        execute_plan((self,), self.inputs, symbols)

    def to_dict(self) -> dict[str, object]:
        result = {
            self._key: self.op,
            "inputs": [v.name for v in self.inputs],
            "outputs": [v.name for v in self.outputs],
        }
        if self.axis is not None:
            result["axis"] = self.axis
        return result

    @staticmethod
    def from_dict(
        data: Mapping[str, object], variables: Mapping[str, Variable], *,
        custom_modules: Collection[type[BaseModule]] = (),
    ) -> BaseModule:
        key = "custom" if "custom" in data else "op"
        data = fields(data, {key, "inputs", "outputs"}, ("axis",))

        def ports(key: str) -> tuple[Variable, ...]:
            names = as_sequence(data[key], key)
            for name in names:
                if not isinstance(name, str) or name not in variables:
                    raise ValueError(f"unknown variable in {key}: {name!r}")
            return tuple(variables[name] for name in names)

        args = ports("inputs"), ports("outputs"), data.get("axis")
        if key == "op":
            return Module(data[key], *args)
        matches = [m for m in custom_modules if m.__name__ == data[key]]
        if len(matches) != 1 or not issubclass(matches[0], BaseModule) or matches[0]._key != "custom":
            raise ValueError(f"unknown or ambiguous custom module: {data[key]!r}")
        return matches[0](*args)


# Retain the old public name without another inheritance layer.
CustomModule = BaseModule


class Module(BaseModule):
    """Built-in operations implement exactly the same two hooks."""

    __slots__ = ()
    _key = "op"

    def __init__(
        self, op: str, inputs: tuple[Variable, ...], outputs: tuple[Variable, ...],
        axis: int | None = None,
    ):
        super().__init__(inputs, outputs, axis, _op=op)

    def _check_ports(self) -> None:
        _ops.check_ports(self.op, len(self.inputs), len(self.outputs), self.axis)

    def infer(self) -> None:
        """Update symbolic metadata on the actual outputs, without reading data."""
        dtype = self.inputs[0].dtype
        if any(x.dtype != dtype for x in self.inputs):
            raise ValueError(f"{self.op} requires equal input dtypes")
        shapes = tuple(resolve_shape(x.shape) for x in self.inputs)
        inferred = _ops.infer_shapes(self.op, shapes, len(self.outputs), self.axis or 0)
        for index, shape in enumerate(inferred):
            self.set_output(index, shape, dtype)

    def compute(self) -> None:
        axis = self.axis % len(self.inputs[0].shape) if self.axis else 0
        values = _ops.compute(self.op, tuple(x.data for x in self.inputs), len(self.outputs), axis)
        for output, value in zip(self.outputs, values, strict=True):
            output.data = value


def execute_plan(
    modules: Collection[BaseModule], inputs: Iterable[Variable], symbols: Mapping[str, int] | None
) -> None:
    """One path for a standalone module or a graph in dependency order."""
    for module in modules:
        for output in module.outputs:
            output.data = None
    sizes = bind_shapes(inputs, symbols)
    for module in modules:
        module.infer()
        module.compute()
        sizes = bind_shapes(module.outputs, sizes)
