"""Offscreen tests for the VariAI desktop management controller.

No real Tk window is created.  The controller holds all logic and talks to a
passive view through a small services boundary; tests supply a fake services
object and real loopback servers on ephemeral ports (port 0) inside isolated
temporary directories.  examples/model.json is never read.
"""

from __future__ import annotations

import inspect
import json
import queue
import sys
import tempfile
import unittest
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
for _p in (str(_ROOT), str(_ROOT / "src")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import desktop.gui as gui  # noqa: E402
from vari_ai.app.server import create_server  # noqa: E402
from vari_ai.shape_ops import installed_shape_ops  # noqa: E402

VALID_MODEL = json.dumps(
    {"version": 2, "variables": {"x": {"dtype": "float32", "shape": ["B", "N"]}},
     "modules": {}},
    ensure_ascii=False,
)

VALID_MODEL_F64 = VALID_MODEL.replace("float32", "float64")

INVALID_MODEL = json.dumps(
    {"version": 2, "variables": "not-an-object", "modules": {}}, ensure_ascii=False
)

SECRET_MARKER = "SECRET_BODY_MARKER_VAR"

class FakeServices:
    """Records view and environment calls; returns scripted answers."""

    def __init__(self, *, open_path=None, save_path=None, demo_path=None,
                 confirm_stop=True, confirm_switch=True, open_url_result=True):
        self.open_path = Path(open_path) if open_path else None
        self.save_path = Path(save_path) if save_path else None
        self.demo_path = Path(demo_path) if demo_path else None
        self.confirm_stop_result = confirm_stop
        self.confirm_switch_result = confirm_switch
        self.open_url_result = open_url_result
        self.calls = []
        self.errors = []
        self.infos = []
        self.restores = 0
        self.copies = []
        self.opened = []

    def ask_open_model(self):
        self.calls.append("open_model")
        return self.open_path

    def ask_save_new(self, default_name, initial_dir):
        self.calls.append(("save_new", default_name))
        return self.save_path

    def ask_save_demo(self, default_name, initial_dir):
        self.calls.append(("save_demo", default_name))
        return self.demo_path

    def confirm_stop(self, model_path):
        self.calls.append(("confirm_stop", str(model_path)))
        return self.confirm_stop_result

    def confirm_switch(self, old_path, new_path):
        self.calls.append(("confirm_switch", str(old_path), str(new_path)))
        return self.confirm_switch_result

    def show_error(self, title, message):
        self.errors.append((title, message))
        self.calls.append(("error", title, message))

    def show_info(self, title, message):
        self.infos.append((title, message))
        self.calls.append(("info", title, message))

    def restore_window(self):
        self.restores += 1
        self.calls.append("restore")

    def copy_text(self, text):
        self.copies.append(text)
        self.calls.append(("copy", text))

    def open_url(self, uri):
        self.opened.append(uri)
        self.calls.append(("open_url", uri))
        return self.open_url_result

class GuiTestBase(unittest.TestCase):
    def setUp(self):
        # 首先保存进入本测试时两份全局注册表的完整实时快照。测试发现阶段其他模块
        # （如 test_subgraph_expand）可能已注册自定义算子；cleanup 必须恢复到该入口状态，
        # 而不是 desktop.gui 导入时捕获的旧基线，否则会清掉同会话其他测试模块的注册。
        entry_shape = dict(gui._shape_ops._INSTALLED)
        entry_module = dict(gui._module._REGISTRY)

        def _restore_entry_registries():
            try:
                gui._shape_ops._INSTALLED.clear()
                gui._shape_ops._INSTALLED.update(entry_shape)
            except Exception:
                pass
            try:
                gui._module._REGISTRY.clear()
                gui._module._REGISTRY.update(entry_module)
            except Exception:
                pass

        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.base = self.tmp / "VariAI"
        self.resource = self.tmp / "resource"
        (self.resource / "desktop").mkdir(parents=True, exist_ok=True)
        (self.resource / "docs" / "desktop").mkdir(parents=True, exist_ok=True)
        self.starter = self.resource / "desktop" / "Starter.json"
        self.starter.write_text(VALID_MODEL, encoding="utf-8")
        self._locks = []
        # 早于 make_controller 的 _do_stop cleanup 注册；LIFO 下 _do_stop 先停服并做基线清理，
        # 本恢复随后把注册表还原到测试入口：既移除本测试注册的算子，又保留其他模块的注册。
        self.addCleanup(_restore_entry_registries)

    def tearDown(self):
        for lock in self._locks:
            try:
                lock.release()
            except Exception:
                pass

    def make_controller(self, services=None, *, server_factory=None, attacher=None):
        services = services or FakeServices()
        q = queue.Queue()
        attached = []

        def fake_attach(server, dispatch):
            attached.append((server, dispatch))

        factory = server_factory
        if factory is None:
            def factory(path, host="127.0.0.1", port=0, library_dir=None):
                return create_server(path, host=host, port=port, library_dir=library_dir)

        controller = gui.DesktopController(
            self.base, self.resource, services,
            server_factory=factory,
            attacher=attacher or fake_attach,
            queue=q,
        )
        self.addCleanup(lambda: controller._do_stop() if controller.running else None)
        return controller, services, q, attached

    def write_model(self, name="model.json", text=VALID_MODEL):
        path = self.tmp / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def write_ops(self, model, entries):
        # entries is a list of (op_name, source) tuples.
        doc = {"version": 1, "ops": [{"name": n, "source": s} for n, s in entries]}
        ops_file = model.with_name(model.name + ".ops.json")
        ops_file.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        return ops_file

    def hold_lock(self, path):
        lock = gui.acquire_path_lock(path)
        self._locks.append(lock)
        return lock

class PathAndWelcomeTests(GuiTestBase):
    def test_data_root_uses_localappdata_override(self):
        root = gui.default_data_root({"LOCALAPPDATA": str(self.tmp)})
        self.assertEqual(root, self.tmp / "VariAI")
        self.assertEqual(gui.welcome_path(root), root / "Projects" / "Welcome.json")
        self.assertEqual(gui.imports_dir(root), root / "Imports")

    def test_ensure_welcome_initializes_once_from_starter(self):
        target = gui.ensure_welcome(self.base, self.resource)
        self.assertEqual(target, self.base / "Projects" / "Welcome.json")
        self.assertTrue(target.is_file())
        self.assertEqual(target.read_text(encoding="utf-8"), VALID_MODEL)
        # Existing Welcome is never overwritten, even if the starter changes.
        self.starter.write_text(VALID_MODEL_F64, encoding="utf-8")
        again = gui.ensure_welcome(self.base, self.resource)
        self.assertEqual(again, target)
        self.assertIn("float32", target.read_text(encoding="utf-8"))

    def test_ensure_welcome_refuses_when_companion_exists(self):
        projects = self.base / "Projects"
        projects.mkdir(parents=True, exist_ok=True)
        welcome = projects / "Welcome.json"
        (projects / "Welcome.json.ops.json").write_text("{}", encoding="utf-8")
        with self.assertRaises(gui.WelcomeUnavailable):
            gui.ensure_welcome(self.base, self.resource)
        self.assertFalse(welcome.exists())

    def test_ensure_welcome_missing_starter_is_safe_failure(self):
        self.starter.unlink()
        with self.assertRaises(gui.WelcomeUnavailable):
            gui.ensure_welcome(self.base, self.resource)
        self.assertFalse((self.base / "Projects" / "Welcome.json").exists())

class ImportValidationAndCopyTests(GuiTestBase):
    def test_validate_accepts_v2_model(self):
        doc = gui.validate_model_text(VALID_MODEL)
        self.assertEqual(doc["version"], 2)
        self.assertIn("variables", doc)
        self.assertIn("modules", doc)

    def test_validate_rejects_empty_malformed_and_non_object(self):
        for bad in ("", "   ", "not json", "[]", "null", "{}"):
            with self.subTest(bad=bad):
                with self.assertRaises(gui.ImportModelError):
                    gui.validate_model_text(bad)

    def test_validate_rejects_bad_variables_with_open_model_advice(self):
        with self.assertRaises(gui.ImportModelError) as ctx:
            gui.validate_model_text(INVALID_MODEL)
        message = str(ctx.exception)
        self.assertIn("打开模型", message)
        self.assertIn("伴随文件", message)
        self.assertIn("自定义算子", message)

    def test_write_import_copy_is_unique_and_never_overwrites(self):
        first = gui.write_import_copy(self.base, VALID_MODEL)
        second = gui.write_import_copy(self.base, VALID_MODEL)
        self.assertTrue(first.is_absolute())
        self.assertTrue(second.is_absolute())
        self.assertNotEqual(first, second)
        self.assertTrue(first.exists() and second.exists())
        self.assertEqual(first.read_text(encoding="utf-8"), VALID_MODEL)
        self.assertEqual(second.read_text(encoding="utf-8"), VALID_MODEL)
        self.assertIn("Imports", first.parts)
        marker = self.base / "Imports" / "keep.txt"
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text("keep", encoding="utf-8")
        gui.write_import_copy(self.base, VALID_MODEL)
        self.assertEqual(marker.read_text(encoding="utf-8"), "keep")

class LockTests(GuiTestBase):
    def test_same_path_mutex_conflicts_then_reacquires_after_release(self):
        model = self.write_model("lock-a.json")
        lock = self.hold_lock(model)
        with self.assertRaises(gui.ModelLockError):
            gui.acquire_path_lock(model)
        other = self.write_model("lock-b.json")
        other_lock = gui.acquire_path_lock(other)
        other_lock.release()
        lock.release()
        again = gui.acquire_path_lock(model)
        again.release()


class ControllerFlowTests(GuiTestBase):
    def test_startup_explicit_model_serves_in_place_without_copy(self):
        model = self.write_model("drag.json")
        svc = FakeServices()
        c, svc, q, attached = self.make_controller(svc)
        status = c.startup(model)
        self.assertEqual(status, "started")
        self.assertTrue(c.running)
        self.assertEqual(c.model_path, model)
        self.assertTrue(c.url and c.url.startswith("http://127.0.0.1:"))
        self.assertEqual(len(attached), 1)
        self.assertEqual(attached[0][1], q.put)
        self.assertTrue(any(u.startswith("http://127.0.0.1:") for u in svc.opened))
        # An argv or drag-to-EXE path is served in place: no Welcome or Imports copy.
        self.assertFalse((self.base / "Projects").exists())
        self.assertFalse((self.base / "Imports").exists())

    def test_startup_no_arg_initializes_welcome(self):
        svc = FakeServices()
        c, svc, q, attached = self.make_controller(svc)
        status = c.startup(None)
        self.assertEqual(status, "started")
        self.assertTrue(c.running)
        self.assertEqual(c.model_path, self.base / "Projects" / "Welcome.json")
        self.assertTrue((self.base / "Projects" / "Welcome.json").exists())

    def test_startup_missing_file_offers_safe_selection(self):
        missing = self.tmp / "nope.json"
        chosen = self.write_model("chosen.json")
        svc = FakeServices(open_path=chosen)
        c, svc, q, attached = self.make_controller(svc)
        status = c.startup(missing)
        self.assertEqual(status, "started")
        self.assertTrue(c.running)
        self.assertEqual(c.model_path, chosen)
        self.assertIn("open_model", svc.calls)
        self.assertTrue(svc.restores >= 1)

    def test_stop_confirm_cancel_and_restart(self):
        model = self.write_model("life.json")
        svc = FakeServices(confirm_stop=True)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(model)
        url1 = c.url
        svc.confirm_stop_result = False
        self.assertEqual(c.request_stop(), "cancelled")
        self.assertTrue(c.running)
        self.assertEqual(c.url, url1)
        svc.confirm_stop_result = True
        self.assertEqual(c.request_stop(), "stopped")
        self.assertFalse(c.running)
        self.assertIsNone(c.url)
        c.open_canvas()
        self.assertTrue(c.running)
        self.assertTrue(c.url and c.url.startswith("http://127.0.0.1:"))

    def test_close_confirmation_controls_window_close(self):
        model = self.write_model("close.json")
        svc = FakeServices(confirm_stop=False)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(model)
        self.assertFalse(c.request_close())
        self.assertTrue(c.running)
        svc.confirm_stop_result = True
        self.assertTrue(c.request_close())
        self.assertFalse(c.running)

    def test_switch_cancel_preserves_old_server(self):
        old_model = self.write_model("old.json")
        new_model = self.write_model("new.json", VALID_MODEL_F64)
        svc = FakeServices(confirm_switch=False)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(old_model)
        old_server, old_url = c.server, c.url
        result = c._switch_to(new_model)
        self.assertEqual(result, "cancelled")
        self.assertIs(c.server, old_server)
        self.assertEqual(c.url, old_url)
        self.assertTrue(c.running)

    def test_switch_confirm_stops_old_and_serves_new(self):
        old_model = self.write_model("old2.json")
        new_model = self.write_model("new2.json")
        svc = FakeServices(confirm_switch=True)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(old_model)
        old_server = c.server
        result = c._switch_to(new_model)
        self.assertEqual(result, "switched")
        self.assertIsNot(c.server, old_server)
        self.assertEqual(c.model_path, new_model)
        self.assertTrue(c.running)
        self.assertTrue(any(u.startswith("http://127.0.0.1:") for u in svc.opened))

    def test_switch_locked_new_path_keeps_old_server(self):
        old_model = self.write_model("old3.json")
        locked_model = self.write_model("locked3.json")
        held = self.hold_lock(locked_model)
        svc = FakeServices(confirm_switch=True)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(old_model)
        old_server = c.server
        result = c._switch_to(locked_model)
        self.assertEqual(result, "locked")
        self.assertIs(c.server, old_server)
        self.assertTrue(c.running)
        self.assertTrue(any("另一个" in message for _, message in svc.errors))

    def test_browser_failure_restores_window_but_keeps_server(self):
        model = self.write_model("browser.json")
        svc = FakeServices(open_url_result=False)
        c, svc, q, attached = self.make_controller(svc)
        ok = c.start_and_serve(model)
        self.assertTrue(ok)
        self.assertTrue(c.running)
        self.assertFalse(c.browser_ok)
        self.assertTrue(svc.restores >= 1)
        svc.open_url_result = True
        c.open_canvas()
        self.assertTrue(any(u.startswith("http://127.0.0.1:") for u in svc.opened))

    def test_queue_dispatches_all_six_actions(self):
        model = self.write_model("queue.json")
        # Dev resource has the manual and the AI markdown fallback, but no built ai.html.
        (self.resource / "docs" / "desktop" / "visual.html").write_text("<html></html>", encoding="utf-8")
        (self.resource / "docs" / "desktop" / "AI.md").write_text("# AI", encoding="utf-8")
        svc = FakeServices(
            open_path=model, save_path=self.tmp / "q-new.json",
            demo_path=self.tmp / "q-demo.json", confirm_switch=True,
        )
        c, svc, q, attached = self.make_controller(svc)
        c.startup(model)
        q.put("manage")
        q.put("visual")
        q.put("ai")
        q.put("open")
        c.drain_queue()
        self.assertTrue(svc.restores >= 1)
        self.assertTrue(any(u.endswith("visual.html") for u in svc.opened))
        self.assertTrue(any(u.endswith("AI.md") for u in svc.opened))
        q.put("new")
        q.put("demo")
        c.drain_queue()
        self.assertTrue((self.tmp / "q-new.json").exists())
        self.assertTrue((self.tmp / "q-demo.json").exists())
        # Unknown actions and malformed tuples are ignored, never raised.
        q.put("not-a-real-action")
        q.put(("weird", 1))
        c.drain_queue()
        self.assertTrue(c.running)

    def test_import_tuple_creates_copy_and_switches(self):
        old_model = self.write_model("imp-old.json")
        svc = FakeServices(confirm_switch=True)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(old_model)
        # VALID_MODEL has exactly one lowercase x: the root variable name.
        body = VALID_MODEL.replace("x", SECRET_MARKER)
        q.put(("import", body))
        c.drain_queue()
        copies = list((self.base / "Imports").glob("*.json"))
        self.assertEqual(len(copies), 1)
        copy_path = copies[0].resolve()
        self.assertTrue(copy_path.is_absolute())
        self.assertEqual(copy_path.read_text(encoding="utf-8"), body)
        self.assertIn(str(copy_path), svc.copies)
        self.assertTrue(any(str(copy_path) in message for _, message in svc.infos))
        for _, message in svc.infos + svc.errors:
            self.assertNotIn(SECRET_MARKER, message)
        self.assertEqual(c.model_path, copy_path)
        self.assertTrue(c.running)

    def test_import_invalid_text_does_not_write_or_replace(self):
        old_model = self.write_model("imp-bad.json")
        svc = FakeServices(confirm_switch=True)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(old_model)
        old_server = c.server
        q.put(("import", INVALID_MODEL))
        c.drain_queue()
        imports_dir = self.base / "Imports"
        if imports_dir.exists():
            self.assertEqual(list(imports_dir.glob("*.json")), [])
        self.assertIs(c.server, old_server)
        self.assertTrue(c.running)
        self.assertTrue(any("打开模型" in message for _, message in svc.errors))

    def test_import_switch_cancel_keeps_old_and_preserves_copy(self):
        old_model = self.write_model("imp-keep.json")
        svc = FakeServices(confirm_switch=False)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(old_model)
        old_server, old_url = c.server, c.url
        q.put(("import", VALID_MODEL))
        c.drain_queue()
        copies = list((self.base / "Imports").glob("*.json"))
        self.assertEqual(len(copies), 1)
        self.assertIs(c.server, old_server)
        self.assertEqual(c.url, old_url)
        self.assertTrue(c.running)

    def test_new_refuses_existing_and_companion_paths(self):
        model = self.write_model("exists.json")
        svc = FakeServices(save_path=model)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(model)
        before = model.read_text(encoding="utf-8")
        result = c.action_new()
        self.assertEqual(result, "exists")
        self.assertEqual(model.read_text(encoding="utf-8"), before)
        companion_only = self.tmp / "side.json"
        (self.tmp / "side.json.ops.json").write_text("{}", encoding="utf-8")
        svc.save_path = companion_only
        result = c.action_new()
        self.assertEqual(result, "exists")
        self.assertFalse(companion_only.exists())

    def test_open_cancel_and_missing_are_safe(self):
        model = self.write_model("open.json")
        svc = FakeServices(open_path=None)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(model)
        self.assertEqual(c.action_open(), "cancel")
        svc.open_path = self.tmp / "ghost.json"
        self.assertEqual(c.action_open(), "missing")
        self.assertTrue(c.running)

    def test_dispatch_continues_after_handler_error(self):
        svc = FakeServices()
        c, svc, q, attached = self.make_controller(svc)
        q.put("manage")
        q.put(("import", "not json"))
        q.put("manage")
        c.drain_queue()
        self.assertEqual(svc.restores, 2)
        self.assertTrue(len(svc.errors) >= 1)

    def test_attach_runs_before_serve_thread(self):
        order = []

        class FakeServer:
            server_address = ("127.0.0.1", 0)

            def __init__(self, path):
                self.attached = False

            def serve_forever(self):
                if not self.attached:
                    raise RuntimeError("serve before attach")
                order.append("serve")

            def shutdown(self):
                pass

            def server_close(self):
                pass

        def factory(path, host="127.0.0.1", port=0, library_dir=None):
            return FakeServer(path)

        def attacher(server, dispatch):
            server.attached = True
            order.append("attach")

        svc = FakeServices()
        c, svc, q, attached = self.make_controller(svc, server_factory=factory, attacher=attacher)
        model = self.write_model("order.json")
        ok = c.start_and_serve(model)
        self.assertTrue(ok)
        c._do_stop()
        self.assertEqual(order, ["attach", "serve"])

    def test_startup_handles_chinese_and_space_path(self):
        model = self.write_model("中文 目录/模型.json")
        svc = FakeServices()
        c, svc, q, attached = self.make_controller(svc)
        status = c.startup(model)
        self.assertEqual(status, "started")
        self.assertTrue(c.running)
        self.assertEqual(c.model_path, model)
        self.assertTrue(c.url.startswith("http://127.0.0.1:"))

    def test_switch_isolates_global_ops_across_projects(self):
        dir_a = self.tmp / "projA"
        dir_b = self.tmp / "projB"
        dir_a.mkdir()
        dir_b.mkdir()
        model_a = dir_a / "A.json"
        model_b = dir_b / "B.json"
        model_a.write_text(VALID_MODEL, encoding="utf-8")
        model_b.write_text(VALID_MODEL, encoding="utf-8")
        # Same op name, different source. The trailing comment keeps both
        # sources valid while making their source strings differ.
        sa = "def CrossOp(x): return x[:-1]"
        sb = "def CrossOp(x): return x[:-1]  # B variant"
        self.write_ops(model_a, [("CrossOp", sa)])
        self.write_ops(model_b, [("CrossOp", sb)])
        svc = FakeServices(confirm_switch=True)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(model_a)
        self.assertIn("CrossOp", installed_shape_ops())
        a_model_bytes = model_a.read_text(encoding="utf-8")
        a_ops_bytes = (dir_a / "A.json.ops.json").read_text(encoding="utf-8")
        result = c._switch_to(model_b)
        self.assertEqual(result, "switched")
        self.assertEqual(c.model_path, model_b)
        self.assertTrue(c.running)
        self.assertIn("CrossOp", installed_shape_ops())
        self.assertIn("B variant", installed_shape_ops()["CrossOp"].source)
        # Switching never modifies the previous project files.
        self.assertEqual(model_a.read_text(encoding="utf-8"), a_model_bytes)
        self.assertEqual((dir_a / "A.json.ops.json").read_text(encoding="utf-8"), a_ops_bytes)

    def test_run_gui_refresh_polls_drain_queue(self):
        source = inspect.getsource(gui.run_gui)
        self.assertIn("drain_queue()", source)
        self.assertIn("root.after(", source)
        self.assertIn("打开模型", source)
        c, svc, q, attached = self.make_controller(FakeServices())
        c.drain_queue()
        q.put("manage")
        c.drain_queue()
        self.assertTrue(svc.restores >= 1)

    def test_stop_cleans_custom_ops_and_opsless_copy_does_not_open(self):
        op_source = "def DropLast(x): return x[:-1]"
        drop_model = json.dumps({
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "out": {"dtype": "float32"},
    },
    "modules": {"drop": {"op": "DropLast", "inputs": ["x"], "outputs": ["out"]}},
}, ensure_ascii=False)
        paired_dir = self.tmp / "projP"
        paired_dir.mkdir(exist_ok=True)
        paired = paired_dir / "paired.json"
        paired.write_text(drop_model, encoding="utf-8")
        self.write_ops(paired, [("DropLast", op_source)])
        svc = FakeServices(confirm_stop=True)
        c, svc, q, attached = self.make_controller(svc)
        self.assertEqual(c.startup(paired), "started")
        self.assertIn("DropLast", installed_shape_ops())
        self.assertEqual(c.request_stop(), "stopped")
        self.assertFalse(c.running)
        self.assertNotIn("DropLast", installed_shape_ops())
        missing_dir = self.tmp / "projM"
        missing_dir.mkdir(exist_ok=True)
        missing = missing_dir / "missing.json"
        missing.write_text(drop_model, encoding="utf-8")
        svc.open_path = None
        result = c._switch_to(missing)
        self.assertEqual(result, "error")
        self.assertNotIn("open_model", svc.calls)
        self.assertFalse(c.running)
        self.assertIsNone(c.server)
        self.assertNotIn("DropLast", installed_shape_ops())
        joined = " ".join(t + " " + m for t, m in svc.errors)
        self.assertTrue("打开模型" in joined or "DropLast" in joined or "算子" in joined)

    def test_import_isolated_from_current_project_op_and_keeps_service(self):
        op_source = "def DropLast(x): return x[:-1]"
        drop_model = json.dumps({
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "out": {"dtype": "float32"},
    },
    "modules": {"drop": {"op": "DropLast", "inputs": ["x"], "outputs": ["out"]}},
}, ensure_ascii=False)
        paired_dir = self.tmp / "projI"
        paired_dir.mkdir(exist_ok=True)
        paired = paired_dir / "paired.json"
        paired.write_text(drop_model, encoding="utf-8")
        self.write_ops(paired, [("DropLast", op_source)])
        svc = FakeServices(confirm_switch=True)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(paired)
        old_server = c.server
        self.assertIn("DropLast", installed_shape_ops())
        q.put(("import", drop_model))
        c.drain_queue()
        imports_dir = self.base / "Imports"
        if imports_dir.exists():
            self.assertEqual(list(imports_dir.glob("*.json")), [])
        self.assertIs(c.server, old_server)
        self.assertTrue(c.running)
        self.assertIn("DropLast", installed_shape_ops())
        joined = " ".join(m for _, m in svc.errors)
        self.assertTrue("打开模型" in joined or "伴随" in joined or "算子" in joined)

    def test_corrupt_new_keeps_running_old_without_recursion(self):
        old_model = self.write_model("keep-old.json")
        bad_dir = self.tmp / "badproj"
        bad_dir.mkdir(exist_ok=True)
        bad = bad_dir / "bad.json"
        bad.write_bytes(bytes([255, 254]) + b" not utf8 {")
        svc = FakeServices(confirm_switch=True)
        c, svc, q, attached = self.make_controller(svc)
        c.startup(old_model)
        old_server, old_url = c.server, c.url
        svc.open_path = bad
        result = c.action_open()
        self.assertEqual(result, "error")
        self.assertIs(c.server, old_server)
        self.assertTrue(c.running)
        self.assertEqual(c.url, old_url)
        self.assertEqual(svc.calls.count("open_model"), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)