# 子图原地展开与单层释放设计

**日期：** 2026-12-16 · **范围：** `feat/graph-flow` · **状态：** 设计与接口约定，实施与隔离验收另行进行；不声称已实测或已完工

## 目标与方案取舍

- 用户已定 **方案 A：原地只读展开/收起**，不选原地编辑。在父画布点子图左上展开键，把它的内部层级与既有连线就地画大；双击子图仍进入原作用域。另增「释放到上一级」：只对普通子图做一次真实模型编辑，只解一层。展开仅为临时展示，不改 v2 文档、`positions`/`edgeStyles` 原值、脏状态、历史或 PUT，重载清空；释放才经正式 `PUT /api/model`，成功后仍须点「保存」才落盘，布局随既有显式保存更新。
- 区别于切换视图：双击/面包屑会改变编辑作用域与当前路径，看到并可编辑的是子图内部，退出回外壳；原地展开停在父作用域，外壳、其他节点与父选区模型照常可用，内部只是只读预览。
- 区别于直接打散：直接删壳或原地编辑会丢嵌套层级、私有变量/边界意义或需重画；释放保留嵌套子图为节点，把直接下级模块/子图与直接声明变量移入父作用域，改写引用、确定性避名并迁移坐标/线型，要确认且可一步撤销。临时展开不是打散。
- 区别于自动解绑：版本化组合模块实例的「解除关联」会改绑定/索引；释放不改绑定关系、不碰图库，也不把实例变普通子图。实例本体、祖先绑定、子树内任意绑定或子树内草稿（含目标键）均拒绝并给中文原因；父层无关草稿不阻止。锁定视图可查看展开，不能释放。

## 原地只读展开

- 页面内存状态 `expandedSubgraphs` 为 `Set`，键为完整路径 `JSON.stringify([...path,name])`，不同层同名靠完整路径区分；载入/重载清空，不写模型/布局/历史。`setPreviewExpanded(expanded,doc,fullPath,mode)` 返回新 Set：`toggle` 展开或收起并清收起子树，`all` 递归加入目标及所有嵌套子图，`close` 清该子树；不改入参，只对存在的子图加键。
- `previewLayout(layout,{doc,path,positions,bindings,scopeShapes,expanded})`：无展开原样返回父层 layout（同引用）；展开时父层对应 module 新增 `.preview={layout,nodes,path,scale,dx,dy}`。内层 `layout` 为子路径 `layoutScope` 得内部世界坐标后，用同一 `positions` `applyPositions` 并递归应用已展开子图；`nodes` 是子域 modules 对象，`path` 是子域完整路径；恒等 `(父x,父y)=(dx+scale*内x,dy+scale*内y)`。父外框扩为可容纳内容：顶部 40px 标题栏、左端展开键、右侧保留版本/锁定标识；原 inputs/outputs/edges 保留，父级端口仍落在外框（不改为内部端口）。无循环引用，`.preview` 可随 `graphSignature` 让显示缓存失效。展开只做本次呈现的确定性局部避让与尺寸调整，不改原 layout/positions/edgeStyles，折叠即还原，不把临时避让写回拖动、undo 或保存。
- 渲染 `appendSubgraphView(group,module,{onToggle})`：在既有 `.node-box`、`.node-name`、`.node-eyebrow`、`.node-upgrade-hint` 之后、`subgraphPorts` 之前调用，有/无 `.preview` 都调用。折叠加 `.sg-toggle`（role=button、tabindex=0，click/Enter/Space 触发并拦截冒泡、拖拽和双击）；展开加独立类 `.sg-preview`、`.sg-mini-node`、`.sg-mini-var`、`.sg-mini-edge`，按 `.preview` 递归画只读内容，顶栏保留版本与锁定；不重用业务选择类/端口/可编辑 data 属性，预览内部 `pointer-events:none`，仅展开键可操作。`onToggle(event)` 由主入口注入，只在触发展开键时调用。样式归 `subgraph-view.css`，`index.html` 链接 `/subgraph-view.css`。

## 释放到上一级

- `subgraph-release.mjs`：`releaseBlockReason(doc,path,name,{bindings,drafts}={})` 返回中文阻止原因或 `""`（目标不存在/非子图、本体或祖先绑定、子树内绑定、子树内草稿）；`planReleaseSubgraph(doc,path,name,{bindings,drafts}={})` 非变异返回 `{doc,moduleNames,variableNames,items,renames}`，不允许时 `throw Error(中文)`。新文档去掉壳，把直接下级模块/子图与直接声明变量按原顺序并入父作用域，保留父字段/顺序与嵌套子图（不递归解）、不改 `op`/字段/父层声明；继承变量、外层输入输出不变。`moduleNames`/`variableNames` 是 `Map<旧名,新名>`，含全部直接下级/直接声明变量（未改名也在）；`renames` 只列实际改名 `{kind,from,to}[]`；`items` 是释放后父层选区 `{kind,path,name}[]`（新路径、新名，含移出的直接模块/子图与变量）。
- 冲突与引用：模块/子图名避开父层剩余节点名、全部直接下级原名与已定新名（原壳名释放后可用）；变量名避开父层及祖先可见声明、子树内任意作用域声明的变量名（防止后代遮蔽俘获）、全部直接声明变量原名与已定新名；按 `原名_2`、`原名_3`… 取首个未占用名，确定性、不覆盖。所有仍解析到被移动变量的端口引用（含嵌套作用域内，遇同名遮蔽则止）改为新名；原先解析到外层变量的引用不动，父层边界连接不改，不猜改参数。只移动直接声明变量。
- `subgraph-placement.mjs`：`releasePlacement(plan,{doc,path,name,positions,edgeStyles,bindings,scopeShapes})` 接收释放前 `doc` 与 plan 结果，全部入参只读，返回两个新 Map `{positions,edgeStyles}`。借父原布局、子原布局、`applyPositions` 与 `boundaryHints` 在壳附近安放直接内容，保留相对距离、局部避让、不污染未动父层自定义坐标；清掉壳与失效线型，保留嵌套 path、内部线型/折点平移（复用 `edgeKey`/`pruneEdgeStyles`）与父层无关线型。
- 菜单：`context()` 增 `expandedSubgraphs` 与 `releaseReason: (name)=>中文原因或空串`。右键菜单只在目标为子图时给 `toggle-subgraph`（展开子图/收起子图）、`expand-subtree`（递归展开）、`release-subgraph`（释放到上一级），每种 action 的 `data` 都是目标 `name` 字符串。展开/递归展开是只读动作，锁定视图可用，忙碌/弹层阻断；释放按 `releaseReason(name)`、锁定或忙碌禁用并给原因。
- 详情与确认：`#toggle-subgraph`、`#release-subgraph`（均 `type=button`、初始 `hidden`）放在 `#group-scope` 内、`#publish-subgraph` 同级，不放在选中子图时隐藏的 `#subgraph-form` 内；入口按单一子图选中与锁定/忙碌/原因更新 hidden、disabled、文案、`aria-expanded` 和原因说明。`subgraph-actions.mjs` 导出 `confirmRelease({name,plan}) => Promise<boolean>`，用新增原生 `<dialog id="release-dialog">`、既有 `.op-dialog` 视觉与 `subgraph-actions.css`；展示只解一层、直接子项统计、自动改名表与可撤销说明；取消、Esc、关闭均 `false`，仅确认 `true`。`anyDialogOpen()` 纳入它，旧缓存 HTML 缺按钮/弹层时入口容错。
- 入口 `act("toggle-subgraph"|"expand-subtree"|"release-subgraph", name)`：前两者只改 `expandedSubgraphs` 并重绘、尽量保持目标可见，不发请求、不脏、不入历史；忙碌/弹层/手势时忽略。释放先 `releaseBlockReason` 预检，用当前 doc 生成 `plan` 并 `confirmRelease`；确认后再次校验原因、版本与 epoch，以释放前 doc 算 `releasePlacement`，一次 `putModel(() => withoutDrafts(plan.doc), "release")` 走正式整份 PUT，不以本地推导代替服务端校验。取消/失败/版本竞态不改 doc、选区、展开、布局或历史；仅成功才采纳回文 doc/shapes/scope_shapes/bindings、合并无关草稿、替换 positions/edgeStyles、清目标子树预览并选中 `items`（父层）、更新脏与布局状态，`recordUndo("释放子图", before, parentPath, epoch)` 只记一步，Ctrl+Z/Y 一步往返且仍需显式保存。

## 边界与验收

- 不改后端/Python、v2 文档字段、图库与索引、README、示例模型或真实图库、当前服务或 8010/8011；无新依赖。临时展示、选区、展开只在页面；释放只经既有整份 PUT 与显式保存，草稿不进请求。
- 定向 JS：`subgraph-release.test.mjs`（阻止原因、顺序/嵌套/继承/遮蔽、冲突与引用、round trip）、`subgraph-preview.test.mjs`（原样返回、坐标恒等、递归/多展开/同名/负坐标/空内容、Set）、`subgraph-placement.test.mjs`（相对距离/避让/嵌套/线型/折点/新 Map）、`subgraph-view.test.mjs`（有/无 preview、独立类、键盘、onToggle、调用顺序）、`subgraph-actions.test.mjs` 与 `canvas-menu.test.mjs`（目标/文案/禁用/确认取消、静态接线）。入口合同 `tests/test_subgraph_canvas.py`；`tests/test_canvas_menu.py` 仅随新链接清单更新。只跑这些定向测试，不跑全套或 `tests/js/routing.test.mjs`。
- 隔离验收：仅用临时模型副本、临时布局、随机端口与临时图库副本，经隔离服务实测折叠/展开/递归/多展开/双击进入/缩放/明暗/窄屏；普通子图释放的确认/改名/布局迁移/保存重载/Ctrl+Z/Y、绑定实例与含绑定或草稿子树被拒且原因可见、取消/失败/PUT 拒绝/竞态无残留、旧缓存 HTML 缺节点不报错。不得写 `examples/model.json` 或真实图库；未执行前不得写成通过结论。
