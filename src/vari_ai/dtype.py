"""Output dtype inference."""

from __future__ import annotations

from collections.abc import Sequence

from .variable import Variable


def infer_output_dtype(op: str, inputs: Sequence[Variable]) -> str:
    """Return the shared dtype; div additionally requires float/complex."""
    if not inputs:
        raise ValueError("at least one input is required")
    dtype = inputs[0].dtype
    for x in inputs[1:]:
        if x.dtype != dtype:
            raise TypeError(f"{op}: dtype mismatch: {dtype} vs {x.dtype}")
    if op == "div" and not (dtype == "bfloat16" or dtype.startswith(("float", "complex"))):
        raise TypeError(f"{op}: requires a floating dtype, got {dtype}")
    return dtype
