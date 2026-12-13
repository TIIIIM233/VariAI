"""Atomic shapes of shared variables. Graphs alone compose modules."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from typing import ClassVar

from ._util import as_sequence, fields
from .shape import Shape, broadcast_shape, resolve_dim
from .variable import Variable


@dataclass(frozen=True, slots=True)
class Module(ABC):
    """A leaf in the plan, whether built in or defined by a user."""

    ports: ClassVar[tuple[int | None, int | None]] = (1, 1)  # None: two or more ports
    _binary_args = False
    symbol: ClassVar[str | None] = None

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
        counts = len(self.inputs), len(self.outputs)
        for actual, expected in zip(counts, self.ports, strict=True):
            if not (actual >= 2 if expected is None else actual == expected):
                raise ValueError(f"{type(self).__name__} ports: expected {self.ports}, got {counts}")

    @property
    def expression(self) -> str:
        """Describe the computation by port names, never by shape."""
        if self.symbol is None:
            args = [v.name for v in self.inputs]
            if self.axis is not None:
                args.append(f"axis={self.axis}")
            call = f"{type(self).__name__}({', '.join(args)})"
            return f"{', '.join(v.name for v in self.outputs)} = {call}"
        left, right = (v.name for v in self.inputs)
        return f"{self.outputs[0].name} = {left} {self.symbol} {right}"

    def __str__(self) -> str:
        return self.expression

    @abstractmethod
    def infer(self) -> None:
        """Infer output metadata from the inputs without reading data."""

    def set_output(self, index: int, shape: Shape, dtype: str | None = None) -> None:
        """Update the existing output variable, preserving every reader's reference."""
        self.outputs[index].set_spec(shape, self.inputs[0].dtype if dtype is None else dtype)

    def to_dict(self) -> dict[str, object]:
        """Store the operation tag and port names, never the shape."""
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
        """Resolve a stored operation to a class and rebuild its ports."""
        key = "custom" if "custom" in data else "op"
        data = fields(data, {key, "inputs", "outputs"}, ("axis",))

        def ports(name: str) -> tuple[Variable, ...]:
            names = as_sequence(data[name], name)
            for variable in names:
                if not isinstance(variable, str) or variable not in variables:
                    raise ValueError(f"unknown variable in {name}: {variable!r}")
            return tuple(variables[variable] for variable in names)

        name = data[key]
        if key == "op":
            if not isinstance(name, str) or name not in _BUILTINS:
                raise ValueError(f"unknown module: {name!r}")
            module = _BUILTINS[name]
        else:
            matches = [
                cls for cls in custom_modules
                if issubclass(cls, Module) and cls not in _BUILTINS.values()
                and cls.__name__ == name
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


class Add(Module):
    ports = (2, 1)
    _binary_args = True
    symbol = "+"

    def __init__(
        self, left: Variable, right: Variable, output: Variable,
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, broadcast_shape(*Variable.input_shapes(*self.inputs)))


class Sub(Module):
    ports = (2, 1)
    _binary_args = True
    symbol = "-"

    def __init__(
        self, left: Variable, right: Variable, output: Variable,
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, broadcast_shape(*Variable.input_shapes(*self.inputs)))


class Mul(Module):
    ports = (2, 1)
    _binary_args = True
    symbol = "*"

    def __init__(
        self, left: Variable, right: Variable, output: Variable,
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, broadcast_shape(*Variable.input_shapes(*self.inputs)))


class Div(Module):
    ports = (2, 1)
    _binary_args = True
    symbol = "/"

    def __init__(
        self, left: Variable, right: Variable, output: Variable,
    ) -> None:
        super().__init__((left, right), (output,))

    def infer(self) -> None:
        self.set_output(0, broadcast_shape(*Variable.input_shapes(*self.inputs)))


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
        first, *others = Variable.input_shapes(*self.inputs)
        axis = self.inputs[0].normalize_axis(self.axis)
        dim = first[axis]
        for shape in others:
            if len(shape) != len(first) or (
                shape[:axis] != first[:axis] or shape[axis + 1:] != first[axis + 1:]
            ):
                raise ValueError(f"incompatible shapes for concat on axis {axis}: {first}, {shape}")
            dim = resolve_dim(f"({dim}) + ({shape[axis]})")
        self.set_output(0, (*first[:axis], dim, *first[axis + 1:]))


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
        axis, count = self.inputs[0].normalize_axis(self.axis), len(self.outputs)
        dim = shape[axis]
        if isinstance(dim, int):
            width, remainder = divmod(dim, count)
            if remainder:
                raise ValueError(f"cannot split dimension {dim} evenly into {count}")
        else:
            width = resolve_dim(f"({dim}) // {count}")
        for i in range(count):
            self.set_output(i, (*shape[:axis], width, *shape[axis + 1:]))


# JSON tags are resolved only at the serialization boundary, never during inference.
_BUILTINS = {cls.__name__.lower(): cls for cls in (Add, Sub, Mul, Div, Concat, Split)}
