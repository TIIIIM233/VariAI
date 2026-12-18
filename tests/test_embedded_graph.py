"""Native embedded-variable semantics in documents, graphs and inference.

Only synthetic payloads are used; no model file, service or library is read.
"""

from __future__ import annotations

import copy
import json
import unittest

from vari_ai import solver
from vari_ai.document import Document
from vari_ai.errors import DocumentError
from vari_ai.variable import Variable


BASE = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": [8, 64]},
        "y": {"dtype": "float32", "shape": [8, 64]},
    },
    "modules": {
        "block": {
            "variables": {
                "W": {"dtype": "float32", "shape": [64], "embedded": "W"},
                "b": {"dtype": "float32", "shape": [64], "embedded": "b"},
                "h": {"dtype": "float32"},
            },
            "modules": {
                "scale": {"op": "mul", "inputs": ["x", "W"], "outputs": ["h"]},
                "shift": {"op": "add", "inputs": ["h", "b"], "outputs": ["y"]},
            },
        }
    },
}

SHADOW = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": [8, 64]},
        "y": {"dtype": "float32", "shape": [8, 64]},
        "W": {"dtype": "float32", "shape": [4]},
        "z": {"dtype": "float32", "shape": [4]},
    },
    "modules": {
        "outer": {"op": "add", "inputs": ["W", "W"], "outputs": ["z"]},
        "block": {
            "variables": {
                "W": {"dtype": "float32", "shape": [64], "embedded": "W"},
                "h": {"dtype": "float32"},
            },
            "modules": {
                "scale": {"op": "mul", "inputs": ["x", "W"], "outputs": ["y"]}
            },
        },
    },
}

SHADOW_UNUSED = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": [8, 64]},
        "y": {"dtype": "float32", "shape": [8, 64]},
        "W": {"dtype": "float32", "shape": [4]},
    },
    "modules": {
        "block": {
            "variables": {
                "W": {"dtype": "float32", "shape": [64], "embedded": "W"},
                "h": {"dtype": "float32"},
            },
            "modules": {
                "scale": {"op": "mul", "inputs": ["x", "W"], "outputs": ["y"]}
            },
        }
    },
}


def _doc(payload: object) -> Document:
    return Document.load(json.dumps(payload))


def _dump(document: Document) -> dict[str, object]:
    return json.loads(document.dump())


def _expect_issue(
    test: unittest.TestCase,
    payload: object,
    path: str,
    *,
    code: str = "embedded",
    contains: str | None = None,
) -> dict[str, str]:
    with test.assertRaises(DocumentError) as caught:
        _doc(payload)
    issue = caught.exception.issues[0]
    test.assertEqual(issue["path"], path)
    test.assertEqual(issue["code"], code)
    if contains is not None:
        test.assertIn(contains, issue["message"])
    return issue


class EmbeddedBoundaryTests(unittest.TestCase):
    """Embedded locals are real inputs of a child, never ports of its parent."""

    def test_embedded_inputs_are_local_and_roundtrip(self) -> None:
        document = _doc(BASE)
        block = document.graph.modules["block"]
        self.assertEqual(tuple(block.inputs), ("x",))
        self.assertNotIn("W", block.inputs)
        self.assertNotIn("b", block.inputs)
        self.assertIn("W", block.variables)
        self.assertEqual(block.variables["W"].shape, (64,))
        self.assertTrue(block.variables["W"].pinned)
        self.assertEqual(block.variables["W"].embedded, "W")
        # The parent only sees the exposed boundary, not the child-local inputs.
        self.assertNotIn("W", document.graph.variables)
        self.assertNotIn("W", document.graph.inputs)
        self.assertNotIn("W", document.shapes())
        body = _dump(document)
        self.assertEqual(body["version"], 2)
        self.assertEqual(set(body["variables"]), {"x", "y"})
        self.assertEqual(
            body["modules"]["block"]["variables"]["W"],
            {"dtype": "float32", "shape": [64], "embedded": "W"},
        )
        self.assertEqual(
            body["modules"]["block"]["variables"]["b"],
            {"dtype": "float32", "shape": [64], "embedded": "b"},
        )
        # Internally produced h stays private too: it is a plain local.
        self.assertEqual(
            body["modules"]["block"]["variables"]["h"], {"dtype": "float32"}
        )
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())
        # The graph-only (metadata-free) dump path keeps embedded markers too.
        self.assertEqual(
            Document(document.graph, document.solve).dump(), document.dump()
        )

    def test_parent_cannot_read_or_hoist_a_child_embedded_variable(self) -> None:
        payload = copy.deepcopy(BASE)
        payload["variables"]["z"] = {"dtype": "float32", "shape": [8, 64]}
        payload["modules"]["outer"] = {
            "op": "add",
            "inputs": ["W", "x"],
            "outputs": ["z"],
        }
        # The child-local W is not declared in the parent, so no parent port can
        # resolve it. (Before embedded was a private input this leaked as a root
        # input and could be wired by the parent.)
        _expect_issue(self, payload, "modules.outer", code="wire", contains="W")

    def test_parent_declaration_and_child_embedded_with_same_name_are_separate(self) -> None:
        document = _doc(SHADOW)
        block = document.graph.modules["block"]
        outer_w = document.graph.variables["W"]
        inner_w = block.variables["W"]
        self.assertIsNot(outer_w, inner_w)
        self.assertEqual(outer_w.shape, (4,))
        self.assertEqual(inner_w.shape, (64,))
        self.assertEqual(inner_w.embedded, "W")
        self.assertIsNone(getattr(outer_w, "embedded", None))
        self.assertEqual(tuple(block.inputs), ("x",))
        self.assertIn("W", document.graph.inputs)  # the parent's own input
        body = _dump(document)
        self.assertEqual(body["variables"]["W"], {"dtype": "float32", "shape": [4]})
        self.assertEqual(
            body["modules"]["block"]["variables"]["W"],
            {"dtype": "float32", "shape": [64], "embedded": "W"},
        )
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())

    def test_child_embedded_does_not_capture_an_unused_outer_declaration(self) -> None:
        document = _doc(SHADOW_UNUSED)
        block = document.graph.modules["block"]
        self.assertNotIn("W", document.graph.variables)
        self.assertEqual(document.graph.detached["W"].shape, (4,))
        self.assertEqual(block.variables["W"].shape, (64,))
        self.assertEqual(block.variables["W"].embedded, "W")
        self.assertEqual(tuple(block.inputs), ("x",))
        body = _dump(document)
        self.assertEqual(body["variables"]["W"], {"dtype": "float32", "shape": [4]})
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())

    def test_actual_declaration_name_may_differ_from_stable_key(self) -> None:
        payload = copy.deepcopy(BASE)
        block = payload["modules"]["block"]
        block["variables"] = {
            "W_private": {"dtype": "float32", "shape": [64], "embedded": "W"},
            "b_private": {"dtype": "float32", "shape": [64], "embedded": "b"},
            "h": {"dtype": "float32"},
        }
        block["modules"]["scale"]["inputs"] = ["x", "W_private"]
        block["modules"]["shift"]["inputs"] = ["h", "b_private"]
        document = _doc(payload)
        loaded = document.graph.modules["block"]
        self.assertEqual(tuple(loaded.inputs), ("x",))
        self.assertEqual(loaded.variables["W_private"].embedded, "W")
        self.assertEqual(loaded.variables["b_private"].embedded, "b")
        body = _dump(document)
        self.assertEqual(
            body["modules"]["block"]["variables"]["W_private"],
            {"dtype": "float32", "shape": [64], "embedded": "W"},
        )
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())

    def test_snapshot_shaped_document_loads_without_hoisting_embedded(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "in0": {"dtype": "float32", "shape": [8, 64]},
                "out0": {"dtype": "float32", "shape": [8, 64]},
            },
            "modules": {
                "body": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [64], "embedded": "W"}
                    },
                    "modules": {
                        "scale": {"op": "mul", "inputs": ["in0", "W"], "outputs": ["out0"]}
                    },
                }
            },
        }
        document = _doc(payload)
        body = document.graph.modules["body"]
        self.assertEqual(tuple(body.inputs), ("in0",))
        self.assertEqual(tuple(body.outputs), ("out0",))
        self.assertNotIn("W", body.inputs)
        self.assertEqual(tuple(document.graph.inputs), ("in0",))
        self.assertEqual(tuple(document.graph.outputs), ("out0",))
        dumped = _dump(document)
        self.assertEqual(set(dumped["variables"]), {"in0", "out0"})
        self.assertEqual(set(dumped["modules"]["body"]["variables"]), {"W"})
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())


class EmbeddedNestingTests(unittest.TestCase):
    def test_embedded_variable_is_shared_with_a_nested_subgraph(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [8, 64]},
                "y": {"dtype": "float32", "shape": [8, 64]},
            },
            "modules": {
                "outer": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [64], "embedded": "W"},
                        "h": {"dtype": "float32"},
                    },
                    "modules": {
                        "inner": {
                            "variables": {},
                            "modules": {
                                "scale": {"op": "mul", "inputs": ["x", "W"], "outputs": ["h"]}
                            },
                        },
                        "shift": {"op": "add", "inputs": ["h", "W"], "outputs": ["y"]},
                    },
                }
            },
        }
        document = _doc(payload)
        outer = document.graph.modules["outer"]
        inner = outer.modules["inner"]
        self.assertEqual(tuple(outer.inputs), ("x",))
        self.assertEqual(set(inner.inputs), {"x", "W"})
        self.assertIs(inner.inputs["W"], outer.variables["W"])
        self.assertIs(outer.modules["shift"].inputs[1], outer.variables["W"])
        self.assertIn("W", outer.variables)
        self.assertEqual(outer.variables["W"].embedded, "W")
        dumped = _dump(document)
        self.assertNotIn("W", dumped["variables"])
        self.assertEqual(
            dumped["modules"]["outer"]["variables"]["W"],
            {"dtype": "float32", "shape": [64], "embedded": "W"},
        )
        self.assertEqual(dumped["modules"]["outer"]["modules"]["inner"]["variables"], {})
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())

    def test_outer_embedded_read_only_through_a_nested_child_roundtrips(self) -> None:
        payload = {
            "version": 2,
            "variables": {"y": {"dtype": "float32", "shape": [4]}},
            "modules": {
                "outer": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [4], "embedded": "W"}
                    },
                    "modules": {
                        "inner": {
                            "variables": {},
                            "modules": {
                                "m": {"op": "add", "inputs": ["W", "W"], "outputs": ["y"]}
                            },
                        }
                    },
                }
            },
        }
        document = _doc(payload)
        outer = document.graph.modules["outer"]
        inner = outer.modules["inner"]
        self.assertEqual(set(inner.inputs), {"W"})
        self.assertIs(inner.inputs["W"], outer.variables["W"])
        self.assertIn("W", outer.variables)
        self.assertNotIn("W", outer.inputs)
        self.assertNotIn("W", document.graph.inputs)
        self.assertNotIn("W", document.graph.variables)
        dumped = _dump(document)
        self.assertNotIn("W", dumped["variables"])
        self.assertEqual(set(dumped["modules"]["outer"]["variables"]), {"W"})
        self.assertEqual(dumped["modules"]["outer"]["modules"]["inner"]["variables"], {})
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())

    def test_sibling_layers_may_reuse_the_same_stable_key(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [4]},
                "ya": {"dtype": "float32", "shape": [4]},
                "yb": {"dtype": "float32", "shape": [4]},
            },
            "modules": {
                "a": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [4], "embedded": "W"}
                    },
                    "modules": {
                        "m": {"op": "add", "inputs": ["x", "W"], "outputs": ["ya"]}
                    },
                },
                "b": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [4], "embedded": "W"}
                    },
                    "modules": {
                        "n": {"op": "add", "inputs": ["x", "W"], "outputs": ["yb"]}
                    },
                },
            },
        }
        document = _doc(payload)
        first = document.graph.modules["a"]
        second = document.graph.modules["b"]
        self.assertIsNot(first.variables["W"], second.variables["W"])
        self.assertEqual(first.variables["W"].embedded, "W")
        self.assertEqual(second.variables["W"].embedded, "W")
        self.assertNotIn("W", document.graph.variables)
        self.assertNotIn("W", document.graph.inputs)
        dumped = _dump(document)
        self.assertNotIn("W", dumped["variables"])
        for node in ("a", "b"):
            self.assertEqual(
                dumped["modules"][node]["variables"]["W"],
                {"dtype": "float32", "shape": [4], "embedded": "W"},
            )
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())

    def test_same_stable_key_in_two_layers_is_allowed_and_shadowed(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [8, 64]},
                "y": {"dtype": "float32", "shape": [8, 64]},
            },
            "modules": {
                "outer": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [64], "embedded": "W"},
                        "h": {"dtype": "float32"},
                        "g": {"dtype": "float32"},
                    },
                    "modules": {
                        "scale": {"op": "mul", "inputs": ["x", "W"], "outputs": ["h"]},
                        "inner": {
                            "variables": {
                                "W": {"dtype": "float32", "shape": [64], "embedded": "W"}
                            },
                            "modules": {
                                "grow": {"op": "mul", "inputs": ["W", "W"], "outputs": ["g"]}
                            },
                        },
                        "join": {"op": "add", "inputs": ["h", "g"], "outputs": ["y"]},
                    },
                }
            },
        }
        document = _doc(payload)
        outer = document.graph.modules["outer"]
        inner = outer.modules["inner"]
        self.assertIsNot(outer.variables["W"], inner.variables["W"])
        self.assertEqual(outer.variables["W"].embedded, "W")
        self.assertEqual(inner.variables["W"].embedded, "W")
        self.assertEqual(inner.variables["W"].shape, (64,))
        self.assertEqual(tuple(outer.inputs), ("x",))
        dumped = _dump(document)
        self.assertEqual(
            dumped["modules"]["outer"]["variables"]["W"],
            {"dtype": "float32", "shape": [64], "embedded": "W"},
        )
        self.assertEqual(
            dumped["modules"]["outer"]["modules"]["inner"]["variables"]["W"],
            {"dtype": "float32", "shape": [64], "embedded": "W"},
        )
        self.assertEqual(Document.load(document.dump()).dump(), document.dump())


class EmbeddedMarkerTests(unittest.TestCase):
    def test_root_embedded_marker_is_rejected(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "W": {"dtype": "float32", "shape": [4], "embedded": "W"}
            },
            "modules": {},
        }
        _expect_issue(self, payload, "variables.W.embedded")

    def test_malformed_embedded_markers_are_rejected(self) -> None:
        for marker in (5, None, True, "", "not valid", "1abc", ["W"], {"k": 1}):
            with self.subTest(marker=marker):
                payload = copy.deepcopy(BASE)
                payload["modules"]["block"]["variables"]["W"]["embedded"] = marker
                _expect_issue(self, payload, "modules.block.variables.W.embedded")

    def test_reserved_embedded_keys_are_rejected(self) -> None:
        for marker in ("__proto__", "constructor", "prototype", "__hidden__"):
            with self.subTest(marker=marker):
                payload = copy.deepcopy(BASE)
                payload["modules"]["block"]["variables"]["W"]["embedded"] = marker
                _expect_issue(self, payload, "modules.block.variables.W.embedded")

    def test_duplicate_stable_key_within_one_layer_is_rejected(self) -> None:
        payload = {
            "version": 2,
            "variables": {"y": {"dtype": "float32", "shape": [64]}},
            "modules": {
                "block": {
                    "variables": {
                        "W1": {"dtype": "float32", "shape": [64], "embedded": "W"},
                        "W2": {"dtype": "float32", "shape": [64], "embedded": "W"},
                    },
                    "modules": {
                        "m": {"op": "add", "inputs": ["W1", "W2"], "outputs": ["y"]}
                    },
                }
            },
        }
        _expect_issue(self, payload, "modules.block.variables.W2.embedded")

    def test_embedded_variable_with_a_writer_is_rejected(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [8, 64]},
                "y": {"dtype": "float32", "shape": [8, 64]},
            },
            "modules": {
                "block": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [8, 64], "embedded": "W"}
                    },
                    "modules": {
                        "grow": {"op": "mul", "inputs": ["x", "x"], "outputs": ["W"]},
                        "use": {"op": "add", "inputs": ["W", "W"], "outputs": ["y"]},
                    },
                }
            },
        }
        _expect_issue(
            self, payload, "modules.block.variables.W.embedded", contains="写入"
        )

    def test_unconsumed_embedded_variable_is_rejected(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [8, 64]},
                "y": {"dtype": "float32", "shape": [8, 64]},
            },
            "modules": {
                "block": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [64], "embedded": "W"}
                    },
                    "modules": {
                        "m": {"op": "mul", "inputs": ["x", "x"], "outputs": ["y"]}
                    },
                }
            },
        }
        _expect_issue(
            self, payload, "modules.block.variables.W.embedded", contains="读取"
        )

    def test_shadowed_child_consumer_does_not_count_as_consuming_outer_embedded(self) -> None:
        payload = {
            "version": 2,
            "variables": {"y": {"dtype": "float32", "shape": [4]}},
            "modules": {
                "outer": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [4], "embedded": "W"},
                        "h": {"dtype": "float32"},
                    },
                    "modules": {
                        "inner": {
                            "variables": {
                                "W": {"dtype": "float32", "shape": [4], "embedded": "W"}
                            },
                            "modules": {
                                "m": {"op": "add", "inputs": ["W", "W"], "outputs": ["h"]}
                            },
                        },
                        "n": {"op": "add", "inputs": ["h", "h"], "outputs": ["y"]},
                    },
                }
            },
        }
        _expect_issue(
            self, payload, "modules.outer.variables.W.embedded", contains="读取"
        )

    def test_descendant_leaf_writer_disqualifies_embedded(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [4]},
                "y": {"dtype": "float32", "shape": [4]},
            },
            "modules": {
                "outer": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [4], "embedded": "W"},
                        "h": {"dtype": "float32"},
                    },
                    "modules": {
                        "inner": {
                            "variables": {},
                            "modules": {
                                "grow": {"op": "mul", "inputs": ["x", "x"], "outputs": ["W"]},
                                "use": {"op": "add", "inputs": ["W", "x"], "outputs": ["h"]},
                            },
                        },
                        "n": {"op": "add", "inputs": ["h", "h"], "outputs": ["y"]},
                    },
                }
            },
        }
        _expect_issue(
            self, payload, "modules.outer.variables.W.embedded", contains="写入"
        )


class EmbeddedShapeTests(unittest.TestCase):
    def test_inference_uses_embedded_shape_and_conflict_is_located_in_child(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [8, 64]},
                "y": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": [64], "embedded": "W"},
                        "h": {"dtype": "float32", "shape": [8, 32]},
                    },
                    "modules": {
                        "m": {"op": "mul", "inputs": ["x", "W"], "outputs": ["h"]},
                        "n": {"op": "add", "inputs": ["h", "h"], "outputs": ["y"]},
                    },
                }
            },
        }
        _expect_issue(
            self, payload, "modules.block.variables.h", code="shape-conflict",
            contains="推导得到 (8, 64)，固定为 (8, 32)",
        )

    def test_solve_specialises_embedded_declared_shape(self) -> None:
        if not solver.SOLVER_AVAILABLE:
            self.skipTest("z3 is not installed")
        payload = {
            "version": 2,
            "solve": True,
            "variables": {
                "x": {"dtype": "float32", "shape": ["N"]},
                "y": {"dtype": "float32", "shape": [6]},
            },
            "modules": {
                "block": {
                    "variables": {
                        "W": {"dtype": "float32", "shape": ["N"], "embedded": "W"}
                    },
                    "modules": {
                        "join": {
                            "op": "concat",
                            "inputs": ["x", "W"],
                            "outputs": ["y"],
                            "axis": 0,
                        }
                    },
                }
            },
        }
        document = _doc(payload)
        self.assertTrue(document.solve)
        self.assertEqual(document.shapes()["x"], (3,))
        self.assertEqual(document.shapes()["y"], (6,))
        block = document.graph.modules["block"]
        self.assertEqual(block.variables["W"].shape, (3,))
        self.assertEqual(block.variables["W"].declared, (3,))
        dumped = _dump(document)
        self.assertEqual(
            dumped["modules"]["block"]["variables"]["W"],
            {"dtype": "float32", "shape": [3], "embedded": "W"},
        )
        self.assertEqual(document.dump(), Document.load(document.dump()).dump())


class EmbeddedDescriptionTests(unittest.TestCase):
    def test_description_edit_roundtrips_on_embedded_variable_and_scope(self) -> None:
        payload = copy.deepcopy(BASE)
        payload["modules"]["block"]["description"] = "内嵌块"
        payload["modules"]["block"]["variables"]["W"]["description"] = "权重"
        document = _doc(payload)
        dumped = _dump(document)
        self.assertEqual(
            dumped["modules"]["block"]["variables"]["W"],
            {
                "dtype": "float32",
                "shape": [64],
                "embedded": "W",
                "description": "权重",
            },
        )
        self.assertEqual(dumped["modules"]["block"]["description"], "内嵌块")
        self.assertEqual(document.dump(), Document.load(document.dump()).dump())

    def test_fast_description_update_preserves_embedded_marker(self) -> None:
        document = _doc(BASE)
        payload = _dump(document)
        payload["modules"]["block"]["description"] = "内嵌块"
        payload["modules"]["block"]["variables"]["W"]["description"] = "权重"
        updated = document.try_description_update(payload)
        self.assertIsNotNone(updated)
        assert updated is not None
        self.assertIs(updated.graph, document.graph)
        self.assertNotIn("description", _dump(document)["modules"]["block"])
        dumped = _dump(updated)
        self.assertEqual(dumped["modules"]["block"]["description"], "内嵌块")
        self.assertEqual(
            dumped["modules"]["block"]["variables"]["W"]["description"], "权重"
        )
        self.assertEqual(
            dumped["modules"]["block"]["variables"]["W"]["embedded"], "W"
        )
        removed = _dump(updated)
        removed["modules"]["block"].pop("description")
        removed["modules"]["block"]["variables"]["W"].pop("description")
        restored = updated.try_description_update(removed)
        self.assertIsNotNone(restored)
        assert restored is not None
        self.assertEqual(_dump(restored), _dump(document))

    def test_fast_description_path_declines_changed_embedded_marker(self) -> None:
        document = _doc(BASE)
        tampered = _dump(document)
        tampered["modules"]["block"]["variables"]["W"]["embedded"] = "other"
        self.assertIsNone(document.try_description_update(tampered))
        removed = _dump(document)
        removed["modules"]["block"]["variables"]["W"].pop("embedded")
        self.assertIsNone(document.try_description_update(removed))


class EmbeddedVariableTests(unittest.TestCase):
    def test_variable_roundtrips_embedded_marker(self) -> None:
        variable = Variable("W_local", "float32", (64,), pinned=True, embedded="W")
        self.assertEqual(variable.embedded, "W")
        self.assertEqual(
            variable.to_dict(),
            {"dtype": "float32", "shape": [64], "embedded": "W"},
        )
        restored = Variable.from_dict({**variable.to_dict(), "name": "W_local"})
        self.assertEqual(restored.embedded, "W")
        self.assertTrue(restored.pinned)
        self.assertEqual(restored.shape, (64,))

    def test_unmarked_variable_never_emits_embedded(self) -> None:
        self.assertEqual(Variable("x", "float32").to_dict(), {"dtype": "float32"})
        self.assertIsNone(Variable("x", "float32").embedded)

    def test_embedded_variable_without_shape_omits_shape(self) -> None:
        variable = Variable("W", "float32", embedded="W")
        self.assertEqual(
            variable.to_dict(), {"dtype": "float32", "embedded": "W"}
        )
        restored = Variable.from_dict({**variable.to_dict(), "name": "W"})
        self.assertEqual(restored.embedded, "W")
        self.assertFalse(restored.pinned)
        self.assertIsNone(restored.declared)


if __name__ == "__main__":
    unittest.main()
