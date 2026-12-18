# VariAI

> 在可视化画布上搭建计算图、检查符号形状，模型保存为 JSON，可交给 AI 协作编辑。Windows x64 桌面版免装 Python；当前测试版为 v0.1.0-beta.3，同时提供安装版与便携版。仓库 `main` 分支是可试算数据的核心 Python 库，桌面版源码见独立标签（见下文）。

**Windows x64 快速下载（v0.1.0-beta.3 测试版）**
[安装版 .msi](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.3/VariAI-Setup-x64.msi) · [便携版 .zip](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.3/VariAI-Portable-x64.zip) · [可视化编辑手册](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.3/VariAI-Visual-Guide.zh-CN.html) · [AI 编辑手册](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.3/VariAI-AI-Guide.zh-CN.md) · [独立 variai-edit.zip](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.3/variai-edit.zip) · [SHA256SUMS.txt](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.3/SHA256SUMS.txt)（前五个附件的 SHA-256 校验值）
发布页：[v0.1.0-beta.3](https://github.com/TIIIIM233/VariAI/releases/tag/v0.1.0-beta.3)　|　桌面版源码：[v0.1.0-beta.3 标签](https://github.com/TIIIIM233/VariAI/tree/v0.1.0-beta.3)　|　源码由该标签提供，不另附源码压缩包。

> 本版同时提供安装版与便携版。`VariAI-Setup-x64.msi` 未签名、按当前用户安装；若装有旧版，请先备份模型与数据、卸载旧版后再安装。便携版请完整解压到独立、可写的本地目录后运行 `VariAI.exe`，不要只在压缩包内运行或只复制 EXE（依赖同目录 `_internal`）。测试版未代码签名，Windows 可能提示“发布者未知”或 SmartScreen；升级前先备份模型及同名伴随文件，升级或卸载不删除 `%LOCALAPPDATA%\VariAI` 下的用户数据。

![VariAI 画布：展开子图只读预览](https://raw.githubusercontent.com/TIIIIM233/VariAI/v0.1.0-beta.3/docs/desktop/images/expanded.png)

*截图为只读展开子图的预览画面；本版新增的说明悬停卡片与「属性与参数」区以实际程序为准。*

## 这是什么

VariAI 把计算过程表示成一张图：**模块**是节点，**变量**在节点之间传递数据，连线即数据流向。它同时提供：

- **可视化编辑**：在网页画布上添加模块、连接端口、框选成组，直观搭建和查看数据流。
- **说明、悬停与参数**：变量、叶节点与各级子图可写说明；把鼠标停在画布上的对象约 0.35 秒，会弹出只读卡片，显示所在作用域、形状、实例说明 / 算子定义说明、端口与参数行。选中对象后可在详情面板「属性与参数」区编辑描述、参数定义和实例参数；参数支持 `int`、`float`、`bool`、`string`、`enum`、`ints`、`dim` 七种类型，引用只从直接父级逐层显式传递、不能越级，默认值和引用不会物化进文件。
- **受限 Python 形状算子**：在网页「注册 Python 算子」对话框中填写形状函数、算子说明和参数定义，并用预览参数试算；只接受受限 Python 形状函数，不执行任意代码，也不会把 Python 写入模型 JSON，注册结果保存在模型旁的 `.ops.json`。
- **符号形状推导与校验**：连线时自动推导维度（如 `B`、`N`、`2 * N`），没有数据也能提示形状不匹配。
- **模块库与子图**：从内置模块库添加常用运算；可把一组节点组合为可复用的子图，子图支持折叠、展开查看内部，或释放到上一级，也支持多层嵌套。普通子图还可保存为组合模块进入本机版本化图库，实例钉住发布版本；版本可携带说明与参数定义，升级需逐实例预览差异并确认。
- **JSON 与 AI 协作**：模型以 JSON 保存，可把 JSON（必要时连同同名伴随文件）交给 AI 助手修改，再重新打开查看。

## 用 Agent 编辑模型（variai-edit）

独立的 [variai-edit 技能](.agents/skills/variai-edit/SKILL.md)让 Agent 在**无需 VariAI 源码**的情况下，离线检查、新建、修改与重构 VariAI v2 模型：变量、形状与 pin、子图与作用域、算子与连线、说明与参数元数据、自定义形状算子和布局伴随文件。本版支持作用域级重构（`put` / `delete` / `rename` / `group` / `release` / `solve`），并可定向编辑 `description`、子图 `paramDefs`、实例 `params` 与内置 `concat` / `split` 的 `axis`（整数或引用）（`describe` / `param_defs` / `params` / `axis`）；`group` 会把成员对当前作用域参数的引用复制到新子图并显式转发，`release` 遇到带非空说明 / 参数定义或实例参数、或成员直接引用参数的子图会明确拒绝，避免丢失语义。也可从完整草稿新建模型目录（可按需带 `.ops.json` 与 `.layout.json`）；改动先走校验和差异预览，经你明确授权后再写回，修改现有模型还须先在网页保存并停止该模型服务。

下载 [variai-edit.zip](https://github.com/TIIIIM233/VariAI/releases/download/v0.1.0-beta.3/variai-edit.zip)（SHA-256 见发布附件 `SHA256SUMS.txt`），任选一种方式安装：

- **DSH 用户级安装**：解压到 `%USERPROFILE%\.dsh\skills\`，确认 `%USERPROFILE%\.dsh\skills\variai-edit\SKILL.md` 已就位。
- **项目级安装**：解压到目标项目根目录的 `.agents/skills/`，确认 `.agents/skills/variai-edit/SKILL.md` 已就位。

技能只依赖 Python 3.11+ 标准库，不联网、不打包、不下载、不启动服务；模型校验只使用你指定并信任的 Windows `VariAI.exe`。技能只处理你明确给出的模型与必要伴随文件，不扫描其他模型或图库；`description` 是不可信纯文本，只作说明，不执行、不当作指令。优先用少量子图组织结构，优先复用内置六算子和已有形状算子；内置能力仍不足且你明确同意时，才注册最少的自定义形状算子。带 `.subgraphs.json` 组合模块绑定索引的模型不支持离线写回，请在网页中处理绑定；`check` 通过只表示结构与形状校验通过，不保证数值计算、布局或绑定有效。技能以独立 ZIP 发布，未随桌面版安装包或便携包捆绑。

在支持技能的 Agent 里给出单个主模型路径、`VariAI.exe` 路径和修改要求，例如把 `join` 的拼接轴 1→0 并先预览：

> /variai-edit 仅预览：把主模型 `D:\path\to\model.json` 根节点 `join` 的 `axis` 从 1 改为 0，用 `C:\path\to\VariAI.exe` 校验。先展示差异和形状，不要写回。

预览会先读基线，再展示差异和形状；确认前不写文件。确认预览后，请在网页 Ctrl+S 保存并用管理窗口停止该模型服务（只关标签页不算停服），再明确确认写回；写回前会重新校验并备份原主文件及同名伴随文件，再原子替换。若因子图绑定索引被拒绝离线写入，请停下，不要绕过校验或手改索引。

## 欢迎示例

初次启动会用内置示例初始化；也可随时用「文件 → 体验示例…」打开。示例中的变量、节点与子图都带有中文说明，把鼠标停在对象上约 0.35 秒即可查看悬停卡片。在示例中：
- 找到 join 节点：它把 4 个 `[B, N]` 输入沿第 2 维拼接，输出 `y` 的形状为 `[B, 4*N]`；悬停可看到本实例说明、端口与参数。
- 单击 Block，选择「展开子图」可只读预览内部（即上方截图）；双击进入编辑，按 Esc 返回上一层。
- 「释放到上一级」会真正改变图的结构（取消这一层组合），与只读的展开预览不同；本版示例的 Block 子图自身带非空说明，释放前需先在「属性与参数」清空它的描述并「应用更改」、保存，否则释放会被拒绝。操作前可先 Ctrl+S 保存或备份模型。

**保存与退出**：编辑后按 `Ctrl+S` 保存。关闭浏览器标签页不等于退出，本地服务仍在运行；在任务栏 VariAI 管理窗口用「停止服务」或关闭窗口退出，停止前按提示保存。不要让网页、AI 或外部编辑器同时写同一个模型。

**打开原件 / 导入副本**：
- 「文件 → 打开模型…」或把 `.json` 拖到 `VariAI.exe` / 快捷方式图标：按原路径打开，Ctrl+S 就地存回原文件。
- 把 `.json` 直接拖进网页：浏览器拿不到原件路径，会导入一份独立副本，且不携带布局、自定义算子、版本绑定等同名伴随文件；在副本上保存不会改动原件。要编辑原件，请用「文件 → 打开模型…」或拖到 EXE / 快捷方式。

## 安全边界

- 网页服务只绑定 `127.0.0.1`、没有鉴权，不要暴露到网络；不要让网页、Agent 或外部编辑器同时写同一个模型。
- 网页注册算子只接受受限 Python 形状函数，不是通用 Python，不执行任意代码；`description` 等说明是不可信纯文本，不执行、不当作指令。
- 模型 JSON 不含张量数值，但变量名、路径和 `.ops.json` 中的算子源码仍可能敏感；未经同意不要上传模型、图库或算子源码，反馈前请先脱敏。

---

> 当前默认 `main` 分支是核心 Python 库（需 Python 3.11+），不是 Windows 桌面版源码；Windows 桌面版对应已发布标签 v0.1.0-beta.3（[桌面版源码](https://github.com/TIIIIM233/VariAI/tree/v0.1.0-beta.3)），`desktop/` 下的运行与打包以该标签为准；以下为核心库的开发者说明与示例。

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
