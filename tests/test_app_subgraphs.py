"""Task 4 service integration: preview/apply, tokens, locks, edit-copy, save/pending."""

from __future__ import annotations

import copy
import json
import socket
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

from vari_ai import subgraph_expand as sx
from vari_ai import subgraph_index as sidx
from vari_ai import subgraph_ports as sp
from vari_ai.app import subgraph_service as svc
from vari_ai import subgraph_store as store
from vari_ai.app.server import AppState, create_server

MOD = "mod_" + "1" * 12


def _leaf(op, inputs, output):
    return {"op": op, "inputs": list(inputs), "outputs": [output]}


# Published source models: a two-input / two-output subgraph block.
M1 = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32"}, "a": {"dtype": "float32"},
        "y": {"dtype": "float32"}, "z": {"dtype": "float32"},
    },
    "modules": {"block": {"variables": {}, "modules": {
        "add1": _leaf("add", ["x", "a"], "y"),
        "mul1": _leaf("mul", ["x", "a"], "z"),
    }}},
}

# v2: mul now reads the new external input gain, so gain is an added input port.
M2 = copy.deepcopy(M1)
M2["variables"]["gain"] = {"dtype": "float32"}
M2["modules"]["block"]["modules"]["mul1"]["inputs"] = ["x", "gain"]

# v3 candidate: mul reads gain+extra, adding a new extra input (for CAS conflict).
M3 = copy.deepcopy(M2)
M3["variables"]["extra"] = {"dtype": "float32"}
M3["modules"]["block"]["modules"]["mul1"]["inputs"] = ["gain", "extra"]

# Snapshot-identical to M1 but a renamed display port, for metadata-only upgrade.
M1_RENAME = copy.deepcopy(M1)


def _definition(model, *, seed, previous=None, port_map=None, names=None, order=None):
    built = sp.build_snapshot(model, [], "block")
    cands = built["candidates"]
    args = {}
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        default = [c["key"] for c in cands if c["direction"] == direction]
        keys = default if order is None else order
        args[list_key] = [{"key": k, "name": (names or {}).get(k, k)} for k in keys]
    iface = sp.build_interface(cands, seed=seed, previous_ports=previous,
                               port_map=port_map or {}, **args)
    snapshot = built["snapshot"]
    ops = sx.collect_ops(snapshot)
    definition = {
        "snapshot": snapshot,
        "interface": iface["interface"],
        "dependencies": [],
        "ops": ops,
    }
    return {
        "definition": definition,
        "interface": iface["interface"],
        "port_origins": iface["port_origins"],
        "semantic": sp.semantic_digest(definition, iface["port_origins"]),
        "definitionDigest": sp.definition_digest(definition),
    }


def _ids(interface):
    return {p["name"]: p["portId"] for k in ("inputs", "outputs") for p in interface[k]}


def seed_library(root):
    """Publish v1 (M1) and v2 (M2); return (module_id, v1_record, v2_record, defs)."""
    d1 = _definition(M1, seed="seed-v1")
    r1 = store.publish_version(root, module_id=MOD, expected_latest=0,
        expected_digest=d1["definitionDigest"], expected_semantic=d1["semantic"],
        build=lambda lib: {"moduleName": "Block", "category": "cat",
                           "definition": copy.deepcopy(d1["definition"]),
                           "semanticDigest": d1["semantic"]})
    old = _ids(d1["interface"])
    d2 = _definition(M2, seed="seed-v2", previous=d1["interface"],
                    port_map={"x": old["x"], "a": old["a"], "y": old["y"], "z": old["z"]})
    r2 = store.publish_version(root, module_id=MOD, expected_latest=1,
        expected_digest=d2["definitionDigest"], expected_semantic=d2["semantic"],
        build=lambda lib: {"moduleName": "Block", "category": "cat",
                           "definition": copy.deepcopy(d2["definition"]),
                           "semanticDigest": d2["semantic"]})
    return MOD, r1["version"], r2["version"], (d1, d2)


# Empty editing target: root externals x, gain; instances create y/z outputs.
TARGET = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32"}, "a": {"dtype": "float32"},
        "gain": {"dtype": "float32"},
    },
    "modules": {},
}


class ApiTestBase(unittest.TestCase):
    model_doc = TARGET
    seed_lib = True

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.path = self.root / "model.json"
        self.path.write_text(json.dumps(self.model_doc), encoding="utf-8")
        self.lib = self.root / "library"
        self.lib.mkdir(exist_ok=True)
        if self.seed_lib:
            self.mid, self.v1, self.v2, self.defs = seed_library(self.lib)
        self.server = create_server(self.path, port=0, library_dir=self.lib)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.conn = HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)

    def tearDown(self):
        self.conn.close()
        self.server.shutdown()
        self.server.server_close()

    def request(self, method, path, body=None, *, headers=None, raw=None):
        hdrs = {"Content-Type": "application/json", "X-VariAI-Request": "1"}
        if headers:
            hdrs.update(headers)
        hdrs = {k: v for k, v in hdrs.items() if v is not None}
        if raw is not None:
            data = raw
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
        else:
            data = None
        self.conn.request(method, path, data, hdrs)
        resp = self.conn.getresponse()
        raw_body = resp.read()
        try:
            payload = json.loads(raw_body)
        except ValueError:
            payload = {"_raw": raw_body.decode("utf-8", "replace")}
        return resp.status, payload

    def get(self, path):
        return self.request("GET", path)

    def post(self, path, body):
        return self.request("POST", path, body)

    def state(self):
        return self.server.state

    def bindings(self):
        return self.server.state.bindings

    def port_map(self, preview, *, outputs=None, inputs=None):
        """Build an insert/upgrade bindings dict from preview ports."""
        result = {}
        outs = outputs or {}
        ins = inputs or {}
        for p in preview.get("ports", []):
            pid = p["portId"]
            if p["direction"] == sp.INPUT:
                result[pid] = {"name": ins.get(p["name"], p["name"])}
            else:
                var = outs.get(p["name"], p["name"] + "_out")
                result[pid] = {"name": var, "create": True}
        return result

    def preview_apply(self, route, body, *, bindings=None):
        """Run .../preview then the apply route; return (preview_status, prev, apply_status, applied)."""
        prev_path = f"/api/subgraphs/{route}/preview"
        status, prev = self.post(prev_path, body)
        if bindings is not None and isinstance(prev.get("preview"), dict):
            # caller already supplied full body bindings; nothing to merge
            pass
        token = (prev.get("preview") or {}).get("token")
        apply_body = dict(body)
        if token is not None:
            apply_body["expected"] = token
        apply_status, applied = self.post(f"/api/subgraphs/{route}", apply_body)
        return status, prev, apply_status, applied

    def insert_instance(self, name, *, version=1, outputs=None, inputs=None, path=None, mid=None):
        mid = mid or self.mid
        body = {"path": path or [], "moduleId": mid, "version": version, "name": name, "bindings": {}}
        status, prev = self.post("/api/subgraphs/insert/preview", body)
        ports = (prev.get("preview") or {}).get("ports", [])
        bindings = self.port_map({"ports": ports}, outputs=outputs, inputs=inputs)
        body["bindings"] = bindings
        status2, prev2 = self.post("/api/subgraphs/insert/preview", body)
        token = (prev2.get("preview") or {}).get("token")
        apply_body = dict(body)
        if token is not None:
            apply_body["expected"] = token
        apply_status, applied = self.post("/api/subgraphs/insert", apply_body)
        return {"ports": ports, "bindings": bindings, "preview": prev2, "body": body,
                "apply_status": apply_status, "applied": applied}

    def gain_port(self, preview):
        for p in preview.get("ports", []):
            if p["direction"] == sp.INPUT and p.get("status") == "new":
                return p["portId"]
        for p in preview.get("ports", []):
            if p["direction"] == sp.INPUT and p.get("needsBinding"):
                return p["portId"]
        return None

    def upgrade_preview(self, name, *, version=2, bindings=None, path=None):
        body = {"path": path or [], "name": name, "version": version, "bindings": bindings or {}}
        status, prev = self.post("/api/subgraphs/upgrade/preview", body)
        return body, status, prev

    def token_apply(self, route, body, token):
        apply_body = dict(body)
        apply_body["expected"] = token
        return self.post(f"/api/subgraphs/{route}", apply_body)

    def binding(self, name):
        return next((b for b in self.bindings() if b["name"] == name), None)


class PublishHttpTests(ApiTestBase):
    model_doc = M1
    seed_lib = False

    def test_library_publish_preview_and_v1_commit(self):
        status, lib = self.get("/api/library")
        self.assertEqual(status, 200)
        self.assertTrue(lib["available"])
        self.assertEqual(lib["modules"], [])
        body = {"path": [], "name": "block", "moduleName": "Block", "category": "cat",
                "target": {"moduleId": None}}
        status, prev = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(status, 200, prev)
        p = prev["preview"]
        self.assertTrue(p["canApply"])
        self.assertTrue(p["candidates"])
        self.assertEqual(p["nextVersion"], 1)
        self.assertTrue(p["definitionDigest"])
        token = p["token"]
        apply_body = dict(body)
        apply_body["expected"] = token
        status, done = self.post("/api/subgraphs/publish", apply_body)
        self.assertEqual(status, 200, done)
        self.assertTrue(done["created"])
        self.assertFalse(done["duplicate"])
        self.assertEqual(done["version"]["version"], 1)
        self.assertTrue(done["module"]["moduleId"].startswith("mod_"))
        status, lib = self.get("/api/library")
        self.assertEqual(len(lib["modules"]), 1)
        self.assertEqual(len(lib["modules"][0]["versions"]), 1)

    def test_new_module_duplicate_retry_is_idempotent(self):
        body = {"path": [], "name": "block", "moduleName": "Block",
                "category": "cat", "target": {"moduleId": None}}
        st, prev = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(st, 200, prev)
        self.assertFalse(prev["preview"]["duplicate"])
        token = prev["preview"]["token"]
        apply_body = dict(body)
        apply_body["expected"] = token
        st, done = self.post("/api/subgraphs/publish", apply_body)
        self.assertEqual(st, 200, done)
        self.assertTrue(done["created"])
        self.assertFalse(done["duplicate"])
        self.assertEqual(done["version"]["version"], 1)

        # Identical retry: same null-id new-module request, fresh preview token.
        st, retry = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(st, 200, retry)  # was 400 port-id-conflict
        self.assertTrue(retry["preview"]["duplicate"])
        self.assertEqual(retry["preview"]["existingVersion"], 1)
        token2 = retry["preview"]["token"]
        retry_apply = dict(body)
        retry_apply["expected"] = token2
        st, done2 = self.post("/api/subgraphs/publish", retry_apply)
        self.assertEqual(st, 200, done2)
        self.assertFalse(done2["created"])
        self.assertTrue(done2["duplicate"])
        self.assertEqual(done2["version"]["version"], 1)
        st, lib = self.get("/api/library")
        self.assertEqual(len(lib["modules"]), 1)
        self.assertEqual(len(lib["modules"][0]["versions"]), 1)

    def test_same_name_different_semantic_does_not_overwrite(self):
        body = {"path": [], "name": "block", "moduleName": "Block",
                "category": "cat", "target": {"moduleId": None}}
        st, prev = self.post("/api/subgraphs/publish/preview", body)
        token = prev["preview"]["token"]
        apply_body = dict(body)
        apply_body["expected"] = token
        st, done = self.post("/api/subgraphs/publish", apply_body)
        self.assertEqual(st, 200, done)
        self.assertTrue(done["created"])

        # Change model content (M2 adds a gain input), publish same name as a new id.
        put_st, _ = self.request("PUT", "/api/model", M2)
        self.assertEqual(put_st, 200)
        st, prev2 = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(st, 200, prev2)
        token2 = prev2["preview"]["token"]
        apply2 = dict(body)
        apply2["expected"] = token2
        st, resp = self.post("/api/subgraphs/publish", apply2)
        self.assertEqual(st, 409)
        self.assertEqual(resp["errors"][0]["code"], "module-exists")
        st, lib = self.get("/api/library")
        self.assertEqual(len(lib["modules"]), 1)
        versions = lib["modules"][0]["versions"]
        self.assertEqual(len(versions), 1)
        input_names = [p["name"] for p in versions[0]["interface"]["inputs"]]
        self.assertNotIn("gain", input_names)  # v1 definition not overwritten


class PublishTargetMetadataHttpTests(ApiTestBase):
    """Publishing onto an existing module id keeps or explicitly changes its metadata."""

    model_doc = M1
    seed_lib = False

    def publish_initial_block(self):
        body = {"path": [], "name": "block", "moduleName": "Block", "category": "cat",
                "target": {"moduleId": None}}
        st, prev = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(st, 200, prev)
        target = prev["preview"]["target"]
        self.assertFalse(target["existing"])
        self.assertIsNone(target["name"])
        self.assertIsNone(target["category"])
        token = prev["preview"]["token"]
        applied = dict(body)
        applied["expected"] = token
        st, done = self.post("/api/subgraphs/publish", applied)
        self.assertEqual(st, 200, done)
        self.assertTrue(done["created"])
        return done["module"]["moduleId"], done

    def library_module(self, module_id):
        st, library = self.get("/api/library")
        self.assertEqual(st, 200)
        return next(m for m in library["modules"] if m["moduleId"] == module_id)

    def test_preview_reports_library_metadata_and_normal_version_preserves_it(self):
        mid, done = self.publish_initial_block()
        original_versions = copy.deepcopy(done["module"]["versions"])
        v1 = done["version"]

        # Same content on the same id: the preview identifies the library record
        # by id and exposes its metadata for the UI's explicit-change warning.
        same_body = {"path": [], "name": "block", "moduleName": "Block",
                     "category": "cat", "target": {"moduleId": mid}}
        st, prev = self.post("/api/subgraphs/publish/preview", same_body)
        self.assertEqual(st, 200, prev)
        preview = prev["preview"]
        self.assertEqual(preview["target"]["moduleId"], mid)
        self.assertTrue(preview["target"]["existing"])
        self.assertEqual(preview["target"]["name"], "Block")
        self.assertEqual(preview["target"]["category"], "cat")
        self.assertTrue(preview["duplicate"])
        applied = {**same_body, "expected": preview["token"]}
        st, dup = self.post("/api/subgraphs/publish", applied)
        self.assertEqual(st, 200, dup)
        self.assertTrue(dup["duplicate"])
        self.assertFalse(dup["created"])
        self.assertEqual(dup["module"]["name"], "Block")
        self.assertEqual(dup["module"]["category"], "cat")
        self.assertEqual(dup["module"]["versions"], original_versions)

        # A real next version from the same target keeps the library name and
        # category instead of writing a copy name or an empty category.
        put_st, _ = self.request("PUT", "/api/model", M2)
        self.assertEqual(put_st, 200)
        old_ids = _ids(v1["interface"])
        next_body = {"path": [], "name": "block", "moduleName": "Block",
                     "category": "cat", "target": {"moduleId": mid},
                     "portMap": {key: old_ids[key] for key in ("x", "a", "y", "z")}}
        st, prev2 = self.post("/api/subgraphs/publish/preview", next_body)
        self.assertEqual(st, 200, prev2)
        preview2 = prev2["preview"]
        self.assertEqual(preview2["target"]["name"], "Block")
        self.assertEqual(preview2["target"]["category"], "cat")
        self.assertFalse(preview2["duplicate"])
        self.assertTrue(preview2["canApply"], preview2)
        st, created = self.post("/api/subgraphs/publish",
                                {**next_body, "expected": preview2["token"]})
        self.assertEqual(st, 200, created)
        self.assertTrue(created["created"])
        self.assertEqual(created["version"]["version"], 2)
        self.assertEqual(created["module"]["name"], "Block")
        self.assertEqual(created["module"]["category"], "cat")
        module = self.library_module(mid)
        self.assertEqual(module["name"], "Block")
        self.assertEqual(module["category"], "cat")
        self.assertEqual(module["versions"][0], original_versions[0])

    def test_explicit_metadata_rename_on_duplicate_keeps_version_and_is_retry_safe(self):
        mid, done = self.publish_initial_block()
        original_versions = copy.deepcopy(done["module"]["versions"])
        body = {"path": [], "name": "block", "moduleName": "Block Renamed",
                "category": "newcat", "target": {"moduleId": mid}}
        st, prev = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(st, 200, prev)
        preview = prev["preview"]
        self.assertTrue(preview["duplicate"])
        self.assertEqual(preview["target"]["name"], "Block")
        self.assertEqual(preview["target"]["category"], "cat")
        applied = {**body, "expected": preview["token"]}
        st, renamed = self.post("/api/subgraphs/publish", applied)
        self.assertEqual(st, 200, renamed)
        self.assertTrue(renamed["duplicate"])
        self.assertFalse(renamed["created"])
        self.assertEqual(renamed["version"]["version"], 1)
        self.assertEqual(renamed["module"]["name"], "Block Renamed")
        self.assertEqual(renamed["module"]["category"], "newcat")
        module = self.library_module(mid)
        self.assertEqual(module["name"], "Block Renamed")
        self.assertEqual(module["category"], "newcat")
        self.assertEqual(module["versions"], original_versions)

        # A network retry of the exact successful request must stay idempotent:
        # the metadata already equals the request, so it is not stale overwrite.
        st, retry = self.post("/api/subgraphs/publish", applied)
        self.assertEqual(st, 200, retry)
        self.assertTrue(retry["duplicate"])
        module = self.library_module(mid)
        self.assertEqual(len(module["versions"]), 1)
        self.assertEqual(module["versions"], original_versions)

        # A fresh preview still reports the renamed metadata and remains a no-op.
        st, fresh = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(st, 200, fresh)
        self.assertEqual(fresh["preview"]["target"]["name"], "Block Renamed")
        self.assertEqual(fresh["preview"]["target"]["category"], "newcat")
        self.assertTrue(fresh["preview"]["duplicate"])
        st, again = self.post("/api/subgraphs/publish",
                              {**body, "expected": fresh["preview"]["token"]})
        self.assertEqual(st, 200, again)
        self.assertTrue(again["duplicate"])
        self.assertEqual(self.library_module(mid)["versions"], original_versions)

    def test_stale_target_metadata_overwrite_is_blocked_inside_library_lock(self):
        mid, done = self.publish_initial_block()
        original_versions = copy.deepcopy(done["module"]["versions"])
        put_st, _ = self.request("PUT", "/api/model", M2)
        self.assertEqual(put_st, 200)
        old_ids = _ids(done["version"]["interface"])
        body = {"path": [], "name": "block", "moduleName": "Block",
                "category": "cat", "target": {"moduleId": mid},
                "portMap": {key: old_ids[key] for key in ("x", "a", "y", "z")}}
        st, prev = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(st, 200, prev)
        preview = prev["preview"]
        self.assertTrue(preview["canApply"], preview)
        self.assertEqual(preview["target"]["name"], "Block")
        self.assertEqual(preview["target"]["category"], "cat")
        token = preview["token"]

        # Another writer renames the shared module after the preview but before
        # the submit. The old request would otherwise overwrite it and append v2.
        store.update_module_meta(self.lib, mid, name="Concurrent", category="newcat")
        st, blocked = self.post("/api/subgraphs/publish", {**body, "expected": token})
        self.assertEqual(st, 409, blocked)
        self.assertEqual(blocked["errors"][0]["code"], "stale-preview")
        self.assertIn("名称", blocked["errors"][0]["message"])
        module = self.library_module(mid)
        self.assertEqual(module["name"], "Concurrent")
        self.assertEqual(module["category"], "newcat")
        self.assertEqual(module["versions"], original_versions)

        # Re-previewing against the current library record is not blocked and an
        # explicit request matching the new metadata may append the next version.
        fresh_body = {**body, "moduleName": "Concurrent", "category": "newcat"}
        st, fresh = self.post("/api/subgraphs/publish/preview", fresh_body)
        self.assertEqual(st, 200, fresh)
        self.assertEqual(fresh["preview"]["target"]["name"], "Concurrent")
        self.assertEqual(fresh["preview"]["target"]["category"], "newcat")
        st, applied = self.post("/api/subgraphs/publish",
                                {**fresh_body, "expected": fresh["preview"]["token"]})
        self.assertEqual(st, 200, applied)
        self.assertTrue(applied["created"])
        self.assertEqual(applied["version"]["version"], 2)
        module = self.library_module(mid)
        self.assertEqual(module["name"], "Concurrent")
        self.assertEqual(module["category"], "newcat")
        self.assertEqual(module["versions"][0], original_versions[0])


class SubgraphApiTests(ApiTestBase):
    def test_publish_next_version_ids_inheritance_and_conflicts(self):
        v1_ids = _ids(self.v1["interface"])
        v2_ids = _ids(self.v2["interface"])
        self.assertEqual(v2_ids["x"], v1_ids["x"])
        self.assertEqual(v2_ids["a"], v1_ids["a"])
        self.assertEqual(v2_ids["y"], v1_ids["y"])
        self.assertEqual(v2_ids["z"], v1_ids["z"])
        self.assertIn("gain", v2_ids)
        self.assertNotEqual(v2_ids["gain"], v1_ids.get("gain"))
        v2_ids = _ids(self.v2["interface"])
        d3 = _definition(M3, seed="seed-v3", previous=self.v2["interface"], port_map={
            "x": v2_ids["x"], "a": v2_ids["a"], "gain": v2_ids["gain"],
            "y": v2_ids["y"], "z": v2_ids["z"]})
        with self.assertRaises(sp.SubgraphError) as ctx:
            store.publish_version(
                self.lib, module_id=MOD, expected_latest=1,
                expected_digest=d3["definitionDigest"], expected_semantic=d3["semantic"],
                build=lambda lib: {"moduleName": "Block", "category": "cat",
                                   "definition": copy.deepcopy(d3["definition"]),
                                   "semanticDigest": d3["semantic"]})
        self.assertIn("publish-conflict", [i["code"] for i in ctx.exception.issues])

    def test_insert_preview_apply_binding_and_dirty_separation(self):
        before = self.path.read_text(encoding="utf-8")
        r = self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        self.assertEqual(r["apply_status"], 200, r["applied"])
        applied = r["applied"]["applied"]
        self.assertEqual(applied["kind"], "insert")
        self.assertEqual(applied["name"], "residual_a")
        b = self.binding("residual_a")
        self.assertIsNotNone(b)
        self.assertEqual(len(b["portOrder"]), 4)
        self.assertTrue(b["snapshotDigest"])
        self.assertIn("subgraphs", r["applied"])
        # apply is memory-only: model and index on disk are untouched.
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)
        self.assertFalse(sidx.index_path(self.path).exists())
        status, saved = self.post("/api/model/save", {})
        self.assertEqual(status, 200, saved)
        self.assertTrue(saved["saved"]["model"])
        self.assertTrue(saved["saved"]["bindings"])
        self.assertTrue(sidx.index_path(self.path).exists())
        # restart: binding + snapshotDigest validate from the index.
        s2 = AppState(self.path, library_dir=self.lib)
        self.assertIsNone(s2.index_warning)
        self.assertEqual(len(s2.bindings), 1)
        self.assertEqual(s2.bindings[0]["instanceId"], b["instanceId"])

    def test_preview_token_binds_request_instance_and_bindings(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        self.insert_instance("residual_b", outputs={"y": "y_b", "z": "z_b"})
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        self.assertEqual(st, 200)
        gain = self.gain_port(prev["preview"])
        self.assertIsNotNone(gain)
        body["bindings"] = {gain: {"name": "gain"}}
        st, prev2 = self.post("/api/subgraphs/upgrade/preview", body)
        token = prev2["preview"]["token"]
        # A token replayed against B's instance name -> requestDigest mismatch.
        wrong = dict(body)
        wrong["name"] = "residual_b"
        status, resp = self.token_apply("upgrade", wrong, token)
        self.assertEqual(status, 409)
        self.assertEqual(resp["errors"][0]["code"], "stale-preview")
        # changed binding -> mismatch.
        changed = dict(body)
        changed["bindings"] = {gain: {"name": "x"}}
        status, resp = self.token_apply("upgrade", changed, token)
        self.assertEqual(status, 409)
        # changed doc baseline -> mismatch.
        status, model = self.get("/api/model")
        doc = model["doc"]
        doc["variables"]["extra_unused"] = {"dtype": "float32"}
        put_st, _ = self.request("PUT", "/api/model", doc)
        self.assertEqual(put_st, 200)
        status, resp = self.token_apply("upgrade", body, token)
        self.assertEqual(status, 409)
        self.assertEqual(self.binding("residual_a")["version"], 1)

    def test_upgrade_preview_rebind_apply_only_one_instance(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        self.insert_instance("residual_b", outputs={"y": "y_b", "z": "z_b"})
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        codes = [e["code"] for e in prev["preview"]["errors"]]
        self.assertIn("rebind-required", codes)
        self.assertFalse(prev["preview"]["canApply"])
        gain = self.gain_port(prev["preview"])
        body["bindings"] = {gain: {"name": "gain"}}
        st, prev2 = self.post("/api/subgraphs/upgrade/preview", body)
        self.assertTrue(prev2["preview"]["canApply"], prev2)
        token = prev2["preview"]["token"]
        status, applied = self.token_apply("upgrade", body, token)
        self.assertEqual(status, 200, applied)
        self.assertEqual(applied["applied"]["toVersion"], 2)
        self.assertTrue(applied["applied"]["modelChanged"])
        self.assertEqual(self.binding("residual_a")["version"], 2)
        self.assertEqual(self.binding("residual_b")["version"], 1)
        self.post("/api/model/save", {})
        s2 = AppState(self.path, library_dir=self.lib)
        versions = {b["name"]: b["version"] for b in s2.bindings}
        self.assertEqual(versions, {"residual_a": 2, "residual_b": 1})

    def test_upgrade_output_protection_and_explicit_replacement(self):
        # Missing required rebind blocks apply; an explicit binding then allows it.
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        self.assertFalse(prev["preview"]["canApply"])
        token = prev["preview"]["token"]
        status, applied = self.token_apply("upgrade", body, token)
        self.assertIn(status, (400, 409))
        self.assertEqual(self.binding("residual_a")["version"], 1)
        gain = self.gain_port(prev["preview"])
        body["bindings"] = {gain: {"name": "gain"}}
        st, prev2 = self.post("/api/subgraphs/upgrade/preview", body)
        token2 = prev2["preview"]["token"]
        status, applied = self.token_apply("upgrade", body, token2)
        self.assertEqual(status, 200, applied)
        self.assertEqual(self.binding("residual_a")["version"], 2)

    def test_detach_copy_and_origin_hints(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        b = self.binding("residual_a")
        wrong = {"path": [], "name": "residual_a", "instanceId": "inst_" + "f" * 12, "version": 1}
        status, resp = self.post("/api/subgraphs/detach", wrong)
        self.assertEqual(status, 409)
        self.assertEqual(resp["errors"][0]["code"], "stale-binding")
        detach = {"path": [], "name": "residual_a", "instanceId": b["instanceId"], "version": 1}
        status, resp = self.post("/api/subgraphs/detach", detach)
        self.assertEqual(status, 200, resp)
        self.assertEqual(resp["detached"]["origin"]["moduleId"], self.mid)
        self.assertIsNone(self.binding("residual_a"))
        status, model = self.get("/api/model")
        self.assertIn("residual_a", model["doc"]["modules"])

    def test_edit_copy_outputs_get_distinct_variables_and_keep_readers(self):
        self.insert_instance("residual_b", outputs={"y": "y_b", "z": "z_b"})
        b = self.binding("residual_b")
        body = {"path": [], "name": "residual_b", "instanceId": b["instanceId"], "version": 1}
        status, resp = self.post("/api/subgraphs/edit-copy", body)
        self.assertEqual(status, 200, resp)
        copy = resp["copy"]
        self.assertEqual(copy["path"], [])
        self.assertTrue(copy["name"].startswith("residual_b_copy"))
        doc = resp["doc"]
        copy_node = doc["modules"][copy["name"]]
        orig_node = doc["modules"]["residual_b"]
        copy_outs = set()
        orig_outs = set()
        for node in (copy_node,):
            for leaf in node["modules"].values():
                if "op" in leaf:
                    copy_outs.update(leaf["outputs"])
        for leaf in orig_node["modules"].values():
            if "op" in leaf:
                orig_outs.update(leaf["outputs"])
        self.assertTrue(copy_outs)
        self.assertTrue(copy_outs.isdisjoint(orig_outs))
        for var in copy_outs:
            self.assertIn(var, doc["variables"])
        self.assertEqual(orig_outs, {"y_b", "z_b"})

    def test_edit_copy_invalid_and_occupied_name_fields(self):
        self.insert_instance("residual_b", outputs={"y": "y_b", "z": "z_b"})
        b = self.binding("residual_b")
        self.assertIsNotNone(b)
        base = {"path": [], "name": "residual_b",
                "instanceId": b["instanceId"], "version": b["version"]}
        st, resp = self.post("/api/subgraphs/edit-copy",
                            {**base, "copyName": "bad-name"})
        self.assertEqual(st, 400)
        err = resp["errors"][0]
        self.assertEqual(err["code"], "name-invalid")
        self.assertEqual(err["path"], "copyName")
        self.assertIn("标识符", err["message"])
        st, resp = self.post("/api/subgraphs/edit-copy",
                            {**base, "copyName": "residual_b"})
        self.assertEqual(st, 400)
        err = resp["errors"][0]
        self.assertEqual(err["code"], "name-exists")
        self.assertEqual(err["path"], "copyName")

    def test_put_rename_sync_and_binding_locked(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        status, model = self.get("/api/model")
        text = json.dumps(model["doc"])
        renamed = json.loads(text.replace('"y_a"', '"y_renamed"'))
        status, resp = self.request("PUT", "/api/model", renamed)
        self.assertEqual(status, 200, resp)
        b = self.binding("residual_a")
        self.assertIn("y_renamed", b["ports"].values())
        self.assertNotIn("y_a", b["ports"].values())
        # illegal internal wiring change -> binding-locked, whole PUT rejected.
        status, model = self.get("/api/model")
        doc = model["doc"]
        doc["modules"]["residual_a"]["modules"]["add1"]["inputs"] = ["a", "a"]
        status, resp = self.request("PUT", "/api/model", doc)
        self.assertEqual(status, 400)
        self.assertEqual(resp["errors"][0]["code"], "binding-locked")

    def test_locked_ancestor_writes_rejected(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        body = {"path": ["residual_a"], "moduleId": self.mid, "version": 1,
                "name": "inner", "bindings": {}}
        status, resp = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(status, 409)
        self.assertEqual(resp["errors"][0]["code"], "locked-ancestor")
        status, model = self.get("/api/model")
        doc = model["doc"]
        doc["modules"]["residual_a"]["modules"]["add1"]["inputs"] = ["a", "a"]
        status, resp = self.request("PUT", "/api/model", doc)
        self.assertEqual(status, 400)
        self.assertEqual(resp["errors"][0]["code"], "binding-locked")

    def test_http_guards_and_status_mapping(self):
        status, _ = self.request("POST", "/api/subgraphs/insert", {"path": []},
                                 headers={"X-VariAI-Request": None})
        self.assertEqual(status, 403)
        status, _ = self.request("POST", "/api/subgraphs/insert", {"path": []},
                                 headers={"Content-Type": "text/plain"})
        self.assertEqual(status, 400)
        # Oversize body: the server answers 413 and closes without reading the
        # whole upload; on Windows the unread bytes turn that close into an
        # RST, so observe it on a separate raw socket and tolerate the abort.
        port = self.server.server_address[1]
        big = b"x" * (sp._MAX_SUBGRAPH_BODY + 10)
        CRLF = bytes((13, 10))
        head_lines = [
            b"POST /api/subgraphs/insert HTTP/1.1",
            b"Host: 127.0.0.1",
            b"Content-Type: application/json",
            b"X-VariAI-Request: 1",
            f"Content-Length: {len(big)}".encode(),
            b"Connection: close",
            b"",
            b"",
        ]
        head = CRLF.join(head_lines)
        received: list[bytes] = []
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=5) as raw:
                try:
                    raw.sendall(head + big)
                    raw.settimeout(5)
                    while True:
                        chunk = raw.recv(4096)
                        if not chunk:
                            break
                        received.append(chunk)
                except OSError:
                    pass  # RST after the server rejects and closes the upload.
        except OSError:
            pass
        status_line = b"".join(received).split(CRLF, 1)[0]
        self.assertTrue(b"413" in status_line or status_line == b"", status_line)
        status, resp = self.post("/api/subgraphs/nope", {"path": []})
        self.assertEqual(status, 404)
        (self.lib / "library.json").write_text("{not json", encoding="utf-8")
        body = {"path": [], "moduleId": self.mid, "version": 1, "name": "x", "bindings": {}}
        status, resp = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(status, 503)
        self.assertEqual(resp["errors"][0]["code"], "library-unavailable")

    def test_library_missing_keeps_bindings_and_blocks_upgrade(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        self.post("/api/model/save", {})
        self.server.state.library_dir = self.root / "gone-lib"
        status, model = self.get("/api/model")
        self.assertEqual(len(model["subgraphs"]["bindings"]), 1)
        status, lib = self.get("/api/library")
        self.assertTrue(lib["available"])
        self.assertEqual(lib["modules"], [])
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        self.assertIn(st, (404, 409))
        self.assertIn(prev["errors"][0]["code"], ("source-missing", "module-not-found"))
        self.assertEqual(self.binding("residual_a")["version"], 1)

    def test_save_model_failure_leaves_both_unchanged(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        before = self.path.read_bytes()
        with mock.patch("pathlib.Path.replace", side_effect=OSError("boom")):
            status, resp = self.post("/api/model/save", {})
        self.assertEqual(status, 500)
        self.assertEqual(resp["errors"][0]["code"], "io")
        self.assertEqual(self.path.read_bytes(), before)
        self.assertFalse(sidx.index_path(self.path).exists())

    def test_save_model_then_index_failure_reports_and_retry_is_idempotent(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        st, _ = self.post("/api/model/save", {})
        self.assertEqual(st, 200)
        self.insert_instance("residual_b", outputs={"y": "y_b", "z": "z_b"})
        with mock.patch("vari_ai.subgraph_index.write_index", side_effect=OSError("disk full")):
            status, resp = self.post("/api/model/save", {})
        self.assertEqual(status, 500)
        self.assertEqual(resp["errors"][0]["code"], "index-io")
        self.assertIn("模型已保存", resp["errors"][0]["message"])
        self.assertTrue(sidx.index_path(self.path).exists())
        # restart ignores the stale old index with a warning.
        s2 = AppState(self.path, library_dir=self.lib)
        self.assertIsNotNone(s2.index_warning)
        self.assertEqual(s2.index_warning["code"], "index-stale")
        self.assertEqual(s2.bindings, [])
        # retry: model already saved, only the pending index is written.
        status, saved = self.post("/api/model/save", {})
        self.assertEqual(status, 200, saved)
        self.assertFalse(saved["saved"]["model"])
        self.assertTrue(saved["saved"]["bindings"])
        s3 = AppState(self.path, library_dir=self.lib)
        self.assertIsNone(s3.index_warning)
        self.assertEqual(len(s3.bindings), 2)

    def test_metadata_only_upgrade_and_index_failure_pending_retry(self):
        mid2 = "mod_" + "2" * 12
        d1 = _definition(M1, seed="meta-v1")
        store.publish_version(self.lib, module_id=mid2, expected_latest=0,
            expected_digest=d1["definitionDigest"], expected_semantic=d1["semantic"],
            build=lambda lib: {"moduleName": "Meta", "category": "c",
                               "definition": copy.deepcopy(d1["definition"]),
                               "semanticDigest": d1["semantic"]})
        self.insert_instance("meta", mid=mid2, outputs={"y": "y_m", "z": "z_m"})
        self.post("/api/model/save", {})
        old = _ids(d1["interface"])
        d2 = _definition(M1_RENAME, seed="meta-v2", previous=d1["interface"],
                         port_map={"x": old["x"], "a": old["a"], "y": old["y"], "z": old["z"]},
                         names={"y": "Y"})
        store.publish_version(self.lib, module_id=mid2, expected_latest=1,
            expected_digest=d2["definitionDigest"], expected_semantic=d2["semantic"],
            build=lambda lib: {"moduleName": "Meta", "category": "c",
                               "definition": copy.deepcopy(d2["definition"]),
                               "semanticDigest": d2["semantic"]})
        body, st, prev = self.upgrade_preview("meta", version=2, bindings={})
        self.assertEqual(st, 200, prev)
        token = prev["preview"]["token"]
        status, applied = self.token_apply("upgrade", body, token)
        self.assertEqual(status, 200, applied)
        self.assertFalse(applied["applied"]["modelChanged"])
        self.assertEqual(self.binding("meta")["version"], 2)
        with mock.patch("vari_ai.subgraph_index.write_index", side_effect=OSError("io")):
            status, resp = self.post("/api/model/save", {})
        self.assertEqual(status, 500)
        self.assertEqual(resp["errors"][0]["code"], "index-io")
        self.assertIn("绑定未保存", resp["errors"][0]["message"])
        self.assertTrue(self.server.state.index_pending)
        status, saved = self.post("/api/model/save", {})
        self.assertEqual(status, 200, saved)
        self.assertTrue(saved["saved"]["bindings"])

    def test_old_model_save_never_creates_index_and_cold_start_ignores_library(self):
        status, _ = self.post("/api/model/save", {})
        self.assertEqual(status, 200)
        self.assertFalse(sidx.index_path(self.path).exists())
        gone = self.root / "no-lib"
        s2 = AppState(self.path, library_dir=gone)
        self.assertEqual(s2.bindings, [])
        self.assertIsNone(s2.index_warning)
        self.assertFalse(gone.exists())  # cold start computes but never creates the library
        lib = svc.library_payload(s2)
        self.assertTrue(lib["available"])
        self.assertEqual(lib["modules"], [])


if __name__ == "__main__":
    unittest.main()
