"""The app serves the whole model and the static shell on a loopback port."""

from __future__ import annotations

import contextlib
import importlib
import io
import json
import sys
import tempfile
import threading
import unittest
from dataclasses import dataclass, field
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

from vari_ai.app.__main__ import import_modules, main
from vari_ai.app.server import AppState, LoopbackOnlyError, create_server
from vari_ai.errors import DocumentError
from vari_ai.module import Module, registered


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


class LoopbackTests(unittest.TestCase):
    """R2: the app has no authentication, so it must never leave loopback."""

    def test_rejects_non_loopback_hosts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            for host in ("0.0.0.0", "::", "192.168.1.10", "example.com", ""):
                with self.subTest(host=host):
                    with self.assertRaises(LoopbackOnlyError):
                        create_server(path, host=host)

    def test_accepts_loopback_hosts_without_touching_the_model(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            # Binding an unused 127/8 address makes http.server resolve a
            # reverse DNS name; stub it so the test measures acceptance.
            with mock.patch("socket.getfqdn", return_value="localhost"):
                for host in ("127.0.0.1", "127.5.4.3", "localhost", "::1"):
                    with self.subTest(host=host):
                        server = create_server(path, host=host, port=0)
                        try:
                            if host == "localhost":
                                bound = server.server_address[0]
                                self.assertIn(bound, ("127.0.0.1", "::1"))
                            else:
                                self.assertEqual(
                                    server.server_address[0], host
                                )
                        finally:
                            server.server_close()
            self.assertFalse(path.exists())


class MissingModelTests(unittest.TestCase):
    def test_missing_model_starts_empty_and_creates_no_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "new.json"
            server = create_server(path, port=0)
            thread = threading.Thread(
                target=server.serve_forever, daemon=True
            )
            thread.start()
            conn = HTTPConnection(
                "127.0.0.1", server.server_address[1], timeout=5
            )
            try:
                conn.request("GET", "/api/model")
                response = conn.getresponse()
                status = response.status
                payload = json.loads(response.read())
            finally:
                conn.close()
                server.shutdown()
                server.server_close()
            self.assertEqual(status, 200)
            self.assertEqual(
                payload["doc"],
                {"version": 2, "variables": {}, "modules": {}},
            )
            self.assertEqual(payload["shapes"], {})
            self.assertFalse(path.exists())


class UnreadableModelTests(unittest.TestCase):
    """A read failure is a located document error, never a traceback."""

    def test_non_utf8_model_is_a_document_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            path.write_bytes(b'{"version": 2, "variables": {}, "modules": {}}\xff')
            with self.assertRaises(DocumentError) as raised:
                AppState(path)
            issue = raised.exception.issues[0]
            self.assertEqual(issue["path"], str(path))
            self.assertEqual(issue["code"], "encoding")

    def test_directory_model_is_a_located_document_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(DocumentError) as raised:
                AppState(Path(tmp))
            issue = raised.exception.issues[0]
            self.assertEqual(issue["path"], tmp)
            self.assertEqual(issue["code"], "io")


class MainTests(unittest.TestCase):
    """The CLI maps every startup failure to an exit code and a message."""

    def test_main_exits_two_on_non_loopback_host(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                self.assertEqual(main([str(path), "--host", "0.0.0.0"]), 2)
            self.assertIn("回环", stderr.getvalue())
            self.assertFalse(path.exists())

    def test_main_exits_two_on_non_utf8_model(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            path.write_bytes(b"\xff")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                self.assertEqual(main([str(path), "--port", "0"]), 2)
            self.assertIn(str(path), stderr.getvalue())

    def test_main_exits_two_on_broken_document(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            path.write_text("{", encoding="utf-8")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                self.assertEqual(main([str(path), "--port", "0"]), 2)
            self.assertIn("<document>", stderr.getvalue())


@dataclass
class CatalogProbe(Module):
    """A custom op whose fields the catalog must advertise."""

    kernel: int = 3
    tags: list[str] = field(default_factory=list)

    def infer(self) -> None:
        pass


@dataclass
class CatalogDefaultsProbe(Module):
    """A custom op whose declared defaults must degrade to JSON-safe values."""

    location: Path = Path("model.json")
    tags: list[str] = field(default_factory=list)

    def infer(self) -> None:
        pass


class CatalogTests(ServerTestCase):
    def test_ops_include_builtins_and_custom_fields(self) -> None:
        status, body, _ = self.get("/api/ops")
        self.assertEqual(status, 200)
        ops = {item["op"]: item for item in json.loads(body)["ops"]}
        self.assertIn("add", ops)
        self.assertEqual(ops["add"]["fields"], [])
        axis = ops["concat"]["fields"][0]
        self.assertEqual(
            (axis["name"], axis["type"], axis["nullable"]),
            ("axis", "int", True),
        )
        probe = {f["name"]: f for f in ops["CatalogProbe"]["fields"]}
        self.assertEqual(
            (probe["kernel"]["type"], probe["kernel"]["default"]), ("int", 3)
        )
        self.assertEqual(probe["tags"]["type"], "json")

    def test_unserialisable_default_degrades_to_null(self) -> None:
        status, body, _ = self.get("/api/ops")
        self.assertEqual(status, 200)
        ops = {item["op"]: item for item in json.loads(body)["ops"]}
        fields = {
            item["name"]: item for item in ops["CatalogDefaultsProbe"]["fields"]
        }
        # A `Path` default cannot be sent as JSON; the whole catalog still
        # arrives and only that value degrades, staying optional.
        self.assertEqual(fields["location"]["default"], None)
        self.assertFalse(fields["location"]["required"])
        # A factory is never called, so the value is unknown: null/optional.
        self.assertEqual(fields["tags"]["default"], None)
        self.assertFalse(fields["tags"]["required"])

    def test_ops_are_sorted_by_name(self) -> None:
        status, body, _ = self.get("/api/ops")
        self.assertEqual(status, 200)
        names = [item["op"] for item in json.loads(body)["ops"]]
        self.assertEqual(names, sorted(names))


class CatalogFailureTests(ServerTestCase):
    def test_catalog_failure_is_a_json_500_and_still_serves(self) -> None:
        with mock.patch(
            "vari_ai.app.server.catalog", side_effect=RuntimeError("boom")
        ):
            status, body, ctype = self.get("/api/ops")
        self.assertEqual(status, 500)
        self.assertIn("application/json", ctype)
        payload = json.loads(body)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["errors"])
        # The handler thread survived the failure and keeps serving.
        self.assertEqual(self.get("/api/model")[0], 200)
