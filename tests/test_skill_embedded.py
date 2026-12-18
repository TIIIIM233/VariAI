"""Targeted tests for embedded-variable support in the bundled variai-edit skill.

Only synthetic temp models, skill docs and isolated library state are used.  No
VariAI.exe, browser, server, user library, example model or installed skill is
read.  The graph/edit cases cover the offline skill scripts; the small library
flow pins the documented CLI command shapes against the shared native service.
"""

from __future__ import annotations

import contextlib
import copy
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
WORKTREE = Path(__file__).resolve().parents[1]
SKILL = WORKTREE / ".agents" / "skills" / "variai-edit"
SCRIPTS = SKILL / "scripts"
for _path in (str(WORKTREE), str(WORKTREE / "src"), str(SCRIPTS)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

import variai_edit as EDIT  # noqa: E402
import variai_graph as GRAPH  # noqa: E402


def embedded_source(doc):
    """The publish fixture: a subgraph reading X/W/b from its parent scope."""
    return {
        "version": 2,
        "variables": {
            "X": {"dtype": "float32", "shape": [8, 64]},
            "W": {"dtype": "float32", "shape": [8, doc.get("w", 32)]},
            "b": {"dtype": "float32", "shape": [8, doc.get("b", 96)]},
            "Y": {"dtype": "float32", "shape": [8, doc.get("b", 96)]},
        },
        "modules": {
            "block": {
                "variables": {"C": {"dtype": "float32"}},
                "modules": {
                    "join": {"op": "concat", "inputs": ["X", "W"], "outputs": ["C"], "axis": 1},
                    "bias": {"op": "add", "inputs": ["C", "b"], "outputs": ["Y"]},
                },
            }
        },
    }


def embedded_instance():
    """A standalone (detached) instance: W/b are marked embedded locals."""
    return {
        "version": 2,
        "variables": {
            "X": {"dtype": "float32", "shape": [8, 64]},
            # Same-name outer variable: the marked local W must shadow it and
            # must not make the outer W a parent input of the subgraph.
            "W": {"dtype": "float32", "shape": [8, 32]},
            "Y": {"dtype": "float32", "shape": [8, 96]},
        },
        "modules": {
            "block": {
                "variables": {
                    "W": {"dtype": "float32", "shape": [8, 32], "embedded": "W",
                          "description": "内嵌权重"},
                    "b": {"dtype": "float32", "shape": [8, 96], "embedded": "b"},
                    "C": {"dtype": "float32", "shape": [8, 96]},
                },
                "modules": {
                    "join": {"op": "concat", "inputs": ["X", "W"], "outputs": ["C"], "axis": 1},
                    "bias": {"op": "add", "inputs": ["C", "b"], "outputs": ["Y"]},
                },
            }
        },
    }


def target_doc():
    return {"version": 2, "variables": {"X": {"dtype": "float32", "shape": [8, 64]}},
            "modules": {}}


class SkillTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-skill-embedded-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.models = self.root / "models"
        self.models.mkdir()
        self._old_env = {key: os.environ.get(key) for key in ("LOCALAPPDATA", "VARI_AI_LIBRARY_DIR")}
        self.addCleanup(self._restore_env)
        os.environ["LOCALAPPDATA"] = str(self.root / "localappdata")
        os.environ["VARI_AI_LIBRARY_DIR"] = str(self.root / "env-library")
        self._step = 0

    def _restore_env(self):
        for key, value in self._old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def run_module(self, module, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = module.main([str(item) for item in argv])
        text = out.getvalue()
        try:
            data = json.loads(text)
        except ValueError:
            data = None
        return rc, data, text, err.getvalue()

    def ok(self, module, argv):
        rc, data, text, err = self.run_module(module, argv)
        self.assertEqual(rc, 0, msg="CLI failed: " + text + "\n" + err)
        self.assertIsInstance(data, dict, msg=text)
        self.assertIs(data.get("ok"), True, msg=text)
        return data

    def write_model(self, name, doc):
        path = self.models / name
        path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return path

    def map_model(self, model):
        return self.ok(GRAPH, ["map", str(model)])

    def base_for(self, model):
        return self.ok(EDIT, ["inspect", str(model)])["base"]

    def edit_plan(self, model, plan):
        self._step += 1
        plan_path = self.root / ("plan-%d.json" % self._step)
        plan_path.write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
        out_dir = self.root / ("stage-%d" % self._step)
        out_dir.mkdir()
        out = out_dir / ("candidate-%d.json" % self._step)
        argv = ["edit", str(model), "--base", self.base_for(model),
                "--plan", str(plan_path), "--out", str(out)]
        rc, data, text, err = self.run_module(GRAPH, argv)
        return rc, data, out, text, err

    @staticmethod
    def scope_with_path(mapped, path):
        for scope in mapped["scopes"]:
            if scope["path"] == path:
                return scope
        raise AssertionError("missing scope %r in %r" % (path, [s["path"] for s in mapped["scopes"]]))


class DocumentationContractTests(SkillTestCase):
    """The bundled skill must describe the real embedded/library interface."""

    def test_library_reference_exists_and_routes_from_skill(self):
        library = (SKILL / "references" / "library.md").read_text(encoding="utf-8")
        skill = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("references/library.md", skill)
        self.assertIn("VariAI.exe library", skill)
        for phrase in ("embedded", "内嵌", "--embedded-inputs", "--embedded-values",
                       "--instance-id", "--stopped", "--token-file", "--token",
                       "退出码", "不绕过", "不删"):
            self.assertIn(phrase, skill, msg="SKILL.md missing " + phrase)
        self.assertNotIn("组合模块走网页（离线不能改绑定模型）", skill)
        self.assertIn("library.md", library)

    def test_library_reference_covers_every_documented_command_and_option(self):
        docs = "\n".join(path.read_text(encoding="utf-8") for path in (
            SKILL / "references" / "library.md",
            SKILL / "SKILL.md",
            SKILL / "references" / "assets.md",
        ))
        for term in (
            "list", "show", "inspect", "publish", "insert", "embedded", "upgrade",
            "preview", "apply", "--library", "--model", "--module-id", "--version",
            "--module-name", "--category", "--name", "--path", "--embedded-inputs",
            "--ports", "--port-map", "--bindings", "--params", "--description",
            "--embedded-values", "--values", "--instance-id", "--stopped",
            "--token-file", "--token", "@", "preview", "embeddedInputs",
            "embeddedValues", "embeddedVariables", "embeddedChanges",
            "canApply", "errors", "token", "shapes", "scope_shapes",
            "embeddedNames", "null", "旧默认", "覆盖", "embedded-incompatible",
            "stale-preview", "stale-binding", "instance-not-found", "index-warning",
            "embedded-input", "embedded-unknown", "embedded-invalid",
            "0", "1", "2", "3", "退出码", "不手写", "不要删", "不绕过",
            "不存张量数值", "不捕获", "父图", "已内嵌", "ports", "portMap",
            "已停止", "未保存", "保存", "重试", "重新预览", "reset", "恢复默认",
        ):
            self.assertIn(term, docs, msg="library docs missing " + term)

    def test_model_references_document_embedded_local_declarations(self):
        model = (SKILL / "references" / "model-v2.md").read_text(encoding="utf-8")
        modeling = (SKILL / "references" / "modeling.md").read_text(encoding="utf-8")
        assets = (SKILL / "references" / "assets.md").read_text(encoding="utf-8")
        for term in ("embedded", "非根", "embeddedVariables", "embedded-input",
                     "embedded-incompatible", "library.md", "不捕获"):
            self.assertIn(term, model, msg="model-v2.md missing " + term)
        for term in ("embedded", "library.md"):
            self.assertIn(term, modeling, msg="modeling.md missing " + term)
        for term in ("embedded", "library.md", "内嵌"):
            self.assertIn(term, assets, msg="assets.md missing " + term)
        # The old blanket "offline refuses, go to the web page" wording must be
        # routed to the dedicated library entry instead of implying no offline path.
        self.assertIn("VariAI.exe library", assets)
        self.assertIn("VariAI.exe library", modeling)
        self.assertNotIn("组合模块走网页（离线不能改绑定模型）", modeling)

    def test_library_documents_index_io_partial_writeback_exception(self):
        library = (SKILL / "references" / "library.md").read_text(encoding="utf-8")
        assets = (SKILL / "references" / "assets.md").read_text(encoding="utf-8")
        # The old unqualified "any failure/refusal writes nothing" line was
        # false: an apply can atomically save the model before the companion
        # index write fails (index-io).  It must be qualified, not restated.
        self.assertNotIn("失败/拒绝不改文件", library)
        for phrase in ("index-io", "模型已保存，绑定未保存", "部分写回",
                       "saved.model", "saved.bindings", "index-warning",
                       "assets.md", "§6", "同一会话", "pending", "新进程",
                       "备份", "用户决定"):
            self.assertIn(phrase, library, msg="library.md missing " + phrase)
        # The CLI is one-shot: never promise a new-process re-save completes
        # the index; only the original live GUI session may retry in place.
        self.assertNotIn("由用户在官方编辑器再保存", library)
        # assets.md §6 carries the recovery rule the library doc points to.
        self.assertIn("模型已保存，绑定未保存", assets)
        self.assertIn("幂等补写", assets)
        self.assertIn("不要手改索引", assets)


class MapEmbeddedTests(SkillTestCase):
    def test_map_recognizes_embedded_locals_without_counting_them_as_parent_inputs(self):
        model = self.write_model("embedded.json", embedded_instance())
        mapped = self.map_model(model)
        self.assertIs(mapped["structure_ok"], True, msg=str(mapped["issues"]))
        self.assertEqual(mapped["issues"], [])
        block = self.scope_with_path(mapped, ["block"])
        w = block["variables"]["W"]
        b = block["variables"]["b"]
        self.assertEqual(w["embedded"], "W")
        self.assertEqual(w["shape"], [8, 32])
        self.assertEqual(w["writers"], [])
        self.assertTrue(w["readers"], "embedded W must show its internal readers")
        self.assertEqual(b["embedded"], "b")
        self.assertEqual(block.get("embeddedVariables"), {"W": "W", "b": "b"})
        # Embedded locals are local inputs, never captures of the parent scope.
        self.assertIn("X", block["boundary"]["inputs"])
        self.assertNotIn("W", block["boundary"]["inputs"])
        self.assertNotIn("b", block["boundary"]["inputs"])
        self.assertNotIn("W", [c["name"] for c in block["captures"]])
        self.assertNotIn("b", [c["name"] for c in block["captures"]])
        root = self.scope_with_path(mapped, [])
        self.assertEqual(root["variables"]["W"]["readers"], [],
                         "the same-name outer W must not be read through the local embedded W")
        self.assertEqual(root["variables"]["W"]["writers"], [])
        self.assertEqual(root["boundary"]["inputs"], [])

    def test_map_reports_invalid_embedded_markers_as_embedded_issues(self):
        doc = embedded_instance()
        doc["modules"]["block"]["variables"]["W"].pop("embedded")
        doc["modules"]["block"]["variables"]["W2"] = {
            "dtype": "float32", "shape": [8, 32], "embedded": "W"}
        doc["modules"]["block"]["variables"]["b"]["embedded"] = "W"
        doc["variables"]["root_bad"] = {"dtype": "float32", "embedded": "root_bad"}
        model = self.write_model("bad-embedded.json", doc)
        mapped = self.map_model(model)
        self.assertIs(mapped["structure_ok"], False)
        issues = [(item["code"], item["path"]) for item in mapped["issues"]]
        self.assertTrue(any(code == "embedded" for code, _path in issues), msg=str(issues))
        self.assertFalse(any(code == "unknown-field" for code, _path in issues), msg=str(issues))
        root_issues = [path for code, path in issues if code == "embedded"]
        self.assertTrue(any("root_bad" in path for path in root_issues), msg=str(root_issues))

    def test_map_reports_embedded_with_writer_and_unconsumed(self):
        doc = embedded_instance()
        # A writer in the same layer and an embedded that nobody reads.
        doc["modules"]["block"]["variables"]["b"]["embedded"] = "b"
        doc["modules"]["block"]["modules"]["bias"]["outputs"] = ["Y", "b"]
        doc["modules"]["block"]["variables"]["idle"] = {
            "dtype": "float32", "embedded": "idle"}
        model = self.write_model("bad-writer.json", doc)
        mapped = self.map_model(model)
        self.assertIs(mapped["structure_ok"], False)
        messages = " ".join(item["message"] for item in mapped["issues"] if item["code"] == "embedded")
        self.assertIn("写者", messages)
        self.assertIn("没有", messages)


class EditEmbeddedSafetyTests(SkillTestCase):
    def test_describe_and_rename_preserve_the_embedded_marker(self):
        model = self.write_model("embedded.json", embedded_instance())
        rc, data, out, text, err = self.edit_plan(model, [
            {"op": "describe", "kind": "variable", "name": "C", "scope": ["block"],
             "description": "中间量"},
            {"op": "rename", "kind": "variable", "name": "W", "to": "weight",
             "scope": ["block"]},
        ])
        self.assertEqual(rc, 0, msg=text + err)
        candidate = json.loads(out.read_text(encoding="utf-8"))
        variables = candidate["modules"]["block"]["variables"]
        self.assertEqual(variables["weight"]["embedded"], "W")
        self.assertEqual(variables["weight"]["shape"], [8, 32])
        self.assertEqual(variables["weight"]["description"], "内嵌权重")
        self.assertEqual(variables["b"]["embedded"], "b")
        self.assertEqual(variables["C"]["description"], "中间量")
        self.assertNotIn("W", variables)

    def test_put_that_drops_embedded_warns_instead_of_silently_losing_it(self):
        model = self.write_model("embedded.json", embedded_instance())
        rc, data, out, text, err = self.edit_plan(model, [
            {"op": "put", "kind": "variable", "name": "W", "scope": ["block"],
             "value": {"dtype": "float32", "shape": [8, 32]}},
        ])
        self.assertEqual(rc, 0, msg=text + err)
        self.assertIs(data.get("ok"), True, msg=text)
        warnings = " ".join(str(item) for item in data.get("warnings", []))
        self.assertIn("embedded", warnings)
        self.assertIn("library", warnings)
        self.assertIn("W", warnings)
        candidate = json.loads(out.read_text(encoding="utf-8"))
        self.assertNotIn("embedded", candidate["modules"]["block"]["variables"]["W"])

    def test_release_refuses_a_subgraph_with_embedded_declarations(self):
        model = self.write_model("embedded.json", embedded_instance())
        before = model.read_bytes()
        rc, data, out, text, err = self.edit_plan(model, [
            {"op": "release", "name": "block"},
        ])
        self.assertNotEqual(rc, 0, msg=text)
        self.assertIs(data.get("ok"), False, msg=text)
        message = json.dumps(data, ensure_ascii=False)
        self.assertIn("embedded", message)
        self.assertIn("内嵌", message)
        self.assertFalse(out.exists())
        self.assertEqual(model.read_bytes(), before)

    def test_group_refuses_to_move_an_embedded_variable_into_a_new_subgraph(self):
        model = self.write_model("embedded.json", embedded_instance())
        for plan in (
            [{"op": "group", "scope": ["block"], "name": "g",
              "members": ["join"], "private": ["W"]}],
            [{"op": "group", "scope": ["block"], "name": "g",
              "members": ["join"]}],
        ):
            with self.subTest(plan=plan):
                rc, data, out, text, err = self.edit_plan(model, plan)
                self.assertNotEqual(rc, 0, msg=text)
                self.assertIs(data.get("ok"), False, msg=text)
                message = json.dumps(data, ensure_ascii=False)
                self.assertIn("embedded", message)
                self.assertFalse(out.exists())

    def test_map_of_plain_model_does_not_gain_embedded_fields(self):
        doc = embedded_source({})
        model = self.write_model("plain.json", doc)
        mapped = self.map_model(model)
        self.assertIs(mapped["structure_ok"], True, msg=str(mapped["issues"]))
        block = self.scope_with_path(mapped, ["block"])
        self.assertNotIn("embeddedVariables", block)
        for variable in block["variables"].values():
            self.assertNotIn("embedded", variable)


class LibraryCliFlowTests(SkillTestCase):
    """A short, synthetic native flow: publish -> insert -> embedded -> reset."""

    def run_library(self, *argv):
        from desktop import library_cli
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = library_cli.run_library([str(item) for item in argv])
        text = out.getvalue()
        try:
            payload = json.loads(text)
        except ValueError:
            self.fail("library stdout is not one JSON document: %r stderr=%r" % (text, err.getvalue()))
        return code, payload, text

    def save_preview(self, name, payload):
        path = self.root / name
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return path

    def test_documented_library_commands_run_against_temp_model_and_library(self):
        source = self.write_model("source.json", embedded_source({}))
        target = self.write_model("target.json", target_doc())
        library = self.root / "library"
        library.mkdir()
        source_before = source.read_bytes()

        # 1. First preview (no selection) keeps the complete input candidates.
        code, full, text = self.run_library(
            "publish", "preview", "--model", source, "--library", library,
            "--name", "block", "--module-name", "Block", "--category", "demo")
        self.assertEqual(code, 0, text)
        self.assertTrue(full["preview"]["canApply"], full)
        self.assertEqual({c["key"] for c in full["preview"]["candidates"]}, {"X", "W", "b", "Y"})
        self.assertEqual({p["name"] for p in full["preview"]["ports"]["inputs"]}, {"X", "W", "b"})
        self.assertEqual([c["key"] for c in full["preview"]["candidates"] if c["direction"] == "output"], ["Y"])
        # Input candidate order is whatever the native candidate scan returns
        # (b is consumed by the second leaf before X/W); docs must not promise a sort.

        # 2. Preview with embeddedInputs; selected keys leave candidates/ports.inputs.
        publish_args = ["publish", "preview", "--model", source, "--library", library,
                        "--name", "block", "--module-name", "Block", "--category", "demo",
                        "--embedded-inputs", "W,b"]
        code, prev, text = self.run_library(*publish_args)
        self.assertEqual(code, 0, text)
        preview = prev["preview"]
        self.assertTrue(preview["canApply"], preview)
        self.assertEqual({c["key"] for c in preview["candidates"]}, {"X", "Y"})
        self.assertEqual([p["name"] for p in preview["ports"]["inputs"]], ["X"])
        self.assertEqual(preview["embeddedVariables"], {
            "W": {"dtype": "float32", "shape": [8, 32]},
            "b": {"dtype": "float32", "shape": [8, 96]},
        })
        token_file = self.save_preview("publish-preview.json", prev)
        apply_args = list(publish_args)
        apply_args[1] = "apply"
        code, done, text = self.run_library(*apply_args, "--stopped", "--token-file", token_file)
        self.assertEqual(code, 0, text)
        module_id = done["module"]["moduleId"]
        version = done["version"]
        self.assertEqual(version["version"], 1)
        self.assertEqual(done["library"]["modules"][0]["versions"][0]["embeddedVariables"],
                         preview["embeddedVariables"])
        self.assertEqual(version["snapshot"]["modules"]["body"]["variables"]["W"]["embedded"], "W")
        self.assertEqual(source.read_bytes(), source_before,
                         "publishing must never rewrite the source model")

        # 3. list/show expose embeddedVariables and stable port ids.
        code, listing, text = self.run_library("list", "--library", library)
        self.assertEqual(code, 0, text)
        listed = listing["modules"][0]
        self.assertEqual(listed["versions"][0]["embeddedVariables"], preview["embeddedVariables"])
        self.assertNotIn("snapshot", listed["versions"][0])
        code, shown, text = self.run_library(
            "show", "--library", library, "--module-id", module_id, "--version", "1")
        self.assertEqual(code, 0, text)
        interface = shown["version"]["interface"]
        input_id = interface["inputs"][0]["portId"]
        output_id = interface["outputs"][0]["portId"]
        self.assertEqual([p["name"] for p in interface["inputs"]], ["X"])

        # 4. insert preview/apply with bound X, new output out and W/b overrides.
        bindings_file = self.root / "bindings.json"
        bindings_file.write_text(json.dumps({
            input_id: {"name": "X"},
            output_id: {"name": "out", "create": True},
        }), encoding="utf-8")
        values_file = self.root / "values.json"
        values_file.write_text(json.dumps({
            "W": {"dtype": "float32", "shape": [8, 16]},
            "b": {"dtype": "float32", "shape": [8, 80]},
        }), encoding="utf-8")
        insert_args = ["insert", "preview", "--model", target, "--library", library,
                       "--name", "inst", "--module-id", module_id, "--version", "1",
                       "--bindings", "@" + str(bindings_file),
                       "--embedded-values", "@" + str(values_file)]
        code, prev, text = self.run_library(*insert_args)
        self.assertEqual(code, 0, text)
        preview = prev["preview"]
        self.assertTrue(preview["canApply"], preview)
        self.assertEqual(preview["embeddedVariables"], {
            "W": {"dtype": "float32", "shape": [8, 16]},
            "b": {"dtype": "float32", "shape": [8, 80]},
        })
        self.assertEqual(preview["shapes"].get("out"), [8, 80])
        self.assertEqual(len(preview["embeddedNames"]), 2)
        token_file = self.save_preview("insert-preview.json", prev)
        apply_args = list(insert_args)
        apply_args[1] = "apply"
        code, done, text = self.run_library(*apply_args, "--stopped", "--token-file", token_file)
        self.assertEqual(code, 0, text)
        self.assertEqual(done["applied"]["embeddedVariables"], preview["embeddedVariables"])

        # 5. inspect reports the bound instance id, current embedded values and shapes.
        code, inspected, text = self.run_library(
            "inspect", "--model", target, "--library", library)
        self.assertEqual(code, 0, text)
        self.assertTrue(inspected["shapes"].get("out") == [8, 80], inspected["shapes"])
        binding = inspected["bindings"][0]
        self.assertEqual(binding["name"], "inst")
        self.assertEqual(binding["path"], [])
        self.assertEqual(binding["embeddedVariables"], preview["embeddedVariables"])
        instance_id = binding["instanceId"]

        # 6. A partial null reset conflicts natively; exit 1 and nothing changes.
        before = target.read_bytes()
        code, bad, text = self.run_library(
            "embedded", "preview", "--model", target, "--library", library,
            "--path", "", "--name", "inst", "--instance-id", instance_id,
            "--embedded-values", "{\"W\": null}")
        self.assertEqual(code, 1, text)
        self.assertTrue(bad["ok"], bad)
        self.assertFalse(bad["preview"]["canApply"])
        self.assertTrue(bad["preview"]["errors"])
        self.assertEqual(target.read_bytes(), before)

        # 7. Resetting both keys (null) restores version defaults and applies cleanly.
        reset_args = ["embedded", "preview", "--model", target, "--library", library,
                      "--path", "", "--name", "inst", "--instance-id", instance_id,
                      "--embedded-values", "{\"W\": null, \"b\": null}"]
        code, reset, text = self.run_library(*reset_args)
        self.assertEqual(code, 0, text)
        preview = reset["preview"]
        self.assertTrue(preview["canApply"], preview)
        self.assertEqual(preview["embeddedVariables"], {
            "W": {"dtype": "float32", "shape": [8, 32]},
            "b": {"dtype": "float32", "shape": [8, 96]},
        })
        self.assertEqual(preview["shapes"].get("out"), [8, 96])
        token_file = self.save_preview("reset-preview.json", reset)
        apply_args = list(reset_args)
        apply_args[1] = "apply"
        code, done, text = self.run_library(*apply_args, "--stopped", "--token-file", token_file)
        self.assertEqual(code, 0, text)
        self.assertEqual(done["shapes"].get("out"), [8, 96])

        # 8. Reusing the applied preview token is a stale conflict (exit 3).
        code, stale, text = self.run_library(*apply_args, "--stopped", "--token-file", token_file)
        self.assertEqual(code, 3, text)
        self.assertFalse(stale["ok"])
        self.assertEqual(stale["errors"][0]["code"], "stale-preview")

        # 9. Missing --stopped is a usage error (exit 2), before any write.
        code, usage, text = self.run_library(*apply_args, "--token-file", token_file)
        self.assertEqual(code, 2, text)
        self.assertEqual(usage["errors"][0]["code"], "stopped-required")

        # 10. inspect after reset shows the restored defaults in the saved file.
        code, inspected2, text = self.run_library(
            "inspect", "--model", target, "--library", library)
        self.assertEqual(code, 0, text)
        self.assertEqual(inspected2["bindings"][0]["embeddedVariables"], {
            "W": {"dtype": "float32", "shape": [8, 32]},
            "b": {"dtype": "float32", "shape": [8, 96]},
        })

    def test_apply_index_io_reports_partial_model_writeback(self):
        """A failed index write after the model save is a partial writeback.

        The CLI returns exit 1 / ok:false / index-io, but the model file has
        already been atomically replaced.  Fault injection is in-process via
        mock on the real index module; all paths are synthetic temp files and
        the patch is restored automatically.
        """
        from unittest import mock

        source = self.write_model("io-source.json", embedded_source({}))
        target = self.write_model("io-target.json", target_doc())
        library = self.root / "io-library"
        library.mkdir()

        publish_args = ["publish", "preview", "--model", source, "--library", library,
                        "--name", "block", "--module-name", "Block", "--category", "demo",
                        "--embedded-inputs", "W,b"]
        code, prev, text = self.run_library(*publish_args)
        self.assertEqual(code, 0, text)
        self.assertTrue(prev["preview"]["canApply"], prev)
        token_file = self.save_preview("io-publish.json", prev)
        apply_args = list(publish_args)
        apply_args[1] = "apply"
        code, done, text = self.run_library(*apply_args, "--stopped", "--token-file", token_file)
        self.assertEqual(code, 0, text)
        module_id = done["module"]["moduleId"]

        code, shown, text = self.run_library(
            "show", "--library", library, "--module-id", module_id, "--version", "1")
        self.assertEqual(code, 0, text)
        interface = shown["version"]["interface"]
        input_id = interface["inputs"][0]["portId"]
        output_id = interface["outputs"][0]["portId"]

        bindings_file = self.root / "io-bindings.json"
        bindings_file.write_text(json.dumps({
            input_id: {"name": "X"},
            output_id: {"name": "out", "create": True},
        }), encoding="utf-8")
        values_file = self.root / "io-values.json"
        values_file.write_text(json.dumps({
            "W": {"dtype": "float32", "shape": [8, 16]},
            "b": {"dtype": "float32", "shape": [8, 80]},
        }), encoding="utf-8")
        insert_args = ["insert", "preview", "--model", target, "--library", library,
                       "--name", "inst", "--module-id", module_id, "--version", "1",
                       "--bindings", "@" + str(bindings_file),
                       "--embedded-values", "@" + str(values_file)]
        code, prev, text = self.run_library(*insert_args)
        self.assertEqual(code, 0, text)
        self.assertTrue(prev["preview"]["canApply"], prev)
        token_file = self.save_preview("io-insert.json", prev)
        apply_args = list(insert_args)
        apply_args[1] = "apply"
        code, done, text = self.run_library(*apply_args, "--stopped", "--token-file", token_file)
        self.assertEqual(code, 0, text)

        code, inspected, text = self.run_library(
            "inspect", "--model", target, "--library", library)
        self.assertEqual(code, 0, text)
        instance_id = inspected["bindings"][0]["instanceId"]

        reset_file = self.root / "io-reset-values.json"
        reset_file.write_text(json.dumps({"W": None, "b": None}), encoding="utf-8")
        reset_args = ["embedded", "preview", "--model", target, "--library", library,
                      "--path", "", "--name", "inst", "--instance-id", instance_id,
                      "--embedded-values", "@" + str(reset_file)]
        code, reset, text = self.run_library(*reset_args)
        self.assertEqual(code, 0, text)
        self.assertTrue(reset["preview"]["canApply"], reset)
        token_file = self.save_preview("io-reset-preview.json", reset)

        before = target.read_bytes()
        with mock.patch(
            "vari_ai.subgraph_index.write_index",
            side_effect=OSError("simulated index write failure"),
        ):
            apply_reset = list(reset_args)
            apply_reset[1] = "apply"
            code, failed, text = self.run_library(
                *apply_reset, "--stopped", "--token-file", token_file)

        self.assertEqual(code, 1, text)
        self.assertFalse(failed["ok"], failed)
        codes = [item.get("code") for item in failed.get("errors", []) if isinstance(item, dict)]
        self.assertIn("index-io", codes, msg=text)
        saved = failed.get("saved") or {}
        self.assertIs(saved.get("model"), True, failed)
        self.assertIs(saved.get("bindings"), False, failed)

        after = target.read_bytes()
        self.assertNotEqual(after, before, "model must be written before the index failure")
        doc = json.loads(after.decode("utf-8"))
        variables = doc["modules"]["inst"]["variables"]
        # Inserted instances namespace the local declaration (inst__W); the
        # stable embedded key is the identity, never a parent same-name W.
        shapes = {}
        for _var_name, body in variables.items():
            if isinstance(body, dict) and body.get("embedded"):
                shapes[body["embedded"]] = body.get("shape")
        self.assertEqual(shapes.get("W"), [8, 32], shapes)
        self.assertEqual(shapes.get("b"), [8, 96], shapes)


if __name__ == "__main__":
    unittest.main(verbosity=2)
