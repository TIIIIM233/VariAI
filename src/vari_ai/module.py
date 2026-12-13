"""Atomic computations on shared variables. Graphs alone compose modules."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable, Collection, Mapping
from copy import deepcopy
from dataclasses import dataclass
from typing import ClassVar

from ._util import as_sequence, check_identifier, fields
from .shape import Shape, resolve_dim, resolve_shape
from .variable import Data, Variable


@dataclass(frozen=True, slots=True)
class Module(ABC):
    """A leaf in the execution plan, whether built in or defined by a user."""

    ports: ClassVar[tuple[int | None, int | None]] = (1, 1)  # None: two or more ports
    _binary_args = False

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
        if self.axis is not None and type(self.axis) is not int:
            raise TypeError("axis must be an integer")
        self._check_ports()

    def _check_ports(self) -> None:
        counts = len(self.inputs), len(self.outputs)
        for actual, expected in zip(counts, self.ports, strict=True):
            valid = actual >= 2 if expected is None else actual == expected
            if not valid:
                raise ValueError(f"{type(self).__name__} ports: expected {self.ports}, got {counts}")

    @abstractmethod
    def infer(self) -> None:
        """Set metadata with set_output(index, shape, dtype) without reading data."""

    @abstractmethod
    def compute(self) -> None:
        """Read input data and write to self.outputs[i].data."""

    def _input_shapes(self) -> tuple[Shape, ...]:
        if any(x.dtype != self.inputs[0].dtype for x in self.inputs):
            raise ValueError(f"{type(self).__name__} requires equal input dtypes")
        return tuple(x.resolve_shape() for x in self.inputs)

    @property
    def _axis(self) -> int:
        shape = self.inputs[0].shape
        axis = self.axis or 0
        if not -len(shape) <= axis < len(shape):
            raise ValueError(f"invalid axis {axis} for shape {shape}")
        return axis % len(shape)

    def _elementwise_shape(self) -> Shape:
        a, b = self._input_shapes()
        if a and b and a != b:
            raise ValueError(f"{type(self).__name__} requires equal shapes or a scalar: {a}, {b}")
        return a or b

    def _apply_elementwise(self, scalar: Callable) -> None:
        def apply(a: Data, b: Data) -> Data:
            if isinstance(a, list) and isinstance(b, list):
                return [apply(x, y) for x, y in zip(a, b, strict=True)]
            if isinstance(a, list):
                return [apply(x, b) for x in a]
            if isinstance(b, list):
                return [apply(a, y) for y in b]
            return scalar(a, b)

        left, right = self.inputs
        self.outputs[0].data = apply(left.data, right.data)

    def set_output(self, index: int, shape: Shape, dtype: str | None = None) -> None:
        """Update metadata in place, invalidating data only if the contract changed."""
        output = self.outputs[index]
        dtype = self.inputs[0].dtype if dtype is None else dtype
        check_identifier(dtype, "dtype")
        shape = resolve_shape(shape)
        if (output.dtype, output.shape) != (dtype, shape):
            output.data = None
            output.dtype, output.shape = dtype, shape

    def clear_outputs(self) -> None:
        for output in self.outputs:
            output.data = None

    def execute(self, symbols: Mapping[str, int] | None = None) -> None:
        self.clear_outputs()
        self._run(Variable.bind_shapes(self.inputs, symbols))

    def _run(self, sizes: Mapping[str, int]) -> dict[str, int]:
        """Inputs are already bound by the standalone or graph execution boundary."""
        self.infer()
        self.compute()
        return Variable.bind_shapes(self.outputs, sizes)

    def to_dict(self) -> dict[str, object]:
        name = type(self).__name__
        result: dict[str, object] = (
            {"op": name.lower()} if _BUILTINS.get(name.lower()) is type(self) else {"custom": name}
        )
        result["inputs"] = [v.name for v in self.inputs]
        result["outputs"] = [v.name for v in self.outputs]
        if self.axis is not None:
            result["axis"] = self.axis
        return result

    @staticmethod
    def from_dict(
        data: Mapping[str, object], variables: Mapping[str, Variable], *,
        custom_modules: Collection[type[Module]] = (),
    ) -> Module:
        key = "custom" if "custom" in data else "op"
        data = fields(data, {key, "inputs", "outputs"}, ("axis",))

        def ports(key: str) -> tuple[Variable, ...]:
            names = as_sequence(data[key], key)
            for name in names:
                if not isinstance(name, str) or name not in variables:
                    raise ValueError(f"unknown variable in {key}: {name!r}")
            return tuple(variables[name] for name in names)

        name = data[key]
        if key == "op":
            if not isinstance(name, str) or name not in _BUILTINS:
                raise ValueError(f"unknown module: {name!r}")
            module = _BUILTINS[name]
        else:
            matches = [
                cls for cls in custom_modules
                if issubclass(cls, Module) and cls not in _BUILTINS.values() and cls.__name__ == name
            ]
            if len(matches) != 1:
                raise ValueError(f"unknown or ambiguous custom module: {name!r}")
            module = matches[0]
        return module._from_ports(ports("inputs"), ports("outputs"), data.get("axis"))

    @classmethod
    def _from_ports(cls, inputs, outputs, axis):
        if cls._binary_args:
            if axis is not None:
                raise ValueError(f"{cls.__name__} does not accept an axis")
            (left, right), (output,) = inputs, outputs
            return cls(left, right, output)
        return cls(inputs, outputs, axis)


# Compatibility names refer to the same abstract class, not separate module types.
BaseModule = CustomModule = Module


class Add(Module):
    ports = (2, 1)
    _binary_args = True

    def __init__(self, left: Variable, right: Variable, output: Variable):
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, self._elementwise_shape())

    @staticmethod
    def scalar(a, b):
        return a + b

    def compute(self) -> None:
        self._apply_elementwise(self.scalar)


class Mul(Module):
    ports = (2, 1)
    _binary_args = True

    def __init__(self, left: Variable, right: Variable, output: Variable):
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, self._elementwise_shape())

    @staticmethod
    def scalar(a, b):
        return a * b

    def compute(self) -> None:
        self._apply_elementwise(self.scalar)


class Concat(Module):
    ports = (None, 1)

    def __init__(self, inputs: tuple[Variable, ...], output: Variable, axis: int | None = None):
        super().__init__(inputs, (output,), axis)

    @classmethod
    def _from_ports(cls, inputs, outputs, axis):
        (output,) = outputs
        return cls(inputs, output, axis)

    def infer(self) -> None:
        first, *others = self._input_shapes()
        axis = self._axis
        dim = first[axis]
        for shape in others:
            if len(shape) != len(first) or (
                shape[:axis] != first[:axis] or shape[axis + 1:] != first[axis + 1:]
            ):
                raise ValueError(f"incompatible shapes for concat on axis {axis}: {first}, {shape}")
            dim = resolve_dim(f"({dim}) + ({shape[axis]})")
        self.set_output(0, (*first[:axis], dim, *first[axis + 1:]))

    def compute(self) -> None:
        def join(parts, axis):
            if axis == 0:
                return [deepcopy(item) for part in parts for item in part]
            return [join(row, axis - 1) for row in zip(*parts, strict=True)]

        self.outputs[0].data = join([v.data for v in self.inputs], self._axis)


class Split(Module):
    ports = (1, None)

    def __init__(self, source: Variable, outputs: tuple[Variable, ...], axis: int | None = None):
        super().__init__((source,), outputs, axis)

    @classmethod
    def _from_ports(cls, inputs, outputs, axis):
        (source,) = inputs
        return cls(source, outputs, axis)

    def _width(self, size: int) -> int:
        count = len(self.outputs)
        width, remainder = divmod(size, count)
        if remainder:
            raise ValueError(f"cannot split dimension {size} evenly into {count}")
        return width

    def infer(self) -> None:
        (shape,) = self._input_shapes()
        axis, count = self._axis, len(self.outputs)
        dim = shape[axis]
        width = self._width(dim) if isinstance(dim, int) else resolve_dim(f"({dim}) // {count}")
        for i in range(count):
            self.set_output(i, (*shape[:axis], width, *shape[axis + 1:]))

    def compute(self) -> None:
        def split(data, axis):
            if axis == 0:
                width = self._width(len(data))
                return [deepcopy(data[i * width:(i + 1) * width]) for i in range(len(self.outputs))]
            parts = [[] for _ in self.outputs]
            for row in data:
                for part, chunk in zip(parts, split(row, axis - 1), strict=True):
                    part.append(chunk)
            return parts

        for output, part in zip(self.outputs, split(self.inputs[0].data, self._axis), strict=True):
            output.data = part


# JSON tags are resolved only at the serialization boundary, never during execution.
_BUILTINS = {cls.__name__.lower(): cls for cls in (Add, Mul, Concat, Split)}
