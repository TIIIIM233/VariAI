"""Isolated tests for desktop.catalog_refresh.refresh_catalog (task-137)."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(_ROOT), str(_ROOT / "src")]

from desktop import catalog_refresh as refresh_mod  # noqa: E402
from desktop.catalog_refresh import refresh_catalog  # noqa: E402
from vari_ai import module as module_mod, shape_ops as shape_mod  # noqa: E402
from vari_ai.app import subgraph_service  # noqa: E402
from vari_ai.app.catalog import catalog  # noqa: E402
from vari_ai.app.op_store import ops_path  # noqa: E402
from vari_ai.app.server import AppState  # noqa: E402
from vari_ai.errors import DocumentError  # noqa: E402
from vari_ai.module import Module, registered  # noqa: E402
from vari_ai.shape_ops import install_shape_op, installed_shape_ops, parse_shape_op  # noqa: E402

W1 = {"width": {"type": "int", "min": 1, "default": 2, "description": "旧宽"}}
W2 = {"width": {"type": "int", "min": 1, "default": 3, "description": "新宽"}}
WIDTH = {"width": 5}


def _v(shape=None):
    return {"dtype": "float32", **({"shape": shape} if shape else {})}


def _use(op, ins, out, **extra):
    return {"op": op, "inputs": ins, "outputs": [out], **extra}


def _doc(*entries):
    return json.dumps({"version": 1, "ops": list(entries)}, ensure_ascii=False)


def _entry(name, body="return x[:-1]", *, description=None, defs=None, params="x"):
    return {
        "name": name,
        "source": f"def {name}({params}):\n    {body}\n",
        **({} if description is None else {"description": description}),
        **({} if defs is None else {"paramDefs": defs}),
    }


def _resize(body="return (x[0], width)", *, description="旧说明", defs=None):
    return _entry("RefillResize", body, description=description, defs=W1 if defs is None else defs)


class Base(unittest.TestCase):
    def setUp(self):
        self._saved = (dict(shape_mod._INSTALLED), dict(module_mod._REGISTRY))
        tmp = tempfile.TemporaryDirectory(prefix="variai-refresh-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "model.json"
        self.ops = ops_path(self.path)
        self.lib = self.root / "library"
        self.lib.mkdir()
        env = mock.patch.dict(
            os.environ,
            {"LOCALAPPDATA": str(self.root / "local"), "VARI_AI_LIBRARY_DIR": str(self.lib)},
        )
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(self._restore)

    def _restore(self):
        for target, saved in ((shape_mod._INSTALLED, self._saved[0]), (module_mod._REGISTRY, self._saved[1])):
            target.clear()
            target.update(saved)

    def model(self, obj):
        self.path.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")

    def write(self, *entries):
        self.ops.write_text(_doc(*entries), encoding="utf-8")

    def state(self):
        return AppState(self.path, library_dir=self.lib)

    def files(self):
        return {
            p.relative_to(self.root).as_posix(): (p.read_bytes(), p.stat().st_mtime_ns)
            for p in sorted(self.root.rglob("*"))
            if p.is_file()
        }

    def snap(self, state):
        return (
            state.ops,
            state.document,
            state.shapes,
            state.scope_shapes,
            state.text,
            dict(shape_mod._INSTALLED),
            dict(module_mod._REGISTRY),
            catalog(),
        )

    def unchanged(self, state, s):
        self.assertIs(state.ops, s[0])
        self.assertIs(state.document, s[1])
        self.assertEqual(
            (
                state.shapes,
                state.scope_shapes,
                state.text,
                dict(shape_mod._INSTALLED),
                dict(module_mod._REGISTRY),
                catalog(),
            ),
            s[2:],
        )


class CatalogRefreshTests(Base):
    def test_modified_used_definition_refreshes_description_params_and_shapes(self):
        self.model({
            "version": 2,
            "variables": {"x": _v(["B", "N"]), "y": _v(), "z": _v()},
            "modules": {
                "p": _use("RefillResize", ["x"], "y", params=WIDTH),
                "q": _use("RefillResize", ["x"], "z"),
                "g": {
                    "variables": {"gx": _v(["B", "N"]), "gy": _v()},
                    "modules": {"s": _use("RefillResize", ["gx"], "gy", params=WIDTH)},
                },
            },
        })
        self.write(_resize())
        state = self.state()
        self.assertIsNot(state.ops["RefillResize"], installed_shape_ops()["RefillResize"])
        payload = json.loads(state.text)
        payload["variables"]["w"] = _v()
        payload["modules"]["p"]["params"]["width"] = 7
        payload["modules"]["r"] = _use("RefillResize", ["x"], "w", params={"width": 9})
        state.replace(payload)
        text, disk = state.text, self.path.read_bytes()
        bindings, saved = state.bindings, state.saved_model_digest
        (self.root / "model.layout.json").write_bytes(b"not a layout")
        old_class = registered()["RefillResize"]
        self.write(_resize(description="仅更新说明"))
        files = self.files()
        first = refresh_catalog(state)
        self.assertEqual(set(first), {"ok", "ops", "shapes", "scope_shapes", "library"})
        self.assertEqual({e["op"]: e for e in first["ops"]}["RefillResize"]["description"], "仅更新说明")
        self.assertEqual((state.shapes["y"], state.shapes["w"]), (["B", 7], ["B", 9]))
        self.assertIsNot(registered()["RefillResize"], old_class)
        self.assertEqual((state.text, state.document.dump(), self.path.read_bytes(), self.files()), (text, text, disk, files))
        self.write(_resize("return (x[0], width * 2)", description="新说明", defs=W2))
        files = self.files()
        result = refresh_catalog(state)
        self.assertEqual([state.shapes[k] for k in ("y", "z", "w")], [["B", 14], ["B", 6], ["B", 18]])
        self.assertEqual((state.scope_shapes["g"]["gy"], state.scope_shapes[""]), (["B", 10], state.shapes))
        entry = {e["op"]: e for e in result["ops"]}["RefillResize"]
        self.assertEqual((entry["description"], entry["paramDefs"]), ("新说明", W2))
        self.assertIn("width * 2", state.ops["RefillResize"].source)
        self.assertTrue(state.bindings is bindings and state.saved_model_digest == saved)
        self.assertEqual((state.text, state.document.dump(), self.path.read_bytes(), self.files()), (text, text, disk, files))

    def test_bad_incompatible_restricted_missing_and_dump_cases_roll_back(self):
        self.model({
            "version": 2,
            "variables": {"x": _v(["B", "N"]), "y": _v()},
            "modules": {"leaf": _use("RefillGuard", ["x"], "y")},
        })
        self.write(_entry("RefillGuard", "return x[:-1]", description="保留说明"))
        state = self.state()
        snap = self.snap(state)
        old_op, old_class = shape_mod._INSTALLED["RefillGuard"], module_mod._REGISTRY["RefillGuard"]
        g = "RefillGuard"
        half, broken = _entry("RefillHalf", "return x"), _entry("RefillBroken", "return x[0] + 1")
        marker = self.root / "executed.txt"
        evil = [
            "def RefillEvil(x):\n    import os\n    return x\n",
            "def RefillEvil(x):\n    return __import__(\"os\").system(\"echo pwned\")\n",
            f"def RefillEvil(x):\n    return open({marker.as_posix()!r}, \"w\")\n",
            "def RefillEvil(x):\n    return x.__class__\n",
        ]
        cases = [
            "{",
            _doc(half, broken),
            json.dumps({"version": 1, "ops": [{**half, "description": None}]}),
            _doc(_entry(g, "return x", params="x, extra")),
            _doc(_entry(g, "return (x[0], width)", defs={"width": {"type": "int"}})),
            _doc(),
        ]
        cases += [_doc({"name": "RefillEvil", "source": s}) for s in evil]
        for text in cases:
            with self.subTest(case=text[:64]):
                self.ops.write_text(text, encoding="utf-8")
                with self.assertRaises(DocumentError):
                    refresh_catalog(state)
                self.unchanged(state, snap)
                self.assertIs(shape_mod._INSTALLED[g], old_op)
                self.assertIs(module_mod._REGISTRY[g], old_class)
                self.assertNotIn("RefillHalf", installed_shape_ops())
                self.assertNotIn("RefillEvil", installed_shape_ops())
                self.assertFalse(marker.exists())
                self.assertEqual(self.ops.read_text(encoding="utf-8"), text)
        self.ops.unlink()
        with self.assertRaises(DocumentError) as raised:
            refresh_catalog(state)
        self.assertEqual(raised.exception.issues[0]["code"], "ops-missing")
        self.unchanged(state, snap)
        self.write(_entry(g, "return x[:-1]", description="新说明"))
        state.text = json.dumps(json.loads(state.text), ensure_ascii=False)
        with self.assertRaises(DocumentError) as raised:
            refresh_catalog(state)
        self.assertEqual(raised.exception.issues[0]["code"], "dump-changed")
        self.assertIs(state.document, snap[1])
        self.assertIs(shape_mod._INSTALLED[g], old_op)
        state.text = snap[4]
        self.write(_entry(g, "return x[:-1]", description="保留说明"))
        self.assertEqual(refresh_catalog(state)["shapes"]["y"], ["B"])

    def test_missing_sidecar_races_and_explicit_empty_array_semantics(self):
        self.model({
            "version": 2,
            "variables": {"x": _v(["B", "N"]), "a": _v(["B", "N"]), "y": _v()},
            "modules": {"leaf": _use("add", ["x", "a"], "y")},
        })
        self.write(_entry("RefillSpare", "return x", description="旧"))
        state = self.state()
        old_op = shape_mod._INSTALLED["RefillSpare"]
        vanish = lambda p: (self.ops.unlink(), {})[1]
        with mock.patch.object(refresh_mod.op_store, "load_ops", side_effect=vanish):
            with self.assertRaises(DocumentError) as raised:
                refresh_catalog(state)
        self.assertEqual(raised.exception.issues[0]["code"], "ops-missing")
        self.assertIs(shape_mod._INSTALLED["RefillSpare"], old_op)
        self.write(_entry("RefillSpare", "return x", description="旧"))
        self.ops.unlink()
        with self.assertRaises(DocumentError):
            refresh_catalog(state)
        self.assertIs(shape_mod._INSTALLED["RefillSpare"], old_op)
        self.write()
        result = refresh_catalog(state)
        self.assertEqual(state.ops, {})
        self.assertNotIn("RefillSpare", installed_shape_ops())
        self.assertNotIn("RefillSpare", {e["op"] for e in result["ops"]})
        self.assertEqual(state.shapes["y"], ["B", "N"])
        self.ops.unlink()
        self.assertEqual(refresh_catalog(state)["shapes"]["y"], ["B", "N"])
        self.assertFalse(self.ops.exists())

    def test_temporary_builtin_and_import_items_survive_and_conflict_rolls_back(self):
        install_shape_op(parse_shape_op(_entry("RefillTemp")["source"], check_registry=False))
        temp_op, temp_class = shape_mod._INSTALLED["RefillTemp"], module_mod._REGISTRY["RefillTemp"]
        probe = type(
            "RefillImportProbe",
            (Module,),
            {"__module__": __name__, "name": "RefillImportProbe", "infer": lambda self: None},
        )
        self.model({
            "version": 2,
            "variables": {"x": _v(["B", "N"]), "y": _v()},
            "modules": {"leaf": _use("RefillOwned", ["x"], "y")},
        })
        self.write(_entry("RefillOwned", "return x[:-1]", description="旧"))
        state = self.state()
        self.write(
            _entry("RefillOwned", "return (x[0], 2)", description="新"),
            _entry("RefillAdded", "return x"),
        )
        result = refresh_catalog(state)
        self.assertEqual((state.shapes["y"], set(state.ops)), (["B", 2], {"RefillOwned", "RefillAdded"}))
        self.assertIs(shape_mod._INSTALLED["RefillTemp"], temp_op)
        self.assertIs(module_mod._REGISTRY["RefillTemp"], temp_class)
        self.assertIs(module_mod._REGISTRY["RefillImportProbe"], probe)
        self.assertIn("add", registered())
        by_op = {e["op"]: e for e in result["ops"]}
        self.assertEqual(
            (by_op["RefillTemp"]["origin"], by_op["RefillImportProbe"]["origin"], by_op["RefillAdded"]["origin"]),
            ("shape", "module", "shape"),
        )
        after_ops, after_op = state.ops, shape_mod._INSTALLED["RefillOwned"]
        self.write(
            _entry("RefillOwned", "return (x[0], 2)", description="新"),
            _entry("RefillAdded", "return x"),
            _entry("RefillExtra", "return x"),
            _entry("RefillTemp", "return (x[0], 4)"),
        )
        with self.assertRaises(DocumentError) as raised:
            refresh_catalog(state)
        self.assertIn("op-exists", [i["code"] for i in raised.exception.issues])
        self.assertIs(state.ops, after_ops)
        self.assertIs(shape_mod._INSTALLED["RefillOwned"], after_op)
        self.assertNotIn("RefillExtra", registered())
        self.assertIs(shape_mod._INSTALLED["RefillTemp"], temp_op)
        self.assertIs(module_mod._REGISTRY["RefillImportProbe"], probe)

    def test_library_payload_refreshes_and_corrupt_library_degrades(self):
        self.model({
            "version": 2,
            "variables": {"x": _v(["B", "N"]), "a": _v(["B", "N"]), "y": _v(), "z": _v(), "out": _v()},
            "modules": {
                "s": _use("RefillResize", ["x"], "out", params=WIDTH),
                "block": {
                    "variables": {},
                    "modules": {
                        "add1": _use("add", ["x", "a"], "y"),
                        "mul1": _use("mul", ["x", "a"], "z"),
                    },
                },
            },
        })
        self.write(_resize())
        state = self.state()
        self.assertEqual(refresh_catalog(state)["library"], {"ok": True, "available": True, "warning": None, "modules": []})
        body = {"path": [], "name": "block", "moduleName": "Block", "category": "cat", "target": {"moduleId": None}}
        token = subgraph_service.publish_preview(state, body)["preview"]["token"]
        self.assertTrue(subgraph_service.publish(state, {**body, "expected": token})["created"])
        self.write(_resize("return (x[0], width * 2)", description="新说明", defs=W2))
        files = self.files()
        result = refresh_catalog(state)
        self.assertEqual(result["library"], subgraph_service.library_payload(state))
        self.assertEqual([m["name"] for m in result["library"]["modules"]], ["Block"])
        self.assertEqual((state.shapes["out"], self.files()), (["B", 10], files))
        (self.lib / "library.json").write_text("{", encoding="utf-8")
        files = self.files()
        result = refresh_catalog(state)
        self.assertEqual(
            (result["ok"], result["library"]["available"], result["library"]["modules"], bool(result["library"]["warning"])),
            (True, False, [], True),
        )
        self.assertEqual((state.shapes["out"], self.files()), (["B", 10], files))
