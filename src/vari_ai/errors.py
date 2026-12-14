"""Stable error types shared by every VariAI layer."""

from __future__ import annotations


class VariError(Exception):
    """Base class for all VariAI errors, carrying a stable machine-readable code."""

    code: str = "error"

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


class ShapeError(VariError, ValueError):
    code = "shape"


class ShapeConflict(VariError, ValueError):
    code = "shape-conflict"


class WireError(VariError, ValueError):
    code = "wire"


class TypeMismatch(VariError):
    code = "type"


class UnknownField(VariError, ValueError):
    code = "unknown-field"


class UnknownOp(VariError, ValueError):
    code = "unknown-op"


class Unsolved(VariError):
    code = "unsolved"


class Ambiguous(VariError):
    code = "ambiguous"


class SolverMissing(VariError, RuntimeError):
    code = "solver-missing"


class CycleError(VariError, ValueError):
    code = "cycle"


class DocumentError(VariError, ValueError):
    """A v2 document failed to load; every issue carries its JSON path.

    ``issues`` entries are ``{"path": ..., "code": ..., "message": ...}``;
    an error raised without issues gets a single path-less one.
    """

    code = "document"

    def __init__(
        self, message: str, issues: list[dict[str, str]] | None = None
    ) -> None:
        super().__init__(message)
        self.issues: list[dict[str, str]] = (
            list(issues)
            if issues is not None
            else [{"path": "", "code": self.code, "message": message}]
        )
