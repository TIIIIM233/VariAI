"""A variable is an identity: a name, a dtype, and a symbolic shape.

Variables are shared by reference, so updating a shape is an in-place update
that every reader sees.  A pinned shape is a declaration: inference may write
a different shape, but the disagreement is recorded rather than raised, so a
caller can decide whether it is an error or an equation to solve.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field

from .errors import ShapeError, UnknownField
from .shape import Shape, resolve_shape


def _check_identifier(value: object, kind: str) -> None:
    if not isinstance(value, str) or not value.isidentifier():
        raise ShapeError(f"{kind} 必须是合法标识符: {value!r}")


@dataclass(slots=True, eq=False)
class Variable:
    """A value shared by reference: only object identity is meaningful."""

    name: str
    dtype: str
    shape: Shape = ()
    pinned: bool = False
    declared: Shape | None = field(default=None, init=False)
    embedded: str | None = None

    def __post_init__(self) -> None:
        _check_identifier(self.name, "变量名")
        _check_identifier(self.dtype, "dtype")
        if self.embedded is not None:
            _check_identifier(self.embedded, "embedded 标识")
        self.shape = resolve_shape(self.shape)
        if self.pinned:
            self.declared = self.shape

    def resolve_shape(
        self, symbols: Mapping[str, int] | None = None
    ) -> Shape:
        """Substitute known symbols without specialising the stored formula."""
        return resolve_shape(self.shape, symbols)

    def set_shape(self, shape: Shape) -> None:
        """Update the current shape in place; the declaration is untouched."""
        self.shape = resolve_shape(shape)

    def conflict(self) -> tuple[Shape, Shape] | None:
        """Return the computed and declared shapes when they disagree."""
        if self.declared is None or self.shape == self.declared:
            return None
        return self.shape, self.declared

    def normalize_axis(self, axis: int | None) -> int:
        """Turn an axis into a non-negative one; None means the first axis."""
        if axis is None:
            return 0
        if isinstance(axis, bool) or not isinstance(axis, int):
            raise TypeError(f"axis 必须是整数，收到 {type(axis).__name__}")
        rank = len(self.shape)
        normalized = axis + rank if axis < 0 else axis
        if not 0 <= normalized < rank:
            raise ValueError(f"axis {axis} 超出形状 {self.shape} 的范围")
        return normalized

    def to_dict(self) -> dict[str, object]:
        """Serialise the v2 body: names live in the mapping key, not here."""
        data: dict[str, object] = {"dtype": self.dtype}
        if self.declared is not None:
            data["shape"] = list(self.declared)
        if self.embedded is not None:
            data["embedded"] = self.embedded
        return data

    @classmethod
    def from_dict(cls, data: Mapping[str, object]) -> Variable:
        """Rebuild from a v2 body plus the injected name mapping key."""
        if not isinstance(data, Mapping):
            raise TypeError(f"变量数据必须是映射，收到 {type(data).__name__}")
        unknown = set(data) - {"name", "dtype", "shape", "embedded"}
        if unknown:
            names = ", ".join(sorted(unknown))
            raise UnknownField(f"变量数据包含未知字段: {names}")
        missing = {"name", "dtype"} - set(data)
        if missing:
            names = ", ".join(sorted(missing))
            raise ShapeError(f"变量数据缺少字段: {names}")
        embedded: str | None = None
        if "embedded" in data:
            raw_embedded = data["embedded"]
            if (
                not isinstance(raw_embedded, str)
                or not raw_embedded.isidentifier()
            ):
                raise ShapeError(
                    f"embedded 必须是合法标识符字符串: {raw_embedded!r}"
                )
            embedded = raw_embedded
        if "shape" not in data:
            return cls(data["name"], data["dtype"], embedded=embedded)
        raw = data["shape"]
        if not isinstance(raw, (list, tuple)):
            raise TypeError(f"shape 必须是数组，收到 {type(raw).__name__}")
        return cls(
            data["name"], data["dtype"], tuple(raw), pinned=True,
            embedded=embedded,
        )


__all__ = ["Variable"]
