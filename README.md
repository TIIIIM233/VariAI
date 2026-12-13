# VariAI

VariAI 用 Python 标准库描述和试算模型。**数据只存在 `Variable.data` 中。** 模块引用变量，图根据读写关系排序；没有端口副本、边表或计算结果缓存。

## 变量、模块和图的分工

- `Variable` 保存名称、数据、类型和形状，不负责广播或数学运算。上游输出和下游输入引用同一个对象。
- `Module` 是不可再拆的计算单元。`Add`、`Sub`、`Mul`、`Div`、`Concat` 和 `Split` 都直接继承它。
- `Graph` 只组合已有模块或子图。`graph.modules` 保存当前层的节点，`graph.steps` 是按依赖顺序展开的所有叶子模块。

例如 `(x + a) * b` 是一张由两个模块组成的图：

```python
from vari_ai import Add, Graph, Mul, Variable

x = Variable("x", "float32", data=2)
a = Variable("a", "float32", data=3)
b = Variable("b", "float32", data=4)
temp = Variable("temp", "float32")
y = Variable("y", "float32")

add = Add(x, a, temp)
mul = Mul(temp, b, y)
graph = Graph({"sum": add, "product": mul})
graph.execute()
assert add.outputs[0] is mul.inputs[0] is temp
assert temp.data == 5 and y.data == 20
assert [step.expression for step in graph.steps] == ["temp = x + a", "y = temp * b"]
assert graph.steps == (add, mul)
```

在 Python 中直接使用具体模块。只有在 JSON 读写时，内置模块才用 `"op": "add"` 等稳定名称表示；原有模型文件无需迁移。

## 外部广播与四则运算

`broadcast(x, shape)` 返回新变量，不修改 `x` 的形状或数据。只想推导形状时，用 `broadcast_shape`。形状从最后一维向前对齐，缺失的轴按 `1` 处理。每一轴上的长度必须相同，或其中一个为 `1`。长度 `0` 与 `1` 对齐后仍是 `0`。

```python
from vari_ai import Div, Sub, Variable, broadcast, broadcast_shape

x = Variable("x", "float32", ("B", 1), [[6], [12]])
a = Variable("a", "float32", (3,), [1, 2, 3])
y = Variable("y", "float32")

assert broadcast_shape(x.shape, a.shape) == ("B", 3)
expanded = broadcast(a, ("B", 3), symbols={"B": 2})
assert expanded.data == [[1, 2, 3], [1, 2, 3]]
assert a.shape == (3,) and a.data == [1, 2, 3]

# 模块直接接收原始输入，无须提前生成 expanded。
node = Sub(x, a, y)
assert node.expression == "y = x - a"
assert Sub.math(6, 2) == 4
node.execute()
assert y.data == [[5, 4, 3], [11, 10, 9]]

Div(x, a, y).execute()
assert y.shape == ("B", 3)
assert y.data == [[6, 3, 2], [12, 6, 4]]
```

`Add`、`Sub`、`Mul`、`Div` 各自定义运算符号 `symbol` 和标量规则 `math(a, b)`。`str(node)` 和 `node.expression` 只读端口名称，无需样本数据。执行时，模块通过 `map_broadcast` 逐元素取值，不复制整份输入，只把结果写入输出变量。输入类型须相同，输出不能兼作输入。`Div` 使用 Python 的 `/`，除以零时抛出 `ZeroDivisionError`。

旧调用 `y.broadcast(x, shape)` 改为 `y = broadcast(x, shape, name="y")`；`y.add(x, a)` 改为 `Add(x, a, y).execute()`，其余三种运算同理。已有图需要更新同一个输出变量时，请执行模块，不要重新绑定变量名。

恢复模型时，`Graph.from_dict(doc, variable_cls=MyVariable)` 会用指定的类创建所有变量，包括子图内部变量。不指定时默认使用 `Variable`。变量类由调用者选择，不从 JSON 动态导入。

## 从一个例子开始

```bash
python -m pip install -e .
python examples/demo.py
python -m unittest discover -s tests -v
```

示例读取 [model.json](examples/model.json)，将输入 `x` 与 `x * gain` 拼接，生成 [y 的热力图](examples/y.svg)。

![y 的形状和示例值](examples/y.svg)

用 Python 构建同一个图：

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

print(y.shape)      # 构图时已推导 ('B', '2 * N')，无需数据
graph.execute()     # 自动推导形状，再写入 scaled.data 和 y.data
print(y.data_shape) # (2, 6)
print(y.data[0])    # [1, 2, 3, 2, 4, 6]
```

- `x` 被两个模块读取，`scaled` 既是一个模块的输出也是另一个模块的输入。图中同名变量必须是同一对象，最多有一个写入者，不允许环。
- `graph.inputs` 是没有写入者的变量（包括参数 `gain`）。改动输入形状后可以用 `graph.infer()` 单独推导；修改数据后再次 `execute()`，原有的 `y` 引用仍然有效。
- `y.resolve_shape({"N": 3})` 得到 `('B', 6)`，不改写变量的符号形状。
- `y.visualize()` 返回 SVG 文本。矩阵显示数值和颜色，高维数据预览第一个二维切片，默认最多显示 12 行、12 列。

## 自定义变量、模块与子图

只需实现抽象方法，不用重写构造、执行和序列化流程：

| 继承 | 用户实现 | 基类负责 |
| --- | --- | --- |
| `BaseVariable` | `data_shape` 属性 | 校验、形状绑定和 JSON 读写 |
| `Module` | `infer()`、`compute()` | 端口校验、输出更新、执行和 JSON 读写 |
| `BaseGraph` | `build()` 返回节点字典 | 变量共享、依赖排序、嵌套、执行和 JSON 读写 |

自定义变量只描述存储，不需要实现 `_map` 或四则运算。自定义的二元算术模块要同时定义 `symbol` 和 `math(a, b)`。在 `infer()` 中用 `broadcast_shape` 推导形状，在 `compute()` 中用 `self.outputs[0].data = map_broadcast(self.math, *self.inputs)` 写入结果。其他模块不需要提供算术规则。

`BaseModule` 和 `CustomModule` 保留为 `Module` 的兼容别名。`ports` 指定输入和输出的个数，默认 `(1, 1)`。`None` 表示两个或更多，例如 `Concat` 是 `(None, 1)`，`Split` 是 `(1, None)`。可变参数仍通过变量传入。

```python
from vari_ai import Add, BaseGraph, Graph, Module, Mul, Variable


class RowSum(Module):
    def infer(self):
        (x,) = self.inputs
        if len(x.shape) != 2:
            raise ValueError("RowSum expects a matrix")
        self.set_output(0, x.shape[:1])

    def compute(self):
        self.outputs[0].data = [sum(row) for row in self.inputs[0].data]
```

`set_output(序号, 形状, dtype)` 原地更新变量，`dtype` 默认取第一个输入的类型。调用 `execute()` 时框架会校验实际输出与声明的形状是否一致。

构图参数会传给 `build()`。它只在创建图时调用一次，后续执行复用同一批变量和连接：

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
custom_graph.execute()
assert out.data == [18, 98]

doc = custom_graph.to_dict()
doc["modules"]["block"]["modules"]["square"]["op"] = "add"
edited = Graph.from_dict(doc, custom_modules=[RowSum])
edited.execute()
assert edited.outputs["out"].data == [12, 28]
```

- 子图的源变量 `inputs` 和未被内部使用的结果 `outputs` 与父图共享。中间变量 `sums` 只存在于子图内部，不同实例可以使用相同的局部名称。
- 若子图输入的形状需要父图先推导，构建子图时传入 `defer_inference=True`。执行时所有模块按依赖顺序统一调度。
- JSON 保存子图结构和自定义模块类名，不保存 Python 代码。加载后子图是普通 `Graph`，自定义模块只从显式传入的可信类列表中查找；未提供或重名都会报错。

运行 [自定义示例](examples/custom.py)：`python examples/custom.py`。

## 符号形状

`shape` 保存推导公式，`data_shape` 从当前数据读取实际尺寸。每次执行重新绑定 `B`、`N` 等符号，不把一次试算的值写死在公式里。

```python
from vari_ai import resolve_dim, resolve_shape

assert resolve_dim("N + N") == "2 * N"
assert resolve_shape(("B", "2 * N"), {"N": 3}) == ("B", 6)
assert resolve_dim("(H + 2 * P - K) // S + 1", {"H": 9, "P": 1, "K": 3, "S": 2}) == 5
```

维度支持整数、符号、括号、`+ - * // %` 以及广播约束。`broadcast(B, M)` 表示两个轴的长度未定，绑定尺寸后再检查是否相等或其中一个为 `1`。同名符号在一次执行中必须取相同的值。所有表达式都只解析语法树，不执行 Python 调用。

先用输入的单个符号绑定尺寸，再核对复合表达式。若只有 `2 * N` 而没有独立的 `N`，用 `graph.execute({"N": 3})` 指定；不猜测方程的解。

## 让 AI 编辑模型

JSON 中 `variables` 按名称保存变量，模块用 `op` 或 `custom` 指定操作，`inputs` 和 `outputs` 引用变量名。以最开始的拼接示例为例，将拼接方向从按列改为按行：

```python
import json

doc = graph.to_dict()
doc["modules"]["join"]["axis"] = 0
edited = Graph.from_dict(json.loads(json.dumps(doc)))
edited.execute()
assert edited.variables["y"].data_shape == (4, 3)
```

`to_dict()` 默认保留源数据，省略可重算的结果；`to_dict(snapshot=True)` 连同中间值和输出一起保存。`from_dict()` 按名称恢复共享引用并重新推导形状。编辑时修改源变量或连接，不要手改推导结果。

当前试算使用 Python 数字和规则嵌套列表，`dtype` 是类型标记，不模拟硬件精度。`Concat((x, y), z, axis=1)` 沿指定轴拼接，`Split(z, (a, b), axis=1)` 沿指定轴等分。这两个操作不会自动广播。
