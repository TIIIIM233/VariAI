# VariAI

VariAI 是一个面向 AI 辅助建模的通用框架基础层。

当前阶段只做“变量 + 模块 + 运算符”的形状与类型契约，不接具体训练后端。

## 当前能力

- `Variable`：名称、dtype、符号化 shape
- `Module`：输入变量、输出变量、可选参数和持久状态
- `Operator`：无参数、无持久状态的 Module 子类
- 形状推断与 dtype 推断
- 基础运算符：`Add`、`Sub`、`Mul`、`Div`、`MatMul`、`Transpose`、`Concat`、`Relu`

## 示例

```python
from vari_ai import Add, Variable

a = Variable("a", "float32", ("B", 4))
b = Variable("b", "float32", ("B", 4))
c = Add()(a, b, output="c")

print(c)
# Variable(name='c', dtype='float32', shape=('B', 4))
```

## 安装与测试

```bash
python -m pip install -e .
python -m unittest discover -s tests -v
```

## 目录

```text
src/vari_ai/
  variable.py   变量
  module.py     模块基类
  operators.py  无参数无状态运算符
  dtype.py      输出 dtype 推断
tests/
```

## 设计约定

- 参数和持久状态不单独建类型，直接使用 `Variable`。
- 变量出现在 `Module.parameters` 中就是参数。
- 变量出现在 `Module.state` 中就是持久状态。
- `Operator.parameters` 和 `Operator.state` 恒为空。

## 轻量原则

- 核心只使用 Python 标准库：`abc`、`dataclasses`、`typing`、`collections.abc`。
- 不引入 `numpy`、`pydantic`、`networkx` 等运行时依赖。
- 测试使用标准库 `unittest`，不依赖 `pytest`。
- 未来的 PyTorch/JAX/ONNX 支持作为可选适配器，不进入核心包。
- 数据结构保持小而明确，优先 `dataclass` 和 `ABC`，不做重型封装。
