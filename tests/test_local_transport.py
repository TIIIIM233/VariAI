"""Isolated in-memory tests for the listener-free LocalTransport (task-214).

No socket, HTTP server, thread, subprocess, browser or host EXE is started.
Every request is a synthetic protocol message dispatched through
desktop.local_transport.LocalTransport against a tiny temp model; LOCALAPPDATA
and VARI_AI_LIBRARY_DIR point at unique throwaway directories.  The old
loopback server and desktop/bridge.py are never modified or bound here.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
_SRC = _ROOT / "src"
for _p in (str(_ROOT), str(_SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

_ENV_KEYS = ("LOCALAPPDATA", "VARI_AI_LIBRARY_DIR")
_ORIGINAL_ENV = {key: os.environ.get(key) for key in _ENV_KEYS}
_ENV_ROOT = Path(tempfile.mkdtemp(prefix="variai-lt-env-"))
(_ENV_ROOT / "localappdata").mkdir(parents=True, exist_ok=True)
(_ENV_ROOT / "library").mkdir(parents=True, exist_ok=True)
os.environ["LOCALAPPDATA"] = str(_ENV_ROOT / "localappdata")
os.environ["VARI_AI_LIBRARY_DIR"] = str(_ENV_ROOT / "library")

from vari_ai.app.server import AppState  # noqa: E402
from desktop.bridge import _MAX_IMPORT_BODY  # noqa: E402
from desktop.local_transport import LocalTransport  # noqa: E402

# Imports finished under isolated paths; restore the caller environment so this
# module never leaks a permanent override. Per-test isolation uses patch.dict.
for _key, _value in _ORIGINAL_ENV.items():
    if _value is None:
        os.environ.pop(_key, None)
    else:
        os.environ[_key] = _value

VALID = {"version": 2, "variables": {}, "modules": {}}
MODEL_TEXT = json.dumps(VALID, ensure_ascii=False)
VIRTUAL_ORIGIN = "https://variai.invalid"


class TransportTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-lt-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.local = self.tmp / "local"
        self.lib = self.tmp / "lib"
        self.local.mkdir(parents=True, exist_ok=True)
        self.lib.mkdir(parents=True, exist_ok=True)
        self.model = self.tmp / "Welcome.json"
        self.model.write_text(MODEL_TEXT, encoding="utf-8")
        self.dispatch_items = []
        self._env_patcher = mock.patch.dict(os.environ, {
            "LOCALAPPDATA": str(self.local),
            "VARI_AI_LIBRARY_DIR": str(self.lib),
        })
        self._env_patcher.start()
        # LIFO cleanups: stop the env patcher (restore caller env) before the
        # temporary directory it points at is removed.
        self.addCleanup(self._env_patcher.stop)
        self.transport = self.make_transport()

    def make_transport(self, model=None, dispatch=None):
        state = AppState(model or self.model, library_dir=self.lib)
        cb = dispatch if dispatch is not None else self.dispatch_items.append
        return LocalTransport(state, cb)

    def headers(self, *, host="variai.invalid", origin=VIRTUAL_ORIGIN,
                 marker=False, json_ct=False, **extra):
        h = {}
        if host is not None:
            h["Host"] = host
        if origin is not None:
            h["Origin"] = origin
        if marker:
            h["X-VariAI-Request"] = "1"
        if json_ct:
            h["Content-Type"] = "application/json"
        h.update(extra)
        return h

    def message(self, method="GET", path="/api/model", *, headers=None,
                body="", mid=1):
        if headers is None:
            headers = self.headers()
        return {"id": mid, "method": method, "path": path,
                "headers": headers, "body": body}

    def send(self, transport=None, **kw):
        msg = self.message(**kw)
        t = transport or self.transport
        return t.request(msg), msg

    def body_json(self, resp):
        try:
            return json.loads(resp["body"])
        except (ValueError, TypeError):
            return None


class ProtocolFramingTests(TransportTestBase):
    def test_get_model_echoes_id_and_envelope(self):
        resp, _ = self.send(mid=7)
        self.assertEqual(resp["id"], 7)
        self.assertEqual(resp["status"], 200)
        self.assertIn("application/json", resp["headers"].get("Content-Type", ""))
        payload = self.body_json(resp)
        self.assertTrue(payload["ok"])
        self.assertIn("shapes", payload)
        self.assertEqual(self.dispatch_items, [])

    def test_put_model_through_pipe(self):
        body = json.dumps(VALID)
        h = self.headers(marker=True, json_ct=True)
        resp, _ = self.send(method="PUT", path="/api/model", headers=h,
                           body=body, mid=2)
        self.assertEqual(resp["status"], 200, resp["body"])
        self.assertTrue(self.body_json(resp)["ok"])

    def test_home_get_injects_menu_and_adapts_native_copy(self):
        resp, _ = self.send(path="/", headers=self.headers(origin=None), mid=3)
        self.assertEqual(resp["status"], 200)
        self.assertIn("text/html", resp["headers"].get("Content-Type", ""))
        text = resp["body"]
        self.assertIn("vai-dsk-menu", text)
        self.assertIn("data-action", text)
        self.assertIn("当前模型信息", text)
        self.assertIn("将在此窗口打开", text)
        self.assertIn("访问桌面应用", text)
        self.assertNotIn(">管理窗口</button>", text)
        self.assertNotIn("管理窗口将打开", text)
        self.assertNotIn("连接本地桌面服务", text)
        self.assertEqual(int(resp["headers"]["Content-Length"]),
                         len(text.encode("utf-8")))

    def test_index_html_also_served(self):
        resp, _ = self.send(path="/index.html",
                           headers=self.headers(origin=None), mid=4)
        self.assertEqual(resp["status"], 200)
        self.assertIn("vai-dsk-menu", resp["body"])


class SecurityGateTests(TransportTestBase):
    def test_rejects_non_virtual_host(self):
        for bad_host in ("127.0.0.1", "localhost",
                         "variai.invalid.evil.com", None):
            with self.subTest(host=bad_host):
                self.dispatch_items.clear()
                resp, _ = self.send(path="/api/model",
                                   headers=self.headers(host=bad_host), mid=10)
                self.assertEqual(resp["status"], 403, resp["body"])
                payload = self.body_json(resp)
                self.assertEqual(payload["errors"][0]["code"], "forbidden")
                self.assertEqual(self.dispatch_items, [])

    def test_origin_strict(self):
        resp, _ = self.send(path="/api/model",
                           headers=self.headers(origin=VIRTUAL_ORIGIN), mid=11)
        self.assertEqual(resp["status"], 200, resp["body"])
        resp, _ = self.send(path="/", headers=self.headers(origin=None), mid=12)
        self.assertEqual(resp["status"], 200, resp["body"])
        for bad in ("https://evil.example", "http://variai.invalid",
                    "https://variai.invalid.evil.com", "null",
                    "https://variai.invalid:9999"):
            with self.subTest(origin=bad):
                resp, _ = self.send(path="/api/model",
                                   headers=self.headers(origin=bad), mid=13)
                self.assertEqual(resp["status"], 403, bad + " -> " + resp["body"])
                self.assertEqual(self.body_json(resp)["errors"][0]["code"],
                                 "forbidden")

    def test_cross_site_sec_fetch_rejected_for_api(self):
        h = self.headers(marker=True, json_ct=True,
                         **{"Sec-Fetch-Site": "cross-site"})
        body = json.dumps({"action": "open"})
        resp, _ = self.send(method="POST", path="/api/desktop/action",
                           headers=h, body=body, mid=14)
        self.assertEqual(resp["status"], 403)
        self.assertEqual(self.dispatch_items, [])

    def test_home_navigation_exempt_from_cross_site_fetch_site(self):
        h = self.headers(origin=None, **{
            "Sec-Fetch-Site": "cross-site",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Dest": "document",
        })
        resp, _ = self.send(path="/", headers=h, mid=15)
        self.assertEqual(resp["status"], 200, resp["body"])


class DesktopBridgeReuseTests(TransportTestBase):
    def test_action_success_dispatches_string(self):
        h = self.headers(marker=True, json_ct=True)
        resp, _ = self.send(method="POST", path="/api/desktop/action",
                           headers=h, body=json.dumps({"action": "open"}), mid=20)
        self.assertEqual(resp["status"], 200, resp["body"])
        self.assertTrue(self.body_json(resp)["ok"])
        self.assertEqual(self.dispatch_items, ["open"])

    def test_action_without_marker_is_403_and_not_invented(self):
        h = self.headers(json_ct=True)
        resp, _ = self.send(method="POST", path="/api/desktop/action",
                           headers=h, body=json.dumps({"action": "open"}), mid=21)
        self.assertEqual(resp["status"], 403)
        self.assertEqual(self.body_json(resp)["errors"][0]["code"], "forbidden")
        self.assertEqual(self.dispatch_items, [])

    def test_action_bad_origin_403(self):
        h = self.headers(marker=True, json_ct=True,
                         origin="https://evil.example")
        resp, _ = self.send(method="POST", path="/api/desktop/action",
                           headers=h, body=json.dumps({"action": "open"}), mid=22)
        self.assertEqual(resp["status"], 403)
        self.assertEqual(self.dispatch_items, [])

    def test_action_get_is_405(self):
        resp, _ = self.send(method="GET", path="/api/desktop/action",
                           headers=self.headers(), mid=23)
        self.assertEqual(resp["status"], 405)
        self.assertEqual(self.dispatch_items, [])

    def test_unknown_action_and_close_route_not_accepted(self):
        h = self.headers(marker=True, json_ct=True)
        resp, _ = self.send(method="POST", path="/api/desktop/action",
                           headers=h, body=json.dumps({"action": "close"}), mid=24)
        self.assertEqual(resp["status"], 400)
        self.assertNotIn("close", self.dispatch_items)
        resp2, _ = self.send(method="POST", path="/api/desktop/close",
                            headers=self.headers(marker=True, json_ct=True),
                            body="{}", mid=25)
        self.assertEqual(resp2["status"], 404)
        self.assertEqual(self.dispatch_items, [])

    def test_import_success_dispatches_text_tuple(self):
        h = self.headers(marker=True, json_ct=True, origin=VIRTUAL_ORIGIN)
        resp, _ = self.send(method="POST", path="/api/desktop/import",
                           headers=h, body=MODEL_TEXT, mid=30)
        self.assertEqual(resp["status"], 200, resp["body"])
        self.assertTrue(self.body_json(resp)["ok"])
        self.assertEqual(len(self.dispatch_items), 1)
        item = self.dispatch_items[0]
        self.assertIsInstance(item, tuple)
        self.assertEqual(item, ("import", MODEL_TEXT))

    def test_import_requires_present_origin(self):
        h = self.headers(marker=True, json_ct=True, origin=None)
        resp, _ = self.send(method="POST", path="/api/desktop/import",
                           headers=h, body=MODEL_TEXT, mid=31)
        self.assertEqual(resp["status"], 403)
        self.assertEqual(self.body_json(resp)["errors"][0]["code"], "forbidden")
        self.assertEqual(self.dispatch_items, [])

    def test_import_requires_marker(self):
        h = self.headers(json_ct=True, origin=VIRTUAL_ORIGIN)
        resp, _ = self.send(method="POST", path="/api/desktop/import",
                           headers=h, body=MODEL_TEXT, mid=32)
        self.assertEqual(resp["status"], 403)
        self.assertEqual(self.dispatch_items, [])

    def test_import_rejects_path_wrapper(self):
        bad = json.dumps({"path": "C:/Users/me/model.json", "version": 2,
                          "variables": {}, "modules": {}})
        h = self.headers(marker=True, json_ct=True)
        resp, _ = self.send(method="POST", path="/api/desktop/import",
                           headers=h, body=bad, mid=33)
        self.assertEqual(resp["status"], 400)
        self.assertEqual(self.dispatch_items, [])

    def test_import_oversize_is_413(self):
        big = " " * (_MAX_IMPORT_BODY + 16)
        h = self.headers(marker=True, json_ct=True)
        resp, _ = self.send(method="POST", path="/api/desktop/import",
                           headers=h, body=big, mid=34)
        self.assertEqual(resp["status"], 413)
        self.assertEqual(self.body_json(resp)["errors"][0]["code"], "too-large")
        self.assertEqual(self.dispatch_items, [])


class PathWhitelistTests(TransportTestBase):
    def test_traversal_scheme_and_netloc_refused(self):
        bad_paths = [
            "/../../../../Windows/win.ini",
            "/api/../../etc/passwd",
            "C:/Windows/win.ini",
            "file:///C:/Windows/win.ini",
            "//evil.example/x",
        ]
        for p in bad_paths:
            with self.subTest(path=p):
                resp, _ = self.send(path=p, headers=self.headers(origin=None), mid=40)
                self.assertIn(resp["status"], (400, 403, 404), p)
                payload = self.body_json(resp)
                self.assertFalse(payload["ok"], p + " -> " + resp["body"][:120])
                self.assertEqual(self.dispatch_items, [])

    def test_unknown_relative_path_404_not_served(self):
        resp, _ = self.send(path="/secret.txt",
                           headers=self.headers(origin=None), mid=41)
        self.assertEqual(resp["status"], 404)
        self.assertEqual(self.body_json(resp)["errors"][0]["code"], "not-found")


class LayoutMarkerTests(TransportTestBase):
    def test_layout_post_with_marker_accepted(self):
        h = self.headers(marker=True, json_ct=True)
        body = json.dumps({"positions": {}, "edgeStyles": {}})
        resp, _ = self.send(method="POST", path="/api/layout", headers=h,
                           body=body, mid=50)
        self.assertEqual(resp["status"], 200, resp["body"])
        self.assertTrue(self.body_json(resp)["ok"])

    def test_layout_post_without_marker_403_and_no_sidecar(self):
        model2 = self.tmp / "Other.json"
        model2.write_text(MODEL_TEXT, encoding="utf-8")
        transport2 = self.make_transport(model=model2)
        h = self.headers(json_ct=True)
        body = json.dumps({"positions": {}, "edgeStyles": {}})
        resp, _ = self.send(transport=transport2, method="POST",
                           path="/api/layout", headers=h, body=body, mid=51)
        self.assertEqual(resp["status"], 403)
        self.assertEqual(self.body_json(resp)["errors"][0]["code"], "forbidden")
        self.assertFalse(model2.with_suffix(".layout.json").exists(),
                         "rejected layout request must not write a sidecar")


class NoListenerStaticTests(TransportTestBase):
    def test_source_has_no_listener_thread_process_or_browser(self):
        src = (_ROOT / "desktop" / "local_transport.py").read_text(encoding="utf-8")
        for forbidden in (
            "serve_forever", "import socket", "socket.socket", "HTTPServer",
            "http.server", "create_server", "import threading", "threading.",
            "webbrowser", "subprocess", "Popen", "shell=True", "os.kill",
            "taskkill", "Stop-Process", ".terminate(", ".kill(",
        ):
            self.assertNotIn(forbidden, src, "transport must not use: " + forbidden)
        self.assertIn("attach_desktop", src)
        self.assertIn("_Handler", src)
        self.assertIn("def request", src)
        self.assertIn("class LocalTransport", src)


if __name__ == "__main__":
    unittest.main(verbosity=2)
