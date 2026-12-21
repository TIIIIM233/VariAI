"""Synthetic tests for live external port rebinding on one bound instance."""

from __future__ import annotations

import copy
import json
import unittest

from vari_ai import subgraph_expand as sx
from vari_ai import subgraph_index as idx
from vari_ai import subgraph_ports as sp
from vari_ai.document import Document

MID = "mod_" + "a" * 12
P_X = "p_" + "0" * 12
P_Y = "p_" + "1" * 12
P_Z = "p_" + "2" * 12
P_UNKNOWN = "p_" + "f" * 12

INSTANCE = "inst_" + "b" * 12


def _version(inputs=None, outputs=None):
    if inputs is None:
        inputs = [
            {"portId": P_X, "name": "X", "dtype": "float32", "shape": [2]},
            {"portId": P_Y, "name": "Y", "dtype": "float32", "shape": [2]},
        ]
    if outputs is None:
        outputs = [{"portId": P_Z, "name": "Z", "dtype": "float32", "shape": [2]}]
    return {"version": 1, "definitionDigest": "d" * 64,
            "interface": {"inputs": [dict(port) for port in inputs],
                          "outputs": [dict(port) for port in outputs]}}


def _var(dtype="float32", shape=(2,)):
    body = {"dtype": dtype}
    if shape is not None:
        body["shape"] = list(shape)
    return body


def _base_doc(*, reader=True, spare_writer=False):
    variables = {
        "x": _var(), "y": _var(), "z": _var(), "out": _var(), "spare": _var(),
        "intvar": _var("int32"), "wide": _var(shape=(2, 2)),
    }
    modules = {
        "inst": {
            "variables": {},
            "modules": {"combine": {"op": "add", "inputs": ["x", "y"], "outputs": ["z"]}},
        },
    }
    if reader:
        modules["consumer"] = {"op": "add", "inputs": ["z", "z"], "outputs": ["out"]}
    if spare_writer:
        modules["writer"] = {"op": "add", "inputs": ["x", "x"], "outputs": ["spare"]}
    return {"version": 2, "variables": variables, "modules": modules}


def _binding(doc, *, path=(), name="inst", ports=None, version=None):
    return idx.make_binding(
        version or _version(), module_id=MID, module_name="Block", category="cat",
        path=list(path), name=name, ports=ports or {P_X: "x", P_Y: "y", P_Z: "z"},
        doc=doc, instance_id=INSTANCE,
    )


SOURCE = {
    "version": 2,
    "variables": {"x": _var(), "y": _var(), "z": _var()},
    "modules": {
        "block": {
            "variables": {},
            "modules": {"combine": {"op": "add", "inputs": ["x", "y"],
                                     "outputs": ["z"]}},
        },
    },
}


def _published_record():
    built = sp.build_snapshot(SOURCE, [], "block")
    snapshot, candidates = built["snapshot"], built["candidates"]
    interface = sp.build_interface(
        candidates, seed="live-rebind",
        inputs=[{"key": "x", "name": "X"}, {"key": "y", "name": "Y"}],
        outputs=[{"key": "z", "name": "Z"}],
    )["interface"]
    record = {
        "version": 1, "definitionDigest": "d" * 64,
        "snapshot": snapshot, "interface": interface,
        "ops": sx.collect_ops(snapshot), "dependencies": [],
    }
    by_placeholder = {candidate["placeholder"]: candidate["key"]
                      for candidate in candidates}
    port_ids = {
        by_placeholder[port["placeholder"]]: port["portId"]
        for key in ("inputs", "outputs") for port in interface[key]
    }
    return record, port_ids


class RebindInstanceTests(unittest.TestCase):
    def assertValid(self, doc, binding):
        loaded = Document.load(json.dumps(doc, ensure_ascii=False))
        self.assertIsInstance(loaded, Document)
        checked = idx._validate_binding(binding, doc, "binding")
        self.assertEqual(checked, binding)

    def rebind_ok(self, doc, binding, ports):
        before_doc, before_binding = copy.deepcopy(doc), copy.deepcopy(binding)
        new_doc, new_binding = idx.rebind_instance(doc, binding, ports)
        self.assertEqual(doc, before_doc)
        self.assertEqual(binding, before_binding)
        self.assertEqual(new_binding["instanceId"], binding["instanceId"])
        self.assertEqual(new_binding["snapshotDigest"],
                         idx.binding_digest(new_doc["modules"][binding["name"]])
                         if not binding["path"] else
                         idx.binding_digest(
                             new_doc["modules"][binding["path"][0]]["modules"][binding["name"]]))
        self.assertValid(new_doc, new_binding)
        return new_doc, new_binding

    def rebind_fails(self, doc, binding, ports, code):
        with self.assertRaises(sp.SubgraphError) as caught:
            idx.rebind_instance(doc, binding, ports)
        codes = [issue["code"] for issue in caught.exception.issues]
        self.assertIn(code, codes)
        return caught.exception

    def test_rebind_input_to_another_visible_variable(self):
        doc = _base_doc()
        binding = _binding(doc)
        new_doc, new_binding = self.rebind_ok(doc, binding, {P_X: "spare"})
        leaf = new_doc["modules"]["inst"]["modules"]["combine"]
        self.assertEqual(leaf["inputs"], ["spare", "y"])
        self.assertEqual(leaf["outputs"], ["z"])
        self.assertEqual(new_binding["ports"], {P_X: "spare", P_Y: "y", P_Z: "z"})
        self.assertIn("x", new_doc["variables"])
        self.assertNotEqual(new_binding["snapshotDigest"], binding["snapshotDigest"])

    def test_rebind_output_whose_old_variable_has_no_readers(self):
        doc = _base_doc(reader=False)
        binding = _binding(doc)
        new_doc, new_binding = self.rebind_ok(doc, binding, {P_Z: "spare"})
        leaf = new_doc["modules"]["inst"]["modules"]["combine"]
        self.assertEqual(leaf["outputs"], ["spare"])
        self.assertEqual(new_binding["ports"], {P_X: "x", P_Y: "y", P_Z: "spare"})
        self.assertIn("z", new_doc["variables"])

    def test_partial_update_keeps_other_ports_and_noop_is_allowed(self):
        doc = _base_doc()
        binding = _binding(doc)
        new_doc, new_binding = self.rebind_ok(doc, binding, {P_X: "x"})
        self.assertEqual(new_doc, doc)
        self.assertEqual(new_binding, binding)
        changed = self.rebind_ok(doc, binding, {P_X: "spare", P_Y: "y"})[1]
        self.assertEqual(changed["ports"], {P_X: "spare", P_Y: "y", P_Z: "z"})

    def test_rebind_at_nested_path_uses_visible_outer_variable(self):
        doc = {
            "version": 2,
            "variables": {"x": _var(), "y": _var(), "z": _var(), "spare": _var()},
            "modules": {
                "group": {
                    "variables": {},
                    "modules": {
                        "inst": {
                            "variables": {},
                            "modules": {"combine": {"op": "add",
                                                    "inputs": ["x", "y"],
                                                    "outputs": ["z"]}},
                        },
                    },
                },
            },
        }
        binding = _binding(doc, path=("group",))
        new_doc, new_binding = self.rebind_ok(doc, binding, {P_X: "spare"})
        leaf = new_doc["modules"]["group"]["modules"]["inst"]["modules"]["combine"]
        self.assertEqual(leaf["inputs"], ["spare", "y"])
        self.assertEqual(new_binding["path"], ["group"])

    def test_rebind_keeps_embedded_declarations_untouched(self):
        doc = {
            "version": 2,
            "variables": {"x": _var(), "spare": _var(), "out": _var()},
            "modules": {
                "inst": {
                    "variables": {"W": {"dtype": "float32", "shape": [2], "embedded": "W"}},
                    "modules": {"combine": {"op": "add", "inputs": ["W", "x"],
                                            "outputs": ["out"]}},
                },
            },
        }
        version = _version(inputs=[{"portId": P_X, "name": "X", "dtype": "float32",
                                    "shape": [2]}],
                           outputs=[{"portId": P_Z, "name": "Z", "dtype": "float32",
                                     "shape": [2]}])
        binding = _binding(doc, ports={P_X: "x", P_Z: "out"}, version=version)
        new_doc, new_binding = self.rebind_ok(doc, binding, {P_X: "spare"})
        node = new_doc["modules"]["inst"]
        self.assertEqual(node["variables"]["W"],
                         {"dtype": "float32", "shape": [2], "embedded": "W"})
        self.assertEqual(node["modules"]["combine"]["inputs"], ["W", "spare"])
        self.assertEqual(new_binding["ports"], {P_X: "spare", P_Z: "out"})

    def test_rejects_dtype_and_shape_mismatch(self):
        doc = _base_doc()
        binding = _binding(doc)
        self.rebind_fails(doc, binding, {P_X: "intvar"}, "dtype-mismatch")
        self.rebind_fails(doc, binding, {P_X: "wide"}, "shape-mismatch")

    def test_rejects_unknown_invisible_or_duplicate_targets(self):
        doc = _base_doc()
        binding = _binding(doc)
        self.rebind_fails(doc, binding, {P_X: "ghost"}, "binding-target")
        self.rebind_fails(doc, binding, {P_UNKNOWN: "x"}, "binding-invalid")
        self.rebind_fails(doc, binding, {}, "binding-invalid")
        self.rebind_fails(doc, binding, {P_X: "bad name"}, "binding-invalid")
        self.rebind_fails(doc, binding, {P_X: "y"}, "duplicate-variable")

    def test_rejects_output_still_read_after_rebind(self):
        doc = _base_doc()
        binding = _binding(doc)
        self.rebind_fails(doc, binding, {P_Z: "spare"}, "output-still-read")

    def test_rejects_output_target_with_an_external_writer(self):
        doc = _base_doc(reader=False, spare_writer=True)
        binding = _binding(doc)
        self.rebind_fails(doc, binding, {P_Z: "spare"}, "output-not-free")

    def test_rejects_capture_by_private_declaration_inside_instance(self):
        doc = {
            "version": 2,
            "variables": {"x": _var(), "spare": _var(), "out": _var()},
            "modules": {
                "inst": {
                    "variables": {},
                    "modules": {
                        "sub": {
                            "variables": {"spare": _var()},
                            "modules": {"combine": {"op": "add", "inputs": ["x", "x"],
                                                    "outputs": ["out"]}},
                        },
                    },
                },
            },
        }
        version = _version(inputs=[{"portId": P_X, "name": "X", "dtype": "float32",
                                    "shape": [2]}],
                           outputs=[{"portId": P_Z, "name": "Z", "dtype": "float32",
                                     "shape": [2]}])
        binding = _binding(doc, ports={P_X: "x", P_Z: "out"}, version=version)
        self.rebind_fails(doc, binding, {P_X: "spare"}, "binding-target")

    def test_rejects_embedded_target_variable(self):
        doc = {
            "version": 2,
            "variables": {"x": _var(), "z": _var(), "w": _var()},
            "modules": {
                "group": {
                    "variables": {"e": {"dtype": "float32", "shape": [2], "embedded": "E"}},
                    "modules": {
                        "use_e": {"op": "add", "inputs": ["e", "e"], "outputs": ["z"]},
                        "inst": {
                            "variables": {},
                            "modules": {"combine": {"op": "add", "inputs": ["x", "x"],
                                                    "outputs": ["w"]}},
                        },
                    },
                },
            },
        }
        version = _version(inputs=[{"portId": P_X, "name": "X", "dtype": "float32",
                                    "shape": [2]}],
                           outputs=[{"portId": P_Z, "name": "Z", "dtype": "float32",
                                     "shape": [2]}])
        binding = _binding(doc, path=("group",), ports={P_X: "x", P_Z: "w"},
                           version=version)
        self.rebind_fails(doc, binding, {P_X: "e"}, "embedded-invalid")

    def test_rejects_binding_whose_ports_do_not_match_real_uses(self):
        doc = _base_doc()
        binding = copy.deepcopy(_binding(doc))
        binding["ports"][P_Y] = "spare"
        self.rebind_fails(doc, binding, {P_X: "y"}, "binding-invalid")

    def test_rejects_stale_binding_snapshot(self):
        doc = _base_doc()
        binding = copy.deepcopy(_binding(doc))
        binding["snapshotDigest"] = "0" * 64
        self.rebind_fails(doc, binding, {P_X: "spare"}, "index-stale")

    def test_rebind_a_real_inserted_instance_snapshot(self):
        record, port_ids = _published_record()
        target = {
            "version": 2,
            "variables": {"a": _var(), "b": _var(), "out": _var(),
                          "spare": _var(), "keep": _var()},
            "modules": {},
        }
        bindings = {
            port_ids["x"]: {"name": "a"},
            port_ids["y"]: {"name": "b"},
            port_ids["z"]: {"name": "out", "create": False},
        }
        plan = sx.plan_insert(target, [], "inst", record, bindings,
                              module_name="Block")
        self.assertTrue(plan["ok"], plan["issues"])
        instance_doc = plan["doc"]
        binding = idx.make_binding(
            record, module_id=MID, module_name="Block", category="cat",
            path=[], name="inst", ports=plan["binding_ports"],
            doc=instance_doc, instance_id=INSTANCE,
        )
        self.assertValid(instance_doc, binding)
        new_doc, new_binding = self.rebind_ok(
            instance_doc, binding,
            {port_ids["x"]: "spare", port_ids["z"]: "keep"},
        )
        self.assertEqual(new_binding["ports"][port_ids["x"]], "spare")
        self.assertEqual(new_binding["ports"][port_ids["y"]], "b")
        self.assertEqual(new_binding["ports"][port_ids["z"]], "keep")
        leaf = new_doc["modules"]["inst"]["modules"]["combine"]
        self.assertEqual(leaf["inputs"], ["spare", "b"])
        self.assertEqual(leaf["outputs"], ["keep"])


if __name__ == "__main__":
    unittest.main()
