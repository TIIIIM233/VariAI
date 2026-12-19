"""onedir 免安装文件夹版构建工具 desktop/build_portable_dir.py 的定向测试。

用临时假仓库与 OnedirRunner / QuietCscRunner（替代真实 PyInstaller、csc 进程），
不运行真实构建、不执行任何应用 EXE、不接触仓库 examples/model.json。
可直接：python tests/test_portable_dir.py
"""

import contextlib
import io
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
import zipfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
DESKTOP = ROOT / "desktop"
sys.path.insert(0, str(DESKTOP))
sys.path.insert(0, str(HERE))

import build_release as br  # noqa: E402
import build_portable_dir as bp  # noqa: E402
from test_portable_build import make_fake_repo  # noqa: E402


QUIET_REL = pathlib.Path("desktop") / "webview" / "QuietStart.cs"
HOST_REL = pathlib.Path("desktop") / "webview" / "Window.cs"


def _opt(cmd, flag):
    cmd = list(cmd)
    if flag in cmd:
        i = cmd.index(flag)
        return cmd[i + 1] if i + 1 < len(cmd) else None
    return None


def add_quiet_source(root):
    path = pathlib.Path(root) / QUIET_REL
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "// synthetic quiet bootstrap fixture, not the shipping source\n"
        "namespace VariAI { static class QuietEntry { static void Main() { } } }\n",
        encoding="utf-8")
    return path


def add_host_source(root):
    path = pathlib.Path(root) / HOST_REL
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        "// synthetic host fixture, not the shipping source\n"
        "namespace VariAI { static class HostEntry { static void Main() { } } }\n",
        encoding="utf-8")
    return path


class OnedirRunner:
    def __init__(self, probe, *, fail_build=False):
        self.probe = probe
        self.fail_build = fail_build
        self.calls = []

    def __call__(self, cmd, **kwargs):
        cmd = [str(x) for x in cmd]
        self.calls.append(cmd)
        if len(cmd) >= 3 and cmd[1] == "-c":
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(self.probe, ensure_ascii=False), stderr="")
        if len(cmd) >= 3 and cmd[1] == "-m" and cmd[2] == "PyInstaller":
            if self.fail_build:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="simulated onedir failure")
            distpath = pathlib.Path(_opt(cmd, "--distpath"))
            name = _opt(cmd, "--name") or "VariAI"
            app = distpath / name
            internal = app / "_internal"
            internal.mkdir(parents=True, exist_ok=True)
            (app / f"{name}.exe").write_bytes(b"MZ onedir fake")
            (internal / "base_library.zip").write_bytes(b"PK")
            static_dir = internal / "vari_ai" / "app" / "static"
            static_dir.mkdir(parents=True, exist_ok=True)
            (static_dir / "index.html").write_text("<html></html>", encoding="utf-8")
            return subprocess.CompletedProcess(cmd, 0, stdout="completed", stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")


class QuietCscRunner(OnedirRunner):
    """在假 PyInstaller 之外，对 /target:winexe 的 csc 调用写出 /out 假文件。"""

    def __init__(self, probe, *, fail_csc=False, no_gui_exe=False, cli_name="VariAI.CLI.exe", **kwargs):
        super().__init__(probe, **kwargs)
        self.fail_csc = fail_csc
        self.no_gui_exe = no_gui_exe
        self.cli_name = cli_name
        self.csc_calls = []
        self.cli_present_at_csc = []

    def __call__(self, cmd, **kwargs):
        cmd = [str(x) for x in cmd]
        if "/target:winexe" in cmd:
            self.calls.append(cmd)
            self.csc_calls.append(cmd)
            out_arg = next((a for a in cmd if a.startswith("/out:")), None)
            out = pathlib.Path(out_arg.split(":", 1)[1]) if out_arg else None
            if out is not None:
                self.cli_present_at_csc.append((out.parent / self.cli_name).is_file())
            if self.fail_csc:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="simulated quiet csc failure")
            if not self.no_gui_exe and out is not None:
                out.write_bytes(b"MZ fake quiet GUI exe")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        return super().__call__(cmd, **kwargs)


class PortableDirTests(unittest.TestCase):
    def _run(self, tmp, *, fail_build=False, precreate=None, quiet=False, host=False,
             runner_cls=OnedirRunner, name=None, runner_kwargs=None, seed_old_other=False):
        root, probe = make_fake_repo(tmp)
        if quiet:
            add_quiet_source(root)
        if host:
            add_host_source(root)
        dist = tmp / "dist"
        build = tmp / "build"
        if precreate == "dir":
            d = dist / bp.PORTABLE_DIRNAME
            d.mkdir(parents=True, exist_ok=True)
            (d / "VariAI.exe").write_bytes(b"OLD")
        if precreate == "zip":
            dist.mkdir(parents=True, exist_ok=True)
            (dist / bp.PORTABLE_ZIP_FILENAME).write_bytes(b"OLDZIP")
        if seed_old_other:
            dist.mkdir(parents=True, exist_ok=True)
            (dist / "old-artifact.txt").write_bytes(b"OLD-OTHER")
        runner = runner_cls(probe, fail_build=fail_build, **(runner_kwargs or {}))
        argv = ["--repo-root", str(root), "--python", "fake-python",
                "--dist-dir", str(dist), "--build-dir", str(build)]
        if name is not None:
            argv += ["--name", name]
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            rc = bp.run_portable_build(argv, runner=runner)
        self.last_stderr = stderr.getvalue()
        return rc, root, dist, build, runner

    def _pyinstaller_calls(self, runner):
        return [c for c in runner.calls
                if len(c) >= 3 and c[1] == "-m" and c[2] == "PyInstaller"]

    def test_onedir_success_layout_zip_reminder(self):
        """旧 fixture（无 QuietStart/宿主）：保留 CLI，命名为 <name>.CLI.exe，不硬失败。"""
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp)
            self.assertEqual(rc, 0, self.last_stderr)
            pyi = self._pyinstaller_calls(runner)
            self.assertEqual(len(pyi), 1)
            self.assertIn("--onedir", pyi[0])
            self.assertNotIn("--onefile", pyi[0])
            self.assertIn("--noupx", pyi[0])
            self.assertIn("--collect-all", pyi[0])
            self.assertIn("z3", pyi[0])
            self.assertEqual(_opt(pyi[0], "--name"), "VariAI.CLI")
            self.assertEqual([c for c in runner.calls if "/target:winexe" in c], [])

            final = dist / bp.PORTABLE_DIRNAME
            self.assertTrue((final / "VariAI.CLI.exe").is_file())
            self.assertFalse((final / "VariAI.exe").exists(), "旧 fixture 无 QuietStart 时不应伪造图形入口")
            self.assertEqual((final / "VariAI.CLI.exe").read_bytes(), b"MZ onedir fake")
            self.assertTrue((final / "_internal").is_dir())
            self.assertTrue((final / "_internal" / "base_library.zip").is_file())
            for rel in ["Starter.json", "AI编辑说明书.md", "AI编辑说明书.html",
                        "人工可视化编辑说明书.html", "快速开始.txt"]:
                self.assertTrue((final / rel).is_file(), rel)
            self.assertTrue((final / "第三方许可" / "许可说明.txt").is_file())
            self.assertTrue((final / "第三方许可" / "Z3-LICENSE.txt").is_file())

            qs = (final / "快速开始.txt").read_text(encoding="utf-8")
            self.assertIn("保留整个 VariAI-Portable 文件夹", qs)
            self.assertIn("快捷方式", qs)
            src_qs = (root / "desktop" / "quickstart.txt").read_text(encoding="utf-8")
            self.assertNotIn("免安装文件夹版", src_qs)

            zpath = dist / bp.PORTABLE_ZIP_FILENAME
            self.assertTrue(zpath.is_file())
            with zipfile.ZipFile(zpath) as zf:
                names = zf.namelist()
            self.assertTrue(all(n.startswith(bp.PORTABLE_TOP + "/") for n in names))
            self.assertIn("VariAI-Portable/VariAI.CLI.exe", names)
            self.assertNotIn("VariAI-Portable/VariAI.exe", names)
            self.assertTrue(any(n.startswith("VariAI-Portable/_internal/") for n in names))
            self.assertFalse(any("examples" in n for n in names))
            self.assertFalse(any(n.endswith(".cs") or n.endswith(".manifest") for n in names))
            self.assertEqual(list(build.glob("variai-portable-*")), [])

    def test_quiet_start_compiled_at_root_after_cli_staged(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp, quiet=True, runner_cls=QuietCscRunner)
            self.assertEqual(rc, 0, self.last_stderr)
            pyi = self._pyinstaller_calls(runner)
            self.assertEqual(len(pyi), 1)
            self.assertEqual(_opt(pyi[0], "--name"), "VariAI.CLI")
            self.assertEqual(len(runner.csc_calls), 1)
            csc = runner.csc_calls[0]
            self.assertIn("/nologo", csc)
            self.assertIn("/target:winexe", csc)
            self.assertIn("/platform:x64", csc)
            self.assertIn("/reference:System.Windows.Forms.dll", csc)
            self.assertFalse(any(a.startswith("/win32manifest:") for a in csc), csc)
            out_arg = next(a for a in csc if a.startswith("/out:"))
            out_path = pathlib.Path(out_arg.split(":", 1)[1])
            self.assertEqual(out_path.name, "VariAI.exe")
            self.assertNotIn(str(root), str(out_path), "编译必须进临时 stage，不能写源码树/旧产物")
            self.assertFalse(any("Window.cs" in a for a in csc), csc)
            self.assertEqual(pathlib.Path(csc[-1]).name, "QuietStart.cs")
            self.assertTrue(
                any(a.startswith("/win32icon:") and a.endswith("variai.ico") for a in csc), csc)
            # 真实顺序：先 PyInstaller 产出并暂存 CLI，再编译根 GUI；csc 运行时同目录 CLI 已存在。
            self.assertLess(runner.calls.index(pyi[0]), runner.calls.index(csc))
            self.assertEqual(runner.cli_present_at_csc, [True])

            final = dist / bp.PORTABLE_DIRNAME
            gui = final / "VariAI.exe"
            cli = final / "VariAI.CLI.exe"
            self.assertEqual(gui.read_bytes(), b"MZ fake quiet GUI exe")
            self.assertEqual(cli.read_bytes(), b"MZ onedir fake", "GUI 编译不得覆盖 CLI")
            self.assertTrue((final / "_internal" / "base_library.zip").is_file())
            self.assertTrue((final / "_internal" / "vari_ai" / "app" / "static" / "index.html").is_file())
            self.assertFalse((final / "QuietStart.cs").exists())
            self.assertFalse((final / "desktop" / "webview" / "QuietStart.cs").exists())

            with zipfile.ZipFile(dist / bp.PORTABLE_ZIP_FILENAME) as zf:
                names = zf.namelist()
                self.assertIn("VariAI-Portable/VariAI.exe", names)
                self.assertIn("VariAI-Portable/VariAI.CLI.exe", names)
                self.assertEqual(zf.read("VariAI-Portable/VariAI.exe"), b"MZ fake quiet GUI exe")
                self.assertEqual(zf.read("VariAI-Portable/VariAI.CLI.exe"), b"MZ onedir fake")
                self.assertFalse(any(n.endswith(".cs") or n.endswith(".manifest") for n in names))
            self.assertEqual(list(build.glob("variai-portable-*")), [])

    def test_custom_name_quiet_layout_follows_name(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            runner_kwargs = {"cli_name": "Foo.CLI.exe"}
            rc, root, dist, build, runner = self._run(
                tmp, quiet=True, name="Foo", runner_cls=QuietCscRunner, runner_kwargs=runner_kwargs)
            self.assertEqual(rc, 0, self.last_stderr)
            pyi = self._pyinstaller_calls(runner)
            self.assertEqual(_opt(pyi[0], "--name"), "Foo.CLI")
            csc = runner.csc_calls[0]
            out_arg = next(a for a in csc if a.startswith("/out:"))
            self.assertEqual(pathlib.Path(out_arg.split(":", 1)[1]).name, "Foo.exe")
            self.assertEqual(runner.cli_present_at_csc, [True])
            final = dist / bp.PORTABLE_DIRNAME
            self.assertTrue((final / "Foo.exe").is_file())
            self.assertTrue((final / "Foo.CLI.exe").is_file())
            self.assertFalse((final / "VariAI.exe").exists())
            self.assertFalse((final / "VariAI.CLI.exe").exists())
            with zipfile.ZipFile(dist / bp.PORTABLE_ZIP_FILENAME) as zf:
                names = zf.namelist()
            self.assertIn("VariAI-Portable/Foo.exe", names)
            self.assertIn("VariAI-Portable/Foo.CLI.exe", names)
            self.assertNotIn("VariAI-Portable/VariAI.exe", names)
            self.assertNotIn("VariAI-Portable/VariAI.CLI.exe", names)

    def test_host_present_requires_quiet_source_before_any_runner_call(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp, host=True)
            self.assertNotEqual(rc, 0)
            self.assertEqual(runner.calls, [], "缺失引导应在启动任何外部构建前失败")
            self.assertIn("QuietStart.cs", self.last_stderr)
            self.assertFalse((dist / bp.PORTABLE_DIRNAME).exists())
            self.assertFalse((dist / bp.PORTABLE_ZIP_FILENAME).exists())

    def test_quiet_csc_failure_no_artifact_and_other_files_untouched(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(
                tmp, quiet=True, runner_cls=QuietCscRunner,
                runner_kwargs={"fail_csc": True}, seed_old_other=True)
            self.assertNotEqual(rc, 0)
            self.assertEqual(len(runner.csc_calls), 1)
            self.assertEqual(len(self._pyinstaller_calls(runner)), 1)
            self.assertFalse((dist / bp.PORTABLE_DIRNAME).exists())
            self.assertFalse((dist / bp.PORTABLE_ZIP_FILENAME).exists())
            self.assertEqual((dist / "old-artifact.txt").read_bytes(), b"OLD-OTHER")
            self.assertEqual(list(build.glob("variai-portable-*")), [])

    def test_quiet_csc_missing_output_fails(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(
                tmp, quiet=True, runner_cls=QuietCscRunner,
                runner_kwargs={"no_gui_exe": True})
            self.assertNotEqual(rc, 0)
            self.assertFalse((dist / bp.PORTABLE_DIRNAME).exists())
            self.assertFalse((dist / bp.PORTABLE_ZIP_FILENAME).exists())
            self.assertEqual(list(build.glob("variai-portable-*")), [])

    def test_refuse_overwrite(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp, precreate="dir")
            self.assertNotEqual(rc, 0)
            self.assertEqual(runner.calls, [])
            self.assertEqual((dist / bp.PORTABLE_DIRNAME / "VariAI.exe").read_bytes(), b"OLD")
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp, precreate="zip")
            self.assertNotEqual(rc, 0)
            self.assertEqual(runner.calls, [])
            self.assertEqual((dist / bp.PORTABLE_ZIP_FILENAME).read_bytes(), b"OLDZIP")

    def test_build_failure_no_artifact(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp, fail_build=True)
            self.assertNotEqual(rc, 0)
            self.assertFalse((dist / bp.PORTABLE_DIRNAME).exists())
            self.assertFalse((dist / bp.PORTABLE_ZIP_FILENAME).exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
