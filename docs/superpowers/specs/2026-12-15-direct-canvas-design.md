# 直接操作画布设计：复制粘贴、拖动、组件列表与按需详情

2026-12-15。承接 `2026-12-14-graph-flow-design.md` 与 `2026-12-15-versioned-subgraphs-design.md`。用户要求把编辑器从“逐个打开表单”改成类似 PPT 的直接操作：Ctrl 点击多选、Ctrl+C/V、Ctrl 拖动复制、普通拖动移动、由左侧列表拖入组件并在落点弹出配置；右侧详情默认收起，随选择打开。用户已全权委托，直接设计并实施，不再等待逐项确认；以下是拟定的默认取舍。

## 目标

- 主操作直接：选、拖、复制、粘贴、框选、成组；变量无修饰拖动仍是连线，Ctrl/Cmd 拖动变量才复制。
- 左侧可搜索、可折叠的组件列表：内置/启动导入算子、网页注册的形状算子、当前作用域可复用的普通子图、空白子图、带明确版本的已发布组合模块。鼠标/笔可拖到画布，触屏和键盘可直接点；**放下后**才打开对应配置弹窗，确认后才选择并定位。
- 右侧详情默认收起、不占位；点变量/节点/子图打开对应表单，Ctrl 多选显示选区摘要与成组，空白/Esc/收起关闭；无选择可由工具栏显式打开手工创建与注册入口。
- 保留：未连线草稿、注册形状算子、版本实例锁定/升级/副本/解除、变量拖线、框选、保存、明/暗主题、v2 文档与整份 PUT 校验。
- 位置只在当前页面会话保存（“视图偏移”），不写模型；可一键自动整理。

### 非目标

- 不改 `document.py/graph.py/module.py/examples`，不向模型或子图加位置、面板、剪贴板等任何 UI 字段，不改绑定索引格式，不改发布/插入/升级/副本/解除的请求与保护。
- 不做系统剪贴板、跨作用域粘贴、多选批量删除、撤销栈、画布缩放/平移、模块改名、图库删除；不引入构建或运行时依赖。
- 不重写图引擎：`layoutScope` 仍是唯一自动布局，`planEdgeRoutes` 仍是唯一路由。

## 现状依据（本工作树 feat/graph-flow 5b8dcc1）

- `state.selected` 是单对象；框选用另一套 `state.marqueeNames`（只收叶子模块，草稿被排除），两者互不一致；`groupSelection` 只读 marquee。
- `app.mjs` 每次变更都拷完整 v2 文档后经 `putModel` 串行 PUT；草稿只存在 `state.doc` 与 `state.drafts`（JSON 路径集合），`withoutDrafts` 把它们从 PUT 去掉，成功后 `withDrafts`/`withModules` 合并回来；失败用 `restoreLocal` 回滚。`documentBusy()` 覆盖 PUT/字段防抖/保存，`editBlocked()` 再加锁定视图。
- `doc.mjs` 的 v2 规则：变量与模块同名不冲突；变量名可被嵌套作用域私有声明遮蔽；端口按最近声明解析；节点输出是唯一写出；变量/节点删除和成组都有引用保护。`renameVariable` 已示范按词法遮蔽只改真实引用。`groupModulesIntoSubgraph` 不改入参。
- `layout.mjs` 返回纯坐标：`modules[*].{name,kind,x,y,w,h}`、`variables[*].{name,x,y,w,h}`、`edges`、`width,height`。文档不存位置；路由与命中都由这些坐标驱动。`frameGraph` 目前按 DOM 内容外接框居中并重设 viewBox/宽高，`#canvas .graph { margin: auto }`；手动移动后若继续用内容中心重算，视口会跟着移动、光标下节点会“跳”。
- `app.mjs` 的 `svgPoint` 已用 `getScreenCTM()` 把指针换算为 SVG 用户坐标，滚动/缩放口径正确；变量指针按下即开始拖线；节点只有 click/dblclick。
- 绑定：`bindingAt/enclosingBinding/isSubgraphLocked/resolveBinding/bindingBadge/boundaryHints` 在 `subgraph.mjs`；`originHints` 只活在本页 Map，键为 `originKey(path,name)`；普通复制不能调 `edit-copy`：它只为根副本生成无绑定普通子图，但会把后代绑定克隆到新路径（新 `instanceId`），并改动内存绑定；这些绑定变更只在显式保存成功后才写入索引。普通页面复制不产生任何新绑定。插入必须走现有 `/api/subgraphs/insert/preview + insert` 的令牌与绑定校验。
- `/api/ops` 条目只有 `{op, fields}`，没有来源；网页注册形状算子可从 `shape_ops.installed_shape_ops()` 识别。要诚实地分“内置/启动导入”与“网页注册”，在 `app/server.py` 的 HTTP 响应层为 `/api/ops` 与注册响应增量加只读 `origin: "shape" | "module"`；不改变公共 `catalog()` 的返回值与既有测试，不是模型字段。
- 右栏 `#inspector` 固定 304px 且始终占位；错误列表在栏内；`#library-panel` 是三个 select 的旧插入入口。窄屏仅 `@media(max-width:900px)` 缩右栏。

## 方案与取舍

### 1. 分层原生模块，不重写图引擎

在现有 ESM 上新增五个无 DOM、可 `node --test` 的纯模块，`app.mjs` 只做事件、DOM 与事务编排：

| 模块 | 职责 | 任务 |
|---|---|---|
| `static/clipboard.mjs` | 选区快照、名称分配、按词法作用域深复制（变量/模块/普通与版本子图/草稿/混合）、来源提示、跨域拒绝 | T1 |
| `static/selection.mjs` | 选择集增删/单选/裁剪、框选命中（节点、子图、变量）、成组信息与摘要 | T2 |
| `static/positions.mjs` | 按作用域+kind+name 的偏移 Map、叠加到布局、组移动、清当前作用域、稳定取景计算 | T2 |
| `static/palette.mjs` | 左侧分组模型、搜索过滤、禁用原因、名称预填、目录字段类型校验 | T3 |
| `static/panel.mjs` | 详情模式（closed/overview/variable/module/subgraph/multi）与标题/摘要 | T4 |

`doc.mjs`、`layout.mjs`、`routing.mjs`、`subgraph.mjs` 的既有导出保持；布局仍先自动算，再把位置叠上去。路由只看最终坐标，所以移动/负坐标后连线自动重算；不加位置进文档，也不把定位写进绑定。选择集替换旧的单 `selected` 与独立 marquee，但 `selectedVariable/Module/Subgraph` 在“恰好单选”时保持原返回值，旧表单/删除/发布逻辑尽量不动。

### 2. 页面内剪贴板与复制语义（T1）

- 不用系统剪贴板：`Ctrl/Cmd+C/V` 在非表单区域读写 `state.clipboard` 的**深拷贝快照**（原文档/原对象不共享引用），因此不会与浏览器的表单复制粘贴竞争。表单控件、对话框打开、锁定视图、忙时都不接管。
- 快照含：作用域路径、已选变量声明、已选节点深拷贝（含嵌套作用域）、相对草稿路径、来源绑定提示；不是浅拷贝，原对象之后改动不影响剪贴板，粘贴也不改剪贴板或原文档。
- 新名字统一 `<name>_copy`、`<name>_copy_2`、`<name>_copy_3`…（与已有 `edit-copy` 命名一致），分别避开目标作用域模块名/可见变量名与草稿名；模块名与变量名各自命名空间（v2 允许同名）。
- **共享外部输入**：被复制节点读、但未被选中的外部/可见变量保持原名，原图与副本共同读取。**输入也被选中**：同名新变量加入当前作用域，副本内所有未被私有声明遮蔽的引用改到新名，副本自连；原读者仍读原变量。
- **所有新写出独立**：被复制节点（含普通/版本子图）以输出端口写到的、解析到被复制子树之外的所有变量，都映射到在当前作用域声明的新变量；若该变量也被选中则用变量副本的新名。原图输出、原读者不动，绝不出现第二个写者。内部连接（同一选区内的写者→读者）随映射一起改，保持连接。
- **词法遮蔽**：先按原文档的作用域链解析每个叶子端口；解析到被复制子树内部私有声明的引用原样保留（只在子图内部，名字不必改），解析到外部的才按上条改写。新变量名同时避开目标作用域全部可见变量（含祖先，防止遮蔽捕获已有引用）与所有被复制子树内声明的变量名（防止新外层变量被副本私有声明遮蔽）。
- 被复制的子图保留内部结构与私有变量；其外部输入保持共享或按选中改名，外部写出分配新变量。选中变量只复制声明（dtype 与显式 shape，令其成为当前作用域新声明，即使原变量来自外层）。
- **版本实例普通复制**：深拷贝该子图快照，不携带绑定、不调后端；结果是无绑定、可编辑的普通子图；在会话 `originHints` 里给新路径写来源提示（`moduleId/version/definitionDigest/name`，来自原绑定）；原绑定与索引不变。副本内部嵌套绑定同样变为无绑定快照并给各自新路径来源提示（与既有 `edit-copy` 克隆后代绑定的行为不同；两者都不在保存前写索引，普通复制连内存绑定也不改）。回退方案：不提供任何“复制即绑定”的猜测；要新绑定只能从左侧列表拖入走 insert。
- **草稿/已保存混合**：纯函数返回新文档、新草稿集合、新选择、新来源提示与 `needsPut`。草稿副本继续留本地（键重映射到新路径）；保存部分与新增声明由 T2 用**一次**整份 PUT 提交（`withoutDrafts`）；若提交会因“已保存读取者只依赖草稿输出”等留下无效图，本地先显式拒绝，失败整笔回滚。仅草稿且无新增声明时完全不 PUT。
- **跨作用域显式拒绝**：粘贴只在复制时的同一作用域路径进行，否则 `copy-scope`、不改任何东西；已选/来源项在当前作用域不存在或类型不符报 `copy-invalid`；被共享的外部变量在粘贴时已不可见报 `external-missing`。不抛异常、不返回半成品。

### 3. 选择、拖动与位置（T2）

- `state.selection` 为唯一选择（数组，项 `{kind, path, name}`，kind ∈ variable/module/subgraph）。普通点击替换单选；Ctrl/Cmd 点击切换，保持已选顺序；空白框选完整包含的节点、子图、变量（`itemsInRect`），替换选择；草稿可被选中/移动/复制，但不可成组。Ctrl/Cmd 不区分左右键。空白单击、Esc、作用域切换、删除后清空。
- 变量无修饰 pointerdown 仍是现有拖线；端口热点/右键不触发节点拖动。节点与（Ctrl 按下的）变量在超过 5px 阈值后进入拖动：普通拖动 = 移动选择集；Ctrl/Cmd 拖动 = 复制（按下项已在选区内则复制整个选区，否则只复制按下项），拖动只显示影子，**松手后才**计算复制并 PUT；Esc/pointercancel/blur 取消且不写。原生 click 在拖动后抑制，避免改变选择。
- 位置是 `state.positions: Map<positionKey,{x,y}>`，键 = `JSON.stringify([...path, kind, name])`；只存手动偏移，未手动项取自动布局坐标。作用域 A 的 `module/name` 与 B、`subgraph/name`、`variable/name` 互不影响。多选组移动对每个选中项加同一世界坐标增量，保持组内相对偏移；允许负坐标。删除/改名时清理/迁移相应键；清空仅当前作用域。
- **落点真实**：拖动增量与落点都是 `getScreenCTM()` 换算后的世界坐标（滚动、缩放无关）。复制落点 = 原位置 + 拖动增量；粘贴 = 原位置 + `24px` 递增级联；列表放置 = 新块中心落在松手世界坐标（点击/键盘用当前可见画布中心）；不把屏幕坐标当成 SVG 坐标。
- **不跳的取景**：新增纯 `stableFrame`：首次按当前画布视口建立至少视口大的世界窗口，图小于视口时内容居中（保留观感），窗口不因内容变小/内容右移而重算；之后只向外扩，若向左/上扩则返回 shift，DOM 层把 `#canvas.scrollLeft/Top` 加上 shift 对应像素，保持世界→屏幕映射不变。`.graph` 用 `margin:0`，配合视口大小首帧，避免 `margin:auto` 从居中到不居中造成跳动。`state.frame` 在切换作用域、加载、自动整理时重置；选择变化走轻量重绘不重算。详情/列表开合只改变画布可用宽度，不触发取景重置，光标与已有图元不跳。
- **自动整理**：工具栏 `#arrange` 清空当前作用域的 `positions` 并重置 `frame`，恢复自动布局并居中；不写文档、不 PUT、不取消选择。位置不持久化，刷新后回自动布局；其他作用域偏移保留。
- **事务**：移动/自动整理纯视图不改文档、不走 PUT。复制类操作合成一个候选，`applyCopyPlan` 调一次 `putModel`（或纯草稿本地采纳）；等待时 `putInFlight/busy` 禁并发；服务端拒绝/网络错/落后回包恢复操作前的 doc、drafts、positions、selection、originHints 并显示中文错误（页内错误 + 对话框内错误）。`documentBusy()/editBlocked()` 期间不开始拖动、不复制粘贴；锁定视图只读且给原因。
- **Esc/输入守卫**：活跃拖动 → 取消；对话框由 `<dialog>` 自己处理且全局监听早退；非对话框时 Esc 先清选择（文档忙时不清），无选择才退作用域；在空白单击清选择。`isFormControl(event.target)` 时 Ctrl/Cmd+C/V 不 preventDefault；搜索框内 Esc 先清搜索词。窗口快捷键在 `state.pointerDrag` 时让位。
- 选择刷新信号：所有选择变更走 `setSelection(items, source)` → `onSelectionChanged(prev, next, source)` → `render()`；T4 只扩展该 hook 负责详情开合。T3 复用 `canvasPointFromClient/defaultDropPoint/placeItemAt/selectAndLocate` 与 `buildCopyPlan/applyCopyPlan`。

### 4. 左侧组件列表（T3）

- 新增工具栏 `#palette-toggle`（aria-controls/aria-expanded）与 `#palette`，位于画布左；桌面默认展开可收起，窄屏（≤900px）为覆盖抽屉，不挤压画布。`#palette-search` + `#palette-clear`；输入只重绘结果区，不替换输入框、不调全量 `render()`，不抢焦点。搜索不区分大小写，匹配名称/分类/版本/形态标签；无结果有说明；清空恢复折叠状态。
- 分组可折叠（`aria-expanded`）：**内置/启动导入算子**（`origin==="module"`）、**注册的形状算子**（`origin==="shape"`）、**子图**（当前作用域未绑定的普通子图，排除版本实例）+ 始终一条“新建空白子图”、**组合模块库**（每个模块每个版本单独一条，显示 `名称 · vN` 与分类；库不可用/缺失时说明原因，不阻断其他组）。发布/注册成功后立即重绘列表，保留搜索词、折叠状态、焦点。
- 每条是可直接点击的 `<button>`（触屏/键盘替代拖动；Enter/Space 原生可用）加独立拖柄（`touch-action:none`，可鼠标/笔拖动，避免劫持列表滚动）。`paletteView` 生成条目并给 `disabled/reason`：忙、锁定、有未连线草稿时插入禁用、图库不可用等，条目和 `aria-live` 区显示原因；不能拖/点。放置拖动的 ghost 跟手，落在画布内容区外、Esc、pointercancel、blur 均取消且无弹窗、无写入。
- 落在画布内 → 记下世界落点 → 只打开一次对应原生对话框；对话框打开或拖拽中拒绝新放置（防重复）；取消/Esc/取消按钮不改 doc/positions/selection/草稿。确认成功才写位置、选择并滚动到该项。
  - 算子：`#operator-dialog`，显示算子名，名称预填（`nextNodeName`，可改，检查占用），按 `/api/ops` 的真实 `fields` 生成输入：`catalogDefaults` 预填、复用现有字段类型渲染与 `fieldType/isFactoryField` 规则；确认时经 `operatorFieldValues` 做类型/必填检查（中文逐字段错误），经 `addModule` 生成**带字段、空端口的草稿**（不 PUT、不提升），之后照旧拖线提升。
  - 普通子图：`#subgraph-copy-dialog`，名称（`copyName` 预填、可改）+ 复制参数（“复制内容”默认保留内部变量/节点/接线/草稿；取消勾选=只建空白子图）；只读展示自动分配的输出新变量/共享输入说明。复制走 T1/T2 的深复制与单次 PUT；空白走 `addSubgraph` 的整份 PUT（沿用草稿剥离）；成功后放置、选中、定位，不自动进入子图。
  - 组合模块：不新建弹窗，复用 `#insert-dialog`；由列表条目带入 `moduleId/version` 和落点。沿用现有版本端口行、预览令牌、`X-VariAI-Request`、错误、忙态与绑定保护；有草稿/锁定/已有预览时按原规则拒绝并解释。成功后才把新实例放到落点、选中、定位并生成真正的新绑定。
- 视觉：新控件只用现有 token 与 8px 节奏；折叠标题/条目/拖柄/搜索有明确 hover/focus-visible/aria；深色一致；840×740 下不横向溢出、可滚动、可点。

### 5. 按需详情（T4）

- `#inspector` 默认 `hidden` 不占位；`state.detailsOpen=false`。点变量/节点/子图 → `setSelection` 的 `onSelectionChanged` 置 true 并显示对应内容；Ctrl 多选 → 选区摘要（数量、按 kind 计数；含草稿提示）+ `#group-selection`；无选择/空白点击/Esc/删除清空 → 关闭。显式 `#details-close` 收起；工具栏 `#details-toggle` 可随时开/关，无选择打开时显示“创建与导入”概览（新建变量/节点/子图、注册形状算子、外层变量入口）。
- 模式由纯 `panelMode(open, selection)` 决定：`closed` / `overview` / `variable` / `module` / `subgraph` / `multi`；复用现有 `#variable-form`、`#module-form`、`#subgraph-form`、`#publish-subgraph`、`#version-panel`、`#op-register-open`、`#group-selection`，按模式显隐而不是复制表单。单子图显示发布/版本信息；绑定/锁定视图仍按 `currentVersionBinding` 显示升级、编辑副本、解除；外层变量沿用 `renderOuterVariableSelect`（仅详情打开时可见）。保留删除（Delete/按钮）、保存、建组、错误定位入口。多选删除不做（Delete 仅单选时生效并解释原因）。
- 错误列表 `#error-list` 移出右栏成为画布左上角的按需浮层（无错误隐藏），永不因收起详情而丢失；错误点击定位仍选中目标并自动开详情。
- **防失焦/挤压**：工具栏与侧栏开关只改容器显隐/宽度，不调全量 `render()`；$renderInspector$ 不替换正在编辑的输入（字段列表按“节点+算子”键缓存，只有该键变化才重建）；`#palette-search` 只更新结果区。详情打开仅从右侧挤压画布宽度，画布左缘与 `stableFrame` 不变，CSS 不重新居中内容，因此已有图元和正在拖的光标不跳。
- 统一右侧/左侧/工具栏视觉：标题、关闭/切换按钮、搜索、分组、条目、摘要、浮层错误使用同一组 token、圆角、hover/focus；窄屏把两栏做覆盖抽屉（不挤压、不横向溢出），深色用同一组角色 token。

## 约束如何落地

| 约束 | 处理 |
|---|---|
| 标准库、Python≥3.11、原生 ESM/SVG、无构建 | 只新增 `.mjs`/CSS/HTML/测试；`server.py` HTTP 层仅多算只读 `origin`（`catalog()` 公共接口不动）；无新依赖、无打包。 |
| v2/绑定/PUT/校验 | 不新增模型字段；位置/选择/剪贴板/面板不进 doc。所有可保存变更仍走整份 `PUT` 与 `Document.load`；绑定只由现有 insert/upgrade/edit-copy/detach 路径产生；普通复制无绑定；索引不因复制/移动改变。 |
| 未连线草稿 | 新算子落点仍是带字段、空端口的本地草稿；复制草稿仍本地；PUT 永远剥离草稿；混合复制一次 PUT、失败回滚。 |
| 注册自定义算子 | 仍只走现有受限形状注册；列表 `shape` 组即时出现；不改注册/持久化边界。 |
| 版本实例保护 | 锁定/忙禁止编辑与复制移动；普通复制=无绑定快照+来源提示；列表拖入=现有 insert 预览令牌+新绑定；升级/解除/编辑副本语义不变。 |
| 连线与框选 | 变量无修饰拖线保留；端口点击/右键命中优先；框选升级为通用多选但成组仍只接受当前作用域普通叶子节点。 |
| 禁用有解释 | 列表条目 `disabled+reason`、工具栏 title/aria、锁定/忙/草稿/图库不可用/跨域粘贴/多选删除都有中文可见原因。 |
| 表单内剪贴板不抢 | 页面内部剪贴板，仅非表单/非对话框/非忙时接管 Ctrl+C/V；输入框保留浏览器行为；搜索框 Esc 只清词。 |
| 明/暗/窄屏 | 沿用角色 token；两栏在 ≤900px 为覆盖抽屉；首帧视口化+margin 0 消除滚动/挤压跳动；Edge 验收含浅/深 1280×820、840×740。 |
| 中文与保存主按钮 | 所有新文案中文；`#save` 仍是唯一强调实心主按钮；新按钮用普通/次要样式。 |

## 验收抓手

1. **T1 纯逻辑**：单/组模块、普通/版本子图、变量、草稿、混合选择；非浅拷贝/冻结输入；共享输入、输入也选中自连、内部连接、独立写出/原读者不变、私有遮蔽不改、新名避让可见与子树声明、重名递增、跨作用域拒绝、来源提示、`needsPut`。
2. **T2 纯逻辑+静态**：选择切换/裁剪/框选/成组信息；位置键隔离、叠加不改布局、组偏移/负坐标、清当前作用域、稳定取景；app 静态断言所有入口经 `editBlocked`、键盘/表单/弹窗守卫、PUT 失败回滚、点击拖动后抑制 click。
3. **T3 纯逻辑+静态+服务**：`paletteView` 分组/搜索/禁用原因/版本；`nextNodeName`/`operatorFieldValues` 类型错误；`/api/ops` `origin`；对话框/拖拽/Escape/取消/成功放置与列表即时刷新断言。
4. **T4 纯逻辑+静态+真实 Edge**：`panelMode`/标题/摘要/开合；详情默认 hidden、显隐、错误浮层、防失焦；README 实操示例；独立临时模型/图库/随机端口的真实指针拖拽、键盘、PUT、保存重载、锁定/忙、明暗窄屏与刷新后位置复位。

## 留给实施者的细节

- `stableFrame` 的首次视口内居中像素与滚动补偿的 DOM 实现（纯函数已规定不缩/只外扩/返回 shift）；新建/删除/字段宽度变化后的帧保留策略按“无跳”验收微调。
- `#palette`/详情栏的精确 CSS 尺寸、图标、分组空态文案；原生对话框内部字段排列；Playwright 脚本与截图存放于 `%TEMP%` 的具体路径。
- `origin` 之外的目录元数据不加；错误文案保持中文、可定位；`panelSections` 一类的展示细节可放在 app 内而非再增纯模块。
