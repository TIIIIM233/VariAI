"""Cross-end live-canvas acceptance: real Mailbox -> LiveCommands -> LiveSession/LocalTransport -> skill client.

No browser, window, HTTP listener, thread or process is started.  Every model,
mailbox and library lives under one throwaway temp root; LOCALAPPDATA and
VARI_AI_LIBRARY_DIR are patched in-process.  The Python suite drives the page
half of the protocol explicitly (the real JS controller is covered by
tests/js/ai-live-integration.test.mjs), so every field crossing the native
route boundary is asserted here against the real server-side modules.
"""

from __future__ import annotations

import copy
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

_ROOT = Path(__file__).resolve().parent.parent
_SRC = _ROOT / "src"
_SKILL_SCRIPTS = _ROOT / ".agents" / "skills" / "variai-edit" / "scripts"
for _path in (str(_ROOT), str(_SRC), str(_SKILL_SCRIPTS)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from vari_ai import module as module_module  # noqa: E402
from vari_ai import shape_ops as shape_ops_module  # noqa: E402
from vari_ai import subgraph_expand as sx  # noqa: E402
from vari_ai import subgraph_ports as sp  # noqa: E402
from vari_ai import subgraph_store as store  # noqa: E402
from vari_ai import subgraph_index as sidx  # noqa: E402
from vari_ai.app.server import AppState  # noqa: E402
from desktop import local_transport as transport_module  # noqa: E402
from desktop.local_transport import LocalTransport  # noqa: E402
import variai_live as live_client  # noqa: E402


# Minimal synthetic fixture, independent from every repository example/model.
BASE_MODEL = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", 2]},
        "a": {"dtype": "float32", "shape": ["B", 2]},
        "y": {"dtype": "float32"},
        "z": {"dtype": "float32"},
        "unused": {"dtype": "float32"},
        "spare": {"dtype": "float32"},
    },
    "modules": {
        "join": {"op": "concat", "inputs": ["x", "a"], "outputs": ["y"], "axis": 1},
        "scale": {"op": "add", "inputs": ["y", "y"], "outputs": ["z"]},
    },
}

# Insert target with a nested scope so both a locked root and an ancestor bypass
# are representable without touching any real library/model.
INSERT_MODEL = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32"},
        "a": {"dtype": "float32"},
        "gain": {"dtype": "float32"},
    },
    "modules": {"outer": {"variables": {}, "modules": {
        "sib": {"variables": {}, "modules": {}},
    }}},
}


def pkey(path, kind, name):
    return json.dumps([*path, kind, name], ensure_ascii=False, separators=(",", ":"))


def ekey(path, module, kind, index, variable):
    return json.dumps([path, module, kind, index, variable], ensure_ascii=False,
                      separators=(",", ":"))


def patch_layout(layout, patch):
    """Page-side layout patch application (frontend owns key validation)."""
    out = copy.deepcopy(layout)
    for section in ("positions", "edgeStyles"):
        for key, value in (patch.get(section) or {}).items():
            if value is None:
                out[section].pop(key, None)
            else:
                out[section][key] = copy.deepcopy(value)
    return out


def _leaf(op, inputs, output):
    return {"op": op, "inputs": list(inputs), "outputs": [output]}


# One published two-input / two-output subgraph definition, built only from the
# synthetic fixture above (same public store service the UI publish flow uses).
LIB_MODEL = {
    "version": 2,
    "variables": {"x": {"dtype": "float32"}, "a": {"dtype": "float32"},
                  "y": {"dtype": "float32"}, "z": {"dtype": "float32"}},
    "modules": {"block": {"variables": {}, "modules": {
        "add1": _leaf("add", ["x", "a"], "y"),
        "mul1": _leaf("mul", ["x", "a"], "z"),
    }}},
}
LIB_MODULE_ID = "mod_" + "7" * 12


def _library_definition(model, *, seed):
    built = sp.build_snapshot(model, [], "block")
    cands = built["candidates"]
    args = {}
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        args[list_key] = [{"key": c["key"], "name": c["key"]} for c in cands
                          if c["direction"] == direction]
    iface = sp.build_interface(cands, seed=seed, previous_ports=None, port_map={}, **args)
    snapshot = built["snapshot"]
    ops = sx.collect_ops(snapshot)
    definition = {"snapshot": snapshot, "interface": iface["interface"],
                  "dependencies": [], "ops": ops}
    return {"definition": definition, "interface": iface["interface"],
            "port_origins": iface["port_origins"],
            "semantic": sp.semantic_digest(definition, iface["port_origins"]),
            "definitionDigest": sp.definition_digest(definition)}


class LiveIntegrationBase(unittest.TestCase):
    MODEL = BASE_MODEL

    def setUp(self):
        tmp_parent = os.environ.get("VARI_AI_LIVE_TEST_TMP") or None
        self._tmp = tempfile.mkdtemp(prefix="variai-ai-live-int-", dir=tmp_parent)
        self.addCleanup(shutil.rmtree, self._tmp, True)
        self.root = Path(self._tmp)
        self.local = self.root / "localappdata"
        self.lib = self.root / "library"
        self.local.mkdir(parents=True, exist_ok=True)
        self.lib.mkdir(parents=True, exist_ok=True)
        self._env = mock.patch.dict(os.environ, {
            "LOCALAPPDATA": str(self.local),
            "VARI_AI_LIBRARY_DIR": str(self.lib),
        })
        self._env.start()
        self.addCleanup(self._env.stop)
        self.epoch = 7
        self.model_path = self.root / "synthetic-live-model.json"
        self.model_path.write_text(json.dumps(self.MODEL, ensure_ascii=False), encoding="utf-8")
        self.original_bytes = self.model_path.read_bytes()
        self.state = AppState(self.model_path, library_dir=self.lib)
        self.dispatch_items = []
        self.transport = LocalTransport(self.state, self.dispatch_items.append)
        self._mid = 0
        home = self.raw("GET", "/")
        self.assertEqual(home["status"], 200, home["body"][:400])
        self.assertIn('id="vai-ai-live"', home["body"])
        self.boot = self.status()["bootId"]
        self.assertFalse(self.status()["enabled"])

    # -- raw transport helpers -------------------------------------------

    def raw(self, method, path, payload=None, headers=None):
        self._mid += 1
        wire = {"Host": "variai.invalid"}
        if method == "POST":
            wire.update({"Origin": "https://variai.invalid",
                         "Content-Type": "application/json",
                         "X-VariAI-Request": "1"})
        if headers:
            wire.update(headers)
        body = "" if payload is None else json.dumps(payload, ensure_ascii=False)
        return self.transport.request({
            "id": self._mid, "method": method, "path": path,
            "headers": wire, "body": body,
        })

    def status(self):
        resp = self.raw("GET", "/api/ai/status")
        self.assertEqual(resp["status"], 200, resp["body"][:400])
        data = json.loads(resp["body"])
        self.assertEqual(set(data), {"ok", "bootId", "enabled"})
        self.assertNotIn("token", resp["body"].lower())
        return data

    def post(self, suffix, payload):
        resp = self.raw("POST", "/api/ai/" + suffix, payload)
        self.assertEqual(resp["status"], 200, resp["body"][:800])
        return json.loads(resp["body"])

    def refresh(self):
        resp = self.raw("POST", "/api/desktop/refresh", {})
        self.assertEqual(resp["status"], 200, resp["body"][:800])
        return json.loads(resp["body"])

    def enable(self):
        result = self.transport.live.set_enabled(True)
        self.assertTrue(result["enabled"])
        self.assertEqual(result["bootId"], self.boot)
        self.assertIsNotNone(live_client.read_session(str(self.model_path)))
        return result

    def publish(self, op, args=None, revision=None, *, ttl_ms=30000):
        request = live_client.make_request(str(self.model_path), op,
                                           {} if args is None else args,
                                           revision, ttl_ms=ttl_ms)
        live_client.publish_request(str(self.model_path), request)
        return request

    def next_request(self):
        result = self.post("next", {"bootId": self.boot})
        self.assertTrue(result["ok"], result)
        return result.get("request")

    def claim(self, request):
        taken = self.next_request()
        self.assertIsNotNone(taken)
        self.assertEqual(set(taken), {"reqId", "op", "args", "ifRevision", "expiresAt"})
        self.assertEqual(taken["reqId"], request["reqId"])
        self.assertNotIn("token", json.dumps(taken, ensure_ascii=False))
        self.assertNotIn("sessionId", json.dumps(taken, ensure_ascii=False))
        self.assertNotIn("nonce", json.dumps(taken, ensure_ascii=False))
        return taken

    def snapshot_result(self, revision, layout, *, busy=False, pending=None, dirty=False,
                        forged=False):
        payload = self.state.payload()
        result = {
            "status": "ok",
            "revision": revision,
            "doc": payload["doc"],
            "shapes": payload["shapes"],
            "scope_shapes": payload["scope_shapes"],
            "bindings": payload["subgraphs"]["bindings"],
            "layout": copy.deepcopy(layout),
            "busy": bool(busy),
            "pending": copy.deepcopy(pending),
            "dirty": bool(dirty),
        }
        if forged:
            result.update({
                "lastApplied": {"reqId": "forged", "revision": "forged"},
                "library": {"forged": True},
                "token": "forged-token", "sessionId": "forged-session",
                "nonce": "forged-nonce", "reqId": "forged-req",
            })
        return result

    def snapshot_roundtrip(self, revision, layout, **kwargs):
        request = self.publish("snapshot", {})
        taken = self.claim(request)
        self.assertEqual(taken["op"], "snapshot")
        self.assertEqual(taken["args"], {})
        self.assertIsNone(taken["ifRevision"])
        replied = self.post("reply", {
            "bootId": self.boot, "reqId": request["reqId"],
            "result": self.snapshot_result(revision, layout, **kwargs),
        })
        self.assertTrue(replied["ok"], replied)
        receipt = live_client.read_receipt(str(self.model_path), request)
        self.assertIsNotNone(receipt)
        return receipt

    def assert_no_secrets(self, text):
        lowered = text.lower()
        for forbidden in ("token", "sessionid", "nonce"):
            self.assertNotIn(forbidden, lowered)

    def assert_original_model_untouched(self):
        self.assertEqual(self.model_path.read_bytes(), self.original_bytes)


class AxisEditIntegrationTests(LiveIntegrationBase):
    def test_snapshot_axis_edit_layout_roundtrip_is_in_memory_and_idempotent(self):
        # Before the native switch is enabled there is no session: the client
        # refuses to fall back to any offline file write.
        with self.assertRaises(live_client.LiveError) as no_session:
            live_client.make_request(str(self.model_path), "snapshot", {})
        self.assertEqual(no_session.exception.status, "no-session")

        self.enable()
        layout0 = {
            "positions": {
                pkey([], "variable", "x"): {"x": 10, "y": 20},
                pkey([], "variable", "a"): {"x": 11, "y": 22},
                pkey([], "module", "join"): {"x": 30, "y": 40},
            },
            "edgeStyles": {
                ekey([], "join", "inputs", 0, "x"): {"mode": "elbow"},
                ekey([], "join", "outputs", 0, "y"): {"mode": "curve"},
            },
        }
        old_doc = json.loads(self.state.text)
        old_shapes = copy.deepcopy(self.state.shapes)
        self.assertEqual(old_doc["modules"]["join"]["axis"], 1)
        self.assertEqual(old_shapes["y"], ["B", 4])

        # Snapshot round-trip: page result is augmented with trusted
        # lastApplied/library, stripped of forged envelope secrets, and the
        # returned receipt is accepted only by the matching request identity.
        snap1 = self.snapshot_roundtrip("R1", layout0, forged=True, dirty=True)
        self.assertEqual(snap1["status"], "ok")
        self.assertEqual(snap1["revision"], "R1")
        self.assertIsNone(snap1["lastApplied"])
        self.assertIsInstance(snap1["library"], dict)
        self.assertIn("modules", snap1["library"])
        self.assertNotIn("token", snap1)
        # Raw receipts legitimately echo reqId/nonce/sessionId for request
        # identity; only the token must never reappear. clean_output strips the
        # envelope identity fields (asserted below).
        self.assertTrue(snap1["reqId"].startswith("r-"))
        self.assertEqual(snap1["doc"], old_doc)
        self.assertEqual(snap1["layout"], layout0)
        self.assertIs(snap1["busy"], False)
        self.assertIsNone(snap1["pending"])
        self.assertIs(snap1["dirty"], True)
        clean1 = live_client.clean_output(snap1, "snapshot")
        self.assertTrue(clean1["ok"])
        self.assertEqual(clean1["status"], "ok")
        self.assertEqual(clean1["op"], "snapshot")
        self.assert_no_secrets(json.dumps(clean1, ensure_ascii=False))
        self.assertEqual(self.dispatch_items, [])
        self.assert_original_model_untouched()

        patch = {
            "positions": {
                pkey([], "module", "join"): {"x": 55, "y": 66},
                pkey([], "variable", "a"): None,
            },
            "edgeStyles": {
                ekey([], "join", "inputs", 0, "x"): {"mode": "straight"},
                ekey([], "join", "outputs", 0, "y"): None,
            },
        }
        expected_layout = patch_layout(layout0, patch)
        edit_args = {"plan": [{"op": "axis", "name": "join", "value": 0}],
                     "layout": patch}
        edit_req = self.publish("edit", edit_args, "R1")
        taken = self.claim(edit_req)
        self.assertEqual(taken["op"], "edit")
        self.assertEqual(taken["args"], edit_args)
        self.assertEqual(taken["ifRevision"], "R1")
        self.assertIsInstance(taken["expiresAt"], int)

        prepared = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": edit_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(prepared["ok"], prepared)
        self.assertIsInstance(prepared["prepareId"], str)
        self.assertEqual(prepared["layout"], patch)
        candidate = prepared["payload"]
        self.assertEqual(candidate["doc"]["modules"]["join"]["axis"], 0)
        self.assertEqual(candidate["shapes"]["y"], ["2 * B", 2])
        self.assertNotEqual(candidate["shapes"]["y"], old_shapes["y"])
        # Prepare runs on a shadow copy: real state and model file are untouched.
        self.assertEqual(json.loads(self.state.text), old_doc)
        self.assertEqual(self.state.shapes, old_shapes)
        self.assert_original_model_untouched()
        last_applied_before_commit = self.transport.live.last_applied
        self.assertIsNone(last_applied_before_commit)

        commit_body = {
            "bootId": self.boot, "reqId": edit_req["reqId"],
            "prepareId": prepared["prepareId"], "revision": "R2",
        }
        committed = self.post("plan/commit", commit_body)
        self.assertTrue(committed["ok"], committed)
        self.assertEqual(committed["payload"]["doc"], candidate["doc"])
        self.assertEqual(self.transport.live.last_applied,
                         {"reqId": edit_req["reqId"], "revision": "R2"})
        self.assertEqual(json.loads(self.state.text)["modules"]["join"]["axis"], 0)
        self.assertEqual(self.state.shapes["y"], ["2 * B", 2])
        self.assert_original_model_untouched()

        # A lost commit response is retried with the same prepareId/revision:
        # the same result comes back and the state is not changed twice.
        retried = self.post("plan/commit", commit_body)
        self.assertEqual(retried, committed)
        # A lost reply is recovered by next re-delivering the same claimed item.
        redelivered = self.post("next", {"bootId": self.boot})
        self.assertTrue(redelivered["ok"], redelivered)
        self.assertEqual(redelivered["request"]["reqId"], edit_req["reqId"])
        self.assertEqual(json.loads(self.state.text)["modules"]["join"]["axis"], 0)

        reply_result = {"status": "applied", "revision": "R2"}
        if prepared["payload"].get("applied") is not None:
            reply_result["applied"] = prepared["payload"]["applied"]
        replied = self.post("reply", {
            "bootId": self.boot, "reqId": edit_req["reqId"], "result": reply_result,
        })
        self.assertTrue(replied["ok"], replied)
        receipt = live_client.read_receipt(str(self.model_path), edit_req)
        self.assertIsNotNone(receipt)
        self.assertEqual(receipt["status"], "applied")
        self.assertEqual(receipt["revision"], "R2")
        self.assertNotIn("token", receipt)
        self.assertEqual(receipt["reqId"], edit_req["reqId"])
        self.assertEqual(receipt["nonce"], edit_req["nonce"])
        self.assertEqual(receipt["sessionId"], edit_req["sessionId"])
        clean_edit = live_client.clean_output(receipt, "edit", edit_req["reqId"])
        self.assertTrue(clean_edit["ok"], clean_edit)
        self.assertEqual(clean_edit["op"], "edit")
        self.assertEqual(clean_edit["status"], "applied")
        self.assertEqual(clean_edit["revision"], "R2")
        self.assert_no_secrets(json.dumps(clean_edit, ensure_ascii=False))

        # Same reqId re-sent after its receipt exists: no second execution, the
        # original receipt is returned, state/lastApplied are unchanged.
        state_after_edit = copy.deepcopy(self.state.payload())
        live_client.publish_request(str(self.model_path), edit_req)
        self.assertIsNone(self.next_request())
        self.assertEqual(self.state.payload(), state_after_edit)
        self.assertEqual(self.transport.live.last_applied,
                         {"reqId": edit_req["reqId"], "revision": "R2"})
        same_receipt = live_client.read_receipt(str(self.model_path), edit_req)
        self.assertEqual(same_receipt["revision"], "R2")

        # The next snapshot observes the committed doc/shapes and trusts
        # lastApplied from native (never from the page).
        snap2 = self.snapshot_roundtrip("R2", expected_layout)
        self.assertEqual(snap2["doc"], state_after_edit["doc"])
        self.assertEqual(snap2["shapes"]["y"], ["2 * B", 2])
        self.assertEqual(snap2["layout"], expected_layout)
        self.assertEqual(snap2["lastApplied"],
                         {"reqId": edit_req["reqId"], "revision": "R2"})
        self.assert_original_model_untouched()
        # Layout is page-memory only: no layout sidecar was written next to the model.
        self.assertFalse((self.root / "synthetic-live-model.layout.json").exists())


class DeleteSelectionIntegrationTests(LiveIntegrationBase):
    def test_multi_step_delete_selection_is_atomic_and_legacy_delete_is_refused(self):
        self.enable()
        layout = {"positions": {}, "edgeStyles": {}}
        self.snapshot_roundtrip("R1", layout)
        state_before_refused = copy.deepcopy(self.state.payload())
        existing = self.publish("edit", {
            "plan": [{"op": "delete_selection", "scope": [], "items": [
                {"kind": "variable", "name": "x"},  # still read: whole step must reject
            ]}],
        }, "R1")
        taken = self.claim(existing)
        rejected = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": existing["reqId"], "epoch": self.epoch,
        })
        self.assertFalse(rejected["ok"])
        self.assertEqual(rejected["status"], "rejected")
        self.assertTrue(rejected["errors"])
        self.assertEqual(self.state.payload(), state_before_refused)
        self.assertIn("x", self.state.payload()["doc"]["variables"])
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": existing["reqId"],
            "result": {"status": "rejected", "revision": "R1",
                       "errors": rejected["errors"]},
        })["ok"])
        self.assertEqual(live_client.read_receipt(str(self.model_path), existing)["status"],
                         "rejected")

        # Multi-step plan: a describe step followed by one delete_selection that
        # removes two unreferenced variables atomically.
        plan = [
            {"op": "describe", "scope": [], "kind": "variable", "name": "unused",
             "description": "to be removed"},
            {"op": "delete_selection", "scope": [], "items": [
                {"kind": "variable", "name": "unused"},
                {"kind": "variable", "name": "spare"},
            ]},
        ]
        req = self.publish("edit", {"plan": plan}, "R1")
        self.claim(req)
        prepared = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(prepared["ok"], prepared)
        candidate = prepared["payload"]
        self.assertNotIn("unused", candidate["doc"]["variables"])
        self.assertNotIn("spare", candidate["doc"]["variables"])
        self.assertIn("unused", self.state.payload()["doc"]["variables"])
        self.assertIn("spare", self.state.payload()["doc"]["variables"])
        self.assert_original_model_untouched()
        committed = self.post("plan/commit", {
            "bootId": self.boot, "reqId": req["reqId"],
            "prepareId": prepared["prepareId"], "revision": "R2",
        })
        self.assertTrue(committed["ok"], committed)
        self.assertNotIn("unused", self.state.payload()["doc"]["variables"])
        self.assertNotIn("spare", self.state.payload()["doc"]["variables"])
        self.assert_original_model_untouched()
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": req["reqId"],
            "result": {"status": "applied", "revision": "R2",
                       "applied": prepared["payload"].get("applied")},
        })["ok"])
        self.assertEqual(live_client.read_receipt(str(self.model_path), req)["status"],
                         "applied")
        self.assertEqual(self.transport.live.last_applied,
                         {"reqId": req["reqId"], "revision": "R2"})

        # Legacy delete remains closed on the live route; zero state change.
        state_before = copy.deepcopy(self.state.payload())
        old_delete = self.publish("edit", {
            "plan": [{"op": "delete", "kind": "variable", "name": "x"}],
        }, "R2")
        self.claim(old_delete)
        old_prepared = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": old_delete["reqId"], "epoch": self.epoch,
        })
        self.assertFalse(old_prepared["ok"])
        self.assertEqual(old_prepared["status"], "rejected")
        self.assertTrue(any(e.get("code") == "delete-disabled"
                            for e in old_prepared["errors"]))
        self.assertEqual(self.state.payload(), state_before)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": old_delete["reqId"],
            "result": {"status": "rejected", "revision": "R2",
                       "errors": old_prepared["errors"]},
        })["ok"])
        self.assertEqual(self.transport.live.last_applied,
                         {"reqId": req["reqId"], "revision": "R2"})
        self.assert_original_model_untouched()


class ConflictAndExpiryIntegrationTests(LiveIntegrationBase):
    def test_stale_busy_and_expired_requests_are_zero_change(self):
        self.enable()
        layout = {"positions": {}, "edgeStyles": {}}
        self.snapshot_roundtrip("R1", layout)

        # 1) stale: prepare against the current base, then the human changes the
        #    document before commit; the shadow candidate must not be adopted.
        stale_req = self.publish("edit", {
            "plan": [{"op": "describe", "scope": [], "kind": "variable", "name": "x",
                      "description": "AI candidate"}],
        }, "R1")
        self.claim(stale_req)
        prepared = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": stale_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(prepared["ok"], prepared)
        human_doc = json.loads(self.state.text)
        human_doc["variables"]["a"]["description"] = "人工修改优先"
        self.state.replace(human_doc)
        human_text = self.state.text
        stale_commit = self.post("plan/commit", {
            "bootId": self.boot, "reqId": stale_req["reqId"],
            "prepareId": prepared["prepareId"], "revision": "R2",
        })
        self.assertFalse(stale_commit["ok"])
        self.assertEqual(stale_commit["status"], "stale")
        self.assertTrue(stale_commit["errors"])
        self.assertEqual(self.state.text, human_text)
        self.assertIn("人工修改优先", self.state.text)
        self.assertNotIn("AI candidate", self.state.text)
        self.assertIsNone(self.transport.live.last_applied)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": stale_req["reqId"],
            "result": {"status": "stale", "revision": "R2",
                       "errors": stale_commit["errors"],
                       "doc": self.state.payload()["doc"], "layout": layout},
        })["ok"])
        stale_receipt = live_client.read_receipt(str(self.model_path), stale_req)
        self.assertEqual(stale_receipt["status"], "stale")
        self.assertFalse(live_client.clean_output(stale_receipt, "edit")["ok"])
        self.assertIsNone(self.next_request())

        # 2) busy: the page write gate refuses before prepare; nothing is queued.
        state_before_busy = copy.deepcopy(self.state.payload())
        busy_req = self.publish("edit", {
            "plan": [{"op": "describe", "scope": [], "kind": "variable", "name": "x",
                      "description": "busy candidate"}],
        }, "R2")
        self.claim(busy_req)
        busy_reply = self.post("reply", {
            "bootId": self.boot, "reqId": busy_req["reqId"],
            "result": {"status": "busy", "revision": "R2",
                       "errors": [{"path": "", "code": "busy",
                                   "message": "画布忙，人工输入优先"}]},
        })
        self.assertTrue(busy_reply["ok"])
        busy_receipt = live_client.read_receipt(str(self.model_path), busy_req)
        self.assertEqual(busy_receipt["status"], "busy")
        self.assertFalse(live_client.clean_output(busy_receipt, "edit")["ok"])
        self.assertEqual(self.state.payload(), state_before_busy)
        self.assertIsNone(self.transport.live.last_applied)
        self.assertIsNone(self.next_request())

        # 3) already expired before take: mailbox writes the expired receipt and
        #    next delivers nothing; zero state change.
        expired_req = self.publish("edit", {
            "plan": [{"op": "solve", "value": True}],
        }, "R2", ttl_ms=1)
        time.sleep(0.03)
        self.assertIsNone(self.next_request())
        expired_receipt = live_client.read_receipt(str(self.model_path), expired_req)
        self.assertIsNotNone(expired_receipt)
        self.assertEqual(expired_receipt["status"], "expired")
        self.assertIsNone(expired_receipt.get("revision"))
        self.assertEqual(self.state.payload(), state_before_busy)
        self.assertIsNone(self.transport.live.last_applied)

        # 4) expires after take and before prepare: route answers expired, never
        #    commits, and releasing the claim writes an expired receipt.
        late_req = self.publish("edit", {
            "plan": [{"op": "solve", "value": True}],
        }, "R2", ttl_ms=2000)
        self.claim(late_req)
        time.sleep(2.05)
        expired_prepare = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": late_req["reqId"], "epoch": self.epoch,
        })
        self.assertFalse(expired_prepare["ok"])
        self.assertEqual(expired_prepare["status"], "expired")
        self.assertEqual(self.state.payload(), state_before_busy)
        self.assertIsNone(self.next_request())
        late_receipt = live_client.read_receipt(str(self.model_path), late_req)
        self.assertEqual(late_receipt["status"], "expired")
        self.assertEqual(self.state.payload(), state_before_busy)
        self.assertIsNone(self.transport.live.last_applied)
        self.assert_original_model_untouched()


class InsertSnapshotIntegrationTests(LiveIntegrationBase):
    MODEL = INSERT_MODEL

    def seed_library(self):
        definition = _library_definition(LIB_MODEL, seed="seed-live-int")
        store.publish_version(
            self.lib, module_id=LIB_MODULE_ID, expected_latest=0,
            expected_digest=definition["definitionDigest"],
            expected_semantic=definition["semantic"],
            build=lambda lib: {
                "moduleName": "Block", "category": "cat",
                "definition": copy.deepcopy(definition["definition"]),
                "semanticDigest": definition["semantic"],
            },
        )

    @staticmethod
    def bindings_from_preview(preview):
        bindings = {}
        for port in preview.get("ports", []):
            pid = port["portId"]
            if port["direction"] == sp.INPUT:
                bindings[pid] = {"name": port["name"]}
            else:
                bindings[pid] = {"name": port["name"] + "_out", "create": True}
        return bindings

    def test_insert_preview_apply_lock_and_trusted_restore_after_disable(self):
        self.seed_library()
        # The newly written library sidecar is a catalog change after the
        # transport baseline: refresh it before the queued snapshot is claimed.
        self.assertEqual(self.refresh()["ok"], True)
        self.enable()
        layout0 = {"positions": {}, "edgeStyles": {}}
        self.snapshot_roundtrip("R1", layout0)

        # First preview has no bindings: it returns the ports, no state change.
        body = {"path": ["outer"], "moduleId": LIB_MODULE_ID, "version": 1,
                "name": "blk", "bindings": {}}
        pv1 = self.publish("insert.preview", body)
        self.claim(pv1)
        prep1 = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": pv1["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(prep1["ok"], prep1)
        self.assertIn("preview", prep1)
        self.assertNotIn("prepareId", prep1)
        self.assertTrue(prep1["preview"].get("ports"))
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": pv1["reqId"],
            "result": {"status": "ok", "revision": "R1",
                       "preview": prep1["preview"]},
        })["ok"])
        receipt1 = live_client.read_receipt(str(self.model_path), pv1)
        self.assertEqual(receipt1["status"], "ok")
        self.assertEqual(receipt1["preview"], prep1["preview"])
        self.assertTrue(live_client.clean_output(receipt1, "insert.preview")["ok"])
        self.assertEqual(json.loads(self.state.text), json.loads(json.dumps(self.MODEL)))
        self.assertIsNone(self.transport.live.last_applied)

        # A concrete preview produces the one-shot expected token for apply.
        body["bindings"] = self.bindings_from_preview(prep1["preview"])
        pv2 = self.publish("insert.preview", body)
        self.claim(pv2)
        prep2 = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": pv2["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(prep2["ok"], prep2)
        preview2 = prep2["preview"]
        self.assertTrue(preview2.get("canApply"))
        self.assertTrue(preview2.get("token"))
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": pv2["reqId"],
            "result": {"status": "ok", "revision": "R1", "preview": preview2},
        })["ok"])
        self.assertIsNotNone(live_client.read_receipt(str(self.model_path), pv2))
        self.assertEqual(self.state.bindings, [])
        state_before_insert = self.state.text

        # Apply: shadow prepare sees the binding/new instance, commit is the only
        # mutation point and returns the opaque trusted handle.
        insert_layout = {"positions": {
            pkey(["outer"], "subgraph", "blk"): {"x": 70, "y": 80},
        }, "edgeStyles": {}}
        expected_layout = patch_layout(layout0, insert_layout)
        apply_args = dict(body)
        apply_args["expected"] = preview2["token"]
        apply_args["layout"] = insert_layout
        ap = self.publish("insert.apply", apply_args, "R1")
        self.claim(ap)
        prep_apply = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": ap["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(prep_apply["ok"], prep_apply)
        candidate_bindings = prep_apply["payload"]["subgraphs"]["bindings"]
        self.assertEqual(len(candidate_bindings), 1)
        instance_id = candidate_bindings[0]["instanceId"]
        self.assertTrue(instance_id.startswith("inst_"))
        self.assertEqual(self.state.bindings, [])
        self.assertEqual(self.state.text, state_before_insert)
        self.assertIn("blk", prep_apply["payload"]["doc"]["modules"]["outer"]["modules"])
        committed = self.post("plan/commit", {
            "bootId": self.boot, "reqId": ap["reqId"],
            "prepareId": prep_apply["prepareId"], "revision": "R2",
        })
        self.assertTrue(committed["ok"], committed)
        handle = committed.get("handle")
        self.assertIsInstance(handle, str)
        self.assertTrue(handle)
        self.assertEqual([b["instanceId"] for b in self.state.bindings], [instance_id])
        self.assertIn("blk", json.loads(self.state.text)["modules"]["outer"]["modules"])
        self.assertEqual(self.transport.live.last_applied,
                         {"reqId": ap["reqId"], "revision": "R2"})
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": ap["reqId"],
            "result": {"status": "applied", "revision": "R2",
                       "applied": prep_apply["payload"].get("applied")},
        })["ok"])
        receipt_apply = live_client.read_receipt(str(self.model_path), ap)
        self.assertEqual(receipt_apply["status"], "applied")
        self.assertEqual(receipt_apply["revision"], "R2")
        self.assertNotIn("handle", receipt_apply, "trusted handle stays page/native-only")
        self.assertNotIn("token", receipt_apply)
        self.assert_original_model_untouched()

        # Real forbidden counterexamples stay locked: every step of this plan
        # is separately reported in place (no legacy count assertion).
        locked_state = copy.deepcopy(self.state.payload())
        locked_node = copy.deepcopy(
            self.state.payload()["doc"]["modules"]["outer"]["modules"]["blk"])
        locked_steps = [
            {"op": "describe", "scope": [], "kind": "module",
             "name": "outer", "description": "ancestor changed"},
            {"op": "release", "scope": ["outer"], "name": "blk"},
            {"op": "params", "scope": ["outer"], "kind": "scope", "value": {}},
            {"op": "params", "scope": [], "kind": "module", "name": "outer",
             "value": {}},
            {"op": "param_defs", "scope": ["outer"],
             "value": {"width": {"type": "int", "default": 2}}},
            {"op": "put", "scope": ["outer"], "kind": "module", "name": "blk",
             "value": locked_node},
            {"op": "describe", "scope": ["outer", "blk"], "kind": "variable",
             "name": "x", "description": "internal"},
            {"op": "put", "scope": ["outer", "blk"], "kind": "variable",
             "name": "v", "value": {"dtype": "float32"}},
        ]
        locked_req = self.publish("edit", {"plan": locked_steps}, "R2")
        self.claim(locked_req)
        locked_prepare = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": locked_req["reqId"], "epoch": self.epoch,
        })
        self.assertFalse(locked_prepare["ok"])
        self.assertEqual(locked_prepare["status"], "rejected")
        locked_errors = locked_prepare["errors"]
        self.assertTrue(all(e.get("code") == "binding-locked" for e in locked_errors),
                        locked_errors)
        self.assertEqual({e.get("path") for e in locked_errors},
                         {"plan[%d]" % index for index in range(len(locked_steps))},
                         locked_errors)
        self.assertEqual(self.state.payload(), locked_state)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": locked_req["reqId"],
            "result": {"status": "rejected", "revision": "R2",
                       "errors": locked_prepare["errors"]},
        })["ok"])
        self.assertEqual(self.transport.live.last_applied,
                         {"reqId": ap["reqId"], "revision": "R2"})

        # Renaming an outer variable that a binding port references has no safe
        # silent rewrite; alone it is still refused without mutation.
        rename_var_req = self.publish("edit", {"plan": [
            {"op": "rename", "kind": "variable", "name": "x", "to": "x2"}]}, "R2")
        self.claim(rename_var_req)
        rename_var_prepare = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": rename_var_req["reqId"], "epoch": self.epoch,
        })
        self.assertFalse(rename_var_prepare["ok"], rename_var_prepare)
        self.assertEqual(rename_var_prepare["status"], "rejected")
        self.assertTrue(rename_var_prepare["errors"], rename_var_prepare)
        self.assertEqual(self.state.payload(), locked_state)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": rename_var_req["reqId"],
            "result": {"status": "rejected", "revision": "R2",
                       "errors": rename_var_prepare["errors"]},
        })["ok"])

        # Turning the switch off closes the mailbox and stops new work, but the
        # same page boot keeps its trusted handle for undo/redo.
        self.transport.live.set_enabled(False)
        self.assertFalse(self.status()["enabled"])
        self.assertIsNone(live_client.read_session(str(self.model_path)))
        with self.assertRaises(live_client.LiveError):
            live_client.make_request(str(self.model_path), "snapshot", {})
        disabled_next = self.post("next", {"bootId": self.boot})
        self.assertFalse(disabled_next["ok"])
        self.assertEqual(disabled_next["status"], "stale")
        self.assertEqual(self.state.payload(), locked_state)

        undone = self.post("history/restore", {
            "bootId": self.boot, "handle": handle, "direction": "undo", "epoch": self.epoch,
        })
        self.assertTrue(undone["ok"], undone)
        self.assertEqual(self.state.bindings, [])
        self.assertNotIn("blk", json.loads(self.state.text)["modules"]["outer"]["modules"])
        redone = self.post("history/restore", {
            "bootId": self.boot, "handle": handle, "direction": "redo", "epoch": self.epoch,
        })
        self.assertTrue(redone["ok"], redone)
        self.assertEqual([b["instanceId"] for b in redone["payload"]["subgraphs"]["bindings"]],
                         [instance_id])
        self.assertEqual([b["instanceId"] for b in self.state.bindings], [instance_id])
        self.assertIn("blk", json.loads(self.state.text)["modules"]["outer"]["modules"])
        self.assert_original_model_untouched()

        # Re-enable the same page boot and prove ancestor metadata restrictions
        # do not over-block an unrelated sibling inside the locked ancestor.
        self.transport.live.set_enabled(True)
        self.assertTrue(self.status()["enabled"])
        locked_node = copy.deepcopy(self.state.payload()["doc"]["modules"]["outer"]["modules"]["blk"])
        bindings_before_sibling = copy.deepcopy(self.state.bindings)
        sibling_plan = [
            {"op": "describe", "scope": ["outer"], "kind": "module", "name": "sib",
             "description": "sibling note"},
            {"op": "params", "scope": ["outer"], "kind": "module", "name": "sib",
             "value": {}},
            {"op": "param_defs", "scope": ["outer", "sib"],
             "value": {"width": {"type": "int", "default": 2}}},
            {"op": "put", "scope": ["outer"], "kind": "variable", "name": "sibvar",
             "value": {"dtype": "float32"}},
        ]
        sibling_req = self.publish("edit", {"plan": sibling_plan}, "R2")
        self.claim(sibling_req)
        sibling_prepare = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": sibling_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(sibling_prepare["ok"], sibling_prepare)
        sibling_commit = self.post("plan/commit", {
            "bootId": self.boot, "reqId": sibling_req["reqId"],
            "prepareId": sibling_prepare["prepareId"], "revision": "R3",
        })
        self.assertTrue(sibling_commit["ok"], sibling_commit)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": sibling_req["reqId"],
            "result": {"status": "applied", "revision": "R3"},
        })["ok"])
        outer = self.state.payload()["doc"]["modules"]["outer"]
        self.assertEqual(outer["modules"]["blk"], locked_node)
        self.assertEqual(self.state.bindings, bindings_before_sibling)
        self.assertEqual(outer["modules"]["sib"]["description"], "sibling note")
        self.assertEqual(outer["modules"]["sib"]["params"], {})
        self.assertEqual(outer["modules"]["sib"]["paramDefs"]["width"]["default"], 2)
        self.assertIn("sibvar", outer["variables"])
        self.assert_original_model_untouched()
        # Instance-level edits from the parent layer are allowed for a binding
        # root that no other lock contains; every binding-changing commit
        # returns the same trusted handle as insert.
        binding = self.state.bindings[0]
        self.assertEqual(binding["name"], "blk")
        port_ids = {item["name"]: item["portId"] for item in binding["portOrder"]}
        instance_key = pkey(["outer"], "subgraph", "blk")
        describe_layout = {"positions": {instance_key: {"x": 12.5, "y": -3}},
                           "edgeStyles": {}}
        describe_req = self.publish("edit", {
            "plan": [{"op": "describe", "scope": ["outer"], "kind": "module",
                      "name": "blk", "description": "组合模块实例说明"}],
            "layout": describe_layout,
        }, "R3")
        self.claim(describe_req)
        describe_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": describe_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(describe_prep["ok"], describe_prep)
        self.assertEqual(describe_prep["layout"], describe_layout)
        describe_applied = describe_prep["payload"]["applied"]
        self.assertEqual((describe_applied[0]["op"], describe_applied[0]["kind"],
                          describe_applied[0]["name"]), ("describe", "module", "blk"))
        described = describe_prep["payload"]["subgraphs"]["bindings"][0]
        self.assertEqual(described["instanceId"], binding["instanceId"])
        self.assertEqual(described["snapshotDigest"], sidx.binding_digest(
            describe_prep["payload"]["doc"]["modules"]["outer"]["modules"]["blk"]))
        describe_commit = self.post("plan/commit", {
            "bootId": self.boot, "reqId": describe_req["reqId"],
            "prepareId": describe_prep["prepareId"], "revision": "R4",
        })
        self.assertTrue(describe_commit["ok"], describe_commit)
        self.assertIsInstance(describe_commit.get("handle"), str)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": describe_req["reqId"],
            "result": {"status": "applied", "revision": "R4",
                       "applied": describe_prep["payload"].get("applied")},
        })["ok"])
        self.assertEqual(
            json.loads(self.state.text)["modules"]["outer"]["modules"]["blk"]
            ["description"], "组合模块实例说明")
        self.assertEqual(self.state.bindings[0]["snapshotDigest"],
                         sidx.binding_digest(json.loads(self.state.text)["modules"]
                                             ["outer"]["modules"]["blk"]))
        self.assert_original_model_untouched()

        # The dedicated live rebind step rewrites only the real external uses
        # of the changed port and refreshes the binding digest.
        rebind_req = self.publish("edit", {
            "plan": [{"op": "rebind", "scope": ["outer"], "name": "blk",
                      "ports": {port_ids["a"]: "gain"}}],
        }, "R4")
        self.claim(rebind_req)
        rebind_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": rebind_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(rebind_prep["ok"], rebind_prep)
        rebound = rebind_prep["payload"]["subgraphs"]["bindings"][0]
        expected_ports = dict(binding["ports"])
        expected_ports[port_ids["a"]] = "gain"
        self.assertEqual(rebound["ports"], expected_ports)
        self.assertEqual(rebind_prep["payload"]["applied"], [
            {"op": "rebind", "scope": ["outer"], "name": "blk",
             "ports": {port_ids["a"]: "gain"}}])
        rebound_node = rebind_prep["payload"]["doc"]["modules"]["outer"]["modules"]["blk"]
        self.assertEqual(rebound["snapshotDigest"], sidx.binding_digest(rebound_node))
        self.assertNotEqual(rebound["snapshotDigest"], described["snapshotDigest"])
        rebind_commit = self.post("plan/commit", {
            "bootId": self.boot, "reqId": rebind_req["reqId"],
            "prepareId": rebind_prep["prepareId"], "revision": "R5",
        })
        self.assertTrue(rebind_commit["ok"], rebind_commit)
        self.assertIsInstance(rebind_commit.get("handle"), str)
        self.assertEqual(self.state.bindings[0]["ports"][port_ids["a"]], "gain")
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": rebind_req["reqId"],
            "result": {"status": "applied", "revision": "R5",
                       "applied": rebind_prep["payload"].get("applied")},
        })["ok"])
        self.assert_original_model_untouched()

        # Forged rebind targets are refused atomically, with zero state change.
        state_before_forged = copy.deepcopy(self.state.payload())
        for bad_ports in ({port_ids["a"]: "ghost"},
                          {"p_" + "0" * 12: "x"},
                          {}):
            with self.subTest(ports=bad_ports):
                forged_req = self.publish("edit", {
                    "plan": [{"op": "rebind", "scope": ["outer"],
                              "name": "blk", "ports": bad_ports}],
                }, "R5")
                self.claim(forged_req)
                forged = self.post("plan/prepare", {
                    "bootId": self.boot, "reqId": forged_req["reqId"],
                    "epoch": self.epoch,
                })
                self.assertFalse(forged["ok"], forged)
                self.assertEqual(forged["status"], "rejected")
                self.assertTrue(forged.get("errors"), forged)
                self.assertEqual(self.state.payload(), state_before_forged)
                self.assertTrue(self.post("reply", {
                    "bootId": self.boot, "reqId": forged_req["reqId"],
                    "result": {"status": "rejected", "revision": "R5",
                               "errors": forged["errors"]},
                })["ok"])
        self.assert_original_model_untouched()

        # A rename moves the binding with the instance; native undo/redo keeps
        # both sides intact.
        rename_req = self.publish("edit", {
            "plan": [{"op": "rename", "scope": ["outer"], "kind": "module",
                      "name": "blk", "to": "blk2"}],
        }, "R5")
        self.claim(rename_req)
        rename_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": rename_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(rename_prep["ok"], rename_prep)
        self.assertEqual(rename_prep["payload"]["applied"], [
            {"op": "rename", "kind": "module", "scope": ["outer"],
             "name": "blk", "to": "blk2"}])
        renamed = rename_prep["payload"]["subgraphs"]["bindings"][0]
        self.assertEqual((renamed["path"], renamed["name"]), (["outer"], "blk2"))
        self.assertEqual(renamed["instanceId"], binding["instanceId"])
        rename_commit = self.post("plan/commit", {
            "bootId": self.boot, "reqId": rename_req["reqId"],
            "prepareId": rename_prep["prepareId"], "revision": "R6",
        })
        self.assertTrue(rename_commit["ok"], rename_commit)
        rename_handle = rename_commit.get("handle")
        self.assertIsInstance(rename_handle, str)
        self.assertEqual(self.state.bindings[0]["name"], "blk2")
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": rename_req["reqId"],
            "result": {"status": "applied", "revision": "R6",
                       "applied": rename_prep["payload"].get("applied")},
        })["ok"])
        undone = self.post("history/restore", {
            "bootId": self.boot, "handle": rename_handle, "direction": "undo",
            "epoch": self.epoch,
        })
        self.assertTrue(undone["ok"], undone)
        self.assertEqual(self.state.bindings[0]["name"], "blk")
        self.assertIn("blk", json.loads(self.state.text)["modules"]["outer"]["modules"])
        redone = self.post("history/restore", {
            "bootId": self.boot, "handle": rename_handle, "direction": "redo",
            "epoch": self.epoch,
        })
        self.assertTrue(redone["ok"], redone)
        self.assertEqual(self.state.bindings[0]["name"], "blk2")
        self.assert_original_model_untouched()

        # Deleting the whole subgraph removes its binding; undo restores both
        # the instance subtree and the binding record.
        delete_req = self.publish("edit", {
            "plan": [{"op": "delete_selection", "scope": ["outer"], "items": [
                {"kind": "subgraph", "name": "blk2"}]}],
        }, "R6")
        self.claim(delete_req)
        delete_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": delete_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(delete_prep["ok"], delete_prep)
        self.assertEqual(delete_prep["payload"]["subgraphs"]["bindings"], [])
        self.assertEqual(delete_prep["payload"]["applied"], [
            {"op": "delete_selection", "scope": ["outer"], "items": [
                {"kind": "subgraph", "name": "blk2"}]}])
        delete_commit = self.post("plan/commit", {
            "bootId": self.boot, "reqId": delete_req["reqId"],
            "prepareId": delete_prep["prepareId"], "revision": "R7",
        })
        self.assertTrue(delete_commit["ok"], delete_commit)
        delete_handle = delete_commit.get("handle")
        self.assertIsInstance(delete_handle, str)
        self.assertEqual(self.state.bindings, [])
        self.assertNotIn("blk2",
                         json.loads(self.state.text)["modules"]["outer"]["modules"])
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": delete_req["reqId"],
            "result": {"status": "applied", "revision": "R7",
                       "applied": delete_prep["payload"].get("applied")},
        })["ok"])
        restored = self.post("history/restore", {
            "bootId": self.boot, "handle": delete_handle, "direction": "undo",
            "epoch": self.epoch,
        })
        self.assertTrue(restored["ok"], restored)
        self.assertEqual(len(self.state.bindings), 1)
        self.assertIn("blk2",
                      json.loads(self.state.text)["modules"]["outer"]["modules"])
        self.assert_original_model_untouched()

        # Ordinary ancestors may be grouped, renamed and released while the bound
        # instance itself stays frozen: its prefix follows every applied step and
        # identity/ports/version/digest never change.
        frozen = {key: value for key, value in self.state.bindings[0].items()
                  if key not in ("path", "name")}
        group_req = self.publish("edit", {"plan": [
            {"op": "group", "scope": ["outer"], "name": "G",
             "members": ["blk2"]}]}, "R7")
        self.claim(group_req)
        group_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": group_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(group_prep["ok"], group_prep)
        self.assertEqual(group_prep["payload"]["applied"], [
            {"op": "group", "scope": ["outer"], "name": "G",
             "members": ["blk2"], "private": []}])
        grouped_binding = group_prep["payload"]["subgraphs"]["bindings"][0]
        self.assertEqual((grouped_binding["path"], grouped_binding["name"]),
                         (["outer", "G"], "blk2"))
        self.assertEqual({key: value for key, value in grouped_binding.items()
                          if key not in ("path", "name")}, frozen)
        group_commit = self.post("plan/commit", {
            "bootId": self.boot, "reqId": group_req["reqId"],
            "prepareId": group_prep["prepareId"], "revision": "R8",
        })
        self.assertTrue(group_commit["ok"], group_commit)
        self.assertIsInstance(group_commit.get("handle"), str)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": group_req["reqId"],
            "result": {"status": "applied", "revision": "R8",
                       "applied": group_prep["payload"].get("applied")},
        })["ok"])
        self.assertEqual(self.state.bindings[0]["path"], ["outer", "G"])

        rename_req = self.publish("edit", {"plan": [
            {"op": "rename", "scope": [], "kind": "module",
             "name": "outer", "to": "outer2"}]}, "R8")
        self.claim(rename_req)
        rename_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": rename_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(rename_prep["ok"], rename_prep)
        renamed_binding = rename_prep["payload"]["subgraphs"]["bindings"][0]
        self.assertEqual((renamed_binding["path"], renamed_binding["name"]),
                         (["outer2", "G"], "blk2"))
        self.assertTrue(self.post("plan/commit", {
            "bootId": self.boot, "reqId": rename_req["reqId"],
            "prepareId": rename_prep["prepareId"], "revision": "R9",
        })["ok"])
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": rename_req["reqId"],
            "result": {"status": "applied", "revision": "R9",
                       "applied": rename_prep["payload"].get("applied")},
        })["ok"])

        release_req = self.publish("edit", {"plan": [
            {"op": "release", "scope": ["outer2"], "name": "G"}]}, "R9")
        self.claim(release_req)
        release_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": release_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(release_prep["ok"], release_prep)
        released_entry = release_prep["payload"]["applied"][0]
        self.assertEqual(released_entry["op"], "release")
        self.assertEqual(released_entry["movedModules"], ["blk2"])
        released_binding = release_prep["payload"]["subgraphs"]["bindings"][0]
        self.assertEqual((released_binding["path"], released_binding["name"]),
                         (["outer2"], "blk2"))
        release_commit = self.post("plan/commit", {
            "bootId": self.boot, "reqId": release_req["reqId"],
            "prepareId": release_prep["prepareId"], "revision": "R10",
        })
        self.assertTrue(release_commit["ok"], release_commit)
        release_handle = release_commit.get("handle")
        self.assertIsInstance(release_handle, str)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": release_req["reqId"],
            "result": {"status": "applied", "revision": "R10",
                       "applied": release_prep["payload"].get("applied")},
        })["ok"])
        after_moves = self.state.payload()
        self.assertEqual((self.state.bindings[0]["path"],
                          self.state.bindings[0]["name"]), (["outer2"], "blk2"))
        self.assertEqual({key: value for key, value in self.state.bindings[0].items()
                          if key not in ("path", "name")}, frozen)
        # Deeper layout inside the moved instance stays frozen; the parent-layer
        # tile entry remains editable.
        inside_layout = {"positions": {
            pkey(["outer2", "blk2"], "module", "add1"): {"x": 1, "y": 2}}}
        lock_req = self.publish("edit", {"layout": inside_layout}, "R10")
        self.claim(lock_req)
        lock_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": lock_req["reqId"], "epoch": self.epoch,
        })
        self.assertFalse(lock_prep["ok"], lock_prep)
        self.assertEqual(lock_prep["status"], "rejected")
        self.assertEqual({e.get("code") for e in lock_prep["errors"]},
                         {"binding-locked"})
        self.assertEqual(self.state.payload(), after_moves)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": lock_req["reqId"],
            "result": {"status": "rejected", "revision": "R10",
                       "errors": lock_prep["errors"]},
        })["ok"])
        tile_layout = {"positions": {
            pkey(["outer2"], "subgraph", "blk2"): {"x": 70, "y": 80}}}
        tile_req = self.publish("edit", {"layout": tile_layout}, "R10")
        self.claim(tile_req)
        tile_prep = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": tile_req["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(tile_prep["ok"], tile_prep)
        self.assertEqual(tile_prep["layout"], tile_layout)
        self.assertTrue(self.post("plan/commit", {
            "bootId": self.boot, "reqId": tile_req["reqId"],
            "prepareId": tile_prep["prepareId"], "revision": "R11",
        })["ok"])
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": tile_req["reqId"],
            "result": {"status": "applied", "revision": "R11"},
        })["ok"])
        self.assertTrue(self.post("history/restore", {
            "bootId": self.boot, "handle": release_handle, "direction": "undo",
            "epoch": self.epoch,
        })["ok"])
        self.assertEqual((self.state.bindings[0]["path"],
                          self.state.bindings[0]["name"]), (["outer2", "G"], "blk2"))
        self.assertTrue(self.post("history/restore", {
            "bootId": self.boot, "handle": release_handle, "direction": "redo",
            "epoch": self.epoch,
        })["ok"])
        self.assertEqual((self.state.bindings[0]["path"],
                          self.state.bindings[0]["name"]), (["outer2"], "blk2"))
        self.assert_original_model_untouched()


class LifecycleIntegrationTests(LiveIntegrationBase):
    def test_no_session_and_homepage_reload_rotates_boot_and_revokes_authorization(self):
        old_boot = self.boot
        self.assertEqual(set(self.status()), {"ok", "bootId", "enabled"})
        self.assertFalse(self.status()["enabled"])
        with self.assertRaises(live_client.LiveError) as ctx:
            live_client.make_request(str(self.model_path), "snapshot", {})
        self.assertEqual(ctx.exception.status, "no-session")

        self.enable()
        self.assertIsNotNone(live_client.read_session(str(self.model_path)))
        self.assertTrue(self.status()["enabled"])

        # A fresh trusted homepage load rotates boot and revokes auth + mailbox.
        home = self.raw("GET", "/")
        self.assertEqual(home["status"], 200)
        self.assertIn('id="vai-ai-live"', home["body"])
        new_status = self.status()
        self.assertNotEqual(new_status["bootId"], old_boot)
        self.assertFalse(new_status["enabled"])
        self.assertIsNone(live_client.read_session(str(self.model_path)))
        with self.assertRaises(live_client.LiveError) as ctx2:
            live_client.make_request(str(self.model_path), "snapshot", {})
        self.assertEqual(ctx2.exception.status, "no-session")

        old_next = self.post("next", {"bootId": old_boot})
        self.assertFalse(old_next["ok"])
        self.assertEqual(old_next["status"], "stale")
        new_next = self.post("next", {"bootId": new_status["bootId"]})
        self.assertFalse(new_next["ok"])
        self.assertEqual(new_next["status"], "stale")
        self.assertNotIn("token", json.dumps(old_next, ensure_ascii=False))
        self.assertNotIn("token", json.dumps(new_next, ensure_ascii=False))
        self.assert_original_model_untouched()


CATALOG_OP = "RfQueueResize"
CATALOG_OP_SOURCE = "def RfQueueResize(x):\n    return (x[0], 4)\n"
CATALOG_OP_MODEL = {
    "version": 2,
    "variables": {"x": {"dtype": "float32", "shape": ["B", 2]}},
    "modules": {},
}
REFRESH_ROUTE = "/api/desktop/refresh"


class NextBeforeTakeCallbackTests(LiveIntegrationBase):
    """The optional per-call callback gates a new claim, never live state."""

    def test_callback_holds_once_is_optional_and_skipped_for_current_and_bad_next(self):
        self.enable()
        request = self.publish("snapshot", {})
        live = self.transport.live
        calls = []

        def hold():
            calls.append("checked")
            return True

        def must_not_run():
            raise AssertionError("callback ran outside a fresh claim")

        rejected = live.handle(
            "POST", "/api/ai/next", {"bootId": self.boot, "extra": 1},
            before_take=must_not_run,
        )
        self.assertEqual((rejected["ok"], rejected["status"]), (False, "rejected"))
        stale = live.handle(
            "POST", "/api/ai/next", {"bootId": "wrong-boot"}, before_take=must_not_run,
        )
        self.assertEqual((stale["ok"], stale["status"]), (False, "stale"))

        held = live.handle("POST", "/api/ai/next", {"bootId": self.boot}, before_take=hold)
        self.assertEqual(held, {"ok": True, "request": None, "refreshNeeded": True})
        self.assertEqual(calls, ["checked"])
        self.assertIsNone(live._current)

        taken = live.handle("POST", "/api/ai/next", {"bootId": self.boot})
        self.assertEqual(taken["request"]["reqId"], request["reqId"])
        again = live.handle(
            "POST", "/api/ai/next", {"bootId": self.boot}, before_take=must_not_run,
        )
        self.assertEqual(again["request"]["reqId"], request["reqId"])
        self.assertEqual(calls, ["checked"])

        live.set_enabled(False)
        disabled = live.handle(
            "POST", "/api/ai/next", {"bootId": self.boot}, before_take=must_not_run,
        )
        self.assertEqual((disabled["ok"], disabled["status"]), (False, "stale"))

    def test_fake_live_handles_with_and_without_the_optional_callback(self):
        class OldFake:
            def handle(self, method, target, payload=None):
                return {"ok": True, "request": None}

        class NewFake:
            def __init__(self):
                self.holds = 0
                self.requests = [{"reqId": "r-fake", "op": "snapshot", "args": {}}]

            def handle(self, method, target, payload=None, *, before_take=None):
                if before_take is not None and before_take():
                    self.holds += 1
                    return {"ok": True, "request": None}
                return {"ok": True,
                        "request": self.requests.pop(0) if self.requests else None}

        def next_on(transport):
            response = transport.request({
                "id": 1, "method": "POST", "path": "/api/ai/next",
                "headers": {
                    "Host": "variai.invalid", "Origin": "https://variai.invalid",
                    "Content-Type": "application/json", "X-VariAI-Request": "1",
                },
                "body": json.dumps({"bootId": "b"}),
            })
            self.assertEqual(response["status"], 200, response["body"])
            return json.loads(response["body"])

        old = LocalTransport(self.state, self.dispatch_items.append, live=OldFake())
        self.assertEqual(next_on(old), {"ok": True, "request": None})
        fake = NewFake()
        new = LocalTransport(self.state, self.dispatch_items.append, live=fake)
        Path(self.state.ops_path).write_text("{}", encoding="utf-8")
        self.assertEqual(next_on(new),
                         {"ok": True, "request": None, "refreshNeeded": True})
        self.assertEqual(next_on(new)["request"]["reqId"], "r-fake")
        self.assertEqual(fake.holds, 1)


class CatalogChangeBeforeNextIntegrationTests(LiveIntegrationBase):
    """Real synthetic sidecar writes must reach the page before a queued request."""

    MODEL = CATALOG_OP_MODEL

    def setUp(self):
        self._saved_catalog = (
            dict(shape_ops_module._INSTALLED), dict(module_module._REGISTRY))
        self.addCleanup(self._restore_catalog)
        super().setUp()

    def _restore_catalog(self):
        installed, registry = self._saved_catalog
        shape_ops_module._INSTALLED.clear()
        shape_ops_module._INSTALLED.update(installed)
        module_module._REGISTRY.clear()
        module_module._REGISTRY.update(registry)

    def write_new_op(self, source=CATALOG_OP_SOURCE):
        path = Path(str(self.model_path) + ".ops.json")
        path.write_text(json.dumps({
            "version": 1,
            "ops": [{"name": CATALOG_OP, "source": source}],
        }, ensure_ascii=False), encoding="utf-8")
        info = path.stat()
        os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns + 10_000_000))
        return path

    @staticmethod
    def new_op_plan():
        return [
            {"op": "put", "scope": [], "kind": "variable", "name": "y",
             "value": {"dtype": "float32"}},
            {"op": "put", "scope": [], "kind": "module", "name": "resize",
             "value": {"op": CATALOG_OP, "inputs": ["x"], "outputs": ["y"]}},
        ]

    def test_queued_edit_waits_for_refresh_then_uses_new_op_shape(self):
        self.enable()
        self.snapshot_roundtrip("R1", {"positions": {}, "edgeStyles": {}})
        ops_path = self.write_new_op()
        request = self.publish("edit", {"plan": self.new_op_plan()}, "R1")

        real_stat, calls = os.stat, []

        def spy(path, *args, **kwargs):
            calls.append(os.fspath(path))
            return real_stat(path, *args, **kwargs)

        with mock.patch.object(transport_module.os, "stat", side_effect=spy):
            held = self.post("next", {"bootId": self.boot})
        self.assertEqual(held, {"ok": True, "request": None, "refreshNeeded": True})
        self.assertEqual(calls, [str(ops_path), str(self.lib / "library.json")])
        self.assertIsNone(self.transport.live._current)

        refreshed = self.refresh()
        self.assertIn(CATALOG_OP, {entry.get("op") for entry in refreshed["ops"]})
        taken = self.next_request()
        self.assertEqual((taken["reqId"], taken["op"]), (request["reqId"], "edit"))
        prepared = self.post("plan/prepare", {
            "bootId": self.boot, "reqId": request["reqId"], "epoch": self.epoch,
        })
        self.assertTrue(prepared["ok"], prepared)
        self.assertEqual(prepared["payload"]["doc"]["modules"]["resize"]["op"], CATALOG_OP)
        self.assertEqual(prepared["payload"]["shapes"]["y"], ["B", 4])
        committed = self.post("plan/commit", {
            "bootId": self.boot, "reqId": request["reqId"],
            "prepareId": prepared["prepareId"], "revision": "R2",
        })
        self.assertTrue(committed["ok"], committed)
        self.assertEqual(self.state.shapes["y"], ["B", 4])
        result = {"status": "applied", "revision": "R2"}
        if prepared["payload"].get("applied") is not None:
            result["applied"] = prepared["payload"]["applied"]
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": request["reqId"], "result": result,
        })["ok"])
        self.assertEqual(self.state.shapes["y"], ["B", 4])
        self.assert_original_model_untouched()

        # Changing a definition the document already uses must also reach the
        # first queued snapshot: refresh first, then the page reads the new shape.
        self.write_new_op("def RfQueueResize(x):\n    return (x[0], 6)\n")
        snapshot = self.publish("snapshot", {})
        self.assertEqual(self.post("next", {"bootId": self.boot}),
                         {"ok": True, "request": None, "refreshNeeded": True})
        refreshed = self.refresh()
        self.assertEqual(refreshed["shapes"]["y"], ["B", 6])
        self.assertEqual(self.state.shapes["y"], ["B", 6])
        taken = self.next_request()
        self.assertEqual(taken["reqId"], snapshot["reqId"])
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": snapshot["reqId"],
            "result": self.snapshot_result("R2", {"positions": {}, "edgeStyles": {}}),
        })["ok"])
        receipt = live_client.read_receipt(str(self.model_path), snapshot)
        self.assertEqual(receipt["shapes"]["y"], ["B", 6])
        self.assertEqual(receipt["doc"]["modules"]["resize"]["op"], CATALOG_OP)

    def test_redelivered_current_request_skips_stat_and_refresh_hint(self):
        self.enable()
        first = self.publish("snapshot", {})
        self.claim(first)
        later = self.publish("snapshot", {})
        self.write_new_op()

        real_stat, calls = os.stat, []

        def spy(path, *args, **kwargs):
            calls.append(os.fspath(path))
            return real_stat(path, *args, **kwargs)

        with mock.patch.object(transport_module.os, "stat", side_effect=spy):
            redelivered = self.post("next", {"bootId": self.boot})
        self.assertEqual(redelivered["request"]["reqId"], first["reqId"])
        self.assertNotIn("refreshNeeded", redelivered)
        self.assertEqual(calls, [])
        self.assertEqual(self.transport.live._current["reqId"], first["reqId"])

        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": first["reqId"],
            "result": self.snapshot_result("R1", {"positions": {}, "edgeStyles": {}}),
        })["ok"])
        # The still-unseen write holds the next queued request exactly once.
        self.assertEqual(self.post("next", {"bootId": self.boot}),
                         {"ok": True, "request": None, "refreshNeeded": True})
        self.assertEqual(self.refresh()["ok"], True)
        self.assertEqual(self.next_request()["reqId"], later["reqId"])

    def test_busy_page_without_refresh_gets_queued_request_on_next_poll(self):
        self.enable()
        self.write_new_op()
        request = self.publish("snapshot", {})
        self.assertEqual(self.post("next", {"bootId": self.boot}),
                         {"ok": True, "request": None, "refreshNeeded": True})
        self.assertIsNone(self.transport.live._current)

        delivered = self.post("next", {"bootId": self.boot})
        self.assertEqual(delivered["request"]["reqId"], request["reqId"])
        self.assertNotIn("refreshNeeded", delivered)
        self.assertTrue(self.post("reply", {
            "bootId": self.boot, "reqId": request["reqId"],
            "result": self.snapshot_result("R1", {"positions": {}, "edgeStyles": {}}),
        })["ok"])

        # An empty queue keeps reminding on every idle poll.
        for _ in range(3):
            self.assertEqual(self.post("next", {"bootId": self.boot}),
                             {"ok": True, "request": None, "refreshNeeded": True})

        # A request queued after those idle hints is still delivered promptly.
        later = self.publish("snapshot", {})
        for _ in range(2):
            reply = self.post("next", {"bootId": self.boot})
            if reply.get("request") is not None:
                break
            self.assertIs(reply.get("refreshNeeded"), True)
        self.assertEqual(reply["request"]["reqId"], later["reqId"])

    def test_new_page_boot_gets_its_own_refresh_hint_after_an_old_preempt(self):
        self.enable()
        self.write_new_op()
        self.assertEqual(self.post("next", {"bootId": self.boot}),
                         {"ok": True, "request": None, "refreshNeeded": True})
        # A trusted homepage reload rotates the boot before the old hint was
        # answered: the new page must still be told to refresh first.
        self.assertEqual(self.raw("GET", "/")["status"], 200)
        self.boot = self.status()["bootId"]
        self.enable()
        request = self.publish("snapshot", {})
        self.assertEqual(self.post("next", {"bootId": self.boot}),
                         {"ok": True, "request": None, "refreshNeeded": True})
        self.assertEqual(self.next_request()["reqId"], request["reqId"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
