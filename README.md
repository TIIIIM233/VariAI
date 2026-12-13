# VariAI

VariAI 用 Python 标准库描述模型结构并推导形状。**数据只存在 `Variable.data` 中**，作为样例用于校验尺寸；模块不读取数据，也不写回任何计算结果。

## 变量、模块和图的分工

- `Variable` 保存名称、数据、类型和形状。
- `Module` 是不可再拆的算子。`Add`、`Sub`、`Mul`、`Div`、`Concat` 和 `Split` 都直接继承它，各自只回答一个问题：输出应有什么形状。
- `Graph` 只组合已有模块或子图。`graph.modules` 保存当前层的节点，`graph.steps` 是按依赖顺序展开的所有叶子模块。

例如 `(x + a) * b` 是一张由两个模块组成的图：

```python
from vari_ai import Add, Graph, Mul, Variable

x = Variable("x", "float32", ("B", "N"))
a = Variable("a", "float32")
b = Variable("b", "float32")
temp = Variable("temp", "float32")
y = Variable("y", "float32")

add = Add(x, a, temp)
mul = Mul(temp, b, y)
graph = Graph({"sum": add, "product": mul})
assert add.outputs[0] is mul.inputs[0] is temp
assert [step.expression for step in graph.steps] == ["temp = x + a", "y = temp * b"]
assert temp.shape == ("B", "N") and y.shape == ("B", "N")
assert graph.steps == (add, mul)
```

在 Python 中直接使用具体模块。只有在 JSON 读写时，内置模块才用 `"op": "add"` 等稳定名称表示；原有模型文件无需迁移。

## 广播与四则运算

四则模块把输入对齐到共同的广播形状，只写入输出变量的 `shape` 和 `dtype`。对齐从最后一维开始，缺少的轴按 `1` 处理；每个轴的长度必须相同，或者其中一个为 `1`。例如 `(2, 1)` 与 `(3,)` 得到 `(2, 3)`，`(0,)` 与 `(1,)` 得到 `(0,)`。

```python
from vari_ai import Div, Sub, Variable, broadcast_shape

x = Variable("x", "float32", ("B", 1))
a = Variable("a", "float32", (3,))
y = Variable("y", "float32")

assert broadcast_shape(x.shape, a.shape) == ("B", 3)

node = Sub(x, a, y)
assert node.expression == "y = x - a"
node.infer()
assert y.shape == ("B", 3)

Div(x, a, y).infer()
assert y.shape == ("B", 3)
assert Div(x, a, y).symbol == "/"
```

`Add`、`Sub`、`Mul`、`Div` 各自声明运算符号 `symbol`，并实现 `infer()` 写出广播后的形状。`node.expression` 只读端口名称，不需要任何数据。输入类型必须一致，输出不能兼作输入。

```python
from vari_ai import Add, Variable

x = Variable("x", "float32", (2, 3))
y = Variable("y", "float32", (2,))
try:
    Add(x, y, Variable("result", "float32")).infer()
except ValueError as error:
    assert "broadcast" in str(error)
else:
    raise AssertionError("(2, 3) and (2,) cannot broadcast")
```

## 从一个例子开始

```bash
python -m pip install -e .
python examples/demo.py
python -m unittest discover -s tests -v
```

示例读取 [model.json](examples/model.json)，将输入 `x` 与 `x * gain` 拼接，打印每个变量推导出的形状。用 Python 构建同一个图：

```python
from vari_ai import Concat, Graph, Mul, Variable

x = Variable("x", "float32", ("B", "N"), [[1, 2, 3], [4, 5, 6]])
gain = Variable("gain", "float32", data=2)
scaled = Variable("scaled", "float32")
y = Variable("y", "float32")

graph = Graph({
    "scale": Mul(x, gain, scaled),
    "join": Concat((x, scaled), y, axis=1),
})

assert y.shape == ("B", "2 * N")    # 构图时推导，无需数据
assert y.resolve_shape({"N": 3}) == ("B", 6)
assert y.data is None               # 输出变量不带样例数据
assert x.data_shape == (2, 3)
```

- `x` 被两个模块读取，`scaled` 既是一个模块的输出也是另一个模块的输入。图中同名变量必须是同一对象，最多有一个写入者，不允许环。
- `graph.inputs` 是没有写入者的变量（包括参数 `gain`）。改动输入形状后调用 `graph.infer()` 重新推导，原有的 `y` 引用仍然有效。
- `y.resolve_shape({"N": 3})` 代入符号得到具体尺寸，不改写变量的符号形状。
- `x.visualize()` 返回 SVG 文本，用于查看样例数据。矩阵显示数值和颜色，高维数据预览第一个二维切片，默认最多显示 12 行、12 列。

## 自定义变量、模块与子图

只需实现抽象方法，不用重写构造和序列化流程：

| 继承 | 用户实现 | 基类负责 |
| --- | --- | --- |
| `BaseVariable` | `data_shape` 属性 | 校验、形状绑定和 JSON 读写 |
| `Module` | `infer()` | 端口校验、输出更新；JSON 由 `serialize` 负责 |
| `BaseGraph` | `build()` 返回节点字典 | 变量共享、依赖排序、嵌套和 JSON 读写 |

`BaseModule` 和 `CustomModule` 保留为 `Module` 的兼容别名。`ports` 指定输入和输出的个数，默认 `(1, 1)`。`None` 表示两个或更多，例如 `Concat` 是 `(None, 1)`，`Split` 是 `(1, None)`。可变参数仍通过变量传入。

```python
from vari_ai import Add, BaseGraph, Graph, Module, Mul, Variable


class RowSum(Module):
    def infer(self):
        (x,) = self.inputs
        if len(x.shape) != 2:
            raise ValueError("RowSum expects a matrix")
        self.set_output(0, x.shape[:1])
```

`set_output(序号, 形状, dtype)` 原地更新变量，`dtype` 默认取第一个输入的类型。它只改元数据，不碰 `data`。

构图参数会传给 `build()`。它只在创建图时调用一次，后续推导复用同一批变量和连接：

```python
class SquaredRowSum(BaseGraph):
    def build(self, x, y):
        sums = Variable("sums", x.dtype)
        return {
            "reduce": RowSum((x,), (sums,)),
            "square": Mul(sums, sums, y),
        }


x = Variable("x", "float32", ("B", "N"), [[1, 2], [3, 4]])
y = Variable("y", "float32")
out = Variable("out", "float32")
custom_graph = Graph({
    "block": SquaredRowSum(x, y),
    "double": Add(y, y, out),
})
assert out.shape == ("B",)

doc = custom_graph.to_dict()
doc["modules"]["block"]["modules"]["square"]["op"] = "add"
edited = Graph.from_dict(doc, custom_modules=[RowSum])
assert edited.outputs["out"].shape == ("B",)
```

- 子图的源变量 `inputs` 和未被内部使用的结果 `outputs` 与父图共享。中间变量 `sums` 只存在于子图内部，不同实例可以使用相同的局部名称。
- 若子图输入的形状需要父图先推导，构建子图时传入 `defer_inference=True`。
- JSON 保存子图结构和自定义模块类名，不保存 Python 代码。加载后子图是普通 `Graph`，自定义模块只从显式传入的可信类列表中查找；未提供或重名都会报错。

运行 [自定义示例](examples/custom.py)：`python examples/custom.py`。

## 符号形状

`shape` 保存推导公式，`data_shape` 从当前样例数据读取实际尺寸。推导只做符号运算，不把某次样例的尺寸写死进公式。

```python
from vari_ai import resolve_dim, resolve_shape

assert resolve_dim("N + N") == "2 * N"
assert resolve_shape(("B", "2 * N"), {"N": 3}) == ("B", 6)
assert resolve_dim("(H + 2 * P - K) // S + 1", {"H": 9, "P": 1, "K": 3, "S": 2}) == 5
```

维度支持整数、符号、括号、`+ - * // %` 以及广播约束。`broadcast(B, M)` 表示两个轴的长度未定，代入尺寸后再检查是否相等或其中一个为 `1`。同名符号在一次代入中必须取相同的值。所有表达式都只解析语法树，不执行 Python 调用。

若只有 `2 * N` 而没有独立的 `N`，用 `y.resolve_shape({"N": 3})` 或 `Graph.infer()` 的上下文明确指定；不猜测方程的解。

## 让 AI 编辑模型

JSON 中 `variables` 按名称保存变量，模块用 `op` 或 `custom` 指定操作，`inputs` 和 `outputs` 引用变量名。以最开始的拼接示例为例，将拼接方向从按列改为按行：

```python
import json

doc = graph.to_dict()
doc["modules"]["join"]["axis"] = 0
edited = Graph.from_dict(json.loads(json.dumps(doc)))
assert edited.variables["y"].shape == ("2 * B", "N")
```

`to_dict()` 默认保留输入样例，省略推导出的中间结果；`to_dict(snapshot=True)` 连同样例数据一起保存。`from_dict()` 按名称恢复共享引用并重新推导形状。编辑时修改源变量或连接，不要手改推导结果。

`Concat((x, y), z, axis=1)` 沿指定轴拼接，`Split(z, (a, b), axis=1)` 沿指定轴等分。这两个操作不接受广播。
