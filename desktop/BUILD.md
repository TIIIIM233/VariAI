# VariAI 单文件 EXE 与用户 ZIP 构建说明

本目录的 `build_release.py` 是可复用的本地打包工具：在隔离的 Windows x64 构建 venv 中调用
PyInstaller onefile 生成 `VariAI.exe`，离线生成两份独立 HTML 手册，收集白名单资源与第三方许可，
组装出供安装包组直接消费的完整 `dist/VariAI/` 目录，以及用户 ZIP `dist/VariAI-windows-x64.zip`
（ZIP 内部固定一层 `VariAI/`）。本工具不制作安装包、不把安装包嵌入 EXE；安装包由独立任务基于
`dist/VariAI/` 目录制作（按用户安装到 `%LOCALAPPDATA%\Programs\VariAI`）。

## 1. 固定版本（已在干净 venv 复验）

| 组件 | 版本 |
| --- | --- |
| 操作系统 / Python | Windows x64，Python 3.14.4（python.org，含 Tk/Tcl 8.6） |
| PyInstaller | 6.22.3 |
| Markdown（Python-Markdown） | 3.11.4 |
| z3-solver | 5.5.0.0（可选求解器，含 z3 dll） |
| pyinstaller-hooks-contrib | 2026.11（传递依赖） |
| altgraph / pefile / pywin32-ctypes | 0.17.5 / 2024.8.26 / 0.2.3 |
| packaging / setuptools | 26.4 / 84.2.1（传递依赖） |

干净构建 venv（Windows x64，Python 3.14.4）。下文统一用 PowerShell 变量 $env:TEMP/VariAI-Build/venv 表示本机临时 venv，路径随当前用户变化，不写死任何用户目录；固定版本见上表。

```
$env:TEMP/VariAI-Build/venv/Scripts/python.exe
```

## 2. 干净环境复现

如需新建等价 venv（不更改系统 Python、代理或仓库配置）：

```powershell
python -m venv "$env:TEMP/VariAI-Build/venv"   # 若 python 不是 3.14，可改用 py -3.14
$py = "$env:TEMP/VariAI-Build/venv/Scripts/python.exe"
& $py -m pip install --no-input --disable-pip-version-check --only-binary=:all: `
    -r desktop/requirements-build.txt
```

构建过程不使用 UPX、不请求提权、不联网更新；PyInstaller、Markdown、z3-solver 与全部许可均来自
预装 venv 与仓库内固定文件。

## 3. 运行构建

在 worktree 根目录（本文件位于 `desktop/`）：

```powershell
$py = "$env:TEMP/VariAI-Build/venv/Scripts/python.exe"
& $py desktop/build_release.py
```

参数（均可选）：

- `--python <exe>`：目标构建解释器，默认当前 `sys.executable`；用干净 venv 运行时即其自身。
- `--repo-root <dir>`：仓库/worktree 根，默认按 `desktop/build_release.py` 上两级自动定位。
- `--dist-dir <dir>`：最终产物目录，默认 `<root>/dist`。
- `--build-dir <dir>`：临时构建缓存，默认 `<root>/build`（`build/`、`dist/` 已在 `.gitignore`）。
- `--name VariAI`：EXE 与产物名。
- `--keep-temp`：保留 `build/variai-build-*` 临时目录以便排查（默认成功后清理）。

真实 EXE/ZIP 由打包依赖任务在 `desktop/launcher.py`、`desktop/gui.py`、`desktop/bridge.py`、
`desktop/Starter.json`、`docs/desktop/AI.md`、`docs/desktop/visual.html` 等并行产物齐备后执行；
本任务不直接构建真实成品。

## 4. 构建流程与 PyInstaller 参数

工具依次执行：

1. **preflight 与防覆盖**：校验仓库结构与必需源文件；若 `dist/VariAI/` 或
   `dist/VariAI-windows-x64.zip` 已存在则直接报错拒绝覆盖（请先移动/删除旧产物，或换 `--dist-dir`）。
2. **环境探测**：在目标解释器运行只读探测，确认 PyInstaller/Markdown 可用，探测 z3/tkinter、版本与
   许可证文件位置；z3 缺失仅警告（求解器可选）。
3. **离线 HTML**：用 Python-Markdown（`tables`、`fenced_code`、`toc`、`sane_lists`）把
   `docs/desktop/AI.md` 渲染为带内嵌中文样式的独立 `ai.html`；把 `docs/desktop/visual.html` 中
   `images/*.png` 内联为 `data:` URI 生成 `visual.html`；校验无外部脚本/样式/图片依赖（普通外链
   超链接允许）。图标由脚本纯标准库在临时目录生成多尺寸 ICO，不联网、不向仓库添加二进制资源。
4. **PyInstaller onefile**（临时 `--distpath/--workpath/--specpath`，`--noconfirm` 只作用于临时目录）：
   `--onefile --console --hide-console hide-early --noupx --name VariAI`，`--paths <root>` 与
   `--paths <root>/src`，入口 `desktop/launcher.py`；`--hidden-import tkinter desktop.gui
   desktop.bridge`；z3 可用时 `--collect-all z3`（含 dll）；`--icon` 为临时生成的 ICO。
   数据白名单 `--add-data`（Windows 分隔符 `;`）：`desktop/Starter.json→desktop`、
   生成的 `ai.html`/`visual.html→docs/desktop`、`src/vari_ai/app/static→vari_ai/app/static`。
   绝不添加仓库顶层用户 `examples/`（含 `model.json`）、`tests/`、用户模型、`.git` 或任何用户数据；但随包技能 `skills/variai-edit/`（`SKILL.md`、`references/library.md` 与 `examples/` 下三个示例）属于要保留的技能资源，按第 10 节纳入，不在排除之列。
5. **暂存与许可**：在临时 `stage/VariAI/` 按白名单组装 ZIP 根目录内容，收集第三方许可到
   `第三方许可/` 并生成 `许可说明.txt` 索引；ZIP 内部统一一层 `VariAI/`。
6. **原子提升**：校验 ZIP 布局与无 `examples` 后，才把临时目录移动为 `dist/VariAI/`、把 ZIP 移动为
   `dist/VariAI-windows-x64.zip`；任一步失败都不向 `dist/` 留下半成品。

## 5. 产物布局

`dist/VariAI/`（与 ZIP 内 `VariAI/` 一致，安装包组直接使用；本轮未变。便携 onedir 版另含 `VariAI.CLI.exe`，布局见第 9 节）：

```
VariAI/
  VariAI.exe
  Starter.json
  AI编辑说明书.md
  AI编辑说明书.html
  人工可视化编辑说明书.html
  快速开始.txt
  第三方许可/
    许可说明.txt
    Python-LICENSE.txt
    Tk-license.terms
    Z3-LICENSE.txt
    PyInstaller-COPYING.txt
    Markdown-LICENSE.md
    …（构建环境实际可获得的其他依赖许可）
```

EXE 运行时资源根：开发态为仓库根，冻结后为 PyInstaller `_MEIPASS`，内含
`desktop/Starter.json`、`docs/desktop/visual.html`、`docs/desktop/ai.html`（开发态缺 ai.html 时
由 launcher 回退 `docs/desktop/AI.md`）。ZIP 与安装目录中的手册为外置可读副本，EXE 自身不依赖外置文件。

## 6. 第三方许可

- Z3 / z3-solver：MIT，Copyright (c) Microsoft Corporation；wheel 无独立许可文件，已把官方原文
  固定为仓库内 `desktop/Z3-LICENSE.txt` 并打入 `第三方许可/Z3-LICENSE.txt`（不仅依赖 METADATA）。
- PyInstaller：GPLv2-or-later 并附引导程序特殊例外（允许分发所生成的可执行文件），见
  `PyInstaller-COPYING.txt`；Python（PSF）见 `Python-LICENSE.txt`；Tcl/Tk 见 `Tk-license.terms`；
  Markdown（BSD-3-Clause，仅构建期）见 `Markdown-LICENSE.md`。其余传递依赖许可以构建 venv 中
  `*.dist-info/licenses/` 实际文件为准，由探测脚本递归发现并复制；缺失项在 `许可说明.txt` 记录，不伪造原文。

## 7. 定向测试

测试只用隔离临时目录与注入的 FakeRunner（替代外部 Python/PyInstaller 进程），不运行真实 PyInstaller、
不构建真实成品、不接触仓库 `examples/model.json`：

```powershell
& $py tests/test_portable_build.py
# 或：python -m unittest tests.test_portable_build（若 tests 在 PYTHONPATH）
```

覆盖：PyInstaller argv 白名单与 `--hide-console`、Markdown 离线渲染、图片 data URI 内联与越界拒绝、
ICO 生成、完整成功流水线（dist 目录 + ZIP 布局/无 examples/许可）、拒绝覆盖既有成品、构建失败不留
假成品、缺源文件 preflight、EXE 缺失判失败。

## 8. 故障排查

- **缺少 PyInstaller / Markdown**：确认用的是干净构建 venv（`--python` 指向其 `Scripts/python.exe`），
  并按第 2 节安装 `requirements-build.txt`。
- **缺少源文件 preflight**：`desktop/launcher.py`、`desktop/gui.py`、`desktop/bridge.py`、
  `desktop/Starter.json`、`docs/desktop/AI.md`、`docs/desktop/visual.html`、`src/vari_ai/app/static`
  由对应任务/仓库提供；齐备后再构建。
- **z3 警告**：z3 为可选求解器；未安装时 EXE 仍构建，只是不 `--collect-all z3`。
- **图标失败**：不阻断构建，会警告并以无图标继续；图标为脚本纯标准库生成，无需联网或外部工具。
- **既有成品拒绝覆盖**：移动/删除 `dist/VariAI/` 与 `dist/VariAI-windows-x64.zip`，或传新的 `--dist-dir`。
- **需要保留现场**：加 `--keep-temp`，临时目录在 `build/variai-build-*`。

## 9. onedir 免安装文件夹版（VariAI-Portable）

单文件 onefile 在“EXE 位于 D: 盘、系统 TEMP 位于 C: 盘”等跨盘场景下，引导器可能在 Python
运行前报 `Could not create temporary directory`（onefile 需把 `_MEI` 解压到临时目录）。onedir
文件夹版直接从 EXE 同目录的 `_internal/` 加载，不做运行时临时解压，可规避该问题。

复用同一套白名单资源、离线 HTML、图标、第三方许可与 PyInstaller 参数（仅 `--onefile` 改为
`--onedir`，同样 `--noupx`、不联网、不提权），由独立小工具 `desktop/build_portable_dir.py` 编排；
默认单文件流程与产物严格不变。本轮便携版把入口拆成两个：

- `VariAI.exe`（根，默认名；`--name Foo` 时为 `Foo.exe`）：由 `desktop/webview/QuietStart.cs`
  用本机 csc（`/target:winexe /platform:x64 /reference:System.Windows.Forms.dll`，可带
  `/win32icon:<ico>`；无 manifest、无新依赖）编译的 Windows GUI 引导程序。双击或拖入模型
  不建控制台（无 cmd 黑框）、不经 cmd/shell，原路径与 cwd 保留。
- `VariAI.CLI.exe`（默认名；`--name Foo` 时为 `Foo.CLI.exe`）：原先的 PyInstaller `--onedir`
  控制台程序改名而来，仍是原始命令行入口；终端交互、脚本标准输出与退出码、显式 `serve` 与
  Agent 调用推荐它。`VariAI.exe check|serve|self-test|library` 也把参数原样转发给同目录
  `VariAI.CLI.exe`，stdout/stderr 与退出码透传；GUI 引导自身失败才弹中文框，CLI 错误只写 stderr。

构建顺序：先跑 PyInstaller `--onedir --name <name>.CLI` 并把整个目录移入 `stage/<top>/`；
再在 `stage/<top>/` 根用 csc 编译 `QuietStart.cs` 为 `<name>.exe`（先 CLI 后 GUI；存在
`Window.cs` 宿主时必须先有 `QuietStart.cs`，缺失在构建前失败；旧 fixture 无该源时可跳过 GUI）。

```powershell
# 承接第 2 节的干净 venv：$py = "$env:TEMP/VariAI-Build/venv/Scripts/python.exe"
& $py desktop/build_portable_dir.py
```

产物使用独立新名称，不覆盖单文件 `dist/VariAI/`、`dist/VariAI-windows-x64.zip` 或安装包
`dist/VariAI-Setup-x64.msi`；若同名便携产物已存在则拒绝覆盖：

- `dist/VariAI-Portable/`：根目录 `VariAI.exe`（无控制台 GUI 引导）、`VariAI.CLI.exe`（原命令行程序）、
  `_internal/`、`Starter.json`、`AI编辑说明书.md`、`AI编辑说明书.html`、`人工可视化编辑说明书.html`、
  `快速开始.txt`、`第三方许可/`、`skills/variai-edit/`。
- `dist/VariAI-Portable-x64.zip`：ZIP 内固定一层 `VariAI-Portable/`。

包内 `快速开始.txt` 在构建时于顶部追加文件夹版提醒（仓库源文件不改动）：解压后保留整个
`VariAI-Portable` 文件夹、不要只复制 `VariAI.exe` 或 `VariAI.CLI.exe`（它们依赖同目录 `_internal/`），
可右键发送桌面快捷方式；提醒并说明双击 `VariAI.exe` 不弹黑框，终端 / 脚本 / Agent 请用 `VariAI.CLI.exe`。

onedir 不解压临时目录，自检使用默认系统 TEMP 即可（无需重定向 TEMP/TMP）：

```powershell
& "./dist/VariAI-Portable/VariAI.CLI.exe" self-test
# 旧写法 .\VariAI.exe self-test 也转发给 CLI；终端 / 脚本 / Agent 推荐直接用 CLI
```

定向测试（假 OnedirRunner，不跑真实 PyInstaller、不构建成品；QuietStart 源码只做静态 / 隔离编译检查，不运行生成的 EXE）：

```powershell
& $py tests/test_portable_dir.py
& $py tests/test_build_window.py
& $py tests/test_quiet_start.py
```
## 10. 原生窗口宿主、WebView2 运行时与随包技能（本轮）

本轮 Windows 免安装版的默认界面是内置 WebView2 原生窗口，不再默认起本地服务 / 端口 / 外部浏览器；`serve` 仅作显式命令行。宿主与打包脚本的集成由桌面打包任务在隔离目录完成，本节固定资源、环境与分发契约。

- **运行时依赖：**目标机器需 Microsoft Edge WebView2 Runtime，以及 .NET Framework 4.6.2 或更高版本（x64）。只有**缺宿主程序或窗口组件**（`desktop/webview/VariAI.Window.exe` 不存在，或 `desktop.native_window` 无法导入）时，`desktop/launcher.py` 的 `run_gui_action` 才向 stderr 打印中文错误并返回退出码 2，**不静默回退**到浏览器或旧 Tk 窗口；宿主已启动但 WebView2 Runtime 加载异常时由 C# 宿主弹原生错误框（MessageBox）提示，这不是 Python 退出码 2，宿主关闭后 Python 经管道 EOF 收尾；用户正常确认关窗时宿主关闭管道，Python 读 EOF 后返回 0 并释放锁。命令行 `check`、`serve`、`library`、`self-test` 不依赖该 GUI 宿主，仍可单独使用。
- **构建环境：**宿主 `desktop/webview/VariAI.Window.exe` 是 C# .NET Framework 4.6.2+ x64 WinForms WebView2 程序，用本机 `csc.exe` 编译（winexe），不联网下载 SDK。构建机需显式设置 `VARIAI_WEBVIEW2_SDK` 指向微软签名 WebView2 SDK 根目录；构建只在隔离临时 stage 的 `resource_root/desktop/webview/` 放入 `VariAI.Window.exe`、签名 SDK DLL（Core / WinForms / `WebView2Loader.dll`）与 license。源码树 `desktop/webview/` 只保留 `Window.cs`、`Window.manifest` 等源文件，不提交编译物。资源加载不使用 `SetVirtualHostNameToFolderMapping`（离屏实测该文件夹映射会抢走 `WebResourceRequested` 并返回 `ERR_ACCESS_DENIED`）；发布宿主改用统一 `WebResourceRequested` 对 `https://variai.invalid` 全同源拦截：`/`、`/index.html`（注入与 `bridge.py` 一致的文件菜单）与 `/api/*` 走父子内存 JSON-lines 管道，`.mjs`、`.css` 等静态资源由宿主从安全 assets 目录读取并返回正确 MIME、未知路径 404；外域导航、下载、弹窗与跨域仍拒绝，且不监听端口。
- **PyInstaller 资源与 hidden imports：**`build_release.py` / `build_portable_dir.py` 的数据白名单需纳入 `desktop/webview/` 与随包技能 `skills/variai-edit/`（`SKILL.md`、`references/library.md`、`examples/` 三个示例），hidden imports 增加 `desktop.library_cli`、`desktop.native_window`、`desktop.local_transport`；Python 侧入口仍是 `desktop/launcher.py`，旧 `desktop/gui.py` 启动链默认禁用，仅复用文件 / 锁辅助。
- **无控制台入口与参数转发（本轮）：**`desktop/webview/QuietStart.cs` 独立编译为 stage 根 `<name>.exe`（`/target:winexe /platform:x64 /reference:System.Windows.Forms.dll`，可带 `/win32icon`；不编入 `Window.cs` 宿主程序集、无 manifest、无新依赖）；原 PyInstaller `--onedir` 控制台程序以 `<name>.CLI.exe` 保留在同目录。`VariAI.exe` 的 `check` / `serve` / `self-test` / `library` 参数原样转发给同目录 `VariAI.CLI.exe`，stdout/stderr 与退出码透传；双击 / 拖放不建控制台；终端交互、脚本与 Agent 推荐直接用 `VariAI.CLI.exe`。`--name Foo` 对应 `Foo.exe` + `Foo.CLI.exe`。仅本次 onedir 便携版这样分流；`build_release.py` 的单文件与 MSI 安装版未变（仍为单个 `VariAI.exe`）。
- **examples 边界与分发：**只排除仓库顶层用户 `examples/`（含 `model.json`，禁止读写 / 打包）；随包技能 `skills/variai-edit/examples/` 的三个示例（`branches.json`、`parameterized.json`、`parameterized.json.ops.json`）是技能资源，必须保留。打包员在独立新目录（隔离 stage / 分发目录，不覆盖仓库 `dist/` 旧产物）组装与分发，**不启动成品 EXE**；真实 WebView2 交互 / Evergreen 运行时不在代理验证范围，验收如需可另编独立测试宿主，与发布宿主 `VariAI.Window.exe` 分离。
- **定向测试：**宿主 / 传输 / 启动以假流或静态读源码的隔离单测验证（如 `tests/test_native_window.py`、`tests/test_window_launch.py`、`tests/test_window_host.py` 及传输 / 构建测试），不启真实窗口、子进程或 EXE；文档与资源契约见 `tests/test_portable_build.py`、`tests/test_portable_dir.py`。
- **无控制台入口定向测试：**新增 `tests/test_quiet_start.py`（QuietStart.cs 契约 + 可用时在独立临时目录用框架 csc 编译并静态检查 PE，不运行 EXE），以及 `tests/test_build_window.py` / `tests/test_portable_dir.py` 的 QuietStart / 转发用例；仍不启动成品 EXE。
