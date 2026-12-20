#!/usr/bin/env python3
"""VariAI 免安装文件夹版（onedir）构建工具。

复用 desktop/build_release.py 的白名单资源、离线 HTML、图标、第三方许可与
PyInstaller 参数，仅把单文件 --onefile 改为 --onedir，并组装成：
  dist/VariAI-Portable/            根 <name>.exe（免控制台图形引导）+ <name>.CLI.exe
                                   （原命令行版）+ _internal/ + 外置手册/许可/技能
  dist/VariAI-Portable-x64.zip     ZIP 内一层 VariAI-Portable/
默认 name=VariAI；--name Foo 时两入口分别为 Foo.exe 与 Foo.CLI.exe。先由 PyInstaller
产出 --name <name>.CLI 的 onedir 目录，再在 stage 根用 csc 编译 QuietStart.cs。
旧 fixture 没有 desktop/webview/QuietStart.cs 时跳过图形入口（仅保留 CLI）；
正式构建只要存在 Window.cs 宿主，就必须有 QuietStart.cs 并成功产出根图形入口。

onedir 运行时直接从文件夹的 _internal 加载，不像 onefile 那样解压到临时 TEMP，
可规避“EXE 在 D:、TEMP 在 C: 时 Could not create temporary directory”。
默认不覆盖任何既有产物；dist/VariAI、VariAI-windows-x64.zip、VariAI-Setup-x64.msi
与本工具的新名称互不影响。
"""

from __future__ import annotations

import argparse
import pathlib
import shutil
import subprocess
import sys
import tempfile
import zipfile

try:  # 以包方式（python -m desktop.build_portable_dir）运行
    from . import build_release as br
except ImportError:  # 以脚本方式（python desktop/build_portable_dir.py）或按文件路径加载
    try:
        import build_release as br
    except ImportError:
        _here = pathlib.Path(__file__).resolve().parent
        if str(_here) not in sys.path:
            sys.path.insert(0, str(_here))
        import build_release as br

try:  # 原生窗口宿主离线构建（task-211），与 build_release 相同的包/脚本回退导入
    from . import build_window as bw
except ImportError:
    try:
        import build_window as bw
    except ImportError:
        _here = pathlib.Path(__file__).resolve().parent
        if str(_here) not in sys.path:
            sys.path.insert(0, str(_here))
        import build_window as bw


PORTABLE_DIRNAME = "VariAI-Portable"
PORTABLE_ZIP_FILENAME = "VariAI-Portable-x64.zip"
PORTABLE_TOP = "VariAI-Portable"
APP_NAME = br.APP_NAME

QUICKSTART_NOTICE = """============================================================
【免安装文件夹版（onedir）· 重要提示】
- 解压后请保留整个 VariAI-Portable 文件夹，不要只把 VariAI.exe 单独复制出来：
  VariAI.exe 依赖同目录的 _internal 文件夹以及 Starter.json、手册、第三方许可等，
  只复制 EXE 会无法运行。
- 可以右键 VariAI.exe 选择“发送到 → 桌面快捷方式”（或固定到开始菜单），
  以后从快捷方式启动即可；若移动或重命名了 VariAI-Portable 文件夹，请重新创建快捷方式。
- 整个 VariAI-Portable 文件夹可一起移动、复制到其他目录或 U 盘；把模型 .json
  拖到 VariAI.exe 或其快捷方式上，仍按原路径打开并就地保存（Ctrl+S）。
- 本版本运行时不再向系统临时目录解压单文件缓存，适合放在 D: 等非系统盘；
  但请始终保持 VariAI.exe 与 _internal 在同一个文件夹内。
- 双击 VariAI.exe 不会弹出命令行黑框；如需在终端或脚本中使用命令行 / Agent，
  请运行同目录的 VariAI.CLI.exe（参数、输出、退出码与原命令行程序一致）。
============================================================

"""


def run_portable_build(argv=None, *, runner=None) -> int:
    parser = argparse.ArgumentParser(
        prog="build_portable_dir",
        description="VariAI onedir 免安装文件夹版与 ZIP（复用 build_release）")
    parser.add_argument("--repo-root", default=str(br.default_repo_root()))
    parser.add_argument("--python", default=sys.executable)
    parser.add_argument("--dist-dir", default=None)
    parser.add_argument("--build-dir", default=None)
    parser.add_argument("--name", default=APP_NAME)
    parser.add_argument("--keep-temp", action="store_true")
    args = parser.parse_args(argv)

    runner = runner or subprocess.run
    root = pathlib.Path(args.repo_root).resolve()
    dist_dir = pathlib.Path(args.dist_dir).resolve() if args.dist_dir else (root / "dist")
    build_dir = pathlib.Path(args.build_dir).resolve() if args.build_dir else (root / "build")
    final_dir = dist_dir / PORTABLE_DIRNAME
    final_zip = dist_dir / PORTABLE_ZIP_FILENAME

    tmp = None
    try:
        if not root.is_dir() or not (root / "src").is_dir() or not (root / "desktop").is_dir():
            raise br.BuildError(f"仓库根结构不正确（缺少 src/ 或 desktop/）: {root}")

        missing = [str(rel) for rel in br.REQUIRED_SOURCE_RELS if not (root / rel).exists()]
        if missing:
            raise br.BuildError("缺少构建所需源文件: " + ", ".join(missing))

        existing = []
        if final_dir.exists():
            existing.append(str(final_dir))
        if final_zip.exists():
            existing.append(str(final_zip))
        if existing:
            raise br.BuildError(
                "检测到既有便携版产物，拒绝覆盖: " + "; ".join(existing)
                + "。请先移动/删除旧 VariAI-Portable 产物，或用 --dist-dir 指定新目录。")

        # 正式构建（有 Window.cs 宿主）必须有 QuietStart.cs：缺失立即失败，不启动任何构建。
        has_host = bw.find_host_sources(root) is not None
        if has_host:
            bw.require_quiet_source(root)

        build_dir.mkdir(parents=True, exist_ok=True)
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="variai-portable-", dir=str(build_dir)))

        probe = br.probe_target_python(runner, args.python)
        specs = probe.get("specs", {}) or {}
        versions = probe.get("versions", {}) or {}
        if not specs.get("PyInstaller"):
            raise br.BuildError(f"目标解释器缺少 PyInstaller: {args.python}")
        if not specs.get("markdown"):
            raise br.BuildError(f"目标解释器缺少 Markdown: {args.python}")
        include_z3 = bool(specs.get("z3"))
        if not include_z3:
            print("警告: 未检测到 z3；求解器可选功能不打入。", file=sys.stderr)
        sympy_ok = bool(specs.get('sympy'))
        mpmath_ok = bool(specs.get('mpmath'))
        include_symbolic = sympy_ok and mpmath_ok
        if not include_symbolic:
            missing_sym = [n for n, ok in (('sympy', sympy_ok), ('mpmath', mpmath_ok)) if not ok]
            print('提示: 未检测到 ' + '、'.join(missing_sym) + '；vari_ai.symbolic 模块本身仍随包包含，仅基于 SymPy 的可选数学增强在本离线包不可用；基础维度化简与 z3 打包不受影响。需要该增强时安装 symbolic extra 或经外部 PYTHONPATH 提供离线 sympy/mpmath。', file=sys.stderr)
        if not specs.get("tkinter"):
            print("警告: 未检测到 tkinter；GUI 可能无法运行。", file=sys.stderr)
        print(f"[P1/5] Python {probe.get('python')} | PyInstaller {versions.get('PyInstaller')} "
              f"| Markdown {versions.get('Markdown')} | z3 {versions.get('z3-solver')} | onedir")

        gen = tmp / "gen"
        gen_docs = gen / "docs" / "desktop"
        gen_docs.mkdir(parents=True, exist_ok=True)
        ai_html = br.render_markdown_html(
            (root / br.AI_MD_REL).read_text(encoding="utf-8"), title="AI 编辑说明书")
        (gen_docs / "ai.html").write_text(ai_html, encoding="utf-8")
        visual_src = root / br.VISUAL_HTML_REL
        inlined = br.inline_images(visual_src.read_text(encoding="utf-8"), visual_src.parent)
        violations = br.find_offline_violations(inlined)
        if violations:
            raise br.BuildError("人工可视化说明书仍引用外部资源: " + "; ".join(violations[:5]))
        (gen_docs / "visual.html").write_text(inlined, encoding="utf-8")
        print("[P2/5] 离线 HTML 已生成")

        icon_arg = None
        try:
            icon_path = tmp / "variai.ico"
            br.generate_app_icon(icon_path)
            icon_arg = icon_path
        except Exception as exc:  # 图标为增强项，失败不阻断
            print(f"警告: 图标生成失败，继续无图标: {exc}", file=sys.stderr)

        # 原 PyInstaller 控制台版保留为同目录 <name>.CLI.exe；GUI 引导随后单独编译。
        pyi_name = f"{args.name}.CLI"
        argv = br.build_pyinstaller_argv(
            python_exe=args.python, root=root, generated_dir=gen,
            distpath=tmp / "pydist", workpath=tmp / "pybuild", specpath=tmp,
            icon=icon_arg, include_z3=include_z3, include_symbolic=include_symbolic, name=pyi_name, mode="onedir")
        print("[P3/5] PyInstaller --onedir 构建（相同白名单/参数，--noupx）...")
        res = runner(argv)
        rc = getattr(res, "returncode", 0)
        if rc != 0:
            err = getattr(res, "stderr", "") or getattr(res, "stdout", "") or ""
            raise br.BuildError(f"PyInstaller onedir 构建失败 (exit {rc}): {str(err)[-2000:]}")

        app_dir = tmp / "pydist" / pyi_name
        exe_in_app = app_dir / f"{pyi_name}.exe"
        internal_dir = app_dir / "_internal"
        if not app_dir.is_dir() or not exe_in_app.is_file():
            listing = ""
            try:
                listing = "; ".join(p.name for p in (tmp / "pydist").iterdir())
            except OSError:
                pass
            raise br.BuildError(f"未找到 onedir 输出目录 {app_dir}（pydist: {listing}）")
        if not internal_dir.is_dir():
            raise br.BuildError(f"onedir 缺少 _internal 目录: {internal_dir}")
        print("[P4/5] onedir 目录就绪，组装外置资源、快速开始提醒与许可 ...")

        stage_root = tmp / "stage"
        stage_root.mkdir(parents=True, exist_ok=True)
        stage_top = stage_root / PORTABLE_TOP
        shutil.move(str(app_dir), str(stage_top))
        cli_stage_exe = stage_top / f"{pyi_name}.exe"
        if not cli_stage_exe.is_file() or cli_stage_exe.stat().st_size == 0:
            raise br.BuildError(f"暂存根缺少 CLI 程序，无法继续组装: {cli_stage_exe}")

        items = br.external_resource_items(root=root, generated_dir=gen)
        br.copy_resource_items(stage_top, items)

        qs_dest = stage_top / "快速开始.txt"
        qs_text = qs_dest.read_text(encoding="utf-8")
        if "免安装文件夹版" not in qs_text:
            qs_dest.write_text(QUICKSTART_NOTICE + qs_text, encoding="utf-8")

        br.gather_licenses(stage_top / "第三方许可", probe, root)

        # --- 原生窗口宿主运行时 + 便携版技能包（task-211）---
        # onedir 冻结态 resource_root 为 PyInstaller 的 _internal（sys._MEIPASS），
        # 宿主按 <resource_root>/desktop/webview/VariAI.Window.exe 查找，故暂存到 _internal 下。
        stage_internal = stage_top / "_internal"
        win = bw.prepare_window_runtime(
            repo_root=root, build_tmp=tmp,
            stage_resource_root=stage_internal, runner=runner)
        if win.get("skipped"):
            print("[P4b/5] 未发现 desktop/webview/Window.cs，跳过原生宿主编译/暂存（旧 fixture/精简检出兼容）。")
        else:
            print("[P4b/5] 原生窗口宿主已暂存到 _internal/desktop/webview：" + ", ".join(win.get("files", [])))

        # --- 免控制台图形入口（必须晚于 CLI 暂存到 stage 根）---
        quiet = bw.prepare_quiet_start(
            repo_root=root, stage_top=stage_top, name=args.name,
            runner=runner, icon=icon_arg, required=has_host)
        if quiet.get("skipped"):
            print("[P4c/5] 未发现 desktop/webview/QuietStart.cs，跳过免控制台图形入口（旧 fixture 兼容；仅保留 CLI）。")
        else:
            print("[P4c/5] 免控制台图形入口已编译到根：" + pathlib.Path(quiet["exe"]).name)

        skill = br.copy_portable_skills(root=root, stage_top=stage_top)
        if skill.get("skipped"):
            print("[P4d/5] 未发现 .agents/skills/variai-edit，跳过技能打包（仅旧 fixture 模拟构建允许）。")
        else:
            print("[P4d/5] 技能包已复制到 skills/variai-edit（%d 个文件，含 references/library.md）。" % len(skill.get("files", [])))

        zip_tmp = tmp / PORTABLE_ZIP_FILENAME
        br.make_zip(stage_top, zip_tmp, top_dir=PORTABLE_TOP)
        with zipfile.ZipFile(zip_tmp) as zf:
            names = zf.namelist()
        if not names or not all(n.startswith(PORTABLE_TOP + "/") for n in names):
            raise br.BuildError("便携 ZIP 内部布局校验失败（应统一在 VariAI-Portable/ 下）")
        cli_rel = f"{PORTABLE_TOP}/{args.name}.CLI.exe"
        gui_rel = f"{PORTABLE_TOP}/{args.name}.exe"
        if cli_rel not in names:
            raise br.BuildError(f"便携 ZIP 缺少根 {cli_rel}（命令行程序）")
        if quiet.get("skipped"):
            if gui_rel in names:
                raise br.BuildError(f"便携 ZIP 意外包含根 {gui_rel}（未编译图形入口）")
        elif gui_rel not in names:
            raise br.BuildError(f"便携 ZIP 缺少根 {gui_rel}（免控制台图形入口）")
        if not any(n.startswith(PORTABLE_TOP + "/_internal/") for n in names):
            raise br.BuildError("便携 ZIP 缺少 _internal/ 内容")
        forbidden_examples = br.find_forbidden_zip_examples(names, top_dir=PORTABLE_TOP)
        if forbidden_examples:
            raise br.BuildError("内部错误: 便携 ZIP 混入未白名单 examples: " + "; ".join(forbidden_examples[:5]))
        print("[P5/5] ZIP 校验完成，提升到 dist ...")

        if final_dir.exists() or final_zip.exists():
            raise br.BuildError("提升期间便携产物路径被占用，拒绝覆盖；临时目录: " + str(tmp))

        dist_dir.mkdir(parents=True, exist_ok=True)
        shutil.move(str(stage_top), str(final_dir))
        shutil.move(str(zip_tmp), str(final_zip))
        print("完成:")
        print("  文件夹: " + str(final_dir))
        print("  ZIP   : " + str(final_zip))
        return 0
    except (br.BuildError, bw.WindowBuildError) as exc:
        print("[构建失败] " + str(exc), file=sys.stderr)
        return 2
    finally:
        if tmp is not None and not getattr(args, "keep_temp", False):
            shutil.rmtree(tmp, ignore_errors=True)


def main(argv=None, *, runner=None) -> int:
    return run_portable_build(argv, runner=runner)


if __name__ == "__main__":
    raise SystemExit(run_portable_build())
