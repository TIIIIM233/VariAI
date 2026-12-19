"""End-to-end regressions for the restricted DSL's ``broadcast`` builtin.

These tests use the public in-memory boundary only: op_store preview and
registration, reloading the persisted sidecar into fresh registries, and
Module/Document inference.  No HTTP server, network, or real user model is
involved.  Fine-grained grammar and budget cases live in the core unit tests;
here the builtin must survive the whole registration and inference path,
including fixed/dynamic ports, symbols and diagnostics.
"""

from __future__ import annotations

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

import vari_ai.module as module_module  # noqa: E402
import vari_ai.shape_ops as shape_ops_module  # noqa: E402
from vari_ai.app.op_store import (  # noqa: E402
    load_ops,
    ops_path,
    preview_op,
    register_op,
)
from vari_ai.document import Document  # noqa: E402
from vari_ai.module import registered  # noqa: E402
from vari_ai.shape_ops import (  # noqa: E402
    ShapeOpError,
    installed_shape_ops,
)

ONE_OUT = {"mode": "fixed", "count": 1}
DYN_IN = {"mode": "dynamic", "min": 1, "max": None}
TWO_OUT = {"mode": "fixed", "count": 2}
DYN_OUT = {"mode": "dynamic", "min": 1, "max": None}

PAIR = "def BiFlowPair(x, y):\n    return broadcast(x, y)\n"
TRIPLE = "def BiFlowTriple(x, y, z):\n    return broadcast(x, y, z)\n"


def _ports(inputs: dict, outputs: dict | None = None) -> dict:
    return {"inputs": inputs, "outputs": ONE_OUT if outputs is None else outputs}


def _call_position(source: str) -> tuple[int, int]:
    """1-based line and column of the first ``broadcast(`` call."""
    offset = source.index("broadcast(")
    return source.count("\n", 0, offset) + 1, offset - source.rfind("\n", 0, offset)


class UserMatMulExampleTests(unittest.TestCase):
    """The user-confirmed shape function must work from preview through reload."""

    SOURCE = (
        "def MyMatMul(x, y):\n"
        "    batch = broadcast(x[:-2], y[:-2])\n"
        "    return batch + (x[-2], y[-1])\n"
    )

    def test_preview_infers_the_batched_matmul_shape(self) -> None:
        result = preview_op(self.SOURCE, ["B, 1, 16, 32", "1, 8, 32, 64"])
        self.assertEqual(result["name"], "MyMatMul")
        self.assertEqual(result["params"], ["x", "y"])
        self.assertEqual(result["output"], ["B", 8, 16, 64])
        self.assertNotIn("outputs", result)

    def test_register_then_reload_infers_the_same_shape(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            ops = ops_path(path)
            register_op(ops, {}, self.SOURCE)
            saved = json.loads(ops.read_text(encoding="utf-8"))
            self.assertEqual(
                saved,
                {"version": 1, "ops": [
                    {"name": "MyMatMul", "source": self.SOURCE}]},
            )
            document = {
                "version": 2,
                "variables": {
                    "x": {"dtype": "float32", "shape": ["B", 1, 16, 32]},
                    "y": {"dtype": "float32", "shape": [1, 8, 32, 64]},
                    "out": {"dtype": "float32"},
                },
                "modules": {
                    "matmul": {"op": "MyMatMul", "inputs": ["x", "y"],
                               "outputs": ["out"]},
                },
            }
            with (
                mock.patch.dict(shape_ops_module._INSTALLED, {}, clear=True),
                mock.patch.dict(module_module._REGISTRY, {}, clear=True),
            ):
                loaded = load_ops(path)
                self.assertIn("MyMatMul", loaded)
                self.assertIn("MyMatMul", installed_shape_ops())
                self.assertIn("MyMatMul", registered())
                doc = Document.load(json.dumps(document))
                self.assertEqual(doc.shapes()["out"], ("B", 8, 16, 64))


class RegistrationReloadTests(unittest.TestCase):
    def test_dynamic_broadcast_op_reloads_and_infers_symbolic_outputs(self) -> None:
        source = (
            "def BiFlowReloadDyn(*inputs):\n"
            "    return [broadcast(inputs), broadcast(inputs[1:])]\n"
        )
        ports = _ports(DYN_IN, TWO_OUT)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "model.json"
            ops = ops_path(path)
            before = preview_op(source, ["B, 1, 4", "1, N, 1"], ports=ports)
            self.assertEqual(before["outputs"], [["B", "N", 4], [1, "N", 1]])
            register_op(ops, {}, source, ports=ports)
            saved = json.loads(ops.read_text(encoding="utf-8"))
            self.assertEqual(saved["ops"][0]["ports"], ports)
            document = {
                "version": 2,
                "variables": {
                    "a": {"dtype": "float32", "shape": ["B", 1, 4]},
                    "b": {"dtype": "float32", "shape": [1, "N", 1]},
                    "o1": {"dtype": "float32"},
                    "o2": {"dtype": "float32"},
                },
                "modules": {
                    "dyn": {"op": "BiFlowReloadDyn", "inputs": ["a", "b"],
                            "outputs": ["o1", "o2"]},
                },
            }
            with (
                mock.patch.dict(shape_ops_module._INSTALLED, {}, clear=True),
                mock.patch.dict(module_module._REGISTRY, {}, clear=True),
            ):
                loaded = load_ops(path)
                self.assertIn("BiFlowReloadDyn", loaded)
                self.assertIn("BiFlowReloadDyn", installed_shape_ops())
                shapes = Document.load(json.dumps(document)).shapes()
                self.assertEqual(shapes["o1"], ("B", "N", 4))
                self.assertEqual(shapes["o2"], (1, "N", 1))


class LegacyPreviewTests(unittest.TestCase):
    def test_pair_broadcast_uses_native_alignment_symbols_and_scalars(self) -> None:
        cases = [
            (["2, 1, 4", "1, 3, 4"], [2, 3, 4]),
            (["2, 1, 4", "3, 4"], [2, 3, 4]),
            (["B, 1, 4", "1, N, 4"], ["B", "N", 4]),
            (["B", "N"], ["broadcast(B, N)"]),
            (["B", "B"], ["B"]),
            (["", "2, 3"], [2, 3]),
            (["", ""], []),
        ]
        for inputs, expected in cases:
            with self.subTest(inputs=inputs):
                self.assertEqual(preview_op(PAIR, inputs)["output"], expected)

    def test_three_inputs_broadcast_together_with_symbols(self) -> None:
        result = preview_op(TRIPLE, ["B, 1, 4", "1, N, 4", "B, N, 1"])
        self.assertEqual(result["output"], ["B", "N", 4])

    def test_result_shape_can_be_sliced_and_concatenated(self) -> None:
        source = (
            "def BiFlowSlice(x, y):\n"
            "    merged = broadcast(x, y)\n"
            "    return merged[1:] + merged[:1]\n"
        )
        result = preview_op(source, ["2, 1, 4", "1, 3, 4"])
        self.assertEqual(result["output"], [3, 4, 2])

    def test_fixed_ports_preview_matches_native_alignment(self) -> None:
        ports = _ports({"mode": "fixed", "count": 2})
        result = preview_op(PAIR, ["2, 1, 4", "1, 3, 4"], ports=ports)
        self.assertEqual(result["output"], [2, 3, 4])


class DynamicPortPreviewTests(unittest.TestCase):
    def test_inputs_slices_lists_comprehensions_and_direct_shapes(self) -> None:
        source = (
            "def BiFlowDynForms(*inputs):\n"
            "    picked = inputs[1:]\n"
            "    return [\n"
            "        broadcast(inputs),\n"
            "        broadcast(inputs[:1]),\n"
            "        broadcast(picked),\n"
            "        broadcast([inputs[1], inputs[0]]),\n"
            "        broadcast([shape for shape in inputs]),\n"
            "        broadcast(inputs[0], inputs[1]),\n"
            "    ]\n"
        )
        result = preview_op(
            source, ["2, 1, 4", "1, 3, 1"],
            ports=_ports(DYN_IN, DYN_OUT), output_count=6,
        )
        self.assertEqual(result["outputs"], [
            [2, 3, 4],
            [2, 1, 4],
            [1, 3, 1],
            [2, 3, 4],
            [2, 3, 4],
            [2, 3, 4],
        ])
        self.assertEqual(result["output"], [2, 3, 4])

    def test_single_item_slices_and_sequences_are_accepted(self) -> None:
        source = (
            "def BiFlowDynSingle(*inputs):\n"
            "    return [\n"
            "        broadcast(inputs),\n"
            "        broadcast(inputs[:1]),\n"
            "        broadcast([inputs[0]]),\n"
            "    ]\n"
        )
        result = preview_op(
            source, ["4, 5"], ports=_ports(DYN_IN, {"mode": "fixed", "count": 3})
        )
        self.assertEqual(result["outputs"], [[4, 5], [4, 5], [4, 5]])


class BroadcastErrorTests(unittest.TestCase):
    def test_a_single_shape_is_not_a_shapes_sequence(self) -> None:
        dynamic = "def BiFlowDynShape(*inputs):\n    return broadcast(inputs[0])\n"
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(dynamic, ["2, 3"], ports=_ports(DYN_IN, ONE_OUT))
        error = raised.exception
        self.assertEqual(error.code, "arity", error.message)
        self.assertEqual((error.line, error.column), _call_position(dynamic))

    def test_empty_sequences_report_arity_at_the_call(self) -> None:
        source = "def BiFlowDynEmpty(*inputs):\n    return broadcast(inputs)\n"
        ports = _ports({"mode": "dynamic", "min": 0, "max": None})
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(source, [], ports=ports)
        error = raised.exception
        self.assertEqual(error.code, "arity", error.message)
        self.assertEqual((error.line, error.column), _call_position(source))

        literal = "def BiFlowEmptyList(*inputs):\n    return broadcast([])\n"
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(literal, ["2, 3"], ports=_ports(DYN_IN, ONE_OUT))
        error = raised.exception
        self.assertEqual(error.code, "arity", error.message)
        self.assertEqual((error.line, error.column), _call_position(literal))

    def test_incompatible_axes_and_three_inputs_are_shape_errors(self) -> None:
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(PAIR, ["2, 3", "4, 3"])
        error = raised.exception
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), _call_position(PAIR), error.message)
        self.assertIn("广播", error.message)

        # All three inputs are merged as one set, never reduced by max:
        # the concrete 2 and 3 still conflict even though another axis is 1.
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(TRIPLE, ["2", "3", "1"])
        error = raised.exception
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), _call_position(TRIPLE), error.message)


if __name__ == "__main__":
    unittest.main()
