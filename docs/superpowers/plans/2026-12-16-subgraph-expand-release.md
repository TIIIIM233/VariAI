# 子图原地展开与单层释放实施计划

> **给执行者：** REQUIRED SUB-SKILL：用 executing-plans（或 subagent-driven-development）；按任务顺序逐项实施，checkbox 跟踪，每项先写小红测再最小实现、绿测并提交。

**Goal:** 在现有画布交付原地只读展开/收起与「释放到上一级」单层转换；临时展开不改模型/布局/历史，释放经确认、一次正式整份 PUT、可一步撤销，沿用显式保存。
**Architecture:** 纯函数拆为 `subgraph-release`（单层转换）、`subgraph-placement`（布局/线型迁移）、`subgraph-preview`（展开几何与状态）；`subgraph-view` 只画只读 SVG 预览；`subgraph-actions` 与 `canvas-menu` 管确认与入口；`app.mjs` 以 `previewLayout` 包住布局并接线。
**Tech Stack:** 原生 ESM + SVG/DOM/CSS，Python 标准库；`node --test` 定向 JS、`unittest` 定向 Python、隔离服务与 headless 浏览器验收；无新包、无构建。
**Spec:** [子图原地展开与单层释放设计](../specs/2026-12-16-subgraph-expand-release-design.md)

## Global Constraints
- 仅在工作树 `<repo>` 操作，pwsh 必传该 workdir，读写用绝对路径，apply_patch 必须加 `.worktrees/variai-flow/` 前缀；只写本任务 Files 的文件。提交仅 `git add -- <精确路径>` 与 `git commit --only -m ... -- <精确路径>`；禁 `git add .`、reset、stash、checkout、push/PR/merge。
- 不读写或暂存 `examples/model.json` 或真实图库；不碰 8010/8011 或当前服务；只跑下列定向测试，禁全套与 `tests/js/routing.test.mjs`；验收只用临时模型副本、随机端口、临时布局/图库；当前禁止请求升级沙箱。
- 不改后端/Python、v2 文档字段、图库/索引、README；无新依赖、不插内联 style、不写临时任务编号；沿用既有 SVG/DOM/CSS、`.op-dialog` 视觉、明暗、窄屏、中文文案与可访问性；不删旧断言，只按新语义更新冲突断言。

## Review Focus
- 同名/遮蔽/祖先名冲突：父层与祖先声明、嵌套遮蔽、后缀竞争下改名后语义不变且不俘获外部引用；由 Task 1 的 `subgraph-release.test.mjs` 与释放验收覆盖。
- 临时展开污染：展开、拖动、缩放、折叠、重载后原 `positions`/`edgeStyles`/文档/历史均不被改写；由 Task 2/3 测试与 Task 6 合同覆盖。
- 释放竞态与失败：取消/Esc、PUT 拒绝、`docVersion`/epoch 变化、忙时连点均零修改、零历史、无重复 PUT；由 Task 6 合同与 Task 7 验收覆盖。
- 绑定/草稿边界：锁定实例可展开查看但释放被拒并显示原因；子树内绑定或草稿拒绝、父层无关草稿保留且不进 PUT；由 Task 1/5/6 测试与验收覆盖。
- 旧缓存 HTML 与同名分层：缺新按钮或 `#release-dialog` 不报错；多层同名子图只切换完整路径对应项，展开项不产生循环引用或业务命中；由 Task 2/3/5/6 测试与验收覆盖。

---

### Task 1：单层释放纯转换
**Files:** 新建 `src/vari_ai/app/static/subgraph-release.mjs`、`tests/js/subgraph-release.test.mjs` — **Interfaces:** 消费 `doc.mjs`（`getScope`/`isSubgraph`/`visibleVariables`）与 `subgraph.mjs`（`bindingAt`/`enclosingBinding`）；产出设计约定的 `releaseBlockReason(doc,path,name,{bindings,drafts}={})` 与 `planReleaseSubgraph(...)`：`Map` 含全部直接下级/直接声明变量（未改名也在），`renames` 只列改动，`items` 为新路径/新名，`drafts` 键为 `JSON.stringify([...path,name])`。
- [ ] **红测**：覆盖缺失/非子图、本体/祖先/子树绑定、目标及子树草稿被拒与父层无关草稿放行；冻结输入不变、父层字段与子项顺序、嵌套不展开、继承/遮蔽/特殊名、模块/子图对父层剩余节点重名、变量对父层/祖先/后代声明及移出原名重名（`原名_2`/`原名_3`）、原壳名复用、重复端口与嵌套端口改写、外层引用与输出不动、空子图、round trip；运行 `node --test tests/js/subgraph-release.test.mjs` 应红。
- [ ] **实现、绿测、提交**：先全量校验再构造，不允许时 `throw Error(中文)`；确定性取名不改入参，按原顺序并入父作用域。同命令应绿；`git add -- src/vari_ai/app/static/subgraph-release.mjs tests/js/subgraph-release.test.mjs`，`git commit --only -m "feat: add safe one-level subgraph release planning" -- src/vari_ai/app/static/subgraph-release.mjs tests/js/subgraph-release.test.mjs`。

### Task 2：展开几何与层级状态
**Files:** 新建 `src/vari_ai/app/static/subgraph-preview.mjs`、`tests/js/subgraph-preview.test.mjs` — **Interfaces:** 消费 `layoutScope`、`applyPositions`、`boundaryHints`、`getScope`/`isSubgraph`；产出 `previewLayout(layout,{doc,path,positions,bindings,scopeShapes,expanded})` 与 `setPreviewExpanded(expanded,doc,fullPath,mode)`（`toggle`/`all`/`close`；`.preview={layout,nodes,path,scale,dx,dy}`，式 `(父x,父y)=(dx+scale*内x,dy+scale*内y)`；顶部 40px 标题、左端展开键、右端版本/锁定）。
- [ ] **红测**：写 `subgraph-preview.test.mjs`，覆盖无展开 `strictEqual` 原 layout、坐标恒等/外框含内容与顶栏/父 inputs outputs edges 保留、`scopeShapes` 按子路径、内部 `positions`、递归/多展开/不同父同名/负坐标/空子图/绑定边界、输入冻结与无循环引用（可 `JSON.stringify`）；Set 不改入参、`toggle` 清子树、`all` 只加现有嵌套、`close` 清子树；运行 `node --test tests/js/subgraph-preview.test.mjs` 应红。
- [ ] **实现、绿测、提交**：输出新对象/新 Set；展开时外框留 40px 顶栏并按内层包围盒定 `scale`/`dx`/`dy`，必要时确定性局部避让；折叠无 `.preview`，不写回原 layout/positions。同命令应绿；逐文件 `git add -- ...` 并 `git commit --only -m "feat: add read-only subgraph preview layout" -- src/vari_ai/app/static/subgraph-preview.mjs tests/js/subgraph-preview.test.mjs`。

### Task 3：只读预览绘制与展开键
**Files:** 新建 `src/vari_ai/app/static/subgraph-view.mjs`、`src/vari_ai/app/static/subgraph-view.css`、`tests/js/subgraph-view.test.mjs` — **Interfaces:** `appendSubgraphView(group,module,{onToggle})` 在既有 `.node-box/.node-name/.node-eyebrow/.node-upgrade-hint` 后、`subgraphPorts` 前调用（有/无 `.preview` 都调用）；只产出独立类 `.sg-toggle/.sg-preview/.sg-mini-node/.sg-mini-var/.sg-mini-edge`，仅展开键触发 `onToggle(event)`。
- [ ] **红测**：沿用 `canvas-menu.test.mjs` 的 FakeElement 式最小 DOM 替身（不新增依赖）写 `subgraph-view.test.mjs`：追加顺序且端口仍在末位；折叠有 `.sg-toggle`（role=button、tabindex=0、`aria-expanded=false`）无 preview；展开有 preview/迷你节点变量线/顶栏版本，不出现 `.node/.variable/.selected`、业务端口或 data-kind/name；click/Enter/Space 各调 `onToggle` 一次并阻冒泡/默认，拖拽或双击不触发；恶意名只经 textContent。运行 `node --test tests/js/subgraph-view.test.mjs` 应红。
- [ ] **实现、绿测、提交**：按 `.preview` 递归画 SVG（参考/复用 `portY`、`planEdgeRoutes` 的纯几何，内部不产生业务命中），版本/锁定入顶栏；CSS 用现有 token、明暗与缩放友好，预览内部 `pointer-events:none`，展开键可点。同命令应绿；逐个 `git add --` 三文件后 `git commit --only -m "feat: render read-only expanded subgraph preview" -- src/vari_ai/app/static/subgraph-view.mjs src/vari_ai/app/static/subgraph-view.css tests/js/subgraph-view.test.mjs`。

### Task 4：释放后的坐标与线型迁移
**Files:** 新建 `src/vari_ai/app/static/subgraph-placement.mjs`、`tests/js/subgraph-placement.test.mjs` — **Interfaces:** `releasePlacement(plan,{doc,path,name,positions,edgeStyles,bindings,scopeShapes}) => {positions,edgeStyles}`（两个新 Map；`doc` 为释放前文档，`plan` 为 `planReleaseSubgraph` 结果，入参只读）；消费 `layoutScope`、`applyPositions`、`boundaryHints`、`edgeKey`、`pruneEdgeStyles`、`positionKey`。
- [ ] **红测**：用释放前/后文档与手工 positions/edgeStyles 写测试：输入冻结且结果为两个新 Map；移出项在壳附近保留相对偏移（含负坐标）、不与未动邻居重叠、未动父层自定义坐标/线型原样；壳位置与失效线型移除；新名字/嵌套 path 键、内部线型与折点平移、父层无关线型保留；重复调用稳定。运行 `node --test tests/js/subgraph-placement.test.mjs` 应红。
- [ ] **实现、绿测、提交**：用 `plan.moduleNames`/`variableNames`/`items`、壳位置与子原布局算确定性平移和局部避让，先算后写、不改入参。同命令应绿；`git add -- src/vari_ai/app/static/subgraph-placement.mjs tests/js/subgraph-placement.test.mjs` 并 `git commit --only -m "feat: place released subgraph content" -- src/vari_ai/app/static/subgraph-placement.mjs tests/js/subgraph-placement.test.mjs`。

### Task 5：右键菜单、详情入口与释放确认
**Files:** 改 `src/vari_ai/app/static/canvas-menu.mjs`、`index.html`、`tests/js/canvas-menu.test.mjs`、`tests/test_canvas_menu.py`（仅新链接清单）；新建 `src/vari_ai/app/static/subgraph-actions.mjs`、`src/vari_ai/app/static/subgraph-actions.css`、`tests/js/subgraph-actions.test.mjs` — **Interfaces:** 菜单消费 `context()` 的 `expandedSubgraphs` 与 `releaseReason(name)`，只对子图目标产出 `toggle-subgraph`/`expand-subtree`/`release-subgraph`（`data` 均为目标 `name` 字符串，文案「展开子图/收起子图」「递归展开」「释放到上一级」）；`#group-scope` 内、`#publish-subgraph` 同级放 `type=button`、初始 `hidden` 的 `#toggle-subgraph`、`#release-subgraph`（不在 `#subgraph-form` 内），加 `<dialog id="release-dialog">`、`/subgraph-view.css`、`/subgraph-actions.css` 链接；导出 `confirmRelease({name,plan}) => Promise<boolean>`（原生 dialog、现有 `.op-dialog` 视觉；取消/Esc/关闭 false，仅确认 true）。
- [ ] **红测**：`canvas-menu.test.mjs` 覆盖子图三项/非子图无、data 为名字、展开态文案、锁定仍可只读展开、releaseReason 禁用与原因、忙/弹层；`subgraph-actions.test.mjs` 用 FakeElement 覆盖 `showModal`、直接子项/改名摘要以 textContent 呈现、确认 true、取消/Esc/关闭 false、默认提交被阻；`tests.test_canvas_menu` 核对按钮位置/链接顺序/dialog。运行 `node --test tests/js/canvas-menu.test.mjs tests/js/subgraph-actions.test.mjs` 与 `$env:PYTHONPATH='src'; python -m unittest tests.test_canvas_menu -v` 应红。
- [ ] **实现、绿测、提交**：菜单只加描述符、容器继续转发 `api.act(action,data)`；按钮默认 hidden、`#release-subgraph` 的原因入 title/说明；`confirmRelease` 清理监听、焦点回触发者、旧节点/重复调用安全 false；不静态导入其他新模块。绿测同上；逐文件 `git add --` 后 `git commit --only -m "feat: add subgraph expand and release menu entries" -- src/vari_ai/app/static/canvas-menu.mjs src/vari_ai/app/static/index.html src/vari_ai/app/static/subgraph-actions.mjs src/vari_ai/app/static/subgraph-actions.css tests/js/canvas-menu.test.mjs tests/js/subgraph-actions.test.mjs tests/test_canvas_menu.py`。

### Task 6：画布入口接线、撤销与保存边界
**Files:** 改 `src/vari_ai/app/static/app.mjs`；新建 `tests/test_subgraph_canvas.py` — **Interfaces:** 消费 Task 1–5 与既有 `state`、`effectiveLayout`、`redrawGraph`、`moduleNode`、`context`、`act`、`putModel`、`withoutDrafts`/`withDrafts`、`adoptShapes`、`setSelection`、`undoSnapshot`/`recordUndo`、`anyDialogOpen`、`documentBusy`、`isLockedView`；产出页面 `state.expandedSubgraphs=new Set()`、菜单/详情按钮与三个新 act、释放流程。
- [ ] **红测**：写 `test_subgraph_canvas.py`（只断言关键接线点，不堆大段源码字符串）：新模块 import、`expandedSubgraphs` 与 `context()` 两字段、三个新 act、`anyDialogOpen()` 纳 `release-dialog`/`confirmRelease`、`effectiveLayout`/`redrawGraph` 经 `previewLayout`、`moduleNode` 在 upgrade hint 后、`subgraphPorts` 前调 `appendSubgraphView`；释放仅一次 `putModel(..., "release")`、成功后采纳并 `releasePlacement`/清子树预览/选中 `items`/`recordUndo("释放子图", ...)` 只一步，取消/失败/版本或 epoch 变化无写。运行 `$env:PYTHONPATH='src'; python -m unittest tests.test_subgraph_canvas -v` 应红。
- [ ] **实现、绿测、提交**：载入/重载清 `expandedSubgraphs`；`effectiveLayout`/`redrawGraph` 与命中相关布局统一用 `previewLayout(applyPositions(...))`，拖动/落点/undo/保存仍写原 `positions`、不采用临时避让；按钮与菜单按单一选中子图/锁定/忙碌刷新 hidden、disabled、文案、`aria-expanded` 与原因；`toggle`/`expand-subtree` 只重绘，`release-subgraph` 先预检→`confirmRelease`→二次校验→算 placement→一次 PUT→成功才改状态并 `recordUndo`→重绘尽量保持视口；缺新按钮/dialog 的旧缓存 HTML 容错。跑 `tests.test_subgraph_canvas` 与 Task 1–5 的定向命令应绿；仅 `git add -- src/vari_ai/app/static/app.mjs tests/test_subgraph_canvas.py` 后 `git commit --only -m "feat: wire read-only expand and subgraph release into canvas" -- src/vari_ai/app/static/app.mjs tests/test_subgraph_canvas.py`。

### Task 7：隔离验收与结论
**Files:** 不改仓库；临时脚本、模型副本、布局与截图只在 `%TEMP%`，结论交主导；未实测不得写入设计/计划/README — **Interfaces:** 消费全部实现与定向测试；隔离服务用 `create_server(临时目录, port=0)` 或临时空闲端口，不碰当前服务、8010/8011。
- [ ] **隔离验收**：复制临时模型并配临时布局/临时图库副本，以随机端口启动隔离服务；headless 浏览器在明暗/窄屏下实测展开/收起/递归/多展开/同名分层/负坐标/空子图、双击进入与缩放、切换不脏不发 PUT 不入历史、重载还原；普通子图释放的确认/自动改名/布局线型/保存重载/Ctrl+Z/Y 一步往返且须显式保存；绑定实例只可展开不能释放、含绑定或草稿子树被拒且原因可见、取消/Esc/PUT 拒绝/竞态零残留、旧缓存 HTML 缺节点不报错。记录实际结果与未解问题。
- [ ] **收口**：复跑 Task 1–6 的全部定向 JS/Python 命令（不跑全套、不跑 `tests/js/routing.test.mjs`），核对 `git diff` 只含本功能文件且无 `examples/model.json` 等；失败按现象回改所属任务后重跑，以实际输出为准。
