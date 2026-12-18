"""Targeted contract tests for the service-free library CLI (task-217).

Everything runs against temporary, explicitly supplied files; no server, no GUI,
no browser, no user library or example model is read.  Real service integration
tests live at the bottom and are exercised once the embedded-variable backend is
present; the CLI contract tests above them mock only the service calls.
"""

from __future__ import annotations

import contextlib
import copy
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
for _p in (str(ROOT), str(SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from desktop import launcher  # noqa: E402
from vari_ai import subgraph_index as sidx  # noqa: E402
from vari_ai import subgraph_ports as sp  # noqa: E402
from vari_ai.app import subgraph_service  # noqa: E402
from vari_ai.app.server import AppState  # noqa: E402

MOD = "mod_" + "1" * 12
INST = "inst_" + "1" * 12
TOKEN_FILE_TOKEN = {"kind": "insert", "requestDigest": "req", "baseModelDigest": "m",
                    "baseBindingsDigest": "b"}

BASE_MODEL = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B"]},
        "y": {"dtype": "float32", "shape": ["B"]},
    },
    "modules": {"m": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}},
}


def _library_payload():
    """A library payload shaped like subgraph_service.library_payload()."""
    version = {
        "version": 1,
        "definitionDigest": "a" * 64,
        "semanticDigest": "b" * 64,
        "snapshot": {"version": 2, "variables": {}, "modules": {"body": {"variables": {}, "modules": {}}}},
        "interface": {
            "inputs": [{"portId": "pin_x", "name": "x", "dtype": "float32", "shape": ["B"]}],
            "outputs": [{"portId": "pout_y", "name": "y", "dtype": "float32", "shape": ["B"]}],
        },
        "dependencies": [],
        "ops": [],
        "embeddedVariables": {"W": {"dtype": "float32", "shape": ["B"]}},
    }
    return {
        "ok": True,
        "available": True,
        "warning": None,
        "modules": [
            {
                "moduleId": MOD,
                "name": "Block",
                "category": "cat",
                "paramDefs": {},
                "description": "demo",
                "versions": [version],
                "versionMeta": [
                    {"version": 1, "paramDefs": {}, "description": "demo",
                     "embeddedVariables": {"W": {"dtype": "float32", "shape": ["B"]}}}
                ],
            }
        ],
    }


class CliTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-library-cli-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.model = self.root / "model.json"
        self.model.write_text(json.dumps(BASE_MODEL, ensure_ascii=False), encoding="utf-8")
        self.lib = self.root / "library"
        self.lib.mkdir()
        self.local = self.root / "localappdata"
        self.env_dir = self.root / "envlibrary"
        old = {k: os.environ.get(k) for k in ("LOCALAPPDATA", "VARI_AI_LIBRARY_DIR")}
        self.addCleanup(self._restore_env, old)
        os.environ["LOCALAPPDATA"] = str(self.local)
        os.environ["VARI_AI_LIBRARY_DIR"] = str(self.env_dir)
        from desktop import library_cli
        self.cli = library_cli

    def _restore_env(self, old):
        for key, value in old.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = self.cli.run_library(list(argv))
        text = out.getvalue()
        payload = None
        if text.strip():
            try:
                payload = json.loads(text)
            except ValueError:
                self.fail(f"stdout is not a single JSON document: {text!r} stderr={err.getvalue()!r}")
        self.assertNotIn("Traceback", text + err.getvalue())
        return code, payload, text, err.getvalue()

    # shared argument builders -- every option is explicit
    def publish_args(self, action, *extra):
        return ["publish", action, "--model", str(self.model), "--library", str(self.lib),
                "--name", "block", "--module-name", "Block", *extra]

    def insert_args(self, action, *extra):
        return ["insert", action, "--model", str(self.model), "--library", str(self.lib),
                "--name", "inst", "--module-id", MOD, *extra]

    def embedded_args(self, action, *extra):
        return ["embedded", action, "--model", str(self.model), "--library", str(self.lib),
                "--name", "inst", "--instance-id", INST, *extra]

    def upgrade_args(self, action, *extra):
        return ["upgrade", action, "--model", str(self.model), "--library", str(self.lib),
                "--name", "inst", *extra]

    def as_apply(self, argv):
        """Switch a preview argv to apply with the same body options."""
        switched = list(argv)
        switched[1] = "apply"
        return switched

    def write_preview(self, payload, name="preview.json"):
        path = self.root / name
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return path

    def subprocess_env(self):
        env = dict(os.environ)
        parts = [str(ROOT), str(SRC)]
        if env.get("PYTHONPATH"):
            parts.append(env["PYTHONPATH"])
        env["PYTHONPATH"] = os.pathsep.join(parts)
        env["LOCALAPPDATA"] = str(self.local)
        env["VARI_AI_LIBRARY_DIR"] = str(self.env_dir)
        env["PYTHONIOENCODING"] = "utf-8"
        return env

    def run_process(self, *argv):
        """Run the real launcher in a fresh Python process, stdout piped."""
        proc = subprocess.run(
            [sys.executable, "-B", str(ROOT / "desktop" / "launcher.py"), "library", *argv],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=self.subprocess_env(), cwd=str(self.root), timeout=120,
        )
        payload = None
        if proc.stdout.strip():
            try:
                payload = json.loads(proc.stdout)
            except ValueError:
                payload = None
        return proc.returncode, payload, proc.stdout, proc.stderr


class CliSurfaceTests(CliTestBase):
    def test_launcher_dispatches_library_without_touching_gui(self):
        with mock.patch.object(subgraph_service, "library_payload", return_value=_library_payload()), \
                mock.patch.object(launcher, "run_gui_action", side_effect=AssertionError("GUI must not launch")):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = launcher.main(["library", "list", "--library", str(self.lib)])
        self.assertEqual(code, 0, out.getvalue())
        payload = json.loads(out.getvalue())
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["modules"][0]["moduleId"], MOD)

    def test_missing_command_is_usage_error_json_exit_2(self):
        code, payload, text, _ = self.run_cli()
        self.assertEqual(code, 2)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errors"][0]["code"], "usage")

    def test_explicit_library_is_required_and_env_is_not_guessed(self):
        # VARI_AI_LIBRARY_DIR is set in setUp; the CLI must still refuse to guess.
        code, payload, _, _ = self.run_cli("list")
        self.assertEqual(code, 2)
        self.assertFalse(payload["ok"])
        self.assertIn("--library", payload["errors"][0]["message"])

    def test_list_requires_existing_model_for_model_commands(self):
        missing = self.root / "missing.json"
        code, payload, _, _ = self.run_cli("insert", "preview", "--model", str(missing),
                                           "--library", str(self.lib), "--name", "inst",
                                           "--module-id", MOD)
        self.assertEqual(code, 2)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errors"][0]["code"], "model-not-found")
        self.assertFalse(missing.exists())

    def test_stdout_fallback_when_windowed_build_has_no_stdout(self):
        captured = []
        with mock.patch.object(subgraph_service, "library_payload", return_value=_library_payload()), \
                mock.patch.object(sys, "stdout", None), \
                mock.patch.object(self.cli.os, "write", side_effect=lambda fd, data: captured.append((fd, data)) or len(data)):
            code = self.cli.run_library(["list", "--library", str(self.lib)])
        self.assertEqual(code, 0)
        self.assertEqual(captured[0][0], 1)
        payload = json.loads(captured[0][1].decode("utf-8"))
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["modules"][0]["moduleId"], MOD)


class ReadCommandTests(CliTestBase):
    def test_list_strips_snapshots_but_keeps_versions_embedded_and_meta(self):
        with mock.patch.object(subgraph_service, "library_payload", return_value=_library_payload()):
            code, payload, _, _ = self.run_cli("list", "--library", str(self.lib))
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        module = payload["modules"][0]
        version = module["versions"][0]
        self.assertNotIn("snapshot", version)
        self.assertEqual(version["embeddedVariables"], {"W": {"dtype": "float32", "shape": ["B"]}})
        self.assertEqual(module["versionMeta"][0]["embeddedVariables"], version["embeddedVariables"])
        self.assertEqual(version["interface"]["inputs"][0]["portId"], "pin_x")

    def test_list_unavailable_library_is_ok_false_exit_1(self):
        warning = sp.issue("library.json", "library-unavailable", "图库损坏")
        unavailable = {"ok": True, "available": False, "warning": warning, "modules": []}
        with mock.patch.object(subgraph_service, "library_payload", return_value=unavailable):
            code, payload, _, _ = self.run_cli("list", "--library", str(self.lib))
        self.assertEqual(code, 1)
        self.assertFalse(payload["ok"])
        self.assertFalse(payload["available"])
        self.assertEqual(payload["errors"][0]["code"], "library-unavailable")

    def test_show_returns_selected_version_with_port_ids_and_snapshot(self):
        with mock.patch.object(subgraph_service, "library_payload", return_value=_library_payload()):
            code, payload, _, _ = self.run_cli("show", "--library", str(self.lib),
                                               "--module-id", MOD, "--version", "1")
        self.assertEqual(code, 0)
        self.assertEqual(payload["module"]["moduleId"], MOD)
        version = payload["version"]
        self.assertEqual(version["version"], 1)
        self.assertEqual(version["interface"]["inputs"][0]["portId"], "pin_x")
        self.assertIn("snapshot", version)
        self.assertEqual(version["embeddedVariables"], {"W": {"dtype": "float32", "shape": ["B"]}})

    def test_show_unknown_module_and_version_are_located_errors(self):
        with mock.patch.object(subgraph_service, "library_payload", return_value=_library_payload()):
            code, payload, _, _ = self.run_cli("show", "--library", str(self.lib),
                                               "--module-id", "mod_" + "9" * 12)
            self.assertEqual(code, 1)
            self.assertEqual(payload["errors"][0]["code"], "module-not-found")
            code, payload, _, _ = self.run_cli("show", "--library", str(self.lib),
                                               "--module-id", MOD, "--version", "7")
            self.assertEqual(code, 1)
            self.assertEqual(payload["errors"][0]["code"], "version-not-found")

    def test_show_merges_embedded_variables_from_version_meta_when_missing(self):
        fixture = _library_payload()
        del fixture["modules"][0]["versions"][0]["embeddedVariables"]
        with mock.patch.object(subgraph_service, "library_payload", return_value=fixture):
            code, payload, _, _ = self.run_cli("show", "--library", str(self.lib),
                                               "--module-id", MOD)
        self.assertEqual(code, 0)
        self.assertEqual(payload["version"]["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": ["B"]}})
        self.assertEqual(payload["module"]["versions"][0]["embeddedVariables"],
                         {"W": {"dtype": "float32", "shape": ["B"]}})

    def test_inspect_is_read_only_and_reports_shapes_bindings_and_index_warning(self):
        index = sidx.index_path(self.model)
        index.write_text("{ not a valid index", encoding="utf-8")
        before = self.model.read_bytes()
        with mock.patch.object(subgraph_service, "library_payload", return_value=_library_payload()):
            code, payload, _, _ = self.run_cli("inspect", "--model", str(self.model),
                                               "--library", str(self.lib))
        self.assertEqual(code, 0)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["shapes"]["y"], ["B"])
        self.assertEqual(payload["bindings"], [])
        self.assertTrue(payload["warnings"])
        self.assertEqual(payload["library"]["modules"][0]["moduleId"], MOD)
        self.assertEqual(self.model.read_bytes(), before)


class ApplyAuthorizationTests(CliTestBase):
    def test_every_apply_requires_stopped_before_any_service_call(self):
        cases = [
            ("publish", self.publish_args("apply", "--token", json.dumps(TOKEN_FILE_TOKEN))),
            ("insert", self.insert_args("apply", "--token", json.dumps(TOKEN_FILE_TOKEN))),
            ("embedded", self.embedded_args("apply", "--token", json.dumps(TOKEN_FILE_TOKEN))),
            ("upgrade", self.upgrade_args("apply", "--token", json.dumps(TOKEN_FILE_TOKEN))),
        ]
        for name, argv in cases:
            with self.subTest(command=name):
                before = self.model.read_bytes()
                with mock.patch.object(subgraph_service, name,
                                       side_effect=AssertionError("service must not run"), create=True):
                    code, payload, _, _ = self.run_cli(*argv)
                self.assertEqual(code, 2, payload)
                self.assertFalse(payload["ok"])
                self.assertEqual(payload["errors"][0]["code"], "stopped-required")
                self.assertEqual(payload["errors"][0]["path"], "--stopped")
                self.assertIn("--stopped", payload["errors"][0]["message"])
                self.assertEqual(self.model.read_bytes(), before)

    def test_every_apply_requires_a_token_when_stopped(self):
        cases = [
            ("publish", self.publish_args("apply", "--stopped")),
            ("insert", self.insert_args("apply", "--stopped")),
            ("embedded", self.embedded_args("apply", "--stopped")),
            ("upgrade", self.upgrade_args("apply", "--stopped")),
        ]
        for name, argv in cases:
            with self.subTest(command=name):
                with mock.patch.object(subgraph_service, name,
                                       side_effect=AssertionError("service must not run"), create=True):
                    code, payload, _, _ = self.run_cli(*argv)
                self.assertEqual(code, 2, payload)
                self.assertEqual(payload["errors"][0]["code"], "token-required")

    def test_bad_token_file_is_usage_error_exit_2(self):
        bad = self.root / "bad-token.json"
        bad.write_text("not json", encoding="utf-8")
        code, payload, _, _ = self.run_cli(*self.insert_args("apply", "--token-file", str(bad),
                                                             "--stopped"))
        self.assertEqual(code, 2)
        self.assertEqual(payload["errors"][0]["code"], "json-invalid")
        self.assertEqual(payload["errors"][0]["path"], "--token-file")

    def test_stale_preview_conflict_is_exit_3_with_errors_preserved(self):
        def stale(state, body):
            sp.fail(sp.issue("expected", "stale-preview", "模型已在预览后改变，请重新预览"))
        with mock.patch.object(subgraph_service, "insert", side_effect=stale):
            code, payload, _, _ = self.run_cli(*self.insert_args(
                "apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped"))
        self.assertEqual(code, 3)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errors"][0]["code"], "stale-preview")
        self.assertEqual(payload["errors"][0]["path"], "expected")

    def test_other_conflict_codes_are_exit_3(self):
        for code_name in ("publish-conflict", "module-exists", "definition-mismatch",
                          "upgrade-target", "locked-ancestor", "bound-instance",
                          "binding-locked", "stale-binding", "source-missing"):
            with self.subTest(code=code_name):
                def fail(state, body, _c=code_name):
                    sp.fail(sp.issue("x", _c, "conflict"))
                with mock.patch.object(subgraph_service, "insert", side_effect=fail):
                    code, payload, _, _ = self.run_cli(*self.insert_args(
                        "apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped"))
                self.assertEqual(code, 3, payload)
                self.assertEqual(payload["errors"][0]["code"], code_name)

    def test_validation_issue_is_exit_1(self):
        def invalid(state, body):
            sp.fail(sp.issue("bindings.pin_x", "binding-missing", "缺少绑定"))
        with mock.patch.object(subgraph_service, "insert", side_effect=invalid):
            code, payload, _, _ = self.run_cli(*self.insert_args(
                "apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped"))
        self.assertEqual(code, 1)
        self.assertEqual(payload["errors"][0]["code"], "binding-missing")

    def test_index_warning_refuses_every_mutating_preview_and_apply(self):
        index = sidx.index_path(self.model)
        index.write_text("{ not a valid index", encoding="utf-8")
        before = self.model.read_bytes()
        previews = [
            ("publish", "publish_preview", self.publish_args("preview")),
            ("insert", "insert_preview", self.insert_args("preview")),
            ("embedded", "embedded_preview", self.embedded_args("preview")),
            ("upgrade", "upgrade_preview", self.upgrade_args("preview")),
        ]
        for name, fn, argv in previews:
            with self.subTest(command=name, action="preview"):
                with mock.patch.object(subgraph_service, fn,
                                       side_effect=AssertionError("service must not run"), create=True):
                    code, payload, _, _ = self.run_cli(*argv)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["ok"])
                self.assertEqual(payload["errors"][0]["code"], "index-warning")
        applies = [
            ("publish", self.publish_args("apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped")),
            ("insert", self.insert_args("apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped")),
            ("embedded", self.embedded_args("apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped")),
            ("upgrade", self.upgrade_args("apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped")),
        ]
        for name, argv in applies:
            with self.subTest(command=name, action="apply"):
                with mock.patch.object(subgraph_service, name,
                                       side_effect=AssertionError("service must not run"), create=True):
                    code, payload, _, _ = self.run_cli(*argv)
                self.assertEqual(code, 1, payload)
                self.assertEqual(payload["errors"][0]["code"], "index-warning")
        self.assertEqual(self.model.read_bytes(), before)
        self.assertEqual(index.read_text(encoding="utf-8"), "{ not a valid index")


class ModelWriteFlowTests(CliTestBase):
    def test_insert_preview_apply_roundtrip_reuses_body_in_another_token_file(self):
        seen = {}
        token = {"kind": "insert", "requestDigest": "r", "baseModelDigest": "m",
                 "baseBindingsDigest": "b", "definitionDigest": "d"}

        def fake_preview(state, body):
            seen["preview_body"] = copy.deepcopy(body)
            return {"ok": True, "preview": {"canApply": True, "errors": [], "token": token,
                                            "name": body["name"], "shapes": {"y": ["B"]},
                                            "embeddedVariables": {"b": {"dtype": "float32"}}}}

        def fake_apply(state, body):
            seen["apply_body"] = copy.deepcopy(body)
            return {"ok": True, "shapes": {"y": ["B"]}, "applied": {"kind": "insert"},
                    "errors": []}

        bindings = self.root / "bindings.json"
        bindings.write_text(json.dumps({"pin_x": {"name": "x"}}), encoding="utf-8")
        values = self.root / "values.json"
        values.write_text(json.dumps({"b": None, "W": {"dtype": "float32", "shape": ["B"]}}),
                          encoding="utf-8")
        args = self.insert_args("preview", "--path", "", "--version", "1",
                                "--bindings", "@" + str(bindings), "--params", "{\"k\": 2}",
                                "--description", "实例说明", "--embedded-values", "@" + str(values))
        with mock.patch.object(subgraph_service, "insert_preview", side_effect=fake_preview), \
                mock.patch.object(AppState, "save", return_value={"model": True, "bindings": True, "errors": []}) as save:
            code, payload, text, _ = self.run_cli(*args)
            self.assertEqual(code, 0, payload)
            self.assertTrue(payload["preview"]["canApply"])
            self.assertEqual(payload["preview"]["shapes"], {"y": ["B"]})
            preview_file = self.write_preview(payload)
            with mock.patch.object(subgraph_service, "insert", side_effect=fake_apply):
                code2, payload2, _, _ = self.run_cli(*self.as_apply(args), "--token-file", str(preview_file),
                                                     "--stopped")
            self.assertEqual(code2, 0, payload2)
            self.assertTrue(payload2["ok"])
            self.assertEqual(payload2["saved"], {"model": True, "bindings": True, "errors": []})
            save.assert_called_once()
        expected_preview_body = {
            "path": [], "name": "inst", "moduleId": MOD, "version": 1,
            "bindings": {"pin_x": {"name": "x"}}, "params": {"k": 2},
            "description": "实例说明",
            "embeddedValues": {"b": None, "W": {"dtype": "float32", "shape": ["B"]}},
        }
        self.assertEqual(seen["preview_body"], expected_preview_body)
        self.assertEqual(seen["apply_body"], {**expected_preview_body, "expected": token})

    def test_publish_preview_apply_roundtrip_with_embedded_inputs(self):
        seen = {}
        token = {"kind": "publish", "requestDigest": "r", "baseModelDigest": "m",
                 "baseBindingsDigest": "b", "moduleId": MOD, "expectedLatest": 0}

        def fake_preview(state, body):
            seen["preview_body"] = copy.deepcopy(body)
            return {"ok": True, "preview": {"canApply": True, "errors": [], "token": token,
                                            "embeddedVariables": {"W": {"dtype": "float32"}}}}

        def fake_apply(state, body):
            seen["apply_body"] = copy.deepcopy(body)
            return {"ok": True, "created": True, "module": {"moduleId": MOD}, "errors": []}

        args = self.publish_args("preview", "--category", "cat", "--module-id", MOD,
                                 "--embedded-inputs", "W,b", "--port-map", "{\"x\": \"pin_x\"}",
                                 "--ports", "{\"inputs\": [{\"key\": \"x\", \"name\": \"X\"}]}")
        with mock.patch.object(subgraph_service, "publish_preview", side_effect=fake_preview), \
                mock.patch.object(AppState, "save", side_effect=AssertionError("publish never saves the model")):
            code, payload, _, _ = self.run_cli(*args)
        self.assertEqual(code, 0, payload)
        preview_file = self.write_preview(payload)
        with mock.patch.object(subgraph_service, "publish", side_effect=fake_apply), \
                mock.patch.object(AppState, "save", side_effect=AssertionError("publish never saves the model")):
            code2, payload2, _, _ = self.run_cli(*self.as_apply(args), "--token-file", str(preview_file), "--stopped")
        self.assertEqual(code2, 0, payload2)
        self.assertTrue(payload2["ok"])
        expected = {
            "path": [], "name": "block", "moduleName": "Block", "category": "cat",
            "target": {"moduleId": MOD}, "embeddedInputs": ["W", "b"],
            "portMap": {"x": "pin_x"},
            "ports": {"inputs": [{"key": "x", "name": "X"}]},
        }
        self.assertEqual(seen["preview_body"], expected)
        self.assertEqual(seen["apply_body"], {**expected, "expected": token})

    def test_publish_without_module_id_has_no_target_key(self):
        seen = {}

        def fake_preview(state, body):
            seen["body"] = copy.deepcopy(body)
            return {"ok": True, "preview": {"canApply": True, "errors": [], "token": {"kind": "publish"}}}

        with mock.patch.object(subgraph_service, "publish_preview", side_effect=fake_preview):
            code, payload, _, _ = self.run_cli(*self.publish_args("preview"))
        self.assertEqual(code, 0, payload)
        self.assertEqual(seen["body"], {"path": [], "name": "block", "moduleName": "Block"})

    def test_publish_embedded_inputs_accept_json_and_file_forms(self):
        seen = []

        def fake_preview(state, body):
            seen.append(body.get("embeddedInputs"))
            return {"ok": True, "preview": {"canApply": True, "errors": [], "token": {"kind": "publish"}}}

        inputs = self.root / "inputs.json"
        inputs.write_text(json.dumps(["W", "b"]), encoding="utf-8")
        with mock.patch.object(subgraph_service, "publish_preview", side_effect=fake_preview):
            self.run_cli(*self.publish_args("preview", "--embedded-inputs", "W,b"))
            self.run_cli(*self.publish_args("preview", "--embedded-inputs", "[\"W\", \"b\"]"))
            self.run_cli(*self.publish_args("preview", "--embedded-inputs", "@" + str(inputs)))
        self.assertEqual(seen, [["W", "b"], ["W", "b"], ["W", "b"]])

    def test_embedded_preview_apply_body_uses_instance_id_and_values(self):
        seen = {}
        token = {"kind": "embedded", "requestDigest": "r", "baseModelDigest": "m",
                 "baseBindingsDigest": "b"}
        values = {"W": {"dtype": "float32", "shape": ["B", 2]}, "b": None}

        def fake_preview(state, body):
            seen["preview_body"] = copy.deepcopy(body)
            return {"ok": True, "preview": {"canApply": True, "errors": [], "token": token,
                                            "embeddedVariables": {"W": {"dtype": "float32", "shape": ["B", 2]}},
                                            "shapes": {"y": ["B", 2]}}}

        def fake_apply(state, body):
            seen["apply_body"] = copy.deepcopy(body)
            return {"ok": True, "shapes": {"y": ["B", 2]}, "applied": {"kind": "embedded"}}

        args = self.embedded_args("preview", "--path", "outer", "--embedded-values", json.dumps(values))
        with mock.patch.object(subgraph_service, "embedded_preview", side_effect=fake_preview, create=True), \
                mock.patch.object(AppState, "save", return_value={"model": True, "bindings": True, "errors": []}) as save:
            code, payload, _, _ = self.run_cli(*args)
            self.assertEqual(code, 0, payload)
            preview_file = self.write_preview(payload)
            with mock.patch.object(subgraph_service, "embedded", side_effect=fake_apply, create=True):
                code2, payload2, _, _ = self.run_cli(*self.as_apply(args), "--token-file", str(preview_file), "--stopped")
            self.assertEqual(code2, 0, payload2)
            self.assertEqual(payload2["saved"]["model"], True)
            save.assert_called_once()
        expected = {"path": ["outer"], "name": "inst", "instanceId": INST, "embeddedValues": values}
        self.assertEqual(seen["preview_body"], expected)
        self.assertEqual(seen["apply_body"], {**expected, "expected": token})

    def test_embedded_preview_can_apply_false_is_exit_1(self):
        def fake_preview(state, body):
            return {"ok": True, "preview": {"canApply": False, "errors": [
                sp.issue("embeddedValues.W", "embedded-invalid", "dtype 不兼容")],
                "token": {"kind": "embedded"}, "embeddedVariables": {}, "shapes": {}}}
        with mock.patch.object(subgraph_service, "embedded_preview", side_effect=fake_preview, create=True):
            code, payload, _, _ = self.run_cli(*self.embedded_args(
                "preview", "--embedded-values", "{\"W\": {\"dtype\": \"float32\"}}"))
        self.assertEqual(code, 1)
        self.assertTrue(payload["ok"])
        self.assertFalse(payload["preview"]["canApply"])
        self.assertEqual(payload["preview"]["errors"][0]["code"], "embedded-invalid")

    def test_upgrade_preview_apply_body(self):
        seen = {}
        token = {"kind": "upgrade", "requestDigest": "r", "baseModelDigest": "m",
                 "baseBindingsDigest": "b"}

        def fake_preview(state, body):
            seen["preview_body"] = copy.deepcopy(body)
            return {"ok": True, "preview": {"canApply": True, "errors": [], "token": token}}

        def fake_apply(state, body):
            seen["apply_body"] = copy.deepcopy(body)
            return {"ok": True, "applied": {"kind": "upgrade"}, "errors": []}

        args = self.upgrade_args("preview", "--version", "2", "--bindings", "{\"p\": {\"name\": \"x\"}}")
        with mock.patch.object(subgraph_service, "upgrade_preview", side_effect=fake_preview), \
                mock.patch.object(AppState, "save", return_value={"model": True, "bindings": True, "errors": []}):
            code, payload, _, _ = self.run_cli(*args)
            self.assertEqual(code, 0, payload)
            preview_file = self.write_preview(payload)
            with mock.patch.object(subgraph_service, "upgrade", side_effect=fake_apply):
                code2, payload2, _, _ = self.run_cli(*self.as_apply(args), "--token-file", str(preview_file), "--stopped")
            self.assertEqual(code2, 0, payload2)
        expected = {"path": [], "name": "inst", "version": 2, "bindings": {"p": {"name": "x"}}}
        self.assertEqual(seen["preview_body"], expected)
        self.assertEqual(seen["apply_body"], {**expected, "expected": token})

    def test_save_errors_make_apply_ok_false_and_exit_1_but_keep_applied(self):
        def fake_apply(state, body):
            return {"ok": True, "applied": {"kind": "insert"}, "errors": []}
        saved = {"model": True, "bindings": False, "errors": [
            {"path": "model.json.subgraphs.json", "code": "index-io", "message": "绑定未保存"}]}
        with mock.patch.object(subgraph_service, "insert", side_effect=fake_apply), \
                mock.patch.object(AppState, "save", return_value=saved):
            code, payload, _, _ = self.run_cli(*self.insert_args(
                "apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped"))
        self.assertEqual(code, 1, payload)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["saved"], saved)
        self.assertEqual(payload["errors"], saved["errors"])
        self.assertEqual(payload["applied"], {"kind": "insert"})

    def test_preview_returns_service_ok_false_as_rejection(self):
        with mock.patch.object(subgraph_service, "publish_preview",
                               return_value={"ok": False, "errors": [
                                   sp.issue("target", "publish-conflict", "冲突")]}):
            code, payload, _, _ = self.run_cli(*self.publish_args("preview"))
        self.assertEqual(code, 3)
        self.assertFalse(payload["ok"])


class ApplyRejectionAndAliasTests(CliTestBase):
    def test_service_rejection_is_returned_before_any_save(self):
        before = self.model.read_bytes()

        def rejected(state, body):
            return {"ok": False, "errors": [
                sp.issue("embeddedValues.W", "embedded-invalid", "dtype 不兼容")]}

        with mock.patch.object(subgraph_service, "insert", side_effect=rejected), \
                mock.patch.object(AppState, "save", side_effect=AssertionError("must not save a rejected apply")):
            code, payload, _, _ = self.run_cli(*self.insert_args(
                "apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped"))
        self.assertEqual(code, 1, payload)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errors"][0]["code"], "embedded-invalid")
        self.assertNotIn("saved", payload)
        self.assertEqual(self.model.read_bytes(), before)
        self.assertFalse(sidx.index_path(self.model).exists())

    def test_values_is_accepted_as_alias_for_embedded_values(self):
        seen = []

        def fake_insert_preview(state, body):
            seen.append(copy.deepcopy(body))
            return {"ok": True, "preview": {"canApply": True, "errors": [],
                                            "token": {"kind": "insert"}}}

        def fake_embedded_preview(state, body):
            seen.append(copy.deepcopy(body))
            return {"ok": True, "preview": {"canApply": True, "errors": [],
                                            "token": {"kind": "embedded"}}}

        with mock.patch.object(subgraph_service, "insert_preview", side_effect=fake_insert_preview), \
                mock.patch.object(subgraph_service, "embedded_preview",
                                  side_effect=fake_embedded_preview, create=True):
            code, payload, _, _ = self.run_cli(*self.insert_args("preview", "--values", '{"W": null}'))
            self.assertEqual(code, 0, payload)
            code, payload, _, _ = self.run_cli(*self.embedded_args("preview", "--values", '{"b": null}'))
            self.assertEqual(code, 0, payload)
        self.assertEqual(seen[0]["embeddedValues"], {"W": None})
        self.assertEqual(seen[1]["embeddedValues"], {"b": None})


class LockAndProcessTests(CliTestBase):
    def test_model_lock_is_released_after_successful_apply(self):
        def fake_apply(state, body):
            return {"ok": True, "applied": {"kind": "insert"}, "errors": []}

        with mock.patch.object(subgraph_service, "insert", side_effect=fake_apply), \
                mock.patch.object(AppState, "save", return_value={
                    "model": True, "bindings": True, "errors": []}):
            code, payload, _, _ = self.run_cli(*self.insert_args(
                "apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped"))
        self.assertEqual(code, 0, payload)
        from desktop.gui import acquire_path_lock
        lock = acquire_path_lock(self.model)
        lock.release()

    def test_model_lock_is_released_after_rejected_apply(self):
        def rejected(state, body):
            sp.fail(sp.issue("bindings.pin_x", "binding-missing", "缺少绑定"))

        with mock.patch.object(subgraph_service, "insert", side_effect=rejected):
            code, payload, _, _ = self.run_cli(*self.insert_args(
                "apply", "--token", json.dumps(TOKEN_FILE_TOKEN), "--stopped"))
        self.assertEqual(code, 1, payload)
        from desktop.gui import acquire_path_lock
        lock = acquire_path_lock(self.model)
        lock.release()

    def test_read_only_preview_runs_while_model_is_locked(self):
        from desktop.gui import acquire_path_lock
        lock = acquire_path_lock(self.model)
        self.addCleanup(lock.release)

        def fake_preview(state, body):
            return {"ok": True, "preview": {"canApply": True, "errors": [],
                                            "token": {"kind": "insert"}}}

        with mock.patch.object(subgraph_service, "insert_preview", side_effect=fake_preview):
            code, payload, _, _ = self.run_cli(*self.insert_args("preview"))
        self.assertEqual(code, 0, payload)

    @unittest.skipUnless(sys.platform == "win32", "native model mutex is Windows-only")
    def test_native_model_lock_held_elsewhere_blocks_apply_exit_3(self):
        from desktop.gui import acquire_path_lock
        lock = acquire_path_lock(self.model)
        self.addCleanup(lock.release)
        token_file = self.root / "token.json"
        token_file.write_text(json.dumps(TOKEN_FILE_TOKEN), encoding="utf-8")
        before = self.model.read_bytes()
        code, payload, out, err = self.run_process(
            "insert", "apply", "--model", str(self.model), "--library", str(self.lib),
            "--name", "inst", "--module-id", MOD, "--token-file", str(token_file), "--stopped")
        self.assertEqual(code, 3, out + err)
        self.assertIsNotNone(payload, out + err)
        self.assertEqual(payload["errors"][0]["code"], "model-locked")
        self.assertEqual(self.model.read_bytes(), before)
        self.assertFalse(sidx.index_path(self.model).exists())

    def test_subprocess_stdout_redirect_for_list_and_inspect(self):
        code, payload, out, err = self.run_process("list", "--library", str(self.lib))
        self.assertEqual(code, 0, out + err)
        self.assertEqual(err, "")
        self.assertTrue(out.lstrip().startswith("{") and out.rstrip().endswith("}"))
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["modules"], [])

        code, payload, out, err = self.run_process(
            "inspect", "--model", str(self.model), "--library", str(self.lib))
        self.assertEqual(code, 0, out + err)
        self.assertEqual(err, "")
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["shapes"]["y"], ["B"])
        self.assertEqual(payload["bindings"], [])
        self.assertEqual(payload["warnings"], [])
        self.assertEqual(payload["library"]["modules"], [])

    def test_subprocess_usage_error_is_one_json_document_exit_2(self):
        code, payload, out, err = self.run_process("list")
        self.assertEqual(code, 2, out + err)
        self.assertIsNotNone(payload, out + err)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errors"][0]["code"], "usage")
        self.assertEqual(out.strip().count("\n{"), 0)
        self.assertNotIn("Traceback", out + err)

    def test_subprocess_help_exits_zero_without_gui_or_service(self):
        proc = subprocess.run(
            [sys.executable, "-B", str(ROOT / "desktop" / "launcher.py"), "library", "--help"],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=self.subprocess_env(), cwd=str(self.root), timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        for term in ("publish", "insert", "embedded", "upgrade", "inspect", "--stopped"):
            self.assertIn(term, proc.stdout)
        embedded_help = subprocess.run(
            [sys.executable, "-B", str(ROOT / "desktop" / "launcher.py"), "library",
             "embedded", "preview", "--help"],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=self.subprocess_env(), cwd=str(self.root), timeout=120)
        self.assertEqual(embedded_help.returncode, 0, embedded_help.stdout + embedded_help.stderr)
        for term in ("--values", "--embedded-values", "--instance-id", "--embedded-values"):
            self.assertIn(term, embedded_help.stdout)
        insert_apply_help = subprocess.run(
            [sys.executable, "-B", str(ROOT / "desktop" / "launcher.py"), "library",
             "insert", "apply", "--help"],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            env=self.subprocess_env(), cwd=str(self.root), timeout=120)
        self.assertEqual(insert_apply_help.returncode, 0, insert_apply_help.stdout + insert_apply_help.stderr)
        for term in ("--token-file", "--stopped", "--values"):
            self.assertIn(term, insert_apply_help.stdout)

    def test_subprocess_apply_with_stale_token_is_exit_3_and_writes_nothing(self):
        before = self.model.read_bytes()
        token_file = self.root / "stale-token.json"
        token_file.write_text(json.dumps(TOKEN_FILE_TOKEN), encoding="utf-8")
        code, payload, out, err = self.run_process(
            "insert", "apply", "--model", str(self.model), "--library", str(self.lib),
            "--name", "inst", "--module-id", MOD, "--token-file", str(token_file), "--stopped")
        self.assertEqual(code, 3, out + err)
        self.assertIsNotNone(payload, out + err)
        self.assertEqual(payload["errors"][0]["code"], "stale-preview")
        self.assertEqual(self.model.read_bytes(), before)
        self.assertFalse(sidx.index_path(self.model).exists())

    def test_subprocess_preview_unknown_module_reports_real_service_rejection(self):
        before = self.model.read_bytes()
        code, payload, out, err = self.run_process(
            "insert", "preview", "--model", str(self.model), "--library", str(self.lib),
            "--name", "inst", "--module-id", MOD)
        self.assertEqual(code, 1, out + err)
        self.assertIsNotNone(payload, out + err)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errors"][0]["code"], "module-not-found")
        self.assertEqual(self.model.read_bytes(), before)
        self.assertFalse(sidx.index_path(self.model).exists())


class InspectEmbeddedUnitTests(CliTestBase):
    @staticmethod
    def _state():
        from types import SimpleNamespace
        document = {
            "version": 2,
            "variables": {"X": {"dtype": "float32", "shape": [8, 64]},
                          "Y": {"dtype": "float32", "shape": [8, 256]}},
            "modules": {
                "outer": {
                    "variables": {},
                    "modules": {
                        "inst_a": {
                            "variables": {
                                "inst_a__W": {"dtype": "float32", "shape": [64, 256],
                                              "embedded": "W", "description": "keep"},
                                "inst_a__b": {"dtype": "float32", "shape": [256],
                                              "embedded": "b"},
                                "inst_a__Y": {"dtype": "float32", "shape": [8, 256]},
                            },
                            "modules": {},
                        },
                        "inst_b": {
                            "variables": {
                                "inst_b__W": {"dtype": "float32", "embedded": "W"},
                            },
                            "modules": {},
                        },
                    },
                }
            },
        }
        bindings = [
            {"instanceId": "inst_aaaaaaaaaaaa", "path": ["outer"], "name": "inst_a"},
            {"instanceId": "inst_bbbbbbbbbbbb", "path": ["outer"], "name": "inst_b"},
        ]
        return SimpleNamespace(text=json.dumps(document), bindings=bindings,
                               shapes={"Y": ["8", "256"]}, scope_shapes={"": {}},
                               index_warning=None)

    def test_bindings_get_current_embedded_values_by_stable_key(self):
        state = self._state()
        result = self.cli._bindings_with_embedded(state)
        self.assertEqual(result[0]["embeddedVariables"], {
            "W": {"dtype": "float32", "shape": [64, 256]},
            "b": {"dtype": "float32", "shape": [256]},
        })
        self.assertEqual(result[1]["embeddedVariables"], {
            "W": {"dtype": "float32"},
        })
        self.assertEqual(result[0]["instanceId"], "inst_aaaaaaaaaaaa")
        self.assertEqual(result[1]["path"], ["outer"])
        self.assertNotIn("embeddedVariables", state.bindings[0])

    def test_inspect_command_returns_per_binding_embedded_values_not_only_shapes(self):
        state = self._state()
        library = {"ok": True, "available": True, "warning": None, "modules": []}
        with mock.patch.object(self.cli, "_load_state", return_value=state), \
                mock.patch.object(subgraph_service, "library_payload", return_value=library):
            code, payload, _, _ = self.run_cli("inspect", "--model", str(self.model),
                                               "--library", str(self.lib))
        self.assertEqual(code, 0, payload)
        self.assertEqual(payload["bindings"][0]["embeddedVariables"]["W"],
                         {"dtype": "float32", "shape": [64, 256]})
        self.assertEqual(payload["bindings"][0]["embeddedVariables"]["b"],
                         {"dtype": "float32", "shape": [256]})
        self.assertEqual(payload["bindings"][1]["embeddedVariables"],
                         {"W": {"dtype": "float32"}})
        self.assertEqual(payload["shapes"]["Y"], ["8", "256"])

    def test_missing_instance_node_yields_empty_embedded_values(self):
        state = self._state()
        state.bindings = [{"instanceId": "inst_cccccccccccc", "path": [], "name": "gone"}]
        result = self.cli._bindings_with_embedded(state)
        self.assertEqual(result[0]["embeddedVariables"], {})


class StructuredInputTests(CliTestBase):
    def test_path_accepts_dotted_and_json_array_forms(self):
        seen = []
        def fake_preview(state, body):
            seen.append(body["path"])
            return {"ok": True, "preview": {"canApply": True, "errors": [], "token": {"kind": "insert"}}}
        with mock.patch.object(subgraph_service, "insert_preview", side_effect=fake_preview):
            self.run_cli(*self.insert_args("preview", "--path", "A.B"))
            self.run_cli(*self.insert_args("preview", "--path", "[\"A\", \"B\"]"))
            self.run_cli(*self.insert_args("preview", "--path", ""))
            self.run_cli(*self.insert_args("preview"))
        self.assertEqual(seen, [["A", "B"], ["A", "B"], [], []])

    def test_bad_path_and_bad_json_and_wrong_type_are_usage_errors(self):
        for label, argv in [
            ("path", self.insert_args("preview", "--path", "A..B")),
            ("json", self.insert_args("preview", "--bindings", "{ nope")),
            ("type", self.insert_args("preview", "--bindings", "[1, 2]")),
            ("embedded-inputs", self.publish_args("preview", "--embedded-inputs", "[1]")),
            ("both-tokens", self.insert_args("apply", "--token", "{}", "--token-file", "x.json", "--stopped")),
        ]:
            with self.subTest(label=label):
                with mock.patch.object(subgraph_service, "insert_preview",
                                       side_effect=AssertionError("service must not run")), \
                        mock.patch.object(subgraph_service, "publish_preview",
                                          side_effect=AssertionError("service must not run")), \
                        mock.patch.object(subgraph_service, "insert",
                                          side_effect=AssertionError("service must not run")):
                    code, payload, _, _ = self.run_cli(*argv)
                self.assertEqual(code, 2, payload)
                self.assertFalse(payload["ok"])

    def test_missing_at_file_is_usage_error(self):
        code, payload, _, _ = self.run_cli(*self.insert_args("preview", "--bindings",
                                                           "@" + str(self.root / "nope.json")))
        self.assertEqual(code, 2)
        self.assertEqual(payload["errors"][0]["code"], "io")


if __name__ == "__main__":
    unittest.main(verbosity=2)
