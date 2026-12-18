"""Service-free end-to-end flow for embedded variables through the library CLI.

These tests drive ``desktop.launcher.main`` in process against the real
``desktop.library_cli`` -> AppState -> subgraph_service path.  No loopback
server, browser, GUI, subprocess or EXE is involved: every model, library and
preview token is a synthetic JSON file inside one TemporaryDirectory, and
LOCALAPPDATA / VARI_AI_LIBRARY_DIR point at unused private directories which
must stay untouched.  No example model or user data is read.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
for _path in (str(ROOT), str(SRC)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from desktop import launcher  # noqa: E402
from vari_ai import subgraph_index as sidx  # noqa: E402
from vari_ai.app.server import AppState  # noqa: E402

W_DEFAULT = {"dtype": "float32", "shape": [8, 32]}
B_DEFAULT = {"dtype": "float32", "shape": [8, 96]}


def _block():
    """Y = concat(X, W, axis=1) + b, reading X/W/b from the parent scope."""

    return {
        "variables": {"C": {"dtype": "float32"}},
        "modules": {
            "join": {"op": "concat", "inputs": ["X", "W"], "outputs": ["C"], "axis": 1},
            "bias": {"op": "add", "inputs": ["C", "b"], "outputs": ["Y"]},
        },
    }


def _source_doc(w_shape=(8, 32), b_shape=(8, 96)):
    """A minimal model whose subgraph consumes X, W and b from its parent.

    concat gives C = [8, 64 + len(W)] and add requires b to have that width,
    so a valid shape change edits both W and b; editing only W is a native
    shape error located at the internal add reader.
    """

    return {
        "version": 2,
        "variables": {
            "X": {"dtype": "float32", "shape": [8, 64]},
            "W": {"dtype": "float32", "shape": list(w_shape)},
            "b": {"dtype": "float32", "shape": list(b_shape)},
            "Y": {"dtype": "float32"},
        },
        "modules": {"block": _block()},
    }


def _nested_source_doc():
    """The same subgraph one scope deeper; its inputs still resolve from root."""

    doc = _source_doc()
    doc["modules"] = {"outer": {"variables": {}, "modules": {"block": _block()}}}
    return doc


def _target_doc():
    return {
        "version": 2,
        "variables": {"X": {"dtype": "float32", "shape": [8, 64]}},
        "modules": {},
    }


def _nested_target_doc():
    return {
        "version": 2,
        "variables": {"X": {"dtype": "float32", "shape": [8, 64]}},
        "modules": {"outer": {"variables": {}, "modules": {}}},
    }


def _plain_target_doc():
    """An ordinary, unbound model able to receive a non-embedded instance."""

    return {
        "version": 2,
        "variables": {
            "X": {"dtype": "float32", "shape": [8, 64]},
            "W": {"dtype": "float32", "shape": [8, 32]},
            "b": {"dtype": "float32", "shape": [8, 96]},
        },
        "modules": {},
    }


class EmbeddedLibraryFlowTests(unittest.TestCase):
    """Preview -> apply -> inspect driven only through launcher.main."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-embedded-flow-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.local = self.root / "localappdata"
        self.env_library = self.root / "env-library"
        old_env = {key: os.environ.get(key)
                   for key in ("LOCALAPPDATA", "VARI_AI_LIBRARY_DIR")}
        self.addCleanup(self._restore_env, old_env)
        os.environ["LOCALAPPDATA"] = str(self.local)
        os.environ["VARI_AI_LIBRARY_DIR"] = str(self.env_library)
        self.source = self.root / "source.json"
        self.target = self.root / "target.json"
        self.library = self.root / "library"
        self.source.write_text(json.dumps(_source_doc()), encoding="utf-8")
        self.target.write_text(json.dumps(_target_doc()), encoding="utf-8")

    @staticmethod
    def _restore_env(old_env):
        for key, value in old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    # --- CLI / fixture helpers -------------------------------------------

    def run_cli(self, *argv):
        """Invoke the real launcher entry point with library argv in process."""

        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = launcher.main(["library", *argv])
        text = out.getvalue()
        self.assertEqual(err.getvalue(), "",
                         f"library CLI wrote to stderr: {err.getvalue()!r}")
        self.assertNotIn("Traceback", text)
        try:
            payload = json.loads(text)
        except ValueError as exc:
            self.fail(f"stdout was not one JSON document ({exc}): {text!r}")
        self.assertIsInstance(payload, dict)
        return code, payload

    def write_json(self, name, value):
        path = self.root / name
        path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        return str(path)

    @staticmethod
    def as_apply(preview_argv):
        argv = list(preview_argv)
        assert argv[1] == "preview", argv
        argv[1] = "apply"
        return argv

    def apply_from(self, name, preview_payload, apply_argv):
        """Persist the whole preview envelope and apply with it as --token-file."""

        token_file = self.write_json(f"{name}.token.json", preview_payload)
        return self.run_cli(*apply_argv, "--token-file", token_file, "--stopped")

    def publish_embedded(self, *, source=None, library=None, path="", name="block",
                         module_name="Block", category="cat", module_id=None,
                         port_map=None, token_name="publish"):
        source_path = str(source or self.source)
        library_path = str(library or self.library)
        argv = ["publish", "preview", "--model", source_path,
                "--library", library_path, "--path", path, "--name", name,
                "--module-name", module_name, "--embedded-inputs", "W,b"]
        if category is not None:
            argv += ["--category", category]
        if module_id is not None:
            argv += ["--module-id", module_id]
        if port_map is not None:
            argv += ["--port-map", json.dumps(port_map)]
        code, payload = self.run_cli(*argv)
        self.assertEqual(code, 0, payload)
        preview = payload["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])
        code, applied = self.apply_from(token_name, payload, self.as_apply(argv))
        self.assertEqual(code, 0, applied)
        return preview, applied

    def show_interface(self, module_id, *, version=None, library=None):
        argv = ["show", "--library", str(library or self.library),
                "--module-id", module_id]
        if version is not None:
            argv += ["--version", str(version)]
        code, payload = self.run_cli(*argv)
        self.assertEqual(code, 0, payload)
        return payload["version"]["interface"]

    def bindings_for(self, interface, output_name):
        self.assertEqual(len(interface["outputs"]), 1)
        bindings = {port["portId"]: {"name": port["name"]}
                    for port in interface["inputs"]}
        bindings[interface["outputs"][0]["portId"]] = {
            "name": output_name, "create": True}
        return bindings

    def insert_instance(self, *, name, module_id, interface, values=None,
                        target=None, library=None, path="", version=1,
                        values_file=False, token_name=None):
        target_path = str(target or self.target)
        library_path = str(library or self.library)
        bindings = self.bindings_for(interface, f"{name}_y")
        argv = ["insert", "preview", "--model", target_path,
                "--library", library_path, "--path", path, "--name", name,
                "--module-id", module_id, "--version", str(version),
                "--bindings", json.dumps(bindings)]
        if values is not None:
            if values_file:
                value_path = self.write_json(f"{name}.values.json", values)
                argv += ["--embedded-values", "@" + value_path]
            else:
                argv += ["--embedded-values", json.dumps(values)]
        code, payload = self.run_cli(*argv)
        self.assertEqual(code, 0, payload)
        preview = payload["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])
        code, applied = self.apply_from(token_name or f"insert-{name}",
                                        payload, self.as_apply(argv))
        self.assertEqual(code, 0, applied)
        return preview, applied

    def inspect(self, model, library=None):
        code, payload = self.run_cli("inspect", "--model", str(model),
                                     "--library", str(library or self.library))
        self.assertEqual(code, 0, payload)
        return payload

    def assert_env_untouched(self):
        self.assertFalse(self.local.exists(),
                         "LOCALAPPDATA must not be used by the explicit CLI flow")
        self.assertFalse(self.env_library.exists(),
                         "VARI_AI_LIBRARY_DIR must not be guessed by the CLI")

    # --- publish and library views ---------------------------------------

    def test_publish_embedded_inputs_through_launcher_and_library_views(self):
        source_before = self.source.read_bytes()
        code, empty = self.run_cli("list", "--library", str(self.library))
        self.assertEqual(code, 0, empty)
        self.assertTrue(empty["ok"])
        self.assertTrue(empty["available"])
        self.assertEqual(empty["modules"], [])

        inputs_file = self.write_json("embedded-inputs.json", ["W", "b"])
        preview_argv = [
            "publish", "preview", "--model", str(self.source),
            "--library", str(self.library), "--path", "", "--name", "block",
            "--module-name", "Block", "--category", "cat",
            "--embedded-inputs", "@" + inputs_file,
        ]
        code, preview_payload = self.run_cli(*preview_argv)
        self.assertEqual(code, 0, preview_payload)
        preview = preview_payload["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["embeddedVariables"],
                         {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertEqual([item["key"] for item in preview["candidates"]],
                         ["X", "Y"])
        self.assertEqual([port["name"] for port in preview["ports"]["inputs"]],
                         ["X"])
        self.assertEqual([port["name"] for port in preview["ports"]["outputs"]],
                         ["Y"])
        self.assertFalse(preview["target"]["existing"])
        self.assertEqual(preview["nextVersion"], 1)
        module_id = preview["target"]["moduleId"]
        self.assertRegex(module_id, r"^mod_[0-9a-f]{12}$")
        self.assertEqual(self.source.read_bytes(), source_before)

        # A repeated preview keeps the complete input candidate list and only
        # the external input port, whether the selection is @file or inline JSON.
        repreview_argv = preview_argv[:-1] + [json.dumps(["W", "b"])]
        code, repreview_payload = self.run_cli(*repreview_argv)
        self.assertEqual(code, 0, repreview_payload)
        repreview = repreview_payload["preview"]
        self.assertTrue(repreview["canApply"], repreview["errors"])
        self.assertEqual(repreview["embeddedVariables"],
                         preview["embeddedVariables"])
        self.assertEqual([item["key"] for item in repreview["candidates"]],
                         ["X", "Y"])
        self.assertEqual([port["name"] for port in repreview["ports"]["inputs"]],
                         ["X"])
        self.assertEqual(self.source.read_bytes(), source_before)

        # apply needs the explicit --stopped authorization and a preview token;
        # both omissions are usage errors (exit 2) and write nothing.
        refused_token = self.write_json("publish-refused.token.json", preview_payload)
        code, refused = self.run_cli(*self.as_apply(preview_argv),
                                     "--token-file", refused_token)
        self.assertEqual(code, 2, refused)
        self.assertEqual(refused["errors"][0]["code"], "stopped-required")
        code, refused = self.run_cli(*self.as_apply(preview_argv), "--stopped")
        self.assertEqual(code, 2, refused)
        self.assertEqual(refused["errors"][0]["code"], "token-required")
        self.assertEqual(self.source.read_bytes(), source_before)
        self.assertFalse((self.library / "library.json").exists())

        # The comma-list form constructs the same request body as the @file form.
        apply_argv = self.as_apply(preview_argv)
        apply_argv[-1] = "W,b"
        code, applied = self.apply_from("publish", preview_payload, apply_argv)
        self.assertEqual(code, 0, applied)
        self.assertTrue(applied["ok"])
        self.assertTrue(applied["created"])
        self.assertFalse(applied["duplicate"])
        self.assertEqual(applied["module"]["moduleId"], module_id)
        self.assertEqual(applied["version"]["version"], 1)
        self.assertEqual(
            applied["library"]["modules"][0]["versions"][0]["embeddedVariables"],
            {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertEqual(self.source.read_bytes(), source_before)

        code, listed = self.run_cli("list", "--library", str(self.library))
        self.assertEqual(code, 0, listed)
        self.assertEqual([module["moduleId"] for module in listed["modules"]],
                         [module_id])
        module = listed["modules"][0]
        self.assertEqual(module["name"], "Block")
        self.assertEqual(module["category"], "cat")
        version = module["versions"][0]
        self.assertEqual(version["version"], 1)
        self.assertNotIn("snapshot", version)
        self.assertEqual(version["embeddedVariables"],
                         {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertEqual(module["versionMeta"][0]["embeddedVariables"],
                         {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertEqual(module["embeddedVariables"],
                         {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertEqual([port["name"] for port in version["interface"]["inputs"]],
                         ["X"])

        for version_args in ([], ["--version", "1"]):
            code, shown = self.run_cli(
                "show", "--library", str(self.library), "--module-id", module_id,
                *version_args)
            self.assertEqual(code, 0, shown)
            record = shown["version"]
            self.assertEqual(record["version"], 1)
            self.assertEqual(record["embeddedVariables"],
                             {"W": W_DEFAULT, "b": B_DEFAULT})
            self.assertEqual(record["interface"], version["interface"])
            snapshot = record["snapshot"]
            self.assertEqual(snapshot["version"], 2)
            body = snapshot["modules"]["body"]
            self.assertEqual(body["variables"]["W"],
                             {"dtype": "float32", "shape": [8, 32],
                              "embedded": "W"})
            self.assertEqual(body["variables"]["b"],
                             {"dtype": "float32", "shape": [8, 96],
                              "embedded": "b"})
            self.assertEqual(set(body["variables"]), {"C", "W", "b"})
            self.assertNotIn("W", snapshot["variables"])
            self.assertNotIn("b", snapshot["variables"])

        self.assert_env_untouched()

    # --- insert two instances, edit, conflict, reset, stale, reopen --------

    def test_insert_two_instances_edit_conflict_reset_stale_and_reopen(self):
        preview, applied = self.publish_embedded()
        module_id = preview["target"]["moduleId"]
        self.assertEqual(applied["module"]["moduleId"], module_id)
        interface = self.show_interface(module_id)

        one_values = {"W": {"dtype": "float32", "shape": [8, 64]},
                      "b": {"dtype": "float32", "shape": [8, 128]}}
        two_values = {"W": {"dtype": "float32", "shape": [8, 16]},
                      "b": {"dtype": "float32", "shape": [8, 80]}}
        one_preview, one_applied = self.insert_instance(
            name="one", module_id=module_id, interface=interface,
            values=one_values, values_file=True)
        one_names = one_preview["embeddedNames"]
        self.assertEqual(one_preview["embeddedVariables"], one_values)
        self.assertEqual(set(one_names), {"W", "b"})
        self.assertEqual(len(set(one_names.values())), 2)
        self.assertEqual(one_preview["shapes"],
                         {"X": [8, 64], "one_y": [8, 128]})
        self.assertEqual({port["name"] for port in one_preview["ports"]},
                         {"X", "Y"})
        one_id = one_applied["applied"]["instanceId"]
        self.assertRegex(one_id, r"^inst_[0-9a-f]{12}$")
        self.assertEqual(one_applied["applied"]["kind"], "insert")
        self.assertEqual(one_applied["applied"]["embeddedVariables"], one_values)
        self.assertEqual(one_applied["saved"],
                         {"model": True, "bindings": True, "errors": []})
        self.assertEqual(one_applied["shapes"]["one_y"], [8, 128])

        two_preview, two_applied = self.insert_instance(
            name="two", module_id=module_id, interface=interface,
            values=two_values)
        two_names = two_preview["embeddedNames"]
        two_id = two_applied["applied"]["instanceId"]
        self.assertNotEqual(two_id, one_id)
        self.assertEqual(two_preview["embeddedVariables"], two_values)
        self.assertEqual(two_preview["shapes"]["one_y"], [8, 128])
        self.assertEqual(two_preview["shapes"]["two_y"], [8, 80])
        self.assertTrue(set(one_names.values()).isdisjoint(two_names.values()))

        inspected = self.inspect(self.target)
        self.assertEqual(inspected["shapes"],
                         {"X": [8, 64], "one_y": [8, 128], "two_y": [8, 80]})
        self.assertEqual(inspected["warnings"], [])
        bindings = {item["name"]: item for item in inspected["bindings"]}
        self.assertEqual(set(bindings), {"one", "two"})
        self.assertEqual(bindings["one"]["instanceId"], one_id)
        self.assertEqual(bindings["one"]["embeddedVariables"], one_values)
        self.assertEqual(bindings["two"]["embeddedVariables"], two_values)
        self.assertEqual(set(bindings["one"]["ports"].values()), {"X", "one_y"})
        self.assertEqual(set(bindings["two"]["ports"].values()), {"X", "two_y"})

        doc = json.loads(self.target.read_text(encoding="utf-8"))
        self.assertEqual(doc["version"], 2)
        self.assertEqual(set(doc["variables"]), {"X", "one_y", "two_y"})
        for body in doc["variables"].values():
            self.assertNotIn("embedded", body)
        for key, value in one_values.items():
            self.assertEqual(doc["modules"]["one"]["variables"][one_names[key]],
                             {**value, "embedded": key})
        for key, value in two_values.items():
            self.assertEqual(doc["modules"]["two"]["variables"][two_names[key]],
                             {**value, "embedded": key})

        # Saved by apply, then reopened from disk by an independent AppState.
        reopened = AppState(self.target, library_dir=self.library)
        self.assertIsNone(reopened.index_warning)
        self.assertEqual([binding["name"] for binding in reopened.bindings],
                         ["one", "two"])
        self.assertEqual({name: list(shape)
                          for name, shape in reopened.shapes.items()},
                         {"X": [8, 64], "one_y": [8, 128], "two_y": [8, 80]})

        edit_values = {"W": {"dtype": "float32", "shape": [8, 48]},
                       "b": {"dtype": "float32", "shape": [8, 112]}}
        edit_argv = ["embedded", "preview", "--model", str(self.target),
                     "--library", str(self.library), "--path", "",
                     "--name", "one", "--instance-id", one_id,
                     "--embedded-values", json.dumps(edit_values)]
        code, edit_payload = self.run_cli(*edit_argv)
        self.assertEqual(code, 0, edit_payload)
        edit_preview = edit_payload["preview"]
        self.assertTrue(edit_preview["canApply"], edit_preview["errors"])
        self.assertEqual(edit_preview["embeddedVariables"], edit_values)
        self.assertEqual(edit_preview["embeddedNames"], one_names)
        self.assertEqual(edit_preview["shapes"],
                         {"X": [8, 64], "one_y": [8, 112], "two_y": [8, 80]})
        self.assertEqual(edit_preview["token"]["kind"], "embedded")
        code, edit_applied = self.apply_from("embedded-edit", edit_payload,
                                             self.as_apply(edit_argv))
        self.assertEqual(code, 0, edit_applied)
        self.assertEqual(edit_applied["applied"]["kind"], "embedded")
        self.assertEqual(edit_applied["applied"]["instanceId"], one_id)
        self.assertTrue(edit_applied["applied"]["modelChanged"])
        self.assertEqual(edit_applied["saved"],
                         {"model": True, "bindings": True, "errors": []})
        self.assertEqual(edit_applied["applied"]["embeddedVariables"],
                         edit_values)

        inspected = self.inspect(self.target)
        self.assertEqual(inspected["shapes"],
                         {"X": [8, 64], "one_y": [8, 112], "two_y": [8, 80]})
        bindings = {item["name"]: item for item in inspected["bindings"]}
        self.assertEqual(bindings["one"]["embeddedVariables"], edit_values)
        self.assertEqual(bindings["two"]["embeddedVariables"], two_values)
        doc = json.loads(self.target.read_text(encoding="utf-8"))
        self.assertEqual(doc["modules"]["one"]["variables"][one_names["W"]]["shape"],
                         [8, 48])
        self.assertEqual(doc["modules"]["one"]["variables"][one_names["b"]]["shape"],
                         [8, 112])
        self.assertEqual(doc["modules"]["two"]["variables"][two_names["W"]],
                         {**two_values["W"], "embedded": "W"})

        # A partial shape edit conflicts natively: W=[8,16] no longer adds up
        # with the unchanged b=[8,112].  Preview reports the reader path and
        # apply rejects atomically, leaving model and index byte-identical.
        model_before = self.target.read_bytes()
        index_path = sidx.index_path(self.target)
        self.assertTrue(index_path.is_file())
        index_before = index_path.read_bytes()
        conflict_values = {"W": {"dtype": "float32", "shape": [8, 16]}}
        conflict_argv = ["embedded", "preview", "--model", str(self.target),
                         "--library", str(self.library), "--path", "",
                         "--name", "one", "--instance-id", one_id,
                         "--embedded-values", json.dumps(conflict_values)]
        code, conflict_payload = self.run_cli(*conflict_argv)
        self.assertEqual(code, 1, conflict_payload)
        self.assertTrue(conflict_payload["ok"])
        conflict = conflict_payload["preview"]
        self.assertFalse(conflict["canApply"])
        self.assertTrue(conflict["errors"])
        self.assertEqual(conflict["errors"][0]["code"], "shape")
        self.assertEqual(conflict["errors"][0]["path"],
                         "modules.one.modules.bias")
        self.assertEqual(conflict["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": [8, 16]},
                          "b": {"dtype": "float32", "shape": [8, 112]}})
        self.assertEqual(conflict["shapes"], {})
        code, conflict_applied = self.apply_from(
            "embedded-conflict", conflict_payload, self.as_apply(conflict_argv))
        self.assertEqual(code, 1, conflict_applied)
        self.assertFalse(conflict_applied["ok"])
        self.assertEqual(conflict_applied["errors"][0]["code"], "shape")
        self.assertNotIn("saved", conflict_applied)
        self.assertEqual(self.target.read_bytes(), model_before)
        self.assertEqual(index_path.read_bytes(), index_before)

        unknown_argv = ["embedded", "preview", "--model", str(self.target),
                        "--library", str(self.library), "--path", "",
                        "--name", "one", "--instance-id", one_id,
                        "--embedded-values",
                        json.dumps({"Q": {"dtype": "float32"}})]
        code, unknown_payload = self.run_cli(*unknown_argv)
        self.assertEqual(code, 1, unknown_payload)
        unknown = unknown_payload["preview"]
        self.assertFalse(unknown["canApply"])
        self.assertEqual(unknown["errors"][0]["code"], "embedded-unknown")
        self.assertEqual(unknown["errors"][0]["path"], "embeddedValues.Q")
        self.assertEqual(self.target.read_bytes(), model_before)
        self.assertEqual(index_path.read_bytes(), index_before)

        # null restores the library version defaults for the named keys only.
        reset_values = {"W": None, "b": None}
        reset_argv = ["embedded", "preview", "--model", str(self.target),
                      "--library", str(self.library), "--path", "",
                      "--name", "one", "--instance-id", one_id,
                      "--embedded-values", json.dumps(reset_values)]
        code, reset_payload = self.run_cli(*reset_argv)
        self.assertEqual(code, 0, reset_payload)
        reset_preview = reset_payload["preview"]
        self.assertTrue(reset_preview["canApply"], reset_preview["errors"])
        self.assertEqual(reset_preview["embeddedVariables"],
                         {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertEqual(reset_preview["shapes"],
                         {"X": [8, 64], "one_y": [8, 96], "two_y": [8, 80]})
        # Inline --token (the raw token object) is equivalent to --token-file.
        code, reset_applied = self.run_cli(
            *self.as_apply(reset_argv),
            "--token", json.dumps(reset_payload["preview"]["token"]),
            "--stopped")
        self.assertEqual(code, 0, reset_applied)
        self.assertTrue(reset_applied["applied"]["modelChanged"])
        inspected = self.inspect(self.target)
        self.assertEqual(inspected["shapes"],
                         {"X": [8, 64], "one_y": [8, 96], "two_y": [8, 80]})
        bindings = {item["name"]: item for item in inspected["bindings"]}
        self.assertEqual(bindings["one"]["embeddedVariables"],
                         {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertEqual(bindings["two"]["embeddedVariables"], two_values)

        # Two valid previews: applying the second makes the first token stale
        # (exit 3) and it must not write either file.
        stale_values = {"W": {"dtype": "float32", "shape": [8, 56]},
                        "b": {"dtype": "float32", "shape": [8, 120]}}
        fresh_values = {"W": {"dtype": "float32", "shape": [8, 40]},
                        "b": {"dtype": "float32", "shape": [8, 104]}}
        stale_argv = ["embedded", "preview", "--model", str(self.target),
                      "--library", str(self.library), "--path", "",
                      "--name", "one", "--instance-id", one_id,
                      "--embedded-values", json.dumps(stale_values)]
        fresh_argv = ["embedded", "preview", "--model", str(self.target),
                      "--library", str(self.library), "--path", "",
                      "--name", "one", "--instance-id", one_id,
                      "--embedded-values", json.dumps(fresh_values)]
        code, stale_payload = self.run_cli(*stale_argv)
        self.assertEqual(code, 0, stale_payload)
        code, fresh_payload = self.run_cli(*fresh_argv)
        self.assertEqual(code, 0, fresh_payload)
        self.assertTrue(stale_payload["preview"]["canApply"])
        self.assertTrue(fresh_payload["preview"]["canApply"])
        code, fresh_applied = self.apply_from("embedded-fresh", fresh_payload,
                                              self.as_apply(fresh_argv))
        self.assertEqual(code, 0, fresh_applied)
        after_model = self.target.read_bytes()
        after_index = index_path.read_bytes()
        code, stale_applied = self.apply_from("embedded-stale", stale_payload,
                                              self.as_apply(stale_argv))
        self.assertEqual(code, 3, stale_applied)
        self.assertFalse(stale_applied["ok"])
        self.assertEqual(stale_applied["errors"][0]["code"], "stale-preview")
        self.assertEqual(stale_applied["errors"][0]["path"], "expected")
        self.assertNotIn("saved", stale_applied)
        self.assertEqual(self.target.read_bytes(), after_model)
        self.assertEqual(index_path.read_bytes(), after_index)
        self.assertEqual(
            self.inspect(self.target)["shapes"],
            {"X": [8, 64], "one_y": [8, 104], "two_y": [8, 80]})

        # A consumed token replayed, the same token with a different embedded
        # body, and the same token with a swapped instanceId are all stale.
        code, replay = self.apply_from("embedded-fresh", fresh_payload,
                                       self.as_apply(fresh_argv))
        self.assertEqual(code, 3, replay)
        self.assertEqual(replay["errors"][0]["code"], "stale-preview")
        tampered_argv = self.as_apply(fresh_argv)
        tampered_argv[tampered_argv.index("--embedded-values") + 1] = json.dumps(
            stale_values)
        code, tampered = self.apply_from("embedded-fresh", fresh_payload,
                                         tampered_argv)
        self.assertEqual(code, 3, tampered)
        self.assertEqual(tampered["errors"][0]["code"], "stale-preview")
        wrong_id_argv = self.as_apply(fresh_argv)
        wrong_id_argv[wrong_id_argv.index("--instance-id") + 1] = two_id
        code, wrong_id = self.apply_from("embedded-fresh", fresh_payload,
                                         wrong_id_argv)
        self.assertEqual(code, 3, wrong_id)
        self.assertEqual(wrong_id["errors"][0]["code"], "stale-preview")
        self.assertEqual(self.target.read_bytes(), after_model)
        self.assertEqual(index_path.read_bytes(), after_index)

        reopened = AppState(self.target, library_dir=self.library)
        self.assertIsNone(reopened.index_warning)
        self.assertEqual({name: list(shape)
                          for name, shape in reopened.shapes.items()},
                         {"X": [8, 64], "one_y": [8, 104], "two_y": [8, 80]})
        final = self.inspect(self.target)
        self.assertEqual({binding["name"]: binding["embeddedVariables"]
                          for binding in final["bindings"]},
                         {"one": fresh_values, "two": two_values})

    # --- ordinary models and legacy library shape --------------------------

    def test_plain_publish_and_insert_keep_legacy_library_shape(self):
        source_before = self.source.read_bytes()
        inspected = self.inspect(self.target)
        self.assertEqual(inspected["shapes"], {"X": [8, 64]})
        self.assertEqual(inspected["bindings"], [])
        self.assertEqual(inspected["warnings"], [])
        self.assertEqual(inspected["library"]["modules"], [])

        preview_argv = ["publish", "preview", "--model", str(self.source),
                        "--library", str(self.library), "--path", "",
                        "--name", "block", "--module-name", "PlainBlock"]
        code, preview_payload = self.run_cli(*preview_argv)
        self.assertEqual(code, 0, preview_payload)
        preview = preview_payload["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertEqual(preview["embeddedVariables"], {})
        self.assertEqual({item["key"] for item in preview["candidates"]},
                         {"X", "W", "b", "Y"})
        self.assertEqual({port["name"] for port in preview["ports"]["inputs"]},
                         {"X", "W", "b"})
        self.assertEqual([port["name"] for port in preview["ports"]["outputs"]],
                         ["Y"])
        self.assertNotIn("embedded", json.dumps(preview["candidates"]))

        code, applied = self.apply_from("plain-publish", preview_payload,
                                        self.as_apply(preview_argv))
        self.assertEqual(code, 0, applied)
        self.assertTrue(applied["created"])
        module_id = applied["module"]["moduleId"]
        stored = applied["library"]["modules"][0]["versions"][0]
        self.assertNotIn("embeddedVariables", stored)
        self.assertNotIn(
            "embeddedVariables",
            applied["library"]["modules"][0]["versionMeta"][0])

        code, listed = self.run_cli("list", "--library", str(self.library))
        self.assertEqual(code, 0, listed)
        module = listed["modules"][0]
        listed_version = module["versions"][0]
        self.assertNotIn("embeddedVariables", listed_version)
        self.assertNotIn("embeddedVariables", module["versionMeta"][0])
        self.assertEqual(listed_version["interface"], preview["ports"])

        code, shown = self.run_cli("show", "--library", str(self.library),
                                   "--module-id", module_id)
        self.assertEqual(code, 0, shown)
        record = shown["version"]
        self.assertNotIn("embeddedVariables", record)
        self.assertEqual(record["snapshot"]["version"], 2)
        self.assertNotIn('"embedded"', json.dumps(record["snapshot"]))
        self.assertEqual(set(record["snapshot"]["modules"]["body"]["variables"]),
                         {"C"})
        self.assertEqual(self.source.read_bytes(), source_before)

        # The plain version still inserts with ordinary external bindings.
        plain_target = self.root / "plain-target.json"
        plain_target.write_text(json.dumps(_plain_target_doc()), encoding="utf-8")
        bindings = self.bindings_for(record["interface"], "plain_y")
        insert_argv = ["insert", "preview", "--model", str(plain_target),
                       "--library", str(self.library), "--path", "",
                       "--name", "plain", "--module-id", module_id,
                       "--version", "1", "--bindings", json.dumps(bindings)]
        code, insert_payload = self.run_cli(*insert_argv)
        self.assertEqual(code, 0, insert_payload)
        insert_preview = insert_payload["preview"]
        self.assertTrue(insert_preview["canApply"], insert_preview["errors"])
        self.assertEqual(insert_preview["embeddedVariables"], {})
        self.assertEqual(insert_preview["shapes"],
                         {"X": [8, 64], "W": [8, 32], "b": [8, 96],
                          "plain_y": [8, 96]})
        self.assertEqual({port["name"] for port in insert_preview["ports"]},
                         {"X", "W", "b", "Y"})
        self.assertNotIn("embedded", json.dumps(insert_preview["ports"]))
        code, inserted = self.apply_from("plain-insert", insert_payload,
                                         self.as_apply(insert_argv))
        self.assertEqual(code, 0, inserted)
        self.assertEqual(inserted["saved"],
                         {"model": True, "bindings": True, "errors": []})
        self.assertEqual(inserted["applied"]["embeddedVariables"], {})

        inspected = self.inspect(plain_target)
        self.assertEqual(inspected["shapes"],
                         {"X": [8, 64], "W": [8, 32], "b": [8, 96],
                          "plain_y": [8, 96]})
        self.assertEqual(inspected["bindings"][0]["embeddedVariables"], {})
        doc = json.loads(plain_target.read_text(encoding="utf-8"))
        self.assertEqual(doc["version"], 2)
        self.assertNotIn('"embedded"', json.dumps(doc))
        self.assertEqual(self.source.read_bytes(), source_before)
        self.assert_env_untouched()

    # --- dotted scope path --------------------------------------------------

    def test_nested_scope_path_roundtrips_publish_insert_and_embedded_edit(self):
        source = self.root / "nested-source.json"
        target = self.root / "nested-target.json"
        source.write_text(json.dumps(_nested_source_doc()), encoding="utf-8")
        target.write_text(json.dumps(_nested_target_doc()), encoding="utf-8")
        source_before = source.read_bytes()

        before = self.inspect(source)
        self.assertEqual(before["shapes"]["Y"], [8, 96])
        self.assertEqual(before["scope_shapes"]["outer/block"]["C"], [8, 96])

        preview, applied = self.publish_embedded(
            source=source, path="outer", module_name="NestedBlock")
        module_id = preview["target"]["moduleId"]
        self.assertEqual(applied["module"]["moduleId"], module_id)
        self.assertEqual([item["key"] for item in preview["candidates"]],
                         ["X", "Y"])
        self.assertEqual(preview["embeddedVariables"],
                         {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertEqual(source.read_bytes(), source_before)
        code, listed = self.run_cli("list", "--library", str(self.library))
        self.assertEqual(code, 0, listed)
        self.assertEqual(
            listed["modules"][0]["versions"][0]["embeddedVariables"],
            {"W": W_DEFAULT, "b": B_DEFAULT})
        interface = self.show_interface(module_id)
        self.assertEqual([port["name"] for port in interface["inputs"]], ["X"])

        one_values = {"W": {"dtype": "float32", "shape": [8, 64]},
                      "b": {"dtype": "float32", "shape": [8, 128]}}
        insert_preview, insert_applied = self.insert_instance(
            target=target, path="outer", name="one", module_id=module_id,
            interface=interface, values=one_values, values_file=True)
        names = insert_preview["embeddedNames"]
        self.assertEqual(insert_preview["shapes"],
                         {"X": [8, 64], "one_y": [8, 128]})
        self.assertEqual(
            insert_preview["scope_shapes"]["outer/one"][names["W"]], [8, 64])
        self.assertEqual(
            insert_preview["scope_shapes"]["outer/one"][names["b"]], [8, 128])
        instance_id = insert_applied["applied"]["instanceId"]
        self.assertEqual(insert_applied["applied"]["path"], ["outer"])

        inspected = self.inspect(target)
        self.assertEqual(inspected["shapes"],
                         {"X": [8, 64], "one_y": [8, 128]})
        self.assertEqual(
            inspected["scope_shapes"]["outer/one"][names["W"]], [8, 64])
        self.assertEqual(len(inspected["bindings"]), 1)
        binding = inspected["bindings"][0]
        self.assertEqual(binding["path"], ["outer"])
        self.assertEqual(binding["name"], "one")
        self.assertEqual(binding["instanceId"], instance_id)
        self.assertEqual(binding["embeddedVariables"], one_values)

        edit_values = {"W": {"dtype": "float32", "shape": [8, 48]},
                       "b": {"dtype": "float32", "shape": [8, 112]}}
        edit_argv = ["embedded", "preview", "--model", str(target),
                     "--library", str(self.library), "--path", "outer",
                     "--name", "one", "--instance-id", instance_id,
                     "--embedded-values", json.dumps(edit_values)]
        code, edit_payload = self.run_cli(*edit_argv)
        self.assertEqual(code, 0, edit_payload)
        edit_preview = edit_payload["preview"]
        self.assertTrue(edit_preview["canApply"], edit_preview["errors"])
        self.assertEqual(edit_preview["shapes"],
                         {"X": [8, 64], "one_y": [8, 112]})
        # The JSON-array path form must produce the same request body as dotted.
        apply_argv = self.as_apply(edit_argv)
        apply_argv[apply_argv.index("--path") + 1] = json.dumps(["outer"])
        code, edit_applied = self.apply_from("nested-embedded", edit_payload,
                                             apply_argv)
        self.assertEqual(code, 0, edit_applied)
        self.assertEqual(edit_applied["applied"]["path"], ["outer"])
        self.assertEqual(edit_applied["applied"]["embeddedVariables"], edit_values)
        self.assertEqual(edit_applied["saved"],
                         {"model": True, "bindings": True, "errors": []})

        inspected = self.inspect(target)
        self.assertEqual(inspected["shapes"],
                         {"X": [8, 64], "one_y": [8, 112]})
        self.assertEqual(inspected["bindings"][0]["embeddedVariables"], edit_values)
        doc = json.loads(target.read_text(encoding="utf-8"))
        nested = doc["modules"]["outer"]["modules"]["one"]
        self.assertEqual(nested["variables"][names["W"]]["shape"], [8, 48])
        self.assertEqual(nested["variables"][names["b"]]["shape"], [8, 112])
        self.assertEqual(nested["variables"][names["W"]]["embedded"], "W")
        self.assertNotIn("W", doc["variables"])
        self.assertEqual(source.read_bytes(), source_before)

    # --- upgrade keeps real overrides and adopts new defaults --------------

    def test_upgrade_preserves_real_overrides_and_adopts_new_defaults(self):
        preview1, done1 = self.publish_embedded()
        module_id = done1["module"]["moduleId"]
        interface = self.show_interface(module_id, version=1)
        port_map = {port["name"]: port["portId"]
                    for port in interface["inputs"] + interface["outputs"]}
        self.assertEqual(set(port_map), {"X", "Y"})

        kept_values = {"W": {"dtype": "float32", "shape": [8, 64]},
                       "b": {"dtype": "float32", "shape": [8, 128]}}
        kept_preview, kept_applied = self.insert_instance(
            name="kept", module_id=module_id, interface=interface,
            values=kept_values)
        kept_names = kept_preview["embeddedNames"]
        plain_preview, plain_applied = self.insert_instance(
            name="plain", module_id=module_id, interface=interface)
        plain_names = plain_preview["embeddedNames"]
        self.assertEqual(plain_preview["embeddedVariables"],
                         {"W": W_DEFAULT, "b": B_DEFAULT})
        self.assertNotEqual(kept_applied["applied"]["instanceId"],
                            plain_applied["applied"]["instanceId"])

        new_defaults = {"W": {"dtype": "float32", "shape": [8, 16]},
                        "b": {"dtype": "float32", "shape": [8, 80]}}
        self.source.write_text(
            json.dumps(_source_doc(w_shape=(8, 16), b_shape=(8, 80))),
            encoding="utf-8")
        preview2, done2 = self.publish_embedded(
            module_id=module_id, port_map=port_map, token_name="publish-v2")
        self.assertEqual(preview2["nextVersion"], 2)
        self.assertEqual(preview2["embeddedVariables"], new_defaults)
        self.assertEqual(done2["version"]["version"], 2)
        before_upgrade = self.inspect(self.target)
        self.assertEqual({binding["name"]: binding["version"]
                          for binding in before_upgrade["bindings"]},
                         {"kept": 1, "plain": 1})

        for name, expected_values, expected_status in (
                ("kept", kept_values, "override-kept"),
                ("plain", new_defaults, "default-changed")):
            with self.subTest(instance=name):
                argv = ["upgrade", "preview", "--model", str(self.target),
                        "--library", str(self.library), "--path", "",
                        "--name", name, "--version", "2"]
                code, payload = self.run_cli(*argv)
                self.assertEqual(code, 0, payload)
                up = payload["preview"]
                self.assertTrue(up["canApply"], up["errors"])
                self.assertEqual(up["embeddedVariables"], expected_values)
                changes = {item["key"]: item for item in up["embeddedChanges"]}
                self.assertEqual(set(changes), {"W", "b"})
                self.assertEqual({item["status"] for item in changes.values()},
                                 {expected_status})
                expected_y = [8, 128] if name == "kept" else [8, 80]
                self.assertEqual(up["shapes"][f"{name}_y"], expected_y)
                code, up_applied = self.apply_from(
                    f"upgrade-{name}", payload, self.as_apply(argv))
                self.assertEqual(code, 0, up_applied)
                self.assertEqual(up_applied["applied"]["kind"], "upgrade")
                self.assertEqual(up_applied["applied"]["toVersion"], 2)
                self.assertEqual(up_applied["applied"]["embeddedVariables"],
                                 expected_values)
                changed = name != "kept"
                self.assertEqual(up_applied["saved"],
                                 {"model": changed, "bindings": True,
                                  "errors": []})
                self.assertEqual(up_applied["applied"]["modelChanged"], changed)

        inspected = self.inspect(self.target)
        self.assertEqual(inspected["shapes"],
                         {"X": [8, 64], "kept_y": [8, 128],
                          "plain_y": [8, 80]})
        bindings = {item["name"]: item for item in inspected["bindings"]}
        self.assertEqual({name: item["version"] for name, item in bindings.items()},
                         {"kept": 2, "plain": 2})
        self.assertEqual(bindings["kept"]["embeddedVariables"], kept_values)
        self.assertEqual(bindings["plain"]["embeddedVariables"], new_defaults)
        doc = json.loads(self.target.read_text(encoding="utf-8"))
        kept_node = doc["modules"]["kept"]
        plain_node = doc["modules"]["plain"]
        self.assertEqual(kept_node["variables"][kept_names["W"]]["shape"],
                         [8, 64])
        self.assertEqual(kept_node["variables"][kept_names["b"]]["shape"],
                         [8, 128])
        self.assertEqual(plain_node["variables"][plain_names["W"]]["shape"],
                         [8, 16])
        self.assertEqual(plain_node["variables"][plain_names["b"]]["shape"],
                         [8, 80])

        reopened = AppState(self.target, library_dir=self.library)
        self.assertIsNone(reopened.index_warning)
        self.assertEqual({binding["name"]: binding["version"]
                          for binding in reopened.bindings},
                         {"kept": 2, "plain": 2})
        self.assertEqual({name: list(shape)
                          for name, shape in reopened.shapes.items()},
                         {"X": [8, 64], "kept_y": [8, 128],
                          "plain_y": [8, 80]})


if __name__ == "__main__":
    unittest.main(verbosity=2)
