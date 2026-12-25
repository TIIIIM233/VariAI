# VariAI

**在画布上搭建计算图，不用准备数据就能检查张量形状。** 从算子输出拖一条线到下游输入，VariAI 会推导输出维度。遇到维度不匹配，可以沿连线回到出错的节点。桌面版只推导形状，不训练模型，也不执行张量计算。

**[下载 Windows x64 便携版 · v0.1.0-beta.4（32.5 MiB）](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.4/VariAI-Portable-x64.zip)**　|　[发布说明与全部附件](https://github.com/TIIIIM233/VariAI/releases/tag/v0.1.0-beta.4)　|　[校验值](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.4/SHA256SUMS.txt)

**许可证：[MITNC-1.1（MIT + No Capture）](LICENSE)**。除协议列明的排除方外，使用者可按条款使用、修改、分发和商用。该协议属于源码可用许可，不是标准 MIT 许可，也不符合 OSI 的开源定义。

## 下载与启动

1. 下载 **`VariAI-Portable-x64.zip`**。本版是免安装测试版，选择发布页的这个附件，不要选 GitHub 自动生成的 `Source code`。
2. 完整解压到一个可写的新目录。保留 `_internal` 等配套文件，不要在压缩包里运行，也不要只复制 EXE。
3. 打开 `VariAI-Portable` 文件夹，双击 **`VariAI.exe`**。画布在独立窗口中打开，不需要安装 Python、启动服务或打开浏览器。

运行环境：Windows x64、[Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) 和 .NET Framework 4.6.2 或更高版本。程序未签名，Windows 可能提示发布者未知。升级前请备份模型和同名伴随文件。

![VariAI 教学示例：展开 Block 子图，在同一画布上查看内部连线](https://raw.githubusercontent.com/TIIIIM233/VariAI/v0.1.0-beta.4/docs/desktop/images/expanded.png)

## 第一次使用：看懂一次拼接

1. 选择 **文件 → 体验示例…**，用新文件名保存一份练习模型。
2. 找到 `join`。它把四个形状为 `[B, N]` 的输入沿第 2 维拼接，输出 `y` 的形状是 `[B, 4*N]`。悬停查看说明，选中节点可在「属性与参数」里查看拼接轴 `axis = 1`。
3. 试着把 `axis` 改成 `0`，应用更改，观察 `y` 变为 `[4*B, N]`。按 `Ctrl+Z` 撤销，按 `Ctrl+S` 保存。
4. 选中 `Block`，点「展开子图」可在原图只读预览；双击进入子图编辑，按 `Esc` 返回上一级。

**打开原件和导入副本不同。** 用「文件 → 打开模型…」或将模型拖到 `VariAI.exe` 图标上，保存时会写回原件。把 JSON 拖进画布则会导入独立副本，不带布局、自定义算子和版本绑定。转移模型时，请一并复制同名的 `.layout.json`、`.ops.json` 和 `.subgraphs.json`（如有）。

## 主要功能

| 想做什么 | 在 VariAI 里怎么做 |
| --- | --- |
| 搭建计算图 | 添加变量和算子，从变量两侧的圆点或算子输出拖线。可追加端口、改接端点，也可以拖动折点调整路线。 |
| 读懂密集连线 | 不同变量的线可以交叉，但不共用线段。同一变量的分支可共享主干，点主干选择分支。找不到合规路线时显示「待布线」，可定位后调整。 |
| 检查维度 | 用 `B`、`N` 等符号表示未知维度，检查广播、拼接、拆分和形状变换。可为自定义算子编写受限的 Python 形状函数并预览输出。 |
| 复用模块 | 把节点组合成子图，定义参数，保存到本机组合模块库。插入实例后可以选择目标版本、预览差异并确认升级。 |
| 管理大图 | 用全局搜索和小地图定位节点，框选、对齐或自动整理。模型保存为 JSON，画布位置和手动走线单独保存。 |

## 用 AI 协作编辑（可选）

便携包已包含 `skills\variai-edit`。也可[单独下载技能包](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.4/variai-edit.zip)，解压到项目的 `.agents/skills/` 下，确认存在 `.agents/skills/variai-edit/SKILL.md`。技能脚本需要 Python 3.11+；只使用桌面画布则不需要。

- **直接编辑当前画布**：在原生窗口选择「文件 → AI 实时协作（本模型）」，再让支持该技能的 Agent 读取当前画布。确认修改后，回到窗口检查并保存。
- **离线编辑文件**：先保存并关闭该模型窗口，明确提供模型和 `VariAI.CLI.exe` 的路径。先看差异与校验结果，再决定是否写回。不要同时用两个程序写同一个模型。

可以先试一句只读请求：

> /variai-edit 读取当前已开启实时协作的画布，列出 join 的输入和输出形状，解释把拼接轴改为 0 会发生什么。只分析，不修改。

[可视化编辑手册（下载后打开）](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.4/VariAI-Visual-Guide.zh-CN.html) · [AI 编辑手册](https://github.com/TIIIIM233/VariAI/blob/v0.1.0-beta.4/docs/desktop/AI.md) · [技能说明](.agents/skills/variai-edit/SKILL.md) · [桌面版源码](https://github.com/TIIIIM233/VariAI/tree/v0.1.0-beta.4)

---

## Python 核心库（开发者）

默认分支 `main` 提供可用数据试算的 Python 核心库（Python 3.11+）。下面的示例针对核心库，不是桌面版安装步骤。要运行或构建桌面版，请使用 [v0.1.0-beta.4 标签](https://github.com/TIIIIM233/VariAI/tree/v0.1.0-beta.4)。

VariAI 用 Python 标准库描述和试算模型。**数据只存在 `Variable.data` 中。** 模块引用变量，图根据读写关系排序；没有端口副本、边表或计算结果缓存。

## 变量、模块和图的分工

- `Variable` 保存数据、类型和形状。上游输出和下游输入引用同一个对象。
- `Module` 是不可再拆的计算单元。`Add`、`Mul`、`Concat`、`Split` 和用户定义的模块都遵循同一接口。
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
assert graph.steps == (add, mul)
```

在 Python 中直接使用具体模块。只有在 JSON 读写时，内置模块才用 `"op": "add"` 等稳定名称表示；原有模型文件无需迁移。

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

## 自定义模块与子图

只需实现抽象方法，不用重写构造、执行和序列化流程：

| 继承 | 用户实现 | 基类负责 |
| --- | --- | --- |
| `Module` | `infer()`、`compute()` | 端口校验、输出更新、执行和 JSON 读写 |
| `BaseGraph` | `build()` 返回节点字典 | 变量共享、依赖排序、嵌套、执行和 JSON 读写 |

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

维度仅允许整数、符号、括号和 `+ - * // %`。用语法树逐项计算，不执行表达式中的 Python 代码。先用输入的单个符号绑定尺寸，再核对复合表达式。若只有 `2 * N` 而没有独立的 `N`，用 `graph.execute({"N": 3})` 指定；不猜测方程的解。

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

当前试算使用 Python 数字和规则嵌套列表，`dtype` 是类型标记，不模拟硬件精度。`Add`、`Mul` 支持同形输入或标量；`Concat((x, y), z, axis=1)` 沿指定轴拼接，`Split(z, (a, b), axis=1)` 沿指定轴等分。内置模块要求输入类型一致。
