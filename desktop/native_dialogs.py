"""Protocol helpers for dialogs owned by the native HostForm."""

from __future__ import annotations

import sys

NATIVE_DIALOG_KINDS = frozenset({
    "saveNew", "saveDemo", "info", "error", "manual", "importCopy",
})


class NativeDialogServices:
    """Non-UI startup facade used when the HostForm owns every dialog."""

    use_native_dialogs = True

    @staticmethod
    def _fallback_box(title, text):
        """Use the frozen launcher box without importing GUI toolkits."""
        try:
            from desktop.launcher import _gui_error_box
            _gui_error_box(text, title=title)
        except Exception:
            # stderr is the reliable fallback when the optional box is unavailable.
            pass

    def ask_open_model(self):
        return None

    def show_error(self, title, message):
        title = str(title)
        text = title + "：" + str(message)
        print(text, file=sys.stderr)
        self._fallback_box(title, text)
        return False

    def show_info(self, title, message):
        print(str(title) + "：" + str(message), file=sys.stderr)
        return False


def make_native_dialog_request(generation, dialog_id, kind, title, message,
                               *, default_name=None, initial_dir=None,
                               copy_text=None):
    if type(generation) is not int or generation < 0:
        raise ValueError("generation must be a non-negative integer")
    if type(dialog_id) is not int or dialog_id <= 0:
        raise ValueError("dialog_id must be a positive integer")
    if kind not in NATIVE_DIALOG_KINDS:
        raise ValueError("unknown native dialog kind")
    if not isinstance(title, str) or not isinstance(message, str):
        raise ValueError("title and message must be strings")
    request = {
        "event": "nativeDialog",
        "generation": generation,
        "dialogId": dialog_id,
        "kind": kind,
        "title": title,
        "message": message,
    }
    optional = (("defaultName", default_name), ("initialDir", initial_dir),
                ("copyText", copy_text))
    for key, value in optional:
        if value is not None:
            if not isinstance(value, str):
                raise ValueError(key + " must be a string")
            request[key] = value
    return request


def parse_native_dialog_result(message, generation, dialog_id, *, require_file=True):
    """Return a selected file or empty acknowledgement for a matching success."""
    if not isinstance(message, dict) or message.get("event") != "nativeDialogResult":
        return None
    if (type(message.get("generation")) is not int
            or type(message.get("dialogId")) is not int
            or message.get("generation") != generation
            or message.get("dialogId") != dialog_id
            or type(message.get("ok")) is not bool
            or not message.get("ok")
            or ("file" in message and not isinstance(message.get("file"), str))):
        return None
    value = message.get("file", "")
    if require_file and (not isinstance(value, str) or not value):
        return None
    return value if isinstance(value, str) else ""
