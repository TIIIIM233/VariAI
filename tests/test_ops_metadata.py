"""beta.3 operator metadata: persistence, preview, HTTP contract and failures.

Covers app/op_store.py, app/server.py, app/catalog.py and the native CLI check
for parameterized shape-op definitions.  Every test uses isolated temporary
directories and unique operator names so the shared process registry is never
disturbed by another module's fixtures.
"""

from __future__ import annotations

import contextlib
import dataclasses
import io
import json
import sys
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
for _entry in (str(ROOT), str(SRC)):
    if _entry not in sys.path:
        sys.path.insert(0, _entry)

from vari_ai.app.catalog import catalog  # noqa: E402
from vari_ai.app.op_store import (  # noqa: E402
    load_ops,
    ops_path,
    preview_op,
    register_op,
)
from vari_ai.app.server import create_server  # noqa: E402
from vari_ai.document import Document  # noqa: E402
from vari_ai.errors import DocumentError  # noqa: E402
from vari_ai.module import registered  # noqa: E402
from vari_ai.parameters import MAX_TEXT_CHARS  # noqa: E402
from vari_ai.shape_ops import ShapeOpError, installed_shape_ops  # noqa: E402

STATIC_ROOT = SRC / "vari_ai" / "app" / "static"
NEW_STATIC_ASSETS = (
    ("meta-editor.mjs", "text/javascript"),
    ("meta-editor.css", "text/css"),
    ("note-tips.mjs", "text/javascript"),
    ("note-tips.css", "text/css"),
    ("param-schema.mjs", "text/javascript"),
)

WIDTH_DEFS = {
    "width": {"type": "int", "min": 1, "default": 64, "description": "宽"},
    "active": {"type": "bool", "default": True},
}


def _source(name: str, body: str = "return x[:-1]") -> str:
    """One restricted shape function with a single input named ``x``."""
    return f"def {name}(x):\n    {body}\n"


def _model() -> dict[str, object]:
    return {
        "version": 2,
        "variables": {"x": {"dtype": "float32", "shape": ["B", "N"]}},
        "modules": {},
    }


class OpStoreMetadataTests(unittest.TestCase):
    """op_store: metadata persistence, load validation, preview values."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "model.json"
        self.path.write_text(json.dumps(_model()), encoding="utf-8")
        self.ops = ops_path(self.path)

    def _write_ops(self, *entries: dict[str, object]) -> None:
        self.ops.write_text(
            json.dumps({"version": 1, "ops": list(entries)}, ensure_ascii=False),
            encoding="utf-8",
        )

    def test_register_persists_metadata_without_preview_values(self) -> None:
        name = "MetaStoreProject"
        source = _source(name, "return (x[0], width)")
        description = "投影\n第二行，保留空格  "
        op = register_op(
            self.ops,
            {},
            source,
            param_defs=WIDTH_DEFS,
            description=description,
            params={"width": 8},
        )
        self.assertEqual(op.name, name)
        self.assertEqual(op.params, ("x",))
        # params keeps the positional input names; declared params do not
        # become input ports (the preview only supplies one input shape).
        self.assertEqual(op.param_defs, WIDTH_DEFS)
        self.assertEqual(op.description, description)

        payload = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(
            payload,
            {
                "version": 1,
                "ops": [
                    {
                        "name": name,
                        "source": source,
                        "description": description,
                        "paramDefs": WIDTH_DEFS,
                    }
                ],
            },
        )
        entry = payload["ops"][0]
        self.assertNotIn("params", entry)
        self.assertNotIn("8", json.dumps(entry["paramDefs"]))
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), _model())

        loaded = load_ops(self.path)
        self.assertEqual(loaded[name], op)
        self.assertIn(name, installed_shape_ops())
        entry = next(item for item in catalog() if item["op"] == name)
        self.assertEqual(entry["fields"], [])
        self.assertEqual(entry["paramDefs"], WIDTH_DEFS)
        self.assertEqual(entry["description"], description)
        # The generated module owns a params field, but the catalog must not
        # expose it as an ordinary configuration field.
        self.assertIn(
            "params", [field.name for field in dataclasses.fields(registered()[name])]
        )
        self.assertNotIn("params", [field["name"] for field in entry["fields"]])

    def test_second_registration_keeps_existing_metadata_fields(self) -> None:
        first, second = "MetaStoreKeepFirst", "MetaStoreKeepSecond"
        first_source = _source(first, "return (x[0], width)")
        second_source = _source(second)
        defs = {"width": {"type": "int", "min": 1, "default": 32, "description": "首个"}}
        first_op = register_op(
            self.ops, {}, first_source, param_defs=defs, description="第一定义"
        )
        register_op(
            self.ops, {first: first_op}, second_source, description="第二定义"
        )
        payload = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(
            [entry["name"] for entry in payload["ops"]], [first, second]
        )
        self.assertEqual(payload["ops"][0]["paramDefs"], defs)
        self.assertEqual(payload["ops"][0]["description"], "第一定义")
        self.assertEqual(
            payload["ops"][1],
            {"name": second, "source": second_source, "description": "第二定义"},
        )
        loaded = load_ops(self.path)
        self.assertEqual(set(loaded), {first, second})
        self.assertEqual(loaded[first].param_defs, defs)
        self.assertEqual(loaded[second].description, "第二定义")

    def test_empty_metadata_keeps_the_legacy_canonical_entry(self) -> None:
        name = "MetaStorePlain"
        source = _source(name)
        op = register_op(
            self.ops, {}, source, param_defs={}, description=""
        )
        self.assertEqual(op.param_defs, {})
        self.assertEqual(op.description, "")
        self.assertEqual(
            json.loads(self.ops.read_text(encoding="utf-8")),
            {"version": 1, "ops": [{"name": name, "source": source}]},
        )
        entry = next(item for item in catalog() if item["op"] == name)
        self.assertEqual(set(entry), {"op", "fields"})
        self.assertEqual(entry["fields"], [])

    def test_load_parses_metadata_and_rejects_changed_metadata(self) -> None:
        name = "MetaStoreLoaded"
        source = _source(name, "return (x[0], width)")
        defs = {"width": {"type": "int", "min": 1, "default": 16}}
        self._write_ops(
            {
                "name": name,
                "source": source,
                "description": "已加载说明",
                "paramDefs": defs,
            }
        )
        loaded = load_ops(self.path)
        self.assertEqual(loaded[name].description, "已加载说明")
        self.assertEqual(loaded[name].param_defs, defs)
        self.assertEqual(loaded[name].params, ("x",))
        # Loading the identical definition again is idempotent.
        self.assertEqual(load_ops(self.path)[name].description, "已加载说明")
        entry = next(item for item in catalog() if item["op"] == name)
        self.assertEqual(entry["paramDefs"], defs)
        self.assertEqual(entry["description"], "已加载说明")

        # The same source with changed schema/text is a different definition.
        self._write_ops(
            {
                "name": name,
                "source": source,
                "description": "被改过的说明",
                "paramDefs": defs,
            }
        )
        with self.assertRaises(DocumentError) as raised:
            load_ops(self.path)
        issue = raised.exception.issues[0]
        self.assertEqual(issue["code"], "op-exists")
        self.assertIn(".ops.json", issue["path"])
        self.assertIn("参数定义或说明", issue["message"])
        self.assertEqual(installed_shape_ops()[name].description, "已加载说明")

    def test_load_rejects_bad_metadata_atomically(self) -> None:
        good = "MetaStoreAllOrNothing"
        good_source = _source(good)
        bad_cases = (
            ("MetaStoreBadType",
             {"paramDefs": {"width": {"type": "int", "default": "x"}}},
             "width", ".paramDefs"),
            ("MetaStoreBadName",
             {"paramDefs": {"__proto__": {"type": "int", "default": 1}}},
             "__proto__", ".paramDefs"),
            ("MetaStoreBadBounds",
             {"paramDefs": {"width": {"type": "int", "min": 2, "max": 1}}},
             "width", ".paramDefs"),
            ("MetaStoreBadField",
             {"paramDefs": {"width": {"type": "int", "default": 1, "bogus": 1}}},
             "width", ".paramDefs"),
            ("MetaStoreNullDefs", {"paramDefs": None}, "null", ".paramDefs"),
            ("MetaStoreNullText", {"description": None}, "null", ".description"),
            ("MetaStoreBadText", {"description": 12}, "description", ".description"),
            ("MetaStoreLongText",
             {"description": "字" * (MAX_TEXT_CHARS + 1)},
             "4096", ".description"),
            ("MetaStoreUnknownField", {"bogus": True}, "bogus", ".bogus"),
        )
        for bad, extra, needle, path_fragment in bad_cases:
            with self.subTest(case=bad):
                self._write_ops(
                    {"name": good, "source": good_source},
                    {"name": bad, "source": _source(bad), **extra},
                )
                with self.assertRaises(DocumentError) as raised:
                    load_ops(self.path)
                issue = raised.exception.issues[0]
                if path_fragment == ".bogus":
                    expected_code = "unknown-field"
                elif needle == "__proto__":
                    expected_code = "name"
                else:
                    expected_code = "param"
                self.assertEqual(issue["code"], expected_code)
                self.assertIn(".ops.json", issue["path"])
                self.assertIn(path_fragment, issue["path"])
                self.assertIn(needle, issue["message"])
                # All-or-nothing: the valid sibling was not installed either.
                self.assertNotIn(good, registered())
                self.assertNotIn(good, installed_shape_ops())
                self.assertNotIn(bad, registered())
                self.assertNotIn(bad, installed_shape_ops())

    def test_register_rejects_bad_definitions_and_preview_values(self) -> None:
        good = "MetaStoreAtomicKeep"
        good_source = _source(good, "return (x[0], width)")
        good_defs = {"width": {"type": "int", "min": 1, "default": 4}}
        register_op(
            self.ops, {}, good_source, param_defs=good_defs, description="保留"
        )
        before = self.ops.read_bytes()
        model_before = self.path.read_bytes()
        bad = "MetaStoreBadAttempt"
        bad_source = _source(bad, "return (x[0], width)")
        cases = (
            ("bad type", {"param_defs": {"width": {"type": "bogus"}}},
             "paramDefs", "param", "width"),
            ("reserved name",
             {"param_defs": {"__proto__": {"type": "int", "default": 1}}},
             "paramDefs.__proto__", "name", "__proto__"),
            ("long description", {"description": "字" * (MAX_TEXT_CHARS + 1)},
             "description", "param", "4096"),
            ("non-string description", {"description": 5},
             "description", "param", "description"),
            ("value below min",
             {"param_defs": good_defs, "params": {"width": 0}},
             "params.width", "param", "width"),
            ("unknown value",
             {"param_defs": good_defs, "params": {"nope": 1}},
             "params.nope", "param", "nope"),
            ("reference without outer",
             {"param_defs": good_defs, "params": {"width": {"$param": "hidden"}}},
             "params.width", "param", "hidden"),
            ("missing required sibling",
             {"param_defs": {"hidden": {"type": "int", "min": 1},
                             "width": {"type": "int", "default": 4}},
              "params": {"width": 8}},
             "params.hidden", "param", "hidden"),
            ("non-object values", {"param_defs": good_defs, "params": [1]},
             "params", "param", "params"),
        )
        for label, kwargs, path, code, needle in cases:
            with self.subTest(case=label):
                with self.assertRaises(ShapeOpError) as raised:
                    register_op(self.ops, {good: installed_shape_ops()[good]},
                                bad_source, **kwargs)
                error = raised.exception
                self.assertEqual(error.code, code)
                self.assertEqual(error.path, path)
                self.assertIn(needle, error.message)
                self.assertEqual(self.ops.read_bytes(), before)
                self.assertEqual(self.path.read_bytes(), model_before)
                self.assertNotIn(bad, registered())
                self.assertNotIn(bad, installed_shape_ops())
        # The surviving definition kept its metadata byte-for-byte.
        payload = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(payload["ops"][0]["description"], "保留")
        self.assertEqual(payload["ops"][0]["paramDefs"], good_defs)
        self.assertEqual(self.path.read_bytes(), model_before)

    def test_required_parameters_do_not_block_definition_registration(self) -> None:
        first = "MetaStoreRequiredOmitted"
        defs = {"hidden": {"type": "int", "min": 1}}
        source = _source(first, "return (x[0], hidden)")
        op = register_op(self.ops, {}, source, param_defs=defs)
        self.assertEqual(op.param_defs, defs)
        second = "MetaStoreRequiredEmpty"
        op2 = register_op(
            self.ops, {first: op}, _source(second, "return (x[0], hidden)"),
            param_defs=defs, params={},
        )
        self.assertIn(second, installed_shape_ops())
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        by_name = {entry["name"]: entry for entry in stored["ops"]}
        self.assertEqual(set(by_name), {first, second})
        self.assertEqual(by_name[first]["paramDefs"], defs)
        self.assertEqual(by_name[second]["paramDefs"], defs)
        self.assertNotIn("params", by_name[first])
        self.assertNotIn("params", by_name[second])

    def test_preview_resolves_parameter_values_and_keeps_input_names(self) -> None:
        name = "MetaPreviewProject"
        source = _source(name, "return (x[0], width)")
        expected = {"name": name, "params": ["x"], "output": ["B", 64]}
        self.assertEqual(
            preview_op(source, ["B, N"], param_defs=WIDTH_DEFS), expected
        )
        self.assertEqual(
            preview_op(
                source, ["B, N"], param_defs=WIDTH_DEFS,
                description="多行说明\n第二行", params={"width": 128},
            ),
            {"name": name, "params": ["x"], "output": ["B", 128]},
        )
        self.assertEqual(
            preview_op(
                source, ["B, N"], param_defs=WIDTH_DEFS, params={"active": False}
            )["output"],
            ["B", 64],
        )
        # dim values are JSON strings or positive integers, never shape args.
        dim_name = "MetaPreviewDim"
        dim_source = _source(dim_name, "return (width, x[1])")
        dim_defs = {"width": {"type": "dim", "default": "W"}}
        self.assertEqual(
            preview_op(dim_source, ["N, M"], param_defs=dim_defs)["output"],
            ["W", "M"],
        )
        self.assertEqual(
            preview_op(
                dim_source, ["N, M"], param_defs=dim_defs,
                params={"width": "H"},
            )["output"],
            ["H", "M"],
        )
        # bool parameters steer the restricted control flow.
        gate = "MetaPreviewGate"
        gate_source = (
            f"def {gate}(x):\n"
            "    if active:\n"
            "        return x\n"
            "    return (x[0],)\n"
        )
        gate_defs = {"active": {"type": "bool", "default": True}}
        self.assertEqual(
            preview_op(gate_source, ["B, N"], param_defs=gate_defs)["output"],
            ["B", "N"],
        )
        self.assertEqual(
            preview_op(
                gate_source, ["B, N"], param_defs=gate_defs,
                params={"active": False},
            )["output"],
            ["B"],
        )
        self.assertFalse(self.ops.exists())
        self.assertNotIn(name, registered())
        self.assertNotIn(name, installed_shape_ops())

    def test_preview_errors_name_the_offending_parameter(self) -> None:
        name = "MetaPreviewBad"
        source = _source(name, "return (x[0], width)")
        required = {"width": {"type": "int", "min": 1}}
        cases = (
            ("bad def type", {"param_defs": {"width": {"type": "bogus"}}},
             "paramDefs", "width"),
            ("bad def name",
             {"param_defs": {"__proto__": {"type": "int", "default": 1}}},
             "paramDefs.__proto__", "__proto__"),
            ("long description",
             {"description": "字" * (MAX_TEXT_CHARS + 1)},
             "description", "4096"),
            ("missing required", {"param_defs": required},
             "params.width", "width"),
            ("below min",
             {"param_defs": {"width": {"type": "int", "min": 1, "default": 4}},
              "params": {"width": 0}},
             "params.width", "width"),
            ("unknown value",
             {"param_defs": {"width": {"type": "int", "default": 4}},
              "params": {"nope": 1}},
             "params.nope", "nope"),
            ("reference without outer",
             {"param_defs": required, "params": {"width": {"$param": "hidden"}}},
             "params.width", "hidden"),
            ("non-object values",
             {"param_defs": required, "params": [1]},
             "params", "params"),
        )
        for label, kwargs, path, needle in cases:
            with self.subTest(case=label):
                with self.assertRaises(ShapeOpError) as raised:
                    preview_op(source, ["B, N"], **kwargs)
                error = raised.exception
                expected_code = "name" if path == "paramDefs.__proto__" else "param"
                self.assertEqual(error.code, expected_code)
                self.assertEqual(error.path, path)
                self.assertIn(needle, error.message)
        self.assertFalse(self.ops.exists())
        self.assertNotIn(name, registered())
        self.assertNotIn(name, installed_shape_ops())


class _OpsHttpCase(unittest.TestCase):
    """A real loopback server with JSON and raw static helpers."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "model.json"
        self.path.write_text(json.dumps(_model()), encoding="utf-8")
        self.ops = ops_path(self.path)
        self.server = None
        self.conn = None
        self.thread = None
        self._start()

    def _start(self) -> None:
        server = create_server(self.path, port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.server = server
        self.thread = thread
        self.conn = HTTPConnection(
            "127.0.0.1", server.server_address[1], timeout=10
        )

    def _stop(self) -> None:
        if self.conn is not None:
            self.conn.close()
            self.conn = None
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            if self.thread is not None:
                self.thread.join(timeout=5)
            self.server = None
            self.thread = None

    def tearDown(self) -> None:
        self._stop()

    def _request(
        self,
        method: str,
        target: str,
        payload: object = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict]:
        assert self.conn is not None
        body = None
        merged = dict(headers or {})
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            merged.setdefault("Content-Type", "application/json")
        self.conn.request(method, target, body, merged)
        response = self.conn.getresponse()
        return response.status, json.loads(response.read())

    def _get_raw(self, target: str) -> tuple[int, bytes, str]:
        assert self.conn is not None
        self.conn.request("GET", target)
        response = self.conn.getresponse()
        return (
            response.status,
            response.read(),
            response.getheader("Content-Type", ""),
        )

    def _ops_headers(self) -> dict[str, str]:
        return {"Content-Type": "application/json", "X-VariAI-Request": "1"}

    def _post_ops(self, target: str, payload: dict) -> tuple[int, dict]:
        return self._request("POST", target, payload, self._ops_headers())

    def _catalog(self) -> list[dict]:
        status, payload = self._request("GET", "/api/ops")
        self.assertEqual(status, 200)
        return payload["ops"]


class OpsMetadataHttpTests(_OpsHttpCase):
    def test_preview_uses_metadata_and_keeps_params_as_input_names(self) -> None:
        name = "MetaHttpProject"
        source = _source(name, "return (x[0], width)")
        description = "HTTP 预览说明\n第二行"
        model_before = self.path.read_bytes()
        status, payload = self._post_ops(
            "/api/ops/preview",
            {
                "source": source,
                "inputs": ["B, N"],
                "paramDefs": WIDTH_DEFS,
                "description": description,
                "params": {"width": 8},
            },
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(
            payload,
            {"ok": True, "name": name, "params": ["x"], "output": ["B", 8]},
        )
        # params is still the input-name list, never the resolved values.
        self.assertEqual(payload["params"], ["x"])
        # Omitting params applies declared defaults without materialising them.
        status, payload = self._post_ops(
            "/api/ops/preview",
            {
                "source": source,
                "inputs": ["B, N"],
                "paramDefs": WIDTH_DEFS,
                "description": description,
            },
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["output"], ["B", 64])
        self.assertFalse(self.ops.exists())
        self.assertNotIn(name, registered())
        self.assertNotIn(name, self._catalog_names())
        self.assertEqual(self.path.read_bytes(), model_before)

        # dim parameters accept positive integers and single symbols.
        dim_name = "MetaHttpDim"
        status, payload = self._post_ops(
            "/api/ops/preview",
            {
                "source": _source(dim_name, "return (width, x[1])"),
                "inputs": ["N, M"],
                "paramDefs": {"width": {"type": "dim", "default": "W"}},
                "params": {"width": "H"},
            },
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["output"], ["H", "M"])
        status, payload = self._post_ops(
            "/api/ops/preview",
            {
                "source": _source(dim_name, "return (width, x[1])"),
                "inputs": ["N, M"],
                "paramDefs": {"width": {"type": "dim", "default": "W"}},
                "params": {"width": 3},
            },
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["output"], [3, "M"])

        # A legacy body without metadata keeps the exact previous response.
        legacy = "MetaHttpLegacyPreview"
        status, payload = self._post_ops(
            "/api/ops/preview",
            {"source": _source(legacy), "inputs": ["B, N"]},
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(
            payload,
            {"ok": True, "name": legacy, "params": ["x"], "output": ["B"]},
        )
        self.assertFalse(self.ops.exists())
        self.assertNotIn(legacy, registered())

    def _catalog_names(self) -> list[str]:
        return [entry["op"] for entry in self._catalog()]

    def test_preview_reports_meaningful_errors_for_bad_inputs(self) -> None:
        name = "MetaHttpPreviewBad"
        source = _source(name, "return (x[0], width)")
        defs = {"width": {"type": "int", "min": 1, "default": 4}}
        cases = (
            ("bad def type",
             {"paramDefs": {"width": {"type": "bogus"}}},
             400, "param", "paramDefs", "width"),
            ("reserved name",
             {"paramDefs": {"__proto__": {"type": "int", "default": 1}}},
             400, "name", "paramDefs.__proto__", "__proto__"),
            ("long description",
             {"description": "字" * (MAX_TEXT_CHARS + 1)},
             400, "param", "description", "4096"),
            ("null description", {"description": None},
             400, "param", "description", "description"),
            ("number description", {"description": 42},
             400, "param", "description", "description"),
            ("null defs", {"paramDefs": None},
             400, "param", "paramDefs", "paramDefs"),
            ("array defs", {"paramDefs": []},
             400, "param", "paramDefs", "paramDefs"),
            ("null values", {"paramDefs": defs, "params": None},
             400, "param", "params", "params"),
            ("array values", {"paramDefs": defs, "params": [1]},
             400, "param", "params", "params"),
            ("missing required", {"paramDefs": {"width": {"type": "int", "min": 1}}},
             400, "param", "params.width", "width"),
            ("below min", {"paramDefs": defs, "params": {"width": 0}},
             400, "param", "params.width", "width"),
            ("wrong type", {"paramDefs": defs, "params": {"width": "wide"}},
             400, "param", "params.width", "width"),
            ("unknown value", {"paramDefs": defs, "params": {"nope": 1}},
             400, "param", "params.nope", "nope"),
            ("reference without outer",
             {"paramDefs": {"width": {"type": "int"}},
              "params": {"width": {"$param": "hidden"}}},
             400, "param", "params.width", "hidden"),
        )
        for label, extra, status_want, code, path, needle in cases:
            with self.subTest(case=label):
                body = {"source": source, "inputs": ["B, N"], **extra}
                status, payload = self._post_ops("/api/ops/preview", body)
                self.assertEqual(status, status_want, payload)
                self.assertFalse(payload["ok"])
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], code)
                self.assertEqual(issue["path"], path)
                self.assertIn(needle, issue["message"])
        # Unknown top-level request fields are rejected as unknown.
        status, payload = self._post_ops(
            "/api/ops/preview",
            {"source": source, "inputs": ["B, N"], "bogus": 1},
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "unknown-field")
        self.assertEqual(payload["errors"][0]["path"], "bogus")
        self.assertFalse(self.ops.exists())
        self.assertNotIn(name, registered())
        self.assertNotIn(name, self._catalog_names())

    def test_register_persists_metadata_and_catalog_hides_internal_params(self) -> None:
        before = {entry["op"]: entry for entry in catalog()}
        status, payload = self._request("GET", "/api/ops")
        self.assertEqual(status, 200)
        http_before = {entry["op"]: entry for entry in payload["ops"]}
        self.assertEqual(http_before["add"]["origin"], "module")
        for op_name, entry in http_before.items():
            bare = {key: value for key, value in entry.items() if key != "origin"}
            self.assertEqual(bare, before[op_name])

        name = "MetaHttpCatalog"
        source = _source(name, "return (x[0], width)")
        description = "HTTP 注册说明\n第二行"
        model_before = self.path.read_bytes()
        status, payload = self._post_ops(
            "/api/ops",
            {
                "source": source,
                "paramDefs": WIDTH_DEFS,
                "description": description,
                "params": {"width": 12},
            },
        )
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["op"], name)
        names = [entry["op"] for entry in payload["ops"]]
        self.assertEqual(names, sorted(names))
        entry = next(entry for entry in payload["ops"] if entry["op"] == name)
        self.assertEqual(
            entry,
            {
                "op": name,
                "fields": [],
                "paramDefs": WIDTH_DEFS,
                "description": description,
                "origin": "shape",
            },
        )
        self.assertEqual(
            json.loads(self.ops.read_text(encoding="utf-8")),
            {
                "version": 1,
                "ops": [
                    {
                        "name": name,
                        "source": source,
                        "description": description,
                        "paramDefs": WIDTH_DEFS,
                    }
                ],
            },
        )
        self.assertEqual(self.path.read_bytes(), model_before)

        # GET /api/ops exposes the metadata, origin and no params form field.
        catalog_view = {entry["op"]: entry for entry in self._catalog()}
        self.assertEqual(catalog_view[name], entry)
        self.assertEqual(catalog_view["add"]["fields"], before["add"]["fields"])
        after_catalog = {entry["op"]: entry for entry in catalog()}
        self.assertNotIn("origin", after_catalog[name])
        self.assertEqual(after_catalog[name]["paramDefs"], WIDTH_DEFS)
        self.assertEqual(after_catalog[name]["description"], description)

        # A following legacy registration keeps the first definition intact.
        legacy = "MetaHttpLegacyAfter"
        legacy_source = _source(legacy)
        status, payload = self._post_ops("/api/ops", {"source": legacy_source})
        self.assertEqual(status, 200, payload)
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(
            [item["name"] for item in stored["ops"]], [name, legacy]
        )
        self.assertEqual(stored["ops"][0]["paramDefs"], WIDTH_DEFS)
        self.assertEqual(stored["ops"][0]["description"], description)
        self.assertEqual(
            stored["ops"][1], {"name": legacy, "source": legacy_source}
        )

        # A fresh server reloads the metadata from the sidecar.
        self._stop()
        self._start()
        reloaded = {entry["op"]: entry for entry in self._catalog()}
        self.assertIn(name, reloaded)
        self.assertEqual(reloaded[name]["origin"], "shape")
        self.assertEqual(reloaded[name]["fields"], [])
        self.assertEqual(reloaded[name]["paramDefs"], WIDTH_DEFS)
        self.assertEqual(reloaded[name]["description"], description)
        self.assertIn(legacy, reloaded)
        status, _ = self._request("GET", "/api/model")
        self.assertEqual(status, 200)

    def test_register_rejects_bad_metadata_and_values_atomically(self) -> None:
        keep = "MetaHttpAtomicKeep"
        keep_source = _source(keep, "return (x[0], width)")
        keep_defs = {"width": {"type": "int", "min": 1, "default": 4}}
        status, payload = self._post_ops(
            "/api/ops",
            {"source": keep_source, "paramDefs": keep_defs, "description": "保留"},
        )
        self.assertEqual(status, 200, payload)
        before = self.ops.read_bytes()
        model_before = self.path.read_bytes()
        names_before = self._catalog_names()
        bad = "MetaHttpAtomicBad"
        bad_source = _source(bad, "return (x[0], width)")
        cases = (
            ("bad def type",
             {"paramDefs": {"width": {"type": "bogus"}}},
             400, "param", "paramDefs", "width"),
            ("long description",
             {"description": "字" * (MAX_TEXT_CHARS + 1)},
             400, "param", "description", "4096"),
            ("null description", {"description": None},
             400, "param", "description", "description"),
            ("null defs", {"paramDefs": None},
             400, "param", "paramDefs", "paramDefs"),
            ("array defs", {"paramDefs": []},
             400, "param", "paramDefs", "paramDefs"),
            ("null values", {"paramDefs": keep_defs, "params": None},
             400, "param", "params", "params"),
            ("array values", {"paramDefs": keep_defs, "params": [1]},
             400, "param", "params", "params"),
            ("below min", {"paramDefs": keep_defs, "params": {"width": 0}},
             400, "param", "params.width", "width"),
            ("unknown value", {"paramDefs": keep_defs, "params": {"nope": 1}},
             400, "param", "params.nope", "nope"),
            ("missing required sibling",
             {"paramDefs": {"hidden": {"type": "int", "min": 1},
                             "width": {"type": "int", "default": 4}},
              "params": {"width": 8}},
             400, "param", "params.hidden", "hidden"),
        )
        for label, extra, status_want, code, path, needle in cases:
            with self.subTest(case=label):
                status, payload = self._post_ops(
                    "/api/ops", {"source": bad_source, **extra}
                )
                self.assertEqual(status, status_want, payload)
                self.assertFalse(payload["ok"])
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], code)
                self.assertEqual(issue["path"], path)
                self.assertIn(needle, issue["message"])
                self.assertEqual(self.ops.read_bytes(), before)
                self.assertEqual(self.path.read_bytes(), model_before)
                self.assertNotIn(bad, registered())
                self.assertNotIn(bad, installed_shape_ops())
                self.assertEqual(self._catalog_names(), names_before)
        # Unknown request fields and syntax failures also leave state alone.
        status, payload = self._post_ops(
            "/api/ops", {"source": bad_source, "bogus": 1}
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "unknown-field")
        status, payload = self._post_ops(
            "/api/ops", {"source": _source(bad, "return x[0] + 1")}
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["errors"][0]["code"], "shape")
        self.assertEqual(self.ops.read_bytes(), before)
        self.assertEqual(self.path.read_bytes(), model_before)
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(stored["ops"][0]["description"], "保留")
        self.assertEqual(stored["ops"][0]["paramDefs"], keep_defs)

    def test_register_allows_required_param_definition_without_values(self) -> None:
        name = "MetaHttpRequired"
        defs = {"hidden": {"type": "int", "min": 1}}
        source = _source(name, "return (x[0], hidden)")
        status, payload = self._post_ops(
            "/api/ops",
            {
                "source": source,
                "paramDefs": defs,
                "description": "必填参数由实例提供",
            },
        )
        self.assertEqual(status, 200, payload)
        entry = next(item for item in payload["ops"] if item["op"] == name)
        self.assertEqual(entry["paramDefs"], defs)
        self.assertEqual(entry["fields"], [])
        self.assertEqual(entry["origin"], "shape")
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(stored["ops"][0]["paramDefs"], defs)
        self.assertNotIn("params", stored["ops"][0])

        # An explicit empty preview mapping is "no values", not an instance.
        empty = "MetaHttpRequiredEmpty"
        status, payload = self._post_ops(
            "/api/ops",
            {
                "source": _source(empty, "return (x[0], hidden)"),
                "paramDefs": defs,
                "description": "",
                "params": {},
            },
        )
        self.assertEqual(status, 200, payload)
        self.assertIn(empty, self._catalog_names())

        # Preview still needs the required value to resolve an instance.  Use
        # an unregistered name: previewing an installed op name is op-exists.
        preview = "MetaHttpRequiredPreview"
        preview_source = _source(preview, "return (x[0], hidden)")
        status, payload = self._post_ops(
            "/api/ops/preview",
            {"source": preview_source, "inputs": ["B, N"], "paramDefs": defs},
        )
        self.assertEqual(status, 400, payload)
        self.assertEqual(payload["errors"][0]["path"], "params.hidden")
        self.assertIn("hidden", payload["errors"][0]["message"])
        status, payload = self._post_ops(
            "/api/ops/preview",
            {
                "source": preview_source,
                "inputs": ["B, N"],
                "paramDefs": defs,
                "params": {"hidden": 5},
            },
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["output"], ["B", 5])

        # Definition with empty metadata is accepted and stays minimal.
        plain = "MetaHttpEmptyMeta"
        plain_source = _source(plain)
        status, payload = self._post_ops(
            "/api/ops",
            {
                "source": plain_source,
                "paramDefs": {},
                "description": "",
            },
        )
        self.assertEqual(status, 200, payload)
        entry = next(item for item in payload["ops"] if item["op"] == plain)
        self.assertEqual(
            entry,
            {"op": plain, "fields": [], "origin": "shape"},
        )
        plain_stored = next(
            item
            for item in json.loads(self.ops.read_text(encoding="utf-8"))["ops"]
            if item["name"] == plain
        )
        self.assertEqual(plain_stored, {"name": plain, "source": plain_source})


class StaticMetadataAssetTests(_OpsHttpCase):
    def test_new_metadata_static_assets_exist_and_are_served(self) -> None:
        for name, expected_type in NEW_STATIC_ASSETS:
            with self.subTest(asset=name):
                asset = STATIC_ROOT / name
                self.assertTrue(asset.is_file(), f"missing static asset {name}")
                status, body, content_type = self._get_raw("/" + name)
                self.assertEqual(status, 200)
                self.assertTrue(body, f"empty static asset {name}")
                self.assertIn(expected_type, content_type)
                self.assertEqual(body, asset.read_bytes())

    def test_shell_and_app_wire_the_new_assets(self) -> None:
        html = (STATIC_ROOT / "index.html").read_text(encoding="utf-8")
        app = (STATIC_ROOT / "app.mjs").read_text(encoding="utf-8")
        for asset in ("meta-editor.css", "note-tips.css", "param-schema.mjs"):
            self.assertTrue((STATIC_ROOT / asset).is_file(), asset)
        self.assertIn("meta-editor.css", html)
        self.assertIn("note-tips.css", html)
        self.assertIn("meta-editor.mjs", app)
        self.assertIn("note-tips.mjs", app)


class DescriptionFastPathTests(_OpsHttpCase):
    def test_description_only_put_skips_full_document_load(self) -> None:
        status, payload = self._request("GET", "/api/model")
        self.assertEqual(status, 200)
        doc = payload["doc"]
        doc["variables"]["x"]["description"] = "变量说明\n第二行"
        with mock.patch.object(Document, "load", wraps=Document.load) as loader:
            status, payload = self._request("PUT", "/api/model", doc)
        self.assertEqual(status, 200, payload)
        self.assertEqual(
            payload["doc"]["variables"]["x"]["description"], "变量说明\n第二行"
        )
        self.assertEqual(payload["shapes"]["x"], ["B", "N"])
        self.assertEqual(loader.call_count, 0)
        self.assertEqual(self.path.read_bytes(), self.path.read_bytes())

        # A non-description edit still takes the full Document.load path.
        changed = payload["doc"]
        changed["variables"]["y"] = {"dtype": "float32", "shape": ["B"]}
        with mock.patch.object(Document, "load", wraps=Document.load) as loader:
            status, payload = self._request("PUT", "/api/model", changed)
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["shapes"]["y"], ["B"])
        self.assertGreaterEqual(loader.call_count, 1)

    def test_bad_description_fast_path_error_keeps_old_state(self) -> None:
        status, payload = self._request("GET", "/api/model")
        self.assertEqual(status, 200)
        before = payload["doc"]
        broken = json.loads(json.dumps(before))
        broken["variables"]["x"]["description"] = "字" * (MAX_TEXT_CHARS + 1)
        status, payload = self._request("PUT", "/api/model", broken)
        self.assertEqual(status, 400, payload)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["errors"])
        joined = " ".join(error.get("message", "") for error in payload["errors"])
        self.assertIn("4096", joined)
        status, current = self._request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertEqual(current["doc"], before)

    def test_null_or_non_string_description_is_rejected(self) -> None:
        status, payload = self._request("GET", "/api/model")
        self.assertEqual(status, 200)
        before = payload["doc"]
        for bad in (None, 7, ["text"]):
            with self.subTest(bad=bad):
                attempt = json.loads(json.dumps(before))
                attempt["variables"]["x"]["description"] = bad
                status, payload = self._request("PUT", "/api/model", attempt)
                self.assertEqual(status, 400, payload)
                self.assertFalse(payload["ok"])
                self.assertTrue(payload["errors"])
        status, current = self._request("GET", "/api/model")
        self.assertEqual(current["doc"], before)


class NativeCliMetadataTests(unittest.TestCase):
    """The packaged `check` path must load parameterized shape definitions."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)

    def _run_check(self, path: Path) -> tuple[int, dict, str, str]:
        from desktop import launcher

        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = launcher.main(["check", str(path)])
        stdout, stderr = out.getvalue(), err.getvalue()
        self.assertNotIn("Traceback", stdout + stderr)
        return code, json.loads(stdout), stdout, stderr

    def test_check_loads_parameterized_defs_and_instance_params(self) -> None:
        name = "MetaCliProject"
        path = self.dir / "model.json"
        model = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "N"]},
                "y": {"dtype": "float32"},
                "z": {"dtype": "float32"},
            },
            "modules": {
                "tuned": {
                    "op": name,
                    "inputs": ["x"],
                    "outputs": ["y"],
                    "params": {"width": 8},
                },
                "defaults": {
                    "op": name,
                    "inputs": ["x"],
                    "outputs": ["z"],
                },
            },
        }
        path.write_text(json.dumps(model, ensure_ascii=False), encoding="utf-8")
        defs = {
            "width": {
                "type": "int",
                "min": 1,
                "default": 64,
                "description": "投影宽度",
            }
        }
        ops_file = ops_path(path)
        ops_file.write_text(
            json.dumps(
                {
                    "version": 1,
                    "ops": [
                        {
                            "name": name,
                            "source": _source(name, "return (x[0], width)"),
                            "description": "CLI 参数化算子",
                            "paramDefs": defs,
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        before = ops_file.read_bytes()
        code, envelope, _, _ = self._run_check(path)
        self.assertEqual(code, 0, envelope)
        self.assertTrue(envelope["ok"], envelope)
        self.assertEqual(envelope["issues"], [])
        self.assertEqual(envelope["shapes"]["y"], ["B", 8])
        self.assertEqual(envelope["shapes"]["z"], ["B", 64])
        self.assertEqual(ops_file.read_bytes(), before)

    def test_check_reports_bad_parameter_metadata_from_the_sidecar(self) -> None:
        path = self.dir / "model.json"
        path.write_text(json.dumps(_model()), encoding="utf-8")
        bad = "MetaCliBad"
        ops_file = ops_path(path)
        ops_file.write_text(
            json.dumps(
                {
                    "version": 1,
                    "ops": [
                        {
                            "name": bad,
                            "source": _source(bad, "return (x[0], width)"),
                            "paramDefs": {"width": {"type": "bogus"}},
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        code, envelope, _, _ = self._run_check(path)
        self.assertNotEqual(code, 0)
        self.assertFalse(envelope["ok"])
        self.assertTrue(envelope["issues"])
        issue = envelope["issues"][0]
        self.assertIn("width", issue["message"])
        self.assertIn("paramDefs", issue["message"])
        self.assertIn(".ops.json", issue["path"])
        self.assertNotIn(bad, installed_shape_ops())


if __name__ == "__main__":
    unittest.main()
