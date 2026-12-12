"""Shape-only operators for the model builder.

Operators are Modules with no parameters and no persistent state.
"""

from __future__ import annotations

from collections.abc import Sequence

from .dtype import infer_output_dtype
from .module import Module
from .variable import Variable


class Operator(Module):
    """A parameterless, stateless Module: Variables in, one Variable out."""


class Elementwise(Operator):
    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        shape = inputs[0].shape
        if any(x.shape != shape for x in inputs):
            raise ValueError(f"shape mismatch: {[x.shape for x in inputs]}")
        return Variable(output, infer_output_dtype(self.name, inputs), shape)


class Add(Elementwise):
    name = "add"; arity = 2


class Sub(Elementwise):
    name = "sub"; arity = 2


class Mul(Elementwise):
    name = "mul"; arity = 2


class Div(Elementwise):
    name = "div"; arity = 2


class Relu(Elementwise):
    name = "relu"; arity = 1


class MatMul(Operator):
    name = "matmul"; arity = 2

    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        left, right = inputs
        if len(left.shape) < 2 or len(right.shape) < 2:
            raise ValueError("matmul requires rank >= 2")
        if left.shape[:-2] != right.shape[:-2] or left.shape[-1] != right.shape[-2]:
            raise ValueError(f"matmul shape mismatch: {left.shape} vs {right.shape}")
        shape = left.shape[:-2] + (left.shape[-2], right.shape[-1])
        return Variable(output, infer_output_dtype(self.name, inputs), shape)


class Transpose(Operator):
    name = "transpose"; arity = 1

    def __init__(self, axes: tuple[int, ...]):
        self.axes = axes

    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        x = inputs[0]
        if sorted(self.axes) != list(range(len(x.shape))):
            raise ValueError(f"axes must permute 0..{len(x.shape) - 1}")
        shape = tuple(x.shape[i] for i in self.axes)
        return Variable(output, infer_output_dtype(self.name, inputs), shape)


class Concat(Operator):
    name = "concat"; arity = 2

    def __init__(self, axis: int):
        self.axis = axis

    def infer(self, inputs: Sequence[Variable], output: str) -> Variable:
        left, right = inputs
        rank = len(left.shape)
        axis = self.axis if self.axis >= 0 else self.axis + rank
        if not 0 <= axis < rank or len(right.shape) != rank:
            raise ValueError(f"concat axis/rank mismatch: {left.shape} vs {right.shape}")
        if left.shape[:axis] + left.shape[axis + 1:] != right.shape[:axis] + right.shape[axis + 1:]:
            raise ValueError(f"concat shape mismatch: {left.shape} vs {right.shape}")
        size = left.shape[axis]
        if not isinstance(size, int) or not isinstance(right.shape[axis], int):
            raise ValueError("concat axis must have concrete integer sizes")
        shape = list(left.shape)
        shape[axis] = size + right.shape[axis]
        return Variable(output, infer_output_dtype(self.name, inputs), tuple(shape))
