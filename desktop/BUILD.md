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
   绝不添加 `examples/`、`tests/`、用户模型、`.git` 或任何用户数据。
5. **暂存与许可**：在临时 `stage/VariAI/` 按白名单组装 ZIP 根目录内容，收集第三方许可到
   `第三方许可/` 并生成 `许可说明.txt` 索引；ZIP 内部统一一层 `VariAI/`。
6. **原子提升**：校验 ZIP 布局与无 `examples` 后，才把临时目录移动为 `dist/VariAI/`、把 ZIP 移动为
   `dist/VariAI-windows-x64.zip`；任一步失败都不向 `dist/` 留下半成品。

## 5. 产物布局

`dist/VariAI/`（与 ZIP 内 `VariAI/` 一致，安装包组直接使用）：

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
默认单文件流程与产物严格不变。

```powershell
# 承接第 2 节的干净 venv：$py = "$env:TEMP/VariAI-Build/venv/Scripts/python.exe"
& $py desktop/build_portable_dir.py
```

产物使用独立新名称，不覆盖单文件 `dist/VariAI/`、`dist/VariAI-windows-x64.zip` 或安装包
`dist/VariAI-Setup-x64.msi`；若同名便携产物已存在则拒绝覆盖：

- `dist/VariAI-Portable/`：根目录 `VariAI.exe`、`_internal/`、`Starter.json`、`AI编辑说明书.md`、
  `AI编辑说明书.html`、`人工可视化编辑说明书.html`、`快速开始.txt`、`第三方许可/`。
- `dist/VariAI-Portable-x64.zip`：ZIP 内固定一层 `VariAI-Portable/`。

包内 `快速开始.txt` 在构建时于顶部追加文件夹版提醒（仓库源文件不改动）：解压后保留整个
`VariAI-Portable` 文件夹、不要只复制 `VariAI.exe`（它依赖同目录 `_internal/`），可右键发送桌面快捷方式。

onedir 不解压临时目录，自检使用默认系统 TEMP 即可（无需重定向 TEMP/TMP）：

```powershell
& "./dist/VariAI-Portable/VariAI.exe" self-test
```

定向测试（假 OnedirRunner，不跑真实 PyInstaller、不构建成品）：

```powershell
& $py tests/test_portable_dir.py
```
