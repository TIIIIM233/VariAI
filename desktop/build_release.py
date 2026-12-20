#!/usr/bin/env python3
"""VariAI 可复现单文件打包工具。

在隔离的 Windows x64 构建 venv 中，用 PyInstaller onefile 生成 VariAI.exe，
组装供安装包组使用的完整 dist/VariAI/ 目录，以及用户 ZIP（内部一层 VariAI/）。

设计要点：
- 仅复制白名单资源（desktop/Starter.json、desktop/quickstart.txt、desktop/Z3-LICENSE.txt、
  docs/desktop 下生成的两份独立 HTML、AI.md 原件、vari_ai/app/static 包数据、构建环境许可）；
  绝不打包 examples/、tests/、用户模型或 .git。
- 构建在临时目录进行，最终产物已存在时拒绝覆盖；失败不向 dist/ 留下半成品。
- HTML 离线化：AI.md 用 Python-Markdown(tables/fenced_code/toc/sane_lists) 渲染为带内嵌样式的
  独立 ai.html；visual.html 的 images/*.png 内联为 data URI；不依赖外部资源。
- 图标由本脚本纯标准库在临时目录生成，不联网、不向仓库添加二进制资源。
- z3 为可选：目标解释器可用时 --collect-all z3（含 dll），否则警告并继续。

典型用法（构建 venv）：
  python desktop/build_release.py
  python desktop/build_release.py --python "$env:TEMP/VariAI-Build/venv/Scripts/python.exe" \
      --dist-dir dist --build-dir build
"""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import math
import os
import pathlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
import zlib

APP_NAME = "VariAI"
ZIP_TOP_DIR = "VariAI"
ZIP_FILENAME = "VariAI-windows-x64.zip"
DIST_DIRNAME = "VariAI"

MARKDOWN_EXTENSIONS = ["tables", "fenced_code", "toc", "sane_lists"]

LAUNCHER_REL = pathlib.Path("desktop") / "launcher.py"
STARTER_REL = pathlib.Path("desktop") / "Starter.json"
QUICKSTART_REL = pathlib.Path("desktop") / "quickstart.txt"
Z3_LICENSE_REL = pathlib.Path("desktop") / "Z3-LICENSE.txt"
AI_MD_REL = pathlib.Path("docs") / "desktop" / "AI.md"
VISUAL_HTML_REL = pathlib.Path("docs") / "desktop" / "visual.html"
STATIC_REL = pathlib.Path("src") / "vari_ai" / "app" / "static"

REQUIRED_SOURCE_RELS = [
    LAUNCHER_REL, STARTER_REL, QUICKSTART_REL, Z3_LICENSE_REL, AI_MD_REL, VISUAL_HTML_REL, STATIC_REL,
]

# 随仓库固定的离线第三方许可（优先于构建环境 METADATA 兜底）。
REPO_LICENSE_FILES = {
    "z3-solver": Z3_LICENSE_REL,
}

# --- 便携版技能包白名单（task-211）-----------------------------------------
# 仅把仓库内 .agents/skills/variai-edit 的白名单文件复制到 ZIP 顶层
# VariAI-Portable/skills/variai-edit/；绝不带缓存（__pycache__/*.pyc）或真实模型
# （examples 下只允许三个参数化示例，禁止 examples/model.json 等样例/用户模型）。
SKILL_BUNDLE_REL = pathlib.Path(".agents") / "skills" / "variai-edit"
SKILL_DEST_REL = pathlib.Path("skills") / "variai-edit"
SKILL_REQUIRED_FILES = ("SKILL.md", "references/library.md")
SKILL_REFERENCE_GLOB = "references/*.md"
SKILL_SCRIPT_GLOB = "scripts/*.py"
# The live-canvas AI engine executes the read-only repo plan scripts from the
# bundled copy (never from an installed/user skill directory).  --paths lets
# PyInstaller find variai_graph and its siblings; the explicit hidden imports
# freeze them even though the frozen loader reaches them via a function-local
# import.  desktop.ai_live is imported by local_transport, and the AI engine
# and mailbox are loaded lazily by ai_live, so name all three explicitly.
SKILL_SCRIPTS_REL = SKILL_BUNDLE_REL / "scripts"
LIVE_FROZEN_HIDDEN_IMPORTS = (
    "variai_graph",
    "variai_edit",
    "variai_params",
    "variai_ports",
    "desktop.ai_commands",
    "desktop.ai_live",
    "desktop.ai_mailbox",
)
SKILL_EXAMPLE_FILES = (
    "branches.json",
    "parameterized.json",
    "parameterized.json.ops.json",
)


class BuildError(Exception):
    """可预期的构建失败：消息面向用户，不包含调用栈。"""


def default_repo_root() -> pathlib.Path:
    """desktop/build_release.py 的上两级即仓库根（worktree 根）。"""
    return pathlib.Path(__file__).resolve().parent.parent


_OFFLINE_PATTERNS = [
    (re.compile(r'<script\b[^>]*?\bsrc\s*=\s*(["\'])(?!data:)([^"\']+)\1', re.I), "script src"),
    (re.compile(r'<link\b[^>]*?\bhref\s*=\s*(["\'])(?!data:)([^"\']+)\1', re.I), "link href"),
    (re.compile(r'<img\b[^>]*?\bsrc\s*=\s*(["\'])(?!data:)([^"\']+)\1', re.I), "img src"),
    (re.compile(r'url\(\s*(["\']?)(?!data:)([^"\')]+)\1\s*\)', re.I), "css url"),
]


def find_offline_violations(html: str) -> list[str]:
    """返回会导致离线依赖的资源引用；普通 <a href> 超链接不算违规。"""
    violations: list[str] = []
    for rx, label in _OFFLINE_PATTERNS:
        for m in rx.finditer(html):
            ref = m.group(2) if m.lastindex and m.lastindex >= 2 else m.group(0)
            violations.append(f"{label}: {str(ref)[:80]}")
    return violations


_HTML_TEMPLATE = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
body { font-family: "Microsoft YaHei", "Segoe UI", system-ui, sans-serif; line-height: 1.75;
       color: #1f2937; max-width: 920px; margin: 0 auto; padding: 32px 24px; background: #ffffff; overflow-wrap: anywhere; }
h1, h2, h3 { line-height: 1.3; color: #1d4ed8; }
h1 { border-bottom: 3px solid #2563eb; padding-bottom: .3em; }
h2 { margin-top: 1.8em; border-left: 5px solid #2563eb; padding-left: .5em; }
code { background: #eff6ff; padding: .15em .4em; border-radius: 4px;
       font-family: Consolas, "Cascadia Code", monospace; font-size: .92em; overflow-wrap: anywhere; }
pre { background: #0f172a; color: #e2e8f0; padding: 16px; border-radius: 8px; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; box-sizing: border-box; }
pre code { background: transparent; color: inherit; padding: 0; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; box-sizing: border-box; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; }
th, td { border: 1px solid #cbd5e1; padding: 8px 12px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { background: #dbeafe; color: #1e3a8a; }
tr:nth-child(even) td { background: #f8fafc; }
blockquote { border-left: 4px solid #93c5fd; margin: 1em 0; padding: .2em 1em;
             color: #475569; background: #f8fafc; }
a { color: #2563eb; }
img { max-width: 100%; height: auto; border: 1px solid #e2e8f0; border-radius: 8px; }
.toc { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 20px; }
@media (max-width: 640px) {
  body { padding: 18px 12px; }
  pre { padding: 12px; }
  th, td { padding: 6px 8px; }
  h1 { font-size: 1.35em; }
  h2 { font-size: 1.15em; }
}
</style>
</head>
<body>
__BODY__
</body>
</html>
"""


def render_markdown_html(md_text: str, *, title: str = "AI 编辑说明书") -> str:
    """把 Markdown 渲染为无外部依赖的独立中文 HTML。"""
    try:
        import markdown  # 构建期依赖：Python-Markdown
    except ImportError as exc:  # pragma: no cover - 环境缺失时的明确报错
        raise BuildError("缺少 Markdown 包；请在构建 venv 中安装 markdown（pip install markdown）") from exc
    body = markdown.markdown(md_text, extensions=MARKDOWN_EXTENSIONS, output_format="html5")
    return _HTML_TEMPLATE.replace("__TITLE__", title).replace("__BODY__", body)


_IMG_SRC_RX = re.compile(r'(<img\b[^>]*?\bsrc\s*=\s*)(["\'])images/([^"\']+?)\2', re.IGNORECASE)
_IMAGE_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml"}


def inline_images(html: str, images_base: pathlib.Path) -> str:
    """把 <img src="images/x.png"> 内联为 data URI；只允许 images/ 下单层文件名。"""
    images_base = pathlib.Path(images_base)

    def repl(m: "re.Match[str]") -> str:
        prefix, quote, name = m.group(1), m.group(2), m.group(3)
        if (not name or name in (".", "..") or "/" in name or chr(92) in name):
            raise BuildError(f"非法图片引用: images/{name}")
        fpath = images_base / "images" / name
        if not fpath.is_file():
            raise BuildError(f"说明书引用的图片不存在: {fpath}")
        data = fpath.read_bytes()
        mime = _IMAGE_MIME.get(fpath.suffix.lower(), "application/octet-stream")
        b64 = base64.b64encode(data).decode("ascii")
        return f"{prefix}{quote}data:{mime};base64,{b64}{quote}"

    return _IMG_SRC_RX.sub(repl, html)


def _png_chunk(ctype: bytes, data: bytes) -> bytes:
    chunk = ctype + data
    return struct.pack(">I", len(data)) + chunk + struct.pack(">I", binascii.crc32(chunk) & 0xFFFFFFFF)


def _encode_rgba(size: int, rgba: bytearray) -> bytes:
    stride = size * 4
    raw = bytearray()
    for y in range(size):
        raw.append(0)  # filter type 0
        start = y * stride
        raw.extend(rgba[start:start + stride])
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    sig = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    return sig + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + _png_chunk(b"IEND", b"")


def _dist_seg(px, py, ax, ay, bx, by) -> float:
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    c1 = vx * wx + vy * wy
    if c1 <= 0:
        return math.hypot(px - ax, py - ay)
    c2 = vx * vx + vy * vy
    if c2 <= c1:
        return math.hypot(px - bx, py - by)
    t = c1 / c2 if c2 else 0.0
    qx, qy = ax + t * vx, ay + t * vy
    return math.hypot(px - qx, py - qy)


def _render_icon(size: int) -> bytes:
    """蓝底白色粗体 V（也像图的边），圆角透明，纯像素绘制。"""
    blue = (37, 99, 235, 255)
    white = (255, 255, 255, 255)
    p0, p1, p2 = (0.30, 0.28), (0.50, 0.74), (0.70, 0.28)
    half = 0.085
    radius = 0.22
    buf = bytearray(size * size * 4)

    def sdf_box(nx, ny):
        qx = abs(nx - 0.5) - (0.5 - radius)
        qy = abs(ny - 0.5) - (0.5 - radius)
        ax = max(qx, 0.0)
        ay = max(qy, 0.0)
        return math.sqrt(ax * ax + ay * ay) + min(max(qx, qy), 0.0) - radius

    for y in range(size):
        ny = (y + 0.5) / size
        for x in range(size):
            nx = (x + 0.5) / size
            if sdf_box(nx, ny) > 0:
                continue  # 圆角外保持透明
            r, g, b, a = blue
            d = min(_dist_seg(nx, ny, p0[0], p0[1], p1[0], p1[1]),
                    _dist_seg(nx, ny, p1[0], p1[1], p2[0], p2[1]))
            if d < half:
                r, g, b, a = white
            i = (y * size + x) * 4
            buf[i:i + 4] = bytes((r, g, b, a))
    return bytes(buf)


def generate_app_icon(path) -> pathlib.Path:
    """在临时/构建目录生成多尺寸 PNG 压缩 ICO（16/32/48/256），不联网。"""
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    sizes = [16, 32, 48, 256]
    images = [(s, _encode_rgba(s, _render_icon(s))) for s in sizes]
    count = len(images)
    header = struct.pack("<HHH", 0, 1, count)
    entries = bytearray()
    blobs = bytearray()
    offset = 6 + 16 * count
    for s, png in images:
        wh = 0 if s >= 256 else s  # ICO 中 256 用 0 表示
        entries += struct.pack("<BBBBHHII", wh, wh, 0, 0, 1, 32, len(png), offset)
        blobs += png
        offset += len(png)
    path.write_bytes(header + bytes(entries) + bytes(blobs))
    return path


def build_pyinstaller_argv(*, python_exe, root, generated_dir, distpath, workpath, specpath,
                          icon=None, include_z3=False, include_symbolic=False, name=APP_NAME, mode="onefile"):
    """构造 PyInstaller 命令行（不执行），便于单元测试与复现。

    mode="onefile"（默认，严格保持原单文件行为）或 "onedir"（免安装文件夹版：
    PyInstaller 6 把依赖放在 EXE 同目录的 _internal/，运行时不解压到临时 TEMP）。
    """
    if mode not in ("onefile", "onedir"):
        raise BuildError(f"未知 PyInstaller 打包模式: {mode}")
    bundle_flag = "--onefile" if mode == "onefile" else "--onedir"
    root = pathlib.Path(root)
    gen = pathlib.Path(generated_dir)
    sep = os.pathsep  # Windows 为 ';'
    entry = root / LAUNCHER_REL
    starter = root / STARTER_REL
    static_dir = root / STATIC_REL
    ai_html = gen / "docs" / "desktop" / "ai.html"
    visual_html = gen / "docs" / "desktop" / "visual.html"

    argv = [
        str(python_exe), "-m", "PyInstaller",
        bundle_flag, "--console", "--hide-console", "hide-early",
        "--name", name,
        "--paths", str(root),
        "--paths", str(root / "src"),
        "--paths", str(root / SKILL_SCRIPTS_REL),
        "--add-data", f"{starter}{sep}desktop",
        "--add-data", f"{ai_html}{sep}docs/desktop",
        "--add-data", f"{visual_html}{sep}docs/desktop",
        "--add-data", f"{static_dir}{sep}vari_ai/app/static",
        "--hidden-import", "tkinter",
        "--hidden-import", "desktop.gui",
        "--hidden-import", "desktop.bridge",
        "--hidden-import", "desktop.library_cli",
        "--hidden-import", "desktop.native_window",
        "--hidden-import", "desktop.local_transport",
        *[item for module in LIVE_FROZEN_HIDDEN_IMPORTS
          for item in ("--hidden-import", module)],
        "--distpath", str(distpath),
        "--workpath", str(workpath),
        "--specpath", str(specpath),
        "--noconfirm",
        "--noupx",  # 即使环境存在 UPX 也不使用（与 BUILD.md 一致）
    ]
    if include_z3:
        argv += ["--collect-all", "z3"]  # z3 可选求解器，含 z3.dll
    if include_symbolic:
        # 由 pyinstaller-hooks-contrib 现有 hook 收集 sympy 子模块/数据，显式 hidden-import 激活；
        # 不对 sympy/mpmath 使用 --collect-all，避免打入测试与冗余数据。
        argv += ["--hidden-import", "sympy"]
        argv += ["--hidden-import", "mpmath"]
    if icon:
        argv += ["--icon", str(icon)]
    argv += [str(entry)]
    return argv


PROBE_SCRIPT = r'''
import sys, json, importlib.util, importlib.metadata as md, pathlib
out = {}
out['python'] = sys.version.split()[0]
out['executable'] = sys.executable
out['base_prefix'] = sys.base_prefix
out['platform'] = sys.platform
specs = {}
for mod in ['PyInstaller', 'markdown', 'z3', 'tkinter', 'sympy', 'mpmath']:
    try:
        specs[mod] = importlib.util.find_spec(mod) is not None
    except Exception:
        specs[mod] = False
out['specs'] = specs
names = ['PyInstaller', 'Markdown', 'z3-solver', 'sympy', 'mpmath', 'pyinstaller-hooks-contrib',
         'altgraph', 'pefile', 'pywin32-ctypes', 'packaging', 'setuptools']
versions = {}
for dist in names:
    try:
        versions[dist] = md.version(dist)
    except Exception:
        pass
out['versions'] = versions
bp = pathlib.Path(sys.base_prefix)
pl = bp / 'LICENSE.txt'
out['python_license'] = str(pl) if pl.is_file() else None
tcl = []
try:
    tclroot = bp / 'tcl'
    if tclroot.is_dir():
        for pat in ['tcl*/license.terms', 'tk*/license.terms']:
            for p in tclroot.glob(pat):
                if p.is_file() and 'demos' not in p.parts:
                    tcl.append(str(p))
except Exception:
    pass
seen = set()
tcl2 = []
for x in tcl:
    if x not in seen:
        seen.add(x)
        tcl2.append(x)
out['tcl_tk_licenses'] = tcl2
dists = {}
for name in versions.keys():
    info = {'version': versions.get(name), 'license_files': [], 'metadata_file': None}
    try:
        dist = md.distribution(name)
        dp = pathlib.Path(dist._path)
        hits = []
        for p in dp.rglob('*'):
            if p.is_file():
                rel = p.relative_to(dp).as_posix().lower()
                if 'licen' in rel or 'copying' in rel or rel.endswith('.terms') or 'exception' in rel:
                    hits.append(str(p))
        info['license_files'] = sorted(set(hits))
        meta = dp / 'METADATA'
        if meta.is_file():
            info['metadata_file'] = str(meta)
    except Exception:
        pass
    dists[name] = info
out['dists'] = dists
print('===VARIAAI_PROBE_JSON===')
print(json.dumps(out, ensure_ascii=False))
print('===END===')
'''


def probe_target_python(runner, python_exe) -> dict:
    """在目标解释器（构建 venv）中探测依赖、版本与许可证位置。"""
    probe_env = dict(os.environ)
    probe_env["PYTHONIOENCODING"] = "utf-8"
    probe_env["PYTHONUTF8"] = "1"
    res = runner(
        [python_exe, "-c", PROBE_SCRIPT],
        capture_output=True, text=True, encoding="utf-8", errors="replace", env=probe_env,
    )
    out = getattr(res, "stdout", "") or ""
    data = None
    if "===VARIAAI_PROBE_JSON===" in out:
        seg = out.split("===VARIAAI_PROBE_JSON===", 1)[1]
        if "===END===" in seg:
            seg = seg.split("===END===", 1)[0]
        try:
            data = json.loads(seg.strip())
        except Exception:
            data = None
    if data is None:
        i, j = out.find("{"), out.rfind("}")
        if 0 <= i < j:
            try:
                data = json.loads(out[i:j + 1])
            except Exception:
                data = None
    if data is None:
        err = getattr(res, "stderr", "") or ""
        rc = getattr(res, "returncode", "?")
        raise BuildError(f"无法从目标解释器获取环境探测结果 (rc={rc}): {err[-800:]}")
    return data


def _safe_name(name: str) -> str:
    return re.sub(r'[^A-Za-z0-9._-]+', '_', name)


def _copy_license(src: pathlib.Path, dest_dir: pathlib.Path, dest_name: str, copied: list) -> None:
    try:
        if src.is_file():
            shutil.copy2(src, dest_dir / dest_name)
            copied.append((dest_name, str(src)))
    except OSError:
        copied.append((dest_name + " (复制失败)", str(src)))


def gather_licenses(dest_dir, probe, root) -> list:
    """把构建环境与随仓库固定的许可收集到 第三方许可/，并写索引；尽力而为，不伪造原文。"""
    dest_dir = pathlib.Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    root = pathlib.Path(root)
    copied = []
    missing = []

    py_lic = probe.get("python_license")
    if py_lic and pathlib.Path(py_lic).is_file():
        _copy_license(pathlib.Path(py_lic), dest_dir, "Python-LICENSE.txt", copied)
    else:
        missing.append("Python (PSF) LICENSE.txt")

    tcl_paths = probe.get("tcl_tk_licenses", []) or []
    used_tcl_names = set()
    for i, tp in enumerate(tcl_paths):
        p = pathlib.Path(tp)
        low = str(p).lower()
        if "tk" in low:
            dname = "Tk-license.terms"
        elif "tcl" in low:
            dname = "Tcl-license.terms"
        else:
            dname = f"Tcl-Tk-license-{i}.terms"
        if dname in used_tcl_names:
            continue
        used_tcl_names.add(dname)
        if p.is_file():
            _copy_license(p, dest_dir, dname, copied)
        else:
            missing.append(f"Tcl/Tk 许可: {tp}")
    if not tcl_paths:
        missing.append("Tcl/Tk license.terms")

    # 随仓库固定的完整离线 Z3 许可（优先于 wheel METADATA 兜底）
    z3_repo = root / Z3_LICENSE_REL
    z3_overridden = z3_repo.is_file()
    if z3_overridden:
        _copy_license(z3_repo, dest_dir, "Z3-LICENSE.txt", copied)
    else:
        missing.append("仓库固定 desktop/Z3-LICENSE.txt")

    dists = probe.get("dists", {}) or {}
    for name, info in dists.items():
        info = info or {}
        safe = _safe_name(name)
        if name == "z3-solver" and z3_overridden:
            continue  # 已有完整 Z3-LICENSE.txt，不再只放 METADATA
        files = info.get("license_files") or []
        got = False
        for lf in files:
            p = pathlib.Path(lf)
            if p.is_file():
                _copy_license(p, dest_dir, f"{safe}-{p.name}", copied)
                got = True
        if not got:
            meta = info.get("metadata_file")
            if meta and pathlib.Path(meta).is_file():
                _copy_license(pathlib.Path(meta), dest_dir, f"{safe}-METADATA.txt", copied)
            elif name == "z3-solver" and not z3_overridden:
                missing.append("z3-solver 许可（wheel 无独立许可，且缺仓库 Z3-LICENSE.txt）")

    versions = probe.get("versions", {}) or {}
    lines = [
        "VariAI 第三方许可与归属说明",
        "=" * 40,
        "",
        f"构建解释器: Python {probe.get('python', '?')} ({probe.get('platform', '?')})",
        "组件版本: " + ", ".join(f"{k} {v}" for k, v in versions.items()),
        "",
        "本目录收录随 VariAI.exe 分发的运行时组件许可，以及本地构建工具链许可；",
        "许可以本机与随仓库固定的原文为准，构建过程不联网获取或更新许可。",
        "",
        "一、许可文件清单",
        "-" * 40,
    ]
    if copied:
        for dname, _src in copied:
            lines.append(f"- {dname}")
    else:
        lines.append("（未收集到许可文件）")
    lines += ["", "二、关键说明", "-" * 40,
        "1. PyInstaller 引导程序例外（Bootloader-exception）：PyInstaller 许可为",
        "   GPLv2-or-later 并附带特殊例外，允许使用 PyInstaller 构建并分发所生成的",
        "   可执行文件（包括非自由/商业程序）。完整条款见 PyInstaller-COPYING.txt。",
        "2. Z3 / z3-solver 为 MIT 许可，Copyright (c) Microsoft Corporation；完整离线",
        "   许可原文见 Z3-LICENSE.txt。若该固定文件缺失，构建环境 METADATA 中的",
        "   “License: MIT License” 仅作兜底归属，成品仍以随附 Z3-LICENSE.txt 为准。",
        "3. Python 为 PSF 许可（Python-LICENSE.txt）；Tcl/Tk 条款见 Tk-license.terms。",
        "4. Markdown（Python-Markdown, BSD-3-Clause）仅为构建期依赖，用于离线生成",
        "   AI编辑说明书.html，不随 EXE 运行时分发；许可见 Markdown-LICENSE.md。",
        ""]
    if missing:
        lines += ["三、未在本机找到的许可（按“以本机可获得内容为准”记录，未伪造原文）", "-" * 40]
        for m in missing:
            lines.append(f"- {m}")
        lines.append("")
    (dest_dir / "许可说明.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return copied


def external_resource_items(*, root, generated_dir):
    """白名单外置用户资源（文件夹/ZIP 根目录可见），不含 EXE 与第三方许可目录。"""
    root = pathlib.Path(root)
    generated_dir = pathlib.Path(generated_dir)
    return [
        ("Starter.json", root / STARTER_REL),
        ("AI编辑说明书.md", root / AI_MD_REL),
        ("AI编辑说明书.html", generated_dir / "docs" / "desktop" / "ai.html"),
        ("人工可视化编辑说明书.html", generated_dir / "docs" / "desktop" / "visual.html"),
        ("快速开始.txt", root / QUICKSTART_REL),
    ]


def copy_resource_items(dest_dir, items):
    """把 (目标文件名, 源路径) 复制进 dest_dir；缺源即失败；只复制白名单，绝不碰 examples。"""
    dest_dir = pathlib.Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    for arcname, src in items:
        src = pathlib.Path(src)
        if not src.is_file():
            raise BuildError(f"缺少打包资源: {src}")
        shutil.copy2(src, dest_dir / arcname)
    return dest_dir


def copy_portable_skills(*, root, stage_top):
    """把 variai-edit 技能白名单复制到 <stage_top>/skills/variai-edit/。

    技能目录整体缺失时返回 skipped（仅旧 fixture 模拟构建/精简检出允许跳过）；
    目录存在时 SKILL.md 与 references/library.md 为必需（实际交付必须含 library.md），
    其余按 references/*.md、scripts/*.py 与三个 examples 白名单复制；缓存与真实模型
    因不在白名单内而天然排除。
    """
    root = pathlib.Path(root)
    stage_top = pathlib.Path(stage_top)
    src = root / SKILL_BUNDLE_REL
    if not src.is_dir():
        return {"skipped": True, "reason": "skill-dir-absent", "files": [], "dest": None}

    for req in SKILL_REQUIRED_FILES:
        if not (src / req).is_file():
            raise BuildError(
                f"技能包不完整，缺少必需文件 {req}: {src}；"
                "实际便携版交付必须包含 SKILL.md 与 references/library.md。"
            )

    dest = stage_top / SKILL_DEST_REL
    dest.mkdir(parents=True, exist_ok=True)
    copied: list[str] = []

    def _copy_rel(rel: pathlib.Path) -> None:
        source = src / rel
        if not source.is_file():
            return
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        copied.append(rel.as_posix())

    _copy_rel(pathlib.Path("SKILL.md"))
    for md in sorted(src.glob(SKILL_REFERENCE_GLOB)):
        _copy_rel(md.relative_to(src))
    for py in sorted(src.glob(SKILL_SCRIPT_GLOB)):
        _copy_rel(py.relative_to(src))
    for ex in SKILL_EXAMPLE_FILES:
        _copy_rel(pathlib.Path("examples") / ex)

    return {"skipped": False, "dest": str(dest), "files": sorted(set(copied))}


def find_forbidden_zip_examples(names, *, top_dir):
    """返回 ZIP 名列表中“未白名单的 examples”条目。

    旧守卫是宽泛的 any("examples" in n)，会误杀技能包自带的
    skills/variai-edit/examples/{branches,parameterized,...}.json。这里仅放行
    技能白名单的三个示例（必须位于 <top>/skills/variai-edit/examples/ 下且为单层文件名），
    其余 examples（应用 examples/model.json、_internal 内第三方 examples、技能目录里的
    非白名单文件如真实模型）仍视为违禁。
    """
    top = str(top_dir).strip("/").replace("\\", "/")
    allowed = {
        f"{top}/skills/variai-edit/examples/{fname}"
        for fname in SKILL_EXAMPLE_FILES
    }
    forbidden = []
    for raw in names:
        normalized = str(raw).replace("\\", "/")
        if "examples" not in normalized:
            continue
        if normalized in allowed:
            continue
        forbidden.append(normalized)
    return forbidden


def stage_release(stage_variai_dir, *, root, generated_dir, exe_path, probe):
    """按白名单把 ZIP/安装目录内容组装到 stage/VariAI/；绝不复制 examples。"""
    stage_variai_dir = pathlib.Path(stage_variai_dir)
    root = pathlib.Path(root)
    generated_dir = pathlib.Path(generated_dir)
    items = [("VariAI.exe", pathlib.Path(exe_path))] + external_resource_items(
        root=root, generated_dir=generated_dir)
    copy_resource_items(stage_variai_dir, items)
    gather_licenses(stage_variai_dir / "第三方许可", probe, root)
    return stage_variai_dir


def make_zip(stage_dir, zip_path, *, top_dir=ZIP_TOP_DIR) -> pathlib.Path:
    """把 stage 目录打成 ZIP，内部固定一层 top_dir/ 目录（默认 VariAI/）。"""
    stage_dir = pathlib.Path(stage_dir)
    zip_path = pathlib.Path(zip_path)
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(stage_dir.rglob("*")):
            if p.is_file():
                rel = p.relative_to(stage_dir).as_posix()
                zf.write(p, f"{top_dir}/{rel}")
    return zip_path


def run_build(argv=None, *, runner=None) -> int:
    parser = argparse.ArgumentParser(prog="build_release",
                                     description="VariAI 单文件 EXE 与用户 ZIP 可复现构建工具")
    parser.add_argument("--repo-root", default=str(default_repo_root()), help="仓库/worktree 根目录")
    parser.add_argument("--python", default=sys.executable, help="构建用目标解释器（干净 venv 的 python.exe）")
    parser.add_argument("--dist-dir", default=None, help="最终产物目录（默认 <root>/dist）")
    parser.add_argument("--build-dir", default=None, help="临时构建缓存目录（默认 <root>/build）")
    parser.add_argument("--name", default=APP_NAME, help="EXE 名称")
    parser.add_argument("--keep-temp", action="store_true", help="保留临时目录以便排查")
    args = parser.parse_args(argv)

    runner = runner or subprocess.run
    root = pathlib.Path(args.repo_root).resolve()
    dist_dir = pathlib.Path(args.dist_dir).resolve() if args.dist_dir else (root / "dist")
    build_dir = pathlib.Path(args.build_dir).resolve() if args.build_dir else (root / "build")
    final_exe_dir = dist_dir / DIST_DIRNAME
    final_zip = dist_dir / ZIP_FILENAME

    tmp = None
    try:
        if not root.is_dir() or not (root / "src").is_dir() or not (root / "desktop").is_dir():
            raise BuildError(f"仓库根结构不正确（缺少 src/ 或 desktop/）: {root}")

        missing = [str(rel) for rel in REQUIRED_SOURCE_RELS if not (root / rel).exists()]
        if missing:
            raise BuildError("缺少构建所需源文件（请在完整 worktree、并行任务产物齐备后构建）:\n  "
                             + "\n  ".join(missing))

        existing = []
        if final_exe_dir.exists():
            existing.append(str(final_exe_dir))
        if final_zip.exists():
            existing.append(str(final_zip))
        if existing:
            raise BuildError("检测到既有成品，拒绝覆盖:\n  " + "\n  ".join(existing)
                             + "\n请先移动/删除旧产物，或用 --dist-dir 指定新的输出目录。")

        build_dir.mkdir(parents=True, exist_ok=True)
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="variai-build-", dir=str(build_dir)))

        probe = probe_target_python(runner, args.python)
        specs = probe.get("specs", {}) or {}
        versions = probe.get("versions", {}) or {}
        if not specs.get("PyInstaller"):
            raise BuildError(f"目标解释器缺少 PyInstaller: {args.python}")
        if not specs.get("markdown"):
            raise BuildError(f"目标解释器缺少 Markdown: {args.python}")
        include_z3 = bool(specs.get("z3"))
        if not include_z3:
            print("警告: 目标解释器未检测到 z3；求解器可选功能不打入 EXE。", file=sys.stderr)
        sympy_ok = bool(specs.get('sympy'))
        mpmath_ok = bool(specs.get('mpmath'))
        include_symbolic = sympy_ok and mpmath_ok
        if not include_symbolic:
            missing_sym = [n for n, ok in (('sympy', sympy_ok), ('mpmath', mpmath_ok)) if not ok]
            print('提示: 未检测到 ' + '、'.join(missing_sym) + '；vari_ai.symbolic 模块本身仍随程序打包，仅基于 SymPy 的可选数学增强在本离线包不可用；基础维度化简与 z3 求解不受影响。需要该增强时安装 symbolic extra 或经外部 PYTHONPATH 提供离线 sympy/mpmath。', file=sys.stderr)
        if not specs.get("tkinter"):
            print("警告: 未检测到 tkinter；GUI 可能无法运行（Windows python.org 通常自带）。", file=sys.stderr)
        print(f"[1/6] 环境 Python {probe.get('python')} | PyInstaller {versions.get('PyInstaller')} "
              f"| Markdown {versions.get('Markdown')} | z3 {versions.get('z3-solver')} | 收集z3={include_z3}")

        gen = tmp / "gen"
        gen_docs = gen / "docs" / "desktop"
        gen_docs.mkdir(parents=True, exist_ok=True)

        ai_html = render_markdown_html((root / AI_MD_REL).read_text(encoding="utf-8"), title="AI 编辑说明书")
        (gen_docs / "ai.html").write_text(ai_html, encoding="utf-8")

        visual_src = root / VISUAL_HTML_REL
        inlined = inline_images(visual_src.read_text(encoding="utf-8"), visual_src.parent)
        violations = find_offline_violations(inlined)
        if violations:
            raise BuildError("人工可视化说明书仍引用外部资源，无法离线打包: " + "; ".join(violations[:5]))
        (gen_docs / "visual.html").write_text(inlined, encoding="utf-8")
        print("[2/6] 已离线生成 ai.html 与 visual.html（图片内联、无外部依赖）")

        icon_arg = None
        try:
            icon_path = tmp / "variai.ico"
            generate_app_icon(icon_path)
            icon_arg = icon_path
        except Exception as exc:  # 图标为增强项，失败不阻断构建
            print(f"警告: 图标生成失败，继续无图标构建: {exc}", file=sys.stderr)

        pyi_argv = build_pyinstaller_argv(
            python_exe=args.python, root=root, generated_dir=gen,
            distpath=tmp / "pydist", workpath=tmp / "pybuild", specpath=tmp,
            icon=icon_arg, include_z3=include_z3, include_symbolic=include_symbolic, name=args.name)
        print("[3/6] 运行 PyInstaller onefile（--console --hide-console hide-early，不使用 UPX）...")
        res = runner(pyi_argv)
        rc = getattr(res, "returncode", 0)
        if rc != 0:
            err = getattr(res, "stderr", "") or getattr(res, "stdout", "") or ""
            raise BuildError(f"PyInstaller 构建失败 (exit {rc}):\n{str(err)[-2000:]}")

        built_exe = tmp / "pydist" / f"{args.name}.exe"
        if not built_exe.is_file() or built_exe.stat().st_size == 0:
            raise BuildError(f"PyInstaller 未产出有效 EXE: {built_exe}")
        print("[4/6] EXE 构建完成，按白名单组装用户目录 ...")

        stage_variai = tmp / "stage" / ZIP_TOP_DIR
        stage_release(stage_variai, root=root, generated_dir=gen, exe_path=built_exe, probe=probe)

        zip_tmp = tmp / ZIP_FILENAME
        make_zip(stage_variai, zip_tmp)
        with zipfile.ZipFile(zip_tmp) as zf:
            names = zf.namelist()
        if not names or not all(n.startswith(ZIP_TOP_DIR + "/") for n in names):
            raise BuildError("ZIP 内部布局校验失败（应统一在 VariAI/ 下）")
        if any("examples" in n.replace("\\", "/") for n in names):
            raise BuildError("内部错误: ZIP 混入 examples，已中止")
        print("[5/6] ZIP 组装并校验完成，提升到 dist ...")

        if final_exe_dir.exists() or final_zip.exists():
            raise BuildError("构建期间最终产物路径被占用，拒绝覆盖；临时目录: " + str(tmp))

        dist_dir.mkdir(parents=True, exist_ok=True)
        shutil.move(str(stage_variai), str(final_exe_dir))
        shutil.move(str(zip_tmp), str(final_zip))
        print("[6/6] 完成:")
        print("  安装包目录: " + str(final_exe_dir))
        print("  用户 ZIP : " + str(final_zip))
        return 0
    except BuildError as exc:
        print("[构建失败] " + str(exc), file=sys.stderr)
        return 2
    finally:
        if tmp is not None and not getattr(args, "keep_temp", False):
            shutil.rmtree(tmp, ignore_errors=True)


def main(argv=None, *, runner=None) -> int:
    return run_build(argv, runner=runner)


if __name__ == "__main__":
    raise SystemExit(run_build())
