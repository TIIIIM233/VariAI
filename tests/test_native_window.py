"""Isolated fake-stream tests for the native window session (task-213).

No real Window.exe, subprocess, Tk window, socket or browser is ever started.
All models are tiny synthetic documents in a temp dir; LOCALAPPDATA and the
VariAI library dir point at unique temp locations. The host process, its
stdin/stdout pipes, the LocalTransport boundary and the gui helpers are faked.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import queue
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# Run from the worktree root with PYTHONPATH=src; make the worktree importable
# even when invoked as `python -m unittest tests.test_native_window`.
_WT = Path(__file__).resolve().parent.parent
if str(_WT) not in sys.path:
    sys.path.insert(0, str(_WT))

import desktop.native_window as nw  # noqa: E402


VALID = {"version": 2, "variables": {}, "modules": {}}
_DEFAULT_MODEL = object()


class ModelLockError(Exception):
    pass


class WelcomeUnavailable(Exception):
    pass


class ImportModelError(Exception):
    pass


class FakeLock:
    def __init__(self, path, release_log):
        self.path = Path(path)
        self._release_log = release_log
        self.released = False

    def release(self):
        if not self.released:
            self.released = True
            self._release_log.append(str(self.path))


class FakeGui:
    """Module-like stand-in for desktop.gui, recording lock/registry/welcome."""

    ACTION_OPEN = "open"
    ACTION_NEW = "new"
    ACTION_DEMO = "demo"
    ACTION_MANAGE = "manage"
    ACTION_VISUAL = "visual"
    ACTION_AI = "ai"
    IMPORT_ACTION = "import"
    NEW_MODEL_TEXT = json.dumps(VALID, ensure_ascii=False, indent=2)

    ModelLockError = ModelLockError
    WelcomeUnavailable = WelcomeUnavailable
    ImportModelError = ImportModelError

    def __init__(self, *, locked_paths=(), preflight_fail_paths=()):
        self.locked_paths = {str(Path(p)) for p in locked_paths}
        self.preflight_fail_paths = {str(Path(p)) for p in preflight_fail_paths}
        self.release_log = []
        self.baseline_restores = 0
        self.ops_loaded = []
        self.welcome_created = []
        self.import_copies = []
        self.validated = []
        self.locks_held = {}

    def default_data_root(self, environ=None):
        env = environ or os.environ
        return Path(env.get("LOCALAPPDATA", tempfile.gettempdir())) / "VariAI"

    def readable(self, exc):
        return str(exc)

    def acquire_path_lock(self, path):
        p = Path(path)
        if str(p) in self.locked_paths:
            raise ModelLockError("already open: " + str(p))
        lock = FakeLock(p, self.release_log)
        self.locks_held[str(p)] = lock
        return lock

    def restore_baseline_registries(self):
        self.baseline_restores += 1

    def ensure_welcome(self, base, resource_root):
        base = Path(base)
        base.mkdir(parents=True, exist_ok=True)
        target = base / "Welcome.json"
        if not target.exists():
            target.write_text(json.dumps(VALID), encoding="utf-8")
            self.welcome_created.append(str(target))
        return target

    def validate_model_text(self, text):
        self.validated.append(text)
        try:
            doc = json.loads(text)
        except (ValueError, TypeError) as exc:
            raise ImportModelError("bad json: " + str(exc))
        if not isinstance(doc, dict) or "variables" not in doc or "modules" not in doc:
            raise ImportModelError("not a complete v2 model")
        return doc

    def write_import_copy(self, base, text):
        imports = Path(base) / "Imports"
        imports.mkdir(parents=True, exist_ok=True)
        path = imports / ("import-copy-%d.json" % (len(self.import_copies) + 1))
        with open(path, "xb") as fh:
            fh.write(text.encode("utf-8"))
        resolved = path.resolve()
        self.import_copies.append(str(resolved))
        return resolved


class FakeServices:
    def __init__(self, *, order=None, open_path=None, save_path=None,
                 confirm_switch=True, confirm_stop=True):
        self.order = order if order is not None else []
        self.open_path = open_path
        self.save_path = save_path
        self._confirm_switch = confirm_switch
        self._confirm_stop = confirm_stop
        self.calls = []
        self.errors = []
        self.infos = []
        self.view_docs = []
        self.copied = []
        self.switch_confirms = []

    def ask_open_model(self):
        self.calls.append("ask_open_model")
        self.order.append("dialog:ask_open_model")
        return Path(self.open_path) if self.open_path else None

    def ask_save_new(self, default_name, initial_dir):
        self.calls.append("ask_save_new")
        return Path(self.save_path) if self.save_path else None

    def ask_save_demo(self, default_name, initial_dir):
        self.calls.append("ask_save_demo")
        return Path(self.save_path) if self.save_path else None

    def confirm_switch(self, old_path, new_path):
        self.switch_confirms.append((str(old_path), str(new_path)))
        self.calls.append("confirm_switch")
        return self._confirm_switch

    def confirm_stop(self, model_path):
        self.calls.append("confirm_stop")
        return self._confirm_stop

    def show_error(self, title, message):
        self.errors.append((title, message))
        self.calls.append("show_error")

    def show_info(self, title, message):
        self.infos.append((title, message))
        self.calls.append("show_info")

    def restore_window(self):
        self.calls.append("restore_window")

    def copy_text(self, text):
        self.copied.append(text)
        self.calls.append("copy_text")

    def view_doc(self, kind, resource_root):
        self.view_docs.append((kind, str(resource_root)))
        self.calls.append("view_doc:" + kind)

    def open_url(self, uri):  # must never be used by the native session
        self.calls.append("open_url")
        raise AssertionError("native session must not launch an external browser: " + str(uri))


class FakeNativeServices(FakeServices):
    """HostForm-backed service marker; no Tk APIs are available."""

    use_native_dialogs = True

    def ask_open_model(self):
        self.calls.append("ask_open_model")
        return None

    def ask_save_new(self, default_name, initial_dir):
        self.calls.append("ask_save_new")
        return None

    def ask_save_demo(self, default_name, initial_dir):
        self.calls.append("ask_save_demo")
        return None


class FakeTransport:
    def __init__(self, dispatch, path, *, fail=False):
        self.dispatch = dispatch
        self.path = Path(path)
        self.fail = fail
        self.requests = []

    def request(self, message):
        self.requests.append(message)
        if self.fail:
            raise RuntimeError("transport boom")
        mid = message.get("id")
        path = message.get("path", "")
        method = message.get("method", "GET")
        headers = {"Content-Type": "application/json"}
        if path == "/api/desktop/action" and method == "POST":
            payload = json.loads(message.get("body") or "{}")
            action = payload.get("action")
            self.dispatch(action)
            body = json.dumps({"ok": True, "action": action}, ensure_ascii=False)
        elif path == "/api/desktop/import" and method == "POST":
            self.dispatch(("import", message.get("body") or ""))
            body = json.dumps({"ok": True, "queued": "import"}, ensure_ascii=False)
        else:
            body = json.dumps({"ok": True, "path": path}, ensure_ascii=False)
        return {"id": mid, "status": 200, "headers": headers, "body": body}


class FakeTransportFactory:
    def __init__(self, gui, *, fail_paths=()):
        self.gui = gui
        self.fail_paths = {str(Path(p)) for p in fail_paths}
        self.transports = []

    def __call__(self, dispatch, path, library_dir=None):
        p = Path(path)
        if str(p) in self.fail_paths:
            raise RuntimeError("cannot build state for " + str(p))
        t = FakeTransport(dispatch, p)
        t.library_dir = library_dir
        self.transports.append(t)
        return t

    def for_path(self, path):
        p = str(Path(path))
        for t in self.transports:
            if str(t.path) == p:
                return t
        return None


class FakeStdin:
    def __init__(self, order):
        self.buf = bytearray()
        self.order = order
        self.closed = False

    def write(self, data):
        if isinstance(data, str):
            data = data.encode("utf-8")
        self.buf.extend(data)
        try:
            obj = json.loads(data.decode("utf-8").strip())
            self.order.append(("write", obj.get("id"), obj.get("status") or obj.get("event")))
        except Exception:
            self.order.append(("write-raw", len(data)))
        return len(data)

    def flush(self):
        pass

    def close(self):
        self.closed = True


class FakeStdout:
    def __init__(self, lines):
        self._lines = list(lines)
        self.closed = False

    def readline(self):
        if not self._lines:
            return b""
        item = self._lines.pop(0)
        if isinstance(item, (bytes, bytearray)):
            return bytes(item)
        return (json.dumps(item, ensure_ascii=False) + "\n").encode("utf-8")

    def close(self):
        self.closed = True


class FakeProcess:
    def __init__(self, lines, order, exit_code=0):
        self.stdin = FakeStdin(order)
        self.stdout = FakeStdout(lines)
        self.terminated = []
        self.waited = []
        self.pid = None  # the session must never rely on a pid
        self.returncode = exit_code
        self._exit_code = exit_code

    def terminate(self):
        self.terminated.append("terminate")

    def kill(self):
        self.terminated.append("kill")

    def wait(self, timeout=None):
        self.waited.append(timeout)
        self.returncode = self._exit_code
        return self._exit_code

    def poll(self):
        return 0


def fake_isolation(log):
    @contextlib.contextmanager
    def _cm():
        log.append("enter")
        try:
            yield
        finally:
            log.append("exit")
    return _cm


class NativeWindowTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="variai-native-test-")
        self.root = Path(self.tmp.name)
        self.local = self.root / "local"
        self.lib = self.root / "lib"
        self.base = self.root / "base"
        self.static = self.root / "static"
        self.profile = self.root / "profile"
        self.webview = self.root / "webview"
        for d in (self.local, self.lib, self.base, self.static, self.profile, self.webview):
            d.mkdir(parents=True, exist_ok=True)
        self.model_a = self.root / "A.json"
        self.model_b = self.root / "B.json"
        self.model_a.write_text(json.dumps(VALID), encoding="utf-8")
        self.model_b.write_text(json.dumps(VALID), encoding="utf-8")
        (self.static / "index.html").write_text(
            "<!doctype html><html><head></head><body>app</body></html>", encoding="utf-8")
        self.exe = self.webview / "VariAI.Window.exe"
        self.exe.write_bytes(b"")  # existence only; never executed by fakes
        self.environ = {
            "LOCALAPPDATA": str(self.local),
            "VARI_AI_LIBRARY_DIR": str(self.lib),
            "PATH": os.environ.get("PATH", ""),
        }
        self.iso_log = []
        self.isolation = fake_isolation(self.iso_log)
        self.activate_calls = []
        # Precise global op-registry isolation for every case: snapshot the live
        # vari_ai registries (including custom ops other test modules register at
        # import, e.g. test_subgraph_expand.sg_expand_double) and restore the exact
        # contents in cleanup, so real load_ops/restore_baseline calls cannot leak
        # WvRegOp or wipe ops registered by unrelated modules.
        from vari_ai import module as _vari_module
        import vari_ai.shape_ops as _shape_ops
        self._reg_snapshot_shape = dict(_shape_ops._INSTALLED)
        self._reg_snapshot_module = dict(_vari_module._REGISTRY)
        self.addCleanup(self._restore_global_registries)

    def _restore_global_registries(self):
        from vari_ai import module as _vari_module
        import vari_ai.shape_ops as _shape_ops
        with contextlib.suppress(Exception):
            _shape_ops._INSTALLED.clear()
            _shape_ops._INSTALLED.update(self._reg_snapshot_shape)
        with contextlib.suppress(Exception):
            _vari_module._REGISTRY.clear()
            _vari_module._REGISTRY.update(self._reg_snapshot_module)

    def tearDown(self):
        self.tmp.cleanup()

    def make_gui(self, **kw):
        return FakeGui(**kw)

    def make_services(self, order, **kw):
        return FakeServices(order=order, **kw)

    def popen_for(self, lines, order, calls, exit_code=0):
        proc = FakeProcess(lines, order, exit_code=exit_code)
        def _popen(argv, **kwargs):
            calls.append((list(argv), kwargs))
            return proc
        return proc, _popen

    def run_native(self, *, gui, services, popen, transport_factory, lines=None,
                   exe_path=None, model=_DEFAULT_MODEL, registry_isolation=None,
                   activate_ops=None, static_dir=None):
        activate = activate_ops
        if activate is None:
            activate = lambda p: self.activate_calls.append(str(p))
        return nw.run_native(
            self.model_a if model is _DEFAULT_MODEL else model,
            self.root,
            gui=gui,
            transport_factory=transport_factory,
            popen=popen,
            services=services,
            registry_isolation=registry_isolation if registry_isolation is not None else self.isolation,
            activate_ops=activate,
            exe_path=exe_path if exe_path is not None else self.exe,
            static_dir=static_dir if static_dir is not None else self.static,
            profile_dir=self.profile,
            data_root=self.base,
            library_dir=self.lib,
            environ=self.environ,
        )

    def written(self, proc):
        out = []
        for raw in bytes(proc.stdin.buf).decode("utf-8").splitlines():
            raw = raw.strip()
            if raw:
                out.append(json.loads(raw))
        return out


class FramingAndLifecycleTests(NativeWindowTestBase):
    def test_01_framing_id_echo_utf8_no_bom(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        msg = {"id": 7, "method": "GET", "path": "/api/model", "headers": {}, "body": ""}
        proc, popen = self.popen_for([msg], order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=[msg])
        self.assertEqual(rc, 0)
        raw = bytes(proc.stdin.buf)
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "response must have no UTF-8 BOM")
        self.assertTrue(raw.endswith(b"\n"), "JSON lines must be newline terminated")
        objs = self.written(proc)
        self.assertEqual(objs[0].get("event"), "title", "host must receive an initial title event")
        self.assertEqual(objs[0].get("title"), self.model_a.name)
        resp = [o for o in objs if o.get("id") == 7]
        self.assertEqual(len(resp), 1)
        self.assertEqual(resp[0]["status"], 200)
        self.assertIn("body", resp[0])
        self.assertEqual(factory.transports[0].requests[0]["path"], "/api/model")

    def test_02_response_written_before_menu_drain(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order, open_path=self.model_b, confirm_switch=True)
        factory = FakeTransportFactory(gui)
        calls = []
        action = {"id": 1, "method": "POST", "path": "/api/desktop/action",
                  "headers": {"X-VariAI-Request": "1"},
                  "body": json.dumps({"action": "open"})}
        proc, popen = self.popen_for([action], order, calls)
        self.run_native(gui=gui, services=services, popen=popen,
                        transport_factory=factory, lines=[action])
        # The 200 response to the action POST must be flushed before the modal
        # file dialog (a drain side effect) runs, so the host UI never blocks.
        write_idx = next(i for i, e in enumerate(order) if e[0] == "write" and e[1] == 1 and e[2] == 200)
        dialog_idx = next(i for i, e in enumerate(order) if e == "dialog:ask_open_model")
        self.assertLess(write_idx, dialog_idx, "response must precede menu/drain side effects")

    def test_03_eof_releases_lock_restores_and_closes_pipe_no_kill(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        calls = []
        proc, popen = self.popen_for([], order, calls)
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=[])
        self.assertEqual(rc, 0)
        self.assertEqual(gui.release_log, [str(self.model_a)])
        self.assertGreaterEqual(gui.baseline_restores, 1)
        self.assertTrue(proc.stdin.closed)
        self.assertTrue(proc.stdout.closed)
        self.assertEqual(proc.terminated, [], "session must never kill the host process")
        self.assertTrue(proc.waited, "EOF should wait on our own Popen handle to reap the return code")
        self.assertIsNotNone(proc.waited[0], "reap wait should use a short timeout")

    def test_04_missing_exe_chinese_error_no_popen_no_browser(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        popen_calls = []
        missing = self.root / "nope" / "VariAI.Window.exe"
        rc = self.run_native(gui=gui, services=services,
                            popen=lambda argv, **kw: popen_calls.append(argv) or None,
                            transport_factory=factory, exe_path=missing)
        self.assertEqual(rc, 2)
        self.assertEqual(popen_calls, [])
        self.assertEqual(services.calls.count("open_url"), 0)
        self.assertTrue(services.errors, "missing host executable must report an error")
        self.assertTrue(
            any(("VariAI.Window.exe" in m or "窗口宿主" in m or "找不到窗口宿主" in m)
                for _, m in services.errors),
            services.errors)

    def test_05_popen_oserror_chinese_error_no_browser(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        release_before = list(gui.release_log)
        def bad_popen(argv, **kw):
            raise OSError("cannot start host runtime")
        rc = self.run_native(gui=gui, services=services, popen=bad_popen,
                            transport_factory=factory)
        self.assertEqual(rc, 2)
        self.assertEqual(services.calls.count("open_url"), 0)
        # lock acquired before launch is released on the launch failure path
        self.assertIn(str(self.model_a), gui.release_log)

    def test_06_launch_argv_assets_profile_no_shell(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        calls = []
        proc, popen = self.popen_for([], order, calls)
        self.run_native(gui=gui, services=services, popen=popen,
                        transport_factory=factory, lines=[])
        self.assertEqual(len(calls), 1)
        argv, kw = calls[0]
        self.assertEqual(argv[0], str(self.exe))
        self.assertIn("--assets", argv)
        self.assertEqual(argv[argv.index("--assets") + 1], str(self.static))
        self.assertIn("--profile", argv)
        self.assertEqual(argv[argv.index("--profile") + 1], str(self.profile))
        self.assertNotIn("shell", kw)


class SwitchGenerationTests(NativeWindowTestBase):
    def _action_open(self, gen=None):
        msg = {"id": 1, "method": "POST", "path": "/api/desktop/action",
               "headers": {"X-VariAI-Request": "1"},
               "body": json.dumps({"action": "open"})}
        if gen is not None:
            msg["generation"] = gen
        return msg

    def test_07_switch_success_reload_generation_and_stale_writes_rejected(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order, open_path=self.model_b, confirm_switch=True)
        factory = FakeTransportFactory(gui)
        stale_put = {"id": 2, "method": "PUT", "path": "/api/model", "generation": 0, "body": "{}"}
        stale_layout = {"id": 3, "method": "POST", "path": "/api/layout", "generation": 0, "body": "{}"}
        fresh_put = {"id": 4, "method": "PUT", "path": "/api/model", "generation": 1, "body": "{}"}
        nogen_layout = {"id": 5, "method": "POST", "path": "/api/layout", "body": "{}"}
        lines = [self._action_open(), stale_put, stale_layout, fresh_put, nogen_layout]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=lines)
        self.assertEqual(rc, 0)
        raw_all = bytes(proc.stdin.buf)
        self.assertFalse(raw_all.startswith(b"\\xef\\xbb\\xbf"), "no UTF-8 BOM on the pipe")
        self.assertIn("模型已切换".encode("utf-8"), raw_all, "Chinese must be raw UTF-8, not ASCII escapes")
        objs = self.written(proc)
        by_id = {o.get("id"): o for o in objs if "id" in o}
        events = [o for o in objs if o.get("event")]
        # reload event carries the new generation and title
        reloads = [e for e in events if e["event"] == "reload"]
        self.assertEqual(len(reloads), 1)
        self.assertEqual(reloads[0]["generation"], 1)
        self.assertEqual(reloads[0]["title"], self.model_b.name)
        # stale lagging writes are rejected, never forwarded to the new transport
        self.assertEqual(by_id[2]["status"], 409)
        self.assertEqual(by_id[3]["status"], 409)
        new_t = factory.for_path(self.model_b)
        old_t = factory.for_path(self.model_a)
        self.assertIsNotNone(new_t)
        new_ids = [m["id"] for m in new_t.requests]
        old_ids = [m["id"] for m in old_t.requests]
        self.assertNotIn(2, new_ids)
        self.assertNotIn(3, new_ids)
        self.assertIn(4, new_ids)
        self.assertIn(5, new_ids)
        self.assertIn(1, old_ids)
        # old lock released after successful switch; new lock held then released at EOF
        self.assertIn(str(self.model_a), gui.release_log)
        self.assertIn(str(self.model_b), gui.release_log)

    def test_08_switch_cancel_preserves_old_lock_transport_no_reload(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order, open_path=self.model_b, confirm_switch=False)
        factory = FakeTransportFactory(gui)
        after_cancel = {"id": 2, "method": "PUT", "path": "/api/model", "generation": 0, "body": "{}"}
        lines = [self._action_open(), after_cancel]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=lines)
        self.assertEqual(rc, 0)
        objs = self.written(proc)
        reloads = [o for o in objs if o.get("event") == "reload"]
        self.assertEqual(reloads, [], "cancelled switch must not send reload")
        # new lock acquired then released on cancel; old lock NOT released at switch
        self.assertIn(str(self.model_b), gui.release_log)
        self.assertNotIn(str(self.model_a), [p for p in gui.release_log if p == str(self.model_a)][:-1] or [])
        # the post-cancel request still goes to the original transport/model A
        old_t = factory.for_path(self.model_a)
        new_t = factory.for_path(self.model_b)
        self.assertIn(2, [m["id"] for m in old_t.requests])
        self.assertEqual(new_t.requests, [], "discarded candidate transport serves no requests")
        self.assertEqual(services.switch_confirms[0][0], str(self.model_a))
        self.assertEqual(services.switch_confirms[0][1], str(self.model_b))

    def test_09_switch_lock_failure_preserves_old(self):
        order = []
        gui = self.make_gui(locked_paths=[self.model_b])
        services = self.make_services(order, open_path=self.model_b, confirm_switch=True)
        factory = FakeTransportFactory(gui)
        lines = [self._action_open()]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=lines)
        self.assertEqual(rc, 0)
        objs = self.written(proc)
        self.assertEqual([o for o in objs if o.get("event") == "reload"], [])
        self.assertTrue(services.errors, "lock failure must show an error")
        old_t = factory.for_path(self.model_a)
        self.assertIsNotNone(old_t)
        self.assertEqual(factory.for_path(self.model_b), None, "no transport built when lock fails")
        # old lock still held until EOF cleanup
        self.assertIn(str(self.model_a), gui.release_log)

    def test_10_switch_preflight_failure_preserves_old(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order, open_path=self.model_b, confirm_switch=True)
        factory = FakeTransportFactory(gui, fail_paths=[self.model_b])
        lines = [self._action_open()]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=lines)
        self.assertEqual(rc, 0)
        objs = self.written(proc)
        self.assertEqual([o for o in objs if o.get("event") == "reload"], [])
        self.assertTrue(services.errors)
        self.assertIn(str(self.model_b), gui.release_log, "new lock released after preflight failure")
        old_t = factory.for_path(self.model_a)
        self.assertIsNotNone(old_t)
        self.assertIn(1, [m["id"] for m in old_t.requests])
        self.assertEqual(self.iso_log, ["enter", "exit"], "isolation context must always close (rollback)")


class OwnedOpenTests(NativeWindowTestBase):
    """Fake-pipe tests for the host-owned native Open dialog protocol.

    A capable host declares a top-level ownedOpen:true on its request.  Python
    replies to that HTTP action first, then sends one pickOpen and keeps reading
    the pipe; only one strictly matching pickedOpen result is accepted.  All
    paths below are synthetic temp files and the dialog itself is a scripted
    pipe line, so no real window, Tk dialog or process is ever started.
    """

    def _open_action(self, mid=1, *, owned=True, body_extra=None, headers=None):
        body = {"action": "open"}
        if body_extra:
            body.update(body_extra)
        msg = {"id": mid, "method": "POST", "path": "/api/desktop/action",
               "headers": dict(headers if headers is not None else {"X-VariAI-Request": "1"}),
               "body": json.dumps(body, ensure_ascii=False)}
        if owned is not None:
            msg["ownedOpen"] = owned
        return msg

    def _new_action(self, mid=1, *, owned=True):
        msg = {"id": mid, "method": "POST", "path": "/api/desktop/action",
               "headers": {"X-VariAI-Request": "1"},
               "body": json.dumps({"action": "new"})}
        if owned is not None:
            msg["ownedOpen"] = owned
        return msg

    def _picked(self, generation, dialog_id, file):
        return {"event": "pickedOpen", "generation": generation,
                "dialogId": dialog_id, "file": file}

    def _events(self, proc, name):
        return [o for o in self.written(proc) if o.get("event") == name]

    def _run(self, lines, *, gui=None, services_kw=None, factory_kw=None, **run_kw):
        self.iso_log.clear()
        order = []
        gui = gui if gui is not None else self.make_gui()
        services = self.make_services(order, **(services_kw or {}))
        factory = FakeTransportFactory(gui, **(factory_kw or {}))
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=factory, lines=lines, **run_kw)
        self.assertEqual(rc, 0)
        return order, gui, services, factory, proc

    def test_owned_open_replies_first_then_picks_unicode_model(self):
        unicode_path = self.root / "中文 模型 Θ.json"
        unicode_path.write_text(json.dumps({
            "version": 2,
            "variables": {"输入": {"dtype": "float32", "shape": ["B"]}},
            "modules": {},
        }, ensure_ascii=False), encoding="utf-8")
        lines = [self._open_action(1), self._picked(0, 1, str(unicode_path))]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": self.model_b, "confirm_switch": True})
        objs = self.written(proc)
        responses = [o for o in objs if "id" in o]
        self.assertEqual([o["id"] for o in responses], [1])
        self.assertEqual(responses[0]["status"], 200)
        self.assertNotIn(str(unicode_path), json.dumps(responses, ensure_ascii=False),
                         "the picked path must never be sent back as a web response")
        picks = self._events(proc, "pickOpen")
        self.assertEqual(picks, [{"event": "pickOpen", "generation": 0, "dialogId": 1}])
        self.assertIs(type(picks[0]["generation"]), int)
        self.assertIs(type(picks[0]["dialogId"]), int)
        reloads = self._events(proc, "reload")
        self.assertEqual(len(reloads), 1)
        self.assertEqual(reloads[0]["generation"], 1)
        self.assertEqual(reloads[0]["title"], unicode_path.name)
        idx_resp = next(i for i, o in enumerate(objs) if o.get("id") == 1)
        idx_pick = next(i for i, o in enumerate(objs) if o.get("event") == "pickOpen")
        idx_reload = next(i for i, o in enumerate(objs) if o.get("event") == "reload")
        self.assertLess(idx_resp, idx_pick, "HTTP response must be flushed before the dialog request")
        self.assertLess(idx_pick, idx_reload)
        self.assertNotIn("ask_open_model", services.calls)
        self.assertEqual(services.errors, [])
        self.assertEqual(services.switch_confirms, [(str(self.model_a), str(unicode_path))])
        self.assertIsNotNone(factory.for_path(unicode_path))
        self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1])
        self.assertEqual(factory.for_path(unicode_path).requests, [])
        self.assertIn(str(self.model_a), gui.release_log)
        self.assertIn(str(unicode_path), gui.release_log)
        raw = bytes(proc.stdin.buf)
        self.assertIn("中文 模型 Θ.json".encode("utf-8"), raw, "Unicode must be raw UTF-8")

    def test_dialog_pending_does_not_block_pipe_and_reply_precedes_it(self):
        after = {"id": 2, "method": "GET", "path": "/api/model", "ownedOpen": True}
        lines = [self._open_action(1), after, self._picked(0, 1, str(self.model_b))]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": True})
        objs = self.written(proc)
        self.assertEqual([o["id"] for o in objs if "id" in o], [1, 2])
        self.assertEqual([o["event"] for o in objs if "event" in o],
                         ["title", "pickOpen", "reload"])
        idx_resp = next(i for i, o in enumerate(objs) if o.get("id") == 1)
        idx_pick = next(i for i, o in enumerate(objs) if o.get("event") == "pickOpen")
        idx_after = next(i for i, o in enumerate(objs) if o.get("id") == 2)
        idx_reload = next(i for i, o in enumerate(objs) if o.get("event") == "reload")
        self.assertLess(idx_resp, idx_pick)
        self.assertEqual(idx_pick + 1, idx_after,
                         "while the dialog result is pending the next pipe request is still served")
        self.assertLess(idx_after, idx_reload)
        self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1, 2])
        self.assertIsNotNone(factory.for_path(self.model_b))
        self.assertNotIn("ask_open_model", services.calls)
        self.assertEqual(services.errors, [])

    def test_cancel_is_side_effect_free_and_next_open_gets_new_dialog_id(self):
        after_cancel = {"id": 2, "method": "GET", "path": "/api/model"}
        lines = [
            self._open_action(1),
            self._picked(0, 1, ""),
            after_cancel,
            self._open_action(3),
            self._picked(0, 2, str(self.model_b)),
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": True})
        picks = self._events(proc, "pickOpen")
        self.assertEqual(picks, [
            {"event": "pickOpen", "generation": 0, "dialogId": 1},
            {"event": "pickOpen", "generation": 0, "dialogId": 2},
        ])
        reloads = self._events(proc, "reload")
        self.assertEqual(len(reloads), 1)
        self.assertEqual(reloads[0]["generation"], 1)
        self.assertEqual(reloads[0]["title"], self.model_b.name)
        self.assertEqual(services.errors, [])
        self.assertEqual(services.infos, [])
        self.assertEqual(services.switch_confirms, [(str(self.model_a), str(self.model_b))])
        self.assertNotIn("ask_open_model", services.calls)
        old_t = factory.for_path(self.model_a)
        self.assertEqual([m["id"] for m in old_t.requests], [1, 2, 3])
        new_t = factory.for_path(self.model_b)
        self.assertIsNotNone(new_t)
        self.assertEqual(new_t.requests, [])

    def test_forged_stale_and_replayed_results_are_ignored(self):
        lines = [
            self._picked(0, 1, str(self.model_b)),       # no pending yet
            self._open_action(1),                        # -> pickOpen (0, 1)
            self._picked(0, 99, str(self.model_b)),      # wrong dialogId
            self._picked(1, 1, str(self.model_b)),       # wrong generation
            self._picked(0, True, str(self.model_b)),    # bool dialogId == 1 in Python
            self._picked(0, 1.0, str(self.model_b)),     # float dialogId == 1 in Python
            self._picked(0, "1", str(self.model_b)),     # string dialogId
            self._picked("0", 1, str(self.model_b)),     # string generation
            {"id": 2, "method": "GET", "path": "/api/model"},
            self._picked(0, 1, str(self.model_b)),       # the one valid result
            self._picked(0, 1, str(self.model_b)),       # replay after consume/switch
            self._picked(1, 2, str(self.model_b)),       # never issued at generation 1
            {"id": 3, "method": "GET", "path": "/api/model"},
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": True})
        self.assertEqual(self._events(proc, "pickOpen"),
                         [{"event": "pickOpen", "generation": 0, "dialogId": 1}])
        reloads = self._events(proc, "reload")
        self.assertEqual(len(reloads), 1)
        self.assertEqual(reloads[0]["generation"], 1)
        self.assertEqual(reloads[0]["title"], self.model_b.name)
        responses = {o["id"]: o for o in self.written(proc) if "id" in o}
        self.assertEqual(sorted(responses), [1, 2, 3])
        self.assertTrue(all(o.get("status") == 200 for o in responses.values()))
        old_t = factory.for_path(self.model_a)
        self.assertEqual([m["id"] for m in old_t.requests], [1, 2])
        new_t = factory.for_path(self.model_b)
        self.assertIsNotNone(new_t)
        self.assertEqual([m["id"] for m in new_t.requests], [3])
        self.assertEqual(services.errors, [])
        self.assertEqual(len(services.switch_confirms), 1)
        self.assertNotIn("ask_open_model", services.calls)

    def test_other_switch_clears_pending_and_new_generation_requires_new_dialog(self):
        new_path = self.root / "NewModel.json"
        lines = [
            self._open_action(1),                    # pickOpen (0, 1)
            self._new_action(2, owned=True),         # Tk save-new switches -> generation 1
            self._picked(0, 1, str(self.model_b)),   # stale: old pending was cleared
            self._open_action(3),                    # -> pickOpen (1, 2)
            self._picked(0, 1, str(self.model_b)),   # stale while a newer pending exists
            self._picked(1, 2, str(self.model_b)),   # valid -> generation 2
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "save_path": new_path, "confirm_switch": True})
        self.assertEqual(self._events(proc, "pickOpen"), [
            {"event": "pickOpen", "generation": 0, "dialogId": 1},
            {"event": "pickOpen", "generation": 1, "dialogId": 2},
        ])
        reloads = self._events(proc, "reload")
        self.assertEqual([(r["generation"], r["title"]) for r in reloads],
                         [(1, new_path.name), (2, self.model_b.name)])
        self.assertIn("ask_save_new", services.calls)
        self.assertNotIn("ask_open_model", services.calls)
        self.assertTrue(new_path.is_file())
        self.assertEqual(services.errors, [])
        self.assertEqual(services.switch_confirms, [
            (str(self.model_a), str(new_path)),
            (str(new_path), str(self.model_b)),
        ])
        self.assertIsNotNone(factory.for_path(new_path))
        self.assertIsNotNone(factory.for_path(self.model_b))
        self.assertEqual(factory.for_path(self.model_b).requests, [])

    def test_second_open_while_pending_does_not_emit_another_dialog(self):
        lines = [
            self._open_action(1),
            self._open_action(2),
            self._picked(0, 1, str(self.model_b)),
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": True})
        self.assertEqual(self._events(proc, "pickOpen"),
                         [{"event": "pickOpen", "generation": 0, "dialogId": 1}])
        responses = {o["id"]: o for o in self.written(proc) if "id" in o}
        self.assertEqual(sorted(responses), [1, 2])
        self.assertTrue(all(o.get("status") == 200 for o in responses.values()))
        reloads = self._events(proc, "reload")
        self.assertEqual(len(reloads), 1)
        self.assertEqual(reloads[0]["generation"], 1)
        old_t = factory.for_path(self.model_a)
        self.assertEqual([m["id"] for m in old_t.requests], [1, 2])
        self.assertEqual(len(services.switch_confirms), 1)
        self.assertNotIn("ask_open_model", services.calls)

    def test_owned_open_failures_keep_old_model_and_are_one_shot(self):
        with self.subTest(case="missing-file"):
            missing = str(self.root / "missing-model.json")
            lines = [
                self._open_action(1),
                self._picked(0, 1, missing),
                self._open_action(3),
                self._picked(0, 2, str(self.model_b)),
            ]
            order, gui, services, factory, proc = self._run(
                lines, services_kw={"open_path": None, "confirm_switch": True})
            picks = self._events(proc, "pickOpen")
            self.assertEqual([(p["generation"], p["dialogId"]) for p in picks],
                             [(0, 1), (0, 2)], "failed pick is one-shot; generation unchanged")
            self.assertEqual([r["generation"] for r in self._events(proc, "reload")], [1])
            self.assertEqual(len(services.errors), 1)
            self.assertIn("模型不存在", services.errors[0][0])
            self.assertIn(missing, services.errors[0][1])
            self.assertNotIn("ask_open_model", services.calls)
            old_t = factory.for_path(self.model_a)
            self.assertEqual([m["id"] for m in old_t.requests], [1, 3])
            self.assertEqual(len(services.switch_confirms), 1,
                             "only the valid second pick switches")
        with self.subTest(case="lock-failure"):
            lines = [self._open_action(1), self._picked(0, 1, str(self.model_b)),
                     {"id": 2, "method": "GET", "path": "/api/model"}, self._open_action(3)]
            order, gui, services, factory, proc = self._run(
                lines, gui=self.make_gui(locked_paths=[self.model_b]),
                services_kw={"open_path": None, "confirm_switch": True})
            picks = self._events(proc, "pickOpen")
            self.assertEqual([(p["generation"], p["dialogId"]) for p in picks],
                             [(0, 1), (0, 2)])
            self.assertEqual(self._events(proc, "reload"), [])
            self.assertTrue(any("其他进程" in title for title, _ in services.errors), services.errors)
            self.assertIsNone(factory.for_path(self.model_b))
            old_t = factory.for_path(self.model_a)
            self.assertEqual([m["id"] for m in old_t.requests], [1, 2, 3])
            self.assertNotIn("ask_open_model", services.calls)
        with self.subTest(case="preflight-failure"):
            lines = [self._open_action(1), self._picked(0, 1, str(self.model_b)),
                     {"id": 2, "method": "GET", "path": "/api/model"}, self._open_action(3)]
            order, gui, services, factory, proc = self._run(
                lines, services_kw={"open_path": None, "confirm_switch": True},
                factory_kw={"fail_paths": [self.model_b]})
            self.assertEqual(self._events(proc, "reload"), [])
            self.assertTrue(any("无法打开模型" in title for title, _ in services.errors), services.errors)
            self.assertIn(str(self.model_b), gui.release_log, "failed candidate lock released")
            self.assertIsNone(factory.for_path(self.model_b))
            old_t = factory.for_path(self.model_a)
            self.assertEqual([m["id"] for m in old_t.requests], [1, 2, 3])
            self.assertEqual(self.iso_log, ["enter", "exit"])
            self.assertEqual([(p["generation"], p["dialogId"]) for p in self._events(proc, "pickOpen")],
                             [(0, 1), (0, 2)])
        with self.subTest(case="confirm-cancel"):
            lines = [self._open_action(1), self._picked(0, 1, str(self.model_b)),
                     {"id": 2, "method": "GET", "path": "/api/model"}, self._open_action(3)]
            order, gui, services, factory, proc = self._run(
                lines, services_kw={"open_path": None, "confirm_switch": False})
            self.assertEqual(self._events(proc, "reload"), [])
            self.assertTrue(any("已取消切换" in title for title, _ in services.infos), services.infos)
            self.assertIn(str(self.model_b), gui.release_log,
                          "candidate lock released when switch is cancelled")
            new_t = factory.for_path(self.model_b)
            self.assertIsNotNone(new_t)
            self.assertEqual(new_t.requests, [])
            old_t = factory.for_path(self.model_a)
            self.assertEqual([m["id"] for m in old_t.requests], [1, 2, 3])
            self.assertEqual([(p["generation"], p["dialogId"]) for p in self._events(proc, "pickOpen")],
                             [(0, 1), (0, 2)])
        with self.subTest(case="activation-rollback"):
            calls = []
            def activate(path):
                calls.append(str(path))
                if str(path) == str(self.model_b):
                    raise RuntimeError("activation boom")
            lines = [self._open_action(1), self._picked(0, 1, str(self.model_b)),
                     {"id": 2, "method": "GET", "path": "/api/model"}, self._open_action(3)]
            order, gui, services, factory, proc = self._run(
                lines, services_kw={"open_path": None, "confirm_switch": True},
                activate_ops=activate)
            self.assertEqual(self._events(proc, "reload"), [])
            self.assertTrue(any("无法切换模型" in title for title, _ in services.errors), services.errors)
            self.assertIn(str(self.model_b), gui.release_log)
            self.assertIn(str(self.model_a), calls, "old ops restored best-effort")
            old_t = factory.for_path(self.model_a)
            self.assertEqual([m["id"] for m in old_t.requests], [1, 2, 3])
            self.assertEqual([(p["generation"], p["dialogId"]) for p in self._events(proc, "pickOpen")],
                             [(0, 1), (0, 2)])

    def test_old_host_and_spoofed_capability_use_tk_and_ignore_body_paths(self):
        for label, owned in (("absent", None), ("false", False),
                             ("string", "true"), ("int", 1)):
            with self.subTest(host=label):
                inject = {"ownedOpen": True, "path": str(self.model_b),
                          "file": str(self.model_b)}
                msg = self._open_action(
                    1, owned=owned, body_extra=inject,
                    headers={"X-VariAI-Request": "1", "X-Owned-Open": "true"})
                lines = [msg, {"id": 2, "method": "GET", "path": "/api/model"}]
                order, gui, services, factory, proc = self._run(
                    lines, services_kw={"open_path": None, "confirm_switch": True})
                self.assertEqual(self._events(proc, "pickOpen"), [],
                                 "no owned dialog without top-level boolean true")
                self.assertEqual(self._events(proc, "reload"), [])
                self.assertIn("ask_open_model", services.calls)
                self.assertEqual(services.errors, [])
                old_t = factory.for_path(self.model_a)
                self.assertEqual([m["id"] for m in old_t.requests], [1, 2])
                self.assertIsNone(factory.for_path(self.model_b),
                                  "header/body path must never be opened")

        # Capable host: claimed header/body paths still do nothing; only the
        # pipe dialog result (here empty = cancel) can select a file.
        inject = {"ownedOpen": True, "path": str(self.model_b), "file": str(self.model_b)}
        msg = self._open_action(1, owned=True, body_extra=inject,
                                headers={"X-VariAI-Request": "1", "X-Owned-Open": "true"})
        lines = [msg, self._picked(0, 1, ""),
                 {"id": 2, "method": "GET", "path": "/api/model"}]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": True})
        self.assertEqual(len(self._events(proc, "pickOpen")), 1)
        self.assertEqual(self._events(proc, "reload"), [])
        self.assertNotIn("ask_open_model", services.calls)
        self.assertIsNone(factory.for_path(self.model_b),
                          "request body/header paths must not open anything")
        old_t = factory.for_path(self.model_a)
        self.assertEqual([m["id"] for m in old_t.requests], [1, 2])
        self.assertEqual(services.errors, [])

    def test_owned_host_still_uses_tk_save_for_new_model(self):
        new_path = self.root / "NewOwned.json"
        lines = [self._new_action(1, owned=True)]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "save_path": new_path,
                                "confirm_switch": True})
        self.assertEqual(self._events(proc, "pickOpen"), [],
                         "only opening an existing model may use the owned dialog")
        self.assertIn("ask_save_new", services.calls)
        self.assertNotIn("ask_open_model", services.calls)
        self.assertTrue(new_path.is_file())
        reloads = self._events(proc, "reload")
        self.assertEqual([(r["generation"], r["title"]) for r in reloads],
                         [(1, new_path.name)])
        self.assertIsNotNone(factory.for_path(new_path))

    def test_startup_before_host_still_uses_tk_open_dialog(self):
        missing = self.root / "missing-startup.json"
        order = []
        gui = self.make_gui()
        services = self.make_services(order, open_path=self.model_b, confirm_switch=True)
        factory = FakeTransportFactory(gui)
        proc, popen = self.popen_for([], order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=factory, lines=[], model=missing)
        self.assertEqual(rc, 0)
        self.assertIn("ask_open_model", services.calls)
        self.assertEqual(self._events(proc, "pickOpen"), [])
        self.assertIsNotNone(factory.for_path(self.model_b))
        self.assertIn(str(self.model_b), gui.release_log)


class _ConfirmFailStdin(FakeStdin):
    """Fake stdin that fails the confirmSwitch write or its flush."""

    def __init__(self, order, mode):
        super().__init__(order)
        self.mode = mode
        self.confirm_attempts = 0
        self._fail_flush = False

    def write(self, data):
        try:
            text = data if isinstance(data, str) else bytes(data).decode("utf-8")
            obj = json.loads(text.strip())
        except Exception:
            obj = None
        if isinstance(obj, dict) and obj.get("event") == "confirmSwitch":
            self.confirm_attempts += 1
            if self.mode == "write":
                raise OSError("confirmSwitch write failed")
            if self.mode == "short":
                return max(0, len(data) // 2)  # short write: nothing usable reached the host
            self._fail_flush = True
        return super().write(data)

    def flush(self):
        if self._fail_flush:
            raise OSError("confirmSwitch flush failed")
        return super().flush()


class _CountingStdout:
    def __init__(self, inner):
        self._inner = inner
        self.calls = 0

    def readline(self):
        self.calls += 1
        return self._inner.readline()

    def close(self):
        self._inner.close()


class _RaisingStdout:
    """Fake stdout whose read raises OSError from a chosen call onwards."""

    def __init__(self, inner, fail_from):
        self._inner = inner
        self._fail_from = fail_from
        self.calls = 0

    def readline(self):
        self.calls += 1
        if self.calls >= self._fail_from:
            raise OSError("host pipe read failed")
        return self._inner.readline()

    def close(self):
        self._inner.close()


class _ActionProtocolHelpers:
    """Shared synthetic-pipe helpers for the owned* session test classes."""

    def _action(self, action, mid=1, *, owned_open=None, owned_switch=True,
                body_extra=None, headers=None, generation=None):
        body = {"action": action}
        if body_extra:
            body.update(body_extra)
        msg = {"id": mid, "method": "POST", "path": "/api/desktop/action",
               "headers": dict(headers if headers is not None else {"X-VariAI-Request": "1"}),
               "body": json.dumps(body, ensure_ascii=False)}
        if owned_open is not None:
            msg["ownedOpen"] = owned_open
        if owned_switch is not None:
            msg["ownedSwitch"] = owned_switch
        if generation is not None:
            msg["generation"] = generation
        return msg

    def _import(self, mid=1, *, owned_switch=True, body=None, headers=None):
        msg = {"id": mid, "method": "POST", "path": "/api/desktop/import",
               "headers": dict(headers if headers is not None else {"X-VariAI-Request": "1"}),
               "body": json.dumps(VALID, ensure_ascii=False) if body is None else body}
        if owned_switch is not None:
            msg["ownedSwitch"] = owned_switch
        return msg

    def _picked(self, generation, dialog_id, file):
        return {"event": "pickedOpen", "generation": generation,
                "dialogId": dialog_id, "file": file}

    def _confirmed(self, generation, dialog_id, confirmed=True):
        return {"event": "confirmedSwitch", "generation": generation,
                "dialogId": dialog_id, "confirmed": confirmed}

    def _events(self, proc, name):
        return [o for o in self.written(proc) if o.get("event") == name]

    def _run(self, lines, *, gui=None, services=None, services_kw=None,
             factory=None, factory_kw=None, expect_rc=0, **run_kw):
        order = []
        gui = gui if gui is not None else self.make_gui()
        if services is None:
            services = self.make_services(order, **(services_kw or {}))
        if factory is None:
            factory = FakeTransportFactory(gui, **(factory_kw or {}))
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=factory, lines=lines, **run_kw)
        self.assertEqual(rc, expect_rc)
        return order, gui, services, factory, proc


class OwnedSwitchTests(_ActionProtocolHelpers, NativeWindowTestBase):
    """Fake-pipe tests for the host-owned switch confirmation protocol (ownedSwitch).

    A capable host adds top-level ownedSwitch:true to every request.  At the
    original _switch_model confirmation point Python sends confirmSwitch and
    reads the pipe until one matching confirmedSwitch (same generation and
    dialogId) arrives; non-confirmation messages that arrive meanwhile are kept
    FIFO for the main loop.  Old hosts/without the top-level bool keep the Tk path.
    """

    def test_owned_switch_full_pick_confirm_reload(self):
        lines = [self._action("open", 1, owned_open=True, owned_switch=True),
                 self._picked(0, 1, str(self.model_b)),
                 self._confirmed(0, 2, True)]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": False})
        objs = self.written(proc)
        self.assertEqual([o["event"] for o in objs if "event" in o],
                         ["title", "pickOpen", "confirmSwitch", "reload"])
        self.assertEqual(self._events(proc, "pickOpen"),
                         [{"event": "pickOpen", "generation": 0, "dialogId": 1}])
        confirms = self._events(proc, "confirmSwitch")
        self.assertEqual(confirms, [{"event": "confirmSwitch", "generation": 0,
                                     "dialogId": 2}])
        blob = json.dumps(confirms, ensure_ascii=False)
        self.assertNotIn("file", blob)
        self.assertNotIn("path", blob)
        reloads = self._events(proc, "reload")
        self.assertEqual(len(reloads), 1)
        self.assertEqual(reloads[0]["generation"], 1)
        self.assertEqual(reloads[0]["title"], self.model_b.name)
        self.assertEqual(services.switch_confirms, [], "owned confirmation must not call Tk")
        self.assertEqual(services.infos, [])
        self.assertEqual(services.errors, [])
        self.assertNotIn("ask_open_model", services.calls)
        self.assertNotIn("confirm_switch", services.calls)
        self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1])
        self.assertIsNotNone(factory.for_path(self.model_b))
        self.assertIn(str(self.model_a), gui.release_log)
        self.assertIn(str(self.model_b), gui.release_log)

    def test_owned_switch_cancel_is_silent_releases_target_lock_and_keeps_counter(self):
        lines = [
            self._action("open", 1, owned_open=True, owned_switch=True),
            self._picked(0, 1, str(self.model_b)),
            self._confirmed(0, 2, False),
            {"id": 2, "method": "GET", "path": "/api/model"},
            self._action("open", 3, owned_open=True, owned_switch=True),
            self._picked(0, 3, str(self.model_b)),
            self._confirmed(0, 4, True),
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": True})
        picks = self._events(proc, "pickOpen")
        self.assertEqual([(p["generation"], p["dialogId"]) for p in picks],
                         [(0, 1), (0, 3)])
        confirms = self._events(proc, "confirmSwitch")
        self.assertEqual([(c["generation"], c["dialogId"]) for c in confirms],
                         [(0, 2), (0, 4)], "dialog ids share one monotonic counter")
        reloads = self._events(proc, "reload")
        self.assertEqual([(r["generation"], r["title"]) for r in reloads],
                         [(1, self.model_b.name)])
        self.assertEqual(services.switch_confirms, [])
        self.assertEqual(services.infos, [],
                         "owned No must not pop the hidden-Tk 已取消切换 info")
        self.assertEqual(services.errors, [])
        old_t = factory.for_path(self.model_a)
        self.assertEqual([m["id"] for m in old_t.requests], [1, 2, 3])
        self.assertGreaterEqual(gui.release_log.count(str(self.model_b)), 2,
                                "the cancelled target lock was released")

    def test_owned_switch_ignores_forged_stale_and_duplicate_confirms(self):
        new_path = self.root / "OwnedNew.json"
        lines = [
            self._confirmed(0, 1, True),           # no pending confirm yet: stale/forged
            self._action("new", 1, owned_switch=True),
            self._confirmed(1, 1, True),           # wrong generation
            self._confirmed(0, 99, True),          # wrong dialogId
            {"event": "confirmedSwitch", "generation": True, "dialogId": 1,
             "confirmed": True},                  # bool generation
            {"event": "confirmedSwitch", "generation": 0, "dialogId": True,
             "confirmed": True},                  # bool dialogId (== 1 in Python)
            {"event": "confirmedSwitch", "generation": 0, "dialogId": "1",
             "confirmed": True},                  # string dialogId
            self._confirmed(0, 1, True),           # valid
            self._confirmed(0, 1, True),           # duplicate after the switch
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "save_path": new_path,
                                "confirm_switch": False})
        self.assertEqual(self._events(proc, "confirmSwitch"),
                         [{"event": "confirmSwitch", "generation": 0, "dialogId": 1}])
        reloads = self._events(proc, "reload")
        self.assertEqual([(r["generation"], r["title"]) for r in reloads],
                         [(1, new_path.name)])
        self.assertEqual(services.switch_confirms, [])
        self.assertEqual(services.errors, [])
        self.assertEqual(services.infos, [])
        self.assertTrue(new_path.is_file())
        old_t = factory.for_path(self.model_a)
        self.assertEqual([m["id"] for m in old_t.requests], [1])

    def test_owned_switch_malformed_or_eof_confirmation_never_switches(self):
        cases = [
            ("matching non-bool string confirmed", lambda: self._confirmed(0, 1, "yes")),
            ("matching non-bool int confirmed", lambda: self._confirmed(0, 1, 1)),
            ("matching missing confirmed", lambda: {
                "event": "confirmedSwitch", "generation": 0, "dialogId": 1}),
            ("wrong generation then EOF", lambda: self._confirmed(1, 1, True)),
            ("wrong dialogId then EOF", lambda: self._confirmed(0, 7, True)),
            ("EOF immediately", lambda: None),
        ]
        for index, (label, reply) in enumerate(cases):
            with self.subTest(case=label):
                new_path = self.root / ("NoSwitch-%d.json" % index)
                lines = [self._action("new", 1, owned_switch=True)]
                proposed = reply()
                if proposed is not None:
                    lines.append(proposed)
                order, gui, services, factory, proc = self._run(
                    lines, services_kw={"open_path": None, "save_path": new_path,
                                        "confirm_switch": True})
                self.assertEqual(self._events(proc, "confirmSwitch"),
                                 [{"event": "confirmSwitch", "generation": 0, "dialogId": 1}])
                self.assertEqual(self._events(proc, "reload"), [], label)
                self.assertEqual(services.switch_confirms, [], label)
                self.assertEqual(services.infos, [],
                                 "owned cancel/EOF must not pop hidden-Tk info: " + label)
                self.assertEqual(services.errors, [])
                self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1])
                self.assertIn(str(new_path), gui.release_log,
                              "target lock must be released when confirmation fails: " + label)
                self.assertIsNotNone(factory.for_path(new_path))
                self.assertEqual(factory.for_path(new_path).requests, [])

    def test_owned_switch_defers_mid_dialog_requests_fifo_and_rejects_stale_writes(self):
        lines = [
            self._action("open", 1, owned_open=True, owned_switch=True),
            self._picked(0, 1, str(self.model_b)),
            {"id": 2, "method": "GET", "path": "/api/model"},
            {"id": 3, "method": "PUT", "path": "/api/model", "generation": 0, "body": "{}"},
            {"id": 4, "method": "GET", "path": "/api/layout"},
            self._confirmed(0, 2, True),
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": False})
        objs = self.written(proc)
        by_id = {o["id"]: o for o in objs if "id" in o}
        self.assertEqual(sorted(by_id), [1, 2, 3, 4])
        self.assertEqual(by_id[2]["status"], 200)
        self.assertEqual(by_id[3]["status"], 409, "old-generation write is rejected after switch")
        self.assertEqual(by_id[4]["status"], 200)
        self.assertEqual([o["id"] for o in objs if "id" in o], [1, 2, 3, 4],
                         "deferred requests keep FIFO order")
        idx_reload = next(i for i, o in enumerate(objs) if o.get("event") == "reload")
        for mid in (2, 3, 4):
            self.assertGreater(next(i for i, o in enumerate(objs) if o.get("id") == mid),
                               idx_reload,
                               "deferred request %d was executed before the confirmation" % mid)
        self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1])
        new_t = factory.for_path(self.model_b)
        self.assertIsNotNone(new_t)
        self.assertEqual([m["id"] for m in new_t.requests], [2, 4])
        self.assertEqual(self._events(proc, "confirmSwitch"),
                         [{"event": "confirmSwitch", "generation": 0, "dialogId": 2}])
        self.assertEqual(services.errors, [])
        self.assertEqual(services.infos, [])

    def test_owned_switch_cancel_still_processes_deferred_requests_on_old_model(self):
        lines = [
            self._action("open", 1, owned_open=True, owned_switch=True),
            self._picked(0, 1, str(self.model_b)),
            {"id": 2, "method": "GET", "path": "/api/model"},
            {"id": 3, "method": "GET", "path": "/api/layout"},
            self._confirmed(0, 2, False),
            {"id": 4, "method": "GET", "path": "/api/model"},
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "confirm_switch": True})
        objs = self.written(proc)
        self.assertEqual([o["id"] for o in objs if "id" in o], [1, 2, 3, 4])
        self.assertEqual(self._events(proc, "reload"), [])
        self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests],
                         [1, 2, 3, 4])
        self.assertEqual(services.infos, [])
        self.assertEqual(services.errors, [])
        self.assertEqual(len(self._events(proc, "confirmSwitch")), 1)

    def test_confirm_send_failure_cancels_without_waiting_or_switching(self):
        for mode in ("write", "flush", "short"):
            with self.subTest(pipe=mode):
                new_path = self.root / ("Fail-" + mode + ".json")
                lines = [self._action("new", 1, owned_switch=True)]
                order = []
                gui = self.make_gui()
                services = self.make_services(
                    order, open_path=None, save_path=new_path, confirm_switch=True)
                factory = FakeTransportFactory(gui)
                proc = FakeProcess(lines, order)
                failing = _ConfirmFailStdin(order, mode)
                counting = _CountingStdout(proc.stdout)
                proc.stdin = failing
                proc.stdout = counting
                calls = []
                rc = self.run_native(
                    gui=gui, services=services,
                    popen=lambda argv, **kw: calls.append(list(argv)) or proc,
                    transport_factory=factory, lines=lines)
                self.assertEqual(rc, 0)
                self.assertEqual(failing.confirm_attempts, 1)
                self.assertEqual(counting.calls, 2,
                                 "must cancel without blocking for a reply after send/flush failure")
                self.assertEqual(self._events(proc, "reload"), [])
                self.assertEqual(services.switch_confirms, [])
                self.assertEqual(services.infos, [])
                self.assertEqual(services.errors, [])
                self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1])
                self.assertIn(str(new_path), gui.release_log,
                              "target lock released after confirmSwitch send failure")
                self.assertIsNotNone(factory.for_path(new_path))
                self.assertEqual(factory.for_path(new_path).requests, [])

    def test_future_confirmation_event_is_not_cached_for_a_later_wait(self):
        first_path = self.root / "FutureCache-1.json"
        lines = [
            self._action("new", 1, owned_switch=True),
            self._confirmed(0, 2, True),    # forged future dialogId during wait 1
            self._confirmed(0, 1, False),   # matching No cancels wait 1
            self._import(2, owned_switch=True),  # this request will want confirmSwitch dialogId 2
            # No reply for confirmSwitch dialogId 2 -> EOF; the old forged event
            # must not be sitting in a queue and satisfy this later wait.
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "save_path": first_path,
                                "confirm_switch": True})
        self.assertEqual([c["dialogId"] for c in self._events(proc, "confirmSwitch")],
                         [1, 2])
        self.assertEqual(self._events(proc, "reload"), [])
        self.assertEqual(services.switch_confirms, [])
        self.assertFalse(any("已取消切换" in title for title, _ in services.infos),
                         services.infos)
        self.assertEqual(services.errors, [])
        self.assertTrue(first_path.is_file())
        self.assertEqual(len(gui.import_copies), 1)
        imported = Path(gui.import_copies[0])
        self.assertIn(str(first_path), gui.release_log)
        self.assertIn(str(imported), gui.release_log)

    def test_owned_switch_no_is_final_and_a_later_true_replay_is_ignored(self):
        new_path = self.root / "OwnedNoReplay.json"
        lines = [
            self._action("new", 1, owned_switch=True),
            self._confirmed(0, 1, False),
            self._confirmed(0, 1, True),    # replay after the No result
        ]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "save_path": new_path,
                                "confirm_switch": False})
        self.assertEqual(len(self._events(proc, "confirmSwitch")), 1)
        self.assertEqual(self._events(proc, "reload"), [])
        self.assertEqual(services.switch_confirms, [])
        self.assertEqual(services.infos, [])
        self.assertEqual(services.errors, [])
        self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1])
        self.assertIn(str(new_path), gui.release_log)

    def test_confirm_read_error_cancels_without_switching_and_releases_lock(self):
        new_path = self.root / "ReadError.json"
        lines = [self._action("new", 1, owned_switch=True)]
        order = []
        gui = self.make_gui()
        services = self.make_services(
            order, open_path=None, save_path=new_path, confirm_switch=True)
        factory = FakeTransportFactory(gui)
        proc = FakeProcess(lines, order)
        raising = _RaisingStdout(proc.stdout, 2)  # 1 = action read; 2 = during confirm wait
        proc.stdout = raising
        rc = self.run_native(gui=gui, services=services,
                             popen=lambda argv, **kw: proc,
                             transport_factory=factory, lines=lines)
        self.assertEqual(rc, 0)
        self.assertGreaterEqual(raising.calls, 2)
        self.assertEqual(self._events(proc, "confirmSwitch"),
                         [{"event": "confirmSwitch", "generation": 0, "dialogId": 1}])
        self.assertEqual(self._events(proc, "reload"), [])
        self.assertEqual(services.switch_confirms, [])
        self.assertEqual(services.infos, [])
        self.assertEqual(services.errors, [])
        self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1])
        self.assertIn(str(new_path), gui.release_log)
        self.assertIsNotNone(factory.for_path(new_path))
        self.assertEqual(factory.for_path(new_path).requests, [])

    def test_new_demo_import_share_owned_switch_confirmation(self):
        with self.subTest(action="new"):
            new_path = self.root / "OwnedSharedNew.json"
            lines = [self._action("new", 1, owned_switch=True),
                     self._confirmed(0, 1, True)]
            order, gui, services, factory, proc = self._run(
                lines, services_kw={"open_path": None, "save_path": new_path,
                                    "confirm_switch": False})
            self.assertTrue(new_path.is_file())
            self.assertEqual(self._events(proc, "confirmSwitch"),
                             [{"event": "confirmSwitch", "generation": 0, "dialogId": 1}])
            self.assertEqual([(r["generation"], r["title"])
                              for r in self._events(proc, "reload")],
                             [(1, new_path.name)])
            self.assertEqual(services.switch_confirms, [])
            self.assertIn("ask_save_new", services.calls)
            self.assertNotIn("confirm_switch", services.calls)
            self.assertIsNotNone(factory.for_path(new_path))
            self.assertEqual(services.errors, [])

        with self.subTest(action="demo"):
            starter = self.root / "starter.json"
            starter.write_text(json.dumps(VALID), encoding="utf-8")
            demo_path = self.root / "OwnedSharedDemo.json"
            gui = self.make_gui()
            gui.starter_path = lambda resource_root: starter
            lines = [self._action("demo", 1, owned_switch=True),
                     self._confirmed(0, 1, True)]
            order, _gui, services, factory, proc = self._run(
                lines, gui=gui,
                services_kw={"open_path": None, "save_path": demo_path,
                             "confirm_switch": False})
            self.assertTrue(demo_path.is_file())
            self.assertEqual(demo_path.read_bytes(), starter.read_bytes())
            self.assertIn("ask_save_demo", services.calls)
            self.assertEqual(services.switch_confirms, [])
            self.assertEqual(self._events(proc, "confirmSwitch"),
                             [{"event": "confirmSwitch", "generation": 0, "dialogId": 1}])
            self.assertEqual([r["generation"] for r in self._events(proc, "reload")], [1])

        with self.subTest(action="import"):
            lines = [self._import(1, owned_switch=True),
                     self._confirmed(0, 1, True)]
            order, gui, services, factory, proc = self._run(
                lines, services_kw={"open_path": None, "confirm_switch": False})
            self.assertEqual(len(gui.import_copies), 1)
            self.assertEqual(self._events(proc, "confirmSwitch"),
                             [{"event": "confirmSwitch", "generation": 0, "dialogId": 1}])
            imported = Path(gui.import_copies[0])
            self.assertEqual([(r["generation"], r["title"])
                              for r in self._events(proc, "reload")],
                             [(1, imported.name)])
            self.assertEqual(services.switch_confirms, [])
            self.assertNotIn("confirm_switch", services.calls)
            self.assertIsNotNone(factory.for_path(imported))

        with self.subTest(action="new-cancel"):
            cancel_path = self.root / "OwnedSharedCancel.json"
            lines = [self._action("new", 1, owned_switch=True),
                     self._confirmed(0, 1, False)]
            order, gui, services, factory, proc = self._run(
                lines, services_kw={"open_path": None, "save_path": cancel_path,
                                    "confirm_switch": True})
            self.assertTrue(cancel_path.is_file())
            self.assertEqual(self._events(proc, "reload"), [])
            self.assertEqual(services.switch_confirms, [])
            self.assertEqual(services.infos, [])
            self.assertEqual(services.errors, [])
            self.assertIn(str(cancel_path), gui.release_log)

    def test_switch_capability_alone_uses_tk_picker_then_owned_confirm(self):
        lines = [self._action("open", 1, owned_open=None, owned_switch=True),
                 self._confirmed(0, 1, True)]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": self.model_b, "confirm_switch": False})
        self.assertIn("ask_open_model", services.calls)
        self.assertEqual(self._events(proc, "pickOpen"), [])
        self.assertEqual(self._events(proc, "confirmSwitch"),
                         [{"event": "confirmSwitch", "generation": 0, "dialogId": 1}])
        self.assertEqual([r["generation"] for r in self._events(proc, "reload")], [1])
        self.assertEqual(services.switch_confirms, [])
        self.assertIsNotNone(factory.for_path(self.model_b))

    def test_no_capability_or_spoofed_switch_uses_tk_and_old_cancel_info(self):
        for label, switch_value in (("absent", None), ("false", False),
                                    ("string", "true"), ("int", 1), ("zero", 0)):
            with self.subTest(capability=label):
                new_path = self.root / ("Tk-" + label + ".json")
                msg = self._action(
                    "new", 1, owned_switch=switch_value,
                    body_extra={"ownedSwitch": True},
                    headers={"X-VariAI-Request": "1", "X-Owned-Switch": "true"})
                order, gui, services, factory, proc = self._run(
                    [msg], services_kw={"open_path": None, "save_path": new_path,
                                        "confirm_switch": False})
                self.assertEqual(self._events(proc, "confirmSwitch"), [],
                                 "top-level ownedSwitch must be a strict bool true")
                self.assertEqual(self._events(proc, "reload"), [])
                self.assertEqual(len(services.switch_confirms), 1)
                self.assertIn("confirm_switch", services.calls)
                self.assertTrue(any("已取消切换" in title for title, _ in services.infos),
                                services.infos)
                self.assertTrue(new_path.is_file())
                self.assertEqual([m["id"] for m in factory.for_path(self.model_a).requests], [1])

        # Top-level true wins even when header/body try to deny it (only top-level counts).
        new_path = self.root / "OwnedTrue.json"
        msg = self._action(
            "new", 1, owned_switch=True,
            body_extra={"ownedSwitch": False},
            headers={"X-VariAI-Request": "1", "X-Owned-Switch": "false"})
        lines = [msg, self._confirmed(0, 1, True)]
        order, gui, services, factory, proc = self._run(
            lines, services_kw={"open_path": None, "save_path": new_path,
                                "confirm_switch": False})
        self.assertEqual(self._events(proc, "confirmSwitch"),
                         [{"event": "confirmSwitch", "generation": 0, "dialogId": 1}])
        self.assertEqual(services.switch_confirms, [])
        self.assertEqual([r["generation"] for r in self._events(proc, "reload")], [1])
        self.assertTrue(new_path.is_file())


class _FakeTkEnv:
    """MagicMock temporary-root recorder: no real Tk, widgets, clipboard or dialogs."""

    def __init__(self, **kw):
        self.roots, self.calls = [], []
        self.open_result = self.save_result = ""
        self.yesno_result = True
        self.fail_root = self.fail_save = self.fail_toplevel = self.fail_info = None
        self.__dict__.update(kw)

    def __enter__(self):
        import tkinter
        import tkinter.filedialog as fd
        import tkinter.messagebox as mb
        import desktop.gui  # import ttk before replacing tkinter widget classes
        stack = self._stack = contextlib.ExitStack()
        stack.enter_context(mock.patch.object(tkinter, "Tk", self.new_root))
        stack.enter_context(mock.patch.object(tkinter, "Toplevel", self.new_toplevel))
        for name in ("Frame", "Scrollbar", "Text", "Button"):
            stack.enter_context(mock.patch.object(tkinter, name, mock.MagicMock()))
        for module, name, fn in ((fd, "askopenfilename", self.ask_open),
                                 (fd, "asksaveasfilename", self.ask_save),
                                 (mb, "askyesno", self.ask_yes),
                                 (mb, "showinfo", self.show_info),
                                 (mb, "showerror", self.show_error)):
            stack.enter_context(mock.patch.object(module, name, fn))
        return self

    def __exit__(self, *exc):
        self._stack.close()

    def new_root(self):
        if self.fail_root is not None:
            raise self.fail_root
        root = mock.MagicMock()
        root.withdrawn = root.destroyed = False
        root.clipboard = []
        root.withdraw.side_effect = lambda: setattr(root, "withdrawn", True)
        root.destroy.side_effect = lambda: setattr(root, "destroyed", True)
        root.clipboard_clear.side_effect = root.clipboard.clear
        root.clipboard_append.side_effect = root.clipboard.append
        self.roots.append(root)
        return root

    def new_toplevel(self, *a, **k):
        if self.fail_toplevel is not None: raise self.fail_toplevel
        return mock.MagicMock()

    def record(self, kind, kw):
        parent = kw.get("parent")
        self.calls.append({"kind": kind, "kwargs": kw, "parent": parent,
                           "alive": not getattr(parent, "destroyed", True),
                           "clipboard": list(getattr(parent, "clipboard", []))})

    def ask_open(self, *a, **k):
        self.record("open", k); return self.open_result

    def ask_save(self, *a, **k):
        self.record("save", k)
        if self.fail_save is not None: raise self.fail_save
        return self.save_result

    def ask_yes(self, *a, **k):
        self.record("yesno", k); return self.yesno_result

    def show_info(self, *a, **k):
        self.record("info", k)
        if self.fail_info is not None: raise self.fail_info

    def show_error(self, *a, **k):
        self.record("error", k)


class _LiveFactory(FakeTransportFactory):
    def __init__(self, gui, live):
        super().__init__(gui)
        self.live = live

    def __call__(self, dispatch, path, library_dir=None):
        transport = super().__call__(dispatch, path, library_dir=library_dir)
        transport.live = self.live
        return transport


class NoResidentRootTests(_ActionProtocolHelpers, NativeWindowTestBase):
    """Native mode is a pure pipe service and never creates Tk objects."""

    def _services(self, gui=None):
        return nw._build_native_services(gui or self.make_gui(), self.root)

    def test_native_service_has_no_tk_or_resident_root(self):
        services = self._services()
        self.assertTrue(getattr(services, "use_native_dialogs", False))
        self.assertNotIn("tkinter", (nw._build_native_services.__code__.co_names))

    def test_owned_open_switch_live_flow_keeps_zero_tk_surface(self):
        gui = self.make_gui()
        services = self._services(gui)
        live = mock.MagicMock(enabled=False)
        live.set_enabled.side_effect = lambda v: setattr(live, "enabled", bool(v))
        proc = self._run([
            self._action("open", 1, owned_open=True, owned_switch=True),
            self._picked(0, 1, str(self.model_b)),
            self._confirmed(0, 2, True),
            self._action("ai-live", 2, owned_open=True, owned_switch=True, generation=1),
        ], gui=gui, services=services, factory=_LiveFactory(gui, live))[-1]
        self.assertEqual([(r["generation"], r["title"])
                          for r in self._events(proc, "reload")], [(1, self.model_b.name)])
        self.assertTrue(live.enabled)

    def test_missing_start_model_cancels_without_tk_fallback(self):
        gui = self.make_gui()
        services = self._services(gui)
        lines = [{"event": "nativeDialogResult", "generation": 0, "dialogId": 1, "ok": True, "file": ""},
                 {"event": "pickedOpen", "generation": 0, "dialogId": 2, "file": ""}]
        proc, popen = self.popen_for(lines, [], [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=FakeTransportFactory(gui), lines=lines,
                             model=self.root / "missing-start.json")
        self.assertEqual(rc, 0)
        self.assertIn(b'"event": "nativeDialog"', bytes(proc.stdin.buf))
        self.assertIn(b'"event": "close"', bytes(proc.stdin.buf))

class MenuAndHelpTests(NativeWindowTestBase):
    def test_11_help_visual_ai_uses_native_viewer_not_browser(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        def action(a, mid):
            return {"id": mid, "method": "POST", "path": "/api/desktop/action",
                    "headers": {"X-VariAI-Request": "1"}, "body": json.dumps({"action": a})}
        lines = [action("visual", 1), action("ai", 2), action("manage", 3)]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=lines)
        self.assertEqual(rc, 0)
        kinds = [k for k, _ in services.view_docs]
        self.assertIn("visual", kinds)
        self.assertIn("ai", kinds)
        self.assertNotIn("open_url", services.calls)
        manage_infos = [m for _, m in services.infos]
        self.assertTrue(any(str(self.model_a) in m for m in manage_infos), manage_infos)
        self.assertTrue(any(("Ctrl+S" in m or "保存" in m) for m in manage_infos), manage_infos)

    def test_12_import_invalid_does_not_switch_or_copy(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order, confirm_switch=True)
        factory = FakeTransportFactory(gui)
        bad_text = "{ not a valid model"
        imp = {"id": 1, "method": "POST", "path": "/api/desktop/import",
               "headers": {"X-VariAI-Request": "1", "Origin": "https://variai.invalid"},
               "body": bad_text}
        proc, popen = self.popen_for([imp], order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=[imp])
        self.assertEqual(rc, 0)
        objs = self.written(proc)
        self.assertEqual([o for o in objs if o.get("event") == "reload"], [])
        self.assertTrue(services.errors, "invalid import must report an error")
        self.assertEqual(gui.import_copies, [])
        old_t = factory.for_path(self.model_a)
        self.assertIn(1, [m["id"] for m in old_t.requests])

    def test_13_new_model_writes_and_switches(self):
        order = []
        gui = self.make_gui()
        new_path = self.root / "NewModel.json"
        services = self.make_services(order, save_path=new_path, confirm_switch=True)
        factory = FakeTransportFactory(gui)
        action = {"id": 1, "method": "POST", "path": "/api/desktop/action",
                  "headers": {"X-VariAI-Request": "1"}, "body": json.dumps({"action": "new"})}
        lines = [action]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=lines)
        self.assertEqual(rc, 0)
        self.assertTrue(new_path.is_file(), "new model file must be created")
        objs = self.written(proc)
        reloads = [o for o in objs if o.get("event") == "reload"]
        self.assertEqual(len(reloads), 1)
        self.assertEqual(reloads[0]["title"], new_path.name)
        self.assertIsNotNone(factory.for_path(new_path))


class StaticContractTests(NativeWindowTestBase):
    def test_14_native_path_has_no_server_socket_thread_pid_or_browser(self):
        src = (_WT / "desktop" / "native_window.py").read_text(encoding="utf-8")
        for forbidden in (
            "serve_forever", "import socket", "socket.socket", "HTTPServer",
            "http.server", "create_server", "import threading", "threading.",
            "webbrowser", "os.kill", "taskkill", "Stop-Process", "shell=True",
            ".terminate(", ".kill(", "startfile",
        ):
            self.assertNotIn(forbidden, src, "native session must not use: " + forbidden)
        self.assertIn("def run_native(", src)
        self.assertIn("Popen", src)
        self.assertIn("--assets", src)
        self.assertIn("--profile", src)
        self.assertIn("shell=False", src)



class DocExtractionTests(unittest.TestCase):
    def test_html_to_text_removes_script_style_images_and_tags(self):
        html = """<html><head><style>body{color:red}</style><script>var s="base64data";alert(1)</script></head><body><h1>标题</h1><p>正文 <b>加粗</b></p><img src="data:image/png;base64,iVBORw0KG" alt="示意图"><p>末尾</p></body></html>"""
        text = nw._html_to_text(html)
        self.assertIn("标题", text)
        self.assertIn("正文", text)
        self.assertIn("加粗", text)
        self.assertIn("示意图", text)
        self.assertIn("末尾", text)
        low = text.lower()
        self.assertNotIn("<", text)
        self.assertNotIn("script", low)
        self.assertNotIn("base64", low)
        self.assertNotIn("ivbor", low)
        self.assertNotIn("color:red", low)


class RegistryCommitTests(NativeWindowTestBase):
    """Real temp .ops.json sidecars and real global registries; no window/EXE/LocalTransport."""

    def setUp(self):
        super().setUp()
        import uuid
        from vari_ai.app.op_store import load_ops
        from vari_ai.shape_ops import installed_shape_ops
        from vari_ai.module import registered as registered_modules
        import desktop.gui as real_gui_mod
        self.load_ops = load_ops
        self.installed_shape_ops = installed_shape_ops
        self.registered_modules = registered_modules
        self.real_gui_mod = real_gui_mod
        self.op_name = "WvRegOp" + uuid.uuid4().hex[:8]
        self.op_source = "def " + self.op_name + "(x):\n    return x[:-1]\n"
        self.ops_file = self.model_b.with_name(self.model_b.name + ".ops.json")
        self.ops_file.write_text(json.dumps({
            "version": 1,
            "ops": [{"name": self.op_name, "source": self.op_source}],
        }, ensure_ascii=False), encoding="utf-8")

        outer = self

        class RegGui(FakeGui):
            def restore_baseline_registries(self_inner):
                super().restore_baseline_registries()
                real_gui_mod.restore_baseline_registries()

        self.gui = RegGui()

        class OpsTransport(FakeTransport):
            def request(self_inner, message):
                self_inner.live_ops = sorted(installed_shape_ops().keys())
                self_inner.live_modules = sorted(registered_modules().keys())
                return super().request(message)

        class OpsFactory(FakeTransportFactory):
            def __call__(self_inner, dispatch, path, library_dir=None):
                p = Path(path)
                load_ops(p)
                t = OpsTransport(dispatch, p)
                t.library_dir = library_dir
                self_inner.transports.append(t)
                return t

        self.factory = OpsFactory(self.gui)

    def tearDown(self):
        with contextlib.suppress(Exception):
            self.real_gui_mod.restore_baseline_registries()
        super().tearDown()

    def _open_action(self):
        return {"id": 1, "method": "POST", "path": "/api/desktop/action",
                "headers": {"X-VariAI-Request": "1"},
                "body": json.dumps({"action": "open"})}

    def test_success_commits_sidecar_ops_to_live_registry(self):
        order = []
        services = self.make_services(order, open_path=self.model_b, confirm_switch=True)
        after = {"id": 4, "method": "GET", "path": "/api/model", "generation": 1}
        lines = [self._open_action(), after]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=self.gui, services=services, popen=popen,
                            transport_factory=self.factory, lines=lines,
                            registry_isolation=nw._real_registry_isolation,
                            activate_ops=nw._real_activate_ops)
        self.assertEqual(rc, 0)
        b_t = self.factory.for_path(self.model_b)
        a_t = self.factory.for_path(self.model_a)
        self.assertIsNotNone(b_t)
        self.assertIn(self.op_name, getattr(b_t, "live_ops", []),
                      "committed new model op must be live while serving B")
        self.assertNotIn(self.op_name, getattr(a_t, "live_ops", []))
        objs = self.written(proc)
        reloads = [o for o in objs if o.get("event") == "reload"]
        self.assertEqual(len(reloads), 1)
        self.assertEqual(reloads[0]["generation"], 1)

    def test_cancel_keeps_old_registry_and_discards_new_ops(self):
        order = []
        services = self.make_services(order, open_path=self.model_b, confirm_switch=False)
        after = {"id": 2, "method": "PUT", "path": "/api/model", "generation": 0, "body": "{}"}
        lines = [self._open_action(), after]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=self.gui, services=services, popen=popen,
                            transport_factory=self.factory, lines=lines,
                            registry_isolation=nw._real_registry_isolation,
                            activate_ops=nw._real_activate_ops)
        self.assertEqual(rc, 0)
        objs = self.written(proc)
        self.assertEqual([o for o in objs if o.get("event") == "reload"], [])
        a_t = self.factory.for_path(self.model_a)
        b_t = self.factory.for_path(self.model_b)
        self.assertIn(2, [m["id"] for m in a_t.requests])
        self.assertEqual(getattr(b_t, "requests", []), [])
        self.assertNotIn(self.op_name, getattr(a_t, "live_ops", []))
        self.assertNotIn(self.op_name, self.installed_shape_ops())

    def test_preflight_failure_rolls_back_new_ops(self):
        self.ops_file.write_text("{ not valid json", encoding="utf-8")
        order = []
        services = self.make_services(order, open_path=self.model_b, confirm_switch=True)
        after = {"id": 2, "method": "GET", "path": "/api/model"}
        lines = [self._open_action(), after]
        proc, popen = self.popen_for(lines, order, [])
        rc = self.run_native(gui=self.gui, services=services, popen=popen,
                            transport_factory=self.factory, lines=lines,
                            registry_isolation=nw._real_registry_isolation,
                            activate_ops=nw._real_activate_ops)
        self.assertEqual(rc, 0)
        objs = self.written(proc)
        self.assertEqual([o for o in objs if o.get("event") == "reload"], [])
        self.assertTrue(services.errors)
        a_t = self.factory.for_path(self.model_a)
        self.assertIn(2, [m["id"] for m in a_t.requests])
        self.assertNotIn(self.op_name, getattr(a_t, "live_ops", []))
        self.assertNotIn(self.op_name, self.installed_shape_ops())
        self.assertIsNone(self.factory.for_path(self.model_b))



class EarlyExitAndAssetTests(NativeWindowTestBase):
    def test_16_missing_index_html_errors_before_lock_or_popen(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        calls = []
        no_assets = self.root / "noassets"
        no_assets.mkdir(parents=True, exist_ok=True)
        proc, popen = self.popen_for([], order, calls)
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=[], static_dir=no_assets)
        self.assertEqual(rc, 2)
        self.assertEqual(calls, [])
        self.assertTrue(services.errors, "missing index.html must report an error")
        self.assertTrue(
            any(("index.html" in m or "界面资源" in m or "静态资源" in m) for _, m in services.errors),
            services.errors)
        self.assertEqual(gui.release_log, [], "must fail before acquiring the model lock")

    def test_17_host_rc3_eof_reaps_no_duplicate_dialog_nonzero(self):
        import io
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        calls = []
        proc, popen = self.popen_for([], order, calls, exit_code=3)
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            rc = self.run_native(gui=gui, services=services, popen=popen,
                                transport_factory=factory, lines=[])
        self.assertEqual(rc, 3)
        self.assertTrue(proc.waited, "must reap our own host handle")
        self.assertEqual(proc.terminated, [], "never kill the host")
        self.assertEqual(services.errors, [], "rc3 host already showed its native dialog; no Python duplicate")
        self.assertIn("3", buf.getvalue())

    def test_18_host_generic_nonzero_eof_hints_and_returns_nonzero(self):
        order = []
        gui = self.make_gui()
        services = self.make_services(order)
        factory = FakeTransportFactory(gui)
        calls = []
        proc, popen = self.popen_for([], order, calls, exit_code=1)
        rc = self.run_native(gui=gui, services=services, popen=popen,
                            transport_factory=factory, lines=[])
        self.assertNotEqual(rc, 0)
        self.assertTrue(proc.waited)
        self.assertEqual(proc.terminated, [], "never kill the host")
        self.assertTrue(services.errors, "generic host failure should show one Python hint")


class NativeDialogPipeTests(_ActionProtocolHelpers, NativeWindowTestBase):
    """HostForm dialogs use the same private pipe and dialog-id sequence."""

    def _native_result(self, generation, dialog_id, ok, file=""):
        return {"event": "nativeDialogResult", "generation": generation,
                "dialogId": dialog_id, "ok": ok, "file": file}

    def _native_run(self, lines, gui=None):
        gui = gui or self.make_gui()
        services = FakeNativeServices(order=[])
        factory = FakeTransportFactory(gui)
        proc, popen = self.popen_for(lines, [], [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=factory, lines=lines)
        self.assertEqual(rc, 0)
        return gui, services, factory, proc

    def test_save_new_is_host_owned_and_preserves_shared_dialog_ids(self):
        target = self.root / "new.json"
        lines = [self._action("open", 1, owned_open=True, owned_switch=True),
                 self._picked(0, 1, str(self.model_b)),
                 self._confirmed(0, 2, True),
                 self._action("new", 2, owned_switch=True, generation=1),
                 self._native_result(1, 3, True, str(target)),
                 self._confirmed(1, 4, True)]
        gui, services, factory, proc = self._native_run(lines)
        self.assertEqual(self._events(proc, "nativeDialog"), [{
            "event": "nativeDialog", "generation": 1, "dialogId": 3,
            "kind": "saveNew", "title": "新建模型：另存为全新文件", "message": "",
            "defaultName": "新模型.json", "initialDir": str(self.model_b.parent),
        }])
        self.assertTrue(target.is_file())
        self.assertNotIn("ask_save_new", services.calls)
        self.assertEqual([(e["generation"], e["title"]) for e in self._events(proc, "reload")],
                         [(1, self.model_b.name), (2, target.name)])

    def test_save_demo_uses_legacy_title_in_native_dialog(self):
        starter = self.root / "starter.json"
        starter.write_text(json.dumps(VALID), encoding="utf-8")
        target = self.root / "demo.json"
        gui = self.make_gui()
        gui.starter_path = lambda resource_root: starter
        lines = [self._action("demo", 1, owned_switch=True),
                 self._native_result(0, 1, True, str(target)),
                 self._confirmed(0, 2, True)]
        gui, services, factory, proc = self._native_run(lines, gui=gui)
        self.assertEqual(self._events(proc, "nativeDialog")[0]["title"],
                         "体验示例：另存为全新文件")
        self.assertTrue(target.is_file())

    def test_import_copy_request_has_copy_text_and_false_result_does_not_claim_copy(self):
        lines = [self._import(1, owned_switch=False), self._native_result(0, 1, False)]
        gui, services, factory, proc = self._native_run(lines)
        imported = Path(gui.import_copies[0]).resolve()
        self.assertEqual(self._events(proc, "nativeDialog"), [{
            "event": "nativeDialog", "generation": 0, "dialogId": 1,
            "kind": "importCopy", "title": "已创建独立副本",
            "message": "副本绝对路径已复制：" + str(imported) + "。副本不含布局、自定义算子和版本绑定。",
            "copyText": str(imported),
        }])
        self.assertEqual(services.copied, [])
        self.assertEqual(services.infos, [])
        self.assertEqual(len(self._events(proc, "reload")), 1)

    def test_wrong_native_result_is_ignored_and_ordinary_request_is_deferred(self):
        after = {"id": 2, "method": "GET", "path": "/api/model"}
        target = self.root / "new.json"
        lines = [self._action("new", 1, owned_switch=False),
                 self._native_result(99, 7, True, str(target)), after,
                 self._native_result(0, 1, True, str(target))]
        gui, services, factory, proc = self._native_run(lines)
        self.assertEqual(self._events(proc, "nativeDialog"), [{
            "event": "nativeDialog", "generation": 0, "dialogId": 1,
            "kind": "saveNew", "title": "新建模型：另存为全新文件", "message": "",
            "defaultName": "新模型.json", "initialDir": str(self.model_a.parent),
        }])
        self.assertTrue(target.is_file())
        self.assertEqual([o["id"] for o in self.written(proc) if "id" in o], [1, 2])

    def test_missing_native_start_uses_deferred_host_then_reuses_pipe(self):
        lines = [self._native_result(0, 1, True),
                 self._picked(0, 2, str(self.model_b))]
        gui = self.make_gui()
        services = FakeNativeServices(order=[])
        factory = FakeTransportFactory(gui)
        proc, _unused = self.popen_for(lines, [], [])
        calls = []
        popen = lambda argv, **kw: calls.append((list(argv), kw)) or proc
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=factory, lines=lines,
                             model=self.root / "missing-start.json")
        self.assertEqual(rc, 0)
        events = [o for o in self.written(proc) if o.get("event")]
        self.assertEqual([o["event"] for o in events],
                         ["nativeDialog", "pickOpen", "startEditor", "title"] )
        self.assertEqual([o["dialogId"] for o in events[:2]], [1, 2])
        self.assertIn("--defer-navigation", calls[0][0])
        self.assertIsNotNone(factory.for_path(self.model_b))

    def test_missing_native_start_cancel_closes_without_lock_or_transport(self):
        lines = [self._native_result(0, 1, True), self._picked(0, 2, "")]
        gui = self.make_gui()
        services = FakeNativeServices(order=[])
        factory = FakeTransportFactory(gui)
        proc, popen = self.popen_for(lines, [], [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=factory, lines=lines,
                             model=self.root / "missing-start.json")
        self.assertEqual(rc, 0)
        events = [o for o in self.written(proc) if o.get("event")]
        self.assertEqual([o["event"] for o in events], ["nativeDialog", "pickOpen", "close"])
        self.assertEqual(factory.transports, [])
        self.assertEqual(gui.release_log, [])

    def test_missing_native_start_eof_is_failure_not_cancel(self):
        gui = self.make_gui()
        services = FakeNativeServices(order=[])
        factory = FakeTransportFactory(gui)
        proc, popen = self.popen_for([{"event": "nativeDialogResult", "generation": 0, "dialogId": 1, "ok": True, "file": ""}], [], [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=factory,
                             lines=[{"event": "nativeDialogResult", "generation": 0, "dialogId": 1, "ok": True, "file": ""}],
                             model=self.root / "missing-start.json")
        self.assertEqual(rc, 1)
        self.assertEqual([o["event"] for o in self.written(proc) if o.get("event")],
                         ["nativeDialog", "pickOpen", "close"])

    def test_missing_native_start_malformed_picked_open_is_failure(self):
        for malformed in ({"event": "pickedOpen", "generation": 0, "dialogId": 2},
                          {"event": "pickedOpen", "generation": 0, "dialogId": 2,
                           "file": 42}):
            with self.subTest(malformed=malformed):
                gui = self.make_gui()
                services = FakeNativeServices(order=[])
                factory = FakeTransportFactory(gui)
                lines = [self._native_result(0, 1, True), malformed]
                proc, popen = self.popen_for(lines, [], [])
                rc = self.run_native(gui=gui, services=services, popen=popen,
                                     transport_factory=factory, lines=lines,
                                     model=self.root / "missing-start.json")
                self.assertEqual(rc, 1)
                self.assertEqual([o["event"] for o in self.written(proc) if o.get("event")],
                                 ["nativeDialog", "pickOpen", "close"])

    def test_host_eof_routes_active_error_to_readable_fallback(self):
        gui = self.make_gui()
        services = FakeNativeServices(order=[])
        factory = FakeTransportFactory(gui)
        session = nw.NativeSession(
            gui=gui, services=services, transport=factory(lambda _: None, self.model_a),
            transport_factory=factory, dispatch=lambda _: None, queue_obj=queue.Queue(),
            model_path=self.model_a, lock=None, resource_root=self.root, base=self.base,
            library_dir=self.lib, registry_isolation=self.isolation)
        session.proc = FakeProcess([], [], 0)
        session._show_native_error("宿主异常", "宿主已退出")
        self.assertEqual(services.errors, [("宿主异常", "宿主已退出")])


class NativeWindowMigrationRegressionTests(_ActionProtocolHelpers, NativeWindowTestBase):
    """Focused regressions for startup recovery, native manuals and FIFO dialogs."""

    @staticmethod
    def _native_result(generation, dialog_id, ok, file=""):
        return {"event": "nativeDialogResult", "generation": generation,
                "dialogId": dialog_id, "ok": ok, "file": file}

    def _run_native_dialog_case(self, lines, *, gui=None, model=None):
        gui = gui or self.make_gui()
        services = FakeNativeServices(order=[])
        factory = FakeTransportFactory(gui)
        proc, popen = self.popen_for(lines, [], [])
        rc = self.run_native(gui=gui, services=services, popen=popen,
                             transport_factory=factory, lines=lines, model=model)
        self.assertEqual(rc, 0)
        return gui, services, factory, proc

    def test_missing_recovery_first_new_uses_dialog_id_three_and_cancel_preserves_model(self):
        missing = self.root / "missing-start.json"
        original = self.model_b.read_bytes()
        target = self.root / "cancelled-new.json"
        lines = [
            self._native_result(0, 1, True),
            self._picked(0, 2, str(self.model_b)),
            self._action("new", 3, owned_switch=True),
            self._native_result(0, 3, False),
        ]
        gui, services, factory, proc = self._run_native_dialog_case(lines, model=missing)
        events = [o for o in self.written(proc) if o.get("event")]
        self.assertEqual([o["event"] for o in events],
                         ["nativeDialog", "pickOpen", "startEditor", "title", "nativeDialog"])
        dialogs = self._events(proc, "nativeDialog")
        self.assertEqual([d["dialogId"] for d in dialogs], [1, 3])
        self.assertEqual(dialogs[-1]["kind"], "saveNew")
        self.assertEqual(self._events(proc, "reload"), [])
        self.assertFalse(target.exists(), "cancelled new must not create a target")
        self.assertEqual(self.model_b.read_bytes(), original,
                         "cancelled new must preserve the recovered model contents")
        self.assertIsNotNone(factory.for_path(self.model_b))
        self.assertNotIn(str(target), gui.release_log)
        self.assertEqual(services.errors, [])

    def test_native_new_and_demo_reject_existing_targets_and_companions(self):
        starter = self.root / "starter.json"
        starter.write_bytes(self.model_a.read_bytes())
        cases = (
            ("new-existing", "new", True),
            ("new-companion", "new", False),
            ("demo-existing", "demo", True),
            ("demo-companion", "demo", False),
        )
        for label, action, target_exists in cases:
            with self.subTest(case=label):
                target = self.root / (label + ".json")
                original = b"keep-me" if target_exists else None
                if target_exists:
                    target.write_bytes(original)
                else:
                    Path(str(target) + ".ops.json").write_text("sidecar", encoding="utf-8")
                gui = self.make_gui()
                if action == "demo":
                    gui.starter_path = lambda _root, starter=starter: starter
                lines = [self._action(action, 1, owned_switch=True),
                         self._native_result(0, 1, True, str(target)),
                         self._native_result(0, 2, False)]
                gui, services, factory, proc = self._run_native_dialog_case(lines, gui=gui)
                dialogs = self._events(proc, "nativeDialog")
                expected_kind = "saveNew" if action == "new" else "saveDemo"
                self.assertEqual([d["kind"] for d in dialogs], [expected_kind, "error"])
                self.assertIn("拒绝覆盖", dialogs[-1]["title"])
                self.assertEqual(self._events(proc, "reload"), [])
                self.assertIsNone(factory.for_path(target), "rejected target must not get a transport")
                if target_exists:
                    self.assertEqual(target.read_bytes(), original)
                else:
                    self.assertFalse(target.exists())
                self.assertEqual(services.errors, [])

    def test_native_manual_reads_real_visual_and_ai_documents(self):
        import desktop.gui as real_gui
        visual = self.root / "visual.md"
        ai = self.root / "ai.md"
        visual.write_text("视觉手册正文", encoding="utf-8")
        ai.write_text("AI 手册正文", encoding="utf-8")
        lines = [self._action("visual", 1), self._native_result(0, 1, False),
                 self._action("ai", 2), self._native_result(0, 2, False)]
        with mock.patch.object(real_gui, "visual_doc", return_value=visual), \
                mock.patch.object(real_gui, "ai_doc", return_value=ai):
            gui, services, factory, proc = self._run_native_dialog_case(lines)
        manuals = [d for d in self._events(proc, "nativeDialog") if d["kind"] == "manual"]
        self.assertEqual([(m["title"], m["message"]) for m in manuals],
                         [(visual.name, "视觉手册正文"), (ai.name, "AI 手册正文")])
        self.assertEqual(services.view_docs, [], "native manuals must not use FakeServices.view_doc")

    def test_native_manual_missing_docs_report_native_info(self):
        import desktop.gui as real_gui
        missing = self.root / "not-generated.md"
        lines = [self._action("visual", 1), self._native_result(0, 1, False),
                 self._action("ai", 2), self._native_result(0, 2, False)]
        with mock.patch.object(real_gui, "visual_doc", return_value=missing), \
                mock.patch.object(real_gui, "ai_doc", return_value=missing):
            gui, services, factory, proc = self._run_native_dialog_case(lines)
        infos = [d for d in self._events(proc, "nativeDialog") if d["kind"] == "info"]
        self.assertEqual([(d["title"], d["message"]) for d in infos],
                         [("说明书未生成", "内置说明书尚未生成。"),
                          ("说明书未生成", "内置说明书尚未生成。")])
        self.assertEqual(services.view_docs, [])

    def test_matching_pick_open_is_deferred_during_cancelled_native_dialog(self):
        lines = [
            self._action("open", 1, owned_open=True, owned_switch=False),
            self._action("manage", 2, owned_switch=False),
            self._picked(0, 1, str(self.model_b)),
            self._native_result(0, 2, False),
        ]
        gui, services, factory, proc = self._run_native_dialog_case(lines)
        objs = self.written(proc)
        self.assertEqual([o["id"] for o in objs if "id" in o], [1, 2])
        events = [o for o in objs if o.get("event")]
        self.assertEqual([o["event"] for o in events],
                         ["title", "pickOpen", "nativeDialog", "reload"])
        idx = {name: next(i for i, o in enumerate(events) if o.get("event") == name)
               for name in ("pickOpen", "nativeDialog", "reload")}
        self.assertLess(idx["pickOpen"], idx["nativeDialog"])
        self.assertLess(idx["nativeDialog"], idx["reload"],
                        "matching pickedOpen must be processed after the cancelled dialog")
        self.assertEqual(self._events(proc, "reload")[0]["title"], self.model_b.name)
        self.assertEqual(services.errors, [])
        self.assertIsNotNone(factory.for_path(self.model_b))


if __name__ == "__main__":
    unittest.main(verbosity=2)
