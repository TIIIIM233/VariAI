# VariAI

VariAI 用 Python 标准库描述模型结构并推导形状。**变量只有名称、类型和形状**；模块不读取数据，也不做任何计算。

## 变量、模块和图的分工

- `Variable` 只有名称、类型和符号形状。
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

在 Python 中直接使用具体模块。只有在 JSON 里读写模型时，模块才用 `"op": "add"` 这类稳定名称表示，见 [v2 文档格式](#v2-文档格式)。

## 广播与四则运算

四则模块把输入对齐到共同的广播形状，只写入输出变量的 `shape`。对齐从最后一维开始，缺少的轴按 `1` 处理；每个轴的长度必须相同，或者其中一个为 `1`。例如 `(2, 1)` 与 `(3,)` 得到 `(2, 3)`，`(0,)` 与 `(1,)` 得到 `(0,)`。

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
from vari_ai import Add, ShapeError, Variable

x = Variable("x", "float32", (2, 3))
y = Variable("y", "float32", (2,))
try:
    Add(x, y, Variable("result", "float32")).infer()
except ShapeError as error:
    assert "广播" in str(error)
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

x = Variable("x", "float32", ("B", "N"))
gain = Variable("gain", "float32")
scaled = Variable("scaled", "float32")
y = Variable("y", "float32")

graph = Graph({
    "scale": Mul(x, gain, scaled),
    "join": Concat((x, scaled), y, axis=1),
})

assert y.shape == ("B", "2 * N")    # 构图时推导，无需数据
assert y.resolve_shape({"N": 3}) == ("B", 6)
```

- `x` 被两个模块读取，`scaled` 既是一个模块的输出也是另一个模块的输入。图中同名变量必须是同一对象，最多有一个写入者，不允许环。
- `graph.inputs` 是没有写入者的变量（包括参数 `gain`）。改动输入形状后调用 `graph.infer()` 重新推导，原有的 `y` 引用仍然有效。
- `y.resolve_shape({"N": 3})` 代入符号得到具体尺寸，不改写变量的符号形状。

## 本地网页

同一个模型也能在浏览器里看和改。服务端只用标准库，前端是原生 ES 模块，**没有构建步骤，也不需要 npm**：

```bash
python -m pip install -e .
python -m vari_ai.app examples/model.json
```

第二条命令在终端打印 `http://127.0.0.1:8000/`，把它粘进浏览器即可。端口用 `--port` 改；`--host` 只接受回环地址（默认 `127.0.0.1`）。模型文件不存在时从空文档开始。`--import` 在加载模型前导入自定义模块（可重复）：

```bash
python -m vari_ai.app my_model.json --import my_ops --import more_ops
```

类定义即登记，所以 JSON 里用到的自定义 `op` 必须这样先 import 进来。

网页里可以注册**受限 Python 形状函数**：点「节点」组顶部的 **注册 Python 算子**，在对话框里写一段形状函数、用示例和用例形状预览后点「注册」，算子立即进入两个算子下拉并保存到模型旁的 `<model>.ops.json`（详见下一节）。完整 `Module`（带配置字段与 `infer()`）仍要在启动前用 `--import` 注册，重启服务并刷新页面后才会出现在「节点」的算子下拉中。

### 在网页里注册受限 Python 形状算子

在详情面板的「节点」组顶部（无选择时点工具栏「详情」打开「创建与导入」）的 **注册 Python 算子** 按钮打开原生模态对话框（`Esc` 或「取消」/关闭直接收起，不发请求、不改图）。这里用一段**受限 Python 形状函数**声明新算子：**不是通用 Python**，只解析形状数据来推导输出形状，**不会执行任意代码**，也不会把 Python 写进模型文件。

一个算子就是一个顶层 `def`：函数名即算子名（`[A-Za-z][A-Za-z0-9_]{0,31}`），形参按顺序接收输入 shape 元组（1–8 个），返回一个输出 shape 元组。对话框提供一键示例、源码编辑器、按参数顺序的用例输入形状（留空 = 标量，1–8 行），以及 **预览形状**：先看输出再注册，减少盲注册。对话框首次打开只显示短提示和两条步骤，完整的语法、判定与预算折叠在可展开的「支持的语法与限制」里。示例：

```python
def RowSum(x):       # (B, N) -> (B,)
    return x[:-1]

def Transpose(x):    # (N, B) -> (B, N)
    return (x[1], x[0])

def Keep(x):         # 原样返回
    return x

def AddDim(x):       # (B, N) -> (B, N, 1)
    return x + (1,)

def JoinDims(x, y):  # (B, N) + (M,) -> (B, N, M)
    return x + y
```

带控制流的样板（弹窗里的 `Flatten · 展平尾维` 一键示例，输入填 `B, N, M`）：

```python
def Flatten(x):
    if len(x) <= 2:
        return x
    size = 1
    for dim in x[1:]:
        size *= dim
    return (x[0], size)
```

预览/推导：`B, N, M` → `B, M * N`；`2, 3, 4` → `2, 12`；`B, N` → `B, N`（提前返回）；`B` → `B`。注册后添加 `Flatten` 节点、连到 `(B, N, M)` 输入即推导出 `B, M * N`。

支持的子集（受限形状函数，不是通用 Python）：形参、正整数维度、局部变量与 `=`、`+=`（shape 拼接或维度相加）、`*=`（维度相乘）、下标 `x[i]`（含 `x[0]` / `x[-1]`；下标与切片边界须静态为整数：来自字面量、`len`、循环索引或整数算术）、切片 `x[:-1]`（不支持步长）、元组 `(x[1], x[0])`、`if/elif/else` 与提前 `return`、`for`（迭代 shape、`x[1:]` 或 `range(...)`；`range` 只能直接作 `for` 的迭代对象）、`len(shape)`、`min/max`（2–8 个数值）、`== != < <= > >=`（单次比较，不支持链式）、`and/or/not`、`True/False`（条件必须是 bool，不做整数真值）、维度算术 `+ - * // %`（两侧 shape 的 `+` 仍拼接，`+=`/`*=` 跟随同一规则）。所有分支与循环体都静态检查，所有路径必须返回 shape；先用后赋、只在单分支或循环内赋值的局部量、循环变量出循环后使用、循环变量复用已有局部名（含外层或先前的循环变量，以及仅在某分支赋值的局部名）、给形参/内建名赋值、`return` 后不可达语句都拒绝。`for` 的循环变量必须是本次循环新引入的名字；循环体内仍可给已有局部量赋值（如 `total = 0` 后循环 `total += dim` 累加）。import、while、class、with、try、属性、lambda、推导式、字符串、集合、break/continue、for-else、pass、任意调用、链式比较、切片步长、元组解包、下标赋值、符号维度作下标/切片边界/`range` 边界等一律拒绝。

**已知才判定**：比较只在两类证明下判定——两侧都是具体整数，或 `==`/`!=` 两侧经维度规范化后结构相等（如 `x[0] * 2` 与 `2 * N`）。符号维度与未知符号、符号与具体数的大小或相等无法证明时，在比较（或 `min/max` 调用）处报 `condition` 错误并带 1 起始行列，消息含“无法证明”；绝不按字符串比较，也不任选分支。`and/or` 只在左值已证明为 bool 时短路，未证明即报错。

上限：源码 ≤ 4096 字符、≤ 120 行、AST ≤ 200 节点、1–8 个形参、形状元组/秩 ≤ 64 项、字面量 ≤ 1,000,000、局部变量 ≤ 16 个、`for` 进入前可算出的循环次数 ≤ 64、求值 ≤ 10,000 步；整数绝对值 ≤ 1,000,000，计算所得维度须在 0..1,000,000。控制流内新算出的符号维度规范化后 >512 字符或运算数过多即报 `limit`；若输入形状本身已超出形状系统既有的符号表达式能力，保形返回可能按旧规则报 `shape`（输入校验阶段则报 `input`），此兼容行为不变。超限报 `limit`（`range` 不会超限分配）。源码错误带 1 起始的行列（例如 `第 N 行第 M 列`），错误列表可点击跳到对应行；输入或求值错误（下标越界、除零、参数个数不符、无法证明的条件、超限等）也会定位。

注册与持久化：

- 注册成功即生效：`/api/ops` 与两个**算子下拉**立即出现新算子，不用重启或刷新；注册只刷新算子目录，不重新加载模型、不丢原图、草稿、选中或未保存编辑。新算子没有配置字段，添加节点与草稿提升走原有流程。
- 定义原子保存在模型旁的 `<model>.ops.json`（例如 `examples/model.json` → `examples/model.json.ops.json`），格式为 `{"version": 1, "ops": [{"name": "RowSum", "source": "..."}]}`，按 name 排序、源码原样；模型 JSON 里永远只有 `op` 名，不写 Python。注册成功即写盘；模型文件仍只在点「保存」时写入。预览、取消、打开对话框只读，不改文件或图。
- 启动顺序：`--import` → 加载并校验整个 ops 文件 → 加载模型。每个服务进程只服务一个模型，ops 文件按模型隔离，开第二个项目不会共用；重启后模型里引用该算子的节点照常推导。
- 失败无污染：语法/子集/静态类型/重名/写盘失败时，登记表、`/api/ops`、ops 文件和文档都不变；重名（内置、`--import`、已注册或文件内重名）返回 409 `op-exists`，其他源码错误 400，写盘失败 500，文件保持原状。ops 文件损坏、版本不对、重名或与已登记模块冲突时启动失败（`DocumentError` 定位到 ops 文件与行列，CLI 退出 2），不会加载模型。
- 接口：`POST /api/ops/preview`（`{source, inputs: ["B, N", ...]}` → `{ok, name, params, output}`）与 `POST /api/ops`（`{source}` → `{ok, op, ops}`）。两者只接受 `Content-Type: application/json` 且要求 `X-VariAI-Request: 1`，请求体上限 16 KiB（超限先回 413 并断开，不读取请求体）；只监听回环地址，所有请求要求 `Host` 为回环主机（`localhost` / `127.0.0.1` / `::1` 等，可带端口），带 `Origin` 时必须是 `http://` + 当前 `Host`，`Sec-Fetch-Site` 只允许 `same-origin` / `none`，否则 403；无 CORS 头、无鉴权，不要暴露到网络。
- 不提供算子编辑/删除或管理平台；不执行任意 Python、不支持第三方依赖。

### 编辑操作与草稿

- 点击变量、节点或子图自动打开右侧详情（详情默认收起，不占宽；工具栏「详情」可随时打开或收起）。变量面板可改 `dtype`、固定形状（留空表示不固定）和名称；模块面板显示该算子自己声明的字段，填进去的值会进文档并参与推导。在子图里，外层变量只读，只能在外层作用域修改。
- 新建变量：在「新建变量」里填名称后点「添加变量」或按回车，默认 `dtype` 为 `float32`。删除变量：选中变量后按 `Delete`；仍被任何端口引用的变量会提示错误而不是被删。
- 新建节点：选算子、填名称后点「添加节点」。节点先作为**本地草稿**出现（端口为空，不进入任何 `PUT`，也不会写入文件）；接线使端口满足算子要求后，草稿通过一次 `PUT` 提升为正式节点。草稿节点只存在于当前页面：刷新或重启会丢掉，`保存` 也不会写它——顶部会显示「未保存 · N 个草稿」，保存后错误列表也会提醒仍有草稿未落盘。
- 删除节点：选中模块或子图后按 `Delete` 或点「删除节点」。被其他模块读取输出的模块会提示错误；草稿节点只在本地移除。
- 子图：在无选择时打开的「创建与导入」概览里，于「作用域」下填名称（留空自动命名）新建，成功后自动进入。**单击**子图框选中它（可删除整个子图），**双击**进入下一层作用域，用顶部面包屑或 `Esc` 返回。
- 连线：先点击一个变量，再点击模块的端口圆点；也可以从变量两侧圆点拖到端口。虚线 `+` 圆点追加端口；**右键**已有端口圆点尝试移除，仅在端口数量与连线引用都允许时才删除（可撤销）。算子最少输入限制（如 Mul 需 2 进 1 出、Concat 至少两个输入）或输出仍被同层模块读取时移除会被拒绝：前者保留原连接，并提示从新变量的蓝色圆点拖到原端口改接；后者需先把读取它的输入端口改接到其他变量。锁定视图右键只给原因、不写入。子图边界上的圆点是由内部连线推导的只读标记，右键不弹浏览器默认菜单，而提示边界由内部连线决定并提供「进入子图」；要改边界连线，请双击进入该子图内部调整。
- 连线编辑（类 PPT）：点击连线选中，两端出现圆形手柄、中段出现菱形折点；拖折点或中段调整走线；改接端点时变量端拖到另一变量，模块端拖到同向已占用端口互换连接、拖到同向虚线 `+` 端口则追加并迁移，右键连线或折点、或用工具条可在 自动 / 直线 / 折线 / 曲线 线型间切换，添加或删除折点，以及删除选中连线；`Delete` 删除选中连线，`Esc` 取消拖动或菜单，`Ctrl/Cmd+Z` 撤销。线型与折点路径和节点位置一样只作用于当前页面，仅存于浏览器内存，不写入模型或保存文件，刷新后恢复自动走线；改接本身是真实连线修改，走与手动接线相同的校验、撤销和保存。锁定视图与子图边界的连线只读，不能任意删除——不可移除的固定端口按上一条右键说明直接拖到新变量或端口改接，而不是强行删除。
- 形状显示按作用域取值：子图里的变量显示该作用域自己的形状（最近的声明优先），子图私有变量遮蔽外层同名变量时不会借用外层的形状；未知形状显示 `?`。
- 顶部「解方程」复选框直接修改文档里的 `solve` 字段（不是界面私有状态），与其它编辑走同一条全文 `PUT` 路径；服务端拒绝时（例如缺少 z3 或方程无解）会显示定位错误并把复选框恢复原值。
- `保存` 或 `Ctrl/Cmd+S` 把当前文档写回文件。在画布上按 `Esc` 先撤销进行中的拖动或框选（不写文档），没有手势时清空选择并收起详情；详情右上角 × 仅收起详情并保留当前选择。没有选择时先收起手动打开的详情，再退出作用域（根作用域下无操作）。`Delete` 只对单选生效（仍被引用的变量或节点会提示错误而不是删除），多选时提示先取消多选或成组。
- 画布左上角的错误浮层始终显示服务端定位到的问题（详情收起时也可见），点击一条会跳到出错的变量或模块并自动打开详情。
- 顶部圆点表示有未保存的修改，保存成功后显示时间。`PUT` 只更新内存，只有保存才写文件；保存是原子写入（临时文件 + 替换），重启服务会从磁盘重新加载，保存前刷新页面看到的仍是内存里已受理的修改（草稿节点除外，它们从未离开页面）。

服务只绑定回环地址、没有鉴权，不要把它暴露到网络。

测试：

PowerShell 里可以这样跑（依赖已按上面 `python -m pip install -e .` 安装好；不想装包时用 `$env:PYTHONPATH='src'; python -m unittest discover -s tests -v`）：

```powershell
python -m unittest discover -s tests -v
node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/paths.test.mjs tests/js/routing.test.mjs tests/js/viewport.test.mjs tests/js/history.test.mjs
```

第一条包含 server、catalog、静态页面与端到端测试；第二条逐个列出四个 JS 测试文件（PowerShell 不会展开 `*.test.mjs`，所以不用通配符），只测前端纯函数，可选，运行应用不需要 Node。`solve` 需要 z3 时仍是可选依赖：`python -m pip install -e ".[solver]"`。

`/api/model` 的 GET/PUT 响应里，`shapes` 仍是根作用域的形状表；`scope_shapes` 是按作用域路径（`""`、`"block"`、`"block/deep"`）分组的形状表，给出该作用域可见变量的当前形状，最近的声明优先。

## 直接操作画布

画布默认少占地方：右侧详情收起时不占宽，点击变量、节点或子图才自动打开；工具栏「详情」在没有选择时打开「创建与导入」概览，也可重新打开已有选择的详情。详情右上角 × 仅收起详情并保留当前选择轮廓；在画布上按 `Esc` 则清空选择并收起详情（若此时正在拖动或框选，先撤销该手势且不写文档）；空白单击同样清空选择并收起。详情里的摘要和按钮只针对当前选中对象，不会把创建表单或版本操作全堆在右栏。

- **单选与成组**：`Ctrl`/`Cmd` 点击可多选；多选时详情显示选区摘要与成组控件。单选一个可成组的普通模块（例如示例里的 `scale`）时，详情提供折叠的「创建子图」入口；点开后输入 `ScaleBlock`，再点「由选区建子图」，成功后新子图会自动选中，可继续「保存为组合模块」。直接框选单个 `scale` 时该入口会自动展开；没有选择时仍可在概览的「子图」里填名称新建空白子图。
- **移动与复制**：普通按住拖动移动选中项（多选保持相对位置，拖到负坐标也可），空白拖动框选。变量主体按住拖动是移动，两侧圆形插孔才是连线起点（左右插孔都可作为源，拖到模块的输入、输出或追加 `+` 端口）；`Ctrl+拖动` 变量或节点则是复制。`Ctrl+C` 复制、`Ctrl+V` 粘贴（连续粘贴每次偏移 24px，删掉原项后仍可粘贴）；输入框内仍是浏览器自带的复制粘贴，不占用页面剪贴板。页面剪贴板只在同一个作用域内有效，跨作用域（例如切到别的子图）粘贴会被明确拒绝；删除源节点后，副本依赖的共享输入变量仍须存在（缺失会报错且不改图）；独立选中的输入变量会把当前推导形状 pin 到副本的声明上（原本已固定的保持固定）。
- **缩放与平移**：在画布上直接滚轮即可缩放（`Ctrl/Cmd+滚轮` 同样缩放），或以中键拖动、按住 `空格` 后左键拖动平移；右下角控件 `#zoom-out`、`#zoom-reset`、`#zoom-in`、`#zoom-fit` 分别用于步进、回到 100%、适应内容，`#zoom-hint` 与画布提示写明操作。缩放和平移只改变本页视图，不写入模型、位置或撤销栈；落点仍由 SVG 变换换算，缩放下不按 1:1 像素误判世界坐标。
- **撤销与回退**：工具栏 `#undo` 或 `Ctrl/Cmd+Z` 撤销最近一步，按钮提示为「撤销：<操作>（Ctrl+Z）」；最多保留 50 步整图快照，覆盖移动、整组与 Ctrl 拖复制、粘贴、自动整理、草稿创建/编辑/删除与连线提升、普通增删改变量、成组、字段编辑和 solve 切换等已完成操作。字段连续输入合并为一步；拖动取消、校验失败、无变化、仅选中/视图变化或保存都不入栈。输入框、文本域与 contentEditable 内 `Ctrl+Z` 仍是浏览器原生文字撤销，IME 组合（`isComposing`/229）与重复按键不触发图撤销，弹窗、活动手势、忙或锁定时不执行。纯本地草稿与布局撤销不发请求；正式文档改动及草稿提升的撤销走一次整份 `PUT`（`putModel(..., "undo")`），成功后仍需手动「保存」。保存不新增也不清空历史，版本化组合模块的发布、插入、编辑副本、解除关联、升级，以及注册算子、载入模型等外部成功操作会清空旧栈；绑定摘要只用于比较，撤销绝不从快照恢复或伪造绑定。
- **左侧组件库**：搜索框下写着「拖到画布，或点击添加」。把拖柄或条目拖到画布，**松手后**才弹出对应配置窗；确认后才落点、选中并定位，`Esc`/取消/拖出画布不改图。算子先成为**未连线草稿**（按真实目录字段校验类型，接好线才提升）；空白子图或复制子图创建普通子图；**组合模块**按明确版本经插入预览、令牌与绑定确认，得到真正的新绑定并受锁定保护。锁定、忙、草稿或图库不可用时，条目与按钮会直接显示中文原因。
- **位置与保存**：框选、移动、视图偏移和剪贴板只在本页保存，位置只存在本次打开的图里，不进模型 JSON，也不影响绑定；普通复制版本实例得到无绑定快照。保存并重载或刷新后位置回自动布局；「自动整理」只清除当前作用域的手动位置，不写模型。
- **只读与防打扰**：锁定视图内仍可看版本保护、编辑副本、解除关联与升级，其他编辑按钮给出原因。保存仍只有顶部「保存」一个强调实心按钮（`Ctrl/Cmd+S` 相同）。打开/收起详情或组件库不会重绘替换正在输入的字段或搜索框，也不会每次强制居中；已选对象被面板挡住时会尽量滚回可见。

## 自定义变量、模块与子图

只需实现抽象方法，不用重写构造和序列化流程：

| 继承 | 用户实现 | 基类负责 |
| --- | --- | --- |
| `Module` | 字段 + `infer()` | 端口校验、输出更新和 JSON 读写 |
| `BaseGraph` | `build()` 返回节点字典 | 变量共享、依赖排序、嵌套和 JSON 读写 |

基类不预设端口数量：数量就是 `len(inputs)` / `len(outputs)`，0 进 0 出、1 进 N 出都由类自己决定。要早报错的类在自己的构造或 `__post_init__` 里写一行检查。`Concat` 与 `Split` 就是这样要求「至少两个输入」「至少一个输出」的。

```python
from vari_ai import Module, Variable


class RowSum(Module):
    def infer(self):
        (x,) = self.inputs
        if len(x.shape) != 2:
            raise ValueError("RowSum expects a matrix")
        self.set_output(0, x.shape[:1])
```

`set_output(序号, 形状)` 原地写入那个输出变量的形状；它只改元数据，不碰任何数据。输出变量的 `dtype` 在创建变量时确定，`infer()` 不改它。

构图参数会传给 `build()`。它只在创建图时调用一次，后续推导复用同一批变量和连接：

```python
from vari_ai import Add, BaseGraph, Graph, Mul, Variable


class SquaredRowSum(BaseGraph):
    def build(self, x, y):
        sums = Variable("sums", x.dtype)
        return {
            "reduce": RowSum((x,), (sums,)),
            "square": Mul(sums, sums, y),
        }


x = Variable("x", "float32", ("B", "N"))
y = Variable("y", "float32")
out = Variable("out", "float32")
custom_graph = Graph({
    "block": SquaredRowSum(x, y),
    "double": Add(y, y, out),
})
assert out.shape == ("B",)
```

- 子图的边界变量 `inputs` 和未被内部使用的 `outputs` 与父图共享。中间变量 `sums` 只存在于子图内部，不同实例可以使用相同的局部名称。
- 若子图输入的形状需要父图先推导，构建子图时传入 `defer_inference=True`。
- **类定义即登记**：`Module` 的子类一旦定义（有具体 `infer()`）就以 `name` 或类名为键进入登记表，重名在类定义时报错。JSON 里的 `op` 按这张表解析，因此自定义类必须在加载文档前被 import；没有 `custom_modules` 名单，也不从 JSON 动态导入代码。

## v2 文档格式

文档是 AI 与人共用的唯一模型。顶层固定为：

```json
{
  "version": 2,
  "solve": false,
  "variables": {
    "x": {"dtype": "float32", "shape": ["B", "N"]},
    "gain": {"dtype": "float32"},
    "scaled": {"dtype": "float32"}
  },
  "modules": {
    "scale": {"op": "mul", "inputs": ["x", "gain"], "outputs": ["scaled"]}
  }
}
```

- `version` 必须是 `2`；其它版本（包括旧的 v1）报 `version` 错误并指出收到的值。
- `variables` 的名字只由键决定，体内不再重复 `name`。`dtype` 必填；`shape` 可选，写了就是**声明**（固定形状），推导结果与声明不符会报 `shape-conflict` 或（打开 `solve` 时）当方程解。
- `modules` 的每个值要么是算子对象 `{"op": ..., "inputs": [...], "outputs": [...], <配置字段>}`，要么是裸的作用域对象 `{"variables": {}, "modules": {}}`（子图）。
- 算子对象只从 dataclass 字段取配置：未知字段拒绝（`unknown-field`），缺必填字段拒绝，有默认值的字段可以省略。字段名 `op`、`inputs`、`outputs` 是线格式保留名，不能当配置字段。
- 端口名在当前作用域查不到时会去外层作用域找。**嵌套作用域只存自己的私有变量**：跨边界的变量属于拥有它的外层作用域；子图里可以私有地重用外层同名变量（词法遮蔽），父图看不到那个私有对象。
- **未接线的声明也会保存**：变量表里声明了、暂时没有任何端口引用的变量会原样落盘，方便「先声明、后接线」。
- `solve` 可选，默认 `false`；打开后，声明与推导的差会作为方程交给 z3（`pip install vari_ai[solver]` 装上可选依赖），解不出、多解、超时都会报错而不是猜一个值。
- 加载顺序：重建图 → 每个叶子模块推导一次 → 检查冲突（或解方程后再推导一次）。任何失败都是 `DocumentError`，`issues` 里每项带 `path`、`code`、`message`；常见 `code` 有 `json`、`version`、`unknown-field`、`type`、`wire`、`cycle`、`shape`、`shape-conflict`、`unsolved`、`ambiguous`、`solver-missing`、`unknown-op`。
- 保存按 key 排序，`load`/`dump` 往返字节稳定。

### 输入形状的落盘语义

图输入没有写入者，它的形状不会在推导中被改写；因此 `dump` 时为每个输入写**当前形状**。一个没有声明形状的输入，当前形状是 `()`，落盘就是 `"shape": []`——也就是一个标量声明。因为没有任何模块写它，重新加载后不会因此产生冲突；但要知道：**保存可能把未指定的输入固定成标量**。想要别的形状，就在文档里显式写出来。

### `Document.shapes()` 看到什么

`Document.shapes()` 只报告根作用域里形状已知的变量：声明过形状的（包括 `()` 标量声明），或推导写出了非空当前形状的。尚未推导出形状的 rank-0 占位符、以及只存在于子图内部的变量都不在其中——它是给人看的视图，不是完整模型。

```python
import json
from pathlib import Path

from vari_ai import Document

doc = Document.load(Path("examples/model.json").read_text(encoding="utf-8"))
assert doc.shapes()["y"] == ("B", "2 * N")

body = json.loads(doc.dump())
body["modules"]["join"]["axis"] = 0          # 把拼接方向从按列改成按行
edited = Document.load(json.dumps(body))
assert edited.shapes()["y"] == ("2 * B", "N")
```

## 符号形状

`shape` 保存推导公式。推导只做符号运算，不把某次具体尺寸写死进公式。

```python
from vari_ai import resolve_dim, resolve_shape

assert resolve_dim("N + N") == "2 * N"
assert resolve_shape(("B", "2 * N"), {"N": 3}) == ("B", 6)
assert resolve_dim("(H + 2 * P - K) // S + 1", {"H": 9, "P": 1, "K": 3, "S": 2}) == 5
```

维度支持整数、符号、括号、`+ - * // %` 以及广播约束。`broadcast(B, M)` 表示两个轴的长度未定，代入尺寸后再检查是否相等或其中一个为 `1`。同名符号在一次代入中必须取相同的值。所有表达式都只解析语法树，不执行 Python 调用。

加法与乘法的操作数、`broadcast(...)` 的参数都按同一顺序折叠，所以等价写法得到同一个字符串：`N + M`、`M + N` 都写作 `M + N`，`broadcast(B, M)` 与 `broadcast(M, B)` 都写作 `broadcast(B, M)`。声明与推导因此能直接按字符串比较，重排操作数不会制造假冲突。

若只有 `2 * N` 而没有独立的 `N`，用 `y.resolve_shape({"N": 3})` 或 `Graph.infer()` 的上下文明确指定；不猜测方程的解。

## 让 AI 编辑模型

JSON 中 `variables` 按名称保存变量，模块用 `op` 指定操作，`inputs` 和 `outputs` 引用变量名。以最开始的拼接示例为例，把拼接方向从按列改成按行：

```python
import json
from pathlib import Path

from vari_ai import Document

doc = Document.load(Path("examples/model.json").read_text(encoding="utf-8"))
body = json.loads(doc.dump())
body["modules"]["join"]["axis"] = 0
edited = Document.load(json.dumps(body))
assert edited.shapes()["y"] == ("2 * B", "N")
```

`dump()` 只保存名称、类型、形状和连线，不保存任何数据，也不保存推导结果。`load()` 按名称恢复共享引用并重新推导形状。编辑时修改源变量、配置字段或连线，不要手改推导结果。

`Concat((x, y), z, axis=1)` 沿指定轴拼接，`Split(z, (a, b), axis=1)` 沿指定轴等分。这两个操作不接受广播。

## 版本化共享子图（组合模块库）

普通子图可“保存为组合模块”进入本机用户级图库，跨模型复用；每个实例钉住发布版本，发布新版不会改动已有实例，只有逐实例预览差异、手工重绑并确认后才升级。

- **图库位置**：Windows 默认 `%LOCALAPPDATA%\VariAI\subgraphs`，macOS `~/Library/Application Support/VariAI/subgraphs`，其他系统 `${XDG_DATA_HOME:-~/.local/share}/vari-ai/subgraphs`；可用环境变量 `VARI_AI_LIBRARY_DIR` 或 `create_server(..., library_dir=...)` / `AppState(path, library_dir=...)` 覆盖。启动只计算路径，不读取也不创建图库；测试一律使用临时目录与显式 `library_dir`。
- **索引**：每个模型旁有 `<model>.subgraphs.json`，记录模型摘要与绑定（实例、模块、版本、定义指纹、作用域路径、`portOrder` 有序端口缓存及端口变量）。模型与匹配索引一起搬目录仍钉版，不依赖原绝对路径；只复制模型则按普通子图打开。索引损坏、版本不符或摘要不匹配时整份忽略并提示，模型照常加载，旧模型不创建空索引。
- **显示名与次序**：发布对话框可改端口显示名，用同方向“上移/下移”按钮调整次序（临界自动禁用），并把旧端口按稳定 ID 继承到新端口；绑定只按 `portId`，不按顺序。预览后保留所选次序、显示名与继承值。实例眉题显示“模块名 · vN”，有新版时画布在节点右上角给出安静的 `↑ vN` 提示（不自动弹模态）。版本面板按 `portOrder` 列出“显示名 ← 绑定变量”、来源与依赖。
- **锁定只读与副本/解除**：双击绑定实例进入锁定视图，内部编辑、删除、拖线、框选建组都被阻止；版本面板仍可点“编辑副本”“解除关联”“升级”，这些是锁定视图下仍允许的操作，不会因视图锁定而禁用，只受全局忙状态控制。编辑副本在父作用域为旧输出分配全新变量并按作用域改写引用，原实例、原输出与外部读者不变；解除关联只删除绑定、保留可独立编辑的快照，且停留在原路径。副本或解除后的编辑在发布时可选择“作为来源模块的下一版”；来源提示只在当前页面会话的内存中保留，不持久化、不猜绑定。
- **升级差异与重绑**：升级对话框展示版本差异——新增/移除/改名/重排端口、基于图库版本记录的内部节点路径增删改摘要、保持或重连的端口以及读者影响；新增或改向端口需手工绑定，仍被外部读取的输出被移除或改绑时默认阻止，直到显式安排兼容替代（如绑回原变量或先断开读者）。预览令牌过期、基线变化、并发或重复提交会返回冲突，需重新预览；取消、预览失败或应用失败都不改变模型与绑定。结构相同的升级只提交索引与 pending，保存失败可幂等重试。
- **图库缺失与算子**：暂移图库而索引有效时仍可加载、编辑、保存，保留钉版、名称与有序显示名，只禁用升级；仅当同 `moduleId+version+definitionDigest` 的版本在图库找回才恢复升级，定义指纹不符不算找回。缺图库不等于缺算子：模型自定义算子仍由 `--import` 或模型旁 `.ops.json` 提供，图库不携带、不复制也不执行任何 Python 源码。
- **保存**：顶部“保存”仍是唯一强调实心主按钮。模型先原子写、索引后写；模型已写而索引失败时提示“模型已保存，绑定未保存”，重试幂等补写；仅元数据或解除关联变化只提交索引，失败保留上次成功绑定并提示重试。
- **外层变量下拉**：进入普通（未绑定）子图或编辑副本后，未被使用的外层变量不会画在子图画布上；侧栏紧凑的“选择外层变量”下拉（`#outer-variable`）列出当前作用域可见但非本作用域声明的外层变量，选中即复用既有“点选变量→点端口”连线模式（`selectVariable`），不直接改文档。根作用域与锁定视图隐藏该控件。
- **测试命令**：`node --test tests/js/layout.test.mjs tests/js/subgraph.test.mjs`；`$env:PYTHONPATH='src'; python -m unittest tests.test_app_static tests.test_app_e2e_subgraphs -v`；全量 `$env:PYTHONPATH='src'; python -m unittest discover -s tests -v`。
