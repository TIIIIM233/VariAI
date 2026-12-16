"""Independent layout sidecar storage and the /api/layout protocol.

Throwaway temporary models only; this never touches the real examples/model.json.
"""

from __future__ import annotations

import contextlib
import copy
import json
import os
import socket
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

from vari_ai.app import layout_store
from vari_ai.app.server import create_server


MODEL = {
    "version": 2,
    "variables": {
        "输入": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
        "out": {"dtype": "float32", "shape": ["B", "N"]},
        "tmp": {"dtype": "float32"},
    },
    "modules": {
        "a": {"op": "add", "inputs": ["输入", "输入"], "outputs": ["tmp"]},
        "组": {
            "variables": {"inner": {"dtype": "float32"}},
            "modules": {
                "n": {"op": "add", "inputs": ["输入", "y"], "outputs": ["out"]}
            },
        },
    },
}

P_ROOT_A = json.dumps(["module", "a"], ensure_ascii=False)
P_ROOT_VAR = json.dumps(["variable", "输入"], ensure_ascii=False)
P_SUBGRAPH = json.dumps(["subgraph", "组"], ensure_ascii=False)
P_NESTED_N = json.dumps(["组", "module", "n"], ensure_ascii=False)
P_INNER = json.dumps(["组", "variable", "inner"], ensure_ascii=False)
P_INHERITED = json.dumps(["组", "variable", "输入"], ensure_ascii=False)
P_NESTED_Y = json.dumps(["组", "variable", "y"], ensure_ascii=False)
P_GHOST = json.dumps(["module", "ghost"], ensure_ascii=False)
P_GHOST_SCOPE = json.dumps(["missing", "module", "n"], ensure_ascii=False)
P_BAD_KIND = json.dumps(["组", "subgraph", "n"], ensure_ascii=False)

E_A0 = json.dumps([[], "a", "inputs", 0, "输入"], ensure_ascii=False)
E_A1 = json.dumps([[], "a", "inputs", 1, "输入"], ensure_ascii=False)
E_OUT = json.dumps([["组"], "n", "outputs", 0, "out"], ensure_ascii=False)
E_N_IN0 = json.dumps([["组"], "n", "inputs", 0, "输入"], ensure_ascii=False)
E_N_IN1 = json.dumps([["组"], "n", "inputs", 1, "y"], ensure_ascii=False)
E_SUBGRAPH = json.dumps([[], "组", "inputs", 0, "输入"], ensure_ascii=False)
E_STALE_INDEX = json.dumps([[], "a", "inputs", 9, "输入"], ensure_ascii=False)
E_STALE_VAR = json.dumps([[], "a", "inputs", 0, "y"], ensure_ascii=False)
E_GHOST_MODULE = json.dumps([[], "ghost", "inputs", 0, "输入"], ensure_ascii=False)
E_GHOST_VAR = json.dumps([[], "a", "inputs", 2, "输入"], ensure_ascii=False)


def model_text(doc=None):
    return json.dumps(doc if doc is not None else MODEL, ensure_ascii=False)


def start_server(path: Path):
    server = create_server(path, port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    conn = HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
    return server, thread, conn


def stop_server(server, thread, conn) -> None:
    with contextlib.suppress(Exception):
        conn.close()
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)


class LayoutPathAndFingerprintTests(unittest.TestCase):
    def test_layout_path_is_model_layout_sidecar(self) -> None:
        self.assertEqual(
            layout_store.layout_path(Path("/tmp/demo/model.json")),
            Path("/tmp/demo/model.layout.json"),
        )
        self.assertEqual(
            layout_store.layout_path(Path("/tmp/demo/model")),
            Path("/tmp/demo/model.layout.json"),
        )

    @staticmethod
    def fp(doc):
        return layout_store.model_fingerprint(model_text(doc))

    def test_fingerprint_is_stable_and_structure_sensitive(self) -> None:
        base = {
            "version": 2,
            "variables": {"输入": {}, "父": {}},
            "modules": {
                "a": {"op": "add", "inputs": ["输入", "输入"], "outputs": []},
                "组": {
                    "variables": {"inner": {}},
                    "modules": {
                        "n": {"op": "add", "inputs": ["inner", "父"], "outputs": []}
                    },
                },
            },
        }
        fp_a = self.fp(base)
        self.assertTrue(fp_a.startswith("sha256:"))
        self.assertEqual(self.fp(base), fp_a)
        self.assertEqual(
            layout_store.model_fingerprint(json.dumps(base, ensure_ascii=True)),
            fp_a,
        )
        changed = copy.deepcopy(base)
        changed["variables"]["输入"]["dtype"] = "float64"
        changed["modules"]["a"]["op"] = "mul"
        self.assertEqual(self.fp(changed), fp_a)
        mutations = (
            lambda d: d["variables"].update({"y": {}}),
            lambda d: d["variables"].pop("父"),
            lambda d: d["modules"].pop("a"),
            lambda d: d["modules"]["组"]["modules"]["n"]["inputs"].reverse(),
            lambda d: d["modules"]["a"].update({"inputs": ["输入"]}),
            lambda d: d["modules"]["组"]["modules"].pop("n"),
            lambda d: d["modules"]["组"]["variables"].update({"another": {}}),
        )
        for mutate in mutations:
            variant = copy.deepcopy(base)
            mutate(variant)
            self.assertNotEqual(self.fp(variant), fp_a)
        as_leaf = copy.deepcopy(base)
        as_leaf["modules"]["组"] = {"op": "add", "inputs": [], "outputs": []}
        self.assertNotEqual(self.fp(as_leaf), fp_a)


class LayoutStoreFileTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.model = self.dir / "model.json"
        self.model.write_text(model_text(), encoding="utf-8")
        self.text = self.model.read_text(encoding="utf-8")
        self.layout = layout_store.layout_path(self.model)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def write_payload(self, payload) -> None:
        self.layout.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    def valid_payload(self, **overrides):
        payload = {
            "version": 1,
            "model": layout_store.model_fingerprint(self.text),
            "positions": {P_ROOT_A: {"x": -20, "y": 10}},
            "edgeStyles": {E_A0: {"mode": "elbow", "points": [{"x": -1.5, "y": 2}]}},
        }
        payload.update(overrides)
        return payload

    def test_missing_file_loads_empty_without_warning(self) -> None:
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(data["positions"], {})
        self.assertEqual(data["edgeStyles"], {})
        self.assertEqual(data["warning"], "")
        self.assertEqual(data["version"], layout_store.LAYOUT_VERSION)

    def test_corrupt_json_falls_back_with_warning(self) -> None:
        self.layout.write_text("{ this is not valid json", encoding="utf-8")
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(data["positions"], {})
        self.assertEqual(data["edgeStyles"], {})
        self.assertIn("损坏", data["warning"])

    def test_bad_version_is_ignored_with_warning(self) -> None:
        for version in (999, 0, True, "1", None):
            self.write_payload(self.valid_payload(version=version))
            data = layout_store.load_layout(self.model, self.text)
            self.assertEqual(data["positions"], {})
            self.assertEqual(data["edgeStyles"], {})
            self.assertIn("版本", data["warning"])

    def test_invalid_shape_or_missing_fingerprint_is_not_trusted(self) -> None:
        payloads = (
            [],
            self.valid_payload(model="not-a-fingerprint"),
            self.valid_payload(model=""),
            self.valid_payload(model=None),
            self.valid_payload(positions=[]),
            self.valid_payload(edgeStyles=[]),
            self.valid_payload(positions={"bad": "not-a-point"}, edgeStyles=[]),
        )
        for payload in payloads:
            self.layout.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            data = layout_store.load_layout(self.model, self.text)
            self.assertEqual(data["positions"], {}, payload)
            self.assertEqual(data["edgeStyles"], {}, payload)
            self.assertTrue(data["warning"], payload)

    def test_load_checks_model_fingerprint_and_drops_stale_layout(self) -> None:
        self.layout.write_text(json.dumps(self.valid_payload(), ensure_ascii=False), encoding="utf-8")
        changed = copy.deepcopy(MODEL)
        changed["variables"]["extra"] = {"dtype": "float32"}
        data = layout_store.load_layout(self.model, model_text(changed))
        self.assertEqual(data["positions"], {})
        self.assertEqual(data["edgeStyles"], {})
        self.assertIn("模型结构", data["warning"])

    def test_load_keeps_good_entries_and_drops_bad_values(self) -> None:
        payload = self.valid_payload(
            positions={
                P_ROOT_A: {"x": -20, "y": 10, "unexpected": "stripped"},
                P_ROOT_VAR: {"x": -1, "y": 2},
                P_SUBGRAPH: {"x": 3, "y": 4},
                P_NESTED_N: {"x": 5, "y": 6},
                P_INNER: {"x": 1, "y": 2},
                P_INHERITED: {"x": 7, "y": 8},
                P_NESTED_Y: {"x": 9, "y": 10},
                P_GHOST: {"x": 1, "y": 1},
                P_GHOST_SCOPE: {"x": 1, "y": 1},
                P_BAD_KIND: {"x": 1, "y": 1},
                "not-a-key": {"x": 1, "y": 1},
                json.dumps(["module", "a", "x"], ensure_ascii=False): {"x": 1, "y": 1},
                json.dumps(["module", 5], ensure_ascii=False): {"x": 1, "y": 1},
                "missing": {"x": 1, "y": 2},
                "bool": {"x": True, "y": 2},
                "string": {"x": "1", "y": 2},
                "no-y": {"x": 1},
                "nan": {"x": float("nan"), "y": 2},
                "inf": {"x": float("inf"), "y": 2},
                "array": [1, 2],
            },
            edgeStyles={
                E_A0: {"mode": "elbow", "points": [{"x": -1.5, "y": 2, "extra": 1}]},
                E_A1: {"mode": "straight"},
                E_OUT: {"mode": "curve", "points": []},
                E_N_IN0: {"mode": "elbow", "points": [{"x": 3, "y": 4}]},
                E_N_IN1: {"mode": "straight", "points": []},
                E_SUBGRAPH: {"mode": "elbow", "points": []},
                E_STALE_INDEX: {"mode": "curve"},
                E_STALE_VAR: {"mode": "curve"},
                E_GHOST_MODULE: {"mode": "straight"},
                E_GHOST_VAR: {"mode": "straight"},
                json.dumps([["missing"], "n", "inputs", 0, "输入"], ensure_ascii=False): {"mode": "elbow"},
                json.dumps([["组"], "n", "outputs", 1, "out"], ensure_ascii=False): {"mode": "elbow"},
                json.dumps([["组"], "n", "outputs", 0, "y"], ensure_ascii=False): {"mode": "elbow"},
                "bad-edge": {"mode": "elbow"},
            },
        )
        self.layout.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(
            set(data["positions"].keys()),
            {P_ROOT_A, P_ROOT_VAR, P_SUBGRAPH, P_NESTED_N, P_INNER, P_INHERITED, P_NESTED_Y},
        )
        self.assertEqual(data["positions"][P_ROOT_A], {"x": -20, "y": 10})
        self.assertEqual(data["positions"][P_INHERITED], {"x": 7, "y": 8})
        self.assertEqual(data["positions"][P_NESTED_N], {"x": 5, "y": 6})
        self.assertEqual(data["positions"][P_SUBGRAPH], {"x": 3, "y": 4})
        for bad in ("nan", "inf", "string", "bool", "no-y", "array", "not-a-key"):
            self.assertNotIn(bad, data["positions"])
        self.assertEqual(
            set(data["edgeStyles"].keys()),
            {E_A0, E_A1, E_OUT, E_N_IN0, E_N_IN1, E_SUBGRAPH},
        )
        self.assertEqual(
            data["edgeStyles"][E_A0],
            {"mode": "elbow", "points": [{"x": -1.5, "y": 2}]},
        )
        self.assertEqual(data["edgeStyles"][E_A1], {"mode": "straight"})
        self.assertEqual(data["edgeStyles"][E_SUBGRAPH], {"mode": "elbow", "points": []})
        self.assertEqual(data["model"], layout_store.model_fingerprint(self.text))
        self.assertEqual(data["warning"], "")

    def test_load_returns_untrusted_styles_dropped(self) -> None:
        payload = self.valid_payload(
            edgeStyles={
                E_A0: {"mode": "bogus"},
                E_A1: {"mode": "elbow", "points": [[1, 2]]},
                E_OUT: {"mode": "curve", "points": [{"x": 1, "y": float("nan")}]},
                E_N_IN0: {"mode": "straight", "points": "nope"},
                E_N_IN1: "not-an-object",
                E_SUBGRAPH: {"mode": "auto", "points": []},
            },
        )
        self.layout.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(data["edgeStyles"], {})

    def test_save_writes_versioned_sidecar_with_only_known_fields(self) -> None:
        positions = {
            P_ROOT_A: {"x": -20, "y": 10, "bad": 1},
            P_NESTED_N: {"x": 0.5, "y": -3.25},
            P_SUBGRAPH: {"x": -100, "y": -200},
            P_INHERITED: {"x": 1, "y": 2},
            P_GHOST: {"x": 1, "y": 1},
            "not-a-key": {"x": 1, "y": 1},
        }
        styles = {
            E_A0: {"mode": "elbow", "points": [{"x": -2, "y": 3}], "extra": True},
            E_A1: {"mode": "straight", "points": []},
            E_STALE_INDEX: {"mode": "curve", "points": []},
            E_GHOST_MODULE: {"mode": "elbow"},
        }
        result = layout_store.save_layout(self.model, self.text, positions, styles)
        self.assertTrue(result["ok"])
        self.assertTrue(result["saved"])
        self.assertFalse(result["cleared"])
        self.assertEqual(result["warning"], "")
        self.assertTrue(self.layout.exists())
        data = json.loads(self.layout.read_text(encoding="utf-8"))
        self.assertEqual(set(data.keys()), {"version", "model", "positions", "edgeStyles"})
        self.assertEqual(data["version"], 1)
        self.assertEqual(data["model"], layout_store.model_fingerprint(self.text))
        self.assertEqual(
            set(data["positions"].keys()),
            {P_ROOT_A, P_NESTED_N, P_SUBGRAPH, P_INHERITED},
        )
        self.assertEqual(data["positions"][P_ROOT_A], {"x": -20, "y": 10})
        self.assertEqual(set(data["edgeStyles"].keys()), {E_A0, E_A1})
        self.assertEqual(
            data["edgeStyles"][E_A0],
            {"mode": "elbow", "points": [{"x": -2, "y": 3}]},
        )
        self.assertFalse((self.dir / "model.layout.json.tmp").exists())
        self.assertIn("输入", self.layout.read_text(encoding="utf-8"))

    def test_existing_tmp_file_is_preserved_and_atomic_write_is_unique(self) -> None:
        legacy_tmp = self.dir / (self.layout.name + ".tmp")
        legacy_tmp.write_text("keep me", encoding="utf-8")
        result = layout_store.save_layout(
            self.model, self.text, {P_ROOT_A: {"x": 1, "y": 2}}, {}
        )
        self.assertTrue(result["saved"])
        self.assertEqual(legacy_tmp.read_text(encoding="utf-8"), "keep me")
        leftovers = [p.name for p in self.dir.iterdir() if p.name.endswith(".tmp")]
        self.assertEqual(leftovers, [legacy_tmp.name])

    def test_identical_layout_save_is_noop(self) -> None:
        positions = {P_ROOT_A: {"x": -1, "y": 2}}
        styles = {E_A0: {"mode": "elbow", "points": []}}
        first = layout_store.save_layout(self.model, self.text, positions, styles)
        self.assertTrue(first["saved"])
        before = self.layout.read_bytes()
        second = layout_store.save_layout(self.model, self.text, positions, styles)
        self.assertTrue(second["ok"])
        self.assertFalse(second["saved"])
        self.assertTrue(second["noop"])
        self.assertEqual(self.layout.read_bytes(), before)

    def test_save_empty_with_no_existing_file_is_noop(self) -> None:
        result = layout_store.save_layout(self.model, self.text, {}, {})
        self.assertTrue(result["ok"])
        self.assertFalse(result["saved"])
        self.assertTrue(result.get("noop"))
        self.assertFalse(self.layout.exists())

    def test_save_empty_clears_a_previously_saved_file(self) -> None:
        layout_store.save_layout(
            self.model, self.text, {P_ROOT_A: {"x": 1, "y": 2}}, {}
        )
        self.assertTrue(self.layout.exists())
        result = layout_store.save_layout(self.model, self.text, {}, {})
        self.assertTrue(result["ok"])
        self.assertTrue(result["cleared"])
        self.assertFalse(result["saved"])
        self.assertFalse(self.layout.exists())

    def test_save_empty_does_not_delete_corrupt_or_unknown_file(self) -> None:
        contents = (
            b"{ not json",
            b"[1, 2, 3]",
            json.dumps({"version": 999, "positions": {}, "edgeStyles": {}}).encode(),
            json.dumps({"version": 1, "model": "unknown", "positions": {}, "edgeStyles": {}}).encode(),
            b"{unrelated: file}",
        )
        for content in contents:
            self.layout.write_bytes(content)
            result = layout_store.save_layout(self.model, self.text, {}, {})
            self.assertTrue(result["ok"], content)
            self.assertFalse(result["cleared"], content)
            self.assertFalse(result["saved"], content)
            self.assertTrue(result["warning"], content)
            self.assertEqual(self.layout.read_bytes(), content)

    def test_nonempty_save_recovers_a_corrupt_file(self) -> None:
        self.layout.write_text("{broken", encoding="utf-8")
        result = layout_store.save_layout(
            self.model, self.text, {P_ROOT_A: {"x": 1, "y": 2}}, {}
        )
        self.assertTrue(result["ok"])
        data = json.loads(self.layout.read_text(encoding="utf-8"))
        self.assertEqual(data["positions"], {P_ROOT_A: {"x": 1, "y": 2}})

    def test_save_rejects_non_object_collections_and_non_text_model(self) -> None:
        for positions, styles in (([], {}), ({}, []), (None, {}), ({}, None)):
            result = layout_store.save_layout(self.model, self.text, positions, styles)
            self.assertFalse(result["ok"])
            self.assertTrue(result["warning"])
            self.assertFalse(self.layout.exists())
        result = layout_store.save_layout(self.model, None, {}, {})
        self.assertFalse(result["ok"])

    def test_oversized_file_is_rejected_without_reading(self) -> None:
        padding = "x" * (layout_store.MAX_LAYOUT_BYTES + 100)
        oversized = {
            "version": 1,
            "model": layout_store.model_fingerprint(self.text),
            "positions": {},
            "edgeStyles": {E_A0: {"mode": "elbow", "pad": padding}},
        }
        self.layout.write_text(json.dumps(oversized), encoding="utf-8")
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(data["positions"], {})
        self.assertEqual(data["edgeStyles"], {})
        self.assertIn("过大", data["warning"])
        before = self.layout.read_bytes()
        result = layout_store.save_layout(self.model, self.text, {}, {})
        self.assertFalse(result["cleared"])
        self.assertTrue(result["warning"])
        self.assertEqual(self.layout.read_bytes(), before)

    def test_too_deep_json_is_rejected_without_recursion_error(self) -> None:
        depth = layout_store.MAX_LAYOUT_DEPTH + 5
        nested = "[" * depth + "0" + "]" * depth
        text = '{"version": 1, "model": "sha256:abc", "positions": {"x": ' + nested + '}, "edgeStyles": {}}'
        self.layout.write_text(text, encoding="utf-8")
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(data["positions"], {})
        self.assertEqual(data["edgeStyles"], {})
        self.assertIn("层级", data["warning"])

    def test_non_utf8_and_directory_layout_are_harmless(self) -> None:
        self.layout.write_bytes(b"\xff\xfe\x00broken")
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(data["positions"], {})
        self.assertIn("编码", data["warning"])
        self.layout.unlink()
        self.layout.mkdir()
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(data["positions"], {})
        self.assertTrue(data["warning"])
        result = layout_store.save_layout(self.model, self.text, {P_ROOT_A: {"x": 1, "y": 2}}, {})
        self.assertFalse(result["ok"])
        self.assertTrue(result["warning"])
        self.assertTrue(self.layout.is_dir())
        before = list(self.dir.iterdir())
        result = layout_store.save_layout(self.model, self.text, {}, {})
        self.assertTrue(result["warning"])
        self.assertFalse(result["cleared"])
        self.assertEqual(list(self.dir.iterdir()), before)

    def test_symlinked_layout_is_neither_read_nor_written_nor_deleted(self) -> None:
        victim = self.dir / "victim.json"
        victim_payload = json.dumps(self.valid_payload()).encode("utf-8")
        victim.write_bytes(victim_payload)
        try:
            os.symlink(victim, self.layout)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(f"symlink unavailable: {exc}")
        data = layout_store.load_layout(self.model, self.text)
        self.assertEqual(data["positions"], {})
        self.assertTrue(data["warning"])
        self.assertEqual(victim.read_bytes(), victim_payload)
        result = layout_store.save_layout(self.model, self.text, {P_ROOT_A: {"x": 1, "y": 2}}, {})
        self.assertFalse(result["ok"])
        self.assertTrue(result["warning"])
        self.assertTrue(self.layout.is_symlink())
        self.assertEqual(victim.read_bytes(), victim_payload)
        result = layout_store.save_layout(self.model, self.text, {}, {})
        self.assertFalse(result["cleared"])
        self.assertTrue(result["warning"])
        self.assertTrue(self.layout.is_symlink())
        self.assertEqual(victim.read_bytes(), victim_payload)

    def test_write_failure_degrades_to_warning_without_touching_existing_sidecar(self) -> None:
        layout_store.save_layout(self.model, self.text, {P_ROOT_A: {"x": 1, "y": 2}}, {})
        before = self.layout.read_bytes()
        with mock.patch.object(layout_store, "_atomic_write", side_effect=OSError("disk full")):
            result = layout_store.save_layout(self.model, self.text, {P_ROOT_A: {"x": 9, "y": 9}}, {})
        self.assertFalse(result["ok"])
        self.assertTrue(result["warning"])
        self.assertEqual(self.layout.read_bytes(), before)


class LayoutHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "model.json"
        self.path.write_text(model_text(), encoding="utf-8")
        self.server, self.thread, self.conn = start_server(self.path)
        self.sidecar = self.path.with_suffix(".layout.json")

    def tearDown(self) -> None:
        stop_server(self.server, self.thread, self.conn)
        self.tmp.cleanup()

    def request(self, method, target, body=None, headers=None, raw=None):
        merged = dict(headers or {})
        if raw is not None:
            data = raw
        elif body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode("utf-8")
            merged.setdefault("Content-Type", "application/json")
        else:
            data = None
        self.conn.request(method, target, data, merged)
        response = self.conn.getresponse()
        chunk = response.read()
        try:
            payload = json.loads(chunk)
        except (ValueError, TypeError):
            payload = chunk
        return response.status, response, payload

    def json_headers(self, **extra: str):
        headers = {"Content-Type": "application/json", "X-VariAI-Request": "1"}
        headers.update(extra)
        return headers

    def post_layout(self, body, **headers):
        return self.request("POST", "/api/layout", body, self.json_headers(**headers))

    def test_get_model_advertises_layout_support_without_changing_payload_contract(self) -> None:
        status, response, payload = self.request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(response.getheader("X-VariAI-Layout"), "1")
        self.assertEqual(
            set(payload.keys()),
            {"ok", "doc", "shapes", "scope_shapes", "errors", "subgraphs"},
        )
        self.assertNotIn("positions", payload)
        self.assertNotIn("edgeStyles", payload)
        self.assertEqual(payload["doc"]["modules"]["组"]["modules"]["n"]["inputs"][0], "输入")

    def test_get_layout_is_empty_initially(self) -> None:
        status, _, payload = self.request("GET", "/api/layout")
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["positions"], {})
        self.assertEqual(payload["edgeStyles"], {})
        self.assertEqual(payload["warning"], "")
        self.assertEqual(payload["version"], 1)

    def test_post_layout_requires_header_json_and_object_body(self) -> None:
        status, _, _ = self.request("POST", "/api/layout", {"positions": {}, "edgeStyles": {}}, {"Content-Type": "application/json"})
        self.assertEqual(status, 403)
        status, _, _ = self.post_layout({"positions": {}, "edgeStyles": []})
        self.assertEqual(status, 400)
        status, _, _ = self.request("POST", "/api/layout", raw=b"{broken", headers=self.json_headers())
        self.assertEqual(status, 400)
        status, _, _ = self.request("POST", "/api/layout", raw=b"[1,2]", headers=self.json_headers())
        self.assertEqual(status, 400)
        status, _, _ = self.request("POST", "/api/layout", raw=b"{}", headers={"Content-Type": "text/plain", "X-VariAI-Request": "1"})
        self.assertEqual(status, 400)
        status, _, _ = self.request("POST", "/api/layout", {"positions": {}}, self.json_headers())
        self.assertEqual(status, 400)

    def test_cross_origin_layout_post_is_rejected(self) -> None:
        status, _, _ = self.post_layout({"positions": {}, "edgeStyles": {}}, Origin="http://evil.example")
        self.assertEqual(status, 403)

    def test_post_get_round_trip_persists_nested_negative_non_ascii_and_duplicate_ports(self) -> None:
        positions = {
            P_ROOT_A: {"x": -20, "y": 10},
            P_SUBGRAPH: {"x": 5, "y": 6},
            P_NESTED_N: {"x": 5, "y": -3},
            P_INNER: {"x": 1, "y": 2},
            P_INHERITED: {"x": 7, "y": 8},
        }
        styles = {
            E_A0: {"mode": "elbow"},
            E_A1: {"mode": "straight", "points": []},
            E_N_IN0: {"mode": "curve", "points": [{"x": 1, "y": -2}, {"x": 3, "y": 4}]},
            E_N_IN1: {"mode": "elbow", "points": [{"x": -5, "y": 6}]},
            E_SUBGRAPH: {"mode": "elbow", "points": []},
        }
        status, _, payload = self.post_layout({"positions": positions, "edgeStyles": styles})
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertTrue(payload["saved"])
        status, _, got = self.request("GET", "/api/layout")
        self.assertEqual(status, 200)
        self.assertEqual(got["positions"], positions)
        self.assertEqual(got["edgeStyles"], styles)
        self.assertTrue(self.sidecar.exists())
        on_disk = json.loads(self.sidecar.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["version"], 1)
        self.assertEqual(on_disk["model"], layout_store.model_fingerprint(self.server.state.text))
        self.assertIn("输入", self.sidecar.read_text(encoding="utf-8"))

    def test_empty_post_is_noop_then_clears_after_save(self) -> None:
        status, _, payload = self.post_layout({"positions": {}, "edgeStyles": {}})
        self.assertEqual(status, 200)
        self.assertTrue(payload.get("noop"))
        self.assertFalse(self.sidecar.exists())
        self.post_layout({"positions": {P_ROOT_A: {"x": 1, "y": 2}}, "edgeStyles": {E_A0: {"mode": "elbow"}}})
        self.assertTrue(self.sidecar.exists())
        status, _, payload = self.post_layout({"positions": {}, "edgeStyles": {}})
        self.assertEqual(status, 200)
        self.assertTrue(payload["cleared"])
        self.assertFalse(self.sidecar.exists())
        status, _, got = self.request("GET", "/api/layout")
        self.assertEqual(got["positions"], {})
        self.assertEqual(got["edgeStyles"], {})

    def test_corrupt_layout_warns_but_does_not_block_model_and_empty_post_preserves_it(self) -> None:
        self.sidecar.write_text("{ broken layout json", encoding="utf-8")
        status, _, model_payload = self.request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertTrue(model_payload["ok"])
        status, _, layout_payload = self.request("GET", "/api/layout")
        self.assertEqual(status, 200)
        self.assertTrue(layout_payload["warning"])
        self.assertEqual(layout_payload["positions"], {})
        status, _, saved = self.request("POST", "/api/model/save", raw=b"", headers={})
        self.assertEqual(status, 200)
        self.assertTrue(saved["ok"])
        status, _, payload = self.post_layout({"positions": {}, "edgeStyles": {}})
        self.assertEqual(status, 200, payload)
        self.assertFalse(payload["cleared"])
        self.assertTrue(payload["warning"])
        self.assertEqual(self.sidecar.read_text(encoding="utf-8"), "{ broken layout json")

    def test_post_ignores_client_path_and_unrelated_fields(self) -> None:
        before = self.path.read_bytes()
        body = {
            "positions": {P_ROOT_A: {"x": 1, "y": 2}},
            "edgeStyles": {E_A0: {"mode": "elbow", "points": [{"x": 1, "y": 2}]}},
            "path": "../../evil.json",
            "model": "fake-fingerprint",
            "doc": {"version": 2, "variables": {}, "modules": {}},
            "drafts": ["a"],
            "selection": ["a"],
            "zoom": 3,
            "bindings": [],
        }
        status, _, payload = self.post_layout(body)
        self.assertEqual(status, 200, payload)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.sidecar.exists(), True)
        self.assertFalse((self.dir / "evil.json").exists())
        on_disk = json.loads(self.sidecar.read_text(encoding="utf-8"))
        self.assertEqual(set(on_disk.keys()), {"version", "model", "positions", "edgeStyles"})
        self.assertEqual(on_disk["model"], layout_store.model_fingerprint(self.server.state.text))
        self.assertNotEqual(on_disk["model"], "fake-fingerprint")
        self.assertEqual(set(on_disk["edgeStyles"][E_A0].keys()), {"mode", "points"})

    def test_mismatched_model_structure_warns_and_can_be_replaced(self) -> None:
        status, _, payload = self.post_layout({"positions": {P_ROOT_A: {"x": 1, "y": 2}}, "edgeStyles": {}})
        self.assertEqual(status, 200, payload)
        changed = copy.deepcopy(MODEL)
        changed["variables"]["extra"] = {"dtype": "float32"}
        self.path.write_text(model_text(changed), encoding="utf-8")
        new_server, new_thread, new_conn = start_server(self.path)
        try:
            new_conn.request("GET", "/api/layout")
            response = new_conn.getresponse()
            got = json.loads(response.read())
            self.assertEqual(response.status, 200)
            self.assertEqual(got["positions"], {})
            self.assertEqual(got["edgeStyles"], {})
            self.assertIn("模型结构", got["warning"])
            new_conn.request(
                "POST", "/api/layout",
                json.dumps({"positions": {P_ROOT_A: {"x": 9, "y": 9}}, "edgeStyles": {}}, ensure_ascii=False).encode("utf-8"),
                {"Content-Type": "application/json", "X-VariAI-Request": "1"},
            )
            response = new_conn.getresponse()
            saved = json.loads(response.read())
            self.assertEqual(response.status, 200, saved)
            self.assertTrue(saved["saved"])
        finally:
            stop_server(new_server, new_thread, new_conn)
        on_disk = json.loads(self.sidecar.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["model"], layout_store.model_fingerprint(model_text(changed)))

    def test_unwritable_layout_location_degrades_without_blocking_model(self) -> None:
        self.sidecar.mkdir()
        before = self.path.read_bytes()
        status, _, payload = self.post_layout({"positions": {P_ROOT_A: {"x": 1, "y": 2}}, "edgeStyles": {}})
        self.assertEqual(status, 500, payload)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["warning"])
        self.assertEqual(self.path.read_bytes(), before)
        status, _, got = self.request("GET", "/api/layout")
        self.assertEqual(status, 200)
        self.assertTrue(got["warning"])
        self.assertTrue(self.sidecar.is_dir())
        status, _, model_payload = self.request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertTrue(model_payload["ok"])
        status, _, saved = self.request("POST", "/api/model/save", raw=b"", headers={})
        self.assertEqual(status, 200)
        self.assertTrue(saved["ok"])


if __name__ == "__main__":
    unittest.main()
