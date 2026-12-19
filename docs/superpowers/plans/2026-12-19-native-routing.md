# 原生主窗接管与布线质量实施计划

> **供后续实施者：** 以下复选框是验收标识，不代表已执行；按连续编号逐项先红后绿。

**目标：** 以基线 `e4adac154c9c5ece6885b46f15845ceb55cc1856` 为起点，统一主窗口对话框、修正变量就近布局与布线质量，并以同图证据优化性能，不改变既有功能、交互、错误或安全边界。
**架构：** 复用独占 JSON-line 管道；Python 生成并校验请求，C# `HostForm` 独占原生 UI，`generation + dialogId` 配对回包。布局/路由/基准使用纯函数与合成图，旧 GUI 和启动失败恢复保持原路径。
**流程约束：** 本轮开发代理路由使用 `6.3 Astra`，仅是代理工作方式，非产品需求；不新增依赖，不启动真实应用、窗口、浏览器、模型、服务或端口探测。

## 全局验收约束
- 保留 `pickOpen` / `confirmSwitch`、旧 GUI、手动样式/端点/箭头、AI 协作与技能兼容；取消、异常、迟到回包不得误写或谎报成功。
- 每项必须有合成 fake 的红测、最小实现、定向绿测与可回退的本地分批提交；不得改 `examples/model.json` 或真实用户资源。
- 工作树只跑固定定向清单，禁止 discover；主导可在临时合成副本运行全量隔离测试，最终只做便携包静态验收。

### 1. 主窗口原生对话框与启动恢复
**文件：** `desktop/native_window.py`、`desktop/native_dialogs.py`、`desktop/webview/Window.cs`；测试 `tests/test_native_window.py`、`tests/test_native_dialogs.py`、`tests/test_window_host.py`。
**契约：** Python 发白名单 `nativeDialog`（含 `generation/dialogId/kind/title/message` 及可选路径/复制文本），C# 回匹配的 `nativeDialogResult`；等待期间延后普通请求。
- [ ] 红测覆盖零 Tk/无隐藏根、六类对话框、保存不覆盖、导入复制成败、迟到/重入/取消/异常必回、`--defer-navigation`、宿主启动失败可读错误与原返回码。
- [ ] 实现并定向跑绿；确认旧 `pickOpen` / `confirmSwitch` 与旧 GUI 行为不变；本地提交后再进入第 2 项。

### 2. 变量就近布局与布线几何
**文件：** `src/vari_ai/app/static/layout.mjs`、`routing.mjs`；测试 `tests/js/layout.test.mjs`、`layout-locality.test.mjs`、`routing-clearance.test.mjs`、`routing-regression.test.mjs`。
- [ ] 红测覆盖无写者/无读者的边界变量、跨层、多读者、重复端口、深层、未连接变量、手动布局，以及反向/扇出汇合/密集并行/错列障碍/退化回退；量化最近端口距离、净空、相交与确定性。
- [ ] 按最近连接端口分配合适列并路由；允许必要路径变化，但不得降低几何质量、破坏手动样式/端点/箭头或 worker 一致性；定向测试绿后本地提交。

### 3. 同图性能基准与等价优化
**文件：** 仅在证实热点时改 `app.mjs`、`route-request.mjs`、`route-worker.mjs`；新增/测试 `tests/bench/native-routing.mjs`、`canvas-performance.test.mjs`、`route-lifecycle.test.mjs`。
- [ ] 用深链、多列跨层、扇出汇合、大图、错列障碍等合成图，热身后反复记录 layout/quick/exact 中位数及距离、穿障、最长路径，保存前后同图 JSON。
- [ ] 只优化可复现热点（如重复 render、无用 quick、worker 生命周期）；纯性能改动必须语义等价，反复量化并证明无可重现的明显退化，定向绿后本地提交。

### 4. 双轴 review 与隔离静态验收
- [ ] 以固定基线运行 `code-review`：Standards 轴核对规范、命名、错误和安全；Spec 轴逐条核对本计划与用户原话；每条 finding 记录文件、证据及处置。
- [ ] 按固定清单定向运行 Python/`node --test`、同图基准与兼容性回归；主导另在临时合成副本做全量隔离测试，不在工作树 discover。
- [ ] 静态核对无 Tk resident root、无外部浏览器依赖、协议字段/回包完整、旧 GUI/技能入口仍在、便携包无受保护文件改动；必要修复单独本地提交并复审。

## 交付判据
- [ ] 四项连续任务均有红→绿证据、同图性能记录和可回退本地提交；双轴 review 无未解释高风险 finding；便携包静态验收通过。