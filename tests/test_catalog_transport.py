"""Isolated native refresh route and change-hint tests: synthetic, fake catalog."""
from __future__ import annotations

import json
import os
import sys
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest import mock
from tests import test_local_transport as transport_base  # noqa: E402
from tests import test_ai_live as ai_fakes  # noqa: E402
from desktop.ai_live import LiveSession  # noqa: E402
from desktop.local_transport import LocalTransport  # noqa: E402
from vari_ai.errors import DocumentError  # noqa: E402

REFRESH = {
    "ok": True,
    "ops": [{"name": "SyntheticOp", "origin": "model"}],
    "shapes": {"x": ["B", 2]},
    "scope_shapes": {"": {"x": ["B", 2]}},
    "library": {"ok": True, "available": True, "modules": [], "warning": None},
}
REFRESH_PATH = "/api/desktop/refresh"


class CatalogTransportTest(transport_base.TransportTestBase):
    def setUp(self):
        super().setUp()
        self.ops = Path(str(self.model) + ".ops.json")
        self.library = self.lib / "library.json"
        self.state = self.transport.state
        self.refresh = mock.Mock(return_value=REFRESH)
        fake = ModuleType("desktop.catalog_refresh")
        fake.refresh_catalog = self.refresh
        patcher = mock.patch.dict(sys.modules, {"desktop.catalog_refresh": fake})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.mailbox = ai_fakes.FakeMailbox(self.model, lambda: 1000.0)
        self.live = LiveSession(
            self.state,
            mailbox_factory=lambda path: self.mailbox,
            commands_factory=ai_fakes.FakeCommands,
            now=lambda: 1000.0,
        )
        self.transport = LocalTransport(self.state, self.dispatch_items.append, live=self.live)

    def post(self, path=REFRESH_PATH, body="{}", headers=None, transport=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        headers = headers or self.headers(marker=True, json_ct=True)
        resp, _ = self.send(method="POST", path=path, headers=headers, body=body, transport=transport)
        return resp, self.body_json(resp)

    def boot(self):
        self.live.set_enabled(True)
        return self.live.boot_id

    def idle(self, boot, transport=None):
        return self.post("/api/ai/next", {"bootId": boot}, transport=transport)

    def test_changed_ops_or_library_hints_until_refresh_and_busy_claim(self):
        boot = self.boot()
        (self.tmp / "unrelated.txt").write_text("x", encoding="utf-8")
        (self.lib / "other.json").write_text("{}", encoding="utf-8")
        self.assertEqual(self.idle(boot)[1], {"ok": True, "request": None})
        self.ops.write_text("{}", encoding="utf-8")
        for _ in range(2):
            self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)
        self.assertEqual(self.post()[0]["status"], 200)
        self.assertEqual(self.idle(boot)[1], {"ok": True, "request": None})
        self.library.write_text('{"version": 1, "modules": []}', encoding="utf-8")
        self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)
        self.post()
        info = os.stat(self.library)
        os.utime(self.library, ns=(info.st_atime_ns, info.st_mtime_ns + 1_000_000))
        self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)
        self.post()
        self.library.unlink()
        self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)
        self.post()
        self.assertEqual(self.idle(boot)[1], {"ok": True, "request": None})
        self.mailbox.queued.append({
            "reqId": "r1",
            "op": "snapshot",
            "args": {},
            "ifRevision": None,
            "expiresAt": 2_000_000,
        })
        self.assertEqual(self.idle(boot)[1]["request"]["reqId"], "r1")
        self.ops.write_text('{"changed": true}', encoding="utf-8")
        calls = self.refresh.call_count
        resp, payload = self.post()
        self.assertEqual((resp["status"], payload["errors"][0]["code"], self.refresh.call_count), (409, "busy", calls))
        resp, replied = self.post(
            "/api/ai/reply",
            {"bootId": boot, "reqId": "r1", "result": {"status": "ok", "revision": None}},
        )
        self.assertEqual((resp["status"], replied["ok"]), (200, True))
        self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)
        self.assertEqual((self.post()[0]["status"], self.idle(boot)[1]), (200, {"ok": True, "request": None}))

    def test_gate_body_and_fixed_route_security(self):
        bad_gate = [
            (self.headers(marker=True, json_ct=True, host=None), 403, "forbidden"),
            (self.headers(marker=True, json_ct=True, host="localhost"), 403, "forbidden"),
            (self.headers(marker=True, json_ct=True, origin="https://evil.example"), 403, "forbidden"),
            (self.headers(marker=True, json_ct=True, **{"Sec-Fetch-Site": "cross-site"}), 403, "forbidden"),
            (self.headers(json_ct=True), 403, "forbidden"),
            (self.headers(marker=True, json_ct=True, **{"X-VariAI-Request": "true"}), 403, "forbidden"),
            (self.headers(marker=True), 400, "content-type"),
        ]
        for headers, status, code in bad_gate:
            resp, payload = self.post(headers=headers)
            self.assertEqual((resp["status"], payload["errors"][0]["code"]), (status, code), resp["body"])
        for body, code in [
            ("{not json", "json"),
            ("", "json"),
            ("[]", "request"),
            ('{"path": "C:/x"}', "request"),
            ('{"action": "open"}', "request"),
        ]:
            resp, payload = self.post(body=body)
            self.assertEqual((resp["status"], payload["errors"][0]["code"]), (400, code), resp["body"])
        resp, payload = self.post(body="{}" + " " * 5000)
        self.assertEqual((resp["status"], payload["errors"][0]["code"]), (413, "too-large"))
        for path, body, status in (
            ("/api/desktop/refresh/extra", "{}", 404),
            ("/api/desktop/refresh/../action", "{}", 403),
            ("/api/ai/refresh", {"bootId": "x"}, 404),
            ("/api/desktop/action", {"action": "refresh"}, 400),
        ):
            self.assertEqual(self.post(path, body)[0]["status"], status, path)
        resp, _ = self.send(method="GET", path=REFRESH_PATH, headers=self.headers(origin=None), body="")
        self.assertEqual((resp["status"], self.body_json(resp)["errors"][0]["code"]), (405, "method"))
        self.assertEqual((resp["headers"].get("Allow"), self.refresh.call_count, self.dispatch_items), ("POST", 0, []))

    def test_manual_refresh_payload_failures_and_manual_retry(self):
        self.assertFalse(self.live.enabled)
        resp, payload = self.post()
        self.assertEqual((resp["status"], payload), (200, REFRESH))
        self.assertEqual(
            (set(payload), self.refresh.call_args.args[0]),
            ({"ok", "ops", "shapes", "scope_shapes", "library"}, self.state),
        )
        warning = {"path": "library.json", "code": "library-unavailable", "message": "坏图库"}
        warned = dict(REFRESH, library={"ok": True, "available": False, "modules": [], "warning": warning})
        self.refresh.return_value = warned
        resp, payload = self.post(body="{\n}")
        self.assertEqual((resp["status"], payload), (200, warned))
        before = (
            self.model.read_bytes(),
            self.state.text,
            self.state.document.dump(),
            json.dumps(self.state.bindings),
        )
        issues = [{"path": str(self.ops), "code": "json", "message": "坏算子"}]
        self.refresh.side_effect = DocumentError("坏算子", issues)
        resp, payload = self.post()
        self.assertEqual((resp["status"], payload), (400, {"ok": False, "errors": issues}))
        self.refresh.side_effect = RuntimeError("磁盘炸了")
        resp, payload = self.post()
        self.assertEqual((resp["status"], payload["errors"][0]["code"]), (500, "internal"))
        self.assertEqual(
            before,
            (
                self.model.read_bytes(),
                self.state.text,
                self.state.document.dump(),
                json.dumps(self.state.bindings),
            ),
        )
        self.refresh.side_effect = None
        self.refresh.return_value = REFRESH
        resp, payload = self.post()
        self.assertEqual((resp["status"], payload, self.refresh.call_count), (200, REFRESH, 5))
        self.assertFalse(self.ops.exists() or self.library.exists())

    def test_only_valid_idle_next_stats_two_fixed_files_without_reading(self):
        boot = self.boot()
        import desktop.local_transport as lt_mod

        real = os.stat
        calls = []

        def spy(path, *args, **kwargs):
            calls.append(os.fspath(path))
            return real(path, *args, **kwargs)

        with mock.patch.object(lt_mod.os, "stat", side_effect=spy):
            self.idle(boot)
            self.assertEqual(calls, [str(self.ops), str(self.library)])
            calls.clear()
            self.post(body="[]")
            self.idle("wrong")
            self.send(method="GET", path="/api/ai/status", headers=self.headers())
            self.assertEqual(calls, [])
            self.mailbox.queued.append({
                "reqId": "r1",
                "op": "snapshot",
                "args": {},
                "ifRevision": None,
                "expiresAt": 2_000_000,
            })
            claimed = self.idle(boot)[1]
            self.assertEqual(claimed["request"]["reqId"], "r1")
            self.assertNotIn("refreshNeeded", claimed)
            self.assertEqual(calls, [str(self.ops), str(self.library)])
            calls.clear()
            self.ops.write_text("{}", encoding="utf-8")
            redelivered = self.idle(boot)[1]
            self.assertEqual(redelivered["request"]["reqId"], "r1")
            self.assertNotIn("refreshNeeded", redelivered)
            self.assertEqual(calls, [])
            self.live.set_enabled(False)
            self.assertNotIn("refreshNeeded", self.idle(boot)[1])
            self.assertEqual(calls, [])
        self.live.set_enabled(True)
        self.ops.write_bytes(b"\xff\x00{not json")
        with mock.patch.object(Path, "read_text", side_effect=AssertionError), mock.patch.object(
            Path, "read_bytes", side_effect=AssertionError
        ):
            self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)

    def test_attempt_remembered_before_load_bad_file_and_concurrent_write(self):
        boot = self.boot()
        self.ops.write_text("{broken", encoding="utf-8")
        self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)
        issues = [{"path": str(self.ops), "code": "json", "message": "坏算子"}]
        self.refresh.side_effect = DocumentError("坏算子", issues)
        resp, payload = self.post()
        self.assertEqual((resp["status"], payload), (400, {"ok": False, "errors": issues}))
        self.assertEqual(self.idle(boot)[1], {"ok": True, "request": None})
        self.refresh.side_effect = None
        self.assertEqual(self.post()[0]["status"], 200)
        self.assertEqual(self.refresh.call_count, 2)
        self.ops.write_text("{}", encoding="utf-8")
        self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)

        def load(state):
            self.library.write_text('{"version": 1, "modules": []}', encoding="utf-8")
            return REFRESH

        self.refresh.side_effect = load
        self.assertEqual(self.post()[0]["status"], 200)
        self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)
        self.refresh.side_effect = None
        self.assertEqual(self.post()[0]["status"], 200)
        self.assertEqual(self.idle(boot)[1], {"ok": True, "request": None})

    def test_signature_is_per_transport_and_missing_state_attrs_are_tolerated(self):
        other = LocalTransport(self.state, self.dispatch_items.append, live=self.live)
        boot = self.boot()
        self.ops.write_text("{}", encoding="utf-8")
        self.assertIs(self.idle(boot)[1].get("refreshNeeded"), True)
        self.assertEqual((self.post()[0]["status"], self.idle(boot)[1]), (200, {"ok": True, "request": None}))
        self.assertIs(self.idle(boot, other)[1].get("refreshNeeded"), True)

        class IdleLive:
            def handle(self, method, target, payload=None):
                return {"ok": True, "request": None}

        bare = LocalTransport(SimpleNamespace(), self.dispatch_items.append, live=IdleLive())
        resp, payload = self.post("/api/ai/next", {"bootId": "b"}, transport=bare)
        self.assertEqual(
            (resp["status"], payload, self.post(transport=bare)[0]["status"]),
            (200, {"ok": True, "request": None}, 200),
        )
        partial = LocalTransport(SimpleNamespace(path=self.model), self.dispatch_items.append, live=IdleLive())
        self.ops.write_text('{"changed": true}', encoding="utf-8")
        self.assertEqual(self.idle("b", partial)[1], {"ok": True, "request": None})
