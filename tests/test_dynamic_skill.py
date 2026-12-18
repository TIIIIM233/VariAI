"""Black-box and contract tests for dynamic operator ports in the offline variai-edit skill.

Only temporary synthetic files are used.  The trusted checker is simulated in-process;
no real model, example gallery, service or user directory is touched.
"""
import copy
import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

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
import variai_ports as PORT  # noqa: E402


def dumps(value):
    return json.dumps(value, ensure_ascii=False, indent=2) + "\n"


def wildcard_ops():
    return {
        "version": 1,
        "ops": [
            {
                "name": "Project",
                "source": "def Project(x):\n    return (x[0], width)\n",
                "description": "沿用旧模式的参数化算子",
                "paramDefs": {"width": {"type": "int", "min": 1, "default": 64}},
            },
            {
                "name": "Zip3",
                "source": "def Zip3(a, b, c):\n    return [a, b, c]\n",
                "ports": {
                    "inputs": {"mode": "fixed", "count": 3},
                    "outputs": {"mode": "fixed", "count": 3},
                },
            },
            {
                "name": "Fan",
                "source": "def Fan(*inputs):\n    return [x for x in inputs]\n",
                "ports": {
                    "inputs": {"mode": "dynamic", "min": 1, "max": None},
                    "outputs": {"mode": "matchInputs"},
                },
            },
            {
                "name": "MatchAny",
                "source": "def MatchAny(*inputs):\n    return [x for x in inputs]\n",
                "ports": {
                    "inputs": {"mode": "dynamic", "min": 0, "max": None},
                    "outputs": {"mode": "matchInputs"},
                },
            },
            {
                "name": "RepeatFirst",
                "source": "def RepeatFirst(*inputs):\n    return [inputs[0] for _ in range(output_count)]\n",
                "ports": {
                    "inputs": {"mode": "dynamic", "min": 1, "max": None},
                    "outputs": {"mode": "dynamic", "min": 1, "max": None},
                },
            },
            {
                "name": "Window",
                "source": "def Window(x, k):\n    return [x for _ in range(k)]\n",
                "paramDefs": {"k": {"type": "int", "min": 1, "default": 2}},
                "ports": {
                    "inputs": {"mode": "fixed", "count": 1},
                    "outputs": {"mode": "param", "name": "k"},
                },
            },
        ],
    }


def model_for(module_op, inputs, outputs, *, params=None, extra_variables=None):
    names = list(dict.fromkeys(inputs + outputs + ["a", "b", "c", "u", "v", "w", "q", "r", "s"]))
    variables = {name: {"dtype": "float32", "shape": ["N"]} for name in names}
    if extra_variables:
        variables.update(extra_variables)
    module = {"op": module_op, "inputs": list(inputs), "outputs": list(outputs)}
    if params is not None:
        module["params"] = params
    return {"version": 2, "variables": variables, "modules": {"node": module}}


def model_with_counts(module_op, input_count, output_count, *, params=None):
    inputs = ["in" + str(i) for i in range(input_count)]
    outputs = ["out" + str(i) for i in range(output_count)]
    variables = {name: {"dtype": "float32", "shape": ["N"]} for name in inputs + outputs}
    module = {"op": module_op, "inputs": inputs, "outputs": outputs}
    if params is not None:
        module["params"] = params
    return {"version": 2, "variables": variables, "modules": {"node": module}}


class DynamicSkillCase(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.models = self.root / "models"
        self.models.mkdir()
        self.outputs = self.root / "outputs"
        self.outputs.mkdir()
        self.checker = self.root / "VariAI.exe"
        self.checker.write_bytes(b"fake-checker")
        self.calls = []
        fake_run = mock.Mock(side_effect=self._fake_run)
        self.enterContext(mock.patch("subprocess.run", fake_run))

    def _fake_run(self, argv, **kwargs):
        stage = Path(argv[2])
        ops = stage.with_name(stage.name + ".ops.json")
        self.calls.append({
            "argv": [str(a) for a in argv],
            "ops": ops.read_bytes() if ops.is_file() else None,
        })
        return subprocess.CompletedProcess(
            argv, 0,
            stdout=json.dumps({"ok": True, "shapes": {}, "issues": [], "warnings": []}),
            stderr="",
        )

    def write(self, name, obj):
        path = self.models / name
        path.write_text(dumps(obj), encoding="utf-8")
        return path

    def write_ops(self, model, ops):
        path = Path(str(model) + ".ops.json")
        path.write_text(dumps(ops), encoding="utf-8")
        return path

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
        self.assertIs(data.get("ok"), True, msg=text)
        return data

    def refused(self, module, argv, *words):
        rc, data, text, err = self.run_cli(module, argv)
        self.assertNotEqual(rc, 0, msg="expected refusal: " + text + "\n" + err)
        self.assertIsNotNone(data, msg="expected one JSON object: " + text)
        self.assertIs(data.get("ok"), False, msg=text)
        message = str(data.get("error") or "")
        self.assertTrue(message.strip(), msg="failure needs readable error: " + text)
        for word in words:
            self.assertIn(word.lower(), message.lower(), msg="missing " + repr(word) + " in: " + message)
        return data

    # ---- reading new .ops.json and multi-port models via map ----------------

    def test_skill_ports_module_is_a_verbatim_standalone_copy_of_port_schema(self):
        application = WORKTREE / "src" / "vari_ai" / "port_schema.py"
        skill = SCRIPTS / "variai_ports.py"
        self.assertEqual(skill.read_bytes(), application.read_bytes(),
                         "variai_ports.py must stay a verbatim copy of src/vari_ai/port_schema.py")
        source = skill.read_text(encoding="utf-8")
        self.assertNotIn("vari_ai", source, "the standalone skill copy must not import project code")

    def test_ports_contract_defaults_and_count_vectors(self):
        self.assertIsNone(PORT.normalize_ports(None))
        self.assertEqual(PORT.normalize_ports({
            "inputs": {"mode": "dynamic", "max": None},
            "outputs": {"mode": "dynamic", "min": 1},
        }), {
            "inputs": {"mode": "dynamic", "min": 1, "max": None},
            "outputs": {"mode": "dynamic", "min": 1, "max": None},
        })
        self.assertEqual(PORT.normalize_ports({
            "inputs": {"mode": "fixed", "count": 0},
            "outputs": {"mode": "param", "name": "k"},
        }, param_defs={"k": {"type": "int", "default": 2}}),
            {"inputs": {"mode": "fixed", "count": 0},
             "outputs": {"mode": "param", "name": "k"}})
        for ports in (
            {"inputs": {"mode": "fixed", "count": 0}, "outputs": {"mode": "matchInputs"}},
            {"inputs": {"mode": "dynamic", "min": 0, "max": 0}, "outputs": {"mode": "matchInputs"}},
        ):
            with self.assertRaises(ValueError):
                PORT.normalize_ports(ports)
        # matchInputs with min=0 is a legal declaration, but cannot match zero actual inputs.
        normalized = PORT.normalize_ports({
            "inputs": {"mode": "dynamic", "min": 0, "max": None},
            "outputs": {"mode": "matchInputs"},
        })
        self.assertEqual(PORT.validate_counts(normalized, 1, 1), 1)
        with self.assertRaises(ValueError):
            PORT.validate_counts(normalized, 0, 0)
        # legacy mode: omitted ports keeps the single-output contract
        self.assertEqual(PORT.validate_counts(None, 3, 1), 1)
        with self.assertRaises(ValueError):
            PORT.validate_counts(None, 3, 2)
        # dynamic outputs need the requested actual output count; hard cap 64; no truncation.
        dynamic_ports = {
            "inputs": {"mode": "fixed", "count": 1},
            "outputs": {"mode": "dynamic", "min": 1, "max": None},
        }
        with self.assertRaises(ValueError):
            PORT.validate_counts(dynamic_ports, 1, None)
        with self.assertRaises(ValueError):
            PORT.validate_counts(dynamic_ports, 1, 65)
        param_ports = {
            "inputs": {"mode": "fixed", "count": 1},
            "outputs": {"mode": "param", "name": "k"},
        }
        self.assertEqual(PORT.validate_counts(param_ports, 1, 3, {"k": 3}), 3)
        for bad in (0, -1, True, 2.0, "2", None):
            with self.assertRaises(ValueError):
                PORT.validate_counts(param_ports, 1, None, {"k": bad})
        with self.assertRaises(ValueError):
            PORT.validate_counts(param_ports, 1, None, {})
        # normalize enforces declared type=int for param outputs
        with self.assertRaises(ValueError):
            PORT.normalize_ports(param_ports, param_defs={"k": {"type": "dim"}})
        with self.assertRaises(ValueError):
            PORT.normalize_ports(param_ports, param_defs={})

    def test_map_reads_ports_metadata_for_fixed_dynamic_matchinput_and_param(self):
        ops = wildcard_ops()
        cases = [
            ("zip3", "Zip3", ["a", "b", "c"], ["u", "v", "w"], None,
             {"inputs": {"mode": "fixed", "count": 3}, "outputs": {"mode": "fixed", "count": 3}}),
            ("fan", "Fan", ["a", "b"], ["u", "v"], None,
             {"inputs": {"mode": "dynamic", "min": 1, "max": None}, "outputs": {"mode": "matchInputs"}}),
            ("repeat", "RepeatFirst", ["a", "b"], ["u", "v", "w"], None,
             {"inputs": {"mode": "dynamic", "min": 1, "max": None},
              "outputs": {"mode": "dynamic", "min": 1, "max": None}}),
            ("window", "Window", ["a"], ["u", "v"], {"k": 2},
             {"inputs": {"mode": "fixed", "count": 1}, "outputs": {"mode": "param", "name": "k"}}),
        ]
        for filename, op, inputs, outputs, params, expected_ports in cases:
            with self.subTest(case=filename):
                model = self.write(filename + ".json", model_for(op, inputs, outputs, params=params))
                self.write_ops(model, ops)
                mapped = self.ok(GRAPH, ["map", model])
                self.assertEqual(mapped["issues"], [], msg=mapped["issues"])
                self.assertIs(mapped["structure_ok"], True)
                self.assertEqual(mapped["ops_meta"][op]["ports"], expected_ports)
                serialized = json.dumps(mapped, ensure_ascii=False)
                self.assertNotIn("def " + op, serialized, "map must not expose operator source")
                # old-style operator metadata stays exactly as before (no ports key)
                self.assertNotIn("ports", mapped["ops_meta"]["Project"])

        # The old Restricted-shape operator without ports still maps with legacy counts.
        model = self.write("legacy.json", model_for("Project", ["a", "b"], ["u"]))
        self.write_ops(model, ops)
        mapped = self.ok(GRAPH, ["map", model])
        self.assertEqual(mapped["issues"], [])
        self.assertEqual(set(mapped["ops_meta"]["Project"]), {"description", "paramDefs"})

    def test_map_reports_port_count_mismatches_instead_of_silently_accepting(self):
        ops = wildcard_ops()
        cases = [
            ("fixed-in-short", "Zip3", ["a", "b"], ["u", "v", "w"], None, ["inputs"]),
            ("fixed-in-long", "Zip3", ["a", "b", "c", "q"], ["u", "v", "w"], None, ["inputs"]),
            ("fixed-out-short", "Zip3", ["a", "b", "c"], ["u", "v"], None, ["outputs"]),
            ("match-out-mismatch", "Fan", ["a", "b"], ["u"], None, ["outputs"]),
            ("match-empty-input", "Fan", [], [], None, ["inputs"]),
            ("match-any-empty", "MatchAny", [], [], None, ["outputs"]),
            ("dynamic-in-zero", "Fan", [], [], None, ["inputs"]),
            ("dynamic-out-zero", "RepeatFirst", ["a", "b"], [], None, ["outputs"]),
            ("param-out-mismatch", "Window", ["a"], ["u"], {"k": 2}, ["outputs"]),
            ("param-out-default-mismatch", "Window", ["a"], ["u", "v", "w"], None, ["outputs"]),
        ]
        for filename, op, inputs, outputs, params, where in cases:
            with self.subTest(case=filename):
                model = self.write(filename + ".json", model_for(op, inputs, outputs, params=params))
                self.write_ops(model, ops)
                mapped = self.ok(GRAPH, ["map", model])
                self.assertIs(mapped["structure_ok"], False, msg=filename + " should fail: " + json.dumps(mapped["issues"]))
                texts = " ".join(item["message"] for item in mapped["issues"])
                for side in where:
                    self.assertTrue(any(item["path"].endswith("." + side) for item in mapped["issues"]),
                                    msg=filename + " missing " + side + " path: " + json.dumps(mapped["issues"]))
                    self.assertIn(side, texts)
        # dynamic hard cap 64: 65 inputs/outputs are refused, not truncated
        for filename, op, n_in, n_out, side in (
                ("dynamic-in-over", "Fan", 65, 65, "inputs"),
                ("dynamic-out-over", "RepeatFirst", 1, 65, "outputs")):
            with self.subTest(case=filename):
                model = self.write(filename + ".json", model_with_counts(op, n_in, n_out))
                self.write_ops(model, ops)
                mapped = self.ok(GRAPH, ["map", model])
                self.assertIs(mapped["structure_ok"], False, msg=filename)
                self.assertTrue(any(item["path"].endswith("." + side) for item in mapped["issues"]),
                                msg=filename + ": " + json.dumps(mapped["issues"]))

    def test_map_reports_invalid_ports_metadata_and_does_not_trust_it(self):
        base_model = model_for("Fan", ["a", "b"], ["u", "v"])
        invalid_ports = [
            ("not-object", "dynamic"),
            ("null", None),
            ("unknown-top", {"inputs": {"mode": "fixed", "count": 1}, "outputs": {"mode": "fixed", "count": 1}, "extra": 1}),
            ("missing-side", {"inputs": {"mode": "fixed", "count": 1}}),
            ("unknown-mode", {"inputs": {"mode": "range", "min": 1, "max": 2}, "outputs": {"mode": "matchInputs"}}),
            ("fixed-in-9", {"inputs": {"mode": "fixed", "count": 9}, "outputs": {"mode": "matchInputs"}}),
            ("fixed-in-extra", {"inputs": {"mode": "fixed", "count": 2, "min": 1}, "outputs": {"mode": "matchInputs"}}),
            ("fixed-out-0", {"inputs": {"mode": "fixed", "count": 2}, "outputs": {"mode": "fixed", "count": 0}}),
            ("dynamic-in-min-high", {"inputs": {"mode": "dynamic", "min": 65, "max": None}, "outputs": {"mode": "matchInputs"}}),
            ("dynamic-in-max-high", {"inputs": {"mode": "dynamic", "min": 1, "max": 65}, "outputs": {"mode": "matchInputs"}}),
            ("dynamic-min-over-max", {"inputs": {"mode": "dynamic", "min": 3, "max": 2}, "outputs": {"mode": "matchInputs"}}),
            ("dynamic-bad-type", {"inputs": {"mode": "dynamic", "min": True, "max": None}, "outputs": {"mode": "matchInputs"}}),
            ("match-fixed-zero-input", {"inputs": {"mode": "fixed", "count": 0}, "outputs": {"mode": "matchInputs"}}),
            ("match-max-zero-input", {"inputs": {"mode": "dynamic", "min": 0, "max": 0}, "outputs": {"mode": "matchInputs"}}),
            ("param-undeclared", {"inputs": {"mode": "fixed", "count": 1}, "outputs": {"mode": "param", "name": "missing"}}),
            ("param-not-int", {"inputs": {"mode": "fixed", "count": 1}, "outputs": {"mode": "param", "name": "flag"}}),
            ("param-dim-not-allowed", {"inputs": {"mode": "fixed", "count": 1}, "outputs": {"mode": "param", "name": "k"}}),
            ("param-unknown-key", {"inputs": {"mode": "fixed", "count": 1}, "outputs": {"mode": "param", "name": "k", "min": 1}}),
        ]
        for label, ports in invalid_ports:
            with self.subTest(case=label):
                ops = wildcard_ops()
                entry = next(item for item in ops["ops"] if item["name"] == "Fan")
                entry["ports"] = ports
                if label == "param-not-int":
                    entry["paramDefs"] = {"flag": {"type": "bool", "default": True}}
                elif label == "param-dim-not-allowed":
                    entry["paramDefs"] = {"k": {"type": "dim", "default": 2}}
                elif label.startswith("param-"):
                    entry["paramDefs"] = {"missing_unused": {"type": "int", "default": 1}}
                model = self.write("invalid-" + label + ".json", copy.deepcopy(base_model))
                self.write_ops(model, ops)
                mapped = self.ok(GRAPH, ["map", model])
                self.assertIs(mapped["structure_ok"], False, msg=label + ": " + json.dumps(mapped["issues"]))
                self.assertTrue(mapped["ops_detail"]["sidecar_error"], msg=label + " needs sidecar_error")
                self.assertTrue(any("ports" in warning for warning in mapped["warnings"]),
                                msg=label + ": warning should mention ports: " + json.dumps(mapped["warnings"]))
                self.assertEqual(mapped["ops_meta"], {}, msg=label + " must not expose meta from a broken ops file")

    # ---- writing new .ops.json through variai_build --ops --------------------

    def build_args(self, draft, out, ops, command="preview"):
        return [command, str(draft), "--out", str(out), "--checker", str(self.checker), "--ops", str(ops)]

    def test_build_preview_and_apply_accept_new_ops_ports_and_write_exact_bytes(self):
        ops_file = self.write("ops-candidate.json", wildcard_ops())
        model = self.write("draft.json", model_for("Zip3", ["a", "b", "c"], ["u", "v", "w"]))
        out = self.root / "built"
        preview = self.ok(BUILD, self.build_args(model, out, ops_file))
        self.assertFalse(out.exists(), "preview must not create the output directory")
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]["ops"], ops_file.read_bytes(), "new ports bytes must reach checker unchanged")
        self.assertEqual(preview["token"][:4], "vb1-")
        applied = self.ok(BUILD, self.build_args(model, out, ops_file, "apply") + ["--expect", preview["token"]])
        self.assertIs(applied["published"], True)
        self.assertEqual((out / "draft.json.ops.json").read_bytes(), ops_file.read_bytes())

        # Flagship dynamic case: multiple instances with different counts in one model.
        dynamic_model = self.write("dynamic.json", {
            "version": 2,
            "variables": {name: {"dtype": "float32", "shape": ["N"]}
                          for name in ("a", "b", "c", "u", "v", "w", "q", "r", "s")},
            "modules": {
                "pair": {"op": "Fan", "inputs": ["a", "b"], "outputs": ["u", "v"]},
                "triple": {"op": "Fan", "inputs": ["a", "b", "c"], "outputs": ["q", "r", "s"]},
            },
        })
        out2 = self.root / "built-dynamic"
        preview2 = self.ok(BUILD, self.build_args(dynamic_model, out2, ops_file))
        self.assertEqual(preview2["issues"], [])
        applied2 = self.ok(BUILD, self.build_args(dynamic_model, out2, ops_file, "apply") + ["--expect", preview2["token"]])
        self.assertTrue(applied2["published"])

    def test_build_rejects_invalid_ports_before_checker_and_writes_nothing(self):
        ops_file = self.write("ops-bad.json", wildcard_ops())
        bad = json.loads(ops_file.read_text(encoding="utf-8"))
        bad["ops"][1]["ports"]["outputs"]["count"] = 0
        ops_file.write_text(dumps(bad), encoding="utf-8")
        model = self.write("draft-bad.json", model_for("Zip3", ["a", "b", "c"], ["u", "v", "w"]))
        out = self.root / "not-built"
        data = self.refused(BUILD, self.build_args(model, out, ops_file), "ports", "outputs")
        self.assertEqual(self.calls, [], "invalid ports must be rejected locally, without invoking checker")
        self.assertFalse(out.exists(), "failed build must write nothing")

        # explicit null is not the same as omitting the optional metadata
        ops_file2 = self.write("ops-null.json", wildcard_ops())
        nulled = json.loads(ops_file2.read_text(encoding="utf-8"))
        nulled["ops"][0]["ports"] = None
        ops_file2.write_text(dumps(nulled), encoding="utf-8")
        self.refused(BUILD, self.build_args(model, out, ops_file2), "ports")
        self.assertEqual(self.calls, [])

    def test_build_from_inherits_ops_with_ports_verbatim(self):
        source = self.write("source.json", model_for("Fan", ["a", "b"], ["u", "v"]))
        ops_file = self.write_ops(source, wildcard_ops())
        base = self.ok(EDIT, ["inspect", source])["base"]
        draft = self.write("next.json", model_for("Fan", ["a", "b", "c"], ["q", "r", "s"]))
        out = self.root / "built-from"
        preview = self.ok(BUILD, ["preview", str(draft), "--out", str(out), "--checker", str(self.checker),
                                  "--from", str(source), "--base", base])
        self.assertEqual(self.calls[0]["ops"], ops_file.read_bytes(),
                         "inherited new-format ops must reach checker unchanged")
        self.assertEqual(preview["token"][:4], "vb1-")
        applied = self.ok(BUILD, ["apply", str(draft), "--out", str(out), "--checker", str(self.checker),
                                  "--from", str(source), "--base", base, "--expect", preview["token"]])
        self.assertIs(applied["published"], True)
        self.assertEqual((out / "next.json.ops.json").read_bytes(), ops_file.read_bytes())
        # the original model and sidecar stay untouched
        self.assertEqual(Path(str(source) + ".ops.json").read_bytes(), ops_file.read_bytes())

    def test_old_ops_without_ports_remain_accepted(self):
        ops_file = self.write("ops-old.json", {"version": 1, "ops": [wildcard_ops()["ops"][0]]})
        model = self.write("draft-old.json", model_for("Project", ["a"], ["u"], params={"width": 8}))
        out = self.root / "built-old"
        preview = self.ok(BUILD, self.build_args(model, out, ops_file))
        self.assertEqual(self.calls[0]["ops"], ops_file.read_bytes())
        self.assertTrue(preview["ok"])

    # ---- edit keeps multi-port instances editable and flags mismatch ----------

    def test_edit_can_add_dynamic_ports_and_reports_count_mismatch(self):
        ops = wildcard_ops()
        model = self.write("fan.json", model_for("Fan", ["a", "b"], ["u", "v"]))
        self.write_ops(model, ops)
        base = self.ok(GRAPH, ["map", model])["base"]
        plan = self.root / "plan.json"
        plan.write_text(dumps([
            {"op": "put", "kind": "module", "name": "grow",
             "value": {"op": "Fan", "inputs": ["a", "b", "c"], "outputs": ["q", "r", "s"]}},
        ]), encoding="utf-8")
        out = self.outputs / "edited.json"
        result = self.ok(GRAPH, ["edit", model, "--base", base, "--plan", plan, "--out", out])
        self.assertIs(result["structure_ok"], True, msg=str(result.get("warnings")))

        base2 = self.ok(GRAPH, ["map", out])["base"]
        bad_plan = self.root / "bad-plan.json"
        bad_plan.write_text(dumps([
            {"op": "put", "kind": "module", "name": "grow",
             "value": {"op": "Fan", "inputs": ["a", "b", "c"], "outputs": ["q"]}},
        ]), encoding="utf-8")
        out2 = self.outputs / "edited-bad.json"
        rc, data, text, err = self.run_cli(GRAPH, ["edit", out, "--base", base2, "--plan", bad_plan, "--out", out2])
        # edit only yields candidate (native check is authoritative), but the mismatch must be visible.
        if rc == 0:
            self.assertIs(data["structure_ok"], False, msg=text)
            self.assertTrue(data["warnings"])
        else:
            self.assertIn("outputs", text)


if __name__ == "__main__":
    unittest.main()
