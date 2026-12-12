"""Output dtype inference for basic operators."""

from __future__ import annotations

from collections.abc import Sequence

from .variable import Variable


def _is_float_or_complex(dtype: str) -> bool:
    return dtype == "bfloat16" or dtype.startswith("float") or dtype.startswith("complex")


def infer_output_dtype(op: str, inputs: Sequence[Variable]) -> str:
    """Infer the output dtype for one basic operator.

    Basic operators require all inputs to have the same dtype. Division
    additionally requires a floating or complex dtype.
    """
    if not inputs:
        raise ValueError("dtype inference requires at least one input")
    dtype = inputs[0].dtype
    for x in inputs[1:]:
        if x.dtype != dtype:
            raise TypeError(f"{op}: dtype mismatch: {dtype} vs {x.dtype}")
    if op == "div" and not _is_float_or_complex(dtype):
        raise TypeError(f"{op}: requires a floating dtype, got {dtype}")
    return dtype
