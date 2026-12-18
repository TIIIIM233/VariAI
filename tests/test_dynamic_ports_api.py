"""Dynamic shape-op ports through the server, catalog, preview and sidecar.

These tests use only temporary models and unique operator names.  They cover
the public HTTP contract, the normalized sidecar format, conflict identity,
preview responses, and real save/reopen inference for instances of one op
with different input/output counts.
"""

from __future__ import annotations

import copy
import json
import sys
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
for _entry in (str(ROOT), str(SRC)):
    if _entry not in sys.path:
        sys.path.insert(0, _entry)

from vari_ai.app.catalog import catalog  # noqa: E402
from vari_ai.app.op_store import (  # noqa: E402
    load_ops,
    ops_path,
    preview_op,
    register_op,
)
from vari_ai.app.server import create_server  # noqa: E402
from vari_ai import subgraph_ports as sp  # noqa: E402
from vari_ai.errors import DocumentError  # noqa: E402
from vari_ai.module import registered  # noqa: E402
from vari_ai.shape_ops import ShapeOpError, installed_shape_ops  # noqa: E402


DYN_IN = {"mode": "dynamic", "min": 1, "max": None}
DYN_OUT = {"mode": "dynamic", "min": 1, "max": None}
ONE_IN = {"mode": "fixed", "count": 1}


def _ports(inputs: dict, outputs: dict) -> dict:
    return {"inputs": inputs, "outputs": outputs}


def _src_dyn_dyn(name: str) -> str:
    return (
        f"def {name}(*inputs):\n"
        "    return [(input_count, sum(x[1] for x in inputs)) "
        "for _ in range(output_count)]\n"
    )


def _src_dyn_sum(name: str) -> str:
    return (
        f"def {name}(*inputs):\n"
        "    return (input_count, sum(x[1] for x in inputs))\n"
    )


def _src_fan(name: str) -> str:
    return f"def {name}(x):\n    return [x for _ in range(output_count)]\n"


def _src_pair(name: str) -> str:
    return f"def {name}(x):\n    return [x, x]\n"


def _src_match(name: str) -> str:
    return f"def {name}(*inputs):\n    return [x for x in inputs]\n"


def _src_width(name: str) -> str:
    return f"def {name}(x):\n    return [x for _ in range(n)]\n"


def _src_zero(name: str) -> str:
    return f"def {name}():\n    return (2, 3)\n"


def _src_old(name: str) -> str:
    return f"def {name}(x):\n    return x\n"


WIDTH_DEFS = {"n": {"type": "int", "min": 1, "max": 64, "default": 2}}
WIDE_DEFS = {"n": {"type": "int", "min": 0, "max": 100, "default": 2}}
REQUIRED_WIDE_DEFS = {"n": {"type": "int", "min": 0, "max": 100}}


class OpStorePortTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "model.json"
        self.ops = ops_path(self.path)

    def test_register_persists_normalized_ports_only_for_new_mode(self) -> None:
        name = "DpApiUnitDyn"
        source = _src_dyn_sum(name)
        ports = _ports(DYN_IN, {"mode": "fixed", "count": 1})
        op = register_op(self.ops, {}, source, ports=ports)
        self.assertEqual(op.ports, ports)
        self.assertEqual(op.params, ())
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(
            stored,
            {"version": 1, "ops": [
                {"name": name, "source": source, "ports": ports}
            ]},
        )
        loaded = load_ops(self.path)
        self.assertEqual(loaded[name], op)
        # Loading the identical new-mode definition again is idempotent.
        self.assertEqual(load_ops(self.path)[name].ports, ports)
        entry = next(item for item in catalog() if item["op"] == name)
        self.assertEqual(entry["ports"], ports)
        self.assertNotIn("origin", entry)

        old = "DpApiUnitOld"
        old_source = _src_old(old)
        old_op = register_op(self.ops, load_ops(self.path), old_source)
        self.assertIsNone(old_op.ports)
        payload = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(
            payload["ops"][1], {"name": old, "source": old_source}
        )
        self.assertNotIn("ports", payload["ops"][1])
        old_entry = next(item for item in catalog() if item["op"] == old)
        self.assertNotIn("ports", old_entry)

    def test_preview_op_returns_outputs_and_legacy_shape_stays_unchanged(self) -> None:
        name = "DpApiUnitPreview"
        source = _src_dyn_dyn(name)
        ports = _ports(DYN_IN, DYN_OUT)
        result = preview_op(
            source, ["8, 4", "8, 16"], ports=ports, output_count=2
        )
        self.assertEqual(result["name"], name)
        self.assertEqual(result["params"], [])
        self.assertEqual(result["outputs"], [[2, 20], [2, 20]])
        self.assertEqual(result["output"], [2, 20])

        legacy = preview_op(_src_old("DpApiUnitPreviewOld"), ["B, N"])
        self.assertEqual(
            legacy,
            {"name": "DpApiUnitPreviewOld", "params": ["x"], "output": ["B", "N"]},
        )
        self.assertNotIn("outputs", legacy)
        self.assertFalse(self.ops.exists())
        self.assertNotIn(name, installed_shape_ops())

    def test_register_port_param_output_persists_param_defs_and_ports(self) -> None:
        name = "DpApiUnitParam"
        source = _src_width(name)
        ports = _ports(ONE_IN, {"mode": "param", "name": "n"})
        op = register_op(
            self.ops, {}, source, param_defs=WIDTH_DEFS, description="重复",
            params={"n": 3}, ports=ports,
        )
        self.assertEqual(op.ports, ports)
        self.assertEqual(op.param_defs, WIDTH_DEFS)
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(
            stored["ops"][0],
            {
                "name": name,
                "source": source,
                "description": "重复",
                "paramDefs": WIDTH_DEFS,
                "ports": ports,
            },
        )
        loaded = load_ops(self.path)
        self.assertEqual(loaded[name].ports, ports)
        self.assertEqual(loaded[name].param_defs, WIDTH_DEFS)
        self.assertEqual(loaded[name], op)

    def test_param_output_register_validates_resolved_value_without_writing(self) -> None:
        name = "DpApiUnitParamGuard"
        source = _src_width(name)
        ports = _ports(ONE_IN, {"mode": "param", "name": "n"})
        # The declared range is wider than the real output count contract: an
        # explicit resolved value of 0 or 65 must still be rejected before any
        # sidecar bytes or installed definition exist.
        for value in (0, 65):
            with self.subTest(value=value):
                with self.assertRaises(ShapeOpError) as raised:
                    register_op(
                        self.ops, {}, source, param_defs=WIDE_DEFS,
                        ports=ports, params={"n": value},
                    )
                error = raised.exception
                self.assertEqual(error.code, "param")
                self.assertEqual(error.path, "params.n")
                self.assertFalse(self.ops.exists())
                self.assertNotIn(name, installed_shape_ops())
                self.assertNotIn(name, registered())

        # Both allowed boundary values register; instance values are preview
        # only and never enter the canonical sidecar entry.
        for value in (1, 64):
            with self.subTest(boundary=value):
                op_name = f"DpApiUnitParamBound{value}"
                op = register_op(
                    self.ops, load_ops(self.path), _src_width(op_name),
                    param_defs=WIDE_DEFS, ports=ports, params={"n": value},
                )
                self.assertEqual(op.ports, ports)
                stored = json.loads(self.ops.read_text(encoding="utf-8"))
                entry = next(e for e in stored["ops"] if e["name"] == op_name)
                self.assertEqual(entry["ports"], ports)
                self.assertEqual(entry["paramDefs"], WIDE_DEFS)
                self.assertNotIn("params", entry)
                self.assertEqual(load_ops(self.path)[op_name].ports, ports)

    def test_param_output_registration_keeps_omittable_and_old_mode(self) -> None:
        ports = _ports(ONE_IN, {"mode": "param", "name": "n"})
        # Required definitions remain registrable without instance values.
        required = "DpApiUnitParamRequired"
        op = register_op(
            self.ops, {}, _src_width(required),
            param_defs=REQUIRED_WIDE_DEFS, ports=ports,
        )
        self.assertEqual(op.ports, ports)
        empty = "DpApiUnitParamEmpty"
        op = register_op(
            self.ops, load_ops(self.path), _src_width(empty),
            param_defs=REQUIRED_WIDE_DEFS, ports=ports, params={},
        )
        self.assertEqual(op.ports, ports)
        defaulted = "DpApiUnitParamDefault"
        op = register_op(
            self.ops, load_ops(self.path), _src_width(defaulted),
            param_defs=WIDE_DEFS, ports=ports,
        )
        self.assertEqual(op.ports, ports)

        # Old-mode definitions still treat n as an ordinary dimension
        # parameter and are untouched by the new output-count value contract.
        for value in (0, 65):
            with self.subTest(old_mode_value=value):
                old = f"DpApiUnitParamOld{value}"
                old_source = f"def {old}(x):\n    return (x[0], n)\n"
                old_op = register_op(
                    self.ops, load_ops(self.path), old_source,
                    param_defs=WIDE_DEFS, params={"n": value},
                )
                self.assertIsNone(old_op.ports)
                stored = json.loads(self.ops.read_text(encoding="utf-8"))
                entry = next(e for e in stored["ops"] if e["name"] == old)
                self.assertNotIn("ports", entry)

    def test_param_output_definition_default_bounds_and_no_write(self) -> None:
        ports = _ports(ONE_IN, {"mode": "param", "name": "n"})
        name = "DpApiUnitParamDefaultBad"
        for default in (0, 65):
            with self.subTest(default=default):
                defs = {"n": {"type": "int", "min": 0, "max": 100,
                              "default": default}}
                with self.assertRaises(ShapeOpError) as raised:
                    register_op(
                        self.ops, {}, _src_width(name),
                        param_defs=defs, ports=ports,
                    )
                error = raised.exception
                self.assertEqual(error.code, "param")
                self.assertEqual(error.path, "param_defs.n.default")
                self.assertIn("1..64", error.message)
                self.assertFalse(self.ops.exists())
                self.assertNotIn(name, installed_shape_ops())
                self.assertNotIn(name, registered())
        # Boundary defaults in the definition remain registrable without
        # instance values.
        for default in (1, 64):
            with self.subTest(valid_default=default):
                good = f"DpApiUnitParamDefault{default}"
                defs = {"n": {"type": "int", "min": 0, "max": 100,
                              "default": default}}
                op = register_op(
                    self.ops, load_ops(self.path), _src_width(good),
                    param_defs=defs, ports=ports,
                )
                self.assertEqual(op.ports, ports)
        # Old-mode definitions keep accepting a zero default: the output
        # count contract belongs only to ports.outputs.mode=param.
        old = "DpApiUnitParamDefaultOld"
        old_source = f"def {old}(x):\n    return (x[0], n)\n"
        op = register_op(
            self.ops, load_ops(self.path), old_source,
            param_defs={"n": {"type": "int", "min": 0, "max": 100,
                              "default": 0}},
        )
        self.assertIsNone(op.ports)

    def test_conflict_identity_includes_ports_and_keeps_old_code(self) -> None:
        name = "DpApiUnitConflict"
        source = (
            f"def {name}(*inputs):\n"
            "    return inputs[0]\n"
        )
        first = _ports({"mode": "dynamic", "min": 1, "max": None},
                       {"mode": "fixed", "count": 1})
        second = _ports({"mode": "dynamic", "min": 2, "max": None},
                        {"mode": "fixed", "count": 1})
        op = register_op(self.ops, {}, source, ports=first)
        before = self.ops.read_bytes()
        with self.assertRaises(ShapeOpError) as raised:
            register_op(self.ops, {name: op}, source, ports=second)
        self.assertEqual(raised.exception.code, "op-exists")
        self.assertEqual(self.ops.read_bytes(), before)

        # A changed sidecar port schema is a different definition, not a
        # silent replacement; the previously installed op survives intact.
        changed = {"version": 1, "ops": [
            {"name": name, "source": source, "ports": second}
        ]}
        self.ops.write_text(json.dumps(changed), encoding="utf-8")
        with self.assertRaises(DocumentError) as failed:
            load_ops(self.path)
        issue = failed.exception.issues[0]
        self.assertEqual(issue["code"], "op-exists")
        self.assertIn(".ops.json", issue["path"])
        self.assertIn("端口", issue["message"])
        self.assertEqual(installed_shape_ops()[name].ports, first)

        # Restoring the original ports makes reload idempotent again.
        self.ops.write_text(
            json.dumps({"version": 1, "ops": [
                {"name": name, "source": source, "ports": first}
            ]}),
            encoding="utf-8",
        )
        self.assertEqual(load_ops(self.path)[name].ports, first)

    def test_sidecar_rejects_null_and_bad_ports_atomically(self) -> None:
        cases = (
            ("DpApiSideNull", {"ports": None}, "null", ".ports", "param"),
            ("DpApiSideMode", {"ports": _ports(
                {"mode": "bogus"}, {"mode": "fixed", "count": 1})},
             "bogus", ".ports", "param"),
            ("DpApiSideParam", {"ports": _ports(
                ONE_IN, {"mode": "param", "name": "missing"})},
             "missing", ".ports", "param"),
        )
        for bad, extra, needle, path_fragment, expected_code in cases:
            with self.subTest(case=bad):
                good = bad + "Good"
                self.ops.write_text(
                    json.dumps({
                        "version": 1,
                        "ops": [
                            {"name": good, "source": _src_old(good)},
                            {"name": bad, "source": _src_old(bad), **extra},
                        ],
                    }),
                    encoding="utf-8",
                )
                with self.assertRaises(DocumentError) as raised:
                    load_ops(self.path)
                issue = raised.exception.issues[0]
                self.assertEqual(issue["code"], expected_code)
                self.assertIn(".ops.json", issue["path"])
                self.assertIn(path_fragment, issue["path"])
                self.assertIn(needle, issue["message"])
                self.assertNotIn(good, installed_shape_ops())
                self.assertNotIn(bad, installed_shape_ops())
                self.assertNotIn(good, registered())
                self.assertNotIn(bad, registered())


class DynamicPortsHttpBase(unittest.TestCase):
    model_doc = {
        "version": 2,
        "variables": {"x": {"dtype": "float32", "shape": ["B", "N"]}},
        "modules": {},
    }

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "model.json"
        self.path.write_text(json.dumps(self.model_doc), encoding="utf-8")
        self.ops = ops_path(self.path)
        self.server = None
        self.conn = None
        self.thread = None
        self._start()

    def _start(self) -> None:
        server = create_server(self.path, port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.server = server
        self.thread = thread
        self.conn = HTTPConnection(
            "127.0.0.1", server.server_address[1], timeout=10
        )

    def _stop(self) -> None:
        if self.conn is not None:
            self.conn.close()
            self.conn = None
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            if self.thread is not None:
                self.thread.join(timeout=5)
            self.server = None
            self.thread = None

    def tearDown(self) -> None:
        self._stop()

    def _request(self, method: str, target: str, payload: object = None,
                 headers: dict[str, str] | None = None) -> tuple[int, dict]:
        assert self.conn is not None
        body = None
        merged = dict(headers or {})
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            merged.setdefault("Content-Type", "application/json")
        self.conn.request(method, target, body, merged)
        response = self.conn.getresponse()
        return response.status, json.loads(response.read())

    def _post_ops(self, target: str, payload: dict) -> tuple[int, dict]:
        return self._request(
            "POST", target, payload,
            {"Content-Type": "application/json", "X-VariAI-Request": "1"},
        )

    def _register(self, source: str, **extra: object) -> tuple[int, dict]:
        return self._post_ops("/api/ops", {"source": source, **extra})

    def _preview(self, source: str, inputs: list[str], **extra: object):
        return self._post_ops(
            "/api/ops/preview", {"source": source, "inputs": inputs, **extra}
        )

    def _catalog(self) -> dict[str, dict]:
        status, payload = self._request("GET", "/api/ops")
        self.assertEqual(status, 200)
        return {entry["op"]: entry for entry in payload["ops"]}


class DynamicPortsPreviewTests(DynamicPortsHttpBase):
    def test_preview_dynamic_outputs_and_input_count(self) -> None:
        name = "DpApiPrevDyn"
        source = _src_dyn_dyn(name)
        ports = _ports(DYN_IN, DYN_OUT)
        body = {
            "source": source,
            "inputs": ["8, 4", "8, 16"],
            "ports": ports,
            "outputCount": 2,
        }
        status, payload = self._preview(source, body["inputs"], ports=ports,
                                        outputCount=2)
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["name"], name)
        self.assertEqual(payload["params"], [])
        self.assertEqual(payload["outputs"], [[2, 20], [2, 20]])
        self.assertEqual(payload["output"], payload["outputs"][0])
        # Not installed or persisted by preview.
        self.assertFalse(self.ops.exists())
        self.assertNotIn(name, installed_shape_ops())
        self.assertNotIn(name, registered())
        self.assertNotIn(name, self._catalog())

        status, payload = self._preview(source, body["inputs"], ports=ports,
                                        outputCount=3)
        self.assertEqual(status, 200, payload)
        self.assertEqual(len(payload["outputs"]), 3)
        self.assertTrue(all(item == [2, 20] for item in payload["outputs"]))

        # Missing / zero / oversized dynamic output count is rejected; no
        # silent clamping to the schema bounds.
        for extra, label in (
            ({}, "missing"),
            ({"outputCount": 0}, "zero"),
            ({"outputCount": 65}, "over-hard-cap"),
        ):
            with self.subTest(case=label):
                status, payload = self._preview(source, body["inputs"],
                                                ports=ports, **extra)
                self.assertEqual(status, 400, payload)
                self.assertFalse(payload["ok"])
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], "arity")
                self.assertEqual(issue["path"], "输出")
                self.assertTrue(
                    "输出" in issue["message"] or "output_count" in issue["message"],
                    issue["message"],
                )
        # Bad outputCount value types are rejected at the request boundary.
        for bad in (True, False, -1, 1.5, "2", None):
            with self.subTest(outputCount=bad):
                status, payload = self._preview(
                    source, body["inputs"], ports=ports, outputCount=bad
                )
                self.assertEqual(status, 400, payload)
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], "param")
                self.assertEqual(issue["path"], "outputCount")
        self.assertFalse(self.ops.exists())

    def test_preview_input_arity_matches_dynamic_bounds_and_hard_cap(self) -> None:
        name = "DpApiPrevArity"
        source = f"def {name}(*inputs):\n    return inputs[0]\n"
        ports = _ports(
            {"mode": "dynamic", "min": 1, "max": 2},
            {"mode": "fixed", "count": 1},
        )
        status, payload = self._preview(source, ["2, 3"], ports=ports)
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["outputs"], [[2, 3]])
        for inputs, label in (
            ([], "below-min"),
            (["2, 3", "2, 4", "2, 5"], "above-max"),
        ):
            with self.subTest(case=label):
                status, payload = self._preview(source, inputs, ports=ports)
                self.assertEqual(status, 400, payload)
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], "arity")
                self.assertEqual(issue["path"], "输入")

        open_ports = _ports(
            {"mode": "dynamic", "min": 1, "max": None},
            {"mode": "fixed", "count": 1},
        )
        status, payload = self._preview(
            source, ["2, 3"] * 65, ports=open_ports
        )
        self.assertEqual(status, 400, payload)
        self.assertEqual(payload["errors"][0]["code"], "arity")
        self.assertEqual(payload["errors"][0]["path"], "输入")
        self.assertFalse(self.ops.exists())

    def test_preview_fixed_multi_output_match_inputs_and_param_count(self) -> None:
        # fixed inputs, fixed multiple outputs
        pair = "DpApiPrevPair"
        pair_source = _src_pair(pair)
        pair_ports = _ports(ONE_IN, {"mode": "fixed", "count": 2})
        status, payload = self._preview(pair_source, ["B, N"], ports=pair_ports)
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["params"], ["x"])
        self.assertEqual(payload["outputs"], [["B", "N"], ["B", "N"]])
        self.assertEqual(payload["output"], ["B", "N"])
        status, payload = self._preview(pair_source, ["B, N"], ports=pair_ports,
                                        outputCount=2)
        self.assertEqual(status, 200, payload)
        self.assertEqual(len(payload["outputs"]), 2)
        status, payload = self._preview(pair_source, ["B, N"], ports=pair_ports,
                                        outputCount=1)
        self.assertEqual(status, 400, payload)
        self.assertEqual(payload["errors"][0]["code"], "arity")
        self.assertEqual(payload["errors"][0]["path"], "输出")

        # An explicit fixed/fixed declaration is already new mode: the same
        # source that returned a legacy single output now reports outputs too.
        explicit = "DpApiPrevExplicit"
        explicit_ports = _ports(ONE_IN, {"mode": "fixed", "count": 1})
        status, payload = self._preview(
            _src_old(explicit), ["B, N"], ports=explicit_ports
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["params"], ["x"])
        self.assertEqual(payload["outputs"], [["B", "N"]])
        self.assertEqual(payload["output"], ["B", "N"])

        # matchInputs: one output per actual input, including a single input.
        match = "DpApiPrevMatch"
        match_source = _src_match(match)
        match_ports = _ports(
            {"mode": "dynamic", "min": 0, "max": None},
            {"mode": "matchInputs"},
        )
        for inputs, outputs in (
            (["B", "N"], [["B"], ["N"]]),
            (["B"], [["B"]]),
        ):
            with self.subTest(inputs=inputs):
                status, payload = self._preview(match_source, inputs,
                                                ports=match_ports)
                self.assertEqual(status, 200, payload)
                self.assertEqual(payload["outputs"], outputs)
                self.assertEqual(payload["output"], outputs[0])
        status, payload = self._preview(match_source, [], ports=match_ports)
        self.assertEqual(status, 400, payload)
        self.assertEqual(payload["errors"][0]["code"], "arity")
        self.assertEqual(payload["errors"][0]["path"], "输出")

        # param output count: explicit instance value or declared default.
        width = "DpApiPrevWidth"
        width_source = _src_width(width)
        width_ports = _ports(ONE_IN, {"mode": "param", "name": "n"})
        status, payload = self._preview(
            width_source, ["B, N"], ports=width_ports,
            paramDefs=WIDTH_DEFS, params={"n": 3},
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["outputs"], [["B", "N"]] * 3)
        self.assertEqual(payload["output"], ["B", "N"])
        status, payload = self._preview(
            width_source, ["B, N"], ports=width_ports, paramDefs=WIDTH_DEFS
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["outputs"], [["B", "N"]] * 2)
        self.assertFalse(self.ops.exists())

    def test_preview_zero_input_fixed_op_and_legacy_response_unchanged(self) -> None:
        zero = "DpApiPrevZero"
        zero_source = _src_zero(zero)
        zero_ports = _ports(
            {"mode": "fixed", "count": 0},
            {"mode": "fixed", "count": 1},
        )
        status, payload = self._preview(zero_source, [], ports=zero_ports)
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["params"], [])
        self.assertEqual(payload["outputs"], [[2, 3]])
        self.assertEqual(payload["output"], [2, 3])

        # No ports key: byte-for-byte the pre-existing response shape.
        legacy = "DpApiPrevLegacy"
        status, payload = self._preview(_src_old(legacy), ["B, N"])
        self.assertEqual(status, 200, payload)
        self.assertEqual(
            payload,
            {"ok": True, "name": legacy, "params": ["x"], "output": ["B", "N"]},
        )
        self.assertNotIn("outputs", payload)

        # Explicit null / non-object ports are rejected, never treated as old.
        for bad in (None, [], "dynamic"):
            with self.subTest(ports=bad):
                status, payload = self._preview(
                    _src_old("DpApiPrevBadPorts"), ["B, N"], ports=bad
                )
                self.assertEqual(status, 400, payload)
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], "param")
                self.assertTrue(
                    issue["path"] == "ports" or issue["path"].startswith("ports."),
                    issue["path"],
                )
                self.assertIn("ports", issue["message"])
        self.assertFalse(self.ops.exists())


class DynamicPortsRegistrationTests(DynamicPortsHttpBase):
    def test_register_param_output_bounds_reject_without_writing(self) -> None:
        ports = _ports(ONE_IN, {"mode": "param", "name": "n"})
        base = "DpApiHttpParamGuard1"
        status, payload = self._register(
            _src_width(base), paramDefs=WIDE_DEFS, ports=ports,
            params={"n": 1},
        )
        self.assertEqual(status, 200, payload)
        before = self.ops.read_bytes()
        model_before = self.path.read_bytes()
        names_before = list(self._catalog())
        for value in (0, 65):
            with self.subTest(value=value):
                bad = f"DpApiHttpParamGuardBad{value}"
                status, payload = self._register(
                    _src_width(bad), paramDefs=WIDE_DEFS, ports=ports,
                    params={"n": value},
                )
                self.assertEqual(status, 400, payload)
                self.assertFalse(payload["ok"])
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], "param")
                self.assertEqual(issue["path"], "params.n")
                self.assertIn("n", issue["message"])
                self.assertEqual(self.ops.read_bytes(), before)
                self.assertEqual(self.path.read_bytes(), model_before)
                self.assertNotIn(bad, installed_shape_ops())
                self.assertNotIn(bad, self._catalog())
                self.assertEqual(list(self._catalog()), names_before)

        # A definition whose declared default lies outside 1..64 is rejected
        # while parsing the port contract, before any sidecar write.
        for default in (0, 65):
            with self.subTest(default=default):
                bad = f"DpApiHttpParamGuardDefault{default}"
                defs = {"n": {"type": "int", "min": 0, "max": 100,
                              "default": default}}
                status, payload = self._register(
                    _src_width(bad), paramDefs=defs, ports=ports
                )
                self.assertEqual(status, 400, payload)
                self.assertFalse(payload["ok"])
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], "param")
                self.assertEqual(issue["path"], "param_defs.n.default")
                self.assertIn("1..64", issue["message"])
                self.assertEqual(self.ops.read_bytes(), before)
                self.assertEqual(self.path.read_bytes(), model_before)
                self.assertNotIn(bad, installed_shape_ops())
                self.assertNotIn(bad, self._catalog())
                self.assertEqual(list(self._catalog()), names_before)

        # The other boundary value (64) also registers cleanly over HTTP.
        boundary = "DpApiHttpParamGuard64"
        status, payload = self._register(
            _src_width(boundary), paramDefs=WIDE_DEFS, ports=ports,
            params={"n": 64},
        )
        self.assertEqual(status, 200, payload)
        entry = next(item for item in payload["ops"] if item["op"] == boundary)
        self.assertEqual(entry["ports"], ports)
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        stored_entry = next(e for e in stored["ops"] if e["name"] == boundary)
        self.assertEqual(stored_entry["ports"], ports)
        self.assertNotIn("params", stored_entry)

        # Omitted instance values for a required definition stay allowed.
        omitted = "DpApiHttpParamGuardOmitted"
        status, payload = self._register(
            _src_width(omitted), paramDefs=REQUIRED_WIDE_DEFS, ports=ports
        )
        self.assertEqual(status, 200, payload)
        entry = next(item for item in payload["ops"] if item["op"] == omitted)
        self.assertEqual(entry["ports"], ports)

    def test_register_persists_ports_catalog_and_reopens(self) -> None:
        before_model = self.path.read_bytes()
        dyn = "DpApiHttpDyn"
        dyn_source = _src_dyn_dyn(dyn)
        dyn_ports = _ports(DYN_IN, DYN_OUT)
        status, payload = self._register(dyn_source, ports=dyn_ports)
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["op"], dyn)
        entry = next(item for item in payload["ops"] if item["op"] == dyn)
        self.assertEqual(
            entry,
            {"op": dyn, "fields": [], "ports": dyn_ports, "origin": "shape"},
        )
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        self.assertEqual(
            stored["ops"][0],
            {"name": dyn, "source": dyn_source, "ports": dyn_ports},
        )
        self.assertEqual(self.path.read_bytes(), before_model)
        self.assertEqual(installed_shape_ops()[dyn].ports, dyn_ports)

        width = "DpApiHttpWidth"
        width_source = _src_width(width)
        width_ports = _ports(ONE_IN, {"mode": "param", "name": "n"})
        status, payload = self._register(
            width_source, paramDefs=WIDTH_DEFS, description="按参数重复",
            ports=width_ports, params={"n": 3},
        )
        self.assertEqual(status, 200, payload)
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        width_stored = next(item for item in stored["ops"] if item["name"] == width)
        self.assertEqual(
            width_stored["ports"], width_ports
        )
        self.assertEqual(width_stored["paramDefs"], WIDTH_DEFS)
        self.assertEqual(width_stored["description"], "按参数重复")
        self.assertNotIn("params", width_stored)

        old = "DpApiHttpOld"
        old_source = _src_old(old)
        status, payload = self._register(old_source)
        self.assertEqual(status, 200, payload)
        old_entry = next(item for item in payload["ops"] if item["op"] == old)
        self.assertNotIn("ports", old_entry)
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        old_stored = next(item for item in stored["ops"] if item["name"] == old)
        self.assertEqual(old_stored, {"name": old, "source": old_source})

        # Same name is still a conflict even with the same ports, and a
        # changed port schema is a different definition: 409 with no writes.
        before_ops = self.ops.read_bytes()
        for changed in (
            dyn_ports,
            _ports({"mode": "dynamic", "min": 2, "max": None}, DYN_OUT),
        ):
            with self.subTest(ports=changed):
                status, payload = self._register(dyn_source, ports=changed)
                self.assertEqual(status, 409, payload)
                self.assertEqual(payload["errors"][0]["code"], "op-exists")
                self.assertEqual(self.ops.read_bytes(), before_ops)

        # Invalid schemas / explicit null never mutate the sidecar or catalog.
        bad_ports = (
            ("DpApiHttpBadMode", _ports(
                {"mode": "bogus"}, {"mode": "fixed", "count": 1})),
            ("DpApiHttpBadCount", _ports(
                {"mode": "fixed", "count": 9},
                {"mode": "fixed", "count": 1})),
            ("DpApiHttpBadParam", _ports(
                ONE_IN, {"mode": "param", "name": "missing"})),
            ("DpApiHttpNullPorts", None),
            ("DpApiHttpListPorts", []),
        )
        for bad, ports in bad_ports:
            with self.subTest(case=bad):
                status, payload = self._register(_src_old(bad), ports=ports)
                self.assertEqual(status, 400, payload)
                self.assertFalse(payload["ok"])
                issue = payload["errors"][0]
                self.assertEqual(issue["code"], "param")
                self.assertTrue(
                    issue["path"] == "ports" or issue["path"].startswith("ports."),
                    issue["path"],
                )
                self.assertEqual(self.ops.read_bytes(), before_ops)
                self.assertNotIn(bad, installed_shape_ops())
                self.assertNotIn(bad, self._catalog())
        # Registration never takes outputCount.
        status, payload = self._register(_src_old("DpApiHttpNoCount"), outputCount=2)
        self.assertEqual(status, 400, payload)
        self.assertEqual(payload["errors"][0]["code"], "unknown-field")
        self.assertEqual(payload["errors"][0]["path"], "outputCount")
        self.assertEqual(self.ops.read_bytes(), before_ops)

        # Real restart: catalog and installed definitions reload from the
        # model's sidecar before the model is opened.
        self._stop()
        self._start()
        catalog_view = self._catalog()
        self.assertEqual(catalog_view[dyn]["ports"], dyn_ports)
        self.assertEqual(catalog_view[dyn]["origin"], "shape")
        self.assertEqual(catalog_view[width]["ports"], width_ports)
        self.assertEqual(catalog_view[width]["paramDefs"], WIDTH_DEFS)
        self.assertNotIn("ports", catalog_view[old])
        self.assertEqual(installed_shape_ops()[dyn].ports, dyn_ports)
        status, model = self._request("GET", "/api/model")
        self.assertEqual(status, 200)
        self.assertEqual(model["shapes"], {"x": ["B", "N"]})

    def test_instances_with_different_counts_save_and_reopen(self) -> None:
        ops = {
            "sum": (_src_dyn_sum("DpApiModelSum"), _ports(
                {"mode": "dynamic", "min": 1, "max": 3},
                {"mode": "fixed", "count": 1})),
            "fan": (_src_fan("DpApiModelFan"), _ports(
                ONE_IN, {"mode": "dynamic", "min": 1, "max": 3})),
            "pair": (_src_pair("DpApiModelPair"), _ports(
                ONE_IN, {"mode": "fixed", "count": 2})),
            "match": (_src_match("DpApiModelMatch"), _ports(
                {"mode": "dynamic", "min": 0, "max": None},
                {"mode": "matchInputs"})),
            "width": (_src_width("DpApiModelWidth"), _ports(
                ONE_IN, {"mode": "param", "name": "n"})),
        }
        for key, (source, ports) in ops.items():
            extra = {"paramDefs": WIDTH_DEFS} if key == "width" else {}
            status, payload = self._register(source, ports=ports, **extra)
            self.assertEqual(status, 200, payload)

        def leaf(op, inputs, outputs, **extra):
            return {"op": op, "inputs": inputs, "outputs": outputs, **extra}

        model = {
            "version": 2,
            "variables": {
                "x1": {"dtype": "float32", "shape": [2, 3]},
                "x2": {"dtype": "float32", "shape": [2, 4]},
                "sumOut": {"dtype": "float32"},
                "fan1": {"dtype": "float32"},
                "fan2": {"dtype": "float32"},
                "fan3": {"dtype": "float32"},
                "pair1": {"dtype": "float32"},
                "pair2": {"dtype": "float32"},
                "m1": {"dtype": "float32"},
                "m2": {"dtype": "float32"},
                "m3": {"dtype": "float32"},
                "w1": {"dtype": "float32"},
                "w2": {"dtype": "float32"},
                "w3a": {"dtype": "float32"},
                "w3b": {"dtype": "float32"},
                "w3c": {"dtype": "float32"},
            },
            "modules": {
                "sum": leaf("DpApiModelSum", ["x1", "x2"], ["sumOut"]),
                "fan": leaf("DpApiModelFan", ["x1"], ["fan1", "fan2", "fan3"]),
                "pair": leaf("DpApiModelPair", ["x1"], ["pair1", "pair2"]),
                "matchTwo": leaf("DpApiModelMatch", ["x1", "x2"], ["m1", "m2"]),
                "matchOne": leaf("DpApiModelMatch", ["x1"], ["m3"]),
                "widthTwo": leaf("DpApiModelWidth", ["x1"], ["w1", "w2"]),
                "widthThree": leaf(
                    "DpApiModelWidth", ["x1"], ["w3a", "w3b", "w3c"],
                    params={"n": 3},
                ),
            },
        }
        status, payload = self._request("PUT", "/api/model", model)
        self.assertEqual(status, 200, payload)
        expected = {
            "x1": [2, 3],
            "x2": [2, 4],
            "sumOut": [2, 7],
            "fan1": [2, 3],
            "fan2": [2, 3],
            "fan3": [2, 3],
            "pair1": [2, 3],
            "pair2": [2, 3],
            "m1": [2, 3],
            "m2": [2, 4],
            "m3": [2, 3],
            "w1": [2, 3],
            "w2": [2, 3],
            "w3a": [2, 3],
            "w3b": [2, 3],
            "w3c": [2, 3],
        }
        self.assertEqual(payload["shapes"], expected)
        # Counts are only in model arrays; no ports metadata or code is stored.
        doc_text = json.dumps(payload["doc"], ensure_ascii=False)
        self.assertNotIn("ports", doc_text)
        self.assertNotIn("def ", doc_text)
        self.assertEqual(payload["doc"]["modules"]["fan"]["outputs"],
                         ["fan1", "fan2", "fan3"])
        self.assertEqual(payload["doc"]["modules"]["widthThree"]["params"],
                         {"n": 3})

        # Invalid counts are rejected as whole PUTs and never truncated into a
        # half-valid graph; the previous document remains in memory.
        invalid_cases = []
        bad = copy.deepcopy(model)
        bad["modules"]["fan"]["outputs"] = ["fan1", "fan2", "fan3", "fan4"]
        bad["variables"]["fan4"] = {"dtype": "float32"}
        invalid_cases.append(("dynamic-max", bad))
        bad = copy.deepcopy(model)
        bad["modules"]["pair"]["outputs"] = ["pair1"]
        invalid_cases.append(("fixed-output-mismatch", bad))
        bad = copy.deepcopy(model)
        bad["modules"]["sum"]["inputs"] = ["x1", "x2", "x1", "x2"]
        invalid_cases.append(("dynamic-input-max", bad))
        bad = copy.deepcopy(model)
        bad["modules"]["widthTwo"]["params"] = {"n": 3}
        invalid_cases.append(("param-output-mismatch", bad))
        bad = copy.deepcopy(model)
        bad["modules"]["matchZero"] = leaf("DpApiModelMatch", [], ["m3"])
        invalid_cases.append(("matchInputs-zero", bad))
        for label, bad in invalid_cases:
            with self.subTest(case=label):
                status, failure = self._request("PUT", "/api/model", bad)
                self.assertEqual(status, 400, failure)
                self.assertFalse(failure["ok"])
                self.assertTrue(failure["errors"])
                status, after = self._request("GET", "/api/model")
                self.assertEqual(status, 200)
                self.assertEqual(after["shapes"], expected)

        # Save, close, and reopen the same temporary model/server.
        status, saved = self._request("POST", "/api/model/save", {})
        self.assertEqual(status, 200, saved)
        self.assertEqual(saved["saved"]["model"], True)
        model_text = self.path.read_text(encoding="utf-8")
        persisted = json.loads(model_text)
        self.assertNotIn("ports", model_text)
        self.assertNotIn("def ", model_text)
        self.assertEqual(
            persisted["modules"]["fan"]["outputs"], ["fan1", "fan2", "fan3"]
        )
        self._stop()
        self._start()
        status, reopened = self._request("GET", "/api/model")
        self.assertEqual(status, 200, reopened)
        self.assertEqual(reopened["shapes"], expected)
        self.assertEqual(
            reopened["doc"]["modules"]["widthThree"]["params"], {"n": 3}
        )
        catalog_view = self._catalog()
        self.assertEqual(catalog_view["DpApiModelMatch"]["ports"], {
            "inputs": {"mode": "dynamic", "min": 0, "max": None},
            "outputs": {"mode": "matchInputs"},
        })
        self.assertEqual(catalog_view["DpApiModelWidth"]["ports"], {
            "inputs": {"mode": "fixed", "count": 1},
            "outputs": {"mode": "param", "name": "n"},
        })
        stored = json.loads(self.ops.read_text(encoding="utf-8"))
        by_name = {entry["name"]: entry for entry in stored["ops"]}
        self.assertEqual(by_name["DpApiModelFan"]["ports"], {
            "inputs": {"mode": "fixed", "count": 1},
            "outputs": {"mode": "dynamic", "min": 1, "max": 3},
        })
        self.assertNotIn("params", by_name["DpApiModelWidth"])


class DynamicSubgraphImportTests(unittest.TestCase):
    """A library version whose subgraph uses a dynamic shape op survives a
    fresh model/process: the sidecar supplies the op and its ports fingerprint,
    so insert infers the dynamic op's output shape.  No source is auto-carried
    in the library or the model."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.lib = self.root / "library"
        self.lib.mkdir()
        self.connections: list[tuple[object, threading.Thread, HTTPConnection]] = []

    def _start(self, path: Path) -> HTTPConnection:
        server = create_server(path, port=0, library_dir=self.lib)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        conn = HTTPConnection("127.0.0.1", server.server_address[1], timeout=10)
        self.connections.append((server, thread, conn))
        return conn

    def _stop_all(self) -> None:
        for server, thread, conn in reversed(self.connections):
            conn.close()
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        self.connections = []

    def tearDown(self) -> None:
        self._stop_all()

    def _request(self, conn: HTTPConnection, method: str, target: str,
                 payload: object = None,
                 headers: dict[str, str] | None = None) -> tuple[int, dict]:
        body = None
        merged = dict(headers or {})
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            merged.setdefault("Content-Type", "application/json")
        conn.request(method, target, body, merged)
        response = conn.getresponse()
        return response.status, json.loads(response.read())

    def _post_ops(self, conn: HTTPConnection, target: str, payload: dict):
        return self._request(
            conn, "POST", target, payload,
            {"Content-Type": "application/json", "X-VariAI-Request": "1"},
        )

    def _post_subgraph(self, conn: HTTPConnection, target: str, payload: dict):
        return self._request(
            conn, "POST", target, payload,
            {"Content-Type": "application/json", "X-VariAI-Request": "1"},
        )

    def test_publish_and_insert_dynamic_op_across_models_and_restart(self) -> None:
        name = "DpApiSubDyn"
        source = _src_dyn_sum(name)
        ports = _ports(
            {"mode": "dynamic", "min": 1, "max": 2},
            {"mode": "fixed", "count": 1},
        )
        model_a = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [2, 3]},
                "gain": {"dtype": "float32", "shape": [2, 4]},
                "out": {"dtype": "float32"},
            },
            "modules": {"block": {"variables": {}, "modules": {
                "join": {"op": name, "inputs": ["x", "gain"], "outputs": ["out"]},
            }}},
        }
        path_a = self.root / "model_a.json"
        conn_a = self._start(path_a)
        status, payload = self._post_ops(
            conn_a, "/api/ops", {"source": source, "ports": ports}
        )
        self.assertEqual(status, 200, payload)
        status, payload = self._request(conn_a, "PUT", "/api/model", model_a)
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["shapes"]["out"], [2, 7])

        publish_body = {
            "path": [], "name": "block", "moduleName": "DynBlock",
            "category": "cat", "target": {"moduleId": None},
        }
        status, preview = self._post_subgraph(
            conn_a, "/api/subgraphs/publish/preview", publish_body
        )
        self.assertEqual(status, 200, preview)
        applied_body = dict(publish_body)
        applied_body["expected"] = preview["preview"]["token"]
        status, published = self._post_subgraph(
            conn_a, "/api/subgraphs/publish", applied_body
        )
        self.assertEqual(status, 200, published)
        module_id = published["module"]["moduleId"]
        version = published["version"]["version"]
        self.assertEqual(version, 1)
        ops = {entry["name"]: entry for entry in published["version"]["ops"]}
        self.assertIn(name, ops)
        self.assertTrue(ops[name]["fingerprint"].startswith("sha256:"))
        self.assertNotIn("source", ops[name])
        self._stop_all()

        # A fresh model in a fresh server process gets the same op only from
        # its own accompanying sidecar (same bytes as the source model's).
        path_b = self.root / "model_b.json"
        target = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [2, 3]},
                "gain": {"dtype": "float32", "shape": [2, 4]},
            },
            "modules": {},
        }
        path_b.write_text(json.dumps(target), encoding="utf-8")
        Path(str(path_b) + ".ops.json").write_bytes(ops_path(path_a).read_bytes())
        conn_b = self._start(path_b)
        status, catalog_payload = self._request(conn_b, "GET", "/api/ops")
        self.assertEqual(status, 200)
        entry = next(e for e in catalog_payload["ops"] if e["op"] == name)
        self.assertEqual(entry["ports"], ports)

        insert_body = {
            "path": [], "moduleId": module_id, "version": version,
            "name": "inst", "bindings": {},
        }
        status, preview = self._post_subgraph(
            conn_b, "/api/subgraphs/insert/preview", insert_body
        )
        self.assertEqual(status, 200, preview)
        ports_preview = preview["preview"]["ports"]
        bindings = {}
        for port in ports_preview:
            if port["direction"] == sp.INPUT:
                bindings[port["portId"]] = {"name": port["name"]}
            else:
                bindings[port["portId"]] = {
                    "name": port["name"] + "_out", "create": True,
                }
        insert_body["bindings"] = bindings
        status, preview = self._post_subgraph(
            conn_b, "/api/subgraphs/insert/preview", insert_body
        )
        self.assertEqual(status, 200, preview)
        self.assertTrue(preview["preview"]["canApply"], preview)
        apply_body = dict(insert_body)
        apply_body["expected"] = preview["preview"]["token"]
        status, inserted = self._post_subgraph(
            conn_b, "/api/subgraphs/insert", apply_body
        )
        self.assertEqual(status, 200, inserted)
        self.assertEqual(inserted["applied"]["name"], "inst")
        self.assertIn([2, 7], inserted["shapes"].values(), inserted["shapes"])
        self.assertEqual(inserted["shapes"]["x"], [2, 3])
        self.assertEqual(inserted["shapes"]["gain"], [2, 4])
        # Model stores arrays and bindings only; no op source or ports metadata.
        self.assertNotIn("ports", json.dumps(inserted["doc"], ensure_ascii=False))
        self.assertNotIn("def ", json.dumps(inserted["doc"], ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
