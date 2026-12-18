"""Service-level tests for embedded variables: publish, insert, edit, upgrade.

Every test builds synthetic models in a temporary directory and exercises the
in-process HTTP service (no real library, model or user data is touched).
"""

from __future__ import annotations

import copy
import json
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
from vari_ai.app.server import AppState, create_server

_MISSING = object()


def _source_doc(w_shape=(8, 32), b_shape=(8, 96)):
    """A source model whose subgraph reads W/b from the parent scope.

    join: C = concat(X, W, axis=1); bias: Y = C + b.  With the defaults
    W=[8,32], b=[8,96] the output is [8,96]; changing W to [8,64] requires
    b=[8,128] so the shape dependency is observable.
    """
    return {
        "version": 2,
        "variables": {
            "X": {"dtype": "float32", "shape": [8, 64]},
            "W": {"dtype": "float32", "shape": list(w_shape)},
            "b": {"dtype": "float32", "shape": list(b_shape)},
            "Y": {"dtype": "float32"},
        },
        "modules": {
            "block": {
                "variables": {"C": {"dtype": "float32"}},
                "modules": {
                    "join": {"op": "concat", "inputs": ["X", "W"],
                             "outputs": ["C"], "axis": 1},
                    "bias": {"op": "add", "inputs": ["C", "b"],
                             "outputs": ["Y"]},
                },
            }
        },
    }


def _target_doc():
    return {
        "version": 2,
        "variables": {"X": {"dtype": "float32", "shape": [8, 64]}},
        "modules": {},
    }


def _port_ids(interface):
    return {port["name"]: port["portId"]
            for key in ("inputs", "outputs") for port in interface[key]}


class EmbeddedServiceTestBase(unittest.TestCase):
    """Temp model, temp library and an in-process loopback HTTP harness."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.path = self.root / "model.json"
        self.path.write_text(json.dumps(_source_doc()), encoding="utf-8")
        self.lib = self.root / "library"
        self.lib.mkdir(exist_ok=True)
        self.server = create_server(self.path, port=0, library_dir=self.lib)
        # Keep the unittest report readable: the HTTP access log is not part of
        # what these tests assert.  Always restore the class attribute afterwards.
        handler_class = self.server.RequestHandlerClass
        old_log_message = handler_class.log_message
        handler_class.log_message = lambda *args, **kwargs: None
        self.addCleanup(setattr, handler_class, "log_message", old_log_message)
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()
        self.conn = HTTPConnection(
            "127.0.0.1", self.server.server_address[1], timeout=10)
        self.mid = None

    def tearDown(self):
        self.conn.close()
        self.server.shutdown()
        self.server.server_close()

    # --- HTTP helpers -----------------------------------------------------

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

    def put_doc(self, doc):
        status, payload = self.request("PUT", "/api/model", doc)
        self.assertEqual(status, 200, payload)
        return payload

    def model_doc(self):
        status, payload = self.get("/api/model")
        self.assertEqual(status, 200, payload)
        return payload["doc"]

    def state(self):
        return self.server.state

    def binding(self, name, path=None):
        wanted = [] if path is None else list(path)
        return next((b for b in self.state().bindings
                     if b.get("name") == name and b.get("path") == wanted), None)

    # --- workflow helpers -------------------------------------------------

    def publish(self, embedded_inputs=_MISSING, *, module_id=None,
                port_map=None, name="block", module_name="Block",
                category="cat"):
        body = {"path": [], "name": name, "moduleName": module_name,
                "category": category}
        if module_id is not None:
            body["target"] = {"moduleId": module_id}
        if embedded_inputs is not _MISSING:
            body["embeddedInputs"] = list(embedded_inputs)
        if port_map is not None:
            body["portMap"] = dict(port_map)
        status, prev = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(status, 200, prev)
        apply_body = {**body, "expected": prev["preview"]["token"]}
        status, done = self.post("/api/subgraphs/publish", apply_body)
        self.assertEqual(status, 200, done)
        if self.mid is None:
            self.mid = done["module"]["moduleId"]
        return prev["preview"], done

    def insert_instance(self, name, *, embedded_values=_MISSING, version=1,
                        output_var=None):
        """Insert a v1 block bound to root X and a fresh output variable."""
        output_var = output_var or f"{name}_y"
        body = {"path": [], "moduleId": self.mid, "version": version,
                "name": name, "bindings": {}}
        status, first = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(status, 200, first)
        bindings = {}
        for port in first["preview"]["ports"]:
            if port["direction"] == "input":
                bindings[port["portId"]] = {"name": "X"}
            else:
                bindings[port["portId"]] = {"name": output_var, "create": True}
        body["bindings"] = bindings
        if embedded_values is not _MISSING:
            body["embeddedValues"] = embedded_values
        status, prev = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(status, 200, prev)
        status, done = self.post(
            "/api/subgraphs/insert",
            {**body, "expected": prev["preview"]["token"]})
        self.assertEqual(status, 200, done)
        return prev["preview"], done

    def embedded_body(self, name, values=_MISSING, path=None):
        binding = self.binding(name, path)
        self.assertIsNotNone(binding, f"missing binding {name}")
        body = {"path": list(binding["path"]), "name": binding["name"],
                "instanceId": binding["instanceId"]}
        if values is not _MISSING:
            body["embeddedValues"] = values
        return body

    def embedded_preview(self, body):
        status, resp = self.post("/api/subgraphs/embedded/preview", body)
        self.assertEqual(status, 200, resp)
        return resp["preview"]

    def embedded_apply(self, body, token):
        return self.post("/api/subgraphs/embedded", {**body, "expected": token})


class PublishEmbeddedTests(EmbeddedServiceTestBase):
    def test_publish_preview_library_and_snapshot_carry_embedded_variables(self):
        expected = {
            "W": {"dtype": "float32", "shape": [8, 32]},
            "b": {"dtype": "float32", "shape": [8, 96]},
        }
        preview, done = self.publish(["W", "b"])
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["embeddedVariables"], expected)
        self.assertEqual([c["key"] for c in preview["candidates"]], ["X", "Y"])
        self.assertEqual([p["name"] for p in preview["ports"]["inputs"]], ["X"])
        self.assertEqual([p["name"] for p in preview["ports"]["outputs"]], ["Y"])

        self.assertEqual(
            done["library"]["modules"][0]["versions"][0]["embeddedVariables"],
            expected)
        self.assertEqual(
            done["library"]["modules"][0]["versionMeta"][0]["embeddedVariables"],
            expected)

        status, lib = self.get("/api/library")
        self.assertEqual(status, 200, lib)
        module = lib["modules"][0]
        self.assertEqual(module["versions"][0]["embeddedVariables"], expected)
        self.assertEqual(module["versionMeta"][0]["embeddedVariables"], expected)

        # Derived only: the stored library record is not rewritten.
        raw = json.loads((self.lib / "library.json").read_text(encoding="utf-8"))
        record = raw["modules"][0]["versions"][0]
        self.assertNotIn("embeddedVariables", record)
        body = record["snapshot"]["modules"]["body"]
        self.assertEqual(body["variables"]["W"]["embedded"], "W")
        self.assertEqual(body["variables"]["b"]["embedded"], "b")
        # Publishing never rewrites the source model.
        source = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertNotIn("embedded", source["modules"]["block"]["variables"])
        self.assertNotIn("embedded", source["variables"]["W"])

    def test_publish_without_embedded_inputs_keeps_old_library_shape(self):
        preview, _done = self.publish(_MISSING)
        self.assertEqual(preview.get("embeddedVariables"), {})
        self.assertEqual({p["name"] for p in preview["ports"]["inputs"]},
                         {"X", "W", "b"})
        status, lib = self.get("/api/library")
        self.assertEqual(status, 200, lib)
        module = lib["modules"][0]
        self.assertNotIn("embeddedVariables", module["versions"][0])
        self.assertEqual(set(module["versionMeta"][0]),
                         {"version", "paramDefs", "description"})
        raw = json.loads((self.lib / "library.json").read_text(encoding="utf-8"))
        self.assertEqual(module["versions"], raw["modules"][0]["versions"])

    def test_publish_rejects_bad_embedded_inputs_selection(self):
        body = {"path": [], "name": "block", "moduleName": "Block",
                "category": "cat", "embeddedInputs": ["Y"]}
        status, resp = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(status, 400, resp)
        self.assertEqual(resp["errors"][0]["code"], "embedded-input")
        body["embeddedInputs"] = "W"
        status, resp = self.post("/api/subgraphs/publish/preview", body)
        self.assertEqual(status, 400, resp)
        self.assertEqual(resp["errors"][0]["code"], "embedded-input")


class InsertEmbeddedTests(EmbeddedServiceTestBase):
    def test_insert_with_embedded_overrides_previews_applies_and_reloads(self):
        self.publish(["W", "b"])
        self.put_doc(_target_doc())
        overrides = {
            "W": {"dtype": "float32", "shape": [8, 64]},
            "b": {"dtype": "float32", "shape": [8, 128]},
        }
        preview, done = self.insert_instance("one", embedded_values=overrides)
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["embeddedVariables"], overrides)
        names = preview["embeddedNames"]
        self.assertEqual(set(names), {"W", "b"})
        self.assertNotIn(names["W"], done["doc"]["variables"])
        self.assertEqual(preview["shapes"].get("one_y"), [8, 128])
        self.assertEqual(preview["scope_shapes"]["one"][names["W"]], [8, 64])
        self.assertEqual(preview["scope_shapes"]["one"][names["b"]], [8, 128])

        applied = done["applied"]
        self.assertEqual(applied["kind"], "insert")
        self.assertEqual(applied["embeddedVariables"], overrides)
        self.assertEqual(applied["embeddedNames"], preview["embeddedNames"])
        node = done["doc"]["modules"]["one"]
        self.assertEqual(node["variables"][names["W"]]["embedded"], "W")
        self.assertEqual(node["variables"][names["W"]]["shape"], [8, 64])
        self.assertEqual(node["variables"][names["b"]]["embedded"], "b")
        self.assertEqual(node["variables"][names["b"]]["shape"], [8, 128])
        # Embedded variables never become parent-scope ports or variables.
        self.assertNotIn("W", done["doc"]["variables"])
        self.assertNotIn("b", done["doc"]["variables"])
        binding = self.binding("one")
        self.assertEqual(set(binding["ports"].values()), {"X", "one_y"})
        self.assertEqual({p["name"] for p in binding["portOrder"]},
                         {"X", "Y"})

        # Apply is memory-only; save persists model then index.
        self.assertFalse(sidx.index_path(self.path).exists())
        status, saved = self.post("/api/model/save", {})
        self.assertEqual(status, 200, saved)
        self.assertTrue(saved["saved"]["model"])
        self.assertTrue(saved["saved"]["bindings"])
        reloaded = AppState(self.path, library_dir=self.lib)
        self.assertIsNone(reloaded.index_warning)
        self.assertEqual(len(reloaded.bindings), 1)
        reloaded_doc = json.loads(reloaded.text)
        self.assertEqual(
            reloaded_doc["modules"]["one"]["variables"][names["W"]]["shape"],
            [8, 64])
        self.assertEqual(list(reloaded.shapes["one_y"]), [8, 128])

    def test_insert_preview_reports_invalid_or_conflicting_embedded_values(self):
        self.publish(["W", "b"])
        self.put_doc(_target_doc())
        body = {"path": [], "moduleId": self.mid, "version": 1,
                "name": "bad", "bindings": {}}
        status, first = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(status, 200, first)
        bindings = {}
        for port in first["preview"]["ports"]:
            if port["direction"] == "input":
                bindings[port["portId"]] = {"name": "X"}
            else:
                bindings[port["portId"]] = {"name": "bad_y", "create": True}
        body["bindings"] = bindings
        # W grows but b keeps its old default -> native shape conflict.
        body["embeddedValues"] = {"W": {"dtype": "float32", "shape": [8, 64]}}
        status, prev = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(status, 200, prev)
        p = prev["preview"]
        self.assertFalse(p["canApply"])
        self.assertTrue(p["errors"])
        self.assertEqual(p["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 64]},
                          "b": {"dtype": "float32", "shape": [8, 96]}})
        self.assertEqual(p["shapes"], {})
        self.assertIsNone(self.binding("bad"))
        # Applying the failing preview is rejected and leaves state untouched.
        before = self.state().text
        status, resp = self.post("/api/subgraphs/insert",
                                 {**body, "expected": p["token"]})
        self.assertNotEqual(status, 200, resp)
        self.assertEqual(self.state().text, before)
        self.assertIsNone(self.binding("bad"))

        # An out-of-range embedded key is a preview error, not a crash.
        body["embeddedValues"] = {"Q": {"dtype": "float32"}}
        status, prev = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(status, 200, prev)
        self.assertFalse(prev["preview"]["canApply"])
        self.assertEqual(prev["preview"]["errors"][0]["code"], "embedded-unknown")

    def test_insert_accepts_null_restores_defaults_and_missing_key_keeps_others(self):
        self.publish(["W", "b"])
        self.put_doc(_target_doc())
        overrides = {
            "W": {"dtype": "float32", "shape": [8, 64]},
            "b": {"dtype": "float32", "shape": [8, 128]},
        }
        preview, _done = self.insert_instance("one", embedded_values=overrides)
        self.assertEqual(preview["embeddedVariables"], overrides)
        # Reset W to the library default while b keeps its current override:
        # defaults are [8,32]/[8,96], so W=[8,32] vs b=[8,128] conflicts.
        body = {"path": [], "moduleId": self.mid, "version": 1,
                "name": "reset", "bindings": {}}
        status, first = self.post("/api/subgraphs/insert/preview", body)
        bindings = {}
        for port in first["preview"]["ports"]:
            if port["direction"] == "input":
                bindings[port["portId"]] = {"name": "X"}
            else:
                bindings[port["portId"]] = {"name": "reset_y", "create": True}
        body["bindings"] = bindings
        body["embeddedValues"] = {"W": None, "b": None}
        status, prev = self.post("/api/subgraphs/insert/preview", body)
        self.assertEqual(status, 200, prev)
        p = prev["preview"]
        self.assertTrue(p["canApply"], p["errors"])
        self.assertEqual(p["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 32]},
                          "b": {"dtype": "float32", "shape": [8, 96]}})
        self.assertEqual(p["shapes"].get("reset_y"), [8, 96])


class EmbeddedEditTests(EmbeddedServiceTestBase):
    def setUp(self):
        super().setUp()
        self.publish(["W", "b"])
        self.put_doc(_target_doc())
        self.overrides = {
            "W": {"dtype": "float32", "shape": [8, 64]},
            "b": {"dtype": "float32", "shape": [8, 128]},
        }
        self.insert_preview, self.insert_done = self.insert_instance(
            "one", embedded_values=self.overrides)
        self.names = self.insert_preview["embeddedNames"]

    def test_embedded_preview_and_apply_full_replace_partial_reset(self):
        binding = self.binding("one")
        body = self.embedded_body("one")
        before = self.state().text
        preview = self.embedded_preview(body)
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["embeddedVariables"], self.overrides)
        self.assertEqual(preview["embeddedNames"], self.names)
        self.assertEqual(preview["shapes"].get("one_y"), [8, 128])
        self.assertEqual(preview["scope_shapes"]["one"][self.names["W"]],
                         [8, 64])
        self.assertEqual(preview["token"]["kind"], "embedded")
        # Preview never adopts the candidate.
        self.assertEqual(self.state().text, before)

        changed = {"W": {"dtype": "float32", "shape": [8, 16]},
                   "b": {"dtype": "float32", "shape": [8, 80]}}
        body2 = {**body, "embeddedValues": changed}
        preview2 = self.embedded_preview(body2)
        self.assertTrue(preview2["canApply"], preview2["errors"])
        self.assertEqual(preview2["embeddedVariables"], changed)
        self.assertEqual(preview2["shapes"].get("one_y"), [8, 80])
        self.assertNotEqual(preview2["token"], preview["token"])

        status, applied = self.embedded_apply(body2, preview2["token"])
        self.assertEqual(status, 200, applied)
        info = applied["applied"]
        self.assertEqual(info["kind"], "embedded")
        self.assertEqual(info["path"], [])
        self.assertEqual(info["name"], "one")
        self.assertEqual(info["instanceId"], binding["instanceId"])
        self.assertEqual(info["version"], 1)
        self.assertTrue(info["modelChanged"])
        self.assertEqual(info["embeddedVariables"], changed)
        node = applied["doc"]["modules"]["one"]
        self.assertEqual(node["variables"][self.names["W"]]["shape"], [8, 16])
        self.assertEqual(node["variables"][self.names["b"]]["shape"], [8, 80])

        new_binding = self.binding("one")
        self.assertEqual(new_binding["instanceId"], binding["instanceId"])
        self.assertEqual(new_binding["ports"], binding["ports"])
        self.assertEqual(new_binding["portOrder"], binding["portOrder"])
        self.assertNotEqual(new_binding["snapshotDigest"],
                            binding["snapshotDigest"])
        self.assertEqual(new_binding["snapshotDigest"],
                         sidx.binding_digest(node))
        self.assertEqual(applied["shapes"].get("one_y"), [8, 80])
        after_apply = self.state().text

        # Missing key: only W is reset to its library default [8,32]; b keeps
        # its current value [8,80].  That combination conflicts natively.
        partial_body = {**body, "embeddedValues": {"W": None}}
        partial = self.embedded_preview(partial_body)
        self.assertFalse(partial["canApply"])
        self.assertTrue(partial["errors"])
        self.assertEqual(partial["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 32]},
                          "b": {"dtype": "float32", "shape": [8, 80]}})
        status, refused = self.embedded_apply(partial_body, partial["token"])
        self.assertNotEqual(status, 200, refused)
        self.assertEqual(self.state().text, after_apply)
        self.assertEqual(self.binding("one")["snapshotDigest"],
                         new_binding["snapshotDigest"])

        # null restores the bound version's defaults for both keys.
        reset_body = {**body, "embeddedValues": {"W": None, "b": None}}
        reset = self.embedded_preview(reset_body)
        self.assertTrue(reset["canApply"], reset["errors"])
        self.assertEqual(reset["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 32]},
                          "b": {"dtype": "float32", "shape": [8, 96]}})
        self.assertEqual(reset["shapes"].get("one_y"), [8, 96])
        status, applied2 = self.embedded_apply(reset_body, reset["token"])
        self.assertEqual(status, 200, applied2)
        node2 = applied2["doc"]["modules"]["one"]
        self.assertEqual(node2["variables"][self.names["W"]]["shape"], [8, 32])
        self.assertEqual(node2["variables"][self.names["b"]]["shape"], [8, 96])
        self.assertTrue(applied2["applied"]["modelChanged"])

        # A no-value preview/apply is a valid no-op that keeps state equal.
        noop_body = self.embedded_body("one")
        noop = self.embedded_preview(noop_body)
        self.assertTrue(noop["canApply"], noop["errors"])
        status, noop_done = self.embedded_apply(noop_body, noop["token"])
        self.assertEqual(status, 200, noop_done)
        self.assertFalse(noop_done["applied"]["modelChanged"])

    def test_embedded_preview_value_errors_are_located_and_atomic(self):
        body = self.embedded_body("one")
        before = self.state().text
        before_binding = copy.deepcopy(self.binding("one"))

        # An unknown stable key.
        prev = self.embedded_preview({**body, "embeddedValues": {
            "Q": {"dtype": "float32"}}})
        self.assertFalse(prev["canApply"])
        self.assertEqual(prev["errors"][0]["code"], "embedded-unknown")
        self.assertEqual(prev["errors"][0]["path"], "embeddedValues.Q")
        # A malformed dtype.
        prev = self.embedded_preview({**body, "embeddedValues": {
            "W": {"dtype": "not valid", "shape": [8, 64]}}})
        self.assertFalse(prev["canApply"])
        self.assertEqual(prev["errors"][0]["code"], "embedded-invalid")
        self.assertEqual(prev["errors"][0]["path"], "embeddedValues.W.dtype")
        # A forbidden extra field (description/embedded must not be touched).
        prev = self.embedded_preview({**body, "embeddedValues": {
            "W": {"dtype": "float32", "shape": [8, 64], "description": "x"}}})
        self.assertFalse(prev["canApply"])
        self.assertEqual(prev["errors"][0]["code"], "embedded-invalid")
        # A non-list shape, and a non-object value.
        prev = self.embedded_preview({**body, "embeddedValues": {
            "W": {"dtype": "float32", "shape": "64"}}})
        self.assertFalse(prev["canApply"])
        self.assertEqual(prev["errors"][0]["code"], "embedded-invalid")
        prev = self.embedded_preview({**body, "embeddedValues": {"W": "float32"}})
        self.assertFalse(prev["canApply"])
        self.assertEqual(prev["errors"][0]["code"], "embedded-invalid")
        self.assertEqual(prev["errors"][0]["path"], "embeddedValues.W")
        # Every failed preview is inert: live state and bindings are untouched.
        self.assertEqual(self.state().text, before)
        self.assertEqual(self.binding("one"), before_binding)

        # A shape conflict from the native engine: same instance, no write.
        conflict_values = {"W": {"dtype": "float32", "shape": [8, 16]}}
        conflict = self.embedded_preview({**body, "embeddedValues": conflict_values})
        self.assertFalse(conflict["canApply"])
        self.assertTrue(conflict["errors"])
        self.assertEqual(conflict["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 16]},
                          "b": {"dtype": "float32", "shape": [8, 128]}})
        status, refused = self.embedded_apply(
            {**body, "embeddedValues": conflict_values}, conflict["token"])
        self.assertNotEqual(status, 200, refused)
        self.assertEqual(self.state().text, before)
        self.assertEqual(self.binding("one"), before_binding)

    def test_embedded_edit_requires_a_matching_bound_instance(self):
        body = self.embedded_body("one")
        # Wrong instance identity is a conflict, not an edit.
        wrong = {**body, "instanceId": "inst_" + "f" * 12}
        status, resp = self.post("/api/subgraphs/embedded/preview", wrong)
        self.assertEqual(status, 409, resp)
        self.assertEqual(resp["errors"][0]["code"], "stale-binding")

        # An unbound node (and an unknown name) has no controlled edit path.
        binding = self.binding("one")
        detach = {"path": [], "name": "one",
                  "instanceId": binding["instanceId"], "version": 1}
        status, resp = self.post("/api/subgraphs/detach", detach)
        self.assertEqual(status, 200, resp)
        self.assertIsNone(self.binding("one"))
        for blocked in (body, {**body, "name": "missing_instance"}):
            status, resp = self.post("/api/subgraphs/embedded/preview", blocked)
            self.assertEqual(status, 404, resp)
            self.assertEqual(resp["errors"][0]["code"], "instance-not-found")

    def test_embedded_token_binds_request_state_and_bindings(self):
        body = self.embedded_body("one")
        preview = self.embedded_preview(body)
        token = preview["token"]
        # Missing token and a token of another kind are stale previews.
        status, resp = self.post("/api/subgraphs/embedded", body)
        self.assertEqual(status, 409, resp)
        self.assertEqual(resp["errors"][0]["code"], "stale-preview")
        status, insert_prev = self.post("/api/subgraphs/insert/preview", {
            "path": [], "moduleId": self.mid, "version": 1, "name": "other",
            "bindings": {}})
        self.assertEqual(status, 200, insert_prev)
        status, resp = self.embedded_apply(body, insert_prev["preview"]["token"])
        self.assertEqual(status, 409, resp)
        self.assertEqual(resp["errors"][0]["code"], "stale-preview")

        # A changed request (values, name or identity) cannot reuse the token.
        for changed in (
            {**body, "embeddedValues": {
                "W": {"dtype": "float32", "shape": [8, 64]},
                "b": {"dtype": "float32", "shape": [8, 128]}}},
            {**body, "name": "two"},
            {**body, "instanceId": "inst_" + "d" * 12},
        ):
            status, resp = self.embedded_apply(changed, token)
            self.assertEqual(status, 409, resp)
            self.assertEqual(resp["errors"][0]["code"], "stale-preview")

        # A changed document makes the old token stale.
        doc = self.model_doc()
        doc["variables"]["unused"] = {"dtype": "float32"}
        self.put_doc(doc)
        status, resp = self.embedded_apply(body, token)
        self.assertEqual(status, 409, resp)
        self.assertEqual(resp["errors"][0]["code"], "stale-preview")

        # A changed binding set (another instance inserted) also invalidates.
        preview2 = self.embedded_preview(body)
        self.insert_instance("two", version=1)
        status, resp = self.embedded_apply(body, preview2["token"])
        self.assertEqual(status, 409, resp)
        self.assertEqual(resp["errors"][0]["code"], "stale-preview")

        # Re-preview against current state, then apply exactly once.
        change = {"W": {"dtype": "float32", "shape": [8, 16]},
                  "b": {"dtype": "float32", "shape": [8, 80]}}
        changed_body = {**body, "embeddedValues": change}
        preview3 = self.embedded_preview(changed_body)
        status, done = self.embedded_apply(changed_body, preview3["token"])
        self.assertEqual(status, 200, done)
        self.assertTrue(done["applied"]["modelChanged"])
        # Replaying the consumed token is stale (state baseline moved).
        status, replay = self.embedded_apply(changed_body, preview3["token"])
        self.assertEqual(status, 409, replay)
        self.assertEqual(replay["errors"][0]["code"], "stale-preview")

    def test_embedded_apply_changes_only_the_target_and_saves_both_files(self):
        two_preview, _two_done = self.insert_instance("two", version=1)
        two_names = two_preview["embeddedNames"]
        status, saved = self.post("/api/model/save", {})
        self.assertEqual(status, 200, saved)
        model_before = self.path.read_bytes()
        index_before = sidx.index_path(self.path).read_bytes()
        other_before = copy.deepcopy(self.binding("two"))
        one_before = copy.deepcopy(self.binding("one"))
        two_text = json.dumps(self.model_doc()["modules"]["two"], sort_keys=True)

        body = self.embedded_body("one")
        preview = self.embedded_preview({**body, "embeddedValues": {
            "W": {"dtype": "float32", "shape": [8, 16]},
            "b": {"dtype": "float32", "shape": [8, 80]}}})
        self.assertTrue(preview["canApply"], preview["errors"])
        changed = {"W": {"dtype": "float32", "shape": [8, 16]},
                   "b": {"dtype": "float32", "shape": [8, 80]}}
        status, done = self.embedded_apply(
            {**body, "embeddedValues": changed}, preview["token"])
        self.assertEqual(status, 200, done)
        # Apply is memory-only until save; the other instance is untouched.
        self.assertEqual(self.path.read_bytes(), model_before)
        self.assertEqual(sidx.index_path(self.path).read_bytes(), index_before)
        self.assertEqual(self.binding("two"), other_before)
        self.assertNotEqual(self.binding("one")["snapshotDigest"],
                            one_before["snapshotDigest"])
        self.assertEqual(
            json.dumps(done["doc"]["modules"]["two"], sort_keys=True), two_text)
        self.assertEqual(sidx.binding_digest(done["doc"]["modules"]["one"]),
                         self.binding("one")["snapshotDigest"])
        # No stale index is left behind once save succeeds.
        status, saved2 = self.post("/api/model/save", {})
        self.assertEqual(status, 200, saved2)
        self.assertTrue(saved2["saved"]["model"])
        self.assertTrue(saved2["saved"]["bindings"])
        self.assertFalse(saved2["errors"])
        reloaded = AppState(self.path, library_dir=self.lib)
        self.assertIsNone(reloaded.index_warning)
        versions = {b["name"]: b["version"] for b in reloaded.bindings}
        self.assertEqual(versions, {"one": 1, "two": 1})
        loaded = json.loads(reloaded.text)
        self.assertEqual(
            loaded["modules"]["one"]["variables"][self.names["W"]]["shape"],
            [8, 16])
        self.assertEqual(loaded["modules"]["two"]["variables"][
            two_names["W"]]["shape"], [8, 32])
        # A second save with nothing dirty is a clean no-op.
        status, again = self.post("/api/model/save", {})
        self.assertEqual(status, 200, again)
        self.assertFalse(again["saved"]["model"])
        self.assertFalse(again["saved"]["bindings"])

    def test_locked_ancestor_blocks_embedded_edit_but_own_edit_still_works(self):
        # Simulate a legitimate nested binding inside "one" (the only shape in
        # which a locked ancestor exists): preview for it must be rejected.
        outer = self.binding("one")
        nested = copy.deepcopy(outer)
        nested["instanceId"] = "inst_" + "a" * 12
        nested["path"] = ["one"]
        nested["name"] = "inner"
        self.state().bindings.append(nested)
        self.addCleanup(lambda: self.state().bindings.remove(nested))

        nested_body = {"path": ["one"], "name": "inner",
                       "instanceId": nested["instanceId"],
                       "embeddedValues": {}}
        with self.assertRaises(sp.SubgraphError) as ctx:
            svc.embedded_preview(self.state(), nested_body)
        self.assertEqual(ctx.exception.issues[0]["code"], "locked-ancestor")

        # The outer bound instance is not locked by its own binding or by a
        # nested binding below it: editing it remains available.
        outer_body = {"path": [], "name": "one", "instanceId": outer["instanceId"],
                      "embeddedValues": {"W": {"dtype": "float32",
                                               "shape": [8, 16]},
                                         "b": {"dtype": "float32",
                                               "shape": [8, 80]}}}
        preview = svc.embedded_preview(self.state(), outer_body)["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])

    def test_plain_put_cannot_reset_bound_embedded_variables(self):
        doc = self.model_doc()
        node = doc["modules"]["one"]
        names = self.names
        # Setting embedded values back to the library default through a plain
        # PUT is exactly the bypass the dedicated endpoint exists to prevent.
        node["variables"][names["W"]]["shape"] = [8, 32]
        node["variables"][names["b"]]["shape"] = [8, 96]
        before = self.state().text
        status, resp = self.request("PUT", "/api/model", doc)
        self.assertEqual(status, 400, resp)
        self.assertEqual(resp["errors"][0]["code"], "binding-locked")
        self.assertEqual(self.state().text, before)

        # The controlled embedded endpoint can still perform that change.
        body = self.embedded_body("one")
        reset_body = {**body, "embeddedValues": {"W": None, "b": None}}
        preview = self.embedded_preview(reset_body)
        self.assertTrue(preview["canApply"], preview["errors"])
        status, done = self.embedded_apply(reset_body, preview["token"])
        self.assertEqual(status, 200, done)
        node = done["doc"]["modules"]["one"]
        self.assertEqual(node["variables"][names["W"]]["shape"], [8, 32])
        self.assertEqual(node["variables"][names["b"]]["shape"], [8, 96])


class UpgradeEmbeddedTests(EmbeddedServiceTestBase):
    def _publish_two_versions(self):
        preview1, done1 = self.publish(["W", "b"])
        ids = _port_ids(preview1["ports"])
        self.v1_port_ids = ids
        self.put_doc(_source_doc(w_shape=(8, 16), b_shape=(8, 80)))
        preview2, done2 = self.publish(
            ["W", "b"], module_id=done1["module"]["moduleId"],
            port_map={"X": ids["X"], "Y": ids["Y"]})
        self.assertEqual(done2["version"]["version"], 2)
        self.assertEqual(preview2["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 16]},
                          "b": {"dtype": "float32", "shape": [8, 80]}})

    def _upgrade(self, name, version=2):
        body = {"path": [], "name": name, "version": version, "bindings": {}}
        status, prev = self.post("/api/subgraphs/upgrade/preview", body)
        self.assertEqual(status, 200, prev)
        return body, prev["preview"]

    def test_upgrade_keeps_real_overrides_and_adopts_new_defaults(self):
        self._publish_two_versions()
        self.put_doc(_target_doc())
        overrides = {
            "W": {"dtype": "float32", "shape": [8, 64]},
            "b": {"dtype": "float32", "shape": [8, 128]},
        }
        kept_preview, _ = self.insert_instance("kept", embedded_values=overrides)
        plain_preview, _ = self.insert_instance("plain")
        self.assertEqual(plain_preview["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 32]},
                          "b": {"dtype": "float32", "shape": [8, 96]}})

        body, preview = self._upgrade("kept")
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["embeddedVariables"], overrides)
        self.assertTrue(preview["embeddedChanges"])
        statuses = {e["key"]: e["status"] for e in preview["embeddedChanges"]}
        self.assertEqual(statuses, {"W": "override-kept", "b": "override-kept"})
        self.assertEqual(preview["shapes"].get("kept_y"), [8, 128])
        status, done = self.post("/api/subgraphs/upgrade",
                                 {**body, "expected": preview["token"]})
        self.assertEqual(status, 200, done)
        self.assertEqual(done["applied"]["toVersion"], 2)
        self.assertEqual(done["applied"]["embeddedVariables"], overrides)
        node = done["doc"]["modules"]["kept"]
        names = kept_preview["embeddedNames"]
        self.assertEqual(node["variables"][names["W"]]["shape"], [8, 64])
        self.assertEqual(node["variables"][names["b"]]["shape"], [8, 128])
        self.assertEqual(self.binding("kept")["version"], 2)
        self.assertEqual(self.binding("kept")["snapshotDigest"],
                         sidx.binding_digest(node))

        body, preview = self._upgrade("plain")
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 16]},
                          "b": {"dtype": "float32", "shape": [8, 80]}})
        statuses = {e["key"]: e["status"] for e in preview["embeddedChanges"]}
        self.assertEqual(statuses,
                         {"W": "default-changed", "b": "default-changed"})
        status, done = self.post("/api/subgraphs/upgrade",
                                 {**body, "expected": preview["token"]})
        self.assertEqual(status, 200, done)
        node = done["doc"]["modules"]["plain"]
        plain_names = plain_preview["embeddedNames"]
        self.assertEqual(node["variables"][plain_names["W"]]["shape"], [8, 16])
        self.assertEqual(node["variables"][plain_names["b"]]["shape"], [8, 80])
        self.assertEqual(done["shapes"].get("plain_y"), [8, 80])

        status, saved = self.post("/api/model/save", {})
        self.assertEqual(status, 200, saved)
        reloaded = AppState(self.path, library_dir=self.lib)
        self.assertIsNone(reloaded.index_warning)
        self.assertEqual({b["name"]: b["version"] for b in reloaded.bindings},
                         {"kept": 2, "plain": 2})

    def test_upgrade_with_removed_overridden_embedded_fails_explicitly(self):
        self._publish_two_versions()
        # v3 keeps only W embedded; b becomes a new external input port.  It is
        # published before the editing target exists, like any library change.
        _p3, done3 = self.publish(
            ["W"], module_id=self.mid,
            port_map={"X": self.v1_port_ids["X"], "Y": self.v1_port_ids["Y"]})
        self.assertEqual(done3["version"]["version"], 3)
        self.put_doc(_target_doc())
        overrides = {
            "W": {"dtype": "float32", "shape": [8, 64]},
            "b": {"dtype": "float32", "shape": [8, 128]},
        }
        preview, _ = self.insert_instance("kept", embedded_values=overrides)

        body, preview = self._upgrade("kept", version=3)
        self.assertFalse(preview["canApply"])
        codes = [e["code"] for e in preview["errors"]]
        self.assertIn("embedded-incompatible", codes)
        # The explicit override cannot silently disappear or be reset.
        removed = {e["key"]: e for e in preview.get("embeddedChanges", [])}
        self.assertEqual(removed["b"]["status"], "removed")
        self.assertTrue(removed["b"]["overridden"])
        before = self.state().text
        binding_before = copy.deepcopy(self.binding("kept"))
        status, refused = self.post("/api/subgraphs/upgrade",
                                    {**body, "expected": preview["token"]})
        self.assertNotEqual(status, 200, refused)
        self.assertEqual(self.state().text, before)
        self.assertEqual(self.binding("kept"), binding_before)


class EmbeddedValidationTests(EmbeddedServiceTestBase):
    def test_embedded_request_validation_and_http_guards(self):
        self.publish(["W", "b"])
        self.put_doc(_target_doc())
        self.insert_instance("one")
        binding = self.binding("one")
        good = {"path": [], "name": "one", "instanceId": binding["instanceId"]}
        valid = {"path": [], "name": "one",
                 "instanceId": binding["instanceId"], "embeddedValues": {}}

        bad_bodies = [
            {**good, "bogus": 1},                       # unknown top-level field
            {**good, "expected": {}},                   # apply-only field
            {"name": "one", "instanceId": binding["instanceId"]},  # path missing
            {"path": "one", "name": "one",
             "instanceId": binding["instanceId"]},      # path not an array
            {"path": [1], "name": "one",
             "instanceId": binding["instanceId"]},      # bad path element
            {"path": [], "name": "bad name",
             "instanceId": binding["instanceId"]},      # bad name
            {"path": [], "name": "one"},                # instanceId missing
            {"path": [], "name": "one", "instanceId": "inst_nope"},
            {**good, "embeddedValues": []},             # not an object
        ]
        for body in bad_bodies:
            status, resp = self.post("/api/subgraphs/embedded/preview", body)
            self.assertEqual(status, 400, (body, resp))
            self.assertFalse(resp["ok"])
            self.assertTrue(resp["errors"])
            self.assertTrue(all({"path", "code", "message"} <= set(e) for e in resp["errors"]))
        # Nothing was changed by rejected request bodies.
        self.assertEqual(len(self.state().bindings), 1)

        # The same guards apply to the apply route.
        status, resp = self.post("/api/subgraphs/embedded",
                                 {**good, "bogus": 1})
        self.assertEqual(status, 400, resp)

        # Shared /api/subgraphs/* guards still protect the new routes.
        status, _ = self.request(
            "POST", "/api/subgraphs/embedded/preview", valid,
            headers={"X-VariAI-Request": None})
        self.assertEqual(status, 403)
        status, _ = self.request(
            "POST", "/api/subgraphs/embedded/preview", valid,
            headers={"Content-Type": "text/plain"})
        self.assertEqual(status, 400)

    def test_optional_fields_only_forwarded_when_requested(self):
        state = self.state()
        with mock.patch.object(sp, "build_snapshot",
                               wraps=sp.build_snapshot) as spy:
            svc.publish_preview(state, {
                "path": [], "name": "block", "moduleName": "Block",
                "category": "cat"})
            self.assertNotIn("embedded_inputs", spy.call_args.kwargs)
            svc.publish_preview(state, {
                "path": [], "name": "block", "moduleName": "Block",
                "category": "cat", "embeddedInputs": ["W"]})
            self.assertEqual(spy.call_args.kwargs.get("embedded_inputs"), ["W"])
        # Publish for real so insert preview can plan against the library.
        self.publish(["W", "b"])
        state = self.state()
        insert_body = {"path": [], "moduleId": self.mid, "version": 1,
                       "name": "candidate", "bindings": {}}
        with mock.patch.object(sx, "plan_insert",
                               wraps=sx.plan_insert) as spy:
            svc.insert_preview(state, insert_body)
            self.assertNotIn("embedded_values", spy.call_args.kwargs)
            svc.insert_preview(state, {**insert_body,
                                       "embeddedValues": {"W": None}})
            self.assertEqual(spy.call_args.kwargs.get("embedded_values"),
                             {"W": None})

    def test_explicit_embedded_edit_survives_missing_library_but_reset_does_not(self):
        self.publish(["W", "b"])
        self.put_doc(_target_doc())
        self.insert_instance("one")
        status, saved = self.post("/api/model/save", {})
        self.assertEqual(status, 200, saved)
        self.server.state.library_dir = self.root / "missing-library"

        body = self.embedded_body("one")
        overrides = {"W": {"dtype": "float32", "shape": [8, 64]},
                     "b": {"dtype": "float32", "shape": [8, 128]}}
        preview = self.embedded_preview({**body, "embeddedValues": overrides})
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["embeddedVariables"], overrides)
        self.assertEqual(preview["shapes"].get("one_y"), [8, 128])
        status, done = self.embedded_apply(
            {**body, "embeddedValues": overrides}, preview["token"])
        self.assertEqual(status, 200, done)
        self.assertEqual(done["applied"]["embeddedVariables"], overrides)

        # With no recoverable version default, null cannot be interpreted.
        reset_body = {**body, "embeddedValues": {"W": None}}
        reset = self.embedded_preview(reset_body)
        self.assertFalse(reset["canApply"])
        self.assertTrue(reset["errors"])
        self.assertIn("source-missing",
                      [e["code"] for e in reset["errors"]])
        before = self.state().text
        status, refused = self.embedded_apply(reset_body, reset["token"])
        self.assertNotEqual(status, 200, refused)
        self.assertEqual(self.state().text, before)


if __name__ == "__main__":
    unittest.main()