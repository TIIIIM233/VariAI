"""Parameters, descriptions, scope refs and Document fast-path metadata tests."""

from __future__ import annotations

import copy
import json
import math
import unittest
from unittest import mock

from vari_ai import shape_ops
from vari_ai.document import Document
from vari_ai.errors import DocumentError
from vari_ai.parameters import (
    MAX_CHOICES,
    MAX_DIMS_ITEMS,
    MAX_INTS_ITEMS,
    MAX_PARAMS,
    MAX_SAFE_INTEGER,
    MAX_TEXT_CHARS,
    ParameterError,
    resolve_params,
    resolve_ref,
    validate_defs,
    validate_description,
)


def _load(payload: object) -> Document:
    return Document.load(json.dumps(payload, ensure_ascii=False))


def _obj(doc: Document) -> dict[str, object]:
    return json.loads(doc.dump())


def _issue_of(payload: object) -> dict[str, str]:
    try:
        _load(payload)
    except DocumentError as exc:
        return exc.issues[0]
    raise AssertionError("payload unexpectedly loaded")


def _ensure_op(
    name: str,
    source: str,
    param_defs: dict[str, object] | None = None,
    description: str = "",
) -> shape_ops.ShapeOp:
    installed = shape_ops.installed_shape_ops()
    if name in installed:
        return installed[name]
    op = shape_ops.parse_shape_op(
        source,
        check_registry=False,
        param_defs=param_defs or {},
        description=description,
    )
    shape_ops.install_shape_op(op)
    return shape_ops.installed_shape_ops()[name]


PROJECT_DEFS: dict[str, object] = {
    "width": {"type": "dim", "default": 4, "description": "输出宽度"},
    "active": {"type": "bool", "default": True},
    "count": {"type": "int", "default": 2, "min": 0, "max": 10},
    "ratio": {"type": "float", "default": 1},
    "label": {"type": "enum", "choices": ["a", "b"], "default": "a"},
    "note": {"type": "string", "default": ""},
    "tags": {"type": "ints", "default": [1, 2]},
}


def setUpModule() -> None:
    _ensure_op(
        "ParamDocsProject",
        "def ParamDocsProject(x):\n"
        "    if active:\n"
        "        return (x[0], width)\n"
        "    return x\n",
        PROJECT_DEFS,
        "投影算子说明",
    )
    _ensure_op(
        "ParamDocsNeedW",
        "def ParamDocsNeedW(x):\n    return (x[0], w)\n",
        {"w": {"type": "int"}},
    )
    _ensure_op(
        "ParamDocsPlain",
        "def ParamDocsPlain(x):\n    return x\n",
        {},
        "无参数算子",
    )
    _ensure_op(
        "ParamDocsEcho",
        "def ParamDocsEcho(x):\n    return x\n",
        {"scale": {"type": "float", "default": 0.5},
         "mode": {"type": "enum", "choices": ["x", "y"], "default": "x"}},
    )


class ParameterDefinitionTests(unittest.TestCase):
    def assert_def_error(self, raw: object, *fragments: str) -> ParameterError:
        with self.assertRaises(ValueError) as ctx:
            validate_defs(raw)
        exc = ctx.exception
        self.assertIsInstance(exc, ParameterError)
        for fragment in fragments:
            self.assertIn(fragment, str(exc))
        return exc

    def test_valid_defs_preserve_exact_content_and_copy_containers(self) -> None:
        raw = {
            "width": {"type": "int", "min": 1, "max": 9, "default": 4},
            "active": {"type": "bool", "default": True},
            "ratio": {"type": "float", "default": 0.5},
            "name": {"type": "string", "default": "x", "description": "名称"},
            "env": {"type": "enum", "choices": ["a", "b"], "default": "a"},
            "axes": {"type": "ints", "default": [1, 2]},
            "dims": {"type": "dim", "default": "N"},
            "requiredInt": {"type": "int"},
        }
        snapshot = copy.deepcopy(raw)
        validated = validate_defs(raw)
        self.assertEqual(validated, snapshot)
        self.assertEqual(list(validated), list(raw))
        for entry in validated.values():
            for implicit in ("required", "description", "min", "max", "choices"):
                if implicit not in entry:
                    self.assertNotIn(implicit, entry)
        validated["axes"]["default"].append(3)
        validated["env"]["choices"].append("c")
        self.assertEqual(raw, snapshot)
        self.assertEqual(validate_defs(None), {})
        self.assertEqual(validate_defs({}), {})
        self.assertEqual(validate_description(""), "")

    def test_type_field_must_be_known_string(self) -> None:
        for typ in (None, 3, True, "integer", "number", "array", ""):
            self.assert_def_error({"p": {"type": typ}}, "p", "type")
        self.assert_def_error({"p": {"default": 1}}, "p", "type")
        self.assert_def_error({"p": {"type": "int", "label": "宽"}}, "p", "label")
        for raw in ([], "x", 3, True):
            with self.assertRaises(ValueError):
                validate_defs(raw)
        self.assert_def_error({"p": 3}, "p")

    def test_parameter_names_and_reserved_words(self) -> None:
        good = ["a", "Z9_", "width", "a" * 32, "axisParam"]
        for name in good:
            self.assertIn(name, validate_defs({name: {"type": "int"}}))
        bad = [
            "1bad", "a-b", "", "a b", "_hidden", "width ", "宽度",
            "a" * 33, "class", "for", "def", "True", "None",
            "__proto__", "constructor", "prototype",
        ]
        for name in bad:
            with self.subTest(name=name):
                with self.assertRaises(ValueError) as ctx:
                    validate_defs({name: {"type": "int"}})
                self.assertIn(repr(name), str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            validate_defs({3: {"type": "int"}})  # type: ignore[dict-item]
        self.assertIsInstance(ctx.exception, ValueError)

    def test_required_must_agree_with_default_presence(self) -> None:
        self.assertEqual(
            validate_defs({"a": {"type": "int", "required": True}}),
            {"a": {"type": "int", "required": True}},
        )
        self.assertEqual(
            validate_defs({"a": {"type": "int", "default": 1, "required": False}}),
            {"a": {"type": "int", "default": 1, "required": False}},
        )
        for body in (
            {"type": "int", "default": 1, "required": True},
            {"type": "int", "required": False},
            {"type": "int", "required": 1},
            {"type": "int", "required": None},
            {"type": "int", "required": "true"},
        ):
            self.assert_def_error({"a": body}, "a", "required")
        result = resolve_params({"a": {"type": "int", "required": True}}, {"a": 3})
        self.assertEqual(result, {"a": 3})

    def test_int_is_strict_about_bool_float_and_safe_range(self) -> None:
        for bad in (True, False, 1.0, "1", None, [1], 2 ** 53, -(2 ** 53)):
            with self.subTest(bad=bad):
                self.assert_def_error({"i": {"type": "int", "default": bad}}, "i", "default")
        ok = MAX_SAFE_INTEGER
        self.assertEqual(
            validate_defs({"i": {"type": "int", "default": -ok, "min": -ok, "max": ok}}),
            {"i": {"type": "int", "default": -ok, "min": -ok, "max": ok}},
        )
        for bounds in (
            {"min": True}, {"max": False}, {"min": 1.0}, {"max": "9"},
            {"min": None}, {"min": 5, "max": 1}, {"min": 3, "default": 2},
            {"max": 3, "default": 4}, {"min": 2 ** 53}, {"max": -(2 ** 53)},
        ):
            body = {"type": "int", **bounds}
            if "default" not in body:
                body["default"] = 3
            self.assert_def_error({"i": body}, "i")
        self.assertEqual(
            resolve_params({"i": {"type": "int", "min": 2, "max": 4}}, {"i": 2}),
            {"i": 2},
        )
        for bad in (1, 5, True, 2.0):
            with self.assertRaises(ValueError) as ctx:
                resolve_params({"i": {"type": "int", "min": 2, "max": 4}}, {"i": bad})
            self.assertIn("i", str(ctx.exception))

    def test_float_accepts_json_numbers_but_rejects_nonfinite_and_bool(self) -> None:
        self.assertEqual(
            validate_defs({"f": {"type": "float", "default": 1, "min": 0, "max": 2.5}}),
            {"f": {"type": "float", "default": 1, "min": 0, "max": 2.5}},
        )
        for bad in (True, False, "1", None, [1], math.nan, math.inf, -math.inf):
            with self.subTest(bad=bad):
                self.assert_def_error({"f": {"type": "float", "default": bad}}, "f")
        for bounds in ({"min": True}, {"max": math.inf}, {"min": math.nan},
                       {"min": 2, "max": 1}, {"min": "0"}):
            self.assert_def_error({"f": {"type": "float", **bounds}}, "f")
        self.assert_def_error(
            {"f": {"type": "float", "default": math.inf}}, "f"
        )
        result = resolve_params(
            {"f": {"type": "float", "default": 2, "min": 0.5, "max": 2.5}}, {}
        )
        self.assertEqual(result, {"f": 2.0})
        self.assertIs(type(result["f"]), float)
        self.assertEqual(
            resolve_params({"f": {"type": "float"}}, {"f": 3}), {"f": 3.0}
        )
        for bad in (True, False, math.nan, math.inf, 2 ** 53, "1"):
            with self.assertRaises(ValueError) as ctx:
                resolve_params({"f": {"type": "float"}}, {"f": bad})
            self.assertIn("f", str(ctx.exception))
        with self.assertRaises(ValueError):
            resolve_params({"f": {"type": "float", "max": 1}}, {"f": 2})

    def test_bool_is_strict(self) -> None:
        self.assertEqual(validate_defs({"b": {"type": "bool"}}), {"b": {"type": "bool"}})
        self.assertEqual(validate_defs({"b": {"type": "bool", "default": False}}),
                         {"b": {"type": "bool", "default": False}})
        for bad in (0, 1, "true", None, [], 1.0):
            self.assert_def_error({"b": {"type": "bool", "default": bad}}, "b")
        for bad in (0, 1, "true", None, 1.0):
            with self.assertRaises(ValueError) as ctx:
                resolve_params({"b": {"type": "bool"}}, {"b": bad})
            self.assertIn("b", str(ctx.exception))

    def test_string_text_and_unicode_surrogates(self) -> None:
        self.assertEqual(validate_defs({"s": {"type": "string", "default": ""}}),
                         {"s": {"type": "string", "default": ""}})
        ok = "a" * MAX_TEXT_CHARS
        self.assertEqual(resolve_params({"s": {"type": "string"}}, {"s": ok}), {"s": ok})
        for bad in ("a" * (MAX_TEXT_CHARS + 1), 3, True, None, [], "\ud800", "a\udfff"):
            with self.subTest(bad=repr(bad)[:20]):
                with self.assertRaises(ValueError) as ctx:
                    resolve_params({"s": {"type": "string"}}, {"s": bad})
                self.assertIn("s", str(ctx.exception))
        self.assert_def_error({"s": {"type": "string", "default": "\ud800"}}, "s")
        self.assert_def_error({"s": {"type": "string", "default": 1}}, "s")
        multiline = "第一行\n第二行\tend"
        self.assertEqual(resolve_params({"s": {"type": "string"}}, {"s": multiline}),
                         {"s": multiline})

    def test_enum_choices_rules(self) -> None:
        raw = {"e": {"type": "enum", "choices": ["a", "b"], "default": "a"}}
        self.assertEqual(validate_defs(raw), raw)
        self.assert_def_error({"e": {"type": "enum"}}, "e", "choices")
        self.assert_def_error({"e": {"type": "enum", "choices": []}}, "e", "choices")
        self.assert_def_error({"e": {"type": "enum", "choices": "ab"}}, "e", "choices")
        self.assert_def_error({"e": {"type": "enum", "choices": ["a", "a"]}}, "e", "choices")
        self.assert_def_error({"e": {"type": "enum", "choices": ["a", 1]}}, "e", "choices")
        self.assert_def_error({"e": {"type": "enum", "choices": ["a"], "default": "b"}}, "e")
        self.assert_def_error({"e": {"type": "int", "choices": ["a"]}}, "e", "choices")
        self.assert_def_error({"e": {"type": "enum", "choices": ["a" * 4097]}}, "e")
        for bad in ("c", 1, True, None, ["a"]):
            with self.assertRaises(ValueError) as ctx:
                resolve_params({"e": {"type": "enum", "choices": ["a", "b"]}}, {"e": bad})
            self.assertIn("e", str(ctx.exception))
        many = [f"v{i}" for i in range(MAX_CHOICES)]
        self.assertIn("e", validate_defs({"e": {"type": "enum", "choices": many}}))
        self.assert_def_error(
            {"e": {"type": "enum", "choices": many + ["overflow"]}}, "e", "choices"
        )

    def test_ints_rules_and_list_output(self) -> None:
        raw = {"xs": {"type": "ints", "default": [1, -2, 0]}}
        self.assertEqual(validate_defs(raw), raw)
        self.assertEqual(resolve_params({"xs": {"type": "ints", "default": []}}, {}),
                         {"xs": []})
        for bad in ("123", (1, 2), 1, {"a": 1}, None, [True], [1.0], ["1"],
                    [2 ** 53], [-(2 ** 53)], [1] * (MAX_INTS_ITEMS + 1)):
            with self.subTest(bad=repr(bad)[:30]):
                with self.assertRaises(ValueError) as ctx:
                    resolve_params({"xs": {"type": "ints"}}, {"xs": bad})
                self.assertIn("xs", str(ctx.exception))
        self.assert_def_error({"xs": {"type": "ints", "default": (1, 2)}}, "xs")
        self.assert_def_error(
            {"xs": {"type": "ints", "default": [1] * (MAX_INTS_ITEMS + 1)}}, "xs"
        )
        self.assert_def_error({"xs": {"type": "ints", "min": 0}}, "xs")
        values = {"xs": [1, 2]}
        defs = {"xs": {"type": "ints", "default": [9]}}
        resolved = resolve_params(defs, values)
        self.assertEqual(resolved, {"xs": [1, 2]})
        self.assertIs(type(resolved["xs"]), list)
        resolved["xs"].append(3)
        self.assertEqual(values["xs"], [1, 2])
        self.assertEqual(defs["xs"]["default"], [9])
        self.assertEqual(
            resolve_params({"xs": {"type": "ints", "default": [1] * MAX_INTS_ITEMS}}, {}),
            {"xs": [1] * MAX_INTS_ITEMS},
        )

    def test_dim_rules(self) -> None:
        # The scalar dim type keeps its positive-integer/symbol rule and now
        # also accepts bounded symbol-bearing expressions, stored verbatim.
        for value in (1, 3, "B", "seq_len", "B2",
                      "B * N", "(B + H) // 2", "N - 1", "B + -1", "-B"):
            self.assertEqual(
                resolve_params({"d": {"type": "dim"}}, {"d": value}), {"d": value}
            )
        for bad in (0, -1, True, False, 1.0, "1B", "", "_x",
                    "width ", " B + 1", "class", "constructor", "prototype", "a" * 65,
                    "256", "2 * 3", "B ** 2", "broadcast(B, N)", "B[0]", "B.real",
                    "B // 0", "B // (N - N)", "N - N - 1", "B / 2", "B + 1.5",
                    " + ".join(["B"] * 51), 2 ** 53, None):
            with self.subTest(bad=repr(bad)[:20]):
                with self.assertRaises(ValueError) as ctx:
                    resolve_params({"d": {"type": "dim"}}, {"d": bad})
                self.assertIn("d", str(ctx.exception))
        self.assert_def_error({"d": {"type": "dim", "min": 1}}, "d")
        self.assert_def_error({"d": {"type": "dim", "max": 4}}, "d")
        self.assert_def_error({"d": {"type": "dim", "default": 0}}, "d")
        self.assert_def_error({"d": {"type": "dim", "default": True}}, "d")

    def test_dims_rules(self) -> None:
        # dims is a 0..64 item list of dim values or the -1 placeholder; the
        # schema validates items but leaves reshape-only rules to the DSL.
        defs = {"dims": {"type": "dims"}}
        for value in ([], [1, "B", -1], ["B * H", "(B + H) // 2", -1],
                      ["B", "H"], [-1, -1]):
            self.assertEqual(resolve_params(defs, {"dims": value}), {"dims": value})
        for bad in (None, "B,H,-1", ("B", "H"), [0], [-2], [True], [1.0],
                    ["1"], ["-1"], ["B ", "H"], ["_x"], ["B ** 2"],
                    ["B // 0"], ["N - N - 1"], [1] * (MAX_DIMS_ITEMS + 1)):
            with self.subTest(bad=repr(bad)[:30]):
                with self.assertRaises(ValueError) as ctx:
                    resolve_params(defs, {"dims": bad})
                self.assertIn("dims", str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            resolve_params(defs, {"dims": ["B", 0]})
        self.assertIn("dims", str(ctx.exception))
        self.assertIn("[1]", str(ctx.exception))
        self.assert_def_error(
            {"dims": {"type": "dims", "default": ["B", 0]}}, "dims", "[1]"
        )
        self.assert_def_error({"dims": {"type": "dims", "min": 1}}, "dims")
        self.assert_def_error({"dims": {"type": "dims", "default": None}}, "dims")

    def test_limits_and_null_storage(self) -> None:
        defs = {f"p{i}": {"type": "bool", "default": True} for i in range(MAX_PARAMS)}
        self.assertEqual(len(validate_defs(defs)), MAX_PARAMS)
        overflow = {f"p{i}": {"type": "bool", "default": True} for i in range(MAX_PARAMS + 1)}
        with self.assertRaises(ValueError) as ctx:
            validate_defs(overflow)
        self.assertIn(str(MAX_PARAMS), str(ctx.exception))
        for typ in ("int", "float", "bool", "string", "enum", "ints", "dim"):
            body: dict[str, object] = {"type": typ, "default": None}
            if typ == "enum":
                body["choices"] = ["a"]
            with self.subTest(typ=typ):
                self.assert_def_error({"p": body}, "p")
        self.assert_def_error(
            {"p": {"type": "int", "default": 1, "description": None}}, "p", "description"
        )
        self.assert_def_error(
            {"p": {"type": "enum", "choices": None}}, "p", "choices"
        )


class DescriptionValidationTests(unittest.TestCase):
    def test_accepts_plain_multiline_text_and_counts_code_points(self) -> None:
        text = "第一行\n第二行\r\n\t缩进 <b>不是 HTML</b>"
        self.assertEqual(validate_description(text), text)
        self.assertEqual(validate_description(""), "")
        emoji = "😀" * MAX_TEXT_CHARS
        self.assertEqual(validate_description(emoji), emoji)

    def test_rejects_null_wrong_type_length_and_surrogates(self) -> None:
        for bad in (None, 3, True, [], {}, "x" * (MAX_TEXT_CHARS + 1),
                    "\ud800", "ok\udffftail"):
            with self.subTest(bad=repr(bad)[:24]):
                with self.assertRaises(ValueError):
                    validate_description(bad)


class ResolveParamsTests(unittest.TestCase):
    def test_defaults_literals_refs_and_copies(self) -> None:
        defs = {
            "a": {"type": "int", "min": 0, "default": 1},
            "b": {"type": "float", "default": 0.5},
            "c": {"type": "string", "default": "hi"},
            "d": {"type": "enum", "choices": ["x", "y"], "default": "x"},
            "e": {"type": "ints", "default": [1, 2]},
            "f": {"type": "bool", "default": True},
            "g": {"type": "dim", "default": "N"},
        }
        snapshot = copy.deepcopy(defs)
        values = {"a": 5, "b": 2, "c": "bye", "d": "y", "e": [3], "f": False,
                  "g": 8}
        values_snapshot = copy.deepcopy(values)
        resolved = resolve_params(defs, values, outer={"unused": 0})
        self.assertEqual(resolved, {"a": 5, "b": 2.0, "c": "bye", "d": "y",
                                    "e": [3], "f": False, "g": 8})
        self.assertIs(type(resolved["b"]), float)
        self.assertIs(type(resolved["e"]), list)
        self.assertEqual(defs, snapshot)
        self.assertEqual(values, values_snapshot)
        resolved["e"].append(9)
        self.assertEqual(values["e"], [3])
        defaults = resolve_params(defs, {})
        self.assertEqual(defaults, {"a": 1, "b": 0.5, "c": "hi", "d": "x",
                                    "e": [1, 2], "f": True, "g": "N"})
        defaults["e"].append(7)
        self.assertEqual(defs["e"]["default"], [1, 2])

    def test_direct_parent_reference_and_explicit_nesting(self) -> None:
        outer = resolve_params(
            {"width": {"type": "int", "default": 64}}, {"width": 128}
        )
        inner_defs = {"width": {"type": "int", "default": 32}}
        resolved = resolve_params(
            inner_defs, {"width": {"$param": "width"}}, outer=outer
        )
        self.assertEqual(resolved, {"width": 128})
        self.assertEqual(resolve_params(inner_defs, {}, outer=outer), {"width": 32})
        resolved["width"] = 1
        self.assertEqual(outer, {"width": 128})
        with self.assertRaises(ValueError) as ctx:
            resolve_params(inner_defs, {"width": {"$param": "width"}})
        self.assertIn("width", str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            resolve_params(inner_defs, {"width": {"$param": "missing"}}, outer=outer)
        self.assertIn("width", str(ctx.exception))
        self.assertIn("missing", str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            resolve_params(inner_defs, {"width": {"$param": "width"}}, outer=None)
        self.assertIn("width", str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            resolve_params(inner_defs, {"width": {"$param": "width"}}, outer=[1])
        self.assertIn("outer", str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            resolve_params({"x": {"type": "int"}}, {"x": {"$param": "y"}},
                           outer={"y": True})
        self.assertIn("x", str(ctx.exception))

    def test_reference_shape_validation_and_errors(self) -> None:
        for bad in (
            {"$param": "x", "extra": 1},
            {"$param": "x", "$param2": "y"},
            {"other": 1},
            {},
            {"$param": 3},
            {"$param": ""},
            {"$param": "__proto__"},
            {"$param": "constructor"},
            {"$param": "1bad"},
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError) as ctx:
                    resolve_params({"w": {"type": "int"}}, {"w": bad}, {"x": 1})
                self.assertIn("w", str(ctx.exception))
        for bad in ({"$param": "x", "extra": 1}, {"other": 1}, None):
            with self.assertRaises(ValueError):
                resolve_ref(bad, {"x": 1})
        self.assertEqual(resolve_ref(5, {"x": 1}), 5)
        self.assertEqual(resolve_ref("s", None), "s")
        self.assertEqual(resolve_ref([1], {}), [1])
        self.assertEqual(resolve_ref({"$param": "x"}, {"x": [1]}), [1])
        self.assertEqual(resolve_params({"w": {"type": "int"}},
                                        {"w": {"$param": "n"}}, {"n": 4}), {"w": 4})

    def test_unknown_missing_bad_values_name_the_parameter(self) -> None:
        with self.assertRaises(ValueError) as ctx:
            resolve_params({"w": {"type": "int", "default": 1}}, {"bogus": 2})
        self.assertIn("bogus", str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            resolve_params({"w": {"type": "int"}}, {})
        self.assertIn("w", str(ctx.exception))
        for bad in (None, "1", 1.0, True, 2 ** 53):
            with self.assertRaises(ValueError) as ctx:
                resolve_params({"w": {"type": "int"}}, {"w": bad})
            self.assertIn("w", str(ctx.exception))
        for values in (None, [], "w=1", 3):
            with self.assertRaises(ValueError):
                resolve_params({"w": {"type": "int", "default": 1}}, values)
        with self.assertRaises(ValueError) as ctx:
            resolve_params({"w": {"type": "int"}}, {"w": None})
        self.assertIn("w", str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            resolve_params({"w": {"type": "int"}}, {3: 1})
        self.assertIsInstance(ctx.exception, ValueError)
        with self.assertRaises(ValueError) as ctx:
            resolve_params({"w": {"type": "weird"}}, {"w": 1})
        self.assertIn("w", str(ctx.exception))


class DocumentDescriptionTests(unittest.TestCase):
    def test_descriptions_roundtrip_and_do_not_change_shapes(self) -> None:
        base = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [2, 3]},
                "y": {"dtype": "float32", "shape": [2, 4]},
                "inner_out": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "variables": {"private": {"dtype": "float32", "shape": [2]}},
                    "modules": {
                        "join": {"op": "concat", "inputs": ["x", "y"],
                                 "outputs": ["inner_out"], "axis": 1},
                    },
                },
            },
        }
        plain = _load(base)
        described = copy.deepcopy(base)
        described["variables"]["x"]["description"] = "输入 x\n多行说明"
        described["variables"]["inner_out"]["description"] = "块输出说明"
        described["modules"]["block"]["description"] = "块实例说明"
        described["modules"]["block"]["variables"]["private"]["description"] = "块内变量"
        described["modules"]["block"]["modules"]["join"]["description"] = "拼接节点"
        doc = _load(described)
        self.assertEqual(doc.shapes(), plain.shapes())
        self.assertEqual(doc.shapes()["inner_out"], (2, 7))
        out = _obj(doc)
        self.assertEqual(out["variables"]["x"]["description"], "输入 x\n多行说明")
        self.assertEqual(out["variables"]["inner_out"]["description"], "块输出说明")
        self.assertEqual(out["modules"]["block"]["description"], "块实例说明")
        self.assertEqual(out["modules"]["block"]["variables"]["private"]["description"], "块内变量")
        self.assertEqual(out["modules"]["block"]["modules"]["join"]["description"], "拼接节点")
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())
        empty_desc = copy.deepcopy(base)
        empty_desc["variables"]["x"]["description"] = ""
        dumped = _obj(_load(empty_desc))
        self.assertEqual(dumped["variables"]["x"]["description"], "")

    def test_null_wrong_type_and_length_rejected_at_each_level(self) -> None:
        long_desc = "字" * (MAX_TEXT_CHARS + 1)
        cases = [
            ("variable root", {"version": 2, "variables": {"x": {"dtype": "float32", "description": None}}}, "variables.x.description"),
            ("variable root long", {"version": 2, "variables": {"x": {"dtype": "float32", "description": long_desc}}}, "variables.x.description"),
            ("variable root int", {"version": 2, "variables": {"x": {"dtype": "float32", "description": 3}}}, "variables.x.description"),
            ("variable root surrogate", {"version": 2, "variables": {"x": {"dtype": "float32", "description": "\ud800"}}}, "variables.x.description"),
            ("subgraph scope", {"version": 2, "variables": {}, "modules": {"b": {"variables": {}, "modules": {}, "description": None}}}, "modules.b.description"),
            ("subgraph scope long", {"version": 2, "variables": {}, "modules": {"b": {"variables": {}, "modules": {}, "description": long_desc}}}, "modules.b.description"),
            ("leaf module", {"version": 2, "variables": {"x": {"dtype": "float32"}}, "modules": {"m": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"], "description": None}}}, "modules.m.description"),
            ("nested leaf", {"version": 2, "variables": {"x": {"dtype": "float32"}}, "modules": {"b": {"variables": {}, "modules": {"m": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"], "description": None}}}}}, "modules.b.modules.m.description"),
            ("nested variable", {"version": 2, "variables": {"x": {"dtype": "float32"}}, "modules": {"b": {"variables": {"p": {"dtype": "float32", "description": None}}, "modules": {}}}}, "modules.b.variables.p.description"),
            ("nested scope", {"version": 2, "variables": {}, "modules": {"b": {"variables": {}, "modules": {"c": {"variables": {}, "modules": {}, "description": None}}}}}, "modules.b.modules.c.description"),
        ]
        for label, payload, expected_path in cases:
            with self.subTest(label=label):
                issue = _issue_of(payload)
                self.assertEqual(issue["path"], expected_path)
                self.assertEqual(issue["code"], "description")
        ok = {"version": 2, "variables": {"x": {"dtype": "float32", "description": "😀" * MAX_TEXT_CHARS}}, "modules": {}}
        self.assertEqual(_obj(_load(ok))["variables"]["x"]["description"], "😀" * MAX_TEXT_CHARS)
        with self.assertRaises(ValueError):
            validate_description(None)

    def test_root_fields_are_still_closed(self) -> None:
        for field, value in (("description", "root not allowed"),
                             ("description", None), ("paramDefs", None),
                             ("params", None), ("paramDefs", {}), ("params", {}),
                             ("bogus", 1)):
            issue = _issue_of({"version": 2, "variables": {}, "modules": {}, field: value})
            self.assertEqual(issue["path"], field)
            self.assertEqual(issue["code"], "unknown-field")

    def test_prototype_and_reserved_model_names(self) -> None:
        for name in ("__proto__", "constructor", "prototype", "__x__"):
            with self.subTest(name=name):
                issue = _issue_of({"version": 2, "variables": {name: {"dtype": "float32"}}, "modules": {}})
                self.assertEqual(issue["code"], "name")
                self.assertIn(name, issue["path"])
                issue = _issue_of({
                    "version": 2, "variables": {},
                    "modules": {"b": {"variables": {}, "modules": {name: {
                        "variables": {}, "modules": {} }}}},
                })
                self.assertEqual(issue["code"], "name")
        benign = {"version": 2, "variables": {"constructor_ok": {"dtype": "float32"}},
                  "modules": {"prototypeOk": {"variables": {}, "modules": {}}}}
        _load(benign)


class DocumentParamsTests(unittest.TestCase):
    def _axis_model(self) -> dict[str, object]:
        return {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [2, 3]},
                "y": {"dtype": "float32", "shape": [2, 4]},
                "o1": {"dtype": "float32"},
                "o2": {"dtype": "float32"},
            },
            "modules": {
                "outer": {
                    "description": "外层块",
                    "paramDefs": {
                        "axisParam": {"type": "int", "default": 0, "min": 0, "max": 1,
                                      "description": "拼接轴"},
                        "unused": {"type": "string", "default": "v"},
                    },
                    "params": {"axisParam": 1},
                    "variables": {},
                    "modules": {
                        "a": {"op": "concat", "inputs": ["x", "y"],
                              "outputs": ["o1"], "axis": {"$param": "axisParam"}},
                        "inner": {
                            "paramDefs": {"axisParam": {"type": "int", "default": 0}},
                            "params": {"axisParam": {"$param": "axisParam"}},
                            "variables": {},
                            "modules": {
                                "j": {"op": "concat", "inputs": ["x", "y"],
                                      "outputs": ["o2"], "axis": {"$param": "axisParam"}},
                            },
                        },
                    },
                },
            },
        }

    def test_scope_params_axis_refs_and_raw_roundtrip(self) -> None:
        payload = self._axis_model()
        doc = _load(payload)
        self.assertEqual(doc.shapes()["o1"], (2, 7))
        self.assertEqual(doc.shapes()["o2"], (2, 7))
        text = doc.dump()
        out = json.loads(text)
        outer = out["modules"]["outer"]
        self.assertEqual(outer["params"], {"axisParam": 1})
        self.assertNotIn("unused", outer["params"])
        self.assertEqual(outer["paramDefs"]["axisParam"], {
            "default": 0, "description": "拼接轴", "max": 1, "min": 0, "type": "int",
        })
        self.assertNotIn("required", outer["paramDefs"]["axisParam"])
        self.assertNotIn("description", outer["paramDefs"]["unused"])
        self.assertEqual(outer["modules"]["a"]["axis"], {"$param": "axisParam"})
        self.assertEqual(outer["modules"]["inner"]["params"], {"axisParam": {"$param": "axisParam"}})
        self.assertEqual(outer["modules"]["inner"]["modules"]["j"]["axis"], {"$param": "axisParam"})
        self.assertEqual(Document.load(text).dump(), text)

    def test_scope_isolation_and_no_cross_level_refs(self) -> None:
        base = self._axis_model()
        # sibling inner without explicit params falls back to its own default 0
        skipped = copy.deepcopy(base)
        del skipped["modules"]["outer"]["modules"]["inner"]["params"]
        err = _issue_of(skipped)
        self.assertEqual(err["code"], "shape")
        self.assertEqual(err["path"], "modules.outer.modules.inner.modules.j")
        # own params are evaluated relative to the direct parent resolved values
        lit = copy.deepcopy(base)
        lit["modules"]["outer"]["modules"]["inner"]["params"] = {"axisParam": 1}
        self.assertEqual(_load(lit).shapes()["o2"], (2, 7))
        # removing the direct parent declaration forbids skipping a level
        skip = copy.deepcopy(base)
        del skip["modules"]["outer"]["modules"]["inner"]["paramDefs"]
        del skip["modules"]["outer"]["modules"]["inner"]["params"]
        err = _issue_of(skip)
        self.assertEqual(err["path"], "modules.outer.modules.inner.modules.j.axis")
        self.assertEqual(err["code"], "params")
        self.assertIn("axisParam", err["message"])

    def test_root_axis_reference_is_rejected_but_literal_is_not(self) -> None:
        root = {
            "version": 2,
            "variables": {"a": {"dtype": "float32", "shape": [2]},
                          "b": {"dtype": "float32", "shape": [3]},
                          "y": {"dtype": "float32"}},
            "modules": {"j": {"op": "concat", "inputs": ["a", "b"],
                              "outputs": ["y"], "axis": 0}},
        }
        self.assertEqual(_load(root).shapes()["y"], (5,))
        ref = copy.deepcopy(root)
        ref["modules"]["j"]["axis"] = {"$param": "axisParam"}
        err = _issue_of(ref)
        self.assertEqual(err["path"], "modules.j.axis")
        self.assertIn("axisParam", err["message"])
        malformed = copy.deepcopy(root)
        malformed["modules"]["j"]["axis"] = {"$param": "axisParam", "extra": 1}
        err = _issue_of(malformed)
        self.assertEqual(err["path"], "modules.j.axis")
        self.assertIn("axisParam", err["message"])
        flag = copy.deepcopy(ref)
        flag["modules"] = {"b": {"paramDefs": {"axisParam": {"type": "bool", "default": True}},
                                 "variables": {}, "modules": {"j": {"op": "concat",
                                 "inputs": ["a", "b"], "outputs": ["y"],
                                 "axis": {"$param": "axisParam"}}}}}
        # axis ref resolves to bool: must be rejected as non-integer
        err = _issue_of(flag)
        self.assertEqual(err["path"], "modules.b.modules.j.axis")
        self.assertEqual(err["code"], "type")
        self.assertIn("axisParam", err["message"])
        # legacy omitted / null axis still round-trips (dumps axis:null)
        legacy = {
            "version": 2,
            "variables": {"a": {"dtype": "float32", "shape": [2]},
                          "b": {"dtype": "float32", "shape": [3]},
                          "y": {"dtype": "float32"}},
            "modules": {"j": {"op": "concat", "inputs": ["a", "b"], "outputs": ["y"]}},
        }
        ldoc = _load(legacy)
        self.assertEqual(_obj(ldoc)["modules"]["j"]["axis"], None)
        self.assertEqual(Document.load(ldoc.dump()).dump(), ldoc.dump())
        both = copy.deepcopy(legacy); both["modules"]["j"]["axis"] = None
        self.assertEqual(_load(both).shapes()["y"], (5,))

    def test_scope_param_errors_are_located(self) -> None:
        def model(scope_extra: dict[str, object], modules: dict[str, object] | None = None) -> dict[str, object]:
            body: dict[str, object] = {"variables": {}, "modules": modules or {}}
            body.update(scope_extra)
            return {"version": 2, "variables": {}, "modules": {"b": body}}
        err = _issue_of(model({"paramDefs": {"w": {"type": "weird"}}}))
        self.assertEqual(err["path"], "modules.b.paramDefs.w.type")
        self.assertEqual(err["code"], "type")
        err = _issue_of(model({"paramDefs": {"1bad": {"type": "int", "default": 1}}}))
        self.assertEqual(err["path"], "modules.b.paramDefs.1bad")
        self.assertEqual(err["code"], "name")
        err = _issue_of(model({"paramDefs": {"w": {"type": "int", "label": "x"}}}))
        self.assertEqual(err["path"], "modules.b.paramDefs.w.label")
        self.assertEqual(err["code"], "unknown-field")
        err = _issue_of(model({"paramDefs": None}))
        self.assertEqual(err["path"], "modules.b.paramDefs")
        err = _issue_of(model({"params": None}))
        self.assertEqual(err["path"], "modules.b.params")
        err = _issue_of(model({"paramDefs": {"w": {"type": "int", "default": 1}},
                               "params": {"bogus": 2}}))
        self.assertEqual(err["path"], "modules.b.params.bogus")
        err = _issue_of(model({"paramDefs": {"w": {"type": "int"}}, "params": {}}))
        self.assertEqual(err["path"], "modules.b.params.w")
        self.assertEqual(err["code"], "required")
        for bad, code in ((True, "type"), (1.0, "type"), (2 ** 53, "limit"),
                          (None, "value")):
            err = _issue_of(model({"paramDefs": {"w": {"type": "int"}},
                                   "params": {"w": bad}}))
            self.assertEqual(err["path"], "modules.b.params.w")
            self.assertEqual(err["code"], code)
        err = _issue_of(model({"paramDefs": {"f": {"type": "float"}},
                               "params": {"f": math.inf}}))
        self.assertEqual(err["path"], "modules.b.params.f")
        err = _issue_of(model({"paramDefs": {"w": {"type": "int", "default": 1}},
                               "params": {"w": {"$param": "x"}}}))
        self.assertEqual(err["path"], "modules.b.params.w")
        self.assertIn("x", err["message"])
        err = _issue_of(model({"paramDefs": {"w": {"type": "int", "default": 1}},
                               "params": {"w": {"$param": "x", "extra": 1}}}))
        self.assertEqual(err["path"], "modules.b.params.w")
        self.assertIn("x", err["message"])

    def test_shape_op_root_params_defaults_and_all_types(self) -> None:
        base = {
            "version": 2,
            "variables": {"x": {"dtype": "float32", "shape": [2, 3]},
                          "y": {"dtype": "float32"},
                          "z": {"dtype": "float32"}},
            "modules": {
                "p": {"op": "ParamDocsProject", "inputs": ["x"], "outputs": ["y"],
                      "params": {"width": 8, "active": False}, "description": "叶说明"},
                "q": {"op": "ParamDocsProject", "inputs": ["x"], "outputs": ["z"]},
            },
        }
        doc = _load(base)
        leaf = doc.graph.modules["p"]
        self.assertEqual(leaf.params["width"], 8)
        self.assertIs(leaf.params["active"], False)
        self.assertEqual(leaf.params["count"], 2)
        self.assertEqual(leaf.params["ratio"], 1.0)
        self.assertIs(type(leaf.params["ratio"]), float)
        self.assertEqual(leaf.params["label"], "a")
        self.assertEqual(leaf.params["note"], "")
        self.assertEqual(leaf.params["tags"], [1, 2])
        self.assertEqual(doc.shapes()["y"], (2, 3))
        self.assertEqual(doc.shapes()["z"], (2, 4))
        quiet = doc.graph.modules["q"]
        self.assertEqual(quiet.params["width"], 4)
        self.assertEqual(quiet.params["tags"], [1, 2])
        out = _obj(doc)
        self.assertEqual(out["modules"]["p"]["params"], {"active": False, "width": 8})
        self.assertEqual(out["modules"]["p"]["description"], "叶说明")
        self.assertNotIn("params", out["modules"]["q"])
        self.assertEqual(Document.load(doc.dump()).dump(), doc.dump())
        typed = copy.deepcopy(base)
        typed["modules"]["p"]["params"] = {
            "width": "N", "active": True, "count": 3, "ratio": 2,
            "label": "b", "note": "note\nline", "tags": [1, 2, 3],
        }
        typed["modules"]["q"]["params"] = {"width": "M"}
        tdoc = _load(typed)
        self.assertEqual(tdoc.shapes()["y"], (2, "N"))
        self.assertEqual(tdoc.shapes()["z"], (2, "M"))
        leaf = tdoc.graph.modules["p"]
        self.assertEqual(leaf.params["width"], "N")
        self.assertIs(type(leaf.params["ratio"]), float)
        self.assertEqual(leaf.params["tags"], [1, 2, 3])
        tout = _obj(tdoc)
        self.assertEqual(tout["modules"]["p"]["params"]["ratio"], 2)
        self.assertEqual(tout["modules"]["p"]["params"]["width"], "N")
        self.assertEqual(Document.load(tdoc.dump()).dump(), tdoc.dump())
        # symbolic symbolic dimension works with the default too
        sym = copy.deepcopy(base)
        sym["modules"]["p"]["params"] = {"width": "S"}
        sym["modules"]["q"]["params"] = {"width": "T"}
        self.assertEqual(_load(sym).shapes()["y"], (2, "S"))

    def test_shape_op_param_errors_and_malformed_refs_never_leak(self) -> None:
        def root_leaf(params: object, op: str = "ParamDocsProject") -> dict[str, object]:
            return {
                "version": 2,
                "variables": {"x": {"dtype": "float32", "shape": [2, 3]},
                              "y": {"dtype": "float32"}},
                "modules": {"p": {"op": op, "inputs": ["x"], "outputs": ["y"],
                                  **({"params": params} if params is not _MISSING else {})}},
            }
        err = _issue_of(root_leaf(_MISSING, "ParamDocsNeedW"))
        self.assertEqual(err["path"], "modules.p.params.w")
        self.assertEqual(err["code"], "required")
        err = _issue_of(root_leaf({"bogus": 1}))
        self.assertEqual(err["path"], "modules.p.params.bogus")
        err = _issue_of(root_leaf({"width": True}))
        self.assertEqual(err["path"], "modules.p.params.width")
        err = _issue_of(root_leaf({"width": {"$param": "x", "extra": 1}}))
        self.assertEqual(err["path"], "modules.p.params.width")
        self.assertIn("x", err["message"])
        err = _issue_of(root_leaf({"width": {"$param": "x"}}))
        self.assertEqual(err["path"], "modules.p.params.width")
        self.assertIn("x", err["message"])
        err = _issue_of(root_leaf({"width": {"nope": 1}}))
        self.assertEqual(err["path"], "modules.p.params.width")
        err = _issue_of(root_leaf({"width": None}))
        self.assertEqual(err["path"], "modules.p.params.width")
        err = _issue_of(root_leaf([]))
        self.assertEqual(err["path"], "modules.p.params")
        err = _issue_of(root_leaf({"count": 11}))
        self.assertEqual(err["path"], "modules.p.params.count")
        err = _issue_of(root_leaf({"ratio": math.inf}))
        self.assertEqual(err["path"], "modules.p.params.ratio")
        # empty-schema shape op accepts only an explicit empty params object
        plain = root_leaf({}, "ParamDocsPlain")
        pdoc = _load(plain)
        out = _obj(pdoc)
        self.assertEqual(out["modules"]["p"]["params"], {})
        self.assertEqual(Document.load(pdoc.dump()).dump(), pdoc.dump())
        bad = root_leaf({"x": 1}, "ParamDocsPlain")
        err = _issue_of(bad)
        self.assertEqual(err["path"], "modules.p.params.x")
        bare = root_leaf(_MISSING, "ParamDocsPlain")
        self.assertNotIn("params", _obj(_load(bare))["modules"]["p"])
        err = _issue_of(root_leaf({"width": 3, "mode": "x"}, "ParamDocsEcho"))
        self.assertEqual(err["path"], "modules.p.params.width")
        echo = root_leaf({"scale": 2}, "ParamDocsEcho")
        ed = _load(echo)
        self.assertIs(type(ed.graph.modules["p"].params["scale"]), float)
        self.assertEqual(_obj(ed)["modules"]["p"]["params"], {"scale": 2})

    def test_nested_shape_leaf_param_refs_and_scope_isolation(self) -> None:
        model = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [2, 3]},
                "a": {"dtype": "float32"}, "b": {"dtype": "float32"},
                "c": {"dtype": "float32"}, "d": {"dtype": "float32"},
            },
            "modules": {
                "block": {
                    "description": "块",
                    "paramDefs": {"width": {"type": "dim", "default": 5}},
                    "params": {"width": 7},
                    "variables": {},
                    "modules": {
                        "p7": {"op": "ParamDocsProject", "inputs": ["x"], "outputs": ["a"],
                               "params": {"width": {"$param": "width"}},
                               "description": "引用外层 width"},
                        "inner": {
                            "paramDefs": {"width": {"type": "dim", "default": 9}},
                            "variables": {},
                            "modules": {
                                "p9": {"op": "ParamDocsProject", "inputs": ["x"], "outputs": ["b"],
                                       "params": {"width": {"$param": "width"}}},
                            },
                        },
                        "inner2": {
                            "paramDefs": {"width": {"type": "dim", "default": 9}},
                            "params": {"width": {"$param": "width"}},
                            "variables": {},
                            "modules": {
                                "p7": {"op": "ParamDocsProject", "inputs": ["x"], "outputs": ["c"],
                                       "params": {"width": {"$param": "width"}}},
                            },
                        },
                        "inner3": {
                            "paramDefs": {"width": {"type": "dim", "default": 9}},
                            "params": {"width": 11},
                            "variables": {},
                            "modules": {
                                "p11": {"op": "ParamDocsProject", "inputs": ["x"], "outputs": ["d"],
                                        "params": {"width": {"$param": "width"}}},
                            },
                        },
                    },
                },
            },
        }
        doc = _load(model)
        self.assertEqual(doc.shapes()["a"], (2, 7))
        self.assertEqual(doc.shapes()["b"], (2, 9))
        self.assertEqual(doc.shapes()["c"], (2, 7))
        self.assertEqual(doc.shapes()["d"], (2, 11))
        block = doc.graph.modules["block"]
        self.assertEqual(block.modules["p7"].params["width"], 7)
        self.assertEqual(block.modules["inner"].modules["p9"].params["width"], 9)
        self.assertEqual(block.modules["inner2"].modules["p7"].params["width"], 7)
        self.assertEqual(block.modules["inner3"].modules["p11"].params["width"], 11)
        text = doc.dump()
        out = json.loads(text)
        b = out["modules"]["block"]
        self.assertEqual(b["params"], {"width": 7})
        self.assertEqual(b["modules"]["p7"]["params"], {"width": {"$param": "width"}})
        self.assertNotIn("params", b["modules"]["inner"])
        self.assertEqual(b["modules"]["inner2"]["params"], {"width": {"$param": "width"}})
        self.assertEqual(b["modules"]["inner2"]["modules"]["p7"]["params"],
                         {"width": {"$param": "width"}})
        self.assertEqual(b["modules"]["inner3"]["params"], {"width": 11})
        self.assertEqual(Document.load(text).dump(), text)
        # skipping a level: inner without its own width declaration cannot read block's
        crossed = copy.deepcopy(model)
        del crossed["modules"]["block"]["modules"]["inner"]["paramDefs"]
        err = _issue_of(crossed)
        self.assertEqual(err["path"], "modules.block.modules.inner.modules.p9.params.width")
        self.assertEqual(err["code"], "params")
        self.assertIn("width", err["message"])
        # inner required without value
        missing = copy.deepcopy(model)
        missing["modules"]["block"]["modules"]["inner"]["paramDefs"] = {"width": {"type": "dim"}}
        err = _issue_of(missing)
        self.assertEqual(err["path"], "modules.block.modules.inner.params.width")
        self.assertEqual(err["code"], "required")
        # leaf description null is located
        null_desc = copy.deepcopy(model)
        null_desc["modules"]["block"]["modules"]["p7"]["description"] = None
        err = _issue_of(null_desc)
        self.assertEqual(err["path"], "modules.block.modules.p7.description")
        self.assertEqual(err["code"], "description")
        # top-level concat axis int still works and literal shape op param works at root
        root_literal = {
            "version": 2,
            "variables": {"x": {"dtype": "float32", "shape": [2, 3]},
                          "y": {"dtype": "float32"}},
            "modules": {"p": {"op": "ParamDocsProject", "inputs": ["x"],
                              "outputs": ["y"], "params": {"width": 6}}},
        }
        self.assertEqual(_load(root_literal).shapes()["y"], (2, 6))

    def test_malformed_scope_params_never_raise_type_error(self) -> None:
        payload = {
            "version": 2, "variables": {},
            "modules": {"b": {
                "variables": {}, "modules": {},
                "paramDefs": {"w": {"type": "int", "default": 1}},
                "params": {"w": {"$param": "x", "extra": 1}},
            }},
        }
        with self.assertRaises(DocumentError) as ctx:
            _load(payload)
        self.assertEqual(ctx.exception.issues[0]["path"], "modules.b.params.w")
        self.assertIn("x", ctx.exception.issues[0]["message"])
        payload["modules"]["b"]["params"] = {"w": {"$param": "x"}}
        with self.assertRaises(DocumentError):
            _load(payload)


_MISSING = object()


class FastDescriptionUpdateTests(unittest.TestCase):
    def _base(self) -> dict[str, object]:
        return {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": [2, 3], "description": "root-x"},
                "inner": {"dtype": "float32", "description": "root-inner"},
                "sink": {"dtype": "float32", "description": "root-sink"},
                "a": {"dtype": "float32", "shape": [2]},
            },
            "modules": {
                "keep": {"op": "mul", "inputs": ["x", "x"], "outputs": ["sink"],
                         "description": "keep-leaf"},
                "block": {
                    "description": "block-desc",
                    "variables": {"x": {"dtype": "float32", "description": "private-x"}},
                    "modules": {
                        "make": {"op": "mul", "inputs": ["a", "a"], "outputs": ["x"],
                                 "description": "make-leaf"},
                        "double": {"op": "add", "inputs": ["x", "x"], "outputs": ["inner"],
                                   "description": "double-leaf"},
                    },
                },
            },
        }

    def test_fast_update_changes_only_descriptions_and_reuses_graph(self) -> None:
        doc = _load(self._base())
        before = doc.dump()
        before_shapes = doc.shapes()
        payload = json.loads(before)
        payload["variables"]["x"]["description"] = "root-x2"
        del payload["variables"]["inner"]["description"]
        payload["variables"]["sink"] = {"dtype": "float32", "description": "new sink"}
        payload["modules"]["block"]["variables"]["x"]["description"] = "private-x2"
        payload["modules"]["block"]["description"] = "block-desc2\nline2"
        payload["modules"]["block"]["modules"]["double"]["description"] = "double-new"
        payload["modules"]["keep"]["description"] = "keep-new"
        with mock.patch.object(type(doc.graph.modules["keep"]), "infer",
                               side_effect=AssertionError("must not re-infer")):
            updated = doc.try_description_update(payload)
        self.assertIsNotNone(updated)
        assert updated is not None
        self.assertIsNot(updated, doc)
        self.assertIs(updated.graph, doc.graph)
        self.assertEqual(updated.shapes(), before_shapes)
        self.assertEqual(doc.dump(), before)
        out = _obj(updated)
        self.assertEqual(out["variables"]["x"]["description"], "root-x2")
        self.assertEqual(out["modules"]["block"]["variables"]["x"]["description"], "private-x2")
        self.assertEqual(out["modules"]["block"]["variables"]["x"]["description"], "private-x2")
        self.assertNotIn("description", out["variables"]["inner"])
        self.assertEqual(out["variables"]["sink"]["description"], "new sink")
        self.assertEqual(out["modules"]["block"]["description"], "block-desc2\nline2")
        self.assertEqual(out["modules"]["block"]["modules"]["double"]["description"], "double-new")
        self.assertEqual(out["modules"]["block"]["modules"]["make"]["description"], "make-leaf")
        self.assertEqual(out["modules"]["keep"]["description"], "keep-new")
        self.assertEqual(out["variables"]["x"]["description"], "root-x2")
        self.assertEqual(Document.load(updated.dump()).dump(), updated.dump())
        self.assertEqual(updated.try_description_update(payload).dump(), updated.dump())

    def test_noop_fast_update_and_string_payload(self) -> None:
        doc = _load(self._base())
        same = doc.try_description_update(json.loads(doc.dump()))
        self.assertIsNotNone(same)
        assert same is not None
        self.assertIs(same.graph, doc.graph)
        self.assertEqual(same.dump(), doc.dump())
        via_text = doc.try_description_update(doc.dump())
        self.assertIsNotNone(via_text)
        self.assertEqual(via_text.dump() if via_text else "", doc.dump())

    def test_fast_update_rejects_non_description_changes(self) -> None:
        doc = _load(self._base())
        baseline = json.loads(doc.dump())
        mutations = [
            ("root description field", lambda q: q.__setitem__("description", "x")),
            ("unknown field", lambda q: q.__setitem__("bogus", 1)),
            ("dtype", lambda q: q["variables"]["x"].__setitem__("dtype", "float64")),
            ("shape int to float", lambda q: q["variables"]["x"]["shape"].__setitem__(0, 2.0)),
            ("shape int to bool", lambda q: q["variables"]["x"]["shape"].__setitem__(0, True)),
            ("port change", lambda q: q["modules"]["keep"]["inputs"].append("x")),
            ("paramDefs change", lambda q: q["modules"]["block"].__setitem__("paramDefs", {})),
            ("extra variable", lambda q: q["variables"].__setitem__("newvar", {"dtype": "float32"})),
            ("missing variable", lambda q: q["variables"].pop("a")),
            ("variables reordered as list", lambda q: q.__setitem__("variables", [])),
            ("prototype variable", lambda q: q["variables"].__setitem__("__proto__", {"dtype": "float32"})),
        ]
        for label, mutate in mutations:
            with self.subTest(label=label):
                q = copy.deepcopy(baseline)
                mutate(q)
                self.assertIsNone(doc.try_description_update(q))
        for bad in (None, [], "not json", 3, True):
            self.assertIsNone(doc.try_description_update(bad))

    def test_fast_update_rejects_bad_descriptions_and_paramdef_descriptions(self) -> None:
        base = self._base()
        # add a parameterised subgraph so a paramDefs description exists
        base["modules"]["block"]["paramDefs"] = {
            "width": {"type": "int", "default": 2, "description": "old-param-desc"}
        }
        base["modules"]["block"]["params"] = {"width": 2}
        doc = _load(base)
        baseline = json.loads(doc.dump())
        for label, mutate in [
            ("var null", lambda q: q["variables"]["x"].__setitem__("description", None)),
            ("private var null", lambda q: q["modules"]["block"]["variables"]["x"].__setitem__("description", None)),
            ("subgraph null", lambda q: q["modules"]["block"].__setitem__("description", None)),
            ("leaf null", lambda q: q["modules"]["keep"].__setitem__("description", None)),
            ("var int", lambda q: q["variables"]["x"].__setitem__("description", 3)),
            ("var bool", lambda q: q["variables"]["x"].__setitem__("description", True)),
            ("var too long", lambda q: q["variables"]["x"].__setitem__("description", "x" * (MAX_TEXT_CHARS + 1))),
            ("var surrogate", lambda q: q["variables"]["x"].__setitem__("description", "\ud800")),
            ("paramDefs desc", lambda q: q["modules"]["block"]["paramDefs"]["width"].__setitem__("description", "new")),
            ("paramDefs desc removed", lambda q: q["modules"]["block"]["paramDefs"]["width"].pop("description")),
            ("params changed", lambda q: q["modules"]["block"]["params"].__setitem__("width", 3)),
            ("params description injected", lambda q: q["modules"]["block"]["params"].__setitem__("width", {"$param": "width", "description": "x"})),
        ]:
            with self.subTest(label=label):
                q = copy.deepcopy(baseline)
                mutate(q)
                self.assertIsNone(doc.try_description_update(q))
        # null descriptions must fail the fallback loader as DocumentError, not crash
        for q in (
            {**copy.deepcopy(baseline), "variables": {**copy.deepcopy(baseline)["variables"], "x": {"dtype": "float32", "shape": [2, 3], "description": None}}},
            {**copy.deepcopy(baseline), "modules": {**copy.deepcopy(baseline)["modules"], "block": {**copy.deepcopy(baseline)["modules"]["block"], "description": None}}},
        ):
            with self.assertRaises(DocumentError):
                Document.load(json.dumps(q, ensure_ascii=False))

    def test_fast_update_strict_types_and_solve(self) -> None:
        solve_model = {
            "version": 2, "solve": True,
            "variables": {"x": {"dtype": "float32", "shape": [2]},
                          "y": {"dtype": "float32"}},
            "modules": {"m": {"op": "add", "inputs": ["x", "x"], "outputs": ["y"]}},
        }
        doc = _load(solve_model)
        q = json.loads(doc.dump())
        q["solve"] = 1
        self.assertIsNone(doc.try_description_update(q))
        q = json.loads(doc.dump())
        q["solve"] = False
        self.assertIsNone(doc.try_description_update(q))
        q = json.loads(doc.dump())
        q["modules"]["m"]["description"] = "leaf"
        updated = doc.try_description_update(q)
        self.assertIsNotNone(updated)
        assert updated is not None
        self.assertTrue(_obj(updated)["solve"])
        # 2 vs 2.0 in a variable body must not compare equal
        doc2 = _load(self._base())
        q = json.loads(doc2.dump())
        q["variables"]["x"]["shape"][0] = 2.0
        self.assertIsNone(doc2.try_description_update(q))

    def test_fast_update_deep_subgraphs_and_detached_variables(self) -> None:
        deep = {
            "version": 2,
            "variables": {"x": {"dtype": "float32", "shape": [2]},
                          "y": {"dtype": "float32"},
                          "loose": {"dtype": "float32", "shape": ["N"]}},
            "modules": {
                "b": {
                    "variables": {},
                    "modules": {
                        "c": {
                            "variables": {},
                            "modules": {"m": {"op": "add", "inputs": ["x", "x"],
                                              "outputs": ["y"]}},
                        },
                    },
                },
            },
        }
        doc = _load(deep)
        q = json.loads(doc.dump())
        q["variables"]["loose"]["description"] = "detached desc"
        q["modules"]["b"]["modules"]["c"]["description"] = "deep scope"
        q["modules"]["b"]["modules"]["c"]["modules"]["m"]["description"] = "deep leaf"
        updated = doc.try_description_update(q)
        self.assertIsNotNone(updated)
        assert updated is not None
        out = _obj(updated)
        self.assertEqual(out["variables"]["loose"]["description"], "detached desc")
        self.assertEqual(out["modules"]["b"]["modules"]["c"]["description"], "deep scope")
        self.assertEqual(out["modules"]["b"]["modules"]["c"]["modules"]["m"]["description"], "deep leaf")
        self.assertEqual(updated.shapes()["loose"], ("N",))
        self.assertEqual(Document.load(updated.dump()).dump(), updated.dump())

    def test_fast_update_with_shape_op_leaf_preserves_raw_params(self) -> None:
        payload = {
            "version": 2,
            "variables": {"x": {"dtype": "float32", "shape": [2, 3]},
                          "y": {"dtype": "float32", "description": "old"}},
            "modules": {"p": {"op": "ParamDocsProject", "inputs": ["x"],
                              "outputs": ["y"], "params": {"width": 8},
                              "description": "leaf old"}},
        }
        doc = _load(payload)
        q = json.loads(doc.dump())
        q["modules"]["p"]["description"] = "leaf new"
        q["variables"]["y"]["description"] = "var new"
        updated = doc.try_description_update(q)
        self.assertIsNotNone(updated)
        assert updated is not None
        self.assertIs(updated.graph, doc.graph)
        out = _obj(updated)
        self.assertEqual(out["modules"]["p"]["description"], "leaf new")
        self.assertEqual(out["modules"]["p"]["params"], {"width": 8})
        self.assertEqual(out["variables"]["y"]["description"], "var new")
        self.assertIsNone(doc.try_description_update({**q, "modules": {"p": {**q["modules"]["p"], "params": {"width": 9}}}}))


if __name__ == "__main__":
    unittest.main()
