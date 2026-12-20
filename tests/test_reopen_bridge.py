"""Mock/static tests for the native-only reopen desktop bridge action.

No socket, no real server, no model file: bridge.py is loaded by path and its
handler is driven with unittest.mock. The reopen action must be native-only,
path-less, exact-body, and dispatch the fixed string "reopen".
"""
import importlib.util
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

BRIDGE_PATH = Path(__file__).resolve().parent.parent / "desktop" / "bridge.py"


def load_bridge():
    spec = importlib.util.spec_from_file_location("vai_bridge_under_test", BRIDGE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FakeOrigHandler:
    def do_GET(self):
        pass

    def do_POST(self):
        pass


def attach(bridge, native, dispatch):
    server = SimpleNamespace(
        RequestHandlerClass=FakeOrigHandler,
        _variai_desktop_dispatch=None,
        state=SimpleNamespace(path="current-model.json"),
    )
    bridge.attach_desktop(server, dispatch, native=native)
    return server


def make_handler(server, body, allowed):
    h = server.RequestHandlerClass.__new__(server.RequestHandlerClass)
    h.server = server
    h.headers = {"X-VariAI-Request": "1"}
    h._reject_forbidden = mock.Mock(return_value=False)
    h._is_json_request = mock.Mock(return_value=True)
    h._request_target = mock.Mock(return_value=bridge_path(allowed))
    h._read_body = mock.Mock(return_value=body)
    h._drain_small_body = mock.Mock()
    h._respond_failure = mock.Mock()
    h._respond_json = mock.Mock()
    return h


def bridge_path(allowed):
    return "/api/desktop/action"


class ReopenBridgeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bridge = load_bridge()
        cls.src = BRIDGE_PATH.read_text(encoding="utf-8")

    def test_reopen_is_native_only_whitelist(self):
        b = self.bridge
        self.assertNotIn("reopen", b._DESKTOP_ACTIONS)
        web = b._desktop_actions(False)
        self.assertEqual(web, b._DESKTOP_ACTIONS)
        self.assertNotIn("reopen", web)
        self.assertNotIn("ai-live", web)
        native = b._desktop_actions(True)
        self.assertIn("reopen", native)
        self.assertIn("ai-live", native)
        for action in b._DESKTOP_ACTIONS:
            self.assertIn(action, native)

    def test_native_menu_fragment_is_native_only_and_event_hooked(self):
        b = self.bridge
        # The always-injected base menu must not carry reopen.
        self.assertNotIn("reopen", b._HTML)
        self.assertIn("data-reopen-request", b._REOPEN_HTML)
        self.assertIn("vai:reopen-request", b._REOPEN_JS)
        # Native homepage injection appends the reopen fragment; serve page does not.
        self.assertIn("_REOPEN_HTML", self.src)
        self.assertIn("_REOPEN_JS", self.src)
        self.assertIn(
            "fragment = fragment + _AI_LIVE_CSS + _AI_LIVE_HTML + _AI_LIVE_JS + _REOPEN_HTML + _REOPEN_JS",
            self.src,
        )

    def test_native_reopen_action_dispatches_fixed_string(self):
        b = self.bridge
        dispatch = mock.Mock()
        server = attach(b, True, dispatch)
        body = json.dumps({"action": "reopen"}).encode("utf-8")
        h = make_handler(server, body, True)
        h._handle_desktop_action()
        dispatch.assert_called_once_with("reopen")
        h._respond_json.assert_called_once()
        h._respond_failure.assert_not_called()

    def test_non_native_reopen_is_rejected_and_not_dispatched(self):
        b = self.bridge
        dispatch = mock.Mock()
        server = attach(b, False, dispatch)
        body = json.dumps({"action": "reopen"}).encode("utf-8")
        h = make_handler(server, body, False)
        h._handle_desktop_action()
        dispatch.assert_not_called()
        h._respond_failure.assert_called()
        args = h._respond_failure.call_args.args
        # status 400 and a non-empty message; no dispatch happened.
        self.assertEqual(args[0], 400)

    def test_reopen_rejects_path_or_extra_fields(self):
        b = self.bridge
        dispatch = mock.Mock()
        server = attach(b, True, dispatch)
        for bad in (
            json.dumps({"action": "reopen", "path": "C:/evil.json"}).encode("utf-8"),
            json.dumps({"action": "reopen", "file": "x"}).encode("utf-8"),
        ):
            h = make_handler(server, bad, True)
            h._respond_failure.reset_mock()
            dispatch.reset_mock()
            h._handle_desktop_action()
            dispatch.assert_not_called()
            h._respond_failure.assert_called()


if __name__ == "__main__":
    unittest.main()
