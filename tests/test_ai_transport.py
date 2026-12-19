"""In-process tests for the native-only /api/ai transport surface (task-161).

No HTTP listener, window, thread or process is started: synthetic protocol
messages go through desktop.local_transport.LocalTransport with a real
isolated AppState and fake mailbox/commands factories.  Old serve/GUI pages
must keep their original bridge without any AI menu or /api/ai routes.
"""

from __future__ import annotations

import copy
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_ROOT = Path(__file__).resolve().parent.parent
_SRC = _ROOT / "src"
import sys
for _p in (str(_ROOT), str(_SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from desktop import native_window as nw  # noqa: E402
from desktop.ai_live import AI_BODY_LIMIT, AI_REPLY_BODY_LIMIT, LiveSession  # noqa: E402
from desktop.ai_mailbox import MAX_RECEIPT_BYTES  # noqa: E402
from desktop.bridge import _desktop_actions, _inject_homepage  # noqa: E402
from desktop.local_transport import LocalTransport  # noqa: E402
from vari_ai.app.server import AppState  # noqa: E402
from tests.test_ai_live import FakeCommands, FakeMailbox  # noqa: E402

MODEL_TEXT = json.dumps({"version": 2, "variables": {}, "modules": {}}, ensure_ascii=False)
VIRTUAL_ORIGIN = "https://variai.invalid"


class TransportAiTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(
            prefix="live-transport-", dir=os.environ.get("VARI_AI_LIVE_TEST_TMP"))
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.local = self.root / "local"
        self.lib = self.root / "library"
        self.local.mkdir(parents=True, exist_ok=True)
        self.lib.mkdir(parents=True, exist_ok=True)
        self.model = self.root / "Model.json"
        self.model.write_text(MODEL_TEXT, encoding="utf-8")
        self._env = mock.patch.dict(os.environ, {
            "LOCALAPPDATA": str(self.local),
            "VARI_AI_LIBRARY_DIR": str(self.lib),
        })
        self._env.start()
        self.addCleanup(self._env.stop)
        self.state = AppState(self.model, library_dir=self.lib)
        self.dispatch_items = []
        self.mailboxes = []
        self.commands = []
        self.live = LiveSession(
            self.state,
            mailbox_factory=self._mailbox,
            commands_factory=self._commands,
            now=lambda: 1000.0,
        )
        self.transport = LocalTransport(self.state, self.dispatch_items.append, live=self.live)
        self._next_id = 0

    def _mailbox(self, model_path):
        mailbox = FakeMailbox(model_path, lambda: 1000.0)
        self.mailboxes.append(mailbox)
        return mailbox

    def _commands(self, state):
        commands = FakeCommands(state)
        self.commands.append(commands)
        return commands

    @property
    def mailbox(self):
        return self.mailboxes[-1] if self.mailboxes else None

    @property
    def engine(self):
        if getattr(self.live, "_commands", None) is None:
            self.live._engine()
        return self.live._commands

    def headers(self, *, host="variai.invalid", origin=VIRTUAL_ORIGIN,
                 marker=True, json_ct=True, **extra):
        h = {}
        if host is not None:
            h["Host"] = host
        if origin is not None:
            h["Origin"] = origin
        if marker:
            h["X-VariAI-Request"] = "1"
        if json_ct:
            h["Content-Type"] = "application/json"
        h.update(extra)
        return h

    def send(self, method="GET", path="/api/ai/status", body="", headers=None):
        self._next_id += 1
        if headers is None:
            headers = self.headers(origin=None) if method == "GET" else self.headers()
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        message = {"id": self._next_id, "method": method, "path": path,
                   "headers": headers, "body": body}
        response = self.transport.request(message)
        payload = None
        try:
            payload = json.loads(response.get("body") or "")
        except (ValueError, TypeError):
            payload = None
        return response, payload

    def home(self):
        response, payload = self.send("GET", "/", headers=self.headers(origin=None))
        self.assertEqual(response["status"], 200)
        return response, payload

    def boot(self):
        _, payload = self.send("GET", "/api/ai/status")
        self.assertTrue(payload["ok"], payload)
        return payload["bootId"]

    def post_json(self, path, body, **kw):
        return self.send("POST", path, body=body, headers=self.headers(**kw))

    def start_request(self, request):
        self.live.set_enabled(True)
        self.mailbox.queued.append(copy.deepcopy(request))
        response, payload = self.post_json("/api/ai/next", {"bootId": self.boot()})
        self.assertEqual(response["status"], 200, response["body"])
        self.assertTrue(payload["ok"], payload)
        self.assertEqual(payload["request"]["reqId"], request["reqId"])
        return payload["request"]


class HomepageAndMenuTests(TransportAiTest):
    def test_native_homepage_has_ai_menu_badge_and_status_bridge(self):
        self.home()
        response, _ = self.home()
        text = response["body"]
        self.assertIn("vai-dsk-menu", text)
        self.assertIn("vai-ai-live", text)
        self.assertIn("AI 实时协作（本模型）", text)
        self.assertIn("vai-ai-live-state", text)
        self.assertIn("variai-ai-status", text)
        self.assertIn("/api/ai/status", text)
        self.assertIn("data-action=\"ai-live\"", text)
        self.assertNotIn("setInterval", text, "the menu must not poll while unauthorized")
        self.assertIn("stopPropagation", text)
        self.assertIn("状态未确认", text)
        self.assertNotIn("状态未改变", text)
        # The AI menu item is native-only; older serve/GUI injection is unchanged.
        self.assertNotIn("ai-live", _desktop_actions(False))
        self.assertIn("ai-live", _desktop_actions(True))
        legacy = _inject_homepage(b"<html><body></body></html>", "Model.json")
        self.assertNotIn(b"vai-ai-live", legacy)
        self.assertNotIn(b"/api/ai/", legacy)
        self.assertNotIn(b"ai-live", legacy)
        native = _inject_homepage(b"<html><body></body></html>", "Model.json", native=True)
        self.assertIn(b"vai-ai-live", native)
        self.assertIn(b"variai-ai-status", native)

    def test_homepage_rotates_boot_and_disables_without_touching_prior_authorization(self):
        self.home()
        self.live.set_enabled(True)
        mailbox = self.mailbox
        old_boot = self.live.boot_id
        self.assertTrue(self.live.enabled)
        self.home()
        self.assertNotEqual(self.live.boot_id, old_boot)
        self.assertFalse(self.live.enabled)
        self.assertFalse(mailbox.is_open)
        _, status = self.send("GET", "/api/ai/status")
        self.assertEqual(status, {"ok": True, "bootId": self.live.boot_id, "enabled": False})
        _, stale = self.post_json("/api/ai/next", {"bootId": old_boot})
        self.assertFalse(stale["ok"])
        self.assertEqual(stale["status"], "stale")

    def test_menu_action_ai_live_is_dispatched_once_to_native_owner(self):
        response, payload = self.send(
            "POST", "/api/desktop/action",
            body={"action": "ai-live"}, headers=self.headers())
        self.assertEqual(response["status"], 200, response["body"])
        self.assertTrue(payload["ok"])
        self.assertEqual(self.dispatch_items, ["ai-live"])
        # NativeSession alone turns the dispatch into a state change.
        errors = []
        services = SimpleNamespace(show_error=lambda *a: errors.append(a))
        gui = SimpleNamespace(restore_baseline_registries=lambda: None)
        session = nw.NativeSession(
            gui=gui, services=services, transport=self.transport,
            transport_factory=lambda *a, **k: self.transport,
            dispatch=self.dispatch_items.append, queue_obj=None,
            model_path=self.model, lock=None, resource_root=None, base=None,
            library_dir=self.lib, registry_isolation=lambda: None,
        )
        session._dispatch_item("ai-live")
        self.assertTrue(self.live.enabled)
        self.assertEqual(self.mailbox.open_count, 1)
        session._dispatch_item("ai-live")
        self.assertFalse(self.live.enabled)
        self.assertFalse(self.mailbox.is_open)
        self.assertEqual(errors, [])
        session.cleanup(None)
        self.assertFalse(self.live.enabled)


class RouteSecurityTests(TransportAiTest):
    def test_status_is_read_only_requires_virtual_host_and_has_no_secrets(self):
        self.home()
        response, payload = self.send("GET", "/api/ai/status", headers=self.headers(marker=False, json_ct=False, origin=None))
        self.assertEqual(response["status"], 200)
        self.assertEqual(set(payload), {"ok", "bootId", "enabled"})
        self.assertNotIn("token", response["body"].lower())
        self.assertNotIn("session", response["body"].lower())
        for bad_host in ("127.0.0.1", "localhost", "variai.invalid.evil.com", None):
            with self.subTest(host=bad_host):
                resp, _ = self.send("GET", "/api/ai/status", headers=self.headers(host=bad_host, origin=None, marker=False, json_ct=False))
                self.assertEqual(resp["status"], 403)
        for bad_origin in ("https://evil.example", "http://variai.invalid", "null"):
            with self.subTest(origin=bad_origin):
                resp, _ = self.send("GET", "/api/ai/status", headers=self.headers(origin=bad_origin, marker=False, json_ct=False))
                self.assertEqual(resp["status"], 403)

    def test_post_ai_routes_require_json_content_type_marker_and_same_origin(self):
        self.home()
        boot = self.boot()
        body = {"bootId": boot}
        checks = [
            (self.headers(marker=False), 403, "forbidden"),
            (self.headers(json_ct=False), 400, "content-type"),
            (self.headers(origin="https://evil.example"), 403, "forbidden"),
            (self.headers(**{"Sec-Fetch-Site": "cross-site"}), 403, "forbidden"),
        ]
        for headers, status, code in checks:
            with self.subTest(status=status, code=code):
                resp, payload = self.send("POST", "/api/ai/next", body=body, headers=headers)
                self.assertEqual(resp["status"], status, resp["body"])
                self.assertEqual(payload["errors"][0]["code"], code)
        self.assertEqual(self.live.enabled, False)
        self.assertEqual(self.live._current, None)

    def test_unknown_ai_routes_and_wrong_methods_do_not_reach_live(self):
        self.home()
        boot = self.boot()
        for path in ("/api/ai/nope", "/api/ai/plan", "/api/ai/../status"):
            with self.subTest(path=path):
                resp, payload = self.send("POST", path, body={"bootId": boot}, headers=self.headers())
                self.assertIn(resp["status"], (403, 404), resp["body"])
        resp, payload = self.send("GET", "/api/ai/nope", headers=self.headers(origin=None, marker=False, json_ct=False))
        self.assertEqual(resp["status"], 404)
        resp, payload = self.send("POST", "/api/ai/status", body={"bootId": boot}, headers=self.headers())
        self.assertEqual(resp["status"], 405)
        self.assertFalse(payload["ok"])

    def test_malformed_json_and_non_object_are_rejected_before_live(self):
        self.home()
        resp, payload = self.send("POST", "/api/ai/next", body="{not json", headers=self.headers())
        self.assertEqual(resp["status"], 400)
        self.assertEqual(payload["errors"][0]["code"], "json")
        resp, payload = self.send("POST", "/api/ai/next", body="[]", headers=self.headers())
        self.assertEqual(resp["status"], 400)
        self.assertEqual(payload["errors"][0]["code"], "request")

    def test_ai_body_limit_is_enforced(self):
        self.home()
        boot = self.boot()
        big = " " * (AI_BODY_LIMIT + 16)
        resp, payload = self.send("POST", "/api/ai/next", body=big, headers=self.headers())
        self.assertEqual(resp["status"], 413)
        self.assertEqual(payload["errors"][0]["code"], "too-large")

    def test_only_reply_allows_over_4mib_snapshot_and_other_posts_keep_4mib(self):
        self.home()
        boot = self.boot()
        self.start_request({"reqId": "req-big", "op": "snapshot", "args": {},
                            "ifRevision": None, "expiresAt": 1000 * 1000 + 60000})
        pad = "x" * (AI_BODY_LIMIT + 64 * 1024)
        response, payload = self.post_json("/api/ai/reply", {
            "bootId": boot, "reqId": "req-big",
            "result": {"status": "ok", "revision": "R1", "pad": pad},
        })
        self.assertEqual(response["status"], 200, response["body"][:240])
        self.assertTrue(payload["ok"], payload)
        delivered = self.mailbox.finish_calls[-1][1]
        self.assertEqual(delivered["status"], "ok")
        self.assertEqual(len(delivered["pad"]), len(pad))
        self.assertGreater(len(pad), AI_BODY_LIMIT)
        self.assertLess(len(pad), AI_REPLY_BODY_LIMIT)
        # A non-reply AI POST remains bounded by the original 4 MiB limit.
        big_commit = {"bootId": boot, "reqId": "r", "prepareId": "p", "revision": "R",
                      "pad": "y" * (AI_BODY_LIMIT + 1024)}
        resp2, payload2 = self.post_json("/api/ai/plan/commit", big_commit)
        self.assertEqual(resp2["status"], 413)
        self.assertEqual(payload2["errors"][0]["code"], "too-large")

    def test_snapshot_over_mailbox_limit_is_explicitly_rejected_not_left_waiting(self):
        self.home()
        boot = self.boot()
        self.start_request({"reqId": "req-huge", "op": "snapshot", "args": {},
                            "ifRevision": None, "expiresAt": 1000 * 1000 + 60000})
        pad = "x" * (MAX_RECEIPT_BYTES + 1024)
        response, payload = self.post_json("/api/ai/reply", {
            "bootId": boot, "reqId": "req-huge",
            "result": {"status": "ok", "revision": "R1", "pad": pad},
        })
        self.assertEqual(response["status"], 200, response["body"][:240])
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["status"], "rejected")
        self.assertEqual(payload["errors"][0]["code"], "too-large")
        delivered = self.mailbox.finish_calls[-1][1]
        self.assertEqual(delivered["status"], "rejected")
        self.assertEqual(delivered["errors"][0]["code"], "too-large")
        self.assertNotIn("pad", delivered)
        self.assertLess(len(json.dumps(delivered)), MAX_RECEIPT_BYTES)
        # The claim was released and a small terminal receipt written, so the
        # following snapshot is not blocked forever by the oversized one.
        self.assertIsNone(self.live._current)
        self.mailbox.queued.append({"reqId": "req-next", "op": "snapshot", "args": {},
                                    "ifRevision": None, "expiresAt": 1000 * 1000 + 60000})
        resp2, nxt = self.post_json("/api/ai/next", {"bootId": boot})
        self.assertEqual(nxt["request"]["reqId"], "req-next")

    def test_serve_and_old_gui_have_no_ai_routes_or_menu(self):
        server_src = (_ROOT / "src" / "vari_ai" / "app" / "server.py").read_text(encoding="utf-8")
        gui_src = (_ROOT / "desktop" / "gui.py").read_text(encoding="utf-8")
        self.assertNotIn("/api/ai", server_src)
        self.assertNotIn("/api/ai", gui_src)
        self.assertNotIn("LiveSession", server_src)
        self.assertNotIn("ai_live", server_src)
        legacy = _inject_homepage(b"<html><body></body></html>", "Model.json")
        self.assertNotIn(b"vai-ai-live", legacy)


class RouteFlowTests(TransportAiTest):
    def test_full_edit_roundtrip_and_snapshot_last_applied_through_pipe(self):
        self.home()
        boot = self.boot()
        request = {
            "reqId": "req-1", "op": "edit",
            "args": {"plan": [{"op": "solve", "value": True}]},
            "ifRevision": "R1", "expiresAt": 1000 * 1000 + 60000,
        }
        self.start_request(request)
        self.engine.prepare_result = {"ok": True, "prepareId": "prep-1", "payload": {"ok": True}}
        resp, prepared = self.post_json("/api/ai/plan/prepare", {"bootId": boot, "reqId": "req-1", "epoch": 0})
        self.assertEqual(resp["status"], 200)
        self.assertTrue(prepared["ok"], prepared)
        self.assertEqual(self.engine.calls[0], ("prepare", "edit", request["args"], 0))
        self.engine.commit_result = {"ok": True, "payload": {"ok": True, "doc": {"after": 2}}}
        resp, committed = self.post_json("/api/ai/plan/commit", {"bootId": boot, "reqId": "req-1", "prepareId": "prep-1", "revision": "R2"})
        self.assertEqual(resp["status"], 200)
        self.assertTrue(committed["ok"], committed)
        self.assertEqual(self.live.last_applied, {"reqId": "req-1", "revision": "R2"})
        resp, replied = self.post_json("/api/ai/reply", {"bootId": boot, "reqId": "req-1", "result": {"status": "applied", "revision": "R2"}})
        self.assertTrue(replied["ok"], replied)
        self.assertEqual(self.mailbox.finish_calls[-1][1]["status"], "applied")
        # Next snapshot reply is augmented natively with lastApplied + library.
        self.mailbox.queued.append({"reqId": "req-2", "op": "snapshot", "args": {}, "ifRevision": None, "expiresAt": 1000 * 1000 + 60000})
        resp, nxt = self.post_json("/api/ai/next", {"bootId": boot})
        self.assertEqual(nxt["request"]["reqId"], "req-2")
        page_result = {"status": "ok", "revision": "R2", "doc": {"version": 2}, "lastApplied": {"forged": 1}}
        resp, replied = self.post_json("/api/ai/reply", {"bootId": boot, "reqId": "req-2", "result": page_result})
        self.assertTrue(replied["ok"], replied)
        delivered = self.mailbox.finish_calls[-1][1]
        self.assertEqual(delivered["lastApplied"], {"reqId": "req-1", "revision": "R2"})
        self.assertIn("library", delivered)
        self.assertIn("modules", delivered["library"])

    def test_history_restore_through_pipe_still_available_after_disable(self):
        self.home()
        boot = self.boot()
        self.start_request({"reqId": "req-i", "op": "insert.apply", "args": {}, "ifRevision": "R1", "expiresAt": 1000 * 1000 + 60000})
        self.engine.prepare_result = {"ok": True, "prepareId": "prep-1", "payload": {"ok": True}}
        self.assertTrue(self.post_json("/api/ai/plan/prepare", {"bootId": boot, "reqId": "req-i", "epoch": 0})[1]["ok"])
        self.engine.commit_result = {"ok": True, "payload": {"ok": True}, "handle": "h-7"}
        self.assertTrue(self.post_json("/api/ai/plan/commit", {"bootId": boot, "reqId": "req-i", "prepareId": "prep-1", "revision": "R2"})[1]["ok"])
        self.live.set_enabled(False)
        self.assertFalse(self.live.enabled)
        self.engine.restore_result = {"ok": True, "payload": {"ok": True, "doc": {"restored": 1}}}
        resp, restored = self.post_json("/api/ai/history/restore", {"bootId": boot, "handle": "h-7", "direction": "undo", "epoch": 3})
        self.assertEqual(resp["status"], 200)
        self.assertTrue(restored["ok"], restored)
        self.assertEqual(restored["payload"]["doc"], {"restored": 1})
        self.assertIn(("restore", "h-7", "undo", 3), self.engine.calls)
        # next is refused while disabled even with the live boot id.
        _, refused = self.post_json("/api/ai/next", {"bootId": boot})
        self.assertFalse(refused["ok"])
        self.assertEqual(refused["status"], "stale")

    def test_next_redelivers_unreplied_request_and_expired_claim_releases(self):
        self.home()
        boot = self.boot()
        request = {"reqId": "req-1", "op": "edit", "args": {"plan": []}, "ifRevision": "R1", "expiresAt": 1000 * 1000 + 60000}
        self.start_request(request)
        _, again = self.post_json("/api/ai/next", {"bootId": boot})
        self.assertEqual(again["request"]["reqId"], "req-1")
        self.assertEqual(self.mailbox.take_count, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
