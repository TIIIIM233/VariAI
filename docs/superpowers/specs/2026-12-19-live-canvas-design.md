# AI 实时协同画布设计

2026-12-19。用户已选 A：AI 逐步直接改当前画布，人实时可见；无需关窗、停服、刷新或逐步确认，最终人 Ctrl+S 保存。本文仅设计，不实现。

## 方案取舍（Approaches）

- **A 实时直接编辑画布（选）**：只改原生窗口内存画布，不碰模型文件；每步沿用现有校验、推断、撤销；风险由单会话授权、revision、忙锁、原子提交、可信快照兜住。
- **B 预览确认后再应用**：每步先出候选等人确认，稳但违背“不逐步确认”，放弃。
- **文件监听 + reload（不可取）**：磁盘只有已保存版本，会丢未保存修改、草稿、撤销、选择、视角，并与 Ctrl+S、索引竞态；只读内存，不监听/reload。

## 目标与非目标

目标：仅原生窗口、当前模型、当前用户；菜单一次授权后 AI 可单步/成批提交，前台空闲 ≤2s 可见；每有效步一次撤销/重做；人可随时关闭；AI 插入保留绑定且可撤；不新增自动保存。AI 不写模型/伴随；人工 Ctrl+S 照旧保存模型/绑定索引/布局。

非目标：不做远程/多人；AI 不能自行开启会话；不开放脚本/代码/文件指令/网络端口；不开放发布、升级、解除、改副本、内嵌值、算子注册、库修改；不改伴随与图库；不自动补线；不改人工插入语义。

## 实现选择

### 1. 原生会话、boot 与授权

- 原生 `LocalTransport` 提供可信首页时由 `NativeSession` 生成新 `bootId`、作废旧 boot（旧会话/句柄/请求失效）；页面初始化取新 `bootId` 与 `disabled`。「文件」菜单加「AI 实时协作（本模型）」开关，默认关；只有 NativeSession 能切换，通知页面开关状态并启停轮询，页面不能自行开启；开启即一次授权，不逐步骤确认。
- 授权绑定 `model_path`、`generation`、`bootId`：关开关/关窗/切换/新建/导入/页面重载即失效（停轮询、拒旧请求、清本会话信箱）；换模型/重载还清可信句柄与历史，关开关不破坏历史；重开须再点菜单。
- 路由只挂原生 handler（不进 `serve`，无端口/服务/进程），沿用 Host/Origin 与写请求 `X-VariAI-Request`：只读 `GET /api/ai/status`；`POST /api/ai/next`（有副作用）、`/api/ai/plan/prepare|commit`、`/api/ai/history/restore`、`/api/ai/reply`。信箱 `token` 只在原生应用与用户私有会话文件，不给页面、状态响应或日志。

### 2. 私有信箱、AI live 客户端与短轮询

- 信箱 `%LOCALAPPDATA%/VariAI/ai-live/<pathHash>/`，`pathHash=SHA-256("variai-ai-live\0"+规范化模型绝对路径)`；用户私有。`session.json` 仅 `v/sessionId/token`，无路径、不列其他模型。技能按用户给路径算 hash 定位、不扫描；无会话即停并请用户开启，绝不静默回落离线写文件。技能自带 live 客户端直接读写信箱，不另起服务/监听/端口；离线工具仍按原 BASE/preview/授权 apply。
- `inbox/req-<reqId>.json` 由 AI 写、`outbox/res-<reqId>.json` 由应用写；同目录临时文件 + `os.replace` 原子发布；只接受本会话内常规文件（拒链接/重解析/穿越/未知字段/超限）。
- 请求 `{v,sessionId,token,reqId,nonce,ifRevision,expiresAt,op,args}`；`op ∈ snapshot|edit|insert.preview|insert.apply`。`expiresAt` 为存活期限（原生有上限；取件/提交均核对，过期回 `expired` 且不执行）。回执 `{v,reqId,nonce,sessionId,status,revision,…}`，`status=applied|ok|stale|busy|expired|rejected`（`ok` 用于 snapshot/insert.preview）；回执回显 reqId+nonce+sessionId，AI 只认自己请求的。
- 页面只在 enabled 且已载入时轮询：`POST /api/ai/next` 取件；可见约 400ms，隐藏暂停/2s，聚焦即恢复；空轮询只查小文件，不重绘、不 PUT。前端 `aiApplying` 接现有 `putChain` 串行独占，未完成不取下一件；处理完 `POST /api/ai/reply` 由原生原子写回执。前台空闲从发布到可见 ≤2s。

### 3. 快照、revision 与 lastApplied

- `snapshot` 回执给当前画布（空闲时=已接纳可未保存；`busy/pending` 时只读、不可提交）的 `doc/shapes/scope_shapes/bindings`、布局 `{positions,edgeStyles}`，以及 `pending`（草稿/字段/端口暂存/拖拽/弹窗）、`busy`、`dirty`、`library`、`lastApplied`；`doc` 不含本地草稿。`lastApplied` 仅记最近落地的 `edit`/`insert.apply` 的 `{reqId,revision}`，snapshot/insert.preview/失败/忙/过期不更新。
- `revision` 为已接纳 doc、bindings、布局与本地草稿集合的规范摘要；不含选择、视角与瞬态 busy。请求带 `ifRevision`，应用前重算，不等回 `stale`（附新快照）且零变更；AI 重读再计划，绝不按旧快照覆盖。AI 步不动 `view/selection/path/frame`；含 `rename` 时路径、布局 key 与仍有效选择跟随新名；路径被删则回最近存活祖先、剔除无效选区；不重置相机。

### 4. 单次 commit、编辑与布局

- `edit.args={plan?,layout?}`，至少一项。`plan` 沿用离线 edit 白名单与预检/应用语义：`put`（变量/形状、节点、普通子图、连线）、`rename`、`group`/`release`、`describe`/`param_defs`/`params`/`axis`/`solve`；删除只开严格 `delete_selection`（旧 `delete` 不开）。一次 plan 可含多步且原子。由**原生内置只读随包**的受控 `apply_plan` 执行（不从可改技能脚本/信箱加载；离线独立），不走普通 `/api/model` PUT，也不先改真实状态再比较。
- **单次 commit**：① 页面校验 revision/会话/非忙，置 `aiApplying` 独占 `putChain`；② 原生 `plan/prepare` 在影子副本跑 `apply_plan`、`Document.load` 重校验/推断、绑定/锁定检查，返回 `prepareId` 与候选；③ 页面核候选布局补丁、历史可用性、最新 revision/会话/到期；④ 原生 `commit` 复核 base/会话/generation/到期，原子采纳 doc+bindings+shapes 并记 `lastApplied`（**提交点**）；⑤ 页面就地采纳、应用布局、记撤销、回执。前步失败零变更；`prepareId` 一次性；提交后响应/回执丢失也不重放，按 reqId/`lastApplied` 核实。提交点前关开关/切换/关窗/过期/取消只丢候选；提交点后已生效可撤销；切换/重载后旧 boot 与内存状态作废。
- 候选校验：既有 `bindings` 逐项完全不变（仅 AI insert 可新增）；每个既有绑定根须在原路径/原名，且其**完整锁定子树**（含 description/params、变量、模块、嵌套）与旧状态完全一致；plan 目标在锁定根或其内一律拒绝。故锁定根的元数据/删除/被祖先替换或改名绕道都拒。`isLockedView()` 时写步回 `busy`；无变化按 noop 拒。
- 布局：AI 只改内存 `positions/edgeStyles`，按 key 打补丁（须对采纳后 doc 存在），未提项保留；删除沿用 `forgetPositionsForDelete`/`pruneEdgeStyles`；插入未给位置用现有自动布局，不切当前层/相机，进入该层才显示。人工 Ctrl+S 才由 `saveLayoutAfterModelSave` 写 `/api/layout`；AI 不调 `/api/layout`，不自动保存。
- 人工保护：`edit`/`insert.apply` 仅在 `documentBusy()` 假、无拖拽/连线手势、无弹窗、`state.drafts` 空、无 `portStage`/pending 字段、非 `isLockedView()` 时接受；否则 `busy`（零变更、不排队），人完成/取消后 AI 重读并以新 `reqId` 重试；失配回 stale、不合并。提交期间仍用 busy 门禁，人的输入优先。
- 成功 `edit` 前取 `undoSnapshot()`，成功后 `recordUndo("AI 编辑", before, path, epoch)`：整 plan+layout 恰一条不合并，Ctrl+Z/Ctrl+Shift+Z 走现有 undo/redo。

### 5. AI 插入：preview→expected、可信快照与撤销/重做

- `insert.preview`：AI 发与 `/api/subgraphs/insert` 同形请求体（`path/moduleId/version/name/bindings/…`），现有 `insert/preview` 回 `token/canApply/ports/shapes/errors`，不改状态。`insert.apply` 带同体与 `expected:token`，复用 §4 的 prepare/commit：原生在影子候选用同一 insert 校验（token、base 模型/绑定摘要、定义摘要、锁定路径）生成 after doc+bindings，页面核布局/历史后提交；失败零变更、回 stale/拒绝、须重预览。只许已有库版本；请求的 `bindings` 只是端口映射，不是绑定记录。
- **可信快照与句柄**：仅原生 AI `insert.apply` 在 `NativeSession` 保存与历史条目配对的**不可变 before/after doc+bindings 快照**（after 含服务端生成的原 `instanceId` 与绑定记录）；客户端只持不透明 `handle` 与两侧布局，快照不落页面/请求。提交后向既有历史**追加** AI 插入条目（保留插入前历史）；人工对话框插入仍按现状 `resetUndo`，不改。preview token 只是基线+请求摘要，**不能**用“重放 insert 再查”恢复原 instanceId。
- **撤销/重做**：较晚的普通步先逐个撤销；轮到该条目时页面以 `handle+bootId+epoch` 调原生 `history/restore`。原生核对句柄属本 boot/generation、作用域/版本/epoch 相符，且**当前一侧** doc 与 bindings 摘要精确匹配（不只比 bindings）；在影子候选恢复另一侧完整快照并重校验（锁定子树、绑定完整、原 `instanceId`），成功才原子采纳；页面采纳、恢复布局并移动条目。撤销不清 redo，**撤销后分叉新编辑才清 redo**。
- **失效**：当前侧被外部/人工/AI 改动、句柄未知、epoch/boot/generation 变或重校验失败 → 不改状态并使条目失效；关 AI 开关不破坏历史，换模型/重载清句柄与历史。绝不把页面/AI 提供的 bindings 写入状态。

### 6. 重复、超时与边界

- `reqId` 唯一，一次一个未决请求。原生按 `reqId` 缓存回执/已执行：同 `reqId` 只返原回执（异体拒），不重复执行；`busy`/`stale`/`expired` 后重试换新 `reqId` 并带最新 revision。页面单飞、`prepareId` 一次性；提交成功才写回执。回执/响应丢失：按 reqId 幂等取回或读 `lastApplied` 与 revision，确认已生效即完成，绝不另提新请求“补”。
- AI 超时：先查 outbox/重发同一 `reqId`（只取回原回执），再读快照；会话失效/已切模型则停并告知用户，不向新会话重放；仅确认未执行、会话仍在且未过期才可同 `reqId` 重取；绝不因超时改走离线写文件。
- 权限与输入：信任边界仅当前用户文件权限，不放松 ACL，**不承诺防同用户恶意软件**；仍校验 session/boot/摘要/到期/字段/长度/链接，拒未知 op、路径/文件参数与错 session。请求不带模型/文件路径；无模型列表，会话只服务所开模型；同用户可见信箱，不宣称防伪造。

### 7. 交互示例

1. `branches.json` 已打开并开启 AI。AI 按给定路径找会话，`snapshot` 得 `R`。用户说“把 join 的拼接轴改为沿行”：AI 发 `edit{ifRevision:R, plan:[{"op":"axis","name":"join","value":0}]}`（定向 axis，不整体 put）。画布就地重推 `y=["2 * B","N"]`，不重载、不动选择/视角；回执 `applied,R2`；Ctrl+Z 一步回 axis=1，Ctrl+S 才写模型与布局。
2. AI 用 `delete_selection` 同批删 `join` 与 `y` 成功；若只选 `y`，`join` 仍写它则整步拒绝并回引用，不自动改接。多步仍一条撤销。
3. AI 插入：`insert.preview` 得 token→`insert.apply` 带 expected→新绑定实例出现（保留插入前历史）。Ctrl+Z 以原生句柄恢复插入前快照（原 instanceId 在快照内，不重放）；Ctrl+Shift+Z 以 after 快照恢复；中间有人/AI 改动使当前侧不符则重做失效。
4. 步骤到达时人已改字段或正处锁定视图：回 `stale`/`busy`、零变更；AI 重读再计划，不覆盖人改。

### 8. 验收

- 开关只由原生菜单；初始化 disabled；开启后前台空闲 ≤2s 可见，无停服/关窗/刷新；空轮询不 PUT/重绘；关窗/切模型/重载后旧 boot 会话与句柄即失效，旧请求被拒。
- 保存后 `check` 通过且 shapes 与画布一致；视角/选择/未涉及布局保持；rename 后路径/布局/选择跟随，删除回最近存活祖先并剔除无效选区；锁视图写步 busy，锁定根/内部/祖先改动被拒。
- busy/stale/expired/非法/重试零变更、不重复执行；字段/端口暂存/拖拽/草稿不丢；无自动保存或 AI 调 `/api/layout`。
- 每次 `edit` 一条撤销；AI 插入保留此前历史且可撤销/重做（不走重放、保留原 ID）；插入后分叉编辑清 redo；关开关不破坏历史。
- 仅原生 transport 有 `/api/ai/*`（`serve` 无）；无新端口/进程/网络；请求不能碰其它模型；准备/提交前不改真实状态，提交点唯一。

### 9. 留给实施者

建议模块：`desktop/ai_live.py`（boot/会话/信箱/受控 plan/句柄/本地路由）、`app.mjs`（轮询、prepare/commit、历史）、`history`（AI 插入条目）、`bridge.py`（菜单）、`native_window.py`（清理）；其余：字段 schema、TTL/退避、revision 摘要、pending 判定、子树比对、测试、技能 live 文档。均不改本文边界。
