# VariAI 资产参考：算子、布局与组合模块

配套 `SKILL.md`、`references/model-v2.md`；组合模块图库与内嵌变量的离线命令见 `references/library.md`。`work/…`、`C:/path/to/VariAI.exe` 为占位；脚本写 `scripts/…`（或绝对路径），`python -B`。原件与伴随只读；不伪造指纹/绑定/TOKEN，不扫描库/图库、不联网、不自动起服务。

## 1. 资产地图与边界

主件 `demo.json` 旁：`demo.json.ops.json`（算子）、`demo.layout.json`（布局）、`demo.json.subgraphs.json`（绑定）；整组一起搬，只带主件会丢自定义算子（`unknown-op`）、布局与绑定。格式见 §3/§5。`.ops.json` 条目的 `description`/`paramDefs`/`ports` 是算子说明、参数定义与新端口元数据（不执行源码、不是普通 `fields` 输入端口）；`map` 的 `ops_meta` 只读列出它们与每项参数说明，不暴露源码。

- 算子：网页注册或 `--ops` 完整候选；`check` 自动读整份、验受限源码/形状/参数（不执行通用 Python）。布局：网页保存或 `--layout` 完整候选；**`check` 不读**，仅 build 的 `layout_bytes` 严格验。绑定：**只有网页/服务维护**，`check` 只按存在给提示，不读、不证明有效。
- 有 `.subgraphs.json`：`inspect`/`map` 只读可用；`variai_edit.py preview/apply`、`variai_graph.py edit`、`variai_build.py --from` 及 DRAFT 旁有同名索引均拒绝；别删改索引。`--ops`/`--layout` 须为独立新文件完整候选；沿用旧 ops 用 `--from` 继承（整份字节，含 `description`/`paramDefs`/`ports`）。
- 离线 `check` 无 `--import`（完整 Module 不在范围）；`check`/preview 只验结构、连线、符号形状（`shapes` 只含根）：≠数值、≠布局、≠绑定有效。

## 2. variai_build.py：新目录构建与继承

改 ops/布局用它：只新建目录、永不覆盖；不用 `--stopped`；apply 前须用户明确同意。

```text
python -B scripts/variai_build.py preview "work/next.json" --out "work/out-next" --checker "C:/path/to/VariAI.exe" --ops "work/next-ops.json" --layout "work/next-layout.json" --from "work/base/demo.json" --base "BASE"
```

- `DRAFT` 完整 v2 新文件（文件名=成品主件名，不能是 `--from`）；`--out` 父存在、自身不存在；`--checker` 绝对 EXE；`--ops`/`--layout` 完整候选；`--from`+`--base`（先 `variai_edit.py inspect MODEL` 取 `b1-…`）成对、仅旧模型时给；`apply` 加 `--expect TOKEN`；全新模型去掉 `--from/--base`。
- `preview` 不写盘：成功 `ok:true`、`token`、`shapes`、`warnings`、`issues:[]`、`files`、`sidecars`、`diff`；失败 `ok:false`、`error`、`issues`、无输出无 TOKEN。同意后 `apply` 重验并返回 `published:true`、`created_dir`、`written`；输入/目标/checker 变了报 `预览 TOKEN 不匹配`，重新 preview。旧模型与伴随不动，让用户打开成品 `model`。
- 继承：`--from` 未给 `--ops` → 旧 ops 原样继承；给了 → 完全覆盖（`"ops":[]` 也写，清空自定义算子）；无 `--from`/`--ops` 不写。`--from` 未给 `--layout` → 旧条目在新 DRAFT 全有效才继承（旧指纹允许陈旧，按新 DRAFT 重算）；否则**整份省略**，`warnings` 加 `原模型布局与新模型结构不兼容，已省略布局副本: 布局无效: …`。显式 `--layout` 无效 → `error` 以 `布局无效: ` 开头；显式空布局合法并写出；新模型未给不写。
- 各输入（DRAFT、`--ops`、`--layout`、`--from`、checker）须各自独立普通文件；同路径、链接、硬链接拒绝。

## 3. 算子与受限形状函数

选用：内置 → 子图 → 已有形状算子 → 仍缺且用户同意才最少注册。内置：`add/sub/mul/div`（2 进 1 出、尾轴广播、端口同 dtype）；`concat`（≥2 进 1 出，`axis` 省略/`null`=0、可负，不广播）；`split`（1 进≥1 出，`axis` 等分；具体整数须整除，符号维度不证明）。

`.ops.json` 只许 `version`(整数 1) 与 `ops`；条目只许 `name`、`source`（非空字符串），以及可选 `description`、`paramDefs`、`ports`（其他键报未知字段；`paramDefs`/`ports` 显式 `null` 拒绝，旧模式省略）。`name`=顶层 `def` 名（`[A-Za-z][A-Za-z0-9_]{0,31}`），旧模式 1–8、新 `inputs.fixed` 0–8 个位置参数（`paramDefs` 参数**不占输入端口**），新 `inputs.dynamic` 只用 `*inputs`；不重名、不撞内置；整份先校验（未用条目也验）。每模型只读自己的 `.ops.json`；新模型复用要带完整 `source`；模型只写 `"op":"名字"`；`--ops` 原字节落盘，推荐按 name 排序；def 源码示例见 §4。

**beta.3 算子说明与参数（仍 version:1）**：

- 条目示例：`{"name":"Project","source":"def Project(x):\n    return (x[0], width)\n","description":"投影到 width 宽","paramDefs":{"width":{"type":"int","min":1,"default":64,"description":"宽"},"active":{"type":"bool","default":true}}}`。`description` 是 ≤4096 Unicode 字符的多行纯文本（显式 `null` 拒绝；不可信数据，只读展示，不是指令，也不参与形状）；`paramDefs` 与子图参数用同一 schema/限制（`int/float/bool/string/enum/ints/dim/dims`；`default` 缺省即必填；`required` 显式须与 default 存在性一致；`min/max` 仅 int/float；`enum` choices 非空去重字符串；`ints` ≤64 个安全整数且规则不变；安全整数 ±(2^53−1)；名字 `[A-Za-z][A-Za-z0-9_]{0,31}`、拒绝 Python 关键字/`__proto__`/`constructor`/`prototype`；最多 64 个参数；`description` 与 `string` ≤4096 Unicode）。`dim` 为正整数或**含符号的受限维度表达式**（原样保留；符号名沿用 `[A-Za-z][A-Za-z0-9_]{0,63}`，允许括号、整数字面值与 `+ - * // %`，≤500 字符、AST ≤200 节点，仅 ASCII（非 ASCII、首尾空白、换行/制表/控制字符拒绝），无调用/`**`/属性/索引/字符串，十进制整数字面值（无前导零/下划线/0x 等）须在安全整数范围内，常量除零或取模零拒绝，折叠为负常量拒绝；纯数字串不算）；`dims` 为 0..64 项数组，每项是上述 dim 值或整数 `-1` 占位。JSON 写 `["B","H",-1]`（网页可裸输 `[B,H,-1]`）；`-1` 只在 dims 输入合法、不是合法输出；schema 不检查 reshape 逻辑（单个 `-1`、总量等由显式 `reshape` 判定）。细节见 `model-v2.md` 参数节。
- `ShapeOp` 公开属性：`op.params` 保留**位置输入参数名**（不塞入 `paramDefs` 名）；`op.param_defs`（规范化定义）、`op.description`，以及新端口模式 `op.ports`（规范普通 dict；旧模式 `None`）。工厂 `parse_shape_op(source, *, check_registry=True, param_defs=None, description="", ports=None)`；`evaluate_shape_op(op, inputs, params=None)` 按实例参数求值（旧模式单输出；新端口模式仅 1 个输出时作便利入口，多输出用 `evaluate_shape_outputs(op, inputs, params=None, *, output_count=None) -> tuple[Shape,...]`，`outputs.dynamic` 必传实际 `output_count`；`params` 可省略=各 default；缺必填/未知键/类型范围坏值拒绝，不静默）。建模叶模块写 `"params":{"width":{"$param":"width"},"active":true}`（见 `examples/parameterized.json`）；`params` 是参数绑定而非 `fields`/端口，`map` 的 `config` 也不含它。
- 受限形状解释器里 `int/dim/bool/ints/dims` 参数进入静态类型环境并参与形状计算（如 `return (x[0], width)`；`bool` 可用于条件，`ints` 可用于循环/选择，`dim` 可作维度或参与表达式，`dims` 是不可变维度元组，可 `len`/循环/索引/切片/`+` 拼接/返回，常直接传给 `reshape`）；`float/string/enum` 三类只做保存、类型/范围/choices 校验与回显，**不进入表达式、不执行任意代码**。继续禁止 `eval`/通用 Python/属性/字符串/任意调用等（新增的 `broadcast(...)` 与 `reshape(...)` 两个内建除外，见下；下表照旧）；未知参数/必填缺值不可静默接受；同名参数/重新赋值等冲突由受限求值器按原生规则拒绝。
- **动态端口元数据（新，仍 version:1）**：仅新算子条目带可选 `ports`，旧条目省略 `ports` 时行为完全不变（`ShapeOp.ports` 为 `None`）。`ports` 必须是对象且同时含 `inputs`、`outputs`，每侧有 `mode`；未知键、类型错（严格整数，bool/float 不行）或越界直接报错，不夹取不截断：
  - `inputs`：`{"mode":"fixed","count":N}`（N 0..8）或 `{"mode":"dynamic","min":m,"max":M|null}`（m 默认 1，0..64；M 缺省/null 或 0..64 且 ≥m）；规范化总保留 `min`/`max` 两键。
  - `outputs`：`{"mode":"fixed","count":N}`（N 1..64）、`{"mode":"dynamic","min":m,"max":M|null}`（m 默认 1，1..64；M 同上）、`{"mode":"matchInputs"}`（输出数=实际输入数，至少 1；定义若 `inputs.fixed.count=0` 或 `inputs.dynamic.max=0` 直接拒绝；`min=0` 且实际输入 0 也拒绝）或 `{"mode":"param","name":"k"}`（`k` 必须在 `paramDefs` 声明为 `type:"int"`；实例解析值须严格整数 1..64，可为引用）。
  - 每侧安全硬上限 64；`null` 只表示业务不设上限，数量校验按 64，超界报错。例子：`{"inputs":{"mode":"dynamic","min":1,"max":null},"outputs":{"mode":"matchInputs"}}`、`{"inputs":{"mode":"fixed","count":1},"outputs":{"mode":"param","name":"k"}}`。`paramDefs:{"k":{"type":"int","min":1,"default":2}}` 时第二例可运行。
  - 新端口模式源码：`inputs` 是输入形状序列（`len(inputs)`、`inputs[i]`（可负）、`inputs[a:b]` 无步长切片、`for` 遍历）；`input_count`、`output_count` 是已知整数（fixed=count、matchInputs=input_count、param=参数值、dynamic=实际请求数）；`inputs.fixed` 用普通位置形参（数量=count，可为 0），`inputs.dynamic` 必须唯一形参 `*inputs`（名字固定 `inputs`，min 可 0）。返回一个 shape 元组代表 **1** 个输出（`()` 是 0 维单输出）；多输出用显式列表 `[x,y]`、`[x for _ in range(output_count)]`、`[x for x in inputs]`，或直接返回 `inputs` / `inputs[a:b]` 切片，即使只有 1 项仍是 1 个输出。新白名单仅增加：列表字面量、单层列表推导 `[shape_expr for v in iterable]`、`sum(...)`（对形状维度/整数求和；如实参可为生成器 `sum(x[1] for x in inputs)` 或列表 `sum([...])`，空序列为 0，生成器只能直接作 `sum` 参数、不能单独返回）；列表推导的迭代对象可为 `inputs`、shape、`ints` 参数、`range(...)`，仅单个 `for`、无 `if`/异步/多 `for`。推导式/生成器的循环变量是独立作用域，**可覆盖同名输入形参或局部量**（计算后恢复外层，如 `def Pair(x,y): return [x for x in inputs]` 合法）；但保留名/内建名 `inputs`、`input_count`、`output_count`、`len`、`range`、`min`、`max`、`sum` 不能作推导式循环变量，也不可为它们或参数赋值。旧 `for` 语句仍严格不得复用/遮蔽已有名。不支持 `if` 过滤、嵌套推导、属性或任意调用（`broadcast`/`reshape` 内建除外）。其余旧语法/静态检查/所有路径返回/预算不变；返回项数必须等于期望输出数，不符报错不截断。旧模式没有这些新名称，也不能用列表/推导式/`sum`/`*inputs`。
  - 模型不存 `ports` 或源码：同算子各实例的数量来自叶模块 `inputs`/`outputs` 数组（`params` 仍是实例值；`param` 数量看解析后的实例值）。不配、超 64 或不满足 min/max 报错，不静默截断；离线 `map` 按 `ops_meta.<名>.ports` 核对并报 `wire` issue（`structure_ok:false`），`edit` 候选也反映在 `structure_ok`；源码形参、推导形状与返回数量以原生 `check` 为准。
  - 网页 HTTP 兼容增量：`POST /api/ops` 与 `/api/ops/preview` 请求体除既有字段外可带 `description`、`paramDefs`、`ports`；预览另可带 `params`（仅预览实例值，与注册定义分离）和 `outputCount`（仅 `outputs.mode="dynamic"` 必传；其他模式可省，传则须与期望数相等）。带 `ports` 的预览响应保留 `output` 首项并给 `outputs: 形状数组`（全部输出）；旧响应不变。`/api/ops`（及目录/操作目录）条目在存在时带 `paramDefs`、`description`、`ports`（`ports` 仅新端口模式）。**不要把内部形状算子类上的 `params` 作为普通 `fields` 暴露**；旧预览的 `params` 仍只表示输入端口名。

- **广播 `broadcast`（新增内建）**：直接写 `broadcast(x, y, …)`，底层直接调用原生 `shape.broadcast_shape(*shapes)`（不是逐对规约，也不是 `max`；DSL 不新增 `shape.broadcast_shape` 名字）。旧/固定/新模式传 **2–64 个 shape**；任何带 `ports` 的新端口模式还可只传 **一个 shapes 序列**（`inputs`、切片如 `inputs[1:]`、列表 `[x, y]`、单层列表推导，或保存该序列的局部量），实际 **1–64 个 shape**：空序列报 `arity`，单个 shape 不算序列（`broadcast(x)` 报 `arity`），超过 64 报 `limit`。不支持关键字、`*` 展开、属性/方法调用、任意函数；数字或 `ints` 参数不能作 shape。同名变量/形参/局部量照旧可读值；只有未被绑定/赋值的直接调用 `broadcast(...)` 才走内建，已绑定的同名值再调用、或调用其它对象 → `unsupported`。返回一个 shape：可继续 `+` 拼接、切片，或在带 `ports` 的新模式放进多输出返回列表。符号、标量 `()`、无法广播按原生 `shape.broadcast_shape` 行为（标量可参与；具体维度冲突报错；符号合并为原生 `broadcast(...)` 约束）。所有错误统一 `ShapeOpError`，静态与运行期（空序列、广播冲突、超 64、符号超限）都带源码行列，运行期定位到 `broadcast` 调用节点。例：`def BroadcastPair(x, y): return broadcast(x, y)`（输入 `B, 1, 256` 与 `1, 128, 256` → `B, 128, 256`）；带 `ports` 可 `def BroadcastAll(*inputs): return broadcast(inputs)` 或 `broadcast(inputs[1:])`。不要用 `max`/逐对规约替代多 shape 合并。

- **受限内建 `reshape(x, target_shape)`（新增内建，不是算子）**：在任意受限形状函数里写 `reshape(x, target_shape)`（严格两个 shape 序列位置参数、无关键字），按显式目标重排输出；**无需单独注册；自定义算子可以命名为 `Reshape`**（避免与目录已登记项重名）——按调用名识别，不硬编码某个算子名。`target_shape` 通常是 `dims` 参数（也可用不含 `-1` 的普通元组，或由 dims 参数切片/拼接/局部量得到）；`-1` **只能来自 `dims` 参数值**，字面量元组 `(2, -1)` 仍按输出维度含负数拒绝。只在这次调用里把**单个** `-1` 当作待推断轴；其余目标项按原样（求值/规范化后）使用，且目标中除单个 `-1` 外的每一项都须**证明为正**（如 `B - 1`、`B // 2` 可能为 0，无法证明即报错）。同名参数/局部量叫 `reshape` 时保留旧值语义，不能当内建调用（`unsupported`）。元素总量守恒：无 `-1` 时须证明输入总乘积与目标总乘积相等；有 `-1` 时须证明其余维乘积为正且能整除输入总量，推断轴 = 总量 // 已知乘积（输入含 `0` 轴可推 `0`，空元组标量可用）。多个 `-1`、目标中其它 `0`/负值（目标不能显式写 `0`，即使输入含 0 轴；需要 0 维时由输入 0 轴 + `-1` 推断，如 `[0,3]`→`[3,-1]` 得 `[3,0]`）、非整除、无法证明整除或相等、目标不是 shape 都会报**带源码行列**的错误，不猜、不向下取整；输出形状不得残留 `-1`。目标/结果的符号表达式按维度语言规范化（如 `H*B`→`B * H`、`W*C`→`C * W`）。手写 `for`、`if d == -1` 可用；未经过 `reshape` 的普通返回值若含负数/`-1` 仍拒绝。`dims` 参数本身只逐项校验（不检查单个 `-1` 或总量），所以 `target_shape=[-1,-1]` 可以存进模型，但调用 `reshape` 时才报错。例（用户场景）：`def MyReshape(x): return reshape(x, target_shape)` 配 `paramDefs:{"target_shape":{"type":"dims","default":["B","H",-1]}}`；`target_shape` 是 `paramDefs` 参数，**不是形参**（不占输入端口），`def MyReshape(x):` 只有一个位置输入。输入 `x` 形状 `[B,H,W,C]`、`target_shape=["B","H",-1]`（网页可裸写 `[B,H,-1]`）→ 输出 `[B,H,C * W]`；具体输入 `[2,3,4,5]` 要把目标改为 `[2,3,-1]` 才得 `[2,3,20]`（符号不会按位置自动绑定到具体数）。反例：输入 `[2,3,4]`、目标 `[5,-1]` → 24 不能被 5 整除；输入 `[B,N]`、目标 `[2,-1]` 或 `[M,2]` → 无法证明整除/相等；目标 `[-1,-1]` → 多个占位；这些错误都带行列，不把未知当可整除、不取 floor。

| 类别 | 已核对可用的写法 |
| --- | --- |
| 定义 | 单个顶层 `def 名(…):`；旧模式 1–8 个普通位置参数；新端口模式按 `ports.inputs`：fixed 用 count 个普通位置参数（0..8），dynamic 只写唯一 `*inputs`；无默认值/注解/装饰器/`/`/其他 `*args`/`**kwargs` |
| 语句 | `名 = 表达式`（一次一个局部名）、`+=`、`*=`、`if/elif/else`、`for`、`return` |
| 形状值 | 元组 `(a,b,…)`；`x + y` 拼 shape；`x + (1,)` 追加轴；`x[i]`（静态整数，可负）；`x[:-1]`、`x[:1]`、`x[1:]`（无步长）；`return x` 或 `return (…)`；`dims` 参数同 shape 可 `len`/循环/索引/切片/`+` 拼接（含 `-1` 的值不得直接返回或留作输出） |
| 新端口模式专用 | `inputs`（输入形状序列）、`input_count`、`output_count`；列表字面量 `[x, y]`、单层列表推导 `[x for _ in range(output_count)]`、`sum(x[1] for x in inputs)` 或 `sum([...])`（空序列=0，生成器仅可直接作 sum 实参）；多输出用显式 list 或直接 `return inputs` / `inputs[a:b]`；1 项仍算 1 个输出；推导式循环变量可遮蔽同名输入形参/局部量，但不能用保留名/内建名；旧模式不用这些 |
| 数值/条件 | 整数/维度字面量、`len(shape)`、循环索引、`+ - * // %`；单次比较 `== != < <= > >=`；`and/or/not`；`True/False`；`min/max`（2–8 数值）；无 `/`、`**`、`abs`、`int` |
| 循环 | `for d in x:`、`for d in x[1:]:`、`for i in range(…):`；新端口模式还可遍历 `inputs` 与 `ints` 参数；`range` 只直接作 `for` 迭代对象或推导式可迭代对象，边界须静态整数（字面量/`len`/循环索引/算术）；旧 `for` 循环变量须新名，新端口模式列表推导的循环变量独立作用域可复用/遮蔽局部名或输入形参（保留名/内建名除外） |
| 广播（新增） | 旧/固定/新模式 `broadcast(x, y, …)`（2–64 个 shape）；带 `ports` 还可 `broadcast(inputs)` 或单个 shapes 序列（`inputs`/切片/列表/推导/局部量；1–64）；空序列或单个 shape 不算序列 → `arity`，>64 → `limit`；返回 shape，可拼接/切片/放返回列表；不支持关键字、`*` 展开、任意函数、数字或 `ints` 参数作 shape；同名普通变量仍可读值但不可调用 |
| 重排（新增） | `reshape(x, target_shape)`（严格 2 个 shape 序列位置参数、无关键字）；`target_shape` 的单个 `-1` 仅在此推断；须证明总量守恒/整除，非整除、无法证明、多个 `-1`、残留 `-1` 或缺位置均带源码行列报错；内建无需单独注册，自定义算子可命名 Reshape（见上） |

**已知才判定**：`len(x)`、具体整数、`==`/`!=` 结构相等可证（如 `if len(x) <= 2:`、`if x[0] == x[0]:`）；能化简的大小关系直接给结果：`max(N, N+1)`→`N+1`、`min(N, 0)`→`0`；`max(N, M)` 这类两个独立符号无既定大小，`N == M` 也不能仅因名字不同判为不等；证不出的符号比较或 `min/max` 仍报“无法证明条件/大小关系”（`modules.<节点>`），不猜、不选分支。条件须 bool（`if len(x):` 报错）；`return` 须 shape，`+=`/`*=` 同 `+`/`*` 规则。 注意区分两类“0”：模型形状里显式出现的 0 轴、从输入透传的 0 维，以及 `min(N, 0)` 化简得到的零结果，都可作为合法维度使用；但受限形状算子源码里 `return (0,)` 这样的形状元组字面量，仍按旧语法要求字面量为正整数——不要把“模型/透传/化简得到的 0 维合法”误写成“算子可直接返回字面量 0”。

**拒绝与雷区**：非通用 Python（不执行）；表外语法均拒（如 `while`、`/`、`**`、属性、字符串/集合（set/dict）、任意调用（新增的 `broadcast(...)` / `reshape(...)` 内建除外）、链式比较、切片步长、解包/下标赋值、`break/continue`、`pass`、`import/class/with/try/lambda`、多条顶层语句、`return` 后不可达）。推导式/列表/`sum`/`inputs`/`input_count`/`output_count`/`*inputs` **只在带 ports 的新端口模式**可用；仍拒 `if` 过滤、嵌套推导/多 for/异步推导、单独返回生成器、给这些名字赋值、把保留名/内建名作推导循环变量。分支/循环全静态检查；所有路径须 `return` shape；`return x[0]` 写 `(x[0],)`；旧 `for` 变量须新名（新端口模式列表推导循环变量独立作用域，可遮蔽同名输入形参/局部量，见上）；先赋初值再累加；索引/切片/`range` 须静态整数。上限：源码 4096 字符/120 行/AST 1,024 节点（嵌套深度 ≤ 400），局部 16，循环 64，求值 10000 步，维度 ≤1,000,000，秩 ≤64；`dims` 参数 0..64 项，`dim` 表达式 ≤500 字符、AST ≤200 节点（独立预算）；每侧端口硬上限 64、固定输入最多 8（`limit`/`arity`）。ops 错误带 `…ops.json:行:列`；改源码后重做完整候选+preview。

## 4. 完整候选示例（基线 + 四种改动）

基线 `work/base/demo.json`（完整）：

```json
{"version":2,"variables":{"x":{"dtype":"float32","shape":["B","N"]},"y":{"dtype":"float32","shape":["B"]},"z":{"dtype":"float32","shape":["B"]}},"modules":{"row":{"op":"RowSum","inputs":["x"],"outputs":["y"]},"keep":{"op":"Keep","inputs":["y"],"outputs":["z"]}}}
```

完整 ops 候选 `work/base/demo.json.ops.json`：

```json
{"version":1,"ops":[{"name":"Keep","source":"def Keep(x):\n    return x\n"},{"name":"RowSum","source":"def RowSum(x):\n    return x[:-1]\n"}]}
```

完整布局候选 `work/demo-layout.json`（指纹 `sha256:bfe0f99c5dd606b0`；`positions`/`edgeStyles` 可省或只写需要的项）：

```json
{"version":1,"model":"sha256:bfe0f99c5dd606b0","positions":{"[\"module\",\"row\"]":{"x":-40,"y":0}},"edgeStyles":{}}
```

DRAFT 均为完整 v2（列相对基线改动）；`--ops` 交完整候选；命令带 `--from work/base/demo.json --base BASE`（从零建去掉两项）。已用发布版 `check` 核对：

- **新建 `Transpose`**：DRAFT 加 `xt:{"dtype":"float32","shape":["N","B"]}`、`transpose:{"op":"Transpose","inputs":["x"],"outputs":["xt"]}`。完整 ops = 基线两项 + `{"name":"Transpose","source":"def Transpose(x):\n    return (x[1], x[0])\n"}`。
- **复用 `RowSum`**：DRAFT 加 `y2:{"dtype":"float32","shape":["B"]}`、`row2:{"op":"RowSum","inputs":["x"],"outputs":["y2"]}`。完整 ops 同基线；`--from` 不传 `--ops` 即继承；换到已登记算子同理。
- **替换 `Keep`→`Take`**：DRAFT 的 `keep.op` 改 `"Take"`。完整 ops = 基线 `RowSum` 条目 + `{"name":"Take","source":"def Take(x):\n    return x[:1]\n"}`（去掉 `Keep`）。同名换实现：改 `Keep.source` 为 `def Keep(x):\n    return x[:1]\n` 并保留 `RowSum`，模型不动（慎用）。
- **删除 `Keep`**：DRAFT 去节点 `keep`、变量 `z`。完整 ops = 仅留基线 `RowSum` 条目。删最后一个自定义算子写 `"ops":[]`（写空 `.ops.json`；模型须不再引用自定义算子，如只剩 `x` 与空 `modules`）；只删节点留旧 ops 也行（未用条目仍验）。
- **新增参数化算子 `Project`**（完整可运行样例见 `examples/parameterized.json` 与 `examples/parameterized.json.ops.json`）：ops 条目有 `paramDefs:{width:{type:"int",min:1,default:64,description:"宽"},active:{type:"bool",default:true}}` 与 `description`；`source:"def Project(x):\n    return (x[0], width)\n"`。模型里 **子图**（如 `Affine`）声明 `paramDefs` 与实例 `params`，叶 `project` 为 `{"op":"Project","inputs":["x"],"outputs":["t"],"params":{"width":{"$param":"width"},"active":{"$param":"active"}}}`（或字面量）；在子图外/根层只能字面量，引用未在直接父级声明会被校验拒绝。给算子加 `description`/`paramDefs`（保留原 `source`）后必须交完整 `--ops` 候选并重做 preview；未知字段/坏 `paramDefs`（如 `min>max`、`enum` 无 choices、`required` 与 default 冲突）在 build 本地即报、checker 再验。
- **新增动态端口/多输出算子 `Dyn`**（只给合成小例，勿照抄真实数据）：ops 条目 `{"name":"Dyn","source":"def Dyn(*inputs):\n    return [(input_count, sum(x[1] for x in inputs)) for _ in range(output_count)]\n","ports":{"inputs":{"mode":"dynamic","min":1,"max":null},"outputs":{"mode":"dynamic","min":1,"max":null}}}`。同一模型可有两个实例：`d2` 的 `inputs:["x","y"]`、`outputs:["o1","o2"]`，`d3` 的 `inputs:["x","y","z"]`、`outputs:["p1","p2","p3"]`（均先在 `variables` 声明）；不写 `ports` 或其数量。`matchInputs` 的更小例子：`{"name":"Fan","source":"def Fan(*inputs):\n    return [x for x in inputs]\n","ports":{"inputs":{"mode":"dynamic","min":0,"max":null},"outputs":{"mode":"matchInputs"}}}`（实例至少 1 输入/1 输出）；`param` 例子：`Window(x,k)` 用 `returns [x for _ in range(k)]` 配 `paramDefs.k:int(min1,default2)` 与 `ports.outputs:{"mode":"param","name":"k"}`，实例 `params:{"k":3}` 就须 3 个输出。改 `ports` 或源码须交完整 `--ops` 候选（build 本地校 ports，EXE 再验源码/推导与输出项数）；不要手改已有伴随。

## 5. 布局契约与 `--layout`

原生键用紧凑无空格 UTF-8（等价 `JSON.stringify`；带空格/`\uXXXX` 网页不命中）：

- 位置键 `[...作用域路径, kind, name]`：`["module","row"]`、`["variable","x"]`、`["subgraph","Block"]`、`["Block","module","inner"]`；kind 为 `module`（算子节点）/`subgraph`（裸子图）/`variable`。
- 连线键 `[作用域路径数组, module, inputs|outputs, index, variable]`：`[[],"row","inputs",0,"x"]`、`[["Block"],"inner","inputs",0,"x"]`。位置键展开路径，连线键首项是路径数组，别混。

严格规则：顶层只许 `version`(整数 1)/`model`/`positions`/`edgeStyles`；model 可省（按 DRAFT 派生），给出须等于派生指纹（仅 `--from` 继承允许旧值）。positions 值恰 `{x,y}` 有限数（负可；bool/字符串/NaN/Infinity/1e400/溢出拒）；edgeStyles 值恰 `{mode,points?}`，mode 仅 `straight`/`elbow`/`curve`（自动=删条目），points 为有限 `{x,y}` 数组（`[]` 可）。未知/多余字段、重复键、非有限数、坏 JSON 全拒。引用：路径须解析真实裸子图；variable 须在当前或外层已声明；module 须是算子节点；subgraph 须是裸子图；连线 index 为非负整数且 `ports[index]==variable`（重复端口各按 index）。**子图边界端口的连线样式一律拒绝**（内部读写派生，不猜；如 `[[],"Block","inputs",0,"x"]`）；旧布局含它时 `--from` 继承整份省略并 warning。UTF-8 无 BOM，≤256 KiB，嵌套 ≤32；输出 2 空格缩进+换行（超限回退紧凑，仍超报“过大”）。

指纹按与发布版相同的结构摘要（变量名、模块名与子图/算子类型、叶端口顺序、嵌套）算 SHA-256 前 16 位，前缀 `sha256:`；`dtype`/`op`/配置/`solve`/`shape` 及 beta.3 的 `description`/`paramDefs`/`params`/引用 `axis` 都不参与（只改注释或参数值/引用时布局键与指纹不变；改模块结构、端口或变量名才失配）。别手算或伪造；省略 model 让脚本按 DRAFT 派生。

显式 `--layout` 任一无效 → `布局无效: …` 失败；显式空布局合法并写出，新模型未给不写，继承的合法空布局保留。`check` 不读布局；网页较宽松（清洗无效键，坏文件/指纹不符整份忽略并警告），`layout_bytes` 不静默忽略任何无效项。

## 6. 组合模块（绑定）官方操作与恢复

发布只写用户级图库；模型内仍是普通 v2 快照（含 beta.3 的 `description`/`paramDefs`/`params` 与引用；图库定义/版本摘要包含参数定义，发布/升级不得丢注释或默认值，绑定实例只改实例 `params`/`description` 而不改内部定义）；`demo.json.subgraphs.json` 由受控服务与 `VariAI.exe library` 维护，不手写。绑定实例锁定只读（双击进入），版本面板仍可「升级」「编辑副本」「解除关联」。旧离线编辑脚本（`variai_edit.py preview/apply`、`variai_graph.py edit`、`variai_build.py --from`）一律拒绝绑定模型（§1）；组合模块图库与内嵌变量的离线操作走专用 `VariAI.exe library`（`references/library.md`），不得删索引或绕过。 「解除关联」保存后索引通常仍在（绑定为空），旧脚本仍拒绝——不要删索引。整组一起搬才保留绑定；只带主件→普通子图；索引损坏/摘要不符→整份忽略并提示、快照仍在。图库不带算子源码（仍须模型 `.ops.json`）；缺失只禁升级、可开可存。内嵌变量（可选 `embedded` 稳定 key）是版本快照中的局部输入：发布用 `publish --embedded-inputs` 选入，插入/编辑用 `--embedded-values`（`null` 恢复该版本默认），升级保留真实覆盖、不兼容显式失败；稳定 key 不捕获父图同名变量、不算父图输入。

下表是网页路径；同一套 `subgraph_service` 的离线入口是 `VariAI.exe library`（命令、字段、退出码、错误码见 `library.md`）。

| 操作 | 网页步骤 | 结果/注意 |
| --- | --- | --- |
| 发布组合模块 | 选**普通子图**→「保存为组合模块」→ 名称/分类/发布目标/端口显示名与次序（旧端口可继承）→「预览」→「发布」 | 立即写图库；原图与连线不变、不自动变实例；要版本化用请从组件库插入。绑定实例须先「编辑副本」或「解除关联」；副本/解除后发布须明确“新建/下一版”。 |
| 插入 | 组件库选分类/模块/版本 vN → 拖入或点击 → 填实例名与端口绑定 →「重新预览」→「插入」 | 新建绑定实例与快照；保存模型+索引；输入绑可见变量，**输出默认为新变量（`create:true`），普通手动插入不复用已有输出**；取消/失败不变。复用输出与作用域见 `library.md`「复用输出与作用域」。 |
| 升级 | 仅新版原生窗口且页面上有「刷新」按钮时，先点「刷新」或按 F5（旧版/网页不要按 F5；刷新只更新算子/图库、不重载模型、不自动升级）→ 双击实例进锁定视图 →「升级」→ 选目标版本（默认最新，可改；如 v3 选 v6、v4 选 v7，跳过 v8）→ 看差异、读者影响与内嵌变量变化 → 新增/改向端口手工绑定（可点「复用同名绑定」预填同方向、唯一、可见且未占用的旧变量；输出填已有可见变量名即沿用，确实新建才填新名；升级草稿可复用，作用域见 `library.md`「复用输出与作用域」）→「重新预览」→ 手工核对目标版本、每个新端口绑定与错误提示已清 →「确认升级」→ 用户 Ctrl+S 保存 | 只替换该实例，其余钉原版；同 `portId` 同方向保留绑定（不按顺序硬接），portId 全换时旧端口 id 不回传；缺算子/指纹不符/需绑定/输出读者未解决则阻止；确认只改内存，用户保存才写模型+索引；live 不能升级，不手改索引。 |
| 编辑副本 | 锁定视图 →「编辑副本」→ 确认/填写副本名 | 父作用域新建**未绑定**普通副本（默认 `<名>_copy`），旧输出分配新父层变量并改写引用；原实例/原输出/外部读者不变；不共享定义，可再发布。 |
| 解除关联 | 锁定视图 →「解除关联」→ 确认 | 只去绑定、原位保留可编辑快照；图库与其他实例不变；之后是普通子图，可编辑/保存/发布。 |

**失败与恢复**：发布失败不改图库/模型；插入、升级、解除、编辑副本的预览失败、取消、应用失败都不改模型与绑定；令牌过期/基线变化/冲突需重新预览。保存先写模型再写索引：「模型已保存，绑定未保存」时模型已新、索引仍旧——别重做编辑或回退模型，再保存幂等补写；重开时旧索引摘要不符整份忽略并提示，快照保留为普通子图，**不要手改索引配摘要**。仅元数据保存失败则保留上次绑定、重试。图库缺失/改名/移动：索引有效则模型照常加载/编辑/保存、仅禁升级、可解除；只有同 `moduleId+version+definitionDigest` 找回才恢复升级，指纹不符不算找回。索引丢失/损坏：快照仍在、不猜绑定，重新钉版只能由用户在网页经官方「插入」或发布新版。误改/误删：以整组文件（主件+三伴随）的既有副本为准，先停服、由用户决定恢复；无绑定模型可用 `variai_edit.py apply` 的备份恢复流程；绑定模型用旧 `variai_edit.py apply` 被拒，内嵌/绑定值走 `VariAI.exe library`（`library.md`），无脚本自动覆盖索引的恢复路。

## 7. 错误与边界速查

| 现象/关键词 | 处理 |
| --- | --- |
| `unknown-op` | 完整 ops 候选缺条目/`name`≠`def`/拼错；全新模型须带完整 `--ops`；离线不能靠 `--import`。 |
| `…ops.json:行:列`、“算子 X 的定义无效” | 源码语法/限制/类型错；按行列改源码后重做完整候选 + preview。 |
| `broadcast` 的 `arity` / `unsupported` / 广播或预算错 | 旧/固定/新模式须传 2–64 个 shape；带 `ports` 的单个 shapes 序列实际 1–64，空序列或单个 shape 不算序列报 `arity`；关键字、`*` 展开、把同名普通值当函数调、任意函数 → `unsupported`；数字/`ints` 参数不能作 shape；不相容/符号超限报在 `broadcast` 调用节点行列。不要用 `max` 或逐对规约替代；修源码后重做完整候选 + preview。 |
| `reshape` 报总量不守恒 / 非整除 / 无法证明 / 多个 `-1` | 检查 `x` 形状与 `target_shape`：只允许一个 `-1`；目标中除单个 `-1` 外的每一项都须证明为正（`B - 1`、`B // 2` 可能为 0，证不出即报错）；无 `-1` 须能证明输入与目标总乘积相等；有 `-1` 须能证明其余维乘积为正且整除输入总量（`[2,3,4]`→`[5,-1]` 非整除；`[B,N]`→`[2,-1]` 无法证明）；不猜、不向下取整，输出不能残留 `-1`；错误带 `reshape` 调用源码行列。`dims` 参数只逐项校验，`[-1,-1]` 能存进模型，调用时才报错。修源码/参数后重做完整 `--ops` 候选 + preview。 |
| `算子定义 ops[i].description` / `.paramDefs 无效` / `.ports 无效` | 说明非字符串/`null`/>4096/孤立 surrogate，或 `paramDefs` 类型/字段/范围/choices/required 坏值/重名/超 64 参数，或 `dim` 不含符号/超 500 字符或 200 节点/含调用、`**`、属性、索引/常量除零、`dims` 超 64 项或项非法（错误带参数名与元素下标），或 `ports` 缺/多键、模式错、非严格整数、越界（输入 fixed 0..8、每侧上限 64、输出 dynamic min≥1）、`matchInputs` 不可能有正输入、`param` 未声明或非 `int`；按消息修正完整 ops 候选后 preview（build 本地即拒，不会调用 checker）。 |
| 端口数量不符/超界（原生 `arity`，离线 `map` 为 `wire`） | 叶模块 `inputs`/`outputs` 数量与 `ports` 的 fixed count、dynamic min/max（`null`=上限 64）、`matchInputs` 或解析后 `param` 值不符；检查实例数组与参数值，不截断、不绕过多写；改数组/`params` 或换算子后重新 check/preview。 |
| `param` 错（未知参数/缺必填/类型范围/引用不在直接上级/根级引用/内置叶用 params/axis 非整数） | 对照 `map` 的 `paramDefs`/`params`/`resolvedParams`/`ops_meta` 与 `model-v2.md` 参数节；补定义、给全必填值、把引用改到直接父级声明或显式逐层传递、不物化默认值；修候选后 preview。 |
| 自定义算子 `params` 当成 `fields`/端口 | 叶子 `params` 只绑定算子 `paramDefs`（不占输入端口）；`ShapeOp.params` 属性仍是位置输入参数名，定义在 `op.param_defs`；`/api/ops` 不把内部 `params` 暴露为普通 `fields`，旧预览 `params` 仍表示输入名。 |
| `axis` 引用的参数类型不对/未声明 | `axis:{"$param":"axisParam"}` 只能引用包含该模块的子图所声明并解析为整数的参数；根级只能字面 int；不让引用跨级或物化。 |
| `modules.<节点>`“无法证明条件/大小关系” | 符号比较或 `min/max` 无法证明；用 `len`、结构相等或固定具体形状，不猜。 |
| `error` 以 `布局无效: ` 开头 | 布局候选无效（版本/重复键/非有限数/未知字段/坏键/引用不存在/端口不一致或越界/边界线/`model` 指纹/过大/嵌套/BOM/UTF-8）；按 `issues` 修。 |
| warning“原模型布局与新模型结构不兼容…” | 继承旧布局失效或含边界线，整份省略；要保留另写完整 `--layout`。 |
| `草稿旁存在子图绑定索引`/`存在子图绑定索引` | 绑定模型离线拒绝；交网页，不删索引。 |

底线：`check`/preview 只验结构、连线、符号形状；布局由 build 的严格校验负责；绑定与版本只有网页/服务说了算；数值与张量语义无离线工具执行。`check` 通过 ≠ 数值正确 ≠ 布局有效 ≠ 绑定有效。示例路径/模型名/指纹/TOKEN 均为占位，一切由脚本派生。
