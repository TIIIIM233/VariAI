"""Define a custom module, reuse a graph, then edit its structure as JSON."""

import json

from vari_ai import CustomModule, Graph, Module, Variable


class RowSum(CustomModule):
    def infer(self):
        (x,) = self.inputs
        if len(x.shape) != 2:
            raise ValueError("RowSum expects a matrix")
        self.set_output(0, x.shape[:1])

    def compute(self):
        self.outputs[0].data = [sum(row) for row in self.inputs[0].data]


class SquaredRowSum(Graph):
    def __init__(self, x, y):
        sums = Variable("sums", x.dtype)
        super().__init__({
            "reduce": RowSum((x,), (sums,)),
            "square": Module("mul", (sums, sums), (y,)),
        })


if __name__ == "__main__":
    x = Variable("x", "float32", ("B", "N"), [[1, 2], [3, 4]])
    y = Variable("y", "float32")
    out = Variable("out", "float32")
    graph = Graph({
        "block": SquaredRowSum(x, y),
        "double": Module("add", (y, y), (out,)),
    })
    print("Shape:", out.shape)
    graph.execute()
    print("2 * sum(row)^2:", out.data)

    doc = json.loads(json.dumps(graph.to_dict()))
    doc["modules"]["block"]["modules"]["square"]["op"] = "add"
    edited = Graph.from_dict(doc, custom_modules=[RowSum])
    edited.execute()
    print("4 * sum(row):", edited.outputs["out"].data)
