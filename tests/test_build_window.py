"""Isolated structure + integration tests for the Windows host build (task-211).

Covers desktop/build_window.py (VARIAI_WEBVIEW2_SDK -> csc -> isolated stage),
the portable skill-bundle whitelist copy, the refined ZIP examples guard and
the PyInstaller hidden imports.  Everything runs against synthetic temp repos,
a fake SDK tree and an injected fake runner: no real csc/EXE is executed, no
VariAI.exe/browser/service starts, no real model or sample path is read, and
LOCALAPPDATA / VARI_AI_LIBRARY_DIR point at a unique temp directory.
"""

from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
DESKTOP = ROOT / "desktop"

# Isolated profile/library/SDK only for the import window (some desktop modules may
# resolve user dirs at import). Save the original process environment and restore it
# immediately after the imports below, so this module never permanently mutates env.
_ENV_KEYS = ("LOCALAPPDATA", "VARI_AI_LIBRARY_DIR", "VARIAI_WEBVIEW2_SDK")
_SAVED_ENV = {_k: os.environ.get(_k) for _k in _ENV_KEYS}
_ENV_ROOT = pathlib.Path(tempfile.mkdtemp(prefix="variai-buildwin-env-"))
(_ENV_ROOT / "localappdata").mkdir(parents=True, exist_ok=True)
(_ENV_ROOT / "library").mkdir(parents=True, exist_ok=True)
os.environ["LOCALAPPDATA"] = str(_ENV_ROOT / "localappdata")
os.environ["VARI_AI_LIBRARY_DIR"] = str(_ENV_ROOT / "library")
os.environ.pop("VARIAI_WEBVIEW2_SDK", None)

for _p in (str(DESKTOP), str(HERE), str(ROOT), str(ROOT / "src")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import build_release as br  # noqa: E402
import build_window as bw  # noqa: E402  (RED until created)
import build_portable_dir as bp  # noqa: E402
from test_portable_build import FakeRunner, make_fake_repo  # noqa: E402

# Imports finished: restore the environment saved above (no permanent mutation).
for _k, _v in _SAVED_ENV.items():
    if _v is None:
        os.environ.pop(_k, None)
    else:
        os.environ[_k] = _v


HOST_CS_REL = pathlib.Path("desktop") / "webview" / "Window.cs"
HOST_MANIFEST_REL = pathlib.Path("desktop") / "webview" / "Window.manifest"
HOST_EXE_NAME = "VariAI.Window.exe"
QUIET_CS_REL = pathlib.Path("desktop") / "webview" / "QuietStart.cs"


def make_fake_sdk(tmp: pathlib.Path) -> pathlib.Path:
    sdk = tmp / "fake-webview2-sdk"
    for rel in (
        "lib/net462/Microsoft.Web.WebView2.Core.dll",
        "lib/net462/Microsoft.Web.WebView2.WinForms.dll",
        "runtimes/win-x64/native/WebView2Loader.dll",
        "LICENSE.txt",
        "NOTICE.txt",
    ):
        p = sdk / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"fake-sdk-bytes:" + rel.encode("utf-8"))
    return sdk


def add_window_source(root: pathlib.Path) -> None:
    wv = root / "desktop" / "webview"
    wv.mkdir(parents=True, exist_ok=True)
    (wv / "Window.cs").write_text(
        "// synthetic test fixture, not the real host source\n"
        "namespace VariAI { static class P { static void Main(string[] a) { } } }\n",
        encoding="utf-8")
    (wv / "Window.manifest").write_text(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<assembly xmlns="urn:schemas-microsoft-com:asm.v1">\n'
        '  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges>\n'
        '    <requestedExecutionLevel level="asInvoker" uiAccess="false"/>\n'
        '  </requestedPrivileges></security></trustInfo>\n'
        '</assembly>\n',
        encoding="utf-8")


def add_quiet_source(root: pathlib.Path) -> None:
    wv = root / "desktop" / "webview"
    wv.mkdir(parents=True, exist_ok=True)
    (wv / "QuietStart.cs").write_text(
        "// synthetic quiet bootstrap fixture, not the shipping source\n"
        "namespace VariAI { static class QuietEntry { static void Main() { } } }\n",
        encoding="utf-8")


def add_skill_bundle(root: pathlib.Path, *, library_md: bool = True, skill_md: bool = True) -> pathlib.Path:
    sk = root / ".agents" / "skills" / "variai-edit"
    (sk / "references").mkdir(parents=True, exist_ok=True)
    (sk / "scripts").mkdir(parents=True, exist_ok=True)
    (sk / "examples").mkdir(parents=True, exist_ok=True)
    if skill_md:
        (sk / "SKILL.md").write_text(
            "---\nname: variai-edit\n---\n\n# variai-edit\n\nSee references/library.md and VariAI.exe library.\n",
            encoding="utf-8")
    if library_md:
        (sk / "references" / "library.md").write_text("# library\n\nembedded / 内嵌 / --embedded-inputs\n", encoding="utf-8")
    (sk / "references" / "assets.md").write_text("# assets\n\nVariAI.exe library\n", encoding="utf-8")
    (sk / "scripts" / "variai_edit.py").write_text("# variai-edit script\n", encoding="utf-8")
    (sk / "scripts" / "variai_graph.py").write_text("# graph script\n", encoding="utf-8")
    for ex in ("branches.json", "parameterized.json", "parameterized.json.ops.json"):
        (sk / "examples" / ex).write_text("{}\n", encoding="utf-8")
    # Forbidden extras: a real-model-looking example and bytecode cache must never ship.
    (sk / "examples" / "model.json").write_text('{"FORBIDDEN_REAL_MODEL": "never-package"}\n', encoding="utf-8")
    pyc_dir = sk / "scripts" / "__pycache__"
    pyc_dir.mkdir(parents=True, exist_ok=True)
    (pyc_dir / "variai_edit.cpython-314.pyc").write_bytes(b"bytecode-cache")
    (sk / "extra-not-whitelisted.txt").write_text("not part of the skill whitelist\n", encoding="utf-8")
    return sk


class WindowFakeRunner(FakeRunner):
    """FakeRunner that also satisfies a csc winexe compile by creating the /out exe."""

    def __call__(self, cmd, **kwargs):
        cmd = [str(x) for x in cmd]
        if "/target:winexe" in cmd:
            self.calls.append(cmd)
            out = None
            for x in cmd:
                if x[:5].lower() in ("/out:", "-out:"):
                    out = pathlib.Path(x.split(":", 1)[1])
            if out is not None:
                out.parent.mkdir(parents=True, exist_ok=True)
                if out.name == HOST_EXE_NAME:
                    out.write_bytes(b"MZ fake compiled VariAI.Window.exe")
                else:
                    out.write_bytes(b"MZ fake compiled " + out.name.encode("utf-8"))
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        return super().__call__(cmd, **kwargs)


class QuietWindowFakeRunner(WindowFakeRunner):
    """Also records whether the CLI sibling was already staged when GUI csc ran."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.quiet_cli_present = None
        self.quiet_gui_out = None

    def __call__(self, cmd, **kwargs):
        cmd = [str(x) for x in cmd]
        if "/target:winexe" in cmd:
            out = None
            for x in cmd:
                if x[:5].lower() in ("/out:", "-out:"):
                    out = pathlib.Path(x.split(":", 1)[1])
            if out is not None and out.name != HOST_EXE_NAME:
                self.quiet_cli_present = (out.parent / "VariAI.CLI.exe").is_file()
                self.quiet_gui_out = out
        return super().__call__(cmd, **kwargs)


def make_csc_recorder(*, fail: bool = False, no_exe: bool = False):
    calls = []

    def runner(cmd, **kwargs):
        cmd = [str(x) for x in cmd]
        calls.append(cmd)
        if fail:
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="simulated csc error")
        if not no_exe:
            for x in cmd:
                if x[:5].lower() in ("/out:", "-out:"):
                    out = pathlib.Path(x.split(":", 1)[1])
                    out.parent.mkdir(parents=True, exist_ok=True)
                    out.write_bytes(b"MZ fake window exe")
        return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

    runner.calls = calls  # type: ignore[attr-defined]
    return runner


class SdkAndSourceTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-bw-sdk-")
        self.tmp = pathlib.Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.sdk = make_fake_sdk(self.tmp)

    def test_resolve_explicit_sdk_root(self):
        root = bw.resolve_sdk_root(str(self.sdk), environ={})
        self.assertEqual(root, self.sdk.resolve())

    def test_resolve_sdk_from_env_var(self):
        root = bw.resolve_sdk_root(None, environ={bw.SDK_ENV_VAR: str(self.sdk)})
        self.assertEqual(root, self.sdk.resolve())

    def test_missing_sdk_env_raises_when_required(self):
        with self.assertRaises(bw.WindowBuildError) as ctx:
            bw.resolve_sdk_root(None, environ={})
        self.assertIn(bw.SDK_ENV_VAR, str(ctx.exception))

    def test_invalid_sdk_layout_missing_loader_raises(self):
        bad = self.tmp / "bad-sdk"
        (bad / "lib/net462").mkdir(parents=True, exist_ok=True)
        (bad / "lib/net462/Microsoft.Web.WebView2.Core.dll").write_bytes(b"x")
        (bad / "lib/net462/Microsoft.Web.WebView2.WinForms.dll").write_bytes(b"x")
        (bad / "LICENSE.txt").write_text("lic", encoding="utf-8")
        # runtimes/.../WebView2Loader.dll intentionally missing
        with self.assertRaises(bw.WindowBuildError) as ctx:
            bw.resolve_sdk_root(str(bad), environ={})
        self.assertIn("WebView2Loader", str(ctx.exception))

    def test_missing_license_raises(self):
        bad = self.tmp / "no-license-sdk"
        for rel in (
            "lib/net462/Microsoft.Web.WebView2.Core.dll",
            "lib/net462/Microsoft.Web.WebView2.WinForms.dll",
            "runtimes/win-x64/native/WebView2Loader.dll",
        ):
            p = bad / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"x")
        with self.assertRaises(bw.WindowBuildError) as ctx:
            bw.resolve_sdk_root(str(bad), environ={})
        self.assertIn("LICENSE", str(ctx.exception).upper())

    def test_find_host_sources_absent_and_present(self):
        repo = self.tmp / "repo"
        (repo / "desktop").mkdir(parents=True, exist_ok=True)
        self.assertIsNone(bw.find_host_sources(repo))
        add_window_source(repo)
        add_quiet_source(repo)
        sources = bw.find_host_sources(repo)
        self.assertIsNotNone(sources)
        self.assertEqual([s.name for s in sources], ["Window.cs"],
                         "宿主只编译原来源 Window.cs，绝不包含 QuietStart.cs")


class CscArgvTests(unittest.TestCase):
    def test_argv_recipe_structure(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            sdk = make_fake_sdk(tmp)
            repo = tmp / "repo"
            add_window_source(repo)
            out = tmp / "out" / HOST_EXE_NAME
            manifest = repo / HOST_MANIFEST_REL
            argv = bw.build_csc_argv(
                csc_exe=bw.CSC_EXE,
                sources=sorted((repo / "desktop" / "webview").glob("*.cs")),
                sdk_root=sdk,
                output_exe=out,
                manifest=manifest,
            )
            joined = " ".join(argv)
            self.assertIn("/nologo", argv)
            self.assertIn("/target:winexe", argv)
            self.assertIn("/platform:x64", argv)
            self.assertTrue(any(a.startswith("/out:") and HOST_EXE_NAME in a for a in argv), argv)
            self.assertIn(str(repo / HOST_CS_REL), argv)
            self.assertTrue(any("Microsoft.Web.WebView2.Core.dll" in a for a in argv))
            self.assertTrue(any("Microsoft.Web.WebView2.WinForms.dll" in a for a in argv))
            self.assertTrue(any(a.endswith("System.Windows.Forms.dll") for a in argv))
            self.assertTrue(any(a.endswith("System.Drawing.dll") for a in argv))
            self.assertTrue(any(a.endswith("System.Core.dll") for a in argv))
            self.assertTrue(any(a.startswith("/win32manifest:") and "Window.manifest" in a for a in argv), argv)
            # No debug/stdout noise flags; IPC is the host source's responsibility.
            self.assertFalse(any("/debug" in a for a in argv))


class QuietStartBuildTests(unittest.TestCase):
    """QuietStart.cs -> stage-root GUI exe (separate from the Window.cs host compile)."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-bw-quiet-")
        self.tmp = pathlib.Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.repo = self.tmp / "repo"
        (self.repo / "desktop").mkdir(parents=True, exist_ok=True)
        self.stage = self.tmp / "stage" / "VariAI-Portable"
        self.stage.mkdir(parents=True, exist_ok=True)
        (self.stage / "VariAI.CLI.exe").write_bytes(b"MZ staged CLI")
        self.icon = self.tmp / "variai.ico"
        self.icon.write_bytes(b"\x00\x00\x01\x00fake")

    def test_build_quiet_csc_argv_exact_recipe(self):
        add_quiet_source(self.repo)
        source = self.repo / QUIET_CS_REL
        out = self.stage / "VariAI.exe"
        argv = bw.build_quiet_csc_argv(
            csc_exe=bw.CSC_EXE, source=source, output_exe=out, icon=self.icon)
        self.assertEqual(argv[0], bw.CSC_EXE)
        for flag in ("/nologo", "/target:winexe", "/platform:x64",
                     "/reference:System.Windows.Forms.dll"):
            self.assertIn(flag, argv)
        self.assertIn("/out:" + str(out), argv)
        self.assertIn("/win32icon:" + str(self.icon), argv)
        self.assertEqual(pathlib.Path(argv[-1]), source)
        self.assertEqual([a for a in argv if a.lower().endswith(".cs")], [str(source)])
        self.assertFalse(any(a.startswith("/win32manifest:") for a in argv), argv)
        self.assertFalse(any("Window.cs" in a for a in argv), argv)
        self.assertEqual(
            [a for a in argv if a.lower().startswith(("/r:", "/reference:"))],
            ["/reference:System.Windows.Forms.dll"])
        # 图标是可选增强：无图标时仍只有同一个 Forms 引用。
        argv_no_icon = bw.build_quiet_csc_argv(
            csc_exe=bw.CSC_EXE, source=source, output_exe=out, icon=None)
        self.assertFalse(any(a.startswith("/win32icon:") for a in argv_no_icon))

    def test_prepare_quiet_start_skips_without_source(self):
        runner = make_csc_recorder()
        result = bw.prepare_quiet_start(
            repo_root=self.repo, stage_top=self.stage, name="VariAI",
            runner=runner, icon=self.icon)
        self.assertTrue(result.get("skipped"))
        self.assertEqual(runner.calls, [])
        self.assertFalse((self.stage / "VariAI.exe").exists())
        self.assertEqual((self.stage / "VariAI.CLI.exe").read_bytes(), b"MZ staged CLI")

    def test_prepare_quiet_start_required_source_missing_raises(self):
        runner = make_csc_recorder()
        with self.assertRaises(bw.WindowBuildError) as ctx:
            bw.prepare_quiet_start(
                repo_root=self.repo, stage_top=self.stage, name="VariAI",
                runner=runner, icon=self.icon, required=True)
        self.assertIn("QuietStart.cs", str(ctx.exception))
        self.assertEqual(runner.calls, [])
        self.assertFalse((self.stage / "VariAI.exe").exists())

    def test_prepare_quiet_start_compiles_into_stage_root(self):
        add_quiet_source(self.repo)
        (self.stage / "Foo.CLI.exe").write_bytes(b"MZ staged Foo CLI")
        (self.stage / "VariAI.CLI.exe").unlink()
        runner = make_csc_recorder()
        result = bw.prepare_quiet_start(
            repo_root=self.repo, stage_top=self.stage, name="Foo",
            runner=runner, icon=self.icon)
        self.assertFalse(result.get("skipped"))
        self.assertEqual(pathlib.Path(result["exe"]), self.stage / "Foo.exe")
        self.assertEqual(len(runner.calls), 1)
        argv = runner.calls[0]
        for flag in ("/target:winexe", "/platform:x64",
                     "/reference:System.Windows.Forms.dll"):
            self.assertIn(flag, argv)
        self.assertIn("/out:" + str(self.stage / "Foo.exe"), argv)
        self.assertIn("/win32icon:" + str(self.icon), argv)
        self.assertEqual(pathlib.Path(argv[-1]), self.repo / QUIET_CS_REL)
        self.assertTrue((self.stage / "Foo.exe").is_file())
        self.assertGreater((self.stage / "Foo.exe").stat().st_size, 0)
        self.assertEqual((self.stage / "Foo.CLI.exe").read_bytes(), b"MZ staged Foo CLI")
        self.assertEqual(sorted(p.name for p in self.stage.iterdir()),
                         ["Foo.CLI.exe", "Foo.exe"])

    def test_prepare_quiet_start_requires_staged_cli_before_compile(self):
        add_quiet_source(self.repo)
        (self.stage / "VariAI.CLI.exe").unlink()
        runner = make_csc_recorder()
        with self.assertRaises(bw.WindowBuildError) as ctx:
            bw.prepare_quiet_start(
                repo_root=self.repo, stage_top=self.stage, name="VariAI",
                runner=runner, icon=self.icon)
        self.assertIn("VariAI.CLI.exe", str(ctx.exception))
        self.assertEqual(runner.calls, [], "CLI 未暂存时不得先编译 GUI")
        self.assertFalse((self.stage / "VariAI.exe").exists())

    def test_prepare_quiet_start_csc_failure_raises(self):
        add_quiet_source(self.repo)
        runner = make_csc_recorder(fail=True)
        with self.assertRaises(bw.WindowBuildError):
            bw.prepare_quiet_start(
                repo_root=self.repo, stage_top=self.stage, name="VariAI",
                runner=runner, icon=self.icon)
        self.assertIn("/target:winexe", runner.calls[0])
        self.assertFalse((self.stage / "VariAI.exe").exists())
        self.assertEqual((self.stage / "VariAI.CLI.exe").read_bytes(), b"MZ staged CLI")

    def test_prepare_quiet_start_missing_output_raises(self):
        add_quiet_source(self.repo)
        runner = make_csc_recorder(no_exe=True)
        with self.assertRaises(bw.WindowBuildError):
            bw.prepare_quiet_start(
                repo_root=self.repo, stage_top=self.stage, name="VariAI",
                runner=runner, icon=self.icon)
        self.assertFalse((self.stage / "VariAI.exe").exists())

    def test_prepare_quiet_start_refuses_overwriting_existing_stage_exe(self):
        add_quiet_source(self.repo)
        (self.stage / "VariAI.exe").write_bytes(b"EXISTING")
        runner = make_csc_recorder()
        with self.assertRaises(bw.WindowBuildError):
            bw.prepare_quiet_start(
                repo_root=self.repo, stage_top=self.stage, name="VariAI",
                runner=runner, icon=self.icon)
        self.assertEqual(runner.calls, [])
        self.assertEqual((self.stage / "VariAI.exe").read_bytes(), b"EXISTING")


class StageAndPrepareTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-bw-stage-")
        self.tmp = pathlib.Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.sdk = make_fake_sdk(self.tmp)
        self.repo = self.tmp / "repo"
        (self.repo / "desktop").mkdir(parents=True, exist_ok=True)
        self.build_tmp = self.tmp / "buildtmp"
        self.build_tmp.mkdir(parents=True, exist_ok=True)
        self.stage_root = self.tmp / "stage"
        self.stage_internal = self.stage_root / "_internal"
        self.stage_internal.mkdir(parents=True, exist_ok=True)

    def test_skip_when_no_host_source(self):
        runner = make_csc_recorder()
        result = bw.prepare_window_runtime(
            repo_root=self.repo, build_tmp=self.build_tmp,
            stage_resource_root=self.stage_internal, runner=runner,
            sdk_root=str(self.sdk), environ={bw.SDK_ENV_VAR: str(self.sdk)})
        self.assertTrue(result.get("skipped"))
        self.assertEqual(runner.calls, [])
        self.assertFalse((self.stage_internal / "desktop" / "webview").exists())

    def test_compile_and_stage_whitelist_only(self):
        add_window_source(self.repo)
        runner = make_csc_recorder()
        result = bw.prepare_window_runtime(
            repo_root=self.repo, build_tmp=self.build_tmp,
            stage_resource_root=self.stage_internal, runner=runner,
            sdk_root=str(self.sdk), environ={})
        self.assertFalse(result.get("skipped"), result)
        self.assertEqual(len(runner.calls), 1)
        argv = runner.calls[0]
        self.assertIn("/target:winexe", argv)
        # Output went to an isolated temp dir, never into the source tree.
        out_arg = next(a for a in argv if a.startswith("/out:"))
        out_path = pathlib.Path(out_arg.split(":", 1)[1])
        self.assertTrue(str(out_path).startswith(str(self.build_tmp)), out_path)
        self.assertFalse((self.repo / "desktop" / "webview" / HOST_EXE_NAME).exists())
        # Staged runtime layout: resource_root/desktop/webview with binaries + license only.
        wv = self.stage_internal / "desktop" / "webview"
        names = sorted(p.name for p in wv.iterdir())
        for required in (HOST_EXE_NAME, "Microsoft.Web.WebView2.Core.dll",
                         "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll",
                         "LICENSE.txt", "NOTICE.txt"):
            self.assertIn(required, names, names)
        for forbidden in ("Window.cs", "Window.manifest", "Window.pdb", "WebView2Loader.dll.lib"):
            self.assertNotIn(forbidden, names, names)
        # Source tree keeps only .cs/.manifest (no compiled artifacts written by build).
        src_names = sorted(p.name for p in (self.repo / "desktop" / "webview").iterdir())
        self.assertEqual(src_names, ["Window.cs", "Window.manifest"])

    def test_host_compile_excludes_quiet_start_source(self):
        add_window_source(self.repo)
        add_quiet_source(self.repo)
        runner = make_csc_recorder()
        result = bw.prepare_window_runtime(
            repo_root=self.repo, build_tmp=self.build_tmp,
            stage_resource_root=self.stage_internal, runner=runner,
            sdk_root=str(self.sdk), environ={})
        self.assertFalse(result.get("skipped"), result)
        self.assertEqual(len(runner.calls), 1)
        argv = runner.calls[0]
        self.assertTrue(any(a.endswith("Window.cs") for a in argv), argv)
        self.assertFalse(any("QuietStart.cs" in a for a in argv), argv)
        self.assertFalse(any("QuietStart.exe" in a for a in result.get("files", [])), result)
        wv = self.stage_internal / "desktop" / "webview"
        self.assertFalse((wv / "QuietStart.exe").exists())
        self.assertFalse(any(p.suffix == ".cs" for p in wv.iterdir()))
        # 源码树里两个 .cs 都保留，编译不得删改源码。
        self.assertTrue((self.repo / HOST_CS_REL).is_file())
        self.assertTrue((self.repo / QUIET_CS_REL).is_file())

    def test_missing_sdk_raises_when_source_present(self):
        add_window_source(self.repo)
        runner = make_csc_recorder()
        with self.assertRaises(bw.WindowBuildError):
            bw.prepare_window_runtime(
                repo_root=self.repo, build_tmp=self.build_tmp,
                stage_resource_root=self.stage_internal, runner=runner,
                sdk_root=None, environ={})  # no VARIAI_WEBVIEW2_SDK
        self.assertEqual(runner.calls, [])

    def test_csc_failure_raises(self):
        add_window_source(self.repo)
        runner = make_csc_recorder(fail=True)
        with self.assertRaises(bw.WindowBuildError):
            bw.prepare_window_runtime(
                repo_root=self.repo, build_tmp=self.build_tmp,
                stage_resource_root=self.stage_internal, runner=runner,
                sdk_root=str(self.sdk), environ={})

    def test_missing_output_exe_raises(self):
        add_window_source(self.repo)
        runner = make_csc_recorder(no_exe=True)
        with self.assertRaises(bw.WindowBuildError):
            bw.prepare_window_runtime(
                repo_root=self.repo, build_tmp=self.build_tmp,
                stage_resource_root=self.stage_internal, runner=runner,
                sdk_root=str(self.sdk), environ={})

    def test_stray_source_in_stage_fails(self):
        # A dirty stage containing C# source must fail rather than ship source.
        compile_dir = self.build_tmp / "win-compile"
        compile_dir.mkdir(parents=True, exist_ok=True)
        (compile_dir / HOST_EXE_NAME).write_bytes(b"MZ exe")
        dirty = self.stage_internal / "desktop" / "webview"
        dirty.mkdir(parents=True, exist_ok=True)
        (dirty / "Window.cs").write_text("// stray source", encoding="utf-8")
        with self.assertRaises(bw.WindowBuildError):
            bw.stage_window_runtime(
                compile_dir=compile_dir, sdk_root=self.sdk,
                stage_resource_root=self.stage_internal)


class SkillBundleTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-bw-skill-")
        self.tmp = pathlib.Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.root = self.tmp / "repo"
        self.root.mkdir(parents=True, exist_ok=True)
        self.stage = self.tmp / "stage"
        self.stage.mkdir(parents=True, exist_ok=True)

    def test_copy_whitelist_excludes_cache_and_real_models(self):
        add_skill_bundle(self.root)
        result = br.copy_portable_skills(root=self.root, stage_top=self.stage)
        self.assertFalse(result.get("skipped"))
        dest = self.stage / "skills" / "variai-edit"
        for rel in ("SKILL.md", "references/library.md", "references/assets.md",
                    "scripts/variai_edit.py", "scripts/variai_graph.py",
                    "examples/branches.json", "examples/parameterized.json",
                    "examples/parameterized.json.ops.json"):
            self.assertTrue((dest / rel).is_file(), rel)
        joined = "\n".join(result.get("files", []))
        self.assertIn("references/library.md", joined)
        # Forbidden: real-model example, bytecode cache, non-whitelisted file.
        self.assertFalse((dest / "examples" / "model.json").exists())
        self.assertFalse((dest / "scripts" / "__pycache__").exists())
        self.assertFalse((dest / "extra-not-whitelisted.txt").exists())
        names = [p.as_posix() for p in dest.rglob("*") if p.is_file()]
        self.assertFalse(any("__pycache__" in n or n.endswith(".pyc") for n in names), names)
        self.assertFalse(any(n.endswith("model.json") for n in names), names)

    def test_missing_library_md_fails_in_real_bundle(self):
        add_skill_bundle(self.root, library_md=False)
        with self.assertRaises(br.BuildError) as ctx:
            br.copy_portable_skills(root=self.root, stage_top=self.stage)
        self.assertIn("library.md", str(ctx.exception))

    def test_missing_skill_md_fails(self):
        add_skill_bundle(self.root, skill_md=False)
        with self.assertRaises(br.BuildError):
            br.copy_portable_skills(root=self.root, stage_top=self.stage)

    def test_absent_skill_dir_skips_for_legacy_fixture(self):
        result = br.copy_portable_skills(root=self.root, stage_top=self.stage)
        self.assertTrue(result.get("skipped"))
        self.assertFalse((self.stage / "skills").exists())


class ZipExamplesGuardTests(unittest.TestCase):
    TOP = "VariAI-Portable"

    def test_skill_examples_allowed(self):
        names = [
            f"{self.TOP}/skills/variai-edit/examples/branches.json",
            f"{self.TOP}/skills/variai-edit/examples/parameterized.json",
            f"{self.TOP}/skills/variai-edit/examples/parameterized.json.ops.json",
        ]
        self.assertEqual(br.find_forbidden_zip_examples(names, top_dir=self.TOP), [])

    def test_app_examples_model_forbidden(self):
        bad = br.find_forbidden_zip_examples([f"{self.TOP}/examples/model.json"], top_dir=self.TOP)
        self.assertTrue(bad)

    def test_non_whitelisted_skill_example_forbidden(self):
        bad = br.find_forbidden_zip_examples(
            [f"{self.TOP}/skills/variai-edit/examples/evil.json"], top_dir=self.TOP)
        self.assertTrue(bad)

    def test_internal_examples_forbidden(self):
        bad = br.find_forbidden_zip_examples(
            [f"{self.TOP}/_internal/somepkg/examples/data.txt"], top_dir=self.TOP)
        self.assertTrue(bad)

    def test_no_examples_clean(self):
        names = [f"{self.TOP}/VariAI.exe", f"{self.TOP}/_internal/base_library.zip",
                 f"{self.TOP}/Starter.json"]
        self.assertEqual(br.find_forbidden_zip_examples(names, top_dir=self.TOP), [])


class HiddenImportTests(unittest.TestCase):
    def test_native_library_hidden_imports_present(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            argv = br.build_pyinstaller_argv(
                python_exe="py", root=tmp, generated_dir=tmp / "gen",
                distpath=tmp / "d", workpath=tmp / "b", specpath=tmp / "s")
            hidden = [argv[i + 1] for i, x in enumerate(argv) if x == "--hidden-import"]
            for mod in ("tkinter", "desktop.gui", "desktop.bridge",
                        "desktop.library_cli", "desktop.native_window",
                        "desktop.local_transport"):
                self.assertIn(mod, hidden, hidden)


class PortablePipelineIntegrationTests(unittest.TestCase):
    def _run_portable(self, tmp, *, extend, sdk=None, env_patch=None, quiet=True):
        root, probe = make_fake_repo(tmp)
        if extend:
            add_window_source(root)
            add_skill_bundle(root)
            if quiet:
                add_quiet_source(root)
        dist = tmp / "dist"
        build = tmp / "build"
        runner = QuietWindowFakeRunner(probe, onedir=True)
        env = {"VARIAI_WEBVIEW2_SDK": str(sdk)} if sdk else {}
        env = {**env, **(env_patch or {})}
        with mock.patch.dict(os.environ, env, clear=False):
            rc = bp.run_portable_build([
                "--repo-root", str(root), "--python", "fake-python",
                "--dist-dir", str(dist), "--build-dir", str(build),
            ], runner=runner)
        return rc, root, dist, build, runner

    def test_full_native_and_skill_portable_zip(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            sdk = make_fake_sdk(tmp)
            rc, root, dist, build, runner = self._run_portable(tmp, extend=True, sdk=sdk)
            self.assertEqual(rc, 0, "full portable build should succeed with host source + SDK + skill")
            zpath = dist / bp.PORTABLE_ZIP_FILENAME
            self.assertTrue(zpath.is_file(), zpath)
            import zipfile
            with zipfile.ZipFile(zpath) as zf:
                names = [n.replace("\\", "/") for n in zf.namelist()]
            top = bp.PORTABLE_TOP
            # Native host runtime staged under the onedir bundle resource root.
            for rel in ("_internal/desktop/webview/VariAI.Window.exe",
                        "_internal/desktop/webview/Microsoft.Web.WebView2.Core.dll",
                        "_internal/desktop/webview/Microsoft.Web.WebView2.WinForms.dll",
                        "_internal/desktop/webview/WebView2Loader.dll",
                        "_internal/desktop/webview/LICENSE.txt"):
                self.assertIn(f"{top}/{rel}", names, rel)
            # Both entry points sit at the portable root: quiet GUI + unchanged console CLI.
            self.assertIn(f"{top}/VariAI.exe", names)
            self.assertIn(f"{top}/VariAI.CLI.exe", names)
            # No C# source / manifest / cache in the packaged compiled dir.
            wv_names = [n for n in names if "/desktop/webview/" in n]
            self.assertTrue(wv_names)
            self.assertFalse(any(n.endswith(".cs") or n.endswith(".manifest") for n in names), names)
            # Skill bundle at ZIP top, whitelist only.
            for rel in ("skills/variai-edit/SKILL.md",
                        "skills/variai-edit/references/library.md",
                        "skills/variai-edit/scripts/variai_edit.py",
                        "skills/variai-edit/examples/branches.json",
                        "skills/variai-edit/examples/parameterized.json",
                        "skills/variai-edit/examples/parameterized.json.ops.json"):
                self.assertIn(f"{top}/{rel}", names, rel)
            self.assertFalse(any("skills/variai-edit/examples/model.json" in n for n in names), names)
            self.assertFalse(any("__pycache__" in n or n.endswith(".pyc") for n in names), names)
            # Source tree keeps only .cs/.manifest; build wrote no binaries into it.
            src_wv = sorted(p.name for p in (root / "desktop" / "webview").iterdir())
            self.assertEqual(src_wv, ["QuietStart.cs", "Window.cs", "Window.manifest"])
            # csc ran exactly twice: once for the host, once for the quiet bootstrap.
            csc_calls = [c for c in runner.calls if "/target:winexe" in c]
            self.assertEqual(len(csc_calls), 2, csc_calls)

            def _out(argv):
                return pathlib.Path(next(a for a in argv if a.startswith("/out:")).split(":", 1)[1])

            host_csc = next(c for c in csc_calls if _out(c).name == HOST_EXE_NAME)
            quiet_csc = next(c for c in csc_calls if _out(c).name == "VariAI.exe")
            self.assertTrue(any(a.endswith("Window.cs") for a in host_csc), host_csc)
            self.assertFalse(any("QuietStart.cs" in a for a in host_csc), host_csc)
            self.assertTrue(any(a.startswith("/win32manifest:") for a in host_csc), host_csc)
            self.assertTrue(any(a.endswith("QuietStart.cs") for a in quiet_csc), quiet_csc)
            self.assertFalse(any("Window.cs" in a for a in quiet_csc), quiet_csc)
            self.assertIn("/reference:System.Windows.Forms.dll", quiet_csc)
            self.assertFalse(any(a.startswith("/win32manifest:") for a in quiet_csc), quiet_csc)
            self.assertTrue(any(a.startswith("/win32icon:") for a in quiet_csc), quiet_csc)
            self.assertEqual(_out(quiet_csc).parent.name, bp.PORTABLE_TOP,
                             "GUI 必须编译到 stage 根")
            self.assertFalse(str(_out(quiet_csc)).startswith(str(root)), quiet_csc)

            # Ordering: CLI first; by the time GUI csc ran its sibling CLI was already staged.
            pyi_calls = [c for c in runner.calls
                         if len(c) >= 3 and c[1] == "-m" and c[2] == "PyInstaller"]
            self.assertEqual(len(pyi_calls), 1)
            self.assertLess(runner.calls.index(pyi_calls[0]), runner.calls.index(quiet_csc))
            self.assertEqual(runner.quiet_cli_present, True)

            # GUI and CLI are distinct files; compiling GUI must not overwrite the console CLI.
            with zipfile.ZipFile(zpath) as zf:
                gui_bytes = zf.read(f"{top}/VariAI.exe")
                cli_bytes = zf.read(f"{top}/VariAI.CLI.exe")
            self.assertEqual(gui_bytes, b"MZ fake compiled VariAI.exe")
            self.assertEqual(cli_bytes, b"MZ fake onedir exe")
            self.assertNotEqual(gui_bytes, cli_bytes)
            # Temp build dir cleaned.
            self.assertEqual(list(build.glob("variai-portable-*")), [])

    def test_legacy_fixture_without_host_sdk_skills_still_builds(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            # Ensure no ambient SDK forces a compile in the no-source fixture.
            rc, root, dist, build, runner = self._run_portable(
                tmp, extend=False, env_patch={"VARIAI_WEBVIEW2_SDK": ""})
            self.assertEqual(rc, 0, "legacy fake repo (no host/skill/SDK) must keep building")
            zpath = dist / bp.PORTABLE_ZIP_FILENAME
            self.assertTrue(zpath.is_file())
            import zipfile
            with zipfile.ZipFile(zpath) as zf:
                names = [n.replace("\\", "/") for n in zf.namelist()]
            self.assertIn(f"{bp.PORTABLE_TOP}/VariAI.CLI.exe", names)
            self.assertNotIn(f"{bp.PORTABLE_TOP}/VariAI.exe", names)
            self.assertFalse(any("/desktop/webview/" in n for n in names), names)
            self.assertFalse(any("skills/variai-edit" in n for n in names), names)
            self.assertFalse(any("examples" in n for n in names), names)
            csc_calls = [c for c in runner.calls if "/target:winexe" in c]
            self.assertEqual(csc_calls, [])

    def test_host_present_without_quiet_source_fails_without_artifacts(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            sdk = make_fake_sdk(tmp)
            rc, root, dist, build, runner = self._run_portable(
                tmp, extend=True, sdk=sdk, quiet=False)
            self.assertNotEqual(rc, 0)
            self.assertEqual(runner.calls, [], "缺失引导必须在外层构建/编译前失败")
            self.assertFalse((dist / bp.PORTABLE_DIRNAME).exists())
            self.assertFalse((dist / bp.PORTABLE_ZIP_FILENAME).exists())
            self.assertTrue((root / HOST_CS_REL).is_file())
            self.assertFalse((root / QUIET_CS_REL).exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
