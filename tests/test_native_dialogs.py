from __future__ import annotations

import io
import unittest
from contextlib import redirect_stderr
from unittest import mock

from desktop.native_dialogs import (
    NATIVE_DIALOG_KINDS,
    NativeDialogServices,
    make_native_dialog_request,
    parse_native_dialog_result,
)


class NativeDialogProtocolTests(unittest.TestCase):
    def test_error_fallback_is_readable_on_stderr_and_uses_frozen_box(self):
        services = NativeDialogServices()
        stream = io.StringIO()
        with mock.patch("desktop.launcher._gui_error_box", return_value=False) as box, redirect_stderr(stream):
            services.show_error("启动失败", "窗口宿主不存在")
        self.assertIn("启动失败：窗口宿主不存在", stream.getvalue())
        box.assert_called_once_with("启动失败：窗口宿主不存在", title="启动失败")

    def test_request_contains_only_server_owned_fields_and_optional_values(self):
        request = make_native_dialog_request(
            generation=0,
            dialog_id=1,
            kind="saveNew",
            title="新模型",
            message="选择路径",
            default_name="新模型.json",
            initial_dir="C:/tmp",
        )
        self.assertEqual(request, {
            "event": "nativeDialog",
            "generation": 0,
            "dialogId": 1,
            "kind": "saveNew",
            "title": "新模型",
            "message": "选择路径",
            "defaultName": "新模型.json",
            "initialDir": "C:/tmp",
        })
        self.assertEqual(set(NATIVE_DIALOG_KINDS), {
            "saveNew", "saveDemo", "info", "error", "manual", "importCopy",
        })

    def test_result_requires_matching_strict_types_and_reports_success(self):
        self.assertEqual(parse_native_dialog_result(
            {"event": "nativeDialogResult", "generation": 0, "dialogId": 1,
             "ok": True, "file": "C:/x.json"}, 0, 1, require_file=True), "C:/x.json")
        for message in (
            {"event": "nativeDialogResult", "generation": 0, "dialogId": 1,
             "ok": False, "file": ""},
            {"event": "nativeDialogResult", "generation": 0, "dialogId": 1,
             "ok": True, "file": ""},
            {"event": "nativeDialogResult", "generation": 0, "dialogId": 1,
             "ok": True, "file": 7},
            {"event": "nativeDialogResult", "generation": True, "dialogId": 1,
             "ok": True, "file": "x"},
            {"event": "nativeDialogResult", "generation": 0, "dialogId": 1,
             "ok": 1, "file": "x"},
        ):
            self.assertIsNone(parse_native_dialog_result(message, 0, 1, require_file=True))

    def test_non_file_dialog_result_accepts_missing_or_empty_file(self):
        for message in (
            {"event": "nativeDialogResult", "generation": 0, "dialogId": 1, "ok": True},
            {"event": "nativeDialogResult", "generation": 0, "dialogId": 1, "ok": True, "file": ""},
        ):
            self.assertEqual(parse_native_dialog_result(message, 0, 1, require_file=False), "")

    def test_request_rejects_invalid_kind_and_identifiers(self):
        with self.assertRaises(ValueError):
            make_native_dialog_request(0, 0, "info", "t", "m")
        with self.assertRaises(ValueError):
            make_native_dialog_request(True, 1, "info", "t", "m")
        with self.assertRaises(ValueError):
            make_native_dialog_request(0, 1, "unknown", "t", "m")


if __name__ == "__main__":
    unittest.main()
