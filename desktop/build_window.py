#!/usr/bin/env python3
"""Windows 原生窗口宿主的离线构建与便携版暂存（task-211）。

把本机微软签名 WebView2 SDK（显式环境变量 ``VARIAI_WEBVIEW2_SDK`` 指向的根目录）
与仓库内的 C# 宿主源码 ``desktop/webview/Window.cs``（+ ``Window.manifest``）通过
系统自带 ``csc.exe`` 编译为 ``VariAI.Window.exe``，并把运行时所需的白名单文件
（宿主 EXE、Core/WinForms/Loader 三个 DLL、LICENSE/NOTICE）复制到隔离 stage 的
``<resource_root>/desktop/webview/`` 目录。

设计约束：
- 不联网、不下载 SDK；SDK 必须由构建者通过 ``VARIAI_WEBVIEW2_SDK`` 显式提供。
- 编译输出只进构建临时目录，源码树 ``desktop/webview/`` 只保留 ``.cs``/``.manifest``，
  绝不写入 EXE/DLL/PDB 等编译物；暂存目录也只放运行时白名单，源码/中间产物混入即失败。
- 旧 fixture / 精简检出没有 ``Window.cs``（也没有 SDK/技能）时，``prepare_window_runtime``
  返回 ``skipped`` 以保持 legacy 构建兼容；一旦存在窗口源码（真实发布），SDK 缺失或
  布局不完整即为硬错误，不静默回退。
- 免控制台图形引导 ``QuietStart.cs`` 独立于宿主：``build_quiet_csc_argv`` /
  ``prepare_quiet_start`` 仅用 csc 默认引用 + ``System.Windows.Forms`` 把它编译为 stage
  根 ``<name>.exe``（不编入 Window.cs 程序集、无需 SDK/manifest、不引用 QuietStart 之外的
  源码）；须先暂存 ``<name>.CLI.exe``。旧 fixture 没有该源码可跳过；正式构建（存在 Window.cs
  宿主）缺失即 WindowBuildError，由 ``build_portable_dir`` 在启动构建前预检。
- 本模块不启动任何窗口或 EXE：``csc`` 仅为编译器，测试用注入的 fake runner 替代；
  产物 EXE 绝不会在构建/单测中被运行。
"""

from __future__ import annotations

import os
import pathlib
import shutil
import subprocess
import tempfile

APP_HOST_EXE = "VariAI.Window.exe"
SDK_ENV_VAR = "VARIAI_WEBVIEW2_SDK"

# 系统自带 .NET Framework 4.x 编译器（C# 5 语言级别，winexe / x64 / net462 引用）。
CSC_EXE = r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
# Backward-compatible alias.
DEFAULT_CSC_EXE = CSC_EXE

HOST_SOURCE_REL = pathlib.Path("desktop") / "webview" / "Window.cs"
HOST_MANIFEST_REL = pathlib.Path("desktop") / "webview" / "Window.manifest"
WEBVIEW_STAGE_REL = pathlib.Path("desktop") / "webview"
HOST_SOURCE_RELS = (HOST_SOURCE_REL,)
# 免控制台图形引导独立于 Window.cs 宿主，必须用独立 csc 调用编译到 stage 根。
QUIET_SOURCE_REL = pathlib.Path("desktop") / "webview" / "QuietStart.cs"

# SDK 根下必须存在的运行时文件（NuGet 包 net462 + x64 native loader + 许可）。
SDK_REQUIRED_FILES = (
    pathlib.Path("lib") / "net462" / "Microsoft.Web.WebView2.Core.dll",
    pathlib.Path("lib") / "net462" / "Microsoft.Web.WebView2.WinForms.dll",
    pathlib.Path("runtimes") / "win-x64" / "native" / "WebView2Loader.dll",
    pathlib.Path("LICENSE.txt"),
)
SDK_OPTIONAL_FILES = (
    pathlib.Path("NOTICE.txt"),
)

# 暂存到 <resource_root>/desktop/webview/ 的运行时白名单（目标文件名）。
STAGE_RUNTIME_FILES = (
    APP_HOST_EXE,
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
    "WebView2Loader.dll",
    "LICENSE.txt",
    "NOTICE.txt",
)

# 编译暂存目录绝不允许出现的源码 / 中间产物后缀（“源码混入编译物”即失败）。
FORBIDDEN_STAGE_SUFFIXES = {
    ".cs", ".manifest", ".pdb", ".xml", ".lib", ".obj", ".exp",
    ".ilk", ".cshtml", ".log", ".tmp", ".config",
}


class WindowBuildError(Exception):
    """可预期的宿主构建失败：消息面向构建者，不含调用栈。"""


def resolve_sdk_root(sdk_root=None, environ=None) -> pathlib.Path:
    """解析并校验 WebView2 SDK 根目录；缺失环境变量或布局不完整即 WindowBuildError。

    优先级：显式 ``sdk_root`` 参数 > 环境变量 ``VARIAI_WEBVIEW2_SDK``。
    """
    env = environ if environ is not None else os.environ
    raw = sdk_root if sdk_root is not None else env.get(SDK_ENV_VAR)
    if not raw or not str(raw).strip():
        raise WindowBuildError(
            f"未指定 WebView2 SDK：请设置构建变量 {SDK_ENV_VAR} 为微软签名 "
            "WebView2 SDK（NuGet 1.0.4402.50 解压根，含 lib/net462、runtimes/win-x64 与 LICENSE.txt）。"
        )
    root = pathlib.Path(str(raw).strip()).expanduser().resolve()
    if not root.is_dir():
        raise WindowBuildError(f"{SDK_ENV_VAR} 指向的 SDK 根目录不存在或不是目录: {root}")
    missing = [rel.as_posix() for rel in SDK_REQUIRED_FILES if not (root / rel).is_file()]
    if missing:
        raise WindowBuildError(
            "WebView2 SDK 布局不完整，缺少必需文件: " + ", ".join(missing)
            + f"（SDK 根: {root}；请确认 {SDK_ENV_VAR} 指向完整解压的 microsoft.web.webview2 包）"
        )
    return root


def find_host_sources(repo_root):
    """返回宿主原始 C# 源文件列表；没有 Window.cs（旧 fixture / 宿主未落地）时返回 None。

    只返回原本的宿主来源（Window.cs）。同目录的 QuietStart.cs 是独立图形引导，
    绝不能混入宿主程序集；它由 prepare_quiet_start() 单独编译。
    """
    repo_root = pathlib.Path(repo_root)
    sources = [repo_root / rel for rel in HOST_SOURCE_RELS if (repo_root / rel).is_file()]
    return sources or None


def find_quiet_source(repo_root):
    """返回免控制台引导源码；旧 fixture / 精简检出没有 QuietStart.cs 时返回 None。"""
    path = pathlib.Path(repo_root) / QUIET_SOURCE_REL
    return path if path.is_file() else None


def require_quiet_source(repo_root):
    """正式构建（存在宿主 Window.cs）必须有引导源码；缺失即 WindowBuildError。"""
    source = find_quiet_source(repo_root)
    if source is None:
        raise WindowBuildError(
            "正式构建已包含 desktop/webview/Window.cs 宿主，但缺少免控制台引导源码 "
            "desktop/webview/QuietStart.cs，无法生成根图形入口；请补齐源码后重试。")
    return source


def build_csc_argv(*, csc_exe, sources, sdk_root, output_exe, manifest=None):
    """构造 csc.exe 命令行（不执行），对应 LAYOUT.md 中已静态验证的离线编译配方。

    C# 5 / .NET Framework 4.6.2+ / x64 WinForms winexe；引用签名 SDK 的
    Core/WinForms 与框架程序集；可选嵌入 Win32 清单（asInvoker/DPI/supportedOS）。
    """
    sdk = pathlib.Path(sdk_root)
    out = pathlib.Path(output_exe)
    argv = [
        str(csc_exe),
        "/nologo",
        "/target:winexe",
        "/platform:x64",
        "/out:" + str(out),
        "/r:" + str(sdk / "lib" / "net462" / "Microsoft.Web.WebView2.Core.dll"),
        "/r:" + str(sdk / "lib" / "net462" / "Microsoft.Web.WebView2.WinForms.dll"),
        "/r:System.Windows.Forms.dll",
        "/r:System.Drawing.dll",
        "/r:System.Core.dll",
    ]
    if manifest is not None and pathlib.Path(manifest).is_file():
        argv.append("/win32manifest:" + str(pathlib.Path(manifest)))
    argv.extend(str(pathlib.Path(s)) for s in sources)
    return argv


def build_quiet_csc_argv(*, csc_exe, source, output_exe, icon=None):
    """构造 QuietStart.cs -> 根 <name>.exe 的 csc 命令行（不执行）。

    只引用 System.Windows.Forms（其余用 csc 默认程序集），不嵌入宿主 manifest，
    也不引用 WebView2 SDK：引导程序只负责无控制台启动同目录 <name>.CLI.exe。
    """
    argv = [
        str(csc_exe),
        "/nologo",
        "/target:winexe",
        "/platform:x64",
        "/out:" + str(pathlib.Path(output_exe)),
        "/reference:System.Windows.Forms.dll",
    ]
    if icon is not None:
        argv.append("/win32icon:" + str(pathlib.Path(icon)))
    argv.append(str(pathlib.Path(source)))
    return argv


def prepare_quiet_start(*, repo_root, stage_top, name="VariAI", runner=None,
                        csc_exe=None, icon=None, required=False):
    """把 QuietStart.cs 编译为 stage 根 <name>.exe（只编译，不运行 EXE）。

    调用方须先把 PyInstaller 的 <name>.CLI.exe 暂存到 stage_top：本函数在 stage
    根直接产出图形入口；旧 fixture 没有 QuietStart.cs 且 required=False 时返回
    skipped 保持兼容；正式构建（有 Window.cs 宿主）以 required=True 强制要求引导。
    """
    source = find_quiet_source(repo_root)
    if source is None:
        if required:
            require_quiet_source(repo_root)  # 抛出 WindowBuildError
        return {"skipped": True, "reason": "no-quiet-source", "exe": None, "files": []}

    stage_top = pathlib.Path(stage_top)
    # 顺序约束（先 CLI 后 GUI）：同目录的 <name>.CLI.exe 必须先由 PyInstaller 产出并暂存。
    cli_exe = stage_top / f"{name}.CLI.exe"
    if not cli_exe.is_file() or cli_exe.stat().st_size == 0:
        raise WindowBuildError(
            f"生成图形入口前必须先把命令行程序暂存到 stage 根: {cli_exe}（先 CLI 后 GUI）")
    output_exe = stage_top / f"{name}.exe"
    if output_exe.exists():
        raise WindowBuildError(f"暂存目录已存在图形入口，拒绝覆盖: {output_exe}")
    if icon is not None and not pathlib.Path(icon).is_file():
        raise WindowBuildError(f"图标文件不存在，无法嵌入图形入口: {icon}")

    argv = build_quiet_csc_argv(
        csc_exe=csc_exe or DEFAULT_CSC_EXE, source=source,
        output_exe=output_exe, icon=icon)
    run = runner or subprocess.run
    res = run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace")
    rc = getattr(res, "returncode", 0)
    if rc != 0:
        err = getattr(res, "stderr", "") or getattr(res, "stdout", "") or ""
        raise WindowBuildError(f"csc 图形入口编译失败 (exit {rc}): {str(err)[-2000:]}")
    if not output_exe.is_file() or output_exe.stat().st_size == 0:
        raise WindowBuildError(f"csc 未产出有效图形入口 EXE: {output_exe}")
    return {
        "skipped": False,
        "exe": str(output_exe),
        "source": str(source),
        "files": [output_exe.name],
    }


def _copy_required(src: pathlib.Path, dest_dir: pathlib.Path, dest_name: str, copied: list) -> None:
    if not src.is_file() or src.stat().st_size == 0:
        raise WindowBuildError(f"缺少宿主运行时文件，无法暂存: {src}")
    dest_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dest_dir / dest_name)
    copied.append(dest_name)


def stage_window_runtime(*, compile_dir, sdk_root, stage_resource_root):
    """把编译产物与签名 SDK 运行时按白名单复制到 <stage_resource_root>/desktop/webview/。

    只复制 EXE + 三个 DLL + LICENSE/NOTICE；复制后校验必需文件齐全，且暂存目录没有
    源码/中间产物（.cs/.manifest/.pdb/.xml/.lib 等），否则 WindowBuildError。
    返回实际暂存的文件名列表。
    """
    compile_dir = pathlib.Path(compile_dir)
    sdk = pathlib.Path(sdk_root)
    stage_root = pathlib.Path(stage_resource_root)
    webview_dir = stage_root / WEBVIEW_STAGE_REL
    webview_dir.mkdir(parents=True, exist_ok=True)

    copied: list[str] = []
    # 1) 编译出的宿主 EXE（来自隔离编译目录）。
    _copy_required(compile_dir / APP_HOST_EXE, webview_dir, APP_HOST_EXE, copied)
    # 2) 签名 SDK 托管程序集 + 原生 x64 loader + 许可（来自 SDK 根）。
    _copy_required(
        sdk / "lib" / "net462" / "Microsoft.Web.WebView2.Core.dll",
        webview_dir, "Microsoft.Web.WebView2.Core.dll", copied)
    _copy_required(
        sdk / "lib" / "net462" / "Microsoft.Web.WebView2.WinForms.dll",
        webview_dir, "Microsoft.Web.WebView2.WinForms.dll", copied)
    _copy_required(
        sdk / "runtimes" / "win-x64" / "native" / "WebView2Loader.dll",
        webview_dir, "WebView2Loader.dll", copied)
    _copy_required(sdk / "LICENSE.txt", webview_dir, "LICENSE.txt", copied)
    notice = sdk / "NOTICE.txt"
    if notice.is_file():
        shutil.copy2(notice, webview_dir / "NOTICE.txt")
        copied.append("NOTICE.txt")

    # 3) 校验暂存结果：必需文件存在且非空。
    for name in STAGE_RUNTIME_FILES:
        if name == "NOTICE.txt" and not (webview_dir / name).is_file():
            continue  # NOTICE 为可选
        p = webview_dir / name
        if not p.is_file() or p.stat().st_size == 0:
            raise WindowBuildError(f"宿主暂存目录缺少必需运行时文件: {p}")

    # 4) 源码 / 中间产物不得混入编译暂存目录（白名单复制本就不会产生，脏目录则显式失败）。
    stray = sorted(
        p.name for p in webview_dir.iterdir()
        if p.is_file() and p.suffix.lower() in FORBIDDEN_STAGE_SUFFIXES
    )
    if stray:
        raise WindowBuildError(
            "宿主编译暂存目录混入源码/中间产物，已中止: " + ", ".join(stray)
            + "（暂存目录只允许 VariAI.Window.exe、Core/WinForms/Loader DLL、LICENSE/NOTICE）"
        )
    return sorted(copied)


def prepare_window_runtime(*, repo_root, build_tmp, stage_resource_root,
                           runner=None, sdk_root=None, csc_exe=None, environ=None):
    """高层编排：无宿主源码则跳过（legacy）；有源码则强制 SDK、隔离编译并暂存。

    返回 dict：
      {"skipped": True, "reason": "no-window-source", ...}  旧 fixture / 宿主未落地；
      {"skipped": False, "webview_dir", "files", "sdk", "compile_dir"}  成功。
    真实发布（存在 Window.cs）时 SDK 缺失/无效、csc 失败、无产物或暂存混入均抛
    WindowBuildError。编译输出只在 build_tmp 下的隔离临时目录，不写源码树、不运行 EXE。
    """
    repo_root = pathlib.Path(repo_root)
    sources = find_host_sources(repo_root)
    if sources is None:
        return {
            "skipped": True, "reason": "no-window-source",
            "webview_dir": None, "files": [],
        }

    sdk = resolve_sdk_root(sdk_root, environ)
    csc = csc_exe or DEFAULT_CSC_EXE
    build_tmp = pathlib.Path(build_tmp)
    build_tmp.mkdir(parents=True, exist_ok=True)
    compile_dir = pathlib.Path(tempfile.mkdtemp(prefix="variai-window-", dir=str(build_tmp)))

    manifest = repo_root / HOST_MANIFEST_REL
    manifest_arg = manifest if manifest.is_file() else None
    output_exe = compile_dir / APP_HOST_EXE
    argv = build_csc_argv(
        csc_exe=csc, sources=sources, sdk_root=sdk,
        output_exe=output_exe, manifest=manifest_arg)

    run = runner or subprocess.run
    res = run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace")
    rc = getattr(res, "returncode", 0)
    if rc != 0:
        err = getattr(res, "stderr", "") or getattr(res, "stdout", "") or ""
        raise WindowBuildError(f"csc 宿主编译失败 (exit {rc}): {str(err)[-2000:]}")
    if not output_exe.is_file() or output_exe.stat().st_size == 0:
        raise WindowBuildError(f"csc 未产出有效宿主 EXE: {output_exe}")

    files = stage_window_runtime(
        compile_dir=compile_dir, sdk_root=sdk, stage_resource_root=stage_resource_root)
    webview_dir = pathlib.Path(stage_resource_root) / WEBVIEW_STAGE_REL
    return {
        "skipped": False,
        "webview_dir": str(webview_dir),
        "files": files,
        "sdk": str(sdk),
        "compile_dir": str(compile_dir),
    }


def main(argv=None):  # pragma: no cover - 构建编排由 build_portable_dir 调用
    import argparse
    parser = argparse.ArgumentParser(prog="build_window", description="VariAI 原生窗口宿主离线构建")
    parser.add_argument("--repo-root", default=None)
    parser.add_argument("--sdk-root", default=None)
    parser.add_argument("--stage-resource-root", default=None)
    parser.add_argument("--build-tmp", default=None)
    args = parser.parse_args(argv)
    root = pathlib.Path(args.repo_root) if args.repo_root else pathlib.Path(__file__).resolve().parent.parent
    result = prepare_window_runtime(
        repo_root=root,
        build_tmp=args.build_tmp or (root / "build"),
        stage_resource_root=args.stage_resource_root or (root / "dist" / "_internal"),
        sdk_root=args.sdk_root)
    if result.get("skipped"):
        print("跳过窗口宿主构建：未发现 desktop/webview/Window.cs")
    else:
        print("窗口宿主已暂存: " + result["webview_dir"] + " (" + ", ".join(result["files"]) + ")")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
