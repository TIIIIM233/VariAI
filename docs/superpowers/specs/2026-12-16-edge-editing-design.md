# 边编辑与端口右键修复设计（2026-12-16）

> 状态：设计与冻结接口已经主导批准、授权并行实施。本文件只记录决策、接口与验收口径；**不表示任何用例已实现或已通过**，实现状态以各组提交、主导在干净临时快照的全量测试与隔离浏览器验收为准。
>
> task-156 仅交付本设计与同目录实施计划两份文档；不实现 edge-ui/edge-edit 等代码，不碰 README、v2/协议与 `examples/model.json`。

## 背景与用户反馈

本轮要解决的原话问题：

- 「变量两侧连接点第一不知道在哪，第二就算拖动变量中间也是创建连线，现在无法拖动变量」。
- 「我希望添加一个 ctrl+z 的功能，目前画布还不像 ppt，同时画布现在还不能滚轮缩放大小和移动」；并要求「同时实现 ppt 类似的边编辑功能」。
- 「右键单击模块上的端口圆点 这个操作目前无效」。

主导提供的既有基线（待回归确认，非本文已验证结论）：提交 345795c 已有稳定 SVG 世界坐标、UI 25–300% 缩放、空格/中键平移与全局有界 50 步历史。本轮不重做缩放/平移/历史栈，只保证边编辑与端口右键接入且不回归。

## 甲、使用者可见行为

| 场景 | 使用者操作 | 行为口径 |
| --- | --- | --- |
| 发现连接点 | 悬停或选中边、查看变量与模块两侧 | 端口圆点与边端点、中点手柄可见可点；变量端、模块端、中段各有手柄，连接点位置不再靠猜。 |
| 选中边 | 单击线段或其透明加宽命中区 | 实际 `.edge` 加 `.is-selected`；两端圆形手柄（variable/module）与中段手柄出现；点空白或普通选区切换则清除选边。 |
| 移动节点还是拉线 | 在变量或节点主体按下拖动 | 拖主体等于移动节点；只有从端口或边手柄按下才创建/重连连线。透明命中层与手柄不得盖住节点主体、端口或变量拖柄，修复「拖变量中间变成创建连线、无法拖动变量」。 |
| 拖端点改接 | 拖端点手柄到另一变量或同向端口 | 变量端等于改变量；模块端为同向占用口互换、同向并迁移（append）。非法、只读、子图/绑定边界或校验失败时回滚，并给中文原因与改接指引；复用既有去重，不新增重复边。 |
| 折点与线型 | 拖中段、用右键菜单或按钮 | 中段拖动加/移折点；菜单与按钮支持 auto/straight/elbow/curve、add-point/remove-point、delete；右键在线段与手动折点上均可达。 |
| 删除 | 选中后按 Delete 或用菜单删除 | 删除当前可见连线并走业务与历史；锁定、只读、子图边界不允许时给中文提示且不变更。 |
| 撤销重做 | Ctrl+Z 及既有重做快捷键 | 线型/折点、改接、删除、增删折点进入既有有界历史；页面线型不 PUT；结构性改接/删除走正常业务、历史与持久化。文本输入、IME 组合或弹窗打开时不劫持快捷键。 |
| 缩放与平移 | 滚轮缩放、空格或中键拖动 | 沿用 345795c 基线；边命中区、手柄与菜单不破坏这些操作；世界坐标经 `point()` 换算，按住空格时不启动边手势。 |
| 端口右键 | 右键模块上的端口圆点 | 由 port-context 组修复模块端口、子图圆点与固定端口右键菜单；边命中区/手柄不得覆盖端口右键；子图与绑定边界只读，失败给原因与改接指引。 |

PPT 式边编辑范围：选中高亮、两端与中段控制点、拖端点重接、拖折点改线、增删折点、自动/直线/折线/曲线、右键菜单、Delete、Ctrl+Z。锁定、子图边界与模型校验不被绕过。

## 乙、维护者设计与冻结接口

### 1. 状态分层：页面线型与文档结构分离

- `state.edgeStyles: Map<key, Style>` 是页面级视图状态，与节点位置同类：只在当前页面、当前子图路径有效，不进 v2/协议、不 PUT、不随模型迁移。Map 无条目即 auto；恢复 auto 删除该键。
- 改接（`planReconnect`）与删除是文档结构操作：走既有业务校验、模型原子性、历史与持久化；失败抛中文 `Error` 并回滚，不留下半改连接。
- 历史：`history.mjs` 的 `captureSnapshot`/`restoreSnapshot` 需识别 edgeStyles Map，使页面线型可撤销/重做；但线型快照不触发 PUT。结构操作的历史与保存沿用 app 既有链路。
- 文档变化后用 `pruneEdgeStyles(styles, doc)` 清理指向已不存在边的样式键。

### 2. 冻结数据与领域接口（edge-edit.mjs / edge-path.mjs / routing.mjs / history.mjs）

```ts
// 边描述符；path 为当前子图名数组，独立传入，不写进 E
type E = { module: string; kind: "inputs" | "outputs"; index: number; variable: string };
type Pt = { x: number; y: number };

// edge-edit.mjs
edgeKey(path: string[], edge: E): string;
//   = JSON.stringify([path, edge.module, edge.kind, edge.index, edge.variable])

type Style = { mode: "auto" | "straight" | "elbow" | "curve"; points: Pt[] };
// points：有限 SVG 世界坐标，按路由方向排序，不含端点；Map 无条目即 auto，恢复 auto 删键

planReconnect(doc, path: string[], edge: E, drop: Drop, drafts: Set):
  null | { doc: unknown; edge: E; changed: string[] };
//   null=无变化；changed=受影响模块名；失败 throw Error(中文) 且不改 doc
// Drop = { variable: string }                                      变量端放到新变量
//      | { module: string; kind: string; index: number; append: boolean }  模块端放到同向端口
pruneEdgeStyles(styles: Map<string, Style>, doc: unknown): Map<string, Style>;

// edge-path.mjs（不改原 route）
styledRoute(route: unknown, style: Style | undefined): unknown; // 同构 route，不 mutate 入参
edgeAnchors(route: unknown): { start: Pt; end: Pt; middle: Pt };  // 按段实际起止 + 弧长中点
insertWaypoint(route: unknown, style: Style | undefined, point: Pt): Style;
//   已绘制 route + 当前样式/undefined；auto/straight 默认转 elbow，curve 保留

// routing.mjs 既有，复用不改签名：planEdgeRoutes / edgePathData(segments) / arrowForRoute(route)
// route 关键字段：module{name,kind}、variable{name}、side、index、port{x,y}、fromVariable、segments
// inputs：变量→模块；outputs：模块→变量；可见端点为首段 p0 与末段 p1(直线)/p3(三次曲线)
```

### 3. edge-ui.mjs 工厂合同（UI 组实现）

仅 edge-ui 调用 `edgeKey`、`styledRoute`、`edgeAnchors`、`insertWaypoint`；app 经回调提供宿主能力，`state.edgeStyles` 的键口径与 `edgeKey(path, edge)` 完全一致，不共享 app 私有对象。

```ts
createEdgeEditor(deps: {
  svg: unknown; canvas: unknown;                        // 主 SVG；els.canvas
  point(clientX: number, clientY: number): Pt | null;  // 屏幕坐标→世界坐标
  context(): { path: string[]; styles: Map<string, Style>; busy: boolean;
               locked: boolean; blocked: boolean; spaceHeld: boolean };
    // blocked=其它手势/模态；busy=文档在途；均不含 edgeEditor.active() 自身
  clearItems(): void;                       // 清普通选区，但不反清当前选边
  paint(route: unknown, anchor: unknown): SVGPathElement;
    // 经原 edgeEl(route)/arrowEl 把 .edge 与箭头插到节点前，返回 .edge；anchor=svg.firstChild，由 app 传入 draw
  changeStyle(edge: E, style: Style): void; // 同步记录样式并强制重绘，保留选线
  reconnect(edge: E, drop: Drop): void;     // 业务+历史；调用前 edge-ui 先结束 active
  remove(edge: E): void;                    // 业务+历史；调用前 edge-ui 先结束 active
  notify(message: string): void;            // 中文提示
}): {
  draw(routes: unknown[], anchor: unknown): void; // app 用它替代原绘制循环
  clear(): void;      // 同步取消手势、选线并关闭菜单
  active(): boolean;  // 仅「正在拖动」为 true
  keydown(event: KeyboardEvent): boolean; // Escape/Delete 等；已处理返回 true；不抢占 Ctrl+Z
  selected(): E | null;
};
```

生命周期与职责：

- `draw` 遍历 route，调用 `paint(styledRoute(route, styles.get(key)), anchor)`，并另插非遮挡 `.edge-hit` 透明宽路径；命中层与节点层分离。
- `clear()` 同步取消手势、清除选线并关菜单；`active()` 只代表正在拖动；`selected()` 返回当前 E 或 null。
- app 在普通选中切换、导航、撤销/重做时调用 `editor.clear()`；**不得**在每次 redrawGraph 时 clear，否则常规重绘会丢选线、关菜单。
- 全局键由 app 监听分发：先排除文本输入、IME 组合与其它弹窗，再交给 editor 与历史。editor 对已处理的 Escape/Delete 等返回 true；撤销/重做归 app 与既有 history 单一栈，editor 不抢占 Ctrl+Z，未处理键返回 false 交 app；撤销/重做后 app 调 `clear()` 并重绘。

### 4. DOM 与样式合同（独立 QA 依据）

- `.edge-hit` 携带 `data-edge-module`、`data-edge-kind`、`data-edge-index`、`data-edge-port`；选中的真实 `.edge` 加 `.is-selected`。
- 拖柄：`data-edge-handle="variable" | "module" | "middle" | "point"`；自定义折点另加 `data-point-index`。
- 按钮：`data-edge-action="auto" | "straight" | "elbow" | "curve" | "add-point" | "remove-point" | "delete"`。
- 右键菜单在线段与手动折点上均可达；命中控件不得盖住端口自身右键、变量可拖手柄与常规点击（这是与 port-context 的接缝）。
- 唯一新样式文件为 `edge-editor.css`，由 UI 组在 `index.html` 原样式之后引用；不改 `style.css`，不加新依赖，沿用现有纯 JS/DOM 模式；前端在 `src/vari_ai/app/static/`，纯 JS 测试在 `tests/js/`。

### 5. 边界与非目标

- 不绕过锁定、子图/绑定只读边界与模型校验；子图与绑定为只读，失败给中文原因与改接指引。
- 边只改现有可见连线，复用既有去重；变量端改变量，模块端同向占用互换、同向并迁移；非法、只读、校验失败原子回滚，不越过模型原子性。
- 线型、折点、路径与节点位置同为页面态，不改 v2/协议、不做服务端迁移；README 由他人负责，本任务不碰。
- 不读、不改、不暂存 `examples/model.json`（用户在途修改）；不 `git add .`、不 stash/reset/checkout/切分支、不合并推送、不操作 8010/8011/真实模型图库；不全量格式化、不跑全套测试，全量由主导在干净临时快照执行。
