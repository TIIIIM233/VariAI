"""End-to-end refresh + explicit rebind for eleven dirty Attention instances.

Synthetic AppState/LocalTransport only (no server, browser, process, example or
user data). External sidecars add softmax and Attention v6/v7/v8; refresh must
keep the dirty graph, then explicit target-port bindings upgrade 10 v3 -> v6 and
1 v4 -> v7 without saving, detaching or losing edits.
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "src")]

from desktop.local_transport import LocalTransport  # noqa: E402
from vari_ai import module as module_module, shape_ops as shape_ops_module  # noqa: E402
from vari_ai import subgraph_expand as sx, subgraph_index as sidx  # noqa: E402
from vari_ai import subgraph_ports as sp, subgraph_store as store  # noqa: E402
from vari_ai.app import layout_store, op_store, subgraph_service as svc  # noqa: E402
from vari_ai.app.server import AppState  # noqa: E402

MODULE_ID = "mod_" + "a" * 12
INPUT_VARIABLES = {"q": "q_in", "k": "k_in"}
KEEP_SOURCE = "def rf_keep(x):\n    return x\n"
SOFTMAX_SOURCE = "def softmax(x, y):\n    return x\n"
REFRESH = "/api/desktop/refresh"
PREVIEW = "/api/subgraphs/upgrade/preview"
APPLY = "/api/subgraphs/upgrade"
HEADERS = {
    "Host": "variai.invalid",
    "Origin": "https://variai.invalid",
    "Sec-Fetch-Site": "same-origin",
    "X-VariAI-Request": "1",
    "Content-Type": "application/json",
}
REFRESH_KEYS = {"ok", "ops", "shapes", "scope_shapes", "library"}


def _attention_source(version):
    """q,k -> out; gate is add for old versions and softmax from v6."""
    return {
        "version": 2,
        "variables": {
            "q": {"dtype": "float32", "shape": [4, 8]},
            "k": {"dtype": "float32", "shape": [4, 8]},
            "out": {"dtype": "float32"},
        },
        "modules": {
            "block": {
                "description": f"Attention v{version}",
                "paramDefs": {"order": {"type": "int", "default": 1}},
                "variables": {},
                "modules": {
                    "gate": {
                        "op": "softmax" if version >= 6 else "add",
                        "inputs": ["q", "k"],
                        "outputs": ["out"],
                    }
                },
            }
        },
    }


def _publish_attention(library, version):
    """Append one version with fresh port ids; softmax exists only in the sidecar."""
    built = sp.build_snapshot(_attention_source(version), [], "block")
    snapshot = built["snapshot"]
    iface = sp.build_interface(
        built["candidates"],
        seed=f"rf-flow-attention-v{version}",
        inputs=[{"key": n, "name": n} for n in ("q", "k")],
        outputs=[{"key": "out", "name": "out"}],
    )
    name = "softmax" if version >= 6 else "add"
    fingerprint = sx.op_fingerprint(name) or "sha256:" + hashlib.sha256(
        SOFTMAX_SOURCE.encode("utf-8")
    ).hexdigest()
    definition = {
        "snapshot": snapshot,
        "interface": iface["interface"],
        "dependencies": [],
        "ops": [{"name": name, "fingerprint": fingerprint}],
    }
    sp.validate_definition(definition)
    semantic = sp.semantic_digest(definition, iface["port_origins"])
    store.publish_version(
        library,
        module_id=MODULE_ID,
        expected_latest=version - 1,
        expected_digest=sp.definition_digest(definition),
        expected_semantic=semantic,
        build=lambda _lib: {
            "moduleName": "Attention",
            "category": "cat",
            "definition": definition,
            "semanticDigest": semantic,
        },
    )
    return iface["interface"]


def _ops_text(*entries):
    return json.dumps({"version": 1, "ops": [{"name": n, "source": s} for n, s in entries]}, ensure_ascii=False)


def _write_stamp(path, text):
    """Write a sidecar and advance mtime so its metadata differs from the baseline."""
    path.write_text(text, encoding="utf-8")
    info = path.stat()
    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns + 10_000_000))


class RefreshUpgradeFlowTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-refresh-upgrade-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.local, self.library = self.root / "localappdata", self.root / "library"
        self.local.mkdir()
        self.library.mkdir()
        env = mock.patch.dict(
            os.environ,
            {"LOCALAPPDATA": str(self.local), "VARI_AI_LIBRARY_DIR": str(self.library)},
        )
        env.start()
        self.addCleanup(env.stop)
        self._installed = dict(shape_ops_module._INSTALLED)
        self._registry = dict(module_module._REGISTRY)
        self.addCleanup(self._restore_registries)

    def _restore_registries(self):
        shape_ops_module._INSTALLED.clear()
        shape_ops_module._INSTALLED.update(self._installed)
        module_module._REGISTRY.clear()
        module_module._REGISTRY.update(self._registry)

    def _send(self, method, path, body=""):
        self._mid += 1
        text = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
        response = self.transport.request(
            {"id": self._mid, "method": method, "path": path, "headers": HEADERS, "body": text}
        )
        return response["status"], json.loads(response["body"])

    def _assert_files(self, snapshot):
        for path, raw in snapshot.items():
            self.assertEqual(path.read_bytes(), raw, path.name)

    def test_refresh_then_explicit_rebind_keeps_dirty_eleven_instance_graph(self):
        self._mid, self.dispatch = 0, []
        ifaces = {v: _publish_attention(self.library, v) for v in range(1, 6)}
        model = self.root / "Model.json"
        model.write_text(
            json.dumps({
                "version": 2,
                "modules": {},
                "variables": {
                    "q_in": {"dtype": "float32", "shape": [4, 8]},
                    "k_in": {"dtype": "float32", "shape": [4, 8]},
                },
            }),
            encoding="utf-8",
        )
        ops_file = op_store.ops_path(model)
        _write_stamp(ops_file, _ops_text(("rf_keep", KEEP_SOURCE)))
        state = self.state = AppState(model, library_dir=self.library)
        self.transport = LocalTransport(state, self.dispatch.append)
        for index in range(11):
            name, version = f"attn_{index:02d}", 3 if index < 10 else 4
            bindings = {
                p["portId"]: {"name": INPUT_VARIABLES[p["name"]]}
                for p in ifaces[version]["inputs"]
            }
            bindings.update({
                p["portId"]: {"name": f"{name}_{p['name']}", "create": True}
                for p in ifaces[version]["outputs"]
            })
            body = {
                "path": [],
                "moduleId": MODULE_ID,
                "version": version,
                "name": name,
                "bindings": bindings,
            }
            preview = svc.insert_preview(state, body)["preview"]
            self.assertTrue(preview["canApply"], preview["errors"])
            svc.insert(state, {**body, "expected": preview["token"]})
        state.save()
        # Dirty in-memory edits only (incl. consumer "post" reading attn_00_out); disk stays old.
        doc = copy.deepcopy(state.payload()["doc"])
        for index in range(11):
            doc["modules"][f"attn_{index:02d}"].update(
                description=f"手写说明 {index:02d}",
                params={"order": index + 1},
            )
        doc["variables"]["final"] = {"dtype": "float32"}
        doc["modules"]["post"] = {
            "op": "add",
            "inputs": ["attn_00_out", "attn_00_out"],
            "outputs": ["final"],
        }
        status, edited = self._send("PUT", "/api/model", doc)
        self.assertEqual(status, 200, edited)
        dirty_text = state.text
        shapes, scope_shapes = copy.deepcopy(state.shapes), copy.deepcopy(state.scope_shapes)
        old_bindings = {b["name"]: copy.deepcopy(b) for b in state.bindings}
        self.assertNotEqual(dirty_text, model.read_text(encoding="utf-8"))
        saved = layout_store.save_layout(
            model,
            state.text,
            {json.dumps(["module", "post"]): {"x": 1, "y": 2}},
            {},
        )
        self.assertTrue(saved["ok"] and saved["saved"], saved)
        files = {
            p: p.read_bytes()
            for p in (model, sidx.index_path(model), layout_store.layout_path(model))
        }

        # External sidecars: softmax joins ops; Attention v6/v7/v8 join the library.
        for version in (6, 7, 8):
            ifaces[version] = _publish_attention(self.library, version)
        _write_stamp(ops_file, _ops_text(("rf_keep", KEEP_SOURCE), ("softmax", SOFTMAX_SOURCE)))
        files[ops_file] = ops_file.read_bytes()
        files[self.library / "library.json"] = (self.library / "library.json").read_bytes()

        # Manual refresh works with AI collaboration off and only touches memory.
        self.assertFalse(self.transport.live.enabled)
        status, refreshed = self._send("POST", REFRESH, {})
        self.assertEqual((status, set(refreshed)), (200, REFRESH_KEYS), refreshed)
        self.assertTrue(refreshed["ok"])
        self.assertEqual(set(state.ops), {"rf_keep", "softmax"})
        self.assertEqual({e["op"] for e in refreshed["ops"]} & {"rf_keep", "softmax"}, {"rf_keep", "softmax"})
        self.assertEqual([v["version"] for v in refreshed["library"]["modules"][0]["versions"]], list(range(1, 9)))
        # Refresh neither reloads nor upgrades/detaches: dirty text, bindings and inference stay.
        self.assertEqual(
            (state.text, state.bindings, state.shapes, state.scope_shapes),
            (dirty_text, list(old_bindings.values()), shapes, scope_shapes),
        )
        self._assert_files(files)
        # Explicit upgrades: only status=new target ports need rebind, matched by unique
        # direction+name to the old variable; outputs reuse it (never create).
        for name, old in old_bindings.items():
            old_vars, target = old["ports"], {3: 6, 4: 7}[old["version"]]
            by_key = {(e["direction"], e["name"]): old_vars[e["portId"]] for e in old["portOrder"]}
            body = {"path": [], "name": name, "version": target, "bindings": {}}
            status, data = self._send("POST", PREVIEW, body)
            preview = data["preview"]
            self.assertEqual(
                (status, preview["fromVersion"], preview["toVersion"], preview["canApply"]),
                (200, old["version"], target, False),
            )
            codes = {issue["code"] for issue in preview["errors"]}
            self.assertIn("rebind-required", codes)
            new_ports = [p for p in preview["ports"] if p["status"] == "new"]
            if name == "attn_00":  # its old output still has the post reader: needs a target binding
                self.assertIn("output-still-read", codes)
            body["bindings"] = {
                p["portId"]: {"name": by_key[(p["direction"], p["name"])]}
                for p in new_ports
            }
            status, data = self._send("POST", PREVIEW, body)
            preview = data["preview"]
            self.assertEqual((status, preview["canApply"], preview["errors"]), (200, True, []))
            if name == "attn_00":
                old_id = old["portOrder"][0]["portId"]
                mixed = {**body["bindings"], old_id: {"name": old_vars[old_id]}}
                status, bad = self._send("POST", PREVIEW, {**body, "bindings": mixed})
                issue = next(i for i in bad["preview"]["errors"] if i["code"] == "binding-invalid")
                self.assertEqual(issue["path"], f"bindings.{old_id}")
                self.assertIn("status=removed", issue["message"])
            status, applied = self._send("POST", APPLY, {**body, "expected": preview["token"]})
            self.assertEqual(status, 200, applied)
            binding = next(b for b in state.bindings if b["name"] == name)
            self.assertEqual((binding["instanceId"], binding["version"]), (old["instanceId"], target))
            self.assertEqual(
                binding["ports"],
                {p["portId"]: by_key[(p["direction"], p["name"])] for p in new_ports},
            )
            order = [("input", p["name"]) for p in ifaces[target]["inputs"]] + [
                ("output", p["name"]) for p in ifaces[target]["outputs"]
            ]
            self.assertEqual([(e["direction"], e["name"]) for e in binding["portOrder"]], order)

        # 10 x v3 -> v6 and 1 x v4 -> v7 (not the newest v8); nothing detached, saved or lost:
        # ids, variables, params.order, descriptions, other edits, dirty, shapes and files stay.
        self.assertEqual(Counter(b["version"] for b in state.bindings), {6: 10, 7: 1})
        self.assertEqual(
            {b["name"]: b["instanceId"] for b in state.bindings},
            {n: b["instanceId"] for n, b in old_bindings.items()},
        )
        self.assertEqual((state.shapes, state.scope_shapes), (shapes, scope_shapes))
        final = state.payload()["doc"]
        self.assertEqual(final["modules"]["post"], doc["modules"]["post"])
        for index in range(11):
            node = final["modules"][f"attn_{index:02d}"]
            self.assertEqual(
                (node["description"], node["params"]),
                (f"手写说明 {index:02d}", {"order": index + 1}),
            )
        self.assertNotEqual(state.text, model.read_text(encoding="utf-8"))
        self._assert_files(files)


if __name__ == "__main__":
    unittest.main(verbosity=2)
