"""onedir 免安装文件夹版构建工具 desktop/build_portable_dir.py 的定向测试。

用临时假仓库与 OnedirRunner（替代真实 PyInstaller 进程），不运行真实构建、
不接触仓库 examples/model.json。可直接：python tests/test_portable_dir.py
"""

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


def _opt(cmd, flag):
    cmd = list(cmd)
    if flag in cmd:
        i = cmd.index(flag)
        return cmd[i + 1] if i + 1 < len(cmd) else None
    return None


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


class PortableDirTests(unittest.TestCase):
    def _run(self, tmp, *, fail_build=False, precreate=None):
        root, probe = make_fake_repo(tmp)
        dist = tmp / "dist"
        build = tmp / "build"
        if precreate == "dir":
            d = dist / bp.PORTABLE_DIRNAME
            d.mkdir(parents=True, exist_ok=True)
            (d / "VariAI.exe").write_bytes(b"OLD")
        if precreate == "zip":
            dist.mkdir(parents=True, exist_ok=True)
            (dist / bp.PORTABLE_ZIP_FILENAME).write_bytes(b"OLDZIP")
        runner = OnedirRunner(probe, fail_build=fail_build)
        rc = bp.run_portable_build([
            "--repo-root", str(root), "--python", "fake-python",
            "--dist-dir", str(dist), "--build-dir", str(build),
        ], runner=runner)
        return rc, root, dist, build, runner

    def test_onedir_success_layout_zip_reminder(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            rc, root, dist, build, runner = self._run(tmp)
            self.assertEqual(rc, 0)
            pyi = [c for c in runner.calls if len(c) >= 3 and c[1] == "-m" and c[2] == "PyInstaller"]
            self.assertEqual(len(pyi), 1)
            self.assertIn("--onedir", pyi[0])
            self.assertNotIn("--onefile", pyi[0])
            self.assertIn("--noupx", pyi[0])
            self.assertIn("--collect-all", pyi[0])
            self.assertIn("z3", pyi[0])

            final = dist / bp.PORTABLE_DIRNAME
            self.assertTrue((final / "VariAI.exe").is_file())
            self.assertTrue((final / "_internal").is_dir())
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
            self.assertIn("VariAI-Portable/VariAI.exe", names)
            self.assertTrue(any(n.startswith("VariAI-Portable/_internal/") for n in names))
            self.assertFalse(any("examples" in n for n in names))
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
