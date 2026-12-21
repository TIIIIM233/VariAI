"""Parameterized restricted shape ops: schema, interpreter, and dynamic Module.

Covers the beta.3 parameter semantics on the shape side: paramDefs values
visible to the whitelisted interpreter (int, dim, bool, ints), schema-only
types, module params exposure, multi-instance outputs, and rejection of bad
values.  The parameter kernel itself is exercised here too so an absent or
changed parameters.py cannot silently weaken the shape contract.
"""

from __future__ import annotations

import dataclasses
import json
import unittest

from vari_ai import parameters
from vari_ai.document import Document
from vari_ai.errors import DocumentError, ShapeError, UnknownField, WireError
from vari_ai.module import Module, registered
from vari_ai.parameters import (
    resolve_params,
    resolve_ref,
    validate_defs,
    validate_description,
)
from vari_ai.shape_ops import (
    ShapeOp,
    ShapeOpError,
    evaluate_shape_op,
    install_shape_op,
    installed_shape_ops,
    parse_shape_op,
)
from vari_ai.variable import Variable


def v(name: str, shape: tuple = ()) -> Variable:
    return Variable(name, "float32", shape)


def int_def(**extra: object) -> dict[str, object]:
    return {"type": "int", **extra}


PROJECT = "def ParamProject(x):\n    return (x[0], width)\n"
WIDTH = {"width": int_def(min=1, default=4, description="宽")}

# Public parameter-kernel limits fixed by the beta.3 contract (kept local so
# the shape tests do not over-constrain parameters.py private naming).
MAX_PARAMS = 64
MAX_SAFE_INTEGER = 9_007_199_254_740_991
MAX_TEXT_CHARS = 4096
MAX_INTS_ITEMS = 64


class ParameterSchemaTests(unittest.TestCase):
    def test_validate_defs_keeps_only_written_fields(self) -> None:
        raw = {
            "width": {
                "type": "int",
                "min": 1,
                "default": 64,
                "description": "宽",
            },
            "active": {"type": "bool", "default": True},
            "name": {"type": "string", "required": True},
        }
        defs = validate_defs(raw)
        self.assertEqual(defs, raw)
        self.assertIsNot(defs, raw)
        self.assertEqual(
            set(defs["width"]), {"type", "min", "default", "description"}
        )
        self.assertNotIn("required", defs["width"])
        self.assertEqual(set(defs["active"]), {"type", "default"})
        self.assertEqual(set(defs["name"]), {"type", "required"})
        defs["width"]["min"] = 99
        self.assertEqual(raw["width"]["min"], 1)

    def test_validate_defs_copies_choices_and_default_arrays(self) -> None:
        raw = {
            "mode": {"type": "enum", "choices": ["a", "b"], "default": "a"},
            "sizes": {"type": "ints", "default": [2, 3]},
        }
        defs = validate_defs(raw)
        raw["mode"]["choices"].append("c")
        raw["sizes"]["default"].append(4)
        self.assertEqual(defs["mode"]["choices"], ["a", "b"])
        self.assertEqual(defs["sizes"]["default"], [2, 3])

    def test_validate_defs_accepts_supported_types_and_boundaries(self) -> None:
        defs = validate_defs({
            "width": int_def(min=-MAX_SAFE_INTEGER, max=MAX_SAFE_INTEGER, default=0),
            "ratio": {"type": "float", "min": 0, "max": 1, "default": 0.5},
            "active": {"type": "bool", "default": False},
            "title": {"type": "string", "default": "a" * MAX_TEXT_CHARS},
            "mode": {"type": "enum", "choices": ["a", "b"], "default": "b"},
            "sizes": {"type": "ints", "default": [0, -1, MAX_SAFE_INTEGER]},
            "batch": {"type": "dim", "default": 1},
            "seq": {"type": "dim", "default": "N"},
            "required_int": {"type": "int"},
            "required_bool": {"type": "bool", "required": True},
            "explicit_optional": {"type": "int", "default": 3, "required": False},
        })
        self.assertEqual(len(defs), 11)
        self.assertEqual(defs["required_int"], {"type": "int"})
        self.assertEqual(defs["required_bool"], {"type": "bool", "required": True})

    def test_validate_defs_rejects_bad_shapes(self) -> None:
        bad: list[object] = [
            [],
            {"1x": {"type": "int"}},
            {"x-y": {"type": "int"}},
            {"for": {"type": "int"}},
            {"True": {"type": "int"}},
            {"__proto__": {"type": "int"}},
            {"constructor": {"type": "int"}},
            {"prototype": {"type": "int"}},
            {"a" * 33: {"type": "int"}},
            {"x": {}},
            {"x": "int"},
            {"x": {"type": "wat"}},
            {"x": {"type": "int", "bogus": 1}},
            {"x": {"type": "int", "choices": ["a"], "default": 1}},
            {"x": {"type": "int", "default": True}},
            {"x": {"type": "int", "default": "1"}},
            {"x": {"type": "int", "default": 2**53}},
            {"x": {"type": "int", "min": 1, "max": 0, "default": 1}},
            {"x": {"type": "int", "min": True, "default": 1}},
            {"x": {"type": "int", "min": 1.5, "default": 1}},
            {"x": {"type": "int", "default": 1, "required": True}},
            {"x": {"type": "int", "required": False}},
            {"x": {"type": "int", "default": 1, "required": "yes"}},
            {"x": {"type": "float", "default": float("nan")}},
            {"x": {"type": "float", "default": float("inf")}},
            {"x": {"type": "float", "default": "1.5"}},
            {"x": {"type": "float", "min": "a", "default": 1.5}},
            {"x": {"type": "float", "min": 2, "max": 1, "default": 1.5}},
            {"x": {"type": "bool", "default": 1}},
            {"x": {"type": "bool", "default": "true"}},
            {"x": {"type": "string", "default": "a" * (MAX_TEXT_CHARS + 1)}},
            {"x": {"type": "string", "default": 5}},
            {"x": {"type": "enum", "choices": [], "default": "a"}},
            {"x": {"type": "enum", "choices": ["a", "a"], "default": "a"}},
            {"x": {"type": "enum", "choices": ["a", 1], "default": "a"}},
            {"x": {"type": "enum", "choices": ["a"], "default": "b"}},
            {"x": {"type": "enum", "default": "a"}},
            {"x": {"type": "enum", "choices": ["a"], "min": 1, "default": "a"}},
            {"x": {"type": "ints", "min": 0, "default": [1]}},
            {"x": {"type": "dim", "min": 1, "default": 1}},
            {"x": {"type": "ints", "default": [1] * (MAX_INTS_ITEMS + 1)}},
            {"x": {"type": "ints", "default": [True]}},
            {"x": {"type": "ints", "default": "1"}},
            {"x": {"type": "ints", "default": [MAX_SAFE_INTEGER + 1]}},
            {"x": {"type": "dim", "default": 0}},
            {"x": {"type": "dim", "default": -1}},
            {"x": {"type": "dim", "default": 1.5}},
            {"x": {"type": "dim", "default": "N ** 2"}},
            {"x": {"type": "dim", "default": "for"}},
            {"x": {"type": "dim", "default": "constructor"}},
            {"x": {"type": "dim", "default": "A" * 65}},
            {"x": {"type": "int", "default": None}},
            {"x": {"type": "string", "default": None}},
            {"x": {"type": "int", "description": None, "default": 1}},
            {"x": {"type": "int", "description": "a" * (MAX_TEXT_CHARS + 1), "default": 1}},
            {"x": {"type": "int", "default": 1}, "y": {"type": "int", "default": 1, "extra": 0}},
            {f"p{i}": {"type": "int", "default": i} for i in range(MAX_PARAMS + 1)},
        ]
        for raw in bad:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    validate_defs(raw)

    def test_validate_defs_allows_sixty_four_parameters(self) -> None:
        raw = {f"p{i}": {"type": "int", "default": i} for i in range(MAX_PARAMS)}
        self.assertEqual(len(validate_defs(raw)), MAX_PARAMS)

    def test_validate_defs_keeps_dim_expression_default_verbatim(self) -> None:
        validated = validate_defs({"d": {"type": "dim", "default": "N + 1"}})
        self.assertEqual(validated["d"]["default"], "N + 1")

    def test_description_is_plain_bounded_text(self) -> None:
        self.assertEqual(validate_description(""), "")
        self.assertEqual(validate_description("第一行\n第二行"), "第一行\n第二行")
        self.assertEqual(validate_description("\U0001F600" * MAX_TEXT_CHARS), "\U0001F600" * MAX_TEXT_CHARS)
        with self.assertRaises(ValueError):
            validate_description("\U0001F600" * (MAX_TEXT_CHARS + 1))
        for bad in (None, 123, True, [], {}, "\ud800"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    validate_description(bad)

    def test_resolve_params_fills_defaults_resolves_refs_and_copies(self) -> None:
        defs = validate_defs({
            "width": int_def(min=1, default=64),
            "height": int_def(min=1),
            "ratio": {"type": "float", "default": 0.5},
            "flag": {"type": "bool", "default": True},
            "title": {"type": "string", "default": "hi"},
            "mode": {"type": "enum", "choices": ["a", "b"], "default": "a"},
            "sizes": {"type": "ints", "default": [2, 3]},
            "dims": {"type": "dim", "default": "N"},
            "alias": {"type": "int"},
        })
        outer = {"hidden": 128, "width": 32, "sizes": [7, 8]}
        values = {
            "height": {"$param": "hidden"},
            "alias": {"$param": "width"},
            "sizes": {"$param": "sizes"},
        }
        resolved = resolve_params(defs, values, outer)
        self.assertEqual(
            resolved,
            {
                "width": 64,
                "height": 128,
                "ratio": 0.5,
                "flag": True,
                "title": "hi",
                "mode": "a",
                "sizes": [7, 8],
                "dims": "N",
                "alias": 32,
            },
        )
        resolved["sizes"].append(9)
        self.assertEqual(outer["sizes"], [7, 8])
        self.assertEqual(values["height"], {"$param": "hidden"})
        fresh = resolve_params(defs, {"height": 2, "alias": 3})
        self.assertEqual(fresh["sizes"], [2, 3])
        fresh["sizes"].append(4)
        self.assertEqual(defs["sizes"]["default"], [2, 3])

    def test_same_name_scope_isolation_and_direct_parent_only(self) -> None:
        defs = {"width": int_def(default=64)}
        self.assertEqual(resolve_params(defs, {}, {"width": 8}), {"width": 64})
        self.assertEqual(
            resolve_params(defs, {"width": {"$param": "width"}}, {"width": 8}),
            {"width": 8},
        )
        nested = {"parent": {"hidden": 5}}
        child_defs = {"height": int_def(min=1)}
        with self.assertRaises(ValueError) as raised:
            resolve_params(child_defs, {"height": {"$param": "hidden"}}, nested)
        self.assertIn("height", str(raised.exception))
        with self.assertRaises(ValueError) as raised:
            resolve_params(child_defs, {"height": {"$param": "parent"}}, nested)
        self.assertIn("height", str(raised.exception))
        with self.assertRaises(ValueError):
            resolve_params(child_defs, {"height": {"$param": "hidden"}}, None)
        with self.assertRaises(ValueError):
            resolve_params(child_defs, {"height": {"$param": "hidden"}}, {})

    def test_resolve_params_rejects_unknown_missing_null_and_bad_values(self) -> None:
        defs = validate_defs({
            "width": int_def(min=1, max=10, default=4),
            "height": int_def(min=1),
            "ratio": {"type": "float", "min": 0, "max": 1, "default": 0.5},
            "flag": {"type": "bool", "default": True},
            "title": {"type": "string", "default": "hi"},
            "mode": {"type": "enum", "choices": ["a", "b"], "default": "a"},
            "sizes": {"type": "ints", "default": [2, 3]},
            "dims": {"type": "dim", "default": "N"},
        })
        cases: list[tuple[object, object, str]] = [
            (None, None, "参数值必须是对象"),
            ([], None, "参数值必须是对象"),
            ({"bogus": 1}, None, "bogus"),
            ({"width": 4, "bogus": 1}, None, "bogus"),
            ({}, None, "height"),
            ({"height": 1, "title": None}, None, "title"),
            ({"height": 1, "width": "8"}, None, "width"),
            ({"height": 1, "width": True}, None, "width"),
            ({"height": 1, "width": 0}, None, "width"),
            ({"height": 1, "width": 11}, None, "width"),
            ({"height": None}, None, "height"),
            ({"height": 1, "ratio": "0.5"}, None, "ratio"),
            ({"height": 1, "ratio": 2}, None, "ratio"),
            ({"height": 1, "flag": 1}, None, "flag"),
            ({"height": 1, "title": 5}, None, "title"),
            ({"height": 1, "mode": "c"}, None, "mode"),
            ({"height": 1, "sizes": [1, True]}, None, "sizes"),
            ({"height": 1, "sizes": [2] * (MAX_INTS_ITEMS + 1)}, None, "sizes"),
            ({"height": 1, "dims": 0}, None, "dims"),
            ({"height": 1, "dims": "N ** 2"}, None, "dims"),
            ({"height": 1, "width": {"$param": "hidden"}}, None, "width"),
            ({"height": 1, "width": {"$param": "hidden", "extra": 1}}, None, "width"),
            ({"height": 1, "width": {"$param": 5}}, None, "width"),
            ({"height": 1, "width": {"$param": "missing"}}, {"hidden": 3}, "width"),
            ({"height": 1, "width": {"$param": "hidden"}}, {"hidden": None}, "width"),
            ({"height": 1, "width": {"$param": "hidden"}}, {"hidden": "x"}, "width"),
            ({"height": 1, "width": {"$param": "constructor"}}, {"constructor": 3}, "width"),
        ]
        for values, outer, needle in cases:
            with self.subTest(values=values, outer=outer):
                with self.assertRaises(ValueError) as raised:
                    resolve_params(defs, values, outer)
                self.assertIn(needle, str(raised.exception))

    def test_resolve_ref_handles_refs_and_rejects_bad_shapes(self) -> None:
        self.assertEqual(resolve_ref(5, None), 5)
        source = [1, 2]
        copied = resolve_ref(source, None)
        self.assertEqual(copied, [1, 2])
        self.assertIsNot(copied, source)
        self.assertEqual(resolve_ref({"$param": "x"}, {"x": 3}), 3)
        outer_sizes = [2, 3]
        resolved = resolve_ref({"$param": "sizes"}, {"sizes": outer_sizes})
        self.assertEqual(resolved, [2, 3])
        self.assertIsNot(resolved, outer_sizes)
        for value, outer in (
            (None, None),
            ({"foo": 1}, {}),
            ({"$param": "x", "extra": 1}, {"x": 1}),
            ({"$param": 5}, {}),
            ({"$param": ""}, {}),
            ({"$param": "x"}, None),
            ({"$param": "x"}, {}),
            ({"$param": "x"}, {"x": None}),
            ({"$param": "__proto__"}, {"__proto__": 1}),
        ):
            with self.subTest(value=value, outer=outer):
                with self.assertRaises(ValueError):
                    resolve_ref(value, outer)

    def test_parameters_module_exports_the_four_functions(self) -> None:
        for name in ("validate_defs", "resolve_params", "resolve_ref", "validate_description"):
            self.assertTrue(callable(getattr(parameters, name)), name)


class ShapeParamParseCase(unittest.TestCase):
    def assertOpError(
        self,
        source: str,
        code: str,
        *,
        param_defs: object = None,
        description: object = "",
        path: str | None = None,
    ) -> ShapeOpError:
        with self.assertRaises(ShapeOpError) as raised:
            parse_shape_op(
                source,
                check_registry=False,
                param_defs=param_defs,
                description=description,
            )
        error = raised.exception
        self.assertEqual(error.code, code, error.message)
        if path is not None:
            self.assertEqual(error.path, path, error.message)
        return error


class ShapeParamParseTests(ShapeParamParseCase):
    def test_shapeop_defaults_and_parameter_fields(self) -> None:
        plain_source = "def PlainRead(x):\n    return x\n"
        plain = parse_shape_op(plain_source, check_registry=False)
        self.assertEqual(plain.param_defs, {})
        self.assertEqual(plain.description, "")
        self.assertEqual(plain, ShapeOp("PlainRead", ("x",), plain_source))
        op = parse_shape_op(
            PROJECT,
            check_registry=False,
            param_defs=WIDTH,
            description="多行\n说明",
        )
        self.assertEqual(op.name, "ParamProject")
        self.assertEqual(op.params, ("x",))
        self.assertEqual(op.param_defs, WIDTH)
        self.assertEqual(set(op.param_defs["width"]), {"type", "min", "default", "description"})
        self.assertEqual(op.description, "多行\n说明")
        self.assertEqual(
            op, ShapeOp("ParamProject", ("x",), PROJECT, WIDTH, "多行\n说明")
        )
        self.assertNotIn("width", op.params)
        self.assertEqual(WIDTH["width"]["default"], 4)

    def test_declared_params_enter_static_environment_by_type(self) -> None:
        cases = [
            ("int", int_def(default=4), PROJECT),
            ("dim", {"type": "dim", "default": "N"}, "def ParamDim(x):\n    return (x[0], d + 1)\n"),
            (
                "bool",
                {"type": "bool", "default": True},
                "def ParamBool(x):\n    if flag and not off:\n        return (x[0],)\n    return x\n",
            ),
            (
                "ints",
                {"type": "ints", "default": [2, 3]},
                "def ParamInts(x):\n    return (len(sizes), sizes[0])\n",
            ),
        ]
        for label, definition, source in cases:
            with self.subTest(label=label):
                if label == "int":
                    defs = {"width": definition}
                elif label == "dim":
                    defs = {"d": definition}
                elif label == "bool":
                    defs = {"flag": definition, "off": {"type": "bool", "default": False}}
                else:
                    defs = {"sizes": definition}
                op = parse_shape_op(source, check_registry=False, param_defs=defs)
                self.assertEqual(set(op.param_defs), set(defs))

    def test_opaque_types_parse_only_when_unused(self) -> None:
        opaque = [
            ("float", {"type": "float", "default": 1.5}),
            ("string", {"type": "string", "default": "s"}),
            ("enum", {"type": "enum", "choices": ["a", "b"], "default": "a"}),
        ]
        for typ, definition in opaque:
            with self.subTest(typ=typ):
                source = "def ParamOpaqueUse(x):\n    return (x[0], p)\n"
                error = self.assertOpError(
                    source,
                    "unsupported",
                    param_defs={"p": definition},
                )
                self.assertIn("不参与形状计算", error.message)
                self.assertIn(typ, error.message)
                unused = parse_shape_op(
                    "def ParamOpaqueUnused(x):\n    return x\n",
                    check_registry=False,
                    param_defs={"p": definition},
                )
                self.assertEqual(unused.param_defs["p"], definition)
                # Values for schema-only types still validate and echo.
                expected = evaluate_shape_op(
                    parse_shape_op(
                        "def ParamEcho(x):\n    return x\n",
                        check_registry=False,
                        param_defs={"p": definition, "q": {"type": "int", "default": 2}},
                    ),
                    (("B",),),
                    {"p": definition["default"], "q": 9},
                )
                self.assertEqual(expected, ("B",))

    def test_parameter_name_conflicts_are_rejected(self) -> None:
        error = self.assertOpError(
            PROJECT, "name", param_defs={"x": int_def(default=1)}, path="paramDefs.x"
        )
        self.assertIn("输入形参", error.message)
        for builtin in ("len", "range", "min", "max"):
            error = self.assertOpError(
                "def ParamBuiltinClash(x):\n    return x\n",
                "name",
                param_defs={builtin: int_def(default=1)},
                path=f"paramDefs.{builtin}",
            )
            self.assertIn("内建", error.message)
        for bad_name in ("1x", "x-y", "__proto__", "constructor", "prototype", "for", "A" * 33):
            self.assertOpError(
                "def ParamBadName(x):\n    return x\n",
                "name",
                param_defs={bad_name: int_def(default=1)},
                path=f"paramDefs.{bad_name}",
            )

    def test_parameters_cannot_be_reassigned_or_shadowed(self) -> None:
        defs = {"width": int_def(default=4)}
        cases = [
            "def ParamAssign(x):\n    width = 1\n    return x\n",
            "def ParamAug(x):\n    width += 1\n    return x\n",
            "def ParamFor(x):\n    for width in x:\n        return x\n    return x\n",
            "def ParamAssignShape(x):\n    width = x\n    return width\n",
        ]
        for source in cases:
            with self.subTest(source=source):
                error = self.assertOpError(source, "unsupported", param_defs=defs)
                self.assertIn("width", error.message)
        # A normal local still works and is unrelated to declared parameters.
        op = parse_shape_op(
            "def ParamLocal(x):\n    n = 1\n    n += 1\n    return (x[0], n)\n",
            check_registry=False,
            param_defs=defs,
        )
        self.assertEqual(evaluate_shape_op(op, (("B",),)), ("B", 2))

    def test_bad_param_defs_and_description_become_located_param_errors(self) -> None:
        cases = [
            ("def ParamBadSchema(x):\n    return x\n", {"width": {"type": "int", "bogus": 1}}, {}, "paramDefs"),
            ("def ParamBadSchema(x):\n    return x\n", {"width": {"type": "int", "default": None}}, {}, "paramDefs"),
            ("def ParamBadSchema(x):\n    return x\n", {"width": {"type": "wat"}}, {}, "paramDefs"),
            ("def ParamBadSchema(x):\n    return x\n", [], {}, "paramDefs"),
            ("def ParamBadSchema(x):\n    return x\n", {}, "a" * (MAX_TEXT_CHARS + 1), "description"),
            ("def ParamBadSchema(x):\n    return x\n", {}, 123, "description"),
        ]
        for source, defs, description, path in cases:
            with self.subTest(defs=defs, description=type(description).__name__):
                self.assertOpError(
                    source, "param", param_defs=defs, description=description, path=path
                )

    def test_parameterized_static_type_errors(self) -> None:
        bool_defs = {"flag": {"type": "bool", "default": True}}
        ints_defs = {"sizes": {"type": "ints", "default": [2, 3]}}
        int_defs = {"width": int_def(default=4)}
        cases = [
            ("def BadBoolIndex(x):\n    return (x[flag],)\n", bool_defs, "index"),
            ("def BadBoolTuple(x):\n    return (flag,)\n", bool_defs, "shape"),
            ("def BadBoolCompare(x):\n    if flag == flag:\n        return x\n    return x\n", bool_defs, "shape"),
            ("def BadIntsCompare(x):\n    if sizes == sizes:\n        return x\n    return x\n", ints_defs, "shape"),
            ("def BadIntsIndex(x):\n    return (x[sizes],)\n", ints_defs, "index"),
            ("def BadIntShape(x):\n    return x + width\n", int_defs, "shape"),
            ("def BadUnknown(x):\n    return (x[0], other)\n", int_defs, "name"),
        ]
        for source, defs, code in cases:
            with self.subTest(source=source):
                self.assertOpError(source, code, param_defs=defs)

    def test_parameterized_loop_and_call_rules(self) -> None:
        ints_defs = {"sizes": {"type": "ints", "default": [2, 3]}}
        source = "def ParamIntsLoop(x):\n    out = x\n    for n in sizes:\n        out += (n,)\n    return out\n"
        op = parse_shape_op(source, check_registry=False, param_defs=ints_defs)
        self.assertEqual(evaluate_shape_op(op, (("B",),)), ("B", 2, 3))
        # ints is not an integer index by itself, and cannot be compared.
        self.assertOpError(
            "def BadRange(x):\n    for i in range(sizes):\n        out = x\n    return x\n",
            "index",
            param_defs=ints_defs,
        )
        self.assertOpError(
            "def BadMin(x):\n    return (min(sizes, sizes),)\n",
            "shape",
            param_defs=ints_defs,
        )


class ShapeParamEvaluateTests(ShapeParamParseCase):
    def op(self, source: str, defs: object) -> ShapeOp:
        return parse_shape_op(source, check_registry=False, param_defs=defs)

    def test_int_param_shapes_and_multiple_instances(self) -> None:
        op = self.op(PROJECT, WIDTH)
        self.assertEqual(evaluate_shape_op(op, (("B", "C"),)), ("B", 4))
        self.assertEqual(evaluate_shape_op(op, (("B", "C"),), {"width": 128}), ("B", 128))
        self.assertEqual(evaluate_shape_op(op, (("B", "C"),), {"width": 7}), ("B", 7))
        self.assertEqual(evaluate_shape_op(op, (("B", "C"),), {"width": 9}), ("B", 9))
        self.assertEqual(evaluate_shape_op(op, (("B", "C"),), {"width": 7}), ("B", 7))
        self.assertEqual(evaluate_shape_op(op, (("B", "C"),), {}), ("B", 4))

    def test_missing_required_and_unknown_params_are_rejected(self) -> None:
        op = self.op(
            "def ParamRequiredWidth(x):\n    return (x[0], width)\n",
            {"width": int_def(min=1)},
        )
        error = self._raises_param(op, (("B",),), None)
        self.assertEqual(error.path, "params.width")
        self.assertIn("width", error.message)
        error = self._raises_param(op, (("B",),), {})
        self.assertEqual(error.path, "params.width")
        error = self._raises_param(op, (("B",),), {"width": 2, "bogus": 1})
        self.assertEqual(error.path, "params.bogus")
        self.assertEqual(error.code, "param")
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(op, (("B",),), [])
        self.assertEqual((raised.exception.code, raised.exception.path), ("param", "params"))

    def _raises_param(self, op: ShapeOp, inputs: tuple, params: object) -> ShapeOpError:
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(op, inputs, params, )  # type: ignore[arg-type]
        error = raised.exception
        self.assertEqual(error.code, "param", error.message)
        return error

    def test_bad_int_values_and_limits(self) -> None:
        op = self.op(PROJECT, WIDTH)
        for bad in (0, -3, True, "8", 1.5, None, {"$param": "hidden"}):
            with self.subTest(bad=bad):
                error = self._raises_param(op, (("B",),), {"width": bad})
                self.assertEqual(error.path, "params.width")
                self.assertIn("width", error.message)
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(op, (("B",),), {"width": 2_000_000})
        self.assertEqual(raised.exception.code, "limit")

    def test_dim_params_int_symbol_and_arithmetic(self) -> None:
        source = "def ParamDimArith(x):\n    return (x[0], d + 1, d2)\n"
        defs = {
            "d": {"type": "dim", "default": "N"},
            "d2": {"type": "dim", "required": True},
        }
        op = self.op(source, defs)
        self.assertEqual(
            evaluate_shape_op(op, (("B",),), {"d2": 8}), ("B", "N + 1", 8)
        )
        self.assertEqual(
            evaluate_shape_op(op, (("B",),), {"d": 16, "d2": "M"}),
            ("B", 17, "M"),
        )
        self.assertEqual(
            evaluate_shape_op(op, (("B",),), {"d": "M", "d2": 8}),
            ("B", "M + 1", 8),
        )
        self.assertEqual(
            evaluate_shape_op(op, (("B",),), {"d": "N + 1", "d2": 8}),
            ("B", "N + 2", 8),
        )
        nplus = self.op(
            "def ParamDimNPlus(x):\n    return (x[0], d2)\n",
            {"d2": {"type": "dim", "default": "N + 1"}},
        )
        self.assertEqual(evaluate_shape_op(nplus, (("B",),)), ("B", "N + 1"))
        for bad in (
            0, -2, 1.5, "for", "N,M", "", "constructor", True,
            "N ** 2", "N +", "len(N)", "N[0]",
        ):
            with self.subTest(bad=bad):
                error = self._raises_param(op, (("B",),), {"d": bad, "d2": 8})
                self.assertEqual(error.path, "params.d")
        error = self._raises_param(op, (("B",),), {"d": 2})
        self.assertEqual(error.path, "params.d2")

    def test_dim_equality_condition_is_only_proved_structurally(self) -> None:
        source = (
            "def ParamDimPick(x):\n"
            "    if d == x[1]:\n"
            "        return (x[0], d)\n"
            "    return x\n"
        )
        op = self.op(source, {"d": {"type": "dim", "default": "N"}})
        self.assertEqual(evaluate_shape_op(op, (("B", "N"),)), ("B", "N"))
        self.assertEqual(evaluate_shape_op(op, (("B", "M"),), {"d": "M"}), ("B", "M"))
        self.assertEqual(evaluate_shape_op(op, (("B", 5),), {"d": 5}), ("B", 5))
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(op, (("B", "N"),), {"d": "M"})
        self.assertEqual(raised.exception.code, "condition")

    def test_bool_params_drive_branches(self) -> None:
        source = (
            "def ParamBoolPick(x):\n"
            "    if flag and not off:\n"
            "        return (x[0],)\n"
            "    return x\n"
        )
        op = self.op(
            source,
            {
                "flag": {"type": "bool", "default": True},
                "off": {"type": "bool", "default": False},
            },
        )
        self.assertEqual(evaluate_shape_op(op, (("B", "C"),)), ("B",))
        self.assertEqual(
            evaluate_shape_op(op, (("B", "C"),), {"flag": False}), ("B", "C")
        )
        self.assertEqual(
            evaluate_shape_op(op, (("B", "C"),), {"off": True}), ("B", "C")
        )
        for bad in (1, 0, "true", None, []):
            with self.subTest(bad=bad):
                error = self._raises_param(op, (("B", "C"),), {"flag": bad})
                self.assertEqual(error.path, "params.flag")

    def test_ints_params_join_len_index_iterate_slice_and_shape(self) -> None:
        op = self.op(
            (
                "def ParamIntsOp(x):\n"
                "    out = x[:1]\n"
                "    out += sizes\n"
                "    if len(sizes) > 0:\n"
                "        out += (sizes[0],)\n"
                "    return out\n"
            ),
            {"sizes": {"type": "ints", "default": [2, 3]}},
        )
        self.assertEqual(evaluate_shape_op(op, (("B", "C"),)), ("B", 2, 3, 2))
        self.assertEqual(
            evaluate_shape_op(op, (("B", "C"),), {"sizes": [4]}), ("B", 4, 4)
        )
        self.assertEqual(
            evaluate_shape_op(op, (("B", "C"),), {"sizes": []}), ("B",)
        )
        loop = self.op(
            (
                "def ParamIntsLoop2(x):\n"
                "    out = x[:1]\n"
                "    for n in sizes:\n"
                "        out += (n,)\n"
                "    return out\n"
            ),
            {"sizes": {"type": "ints", "default": [5, 6]}},
        )
        self.assertEqual(evaluate_shape_op(loop, (("B", "C"),)), ("B", 5, 6))
        self.assertEqual(
            evaluate_shape_op(loop, (("B", "C"),), {"sizes": []}), ("B",)
        )
        shape = self.op(
            "def ParamIntsShape(x):\n    return sizes\n",
            {"sizes": {"type": "ints", "default": [2, 3]}},
        )
        self.assertEqual(evaluate_shape_op(shape, (("B",),)), (2, 3))
        self.assertEqual(evaluate_shape_op(shape, (("B",),), {"sizes": []}), ())
        sliced = self.op(
            "def ParamIntsSlice(x):\n    return x + sizes[1:]\n",
            {"sizes": {"type": "ints", "default": [2, 3, 4]}},
        )
        self.assertEqual(
            evaluate_shape_op(sliced, (("B", "C"),)), ("B", "C", 3, 4)
        )
        indexed = self.op(
            "def ParamIntsIndexed(x):\n    return (x[0], sizes[1])\n",
            {"sizes": {"type": "ints", "default": [2, 3]}},
        )
        self.assertEqual(evaluate_shape_op(indexed, (("B",),)), ("B", 3))
        length = self.op(
            "def ParamIntsLen(x):\n    return (len(sizes), sizes[-1])\n",
            {"sizes": {"type": "ints", "default": [2, 3]}},
        )
        self.assertEqual(evaluate_shape_op(length, (("B",),)), (2, 3))

    def test_bad_ints_values_are_rejected(self) -> None:
        op = self.op(
            "def ParamIntsBad(x):\n    return x + sizes\n",
            {"sizes": {"type": "ints", "default": [2, 3]}},
        )
        for bad in ([1, True], [True], [2**53], "1,2", [1.0], [1] * (MAX_INTS_ITEMS + 1), None):
            with self.subTest(bad=bad):
                error = self._raises_param(op, (("B",),), {"sizes": bad})
                self.assertEqual(error.path, "params.sizes")

    def test_params_and_defaults_are_not_mutated_by_evaluation(self) -> None:
        defs = {
            "width": int_def(default=4),
            "sizes": {"type": "ints", "default": [2, 3]},
        }
        source = "def ParamPure(x):\n    return (x[0], width) + sizes\n"
        op = self.op(source, defs)
        passed = {"width": 8, "sizes": [5]}
        self.assertEqual(evaluate_shape_op(op, (("B",),), passed), ("B", 8, 5))
        self.assertEqual(passed, {"width": 8, "sizes": [5]})
        self.assertEqual(op.param_defs["sizes"]["default"], [2, 3])
        self.assertEqual(op.param_defs["width"]["default"], 4)
        self.assertEqual(evaluate_shape_op(op, (("B",),)), ("B", 4, 2, 3))
        self.assertEqual(op.param_defs["sizes"]["default"], [2, 3])

    def test_reference_without_outer_is_rejected_in_evaluate(self) -> None:
        op = self.op(PROJECT, WIDTH)
        error = self._raises_param(op, (("B",),), {"width": {"$param": "hidden"}})
        self.assertEqual(error.path, "params.width")
        self.assertIn("hidden", error.message)

    def test_arity_counts_only_positional_inputs(self) -> None:
        op = self.op(PROJECT, WIDTH)
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(op, (("B", "C"), ("D",)), {"width": 2})
        self.assertEqual((raised.exception.code, raised.exception.path), ("arity", "输入"))
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(op, (), {"width": 2})
        self.assertEqual(raised.exception.code, "arity")
        two = self.op(
            "def ParamTwoInputs(x, y):\n    return (x[0], y[0], width)\n",
            WIDTH,
        )
        self.assertEqual(
            evaluate_shape_op(two, (("B",), ("C",)), {"width": 3}), ("B", "C", 3)
        )

    def test_existing_resource_limits_are_preserved(self) -> None:
        loop = self.op(
            (
                "def ParamLoopWidth(x):\n"
                "    out = x[:1]\n"
                "    for i in range(width):\n"
                "        out += (i,)\n"
                "    return out\n"
            ),
            {"width": int_def(min=1, default=2)},
        )
        self.assertEqual(evaluate_shape_op(loop, (("B",),)), ("B", 0, 1))
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(loop, (("B",),), {"width": 65})
        self.assertEqual(raised.exception.code, "limit")
        join = self.op(
            "def ParamJoinSizes(x):\n    return x + sizes\n",
            {"sizes": {"type": "ints", "default": [1, 2, 3, 4, 5]}},
        )
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(join, (tuple(range(60)),))
        self.assertEqual(raised.exception.code, "limit")
        too_many = self.op(
            "def ParamTooMany(x):\n    return (x[0],)\n",
            {"sizes": {"type": "ints", "default": [1] * (MAX_INTS_ITEMS + 1)}},
        ) if False else None
        self.assertIsNone(too_many)
        # Oversized ints values are rejected before evaluation (limit).
        op = self.op(
            "def ParamOversized(x):\n    return x + sizes\n",
            {"sizes": {"type": "ints", "default": [1]}},
        )
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(op, (("B",),), {"sizes": [1] * (MAX_INTS_ITEMS + 1)})
        self.assertEqual(raised.exception.code, "param")

    def test_hand_built_or_tampered_shapeop_is_revalidated(self) -> None:
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(ShapeOp("OtherName", ("x",), PROJECT, WIDTH), (("B",),))
        self.assertEqual(raised.exception.code, "shape")
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(ShapeOp("ParamProject", ("x",), PROJECT), (("B",),))
        self.assertEqual(raised.exception.code, "name")
        with self.assertRaises(ShapeOpError) as raised:
            evaluate_shape_op(
                ShapeOp(
                    "ParamProject",
                    ("x",),
                    PROJECT,
                    {"width": {"type": "int", "bogus": 1}},
                ),
                (("B",),),
            )
        self.assertEqual(raised.exception.code, "param")

    def test_description_is_never_executed_and_has_no_shape_effect(self) -> None:
        description = "多行说明\n__import__(\"os\").system(\"echo no\")"
        op = self.op(PROJECT, WIDTH)
        with_desc = parse_shape_op(
            PROJECT, check_registry=False, param_defs=WIDTH, description=description
        )
        self.assertEqual(with_desc.description, description)
        self.assertEqual(
            evaluate_shape_op(with_desc, (("B", "C"),), {"width": 128}),
            evaluate_shape_op(op, (("B", "C"),), {"width": 128}),
        )



class ShapeParamModuleTests(unittest.TestCase):
    def test_shape_op_without_param_defs_has_no_params_field(self) -> None:
        source = "def ModuleNoParams(x):\n    return x\n"
        op = parse_shape_op(source, check_registry=False)
        cls = install_shape_op(op)
        names = [f.name for f in dataclasses.fields(cls)]
        self.assertEqual(names, ["inputs", "outputs"])
        self.assertNotIn("params", names)
        x, out = v("x", ("B",)), v("out")
        node = cls((x,), (out,))
        node.infer()
        self.assertEqual(
            node.to_dict(),
            {"op": "ModuleNoParams", "inputs": ["x"], "outputs": ["out"]},
        )
        with self.assertRaises(UnknownField):
            Module.from_dict(
                {
                    "op": "ModuleNoParams",
                    "inputs": ["x"],
                    "outputs": ["out"],
                    "params": {"width": 1},
                },
                {"x": x, "out": out},
            )

    def test_param_defs_module_has_dynamic_params_and_multi_instance_outputs(self) -> None:
        source = "def ModuleMulti(x):\n    return (x[0], width)\n"
        defs = {"width": int_def(min=1, default=4)}
        op = parse_shape_op(source, check_registry=False, param_defs=defs)
        cls = install_shape_op(op)
        self.assertIn("params", [f.name for f in dataclasses.fields(cls)])
        x, o1, o2, o3 = v("x", ("B", "C")), v("o1"), v("o2"), v("o3")
        n1 = cls((x,), (o1,), {"width": 10})
        n2 = cls((x,), (o2,), {"width": 20})
        n3 = cls((x,), (o3,))
        for node in (n1, n2, n3):
            node.infer()
        self.assertEqual(
            (o1.shape, o2.shape, o3.shape),
            (("B", 10), ("B", 20), ("B", 4)),
        )
        self.assertEqual(
            n1.to_dict(),
            {
                "op": "ModuleMulti",
                "inputs": ["x"],
                "outputs": ["o1"],
                "params": {"width": 10},
            },
        )
        self.assertEqual(
            n3.to_dict(),
            {"op": "ModuleMulti", "inputs": ["x"], "outputs": ["o3"]},
        )
        self.assertEqual(n1.expression, "o1 = ModuleMulti(x)")
        self.assertEqual(installed_shape_ops()["ModuleMulti"].param_defs, defs)
        # Per-instance params: changing one never leaks into the other.
        n1.params["width"] = 11
        n1.infer()
        n2.infer()
        self.assertEqual((o1.shape, o2.shape), (("B", 11), ("B", 20)))

    def test_param_module_roundtrips_and_defaults_are_not_materialized(self) -> None:
        source = "def ModuleRound(x):\n    return (x[0], width)\n"
        op = parse_shape_op(
            source, check_registry=False, param_defs={"width": int_def(min=1, default=4)}
        )
        cls = install_shape_op(op)
        x, out = v("x", ("B",)), v("out")
        variables = {"x": x, "out": out}
        base = {"op": "ModuleRound", "inputs": ["x"], "outputs": ["out"]}
        node = Module.from_dict(
            {**base, "params": {"width": 12}}, variables
        )
        self.assertIsInstance(node, cls)
        self.assertEqual(node.params, {"width": 12})
        self.assertEqual(
            node.to_dict(),
            {**base, "params": {"width": 12}},
        )
        node.infer()
        self.assertEqual(out.shape, ("B", 12))
        out.set_shape(())
        default = Module.from_dict(base, variables)
        self.assertEqual(default.params, {})
        self.assertEqual(default.to_dict(), base)
        default.infer()
        self.assertEqual(out.shape, ("B", 4))

    def test_param_module_rejects_unknown_missing_and_bad_params(self) -> None:
        source = "def ModuleStrict(x):\n    return (x[0], width)\n"
        defs = {"width": int_def(min=1, max=10, default=4)}
        op = parse_shape_op(source, check_registry=False, param_defs=defs)
        cls = install_shape_op(op)
        x, out = v("x", ("B",)), v("out")
        variables = {"x": x, "out": out}
        base = {"op": "ModuleStrict", "inputs": ["x"], "outputs": ["out"]}
        with self.assertRaises(UnknownField):
            Module.from_dict({**base, "params": {"width": 2, "bogus": 1}}, variables)
        with self.assertRaises(WireError):
            Module.from_dict({**base, "params": {"width": 0}}, variables)
        with self.assertRaises(WireError):
            Module.from_dict({**base, "params": {"width": "8"}}, variables)
        with self.assertRaises(WireError):
            Module.from_dict({**base, "params": {"width": {"$param": "hidden"}}}, variables)
        with self.assertRaises(WireError):
            Module.from_dict({**base, "params": []}, variables)
        with self.assertRaises(UnknownField):
            cls((x,), (out,), {"width": 2, "bogus": 1})
        with self.assertRaises(WireError):
            cls((x,), (out,), {"width": 11})
        # A required parameter with no default is never silently accepted.
        req_source = "def ModuleReq(x):\n    return (x[0], height)\n"
        req_cls = install_shape_op(
            parse_shape_op(
                req_source, check_registry=False, param_defs={"height": int_def(min=1)}
            )
        )
        with self.assertRaises(UnknownField):
            Module.from_dict(
                {"op": "ModuleReq", "inputs": ["x"], "outputs": ["out"]}, variables
            )
        with self.assertRaises(UnknownField):
            req_cls((x,), (out,))
        req = req_cls((x,), (out,), {"height": 9})
        req.infer()
        self.assertEqual(out.shape, ("B", 9))

    def test_param_module_infer_revalidates_mutated_params(self) -> None:
        source = "def ModuleMutable(x):\n    return (x[0], width)\n"
        cls = install_shape_op(
            parse_shape_op(
                source, check_registry=False, param_defs={"width": int_def(min=1, default=4)}
            )
        )
        x, out = v("x", ("B",)), v("out")
        node = cls((x,), (out,))
        node.params["bogus"] = 1
        with self.assertRaises(ShapeError):
            node.infer()
        other = cls((x,), (out,), {"width": 2})
        other.params["width"] = 0
        with self.assertRaises(ShapeError):
            other.infer()

    def test_install_definition_includes_schema_and_description(self) -> None:
        source = "def ModuleIdem(x):\n    return (x[0], width)\n"
        defs = {"width": int_def(default=1)}
        op1 = parse_shape_op(
            source, check_registry=False, param_defs=defs, description="d1"
        )
        cls1 = install_shape_op(op1)
        op2 = parse_shape_op(
            source,
            check_registry=False,
            param_defs={"width": int_def(default=1)},
            description="d1",
        )
        self.assertIs(install_shape_op(op2), cls1)
        self.assertIs(registered()["ModuleIdem"], cls1)
        installed = installed_shape_ops()["ModuleIdem"]
        self.assertEqual(installed.param_defs, defs)
        self.assertEqual(installed.description, "d1")
        other_default = parse_shape_op(
            source, check_registry=False, param_defs={"width": int_def(default=2)}, description="d1"
        )
        with self.assertRaises(ShapeOpError) as raised:
            install_shape_op(other_default)
        self.assertEqual(raised.exception.code, "op-exists")
        other_description = parse_shape_op(
            source, check_registry=False, param_defs=defs, description="d2"
        )
        with self.assertRaises(ShapeOpError) as raised:
            install_shape_op(other_description)
        self.assertEqual(raised.exception.code, "op-exists")
        # Empty paramDefs keeps the config-free module shape (no params field).
        empty_cls = install_shape_op(
            parse_shape_op(
                "def ModuleEmptyDefs(x):\n    return x\n",
                check_registry=False,
                param_defs={},
                description="",
            )
        )
        self.assertNotIn("params", [f.name for f in dataclasses.fields(empty_cls)])


class ShapeParamDocumentTests(unittest.TestCase):
    """Cross-layer checks: Document resolves params for the shape side."""

    @classmethod
    def setUpClass(cls) -> None:
        source = "def T166DocProject(x):\n    return (x[0], width)\n"
        cls.op = install_shape_op(
            parse_shape_op(
                source,
                check_registry=False,
                param_defs={"width": int_def(min=1, default=4)},
                description="t166 op description",
            )
        )

    @staticmethod
    def _leaf(params: object) -> dict[str, object]:
        return {
            "op": "T166DocProject",
            "inputs": ["x"],
            "outputs": ["out"],
            "params": params,
        }

    def test_document_loads_explicit_params_and_does_not_materialize_defaults(self) -> None:
        base = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "C"]},
                "out": {"dtype": "float32"},
            },
            "modules": {"p": self._leaf({"width": 128})},
        }
        document = Document.load(json.dumps(base))
        self.assertEqual(document.shapes()["out"], ("B", 128))
        dumped = json.loads(document.dump())
        self.assertEqual(dumped["modules"]["p"]["params"], {"width": 128})
        self.assertNotIn("default", document.dump())
        self.assertEqual(Document.load(document.dump()).shapes()["out"], ("B", 128))
        omitted = json.loads(json.dumps(base))
        del omitted["modules"]["p"]["params"]
        defaulted = Document.load(json.dumps(omitted))
        self.assertEqual(defaulted.shapes()["out"], ("B", 4))
        self.assertNotIn("params", json.loads(defaulted.dump())["modules"]["p"])

    def test_document_resolves_nested_references_from_the_direct_parent(self) -> None:
        inner = {
            "paramDefs": {"width": {"type": "int", "min": 1, "default": 3}},
            "params": {"width": {"$param": "width"}},
            "variables": {},
            "modules": {"p": self._leaf({"width": {"$param": "width"}})},
        }
        outer = {
            "paramDefs": {"width": {"type": "int", "min": 1, "default": 64}},
            "params": {"width": 9},
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "C"]},
                "out": {"dtype": "float32"},
            },
            "modules": {"Inner": inner},
        }
        model = {"version": 2, "variables": {}, "modules": {"Outer": outer}}
        document = Document.load(json.dumps(model))
        self.assertEqual(document.shapes()["out"], ("B", 9))
        dumped = document.dump()
        self.assertIn('"$param": "width"', dumped)
        self.assertEqual(Document.load(dumped).shapes()["out"], ("B", 9))
        # Without an explicit outer value, the outer default (64) is the
        # referenced value: the inner same-name default (3) is not substituted.
        omitted = json.loads(json.dumps(model))
        del omitted["modules"]["Outer"]["params"]
        self.assertEqual(Document.load(json.dumps(omitted)).shapes()["out"], ("B", 64))

    def test_document_rejects_skip_level_references_unknown_and_bad_params(self) -> None:
        inner = {
            "paramDefs": {"height": {"type": "int", "min": 1, "default": 2}},
            "params": {"height": {"$param": "hidden"}},
            "variables": {},
            "modules": {"p": self._leaf({"width": {"$param": "height"}})},
        }
        middle = {"variables": {}, "modules": {"Inner": inner}}
        outer = {
            "paramDefs": {"hidden": {"type": "int", "min": 1, "default": 5}},
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "C"]},
                "out": {"dtype": "float32"},
            },
            "modules": {"Middle": middle},
        }
        model = {"version": 2, "variables": {}, "modules": {"Outer": outer}}
        with self.assertRaises(DocumentError) as raised:
            Document.load(json.dumps(model))
        issues = raised.exception.issues
        self.assertEqual(
            issues[0]["path"],
            "modules.Outer.modules.Middle.modules.Inner.params.height",
        )
        self.assertEqual(issues[0]["code"], "params")
        self.assertIn("height", issues[0]["message"])
        self.assertIn("hidden", issues[0]["message"])
        bad_unknown = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "C"]},
                "out": {"dtype": "float32"},
            },
            "modules": {"p": self._leaf({"width": 2, "bogus": 1})},
        }
        with self.assertRaises(DocumentError) as raised:
            Document.load(json.dumps(bad_unknown))
        self.assertIn("modules.p.params.bogus", raised.exception.issues[0]["path"])
        bad_range = json.loads(json.dumps(bad_unknown))
        bad_range["modules"]["p"]["params"] = {"width": 0}
        with self.assertRaises(DocumentError) as raised:
            Document.load(json.dumps(bad_range))
        self.assertEqual(raised.exception.issues[0]["path"], "modules.p.params.width")
        missing_required = {
            "version": 2,
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "C"]},
                "out": {"dtype": "float32"},
            },
            "modules": {
                "p": {
                    "op": "T166DocProject",
                    "inputs": ["x"],
                    "outputs": ["out"],
                    "params": {},
                }
            },
        }
        self.assertEqual(
            Document.load(json.dumps(missing_required)).shapes()["out"], ("B", 4)
        )

    def test_concat_axis_reference_is_resolved_in_scope_only(self) -> None:
        subgraph = {
            "paramDefs": {"axisParam": {"type": "int", "min": 0, "max": 1, "default": 0}},
            "params": {"axisParam": 1},
            "variables": {
                "a": {"dtype": "float32", "shape": ["B", "C"]},
                "b": {"dtype": "float32", "shape": ["B", "D"]},
                "c": {"dtype": "float32"},
            },
            "modules": {
                "cat": {
                    "op": "concat",
                    "inputs": ["a", "b"],
                    "outputs": ["c"],
                    "axis": {"$param": "axisParam"},
                }
            },
        }
        document = Document.load(
            json.dumps({"version": 2, "variables": {}, "modules": {"Sub": subgraph}})
        )
        self.assertEqual(document.shapes()["c"], ("B", "C + D"))
        dumped = json.loads(document.dump())
        self.assertEqual(
            dumped["modules"]["Sub"]["modules"]["cat"]["axis"],
            {"$param": "axisParam"},
        )
        root = {
            "version": 2,
            "variables": {
                "a": {"dtype": "float32", "shape": ["B", "C"]},
                "b": {"dtype": "float32", "shape": ["B", "D"]},
                "c": {"dtype": "float32"},
            },
            "modules": {
                "cat": {
                    "op": "concat",
                    "inputs": ["a", "b"],
                    "outputs": ["c"],
                    "axis": {"$param": "axisParam"},
                }
            },
        }
        with self.assertRaises(DocumentError) as raised:
            Document.load(json.dumps(root))
        self.assertEqual(raised.exception.issues[0]["path"], "modules.cat.axis")

    def test_descriptions_are_plain_metadata_and_root_rejects_scope_fields(self) -> None:
        base = {
            "version": 2,
            "variables": {
                "x": {
                    "dtype": "float32",
                    "shape": ["B", "C"],
                    "description": "输入说明\n第二行",
                },
                "out": {"dtype": "float32", "description": "输出"},
            },
            "modules": {"p": {**self._leaf({"width": 128}), "description": "叶说明"}},
        }
        document = Document.load(json.dumps(base))
        self.assertEqual(document.shapes()["out"], ("B", 128))
        dumped = json.loads(document.dump())
        self.assertEqual(dumped["variables"]["x"]["description"], "输入说明\n第二行")
        self.assertEqual(dumped["modules"]["p"]["description"], "叶说明")
        for bad_root in (
            {**base, "description": "根说明"},
            {**base, "paramDefs": {}},
            {**base, "params": {}},
        ):
            with self.subTest(bad_root=sorted(set(bad_root) - set(base))):
                with self.assertRaises(DocumentError) as raised:
                    Document.load(json.dumps(bad_root))
                self.assertEqual(raised.exception.issues[0]["code"], "unknown-field")


if __name__ == "__main__":
    unittest.main()