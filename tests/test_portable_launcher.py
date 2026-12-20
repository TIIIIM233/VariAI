"""Targeted behavior tests for the portable launcher (task-208).

These tests stay inside isolated temporary directories, never open a real
GUI window (the GUI is lazily imported and replaced with a fake), and never
run the whole suite. They drive the public main(argv) seam and the launcher
helper functions against the real v2 backend and create_server.
"""

from __future__ import annotations

import contextlib
import http.client
import io
import json
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
for _p in (str(ROOT), str(SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from desktop import launcher  # noqa: E402
from vari_ai.app import op_store  # noqa: E402


STARTER = ROOT / "desktop" / "Starter.json"


def _add_model(directory, payload, name="model.json"):
    path = directory / name
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return path


VALID_ADD = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32"},
    },
    "modules": {"m": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}},
}


class CheckCommandTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

    def run_check(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = launcher.main(["check", *argv])
        return code, out.getvalue(), err.getvalue()

    def test_valid_model_returns_single_json_ok_and_shapes(self):
        path = _add_model(self.dir, VALID_ADD)
        code, out, err = self.run_check(str(path))
        self.assertEqual(code, 0, out + err)
        envelope = json.loads(out)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["issues"], [])
        self.assertIsInstance(envelope["warnings"], list)
        self.assertEqual(envelope["shapes"]["y"], ["B", "N"])
        self.assertNotIn("Traceback", out)

    def test_invalid_json_fails_nonzero_with_located_issues(self):
        path = self.dir / "broken.json"
        path.write_text("{ not json", encoding="utf-8")
        code, out, err = self.run_check(str(path))
        self.assertNotEqual(code, 0)
        envelope = json.loads(out)
        self.assertFalse(envelope["ok"])
        self.assertTrue(envelope["issues"])
        for issue in envelope["issues"]:
            self.assertIn("path", issue)
            self.assertIn("message", issue)
        self.assertNotIn("Traceback", out)

    def test_unknown_op_reports_module_path(self):
        payload = {
            "version": 2,
            "variables": {},
            "modules": {"m": {"op": "nope", "inputs": [], "outputs": []}},
        }
        path = _add_model(self.dir, payload)
        code, out, _ = self.run_check(str(path))
        self.assertNotEqual(code, 0)
        envelope = json.loads(out)
        self.assertFalse(envelope["ok"])
        self.assertEqual(envelope["issues"][0]["path"], "modules.m")

    def test_missing_file_is_usage_error_and_check_creates_nothing(self):
        missing = self.dir / "does-not-exist.json"
        code, out, err = self.run_check(str(missing))
        self.assertNotEqual(code, 0)
        envelope = json.loads(out)
        self.assertFalse(envelope["ok"])
        self.assertTrue(envelope["issues"])
        self.assertFalse(missing.exists())
        self.assertNotIn("Traceback", out + err)

    def test_non_ascii_path_and_spaces(self):
        nested = self.dir / "模型 目录"
        nested.mkdir(parents=True, exist_ok=True)
        path = _add_model(nested, VALID_ADD, name="测试模型.json")
        code, out, err = self.run_check(str(path))
        self.assertEqual(code, 0, out + err)
        envelope = json.loads(out)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["shapes"]["y"], ["B", "N"])

    def test_subgraphs_sidecar_warns_cautiously_without_claiming_valid(self):
        path = _add_model(self.dir, VALID_ADD)
        index = path.with_name(path.name + ".subgraphs.json")
        index.write_text("{ this index is malformed and must not be parsed }", encoding="utf-8")
        code, out, err = self.run_check(str(path))
        self.assertEqual(code, 0, out + err)
        envelope = json.loads(out)
        self.assertTrue(envelope["ok"])
        warnings = envelope["warnings"]
        self.assertTrue(warnings, "expected a cautious subgraph sidecar warning")
        joined = " ".join(warnings)
        self.assertTrue("subgraphs" in joined or "子图" in joined)
        self.assertIn("未核对", joined)
        self.assertNotIn("已验证", joined)

    def test_model_side_restricted_op_loads_and_validates(self):
        op_name = "LauncherTestKeep"
        model = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "N"]},
                "y": {"dtype": "float32"},
            },
            "modules": {"keep": {"op": op_name, "inputs": ["x"], "outputs": ["y"]}},
        }
        path = _add_model(self.dir, model)
        source = f"def {op_name}(x):\n    return x\n"
        ops_file = op_store.ops_path(path)
        ops_file.write_text(
            json.dumps({"version": 1, "ops": [{"name": op_name, "source": source}]}, ensure_ascii=False),
            encoding="utf-8",
        )
        code, out, err = self.run_check(str(path))
        self.assertEqual(code, 0, out + err)
        envelope = json.loads(out)
        self.assertTrue(envelope["ok"], out)
        self.assertEqual(envelope["shapes"]["y"], ["B", "N"])

    def test_invalid_model_side_ops_surface_as_issues(self):
        path = _add_model(self.dir, VALID_ADD)
        ops_file = op_store.ops_path(path)
        ops_file.write_text(
            json.dumps({"version": 1, "ops": [{"name": "OnlyName"}]}, ensure_ascii=False),
            encoding="utf-8",
        )
        code, out, err = self.run_check(str(path))
        self.assertNotEqual(code, 0)
        envelope = json.loads(out)
        self.assertFalse(envelope["ok"])
        self.assertTrue(envelope["issues"])
        issue_path = envelope["issues"][0].get("path", "")
        issue_msg = envelope["issues"][0].get("message", "")
        self.assertTrue(".ops.json" in issue_path or "算子" in issue_msg, envelope["issues"])


class StarterSampleTests(unittest.TestCase):
    def test_starter_resource_is_present_and_loads(self):
        self.assertTrue(STARTER.is_file(), STARTER)
        from vari_ai.document import Document
        doc = Document.load(STARTER.read_text(encoding="utf-8"))
        shapes = doc.shapes()
        self.assertEqual(shapes["x"], ("B", "N"))
        self.assertEqual(shapes["b"], ("B", "N"))
        self.assertEqual(shapes["gain"], ())
        self.assertEqual(shapes["y"], ("B", "4 * N"))

    def test_ai_task_axis_change_1_to_0_gives_four_b_by_n(self):
        from vari_ai.document import Document
        data = json.loads(STARTER.read_text(encoding="utf-8"))
        self.assertEqual(data["modules"]["join"]["axis"], 1)
        data["modules"]["join"]["axis"] = 0
        doc = Document.load(json.dumps(data, ensure_ascii=False))
        self.assertEqual(doc.shapes()["y"], ("4 * B", "N"))

    def test_check_on_starter_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "Starter.json"
            target.write_text(STARTER.read_text(encoding="utf-8"), encoding="utf-8")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = launcher.main(["check", str(target)])
            self.assertEqual(code, 0, out.getvalue())
            envelope = json.loads(out.getvalue())
            self.assertTrue(envelope["ok"])
            self.assertEqual(envelope["shapes"]["y"], ["B", "4 * N"])


class ServeAndSelfTestTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

    def test_serve_missing_file_errors_without_traceback(self):
        missing = self.dir / "nope.json"
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = launcher.main(["serve", str(missing)])
        self.assertNotEqual(code, 0)
        self.assertNotIn("Traceback", out.getvalue() + err.getvalue())

    def test_start_server_binds_loopback_serves_and_releases(self):
        path = _add_model(self.dir, VALID_ADD)
        server = launcher.start_model_server(path, 0, library_dir=self.dir / "lib")
        try:
            self.assertEqual(server.server_address[0], "127.0.0.1")
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/api/model")
            response = conn.getresponse()
            body = json.loads(response.read().decode("utf-8"))
            self.assertEqual(response.status, 200)
            self.assertTrue(body["ok"])
            conn.request("GET", "/")
            index = conn.getresponse()
            html = index.read().decode("utf-8", "ignore")
            self.assertEqual(index.status, 200)
            self.assertIn("VariAI", html)
            conn.close()
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        finally:
            with contextlib.suppress(Exception):
                server.server_close()

    def test_self_test_runs_isolated_without_gui_and_passes(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = launcher.main(["self-test"])
        text = out.getvalue() + err.getvalue()
        self.assertEqual(code, 0, text)
        self.assertIn("self-test", text)
        self.assertNotIn("Traceback", text)


class GuiDispatchTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        # task-210: the launcher starts the native WebView2 host via
        # desktop.native_window.run_native; the old desktop.gui chain is
        # retired. Provide a synthetic packaged resource root (host marker)
        # and a fake native seam so no real exe or GUI is started.
        self.host_exe = Path(self._tmp.name) / "desktop" / "webview" / "VariAI.Window.exe"
        self.host_exe.parent.mkdir(parents=True, exist_ok=True)
        self.host_exe.write_bytes(b"")
        self._root_patcher = mock.patch.object(
            launcher, "resource_root", return_value=Path(self._tmp.name)
        )
        self._root_patcher.start()
        self.addCleanup(self._root_patcher.stop)

        fake = types.ModuleType("desktop.native_window")

        def run_native(initial_model, resource_root):
            self.calls.append((initial_model, resource_root))
            return 0

        fake.run_native = run_native
        sys.modules["desktop.native_window"] = fake
        import desktop
        desktop.native_window = fake
        self.addCleanup(self._cleanup_fake)

    def _cleanup_fake(self):
        sys.modules.pop("desktop.native_window", None)
        try:
            import desktop
            if hasattr(desktop, "native_window"):
                delattr(desktop, "native_window")
        except Exception:
            pass

    def test_no_args_calls_run_native_with_none_and_root(self):
        code = launcher.main([])
        self.assertEqual(code, 0)
        self.assertEqual(len(self.calls), 1)
        initial_model, resource_root = self.calls[0]
        self.assertIsNone(initial_model)
        self.assertEqual(resource_root, launcher.resource_root())

    def test_drag_drop_path_passes_to_same_method(self):
        model = Path(self._tmp.name) / "dragged.json"
        model.write_text(json.dumps(VALID_ADD), encoding="utf-8")
        code = launcher.main([str(model)])
        self.assertEqual(code, 0)
        self.assertEqual(len(self.calls), 1)
        initial_model, resource_root = self.calls[0]
        self.assertEqual(initial_model, Path(str(model)))
        self.assertEqual(resource_root, launcher.resource_root())

    def test_help_switches_print_usage_without_starting_native(self):
        for switch in ("--help", "-h", "/?"):
            with self.subTest(switch=switch):
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    code = launcher.main([switch])
                text = out.getvalue()
                self.assertEqual(code, 0)
                self.assertEqual(err.getvalue(), "")
                self.assertIn("用法", text)
                for item in (
                    "VariAI.exe [模型]", "check", "serve", "self-test",
                    "library", "library --help", "--help", "-h", "/?",
                ):
                    self.assertIn(item, text)
                self.assertEqual(self.calls, [])

    def test_similar_ordinary_paths_still_open_gui(self):
        for name in ("--help.json", "-h.json", "--help=1"):
            with self.subTest(name=name):
                self.calls.clear()
                code = launcher.main([name])
                self.assertEqual(code, 0)
                self.assertEqual(self.calls, [(Path(name), launcher.resource_root())])

    @mock.patch.object(launcher, "run_library", return_value=7)
    def test_library_help_is_forwarded_not_intercepted(self, run_library):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = launcher.main(["library", "--help"])
        self.assertEqual(code, 7)
        self.assertEqual(out.getvalue() + err.getvalue(), "")
        run_library.assert_called_once_with(["--help"])
        self.assertEqual(self.calls, [])


class ResourceRootTests(unittest.TestCase):
    def test_dev_resource_root_points_at_repo_with_starter(self):
        root = launcher.resource_root()
        self.assertEqual(root, ROOT)
        self.assertTrue((root / "desktop" / "Starter.json").is_file())

    def test_frozen_resource_root_uses_meipass(self):
        with tempfile.TemporaryDirectory() as td:
            meipass = Path(td)
            (meipass / "desktop").mkdir(parents=True, exist_ok=True)
            (meipass / "desktop" / "Starter.json").write_text("{}", encoding="utf-8")
            with mock.patch.object(sys, "frozen", True, create=True), mock.patch.object(sys, "_MEIPASS", str(meipass), create=True):
                root = launcher.resource_root()
            self.assertEqual(root, meipass)


if __name__ == "__main__":
    unittest.main(verbosity=2)
