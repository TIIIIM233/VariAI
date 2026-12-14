import unittest

from vari_ai.errors import ShapeConflict, TypeMismatch, UnknownField, VariError


class ErrorTests(unittest.TestCase):
    def test_codes_and_types(self):
        self.assertEqual(ShapeConflict("x").code, "shape-conflict")
        self.assertEqual(UnknownField("k").code, "unknown-field")
        self.assertEqual(TypeMismatch("kernel 必须是整数").code, "type")
        self.assertIsInstance(ShapeConflict("x"), ValueError)
        self.assertIsInstance(ShapeConflict("x"), VariError)
