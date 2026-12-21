"""Synthetic offline tests for `dim` expressions and `dims` lists in the bundled skill.

The validator under test is self-contained (standard library only, never imports
vari_ai); every model, plan and output is written under a private temporary root.
One optional read-only differential test imports the core parameters module to
compare accept/reject outcomes for the same contract vectors.
"""
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

sys.dont_write_bytecode = True
WORKTREE = Path(__file__).resolve().parents[1]
SKILL = WORKTREE / ".agents" / "skills" / "variai-edit"
SCRIPTS = SKILL / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import variai_build as BUILD  # noqa: E402
import variai_edit as EDIT  # noqa: E402
import variai_graph as GRAPH  # noqa: E402
import variai_params as VP  # noqa: E402

MAX = 9_007_199_254_740_991
OVER = MAX + 1

VALID_DIM_EXPRESSIONS = [
    "B", "batch_2", "Width_1", "A" * 64,
    "B + 1", "B - 1", "B * H", "B // 2", "B % 2",
    "(B + H) // 2", "B * (H + 1) // D", "N % 4 - 1",
    "B  +  1", "( B + 1 ) * 2 // 3", "B + -1", "-9007199254740991 + B",
    "-B", "B + 0*N", "N-N", "B*0", "3*N - N - 2*N", "B + 0",
    "B // (N - 1)", "B % (H + 1)", "B // (2 * H)",
    "B + 9007199254740991",
    "B" + " " * 496 + "+ B",  # exactly 500 characters
    " + ".join(["B"] * 50),  # 199 AST nodes, inside the 200 budget
]

INVALID_DIM_EXPRESSIONS = [
    "", " ", "  B", "B ", "B\n+ 1", "B + 1 # comment", "#",
    "16", "0", "-1", "1 + 2", "2 * 3", "1.5", "'B'",
    "_x", "中文", "B中", "A" * 65, "class", "for", "constructor", "prototype", "__proto__",
    "B ** 2", "abs(B)", "pow(B, 2)", "broadcast(B, H)", "len(B)",
    "B.real", "B[0]", "B if H else 1", "lambda: B", "B and H", "B == H",
    "B, H", "[B]", "{B}", "B = 1",
    "B + 1.5", "B + True", "B + None", "B + 1j", "B + 'x'",
    "B + 9007199254740992", "B - 9007199254740992",
    "B + 0x10", "B + 0b1", "B + 0o10", "B + 1_000", "B + 1_2", "B + 00", "B + 01", "B + 000",
    "B + 0_0", "B + 0x0", "B\t+\t1", "B\u00a0+ 1", "B\x00+ 1",
    "B * ", "(B + 1", "B +", "B **", "B // ",
    "+B", "(+B)", "B + +1",
    "B // 0", "B % 0", "B // (2 - 2)", "B % (2 - 2)", "B // (N - N)", "B % (N * 0)",
    "B // (1 // 2)", "B // (4 // 5)", "B % (4 % 4)", "N - N - 1", "N * 0 - 1",
    "(-2*B)//B", "(B - 2*B)//B", "(B*H - 3*B*H)//(B*H)",
    "B at C", "B @ C", "B << 1", "B & 1", "B | C", "not B", "B == C",
    "B if C else H", "(B, H)", "(B := C)", "~B", "B / 2",
    "B + " + "B + " * 100 + "B",  # 403 AST nodes (over the 200 budget)
    " + ".join(["B"] * 51),  # 203 AST nodes (over the 200 budget)
    "B" + " " * 497 + "+ B",  # 501 characters
]


def _outcome(module, name, *args, **kwargs):
    try:
        value = getattr(module, name)(*args, **kwargs)
        return ("ok", json.loads(json.dumps(value, sort_keys=True)))
    except ValueError:
        return ("error",)


class DimExpressionContractTests(unittest.TestCase):
    def test_valid_expressions_are_kept_verbatim(self):
        for text in VALID_DIM_EXPRESSIONS:
            with self.subTest(text=text[:40], length=len(text)):
                defs = VP.validate_defs({"d": {"type": "dim", "default": text}})
                self.assertEqual(defs["d"]["default"], text, "must not canonicalize or materialize")
                resolved = VP.resolve_params({"d": {"type": "dim"}}, {"d": text})
                self.assertEqual(resolved["d"], text)

    def test_invalid_expressions_are_rejected_for_defs_and_values(self):
        for text in INVALID_DIM_EXPRESSIONS:
            with self.subTest(text=text[:40], length=len(text)):
                with self.assertRaises(ValueError) as raised:
                    VP.validate_defs({"d": {"type": "dim", "default": text}})
                self.assertIn("d", str(raised.exception))
                with self.assertRaises(ValueError):
                    VP.resolve_params({"d": {"type": "dim"}}, {"d": text})

    def test_dim_int_boundaries_are_unchanged(self):
        for value in (1, 7, MAX):
            self.assertEqual(VP.resolve_params({"d": {"type": "dim"}}, {"d": value}), {"d": value})
        for value in (0, -1, True, False, 1.0, MAX + 1, None, [], {}):
            with self.subTest(value=repr(value)):
                with self.assertRaises(ValueError):
                    VP.resolve_params({"d": {"type": "dim"}}, {"d": value})

    def test_int_and_ints_keep_their_old_contract(self):
        self.assertEqual(VP.resolve_params({"n": {"type": "int"}}, {"n": -2}), {"n": -2})
        for bad in ("B", "B + 1", "-1", 1.0, True, MAX + 1):
            with self.subTest(bad=repr(bad)):
                with self.assertRaises(ValueError):
                    VP.resolve_params({"n": {"type": "int"}}, {"n": bad})
        self.assertEqual(VP.resolve_params({"s": {"type": "ints"}}, {"s": [0, -1, MAX]}),
                         {"s": [0, -1, MAX]})
        for bad in (["B"], ["B * 2"], ["-1"], [-1.0], [True], "1", [1] * 65, [OVER]):
            with self.subTest(bad=repr(bad)[:30]):
                with self.assertRaises(ValueError):
                    VP.resolve_params({"s": {"type": "ints"}}, {"s": bad})

    def test_public_type_enumeration_and_limits(self):
        self.assertIn("dim", VP.PARAM_TYPES)
        self.assertIn("dims", VP.PARAM_TYPES)
        self.assertEqual(VP.PARAM_TYPES[-2:], ("dim", "dims"))
        self.assertEqual(VP.MAX_DIMS_ITEMS, 64)
        self.assertEqual(VP.MAX_DIM_EXPR_CHARS, 500)
        self.assertEqual(VP.MAX_DIM_EXPR_NODES, 200)


class DimsContractTests(unittest.TestCase):
    def test_valid_dims_forms_are_accepted_in_order_and_verbatim(self):
        self.assertEqual(VP.resolve_params({"t": {"type": "dims"}}, {"t": []}), {"t": []})
        cases = [
            ["B", "H", -1],
            [-1],
            [1, "B", "H * 2 // 3", -1],
            ["B * H // 4", "(B + H) // 2", "N % 4", -1],
            [MAX, "A" * 64],
            [1, "B", "H * 2", -1] * 16,  # exactly 64 items
        ]
        for value in cases:
            with self.subTest(value=str(value)[:60]):
                defs = VP.validate_defs({"t": {"type": "dims", "default": value}})
                self.assertEqual(defs["t"]["default"], value)
                self.assertIsNot(defs["t"]["default"], value, "validate_defs must deep-copy")
                source = list(value)
                resolved = VP.resolve_params({"t": {"type": "dims"}}, {"t": source})
                self.assertEqual(resolved["t"], source)
                self.assertIsNot(resolved["t"], source, "resolve_params must return a new list")

    def test_invalid_dims_shapes_and_items_are_rejected_with_param_and_index(self):
        defs_cases = [
            None, "B", 1, True, {"$param": "x"}, (1, 2),
            [0], [-2], [True], [False], [1.0], ["1"], ["0"], ["-1"], [""], [None],
            ["_x"], ["中文"], ["class"], ["A" * 65], ["B ** 2"], ["abs(B)"], ["B // 0"],
            ["N - N - 1"], ["B + 9007199254740992"], [[1]], [{"a": 1}],
            ["B", 0], ["B", -2], ["B", False], ["B", "-1"],
            [1] * 65, [1] * 64 + ["B"],
        ]
        for value in defs_cases:
            with self.subTest(value=str(value)[:60]):
                with self.assertRaises(ValueError) as raised:
                    VP.validate_defs({"target_shape": {"type": "dims", "default": value}})
                self.assertIn("target_shape", str(raised.exception))
                with self.assertRaises(ValueError):
                    VP.resolve_params({"target_shape": {"type": "dims"}}, {"target_shape": value})

        with self.assertRaises(ValueError) as raised:
            VP.validate_defs({"target_shape": {"type": "dims", "default": ["B", "H", 0]}})
        message = str(raised.exception)
        self.assertIn("target_shape", message)
        self.assertIn("[2]", message, "the 0-based item index must be located")
        with self.assertRaises(ValueError) as raised:
            VP.resolve_params({"target_shape": {"type": "dims"}}, {"target_shape": ["B", 0]})
        message = str(raised.exception)
        self.assertIn("target_shape", message)
        self.assertIn("[1]", message)

    def test_dims_schema_edges_and_references(self):
        self.assertEqual(VP.validate_defs({"t": {"type": "dims", "required": True}}),
                         {"t": {"type": "dims", "required": True}})
        self.assertEqual(VP.validate_defs({"t": {"type": "dims", "default": [], "required": False}}),
                         {"t": {"type": "dims", "default": [], "required": False}})
        for body in (
            {"type": "dims", "required": False},
            {"type": "dims", "min": 0, "default": []},
            {"type": "dims", "max": 4, "default": []},
            {"type": "dims", "choices": ["B"], "default": ["B"]},
            {"type": "dims", "default": None},
        ):
            with self.subTest(body=body):
                with self.assertRaises(ValueError):
                    VP.validate_defs({"t": body})
        with self.assertRaises(ValueError):
            VP.resolve_params({"t": {"type": "dims"}}, {})
        resolved = VP.resolve_params(
            {"t": {"type": "dims"}},
            {"t": {"$param": "outer_shape"}},
            {"outer_shape": ["B", "H * 2", -1]},
        )
        self.assertEqual(resolved["t"], ["B", "H * 2", -1])
        with self.assertRaises(ValueError) as raised:
            VP.resolve_params(
                {"t": {"type": "dims"}},
                {"t": {"$param": "outer_shape"}},
                {"outer_shape": ["B", 0]},
            )
        self.assertIn("t", str(raised.exception))
        self.assertIn("[1]", str(raised.exception))


class DimsSkillFlowTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.models = self.root / "models"
        self.plans = self.root / "plans"
        self.models.mkdir()
        self.plans.mkdir()
        self._no = 0

    def run_cli(self, module, argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = module.main([str(item) for item in argv])
        text = out.getvalue()
        try:
            data = json.loads(text)
        except ValueError:
            data = None
        return rc, data, text, err.getvalue()

    def ok(self, module, argv):
        rc, data, text, err = self.run_cli(module, argv)
        self.assertEqual(rc, 0, msg="CLI failed: " + text + "\n" + err)
        self.assertIsInstance(data, dict, msg=text)
        self.assertIs(data.get("ok"), True, msg=text)
        return data

    def refused(self, module, argv, *words):
        rc, data, text, err = self.run_cli(module, argv)
        self.assertNotEqual(rc, 0, msg="expected refusal: " + text + "\n" + err)
        self.assertIsInstance(data, dict, msg=text)
        self.assertIs(data.get("ok"), False, msg=text)
        message = str(data.get("error") or "")
        for word in words:
            self.assertIn(word.lower(), message.lower(), msg="missing " + repr(word) + " in: " + message)
        return data

    def reshape_ops(self):
        return {
            "version": 1,
            "ops": [{
                "name": "MyReshape",
                "source": "def MyReshape(x):\n    return reshape(x, target_shape)\n",
                "description": "把 x 重排为目标形状；target_shape 可含一个 -1 占位。",
                "paramDefs": {
                    "target_shape": {"type": "dims", "default": ["B", "H", -1]},
                    "fold": {"type": "dim", "default": "B * H // 4"},
                },
            }],
        }

    def reshape_doc(self):
        return {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "H", "D"]},
                "y": {"dtype": "float32", "shape": ["B", "H * D"]},
            },
            "modules": {
                "Block": {
                    "description": "带 dims 参数的合成块",
                    "paramDefs": {
                        "target_shape": {"type": "dims", "default": ["B", "H", -1]},
                        "fold": {"type": "dim", "default": "B * H // 4"},
                    },
                    "params": {"target_shape": ["B", "H", -1], "fold": "B * H // 4"},
                    "variables": {},
                    "modules": {
                        "reshape": {
                            "op": "MyReshape",
                            "inputs": ["x"],
                            "outputs": ["y"],
                            "params": {
                                "target_shape": {"$param": "target_shape"},
                                "fold": {"$param": "fold"},
                            },
                        },
                    },
                },
            },
        }

    def write_model(self, name, doc, ops=None):
        path = self.models / name
        path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        if ops is not None:
            path.with_name(path.name + ".ops.json").write_text(
                json.dumps(ops, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return path

    def scope(self, mapped, path):
        for scope in mapped["scopes"]:
            if scope["path"] == list(path):
                return scope
        return None

    def edit(self, model, plan, name):
        self._no += 1
        plan_path = self.plans / ("plan-%d.json" % self._no)
        plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        base = self.ok(EDIT, ["inspect", str(model)])["base"]
        out_dir = self.root / ("stage-%d" % self._no)
        out_dir.mkdir()
        out = out_dir / name
        return ["edit", str(model), "--base", base, "--plan", str(plan_path), "--out", str(out)], out

    def test_map_accepts_dims_and_expression_params_verbatim(self):
        ops = self.reshape_ops()
        model = self.write_model("reshape.json", self.reshape_doc(), ops)
        mapped = self.ok(GRAPH, ["map", str(model)])
        self.assertIs(mapped["structure_ok"], True, msg=str(mapped["issues"]))
        self.assertEqual(mapped["issues"], [])
        self.assertEqual(mapped["ops_meta"]["MyReshape"]["paramDefs"], ops["ops"][0]["paramDefs"])
        block = self.scope(mapped, ["Block"])
        self.assertEqual(block["resolvedParams"],
                         {"target_shape": ["B", "H", -1], "fold": "B * H // 4"})
        reshape = block["modules"]["reshape"]
        self.assertEqual(reshape["params"]["target_shape"], {"$param": "target_shape"},
                         "references must stay raw in stored data")
        self.assertEqual(reshape["resolvedParams"],
                         {"target_shape": ["B", "H", -1], "fold": "B * H // 4"})
        serialized = json.dumps(mapped, ensure_ascii=False)
        self.assertNotIn("return reshape", serialized)

    def test_edit_writes_original_expressions_and_rejects_bad_dims(self):
        model = self.write_model("reshape.json", self.reshape_doc(), self.reshape_ops())
        defs = {
            "target_shape": {"type": "dims", "default": ["B", "H * 2", -1]},
            "fold": {"type": "dim", "default": "(B + H) // 2"},
        }
        values = {"target_shape": ["B", "H * 2", -1], "fold": "(B + H) // 2"}
        argv, out = self.edit(model, [
            {"op": "param_defs", "scope": ["Block"], "value": defs},
            {"op": "params", "scope": ["Block"], "kind": "scope", "value": values},
        ], "dims-edited.json")
        data = self.ok(GRAPH, argv)
        self.assertEqual(data["steps"], 2)
        doc = json.loads(out.read_text(encoding="utf-8"))
        block = doc["modules"]["Block"]
        self.assertEqual(block["paramDefs"], defs, "definition expressions must be stored verbatim")
        self.assertEqual(block["params"], values, "instance expressions must be stored verbatim")
        self.assertEqual(block["modules"]["reshape"]["params"]["target_shape"],
                         {"$param": "target_shape"}, "references must not be materialized")
        out.with_name(out.name + ".ops.json").write_text(
            json.dumps(self.reshape_ops(), ensure_ascii=False), encoding="utf-8")
        mapped = self.ok(GRAPH, ["map", str(out)])
        self.assertIs(mapped["structure_ok"], True, msg=str(mapped["issues"]))
        block_map = self.scope(mapped, ["Block"])
        self.assertEqual(block_map["resolvedParams"], values)
        self.assertEqual(block_map["modules"]["reshape"]["resolvedParams"], values)

        bad_plans = [
            ({"op": "params", "scope": ["Block"], "kind": "scope",
              "value": {"target_shape": ["B", 0]}}, ("target_shape", "[1]")),
            ({"op": "params", "scope": ["Block"], "kind": "scope",
              "value": {"target_shape": ["B", -2]}}, ("target_shape", "[1]")),
            ({"op": "params", "scope": ["Block"], "kind": "scope",
              "value": {"fold": "B ** 2"}}, ("fold",)),
            ({"op": "params", "scope": ["Block"], "kind": "scope",
              "value": {"fold": "N - N - 1"}}, ("fold",)),
            ({"op": "param_defs", "scope": ["Block"],
              "value": {"target_shape": {"type": "dims", "default": ["B", "N // 0"]}}},
             ("target_shape", "[1]")),
            ({"op": "param_defs", "scope": ["Block"],
              "value": {"target_shape": {"type": "dims", "default": "B"}}},
             ("target_shape",)),
        ]
        for index, (step, words) in enumerate(bad_plans):
            with self.subTest(case=index):
                argv, out = self.edit(model, [step], "bad-%d.json" % index)
                self.refused(GRAPH, argv, *words)
                self.assertFalse(out.exists(), "a refused plan must not write a candidate")

    def test_build_validates_dims_metadata_before_any_checker(self):
        ops = self.reshape_ops()
        BUILD._parse_ops_candidate(json.dumps(ops, ensure_ascii=False).encode("utf-8"), "ops.json")
        bad = self.reshape_ops()
        bad["ops"][0]["paramDefs"]["target_shape"]["default"] = ["B", -1, 0]
        with self.assertRaises(EDIT.Failure) as raised:
            BUILD._parse_ops_candidate(json.dumps(bad, ensure_ascii=False).encode("utf-8"), "ops.json")
        message = str(raised.exception)
        self.assertIn("target_shape", message)
        self.assertIn("[2]", message)


class DimsCoreDifferentialTests(unittest.TestCase):
    def test_skill_helper_matches_core_on_dim_dims_vectors(self):
        core_path = WORKTREE / "src" / "vari_ai" / "parameters.py"
        if not core_path.is_file():
            self.skipTest("core parameters.py not present")
        src = str(WORKTREE / "src")
        if src not in sys.path:
            sys.path.insert(0, src)
        from vari_ai import parameters as core

        valid_defs = [
            {"d": {"type": "dim", "default": text}} for text in VALID_DIM_EXPRESSIONS
        ] + [
            {"t": {"type": "dims", "default": value}}
            for value in ([], ["B", "H", -1], [1, "B * H // 4", -1], [1] * 64)
        ]
        bad_defs = [
            {"d": {"type": "dim", "default": text}} for text in INVALID_DIM_EXPRESSIONS
        ] + [
            {"t": {"type": "dims", "default": value}}
            for value in ("B", [0], [-2], [True], ["-1"], ["B", "N // 0"], [1] * 65,
                          ["B", "N - N - 1"], ["B", 1.5])
        ]
        for label, defs in [(("valid", i), d) for i, d in enumerate(valid_defs)] + \
                           [(("bad", i), d) for i, d in enumerate(bad_defs)]:
            self.assertEqual(_outcome(core, "validate_defs", defs),
                             _outcome(VP, "validate_defs", defs), msg=str(label))

        value_cases = [
            ({"d": {"type": "dim"}}, {"d": "B + 1"}, None),
            ({"d": {"type": "dim"}}, {"d": "B * H // 4"}, None),
            ({"d": {"type": "dim"}}, {"d": "N - N - 1"}, None),
            ({"d": {"type": "dim"}}, {"d": "B // (N - N)"}, None),
            ({"t": {"type": "dims"}}, {"t": ["B", "H", -1]}, None),
            ({"t": {"type": "dims"}}, {"t": []}, None),
            ({"t": {"type": "dims"}}, {"t": ["B", 0]}, None),
            ({"t": {"type": "dims"}}, {"t": {"$param": "s"}}, {"s": ["B", -1]}),
            ({"t": {"type": "dims"}}, {"t": {"$param": "s"}}, {"s": ["B", 0]}),
        ]
        for index, (defs, values, outer) in enumerate(value_cases):
            self.assertEqual(_outcome(core, "resolve_params", defs, values, outer),
                             _outcome(VP, "resolve_params", defs, values, outer), msg=str(index))


if __name__ == "__main__":
    unittest.main(verbosity=2)
