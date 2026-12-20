# 自定义形状算子的符号后端调研

2026-12-20 · 对照基线 `7fa48de`。本文记录选型依据；运行和打包行为以本版代码与随包说明为准。

## 结论

保留受限形状语言和序列化格式。以 SymPy 做定向数学化简，以 Z3 补充局部条件证明。保留不需要外部库的整数和简单符号快速路径。两种后端都不应把「未证明」当作假。

基线在 `shape.py` 用白名单 AST 折叠常量、收集同类项并输出规范文本；`shape_ops.py` 只能直接比较具体整数或判断已知结构相等的符号。`document.py` 先推断，再按 `solve` 开关处理固定形状冲突。因此算子在 `if` 遇到未知条件时，原先的模型方程求解器还没有机会运行。单纯把 `solve` 打开解决不了这个问题。

## 约定与反例

- 基础形状符号默认是正整数。具体轴长仍可为 0（例如 `broadcast(0,1)=0`）。`N-1`、`N//2`、`N%N` 都可能等于 0。旧版允许自由符号本身取 0，依赖这种解的文档需要改为显式零轴或可得零的表达式。
- `N*M//N=M`、`N%N=0`；但 `(N-1)//(N-1)` 在 `N=1` 时无定义。不能先交给数学库化简再检查分母。也不能为了证明无条件成立，擅自在前提里增加「除数非零」。
- `N>=1` 恒真，`N<0` 恒假，`N==M` 和 `N%8==0` 都不确定。对未决条件给出原有定位错误；不要把不同的符号名字当作不同的数值。
- `max(N,N+1)` 可选出 `N+1`；`max(N,M)` 不确定，不可把新语法写回原模型。广播也不等价于数学最大值。
- 代数等价、维度的规范字符串相等和 JSON 的严格结构相等服务于不同目的。不要把符号库打印的 `**`、`floor`、`Mod` 或 `Piecewise` 直接写进维度语言。

## 为什么需要两个后端

[SymPy 的假设系统](https://docs.sympy.org/latest/guides/assumptions.html)允许同时声明整数、正数，性质查询有真、假和未知三种结果。[关系式](https://docs.sympy.org/latest/guides/booleans.html)可能保持未求值，不能直接作为 Python 分支。库应只接收从白名单节点构造的对象；[sympify 文档](https://docs.sympy.org/latest/modules/core.html#sympy.core.sympify.sympify)明确警告不要向它传入不可信文本。遵循[定向化简建议](https://docs.sympy.org/latest/explanation/best-practices.html#avoid-simplify)，限制展开、缓存及表达式预算。

本机 Python 3.14 + SymPy 1.14.0 的对照实验：在正整数假设下，`N>=1` 得到真，`Max(N,N+1)` 得到 `N+1`，`N*M>=N` 仍是关系式。直接构造 `(N-1)//(N-1)` 和 `(N-1)%(N-1)` 则分别得到 1 和 0，丢失了 `N=1` 的除零条件。这同时解释了为什么需要额外证明和定义域保护。

[Z3 有效性证明](https://microsoft.github.io/z3guide/docs/logic/propositional-logic/#satisfiability-and-validity)：前提 C 先要可满足，再证明 C 与条件的否定不相容，才可得恒真；反向可证恒假。若两边均可满足、缺依赖或超时，保持未知。模型求唯一解是另一个问题；不要把一组样例解当作全称证明，也不要用未完成推断的下游输出反证自己的分支。

[Z3 算术](https://microsoft.github.io/z3guide/docs/theories/Arithmetic/)的除零解释未指定；负除数下 [SMT-LIB 整数运算](https://smt-lib.org/theories-Ints.shtml)与 [Python](https://docs.python.org/3/reference/expressions.html#binary-arithmetic-operations)的商和余数约定也不同。即便基础符号为正，派生除数仍可能为负。方程翻译必须保留定义域，并正确转换负除数或拒绝不能可靠表达的问题。

## 参考案例与发行成本

- [JAX 形状多态](https://docs.jax.dev/en/latest/export/shape_poly.html#comparison-of-symbolic-dimensions-is-partially-supported)也采用正整数维度变量。可借鉴其范围推理，但不照搬符号等号的特殊行为。
- [PyTorch 形状运算](https://github.com/pytorch/pytorch/blob/main/torch/utils/_sympy/functions.py)在 SymPy 上实现专用的 `FloorDiv` 和 `PythonMod`；无需引入整套深度学习框架。
- [SymPy 1.14.0](https://pypi.org/pypi/sympy/1.14.0/json) 纯 Python wheel 为 6,299,353 字节，依赖 `mpmath>=1.1.0,<1.4`。[SymEngine 0.16.0](https://pypi.org/pypi/symengine/0.16.0/json) 的 Windows x64 `cp311-abi3` wheel 为 22,479,679 字节，涉及原生依赖和分发许可。只有在实测确认代数计算是主要瓶颈时再考虑它。发行包大小不能代替最终冻结包增量。
