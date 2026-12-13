"""Edit model.json, then run this file to see the inferred shapes."""

import json
from pathlib import Path

from vari_ai import Graph


if __name__ == "__main__":
    model = Path(__file__).with_name("model.json")
    graph = Graph.from_dict(json.loads(model.read_text(encoding="utf-8")))
    for name, variable in graph.variables.items():
        print(f"{name}: {variable.shape}")
    y = graph.variables["y"]
    print("y for N=3:", y.resolve_shape({"N": 3}))
