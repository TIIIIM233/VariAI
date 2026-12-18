# 内嵌变量与原生 WebView2 窗口实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一期让组合模块库的选中输入成为实例级内嵌变量，网页与离线 Agent 共用原生校验完成发布、插入、编辑、升级；二期把 Windows 桌面默认主界面换成 WebView2 原生窗口，不监听端口、不起服务线程、不开外部浏览器。

**Architecture:** 一期以 `variables.<name>.embedded` 为单一事实：`embedded.py` → `subgraph_ports.py` → `subgraph_expand.py` → `subgraph_service.py`/`server.py` → 前端、`desktop/library_cli.py`、`.agents/skills/variai-edit`。二期 `LocalTransport` 在内存中复用 `AppState`、原 `_Handler`、`bridge.attach_desktop`；`native_window.run_native` 用匿名管道驱动 C# WebView2 宿主；编译物只进隔离的 `resource_root/desktop/webview/`。

**Tech Stack:** Python ≥3.11 标准库（`unittest`）；原生 HTML/CSS/SVG/ES modules（`node --test`，无 npm）；C# 5/.NET Framework 4.6.2+ x64 WinForms WebView2（本机 `csc.exe`，`VARIAI_WEBVIEW2_SDK`＝微软签名 SDK 根；写相关代码/断言前按 Context7 指令查官方资料）；无 shell `subprocess.Popen`；PyInstaller 只由 lead 在隔离目录构建。

**Spec:** [2026-12-18-embedded-variables-design.md](../specs/2026-12-18-embedded-variables-design.md)（下称 Spec）；桌面阶段以本文“阶段二”及 task-207 描述、task-210–214 为准。

**约定:** 只在 `.worktrees/variai-embedded-vars` 读写（命令 `workdir` 指本树）；`$py`＝团队隔离 venv 的 `python.exe`，Python 一律 `-B` 且 `PYTHONPATH=src`；`static/`＝`src/vari_ai/app/static/`。

## Global Constraints

- 只改本任务 `writeScopes`；不提交、不打包、不推送、不委派、不网络/装包/改系统；不读写 `examples/model.json`、用户模型/伴随件/图库、个人技能、`dist/`；不启动 VariAI.exe、浏览器、服务、GUI；不查杀进程/PID/端口探测；不传 `sandbox_permissions`。子代理只跑自写定向单测，不跑 `discover`/全量；单测只用自写合成数据、独立临时目录与独立 `LOCALAPPDATA`/`VARI_AI_LIBRARY_DIR`；真实浏览器/编译/打包验收只在 lead 的隔离临时目录，**永不启动 VariAI.exe**。
- 数据/作用域/升级契约以 Spec 为准：模型 `version` 仍 2；`embedded` 仅非根层直接声明、本层无写者且被消费（含嵌套读取）的局部变量上，可选字符串（原输入 key），其余省略；单层 key 唯一、作用域隔离、同名不捕获；`dtype`/`shape` 是当前值（省略 `shape` 走原生）；不存张量数值、不加引擎；仅从本层对外 `inputs` 排除；普通 PUT 的 `VARIABLE_KEYS` 与绑定锁不放宽。
- 错误 `{path,code,message}` 且整批原子（失败不改候选、live、索引、库）；应用只认预览 token，基线变化即冲突；写回只经 preview→apply；CLI 不直接写模型/图库/索引。
- 桌面：默认主界面仅 `VariAI.Window.exe`；不启线程服务/端口/Tk 主窗/外部浏览器，旧 `serve` 只显式命令行。`run_gui_action` 懒导入 `desktop.native_window.run_native(initial_model, resource_root)`。宿主由 Python 绝对路径无 shell Popen 启动，参数 `--assets <static 实际绝对路径> --profile <用户独立缓存绝对路径>`；父子 UTF-8 无 BOM JSON lines；Python 单线程读请求→回复→再处理文件菜单队列，不让 UI 线程等；不按 PID 操作，EOF 正常退出并释锁。

## Review Focus

1. **同名/嵌套**：父图同名 `W` 不被俘获、内部读者读局部；嵌套子图读取本层内嵌变量；非法标记统一 `code=embedded`（`test_embedded_graph`、`test_embedded_publish`）。
2. **原子/陈旧**：混入坏 dtype/shape 或未知 key 整批不写；旧 token、换 `instanceId`/改 body 重放 → 409/exit 3，live/索引/库逐字节不变（`test_embedded_expand`、`test_embedded_service`、`test_embedded_library_flow`）。
3. **升级覆盖**：当前值=旧库默认→未覆盖、跟新默认；≠旧默认→保留；有覆盖项被删或不兼容→带路径显式失败，不静默重置（`test_embedded_expand`）。
4. **桌面会话/锁**：未保存切换取消/失败保留原图/原锁/注册表基线；关窗→宿主关管道→Python 读 EOF 释锁；菜单动作在回复之后；缺宿主/运行时明报错，不静默回退浏览器（`test_native_window`、`test_window_launch`）。
5. **宿主隔离/打包**：只认 `https://variai.invalid`，Worker 与静态资源同源；不使用文件夹映射，统一 `WebResourceRequested` 全同源拦截——`/`、`/index.html`（注入现有 bridge 文件菜单）与 `/api/*` 走内存管道，`.mjs`/`.css` 等由宿主安全读文件并给正确 MIME、未知路径 404；拒外域导航/下载/弹窗/跨域；无监听；`Window.exe`＋签名 SDK DLL＋license 进包，源码树无编译物（`test_window_host`、`test_local_transport`、`test_build_window`）。

## 阶段一：内嵌变量 + 离线 Agent（交付：Spec 全流程与离线 CLI）

| 序 | 任务（owner） | 交付接口 → 写范围 / 定向测试 |
| --- | --- | --- |
| 1 | 语义 `task-222`（ev-graph） | `Document.load/dump` 存 `embedded`；仅本层无写者且被消费的局部声明合法；边界 `inputs` 排除、内部读者/推断/输出照旧；非法 `code=embedded` → `document.py graph.py variable.py`；`tests/test_embedded_graph.py` |
| 2 | 发布 `task-221`（ev-publish） | `sp.build_snapshot(doc, path, name, *, embedded_inputs=())` 返回原字段＋`embeddedVariables:{W:{dtype,shape?}}`；按原 candidate.key 写 `embedded` 并从 `inputs`/`uses` 移除；`_as_document` 复存；store 校验/摘要；publish preview/apply 收 `embeddedInputs`，预览返回 `embeddedVariables`，已内嵌项不进 `ports`/`portMap` → `subgraph_ports.py subgraph_store.py`；`tests/test_embedded_publish.py` |
| 3 | 实例 `task-220`（ev-instance） | `embedded.embedded_variables(node)`；`embedded.apply_embedded_values(node, values, defaults)` 原地只改候选、先验后写；`embeddedValues` 值对象整体替换 dtype/shape、`null` 回库默认、缺键不动；`sx.plan_insert(..., embedded_values=None)`；`sx.plan_upgrade` 保留真实覆盖；计划带 `embeddedVariables` → `embedded.py subgraph_expand.py`；`tests/test_embedded_expand.py` |
| 4 | 服务 `task-219`（ev-service） | `subgraph_service.embedded_preview(state, body)` / `embedded(state, body)`；路由 `/api/subgraphs/embedded/preview`、`/api/subgraphs/embedded`；body `{path,name,instanceId,embeddedValues}`，应用另带 `expected`；preview 含 `canApply/errors/token/embeddedVariables/shapes/scope_shapes`；insert/publish 透传；库版本含 `embeddedVariables`；apply 只改本实例并刷新 state/索引摘要；普通 PUT 仍 `binding-locked` → `subgraph_service.py server.py subgraph_index.py embedded_service.py`；`tests/test_embedded_service.py`、`tests/test_app_subgraphs.py` |
| 5 | 界面/兼容 `task-218`、`task-206`（ev-ui / ev-compat） | 发布输入行“内嵌”勾选（重预览保留完整候选）；插入弹窗 dtype/shape；实例面板改/恢复（450ms 防抖、旧 token 作废、不整图重绘、错误带 `path`）；copy/detach 保留标记与当前值；解除一层时被标声明升为父层普通变量须去直属 `embedded` 并保留 dtype/shape/description（嵌套不动），不能无损则拒绝 → `app.mjs embedded-variables.mjs index.html style.css subgraph-release.mjs clipboard.mjs doc.mjs`；`tests/js/embedded-variables.test.mjs`、`embedded-copy.test.mjs`、`doc.test.mjs`、`layout.test.mjs`、`subgraph-release.test.mjs`、`tests/test_app_static.py` |
| 6 | Agent `task-217`、`task-208`、`task-215`（ev-cli / ev-qa-native / ev-skill） | `$py desktop/launcher.py library <cmd>` → `desktop/library_cli.py`（stdout 单个 JSON，离线无服务）：`list`、`show`、`inspect`，以及 `publish`/`insert`/`embedded`/`upgrade` 的 `preview`/`apply`；`--embedded-inputs`、`--embedded-values`/`--values`、`--instance-id`、`--token-file\|--token`、`--stopped`；退出码 0/1/2/3；技能按真实 flags 校准、不直写 `.subgraphs.json`/模型/库、不自动安装 → `desktop/launcher.py library_cli.py`、`.agents/skills/variai-edit`；`tests/test_library_cli.py`、`tests/test_embedded_library_flow.py`、`tests/test_skill_embedded.py` |
| 7 | 交互验收 `task-209`＋lead | 外部临时目录 headless Edge：发布勾 W,b → 两实例 → 改/清/冲突/恢复 → 保存重开 → 切换；只用合成小图与独立库；lead 运行并留证 |

CLI 速查（以 `--help` 为准；结构化项 JSON 或 `@FILE`）：`list --library DIR`；`show --library DIR --module-id ID [--version N]`；`inspect --model P --library DIR`；`publish preview|apply … --path A.B --name N --module-name NAME [--category C] [--module-id ID] [--embedded-inputs W,b|JSON] [--ports JSON] [--port-map JSON]`；`insert preview|apply … --module-id ID [--version N] [--bindings JSON] [--params JSON] [--description S] [--embedded-values JSON]`；`embedded preview|apply … --instance-id ID --values JSON`；`upgrade preview|apply … --version N [--bindings JSON]`；`--path` 空或省略＝根，`apply` 另带 `--stopped` 与 `--token-file FILE|--token JSON`。

- [ ] 各 owner 先写本任务失败断言（unittest / `node --test`），只跑该文件见红再实现到绿；只改写范围。5、6 可按契约立即并行开工（接口未落地时局部 mock，不等待、不动对方文件）；1→2→3→4 依次落地，每层跑定向＋旧回归；4 定稿后 5、6、7 真实对接，mock 不算完成。
- [ ] 集成用合成 `Y=XW+b`：发布 W,b（原图不变、只暴露 X、不串父图同名变量）→ 两实例分别覆盖 → 混坏值整批不写 → `null` 恢复 → 保存重开 → 升级保留真实覆盖、未覆盖跟新默认、冲突阻止 → copy/detach/缺库/索引缺失；lead 跑 [A][B][D] 与 ev-flow；全绿后 lead 决定本地提交。

## 阶段二：原生 WebView2 桌面窗口（交付：无服务的原生主界面与可打包资源）

| 序 | 任务 | 交付接口/行为 → 定向测试 |
| --- | --- | --- |
| 1 | 传输 `task-214` | `desktop/local_transport.py`：`LocalTransport(state, dispatch)`、`.request(message:dict)->dict`；收 `{id>0,method:"GET\|PUT\|POST",path:"/api/model"或含 query 相对路径,headers:{…},body:UTF8 文本}`，回 `{id,status,headers:{…},body:UTF8 文本}`；内存流复用原 `_Handler`/`bridge.attach_desktop` 语义（状态码、中文、导入上限、布局保存标记）；仅白名单 method/path、拒绝任意本地路径；只认 Host=`variai.invalid`、Origin 缺省或 `https://variai.invalid`，写/动作仍验 `X-VariAI-Request: 1`，不为伪请求发明凭证；无 socket/监听/线程服务 → `tests/test_local_transport.py` |
| 2 | 会话 `task-213` | `desktop/native_window.py`：`run_native(initial_model, resource_root)`；复用 gui 的 `acquire_path_lock`、Welcome/导入、`restore_baseline_registries`、文件对话框；无 Tk 主窗（必要时隐藏 root 只做对话框）、无 server 线程；绝对路径无 shell Popen `[exe,"--assets",static_abs,"--profile",cache_abs]`；UTF-8 无 BOM JSON lines；单线程：读请求→`LocalTransport.request`→回写→排空菜单队列；发 `{event:"reload",title}`/`{event:"title",title}`/`{event:"close"}`；EOF 释锁退出；`doc/new/open/import/manage/visual/ai` 走原回调；切换前未保存确认，取消/失败保原图/锁/注册；帮助仅显式点击、不开外部浏览器；不用 PID → `tests/test_native_window.py` |
| 3 | 宿主 `task-212` | `desktop/webview/Window.cs`＋`Window.manifest`；C# .NET Framework 4.6.2+ x64 WinForms WebView2；`--assets`/`--profile`；不使用 `SetVirtualHostNameToFolderMapping`（离屏实测该文件夹映射会抢走 `WebResourceRequested` 并返回 `ERR_ACCESS_DENIED`）；统一用一个 `WebResourceRequested` 对 `https://variai.invalid` 做全同源拦截：`/`、`/index.html`（注入与 `bridge.py` 一致的现有文件菜单）与 `/api/*` 走父子内存 JSON-lines 管道，`.mjs`、`.css` 等静态资源由宿主从安全 assets 目录读取并返回正确 MIME、未知路径 404，Worker 与静态资源均同源经此返回；拒外域导航/下载/弹窗/跨域；启动自动 GET `https://variai.invalid/`；stdin/stdout UTF-8 无 BOM JSON lines；用户关窗自行确认后关管道，EOF 正常自退；Python 请求不阻塞 UI 线程 → `tests/test_window_host.py` |
| 4 | 入口 `task-210` | `desktop/launcher.py run_gui_action` 懒导入 `desktop.native_window.run_native(initial_model, resource_root)`；无服务线程/端口/Tk 主窗/外部浏览器；缺宿主/运行时报中文错误、不静默回退浏览器；`check`/`library`/`serve` 保留，旧 `serve` 只显式；`desktop/gui.py` 旧启动链默认禁用，仅复用文件/锁辅助 → `tests/test_window_launch.py`（冲突旧断言经 lead 同意只改冲突处） |
| 5 | 构建 `task-211` | `desktop/build_window.py`：显式 `VARIAI_WEBVIEW2_SDK`→本机 csc，隔离临时目录编 `Window.cs`（winexe、x64、4.6.2+ manifest），不下载；只在隔离 stage 的 `resource_root/desktop/webview/` 放 `VariAI.Window.exe`、签名 SDK DLL（Core/WinForms/Loader）、license；`build_portable_dir.py`/`build_release.py` 纳入该目录与 hidden imports `desktop.library_cli`/`desktop.native_window`/`desktop.local_transport`；源码树只留 `.cs`/`.manifest`；不实际打包 → `tests/test_build_window.py`、`tests/test_portable_dir.py`、`tests/test_portable_build.py` |

- [ ] 1–3 立即并行：各先写红测（1/2 假流/fake runner，3 静态读 C# 源码），不启真实窗口、子进程或 EXE。1→2→4，3→5；2 只调 1 的 `.request`；静态断言 native 路径无 `serve_forever`/HTTP 监听/socket 监听/PID 操作；3 断言映射、拦截白名单、阻断项、argv、UTF-8 协议与 EOF。
- [ ] lead 在阶段一 UI 冻结后用真实 csc 在唯一临时目录仅编译（不运行）并组装临时 stage，跑 [C][E]。真实 WebView2 交互/Evergreen 运行时不在代理验证范围，列为残余风险。

## 验收清单（不启动 VariAI.exe；`$py` 均带 `PYTHONPATH=src`）

**A 源码与契约**
- [ ] `git diff --check`；改动仅在 writeScopes，无 `examples/`、用户路径、编译物；无 `version: 3`；无 `embedded` 的旧模型/库/索引加载→保存不新增字段、语义不变（不要求非规范模型文本逐字节）。
- [ ] `$py -m unittest tests.test_embedded_graph tests.test_embedded_publish tests.test_embedded_expand tests.test_embedded_service tests.test_library_cli tests.test_embedded_library_flow tests.test_skill_embedded tests.test_app_subgraphs tests.test_subgraph_ports tests.test_subgraph_expand tests.test_subgraph_store tests.test_subgraph_index -v` → 全绿。
- [ ] `node --test tests/js/embedded-variables.test.mjs tests/js/embedded-copy.test.mjs tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/clipboard.test.mjs tests/js/subgraph.test.mjs tests/js/subgraph-release.test.mjs` → 全绿；旧 `test_document test_shape test_solver test_app_static test_app_e2e_subgraphs` 无新失败；普通 PUT 仍 `binding-locked`。
- [ ] Review Focus 5 项各有断言且失败语义正确（`path`/`code`/HTTP/exit 码）；嵌套、同名、两实例隔离、缺库/索引缺失、copy/detach 有覆盖。

**B Agent（离线、无服务）**
- [ ] 隔离临时目录＋合成 `Y=XW+b`：`publish preview --embedded-inputs W,b` → `--token-file` 跨进程 `publish apply --stopped` → `list/show` 见 `embeddedVariables` 且 X 仍为端口 → `insert preview/apply --embedded-values '{"W":{"dtype":"float32","shape":[64,256]},"b":null}'` 两实例分别覆盖 → `inspect` 见绑定/当前值/shapes → `embedded preview/apply` 改与 `null` 恢复 → `upgrade preview/apply` 保留真实覆盖。
- [ ] stdout 恰一个 JSON；退出码 0 成功/1 业务拒绝/2 用法或未带 `--stopped`/token/3 陈旧或并发冲突；失败后模型/索引/库字节不变；无端口监听/服务子进程；`test_embedded_library_flow`、`test_library_cli` 绿；技能 flags 与 `--help` 一致且强调 preview→apply、不直写。

**C 桌面（无真实 EXE）**
- [ ] `$py -m unittest tests.test_local_transport tests.test_native_window tests.test_window_host tests.test_window_launch tests.test_build_window tests.test_portable_launcher tests.test_portable_dir tests.test_portable_build -v` → 全绿。
- [ ] 静态：`run_gui_action` 懒导入 `run_native`；native 路径无 `serve_forever`/监听 socket/线程服务/PID 查找；仅 `https://variai.invalid`；`Window.cs` 无文件夹映射、统一 `WebResourceRequested` 全同源拦截（文档与 `/api` 走管道、`.mjs`/`.css` 宿主安全读文件给 MIME、未知 404）、外域/下载/弹窗/跨域阻断、EOF 退出、`--assets/--profile`、UTF-8 无 BOM。
- [ ] 假流演练：回复先于菜单队列；未保存切换取消/失败后原 doc、锁、baseline 注册表恢复；EOF 释锁；缺 exe/运行时明确报错不回退浏览器。lead 临时目录 csc 真实编译（不运行）通过；**未实际开窗列残余风险，不宣称已验证**。

**D 性能**
- [ ] `node --test tests/js/routing-performance.test.mjs tests/js/route-settle.test.mjs tests/js/nudge-session.test.mjs tests/js/nudge-preview.test.mjs` 绿；既有 `SMALL_WORK_BUDGET=4_000_000` 等不破；`VARI_ROUTING_BENCH=1` 可选记录宽基准，不设新硬阈值。
- [ ] 连续键入内嵌字段 10 字符：停 450ms 后仅 1 次 `embedded/preview`，无 `GET /api/model` 整图重载、不重建整图 DOM、不重置表单（单测＋代码走查 `scheduleEmbeddedPreview`）。
- [ ] lead 用隔离 headless Edge＋合成中图（无样例）记录首屏/单次内嵌预览/应用耗时与 longtask：内嵌编辑期间无 >200ms 长任务、单次 `embedded/preview` 中位 <300ms；不达标记缺陷。

**E ZIP / 构建（隔离 stage，不运行 EXE）**
- [ ] `test_build_window`、`test_portable_dir`、`test_portable_build` 绿：缺 `VARIAI_WEBVIEW2_SDK`/签名 DLL/license/源码混入编译物均失败；`resource_root/desktop/webview/` 只由构建脚本在 stage 生成。
- [ ] lead 在唯一临时目录组装便携 ZIP（不写仓库 `dist/`）：`zipfile.testzip() is None`；`VariAI-Portable/_internal/desktop/webview/`（或对应 resource_root）含 `VariAI.Window.exe`、SDK Core/WinForms DLL、`WebView2Loader.dll`、license，SHA256 与 SDK/构建记录一致；`_internal/vari_ai/app/static/` 齐全；无 `.cs`/`.pdb`/`obj/`/csc 中间物；**只排除仓库顶层用户 `examples/`（含 `model.json`，禁止读写 / 打包），保留随包技能 `skills/variai-edit/`（`SKILL.md`、`references/library.md` 与 `examples/` 下三个示例 `branches.json`、`parameterized.json`、`parameterized.json.ops.json`）**；无用户路径；`VariAI.exe` 与 `Window.exe` 均 x64；`build_release.py` / `build_portable_dir.py` 数据白名单需含 `desktop/webview`、`skills/variai-edit` 与 hidden imports（`desktop.library_cli` / `desktop.native_window` / `desktop.local_transport`）。打包员只在独立新目录（隔离 stage / 分发目录，不覆盖仓库 `dist/` 旧产物）组装与分发，**不启动成品 EXE**；真实 WebView2 交互 / Evergreen 运行时不在代理验证范围，验收如需可另编独立测试宿主（与发布宿主 `VariAI.Window.exe` 分离的测试专用 host）做隔离编译与假流验证。

**完成定义：** [A]–[E] 命令与结果留证，owner 各自 complete；lead 记录未验证项（真实 WebView2 窗口、Evergreen 运行时、真实 EXE 启动）；不提交、不发布。
