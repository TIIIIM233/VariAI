# VariAI

VariAI 是一个面向 AI 辅助建模的通用框架基础层。

当前阶段只做“变量 + 模块 + 图”的形状与类型契约，不接具体训练后端。

## 当前能力

- `Variable`：名称、dtype、符号化 shape；创建后可修改 dtype/shape
- 校验：名称/dtype 合法，shape 只能是非负整数或符号名
- 序列化：`to_dict()` / `from_dict()`
- `Module`：多输入/多输出契约、参数、持久状态；`execute()` 支持全输入前向、部分端口推断，并复用/原地回写端口 Variable
- `Module` 序列化：`to_dict()` / `from_dict()`，按注册名恢复模块类
- `Graph`：`nodes` 直接存模块实例，`edges` 存目标端口到源端口，支持多输入/多输出、部分边界端口反推、端口校验、拓扑排序、环检测、序列化，并按模块 `execute()` 执行

运算符层暂时移除，后续重写。

## 示例

```python
from vari_ai import Module, Variable


class Bias(Module):
    name = "bias"
    inputs = (Variable("x", "float32", ("B", 4)),)
    outputs = (Variable("y", "float32", ("B", 4)),)
    parameters = (Variable("bias", "float32", ()),)
    state = ()

    def infer(self, inputs):
        x = inputs[0]
        return {"y": Variable("y", x.dtype, x.shape)}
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
  graph.py      子模块图基础类
tests/
```

## 设计约定

- 参数和持久状态不单独建类型，直接使用 `Variable`。
- 变量出现在 `Module.parameters` 中就是参数。
- 变量出现在 `Module.state` 中就是持久状态。
- `Module.inputs` / `Module.outputs` 描述模块对外契约。
- 运算符将作为无参数、无状态的 `Module`，但当前暂不实现。

## 轻量原则

- 核心只使用 Python 标准库：`abc`、`dataclasses`、`typing`、`collections.abc`。
- 不引入 `numpy`、`pydantic`、`networkx` 等运行时依赖。
- 测试使用标准库 `unittest`，不依赖 `pytest`。
- 未来的 PyTorch/JAX/ONNX 支持作为可选适配器，不进入核心包。
- 数据结构保持小而明确，优先 `dataclass` 和 `ABC`，不做重型封装。
