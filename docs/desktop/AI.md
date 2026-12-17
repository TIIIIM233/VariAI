# VariAI AI 编辑说明书

> 本文件同时面向用户与 AI 助手：既可直接阅读，也可整份交给 AI，作为编辑 VariAI 模型 JSON 的操作规范。命令以 Windows x64 成品 `VariAI.exe` 为准；开发态用法见第 9 节。

## 1. 给 AI 的总提示词

把下面这段作为首要指令整份复制给 AI（也可直接把本文件提供给它）：

```text
你是 VariAI 模型编辑助手。规则：
1. 只处理用户明确提供的单个模型 .json 及其同目录伴随文件；未经同意，不要读取、上传或修改 examples、用户图库、%LOCALAPPDATA%\VariAI 下的其他数据或任何真实模型。
2. 修改前确认用户已在网页 Ctrl+S 保存并停止该模型的本地服务/管理窗口；不要在两个进程同时打开同一模型时写文件。
3. 先备份整个模型目录（主 .json 加同名 .ops.json、.subgraphs.json、.layout.json），再做最小范围修改；不整体重排、不手改推导形状、不添加未知字段、不提升 version。
4. 不要手写或盲写 .ops.json、.subgraphs.json、.layout.json 或版本绑定；这些由网页/服务管理。缺算子、缺索引或绑定问题时，建议用户用网页「打开模型」处理。
5. 改完用 VariAI.exe check "文件.json" 只读校验：stdout 是单个 UTF-8 JSON，ok 为 true 且退出码 0 才算通过；失败按 issues 的 path/message 小步修正。
6. 报告改了哪个文件、最小 diff、check 的 shapes 与退出码、是否有 warnings；不要编造未运行的命令或不存在的 API。
7. 模型只含变量名、dtype、符号形状与连线，不含张量数据；但名称、路径、算子源码仍可能敏感，未经同意不要上传真实模型或专有算子。
```

针对单个任务再补一句具体指令，例如：

```text
只把 Starter.json 里根节点 join 的 axis 从 1 改成 0，其他内容不动；改完用 VariAI.exe check 校验，并报告 y 的形状与退出码。
```

## 2. 快速开始与当前交付契约

### 2.1 双击直达，不先弹选择器

- 双击 `VariAI.exe`，或安装后的「开始菜单 / 桌面」快捷方式：不先弹文件选择器，最小化的「VariAI」管理窗口会直接开启原网页画布并打开默认模型。
- 无参数默认文件：`%LOCALAPPDATA%\VariAI\Projects\Welcome.json`。首次运行只在该文件不存在时，用内置 `Starter.json` 初始化一次；已存在绝不覆盖。初始化失败时，管理窗口给出安全的文件选择入口。
- 把一个已有模型 `.json` 直接拖到 `VariAI.exe` 或其快捷方式图标上：以原路径打开该模型，编辑后 Ctrl+S 就地保存到原文件。

### 2.2 网页「文件」菜单

网页左上角「文件」菜单包含：「打开模型…」「新建模型…」「体验示例…」「管理窗口」「人工编辑说明」「AI 编辑说明」。

- 「打开模型…」「新建模型…」「体验示例…」都会呼起本机系统文件管理器。
- 打开模型必须选择已存在的 `.json`；新建模型与体验示例只写入一个全新路径，拒绝覆盖已有文件。
- 「人工编辑说明」「AI 编辑说明」在网页内打开对应手册；「管理窗口」切回任务栏的 VariAI 管理窗口。

### 2.3 管理窗口、服务与不要双开

- 关闭浏览器标签页不等于退出程序：服务仍在运行，任务栏的「VariAI」管理窗口提供「打开画布」「停止服务」。
- 关闭管理窗口或停止服务前，若网页有未保存改动，请先回到网页 Ctrl+S；切换或关闭时程序也会提醒先保存。
- 同一时间不要用两个进程（两个 EXE 实例，或 EXE 与开发态服务）打开并写同一个模型文件，避免后保存者覆盖先保存者。

### 2.4 网页拖入 = 导入独立副本；拖到 EXE = 编辑原件

把 `.json` 直接拖进网页画布时，浏览器出于安全不提供原件的磁盘路径，因此不会、也无法直接改原件，而是一步打开一个独立副本（不再弹第二次选择器）：

- 仅接受单个 UTF-8 JSON 模型，大小上限 8 MiB。
- 网页明确提示：「导入独立副本，不含布局、自定义算子和版本绑定；要编辑原件请用文件→打开模型或拖到快捷方式」。
- 只经本地回环接口处理；成功后由管理窗口在 `%LOCALAPPDATA%\VariAI\Imports` 下生成自动命名的独立副本并打开，原文件保留不动；在网页 Ctrl+S 保存的是这个副本。
- 副本不携带布局、网页注册算子（`.ops.json`）与版本绑定（`.subgraphs.json`）。若模型无效、缺少伴随文件或缺少自定义算子，网页提示改用「打开模型」；导入不会覆盖或替换当前正在编辑的内容。
- 要就地编辑原件：用「文件→打开模型」，或把原件拖到 `VariAI.exe` / 快捷方式上。

### 2.5 命令行三件套

```powershell
.\VariAI.exe check "模型路径.json"                  # 只读校验，输出单份 JSON，退出码 0/非0
.\VariAI.exe serve "模型路径.json" --port 0      # 仅 127.0.0.1，首行打印 URL，不开浏览器，Ctrl+C 停
.\VariAI.exe self-test                              # 隔离临时目录自检资源与内置样例，无需桌面互动
```

- 安装版不在 PATH：在 EXE 所在目录用 `.\VariAI.exe`，或用完整路径 `& "$env:LOCALAPPDATA\Programs\VariAI\VariAI.exe"`（PowerShell 调用运算符 `&`）。
- `check` 只校验已存在的文件，不写文件、不访问用户图库；详见第 4 节。
- `serve` 仅绑定 `127.0.0.1` 回环地址，没有鉴权，不要暴露到网络；`--port 0` 由系统分配空闲端口，实际地址以首行打印的 URL 为准；Ctrl+C 停止。
- `self-test` 在隔离临时目录验证内置资源与样例，可用于自动验收，不需要桌面操作。

### 2.6 安装位置、ZIP 与数据目录

- 安装目标为当前用户目录 `%LOCALAPPDATA%\Programs\VariAI`，安装包创建开始菜单与桌面快捷方式；不覆盖 `.json` 文件关联。
- 升级或卸载不删除 `%LOCALAPPDATA%\VariAI` 下的数据，也不删除用户自选的模型文件。
- `VariAI.exe` 与全部手册在同一目录。免安装文件夹版 ZIP（`VariAI-Portable-x64.zip`）解压后顶层为 `VariAI-Portable/`，内含 `VariAI.exe`、运行时依赖目录 `_internal/`（onedir，需与 EXE 整体保留，勿只复制 `VariAI.exe`）、`Starter.json`、`AI编辑说明书.md`、`AI编辑说明书.html`、`人工可视化编辑说明书.html`、`快速开始.txt`、`第三方许可`；安装版为单文件 EXE，安装目录无 `_internal/`。
- 用户级组合模块图库（版本化子图）在 `%LOCALAPPDATA%\VariAI\subgraphs\library.json`；可用环境变量 `VARI_AI_LIBRARY_DIR` 覆盖。启动只计算路径，不读取也不创建图库。

## 3. 模型格式 v2、六算子与作用域

### 3.1 顶层结构

模型是 UTF-8 JSON，顶层固定：

```json
{
  "version": 2,
  "solve": false,
  "variables": { "x": {"dtype": "float32", "shape": ["B", "N"]}, "gain": {"dtype": "float32"}, "scaled": {"dtype": "float32"} },
  "modules":   { "scale": {"op": "mul", "inputs": ["x", "gain"], "outputs": ["scaled"]} }
}
```

- `version` 必须是整数 `2`；其他值报 `version`。
- `solve` 可选布尔，默认 false；为 true 时把“声明形状与推导形状不一致”的轴作为方程交给可选求解器（z3）。未安装求解器报 `solver-missing`；解不出或求解超时属于求解失败（如 `unsolved`），多解报 `ambiguous`；程序不会猜一个值。注意超时不是 `solver-missing`，后者只表示求解器不可用。
- 顶层未知字段报 `unknown-field`。

### 3.2 变量与形状

- `variables` 的名字只由键决定，变量体内不要写 `name`；`dtype` 必填，`shape` 可选。
- `shape` 是维度数组：字符串是符号维度（如 `"B"`、`"N"`、`"4 * B"`），整数是具体轴长；`[]` 表示标量（0 维）。
- 写了 `shape` 就是固定声明（pin）。推导结果与声明不一致时，默认报 `shape-conflict`；`solve:true` 时改为列方程求解。
- 维度支持整数、符号、括号与 `+ - * // %`，以及广播约束 `broadcast(...)`；推导只做符号运算，不写入具体数据尺寸。
- 落盘语义：图输入没有写入者，保存时写当前形状。一个从未指定形状的输入当前是标量 `()`，会存成 `"shape": []`；若它本应是张量，请在文档里显式写出形状。

### 3.3 六算子

`modules` 里每个节点要么是算子对象，要么是裸作用域对象（子图，见 3.4）。算子用稳定的 `op` 名，端口用变量名数组引用：

| op | 输入到输出 | 必需配置 | 形状规则要点 |
| --- | --- | --- | --- |
| `add` | 2 进 1 出 | 无 | 逐元素相加，尾轴广播，dtype 一致 |
| `sub` | 2 进 1 出 | 无 | 逐元素相减，广播同上 |
| `mul` | 2 进 1 出 | 无 | 逐元素相乘，广播同上 |
| `div` | 2 进 1 出 | 无 | 逐元素相除，广播同上 |
| `concat` | 至少 2 进 1 出 | `axis`（整数，省略时为 0） | 沿 `axis` 拼接，该轴长度相加；其他轴必须完全一致；不支持广播 |
| `split` | 1 进至少 1 出 | `axis` | 沿 `axis` 等分，每个输出该轴为输入轴长除以输出个数；不能整除报错；不支持广播 |

算子对象通用字段：`op`、`inputs`、`outputs`，加上该算子的配置字段（目前主要是 `concat`/`split` 的 `axis`）。未知配置字段报 `unknown-field`，缺必需字段报错；`op` 未登记报 `unknown-op`。`op`、`inputs`、`outputs` 是保留字段名，不能当配置字段。

输出变量的形状由推导写出；文档里的 `shape` 是声明/固定约束，不是推导结果缓存，不要把它当作可随意填写的计算结果。

### 3.4 作用域、私有名与子图

- 每个作用域有自己的 `variables` 与 `modules`。端口名先在当前作用域查，查不到再去外层作用域找。
- 嵌套作用域（子图）只保存自己的私有变量；跨边界的输入/输出变量属于拥有它的外层作用域。子图可以私有地重用外层同名变量（词法遮蔽），父图看不到子图的私有对象。
- 图的硬规则：同名变量必须是同一个对象；每个变量最多一个写入者；一个节点不能把同一变量同时当输入和输出；不允许环（`cycle`）；端口引用未定义变量报 `wire`。
- “先声明、后接线”：变量表里声明了但暂时没有任何端口引用的变量也会原样保存。
- 子图在 JSON 里就是一个没有 `op` 的裸作用域：`{"variables": {...}, "modules": {...}}`。
- 释放到上一级（仅普通未绑定子图）：只解除这一层壳，把直接下层模块、嵌套子图与私有变量移到上一级；嵌套子图保留、不递归摊平；对外连线不变。重名不覆盖，自动加 `_2`、`_3` 后缀，私有变量的内部引用同步改写；候选名若会被后代私有声明捕获也会跳过。内置示例里释放 `Block` 会得到模块 `scale_2`、私有变量 `b_3`，并保留嵌套的 `Inner`。绑定实例、锁定共享子图、内部含已绑定节点或子树内有草稿时不能释放。

### 3.5 版本化组合模块与伴随文件

普通子图可“保存为组合模块”进入本机用户级图库，跨模型复用；实例钉住发布版本，发布新版不会自动改已有实例，需逐实例预览差异、手工重绑并确认后才升级。AI 不要手写或改这些绑定与索引。

一个模型 `network.json` 在同目录可能有三类伴随文件（名字精确对应）：

| 文件 | 作用 | AI 注意 |
| --- | --- | --- |
| `network.json.ops.json` | 网页注册的受限 Python 形状算子定义（不写进模型 JSON） | 由网页/服务原子写入；不要手写；缺它且模型用到该算子会 `unknown-op`，用「打开模型」按提示处理 |
| `network.json.subgraphs.json` | 组合模块绑定索引：版本、模型摘要、实例/模块/版本/定义指纹、作用域路径、有序端口与绑定变量 | 不存绝对路径；不要手写或改绑定/指纹；损坏或摘要不匹配时整份忽略并提示，模型仍可打开；check 不校验其绑定有效性 |
| `network.layout.json` | 节点位置、连线线型与折点等独立布局（不是模型内容） | 由网页保存；损坏、版本或结构不匹配时忽略并回退自动布局；不要手改 |

用户级图库本体在 `%LOCALAPPDATA%\VariAI\subgraphs\library.json`，图库不携带、不复制、不执行任何 Python 源码；缺图库不等于缺算子。模型与匹配的索引一起整目录搬移仍钉版；只复制主 `.json` 则绑定按普通子图打开、网页注册算子与布局丢失。

## 4. 只读校验 check、serve 与 self-test

### 4.1 调用与输出

```powershell
.\VariAI.exe check "模型路径.json"
Write-Host "exit=$LASTEXITCODE"
```

- 只校验已存在的文件；文件不存在或不可读是用法/IO 错误，退出码非 0。
- stdout 是且仅是一份 UTF-8 JSON（不要在 stdout 打印额外文字）。至少包含：
  - `ok`：布尔，是否通过；
  - `shapes`：根作用域变量名到维度列表的映射，如 `{"y": ["4 * B", "N"]}`；只含根作用域、形状已知的变量，子图私有变量不在内；
  - `issues`：问题数组，每项只有 `path` 与 `message` 两个字段，不含 `code`（底层错误对象的 code 不通过 check 输出）；
  - `warnings`：字符串数组，非致命提示。
- 通过：`ok:true`、`issues:[]`、退出码 0。失败：`ok:false`、`issues` 非空、退出码非 0。

通过示例（内置 Starter 把 `join.axis` 改为 0 后实测）：

```json
{
  "ok": true,
  "shapes": {
    "x": ["B", "N"], "b": ["B", "N"], "gain": [],
    "scaled": ["B", "N"], "sout": ["B", "N"],
    "y": ["4 * B", "N"]
  },
  "issues": [],
  "warnings": []
}
```

失败示例（把 axis 改成越界的 9，实测后端 issue；退出码非 0）：

```json
{
  "ok": false,
  "shapes": {},
  "issues": [
    {"path": "modules.join", "message": "axis 9 超出形状 ('B', 'N') 的范围"}
  ],
  "warnings": []
}
```

底层错误对象可能带 `code`（`json`、`version`、`unknown-field`、`type`、`wire`、`cycle`、`shape`、`shape-conflict`、`unsolved`、`ambiguous`、`solver-missing`、`unknown-op` 等），但命令行 check 的 stdout 不输出 `code`，`issues` 每项只有 `path`、`message`；脚本判断请用 `ok`、退出码、`path`、`message`。

`warnings` 用于非致命提示。例如检测到模型旁存在 `network.json.subgraphs.json` 时，会谨慎说明 check 只校验模型文档、不验证版本绑定与定义指纹，绑定请在网页确认；这既不表示索引有效，也不伪报它已通过校验。具体文案以程序输出为准。

### 4.2 check 能验证什么

- JSON 语法、顶层 `version`/`solve` 与未知字段；
- 变量 `dtype`/`shape` 合法性与维度表达式；
- 算子名是否登记、配置字段是否已知或缺失、端口是否为变量名数组；
- 连线：未知变量、同名对象一致性、多写者、同节点自读写、环；
- 形状推导：广播、`concat`/`split` 的轴与兼容性、整除等；
- 声明形状与推导形状的冲突（未开 `solve` 时报 `shape-conflict`）。

### 4.3 check 不能验证什么（局限）

- 不执行任何张量数据，不验证数值结果，只做符号形状与结构校验；`ok:true` 不等于业务数值正确。
- 不验证 `network.json.subgraphs.json` 的绑定、`moduleId/version/definitionDigest`、端口重绑或图库内容；不访问用户图库。
- 不执行任意 Python；完整自定义 `Module` 算子需在启动服务时用 `--import 模块名` 先导入（成品 EXE 不动态导入模型或图库里的代码），否则报 `unknown-op`。模型旁 `network.json.ops.json` 的受限算子由网页/服务加载；check 聚焦模型文档本身，缺算子时以网页「打开模型」处理为准。
- 不读取或校验 `network.layout.json` 的布局。
- `shapes` 只覆盖根作用域；子图内部私有变量、未推导出形状的 rank-0 占位可能不出现。
- `solve:true` 依赖可选求解器；环境无求解器时会得到 `solver-missing`，不要把它当成模型结构通过。

### 4.4 serve 与 self-test

```powershell
.\VariAI.exe serve "模型路径.json" --port 0
```

- 仅绑定 `127.0.0.1`；首行打印可复制的 URL（如 `http://127.0.0.1:端口/`），不自动开浏览器；Ctrl+C 停止并释放端口。`--port 0` 让系统选空闲端口，实际端口以 URL 为准。
- 开发态网页服务等价于 `python -m vari_ai.app "模型.json" --port 8000`（需要自定义算子时再加 `--import 模块名`），默认监听 `127.0.0.1`。
- `.\VariAI.exe self-test` 在隔离临时目录验证内置资源与样例，不打开窗口、不碰用户模型，可用于自动验收。

## 5. 实操：把 Starter 的拼接轴从 1 改成 0

内置教学样例 `Starter.json`（与 EXE/ZIP 同目录，也用于首次初始化 Welcome）结构如下：根变量 `x`、`b` 为 `["B","N"]`，`gain` 为标量 `[]`，`scaled`/`y`/`sout` 只声明 dtype；根节点 `scale = mul(x, gain) → scaled`，`join = concat(x, b, scaled, sout) → y`，`axis=1`；子图 `Block` 有私有变量 `b`，其内 `scale = mul(x, x) → b`；`Block.Inner` 有私有 `b_2`（`["B","N"]`）与 `sum = add(b, scaled) → sout`。

```json
{
  "version": 2,
  "variables": {
    "x": {"dtype": "float32", "shape": ["B", "N"]},
    "b": {"dtype": "float32", "shape": ["B", "N"]},
    "gain": {"dtype": "float32", "shape": []},
    "scaled": {"dtype": "float32"},
    "y": {"dtype": "float32"},
    "sout": {"dtype": "float32"}
  },
  "modules": {
    "scale": {"op": "mul", "inputs": ["x", "gain"], "outputs": ["scaled"]},
    "join": {"op": "concat", "inputs": ["x", "b", "scaled", "sout"], "outputs": ["y"], "axis": 1},
    "Block": {
      "variables": {"b": {"dtype": "float32"}},
      "modules": {
        "scale": {"op": "mul", "inputs": ["x", "x"], "outputs": ["b"]},
        "Inner": {
          "variables": {"b_2": {"dtype": "float32", "shape": ["B", "N"]}},
          "modules": {
            "sum": {"op": "add", "inputs": ["b", "scaled"], "outputs": ["sout"]}
          }
        }
      }
    }
  }
}
```

任务只改根 `join` 的拼接轴：沿列（axis=1）改成沿行（axis=0）。最小差异：

```diff
       "join": {
         "op": "concat",
         "inputs": ["x", "b", "scaled", "sout"],
         "outputs": ["y"],
-        "axis": 1
+        "axis": 0
       }
```

整段复制到 PowerShell 即可直接运行：自动建唯一临时目录、从 EXE 同目录复制 Starter、只把根 `join.axis` 改为 0、以 UTF-8 无 BOM 保存、运行 check 并校验 `y`，原件不改动：

```powershell
$ErrorActionPreference = "Stop"
$exe = "$env:LOCALAPPDATA\Programs\VariAI\VariAI.exe"
if (-not (Test-Path $exe)) { $exe = ".\VariAI.exe" }
$starter = Join-Path (Split-Path $exe -Parent) "Starter.json"
if (-not (Test-Path $starter)) { throw "找不到 Starter.json（应与 VariAI.exe 同目录）：$starter" }

$work = Join-Path $env:TEMP ("variai-practice-" + [guid]::NewGuid().ToString("N").Substring(0,8))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$model = Join-Path $work "my-edit.json"
Copy-Item $starter $model

$json = Get-Content -Raw -Encoding UTF8 $model | ConvertFrom-Json
$join = $json.modules."join"
$join.axis = 0
$edited = $json | ConvertTo-Json -Depth 100
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($model, $edited, $utf8NoBom)

$stdout = & $exe check $model | Out-String
$code = $LASTEXITCODE
Write-Host "exe   : $exe"
Write-Host "model : $model"
Write-Host $stdout
Write-Host "exit  : $code"
$report = $stdout | ConvertFrom-Json
$y = @($report.shapes.y)
if ($code -ne 0 -or $report.ok -ne $true) { throw "check 未通过 (exit=$code)" }
if ($y.Count -ne 2 -or "$($y[0])" -ne "4 * B" -or "$($y[1])" -ne "N") { throw "y 形状不符预期：$($y -join ", ")" }
Write-Host "PASS: 临时副本 join.axis 已改为 0，y = [$($y -join ", ")]；原件 Starter.json 未改动。"
```

实测形状（同一 v2 后端、同一份 Starter）：

- 改前 `axis=1`：四个 `["B","N"]` 沿列拼接，`y = ["B", "4 * N"]`。
- 改后 `axis=0`：沿行拼接，`y = ["4 * B", "N"]`，`check` 退出码 0。

给 AI 的可复制提示词：

```text
请基于我提供的 Starter.json（或 my-edit.json）做最小修改：只把根作用域 modules.join 的 axis 从 1 改成 0，不得改动其他字段、变量、子图或伴随文件。改完用 VariAI.exe check 校验，报告完整 stdout JSON、退出码以及 y 的形状；如果有 issues，只按 path/message 做最小修正并重新校验。
```

## 6. 备份、小 diff、整目录交接与并发恢复

### 6.1 改前：停服务、保存、备份整目录

1. 在网页 Ctrl+S 保存，确认没有未保存改动；通过管理窗口「停止服务」或关闭管理窗口来停止该模型的本地服务。不要让两个进程同时打开同一模型。
2. 备份整个模型所在目录，或至少把主 `.json` 与三类同名伴随文件一起复制到带时间戳的副本：`network.json`、`network.json.ops.json`、`network.json.subgraphs.json`、`network.layout.json`。只复制主 `.json` 会丢网页算子、绑定与布局。
3. AI 与网页不要同时写同一个文件；外部编辑器或 AI 改完并通过 check 后，再在网页重新打开或刷新。服务运行时不要从外部覆盖文件，以免服务内存状态在下次保存时覆盖外部修改。

### 6.2 小范围 diff

- 一次只做必要修改（如一个 `axis`、一条连线、一个变量形状），不整体重排键顺序、不批量改格式、不手改推导出来的形状、不添加未知字段、不把 `version` 从 2 改走。
- 变量名、`op` 名、端口引用必须与现有作用域一致；新增或改名变量要在 `variables` 与端口 `inputs/outputs` 同步。
- 改完先运行 `.\VariAI.exe check`，通过后再交回网页；保留 diff 与备份，便于回滚。

### 6.3 整个目录交接

把模型交给另一个人或另一个 AI/机器时，把主模型与全部伴随文件放在同一目录一起打包交接，并说明哪个是主 `.json`：

- `network.json`：模型本体（数据，无张量数值）。
- `network.json.ops.json`：网页注册的受限算子；缺它会 `unknown-op`。
- `network.json.subgraphs.json`：组合模块绑定索引；缺它绑定按普通子图打开。
- `network.layout.json`：布局；缺它用自动排布。

用户级图库 `%LOCALAPPDATA%\VariAI\subgraphs\library.json` 不属于模型目录，不会随模型目录自动带走；缺图库时模型与钉版信息仍可打开，只是不能升级共享模块。不要要求 AI 或接收方手写索引、绑定或图库文件。

### 6.4 防并发覆盖与恢复

- 网页保存是原子写（同目录临时文件加替换），顺序是先写模型、后写索引。若提示“模型已保存，绑定未保存”，模型已落盘；在网页重试保存即可幂等补写索引，不要手工编辑 `.subgraphs.json`。
- 网页拖入的导入副本位于 `%LOCALAPPDATA%\VariAI\Imports`，与原件独立、不含伴随文件；在副本上 Ctrl+S 只保存副本。要改原件请用「文件→打开模型」或拖到 EXE/快捷方式。
- 恢复：用 6.1 的整目录备份覆盖还原；JSON 语法错误按 check 的 `path` 定位修复或还原备份；伴随文件损坏时网页会忽略并提示，模型本体通常仍可打开，再在网页重新保存、注册或绑定即可，不要伪造伴随文件。

## 7. 常见错误

| 现象 / code | 含义与处理 |
| --- | --- |
| `unknown-op` | 算子未登记；自定义整模块未 `--import`，或缺 `.ops.json`。用网页「打开模型」按提示导入或注册；启动服务可用 `--import 模块名`；不要手写伴随算子文件。 |
| `wire` / 未知变量 | 端口引用了当前或外层作用域不存在的变量，或同名不是同一对象、存在多写者、同节点自读写。核对 `inputs/outputs` 与 `variables` 的名字和作用域；一个变量只保留一个写入者。 |
| `cycle` | 图中存在环。断开回边，保持由输入到输出的有向无环连接。 |
| `shape` / axis | 轴越界、`concat` 非拼接轴不一致、`split` 不能整除等。用合法轴（0、1 或负轴），对齐其他维度，小步修改后重新 check。 |
| `shape-conflict` | 声明形状与推导不一致。修正声明或连线；确需把冲突当方程解时用 `solve:true`（需要可选求解器）。 |
| `version` | 不是 `version: 2`。不要手改版本号；旧版本需走对应迁移，不能直接改数字。 |
| `unknown-field` | 顶层、作用域、变量或算子出现未知键。删除或更正拼写；不要加 dataclass 字段之外的配置。 |
| `json` | 不是合法 JSON 或编码不对。用 UTF-8 保存；检查逗号、引号、括号；按 check 的 `path` 定位。 |
| `solver-missing` / `unsolved` / `ambiguous` | 求解器缺失、解不出或多解。安装可选求解器或去掉 `solve`；补充约束，不要让 AI 猜符号值。 |
| check 提示文件不存在 | check 只校验已有文件。先在网页新建或另存，或确认路径与中文、空格、引号；不要用 check 创建文件。 |
| serve 无法监听 / 非回环 | 端口被占用，或试图绑定非回环地址。用 `--port 0` 或换端口；只允许 127.0.0.1，不要暴露到网络。 |
| 控制台中文乱码 | 终端代码页不是 UTF-8。check 的 JSON 本身是 UTF-8；PowerShell 可执行 `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8` 或 `chcp 65001` 后再查看。 |
| 两个进程同开同一模型 | 后保存会覆盖先保存。停止多余服务或管理窗口，只保留一个进程；改前 Ctrl+S 并备份。 |
| 拖入网页后是副本且缺算子或绑定 | 导入副本不含布局、`.ops.json`、`.subgraphs.json`。要编辑原件用「文件→打开模型」或拖到快捷方式；副本仅用于独立查看或另存。

## 8. 隐私与不上传敏感数据

- 模型 JSON 只包含变量名、dtype、符号形状与连线，不包含张量数值或训练数据；但变量/模块命名、文件路径、`.ops.json` 算子源码、图库与绑定信息仍可能暴露业务或专有逻辑。
- 给 AI 的边界：只处理用户明确提供的单个模型与必要伴随文件；不要主动读取或上传 `examples`、其他模型、用户图库 `%LOCALAPPDATA%\VariAI`、`.ops.json` 源码，除非用户明确同意；优先用 `Starter.json` 这类合成样例复现问题。
- 上传或外发前，确认已脱敏（替换敏感名称、移除不愿分享的伴随文件），并整目录评估而不只是主 `.json`。整份说明书可以提供给 AI，但具体模型数据的提供范围由用户决定。

## 9. 开发态、成品与构建产物

- 开发态：仓库根目录，`$env:PYTHONPATH="src"`，入口 `python -m desktop.launcher check|serve|self-test ...`；仅网页服务可用 `python -m vari_ai.app "模型.json"`。资源根在开发态为仓库根，包含 `desktop/Starter.json`、`docs/desktop/visual.html`、`docs/desktop/ai.html`；`ai.html` 未生成时回退到本文件 `docs/desktop/AI.md`。
- 成品：Windows x64 单文件 `VariAI.exe`（PyInstaller onefile，console 模式 `--hide-console hide-early`），运行时资源根为 `_MEIPASS`，内置 Starter 与手册，不依赖外置文件即可运行。安装版 MSI 内为该 onefile 单文件 EXE；免安装文件夹版（`VariAI-Portable-x64.zip`）为 PyInstaller `--onedir` 产物，`VariAI.exe` 与同目录 `_internal/` 一起分发，运行时直接从 `_internal/` 加载、不像 onefile 那样解压到临时 TEMP，因此不能只复制 `VariAI.exe`。
- 本文件 `docs/desktop/AI.md` 是 AI 编辑说明书的唯一 Markdown 源；构建用通用 Markdown（表格、fenced code）生成离线 `ai.html`，并在 ZIP/安装目录中以 `AI编辑说明书.md`、`AI编辑说明书.html` 交付；不要手改生成的 HTML。人工可视化手册源为 `docs/desktop/visual.html`，成品为 `人工可视化编辑说明书.html`。
- 解压后的发布文件夹与安装目录 `%LOCALAPPDATA%\Programs\VariAI` 中，`VariAI.exe` 与全部手册、`Starter.json`、`快速开始.txt`、`第三方许可` 同目录；用户数据与自选模型在 `%LOCALAPPDATA%\VariAI`，升级或卸载不删除。