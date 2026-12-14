"""VariAI: variable-centric model graphs with symbolic shapes."""

from .document import Document
from .errors import (
    Ambiguous,
    CycleError,
    DocumentError,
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
from .graph import BaseGraph, Graph
from .module import Add, Concat, Div, Module, Mul, Split, Sub
from .shape import broadcast_shape, resolve_dim, resolve_shape
from .variable import Variable

__all__ = [
    "Add",
    "Ambiguous",
    "BaseGraph",
    "Concat",
    "CycleError",
    "Div",
    "Document",
    "DocumentError",
    "Graph",
    "Module",
    "Mul",
    "ShapeConflict",
    "ShapeError",
    "SolverMissing",
    "Split",
    "Sub",
    "TypeMismatch",
    "UnknownField",
    "UnknownOp",
    "Unsolved",
    "Variable",
    "VariError",
    "WireError",
    "broadcast_shape",
    "resolve_dim",
    "resolve_shape",
]
