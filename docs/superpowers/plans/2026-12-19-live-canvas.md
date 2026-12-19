# AI 实时协同画布实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在原生桌面窗口里，让已获用户一次性授权的 AI 通过用户私有信箱，对当前模型画布做受控的实时编辑（含布局与已有组合模块插入）；前端串行应用、逐步可见、可撤销/重做，最终仍由人 Ctrl+S 保存。

**Architecture:** 原生 `NativeSession` 持有 boot/开关/信箱并只暴露本机内存路由；AI 技能脚本只读写 `%LOCALAPPDATA%/VariAI/ai-live/...` 请求与回执。`LiveCommands` 在影子候选上 `apply_plan`/insert 校验并保存可信历史快照，`LiveSession` 原子提交；前端 `ai-live.mjs` 短轮询取件、prepare/commit/reply，`app.mjs` 以现有 `putChain`/撤销栈就地采纳。任何 AI 路径都不写模型或伴随文件。

**Tech Stack:** Python ≥3.11 标准库（unittest；现有 `variai_graph.apply_plan`、`Document.load`、`subgraph_service`、`subgraph_index`）；原生 HTML/ES modules（`node --test`，无 npm）；仅测试性的合成模型/临时信箱；不启动浏览器、EXE、服务或端口。

**Spec:** [2026-12-19-live-canvas-design.md](../specs/2026-12-19-live-canvas-design.md)（下称 Spec）。共享协议以本计划「共享协议」为准；组件若必须改契约，先同步相邻组件与本计划。

**约定:** 所有命令在工作树根执行；`$py` 表示项目隔离的 Python 3.11+（`python -B`，运行前设 `PYTHONPATH=src;.`）；测试临时目录用工作树外自建的隔离目录，并设置独立的 `LOCALAPPDATA` 与 `VARI_AI_LIBRARY_DIR`；`static/`＝`src/vari_ai/app/static/`。

## Global Constraints

- 只改各自文件范围；本阶段不提交、不重写历史、不清理、不打包、不推送；不启动 VariAI.EXE/浏览器/GUI/服务、不探查或终止进程/端口；不网络/安装。
- 不读写 `examples/model.json`、任何用户模型/伴随、图库、用户已安装技能、现有交付物、`dist/`；仅用合成模型与临时信箱。Python/Node 仅跑各自定向测试，不在工作树 discover/全量；`LOCALAPPDATA`、`VARI_AI_LIBRARY_DIR` 各自独立隔离。
- 仅原生 `LocalTransport` 挂 `/api/ai/*`；`serve`/普通 `_Handler` 不得出现任何 `/api/ai/*` 行为，无新监听/线程服务/端口。新页面只有 DOM 含 `#vai-ai-live` 原生菜单项时才请求状态与轮询。
- 权限边界只是当前用户；不承诺防同用户恶意软件。信箱会话 `token` 仅在原生应用与用户私有会话文件；不进页面、状态响应、日志、回执；`insert.preview` 的业务预览 `preview.token` 是回执业务字段，照常返回调用者。请求不得带模型/文件路径；ops 白名单与长度/链接校验保留。
- AI 不写模型/主件/`.ops.json`/`.subgraphs.json`/`.layout.json`/图库；人工 Ctrl+S 仍由现有 `saveModel` 流程保存模型、绑定索引与布局，布局只在内存改。AI 步只在内存采纳；不新增自动保存或 `/api/layout` 调用。
- 文档级命令由**原生内置只读随包**的 `apply_plan` 执行；不得从用户可改技能脚本或信箱加载；离线独立实现、原 BASE/preview/授权 apply 规则不变；旧 `delete` 不在实时白名单；严格 `delete_selection`。
- 单次 commit：前端串行独占，先在影子完成模型/绑定/布局/历史可用性检查，再核最新 revision/会话/到期，一次原子提交后页面就地采纳并回执。不得普通 PUT 后再比较，不得先改真实状态再验证。
- 既有 bindings 前后逐项不变（仅 AI insert 可新增）；既有绑定根须在原路径/原名，完整锁定子树（含元数据、变量、模块、嵌套）完全不变；锁定根/内部/祖先绕道的目标一律拒绝；`isLockedView()` 时写步回 `busy`。
- 状态/错误按共享协议；业务错误 HTTP 200 + `{ok:false,status,errors:[{path,code,message}]}`；不泄露堆栈、token、其它模型内容。
- 过期 `expiresAt`（epoch 毫秒）不得迟到执行；同 `reqId` 不重复执行；成功回执/`lastApplied` 是丢包核实依据。

## Review Focus

1. **超时/丢回执/重放**：同 reqId 只执行一次；提交后丢回执仍能以回执缓存或 `snapshot.lastApplied` 核实；过期请求不执行；超时只核实不重放、不改走离线（`tests/test_ai_mailbox.py`、`tests/test_ai_live.py`、`tests/test_ai_live_integration.py`）。
2. **影子准备与提交点**：坏 plan、锁目标、stale base、commit 失败都零变更；候选准备好后未 commit 不得改真实 state；无 PUT 后比较（`tests/test_ai_commands.py`、`tests/test_ai_live_integration.py`）。
3. **锁定与祖先绕道**：锁定根/内部含元数据、删除/替换/改名祖先、锁视图写步 busy 均拒绝（`tests/test_ai_commands.py`、`tests/js/ai-live-history.test.mjs`、`tests/test_ai_canvas.py`）。
4. **AI 插入撤销/重做**：仅原生 AI 插入有可信句柄；撤销/重做恢复原 `instanceId`、不重放；页面/AI 不可注入 bindings；人工插入仍 `resetUndo`；关开关不丢历史；换模型/重载清；撤销后分叉编辑才清 redo（`tests/test_ai_commands.py`、`tests/js/ai-live-history.test.mjs`）。
5. **前端并发/人工保护/轮询**：忙、草稿、字段/端口暂存、拖拽、弹窗、锁视图回 busy；stale 不合并；一次有效 AI 步一条撤销；rename 跟随路径/布局/选择、删除回最近存活祖先；无原生菜单/无授权时不轮询、不请求、不改画布（`tests/js/ai-live.test.mjs`、`tests/js/ai-live-history.test.mjs`、`tests/js/ai-live-integration.test.mjs`、`tests/test_ai_transport.py`）。

## 文件结构与共享协议

| 组件 | 文件范围（仅这些文件） |
| --- | --- |
| 信箱与客户端 | `desktop/ai_mailbox.py`、`.agents/skills/variai-edit/scripts/variai_live.py`、`tests/test_ai_mailbox.py` |
| 内存引擎 | `desktop/ai_commands.py`、`desktop/build_release.py`、`tests/test_ai_commands.py`、`tests/test_ai_build.py` |
| 原生会话 | `desktop/ai_live.py`、`desktop/bridge.py`、`desktop/native_window.py`、`desktop/local_transport.py`、`tests/test_ai_live.py`、`tests/test_ai_transport.py` |
| 前端控制器 | `src/vari_ai/app/static/ai-live.mjs`、`tests/js/ai-live.test.mjs` |
| 画布接线 | `src/vari_ai/app/static/app.mjs`、`src/vari_ai/app/static/history.mjs`、`tests/js/ai-live-history.test.mjs`、`tests/test_ai_canvas.py` |
| 文档 | 本计划、`.agents/skills/variai-edit/SKILL.md`、`references/live.md`、`docs/desktop/AI.md`、`docs/desktop/visual.html` |
| 集成验收 | `tests/test_ai_live_integration.py`、`tests/js/ai-live-integration.test.mjs`；后续打包另行安排 |

**信箱与客户端。** `Mailbox(model_path)`：`.open()` 建本会话私有信箱（`%LOCALAPPDATA%/VariAI/ai-live/<pathHash>/`，仅当前用户）；`.close()` 只清本会话；`.take()` 返回 `None` 或 `{reqId,op,args,ifRevision,expiresAt}`（绝不含 sessionId/token/nonce）；`.finish(req_id, result: dict)` 合并原会话 `reqId/nonce/sessionId` 后原子写回执并做去重缓存。异常用 `ValueError`（坏输入/过期等）或 `OSError`（I/O）。一次只允许一个未决请求；`reqId` 幂等，同 id 同体重取只回原回执，异体拒绝；过期请求不交付/不执行。

**客户端（`scripts/variai_live.py`，由 `variai-edit` 自带，不另起服务）：** `snapshot MODEL`、`edit MODEL --revision R --request FILE`、`insert.preview MODEL --request FILE`（可 `--revision`）、`insert.apply MODEL --revision R --request FILE`；各命令通用 `--timeout S`（等回执默认 12）与 `--ttl S`（存活默认 30、最大 300）；`--revision` 对 snapshot 可省；`--request` 只含 args（`edit` 的 args 可为 `{plan,layout}` 整体，insert 为现有插入请求字段、apply 另带 `expected`）。可直接 import `main`；另暴露 `send_request(model, op, args, ...)` 供同进程验收。以用户明确给的模型路径算 hash 定位、不扫描；无 `session.json`/未开启就停并请用户打开模型点「文件→AI 实时协作」，绝不静默回落离线写文件。退出码 0 成功 / 1 业务拒绝、超时、过期或冲突 / 2 用法；stdout 单个 JSON：`ok,op,reqId,status,revision,result`（回执正文）或 `error`，不回显 token/sessionId。超时先查 outbox 原回执；未执行且未过期才可重写同 reqId 原请求再查一次；否则非零并提示重新 snapshot/请用户开启，绝不重放/离线写。`--help` 由客户端实现定稿并同步文档与验收。

**原生路由与菜单（`desktop/ai_live.py` 的 `LiveSession(state)` 挂在 `LocalTransport`）：** 仅原生注入了 `#vai-ai-live` 菜单项的页面才发 `GET /api/ai/status -> {ok:true,bootId,enabled}`（只读）：**页面初始化只 GET 一次**；点击 `#vai-ai-live` 时 `stopPropagation` 并 `POST /api/desktop/action {action:"ai-live"}`，成功后立即再 GET status，更新 `aria-checked`/文案/页头 `#vai-ai-live-state` 并派发 `document` 的 `CustomEvent("variai-ai-status",{detail:{ok:true,bootId,enabled}})`；失败用页内 toast 且不改状态。未授权不轮询、不 PUT/重绘；菜单点击由 `NativeSession` 切换授权（页面不能直接开；旧 attach/GUI 不含此菜单、也不接受 `ai-live` action），没有 600ms 菜单轮询。菜单项 `id="vai-ai-live"`（复选、`aria-checked`，初始关闭）；开启后页头显示 `#vai-ai-live-state`“AI 实时协作已开启”，关闭即隐藏；仅原生窗口注入，`serve`/旧 GUI 不出现亦无 `/api/ai/*`。每次可信主页加载生成新 `bootId`、旧 boot 失效；页面初始化拿新 `bootId` 与 `disabled`；换模型/关窗/重载清理并轮换 boot；关授权不破坏当页历史、AI 不再取新请求，重开须再点菜单（不恢复旧信箱）。所有 `/api/ai/*` 路由同源 POST（除只读 status），写请求带 `X-VariAI-Request:1` 且 body 带 `bootId`：`next` 取件（不再下发过期请求并写 `expired` 回执）；`plan/prepare` 收 `{bootId,reqId,epoch}` → `engine.prepare`（取件后过期回 `{ok:false,status:"expired",errors}`）；`plan/commit` 收 `{bootId,reqId,prepareId,revision}` → `engine.commit`，并记 `lastApplied:{reqId,revision}`（revision 为提交前算好的采纳后版本）；`history/restore` 收 `{bootId,handle,direction,epoch}` → `engine.restore`（关授权仍可当页撤销/重做）；`reply` 收 `{bootId,reqId,result}` → `Mailbox.finish`；`snapshot` 回执由原生增补 `lastApplied` 与 `library`（`subgraph_service.library_payload`），不泄露 token。取件 POST 有副作用；业务错误 HTTP 200 + `{ok:false,status,errors}`。丢包核实不另设查询路由：`snapshot.lastApplied`（只记最近成功 `edit`/`insert.apply`；snapshot/preview/失败/忙/过期不更新）＋同 reqId 重发由信箱去重缓存回原回执；取件后过期在 prepare/commit 回 `expired`。

**内存引擎（`LiveCommands(state)`）。** `prepare(op,args,epoch)` → `insert.preview` 为 `{ok:true,preview:{…}}`；`edit`/`insert.apply` 为 `{ok:true,prepareId,payload}`（payload 为完整 `state.payload()`，可带 `applied`）。`commit(prepare_id)` → `{ok:true,payload,handle?}`；`restore(handle,direction,epoch)`（`undo|redo`）→ `{ok:true,payload}`；`discard()` 只清候选、保留句柄。失败 `{ok:false,status:"stale"|"rejected",errors:[{path,code,message}]}`。`edit.args={plan?,layout?}`，`insert.*.args` 为现有 insert 请求平铺（apply 加 `expected`，可选 `layout` 在摘要外）；`layout={positions?:{[现有 key]:{x,y}},edgeStyles?:{[现有 key]:样式}}`，`null` 删除项；布局只由前端验证/应用。prepare 在副本执行；commit 复验 base、库/摘要与 epoch；锁定检查与 AI 插入 before/after 快照按下文。

**前端控制器/画布。** 控制器导出 `createAiLive(api)` 返回 `{start(),stop(),restore(handle,direction,epoch)}`。控制器与画布正定稿 `api`（当前约定含 `snapshot/canWrite/exclusive/applyEdit/applyInsert`，精确签名以两端同步为准）：读画布/revision/布局、忙门禁与独占 `putChain`、shadow 候选布局校验、就地采纳、历史条目与 `history/restore` 恢复、锁定检查、选择/路径迁移；写入 `ai-live.mjs` 的 `api` 形状与 `tests/js/ai-live.test.mjs` 的 fake。画布的 undo/redo 对 AI 插入条目调 `aiLive.restore(handle,direction,epoch)`（开关关闭仍可用）。控制器只在 `#vai-ai-live` 存在且 `status.enabled` 时起轮询（可见约 400ms，隐藏暂停/2s，聚焦恢复；空轮询只查小文件，不重绘不 PUT）；`aiApplying` 串行、`prepare/commit/reply`、`revision`、布局键迁移与候选验证、丢回执核实均在此。画布接线 `app.mjs`/`history.mjs`：普通 AI `edit` 走现有 `undoSnapshot`/`recordUndo` 一条；AI insert 条目仅持控制器返回的不透明 `handle` 与 before/after 布局，经原生 `history/restore` 恢复；普通/人工插入与既有撤销语义不变。

## 任务

### Task 1：私有信箱、过期与实时客户端

**Files:** Create `desktop/ai_mailbox.py`、`.agents/skills/variai-edit/scripts/variai_live.py`；Test `tests/test_ai_mailbox.py`。

**Interfaces:** 上文 `Mailbox` 四方法 + 异常；client `main`、`send_request(model, op, args, ...)`、CLI 四个命令与 --help；对原生、文档与验收输出：信箱目录/文件、request/receipt 字段、可 import 入口、退出码/JSON 字段。

- [ ] 先写红测：open/close 只动本会话；take 不含 secrets、过期不交付、单飞；finish 合并 reqId/nonce/sessionId、同 reqId 幂等、异体拒、回执原子写；坏文件/链接/超限/穿越拒绝；client 命令在假信箱上读写与超时核实（不重放）。
- [ ] 运行 `$py -m unittest tests.test_ai_mailbox -v` 见红，再实现到绿；只在独立 `LOCALAPPDATA`/临时目录测试，不启动进程/服务。
- [ ] 补 client 端到端红绿：`snapshot MODEL`、`edit MODEL --revision R --request FILE`、`insert.preview/apply`、错误/超时/无会话/未开启；stdout 单 JSON（ok/op/reqId/status/revision/result 或 error，无 token/sessionId）、退出码 0/1/2、`--help`；同进程 `send_request`；验证无写入模型/伴随、超时先查回执/幂等再停。
- [ ] 同步原生会话、引擎、文档与验收：可 import 入口、CLI flags、响应/退出码；丢包核实按 `lastApplied` 与同 reqId 幂等回执对齐。

### Task 2：受控内存命令引擎、锁定与可信插入历史

**Files:** Create `desktop/ai_commands.py`；Modify `desktop/build_release.py`；Test `tests/test_ai_commands.py`、`tests/test_ai_build.py`。

**Interfaces:** 上文 `LiveCommands`：`prepare(op,args,epoch)`、`commit(prepare_id)`、`restore(handle,direction,epoch)`、`discard()` 与返回/失败形状；引用 `variai_graph.apply_plan`、`Document.load`、`subgraph_service`/`subgraph_index` 的只读随包实现；AI 插入 handle = 与历史条目配对的不可变 before/after doc+bindings 快照（服务端生成 instanceId，非重放）。

- [ ] 红测：`edit` 在副本上跑 plan+`Document.load` 重推（axis、put、delete_selection 多步原子），坏计划/无变化/stale base 零变更；`prepare` 后真实 state 未改；`commit` 复验 base/epoch/库/到期，成功才改 state 并返回 payload；`insert.preview` 不改状态，`insert.apply` 走 preview+expected、失败零变更。
- [ ] 红测锁定：既有 bindings 逐项不变、绑定根原路径、完整锁定子树（含 description/params）不变；锁定根/内部目标、元数据、祖先替换/删除/改名绕道均拒；`discard` 只清候选。
- [ ] 红测可信历史：AI 插入 after 保留服务端 instanceId；`restore(undo)` 从 after 恢复 before（删插入绑定），`restore(redo)` 从 before 恢复 after 并保留原 instanceId；当前侧摘要/作用域/版本/epoch 不符、句柄未知 → 不改状态并失效；不注入页面/AI bindings；不写模型/伴随。
- [ ] 红测打包：`build_release.py` 以 `--paths`/hidden-import 冻结仓库技能 `scripts/variai_live.py`、`variai_graph` 及依赖，源码态仅信固定工作树脚本，不读安装版外置技能。
- [ ] 运行 `$py -m unittest tests.test_ai_commands tests.test_ai_build -v` 红→绿；同步原生会话、控制器、画布、文档与验收最终字段、handle/restore 用法与构建接口。

### Task 3：原生会话、boot、授权菜单与路由

**Files:** Create `desktop/ai_live.py`；Modify `desktop/bridge.py`、`desktop/native_window.py`、`desktop/local_transport.py`；Test `tests/test_ai_live.py`、`tests/test_ai_transport.py`。

**Interfaces:** `LiveSession(state)` 与上文全部 `/api/ai/*` 路由；`#vai-ai-live` 注入复选菜单（初始关闭）与 `#vai-ai-live-state` 徽章；`GET /api/ai/status`、CustomEvent `variai-ai-status`；信箱/引擎契约；`lastApplied`、`library`、bootId/generation；错误 HTTP 200 形状；`next` 为 POST（有副作用）；过期回执。

- [ ] 红测：只有原生 transport 挂路由；`serve`/普通 `_Handler` 无 `/api/ai/*`；路由需 bootId 且拒绝旧 boot/旧 generation；新可信主页使旧 boot 失效；关授权/换模型/关窗/重载生命周期清理；`history/restore` 在关授权时仍可用当页历史。
- [ ] 红测：status 只返回 `{ok,bootId,enabled}`（无 token）；菜单注入/开关由原生处理，事件 detail 正确；`next` 单飞、过期/重复 reqId 不重复取；`plan/prepare|commit` 流与 `lastApplied` 只在 commit 成功记；`snapshot`/`insert.preview`/失败/忙/过期不更新 `lastApplied`；`reply` 调 `Mailbox.finish`；snapshot 增补 library/lastApplied 且不泄露 secrets；业务错误 HTTP 200。
- [ ] 实现后运行 `$py -m unittest tests.test_ai_live tests.test_ai_transport -v` 红→绿；并定向确认既有 `tests.test_local_transport tests.test_native_window` 不回归；断言菜单 id/标签/aria-checked、徽章、启动 disabled、缺失 DOM 的普通页面不发 status、初始化只 GET 一次、点击 stopPropagation→POST action→成功后 GET status→派发 `variai-ai-status`、失败 toast 不改状态、过期不交付且写 `expired`。
- [ ] 同步控制器、画布、文档与验收：真实路由、菜单标签/DOM、事件、错误字符串、boot 失效时机与丢包核实方式；写入 AI.md/visual.html。

### Task 4：前端轮询与 prepare/commit 控制器

**Files:** Create `src/vari_ai/app/static/ai-live.mjs`；Test `tests/js/ai-live.test.mjs`。

**Interfaces:** `createAiLive(api) -> {start(), stop(), restore(handle, direction, epoch)}`；与画布定稿的 `api`（当前含 `snapshot/canWrite/exclusive/applyEdit/applyInsert` 等：读画布/revision/布局、独占串行、候选布局校验、采纳、历史、锁定、错误呈现；最终签名同步进计划/测试）；消费原生 status/next/prepare/commit/reply/history 路由与信箱回执（含 `lastApplied`）。

- [ ] 先写 fake api/fetch 红测：无 `#vai-ai-live` 或 status disabled 不轮询/不请求；enabled 才按可见/隐藏节奏轮询；空轮询不重绘、不 PUT；同一时刻仅一个请求/应用（`aiApplying` 串行）。
- [ ] 红测：取件后构造 snapshot 顶字段并 `reply`（含 busy/pending/dirty）；`ifRevision` 与 revision 规范化摘要；stale 不应用、busy 不排队；prepare→候选布局校验/历史可用性检查→commit→页面采纳→reply；丢 commit 响应不重发，凭 `lastApplied`/reqId 幂等核实。
- [ ] 红测：布局仅按 key 校验/迁移、删除/重命名跟随；关闭授权停止轮询但 `restore` 仍可被页面调用；`restore(handle,direction,epoch)` 调原生 history 并采纳；错误只回 `{status,errors}` 不泄露 token/堆栈。
- [ ] 运行 `node --test tests/js/ai-live.test.mjs` 红→绿；同步画布、文档与验收最终 `api` 回调、轮询值、错误/状态文案与丢包核实流程。

### Task 5：画布与撤销/重做接线

**Files:** Modify `src/vari_ai/app/static/app.mjs`、`src/vari_ai/app/static/history.mjs`；Test `tests/js/ai-live-history.test.mjs`、`tests/test_ai_canvas.py`。

**Interfaces:** 画布向控制器提供 `api.snapshot/canWrite/exclusive/applyEdit/applyInsert` 等回调（两端定稿）与锁定检查；`recordUndo`/`undoHistory`/`redoHistory` 扩展 AI insert 句柄条目，调 `aiLive.restore(handle,direction,epoch)`；`history` 条目/epoch；不改变普通编辑与人工插入 `resetUndo`。

- [ ] 红测：AI `edit` 一步一条 `undoSnapshot`/`recordUndo`，整 plan+layout 不合并；Ctrl+Z/重做沿用现有；AI 执行期间人工字段/端口暂存/拖拽/弹窗/草稿/锁视图均 `busy`、不丢输入；忙时不取新件；提交后 busy 门禁解除。
- [ ] 红测：AI insert 成功保留插入前历史并压入含不透明 handle+两侧布局的条目；较晚普通步先逐个撤销后可撤插入；`restore` 采纳 doc+bindings 并恢复对应布局；撤销后分叉新编辑清 redo、仅撤销不清；关 AI 开关仍可撤/重做；换模型/重载清；普通/人工插入不变。
- [ ] 红测：rename 后 `state.path`、布局 key、有效选择跟随；删除当前子图回最近存活祖先并剔除无效选区；视角/相机不重置；AI 步不触发 `/api/layout`/保存。
- [ ] 运行 `node --test tests/js/ai-live-history.test.mjs` 与 `$py -m unittest tests.test_ai_canvas -v` 红→绿；同步控制器、文档与验收最终接线点与历史条目形状。

### Task 6：实施计划、live 技能与用户说明

**Files:** Create `docs/superpowers/plans/2026-12-19-live-canvas.md`（本文件）；Create `.agents/skills/variai-edit/references/live.md`；Modify `.agents/skills/variai-edit/SKILL.md`、`docs/desktop/AI.md`、`docs/desktop/visual.html`。

**Interfaces:** 只写文档；必须与 `variai_live.py --help`/可 import 入口、原生菜单/status/事件/路由、控制器/画布的 UI/历史/锁定行为逐项核对。

- [ ] 先落本计划；不另起设计文档、不改实现文件或用户已安装技能。
- [ ] 随各实现落地，读实际代码与 `--help` 后写 `references/live.md`（用户明确给模型路径定位、先实时 snapshot 读、revision 后 edit、插入 preview/expected、丢回执核实、超时/冲突停止、不回落离线、关闭/切换失效、不写文件）；在 SKILL.md 入口加 live 路由与触发词、保留全部原离线规则与安全措辞；AI.md 就近增补“AI 实时协同”小节并指路；visual.html 增加「文件→AI 实时协作（本模型）」开关、`#vai-ai-live-state` 徽章、撤销/关闭与插入说明。
- [ ] 全文核对：菜单名 `AI 实时协作（本模型）`、只读 status 的 `bootId/enabled`、事件名、POST 路由、`--request`/`--revision`/`expected`、状态名、撤销边界与人工 Ctrl+S 保存；不写 token、不宣称防同用户恶意软件；不触碰 `%LOCALAPPDATA%` 用户技能。
- [ ] 自检：与 `tests/test_skill_embedded.py`、`tests/test_skill_params.py` 的文档契约兼容（集成验收时可只读跑该文档用例）；`git diff --check`；改动仅上述文件范围。

### Task 7：跨端集成验收与后续打包

**Files:** Create `tests/test_ai_live_integration.py`、`tests/js/ai-live-integration.test.mjs`；后续打包产物仅在隔离临时目录，不进源码树；`desktop/build_release.py` 的冻结变更见 Task 2。

**Interfaces:** 同进程集成 `Mailbox`→`LiveCommands`→`LiveSession`/`LocalTransport`→真实 `ai-live.mjs`（fake UI）→技能客户端；不启动进程/服务/浏览器。

- [ ] 红测/绿测：合成模型经真实 `LocalTransport`：snapshot → axis 定向 edit → revision/next/prepare/commit/reply → 状态与 shapes 改变、文件未写；多步 delete_selection、锁视图/锁目标/祖先绕道、stale/busy/expired、丢回执核实、AI insert preview→apply→undo→redo（原 instanceId）、关授权后 history/restore；无 session/旧 boot/重复 reqId 拒绝。
- [ ] 红测/绿测：JS controller 用 fake UI 驱动 next/prepare/commit/reply/restore 全流程（失败/重试/忙/stale），并断言无 `#vai-ai-live` 或 serve 无轮询、无 `/api/ai/*`。
- [ ] 全绿后保存 `$py`/`node` 定向命令与产物摘要供集成验收；打包另行安排，不在此步构建。

## 验收清单

**执行命令（各组件只跑自己的定向文件；集成阶段在合成数据上跑全链）**

- Python：`$py -m unittest tests.test_ai_mailbox tests.test_ai_commands tests.test_ai_live tests.test_ai_transport tests.test_ai_canvas tests.test_ai_live_integration tests.test_ai_build -v`（`PYTHONPATH=src;.`，独立 `LOCALAPPDATA`/`VARI_AI_LIBRARY_DIR`）。
- Node：`node --test tests/js/ai-live.test.mjs tests/js/ai-live-history.test.mjs tests/js/ai-live-integration.test.mjs`。
- 回归：定向跑 `tests.test_local_transport tests.test_native_window tests.test_skill_embedded tests.test_skill_params` 及已有 `tests/js/layout.test.mjs` 等受影响项；不跑 discover/全量。

- [ ] **只读/无副作用**：AI 全程不写模型/伴随/图库/用户技能；`messages`/snapshot/reply 不含 token；无 `/api/ai/*` in `serve`；无监听/端口/线程服务；无新依赖/网络。
- [ ] **邀请与生命周期**：仅原生菜单 `#vai-ai-live` 可开启；首页重载换 bootId 且旧授权失效；初始化 disabled；关窗/换模型/切换/导入/重载清理会话与句柄；关授权保留当页历史。
- [ ] **实时链**：开启后前台空闲从 AI 发布到画布可见 ≤2s；不关窗/停服/刷新；空轮询不 PUT/重绘；快照含未保存 doc/shapes/scope_shapes/bindings/layout/library/lastApplied；revision/ifRevision/stale 生效。
- [ ] **提交安全**：坏计划/锁目标/锁子树/祖先绕道/坏 layout/stale/过期/忙/草稿/字段/端口暂存/拖拽/弹窗都零变更；无 PUT 后比对；提交点前取消/切换/关窗不落半步；提交后丢回执可核实且不重复执行；单飞与幂等。
- [ ] **操作范围**：`edit` 计划含 axis/put/变量/节点/普通子图/rename/group/release/describe/param_defs/params/solve/严格 delete_selection；旧 `delete` 拒绝；insert 走 preview+expected、保留绑定、锁根不可改；布局只改内存并在 Ctrl+S 保存。
- [ ] **撤销/重做**：普通 AI 步一条撤销且普通编辑不变；AI 插入恢复原 instanceId、禁重放/注入；撤销后分叉编辑清 redo；插入前历史保留；rename 跟随路径/布局/选择、删除回存活祖先；视角/相机/未涉及布局保持。
- [ ] **文档与交付**：`SKILL.md`/`live.md`/`AI.md`/`visual.html` 与真实 `--help`/DOM/路由逐项一致；离线 BASE/preview/授权 apply 与旧删除规则未被改写；`git status` 仅上述文件范围；无 examples/用户路径/构建产物；`git diff --check` 通过。
- [ ] **留疑点**：任何偏离本计划共享协议的实现，先更新契约与文档再验收；不带着未对齐的字段/路由交付。

---

本计划只覆盖实现与文档协作；构建/打包、用户技能安装与最终发布另行安排。
