# VariAI 模型构建经验（用户经验总结）

> 用户对 VariAI 建模与迁移的一贯要求。**建模 / 迁移 / 改算子之前先读这一篇。**

**读法**：`[通用]` 适用于任何模型；`[wt_causal_route]` 只记录该项目当时的选择与数值，**不是其他模型的默认值，不要硬编码**。通用规则见 §二，该项目的项目选择与数值见 §三。

**算子可用性**：引擎**内置只有** `add / sub / mul / div / concat / split`；`broadcast(...)` 是受限形状 DSL 的函数，不是模型算子。`matmul` / `where` / `expand_dims` / `transpose` / `sinusoidal` 等只是具体模型/库注册的形状算子，**不保证新模型已注册**——先查 `ops_meta` / `.ops.json` / 库；缺时按阶梯并经用户同意才最少注册（§二 A.4–A.5）。

## 一、三个基本构件（通用）

### 1. 算子（op）—— 最小计算单元，负责形状语义

- 写法：叶模块 `{"op": "<op名>", "inputs": [...], "outputs": [...]}`（例：已注册的 `matmul`）。分两种：
  - **内置算子**：只有 `add / sub / mul / div / concat / split`，引擎自带，直接写 op 名即可，**不要另造**；
  - **自定义形状算子**：在 `.ops.json` 里注册（`source` 是受限 Python DSL + 端口/参数定义），用于内置表达不了的计算。
- **功能**：给输入形状 → 推出输出形状，并**核验**输入是否合法（不满足就报错；无法证明的条件也报）。它是 *形状层* 的：不执行数值计算。
- **在模型中的作用**：整张图的每一根线、每个张量的形状都由这些规则推导出来；`check` 以形状规则为准。所以「**基础算子都需要负责形状推断和核验功能**」——没有只会“透传形状”的算子。
- `[wt_causal_route]` 既有形状算子示例（是否可用取决于当次模型/库）：`matmul` 用受限 DSL 的 `broadcast(a[:-2], b[:-2])` 算 batch 广播并由 `a[-1]==b[-2]` 核验内维；`where` 按尾轴广播校验 cond；`concat` 核验非拼接轴一致。

### 2. 子图（scope）—— 把模型分块，让单层更简单、更好懂

- 就是**没有 op 的嵌套作用域**：`{"variables": {...}, "modules": {...}, (description/paramDefs/params)}`。
- 词法作用域：变量先在当前层找，再找外层；子图的私有变量不泄漏到外面（同名可遮蔽）。
- **作用**：把一大块逻辑收进一层（如 `wt_causal_route` 的 `spacetime_block`、`time_attn_ego`、`event_attn_other` 等），单层只看到少数节点/变量 → **简化单层模型**，**方便人读图、理解结构**；也让同一类子块可以对齐/复用。
- 边界变量归声明它的外层作用域；子图可声明 `paramDefs`/`params`（子图级参数）。

### 3. 组合模块（library）—— 复用常用计算逻辑，内嵌变量当参数

- 发布到**图库**的版本化复用子图：有带 `portId` 的 interface（inputs/outputs）、`paramDefs`、snapshot、`embeddedVariables`；`wt_causal_route` 当时的库里有 **Linear**、**Embedding**、**Attention**。
- **作用**：把常用的计算逻辑（如线性投影、类别 embedding、attention）固化成一份可复用定义；每个实例只钉版本 + 绑定端口（`instanceId`/`version`/bindings）。
- **内嵌变量（embedded）视为参数**：`Linear` 的 `w [d_in,d_out]`、`Embedding` 的 `e [类别数,128]` 等，按实例用 embedded-values 给 shape —— 相当于这个实例自己的参数表；实例间互不影响。
- 实例是带快照的子图，端口用 `bindings` 连到模型里的变量：`library insert preview/apply`（或 live insert）；`library inspect` 看绑定。
- 迁移思路：**能写成「组合模块 + 参数」的算子就迁成库模块实例**（`wt_causal_route`：linear→Linear、embedding→Embedding、attention→Attention）；迁移后删旧算子按 §二 A.6 先确认无引用并获授权。

## 二、通用实操要求

### A. 自定义形状算子

1. **必须做形状推断 + 核验**：输出形状要算对；维度不满足要报错（「无法证明条件」「无法广播」之类）。
2. **算子要泛化**：按一般规律写（轴/维度用参数表达），**别为某一个调用点硬编码特例**；可调行为用 `paramDefs` 参数 + 默认值，保持旧用法向后兼容。
   - 反面教材：`flatten_pairs` 曾写死 `len(a)==4 and a[3]==64 → (a0,a1,a2*a2,a3)`（只能 N_o² 配对）；现泛化为纯 `axis:int`（默认 1）合并相邻两轴 `a[axis]*a[axis+1]`——**不允许保留 square 之类的特例分支**（用户明确否决）。例：`axis=1`（默认）把 [B,H,N_o,128]→[B,H*N_o,128]、[B,H,N_o]→[B,H*N_o]；五维 [B,H,N_o,N_o,64]→[B,H,N_o*N_o,64] 必须 `axis=2`，不能都靠默认轴。
   - 受限 DSL 现允许负整数字面量作数值比较/算术操作数（如 `if d == -1:`、`axis == -1`），但负数字面量仍不能直接作形状元素/输出维度（字面量 `(2, -1)` 仍拒绝）；`-1` 占位只经 `dims` 参数交给显式内建 `reshape(x, target_shape)` 推断（内建无需单独注册，自定义算子可命名为 `Reshape`、避免与目录已登记项重名；不按算子名硬编码；`target_shape` 是 `paramDefs` 参数而非形参；目标中除单个 `-1` 外每项须证明为正，非整除/无法证明/多个 `-1` 带行列报错，不猜、不取 floor）。详见 `assets.md` §3 与 `modeling.md` 配方 L。
3. **维度比较按广播规则**：尾轴对齐，逐维「相等 or 某边为 1」→ 取广播结果。**在形状算子源码里用受限 DSL 的 `broadcast(...)`**（原生 `shape.broadcast_shape`）；不要手写 for 循环、不要用 max 逐对比较。
4. **尽量少创建算子**：先看内置能不能做（仅 `add`/`sub`/`mul`/`div`/`concat`/`split`），再查当前模型/库已注册算子（`ops_meta`/`.ops.json`/库；`wt_causal_route` 当时有 `matmul`、`where`、`expand_dims` 等，**别的模型不保证有**）。已有算子能表达的就不留自定义算子——`wt_causal_route` 的 `concat_feature`→内置 `concat`、`embedding_add`→内置 `add`、`linear_w`→已注册的 `matmul`。
5. **创建新算子必须事先取得用户同意**。
6. **清理要确认**：不再被引用的自定义算子要**删掉**，但 `map` 的 no-reader 只说明本图没有读者（变量可能是图输出/边界），**不代表可删**；先确认用途、无引用并取得用户批准再删（迁移后同样）。算子 `description` 要与实际规则一致、别过时。
7. 只做形状层抽象，不执行数值；新端口模式要写 `ports`（dynamic 输入/固定输出等）、`paramDefs` 写对。

### B. 子图

1. 一个阶段/一类逻辑一个子图，**名称清晰** + `description` 说明它在算什么（读图的人先看到它）。
2. 子图内部只放它自己的变量；跨边界的变量放外层（外层声明、子图引用）。
3. 子图也可以用 `paramDefs`/`params`（参数可以引用直接父级的参数）——嵌套要逐层显式传。
4. 迁移/改动后别让子图变成「空壳」或丢失描述。

### C. 组合模块（library）

1. 常用计算逻辑用组合模块复用（Linear / Embedding / Attention …）；**内嵌变量作为参数**（每实例 shape 可不同）。
2. **语义要分清**：`Embedding` = 离散类别 one-hot 查表；`Linear` = 连续特征的线性投影（两条虽然底层都是 matmul，但输入语义不同，不能混用）。
3. 模块内部用当前模型/库可用的基础算子搭（`wt_causal_route` 用 matmul / transpose / where / expand_dims…），端口固定、有 `paramDefs`（如 `order`）与 description；**不假设其他模型已注册这些算子**。
4. 迁移完成 → 按 A.6 确认无引用并获授权后删掉原自定义算子；`bindings` 数要与实例对得上。

### D. 模型数据与收尾

1. 类别 embedding 要按类别 one-hot 查表，不要拿无关的数值列直接 matmul（`wt_causal_route` 的 `other_role` 不是车型——具体列与维度见 §三）。
2. 清理无用的 / 同名重复的 root 变量（no-reader 的重复声明；仍先确认用途/批准）；别堆冗余节点。
3. 尽量直接：能一次 `add` 不拆两段（内置 add 只有 2 进 1 出，只能拆两段）；能用内置 `concat` 就别自定义。
4. 改模型时：绑定模型（有 `.subgraphs.json`）不能手改索引/摘要——走 `library` 通道或 live；**有「AI 实时协作」会话时必须走 live**（画布实时可见）；无会话时不得自动回落离线（先请用户开启，或用户明确改用离线）；不要手改 `.subgraphs.json`。

### E. 流程与安全

1. 加算子 / 大改动前先说明并征得同意；清理前按 A.6 确认无引用与授权。
2. **验证按状态**：离线改完用 `check`（`ok:true`、shapes）、`library inspect`（bindings、warnings）、必要时 `map` 查 no-reader；**live 改完只用 `snapshot` 重新读取，复核内存里的 doc/shapes/scope_shapes/bindings——不要用读盘文件的 `check`/`library inspect`/`map` 误验未保存状态**。
3. **live**：只改画布内存（`dirty:true`），**需用户 Ctrl+S 保存**（AI 不保存）；live 不能发布/升级/改内嵌值，不能与离线写盘并行。**没有会话不得自动回落离线**；只有用户明确说改用离线，才走离线流程。
4. **离线写回**按入口：已停离线原件走 `variai_edit.py preview` → 明确授权 + Ctrl+S 保存并停服务 → `apply --stopped`；新建走 `variai_build.py preview/apply --expect`；绑定模型走 `VariAI.exe library ... preview/apply --stopped`（均先预览校验、再授权，详见 `SKILL.md`）。**不要用 serve 的 `/api/model` PUT + save 写回，不要手改索引/伴随/摘要**；不探测/结束进程。
5. 改动尽量小、可回滚（备份/临时候选）；**不强制 git**——只有用户明确要求时才提交，不要自行暂存/提交。文件描述随改动更新。

## 三、`wt_causal_route` 的项目选择与数值（不是通用默认）

> 下列宽度与语义只属该项目，换模型按用户给的值，不得照抄。

1. **Q/K/V 三套独立 Linear**：各自 `w [128,128]`——不能同一个 x / 同一矩阵同时当 Q、K、V（time_attn 的 qkv 曾因此拆成 q/k/v）。
2. **Embedding 按类别 one-hot 查表**：车型 vehicleID → `other_vehicle_oh [B,N_o,8193] @ E [8193,128]`；队伍 teamID → `other_team_oh [B,N_o,3] @ E [3,128]`。不能拿 `other_role` 的数值列直接 matmul（不是车型）。
3. **正弦位置编码**：`sinusoidal(p_safe/o_safe, num_freq=8)` → [B,N_o,H,32]/[B,H,32]（每坐标 8 频段 sin/cos）→ concat mask → [..,33] → Linear `w [33,128]`。
4. team/vehicle embedding **相加**到 other_init（加性）；保留 `event` 分支（与 kill 掩码双路并存），`eventType` 为后续 event 类型预留。
5. 迁移用 Linear / Embedding / Attention 库模块；内嵌变量 `w [d_in,d_out]`、`e [类别数,128]` 按实例给 shape；内部用 matmul / transpose / where / expand_dims（可用性见开头）；固定端口 + `paramDefs`（如 `order`）+ description；完成后按 A.6 删旧算子并核对 `bindings` 数。

## 四、组合模块命名与版本

> 命名与 Attention 约定仅**本项目约定**，不是引擎通则；库版本号必须从 1 起、按 1..N 连续（引擎校验）。换模型/图库时以用户要求与实际 `show` 为准。

- **模块名 = 功能的身份**：只有实现**相同功能**的模块才能同名（同名下的多个 version = 同一功能的不同实现/修 bug）。**不同功能必须不同名字**，不能塞进同一名字的版本链——`Attention` 与 `CrossAttention` 要分开，不能共用一个名字做版本管理。
- 同一名字的版本间，接口（端口）可以新旧不同（保留旧版本兼容），但**语义/公式必须是同一个功能**；若语义/公式变了（如加/去 bias、改成 score-mask、换成另一种 attention），应另起名字，或**统一成一个设计**后只保留那一个，不得混成同功能的多版本。
- **本项目约定：所有 Attention 统一带 `bias` 端口**（score bias）——只保留带 bias 的 Attention 模块，不再设「无 bias 版」的 Attention 变体；所有 attention 实例都走同一个带 bias 的模块。
- **引擎规则（非项目特例）**：库版本号从 1 起、按 1..N 连续递增，不能挖空。
- **重建/重编号只是需用户单独授权的迁移规划**：版本太多或功能混名时，可提出重建 library（各模块只留当前有效定义，重编号从 1 起）并同步调整 bindings 的 moduleId/version/moduleName 的迁移计划；须先说明计划、确认可行性并取得用户单独授权，**不承诺 library 有改编号或批量换绑定命令**。**禁止自动改库、自动删旧版本、手改绑定或索引**；实际写回只走经确认可用的 `library` 受控入口（预览→授权→apply）。
