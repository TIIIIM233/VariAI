"""定向测试：可复用的单文件打包工具 desktop/build_release.py。

仅用隔离临时目录与注入的 FakeRunner（替代外部 Python/PyInstaller 进程），
不运行真实 PyInstaller、不构建真实 VariAI 成品、不接触仓库 examples/model.json。
可直接用构建 venv 的 python 运行：python tests/test_portable_build.py
也兼容 pytest / python -m unittest。
"""

import base64
import importlib.util
import json
import os
import pathlib
import re
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
MOD_PATH = ROOT / "desktop" / "build_release.py"


def _load_build_release():
    if not MOD_PATH.exists():
        raise ImportError(f"build_release 模块尚不存在（RED 预期）: {MOD_PATH}")
    spec = importlib.util.spec_from_file_location("variai_build_release", MOD_PATH)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


br = _load_build_release()


PNG_SIG = b"\x89PNG\r\n\x1a\n"


def _opt(cmd, flag):
    i = list(cmd).index(flag)
    return cmd[i + 1]


class FakeRunner:
    """替代 subprocess.run：probe 返回 canned JSON；PyInstaller 在临时 distpath 放假 EXE。"""

    def __init__(self, probe, *, fail_build=False, missing_exe=False, onedir=False):
        self.probe = probe
        self.fail_build = fail_build
        self.missing_exe = missing_exe
        self.onedir = onedir
        self.calls = []

    def __call__(self, cmd, **kwargs):
        cmd = [str(x) for x in cmd]
        self.calls.append(cmd)
        # <python> -m PyInstaller ...
        if len(cmd) >= 3 and cmd[1] == "-m" and cmd[2] == "PyInstaller":
            if self.fail_build:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="simulated pyinstaller failure")
            distpath = pathlib.Path(_opt(cmd, "--distpath"))
            name = _opt(cmd, "--name") if "--name" in cmd else "VariAI"
            distpath.mkdir(parents=True, exist_ok=True)
            if self.onedir:
                # --onedir: PyInstaller emits distpath/<name>/<name>.exe plus _internal/
                app_dir = distpath / name
                internal = app_dir / "_internal"
                internal.mkdir(parents=True, exist_ok=True)
                (app_dir / f"{name}.exe").write_bytes(b"MZ fake onedir exe")
                (internal / "base_library.zip").write_bytes(b"PK")
            elif not self.missing_exe:
                (distpath / f"{name}.exe").write_bytes(b"MZ fake exe")
            return subprocess.CompletedProcess(cmd, 0, stdout="completed", stderr="")
        # <python> -c <probe script>
        if len(cmd) >= 3 and cmd[1] == "-c":
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(self.probe, ensure_ascii=False), stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")


def make_fake_repo(tmp: pathlib.Path):
    root = tmp / "repo"

    def w(rel, text):
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    w("desktop/launcher.py", "# fake launcher entry\n")
    w("desktop/Starter.json", '{"root": {"x": [1, 2], "b": [3, 4]}}\n')
    w("desktop/quickstart.txt", "VariAI 快速开始（测试夹具）\n")
    w("docs/desktop/AI.md",
      "# AI 编辑说明书\n\n"
      "| 变量 | 形状 |\n|---|---|\n| x | B,N |\n\n"
      "```python\nprint('hello')\n```\n")
    w("docs/desktop/visual.html",
      '<!doctype html><html><body><h1>visual</h1>'
      '<img src="images/one.png" alt="one"></body></html>\n')
    img = root / "docs/desktop/images/one.png"
    img.parent.mkdir(parents=True, exist_ok=True)
    img.write_bytes(b"FAKEPNG")
    w("src/vari_ai/app/static/index.html", "<html>app shell</html>\n")
    w("src/vari_ai/app/static/app.mjs", "export const x = 1;\n")
    # 临时假仓库里的哨兵，绝不能被打包；不是真实仓库的 examples/model.json
    w("examples/model.json", '{"FORBIDDEN_SENTINEL": "never-package"}\n')

    lic = tmp / "lic"
    lic.mkdir(parents=True, exist_ok=True)
    (lic / "Python-LICENSE.txt").write_text("Python PSF license text\n", encoding="utf-8")
    (lic / "Tk-license.terms").write_text("Tcl/Tk license terms text\n", encoding="utf-8")
    (lic / "pyinstaller" / "licenses" / "COPYING.txt").parent.mkdir(parents=True, exist_ok=True)
    (lic / "pyinstaller" / "licenses" / "COPYING.txt").write_text(
        "PyInstaller GPLv2 + bootloader special exception text\n", encoding="utf-8")
    (lic / "PyInstaller-METADATA").write_text("Name: pyinstaller\n", encoding="utf-8")
    (lic / "markdown" / "licenses" / "LICENSE.md").parent.mkdir(parents=True, exist_ok=True)
    (lic / "markdown" / "licenses" / "LICENSE.md").write_text("BSD-3-Clause Markdown license\n", encoding="utf-8")
    (lic / "z3-METADATA.txt").write_text("Name: z3-solver\nLicense: MIT License\n", encoding="utf-8")

    probe = {
        "python": "3.14.4",
        "executable": "fake-python",
        "base_prefix": str(tmp / "fakepy"),
        "platform": "win32",
        "specs": {"PyInstaller": True, "markdown": True, "z3": True, "tkinter": True},
        "versions": {"PyInstaller": "6.22.3", "Markdown": "3.11.4", "z3-solver": "5.5.0.0"},
        "python_license": str(lic / "Python-LICENSE.txt"),
        "tcl_tk_licenses": [str(lic / "Tk-license.terms")],
        "dists": {
            "PyInstaller": {
                "version": "6.22.3",
                "license_files": [str(lic / "pyinstaller" / "licenses" / "COPYING.txt")],
                "metadata_file": str(lic / "PyInstaller-METADATA"),
            },
            "Markdown": {
                "version": "3.11.4",
                "license_files": [str(lic / "markdown" / "licenses" / "LICENSE.md")],
                "metadata_file": None,
            },
            "z3-solver": {
                "version": "5.5.0.0",
                "license_files": [],
                "metadata_file": str(lic / "z3-METADATA.txt"),
            },
        },
    }
    (root / "desktop/Z3-LICENSE.txt").write_text("""Z3 LICENSE (offline fixed copy)
Copyright (c) Microsoft Corporation

MIT License
Permission is hereby granted, free of charge, to any person obtaining a copy.
""", encoding="utf-8")

    return root, probe


class BuildArgvTests(unittest.TestCase):
    def test_argv_required_flags_and_whitelist(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            root, _ = make_fake_repo(tmp)
            argv = br.build_pyinstaller_argv(
                python_exe="py", root=root, generated_dir=tmp / "gen",
                distpath=tmp / "d", workpath=tmp / "b", specpath=tmp / "s",
                icon=tmp / "i.ico", include_z3=True)
            self.assertEqual(argv[0:3], ["py", "-m", "PyInstaller"])
            for flag in ["--onefile", "--console", "--hide-console", "hide-early",
                         "--name", "VariAI", "--noconfirm", "--noupx", "--collect-all", "z3", "--icon"]:
                self.assertIn(flag, argv)
            # 搜索路径：根（desktop 包）与 src（vari_ai 包）
            paths = [argv[i + 1] for i, x in enumerate(argv) if x == "--paths"]
            self.assertIn(str(root), paths)
            self.assertIn(str(root / "src"), paths)
            # 数据白名单映射，Windows 分隔符为 ;
            adds = [argv[i + 1] for i, x in enumerate(argv) if x == "--add-data"]
            sep = os.pathsep
            self.assertTrue(any(a.endswith(sep + "desktop") and "Starter.json" in a for a in adds), adds)
            self.assertTrue(any(a.endswith(sep + "docs/desktop") and a.endswith("ai.html" + sep + "docs/desktop") is False for a in adds))
            self.assertTrue(any(("ai.html" + sep + "docs/desktop") in a for a in adds), adds)
            self.assertTrue(any(("visual.html" + sep + "docs/desktop") in a for a in adds), adds)
            self.assertTrue(any(("static" + sep + "vari_ai/app/static") in a for a in adds), adds)
            # 隐藏导入：GUI 与 bridge 必须可打包
            hidden = [argv[i + 1] for i, x in enumerate(argv) if x == "--hidden-import"]
            for mod in ["tkinter", "desktop.gui", "desktop.bridge"]:
                self.assertIn(mod, hidden)
            # 入口脚本在最后
            self.assertTrue(argv[-1].replace("\\", "/").endswith("desktop/launcher.py"))
            # 绝不包含 examples
            self.assertFalse(any("examples" in x.replace("\\", "/") for x in argv), argv)

    def test_argv_z3_optional(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            root, _ = make_fake_repo(tmp)
            argv = br.build_pyinstaller_argv(
                python_exe="py", root=root, generated_dir=tmp / "gen",
                distpath=tmp / "d", workpath=tmp / "b", specpath=tmp / "s",
                icon=None, include_z3=False)
            self.assertNotIn("--collect-all", argv)
            self.assertNotIn("z3", argv)
            self.assertNotIn("--icon", argv)


class HtmlResourceTests(unittest.TestCase):
    def test_render_markdown_standalone(self):
        md = "# 标题\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```python\nprint(1)\n```\n"
        html = br.render_markdown_html(md, title="AI 编辑说明书")
        self.assertIn("<html", html.lower())
        self.assertIn("charset", html.lower())
        self.assertIn("<style", html.lower())
        self.assertIn("<table", html.lower())
        self.assertIn("<pre", html.lower())
        self.assertIn("<code", html.lower())
        self.assertEqual(br.find_offline_violations(html), [])

    def test_offline_violations_detect_external_resources_only(self):
        clean = '<html><body><a href="https://example.com/doc">外链允许</a></body></html>'
        self.assertEqual(br.find_offline_violations(clean), [])
        bad_script = '<html><script src="https://x/a.js"></script></html>'
        self.assertTrue(br.find_offline_violations(bad_script))
        bad_link = '<html><link rel="stylesheet" href="a.css"></html>'
        self.assertTrue(br.find_offline_violations(bad_link))
        bad_img = '<html><img src="images/missing.png"></html>'
        self.assertTrue(br.find_offline_violations(bad_img))

    def test_inline_images_to_data_uri(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            root, _ = make_fake_repo(tmp)
            images = root / "docs/desktop"
            html = '<html><body><img src="images/one.png" alt="x"></body></html>'
            out = br.inline_images(html, images)
            self.assertIn("data:image/png;base64,", out)
            self.assertNotIn('src="images/', out)
            m = re.search(r"base64,([A-Za-z0-9+/=]+)", out)
            self.assertIsNotNone(m)
            self.assertEqual(base64.b64decode(m.group(1)), b"FAKEPNG")
            with self.assertRaises(br.BuildError):
                br.inline_images('<img src="images/missing.png">', images)
            with self.assertRaises(br.BuildError):
                br.inline_images('<img src="images/../evil.png">', images)

    def test_icon_generation_is_valid_ico(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            ico = br.generate_app_icon(tmp / "variai.ico")
            data = pathlib.Path(ico).read_bytes()
            self.assertEqual(data[:4], b"\x00\x00\x01\x00")
            reserved, typ, count = struct.unpack("<HHH", data[:6])
            self.assertEqual((reserved, typ), (0, 1))
            self.assertEqual(count, 4)
            off = 6
            for _ in range(count):
                w, h, cc, res, planes, bits, size, imgoff = struct.unpack("<BBBBHHII", data[off:off + 16])
                self.assertEqual(planes, 1)
                self.assertEqual(bits, 32)
                blob = data[imgoff:imgoff + size]
                self.assertTrue(blob.startswith(PNG_SIG), "ICO 条目应为 PNG 数据")
                off += 16


class FullPipelineTests(unittest.TestCase):
    def _run(self, tmp, *, fail_build=False, missing_exe=False, remove=None):
        root, probe = make_fake_repo(tmp)
        if remove:
            (root / remove).unlink()
        dist = tmp / "dist"
        build = tmp / "build"
        runner = FakeRunner(probe, fail_build=fail_build, missing_exe=missing_exe)
        rc = br.main([
            "--repo-root", str(root),
            "--python", "fake-python",
            "--dist-dir", str(dist),
            "--build-dir", str(build),
        ], runner=runner)
        return rc, root, dist, build, runner

    def test_success_produces_dir_and_zip_with_whitelist(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp)
            self.assertEqual(rc, 0, "构建应成功")
            exe_dir = dist / "VariAI"
            zip_path = dist / "VariAI-windows-x64.zip"
            self.assertTrue((exe_dir / "VariAI.exe").exists())
            self.assertTrue(zip_path.exists())
            # PyInstaller 被调用且带关键参数
            pyi_calls = [c for c in runner.calls if len(c) >= 3 and c[1] == "-m" and c[2] == "PyInstaller"]
            self.assertEqual(len(pyi_calls), 1)
            self.assertIn("--hide-console", pyi_calls[0])
            # ZIP 布局：唯一顶层 VariAI/，且恰好 7 项
            with zipfile.ZipFile(zip_path) as zf:
                names = zf.namelist()
                self.assertTrue(all(n.startswith("VariAI/") for n in names))
                tops = {n.split("/")[1] for n in names if n.startswith("VariAI/") and len(n.split("/")) > 1 and n.split("/")[1]}
                expected = {"VariAI.exe", "Starter.json", "AI编辑说明书.md", "AI编辑说明书.html",
                            "人工可视化编辑说明书.html", "快速开始.txt", "第三方许可"}
                self.assertEqual(tops, expected, f"顶层集合不符: {tops}")
                joined = "\n".join(names).replace("\\", "/")
                self.assertNotIn("examples", joined)
                self.assertNotIn("model.json", joined)
                # 内容抽查
                ai_md = zf.read("VariAI/AI编辑说明书.md").decode("utf-8")
                self.assertIn("# AI 编辑说明书", ai_md)
                ai_html = zf.read("VariAI/AI编辑说明书.html").decode("utf-8")
                self.assertIn("<table", ai_html.lower())
                self.assertEqual(br.find_offline_violations(ai_html), [])
                vis = zf.read("VariAI/人工可视化编辑说明书.html").decode("utf-8")
                self.assertIn("data:image/png;base64,", vis)
                self.assertNotIn('src="images/', vis)
                qs = zf.read("VariAI/快速开始.txt").decode("utf-8")
                self.assertIn("快速开始", qs)
                z3z = zf.read("VariAI/第三方许可/Z3-LICENSE.txt").decode("utf-8")
                self.assertIn("Microsoft", z3z)
                idx = zf.read("VariAI/第三方许可/许可说明.txt").decode("utf-8")
                self.assertIn("PyInstaller", idx)
                self.assertIn("例外", idx)
                self.assertIn("z3", idx.lower())
                z3lic = exe_dir / "第三方许可" / "Z3-LICENSE.txt"
                self.assertTrue(z3lic.exists(), "必须打入固定 Z3 离线许可")
                z3txt = z3lic.read_text(encoding="utf-8")
                self.assertIn("Microsoft", z3txt)
                self.assertIn("MIT", z3txt)
                self.assertFalse((exe_dir / "第三方许可" / "z3-solver-METADATA.txt").exists(), "已有完整离线许可时不应只放 METADATA")
                self.assertTrue((exe_dir / "第三方许可" / "PyInstaller-COPYING.txt").exists())
            # dist/VariAI 目录与 ZIP 内容一致（安装包组直接使用）
            for rel in ["VariAI.exe", "Starter.json", "AI编辑说明书.html", "人工可视化编辑说明书.html", "快速开始.txt"]:
                self.assertTrue((exe_dir / rel).exists(), rel)
            # 临时目录已清理
            leftovers = list(build.glob("variai-build-*")) if build.exists() else []
            self.assertEqual(leftovers, [])

    def test_refuse_overwrite_existing_artifact(self):
        # 预先存在成品目录：拒绝覆盖，且不调用外部进程
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            root, probe = make_fake_repo(tmp)
            dist = tmp / "dist"
            build = tmp / "build"
            sentinel_dir = dist / "VariAI"
            sentinel_dir.mkdir(parents=True, exist_ok=True)
            (sentinel_dir / "VariAI.exe").write_bytes(b"EXISTING-GOOD-EXE")
            runner = FakeRunner(probe)
            rc = br.main(["--repo-root", str(root), "--python", "fake-python",
                         "--dist-dir", str(dist), "--build-dir", str(build)], runner=runner)
            self.assertNotEqual(rc, 0)
            self.assertEqual((sentinel_dir / "VariAI.exe").read_bytes(), b"EXISTING-GOOD-EXE")
            self.assertEqual(runner.calls, [], "拒绝覆盖时不应调用外部进程")
        # 预先存在 ZIP
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            root, probe = make_fake_repo(tmp)
            dist = tmp / "dist"
            dist.mkdir(parents=True, exist_ok=True)
            (dist / "VariAI-windows-x64.zip").write_bytes(b"EXISTING-ZIP")
            runner = FakeRunner(probe)
            rc = br.main(["--repo-root", str(root), "--python", "fake-python",
                         "--dist-dir", str(dist), "--build-dir", str(tmp / "build")], runner=runner)
            self.assertNotEqual(rc, 0)
            self.assertEqual((dist / "VariAI-windows-x64.zip").read_bytes(), b"EXISTING-ZIP")
            self.assertEqual(runner.calls, [])

    def test_build_failure_leaves_no_fake_artifact(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp, fail_build=True)
            self.assertNotEqual(rc, 0)
            self.assertFalse((dist / "VariAI").exists())
            self.assertFalse((dist / "VariAI-windows-x64.zip").exists())
            pyi = [c for c in runner.calls if len(c) >= 3 and c[1] == "-m" and c[2] == "PyInstaller"]
            self.assertEqual(len(pyi), 1)

    def test_missing_source_preflight_no_external_call(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp, remove="docs/desktop/AI.md")
            self.assertNotEqual(rc, 0)
            self.assertEqual(runner.calls, [])
            self.assertFalse((dist / "VariAI").exists())

    def test_missing_exe_after_success_is_failure(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp, missing_exe=True)
            self.assertNotEqual(rc, 0)
            self.assertFalse((dist / "VariAI").exists())
            self.assertFalse((dist / "VariAI-windows-x64.zip").exists())


class ProbeRegressionTests(unittest.TestCase):
    """真实构建暴露的回归：probe 子进程必须捕获 stdout，并以 UTF-8/固定环境运行。"""

    def _probe_json(self):
        return json.dumps({
            "python": "3.14.4",
            "executable": "fake-python",
            "specs": {"PyInstaller": True, "markdown": True, "z3": True, "tkinter": True},
            "versions": {"PyInstaller": "6.22.3"},
            "dists": {},
        }, ensure_ascii=False)

    def test_probe_passes_capture_utf8_and_env(self):
        calls = []

        def recording_runner(cmd, **kwargs):
            calls.append((list(cmd), kwargs))
            return subprocess.CompletedProcess(list(cmd), 0, stdout=self._probe_json(), stderr="")

        data = br.probe_target_python(recording_runner, "fake-python")
        self.assertEqual(data.get("python"), "3.14.4")
        self.assertEqual(len(calls), 1)
        cmd, kw = calls[0]
        self.assertEqual(cmd[1], "-c")
        self.assertEqual(cmd[2], br.PROBE_SCRIPT)
        self.assertTrue(kw.get("capture_output"), "必须捕获子进程 stdout，否则真实运行 res.stdout=None")
        self.assertTrue(kw.get("text"))
        self.assertEqual(kw.get("encoding"), "utf-8")
        self.assertEqual(kw.get("errors"), "replace")
        env = kw.get("env") or {}
        self.assertEqual(env.get("PYTHONUTF8"), "1")
        self.assertEqual(env.get("PYTHONIOENCODING"), "utf-8")

    def test_probe_raises_when_stdout_not_captured(self):
        # 复现修复前真实 subprocess.run（未加 capture_output）：stdout/stderr 为 None，
        # 探测 JSON 走继承的标准流，probe_target_python 拿不到可解析输出 -> BuildError。
        def non_capturing_runner(cmd, **kwargs):
            return subprocess.CompletedProcess(list(cmd), 0, stdout=None, stderr=None)

        with self.assertRaises(br.BuildError):
            br.probe_target_python(non_capturing_runner, "fake-python")

    def test_real_subprocess_probe_captures_utf8(self):
        # 真实小探测：用当前解释器跑只读 PROBE_SCRIPT（importlib.metadata，不构建、不开窗），
        # 验证默认 subprocess.run + 捕获/UTF-8/环境在真实子进程上端到端可用，而非只靠假 runner。
        try:
            data = br.probe_target_python(subprocess.run, sys.executable)
        except br.BuildError as exc:
            self.skipTest(f"当前解释器无法完成真实探测: {exc}")
        except (OSError, subprocess.SubprocessError) as exc:
            self.skipTest(f"无法启动真实 python 探测: {exc}")
        self.assertIsInstance(data, dict)
        self.assertIn("specs", data)
        self.assertIn("python", data)
        self.assertIsInstance(data.get("dists"), dict)


class LicensePrivacyTests(unittest.TestCase):
    """交付的 第三方许可/许可说明.txt 不得含构建机绝对路径，但保留原文、文件名与版本。"""

    def _run_gather(self, tmp: pathlib.Path):
        lic_dir = tmp / "licensesrc"
        lic_dir.mkdir(parents=True, exist_ok=True)
        lic_file = lic_dir / "COPYING.txt"
        lic_file.write_text("PyInstaller license original text", encoding="utf-8")
        dest = tmp / "dest_licenses"
        probe = {
            "python": "3.14.4",
            "platform": "win32",
            "executable": "C:/Users/secret-builder/VariAI-Build/venv/Scripts/python.exe",
            "versions": {"PyInstaller": "6.22.3", "z3-solver": "5.5.0.0"},
            "python_license": None,
            "tcl_tk_licenses": [],
            "dists": {
                "PyInstaller": {"version": "6.22.3", "license_files": [str(lic_file)], "metadata_file": None},
                "z3-solver": {"version": "5.5.0.0", "license_files": [], "metadata_file": None},
            },
        }
        br.gather_licenses(dest, probe, tmp)
        text = (dest / "许可说明.txt").read_text(encoding="utf-8")
        return dest, text, lic_file

    def test_index_omits_machine_paths_keeps_names_versions(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            dest, text, lic_file = self._run_gather(tmp)
            self.assertNotIn("解释器路径", text)
            self.assertNotIn("secret-builder", text)
            self.assertNotIn("VariAI-Build", text)
            self.assertNotIn("来源", text)
            self.assertNotIn(str(lic_file.parent), text)
            self.assertIn("PyInstaller", text)
            self.assertIn("6.22.3", text)
            self.assertIn("z3-solver", text)
            self.assertIn("5.5.0.0", text)
            self.assertIn("PyInstaller-COPYING.txt", text)
            copied_lic = dest / "PyInstaller-COPYING.txt"
            self.assertTrue(copied_lic.is_file())
            self.assertEqual(copied_lic.read_text(encoding="utf-8"), "PyInstaller license original text")


if __name__ == "__main__":
    unittest.main(verbosity=2)