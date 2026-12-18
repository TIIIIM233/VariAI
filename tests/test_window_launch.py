"""Isolated mocked launch tests for the native desktop entry (task-210).

These tests never start the real VariAI.Window.exe, a loopback server, a
browser, or the old Tk GUI. The native seam desktop.native_window.run_native
is replaced with an in-memory fake, resource_root is redirected to a synthetic
temp tree, and a raising fake desktop.gui proves the retired launch chain and
the browser/serve fallback are never used. LOCALAPPDATA and
VARI_AI_LIBRARY_DIR point at a unique temp directory for the whole module.
"""

from __future__ import annotations

import ast
import contextlib
import inspect
import io
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
for _p in (str(ROOT), str(SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

# Isolate every user profile / library / lock path before importing launcher.
_ENV_ROOT = Path(tempfile.mkdtemp(prefix="variai-wlaunch-env-"))
(_ENV_ROOT / "localappdata").mkdir(parents=True, exist_ok=True)
(_ENV_ROOT / "library").mkdir(parents=True, exist_ok=True)
os.environ["LOCALAPPDATA"] = str(_ENV_ROOT / "localappdata")
os.environ["VARI_AI_LIBRARY_DIR"] = str(_ENV_ROOT / "library")

from desktop import launcher  # noqa: E402


VALID_ADD = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32"},
    },
    "modules": {"m": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}},
}

HOST_REL = Path("desktop") / "webview" / "VariAI.Window.exe"


class NativeLaunchTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-wlaunch-")
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

        # Synthetic packaged resource root containing the native host marker.
        self.host_exe = self.tmp / HOST_REL
        self.host_exe.parent.mkdir(parents=True, exist_ok=True)
        self.host_exe.write_bytes(b"")

        self._root_patcher = mock.patch.object(
            launcher, "resource_root", return_value=self.tmp
        )
        self._root_patcher.start()
        self.addCleanup(self._root_patcher.stop)

        # Fake for the new native window seam.
        self.native_calls = []
        self.native_module = types.ModuleType("desktop.native_window")

        def run_native(initial_model, resource_root):
            self.native_calls.append((initial_model, resource_root))
            return 0

        self.native_module.run_native = run_native

        # Raising fake for the retired old GUI chain: proves no fallback and
        # also guarantees a real Tk window can never open during these tests.
        self.gui_calls = []
        self.gui_module = types.ModuleType("desktop.gui")

        def run_gui(initial_model, resource_root):
            self.gui_calls.append((initial_model, resource_root))
            raise AssertionError("retired desktop.gui launch chain must not be used")

        self.gui_module.run_gui = run_gui

        self._modules_patcher = mock.patch.dict(sys.modules, {
            "desktop.native_window": self.native_module,
            "desktop.gui": self.gui_module,
        })
        self._modules_patcher.start()
        self.addCleanup(self._modules_patcher.stop)

        import desktop
        self._desktop = desktop
        self._had_native = hasattr(desktop, "native_window")
        self._orig_native = getattr(desktop, "native_window", None)
        self._had_gui = hasattr(desktop, "gui")
        self._orig_gui = getattr(desktop, "gui", None)
        desktop.native_window = self.native_module
        desktop.gui = self.gui_module
        self.addCleanup(self._restore_desktop_attrs)

        # Safety nets: no external browser and no real loopback server.
        self._wb_patcher = mock.patch("webbrowser.open")
        self.webbrowser_open = self._wb_patcher.start()
        self.addCleanup(self._wb_patcher.stop)

        self._server_patcher = mock.patch.object(
            launcher,
            "start_model_server",
            side_effect=AssertionError("launch path must not start a server"),
        )
        self.start_model_server = self._server_patcher.start()
        self.addCleanup(self._server_patcher.stop)

    def _restore_desktop_attrs(self):
        try:
            if self._had_native:
                self._desktop.native_window = self._orig_native
            else:
                with contextlib.suppress(AttributeError):
                    delattr(self._desktop, "native_window")
            if self._had_gui:
                self._desktop.gui = self._orig_gui
            else:
                with contextlib.suppress(AttributeError):
                    delattr(self._desktop, "gui")
        except Exception:
            pass

    def run_main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = launcher.main(list(argv))
        return code, out.getvalue(), err.getvalue()


class NativeLaunchDispatchTests(NativeLaunchTestBase):
    def test_double_click_no_args_launches_native_with_none_and_root(self):
        code, out, err = self.run_main()
        self.assertEqual(code, 0, out + err)
        self.assertEqual(len(self.native_calls), 1, err)
        initial_model, resource_root = self.native_calls[0]
        self.assertIsNone(initial_model)
        self.assertEqual(resource_root, self.tmp)
        self.assertEqual(self.gui_calls, [])
        self.webbrowser_open.assert_not_called()
        self.start_model_server.assert_not_called()

    def test_drag_drop_single_path_launches_native(self):
        model = self.tmp / "dragged.json"
        model.write_text(json.dumps(VALID_ADD, ensure_ascii=False), encoding="utf-8")
        code, out, err = self.run_main(str(model))
        self.assertEqual(code, 0, out + err)
        self.assertEqual(len(self.native_calls), 1, err)
        initial_model, resource_root = self.native_calls[0]
        self.assertEqual(initial_model, Path(str(model)))
        self.assertEqual(resource_root, self.tmp)
        self.assertEqual(self.gui_calls, [])
        self.webbrowser_open.assert_not_called()

    def test_missing_host_reports_runtime_error_without_fallback(self):
        self.host_exe.unlink()
        code, out, err = self.run_main()
        self.assertEqual(code, 2, out + err)
        self.assertIn("运行时", err)
        self.assertIn("VariAI.Window.exe", err)
        self.assertIn("webview", err)
        # No native call, no old GUI, no browser/server fallback.
        self.assertEqual(self.native_calls, [])
        self.assertEqual(self.gui_calls, [])
        self.webbrowser_open.assert_not_called()
        self.start_model_server.assert_not_called()

    def test_native_window_import_error_is_hard_error_no_browser(self):
        # Host marker exists; force both package and direct-script imports to fail.
        with mock.patch.dict(sys.modules, {
            "desktop.native_window": None,
            "native_window": None,
        }):
            code, out, err = self.run_main()
        self.assertEqual(code, 2, out + err)
        self.assertIn("native_window", err)
        self.assertEqual(self.native_calls, [])
        self.assertEqual(self.gui_calls, [])
        self.webbrowser_open.assert_not_called()
        self.start_model_server.assert_not_called()

    def test_run_native_file_not_found_is_generic_failure_not_missing_host(self):
        # An arbitrary FileNotFoundError from inside the native session (e.g. a
        # missing dragged model or library) must NOT be misreported as a missing
        # WebView2 host/runtime; only the host-exe pre-check does that.
        def raise_not_found(initial_model, resource_root):
            self.native_calls.append((initial_model, resource_root))
            raise FileNotFoundError(2, "model file missing", str(self.tmp / "gone.json"))

        self.native_module.run_native = raise_not_found
        code, out, err = self.run_main()
        self.assertEqual(code, 1, out + err)
        self.assertIn("桌面窗口运行失败", err)
        self.assertIn("FileNotFoundError", err)
        self.assertIn("gone.json", err)
        self.assertNotIn("缺少桌面运行时宿主程序", err)
        self.assertNotIn("请使用完整打包", err)
        self.assertEqual(len(self.native_calls), 1)
        self.assertEqual(self.gui_calls, [])
        self.webbrowser_open.assert_not_called()
        # The test/source process is not a frozen GUI build: box helper no-ops.
        self.assertFalse(launcher._gui_error_box("probe"))

    def test_run_native_generic_failure_does_not_open_browser(self):
        def boom(initial_model, resource_root):
            self.native_calls.append((initial_model, resource_root))
            raise RuntimeError("native session crashed")

        self.native_module.run_native = boom
        code, out, err = self.run_main()
        self.assertEqual(code, 1, out + err)
        self.assertIn("桌面窗口运行失败", err)
        self.assertIn("native session crashed", err)
        self.assertEqual(self.gui_calls, [])
        self.webbrowser_open.assert_not_called()
        self.start_model_server.assert_not_called()


class ExplicitCommandRoutingTests(NativeLaunchTestBase):
    def test_explicit_subcommands_do_not_launch_gui(self):
        with mock.patch.object(launcher, "run_gui_action") as gui_action, \
                mock.patch.object(launcher, "run_check", return_value=0) as run_check, \
                mock.patch.object(launcher, "run_serve", return_value=0) as run_serve, \
                mock.patch.object(launcher, "run_library", return_value=0) as run_library, \
                mock.patch.object(launcher, "run_self_test", return_value=0) as run_self_test:
            launcher.main(["check", "m.json"])
            run_check.assert_called_once_with(["m.json"])
            gui_action.assert_not_called()

            launcher.main(["serve", "m.json"])
            run_serve.assert_called_once_with(["m.json"])
            gui_action.assert_not_called()

            launcher.main(["library", "list"])
            run_library.assert_called_once_with(["list"])
            gui_action.assert_not_called()

            launcher.main(["self-test"])
            run_self_test.assert_called_once_with([])
            gui_action.assert_not_called()

    def test_no_args_and_drag_route_to_gui_action(self):
        with mock.patch.object(launcher, "run_gui_action", return_value=0) as gui_action:
            launcher.main([])
            gui_action.assert_called_once_with(None)
            gui_action.reset_mock()

            launcher.main(["dropped.json"])
            gui_action.assert_called_once()
            args, _kwargs = gui_action.call_args
            self.assertEqual(args[0], Path("dropped.json"))


class LauncherContractStaticTests(unittest.TestCase):
    def test_run_gui_action_lazily_imports_native_and_has_no_legacy_chain(self):
        func_src = inspect.getsource(launcher.run_gui_action)
        self.assertIn("desktop.native_window", func_src)
        self.assertIn("run_native", func_src)
        self.assertNotIn("from desktop.gui import", func_src)
        self.assertNotIn("run_gui(model, root)", func_src)
        self.assertIn("run_native(model, root)", func_src)
        self.assertNotIn("webbrowser", func_src)
        self.assertNotIn("serve_forever", func_src)
        self.assertNotIn("Popen", func_src)

    def test_native_window_not_imported_at_module_top_level(self):
        source = inspect.getsource(launcher)
        module = ast.parse(source)
        for node in module.body:
            if isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                self.assertFalse(
                    mod == "desktop.native_window" or mod.endswith(".native_window"),
                    "native_window must be imported lazily, not at module top level",
                )
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertFalse(
                        alias.name == "desktop.native_window"
                        or alias.name.endswith(".native_window"),
                        "native_window must be imported lazily, not at module top level",
                    )


class NativeErrorBoxWiringTests(NativeLaunchTestBase):
    def test_error_paths_invoke_box_helper_but_success_does_not(self):
        with mock.patch.object(launcher, "_gui_error_box") as box:
            self.host_exe.unlink()
            code, _out, _err = self.run_main()
            self.assertEqual(code, 2)
            self.assertTrue(box.called)
            box.reset_mock()

            self.host_exe.write_bytes(b"")

            def boom(initial_model, resource_root):
                raise RuntimeError("boom")

            self.native_module.run_native = boom
            code, _out, _err = self.run_main()
            self.assertEqual(code, 1)
            self.assertTrue(box.called)
            box.reset_mock()

            self.native_module.run_native = lambda m, r: 0
            code, _out, _err = self.run_main()
            self.assertEqual(code, 0)
            box.assert_not_called()


class NativeErrorBoxGateTests(unittest.TestCase):
    def test_no_box_in_source_or_test(self):
        self.assertFalse(getattr(sys, "frozen", False))
        self.assertFalse(launcher._gui_error_box("probe"))

    def test_box_calls_messagebox_when_frozen_windows(self):
        fake_user32 = mock.MagicMock()
        fake_windll = mock.MagicMock(user32=fake_user32)
        fake_ctypes = mock.MagicMock(windll=fake_windll)
        with mock.patch.object(sys, "platform", "win32"), \
                mock.patch.object(sys, "frozen", True, create=True), \
                mock.patch.dict(sys.modules, {"ctypes": fake_ctypes}):
            shown = launcher._gui_error_box("中文启动错误", "VariAI")
        self.assertTrue(shown)
        fake_user32.MessageBoxW.assert_called_once()
        args, _kwargs = fake_user32.MessageBoxW.call_args
        self.assertEqual(args[1], "中文启动错误")
        self.assertEqual(args[2], "VariAI")
        self.assertTrue(args[3] & 0x10)


if __name__ == "__main__":
    unittest.main(verbosity=2)
