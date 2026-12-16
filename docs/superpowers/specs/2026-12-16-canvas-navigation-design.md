# Canvas Navigation and Undo Design

**Date:** 2026-12-16 · **Scope:** `feat/graph-flow` only · **Status:** design for the two tasks in the companion plan

## Problem and constraints

变量目前只有 `.chip`（没有可见插孔），左键按下变量主体会立刻调用 `startWireDrag`，所以无法拖动变量；画布是 `#canvas` 里的 SVG 稳定帧（`viewBox`/宽高等于世界坐标帧）加滚动条，没有缩放和平移；编辑只有逐次 PUT，没有撤销。用户要的是可发现的双侧连接点、拖主体移动、PPT 式画布导航和有界 Ctrl+Z。

必须沿用现有 SVG/原生 ESM、v2 文档模型、整份 `PUT /api/model`、`adoptShapes`（含 `bindings`）、草稿 `state.drafts` 与 `withDrafts/withoutDrafts`、`positions.mjs` 世界坐标和可滚动 `#canvas`。不换库、不加 npm、不改 Python/模型协议、不持久化位置或视口，不碰 8010/8011、真实模型或图库。

## Task 1 — variable gestures and viewport

### Variable body and wire handles

- **取舍：主体=移动，插孔=连线。** `pointerdown` 先检查事件目标是否在 `[data-wire-handle]`：是则从该侧插孔开始现有连线拖拽（仍无阈值，取消规则同现有）；否则变量主体左键进入 `startItemDrag`，复用既有 `pointerDrag` 的 5px 阈值、单选/多选整组移动、Ctrl/Cmd 拖复制、取消恢复、松手后 `positions`/避让连线重绘。主体任何情况下都不调用 `startWireDrag`；中键留给画布平移。端口点击→`connectSelectedVariable`、变量点击→`selectVariable`、拖到端口后的 `ignorePortClick` 全部保留。
- **稳定结构与常驻外观。** 每个 `.variable` 在 `.chip` 之上追加左右两个 `g.wire-handle`，带 `data-wire-handle="left"|"right"`；视觉圆心为变量盒左右边中点（`x`、`x+w`，`y+h/2`），与 `routing.mjs` 现有边端点一致。视觉圈约 r=4.5、命中圈约 r=8（透明、可点、`cursor: crosshair`），只在两侧小圆内抢事件，不扩大成整条边，`.chip`/`.node-box` 原样保留。常驻就有对比：用 `--accent`/`--accent-deep` 描边或内芯（与 `--panel-bg`/`--canvas-bg` 区分），悬停反转为 `--accent` 填充；`.variable.selected .wire-handle` 与选中变量同一强调色；中文 `<title>` 说明「从左侧/右侧插孔拖到端口连线」。
- **线从插孔出发。** 左右两侧都是可变源，均可拖到已有模块的 `.port-hit`：`inputs`、`outputs` 与 `data-port-append="true"` 的 `+` 口（仍由 `setPort`/`wireVariable` 处理，追加逻辑不变）。`startWireDrag` 改收插孔圆心作为线起点；`.drag-edge` 跟随指针（`canvasPointFromClient`），松在空处、Esc、失焦、`pointercancel` 都不写；加 `pointercancel`/`blur` 清理。没有移动的插孔点击仍冒泡到 `.variable` 的 click 做选择。

### Viewport

- **纯状态与坐标。** 新增无 DOM 的 `viewport.mjs`，状态 `{zoom, panX, panY}`；缩放夹在 0.25–3（25–300%），按钮步长 1.25，滚轮用连续因子（建议 `exp(-deltaY * 0.0015)`）。`state.frame` 仍是 `stableFrame` 算出的世界帧，不因缩放改写；有效视口 `viewport` 与 `applyFrame` 同源（可见内容区 `clientWidth/Height - 24`）。可视世界窗宽高为 `max(frame.w, viewport.w/zoom)`、`max(frame.h, viewport.h/zoom)`（等价于世界帧最小宽高 ≥ 有效 viewport/zoom）；不足时以 frame 中心为心补足额外世界留白，SVG CSS 尺寸 = 世界窗×zoom ≥ viewport，永不小于可见画布。`viewBox` 取其原点 `frame中心 − 世界窗/2 + panX/panY`；100% 时退化为既有 frame+pan。世界坐标、布局、位置 Map、路由完全不变；小于 100% 时 SVG 绘制矩形不小于可见画布、可视世界范围 ≥ viewport/zoom，平移可看到世界窗任意位置且不裁切/丢失。所有命中与落点继续只走 `getScreenCTM()`（`canvasPointFromClient`/`svgPoint`），不在手势里用 `scrollLeft*zoom` 之类的换算。
- **滚轮缩放。** 在 `#canvas` 上加 `{passive:false}` 的原生 `wheel`：无修饰键即可缩放，Ctrl/Cmd+滚轮也缩放；只拦截画布上的滚轮，详情、组件库与对话框的滚动、输入框和弹窗热键不受影响；拖动/连线/框选/调色板拖拽期间忽略。锚点取滚轮下世界点，先由纯函数算新视口，更新 DOM 后用 CTM 校正滚动（可达滚动边界时再校正 pan），令该世界点仍在鼠标下，即使滚动条出现/消失也不漂。
- **平移。** 中键拖，或空格+左键拖（含空画布、悬停节点/变量/插孔/端口、最初无滚动条及滚动边界）是纯视口操作：canvas 捕获阶段拦截，不触发框选/连线/移动；空白无空格左拖仍是框选。平移用 `panBy` 的像素位移，窗口监听 `pointermove/up/cancel` 与 `blur`、Esc 退出；滚动条不可用时由 `panX/panY` 承接，不被边界卡住。空格在输入/按钮/可编辑区/弹窗中不启用，松开、失焦即清；中键同时抑制 auxclick。
- **可见控件与提示。** 在 `#canvas-area` 右下角（不放在可滚动 `#canvas` 内，不挡错误浮层）加紧凑控件：`#zoom-out`、显示百分比的 `#zoom-reset`（点击恢复 100% 并把 pan/scroll 归位）、`#zoom-in`、`#zoom-fit`（把当前内容框按 24px 留白放入视口并居中，只缩不放，最多 100%，最小 25%）。`#zoom-reset` 文本随缩放更新；`#zoom-hint` 与 `#canvas` title 写「滚轮缩放 · 中键拖动 / 空格+拖动平移」。沿用主题 token，窄屏收窄尺寸且不遮住控件。
- **边界。** 视口只在页面内存，不写入模型/PUT/history/dirty；载入模型归 100%，切作用域重置 pan 与滚动但保留 zoom，`arrangeScope` 重置帧时同样归零 pan。拖动中帧向外扩张（`applyFrame`）也必须保住指针下世界点：先按 CTM 补偿滚动，滚动到界仍差的部分补到 pan。缩放/平移入口在活动拖拽期间禁用。

## Task 2 — bounded undo

### Model and coverage

- **取舍：整图快照而非逆操作。** `history.mjs` 只做纯状态：`{limit:50, epoch, entries}`，每项 `{epoch, path, label, before, after}`；快照深拷贝 `{doc, drafts, positions, originHints, bindingsKey}`（drafts/positions/originHints 排成稳定数组，bindings 只存比较用摘要，绝不从快照恢复）。整文档 PUT 和草稿混合语义使逐操作逆算易漏边界；整图快照简单可靠，代价是 50 份克隆；无持久化。`captureSnapshot` 忽略选区、焦点、视口和 `state.frame`。
- **覆盖。** 每个完成并成功的操作恰好一步：变量/节点单选与多选移动、整组移动、Ctrl/Cmd 拖复制、剪贴板粘贴、自动整理、子图复制/空白子图、子图新建/成组/删除；草稿创建（节点表单与算子弹窗）、草稿字段编辑、草稿删除、草稿连线/移除端口（含随后提升；一次手势仍是一步）、草稿字段提升；普通模块/变量/子图增删改名、变量表单应用、普通字段编辑（沿用 200ms 防抖，一个提交周期一步）、普通连线/移除端口、solve 切换。字段连续输入合并；拖拽、取消、失败、无变化、仅选中/视口/保存不入栈。
- **作用域与顺序。** 单一全局按完成顺序的整图栈，不按作用域分栈（分栈会让子作用域的整图快照覆盖之后父作用域的操作，或造成误回退）。每项记发起时的 `path`；成功撤销后切到该 `entry.path` 并在该处显示结果。作用域切换本身不入栈不清栈；校验要求目标路径仍存在，且当前状态与栈顶 `after` 一致，否则拒绝；按时间倒序撤销，不会拿旧快照改错图。

### 校验、应用与失败

- **先校验再恢复。** `validateUndo` 检查：栈非空且 `epoch` 匹配；非 `documentBusy()`、非锁定视图、无活动手势/弹窗（由键盘和按钮入口另守）；当前快照（含 doc、drafts、positions、originHints、绑定摘要）与 `entry.after` 相同；`entry.before` 中 `entry.path` 有效且草稿键对得上节点。返回 `{ok, entry, target, needsPut}` 或中文错误码（`empty/blocked/epoch/stale/missing/invalid`）。任何拒绝都不出栈、不改状态。
- **纯本地 vs PUT。** `needsPut = 去掉草稿后的目标文档 != 当前非草稿文档`；纯布局/整组/自动整理以及只改草稿的创建/编辑/删除/连线（未提升）不发 PUT，恢复 doc/drafts/positions/originHints 即可。正常文档改动及草稿提升的撤销，构造**目标非草稿文档**（用目标快照里的 drafts 剥草稿，而不是当前 `state.drafts`），只经现有 `putModel(..., "undo")` 的串行链发一次整份 PUT；绝不直接调保存接口/写磁盘。
- **接受后。** 用 `adoptShapes(payload)` 采纳服务端 `shapes`、`scope_shapes` 与 `bindings`，用 `withModules` 把目标快照的草稿合并回服务端回文；写入 positions/originHints，`docVersion` 递增，出栈，切到 `entry.path`，清空选区并重绘；`putModel` 已把 dirty 置为未保存，撤销成功后仍需用户「保存」。若回文的绑定摘要与目标 `before` 不符，视为外部边界：采纳服务端结果、清空历史，不再用旧栈。纯本地撤销不走 `markServerChanged`。
- **失败重试。** 服务端拒绝、异常、校验失败都保留当前文档/选区/视口与栈顶条目，显示定位中文错误；用户修正或重试时条目仍在。撤销成功后才 `popUndo`，撤销本身不再入栈，无重做。
- **保存与外部边界。** 保存不新增/清空历史：成功后仅把栈顶 `after` 重基为已采纳的服务端规范文档（`rebaseTopAfter`），不计步；载入模型清空。`publish`、`insert`、`edit-copy`、`detach`、`upgrade`、算子注册/目录替换等改变绑定、图库或目录的外部成功操作，以及 `load`，都是硬边界：成功后 `resetHistory` 使 `epoch+1` 并清空；旧 epoch 的在途完成不入栈。快照里的绑定只用于比较，撤销从不伪造、恢复或绕过服务端绑定与锁定校验。

### 快捷键与入口

- 工具栏加始终可见的 `#undo`（不是唯一实心按钮；`#save` 保持唯一实心），`title`/`aria-label` 含「撤销：<最近操作>（Ctrl+Z）」与 `aria-keyshortcuts`；无历史、忙、锁定时禁用，不依赖选区，焦点在按钮上也能继续 Ctrl+Z。
- 全局 `keydown` 捕获 Ctrl/Cmd+Z：必须排在全部原生弹窗守卫、`wireDrag`/`pointerDrag`/`marqueeDrag`/`paletteDrag` 早退之后；先让 `isFormControl(target)`/contentEditable 走浏览器原生文字撤销，忽略 IME 组合（`event.isComposing`/keyCode 229）与 repeat；`isLockedView()`/`documentBusy()` 拒绝并给中文原因。不拦截 Ctrl+Shift+Z（无重做）。`#undo` 点击与快捷键共用同一 `undoHistory()`。

## Out of scope and risks

不做重做、视口/位置持久化、跨设备历史、布局写入模型、撤销外部导入/图库、后台多用户同步、触控手势。主要风险：插孔命中区与主体/端口点击冲突；缩放下 CTM 与滚动/帧扩张的锚点漂移；撤销与字段防抖、草稿提升、保存规范化及绑定边界交错；已由计划测试与临时浏览器验收锁定。
