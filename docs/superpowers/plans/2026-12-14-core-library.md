# 核心库与文档（v2）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 重建 VariAI 的核心四层与文档层：形状推导、变量、模块、图，加上 v2 JSON 读写、错误定位与可选解方程；`python -m unittest` 全绿，文档往返无损。

**Architecture:** 自底向上四层——`shape` 只认字符串表达式；`variable` 是身份共享的值；`module` 是自带字段的原子算子，类定义即登记；`graph` 只接线与排序。`document` 把「模型文件」包成对象，负责版本、错误路径与 `solve` 开关；`solver` 懒加载 z3，解不动就报错。

**Tech Stack:** Python ≥3.11；核心零第三方依赖；`z3-solver>=5.5` 仅作 optional extra；`unittest`。

**Spec:** `docs/superpowers/specs/2026-12-14-architecture-design.md`、`docs/superpowers/specs/2026-12-14-module-interface-design.md`、`docs/REQUIREMENTS.md`

## Global Constraints

- Python ≥ 3.11；核心只 import 标准库；唯一的第三方依赖是 extra `solver = ["z3-solver>=5.5"]`。
- 维度是非负整数，或只含名字、`broadcast(...)`、`+ - * // %` 的表达式；任何 Python 调用一律拒绝。
- 变量是身份：`@dataclass(eq=False)`，只有 `is` 有意义。
- 形状是可选声明：构造时给 `shape` 即固定（`pinned=True`），推导不得覆盖。
- 文档 `version` 固定为 2；未知字段报 `unknown-field`；旧版本直接拒绝。
- 错误对象必须能给出 `path`（点号进对象、`[i]` 进数组）。
- 测试命令（Windows）：`$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_x.py" -v`。
- 提交信息用 `feat:` / `test:` / `fix:` 前缀，一个任务一次提交。

## Review Focus

1. **空文档**（只有 `variables`、没有 `modules`）→ 加载成功，`shapes()` 只含声明过形状的变量，`dump()` 原样回来。
2. **环**（a 读 b、b 读 a）→ 抛 `CycleError`，不是死循环或 RecursionError。
3. **子图内变量与父图同名** → 允许（私有），不得误报「同名不同对象」。
4. **非法输入文件**（坏 JSON、顶层是数组、缺 `version`）→ `DocumentError` 带 `path`，不抛裸 traceback。
5. **超长 / 深层表达式**（>512 字符或 500 层括号）→ `ShapeError`，不递归爆栈。

---

## Task 1: 包骨架与错误类型

**Files:**
- Create: `src/vari_ai/__init__.py`、`src/vari_ai/errors.py`
- Test: `tests/test_errors.py`

**Interfaces:**
- Produces: `VariError` 基类（`code: str`、`message`）；子类 `ShapeError`(`shape`)、`ShapeConflict`(`shape-conflict`)、`WireError`(`wire`)、`TypeMismatch`(`type`)、`UnknownField`(`unknown-field`)、`UnknownOp`(`unknown-op`)、`Unsolved`(`unsolved`)、`Ambiguous`(`ambiguous`)、`SolverMissing`(`solver-missing`)、`CycleError`(`cycle`)。

- [ ] **Step 1: 写失败的测试**

```python
import unittest
from vari_ai.errors import ShapeConflict, TypeMismatch, UnknownField, VariError

class ErrorTests(unittest.TestCase):
    def test_codes_and_types(self):
        self.assertEqual(ShapeConflict("x").code, "shape-conflict")
        self.assertEqual(UnknownField("k").code, "unknown-field")
        self.assertEqual(TypeMismatch("kernel 必须是整数").code, "type")
        self.assertIsInstance(ShapeConflict("x"), ValueError)
        self.assertIsInstance(ShapeConflict("x"), VariError)
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_errors.py" -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'vari_ai'`

- [ ] **Step 3: 实现**

`errors.py`：`VariError(Exception)` 带类属性 `code: str = "error"` 与 `__init__(self, message: str)`；各子类只需写 `code`，需要时同时继承 `ValueError`（`ShapeError`、`ShapeConflict`、`WireError`、`UnknownField`、`UnknownOp`、`CycleError`）或 `RuntimeError`（`SolverMissing`）。`__init__.py` 暂时留空，只放 `from .errors import ...`。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (1 test)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/__init__.py src/vari_ai/errors.py tests/test_errors.py
git commit -m "feat: add error types with stable codes"
```

---

## Task 2: 维度解析与折叠（shape）

**Files:**
- Create: `src/vari_ai/shape.py`
- Test: `tests/test_shape.py`

**Interfaces:**
- Produces: `Dim = int | str`；`Shape = tuple[Dim, ...]`；`resolve_dim(dim: Dim, symbols: Mapping[str, int] | None = None) -> Dim`；`resolve_shape(shape: Shape, symbols=None) -> Shape`。
- Consumes: `ShapeError`（Task 1）。

- [ ] **Step 1: 写失败的测试**

```python
import unittest
from vari_ai.shape import resolve_dim, resolve_shape
from vari_ai.errors import ShapeError

class ResolveTests(unittest.TestCase):
    def test_fold_and_cancel(self):
        self.assertEqual(resolve_dim("N + N"), "2 * N")
        self.assertEqual(resolve_dim("(2 * N) // 2"), "N")

    def test_substitute(self):
        self.assertEqual(resolve_shape(("B", "2 * N"), {"N": 3}), ("B", 6))
        self.assertEqual(resolve_dim("(H + 2 * P - K) // S + 1",
                                     {"H": 9, "P": 1, "K": 3, "S": 2}), 5)

    def test_rejects_python_and_junk(self):
        for bad in ["__import__('os')", "open('x')", "bad name", "N + ", "1 / 2", "-1", "(N"]:
            with self.subTest(bad=bad), self.assertRaises(ShapeError):
                resolve_dim(bad)
        with self.assertRaises(TypeError):
            resolve_shape([2, 3])
        for deep in ["(" * 500 + "N" + ")" * 500, "N" * 600]:
            with self.subTest(deep=deep[:8]), self.assertRaises(ShapeError):
                resolve_dim(deep)
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_shape.py" -v`
Expected: FAIL — `ImportError: cannot import name 'resolve_dim'`

- [ ] **Step 3: 实现**

`shape.py`：用 `ast.parse(..., mode="eval")`；分派表只认 `Name`、`Constant(int)`、`UnaryOp(USub)`、`BinOp(Add/Sub/Mult/FloorDiv/Mod)`、`Call(broadcast)`；其余节点一律 `ShapeError`。折叠时：常量与常量直接算，`N + N` 走系数合并成 `2 * N`，`(k * N) // k` 直接返回 `N`；除零与负数报 `ShapeError`；`resolve_dim` 对非 `int`/`str` 报 `TypeError`，`resolve_shape` 对非元组报 `TypeError`。表达式长度 > 512 或含 `#` 直接 `ShapeError`。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (3 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/shape.py tests/test_shape.py
git commit -m "feat: parse and fold symbolic dimensions"
```

---

## Task 3: 广播（shape）

**Files:**
- Modify: `src/vari_ai/shape.py`
- Test: `tests/test_shape.py`（追加类）

**Interfaces:**
- Produces: `broadcast_shape(*shapes: Shape) -> Shape`。

- [ ] **Step 1: 写失败的测试**

```python
from vari_ai.shape import broadcast_shape

class BroadcastTests(unittest.TestCase):
    def test_aligns_trailing_axes(self):
        self.assertEqual(broadcast_shape((2, 1), (3,)), (2, 3))
        self.assertEqual(broadcast_shape(("B", 1), (3,)), ("B", 3))

    def test_zero_is_a_real_extent(self):
        self.assertEqual(broadcast_shape((0, 1), (1,)), (0,))

    def test_symbolic_axes_become_a_constraint(self):
        self.assertEqual(broadcast_shape(("B",), ("M",)), ("broadcast(B, M)",))

    def test_incompatible_lengths_raise(self):
        for a, b in [((2,), (3,)), ((2, 3), (2,)), ((2,), (2, 3))]:
            with self.subTest(a=a, b=b), self.assertRaises(ShapeError):
                broadcast_shape(a, b)
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_shape.py" -v`
Expected: FAIL — `ImportError: cannot import name 'broadcast_shape'`

- [ ] **Step 3: 实现**

`broadcast_shape` 用 `zip_longest(..., fillvalue=1)` 反转后逐轴合并；单轴合并内部函数 `_broadcast_dim`：去掉 `1` 后去重——空 → `1`；一个 → 它；多个且含两个以上具体整数 → `ShapeError`；否则返回 `"broadcast(a, b)"`。同时让 `resolve_dim("broadcast(B, M)")` 保留该表达式（`Call` 分支两个以上参数、无关键字、参数都折叠成功时，调用同一个 `_broadcast_dim`）。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (7 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/shape.py tests/test_shape.py
git commit -m "feat: broadcast shapes and keep unresolved axes as constraints"
```

---

## Task 4: 变量与固定形状（variable）

**Files:**
- Create: `src/vari_ai/variable.py`
- Test: `tests/test_variable.py`

**Interfaces:**
- Produces: `Variable(name: str, dtype: str, shape: Shape = (), pinned: bool = False)`；属性 `shape`（当前值）、`pinned`、`declared: Shape | None`（声明值）；方法 `resolve_shape(symbols=None) -> Shape`、`set_shape(shape: Shape) -> None`、`conflict() -> tuple[Shape, Shape] | None`、`normalize_axis(axis: int | None) -> int`、`to_dict() -> dict`、`from_dict(data) -> Variable`。
- Consumes: `shape.resolve_shape`（Task 2）、`ShapeConflict`/`ShapeError`（Task 1）。

- [ ] **Step 1: 写失败的测试**

```python
import unittest
from vari_ai.variable import Variable
from vari_ai.errors import ShapeConflict, ShapeError

class VariableTests(unittest.TestCase):
    def test_identity_not_equality(self):
        self.assertIsNot(Variable("x", "float32"), Variable("x", "float32"))

    def test_pinned_shape_is_recorded_as_declaration(self):
        v = Variable("y", "float32", ("B", 3), pinned=True)
        self.assertTrue(v.pinned)
        self.assertEqual(v.declared, ("B", 3))
        self.assertFalse(Variable("z", "float32").pinned)

    def test_conflicting_shape_is_reported_not_raised(self):
        v = Variable("y", "float32", ("B", 3), pinned=True)
        v.set_shape(("B", 4))
        self.assertEqual(v.conflict(), (("B", 4), ("B", 3)))
        v.set_shape(("B", 3))
        self.assertIsNone(v.conflict())

    def test_axis_and_json(self):
        v = Variable("x", "float32", (2, 3, 4))
        self.assertEqual((v.normalize_axis(None), v.normalize_axis(-1)), (0, 2))
        with self.assertRaises(ValueError):
            v.normalize_axis(3)
        self.assertEqual(Variable("a", "float32").to_dict(), {"dtype": "float32"})
        self.assertTrue(Variable.from_dict({"dtype": "float32", "shape": ["B", 3]}).pinned)
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_variable.py" -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'vari_ai.variable'`

- [ ] **Step 3: 实现**

`@dataclass(slots=True, eq=False)`；`__post_init__` 校验 name/dtype 是标识符（`str.isidentifier()`，否则 `ShapeError`）、用 `resolve_shape` 规范化 `shape`，`declared` 用 `field(default=None, init=False)` 并在 `pinned` 时记下规范化后的 `shape`。`set_shape` 只写 `shape`；`conflict()` 在 `declared` 存在且 `shape != declared` 时返回 `(shape, declared)`，否则 `None`——冲突记录而不抛，交给上层决定是报错还是拿去解方程。`normalize_axis`：`None`→0，非 `int`→`TypeError`，越界→`ValueError`。`to_dict` 只在 `pinned` 时输出 `shape`（list）；`from_dict` 见到 `shape` 就 `pinned=True`，只认 `dtype`/`shape` 两个键。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (4 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/variable.py tests/test_variable.py
git commit -m "feat: variables hold identity and pinned shapes"
```

---

## Task 5: 模块基类与登记表（module）

**Files:**
- Create: `src/vari_ai/module.py`
- Modify: `src/vari_ai/errors.py`（补 `DocumentError`，供 Task 10 用）
- Test: `tests/test_module.py`

**Interfaces:**
- Produces: `Module`（dataclass 基类，字段 `inputs: tuple[Variable, ...]`、`outputs: tuple[Variable, ...]`；`ClassVar name: str | None`）；抽象 `infer() -> None`；`set_output(index: int, shape: Shape) -> None`；`expression -> str`；`to_dict() -> dict[str, object]`；类方法 `from_dict(data, variables) -> Module`；模块级 `registered() -> Mapping[str, type[Module]]`。
- Consumes: `Variable`（Task 4）、`WireError`/`UnknownOp`/`UnknownField`/`ShapeConflict`（Task 1）。

- [ ] **Step 1: 写失败的测试**

```python
import unittest
from vari_ai.module import Module, registered
from vari_ai.variable import Variable
from vari_ai.errors import UnknownField, WireError

class ModuleBaseTests(unittest.TestCase):
    def test_base_is_abstract(self):
        with self.assertRaises(TypeError):
            Module((Variable("x", "float32"),), (Variable("y", "float32"),))

    def test_class_definition_registers(self):
        class RowSum(Module):
            def infer(self):
                self.set_output(0, ())
        self.assertIs(registered()["RowSum"], RowSum)

    def test_ports_are_structural_only(self):
        class Triple(Module):
            def infer(self):
                pass
        x, y, z, out = (Variable(n, "float32") for n in "xyz o".split())
        Triple((x, y, z), (out,))
        with self.assertRaises(WireError):
            Triple((x,), (out, out))          # 输出重复
        with self.assertRaises(WireError):
            Triple((x,), (x,))                # 输出就是输入

    def test_fields_are_the_schema(self):
        from dataclasses import dataclass
        @dataclass
        class Conv(Module):
            kernel: int = 3
            def infer(self):
                self.set_output(0, ())
        x, w, y = (Variable(n, "float32") for n in ("x", "w", "y"))
        node = Conv((x, w), (y,), 5)
        self.assertEqual(node.to_dict(), {"op": "Conv", "inputs": ["x", "w"],
                                          "outputs": ["y"], "kernel": 5})
        rebuilt = Conv.from_dict(node.to_dict(), {"x": x, "w": w, "y": y})
        self.assertEqual((rebuilt.inputs, rebuilt.outputs, rebuilt.kernel), (node.inputs, node.outputs, 5))
        with self.assertRaises(UnknownField):
            Conv.from_dict({"op": "Conv", "inputs": [], "outputs": [], "bogus": 1}, {})
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_module.py" -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'vari_ai.module'`

- [ ] **Step 3: 实现**

`Module` 用 `@dataclass`（不 frozen、不 slots），`name: ClassVar[str | None] = None`。`__init_subclass__` 通过 MRO 检查子类是否有具体 `infer`，有则把 `name or cls.__name__` 登记进模块级字典（重名直接 `WireError`）。`__post_init__` 只做结构校验：端口是元组、元素都是 `Variable`、输出互不重复、输出不与输入同一对象（用 `is`）。`set_output` 调 `self.outputs[index].set_shape(shape)`。`to_dict` 输出 `{"op": key, "inputs": [名], "outputs": [名], **配置字段}`；配置字段由同一个私有 helper 从 `dataclasses.fields(cls)` 去掉 `inputs`/`outputs` 得到。`from_dict` 按 key 在 `registered()` 里找类（找不到 `UnknownOp`），未知字段与缺失必填字段报 `UnknownField`，有默认值的字段可以省略，然后**用 `cls.__new__(cls)` + `object.__setattr__` 逐字段重建 + 调 `__post_init__`**，不经过 `__init__`。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (4 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/module.py src/vari_ai/errors.py tests/test_module.py
git commit -m "feat: modules are dataclass-backed operators with free constructors"
```

---

## Task 6: 内置四则（module）

**Files:**
- Modify: `src/vari_ai/module.py`
- Test: `tests/test_module.py`（追加类）

**Interfaces:**
- Produces: `Add`、`Sub`、`Mul`、`Div`，构造 `Add(left, right, output)`；`name` 分别为 `add`/`sub`/`mul`/`div`；类属性 `symbol`。

- [ ] **Step 1: 写失败的测试**

```python
from vari_ai.module import Add, Div

class ArithmeticTests(unittest.TestCase):
    def test_infers_broadcast_shape(self):
        x = Variable("x", "float32", ("B", 1))
        a = Variable("a", "float32", (3,))
        y = Variable("y", "float32")
        node = Add(x, a, y)
        node.infer()
        self.assertEqual(y.shape, ("B", 3))
        self.assertEqual(node.expression, "y = x + a")
        self.assertEqual(node.to_dict()["op"], "add")

    def test_pinned_output_records_conflict(self):
        x = Variable("x", "float32", (2, 3))
        y = Variable("y", "float32", (2, 1))
        r = Variable("r", "float32", (), pinned=True)
        Add(x, y, r).infer()
        self.assertEqual(r.conflict(), ((2, 3), ()))

    def test_dtypes_must_match_for_elementwise(self):
        with self.assertRaises(WireError):
            Div(Variable("a", "float32"), Variable("b", "int32"), Variable("c", "float32"))
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_module.py" -v`
Expected: FAIL — `ImportError: cannot import name 'Add'`

- [ ] **Step 3: 实现**

四个类各写 `__init__(self, left, right, output)` 调 `super().__init__((left, right), (output,))`；校验放在 `__post_init__`（**恢复不走 `__init__`，只有 `__post_init__` 一定跑**）：必须 2 进 1 出、所有端口 `dtype` 相同，否则 `WireError`。`infer` 里 `self.set_output(0, broadcast_shape(*[v.resolve_shape() for v in self.inputs]))`。`expression` 在 `symbol` 非空时渲染 `f"{out} = {left} {symbol} {right}"`（多输出时用 `", ".join`）。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (7 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/module.py tests/test_module.py
git commit -m "feat: add elementwise operators with broadcast inference"
```

---

## Task 7: 拼接与等分（module）

**Files:**
- Modify: `src/vari_ai/module.py`
- Test: `tests/test_module.py`（追加类）

**Interfaces:**
- Produces: `Concat(inputs, output, axis=None)`、`Split(source, outputs, axis=None)`；`axis` 是它们自己的 dataclass 字段，参与 JSON。

- [ ] **Step 1: 写失败的测试**

```python
from vari_ai.module import Concat, Split
from vari_ai.errors import TypeMismatch

class AxisModuleTests(unittest.TestCase):
    def test_concat_adds_lengths_and_keeps_json(self):
        x = Variable("x", "float32", ("B", "N"))
        y = Variable("y", "float32", ("B", "M"))
        z = Variable("z", "float32")
        node = Concat((x, y), z, axis=1)
        node.infer()
        self.assertEqual(z.shape, ("B", "N + M"))
        self.assertEqual(node.to_dict()["axis"], 1)
        self.assertEqual(node.to_dict()["op"], "concat")

    def test_split_divides_evenly(self):
        s = Variable("s", "float32", (2, 6))
        a, b, c = (Variable(n, "float32") for n in "abc")
        node = Split(s, (a, b, c), axis=1)
        node.infer()
        self.assertEqual([v.shape for v in (a, b, c)], [(2, 2)] * 3)

    def test_split_rejects_odd_and_mismatched_axis(self):
        s = Variable("s", "float32", (2, 7))
        a, b = (Variable(n, "float32") for n in "ab")
        with self.assertRaises(ShapeError):
            Split(s, (a, b), axis=1).infer()
        with self.assertRaises(ShapeError):
            Concat((Variable("p", "float32", (2, 3)),), Variable("q", "float32"), axis=1).infer()

    def test_axis_must_be_an_integer(self):
        s = Variable("s", "float32", (2, 6))
        a, b = (Variable(n, "float32") for n in "ab")
        with self.assertRaises(TypeMismatch):
            Split(s, (a, b), axis="x")
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_module.py" -v`
Expected: FAIL — `ImportError: cannot import name 'Concat'`

- [ ] **Step 3: 实现**

`Concat`：`__init__(inputs, output, axis=None)` 调 `super().__init__(inputs, (output,), axis)`；`infer` 用第一个输入 `normalize_axis(axis)`，其余输入除该轴外逐轴相等（否则 `ShapeError`），该轴长度用 `resolve_dim(f"({a}) + ({b})")` 累加。`Split`：`__init__(source, outputs, axis=None)`；`infer` 对每个输出写 `(*shape[:axis], width, *shape[axis + 1:])`，`width` 在具体整数时用 `divmod`（除不尽 → `ShapeError`），符号时写 `resolve_dim(f"({size}) // {len(outputs)}")`。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (11 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/module.py tests/test_module.py
git commit -m "feat: add concat and split with axis as a field"
```

---

## Task 8: 图的接线与排序（graph）

**Files:**
- Create: `src/vari_ai/graph.py`
- Test: `tests/test_graph.py`

**Interfaces:**
- Produces: `BaseGraph`（抽象 `build()`、`__init__(*args, defer_inference=False, **kwargs)`、`modules`/`variables`/`inputs`/`outputs`/`steps`、`infer()`、`to_dict()`）；`Graph`（`build(modules)` 直接返回字典）。
- Consumes: `Module`、`Variable`、`WireError`、`CycleError`、`ShapeConflict`。

- [ ] **Step 1: 写失败的测试**

```python
import unittest
from vari_ai.graph import Graph
from vari_ai.module import Add, Mul
from vari_ai.variable import Variable
from vari_ai.errors import CycleError, WireError

class GraphTests(unittest.TestCase):
    def test_orders_steps_by_reads(self):
        x = Variable("x", "float32", ("B", "N"))
        a = Variable("a", "float32")
        temp, y = Variable("temp", "float32"), Variable("y", "float32")
        g = Graph({"sum": Add(x, a, temp), "product": Mul(temp, a, y)})
        self.assertEqual([m.expression for m in g.steps], ["temp = x + a", "y = temp * a"])
        self.assertEqual(tuple(g.inputs), ("x", "a"))
        self.assertEqual(tuple(g.outputs), ("y",))
        self.assertEqual(y.shape, ("B", "N"))

    def test_rejects_name_clashes_and_double_writers(self):
        x = Variable("x", "float32", (2,))
        twin = Variable("x", "float32", (2,))
        y, z = Variable("y", "float32"), Variable("z", "float32")
        with self.assertRaises(WireError):
            Graph({"a": Add(x, x, y), "b": Add(twin, twin, z)})
        with self.assertRaises(WireError):
            Graph({"a": Add(x, x, y), "b": Add(y, y, z)})

    def test_cycle_is_reported(self):
        x, y = Variable("x", "float32", (2,)), Variable("y", "float32", (2,))
        with self.assertRaises(CycleError):
            Graph({"a": Add(y, y, x), "b": Add(x, x, y)})
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_graph.py" -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'vari_ai.graph'`

- [ ] **Step 3: 实现**

`BaseGraph.__init__`：调 `build(*args, **kwargs)` 拿节点字典；`_wire` 一遍完成——名字是标识符、节点是 `Module`/`BaseGraph`、同名变量必须同一对象（`setdefault(...) is var`，否则 `WireError`）、每个变量最多一个写者（否则 `WireError`）；用 `TopologicalSorter` 排出 `modules`，`graphlib.CycleError` 转成 `CycleError`；`steps` 展平子图；`inputs` = 无写者，`outputs` = 无读者；非 `defer_inference` 时立刻 `infer()`。`infer()` 按 `steps` 顺序调每个模块的 `infer()`。`to_dict()` 存本层变量：**无写者的输入变量与 `pinned` 的变量写 `shape`**（它们是声明），其余只写 `dtype`；节点递归（子图）或 `module.to_dict()`。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (3 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/graph.py tests/test_graph.py
git commit -m "feat: wire graphs by shared variables and single writers"
```

---

## Task 9: 子图与边界（graph）

**Files:**
- Modify: `src/vari_ai/graph.py`
- Test: `tests/test_graph.py`（追加类）

**Interfaces:**
- Produces: 子图作为节点时的边界行为；`defer_inference=True` 时不立即推导。

- [ ] **Step 1: 写失败的测试**

```python
from vari_ai.graph import BaseGraph
from vari_ai.module import Module

class BlockRowSum(Module):
    def infer(self):
        (x,) = self.inputs
        self.set_output(0, x.shape[:1])

class Block(BaseGraph):
    def build(self, x, y):
        sums = Variable("sums", x.dtype)
        return {"reduce": BlockRowSum((x,), (sums,)), "square": Mul(sums, sums, y)}

class SubgraphTests(unittest.TestCase):
    def test_boundary_and_private_variables(self):
        x = Variable("x", "float32", ("B", "N"))
        a, b, out = (Variable(n, "float32") for n in ("a", "b", "out"))
        g = Graph({"one": Block(x, a), "two": Block(x, b), "sum": Add(a, b, out)})
        self.assertEqual(out.shape, ("B",))
        self.assertEqual(tuple(g.variables), ("x", "a", "b", "out"))
        one, two = g.modules["one"], g.modules["two"]
        self.assertEqual(one.variables["sums"].name, "sums")
        self.assertIsNot(one.variables["sums"], two.variables["sums"])  # 同名不同对象，允许

    def test_defer_inference(self):
        x = Variable("x", "float32", ("B", "N"))
        y = Variable("y", "float32")
        block = Block(x, y, defer_inference=True)
        self.assertEqual(y.shape, ())       # 还没推导
        block.infer()
        self.assertEqual(y.shape, ("B",))
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_graph.py" -v`
Expected: FAIL — `AttributeError: 'Block' object has no attribute ...` 或边界断言不符

- [ ] **Step 3: 实现**

子图节点在 `_wire` 里用它自己的 `inputs`/`outputs` 参与接线（`BaseGraph` 分支）；子图的私有变量不进入父图的 `variables`（父图只登记边界变量）；`defer_inference` 为真时跳过 `infer()`，由父图 `infer()` 的 `steps` 统一触发。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (5 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/graph.py tests/test_graph.py
git commit -m "feat: nest graphs with private variables and deferred inference"
```

---

## Task 10: 文档读写与错误路径（document）

**Files:**
- Create: `src/vari_ai/document.py`
- Modify: `src/vari_ai/errors.py`（补 `DocumentError`，`code="document"`，携带 `issues: list[dict[str, str]]`）
- Test: `tests/test_document.py`

**Interfaces:**
- Produces: `Document(graph: Graph, solve: bool = False)`；`Document.load(text: str) -> Document`；`document.dump() -> str`；`document.shapes() -> dict[str, Shape]`；`DocumentError.issues` 每项 `{"path", "code", "message"}`。
- Consumes: `Graph`（Task 8/9）、`Module.from_dict`（Task 5）、全部错误类型。

- [ ] **Step 1: 写失败的测试**

```python
import json, unittest
from vari_ai.document import Document
from vari_ai.errors import DocumentError

MODEL = {"version": 2, "variables": {"x": {"dtype": "float32", "shape": ["B", "N"]},
                                        "a": {"dtype": "float32"},
                                        "y": {"dtype": "float32", "shape": ["B", "N"]}},
         "modules": {"copy": {"op": "add", "inputs": ["x", "a"], "outputs": ["y"]}}}

class DocumentTests(unittest.TestCase):
    def test_roundtrip_and_shapes(self):
        doc = Document.load(json.dumps(MODEL))
        self.assertEqual(doc.shapes()["y"], ("B", "N"))
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_errors_carry_paths(self):
        cases = [
            ({"version": 1, "variables": {}, "modules": {}}, "version", "version"),
            ({"version": 2, "variables": {}, "modules": {}, "bogus": 1}, "bogus", "unknown-field"),
            ({"version": 2, "variables": {}, "modules": {"m": {"op": "nope", "inputs": [], "outputs": []}}},
             "modules.m", "unknown-op"),
        ]
        for payload, path, code in cases:
            with self.subTest(code=code), self.assertRaises(DocumentError) as ctx:
                Document.load(json.dumps(payload, ensure_ascii=False))
            self.assertEqual(ctx.exception.issues[0]["path"], path)
            self.assertEqual(ctx.exception.issues[0]["code"], code)

    def test_bad_json_is_a_document_error(self):
        for text in ("not json", "[1, 2]"):
            with self.subTest(text=text), self.assertRaises(DocumentError) as ctx:
                Document.load(text)
            self.assertEqual(ctx.exception.issues[0]["code"], "json")

    def test_empty_document_roundtrips(self):
        doc = Document.load('{"version": 2, "variables": {}, "modules": {}}')
        self.assertEqual(doc.shapes(), {})
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_shape_conflict_is_located(self):
        payload = {"version": 2,
                   "variables": {"x": {"dtype": "float32", "shape": [2, 3]},
                                 "a": {"dtype": "float32"},
                                 "z": {"dtype": "float32", "shape": [4, 3]}},
                   "modules": {"m": {"op": "mul", "inputs": ["x", "a"], "outputs": ["z"]}}}
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.z")
        self.assertEqual(ctx.exception.issues[0]["code"], "shape-conflict")
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_document.py" -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'vari_ai.document'`

- [ ] **Step 3: 实现**

`load`：`json.loads`（失败或顶层不是对象 → issue `path=""`, `code="json"`）→ 键集合 ⊆ `{version, variables, modules, solve}`（多余键 → `path=<键>`, `code="unknown-field"`）→ `version` 必须等于 2（否则 `path="version"`, `code="version"`）→ 递归建图：每层先建 `variables`，用 `ChainMap` 与父层合并供该层模块解析端口名；模块节点用 `Module.from_dict`，子图节点递归并用 `defer_inference=True` 构建；最外层 `infer()` 一次。每层把当前路径（`modules.<name>`、`variables.<name>.shape[i]`）附到 `UnknownOp`/`UnknownField`/`WireError`/`CycleError`/`TypeMismatch` 的 issue 上。**推断完成后**遍历变量收集 `variable.conflict()`：有冲突且 `solve` 为假 → `path="variables.<名>"`, `code="shape-conflict"`，消息里写清「推出来」与「你固定的」两个形状。`dump`：`json.dumps(..., ensure_ascii=False, indent=2)`，变量与模块按键排序，保证二次往返字节一致。`shapes()` 从 `graph.variables` 收集有形状的变量，名称逐个读自变量的 `name`。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2。Expected: PASS (5 tests)

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/document.py src/vari_ai/errors.py tests/test_document.py
git commit -m "feat: load and dump v2 documents with located errors"
```

---

## Task 11: 可选解方程（solver）

**Files:**
- Create: `src/vari_ai/solver.py`
- Modify: `src/vari_ai/document.py`、`pyproject.toml`（加 optional extra）
- Test: `tests/test_solver.py`、`tests/test_document.py`（追加一个集成用例）

**Interfaces:**
- Produces: `SOLVER_AVAILABLE: bool`；`solve(equations: Sequence[str], limit_seconds: float = 2.0) -> dict[str, int]`；方程写作 `"<表达式> = <表达式>"`，表达式用维度语言。
- Consumes: `Unsolved`/`Ambiguous`/`SolverMissing`（Task 1）、`Document`（Task 10）、`variable.conflict()`（Task 4）。

- [ ] **Step 1: 写失败的测试**

```python
import json, unittest
from unittest import mock
from vari_ai import solver
from vari_ai.document import Document
from vari_ai.errors import Ambiguous, SolverMissing, Unsolved

@unittest.skipUnless(solver.SOLVER_AVAILABLE, "需要 pip install vari_ai[solver]")
class SolveTests(unittest.TestCase):
    def test_unique_solution(self):
        self.assertEqual(solver.solve(["2 * N = 6", "M = N + 1"]), {"M": 4, "N": 3})

    def test_unsatisfiable(self):
        with self.assertRaises(Unsolved):
            solver.solve(["N = 3", "N = 4"])

    def test_underdetermined(self):
        with self.assertRaises(Ambiguous):
            solver.solve(["N + M = 10"])

class MissingDepTests(unittest.TestCase):
    def test_missing_z3_is_reported(self):
        with mock.patch.object(solver, "_load_z3", side_effect=ImportError):
            with self.assertRaises(SolverMissing):
                solver.solve(["N = 3"])

@unittest.skipUnless(solver.SOLVER_AVAILABLE, "需要 pip install vari_ai[solver]")
class DocumentSolveTests(unittest.TestCase):
    def test_conflict_becomes_an_equation(self):
        payload = {"version": 2, "solve": True,
                   "variables": {"x": {"dtype": "float32", "shape": ["B", "2 * N"]},
                                 "one": {"dtype": "float32"},
                                 "y": {"dtype": "float32", "shape": ["B", 6]}},
                   "modules": {"m": {"op": "mul", "inputs": ["x", "one"], "outputs": ["y"]}}}
        doc = Document.load(json.dumps(payload))
        self.assertEqual(doc.shapes()["x"], ("B", 6))
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_solver.py" -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'vari_ai.solver'`

- [ ] **Step 3: 实现**

`solver.py`：`_load_z3()` 里 `import z3`，`ImportError` 转 `SolverMissing("pip install vari_ai[solver]")`；`SOLVER_AVAILABLE` 在模块导入时探测一次。`solve` 把每个方程按第一个 `=` 切成两边，各自 `ast.parse` 后用 **不折叠** 的翻译器转 z3：`Name`→`z3.Int(名)`，整数→`IntVal`，`+ - * // %`→对应运算（`//` 用 `z3.Div`，`%` 用 `z3.Mod`，两者在非负域与 Python 一致），`broadcast(a, b)`→加一条 `Or(a == 1, b == 1, a == b)` 并取值 `If(a == 1, b, If(b == 1, a, a))`。合并成一个 `Solver`，`check()`：`unsat` → `Unsolved`；`sat` 取模型；再并入「至少一个符号取别的值」的阻断条件查第二次，仍 `sat` → `Ambiguous`；`timeout` → `Unsolved("超时")`。`document.py`：`solve` 为真且有冲突时，把每个冲突**逐轴**拼成 `f"{computed} = {pinned}"`——两边相同的轴直接跳过（`B = B` 不产生信息，还会让求解器误判多解）——调用 `solver.solve`，把绑定代入所有 `declared` 形状后再 `infer()` 一次；仍冲突 → `DocumentError`（`shape-conflict`）。

- [ ] **Step 4: 跑测试，确认通过**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_solver.py" -v` 与 `-p "test_document.py"`
Expected: PASS；没装 z3 时 4 个用例 skip、1 个通过。

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/solver.py src/vari_ai/document.py pyproject.toml tests/test_solver.py tests/test_document.py
git commit -m "feat: optional z3 solver turns pinned shapes into equations"
```

---

## Task 12: 对外导出与可跑示例

**Files:**
- Modify: `src/vari_ai/__init__.py`
- Create: `examples/model.json`、`examples/demo.py`
- Test: `tests/test_example.py`

**Interfaces:**
- Produces: 包级导出 `Variable`、`Module`、`Add`、`Sub`、`Mul`、`Div`、`Concat`、`Split`、`BaseGraph`、`Graph`、`Document`、`resolve_dim`、`resolve_shape`、`broadcast_shape`。

- [ ] **Step 1: 写失败的测试**

```python
import pathlib, unittest
from vari_ai import Document

class ExampleTests(unittest.TestCase):
    def test_example_model_loads(self):
        path = pathlib.Path(__file__).parent.parent / "examples" / "model.json"
        doc = Document.load(path.read_text(encoding="utf-8"))
        self.assertEqual(doc.shapes()["y"], ("B", "2 * N"))
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -p "test_example.py" -v`
Expected: FAIL — `FileNotFoundError` 或 `ImportError: cannot import name 'Document'`

- [ ] **Step 3: 实现**

`__init__.py` 按 Interfaces 列出 `__all__`。`examples/model.json`：`x` 与 `scaled` 两个输入、`mul` 后与 `x` 沿 axis=1 拼接得到 `y`（`x` 形状 `["B", "N"]`，`y` 期望 `("B", "2 * N")`）。`examples/demo.py`：`Document.load(Path(...).read_text())`，按名字打印每个变量的形状。

- [ ] **Step 4: 跑测试，确认通过**

Run: 同 Step 2，再跑 `python examples/demo.py`。Expected: PASS，demo 打印出三个变量的形状。

- [ ] **Step 5: 提交**

```bash
git add src/vari_ai/__init__.py examples tests/test_example.py
git commit -m "feat: export the public surface and ship a runnable example"
```

---

## 完成标准

- `$env:PYTHONPATH='src'; python -m unittest discover -s tests -v` 全绿（没装 z3 时 4 个 solver 用例 skip）。
- `python examples/demo.py` 跑通。
- `git status` 干净；`docs/REQUIREMENTS.md` 里「四、功能清单」第 1–5、7 节都有对应实现（可视化第 6 节留给下一份计划）。
- README、DESIGN、GLOSSARY 与新契约同步；README 增加 v2 文档格式说明（含嵌套作用域与边界变量归属）。

## 后续计划（不在本计划内）

- **网页（一次交付）**：`app/server.py` + 静态资源；打开文件、画图、看形状，同一个版本里就能改变量、填参数、连线、进子图、保存。不做只读版。
- 交互细节（即时反馈、错误定位到节点、未保存提示、键盘操作）是那份计划的验收重点。
