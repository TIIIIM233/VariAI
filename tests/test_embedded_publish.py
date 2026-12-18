"""Embedded variable publishing: snapshot selection, definition checks and digests."""

from __future__ import annotations

import copy
import json
import tempfile
import unittest
from types import SimpleNamespace

from vari_ai import subgraph_ports as sp
from vari_ai import subgraph_store as store
from vari_ai.document import Document


def _mul_model() -> dict:
    """Y = XW + b, with one private intermediate t.

    Boundary traversal order is inputs b, X, W and output Y because modules are
    visited sorted by name (apply before mm).
    """
    return {
        "version": 2,
        "variables": {
            "b": {"dtype": "float32", "shape": [64]},
            "X": {"dtype": "float32", "shape": [8, 64]},
            "W": {"dtype": "float32", "shape": [64]},
            "Y": {"dtype": "float32"},
        },
        "modules": {
            "block": {
                "variables": {"t": {"dtype": "float32", "shape": [8, 64]}},
                "modules": {
                    "apply": {"op": "add", "inputs": ["t", "b"], "outputs": ["Y"]},
                    "mm": {"op": "mul", "inputs": ["X", "W"], "outputs": ["t"]},
                },
            }
        },
    }


def _ops(*names: str) -> list[dict]:
    return [{"name": name, "fingerprint": None} for name in sorted(names)]


def _definition(built: dict, ops: tuple[str, ...] = ("add", "mul")) -> dict:
    iface = sp.build_interface(built["candidates"], seed="embedded-tests:v1")
    return {
        "snapshot": built["snapshot"],
        "interface": iface["interface"],
        "dependencies": [],
        "ops": _ops(*ops),
    }


def _embedded_record(definition: dict) -> dict:
    """Wrap a definition as a valid library v1 record (no prior interface)."""
    port_ids = [
        port["portId"]
        for direction in ("inputs", "outputs")
        for port in definition["interface"][direction]
    ]
    return {
        "version": 1,
        "definitionDigest": sp.definition_digest(definition),
        "semanticDigest": sp.semantic_digest(
            definition, {port_id: None for port_id in port_ids}
        ),
        "snapshot": copy.deepcopy(definition["snapshot"]),
        "interface": copy.deepcopy(definition["interface"]),
        "dependencies": copy.deepcopy(definition["dependencies"]),
        "ops": copy.deepcopy(definition["ops"]),
    }


def _library(record: dict) -> dict:
    return {
        "version": 1,
        "modules": [
            {
                "moduleId": "mod_0123456789ab",
                "name": "Block",
                "category": "",
                "versions": [record],
            }
        ],
    }


def _codes(exc: sp.SubgraphError) -> list[str]:
    return [item["code"] for item in exc.issues]


def _issue_for(exc: sp.SubgraphError, path_suffix: str) -> dict:
    for item in exc.issues:
        if item["path"].endswith(path_suffix):
            return item
    raise AssertionError(f"没有以 {path_suffix!r} 结尾的问题: {exc.issues}")


class _FakeVariable:
    def __init__(self, dtype: str, shape: list | None = None, embedded: str | None = None):
        self.dtype = dtype
        self.declared = tuple(shape) if shape is not None else None
        self.embedded = embedded


class _FakeLeaf:
    def __init__(self, op: str, inputs: list[str], outputs: list[str]):
        self._data = {"op": op, "inputs": list(inputs), "outputs": list(outputs)}

    def to_dict(self) -> dict:
        return copy.deepcopy(self._data)


class _FakeScope:
    def __init__(self, variables: dict, modules: dict):
        self.variables = variables
        self.modules = modules


class _FakeDocument:
    def __init__(self, graph, raw: dict):
        self.graph = graph
        self._raw = raw

    def dump(self) -> str:
        return json.dumps(self._raw)


class BuildSnapshotEmbeddedTests(unittest.TestCase):
    def test_default_build_is_unchanged_and_reports_empty_embedded_variables(self) -> None:
        model = _mul_model()
        before = copy.deepcopy(model)
        built = sp.build_snapshot(model, [], "block")
        self.assertEqual(model, before)
        self.assertEqual(set(built), {"snapshot", "candidates", "embeddedVariables"})
        self.assertEqual(built["embeddedVariables"], {})
        self.assertEqual(
            [c["key"] for c in built["candidates"]], ["b", "X", "W", "Y"]
        )
        self.assertEqual(
            [c["placeholder"] for c in built["candidates"]],
            ["in0", "in1", "in2", "out0"],
        )
        self.assertEqual(
            built["snapshot"]["modules"]["body"]["variables"],
            {"t": {"dtype": "float32", "shape": [8, 64]}},
        )
        self.assertEqual(
            sp.build_snapshot(model, [], "block", embedded_inputs=[]), built
        )
        self.assertEqual(
            sp.build_snapshot(Document.load(json.dumps(model)), [], "block"), built
        )

    def test_embed_input_removes_external_port_and_declares_local(self) -> None:
        model = _mul_model()
        before = copy.deepcopy(model)
        document = Document.load(json.dumps(model))
        before_dump = document.dump()
        plain = sp.build_snapshot(model, [], "block")
        built = sp.build_snapshot(model, [], "block", embedded_inputs=["W"])
        self.assertEqual(model, before)
        sp.build_snapshot(document, [], "block", embedded_inputs=["W"])
        self.assertEqual(document.dump(), before_dump)

        self.assertEqual(
            built["embeddedVariables"],
            {"W": {"dtype": "float32", "shape": [64]}},
        )
        # Already embedded candidates are removed; unselected candidates keep
        # their original placeholders, uses and order.
        plain_by_key = {c["key"]: c for c in plain["candidates"]}
        self.assertEqual(
            built["candidates"],
            [plain_by_key[key] for key in ("b", "X", "Y")],
        )
        snapshot = built["snapshot"]
        self.assertEqual(set(snapshot), {"version", "variables", "modules"})
        self.assertEqual(
            snapshot["variables"],
            {
                "in0": {"dtype": "float32", "shape": [64]},
                "in1": {"dtype": "float32", "shape": [8, 64]},
                "out0": {"dtype": "float32"},
            },
        )
        body = snapshot["modules"]["body"]
        self.assertEqual(
            body["variables"],
            {
                "t": {"dtype": "float32", "shape": [8, 64]},
                "W": {"dtype": "float32", "shape": [64], "embedded": "W"},
            },
        )
        self.assertEqual(
            body["modules"],
            {
                "apply": {"op": "add", "inputs": ["t", "in0"], "outputs": ["out0"]},
                "mm": {"op": "mul", "inputs": ["in1", "W"], "outputs": ["t"]},
            },
        )
        # The produced snapshot is a complete, valid definition; no port for W.
        definition = _definition(built)
        sp.validate_definition(definition)
        Document.load(json.dumps(snapshot))
        self.assertEqual(
            [p["name"] for p in definition["interface"]["inputs"]], ["b", "X"]
        )
        self.assertEqual(
            [p["name"] for p in definition["interface"]["outputs"]], ["Y"]
        )
        self.assertNotIn("W", json.dumps(definition["interface"]))

    def test_embed_multiple_and_omit_absent_shape(self) -> None:
        model = _mul_model()
        del model["variables"]["b"]["shape"]
        built = sp.build_snapshot(model, [], "block", embedded_inputs=["W", "b"])
        self.assertEqual(
            built["embeddedVariables"],
            {
                "b": {"dtype": "float32"},
                "W": {"dtype": "float32", "shape": [64]},
            },
        )
        body = built["snapshot"]["modules"]["body"]
        self.assertEqual(
            body["variables"]["b"], {"dtype": "float32", "embedded": "b"}
        )
        self.assertNotIn("shape", body["variables"]["b"])
        self.assertEqual([c["key"] for c in built["candidates"]], ["X", "Y"])
        # Unselected candidates stay exactly as before, placeholders included.
        self.assertEqual(
            built["snapshot"]["variables"],
            {
                "in1": {"dtype": "float32", "shape": [8, 64]},
                "out0": {"dtype": "float32"},
            },
        )
        sp.validate_definition(_definition(built))

    def test_invalid_embedded_inputs_are_rejected(self) -> None:
        model = _mul_model()
        before = copy.deepcopy(model)
        cases = [
            ("W", "embeddedInputs"),
            ([1], "embeddedInputs[0]"),
            (["nope"], "embeddedInputs[0]"),
            (["Y"], "embeddedInputs[0]"),
            (["W", "W"], "embeddedInputs[1]"),
        ]
        for value, expected_path in cases:
            with self.subTest(value=value):
                with self.assertRaises(sp.SubgraphError) as ctx:
                    sp.build_snapshot(model, [], "block", embedded_inputs=value)
                self.assertEqual(_codes(ctx.exception), ["embedded-input"])
                issue = ctx.exception.issues[0]
                self.assertEqual(issue["path"], expected_path)
                self.assertTrue(issue["message"])
        self.assertEqual(model, before)

    def test_embedded_actual_name_avoids_declared_names_and_does_not_capture(self) -> None:
        # inner declares its own private W; block also reads the external W.
        # Embedding must not overwrite or capture inner's private W: the new
        # local declaration gets a fresh name and only external reads rewrite.
        model = {
            "version": 2,
            "variables": {
                "W": {"dtype": "float32", "shape": [2]},
                "X": {"dtype": "float32", "shape": [2]},
                "Y": {"dtype": "float32"},
                "Z": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "variables": {},
                    "modules": {
                        "inner": {
                            "variables": {"W": {"dtype": "float32", "shape": [2]}},
                            "modules": {
                                "seed": {"op": "add", "inputs": ["X", "X"], "outputs": ["W"]},
                                "use": {"op": "add", "inputs": ["W", "W"], "outputs": ["Y"]},
                            },
                        },
                        "outer": {"op": "add", "inputs": ["W", "X"], "outputs": ["Z"]},
                    },
                }
            },
        }
        before = copy.deepcopy(model)
        built = sp.build_snapshot(model, [], "block", embedded_inputs=["W"])
        self.assertEqual(model, before)
        body = built["snapshot"]["modules"]["body"]
        self.assertEqual(
            body["variables"]["W_2"],
            {"dtype": "float32", "shape": [2], "embedded": "W"},
        )
        self.assertNotIn("W", body["variables"])
        inner = body["modules"]["inner"]
        self.assertEqual(inner["variables"], {"W": {"dtype": "float32", "shape": [2]}})
        self.assertEqual(inner["modules"]["seed"]["outputs"], ["W"])
        self.assertEqual(inner["modules"]["use"]["inputs"], ["W", "W"])
        # X placeholder is in0 (first input in traversal order b? no b here: X).
        x_placeholder = next(c["placeholder"] for c in built["candidates"] if c["key"] == "X")
        self.assertEqual(body["modules"]["outer"]["inputs"], ["W_2", x_placeholder])
        self.assertEqual(
            built["embeddedVariables"], {"W": {"dtype": "float32", "shape": [2]}}
        )
        self.assertEqual([c["key"] for c in built["candidates"]], ["X", "Y", "Z"])
        sp.validate_definition(_definition(built, ("add",)))
        Document.load(json.dumps(built["snapshot"]))

    def test_existing_body_embedded_is_reported_and_duplicate_selection_rejected(self) -> None:
        model = {
            "version": 2,
            "variables": {
                "X": {"dtype": "float32", "shape": [2]},
                "W": {"dtype": "float32", "shape": [2]},
                "Y": {"dtype": "float32"},
                "Z": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "variables": {
                        "P": {"dtype": "float64", "shape": [4], "embedded": "W"}
                    },
                    "modules": {
                        "ext": {"op": "add", "inputs": ["W", "X"], "outputs": ["Z"]},
                        "use": {"op": "add", "inputs": ["P", "X"], "outputs": ["Y"]},
                    },
                }
            },
        }
        before = copy.deepcopy(model)
        built = sp.build_snapshot(model, [], "block")
        self.assertEqual(model, before)
        # Re-publishing a body with an existing embedded declaration reports
        # every direct body-layer embedded variable, not only new selections.
        self.assertEqual(
            built["embeddedVariables"],
            {"W": {"dtype": "float64", "shape": [4]}},
        )
        self.assertEqual(
            built["snapshot"]["modules"]["body"]["variables"]["P"],
            {"dtype": "float64", "shape": [4], "embedded": "W"},
        )
        self.assertEqual(
            [c["key"] for c in built["candidates"]], ["W", "X", "Z", "Y"]
        )
        sp.validate_definition(_definition(built, ("add",)))

        # Selecting the external W would create a second stable key W in the
        # same body layer: a many-to-one conflict.
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(model, [], "block", embedded_inputs=["W"])
        self.assertEqual(_codes(ctx.exception), ["embedded-input"])
        self.assertEqual(ctx.exception.issues[0]["path"], "embeddedInputs[0]")
        self.assertIn("W", ctx.exception.issues[0]["message"])
        self.assertEqual(model, before)

    def test_nested_scope_embedded_is_kept_and_scope_isolated(self) -> None:
        # inner embeds stable key W; the body also reads an external W and
        # embeds it at body layer.  Same key in different layers is allowed and
        # only the direct body layer contributes to embeddedVariables.
        model = {
            "version": 2,
            "variables": {
                "W": {"dtype": "float32", "shape": [2]},
                "X": {"dtype": "float32", "shape": [2]},
                "Y": {"dtype": "float32"},
                "Z": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "variables": {},
                    "modules": {
                        "inner": {
                            "variables": {
                                "P": {"dtype": "float32", "shape": [8], "embedded": "W"}
                            },
                            "modules": {
                                "prod": {"op": "mul", "inputs": ["P", "P"], "outputs": ["Z"]}
                            },
                        },
                        "outer": {"op": "add", "inputs": ["W", "X"], "outputs": ["Y"]},
                    },
                }
            },
        }
        built = sp.build_snapshot(model, [], "block", embedded_inputs=["W"])
        self.assertEqual(
            built,
            sp.build_snapshot(
                Document.load(json.dumps(model)), [], "block",
                embedded_inputs=["W"],
            ),
        )
        body = built["snapshot"]["modules"]["body"]
        self.assertEqual(
            body["variables"]["W"],
            {"dtype": "float32", "shape": [2], "embedded": "W"},
        )
        self.assertEqual(
            body["modules"]["inner"]["variables"]["P"],
            {"dtype": "float32", "shape": [8], "embedded": "W"},
        )
        # Only the body layer's W is exposed; inner's P keeps its old default.
        self.assertEqual(
            built["embeddedVariables"], {"W": {"dtype": "float32", "shape": [2]}}
        )
        sp.validate_definition(_definition(built, ("add", "mul")))

    def test_build_snapshot_rejects_forged_embedded_in_model(self) -> None:
        unused = _mul_model()
        unused["modules"]["block"]["variables"]["ghost"] = {
            "dtype": "float32", "embedded": "G"
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(unused, [], "block")
        self.assertEqual(_codes(ctx.exception), ["embedded"])
        self.assertTrue(
            ctx.exception.issues[0]["path"].endswith(
                "variables.ghost.embedded"
            )
        )

        written = _mul_model()
        written["modules"]["block"]["variables"]["ghost"] = {
            "dtype": "float32", "shape": [8, 64], "embedded": "G"
        }
        written["modules"]["block"]["modules"]["use"] = {
            "op": "add", "inputs": ["ghost", "ghost"], "outputs": ["extra"]
        }
        written["modules"]["block"]["modules"]["leak"] = {
            "op": "add", "inputs": ["t", "t"], "outputs": ["ghost"]
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.build_snapshot(written, [], "block")
        self.assertEqual(_codes(ctx.exception), ["embedded"])
        self.assertIn("写者", ctx.exception.issues[0]["message"])


class DefinitionEmbeddedValidationTests(unittest.TestCase):
    def _valid(self) -> dict:
        built = sp.build_snapshot(_mul_model(), [], "block", embedded_inputs=["W"])
        return _definition(built)

    def test_valid_embedded_definition_passes_and_digests_are_stable(self) -> None:
        definition = self._valid()
        self.assertIsNone(sp.validate_definition(definition))
        digest = sp.definition_digest(definition)
        self.assertEqual(digest, sp.definition_digest(copy.deepcopy(definition)))
        self.assertEqual(
            sp.content_digest(definition),
            sp.content_digest(copy.deepcopy(definition)),
        )
        # Embedded current values and the chosen selection are part of content.
        plain = _definition(sp.build_snapshot(_mul_model(), [], "block"))
        self.assertNotEqual(digest, sp.definition_digest(plain))

        changed = copy.deepcopy(definition)
        changed["snapshot"]["modules"]["body"]["variables"]["W"]["shape"] = [128]
        self.assertNotEqual(digest, sp.definition_digest(changed))
        self.assertIsNone(sp.validate_definition(changed))

    def test_forged_embedded_markers_are_rejected(self) -> None:
        base = self._valid()

        # Root layer variables are interface placeholders: no embedded there.
        root = copy.deepcopy(base)
        root["snapshot"]["variables"]["in0"]["embedded"] = "b"
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.validate_definition(root)
        issue = _issue_for(ctx.exception, "variables.in0.embedded")
        self.assertEqual(issue["code"], "embedded")

        # An embedded local with a writer in its own layer is forged.
        writer = copy.deepcopy(base)
        writer["snapshot"]["modules"]["body"]["modules"]["leak"] = {
            "op": "add",
            "inputs": ["in0", "in0"],
            "outputs": ["W"],
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.validate_definition(writer)
        issue = _issue_for(ctx.exception, "modules.body.variables.W.embedded")
        self.assertEqual(issue["code"], "embedded")

        # An embedded local nobody consumes is invalid.
        unused = copy.deepcopy(base)
        unused["snapshot"]["modules"]["body"]["variables"]["ghost"] = {
            "dtype": "float32",
            "embedded": "G",
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.validate_definition(unused)
        issue = _issue_for(ctx.exception, "modules.body.variables.ghost.embedded")
        self.assertEqual(issue["code"], "embedded")

        # Duplicate stable keys in one layer are invalid.
        duplicate = copy.deepcopy(base)
        duplicate["snapshot"]["modules"]["body"]["variables"]["W_dup"] = {
            "dtype": "float32",
            "shape": [64, 128],
            "embedded": "W",
        }
        with self.assertRaises(sp.SubgraphError) as ctx:
            sp.validate_definition(duplicate)
        issue = _issue_for(ctx.exception, "modules.body.variables.W_dup.embedded")
        self.assertEqual(issue["code"], "embedded")
        self.assertIn("重复", issue["message"])

        # Malformed markers are rejected with the same code.
        for bad in (
            "not an identifier!", "", 7, None, ["W"],
            "__proto__", "constructor", "prototype", "__x__",
        ):
            with self.subTest(bad=bad):
                malformed = copy.deepcopy(base)
                malformed["snapshot"]["modules"]["body"]["variables"]["W"]["embedded"] = bad
                with self.assertRaises(sp.SubgraphError) as ctx:
                    sp.validate_definition(malformed)
                issue = _issue_for(ctx.exception, "modules.body.variables.W.embedded")
                self.assertEqual(issue["code"], "embedded")

    def test_nested_scope_local_writer_is_not_blamed_on_body_embedded(self) -> None:
        # A nested scope's local W shadows the body's embedded W: the nested
        # writer only writes its own local and must not be blamed on the body.
        base = self._valid()
        body = base["snapshot"]["modules"]["body"]
        body["modules"]["inner"] = {
            "variables": {"W": {"dtype": "float64", "shape": [2]}},
            "modules": {
                "seed": {"op": "add", "inputs": ["in0", "in0"], "outputs": ["W"]},
                "use": {"op": "add", "inputs": ["W", "W"], "outputs": ["t"]},
            },
        }
        issues: list[dict] = []
        sp._check_embedded(body, "modules.body", issues)
        self.assertEqual(issues, [])
        # A direct writer of the body's embedded W is still reported.
        body["modules"]["leak"] = {
            "op": "add", "inputs": ["in0", "in0"], "outputs": ["W"]
        }
        issues = []
        sp._check_embedded(body, "modules.body", issues)
        self.assertEqual(
            [item["code"] for item in issues], ["embedded"]
        )
        self.assertTrue(issues[0]["path"].endswith("modules.body.variables.W.embedded"))

    def test_library_digest_covers_embedded_and_tamper_is_reported(self) -> None:
        record = _embedded_record(self._valid())
        library = _library(record)
        sp.validate_definition(record)  # version extras are accepted
        store.validate_library(library)
        with tempfile.TemporaryDirectory(prefix="vari-ai-embedded-publish-") as root:
            store.write_library(root, library)
            loaded = store.load_library(root)
            self.assertEqual(loaded, library)
            self.assertEqual(
                loaded["modules"][0]["versions"][0]["snapshot"],
                record["snapshot"],
            )
            tampered = copy.deepcopy(library)
            body = tampered["modules"][0]["versions"][0]["snapshot"]["modules"]["body"]
            body["variables"]["W"]["embedded"] = "forged"
            with self.assertRaises(sp.SubgraphError) as ctx:
                store.validate_library(tampered)
            self.assertIn("definition-digest", _codes(ctx.exception))


class AsDocumentEmbeddedTests(unittest.TestCase):
    def _fake(self, *, with_dump_embedded: bool = True):
        block = _FakeScope(
            variables={},
            modules={
                "apply": _FakeLeaf("add", ["t", "P"], ["Y"]),
                "mm": _FakeLeaf("mul", ["X", "W"], ["t"]),
            },
        )
        root = _FakeScope(
            variables={
                "b": _FakeVariable("float32", [128]),
                "X": _FakeVariable("float32", [8, 64]),
                "W": _FakeVariable("float32", [64, 128]),
                "Y": _FakeVariable("float32"),
            },
            modules={"block": block},
        )
        # Names visible in block but owned by the root stay shared objects, like
        # a loaded Document; only block-private declarations are emitted there.
        block.variables = {
            "b": root.variables["b"],
            "X": root.variables["X"],
            "W": root.variables["W"],
            "Y": root.variables["Y"],
            "t": _FakeVariable("float32", [8, 64]),
            "P": _FakeVariable("float32", [4], embedded="P"),
        }
        raw_block_vars = {
            "t": {"dtype": "float32", "shape": [8, 64]},
            "P": {"dtype": "float32", "shape": [4]},
        }
        if with_dump_embedded:
            raw_block_vars["P"]["embedded"] = "P"
        raw = {
            "version": 2,
            "variables": {
                "b": {"dtype": "float32", "shape": [128]},
                "X": {"dtype": "float32", "shape": [8, 64]},
                "W": {"dtype": "float32", "shape": [64, 128]},
                "Y": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "variables": raw_block_vars,
                    "modules": {
                        "apply": {"op": "add", "inputs": ["t", "P"], "outputs": ["Y"]},
                        "mm": {"op": "mul", "inputs": ["X", "W"], "outputs": ["t"]},
                    },
                }
            },
        }
        return _FakeDocument(root, raw), raw

    def test_as_document_preserves_embedded_from_graph_or_dump(self) -> None:
        fake, _raw = self._fake(with_dump_embedded=True)
        doc = sp._as_document(fake)
        self.assertEqual(
            doc["modules"]["block"]["variables"]["P"],
            {"dtype": "float32", "shape": [4], "embedded": "P"},
        )
        # Even when dump() omits the marker, the graph variable keeps it.
        fake2, _raw2 = self._fake(with_dump_embedded=False)
        doc2 = sp._as_document(fake2)
        self.assertEqual(
            doc2["modules"]["block"]["variables"]["P"],
            {"dtype": "float32", "shape": [4], "embedded": "P"},
        )
        # _decl_body reads the graph attribute directly.
        self.assertEqual(
            sp._decl_body(SimpleNamespace(dtype="float32", declared=None, embedded="Z")),
            {"dtype": "float32", "embedded": "Z"},
        )
        self.assertEqual(
            sp._decl_body(SimpleNamespace(dtype="float32", declared=None)),
            {"dtype": "float32"},
        )

    def test_build_snapshot_accepts_embedded_document_and_matches_raw_mapping(self) -> None:
        fake, raw = self._fake(with_dump_embedded=True)
        from_doc = sp.build_snapshot(fake, [], "block", embedded_inputs=["W"])
        from_raw = sp.build_snapshot(raw, [], "block", embedded_inputs=["W"])
        self.assertEqual(from_doc, from_raw)
        self.assertEqual(
            from_doc["embeddedVariables"],
            {
                "P": {"dtype": "float32", "shape": [4]},
                "W": {"dtype": "float32", "shape": [64, 128]},
            },
        )
        body = from_doc["snapshot"]["modules"]["body"]
        self.assertEqual(
            body["variables"]["P"],
            {"dtype": "float32", "shape": [4], "embedded": "P"},
        )
        self.assertEqual(
            body["variables"]["W"],
            {"dtype": "float32", "shape": [64, 128], "embedded": "W"},
        )

    def test_loaded_document_roundtrip_with_embedded(self) -> None:
        model = _mul_model()
        embedded = sp.build_snapshot(model, [], "block", embedded_inputs=["W"])
        snapshot = embedded["snapshot"]
        loaded = Document.load(json.dumps(snapshot))
        self.assertEqual(json.loads(loaded.dump()), snapshot)

        # The loaded snapshot is itself a document whose body subgraph keeps
        # its embedded marker and default.
        self.assertEqual(
            sp.build_snapshot(loaded, [], "body")["embeddedVariables"],
            embedded["embeddedVariables"],
        )

        # Re-publishing the saved body under a fresh wrapper keeps its marker
        # and default; its former boundary placeholders become candidates.
        wrapper = {
            "version": 2,
            "variables": copy.deepcopy(snapshot["variables"]),
            "modules": {"block": copy.deepcopy(snapshot["modules"]["body"])},
        }
        rebuilt = sp.build_snapshot(Document.load(json.dumps(wrapper)), [], "block")
        self.assertEqual(
            rebuilt, sp.build_snapshot(wrapper, [], "block")
        )
        self.assertEqual(rebuilt["embeddedVariables"], embedded["embeddedVariables"])
        body = rebuilt["snapshot"]["modules"]["body"]
        self.assertEqual(
            body["variables"]["W"],
            {"dtype": "float32", "shape": [64], "embedded": "W"},
        )
        self.assertEqual(
            [c["key"] for c in rebuilt["candidates"]], ["in0", "in1", "out0"]
        )
        sp.validate_definition(_definition(rebuilt, ("add", "mul")))


if __name__ == "__main__":
    unittest.main()
