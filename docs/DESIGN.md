# VariAI 设计规格

## 目的

给一张由算子组成的有向图，在没有任何张量数据的前提下，推导出每个变量的符号形状；再把这张图落成一份可读写、可校验的 v2 文档。

## 全局约束

- 变量只描述自己：名称、类型、形状。
- 算子只回答一个问题：输出应该是什么形状。
- 图只负责接线、排序和序列化。
- 文档只负责版本、错误定位与往返。
- 跨层的知识只通过接口传递，不共享内部状态。

## 核心四层与文档层

```text
shape      维度语言          ← 接缝：字符串表达式
  │
variable   值                ← 接缝：名字 / 类型 / 形状
  │
module     算子              ← 接缝：端口、字段 schema、op 名称
  │
graph      组合与序列化      ← 接缝：作用域树（JSON 片段）
  │
document   文档              ← 接缝：带版本的 JSON 文本 + 错误位置
```

---

## 第 1 层：shape

### 接口

```python
resolve_dim(dim: Dim, symbols: Mapping[str, int] | None = None) -> Dim
resolve_shape(shape: Shape, symbols: Mapping[str, int] | None = None) -> Shape
broadcast_shape(*shapes: Shape) -> Shape
```

`Dim = int | str`，`Shape = tuple[Dim, ...]`。

### 不变量

- 维度是非负整数，或只含整数、名字、`broadcast(...)`、`+ - * // %` 的表达式。
- 表达式经语法树求值，任何 Python 调用都会被拒绝。
- 同名符号在一次代入中取相同值。
- 加法项、乘法因子与 `broadcast(...)` 参数按同一稳定顺序折叠；等价写法得到同一个字符串。
- 同一受限维度表达式语法也用于参数 `dim` / `dims`：`dim` 值要求含至少一个符号并原样保存（≤500 字符、AST ≤200 节点，无调用/`**`/属性/索引，常量除零拒绝）；`dims` 每项是 `dim` 值或整数 `-1` 占位，`-1` 只在输入合法，schema 不施加 reshape 逻辑。总量守恒只在受限形状函数显式 `reshape(x, target_shape)` 里判定（目标中除单个 `-1` 外每项须证明为正；单个 `-1` 推断、整除须可证明，失败带位置）。

### 错误模式

| 情况 | 异常 |
| --- | --- |
| 维度不是 `int` 或 `str` | `TypeError` |
| 负维度、非法表达式、除以零、无法广播 | `ShapeError`（`ValueError` 子类） |
| 形状不是元组 | `TypeError` |

### 实现

AST 解析、常量折叠、系数约简（`N + N → 2 * N`、`(2 * N) // 2 → N`）、交换律归一（`N + M → M + N`）、广播约束生成。

---

## 第 2 层：variable

### 接口

```python
Variable(name, dtype, shape=(), pinned=False)
.resolve_shape(symbols=None) -> Shape
.set_shape(shape) -> None
.conflict() -> tuple[Shape, Shape] | None
.normalize_axis(axis) -> int
.to_dict() -> dict
.from_dict(data) -> Variable
```

### 不变量

- `name` 与 `dtype` 是标识符。
- `shape` 必须是合法形状，并在构造与写入时归一化。
- 同一个变量对象被多个算子共享；`set_shape` 原地更新，读者引用不变。
- `pinned` 变量把构造时的形状记进 `declared`；推导写形状不改声明，冲突只记录不抛出。

### 错误模式

非法名字 / 类型 / 形状 → `ShapeError` 或 `TypeError`；非整数 axis → `TypeError`；axis 越界 → `ValueError`（模块层会把它翻译成 `ShapeError`）。

### 实现

标识符校验、形状合法性检查、符号代入、冲突记录。

---

## 第 3 层：module

### 接口

```python
Module(inputs: tuple[Variable, ...], outputs: tuple[Variable, ...])
.infer() -> None                       # 抽象：只写输出形状，不读数据
.set_output(index: int, shape: Shape) -> None
.expression -> str
.to_dict() -> dict
.from_dict(data, variables) -> Module  # 按字段重建，不重放 __init__
registered() -> Mapping[str, type[Module]]
```

内置算子：`Add`、`Sub`、`Mul`、`Div`、`Concat`、`Split`。

### 不变量

- 端口是变量元组；输出互不重复；输出不能与任何输入是同一对象。
- 端口数量由类自己的构造决定，基类不预设；需要固定数量的类在构造或 `__post_init__` 里自检（`Concat` ≥2 进 1 出，`Split` 1 进 ≥1 出）。
- 类定义即登记：以 `name` ClassVar 或类名为键，重名在类定义时 `WireError`。
- dataclass 字段是唯一的序列化 schema；`inputs` / `outputs` 是基类字段，`axis` 这类配置由子类声明。
- 配置字段名不能是 `op`、`inputs`、`outputs`（线格式保留名），否则 `WireError`。
- `infer()` 只写输出形状，不读取、不写入任何数据。

### 错误模式

端口不是变量 / 端口列表不是元组 → `TypeError`；重复输出、输出覆盖输入、端口数不符、保留配置字段名、未知变量 → `WireError`；未知或缺失配置字段 → `UnknownField`；未登记的 op → `UnknownOp`；非整数 axis → `TypeMismatch`；未知/rank-0 形状上取轴、axis 越界、形状不兼容、dtype 不一致 → `ShapeError`。

### 实现

端口校验、形状规则（广播 / 拼接 / 等分）、表达式渲染、字段级 JSON 编解码、类定义登记表。

---

## 第 4 层：graph

### 接口

```python
Graph({name: Module | BaseGraph}, defer_inference=False)
.inputs / .outputs / .variables / .modules / .steps
.infer() -> None
.to_dict() -> dict
```

### 不变量

- 同名变量必须是同一个对象。
- 每个变量最多一个写者。
- 节点依赖关系无环。
- 子图私有变量不跨边界出现；边界变量只在拥有它的外层作用域里出现。
- 嵌套子图延迟推导，由父图统一触发。

### 错误模式

节点类型不对 → `TypeError`；同名不同对象 / 多写者 / 同节点读写同一变量 → `WireError`；环 → `CycleError`。

### 实现

接线校验、拓扑排序、边界变量识别、子图展开、作用域树序列化（`_scope`）。

---

## 第 5 层：document

### 接口

```python
Document.load(text: str) -> Document
.dump() -> str
.shapes() -> dict[str, Shape]
.graph / .solve
```

### 不变量

- 文档顶层固定 `version: 2`、可选的 `solve`，再加 `variables` / `modules`；其它版本与未知字段拒绝。
- 每个作用域只存自己的变量：嵌套作用域只写私有变量，跨边界的变量留在外层作用域。
- 组合模块插入或升级复用同一输出变量（`create:false`）时，若该变量随本次编辑变为子图私有变量且子图外仍有读者，则在 `bindings.<portId>` 以 `output-scope-split` 阻断，并列出变量、作用域与受影响读者路径，建议改在共同父作用域插入或改用独立变量；变量若仍作为输出边界对外可见（如在根作用域插入），即使有外层读者也照常允许。变量变为私有且无外部读者时，声明连同 `dtype`/`shape`/`description` 等元数据移入该层，外层不留同名副本。这只是插入/升级规划的保护，不改全局文档规则，也不会回头改写其他已有模型文件或清理已有声明。
- 声明了但未接线的变量按作用域保留，`dump` 重新发出。
- 同一作用域里，一个名字不能既是声明又被接线到另一个变量对象；这种冲突以 `variables.<name>` + `wire` 拒绝，绝不静默丢声明。
- 加载顺序：重建图 → 每个叶子模块推导一次 → 冲突检查；`solve` 打开时冲突转成方程、求解、再推导一次。
- 失败都是 `DocumentError`，`issues` 每项带 `path`、`code`、`message`。
- `dump` 按 key 排序，`load`/`dump` 往返字节稳定。
- 图输入没有写者，序列化的是它的当前形状：未声明的输入会落成 `shape: []`（标量声明），因为没人写它所以不会制造冲突。

### 错误模式

| 情况 | code |
| --- | --- |
| JSON 语法 / 顶层不是对象 / 字段类型 | `json`、`type` |
| 版本不是 2 | `version` |
| 未知字段 | `unknown-field` |
| 接线、重复声明与接线冲突、保留字段 | `wire` |
| 环 | `cycle` |
| 推导失败（含用户模块泄漏的 `ValueError`） | `shape` |
| 声明与推导不符 | `shape-conflict` |
| 方程无解 / 多解 / 超时 | `unsolved`、`ambiguous` |
| 没有 z3 | `solver-missing` |
| 未登记的 op | `unknown-op` |

### 实现

版本与信封校验、按作用域递归重建、错误路径拼接、冲突收集、可选求解、确定性排序输出。符号前提与证明后端：基础符号按正整数（≥1）假设、显式具体 0 轴合法（`N-1` 可为 0），派生不自动为正、分母可能为 0 不消去，独立符号不因异名判不等；比较经纯函数 `compare_dims`（无副作用、未知/不适用返回 `None`）与有预算、可缓存的 `prove_condition`（现有按需 Z3；SymPy 为可选依赖（离线 1.14.0 已验证可用，但不随基础包强制打入），缺库退回 `None` 与旧诊断）；未知保留原带位置错误、不选分支，单例不是证明，不承诺所有方程可解。`solve` 的形状冲突方程求解（无解/多解/超时 `unsolved`/`ambiguous`、无后端 `solver-missing`）与算子内条件证明是两类问题。

---

## 第 6 层：app（本地网页）

`vari_ai.app` 在五层之上加一个本地网页门面。它只调用公开接口，不新增模型语义：

```text
__main__   命令行入口：--host / --port / --import，把启动失败映射成退出码
server     AppState（内存文档 + 已受理的规范文本 + 形状表）+ http.server 处理器
catalog    Module 登记表 → 浏览器表单可用的算子字段目录
static/    index.html + 原生 ES 模块（app/doc/layout/paths）+ style.css，无构建
```

### 接口

```python
create_server(model_path: Path, host: str = "127.0.0.1", port: int = 0) -> HTTPServer
AppState(path: Path)                       # 读取文件；不存在则空文档
AppState.payload() -> dict                 # GET 与成功 PUT 共用的信封
AppState.replace(payload: object) -> dict  # 整份校验通过才替换内存状态
AppState.save() -> None                    # 规范文本原子写入
import_modules(names: list[str]) -> None   # 加载模型前 import 自定义模块
```

### HTTP 路由

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/api/model` | 当前文档与形状表：`{"ok": true, "doc": ..., "shapes": {...}, "scope_shapes": {作用域路径: {...}}, "errors": []}`；`shapes` 保持根作用域视图，`scope_shapes` 按 `""`、`block`、`block/deep` 给出各作用域可见变量的形状 |
| GET | `/api/ops` | 算子目录：内置算子与已登记自定义算子的字段 schema |
| PUT | `/api/model` | 校验整份 v2 文档并替换内存；失败 400，每条错误带 `path` / `code` / `message`，文件与旧状态不变 |
| POST | `/api/model/save` | 把内存里的规范文档写回文件；失败 500，文件不变 |
| GET | `/`、`/app.mjs`、`/style.css` 等 | `static/` 下的真实文件；目录与路径穿越一律 404 |

### 不变量

- 服务只绑定回环地址，没有鉴权；绑定其它地址在启动时就失败。
- 浏览器只持有服务端最后一次受理的文档，校验与形状推导永远在服务端。
- 每个响应都发 `Connection: close` 并主动关闭连接（`close_connection = True`）：服务是单线程的，空闲的 keep-alive 会挡住浏览器并行的模块与接口请求。
- 前端无构建、无 npm 依赖，`static/` 由 Python 标准库直接提供。
- `PUT` 不写文件；`POST /api/model/save` 不做校验，只把已受理的规范文本落盘。

## 接缝的归属

| 接缝 | 谁定义 | 谁使用 | 为什么放这里 |
| --- | --- | --- | --- |
| 维度表达式 | `shape` | `variable`、`module` | 只有形状语言关心语法树；上层只传字符串 |
| 端口规则 | `module` | `graph` | 图只需要知道读写关系，不需要知道算子细节 |
| 字段即 schema | `module`（dataclass 字段） | `document` | 谁拥有配置，谁负责编解码；反序列化不重放构造 |
| 自定义算子 | 类定义即登记（`registered()`） | `document` | 加载时按 `op` 查表，不从 JSON 动态导入代码 |
| 作用域树 | `graph._scope` | `document` | 变量归属由作用域决定，文档只负责外层包装 |
| 错误定位 | `document`（`DocumentError.issues`） | 调用方 | 只有文档知道 JSON 路径；下层只抛稳定错误码 |

## 重做顺序与验收

| 顺序 | 层 | 验收 | 状态 |
| --- | --- | --- | --- |
| 1 | `shape` | 单元测试覆盖折叠、约简、交换律归一、广播、非法输入 | 已完成 |
| 2 | `variable` | 单元测试覆盖校验、代入、原地更新、冲突记录、JSON | 已完成 |
| 3 | `module` | 单元测试覆盖六个算子、端口校验、字段 schema、保留字段、形状错误 | 已完成 |
| 4 | `graph` | 单元测试覆盖排序、边界、子图、作用域序列化、环检测 | 已完成 |
| 5 | `document` | 单元测试覆盖 v2 往返、嵌套作用域、未接线声明、错误定位、解方程 | 已完成 |
| 6 | `app` | 单元测试覆盖路由、目录、静态文件与启动失败；e2e 走真实 HTTP 保存并重启重载 | 已完成 |

每层验收标准：本层测试通过，且上层既有测试不回归。
