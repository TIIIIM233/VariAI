# VariAI

VariAI 用 Python 标准库描述和试算模型。**数据只存在 `Variable.data` 中。** 模块引用变量，图根据读写关系排序；没有端口副本、边表或计算结果缓存。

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
from vari_ai import Graph, Module, Variable, visualize

x = Variable("x", "float32", ("B", "N"), [[1, 2, 3], [4, 5, 6]])
gain = Variable("gain", "float32", data=2)
scaled = Variable("scaled", "float32")
y = Variable("y", "float32")

graph = Graph({
    "scale": Module("mul", (x, gain), (scaled,)),
    "join": Module("concat", (x, scaled), (y,), axis=1),
})

print(y.shape)      # 构图时已推导 ('B', '2 * N')，无需数据
graph.execute()     # 自动推导形状，再写入 scaled.data 和 y.data
print(y.data_shape) # (2, 6)
print(y.data[0])    # [1, 2, 3, 2, 4, 6]
```

- `x` 被两个模块读取，`scaled` 既是一个模块的输出也是另一个模块的输入。图中同名变量必须是同一对象，最多有一个写入者，不允许环。
- `graph.inputs` 是没有写入者的变量（包括参数 `gain`）。改动输入形状后可以用 `graph.infer()` 单独推导；修改数据后再次 `execute()`，原有的 `y` 引用仍然有效。
- `visualize(y)` 返回 SVG 文本。矩阵显示数值和颜色，高维数据预览第一个二维切片，默认最多显示 12 行、12 列。

## 符号形状

`shape` 保存推导公式，`data_shape` 从当前数据读取实际尺寸。每次执行重新绑定 `B`、`N` 等符号，不把一次试算的值写死在公式里。

```python
from vari_ai import resolve_dim, resolve_shape

assert resolve_dim("N + N") == "2 * N"
assert resolve_shape(("B", "2 * N"), {"N": 3}) == ("B", 6)
assert resolve_dim("(H + 2 * P - K) // S + 1", {"H": 9, "P": 1, "K": 3, "S": 2}) == 5
```

维度仅允许整数、符号、括号和 `+ - * // %`。用语法树逐项计算，不执行表达式中的 Python 代码。先用输入的单个符号绑定尺寸，再核对复合表达式。若只有 `2 * N` 而没有独立的 `N`，用 `graph.execute({"N": 3})` 指定；不猜测方程的解。

## 让 AI 编辑模型

JSON 中 `variables` 按名称保存变量，每个模块只写操作名、变量名和可选的 `axis`。例如，将拼接方向从按列改为按行：

```python
import json

doc = graph.to_dict()
doc["modules"]["join"]["axis"] = 0
edited = Graph.from_dict(json.loads(json.dumps(doc)))
edited.execute()
assert edited.variables["y"].data_shape == (4, 3)
```

`to_dict()` 默认保留源数据，省略可重算的结果；`to_dict(snapshot=True)` 连同中间值和输出一起保存。`from_dict()` 按名称恢复共享引用并重新推导形状。编辑时修改源变量或连接，不要手改推导结果。

当前试算使用 Python 数字和规则嵌套列表，`dtype` 是类型标记，不模拟硬件精度。`add`、`mul` 支持同形输入或标量；`concat` 和 `split` 支持沿指定轴拼接或等分。输入类型必须一致。
