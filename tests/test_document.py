"""Loading and dumping v2 documents, with errors located by JSON path."""

from __future__ import annotations

import json
import unittest
from unittest import mock

from vari_ai import solver
from vari_ai.document import Document
from vari_ai.errors import DocumentError, SolverMissing, Unsolved
from vari_ai.module import Module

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

SOLVED = {
    "version": 2,
    "solve": True,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "2 * N"]},
        "one": {"dtype": "float32"},
        "y": {"dtype": "float32", "shape": ["B", 6]},
    },
    "modules": {"m": {"op": "mul", "inputs": ["x", "one"], "outputs": ["y"]}},
}

CONSISTENT = {
    "version": 2,
    "solve": True,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", 3]},
        "one": {"dtype": "float32"},
        "y": {"dtype": "float32", "shape": ["B", 3]},
    },
    "modules": {"m": {"op": "mul", "inputs": ["x", "one"], "outputs": ["y"]}},
}

UNWIRED_SOLVED = {
    "version": 2,
    "solve": True,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "2 * N"]},
        "one": {"dtype": "float32"},
        "y": {"dtype": "float32", "shape": ["B", 6]},
        "unwired": {"dtype": "float32", "shape": ["N"]},
    },
    "modules": {"m": {"op": "mul", "inputs": ["x", "one"], "outputs": ["y"]}},
}

AMBIGUOUS = {
    "version": 2,
    "solve": True,
    "variables": {
        "a": {"dtype": "float32", "shape": ["N"]},
        "b": {"dtype": "float32", "shape": ["M"]},
        "y": {"dtype": "float32", "shape": [10]},
    },
    "modules": {
        "c": {"op": "concat", "inputs": ["a", "b"], "outputs": ["y"], "axis": 0}
    },
}

CONTRADICTORY = {
    "version": 2,
    "solve": True,
    "variables": {
        "x": {"dtype": "float32", "shape": ["N"]},
        "y": {"dtype": "float32", "shape": [3]},
        "z": {"dtype": "float32", "shape": [4]},
    },
    "modules": {
        "one": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]},
        "two": {"op": "add", "inputs": ["x", "x"], "outputs": ["z"]},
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


REORDERED_SUM = {
    "version": 2,
    "variables": {
        "a": {"dtype": "float32", "shape": ["N"]},
        "b": {"dtype": "float32", "shape": ["M"]},
        "y": {"dtype": "float32", "shape": ["M + N"]},
    },
    "modules": {
        "join": {"op": "concat", "inputs": ["a", "b"], "outputs": ["y"], "axis": 0}
    },
}

REORDERED_BROADCAST = {
    "version": 2,
    "variables": {
        "a": {"dtype": "float32", "shape": ["B"]},
        "b": {"dtype": "float32", "shape": ["M"]},
        "y": {"dtype": "float32", "shape": ["broadcast(M, B)"]},
    },
    "modules": {"scale": {"op": "mul", "inputs": ["a", "b"], "outputs": ["y"]}},
}

SHADOWED_BOUNDARY = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": [2]},
        "y": {"dtype": "float32"},
    },
    "modules": {
        "block": {
            "variables": {"x": {"dtype": "float32"}},
            "modules": {
                "double": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}
            },
        },
    },
}

DECLARED_AND_WIRED = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": [2]},
        "y": {"dtype": "float32"},
    },
    "modules": {"m": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}},
}


class RejectAll(Module):
    """A user module whose infer() leaks a plain ValueError (C1 regression)."""

    def infer(self) -> None:
        raise ValueError("自定义模块拒绝推导")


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


@unittest.skipUnless(solver.SOLVER_AVAILABLE, "需要 pip install vari_ai[solver]")
class SolveDocumentTests(unittest.TestCase):
    def test_conflict_becomes_an_equation(self) -> None:
        doc = Document.load(json.dumps(SOLVED))
        self.assertEqual(doc.shapes()["x"], ("B", 6))
        self.assertEqual(doc.shapes()["y"], ("B", 6))

    def test_solved_document_roundtrips(self) -> None:
        doc = Document.load(json.dumps(SOLVED))
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_unwired_declaration_survives_solving(self) -> None:
        doc = Document.load(json.dumps(UNWIRED_SOLVED))
        self.assertEqual(doc.shapes()["unwired"], (3,))
        body = json.loads(doc.dump())
        self.assertEqual(
            body["variables"]["unwired"],
            {"dtype": "float32", "shape": [3]},
        )
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_ambiguous_conflict_is_reported(self) -> None:
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(AMBIGUOUS))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.y")
        self.assertEqual(ctx.exception.issues[0]["code"], "ambiguous")

    def test_unsolvable_conflict_is_reported(self) -> None:
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(CONTRADICTORY))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.y")
        self.assertEqual(ctx.exception.issues[0]["code"], "unsolved")


class SolverIntegrationTests(unittest.TestCase):
    def test_solve_without_conflict_never_runs_the_solver(self) -> None:
        with mock.patch.object(
            solver, "solve", side_effect=AssertionError("求解器不应被调用")
        ):
            doc = Document.load(json.dumps(CONSISTENT))
        self.assertEqual(doc.shapes()["y"], ("B", 3))
        self.assertTrue(json.loads(doc.dump())["solve"])

    def test_unsolved_conflict_is_located(self) -> None:
        with mock.patch.object(solver, "solve", side_effect=Unsolved("无解")):
            with self.assertRaises(DocumentError) as ctx:
                Document.load(json.dumps(SOLVED))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.y")
        self.assertEqual(ctx.exception.issues[0]["code"], "unsolved")

    def test_missing_solver_is_located(self) -> None:
        missing = SolverMissing("pip install vari_ai[solver]")
        with mock.patch.object(solver, "solve", side_effect=missing):
            with self.assertRaises(DocumentError) as ctx:
                Document.load(json.dumps(SOLVED))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.y")
        self.assertEqual(ctx.exception.issues[0]["code"], "solver-missing")


class InferenceLeakTests(unittest.TestCase):
    """C1: no raw ValueError/IndexError may escape Document.load."""

    @staticmethod
    def _concat(axis=None, shapes=None):
        variables = {}
        for name in ("x", "y", "z"):
            body = {"dtype": "float32"}
            if name in (shapes or {}):
                body["shape"] = (shapes or {})[name]
            variables[name] = body
        module = {"op": "concat", "inputs": ["x", "y"], "outputs": ["z"]}
        if axis is not None:
            module["axis"] = axis
        return {"version": 2, "variables": variables, "modules": {"join": module}}

    def test_unshaped_concat_with_an_axis_is_a_located_shape_issue(self):
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(self._concat(axis=1)))
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.join")
        self.assertEqual(ctx.exception.issues[0]["code"], "shape")

    def test_unshaped_concat_without_an_axis_is_a_located_shape_issue(self):
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(self._concat()))
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.join")
        self.assertEqual(ctx.exception.issues[0]["code"], "shape")

    def test_unshaped_split_is_a_located_shape_issue(self):
        payload = {
            "version": 2,
            "variables": {
                "s": {"dtype": "float32"},
                "a": {"dtype": "float32"},
                "b": {"dtype": "float32"},
            },
            "modules": {
                "split": {"op": "split", "inputs": ["s"], "outputs": ["a", "b"]}
            },
        }
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.split")
        self.assertEqual(ctx.exception.issues[0]["code"], "shape")

    def test_out_of_range_concat_axis_is_a_located_shape_issue(self):
        payload = self._concat(axis=5, shapes={"x": [2, 3], "y": [2, 3]})
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.join")
        self.assertEqual(ctx.exception.issues[0]["code"], "shape")

    def test_custom_module_value_error_is_a_located_shape_issue(self):
        payload = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32"},
                "y": {"dtype": "float32"},
            },
            "modules": {
                "m": {"op": "RejectAll", "inputs": ["x"], "outputs": ["y"]}
            },
        }
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(payload))
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.m")
        self.assertEqual(ctx.exception.issues[0]["code"], "shape")


class CommutativeConflictTests(unittest.TestCase):
    """I1: reordered but algebraically equal pins are not conflicts."""

    def test_reordered_pins_do_not_conflict_without_solving(self):
        cases = (
            (REORDERED_SUM, ("M + N",)),
            (REORDERED_BROADCAST, ("broadcast(B, M)",)),
        )
        for payload, expected in cases:
            with self.subTest(expected=expected):
                doc = Document.load(json.dumps(payload))
                self.assertEqual(doc.shapes()["y"], expected)
                self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())

    def test_reordered_pins_load_with_solving_enabled(self):
        doc = Document.load(json.dumps({**REORDERED_SUM, "solve": True}))
        self.assertTrue(doc.solve)
        self.assertEqual(doc.shapes()["y"], ("M + N",))


class DeclarationCollisionTests(unittest.TestCase):
    """I3: a declaration can never be silently dropped by a wiring collision."""

    def test_duplicate_declaration_and_wiring_is_rejected(self):
        with self.assertRaises(DocumentError) as ctx:
            Document.load(json.dumps(SHADOWED_BOUNDARY))
        self.assertEqual(ctx.exception.issues[0]["path"], "variables.x")
        self.assertEqual(ctx.exception.issues[0]["code"], "wire")

    def test_declaration_survives_when_it_is_the_wired_object(self):
        doc = Document.load(json.dumps(DECLARED_AND_WIRED))
        body = json.loads(doc.dump())
        self.assertEqual(
            body["variables"]["x"], {"dtype": "float32", "shape": [2]}
        )
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())


if __name__ == "__main__":
    unittest.main()
