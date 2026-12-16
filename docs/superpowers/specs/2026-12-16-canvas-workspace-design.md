# 画布工作区设计：布局、连线、追踪与导航

**日期：** 2026-12-16 · **范围：** feat/graph-flow · **状态：** 四阶段交互与边界约定，不是完工报告

## 目标与边界

- 目标：把画布做成可长期使用的图工作区——模型与布局分开显式保存，操作可撤销/重做，选中可吸附对齐和等距排列，重复端口各自成线并避障，菜单统一，数据流与错误可追踪，全局搜索与小地图可达，缩放分级呈现。
- 模型仍是唯一业务事实：v2 文档、整份 `PUT /api/model`、服务端校验与形状推导不改变。布局、线型、草稿、选区、视口、绑定都不进模型，不参与模型 dirty/签名/历史 PUT；前端即时反馈不代表服务端一定接受。
- 沿用既有原生 ESM、SVG、DOM、浅色轻量控件与蓝色强调、明暗主题和窄屏布局，不新增依赖或构建步骤。锁定实例和外层子图边界端口只读（保留原因与“进入子图”入口），普通子图内部按原规则可编辑；原生文本输入、弹窗、拖拽与 IME 优先于画布快捷键。

## 阶段一 布局与操作（独立持久化、吸附排列、重做）

### 独立布局、接口与兼容

- 布局是页面视图态：位置 `positions`（世界坐标）与连线样式 `edgeStyles` 按模型另存服务端可选的同目录 `model.layout.json`（v1，含模型结构指纹、`positions`、`edgeStyles`）。缺失即空布局且无警告；损坏、版本不兼容、读取失败或模型结构指纹不匹配时回退空布局并给非空中文 warning，绝不阻止打开或保存模型。只应用当前模型仍有效的键（`positionKey`、`edgeKey`/`pruneEdgeStyles`），过期条目安全丢弃；空布局只清除已有的有效布局文件（不删除无法识别或不可读的文件，给 warning），无变化或从未保存不创建空文件；不接受客户端路径，不写入草稿、选区、缩放、绑定或模型内容。
- 独立接口：新增 `GET /api/layout`、`POST /api/layout`（不随编辑或拖拽发送，只在显式保存模型成功后的独立布局步骤调用），复用既有同源/请求头/长度上限/安全 JSON 与原子替换防护；`GET /api/model` 成功响应带 `X-VariAI-Layout: 1` 才表示支持。前端 `setLayoutSupport(enabled)`；`fetchJson` 在 `GET /api/model` 检测该响应头。旧服务没有此头时不请求布局 API；有改变的布局待保存时只提示「当前服务不支持布局保存，请重启服务以使用布局保存」，不阻塞模型编辑或保存。新服务才读取/写入独立布局。
- `src/vari_ai/app/static/layout-store.mjs` 导出 `loadLayout(doc)→{positions:Map,edgeStyles:Map,warning}`、`saveLayout(doc,positions,edgeStyles)→{warning}`、`layoutKey(doc,positions,edgeStyles)→string`、`setLayoutSupport(enabled)`；doc 均为已去草稿纯模型。每个 document 初次载入在 `state.positions` 重置后 `await loadLayout(doc)`；载入属硬边界，重置历史。`layoutKey` 规范化比较有效键并排除过期项，不做逐帧整图序列化；布局保存不发模型 PUT、不产生历史条目或签名变化。
- 显式保存（`#save` / `Ctrl/Cmd+S`）先走既有模型保存路径：待写字段按原机制冲刷，随后调用 `POST /api/model/save`；不以模型 dirty 为前提，也不保证点击保存一定产生 `PUT`（待提交字段等原路径仍可能先发 PUT）。模型保存失败时不进入布局保存。成功后，新服务每次都会调用 `saveLayoutAfterModelSave → saveLayout(doc, positions, edgeStyles)`，不以布局 dirty 为条件：即使坐标未变、只是模型结构（变量、端口等）变了，也要同步布局文件中的新结构指纹；若与已有有效布局内容及指纹相同，后端返回 no-op 不重写文件。布局保存失败保留模型保存结果并显示 warning，不得谎报“布局已保存”。布局读取不可靠（warning 或请求失败）时记录基线；若布局仍未变或回退为空，保存跳过 POST 并提示保留旧文件，避免误删已有布局；确有布局改动时才继续尝试保存。`#layout-status` 有 warning 时显示「布局警告」（title 为原因），否则仅在有效布局 key 与已保存 key 不同时显示「布局未保存」，干净时隐藏；它不替代模型 dirty 或草稿提示。

### 吸附、排列与方向键

- `createAlignment(api)→{snap,clear,arrange,nudge}`。`snap({layout:drag.startLayout,items:drag.items,dx,dy,altKey})` 返回吸附后的 `{dx,dy}`，并在 SVG 上同步绘制不挡鼠标的细参考线与等距标记；阈值约 5 个屏幕像素，按 zoom 换算世界单位。吸附按可移动节点、变量、子图的边缘、中心与等距关系，支持多选整体移动与负坐标，组内相对位置不变，同值结果稳定；拖远释放，Alt 禁用且隐藏参考线；drag 本身不记历史。
- `arrange(mode)`：`left|center-x|right|top|center-y|bottom|distribute-x|distribute-y`。对齐至少 2 项且按选择包围盒；分布至少 3 项、保持主轴顺序和等间距，不产生负间距或撑破原跨度（放不下返回 `null`）；返回新 `positions` Map 或 `null`。`nudge(dx,dy)` 以世界单位平移（方向键 1、Shift+方向键 10），返回同样形式的结果。调用方用统一历史把一次操作记一步，绝不改原 Map；参考线在结束、取消、Esc、失焦和切换作用域时清空；输入框、弹窗、忙、锁定、活动手势中不触发。

### 重做

- `history.mjs` 仍是一个按完成顺序的全局时间栈（每项 `{epoch,path,label,before,after}`，快照含 doc、drafts、positions、originHints 与绑定摘要）。撤销与重做各有界（沿用 `HISTORY_LIMIT=50`）且同属一个 `epoch`；`topRedo/pushRedo/moveRedoToUndo/validateRedo` 与撤销对称，校验当前状态、目标 path/草稿引用、busy/locked 与 epoch，任一失败不改状态、不弹栈。撤销成功后把条目推入重做栈；重做成功后从重做栈移回撤销栈。
- 新编辑（`pushUndo`/`pushUndoCoalesced`）清空重做；净零、取消、校验失败、PUT 失败、保存、切选区/视口、切作用域不清。载入模型，以及发布、插入、编辑副本、解除绑定、升级、算子注册或目录替换等外部硬边界，清两栈并推进 epoch（旧 epoch 条目忽略）。文档恢复需要写服务端时只经 `putModel` 发一次 PUT；纯草稿/局部恢复不发 PUT；外部状态不匹配或失败保持原状可重试。保存成功只 `rebaseTopAfter`（同步重基栈顶 undo.after 与 redo.before），不增步、不清栈；重做恢复文档成功仍保持 dirty 待显式保存。
- 入口提供既有 `#undo` 与相邻的 `#redo`；`Ctrl/Cmd+Z` 撤销，`Ctrl/Cmd+Shift+Z`、`Ctrl/Cmd+Y` 重做；无条目、忙、锁定时禁用并给中文提示。输入框/contentEditable 走原生撤销，IME 组合与重复键不触发，弹窗、活动手势、锁定视图不接管；成功后切到条目的 path 再显示。重做不绕过版本、绑定与锁定校验，也绝不恢复绑定。

## 阶段二 连线（重复端口、避障、即时反馈）

- 重复端口：连接身份为 `E={module,kind,index,variable}`，边键含当前作用域 path。`layout.edges` 可继续按逻辑去重与排层，但 `planEdgeRoutes` 按端口声明的有序出现展开真实路线，不按 `indexOf` 取首项、不重复展开：`x*x` 产生两条独立连线，`x,b,x` 的 `x` 分别落在槽 0 与 2，子图内外端口顺序同样保留。`route.{module,variable,side,index,port,segments}`、箭头和路径契约保持；选择、命中、手柄、工具条、改接与删除都按 `index` 定位。一条线的操作只影响其对应端口，其余线的身份与路径稳定。
- 自动避障：`planEdgeRoutes` 对节点/子图轮廓、变量与文字框留边距为障碍（含重叠列、反向或手动移动后的位置），减少穿框、共线重叠与交叉；优先简单少弯、稳定可复现、端口切向正确且复杂度有界。障碍密集或几何不足时不强求无交叉，仍给出有效路线。`route.obstacles={modules:layout.modules,variables:layout.variables}` 共享只读障碍，供手动局部避障复用。
- 手动线型优先：`straight` 保持直线，`auto` 可重算，手动画出的折点与线型不丢。带 `obstacles` 的手动折线只做局部避障：绕开压在路径上的其他节点/变量，不移动用户 waypoint、不改端点或末端进线方向、不写回新折点；自动路线与明确直线不受影响，缺少障碍字段时退回原路径几何。
- 即时反馈：`createWireHints(api)→{show,clear}`；`show({edge:null,side:"new",variable,clientX,clientY})` 用于新连线（variable 为源变量名），`side:"module"|"variable"` 与 `edge:E` 用于端点重接。`createEdgeEditor(deps, hintsArg?)` 接受同一 hints 实例；app 新建拉线也调用 show/clear。松手、Esc、失焦、pointercancel、切作用域时彻底清理提示。
- 反馈只说明本地可达性：绿色可连、蓝色替换/交换、琥珀色待形状推导、红色明确非法、灰色只读/无目标/无变化。浮层跟随光标但不拦截指针，悬停目标用中文说明原因或动作；区分新建/重接、方向、草稿与正式混合、输出仍被读者使用、同模块 self-read、同端口原状（muted）、同向占用的替换或追加、已知内置算子最少输入数；形状未知或含 `?` 绝不显示绿色“可连”。复用 `planReconnect` 判断，不每帧克隆全图、不发网络、不改业务、不阻断旧反馈；最终仍以提交时的服务端校验与形状推导为准，失败不得伪装成功。

## 阶段三 统一菜单与数据流/错误追踪

- 工具栏增量：保留既有按钮 id、可访问属性与窄屏可达性；`#redo` 紧跟 `#undo`，布局脏用 `<span id="layout-status" hidden>`，新增轻量图标按钮 `#trace-toggle`、`#graph-search`、`#minimap-toggle`（含中文 title/aria-label）。`index.html` 引入 `edge-editor.css` 及 `alignment.css`、`wire-hints.css`、`flow-lens.css`、`graph-nav.css`、`canvas-menu.css`；新样式各用独立文件，不向 HTML 插 style，`#save` 仍是唯一实心主按钮。
- 统一菜单：`createCanvasMenu(api)→{render,close,openPort}`。右键空白、普通节点、变量、子图打开同一套浮层（挂 `#canvas-area` 内、限界不溢出）；右键未选项先选中它，右键已选项保留多选。条目只通过 `act` 调 `select/copy/paste/delete/details/locate/enter/arrange/fit/zoom-reset/align(mode)` 等真实动作；对齐仅对 ≥2 个可选节点出现、分布仅 ≥3，其余禁用并用中文说明原因；无选区、只读、忙或有手势时按实际禁用或关闭。Esc、点击外部、忙/阻塞与 `render()` 同步关闭，`close()` 返回此前是否打开。边菜单仍归 `edge-ui`；不改拖拽、表单、弹窗、锁定或子图边界只读解释。
- 端口右键：原普通可编辑端口的 contextmenu 处理器在 `stopPropagation/preventDefault` 后调用 `openPort(event,port)`，取代直接移除。菜单按输入/输出、1 基序号与当前变量生成标题，明确危险项「移除连接」（无连接、锁定或忙时禁用并解释），以及用已选变量「改接为…」和输入口「查看来源」；真正动作由 `act("remove-port",port)`、`act("connect",port)`、`act("locate",item)` 执行。普通子图内部端口同样适用；只读子图边界与锁定实例不弹该菜单，保留原只读提示与进入子图入口。
- 数据流追踪：`createFlowLens(api)→{render,viewChanged,errors,toggle}`。默认开启，`#trace-toggle` 的 `aria-pressed` 与状态同步。单选当前层变量时多跳追踪上下游：蓝色为汇入它的生产链（writer 模块及其输入），绿色为读取它的消耗链（reader 模块及其输出），无关项视觉淡化，选区与原有样式不被覆盖。循环终止；重复端口保留各 index 的边；同名变量按最近声明遮蔽；子图边界/继承变量产生层级链提示条，可点目标经 `act("locate",item)` 进入内部来源或定位外层读者。非单选变量、换层或清选时清除追踪。
- 悬停未选中连线时显示不抢点击的浮层：变量名、dtype（若有）、推导 shape、来源与去向（含端口序号）；避让容器与工具条，指针按下、离开或视图变化时隐藏。`errors(issues)` 接收 `renderErrors` 传来的 `{path,message,...}[]`，把含子图的错误 path 映射到对应层的错误来源、关联节点/变量/边（来源红强调，关联路径红虚线），清空列表后还原；不覆盖 selected/locked/draft 样式，未知/过期 path 容错处理。关闭追踪只隐藏蓝绿上下游与跨层提示，不隐藏由 `errors(issues)` 驱动的错误来源/关联高亮或已收错误列表；`issues` 清空后红标消失，重新开启追踪恢复上下游。追踪与错误高亮只读，不写模型、不发 PUT；`render`/`viewChanged` 缓存后应用，DOM 用 `textContent`。

## 阶段四 全局搜索、小地图与分级缩放

- `createGraphNav(api)→{render,viewChanged,search,toggleMap,close}`；`search()` 打开面板，`toggleMap()` 切换并返回展开态，`close()` 关闭搜索浮层并结束小地图拖动。同步 `#graph-search` 的 `aria-expanded`、`#minimap-toggle` 的 `aria-pressed`；按钮由菜单组创建，点击与 `Ctrl/Cmd+F` 由入口组接入。模块自管搜索框键盘；`Ctrl/Cmd+F` 只在画布且焦点不在输入框/弹窗/活动手势时接管，原生文本编辑中的查找不抢占。
- 搜索是整模型、跨作用域的快速定位（不同于原组件搜索）：索引全层模块（含算子名）、变量和子图，结果带类型与面包屑（“根作用域”或 `A › B`），同名跨层按 `item.path` 区分。空查询无结果；大小写不敏感的字面子串匹配（中文与 `.[(+` 等特殊字符不作正则），排序按名称精确/前缀/包含、算子名、面包屑，同分优先当前作用域及较浅层，最多 50 条。`↑/↓` 限界移动、Enter 或点击调 `act("locate",item)` 并定位到正确层；Esc 关闭并恢复先前焦点，点击外部关闭且不阻断画布动作；维护 combobox/listbox 的 ARIA 与 `aria-activedescendant`，IME 组合中不误触发。空结果给中文提示。
- 可收起小地图：默认折叠，展开在 `#canvas-area` 右下、缩放条上方（固定浮层，不随 `#canvas` 滚动），不遮工具与缩放控件；窄屏收窄，详情抽屉打开时随缩放条左移。显示当前作用域节点（模块/子图/变量区分，含多选高亮）与连线近似、当前可见世界区（随缩放、平移、滚动更新）；世界边界统一含负坐标；无节点时给中文空提示。点击或拖动小地图调 `act("center",{x,y})` 居中世界点，不改变选区、历史或模型 dirty；清理拖动捕获与取消。`render` 重建内容，`viewChanged` 只更新可视框与 LOD。
- 分级缩放保留既有 25%–300% 与全部缩放、命中行为：`lodLevel(zoom)` 在 `<0.75` 为 far、`0.75–<1.5` 为 normal、`≥1.5` 为 near，写到 `#canvas-area`/SVG 的 `data-gnav-lod`。far 保留结构、名称、连线、端口与全部命中，仅以 visibility 隐藏密集次要文字（变量形状、节点小字）；normal 保持既有内容；near 保证形状/类型与端口等细节完整可见。LOD 与浮层只影响呈现，不增删画布元素，不改几何、命中、框选、拖动、路由或 `viewBox`；缩放、平移、滚动、resize 经 `viewChanged` 同步。

## 非目标与验收边界

- 不做云同步、跨设备历史、刷新后保留历史、旧页面临时布局迁移、自动重启服务或后端形状协议改动；不承诺任意图都无交叉，也不承诺本地提示一定通过服务端推导。布局失败不得阻止模型打开/保存或模型编辑；模型结构变化后产生的过期布局安全忽略。
- 验证以纯逻辑 JS 单测覆盖布线/几何/历史/对齐/导航算法；Python 单测覆盖布局存储、服务协议与静态接线契约；临时模型副本加随机端口的 headless Edge 覆盖新/旧服务、重做分支、x*x、拖接反馈、菜单、追踪/错误、跨层搜索、小地图、LOD、明暗与窄屏。既有测试不删除，只按已确认的新语义更新冲突断言。
