"""TDD tests for the cross-process subgraph library store (Task 3)."""

from __future__ import annotations

import copy
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from vari_ai import subgraph_ports as sp
from vari_ai import subgraph_store as store

ROOT = Path(__file__).resolve().parents[1]
MOD = "mod_" + "1" * 12


def _model(inputs, outputs):
    variables = {name: {"dtype": "float32"} for name in [*inputs, *outputs]}
    block = {
        "variables": {},
        "modules": {"leaf": {"op": "Fake", "inputs": list(inputs), "outputs": list(outputs)}},
    }
    return {"version": 2, "variables": variables, "modules": {"block": block}}


def _definition(inputs, outputs, *, seed="s1", previous=None, port_map=None,
                input_order=None, output_order=None, names=None, dependencies=None):
    snap = sp.build_snapshot(_model(inputs, outputs), [], "block")
    cands = snap["candidates"]
    args = {}
    for list_key, direction, order in (("inputs", "input", input_order),
                                       ("outputs", "output", output_order)):
        default = [c["key"] for c in cands if c["direction"] == direction]
        keys = default if order is None else order
        args[list_key] = [{"key": k, "name": (names or {}).get(k, k)} for k in keys]
    iface = sp.build_interface(cands, seed=seed, previous_ports=previous,
                               port_map=port_map or {}, **args)
    definition = {
        "snapshot": snap["snapshot"],
        "interface": iface["interface"],
        "dependencies": list(dependencies or []),
        "ops": [{"name": "Fake", "fingerprint": "sha256:" + "a" * 64}],
    }
    return {
        "definition": definition,
        "interface": iface["interface"],
        "semantic": sp.semantic_digest(definition, iface["port_origins"]),
        "definitionDigest": sp.definition_digest(definition),
    }


def _ids(interface):
    return {p["name"]: p["portId"] for k in ("inputs", "outputs") for p in interface[k]}


def _by_keys(interface, input_keys, output_keys):
    ids = {key: port["portId"] for key, port in zip(input_keys, interface["inputs"])}
    ids.update({key: port["portId"] for key, port in zip(output_keys, interface["outputs"])})
    return ids


def _origins(interface, previous):
    prev = {}
    if previous:
        for list_key, direction in (("inputs", "input"), ("outputs", "output")):
            for port in previous[list_key]:
                prev[port["portId"]] = direction
    out = {}
    for list_key, direction in (("inputs", "input"), ("outputs", "output")):
        for port in interface[list_key]:
            out[port["portId"]] = port["portId"] if prev.get(port["portId"]) == direction else None
    return out


def _records(definitions):
    records, previous = [], None
    for index, definition in enumerate(definitions):
        record = {
            "version": index + 1,
            "definitionDigest": sp.definition_digest(definition),
            "semanticDigest": sp.semantic_digest(definition, _origins(definition["interface"], previous)),
            "snapshot": copy.deepcopy(definition["snapshot"]),
            "interface": copy.deepcopy(definition["interface"]),
            "dependencies": copy.deepcopy(definition["dependencies"]),
            "ops": copy.deepcopy(definition["ops"]),
        }
        records.append(record)
        previous = definition["interface"]
    return records


def _library(definitions, module_id=MOD, name="Alpha", category="cat"):
    return {"version": 1, "modules": [{"moduleId": module_id, "name": name,
                                      "category": category, "versions": _records(definitions)}]}


def _publish(root, module_id, result, *, expected_latest, name="Alpha", category="cat",
             expected_digest=None, expected_semantic=None):
    return store.publish_version(
        root, module_id=module_id, expected_latest=expected_latest,
        expected_digest=result["definitionDigest"] if expected_digest is None else expected_digest,
        expected_semantic=result["semantic"] if expected_semantic is None else expected_semantic,
        build=lambda _library: {"moduleName": name, "category": category,
                                "definition": copy.deepcopy(result["definition"]),
                                "semanticDigest": result["semantic"]},
    )


def _error_codes(exc):
    return [item["code"] for item in exc.issues]


class DefaultLibraryDirTests(unittest.TestCase):
    def test_default_library_dir_uses_env_or_user_data(self):
        with mock.patch.dict(os.environ, {"VARI_AI_LIBRARY_DIR": "C:/custom/lib"}, clear=True):
            self.assertEqual(store.default_library_dir(), Path("C:/custom/lib"))
        home = Path("C:/Users/tester")
        with mock.patch.object(store.Path, "home", return_value=home):
            with mock.patch.object(store.sys, "platform", "win32"), mock.patch.dict(
                    os.environ, {"LOCALAPPDATA": "C:/Local"}, clear=True):
                self.assertEqual(store.default_library_dir(), Path("C:/Local/VariAI/subgraphs"))
            with mock.patch.object(store.sys, "platform", "win32"), mock.patch.dict(os.environ, {}, clear=True):
                self.assertEqual(store.default_library_dir(), home / "AppData/Local/VariAI/subgraphs")
            with mock.patch.object(store.sys, "platform", "darwin"), mock.patch.dict(os.environ, {}, clear=True):
                self.assertEqual(store.default_library_dir(),
                                 home / "Library/Application Support/VariAI/subgraphs")
            with mock.patch.object(store.sys, "platform", "linux"), mock.patch.dict(
                    os.environ, {"XDG_DATA_HOME": "C:/xdg"}, clear=True):
                self.assertEqual(store.default_library_dir(), Path("C:/xdg/vari-ai/subgraphs"))
            with mock.patch.object(store.sys, "platform", "linux"), mock.patch.dict(os.environ, {}, clear=True):
                self.assertEqual(store.default_library_dir(), home / ".local/share/vari-ai/subgraphs")


class LibraryValidationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "library"
        self.v1 = _definition(["a", "x"], ["z", "y"], seed="s1")
        old = _ids(self.v1["interface"])
        self.v2 = _definition(
            ["a", "x", "gain"], ["z", "y"], seed="s2", previous=self.v1["interface"],
            port_map={key: old[key] for key in ("a", "x", "z", "y")},
            input_order=["x", "a", "gain"], output_order=["y", "z"],
            names={"y": "Y2", "z": "Z"},
        )
        self.valid = _library([self.v1["definition"], self.v2["definition"]])
        self.assertEqual(self.valid["modules"][0]["versions"][0]["definitionDigest"],
                         self.v1["definitionDigest"])
        self.assertEqual(self.valid["modules"][0]["versions"][1]["semanticDigest"],
                         self.v2["semantic"])
        self.assertTrue(all("version" in v for v in self.valid["modules"][0]["versions"]))

    def _with(self, mutate):
        library = copy.deepcopy(self.valid)
        mutate(library)
        return library

    def _assert_rejected(self, library, code=None):
        with self.assertRaises(sp.SubgraphError) as ctx:
            store.validate_library(library)
        if code is not None:
            self.assertIn(code, _error_codes(ctx.exception), ctx.exception.issues)
        return ctx.exception

    def test_roundtrip_atomic_write_and_strict_validation(self):
        store.validate_library(self.valid)
        store.write_library(self.root, self.valid)
        path = self.root / "library.json"
        text = path.read_text(encoding="utf-8")
        self.assertEqual(text, sp.canonical_json(self.valid) + "\n")
        self.assertFalse((self.root / "library.json.tmp").exists())
        self.assertEqual(store.load_library(self.root), self.valid)
        self.assertEqual(store.load_library(Path(self.tmp.name) / "missing"),
                         {"version": 1, "modules": []})

        # Same-direction inheritance keeps old ids even when renamed/reordered.
        old = _ids(self.v1["interface"])
        inputs = [p["portId"] for p in self.v2["interface"]["inputs"]]
        outputs = [p["portId"] for p in self.v2["interface"]["outputs"]]
        self.assertEqual(inputs[:2], [old["x"], old["a"]])
        self.assertEqual(outputs, [old["y"], old["z"]])
        self.assertNotIn(inputs[2], set(old.values()))
        self.assertEqual([p["name"] for p in self.v2["interface"]["outputs"]], ["Y2", "Z"])

        def tamper_digest(lib):
            lib["modules"][0]["versions"][1]["definitionDigest"] = "0" * 64

        def tamper_semantic(lib):
            lib["modules"][0]["versions"][1]["semanticDigest"] = "0" * 64

        def change_version(lib):
            lib["modules"][0]["versions"][1]["version"] = 3

        def swap_placeholders(lib):
            ports = lib["modules"][0]["versions"][0]["interface"]["inputs"]
            ports[0]["placeholder"], ports[1]["placeholder"] = ports[1]["placeholder"], ports[0]["placeholder"]

        def swap_uses(lib):
            ports = lib["modules"][0]["versions"][0]["interface"]["inputs"]
            ports[0]["uses"], ports[1]["uses"] = ports[1]["uses"], ports[0]["uses"]

        def swap_both(lib):
            swap_placeholders(lib)
            swap_uses(lib)

        def drop_ops(lib):
            del lib["modules"][0]["versions"][1]["ops"]

        def wrong_ops(lib):
            lib["modules"][0]["versions"][1]["ops"] = []

        def gap(lib):
            lib["modules"][0]["versions"] = [lib["modules"][0]["versions"][1]]

        def two_unsorted(lib):
            second = copy.deepcopy(lib["modules"][0])
            second["moduleId"], second["name"] = "mod_" + "2" * 12, "Beta"
            lib["modules"] = [second, lib["modules"][0]]

        def duplicate_name(lib):
            second = copy.deepcopy(lib["modules"][0])
            second["moduleId"] = "mod_" + "2" * 12
            lib["modules"] = [lib["modules"][0], second]

        def bad_module(lib):
            lib["modules"][0]["moduleId"] = "mod_bad"

        def unknown_module_field(lib):
            lib["modules"][0]["extra"] = 1

        def empty_versions(lib):
            lib["modules"][0]["versions"] = []

        cases = [
            ("library-version", lambda lib: lib.update(version=2)),
            ("unknown-field", lambda lib: lib.update(extra=1)),
            ("unknown-field", lambda lib: lib["modules"][0].update(extra=1)),
            ("library-order", two_unsorted),
            ("duplicate-module-name", duplicate_name),
            ("module-id", bad_module),
            ("version-sequence", change_version),
            ("version-sequence", gap),
            ("version-sequence", empty_versions),
            ("definition-digest", tamper_digest),
            ("semantic-digest", tamper_semantic),
            ("uses", swap_placeholders),
            ("uses", swap_uses),
            ("definition-digest", swap_both),
            ("missing", drop_ops),
            ("ops-mismatch", wrong_ops),
        ]
        for expected, mutate in cases:
            with self.subTest(expected=expected, mutate=getattr(mutate, "__name__", "")):
                self._assert_rejected(self._with(mutate), expected)

        # Direction change may not reuse an old port id.
        first = _definition(["a"], ["z"], seed="d1")
        second = _definition(["q"], ["a"], seed="d2")
        changed = copy.deepcopy(second["definition"])
        old_input_id = first["interface"]["inputs"][0]["portId"]
        changed["interface"]["outputs"][0]["portId"] = old_input_id
        self._assert_rejected(_library([first["definition"], changed]), "port-direction")

        # A fresh port id may not collide with an id from an earlier version.
        v1 = _definition(["a"], ["z"], seed="g1")
        z_id = v1["interface"]["outputs"][0]["portId"]
        v2 = _definition(["q"], ["z"], seed="g2", previous=v1["interface"], port_map={"z": z_id})
        v3 = _definition(["a"], ["z"], seed="g3", previous=v2["interface"], port_map={"z": z_id})
        reused = copy.deepcopy(v3["definition"])
        reused["interface"]["inputs"][0]["portId"] = v1["interface"]["inputs"][0]["portId"]
        self._assert_rejected(_library([v1["definition"], v2["definition"], reused]),
                              "port-id-history")

        # Write failure leaves the previous file intact and no .tmp behind.
        before = path.read_bytes()
        store.validate_library(self.valid)
        with mock.patch.object(store.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                store.write_library(self.root, self.valid)
        self.assertEqual(path.read_bytes(), before)
        self.assertFalse((self.root / "library.json.tmp").exists())

        # Unreadable / corrupt files are reported as library-unavailable first.
        corrupt = Path(self.tmp.name) / "corrupt"
        corrupt.mkdir()
        (corrupt / "library.json").write_text("{not json", encoding="utf-8")
        with self.assertRaises(sp.SubgraphError) as ctx:
            store.load_library(corrupt)
        self.assertEqual(ctx.exception.issues[0]["code"], "library-unavailable")
        bad = copy.deepcopy(self.valid)
        bad["version"] = 9
        (corrupt / "library.json").write_text(json.dumps(bad), encoding="utf-8")
        with self.assertRaises(sp.SubgraphError) as ctx:
            store.load_library(corrupt)
        self.assertEqual(ctx.exception.issues[0]["code"], "library-unavailable")

    def test_publish_v1_v2_metadata_and_cas_conflict_and_idempotent_duplicate(self):
        r1 = _publish(self.root, MOD, self.v1, expected_latest=0)
        self.assertTrue(r1["created"])
        self.assertFalse(r1["duplicate"])
        self.assertEqual(r1["version"]["version"], 1)
        self.assertEqual(r1["module"]["moduleId"], MOD)
        self.assertEqual(len(r1["module"]["versions"]), 1)
        v1_snapshot = copy.deepcopy(r1["version"]["snapshot"])
        self.assertEqual(store.load_library(self.root), r1["library"])

        r2 = _publish(self.root, MOD, self.v2, expected_latest=1)
        self.assertTrue(r2["created"])
        self.assertEqual(r2["version"]["version"], 2)
        self.assertEqual([v["version"] for v in r2["module"]["versions"]], [1, 2])
        self.assertEqual(r2["module"]["versions"][0]["snapshot"], v1_snapshot)
        self.assertEqual(r2["module"]["versions"][0]["definitionDigest"], self.v1["definitionDigest"])

        # Same semantic content rebuilt for the next attempt is an idempotent duplicate:
        # new port ids are ignored, stale expected values do not reject, metadata only.
        old = _by_keys(self.v2["interface"], ["x", "a", "gain"], ["y", "z"])
        retry = _definition(
            ["a", "x", "gain"], ["z", "y"], seed="retry", previous=self.v2["interface"],
            port_map={key: old[key] for key in ("a", "x", "z", "y")},
            input_order=["x", "a", "gain"], output_order=["y", "z"],
            names={"y": "Y2", "z": "Z"},
        )
        self.assertEqual(retry["semantic"], self.v2["semantic"])
        self.assertNotEqual(retry["definitionDigest"], self.v2["definitionDigest"])
        dup = _publish(self.root, MOD, retry, expected_latest=1, expected_digest="0" * 64,
                       expected_semantic="0" * 64, name="AlphaRenamed", category="other")
        self.assertFalse(dup["created"])
        self.assertTrue(dup["duplicate"])
        self.assertEqual(dup["version"]["version"], 2)
        self.assertEqual(dup["version"]["definitionDigest"], self.v2["definitionDigest"])
        self.assertEqual(len(dup["module"]["versions"]), 2)
        self.assertEqual((dup["module"]["name"], dup["module"]["category"]), ("AlphaRenamed", "other"))
        self.assertEqual(store.load_library(self.root), dup["library"])
        store.validate_library(dup["library"])

        # Stale expected_latest with a different semantic candidate is a conflict and
        # leaves the library bytes untouched.
        latest = dup["module"]["versions"][-1]["interface"]
        latest_ids = _by_keys(latest, ["x", "a", "gain"], ["y", "z"])
        v3 = _definition(
            ["a", "x", "extra"], ["z", "y"], seed="v3", previous=latest,
            port_map={key: latest_ids[key] for key in ("a", "x", "z", "y")},
            input_order=["x", "a", "extra"], output_order=["y", "z"],
            names={"y": "Y2", "z": "Z"},
        )
        path = self.root / "library.json"
        before = path.read_bytes()
        with self.assertRaises(sp.SubgraphError) as ctx:
            _publish(self.root, MOD, v3, expected_latest=1, name="AlphaRenamed", category="other")
        self.assertIn("publish-conflict", _error_codes(ctx.exception))
        self.assertEqual(path.read_bytes(), before)

        # Correct latest but stale preview digests -> stale-preview, nothing written.
        with self.assertRaises(sp.SubgraphError) as ctx:
            _publish(self.root, MOD, v3, expected_latest=2, expected_semantic="0" * 64,
                     name="AlphaRenamed", category="other")
        self.assertEqual(ctx.exception.issues[0]["code"], "stale-preview")
        self.assertEqual(path.read_bytes(), before)

        # A malformed candidate (missing ops) is rejected before any write.
        broken = copy.deepcopy(v3)
        del broken["definition"]["ops"]
        with self.assertRaises(sp.SubgraphError):
            _publish(self.root, MOD, broken, expected_latest=2, name="AlphaRenamed", category="other")
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), dup["library"])

    def test_dependencies_must_exist_match_and_be_acyclic(self):
        a = _definition(["a"], ["z"], seed="a1")
        mid_a = "mod_" + "a" * 12
        ra = _publish(self.root, mid_a, a, expected_latest=0, name="A")
        dep_ok = [{"moduleId": mid_a, "version": 1, "definitionDigest": ra["version"]["definitionDigest"]}]
        b = _definition(["a"], ["z"], seed="b1", dependencies=dep_ok)
        mid_b = "mod_" + "b" * 12
        rb = _publish(self.root, mid_b, b, expected_latest=0, name="B")
        library = rb["library"]
        store.validate_library(library)
        self.assertEqual(store.check_dependencies(library, dep_ok, module_id=mid_b), [])

        cases = [
            ([{"moduleId": "mod_" + "f" * 12, "version": 1, "definitionDigest": "a" * 64}],
             "dependency-missing"),
            ([{"moduleId": mid_a, "version": 9, "definitionDigest": "a" * 64}], "dependency-missing"),
            ([{"moduleId": mid_a, "version": 1, "definitionDigest": "b" * 64}], "dependency-mismatch"),
        ]
        for deps, code in cases:
            with self.subTest(code=code):
                self.assertIn(code, [i["code"] for i in store.check_dependencies(library, deps)])

        # A library whose dependency digest does not match the referenced version.
        bad_dep = copy.deepcopy(dep_ok[0])
        bad_dep["definitionDigest"] = "b" * 64
        b_bad = _definition(["a"], ["z"], seed="b1", dependencies=[bad_dep])
        bad_library = {"version": 1, "modules": [
            {"moduleId": mid_a, "name": "A", "category": "cat",
             "versions": _records([a["definition"]])},
            {"moduleId": mid_b, "name": "B", "category": "cat",
             "versions": _records([b_bad["definition"]])},
        ]}
        with self.assertRaises(sp.SubgraphError) as ctx:
            store.validate_library(bad_library)
        self.assertIn("dependency-mismatch", _error_codes(ctx.exception))

        # Synthetic graph checks: cycles and dependency depth limit.
        ids = ["mod_" + x * 12 for x in "abc"]
        digests = [x * 64 for x in "abc"]
        cyclic = {"version": 1, "modules": [
            {"moduleId": ids[0], "versions": [{"version": 1, "definitionDigest": digests[0],
             "dependencies": [{"moduleId": ids[1], "version": 1, "definitionDigest": digests[1]}]}]},
            {"moduleId": ids[1], "versions": [{"version": 1, "definitionDigest": digests[1],
             "dependencies": [{"moduleId": ids[0], "version": 1, "definitionDigest": digests[0]}]}]},
        ]}
        cyc = store.check_dependencies(cyclic, cyclic["modules"][0]["versions"][0]["dependencies"],
                                       module_id=ids[0])
        self.assertIn("dependency-cycle", [i["code"] for i in cyc])

        chain = []
        for number in range(1, 34):
            mid = f"mod_{number:012x}"
            deps = [] if number == 1 else [{
                "moduleId": f"mod_{number - 1:012x}", "version": 1,
                "definitionDigest": f"{number - 1:064x}"}]
            chain.append({"moduleId": mid, "versions": [{"version": 1,
                           "definitionDigest": f"{number:064x}", "dependencies": deps}]})
        deep = {"version": 1, "modules": chain}
        too_deep = store.check_dependencies(deep, chain[-1]["versions"][0]["dependencies"],
                                            module_id=chain[-1]["moduleId"])
        self.assertIn("limit-dependency-depth", [i["code"] for i in too_deep])
        allowed = store.check_dependencies(deep, chain[-2]["versions"][0]["dependencies"],
                                           module_id=chain[-2]["moduleId"])
        self.assertNotIn("limit-dependency-depth", [i["code"] for i in allowed])

    def test_lock_blocks_other_process_and_concurrent_publish_has_one_winner(self):
        env = os.environ.copy()
        env["PYTHONPATH"] = str(ROOT / "src")
        env["PYTHONIOENCODING"] = "utf-8"
        holder = (
            "import sys, time\n"
            "from pathlib import Path\n"
            "from vari_ai.subgraph_store import library_lock\n"
            "root, marker = Path(sys.argv[1]), Path(sys.argv[2])\n"
            "with library_lock(root):\n"
            "    marker.write_text(\"held\", encoding=\"utf-8\")\n"
            "    time.sleep(float(sys.argv[3]))\n"
            "    (marker.parent / \"released\").write_text(\"yes\", encoding=\"utf-8\")\n"
        )
        marker = Path(self.tmp.name) / "lock-marker"
        proc = subprocess.Popen([sys.executable, "-c", holder, str(self.root), str(marker), "1.2"],
                                cwd=str(ROOT), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True)
        try:
            deadline = time.monotonic() + 15
            while not marker.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(marker.exists(), "lock holder did not start")
            start = time.monotonic()
            with mock.patch.object(store, "LOCK_TIMEOUT_SECONDS", 0.2):
                with self.assertRaises(sp.SubgraphError) as ctx:
                    with store.library_lock(self.root):
                        pass
            self.assertEqual(ctx.exception.issues[0]["code"], "io")
            self.assertLess(time.monotonic() - start, 3.0)
            out, err = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, f"holder failed: {out} {err}")
            self.assertTrue((marker.parent / "released").exists())
            with store.library_lock(self.root):
                pass
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

        # Two processes publishing with the same expected_latest: exactly one wins.
        racer = (
            "import json, sys\n"
            "from pathlib import Path\n"
            "from vari_ai import subgraph_ports as sp\n"
            "from vari_ai import subgraph_store as store\n"
            "payload = json.loads(Path(sys.argv[1]).read_text(encoding=\"utf-8\"))\n"
            "root, out = Path(sys.argv[2]), Path(sys.argv[3])\n"
            "def build(lib):\n"
            "    return {\"moduleName\": payload[\"name\"], \"category\": \"race\",\n"
            "            \"definition\": payload[\"definition\"], \"semanticDigest\": payload[\"semantic\"]}\n"
            "try:\n"
            "    res = store.publish_version(root, module_id=payload[\"moduleId\"], expected_latest=0,\n"
            "        expected_digest=payload[\"definitionDigest\"], expected_semantic=payload[\"semantic\"], build=build)\n"
            "    out.write_text(json.dumps({\"ok\": True, \"created\": res[\"created\"]}), encoding=\"utf-8\")\n"
            "except sp.SubgraphError as exc:\n"
            "    out.write_text(json.dumps({\"ok\": False, \"issues\": exc.issues}), encoding=\"utf-8\")\n"
        )
        race_root = Path(self.tmp.name) / "race"
        payloads, outputs, procs = [], [], []
        for index, definition in enumerate([
            _definition(["a", "x"], ["z", "y"], seed="race1"),
            _definition(["a"], ["z"], seed="race2"),
        ]):
            payload = Path(self.tmp.name) / f"race-{index}.json"
            out = Path(self.tmp.name) / f"race-out-{index}.json"
            payload.write_text(json.dumps({"moduleId": MOD, "name": "Race",
                                           **definition}), encoding="utf-8")
            payloads.append(payload)
            outputs.append(out)
            procs.append(subprocess.Popen([sys.executable, "-c", racer, str(payload), str(race_root), str(out)],
                                          cwd=str(ROOT), env=env, stdout=subprocess.PIPE,
                                          stderr=subprocess.PIPE, text=True))
        results = []
        for proc, out in zip(procs, outputs):
            stdout, stderr = proc.communicate(timeout=30)
            self.assertEqual(proc.returncode, 0, f"racer failed: {stdout} {stderr}")
            results.append(json.loads(out.read_text(encoding="utf-8")))
        winners = [r for r in results if r.get("ok") and r.get("created")]
        losers = [r for r in results if not r.get("ok")]
        self.assertEqual(len(winners), 1, results)
        self.assertEqual(len(losers), 1, results)
        self.assertEqual(losers[0]["issues"][0]["code"], "publish-conflict")
        stored = store.load_library(race_root)
        store.validate_library(stored)
        self.assertEqual(len(stored["modules"]), 1)
        self.assertEqual(len(stored["modules"][0]["versions"]), 1)
        self.assertIn(stored["modules"][0]["versions"][0]["definitionDigest"],
                      {d["definitionDigest"] for d in [
                          _definition(["a", "x"], ["z", "y"], seed="race1"),
                          _definition(["a"], ["z"], seed="race2")]})

    def test_update_module_meta_and_name_collision(self):
        mid_a = "mod_" + "a" * 12
        mid_b = "mod_" + "b" * 12
        a = _definition(["a"], ["z"], seed="m1")
        b = _definition(["a"], ["z"], seed="m2")
        _publish(self.root, mid_a, a, expected_latest=0, name="Alpha", category="cat")
        _publish(self.root, mid_b, b, expected_latest=0, name="Beta", category="cat")
        path = self.root / "library.json"

        changed = store.update_module_meta(self.root, mid_a, name="AlphaRenamed", category="newcat")
        self.assertEqual((changed["name"], changed["category"]), ("AlphaRenamed", "newcat"))
        self.assertEqual(len(changed["versions"]), 1)
        loaded = store.load_library(self.root)
        self.assertEqual([(m["name"], m["category"]) for m in loaded["modules"]],
                         [("Beta", "cat"), ("AlphaRenamed", "newcat")])

        before = path.read_bytes()
        with self.assertRaises(sp.SubgraphError) as ctx:
            store.update_module_meta(self.root, mid_b, name="AlphaRenamed")
        self.assertIn("module-exists", _error_codes(ctx.exception))
        self.assertEqual(path.read_bytes(), before)
        with self.assertRaises(sp.SubgraphError) as ctx:
            store.update_module_meta(self.root, "mod_" + "f" * 12, name="Ghost")
        self.assertEqual(ctx.exception.issues[0]["code"], "module-not-found")
        for kwargs in ({"name": ""}, {"name": "x" * 81}, {"category": "c" * 41}):
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(sp.SubgraphError):
                    store.update_module_meta(self.root, mid_a, **kwargs)
        self.assertEqual(path.read_bytes(), before)

        # New-module retry with the same name and semantic content is idempotent:
        # no third module is created and the existing module is returned.
        mid_c = "mod_" + "c" * 12
        retry = _definition(["a"], ["z"], seed="m1-again")
        self.assertEqual(retry["semantic"], a["semantic"])
        dup = _publish(self.root, mid_c, retry, expected_latest=0, name="Beta", category="cat")
        self.assertTrue(dup["duplicate"])
        self.assertFalse(dup["created"])
        self.assertEqual(dup["module"]["moduleId"], mid_b)
        self.assertEqual(len(store.load_library(self.root)["modules"]), 2)


if __name__ == "__main__":
    unittest.main()
