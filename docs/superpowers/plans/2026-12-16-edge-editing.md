# 边编辑实施计划

## 顺序

1. 领域层：edgeKey、styledRoute/edgeAnchors/insertWaypoint、planReconnect、pruneEdgeStyles；history 快照识别 edgeStyles Map。
2. edge-ui：createEdgeEditor 绘制与手势——paint(styledRoute) 加非遮挡 `.edge-hit`、手柄/右键菜单/keydown；新建 edge-editor.css 并在 index.html 原样式后引用。
3. app 接线：注入宿主回调、editor.draw 替代原循环、clear 生命周期、全局键排除文本/IME、Ctrl/Cmd+Z 单一历史、reconnect/remove 接业务与历史、pruneEdgeStyles。
4. 端口右键与只读边界：可编辑端口直接移除连线；边界/锁定实例给只读原因与进入子图；普通子图内部可编辑；命中层不挡端口与拖柄。

依赖：1 与 4 可独立先行；2 按冻结接口开发；3 在 1、2 接口就绪后接线。

## 验证场景

纯 JS：
- edgeKey 含 path 且稳定；styledRoute 不改原 route；edgeAnchors 取段起止与弧长中点；insertWaypoint 在 auto/straight 转 elbow、curve 保留、端点不入 points。
- planReconnect：变量端改变量；模块端占用互换、「+」迁移；无变化返回 null；changed 为受影响模块；非法/只读 throw 中文且回滚；复用去重。
- pruneEdgeStyles 清孤儿；history edgeStyles Map 往返；页面线型不触发 PUT。

DOM/交互：
- `.edge-hit` 四个 data-*；`.is-selected`；手柄 data-edge-handle 与 data-point-index；按钮 data-edge-action 七值。
- 线段/折点/端口右键可达；命中层不挡端口右键、节点拖曳、常规点击。
- Escape/Delete 已处理返回 true；文本/IME/弹窗不劫持；active 仅拖动、selected 返回 E/null、clear 取消手势选线菜单。
- redrawGraph 不丢选线，仅选中/导航/撤销 clear；Ctrl/Cmd+Z 撤销、无重做入口。

浏览器手测：
- 选中/手柄/菜单/删除/拖端点/拖折点/四线型/增删点/撤销。
- 拖节点主体为移动而非拉线、两侧连接点可见；端口右键直接移除、边界只读原因加进入子图、普通子图内部可编辑。
- 滚轮缩放与空格/中键平移不回归；只读或非法操作给中文提示并回滚。
