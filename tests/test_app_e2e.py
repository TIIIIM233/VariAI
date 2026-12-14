"""End-to-end: a real loopback server edits, saves, and reloads a real file.

The other app tests call handlers and helpers directly.  These tests only
speak HTTP over a real socket to a server bound on an ephemeral loopback port,
and they start a second server from the saved file to prove that a restart
reloads exactly what was written.  No browser and no external dependency is
involved: the whole journey is `urllib`/`http.client` plus the stdlib server.
"""

from __future__ import annotations

import json
import shutil
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from typing import Any

from vari_ai.app.server import create_server

EXAMPLE = Path(__file__).parent.parent / "examples" / "model.json"


class EndToEndTests(unittest.TestCase):
    """Each test owns a temporary copy of the example and a real server."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "model.json"
        shutil.copy(EXAMPLE, self.path)
        self.servers: list[Any] = []
        self.threads: list[threading.Thread] = []
        self.conn: HTTPConnection | None = None
        self.addCleanup(self._stop_all)

    def _stop_all(self) -> None:
        if self.conn is not None:
            self.conn.close()
            self.conn = None
        while self.servers:
            self._stop_current()
        self.tmp.cleanup()

    def _start(self) -> None:
        """Bind a fresh server on a free loopback port and open the client."""
        server = create_server(self.path, port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.servers.append(server)
        self.threads.append(thread)
        host, port = server.server_address[0], server.server_address[1]
        self.assertEqual(host, "127.0.0.1")
        self.assertNotEqual(port, 0, "ephemeral port was not resolved")
        self.conn = HTTPConnection(host, port, timeout=5)

    def _stop_current(self) -> None:
        """Stop the newest server and prove both its socket and thread are gone."""
        if self.conn is not None:
            self.conn.close()
            self.conn = None
        server = self.servers.pop()
        thread = self.threads.pop()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        self.assertFalse(thread.is_alive(), "server thread did not stop")

    def _request(
        self, method: str, target: str, payload: Any = None
    ) -> tuple[int, bytes]:
        assert self.conn is not None
        body = None
        headers: dict[str, str] = {}
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        self.conn.request(method, target, body, headers)
        response = self.conn.getresponse()
        return response.status, response.read()

    def _get_model(self) -> dict[str, Any]:
        status, body = self._request("GET", "/api/model")
        self.assertEqual(status, 200)
        return json.loads(body)

    def _save(self) -> None:
        status, body = self._request("POST", "/api/model/save")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])

    def test_edit_save_and_reload_example_model(self) -> None:
        self._start()

        # The same server also serves the page a browser opens.
        status, page = self._request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("VariAI", page.decode("utf-8"))

        before = self.path.read_text(encoding="utf-8")
        original = self._get_model()
        self.assertTrue(original["ok"])
        self.assertEqual(original["errors"], [])
        self.assertEqual(original["doc"]["version"], 2)
        self.assertEqual(original["shapes"]["y"], ["B", "2 * N"])

        doc = original["doc"]
        doc["variables"]["extra"] = {"dtype": "float32", "shape": ["B"]}
        status, body = self._request("PUT", "/api/model", doc)
        self.assertEqual(status, 200)
        edited = json.loads(body)
        self.assertTrue(edited["ok"])
        self.assertEqual(edited["errors"], [])
        self.assertEqual(
            edited["doc"]["variables"]["extra"],
            {"dtype": "float32", "shape": ["B"]},
        )
        self.assertEqual(edited["shapes"]["extra"], ["B"])
        # PUT changes memory only: the file stays byte-identical until save.
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

        # A second GET sees the accepted edit, not the stale file.
        self.assertEqual(
            self._get_model()["doc"]["variables"]["extra"],
            {"dtype": "float32", "shape": ["B"]},
        )

        # The explicit save writes the canonical document to the same path.
        self._save()
        saved = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(saved["version"], 2)
        self.assertEqual(saved["variables"]["extra"]["shape"], ["B"])

        # Reload after a restart: a brand-new server reads the saved file.
        self._stop_current()
        self._start()
        reloaded = self._get_model()
        self.assertEqual(reloaded["doc"], saved)
        self.assertEqual(reloaded["shapes"]["extra"], ["B"])
        self.assertEqual(reloaded["shapes"]["y"], ["B", "2 * N"])

    def test_rejected_edit_keeps_memory_and_file(self) -> None:
        self._start()
        before = self.path.read_bytes()
        doc = self._get_model()["doc"]

        broken = json.loads(json.dumps(doc))
        broken["modules"]["scale"]["op"] = "no-such-op"
        status, body = self._request("PUT", "/api/model", broken)
        self.assertEqual(status, 400)
        rejected = json.loads(body)
        self.assertFalse(rejected["ok"])
        self.assertEqual(rejected["errors"][0]["path"], "modules.scale")
        self.assertEqual(rejected["errors"][0]["code"], "unknown-op")

        # The rejected document never replaced the accepted one or the file.
        self.assertEqual(self._get_model()["doc"], doc)
        self.assertEqual(self.path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
