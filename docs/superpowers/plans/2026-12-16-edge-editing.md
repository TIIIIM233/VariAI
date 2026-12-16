# 边编辑与端口右键 已批准执行计划（2026-12-16）

> 状态：本计划已经主导批准，按冻结接口并行实施。所有复选框均为待办或待验证，**不表示已实现或已通过**；实现状态以各组提交、主导在干净临时快照的全量测试与隔离浏览器验收为准。配套设计：`../specs/2026-12-16-edge-editing-design.md`。

## 1. 目标与基线

- 目标：PPT 式边编辑（选中、两端与中点手柄、拖端点重接、拖折点、增删点、auto/straight/elbow/curve、右键菜单、Delete、Ctrl+Z）；修复「拖变量中间变成拉线、无法拖动变量」；让变量两侧连接点可见；修复模块端口圆点右键无效。
- 基线（主导提供，待回归确认）：345795c 已有 SVG 世界坐标、UI 25–300% 缩放、空格/中键平移、全局有界 50 步历史。本轮不重做缩放/平移/历史栈，只接入边编辑并保证不回归。
- 冻结接口与 DOM 合同见配套设计乙部；各组按接口先做，其他组模块未写完不阻塞契约层开发，不擅改跨组签名。

## 2. 就绪并行分组

| 组 | 拥有/改动文件（计划） | 依赖 | 就绪与并行说明 |
| --- | --- | --- | --- |
| G0 契约/探针（主导） | 设计+计划两份文档；Edge 探针；干净快照全量 | — | 契约已冻结、探针已有；最终集成与全量由主导把关。 |
| G1 领域逻辑 | `edge-edit.mjs`、`edge-path.mjs`、`history.mjs`；复用 `routing.mjs` 不改签名 | G0 冻结签名 | 现在就绪；纯 JS 先红后绿，不依赖 UI。 |
| G2 边交互 UI | `edge-ui.mjs`、`edge-editor.css`、`index.html`（仅加该 CSS 引用） | G0；可按 G1 签名与 Edge 探针并行 | 现在可并行；仅 edge-ui 调 edgeKey/styledRoute/edgeAnchors/insertWaypoint；不动 style.css。 |
| G3 app 集成 | `app.mjs` | G1/G2 接口（可先 mock/探针） | 接口冻结即可并行开发；最终接线在 G2 draw 与 G1 函数就绪后；app.mjs 为共享文件，单一集成者写入。 |
| G4 端口右键（port-context，独立） | 模块/子图/固定端口右键修正（具体文件以其任务授权为准） | 与 G2/G3 的命中层接缝 | 现在就绪、独立；子图/绑定只读，失败给中文原因与改接指引。 |
| G5 验证验收 | 定向纯 JS 测试、DOM 合同核对、隔离浏览器手测；主导全量 | G1–G4 | 单测随 G1/G2；集成 QA 在 G3 后；全量由主导在临时干净快照执行。 |

并行要点：G1 与 G4 立即开始；G2 按冻结契约加探针与 G1 并行；G3 面向接口/mock 并行、最后统一接线。共享文件（`app.mjs`、`index.html`）单写者协调，提交只 add 本组精确路径，不用 `git add .`。

## 3. 实施步骤（待办，复选框未勾）

### G1 领域逻辑

- [ ] edgeKey：path 独立入参，JSON 稳定序列化为 [path, module, kind, index, variable]。
- [ ] styledRoute 不可变更新；edgeAnchors 按段实际起止与弧长中点；insertWaypoint：auto/straight 默认转 elbow、curve 保留、端点不入 points、坐标有限且按路由方向排序。
- [ ] planReconnect：变量端改变量；模块端同向占用互换、同向+迁移（append）；无变化返回 null；changed 为受影响模块名；非法/只读/子图边界/校验失败 throw 中文且不返回半改 doc；复用既有去重与 drafts。
- [ ] pruneEdgeStyles 删除孤儿样式键；history capture/restore 识别 edgeStyles Map；页面线型不 PUT。
- [ ] 在 `tests/js/` 按既有纯 JS 模式补定向用例，先红后绿；不跑全量、不全量格式化。

### G2 edge-ui

- [ ] createEdgeEditor 依赖注入，返回 {draw, clear, active, keydown, selected}；active 仅在拖动中为 true。
- [ ] draw：paint(styledRoute(route, styles.get(key)), anchor) 并另插非遮挡 `.edge-hit` 宽透明路径；命中层与节点层分离。
- [ ] 选中加 `.is-selected`；variable/module/middle/point 手柄（自定义 point 带 data-point-index）；右键菜单与 data-edge-action 按钮；线段与手动折点右键可达。
- [ ] 手势：拖端点重接（结束 active 后调 reconnect）、拖中段/折点（insertWaypoint 后 changeStyle）、Delete/菜单删除（remove）、Escape/关菜单 clear；keydown 已处理返回 true，不抢占 Ctrl+Z。
- [ ] context()：blocked=其它手势/模态、busy=文档在途、spaceHeld=空格平移，均不含 active 自身；只读/锁定/子图边界给中文 notify 且不变更。
- [ ] 新建 `edge-editor.css` 并在 `index.html` 原样式后引用；不改 `style.css`；命中控件不盖端口右键、变量拖柄与常规点击。

### G3 app 集成

- [ ] 提供 svg=主 SVG、canvas=els.canvas、point 世界坐标、context、clearItems（不清当前选边）、paint（经 edgeEl/arrowEl 插节点前，返回 .edge，anchor=svg.firstChild）、changeStyle（记录加强制重绘并保选线）、reconnect/remove（业务加历史，调用前 editor 已结束 active）、notify。
- [ ] 用 editor.draw(routes, anchor) 替换原绘制循环；普通选中/导航/撤销时 editor.clear()；不在每次 redrawGraph clear。
- [ ] 全局 keydown 排除文本/IME/其它弹窗后分发 editor 与历史；Ctrl+Z 走单一历史栈，撤销/重做后 clear 并重绘。
- [ ] 文档变更后 pruneEdgeStyles；结构改接/删除走既有原子业务、历史与持久化；页面线型不 PUT。

### G4 端口右键（port-context）

- [ ] 修复模块端口圆点右键无效；子图圆点与固定端口右键按其授权实现；与 G2/G3 确认 `.edge-hit`/手柄不覆盖端口；只读子图/绑定给中文原因与改接指引。

## 4. 验证方法（计划，未声称通过）

- 纯 JS（`tests/js/`，定向 node --test 或既有 runner）：edgeKey 含 path 且稳定；styledRoute 不改原对象；edgeAnchors 端点/中点；insertWaypoint 模式转换与 points 约束；planReconnect 变量端改变量、模块端互换与迁移、null 无变化、changed 受影响模块、非法/只读/边界抛中文且回滚、去重；pruneEdgeStyles；history Map 往返且线型不触发 PUT。
- DOM/交互合同：`.edge-hit` 四个 data-*；`.is-selected`；手柄 data-edge-handle 与 data-point-index；按钮 data-edge-action 七值；右键在线段/折点可达；命中层不挡端口右键、节点/变量拖柄与常规点击；Escape/Delete 返回 true，文本/IME/模态不被劫持；active 仅拖动、selected 返回 E/null、clear 取消手势加选线加菜单；redrawGraph 不丢选线，仅选中/导航/撤销 clear。
- 隔离浏览器手测（临时模型副本；不碰 8010/8011/真实模型图库）：选中/手柄/菜单/Delete/拖端点重接/拖折点/四线型/增删点/Ctrl+Z；拖变量主体为移动而非拉线、两侧连接点可见；端口右键菜单；滚轮缩放与空格/中键平移不回归；只读/锁定/子图失败给中文提示且回滚。
- 全量：实现组只跑定向测试；全套 Python+JS、全量格式化与最终干净快照由主导在临时环境执行并给结论。本文档不写「已通过」。

## 5. 风险与回滚

- 命中层遮挡端口/节点：独立 `.edge-hit` 层置于节点之下且不覆盖主体；G2/G4 接缝 QA 专门核对；若回归，先回退命中层 pointer-events/层级，不影响领域接口。
- 改接原子性：planReconnect 失败 throw 且不返回半改 doc，app 不应用；结构操作走既有历史，可撤销。
- 页面线型与持久化边界：edgeStyles 不 PUT、不进协议；pruneEdgeStyles 防孤儿；历史仅在本页快照识别 Map。
- 共享文件并行：`app.mjs`/`index.html` 单写者，精确 git add 与 git commit --only，不 `git add .`，不混并行改动；`examples/model.json` 不读不暂存。
- 协议/子图：不改 v2、不绕锁定与子图只读；无服务端迁移。

## 6. 提交与回传

- task-156 仅提交两份文档：`docs/superpowers/specs/2026-12-16-edge-editing-design.md`、`docs/superpowers/plans/2026-12-16-edge-editing.md`。
- 工作树 `<repo>`（feat/graph-flow），在该 workdir 内执行：

```sh
git add -- docs/superpowers/specs/2026-12-16-edge-editing-design.md docs/superpowers/plans/2026-12-16-edge-editing.md
git commit --only -- docs/superpowers/specs/2026-12-16-edge-editing-design.md docs/superpowers/plans/2026-12-16-edge-editing.md -m "docs(edge): 边编辑与端口右键设计及实施计划 (task-156)"
```

- 不推送、不合并、不碰其它文件；完成后回传提交 SHA、实际验证范围（文档任务无代码用例，验证为第 4 节待执行清单）与简短风险。
