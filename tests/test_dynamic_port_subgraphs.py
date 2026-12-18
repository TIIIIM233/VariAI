"""Dynamic ports in versioned subgraphs: dependency fingerprints and documents.

The fingerprint cases pin both historical hashes byte-for-byte (source-only for
schemaless ops, and the source/paramDefs/description payload for schema ops)
while proving that two operators with the same source and different ports are
distinguished.  The document cases are isolated end-to-end checks: a synthetic
ops sidecar is loaded into a temporary model directory, a nested parameter
reference reaches a leaf shape op, and the resolved parameter decides its
dynamic output count.  All files are synthetic and live in temporary dirs.
"""

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
for _entry in (str(ROOT), str(SRC)):
    if _entry not in sys.path:
        sys.path.insert(0, _entry)

from vari_ai import shape_ops  # noqa: E402
from vari_ai import subgraph_expand as sx  # noqa: E402
from vari_ai import subgraph_ports as sp  # noqa: E402
from vari_ai.app.op_store import load_ops  # noqa: E402
from vari_ai.document import Document  # noqa: E402
from vari_ai.errors import DocumentError  # noqa: E402
from vari_ai.shape_ops import (  # noqa: E402
    ShapeOp,
    install_shape_op,
    installed_shape_ops,
    parse_shape_op,
)


def _sha(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def _canonical_sha(payload: dict[str, object]) -> str:
    return _sha(sp.canonical_json(payload))


class LegacyFingerprintTests(unittest.TestCase):
    """Old operators keep their exact historical fingerprints."""

    LEGACY_NAME = "DpGraphLegacy"
    LEGACY_SOURCE = "def DpGraphLegacy(x):\n    return (x[0],)\n"
    SCHEMA_NAME = "DpGraphSchema"
    SCHEMA_SOURCE = "def DpGraphSchema(x):\n    return (x[0], width)\n"
    SCHEMA_DEFS = {"width": {"type": "int", "min": 1, "default": 4}}
    SCHEMA_DESC = "旧说明"

    @classmethod
    def setUpClass(cls) -> None:
        cls.legacy_cls = install_shape_op(
            parse_shape_op(cls.LEGACY_SOURCE, check_registry=False)
        )
        cls.schema_cls = install_shape_op(
            parse_shape_op(
                cls.SCHEMA_SOURCE,
                check_registry=False,
                param_defs=cls.SCHEMA_DEFS,
                description=cls.SCHEMA_DESC,
            )
        )

    def test_schemaless_operator_keeps_source_only_fingerprint(self) -> None:
        expected = _sha(self.LEGACY_SOURCE)
        self.assertEqual(sx.op_fingerprint(self.LEGACY_NAME), expected)
        self.assertIs(getattr(installed_shape_ops()[self.LEGACY_NAME], "ports", None), None)
        self.assertEqual(
            sx.check_ops(
                {"version": 1, "ops": [{"name": self.LEGACY_NAME, "fingerprint": expected}]},
                "M",
                "mod_x",
            ),
            [],
        )
        issues = sx.check_ops(
            {"version": 1, "ops": [{"name": self.LEGACY_NAME, "fingerprint": _sha("other")}]},
            "M",
            "mod_x",
        )
        self.assertEqual([issue["code"] for issue in issues], ["op-mismatch"])

    def test_old_schema_operator_keeps_exact_triple_fingerprint(self) -> None:
        expected = _canonical_sha({
            "source": self.SCHEMA_SOURCE,
            "paramDefs": self.SCHEMA_DEFS,
            "description": self.SCHEMA_DESC,
        })
        self.assertEqual(sx.op_fingerprint(self.SCHEMA_NAME), expected)
        self.assertIs(getattr(installed_shape_ops()[self.SCHEMA_NAME], "ports", None), None)
        # The legacy payload must not grow a ports:null key.
        self.assertNotEqual(
            expected,
            _canonical_sha({
                "source": self.SCHEMA_SOURCE,
                "paramDefs": self.SCHEMA_DEFS,
                "description": self.SCHEMA_DESC,
                "ports": None,
            }),
        )
        self.assertEqual(
            sx.check_ops(
                {"version": 1, "ops": [{"name": self.SCHEMA_NAME, "fingerprint": expected}]},
                "M",
                "mod_x",
            ),
            [],
        )
        same = sx.check_ops(
            {
                "version": 1,
                "ops": [{
                    "name": self.SCHEMA_NAME,
                    "fingerprint": _canonical_sha({
                        "source": self.SCHEMA_SOURCE,
                        "paramDefs": self.SCHEMA_DEFS,
                        "description": self.SCHEMA_DESC,
                    }),
                }],
            },
            "M",
            "mod_x",
        )
        self.assertEqual(same, [])
        changed = sx.check_ops(
            {
                "version": 1,
                "ops": [{
                    "name": self.SCHEMA_NAME,
                    "fingerprint": _canonical_sha({
                        "source": self.SCHEMA_SOURCE,
                        "paramDefs": self.SCHEMA_DEFS,
                        "description": "只改说明",
                    }),
                }],
            },
            "M",
            "mod_x",
        )
        self.assertEqual([issue["code"] for issue in changed], ["op-mismatch"])


class DynamicFingerprintTests(unittest.TestCase):
    """New ports metadata joins the canonical payload and separates variants."""

    FAN_NAME = "DpGraphPortFan"
    FAN_SOURCE = "def DpGraphPortFan(x):\n    return [x for _ in range(output_count)]\n"
    FAN_DEFS = {"width": {"type": "int", "min": 1, "max": 8, "default": 2}}
    FAN_DESC = "动态输出"
    FAN_PORTS = {
        "inputs": {"mode": "fixed", "count": 1},
        "outputs": {"mode": "param", "name": "width"},
    }
    FAN_ALT_PORTS = {
        "inputs": {"mode": "fixed", "count": 1},
        "outputs": {"mode": "dynamic", "min": 1, "max": 8},
    }
    BARE_NAME = "DpGraphPlainPorts"
    BARE_SOURCE = "def DpGraphPlainPorts(x):\n    return [x for _ in range(output_count)]\n"
    BARE_PORTS = {
        "inputs": {"mode": "fixed", "count": 1},
        "outputs": {"mode": "dynamic", "min": 1, "max": None},
    }

    @classmethod
    def setUpClass(cls) -> None:
        cls.fan_cls = install_shape_op(
            parse_shape_op(
                cls.FAN_SOURCE,
                check_registry=False,
                param_defs=cls.FAN_DEFS,
                description=cls.FAN_DESC,
                ports=cls.FAN_PORTS,
            )
        )
        cls.bare_cls = install_shape_op(
            parse_shape_op(
                cls.BARE_SOURCE,
                check_registry=False,
                ports=cls.BARE_PORTS,
            )
        )

    def test_shape_op_ports_are_plain_dicts(self) -> None:
        fan = installed_shape_ops()[self.FAN_NAME]
        self.assertEqual(fan.ports, self.FAN_PORTS)
        self.assertIs(type(fan.ports), dict)
        self.assertIs(type(fan.ports["inputs"]), dict)
        self.assertIs(type(fan.ports["outputs"]), dict)
        bare = installed_shape_ops()[self.BARE_NAME]
        self.assertEqual(bare.ports, self.BARE_PORTS)
        self.assertIs(type(bare.ports), dict)
        self.assertIsNone(bare.ports["outputs"]["max"])

    def test_ports_enter_canonical_payload_alongside_old_fields(self) -> None:
        expected = _canonical_sha({
            "source": self.FAN_SOURCE,
            "paramDefs": self.FAN_DEFS,
            "description": self.FAN_DESC,
            "ports": self.FAN_PORTS,
        })
        self.assertEqual(sx.op_fingerprint(self.FAN_NAME), expected)
        self.assertNotEqual(
            expected,
            _canonical_sha({
                "source": self.FAN_SOURCE,
                "paramDefs": self.FAN_DEFS,
                "description": self.FAN_DESC,
            }),
        )
        self.assertEqual(
            sx.check_ops(
                {"version": 1, "ops": [{"name": self.FAN_NAME, "fingerprint": expected}]},
                "M",
                "mod_x",
            ),
            [],
        )

    def test_ports_only_operator_does_not_use_legacy_source_hash(self) -> None:
        # No paramDefs and no description: previously this would hash only the
        # source.  A new ports mode must still contribute its canonical metadata.
        expected = _canonical_sha({
            "source": self.BARE_SOURCE,
            "paramDefs": {},
            "description": "",
            "ports": self.BARE_PORTS,
        })
        self.assertEqual(sx.op_fingerprint(self.BARE_NAME), expected)
        self.assertNotEqual(expected, _sha(self.BARE_SOURCE))

    def test_same_source_different_ports_is_a_real_mismatch(self) -> None:
        base = sx.op_fingerprint(self.FAN_NAME)
        installed = installed_shape_ops()[self.FAN_NAME]
        alternate = ShapeOp(
            name=self.FAN_NAME,
            params=installed.params,
            source=installed.source,
            param_defs=installed.param_defs,
            description=installed.description,
            ports=self.FAN_ALT_PORTS,
        )
        expected_alt = _canonical_sha({
            "source": self.FAN_SOURCE,
            "paramDefs": self.FAN_DEFS,
            "description": self.FAN_DESC,
            "ports": self.FAN_ALT_PORTS,
        })
        record = {"version": 1, "ops": [{"name": self.FAN_NAME, "fingerprint": base}]}
        with mock.patch.dict(shape_ops._INSTALLED, {self.FAN_NAME: alternate}):
            other = sx.op_fingerprint(self.FAN_NAME)
            self.assertEqual(other, expected_alt)
            self.assertNotEqual(other, base)
            issues = sx.check_ops(record, "M", "mod_x")
            self.assertEqual([issue["code"] for issue in issues], ["op-mismatch"])
            self.assertEqual(
                sx.check_ops(
                    {"version": 1, "ops": [{"name": self.FAN_NAME, "fingerprint": other}]},
                    "M",
                    "mod_x",
                ),
                [],
            )
        # Changing only an upper bound is still a different definition.
        widened = ShapeOp(
            name=self.FAN_NAME,
            params=installed.params,
            source=installed.source,
            param_defs=installed.param_defs,
            description=installed.description,
            ports={
                "inputs": {"mode": "fixed", "count": 1},
                "outputs": {"mode": "dynamic", "min": 1, "max": 9},
            },
        )
        with mock.patch.dict(shape_ops._INSTALLED, {self.FAN_NAME: widened}):
            self.assertNotEqual(sx.op_fingerprint(self.FAN_NAME), expected_alt)
            self.assertEqual(
                [issue["code"] for issue in sx.check_ops(record, "M", "mod_x")],
                ["op-mismatch"],
            )
        # Restored installed table still matches the recorded base fingerprint.
        self.assertEqual(sx.op_fingerprint(self.FAN_NAME), base)
        self.assertEqual(sx.check_ops(record, "M", "mod_x"), [])


class NestedParameterDynamicDocumentTests(unittest.TestCase):
    """Synthetic document: nested $param reference decides dynamic outputs."""

    OP_NAME = "DpGraphNestedFan"
    SOURCE = "def DpGraphNestedFan(x):\n    return [x for _ in range(output_count)]\n"
    PARAM_DEFS = {"width": {"type": "int", "min": 1, "max": 8, "default": 1}}
    DESCRIPTION = "嵌套参数引用驱动的动态输出"
    PORTS = {
        "inputs": {"mode": "fixed", "count": 1},
        "outputs": {"mode": "param", "name": "width"},
    }
    OUTER_DEFS = {"width": {"type": "int", "min": 1, "max": 8, "default": 3}}
    INNER_DEFS = {"width": {"type": "int", "min": 1, "max": 8, "default": 2}}
    _OMIT = object()

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.model_path = self.dir / "network.json"
        self.ops_path = self.dir / "network.json.ops.json"
        self.ops_path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "ops": [{
                        "name": self.OP_NAME,
                        "source": self.SOURCE,
                        "description": self.DESCRIPTION,
                        "paramDefs": self.PARAM_DEFS,
                        "ports": self.PORTS,
                    }],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        load_ops(self.model_path)

    def _model(self, count: int, outer_width: object = _OMIT) -> dict[str, object]:
        outputs = [f"y{index}" for index in range(count)]
        outer: dict[str, object] = {
            "paramDefs": self.OUTER_DEFS,
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "C"]},
                **{name: {"dtype": "float32"} for name in outputs},
            },
            "modules": {
                "Inner": {
                    "paramDefs": self.INNER_DEFS,
                    "params": {"width": {"$param": "width"}},
                    "variables": {},
                    "modules": {
                        "fan": {
                            "op": self.OP_NAME,
                            "inputs": ["x"],
                            "outputs": outputs,
                            "params": {"width": {"$param": "width"}},
                        }
                    },
                }
            },
        }
        if outer_width is not self._OMIT:
            outer["params"] = {"width": outer_width}
        return {"version": 2, "variables": {}, "modules": {"Outer": outer}}

    def _load(self, count: int, outer_width: object = _OMIT) -> Document:
        return Document.load(json.dumps(self._model(count, outer_width)))

    def _rejected(self, count: int, outer_width: object, expected: int) -> list[dict[str, str]]:
        with self.assertRaises(DocumentError) as raised:
            self._load(count, outer_width)
        issues = list(raised.exception.issues)
        self.assertTrue(issues)
        text = json.dumps(issues, ensure_ascii=False)
        self.assertIn("输出", text)
        self.assertIn(str(expected), text)
        return issues

    def test_sidecar_loads_ports_and_they_feed_the_fingerprint(self) -> None:
        installed = installed_shape_ops()[self.OP_NAME]
        self.assertEqual(installed.ports, self.PORTS)
        self.assertIs(type(installed.ports), dict)
        expected = _canonical_sha({
            "source": self.SOURCE,
            "paramDefs": self.PARAM_DEFS,
            "description": self.DESCRIPTION,
            "ports": self.PORTS,
        })
        self.assertEqual(sx.op_fingerprint(self.OP_NAME), expected)

    def test_nested_reference_resolves_and_infers_every_output_shape(self) -> None:
        document = self._load(5, outer_width=5)
        shapes = document.shapes()
        for index in range(5):
            self.assertEqual(tuple(shapes[f"y{index}"]), ("B", "C"))
        self.assertFalse(any(name.startswith("y") and name not in
                             {f"y{i}" for i in range(5)} for name in shapes))
        # The raw references survive a dump; derived defaults are not materialized.
        dumped = document.dump()
        raw = json.loads(dumped)
        inner = raw["modules"]["Outer"]["modules"]["Inner"]
        self.assertEqual(inner["params"], {"width": {"$param": "width"}})
        self.assertEqual(inner["modules"]["fan"]["params"], {"width": {"$param": "width"}})
        self.assertEqual(inner["modules"]["fan"]["outputs"], [f"y{i}" for i in range(5)])
        reloaded = Document.load(dumped)
        self.assertEqual(tuple(reloaded.shapes()["y4"]), ("B", "C"))

    def test_nested_default_uses_outer_default_not_inner_default(self) -> None:
        # Outer default 3, Inner default 2, leaf paramDefs default 1: only the
        # explicit two-level ref chain makes three outputs legal.
        document = self._load(3)
        shapes = document.shapes()
        for index in range(3):
            self.assertEqual(tuple(shapes[f"y{index}"]), ("B", "C"))

    def test_output_count_mismatch_is_rejected_not_truncated(self) -> None:
        self._rejected(4, 5, expected=5)
        self._rejected(6, 5, expected=5)
        # The outer default (3) governs when the Outer instance omits params;
        # two outputs (the Inner default) must not be accepted either.
        self._rejected(2, self._OMIT, expected=3)
        self._rejected(4, self._OMIT, expected=3)
        # Exact matches remain valid on both paths.
        self.assertEqual(len([
            name for name in self._load(5, 5).shapes() if name.startswith("y")
        ]), 5)
        self.assertEqual(len([
            name for name in self._load(3).shapes() if name.startswith("y")
        ]), 3)


if __name__ == "__main__":
    unittest.main()
