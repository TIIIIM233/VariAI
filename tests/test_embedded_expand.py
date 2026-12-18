"""Instance-level embedded variable overrides, defaults and upgrade preservation."""

from __future__ import annotations

import copy
import json
import unittest

from vari_ai import embedded as ev
from vari_ai import subgraph_expand as sx
from vari_ai import subgraph_ports as sp
from vari_ai.document import Document


# --- fixtures ---------------------------------------------------------------


def _embed_snapshot(w=None, *, w_name="W", w_embedded="W", w_description=None,
                    x_shape=(1,), x_dtype="float32", nested=False, pin_mid=False):
    """A snapshot whose body has an embedded W and an ordinary input X."""
    w = copy.deepcopy(w if w is not None else {"dtype": "float32", "shape": [2, 3]})
    w_shape = list(w.get("shape", []))
    out_shape = w_shape or [1]
    w_body = {"dtype": w["dtype"]}
    if "shape" in w:
        w_body["shape"] = w_shape
    if w_embedded is not None:
        w_body["embedded"] = w_embedded
    if w_description is not None:
        w_body["description"] = w_description
    mid = {"dtype": w["dtype"]}
    if pin_mid:
        mid["shape"] = out_shape
    variables = {"mid": mid, w_name: w_body}
    body_modules = {
        "scale": {"op": "mul", "inputs": ["in0", w_name], "outputs": ["mid"]},
        "bias": {"op": "add", "inputs": ["mid", w_name], "outputs": ["out0"]},
    }
    if nested:
        body_modules["inner_call"] = {
            "variables": {
                "W": {"dtype": "float32", "shape": [8, 8], "embedded": "W"},
                "inner_mid": {"dtype": "float32", "shape": [8, 8]},
                "inner_out": {"dtype": "float32", "shape": [8, 8]},
            },
            "modules": {
                "s0": {"op": "add", "inputs": ["W", "W"], "outputs": ["inner_mid"]},
                "s1": {"op": "mul", "inputs": ["inner_mid", "in0"], "outputs": ["inner_out"]},
            },
        }
    return {
        "version": 2,
        "variables": {
            "in0": {"dtype": x_dtype, "shape": list(x_shape)},
            "out0": {"dtype": w["dtype"], "shape": out_shape},
        },
        "modules": {"body": {"variables": variables, "modules": body_modules}},
    }


def _embed_candidates(w=None, *, x_shape=(1,), x_dtype="float32"):
    w = copy.deepcopy(w if w is not None else {"dtype": "float32", "shape": [2, 3]})
    return [
        {"key": "X", "direction": "input", "placeholder": "in0", "dtype": x_dtype,
         "shape": list(x_shape), "uses": ["modules.body.modules.scale.inputs[0]"],
         "defaultName": "X"},
        {"key": "Y", "direction": "output", "placeholder": "out0", "dtype": w["dtype"],
         "shape": list(w.get("shape", [1])), "uses": ["modules.body.modules.bias.outputs[0]"],
         "defaultName": "Y"},
    ]


def _w_only_snapshot(dtype="float32", shape=(2, 3)):
    """A W-only module with one output, so dtype changes have no other tether."""
    return {
        "version": 2,
        "variables": {"out0": {"dtype": dtype, "shape": list(shape)}},
        "modules": {
            "body": {
                "variables": {
                    "W": {"dtype": dtype, "shape": list(shape), "embedded": "W"},
                },
                "modules": {
                    "emit": {"op": "add", "inputs": ["W", "W"], "outputs": ["out0"]},
                },
            }
        },
    }


def _w_only_candidates(dtype="float32", shape=(2, 3)):
    return [
        {"key": "Y", "direction": "output", "placeholder": "out0", "dtype": dtype,
         "shape": list(shape), "uses": ["modules.body.modules.emit.outputs[0]"],
         "defaultName": "Y"},
    ]


def _external_w_snapshot():
    """v1-style snapshot where W is an ordinary external input, not embedded."""
    return {
        "version": 2,
        "variables": {
            "in0": {"dtype": "float32", "shape": [1]},
            "in1": {"dtype": "float32", "shape": [2, 3]},
            "out0": {"dtype": "float32", "shape": [2, 3]},
        },
        "modules": {
            "body": {
                "variables": {"mid": {"dtype": "float32"}},
                "modules": {
                    "scale": {"op": "mul", "inputs": ["in0", "in1"], "outputs": ["mid"]},
                    "bias": {"op": "add", "inputs": ["mid", "in1"], "outputs": ["out0"]},
                },
            }
        },
    }


def _external_w_candidates():
    return [
        {"key": "X", "direction": "input", "placeholder": "in0", "dtype": "float32",
         "shape": [1], "uses": ["modules.body.modules.scale.inputs[0]"], "defaultName": "X"},
        {"key": "W", "direction": "input", "placeholder": "in1", "dtype": "float32",
         "shape": [2, 3], "uses": ["modules.body.modules.scale.inputs[1]",
                                   "modules.body.modules.bias.inputs[1]"], "defaultName": "W"},
        {"key": "Y", "direction": "output", "placeholder": "out0", "dtype": "float32",
         "shape": [2, 3], "uses": ["modules.body.modules.bias.outputs[0]"], "defaultName": "Y"},
    ]


def _plain_v2_snapshot():
    """v2 target that no longer embeds or consumes W at all."""
    return {
        "version": 2,
        "variables": {
            "in0": {"dtype": "float32", "shape": [1]},
            "out0": {"dtype": "float32", "shape": [1]},
        },
        "modules": {
            "body": {
                "variables": {"mid": {"dtype": "float32", "shape": [1]}},
                "modules": {
                    "twice": {"op": "add", "inputs": ["in0", "in0"], "outputs": ["mid"]},
                    "emit": {"op": "add", "inputs": ["mid", "mid"], "outputs": ["out0"]},
                },
            }
        },
    }


def _plain_v2_candidates():
    return [
        {"key": "X", "direction": "input", "placeholder": "in0", "dtype": "float32",
         "shape": [1], "uses": ["modules.body.modules.twice.inputs[0]",
                                 "modules.body.modules.twice.inputs[1]"], "defaultName": "X"},
        {"key": "Y", "direction": "output", "placeholder": "out0", "dtype": "float32",
         "shape": [1], "uses": ["modules.body.modules.emit.outputs[0]"], "defaultName": "Y"},
    ]


def _record(snapshot, candidates, *, version=1, previous=None):
    ops = sx.collect_ops(snapshot)
    previous_record, previous_pids = previous if previous else (None, {})
    by_key = {candidate["key"]: candidate for candidate in candidates}
    inputs = [{"key": c["key"], "name": c["defaultName"]}
              for c in candidates if c["direction"] == "input"]
    outputs = [{"key": c["key"], "name": c["defaultName"]}
               for c in candidates if c["direction"] == "output"]
    seed = sp.content_digest(snapshot, [], ops) + f":v{version}"
    port_map = None
    if previous_record is not None:
        port_map = {key: pid for key, pid in previous_pids.items() if key in by_key}
    built = sp.build_interface(
        candidates, seed=seed, inputs=inputs, outputs=outputs,
        previous_ports=previous_record["interface"] if previous_record else None,
        port_map=port_map,
    )
    interface = built["interface"]
    definition = {"snapshot": snapshot, "interface": interface, "dependencies": [], "ops": ops}
    record = {
        "version": version,
        "definitionDigest": sp.definition_digest(definition),
        "semanticDigest": sp.semantic_digest(definition, built["port_origins"]),
        "snapshot": snapshot,
        "interface": interface,
        "dependencies": [],
        "ops": ops,
    }
    key_by_placeholder = {c["placeholder"]: c["key"] for c in candidates}
    pids = {}
    for list_key in ("inputs", "outputs"):
        for port in interface[list_key]:
            pids[key_by_placeholder[port["placeholder"]]] = port["portId"]
    return record, pids


def _records():
    return _record(_embed_snapshot(), _embed_candidates())


def _parent(x_dtype="float32"):
    return {
        "version": 2,
        "variables": {"x": {"dtype": x_dtype, "shape": [1]}},
        "modules": {},
    }


def _specs(pids, mapping):
    return {pids[key]: value for key, value in mapping.items()}


def _insert(records=None, parent=None, *, embedded_values=None, name="blk"):
    v1, pids = records if records is not None else _records()
    plan = sx.plan_insert(
        parent if parent is not None else _parent(), [], name, v1,
        _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
        embedded_values=embedded_values,
    )
    return v1, pids, plan


def _binding(record, ports, *, name="blk"):
    return {
        "instanceId": "inst_0123456789ab",
        "moduleId": "mod_0123456789ab",
        "version": record["version"],
        "definitionDigest": record["definitionDigest"],
        "snapshotDigest": "0" * 64,
        "path": [],
        "name": name,
        "ports": dict(ports),
        "portOrder": [],
        "moduleName": "Scale",
        "category": "test",
    }


def _codes(plan):
    return [item["code"] for item in plan["issues"]]


class EmbeddedVariablesTests(unittest.TestCase):
    def test_reads_direct_layer_stable_keys_and_omits_absent_shape(self):
        node = {
            "variables": {
                "W_local": {
                    "dtype": "float32", "shape": ["2 + 3", "B"],
                    "embedded": "W", "description": "weights",
                },
                "b": {"dtype": "float32", "embedded": "b"},
                "plain": {"dtype": "float32", "shape": [1]},
            },
            "modules": {
                "inner": {
                    "variables": {"K": {"dtype": "int64", "shape": [9], "embedded": "K"}},
                    "modules": {},
                }
            },
        }
        self.assertEqual(
            ev.embedded_variables(node),
            {"W": {"dtype": "float32", "shape": [5, "B"]}, "b": {"dtype": "float32"}},
        )

    def test_embedded_variables_returns_fresh_copies(self):
        node = {"variables": {"W": {"dtype": "float32", "shape": [2, 3], "embedded": "W"}},
                "modules": {}}
        values = ev.embedded_variables(node)
        values["W"]["shape"].append(99)
        self.assertEqual(node["variables"]["W"]["shape"], [2, 3])

    def test_duplicate_stable_key_in_one_layer_is_rejected(self):
        node = {
            "variables": {
                "a": {"dtype": "float32", "embedded": "W"},
                "b": {"dtype": "float32", "embedded": "W"},
            },
            "modules": {},
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            ev.embedded_variables(node)
        codes = [item["code"] for item in ctx.exception.issues]
        self.assertIn("embedded", codes)
        self.assertIn("W", str(ctx.exception))

    def test_bad_markers_dtypes_and_shapes_are_located(self):
        cases = [
            ({"variables": {"a": {"dtype": "float32", "embedded": ""}}, "modules": {}},
             "variables.a.embedded", "embedded"),
            ({"variables": {"a": {"dtype": "float32", "embedded": 3}}, "modules": {}},
             "variables.a.embedded", "embedded"),
            ({"variables": {"a": {"dtype": "float32", "embedded": "not valid"}}, "modules": {}},
             "variables.a.embedded", "embedded"),
            ({"variables": {"a": {"dtype": "", "embedded": "W"}}, "modules": {}},
             "variables.a.dtype", "embedded-invalid"),
            ({"variables": {"a": {"dtype": "float32", "shape": "bad", "embedded": "W"}},
              "modules": {}}, "variables.a.shape", "embedded-invalid"),
            ({"variables": {"a": {"dtype": "float32", "shape": [1, -2], "embedded": "W"}},
              "modules": {}}, "variables.a.shape[1]", "embedded-invalid"),
        ]
        for node, path, code in cases:
            with self.subTest(path=path):
                with self.assertRaises(sp.SubgraphError) as ctx:
                    ev.embedded_variables(node)
                issue = ctx.exception.issues[0]
                self.assertEqual((issue["path"], issue["code"]), (path, code))


class ApplyEmbeddedValuesTests(unittest.TestCase):
    @staticmethod
    def _node():
        return {
            "variables": {
                "W_local": {"dtype": "float32", "shape": [2, 3], "embedded": "W",
                            "description": "weights"},
                "b": {"dtype": "float32", "embedded": "b"},
                "plain": {"dtype": "int64", "shape": [1]},
            },
            "modules": {
                "inner": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [8, 8], "embedded": "W"},
                        "k": {"dtype": "float32", "shape": [8, 8]},
                    },
                    "modules": {},
                }
            },
        }

    @staticmethod
    def _defaults():
        return {"W": {"dtype": "float32", "shape": [2, 3]}, "b": {"dtype": "float32"}}

    def test_replaces_dtype_and_shape_and_keeps_other_fields(self):
        node, nested = self._node(), None
        nested = copy.deepcopy(node["modules"])
        ev.apply_embedded_values(node, {"W": {"dtype": "float64", "shape": [4, 5]}},
                                 self._defaults())
        self.assertEqual(node["variables"]["W_local"], {
            "dtype": "float64", "shape": [4, 5], "embedded": "W",
            "description": "weights",
        })
        self.assertEqual(node["variables"]["b"],
                         {"dtype": "float32", "embedded": "b"})
        self.assertEqual(node["variables"]["plain"],
                         {"dtype": "int64", "shape": [1]})
        self.assertEqual(node["modules"], nested)

    def test_missing_shape_clears_declaration_and_null_restores_default(self):
        node = self._node()
        ev.apply_embedded_values(node, {"W": {"dtype": "float64"}}, self._defaults())
        self.assertEqual(node["variables"]["W_local"], {
            "dtype": "float64", "embedded": "W", "description": "weights",
        })
        self.assertEqual(ev.embedded_variables(node), {
            "W": {"dtype": "float64"}, "b": {"dtype": "float32"},
        })
        ev.apply_embedded_values(node, {"W": None, "b": {"dtype": "int64"}},
                                 self._defaults())
        self.assertEqual(node["variables"]["W_local"], {
            "dtype": "float32", "shape": [2, 3], "embedded": "W",
            "description": "weights",
        })
        self.assertEqual(node["variables"]["b"], {"dtype": "int64", "embedded": "b"})
        ev.apply_embedded_values(node, {"b": None}, self._defaults())
        self.assertEqual(node["variables"]["b"], {"dtype": "float32", "embedded": "b"})

    def test_unknown_key_rejects_the_whole_batch_without_mutation(self):
        node = self._node()
        before = copy.deepcopy(node)
        with self.assertRaises(sp.SubgraphError) as ctx:
            ev.apply_embedded_values(
                node,
                {"W": {"dtype": "float32", "shape": [9, 9]}, "Nope": None},
                self._defaults(),
            )
        self.assertEqual(node, before)
        issue = ctx.exception.issues[0]
        self.assertEqual((issue["path"], issue["code"]), ("embeddedValues.Nope", "embedded-unknown"))
        self.assertIn("Nope", issue["message"])
        self.assertEqual(len(ctx.exception.issues), 1)

    def test_invalid_dtype_shape_and_extra_fields_are_all_reported(self):
        node = self._node()
        before = copy.deepcopy(node)
        values = {
            "W": {"dtype": "bad dtype", "shape": [1, -2]},
            "b": {"dtype": 7, "shape": "nope"},
            "Nope": None,
            "plain": {"dtype": "float32"},
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            ev.apply_embedded_values(node, values, self._defaults())
        self.assertEqual(node, before)
        located = {(item["path"], item["code"]) for item in ctx.exception.issues}
        self.assertEqual(located, {
            ("embeddedValues.W.dtype", "embedded-invalid"),
            ("embeddedValues.W.shape[1]", "embedded-invalid"),
            ("embeddedValues.b.dtype", "embedded-invalid"),
            ("embeddedValues.b.shape", "embedded-invalid"),
            ("embeddedValues.Nope", "embedded-unknown"),
            ("embeddedValues.plain", "embedded-unknown"),
        })

    def test_non_object_values_and_unknown_value_fields_fail(self):
        node = self._node()
        before = copy.deepcopy(node)
        with self.assertRaises(sp.SubgraphError) as ctx:
            ev.apply_embedded_values(node, {"W": 3}, self._defaults())
        self.assertEqual(ctx.exception.issues[0]["path"], "embeddedValues.W")
        self.assertEqual(ctx.exception.issues[0]["code"], "embedded-invalid")
        with self.assertRaises(sp.SubgraphError) as ctx:
            ev.apply_embedded_values(
                node, {"W": {"dtype": "float32", "description": "x"}}, self._defaults()
            )
        self.assertEqual(ctx.exception.issues[0]["path"], "embeddedValues.W.description")
        self.assertEqual(ctx.exception.issues[0]["code"], "embedded-invalid")
        self.assertEqual(node, before)

    def test_default_key_without_a_candidate_declaration_fails(self):
        node = self._node()
        before = copy.deepcopy(node)
        with self.assertRaises(sp.SubgraphError) as ctx:
            ev.apply_embedded_values(node, {"ghost": None},
                                     {"ghost": {"dtype": "float32"}})
        self.assertEqual(node, before)
        issue = ctx.exception.issues[0]
        self.assertEqual(issue["path"], "embeddedValues.ghost")
        self.assertEqual(issue["code"], "embedded-invalid")

    def test_non_mapping_values_are_rejected(self):
        node = self._node()
        before = copy.deepcopy(node)
        with self.assertRaises(sp.SubgraphError) as ctx:
            ev.apply_embedded_values(node, ["W"], self._defaults())
        self.assertEqual(node, before)
        self.assertEqual(ctx.exception.issues[0]["path"], "embeddedValues")
        self.assertEqual(ctx.exception.issues[0]["code"], "embedded-invalid")


class PlanInsertEmbeddedTests(unittest.TestCase):
    def test_default_insert_keeps_published_default_and_hides_binding(self):
        v1, pids = _records()
        snapshot_before = copy.deepcopy(v1["snapshot"])
        parent = _parent()
        before = copy.deepcopy(parent)
        plan = sx.plan_insert(
            parent, [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(parent, before)
        self.assertEqual(v1["snapshot"], snapshot_before)
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [2, 3]}})
        self.assertEqual(set(plan["binding_ports"]), {pids["X"], pids["Y"]})
        self.assertEqual(sorted(plan["binding_ports"].values()), ["x", "y_out"])
        inst = plan["doc"]["modules"]["blk"]
        self.assertEqual(inst["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [2, 3], "embedded": "W"})
        self.assertNotIn("W", plan["doc"]["variables"])
        reloaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(json.loads(reloaded.dump()), plan["doc"])
        self.assertEqual(reloaded.shapes()["y_out"], (2, 3))

    def test_override_keeps_description_and_embedded_marker(self):
        v1, pids = _record(_embed_snapshot(w_description="learned weights"),
                           _embed_candidates())
        plan = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values={"W": {"dtype": "float32", "shape": [4, 5]}},
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [4, 5]}})
        inst = plan["doc"]["modules"]["blk"]
        self.assertEqual(inst["variables"]["blk__W"], {
            "dtype": "float32", "shape": [4, 5], "embedded": "W",
            "description": "learned weights",
        })
        reloaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(reloaded.shapes()["y_out"], (4, 5))

    def test_stable_key_is_not_the_actual_variable_name(self):
        v1, pids = _record(_embed_snapshot(w_name="W_inner"), _embed_candidates())
        plan = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values={"W": {"dtype": "float32", "shape": [6, 7]}},
        )
        self.assertTrue(plan["ok"], plan["issues"])
        inst = plan["doc"]["modules"]["blk"]
        self.assertEqual(inst["variables"]["blk__W_inner"],
                         {"dtype": "float32", "shape": [6, 7], "embedded": "W"})
        self.assertNotIn("W", inst["variables"])
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [6, 7]}})

    def test_plain_local_variable_is_not_an_embedded_key(self):
        v1, pids = _record(_embed_snapshot(w_embedded=None), _embed_candidates())
        plan = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"], {})
        bad = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values={"W": {"dtype": "float32", "shape": [4, 5]}},
        )
        self.assertFalse(bad["ok"])
        self.assertIsNone(bad["doc"])
        self.assertEqual(_codes(bad), ["embedded-unknown"])
        self.assertEqual(bad["issues"][0]["path"], "embeddedValues.W")

    def test_unknown_key_is_atomic_and_keeps_reported_defaults(self):
        v1, pids = _records()
        plan = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values={"W": {"dtype": "float32", "shape": [4, 5]},
                             "Nope": {"dtype": "float32"}},
        )
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertEqual(_codes(plan), ["embedded-unknown"])
        self.assertEqual(plan["issues"][0]["path"], "embeddedValues.Nope")
        self.assertIn("Nope", plan["issues"][0]["message"])
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [2, 3]}})

    def test_invalid_values_are_atomic_and_do_not_mutate_version(self):
        v1, pids = _records()
        snapshot_before = copy.deepcopy(v1["snapshot"])
        parent = _parent()
        before = copy.deepcopy(parent)
        plan = sx.plan_insert(
            parent, [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values={"W": {"dtype": "not a dtype", "shape": [2, -1]}},
        )
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertEqual(set(_codes(plan)), {"embedded-invalid"})
        self.assertEqual(
            {item["path"] for item in plan["issues"]},
            {"embeddedValues.W.dtype", "embeddedValues.W.shape[1]"},
        )
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [2, 3]}})
        self.assertEqual(parent, before)
        self.assertEqual(v1["snapshot"], snapshot_before)

    def test_null_restores_default_and_non_mapping_values_fail(self):
        v1, pids = _records()
        plan = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values={"W": None},
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["doc"]["modules"]["blk"]["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [2, 3], "embedded": "W"})
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [2, 3]}})
        bad = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values=["W"],
        )
        self.assertFalse(bad["ok"])
        self.assertIsNone(bad["doc"])
        self.assertEqual(bad["issues"][0]["path"], "embeddedValues")
        self.assertEqual(bad["issues"][0]["code"], "embedded-invalid")

    def test_missing_binding_still_reports_effective_embedded_values(self):
        v1, pids = _records()
        plan = sx.plan_insert(
            _parent(), [], "blk", v1, {},
            embedded_values={"W": {"dtype": "float32", "shape": [4, 5]}},
        )
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertIn("binding-missing", _codes(plan))
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [4, 5]}})

    def test_nested_embedded_variables_are_not_affected(self):
        v1, pids = _record(_embed_snapshot(nested=True), _embed_candidates())
        plan = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values={"W": {"dtype": "float32", "shape": [4, 5]}},
        )
        self.assertTrue(plan["ok"], plan["issues"])
        inst = plan["doc"]["modules"]["blk"]
        self.assertEqual(inst["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [4, 5], "embedded": "W"})
        inner = inst["modules"]["inner_call"]["variables"]
        inner_w = [body for body in inner.values() if body.get("embedded") == "W"]
        self.assertEqual(inner_w, [{"dtype": "float32", "shape": [8, 8], "embedded": "W"}])
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [4, 5]}})
        reloaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(reloaded.shapes()["y_out"], (4, 5))


class PlanUpgradeEmbeddedTests(unittest.TestCase):
    def _upgrade(self, *, override=None, version2=None, pin_mid=False):
        v1, pids = _records()
        values = {"W": override} if override is not None else None
        _, _, inserted = _insert((v1, pids), embedded_values=values)
        self.assertTrue(inserted["ok"], inserted["issues"])
        doc1 = inserted["doc"]
        binding = _binding(v1, inserted["binding_ports"])
        w2 = version2 if version2 is not None else {"dtype": "float32", "shape": [4, 5]}
        v2, pids2 = _record(
            _embed_snapshot(w2, pin_mid=pin_mid), _embed_candidates(w2),
            version=2, previous=(v1, pids),
        )
        self.assertEqual(pids2, pids)
        plan = sx.plan_upgrade(doc1, [], "blk", binding, v1, v2, {})
        return v1, pids, doc1, binding, v2, plan

    def test_unoverridden_default_follows_new_version_default(self):
        v1, pids, doc1, binding, v2, plan = self._upgrade()
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [4, 5]}})
        inst = plan["doc"]["modules"]["blk"]
        self.assertEqual(inst["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [4, 5], "embedded": "W"})
        reloaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(reloaded.shapes()["y_out"], (4, 5))
        self.assertEqual(plan["changes"]["embedded"], [{
            "key": "W", "status": "default-changed", "overridden": False,
            "from": {"dtype": "float32", "shape": [2, 3]},
            "to": {"dtype": "float32", "shape": [4, 5]},
            "default": {"dtype": "float32", "shape": [4, 5]},
        }])

    def test_explicitly_written_old_default_is_not_a_real_override(self):
        v1, pids = _records()
        _, _, inserted = _insert((v1, pids),
                                 embedded_values={"W": {"dtype": "float32", "shape": [2, 3]}})
        self.assertTrue(inserted["ok"], inserted["issues"])
        binding = _binding(v1, inserted["binding_ports"])
        w2 = {"dtype": "float32", "shape": [4, 5]}
        v2, pids2 = _record(_embed_snapshot(w2), _embed_candidates(w2),
                            version=2, previous=(v1, pids))
        plan = sx.plan_upgrade(inserted["doc"], [], "blk", binding, v1, v2, {})
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"], {"W": w2})
        self.assertEqual(plan["changes"]["embedded"][0]["status"], "default-changed")

    def test_real_shape_override_is_preserved(self):
        override = {"dtype": "float32", "shape": [6, 7]}
        v1, pids, doc1, binding, v2, plan = self._upgrade(override=override)
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"], {"W": override})
        inst = plan["doc"]["modules"]["blk"]
        self.assertEqual(inst["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [6, 7], "embedded": "W"})
        reloaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(reloaded.shapes()["y_out"], (6, 7))
        self.assertEqual(plan["changes"]["embedded"], [{
            "key": "W", "status": "override-kept", "overridden": True,
            "from": {"dtype": "float32", "shape": [2, 3]},
            "to": override,
            "default": {"dtype": "float32", "shape": [4, 5]},
        }])

    def test_unchanged_default_is_reported_as_unchanged(self):
        v1, pids, doc1, binding, _v2, _plan = self._upgrade()
        v2, pids2 = _record(_embed_snapshot(), _embed_candidates(),
                            version=2, previous=(v1, pids))
        plan = sx.plan_upgrade(doc1, [], "blk", binding, v1, v2, {})
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["changes"]["embedded"], [{
            "key": "W", "status": "unchanged", "overridden": False,
            "from": {"dtype": "float32", "shape": [2, 3]},
            "to": {"dtype": "float32", "shape": [2, 3]},
            "default": {"dtype": "float32", "shape": [2, 3]},
        }])

    def test_dtype_override_is_preserved_when_shape_and_dtype_change(self):
        snap1 = _w_only_snapshot("float32", (2, 3))
        v1, pids = _record(snap1, _w_only_candidates("float32", (2, 3)))
        parent = {"version": 2, "variables": {"y": {"dtype": "float64"}}, "modules": {}}
        plan1 = sx.plan_insert(
            parent, [], "blk", v1, _specs(pids, {"Y": {"name": "y", "create": False}}),
            embedded_values={"W": {"dtype": "float64", "shape": [6, 7]}},
        )
        self.assertTrue(plan1["ok"], plan1["issues"])
        binding = _binding(v1, plan1["binding_ports"])
        snap2 = _w_only_snapshot("float32", (4, 5))
        v2, pids2 = _record(snap2, _w_only_candidates("float32", (4, 5)),
                            version=2, previous=(v1, pids))
        self.assertEqual(pids2, pids)
        plan = sx.plan_upgrade(plan1["doc"], [], "blk", binding, v1, v2, {})
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float64", "shape": [6, 7]}})
        loaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y"], (6, 7))
        self.assertEqual(plan["changes"]["embedded"][0]["status"], "override-kept")

    def test_override_incompatible_with_pinned_new_declaration_fails(self):
        v1, pids, doc1, binding, v2, plan = self._upgrade(
            override={"dtype": "float32", "shape": [6, 7]}, pin_mid=True)
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertIn("shape-conflict", _codes(plan))
        self.assertTrue(any("mid" in item["message"] for item in plan["issues"]))
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [6, 7]}})

    def test_removed_embedded_without_override_is_reported_in_changes(self):
        v1, pids = _records()
        _, _, inserted = _insert((v1, pids))
        self.assertTrue(inserted["ok"], inserted["issues"])
        binding = _binding(v1, inserted["binding_ports"])
        v2, pids2 = _record(_plain_v2_snapshot(), _plain_v2_candidates(),
                            version=2, previous=(v1, pids))
        self.assertEqual(pids2, pids)
        plan = sx.plan_upgrade(inserted["doc"], [], "blk", binding, v1, v2, {})
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"], {})
        self.assertNotIn("blk__W", plan["doc"]["modules"]["blk"]["variables"])
        self.assertEqual(plan["changes"]["embedded"], [{
            "key": "W", "status": "removed", "overridden": False,
            "from": {"dtype": "float32", "shape": [2, 3]},
            "to": None, "default": None,
        }])
        loaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y_out"], (1,))

    def test_removed_embedded_with_real_override_fails_explicitly(self):
        override = {"dtype": "float32", "shape": [6, 7]}
        v1, pids, doc1, binding, _v2_unused, _plan_unused = self._upgrade(
            override=override)
        before = copy.deepcopy(doc1)
        v2, pids2 = _record(_plain_v2_snapshot(), _plain_v2_candidates(),
                            version=2, previous=(v1, pids))
        plan = sx.plan_upgrade(doc1, [], "blk", binding, v1, v2, {})
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertEqual(doc1, before)
        issue = next(item for item in plan["issues"]
                     if item["code"] == "embedded-incompatible")
        self.assertEqual(issue["path"], "modules.blk.variables.blk__W.embedded")
        for text in ("W", "blk", "v2"):
            self.assertIn(text, issue["message"])
        self.assertEqual(plan["changes"]["embedded"], [{
            "key": "W", "status": "removed", "overridden": True,
            "from": {"dtype": "float32", "shape": [2, 3]},
            "to": override, "default": None,
        }])
        self.assertEqual(plan["embeddedVariables"], {})

    def test_external_input_becoming_embedded_reports_added_and_drops_old_binding(self):
        v1, pids = _record(_external_w_snapshot(), _external_w_candidates())
        parent = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [1]},
                "w_ext": {"dtype": "float32", "shape": [2, 3]},
            },
            "modules": {},
        }
        plan1 = sx.plan_insert(
            parent, [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "W": {"name": "w_ext"},
                          "Y": {"name": "y_out", "create": True}}),
        )
        self.assertTrue(plan1["ok"], plan1["issues"])
        binding = _binding(v1, plan1["binding_ports"])
        v2, pids2 = _record(_embed_snapshot(), _embed_candidates(),
                            version=2, previous=(v1, pids))
        self.assertEqual({k: pids2[k] for k in ("X", "Y")},
                         {k: pids[k] for k in ("X", "Y")})
        plan = sx.plan_upgrade(plan1["doc"], [], "blk", binding, v1, v2, {})
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [2, 3]}})
        inst = plan["doc"]["modules"]["blk"]
        self.assertEqual(inst["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [2, 3], "embedded": "W"})
        self.assertNotIn(pids["W"], plan["binding_ports"])
        removed = [item for item in plan["changes"]["removed"]]
        self.assertEqual([item["portId"] for item in removed], [pids["W"]])
        self.assertEqual(plan["changes"]["embedded"], [{
            "key": "W", "status": "added", "overridden": False,
            "from": None, "to": {"dtype": "float32", "shape": [2, 3]},
            "default": {"dtype": "float32", "shape": [2, 3]},
        }])
        loaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y_out"], (2, 3))



def _published_model(w_shape=(2, 3)):
    """Source model published with W selected as embedded; X stays external."""
    return {
        "version": 2,
        "variables": {
            "X": {"dtype": "float32", "shape": [1]},
            "W": {"dtype": "float32", "shape": list(w_shape)},
            "Y": {"dtype": "float32", "shape": list(w_shape)},
        },
        "modules": {
            "block": {
                "variables": {},
                "modules": {
                    "scale": {"op": "mul", "inputs": ["X", "W"], "outputs": ["Y"]},
                },
            }
        },
    }


class BuildSnapshotInsertUpgradeTests(unittest.TestCase):
    def test_publish_snapshot_selection_drives_insert_override_and_upgrade(self):
        built = sp.build_snapshot(_published_model(), [], "block",
                                  embedded_inputs=("W",))
        self.assertEqual(built["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [2, 3]}})
        body = built["snapshot"]["modules"]["body"]
        self.assertEqual(ev.embedded_variables(body), built["embeddedVariables"])
        self.assertEqual(body["variables"]["W"]["embedded"], "W")
        self.assertEqual([c["key"] for c in built["candidates"]], ["X", "Y"])
        v1, pids = _record(built["snapshot"], built["candidates"])
        self.assertEqual(set(pids), {"X", "Y"})
        bindings = _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}})

        default_plan = sx.plan_insert(_parent(), [], "blk", v1, bindings,
                                      module_name="Block")
        self.assertTrue(default_plan["ok"], default_plan["issues"])
        self.assertEqual(default_plan["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [2, 3]}})
        self.assertEqual(default_plan["doc"]["modules"]["blk"]["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [2, 3], "embedded": "W"})

        override_plan = sx.plan_insert(
            _parent(), [], "blk", v1, bindings, module_name="Block",
            embedded_values={"W": {"dtype": "float32", "shape": [4, 5]}},
        )
        self.assertTrue(override_plan["ok"], override_plan["issues"])
        loaded = Document.load(json.dumps(override_plan["doc"], ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y_out"], (4, 5))

        # Re-publishing the materialised instance reports the existing marker.
        republished = sp.build_snapshot(default_plan["doc"], [], "blk")
        self.assertEqual(republished["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [2, 3]}})
        self.assertEqual([c["key"] for c in republished["candidates"]],
                         ["x", "y_out"])

        built2 = sp.build_snapshot(_published_model((4, 8)), [], "block",
                                   embedded_inputs=("W",))
        v2, pids2 = _record(built2["snapshot"], built2["candidates"],
                            version=2, previous=(v1, pids))
        self.assertEqual(pids2, pids)

        upgraded = sx.plan_upgrade(
            default_plan["doc"], [], "blk",
            _binding(v1, default_plan["binding_ports"]), v1, v2, {},
        )
        self.assertTrue(upgraded["ok"], upgraded["issues"])
        self.assertEqual(upgraded["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [4, 8]}})
        loaded2 = Document.load(json.dumps(upgraded["doc"], ensure_ascii=False))
        self.assertEqual(loaded2.shapes()["y_out"], (4, 8))

        kept = sx.plan_upgrade(
            override_plan["doc"], [], "blk",
            _binding(v1, override_plan["binding_ports"]), v1, v2, {},
        )
        self.assertTrue(kept["ok"], kept["issues"])
        self.assertEqual(kept["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [4, 5]}})
        loaded3 = Document.load(json.dumps(kept["doc"], ensure_ascii=False))
        self.assertEqual(loaded3.shapes()["y_out"], (4, 5))
        self.assertEqual(kept["changes"]["embedded"][0]["status"], "override-kept")

    def test_build_snapshot_without_selection_keeps_old_interface(self):
        built = sp.build_snapshot(_published_model(), [], "block")
        self.assertEqual(built["embeddedVariables"], {})
        self.assertEqual([c["key"] for c in built["candidates"]], ["X", "W", "Y"])
        self.assertNotIn("embedded", built["snapshot"]["modules"]["body"]["variables"])

    def test_embedded_value_does_not_capture_parent_same_named_variables(self):
        built = sp.build_snapshot(_published_model(), [], "block",
                                  embedded_inputs=("W",))
        v1, pids = _record(built["snapshot"], built["candidates"])
        parent = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [1]},
                "W": {"dtype": "float32", "shape": [9, 9]},
                "blk__W": {"dtype": "float32", "shape": [3, 4]},
                "sink": {"dtype": "float32", "shape": [9, 9]},
            },
            "modules": {
                "reader": {"op": "add", "inputs": ["W", "W"], "outputs": ["sink"]},
            },
        }
        plan = sx.plan_insert(
            parent, [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            embedded_values={"W": {"dtype": "float32", "shape": [4, 5]}},
        )
        self.assertTrue(plan["ok"], plan["issues"])
        inst = plan["doc"]["modules"]["blk"]
        embedded = [(name, body) for name, body in inst["variables"].items()
                    if body.get("embedded") == "W"]
        self.assertEqual(embedded, [(
            "blk__W_2", {"dtype": "float32", "shape": [4, 5], "embedded": "W"},
        )])
        self.assertEqual(plan["doc"]["variables"]["W"],
                         {"dtype": "float32", "shape": [9, 9]})
        self.assertEqual(plan["doc"]["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [3, 4]})
        self.assertEqual(plan["doc"]["modules"]["reader"]["inputs"], ["W", "W"])
        loaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y_out"], (4, 5))
        self.assertEqual(loaded.shapes()["sink"], (9, 9))

    def test_editing_a_materialised_instance_is_atomic_and_round_trips(self):
        built = sp.build_snapshot(_published_model(), [], "block",
                                  embedded_inputs=("W",))
        v1, pids = _record(built["snapshot"], built["candidates"])
        plan = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
            module_name="Block",
        )
        self.assertTrue(plan["ok"], plan["issues"])
        doc = plan["doc"]
        inst = doc["modules"]["blk"]
        defaults = plan["embeddedVariables"]
        before = copy.deepcopy(inst)
        with self.assertRaises(sp.SubgraphError) as ctx:
            ev.apply_embedded_values(
                inst,
                {"W": {"dtype": "float32", "shape": [9, 9]}, "b": None},
                defaults,
            )
        self.assertEqual(inst, before)
        self.assertEqual(ctx.exception.issues[0]["path"], "embeddedValues.b")
        self.assertEqual(ctx.exception.issues[0]["code"], "embedded-unknown")

        ev.apply_embedded_values(
            inst, {"W": {"dtype": "float32", "shape": [4, 5]}}, defaults,
        )
        self.assertEqual(ev.embedded_variables(inst),
                         {"W": {"dtype": "float32", "shape": [4, 5]}})
        loaded = Document.load(json.dumps(doc, ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y_out"], (4, 5))

        ev.apply_embedded_values(inst, {"W": None}, defaults)
        self.assertEqual(ev.embedded_variables(inst), defaults)
        loaded2 = Document.load(json.dumps(doc, ensure_ascii=False))
        self.assertEqual(loaded2.shapes()["y_out"], (2, 3))

    def test_editing_outer_embedded_value_leaves_nested_instance_alone(self):
        v1, pids = _record(_embed_snapshot(nested=True), _embed_candidates())
        plan = sx.plan_insert(
            _parent(), [], "blk", v1,
            _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}}),
        )
        self.assertTrue(plan["ok"], plan["issues"])
        doc = plan["doc"]
        inst = doc["modules"]["blk"]
        ev.apply_embedded_values(
            inst, {"W": {"dtype": "float32", "shape": [3, 3]}},
            plan["embeddedVariables"],
        )
        self.assertEqual(inst["variables"]["blk__W"]["shape"], [3, 3])
        inner = inst["modules"]["inner_call"]["variables"]
        inner_w = [body for body in inner.values() if body.get("embedded") == "W"]
        self.assertEqual(inner_w, [{"dtype": "float32", "shape": [8, 8], "embedded": "W"}])
        loaded = Document.load(json.dumps(doc, ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y_out"], (3, 3))


def _two_embed_snapshot(w_shape=(2, 3), b_shape=(3,)):
    return {
        "version": 2,
        "variables": {
            "in0": {"dtype": "float32", "shape": [1]},
            "out0": {"dtype": "float32", "shape": list(w_shape)},
        },
        "modules": {
            "body": {
                "variables": {
                    "W": {"dtype": "float32", "shape": list(w_shape), "embedded": "W"},
                    "b": {"dtype": "float32", "shape": list(b_shape), "embedded": "b"},
                    "mid": {"dtype": "float32"},
                },
                "modules": {
                    "mm": {"op": "mul", "inputs": ["in0", "W"], "outputs": ["mid"]},
                    "apply": {"op": "add", "inputs": ["mid", "b"], "outputs": ["out0"]},
                },
            }
        },
    }


def _two_embed_candidates(w_shape=(2, 3), b_shape=(3,)):
    return [
        {"key": "X", "direction": "input", "placeholder": "in0", "dtype": "float32",
         "shape": [1], "uses": ["modules.body.modules.mm.inputs[0]"], "defaultName": "X"},
        {"key": "Y", "direction": "output", "placeholder": "out0", "dtype": "float32",
         "shape": list(w_shape), "uses": ["modules.body.modules.apply.outputs[0]"],
         "defaultName": "Y"},
    ]


class TwoEmbeddedKeysTests(unittest.TestCase):
    def _records(self):
        v1, pids = _record(_two_embed_snapshot(), _two_embed_candidates())
        v2, pids2 = _record(
            _two_embed_snapshot((4, 3)), _two_embed_candidates((4, 3)),
            version=2, previous=(v1, pids),
        )
        self.assertEqual(pids2, pids)
        return v1, pids, v2

    def _bindings(self, pids):
        return _specs(pids, {"X": {"name": "x"}, "Y": {"name": "y_out", "create": True}})

    def test_insert_null_resets_one_key_while_another_is_overridden(self):
        v1, pids, _v2 = self._records()
        plan = sx.plan_insert(
            _parent(), [], "blk", v1, self._bindings(pids),
            embedded_values={"W": {"dtype": "float32", "shape": [4, 3]}, "b": None},
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["embeddedVariables"], {
            "W": {"dtype": "float32", "shape": [4, 3]},
            "b": {"dtype": "float32", "shape": [3]},
        })
        inst = plan["doc"]["modules"]["blk"]
        self.assertEqual(inst["variables"]["blk__W"],
                         {"dtype": "float32", "shape": [4, 3], "embedded": "W"})
        self.assertEqual(inst["variables"]["blk__b"],
                         {"dtype": "float32", "shape": [3], "embedded": "b"})
        loaded = Document.load(json.dumps(plan["doc"], ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y_out"], (4, 3))

    def test_insert_replaces_both_and_upgrade_keeps_override_while_b_unchanged(self):
        v1, pids, v2 = self._records()
        plan1 = sx.plan_insert(
            _parent(), [], "blk", v1, self._bindings(pids),
            embedded_values={"W": {"dtype": "float32", "shape": [4, 6]},
                             "b": {"dtype": "float32", "shape": [6]}},
        )
        self.assertTrue(plan1["ok"], plan1["issues"])
        loaded = Document.load(json.dumps(plan1["doc"], ensure_ascii=False))
        self.assertEqual(loaded.shapes()["y_out"], (4, 6))

        kept = sx.plan_upgrade(
            plan1["doc"], [], "blk", _binding(v1, plan1["binding_ports"]), v1, v2, {},
        )
        self.assertTrue(kept["ok"], kept["issues"])
        self.assertEqual(kept["embeddedVariables"], {
            "W": {"dtype": "float32", "shape": [4, 6]},
            "b": {"dtype": "float32", "shape": [6]},
        })
        statuses = {e["key"]: e["status"] for e in kept["changes"]["embedded"]}
        self.assertEqual(statuses, {"W": "override-kept", "b": "override-kept"})

        plain = sx.plan_insert(_parent(), [], "blk", v1, self._bindings(pids))
        self.assertTrue(plain["ok"], plain["issues"])
        changed = sx.plan_upgrade(
            plain["doc"], [], "blk", _binding(v1, plain["binding_ports"]), v1, v2, {},
        )
        self.assertTrue(changed["ok"], changed["issues"])
        self.assertEqual(changed["embeddedVariables"], {
            "W": {"dtype": "float32", "shape": [4, 3]},
            "b": {"dtype": "float32", "shape": [3]},
        })
        statuses = {e["key"]: e["status"] for e in changed["changes"]["embedded"]}
        self.assertEqual(statuses, {"W": "default-changed", "b": "unchanged"})
        loaded2 = Document.load(json.dumps(changed["doc"], ensure_ascii=False))
        self.assertEqual(loaded2.shapes()["y_out"], (4, 3))



if __name__ == "__main__":
    unittest.main()
