# 图编辑交互 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在已验收的本地编辑器上补齐输入边箭头、子图只读边界的父图显示、空白画布框选、由选区成组子图（自动推断边界）与自定义算子入口提示，保持旧交互、旧测试与浅/深主题。

**Architecture:** 只动 `src/vari_ai/app/static/` 与相关测试、README。纯函数先行 TDD：`routing.mjs` 的 `arrowForRoute`、`layout.mjs` 的 `modulesInRect` 与 `subgraphBoundary`（父图从子图内部读写动态派生只读边界，子图 JSON 不变）、`doc.mjs` 的 `groupModulesIntoSubgraph`；`app.mjs` 负责箭头渲染、只读子图端口、框选手势、高亮/计数与成组提交（沿用 `putModel`/`withDrafts`/`adoptShapes`），`index.html`/`style.css` 只加可折叠帮助、框选/成组控件与状态样式。服务端是最终校验，成组失败不采纳候选文档。

**Tech Stack:** 原生 HTML/CSS/SVG/ES modules（无构建、无 npm）；Node `node:test`；Python `unittest`；浏览器验收用本机 Playwright + 系统 Edge（一次性脚本，不入库）。

**Spec:** `docs/superpowers/specs/2026-12-14-graph-flow-design.md`

## Global Constraints

- 工作树 `<repo>`（基于 `cfd7567`）。只改 `src/vari_ai/app/static/{app.mjs,doc.mjs,index.html,layout.mjs,routing.mjs,style.css}`、`tests/js/{doc,layout,routing}.test.mjs`、`tests/test_app_static.py`、`README.md`；不改后端、`Document` 序列化/算子目录、`examples/model.json`。
- 保留中文、原生离线、无构建、无新依赖、无网络字体；不把 Playwright 或验收脚本入库；不留运行中的服务。
- 旧断言不删不改；旧 168 项 Python + 31 项 JS 必须原样通过。最终 JS 47 项（doc 25、layout 11、paths 4、routing 7）、Python 173 项。
- 保留全部现有 id、类名、legend/可访问名、快捷键（Esc/Delete/Ctrl/Cmd+S）与既有操作；保存仍是唯一强调色实心主按钮，新按钮用普通按钮样式。
- 保留浅/深 token 与图元尺寸（模块 160×64、子图 180×96、变量 24×24、端口 r6、追加 `+` r7）；新增样式只从现有 token 派生。
- **子图边界是只读派生，不写 JSON**：子图对象仍只有 `{variables, modules}`；不得写 `inputs`/`outputs`/`ports`/`op` 等字段；派生的 `inputs`/`outputs` 只出现在 `layoutScope` 的布局条目与 DOM 中。
- **普通跨界输出必须成功**：`writtenInside && !readInside`（无论是否 `readOutside`）是输出，声明留原处、父图派生输出端口；`readInside && !writtenInside`（含共享输入）是输入。只有 `writtenInside && readInside` 且无法私有化（外部也读=扇出、声明继承=成环、子孙仍引用）才拒绝。
- **旧测试陷阱**：`test_save_flushes_and_serializes_through_the_mutation_chain` 断言 `onGlobalKeydown` 中第一个 `"Escape"` 出现在 `documentBusy()` 之前；新增框选 Esc 分支必须放在 `"Escape"` 分支内，且不得在现有 `documentBusy()` 检查前调用 `documentBusy()`。`test_scope_behavior_is_wired` 还断言 `closest("input` 不得出现在 `app.mjs`。
- 固定验收值：框选启动阈值 `> 5` CSS px；箭头尖端距输入端口中心 `8px`（`PORT_RADIUS+2`）、形状任一点距端口中心 `≥ 7px`；示例 `.edge`=6、`.edge-arrow`=4。
- README 只补一句；网页不新增上传/执行 Python 入口；帮助只写文字指引，不添加指向静态服务器未提供的 README 链接。

## Review Focus

1. **父图不断线**：`scale + join` 成组后父图必须显示 `x`/`gain` → 子图 → `y`（2 条入向箭头、子图 2 输入 + 1 输出只读端口）；`scaled` 只在子图内部；保存重启刷新后一致；子图 JSON 无边界字段。
2. **普通输出与共享输入不误拒**：只选 `scale`（写 `scaled`、不读 `scaled`、`join` 外读）必须成功并派生输出端口；`join` 只读共享 `x` 不得被当扇出拒绝；扇出/继承成环/子孙引用必须拒绝。
3. **箭头不抢端口、子图端口只读**：箭头在端口圆外 ≥2px、`pointer-events:none`；叶模块端口命中不变；`.subgraph-port` 不可点/右键/连线，双击进入子图仍有效。
4. **框选坐标与重绘稳定**：滚动、窗口缩放、布局变化后命中不偏；只选当前作用域完整包含的叶子模块；部分覆盖、子图、变量、草稿不计；高亮按名字跟随重排。
5. **Esc 与旧交互**：Esc 优先级为取消拖动 → 清框选（不退出作用域）→ 原有退出/清单选；空白点击 busy 时不打断编辑；旧错误跳转、拖线、子图进入、帮助折叠不挤占右栏。

---

## File Structure

```
src/vari_ai/app/static/
├── routing.mjs   # + arrowForRoute(route)；子图边界边绑定派生端口与障碍
├── layout.mjs    # + subgraphBoundary(doc, path, name)；layoutScope 子图派生 inputs/outputs 与父图边；+ modulesInRect(layout, rect, excluded)
├── doc.mjs       # + groupModulesIntoSubgraph(doc, path, moduleNames, name, drafts = [])
├── app.mjs       # 箭头渲染、只读 .subgraph-port、框选/高亮/计数、groupSelection、Esc/选择清理；文件头注释同步
├── index.html    # 节点组 #op-help；作用域组 #group-count/#group-selection/#group-hint
└── style.css     # .edge-arrow、.subgraph-port、.marquee、.node.group-selected、.op-help、group 行
tests/js/doc.test.mjs      # 追加 9 项成组纯函数测试
tests/js/layout.test.mjs   # 追加 4 项（框选 2 + 子图边界 2）
tests/js/routing.test.mjs  # 追加 3 项（箭头 2 + 子图边界 1）
tests/test_app_static.py   # 追加 5 项 GraphFlowContractTests
README.md                  # 「本地网页」--import 段后补一句
```

---

### Task 1: 箭头、子图只读边界、框选成组与自定义算子入口（单任务整体交付）

**Files:**
- Modify: `src/vari_ai/app/static/{routing.mjs,layout.mjs,doc.mjs,app.mjs,index.html,style.css}`、`README.md`
- Test: `tests/js/{doc,layout,routing}.test.mjs`（只追加）、`tests/test_app_static.py`（只追加）
**Interfaces:**
- Consumes: `layoutScope(doc, path)`、`planEdgeRoutes(layout, nodes, textBoxes)`、`orderedPorts`、`graphSignature`、`edgePathData`、`svgPoint`/`getScreenCTM`、`documentBusy`、`putModel`/`payloadErrors`/`adoptShapes`/`withoutDrafts`/`withDrafts`、`nextSubgraphName()`、`state.path/selected/drafts/docVersion`、图元类与 `data-port-*`。
- Produces:
  - `routing.mjs`: `arrowForRoute(route) -> { tip: {x,y}, points: [{x,y}, ...] } | null`（`route.fromVariable === true` 才返回箭头）。
  - `layout.mjs`: `modulesInRect(layout, rect, excluded = []) -> string[]`；`subgraphBoundary(doc, path, name) -> { inputs: string[], outputs: string[] }`；`layoutScope` 的子图布局条目附 `inputs`/`outputs`，并产生父图边。
  - `doc.mjs`: `groupModulesIntoSubgraph(doc, path, moduleNames, name, drafts = []) -> newDoc`（非原地；失败抛带中文路径的 `Error`；返回子图只有 `variables/modules`）。
  - DOM 钩子：`#op-help`、`#group-selection`、`#group-count`、`#group-hint`、`.marquee`、`.node.group-selected`、`.edge-arrow`（`data-arrow-module/kind/index/port`）、`.subgraph-port`（`data-port-module/kind/index/append="false"/derived="true"`）。
  - `app.mjs`：`groupSelection()`、`renderGroupControls()`、`startMarquee/onMarqueeMove/onMarqueeEnd/cancelMarqueeDrag`、`clearMarqueeSelection()`、`currentScopeDraftNames()`；`busyMessage()` 支持 `state.putKind === "group"`（「正在由选区建子图…」）。

---

- [ ] **Step 1: 写纯函数失败测试（红）**

**`tests/js/doc.test.mjs`**：import `groupModulesIntoSubgraph`；追加 9 项（fixture 用 `emptyDoc/addVariable/addModule/addSubgraph`；每个失败用例先快照并在抛出后断言 doc 不变）：

1. `grouping moves selected modules and infers inputs, outputs and private variables`：示例文档（`x/gain/scaled/y`，`scale=mul(x,gain→scaled)`，`join=concat(x,scaled→y,axis:1)`）根选 `[scale,join]` 建 `block`。返回新文档且原 doc 不变；根 `variables` 仅 `x,gain,y`、`modules` 仅 `block`；`block.variables.scaled` 深等于 `{dtype:"float32"}` 且无自有 `shape`；`block.modules` 顺序 `scale,join`、字段/端口原样；`x.shape` 保留 `["B","N"]`；`Object.keys(block).sort()` 为 `["modules","variables"]`（无边界字段）。
2. `grouping rejects fan-out when an outside module reads a private variable`：`x,t,y,z`；`a=add(x,x→t)`、`b=mul(t,x→y)`、`c=add(t,t→z)`。选 `[a,b]` 建 `block` → 抛出，消息含 `top`、`t`、`c` 与「选入」提示；对照选 `[a,b,c]` 成功，`block.variables={t}`、根 `x,y,z`、`block.modules` 为 `a,b,c`。
3. `grouping rejects a private declaration inherited from an outer scope`：根 `x,q,y` + 子图 `outer` 内 `a=add(x,x→q)`、`b=mul(q,x→y)`。`path=["outer"]` 选 `[a,b]` 建 `inner` → 抛出（成环/无法私有化），消息含 `top › outer`、`q` 与「外层/当前作用域」；对照 `addVariable(doc,["outer"],"q",...)` 后就地声明，同一调用成功，`outer.modules.inner.variables.q` 存在、根 `q` 仍在。
4. `grouping rejects a private declaration still referenced by a descendant scope`：根 `x,t,y` + `a`、`b` + 子图 `block` 内 `probe=add(t,t→[])`；根选 `[a,b]` 建 `group` → 抛出，消息含 `top`、`block`、`t`。
5. `grouping allows a private declaration shadowed inside a descendant scope`：上例 `addVariable(doc,["block"],"t",...)` 使 `probe` 读块内 `t`；根选 `[a,b]` 建 `group` 成功，`group.variables.t` 存在、`block.variables.t` 与 `probe` 原样。
6. `grouping rejects subgraphs, unknown names, empty selection and name collisions without mutating`：空数组、选子图、未知名、重复名、新名与现有模块/子图同名分别抛出；消息含 `top` 与对应名字/原因（`/至少|未选|空/`、`/子图|不是模块/`、`/不存在/`、`/重复/`、`/已存在/`）；原 doc 不变。
7. `grouping refuses drafts while allowing the same selection once real`：根 `x,t,y` + `a=add(x,x→t)`、`b=mul(t,x→y)` + 无端口草稿 `draft=add([],[])`。`groupModulesIntoSubgraph(doc,[],["a","b","draft"],"block",["draft"])` 抛出，消息含 `草稿`、`draft`、`连线`；对照：不传草稿列表（4 参）可成功；传 `["draft"]` 只选 `[a,b]` 也成功且 `draft` 留根。
8. `grouping preserves module order, all fields and declared shapes verbatim`：根 `x(shape:["B",2])`、`t(dtype float32, 无 shape)`、`y(shape:["B",2])`、`z(shape:["B"])`、`w(dtype:"int32")`；模块按序 `m1=add(x→t,{alpha:1,flag:true,nested:{k:[1,2]}})`、`m2=mul(t,x→y,{axis:2,tags:["a"]})`、`m3=add(x→z)`、`m4=mul(z→w)`；以 `["m4","m2","m1"]` 选建 `block`：根 `modules` 键 `["m3","block"]`；`block.modules` 键 `["m1","m2","m4"]`（原文档顺序）；模块深等于原对象；`t` 为 `{dtype:"float32"}` 无 `shape`；`x/y/z/w` 声明原样；`Object.keys(block).sort()===["modules","variables"]`。
9. `grouping allows a cross-boundary output and a shared input`：示例根只选 `[scale]` → 成功（普通跨界输出，不能当扇出拒绝）：`solo.variables={}`、`solo.modules={scale}`、根仍含 `scaled` 与 `join`；示例根只选 `[join]` → 成功（共享输入 `x` 内外都读但不是内写）：`reader.variables={}`、`reader.modules={join}`、`x/scaled/y` 声明留在根；两个子图均只有 `variables/modules` 键。

**`tests/js/layout.test.mjs`**：import `modulesInRect`、`subgraphBoundary`、`groupModulesIntoSubgraph`（及 `isSubgraph`/`getScope` 按需）；追加 4 项：

1. `marquee selects leaf modules fully contained in the rectangle`：两模块布局；恰覆盖 `alpha` 的矩形（含边界相等）返回 `["alpha"]`；覆盖 `alpha` 整框 + `beta` 一半仍只 `alpha`；缺 1px 不包含；覆盖两者按布局顺序返回两者；空矩形 `[]`。
2. `marquee skips subgraphs and drafts and stays within the current scope`：根含 `scale` 与子图 `block`（内有 `inner_sum`）；根布局全框只 `["scale"]`；`block` 布局全框只 `["inner_sum"]`；根加草稿 `draft=add([],[])` 全框：不传 `excluded` 含 `draft`，传 `["draft"]` 不含且仍含 `scale`（草稿对照）。
3. `subgraph boundaries are derived from internal reads and writes`：`grouped = groupModulesIntoSubgraph(EXAMPLE, [], ["scale","join"], "subgraph")`；`subgraphBoundary(grouped, [], "subgraph")` 深等于 `{inputs:["x","gain"],outputs:["y"]}`；`layout = layoutScope(grouped, [])` 的子图条目 `inputs=["x","gain"]`、`outputs=["y"]`；`layout.variables` 名字仅 `gain,x,y`；`layout.edges` 恰 3 条：`x→subgraph(port x)`、`gain→subgraph(port gain)`、`subgraph(port y)→y`，无 `scaled` 边；`Object.keys(getScope(grouped,[]).modules.subgraph).sort()` 为 `["modules","variables"]`（文档未被写边界字段）。
4. `cross-boundary outputs, shared inputs and nested scopes derive parent ports`：示例根只选 `[scale]` → 父图子图 `inputs=["x","gain"]`、`outputs=["scaled"]`，父图边含 `subgraph→scaled`、`scaled→join`；只选 `[join]` → `inputs=["x","scaled"]`、`outputs=["y"]`（共享 `x` 只作输入）；嵌套/遮蔽：根 `x,z,y`，子图 `outer` 声明自己的 `x` 并 `inner=add(x,x→y)` → `outer` 边界 `inputs=[]`、`outputs=["y"]`（内部遮蔽的 `x` 不进边界）；`outer` 内再建子图或内部模块读根 `x` 写根 `y` 时，向父作用域传递 `inputs=["x"]`、`outputs=["y"]`。

**`tests/js/routing.test.mjs`**：import `arrowForRoute`、`PORT_RADIUS`（及 `groupModulesIntoSubgraph`、`getScope` 按需）；追加 3 项：

1. `input edges carry a themed arrow outside the input port, output edges carry none`：示例 6 条路由中 4 条 `fromVariable` 有箭头、2 条输出 `null`；每条输入边箭头 `points.length >= 3`；采样多边形各边（0.5px）与顶点距 `route.port` 中心均 `>= PORT_RADIUS + 1`（7）；最近点（尖端）距端口中心 `8 ± 0.5`；最远点 `<= 20`；调用前后 `route.segments/port` 不变；`assertEndpoints(route, nodes)` 仍通过。
2. `arrow tips follow the final tangent on curves, loops and long routes`：对 `EXAMPLE`、`joinDoc(["x","scaled","scaled"])`、`chainWithHub()` 的全部输入路由，末段切线（`line: p1-p0`，`cubic: p3-p2`）单位化；`arrow.tip ≈ route.port - tangent*8`（误差 `<= 0.5`）；箭头轴（顶点质心→尖端）与切线点积 `> 0.9`；所有点在端口圆外。
3. `subgraph boundary edges bind derived ports and carry input arrows`：`grouped` 示例成组后 `layout=layoutScope(grouped,[])`、`nodes=getScope(grouped,[])`；`routes=planEdgeRoutes(layout,nodes,textBoxesFor(layout))` 恰 3 条；两条 `variable→subgraph` 路由 `arrowForRoute` 非空，端口为 `{x:subgraph.x, y:portY(subgraph,index,2)}`；`subgraph→y` 路由无箭头，端口为 `{x:subgraph.x+subgraph.w, y:portY(subgraph,0,1)}`；逐条验证端点落在对应派生端口中心/变量圆周，且 `routeViolations` 为空（路由避让节点/标签/派生端口）。

Run: `node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/routing.test.mjs`
Expected: 红——新导出不存在或新断言失败（`paths.test.mjs` 未改）。
- [ ] **Step 2: 实现 `doc.mjs` 的 `groupModulesIntoSubgraph`**

按 Spec 第 4 节实现纯函数，复用 `scopeChain/getScope`、`isSubgraph` 与 `findVariableReference` 的遮蔽递归思路。要点：全部校验在修改前完成；不修改入参；成功返回全新文档；错误经现有 `fail(path, message)` 风格（前缀 `top › …`），关键字覆盖扇出/外部选入、外层声明/成环、子孙作用域、草稿/连线、子图/不存在/重复/已存在；`drafts` 第五参默认 `[]`，仅拒绝选中的草稿；选中模块按当前作用域原顺序移入，未选保持原序，新子图追加末尾，私有变量按原声明顺序移入；不写 `shape`；新子图仅 `{variables, modules}`；`writtenInside && !readInside` 输出与 `readInside && !writtenInside` 输入都留声明。

Run: `node --test tests/js/doc.test.mjs` → 预期 25 项通过（旧 16 + 新 9）。

- [ ] **Step 3: 实现 `layout.mjs` 的只读子图边界与框选命中**

- `subgraphBoundary(doc, path, name)`：按 Spec 第 2 节规则遍历子图子树（模块名排序、端口声明顺序、去重保序，处理嵌套声明遮蔽）；`externalReads`/`externalWrites` 去掉 S 内声明；返回 `inputs = externalReads - externalWrites`、`outputs = externalWrites - externalReads`。
- `layoutScope`：对当前作用域每个子图条目调用 `subgraphBoundary`，在布局条目附 `inputs`/`outputs`（拷贝，仅布局对象）；`scopeModules`/`writersByVariable`/`moduleDepths`/`scopeVariables`/`layoutEdges` 以这些派生端口参与计算与生成父图边（`variable→subgraph`、`subgraph→variable`）；模块/变量/边的既有排序与列/行/尺寸不变；不改文档对象。
- `modulesInRect(layout, rect, excluded = [])`：`excluded` 可数组/Set；仅 `kind === "module"`、四边完全包含（含边界）、名字不在 `excluded`，按 `layout.modules` 顺序返回名字。

Run: `node --test tests/js/layout.test.mjs` → 预期 11 项通过（旧 7 + 新 4）。

- [ ] **Step 4: 实现 `routing.mjs` 的箭头与子图边界边**

- `arrowForRoute(route)`：`!route || route.fromVariable !== true` 返回 `null`；末段切线 `cubic: p3-p2`、`line: p1-p0`，零长度时回退前一段/水平 `{x:1,y:0}`；`tip = port - t*8`、`base = port - t*18`、`left/right = base ± n*4`、`notch = port - t*15`；`points=[tip,left,notch,right]`（或等效三角形，满足几何阈值）；不修改 route。
- `planEdgeRoutes`：子图边的 declared 端口取布局条目 `module.inputs/outputs`（叶模块仍取 `nodes[module.name]`）；`index` 按派生端口表匹配，位置用 `portY`；输出边 `fromVariable:false`、输入边 `fromVariable:true`。
- `edgeObstacles`：为子图派生端口加入 `ports` 障碍（无 append），其他连线避让；`routeForEdge` 自身端口豁免逻辑沿用 `(module,kind,index,append)`。
- `orderedPorts`：子图返回布局条目派生 `inputs/outputs`；叶模块不变。`graphSignature` 因 `layout.modules` 含派生数组而自动覆盖内部读写变化。

Run: `node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/paths.test.mjs tests/js/routing.test.mjs` → 预期 47 项通过（doc 25、layout 11、paths 4、routing 7）。

- [ ] **Step 5: 写 Python 契约测试（先红）**

在 `tests/test_app_static.py` 追加 `class GraphFlowContractTests(StaticTestCase)`，5 项：
1. `test_input_edges_render_pointer_transparent_arrows`：`routing.mjs` 有 `export function arrowForRoute`；`app.mjs` 使用 `arrowForRoute`、`edge-arrow`、`data-arrow-port`；CSS `.graph .edge-arrow` 含 `fill: var(--accent)`、`pointer-events: none`；`.graph .edge` 仍含 `pointer-events: none`。
2. `test_subgraph_boundaries_are_derived_and_readonly`：`layout.mjs` 有 `export function subgraphBoundary` 且 `layoutScope` 使用它；`routing.mjs` 对子图边使用布局派生端口（含 `"subgraph"` 判断）；`app.mjs` 生成 `subgraph-port`、`data-port-derived` 且不为其绑定点击/右键/拖线；CSS `.graph .subgraph-port` 含 `pointer-events: none`；`index.html` 无新增子图端口表单。
3. `test_custom_operator_help_is_compact_and_points_to_readme`：`data-group="nodes"` 的 section 含 `<details id="op-help"`、`<summary`、`没有上传或执行 Python 的入口`、`python -m vari_ai.app model.json --import my_ops`、`README`、`自定义变量、模块与子图`；`html` 不含 `type="file"`；`README.md` 含 `没有上传或执行 Python 的入口`、`算子下拉`、`--import`。
4. `test_marquee_and_group_controls_are_wired`：`index.html` 含 `id="group-selection"`、`id="group-count"`、`id="group-hint"` 与 `由选区建子图`；`doc.mjs` 有 `export function groupModulesIntoSubgraph`；`layout.mjs` 有 `export function modulesInRect`；`app.mjs` 含 `groupModulesIntoSubgraph`、`modulesInRect`、`function groupSelection`、`group-selected`、`marquee`、`state.wireDrag`、`isDraft`、`putKind === "group"`；`function_body(app,"groupSelection")` 含 `documentBusy`、`groupModulesIntoSubgraph`、`withoutDrafts`、`putModel`、`"group"`、`withDrafts`、`adoptShapes`、`payloadErrors`。
5. `test_marquee_and_group_styles`：CSS `.graph .marquee`（或 `.marquee`）含 `pointer-events: none`、`stroke: var(--accent)`；`.group-selected` 用 `var(--accent)`；含 `.op-help` 与 `#group-selection` 样式；`#group-selection` 初始 `disabled`。

Run: `$env:PYTHONPATH='src'; python -m unittest discover -s tests -q`
Expected: 旧 168 项通过、新 5 项失败（共 173 项、5 failures/errors）。

- [ ] **Step 6: 实现界面与交互（绿）**

**(a) `README.md`**：「本地网页」`--import` 说明段补 Spec 指定的一句，含 `没有上传或执行 Python 的入口`、`--import`、`算子下拉`。

**(b) `index.html`**：
- `data-group="nodes"` 内、`#module-form` 之后加 `<details id="op-help" class="op-help"><summary>自定义算子怎么加？</summary>…</details>`，内容含「网页里没有上传或执行 Python 的入口」、继承 `Module`、启动前 `--import`、重启刷新后出现在算子下拉、`python -m vari_ai.app model.json --import my_ops`、README「本地网页」「自定义变量、模块与子图」文字指引；默认折叠。
- `#subgraph-form` 的 `<fieldset>` 内在现有 `.create-row` 后加 `.group-row`（`<span id="group-count" class="field-hint" aria-live="polite" hidden></span>` + `<button id="group-selection" type="button" disabled>由选区建子图</button>`）与 `<p id="group-hint" class="field-hint" aria-live="polite" hidden></p>`；保留 `legend` 与原 id。

**(c) `style.css`**：
- `.graph .edge-arrow { fill: var(--accent); stroke: none; pointer-events: none; }`。
- `.graph .subgraph-port { fill: var(--variable-fill); stroke: var(--accent); stroke-width: 1.25; pointer-events: none; cursor: default; }`（与端口相近、只读；不参与 hover）。
- `.graph .marquee { fill: var(--accent); fill-opacity: 0.08; stroke: var(--accent); stroke-width: 1; stroke-dasharray: 4 3; pointer-events: none; }`；`.graph .node.group-selected rect { stroke: var(--accent); stroke-width: 2.5; }`。
- `.op-help` 紧凑：`summary` 12px/`var(--muted)`、可聚焦；展开 12px、行高 1.45，`pre/code` 换行或局部滚动，右栏 `scrollWidth <= clientWidth + 1`；不新增实心强调按钮。`.group-row` 与 `.create-row` 对齐一致；`#group-selection` 普通按钮样式；`#group-hint` 长文本换行。

**(d) `app.mjs`**：
- import 增加 `groupModulesIntoSubgraph`（doc.mjs）、`modulesInRect`（layout.mjs）、`arrowForRoute`（routing.mjs）；`els` 增加 `groupSelection/groupCount/groupHint`；常量 `MARQUEE_THRESHOLD = 5`；`state` 增加 `marqueeNames: []`、`marqueePath: []`、`marqueeHint: null`、`marqueeDrag: null`。
- **箭头与只读子图端口**：`drawGraph` 保留每条 `.edge`；输入边 `arrowForRoute(route)` 非空时在同一位置追加 `<polygon class="edge-arrow" points="…" data-arrow-module data-arrow-kind="inputs" data-arrow-index data-arrow-port>`；输出边不生成。`ports` 组内叶模块热点之后，为每个子图布局条目的派生 `inputs`/`outputs` 画 `<circle class="subgraph-port" …>`（`portY(module,index,total)`、`r=PORT_RADIUS`、`data-port-module/kind/index`、`data-port-append="false"`、`data-port-derived="true"`，可带 `<title>`「边界输入/输出 …（只读，双击子图进入）」）；**不加任何事件监听**。端口圆位于 `.ports` 组最上层但 `pointer-events:none`，事件穿透到子图 rect，单击选中/双击进入不变。
- **框选**：`startMarquee(event)`：仅左键；`!state.doc || documentBusy() || state.wireDrag || state.marqueeDrag` 直接返回；目标在 `#canvas` 内且不在 `.node,.variable,.port,.subgraph-port,.edge,.edge-arrow` 内（`closest` 不含 `input` 字符串）；记录起始 client 坐标与 `svgPoint(event)`，加入 `pointermove/pointerup/pointercancel/blur` 监听；未超阈值不建矩形、不改选区。`onMarqueeMove`：`Math.hypot(dx,dy) > 5` 才激活；激活时清旧框选/提示与普通单选（`state.selected = null`），创建 `<rect class="marquee">` 追加到 SVG 末尾，按归一化起止用户坐标更新。`onMarqueeEnd`：移除监听与矩形；未激活且 `pointerup` 目标仍空白且 `!documentBusy()` → 空白点击，清框选/提示/普通单选并重绘；已激活 → `svgPoint(event)` 重算终点、`layout=layoutScope(state.doc,state.path)`、`all=modulesInRect(layout,rect)`、`draftNames=currentScopeDraftNames()`、`names=modulesInRect(layout,rect,draftNames)`、`containedDrafts=all.filter(n=>draftNames.includes(n))`；写 `marqueePath/marqueeNames/marqueeHint`（草稿时提示「框选范围内有草稿节点，请先完成连线后再建子图」），更新高亮/计数/按钮；不写文档、不置 dirty、不发 PUT。`cancelMarqueeDrag()` 清理矩形/监听并在已激活时清框选。
- **高亮/计数/按钮**：`moduleNode` 按 `marqueeNames` 加 `group-selected`；`applyGraphSelection` 同步 `.selected` 与 `.group-selected`；`renderGroupControls()` 设置 `#group-count`（「已选 N 个模块」/隐藏）、`#group-hint`/隐藏、`#group-selection.disabled = !state.doc || documentBusy() || marqueeNames.length === 0`，并在 `renderModuleControls()` 内调用（`renderBusy` 已调用它）。`redrawGraph`/`drawGraph` 前 `reconcileMarquee()`：作用域变化清空，否则裁剪失效/变草稿/非当前作用域叶子的名字。
- **清理与键盘**：`selectVariable/selectModule/selectSubgraph`、`enterSubgraph/exitScope/goToDepth`、`applyErrorJump` 改变选择/作用域时清框选；`load` 后清空。`onGlobalKeydown` 的 `"Escape"` 分支最前加：若 `state.marqueeDrag` → `cancelMarqueeDrag()`、`preventDefault`、return；若 `marqueeNames.length > 0 || marqueeHint !== null` → `clearMarqueeSelection()`、`preventDefault`、return；不得在现有 `documentBusy()` 检查前调用 `documentBusy()`。`Delete` 不处理框选。
- **成组**：`async function groupSelection()`：`if (!state.doc || documentBusy()) return;` 取 `path/names/name=els.subgraphName.value.trim()||nextSubgraphName()/drafts=currentScopeDraftNames()`；`try { next = groupModulesIntoSubgraph(state.doc,path,names,name,drafts) } catch (error) { renderErrors([issue("",messageOf(error))]); return; }`（不发 PUT，选区/名称保留）。`const version=state.docVersion;` `try { const payload = await putModel(() => withoutDrafts(next), "group"); if (!accepted(payload)) { renderErrors(payloadErrors(payload,"无法由选区建子图")); return; } adoptShapes(payload); if (state.docVersion === version) { state.doc = withDrafts(payload.doc, state.doc); state.docVersion += 1; } els.subgraphName.value=""; clearMarqueeSelection(); state.selected=null; renderErrors([]); render(); } catch (error) { renderErrors([issue("","无法由选区建子图: "+messageOf(error))]); }`。PUT 期间不改 `state.doc`；失败不 adopt，选区/名称保留；成功后保持 `state.path`，不自动进入新子图。`busyMessage()` 加 `if (state.putKind === "group") return "正在由选区建子图…";`。
- 不修改 `saveModel`、`wireVariable`、`removePortAt`、`renderErrors`、`jumpToError` 的既有行为；更新文件头注释。

Run: `node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/paths.test.mjs tests/js/routing.test.mjs`；`$env:PYTHONPATH='src'; python -m unittest discover -s tests -q`
Expected: JS 47 项通过；Python 173 项通过。

- [ ] **Step 7: 浏览器实机验收（一次性脚本，不入库）**

环境：`C:/ProgramData/miniconda3/python.exe` 的 Playwright 驱动系统 Edge（`chromium.launch(channel="msedge")`），`create_server(temp_copy, port=0)` 起临时副本服务；不开主工作树服务。截图存 `%TEMP%/variai-flow-{light,dark,marquee,help}.png`，脚本放 `%TEMP%`，不提交。1280×820，另注明者除外。

| # | 检查 | 通过标准 |
| --- | --- | --- |
| A1 | 示例初始（浅） | 无 pageerror/console error；`.node`=2、`.variable`=4、`.edge`=6、`.edge-arrow`=4、`.port`=10、`.subgraph-port`=0；`#errors` 空；`#save` 可用；`#op-help` 折叠 |
| A2 | 箭头主题/归属 | 4 个 `.edge-arrow` 的 `data-arrow-kind="inputs"`，覆盖 `scale:x`、`scale:gain`、`join:x`、`join:scaled`；`pointer-events:none`；`fill` 等于主题 `--accent`（浅 `rgb(37, 99, 235)`、深 `rgb(96, 165, 250)`）；输出端口 24px 内无箭头 |
| A3 | 箭头几何 | 每个箭头采样多边形边（0.5px）：最近点距输入端口中心 `8±0.5`、所有采样点 `≥7`、最远 `≤20`；方向（质心→尖端）与匹配 `.edge` 末 2px 切线点积 `>0.9`；不与文字 bbox 相交；全在 SVG `viewBox` 与可视画布内 |
| A4 | 端点/端口命中 | 每条 `.edge` 首尾：一端在端口中心 ≤0.5px、另一端在变量圆周（`|dist-12|≤0.5`）；每个 `.port` 圆心 `elementFromPoint` 命中该端口 |
| A5 | 长边/深色 | 长链临时模型（`x`+`m1..m5`/`a..e`，`x` shape `["B","N"]`）：输入边 9 条 → `.edge-arrow`=9、`x→m3/m4/m5` 长边箭头满足 A3；滚到右侧最右输入端口箭头可见；深色主题重跑 A1–A4 的箭头颜色/可见性 |
| B1 | 框选阈值/空白 | 空白按下移动 2px 松开：全程无 `.marquee`、无 `.group-selected`、无 PUT、dirty 不变；已选模块时点空白：清普通单选与框选、`#variable-form` 隐藏、无 PUT |
| B2 | 完全包含/部分/变量 | 扇出模型（`a=add(x,x→t)`、`b=mul(t,x→y)`、`c=add(t,t→z)`；`a` 左列，`b/c` 右列上下）：拖框完整覆盖 `a,b`、只覆盖 `c` 顶部一小段（`t` 变量在框内）→ 仅 `a,b` 有 `.group-selected`、`#group-count`=`已选 2 个模块`、按钮可用；松开后无 `.marquee`、无 PUT、dirty 不变；扩框完整覆盖 `c` → 3 个高亮、计数 3 |
| B3 | 草稿提示 | 示例新副本：节点表单建草稿 `draft1`（无 PUT）。只框草稿：无高亮、计数隐藏、`#group-hint` 可见且含 `草稿` 与 `完成连线`、按钮禁用；框草稿+`scale`（不碰 `join`）：高亮仅 `scale`、计数 1、`#group-hint` 仍可见、按钮可用 |
| B4 | 清除与 Esc | 框选后 Esc：高亮/计数/提示清空、按钮禁用、无 `.marquee`、仍在 `top`、无 PUT；再框选点空白：同样清除且 `#variable-form` 隐藏；框 `a,b` 后新框 `c`：旧高亮先清、最终仅 `c`；进入子图后框选按 Esc：清框选但面包屑仍 `top › …`，再 Esc 才退出 |
| B5 | busy/拖线守卫 | 从变量圆心拖线并在空白移动：不出现 `.marquee`；Esc 取消。对 `/api/model` PUT 加 300ms 延迟触发一次写入，busy 中空白拖动：无 `.marquee`、选区不变；响应结束后可正常框选 |
| B6 | 滚动/缩放/布局变化 | 可滚动视图（大模型或视口 900×600）滚动 `#canvas` 后框选：命中与按 DOM 盒计算“完全包含”一致；视口调至 1100×700：已有高亮名称/计数不变，重新框选准确；已选 `a,b` 时经变量表单添加新变量（PUT 200、重排）：高亮仍 `a,b`、计数 2，新框选准确 |
| C1 | 普通跨界输出 | 示例新副本只框 `scale` 成组 → PUT 200（不得被当扇出拒绝）；父图：`.node`=2（`join`+子图）、`.variable`=4（`gain,x,scaled,y`）、`.edge`=6、`.edge-arrow`=4、`.subgraph-port`=3（输入 `x,gain`，输出 `scaled`）；边含 `subgraph→scaled`、`scaled→join`、`x/gain→subgraph`，子图 2 个输入端口各带箭头；`join` 与子图边界可见 |
| C2 | 根成组与父图边界 | 新副本框 `scale+join`、空名称成组 → 单个 PUT 200；请求体根无 `scale/join`、根变量无 `scaled`、`subgraph.variables.scaled={dtype:"float32"}`（无 `shape`）、子图仅 `variables/modules`；响应后仍在 `top`：`.node`=1（子图 `subgraph`）、`.variable`=3（`gain,x,y`）、`.edge`=3、`.edge-arrow`=2、`.subgraph-port`=3；边恰为 `x→subgraph`、`gain→subgraph`、`subgraph→y`，前两条箭头尖端在子图输入端口外 `8±0.5`，`scaled` 在父图无变量/无边；无 `.group-selected`、计数/提示隐藏、按钮禁用、`#subgraph-name` 空、`#errors` 空、`#dirty` unsaved；子图输入端口 `data-port-kind="inputs"` 2 个、输出 1 个 |
| C3 | 子图端口只读/双击进入 | 单击子图框选中、双击子图框（含输入端口内侧区域） → 进入 `top › subgraph`：内部 `.node`=2、`.variable`=4、`.edge`=6、`.edge-arrow`=4、`.subgraph-port`=0；Esc 回 `top`，父图仍为 C2 的 3 边/2 箭头/3 个只读端口；派生端口上 `elementFromPoint` 落子图 rect/节点；右键派生端口无菜单动作、无 PUT；不生成 `.port`/`.port-add` 追加圆 |
| C4 | 嵌套成组与持久化 | 进入 `subgraph` 后框选内部两模块再成组 → PUT 200、留在 `top › subgraph`、当前作用域仅 1 个嵌套子图、无选区；父图 `top` 仍显示 `x/gain→subgraph→y`（`edge`=3、`.edge-arrow`=2、`.subgraph-port`=3，派生传递）；`#save` 后读临时文件：子图 JSON 只有 `variables/modules`（无 `inputs/outputs/ports/op`），外层 `subgraph.variables=={}`，内层 `subgraph.modules.subgraph.variables={scaled:{dtype:"float32"}}` 无 `shape`，`join` 保留 `axis:1`（`gain` 若被服务端规范化成 `shape:[]` 属既有行为）；停服重启并刷新：父图与两层进入后的计数/边界/箭头一致 |
| C5 | 名称输入/自动命名 | 新副本 `#subgraph-name` 填 `flow` 后框 `scale+join` 成组 → 子图名 `flow`、输入框清空；空名称用 `nextSubgraphName()`（C2 已验） |
| C6 | 本地拒绝与重试 | 扇出模型框 `a,b`（不含 `c`）成组：0 个 PUT；错误文本含 `top`、`t`、`c` 与「选入」；`.node`=3、无子图、a/b 高亮与计数保留、`#dirty` 隐藏；扩框全选 `a,b,c` 再成组 → PUT 200、子图生成、选区清空；保存后内层 `variables.t={dtype:"float32"}` 无 `shape`、根 `x,y,z` 保留 |
| C7 | 服务端拒绝回滚 | 示例新副本拦截首个成组 PUT 返回 400 `{ok:false,errors:[{path:"modules.subgraph",code:"test",message:"模拟服务端拒绝"}]}`：点成组 → 错误条目含路径与消息；`.node`=2、`.variable`=4、`.edge`=6、`.edge-arrow`=4、无子图、`#dirty` 隐藏、临时文件未变；a/b 选区与计数保留、按钮可用；放行后再点 → PUT 200、选区清空、无重复子图 |
| C8 | 草稿不提交 | 示例新副本建草稿 `draft1`，框草稿+`scale` 成组 → PUT 200；草稿留根、`#dirty` 显示 `未保存 · 1 个草稿`；保存后文件根 `modules` 仅 `join` 与子图（无草稿） |
| D1 | 自定义算子帮助 | `#op-help` 在 `data-group="nodes"` 内、初始 `open=false`、高度 ≤40px；`#module-form`/`#node-op` 可见，`#inspector.scrollWidth <= clientWidth+1`；展开后文本含 `python -m vari_ai.app model.json --import my_ops`、`Module`、`重启`、`算子下拉`、`README`、`自定义变量、模块与子图`、`没有上传或执行 Python 的入口`，无横向溢出；页面无 `input[type=file]`；下拉仍含 `mul`/`concat`；可再次折叠 |
| E1 | 旧交互与错误跳转 | 示例新副本：点 `scale` 选中且 `#node-name=scale`；点变量 `x` → `#variable-form` 可见、`#var-name=x`；右键 `join` 输入端口 1 → PUT 400、`.port`=10、`.edge`=6、`.edge-arrow`=4、错误条目 `.error-locatable` 路径 `modules.join`；点错误条目 → 选中 `join`、`#node-name=join`、面包屑 `top`；文档不变 |
| E2 | 点线/拖线 | 新副本：点变量 `x` 再点 `join` 追加输入 → PUT 200、`.port`=11、新端口 title 含 `x`、`#dirty` unsaved、保存后 `Saved at`；另副本拖 `x` 到 `join` 追加输入，移动中 `.drag-edge` 跟随（端点偏差 ≤2px），松开 → PUT 200、`.port`=11；从 `gain` 拖到空白按 Esc → 无 `.drag-edge`、无额外 PUT |
| E3 | 截图 | `%TEMP%/variai-flow-light.png`、`%TEMP%/variai-flow-dark.png`（1280×820 示例，箭头在输入端口外清晰可见、不压端口/文字、主题色正确）；`variai-flow-marquee.png`（框选矩形/高亮/计数）；`variai-flow-help.png`（帮助展开）；另存一张成组后父图边界（`x/gain→subgraph→y` + 箭头）截图，便于确认不断线 |

任一几何/状态项不达标：改实现后重跑同一脚本；最终只保留这一轮截图与结论。

- [ ] **Step 8: 自查与提交**

自查：对照 Spec 第 1–5 节逐条核对；未改后端/`Document`/样例；`git diff --stat` 只含约定文件；重跑 JS（47 pass）与 Python（173 pass）；确认 `onGlobalKeydown` 首个 `"Escape"` 仍在 `documentBusy()` 之前；截图/脚本不在仓库内；无残留服务。

提交（仅代码、测试与 README；两篇设计/计划文档已在独立提交）：
```powershell
git add src/vari_ai/app/static/app.mjs src/vari_ai/app/static/doc.mjs src/vari_ai/app/static/layout.mjs src/vari_ai/app/static/routing.mjs src/vari_ai/app/static/index.html src/vari_ai/app/static/style.css tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/routing.test.mjs tests/test_app_static.py README.md
git commit -m "feat: add input arrows, subgraph boundary rendering, marquee grouping, and custom op help"
git status --short
```
Expected: 提交成功；`git status --short` 为空；`git show --stat HEAD` 仅含上述文件。
