"""Shape-only operators for the model builder.

Operators are Modules with no parameters and no persistent state.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import ClassVar

from .dtype import infer_output_dtype
from .module import Module
from .variable import Variable


class Operator(Module):
    """A parameterless, stateless Module: Variables in, one Variable out."""

    parameters: ClassVar[tuple] = ()
    state: ClassVar[tuple] = ()


class ElementwiseUnary(Operator):
    arity = 1

    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        x = inputs[0]
        return Variable(output, infer_output_dtype(self.name, inputs), x.shape)


class ElementwiseBinary(Operator):
    arity = 2

    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        left, right = inputs
        if left.shape != right.shape:
            raise ValueError(f"shape mismatch: {left.shape} vs {right.shape}")
        return Variable(output, infer_output_dtype(self.name, inputs), left.shape)


class Add(ElementwiseBinary):
    name = "add"


class Sub(ElementwiseBinary):
    name = "sub"


class Mul(ElementwiseBinary):
    name = "mul"


class Div(ElementwiseBinary):
    name = "div"


class Relu(ElementwiseUnary):
    name = "relu"


class MatMul(Operator):
    name = "matmul"
    arity = 2

    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        left, right = inputs
        if len(left.shape) < 2 or len(right.shape) < 2:
            raise ValueError("matmul requires both operands to have rank >= 2")
        if left.shape[:-2] != right.shape[:-2]:
            raise ValueError(f"batch shape mismatch: {left.shape[:-2]} vs {right.shape[:-2]}")
        if left.shape[-1] != right.shape[-2]:
            raise ValueError(f"inner shape mismatch: {left.shape[-1]} vs {right.shape[-2]}")
        dtype = infer_output_dtype(self.name, inputs)
        shape = left.shape[:-2] + (left.shape[-2], right.shape[-1])
        return Variable(output, dtype, shape)


class Transpose(Operator):
    name = "transpose"
    arity = 1

    def __init__(self, axes: tuple[int, ...]):
        self.axes = tuple(axes)

    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        x = inputs[0]
        rank = len(x.shape)
        if sorted(self.axes) != list(range(rank)):
            raise ValueError(f"axes must be a permutation of 0..{rank - 1}")
        return Variable(output, infer_output_dtype(self.name, inputs), tuple(x.shape[i] for i in self.axes))


class Concat(Operator):
    name = "concat"
    arity = (1, 64)

    def __init__(self, axis: int):
        self.axis = axis

    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        if not inputs:
            raise ValueError("concat requires at least one input")
        rank = len(inputs[0].shape)
        axis = self.axis if self.axis >= 0 else self.axis + rank
        if not 0 <= axis < rank:
            raise ValueError(f"concat axis out of range: {self.axis}")
        dtype = infer_output_dtype(self.name, inputs)
        for x in inputs[1:]:
            if len(x.shape) != rank:
                raise ValueError("concat inputs must have the same rank")
            for i, (a, b) in enumerate(zip(inputs[0].shape, x.shape)):
                if i != axis and a != b:
                    raise ValueError(f"concat shape mismatch on axis {i}: {a} vs {b}")
        axis_dims = [x.shape[axis] for x in inputs]
        if not all(isinstance(d, int) for d in axis_dims):
            raise ValueError("concat requires concrete integer sizes on the concat axis")
        shape = list(inputs[0].shape)
        shape[axis] = sum(axis_dims)
        return Variable(output, dtype, tuple(shape))
