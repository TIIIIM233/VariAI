"""Atomic shapes of shared variables. Graphs alone compose modules."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from typing import ClassVar

from ._util import as_sequence, fields
from .shape import Dim, Shape, broadcast_shape, resolve_dim
from .variable import Variable


def shapes_of(variables: tuple[Variable, ...]) -> tuple[Shape, ...]:
    """Symbolic shapes of a port list; all ports must share one dtype."""
    if not variables:
        raise ValueError("at least one input is required")
    if not all(isinstance(v, Variable) for v in variables):
        raise TypeError("inputs must be variables")
    if any(v.dtype != variables[0].dtype for v in variables):
        raise ValueError("input dtypes must be equal")
    return tuple(v.resolve_shape() for v in variables)


@dataclass(frozen=True, slots=True)
class Module(ABC):
    """A leaf in the plan, whether built in or defined by a user."""

    ports: ClassVar[tuple[int | None, int | None]] = (1, 1)  # None: two or more ports
    symbol: ClassVar[str | None] = None

    inputs: tuple[Variable, ...]
    outputs: tuple[Variable, ...]
    axis: int | None = None

    def __post_init__(self) -> None:
        self._check_variables()
        self._check_counts()
        self._check_axis()

    def _check_variables(self) -> None:
        if not isinstance(self.inputs, tuple) or not isinstance(self.outputs, tuple):
            raise TypeError("inputs and outputs must be tuples")
        if not all(isinstance(v, Variable) for v in (*self.inputs, *self.outputs)):
            raise TypeError("module ports must reference variables")
        if len({id(v) for v in self.outputs}) != len(self.outputs):
            raise ValueError("duplicate output variable")
        if any(x is y for x in self.inputs for y in self.outputs):
            raise ValueError("a module cannot overwrite its own input")

    def _check_counts(self) -> None:
        counts = len(self.inputs), len(self.outputs)
        for limit, count in zip(self.ports, counts):
            if (count < 2 if limit is None else count != limit):
                raise ValueError(f"{type(self).__name__} ports: expected {self.ports}, got {counts}")

    def _check_axis(self) -> None:
        if self.axis is not None and type(self.axis) is not int:
            raise TypeError("axis must be an integer")

    @property
    def expression(self) -> str:
        """Describe the computation by port names, never by shape."""
        return f"{', '.join(v.name for v in self.outputs)} = {self._call()}"

    def _call(self) -> str:
        if self.symbol is not None:
            left, right = (v.name for v in self.inputs)
            return f"{left} {self.symbol} {right}"
        args = [v.name for v in self.inputs]
        if self.axis is not None:
            args.append(f"axis={self.axis}")
        return f"{type(self).__name__}({', '.join(args)})"

    def __str__(self) -> str:
        return self.expression

    @abstractmethod
    def infer(self) -> None:
        """Infer output metadata from the inputs without reading data."""

    def set_output(self, index: int, shape: Shape, dtype: str | None = None) -> None:
        """Update the existing output variable, preserving every reader's reference."""
        self.outputs[index].set_shape(shape, self.inputs[0].dtype if dtype is None else dtype)

    def to_dict(self) -> dict[str, object]:
        """Store the operation tag and port names, never the shape."""
        result: dict[str, object] = self._tag()
        result["inputs"] = [v.name for v in self.inputs]
        result["outputs"] = [v.name for v in self.outputs]
        if self.axis is not None:
            result["axis"] = self.axis
        return result

    def _tag(self) -> dict[str, object]:
        name = type(self).__name__
        if _BUILTINS.get(name.lower()) is type(self):
            return {"op": name.lower()}
        return {"custom": name}

    @staticmethod
    def from_dict(
        data: Mapping[str, object], variables: Mapping[str, Variable], *,
        custom_modules: Collection[type[Module]] = (),
    ) -> Module:
        """Resolve a stored operation to a class and rebuild its ports."""
        key = "custom" if "custom" in data else "op"
        data = fields(data, {key, "inputs", "outputs"}, ("axis",))
        module = _lookup(data[key], key, custom_modules)
        return module._from_ports(
            _ports(data, "inputs", variables), _ports(data, "outputs", variables), data.get("axis"),
        )

    @classmethod
    def _from_ports(cls, inputs, outputs, axis):
        """Rebuild from stored ports; infix operators keep (left, right, output)."""
        if cls.symbol is None:
            return cls(inputs, outputs, axis)
        if axis is not None:
            raise ValueError(f"{cls.__name__} does not accept an axis")
        (left, right), (output,) = inputs, outputs
        return cls(left, right, output)


def _ports(data: Mapping[str, object], key: str, variables: Mapping[str, Variable]):
    names = as_sequence(data[key], key)
    for name in names:
        if not isinstance(name, str) or name not in variables:
            raise ValueError(f"unknown variable in {key}: {name!r}")
    return tuple(variables[name] for name in names)


def _lookup(name: object, key: str, custom_modules: Collection[type[Module]]) -> type[Module]:
    if key == "op":
        if not isinstance(name, str) or name not in _BUILTINS:
            raise ValueError(f"unknown module: {name!r}")
        return _BUILTINS[name]
    matches = [
        cls for cls in custom_modules
        if issubclass(cls, Module) and cls not in _BUILTINS.values() and cls.__name__ == name
    ]
    if len(matches) != 1:
        raise ValueError(f"unknown or ambiguous custom module: {name!r}")
    return matches[0]


class Add(Module):
    ports = (2, 1)
    symbol = "+"

    def __init__(
        self, left: Variable, right: Variable, output: Variable,
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, broadcast_shape(*shapes_of(self.inputs)))


class Sub(Module):
    ports = (2, 1)
    symbol = "-"

    def __init__(
        self, left: Variable, right: Variable, output: Variable,
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, broadcast_shape(*shapes_of(self.inputs)))


class Mul(Module):
    ports = (2, 1)
    symbol = "*"

    def __init__(
        self, left: Variable, right: Variable, output: Variable,
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, broadcast_shape(*shapes_of(self.inputs)))


class Div(Module):
    ports = (2, 1)
    symbol = "/"

    def __init__(
        self, left: Variable, right: Variable, output: Variable,
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, broadcast_shape(*shapes_of(self.inputs)))


class Concat(Module):
    ports = (None, 1)

    def __init__(
        self, inputs: tuple[Variable, ...], output: Variable, axis: int | None = None,
    ):
        super().__init__(inputs, (output,), axis)

    @classmethod
    def _from_ports(cls, inputs, outputs, axis):
        (output,) = outputs
        return cls(inputs, output, axis)

    def infer(self) -> None:
        first, *others = shapes_of(self.inputs)
        axis = self.inputs[0].normalize_axis(self.axis)
        total = first[axis]
        for shape in others:
            self._check_compatible(first, shape, axis)
            total = resolve_dim(f"({total}) + ({shape[axis]})")
        self.set_output(0, (*first[:axis], total, *first[axis + 1:]))

    @staticmethod
    def _check_compatible(first: Shape, other: Shape, axis: int) -> None:
        matches = (
            len(other) == len(first)
            and other[:axis] == first[:axis]
            and other[axis + 1:] == first[axis + 1:]
        )
        if not matches:
            raise ValueError(f"incompatible shapes for concat on axis {axis}: {first}, {other}")


class Split(Module):
    ports = (1, None)

    def __init__(
        self, source: Variable, outputs: tuple[Variable, ...], axis: int | None = None,
    ):
        super().__init__((source,), outputs, axis)

    @classmethod
    def _from_ports(cls, inputs, outputs, axis):
        (source,) = inputs
        return cls(source, outputs, axis)

    def infer(self) -> None:
        shape = self.inputs[0].resolve_shape()
        axis = self.inputs[0].normalize_axis(self.axis)
        width = self._width(shape[axis])
        for index in range(len(self.outputs)):
            self.set_output(index, (*shape[:axis], width, *shape[axis + 1:]))

    def _width(self, size: Dim) -> Dim:
        if not isinstance(size, int):
            return resolve_dim(f"({size}) // {len(self.outputs)}")
        width, remainder = divmod(size, len(self.outputs))
        if remainder:
            raise ValueError(f"cannot split dimension {size} evenly into {len(self.outputs)}")
        return width


# JSON tags are resolved only at the serialization boundary, never during inference.
_BUILTINS = {cls.__name__.lower(): cls for cls in (Add, Sub, Mul, Div, Concat, Split)}
