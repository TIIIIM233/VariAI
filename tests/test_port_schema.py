"""Dynamic port declarations: normalization and actual-count validation.

port_schema is a standalone contract module: it depends only on the standard
library, returns fresh plain dictionaries, and reports every rejection as a
Chinese ValueError.  Shape function signatures, AST interpretation and HTTP
exposure live in other modules.
"""

from __future__ import annotations

import copy
import re
import unittest
from pathlib import Path

from vari_ai.port_schema import normalize_ports, validate_counts, validate_output_param


CJK = re.compile(r"[\u4e00-\u9fff]")


def ports(inputs: dict, outputs: dict) -> dict:
    return {"inputs": inputs, "outputs": outputs}


FIXED_INPUTS = {"mode": "fixed", "count": 2}
FIXED_OUTPUTS = {"mode": "fixed", "count": 3}
DYNAMIC_IN = {"mode": "dynamic", "min": 0, "max": 4}
DYNAMIC_OUT = {"mode": "dynamic", "min": 1, "max": 4}


class PortSchemaTestCase(unittest.TestCase):
    def assertBad(self, fn, *fragments: str) -> None:
        with self.assertRaises(ValueError) as caught:
            fn()
        exc = caught.exception
        self.assertIs(type(exc), ValueError)
        message = str(exc)
        self.assertTrue(CJK.search(message), f"错误消息应为中文: {message!r}")
        for fragment in fragments:
            self.assertIn(fragment, message)

    # --- absence and legacy operators -------------------------------------

    def test_none_means_legacy_ports_and_normalizes_to_none(self):
        self.assertIsNone(normalize_ports(None))
        self.assertIsNone(normalize_ports(None, param_defs={"n": {"type": "int"}}))

    def test_legacy_validate_counts_expects_one_output(self):
        self.assertEqual(validate_counts(None, 0), 1)
        self.assertEqual(validate_counts(None, 8), 1)
        self.assertEqual(validate_counts(None, 2, 1), 1)
        self.assertBad(lambda: validate_counts(None, 2, 2), "1", "2")
        self.assertBad(lambda: validate_counts(None, 2, 0), "1")
        self.assertBad(lambda: validate_counts(None, -1), "input_count")
        self.assertBad(lambda: validate_counts(None, True), "input_count")
        self.assertBad(lambda: validate_counts(None, 2, True), "output_count")

    # --- normalization of every declared mode ----------------------------

    def test_fixed_inputs_and_outputs_are_copied_as_plain_dicts(self):
        raw = ports({"mode": "fixed", "count": 0}, {"mode": "fixed", "count": 1})
        result = normalize_ports(raw)
        self.assertEqual(
            result,
            {"inputs": {"mode": "fixed", "count": 0},
             "outputs": {"mode": "fixed", "count": 1}},
        )
        self.assertIs(type(result), dict)
        self.assertIs(type(result["inputs"]), dict)
        self.assertIs(type(result["outputs"]), dict)
        self.assertIsNot(result, raw)
        self.assertIsNot(result["inputs"], raw["inputs"])
        self.assertIsNot(result["outputs"], raw["outputs"])
        self.assertEqual(normalize_ports(ports({"mode": "fixed", "count": 8},
                                              {"mode": "fixed", "count": 64})),
                         ports({"mode": "fixed", "count": 8},
                               {"mode": "fixed", "count": 64}))

    def test_dynamic_defaults_fill_min_one_and_max_null(self):
        expected = ports({"mode": "dynamic", "min": 1, "max": None},
                         {"mode": "dynamic", "min": 1, "max": None})
        result = normalize_ports(ports({"mode": "dynamic"}, {"mode": "dynamic"}))
        self.assertEqual(result, expected)
        self.assertIn("min", result["inputs"])
        self.assertIn("max", result["inputs"])
        self.assertEqual(result["inputs"]["max"], None)
        self.assertEqual(normalize_ports(ports(
            {"mode": "dynamic", "min": 0},
            {"mode": "dynamic", "max": None},
        )), expected | {"inputs": {"mode": "dynamic", "min": 0, "max": None}})

    def test_dynamic_bounds_accept_limits_and_null_business_max(self):
        for minimum, maximum in ((0, 0), (0, 4), (1, 64), (64, None)):
            with self.subTest(minimum=minimum, maximum=maximum):
                normalized = normalize_ports(ports(
                    {"mode": "dynamic", "min": minimum, "max": maximum},
                    FIXED_OUTPUTS,
                ))
                self.assertEqual(normalized["inputs"]["min"], minimum)
                self.assertEqual(normalized["inputs"]["max"], maximum)
                self.assertEqual(normalized["outputs"]["count"], 3)
        for minimum, maximum in ((1, 1), (1, 64), (64, None)):
            with self.subTest(outputs_min=minimum, outputs_max=maximum):
                normalized = normalize_ports(ports(
                    FIXED_INPUTS,
                    {"mode": "dynamic", "min": minimum, "max": maximum},
                ))
                self.assertEqual(normalized["outputs"]["min"], minimum)
                self.assertEqual(normalized["outputs"]["max"], maximum)
        normalized = normalize_ports(ports(
            {"mode": "dynamic", "min": 1, "max": None},
            {"mode": "dynamic", "min": 1, "max": 64},
        ))
        self.assertIsNone(normalized["inputs"]["max"])
        self.assertEqual(normalized["outputs"]["max"], 64)

    def test_match_inputs_normalizes_to_mode_only(self):
        for raw_inputs in (
            {"mode": "fixed", "count": 1},
            {"mode": "fixed", "count": 8},
            {"mode": "dynamic", "min": 0, "max": None},
            {"mode": "dynamic", "min": 0, "max": 1},
            {"mode": "dynamic", "min": 2},
        ):
            with self.subTest(inputs=raw_inputs):
                self.assertEqual(
                    normalize_ports(ports(raw_inputs, {"mode": "matchInputs"})),
                    {"inputs": normalize_ports(ports(raw_inputs, {"mode": "matchInputs"}))["inputs"],
                     "outputs": {"mode": "matchInputs"}},
                )
                self.assertEqual(
                    normalize_ports(ports(raw_inputs, {"mode": "matchInputs"}))["outputs"],
                    {"mode": "matchInputs"},
                )

    def test_match_inputs_rejects_inputs_that_cannot_have_positive_count(self):
        for raw_inputs in (
            {"mode": "fixed", "count": 0},
            {"mode": "dynamic", "min": 0, "max": 0},
        ):
            with self.subTest(inputs=raw_inputs):
                self.assertBad(
                    lambda raw_inputs=raw_inputs: normalize_ports(
                        ports(raw_inputs, {"mode": "matchInputs"})),
                    "matchInputs",
                )

    def test_param_output_normalizes_with_declared_int_param(self):
        param_defs = {"n": {"type": "int", "min": 1, "default": 2},
                      "other": {"type": "dim"}}
        raw = ports(FIXED_INPUTS, {"mode": "param", "name": "n"})
        result = normalize_ports(raw, param_defs=param_defs)
        self.assertEqual(result, ports(FIXED_INPUTS, {"mode": "param", "name": "n"}))
        self.assertEqual(result["outputs"], {"mode": "param", "name": "n"})

    def test_param_output_accepts_a_required_int_without_default(self):
        raw = ports(FIXED_INPUTS, {"mode": "param", "name": "n"})
        expected = ports(FIXED_INPUTS, {"mode": "param", "name": "n"})
        self.assertEqual(normalize_ports(raw, param_defs={"n": {"type": "int",
                                                              "required": True}}),
                         expected)
        self.assertEqual(normalize_ports(raw, param_defs={"n": {"type": "int"}}),
                         expected)

    def test_param_output_default_must_be_a_plain_int_from_one_to_sixty_four(self):
        raw = ports(FIXED_INPUTS, {"mode": "param", "name": "n"})
        expected = ports(FIXED_INPUTS, {"mode": "param", "name": "n"})
        for good in (1, 2, 64):
            with self.subTest(good=good):
                self.assertEqual(
                    normalize_ports(raw, param_defs={"n": {"type": "int",
                                                    "default": good}}),
                    expected,
                )
        for bad in (0, -1, 65, 1024, True, False, 1.0, "2", None, [], {}):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError) as caught:
                    normalize_ports(raw, param_defs={"n": {"type": "int",
                                                    "default": bad}})
                exc = caught.exception
                self.assertIs(type(exc), ValueError)
                message = str(exc)
                self.assertTrue(CJK.search(message))
                self.assertIn("param_defs.n.default", message)
                self.assertIn("n", message)
                self.assertIn("默认值", message)
                self.assertIn("1..64", message)
                self.assertEqual(exc.path, "param_defs.n.default")
        # Only the parameter actually used as the output count is constrained.
        mixed = {"n": {"type": "int", "default": 2},
                 "unused": {"type": "int", "default": 0}}
        self.assertEqual(normalize_ports(raw, param_defs=mixed), expected)

    def test_param_output_rejects_undeclared_name_bad_defs_and_non_int_types(self):
        raw = ports(FIXED_INPUTS, {"mode": "param", "name": "n"})
        self.assertBad(lambda: normalize_ports(raw), "n", "param_defs")
        self.assertBad(lambda: normalize_ports(raw, param_defs={}), "n")
        self.assertBad(lambda: normalize_ports(raw, param_defs={"m": {"type": "int"}}), "n")
        self.assertBad(lambda: normalize_ports(raw, param_defs=["n"]), "param_defs")
        self.assertBad(lambda: normalize_ports(raw, param_defs={"n": "int"}), "n")
        for typ in ("dim", "float", "bool", "string", "enum", "ints", None, "Int"):
            with self.subTest(typ=typ):
                self.assertBad(
                    lambda typ=typ: normalize_ports(
                        raw, param_defs={"n": {"type": typ}}),
                    "n", "int",
                )
        self.assertBad(lambda: normalize_ports(raw, param_defs={"n": {}}), "n", "int")

    def test_param_mode_requires_a_valid_name_and_no_extra_keys(self):
        for raw_outputs in (
            {"mode": "param"},
            {"mode": "param", "name": ""},
            {"mode": "param", "name": 3},
            {"mode": "param", "name": None},
            {"mode": "param", "name": "n", "count": 2},
            {"mode": "param", "name": "n", "min": 1},
        ):
            with self.subTest(outputs=raw_outputs):
                self.assertBad(
                    lambda raw_outputs=raw_outputs: normalize_ports(
                        ports(FIXED_INPUTS, raw_outputs),
                        param_defs={"n": {"type": "int"}}),
                    "ports.outputs",
                )
    # --- structural rejection --------------------------------------------

    def test_top_level_must_be_object_with_only_inputs_and_outputs(self):
        good = ports(FIXED_INPUTS, FIXED_OUTPUTS)
        for raw in ([], "ports", 1, True, (), object()):
            with self.subTest(raw=raw):
                self.assertBad(lambda raw=raw: normalize_ports(raw), "ports")
        self.assertBad(lambda: normalize_ports({}), "inputs", "outputs")
        self.assertBad(lambda: normalize_ports({"inputs": FIXED_INPUTS}), "outputs")
        self.assertBad(lambda: normalize_ports({"outputs": FIXED_OUTPUTS}), "inputs")
        self.assertBad(lambda: normalize_ports(good | {"extra": 1}), "extra")

    def test_side_must_be_an_object_with_a_known_mode(self):
        for path in ("inputs", "outputs"):
            for bad_side in (None, [], "fixed", 1, True):
                with self.subTest(path=path, bad_side=bad_side):
                    raw = ports(FIXED_INPUTS, FIXED_OUTPUTS)
                    raw[path] = bad_side
                    self.assertBad(lambda raw=raw: normalize_ports(raw), f"ports.{path}")
            for bad_mode in ({}, {"mode": None}, {"mode": 1}, {"mode": []},
                             {"mode": {}}, {"mode": True}, {"mode": "other"}):
                with self.subTest(path=path, bad_mode=bad_mode):
                    raw = ports(FIXED_INPUTS, FIXED_OUTPUTS)
                    raw[path] = bad_mode
                    self.assertBad(lambda raw=raw: normalize_ports(raw), f"ports.{path}")

    def test_inputs_reject_output_only_modes_and_extra_keys(self):
        for raw_inputs in (
            {"mode": "matchInputs"},
            {"mode": "param", "name": "n"},
            {"mode": "fixed", "count": 1, "min": 1},
            {"mode": "fixed", "min": 1, "max": None},
            {"mode": "dynamic", "min": 1, "max": None, "count": 1},
            {"mode": "dynamic", "max": None, "extra": True},
        ):
            with self.subTest(inputs=raw_inputs):
                self.assertBad(
                    lambda raw_inputs=raw_inputs: normalize_ports(
                        ports(raw_inputs, FIXED_OUTPUTS),
                        param_defs={"n": {"type": "int"}}),
                    "ports.inputs",
                )

    def test_outputs_reject_unknown_modes_and_extra_keys(self):
        for raw_outputs in (
            {"mode": "fixed", "count": 1, "min": 1},
            {"mode": "dynamic", "min": 1, "max": None, "name": "n"},
            {"mode": "matchInputs", "count": 1},
            {"mode": "matchInputs", "min": 1},
            {"mode": "MATCHINPUTS"},
        ):
            with self.subTest(outputs=raw_outputs):
                self.assertBad(
                    lambda raw_outputs=raw_outputs: normalize_ports(
                        ports(FIXED_INPUTS, raw_outputs)),
                    "ports.outputs",
                )

    def test_fixed_counts_require_exact_plain_ints_in_range(self):
        for path, maker, raw in (
            ("inputs", lambda v: ports({"mode": "fixed", "count": v}, FIXED_OUTPUTS),
             (0, 8)),
            ("outputs", lambda v: ports(FIXED_INPUTS, {"mode": "fixed", "count": v}),
             (1, 64)),
        ):
            low, high = raw
            for value in (low, high):
                with self.subTest(path=path, value=value):
                    self.assertEqual(
                        normalize_ports(maker(value))[path]["count"], value)
            for bad in (None, True, False, low - 1, high + 1, 1.0, "2", [], 10 ** 30):
                if type(bad) is int and bad in (low, high):
                    continue
                with self.subTest(path=path, bad=bad):
                    self.assertBad(lambda maker=maker, bad=bad: normalize_ports(maker(bad)),
                                   f"ports.{path}.count")
        self.assertBad(lambda: normalize_ports(
            ports({"mode": "fixed"}, FIXED_OUTPUTS)), "ports.inputs.count")
        self.assertBad(lambda: normalize_ports(
            ports(FIXED_INPUTS, {"mode": "fixed"})), "ports.outputs.count")
        self.assertBad(lambda: normalize_ports(
            ports({"mode": "fixed", "count": -1}, FIXED_OUTPUTS)), "0..8")
        self.assertBad(lambda: normalize_ports(
            ports({"mode": "fixed", "count": 9}, FIXED_OUTPUTS)), "0..8")
        self.assertBad(lambda: normalize_ports(
            ports(FIXED_INPUTS, {"mode": "fixed", "count": 0})), "1..64")
        self.assertBad(lambda: normalize_ports(
            ports(FIXED_INPUTS, {"mode": "fixed", "count": 65})), "1..64")

    def test_dynamic_bounds_require_exact_ints_within_hard_limits(self):
        for path, side_min in (("inputs", 0), ("outputs", 1)):
            other = FIXED_OUTPUTS if path == "inputs" else FIXED_INPUTS
            for field in ("min", "max"):
                for bad in (True, False, 1.0, "1", [], -1, 65, 10 ** 30):
                    if path == "outputs" and field == "min" and bad == 0:
                        continue
                    with self.subTest(path=path, field=field, bad=bad):
                        side = {"mode": "dynamic", field: bad}
                        raw = ports(side, other) if path == "inputs" else ports(other, side)
                        self.assertBad(lambda raw=raw: normalize_ports(raw), f"ports.{path}.{field}")
        # min is optional but explicit null is not an int.
        side = {"mode": "dynamic", "min": None}
        self.assertBad(lambda: normalize_ports(ports(side, FIXED_OUTPUTS)), "ports.inputs.min")
        # max=null is legal and means no business limit; the cap is 64.
        self.assertIsNone(normalize_ports(
            ports(FIXED_INPUTS, {"mode": "dynamic", "max": None}))["outputs"]["max"])
        # Max must not sit below min.
        self.assertBad(lambda: normalize_ports(
            ports({"mode": "dynamic", "min": 2, "max": 1}, FIXED_OUTPUTS)), "ports.inputs.max")
        self.assertBad(lambda: normalize_ports(
            ports(FIXED_INPUTS, {"mode": "dynamic", "min": 2, "max": 1})), "ports.outputs.max")
        # Output dynamic min=0 is not accepted: every operator has >= 1 output.
        self.assertBad(lambda: normalize_ports(
            ports(FIXED_INPUTS, {"mode": "dynamic", "min": 0, "max": 2})), "ports.outputs.min")

    def test_param_defs_must_be_an_object_when_given(self):
        good = ports(FIXED_INPUTS, FIXED_OUTPUTS)
        for bad in ([], "n", 1, True):
            with self.subTest(bad=bad):
                self.assertBad(lambda bad=bad: normalize_ports(good, param_defs=bad),
                               "param_defs")

    def test_normalization_is_copy_isolated(self):
        raw = ports({"mode": "dynamic", "min": 0, "max": 4},
                    {"mode": "param", "name": "n"})
        snapshot = copy.deepcopy(raw)
        defs = {"n": {"type": "int"}}
        result = normalize_ports(raw, param_defs=defs)
        self.assertEqual(raw, snapshot)
        result["inputs"]["min"] = 9
        result["outputs"]["name"] = "m"
        raw["inputs"]["max"] = 7
        self.assertEqual(normalize_ports(ports({"mode": "dynamic", "min": 0, "max": 4},
                                              {"mode": "param", "name": "n"}),
                                          param_defs=defs)["inputs"]["max"], 4)
        self.assertEqual(result["inputs"]["min"], 9)

    # --- validate_counts against real shapes ------------------------------

    def test_rejections_expose_a_field_path_attribute(self):
        cases = [
            (lambda: normalize_ports(ports({"mode": "fixed", "count": 9}, FIXED_OUTPUTS)),
             "ports.inputs.count"),
            (lambda: normalize_ports(ports({"mode": "dynamic", "min": 2, "max": 1},
                                                  FIXED_OUTPUTS)),
             "ports.inputs.max"),
            (lambda: normalize_ports(ports({"mode": "fixed", "count": 0},
                                                  {"mode": "matchInputs"})),
             "ports.outputs.mode"),
            (lambda: normalize_ports(ports(FIXED_INPUTS, {"mode": "param", "name": "n"}),
                                    param_defs={"n": {"type": "dim"}}),
             "ports.outputs.name"),
            (lambda: validate_counts(ports(FIXED_INPUTS, FIXED_OUTPUTS), 1), "输入"),
            (lambda: validate_counts(ports(FIXED_INPUTS, {"mode": "dynamic", "min": 1}), 2),
             "输出"),
            (lambda: validate_counts(ports(FIXED_INPUTS, {"mode": "param", "name": "n"}),
                                    2, params={"n": 0}),
             "params.n"),
        ]
        for index, (case, expected_path) in enumerate(cases):
            with self.subTest(case=index):
                with self.assertRaises(ValueError) as caught:
                    case()
                self.assertEqual(caught.exception.path, expected_path)

    def test_fixed_counts_check_inputs_and_optional_outputs(self):
        custom = ports({"mode": "fixed", "count": 2}, {"mode": "fixed", "count": 3})
        self.assertEqual(validate_counts(custom, 2), 3)
        self.assertEqual(validate_counts(custom, 2, output_count=None), 3)
        self.assertEqual(validate_counts(custom, 2, output_count=3), 3)
        self.assertBad(lambda: validate_counts(custom, 1), "ports.inputs", "2", "1")
        self.assertBad(lambda: validate_counts(custom, 3), "ports.inputs", "2", "3")
        self.assertBad(lambda: validate_counts(custom, 2, 2), "ports.outputs", "3", "2")
        self.assertBad(lambda: validate_counts(custom, 2, 0), "ports.outputs", "3", "0")
        for bad in (-1, True, False, 2.0, "2", [], None):
            with self.subTest(bad=bad):
                self.assertBad(lambda bad=bad: validate_counts(custom, bad), "input_count")
        for bad in (-1, True, False, 2.0, "2", [], 1):
            with self.subTest(bad=bad):
                self.assertBad(lambda bad=bad: validate_counts(custom, 2, bad), "output_count")

    def test_dynamic_inputs_enforce_bounds_and_hard_cap(self):
        broad = ports({"mode": "dynamic", "min": 1, "max": None}, FIXED_OUTPUTS)
        for count in (1, 2, 64):
            with self.subTest(count=count):
                self.assertEqual(validate_counts(broad, count), 3)
        self.assertBad(lambda: validate_counts(broad, 0), "ports.inputs", "至少", "1", "0")
        self.assertBad(lambda: validate_counts(broad, 65), "ports.inputs", "64", "65")
        bounded = ports({"mode": "dynamic", "min": 0, "max": 2}, FIXED_OUTPUTS)
        for count in (0, 1, 2):
            self.assertEqual(validate_counts(bounded, count), 3)
        self.assertBad(lambda: validate_counts(bounded, 3), "ports.inputs", "最多", "2", "3")
        lower = ports({"mode": "dynamic", "min": 3, "max": None}, FIXED_OUTPUTS)
        self.assertBad(lambda: validate_counts(lower, 2), "ports.inputs", "至少", "3", "2")
        self.assertEqual(validate_counts(lower, 3), 3)
        zero_allowed = ports({"mode": "dynamic", "min": 0, "max": 0}, FIXED_OUTPUTS)
        self.assertEqual(validate_counts(zero_allowed, 0), 3)
        self.assertBad(lambda: validate_counts(zero_allowed, 1), "ports.inputs", "最多", "0", "1")

    def test_dynamic_outputs_require_actual_count_and_check_bounds(self):
        bounded = ports(FIXED_INPUTS, {"mode": "dynamic", "min": 1, "max": 4})
        self.assertBad(lambda: validate_counts(bounded, 2), "ports.outputs", "output_count")
        for count in (1, 4):
            self.assertEqual(validate_counts(bounded, 2, count), count)
        self.assertBad(lambda: validate_counts(bounded, 2, 0), "ports.outputs", "至少", "1", "0")
        self.assertBad(lambda: validate_counts(bounded, 2, 5), "ports.outputs", "最多", "4", "5")
        for bad in (True, False, 2.0, "2", []):
            with self.subTest(bad=bad):
                self.assertBad(lambda bad=bad: validate_counts(bounded, 2, bad), "output_count")
        broad = ports(FIXED_INPUTS, {"mode": "dynamic", "min": 2, "max": None})
        for count in (2, 64):
            self.assertEqual(validate_counts(broad, 2, count), count)
        self.assertBad(lambda: validate_counts(broad, 2, 1), "ports.outputs", "至少", "2", "1")
        self.assertBad(lambda: validate_counts(broad, 2, 65), "ports.outputs", "64", "65")
        self.assertBad(lambda: validate_counts(broad, 2), "output_count")

    def test_match_inputs_matches_actual_input_count_and_needs_one(self):
        matched = ports({"mode": "dynamic", "min": 0, "max": None},
                        {"mode": "matchInputs"})
        self.assertEqual(validate_counts(matched, 1), 1)
        self.assertEqual(validate_counts(matched, 2), 2)
        self.assertEqual(validate_counts(matched, 2, 2), 2)
        self.assertEqual(validate_counts(matched, 64), 64)
        self.assertBad(lambda: validate_counts(matched, 0), "matchInputs", "至少", "1", "0")
        self.assertBad(lambda: validate_counts(matched, 0, 1), "matchInputs", "至少", "1", "0")
        self.assertBad(lambda: validate_counts(matched, 2, 1), "ports.outputs", "2", "1")
        self.assertBad(lambda: validate_counts(matched, 2, 3), "ports.outputs", "2", "3")
        fixed = ports({"mode": "fixed", "count": 3}, {"mode": "matchInputs"})
        self.assertEqual(validate_counts(fixed, 3), 3)
        self.assertEqual(validate_counts(fixed, 3, 3), 3)
        self.assertBad(lambda: validate_counts(fixed, 3, 2), "ports.outputs", "3", "2")
        self.assertBad(lambda: validate_counts(fixed, 2), "ports.inputs", "3", "2")

    def test_param_output_reads_resolved_positive_int_from_params(self):
        raw = ports(FIXED_INPUTS, {"mode": "param", "name": "n"})
        normalized = normalize_ports(raw, param_defs={"n": {"type": "int"}})
        self.assertEqual(validate_counts(normalized, 2, params={"n": 3}), 3)
        self.assertEqual(validate_counts(normalized, 2, output_count=3, params={"n": 3}), 3)
        self.assertEqual(validate_counts(normalized, 2, params={"n": 1}), 1)
        self.assertEqual(validate_counts(normalized, 2, params={"n": 64}), 64)
        self.assertEqual(validate_counts(normalized, 2, params={"n": 4, "m": "x"}), 4)
        self.assertBad(lambda: validate_counts(normalized, 2, output_count=4, params={"n": 3}),
                       "ports.outputs", "3", "4")
        for bad in (0, -1, 65, True, False, 2.0, "2", {"$param": "m"}, None):
            with self.subTest(bad=bad):
                self.assertBad(
                    lambda bad=bad: validate_counts(normalized, 2, params={"n": bad}),
                    "n", "1..64")
        for missing in (None, {}, {"m": 2}, [], "n"):
            with self.subTest(params=missing):
                self.assertBad(
                    lambda missing=missing: validate_counts(normalized, 2, params=missing),
                    "n")

    def test_public_output_param_validator_matches_validate_counts(self):
        self.assertEqual(validate_output_param(1, name="n"), 1)
        self.assertEqual(validate_output_param(64, name="n"), 64)
        for bad in (0, -1, 65, 1024, True, False, 2.0, "2", None, [], {}):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError) as caught:
                    validate_output_param(bad, name="n")
                exc = caught.exception
                self.assertIs(type(exc), ValueError)
                message = str(exc)
                self.assertTrue(CJK.search(message))
                self.assertIn("输出数量参数", message)
                self.assertIn("n", message)
                self.assertIn("1..64", message)
                self.assertEqual(exc.path, "params.n")
        with self.assertRaises(ValueError) as caught:
            validate_output_param(0, name="width")
        self.assertEqual(caught.exception.path, "params.width")
        self.assertIn("width", str(caught.exception))
        normalized = normalize_ports(
            ports(FIXED_INPUTS, {"mode": "param", "name": "n"}),
            param_defs={"n": {"type": "int"}},
        )
        with self.assertRaises(ValueError) as caught:
            validate_counts(normalized, 2, params={"n": 0})
        self.assertEqual(caught.exception.path, "params.n")

    def test_validate_counts_accepts_raw_ports_shapes_and_validates_structure(self):
        raw_dynamic = ports({"mode": "dynamic"}, {"mode": "dynamic"})
        self.assertEqual(validate_counts(raw_dynamic, 1, output_count=1), 1)
        self.assertBad(lambda: validate_counts(raw_dynamic, 0, 1), "ports.inputs", "至少", "1", "0")
        self.assertBad(lambda: validate_counts(raw_dynamic, 1), "output_count")
        raw_param = ports(FIXED_INPUTS, {"mode": "param", "name": "n"})
        self.assertEqual(validate_counts(raw_param, 2, params={"n": 2}), 2)
        self.assertBad(lambda: validate_counts({}, 0), "ports")
        self.assertBad(lambda: validate_counts([], 0), "ports")
        self.assertBad(lambda: validate_counts(ports({"mode": "fixed", "count": 0},
                                                      {"mode": "matchInputs"}), 0),
                       "matchInputs")
        self.assertBad(lambda: validate_counts(
            ports(FIXED_INPUTS, {"mode": "fixed", "count": 1}) | {"extra": 1}, 2, 1),
            "extra")

    def test_every_rejection_is_a_chinese_value_error(self):
        cases = [
            lambda: normalize_ports([],),
            lambda: normalize_ports({}),
            lambda: normalize_ports(ports({"mode": "fixed", "count": True}, FIXED_OUTPUTS)),
            lambda: normalize_ports(ports({"mode": "dynamic", "min": 70}, FIXED_OUTPUTS)),
            lambda: normalize_ports(ports({"mode": "fixed", "count": 0},
                                          {"mode": "matchInputs"})),
            lambda: normalize_ports(ports({"mode": "fixed", "count": 0}, {"mode": "matchInputs"})),
            lambda: normalize_ports(ports(FIXED_INPUTS, {"mode": "param", "name": "n"})),
            lambda: normalize_ports(ports(FIXED_INPUTS, {"mode": "param", "name": "n"}),
                                    param_defs={"n": {"type": "dim"}}),
            lambda: validate_counts(ports(FIXED_INPUTS, FIXED_OUTPUTS), 3),
            lambda: validate_counts(ports(FIXED_INPUTS, FIXED_OUTPUTS), 2, 4),
            lambda: validate_counts(ports(FIXED_INPUTS, {"mode": "dynamic", "min": 1}), 2, 0),
            lambda: validate_counts(ports(FIXED_INPUTS, {"mode": "dynamic", "min": 1}), 2),
            lambda: validate_counts(ports({"mode": "dynamic", "min": 0, "max": None},
                                          {"mode": "matchInputs"}), 0),
            lambda: validate_counts(ports(FIXED_INPUTS, {"mode": "param", "name": "n"}),
                                    2, params={"n": 0}),
            lambda: normalize_ports(ports(FIXED_INPUTS, {"mode": "param", "name": "n"}),
                                    param_defs={"n": {"type": "int", "default": 0}}),
            lambda: validate_output_param(65, name="n"),
        ]
        for index, case in enumerate(cases):
            with self.subTest(case=index):
                self.assertBad(case)

    def test_standalone_skill_mirror_is_byte_identical(self):
        root = Path(__file__).resolve().parent.parent
        source = root / "src" / "vari_ai" / "port_schema.py"
        mirror = (root / ".agents" / "skills" / "variai-edit" / "scripts"
                  / "variai_ports.py")
        self.assertTrue(mirror.is_file())
        self.assertEqual(source.read_bytes(), mirror.read_bytes())


if __name__ == "__main__":
    unittest.main()
