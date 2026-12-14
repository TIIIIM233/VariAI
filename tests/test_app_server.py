"""The app serves the whole model and the static shell on a loopback port."""

from __future__ import annotations

import importlib
import json
import sys
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path

from vari_ai.app.__main__ import import_modules
from vari_ai.app.server import create_server
from vari_ai.module import registered


class ServerTestCase(unittest.TestCase):
    model = {
        "version": 2,
        "variables": {"x": {"dtype": "float32", "shape": ["B"]}},
        "modules": {},
    }

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "model.json"
        self.path.write_text(json.dumps(self.model), encoding="utf-8")
        self.server = create_server(self.path, port=0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.conn = HTTPConnection(
            "127.0.0.1", self.server.server_address[1], timeout=5
        )

    def tearDown(self) -> None:
        self.conn.close()
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def get(self, path: str) -> tuple[int, bytes, str]:
        self.conn.request("GET", path)
        response = self.conn.getresponse()
        return (
            response.status,
            response.read(),
            response.getheader("Content-Type", ""),
        )


class ServerShellTests(ServerTestCase):
    def test_serves_model_shapes_and_index(self) -> None:
        status, body, _ = self.get("/api/model")
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertEqual(payload["shapes"]["x"], ["B"])
        self.assertEqual(payload["doc"]["variables"]["x"]["shape"], ["B"])
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["errors"], [])
        status, body, ctype = self.get("/")
        self.assertEqual(status, 200)
        self.assertIn(b"VariAI", body)
        self.assertIn("text/html", ctype)

    def test_binds_loopback_and_rejects_traversal(self) -> None:
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        self.assertEqual(self.get("/../README.md")[0], 404)
        self.assertEqual(self.get("/static/")[0], 404)

    def test_serves_static_files_by_extension(self) -> None:
        status, body, ctype = self.get("/style.css")
        self.assertEqual(status, 200)
        self.assertIn("text/css", ctype)
        status, body, ctype = self.get("/missing.mjs")
        self.assertEqual(status, 404)


class ImportTests(unittest.TestCase):
    def test_import_modules_makes_custom_ops_available(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "web_probe.py").write_text(
                "from vari_ai.module import Module\n"
                "class WebProbe(Module):\n"
                "    def infer(self): pass\n",
                encoding="utf-8",
            )
            sys.path.insert(0, tmp)
            try:
                importlib.invalidate_caches()
                import_modules(["web_probe"])
                self.assertIn("WebProbe", registered())
            finally:
                sys.path.remove(tmp)
