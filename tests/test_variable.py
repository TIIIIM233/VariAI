import unittest

from vari_ai.variable import Variable
from vari_ai.errors import ShapeConflict, ShapeError, UnknownField


class VariableTests(unittest.TestCase):
    def test_identity_not_equality(self):
        one = Variable("x", "float32")
        twin = Variable("x", "float32")
        self.assertIsNot(one, twin)
        self.assertNotEqual(one, twin)
        self.assertEqual(len({one, twin}), 2)

    def test_pinned_shape_is_recorded_as_declaration(self):
        v = Variable("y", "float32", ("B", 3), pinned=True)
        self.assertTrue(v.pinned)
        self.assertEqual(v.declared, ("B", 3))
        self.assertFalse(Variable("z", "float32").pinned)

    def test_conflicting_shape_is_reported_not_raised(self):
        v = Variable("y", "float32", ("B", 3), pinned=True)
        v.set_shape(("B", 4))
        self.assertEqual(v.conflict(), (("B", 4), ("B", 3)))
        v.set_shape(("B", 3))
        self.assertIsNone(v.conflict())

    def test_axis_and_json(self):
        v = Variable("x", "float32", (2, 3, 4))
        self.assertEqual((v.normalize_axis(None), v.normalize_axis(-1)), (0, 2))
        with self.assertRaises(ValueError):
            v.normalize_axis(3)
        self.assertEqual(Variable("a", "float32").to_dict(), {"dtype": "float32"})
        self.assertTrue(Variable.from_dict({"name": "x", "dtype": "float32", "shape": ["B", 3]}).pinned)


class VariableContractTests(unittest.TestCase):
    def test_resolve_shape_substitutes_without_specialising(self):
        v = Variable("x", "float32", ("B", "2 * N"))
        self.assertEqual(v.resolve_shape({"N": 3}), ("B", 6))
        self.assertEqual(v.shape, ("B", "2 * N"))

    def test_set_shape_updates_in_place_and_normalises(self):
        v = Variable("x", "float32")
        reader = v
        v.set_shape(("N + N",))
        self.assertIs(reader, v)
        self.assertEqual(v.shape, ("2 * N",))

    def test_rejects_bad_names_types_and_shapes(self):
        for name, dtype in [("", "float32"), ("x", ""), ("bad name", "float32"),
                            ("x", "float 32"), (1, "float32")]:
            with self.subTest(name=name, dtype=dtype), self.assertRaises(ShapeError):
                Variable(name, dtype)
        for shape in [(-1,), (2.5,), ("bad name",)]:
            with self.subTest(shape=shape), self.assertRaises((ShapeError, TypeError)):
                Variable("x", "float32", shape)

    def test_normalize_axis_rejects_non_integers(self):
        v = Variable("x", "float32", (2, 3, 4))
        for bad in (1.0, "1", True):
            with self.subTest(axis=bad), self.assertRaises(TypeError):
                v.normalize_axis(bad)
        self.assertEqual(v.normalize_axis(-3), 0)
        with self.assertRaises(ValueError):
            v.normalize_axis(-4)

    def test_json_omits_name_and_keeps_pinned_scalar(self):
        v = Variable("x", "float32", ("B", 3), pinned=True)
        body = v.to_dict()
        self.assertEqual(body, {"dtype": "float32", "shape": ["B", 3]})
        self.assertNotIn("name", body)
        restored = Variable.from_dict({**body, "name": "x"})
        self.assertEqual((restored.dtype, restored.shape, restored.declared),
                         ("float32", ("B", 3), ("B", 3)))
        scalar = Variable("s", "float32", (), pinned=True)
        self.assertEqual(scalar.to_dict(), {"dtype": "float32", "shape": []})
        self.assertTrue(Variable.from_dict(
            {"name": "s", "dtype": "float32", "shape": []}).pinned)

    def test_conflict_state_round_trip_keeps_declaration(self):
        v = Variable("y", "float32", ("B", 3), pinned=True)
        v.set_shape(("B", 4))
        self.assertEqual(v.conflict(), (("B", 4), ("B", 3)))
        body = v.to_dict()
        self.assertEqual(body, {"dtype": "float32", "shape": ["B", 3]})
        restored = Variable.from_dict({**body, "name": "y"})
        self.assertEqual((restored.shape, restored.declared),
                         (("B", 3), ("B", 3)))
        self.assertEqual(restored.to_dict(), body)

    def test_from_dict_requires_name_and_dtype_and_rejects_unknown_fields(self):
        with self.assertRaises(ShapeError):
            Variable.from_dict({"dtype": "float32"})
        with self.assertRaises(ShapeError):
            Variable.from_dict({"name": "x"})
        with self.assertRaises(UnknownField):
            Variable.from_dict({"name": "x", "dtype": "float32", "bogus": 1})
        with self.assertRaises(TypeError):
            Variable.from_dict({"name": "x", "dtype": "float32", "shape": 3})


if __name__ == "__main__":
    unittest.main()
