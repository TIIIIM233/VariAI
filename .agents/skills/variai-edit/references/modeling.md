# 独立建模与编辑配方

字段与语义见 `references/model-v2.md`，自定义算子/布局/绑定见 `references/assets.md`，命令与安全规则见 `SKILL.md`；本文件只讲「从零怎么写」「已有模型怎么改」。

## 一、从零建模

1. **定接口**：列出用户确认的输入（名字、`dtype`、`shape`）、输出期望符号形状与要做的事；缺信息问。按功能拆子图（一个分支/阶段/可复用块一个）；数据输入、输出和分支参数声明在根（外层），块内临时量放子图私有 `variables`。
2. **写完整 v2 草稿**：`version:2`+`variables`+`modules`；所有端口变量必须在该作用域或外层声明。变量体是 `dtype`+可选 `shape`；只给输入形状与用户约束写 `shape`（pin），中间量与输出不写，看 `shapes`。可仿 `examples/branches.json`：根 `x[B,N]` 与 `left_scale`/`left_bias`/`right_scale`/`right_bias`；`Left`/`Right` 各私有 `t`、各含 `scale`(mul) 与 `bias`(add)；根 `join=concat(axis=1)` 得 `y[B,2*N]`。
3. **预览→授权→apply**：`variai_build.py preview DRAFT --out DIR --checker EXE`（`DIR` 父目录已存在、自身尚不存在；preview 不建目录）→ 读 `ok`/`issues`/`warnings`/`shapes`/`diff`/`files`/`token`；有 issue 改 DRAFT 重 preview → 用户明确授权后同参数加 `--expect TOKEN` 执行 `apply`（无需 `--stopped`，只新建不覆盖）。例：`branches.json` 应 `issues:[]`、`shapes.y==["B","2 * N"]`。
4. **伴随件**：仅当内置与已有形状算子都不够且用户同意，才在独立 `OPS` 文件写完整 ops 候选（`{"version":1,"ops":[{"name":"…","source":"def …"}]}`，不执行源码，EXE 校验）；布局用完整 `--layout` 候选；格式与雷区见 `assets.md`。以旧模型派生时加 `--from MODEL --base BASE`（必须成对；`BASE` 来自 inspect）：未给 `--ops` 沿用旧 ops，给了整份替换；未给 `--layout` 时旧布局不兼容会整份省略并 `warnings`；带绑定索引的原件/草稿拒绝。新建模式不能给 `--base`。完成后在 VariAI 重开确认。

## 二、改已有模型（map → plan → edit → preview → apply）

小改（改一个字段/axis/声明）：把 `MODEL` 字节复制到私有临时目录成同名 `NEW`，定点最小编辑，再按 SKILL 走 preview/apply。结构改图（增删、封装、改名、复制）用计划，便于复核与回滚：

1. `map MODEL` 只读导航（不推导形状、不写）：`BASE`（=inspect 的 `b1-`）、`bound`/`read_only`、`ops`/`ops_detail`、`scopes`（先序，每项 `path`、`variables`、`modules`、`boundary`、`captures`、`shadowed`、`missing`）；`variables.<名>` 带 `pinned`/`shape`/`scope`/`shadows`/`readers`/`writers`（读写者按词法解析到最近声明）；`modules.<名>` 的 `kind` 为 `op`/`scope`；`wires`、`scopesByPath`、`issues`、`structure_ok`。`ok:true` 只表示地图生成；结构问题看 `structure_ok`，形状以 preview 为准。
2. 写 `PLAN`（JSON 数组，按序；每步可选 `"scope": ["子图",…]`，默认 `[]` 根；路径段须已存在且是子图）；`variai_graph.py edit MODEL --base BASE --plan PLAN --out NEW`。`NEW` 须在模型目录外、父目录已存在、自身不存在、`.json`；独占创建；链接/同路径/伴随名/备份/源目录内拒绝；绑定模型拒绝。读 `ok`、`candidate`、`applied`（created/replaced/rewritten/moved…）、`warnings`、`validated:false`、`structure_ok`：`edit` 不做原生校验，结构有问题仍可能写候选（`structure_ok:false`+warning），计划应用后若模型没有任何实际改动（候选与原模型语义相同）会直接拒绝且不生成候选（判定按语义，不是字节）。
3. `preview`：`variai_edit.py preview MODEL --candidate NEW --checker EXE --base BASE`；有 issue 修计划/候选后重新 edit/preview；`BASE` 变了重新 map/inspect。通过后按 SKILL 获授权、确认用户保存并停服，再 `apply --stopped --expect TOKEN`。

## 三、`edit` 操作表

| op | 字段 | 行为 |
| --- | --- | --- |
| put | `kind`=`variable`/`module`、`name`、`value` | 当前作用域新建/整体替换，不改接线。variable 的 value 是完整变量体（`dtype`、可选 `shape`；去掉 `shape` 即取消 pin）。module 的 value 是完整算子对象或完整裸作用域 `{variables,modules}`；改 axis/连线用 put 提交完整新值。`scope` 须已存在。新增变量若遮蔽外层同名并捕获引用、或接上原本未声明的同名引用，只给 `warnings`（显式新增，请确认是否预期）。 |
| delete | `kind`、`name` | 删除已存在项；**不改接线**。删变量若仍有引用：`warnings` 会说明——悬空部分「将悬空为未知变量…原生校验会报 wire」；若外层有同名声明，部分引用会「静默回落到外层同名声明…不会自动改接」。此时候选可能仍 `structure_ok:true`，必须读 `warnings`；通常先 `put` 改接再删。 |
| rename | `kind`、`name`、`to` | variable：改当前层声明，改写本作用域及后代中解析到该声明的端口引用（遮蔽的不动）。拒绝：`to` 已在当前层存在；改名会意外捕获现有引用（原本指向外层的 `to` 被新声明捕获）；**反向捕获**——原声明的引用改名后会落入后代同名私有声明（后代遮蔽/阴影；如 branches 示例 `x→t` 被拒，因两个分支都有私有 `t` 且引用外层 `x`）。后代有同名私有声明但未引用原声明则允许。module：只改当前层键名。 |
| group | `name`、`members`、可选 `private` | 把当前层 members 模块（非空、唯一）封进新子图 name（插在首个成员处）；`private` 列出的当前层变量迁入子图。只能迁入当前层声明变量；被成员外引用或外层边界变量拒绝；未被成员引用而列入只 warning。未列的局部量留外层成为捕获边界（仅成员内读写而未列会 warning）。 |
| release | `name` | 拆当前层子图一层：私有变量与模块移回当前层，嵌套子图保留；边界不动。重名/捕获避让 `_2`、`_3`…，也会跳过会被内部后代同名声明捕获的候选名（如 `q_2` 被嵌套子图私有占用则用 `q_3`）；改写子图内引用并返回 `renamedVariables`/`renamedModules`。 |
| solve | `value` 布尔 | 仅根；true 设顶层 `solve`，false 移除；不改声明，可解性以 preview 为准。 |

计划步骤有字段白名单与存在性校验；任一步失败会中止整份计划且不写候选；至少一步。

## 四、配方

**A. 改配置/轴**：`[{"op":"put","kind":"module","name":"join","value":{"op":"concat","inputs":["left_out","right_out"],"outputs":["y"],"axis":0}}]`。put 整体替换，op/inputs/outputs/配置要写全；若 `y` 被 pin 成旧形状，需同步改/删 pin（或按用户意图改形状并考虑 solve）。preview 应得 `y=["2 * B","N"]`。

**B. 联动新增分支**（在示例中加 `Middle`，`y`→`[B,"3 * N"]`）：
```json
[
 {"op":"put","kind":"variable","name":"mid_scale","value":{"dtype":"float32","shape":["B","N"]}},
 {"op":"put","kind":"variable","name":"mid_bias","value":{"dtype":"float32","shape":["B","N"]}},
 {"op":"put","kind":"variable","name":"mid_out","value":{"dtype":"float32"}},
 {"op":"put","kind":"module","name":"Middle","value":{"variables":{"t":{"dtype":"float32"}},"modules":{"scale":{"op":"mul","inputs":["x","mid_scale"],"outputs":["t"]},"bias":{"op":"add","inputs":["t","mid_bias"],"outputs":["mid_out"]}}}},
 {"op":"put","kind":"module","name":"join","value":{"op":"concat","inputs":["left_out","mid_out","right_out"],"outputs":["y"],"axis":1}}
]
```
新边界变量在根声明；私有 `t` 写在 `Middle.variables`；最后 join 改三输入。preview 应得 `y=["B","3 * N"]`。

**C. 联动删除**：从三分支删 `Right`：先 `put` join inputs 为 `["left_out","mid_out"]`，再 `delete` module `Right`、变量 `right_scale`/`right_bias`/`right_out`。delete 不改接线——只删 Right 不先改 join 会留未知变量 `right_out`（preview 拒）。两分支示例不能只删到剩一个 concat 输入（至少 2 个）；要单分支需同时换算子或重接。删模块前确认输出无人读，删变量前确认无读写者；删子图模块会带走其私有变量。

**D. 遮蔽重命名**：设根 `b` 被根 `out` 与子图 `S.u` 读取，`S.a` 是 S 私有（`scope:["S"]`）；`S.captures` 含 `b`；若局部与外层同名，`variables.<名>.shadows`/`scopes[].shadowed` 标出遮蔽。根执行 `rename b→beta`（scope 省略）→ `rewritten:2`：S.u 与 out 都改；S 私有 a 与遮蔽同名引用不动。在 `S` 内 `rename a→b` 会被拒：S.u 现在读根 b，新局部 b 会捕获它；先改接或换名（如 `local_scale`）。`rename kind:module` 只改当前层键名（模块路径变化会让布局键失配）。**反向捕获**例：根 `rename x→t` 会被拒（`Left`/`Right` 各有私有 `t` 且都引用外层 `x`，改名后引用会落入各自的 `t`）；若后代虽有同名 `t` 却没有引用外层 `x`，则允许。

**E. 封装/释放**：`[{"op":"group","scope":["Left"],"name":"Affine","members":["scale","bias"],"private":["t"]}]` → Left 下 `Affine` 子图（私有 t，scale/bias 迁入）；边界 x/left_scale/left_bias/left_out 留外层。把根边界 `left_out` 列 private 会被拒（不在 Left.variables）；把仍被外部 bias 读的 t 只分给 scale 也会被拒。`[{"op":"release","scope":["Left"],"name":"Affine"}]` 拆回一层；嵌套子图保留；重名/捕获避让 `_2`… 并在返回报告。根层 `group name Branches members ["Left","Right"] private []` 也可行（left_out/right_out 成其输出边界，仍声明在根）。

**F. 复制子图/嵌套**：离线复制是独立副本（共享库/绑定走 assets.md）。复制分支：父层加新边界名（`mid_scale`/`mid_bias`/`mid_out`）；`x` 可共享，私有 `t` 可沿用。一步 `put kind:module` 把完整裸作用域作为 value 放入（内部若有嵌套子图，把其 variables/modules 放进对应 modules）；put 不自动改旧边界名，先按 map 的 boundary/captures 替换。也可先 put 空子图 `{"variables":{},"modules":{}}`，再用 `scope:["新子图"]` 逐项 put。最后改 join。

**G. solve**：`[{"op":"solve","value":true}]` 仅根；false 移除；只设标志不改声明。preview 若报 `solver-missing`/`unsolved`/`ambiguous`，不算通过；按 model-v2 调整约束或与用户确认。要固化解，按 `shapes` 用 put 改 pin 再 preview。

## 五、子图深度、边界与算子选择

- 按功能切不按层切：分支/阶段/可独立解释的块各一子图；简单线性图保持扁平；通常 1–2 层，确有可复用内部块才再嵌套。
- 边界最小且在外层：只把跨块输入、输出、外部共享参数放边界（声明在块外层）；临时量用私有 `variables`；分支参数按分支命名。不要在外层和子图重复声明同一接线名；私有化用 group private，拆层用 release。
- 遮蔽只在有意时用：兄弟子图各自私有 `t` 正常；子图声明与外层同名的局部变量即遮蔽，先 map 看 shadows/captures；rename 自动按解析处理。
- 少注册、复用定义：内置→子图→已有形状算子→仍不足且获准才最少注册；不为每层/左右/调用点重复注册缩放/加法/拼接/切分；不假称数值计算；现有能用不引入 `--ops`。
- 既有扁平图仅按需改；不顺手重构。改结构会使旧布局键失配（edit 有 warning）：离线新建走 build `--from`+`--layout`，或让不兼容旧布局整份省略并读 warnings；布局/绑定细节见 `assets.md`。

## 六、返工速查

| 现象 | 处理 |
| --- | --- |
| plan[i] 失败、无候选 | 按该步错误改计划（计划无部分落盘）。 |
| edit ok 但 structure_ok:false | 改接/补声明后重新 edit；最终以 preview 为准。 |
| preview 形状冲突 | 删多余输出 pin，或按用户意图改 pin/输入/轴；确认后用 solve。 |
| 未知变量/多写者/环 | map 的 readers/writers/wires 定位；改接线或让边界名唯一。 |
| rename/group 被拒 | 重名/捕获/反向捕获（落入后代同名私有声明）/外部引用/非当前层声明；先改接或换名，只列当前层私有量。 |
| delete 后仍有引用 | 读 `warnings`：悬空→preview 报 `wire`；回落外层同名→不会自动改接（候选可能仍 `structure_ok`）。先 `put` 改接再删。 |
| edit 报没有任何实际改动 | 计划语义上无变化（判定不是按字节）；改计划或无需 edit。 |
| BASE/TOKEN 不匹配 | 原件或伴随已变；重新 inspect/map、preview。 |
| 目标已存在 | 换候选名/换尚不存在的输出目录；不删用户已有目录。 |
| 绑定（bound:true） | 离线 edit/preview 拒绝；交网页处理绑定。 |

只做符号形状自洽的离线建模；数值、布局与绑定以 VariAI 实际打开与用户确认为准。
