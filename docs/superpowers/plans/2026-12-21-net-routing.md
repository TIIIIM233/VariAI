# Variable network routing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 同网分支可共线、异网只允许点交叉。

**Architecture:** 保留现有候选路由和 Worker；按变量建立占用，冲突段局部平移或重新选路，独立复验最终几何。画布按最新手动样式占道，只显示通过校验的路径与明确状态。

**Tech Stack:** 原生 JavaScript 模块、SVG、Node 合成测试；无新运行依赖。

**Spec:** [变量布线设计](../specs/2026-12-21-net-routing-design.md)

## Global Constraints

不改节点位置、模型、持久化和命令。正长度重合零容忍，平行优先 6 px、普通描边中心距至少 2 px；不以漏线、强制移位换通过。两套各 53 条都必须完整。

## Review Focus

- 反向部分区间和舍入后才重合（几何）。
- 密集折角、曲线穿越与相切（几何及主路由）。
- 重复端口和共享段误删（主干、主画布）。
- 旧手动折点冲突与后台迟到结果（主画布）。
- 大图缩略回退与 63/64 边预览（缩略图及主路由）。

---

统一接口（所有路径相对交付树）：src/vari_ai/app/static/ 下。保持普通 route 结构 {variable:{name},module,side,index,total,fromVariable,port,segments,obstacles}，segments 为 line(p0,p1) 或 cubic(p0,p1,p2,p3)。
net-geometry.mjs 导出 netProfile(segments)→预处理对象；netConflict(profileA,profileB)→null 或 {kind:"overlap"|"clearance"|"touch",x,y}，两者仅用于异网；netBounds(profile)→{left,top,right,bottom}。
routing.mjs 由 lead 实现 export function settleNetRoutes(routes,{quick=false,textBoxes=[]}={})，纯函数，同序返回 routes；通过 route.fixed===true 表示手动样式已计算、优先占道；失败保留原 segments 作为编辑锚点但 route.netIssue={kind:"pending"|"fixed"|"blocked", other:变量名或空串,x,y}，有 netIssue 的路径绝不能画为已连接或生成普通命中/桥/箭头。quick 时冲突标 pending。planEdgeRoutes 内置精算，背景和主线程一致；UI 在有手动路径时再按当前样式调用 settleNetRoutes，传入 textBoxes。
net-trunks.mjs 导出 sharedTrunks(routes) → {runs:[{a:{x,y},b:{x,y},indices:number[]}],dots:[{x,y,indices:number[]}]}，仅计算同网已布通主干直线重叠区间及真实分叉，indices 为输入的路由索引。UI 负责使用。

### Task 1: 异网几何冲突判定

**Files:** `src/vari_ai/app/static/net-geometry.mjs`、`tests/js/net-geometry.test.mjs`

**Interfaces:** 只做 net-geometry.mjs 和本单元测试。实现上述纯几何冲突层，0.1绘制舍入后严查任意长度反向/部分/斜直线、连续平行中心距<2px、同线曲线/相同子曲线、相切/端点T型；真穿越放行（包含折线内部连续点），非平行交点周围不要误拒，避免稀疏采样，用有界自适应细分和误差带，处理退化段。仅局部两两比较，性能高，避免 Math.hypot 热点。尽早写可导入接口供联测。

- [x] 先用相应纯合成测试观察旧行为失败。
- [x] 实施上述限定变更；联调前保持原接口可用。
- [x] `node --test --test-isolation=none tests/js/net-geometry.test.mjs`，验收时须通过。
- [x] 主导统一审查和本地提交，避免共享索引竞争。

### Task 2: 画布冲突与分支交互

**Files:** `src/vari_ai/app/static/edge-ui.mjs`、`src/vari_ai/app/static/net-ui.mjs`、`src/vari_ai/app/static/style.css`、`tests/js/net-ui.test.mjs`

**Interfaces:** 接入主画布：edge-ui.mjs draw 先把各路 styledRoute；有手动样式时每条非auto样式标 fixed，清 netIssue，对全体用 settleNetRoutes(styled,{quick:!!options?.quick,textBoxes:options?.textBoxes||[]})；无手动时直接用传入结果。屏蔽未布通/待布线路径的绘制、桥和命中，做端点提示与可定位冲突处理/重置。共享主干点击临时高亮、弹出分支列表，选择后走原工具条，Esc 和删除安全，真实分叉点；利用 net-trunks 的 runs/dots（用区间遮重，保留原路径与命中）。手动折点拖动/样式变更时拒绝新增固定冲突，不提交，提示，顾及只读。适当提取 net-ui.mjs。不要改 app.mjs。用现有伪DOM做独立测试。若依赖未落地请先实现，通知lead需要集成验证。

- [x] 先用相应纯合成测试观察旧行为失败。
- [x] 实施上述限定变更；联调前保持原接口可用。
- [x] `node --test --test-isolation=none tests/js/net-ui.test.mjs`，验收时须通过。
- [x] 主导统一审查和本地提交，避免共享索引竞争。

### Task 3: 识别独立共享主干

**Files:** `src/vari_ai/app/static/net-trunks.mjs`、`tests/js/net-trunks.test.mjs`

**Interfaces:** 实现上述 sharedTrunks 纯函数和测试；分段同轴合并、方向不同、同网支路、同坐标异网禁止误并、排除 netIssue、折角连续和假连接点；用高效按线分桶和区间扫描，不能无界全图两两比较。若有曲线仅需同一几何一致的主干可视复用建议；和 net-ui 明确对齐接口。

- [x] 先用相应纯合成测试观察旧行为失败。
- [x] 实施上述限定变更；联调前保持原接口可用。
- [x] `node --test --test-isolation=none tests/js/net-trunks.test.mjs`，验收时须通过。
- [x] 主导统一审查和本地提交，避免共享索引竞争。

### Task 4: 合成图独立验收测试

**Files:** `tests/js/routing-net-scene.test.mjs`

**Interfaces:** 只创建独立回归测试文件（不是实现）；以 tests/bench/flow-scene.mjs 两套布局 53 线为核心，独立验算绘制路径中所有异网正长共线、反向、取整后、完全相同曲线，0 未布通、逻辑端口箭头完整、负坐标、确定性。补充实际扇出同网允许长共线和不可布通样本。不要引用产品判定作为预期；记录修改前失败，提交完成给 lead 跑绿。

- [x] 先用相应纯合成测试观察旧行为失败。
- [x] 实施上述限定变更；联调前保持原接口可用。
- [x] `node --test --test-isolation=none tests/js/routing-net-scene.test.mjs`，验收时须通过。
- [x] 主导统一审查和本地提交，避免共享索引竞争。

### Task 5: 缩略图分道与提示

**Files:** `src/vari_ai/app/static/subgraph-preview.mjs`、`src/vari_ai/app/static/subgraph-view.mjs`、`tests/js/net-preview.test.mjs`

**Interfaces:** 修改子图缩略图路由分支与绘制，保持小图精算，超过12边的缩略图/兜底采用 settleNetRoutes 对全量 routes 校验（超大图可用 quick:true 控制成本），注意已有 route 格式与占用，未布通不能当正常画，标数量及状态；不丢逻辑边，注意既有复杂度预算，避免修改主画布。写12/13、压力/失败测试，依赖缺失可先写后交 lead 验证。

- [x] 先用相应纯合成测试观察旧行为失败。
- [x] 实施上述限定变更；联调前保持原接口可用。
- [x] `node --test --test-isolation=none tests/js/net-preview.test.mjs`，验收时须通过。
- [x] 主导统一审查和本地提交，避免共享索引竞争。

### Task 6: 适配几何白盒探针

**Files:** `tests/js/routing-grid.test.mjs`、`tests/js/routing-clash.test.mjs`、`tests/js/routing-penalty.test.mjs`、`tests/js/routing-score.test.mjs`、`tests/js/routing-probe.mjs`

**Interfaces:** 只适配这四个测试内 routing.mjs 的 data:URL 内存副本探针对相对依赖的解析，建议抽出 routing-probe.mjs 使用 new URL(rel, ROUTING_URL).href 处理相对模块 import，产品将增加 import ... from "./net-geometry.mjs" 或其他 net-*.mjs。保留所有原有断言和黄金摘要，仍保留 separateRouteLanes(routes, obstacles); 一行可移除。不得修改阈值/删断言。用内存合成 import 相对模块变红后验证能加载。

- [x] 先用相应纯合成测试观察旧行为失败。
- [x] 实施上述限定变更；联调前保持原接口可用。
- [x] `node --test --test-isolation=none tests/js/routing-grid.test.mjs tests/js/routing-clash.test.mjs tests/js/routing-penalty.test.mjs tests/js/routing-score.test.mjs`，验收时须通过。
- [x] 主导统一审查和本地提交，避免共享索引竞争。

### Task 7: 占用、寻路与后台回填

**Files:** `docs/superpowers/plans/2026-12-21-net-routing.md`、`src/vari_ai/app/static/routing.mjs`、`src/vari_ai/app/static/net-router.mjs`、`src/vari_ai/app/static/app.mjs`、`tests/js/net-router.test.mjs`

**Interfaces:** 接入 separateRouteLanes 和 quick 分支；按变量登记区间，局部平移、绕行和拆除阻塞连接重试；最后校验。主画布带入文字障碍。测试固定冲突与正常、预览边界。

- [x] 先用相应纯合成测试观察旧行为失败。
- [x] 实施上述限定变更；联调前保持原接口可用。
- [x] `node --test --test-isolation=none tests/js/net-router.test.mjs`，验收时须通过。
- [x] 主导统一审查和本地提交，避免共享索引竞争。

### Task 8: 集成与交付

- [x] 两套布局分别断言 `routes.length === 53`、`issues.length === 0`、`foreignOverlap === 0`，比较耗时与绕行。
- [x] 独立复核，运行隔离 JS/Python 白名单回归，确认无意外变更后只提交本轮涉及文件。
- [ ] 独立输出 Windows x64 便携包，核验模块、静态文件、校验和及归档，不运行成品。

### Task 9: 键盘位移预览（集成审查补充）

- [x] `src/vari_ai/app/static/nudge-preview.mjs` 仅在位移时临时校验，冲突线不当成正常连线绘制，复位须还原命中与箭头。
- [x] `node --test --test-isolation=none tests/js/net-nudge.test.mjs tests/js/nudge-preview.test.mjs`。

## 2026-12-21 合成验收记录

文档基线 `be3e767`，路由源码对象 `4c16f8a`。两套布局都沿用原坐标，均为 53/53 条已布通、53 个可单选热区。按 0.1 px 绘制坐标独立验算，异变量重合、漏线、穿节点、端点误差和错误箭头均为零。额外的 133 线密集图布通 133 条。三图再次校验未修改路线；复用精算结果的快速预览均无待布线。

| 布局 | 异网共线对 / 总长（px） | 交叉点 | 总长（px） | 最大额外绕行（px） | 精算（ms） | 复用预览（ms） |
| --- | --- | --- | --- | --- | --- | --- |
| 自动 53 | 5 / 57 → 0 / 0 | 114 → 93 | 17004.40 → 16997.34 | 224.82 → 224.82 | 23.88 → 26.15 | 0.04 → 1.22 |
| 固定 53 | 16 / 202.5 → 0 / 0 | 200 → 146 | 14769.02 → 14760.27 | 154.96 → 188.96 | 20.22 → 20.86 | 0.02 → 0.92 |
| 密集 133 | 新版无未布通 | 588 → 495 | 38051.93 → 37319.71 | 200.75 → 66.96 | 86.16 → 111.20 | 0.07 → 4.77 |

基线和新版同机、同一合成输入，预热一次后取中位数（精算 9 次、复用 31 次），不含 DOM 与线程通信。样本目标：133 线后台精算 200 ms 内、复用校验和单帧位移各 8 ms 内；不是超时放行条件。固定布局最差单线多绕 34 px，密集图精算增加约 25 ms。第一条连接设为手动直线时额外校验中位数分别为 0.92、0.72、4.01 ms。

位移预览采用合成 DOM，每次移动第一个变量，首建 15 次、连续位移 101 次的中位数。自动 / 固定 / 密集首建为 0.99 → 1.02、0.77 → 0.96、1.89 → 3.15 ms，旧版单帧四舍五入至 0.00 ms，新版分别 0.05、0.04、0.07 ms。实际交互帧率未测。

网格至多 30000 格，局部调整按固定的引线、圆角、间距和偏移候选枚举，重布至多 min(256, 2 × 连接数) 次。已处理分支不再占用未来引线。两条强制引线不可分开时，保留先通过校验的连接，另一条标出阻塞与冲突位置，不让两条都从画布上消失。固定折点不自动改写；重连先在候选布局校验迁移的样式，冲突时不写模型。未布通连接可通过警示端点或列表选中，修复时只显示通过校验的预览。

隔离回归：73 个点名前端文件（开启宽图基准）1057 通过，工作量 91160 / 4000000；后端及静态检查 1273 项中 1270 通过、3 跳过。另有 10 组实际拖线处理函数生成的合成文档通过后端推导和保存重载。没有打开真实模型、启动窗口或运行成品。归档交付在提交后单独验收。
