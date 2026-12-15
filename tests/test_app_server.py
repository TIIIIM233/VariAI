"""The app serves the whole model and the static shell on a loopback port."""

from __future__ import annotations

import contextlib
import importlib
import io
import json
import socket
import sys
import tempfile
import threading
import unittest
from dataclasses import dataclass, field
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

from vari_ai.app.__main__ import _url, import_modules, main
from vari_ai.app.catalog import catalog
from vari_ai.app.op_store import load_ops, ops_path, preview_op, register_op
from vari_ai.app.server import AppState, LoopbackOnlyError, create_server
from vari_ai.errors import DocumentError
from vari_ai.module import Module, registered
from vari_ai.shape_ops import ShapeOpError, installed_shape_ops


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
        status, body, ctype = self.get("/subgraph.mjs")
        self.assertEqual(status, 200)
        self.assertIn("javascript", ctype)
        status, body, ctype = self.get("/missing.mjs")
        self.assertEqual(status, 404)


class ConnectionCloseTests(ServerTestCase):
    """R5: a single-threaded server must not hold idle keep-alive sockets.

    Browsers open several connections for module imports and parallel API
    calls; a keep-alive socket left open after the response would block the
    one request thread and stall the page.
    """

    def test_every_response_asks_the_client_to_close(self) -> None:
        requests = (
            ("GET", "/", None, {}),
            ("GET", "/api/model", None, {}),
            ("GET", "/api/ops", None, {}),
            ("GET", "/missing.mjs", None, {}),
            ("PUT", "/api/model", b"not json", {"Content-Type": "application/json"}),
            ("POST", "/api/model/save", b"", {}),
            ("DELETE", "/", None, {}),
        )
        for method, path, body, headers in requests:
            with self.subTest(method=method, path=path):
                self.conn.request(method, path, body, headers)
                response = self.conn.getresponse()
                response.read()
                self.assertEqual(response.getheader("Connection"), "close")

    def test_server_closes_its_own_end_of_the_connection(self) -> None:
        """The R5 contract is the socket, not just the response header."""
        host = self.server.server_address[0]
        port = self.server.server_address[1]
        with socket.create_connection((host, port), timeout=5) as raw:
            raw.sendall(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
            chunks = []
            while True:
                chunk = raw.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
        response = b"".join(chunks)
        self.assertIn(b"200", response.split(b"\r\n", 1)[0])
        self.assertIn(b"VariAI", response)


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


    def test_loopback_hosts_can_serve_requests(self) -> None:
        """Every accepted loopback bind host can actually serve a request."""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            path.write_text(
                json.dumps({"version": 2, "variables": {}, "modules": {}}),
                encoding="utf-8",
            )
            with mock.patch("socket.getfqdn", return_value="localhost"):
                for host in ("127.0.0.1", "127.5.4.3", "localhost", "::1"):
                    with self.subTest(host=host):
                        server = create_server(path, host=host, port=0)
                        thread = threading.Thread(
                            target=server.serve_forever, daemon=True
                        )
                        thread.start()
                        try:
                            conn = HTTPConnection(
                                host, server.server_address[1], timeout=5
                            )
                            conn.request("GET", "/api/ops")
                            response = conn.getresponse()
                            status = response.status
                            payload = json.loads(response.read())
                            conn.close()
                        finally:
                            server.shutdown()
                            server.server_close()
                            thread.join(timeout=5)
                        self.assertEqual(status, 200)
                        self.assertTrue(payload["ops"])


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


class ScopeShapeTests(unittest.TestCase):
    """The envelope carries per-scope shape tables (nearest declaration wins).

    The root table stays compatible with ``shapes``; each subgraph gets a table
    keyed by its path, so a private variable that shadows an outer name reports
    its own shape and an inferred private shape is visible inside the scope.
    """

    model = {
        "version": 2,
        "variables": {"x": {"dtype": "float32", "shape": ["B", "N"]}},
        "modules": {
            "block": {
                "variables": {
                    "x": {"dtype": "int32", "shape": [4]},
                    "a": {"dtype": "int32", "shape": [2, 3]},
                    "inner": {"dtype": "int32"},
                },
                "modules": {
                    "copy": {
                        "op": "add",
                        "inputs": ["a", "a"],
                        "outputs": ["inner"],
                    },
                    "deep": {
                        "variables": {"x": {"dtype": "int32", "shape": [2]}},
                        "modules": {},
                    },
                },
            },
        },
    }

    def payload(self) -> dict:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            path.write_text(json.dumps(self.model), encoding="utf-8")
            return AppState(path).payload()

    def test_root_table_stays_compatible_with_shapes(self) -> None:
        payload = self.payload()
        self.assertEqual(
            payload["shapes"],
            {"x": ["B", "N"], "a": [2, 3], "inner": [2, 3]},
        )
        self.assertEqual(payload["scope_shapes"][""], payload["shapes"])

    def test_nested_scopes_report_their_own_visible_shapes(self) -> None:
        scopes = self.payload()["scope_shapes"]
        self.assertEqual(set(scopes), {"", "block", "block/deep"})
        # Pinned shadow declaration and inferred private shape, no root leak.
        self.assertEqual(scopes["block"]["x"], [4])
        self.assertEqual(scopes["block"]["inner"], [2, 3])
        self.assertNotEqual(scopes["block"]["x"], scopes[""]["x"])
        # A deeper shadow wins again; the inherited private shape stays visible.
        self.assertEqual(scopes["block/deep"]["x"], [2])
        self.assertEqual(scopes["block/deep"]["inner"], [2, 3])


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

    def test_ipv6_hosts_are_bracketed_in_the_printed_url(self) -> None:
        self.assertEqual(_url("::1", 8000), "http://[::1]:8000/")
        self.assertEqual(_url("127.0.0.1", 8000), "http://127.0.0.1:8000/")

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


class ModelMutationTests(ServerTestCase):
    """R1: PUT validates the whole document and never writes the file."""

    def put(self, payload: object) -> tuple[int, dict]:
        body = json.dumps(payload).encode()
        self.conn.request(
            "PUT", "/api/model", body, {"Content-Type": "application/json"}
        )
        response = self.conn.getresponse()
        return response.status, json.loads(response.read())

    def test_put_updates_memory_but_not_disk(self) -> None:
        original = self.path.read_text(encoding="utf-8")
        payload = dict(self.model)
        payload["variables"] = {
            "x": {"dtype": "float32", "shape": ["B"]},
            "y": {"dtype": "float32", "shape": ["B"]},
        }
        status, body = self.put(payload)
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["errors"], [])
        self.assertIn("y", body["doc"]["variables"])
        self.assertEqual(body["shapes"]["y"], ["B"])
        self.assertEqual(self.path.read_text(encoding="utf-8"), original)

    def test_invalid_put_is_located_and_atomic(self) -> None:
        original = self.path.read_text(encoding="utf-8")
        payload = {
            "version": 2,
            "variables": {},
            "modules": {"m": {"op": "nope", "inputs": [], "outputs": []}},
        }
        status, body = self.put(payload)
        self.assertEqual(status, 400)
        self.assertFalse(body["ok"])
        self.assertEqual(body["errors"][0]["path"], "modules.m")
        status, current, _ = self.get("/api/model")
        self.assertEqual(
            json.loads(current)["doc"]["variables"], self.model["variables"]
        )
        self.assertEqual(self.path.read_text(encoding="utf-8"), original)

    def test_put_rejects_non_json_content_type_without_desync(self) -> None:
        body = json.dumps(self.model).encode()
        self.conn.request(
            "PUT", "/api/model", body, {"Content-Type": "text/plain"}
        )
        response = self.conn.getresponse()
        status = response.status
        payload = json.loads(response.read())
        self.assertEqual(status, 400)
        self.assertFalse(payload["ok"])
        # The request body was still consumed, so the connection stays usable.
        self.assertEqual(self.get("/api/model")[0], 200)

    def test_save_writes_canonical_document(self) -> None:
        self.conn.request("POST", "/api/model/save")
        response = self.conn.getresponse()
        self.assertEqual(response.status, 200)
        saved = self.path.read_text(encoding="utf-8")
        self.assertEqual(json.loads(saved)["version"], 2)
        # setUp wrote compact JSON; save re-emits the canonical indented form.
        self.assertIn('\n  "variables":', saved)

    def test_save_failure_is_a_json_500(self) -> None:
        with mock.patch.object(
            self.server.state, "save", side_effect=OSError("boom")
        ):
            self.conn.request("POST", "/api/model/save")
            response = self.conn.getresponse()
            status = response.status
            payload = json.loads(response.read())
        self.assertEqual(status, 500)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["errors"])

    def test_real_save_failure_keeps_file_and_removes_temp(self) -> None:
        """Exercise the real atomic-save path, not a wholesale save mock.

        Failing the final rename proves the temp file was written, that it
        is cleaned up, and that the original document survives a 500.
        """
        original = self.path.read_bytes()
        temporary = self.path.with_suffix(self.path.suffix + ".tmp")
        with mock.patch(
            "pathlib.Path.replace", side_effect=OSError("boom")
        ):
            self.conn.request("POST", "/api/model/save")
            response = self.conn.getresponse()
            status = response.status
            payload = json.loads(response.read())
        self.assertEqual(status, 500)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errors"][0]["path"], str(self.path))
        self.assertEqual(payload["errors"][0]["code"], "io")
        self.assertEqual(self.path.read_bytes(), original)
        self.assertFalse(temporary.exists())


class SaveMissingModelTests(unittest.TestCase):
    """A missing file starts empty, and an explicit save creates it.

    Kept out of ``MissingModelTests``: a second class of that name would
    shadow the first, silently dropping its no-file-on-GET coverage.
    """

    def test_missing_file_starts_empty_and_save_creates_it(self) -> None:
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
                self.assertEqual(
                    json.loads(response.read())["doc"]["variables"], {}
                )
                conn.request("POST", "/api/model/save")
                self.assertEqual(conn.getresponse().status, 200)
                self.assertTrue(path.exists())
            finally:
                conn.close()
                server.shutdown()
                server.server_close()


# --- restricted Python shape ops: storage, HTTP, security, startup ----------


def _shape_source(name: str, body: str = "x[:-1]") -> str:
    return f"def {name}(x):\n    return {body}\n"


def _ops_document(*entries: tuple[str, str]) -> str:
    return json.dumps(
        {
            "version": 1,
            "ops": [{"name": name, "source": source} for name, source in entries],
        },
        ensure_ascii=False,
    )


class ShapeOpStoreTests(unittest.TestCase):
    """op_store: model-side ops file, prevalidated load, atomic register."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "model.json"
        self.path.write_text("{}", encoding="utf-8")

    def test_ops_path_sits_beside_the_model(self) -> None:
        self.assertEqual(ops_path(self.path), self.dir / "model.json.ops.json")
        self.assertEqual(
            ops_path(Path("examples/model.json")),
            Path("examples/model.json.ops.json"),
        )

    def test_missing_ops_file_loads_empty_and_creates_nothing(self) -> None:
        self.assertEqual(load_ops(self.path), {})
        self.assertFalse(ops_path(self.path).exists())

    def test_load_prevalidates_every_entry_before_installing_any(self) -> None:
        ops_file = ops_path(self.path)
        ops_file.write_text(
            _ops_document(
                ("ShapeLoadValid", _shape_source("ShapeLoadValid")),
                ("ShapeLoadBroken", _shape_source("ShapeLoadBroken", "x[0] + 1")),
            ),
            encoding="utf-8",
        )
        with self.assertRaises(DocumentError) as raised:
            load_ops(self.path)
        issues = raised.exception.issues
        self.assertEqual(len(issues), 1)
        self.assertIn(str(ops_file), issues[0]["path"])
        self.assertTrue(issues[0]["path"].endswith(":2:12"), issues[0]["path"])
        self.assertEqual(issues[0]["code"], "shape")
        # All-or-nothing: the valid first entry was never registered.
        self.assertNotIn("ShapeLoadValid", registered())
        self.assertNotIn("ShapeLoadValid", installed_shape_ops())

    def test_load_rejects_malformed_files_with_located_errors(self) -> None:
        ops_file = ops_path(self.path)
        ops_file.write_text("{", encoding="utf-8")
        with self.assertRaises(DocumentError) as raised:
            load_ops(self.path)
        issue = raised.exception.issues[0]
        self.assertEqual(issue["code"], "json")
        self.assertTrue(issue["path"].startswith(str(ops_file) + ":"))

        ops_file.write_text(json.dumps({"version": 2, "ops": []}), encoding="utf-8")
        with self.assertRaises(DocumentError) as raised:
            load_ops(self.path)
        self.assertEqual(raised.exception.issues[0]["code"], "version")
        self.assertIn(str(ops_file), raised.exception.issues[0]["path"])

        ops_file.write_text(
            json.dumps({"version": 1, "ops": [{"name": "OnlyName"}]}),
            encoding="utf-8",
        )
        with self.assertRaises(DocumentError):
            load_ops(self.path)

        ops_file.write_text(
            _ops_document(("WrongName", _shape_source("OtherName"))),
            encoding="utf-8",
        )
        with self.assertRaises(DocumentError) as raised:
            load_ops(self.path)
        issue = raised.exception.issues[0]
        self.assertEqual(issue["code"], "name")
        self.assertIn(str(ops_file), issue["path"])

    def test_load_rejects_duplicates_and_registered_name_conflicts(self) -> None:
        ops_file = ops_path(self.path)
        ops_file.write_text(
            _ops_document(
                ("ShapeLoadDup", _shape_source("ShapeLoadDup")),
                ("ShapeLoadDup", _shape_source("ShapeLoadDup", "x")),
            ),
            encoding="utf-8",
        )
        with self.assertRaises(DocumentError) as raised:
            load_ops(self.path)
        self.assertEqual(raised.exception.issues[0]["code"], "op-exists")
        self.assertNotIn("ShapeLoadDup", installed_shape_ops())

        # Builtin names and --import modules are both protected.
        for name in ("add", "CatalogProbe"):
            with self.subTest(name=name):
                ops_file.write_text(
                    _ops_document((name, _shape_source(name))), encoding="utf-8"
                )
                with self.assertRaises(DocumentError) as raised:
                    load_ops(self.path)
                issue = raised.exception.issues[0]
                self.assertEqual(issue["code"], "op-exists")
                self.assertIn(str(ops_file), issue["path"])
                self.assertIn(":1:1", issue["path"])

    def test_load_is_idempotent_for_same_source_and_conflicts_on_other_source(self) -> None:
        first = self.dir / "a.json"
        second = self.dir / "b.json"
        third = self.dir / "c.json"
        source = _shape_source("ShapeReloadSame")
        other = _shape_source("ShapeReloadSame", "x")
        ops_path(first).write_text(
            _ops_document(("ShapeReloadSame", source)), encoding="utf-8"
        )
        ops_path(second).write_text(
            _ops_document(("ShapeReloadSame", source)), encoding="utf-8"
        )
        ops_path(third).write_text(
            _ops_document(("ShapeReloadSame", other)), encoding="utf-8"
        )
        loaded_first = load_ops(first)
        cls = registered()["ShapeReloadSame"]
        loaded_second = load_ops(second)
        self.assertIs(registered()["ShapeReloadSame"], cls)
        self.assertEqual(loaded_first["ShapeReloadSame"].source, source)
        self.assertEqual(loaded_second["ShapeReloadSame"].source, source)
        with self.assertRaises(DocumentError) as raised:
            load_ops(third)
        self.assertEqual(raised.exception.issues[0]["code"], "op-exists")
        self.assertIs(registered()["ShapeReloadSame"], cls)

    def test_register_writes_sorted_canonical_file_without_touching_model(self) -> None:
        model_before = self.path.read_bytes()
        ops_file = ops_path(self.path)
        existing: dict = {}
        zeta = register_op(ops_file, existing, _shape_source("ShapeZeta", "x"))
        self.assertIn("ShapeZeta", registered())
        self.assertEqual(installed_shape_ops()["ShapeZeta"], zeta)
        self.assertEqual(existing, {})
        register_op(
            ops_file, {"ShapeZeta": zeta}, _shape_source("ShapeAlpha")
        )
        payload = json.loads(ops_file.read_text(encoding="utf-8"))
        self.assertEqual(payload["version"], 1)
        self.assertEqual(
            [entry["name"] for entry in payload["ops"]],
            ["ShapeAlpha", "ShapeZeta"],
        )
        self.assertEqual(
            payload["ops"][0]["source"], _shape_source("ShapeAlpha")
        )
        self.assertEqual(
            payload["ops"][1]["source"], _shape_source("ShapeZeta", "x")
        )
        self.assertEqual(self.path.read_bytes(), model_before)
        leftovers = [
            item.name for item in self.dir.iterdir() if item.name.endswith(".tmp")
        ]
        self.assertEqual(leftovers, [])
        self.assertEqual(set(load_ops(self.path)), {"ShapeAlpha", "ShapeZeta"})

    def test_register_conflicts_write_nothing(self) -> None:
        ops_file = ops_path(self.path)
        register_op(ops_file, {}, _shape_source("ShapeConflictKeep"))
        before = ops_file.read_bytes()
        existing = load_ops(self.path)
        with self.assertRaises(ShapeOpError) as raised:
            register_op(
                ops_file,
                existing,
                _shape_source("ShapeConflictKeep"),
            )
        self.assertEqual(raised.exception.code, "op-exists")
        self.assertEqual(ops_file.read_bytes(), before)
        self.assertEqual(set(existing), {"ShapeConflictKeep"})
        with self.assertRaises(ShapeOpError) as raised:
            register_op(ops_file, existing, _shape_source("add"))
        self.assertEqual(raised.exception.code, "op-exists")
        self.assertEqual(ops_file.read_bytes(), before)
        self.assertNotIn("add", installed_shape_ops())

    def test_install_failure_rolls_back_new_file_and_existing_bytes(self) -> None:
        ops_file = ops_path(self.path)
        register_op(ops_file, {}, _shape_source("ShapeRollbackOld"))
        old_bytes = ops_file.read_bytes()
        existing = load_ops(self.path)
        with mock.patch(
            "vari_ai.app.op_store.install_shape_op",
            side_effect=ShapeOpError("shape", "安装失败"),
        ):
            with self.assertRaises(ShapeOpError):
                register_op(
                    ops_file, existing, _shape_source("ShapeRollbackNew")
                )
        self.assertEqual(ops_file.read_bytes(), old_bytes)
        self.assertNotIn("ShapeRollbackNew", registered())
        self.assertEqual(set(existing), {"ShapeRollbackOld"})
        self.assertFalse(ops_file.with_name(ops_file.name + ".tmp").exists())

        fresh = self.dir / "fresh.json"
        with mock.patch(
            "vari_ai.app.op_store.install_shape_op",
            side_effect=ShapeOpError("shape", "安装失败"),
        ):
            with self.assertRaises(ShapeOpError):
                register_op(
                    ops_path(fresh), {}, _shape_source("ShapeRollbackFresh")
                )
        self.assertFalse(ops_path(fresh).exists())
        self.assertFalse(
            ops_path(fresh).with_name(ops_path(fresh).name + ".tmp").exists()
        )
        self.assertNotIn("ShapeRollbackFresh", registered())

    def test_preview_op_returns_output_and_located_errors(self) -> None:
        result = preview_op(_shape_source("ShapePreviewUnit"), ["B, N"])
        self.assertEqual(
            result,
            {"name": "ShapePreviewUnit", "params": ["x"], "output": ["B"]},
        )
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(_shape_source("ShapePreviewBad", "x[0] + 1"), ["B, N"])
        error = raised.exception
        self.assertEqual((error.code, error.line, error.column), ("shape", 2, 12))
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(_shape_source("ShapePreviewInput"), ["B, +"])
        self.assertEqual(raised.exception.code, "input")
        self.assertEqual(raised.exception.path, "输入 1")
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(_shape_source("ShapePreviewArity"), ["B", "N"])
        self.assertEqual(raised.exception.code, "arity")
        self.assertEqual(raised.exception.path, "输入")
        self.assertFalse(ops_path(self.path).exists())


class OpsServerBase(unittest.TestCase):
    """A real loopback server with helpers for the ops endpoints."""

    model: dict = {
        "version": 2,
        "variables": {"x": {"dtype": "float32", "shape": ["B", "N"]}},
        "modules": {},
    }

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "model.json"
        self.path.write_text(json.dumps(self.model), encoding="utf-8")
        self.ops_file = ops_path(self.path)
        self.server = None
        self.conn = None
        self._start()

    def _start(self) -> None:
        server = create_server(self.path, port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.server = server
        self.thread = thread
        self.conn = HTTPConnection(
            "127.0.0.1", server.server_address[1], timeout=5
        )

    def _stop(self) -> None:
        if self.conn is not None:
            self.conn.close()
            self.conn = None
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.thread.join(timeout=5)
            self.server = None

    def tearDown(self) -> None:
        self._stop()

    @property
    def port(self) -> int:
        assert self.server is not None
        return int(self.server.server_address[1])

    def _request(
        self,
        method: str,
        target: str,
        payload: object = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict]:
        body = None
        merged = dict(headers or {})
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
            merged.setdefault("Content-Type", "application/json")
        self.conn.request(method, target, body, merged)
        response = self.conn.getresponse()
        return response.status, json.loads(response.read())

    def _ops_headers(self, **extra: str) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "X-VariAI-Request": "1",
        }
        headers.update(extra)
        return headers

    def _register(self, source: str, **headers: str) -> tuple[int, dict]:
        return self._request(
            "POST", "/api/ops", {"source": source}, self._ops_headers(**headers)
        )

    def _preview(
        self, source: str, inputs: list[str], **headers: str
    ) -> tuple[int, dict]:
        return self._request(
            "POST",
            "/api/ops/preview",
            {"source": source, "inputs": inputs},
            self._ops_headers(**headers),
        )

    def _catalog_names(self) -> list[str]:
        status, payload = self._request("GET", "/api/ops")
        self.assertEqual(status, 200)
        return [entry["op"] for entry in payload["ops"]]


class OpsHttpTests(OpsServerBase):
    def test_preview_returns_outputs_and_located_errors_without_writing(self) -> None:
        model_before = self.path.read_bytes()
        status, payload = self._preview(
            _shape_source("ShapeHttpPreview"), ["B, N"]
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["ok"], True)
        self.assertEqual(payload["name"], "ShapeHttpPreview")
        self.assertEqual(payload["params"], ["x"])
        self.assertEqual(payload["output"], ["B"])
        self.assertFalse(self.ops_file.exists())
        self.assertNotIn("ShapeHttpPreview", registered())
        self.assertNotIn("ShapeHttpPreview", self._catalog_names())
        self.assertEqual(self.path.read_bytes(), model_before)

        status, payload = self._preview(
            _shape_source("ShapeHttpStaticBad", "x[0] + 1"), ["B, N"]
        )
        self.assertEqual(status, 400)
        self.assertFalse(payload["ok"])
        issue = payload["errors"][0]
        self.assertEqual(issue["code"], "shape")
        self.assertEqual(issue["path"], "第 2 行第 12 列")
        self.assertEqual((issue["line"], issue["column"]), (2, 12))

        status, payload = self._preview(
            _shape_source("ShapeHttpOob", "(x[2],)"), ["B"]
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "index")
        self.assertEqual(payload["errors"][0]["path"], "第 2 行第 13 列")

        status, payload = self._preview(
            _shape_source("ShapeHttpInput"), ["B, +"]
        )
        self.assertEqual(status, 400)
        issue = payload["errors"][0]
        self.assertEqual(issue["code"], "input")
        self.assertEqual(issue["path"], "输入 1")
        self.assertNotIn("line", issue)

        status, payload = self._preview(
            _shape_source("ShapeHttpArity"), ["B", "N"]
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "arity")
        self.assertEqual(payload["errors"][0]["path"], "输入")

        status, payload = self._preview("def add(x):\n    return x\n", ["B"])
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "op-exists")

    def test_preview_flatten_control_flow_and_unproven_condition(self) -> None:
        flatten = (
            "def Flatten(x):\n"
            "    if len(x) <= 2:\n"
            "        return x\n"
            "    size = 1\n"
            "    for dim in x[1:]:\n"
            "        size *= dim\n"
            "    return (x[0], size)\n"
        )
        for inputs, output in (
            (["B, N, M"], ["B", "M * N"]),
            (["2, 3, 4"], [2, 12]),
            (["B, N"], ["B", "N"]),
        ):
            with self.subTest(inputs=inputs):
                status, payload = self._preview(flatten, inputs)
                self.assertEqual(status, 200, payload)
                self.assertEqual(payload["output"], output)
        self.assertFalse(self.ops_file.exists())
        self.assertNotIn("Flatten", registered())

        pick = (
            "def Pick(x, y):\n"
            "    if x[0] == y[0]:\n"
            "        return x\n"
            "    return y\n"
        )
        status, payload = self._preview(pick, ["B", "N"])
        self.assertEqual(status, 400)
        self.assertFalse(payload["ok"])
        issue = payload["errors"][0]
        self.assertEqual(issue["code"], "condition")
        self.assertEqual(issue["path"], "第 2 行第 8 列")
        self.assertEqual((issue["line"], issue["column"]), (2, 8))
        self.assertIn("无法证明", issue["message"])
        self.assertFalse(self.ops_file.exists())
        self.assertNotIn("Pick", registered())

        status, payload = self._preview(pick, ["B", "B"])
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["output"], ["B"])

    def test_loop_variable_shadowing_is_rejected_before_preview_or_register(self) -> None:
        shadow = (
            "def ShapeLoopShadow(x):\n"
            "    y = 1\n"
            "    for i in range(2):\n"
            "        for y in x[1:]:\n"
            "            z = y\n"
            "    return (y,)\n"
        )
        status, payload = self._preview(shadow, ["B, N, M"])
        self.assertEqual(status, 400)
        self.assertFalse(payload["ok"])
        issue = payload["errors"][0]
        self.assertEqual(issue["code"], "name")
        self.assertEqual(issue["path"], "第 4 行第 13 列")
        self.assertEqual((issue["line"], issue["column"]), (4, 13))
        self.assertIn("循环变量", issue["message"])
        self.assertIn("已有局部名", issue["message"])
        self.assertFalse(self.ops_file.exists())
        self.assertNotIn("ShapeLoopShadow", registered())

        status, payload = self._register(shadow)
        self.assertEqual(status, 400)
        self.assertFalse(payload["ok"])
        issue = payload["errors"][0]
        self.assertEqual(issue["code"], "name")
        self.assertEqual(issue["path"], "第 4 行第 13 列")
        self.assertFalse(self.ops_file.exists())
        self.assertNotIn("ShapeLoopShadow", registered())
        self.assertNotIn("ShapeLoopShadow", self._catalog_names())

        fine = (
            "def ShapeLoopFine(x):\n"
            "    y = 1\n"
            "    for i in range(2):\n"
            "        for d in x[1:]:\n"
            "            z = d\n"
            "    return (y,)\n"
        )
        status, payload = self._preview(fine, ["B, N, M"])
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["output"], [1])
        self.assertFalse(self.ops_file.exists())

    def test_register_updates_catalog_and_writes_ops_file_only(self) -> None:
        model_before = self.path.read_bytes()
        source = _shape_source("ShapeHttpReg")
        status, payload = self._register(source)
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["op"], "ShapeHttpReg")
        names = [entry["op"] for entry in payload["ops"]]
        self.assertIn("ShapeHttpReg", names)
        self.assertEqual(names, sorted(names))
        entry = next(
            item for item in payload["ops"] if item["op"] == "ShapeHttpReg"
        )
        self.assertEqual(entry["fields"], [])
        self.assertIn("ShapeHttpReg", registered())
        self.assertIn("ShapeHttpReg", self._catalog_names())

        self.assertTrue(self.ops_file.exists())
        stored = json.loads(self.ops_file.read_text(encoding="utf-8"))
        self.assertEqual(
            stored,
            {
                "version": 1,
                "ops": [{"name": "ShapeHttpReg", "source": source}],
            },
        )
        self.assertEqual(self.path.read_bytes(), model_before)
        leftovers = [
            item.name for item in self.dir.iterdir() if item.name.endswith(".tmp")
        ]
        self.assertEqual(leftovers, [])
        # The model document itself is unchanged: ops live beside it.
        status, model = self._request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertNotIn("ShapeHttpReg", json.dumps(model["doc"]))
        self.assertEqual(model["shapes"], {"x": ["B", "N"]})

    def test_ops_http_marks_web_registered_shape_ops_by_origin(self) -> None:
        """The HTTP view adds a read-only origin; public catalog() stays unchanged."""
        before = {entry["op"]: entry for entry in catalog()}
        self.assertTrue(all("origin" not in entry for entry in before.values()))
        status, payload = self._request("GET", "/api/ops")
        self.assertEqual(status, 200)
        http_before = {entry["op"]: entry for entry in payload["ops"]}
        self.assertEqual(http_before["add"]["origin"], "module")
        self.assertEqual(http_before["concat"]["origin"], "module")
        self.assertEqual(http_before["add"]["fields"], before["add"]["fields"])
        self.assertNotIn("ShapeHttpOrigin", http_before)
        for entry in payload["ops"]:
            self.assertIn(entry["origin"], ("module", "shape"))
            bare = {key: value for key, value in entry.items() if key != "origin"}
            self.assertEqual(bare, before[entry["op"]])

        source = _shape_source("ShapeHttpOrigin")
        status, payload = self._register(source)
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        registered_entry = next(
            entry for entry in payload["ops"] if entry["op"] == "ShapeHttpOrigin"
        )
        self.assertEqual(registered_entry["origin"], "shape")
        self.assertEqual(registered_entry["fields"], [])
        after = {entry["op"]: entry for entry in catalog()}
        self.assertIn("ShapeHttpOrigin", after)
        self.assertTrue(all("origin" not in entry for entry in after.values()))

        status, payload = self._request("GET", "/api/ops")
        self.assertEqual(status, 200)
        http_after = {entry["op"]: entry for entry in payload["ops"]}
        self.assertEqual(http_after["ShapeHttpOrigin"]["origin"], "shape")
        self.assertEqual(http_after["add"]["origin"], "module")
        self.assertEqual(http_after["concat"]["origin"], "module")
        # origin is the only HTTP delta: ordering and every other field match catalog().
        self.assertEqual(
            [entry["op"] for entry in payload["ops"]],
            [entry["op"] for entry in catalog()],
        )
        for entry in payload["ops"]:
            bare = {key: value for key, value in entry.items() if key != "origin"}
            self.assertEqual(bare, after[entry["op"]])

    def test_register_conflicts_are_409_and_change_nothing(self) -> None:
        source = _shape_source("ShapeHttpDup")
        status, _ = self._register(source)
        self.assertEqual(status, 200)
        before = self.ops_file.read_bytes()
        names_before = self._catalog_names()

        status, payload = self._register(source)
        self.assertEqual(status, 409)
        self.assertFalse(payload["ok"])
        issue = payload["errors"][0]
        self.assertEqual(issue["code"], "op-exists")
        self.assertEqual(issue["path"], "第 1 行第 1 列")
        self.assertEqual(issue["line"], 1)

        status, payload = self._register("def add(x):\n    return x\n")
        self.assertEqual(status, 409)
        self.assertEqual(payload["errors"][0]["code"], "op-exists")

        status, payload = self._register("def CatalogProbe(x):\n    return x\n")
        self.assertEqual(status, 409)
        self.assertEqual(payload["errors"][0]["code"], "op-exists")

        self.assertEqual(self.ops_file.read_bytes(), before)
        self.assertEqual(self._catalog_names(), names_before)

    def test_parse_errors_are_400_and_do_not_pollute_the_next_attempt(self) -> None:
        status, payload = self._preview(
            _shape_source("ShapeHttpRetry", "x[0] + 1"), ["B, N"]
        )
        self.assertEqual(status, 400)
        status, payload = self._preview(
            _shape_source("ShapeHttpRetry"), ["B, N"]
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["output"], ["B"])

        # A rejected registration does not claim the name.
        status, payload = self._register(
            "def ShapeHttpRetryReg(x):\n    return x[0] + 1\n"
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "shape")
        self.assertNotIn("ShapeHttpRetryReg", registered())
        self.assertFalse(self.ops_file.exists())
        status, payload = self._register(_shape_source("ShapeHttpRetryReg"))
        self.assertEqual(status, 200)
        self.assertEqual(payload["op"], "ShapeHttpRetryReg")

        # And a duplicate rejection does not block a later distinct name.
        status, _ = self._register(_shape_source("ShapeHttpRetryReg"))
        self.assertEqual(status, 409)
        status, payload = self._register(_shape_source("ShapeHttpRetryNext"))
        self.assertEqual(status, 200)
        self.assertIn("ShapeHttpRetryNext", self._catalog_names())

    def test_security_rejects_bad_host_origin_site_and_custom_header(self) -> None:
        host = f"127.0.0.1:{self.port}"
        origin = f"http://{host}"
        source = _shape_source("ShapeHttpSecurity")

        # Host must be loopback; every loopback form still works.
        for bad_host in (
            "evil.example",
            "evil.example:8000",
            "localhost.evil.com",
            "127.0.0.1.evil.com",
        ):
            with self.subTest(host=bad_host):
                status, payload = self._request(
                    "GET", "/api/model", headers={"Host": bad_host}
                )
                self.assertEqual(status, 403)
                self.assertEqual(payload["errors"][0]["code"], "forbidden")
        status, _ = self._request("GET", "/api/ops", headers={"Host": host})
        self.assertEqual(status, 200)
        for good_host in (
            f"localhost:{self.port}",
            f"127.5.4.3:{self.port}",
            f"[::1]:{self.port}",
        ):
            with self.subTest(host=good_host):
                status, _ = self._request(
                    "GET", "/api/ops", headers={"Host": good_host}
                )
                self.assertEqual(status, 200)

        # Host applies to writes and the page too.
        status, _ = self._request(
            "PUT", "/api/model", self.model, {"Host": "evil.example"}
        )
        self.assertEqual(status, 403)
        status, _ = self._request("GET", "/", headers={"Host": "evil.example"})
        self.assertEqual(status, 403)

        # Origin, Sec-Fetch-Site and the custom header protect the ops endpoints.
        for extra in (
            {"Origin": "http://evil.example"},
            {"Origin": "null"},
            {"Origin": f"https://{host}"},
            {"Sec-Fetch-Site": "cross-site"},
            {"Sec-Fetch-Site": "same-site"},
        ):
            with self.subTest(extra=extra):
                status, payload = self._preview(source, ["B, N"], **extra)
                self.assertEqual(status, 403)
                self.assertEqual(payload["errors"][0]["code"], "forbidden")
        status, _ = self._preview(
            source, ["B, N"], Origin=origin, **{"Sec-Fetch-Site": "same-origin"}
        )
        self.assertEqual(status, 200)
        status, _ = self._preview(
            source, ["B, N"], **{"Sec-Fetch-Site": "none"}
        )
        self.assertEqual(status, 200)

        headers = self._ops_headers()
        del headers["X-VariAI-Request"]
        status, payload = self._request(
            "POST",
            "/api/ops/preview",
            {"source": source, "inputs": ["B, N"]},
            headers,
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["errors"][0]["code"], "forbidden")
        status, payload = self._request(
            "POST",
            "/api/ops/preview",
            {"source": source, "inputs": ["B, N"]},
            self._ops_headers(**{"X-VariAI-Request": "0"}),
        )
        self.assertEqual(status, 403)

        # A cross-site write to the old endpoints is refused too.
        before = self.path.read_bytes()
        status, _ = self._request(
            "PUT", "/api/model", self.model, {"Origin": "http://evil.example"}
        )
        self.assertEqual(status, 403)
        status, _ = self._request(
            "POST", "/api/model/save", None, {"Sec-Fetch-Site": "cross-site"}
        )
        self.assertEqual(status, 403)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self._catalog_names().count("ShapeHttpSecurity"), 0)
        self.assertFalse(self.ops_file.exists())

    def test_homepage_navigation_from_another_port_is_allowed_only_for_documents(self) -> None:
        host = f"127.0.0.1:{self.port}"
        nav = {"Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"}

        # A top-level link click on another local port may open the shell.
        def get_home(target, headers):
            self.conn.request("GET", target, None, headers)
            response = self.conn.getresponse()
            return response.status, response.read()

        for site in ("cross-site", "same-site"):
            for target in ("/", "/?from=8010", "/index.html", "/index.html?from=8010"):
                with self.subTest(site=site, target=target):
                    status, body = get_home(
                        target,
                        {"Host": host, "Sec-Fetch-Site": site, **nav},
                    )
                    self.assertEqual(status, 200)
                    self.assertIn(b"VariAI", body)
                    self.assertIn(b'id="op-dialog"', body)

        # Host is always checked and a present Origin is never relaxed.
        for headers in (
            {"Host": "evil.example", "Sec-Fetch-Site": "cross-site", **nav},
            {
                "Host": host,
                "Origin": "http://evil.example",
                "Sec-Fetch-Site": "cross-site",
                **nav,
            },
            {
                "Host": host,
                "Origin": "null",
                "Sec-Fetch-Site": "same-site",
                **nav,
            },
        ):
            with self.subTest(headers=headers):
                status, payload = self._request("GET", "/", headers=headers)
                self.assertEqual(status, 403)
                self.assertEqual(payload["errors"][0]["code"], "forbidden")

        # Only the shell documents are exempt: API, assets and other paths stay closed.
        for target in (
            "/api/model",
            "/api/ops",
            "/app.mjs",
            "/style.css",
            "/index.html/",
            "/missing",
        ):
            with self.subTest(target=target):
                status, payload = self._request(
                    "GET",
                    target,
                    headers={"Host": host, "Sec-Fetch-Site": "cross-site", **nav},
                )
                self.assertEqual(status, 403)
                self.assertEqual(payload["errors"][0]["code"], "forbidden")

        # Non-navigation requests, subresources, iframe/embed and writes stay closed.
        blocked = [
            (
                "GET",
                "/",
                {
                    "Sec-Fetch-Site": "cross-site",
                    "Sec-Fetch-Mode": "cors",
                    "Sec-Fetch-Dest": "empty",
                },
            ),
            (
                "GET",
                "/",
                {
                    "Sec-Fetch-Site": "cross-site",
                    "Sec-Fetch-Mode": "no-cors",
                    "Sec-Fetch-Dest": "script",
                },
            ),
            (
                "GET",
                "/",
                {
                    "Sec-Fetch-Site": "cross-site",
                    "Sec-Fetch-Mode": "navigate",
                    "Sec-Fetch-Dest": "iframe",
                },
            ),
            (
                "GET",
                "/",
                {
                    "Sec-Fetch-Site": "cross-site",
                    "Sec-Fetch-Mode": "navigate",
                    "Sec-Fetch-Dest": "embed",
                },
            ),
            (
                "GET",
                "/",
                {"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate"},
            ),
            (
                "GET",
                "/",
                {
                    "Sec-Fetch-Site": "cross-site",
                    "Origin": "http://evil.example",
                    **nav,
                },
            ),
            ("POST", "/api/ops", {"Sec-Fetch-Site": "cross-site", **nav}),
            ("POST", "/api/ops/preview", {"Sec-Fetch-Site": "cross-site", **nav}),
            ("POST", "/api/model/save", {"Sec-Fetch-Site": "cross-site", **nav}),
            ("PUT", "/api/model", {"Sec-Fetch-Site": "cross-site", **nav}),
        ]
        before = self.path.read_bytes()
        for method, target, extra in blocked:
            with self.subTest(method=method, target=target, extra=extra):
                payload = self.model if method == "PUT" else None
                status, body = self._request(
                    method, target, payload, {"Host": host, **extra}
                )
                self.assertEqual(status, 403)
                self.assertEqual(body["errors"][0]["code"], "forbidden")
        self.assertEqual(self.path.read_bytes(), before)
        self.assertFalse(self.ops_file.exists())
        self.assertNotIn("ShapeHttpNav", registered())

    def test_content_type_and_json_request_errors(self) -> None:
        source = _shape_source("ShapeHttpJson")
        headers = {"X-VariAI-Request": "1", "Content-Type": "text/plain"}
        status, payload = self._request(
            "POST", "/api/ops", {"source": source}, headers
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "content-type")

        body = json.dumps({"source": source, "inputs": ["B"]}).encode("utf-8")
        self.conn.request(
            "POST", "/api/ops/preview", body, {"X-VariAI-Request": "1"}
        )
        response = self.conn.getresponse()
        status = response.status
        payload = json.loads(response.read())
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "content-type")

        self.conn.request(
            "POST", "/api/ops", b"{not json", self._ops_headers()
        )
        response = self.conn.getresponse()
        status = response.status
        payload = json.loads(response.read())
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "json")

        status, payload = self._request(
            "POST", "/api/ops", [1, 2], self._ops_headers()
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "request")

        status, payload = self._request(
            "POST", "/api/ops", {"source": 3}, self._ops_headers()
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["path"], "source")

        status, payload = self._request(
            "POST",
            "/api/ops/preview",
            {"source": source, "inputs": "B"},
            self._ops_headers(),
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["path"], "inputs")

        self.assertFalse(self.ops_file.exists())
        self.assertNotIn("ShapeHttpJson", registered())

    def test_oversized_ops_body_is_413_before_reading_and_disconnects(self) -> None:
        host = f"127.0.0.1:{self.port}"
        headers = (
            "POST /api/ops HTTP/1.1\r\n"
            f"Host: {host}\r\n"
            "Content-Type: application/json\r\n"
            "X-VariAI-Request: 1\r\n"
            "Content-Length: 20000\r\n"
            "\r\n"
        ).encode("ascii")
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as raw:
            raw.sendall(headers)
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
        self.assertIn(b" 413 ", response.split(b"\r\n", 1)[0])
        self.assertIn(b"too-large", response)
        self.assertFalse(self.ops_file.exists())
        self.assertNotIn("ShapeHttpOversize", registered())
        # The server is still healthy for the next request.
        status, _ = self._request("GET", "/api/model")
        self.assertEqual(status, 200)

    def test_register_write_failure_is_500_and_keeps_everything(self) -> None:
        status, _ = self._register(_shape_source("ShapeHttpFailKeep"))
        self.assertEqual(status, 200)
        before = self.ops_file.read_bytes()
        names_before = self._catalog_names()
        with mock.patch("pathlib.Path.replace", side_effect=OSError("boom")):
            status, payload = self._register(_shape_source("ShapeHttpFailNew"))
        self.assertEqual(status, 500)
        self.assertFalse(payload["ok"])
        issue = payload["errors"][0]
        self.assertEqual(issue["path"], str(self.ops_file))
        self.assertEqual(issue["code"], "io")
        self.assertEqual(self.ops_file.read_bytes(), before)
        self.assertEqual(self._catalog_names(), names_before)
        self.assertNotIn("ShapeHttpFailNew", registered())
        self.assertNotIn("ShapeHttpFailNew", self.server.state.ops)
        self.assertFalse(
            self.ops_file.with_name(self.ops_file.name + ".tmp").exists()
        )
        # The next attempt works and leaves the existing entry intact.
        status, payload = self._register(_shape_source("ShapeHttpFailNew"))
        self.assertEqual(status, 200)
        stored = json.loads(self.ops_file.read_text(encoding="utf-8"))
        self.assertEqual(
            [entry["name"] for entry in stored["ops"]],
            ["ShapeHttpFailKeep", "ShapeHttpFailNew"],
        )


class OpsPersistenceServerTests(OpsServerBase):
    """Startup load, per-model ops files, and save/reload independence."""

    def test_startup_loads_ops_before_model_and_infers_nodes(self) -> None:
        self._stop()
        self.ops_file.write_text(
            _ops_document(
                ("ShapeStartupRowSum", _shape_source("ShapeStartupRowSum"))
            ),
            encoding="utf-8",
        )
        self.path.write_text(
            json.dumps(
                {
                    "version": 2,
                    "variables": {
                        "x": {"dtype": "float32", "shape": ["B", "N"]},
                        "out": {"dtype": "float32"},
                    },
                    "modules": {
                        "row": {
                            "op": "ShapeStartupRowSum",
                            "inputs": ["x"],
                            "outputs": ["out"],
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        self._start()
        status, payload = self._request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertEqual(payload["shapes"]["out"], ["B"])
        self.assertIn("ShapeStartupRowSum", self._catalog_names())
        self.assertEqual(set(self.server.state.ops), {"ShapeStartupRowSum"})
        self.assertEqual(
            self.server.state.ops["ShapeStartupRowSum"].source,
            _shape_source("ShapeStartupRowSum"),
        )

    def test_missing_ops_file_leaves_unknown_op(self) -> None:
        self._stop()
        self.path.write_text(
            json.dumps(
                {
                    "version": 2,
                    "variables": {
                        "x": {"dtype": "float32", "shape": ["B"]},
                        "out": {"dtype": "float32"},
                    },
                    "modules": {
                        "m": {
                            "op": "ShapeMissingOp",
                            "inputs": ["x"],
                            "outputs": ["out"],
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        with self.assertRaises(DocumentError) as raised:
            create_server(self.path, port=0)
        issue = raised.exception.issues[0]
        self.assertEqual(issue["code"], "unknown-op")
        self.assertEqual(issue["path"], "modules.m")

    def test_bad_ops_file_fails_startup_before_reading_the_model(self) -> None:
        self._stop()
        self.ops_file.write_text("{", encoding="utf-8")
        self.path.write_text("{", encoding="utf-8")
        with self.assertRaises(DocumentError) as raised:
            create_server(self.path, port=0)
        issue = raised.exception.issues[0]
        self.assertIn(str(self.ops_file), issue["path"])
        self.assertEqual(issue["code"], "json")

        self.ops_file.write_text(
            _ops_document(
                ("ShapeStartupBad", _shape_source("ShapeStartupBad", "x[0] + 1"))
            ),
            encoding="utf-8",
        )
        with self.assertRaises(DocumentError) as raised:
            create_server(self.path, port=0)
        issue = raised.exception.issues[0]
        self.assertIn(str(self.ops_file), issue["path"])
        self.assertTrue(issue["path"].endswith(":2:12"), issue["path"])
        self.assertEqual(issue["code"], "shape")
        self.assertNotIn("ShapeStartupBad", registered())

        self.ops_file.write_text(
            _ops_document(("add", _shape_source("add"))), encoding="utf-8"
        )
        with self.assertRaises(DocumentError) as raised:
            create_server(self.path, port=0)
        self.assertEqual(raised.exception.issues[0]["code"], "op-exists")

    def test_restart_same_source_is_idempotent_and_other_source_conflicts(self) -> None:
        self._stop()
        self.ops_file.write_text(
            _ops_document(
                ("ShapeReloadRestart", _shape_source("ShapeReloadRestart"))
            ),
            encoding="utf-8",
        )
        self._start()
        cls = registered()["ShapeReloadRestart"]
        self._stop()
        self._start()
        self.assertIs(registered()["ShapeReloadRestart"], cls)
        self.assertEqual(set(self.server.state.ops), {"ShapeReloadRestart"})
        self._stop()
        self.ops_file.write_text(
            _ops_document(
                ("ShapeReloadRestart", _shape_source("ShapeReloadRestart", "x"))
            ),
            encoding="utf-8",
        )
        with self.assertRaises(DocumentError) as raised:
            create_server(self.path, port=0)
        self.assertEqual(raised.exception.issues[0]["code"], "op-exists")
        self.assertIs(registered()["ShapeReloadRestart"], cls)

    def test_two_models_keep_separate_ops_files(self) -> None:
        self._stop()
        second = self.dir / "other.json"
        second.write_text(
            json.dumps(
                {
                    "version": 2,
                    "variables": {"x": {"dtype": "float32", "shape": ["B"]}},
                    "modules": {},
                }
            ),
            encoding="utf-8",
        )
        ops_path(second).write_text(
            _ops_document(("ShapeIsoB", _shape_source("ShapeIsoB", "x"))),
            encoding="utf-8",
        )
        self.ops_file.write_text(
            _ops_document(("ShapeIsoA", _shape_source("ShapeIsoA"))),
            encoding="utf-8",
        )
        self._start()
        self.assertEqual(set(self.server.state.ops), {"ShapeIsoA"})
        other = create_server(second, port=0)
        other_thread = threading.Thread(target=other.serve_forever, daemon=True)
        other_thread.start()
        try:
            self.assertEqual(set(other.state.ops), {"ShapeIsoB"})
            other_before = ops_path(second).read_bytes()
            status, payload = self._register(_shape_source("ShapeIsoNew"))
            self.assertEqual(status, 200)
            self.assertTrue(self.ops_file.exists())
            second_ops = json.loads(other_before.decode("utf-8"))
            self.assertEqual(
                [entry["name"] for entry in second_ops["ops"]], ["ShapeIsoB"]
            )
            self.assertEqual(ops_path(second).read_bytes(), other_before)
            self.assertNotIn("ShapeIsoNew", other.state.ops)
            self.assertIn("ShapeIsoNew", self.server.state.ops)
        finally:
            other.shutdown()
            other.server_close()
            other_thread.join(timeout=5)


class OpsStartupCliTests(unittest.TestCase):
    def test_main_exits_two_on_invalid_ops_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            path.write_text(
                json.dumps({"version": 2, "variables": {}, "modules": {}}),
                encoding="utf-8",
            )
            ops_file = ops_path(path)
            ops_file.write_text("{", encoding="utf-8")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                code = main([str(path), "--port", "0"])
            self.assertEqual(code, 2)
            output = stderr.getvalue()
            self.assertIn(str(ops_file), output)
            self.assertIn("JSON", output)
