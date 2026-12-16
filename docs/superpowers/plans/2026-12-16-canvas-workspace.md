# 画布工作区四阶段实施计划

> **给执行者：** 按任务依赖逐项实施；步骤用 checkbox 跟踪，每步先写红测再实现。PowerShell 中 `node --test` 的文件逐个列出；提交只包含任务列出的文件。入口接线集中在 Task 6。

**Goal:** 在不改 v2 模型与整份 PUT 合同的前提下，交付独立布局保存、有界撤销/重做、吸附与排列、重复端口与避障连线、统一菜单、数据流/错误追踪、跨层搜索与小地图/分级缩放。

**Architecture:** 纯逻辑与新控件拆成无 DOM 函数或 `createXXX(api)` 工厂，经只读 `context()` 与 `act(action,data?)` 接入既有业务；布局用独立 sidecar 与 `/api/layout`，不混入模型与历史。`index.html`/`style.css` 只在 Task 4 集中修改，`app.mjs` 只在 Task 6 集中接线；入口调用各模块的 `render`/`viewChanged`。

**Tech Stack:** 原生 ESM + SVG + 既有 CSS/DOM；Python 标准库 HTTP；`node --test` 定向 JS、`unittest` 定向 Python、headless Edge 仅用于临时验收。无新依赖或构建步骤。

**Spec:** [画布工作区设计](../specs/2026-12-16-canvas-workspace-design.md)

## Global Constraints

- 只写本任务列出的文件；不碰真实模型/图库与其它分支、样例文件；验收只用临时模型副本、临时库和随机端口；不合并、不推送。
- 布局、草稿、选区、视口、绑定不进模型，布局保存不触发模型 PUT；模型保存状态、布局脏状态与 warning 分开，旧服务不自动重启；只读边界与锁定规则不放松。
- 沿用既有原生 JS/CSS/DOM 与 Python 标准库，不新增依赖；中文界面、既有浅色小控件/蓝色强调、明暗主题、窄屏可用、原按钮 id 与可访问契约保留。
- 输入框/textarea/contentEditable、IME 组合、弹窗、活动手势、锁定视图优先于任何画布快捷键；只读实例与外层子图边界保留原因和进入子图入口。
- 先红后绿，只跑定向测试（不跑整套），不删既有断言、只按已确认新语义修改冲突断言；提交只 `git add` 任务列出的具体文件。

## Review Focus

- 旧服务与布局保存：无 `X-VariAI-Layout` 零 `/api/layout` 请求，有布局改动时提示重启且模型仍可保存；新服务在显式模型保存成功后调用独立布局保存（不靠布局 dirty）；相同有效 payload 后端 no-op，模型结构变化也要同步指纹；读取不可靠时未变或空回退跳过 POST 以保留旧文件；模型成功/布局失败不谎报已保存。→ Task 1 的 JS/服务测试，Task 6 双服务与保存顺序验证。
- 重做分叉与失败：撤销后新编辑清重做；净零、失败、保存不清；校验或 PUT 失败不弹栈；硬边界清两栈、旧 epoch 无效。→ Task 2 `history.test.mjs` 重做用例，Task 6 接线契约。
- 重复端口与避障：`x*x` 两条线按 index 各自命中/编辑互不影响；手工直线与折点不被自动避障改写；子图端口不塌缩。→ Task 3 `routing.test.mjs`、`edge-path.test.mjs`。
- 拖线提示边界：形状未知绝不绿灯；同口、同模块自读、草稿混合、方向错、只读按规则着色；Esc、失焦、换层清空；最终以服务端校验为准。→ Task 3 `wire-hints.test.mjs`，Task 6 浏览器验收。
- 跨层与保护样式：同名变量在子图内定位/追踪到正确 path；lens 不覆盖选中、锁定、草稿样式；输入框/IME/弹窗不劫持 Ctrl+Z 或 Ctrl+F；LOD/小地图不改命中、拖动与路由。→ Task 5 两个测试文件，Task 6 验收。

---

### Task 1: 独立布局存储与旧服务兼容

**Files:** 新建 `src/vari_ai/app/layout_store.py`、`src/vari_ai/app/static/layout-store.mjs`、`tests/js/layout-store.test.mjs`、`tests/test_layout_store.py`；修改 `src/vari_ai/app/server.py`。
**Interfaces:** 消费 `GET /api/model` 的 `fetchJson`、既有同源/请求头/长度/JSON/原子替换守卫、`positionKey`/`edgeKey`/`pruneEdgeStyles`。产出 `layout_store.py`（版本、模型指纹、清洗、原子保存、空布局清除与相同 payload 的 no-op）；`GET /api/model` 响应头 `X-VariAI-Layout: 1`；`GET/POST /api/layout`；`layout-store.mjs` 导出 `loadLayout(doc)`、`saveLayout(doc,positions,edgeStyles)`、`layoutKey(doc,positions,edgeStyles)`、`setLayoutSupport(enabled)`（doc 为纯模型；旧服务零请求；`saveLayout` 返回可见 warning；读取不可靠时未变或空回退的保存跳过 POST 并提示保留旧文件；请求体由本任务自洽约定，不含布局以外数据）。
- [ ] **Step 1 — 红测：** JS 覆盖未支持零请求、脏布局重启提示、支持时 GET/POST、清洗/过期/告警/失败不抛、不可靠读取下未变或空回退跳过且改动后可保存；Python 覆盖缺失/损坏/版本/过期丢弃/空清有效文件/安全头/上限/原子写、相同 payload no-op 与模型结构变更后的指纹同步；运行 `node --test tests/js/layout-store.test.mjs` 与 `$env:PYTHONPATH='src'; python -m unittest tests.test_layout_store -v`，应红。
- [ ] **Step 2 — 实现：** 服务端与 `layout-store.mjs`；`layoutKey` 只算有效键并规范化顺序；读取/保存失败返回 warning 不抛，旧服务不 fetch；读取不可靠时记录基线，未变或空回退跳过保存，相同有效 payload 后端 no-op。
- [ ] **Step 3 — 绿与提交：** 回归 `node --test tests/js/layout-store.test.mjs tests/js/positions.test.mjs tests/js/edge-edit.test.mjs`、`$env:PYTHONPATH='src'; python -m unittest tests.test_layout_store tests.test_app_server -v`；提交仅本任务文件，不碰 `app.mjs`。

### Task 2: 有界重做、吸附与排列

**Files:** 修改 `src/vari_ai/app/static/history.mjs`、`src/vari_ai/app/static/alignment.mjs`、`src/vari_ai/app/static/alignment.css`、`tests/js/history.test.mjs`、`tests/js/alignment.test.mjs`；对接 `tests/test_canvas_history.py`（Task 6 接线时跑）。
**Interfaces:** 消费历史快照/limit/epoch/path、`positionKey`/`withMovedItems` 与只读 `context`（`positions/path/layout/selection/view`）。产出 `history.mjs` 的 `{limit,epoch,entries,redo}`、`topRedo/pushRedo/popRedo/moveRedoToUndo/validateRedo`；`pushUndo`/`pushUndoCoalesced` 清重做、`resetHistory` 清两栈、`rebaseTopAfter` 同步重基 undo.after 与 redo.before。产出 `createAlignment(api)→{snap,clear,arrange,nudge}`：约 5 屏幕像素阈值、Alt 关闭、参考线与等距标记、八种 arrange 模式、`nudge` 世界单位，返回新 Map 或 null。
- [ ] **Step 1 — 红测：** 重做有界/镜像校验/新编辑清空/保存重基/失败不弹栈/硬边界清两栈；snap 阈值随 zoom、Alt、拖远释放、负坐标、多选、等距、arrange/nudge 不改入参、不足项返回 null；运行对应 `node --test` 应红。
- [ ] **Step 2 — 实现：** 重做纯状态与对齐工厂/CSS；不改 `app.mjs`，由 Task 6 在拖动、键盘、菜单接入并用 `recordUndo` 记一步。
- [ ] **Step 3 — 绿与提交：** `node --test tests/js/history.test.mjs tests/js/alignment.test.mjs tests/js/positions.test.mjs`；提交仅本任务文件。

### Task 3: 重复端口、避障与拖线反馈

**Files:** 修改 `src/vari_ai/app/static/routing.mjs`、`src/vari_ai/app/static/edge-path.mjs`、`src/vari_ai/app/static/edge-ui.mjs`；新增 `src/vari_ai/app/static/wire-hints.mjs`、`src/vari_ai/app/static/wire-hints.css`；测试 `tests/js/routing.test.mjs`、`tests/js/edge-path.test.mjs`、`tests/js/wire-hints.test.mjs`。
**Interfaces:** 消费 `planEdgeRoutes(layout,nodes,textBoxes)`、`route.{module,variable,side,index,port,segments}`、`styledRoute/edgeAnchors/insertWaypoint`、`planReconnect/edgeKey` 与既有 `createEdgeEditor(deps)` 注入。产出：按有序端口展开独立路线及 `route.obstacles={modules:layout.modules,variables:layout.variables}`；手动折线局部避障不改 Style waypoint、端点或进线方向；`createWireHints(api)→{show,clear}` 与 `show({edge,side,variable,clientX,clientY})`（新线 `side:"new"`、`edge:null`、`variable` 为源变量名；重接 `side:"module"|"variable"` 加 `edge:E`）；`createEdgeEditor(deps,hintsArg?)` 接受同一 hints。
- [ ] **Step 1 — 红测：** `x*x` 两线、`x,b,x` 的槽 0/2、子图端口顺序、改一条其余稳定；障碍避让与手动折点保持；提示按 index 判定、未知形状 amber、交换蓝、同口 muted、自读/方向/草稿混合/输出读者/只读红灰；运行对应 `node --test` 应红。
- [ ] **Step 2 — 实现：** `routing` 展开与避障、`edge-path` 局部避障、`wire-hints` 及 edge-ui 可选 hints 接线；无 hints 的旧控件仍可用，菜单/手柄不被遮挡。
- [ ] **Step 3 — 绿与提交：** `node --test tests/js/routing.test.mjs tests/js/edge-path.test.mjs tests/js/wire-hints.test.mjs tests/js/edge-edit.test.mjs`；提交仅本任务文件（app 新线调用在 Task 6）。

### Task 4: 统一工具栏与右键菜单

**Files:** 修改 `src/vari_ai/app/static/canvas-menu.mjs`、`src/vari_ai/app/static/canvas-menu.css`、`src/vari_ai/app/static/index.html`、`src/vari_ai/app/static/style.css`、`tests/js/canvas-menu.test.mjs`、`tests/test_canvas_menu.py`。
**Interfaces:** 消费共享 `api.context()/api.act()` 与既有按钮 id/可访问契约；产出 `createCanvasMenu(api)→{render,close,openPort}`；HTML 中 `#redo` 紧跟 `#undo`、`<span id="layout-status" hidden>`、`#trace-toggle`、`#graph-search`、`#minimap-toggle`，并链接 `edge-editor.css`、`alignment.css`、`wire-hints.css`、`flow-lens.css`、`graph-nav.css`、`canvas-menu.css`；按钮点击只在 Task 6 接线。菜单以 `act` 执行 select/copy/paste/delete/details/locate/enter/arrange/fit/zoom-reset/align(mode) 及端口 remove-port/connect/locate。
- [ ] **Step 1 — 红测：** 菜单模型覆盖空白/节点/变量/子图/端口、多选取舍与右击选中、对齐≥2/分布≥3、禁用原因、锁定与忙、子图进入、输出口无来源；静态契约覆盖新 id、`#redo` 相邻、CSS 链接与旧 id 保留；运行 `node --test tests/js/canvas-menu.test.mjs` 与 `$env:PYTHONPATH='src'; python -m unittest tests.test_canvas_menu -v` 应红。
- [ ] **Step 2 — 实现：** `canvas-menu` 与端口 `openPort`（明确「移除连接」、按已选变量改接、输入口查看来源）；`close()` 返回此前是否打开；`render()` 随忙/阻塞关闭；Esc/外部点击关闭、限界定位。
- [ ] **Step 3 — 绿与提交：** 更新 `index.html`/`style.css`/`canvas-menu.css`，保留窄屏/明暗/旧契约，跑绿并提交仅本任务文件。

### Task 5: 追踪、全局搜索、小地图与分级缩放

**Files:** 修改 `src/vari_ai/app/static/flow-lens.mjs`、`src/vari_ai/app/static/flow-lens.css`、`src/vari_ai/app/static/graph-nav.mjs`、`src/vari_ai/app/static/graph-nav.css`、`tests/js/flow-lens.test.mjs`、`tests/js/graph-nav.test.mjs`。
**Interfaces:** 消费只读上下文（doc/path/selection/shapes/view/layout）、`act("locate",item)`/`act("center",{x,y})`、`renderErrors` 的 `{path,message,...}[]` 与 `#trace-toggle`/`#graph-search`/`#minimap-toggle`。产出 `createFlowLens(api)→{render,viewChanged,errors,toggle}`（默认开，同步 `aria-pressed`）；`createGraphNav(api)→{render,viewChanged,search,toggleMap,close}`（同步 `aria-expanded`/`aria-pressed`）；`lodLevel(zoom)` 与 `data-gnav-lod=far|normal|near`（边界 0.75/1.5）；搜索最多 50 条并用面包屑区分同名跨层；错误高亮由 `errors(issues)` 独立驱动，不随 `toggle` 隐藏。
- [ ] **Step 1 — 红测：** 多跳上下游蓝/绿、循环、重复端口 index、子图遮蔽/跨层、错误映射与清除、错误高亮独立于 toggle；搜索全层/中文/正则特殊字符/同名跨层/键盘、小地图负坐标与居中换算、LOD 档位与默认折叠；运行 `node --test` 两文件应红。
- [ ] **Step 2 — 实现：** 追踪与悬停提示/错误样式、全局搜索与 ARIA/焦点恢复、可收起小地图与 LOD CSS；只读、定位不写历史/模型、不改命中与几何。
- [ ] **Step 3 — 绿与提交：** `node --test tests/js/flow-lens.test.mjs tests/js/graph-nav.test.mjs` 与两模块 `node --check`；提交仅本任务文件。

### Task 6: 入口接线、说明与独立验收

**Files:** 修改 `src/vari_ai/app/static/app.mjs`、`README.md`；新增 `tests/test_canvas_tools.py`；仅当旧说明/旧端口断言与新语义明确冲突时修改 `tests/test_edge_editor.py`、`tests/test_app_static.py` 的对应断言并保持等强验证。
**Interfaces:** 消费 Task 1–5 产物与既有 `state`、`fetchJson`、`putModel`、`adoptShapes`、`undoSnapshot/recordUndo`、`canvasPointFromClient/svgPoint`、`settleViewAnchor`、`renderErrors`、`removePortAt`、`isFormControl`、`documentBusy`、`isLockedView`。产出唯一共享 `api={svg,canvas,context,point,notify,act}`；`context()` 只读字段 `doc/path/layout/selection/positions/edgeStyles/drafts/bindings/shapes/view/selectedEdge/busy/locked/blocked/canPaste`；`act(action,data?)` 支持 select、locate、enter、center、fit、zoom-reset、arrange、copy、paste、delete、details、group、undo、redo、connect、remove-port、align、trace、search、minimap，全部进入既有真实业务并守 busy/lock/block。
- [ ] **Step 1 — 红合同：** `tests/test_canvas_tools.py` 覆盖工厂 import 与生命周期、context/act、`loadLayout` 在 positions 重置后、显式保存路径与布局调用顺序（`POST /api/model/save` 不以 dirty 为前提、成功后新服务总调布局保存、相同 payload 后端 no-op、读取不可靠时未变/空回退跳过、不额外发模型 PUT）、重做键/按钮、Ctrl/Cmd+F 守卫、hints 传参、openPort 替换直接删除、render/viewChanged；运行 `$env:PYTHONPATH='src'; python -m unittest tests.test_canvas_tools -v` 应红。
- [ ] **Step 2 — 接线：** 布局 load/save（`X-VariAI-Layout`、`setLayoutSupport`；文档载入后 `loadLayout`；显式保存成功后新服务总调 `saveLayoutAfterModelSave → saveLayout`，不靠布局 dirty，模型结构变化也同步指纹，相同 payload 后端 no-op，读取不可靠时未变/空回退跳过并提示；旧服务零布局请求、有改动提示重启；`#layout-status` 区分布局警告与未保存）；history 重做/撤销/方向键/快捷键及锁、草稿、IME 守卫；新线 hints.show/clear、`createEdgeEditor(..., hints)`、`openPort`、只读边界原提示、`renderErrors`→`lens.errors`；缓存/全量重绘都触发各 render，`viewChanged` 覆盖缩放、平移、滚动、侧栏变化；关浮层优先于选区/手势。
- [ ] **Step 3 — 说明与绿测：** 更新 `README.md`（模型与布局各自显式保存、旧服务需重启提示、重做、重复端口、右键菜单、吸附与排列、即时提示只是本地可达性、蓝绿追踪/错误、Ctrl+F、小地图与 LOD、只读边界）；跑 `tests.test_canvas_tools` 与受影响静态/服务测试。
- [ ] **Step 4 — 独立验收与提交：** 临时模型副本 + 随机端口 headless Edge，在明暗与窄屏验证新/旧服务、重启提示、布局重载、重做分叉、`x*x` 分别编辑、拖接、菜单/移除连接、追踪/错误、跨层搜索定位、小地图居中、LOD 与 25–300% 命中、无未捕获错误；跑任务 1–5 定向列表，提交仅本任务文件。
