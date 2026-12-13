# VariAI

VariAI 是一个面向 AI 辅助建模的通用框架基础层。

当前只保留最小变量描述，Module 和 Graph 已移除，等待重新设计。

## 当前能力

- `Variable`：名称、dtype、符号化 shape
- 创建时强制校验名称、dtype 和 shape
- 创建后可修改 dtype/shape
- 序列化：`to_dict()` / `from_dict()`

## 示例

```python
from vari_ai import Variable

v = Variable("P", "float32", ("B", "N_o", 2))
v.shape = ("B", "N_o", 3)

data = v.to_dict()
restored = Variable.from_dict(data)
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
  _util.py      Mapping/序列校验
tests/
  test_variable.py
```

## 设计约定

- 只使用 Python 标准库。
- 不引入 `numpy`、`pydantic`、`networkx` 等运行时依赖。
- 测试使用 `unittest`。
- 后续 PyTorch/JAX/ONNX 只作为可选适配器。
