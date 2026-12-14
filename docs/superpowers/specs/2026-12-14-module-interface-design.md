# 模块接口：一个类就是一个原子算子

## 意图

模块是最底层、不可再分割的算子。它自己携带两样东西：对变量的作用，以及这个算子自己的相关信息。用户定义模块只写一个类——字段写相关信息，一个方法写作用；端口校验、排序、JSON 都由基类接住，用户不需要认识任何框架钩子。

## 为什么要改

- 恢复走私有钩子 `_from_ports`：自定义类只要构造签名不同，反序列化就坏。
- 反序列化要显式传 `custom_modules` 名单并精确匹配类名：改个类名旧文件就失效。
- `to_dict` 只存端口和 `axis`：自定义模块的字段在往返中被丢掉。
- 四个内置算子各写一段相同的 `__init__`，`Concat`/`Split` 又各重写一个 `_from_ports`：基类对内置和对用户是两套接口。

## 方案

**A（采纳）字段即契约**：模块是数据类，端口是基类字段，算子的相关信息是子类字段；序列化只认字段，构造方式自由。

**B（否决）基类收构造函数**：配置进 `self.config` 字典。没有字段、没有类型，类退化成带 `infer` 的字典，「相关信息」没有落脚处。

**C（否决）显式 `spec()` / `from_spec()`**：把恢复逻辑还给用户，与「接口尽量简洁」相反。

## 接口

用户写的类：

```python
@dataclass
class Conv(Module):
    """卷积的形状规则。"""
    kernel: int = 3
    stride: int = 1

    def infer(self) -> None:
        (x, weight), (y,) = self.inputs, self.outputs
        # x=(B, C, H, W), weight=(O, C, K, K) → y=(B, O, OH, OW)
        ...
```

用法：

```python
Conv((x, weight), (y,), kernel=5)   # 自定义：端口 + 自己的字段
Add(x, a, y)                       # 内置保留顺手的构造
Concat((x, y), z, axis=1)          # N 进 1 出
Split(x, (a, b, c), axis=0)        # 1 进 N 出
```

落盘：

```json
{"op": "conv", "inputs": ["x", "weight"], "outputs": ["y"], "kernel": 5, "stride": 1}
```

## 决定

1. **字段是序列化契约，构造不参与。** `to_dict` 写端口与全部自定义字段；`from_dict` 用字段直接重建实例，不调用 `__init__`。用户想怎么写构造就怎么写，`Add(x, a, y)` 这种顺手写法不用放弃。
2. **要进 JSON 的东西必须声明成字段。** 构造里算出的派生值不会在恢复时重放。
3. **基类字段只有端口**：`inputs`、`outputs`。`axis` 不是通用字段，属于 `Concat`/`Split` 自己声明。
4. **类定义即登记**：以类名（或 `name` ClassVar）为键，重名在类定义时报错，而不是加载模型时。内置用小写名 `add`…`split`。
5. **不声明端口数量。** 没有 `ports` 这个 ClassVar：数量就是 `len(inputs)` / `len(outputs)`，基类只校验结构（都是变量、输出不重复、输出不覆盖输入）。要早报错的类在自己的构造或 `__post_init__` 里写一行检查。
6. **配置字段必须是 JSON 原生类型**：str / int / float / bool / list / dict / None。tuple 往返后会变成 list，需要 tuple 的类在 `__post_init__` 里归一。
7. **去掉**：`custom_modules`、`_from_ports`、`_lookup`、`op`/`custom` 双键、`symbol` 的恢复分支（`symbol` 只留作表达式渲染）。
8. **`Module` 不再 `frozen` / `slots`**：否则子类必须写 `@dataclass(frozen=True)`，加字段还会撞 slots；方便自定义优先于不可变。
9. **基类不认识形状。** 不做「输入形状必须一致」这类跨端口检查：`Conv` 的 `x` 是 `(B, C, H, W)`、`weight` 是 `(O, C, K, K)`，形状不同是常态。输出形状只由 `infer()` 决定。
10. **`set_output` 不再借输入的类型。** 默认沿用输出变量自己声明的 dtype，要改就显式传；否则「端口 dtype 一致」会变成一个没写出来的前提。

`shapes_of` 仍留在 module 层，但它要求「至少一个输入 + dtype 全等」，是四则与拼接这类同构算子的顺手工具，不是模块的契约。

## 代价与风险

- 绕过 `__init__` 的恢复方式少见：声明了字段却没在构造里设值，恢复出来的对象会和正常构造的不一样。决定 2 是用户唯一需要记住的规则。
- 自动登记意味着「被 import 就可用」：仍不从 JSON 导入代码，但类名可撞的报错从加载期提前到了定义期。
- 自定义模块的 JSON 键从 `custom` 改成 `op`。仓库里没有外部模型文件，不做兼容转换。

## 不做

- 不动 `Variable`、`Graph` 的其它接口，不动 shape 层。
- 不做模块的组合——组合是图的事。

## 留给实现者

- 登记表放哪：`module.py` 内的模块级字典，还是单独的 `_registry.py`。
- `__post_init__` 的校验怎么拆：哪些是所有模块共有的结构校验，哪些留给类自己。
- 表达式渲染（`temp = x + a`）在新字段体系下怎么保留。
- 同步清单：`test_graph.ModuleTests`、`test_custom`、README 的「自定义变量、模块与子图」、DESIGN 第 3 层。
- 测试口径要改：`test_port_shapes_require_one_dtype` 现在把「端口必须同 dtype」当成模块的约定来测；改完后它测的是 `shapes_of` 这个工具。
