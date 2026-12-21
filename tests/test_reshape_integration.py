"""End-to-end synthetic regressions for dims parameters and explicit reshape.

Only temporary directories and in-memory synthetic documents are used: no real
model, no examples/model.json, no network, no server process, no model run.
Covered: dim/dims validation and text preservation, MyReshape preview and
instances, document + <model>.ops.json save/reopen, a direct-parent reference,
dynamic ports with a matchInputs comprehension, and located negative errors.
Every installed op has a unique Rq-prefixed name and its own temporary model.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
for _entry in (str(ROOT), str(SRC)):
    if _entry not in sys.path:
        sys.path.insert(0, _entry)

from vari_ai.app.op_store import load_ops, ops_path, preview_op  # noqa: E402
from vari_ai.app.server import AppState, _op_error_issue  # noqa: E402
from vari_ai.document import Document  # noqa: E402
from vari_ai.errors import DocumentError  # noqa: E402
from vari_ai.parameters import ParameterError, resolve_params, validate_defs  # noqa: E402
from vari_ai.shape_ops import (  # noqa: E402
    ShapeOpError,
    installed_shape_ops,
    parse_shape_op,
)

MY_SOURCE = "def RqMyReshape(x):\n    return reshape(x, target_shape)\n"
MY_DEFS = {"target_shape": {"type": "dims", "default": ["B", "H", -1]}}
LONG_NAME = "S" * 64


def _mentions_index(message: str, index: int) -> bool:
    """Whether a message names one 0-based dims element (either style)."""
    markers = (
        f"[{index}]",
        f"第 {index + 1} 项",
        f"第{index + 1}项",
        f"第 {index + 1} 个",
        f"下标 {index}",
        f"元素 {index}",
        f"位置 {index}",
        f"index {index}",
    )
    return any(marker in message for marker in markers)


def _leaf(op: str, inputs: list[str], outputs: list[str], **extra: object) -> dict:
    return {"op": op, "inputs": inputs, "outputs": outputs, **extra}


def _model(variables: dict, modules: dict) -> dict:
    return {"version": 2, "variables": variables, "modules": modules}


class DimsParameterSchemaTests(unittest.TestCase):
    """dim/dims schema: allowed forms, originals kept, indexed errors."""

    def test_dims_and_dim_keep_original_text_and_forms(self) -> None:
        defaults = ["B * H", "D // H", 4, -1]
        defs = validate_defs(
            {
                "target_shape": {"type": "dims", "default": defaults},
                "scalar_shape": {"type": "dim", "default": "B * H"},
            }
        )
        self.assertEqual(defs["target_shape"]["default"], defaults)
        self.assertEqual(defs["scalar_shape"]["default"], "B * H")
        resolved = resolve_params(defs, {})
        self.assertEqual(resolved, {"target_shape": defaults, "scalar_shape": "B * H"})
        resolved["target_shape"].append("X")
        self.assertEqual(defs["target_shape"]["default"], defaults)

        accepted = (
            [],
            [-1],
            [-1, -1],
            ["B", -1],
            [1, "B", "B + H", "B * 2 // H", "B % 4", -1],
            ["(B + H) // 2", "B - 1"],
            ["B"] * 64,
        )
        for default in accepted:
            label = default if len(default) < 8 else "<64 items>"
            with self.subTest(default=label):
                out = validate_defs(
                    {"target_shape": {"type": "dims", "default": default}}
                )
                self.assertEqual(out["target_shape"]["default"], default)
        self.assertEqual(
            validate_defs({"target_shape": {"type": "dims"}}),
            {"target_shape": {"type": "dims"}},
        )
        with self.assertRaises(ParameterError) as raised:
            validate_defs(
                {"target_shape": {"type": "dims", "default": ["B"] * 65}}
            )
        self.assertIn("target_shape", str(raised.exception))
        self.assertIn("64", str(raised.exception))

    def test_dims_bad_items_name_parameter_and_index(self) -> None:
        bad_items = [
            0, -2, True, 1.5, None, "12", "-1", "0", "2 + 3", "B +", "B, H",
            " B", "B ", "B; H", "B ** 2", "B.__class__", "B[0]", "len(B)",
            "__import__('os')", "B // 0", LONG_NAME + "X",
            "B" + " + B" * 125,
            " + ".join(["B"] * 60),  # 237 chars, over the 200-node budget
        ]
        for item in bad_items:
            label = item if isinstance(item, str) and len(item) < 30 else type(item).__name__
            with self.subTest(item=label):
                with self.assertRaises(ParameterError) as raised:
                    validate_defs(
                        {"target_shape": {"type": "dims", "default": ["B", item]}}
                    )
                error = raised.exception
                message = str(error)
                self.assertIn("target_shape", message)
                self.assertTrue(_mentions_index(message, 1), message)
                joined = ".".join(str(part) for part in (error.path or ()))
                self.assertIn("target_shape", joined)
                self.assertIn("[1]", joined)

    def test_dim_scalar_expressions_and_old_int_ints(self) -> None:
        under = " + ".join(["B"] * 50)  # 197 chars, under the 200-node budget
        near_limit = " + ".join([LONG_NAME] * 7)  # 466 chars
        for value in (
            "B * H",
            "(B + H) // 2",
            "B % 4",
            "B - 1",
            "B + 1",
            4,
            under,
            near_limit,
        ):
            with self.subTest(value=value if len(str(value)) < 30 else "<long>"):
                out = validate_defs(
                    {"target_shape": {"type": "dim", "default": value}}
                )
                self.assertEqual(out["target_shape"]["default"], value)
        for value in (
            "12", "0", "-1", "B ** 2", "B.__class__", "B[0]", "len(B)",
            "__import__('os')", "B // 0", "B +", " B", LONG_NAME + "X",
            "B" + " + B" * 125, " + ".join(["B"] * 60),
        ):
            with self.subTest(value=value if len(value) < 30 else "<long>"):
                with self.assertRaises(ParameterError) as raised:
                    validate_defs(
                        {"target_shape": {"type": "dim", "default": value}}
                    )
                self.assertIn("target_shape", str(raised.exception))
        # int and ints keep their original constraints.
        validate_defs(
            {
                "width": {"type": "int", "default": 0},
                "sizes": {"type": "ints", "default": [0, -1]},
            }
        )
        with self.assertRaises(ParameterError):
            validate_defs({"sizes": {"type": "ints", "default": ["B", 2]}})
        with self.assertRaises(ParameterError):
            validate_defs({"width": {"type": "int", "default": "B"}})


class MyReshapePreviewTests(unittest.TestCase):
    """MyReshape definition, preview defaults/overrides and located param errors."""

    def test_preview_defaults_overrides_symbolic_and_numeric(self) -> None:
        cases = [
            (["B, H, 4"], None, ["B", "H", 4]),
            (["B, H"], None, ["B", "H", 1]),
            (["B, H, D"], None, ["B", "H", "D"]),
            (["B, H"], ["B", -1], ["B", "H"]),
            (["6, 7"], [2, 3, -1], [2, 3, 7]),
            (["5, 7"], [7, -1], [7, 5]),
            (["B, H, 4"], ["H", "B", -1], ["H", "B", 4]),
            (["B, H, 4"], ["2 * B", "H", -1], ["2 * B", "H", 2]),
            (["1"], [], []),
        ]
        for inputs, target, output in cases:
            with self.subTest(inputs=inputs, target=target):
                params = None if target is None else {"target_shape": target}
                preview = preview_op(
                    MY_SOURCE, inputs, param_defs=MY_DEFS, params=params
                )
                self.assertEqual(preview["name"], "RqMyReshape")
                self.assertEqual(preview["params"], ["x"])
                self.assertEqual(preview["output"], output)

        dim_source = "def RqDimShape(x):\n    return (x[0], target_shape)\n"
        dim_defs = {"target_shape": {"type": "dim", "default": "B * H"}}
        self.assertEqual(
            preview_op(dim_source, ["B, H"], param_defs=dim_defs)["output"],
            ["B", "B * H"],
        )
        self.assertEqual(
            preview_op(
                dim_source,
                ["B, H"],
                param_defs=dim_defs,
                params={"target_shape": "(B + H) // 2"},
            )["output"],
            ["B", "(B + H) // 2"],
        )
        ints_source = "def RqIntsShape(x):\n    return (x[0], len(sizes), sizes[0])\n"
        self.assertEqual(
            preview_op(
                ints_source,
                ["B"],
                param_defs={"sizes": {"type": "ints", "default": [2, 3]}},
            )["output"],
            ["B", 2, 2],
        )
        # An input still named reshape (old op) is data; only a call is the helper.
        legacy = "def RqLegacyReshapeInput(reshape):\n    return reshape\n"
        self.assertEqual(preview_op(legacy, ["B, H"])["output"], ["B", "H"])
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(
                "def RqLegacyReshapeCall(reshape):\n    return reshape(reshape)\n",
                ["B, H"],
            )
        error = raised.exception
        self.assertEqual(
            (error.code, error.line, error.column), ("unsupported", 2, 12), error.message
        )

    def test_preview_bad_dims_value_is_located_on_parameter_element(self) -> None:
        for target, index in (
            (["B", 0], 1),
            (["B", "12"], 1),
            (["B", "len(B)"], 1),
            (["B", "B ** 2"], 1),
            ([-1, 0], 1),
        ):
            with self.subTest(target=target):
                with self.assertRaises(ShapeOpError) as raised:
                    preview_op(
                        MY_SOURCE,
                        ["B, H"],
                        param_defs=MY_DEFS,
                        params={"target_shape": target},
                    )
                error = raised.exception
                self.assertEqual(error.code, "param", error.message)
                self.assertEqual(error.path, f"params.target_shape[{index}]")
                self.assertIn("target_shape", error.message)
                self.assertTrue(_mentions_index(error.message, index), error.message)
        for target in (0, "B, H, -1", None):
            with self.subTest(target=target):
                with self.assertRaises(ShapeOpError) as raised:
                    preview_op(
                        MY_SOURCE,
                        ["B, H"],
                        param_defs=MY_DEFS,
                        params={"target_shape": target},
                    )
                error = raised.exception
                self.assertEqual(error.code, "param", error.message)
                self.assertEqual(error.path, "params.target_shape")
                self.assertIn("target_shape", error.message)
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(
                MY_SOURCE, ["B, H"], param_defs={"target_shape": {"type": "dims"}}, params={}
            )
        self.assertEqual(raised.exception.code, "param")
        self.assertIn("target_shape", raised.exception.message)

    def test_definition_bad_dims_default_is_located(self) -> None:
        for item in (0, "12", "B // 0", "len(B)"):
            with self.subTest(item=item):
                with self.assertRaises(ShapeOpError) as raised:
                    parse_shape_op(
                        MY_SOURCE,
                        check_registry=False,
                        param_defs={
                            "target_shape": {"type": "dims", "default": ["B", item]}
                        },
                    )
                error = raised.exception
                self.assertEqual(error.code, "param", error.message)
                self.assertTrue(error.path.startswith("paramDefs"), error.path)
                self.assertIn("target_shape", error.message)
                self.assertTrue(_mentions_index(error.message, 1), error.message)


class ReshapeErrorLocationTests(unittest.TestCase):
    """Failures of the explicit helper carry the call site, never a bare message."""

    def _error(self, inputs: list[str], target: list):
        defs = {"target_shape": {"type": "dims", "default": target}}
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(MY_SOURCE, inputs, param_defs=defs)
        return raised.exception

    def _assert_located(self, error: ShapeOpError, *, column: int = 12) -> None:
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (2, column), error.message)
        issue = _op_error_issue(error)
        self.assertEqual(issue["path"], f"第 2 行第 {column} 列")
        self.assertEqual((issue["line"], issue["column"]), (2, column))
        self.assertEqual(issue["code"], "shape")

    def test_non_divisible_and_unprovable_are_located(self) -> None:
        for inputs, target, words in (
            (["6"], [4, -1], ("整除",)),
            (["5, 7"], [2, -1], ("整除",)),
            (["B, H"], ["D", -1], ("证明", "未知", "不能确定")),
            (["B, H"], [2, -1], ("证明", "未知", "不能确定")),
        ):
            with self.subTest(inputs=inputs, target=target):
                error = self._error(inputs, target)
                self._assert_located(error)
                self.assertTrue(
                    any(word in error.message for word in words), error.message
                )

    def test_multiple_placeholders_and_total_mismatch_are_located(self) -> None:
        error = self._error(["2, 3"], [-1, -1])
        self._assert_located(error)
        self.assertIn("-1", error.message)
        for target in ([2, 2], []):
            with self.subTest(target=target):
                error = self._error(["2, 3"], target)
                self._assert_located(error)
                self.assertTrue(
                    any(
                        word in error.message
                        for word in ("总", "相等", "元素", "整除")
                    ),
                    error.message,
                )

    def test_unhandled_minus_one_is_not_a_legal_output(self) -> None:
        defs = {"target_shape": {"type": "dims", "default": ["B", -1]}}
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(
                "def RqLeakDims(x):\n    return target_shape\n",
                ["B, H"],
                param_defs=defs,
            )
        error = raised.exception
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (2, 12), error.message)
        self.assertIn("-1", error.message)

        with self.assertRaises(ShapeOpError) as raised:
            preview_op("def RqNegLiteral(x):\n    return (x[0], -1)\n", ["B, H"])
        error = raised.exception
        self.assertEqual(error.line, 2, error.message)
        self.assertTrue("-1" in error.message or "负" in error.message, error.message)

    def test_reshape_argument_errors_are_located(self) -> None:
        cases = (
            ("def RqArityReshape(x):\n    return reshape(x)\n", {}, "arity", 12),
            (
                "def RqThreeArgReshape(x):\n    return reshape(x, target_shape, x)\n",
                MY_DEFS,
                "arity",
                12,
            ),
            (
                "def RqKeywordReshape(x):\n    return reshape(x, shape=target_shape)\n",
                MY_DEFS,
                "unsupported",
                12,
            ),
            (
                "def RqDimFirstReshape(x):\n    return reshape(x[0], target_shape)\n",
                MY_DEFS,
                "shape",
                20,
            ),
            (
                "def RqDimSecondReshape(x):\n    return reshape(x, target_shape[0])\n",
                MY_DEFS,
                "shape",
                23,
            ),
        )
        for source, defs, code, column in cases:
            with self.subTest(code=code, column=column):
                with self.assertRaises(ShapeOpError) as raised:
                    preview_op(source, ["B, H"], param_defs=defs)
                error = raised.exception
                self.assertEqual(error.code, code, error.message)
                self.assertEqual((error.line, error.column), (2, column), error.message)


class DocumentAndSidecarRoundtripTests(unittest.TestCase):
    """v2 document + <model>.ops.json companion, instances and references."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "reshape-model.json"

    def test_document_and_ops_sidecar_save_reopen(self) -> None:
        name = "RqMyReshapeDoc"
        source = f"def {name}(x):\n    return reshape(x, target_shape)\n"
        defs = {"target_shape": {"type": "dims", "default": ["B", "H", -1]}}
        self.assertFalse(ops_path(self.path).exists())
        preview = preview_op(source, ["B, H, 4"], param_defs=defs)
        self.assertEqual(preview["output"], ["B", "H", 4])
        self.assertFalse(ops_path(self.path).exists())
        self.assertNotIn(name, installed_shape_ops())

        state = AppState(self.path)
        op = state.register_op(source, param_defs=defs, description="合成 MyReshape")
        self.assertEqual((op.name, op.param_defs), (name, defs))
        sidecar_path = ops_path(self.path)
        self.assertTrue(sidecar_path.exists())
        stored = json.loads(sidecar_path.read_text(encoding="utf-8"))
        self.assertEqual(stored["version"], 1)
        entry = next(item for item in stored["ops"] if item["name"] == name)
        self.assertEqual(
            entry,
            {
                "name": name,
                "source": source,
                "description": "合成 MyReshape",
                "paramDefs": defs,
            },
        )

        model = _model(
            {
                "x": {"dtype": "float32", "shape": ["B", "H", 4]},
                "y": {"dtype": "float32", "shape": ["B", 6]},
                "z": {"dtype": "float32", "shape": [6, 7]},
                "out1": {"dtype": "float32"},
                "out2": {"dtype": "float32"},
                "out3": {"dtype": "float32"},
                "out4": {"dtype": "float32"},
            },
            {
                "first": _leaf(name, ["x"], ["out1"]),
                "partial": _leaf(
                    name, ["y"], ["out2"], params={"target_shape": ["B", -1]}
                ),
                "numeric": _leaf(
                    name, ["z"], ["out3"], params={"target_shape": [2, 3, -1]}
                ),
                "original_text": _leaf(
                    name,
                    ["x"],
                    ["out4"],
                    params={"target_shape": ["B + 0", "H", -1]},
                ),
            },
        )
        payload = state.replace(model)
        expected = {
            "out1": ["B", "H", 4],
            "out2": ["B", 6],
            "out3": [2, 3, 7],
            "out4": ["B", "H", 4],
        }
        for key, shape in expected.items():
            self.assertEqual(payload["shapes"][key], shape, key)
        doc = payload["doc"]
        self.assertNotIn("params", doc["modules"]["first"])
        self.assertEqual(
            doc["modules"]["partial"]["params"], {"target_shape": ["B", -1]}
        )
        self.assertEqual(
            doc["modules"]["numeric"]["params"], {"target_shape": [2, 3, -1]}
        )
        self.assertEqual(
            doc["modules"]["original_text"]["params"],
            {"target_shape": ["B + 0", "H", -1]},
        )
        self.assertNotIn("def ", state.text)
        self.assertNotIn("paramDefs", state.text)

        self.assertTrue(state.save()["model"])
        self.assertEqual(
            json.loads(sidecar_path.read_text(encoding="utf-8")), stored
        )
        reloaded = AppState(self.path)
        self.assertEqual(reloaded.text, state.text)
        shapes = reloaded.payload()["shapes"]
        for key, shape in expected.items():
            self.assertEqual(shapes[key], shape, key)
        self.assertEqual(reloaded.ops[name].param_defs, defs)
        self.assertEqual(reloaded.ops[name].description, "合成 MyReshape")
        self.assertEqual(load_ops(self.path)[name].param_defs, defs)

    def test_nested_reference_resolves_and_reopens(self) -> None:
        name = "RqMyReshapeRef"
        source = f"def {name}(x):\n    return reshape(x, target_shape)\n"
        state = AppState(self.path)
        state.register_op(
            source, param_defs={"target_shape": {"type": "dims", "default": ["B", "H", -1]}}
        )
        outer = {
            "paramDefs": {
                "target_shape": {"type": "dims", "default": ["B", "H", -1]}
            },
            "params": {"target_shape": ["B", -1]},
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "H"]},
                "out": {"dtype": "float32"},
            },
            "modules": {
                "r": _leaf(
                    name,
                    ["x"],
                    ["out"],
                    params={"target_shape": {"$param": "target_shape"}},
                )
            },
        }
        model = _model({}, {"Outer": outer})
        payload = state.replace(model)
        self.assertEqual(payload["scope_shapes"]["Outer"]["out"], ["B", "H"])
        doc = payload["doc"]
        self.assertEqual(
            doc["modules"]["Outer"]["params"], {"target_shape": ["B", -1]}
        )
        self.assertEqual(
            doc["modules"]["Outer"]["modules"]["r"]["params"],
            {"target_shape": {"$param": "target_shape"}},
        )
        state.save()
        self.assertEqual(
            AppState(self.path).payload()["scope_shapes"]["Outer"]["out"],
            ["B", "H"],
        )

        # Without an explicit outer value the subgraph default drives the leaf.
        defaulted = json.loads(json.dumps(model))
        del defaulted["modules"]["Outer"]["params"]
        payload = state.replace(defaulted)
        self.assertEqual(payload["scope_shapes"]["Outer"]["out"], ["B", "H", 1])
        state.save()
        self.assertEqual(
            AppState(self.path).payload()["scope_shapes"]["Outer"]["out"],
            ["B", "H", 1],
        )

    def test_nested_reference_failure_is_located(self) -> None:
        name = "RqMyReshapeRefFail"
        source = f"def {name}(x):\n    return reshape(x, target_shape)\n"
        state = AppState(self.path)
        state.register_op(
            source, param_defs={"target_shape": {"type": "dims", "default": ["B", "H", -1]}}
        )
        outer = {
            "paramDefs": {
                "target_shape": {"type": "dims", "default": ["B", "H", -1]}
            },
            "params": {"target_shape": [4, -1]},
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "H"]},
                "out": {"dtype": "float32"},
            },
            "modules": {
                "r": _leaf(
                    name,
                    ["x"],
                    ["out"],
                    params={"target_shape": {"$param": "target_shape"}},
                )
            },
        }
        with self.assertRaises(DocumentError) as raised:
            state.replace(_model({}, {"Outer": outer}))
        issue = raised.exception.issues[0]
        self.assertEqual(issue["path"], "modules.Outer.modules.r")
        self.assertEqual(issue["code"], "shape")
        self.assertIn("第 2 行第 12 列", issue["message"])
        self.assertTrue(
            any(term in issue["message"] for term in ("整除", "证明", "未知")),
            issue["message"],
        )
        self.assertEqual(state.payload()["doc"]["modules"], {})
        self.assertFalse(self.path.exists())

    def test_document_dims_errors_locate_parameter_and_index(self) -> None:
        bad_defs = _model(
            {},
            {
                "Block": {
                    "paramDefs": {
                        "target_shape": {"type": "dims", "default": ["B", 0]}
                    },
                    "variables": {},
                    "modules": {},
                }
            },
        )
        with self.assertRaises(DocumentError) as raised:
            Document.load(json.dumps(bad_defs))
        issue = raised.exception.issues[0]
        self.assertEqual(
            issue["path"], "modules.Block.paramDefs.target_shape.default[1]"
        )
        self.assertIn("target_shape", issue["message"])
        self.assertIn("[1]", issue["message"])

        name = "RqMyReshapeDocParam"
        source = f"def {name}(x):\n    return reshape(x, target_shape)\n"
        state = AppState(self.path)
        state.register_op(
            source, param_defs={"target_shape": {"type": "dims", "default": ["B", "H", -1]}}
        )
        bad_value = _model(
            {
                "x": {"dtype": "float32", "shape": ["B", "H"]},
                "out": {"dtype": "float32"},
            },
            {
                "m1": _leaf(
                    name, ["x"], ["out"], params={"target_shape": ["B", 0]}
                )
            },
        )
        with self.assertRaises(DocumentError) as raised:
            state.replace(bad_value)
        issue = raised.exception.issues[0]
        self.assertEqual(issue["path"], "modules.m1.params.target_shape[1]")
        self.assertIn("target_shape", issue["message"])
        self.assertIn("[1]", issue["message"])
        self.assertEqual(state.payload()["doc"]["modules"], {})


class DynamicPortsReshapeEachTests(unittest.TestCase):
    """dims + reshape inside a matchInputs comprehension over dynamic inputs."""

    EACH_SOURCE = (
        "def RqMyReshapeEach(*inputs):\n"
        "    return [reshape(item, target_shape) for item in inputs]\n"
    )
    EACH_DEFS = {"target_shape": {"type": "dims", "default": ["B", "H", -1]}}
    EACH_PORTS = {
        "inputs": {"mode": "dynamic", "min": 1, "max": None},
        "outputs": {"mode": "matchInputs"},
    }

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.path = self.dir / "reshape-each.json"

    def test_dynamic_ports_comprehension_preview_save_reopen(self) -> None:
        preview = preview_op(
            self.EACH_SOURCE,
            ["B, H, 4", "B, H"],
            param_defs=self.EACH_DEFS,
            ports=self.EACH_PORTS,
        )
        self.assertEqual(preview["name"], "RqMyReshapeEach")
        self.assertEqual(preview["params"], [])
        self.assertEqual(preview["outputs"], [["B", "H", 4], ["B", "H", 1]])
        self.assertEqual(preview["output"], ["B", "H", 4])
        preview = preview_op(
            self.EACH_SOURCE,
            ["6, 7", "6, 6"],
            param_defs=self.EACH_DEFS,
            ports=self.EACH_PORTS,
            params={"target_shape": [2, 3, -1]},
        )
        self.assertEqual(preview["outputs"], [[2, 3, 7], [2, 3, 6]])

        state = AppState(self.path)
        op = state.register_op(
            self.EACH_SOURCE,
            param_defs=self.EACH_DEFS,
            ports=self.EACH_PORTS,
        )
        self.assertEqual((op.ports, op.param_defs), (self.EACH_PORTS, self.EACH_DEFS))
        model = _model(
            {
                "x1": {"dtype": "float32", "shape": ["B", "H", 4]},
                "x2": {"dtype": "float32", "shape": ["B", "H"]},
                "o1": {"dtype": "float32"},
                "o2": {"dtype": "float32"},
            },
            {
                "each": _leaf("RqMyReshapeEach", ["x1", "x2"], ["o1", "o2"])
            },
        )
        payload = state.replace(model)
        self.assertEqual(payload["shapes"]["o1"], ["B", "H", 4])
        self.assertEqual(payload["shapes"]["o2"], ["B", "H", 1])
        self.assertNotIn("ports", state.text)
        state.save()
        sidecar = json.loads(ops_path(self.path).read_text(encoding="utf-8"))
        entry = next(
            item for item in sidecar["ops"] if item["name"] == "RqMyReshapeEach"
        )
        self.assertEqual(
            (entry["paramDefs"], entry["ports"]),
            (self.EACH_DEFS, self.EACH_PORTS),
        )
        reloaded = AppState(self.path)
        self.assertEqual(reloaded.payload()["shapes"]["o1"], ["B", "H", 4])
        self.assertEqual(reloaded.payload()["shapes"]["o2"], ["B", "H", 1])
        self.assertEqual(reloaded.ops["RqMyReshapeEach"].ports, self.EACH_PORTS)

    def test_dynamic_ports_reshape_failure_is_located(self) -> None:
        # A distinct name keeps this preview independent from the registered
        # RqMyReshapeEach (previewing a registered name reports op-exists).
        bad_source = (
            "def RqMyReshapeEachBad(*inputs):\n"
            "    return [reshape(item, target_shape) for item in inputs]\n"
        )
        with self.assertRaises(ShapeOpError) as raised:
            preview_op(
                bad_source,
                ["B, H, 4"],
                param_defs=self.EACH_DEFS,
                ports=self.EACH_PORTS,
                params={"target_shape": [6, -1]},
            )
        error = raised.exception
        self.assertEqual(error.code, "shape", error.message)
        self.assertEqual((error.line, error.column), (2, 13), error.message)
        self.assertTrue(
            any(term in error.message for term in ("整除", "证明", "未知")),
            error.message,
        )


if __name__ == "__main__":
    unittest.main()
