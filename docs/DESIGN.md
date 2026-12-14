# VariAI 设计规格

## 目的

给一张由算子组成的有向图，在没有任何张量数据的前提下，推导出每个变量的符号形状。

## 全局约束

- 变量只描述自己：名称、类型、形状。
- 算子只回答一个问题：输出应该是什么形状。
- 图只负责接线、排序和序列化。
- 跨层的知识只通过接口传递，不共享内部状态。

## 四层与接缝

```text
shape      维度语言          ← 接缝：字符串表达式
  │
variable   值                ← 接缝：名字 / 类型 / 形状
  │
module     算子              ← 接缝：端口与端口规则
  │
graph      组合与序列化      ← 接缝：JSON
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

### 错误模式

| 情况 | 异常 |
| --- | --- |
| 维度不是 `int` 或 `str` | `TypeError` |
| 负维度、非法表达式、除以零 | `ValueError` |
| 形状不是元组 | `TypeError` |
| 两轴长度既不相同也不含 `1` | `ValueError` |

### 实现

AST 解析、常量折叠、系数约简（`N + N → 2 * N`、`(2 * N) // 2 → N`）、广播约束生成。

---

## 第 2 层：variable

### 接口

```python
Variable(name, dtype, shape=())
.resolve_shape(symbols=None) -> Shape
.set_shape(shape, dtype=None) -> None
.normalize_axis(axis) -> int
.to_dict() -> dict
.from_dict(data) -> Variable
```

### 不变量

- `name` 与 `dtype` 是标识符。
- `shape` 必须是合法形状。
- 同一个变量对象被多个算子共享；`set_shape` 原地更新，读者引用不变。

### 错误模式

非法名字 / 类型 / 形状 → `ValueError` 或 `TypeError`；非整数 axis → `TypeError`；axis 越界 → `ValueError`。

### 实现

标识符校验、形状合法性检查、符号代入。

---

## 第 3 层：module

### 接口

```python
Module(inputs: tuple[Variable, ...], outputs: tuple[Variable, ...], axis=None)
.infer() -> None
.expression -> str
.to_dict() -> dict
.from_dict(data, variables, *, custom_modules=()) -> Module
shapes_of(ports) -> tuple[Shape, ...]
```

内置算子：`Add`、`Sub`、`Mul`、`Div`、`Concat`、`Split`。

### 不变量

- 端口是变量元组；输出互不重复；输出不能与任何输入是同一对象。
- 端口数量符合类上的 `ports`。
- 所有输入 dtype 相同。
- `infer()` 只写输出元数据，不读取任何数据。

### 错误模式

端口不是变量 → `TypeError`；重复输出 / 覆盖输入 / 端口数不符 / 形状不兼容 / dtype 不一致 → `ValueError`。

### 实现

端口校验、形状规则（广播 / 拼接 / 等分）、表达式渲染、JSON 编解码。

---

## 第 4 层：graph

### 接口

```python
Graph({name: Module | BaseGraph}, defer_inference=False)
.inputs / .outputs / .variables / .modules / .steps
.infer() -> None
.to_dict() -> dict
.from_dict(data, *, custom_modules=()) -> Graph
```

### 不变量

- 同名变量必须是同一个对象。
- 每个变量最多一个写者。
- 节点依赖关系无环。
- 子图私有变量不跨边界出现。
- 嵌套子图延迟推导，由父图统一触发。

### 错误模式

节点类型不对 → `TypeError`；同名不同对象 / 多写者 / 私有变量泄漏 / JSON 字段错误 → `ValueError`；环 → `CycleError`。

### 实现

接线校验、拓扑排序、边界变量识别、子图展开、JSON 编解码与作用域恢复。

---

## 接缝的归属

| 接缝 | 谁定义 | 谁使用 | 为什么放这里 |
| --- | --- | --- | --- |
| 维度表达式 | `shape` | `variable`、`module` | 只有形状语言关心语法树；上层只传字符串 |
| 端口规则 | `module` | `graph` | 图只需要知道读写关系，不需要知道算子细节 |
| JSON 结构 | 各层的 `to_dict` / `from_dict` | 上层 | 谁拥有数据，谁负责编码 |
| 自定义算子 | `custom_modules` 参数 | `graph` | 反序列化时显式注入，不从 JSON 里动态导入 |

## 重做顺序与验收

| 顺序 | 层 | 验收 | 状态 |
| --- | --- | --- | --- |
| 1 | `shape` | 单元测试覆盖折叠、约简、广播、非法输入 | 已完成 |
| 2 | `variable` | 单元测试覆盖校验、代入、原地更新、JSON | 已完成 |
| 3 | `module` | 单元测试覆盖六个算子、端口校验、JSON 往返 | 已完成 |
| 4 | `graph` | 单元测试覆盖排序、边界、子图、JSON 往返、环检测 | 已完成 |

每层验收标准：本层测试通过，且上层既有测试不回归。
