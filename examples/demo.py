"""Edit model.json, then run this file to recompute y and its preview."""

import json
from pathlib import Path

from vari_ai import Graph, visualize


if __name__ == "__main__":
    model = Path(__file__).with_name("model.json")
    graph = Graph.from_dict(json.loads(model.read_text(encoding="utf-8")))
    y = graph.variables["y"]
    print("Symbolic shape:", y.shape)
    graph.execute()
    print("Sample shape:", y.data_shape)
    print("Data:", y.data)
    model.with_name("y.svg").write_text(visualize(y), encoding="utf-8")
