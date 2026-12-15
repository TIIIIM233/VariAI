"""Subgraph ports: canonical snapshots, interface inheritance, and definition checks."""

from __future__ import annotations

import copy
import hashlib
import json
import unittest
from unittest import mock

from vari_ai import subgraph_ports as sp
from vari_ai.document import Document
from vari_ai.errors import VariError
from vari_ai.module import registered

# A subgraph that exercises reading/writing, lexical shadowing and a
# placeholder name conflict.  Boundary variables (x, a, z, y) are declared in
# the parent scope; private ones (in0, tmp, gather, priv) live inside.
BLOCK_MODEL = {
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
                "aside": {"op": "mul", "inputs": ["tmp", "a"], "outputs": ["z"]},
                "finish": {"op": "add", "inputs": ["tmp", "gather"], "outputs": ["y"]},
                "mid": {"op": "add", "inputs": ["in0", "a"], "outputs": ["tmp"]},
                "seed": {"op": "add", "inputs": ["x", "x"], "outputs": ["in0"]},
                "sub": {
                    "variables": {
                        "a": {"dtype": "float32"},
                        "priv": {"dtype": "float32"},
                    },
                    "modules": {
                        "s0": {"op": "add", "inputs": ["x", "x"], "outputs": ["a"]},
                        "s1": {"op": "add", "inputs": ["a", "a"], "outputs": ["priv"]},
                        "s2": {"op": "add", "inputs": ["x", "priv"], "outputs": ["gather"]},
                    },
                },
            },
        }
    },
}

# x is read and written inside block while resolving to the parent declaration.
AMBIGUOUS_MODEL = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": [2]},
        "b": {"dtype": "float32", "shape": [2]},
    },
    "modules": {
        "block": {
            "variables": {"t": {"dtype": "float32"}},
            "modules": {
                "read": {"op": "add", "inputs": ["x", "x"], "outputs": ["t"]},
                "write": {"op": "add", "inputs": ["b", "b"], "outputs": ["x"]},
            },
        }
    },
}

# Raw document whose subgraph reads a name no ancestor scope declares.
UNDECLARED_MODEL = {
    "version": 2,
    "variables": {"y": {"dtype": "float32"}},
    "modules": {
        "block": {
            "variables": {},
            "modules": {"m": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}},
        }
    },
}


def _pid(seed: str, direction: str, key: str) -> str:
    return "p_" + hashlib.sha256(f"{seed}:{direction}:{key}".encode()).hexdigest()[:12]


def _definition():
    built = sp.build_snapshot(BLOCK_MODEL, [], "block")
    candidates = built["candidates"]
    seed = sp.content_digest(built["snapshot"], [], []) + ":v1"
    iface = sp.build_interface(candidates, seed=seed)
    definition = {
        "snapshot": built["snapshot"],
        "interface": iface["interface"],
        "dependencies": [
            {
                "moduleId": "mod_0123456789ab",
                "version": 1,
                "definitionDigest": "a" * 64,
            }
        ],
        "ops": [
            {"name": "add", "fingerprint": "module:vari_ai.module.Add"},
            {"name": "mul", "fingerprint": None},
        ],
    }
    return definition, iface, built


class SubgraphErrorTests(unittest.TestCase):
    def test_error_type_and_helpers(self) -> None:
        err = sp.SubgraphError("坏子图")
        self.assertIsInstance(err, VariError)
        self.assertEqual(err.code, "subgraph")
        self.assertEqual(
            err.issues, [{"path": "", "code": "subgraph", "message": "坏子图"}]
        )
        single = sp.issue("modules.x", "boundary-ambiguous", "变量 x 有歧义")
        self.assertEqual(
            single,
            {"path": "modules.x", "code": "boundary-ambiguous", "message": "变量 x 有歧义"},
        )
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.fail(single)
        self.assertEqual(ctx.exception.issues, [single])
        self.assertEqual(ctx.exception.code, "subgraph")
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.fail([single, sp.issue("modules.y", "uses", "坏用途")])
        self.assertEqual(len(ctx.exception.issues), 2)
        self.assertIn("坏用途", str(ctx.exception))


class DigestTests(unittest.TestCase):
    def test_canonical_json_and_digests_are_deterministic(self) -> None:
        left = {"b": 1, "a": [2, {"z": 3, "y": "值"}]}
        right = {"a": [2, {"y": "值", "z": 3}], "b": 1}
        canonical = sp.canonical_json(left)
        self.assertEqual(canonical, '{"a":[2,{"y":"值","z":3}],"b":1}')
        self.assertEqual(canonical, sp.canonical_json(right))
        self.assertNotIn(" ", canonical)

        expected = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        self.assertEqual(sp.digest_json(left), expected)
        self.assertEqual(sp.digest_json(right), expected)
        self.assertEqual(len(expected), 64)
        self.assertNotEqual(sp.digest_json({"a": 1}), sp.digest_json({"a": 2}))

        self.assertEqual(
            sp.model_digest("abc"), hashlib.sha256(b"abc").hexdigest()
        )
        self.assertEqual(len(sp.model_digest("abc")), 64)
        self.assertNotEqual(sp.model_digest("abc"), sp.model_digest("abc\n"))

        definition, iface, built = _definition()
        snapshot = built["snapshot"]
        content = sp.content_digest(snapshot, definition["dependencies"], definition["ops"])
        self.assertEqual(content, sp.content_digest(definition))
        self.assertEqual(
            content,
            sp.digest_json(
                {
                    "snapshot": snapshot,
                    "dependencies": definition["dependencies"],
                    "ops": definition["ops"],
                }
            ),
        )
        self.assertEqual(sp.definition_digest(definition), sp.definition_digest(copy.deepcopy(definition)))
        self.assertEqual(
            sp.definition_digest(definition),
            sp.digest_json(
                {
                    "snapshot": definition["snapshot"],
                    "interface": definition["interface"],
                    "dependencies": definition["dependencies"],
                    "ops": definition["ops"],
                }
            ),
        )
        # Content digest ignores the interface; definition digest does not.
        other_interface = copy.deepcopy(definition)
        other_interface["interface"]["inputs"][0]["name"] = "改名"
        self.assertEqual(sp.content_digest(other_interface), content)
        self.assertNotEqual(sp.definition_digest(other_interface), sp.definition_digest(definition))

        # New ids are ignored by semantic_digest; inherited old ids are not.
        ports = iface["interface"]
        all_ids = [port["portId"] for key in ("inputs", "outputs") for port in ports[key]]
        new_ids = {"inputs": [], "outputs": []}
        for key in ("inputs", "outputs"):
            for index, _port in enumerate(ports[key]):
                new_ids[key].append("p_" + format(index + (0 if key == "inputs" else 10), "012x"))
        renumbered = copy.deepcopy(definition)
        for key in ("inputs", "outputs"):
            for index, port in enumerate(renumbered["interface"][key]):
                port["portId"] = new_ids[key][index]
        origins_new = {
            pid: None for key in ("inputs", "outputs") for pid in new_ids[key]
        }
        self.assertEqual(
            sp.semantic_digest(renumbered, origins_new),
            sp.semantic_digest(definition, {pid: None for pid in all_ids}),
        )
        self.assertNotEqual(
            sp.definition_digest(renumbered), sp.definition_digest(definition)
        )
        inherited = {pid: "p_" + "0" * 12 for pid in all_ids}
        self.assertNotEqual(
            sp.semantic_digest(definition, inherited),
            sp.semantic_digest(definition, {pid: None for pid in all_ids}),
        )
        # The semantic port shape is fixed by the contract.
        semantic = sp.digest_json(
            {
                "snapshot": definition["snapshot"],
                "interface": {
                    "inputs": [
                        {
                            "portId": None,
                            "direction": "input",
                            "name": "a",
                            "placeholder": "in0_2",
                            "dtype": "float32",
                            "shape": None,
                            "uses": ["modules.aside.inputs[1]", "modules.mid.inputs[1]"],
                        },
                        {
                            "portId": None,
                            "direction": "input",
                            "name": "x",
                            "placeholder": "in1",
                            "dtype": "float32",
                            "shape": ["B", "N"],
                            "uses": [
                                "modules.seed.inputs[0]",
                                "modules.seed.inputs[1]",
                                "modules.sub.modules.s0.inputs[0]",
                                "modules.sub.modules.s0.inputs[1]",
                                "modules.sub.modules.s2.inputs[0]",
                            ],
                        },
                    ],
                    "outputs": [
                        {
                            "portId": None,
                            "direction": "output",
                            "name": "z",
                            "placeholder": "out0",
                            "dtype": "float32",
                            "shape": None,
                            "uses": ["modules.aside.outputs[0]"],
                        },
                        {
                            "portId": None,
                            "direction": "output",
                            "name": "y",
                            "placeholder": "out1",
                            "dtype": "float32",
                            "shape": None,
                            "uses": ["modules.finish.outputs[0]"],
                        },
                    ],
                },
                "dependencies": definition["dependencies"],
                "ops": definition["ops"],
            }
        )
        self.assertEqual(
            sp.semantic_digest(definition, {pid: None for pid in all_ids}), semantic
        )


class SnapshotTests(unittest.TestCase):
    def test_infer_candidates_order_uses_and_ambiguity(self) -> None:
        before = copy.deepcopy(BLOCK_MODEL)
        built = sp.build_snapshot(BLOCK_MODEL, [], "block")
        self.assertEqual(BLOCK_MODEL, before)
        candidates = built["candidates"]
        # inputs first, then outputs, each in first-use order.
        self.assertEqual(
            [(c["key"], c["direction"], c["placeholder"]) for c in candidates],
            [
                ("a", "input", "in0_2"),
                ("x", "input", "in1"),
                ("z", "output", "out0"),
                ("y", "output", "out1"),
            ],
        )
        self.assertEqual(
            [c["defaultName"] for c in candidates], ["a", "x", "z", "y"]
        )
        self.assertEqual(set(candidates[0]), {
            "key", "direction", "placeholder", "dtype", "shape", "uses", "defaultName",
        })
        by_key = {c["key"]: c for c in candidates}
        self.assertEqual(by_key["a"]["dtype"], "float32")
        # Declared shapes only: a/z/y were never declared with a shape even
        # though inference produces ("B", "N") for them.
        self.assertIsNone(by_key["a"]["shape"])
        self.assertEqual(by_key["x"]["shape"], ["B", "N"])
        self.assertIsNone(by_key["z"]["shape"])
        self.assertIsNone(by_key["y"]["shape"])
        self.assertEqual(
            by_key["a"]["uses"],
            ["modules.aside.inputs[1]", "modules.mid.inputs[1]"],
        )
        self.assertEqual(
            by_key["x"]["uses"],
            [
                "modules.seed.inputs[0]",
                "modules.seed.inputs[1]",
                "modules.sub.modules.s0.inputs[0]",
                "modules.sub.modules.s0.inputs[1]",
                "modules.sub.modules.s2.inputs[0]",
            ],
        )
        self.assertEqual(by_key["z"]["uses"], ["modules.aside.outputs[0]"])
        self.assertEqual(by_key["y"]["uses"], ["modules.finish.outputs[0]"])

        # A Document and its source JSON agree on ownership and declarations.
        document = Document.load(json.dumps(BLOCK_MODEL))
        from_document = sp.build_snapshot(document, [], "block")
        self.assertEqual(from_document, built)

        # Read and written in the same subgraph: reject and name the variable.
        raw = copy.deepcopy(AMBIGUOUS_MODEL)
        for source in (AMBIGUOUS_MODEL, Document.load(json.dumps(AMBIGUOUS_MODEL))):
            with self.assertRaises(sp.SubgraphError) as ctx:
                sp.build_snapshot(source, [], "block")
            codes = [item["code"] for item in ctx.exception.issues]
            self.assertIn("boundary-ambiguous", codes)
            issue = next(i for i in ctx.exception.issues if i["code"] == "boundary-ambiguous")
            self.assertIn("x", issue["message"])
            self.assertIn("modules.read.inputs[0]", issue["message"])
            self.assertIn("modules.write.outputs[0]", issue["message"])
            self.assertTrue(issue["path"].startswith("modules."))
        self.assertEqual(AMBIGUOUS_MODEL, raw)

        # A name not visible on the parent chain is undeclared.
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(UNDECLARED_MODEL, [], "block")
        issue = ctx.exception.issues[0]
        self.assertEqual(issue["code"], "boundary-undeclared")
        self.assertEqual(issue["path"], "modules.m.inputs[0]")
        self.assertIn("x", issue["message"])

    def test_snapshot_placeholders_replace_only_resolved_boundary_uses(self) -> None:
        source = copy.deepcopy(BLOCK_MODEL)
        built = sp.build_snapshot(source, [], "block")
        snapshot = built["snapshot"]
        self.assertEqual(source, BLOCK_MODEL)

        self.assertEqual(set(snapshot), {"version", "variables", "modules"})
        self.assertEqual(snapshot["version"], 2)
        self.assertEqual(set(snapshot["modules"]), {"body"})
        self.assertEqual(
            snapshot["variables"],
            {
                "in0_2": {"dtype": "float32"},
                "in1": {"dtype": "float32", "shape": ["B", "N"]},
                "out0": {"dtype": "float32"},
                "out1": {"dtype": "float32"},
            },
        )
        body = snapshot["modules"]["body"]
        # Private declarations of the subgraph stay private; boundary names
        # are not left behind inside the body.
        self.assertEqual(
            body["variables"],
            {
                "gather": {"dtype": "float32"},
                "in0": {"dtype": "float32"},
                "tmp": {"dtype": "float32"},
            },
        )
        modules = body["modules"]
        self.assertEqual(modules["aside"]["inputs"], ["tmp", "in0_2"])
        self.assertEqual(modules["aside"]["outputs"], ["out0"])
        self.assertEqual(modules["finish"]["inputs"], ["tmp", "gather"])
        self.assertEqual(modules["finish"]["outputs"], ["out1"])
        self.assertEqual(modules["mid"]["inputs"], ["in0", "in0_2"])
        self.assertEqual(modules["mid"]["outputs"], ["tmp"])
        # Private in0 survives untouched even though it forced the placeholder
        # conflict suffix on the boundary port.
        self.assertEqual(modules["seed"]["inputs"], ["in1", "in1"])
        self.assertEqual(modules["seed"]["outputs"], ["in0"])
        # a inside sub is a private shadow; only x is a real boundary use.
        self.assertEqual(modules["sub"]["variables"], {
            "a": {"dtype": "float32"},
            "priv": {"dtype": "float32"},
        })
        self.assertEqual(modules["sub"]["modules"]["s0"]["inputs"], ["in1", "in1"])
        self.assertEqual(modules["sub"]["modules"]["s0"]["outputs"], ["a"])
        self.assertEqual(modules["sub"]["modules"]["s1"]["inputs"], ["a", "a"])
        self.assertEqual(modules["sub"]["modules"]["s2"]["inputs"], ["in1", "priv"])
        self.assertEqual(modules["sub"]["modules"]["s2"]["outputs"], ["gather"])

        # No library fields anywhere.
        def walk_scope(scope: dict) -> None:
            self.assertLessEqual(set(scope), {"variables", "modules"})
            for variable_body in scope.get("variables", {}).values():
                self.assertLessEqual(set(variable_body), {"dtype", "shape"})
            for node in scope.get("modules", {}).values():
                if "op" in node:
                    self.assertLessEqual(
                        set(node), {"op", "inputs", "outputs", "axis"}
                    )
                else:
                    walk_scope(node)

        walk_scope(body)
        for key in ("moduleId", "portId", "instanceId", "definitionDigest", "library"):
            self.assertNotIn(key, json.dumps(snapshot))

        # The snapshot is a loadable v2 document and re-serialises stably.
        loaded = Document.load(json.dumps(snapshot))
        self.assertEqual(Document.load(loaded.dump()).dump(), loaded.dump())
        self.assertNotIn("library", json.dumps(loaded.dump()))

        # Nested target path: sub under block sees x from the root and
        # gather from block's private declarations.
        nested = sp.build_snapshot(BLOCK_MODEL, ["block"], "sub")
        self.assertEqual(
            [c["key"] for c in nested["candidates"]], ["x", "gather"]
        )
        self.assertEqual(
            nested["candidates"][0]["placeholder"], "in0"
        )
        self.assertEqual(
            nested["candidates"][0]["uses"],
            [
                "modules.s0.inputs[0]",
                "modules.s0.inputs[1]",
                "modules.s2.inputs[0]",
            ],
        )
        self.assertEqual(nested["candidates"][1]["placeholder"], "out0")
        self.assertEqual(nested["snapshot"]["variables"], {
            "in0": {"dtype": "float32", "shape": ["B", "N"]},
            "out0": {"dtype": "float32"},
        })
        Document.load(json.dumps(nested["snapshot"]))

        # Missing target and non-subgraph target are reported, not guessed.
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(BLOCK_MODEL, [], "nope")
        self.assertEqual(ctx.exception.issues[0]["code"], "subgraph-missing")
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.nope")
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(BLOCK_MODEL, [], "x")
        self.assertEqual(ctx.exception.issues[0]["code"], "subgraph-missing")

    def test_snapshot_shadowed_private_name_is_not_a_boundary(self) -> None:
        # block declares a private x that shadows root x, and private names
        # occupy in0/in0_2 so the boundary placeholder has to fall through to
        # in0_3.  The untouched root x is still used by a sibling subgraph.
        model = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [2]},
                "k": {"dtype": "float32", "shape": [2]},
                "y": {"dtype": "float32"},
                "z": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "variables": {
                        "x": {"dtype": "float32"},
                        "in0": {"dtype": "float32"},
                        "in0_2": {"dtype": "float32"},
                    },
                    "modules": {
                        "seed": {"op": "add", "inputs": ["k", "k"], "outputs": ["x"]},
                        "a": {"op": "add", "inputs": ["x", "x"], "outputs": ["in0_2"]},
                        "b": {"op": "mul", "inputs": ["in0_2", "k"], "outputs": ["y"]},
                    },
                },
                "use": {"op": "add", "inputs": ["x", "x"], "outputs": ["z"]},
            },
        }
        built = sp.build_snapshot(model, [], "block")
        self.assertEqual(
            [(c["key"], c["placeholder"]) for c in built["candidates"]],
            [("k", "in0_3"), ("y", "out0")],
        )
        self.assertEqual(
            built["candidates"][0]["uses"],
            [
                "modules.b.inputs[1]",
                "modules.seed.inputs[0]",
                "modules.seed.inputs[1]",
            ],
        )
        body = built["snapshot"]["modules"]["body"]
        self.assertEqual(set(body["variables"]), {"in0", "in0_2", "x"})
        self.assertEqual(body["modules"]["a"]["inputs"], ["x", "x"])
        self.assertEqual(body["modules"]["seed"]["outputs"], ["x"])
        self.assertEqual(body["modules"]["b"]["inputs"], ["in0_2", "in0_3"])
        self.assertEqual(
            built, sp.build_snapshot(Document.load(json.dumps(model)), [], "block")
        )
        Document.load(json.dumps(built["snapshot"]))

    def test_snapshot_limits_are_checked_before_building(self) -> None:
        with mock.patch.object(sp, "MAX_NODES", 3):
            with self.assertRaises(sp.SubgraphError) as ctx:
                sp.build_snapshot(BLOCK_MODEL, [], "block")
            issue = ctx.exception.issues[0]
            self.assertEqual(issue["code"], "limit-nodes")
            self.assertEqual(issue["path"], "modules.seed")
        with mock.patch.object(sp, "MAX_DEPTH", 1):
            with self.assertRaises(sp.SubgraphError) as ctx:
                sp.build_snapshot(BLOCK_MODEL, [], "block")
            issue = ctx.exception.issues[0]
            self.assertEqual(issue["code"], "limit-depth")
            self.assertEqual(issue["path"], "modules.sub")
        with mock.patch.object(sp, "MAX_SNAPSHOT_BYTES", 64):
            with self.assertRaises(sp.SubgraphError) as ctx:
                sp.build_snapshot(BLOCK_MODEL, [], "block")
            issue = ctx.exception.issues[0]
            self.assertEqual(issue["code"], "limit-bytes")
            self.assertEqual(issue["path"], "modules.body")
        with mock.patch.object(sp, "MAX_PORTS", 1):
            with self.assertRaises(sp.SubgraphError) as ctx:
                sp.build_snapshot(BLOCK_MODEL, [], "block")
            issue = ctx.exception.issues[0]
            self.assertEqual(issue["code"], "limit-ports")
            self.assertEqual(issue["path"], "modules.body")
        # Limits win over boundary ambiguity.
        with mock.patch.object(sp, "MAX_NODES", 1):
            with self.assertRaises(sp.SubgraphError) as ctx:
                sp.build_snapshot(AMBIGUOUS_MODEL, [], "block")
            self.assertEqual(ctx.exception.issues[0]["code"], "limit-nodes")

    def test_snapshot_variable_names_are_bounded(self) -> None:
        long_name = "v" * (sp.MAX_VARIABLE_NAME + 1)
        model = {
            "version": 2,
            "variables": {long_name: {"dtype": "float32"}},
            "modules": {
                "block": {
                    "variables": {long_name: {"dtype": "float32"}},
                    "modules": {},
                }
            },
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(model, [], "block")
        self.assertEqual(ctx.exception.issues[0]["code"], "limit-name")


class InterfaceTests(unittest.TestCase):
    def _candidates(self):
        return sp.build_snapshot(BLOCK_MODEL, [], "block")["candidates"]

    def test_interface_inheritance_mapping_and_diff(self) -> None:
        candidates = self._candidates()
        seed = "seed-tests:v1"
        built = sp.build_interface(candidates, seed=seed)
        iface = built["interface"]
        origins = built["port_origins"]
        self.assertEqual(set(iface), {"inputs", "outputs"})
        self.assertEqual([p["name"] for p in iface["inputs"]], ["a", "x"])
        self.assertEqual([p["name"] for p in iface["outputs"]], ["z", "y"])
        self.assertEqual([p["placeholder"] for p in iface["inputs"]], ["in0_2", "in1"])
        self.assertEqual([p["placeholder"] for p in iface["outputs"]], ["out0", "out1"])
        expected_ids = {
            "a": _pid(seed, "input", "a"),
            "x": _pid(seed, "input", "x"),
            "z": _pid(seed, "output", "z"),
            "y": _pid(seed, "output", "y"),
        }
        self.assertEqual(
            [p["portId"] for p in iface["inputs"]],
            [expected_ids["a"], expected_ids["x"]],
        )
        self.assertEqual(
            [p["portId"] for p in iface["outputs"]],
            [expected_ids["z"], expected_ids["y"]],
        )
        for port in (*iface["inputs"], *iface["outputs"]):
            self.assertEqual(
                set(port),
                {"portId", "name", "placeholder", "dtype", "shape", "uses"},
            )
        self.assertEqual(
            origins, {pid: None for pid in expected_ids.values()}
        )

        # Overrides may reorder and rename without changing identity.
        overridden = sp.build_interface(
            candidates,
            seed=seed,
            inputs=["x", {"key": "a", "name": "输入 A"}],
            outputs=[{"key": "y", "name": "输出 Y"}, "z"],
        )
        self.assertEqual(
            [p["name"] for p in overridden["interface"]["inputs"]],
            ["x", "输入 A"],
        )
        self.assertEqual(
            [p["placeholder"] for p in overridden["interface"]["inputs"]],
            ["in1", "in0_2"],
        )
        self.assertEqual(
            [p["name"] for p in overridden["interface"]["outputs"]],
            ["输出 Y", "z"],
        )
        self.assertEqual(
            [p["portId"] for p in overridden["interface"]["inputs"]],
            [expected_ids["x"], expected_ids["a"]],
        )
        self.assertEqual(
            [p["portId"] for p in overridden["interface"]["outputs"]],
            [expected_ids["y"], expected_ids["z"]],
        )
        mapping_form = sp.build_interface(
            candidates, seed=seed, inputs={"x": "X", "a": "A"}
        )
        self.assertEqual(
            [p["name"] for p in mapping_form["interface"]["inputs"]], ["X", "A"]
        )

        # Display names are non-empty, bounded and unique across both lists.
        cases = [
            (
                {"inputs": [{"key": "a", "name": "同名"}, {"key": "x", "name": "同名"}]},
                "interface.inputs[1].name",
                "duplicate-name",
            ),
            (
                {"inputs": ["a", "x"], "outputs": [{"key": "z", "name": "a"}, "y"]},
                "interface.outputs[0].name",
                "duplicate-name",
            ),
            (
                {"inputs": [{"key": "a", "name": "名" * 81}, "x"]},
                "interface.inputs[0].name",
                "limit-name",
            ),
            (
                {"inputs": [{"key": "a", "name": "  "}, "x"]},
                "interface.inputs[0].name",
                "name",
            ),
            (
                {"inputs": ["a", "z", "x"]},
                "interface.inputs[1]",
                "direction",
            ),
            (
                {"inputs": ["a", "nope", "x"]},
                "interface.inputs[1]",
                "unknown-key",
            ),
            (
                {"inputs": ["a", "a", "x"]},
                "interface.inputs[1]",
                "duplicate-key",
            ),
            (
                {"inputs": ["a"]},
                "interface.inputs",
                "missing-port",
            ),
        ]
        for kwargs, path, code in cases:
            with self.subTest(code=code, path=path):
                with self.assertRaises(sp.SubgraphError) as ctx:
                    sp.build_interface(candidates, seed=seed, **kwargs)
                self.assertEqual(ctx.exception.issues[0]["path"], path)
                self.assertEqual(ctx.exception.issues[0]["code"], code)

        # Same-direction inheritance keeps old ids even when renamed/reordered.
        old_pid = {
            p["name"]: p["portId"]
            for p in (*iface["inputs"], *iface["outputs"])
        }
        inherited = sp.build_interface(
            candidates,
            seed="another-seed:v2",
            inputs=["x", "a"],
            outputs=["y", "z"],
            previous_ports=iface,
            port_map={
                "a": old_pid["a"],
                "x": old_pid["x"],
                "z": old_pid["z"],
                "y": old_pid["y"],
            },
        )
        self.assertEqual(
            [p["portId"] for p in inherited["interface"]["inputs"]],
            [old_pid["x"], old_pid["a"]],
        )
        self.assertEqual(
            [p["portId"] for p in inherited["interface"]["outputs"]],
            [old_pid["y"], old_pid["z"]],
        )
        self.assertEqual(
            inherited["port_origins"],
            {old_pid[key]: old_pid[key] for key in old_pid},
        )

        # Without an explicit mapping new ports get new ids (old ids unused).
        partial = sp.build_interface(
            candidates,
            seed="fresh-seed:v2",
            previous_ports=iface,
            port_map={"x": old_pid["x"], "a": old_pid["a"]},
        )
        self.assertEqual(
            [p["portId"] for p in partial["interface"]["inputs"]],
            [old_pid["a"], old_pid["x"]],
        )
        for port in partial["interface"]["outputs"]:
            self.assertNotIn(port["portId"], old_pid.values())
            self.assertIsNone(partial["port_origins"][port["portId"]])
        self.assertEqual(
            partial["interface"]["outputs"][0]["portId"],
            _pid("fresh-seed:v2", "output", "z"),
        )

        # Wrong-direction mapping is rejected; a direction change is new id.
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_interface(
                candidates,
                seed=seed,
                previous_ports=iface,
                port_map={"a": old_pid["z"]},
            )
        self.assertEqual(ctx.exception.issues[0]["path"], "interface.inputs[0]")
        self.assertEqual(ctx.exception.issues[0]["code"], "direction")
        old_out_a = _pid("old-seed:v0", "output", "a")
        old_alternate = {
            "inputs": [],
            "outputs": [
                {
                    "portId": old_out_a,
                    "name": "a",
                    "placeholder": "out9",
                    "dtype": "float32",
                    "shape": None,
                    "uses": ["modules.x.outputs[0]"],
                }
            ],
        }
        changed = sp.build_interface(candidates, seed=seed, previous_ports=old_alternate)
        self.assertEqual(
            changed["interface"]["inputs"][0]["portId"],
            _pid(seed, "input", "a"),
        )
        self.assertNotEqual(changed["interface"]["inputs"][0]["portId"], old_out_a)
        self.assertNotIn(old_out_a, changed["port_origins"])
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_interface(
                candidates,
                seed=seed,
                previous_ports=old_alternate,
                port_map={"a": old_out_a},
            )
        self.assertEqual(ctx.exception.issues[0]["code"], "direction")

        # One-to-one mapping, unknown targets, and historical id collisions.
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_interface(
                candidates,
                seed=seed,
                previous_ports=iface,
                port_map={"a": old_pid["x"], "x": old_pid["x"]},
            )
        self.assertEqual(ctx.exception.issues[0]["path"], "interface.inputs[1]")
        self.assertEqual(ctx.exception.issues[0]["code"], "duplicate-map")
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_interface(
                candidates,
                seed=seed,
                previous_ports=iface,
                port_map={"a": "p_" + "0" * 12},
            )
        self.assertEqual(ctx.exception.issues[0]["path"], "interface.inputs[0]")
        self.assertEqual(ctx.exception.issues[0]["code"], "unknown-port")
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_interface(
                candidates,
                seed=seed,
                previous_ports=iface,
                port_map={"nope": old_pid["a"]},
            )
        self.assertEqual(ctx.exception.issues[0]["path"], "port_map.nope")
        self.assertEqual(ctx.exception.issues[0]["code"], "unknown-key")
        historical_collision = {
            "inputs": [],
            "outputs": [
                {
                    "portId": _pid(seed, "output", "z"),
                    "name": "z",
                    "placeholder": "out9",
                    "dtype": "float32",
                    "shape": None,
                    "uses": ["modules.x.outputs[0]"],
                }
            ],
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_interface(
                candidates, seed=seed, previous_ports=historical_collision
            )
        self.assertEqual(ctx.exception.issues[0]["path"], "interface.outputs[0].portId")
        self.assertEqual(ctx.exception.issues[0]["code"], "port-id-conflict")

        # A flat previous-port list with explicit directions is accepted too.
        flat = [
            {"portId": old_pid["a"], "direction": "input", "name": "a"},
            {"portId": old_pid["x"], "direction": "input", "name": "x"},
            {"portId": old_pid["z"], "direction": "output", "name": "z"},
            {"portId": old_pid["y"], "direction": "output", "name": "y"},
        ]
        from_flat = sp.build_interface(
            candidates,
            seed="flat-seed:v2",
            previous_ports=flat,
            port_map={"a": old_pid["a"]},
        )
        self.assertEqual(from_flat["interface"]["inputs"][0]["portId"], old_pid["a"])

        # Diff classification.
        def port(pid: str, name: str) -> dict:
            return {
                "portId": pid,
                "name": name,
                "placeholder": "p",
                "dtype": "float32",
                "shape": None,
                "uses": [],
            }

        old = {
            "inputs": [port("p_a", "a"), port("p_b", "b")],
            "outputs": [port("p_y", "y")],
        }
        new = {
            "inputs": [port("p_b", "b2"), port("p_a", "a"), port("p_c", "c")],
            "outputs": [port("p_y", "y"), port("p_z", "z")],
        }
        diff = sp.diff_interfaces(old, new)
        self.assertEqual(set(diff), {"kept", "renamed", "added", "removed", "reordered"})
        self.assertEqual(
            diff["kept"],
            [
                {"portId": "p_a", "direction": "input", "name": "a"},
                {"portId": "p_y", "direction": "output", "name": "y"},
            ],
        )
        self.assertEqual(
            diff["renamed"],
            [{"portId": "p_b", "direction": "input", "from": "b", "to": "b2"}],
        )
        self.assertEqual(
            diff["added"],
            [
                {"portId": "p_c", "direction": "input", "name": "c"},
                {"portId": "p_z", "direction": "output", "name": "z"},
            ],
        )
        self.assertEqual(diff["removed"], [])
        self.assertIs(diff["reordered"], True)

        renamed_only = sp.diff_interfaces(
            old,
            {
                "inputs": [port("p_a", "a"), port("p_b", "b2")],
                "outputs": [port("p_y", "y")],
            },
        )
        self.assertEqual(
            renamed_only["renamed"],
            [{"portId": "p_b", "direction": "input", "from": "b", "to": "b2"}],
        )
        self.assertEqual(len(renamed_only["kept"]), 2)
        self.assertEqual(renamed_only["added"], [])
        self.assertEqual(renamed_only["removed"], [])
        self.assertIs(renamed_only["reordered"], False)

        removed = sp.diff_interfaces(
            old,
            {"inputs": [port("p_a", "a")], "outputs": [port("p_y", "y")]},
        )
        self.assertEqual(
            removed["removed"],
            [{"portId": "p_b", "direction": "input", "name": "b"}],
        )
        self.assertEqual(len(removed["kept"]), 2)
        self.assertIs(removed["reordered"], False)

        flipped = sp.diff_interfaces(
            {"inputs": [port("p_x", "x")], "outputs": []},
            {"inputs": [], "outputs": [port("p_x", "x")]},
        )
        self.assertEqual(flipped["kept"], [])
        self.assertEqual(flipped["renamed"], [])
        self.assertEqual(
            flipped["added"],
            [{"portId": "p_x", "direction": "output", "name": "x"}],
        )
        self.assertEqual(
            flipped["removed"],
            [{"portId": "p_x", "direction": "input", "name": "x"}],
        )
        self.assertIs(flipped["reordered"], False)

        # Real interfaces: reorder + rename with kept ids.
        real = sp.build_interface(
            candidates,
            seed="another-seed:v2",
            inputs=["x", {"key": "a", "name": "A"}],
            outputs=["z", "y"],
            previous_ports=iface,
            port_map={
                "a": old_pid["a"],
                "x": old_pid["x"],
                "z": old_pid["z"],
                "y": old_pid["y"],
            },
        )
        real_diff = sp.diff_interfaces(iface, real["interface"])
        self.assertEqual(real_diff["added"], [])
        self.assertEqual(real_diff["removed"], [])
        self.assertIs(real_diff["reordered"], True)
        self.assertEqual(
            real_diff["renamed"],
            [{"portId": old_pid["a"], "direction": "input", "from": "a", "to": "A"}],
        )
        self.assertEqual(len(real_diff["kept"]), 3)

    def test_interface_limits_candidates(self) -> None:
        candidates = [
            {
                "key": f"k{i}",
                "direction": "input",
                "placeholder": f"in{i}",
                "dtype": "float32",
                "shape": None,
                "uses": [f"modules.m.inputs[{i}]"],
                "defaultName": f"k{i}",
            }
            for i in range(65)
        ]
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_interface(candidates, seed="limit:v1")
        self.assertEqual(ctx.exception.issues[0]["path"], "interface.inputs[64]")
        self.assertEqual(ctx.exception.issues[0]["code"], "limit-ports")
        six_four = sp.build_interface(candidates[:64], seed="limit:v1")
        self.assertEqual(len(six_four["interface"]["inputs"]), 64)


class ValidateDefinitionTests(unittest.TestCase):
    def _expect(self, definition: dict, path: str, code: str) -> None:
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.validate_definition(definition)
        self.assertIsInstance(ctx.exception, VariError)
        found = [(item["path"], item["code"]) for item in ctx.exception.issues]
        self.assertIn((path, code), found, found)

    def test_validate_definition_rejects_tampering_and_limits(self) -> None:
        definition, _iface, _built = _definition()
        self.assertIsNone(sp.validate_definition(definition))
        self.assertIsNone(sp.validate_definition(copy.deepcopy(definition)))

        # Validating never loads, requires or registers operators.
        with mock.patch.dict("vari_ai.module._REGISTRY", {}, clear=True):
            self.assertIsNone(sp.validate_definition(definition))
        unregistered = {
            "snapshot": {
                "version": 2,
                "variables": {},
                "modules": {
                    "body": {
                        "variables": {},
                        "modules": {
                            "probe": {
                                "op": "totally_unregistered_op_xyz",
                                "inputs": [],
                                "outputs": [],
                            }
                        },
                    }
                },
            },
            "interface": {"inputs": [], "outputs": []},
            "dependencies": [],
            "ops": [{"name": "totally_unregistered_op_xyz", "fingerprint": None}],
        }
        before = dict(registered())
        self.assertIsNone(sp.validate_definition(unregistered))
        self.assertEqual(dict(registered()), before)
        self.assertNotIn("totally_unregistered_op_xyz", registered())
        # A version envelope with its derived fields is accepted too.
        self.assertIsNone(
            sp.validate_definition(
                {**definition, "version": 1,
                 "definitionDigest": "b" * 64, "semanticDigest": "c" * 64}
            )
        )
        self._expect({**definition, "bogus": 1}, "bogus", "unknown-field")

        def tampered(mutate) -> dict:
            clone = copy.deepcopy(definition)
            mutate(clone)
            return clone

        cases = [
            # Snapshot structure, library fields, variables and leaf ports.
            ("root library field", lambda d: d["snapshot"].__setitem__("library", {"x": 1}), "library", "unknown-field"),
            ("leaf library field", lambda d: d["snapshot"]["modules"]["body"]["modules"]["aside"].__setitem__("moduleId", "mod_x"), "modules.body.modules.aside.moduleId", "unknown-field"),
            ("scope library field", lambda d: d["snapshot"]["modules"]["body"]["modules"]["sub"].__setitem__("portId", "p_x"), "modules.body.modules.sub.portId", "unknown-field"),
            ("bad version", lambda d: d["snapshot"].__setitem__("version", 1), "version", "version"),
            ("missing body", lambda d: d["snapshot"]["modules"].pop("body"), "modules.body", "missing"),
            ("null body", lambda d: d["snapshot"]["modules"].__setitem__("body", None), "modules.body", "type"),
            ("list body", lambda d: d["snapshot"]["modules"].__setitem__("body", []), "modules.body", "type"),
            ("extra snapshot module", lambda d: d["snapshot"]["modules"].__setitem__("other", {"variables": {}, "modules": {}}), "modules.other", "snapshot"),
            ("root var dtype", lambda d: d["snapshot"]["variables"]["in1"].__setitem__("dtype", ""), "variables.in1.dtype", "dtype"),
            ("root var shape axis", lambda d: d["snapshot"]["variables"]["in1"].__setitem__("shape", ["B", []]), "variables.in1.shape[1]", "type"),
            ("long private name", lambda d: d["snapshot"]["modules"]["body"]["variables"].__setitem__("y" * 65, {"dtype": "float32"}), "modules.body.variables." + "y" * 65, "limit-name"),
            ("empty op", lambda d: d["snapshot"]["modules"]["body"]["modules"]["aside"].__setitem__("op", ""), "modules.body.modules.aside.op", "name"),
            ("bad inputs type", lambda d: d["snapshot"]["modules"]["body"]["modules"]["aside"].__setitem__("inputs", "tmp"), "modules.body.modules.aside.inputs", "type"),
            # Interface port fields, uniqueness and format.
            ("long port name", lambda d: d["interface"]["inputs"][0].__setitem__("name", "名" * 81), "interface.inputs[0].name", "limit-name"),
            ("empty port name", lambda d: d["interface"]["inputs"][0].__setitem__("name", ""), "interface.inputs[0].name", "name"),
            ("duplicate port name", lambda d: d["interface"]["outputs"][0].__setitem__("name", d["interface"]["inputs"][0]["name"]), "interface.outputs[0].name", "duplicate-name"),
            ("bad portId", lambda d: d["interface"]["inputs"][0].__setitem__("portId", "p_xyz"), "interface.inputs[0].portId", "port-id"),
            ("duplicate portId", lambda d: d["interface"]["outputs"][0].__setitem__("portId", d["interface"]["inputs"][0]["portId"]), "interface.outputs[0].portId", "duplicate-port"),
            ("shadowed placeholder", lambda d: d["interface"]["inputs"][0].__setitem__("placeholder", "in0"), "interface.inputs[0].placeholder", "placeholder"),
            ("empty port dtype", lambda d: d["interface"]["inputs"][0].__setitem__("dtype", ""), "interface.inputs[0].dtype", "dtype"),
            ("port shape axis", lambda d: d["interface"]["inputs"][0].__setitem__("shape", ["B", []]), "interface.inputs[0].shape[1]", "type"),
            ("unknown port field", lambda d: d["interface"]["inputs"][0].__setitem__("extra", 1), "interface.inputs[0].extra", "unknown-field"),
            # Snapshot root placeholders vs interface.
            ("missing root placeholder", lambda d: d["snapshot"]["variables"].pop("out1"), "modules.body.modules.finish.outputs[0]", "wire"),
            ("extra port placeholder", lambda d: d["interface"]["outputs"].pop(), "variables.out1", "placeholder"),
            ("extra root variable", lambda d: d["snapshot"]["variables"].__setitem__("zzz", {"dtype": "float32"}), "variables.zzz", "placeholder"),
            ("placeholder dtype mismatch", lambda d: d["snapshot"]["variables"]["in1"].__setitem__("dtype", "int32"), "variables.in1.dtype", "placeholder"),
            ("placeholder shape mismatch", lambda d: d["snapshot"]["variables"]["in1"].__setitem__("shape", ["B"]), "variables.in1.shape", "placeholder"),
            # Uses: missing, shadowed, reordered, wrong side and wrong type.
            ("missing use", lambda d: d["interface"]["inputs"][1]["uses"].pop(), "interface.inputs[1].uses", "uses"),
            ("shadowed use listed", lambda d: d["interface"]["inputs"][1]["uses"].append("modules.sub.modules.s1.inputs[0]"), "interface.inputs[1].uses", "uses"),
            ("reordered uses", lambda d: d["interface"]["inputs"][1]["uses"].reverse(), "interface.inputs[1].uses", "uses"),
            ("wrong boundary use", lambda d: d["interface"]["outputs"][0]["uses"].__setitem__(0, "modules.aside.inputs[0]"), "interface.outputs[0].uses", "uses"),
            ("direction mismatch", lambda d: d["interface"]["outputs"].append(d["interface"]["inputs"].pop(0)), "interface.outputs[2].uses", "direction"),
            ("uses not array", lambda d: d["interface"]["inputs"][0].__setitem__("uses", "modules.aside.inputs[1]"), "interface.inputs[0].uses", "type"),
            # Dependencies: format, order, de-duplication and limit.
            ("bad moduleId", lambda d: d["dependencies"][0].__setitem__("moduleId", "module-1"), "dependencies[0].moduleId", "module-id"),
            ("zero version", lambda d: d["dependencies"][0].__setitem__("version", 0), "dependencies[0].version", "version"),
            ("bool version", lambda d: d["dependencies"][0].__setitem__("version", True), "dependencies[0].version", "version"),
            ("bad digest", lambda d: d["dependencies"][0].__setitem__("definitionDigest", "abc"), "dependencies[0].definitionDigest", "digest"),
            ("unknown dependency field", lambda d: d["dependencies"][0].__setitem__("extra", 1), "dependencies[0].extra", "unknown-field"),
            ("unsorted dependencies", lambda d: d.__setitem__("dependencies", [
                {"moduleId": "mod_ffffffffffff", "version": 1, "definitionDigest": "a" * 64},
                {"moduleId": "mod_000000000000", "version": 1, "definitionDigest": "a" * 64},
            ]), "dependencies[1]", "dependencies"),
            ("duplicate dependencies", lambda d: d.__setitem__("dependencies", [
                {"moduleId": "mod_000000000000", "version": 1, "definitionDigest": "a" * 64},
                {"moduleId": "mod_000000000000", "version": 1, "definitionDigest": "a" * 64},
            ]), "dependencies[1]", "dependencies"),
            ("too many dependencies", lambda d: d.__setitem__("dependencies", [
                {"moduleId": f"mod_{i:012x}", "version": 1, "definitionDigest": "a" * 64}
                for i in range(65)
            ]), "dependencies[64]", "limit-dependencies"),
            # Ops: ordering, uniqueness, leaf set and fingerprint shape.
            ("unsorted ops", lambda d: d.__setitem__("ops", [d["ops"][1], d["ops"][0]]), "ops[1]", "ops"),
            ("duplicate ops", lambda d: d.__setitem__("ops", [d["ops"][0], d["ops"][0]]), "ops[1]", "ops"),
            ("missing leaf op", lambda d: d.__setitem__("ops", d["ops"][:1]), "ops", "ops-mismatch"),
            ("extra op", lambda d: d["ops"].append({"name": "zzz", "fingerprint": None}), "ops[2]", "ops-mismatch"),
            ("bad fingerprint", lambda d: d["ops"][0].__setitem__("fingerprint", "md5:abc"), "ops[0].fingerprint", "fingerprint"),
            ("empty op name", lambda d: d["ops"][0].__setitem__("name", ""), "ops[0].name", "name"),
            ("unknown op field", lambda d: d["ops"][0].__setitem__("version", 1), "ops[0].version", "unknown-field"),
        ]
        for name, mutate, path, code in cases:
            with self.subTest(case=name):
                self._expect(tampered(mutate), path, code)

        # Limits: depth, node count, snapshot bytes and ports per direction.
        body: dict = {"variables": {}, "modules": {}}
        cursor = body
        for index in range(32):
            child: dict = {"variables": {}, "modules": {}}
            cursor["modules"][f"n{index}"] = child
            cursor = child
        deep = {
            "snapshot": {"version": 2, "variables": {}, "modules": {"body": body}},
            "interface": {"inputs": [], "outputs": []},
            "dependencies": [],
            "ops": [],
        }
        self._expect(
            deep,
            "modules.body" + "".join(f".modules.n{i}" for i in range(32)),
            "limit-depth",
        )
        many = {
            "snapshot": {
                "version": 2,
                "variables": {},
                "modules": {
                    "body": {
                        "variables": {},
                        "modules": {
                            f"m{i:04d}": {"op": "add", "inputs": [], "outputs": []}
                            for i in range(2001)
                        },
                    }
                },
            },
            "interface": {"inputs": [], "outputs": []},
            "dependencies": [],
            "ops": [{"name": "add", "fingerprint": None}],
        }
        self._expect(many, "modules.body.modules.m2000", "limit-nodes")
        huge = {
            "snapshot": {
                "version": 2,
                "variables": {},
                "modules": {
                    "body": {
                        "variables": {},
                        "modules": {
                            "pad": {
                                "op": "add",
                                "inputs": [],
                                "outputs": [],
                                "pad": "x" * sp.MAX_SNAPSHOT_BYTES,
                            }
                        },
                    }
                },
            },
            "interface": {"inputs": [], "outputs": []},
            "dependencies": [],
            "ops": [{"name": "add", "fingerprint": None}],
        }
        self._expect(huge, "modules.body", "limit-bytes")
        wide_placeholders = [f"in{i}" for i in range(65)]
        wide = {
            "snapshot": {
                "version": 2,
                "variables": {name: {"dtype": "float32"} for name in wide_placeholders},
                "modules": {
                    "body": {
                        "variables": {},
                        "modules": {
                            "m": {
                                "op": "add",
                                "inputs": wide_placeholders,
                                "outputs": [],
                            }
                        },
                    }
                },
            },
            "interface": {
                "inputs": [
                    {
                        "portId": f"p_{i:012x}",
                        "name": f"端口{i}",
                        "placeholder": f"in{i}",
                        "dtype": "float32",
                        "shape": None,
                        "uses": [f"modules.m.inputs[{i}]"],
                    }
                    for i in range(65)
                ],
                "outputs": [],
            },
            "dependencies": [],
            "ops": [{"name": "add", "fingerprint": None}],
        }
        self._expect(wide, "interface.inputs[64]", "limit-ports")


if __name__ == "__main__":
    unittest.main()
