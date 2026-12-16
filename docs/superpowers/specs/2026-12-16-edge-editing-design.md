# 边编辑与端口右键设计

## 交互

- 选中：单击线段或透明加宽命中区选中边，实际 `.edge` 加 `.is-selected`，显示 variable/module/middle 手柄与折点；点空白或切换普通选区清除。
- 移动与拉线分离：节点主体拖动为移动节点，仅端口或边手柄按下才创建/重连连线；`.edge-hit` 与手柄不遮挡端口右键、节点拖柄和常规点击。
- 拖端点改接：变量端改变量；模块端放到同向已占用端口为两端互换，放到同向「+」追加位为迁移（append）；无变化返回 null。非法、只读或校验失败抛中文错误并原子回滚，不留半改连接；复用既有去重。
- 折点与线型：拖中段加/移折点；右键菜单或按钮切换 auto/straight/elbow/curve、增删折点、删除；菜单在线段与手动折点可达。
- 删除与端口右键：Delete 或菜单删除选中边；可编辑端口右键直接移除该端口连线，不设「保留连接/改接」菜单。只读边界或锁定实例不移除，显示只读原因，边界端口提供「进入子图」点击入口。
- 撤销：仅 Ctrl/Cmd+Z 撤销边样式、改接、删除与折点，无重做；文本输入、IME 组合或弹窗打开时不劫持快捷键。
- 缩放平移：滚轮缩放、空格/中键平移沿用既有画布能力；`point()` 换算世界坐标，按住空格不启动边手势，命中层不阻断缩放平移。
- 只读范围：仅子图对外边界端口与锁定实例只读；普通子图进入后其内部模块与连线可编辑。

## 状态与历史

- `state.edgeStyles` 为 `Map<edgeKey, Style>`；`Style={mode,points}`，points 为有限 SVG 世界坐标、按路由方向排序、不含端点；无条目即 auto，恢复 auto 删键。
- 线型、折点与节点位置同为页面视图态，不进 v2/协议、不 PUT、不做服务端迁移。
- 改接与删除是结构操作，走既有业务原子性、历史与持久化，失败回滚；history 的 capture/restore 识别 edgeStyles Map，使页面线型可撤销，但线型快照不触发 PUT；文档变化后用 pruneEdgeStyles 清孤儿键。

## 接口取舍

共享类型与键：
```ts
type E = { module; kind:"inputs"|"outputs"; index; variable };
type Pt = { x:number; y:number };
type Style = { mode:"auto"|"straight"|"elbow"|"curve"; points:Pt[] };
edgeKey(path:string[], e:E):string; // JSON.stringify([path,module,kind,index,variable])
```
- edgeKey 是共享纯函数，app 与 edge-ui 均可复用；path 为当前子图名数组，独立传入，不写进 E。
- 路径样式绘制由 edge-ui 独自负责：styledRoute、edgeAnchors、insertWaypoint 仅 edge-ui 调用。createEdgeEditor 注入 svg/canvas/point/context/clearItems/paint/changeStyle/reconnect/remove/notify，返回 draw/clear/active/keydown/selected。
- app 回调：point 屏幕转世界坐标；context 返回 path/styles/busy/locked/blocked/spaceHeld，blocked 指其它手势或模态、busy 指文档在途，均不含 active 自身；clearItems 清普通选区但不反清当前选边；paint(route,anchor) 经原 edgeEl/arrowEl 插入并返回 `.edge`；changeStyle 记录样式并重绘、保留选线；reconnect/remove 走业务与历史，调用前 edge-ui 先结束 active；notify 给中文提示。
- draw(routes,anchor) 替代原绘制循环，paint(styledRoute(...)) 并插非遮挡 `.edge-hit`；clear 同步取消手势、选线与菜单，在普通选中、导航、撤销时调用，不随每次 redrawGraph 清除；active 仅拖动中为真，selected 返回 E 或 null；keydown 处理 Escape/Delete 并在已处理时返回 true，Ctrl/Cmd+Z 归 app 单一历史栈，全局监听先排除文本/IME/弹窗。
- edge-path 几何：styledRoute(route,style) 返回同构 route 且不改原对象；edgeAnchors(route) 返回 {start,end,middle}（段实际起止与弧长中点）；insertWaypoint(route,style,point) 返回新 Style，auto/straight 默认转 elbow、curve 保留、端点不入 points。
- 领域与路由：planReconnect(doc,path,edge,drop,drafts) 返回 null 或 {doc,edge,changed}，changed 为受影响模块名数组，失败 throw 中文；drop 为 {variable} 或 {module,kind,index,append}；pruneEdgeStyles(styles,doc) 返回 Map；routing 既有方向 inputs 为变量→模块、outputs 为模块→变量，可见端点为首段 p0 与末段 p1（直线）/p3（三次曲线），planEdgeRoutes/edgePathData/arrowForRoute 复用不改签名。
- DOM 合同：`.edge-hit` 带 data-edge-module/kind/index/port；选中 `.edge` 加 `.is-selected`；手柄 data-edge-handle="variable"|"module"|"middle"|"point"，自定义折点加 data-point-index；按钮 data-edge-action="auto"|"straight"|"elbow"|"curve"|"add-point"|"remove-point"|"delete"。
- 样式仅新增 edge-editor.css，在 index.html 原样式之后引用，不改 style.css；沿用现有纯 JS/DOM，无新依赖；纯 JS 测试在 tests/js/。
