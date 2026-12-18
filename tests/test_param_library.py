"""beta.3 TDD tests: parameterized subgraph library, bindings and metadata."""

from __future__ import annotations

import copy
import hashlib
import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

from vari_ai import shape_ops
from vari_ai import subgraph_expand as sx
from vari_ai import subgraph_index as sidx
from vari_ai import subgraph_ports as sp
from vari_ai import subgraph_store as store
from vari_ai.app import subgraph_service as svc
from vari_ai.app.server import AppState, create_server
from vari_ai.document import DocumentError
from vari_ai.errors import VariError
from vari_ai.shape_ops import install_shape_op, parse_shape_op

PROJ_SOURCE = "def ParamLibProj(x):\n    return (x[0], width)\n"
LEGACY_SOURCE = "def ParamLibLegacy(x):\n    return (x[0], x[1])\n"
PROJ_DEFS = {
    "width": {"type": "int", "min": 1, "default": 64},
    "active": {"type": "bool", "default": True},
}
REQ_DEFS = {"width": {"type": "int", "min": 1}}
V1_DESC = "第一行\n第二行"
LEAF_DESC = "投影实例"
V2_DESC = "新版投影块\n第二行"
V2_DEFS = {
    "width": {"type": "int", "min": 1, "max": 100, "default": 32},
    "active": {"type": "bool", "default": True},
    "note": {"type": "string", "default": "ok"},
}
V3_DEFS = {
    "width": {"type": "int", "min": 20, "max": 100, "default": 32},
    "scale": {"type": "int", "min": 1},
}
V4_DEFS = {"other": {"type": "string", "default": "x"}}
_UNSET = object()


def setUpModule() -> None:
    op = parse_shape_op(
        PROJ_SOURCE, check_registry=False, param_defs=PROJ_DEFS,
        description="按参数宽度投影",
    )
    install_shape_op(op)
    install_shape_op(parse_shape_op(LEGACY_SOURCE, check_registry=False))


def _sha(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def _block_model(*, defs=None, params=_UNSET, desc=V1_DESC, leaf_desc=LEAF_DESC,
                 leaf_params=_UNSET, op="ParamLibProj", name="block"):
    leaf = {
        "op": op, "inputs": ["x"], "outputs": ["y"], "description": leaf_desc,
        "params": copy.deepcopy(
            {"width": {"$param": "width"}} if leaf_params is _UNSET else leaf_params
        ),
    }
    block = {
        "description": desc,
        "paramDefs": copy.deepcopy(PROJ_DEFS if defs is None else defs),
        "variables": {},
        "modules": {"proj": leaf},
    }
    if params is not _UNSET:
        block["params"] = copy.deepcopy(params)
    return {
        "version": 2,
        "variables": {
            "x": {"dtype": "float32", "shape": [2, 3]},
            "y": {"dtype": "float32"},
            "z": {"dtype": "float32"},
        },
        "modules": {name: block},
    }


def _target_model():
    return {"version": 2, "variables": {"x": {"dtype": "float32", "shape": [2, 3]}},
            "modules": {}}


def _state(root: Path, library: Path, doc, filename="source.json") -> AppState:
    path = root / filename
    path.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    return AppState(path, library_dir=library)


def _port_ids(version):
    return {port["name"]: port["portId"]
            for key in ("inputs", "outputs") for port in version["interface"][key]}


def _publish(state: AppState, *, name="block", module_name="参数投影块", category="形状",
             mid=None, port_map=None, path=None):
    body = {"path": list(path or []), "name": name, "moduleName": module_name,
            "category": category, "target": {"moduleId": mid},
            "portMap": dict(port_map or {})}
    preview = svc.publish_preview(state, body)["preview"]
    done = None
    if preview["canApply"]:
        done = svc.publish(state, {**body, "expected": preview["token"]})
    return preview, done


def _bindings(ports, outputs):
    result = {}
    for port in ports:
        if port["direction"] == sp.INPUT:
            result[port["portId"]] = {"name": port["name"]}
        else:
            result[port["portId"]] = {"name": outputs[port["name"]], "create": True}
    return result


def _insert_body(state: AppState, mid, name, *, version, outputs, params=_UNSET,
                 description=_UNSET, path=None):
    base = {"path": path or [], "moduleId": mid, "version": version, "name": name}
    first = svc.insert_preview(state, base)["preview"]
    body = dict(base)
    body["bindings"] = _bindings(first["ports"], outputs)
    if params is not _UNSET:
        body["params"] = params
    if description is not _UNSET:
        body["description"] = description
    return body


def _insert(state: AppState, mid, name, *, version, outputs, params=_UNSET,
            description=_UNSET, path=None):
    body = _insert_body(state, mid, name, version=version, outputs=outputs, params=params,
                        description=description, path=path)
    preview = svc.insert_preview(state, body)["preview"]
    result = None
    if preview["canApply"]:
        result = svc.insert(state, {**body, "expected": preview["token"]})
    return preview, result, body


def _upgrade(state: AppState, name, *, version=None, path=None, bindings=None):
    body = {"path": path or [], "name": name, "bindings": bindings or {}}
    if version is not None:
        body["version"] = version
    preview = svc.upgrade_preview(state, body)["preview"]
    result = None
    if preview["canApply"]:
        result = svc.upgrade(state, {**body, "expected": preview["token"]})
    return preview, result, body


class LibraryTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.lib = self.root / "library"

    def assertParamIssue(self, errors, *, code="params-invalid", suffix=None):
        self.assertTrue(errors, "expected at least one located issue")
        for item in errors:
            self.assertIn("path", item)
            self.assertIn("message", item)
        matches = [item for item in errors if item.get("code") == code]
        self.assertTrue(matches, errors)
        if suffix is not None:
            self.assertTrue(any(str(item.get("path", "")).endswith(suffix) for item in matches),
                            [item.get("path") for item in matches])


class PublishAndLibraryMetadataTests(LibraryTestCase):
    def test_publish_preserves_description_paramdefs_and_references(self):
        source = _block_model(params={"width": 8})
        state = _state(self.root, self.lib, source, "source_v1.json")
        preview, done = _publish(state)
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["paramDefs"], PROJ_DEFS)
        self.assertEqual(preview["description"], V1_DESC)
        self.assertTrue(done["created"])
        version = done["version"]
        body = version["snapshot"]["modules"]["body"]
        self.assertEqual(body["paramDefs"], PROJ_DEFS)
        self.assertEqual(body["description"], V1_DESC)
        self.assertNotIn("params", body, "root instance params are not definition content")
        leaf = body["modules"]["proj"]
        self.assertEqual(leaf["params"], {"width": {"$param": "width"}})
        self.assertEqual(leaf["description"], LEAF_DESC)
        self.assertNotIn("params", version["snapshot"]["variables"]["in0"])
        expected_fp = _sha(sp.canonical_json({
            "source": PROJ_SOURCE,
            "paramDefs": PROJ_DEFS,
            "description": "按参数宽度投影",
        }))
        self.assertEqual(version["ops"], [{"name": "ParamLibProj", "fingerprint": expected_fp}])
        self.assertNotEqual(expected_fp, _sha(PROJ_SOURCE))
        # Stored library and the browser payload both expose the metadata.
        library = store.load_library(self.lib)
        stored = library["modules"][0]["versions"][0]
        self.assertEqual(stored["snapshot"]["modules"]["body"]["paramDefs"], PROJ_DEFS)
        payload = svc.library_payload(state)
        self.assertTrue(payload["available"])
        module = payload["modules"][0]
        # Derived metadata lives beside the untouched stored version records.
        self.assertEqual(module["versionMeta"], [
            {"version": 1, "paramDefs": PROJ_DEFS, "description": V1_DESC},
        ])
        self.assertEqual(module["paramDefs"], PROJ_DEFS)
        self.assertEqual(module["description"], V1_DESC)
        self.assertEqual(module["versions"], library["modules"][0]["versions"])
        self.assertNotIn("paramDefs", module["versions"][0])
        self.assertNotIn("description", module["versions"][0])
        # The on-disk library schema itself was not mutated by the derived fields.
        self.assertNotIn("paramDefs", stored)
        self.assertNotIn("description", stored)
        # No defaults were materialised into the source model either.
        raw = state.payload()["doc"]
        self.assertEqual(raw["modules"]["block"]["params"], {"width": 8})
        self.assertEqual(raw["modules"]["block"]["modules"]["proj"]["params"],
                         {"width": {"$param": "width"}})

    def test_publish_response_library_exposes_same_derived_metadata_as_get(self):
        state = _state(self.root, self.lib, _block_model(params={"width": 8}), "instant.json")
        preview, done = _publish(state)
        self.assertTrue(done["created"], done)
        # The publish response carries the same browser library view as GET, so
        # an immediate insert can read versionMeta without a page refresh.
        expected = svc.library_payload(state)
        self.assertEqual(done["library"], expected)
        module = done["library"]["modules"][0]
        self.assertEqual(module["versionMeta"], [
            {"version": 1, "paramDefs": PROJ_DEFS, "description": V1_DESC},
        ])
        self.assertEqual(module["paramDefs"], PROJ_DEFS)
        self.assertEqual(module["description"], V1_DESC)
        # Derived metadata lives beside untouched raw records; the raw module
        # returned by publish and the stored library schema gain nothing.
        self.assertEqual(module["versions"], store.load_library(self.lib)["modules"][0]["versions"])
        stored = store.load_library(self.lib)["modules"][0]
        self.assertNotIn("versionMeta", stored)
        self.assertNotIn("versionMeta", done["module"])
        self.assertNotIn("paramDefs", module["versions"][0])
        self.assertNotIn("description", module["versions"][0])

        # An idempotent duplicate publish returns the same derived metadata.
        mid = done["module"]["moduleId"]
        dup_state = _state(self.root, self.lib,
                           _block_model(params={"width": 128, "active": False}),
                           "instant_dup.json")
        dup_preview, dup_done = _publish(dup_state, mid=mid)
        self.assertTrue(dup_preview["duplicate"], dup_preview)
        self.assertFalse(dup_done["created"], dup_done)
        self.assertTrue(dup_done["duplicate"], dup_done)
        self.assertEqual(dup_done["library"], svc.library_payload(dup_state))
        dup_module = dup_done["library"]["modules"][0]
        self.assertEqual(dup_module["versionMeta"], [
            {"version": 1, "paramDefs": PROJ_DEFS, "description": V1_DESC},
        ])
        self.assertEqual(dup_module["paramDefs"], PROJ_DEFS)
        self.assertEqual(dup_module["description"], V1_DESC)

    def test_publish_response_conversion_uses_passed_library_without_io_or_mutation(self):
        state = _state(self.root, self.lib, _block_model(params={"width": 8}), "pure.json")
        body = {"path": [], "name": "block", "moduleName": "参数投影块",
                "category": "形状", "target": {"moduleId": None}, "portMap": {}}
        preview = svc.publish_preview(state, body)["preview"]
        body["expected"] = preview["token"]
        real_load = store.load_library
        load_calls = []

        def counting_load(*args, **kwargs):
            load_calls.append(args)
            return real_load(*args, **kwargs)

        with mock.patch.object(store, "load_library", side_effect=counting_load), \
             mock.patch.object(store, "write_library", wraps=store.write_library) as write_spy:
            done = svc.publish(state, body)
        self.assertTrue(done["created"], done)
        self.assertEqual(len(load_calls), 1,
                         "publish must only read the library inside store.publish_version")
        self.assertEqual(write_spy.call_count, 1,
                         "deriving the publish response must not write the library")
        # The converter is pure: the passed library and its records are untouched.
        raw = store.load_library(self.lib)
        snapshot = copy.deepcopy(raw)
        view = svc._library_response(raw)
        self.assertEqual(raw, snapshot)
        self.assertEqual(view["modules"][0]["versionMeta"], [
            {"version": 1, "paramDefs": PROJ_DEFS, "description": V1_DESC},
        ])
        self.assertEqual(view["modules"][0]["versions"], snapshot["modules"][0]["versions"])
        self.assertNotIn("versionMeta", raw["modules"][0])
        self.assertNotIn("versionMeta", snapshot["modules"][0]["versions"][0])

    def test_definition_digest_changes_when_only_param_defs_change(self):
        state = _state(self.root, self.lib, _block_model(params={"width": 8}), "s1.json")
        preview, done = _publish(state)
        mid = done["module"]["moduleId"]
        old_ids = _port_ids(done["version"])
        v1 = done["version"]
        self.assertEqual(v1["snapshot"]["modules"]["body"]["paramDefs"], PROJ_DEFS)
        # Republishing after only the source instance's params changed is a
        # semantic duplicate: root params are not definition content.
        dup_state = _state(self.root, self.lib,
                           _block_model(params={"width": 128, "active": False}), "sdup.json")
        prev_dup, done_dup = _publish(dup_state, mid=mid)
        self.assertTrue(prev_dup["canApply"], prev_dup["errors"])
        self.assertTrue(prev_dup["duplicate"])
        self.assertEqual(prev_dup["existingVersion"], 1)
        self.assertFalse(done_dup["created"])
        self.assertEqual(done_dup["version"]["version"], 1)
        self.assertEqual(len(store.load_library(self.lib)["modules"][0]["versions"]), 1)
        self.assertEqual(done_dup["library"]["modules"][0]["versionMeta"], [
            {"version": 1, "paramDefs": PROJ_DEFS, "description": V1_DESC},
        ])
        changed_defs = copy.deepcopy(PROJ_DEFS)
        changed_defs["height"] = {"type": "int", "min": 1, "default": 2}
        state2 = _state(self.root, self.lib,
                        _block_model(defs=changed_defs, params={"width": 8}), "s2.json")
        preview2, done2 = _publish(state2, mid=mid,
                                   port_map={"x": old_ids["x"], "y": old_ids["y"]})
        self.assertTrue(preview2["canApply"], preview2["errors"])
        self.assertFalse(preview2["duplicate"])
        self.assertEqual(preview2["nextVersion"], 2)
        self.assertEqual(preview2["paramDefs"], changed_defs)
        v2 = done2["version"]
        self.assertNotEqual(v2["definitionDigest"], v1["definitionDigest"])
        self.assertNotEqual(v2["semanticDigest"], v1["semanticDigest"])
        self.assertEqual(v2["snapshot"]["modules"]["body"]["paramDefs"], changed_defs)
        # Shared ports keep their identity through the parameter-only change.
        self.assertEqual(_port_ids(v2), old_ids)
        self.assertEqual(len(store.load_library(self.lib)["modules"][0]["versions"]), 2)
        # The publish response for the new version exposes every version's
        # derived metadata, matching a fresh GET of the library.
        self.assertEqual(done2["library"], svc.library_payload(state2))
        self.assertEqual(done2["library"]["modules"][0]["versionMeta"], [
            {"version": 1, "paramDefs": PROJ_DEFS, "description": V1_DESC},
            {"version": 2, "paramDefs": changed_defs, "description": V1_DESC},
        ])
        self.assertEqual(done2["library"]["modules"][0]["paramDefs"], changed_defs)
        self.assertEqual(done2["library"]["modules"][0]["description"], V1_DESC)


class RequiredParamAndInstanceTests(LibraryTestCase):
    def _publish_required(self):
        state = _state(self.root, self.lib,
                       _block_model(defs=REQ_DEFS, params={"width": 8}), "required.json")
        preview, done = _publish(state)
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["paramDefs"], REQ_DEFS)
        self.assertTrue(done["created"], "required-without-default may still be published")
        body = done["version"]["snapshot"]["modules"]["body"]
        self.assertEqual(body["paramDefs"], REQ_DEFS)
        self.assertNotIn("params", body)
        self.assertEqual(body["modules"]["proj"]["params"], {"width": {"$param": "width"}})
        return done["module"]["moduleId"], done["version"]

    def test_required_params_can_be_set_on_insert_and_are_never_materialised(self):
        mid, version = self._publish_required()
        target = _state(self.root, self.lib, _target_model(), "target.json")
        missing_preview, _, missing_body = _insert(
            target, mid, "instA", version=1, outputs={"y": "y"})
        self.assertFalse(missing_preview["canApply"])
        self.assertParamIssue(missing_preview["errors"], suffix="params.width")
        self.assertIn("width", " ".join(item["message"] for item in missing_preview["errors"]))
        with self.assertRaises(sp.SubgraphError) as ctx:
            svc.insert(target, {**missing_body, "expected": missing_preview["token"]})
        self.assertTrue(any(item["code"] == "params-invalid" for item in ctx.exception.issues))
        self.assertNotIn("instA", target.payload()["doc"]["modules"])
        # Bad values / unknown keys / root references are all located rejections.
        cases = [
            ({"width": 0}, "params.width"),
            ({"width": "5"}, "params.width"),
            ({"bogus": 1}, "params.bogus"),
            ({"width": {"$param": "hidden"}}, "params.width"),
            ({"width": True}, "params.width"),
        ]
        for params, suffix in cases:
            with self.subTest(params=params):
                preview, _, _ = _insert(target, mid, "instA", version=1,
                                        outputs={"y": "y"}, params=params)
                self.assertFalse(preview["canApply"])
                self.assertParamIssue(preview["errors"], suffix=suffix)
        for bad in ([1, 2], None, "width=4"):
            with self.subTest(params=bad):
                preview, _, _ = _insert(target, mid, "instA", version=1,
                                        outputs={"y": "y"}, params=bad)
                self.assertFalse(preview["canApply"])
                self.assertParamIssue(preview["errors"], suffix="params")
        # Description validation is reported the same way.
        preview, _, _ = _insert(target, mid, "instA", version=1, outputs={"y": "y"},
                                params={"width": 4}, description="长" * 4097)
        self.assertFalse(preview["canApply"])
        self.assertTrue(any(i["code"] == "description-invalid" for i in preview["errors"]))
        preview, _, _ = _insert(target, mid, "instA", version=1, outputs={"y": "y"},
                                params={"width": 4}, description=None)
        self.assertFalse(preview["canApply"])
        self.assertTrue(any(i["code"] == "description-invalid" for i in preview["errors"]))
        # Two independent instances with their own params, descriptions and values.
        p_a, res_a, _ = _insert(target, mid, "instA", version=1, outputs={"y": "y"},
                                params={"width": 4})
        self.assertTrue(p_a["canApply"], p_a["errors"])
        self.assertEqual(p_a["paramDefs"], REQ_DEFS)
        self.assertEqual(p_a["params"], {"width": 4})
        self.assertEqual(p_a["description"], V1_DESC)
        self.assertEqual(res_a["applied"]["params"], {"width": 4})
        self.assertEqual(res_a["applied"]["description"], V1_DESC)
        p_b, res_b, _ = _insert(target, mid, "instB", version=1, outputs={"y": "y2"},
                                params={"width": 6}, description="实例 B\n独立描述")
        self.assertTrue(p_b["canApply"], p_b["errors"])
        self.assertEqual(p_b["description"], "实例 B\n独立描述")
        self.assertEqual(p_b["params"], {"width": 6})
        doc = target.payload()["doc"]
        a = doc["modules"]["instA"]
        b = doc["modules"]["instB"]
        self.assertEqual(a["params"], {"width": 4})
        self.assertEqual(b["params"], {"width": 6})
        self.assertEqual(a["description"], V1_DESC)
        self.assertEqual(b["description"], "实例 B\n独立描述")
        self.assertEqual(a["paramDefs"], REQ_DEFS)
        self.assertEqual(b["paramDefs"], REQ_DEFS)
        self.assertEqual(a["modules"]["proj"]["params"], {"width": {"$param": "width"}})
        self.assertEqual(b["modules"]["proj"]["params"], {"width": {"$param": "width"}})
        self.assertIsNot(a["params"], b["params"])
        self.assertEqual(tuple(target.shapes["y"]), (2, 4))
        self.assertEqual(tuple(target.shapes["y2"]), (2, 6))
        # Changing one instance never touches the other.
        edited = copy.deepcopy(doc)
        edited["modules"]["instA"]["params"] = {"width": 10}
        target.replace(edited)
        self.assertEqual(tuple(target.shapes["y"]), (2, 10))
        self.assertEqual(tuple(target.shapes["y2"]), (2, 6))
        self.assertEqual(target.payload()["doc"]["modules"]["instB"]["params"], {"width": 6})
        # Save then reopen: model, sidecar bindings, params and references survive.
        target.save()
        reopened = AppState(target.path, library_dir=self.lib)
        payload = reopened.payload()
        self.assertEqual(payload["subgraphs"]["warnings"], [])
        self.assertEqual([b["name"] for b in payload["subgraphs"]["bindings"]],
                         ["instA", "instB"])
        self.assertEqual(payload["doc"]["modules"]["instA"]["params"], {"width": 10})
        self.assertEqual(payload["doc"]["modules"]["instA"]["description"], V1_DESC)
        self.assertEqual(payload["doc"]["modules"]["instB"]["params"], {"width": 6})
        self.assertEqual(payload["doc"]["modules"]["instB"]["description"], "实例 B\n独立描述")
        self.assertEqual(payload["doc"]["modules"]["instA"]["modules"]["proj"]["params"],
                         {"width": {"$param": "width"}})
        self.assertEqual(tuple(reopened.shapes["y"]), (2, 10))
        self.assertEqual(tuple(reopened.shapes["y2"]), (2, 6))
        # Port bindings also survive.
        by_name = {b["name"]: b for b in payload["subgraphs"]["bindings"]}
        self.assertEqual(set(by_name["instA"]["ports"].values()), {"x", "y"})
        self.assertEqual(set(by_name["instB"]["ports"].values()), {"x", "y2"})


class BoundRootEditTests(LibraryTestCase):
    def _setup_bound(self):
        source_state = _state(self.root, self.lib,
                              _block_model(defs=REQ_DEFS, params={"width": 8}), "required.json")
        _, done = _publish(source_state)
        mid = done["module"]["moduleId"]
        target = _state(self.root, self.lib, _target_model(), "target.json")
        pa, ra, _ = _insert(target, mid, "instA", version=1, outputs={"y": "y"},
                            params={"width": 4})
        pb, rb, _ = _insert(target, mid, "instB", version=1, outputs={"y": "y2"},
                            params={"width": 6}, description="B 的说明")
        self.assertTrue(pa["canApply"], pa["errors"])
        self.assertTrue(pb["canApply"], pb["errors"])
        return target, mid, ra["applied"]["instanceId"], rb["applied"]["instanceId"]

    def test_bound_root_allows_only_params_and_description_and_survives_reopen(self):
        target, mid, id_a, id_b = self._setup_bound()
        old_bindings = copy.deepcopy(target.bindings)
        doc = copy.deepcopy(target.payload()["doc"])
        doc["modules"]["instA"]["params"] = {"width": 12}
        doc["modules"]["instA"]["description"] = "自定义说明\n第二行"
        replaced = target.replace(doc)
        self.assertTrue(replaced["ok"])
        self.assertEqual(tuple(target.shapes["y"]), (2, 12))
        self.assertEqual(tuple(target.shapes["y2"]), (2, 6))
        old_by_id = {b["instanceId"]: b for b in old_bindings}
        binding_a = next(b for b in target.bindings if b["instanceId"] == id_a)
        binding_b = next(b for b in target.bindings if b["instanceId"] == id_b)
        self.assertEqual(binding_a["ports"], old_by_id[id_a]["ports"])
        self.assertEqual(binding_a["snapshotDigest"],
                         sp.digest_json(target.payload()["doc"]["modules"]["instA"]))
        self.assertEqual(binding_b["snapshotDigest"],
                         sp.digest_json(target.payload()["doc"]["modules"]["instB"]))
        self.assertEqual(binding_a["instanceId"], id_a)
        self.assertEqual(binding_b["ports"], old_by_id[id_b]["ports"])
        target.save()
        reopened = AppState(target.path, library_dir=self.lib)
        rp = reopened.payload()
        self.assertEqual(rp["subgraphs"]["warnings"], [])
        self.assertEqual(sorted(b["name"] for b in rp["subgraphs"]["bindings"]),
                         ["instA", "instB"])
        self.assertEqual(rp["doc"]["modules"]["instA"]["params"], {"width": 12})
        self.assertEqual(rp["doc"]["modules"]["instA"]["description"], "自定义说明\n第二行")
        self.assertEqual(rp["doc"]["modules"]["instB"]["params"], {"width": 6})
        self.assertEqual(tuple(reopened.shapes["y"]), (2, 12))
        # `width` is required without a default here: deleting the explicit
        # override must be rejected, never silently replaced by nothing.
        doc = copy.deepcopy(reopened.payload()["doc"])
        doc["modules"]["instA"].pop("params")
        with self.assertRaises(DocumentError) as ctx:
            reopened.replace(doc)
        self.assertTrue(ctx.exception.issues)
        self.assertEqual(reopened.payload()["doc"]["modules"]["instA"]["params"],
                         {"width": 12})
        # Clearing the mutable description is allowed and leaves params intact.
        doc = copy.deepcopy(reopened.payload()["doc"])
        doc["modules"]["instA"]["description"] = ""
        reopened.replace(doc)
        self.assertEqual(tuple(reopened.shapes["y"]), (2, 12))
        self.assertEqual(reopened.payload()["doc"]["modules"]["instA"]["description"], "")
        reopened.save()
        again = AppState(reopened.path, library_dir=self.lib)
        self.assertEqual(again.payload()["subgraphs"]["warnings"], [])
        self.assertEqual(again.payload()["doc"]["modules"]["instA"]["description"], "")
        self.assertEqual(again.payload()["doc"]["modules"]["instA"]["params"], {"width": 12})
        self.assertEqual(tuple(again.shapes["y"]), (2, 12))

    def test_internal_and_nested_edits_stay_locked(self):
        target, mid, id_a, _ = self._setup_bound()
        baseline = copy.deepcopy(target.payload()["doc"])
        baseline_bindings = copy.deepcopy(target.bindings)

        def attempt(mutate, expected_codes=()):
            candidate = copy.deepcopy(baseline)
            mutate(candidate["modules"]["instA"])
            with self.assertRaises(VariError) as ctx:
                target.replace(candidate)
            exc = ctx.exception
            issues = getattr(exc, "issues", None) or []
            codes = [item.get("code") for item in issues]
            if expected_codes:
                self.assertTrue(any(code in codes for code in expected_codes),
                                issues or str(exc))
            self.assertTrue(issues, "rejection must carry located issues")
            # Nothing was adopted on rejection.
            self.assertEqual(target.payload()["doc"], baseline)
            self.assertEqual(target.bindings, baseline_bindings)
            self.assertEqual(tuple(target.shapes["y"]), (2, 4))

        # Internal leaf params are definition content: changing the value or
        # the reference form is a locked content edit.
        attempt(lambda n: n["modules"]["proj"].__setitem__("params", {"width": 99}),
                ["binding-locked"])
        attempt(lambda n: n["modules"]["proj"].__setitem__("description", "偷偷改内部说明"),
                ["binding-locked"])
        attempt(lambda n: n["paramDefs"].__setitem__("extra", {"type": "int", "default": 1}),
                ["binding-locked"])
        attempt(lambda n: n["variables"].__setitem__("priv", {"dtype": "float32"}),
                ["binding-locked"])
        # Root parameters are still validated: bad values and missing required
        # values never bypass checks just because the root is mutable.
        attempt(lambda n: n.__setitem__("params", {"width": 0}))
        attempt(lambda n: n.__setitem__("params", {"width": "5"}))
        attempt(lambda n: n.__setitem__("params", {"bogus": 1}))
        attempt(lambda n: n.pop("params"))
        attempt(lambda n: n.__setitem__("params", {"width": {"$param": "hidden"}}))
        attempt(lambda n: n.__setitem__("description", "长" * 4097))
        # The reconcile layer itself rejects invalid root metadata even when
        # called directly without a prior Document.load.
        old = copy.deepcopy(baseline)
        binding_a = next(b for b in baseline_bindings if b["instanceId"] == id_a)
        bad_params = copy.deepcopy(baseline)
        bad_params["modules"]["instA"]["params"] = {"width": 0}
        result = sidx.reconcile_on_put(old, bad_params, [binding_a])
        self.assertEqual([i["code"] for i in result["issues"]], ["params-invalid"])
        self.assertTrue(result["issues"][0]["path"].endswith(".params.width"))
        self.assertEqual(result["bindings"][0]["snapshotDigest"],
                         binding_a["snapshotDigest"])
        bad_desc = copy.deepcopy(baseline)
        bad_desc["modules"]["instA"]["description"] = "长" * 4097
        result = sidx.reconcile_on_put(old, bad_desc, [binding_a])
        self.assertEqual([i["code"] for i in result["issues"]], ["params-invalid"])
        self.assertTrue(result["issues"][0]["path"].endswith(".description"))

    def test_root_meta_edit_and_port_rename_can_combine(self):
        target, mid, id_a, _ = self._setup_bound()
        old_doc = copy.deepcopy(target.payload()["doc"])
        old_binding = next(b for b in target.bindings if b["instanceId"] == id_a)
        # Rename both port variables at the same scope and customise meta.
        new_doc = copy.deepcopy(old_doc)
        new_doc["variables"]["x2"] = new_doc["variables"].pop("x")
        for var_name in ("y", "y2"):
            if var_name in new_doc["variables"]:
                new_doc["variables"].pop(var_name)
        new_doc["variables"]["keep_y"] = {"dtype": "float32"}
        new_doc["variables"]["keep_y2"] = {"dtype": "float32"}
        inst = new_doc["modules"]["instA"]
        inst["modules"]["proj"]["inputs"] = ["x2"]
        inst["modules"]["proj"]["outputs"] = ["keep_y"]
        inst["params"] = {"width": 9}
        inst["description"] = "改名同时改说明"
        other = new_doc["modules"]["instB"]
        other["modules"]["proj"]["input" + "s"] = ["x2"]
        other["modules"]["proj"]["outputs"] = ["keep_y2"]
        new_binding = dict(old_binding)
        new_binding["ports"] = {
            pid: {"x": "x2", "y": "keep_y"}.get(var, var)
            for pid, var in old_binding["ports"].items()
        }
        result = sidx.reconcile_on_put(old_doc, new_doc, [old_binding])
        self.assertEqual(result["issues"], [])
        updated = result["bindings"][0]
        self.assertEqual(updated["ports"], new_binding["ports"])
        self.assertEqual(updated["snapshotDigest"],
                         sp.digest_json(new_doc["modules"]["instA"]))
        self.assertEqual(updated["instanceId"], id_a)
        self.assertEqual(result["bindings"][0]["definitionDigest"],
                         old_binding["definitionDigest"])


def _nested_model(*, wrap_defs=None, outer_value=6, inner_defs=None):
    wrap = {
        "description": "外层包装",
        "paramDefs": copy.deepcopy(
            {"outerW": {"type": "int", "min": 1, "default": 4}} if wrap_defs is None else wrap_defs
        ),
        "params": {"outerW": outer_value},
        "variables": {},
        "modules": {
            "inner": {
                "description": "内层投影",
                "paramDefs": copy.deepcopy(
                    {"innerW": {"type": "int", "min": 1, "default": 2}}
                    if inner_defs is None else inner_defs
                ),
                "params": {"innerW": {"$param": "outerW"}},
                "variables": {},
                "modules": {
                    "proj": {"op": "ParamLibProj", "inputs": ["x"], "outputs": ["y"],
                             "params": {"width": {"$param": "innerW"}},
                             "description": "叶投影"},
                },
            },
        },
    }
    return {
        "version": 2,
        "variables": {"x": {"dtype": "float32", "shape": [2, 3]},
                        "y": {"dtype": "float32"}},
        "modules": {"wrap": wrap},
    }


class NestedScopedParameterTests(LibraryTestCase):
    def test_publish_keeps_nested_defs_refs_and_excludes_root_params(self):
        self._publish_nested()

    def _publish_nested(self):
        state = _state(self.root, self.lib, _nested_model(), "nested_source.json")
        self.assertEqual(tuple(state.shapes["y"]), (2, 6))
        prev_in, done_in = _publish(state, name="inner", path=["wrap"],
                                    module_name="内层投影模块", category="形状")
        self.assertTrue(prev_in["canApply"], prev_in["errors"])
        inner_body = done_in["version"]["snapshot"]["modules"]["body"]
        self.assertEqual(inner_body["description"], "内层投影")
        self.assertEqual(inner_body["paramDefs"],
                         {"innerW": {"type": "int", "min": 1, "default": 2}})
        self.assertNotIn("params", inner_body)
        self.assertEqual(inner_body["modules"]["proj"]["params"],
                         {"width": {"$param": "innerW"}})
        self.assertEqual(inner_body["modules"]["proj"]["description"], "叶投影")
        prev_wrap, done_wrap = _publish(state, name="wrap", module_name="外层包装模块")
        self.assertTrue(prev_wrap["canApply"], prev_wrap["errors"])
        wrap_body = done_wrap["version"]["snapshot"]["modules"]["body"]
        self.assertEqual(wrap_body["description"], "外层包装")
        self.assertEqual(wrap_body["paramDefs"],
                         {"outerW": {"type": "int", "min": 1, "default": 4}})
        self.assertNotIn("params", wrap_body)
        nested = wrap_body["modules"]["inner"]
        self.assertEqual(nested["description"], "内层投影")
        self.assertEqual(nested["paramDefs"],
                         {"innerW": {"type": "int", "min": 1, "default": 2}})
        self.assertEqual(nested["params"], {"innerW": {"$param": "outerW"}})
        self.assertEqual(nested["modules"]["proj"]["params"],
                         {"width": {"$param": "innerW"}})
        stored = store.load_library(self.lib)["modules"]
        self.assertEqual(len(stored), 2)
        inner_mid = done_in["module"]["moduleId"]
        wrap_mid = done_wrap["module"]["moduleId"]
        return inner_mid, wrap_mid

    def test_nested_insert_reference_resolves_in_direct_parent_only(self):
        inner_mid, wrap_mid = self._publish_nested()
        target_doc = {
            "version": 2,
            "variables": {"x": {"dtype": "float32", "shape": [2, 3]}},
            "modules": {"outer": {
                "paramDefs": {"outerW": {"type": "int", "min": 1, "default": 4}},
                "params": {"outerW": 7},
                "variables": {}, "modules": {},
            }},
        }
        target = _state(self.root, self.lib, target_doc, "nested_target.json")
        # innerW references the direct parent scope `outer`'s declared outerW.
        pv, res, body = _insert(target, inner_mid, "innerInst", version=1,
                                outputs={"y": "y"}, path=["outer"],
                                params={"innerW": {"$param": "outerW"}})
        self.assertTrue(pv["canApply"], pv["errors"])
        self.assertEqual(pv["params"], {"innerW": {"$param": "outerW"}})
        self.assertEqual(pv["paramDefs"],
                         {"innerW": {"type": "int", "min": 1, "default": 2}})
        node = target.payload()["doc"]["modules"]["outer"]["modules"]["innerInst"]
        self.assertEqual(node["params"], {"innerW": {"$param": "outerW"}})
        self.assertEqual(node["paramDefs"],
                         {"innerW": {"type": "int", "min": 1, "default": 2}})
        self.assertEqual(node["modules"]["proj"]["params"],
                         {"width": {"$param": "innerW"}})
        self.assertEqual(target.scope_shapes["outer"]["y"], [2, 7])
        # A reference to a name the direct parent did not declare is rejected.
        pv_bad, res_bad, _ = _insert(target, inner_mid, "innerBad", version=1,
                                     outputs={"y": "y"}, path=["outer"],
                                     params={"innerW": {"$param": "absent"}})
        self.assertFalse(pv_bad["canApply"])
        self.assertIsNone(res_bad)
        self.assertEqual(pv_bad["errors"][0]["path"], "params.innerW")
        # At the root scope there is no parent declaration to reference.
        pv_root_ref, res_root_ref, _ = _insert(target, inner_mid, "innerRootRef",
                                               version=1, outputs={"y": "y"},
                                               params={"innerW": {"$param": "outerW"}})
        self.assertFalse(pv_root_ref["canApply"])
        self.assertIsNone(res_root_ref)
        self.assertEqual(pv_root_ref["errors"][0]["path"], "params.innerW")
        # A literal works at root and stays independent from the nested instance.
        pv_root, res_root, _ = _insert(target, inner_mid, "innerRoot", version=1,
                                       outputs={"y": "y2"}, params={"innerW": 5})
        self.assertTrue(pv_root["canApply"], pv_root["errors"])
        self.assertEqual(target.scope_shapes["outer"]["y"], [2, 7])
        self.assertEqual(tuple(target.shapes["y2"]), (2, 5))
        # Saving and reopening keeps nested references unresolved in the model.
        target.save()
        reopened = AppState(target.path, library_dir=self.lib)
        self.assertEqual(reopened.payload()["subgraphs"]["warnings"], [])
        reopened_node = reopened.payload()["doc"]["modules"]["outer"]["modules"]["innerInst"]
        self.assertEqual(reopened_node["params"], {"innerW": {"$param": "outerW"}})
        self.assertEqual(reopened.scope_shapes["outer"]["y"], [2, 7])
        # The outer wrapper itself is inserted with an explicit root value and
        # its nested references travel unchanged into the new instance.
        target2 = _state(self.root, self.lib, _target_model(), "nested_target2.json")
        pv_w, res_w, body_w = _insert(target2, wrap_mid, "wrapped", version=1,
                                      outputs={"y": "y"}, params={"outerW": 5},
                                      description="顶层包装实例")
        self.assertTrue(pv_w["canApply"], pv_w["errors"])
        self.assertEqual(pv_w["params"], {"outerW": 5})
        self.assertEqual(pv_w["description"], "顶层包装实例")
        wnode = target2.payload()["doc"]["modules"]["wrapped"]
        self.assertEqual(wnode["params"], {"outerW": 5})
        self.assertEqual(wnode["description"], "顶层包装实例")
        self.assertEqual(wnode["modules"]["inner"]["params"],
                         {"innerW": {"$param": "outerW"}})
        self.assertEqual(wnode["modules"]["inner"]["modules"]["proj"]["params"],
                         {"width": {"$param": "innerW"}})
        self.assertEqual(tuple(target2.shapes["y"]), (2, 5))
        # Required nested parameter without default: publish still works using
        # the source instance value; insert without the value is rejected and
        # insert with the value succeeds.
        req_wrap_defs = {"outerW": {"type": "int", "min": 1}}
        source_req = _state(self.root, self.lib,
                            _nested_model(wrap_defs=req_wrap_defs, outer_value=6),
                            "nested_required.json")
        pv_req, done_req = _publish(source_req, name="wrap", module_name="外层必填模块")
        self.assertTrue(pv_req["canApply"], pv_req["errors"])
        req_mid = done_req["module"]["moduleId"]
        target3 = _state(self.root, self.lib, _target_model(), "nested_target3.json")
        pv_missing, res_missing, _ = _insert(target3, req_mid, "reqBad", version=1,
                                             outputs={"y": "y"})
        self.assertFalse(pv_missing["canApply"])
        self.assertIsNone(res_missing)
        self.assertEqual(pv_missing["errors"][0]["path"], "params.outerW")
        pv_req_ok, res_req_ok, _ = _insert(target3, req_mid, "reqOk", version=1,
                                           outputs={"y": "y"}, params={"outerW": 8})
        self.assertTrue(pv_req_ok["canApply"], pv_req_ok["errors"])
        self.assertEqual(res_req_ok["doc"]["modules"]["reqOk"]["params"], {"outerW": 8})
        self.assertEqual(tuple(target3.shapes["y"]), (2, 8))


class UpgradeMetadataTests(LibraryTestCase):
    def _publish_v1(self):
        state = _state(self.root, self.lib, _block_model(params={"width": 8}), "v1.json")
        preview, done = _publish(state)
        self.assertTrue(preview["canApply"], preview["errors"])
        return done["module"]["moduleId"], done["version"]

    def _publish_next(self, mid, old_ids, *, defs, desc, params, leaf_params=_UNSET,
                      filename="vnext.json"):
        source = _block_model(defs=defs, desc=desc, params=params, leaf_params=leaf_params)
        state = _state(self.root, self.lib, source, filename)
        preview, done = _publish(state, mid=mid,
                                 port_map={"x": old_ids["x"], "y": old_ids["y"]})
        self.assertTrue(preview["canApply"], preview["errors"])
        return preview, done

    def _with_instances(self):
        mid, v1 = self._publish_v1()
        old_ids = _port_ids(v1)
        target = _state(self.root, self.lib, _target_model(), "target.json")
        pk, rk, _ = _insert(target, mid, "instKeep", version=1, outputs={"y": "keep_y"},
                            params={"width": 8})
        pc, rc, _ = _insert(target, mid, "instCustom", version=1, outputs={"y": "custom_y"},
                            params={"width": 10}, description="我手改的说明")
        pd, rd, _ = _insert(target, mid, "instDefault", version=1, outputs={"y": "default_y"})
        for p in (pk, pc, pd):
            self.assertTrue(p["canApply"], p["errors"])
        return mid, v1, old_ids, target

    def test_upgrade_keeps_overrides_and_follows_or_keeps_description(self):
        mid, v1, old_ids, target = self._with_instances()
        self.assertEqual(tuple(target.shapes["keep_y"]), (2, 8))
        self.assertEqual(tuple(target.shapes["custom_y"]), (2, 10))
        self.assertEqual(tuple(target.shapes["default_y"]), (2, 64))
        preview2, done2 = self._publish_next(
            mid, old_ids, defs=V2_DEFS, desc=V2_DESC,
            params={"width": 50, "note": "hi"}, filename="v2.json")
        v2 = done2["version"]
        self.assertEqual(v2["version"], 2)
        self.assertNotEqual(v2["definitionDigest"], v1["definitionDigest"])
        self.assertNotEqual(v2["semanticDigest"], v1["semanticDigest"])
        # instKeep: explicit override kept, default not materialised, description
        # follows the new definition because it was not customised.
        prev, res, _ = _upgrade(target, "instKeep")
        self.assertTrue(prev["canApply"], prev["errors"])
        self.assertEqual(prev["paramDefs"], V2_DEFS)
        self.assertEqual(prev["params"], {"width": 8})
        self.assertEqual(prev["description"], V2_DESC)
        self.assertEqual(res["applied"]["params"], {"width": 8})
        self.assertEqual(res["applied"]["description"], V2_DESC)
        node = res["doc"]["modules"]["instKeep"]
        self.assertEqual(node["params"], {"width": 8})
        self.assertEqual(node["description"], V2_DESC)
        self.assertEqual(node["paramDefs"], V2_DEFS)
        self.assertEqual(node["modules"]["proj"]["params"], {"width": {"$param": "width"}})
        self.assertEqual(tuple(target.shapes["keep_y"]), (2, 8))
        self.assertEqual(res["applied"]["kind"], "upgrade")
        self.assertEqual(res["applied"]["toVersion"], 2)
        # instCustom: customised description survives even though the definition
        # description changed; override survives too.
        prev_c, res_c, _ = _upgrade(target, "instCustom")
        self.assertTrue(prev_c["canApply"], prev_c["errors"])
        self.assertEqual(prev_c["description"], "我手改的说明")
        self.assertEqual(prev_c["params"], {"width": 10})
        node_c = res_c["doc"]["modules"]["instCustom"]
        self.assertEqual(node_c["params"], {"width": 10})
        self.assertEqual(node_c["description"], "我手改的说明")
        self.assertEqual(tuple(target.shapes["custom_y"]), (2, 10))
        # instDefault: no explicit params -> the new default (32) applies and is
        # not written into the node; description follows v2.
        prev_d, res_d, _ = _upgrade(target, "instDefault")
        self.assertTrue(prev_d["canApply"], prev_d["errors"])
        self.assertEqual(prev_d["params"], {})
        self.assertEqual(prev_d["description"], V2_DESC)
        node_d = res_d["doc"]["modules"]["instDefault"]
        self.assertNotIn("params", node_d)
        self.assertNotIn("note", node_d.get("params", {}))
        self.assertEqual(node_d["description"], V2_DESC)
        self.assertEqual(tuple(target.shapes["default_y"]), (2, 32))
        # Binding is upgraded in place, keeps identity, pins the new digest.
        binding = next(b for b in target.bindings if b["name"] == "instDefault")
        self.assertEqual(binding["version"], 2)
        self.assertEqual(binding["definitionDigest"], v2["definitionDigest"])
        self.assertEqual(binding["snapshotDigest"], sp.digest_json(node_d))
        # Save + reopen after upgrade keeps everything.
        target.save()
        reopened = AppState(target.path, library_dir=self.lib)
        self.assertEqual(reopened.payload()["subgraphs"]["warnings"], [])
        self.assertEqual([b["version"] for b in reopened.bindings], [2, 2, 2])
        self.assertEqual(tuple(reopened.shapes["keep_y"]), (2, 8))
        self.assertEqual(tuple(reopened.shapes["custom_y"]), (2, 10))
        self.assertEqual(tuple(reopened.shapes["default_y"]), (2, 32))
        self.assertEqual(reopened.payload()["doc"]["modules"]["instCustom"]["description"],
                         "我手改的说明")

    def test_upgrade_rejects_incompatible_overrides_explicitly(self):
        mid, v1, old_ids, target = self._with_instances()
        _, done2 = self._publish_next(
            mid, old_ids, defs=V2_DEFS, desc=V2_DESC,
            params={"width": 50, "note": "hi"}, filename="v2.json")
        v2 = done2["version"]
        # v3: old override width 8 violates min 20, and new required `scale` is
        # missing from every instance.
        p3, done3 = self._publish_next(
            mid, old_ids, defs=V3_DEFS, desc="v3",
            params={"width": 50, "scale": 2}, filename="v3.json")
        v3 = done3["version"]
        baseline_doc = copy.deepcopy(target.payload()["doc"])
        baseline_bindings = copy.deepcopy(target.bindings)
        prev, res, body = _upgrade(target, "instKeep")
        self.assertFalse(prev["canApply"])
        self.assertIsNone(res)
        codes = [item["code"] for item in prev["errors"]]
        self.assertIn("params-invalid", codes)
        paths = [item["path"] for item in prev["errors"]]
        self.assertIn("modules.instKeep.params.width", paths)
        self.assertIn("modules.instKeep.params.scale", paths)
        self.assertTrue(any("无法保留实例参数覆盖" in item["message"]
                            for item in prev["errors"]))
        with self.assertRaises(sp.SubgraphError) as ctx:
            svc.upgrade(target, {**body, "expected": prev["token"]})
        self.assertEqual([i["code"] for i in ctx.exception.issues],
                         [i["code"] for i in prev["errors"]])
        self.assertEqual(target.payload()["doc"], baseline_doc)
        self.assertEqual(target.bindings, baseline_bindings)
        self.assertEqual([b["version"] for b in target.bindings], [1, 1, 1])
        self.assertEqual(tuple(target.shapes["keep_y"]), (2, 8))
        # instDefault has no explicit width override but still misses `scale`.
        prev_d, res_d, _ = _upgrade(target, "instDefault")
        self.assertFalse(prev_d["canApply"])
        self.assertIsNone(res_d)
        self.assertIn("modules.instDefault.params.scale",
                      [item["path"] for item in prev_d["errors"]])
        # v4 removes `width` from the definitions while instKeep overrides it:
        # the old override cannot be carried forward and is rejected, not dropped.
        _, done4 = self._publish_next(
            mid, old_ids, defs=V4_DEFS, desc="v4", params={"other": "y"},
            leaf_params={}, filename="v4.json")
        v4 = done4["version"]
        self.assertEqual(v4["snapshot"]["modules"]["body"]["modules"]["proj"]["params"], {})
        prev4, res4, _ = _upgrade(target, "instKeep")
        self.assertFalse(prev4["canApply"])
        self.assertIsNone(res4)
        self.assertTrue(any(item["path"] == "modules.instKeep.params.width"
                            for item in prev4["errors"]), prev4["errors"])
        self.assertEqual(target.bindings, baseline_bindings)


class FingerprintAndSchemaTests(unittest.TestCase):
    def test_shape_op_fingerprint_keeps_legacy_for_schemaless_ops(self):
        self.assertEqual(sx.op_fingerprint("ParamLibLegacy"), _sha(LEGACY_SOURCE))
        legacy_ok = [{"name": "ParamLibLegacy", "fingerprint": _sha(LEGACY_SOURCE)}]
        self.assertEqual(sx.check_ops({"version": 1, "ops": legacy_ok}, "M", "mod_x"), [])
        legacy_bad = [{"name": "ParamLibLegacy", "fingerprint": _sha("other source")}]
        issues = sx.check_ops({"version": 1, "ops": legacy_bad}, "M", "mod_x")
        self.assertEqual([i["code"] for i in issues], ["op-mismatch"])

    def test_shape_op_fingerprint_includes_param_defs_and_description(self):
        actual = sx.op_fingerprint("ParamLibProj")
        expected = _sha(sp.canonical_json({
            "source": PROJ_SOURCE, "paramDefs": PROJ_DEFS, "description": "按参数宽度投影",
        }))
        self.assertEqual(actual, expected)
        self.assertNotEqual(actual, _sha(PROJ_SOURCE))
        record = {"version": 1, "ops": [{"name": "ParamLibProj", "fingerprint": actual}]}
        self.assertEqual(sx.check_ops(record, "M", "mod_x"), [])
        legacy = {"version": 1, "ops": [{"name": "ParamLibProj", "fingerprint": _sha(PROJ_SOURCE)}]}
        self.assertEqual([i["code"] for i in sx.check_ops(legacy, "M", "mod_x")],
                         ["op-mismatch"])
        installed = shape_ops.installed_shape_ops()["ParamLibProj"]
        # Changing only the description or only paramDefs changes the fingerprint.
        for changed in (
            shape_ops.ShapeOp(name=installed.name, params=installed.params,
                              source=installed.source, param_defs=installed.param_defs,
                              description="只改说明"),
            shape_ops.ShapeOp(name=installed.name, params=installed.params,
                              source=installed.source,
                              param_defs={**installed.param_defs,
                                          "extra": {"type": "bool", "default": False}},
                            description=installed.description),
        ):
            with mock.patch.dict(shape_ops._INSTALLED, {installed.name: changed}):
                other = sx.op_fingerprint("ParamLibProj")
                self.assertNotEqual(other, actual)
                issues = sx.check_ops(record, "M", "mod_x")
                self.assertEqual([i["code"] for i in issues], ["op-mismatch"])
        # A changed op also makes an insert/upgrade plan fail before touching the model.
        self.assertEqual(sx.check_ops(record, "M", "mod_x"), [])


class StructuralValidationTests(unittest.TestCase):
    def _definition(self, body, *, ops=None, variables=None):
        return {"snapshot": {"version": 2, "variables": variables or {},
                             "modules": {"body": body}},
                "interface": {"inputs": [], "outputs": []}, "dependencies": [],
                "ops": ops if ops is not None else []}

    def _codes(self, definition):
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.validate_definition(definition)
        return [(item["path"], item["code"]) for item in ctx.exception.issues]

    def test_snapshot_accepts_valid_metadata_and_still_rejects_unknown_fields(self):
        body = {
            "description": V1_DESC,
            "paramDefs": {"width": {"type": "int", "min": 1, "default": 64}},
            "variables": {},
            "modules": {
                "sub": {"description": "内层", "paramDefs": {"size": {"type": "int", "default": 4}},
                        "params": {"size": {"$param": "width"}}, "variables": {}, "modules": {}},
                "leaf": {"op": "add", "inputs": [], "outputs": [], "description": "叶子",
                         "params": {"n": 2}},
            },
        }
        definition = self._definition(body, ops=[{"name": "add", "fingerprint": None}])
        self.assertIsNone(sp.validate_definition(definition))
        # Unknown metadata fields are still located errors.
        bad = copy.deepcopy(definition)
        bad["snapshot"]["modules"]["body"]["bogus"] = 1
        found = self._codes(bad)
        self.assertIn(("modules.body.bogus", "unknown-field"), found)
        bad = copy.deepcopy(definition)
        bad["snapshot"]["modules"]["body"]["modules"]["leaf"]["moduleId"] = "mod_x"
        self.assertIn(("modules.body.modules.leaf.moduleId", "unknown-field"),
                      self._codes(bad))
        # Private body variables may carry descriptions; unknown fields stay rejected.
        with_vars = self._definition({
            "variables": {"priv": {"dtype": "float32", "shape": [2],
                         "description": "内部变量\n说明"}},
            "modules": {},
        })
        self.assertIsNone(sp.validate_definition(with_vars))
        bad_vars = copy.deepcopy(with_vars)
        bad_vars["snapshot"]["modules"]["body"]["variables"]["priv"]["bogus"] = 1
        self.assertIn(("modules.body.variables.priv.bogus", "unknown-field"),
                      self._codes(bad_vars))

    def test_snapshot_rejects_bad_param_defs_description_and_values(self):
        base = self._definition({
            "description": "ok",
            "paramDefs": {"width": {"type": "int", "min": 1, "default": 64}},
            "variables": {}, "modules": {},
        })
        self.assertIsNone(sp.validate_definition(base))
        cases = []

        def mutated(mutate):
            clone = copy.deepcopy(base)
            mutate(clone["snapshot"]["modules"]["body"])
            return clone

        cases.append((mutated(lambda b: b["paramDefs"].__setitem__("width", {"type": "int", "min": 9, "default": 1})),
                      "modules.body.paramDefs", "param-defs"))
        cases.append((mutated(lambda b: b["paramDefs"].__setitem__("bad-name", {"type": "int", "default": 1})),
                      "modules.body.paramDefs", "param-defs"))
        cases.append((mutated(lambda b: b.__setitem__("description", "长" * 4097)),
                      "modules.body.description", "description"))
        cases.append((mutated(lambda b: b.__setitem__("description", None)),
                      "modules.body.description", "description"))
        cases.append((mutated(lambda b: b.__setitem__("params", {"width": 0})),
                      "modules.body.params.width", "param-value"))
        cases.append((mutated(lambda b: b.__setitem__("params", {"width": "5"})),
                      "modules.body.params.width", "param-value"))
        cases.append((mutated(lambda b: b.__setitem__("params", {"bogus": 1})),
                      "modules.body.params.bogus", "param-unknown"))
        cases.append((mutated(lambda b: b.__setitem__("params", {"width": None})),
                      "modules.body.params.width", "param-value"))
        cases.append((mutated(lambda b: b.__setitem__("params", {"width": {"$param": "outer"}})),
                      "modules.body.params.width", "param-ref-scope"))
        cases.append((mutated(lambda b: b.__setitem__("params", [])),
                      "modules.body.params", "param-value"))
        for definition, path, code in cases:
            with self.subTest(path=path, code=code):
                found = self._codes(definition)
                self.assertIn((path, code), found, found)

    def test_nested_references_resolve_only_in_direct_parent(self):
        # inner.params -> body.paramDefs is direct-parent passing (valid).
        good = self._definition({
            "paramDefs": {"outerP": {"type": "int", "default": 1}},
            "variables": {},
            "modules": {
                "inner": {"paramDefs": {"size": {"type": "int", "default": 4}},
                          "params": {"size": {"$param": "outerP"}},
                          "variables": {}, "modules": {}},
            },
        })
        self.assertIsNone(sp.validate_definition(good))
        # A leaf directly inside body referencing body.paramDefs is valid, but
        # a leaf inside inner referencing the grandparent param is not.
        body = {
            "paramDefs": {"outerP": {"type": "int", "default": 1}},
            "variables": {},
            "modules": {
                "inner": {"paramDefs": {"size": {"type": "int", "default": 4}},
                          "params": {"size": {"$param": "outerP"}},
                          "variables": {}, "modules": {
                              "leaf": {"op": "add", "inputs": [], "outputs": [],
                                       "params": {"size": {"$param": "outerP"}}},
                          }},
            },
        }
        bad = self._definition(body, ops=[{"name": "add", "fingerprint": None}])
        found = self._codes(bad)
        self.assertIn(("modules.body.modules.inner.modules.leaf.params.size",
                       "param-ref-scope"), found)
        # The same leaf may reference its direct parent inner.params.size.
        fixed = copy.deepcopy(body)
        fixed["modules"]["inner"]["modules"]["leaf"]["params"] = {
            "size": {"$param": "size"}}
        ok = self._definition(fixed, ops=[{"name": "add", "fingerprint": None}])
        self.assertIsNone(sp.validate_definition(ok))
        # Bad literal in nested subgraph params is located at the nested node.
        literal_bad = copy.deepcopy(good)
        literal_bad["snapshot"]["modules"]["body"]["modules"]["inner"]["params"] = {
            "size": "four"}
        found = self._codes(literal_bad)
        self.assertIn(("modules.body.modules.inner.params.size", "param-value"), found)
        # Missing required call-site value in a nested instance is rejected too.
        required_nested = copy.deepcopy(good)
        required_nested["snapshot"]["modules"]["body"]["modules"]["inner"]["paramDefs"] = {
            "size": {"type": "int", "min": 1}}
        required_nested["snapshot"]["modules"]["body"]["modules"]["inner"]["params"] = {}
        found = self._codes(required_nested)
        self.assertIn(("modules.body.modules.inner.params.size", "param-value"), found)

    def test_build_snapshot_rejects_bad_target_params_and_keeps_refs(self):
        model = _block_model(defs=REQ_DEFS, params={"width": 8})
        built = sp.build_snapshot(model, [], "block")
        body = built["snapshot"]["modules"]["body"]
        self.assertNotIn("params", body)
        self.assertEqual(body["paramDefs"], REQ_DEFS)
        self.assertEqual(body["modules"]["proj"]["params"], {"width": {"$param": "width"}})
        bad_ref = copy.deepcopy(model)
        bad_ref["modules"]["block"]["modules"]["proj"]["params"] = {
            "width": {"$param": "missing"}}
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(bad_ref, [], "block")
        self.assertIn("param-ref-scope", [i["code"] for i in ctx.exception.issues])
        bad_literal = copy.deepcopy(model)
        bad_literal["modules"]["block"]["params"] = {"width": 0}
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(bad_literal, [], "block")
        self.assertIn("param-value", [i["code"] for i in ctx.exception.issues])
        missing = copy.deepcopy(model)
        missing["modules"]["block"].pop("params")
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(missing, [], "block")
        self.assertIn("param-value", [i["code"] for i in ctx.exception.issues])


class AxisReferenceTests(LibraryTestCase):
    def _axis_model(self):
        return {
            "version": 2,
            "variables": {"x": {"dtype": "float32", "shape": [2, 3]},
                            "y": {"dtype": "float32"}},
            "modules": {"wrap": {
                "description": "拼接块",
                "paramDefs": {"axisParam": {"type": "int", "min": 0, "max": 1, "default": 1}},
                "params": {"axisParam": 1},
                "variables": {},
                "modules": {
                    "cat": {"op": "concat", "inputs": ["x", "x"], "outputs": ["y"],
                            "axis": {"$param": "axisParam"}},
                },
            }},
        }

    def test_concat_axis_reference_survives_publish_insert_and_reopen(self):
        state = _state(self.root, self.lib, self._axis_model(), "axis_source.json")
        self.assertEqual(state.shapes["y"], [2, 6])
        preview, done = _publish(state, name="wrap", module_name="拼接模块")
        self.assertTrue(preview["canApply"], preview["errors"])
        body = done["version"]["snapshot"]["modules"]["body"]
        self.assertNotIn("params", body)
        self.assertEqual(body["paramDefs"],
                         {"axisParam": {"type": "int", "min": 0, "max": 1, "default": 1}})
        self.assertEqual(body["modules"]["cat"]["axis"], {"$param": "axisParam"})
        mid = done["module"]["moduleId"]
        target = _state(self.root, self.lib, _target_model(), "axis_target.json")
        pv1, res1, _ = _insert(target, mid, "w1", version=1, outputs={"y": "y"},
                               params={"axisParam": 1})
        self.assertTrue(pv1["canApply"], pv1["errors"])
        self.assertEqual(pv1["params"], {"axisParam": 1})
        pv0, res0, _ = _insert(target, mid, "w0", version=1, outputs={"y": "y2"},
                               params={"axisParam": 0})
        self.assertTrue(pv0["canApply"], pv0["errors"])
        doc = target.payload()["doc"]
        self.assertEqual(doc["modules"]["w1"]["modules"]["cat"]["axis"],
                         {"$param": "axisParam"})
        self.assertEqual(doc["modules"]["w0"]["modules"]["cat"]["axis"],
                         {"$param": "axisParam"})
        self.assertEqual(tuple(target.shapes["y"]), (2, 6))
        self.assertEqual(tuple(target.shapes["y2"]), (4, 3))
        target.save()
        reopened = AppState(target.path, library_dir=self.lib)
        self.assertEqual(reopened.payload()["subgraphs"]["warnings"], [])
        rdoc = reopened.payload()["doc"]
        self.assertEqual(rdoc["modules"]["w0"]["modules"]["cat"]["axis"],
                         {"$param": "axisParam"})
        self.assertEqual(rdoc["modules"]["w0"]["params"], {"axisParam": 0})
        self.assertEqual(tuple(reopened.shapes["y"]), (2, 6))
        self.assertEqual(tuple(reopened.shapes["y2"]), (4, 3))
        # Editing the instance root axis value is allowed and re-infers shapes.
        edited = copy.deepcopy(rdoc)
        edited["modules"]["w1"]["params"] = {"axisParam": 0}
        reopened.replace(edited)
        self.assertEqual(tuple(reopened.shapes["y"]), (4, 3))
        self.assertEqual(tuple(reopened.shapes["y2"]), (4, 3))
        # The raw axis reference stays raw after the allowed root params edit.
        self.assertEqual(reopened.payload()["doc"]["modules"]["w1"]["modules"]["cat"]["axis"],
                         {"$param": "axisParam"})


class BrowserInterfaceHttpTests(LibraryTestCase):
    def setUp(self):
        super().setUp()
        self.path = self.root / "model.json"
        self.path.write_text(json.dumps(_block_model(defs=REQ_DEFS, params={"width": 8}),
                                        ensure_ascii=False), encoding="utf-8")
        self.server = create_server(self.path, port=0, library_dir=self.lib)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)
        self.conn = HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)
        self.addCleanup(self.conn.close)

    def _stop_server(self):
        self.server.shutdown()
        self.server.server_close()

    def request(self, method, path, body=None):
        headers = {"Content-Type": "application/json", "X-VariAI-Request": "1"}
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        self.conn.request(method, path, data, headers)
        response = self.conn.getresponse()
        raw = response.read()
        return response.status, json.loads(raw)

    def test_http_library_insert_preview_and_put_contract(self):
        st, prev = self.request("POST", "/api/subgraphs/publish/preview", {
            "path": [], "name": "block", "moduleName": "参数投影块", "category": "形状",
            "target": {"moduleId": None}, "portMap": {}})
        self.assertEqual(st, 200, prev)
        p = prev["preview"]
        self.assertEqual(p["paramDefs"], REQ_DEFS)
        self.assertEqual(p["description"], V1_DESC)
        body = {"path": [], "name": "block", "moduleName": "参数投影块", "category": "形状",
                "target": {"moduleId": None}, "portMap": {}, "expected": p["token"]}
        st, done = self.request("POST", "/api/subgraphs/publish", body)
        self.assertEqual(st, 200, done)
        mid = done["module"]["moduleId"]
        v1 = done["version"]
        ids = _port_ids(v1)
        # The publish response itself already carries the derived browser
        # metadata; no refresh or second GET is needed before inserting.
        done_module = done["library"]["modules"][0]
        self.assertEqual(done_module["paramDefs"], REQ_DEFS)
        self.assertEqual(done_module["description"], V1_DESC)
        self.assertEqual(done_module["versionMeta"], [
            {"version": 1, "paramDefs": REQ_DEFS, "description": V1_DESC},
        ])
        self.assertEqual(done_module["versions"], done["module"]["versions"])
        # GET /api/library derives the same paramDefs/description for the browser.
        st, lib = self.request("GET", "/api/library")
        self.assertEqual(st, 200)
        self.assertEqual(done["library"], lib)
        module = lib["modules"][0]
        self.assertEqual(module["paramDefs"], REQ_DEFS)
        self.assertEqual(module["description"], V1_DESC)
        self.assertEqual(module["versionMeta"], [
            {"version": 1, "paramDefs": REQ_DEFS, "description": V1_DESC},
        ])
        self.assertNotIn("paramDefs", module["versions"][0])
        self.assertNotIn("description", module["versions"][0])
        self.assertNotIn("params", module["versions"][0]["snapshot"]["modules"]["body"])
        # An idempotent duplicate publish also returns the same library view.
        dup_body = {"path": [], "name": "block", "moduleName": "参数投影块",
                    "category": "形状", "target": {"moduleId": mid}, "portMap": {}}
        st, dup_prev = self.request("POST", "/api/subgraphs/publish/preview", dup_body)
        self.assertEqual(st, 200, dup_prev)
        self.assertTrue(dup_prev["preview"]["duplicate"], dup_prev)
        st, dup_done = self.request("POST", "/api/subgraphs/publish",
                                    {**dup_body, "expected": dup_prev["preview"]["token"]})
        self.assertEqual(st, 200, dup_done)
        self.assertTrue(dup_done["duplicate"], dup_done)
        self.assertFalse(dup_done["created"], dup_done)
        self.assertEqual(dup_done["library"], lib)
        self.assertEqual(dup_done["library"]["modules"][0]["versionMeta"], [
            {"version": 1, "paramDefs": REQ_DEFS, "description": V1_DESC},
        ])
        # Publish a v2 that changes paramDefs/description only while the server
        # still holds the source model (no bindings exist yet).
        source2 = _block_model(defs=V2_DEFS, desc=V2_DESC, params={"width": 50, "note": "hi"})
        st, _ = self.request("PUT", "/api/model", source2)
        self.assertEqual(st, 200)
        pub2 = {"path": [], "name": "block", "moduleName": "参数投影块", "category": "形状",
                "target": {"moduleId": mid}, "portMap": {"x": ids["x"], "y": ids["y"]}}
        st, prev2 = self.request("POST", "/api/subgraphs/publish/preview", pub2)
        self.assertEqual(st, 200, prev2)
        self.assertEqual(prev2["preview"]["paramDefs"], V2_DEFS)
        self.assertEqual(prev2["preview"]["description"], V2_DESC)
        st, done2 = self.request("POST", "/api/subgraphs/publish",
                                 {**pub2, "expected": prev2["preview"]["token"]})
        self.assertEqual(st, 200, done2)
        self.assertEqual(done2["version"]["version"], 2)
        self.assertEqual(done2["library"]["modules"][0]["versionMeta"], [
            {"version": 1, "paramDefs": REQ_DEFS, "description": V1_DESC},
            {"version": 2, "paramDefs": V2_DEFS, "description": V2_DESC},
        ])
        self.assertEqual(done2["library"]["modules"][0]["paramDefs"], V2_DEFS)
        self.assertEqual(done2["library"]["modules"][0]["description"], V2_DESC)
        st, lib = self.request("GET", "/api/library")
        self.assertEqual(st, 200)
        self.assertEqual(done2["library"], lib)
        module2 = lib["modules"][0]
        self.assertEqual(module2["versionMeta"], [
            {"version": 1, "paramDefs": REQ_DEFS, "description": V1_DESC},
            {"version": 2, "paramDefs": V2_DEFS, "description": V2_DESC},
        ])
        self.assertEqual(module2["paramDefs"], V2_DEFS)
        self.assertEqual(module2["description"], V2_DESC)
        # Switch the server model to an empty target for insertion.
        st, _ = self.request("PUT", "/api/model", _target_model())
        self.assertEqual(st, 200)
        base = {"path": [], "moduleId": mid, "version": 1, "name": "inst"}
        st, first = self.request("POST", "/api/subgraphs/insert/preview", base)
        self.assertEqual(st, 200, first)
        ports = first["preview"]["ports"]
        bindings = _bindings(ports, {"y": "y"})
        body = {**base, "bindings": bindings}
        # Missing required value is a located preview error, not a 400.
        st, missing = self.request("POST", "/api/subgraphs/insert/preview", body)
        self.assertEqual(st, 200, missing)
        self.assertFalse(missing["preview"]["canApply"])
        self.assertEqual(missing["preview"]["errors"][0]["path"], "params.width")
        self.assertEqual(missing["preview"]["errors"][0]["code"], "params-invalid")
        self.assertEqual(missing["preview"]["paramDefs"], REQ_DEFS)
        # Provide explicit params and description.
        body = {**body, "params": {"width": 5}, "description": "HTTP 实例说明"}
        st, good = self.request("POST", "/api/subgraphs/insert/preview", body)
        self.assertEqual(st, 200, good)
        preview = good["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["params"], {"width": 5})
        self.assertEqual(preview["paramDefs"], REQ_DEFS)
        self.assertEqual(preview["description"], "HTTP 实例说明")
        st, applied = self.request("POST", "/api/subgraphs/insert",
                                   {**body, "expected": preview["token"]})
        self.assertEqual(st, 200, applied)
        self.assertEqual(applied["applied"]["params"], {"width": 5})
        self.assertEqual(applied["applied"]["description"], "HTTP 实例说明")
        node = applied["doc"]["modules"]["inst"]
        self.assertEqual(node["params"], {"width": 5})
        self.assertEqual(node["description"], "HTTP 实例说明")
        self.assertEqual(node["paramDefs"], REQ_DEFS)
        self.assertEqual(node["modules"]["proj"]["params"], {"width": {"$param": "width"}})
        self.assertEqual([b["name"] for b in applied["subgraphs"]["bindings"]], ["inst"])
        binding_before = applied["subgraphs"]["bindings"][0]
        self.assertEqual(tuple(applied["shapes"]["y"]), (2, 5))
        # PUT: root instance params + description are mutable and re-pin the digest.
        doc = copy.deepcopy(applied["doc"])
        doc["modules"]["inst"]["params"] = {"width": 9}
        doc["modules"]["inst"]["description"] = "PUT 后说明"
        st, put = self.request("PUT", "/api/model", doc)
        self.assertEqual(st, 200, put)
        self.assertEqual(tuple(put["shapes"]["y"]), (2, 9))
        self.assertEqual(put["subgraphs"]["bindings"][0]["snapshotDigest"],
                         sp.digest_json(put["doc"]["modules"]["inst"]))
        self.assertEqual(put["subgraphs"]["bindings"][0]["ports"], binding_before["ports"])
        # PUT with invalid root params is rejected by native validation.
        bad = copy.deepcopy(put["doc"])
        bad["modules"]["inst"]["params"] = {"width": 0}
        st, rejected = self.request("PUT", "/api/model", bad)
        self.assertEqual(st, 400, rejected)
        self.assertFalse(rejected["ok"])
        # PUT touching the locked internal definition is rejected.
        bad = copy.deepcopy(put["doc"])
        bad["modules"]["inst"]["modules"]["proj"]["params"] = {"width": 77}
        st, locked = self.request("PUT", "/api/model", bad)
        self.assertEqual(st, 400, locked)
        self.assertEqual(locked["errors"][0]["code"], "binding-locked")
        # The pinned v1 instance upgrades to the latest v2; its custom
        # description and explicit override are preserved.
        up_body = {"path": [], "name": "inst", "bindings": {}}
        st, uprev = self.request("POST", "/api/subgraphs/upgrade/preview", up_body)
        self.assertEqual(st, 200, uprev)
        up = uprev["preview"]
        self.assertTrue(up["canApply"], up["errors"])
        self.assertEqual(up["paramDefs"], V2_DEFS)
        self.assertEqual(up["params"], {"width": 9})
        self.assertEqual(up["description"], "PUT 后说明")
        st, up_done = self.request("POST", "/api/subgraphs/upgrade",
                                   {**up_body, "expected": up["token"]})
        self.assertEqual(st, 200, up_done)
        self.assertEqual(up_done["applied"]["params"], {"width": 9})
        self.assertEqual(up_done["applied"]["description"], "PUT 后说明")
        self.assertEqual(up_done["doc"]["modules"]["inst"]["params"], {"width": 9})
        self.assertEqual(up_done["doc"]["modules"]["inst"]["paramDefs"], V2_DEFS)
        self.assertEqual(tuple(up_done["shapes"]["y"]), (2, 9))


if __name__ == "__main__":
    unittest.main()
