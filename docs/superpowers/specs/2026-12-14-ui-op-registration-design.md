# 网页注册受限 Python 形状算子设计

2026-12-14。承接 [图编辑交互设计](2026-12-14-graph-flow-design.md) 与 [模块接口设计](2026-12-14-module-interface-design.md)；用户要在可视化页面里用 Python 方便注册算子，带教程、示例和预览，不只有命令行。实施清单见 [计划](../plans/2026-12-14-ui-op-registration.md)。

## 意图

在右栏「节点」用醒目入口打开可访问对话框：用受限 Python 形状函数预览并注册算子，注册后即时进入两个算子下拉与 `/api/ops`，可加载引用它的模型。定义单独保存在模型旁 `<model>.ops.json`，不改 v2 文档、不在模型里写 Python；不做通用 Python 解释器；完整 `Module` 继续只走启动前受信任 `--import`。

## 1. 受限形状函数子集（非通用 Python）

- 一个顶层命名 `def`：函数名即 op 名（`[A-Za-z][A-Za-z0-9_]{0,31}`、非关键字）；位置形参 1–8 个，无默认值/注解/`*args`/`**kwargs`，按顺序接收输入 shape 元组；函数体仅一条 `return`，返回一个扁平输出 shape 元组；无装饰器、类、import、循环、if/比较、函数或方法调用、属性、lambda、推导式、字符串、字典/列表、赋值、文件/子进程、`exec/eval`。
- 白名单 AST + 静态类型检查：仅参数 `Name`、扁平 `Tuple`、正整数字面量（`1..1_000_000`）、`Subscript`（整型下标或 `Slice`，切片边界可带负号，不支持步长）、两侧都是元组的 `+` 拼接；负整数只可作下标/切片边界。解析时即检查类型：参数为 shape 元组，切片结果仍为 shape 元组，整型下标结果为单维，`+` 只允许元组拼接，返回必须是 shape 元组（`x[1]+y[1]`、`x[0]+1`、`return 1` 在注册前即拒）；先 `ast.parse` 再按数据解释，绝不 compile/exec/eval 源码或动态导入；不引第三方依赖。
- 求值/输出错误带 1 起始行列：下标越界、标量/维度不能下标、输入参数个数不符、rank > 64 或输出维度非法均拒绝；输出经 `resolve_dim` 校验，项数 ≤ 64，输入 rank ≤ 64。`return x`、`x[:-1]`、`(x[1], x[0])`、`x + (1,)`、多输入 `x + y` 是正例，示例见 UI 与 README。
- 硬上限：源码 ≤ 4096 字符、≤ 120 行、AST ≤ 200 节点；名字 ≤ 32 字符；参数 1–8；元组/输出 ≤ 64 项。超限拒绝并给原因/行号。

## 2. 名称、注册与持久化

- 冲突：op 名与 `registered()` 中任何名字相同（内置 add/sub/mul/div/concat/split、`--import` 的完整 Module、已注册或文件中的形状算子）即拒绝（409 `op-exists`，指向 `def` 行列），不覆盖、不写盘、不改任何状态。
- 文件：`model_path.with_name(model_path.name + ".ops.json")`（`examples/model.json` → `examples/model.json.ops.json`），每个服务进程只服务一个模型、按模型独立不串项目；内容 `{"version":1,"ops":[{"name":"RowSum","source":"..."}]}`，UTF-8、按 name 排序、源码原样；模型 JSON 永不出现 Python。
- 时机：注册成功即原子写入（同目录临时文件 + 替换，失败清理临时文件），模型仍只在点「保存」时写模型文件；预览/取消/打开只读不写。失败（校验、冲突、写盘）无污染：登记表、`/api/ops`、ops 文件、文档、草稿、dirty、选中均不变。
- 启动：`--import` 之后、`Document.load` 之前加载并校验整个 ops 文件；先全量校验再登记（无部分登记）；缺失视为空；坏文件、子集违例、文件内重名、与 `--import`/内置冲突 → 启动失败（`DocumentError` 定位到 ops 路径与行列，CLI 退出 2），不加载模型。同进程重复加载同一模型同一来源的定义幂等；同名不同来源仍冲突。
- 形状算子模块无配置字段、1 个输出、输入数必须等于形参个数、inputs 顺序即参数顺序，port dtype 不约束；注册后 `/api/ops` 与模型加载（PUT 与重启）都认可它。

## 3. HTTP 接口与安全边界

- `POST /api/ops/preview`：JSON `{source, inputs:["B, N", ...]}`；输入按形参顺序，逗号分隔维度（空串为 `()`、整数或合法维度表达式），数量须等于参数个数；成功 200 `{ok:true,name,params,output:["B"]}`；失败 400 `{ok:false,errors:[{path,code,message,line?,column?}]}`（源码错误 `path` 为「第 N 行第 M 列」，输入错误指向「输入 N」）。纯预览：不写盘、不登记、不改文档。
- `POST /api/ops`：JSON `{source}`；成功 200 `{ok:true,op,ops:<catalog()>}`，ops 文件已落盘且已登记；源码错误 400、重名/保留名 409、写盘失败 500（`path` 为 ops 文件）、请求错误 400。两个接口都要求 `Content-Type: application/json` 与 `X-VariAI-Request: 1`；注册只校验语法/子集/静态类型/重名，不依赖具体输入形状，下标越界等由预览或节点推导时报错。
- 边界：只绑定回环；所有请求要求 `Host` 为回环主机（`localhost`/`127.0.0.1`/`::1` 可带端口），否则 403；写请求（PUT `/api/model`、POST `/api/model/save`）与 `/api/ops*` 若带 `Origin` 须等于 `http://` + `Host`，`Sec-Fetch-Site` 只允许 `same-origin`/`none`，否则 403 `forbidden`。新 op 端点只收 JSON、要求自定义头（跨站表单/简单请求带不了，跨域 fetch 被预检拦截），请求体 ≤ 16 KiB（超限在读取前回 413 `too-large` 并断开；旧模型 PUT 行为不变）。无 CORS 头、无鉴权/管理平台，不执行用户源码。

## 4. 网页入口与可访问对话框

- 入口：移除静态 `<details id="op-help">`，在「节点」组标题下、模块表单上方放整行醒目按钮 `#op-register-open`（`aria-haspopup="dialog"`、`aria-controls="op-dialog"`，文字「注册 Python 算子」，浅/深主题用现有 token 的 accent 淡底/描边；不新增顶栏主按钮，保存仍是顶栏唯一强调实心主按钮，对话框内「注册」沿用表单主按钮样式）。
- 对话框：`<dialog id="op-dialog" aria-labelledby="op-dialog-title" aria-describedby="op-dialog-lead">` 原生模态（焦点圈定、Esc、遮罩、关闭后焦点回入口）；含中文短教程（受限子集、非通用 Python、1–8 输入、行号错误）、一键示例（RowSum/Transpose/Keep/AddDim/JoinDims，填入源码与输入形状）、带标签的源码编辑器 `#op-source`、按顺序的用例输入 `#op-cases`（默认 1 行，可增删至 8；空=标量）、`#op-preview` 与 `aria-live` 结果 `#op-preview-result`（显示输出形状）、`#op-errors`（`role="alert"`，显示定位错误，点击聚焦编辑器并选中该行）、`#op-cancel`/`#op-close` 取消、`#op-submit` 注册；请求中禁用按钮并提示忙碌。
- 行为：编辑/示例/增删输入只改对话框本地状态；Esc/取消/关闭不发请求、不改图、草稿、dirty、选中或待保存编辑；预览只调 preview；注册成功后关闭对话框，用响应 `ops` 更新 `state.ops` 并 `renderOpPicker()` 刷新两个下拉（`#op-picker`、`#node-op`），保留原 `pendingOp`、文档、草稿与 dirty，`#op-status`（`role="status"`）提示已注册；失败保持对话框与输入，仅显示定位错误，原图与 ops 不变。新算子无配置字段，添加节点/草稿提升走现有流程；无需重启或刷新。

## 5. 验收口径

- 单元/契约：子集正反例、行列定位、名称/上限、ops 路径/格式/原子写/失败无污染/两模型隔离/启动顺序与重启；预览/注册/409/400/413/403/500；静态契约与 README；旧测试原样通过（仅更新过时的 `op-help`/`.op-help` 断言）。
- 真实链路（系统 Python、Node、浏览器 Edge/Playwright 临时脚本不入库）：页面注册 RowSum → 两下拉立即出现（不刷新）→ 添加节点并连线 → 推导 → 保存；重启服务刷新后 ops 文件先加载、节点照常推导；对话框打开/取消/预览/注册全程不丢原图、草稿、未保存编辑；重名与非法示例（import/调用/循环/越界/超限）被拒并有行号；第二个模型（独立进程）不出现第一个模型的算子；浅/深主题截图；`node --test tests/js/{doc,layout,paths,routing}.test.mjs` 与 `python -m unittest discover -s tests -v` 全绿。

## 非目标

- 不做任意 Python/第三方库执行、完整解释器、类/导入/循环/函数调用/文件访问；不提供网页注册完整 `Module`；不做算子编辑/删除/管理平台、鉴权、远程服务或跨项目共享；不改 v2 文档格式、`Document` 语义、现有 `--import`、模型保存与图编辑行为。
