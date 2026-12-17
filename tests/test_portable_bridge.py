"""Desktop bridge: in-page file menu and safe dropped-model import.

Drives the real loopback server from vari_ai.app.server.create_server with
attach_desktop applied at the instance level. Every test uses a throwaway
model under a TemporaryDirectory and a recorder dispatch; no real model,
gallery, running service or GUI is touched.
"""

from __future__ import annotations

import json
import socket
import sys
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
_SRC = _ROOT / "src"
for _p in (str(_ROOT), str(_SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from vari_ai.app.server import _Handler, create_server  # noqa: E402

from desktop.bridge import _inject_homepage, attach_desktop  # noqa: E402

MODEL = {
    "version": 2,
    "variables": {"x": {"dtype": "float32", "shape": ["B"]}},
    "modules": {},
}
MODEL_TEXT = json.dumps(MODEL)
ACTIONS = ("open", "new", "demo", "manage", "visual", "ai")


class BridgeTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "Welcome.json"
        self.path.write_text(MODEL_TEXT, encoding="utf-8")
        self.actions: list = []
        self.server = create_server(self.path, port=0)
        attach_desktop(self.server, self.actions.append)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=self.server.serve_forever, daemon=True
        )
        self.thread.start()
        self.addCleanup(self._shutdown_server)

    def _shutdown_server(self) -> None:
        try:
            self.server.shutdown()
            self.server.server_close()
        finally:
            self.thread.join(timeout=5)

    def request(self, method, target, body=None, headers=None, raw=None):
        headers = dict(headers or {})
        if raw is not None:
            data = raw
        elif body is not None:
            if isinstance(body, (bytes, bytearray)):
                data = bytes(body)
            else:
                data = json.dumps(body).encode("utf-8")
                headers.setdefault("Content-Type", "application/json")
        else:
            data = None
        conn = HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, target, body=data, headers=headers)
            resp = conn.getresponse()
            payload = resp.read()
            status = resp.status
            acao = resp.getheader("Access-Control-Allow-Origin")
        finally:
            conn.close()
        try:
            parsed = json.loads(payload) if payload else None
        except ValueError:
            parsed = None
        return status, parsed, payload, acao

    def json_headers(self, **extra):
        h = {
            "Content-Type": "application/json",
            "X-VariAI-Request": "1",
            "Origin": f"http://127.0.0.1:{self.port}",
        }
        h.update(extra)
        return h

    def test_homepage_injects_file_menu_and_name(self):
        status, parsed, body, acao = self.request("GET", "/")
        self.assertEqual(status, 200)
        text = body.decode("utf-8")
        self.assertIn("vai-dsk-menu", text)
        self.assertIn("文件", text)
        labels = ("打开模型…", "新建模型…", "体验示例…", "管理窗口", "人工编辑说明", "AI 编辑说明")
        for label in labels:
            self.assertIn(label, text)
        self.assertIn("/api/desktop/action", text)
        self.assertIn("Welcome.json", text)
        self.assertIn("VariAI", text)
        self.assertIn("brand-name", text)
        self.assertIn("</body>", text)

    def test_injection_only_on_homepage_html(self):
        status, parsed, body, acao = self.request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertNotIn(b"vai-dsk-menu", body)
        status, parsed, body, acao = self.request("GET", "/style.css")
        self.assertEqual(status, 200)
        self.assertNotIn(b"vai-dsk-menu", body)
        status, parsed, body, acao = self.request("GET", "/index.html")
        self.assertEqual(status, 200)
        self.assertIn(b"vai-dsk-menu", body)

    def test_model_name_is_escaped_not_injected(self):
        page = b"<html><body></body></html>"
        out = _inject_homepage(page, "<script>x</script>.json")
        self.assertIn(b"&lt;script&gt;x&lt;/script&gt;.json", out)
        self.assertNotIn(b"<script>x</script>", out)
        quote_name = "a" + chr(34) + "b<c>.json"
        out2 = _inject_homepage(page, quote_name)
        self.assertIn(b"&quot;", out2)
        self.assertIn(b"&lt;c&gt;", out2)

    def test_all_six_actions_dispatch_strings(self):
        for action in ACTIONS:
            with self.subTest(action=action):
                self.actions.clear()
                status, payload, body, acao = self.request(
                    "POST", "/api/desktop/action",
                    {"action": action}, self.json_headers(),
                )
                self.assertEqual(status, 200, payload)
                self.assertTrue(payload["ok"])
                self.assertEqual(self.actions, [action])

    def test_action_get_is_not_allowed(self):
        status, payload, body, acao = self.request("GET", "/api/desktop/action")
        self.assertEqual(status, 405)
        self.assertEqual(self.actions, [])

    def test_action_requires_custom_header(self):
        h = self.json_headers()
        del h["X-VariAI-Request"]
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action", {"action": "open"}, h
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["errors"][0]["code"], "forbidden")
        self.assertEqual(self.actions, [])

    def test_action_requires_json_content_type(self):
        h = self.json_headers()
        h["Content-Type"] = "text/plain"
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action", {"action": "open"}, h
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "content-type")
        self.assertEqual(self.actions, [])

    def test_action_rejects_cross_origin_and_cross_site(self):
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action", {"action": "open"},
            self.json_headers(Origin="http://evil.example"),
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["errors"][0]["code"], "forbidden")
        self.assertEqual(self.actions, [])
        h = {
            "Content-Type": "application/json",
            "X-VariAI-Request": "1",
            "Sec-Fetch-Site": "cross-site",
        }
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action", {"action": "open"}, h
        )
        self.assertEqual(status, 403)
        self.assertEqual(self.actions, [])

    def test_action_rejects_path_and_extra_keys(self):
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action",
            {"action": "open", "path": "C:/Users/me/model.json"},
            self.json_headers(),
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.actions, [])

    def test_action_rejects_unknown_or_non_string_action(self):
        for bad in ({"action": "delete"}, {"action": 123}, {"action": None}):
            with self.subTest(bad=bad):
                self.actions.clear()
                status, payload, body, acao = self.request(
                    "POST", "/api/desktop/action", bad, self.json_headers()
                )
                self.assertEqual(status, 400)
                self.assertEqual(self.actions, [])

    def test_action_rejects_non_object_and_bad_json(self):
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action", [1, 2, 3], self.json_headers()
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.actions, [])
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action",
            raw=b"{not json", headers=self.json_headers(),
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.actions, [])

    def test_action_success_sends_no_cors_headers(self):
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action", {"action": "manage"},
            self.json_headers(),
        )
        self.assertEqual(status, 200)
        self.assertIsNone(acao)

    def test_import_dispatches_text_tuple_without_path_or_name(self):
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import",
            raw=MODEL_TEXT.encode("utf-8"), headers=self.json_headers(),
        )
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload.get("queued"), "import")
        self.assertEqual(len(self.actions), 1)
        item = self.actions[0]
        self.assertIsInstance(item, tuple)
        self.assertEqual(item, ("import", MODEL_TEXT))
        self.assertEqual(len(item), 2)

    def test_import_requires_present_same_origin(self):
        h = {"Content-Type": "application/json", "X-VariAI-Request": "1"}
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import",
            raw=MODEL_TEXT.encode("utf-8"), headers=h,
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["errors"][0]["code"], "forbidden")
        self.assertEqual(self.actions, [])
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import", raw=MODEL_TEXT.encode("utf-8"),
            headers=self.json_headers(Origin="http://evil.example"),
        )
        self.assertEqual(status, 403)
        self.assertEqual(self.actions, [])

    def test_import_requires_custom_header_and_json(self):
        h = self.json_headers()
        del h["X-VariAI-Request"]
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import",
            raw=MODEL_TEXT.encode("utf-8"), headers=h,
        )
        self.assertEqual(status, 403)
        self.assertEqual(self.actions, [])
        h2 = self.json_headers()
        h2["Content-Type"] = "text/plain"
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import",
            raw=MODEL_TEXT.encode("utf-8"), headers=h2,
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "content-type")
        self.assertEqual(self.actions, [])

    def test_import_rejects_path_filename_wrapper_and_multipart(self):
        bad = json.dumps({"path": "C:/Users/me/model.json", "version": 2,
                          "variables": {}, "modules": {}}).encode("utf-8")
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import", raw=bad, headers=self.json_headers()
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.actions, [])
        bad2 = json.dumps({"filename": "a.json", "content": MODEL}).encode("utf-8")
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import", raw=bad2, headers=self.json_headers()
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.actions, [])
        h = self.json_headers()
        h["Content-Type"] = "multipart/form-data; boundary=----x"
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import", raw=b"------xbody", headers=h
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "content-type")
        self.assertEqual(self.actions, [])

    def test_import_rejects_empty_non_object_bad_json_and_encoding(self):
        cases = [
            (b"{}", "empty object"),
            (b"null", "null"),
            (b"[1,2]", "array"),
            (b"", "empty body"),
            (b"{not json", "bad json"),
            (bytes([255, 254]) + MODEL_TEXT.encode("utf-8"), "non utf8"),
        ]
        for raw, label in cases:
            with self.subTest(label=label):
                self.actions.clear()
                status, payload, body, acao = self.request(
                    "POST", "/api/desktop/import", raw=raw,
                    headers=self.json_headers(),
                )
                self.assertEqual(status, 400, label)
                self.assertEqual(self.actions, [], label)

    def test_import_oversize_is_413_before_reading_and_stays_healthy(self):
        host = f"127.0.0.1:{self.port}"
        crlf = chr(13) + chr(10)
        request_lines = [
            "POST /api/desktop/import HTTP/1.1",
            f"Host: {host}",
            f"Origin: http://127.0.0.1:{self.port}",
            "Content-Type: application/json",
            "X-VariAI-Request: 1",
            "Content-Length: 9000000",
            "",
            "",
        ]
        raw_request = crlf.join(request_lines).encode("ascii")
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as raw:
            raw.sendall(raw_request)
            chunks = []
            while True:
                try:
                    chunk = raw.recv(65536)
                except ConnectionResetError:
                    break
                if not chunk:
                    break
                chunks.append(chunk)
        response = b"".join(chunks)
        status_line = response.split(crlf.encode("ascii"), 1)[0]
        self.assertIn(b" 413 ", status_line)
        self.assertIn(b"too-large", response)
        self.assertEqual(self.actions, [])
        status, payload, body, acao = self.request("GET", "/api/model")
        self.assertEqual(status, 200)

    def test_import_does_not_mutate_current_model(self):
        status, before, body, acao = self.request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertEqual(before["shapes"]["x"], ["B"])
        other = json.dumps({
            "version": 2,
            "variables": {"y": {"dtype": "float32", "shape": ["N"]}},
            "modules": {},
        })
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/import", raw=other.encode("utf-8"),
            headers=self.json_headers(),
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.actions, [("import", other)])
        status, after, body, acao = self.request("GET", "/api/model")
        self.assertEqual(after["shapes"]["x"], ["B"])
        self.assertNotIn("y", after["shapes"])
        self.assertEqual(self.path.read_text(encoding="utf-8"), MODEL_TEXT)

    def test_import_get_is_not_allowed(self):
        status, payload, body, acao = self.request("GET", "/api/desktop/import")
        self.assertEqual(status, 405)
        self.assertEqual(self.actions, [])

    def test_attach_is_instance_level_and_idempotent(self):
        cls = self.server.RequestHandlerClass
        self.assertTrue(issubclass(cls, _Handler))
        self.assertIsNot(cls, _Handler)
        self.assertFalse(hasattr(_Handler, "_handle_desktop_action"))
        self.assertFalse(hasattr(_Handler, "_handle_desktop_import"))
        new_actions = []
        attach_desktop(self.server, new_actions.append)
        self.assertIs(self.server.RequestHandlerClass, cls)
        status, payload, body, acao = self.request(
            "POST", "/api/desktop/action", {"action": "open"},
            self.json_headers(),
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.actions, [])
        self.assertEqual(new_actions, ["open"])

    def test_original_api_and_static_routes_still_work(self):
        status, payload, body, acao = self.request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["shapes"]["x"], ["B"])
        status, payload, body, acao = self.request("GET", "/style.css")
        self.assertEqual(status, 200)
        self.assertIn(b"VariAI", body)


if __name__ == "__main__":
    unittest.main()
