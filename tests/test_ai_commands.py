"""Isolated synthetic tests for the in-memory live edit engine (task-162).

Only synthetic temp models and a synthetic temp library are used; no real
window, process, server, socket or example model is touched.  Every test uses
its own TemporaryDirectory (also the process-level LOCALAPPDATA / library
isolation is provided by the caller).
"""

from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from vari_ai import subgraph_expand as sx  # noqa: E402
from vari_ai import subgraph_ports as sp  # noqa: E402
from vari_ai import subgraph_store as store  # noqa: E402
from vari_ai import subgraph_index as sidx  # noqa: E402
from vari_ai.app import subgraph_service  # noqa: E402
from vari_ai.app.server import AppState  # noqa: E402
from desktop import ai_commands  # noqa: E402
from desktop.ai_commands import LiveCommands  # noqa: E402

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


def _definition(model, *, seed, previous=None, port_map=None):
    built = sp.build_snapshot(model, [], "block")
    cands = built["candidates"]
    args = {}
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        default = [c["key"] for c in cands if c["direction"] == direction]
        args[list_key] = [{"key": key, "name": key} for key in default]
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
        "port_origins": iface["port_origins"],
        "semantic": sp.semantic_digest(definition, iface["port_origins"]),
        "definitionDigest": sp.definition_digest(definition),
    }


def _ids(interface):
    return {p["name"]: p["portId"] for k in ("inputs", "outputs") for p in interface[k]}


def seed_library(root):
    d1 = _definition(M1, seed="seed-v1")
    r1 = store.publish_version(
        root, module_id=MOD, expected_latest=0,
        expected_digest=d1["definitionDigest"], expected_semantic=d1["semantic"],
        build=lambda lib: {"moduleName": "Block", "category": "cat",
                           "definition": copy.deepcopy(d1["definition"]),
                           "semanticDigest": d1["semantic"]})
    old = _ids(d1["interface"])
    d2 = _definition(M2, seed="seed-v2", previous=d1["interface"],
                     port_map={"x": old["x"], "a": old["a"], "y": old["y"], "z": old["z"]})
    r2 = store.publish_version(
        root, module_id=MOD, expected_latest=1,
        expected_digest=d2["definitionDigest"], expected_semantic=d2["semantic"],
        build=lambda lib: {"moduleName": "Block", "category": "cat",
                           "definition": copy.deepcopy(d2["definition"]),
                           "semanticDigest": d2["semantic"]})
    return MOD, r1["version"], r2["version"], (d1, d2)


TARGET = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32"}, "a": {"dtype": "float32"},
        "gain": {"dtype": "float32"},
    },
    "modules": {},
}

CHAIN = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32"}, "w": {"dtype": "float32"},
        "mid": {"dtype": "float32"}, "y": {"dtype": "float32"},
        "tail": {"dtype": "float32"},
    },
    "modules": {
        "first": {"op": "mul", "inputs": ["x", "w"], "outputs": ["mid"]},
        "second": {"op": "add", "inputs": ["mid", "w"], "outputs": ["y"]},
        "after": {"op": "add", "inputs": ["y", "x"], "outputs": ["tail"]},
    },
}

OUTER = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32"}, "a": {"dtype": "float32"},
        "gain": {"dtype": "float32"},
    },
    "modules": {"outer": {"variables": {}, "modules": {
        "sib": {"variables": {}, "modules": {}},
    }}},
}

WRAP = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32"}, "a": {"dtype": "float32"},
        "gain": {"dtype": "float32"},
    },
    "modules": {"wrap": {"variables": {}, "modules": {}}},
}


class LiveCommandsCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="variai-ai-commands-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.lib = self.root / "library"
        self.lib.mkdir()
        self.mid, self.v1, self.v2, self.defs = seed_library(self.lib)
        self.model_path = self.root / "model.json"
        self._write_doc(TARGET)
        self.state = AppState(self.model_path, library_dir=self.lib)
        self.engine = LiveCommands(self.state)

    # -- helpers -----------------------------------------------------------

    def _write_doc(self, doc):
        self.model_path.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        return self.model_path

    def _fresh(self, doc=None):
        if doc is not None:
            self._write_doc(doc)
        state = AppState(self.model_path, library_dir=self.lib)
        return state, LiveCommands(state)

    def _files(self):
        return {str(p.relative_to(self.root)): p.read_bytes()
                for p in sorted(self.root.rglob("*")) if p.is_file()}

    def _snap(self, state):
        return {
            "text": state.text,
            "doc": copy.deepcopy(state.payload()["doc"]),
            "bindings": copy.deepcopy(state.bindings),
            "shapes": copy.deepcopy(state.shapes),
            "scope_shapes": copy.deepcopy(state.scope_shapes),
        }

    def _assert_unchanged(self, state, snap, label):
        self.assertEqual(state.text, snap["text"], label + ": text changed")
        self.assertEqual(state.payload()["doc"], snap["doc"], label + ": doc changed")
        self.assertEqual(state.bindings, snap["bindings"], label + ": bindings changed")
        self.assertEqual(state.shapes, snap["shapes"], label + ": shapes changed")
        self.assertEqual(state.scope_shapes, snap["scope_shapes"], label + ": scope_shapes changed")

    def _preview(self, engine, body, epoch=0):
        result = engine.prepare("insert.preview", body, epoch)
        self.assertIs(result.get("ok"), True, result)
        return result

    def _bindings_for(self, ports, *, inputs=None, outputs=None):
        inputs = inputs or {"x": "x", "a": "a"}
        outputs = outputs or {"y": "y", "z": "z"}
        result = {}
        for port in ports:
            if port.get("direction") == sp.INPUT:
                result[port["portId"]] = {"name": inputs.get(port["name"], port["name"])}
            else:
                result[port["portId"]] = {"name": outputs.get(port["name"], port["name"] + "_out"),
                                          "create": True}
        return result

    def _apply_args(self, engine, *, path=None, name="inst", version=1, outputs=None,
                    inputs=None, layout=None):
        body = {"path": list(path or []), "moduleId": self.mid, "version": version,
                "name": name, "bindings": {}}
        first = self._preview(engine, body)
        body["bindings"] = self._bindings_for(first["preview"]["ports"],
                                              inputs=inputs, outputs=outputs)
        second = self._preview(engine, body)
        self.assertIs(second["preview"].get("canApply"), True, second)
        args = dict(body)
        args["expected"] = second["preview"]["token"]
        if layout is not None:
            args["layout"] = layout
        return second, args

    def _make_bound(self, doc=None, *, path=None, name="inst"):
        state, engine = self._fresh(doc)
        _, args = self._apply_args(engine, path=path, name=name)
        prepared = engine.prepare("insert.apply", args, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        return state, engine, committed

    def _insert_bound(self, engine, name, *, path=None, outputs=None, inputs=None):
        _, args = self._apply_args(engine, path=path, name=name, outputs=outputs,
                                   inputs=inputs)
        prepared = engine.prepare("insert.apply", args, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        return committed

    @staticmethod
    def _address(binding):
        return list(binding["path"]), binding["name"]

    @staticmethod
    def _without_address(binding):
        return {key: copy.deepcopy(value) for key, value in binding.items()
                if key not in ("path", "name")}

    # -- binding helpers for instance-level live operations -----------------

    @staticmethod
    def _binding(bindings, *, path, name):
        for item in bindings:
            if item.get("path") == list(path) and item.get("name") == name:
                return item
        raise AssertionError("missing binding " + repr((list(path), name)))

    @staticmethod
    def _port(binding, direction, name):
        for item in binding["portOrder"]:
            if item["direction"] == direction and item["name"] == name:
                return item["portId"]
        raise AssertionError("missing " + direction + " port " + repr(name))

    @staticmethod
    def _locate_bound_node(doc, binding):
        node = doc
        for segment in binding["path"]:
            node = node["modules"][segment]
        return node["modules"][binding["name"]]

    @staticmethod
    def _leaf_names(node):
        names = set()

        def walk(scope):
            for module in scope.get("modules", {}).values():
                if not isinstance(module, dict):
                    continue
                if "op" in module:
                    names.update(x for x in module.get("inputs", ())
                                 if isinstance(x, str))
                    names.update(x for x in module.get("outputs", ())
                                 if isinstance(x, str))
                else:
                    walk(module)

        walk(node)
        return names

    def _assert_binding_valid(self, binding, doc):
        node = self._locate_bound_node(doc, binding)
        self.assertEqual(binding["snapshotDigest"], sidx.binding_digest(node))
        checked = sidx._validate_binding(binding, doc, "bindings[0]")
        self.assertEqual(checked["instanceId"], binding["instanceId"])
        self.assertEqual(checked["ports"], binding["ports"])
        return checked

    def _nested_bound_state(self):
        """A real inserted instance wrapped in a second, outer binding root."""
        state0, _engine0, _committed0 = self._make_bound(name="inst")
        inner_node = copy.deepcopy(state0.payload()["doc"]["modules"]["inst"])
        wrapped = {
            "version": 2,
            "variables": copy.deepcopy(state0.payload()["doc"]["variables"]),
            "modules": {"outer": {"variables": {}, "modules": {
                "inst": inner_node,
            }}},
        }
        self._write_doc(wrapped)
        state = AppState(self.model_path, library_dir=self.lib)
        doc = state.payload()["doc"]
        version1 = self.defs[0]
        record = {"version": 1,
                  "definitionDigest": version1["definitionDigest"],
                  "interface": version1["interface"]}
        ports = copy.deepcopy(state0.bindings[0]["ports"])
        outer_binding = sidx.make_binding(
            record, module_id=self.mid, module_name="Block", category="cat",
            path=[], name="outer", ports=ports, doc=doc)
        inner_binding = sidx.make_binding(
            record, module_id=self.mid, module_name="Block", category="cat",
            path=["outer"], name="inst", ports=ports, doc=doc)
        sidx.write_index(self.model_path, state.text, [outer_binding, inner_binding])
        state = AppState(self.model_path, library_dir=self.lib)
        self.assertEqual(len(state.bindings), 2)
        return state, LiveCommands(state)

    def _capturing_bound_state(self):
        """A real binding record whose instance node captures outer variables."""
        state0, _engine0, _committed0 = self._make_bound(name="inst")
        binding = copy.deepcopy(state0.bindings[0])
        node = {"variables": {}, "modules": {
            "add1": _leaf("add", ["x", "a"], "gain")}}
        outputs = [item for item in binding["portOrder"]
                   if item["direction"] == sp.OUTPUT]
        binding["ports"] = {}
        for item in binding["portOrder"]:
            if item["direction"] == sp.INPUT:
                binding["ports"][item["portId"]] = item["name"]
        binding["ports"][outputs[0]["portId"]] = "gain"
        binding["ports"][outputs[1]["portId"]] = "extra"
        binding["snapshotDigest"] = sidx.binding_digest(node)
        doc = {
            "version": 2,
            "variables": {name: {"dtype": "float32"}
                          for name in ("x", "a", "gain", "extra")},
            "modules": {"inst": node,
                        "pump": {"op": "mul", "inputs": ["a", "a"],
                                 "outputs": ["x"]}},
        }
        self._write_doc(doc)
        state = AppState(self.model_path, library_dir=self.lib)
        sidx.write_index(self.model_path, state.text, [binding])
        state = AppState(self.model_path, library_dir=self.lib)
        self.assertEqual(len(state.bindings), 1)
        return state, LiveCommands(state)

    def _grouped_bound_state(self):
        """A bound instance in G, whose output variable p is genuinely private."""
        state, engine = self._fresh(TARGET)
        self._insert_bound(engine, "inst", outputs={"y": "p", "z": "z"})
        prepared = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "module", "name": "pump",
             "value": _leaf("mul", ["a", "p"], "gain")},
            {"op": "group", "name": "G", "members": ["pump", "inst"], "private": ["p"]}]}, 0)
        self.assertTrue(prepared["ok"], prepared)
        self.assertTrue(engine.commit(prepared["prepareId"])["ok"])
        self.assertNotIn("p", json.loads(state.text)["variables"])
        self.assertIn("p", json.loads(state.text)["modules"]["G"]["variables"])
        self.assertEqual(self._address(state.bindings[0]), (["G"], "inst"))
        return state, engine

    # -- basic edit prepare/commit ----------------------------------------

    def test_edit_prepare_is_shadow_only_and_commit_adopts_in_memory(self):
        before_files = self._files()
        snap = self._snap(self.state)
        plan = [
            {"op": "describe", "kind": "variable", "name": "x", "description": "输入 x"},
            {"op": "put", "kind": "variable", "name": "fresh",
             "value": {"dtype": "float32", "shape": ["B"]}},
            {"op": "solve", "value": True},
        ]
        result = self.engine.prepare("edit", {"plan": plan}, 0)
        self.assertIs(result.get("ok"), True, result)
        self.assertIsInstance(result.get("prepareId"), str)
        self.assertTrue(result["prepareId"])
        self.assertEqual(result.get("layout"), {})
        payload = result["payload"]
        self.assertIs(payload.get("ok"), True)
        self.assertEqual(set(payload) - {"applied"}, {"ok", "doc", "shapes", "scope_shapes", "errors", "subgraphs"})
        self.assertIs(payload["doc"]["solve"], True)
        self.assertEqual(payload["doc"]["variables"]["x"]["description"], "输入 x")
        self.assertIn("fresh", payload["doc"]["variables"])
        self.assertEqual(payload["subgraphs"]["bindings"], [])
        self.assertEqual([item["op"] for item in payload["applied"]], ["describe", "put", "solve"])
        self.assertEqual(payload["applied"][0]["kind"], "variable")
        self.assertEqual(payload["applied"][1]["kind"], "variable")
        self.assertEqual(payload["applied"][1]["name"], "fresh")
        self.assertEqual(payload["applied"][1]["created"], True)
        # Nothing is adopted or written during prepare.
        self._assert_unchanged(self.state, snap, "after edit prepare")
        self.assertEqual(self._files(), before_files, "prepare must not write any file")

        committed = self.engine.commit(result["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertNotIn("handle", committed)
        self.assertEqual(committed["payload"], payload)
        self.assertEqual(self.state.payload()["doc"], payload["doc"])
        self.assertEqual(self.state.payload()["shapes"], payload["shapes"])
        self.assertIs(self.state.payload()["doc"]["solve"], True)
        self.assertIn("fresh", self.state.payload()["doc"]["variables"])
        # Model/sidecars/library are untouched; the live edit is memory-only.
        self.assertEqual(self._files(), before_files, "commit must not write any file")
        self.assertFalse((self.root / "model.json.subgraphs.json").exists())
        self.assertFalse((self.root / "model.json.layout.json").exists())

    def test_edit_commit_is_idempotent_for_replay_but_never_double_applies(self):
        plan = [{"op": "put", "kind": "variable", "name": "one",
                 "value": {"dtype": "float32"}}]
        prepared = self.engine.prepare("edit", {"plan": plan}, 0)
        first = self.engine.commit(prepared["prepareId"])
        self.assertIs(first.get("ok"), True, first)
        after_first = self.state.text
        second = self.engine.commit(prepared["prepareId"])
        self.assertEqual(second, first, "same prepareId replay returns the cached commit result")
        self.assertEqual(self.state.text, after_first, "replay must not adopt again")

        plan2 = [{"op": "put", "kind": "variable", "name": "two",
                  "value": {"dtype": "float32"}}]
        prepared2 = self.engine.prepare("edit", {"plan": plan2}, 0)
        self.assertNotEqual(prepared2["prepareId"], prepared["prepareId"])
        # A newer prepare does not destroy the cached replay of the last commit.
        self.assertEqual(self.engine.commit(prepared["prepareId"]), first)
        committed2 = self.engine.commit(prepared2["prepareId"])
        self.assertIs(committed2.get("ok"), True, committed2)
        self.assertIn("two", self.state.payload()["doc"]["variables"])
        # After another commit replaces the cache, the old prepareId is stale.
        old = self.engine.commit(prepared["prepareId"])
        self.assertIs(old.get("ok"), False)
        self.assertEqual(old["status"], "stale")
        self.assertIn("one", self.state.payload()["doc"]["variables"])
        self.assertIn("two", self.state.payload()["doc"]["variables"])

    def test_edit_rejects_old_delete_bad_and_noop_plans_atomically(self):
        snap = self._snap(self.state)
        cases = [
            ("old delete", {"plan": [{"op": "delete", "kind": "variable", "name": "gain"}]},
             "delete-disabled", "delete_selection"),
            ("unknown op", {"plan": [{"op": "frobnicate"}]}, "unknown-op", "frobnicate"),
            ("empty plan no layout", {"plan": []}, "noop", "没有"),
            ("noop describe", {"plan": [{"op": "describe", "kind": "variable", "name": "x",
                                          "description": None}]},
             "noop", "没有"),
            ("missing plan and layout", {}, "missing", "plan"),
            ("unknown args field", {"plan": [{"op": "solve", "value": True}],
                                     "path": str(self.model_path)}, "unknown-field", "path"),
            ("plan not array", {"plan": {"op": "solve", "value": True}}, "type", "plan"),
            ("plan null", {"plan": None}, "type", "plan"),
            ("layout only empty", {"layout": {}}, "noop", "没有"),
            ("bad step", {"plan": [{"op": "delete_selection", "items": [
                {"kind": "variable", "name": "ghost"}]}]}, "plan", "ghost"),
        ]
        for label, args, code_word, text_word in cases:
            with self.subTest(case=label):
                result = self.engine.prepare("edit", args, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result.get("status"), "rejected", (label, result))
                self.assertTrue(result.get("errors"), label)
                blob = json.dumps(result, ensure_ascii=False)
                self.assertIn(code_word, blob, (label, blob[:400]))
                self.assertIn(text_word, blob, (label, blob[:400]))
                self._assert_unchanged(self.state, snap, label)
                self.assertIsNone(self.engine._candidate)
                self.assertIs(self.engine.commit("anything-" + label).get("ok"), False)
        # Argument shape errors never crashed and never created a candidate.
        not_dict = self.engine.prepare("edit", [], 0)
        self.assertIs(not_dict.get("ok"), False)
        self.assertEqual(not_dict["status"], "rejected")
        bad_epoch = self.engine.prepare("edit", {"plan": [{"op": "solve", "value": True}]}, "0")
        self.assertIs(bad_epoch.get("ok"), False)
        self.assertEqual(bad_epoch["status"], "rejected")
        unknown_op = self.engine.prepare("snapshot", {}, 0)
        self.assertIs(unknown_op.get("ok"), False)
        self.assertEqual(unknown_op["status"], "rejected")

    def test_new_prepare_replaces_candidate_and_discard_only_drops_candidate(self):
        p1 = self.engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "one", "value": {"dtype": "float32"}}]}, 0)
        p2 = self.engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "two", "value": {"dtype": "float32"}}]}, 0)
        old = self.engine.commit(p1["prepareId"])
        self.assertIs(old.get("ok"), False)
        self.assertEqual(old["status"], "stale")
        self.assertEqual(self.engine.commit(p2["prepareId"]).get("ok"), True)

        p3 = self.engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "three", "value": {"dtype": "float32"}}]}, 0)
        self.assertIsNone(self.engine.discard())
        gone = self.engine.commit(p3["prepareId"])
        self.assertIs(gone.get("ok"), False)
        self.assertEqual(gone["status"], "stale")
        self.assertNotIn("three", self.state.payload()["doc"]["variables"])
        # A failed new prepare also leaves no usable old candidate.
        p4 = self.engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "four", "value": {"dtype": "float32"}}]}, 0)
        bad = self.engine.prepare("edit", {"plan": [{"op": "delete", "kind": "variable", "name": "gain"}]}, 0)
        self.assertIs(bad.get("ok"), False)
        self.assertEqual(self.engine.commit(p4["prepareId"])["status"], "stale")

    # -- layout ------------------------------------------------------------

    def test_layout_patch_is_echoed_validated_and_not_stored(self):
        snap = self._snap(self.state)
        layout = {
            "positions": {"module:root:x": {"x": 10, "y": -2.5}, "gone": None},
            "edgeStyles": {"edge:a:0:1": {"mode": "curve", "points": [{"x": 1, "y": 2}]},
                           "gone": None},
        }
        result = self.engine.prepare("edit", {"layout": layout}, 0)
        self.assertIs(result.get("ok"), True, result)
        self.assertEqual(result["layout"], layout)
        self.assertEqual(result["payload"]["doc"], snap["doc"])
        self.assertEqual(result["payload"]["applied"], [])
        self._assert_unchanged(self.state, snap, "layout-only prepare")
        committed = self.engine.commit(result["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertEqual(committed["payload"]["doc"], snap["doc"])
        self.assertNotIn("layout", self.state.payload())
        self.assertNotIn("layout", committed["payload"])

        # plan + layout: layout is echoed, not part of the document.
        result2 = self.engine.prepare("edit", {
            "plan": [{"op": "put", "kind": "variable", "name": "k",
                      "value": {"dtype": "float32"}}],
            "layout": {"positions": {"new": {"x": 1, "y": 1}}}}, 0)
        self.assertIs(result2.get("ok"), True, result2)
        self.assertEqual(result2["layout"], {"positions": {"new": {"x": 1, "y": 1}}})
        self.assertNotIn("layout", result2["payload"]["doc"])
        self.assertIs(self.engine.commit(result2["prepareId"]).get("ok"), True)

    def test_layout_validation_rejects_malformed_patches(self):
        snap = self._snap(self.state)
        nan = float("nan")
        cases = [
            ("not object", "x"),
            ("unknown top field", {"view": {}}),
            ("positions not object", {"positions": []}),
            ("position not object", {"positions": {"k": 5}}),
            ("position unknown field", {"positions": {"k": {"x": 1, "y": 2, "z": 3}}}),
            ("position bool", {"positions": {"k": {"x": True, "y": 2}}}),
            ("position string", {"positions": {"k": {"x": "1", "y": 2}}}),
            ("position nan", {"positions": {"k": {"x": nan, "y": 2}}}),
            ("position missing y", {"positions": {"k": {"x": 1}}}),
            ("non-string position key", {"positions": {1: {"x": 1, "y": 2}}}),
            ("edgeStyles not object", {"edgeStyles": []}),
            ("style not object", {"edgeStyles": {"k": "curve"}}),
            ("style bad number", {"edgeStyles": {"k": {"mode": "curve", "points": [{"x": nan, "y": 0}]}}}),
        ]
        for label, layout in cases:
            with self.subTest(case=label):
                result = self.engine.prepare("edit", {"layout": layout}, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result["status"], "rejected", (label, result))
                self.assertTrue(result.get("errors"), label)
                self._assert_unchanged(self.state, snap, label)

    # -- insert preview / apply / trusted handle ---------------------------

    def test_insert_preview_apply_commit_and_payload_applied(self):
        snap = self._snap(self.state)
        files_before = self._files()
        second, apply_args = self._apply_args(self.engine, name="inst")
        preview = second["preview"]
        for key in ("module", "name", "ports", "errors", "canApply", "token",
                    "description", "paramDefs", "params", "embeddedVariables",
                    "embeddedNames", "shapes", "scope_shapes"):
            self.assertIn(key, preview, "preview missing " + key)
        self.assertEqual(preview["name"], "inst")
        self.assertEqual(preview["module"]["moduleId"], self.mid)
        self.assertIs(preview["canApply"], True)
        self.assertIsInstance(preview["token"], dict)
        self._assert_unchanged(self.state, snap, "insert.preview")
        self.assertEqual(self._files(), files_before)

        prepared = self.engine.prepare("insert.apply", apply_args, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        self.assertIsInstance(prepared.get("prepareId"), str)
        self.assertEqual(prepared.get("layout"), {})
        payload = prepared["payload"]
        self.assertEqual(set(payload) - {"applied"},
                         {"ok", "doc", "shapes", "scope_shapes", "errors", "subgraphs"})
        self.assertIn("inst", payload["doc"]["modules"])
        self.assertEqual(len(payload["subgraphs"]["bindings"]), 1)
        self.assertEqual(payload["subgraphs"]["bindings"][0]["name"], "inst")
        applied = payload["applied"]
        self.assertEqual(applied["kind"], "insert")
        self.assertEqual(applied["name"], "inst")
        self.assertEqual(applied["path"], [])
        self.assertEqual(applied["moduleId"], self.mid)
        self.assertEqual(applied["instanceId"], payload["subgraphs"]["bindings"][0]["instanceId"])
        self.assertIs(applied["modelChanged"], True)
        self._assert_unchanged(self.state, snap, "insert.apply prepare")
        self.assertEqual(self._files(), files_before, "prepare must write nothing")

        candidate_document = self.engine._candidate["after_document"]
        committed = self.engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertIs(self.state.document, candidate_document,
                      "insert commit reuses the validated candidate Document")
        self.assertEqual(committed["payload"], prepared["payload"])
        self.assertIsInstance(committed.get("handle"), str)
        self.assertTrue(committed["handle"])
        self.assertEqual(len(self.state.bindings), 1)
        self.assertEqual(self.state.bindings[0],
                         payload["subgraphs"]["bindings"][0])
        self.assertEqual(self.state.payload()["doc"], payload["doc"])
        self.assertEqual(self.state.payload()["shapes"], payload["shapes"])
        self.assertEqual(self.state.payload()["scope_shapes"], payload["scope_shapes"])
        self.assertEqual(self.state.bindings[0]["instanceId"], applied["instanceId"])
        self.assertEqual(self._files(), files_before, "commit must write no model/index/layout")
        self.assertFalse((self.root / "model.json.subgraphs.json").exists())
        self.assertFalse((self.root / "model.json.layout.json").exists())

    def test_insert_preview_and_apply_layout_is_outside_token_digest(self):
        body = {"path": [], "moduleId": self.mid, "version": 1, "name": "inst",
                "bindings": {}}
        first = self._preview(self.engine, body)
        body["bindings"] = self._bindings_for(first["preview"]["ports"])
        # Preview WITH layout, apply WITHOUT layout: token digest stays the same.
        layout = {"positions": {"k": {"x": 3, "y": 4}}}
        second = self._preview(self.engine, dict(body, layout=layout))
        self.assertEqual(second.get("layout"), layout)
        self.assertNotIn("layout", second["preview"])
        prepared = self.engine.prepare(
            "insert.apply", dict(body, expected=second["preview"]["token"]), 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        self.assertEqual(prepared.get("layout"), {})
        # Preview WITHOUT layout, apply WITH layout.
        third = self._preview(self.engine, body)
        prepared2 = self.engine.prepare(
            "insert.apply", dict(body, expected=third["preview"]["token"], layout=layout), 0)
        self.assertIs(prepared2.get("ok"), True, prepared2)
        self.assertEqual(prepared2.get("layout"), layout)
        self.assertNotIn("layout", prepared2["payload"]["doc"])
        committed = self.engine.commit(prepared2["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertIn("inst", self.state.payload()["doc"]["modules"])

    def test_insert_apply_rejects_stale_token_unknown_fields_and_missing_expected(self):
        snap = self._snap(self.state)
        second, apply_args = self._apply_args(self.engine, name="inst")
        token = second["preview"]["token"]
        bad = [
            ("no expected", {k: v for k, v in apply_args.items() if k != "expected"},
             "rejected", "expected"),
            ("changed body", dict(apply_args, name="renamed"), "stale", "stale-preview"),
            ("tampered token", dict(apply_args, expected=dict(token, requestDigest="0" * 64)),
             "stale", "stale-preview"),
            ("bad token type", dict(apply_args, expected="nope"), "stale", "stale-preview"),
            ("unknown arg", dict(apply_args, file="C:/secret/model.json"),
             "rejected", "unknown-field"),
            ("unknown preview arg", {"path": [], "moduleId": self.mid, "version": 1,
                                     "name": "inst", "bindings": {}, "file": "x"},
             "rejected", "unknown-field"),
        ]
        for label, args, status, word in bad:
            with self.subTest(case=label):
                op = "insert.preview" if label == "unknown preview arg" else "insert.apply"
                # A rejected prepare must not clear/emit any candidate that could be committed.
                result = self.engine.prepare(op, args, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result.get("status"), status, (label, result))
                blob = json.dumps(result, ensure_ascii=False)
                self.assertIn(word, blob, (label, blob[:300]))
                self._assert_unchanged(self.state, snap, label)
                self.assertEqual(self.state.bindings, [])

    def test_insert_commit_revalidates_model_base(self):
        second, apply_args = self._apply_args(self.engine, name="inst")
        prepared = self.engine.prepare("insert.apply", apply_args, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        # A human edit lands after prepare: commit must not overwrite it.
        human_doc = copy.deepcopy(self.state.payload()["doc"])
        human_doc["variables"]["human"] = {"dtype": "float32"}
        self.state.replace(human_doc)
        human_text = self.state.text
        commit = self.engine.commit(prepared["prepareId"])
        self.assertIs(commit.get("ok"), False, commit)
        self.assertEqual(commit["status"], "stale")
        self.assertIn("stale-base", json.dumps(commit, ensure_ascii=False))
        self.assertEqual(self.state.text, human_text, "stale commit must not change state")
        self.assertEqual(self.state.bindings, [])
        self.assertNotIn("inst", self.state.payload()["doc"]["modules"])
        # Replay of the same prepareId returns the same cached failure, no execution.
        self.assertEqual(self.engine.commit(prepared["prepareId"]), commit)
        self.assertEqual(self.state.text, human_text)

    def test_insert_commit_revalidates_library(self):
        second, apply_args = self._apply_args(self.engine, name="inst")
        prepared = self.engine.prepare("insert.apply", apply_args, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        # Change the library (valid but different) after prepare but before commit.
        library = store.load_library(self.lib)
        library["modules"][0]["category"] = "other"
        store.write_library(self.lib, library)
        snap = self._snap(self.state)
        commit = self.engine.commit(prepared["prepareId"])
        self.assertIs(commit.get("ok"), False, commit)
        self.assertEqual(commit["status"], "stale")
        self.assertIn("library", json.dumps(commit, ensure_ascii=False).lower())
        self._assert_unchanged(self.state, snap, "stale library commit")
        self.assertEqual(self.state.bindings, [])

    def test_restore_undo_redo_roundtrip_uses_trusted_snapshots(self):
        state, engine, committed = self._make_bound(name="inst")
        handle = committed["handle"]
        after_text = state.text
        after_bindings = copy.deepcopy(state.bindings)
        after_doc = copy.deepcopy(state.payload()["doc"])
        after_instance = after_bindings[0]["instanceId"]
        before_doc = copy.deepcopy(TARGET)
        files_before = self._files()

        undo = engine.restore(handle, "undo", 0)
        self.assertIs(undo.get("ok"), True, undo)
        self.assertEqual(state.payload()["doc"], before_doc)
        self.assertEqual(state.bindings, [])
        self.assertEqual(undo["payload"]["doc"], before_doc)
        self.assertEqual(undo["payload"]["subgraphs"]["bindings"], [])
        self.assertEqual(self._files(), files_before, "restore must not write files")

        redo = engine.restore(handle, "redo", 0)
        self.assertIs(redo.get("ok"), True, redo)
        self.assertEqual(state.text, after_text)
        self.assertEqual(state.payload()["doc"], after_doc)
        self.assertEqual(state.bindings, after_bindings)
        self.assertEqual(state.bindings[0]["instanceId"], after_instance,
                         "redo restores the original instanceId, never a replay-insert id")

        undo2 = engine.restore(handle, "undo", 0)
        self.assertIs(undo2.get("ok"), True, undo2)
        self.assertEqual(state.bindings, [])
        redo2 = engine.restore(handle, "redo", 0)
        self.assertIs(redo2.get("ok"), True, redo2)
        self.assertEqual(state.text, after_text)

    def test_restore_rejects_bad_direction_epoch_handle_and_stale_digest(self):
        state, engine, committed = self._make_bound(name="inst")
        handle = committed["handle"]
        after_text = state.text
        after_bindings = copy.deepcopy(state.bindings)

        bad_direction = engine.restore(handle, "sideways", 0)
        self.assertIs(bad_direction.get("ok"), False)
        self.assertEqual(bad_direction["status"], "rejected")
        self.assertEqual(state.text, after_text)
        # Invalid direction did not consume the handle.
        self.assertIs(engine.restore(handle, "undo", 0).get("ok"), True)

        # Now restored to before; redo is valid.  Wrong epoch must invalidate, not apply.
        wrong_epoch = engine.restore(handle, "redo", 1)
        self.assertIs(wrong_epoch.get("ok"), False)
        self.assertEqual(wrong_epoch["status"], "stale")
        self.assertEqual(state.payload()["doc"], TARGET)
        # The handle was invalidated by the epoch mismatch.
        again = engine.restore(handle, "redo", 0)
        self.assertIs(again.get("ok"), False)
        self.assertEqual(again["status"], "stale")
        self.assertEqual(state.payload()["doc"], TARGET)

        # Unknown / malformed handles.
        for value in ("h_missing", "h_" + "0" * 12):
            result = engine.restore(value, "undo", 0)
            self.assertIs(result.get("ok"), False)
            self.assertEqual(result["status"], "stale")
        for value in ("", None, 5):
            result = engine.restore(value, "undo", 0)
            self.assertIs(result.get("ok"), False)
            self.assertEqual(result["status"], "rejected")
        self.assertIs(engine.restore("h", "undo", "0").get("ok"), False)

    def test_restore_invalidated_by_later_change_and_breaks_redo_on_fork(self):
        state, engine, committed = self._make_bound(name="inst")
        handle = committed["handle"]
        # A later AI edit lands on top of the inserted state.
        edit = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "later",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(engine.commit(edit["prepareId"]).get("ok"), True)
        edited_text = state.text
        # Current state is neither before nor after: undo must be refused and the entry invalidated.
        refused = engine.restore(handle, "undo", 0)
        self.assertIs(refused.get("ok"), False)
        self.assertEqual(refused["status"], "stale")
        self.assertEqual(state.text, edited_text)
        # Still stale afterwards (handle gone), even if the later edit were removed.
        self.assertEqual(engine.restore(handle, "undo", 0)["status"], "stale")

        # A fresh handle: undo, then branch with a new edit; redo must become invalid.
        state2, engine2, committed2 = self._make_bound(name="inst2")
        handle2 = committed2["handle"]
        self.assertIs(engine2.restore(handle2, "undo", 0).get("ok"), True)
        fork = engine2.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "branch",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(engine2.commit(fork["prepareId"]).get("ok"), True)
        branched_text = state2.text
        redo = engine2.restore(handle2, "redo", 0)
        self.assertIs(redo.get("ok"), False)
        self.assertEqual(redo["status"], "stale")
        self.assertEqual(state2.text, branched_text)

    def test_restore_survives_discard_and_switch_off_but_reset_clears_handles(self):
        state, engine, committed = self._make_bound(name="inst")
        handle = committed["handle"]
        # discard() only drops the candidate; the trusted handle stays usable.
        candidate = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "tmp",
             "value": {"dtype": "float32"}}]}, 0)
        engine.discard()
        self.assertIs(engine.restore(handle, "undo", 0).get("ok"), True)
        self.assertEqual(engine.commit(candidate["prepareId"])["status"], "stale")

        # A fresh engine (new boot/reload/model) has no handles.
        state2, engine2 = self._fresh()
        # Restore the bound snapshot into a new engine is impossible by design.
        self.assertEqual(engine2.restore(handle, "redo", 0)["status"], "stale")
        # reset() clears handles on the same engine.
        state3, engine3, committed3 = self._make_bound(name="inst3")
        h3 = committed3["handle"]
        before_reset_text = state3.text
        self.assertIsNone(engine3.reset())
        self.assertEqual(engine3.restore(h3, "undo", 0)["status"], "stale")
        self.assertEqual(state3.text, before_reset_text,
                         "reset clears handles only; it must not roll back the adopted state")

    def test_restore_clears_pending_candidate(self):
        state, engine, committed = self._make_bound(name="inst")
        handle = committed["handle"]
        pending = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "pending",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(engine.restore(handle, "undo", 0).get("ok"), True)
        self.assertEqual(engine.commit(pending["prepareId"])["status"], "stale")
        self.assertNotIn("pending", state.payload()["doc"]["variables"])

    def test_restore_revalidates_snapshot_and_rejects_tampered_handle(self):
        state, engine, committed = self._make_bound(name="inst")
        handle = committed["handle"]
        # Tamper with the trusted after snapshot's document so it no longer satisfies
        # its binding snapshotDigest; restore must invalidate without adopting.
        record = engine._handles[handle]
        record["before"]["text"] = "{broken-json"
        before_text = state.text
        result = engine.restore(handle, "undo", 0)
        self.assertIs(result.get("ok"), False)
        self.assertEqual(result["status"], "stale")
        self.assertEqual(state.text, before_text)
        self.assertEqual(engine.restore(handle, "undo", 0)["status"], "stale")

    # -- bound instances: forbidden edits stay locked -----------------------

    def test_bound_instance_forbidden_edits_stay_locked(self):
        state, engine, _ = self._make_bound(name="inst")
        snap = self._snap(state)
        inst_node = copy.deepcopy(state.payload()["doc"]["modules"]["inst"])
        binding = copy.deepcopy(state.bindings[0])
        cases = [
            ("put variable inside instance", {"plan": [
                {"op": "put", "scope": ["inst"], "kind": "variable", "name": "v",
                 "value": {"dtype": "float32"}}]}),
            ("describe inner variable", {"plan": [
                {"op": "describe", "scope": ["inst"], "kind": "variable", "name": "y",
                 "description": "changed"}]}),
            ("put whole instance same node", {"plan": [
                {"op": "put", "kind": "module", "name": "inst", "value": inst_node}]}),
            ("put whole instance changed", {"plan": [
                {"op": "put", "kind": "module", "name": "inst",
                 "value": {"variables": {}, "modules": {}}}]}),
            ("release instance", {"plan": [{"op": "release", "name": "inst"}]}),
            ("delete selection inside instance", {"plan": [
                {"op": "delete_selection", "scope": ["inst"], "items": [
                    {"kind": "variable", "name": "y"}]}]}),
            ("axis on the instance", {"plan": [
                {"op": "axis", "name": "inst", "value": 0}]}),
        ]
        for label, args in cases:
            with self.subTest(case=label):
                result = engine.prepare("edit", args, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result["status"], "rejected", (label, result))
                self.assertIn("locked", json.dumps(result, ensure_ascii=False),
                              (label, result))
                self._assert_unchanged(state, snap, label)
                self.assertIsNone(engine._candidate)
        # A bound port still freezes its variable name: renaming a variable that
        # a frozen port references has no safe silent rewrite, so it is refused.
        renamed_variable = engine.prepare("edit", {"plan": [
            {"op": "rename", "kind": "variable", "name": "x", "to": "x2"}]}, 0)
        self.assertIs(renamed_variable.get("ok"), False, renamed_variable)
        self.assertEqual(renamed_variable["status"], "rejected", renamed_variable)
        self.assertTrue(renamed_variable.get("errors"), renamed_variable)
        self._assert_unchanged(state, snap, "rename variable bound to a port")
        self.assertIsNone(engine._candidate)
        # Same-plan ordering: once the root is renamed or deleted no later step
        # may touch it again under the old or the new name.  Every plan below is
        # graph-valid, so only the lock rule can refuse it.
        ordering = [
            ("rename then describe new name", [
                {"op": "rename", "kind": "module", "name": "inst", "to": "inst2"},
                {"op": "describe", "kind": "module", "name": "inst2",
                 "description": "x"}]),
            ("rename then write inside new name", [
                {"op": "rename", "kind": "module", "name": "inst", "to": "inst2"},
                {"op": "put", "scope": ["inst2"], "kind": "variable", "name": "v",
                 "value": {"dtype": "float32"}}]),
            ("rename then group new name", [
                {"op": "rename", "kind": "module", "name": "inst", "to": "inst2"},
                {"op": "group", "name": "G", "members": ["inst2"]}]),
            ("rename then release new name", [
                {"op": "rename", "kind": "module", "name": "inst", "to": "inst2"},
                {"op": "release", "name": "inst2"}]),
            ("delete then recreate original name", [
                {"op": "delete_selection", "items": [
                    {"kind": "subgraph", "name": "inst"}]},
                {"op": "put", "kind": "module", "name": "inst", "value": inst_node}]),
        ]
        for label, plan in ordering:
            with self.subTest(case=label):
                result = engine.prepare("edit", {"plan": plan}, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result["status"], "rejected", (label, result))
                self.assertTrue(result.get("errors"), label)
                self._assert_unchanged(state, snap, label)
        # Forged binding targets are refused: only existing visible variables
        # may be named, and only for real ports of this binding.
        input_x = self._port(binding, sp.INPUT, "x")
        output_y = self._port(binding, sp.OUTPUT, "y")
        forged = [
            ("rebind unknown port id", {"plan": [
                {"op": "rebind", "scope": [], "name": "inst",
                 "ports": {"p_" + "0" * 12: "x"}}]}),
            ("rebind invisible variable", {"plan": [
                {"op": "rebind", "scope": [], "name": "inst",
                 "ports": {input_x: "ghost"}}]}),
            ("rebind non identifier", {"plan": [
                {"op": "rebind", "scope": [], "name": "inst",
                 "ports": {input_x: "not a name"}}]}),
            ("rebind empty ports", {"plan": [
                {"op": "rebind", "scope": [], "name": "inst", "ports": {}}]}),
            ("rebind output onto a bound input variable", {"plan": [
                {"op": "rebind", "scope": [], "name": "inst",
                 "ports": {output_y: "x"}}]}),
            ("rebind combined with another step", {"plan": [
                {"op": "rebind", "scope": [], "name": "inst",
                 "ports": {input_x: "a"}},
                {"op": "describe", "kind": "module", "name": "inst",
                 "description": "x"}]}),
            ("edit args forge bindings", {"plan": [
                {"op": "describe", "kind": "module", "name": "inst",
                 "description": "x"}], "bindings": [binding]}),
        ]
        for label, args in forged:
            with self.subTest(case=label):
                result = engine.prepare("edit", args, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result["status"], "rejected", (label, result))
                self._assert_unchanged(state, snap, label)
                self.assertIsNone(engine._candidate)
        # Unbinding stays a manual version-panel action: no live plan op exists
        # for it, and deleting the instance as kind=module cannot strip it.
        self.assertFalse({"detach", "unbind", "binding"}
                         & set(ai_commands.ALLOWED_PLAN_OPS))
        wrong_kind = engine.prepare("edit", {"plan": [
            {"op": "delete_selection", "items": [
                {"kind": "module", "name": "inst"}]}]}, 0)
        self.assertIs(wrong_kind.get("ok"), False, wrong_kind)
        self.assertEqual(state.bindings, [binding])
        # A sibling edit outside the locked root keeps the binding and subtree.
        ok = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "sibling",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(ok.get("ok"), True, ok)
        ok_commit = engine.commit(ok["prepareId"])
        self.assertIs(ok_commit.get("ok"), True, ok_commit)
        self.assertNotIn("handle", ok_commit)
        self.assertEqual(state.payload()["doc"]["modules"]["inst"], inst_node)
        self.assertEqual(state.bindings, [binding])
        self.assertIn("sibling", state.payload()["doc"]["variables"])
        after_sibling = self._snap(state)
        bad_preview = engine.prepare("insert.preview", {
            "path": ["inst"], "moduleId": self.mid, "version": 1, "name": "inner",
            "bindings": {}}, 0)
        self.assertIs(bad_preview.get("ok"), False, bad_preview)
        self.assertIn("locked", json.dumps(bad_preview, ensure_ascii=False))
        self._assert_unchanged(state, after_sibling, "insert preview inside instance")

    def test_nested_bound_root_allows_only_instance_level_edits(self):
        state, engine, _ = self._make_bound(doc=OUTER, path=["outer"], name="inst")
        snap = self._snap(state)
        doc = state.payload()["doc"]
        outer = copy.deepcopy(doc["modules"]["outer"])
        binding = copy.deepcopy(state.bindings[0])
        cases = [
            ("replace ancestor same tree", {"plan": [
                {"op": "put", "kind": "module", "name": "outer", "value": outer}]}),
            ("delete ancestor", {"plan": [
                {"op": "delete_selection", "items": [{"kind": "subgraph", "name": "outer"}]}]}),
            ("modify inside nested root", {"plan": [
                {"op": "put", "scope": ["outer", "inst"], "kind": "variable", "name": "v",
                 "value": {"dtype": "float32"}}]}),
            ("describe ancestor module", {"plan": [
                {"op": "describe", "kind": "module", "name": "outer",
                 "description": "ancestor changed"}]}),
            ("params scope on ancestor", {"plan": [
                {"op": "params", "scope": ["outer"], "kind": "scope", "value": {}}]}),
            ("params module on ancestor", {"plan": [
                {"op": "params", "kind": "module", "name": "outer", "value": {}}]}),
            ("param_defs on ancestor", {"plan": [
                {"op": "param_defs", "scope": ["outer"],
                 "value": {"width": {"type": "int", "default": 2}}}]}),
            ("param_defs on nested root", {"plan": [
                {"op": "param_defs", "scope": ["outer", "inst"],
                 "value": {"width": {"type": "int", "default": 2}}}]}),
        ]
        for label, args in cases:
            with self.subTest(case=label):
                result = engine.prepare("edit", args, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result["status"], "rejected", (label, result))
                self.assertIn("locked", json.dumps(result, ensure_ascii=False), (label, result))
                self._assert_unchanged(state, snap, label)
        # Metadata from the direct parent layer, a rename and a whole-subgraph
        # delete of the locked root itself are allowed, each on a fresh state.
        allowed = [
            ("describe nested root", {"plan": [
                {"op": "describe", "scope": ["outer"], "kind": "module",
                 "name": "inst", "description": "实例说明"}]}),
            ("params module nested root", {"plan": [
                {"op": "params", "scope": ["outer"], "kind": "module",
                 "name": "inst", "value": {}}]}),
            ("params scope nested root", {"plan": [
                {"op": "params", "scope": ["outer", "inst"], "kind": "scope",
                 "value": {}}]}),
            ("rename nested root", {"plan": [
                {"op": "rename", "scope": ["outer"], "kind": "module",
                 "name": "inst", "to": "inst2"}]}),
            ("delete nested root", {"plan": [
                {"op": "delete_selection", "scope": ["outer"], "items": [
                    {"kind": "subgraph", "name": "inst"}]}]}),
            ("rename ancestor", {"plan": [
                {"op": "rename", "kind": "module", "name": "outer", "to": "outer2"}]}),
            ("release ancestor", {"plan": [{"op": "release", "name": "outer"}]}),
            ("group ancestor", {"plan": [
                {"op": "group", "name": "G", "members": ["outer"]}]}),
        ]
        addresses = {
            "rename nested root": (["outer"], "inst2"),
            "rename ancestor": (["outer2"], "inst"),
            "release ancestor": ([], "inst"),
            "group ancestor": (["G", "outer"], "inst"),
        }
        for label, args in allowed:
            with self.subTest(case=label):
                state_x, engine_x, _ = self._make_bound(
                    doc=OUTER, path=["outer"], name="inst")
                prepared = engine_x.prepare("edit", args, 0)
                self.assertIs(prepared.get("ok"), True, (label, prepared))
                payload = prepared["payload"]
                if label.startswith("delete"):
                    self.assertEqual(payload["subgraphs"]["bindings"], [])
                else:
                    check = payload["subgraphs"]["bindings"][0]
                    expected = addresses.get(label, (["outer"], check["name"]))
                    self.assertEqual((check["path"], check["name"]),
                                     expected, label)
                    self._assert_binding_valid(check, payload["doc"])
                commit = engine_x.commit(prepared["prepareId"])
                self.assertIs(commit.get("ok"), True, (label, commit))
                self.assertIsInstance(commit.get("handle"), str, label)
        # A root variable outside the nested locked root is still editable.
        ok = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "top",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(ok.get("ok"), True, ok)
        self.assertIs(engine.commit(ok["prepareId"]).get("ok"), True)
        self.assertEqual(state.bindings, [binding])
        self.assertEqual(state.payload()["doc"]["modules"]["outer"], outer)

    # -- grouping/rename/release move prefixes, never the frozen instance -----

    def test_group_mixed_bound_members_migrates_prefixes_and_reloads(self):
        state, engine = self._fresh(WRAP)
        self._insert_bound(engine, "inst", path=["wrap"],
                           outputs={"y": "inst_y", "z": "inst_z"})
        self._insert_bound(engine, "top", outputs={"y": "top_y", "z": "top_z"})
        self._insert_bound(engine, "keep", outputs={"y": "keep_y", "z": "keep_z"})
        sibling = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "module", "name": "sib",
             "value": {"op": "mul", "inputs": ["x", "a"], "outputs": ["gain"]}}]}, 0)
        self.assertIs(sibling.get("ok"), True, sibling)
        self.assertIs(engine.commit(sibling["prepareId"]).get("ok"), True)
        before = copy.deepcopy(state.bindings)
        originals = {binding["name"]: binding for binding in before}
        prepared = engine.prepare("edit", {"plan": [
            {"op": "group", "name": "G",
             "members": ["wrap", "top", "sib"]}]}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        self.assertEqual(prepared["payload"]["applied"], [
            {"op": "group", "scope": [], "name": "G",
             "members": ["wrap", "top", "sib"], "private": []}])
        migrated = {binding["name"]: binding
                    for binding in prepared["payload"]["subgraphs"]["bindings"]}
        self.assertEqual(self._address(migrated["inst"]), (["G", "wrap"], "inst"))
        self.assertEqual(self._address(migrated["top"]), (["G"], "top"))
        self.assertEqual(self._address(migrated["keep"]), ([], "keep"))
        for name in ("inst", "top", "keep"):
            self.assertEqual(self._without_address(migrated[name]),
                             self._without_address(originals[name]), name)
            self._assert_binding_valid(migrated[name], prepared["payload"]["doc"])
        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertEqual(state.bindings, list(migrated.values()))
        self.assertIn("G", json.loads(state.text)["modules"])
        # A native save/reload keeps every migrated address; the index order may
        # change on reopen, so compare by instanceId.
        self.assertEqual(state.save()["errors"], [])
        reloaded = AppState(self.model_path, library_dir=self.lib)
        by_id = {binding["instanceId"]: binding for binding in state.bindings}
        self.assertEqual({binding["instanceId"]: binding
                          for binding in reloaded.bindings}, by_id)
        reloaded_doc = json.loads(reloaded.text)
        for binding in reloaded.bindings:
            self._assert_binding_valid(binding, reloaded_doc)
        # Native undo returns every instance to its original prefix; redo migrates.
        handle = committed["handle"]
        undone = engine.restore(handle, "undo", 0)
        self.assertIs(undone.get("ok"), True, undone)
        self.assertEqual(state.bindings, before)
        redone = engine.restore(handle, "redo", 0)
        self.assertIs(redone.get("ok"), True, redone)
        self.assertEqual(state.bindings, list(migrated.values()))

    def test_group_private_breaking_a_stay_behind_binding_is_rejected(self):
        state, engine = self._fresh(TARGET)
        self._insert_bound(engine, "inst")
        self._insert_bound(engine, "keep", outputs={"y": "keep_y", "z": "keep_z"})
        snap = self._snap(state)
        # Moving the shared boundary variable into the new group would leave the
        # ungrouped instance's frozen ports pointing at nothing: refuse as a whole.
        result = engine.prepare("edit", {"plan": [
            {"op": "group", "name": "G", "members": ["inst"],
             "private": ["x"]}]}, 0)
        self.assertIs(result.get("ok"), False, result)
        self.assertEqual(result["status"], "rejected")
        self.assertTrue(result.get("errors"), result)
        self._assert_unchanged(state, snap, "group private breaks stay-behind binding")
        self.assertIsNone(engine._candidate)

    def test_rename_ordinary_ancestor_path_history_lock_and_layout(self):
        state, engine = self._fresh(WRAP)
        self._insert_bound(engine, "inst", path=["wrap"])
        first = engine.prepare("edit", {"plan": [
            {"op": "rename", "kind": "module", "scope": [], "name": "wrap",
             "to": "wrap2"}]}, 0)
        self.assertIs(first.get("ok"), True, first)
        self.assertEqual(self._address(first["payload"]["subgraphs"]["bindings"][0]),
                         (["wrap2"], "inst"))
        self.assertIs(engine.commit(first["prepareId"]).get("ok"), True)
        identity = self._without_address(state.bindings[0])
        second = engine.prepare("edit", {"plan": [
            {"op": "rename", "kind": "module", "scope": [], "name": "wrap2",
             "to": "wrap3"}]}, 0)
        self.assertIs(second.get("ok"), True, second)
        self.assertEqual(self._address(second["payload"]["subgraphs"]["bindings"][0]),
                         (["wrap3"], "inst"))
        self.assertEqual(self._without_address(
            second["payload"]["subgraphs"]["bindings"][0]), identity)
        second_commit = engine.commit(second["prepareId"])
        self.assertIs(second_commit.get("ok"), True, second_commit)
        second_handle = second_commit["handle"]
        # Undo the newer rename to the earlier path, redo to the latest one.
        self.assertIs(engine.restore(second_handle, "undo", 0).get("ok"), True)
        self.assertEqual(self._address(state.bindings[0]), (["wrap2"], "inst"))
        self.assertIs(engine.restore(second_handle, "redo", 0).get("ok"), True)
        self.assertEqual(self._address(state.bindings[0]), (["wrap3"], "inst"))
        # The tile layout key is parent-layer; anything deeper is still frozen.
        tile = json.dumps(["wrap3", "subgraph", "inst"])
        deep = json.dumps(["wrap3", "inst", "module", "add1"])
        blocked = engine.prepare("edit", {"layout": {"positions": {
            deep: {"x": 1, "y": 2}}}}, 0)
        self.assertIs(blocked.get("ok"), False, blocked)
        self.assertEqual(blocked["errors"][0]["code"], "binding-locked")
        allowed = engine.prepare("edit", {"layout": {"positions": {
            tile: {"x": 4, "y": 5}}}}, 0)
        self.assertIs(allowed.get("ok"), True, allowed)
        self.assertIs(engine.commit(allowed["prepareId"]).get("ok"), True)
        # Ancestor metadata stays frozen while the instance itself is editable.
        frozen = engine.prepare("edit", {"plan": [
            {"op": "describe", "kind": "module", "name": "wrap3",
             "description": "ancestor"}]}, 0)
        self.assertIs(frozen.get("ok"), False, frozen)
        self.assertEqual(frozen["errors"][0]["code"], "binding-locked")
        editable = engine.prepare("edit", {"plan": [
            {"op": "describe", "scope": ["wrap3"], "kind": "module", "name": "inst",
             "description": "实例"}]}, 0)
        self.assertIs(editable.get("ok"), True, editable)
        self.assertIs(engine.commit(editable["prepareId"]).get("ok"), True)

    def test_release_cannot_recreate_reserved_root_and_group_paths_stay_locked(self):
        state, engine, _ = self._make_bound(name="inst")
        snap = self._snap(state)
        group = {"op": "group", "name": "G", "members": ["inst"]}
        rename = {"op": "rename", "kind": "module", "name": "G", "to": "H"}
        release = {"op": "release", "name": "H"}
        shadow = {"op": "put", "kind": "module", "name": "H", "value": {
            "variables": {}, "modules": {"inst": {"variables": {}, "modules": {}}}}}
        inside = {"op": "put", "kind": "variable", "name": "v",
                  "scope": ["inst"], "value": {"dtype": "float32"}}
        cases = [
            {"plan": [shadow, dict(rename, name="inst", to="other"), release]},
            {"plan": [group, rename, release, inside]},
            {"plan": [group, rename, dict(inside, scope=["H", "inst"])]},
            {"plan": [group, rename], "layout": {"positions": {
                json.dumps(["G", "inst", "module", "add1"]): {"x": 1, "y": 2}}}},
        ]
        for args in cases:
            with self.subTest(args=args):
                result = engine.prepare("edit", args, 0)
                self.assertFalse(result["ok"], result)
                self.assertEqual(result["errors"][0]["code"], "binding-locked")
                self.assertIsNone(engine._candidate)
                self._assert_unchanged(state, snap, "rejected migration")

    def test_release_renames_conflicting_child_and_binding_name(self):
        state, engine = self._fresh(TARGET)
        self._insert_bound(engine, "dup")
        sibling = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "module", "name": "sib",
             "value": {"op": "mul", "inputs": ["x", "a"], "outputs": ["gain"]}}]}, 0)
        self.assertIs(sibling.get("ok"), True, sibling)
        self.assertIs(engine.commit(sibling["prepareId"]).get("ok"), True)
        grouped = engine.prepare("edit", {"plan": [
            {"op": "group", "name": "G", "members": ["dup", "sib"]}]}, 0)
        self.assertIs(grouped.get("ok"), True, grouped)
        self.assertIs(engine.commit(grouped["prepareId"]).get("ok"), True)
        before = copy.deepcopy(state.bindings[0])
        self.assertEqual(self._address(before), (["G"], "dup"))
        # A root-level "dup" collides with the direct child moved out by release.
        collide = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "extra",
             "value": {"dtype": "float32"}},
            {"op": "put", "kind": "module", "name": "dup",
             "value": {"op": "add", "inputs": ["x", "a"], "outputs": ["extra"]}}]}, 0)
        self.assertIs(collide.get("ok"), True, collide)
        self.assertIs(engine.commit(collide["prepareId"]).get("ok"), True)
        released = engine.prepare("edit", {"plan": [
            {"op": "release", "scope": [], "name": "G"}]}, 0)
        self.assertIs(released.get("ok"), True, released)
        self.assertEqual(released["payload"]["applied"], [
            {"op": "release", "scope": [], "name": "G",
             "movedVariables": [], "movedModules": ["dup_2", "sib"],
             "renamedVariables": [], "renamedModules": [
                 {"from": "dup", "to": "dup_2"}]}])
        moved = released["payload"]["subgraphs"]["bindings"][0]
        self.assertEqual(self._address(moved), ([], "dup_2"))
        self.assertEqual(self._without_address(moved), self._without_address(before))
        self._assert_binding_valid(moved, released["payload"]["doc"])
        self.assertIs(engine.commit(released["prepareId"]).get("ok"), True)
        self.assertEqual(state.bindings, [moved])

    def test_release_then_delete_without_port_rewrite_is_allowed(self):
        state, engine = self._grouped_bound_state()
        result = engine.prepare("edit", {"plan": [
            {"op": "release", "name": "G"},
            {"op": "delete_selection", "items": [{"kind": "subgraph", "name": "inst"}]}]}, 0)
        self.assertTrue(result["ok"], result)
        self.assertTrue(engine.commit(result["prepareId"])["ok"])
        self.assertEqual(state.bindings, [])

    def test_release_variable_conflict_rewriting_bound_instance_is_rejected(self):
        state, engine = self._grouped_bound_state()
        # A root-level "p" collides with the private G.p bound to an output port.
        put = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "p",
             "value": {"dtype": "float32", "shape": [3]}}]}, 0)
        self.assertIs(put.get("ok"), True, put)
        self.assertIs(engine.commit(put["prepareId"]).get("ok"), True)
        snap = self._snap(state)
        # Release would rename G.p to p_2 and rewrite the frozen instance internals
        # (and the port mapping); the whole plan must be refused.
        result = engine.prepare("edit", {"plan": [
            {"op": "release", "scope": [], "name": "G"}]}, 0)
        self.assertIs(result.get("ok"), False, result)
        self.assertEqual(result["status"], "rejected")
        self.assertTrue(result.get("errors"), result)
        self.assertIn("locked", json.dumps(result, ensure_ascii=False))
        self._assert_unchanged(state, snap, "release rewrites bound instance internals")
        self.assertIsNone(engine._candidate)
        # Removing the instance in a later step cannot conceal the port rewrite.
        removed = engine.prepare("edit", {"plan": [
            {"op": "release", "name": "G"},
            {"op": "delete_selection", "items": [{"kind": "subgraph", "name": "inst"}]}]}, 0)
        self.assertFalse(removed["ok"], removed)
        self.assertEqual(removed["errors"][0]["code"], "binding-locked")
        self._assert_unchanged(state, snap, "delete after unsafe release")

    def test_double_bound_order_keeps_ancestor_rename_locked_and_group_open(self):
        # Both binding orders must decide identically: renaming the outer
        # double-bound root is refused, while grouping its whole subtree moves
        # both routes (outer and the nested instance) in one step.
        state, engine = self._nested_bound_state()
        for reverse in (False, True):
            with self.subTest(reversed=reverse):
                if reverse:
                    state.bindings.reverse()
                renamed = engine.prepare("edit", {"plan": [
                    {"op": "rename", "kind": "module", "name": "outer",
                     "to": "outer2"}]}, 0)
                self.assertIs(renamed.get("ok"), False, renamed)
                self.assertIn("locked", json.dumps(renamed, ensure_ascii=False))
                grouped = engine.prepare("edit", {"plan": [
                    {"op": "group", "name": "G", "members": ["outer"]}]}, 0)
                self.assertIs(grouped.get("ok"), True, grouped)
                migrated = grouped["payload"]["subgraphs"]["bindings"]
                self.assertEqual(sorted(tuple(item["path"]) for item in migrated),
                                 [("G",), ("G", "outer")])
                self.assertEqual(sorted(item["name"] for item in migrated),
                                 ["inst", "outer"])
                for item in migrated:
                    self._assert_binding_valid(item, grouped["payload"]["doc"])

    def test_release_rewriting_a_capturing_instance_is_rejected(self):
        state, engine = self._capturing_bound_state()
        grouped = engine.prepare("edit", {"plan": [
            {"op": "group", "name": "G", "members": ["inst", "pump"],
             "private": ["x"]}]}, 0)
        self.assertIs(grouped.get("ok"), True, grouped)
        self.assertEqual(self._address(
            grouped["payload"]["subgraphs"]["bindings"][0]), (["G"], "inst"))
        self.assertIs(engine.commit(grouped["prepareId"]).get("ok"), True)
        put = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "x",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(put.get("ok"), True, put)
        self.assertIs(engine.commit(put["prepareId"]).get("ok"), True)
        snap = self._snap(state)
        # The conflicting variable forces a rewrite of a leaf inside the bound
        # instance; its frozen definition must win, so the whole plan is refused.
        result = engine.prepare("edit", {"plan": [
            {"op": "release", "scope": [], "name": "G"}]}, 0)
        self.assertIs(result.get("ok"), False, result)
        self.assertEqual(result["status"], "rejected")
        self.assertTrue(result.get("errors"), result)
        self.assertIn("locked", json.dumps(result, ensure_ascii=False))
        self._assert_unchanged(state, snap, "release rewrites instance internals")
        self.assertIsNone(engine._candidate)

    def test_bound_instance_metadata_edits_resign_binding_and_commit_handle(self):
        state, engine, _ = self._make_bound(name="inst")
        original_binding = copy.deepcopy(state.bindings[0])
        original_node = copy.deepcopy(state.payload()["doc"]["modules"]["inst"])
        snap = self._snap(state)

        prepared = engine.prepare("edit", {"plan": [
            {"op": "describe", "kind": "module", "name": "inst",
             "description": "组合模块实例说明"},
        ]}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        payload = prepared["payload"]
        self.assertEqual(payload["doc"]["modules"]["inst"]["description"],
                         "组合模块实例说明")
        self.assertEqual(payload["applied"], [
            {"op": "describe", "scope": [], "kind": "module", "name": "inst",
             "set": True, "deleted": False, "changed": True}])
        binding = payload["subgraphs"]["bindings"][0]
        self.assertEqual(binding["instanceId"], original_binding["instanceId"])
        self.assertEqual(binding["ports"], original_binding["ports"])
        self.assertNotEqual(binding["snapshotDigest"], original_binding["snapshotDigest"])
        self._assert_binding_valid(binding, payload["doc"])
        self._assert_unchanged(state, snap, "describe prepare")

        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertIsInstance(committed.get("handle"), str,
                              "binding-changing edit commit returns a trusted handle")
        self.assertEqual(state.bindings, committed["payload"]["subgraphs"]["bindings"])
        self._assert_binding_valid(state.bindings[0], state.payload()["doc"])

        undo = engine.restore(committed["handle"], "undo", 0)
        self.assertIs(undo.get("ok"), True, undo)
        self.assertEqual(state.payload()["doc"]["modules"]["inst"], original_node)
        self.assertEqual(state.bindings, [original_binding])
        redo = engine.restore(committed["handle"], "redo", 0)
        self.assertIs(redo.get("ok"), True, redo)
        self.assertEqual(state.payload()["doc"]["modules"]["inst"]["description"],
                         "组合模块实例说明")
        self._assert_binding_valid(state.bindings[0], state.payload()["doc"])

        for label, plan in (
            ("params module", [{"op": "params", "kind": "module", "name": "inst",
                                "value": {}}]),
            ("params scope", [{"op": "params", "scope": ["inst"], "kind": "scope",
                               "value": {}}]),
        ):
            with self.subTest(case=label):
                state_x, engine_x, _ = self._make_bound(name="inst")
                before = copy.deepcopy(state_x.bindings[0])
                prepared = engine_x.prepare("edit", {"plan": plan}, 0)
                self.assertIs(prepared.get("ok"), True, (label, prepared))
                entry = prepared["payload"]["applied"][0]
                self.assertEqual((entry["op"], entry["removed"]), ("params", False))
                binding = prepared["payload"]["subgraphs"]["bindings"][0]
                self.assertNotEqual(binding["snapshotDigest"],
                                    before["snapshotDigest"], label)
                self._assert_binding_valid(binding, prepared["payload"]["doc"])
                commit = engine_x.commit(prepared["prepareId"])
                self.assertIs(commit.get("ok"), True, (label, commit))
                self.assertIsInstance(commit.get("handle"), str, label)
                self._assert_binding_valid(state_x.bindings[0],
                                           state_x.payload()["doc"])

    def test_bound_instance_rename_moves_binding_and_restores(self):
        state, engine, _ = self._make_bound(name="inst")
        original_binding = copy.deepcopy(state.bindings[0])
        original_node = copy.deepcopy(state.payload()["doc"]["modules"]["inst"])
        prepared = engine.prepare("edit", {"plan": [
            {"op": "rename", "kind": "module", "name": "inst", "to": "inst2"},
        ]}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        payload = prepared["payload"]
        self.assertNotIn("inst", payload["doc"]["modules"])
        self.assertEqual(payload["doc"]["modules"]["inst2"], original_node)
        self.assertEqual(payload["applied"], [
            {"op": "rename", "kind": "module", "scope": [], "name": "inst",
             "to": "inst2"}])
        binding = payload["subgraphs"]["bindings"][0]
        self.assertEqual(binding["instanceId"], original_binding["instanceId"])
        self.assertEqual(binding["path"], [])
        self.assertEqual(binding["name"], "inst2")
        self._assert_binding_valid(binding, payload["doc"])
        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertIsInstance(committed.get("handle"), str)
        self.assertEqual(state.bindings[0]["name"], "inst2")
        self._assert_binding_valid(state.bindings[0], state.payload()["doc"])
        undo = engine.restore(committed["handle"], "undo", 0)
        self.assertIs(undo.get("ok"), True, undo)
        self.assertIn("inst", state.payload()["doc"]["modules"])
        self.assertEqual(state.bindings, [original_binding])
        redo = engine.restore(committed["handle"], "redo", 0)
        self.assertIs(redo.get("ok"), True, redo)
        self.assertEqual(state.bindings[0]["name"], "inst2")
        self._assert_binding_valid(state.bindings[0], state.payload()["doc"])

    def test_bound_instance_delete_removes_binding_and_restores(self):
        state, engine, _ = self._make_bound(name="inst")
        original_binding = copy.deepcopy(state.bindings[0])
        original_node = copy.deepcopy(state.payload()["doc"]["modules"]["inst"])
        prepared = engine.prepare("edit", {"plan": [
            {"op": "delete_selection", "items": [
                {"kind": "subgraph", "name": "inst"}]},
        ]}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        payload = prepared["payload"]
        self.assertNotIn("inst", payload["doc"]["modules"])
        self.assertEqual(payload["subgraphs"]["bindings"], [])
        self.assertEqual(payload["applied"], [
            {"op": "delete_selection", "scope": [], "items": [
                {"kind": "subgraph", "name": "inst"}]}])
        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertIsInstance(committed.get("handle"), str)
        self.assertEqual(state.bindings, [])
        undo = engine.restore(committed["handle"], "undo", 0)
        self.assertIs(undo.get("ok"), True, undo)
        self.assertEqual(state.payload()["doc"]["modules"]["inst"], original_node)
        self.assertEqual(state.bindings, [original_binding])
        self._assert_binding_valid(state.bindings[0], state.payload()["doc"])
        redo = engine.restore(committed["handle"], "redo", 0)
        self.assertIs(redo.get("ok"), True, redo)
        self.assertEqual(state.bindings, [])
        self.assertNotIn("inst", state.payload()["doc"]["modules"])

    def test_bound_instance_rebind_updates_selected_ports_only(self):
        state, engine, _ = self._make_bound(name="inst")
        binding = copy.deepcopy(state.bindings[0])
        input_x = self._port(binding, sp.INPUT, "x")
        input_a = self._port(binding, sp.INPUT, "a")
        # The rebind step is a dedicated single step: target variables must
        # already exist and be visible in the instance's parent scope.
        add = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "alt1",
             "value": {"dtype": "float32"}},
            {"op": "put", "kind": "variable", "name": "alt2",
             "value": {"dtype": "float32"}},
        ]}, 0)
        self.assertIs(add.get("ok"), True, add)
        self.assertNotIn("handle", engine.commit(add["prepareId"]))
        prepared = engine.prepare("edit", {"plan": [
            {"op": "rebind", "scope": [], "name": "inst",
             "ports": {input_x: "alt1"}},
        ]}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        payload = prepared["payload"]
        # A rebind rewrites exactly the real external references of the old
        # variable inside the instance and refreshes the binding digest; it is
        # never a forgeable binding-list edit.
        node = payload["doc"]["modules"]["inst"]
        self.assertNotEqual(node, state.payload()["doc"]["modules"]["inst"])
        used = self._leaf_names(node)
        self.assertIn("alt1", used)
        self.assertNotIn("x", used)
        self.assertEqual(payload["applied"], [
            {"op": "rebind", "scope": [], "name": "inst",
             "ports": {input_x: "alt1"}}])
        rebound = payload["subgraphs"]["bindings"][0]
        self.assertEqual(rebound["instanceId"], binding["instanceId"])
        self.assertEqual(rebound["ports"][input_x], "alt1")
        self.assertEqual(rebound["ports"][input_a], binding["ports"][input_a],
                         "unlisted ports stay bound")
        self.assertEqual(rebound["snapshotDigest"], sidx.binding_digest(node))
        self.assertNotEqual(rebound["snapshotDigest"], binding["snapshotDigest"])
        self._assert_binding_valid(rebound, payload["doc"])
        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertIsInstance(committed.get("handle"), str)
        self.assertEqual(state.bindings[0]["ports"][input_x], "alt1")
        undo = engine.restore(committed["handle"], "undo", 0)
        self.assertIs(undo.get("ok"), True, undo)
        self.assertEqual(state.bindings[0]["ports"][input_x], "x")
        redo = engine.restore(committed["handle"], "redo", 0)
        self.assertIs(redo.get("ok"), True, redo)
        self.assertEqual(state.bindings[0]["ports"][input_x], "alt1")
        # One partial update may carry several ports at once.
        expected_ports = dict(binding["ports"])
        expected_ports[input_x] = "alt2"
        expected_ports[input_a] = "gain"
        prepared = engine.prepare("edit", {"plan": [
            {"op": "rebind", "scope": [], "name": "inst",
             "ports": {input_x: "alt2", input_a: "gain"}},
        ]}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        self.assertEqual(prepared["payload"]["subgraphs"]["bindings"][0]["ports"],
                         expected_ports)
        self.assertEqual(prepared["payload"]["applied"], [
            {"op": "rebind", "scope": [], "name": "inst",
             "ports": {input_x: "alt2", input_a: "gain"}}])
        self._assert_binding_valid(
            prepared["payload"]["subgraphs"]["bindings"][0],
            prepared["payload"]["doc"])

    def test_rebind_noop_cannot_be_disguised_as_a_layout_change(self):
        state, engine, _ = self._make_bound(name="inst")
        port = self._port(state.bindings[0], sp.INPUT, "x")
        reply = engine.prepare("edit", {
            "plan": [{"op": "rebind", "name": "inst", "ports": {port: "x"}}],
            "layout": {"positions": {'["subgraph","inst"]': {"x": 4, "y": 5}}},
        }, 0)
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["errors"][0]["code"], "noop")

    def test_bound_instance_layout_position_is_an_outside_change(self):
        state, engine, _ = self._make_bound(name="inst")
        key = json.dumps(["subgraph", "inst"], ensure_ascii=False,
                         separators=(",", ":"))
        layout = {"positions": {key: {"x": 4.5, "y": -2}}, "edgeStyles": {}}
        prepared = engine.prepare("edit", {"layout": layout}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        self.assertEqual(prepared["layout"], layout)
        self.assertEqual(prepared["payload"]["applied"], [])
        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertNotIn("handle", committed)
        self.assertEqual(state.bindings,
                         prepared["payload"]["subgraphs"]["bindings"])
        # A plan step plus its outside layout position stays one atomic edit.
        combined = engine.prepare("edit", {"plan": [
            {"op": "describe", "kind": "module", "name": "inst",
             "description": "说明"}], "layout": layout}, 0)
        self.assertIs(combined.get("ok"), True, combined)
        self.assertEqual(combined["layout"], layout)
        self.assertIsInstance(engine.commit(combined["prepareId"]).get("handle"), str)
        self._assert_binding_valid(state.bindings[0], state.payload()["doc"])

    def test_bound_root_contained_by_another_lock_stays_locked(self):
        state, engine = self._nested_bound_state()
        snap = self._snap(state)
        outer_before = copy.deepcopy(state.payload()["doc"]["modules"]["outer"])
        outer_binding = copy.deepcopy(self._binding(state.bindings, path=[],
                                                    name="outer"))
        inner_binding = copy.deepcopy(self._binding(state.bindings,
                                                    path=["outer"], name="inst"))
        input_x = self._port(inner_binding, sp.INPUT, "x")
        cases = [
            ("describe inner root", {"plan": [
                {"op": "describe", "scope": ["outer"], "kind": "module",
                 "name": "inst", "description": "x"}]}),
            ("params module inner root", {"plan": [
                {"op": "params", "scope": ["outer"], "kind": "module",
                 "name": "inst", "value": {}}]}),
            ("params scope inner root", {"plan": [
                {"op": "params", "scope": ["outer", "inst"], "kind": "scope",
                 "value": {}}]}),
            ("rename inner root", {"plan": [
                {"op": "rename", "scope": ["outer"], "kind": "module",
                 "name": "inst", "to": "inst2"}]}),
            ("delete inner root", {"plan": [
                {"op": "delete_selection", "scope": ["outer"], "items": [
                    {"kind": "subgraph", "name": "inst"}]}]}),
            ("rebind inner root", {"plan": [
                {"op": "rebind", "scope": ["outer"], "name": "inst",
                 "ports": {input_x: "gain"}}]}),
            ("write inside inner root", {"plan": [
                {"op": "put", "scope": ["outer", "inst"], "kind": "variable",
                 "name": "v", "value": {"dtype": "float32"}}]}),
            ("rename bound outer variable", {"plan": [
                {"op": "rename", "kind": "variable", "name": "x", "to": "x2"}]}),
        ]
        for label, args in cases:
            with self.subTest(case=label):
                result = engine.prepare("edit", args, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result["status"], "rejected", (label, result))
                self.assertIn("locked", json.dumps(result, ensure_ascii=False),
                              (label, result))
                self._assert_unchanged(state, snap, label)

        # The outer binding also contains the inner lock, so it is an ancestor
        # of that locked instance: ancestor-targeting edits stay rejected for
        # both roots of this rare hand-built fixture.
        self.assertEqual(sorted(ai_commands._locked_roots(state)),
                         [("outer",), ("outer", "inst")])
        ancestor_cases = [
            ("describe outer root", {"plan": [
                {"op": "describe", "kind": "module", "name": "outer",
                 "description": "外层说明"}]}),
            ("rename outer root", {"plan": [
                {"op": "rename", "kind": "module", "name": "outer",
                 "to": "outer2"}]}),
            ("delete outer root", {"plan": [
                {"op": "delete_selection", "items": [
                    {"kind": "subgraph", "name": "outer"}]}]}),
        ]
        for label, args in ancestor_cases:
            with self.subTest(case=label):
                result = engine.prepare("edit", args, 0)
                self.assertIs(result.get("ok"), False, (label, result))
                self.assertEqual(result["status"], "rejected", (label, result))
                self.assertIn("locked", json.dumps(result, ensure_ascii=False),
                              (label, result))
                self._assert_unchanged(state, snap, label)
        # A root variable outside both locked roots is still editable.
        ok = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "top",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(ok.get("ok"), True, ok)
        self.assertIs(engine.commit(ok["prepareId"]).get("ok"), True)
        self.assertEqual(self._binding(state.bindings, path=["outer"],
                                       name="inst"), inner_binding)
        self.assertEqual(self._binding(state.bindings, path=[], name="outer"),
                         outer_binding)
        self.assertEqual(state.payload()["doc"]["modules"]["outer"], outer_before)

    def test_nested_ancestor_sibling_operations_still_allowed(self):
        state, engine, _ = self._make_bound(doc=OUTER, path=["outer"], name="inst")
        locked_node = copy.deepcopy(
            state.payload()["doc"]["modules"]["outer"]["modules"]["inst"])
        bindings_before = copy.deepcopy(state.bindings)
        plan = [
            {"op": "describe", "scope": ["outer"], "kind": "module", "name": "sib",
             "description": "sibling note"},
            {"op": "params", "scope": ["outer"], "kind": "module", "name": "sib",
             "value": {}},
            {"op": "param_defs", "scope": ["outer", "sib"],
             "value": {"width": {"type": "int", "default": 2}}},
            {"op": "put", "scope": ["outer"], "kind": "variable", "name": "sibvar",
             "value": {"dtype": "float32"}},
        ]
        prepared = engine.prepare("edit", {"plan": plan}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        self.assertIs(engine.commit(prepared["prepareId"]).get("ok"), True)
        outer = state.payload()["doc"]["modules"]["outer"]
        self.assertEqual(outer["modules"]["inst"], locked_node)
        self.assertEqual(state.bindings, bindings_before)
        self.assertEqual(outer["modules"]["sib"]["description"], "sibling note")
        self.assertEqual(outer["modules"]["sib"]["params"], {})
        self.assertEqual(outer["modules"]["sib"]["paramDefs"]["width"]["default"], 2)
        self.assertIn("sibvar", outer["variables"])

        # Group/release/delete only the unrelated sibling inside the ancestor.
        grouped = engine.prepare("edit", {"plan": [
            {"op": "group", "scope": ["outer"], "name": "G", "members": ["sib"]}]}, 0)
        self.assertIs(grouped.get("ok"), True, grouped)
        self.assertIs(engine.commit(grouped["prepareId"]).get("ok"), True)
        outer = state.payload()["doc"]["modules"]["outer"]
        self.assertEqual(outer["modules"]["inst"], locked_node)
        self.assertIn("sib", outer["modules"]["G"]["modules"])
        self.assertEqual(state.bindings, bindings_before)

        released = engine.prepare("edit", {"plan": [
            {"op": "release", "scope": ["outer"], "name": "G"}]}, 0)
        self.assertIs(released.get("ok"), True, released)
        self.assertIs(engine.commit(released["prepareId"]).get("ok"), True)
        outer = state.payload()["doc"]["modules"]["outer"]
        self.assertEqual(outer["modules"]["inst"], locked_node)
        self.assertIn("sib", outer["modules"])
        self.assertNotIn("G", outer["modules"])

        deleted = engine.prepare("edit", {"plan": [
            {"op": "delete_selection", "scope": ["outer"], "items": [
                {"kind": "subgraph", "name": "sib"},
                {"kind": "variable", "name": "sibvar"}]}]}, 0)
        self.assertIs(deleted.get("ok"), True, deleted)
        self.assertIs(engine.commit(deleted["prepareId"]).get("ok"), True)
        outer = state.payload()["doc"]["modules"]["outer"]
        self.assertEqual(outer["modules"]["inst"], locked_node)
        self.assertNotIn("sib", outer["modules"])
        self.assertNotIn("sibvar", outer["variables"])
        self.assertEqual(state.bindings, bindings_before)


    def test_insert_second_instance_appends_binding_and_keeps_existing(self):
        state, engine, first = self._make_bound(name="inst")
        first_binding = copy.deepcopy(state.bindings[0])
        first_node = copy.deepcopy(state.payload()["doc"]["modules"]["inst"])
        snap = self._snap(state)
        _, args = self._apply_args(engine, name="inst2",
                                   outputs={"y": "y2", "z": "z2"})
        prepared = engine.prepare("insert.apply", args, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        self.assertEqual(len(prepared["payload"]["subgraphs"]["bindings"]), 2)
        self.assertEqual(prepared["payload"]["subgraphs"]["bindings"][0], first_binding)
        committed = engine.commit(prepared["prepareId"])
        self.assertIs(committed.get("ok"), True, committed)
        self.assertEqual(len(state.bindings), 2)
        self.assertEqual(state.bindings[0], first_binding)
        self.assertEqual(state.payload()["doc"]["modules"]["inst"], first_node)
        self.assertIn("inst2", state.payload()["doc"]["modules"])
        self.assertIsInstance(committed.get("handle"), str)
        self.assertNotEqual(committed["handle"], first["handle"])
        self.assertEqual(len(state.bindings), 2)
        self.assertIn("inst2", state.payload()["doc"]["modules"])

    # -- applied details for frontend layout migration ----------------------

    def test_applied_details_for_rename_group_release_delete(self):
        state, engine = self._fresh(CHAIN)
        # rename module + variable (frontend migrates layout keys from applied).
        prepared = engine.prepare("edit", {"plan": [
            {"op": "rename", "kind": "module", "name": "first", "to": "first2"},
            {"op": "rename", "kind": "variable", "name": "mid", "to": "mid2"},
        ]}, 0)
        self.assertIs(prepared.get("ok"), True, prepared)
        self.assertEqual(prepared["payload"]["applied"], [
            {"op": "rename", "kind": "module", "scope": [], "name": "first", "to": "first2"},
            {"op": "rename", "kind": "variable", "scope": [], "name": "mid", "to": "mid2",
             "rewritten": 2},
        ])
        self.assertIs(engine.commit(prepared["prepareId"]).get("ok"), True)
        # group first2+second with private mid2.
        grouped = engine.prepare("edit", {"plan": [
            {"op": "group", "name": "G", "members": ["first2", "second"],
             "private": ["mid2"]}]}, 0)
        self.assertIs(grouped.get("ok"), True, grouped)
        applied = grouped["payload"]["applied"]
        self.assertEqual(applied, [{"op": "group", "scope": [], "name": "G",
                                    "members": ["first2", "second"], "private": ["mid2"]}])
        self.assertIs(engine.commit(grouped["prepareId"]).get("ok"), True)
        # release G: moved names + renamed maps are present.
        released = engine.prepare("edit", {"plan": [{"op": "release", "name": "G"}]}, 0)
        self.assertIs(released.get("ok"), True, released)
        entry = released["payload"]["applied"][0]
        self.assertEqual(entry["op"], "release")
        self.assertEqual(entry["scope"], [])
        self.assertEqual(entry["name"], "G")
        self.assertEqual(set(entry["movedModules"]), {"first2", "second"})
        self.assertEqual(entry["movedVariables"], ["mid2"])
        self.assertIn("renamedVariables", entry)
        self.assertIn("renamedModules", entry)
        self.assertIs(engine.commit(released["prepareId"]).get("ok"), True)
        # strict delete_selection applied entry + delete_selection blocked variant.
        deleted = engine.prepare("edit", {"plan": [
            {"op": "delete_selection", "items": [
                {"kind": "module", "name": "first2"},
                {"kind": "module", "name": "second"},
                {"kind": "variable", "name": "mid2"}]}]}, 0)
        self.assertIs(deleted.get("ok"), True, deleted)
        self.assertEqual(deleted["payload"]["applied"], [
            {"op": "delete_selection", "scope": [], "items": [
                {"kind": "module", "name": "first2"},
                {"kind": "module", "name": "second"},
                {"kind": "variable", "name": "mid2"}]}])
        self.assertIs(engine.commit(deleted["prepareId"]).get("ok"), True)
        self.assertNotIn("mid2", state.payload()["doc"]["variables"])

    def test_delete_selection_blocked_by_remaining_reader_is_rejected(self):
        state, engine = self._fresh(CHAIN)
        snap = self._snap(state)
        result = engine.prepare("edit", {"plan": [
            {"op": "delete_selection", "items": [
                {"kind": "module", "name": "first"},
                {"kind": "variable", "name": "mid"}]}]}, 0)
        self.assertIs(result.get("ok"), False, result)
        self.assertEqual(result["status"], "rejected")
        blob = json.dumps(result, ensure_ascii=False)
        self.assertIn("mid", blob)
        self.assertIn("引用", blob)
        self.assertIn("请先", blob)
        self._assert_unchanged(state, snap, "blocked delete_selection")

    def test_edit_commit_reuses_prepared_document_without_reapplying_plan(self):
        graph = ai_commands._load_graph_module()
        original = graph.apply_plan
        calls = []

        def counting(doc, plan, meta=None):
            calls.append(1)
            return original(doc, plan, meta)

        graph.apply_plan = counting
        try:
            prepared = self.engine.prepare("edit", {"plan": [
                {"op": "put", "kind": "variable", "name": "cached",
                 "value": {"dtype": "float32"}}]}, 0)
            self.assertIs(prepared.get("ok"), True, prepared)
            self.assertEqual(len(calls), 1, "prepare runs apply_plan exactly once")
            candidate_document = self.engine._candidate["after_document"]
            committed = self.engine.commit(prepared["prepareId"])
            self.assertIs(committed.get("ok"), True, committed)
            self.assertEqual(len(calls), 1, "commit must not re-run apply_plan")
            self.assertIs(self.state.document, candidate_document,
                          "commit adopts the already validated candidate Document")
            self.assertIn("cached", self.state.payload()["doc"]["variables"])
        finally:
            graph.apply_plan = original

    def test_restore_compares_canonical_digests_after_reordered_json(self):
        state, engine, committed = self._make_bound(name="inst")
        handle = committed["handle"]
        doc = state.payload()["doc"]
        # Simulate a JS JSON round-trip with a different key order in both the
        # document and the bindings: semantically the same current side.
        reordered = {"modules": doc["modules"], "version": doc["version"],
                     "variables": doc["variables"]}
        state.text = json.dumps(reordered, ensure_ascii=False, separators=(",", ":"))
        state.bindings = [dict(reversed(list(item.items()))) for item in state.bindings]
        undo = engine.restore(handle, "undo", 0)
        self.assertIs(undo.get("ok"), True, undo)
        self.assertEqual(state.payload()["doc"], TARGET)
        self.assertEqual(state.bindings, [])

    def test_handles_are_bounded_fifo_and_oldest_is_evicted(self):
        self.assertEqual(LiveCommands.MAX_HANDLES, 50,
                         "trusted snapshot retention must match the page history cap")
        engine = self.engine
        engine.MAX_HANDLES = 3
        handles = []
        for number in range(1, 5):
            _, args = self._apply_args(
                engine, name="h%d" % number,
                outputs={"y": "yo%d" % number, "z": "zo%d" % number})
            prepared = engine.prepare("insert.apply", args, 0)
            self.assertIs(prepared.get("ok"), True, prepared)
            committed = engine.commit(prepared["prepareId"])
            self.assertIs(committed.get("ok"), True, committed)
            handles.append(committed["handle"])
            self.assertLessEqual(len(engine._handles), 3,
                                 "full before/after snapshots must not grow without bound")
        self.assertEqual(len(engine._handles), 3)
        self.assertNotIn(handles[0], engine._handles)
        self.assertEqual(engine.restore(handles[0], "undo", 0)["status"], "stale")
        # The newest handle is still usable; eviction does not freeze or break restore.
        self.assertIs(engine.restore(handles[-1], "undo", 0).get("ok"), True)
        self.assertNotIn("h4", self.state.payload()["doc"]["modules"])


    def test_fork_commit_invalidates_undone_redo_handles(self):
        state, engine, committed = self._make_bound(name="inst")
        handle = committed["handle"]
        undo = engine.restore(handle, "undo", 0)
        self.assertIs(undo.get("ok"), True, undo)
        self.assertIn(handle, engine._handles)
        before_fork = copy.deepcopy(state.payload()["doc"])
        fork = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "fork",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(fork.get("ok"), True, fork)
        self.assertIs(engine.commit(fork["prepareId"]).get("ok"), True)
        self.assertNotIn(handle, engine._handles,
                         "a new edit after undo forks history and drops old redo handles")
        # Even when the page then undoes its own fork (old before side again),
        # the old redo handle cannot be resurrected.
        state.replace(before_fork)
        self.assertEqual(engine.restore(handle, "redo", 0)["status"], "stale")
        self.assertEqual(state.payload()["doc"], before_fork)

    def test_fork_does_not_drop_linear_undo_handles(self):
        state, engine, first = self._make_bound(name="inst1")
        _, args = self._apply_args(engine, name="inst2",
                                   outputs={"y": "y2", "z": "z2"})
        prepared2 = engine.prepare("insert.apply", args, 0)
        self.assertIs(prepared2.get("ok"), True, prepared2)
        committed2 = engine.commit(prepared2["prepareId"])
        self.assertIs(committed2.get("ok"), True, committed2)
        second_handle = committed2["handle"]
        self.assertIs(engine.restore(second_handle, "undo", 0).get("ok"), True)
        # A fork now drops only the undone second handle; the earlier linear
        # undo entry (first handle) survives.
        fork = engine.prepare("edit", {"plan": [
            {"op": "put", "kind": "variable", "name": "fork",
             "value": {"dtype": "float32"}}]}, 0)
        self.assertIs(engine.commit(fork["prepareId"]).get("ok"), True)
        self.assertNotIn(second_handle, engine._handles)
        self.assertIn(first["handle"], engine._handles)


    # -- graph loader -------------------------------------------------------

    def test_graph_loader_uses_fixed_worktree_scripts_only(self):
        module = ai_commands._load_graph_module()
        expected = (ROOT / ".agents" / "skills" / "variai-edit" / "scripts"
                    / "variai_graph.py").resolve()
        self.assertEqual(Path(module.__file__).resolve(), expected)
        self.assertEqual(ai_commands._GRAPH_MODULE_SOURCE, "worktree")

    def test_graph_loader_ignores_earlier_external_fake_on_sys_path(self):
        import importlib.util
        fake_dir = self.root / "fake-installed-skill"
        fake_dir.mkdir()
        (fake_dir / "variai_graph.py").write_text(
            "raise RuntimeError('external installed skill must not be loaded')\n",
            encoding="utf-8")
        old_graph = ai_commands._GRAPH_MODULE
        old_source = ai_commands._GRAPH_MODULE_SOURCE
        saved_modules = {name: sys.modules.get(name) for name in ai_commands._GRAPH_DEPENDENCIES}
        old_path = list(sys.path)
        try:
            ai_commands._GRAPH_MODULE = None
            for name in ai_commands._GRAPH_DEPENDENCIES:
                sys.modules.pop(name, None)
            sys.path.insert(0, str(fake_dir))
            module = ai_commands._load_graph_module()
            expected = (ROOT / ".agents" / "skills" / "variai-edit" / "scripts"
                        / "variai_graph.py").resolve()
            self.assertEqual(Path(module.__file__).resolve(), expected)
            self.assertEqual(ai_commands._GRAPH_MODULE_SOURCE, "worktree")
        finally:
            sys.path[:] = old_path
            for name in ai_commands._GRAPH_DEPENDENCIES:
                if saved_modules.get(name) is not None:
                    sys.modules[name] = saved_modules[name]
                else:
                    sys.modules.pop(name, None)
            ai_commands._GRAPH_MODULE = old_graph
            ai_commands._GRAPH_MODULE_SOURCE = old_source


if __name__ == "__main__":
    unittest.main(verbosity=2)
