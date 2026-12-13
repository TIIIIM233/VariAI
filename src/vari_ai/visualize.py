"""Dependency-free SVG previews. All values are read from a single variable."""

from __future__ import annotations

from html import escape

from .variable import BaseVariable


def visualize(var: BaseVariable, *, limit: int = 12) -> str:
    """Render a scalar, vector or the top left of the first matrix slice."""
    if type(limit) is not int or limit < 1:
        raise ValueError("limit must be a positive integer")
    shape = var.data_shape
    data = var.data
    rows = []
    if shape is not None and 0 not in shape:
        for _ in range(len(shape) - 2):
            data = data[0]
        matrix = [[data]] if not shape else [data] if len(shape) == 1 else data
        rows = [row[:limit] for row in matrix[:limit]]

    title = escape(f"{var.name}  ·  {var.dtype}")
    info = "shape [" + ", ".join(map(str, var.shape)) + "]"
    if shape is None:
        info += "   /   no data"
    else:
        info += "   /   " + (" × ".join(map(str, shape)) or "scalar")
        if len(shape) > 2 or any(n > limit for n in shape):
            info += "   /   preview"

    width = max(344, 48 + 76 * (len(rows[0]) if rows else 0), 48 + 8 * max(len(title), len(info)))
    height = 96 + 48 * len(rows)
    svg = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}" font-family="monospace">',
        '<rect width="100%" height="100%" rx="14" fill="#f3f7fa"/>',
        f'<text x="24" y="34" font-size="18" font-weight="bold" fill="#163344">{title}</text>',
        f'<text x="24" y="57" font-size="13" fill="#415d70">{escape(info)}</text>',
    ]
    if rows:
        low, high = min(map(min, rows)), max(map(max, rows))
        for i, row in enumerate(rows):
            for j, value in enumerate(row):
                t = (value - low) / (high - low) if low != high else 0.5
                x, y = 24 + j * 76, 74 + i * 48
                color = f"rgb({int(213 - 196*t)},{int(243 - 150*t)},{int(241 - 132*t)})"
                ink = "#112f3b" if t < 0.65 else "white"
                svg.append(
                    f'<rect x="{x}" y="{y}" width="70" height="42" rx="6" fill="{color}"/>'
                    f'<text x="{x+35}" y="{y+26}" text-anchor="middle" fill="{ink}" font-size="13">'
                    f"{value:.4g}</text>"
                )
    return "\n".join([*svg, "</svg>"])
