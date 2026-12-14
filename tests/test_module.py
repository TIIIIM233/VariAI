"""Tests for the module base class, its registry, and field-based JSON."""

import unittest
from collections.abc import Mapping
from dataclasses import dataclass

from vari_ai.errors import ShapeError, TypeMismatch, UnknownField, UnknownOp, WireError
from vari_ai.module import Add, Concat, Div, Module, Mul, Split, Sub, registered
from vari_ai.variable import Variable


def v(name, shape=()):
    return Variable(name, "float32", shape)


class ModuleBaseTests(unittest.TestCase):
    def test_base_is_abstract(self):
        with self.assertRaises(TypeError):
            Module((v("x"),), (v("y"),))

    def test_class_definition_registers(self):
        class RowSum(Module):
            def infer(self):
                self.set_output(0, ())

        self.assertIs(registered()["RowSum"], RowSum)
        self.assertIsInstance(registered(), Mapping)

    def test_custom_name_registers_and_collision_is_refused(self):
        class Named(Module):
            name = "named-op"

            def infer(self):
                self.set_output(0, ())

        self.assertIs(registered()["named-op"], Named)
        with self.assertRaises(WireError):

            class Impostor(Module):
                name = "named-op"

                def infer(self):
                    self.set_output(0, ())

    def test_subclass_without_infer_stays_unregistered_and_abstract(self):
        class NoInfer(Module):
            pass

        self.assertNotIn("NoInfer", registered())
        with self.assertRaises(TypeError):
            NoInfer((v("x"),), (v("y"),))

    def test_inherited_concrete_infer_registers_and_round_trips(self):
        class BinaryBase(Module):
            def infer(self):
                self.set_output(0, ())

        class Inherits(BinaryBase):
            pass

        self.assertIs(registered()["Inherits"], Inherits)
        x, output = v("x"), v("out")
        node = Inherits((x,), (output,))
        self.assertEqual(
            node.to_dict(),
            {"op": "Inherits", "inputs": ["x"], "outputs": ["out"]},
        )
        rebuilt = Module.from_dict(node.to_dict(), {"x": x, "out": output})
        self.assertIsInstance(rebuilt, Inherits)
        self.assertIs(rebuilt.inputs[0], x)

    def test_ports_are_structural_only(self):
        class Triple(Module):
            def infer(self):
                self.set_output(0, ())

        x, y, z, output = (v(n) for n in ("x", "y", "z", "out"))
        Triple((x, y, z), (output,))
        with self.assertRaises(WireError):
            Triple((x,), (output, output))  # 输出重复
        with self.assertRaises(WireError):
            Triple((x,), (x,))  # 输出就是输入

    def test_ports_must_be_variables_in_a_tuple(self):
        class Two(Module):
            def infer(self):
                pass

        x, output = v("x"), v("out")
        with self.assertRaises(TypeError):
            Two([x], (output,))
        with self.assertRaises(TypeError):
            Two(("x",), (output,))
        with self.assertRaises(TypeError):
            Two((x,), (output, "y"))

    def test_fields_are_the_schema(self):
        @dataclass
        class Conv(Module):
            kernel: int = 3

            def infer(self):
                self.set_output(0, ())

        x, w, y = (v(n) for n in ("x", "w", "y"))
        node = Conv((x, w), (y,), 5)
        self.assertEqual(
            node.to_dict(),
            {"op": "Conv", "inputs": ["x", "w"], "outputs": ["y"], "kernel": 5},
        )
        rebuilt = Conv.from_dict(node.to_dict(), {"x": x, "w": w, "y": y})
        self.assertEqual(
            (rebuilt.inputs, rebuilt.outputs, rebuilt.kernel),
            (node.inputs, node.outputs, 5),
        )
        with self.assertRaises(UnknownField):
            Conv.from_dict({"op": "Conv", "inputs": [], "outputs": [], "bogus": 1}, {})


@dataclass
class Weighted(Module):
    """A module whose required field alpha and defaulted field beta form the schema."""

    alpha: float
    beta: int = 2

    def infer(self):
        self.set_output(0, ())


class StrictInit(Module):
    """A module whose constructor signature is not the dataclass signature."""

    def __init__(self, left, output):
        super().__init__((left,), (output,))

    def infer(self):
        self.set_output(0, ())


class ModuleSchemaContractTests(unittest.TestCase):
    def test_to_dict_emits_every_config_field(self):
        node = Weighted((v("x"),), (v("out"),), 0.5)
        self.assertEqual(
            node.to_dict(),
            {
                "op": "Weighted",
                "inputs": ["x"],
                "outputs": ["out"],
                "alpha": 0.5,
                "beta": 2,
            },
        )

    def test_from_dict_fills_defaults_but_requires_required_fields(self):
        x, output = v("x"), v("out")
        body = {"op": "Weighted", "inputs": ["x"], "outputs": ["out"], "alpha": 0.5}
        rebuilt = Weighted.from_dict(body, {"x": x, "out": output})
        self.assertIs(rebuilt.inputs[0], x)
        self.assertEqual((rebuilt.alpha, rebuilt.beta), (0.5, 2))
        with self.assertRaises(UnknownField):
            Weighted.from_dict({"op": "Weighted", "inputs": [], "outputs": []}, {})
        with self.assertRaises(UnknownField):
            Weighted.from_dict({**body, "gamma": 1}, {"x": x, "out": output})

    def test_from_dict_bypasses_custom_init_and_rebuilds_fields(self):
        x, output = v("x"), v("out")
        rebuilt = StrictInit.from_dict(
            {"op": "StrictInit", "inputs": ["x"], "outputs": ["out"]},
            {"x": x, "out": output},
        )
        self.assertIs(rebuilt.outputs[0], output)
        self.assertEqual(rebuilt.expression, "out = StrictInit(x)")

    def test_from_dict_rejects_unknown_ops_unknown_fields_and_ghost_variables(self):
        with self.assertRaises(UnknownOp):
            Module.from_dict({"op": "nope", "inputs": [], "outputs": []}, {})
        with self.assertRaises(UnknownField):
            Module.from_dict({"inputs": [], "outputs": []}, {})
        with self.assertRaises(WireError):
            Weighted.from_dict(
                {"op": "Weighted", "inputs": ["ghost"], "outputs": [], "alpha": 1.0},
                {},
            )

    def test_set_output_writes_the_port_shape(self):
        class Maker(Module):
            def infer(self):
                self.set_output(0, (2, 3))

        output = v("out")
        Maker((), (output,)).infer()
        self.assertEqual(output.shape, (2, 3))

    def test_schema_is_dataclass_fields_only(self):
        class Odd(Module):
            stray = "not a field"

            def infer(self):
                pass

        x, output = v("x"), v("out")
        node = Odd((x,), (output,))
        self.assertEqual(
            node.to_dict(), {"op": "Odd", "inputs": ["x"], "outputs": ["out"]}
        )
        with self.assertRaises(UnknownField):
            Odd.from_dict(
                {"op": "Odd", "inputs": [], "outputs": [], "stray": "x"}, {}
            )


class ArithmeticTests(unittest.TestCase):
    def test_infers_broadcast_shape(self):
        x = Variable("x", "float32", ("B", 1))
        a = Variable("a", "float32", (3,))
        y = Variable("y", "float32")
        node = Add(x, a, y)
        node.infer()
        self.assertEqual(y.shape, ("B", 3))
        self.assertEqual(node.expression, "y = x + a")
        self.assertEqual(node.to_dict()["op"], "add")

    def test_pinned_output_records_conflict(self):
        x = Variable("x", "float32", (2, 3))
        y = Variable("y", "float32", (2, 1))
        r = Variable("r", "float32", (), pinned=True)
        Add(x, y, r).infer()
        self.assertEqual(r.conflict(), ((2, 3), ()))

    def test_dtypes_must_match_for_elementwise(self):
        with self.assertRaises(WireError):
            Div(
                Variable("a", "float32"),
                Variable("b", "int32"),
                Variable("c", "float32"),
            )

    def test_each_operator_exposes_its_name_symbol_and_expression(self):
        for cls, op, symbol in (
            (Add, "add", "+"),
            (Sub, "sub", "-"),
            (Mul, "mul", "*"),
            (Div, "div", "/"),
        ):
            with self.subTest(op=op):
                x, y, out = (v(name) for name in ("x", "y", "out"))
                node = cls(x, y, out)
                self.assertEqual(node.name, op)
                self.assertEqual(node.symbol, symbol)
                self.assertEqual(node.expression, f"out = x {symbol} y")
                self.assertEqual(node.to_dict()["op"], op)
                self.assertIs(registered()[op], cls)

    def test_infers_a_symbolic_broadcast_constraint(self):
        x, a, out = v("x", ("B",)), v("a", ("M",)), v("out")
        Add(x, a, out).infer()
        self.assertEqual(out.shape, ("broadcast(B, M)",))

    def test_registry_has_no_private_helper_ops(self):
        self.assertNotIn("_Elementwise", registered())
        private_keys = [key for key in registered() if key.startswith("_")]
        self.assertEqual(private_keys, [])

    def test_from_dict_restores_and_revalidates(self):
        x, y, out = (v(name) for name in ("x", "y", "out"))
        rebuilt = Module.from_dict(
            {"op": "add", "inputs": ["x", "y"], "outputs": ["out"]},
            {"x": x, "y": y, "out": out},
        )
        self.assertIsInstance(rebuilt, Add)
        self.assertEqual(rebuilt.expression, "out = x + y")
        with self.assertRaises(WireError):
            Add.from_dict(
                {"op": "add", "inputs": ["x"], "outputs": ["out"]},
                {"x": x, "out": out},
            )


class AxisModuleTests(unittest.TestCase):
    def test_concat_adds_lengths_and_keeps_json(self):
        x = Variable("x", "float32", ("B", "N"))
        y = Variable("y", "float32", ("B", "M"))
        z = Variable("z", "float32")
        node = Concat((x, y), z, axis=1)
        node.infer()
        self.assertEqual(z.shape, ("B", "M + N"))
        self.assertEqual(node.to_dict()["axis"], 1)
        self.assertEqual(node.to_dict()["op"], "concat")

    def test_split_divides_evenly(self):
        s = Variable("s", "float32", (2, 6))
        a, b, c = (Variable(n, "float32") for n in "abc")
        node = Split(s, (a, b, c), axis=1)
        node.infer()
        self.assertEqual([v.shape for v in (a, b, c)], [(2, 2)] * 3)

    def test_split_rejects_odd_and_mismatched_axis(self):
        s = Variable("s", "float32", (2, 7))
        a, b = (Variable(n, "float32") for n in "ab")
        with self.assertRaises(ShapeError):
            Split(s, (a, b), axis=1).infer()
        with self.assertRaises(ShapeError):
            Concat((Variable("p", "float32", (2, 3)),), Variable("q", "float32"), axis=1).infer()

    def test_axis_must_be_an_integer(self):
        s = Variable("s", "float32", (2, 6))
        a, b = (Variable(n, "float32") for n in "ab")
        with self.assertRaises(TypeMismatch):
            Split(s, (a, b), axis="x")

    def test_expression_renders_the_axis_when_set(self):
        x = Variable("x", "float32", ("B", "N"))
        scaled = Variable("scaled", "float32", ("B", "N"))
        y = Variable("y", "float32")
        self.assertEqual(
            Concat((x, scaled), y, axis=1).expression,
            "y = concat(x, scaled, axis=1)",
        )
        self.assertEqual(
            Concat((x, scaled), y).expression,
            "y = concat(x, scaled)",
        )
        s = Variable("s", "float32", ("B", 4))
        a, b = Variable("a", "float32"), Variable("b", "float32")
        self.assertEqual(
            Split(s, (a, b), axis=-1).expression,
            "a, b = split(s, axis=-1)",
        )
        self.assertEqual(
            Split(s, (a, b)).expression,
            "a, b = split(s)",
        )

    def test_axis_round_trips_through_json(self):
        x = Variable("x", "float32", ("B", "N"))
        y = Variable("y", "float32", ("B", "M"))
        z = Variable("z", "float32")
        node = Concat((x, y), z, axis=-1)
        body = node.to_dict()
        self.assertEqual(body["axis"], -1)
        rebuilt = Concat.from_dict(body, {"x": x, "y": y, "z": z})
        self.assertIs(rebuilt.outputs[0], z)
        self.assertEqual(rebuilt.axis, -1)
        rebuilt.infer()
        self.assertEqual(z.shape, ("B", "M + N"))

        s = Variable("s", "float32", (2, 6))
        a, b = Variable("a", "float32"), Variable("b", "float32")
        split = Split(s, (a, b), axis=-1)
        restored = Split.from_dict(split.to_dict(), {"s": s, "a": a, "b": b})
        self.assertIs(restored.inputs[0], s)
        self.assertEqual(restored.axis, -1)
        restored.infer()
        self.assertEqual((a.shape, b.shape), ((2, 3), (2, 3)))


class AxisShapeGuardTests(unittest.TestCase):
    """C1: axis misuse on unknown or out-of-range shapes is a ShapeError."""

    def test_unknown_shape_never_leaks_value_or_index_errors(self):
        builders = {
            "concat with axis": lambda: Concat(
                (v("x"), v("y")), v("z"), axis=1
            ).infer(),
            "concat without axis": lambda: Concat(
                (v("x"), v("y")), v("z")
            ).infer(),
            "split without axis": lambda: Split(
                v("s"), (v("a"), v("b"))
            ).infer(),
        }
        for label, build in builders.items():
            with self.subTest(label=label):
                with self.assertRaises(ShapeError):
                    build()

    def test_out_of_range_axis_is_a_shape_error(self):
        x = Variable("x", "float32", (2, 3))
        y = Variable("y", "float32", (2, 3))
        z = Variable("z", "float32")
        with self.assertRaises(ShapeError):
            Concat((x, y), z, axis=5).infer()
        with self.assertRaises(ShapeError):
            Concat((x, y), z, axis=-3).infer()
        s = Variable("s", "float32", (2, 6))
        a, b = Variable("a", "float32"), Variable("b", "float32")
        with self.assertRaises(ShapeError):
            Split(s, (a, b), axis=4).infer()


class ReservedConfigFieldTests(unittest.TestCase):
    """M3: config fields may not shadow the wire keys or the port fields."""

    def test_op_field_is_refused(self):
        @dataclass
        class BadOp(Module):
            op: str = "x"

            def infer(self):
                self.set_output(0, ())

        with self.assertRaises(WireError):
            BadOp((), ())

    def test_port_field_is_refused(self):
        @dataclass
        class BadPorts(Module):
            inputs: str = "x"
            outputs: tuple = ()

            def infer(self):
                self.set_output(0, ())

        with self.assertRaises(WireError):
            BadPorts()


if __name__ == "__main__":
    unittest.main()
