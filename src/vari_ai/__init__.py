"""VariAI: variable-centric model graphs with symbolic shapes."""

from .errors import (
    Ambiguous,
    CycleError,
    ShapeConflict,
    ShapeError,
    SolverMissing,
    TypeMismatch,
    UnknownField,
    UnknownOp,
    Unsolved,
    VariError,
    WireError,
)

__all__ = [
    "Ambiguous",
    "CycleError",
    "ShapeConflict",
    "ShapeError",
    "SolverMissing",
    "TypeMismatch",
    "UnknownField",
    "UnknownOp",
    "Unsolved",
    "VariError",
    "WireError",
]
