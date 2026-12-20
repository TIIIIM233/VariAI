"""Subgraph expansion/upgrade planning: isolation, rebinding and output protection."""

from __future__ import annotations

import copy
import hashlib
import inspect
import json
import unittest

from vari_ai import subgraph_expand as sx
from vari_ai import subgraph_ports as sp
from vari_ai.document import Document
from vari_ai.module import Module
from vari_ai.shape_ops import install_shape_op, parse_shape_op


class SgExpandDouble(Module):
    """A locally defined operator, fingerprinted from its source."""

    name = "sg_expand_double"

    def infer(self) -> None:
        self.set_output(0, self.inputs[0].resolve_shape())

BLOCK = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "a": {"dtype": "float32"},
        "y": {"dtype": "float32"},
        "z": {"dtype": "float32"},
    },
    "modules": {
        "block": {
            "variables": {
                "in0": {"dtype": "float32"},
                "tmp": {"dtype": "float32"},
                "gather": {"dtype": "float32"},
            },
            "modules": {
                "seed": {"op": "add", "inputs": ["x", "x"], "outputs": ["in0"]},
                "mid": {"op": "add", "inputs": ["in0", "a"], "outputs": ["tmp"]},
                "finish": {"op": "add", "inputs": ["tmp", "gather"], "outputs": ["y"]},
                "aside": {"op": "mul", "inputs": ["tmp", "a"], "outputs": ["z"]},
                "sub": {
                    "variables": {
                        "tmp": {"dtype": "float32"},
                        "priv": {"dtype": "float32"},
                    },
                    "modules": {
                        "s0": {"op": "add", "inputs": ["x", "x"], "outputs": ["tmp"]},
                        "s1": {"op": "add", "inputs": ["tmp", "tmp"], "outputs": ["priv"]},
                        "s2": {"op": "add", "inputs": ["x", "priv"], "outputs": ["gather"]},
                    },
                },
            },
        }
    },
}

BLOCK_GAIN = copy.deepcopy(BLOCK)
BLOCK_GAIN["variables"]["gain"] = {"dtype": "float32"}
BLOCK_GAIN["modules"]["block"]["modules"]["aside"]["inputs"] = ["tmp", "gain"]

BLOCK_NO_Y = copy.deepcopy(BLOCK)
del BLOCK_NO_Y["variables"]["y"]
del BLOCK_NO_Y["modules"]["block"]["modules"]["finish"]
BLOCK_NO_Y["modules"]["block"]["modules"]["aside"]["inputs"] = ["tmp", "gather"]

BLOCK_Y2 = copy.deepcopy(BLOCK)
BLOCK_Y2["variables"]["y_new"] = BLOCK_Y2["variables"].pop("y")
BLOCK_Y2["modules"]["block"]["modules"]["finish"]["outputs"] = ["y_new"]

BLOCK_SHAPED = copy.deepcopy(BLOCK)
BLOCK_SHAPED["variables"]["y"]["shape"] = ["B", "N"]

BLOCK_DIR = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "a": {"dtype": "float32"},
        "y": {"dtype": "float32"},
        "z": {"dtype": "float32"},
    },
    "modules": {
        "block": {
            "variables": {
                "in0": {"dtype": "float32"},
                "tmp": {"dtype": "float32"},
                "gather": {"dtype": "float32"},
            },
            "modules": {
                "seed": {"op": "add", "inputs": ["x", "x"], "outputs": ["in0"]},
                "mid": {"op": "add", "inputs": ["in0", "in0"], "outputs": ["tmp"]},
                "finish": {"op": "add", "inputs": ["tmp", "gather"], "outputs": ["y"]},
                "aside": {"op": "mul", "inputs": ["tmp", "tmp"], "outputs": ["z"]},
                "make_a": {"op": "add", "inputs": ["tmp", "tmp"], "outputs": ["a"]},
                "sub": {
                    "variables": {
                        "tmp": {"dtype": "float32"},
                        "priv": {"dtype": "float32"},
                    },
                    "modules": {
                        "s0": {"op": "add", "inputs": ["x", "x"], "outputs": ["tmp"]},
                        "s1": {"op": "add", "inputs": ["tmp", "tmp"], "outputs": ["priv"]},
                        "s2": {"op": "add", "inputs": ["x", "priv"], "outputs": ["gather"]},
                    },
                },
            },
        }
    },
}

SMALL = {
    "version": 2,
    "variables": {"x": {"dtype": "float32"}, "y": {"dtype": "float32"}},
    "modules": {
        "block": {
            "variables": {},
            "modules": {"only": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}},
        }
    },
}


def _version(source, *, previous=None, version=1, rename=None, order=None):
    """Build a version record from a source document through Task 1 helpers."""
    built = sp.build_snapshot(source, [], "block")
    snapshot = built["snapshot"]
    candidates = built["candidates"]
    deps: list[dict] = []
    ops = sx.collect_ops(snapshot)
    seed = sp.content_digest(snapshot, deps, ops) + f":v{version}"
    prev_record, prev_pids = previous if previous else (None, {})
    by_dir = {
        "input": [c["key"] for c in candidates if c["direction"] == "input"],
        "output": [c["key"] for c in candidates if c["direction"] == "output"],
    }
    default_name = {c["key"]: c["defaultName"] for c in candidates}
    port_map = {}
    ordered = {}
    if prev_record is not None:
        inv = {pid: key for key, pid in prev_pids.items()}
        old_dir = {}
        old_order = {"input": [], "output": []}
        for list_key, direction in (("inputs", "input"), ("outputs", "output")):
            for port in prev_record["interface"][list_key]:
                key = inv[port["portId"]]
                old_dir[key] = direction
                old_order[direction].append(key)
        for key in by_dir["output"] + by_dir["input"]:
            if key in prev_pids and old_dir.get(key) == (
                "output" if key in by_dir["output"] else "input"
            ):
                port_map[key] = prev_pids[key]
        for direction in ("input", "output"):
            kept = [k for k in old_order[direction] if k in by_dir[direction]]
            ordered[direction] = kept + [k for k in by_dir[direction] if k not in kept]
    else:
        ordered["input"] = list(by_dir["input"])
        ordered["output"] = list(by_dir["output"])
    if order:
        for key, value in order.items():
            ordered[{"inputs": "input", "outputs": "output"}.get(key, key)] = list(value)
    names = rename or {}
    specs = {
        direction: [
            {"key": key, "name": names.get(key, default_name[key])}
            for key in ordered[direction]
        ]
        for direction in ("input", "output")
    }
    built_iface = sp.build_interface(
        candidates,
        seed=seed,
        inputs=specs["input"],
        outputs=specs["output"],
        previous_ports=prev_record["interface"] if prev_record is not None else None,
        port_map=port_map if prev_record is not None else None,
    )
    definition = {
        "snapshot": snapshot,
        "interface": built_iface["interface"],
        "dependencies": deps,
        "ops": ops,
    }
    record = {
        "version": version,
        "definitionDigest": sp.definition_digest(definition),
        "semanticDigest": sp.semantic_digest(definition, built_iface["port_origins"]),
        "snapshot": snapshot,
        "interface": built_iface["interface"],
        "dependencies": deps,
        "ops": ops,
    }
    key_by_placeholder = {c["placeholder"]: c["key"] for c in candidates}
    pids = {}
    for list_key in ("inputs", "outputs"):
        for port in built_iface["interface"][list_key]:
            pids[key_by_placeholder[port["placeholder"]]] = port["portId"]
    return record, pids


def _specs(pids, mapping):
    return {pids[key]: value for key, value in mapping.items()}


def _binding(path, name, module_id, record, binding_ports):
    return {
        "instanceId": "inst_0123456789ab",
        "moduleId": module_id,
        "version": record["version"],
        "definitionDigest": record["definitionDigest"],
        "snapshotDigest": "0" * 64,
        "path": list(path),
        "name": name,
        "ports": dict(binding_ports),
        "portOrder": [],
        "moduleName": "Block",
        "category": "test",
    }


def _codes(plan):
    return [item["code"] for item in plan["issues"]]


def _issue(plan, code):
    return next(item for item in plan["issues"] if item["code"] == code)


def _canonical(raw):
    return json.loads(Document.load(json.dumps(raw)).dump())


def _parent():
    raw = {
        "version": 2,
        "variables": {
            "x": {"dtype": "float32", "shape": ["B", "N"]},
            "a": {"dtype": "float32"},
            "taken": {"dtype": "float32"},
            "free_y": {"dtype": "float32"},
        },
        "modules": {
            "producer": {"op": "add", "inputs": ["x", "x"], "outputs": ["taken"]},
        },
    }
    return _canonical(raw)


def _readers_doc():
    raw = {
        "version": 2,
        "variables": {
            "x": {"dtype": "float32", "shape": ["B", "N"]},
            "a": {"dtype": "float32"},
            "y_out": {"dtype": "float32", "shape": ["B", "N"]},
            "sink_out": {"dtype": "float32"},
            "shadow_out": {"dtype": "float32"},
        },
        "modules": {
            "sib": {
                "variables": {},
                "modules": {
                    "sink": {
                        "op": "add",
                        "inputs": ["y_out", "y_out"],
                        "outputs": ["sink_out"],
                    }
                },
            },
            "shadow": {
                "variables": {
                    "y_out": {"dtype": "float32"},
                    "shadow_priv": {"dtype": "float32"},
                },
                "modules": {
                    "w0": {"op": "add", "inputs": ["a", "a"], "outputs": ["shadow_priv"]},
                    "w1": {
                        "op": "add",
                        "inputs": ["shadow_priv", "shadow_priv"],
                        "outputs": ["y_out"],
                    },
                    "r": {"op": "add", "inputs": ["y_out", "y_out"], "outputs": ["shadow_out"]},
                },
            },
        },
    }
    return _canonical(raw)


def _insert_v1(doc, pids, *, prefix="blk", inputs=None, outputs=None):
    values = {
        "a": {"name": inputs["a"] if inputs else "a"},
        "x": {"name": inputs["x"] if inputs else "x"},
        "z": {"name": outputs["z"] if outputs else f"z_{prefix}", "create": True},
        "y": {"name": outputs["y"] if outputs else f"y_{prefix}", "create": True},
    }
    return sx.plan_insert(
        doc, [], prefix, PREV["v1"], _specs(pids, values), module_name="Block"
    )


PREV: dict = {}


def _v1():
    if "v1" not in PREV:
        PREV["v1"], PREV["pids"] = _version(BLOCK)
    return PREV["v1"], PREV["pids"]


class PlanInsertTests(unittest.TestCase):
    def test_plan_insert_two_instances_isolate_private_names_and_round_trip(self) -> None:
        v1, pids = _v1()
        doc0 = _canonical(
            {
                "version": 2,
                "variables": {
                    "x": {"dtype": "float32", "shape": ["B", "N"]},
                    "a": {"dtype": "float32"},
                },
                "modules": {},
            }
        )
        before = copy.deepcopy(doc0)
        p1 = sx.plan_insert(doc0, [], "left", v1, _specs(pids, {
            "a": {"name": "a"},
            "x": {"name": "x"},
            "z": {"name": "z_l", "create": True},
            "y": {"name": "y_l", "create": True},
        }))
        self.assertTrue(p1["ok"], p1["issues"])
        self.assertEqual(p1["new_variables"], ["z_l", "y_l"])
        self.assertEqual(doc0, before)
        p2 = sx.plan_insert(Document.load(json.dumps(p1["doc"])), [], "right", v1, _specs(pids, {
            "a": {"name": "a"},
            "x": {"name": "x"},
            "z": {"name": "z_r", "create": True},
            "y": {"name": "y_r", "create": True},
        }))
        self.assertTrue(p2["ok"], p2["issues"])
        self.assertEqual(json.loads(json.dumps(p1["doc"])), json.loads(json.dumps(p1["doc"])))
        doc = p2["doc"]

        left = doc["modules"]["left"]
        right = doc["modules"]["right"]
        self.assertEqual(
            left["variables"],
            {
                "left__gather": {"dtype": "float32"},
                "left__in0": {"dtype": "float32"},
                "left__tmp": {"dtype": "float32"},
            },
        )
        self.assertEqual(
            left["modules"]["sub"]["variables"],
            {
                "left__priv": {"dtype": "float32"},
                "left__tmp_2": {"dtype": "float32"},
            },
        )
        self.assertEqual(left["modules"]["seed"]["outputs"], ["left__in0"])
        self.assertEqual(left["modules"]["mid"]["inputs"], ["left__in0", "a"])
        self.assertEqual(left["modules"]["mid"]["outputs"], ["left__tmp"])
        self.assertEqual(left["modules"]["finish"]["inputs"], ["left__tmp", "left__gather"])
        self.assertEqual(left["modules"]["finish"]["outputs"], ["y_l"])
        self.assertEqual(left["modules"]["aside"]["inputs"], ["left__tmp", "a"])
        self.assertEqual(left["modules"]["aside"]["outputs"], ["z_l"])
        self.assertEqual(left["modules"]["sub"]["modules"]["s0"]["inputs"], ["x", "x"])
        self.assertEqual(
            left["modules"]["sub"]["modules"]["s1"]["inputs"],
            ["left__tmp_2", "left__tmp_2"],
        )
        self.assertEqual(
            left["modules"]["sub"]["modules"]["s2"]["inputs"], ["x", "left__priv"]
        )
        self.assertEqual(
            left["modules"]["sub"]["modules"]["s2"]["outputs"], ["left__gather"]
        )
        self.assertEqual(
            right["variables"],
            {
                "right__gather": {"dtype": "float32"},
                "right__in0": {"dtype": "float32"},
                "right__tmp": {"dtype": "float32"},
            },
        )
        self.assertEqual(
            right["modules"]["finish"]["outputs"], ["y_r"]
        )
        self.assertEqual(right["modules"]["aside"]["outputs"], ["z_r"])
        self.assertFalse(set(left["variables"]) & set(right["variables"]))
        self.assertFalse(
            set(left["modules"]["sub"]["variables"])
            & set(right["modules"]["sub"]["variables"])
        )
        self.assertTrue(
            set(left["modules"]["sub"]["variables"])
            <= {"left__tmp_2", "left__priv"}
        )
        text = Document.load(json.dumps(doc, ensure_ascii=False)).dump()
        self.assertEqual(json.loads(text), doc)
        self.assertEqual(Document.load(text).dump(), text)
        dumped = json.dumps(doc, ensure_ascii=False)
        for field in ("moduleId", "portId", "instanceId", "portOrder", "definitionDigest"):
            self.assertNotIn(field, dumped)
        for placeholder in ("in0_2", "in1", "out0", "out1"):
            self.assertNotIn(f'"{placeholder}"', json.dumps(left, ensure_ascii=False))

    def test_private_names_never_capture_visible_or_bound_names(self) -> None:
        v1, pids = _v1()
        raw = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "N"]},
                "a": {"dtype": "float32"},
                "tmp": {"dtype": "float32", "shape": ["B", "N"]},
                "blk__tmp": {"dtype": "float32", "shape": ["B", "N"]},
                "sinkv": {"dtype": "float32"},
            },
            "modules": {
                "sink": {
                    "op": "add",
                    "inputs": ["blk__tmp", "tmp"],
                    "outputs": ["sinkv"],
                }
            },
        }
        base = _canonical(raw)
        plan = sx.plan_insert(base, [], "blk", v1, _specs(pids, {
            "a": {"name": "a"},
            "x": {"name": "x"},
            "y": {"name": "tmp", "create": False},
            "z": {"name": "z_new", "create": True},
        }), module_name="Block")
        self.assertTrue(plan["ok"], plan["issues"])
        doc = plan["doc"]
        self.assertEqual(doc["modules"]["sink"]["inputs"], ["blk__tmp", "tmp"])
        inst = doc["modules"]["blk"]
        self.assertEqual(
            inst["variables"],
            {
                "blk__gather": {"dtype": "float32"},
                "blk__in0": {"dtype": "float32"},
                "blk__tmp_2": {"dtype": "float32"},
            },
        )
        self.assertEqual(
            inst["modules"]["sub"]["variables"],
            {
                "blk__priv": {"dtype": "float32"},
                "blk__tmp_3": {"dtype": "float32"},
            },
        )
        self.assertEqual(inst["modules"]["mid"]["inputs"], ["blk__in0", "a"])
        self.assertEqual(inst["modules"]["mid"]["outputs"], ["blk__tmp_2"])
        self.assertEqual(
            inst["modules"]["finish"]["inputs"], ["blk__tmp_2", "blk__gather"]
        )
        self.assertEqual(inst["modules"]["finish"]["outputs"], ["tmp"])
        self.assertEqual(inst["modules"]["aside"]["inputs"], ["blk__tmp_2", "a"])
        self.assertEqual(inst["modules"]["aside"]["outputs"], ["z_new"])
        self.assertEqual(inst["modules"]["sub"]["modules"]["s0"]["inputs"], ["x", "x"])
        self.assertEqual(
            inst["modules"]["sub"]["modules"]["s1"]["inputs"],
            ["blk__tmp_3", "blk__tmp_3"],
        )
        self.assertEqual(
            inst["modules"]["sub"]["modules"]["s2"]["inputs"], ["x", "blk__priv"]
        )
        declared = set(inst["variables"]) | set(inst["modules"]["sub"]["variables"])
        for forbidden in ("x", "a", "tmp", "blk__tmp", "sinkv", "z_new", "in0_2", "in1", "out0", "out1"):
            self.assertNotIn(forbidden, declared)
        self.assertEqual(doc["variables"]["tmp"], {"dtype": "float32", "shape": ["B", "N"]})
        self.assertEqual(doc["variables"]["blk__tmp"], {"dtype": "float32", "shape": ["B", "N"]})
        self.assertEqual(
            sx.external_readers(doc, [], "blk", "tmp"),
            [{"path": "modules.sink.inputs[1]", "module": "modules.sink"}],
        )
        Document.load(json.dumps(doc, ensure_ascii=False))

    def test_insert_binding_rules_and_output_declarations(self) -> None:
        v1, pids = _v1()
        parent = _parent()
        before = copy.deepcopy(parent)
        good = {
            "a": {"name": "a"},
            "x": {"name": "x"},
            "z": {"name": "z_new", "create": True},
            "y": {"name": "y_new", "create": True},
        }

        def plan_for(bindings, version=v1, ids=pids, name="blk", doc=parent):
            return sx.plan_insert(
                doc, [], name, version, _specs(ids, bindings), module_name="Block"
            )

        missing = dict(good)
        del missing["y"]
        plan = plan_for(missing)
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertIn("binding-missing", _codes(plan))
        issue = _issue(plan, "binding-missing")
        self.assertEqual(issue["path"], f"bindings.{pids['y']}")
        self.assertIn("y", issue["message"])
        self.assertIn("Block", issue["message"])

        unknown = _specs(pids, good)
        unknown["p_ffffffffffff"] = {"name": "x"}
        plan = sx.plan_insert(parent, [], "blk", v1, unknown, module_name="Block")
        self.assertIn("binding-invalid", _codes(plan))
        self.assertEqual(_issue(plan, "binding-invalid")["path"], "bindings.p_ffffffffffff")
        self.assertEqual(
            _issue(plan, "binding-invalid")["message"],
            "模块 Block v1 没有端口 'p_ffffffffffff'",
        )

        bad_input = dict(good)
        bad_input["x"] = {"name": "not an identifier"}
        plan = plan_for(bad_input)
        self.assertIn("binding-invalid", _codes(plan))
        self.assertEqual(
            _issue(plan, "binding-invalid")["path"], f"bindings.{pids['x']}.name"
        )

        plan = plan_for(good, name="producer")
        self.assertIn("name-exists", _codes(plan))
        plan = plan_for(good, name="1 bad")
        self.assertIn("name-invalid", _codes(plan))

        plan = plan_for({**good, "x": {"name": "missing"}})
        self.assertIn("binding-target", _codes(plan))
        self.assertEqual(_issue(plan, "binding-target")["path"], f"bindings.{pids['x']}")

        plan = plan_for({**good, "y": {"name": "missing_y", "create": False}})
        self.assertIn("binding-target", _codes(plan))
        self.assertEqual(_issue(plan, "binding-target")["path"], f"bindings.{pids['y']}")

        plan = plan_for({**good, "y": {"name": "taken", "create": False}})
        self.assertIn("output-not-free", _codes(plan))
        issue = _issue(plan, "output-not-free")
        self.assertEqual(issue["path"], f"bindings.{pids['y']}")
        self.assertIn("producer", issue["message"])
        self.assertIn("taken", issue["message"])

        plan = plan_for({**good, "y": {"name": "taken", "create": True}})
        self.assertIn("output-name-exists", _codes(plan))
        self.assertEqual(
            _issue(plan, "output-name-exists")["path"], f"bindings.{pids['y']}"
        )

        duplicated = {
            **good,
            "z": {"name": "free_y", "create": False},
            "y": {"name": "free_y", "create": False},
        }
        plan = plan_for(duplicated)
        self.assertIn("duplicate-variable", _codes(plan))
        self.assertIn("output-not-free", _codes(plan))
        self.assertEqual(
            _issue(plan, "duplicate-variable")["path"], f"bindings.{pids['y']}"
        )

        plan = plan_for({**good, "y": {"name": "y_decl", "create": True, "declareShape": True}})
        self.assertIn("binding-invalid", _codes(plan))
        self.assertEqual(
            _issue(plan, "binding-invalid")["path"],
            f"bindings.{pids['y']}.declareShape",
        )
        self.assertIn("shape", _issue(plan, "binding-invalid")["message"])

        vshaped, pids_s = _version(BLOCK_SHAPED)
        plan = plan_for(
            {
                "a": {"name": "a"},
                "x": {"name": "x"},
                "z": {"name": "z_nodecl", "create": True},
                "y": {"name": "y_decl", "create": True, "declareShape": True},
            },
            version=vshaped,
            ids=pids_s,
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["new_variables"], ["z_nodecl", "y_decl"])
        self.assertEqual(
            plan["doc"]["variables"]["y_decl"],
            {"dtype": "float32", "shape": ["B", "N"]},
        )
        self.assertEqual(plan["doc"]["variables"]["z_nodecl"], {"dtype": "float32"})

        plan = plan_for(
            {
                "a": {"name": "a"},
                "x": {"name": "x"},
                "z": {"name": "z_new", "create": True},
                "y": {"name": "free_y", "create": False, "declareShape": True},
            },
            version=vshaped,
            ids=pids_s,
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["doc"]["variables"]["free_y"], {"dtype": "float32"})

        conflict = _canonical(
            {
                "version": 2,
                "variables": {
                    "x": {"dtype": "float32", "shape": ["B", "N"]},
                    "a": {"dtype": "float32"},
                    "conflict_y": {"dtype": "float32", "shape": [2]},
                },
                "modules": {},
            }
        )
        plan = plan_for(
            {
                "a": {"name": "a"},
                "x": {"name": "x"},
                "z": {"name": "z_new", "create": True},
                "y": {"name": "conflict_y", "create": False},
            },
            doc=conflict,
        )
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertIn("shape-conflict", _codes(plan))
        self.assertIn("conflict_y", _issue(plan, "shape-conflict")["message"])
        self.assertEqual(parent, before)


_X = {"dtype": "float32", "shape": [4]}
_Y = {**_X, "description": "target y"}
_READERS = {"root": "modules.use", "outer": "modules.outer.modules.use",
            "sub": "modules.outer.modules.sub.modules.sink"}


def _reader_paths(scope):
    module = _READERS[scope]
    return [f"{module}.inputs[0]", f"{module}.inputs[1]"]


def _at(doc, *path):
    for segment in path:
        doc = doc["modules"][segment]
    return doc


def _add(inp, out):
    return {"op": "add", "inputs": [inp, inp], "outputs": [out]}


def _roundtrip(doc):
    return json.loads(Document.load(json.dumps(doc, ensure_ascii=False)).dump())


def _scope_doc(*, readers=(), shadow=False, idle=False, loose=False):
    variables = {"x": _X, "y": _Y}
    modules = {"outer": {"variables": {}, "modules": {"sub": {"variables": {}, "modules": {}}}}}
    outer, sub = modules["outer"]["modules"], modules["outer"]["modules"]["sub"]["modules"]
    for scope, parent, leaf in (("root", modules, "use"), ("outer", outer, "use"), ("sub", sub, "sink")):
        if scope in readers:
            variables[f"z_{scope}"] = _X
            parent[leaf] = _add("y", f"z_{scope}")
    if shadow:
        modules["shadow"] = {
            "variables": {"y": {**_Y, "description": "shadow y"}, "p": _X},
            "modules": {"p0": _add("x", "y"), "r0": _add("y", "p")},
        }
    if idle:
        modules["idle"] = {"variables": {"y": {**_Y, "description": "idle y"}}, "modules": {}}
    if loose:
        variables["loose"] = {**_X, "description": "keep me"}
    return _canonical({"version": 2, "variables": variables, "modules": modules})


class OutputScopeMigrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.v1, cls.pids = _version(SMALL)

    def _insert_y(self, doc, path=(), *, create=False, y_name="y"):
        return sx.plan_insert(
            doc, path, "inst", self.v1,
            _specs(self.pids, {"x": {"name": "x"}, "y": {"name": y_name, "create": create}}),
            module_name="Block",
        )

    def _assert_split(self, plan, port_id, scope, reader_scopes=(), absent=()):
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertEqual(_codes(plan), ["output-scope-split"])
        issue = _issue(plan, "output-scope-split")
        self.assertEqual(issue["path"], f"bindings.{port_id}")
        expected = ["y", scope, "共同父"] + [p for key in reader_scopes for p in _reader_paths(key)]
        for text in expected:
            self.assertIn(text, issue["message"])
        for text in absent:
            self.assertNotIn(text, issue["message"])

    def _assert_migrated(self, out, path):
        self.assertNotIn("y", out["variables"])
        self.assertEqual(_at(out, *path)["variables"], {"y": _Y})
        self.assertEqual(_roundtrip(out), out)

    def test_output_migrates_for_raw_and_normalized_input(self):
        raw = {"version": 2, "variables": {"x": _X, "z": _X},
               "modules": {"sub": {"variables": {"y": _Y},
                                   "modules": {"sink": _add("y", "z")}}}}
        normalized = _canonical(raw)
        self.assertEqual(normalized["variables"]["y"], _Y)
        plans = {label: self._insert_y(doc, ["sub"])
                 for label, doc in (("raw", raw), ("normalized", normalized))}
        for plan in plans.values():
            self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plans["raw"]["doc"], plans["normalized"]["doc"])
        for label in ("raw", "normalized"):
            with self.subTest(input=label):
                out = plans[label]["doc"]
                self.assertEqual(out["variables"], {"x": _X, "z": _X})
                self.assertEqual(_at(out, "sub")["variables"], {"y": _Y})
                self.assertEqual(_at(out, "sub", "sink")["inputs"], ["y", "y"])
                self.assertEqual(_at(out, "sub", "inst", "only")["outputs"], ["y"])
                self.assertEqual(_roundtrip(out), out)

    def test_outer_reader_blocks_split_without_counting_shadow_readers(self):
        doc = _scope_doc(readers=("root", "sub"), shadow=True)
        before = copy.deepcopy(doc)
        plan = self._insert_y(doc, ["outer", "sub"])
        self.assertEqual(doc, before)
        self._assert_split(plan, self.pids["y"], "outer.sub", ("root",),
                           absent=["modules.shadow.modules.r0"])

    def test_deep_writer_scope_boundaries(self):
        plan = self._insert_y(_scope_doc(readers=("outer",)), ["outer", "sub"])
        self.assertTrue(plan["ok"], plan["issues"])
        out = plan["doc"]
        self.assertNotIn("y", out["variables"])
        self.assertEqual(_at(out, "outer")["variables"], {"y": _Y})
        self.assertEqual(_at(out, "outer", "sub")["variables"], {})
        self.assertEqual(_at(out, "outer", "use")["inputs"], ["y", "y"])
        self.assertEqual(_roundtrip(out), out)

        self._assert_split(
            self._insert_y(_scope_doc(readers=("outer", "sub")), ["outer", "sub"]),
            self.pids["y"], "outer.sub", ("outer",),
        )

        plan = self._insert_y(_scope_doc(readers=("root",)), ["outer", "sub"])
        self.assertTrue(plan["ok"], plan["issues"])
        out = plan["doc"]
        self.assertEqual(out["variables"]["y"], _Y)
        self.assertEqual((_at(out, "outer")["variables"], _at(out, "outer", "sub")["variables"]), ({}, {}))
        self.assertEqual([e["path"] for e in sx.external_readers(out, ["outer", "sub"], "inst", "y")],
                         _reader_paths("root"))
        self.assertEqual(_at(out, "outer", "sub", "inst", "only")["outputs"], ["y"])
        self.assertEqual(_roundtrip(out), out)

    def test_migration_keeps_shadow_and_unrelated_detached_declarations(self):
        plan = self._insert_y(
            _scope_doc(readers=("sub",), shadow=True, idle=True, loose=True), ["outer", "sub"]
        )
        self.assertTrue(plan["ok"], plan["issues"])
        out = plan["doc"]
        self._assert_migrated(out, ["outer", "sub"])
        self.assertEqual(out["variables"]["loose"], {**_X, "description": "keep me"})
        self.assertEqual(_at(out, "shadow")["variables"]["y"], {**_Y, "description": "shadow y"})
        self.assertEqual(_at(out, "idle")["variables"]["y"], {**_Y, "description": "idle y"})

    def test_boundary_outputs_and_root_insertion_stay_connected(self):
        empty = _canonical({"version": 2, "variables": {"x": _X},
                            "modules": {"sub": {"variables": {}, "modules": {}}}})
        created = self._insert_y(empty, ["sub"], create=True, y_name="fresh")
        self.assertTrue(created["ok"], created["issues"])
        self.assertEqual((created["new_variables"], created["doc"]["variables"]["fresh"]),
                         (["fresh"], {"dtype": "float32"}))
        self.assertEqual(_at(created["doc"], "sub")["variables"], {})
        self.assertEqual(_at(created["doc"], "sub", "inst", "only")["outputs"], ["fresh"])

        doc = _scope_doc(readers=("root",))
        for path in ((), ("outer",)):
            with self.subTest(path=path):
                plan = self._insert_y(doc, path)
                self.assertTrue(plan["ok"], plan["issues"])
                out = plan["doc"]
                self.assertEqual(out["variables"]["y"], _Y)
                self.assertEqual([e["path"] for e in sx.external_readers(out, path, "inst", "y")],
                                 _reader_paths("root"))
                self.assertEqual(_roundtrip(out), out)
                if path:
                    self.assertEqual(_at(out, "outer")["variables"], {})

    def test_upgrade_reused_output_migrates_and_preserves_old_bindings(self):
        v1, pids1 = _version(SMALL)
        v2_source = copy.deepcopy(SMALL)
        v2_source["variables"]["y2"] = _X
        v2_source["modules"]["block"]["modules"]["emit"] = _add("x", "y2")
        v2, pids2 = _version(v2_source, previous=(v1, pids1), version=2)
        path = ["outer", "sub"]

        def prepared(doc):
            plan = sx.plan_insert(
                doc, path, "inst", v1,
                _specs(pids1, {"x": {"name": "x"}, "y": {"name": "w_out", "create": True}}),
                module_name="Block",
            )
            self.assertTrue(plan["ok"], plan["issues"])
            binding = _binding(path, "inst", "mod_0123456789ab", v1, plan["binding_ports"])
            upgraded = sx.plan_upgrade(
                plan["doc"], path, "inst", binding, v1, v2,
                {pids2["y2"]: {"name": "y", "create": False}}, module_name="Block",
            )
            return plan["doc"], upgraded

        doc1, plan = prepared(_scope_doc(readers=("sub",)))
        self.assertTrue(plan["ok"], plan["issues"])
        out = plan["doc"]
        self._assert_migrated(out, ["outer", "sub"])
        self.assertEqual(_at(out, "outer")["variables"], {})
        inst = _at(out, "outer", "sub", "inst")
        self.assertEqual(inst["modules"]["emit"]["outputs"], ["y"])
        self.assertEqual(inst["modules"]["only"]["outputs"], ["w_out"])
        self.assertEqual(
            plan["binding_ports"], {pids1["x"]: "x", pids1["y"]: "w_out", pids2["y2"]: "y"}
        )
        self.assertEqual(plan["new_variables"], [])
        self.assertEqual(
            plan["changes"]["added"],
            [{"portId": pids2["y2"], "direction": "output", "name": "y2"}],
        )

        _, blocked = prepared(_scope_doc(readers=("root", "sub")))
        self._assert_split(blocked, pids2["y2"], "outer.sub", ("root",))
        self.assertEqual(blocked["binding_ports"][pids1["y"]], "w_out")


class PlanUpgradeTests(unittest.TestCase):
    def _inserted(self):
        v1, pids = _v1()
        base = _canonical(
            {
                "version": 2,
                "variables": {
                    "x": {"dtype": "float32", "shape": ["B", "N"]},
                    "a": {"dtype": "float32"},
                },
                "modules": {},
            }
        )
        plan = _insert_v1(base, pids)
        self.assertTrue(plan["ok"], plan["issues"])
        binding = _binding([], "blk", "mod_0123456789ab", v1, plan["binding_ports"])
        return v1, pids, plan, binding

    def test_same_structure_upgrade_keeps_document_bytes(self) -> None:
        v1, pids, plan1, binding = self._inserted()
        doc1 = plan1["doc"]
        before = Document.load(json.dumps(doc1, ensure_ascii=False)).dump()
        self.assertEqual(json.dumps(doc1, ensure_ascii=False, indent=2), before)
        v2, pids2 = _version(
            BLOCK,
            previous=(v1, pids),
            version=2,
            rename={"a": "A in", "x": "X in", "y": "Y out"},
            order={"outputs": ["y", "z"]},
        )
        self.assertEqual(set(pids2.values()), set(pids.values()))
        plan = sx.plan_upgrade(doc1, [], "blk", binding, v1, v2, {})
        self.assertTrue(plan["ok"], plan["issues"])
        after = Document.load(json.dumps(plan["doc"], ensure_ascii=False)).dump()
        self.assertEqual(after, before)
        self.assertEqual(json.dumps(plan["doc"], ensure_ascii=False, indent=2), before)
        self.assertEqual(plan["new_variables"], [])
        self.assertEqual(plan["binding_ports"], binding["ports"])
        self.assertEqual(plan["changes"]["added"], [])
        self.assertEqual(plan["changes"]["removed"], [])
        self.assertTrue(plan["changes"]["reordered"])
        self.assertEqual(len(plan["changes"]["renamed"]), 3)
        by_id = {item["portId"]: item for item in plan["ports"]}
        for port_id in (pids["a"], pids["x"], pids["y"], pids["z"]):
            self.assertEqual(by_id[port_id]["status"], "kept")
            self.assertTrue(by_id[port_id]["keptBinding"])
            self.assertFalse(by_id[port_id]["needsBinding"])
            self.assertEqual(by_id[port_id]["binding"]["name"], binding["ports"][port_id])
            self.assertEqual(by_id[port_id]["oldPortId"], port_id)
        self.assertEqual(
            [p["portId"] for p in plan["ports"]],
            [pids["a"], pids["x"], pids["y"], pids["z"]],
        )
        same = sx.plan_upgrade(doc1, [], "blk", binding, v1, v1, {})
        self.assertFalse(same["ok"])
        self.assertIsNone(same["doc"])
        self.assertIn("upgrade-target", _codes(same))

    def test_upgrade_adds_port_requires_manual_rebind_and_preserves_old_bindings(self) -> None:
        v1, pids = _v1()
        v2, pids2 = _version(BLOCK_GAIN, previous=(v1, pids), version=2)
        base = _canonical(
            {
                "version": 2,
                "variables": {
                    "x": {"dtype": "float32", "shape": ["B", "N"]},
                    "a": {"dtype": "float32"},
                    "gain_x": {"dtype": "float32"},
                },
                "modules": {},
            }
        )
        plan1 = _insert_v1(base, pids)
        self.assertTrue(plan1["ok"], plan1["issues"])
        plan2 = _insert_v1(plan1["doc"], pids, prefix="other")
        self.assertTrue(plan2["ok"], plan2["issues"])
        doc2 = plan2["doc"]
        other_before = copy.deepcopy(doc2["modules"]["other"])
        binding = _binding([], "blk", "mod_0123456789ab", v1, plan1["binding_ports"])

        plan = sx.plan_upgrade(doc2, [], "blk", binding, v1, v2, {})
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertEqual(_codes(plan), ["rebind-required"])
        issue = _issue(plan, "rebind-required")
        self.assertEqual(issue["path"], f"bindings.{pids2['gain']}")
        self.assertIn("gain", issue["message"])
        self.assertIn("Block", issue["message"])
        self.assertIn("v2", issue["message"])
        by_id = {item["portId"]: item for item in plan["ports"]}
        gain = by_id[pids2["gain"]]
        self.assertEqual(gain["status"], "new")
        self.assertIsNone(gain["oldName"])
        self.assertIsNone(gain["oldPortId"])
        self.assertIsNone(gain["binding"])
        self.assertTrue(gain["needsBinding"])
        self.assertFalse(gain["keptBinding"])
        for key in ("a", "x", "z", "y"):
            kept = by_id[pids[key]]
            self.assertEqual(kept["status"], "kept")
            self.assertTrue(kept["keptBinding"])
            self.assertFalse(kept["needsBinding"])
            self.assertEqual(kept["oldName"], key)
            self.assertEqual(kept["oldPortId"], pids[key])
            self.assertEqual(kept["binding"]["name"], binding["ports"][pids[key]])
        self.assertEqual(plan["binding_ports"], binding["ports"])
        self.assertEqual(
            plan["changes"]["added"],
            [{"portId": pids2["gain"], "direction": "input", "name": "gain"}],
        )
        self.assertEqual(plan["changes"]["removed"], [])
        self.assertFalse(plan["changes"]["reordered"])
        self.assertEqual(plan["changes"]["outputImpacts"], [])

        plan = sx.plan_upgrade(
            doc2, [], "blk", binding, v1, v2, {pids2["gain"]: {"name": "gain_x"}}
        )
        self.assertTrue(plan["ok"], plan["issues"])
        by_id = {item["portId"]: item for item in plan["ports"]}
        gain = by_id[pids2["gain"]]
        self.assertEqual(gain["binding"], {"name": "gain_x"})
        self.assertFalse(gain["needsBinding"])
        self.assertFalse(gain["keptBinding"])
        self.assertEqual(
            plan["binding_ports"],
            {**binding["ports"], pids2["gain"]: "gain_x"},
        )
        doc3 = plan["doc"]
        self.assertEqual(doc3["modules"]["other"], other_before)
        self.assertEqual(plan["new_variables"], [])
        self.assertEqual(plan["changes"]["outputImpacts"], [])
        inst = doc3["modules"]["blk"]
        self.assertEqual(inst["modules"]["aside"]["inputs"], ["blk__tmp", "gain_x"])
        self.assertEqual(inst["modules"]["aside"]["outputs"], ["z_blk"])
        self.assertEqual(inst["modules"]["finish"]["inputs"], ["blk__tmp", "blk__gather"])
        self.assertEqual(inst["modules"]["finish"]["outputs"], ["y_blk"])
        self.assertEqual(inst["modules"]["mid"]["inputs"], ["blk__in0", "a"])
        self.assertEqual(
            inst["variables"],
            {
                "blk__gather": {"dtype": "float32"},
                "blk__in0": {"dtype": "float32"},
                "blk__tmp": {"dtype": "float32"},
            },
        )
        text = Document.load(json.dumps(doc3, ensure_ascii=False)).dump()
        self.assertEqual(json.loads(text), doc3)
        explicit = sx.plan_upgrade(
            doc2, [], "blk", binding, v1, v2,
            {pids2["gain"]: {"name": "gain_x"}, pids["x"]: {"name": "x"}},
        )
        self.assertTrue(explicit["ok"], explicit["issues"])
        by_id = {item["portId"]: item for item in explicit["ports"]}
        self.assertTrue(by_id[pids["x"]]["keptBinding"])
        self.assertEqual(by_id[pids["x"]]["binding"], {"name": "x"})

    def test_output_removal_or_rebind_requires_compatible_replacement(self) -> None:
        v1, pids = _v1()
        base = _readers_doc()
        plan1 = sx.plan_insert(base, [], "blk", v1, _specs(pids, {
            "a": {"name": "a"},
            "x": {"name": "x"},
            "z": {"name": "z_out", "create": True},
            "y": {"name": "y_out", "create": False},
        }), module_name="Block")
        self.assertTrue(plan1["ok"], plan1["issues"])
        doc1 = plan1["doc"]
        binding = _binding([], "blk", "mod_0123456789ab", v1, plan1["binding_ports"])
        readers = [
            {"path": "modules.sib.modules.sink.inputs[0]", "module": "modules.sib.modules.sink"},
            {"path": "modules.sib.modules.sink.inputs[1]", "module": "modules.sib.modules.sink"},
        ]
        self.assertEqual(sx.external_readers(doc1, [], "blk", "y_out"), readers)
        self.assertEqual(sx.external_readers(doc1, [], "blk", "z_out"), [])
        self.assertEqual(
            sx.external_readers(doc1, [], "blk", "a"),
            [
                {
                    "path": "modules.shadow.modules.w0.inputs[0]",
                    "module": "modules.shadow.modules.w0",
                },
                {
                    "path": "modules.shadow.modules.w0.inputs[1]",
                    "module": "modules.shadow.modules.w0",
                },
            ],
        )

        v2_no_y, pids_no_y = _version(BLOCK_NO_Y, previous=(v1, pids), version=2)
        plan = sx.plan_upgrade(doc1, [], "blk", binding, v1, v2_no_y, {})
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertIn("output-still-read", _codes(plan))
        issue = _issue(plan, "output-still-read")
        self.assertEqual(issue["path"], f"bindings.{pids['y']}")
        for text in ("y_out", "y", "sib", "Block", "v2"):
            self.assertIn(text, issue["message"])
        impacts = plan["changes"]["outputImpacts"]
        self.assertEqual(len(impacts), 1)
        self.assertEqual(impacts[0]["portId"], pids["y"])
        self.assertEqual(impacts[0]["variable"], "y_out")
        self.assertEqual(impacts[0]["readers"], readers)
        self.assertIsNone(impacts[0]["replacement"])
        removed = [p for p in plan["ports"] if p["status"] == "removed"]
        self.assertEqual([p["portId"] for p in removed], [pids["y"]])
        self.assertEqual(removed[0]["direction"], "output")
        self.assertEqual(removed[0]["name"], "y")
        self.assertIsNone(removed[0]["binding"])

        v2_y2, pids_y2 = _version(BLOCK_Y2, previous=(v1, pids), version=2)
        plan = sx.plan_upgrade(
            doc1, [], "blk", binding, v1, v2_y2,
            {pids_y2["y_new"]: {"name": "y_out", "create": False}},
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertNotIn("output-still-read", _codes(plan))
        impacts = plan["changes"]["outputImpacts"]
        self.assertEqual(len(impacts), 1)
        self.assertEqual(impacts[0]["variable"], "y_out")
        self.assertEqual(impacts[0]["readers"], readers)
        self.assertEqual(impacts[0]["replacement"], pids_y2["y_new"])
        self.assertEqual(
            [p["portId"] for p in plan["changes"]["removed"]], [pids["y"]]
        )
        self.assertEqual(
            [p["portId"] for p in plan["changes"]["added"]], [pids_y2["y_new"]]
        )
        doc2 = plan["doc"]
        self.assertEqual(doc2["modules"]["sib"], doc1["modules"]["sib"])
        self.assertEqual(doc2["modules"]["shadow"], doc1["modules"]["shadow"])
        self.assertEqual(
            doc2["modules"]["blk"]["modules"]["finish"]["outputs"], ["y_out"]
        )
        Document.load(json.dumps(doc2, ensure_ascii=False))

        v2_same, _ = _version(BLOCK, previous=(v1, pids), version=2, rename={"y": "Y out"})
        plan = sx.plan_upgrade(
            doc1, [], "blk", binding, v1, v2_same,
            {pids["y"]: {"name": "y_alt", "create": True}},
        )
        self.assertFalse(plan["ok"])
        self.assertIn("output-still-read", _codes(plan))
        impacts = plan["changes"]["outputImpacts"]
        self.assertEqual(impacts[0]["variable"], "y_out")
        self.assertIsNone(impacts[0]["replacement"])
        self.assertEqual(impacts[0]["readers"], readers)
        rebound = next(item for item in plan["ports"] if item["portId"] == pids["y"])
        self.assertFalse(rebound["keptBinding"])
        self.assertEqual(rebound["binding"]["name"], "y_alt")

        without_sib = copy.deepcopy(doc1)
        del without_sib["modules"]["sib"]
        doc_quiet = _canonical(without_sib)
        self.assertEqual(sx.external_readers(doc_quiet, [], "blk", "y_out"), [])
        stale = sx.plan_upgrade(
            doc_quiet, [], "blk", binding, v1, v2_no_y,
            {pids["y"]: {"name": "y_out", "create": True}},
        )
        self.assertFalse(stale["ok"])
        self.assertIsNone(stale["doc"])
        self.assertEqual(_codes(stale), ["binding-invalid"])
        stale_issue = _issue(stale, "binding-invalid")
        self.assertEqual(stale_issue["path"], f"bindings.{pids['y']}")
        self.assertIn("旧版本已移除的输出端口 y", stale_issue["message"])
        self.assertIn("status=removed", stale_issue["message"])
        self.assertIn("目标版本没有同名端口", stale_issue["message"])
        self.assertIn("重新绑定", stale_issue["message"])
        plan = sx.plan_upgrade(doc_quiet, [], "blk", binding, v1, v2_no_y, {})
        self.assertTrue(plan["ok"], plan["issues"])
        impacts = plan["changes"]["outputImpacts"]
        self.assertEqual(len(impacts), 1)
        self.assertEqual(impacts[0]["variable"], "y_out")
        self.assertEqual(impacts[0]["readers"], [])
        self.assertIsNone(impacts[0]["replacement"])
        doc3 = plan["doc"]
        self.assertNotIn("finish", doc3["modules"]["blk"]["modules"])
        self.assertEqual(doc3["modules"]["shadow"], doc_quiet["modules"]["shadow"])
        Document.load(json.dumps(doc3, ensure_ascii=False))

    def test_direction_change_is_remove_plus_new_port_with_new_id(self) -> None:
        v1, pids = _v1()
        v2, pids2 = _version(BLOCK_DIR, previous=(v1, pids), version=2)
        base = _canonical(
            {
                "version": 2,
                "variables": {
                    "x": {"dtype": "float32", "shape": ["B", "N"]},
                    "a_in": {"dtype": "float32"},
                },
                "modules": {},
            }
        )
        plan1 = sx.plan_insert(base, [], "blk", v1, _specs(pids, {
            "a": {"name": "a_in"},
            "x": {"name": "x"},
            "z": {"name": "z_o", "create": True},
            "y": {"name": "y_o", "create": True},
        }))
        self.assertTrue(plan1["ok"], plan1["issues"])
        doc1 = plan1["doc"]
        binding = _binding([], "blk", "mod_0123456789ab", v1, plan1["binding_ports"])
        old_ids = set(pids.values())
        self.assertNotEqual(pids2["a"], pids["a"])
        self.assertNotIn(pids2["a"], old_ids)
        self.assertNotIn(pids["a"], set(pids2.values()))

        plan = sx.plan_upgrade(doc1, [], "blk", binding, v1, v2, {})
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertEqual(_codes(plan), ["rebind-required"])
        self.assertEqual(
            _issue(plan, "rebind-required")["path"], f"bindings.{pids2['a']}"
        )
        by_id = {item["portId"]: item for item in plan["ports"]}
        new_a = by_id[pids2["a"]]
        self.assertEqual(new_a["status"], "new")
        self.assertEqual(new_a["direction"], "output")
        self.assertIsNone(new_a["oldName"])
        self.assertIsNone(new_a["oldPortId"])
        self.assertTrue(new_a["needsBinding"])
        self.assertIsNone(new_a["binding"])
        removed = [item for item in plan["ports"] if item["status"] == "removed"]
        self.assertEqual(len(removed), 1)
        self.assertEqual(removed[0]["portId"], pids["a"])
        self.assertEqual(removed[0]["direction"], "input")
        self.assertEqual(removed[0]["oldName"], "a")
        self.assertEqual(removed[0]["oldPortId"], pids["a"])
        self.assertEqual(plan["ports"][-1], removed[0])
        self.assertEqual(
            [p["portId"] for p in plan["changes"]["removed"]], [pids["a"]]
        )
        self.assertEqual(
            [p["portId"] for p in plan["changes"]["added"]], [pids2["a"]]
        )

        stale = sx.plan_upgrade(
            doc1, [], "blk", binding, v1, v2, {pids["a"]: {"name": "a_in"}}
        )
        self.assertFalse(stale["ok"])
        self.assertIsNone(stale["doc"])
        self.assertIn("binding-invalid", _codes(stale))
        stale_issue = _issue(stale, "binding-invalid")
        self.assertEqual(stale_issue["path"], f"bindings.{pids['a']}")
        self.assertIn("旧版本已移除的输入端口 a", stale_issue["message"])
        self.assertIn("status=removed", stale_issue["message"])
        self.assertIn("重新绑定", stale_issue["message"])
        self.assertIn(pids2["a"], stale_issue["message"])
        self.assertIn("改向", stale_issue["message"])
        self.assertIn("rebind-required", _codes(stale))

        unknown = sx.plan_upgrade(
            doc1, [], "blk", binding, v1, v2,
            {pids2["a"]: {"name": "a_new", "create": True},
             "p_ffffffffffff": {"name": "x"}},
        )
        self.assertEqual(_codes(unknown), ["binding-invalid"])
        unknown_issue = _issue(unknown, "binding-invalid")
        self.assertEqual(unknown_issue["path"], "bindings.p_ffffffffffff")
        self.assertEqual(
            unknown_issue["message"], "模块 Block v2 没有端口 'p_ffffffffffff'"
        )

        v2_all, pids_all = _version(BLOCK, version=2)
        self.assertTrue(set(pids_all.values()).isdisjoint(pids.values()))
        moved = sx.plan_upgrade(
            doc1, [], "blk", binding, v1, v2_all, {pids["a"]: {"name": "a_in"}}
        )
        moved_issue = _issue(moved, "binding-invalid")
        self.assertEqual(moved_issue["path"], f"bindings.{pids['a']}")
        self.assertIn(f"输入端口 a（{pids_all['a']}）", moved_issue["message"])
        self.assertIn("status=removed", moved_issue["message"])
        self.assertNotIn("改向", moved_issue["message"])

        plan = sx.plan_upgrade(
            doc1, [], "blk", binding, v1, v2,
            {pids2["a"]: {"name": "a_new", "create": True}},
        )
        self.assertTrue(plan["ok"], plan["issues"])
        self.assertEqual(plan["new_variables"], ["a_new"])
        self.assertEqual(
            plan["binding_ports"],
            {
                pids2["a"]: "a_new",
                pids2["x"]: "x",
                pids2["z"]: "z_o",
                pids2["y"]: "y_o",
            },
        )
        self.assertNotIn(pids["a"], plan["binding_ports"])
        doc2 = plan["doc"]
        self.assertEqual(doc2["variables"]["a_in"], {"dtype": "float32", "shape": []})
        self.assertEqual(doc2["variables"]["a_new"], {"dtype": "float32"})
        inst = doc2["modules"]["blk"]
        self.assertEqual(inst["modules"]["make_a"]["outputs"], ["a_new"])
        self.assertEqual(inst["modules"]["aside"]["outputs"], ["z_o"])
        self.assertEqual(inst["modules"]["finish"]["outputs"], ["y_o"])
        self.assertEqual(inst["modules"]["mid"]["inputs"], ["blk__in0", "blk__in0"])
        self.assertNotIn("a_in", json.dumps(inst))
        Document.load(json.dumps(doc2, ensure_ascii=False))


class OpsAndDependenciesTests(unittest.TestCase):
    def test_op_fingerprint_dependencies_and_publish_content(self) -> None:
        self.assertEqual(sx.op_fingerprint("add"), "module:vari_ai.module.Add")
        self.assertIsNone(sx.op_fingerprint("SgExpandNoSuchOp"))
        self.assertIsNone(sx.op_fingerprint(""))
        custom_source = inspect.getsource(SgExpandDouble)
        self.assertEqual(
            sx.op_fingerprint("sg_expand_double"),
            "sha256:" + hashlib.sha256(custom_source.replace("\r\n", "\n").encode("utf-8")).hexdigest(),
        )

        source_lf = "def SgExpandScale(x):\n    return x\n"
        install_shape_op(parse_shape_op(source_lf))
        expected = "sha256:" + hashlib.sha256(source_lf.encode("utf-8")).hexdigest()
        self.assertEqual(sx.op_fingerprint("SgExpandScale"), expected)
        source_crlf = "def SgExpandScaleCrlf(x):\r\n    return x\r\n"
        install_shape_op(parse_shape_op(source_crlf))
        self.assertEqual(
            sx.op_fingerprint("SgExpandScaleCrlf"),
            "sha256:" + hashlib.sha256(source_crlf.replace("\r\n", "\n").encode("utf-8")).hexdigest(),
        )

        shape_source = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [4, 8]},
                "y": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "variables": {},
                    "modules": {
                        "scale": {
                            "op": "SgExpandScale",
                            "inputs": ["x"],
                            "outputs": ["y"],
                        }
                    },
                }
            },
        }
        shape_version, shape_pids = _version(shape_source)
        self.assertEqual(
            shape_version["ops"],
            [{"name": "SgExpandScale", "fingerprint": expected}],
        )
        sp.validate_definition(shape_version)
        self.assertEqual(
            sx.check_ops(shape_version, "ScaleMod", "mod_0123456789ab"), []
        )
        v1, _ = _v1()
        self.assertEqual(sx.check_ops(v1, "Block", "mod_0123456789ab"), [])
        self.assertEqual(sx.collect_ops(v1["snapshot"]), v1["ops"])
        self.assertEqual(
            [item["name"] for item in v1["ops"]], ["add", "mul"]
        )

        tampered = copy.deepcopy(v1["snapshot"])
        tampered["modules"]["body"]["modules"]["finish"]["op"] = "SgExpandMissing"
        with self.assertRaises(sp.SubgraphError) as ctx:
            sx.collect_ops(tampered)
        issue = ctx.exception.issues[0]
        self.assertEqual(issue["code"], "unknown-op")
        self.assertEqual(issue["path"], "modules.body.modules.finish.op")
        self.assertIn("SgExpandMissing", issue["message"])

        bad = copy.deepcopy(v1)
        bad["ops"][0]["fingerprint"] = "sha256:" + "0" * 64
        issues = sx.check_ops(bad, "Block", "mod_0123456789ab")
        self.assertEqual([item["code"] for item in issues], ["op-mismatch"])
        message = issues[0]["message"]
        for text in ("add", "Block", "mod_0123456789ab", "v1", bad["ops"][0]["fingerprint"]):
            self.assertIn(text, message)
        missing = copy.deepcopy(v1)
        missing["ops"] = [{"name": "SgExpandMissing", "fingerprint": "sha256:" + "1" * 64}]
        issues = sx.check_ops(missing, "Block", "mod_0123456789ab")
        self.assertEqual([item["code"] for item in issues], ["op-missing"])
        self.assertIn("SgExpandMissing", issues[0]["message"])
        self.assertIn("Block", issues[0]["message"])

        parent = _parent()
        _, pids = _v1()
        bindings = _specs(pids, {
            "a": {"name": "a"},
            "x": {"name": "x"},
            "z": {"name": "z_new", "create": True},
            "y": {"name": "y_new", "create": True},
        })
        plan = sx.plan_insert(parent, [], "blk", bad, bindings)
        self.assertIn("op-mismatch", _codes(plan))
        self.assertIsNone(plan["doc"])
        plan = sx.plan_insert(parent, [], "blk", missing, bindings)
        self.assertIn("op-missing", _codes(plan))
        self.assertIsNone(plan["doc"])

        bindings_list = [
            {"path": ["block"], "name": "inner", "moduleId": "mod_bbbbbbbbbbbb", "version": 2, "definitionDigest": "b" * 64},
            {"path": ["block", "inner"], "name": "leaf", "moduleId": "mod_aaaaaaaaaaaa", "version": 1, "definitionDigest": "a" * 64},
            {"path": [], "name": "outside", "moduleId": "mod_cccccccccccc", "version": 1, "definitionDigest": "c" * 64},
            {"path": ["blockx"], "name": "near", "moduleId": "mod_dddddddddddd", "version": 1, "definitionDigest": "d" * 64},
            {"path": ["block"], "name": "inner", "moduleId": "mod_bbbbbbbbbbbb", "version": 2, "definitionDigest": "b" * 64},
        ]
        deps = sx.collect_dependencies(bindings_list, ["block"])
        self.assertEqual(
            deps,
            [
                {"moduleId": "mod_aaaaaaaaaaaa", "version": 1, "definitionDigest": "a" * 64},
                {"moduleId": "mod_bbbbbbbbbbbb", "version": 2, "definitionDigest": "b" * 64},
            ],
        )
        content = sp.content_digest(shape_version["snapshot"], deps, shape_version["ops"])
        self.assertEqual(
            content,
            sp.digest_json(
                {
                    "snapshot": shape_version["snapshot"],
                    "dependencies": deps,
                    "ops": shape_version["ops"],
                }
            ),
        )
        definition = {
            "snapshot": shape_version["snapshot"],
            "interface": shape_version["interface"],
            "dependencies": deps,
            "ops": shape_version["ops"],
        }
        self.assertEqual(sp.definition_digest(shape_version), shape_version["definitionDigest"])
        self.assertEqual(
            sp.definition_digest(definition),
            sp.digest_json(
                {
                    "snapshot": shape_version["snapshot"],
                    "interface": shape_version["interface"],
                    "dependencies": deps,
                    "ops": shape_version["ops"],
                }
            ),
        )
        other_deps = deps[:1]
        self.assertNotEqual(
            sp.content_digest(shape_version["snapshot"], other_deps, shape_version["ops"]),
            content,
        )
        many = [
            {
                "path": ["block"],
                "name": f"i{i}",
                "moduleId": f"mod_{i:012x}",
                "version": 1,
                "definitionDigest": f"{i:064x}",
            }
            for i in range(sp.MAX_DEPENDENCIES + 1)
        ]
        with self.assertRaises(sp.SubgraphError) as ctx:
            sx.collect_dependencies(many, ["block"])
        self.assertIn("limit-dependencies", [item["code"] for item in ctx.exception.issues])
        conflicting = copy.deepcopy(bindings_list)
        conflicting.append(
            {
                "path": ["block", "inner"],
                "name": "other",
                "moduleId": "mod_bbbbbbbbbbbb",
                "version": 2,
                "definitionDigest": "e" * 64,
            }
        )
        with self.assertRaises(sp.SubgraphError) as ctx:
            sx.collect_dependencies(conflicting, ["block"])
        self.assertIn("dependency-conflict", [item["code"] for item in ctx.exception.issues])

    def test_default_instance_name_sanitizes_and_avoids_collisions(self) -> None:
        doc = {
            "version": 2,
            "variables": {},
            "modules": {
                "Residual_Block": {"variables": {}, "modules": {}},
                "module": {"variables": {}, "modules": {}},
            },
        }
        self.assertEqual(sx.default_instance_name(doc, [], "Residual Block!"), "Residual_Block_2")
        self.assertEqual(sx.default_instance_name(doc, [], "123 go"), "m_123_go")
        self.assertEqual(sx.default_instance_name(doc, [], "___"), "module_2")
        self.assertEqual(sx.default_instance_name(doc, [], "!!!"), "module_2")
        self.assertEqual(sx.default_instance_name(doc, [], "fresh"), "fresh")


class LimitTests(unittest.TestCase):
    def test_limits_and_cycle_fail_whole_candidate(self) -> None:
        v_small, small_pids = _version(SMALL)
        parent = _canonical(
            {
                "version": 2,
                "variables": {
                    "x": {"dtype": "float32"},
                    "y": {"dtype": "float32"},
                },
                "modules": {
                    "loop": {"op": "add", "inputs": ["y", "y"], "outputs": ["x"]}
                },
            }
        )
        before = copy.deepcopy(parent)
        bindings = _specs(
            small_pids,
            {"x": {"name": "x"}, "y": {"name": "y", "create": False}},
        )
        plan = sx.plan_insert(parent, [], "blk", v_small, bindings)
        self.assertFalse(plan["ok"])
        self.assertIsNone(plan["doc"])
        self.assertIn("cycle", _codes(plan))
        self.assertEqual(parent, before)

        inner = {"variables": {}, "modules": {}}
        for index in range(31, -1, -1):
            inner = {"variables": {}, "modules": {f"n{index}": inner}}
        nested = {
            "version": 2,
            "variables": {"x": {"dtype": "float32"}},
            "modules": inner["modules"],
        }

        def deep_plan(path):
            return sx.plan_insert(
                nested,
                [f"n{i}" for i in range(path)],
                "blk",
                v_small,
                _specs(
                    small_pids,
                    {"x": {"name": "x"}, "y": {"name": "y_deep", "create": True}},
                ),
            )

        allowed = deep_plan(31)
        self.assertTrue(allowed["ok"], allowed["issues"])
        self.assertEqual(allowed["new_variables"], ["y_deep"])
        Document.load(json.dumps(allowed["doc"], ensure_ascii=False))
        rejected = deep_plan(32)
        self.assertFalse(rejected["ok"])
        self.assertIsNone(rejected["doc"])
        self.assertIn("limit-depth", _codes(rejected))
        self.assertIn("32", _issue(rejected, "limit-depth")["message"])

        def big(target_nodes):
            variables = {"x": {"dtype": "float32"}}
            modules = {}
            for index in range(target_nodes):
                variables[f"v{index}"] = {"dtype": "float32"}
                modules[f"m{index}"] = {
                    "op": "add",
                    "inputs": ["x", "x"],
                    "outputs": [f"v{index}"],
                }
            return {"version": 2, "variables": variables, "modules": modules}

        def big_plan(target_nodes):
            return sx.plan_insert(
                big(target_nodes),
                [],
                "blk",
                v_small,
                _specs(
                    small_pids,
                    {"x": {"name": "x"}, "y": {"name": "y_big", "create": True}},
                ),
            )

        too_big = big_plan(1999)
        self.assertFalse(too_big["ok"])
        self.assertIsNone(too_big["doc"])
        self.assertIn("limit-nodes", _codes(too_big))
        self.assertIn("2000", _issue(too_big, "limit-nodes")["message"])
        fits = big_plan(1998)
        self.assertTrue(fits["ok"], fits["issues"])
        Document.load(json.dumps(fits["doc"], ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
