"""Reused-output scope migration: service preview/insert and live in-memory commit (synthetic temp only)."""

from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for entry in (ROOT, ROOT / "src"):
    if str(entry) not in sys.path: sys.path.insert(0, str(entry))

from desktop.ai_commands import LiveCommands  # noqa: E402
from vari_ai import subgraph_ports as sp  # noqa: E402
from vari_ai.app import subgraph_service as svc  # noqa: E402
from vari_ai.app.server import AppState  # noqa: E402

DESC = "原 y 说明"


def _var():
    return {"dtype": "float32", "shape": [4]}


def _add(a, b, out):
    return {"op": "add", "inputs": [a, b], "outputs": [out]}


def _target(root_reader=False):
    doc = {
        "version": 2,
        "variables": {"x": _var(), "y": {**_var(), "description": DESC}, "z": _var()},
        "modules": {"sub": {"variables": {}, "modules": {"sink": _add("y", "y", "z")}}},
    }
    if root_reader:
        doc["variables"]["w"] = _var()
        doc["modules"]["use"] = _add("y", "x", "w")
    return doc


def _source():
    return {
        "version": 2,
        "variables": {"x": _var(), "y": _var()},
        "modules": {"block": {"variables": {"t": _var()}, "modules": {
            "dup": _add("x", "x", "t"), "emit": _add("t", "t", "y")}}},
    }


class InsertScopeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="variai-insert-scope-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.lib = self.root / "library"
        self.lib.mkdir()
        source = self.root / "source.json"
        source.write_text(json.dumps(_source()), encoding="utf-8")
        state = AppState(source, library_dir=self.lib)
        req = {"path": [], "name": "block", "moduleName": "Block", "category": "cat"}
        preview = svc.publish_preview(state, req)["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])
        done = svc.publish(state, {**req, "expected": preview["token"]})
        self.mid = done["module"]["moduleId"]
        iface = done["module"]["versions"][-1]["interface"]
        self.ports = {p["name"]: p["portId"] for key in ("inputs", "outputs") for p in iface[key]}

    def _state(self, doc, name):
        path = self.root / name
        path.write_text(json.dumps(doc), encoding="utf-8")
        return AppState(path, library_dir=self.lib), path

    def _body(self, path):
        return {"path": path, "moduleId": self.mid, "version": 1, "name": "inst",
                "bindings": {self.ports["x"]: {"name": "x"},
                             self.ports["y"]: {"name": "y", "create": False}}}

    def _snap(self, state):
        return (state.text, copy.deepcopy(state.bindings),
                copy.deepcopy(state.shapes), copy.deepcopy(state.scope_shapes))

    def _split(self, errors):
        hit = [e for e in errors if e.get("code") == "output-scope-split"
               and e.get("path") == f"bindings.{self.ports['y']}"]
        self.assertEqual(len(hit), 1, errors)
        for part in ("y", "sub", "modules.use.inputs[0]"):
            self.assertIn(part, hit[0]["message"])
        return hit[0]

    def test_reuse_output_migrates_then_reopens(self):
        state, path = self._state(_target(), "migrate.json")
        body = self._body(["sub"])
        preview = svc.insert_preview(state, body)["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])
        self.assertNotIn("y", preview["scope_shapes"][""])
        svc.insert(state, {**body, "expected": preview["token"]})
        doc = state.payload()["doc"]
        sub = doc["modules"]["sub"]
        self.assertNotIn("y", doc["variables"])
        self.assertEqual(sub["variables"]["y"], {"dtype": "float32", "shape": [4], "description": DESC})
        self.assertEqual(sub["modules"]["sink"]["inputs"], ["y", "y"])
        self.assertEqual(sub["modules"]["inst"]["modules"]["emit"]["outputs"], ["y"])
        self.assertEqual(state.bindings[0]["path"], ["sub"])
        self.assertEqual(state.bindings[0]["ports"], {self.ports["x"]: "x", self.ports["y"]: "y"})
        self.assertEqual(state.save()["errors"], [])
        reloaded = AppState(path, library_dir=self.lib)
        self.assertIsNone(reloaded.index_warning)
        self.assertEqual(reloaded.payload()["doc"], doc)
        self.assertEqual(reloaded.bindings, state.bindings)

    def test_split_preview_and_apply_leave_state_and_files_unchanged(self):
        state, path = self._state(_target(root_reader=True), "split.json")
        before, file_before = self._snap(state), path.read_bytes()
        body = self._body(["sub"])
        preview = svc.insert_preview(state, body)["preview"]
        self.assertFalse(preview["canApply"])
        self._split(preview["errors"])
        self.assertEqual(self._snap(state), before)
        self.assertEqual(path.read_bytes(), file_before)
        with self.assertRaises(sp.SubgraphError) as caught:
            svc.insert(state, {**body, "expected": preview["token"]})
        self._split(caught.exception.issues)
        self.assertEqual(self._snap(state), before)
        self.assertEqual(path.read_bytes(), file_before)

    def test_live_prepare_commit_migrates_in_memory(self):
        state, path = self._state(_target(), "live.json")
        before, file_before = self._snap(state), path.read_bytes()
        engine, body = LiveCommands(state), self._body(["sub"])
        preview = engine.prepare("insert.preview", body, 0)["preview"]
        self.assertTrue(preview["canApply"], preview["errors"])
        prepared = engine.prepare("insert.apply", {**body, "expected": preview["token"]}, 0)
        self.assertTrue(prepared["ok"], prepared)
        self.assertEqual(self._snap(state), before)
        committed = engine.commit(prepared["prepareId"])
        self.assertTrue(committed["ok"], committed)
        doc = state.payload()["doc"]
        self.assertNotIn("y", doc["variables"])
        self.assertEqual(doc["modules"]["sub"]["variables"]["y"]["description"], DESC)
        self.assertEqual(state.bindings[0]["ports"], {self.ports["x"]: "x", self.ports["y"]: "y"})
        self.assertEqual(doc, committed["payload"]["doc"])
        self.assertEqual(path.read_bytes(), file_before)
        self.assertFalse((self.root / "live.json.subgraphs.json").exists())

    def test_live_prepare_rejects_split_without_mutation(self):
        state, path = self._state(_target(root_reader=True), "live_split.json")
        before, file_before = self._snap(state), path.read_bytes()
        engine, body = LiveCommands(state), self._body(["sub"])
        preview = engine.prepare("insert.preview", body, 0)["preview"]
        self.assertFalse(preview["canApply"])
        self._split(preview["errors"])
        prepared = engine.prepare("insert.apply", {**body, "expected": preview["token"]}, 0)
        self.assertFalse(prepared["ok"], prepared)
        self.assertEqual(prepared["status"], "rejected")
        self._split(prepared["errors"])
        self.assertEqual(self._snap(state), before)
        self.assertEqual(path.read_bytes(), file_before)
