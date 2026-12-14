"""Loading and dumping v2 documents, with errors located by JSON path."""

from __future__ import annotations

import json
import unittest

from vari_ai.document import Document
from vari_ai.errors import DocumentError

MODEL = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "a": {"dtype": "float32"},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {"copy": {"op": "add", "inputs": ["x", "a"], "outputs": ["y"]}},
}

NESTED = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
        "out": {"dtype": "float32", "shape": ["B", "N"]},
        "tmp": {"dtype": "float32"},
    },
    "modules": {
        "block": {
            "variables": {},
            "modules": {
                "double": {"op": "add", "inputs": ["x", "x"], "outputs": ["tmp"]}
            },
        },
        "finish": {"op": "add", "inputs": ["tmp", "y"], "outputs": ["out"]},
    },
}

SHADOWED = {
    "version": 2,
    "variables": {
        "a": {"dtype": "float32", "shape": [2]},
        "x": {"dtype": "float32", "shape": [2, 3]},
        "sink": {"dtype": "float32"},
        "inner": {"dtype": "float32"},
    },
    "modules": {
        "keep": {"op": "mul", "inputs": ["x", "x"], "outputs": ["sink"]},
        "block": {
            "variables": {"x": {"dtype": "float32"}},
            "modules": {
                "make": {"op": "mul", "inputs": ["a", "a"], "outputs": ["x"]},
                "double": {"op": "add", "inputs": ["x", "x"], "outputs": ["inner"]},
            },
        },
    },
}


UNWIRED = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B"]},
        "y": {"dtype": "float32"},
        "unwired": {"dtype": "float32", "shape": ["N"]},
        "scalar": {"dtype": "float32", "shape": []},
        "loose": {"dtype": "float32"},
    },
    "modules": {"id": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}},
}

NESTED_UNWIRED = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B"]},
        "y": {"dtype": "float32"},
    },
    "modules": {
        "block": {
            "variables": {"private": {"dtype": "float32", "shape": [3]}},
            "modules": {
                "double": {
                    "op": "add",
                    "inputs": ["x", "x"],
                    "outputs": ["y"],
                }
            },
        },
    },
}


class DocumentTests(unittest.TestCase):
    def test_roundtrip_and_shapes(self) -> None:
        doc = Document.load(json.dumps(MODEL))
        self.assertEqual(doc.shapes()["y"], ("B", "N"))
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_errors_carry_paths(self) -> None:
        cases = [
            ({"version": 1, "variables": {}, "modules": {}}, "version", "version"),
            (
                {"version": 2, "variables": {}, "modules": {}, "bogus": 1},
                "bogus",
                "unknown-field",
            ),
            (
                {
                    "version": 2,
                    "variables": {},
                    "modules": {
                        "m": {"op": "nope", "inputs": [], "outputs": []}
                    },
                },
                "modules.m",
                "unknown-op",
            ),
        ]
        for payload, path, code in cases:
            with self.subTest(code=code), self.assertRaises(DocumentError) as ctx:
                Document.load(json.dumps(payload, ensure_ascii=False))
            self.assertEqual(ctx.exception.issues[0]["path"], path)
            self.assertEqual(ctx.exception.issues[0]["code"], code)

    def test_bad_json_is_a_document_error(self) -> None:
        for text in ("not json", "[1, 2]"):
            with self.subTest(text=text), self.assertRaises(DocumentError) as ctx:
                Document.load(text)
            self.assertEqual(ctx.exception.issues[0]["code"], "json")

    def test_empty_document_roundtrips(self) -> None:
        doc = Document.load('{"version": 2, "variables": {}, "modules": {}}')
        self.assertEqual(doc.shapes(), {})
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_shape_conflict_is_located(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [2, 3]},
                "a": {"dtype": "float32"},
                "z": {"dtype": "float32", "shape": [4, 3]},
            },
            "modules": {"m": {"op": "mul", "inputs": ["x", "a"], "outputs": ["z"]}},
        }
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.z")
        self.assertEqual(ctx.exception.issues[0]["code"], "shape-conflict")


class NestedDocumentTests(unittest.TestCase):
    def test_nested_document_roundtrips(self) -> None:
        doc = Document.load(json.dumps(NESTED))
        self.assertEqual(doc.shapes()["out"], ("B", "N"))
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_private_variable_shadows_an_outer_name(self) -> None:
        doc = Document.load(json.dumps(SHADOWED))
        block = doc.graph.modules["block"]
        self.assertIsNot(block.variables["x"], doc.graph.variables["x"])
        self.assertEqual(doc.shapes()["x"], (2, 3))
        self.assertEqual(doc.shapes()["inner"], (2,))
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())


class UnwiredVariableTests(unittest.TestCase):
    def test_root_unwired_declarations_survive_and_shape(self) -> None:
        doc = Document.load(json.dumps(UNWIRED))
        self.assertEqual(doc.shapes()["unwired"], ("N",))
        self.assertEqual(doc.shapes()["scalar"], ())
        self.assertEqual(doc.shapes()["y"], ("B",))
        self.assertNotIn("loose", doc.shapes())
        body = json.loads(doc.dump())
        self.assertEqual(
            set(body["variables"]),
            {"x", "y", "unwired", "scalar", "loose"},
        )
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_nested_unwired_declaration_survives(self) -> None:
        doc = Document.load(json.dumps(NESTED_UNWIRED))
        self.assertEqual(doc.shapes()["y"], ("B",))
        body = json.loads(doc.dump())
        private = body["modules"]["block"]["variables"]["private"]
        self.assertEqual(private, {"dtype": "float32", "shape": [3]})
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())


class LocatedErrorTests(unittest.TestCase):
    def test_unknown_variable_field_is_located(self) -> None:
        payload = {
            "version": 2,
            "variables": {"x": {"dtype": "float32", "bogus": 1}},
            "modules": {},
        }
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.x.bogus")
        self.assertEqual(ctx.exception.issues[0]["code"], "unknown-field")

    def test_bad_shape_axis_is_located(self) -> None:
        payload = {
            "version": 2,
            "variables": {"x": {"dtype": "float32", "shape": ["B", []]}},
            "modules": {},
        }
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.x.shape[1]")
        self.assertEqual(ctx.exception.issues[0]["code"], "type")

    def test_inference_error_is_located(self) -> None:
        payload = {
            "version": 2,
            "variables": {
                "a": {"dtype": "float32", "shape": [2, 3]},
                "b": {"dtype": "float32", "shape": [4, 3]},
                "y": {"dtype": "float32"},
            },
            "modules": {
                "m": {
                    "op": "concat",
                    "inputs": ["a", "b"],
                    "outputs": ["y"],
                    "axis": 1,
                }
            },
        }
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.m")
        self.assertEqual(ctx.exception.issues[0]["code"], "shape")

    def test_cycle_is_located(self) -> None:
        payload = {
            "version": 2,
            "variables": {"x": {"dtype": "float32"}, "y": {"dtype": "float32"}},
            "modules": {
                "one": {"op": "add", "inputs": ["y", "y"], "outputs": ["x"]},
                "two": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]},
            },
        }
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["code"], "cycle")

    def test_nested_error_is_located(self) -> None:
        payload = {
            "version": 2,
            "variables": {},
            "modules": {
                "block": {
                    "variables": {},
                    "modules": {"m": {"op": "nope", "inputs": [], "outputs": []}},
                }
            },
        }
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(
            ctx.exception.issues[0]["path"], "modules.block.modules.m"
        )
        self.assertEqual(ctx.exception.issues[0]["code"], "unknown-op")

    def test_bad_node_type_is_a_type_issue(self) -> None:
        payload = {"version": 2, "variables": {}, "modules": {"m": 5}}
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.m")
        self.assertEqual(ctx.exception.issues[0]["code"], "type")

    def test_bad_port_type_is_a_type_issue(self) -> None:
        cases = [
            ({"inputs": "x", "outputs": []}, "modules.m.inputs"),
            ({"inputs": ["x", 5], "outputs": []}, "modules.m.inputs[1]"),
        ]
        for ports, path in cases:
            with self.subTest(path=path):
                with self.assertRaises(DocumentError) as ctx:
                    Document.load(
                        json.dumps({
                            "version": 2,
                            "variables": {"x": {"dtype": "float32"}},
                            "modules": {"m": {"op": "add", **ports}},
                        })
                    )
            self.assertEqual(ctx.exception.issues[0]["path"], path)
            self.assertEqual(ctx.exception.issues[0]["code"], "type")


if __name__ == "__main__":
    unittest.main()
