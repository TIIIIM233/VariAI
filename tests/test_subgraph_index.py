"""TDD tests for the model-adjacent subgraph binding index (Task 3)."""

from __future__ import annotations

import copy
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from vari_ai import subgraph_index as idx
from vari_ai import subgraph_ports as sp

MID = "mod_" + "a" * 12
P_IN = "p_" + "0" * 12
P_OUT = "p_" + "1" * 12


def _port(port_id, name, placeholder, uses, direction):
    return {"portId": port_id, "name": name, "placeholder": placeholder,
            "direction": direction, "dtype": "float32", "shape": None, "uses": uses}


def _version():
    """Version record with one input x and one output z (shape on the input only)."""
    return {
        "version": 1,
        "definitionDigest": "d" * 64,
        "semanticDigest": "e" * 64,
        "interface": {
            "inputs": [{"portId": P_IN, "name": "x", "placeholder": "in0",
                        "dtype": "float32", "shape": ["B", "N"],
                        "uses": ["modules.leaf.inputs[0]"]}],
            "outputs": [{"portId": P_OUT, "name": "z", "placeholder": "out0",
                         "dtype": "float32", "shape": None,
                         "uses": ["modules.leaf.outputs[0]"]}],
        },
    }


def _leaf(inputs, outputs, op="Fake"):
    return {"op": op, "inputs": list(inputs), "outputs": list(outputs)}


def _node(modules, variables=None):
    return {"variables": copy.deepcopy(variables or {}), "modules": modules}


def _doc(variables, modules):
    return {"version": 2, "variables": {name: {"dtype": "float32"} for name in variables},
            "modules": modules}


def _base_model():
    return _doc(["x", "z"], {"inst": _node({"leaf": _leaf(["x"], ["z"])})})


def _binding(doc, path, name, ports, *, instance_id=None, version_record=None):
    return idx.make_binding(
        version_record or _version(), module_id=MID, module_name="Block", category="cat",
        path=list(path), name=name, ports=ports, doc=doc, instance_id=instance_id,
    )


def _index_file(model_path):
    return idx.index_path(model_path)


def _write_json(path, payload):
    path.write_text(payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False),
                    encoding="utf-8")


class MakeBindingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.model = _base_model()
        self.model_text = json.dumps(self.model, ensure_ascii=False, indent=2)
        self.model_path = self.dir / "model.json"
        self.model_path.write_text(self.model_text, encoding="utf-8")

    def test_make_binding_and_roundtrip_and_model_move(self):
        version = _version()
        node = self.model["modules"]["inst"]
        binding = _binding(self.model, [], "inst", {P_OUT: "z", P_IN: "x"},
                           instance_id="inst_" + "b" * 12)
        self.assertEqual(set(binding), {"instanceId", "moduleId", "version", "definitionDigest",
                                        "snapshotDigest", "path", "name", "ports", "portOrder",
                                        "moduleName", "category"})
        self.assertEqual(binding["instanceId"], "inst_" + "b" * 12)
        self.assertEqual(binding["snapshotDigest"], sp.digest_json(node))
        self.assertEqual(binding["snapshotDigest"], idx.binding_digest(node))
        self.assertEqual(binding["portOrder"], [
            {"portId": P_IN, "direction": "input", "name": "x", "dtype": "float32", "shape": ["B", "N"]},
            {"portId": P_OUT, "direction": "output", "name": "z", "dtype": "float32", "shape": None},
        ])
        self.assertEqual(binding["ports"], {P_IN: "x", P_OUT: "z"})
        self.assertEqual(binding["path"], [])
        self.assertEqual((binding["moduleId"], binding["version"], binding["moduleName"],
                          binding["category"]), (MID, 1, "Block", "cat"))
        self.assertIs(idx.binding_for([binding], [], "inst"), binding)
        self.assertIsNone(idx.binding_for([binding], ["other"], "inst"))

        generated = _binding(self.model, [], "inst", {P_IN: "x", P_OUT: "z"})
        self.assertRegex(generated["instanceId"], r"^inst_[0-9a-f]{12}$")
        for bad_ports in ({P_IN: "x"}, {P_IN: "x", P_OUT: "z", "p_x": "q"}):
            with self.assertRaises(sp.SubgraphError):
                _binding(self.model, [], "inst", bad_ports)
        with self.assertRaises(sp.SubgraphError):
            _binding(self.model, [], "inst", {P_IN: "x", P_OUT: "z"}, instance_id="inst_bad")
        with self.assertRaises(sp.SubgraphError):
            _binding(self.model, [], "missing", {P_IN: "x", P_OUT: "z"})

        # Two bindings, written unsorted; write_index sorts by (path, name).
        model2 = _doc(["x", "z"], {
            "inst": _node({"leaf": _leaf(["x"], ["z"])}),
            "group": _node({"inner": _node({"leaf": _leaf(["x"], ["z"])})}),
        })
        text2 = json.dumps(model2, ensure_ascii=False, indent=2)
        path2 = self.dir / "model2.json"
        path2.write_text(text2, encoding="utf-8")
        first = _binding(model2, [], "inst", {P_IN: "x", P_OUT: "z"},
                         instance_id="inst_" + "1" * 12)
        second = _binding(model2, ["group"], "inner", {P_IN: "x", P_OUT: "z"},
                          instance_id="inst_" + "2" * 12)
        idx.write_index(path2, text2, [second, first])
        self.assertEqual(idx.read_index(path2, text2), {"bindings": [first, second], "warning": None})
        raw = _index_file(path2).read_text(encoding="utf-8")
        self.assertTrue(raw.endswith("\n"))
        payload = json.loads(raw)
        self.assertEqual(payload, {"version": 1, "modelDigest": sp.model_digest(text2),
                                   "bindings": [first, second]})
        self.assertFalse(_index_file(path2).with_name(_index_file(path2).name + ".tmp").exists())

        # The same model+index pair still works after moving/renaming both files.
        idx.write_index(self.model_path, self.model_text, [binding])
        moved = self.dir / "moved"
        moved.mkdir()
        moved_model = moved / "renamed.json"
        shutil.copyfile(self.model_path, moved_model)
        shutil.copyfile(_index_file(self.model_path), _index_file(moved_model))
        self.assertEqual(idx.read_index(moved_model, self.model_text),
                         {"bindings": [binding], "warning": None})

        # Moving only the model leaves the instance an ordinary subgraph.
        alone = self.dir / "alone"
        alone.mkdir()
        alone_model = alone / "model.json"
        shutil.copyfile(self.model_path, alone_model)
        self.assertEqual(idx.read_index(alone_model, self.model_text),
                         {"bindings": [], "warning": None})

        # A failed index replace leaves the old bytes and removes the temp file.
        before = _index_file(self.model_path).read_bytes()
        with mock.patch.object(idx.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                idx.write_index(self.model_path, self.model_text, [second, first])
        self.assertEqual(_index_file(self.model_path).read_bytes(), before)
        self.assertFalse(_index_file(self.model_path).with_name(
            _index_file(self.model_path).name + ".tmp").exists())

    def test_corrupt_or_mismatched_index_is_ignored_as_a_whole(self):
        model = _doc(["x", "z"], {
            "inst": _node({"leaf": _leaf(["x"], ["z"])}),
            "group": _node({"inner": _node({"leaf": _leaf(["x"], ["z"])})},
                           variables={"hidden": {"dtype": "float32"}}),
            "leafroot": _leaf(["x"], ["z"]),
        })
        model_text = json.dumps(model, ensure_ascii=False, indent=2)
        model_path = self.dir / "model.json"
        model_path.write_text(model_text, encoding="utf-8")
        first = _binding(model, [], "inst", {P_IN: "x", P_OUT: "z"},
                         instance_id="inst_" + "1" * 12)
        second = _binding(model, ["group"], "inner", {P_IN: "x", P_OUT: "z"},
                          instance_id="inst_" + "2" * 12)
        good = {"version": 1, "modelDigest": sp.model_digest(model_text),
                "bindings": [first, second]}
        index_path = _index_file(model_path)
        warning_path = index_path.name

        def mutate(change):
            payload = copy.deepcopy(good)
            change(payload)
            return payload

        def path_missing(p):
            p["bindings"][1]["path"] = ["missing"]

        def path_leaf(p):
            p["bindings"][1]["path"] = ["leafroot"]

        def instance_missing(p):
            p["bindings"][0]["name"] = "ghost"

        def instance_leaf(p):
            p["bindings"][0]["name"] = "leafroot"

        def snapshot(p):
            p["bindings"][1]["snapshotDigest"] = "0" * 64

        def port_order_set(p):
            p["bindings"][0]["portOrder"] = p["bindings"][0]["portOrder"][:1]

        def port_order_direction(p):
            p["bindings"][0]["portOrder"][0]["direction"] = "sideways"

        def port_order_order(p):
            p["bindings"][0]["portOrder"].reverse()

        def duplicate_var(p):
            p["bindings"][0]["ports"][P_OUT] = "x"

        def invisible_var(p):
            p["bindings"][0]["ports"][P_OUT] = "ghost"

        def private_var(p):
            p["bindings"][0]["ports"][P_OUT] = "hidden"

        def bad_instance_id(p):
            p["bindings"][1]["instanceId"] = "inst_bad"

        def duplicate_instance_id(p):
            p["bindings"][1]["instanceId"] = p["bindings"][0]["instanceId"]

        def duplicate_path_name(p):
            p["bindings"][1]["path"] = []
            p["bindings"][1]["name"] = "inst"
            p["bindings"][1]["snapshotDigest"] = sp.digest_json(model["modules"]["inst"])

        def duplicate_port_order(p):
            p["bindings"][0]["portOrder"][1]["portId"] = P_IN

        def missing_field(p):
            del p["bindings"][0]["portOrder"]

        def extra_field(p):
            p["bindings"][0]["extra"] = 1

        def bad_module_id(p):
            p["bindings"][0]["moduleId"] = "mod_bad"

        def bad_ports_type(p):
            p["bindings"][0]["ports"] = []

        def bad_binding_name(p):
            p["bindings"][0]["name"] = "not an identifier"

        cases = [
            ("version", mutate(lambda p: p.update(version=2))),
            ("unknown top field", mutate(lambda p: p.update(extra=1))),
            ("missing bindings", mutate(lambda p: p.pop("bindings"))),
            ("wrong modelDigest", mutate(lambda p: p.update(modelDigest="0" * 64))),
            ("path missing", mutate(path_missing)),
            ("path is leaf", mutate(path_leaf)),
            ("instance missing", mutate(instance_missing)),
            ("instance is leaf", mutate(instance_leaf)),
            ("snapshotDigest", mutate(snapshot)),
            ("portOrder key set", mutate(port_order_set)),
            ("portOrder direction", mutate(port_order_direction)),
            ("portOrder order", mutate(port_order_order)),
            ("duplicate port variable", mutate(duplicate_var)),
            ("invisible port variable", mutate(invisible_var)),
            ("nested private variable", mutate(private_var)),
            ("bad instanceId", mutate(bad_instance_id)),
            ("duplicate instanceId", mutate(duplicate_instance_id)),
            ("duplicate path/name", mutate(duplicate_path_name)),
            ("duplicate portOrder id", mutate(duplicate_port_order)),
            ("missing binding field", mutate(missing_field)),
            ("extra binding field", mutate(extra_field)),
            ("bad moduleId", mutate(bad_module_id)),
            ("ports not mapping", mutate(bad_ports_type)),
            ("bad binding name", mutate(bad_binding_name)),
            ("bad json", "{not json"),
        ]
        for label, payload in cases:
            with self.subTest(label=label):
                _write_json(index_path, payload)
                result = idx.read_index(model_path, model_text)
                self.assertEqual(result["bindings"], [], label)
                warning = result["warning"]
                self.assertIsNotNone(warning, label)
                self.assertEqual(warning["path"], warning_path)
                self.assertTrue(warning["code"].startswith("index-"), warning)
                self.assertTrue(warning["message"])

        # A model change invalidates the whole index, and a missing index is silent.
        _write_json(index_path, good)
        stale = idx.read_index(model_path, model_text + " ")
        self.assertEqual(stale["bindings"], [])
        self.assertIsNotNone(stale["warning"])
        index_path.unlink()
        self.assertEqual(idx.read_index(model_path, model_text),
                         {"bindings": [], "warning": None})
        # Unreadable index (a directory here) also yields a warning, never an error.
        index_path.mkdir()
        try:
            result = idx.read_index(model_path, model_text)
            self.assertEqual(result["bindings"], [])
            self.assertTrue(result["warning"]["code"].startswith("index-"))
        finally:
            index_path.rmdir()


class ReconcileTests(unittest.TestCase):
    def _old(self):
        return _doc(["x", "z"], {"inst": _node({"leaf": _leaf(["x"], ["z"])})})

    def test_reconcile_rename_updates_all_instances(self):
        old = _doc(["x", "z", "w", "keep"], {
            "left": _node({"leaf": _leaf(["x"], ["z"])}),
            "right": _node({"leaf": _leaf(["x"], ["w"])}),
            "sink": _leaf(["z", "w"], ["keep"]),
        })
        new = _doc(["x2", "z2", "w2", "keep"], {
            "left": _node({"leaf": _leaf(["x2"], ["z2"])}),
            "right": _node({"leaf": _leaf(["x2"], ["w2"])}),
            "sink": _leaf(["z2", "w2"], ["keep"]),
        })
        left = _binding(old, [], "left", {P_IN: "x", P_OUT: "z"},
                        instance_id="inst_" + "1" * 12)
        right = _binding(old, [], "right", {P_IN: "x", P_OUT: "w"},
                         instance_id="inst_" + "2" * 12)
        originals = copy.deepcopy([left, right])
        result = idx.reconcile_on_put(old, new, [left, right])
        self.assertEqual(result["issues"], [])
        self.assertEqual(len(result["bindings"]), 2)
        self.assertEqual([left, right], originals)
        by_id = {b["instanceId"]: b for b in result["bindings"]}
        for original, updates, node_name in (
            (left, {P_IN: "x2", P_OUT: "z2"}, "left"),
            (right, {P_IN: "x2", P_OUT: "w2"}, "right"),
        ):
            binding = by_id[original["instanceId"]]
            self.assertEqual(binding["ports"], updates)
            self.assertEqual(binding["snapshotDigest"], sp.digest_json(new["modules"][node_name]))
            for key in ("instanceId", "moduleId", "version", "definitionDigest", "path", "name",
                        "portOrder", "moduleName", "category"):
                self.assertEqual(binding[key], original[key])

    def test_reconcile_ignores_shadowed_and_accepts_output_and_input_renames(self):
        old = self._old()
        binding = _binding(old, [], "inst", {P_IN: "x", P_OUT: "z"},
                           instance_id="inst_" + "3" * 12)

        # Output-only rename: the input stays x and remains visible.
        out_new = _doc(["x", "z2"], {"inst": _node({"leaf": _leaf(["x"], ["z2"])})})
        out_result = idx.reconcile_on_put(old, out_new, [binding])
        self.assertEqual(out_result["issues"], [])
        out_binding = out_result["bindings"][0]
        self.assertEqual(out_binding["ports"], {P_IN: "x", P_OUT: "z2"})
        self.assertEqual(out_binding["snapshotDigest"], sp.digest_json(out_new["modules"]["inst"]))

        # Input-only rename: the output stays z and remains visible.
        in_new = _doc(["x2", "z"], {"inst": _node({"leaf": _leaf(["x2"], ["z"])})})
        in_result = idx.reconcile_on_put(old, in_new, [binding])
        self.assertEqual(in_result["issues"], [])
        in_binding = in_result["bindings"][0]
        self.assertEqual(in_binding["ports"], {P_IN: "x2", P_OUT: "z"})
        self.assertEqual(in_binding["snapshotDigest"], sp.digest_json(in_new["modules"]["inst"]))

        # A nested private declaration shadows x: only the real external use is renamed.
        shadow_old = _doc(["x", "z"], {"inst": _node({
            "shadow": _node({"a": _leaf(["x"], ["local"])},
                            variables={"x": {"dtype": "float32"}}),
            "real": _leaf(["x"], ["z"]),
        })})
        shadow_binding = _binding(shadow_old, [], "inst", {P_IN: "x", P_OUT: "z"},
                                  instance_id="inst_" + "4" * 12)
        shadow_new = _doc(["x2", "z2"], {"inst": _node({
            "shadow": _node({"a": _leaf(["x"], ["local"])},
                            variables={"x": {"dtype": "float32"}}),
            "real": _leaf(["x2"], ["z2"]),
        })})
        shadow_result = idx.reconcile_on_put(shadow_old, shadow_new, [shadow_binding])
        self.assertEqual(shadow_result["issues"], [])
        self.assertEqual(shadow_result["bindings"][0]["ports"], {P_IN: "x2", P_OUT: "z2"})
        self.assertEqual(shadow_result["bindings"][0]["snapshotDigest"],
                         sp.digest_json(shadow_new["modules"]["inst"]))
        self.assertEqual(shadow_new["modules"]["inst"]["modules"]["shadow"]["modules"]["a"]["inputs"],
                         ["x"])

    def test_reconcile_accepts_outer_private_rename_shadowed_by_root_name(self):
        # outer private x shadows root x; outer renames x->x2 while root keeps x.
        old = _doc(["x", "z"], {
            "rootleaf": _leaf([], ["x"]),
            "outer": _node({
                "src": _leaf([], ["x"]),
                "inner": _node({"leaf": _leaf(["x"], ["z"])}),
            }, variables={"x": {"dtype": "float32"}}),
        })
        binding = _binding(old, ["outer"], "inner", {P_IN: "x", P_OUT: "z"},
                           instance_id="inst_" + "9" * 12)
        new = _doc(["x", "z"], {
            "rootleaf": _leaf([], ["x"]),
            "outer": _node({
                "src": _leaf([], ["x2"]),
                "inner": _node({"leaf": _leaf(["x2"], ["z"])}),
            }, variables={"x2": {"dtype": "float32"}}),
        })
        original = copy.deepcopy(binding)
        result = idx.reconcile_on_put(old, new, [binding])
        self.assertEqual(result["issues"], [])
        updated = result["bindings"][0]
        self.assertEqual(updated["ports"], {P_IN: "x2", P_OUT: "z"})
        self.assertEqual(updated["snapshotDigest"],
                         sp.digest_json(new["modules"]["outer"]["modules"]["inner"]))
        self.assertEqual(binding, original)
        self.assertEqual(set(new["variables"]), {"x", "z"})
        self.assertEqual(set(new["modules"]["outer"]["variables"]), {"x2"})
        model_text = json.dumps(new, ensure_ascii=False, indent=2)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        model_path = Path(tmp.name) / "model.json"
        model_path.write_text(model_text, encoding="utf-8")
        idx.write_index(model_path, model_text, [updated])
        self.assertEqual(idx.read_index(model_path, model_text),
                         {"bindings": [updated], "warning": None})

    def test_reconcile_requires_same_scope_true_rename(self):
        def locked(old, new, path, name, ports, instance_id):
            binding = _binding(old, path, name, ports, instance_id=instance_id)
            result = idx.reconcile_on_put(old, new, [binding])
            self.assertEqual([i["code"] for i in result["issues"]], ["binding-locked"], new)
            self.assertEqual(result["bindings"][0]["ports"], binding["ports"])

        # Bind to a higher ancestor: outer private x disappears; inner x now resolves
        # to root x while the output z is renamed to z2 (rewrite would otherwise match).
        old_anc = _doc(["x", "z"], {
            "rootleaf": _leaf([], ["x"]),
            "outer": _node({
                "src": _leaf([], ["x"]),
                "inner": _node({"leaf": _leaf(["x"], ["z"])}),
            }, variables={"x": {"dtype": "float32"}}),
        })
        new_anc = _doc(["x", "z2"], {
            "rootleaf": _leaf([], ["x"]),
            "outer": _node({"inner": _node({"leaf": _leaf(["x"], ["z2"])})}, variables={}),
        })
        locked(old_anc, new_anc, ["outer"], "inner", {P_IN: "x", P_OUT: "z"},
               "inst_" + "a" * 12)

        # Rewire to a variable that already exists at the same scope (not a rename).
        old_same = _doc(["x", "q", "z"], {"inst": _node({"leaf": _leaf(["x"], ["z"])})})
        new_same = _doc(["x", "q", "z"], {"inst": _node({"leaf": _leaf(["q"], ["z"])})})
        locked(old_same, new_same, [], "inst", {P_IN: "x", P_OUT: "z"},
               "inst_" + "b" * 12)

        # Rewire to a new name while the old declaration still remains at the scope.
        old_keep = _doc(["x", "z"], {"inst": _node({"leaf": _leaf(["x"], ["z"])})})
        new_keep = _doc(["x", "q", "z"], {"inst": _node({"leaf": _leaf(["q"], ["z"])})})
        locked(old_keep, new_keep, [], "inst", {P_IN: "x", P_OUT: "z"},
               "inst_" + "c" * 12)

        # Private wiring inside the instance changed together with a legal x->x2.
        old_priv = _doc(["x", "z"], {"outer": _node({
            "inner": _node({"leaf": _leaf(["x", "inner__tmp"], ["z"])},
                           variables={"inner__tmp": {"dtype": "float32"}}),
        }, variables={"x": {"dtype": "float32"}})})
        new_priv = _doc(["x", "z"], {"outer": _node({
            "inner": _node({"leaf": _leaf(["x2", "inner__other"], ["z"])},
                           variables={"inner__other": {"dtype": "float32"}}),
        }, variables={"x2": {"dtype": "float32"}})})
        locked(old_priv, new_priv, ["outer"], "inner", {P_IN: "x", P_OUT: "z"},
               "inst_" + "d" * 12)

    def test_reconcile_rename_updates_all_instances_locked_cases(self):
        old = self._old()
        binding = _binding(old, [], "inst", {P_IN: "x", P_OUT: "z"},
                           instance_id="inst_" + "5" * 12)

        def changed(new):
            result = idx.reconcile_on_put(old, new, [binding])
            self.assertEqual([i["code"] for i in result["issues"]], ["binding-locked"], new)
            return result

        # Instance leaf rewired while the old variable is still visible in the parent.
        changed(_doc(["x", "z", "q"], {"inst": _node({"leaf": _leaf(["q"], ["z"])})}))
        # Only one of two use positions of the port variable was renamed.
        partial_old = _doc(["x", "z"], {"inst": _node({"leaf": _leaf(["x", "x"], ["z"])})})
        partial_binding = _binding(partial_old, [], "inst", {P_IN: "x", P_OUT: "z"},
                                   instance_id="inst_" + "8" * 12)
        partial_new = _doc(["x2", "z"], {"inst": _node({"leaf": _leaf(["x2", "x"], ["z"])})})
        partial_result = idx.reconcile_on_put(partial_old, partial_new, [partial_binding])
        self.assertEqual([i["code"] for i in partial_result["issues"]], ["binding-locked"])
        # Output rewired to another visible variable while z stays visible.
        changed(_doc(["x", "z", "w"], {"inst": _node({"leaf": _leaf(["x"], ["w"])})}))
        # A structural change (leaf op changed) is not an outer rename.
        changed(_doc(["x", "z"], {"inst": _node({"leaf": _leaf(["x"], ["z"], op="Other")})}))
        # Both port variables rename to the same name -> duplicate variables are refused.
        changed(_doc(["q"], {"inst": _node({"leaf": _leaf(["q"], ["q"])})}))

        # Private declaration renamed inside the instance is a content change.
        private_old = _doc(["x", "z"], {"inst": _node({
            "leaf": _leaf(["x", "inst__tmp"], ["z"])},
            variables={"inst__tmp": {"dtype": "float32"}})})
        private_binding = _binding(private_old, [], "inst", {P_IN: "x", P_OUT: "z"},
                                   instance_id="inst_" + "6" * 12)
        private_new = _doc(["x", "z"], {"inst": _node({
            "leaf": _leaf(["x", "inst__other"], ["z"])},
            variables={"inst__other": {"dtype": "float32"}})})
        result = idx.reconcile_on_put(private_old, private_new, [private_binding])
        self.assertEqual([i["code"] for i in result["issues"]], ["binding-locked"])

        # Shrinking the instance subtree is a content change.
        shrink_old = _doc(["x", "z"], {"inst": _node({
            "a": _leaf(["x"], ["mid"]), "b": _leaf(["mid"], ["z"])},
            variables={"mid": {"dtype": "float32"}})})
        shrink_binding = _binding(shrink_old, [], "inst", {P_IN: "x", P_OUT: "z"},
                                  instance_id="inst_" + "7" * 12)
        shrink_new = _doc(["x", "z"], {"inst": _node({"leaf": _leaf(["x"], ["z"])})})
        result = idx.reconcile_on_put(shrink_old, shrink_new, [shrink_binding])
        self.assertEqual([i["code"] for i in result["issues"]], ["binding-locked"])

    def test_reconcile_drops_moved_or_deleted_instances_including_nested(self):
        old = _doc(["x", "z"], {
            "outer": _node({"inner": _node({"leaf": _leaf(["x"], ["z"])})}),
            "other": _node({"leaf": _leaf(["x"], ["z"])}),
        })
        outer = _binding(old, [], "outer", {P_IN: "x", P_OUT: "z"},
                         instance_id="inst_" + "1" * 12)
        inner = _binding(old, ["outer"], "inner", {P_IN: "x", P_OUT: "z"},
                         instance_id="inst_" + "2" * 12)
        other = _binding(old, [], "other", {P_IN: "x", P_OUT: "z"},
                         instance_id="inst_" + "3" * 12)

        deleted = _doc(["x", "z"], {"other": copy.deepcopy(old["modules"]["other"])})
        result = idx.reconcile_on_put(old, deleted, [outer, inner, other])
        self.assertEqual(result["issues"], [])
        self.assertEqual([b["instanceId"] for b in result["bindings"]], [other["instanceId"]])
        self.assertEqual(result["bindings"][0]["snapshotDigest"], other["snapshotDigest"])

        moved = _doc(["x", "z"], {"outer_moved": copy.deepcopy(old["modules"]["outer"]),
                                  "other": copy.deepcopy(old["modules"]["other"])})
        result = idx.reconcile_on_put(old, moved, [outer, inner, other])
        self.assertEqual(result["issues"], [])
        self.assertEqual([b["instanceId"] for b in result["bindings"]], [other["instanceId"]])


class CloneBindingsTests(unittest.TestCase):
    def test_clone_bindings_under_rebases_and_renames_port_vars(self):
        old = _doc(["x", "z", "w"], {
            "blk": _node({
                "inner": _node({"leaf": _leaf(["x"], ["z"])}),
                "sub": _node({"deep": _node({"leaf": _leaf(["x"], ["w"])})}),
            }),
            "other": _node({"leaf": _leaf(["x"], ["z"])}),
        })
        outer = _binding(old, [], "blk", {P_IN: "x", P_OUT: "z"},
                         instance_id="inst_" + "1" * 12)
        inner = _binding(old, ["blk"], "inner", {P_IN: "x", P_OUT: "z"},
                         instance_id="inst_" + "2" * 12)
        deep = _binding(old, ["blk", "sub"], "deep", {P_IN: "x", P_OUT: "w"},
                        instance_id="inst_" + "3" * 12)
        sibling = _binding(old, [], "other", {P_IN: "x", P_OUT: "z"},
                           instance_id="inst_" + "4" * 12)
        bindings = [outer, inner, deep, sibling]
        originals = copy.deepcopy(bindings)

        new = _doc(["x", "z", "w", "copy__z", "copy__w"], {
            "blk": copy.deepcopy(old["modules"]["blk"]),
            "blk_copy": _node({
                "inner": _node({"leaf": _leaf(["x"], ["copy__z"])}),
                "sub": _node({"deep": _node({"leaf": _leaf(["x"], ["copy__w"])})}),
            }),
            "other": copy.deepcopy(old["modules"]["other"]),
        })
        rename_ports = {"z": "copy__z", "w": "copy__w"}
        before_new = copy.deepcopy(new)
        cloned = idx.clone_bindings_under(bindings, new, ["blk"], ["blk_copy"],
                                          rename_ports=rename_ports)
        self.assertEqual(bindings, originals)
        self.assertEqual(new, before_new)
        self.assertEqual(rename_ports, {"z": "copy__z", "w": "copy__w"})
        self.assertEqual([b["name"] for b in cloned], ["inner", "deep"])
        self.assertEqual([b["path"] for b in cloned], [["blk_copy"], ["blk_copy", "sub"]])
        original_ids = {b["instanceId"] for b in bindings}
        for binding, name, path in zip(cloned, ["inner", "deep"],
                                       [["blk_copy"], ["blk_copy", "sub"]]):
            self.assertNotIn(binding["instanceId"], original_ids)
            self.assertRegex(binding["instanceId"], r"^inst_[0-9a-f]{12}$")
            node = new["modules"]["blk_copy"]
            for segment in path[1:]:
                node = node["modules"][segment]
            node = node["modules"][name]
            self.assertEqual(binding["snapshotDigest"], sp.digest_json(node))
            self.assertEqual(binding["ports"][P_IN], "x")
            self.assertEqual(binding["ports"][P_OUT],
                             "copy__z" if name == "inner" else "copy__w")
        self.assertEqual(len({b["instanceId"] for b in cloned}), 2)
        expected_inner = _binding(new, ["blk_copy"], "inner",
                                  {P_IN: "x", P_OUT: "copy__z"})
        for key in ("moduleId", "version", "definitionDigest", "path", "name", "ports",
                    "portOrder", "moduleName", "category", "snapshotDigest"):
            self.assertEqual(cloned[0][key], expected_inner[key], key)

        # The cloned bindings are valid for the new document.
        model_text = json.dumps(new, ensure_ascii=False, indent=2)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        model_path = Path(tmp.name) / "model.json"
        model_path.write_text(model_text, encoding="utf-8")
        idx.write_index(model_path, model_text, cloned)
        self.assertEqual(idx.read_index(model_path, model_text),
                         {"bindings": cloned, "warning": None})

        # No bindings under the prefix -> nothing cloned; a missing target fails loudly.
        self.assertEqual(idx.clone_bindings_under(bindings, new, ["missing"], ["x"]), [])
        with self.assertRaises(sp.SubgraphError) as ctx:
            idx.clone_bindings_under(bindings, old, ["blk"], ["missing_prefix"])
        self.assertEqual(ctx.exception.issues[0]["code"], "snapshot-missing")


if __name__ == "__main__":
    unittest.main()
