"""Define a custom module, reuse a graph, then edit its structure as JSON."""

import json

from vari_ai import Add, BaseGraph, Graph, Module, Mul, Variable


class RowSum(Module):
    def infer(self):
        (x,) = self.inputs
        if len(x.shape) != 2:
            raise ValueError("RowSum expects a matrix")
        self.set_output(0, x.shape[:1])


class SquaredRowSum(BaseGraph):
    def build(self, x, y):
        sums = Variable("sums", x.dtype)
        return {
            "reduce": RowSum((x,), (sums,)),
            "square": Mul(sums, sums, y),
        }


if __name__ == "__main__":
    x = Variable("x", "float32", ("B", "N"), [[1, 2], [3, 4]])
    y = Variable("y", "float32")
    out = Variable("out", "float32")
    graph = Graph({
        "block": SquaredRowSum(x, y),
        "double": Add(y, y, out),
    })
    print("Shape:", out.shape)

    doc = json.loads(json.dumps(graph.to_dict()))
    doc["modules"]["block"]["modules"]["square"]["op"] = "add"
    edited = Graph.from_dict(doc, custom_modules=[RowSum])
    print("Edited shape:", edited.outputs["out"].shape)
