"""Parameter definition, instance, reference and document round-trip tests."""

from __future__ import annotations

import copy
import json
import unittest
from unittest import mock

from vari_ai import shape
from vari_ai.document import Document
from vari_ai.errors import DocumentError
from vari_ai.parameters import (
    MAX_DIM_EXPR_CHARS,
    MAX_DIM_EXPR_NODES,
    MAX_DIMS_ITEMS,
    MAX_INTS_ITEMS,
    MAX_SAFE_INTEGER,
    MAX_SYMBOL_CHARS,
    PARAM_TYPES,
    ParameterError,
    resolve_params,
    validate_defs,
)


def _issue_of(payload: object) -> dict[str, str]:
    try:
        Document.load(json.dumps(payload, ensure_ascii=False))
    except DocumentError as exc:
        return exc.issues[0]
    raise AssertionError("payload unexpectedly loaded")


def _anchor_payload() -> dict[str, object]:
    return {
        "version": 2,
        "variables": {},
        "modules": {
            "block": {
                "paramDefs": {
                    "target_shape": {
                        "type": "dims",
                        "default": ["B * H", "D // H", -1],
                    },
                    "seq": {"type": "dim", "default": "N + 1"},
                },
                "params": {"target_shape": ["B", "H", -1], "seq": "M + 2"},
                "variables": {},
                "modules": {},
            }
        },
    }


class ParameterTypeContractTests(unittest.TestCase):
    def test_param_types_appends_dims_and_keeps_old_order(self) -> None:
        self.assertEqual(
            PARAM_TYPES,
            ("int", "float", "bool", "string", "enum", "ints", "dim", "dims"),
        )
        self.assertEqual(MAX_DIMS_ITEMS, 64)
        self.assertEqual(MAX_DIM_EXPR_CHARS, 500)
        self.assertEqual(MAX_DIM_EXPR_NODES, 200)
        self.assertEqual(MAX_SYMBOL_CHARS, 64)

    def test_int_and_ints_keep_their_old_constraints(self) -> None:
        self.assertEqual(resolve_params({"i": {"type": "int"}}, {"i": 3}), {"i": 3})
        self.assertEqual(
            resolve_params({"xs": {"type": "ints"}}, {"xs": [-1, 0, 2]}),
            {"xs": [-1, 0, 2]},
        )
        for bad in (True, 1.0, "3", 2 ** 53, None):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError):
                    resolve_params({"i": {"type": "int"}}, {"i": bad})
        for bad in (["B", 2], ["1"], [True], [2 ** 53], [1] * (MAX_INTS_ITEMS + 1), None):
            with self.subTest(bad=bad):
                with self.assertRaises(ParameterError):
                    resolve_params({"xs": {"type": "ints"}}, {"xs": bad})
        self.assertEqual(validate_defs({"xs": {"type": "ints", "default": [1, -2]}}),
                         {"xs": {"type": "ints", "default": [1, -2]}})
        for body in ({"type": "int", "min": 0, "max": 2, "default": 1},
                     {"type": "int", "default": 1, "required": False}):
            self.assertEqual(validate_defs({"p": body}), {"p": body})

    def test_single_symbols_do_not_load_or_call_the_expression_evaluator(self) -> None:
        with mock.patch.object(shape, "resolve_dim",
                               side_effect=AssertionError("fast path called resolve_dim")):
            self.assertEqual(
                validate_defs({"d": {"type": "dim", "default": "B"}}),
                {"d": {"type": "dim", "default": "B"}},
            )
            self.assertEqual(
                resolve_params({"d": {"type": "dim"}}, {"d": "seq_len"}),
                {"d": "seq_len"},
            )
            self.assertEqual(
                resolve_params({"d": {"type": "dim"}}, {"d": 7}), {"d": 7}
            )
            self.assertEqual(
                resolve_params(
                    {"target_shape": {"type": "dims"}},
                    {"target_shape": ["B", "H", -1]},
                ),
                {"target_shape": ["B", "H", -1]},
            )

    def test_expression_validation_uses_the_shape_folder_once(self) -> None:
        original = shape.resolve_dim
        with mock.patch.object(shape, "resolve_dim", side_effect=original) as patched:
            self.assertEqual(
                resolve_params({"d": {"type": "dim"}}, {"d": "B + 1"}),
                {"d": "B + 1"},
            )
        self.assertEqual(patched.call_count, 1)


class PersistenceAndDefaultsTests(unittest.TestCase):
    def test_validate_defs_preserves_dims_and_expressions_and_copies_lists(self) -> None:
        raw = {
            "target_shape": {"type": "dims", "default": ["B * H", "D // H", -1]},
            "seq": {"type": "dim", "default": "N + 1"},
            "width": {"type": "dim", "default": "B"},
        }
        snapshot = copy.deepcopy(raw)
        validated = validate_defs(raw)
        self.assertEqual(validated, snapshot)
        self.assertIsNot(validated["target_shape"]["default"],
                         raw["target_shape"]["default"])
        validated["target_shape"]["default"][0] = "changed"
        validated["target_shape"]["default"].append("X")
        self.assertEqual(raw, snapshot)

    def test_resolve_params_fills_dims_defaults_and_preserves_expressions(self) -> None:
        defs = {
            "target_shape": {"type": "dims", "default": ["B * H", "D // H", -1]},
            "seq": {"type": "dim", "default": "N + 1"},
        }
        snapshot = copy.deepcopy(defs)
        defaults = resolve_params(defs, {})
        self.assertEqual(defaults, {
            "target_shape": ["B * H", "D // H", -1],
            "seq": "N + 1",
        })
        self.assertIsNot(defaults["target_shape"], defs["target_shape"]["default"])
        defaults["target_shape"][0] = "changed"
        defaults["target_shape"].append(9)
        self.assertEqual(defs, snapshot)
        values = {"target_shape": ["B", "H", -1], "seq": "M + 2"}
        values_snapshot = copy.deepcopy(values)
        resolved = resolve_params(defs, values)
        self.assertEqual(resolved, values)
        resolved["target_shape"].append(3)
        self.assertEqual(values, values_snapshot)

    def test_dims_definition_and_instance_roundtrip_through_document(self) -> None:
        payload = _anchor_payload()
        doc = Document.load(json.dumps(payload, ensure_ascii=False))
        dumped = doc.dump()
        out = json.loads(dumped)
        block = out["modules"]["block"]
        self.assertEqual(block["paramDefs"], payload["modules"]["block"]["paramDefs"])
        self.assertEqual(block["params"], payload["modules"]["block"]["params"])
        self.assertEqual(Document.load(dumped).dump(), dumped)

    def test_document_reports_indexed_bad_dims_default(self) -> None:
        payload = _anchor_payload()
        block = payload["modules"]["block"]
        block["paramDefs"]["target_shape"]["default"] = ["B", 0]
        issue = _issue_of(payload)
        self.assertEqual(
            issue["path"], "modules.block.paramDefs.target_shape.default[1]"
        )
        self.assertEqual(issue["code"], "value")
        self.assertIn("target_shape", issue["message"])
        self.assertIn("default[1]", issue["message"])

    def test_document_reports_indexed_bad_dims_instance(self) -> None:
        payload = _anchor_payload()
        block = payload["modules"]["block"]
        block["params"]["target_shape"] = ["B", "B // 0", 3]
        issue = _issue_of(payload)
        self.assertEqual(issue["path"], "modules.block.params.target_shape[1]")
        self.assertEqual(issue["code"], "value")
        self.assertIn("target_shape", issue["message"])
        self.assertIn("参数值[1]", issue["message"])
        bad_third = _anchor_payload()
        bad_third["modules"]["block"]["params"]["target_shape"] = ["B", 3, "f(B)"]
        issue = _issue_of(bad_third)
        self.assertEqual(issue["path"], "modules.block.params.target_shape[2]")
        self.assertIn("target_shape", issue["message"])
        self.assertIn("参数值[2]", issue["message"])

    def test_document_reports_indexed_reference_value_validated_for_dims(self) -> None:
        payload = {
            "version": 2,
            "variables": {},
            "modules": {
                "block": {
                    "paramDefs": {"legacy": {"type": "ints", "default": [2, -2]}},
                    "variables": {},
                    "modules": {
                        "inner": {
                            "paramDefs": {"target_shape": {"type": "dims"}},
                            "params": {"target_shape": {"$param": "legacy"}},
                            "variables": {},
                            "modules": {},
                        }
                    },
                }
            },
        }
        issue = _issue_of(payload)
        self.assertEqual(
            issue["path"], "modules.block.modules.inner.params.target_shape[1]"
        )
        self.assertIn("target_shape", issue["message"])
        self.assertIn("参数值[1]", issue["message"])


class ReferenceAndResolutionTests(unittest.TestCase):
    def test_references_resolve_dim_and_dims_from_the_direct_parent(self) -> None:
        outer = resolve_params({
            "shape": {"type": "dims", "default": ["B * H", "D // H", -1]},
            "width": {"type": "dim", "default": "N + 1"},
        }, {})
        inner_defs = {
            "target_shape": {"type": "dims"},
            "width": {"type": "dim"},
        }
        resolved = resolve_params(
            inner_defs,
            {"target_shape": {"$param": "shape"}, "width": {"$param": "width"}},
            outer,
        )
        self.assertEqual(resolved, {
            "target_shape": ["B * H", "D // H", -1],
            "width": "N + 1",
        })
        resolved["target_shape"].append("X")
        resolved["target_shape"][0] = "changed"
        self.assertEqual(outer["shape"], ["B * H", "D // H", -1])
        self.assertEqual(outer["width"], "N + 1")

    def test_reference_to_ints_is_validated_as_dims_with_an_index(self) -> None:
        outer = resolve_params({"legacy": {"type": "ints", "default": [2, -2]}}, {})
        with self.assertRaises(ParameterError) as ctx:
            resolve_params(
                {"target_shape": {"type": "dims"}},
                {"target_shape": {"$param": "legacy"}},
                outer,
            )
        exc = ctx.exception
        self.assertEqual(exc.param, "target_shape[1]")
        self.assertEqual(exc.field, "参数值[1]")
        self.assertEqual(exc.path, ("params", "target_shape[1]"))
        self.assertIn("target_shape", str(exc))
        self.assertIn("参数值[1]", str(exc))

    def test_dims_reference_without_placeholder_or_expression_still_validates(self) -> None:
        outer = resolve_params({"legacy": {"type": "ints", "default": [2, 3]}}, {})
        self.assertEqual(
            resolve_params(
                {"target_shape": {"type": "dims"}},
                {"target_shape": {"$param": "legacy"}},
                outer,
            ),
            {"target_shape": [2, 3]},
        )
        with self.assertRaises(ParameterError):
            resolve_params(
                {"target_shape": {"type": "dims"}},
                {"target_shape": {"$param": "legacy"}},
            )


if __name__ == "__main__":
    unittest.main()
