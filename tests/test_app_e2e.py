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
        self,
        method: str,
        target: str,
        payload: Any = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, bytes]:
        assert self.conn is not None
        body = None
        merged: dict[str, str] = dict(headers or {})
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
            merged.setdefault("Content-Type", "application/json")
        self.conn.request(method, target, body, merged)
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

    def _ops_headers(self) -> dict[str, str]:
        return {"Content-Type": "application/json", "X-VariAI-Request": "1"}

    def test_register_shape_op_add_node_wire_save_and_reload(self) -> None:
        self._start()
        model_before = self.path.read_bytes()
        ops_file = self.path.with_name(self.path.name + ".ops.json")
        source = "def ShapeRowSumE2E(x):\n    return x[:-1]\n"

        # Preview alone writes nothing and does not register the op.
        status, body = self._request(
            "POST", "/api/ops/preview",
            {"source": source, "inputs": ["B, N"]}, self._ops_headers(),
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            json.loads(body),
            {
                "ok": True,
                "name": "ShapeRowSumE2E",
                "params": ["x"],
                "output": ["B"],
            },
        )
        self.assertFalse(ops_file.exists())
        self.assertEqual(self.path.read_bytes(), model_before)

        # Register: the ops file appears, the model file is untouched.
        status, body = self._request(
            "POST", "/api/ops", {"source": source}, self._ops_headers()
        )
        self.assertEqual(status, 200)
        registered_payload = json.loads(body)
        self.assertTrue(registered_payload["ok"])
        self.assertEqual(registered_payload["op"], "ShapeRowSumE2E")
        self.assertIn(
            "ShapeRowSumE2E",
            [entry["op"] for entry in registered_payload["ops"]],
        )
        self.assertTrue(ops_file.exists())
        self.assertEqual(self.path.read_bytes(), model_before)

        # Build a node through the ordinary model API and wire it into the graph.
        doc = self._get_model()["doc"]
        doc["variables"]["row"] = {"dtype": "float32"}
        doc["modules"]["row"] = {
            "op": "ShapeRowSumE2E",
            "inputs": ["x"],
            "outputs": ["row"],
        }
        status, body = self._request("PUT", "/api/model", doc)
        self.assertEqual(status, 200)
        edited = json.loads(body)
        self.assertEqual(edited["shapes"]["row"], ["B"])
        self._save()

        saved_text = self.path.read_text(encoding="utf-8")
        self.assertIn("ShapeRowSumE2E", saved_text)
        # Python source lives only in the sidecar file, never in the model.
        self.assertNotIn("return x", saved_text)
        self.assertNotIn("def ShapeRowSumE2E", saved_text)

        # Restart: ops load before the model, so the node infers on reload.
        self._stop_current()
        self._start()
        reloaded = self._get_model()
        self.assertEqual(reloaded["shapes"]["row"], ["B"])
        self.assertEqual(
            reloaded["doc"]["modules"]["row"]["op"], "ShapeRowSumE2E"
        )
        status, ops_body = self._request("GET", "/api/ops")
        self.assertIn(
            "ShapeRowSumE2E",
            [entry["op"] for entry in json.loads(ops_body)["ops"]],
        )

        # Duplicate and invalid definitions are refused without touching files.
        ops_before = ops_file.read_bytes()
        model_before = self.path.read_bytes()
        status, body = self._request(
            "POST", "/api/ops", {"source": source}, self._ops_headers()
        )
        self.assertEqual(status, 409)
        self.assertEqual(
            json.loads(body)["errors"][0]["code"], "op-exists"
        )
        status, body = self._request(
            "POST", "/api/ops",
            {"source": "def ShapeBadE2E(x):\n    return x[0] + 1\n"},
            self._ops_headers(),
        )
        self.assertEqual(status, 400)
        error = json.loads(body)["errors"][0]
        self.assertEqual(error["code"], "shape")
        self.assertEqual(error["path"], "第 2 行第 12 列")
        self.assertEqual(ops_file.read_bytes(), ops_before)
        self.assertEqual(self.path.read_bytes(), model_before)
        self.assertEqual(self._get_model()["shapes"]["row"], ["B"])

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
