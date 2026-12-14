# 网页 Python 算子注册 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在网页「节点」里用受限 Python 形状函数注册算子（教程、示例、预览、行号错误、立即进两个下拉与 `/api/ops`），定义原子保存到模型旁 `<model>.ops.json` 并在模型加载前生效，不改 v2 文档、不执行任意 Python。
**Architecture:** 新增 `shape_ops.py`（标准库 `ast` 白名单解析与数据解释、动态生成无配置字段的 `Module` 并登记）与 `app/op_store.py`（ops 文件读写、启动加载、预览/注册编排）；`app/server.py` 增加 `POST /api/ops/preview`、`POST /api/ops`、Host/同源校验与 16 KiB 请求体上限，`AppState` 在 `Document.load` 前加载 ops；前端把 `#op-help` 换成入口和原生 `<dialog>`，注册后只刷新算子目录、不重载文档。旧 `--import`、`Document`、图编辑与模型保存不变。
**Tech Stack:** Python 标准库（`ast`、`json`、`http.server`、`unittest`）、原生 HTML/CSS/ES modules（无构建、无 npm、无新依赖）、系统 Edge + Playwright 作一次性浏览器验收。
**Spec:** `docs/superpowers/specs/2026-12-14-ui-op-registration-design.md`

## Global Constraints

- 工作树 `<repo>`；不改 v2 文档/`Document`/`examples/model.json`，模型 JSON 永不写 Python；形状算子无配置字段（`catalog()` 的 `fields` 为 `[]`）。
- 仅 `ast.parse` + 白名单/静态类型检查 + 数据解释；禁止 `exec`/`eval`/`compile` 用户源码、动态导入、子进程、第三方依赖；源码错误带 1 起始行列，输入错误指向「输入 N」。
- 固定值：ops 路径 `model.with_name(model.name + ".ops.json")`；文件 `{"version":1,"ops":[{"name":...,"source":...}]}` 按 name 排序；`MAX_SOURCE_CHARS=4096`、`MAX_LINES=120`、`MAX_AST_NODES=200`、`MAX_PARAMS=8`、`MAX_OP_NAME=32`、`MAX_TUPLE_ITEMS=64`、`MAX_DIM_LITERAL=1_000_000`；名字 `^[A-Za-z][A-Za-z0-9_]{0,31}$`；请求体 `16*1024` 字节。
- 状态码与信封：源码/请求 400、重名（内置/`--import`/已登记/文件内）409、体过大 413、Host/Origin/`X-VariAI-Request`/`Sec-Fetch-Site` 不过 403、写盘失败 500；沿用 `{ok:false,errors:[{path,code,message,line?,column?}]}`。
- 旧测试原样通过（仅更新 `test_app_static.py` 的 `#op-help`/`.op-help` 断言；保留 `closest("input` 禁令与 HTML 不得含 `id=*port*`）；旧 173 Python + 47 JS 保持；保存仍是顶栏唯一强调实心主按钮，对话框「注册」沿用表单主按钮样式；Playwright 脚本不入库、不留服务；同进程一模型服务，ops 文件按模型隔离，同源重开幂等，同名不同来源启动报错。

## Review Focus

1. **启动顺序**：`--import` → ops 文件 → `Document.load`；重启/新进程后 `op:"RowSum"` 节点照常构造推导；坏/重名/冲突的 ops 文件使启动失败且不加载模型。
2. **失败无污染与不丢编辑**：取消/预览/失败注册/写盘失败不改登记表、`/api/ops`、文件、文档、草稿、dirty、选中；成功只刷新两下拉，不重载文档；模型仍只在保存时落盘。
3. **子集与错误定位**：import/类/循环/if/调用/属性/字符串/赋值/嵌套元组/非元组相加/越界/超限被拒并带行列；RowSum/Transpose/Keep/AddDim/JoinDims 与多输入通过；超限请求先 413 再断开。
4. **跨站与 Host**：非回环 Host、外来/`null` Origin、`Sec-Fetch-Site: cross-site`、缺 `X-VariAI-Request` 均 403；无 Origin 的旧 PUT/保存照常；回环同源浏览器请求正常。
5. **两模型不串与旧功能**：A 注册的算子不写进 B 的 ops 文件；独立进程启动 B 时不出现 A 的算子；浅/深主题、Esc/取消、旧图编辑/草稿/保存不回归。

---

### Task 1: 受限形状算子、ops 持久化、HTTP 接口与网页注册对话框（单任务整体交付）

**Files:**
- Create: `src/vari_ai/shape_ops.py`、`src/vari_ai/app/op_store.py`、`tests/test_shape_ops.py`
- Modify: `src/vari_ai/app/server.py`、`src/vari_ai/app/static/{index.html,app.mjs,style.css}`、`README.md`、`tests/{test_app_server.py,test_app_e2e.py,test_app_static.py}`

**Interfaces:**
- Consumes: `Module`/`registered()`、`catalog()`、`resolve_dim`、`Shape`/`ShapeError`/`WireError`/`DocumentError`、`AppState`/`_Handler`/`_read_body`/`_respond_json`/`_respond_failure`；前端 `state.ops`/`state.pendingOp`、`renderOpPicker()`、`fetchJson()`、`els`、`payloadErrors`。
- Produces `shape_ops.py`: `ShapeOp{name,params,source}`、`ShapeOpError{code,line,column,message}`（`syntax/unsupported/limit/name/arity/index/shape/input/op-exists`）、`parse_shape_op(source)->ShapeOp`、`parse_shape_input(text)->Shape`、`evaluate_shape_op(op, inputs)->Shape`、`install_shape_op(op)->type[Module]`、`installed_shape_ops()->Mapping[str, ShapeOp]`；上限常量见约束。
- Produces `op_store.py` / `server.py`: `OPS_VERSION=1`、`ops_path(model_path)->Path`、`load_ops(model_path)->dict[str, ShapeOp]`、`preview_op(source, inputs)->{"name","params","output"}`、`register_op(path, existing, source)->ShapeOp`；`AppState.ops`、`AppState.register_op(source)->ShapeOp`、`POST /api/ops/preview` 回 `{ok:true,name,params,output}`、`POST /api/ops` 回 `{ok:true,op,ops}`、`_MAX_OP_BODY=16*1024`。
- Produces DOM: `#op-register-open`、`#op-dialog`（`aria-labelledby="op-dialog-title"`、`aria-describedby="op-dialog-lead"`）、`#op-examples`、`#op-source`、`#op-cases`/`.op-case`/`#op-add-case`、`#op-preview`、`#op-preview-result`（`aria-live="polite"`）、`#op-errors`（`role="alert"`）、`#op-cancel`/`#op-close`、`#op-submit`、`#op-status`（`role="status"`）。

- [ ] **Step 1: 写解释器失败测试（红）** — `tests/test_shape_ops.py`：正例 RowSum `B,N→(B,)`、Transpose `(N,B)`、Keep、AddDim、JoinDims 多输入、负下标/切片/空元组；拒绝 import/class/for/if/调用/属性/lambda/字符串/赋值/`x[1]+y[1]`/`x[0]+1`/`return 1`/嵌套元组/元组内负数/步长切片/0 或 9 参数/坏名/超限；断言 `code`+`line`+`column`；求值错误（越界、标量下标、参数数不符、rank>64、非法输出维度）；`parse_shape_input` 正反例；静态断言无 `eval(`/`exec(`/`compile(`/`subprocess`/`importlib`。运行 `python -m unittest tests.test_shape_ops -v`，预期 FAIL。
- [ ] **Step 2: 写存储/API/静态/端到端失败测试（红）** — `test_app_server.py`：`ops_path`、启动前加载（含 `RowSum` 节点推导；缺文件 `unknown-op`）、坏文件/重名/与内置或 `--import` 冲突启动 `DocumentError`；预览 200/400 定位（静态类型错如 `x[0]+1` 注册前 400）；注册 200 后目录含新 op、文件规范无 `.tmp`、模型文本不变；重名/内置/`--import` 409；写盘失败 500 且登记表/文件/目录不变；非回环 Host、外来 Origin、`Sec-Fetch-Site: cross-site`、缺 `X-VariAI-Request` 403，错 Content-Type 400，>16 KiB 413 并断开；两模型文件隔离；同源重开幂等、不同源冲突。`test_app_e2e.py`：preview→register→PUT 建节点连线→save→新服务器加载推导，重名/非法源拒绝且模型与文件不变。`test_app_static.py`：入口/`<dialog>`/ARIA/示例/预览/错误/状态钩子、`app.mjs` 调 preview/register、成功后 `renderOpPicker` 且不 PUT `/api/model` 或 `adoptShapes`、取消/Esc 不写模型、README 教程/示例/路径/限制；更新旧 `#op-help` 断言。运行 `python -m unittest tests.test_app_server tests.test_app_e2e tests.test_app_static -v`，预期 FAIL。
- [ ] **Step 3: 实现 `shape_ops.py` 与 `op_store.py`** — 白名单 AST 解析 + 静态类型检查/数据解释（仅 `ast.parse`）；名字与 `registered()` 冲突报 `op-exists`；动态 `Module` 子类设 `name`/`__module__`/`__post_init__`（1 输出、输入数=参数数）/`infer`（`ShapeOpError`→`ShapeError`）；错误定位取节点 `lineno/col_offset+1`。`op_store.py`：原子写（同目录 `<ops>.tmp` 后替换、失败清理）、`load_ops` 先全量校验再安装（同源已装幂等）、`register_op` 校验→冲突→写盘→安装（安装失败恢复旧字节/删新文件，不改 `existing`）、`preview_op` 校验输入数并回 list。运行 `python -m unittest tests.test_shape_ops -v`，预期 PASS。
- [ ] **Step 4: 改 `server.py`** — `AppState.__init__` 先 `load_ops` 再 `Document.load`；`AppState.register_op` 委托 `register_op(ops_path(self.path), self.ops, source)` 并更新 `self.ops`；`_Handler` 全局校验回环 `Host`（含 `[::1]`），写请求校验 `Origin`/`Sec-Fetch-Site`；新 POST 路由校验 JSON/自定义头、`_read_body(limit=16*1024)` 超限先 413 再断开、`op-exists`→409 其余→400、`OSError`→500、成功回新 `catalog()`；`/api/model/save` 行为不变。运行 `python -m unittest tests.test_app_server tests.test_app_e2e -v`，预期 PASS。
- [ ] **Step 5: 实现前端（对话框 + 入口）** — `index.html` 节点组加醒目 `#op-register-open`（移除 `#op-help`），body 末加 `<dialog id="op-dialog">`（中文短教程、5 个示例按钮、编辑器、用例行、预览、错误、取消/注册）；`style.css` 用现有 token 做入口/模态/浅深主题/`:focus-visible`/错误与忙碌（保存仍是顶栏唯一强调实心主按钮，对话框「注册」沿用表单主按钮样式）；`app.mjs` 实现打开聚焦编辑器、示例填入源码与输入、用例行增删（1–8）、预览、注册（`Content-Type: application/json` + `X-VariAI-Request: 1`）、错误点击定位行、`cancel`/取消/关闭不发请求、成功以响应 `ops` 更新 `state.ops` + `renderOpPicker()` 并保留 `pendingOp`/文档/草稿/dirty/选中、`#op-status` 提示。运行 `python -m unittest tests.test_app_static tests.test_app_e2e -v`，预期 PASS。
- [ ] **Step 6: 更新 README 与全量回归** — 更新「本地网页」：入口/教程/示例、ops 路径与写入时机、受限子集与上限、回环/同源/16 KiB、`--import` 仍用于完整 `Module`；跑 `python -m unittest discover -s tests -v` 与 `node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/paths.test.mjs tests/js/routing.test.mjs`，预期全 PASS。
- [ ] **Step 7: 浏览器真实验收** — 复制 `examples/model.json` 到临时目录并以系统 Python 起服务；Playwright+Edge 脚本放 `%TEMP%`：入口/对话框可访问与 Esc/取消；示例 RowSum 预览 `["B"]`；注册后两个下拉即时出现（不刷新）；加节点连线推导；草稿/未保存编辑/选中不丢；重名与非法示例报行号且无写入；保存→重启→刷新后节点仍推导；第二模型（独立进程）不出现 RowSum；浅/深截图 `%TEMP%/variai-op-{light,dark}.png`；停服务。
- [ ] **Step 8: 提交** — `git add` 上述产品/测试/README 并提交 `feat: register restricted shape ops from the web editor`；确认 `git status` 干净、验收脚本未入库。
