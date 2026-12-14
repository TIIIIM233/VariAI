# 计算图审美与形状函数控制流实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 先把示例图与编辑器做成专业、轻盈且好操作的界面，再把网页受限形状函数扩展到可验证的控制流。

**Architecture:** 视觉只改 `src/vari_ai/app/static/`：`layout.mjs` 改横向变量 chip 的列/锚点布局，`routing.mjs` 改 chip 锚点、端口内缩、两端直段与 A 箭头，`app.mjs`/`style.css`/`index.html` 改图元层级与壳层。控制流随后改 `shape_ops.py`，沿用“解析→白名单静态检查→解释数据”的两段式，只加局部量、有界循环与可证明条件；教程/示例进 `index.html`、`app.mjs`、`README.md`。

**Tech Stack:** 原生 HTML/CSS/SVG/ES modules（无构建）、Node `node:test`、Python 标准库 `unittest`；浏览器验收用本机 Playwright + 系统 Edge 的临时脚本（不入库）。

**Spec:** `docs/superpowers/specs/2026-12-14-graph-polish-design.md`

## Global Constraints

- 只在 `.worktrees/variai-flow` 的 `feat/graph-flow` 上操作；不另开工作树/代理、不合并/推送、不碰 8010、不运行任意用户源码、不改 `examples/model.json`、不改 v2 文档/端口顺序/后端求解、不加依赖或构建。
- Task 1 只写前端静态文件、JS/静态测试与浏览器验收；Task 2 才写 `shape_ops.py`、教程/示例/README 与相关测试。只更新被新契约取代的旧断言（见 Spec `2/`3；另外现在允许的 if/for/赋值/比较/len/索引算术拒绝用例改成正例），不删旧能力覆盖。
- 保留所有 DOM id、`data-*`、`graphSignature`/`orderedPorts` 缓存语义、变量整枚点击与拖线、端口点选/拖线/追加/右键移除、框选成组、双击子图、保存重载、浅深主题与旧示例；不牺牲性能。
- 视觉以 A 样稿定稿：只实现 A 箭头，不实现 B 或切换开关；布局用通用列/行/锚点算法，不按 `x`/`gain`/`scaled` 等名字特判。

## Review Focus

1. 拖线/点击仍准：整枚 chip 可点可拖；端口视觉 r5 但透明热区 ≥10；追加 `+` 悬停才现；新箭头不抢 `elementFromPoint`；点选变量→点端口、拖线、右键移除仍成功。
2. 旧图不退化：多列长边、子图边界、重复输入、环/嵌套/草稿布局不交叉/碰撞，长边仍 ≤12 段；缓存签名不被布局临时量污染。
3. 深色/窄屏/文字：暗色下网格、端口、箭头、选中、chip 文字对比清楚；840×740 不横向溢出；横向 chip 名称/形状不截断、不被线压；两级模块标签不挤。
4. 未知符号分支：`B == N`、`B > 0`、`min(B, N)` 必须在比较/调用处定位报错，不能被当作 False/True 或按字符串排序；未走分支里的非法语法也须在注册前被拒。
5. 预算与兼容：64×64 嵌套循环、`size *= size`、大整数必须 `limit` 定位；旧 5 个示例、已有 `.ops.json` 与 `ShapeOp`/HTTP 形状不变。

## File Structure

- `src/vari_ai/app/static/{layout,routing,app}.mjs`、`style.css`、`index.html` — chip 布局、路由/箭头、图元与壳层（Task 1）。
- `tests/js/{layout,routing}.test.mjs`、`tests/test_app_static.py` — Task 1 红绿用例与静态契约。
- `src/vari_ai/shape_ops.py`、`index.html`、`app.mjs`、`README.md`、`tests/{test_shape_ops.py,test_app_server.py,test_app_static.py}` — 控制流与教程（Task 2）。

---

### Task 1: 视觉——横向 chip 布局、柔和连线与轻量界面

**目标：** 命中 Spec `1–4：示例 4 条水平直线 + 2 条柔和 S 弯、零交叉回折；A 箭头同线色离端口边 4px；横向 chip、模块名/算子分级、默认端口弱化；交互/缓存/性能与既有能力不退化。

**Files:** Modify `src/vari_ai/app/static/{layout,routing,app}.mjs`、`style.css`、`index.html`（仅层级/对齐需要）；Test `tests/js/layout.test.mjs`、`tests/js/routing.test.mjs`、`tests/test_app_static.py`。

**Interfaces:** `layout.variables` 项新增 `w,h`（chip h=30，w 按字形估算、封顶 180px，shape 优先留位；渲染直接用）；模块 160×**基高** 64、子图 172×**基高** 68，高度按真实可见有序端口数（含重复、子图边界、草稿、输入/输出两侧）增长：≤2 口用基高，n≥3 时 `max(基高, 32+20×(n−1))`；`routing.mjs` 导出 `PORT_APPROACH=24`、`VARIABLE_LEAD=8`、`MODULE_OUTPUT_LEAD=10`、`MIN_CURVE_SPAN=12`、`PORT_RADIUS=5`、`ARROW_GAP=4`、`ARROW_SPAN=6`、`ARROW_HALF=3.4`、`arrowForRoute(route)->{tip,points}|null`、更新后的 `portY`（单端口居中；≥2 上下内缩 16 等距）；`layoutScope`/`subgraphBoundary`/`modulesInRect`/`orderedPorts`/`graphSignature` 其余契约不变。

- [ ] **Step 1: 写红的布局测试**（`layout.test.mjs`；helper 按 chip 的 `v.w/v.h` 计盒；旧 `a written variable clears...` 去掉 `block.y === y.y`，旧 24px/≤840 断言按 Spec `2 更新）。
  - `example separates variable and module columns left to right`：每项 `h===30`、`w>0`；任一变量与模块的 x 区间不相交；`x.x+x.w===gain.x+gain.w`、`x.x+x.w<scale.x`、`scale.x+scale.w<scaled.x`、`scaled.x+scaled.w<join.x`、`join.x+join.w<y.x`、`scale.x<join.x`；`scaled` 距两侧盒 ≥40；全部盒对净距 ≥24；`width<=940 && height<=640`。
  - `example input variables follow their target port order`：`cy(v)=v.y+v.h/2`，`cy(x)<cy(gain)`、`cy(x)<cy(scaled)`；`cy(x)≈portY(join,0,2)`、`cy(scaled)≈portY(join,1,2)`、`cy(gain)≈portY(scale,1,2)`、`cy(y)≈portY(join,0,1)`；每个示例模块同列输入按端口序；重复输入的 `joinDoc` 两版 layout 仍 `deepEqual`（排序/锚定只看去重后的首次输入位）。
  - `example layout is generic under renaming`：把示例的变量/模块名换掉（保持拓扑与端口序）后，列序、上述 y 顺序/锚定与宽度上限仍成立。旧框选/子图边界断言保留；`node --test tests/js/layout.test.mjs` 应红。
- [ ] **Step 2: 写红的路由/箭头测试**（`routing.test.mjs`；helper 按 chip 左右缘锚点、chip 盒障碍、模块两级标签和新的 `portY` 改写；旧箭头 tip 距离 8 与 `PORT_RADIUS+1` 下限改为 `PORT_RADIUS+ARROW_GAP=9`）。
  - `every route keeps a horizontal 24px arrow lead and natural variable/output tangents`（R1 取代旧的“两端 24px”）：对示例、`chainWithHub()`、成组子图、重复输入，首/末段都是水平 `line`；**入边末段 ≥ `PORT_APPROACH=24`** 且 y 恒等、箭头点都在 `[port.x−24, port.x]` 内；入边起端（变量）≥ `VARIABLE_LEAD=8`；出边起端（模块输出）≥ `MODULE_OUTPUT_LEAD=10`、末端（变量）≥ 8；入边从 chip 边缘中点到端口、出边从端口到 chip 边缘中点（单段直连首尾同一段）。终点/锚点/命中契约不变。
  - `example routes are straight or gentle S curves without crossings or backtracking`：`x→join`、`scaled→join`、`gain→scale`、`join→y` 是单段水平 line；`x→scale`、`scale→scaled` 仅水平 line + ≤2 cubic、首末切线水平、x 单调；全部示例 route 对 chip/模块/文字零违规、x 单调、长度 ≤ 锚点间曼哈顿+40；两条 route（共享端点 16px 邻域外）无交点。
  - `short S arcs stay wide on the real example and dense layouts`（R1）：用真实形状表（dense 的 `8, 16` 推导 shape）排示例与 dense；每个单 S（3 段、1 cubic）弧宽 ≥36，示例 `x→scale` ≥40、`scale→scaled` ≥44，dense `t2→m3`/`t3→m4` 各 ≥40（旧为 4–22px 的竖直小台阶）；入边末段仍 ≥24；零穿盒；箭头不变。
  - `five, six and eight-port merge modules keep every circle, lead and route clean`（R1）：5/6/8 口（含 6 口重复输入）模块高度分别 112/132/172，端口 16 起每 20 一个，路由零违规、不擦邻口、箭头 tip=9 落 24 直段；`subgraph boundary ports grow the box...`：6/8 边界输入子图高 132/172、pitch 20、箭头/走线干净；`eight-output modules grow downward...`：8 输出高 172。
  - `open arrow sits 4px outside the port on the lead`：只实现 A；`points` 3 点（翼 `P−15t±3.4n`、尖 `P−9t`），无 `style/closed` 分支；tip 距端口中心 =9、最近点 ≥9、最远 ≤20、输出边 null、不改 `segments/port`。`node --test tests/js/routing.test.mjs` 应红。
- [ ] **Step 3: 实现布局**（`layout.mjs`）：按名称/形状确定性估算 chip `w`（按字形宽：CJK/全角、W/M、大写等；封顶 180px；渲染直接采用；`chipLabels` 优先为 shape 留位、省略号裁切、完整 title/aria-label），`h=30`；**模块/子图高度由真实可见有序端口数（含重复、子图边界、草稿、输入/输出两侧）驱动**：≤2 口基高 64/68，n≥3 时 `max(基高,32+20(n−1))`；源 chip 列右缘对齐；留白 SOURCE_GAP=72、CHIP_GAP_AFTER_MODULE=64、CHIP_GAP_BEFORE_MODULE=72、TERMINAL_GAP=64、MODULE_PITCH=372，示例宽 ≤940；列内变量按目标端口序（去重首次输入位）与最小中心距 70 排列；多读者锚最右读者（`x` 锚 `join` 输入 0），单读者锚输入（`gain` 锚 `scale` 输入 1），终态锚写者输出（`y` 锚 `join` 输出）；模块 y 由锚点去重叠（矛盾排序按 终态→源→非终态→无锚 逐级放松）；保持子图边界/环/嵌套/草稿确定性与旧 `joinDoc` 全等。
- [ ] **Step 4: 实现路由与箭头**（`routing.mjs`）：`portY` 单端居中、≥2 上下内缩 16 等距（随动态高度给出 20px pitch）；`appendY` 有端口时在盒底外 10px；端口视觉 r5、子图边界 4.6；变量障碍改 chip 盒，锚点改 chip 边缘中点；**R1 新留白契约**：入边末段（箭头端）≥ `PORT_APPROACH=24`，变量端用 `VARIABLE_LEAD=8` 短直段，无箭头输出端用 `MODULE_OUTPUT_LEAD=10`，S 弧至少留 `MIN_CURVE_SPAN=12` 才生成（实际示例 40/46、dense 40/40），直连即整条水平线；通道/bus 两端仍 ≥24 水平直段；无干净候选时扩大通道搜索并按碰撞采样数取最少者，不再无条件取最短；`arrowForRoute` 只返回 A 开放 V（`{tip,points}`，翼/尖按 Spec `3），保留避让与长边 ≤12 段。
- [ ] **Step 5: 实现图元与界面**（`app.mjs`/`style.css`/`index.html`）：变量画横向胶囊（圆点+名称+形状单行，整枚可点可拖，选中 accent 边/soft 底/光环；**长文本 R1：宽度封顶 180、省略号裁切、优先为 shape 留位、完整 `<title>` + `role="img"`/`aria-label`**）；模块画 `.node-name` + `.node-op` 胶囊两级且**随动态高度居中**，子图画「子图」眉题+名称、实线淡底且居中；端口视觉 r5 + 透明热区 10，默认中性、hover/选中/拖线目标才 accent，`+` 默认隐藏；A 箭头用 `<path class="edge-arrow">`（`stroke: var(--edge)`、1.75、圆头圆角），拖线改 accent 实线+目标光环；edge path 带 `data-edge-*` 便于真实 DOM 核对（不改行为）；24px 淡点阵、去装饰虚线；工具栏 52px/右栏 304px（窄屏 264px）、分组小标题+图标/计数+发丝线、32px 控件与统一 hover/focus；保留全部 id、事件、`.selected/.group-selected/.marquee/:focus-visible` accent。
- [ ] **Step 6: 更新静态测试并全量跑绿**（`test_app_static.py`）：箭头规则改 `var(--edge)`+`pointer-events:none`、无 accent/B 样式；新增 `test_variable_chips_module_levels_and_quiet_ports`（chip 单行、`.node-name`/`.node-op`/子图眉题、`.port` 默认非 accent、hover/选中/拖线 accent、`+` 默认隐藏、透明热区、`.variable` 整枚监听）与 `test_graph_marks_are_quiet_and_keep_affordances`（子图/追加/拖线无 `stroke-dasharray`、`#canvas` 24px、选中仍 accent）与窄屏 840 断言（右栏 264、无横向溢出）；R1 新增 `test_port_heights_whitespace_contract_and_accessible_long_chips`（高度/留白常量与分层、非最短回退、居中标签、aria-label、shape 不吞）。跑 `node --test tests/js/{doc,layout,paths,routing}.test.mjs`、`python -m unittest discover -s tests -v` 全绿。
- [ ] **Step 7: 浏览器验收**（临时脚本 + `examples/model.json` 临时副本；1280×820 浅/深、840×740 窄屏；截图 `%TEMP%/variai-polish-*.png`）：示例 4 直 2 S、无交叉回折、1280 下不滚；A 箭头同线色、离端口边 4px、落在直段；chip 名称/形状不截断、模块两级标签不挤、端口默认不蓝且悬停/拖线目标才亮；点整枚 chip、拖线、追加/右键移除、框选成组、双击子图、保存重载全过；仅改选中不重算路由，同机首屏/点击耗时不明显劣化。**R1 追加（`%TEMP%/variai-polish/final-ui`，DPR1 1280×820）**：light/dense/multi/group 实拍；dense 的 `t2→m3`/`t3→m4`/`scale→scaled` 单 S 弧宽 ≥36、入端 ≥24；6 口 merge/split 高 132、8 口 172、6 边输入子图 132，端口 pitch 20 且 r5/r10 不挤；宽字符/长名省略号 + 完整 shape + title/aria-label；旧交互、缓存、焦点、主题不回归。
- [ ] **Step 8: Commit**：`git add src/vari_ai/app/static tests/js/layout.test.mjs tests/js/routing.test.mjs tests/test_app_static.py && git commit -m "feat: polish graph chips, routing, arrow and editor chrome"`

### Task 1 R1 修订记录（task-47，已完成）

- **驱动**：独立复现 `checks/minimal-repro-6port.json` 证明 5 口已重叠、6 口中心距 6.4px，固定 64/68 使端口压住相邻端口并让避让全失败；dense-1280 的 `t2→m3`/`t3→m4` 因两端各扣 24 只剩 4px S 弧，示例 `scale→scaled` 仅 22px。
- **通用高度**：`portDrivenHeight(base, inputs, outputs)` 用真实声明端口（含重复、子图边界、草稿、两侧）→ ≤2 口基高 64/68；n≥3 → `max(base, 32+20(n−1))`。`appendY` 有端口时移到盒底外 10px。标签块居中。
- **留白契约**：`PORT_APPROACH=24` 只钉在入模块箭头端；`VARIABLE_LEAD=8`、`MODULE_OUTPUT_LEAD=10` 给变量/输出端短切向；`MIN_CURVE_SPAN=12` 才生成 S；间距改为 72/64/72/64、列距 372（示例宽 919、仍 ≤940）。通道两端仍 ≥24；无干净候选按碰撞采样数排序取最少者。
- **长文本**：宽度封顶 180、按字形估算；`chipLabels` 先为 shape 留位再裁名称（shape 永不被静默吞掉）；完整 `<title>` + `role="img"` `aria-label`。
- **测试**：JS 新增 7 个（layout 3 + routing 4）回归；浏览器 `final-ui/accept_ui.py` 覆盖 light/dark/narrow/wide/dense/multi/multi8/multisub/group/interact；旧 `checks/layout-routing-check.mjs` 在新契约下 `hardViolationRoutes=0`（其旧 24/24 lead 计数由本修订取代，副本已按新契约验收）。

---

### Task 2: 受限形状函数控制流

**目标：** 在 `shape_ops.py` 支持 Spec `5 的控制流子集；`Flatten` 在弹窗与 README 真实可预览、可注册、可推导；未知符号条件定位报错，所有分支/预算受控，旧能力与模型兼容。

**Files:** Modify `src/vari_ai/shape_ops.py`、`src/vari_ai/app/static/app.mjs`（`OP_EXAMPLES.flatten`）、`src/vari_ai/app/static/index.html`（教程/按钮）、`README.md`；Test `tests/test_shape_ops.py`、`tests/test_app_server.py`、`tests/test_app_static.py`。

**Interfaces:** `parse_shape_op`/`evaluate_shape_op`/`install_shape_op`/`ShapeOp` 签名不变；新增 `MAX_EVAL_STEPS=10_000`、`MAX_LOOP_LENGTH=64`、`MAX_LOCALS=16`（可测试导入）；`ShapeOpError.code` 新增 `"condition"`（无法证明），预算继续用 `"limit"`；`OP_EXAMPLES.flatten={source, inputs:["B, N, M"]}`；`data-example="flatten"`。

- [ ] **Step 1: 写红的解释器测试**（`tests/test_shape_ops.py`；旧拒绝用例中现允许的 if/for/赋值/比较/len/索引算术移为正例，import/while/属性/任意调用等继续拒绝）。
  - `test_flatten_multiline_example_parses_and_evaluates`：Spec 的 Flatten 源码；`("B","N","M")→("B","M * N")`、`(2,3,4)→(2,12)`、`("B","N")→("B","N")`、`("B",)→("B",)`；`test_flatten_install_infers_symbolic_output`：注册后输入 `("B","N","M")` 推导 `("B","M * N")`，无配置字段。
  - `test_locals_assignment_augassign_and_dimension_arithmetic`：`AddOne` `("B","N")→("B + 1","N")`、`(2,3)→(3,3)`；`Grow` 的 `+= (1,)`；`Arith` `("B",)→("2 * B","B // 2","B % 4","B - 1")`、`(5,)→(10,2,1,4)`；`*=` 由 Flatten 覆盖。
  - `test_if_elif_else_and_early_return_cover_rank_branches`：`Rank`（`len(x)` 为 0/1/2/3 分别返回 `()`、`(x[0],1)`、`x`、`(x[0],)`）输入 `()`、`("B",)`、`("B","N")`、`("B","N","M")` 对应命中；`test_for_over_range_len_and_sliced_shape_are_bounded`：`Total`（`for i in range(len(x)): size *= x[i]`）`("N","M")→("M * N",)`、`(2,3)→(6,)`。
  - `test_len_range_min_max_and_boolean_conditions`：`Bucket`（`max(1, min(len(x), 3))`）在 rank 1/2/3 返回 `(1,)`、rank 4 返回 `(2,)`；`and/or/not` 的 rank 用例。
  - `test_symbolic_conditions_require_proof_and_never_compare_strings`：`Pick`（`if x[0] == y[0]: return x; return y`）`("B",),("B",)→x`、`(2,),(3,)→y`，但 `("B",),("N",)` 与 `("B",),(2,)` 抛 `condition`、`line=2,column=8`、消息含“无法证明”；`Small`（`if x[0] < 3`）`(2,)→(1,)`、`(3,)→(2,)`、`("B",)→condition` line2 col8；`EqExpr`（`if x[0] * 2 == x[1]`）`("N","2 * N")→(1,)`、`("N","M")→condition`；`min/max` 不可比符号在调用处 `condition`。
  - `test_all_branches_and_loop_paths_are_statically_validated`：`if True: return x; else: return foo(x)` 注册前 `unsupported`；缺 return 的分支定位 `if`（`shape`）；单分支/零迭代循环后才赋值的局部量与循环变量出循环后使用都用 `name` 定位；`while`、import、属性、字符串、`pass`、链式比较、`break/continue`、`for-else`、`x[::2]`、符号维度作下标或 `range` 边界、形参赋值、元组解包、下标赋值继续拒绝。
  - `test_evaluation_and_size_limits_are_located`：`range(65)`、`range(len(x) * 100)`（rank 3）、嵌套 `range(64)`×`range(64)`、`size=1000000; size*=1000000`、`size=x[0]; for d in x[1:]: size*=size`（rank 12，符号膨胀）、>16 局部名 → `limit` 且带行列；越界/除零定位不变。
- [ ] **Step 2: 实现解释器**（`shape_ops.py`）：把 `_StaticChecker` 扩成语句/流检查（`shape/dim/bool`，`int` 归入 `dim`；所有分支与循环体检查、全路径返回 shape、确定赋值、形参/内建只读、局部名 ≤16）；把 `_Evaluator` 扩成块解释器（返回信号；`_prove_compare` 只按“具体整数或规范化结构相等”判定，否则 `condition`；`for` 进入前算长度 ≤64；步数/整数/符号长度/元组大小用 `limit`；`range` 仅作迭代器；算术经 `resolve_dim` 规范化，保持旧错误码与定位）。全程仍只 `ast.parse` + 数据解释，不 `compile/exec/eval/import`。
- [ ] **Step 3: 更新教程、示例与 README**（`index.html`/`app.mjs`/`README.md`）：加第 6 个按钮 `Flatten · 展平尾维`（`data-example="flatten"`）与 `OP_EXAMPLES.flatten` 的 Spec 多行源码；弹窗步骤改写为新增能力 + “未知符号条件无法证明会报错，不按字符串比较/不随便选分支” + 预算上限，保留“受限 Python 形状函数/不是通用 Python/不会执行任意代码/1–8/行号/预览形状/.ops.json/--import/算子下拉”旧片段；README 替换旧“只支持……”段并加 Flatten 示例、`B, M * N` 与定位错误说明。
- [ ] **Step 4: 更新静态与 API 测试**（`test_app_static.py`/`test_app_server.py`）：示例数 5→6，含 `Flatten`/`def Flatten(x):`/`return (x[0], size)`；教程/README 含 `if`、`for`、`len`、`min`、`max`、`无法证明`、`Flatten`、`B, M * N`、新上限；新增 API 用例：预览 Flatten `["B, N, M"]` → `["B","M * N"]`，预览 `Pick` `["B","N"]` → 400 且错误 `path="第 2 行第 8 列"`、`code="condition"`。
- [ ] **Step 5: 全量 + 真实浏览器验收**：`node --test tests/js/{doc,layout,paths,routing}.test.mjs`、`python -m unittest discover -s tests -v` 全绿；1280×820 浅/深、840×740 窄屏打开弹窗点 Flatten → 预览 `B, N, M` 得 `B, M * N`、`B, N` 得 `B, N`；非法 `Pick` 显示行列并可点击聚焦；注册后算子入两下拉，添加节点连 `(B, N, M)` 输入真实推导出 `B, M * N`；保存/重启后 ops 文件可加载；旧 5 示例仍正常，截图 `%TEMP%/variai-polish-cf-*.png`。
- [ ] **Step 6: Commit**：`git add src/vari_ai/shape_ops.py src/vari_ai/app/static/app.mjs src/vari_ai/app/static/index.html README.md tests/test_shape_ops.py tests/test_app_server.py tests/test_app_static.py && git commit -m "feat: add verified control flow to shape functions"`
