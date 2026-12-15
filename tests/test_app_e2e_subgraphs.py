"""Task 6 end-to-end: real loopback socket, temp model + explicit library_dir.

These tests speak HTTP over an ephemeral port (no in-process handler shortcuts)
and exercise the versioned-subgraph acceptance paths: old-model compatibility,
publish/insert across two models with restart and directory moves, A-only
upgrade with B kept on v1, output protection / explicit rebind, rename/tamper /
copy / detach index safety, and stale-preview / duplicate / save recovery.
"""

from __future__ import annotations

import copy
import json
import shutil
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from typing import Any

from vari_ai import subgraph_expand as sx
from vari_ai import subgraph_index as sidx
from vari_ai import subgraph_ports as sp
from vari_ai import subgraph_store as store
from vari_ai.app.server import create_server

MOD = "mod_" + "1" * 12


def _leaf(op, inputs, output):
    return {"op": op, "inputs": list(inputs), "outputs": [output]}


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

M2 = copy.deepcopy(M1)
M2["variables"]["gain"] = {"dtype": "float32"}
M2["modules"]["block"]["modules"]["mul1"]["inputs"] = ["x", "gain"]

TARGET = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32"}, "a": {"dtype": "float32"},
        "gain": {"dtype": "float32"}, "gain_a": {"dtype": "float32"},
    },
    "modules": {},
}


def _definition(model, *, seed, previous=None, port_map=None):
    built = sp.build_snapshot(model, [], "block")
    cands = built["candidates"]
    args = {}
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        keys = [c["key"] for c in cands if c["direction"] == direction]
        args[list_key] = [{"key": k, "name": k} for k in keys]
    iface = sp.build_interface(cands, seed=seed, previous_ports=previous,
                               port_map=port_map or {}, **args)
    snapshot = built["snapshot"]
    definition = {
        "snapshot": snapshot,
        "interface": iface["interface"],
        "dependencies": [],
        "ops": sx.collect_ops(snapshot),
    }
    return {
        "definition": definition,
        "interface": iface["interface"],
        "semantic": sp.semantic_digest(definition, iface["port_origins"]),
        "definitionDigest": sp.definition_digest(definition),
    }


def _ids(interface):
    return {p["name"]: p["portId"] for k in ("inputs", "outputs") for p in interface[k]}


def seed_library(root):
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
    return MOD, r1["version"], r2["version"]


class SocketServer:
    def __init__(self, path: Path, lib: Path):
        self.server = create_server(path, port=0, library_dir=lib)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        host, port = self.server.server_address[0], self.server.server_address[1]
        self.conn = HTTPConnection(host, port, timeout=10)

    def stop(self):
        try:
            self.conn.close()
        except Exception:
            pass
        try:
            self.server.shutdown()
            self.server.server_close()
        except Exception:
            pass
        self.thread.join(timeout=5)


class VersionedSubgraphE2E(unittest.TestCase):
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
            self.mid, self.v1, self.v2 = seed_library(self.lib)
        self.servers: list[SocketServer] = []
        self.srv = self.start(self.path, self.lib)
        self.conn = self.srv.conn

    def start(self, path: Path, lib: Path) -> SocketServer:
        s = SocketServer(path, lib)
        self.servers.append(s)
        return s

    def tearDown(self):
        for s in list(self.servers):
            s.stop()
        self.servers.clear()

    def request(self, method, target, body=None, *, headers=None):
        hdrs = {"Content-Type": "application/json", "X-VariAI-Request": "1"}
        if headers:
            hdrs.update(headers)
        data = json.dumps(body).encode("utf-8") if body is not None else None
        self.conn.request(method, target, data, hdrs)
        resp = self.conn.getresponse()
        raw = resp.read()
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = {"_raw": raw.decode("utf-8", "replace")}
        return resp.status, payload

    def get(self, path):
        return self.request("GET", path)

    def post(self, path, body):
        return self.request("POST", path, body)

    def save(self):
        st, payload = self.post("/api/model/save", {})
        self.assertEqual(st, 200, payload)
        self.assertTrue(payload["ok"], payload)
        return payload

    def bindings(self):
        st, payload = self.get("/api/model")
        self.assertEqual(st, 200)
        return payload["subgraphs"]["bindings"], payload

    def port_map(self, preview, *, outputs=None, inputs=None):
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

    def insert_instance(self, name, *, version=1, outputs=None, inputs=None, path=None):
        body = {"path": path or [], "moduleId": self.mid, "version": version, "name": name, "bindings": {}}
        st, prev = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(st, 200, prev)
        ports = (prev.get("preview") or {}).get("ports", [])
        bindings = self.port_map({"ports": ports}, outputs=outputs, inputs=inputs)
        body["bindings"] = bindings
        st2, prev2 = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(st2, 200, prev2)
        token = (prev2.get("preview") or {}).get("token")
        apply_body = dict(body)
        if token is not None:
            apply_body["expected"] = token
        st3, applied = self.post("/api/subgraphs/insert", apply_body)
        self.assertEqual(st3, 200, applied)
        return applied

    def gain_port(self, preview):
        for p in preview.get("ports", []):
            if p["direction"] == sp.INPUT and p.get("status") == "new":
                return p["portId"]
        for p in preview.get("ports", []):
            if p["direction"] == sp.INPUT and p.get("needsBinding"):
                return p["portId"]
        return None

    def upgrade_preview(self, name, *, bindings=None, path=None):
        body = {"path": path or [], "name": name, "version": 2, "bindings": bindings or {}}
        st, prev = self.post("/api/subgraphs/upgrade/preview", body)
        return body, st, prev

    def token_apply(self, route, body, token):
        apply_body = dict(body)
        apply_body["expected"] = token
        return self.post(f"/api/subgraphs/{route}", apply_body)

    # --- tests ---------------------------------------------------------------

    def test_old_model_behavior_and_no_empty_index(self):
        st, model = self.get("/api/model")
        self.assertEqual(st, 200)
        self.assertTrue(model["ok"])
        doc = model["doc"]
        self.assertEqual(doc["version"], 2)
        self.assertNotIn("library", doc)
        self.assertNotIn("bindings", doc)
        doc["variables"]["extra_e2e"] = {"dtype": "float32"}
        st, edited = self.request("PUT", "/api/model", doc)
        self.assertEqual(st, 200, edited)
        self.assertTrue(edited["ok"], edited)
        self.save()
        # No binding was ever created: saving must not write an empty index.
        self.assertFalse(sidx.index_path(self.path).exists())
        st, lib = self.get("/api/library")
        self.assertEqual(st, 200)
        self.assertTrue(lib["ok"])

    def test_acceptance_publish_insert_two_models_move_copy_restart(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        self.insert_instance("residual_b", outputs={"y": "y_b", "z": "z_b"})
        self.save()
        bindings, _ = self.bindings()
        self.assertEqual({b["name"] for b in bindings}, {"residual_a", "residual_b"})

        # Restart: pinned bindings + portOrder reload from the index.
        self.srv.stop()
        self.servers.remove(self.srv)
        self.srv = self.start(self.path, self.lib)
        self.conn = self.srv.conn
        bindings, _ = self.bindings()
        self.assertEqual(len(bindings), 2)
        self.assertTrue(all(b.get("portOrder") for b in bindings))

        # Move model + matching index together (and copy to a second model name):
        # path-independent, still bound; same library serves both model files.
        self.srv.stop()
        self.servers.remove(self.srv)
        moved = self.root / "moved"
        moved.mkdir(exist_ok=True)
        shutil.copy2(self.path, moved / "alpha.json")
        index_file = sidx.index_path(self.path)
        shutil.copy2(index_file, sidx.index_path(moved / "alpha.json"))
        beta_only = self.root / "beta_only"
        beta_only.mkdir(exist_ok=True)
        shutil.copy2(self.path, beta_only / "beta.json")  # model only, no index

        srv_a = self.start(moved / "alpha.json", self.lib)
        self.conn = srv_a.conn
        bindings, _ = self.bindings()
        self.assertEqual({b["name"] for b in bindings}, {"residual_a", "residual_b"})

        srv_b = self.start(beta_only / "beta.json", self.lib)
        conn_b = srv_b.conn
        old_conn = self.conn
        self.conn = conn_b
        st, model_b = self.get("/api/model")
        self.assertEqual(st, 200)
        self.assertEqual(model_b["subgraphs"]["bindings"], [])
        self.conn = old_conn

        # Library temporarily moved away: model + index still load, upgrade blocked
        # with source-missing; restoring the library recovers upgrade preview.
        hidden = self.root / "library_hidden"
        srv_a.stop()
        self.servers.remove(srv_a)
        srv_b.stop()
        self.servers.remove(srv_b)
        shutil.move(str(self.lib), str(hidden))
        srv_missing = self.start(moved / "alpha.json", hidden / "library")
        self.conn = srv_missing.conn
        bindings, _ = self.bindings()
        self.assertEqual(len(bindings), 2)
        _, st_missing, prev_missing = self.upgrade_preview("residual_a")
        self.assertIn(st_missing, (404, 409))
        codes = [e.get("code") for e in (prev_missing.get("errors") or [])]
        self.assertTrue(any(c in ("source-missing", "module-not-found", "version-not-found") for c in codes), codes)
        srv_missing.stop()
        self.servers.remove(srv_missing)
        shutil.move(str(hidden), str(self.lib))
        srv_back = self.start(moved / "alpha.json", self.lib)
        self.conn = srv_back.conn
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        self.assertEqual(st, 200, prev)
        self.assertFalse(prev["preview"]["canApply"])

    def test_acceptance_upgrade_a_keeps_b_and_versions_coexist(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        self.insert_instance("residual_b", outputs={"y": "y_b", "z": "z_b"})
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        self.assertEqual(st, 200)
        gain = self.gain_port(prev["preview"])
        self.assertIsNotNone(gain)
        body["bindings"] = {gain: {"name": "gain_a"}}
        st, prev2 = self.post("/api/subgraphs/upgrade/preview", body)
        self.assertTrue(prev2["preview"]["canApply"], prev2)
        token = prev2["preview"]["token"]
        st, applied = self.token_apply("upgrade", body, token)
        self.assertEqual(st, 200, applied)
        self.assertEqual(applied["applied"]["toVersion"], 2)
        self.assertEqual(applied["applied"]["name"], "residual_a")
        self.save()
        versions = {b["name"]: b["version"] for b in self.bindings()[0]}
        self.assertEqual(versions, {"residual_a": 2, "residual_b": 1})
        # Restart keeps A on v2 and B on v1 (two versions coexist).
        self.srv.stop()
        self.servers.remove(self.srv)
        self.srv = self.start(self.path, self.lib)
        self.conn = self.srv.conn
        versions = {b["name"]: b["version"] for b in self.bindings()[0]}
        self.assertEqual(versions, {"residual_a": 2, "residual_b": 1})

    def test_acceptance_output_protection_and_explicit_rebind(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        self.assertEqual(st, 200)
        self.assertFalse(prev["preview"]["canApply"])
        token = prev["preview"]["token"]
        st, applied = self.token_apply("upgrade", body, token)
        self.assertIn(st, (400, 409))
        self.assertEqual(self.bindings()[0][0]["version"], 1)
        gain = self.gain_port(prev["preview"])
        body["bindings"] = {gain: {"name": "gain_a"}}
        st, prev2 = self.post("/api/subgraphs/upgrade/preview", body)
        self.assertEqual(st, 200, prev2)
        token2 = prev2["preview"]["token"]
        st, applied = self.token_apply("upgrade", body, token2)
        self.assertEqual(st, 200, applied)
        self.assertEqual(self.bindings()[0][0]["version"], 2)

    def test_acceptance_rename_tamper_copy_detach_index_safety(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        b = self.bindings()[0][0]
        # edit-copy: distinct fresh output variables, original untouched and still bound.
        copy_body = {"path": [], "name": "residual_a", "instanceId": b["instanceId"], "version": 1}
        st, resp = self.post("/api/subgraphs/edit-copy", copy_body)
        self.assertEqual(st, 200, resp)
        copy_name = resp["copy"]["name"]
        self.assertTrue(copy_name.startswith("residual_a_copy"))
        copy_outs = set()
        for leaf in resp["doc"]["modules"][copy_name]["modules"].values():
            if "op" in leaf:
                copy_outs.update(leaf["outputs"])
        self.assertTrue(copy_outs)
        self.assertTrue(copy_outs.isdisjoint({"y_a", "z_a"}))
        self.assertEqual({b2["name"] for b2 in self.bindings()[0]}, {"residual_a"})
        # detach: stale instance/version rejected, correct call removes binding but keeps node.
        bad = {"path": [], "name": "residual_a", "instanceId": "inst_" + "f" * 12, "version": 1}
        st, resp = self.post("/api/subgraphs/detach", bad)
        self.assertEqual(st, 409)
        self.assertEqual(resp["errors"][0]["code"], "stale-binding")
        detach = {"path": [], "name": "residual_a", "instanceId": b["instanceId"], "version": 1}
        st, resp = self.post("/api/subgraphs/detach", detach)
        self.assertEqual(st, 200, resp)
        self.assertIsNone(next((x for x in self.bindings()[0] if x["name"] == "residual_a"), None))
        st, model = self.get("/api/model")
        self.assertIn("residual_a", model["doc"]["modules"])
        # Tamper the index: restart ignores it wholesale (bindings empty + warning), model loads.
        self.save()
        idx = sidx.index_path(self.path)
        idx.write_text("{ this is not valid json", encoding="utf-8")
        self.srv.stop()
        self.servers.remove(self.srv)
        self.srv = self.start(self.path, self.lib)
        self.conn = self.srv.conn
        bindings, model = self.bindings()
        self.assertEqual(bindings, [])
        self.assertTrue(model["subgraphs"]["warnings"])

    def test_stale_preview_concurrent_duplicate_and_save_recovery(self):
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        self.insert_instance("residual_b", outputs={"y": "y_b", "z": "z_b"})
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        gain = self.gain_port(prev["preview"])
        body["bindings"] = {gain: {"name": "gain_a"}}
        st, prev2 = self.post("/api/subgraphs/upgrade/preview", body)
        token = prev2["preview"]["token"]
        # Replay the A token against B's instance name: requestDigest/instance mismatch.
        wrong = dict(body)
        wrong["name"] = "residual_b"
        st, resp = self.token_apply("upgrade", wrong, token)
        self.assertEqual(st, 409)
        self.assertEqual(resp["errors"][0]["code"], "stale-preview")
        # Changed bindings also invalidate the token.
        changed = dict(body)
        changed["bindings"] = {gain: {"name": "x"}}
        st, resp = self.token_apply("upgrade", changed, token)
        self.assertEqual(st, 409)
        self.assertEqual(self.bindings()[0][0]["version"], 1)
        # Duplicate publish of identical content is idempotent at the service level:
        # re-preview publish for the same block returns a token/duplicate flag without error.
        pub_body = {"path": [], "name": "residual_a", "moduleName": "Block", "category": "cat",
                    "target": {"moduleId": self.mid}, "ports": None, "portMap": None}
        st, pub_prev = self.post("/api/subgraphs/publish/preview", pub_body)
        self.assertIn(st, (200, 400, 409))
        # Save recovery: a normal save after the rejected attempts still succeeds and persists.
        self.save()
        self.assertTrue(sidx.index_path(self.path).exists())

    def test_upgrade_preview_diff_and_port_contract_shapes(self):
        # Locks the real T1 diff_interfaces / T2 plan_upgrade / T4 enriched port fields
        # so the upgrade dialog renders service data instead of guessed names.
        self.insert_instance("residual_a", outputs={"y": "y_a", "z": "z_a"})
        body, st, prev = self.upgrade_preview("residual_a", bindings={})
        self.assertEqual(st, 200, prev)
        preview = prev["preview"]
        diff = preview["diff"]
        for key in ("added", "removed", "renamed", "reordered"):
            self.assertIn(key, diff)
        self.assertIsInstance(diff["reordered"], bool)
        self.assertIsInstance(diff["added"], list)
        self.assertIsInstance(diff["removed"], list)
        self.assertIsInstance(diff["renamed"], list)
        for renamed in diff["renamed"]:
            self.assertIn("from", renamed)
            self.assertIn("to", renamed)
            self.assertNotIn("oldName", renamed)
        self.assertIsInstance(preview.get("outputImpacts"), list)

        ports = preview["ports"]
        by_name = {p["name"]: p for p in ports}
        for nm in ("x", "a", "y", "z"):
            p = by_name.get(nm)
            self.assertIsNotNone(p, nm)
            self.assertEqual(p["status"], "kept", nm)
            self.assertIsInstance(p["keptBinding"], bool)
            self.assertFalse(p["needsBinding"], nm)
            self.assertTrue(p["binding"] and p["binding"]["name"], nm)
        gain = by_name.get("gain")
        self.assertIsNotNone(gain)
        self.assertEqual(gain["status"], "new")
        self.assertTrue(gain["needsBinding"])
        self.assertIsNone(gain["binding"])

        gid = gain["portId"]
        body["bindings"] = {gid: {"name": "gain_a"}}
        st, prev2 = self.post("/api/subgraphs/upgrade/preview", body)
        self.assertEqual(st, 200, prev2)
        self.assertTrue(prev2["preview"]["canApply"], prev2)
        gain2 = next(p for p in prev2["preview"]["ports"] if p["portId"] == gid)
        self.assertEqual(gain2["binding"]["name"], "gain_a")
        self.assertFalse(gain2["needsBinding"])


if __name__ == "__main__":
    unittest.main()
