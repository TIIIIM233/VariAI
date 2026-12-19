"""Isolated unit tests for the native AI live-session router and lifecycle (task-161).

No window, HTTP listener, thread or process is started: LiveSession is driven
directly with synthetic Mailbox/LiveCommands doubles.  The temporary model and
library live under the unique per-run temp directory; LOCALAPPDATA and
VARI_AI_LIBRARY_DIR are isolated by the runner.
"""

from __future__ import annotations

import copy
import os
import sys
import tempfile
import unittest
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
_SRC = _ROOT / "src"
for _p in (str(_ROOT), str(_SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from desktop.ai_live import LiveSession  # noqa: E402


class FakeState:
    def __init__(self, root):
        self.path = root / "model.json"
        self.path.write_text(chr(123) + chr(125), encoding="utf-8")
        self.library_dir = root / "library"
        self.library_dir.mkdir(parents=True, exist_ok=True)


class FakeMailbox:
    def __init__(self, model_path, clock):
        self.model_path = Path(model_path)
        self.clock = clock
        self.is_open = False
        self.open_count = 0
        self.close_count = 0
        self.take_count = 0
        self.finish_calls = []
        self.queued = []
        self.active = None
        self.receipts = {}
        self.open_error = None
        self.finish_error = None

    def open(self):
        if self.open_error is not None:
            raise self.open_error
        self.open_count += 1
        self.is_open = True
        return self

    def close(self):
        self.close_count += 1
        self.is_open = False
        self.active = None

    def take(self):
        self.take_count += 1
        if not self.is_open:
            return None
        if not self.queued:
            return None
        request = self.queued.pop(0)
        self.active = request["reqId"]
        return copy.deepcopy(request)

    def finish(self, req_id, result):
        if self.finish_error is not None:
            raise self.finish_error
        if not self.is_open:
            raise ValueError("mailbox is closed")
        self.finish_calls.append((req_id, copy.deepcopy(result)))
        receipt = {"v": 1, "reqId": req_id, "nonce": "n-1", "sessionId": "s-1"}
        receipt.update(copy.deepcopy(result))
        receipt.pop("token", None)
        self.receipts[req_id] = receipt
        if self.active == req_id:
            self.active = None
        return receipt


class FakeCommands:
    def __init__(self, state):
        self.state = state
        self.calls = []
        self.discards = 0
        self.prepare_result = {"ok": True, "prepareId": "prep-1", "payload": {"ok": True, "doc": {"after": 1}}}
        self.commit_result = {"ok": True, "payload": {"ok": True, "doc": {"after": 2}}}
        self.restore_result = {"ok": True, "payload": {"ok": True, "doc": {"after": 3}}}
        self.prepare_error = None
        self.commit_error = None
        self.restore_error = None

    def prepare(self, op, args, epoch):
        self.calls.append(("prepare", op, copy.deepcopy(args), epoch))
        if self.prepare_error is not None:
            raise self.prepare_error
        return copy.deepcopy(self.prepare_result)

    def commit(self, prepare_id):
        self.calls.append(("commit", prepare_id))
        if self.commit_error is not None:
            raise self.commit_error
        return copy.deepcopy(self.commit_result)

    def restore(self, handle, direction, epoch):
        self.calls.append(("restore", handle, direction, epoch))
        if self.restore_error is not None:
            raise self.restore_error
        return copy.deepcopy(self.restore_result)

    def discard(self):
        self.discards += 1
        self.calls.append(("discard",))


class Harness:
    def __init__(self):
        self._tmp = tempfile.mkdtemp(prefix="live-", dir=os.environ.get("VARI_AI_LIVE_TEST_TMP"))
        self.root = Path(self._tmp)
        self.state = FakeState(self.root)
        self.now = [1000.0]
        self.mailboxes = []
        self.commands = []
        self.open_error = None
        self.live = LiveSession(
            self.state,
            mailbox_factory=self._make_mailbox,
            commands_factory=self._make_commands,
            now=lambda: self.now[0],
        )

    def _make_mailbox(self, model_path):
        mailbox = FakeMailbox(model_path, lambda: self.now[0])
        mailbox.open_error = self.open_error
        self.mailboxes.append(mailbox)
        return mailbox

    def _make_commands(self, state):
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

    def status(self):
        return self.live.handle("GET", "/api/ai/status")

    def post(self, suffix, body):
        return self.live.handle("POST", "/api/ai/" + suffix, body)

    def next(self, boot=None):
        return self.post("next", {"bootId": self.live.boot_id if boot is None else boot})

    def prepare(self, req_id="req-1", epoch=0, boot=None):
        return self.post("plan/prepare", {
            "bootId": self.live.boot_id if boot is None else boot,
            "reqId": req_id, "epoch": epoch,
        })

    def commit(self, prepare_id="prep-1", revision="R2", req_id="req-1", boot=None):
        return self.post("plan/commit", {
            "bootId": self.live.boot_id if boot is None else boot,
            "reqId": req_id, "prepareId": prepare_id, "revision": revision,
        })

    def restore(self, handle="h-1", direction="undo", epoch=0, boot=None):
        return self.post("history/restore", {
            "bootId": self.live.boot_id if boot is None else boot,
            "handle": handle, "direction": direction, "epoch": epoch,
        })

    def reply(self, req_id, result, boot=None):
        return self.post("reply", {
            "bootId": self.live.boot_id if boot is None else boot,
            "reqId": req_id, "result": result,
        })

    def request(self, op="edit", args=None, req_id="req-1", if_revision="R1", ttl_ms=60000):
        return {
            "reqId": req_id, "op": op,
            "args": {"plan": [{"op": "solve", "value": True}]} if args is None else args,
            "ifRevision": if_revision,
            "expiresAt": int(self.now[0] * 1000) + ttl_ms,
        }

    def enable(self):
        self.live.set_enabled(True)
        return self.mailbox

    def start(self, request):
        self.enable()
        self.mailbox.queued.append(request)
        response = self.next()
        assert response.get("ok") is True and response.get("request"), response
        return response["request"]

    def cleanup(self):
        try:
            self.live.close()
        except Exception:
            pass
        import shutil
        shutil.rmtree(self.root, ignore_errors=True)


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.h = Harness()
        self.addCleanup(self.h.cleanup)

    def test_default_disabled_status_is_minimal_without_secrets(self):
        status = self.h.status()
        self.assertEqual(set(status), {"ok", "bootId", "enabled"})
        self.assertTrue(status["ok"])
        self.assertFalse(status["enabled"])
        self.assertIsInstance(status["bootId"], str)
        self.assertTrue(status["bootId"])
        self.assertNotIn("session", str(status).lower())
        self.assertNotIn("token", str(status).lower())

    def test_enable_opens_mailbox_disable_closes_but_keeps_boot(self):
        boot = self.h.live.boot_id
        self.h.enable()
        first = self.h.mailbox
        self.assertEqual(first.open_count, 1)
        self.assertTrue(self.h.status()["enabled"])
        self.assertEqual(self.h.live.boot_id, boot)
        self.h.live.set_enabled(False)
        self.assertEqual(first.close_count, 1)
        self.assertFalse(self.h.live.enabled)
        self.assertEqual(self.h.live.boot_id, boot)
        self.h.enable()
        self.assertEqual(len(self.h.mailboxes), 2, "re-enable opens a fresh mailbox session")

    def test_enable_failure_keeps_disabled_and_does_not_leave_mailbox(self):
        self.h.open_error = OSError("no permission")
        with self.assertRaises(OSError):
            self.h.live.set_enabled(True)
        self.assertFalse(self.h.live.enabled)
        self.assertIsNone(self.h.live.mailbox)
        status = self.h.status()
        self.assertFalse(status["enabled"])

    def test_homepage_reload_rotates_boot_and_revokes_authorization_and_handles(self):
        req = self.h.request("insert.apply")
        self.h.start(req)
        self.h.engine.prepare_result = {"ok": True, "prepareId": "prep-1", "payload": {"ok": True}}
        self.assertEqual(self.h.prepare()["ok"], True)
        self.h.engine.commit_result = {"ok": True, "payload": {"ok": True}, "handle": "h-1"}
        self.assertTrue(self.h.commit()["ok"])
        old_boot = self.h.live.boot_id
        mailbox = self.h.mailbox
        old_engine = self.h.engine
        self.h.live.on_homepage()
        self.assertNotEqual(self.h.live.boot_id, old_boot)
        self.assertFalse(self.h.live.enabled)
        self.assertGreaterEqual(mailbox.close_count, 1)
        self.assertFalse(mailbox.is_open)
        # Old boot is stale for every POST route, including restore.
        for suffix, body in (
            ("next", {"bootId": old_boot}),
            ("history/restore", {"bootId": old_boot, "handle": "h-1", "direction": "undo", "epoch": 1}),
            ("reply", {"bootId": old_boot, "reqId": "req-1", "result": {"status": "ok"}}),
        ):
            with self.subTest(suffix=suffix):
                result = self.h.post(suffix, body)
                self.assertFalse(result["ok"])
                self.assertEqual(result["status"], "stale")
        # A fresh engine instance (no trusted handles) is used after reload.
        self.h.enable()
        self.h.mailbox.queued.append(self.h.request("snapshot", req_id="req-2", if_revision=None))
        self.assertTrue(self.h.next()["ok"])
        self.h.engine.restore_result = {"ok": False, "status": "stale", "errors": [{"path": "handle", "code": "unknown-handle", "message": "x"}]}
        fresh = self.h.restore(handle="h-1")
        self.assertFalse(fresh["ok"])
        self.assertIsNot(self.h.engine, old_engine)
        self.assertNotIn(("restore", "h-1", "undo", 0), old_engine.calls)

    def test_generation_change_invalidates_boot_and_enablement(self):
        self.h.enable()
        old_boot = self.h.live.boot_id
        self.h.live.set_generation(1)
        self.assertNotEqual(self.h.live.boot_id, old_boot)
        self.assertFalse(self.h.live.enabled)
        result = self.h.next(boot=old_boot)
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], "stale")
        self.assertEqual(self.h.live.generation, 1)
        # Setting the same generation again is a no-op.
        boot = self.h.live.boot_id
        self.h.live.set_generation(1)
        self.assertEqual(self.h.live.boot_id, boot)

    def test_close_revokes_and_is_safe_to_repeat(self):
        self.h.enable()
        mailbox = self.h.mailbox
        self.h.live.close()
        self.h.live.close()
        self.assertFalse(self.h.live.enabled)
        self.assertGreaterEqual(mailbox.close_count, 1)
        self.assertIsNone(self.h.live.mailbox)
        result = self.h.next()
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], "stale")


class NextAndPrepareTests(unittest.TestCase):
    def setUp(self):
        self.h = Harness()
        self.addCleanup(self.h.cleanup)

    def test_next_rejects_disabled_wrong_boot_and_bad_fields(self):
        self.assertEqual(self.h.next()["status"], "stale")
        self.h.enable()
        wrong = self.h.next(boot="boot-nope")
        self.assertFalse(wrong["ok"])
        self.assertEqual(wrong["status"], "stale")
        extra = self.h.post("next", {"bootId": self.h.live.boot_id, "extra": 1})
        self.assertFalse(extra["ok"])
        self.assertEqual(extra["status"], "rejected")
        missing = self.h.post("next", {})
        self.assertFalse(missing["ok"])
        self.assertEqual(missing["status"], "rejected")

    def test_next_redelivers_claimed_request_until_reply_then_advances(self):
        req = self.h.request("snapshot", req_id="req-a", if_revision=None)
        self.h.start(req)
        self.assertEqual(self.h.mailbox.take_count, 1)
        # A retried next re-delivers the same claimed request (lost response),
        # and cannot steal another queued request.
        self.h.mailbox.queued.append(self.h.request("snapshot", req_id="req-b", if_revision=None))
        second = self.h.next()
        self.assertTrue(second["ok"])
        self.assertEqual(second["request"]["reqId"], "req-a")
        self.assertEqual(self.h.mailbox.take_count, 1)
        result = self.h.reply("req-a", {"status": "ok", "revision": "R1"})
        self.assertTrue(result["ok"])
        third = self.h.next()
        self.assertEqual(third["request"]["reqId"], "req-b")
        self.assertEqual(self.h.mailbox.take_count, 2)

    def test_take_expiry_returns_null_and_prepare_expiry_returns_expired_without_execution(self):
        request = self.h.request("edit", ttl_ms=1000)
        self.h.start(request)
        self.h.now[0] += 2.0
        expired = self.h.prepare()
        self.assertFalse(expired["ok"])
        self.assertEqual(expired["status"], "expired")
        self.assertEqual(self.h.commands, [], "expired prepare must not touch the engine")
        # reply for the current expired request is accepted and written as expired.
        reply = self.h.reply("req-1", {"status": "expired", "errors": expired.get("errors", [])})
        self.assertTrue(reply["ok"])
        self.assertEqual(self.h.mailbox.finish_calls[-1][1]["status"], "expired")

    def test_prepare_passes_args_and_epoch_and_commit_checks_identity(self):
        args = {"plan": [{"op": "solve", "value": True}], "layout": {"positions": {"k": None}}}
        request = self.h.request("edit", args=args, req_id="req-1")
        self.h.start(request)
        self.assertTrue(self.h.prepare(epoch=7)["ok"])
        engine = self.h.engine
        self.assertEqual(engine.calls[0], ("prepare", "edit", args, 7))
        # Wrong reqId or prepareId cannot commit the candidate.
        wrong_req = self.h.commit(req_id="req-other")
        self.assertFalse(wrong_req["ok"])
        self.assertEqual(wrong_req["status"], "stale")
        wrong_prep = self.h.commit(prepare_id="prep-wrong")
        self.assertFalse(wrong_prep["ok"])
        self.assertEqual(wrong_prep["status"], "stale")
        self.assertEqual([c for c in engine.calls if c[0] == "commit"], [])
        self.assertIsNone(self.h.live.last_applied)
        committed = self.h.commit(revision="R2")
        self.assertTrue(committed["ok"])
        self.assertEqual(committed["payload"], {"ok": True, "doc": {"after": 2}})
        self.assertEqual(self.h.live.last_applied, {"reqId": "req-1", "revision": "R2"})
        # A lost commit response is retried with the same identity and returns
        # the cached original result; a different revision is stale.
        again = self.h.commit(revision="R2")
        self.assertEqual(again, committed)
        different = self.h.commit(revision="R9")
        self.assertFalse(different["ok"])
        self.assertEqual(different["status"], "stale")
        engine_commits = [c for c in engine.calls if c[0] == "commit"]
        self.assertEqual(engine_commits, [("commit", "prep-1")])

    def test_prepare_failure_passthrough_and_bad_engine_result_safe(self):
        self.h.start(self.h.request("edit"))
        self.h.engine.prepare_result = {"ok": False, "status": "rejected", "errors": [{"path": "plan[0]", "code": "noop", "message": "无变化"}]}
        result = self.h.prepare()
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], "rejected")
        self.assertEqual(result["errors"][0]["code"], "noop")
        self.assertIsNone(self.h.live.last_applied)
        self.h.engine.prepare_error = RuntimeError("boom")
        result2 = self.h.prepare()
        self.assertFalse(result2["ok"])
        self.assertIn(result2["status"], ("rejected", "stale"))
        self.assertIsNone(self.h.live.last_applied)

    def test_commit_expiry_and_failure_never_update_last_applied(self):
        self.h.start(self.h.request("edit", ttl_ms=1000))
        self.assertTrue(self.h.prepare()["ok"])
        self.h.now[0] += 2.0
        expired = self.h.commit()
        self.assertFalse(expired["ok"])
        self.assertEqual(expired["status"], "expired")
        self.assertEqual([c for c in self.h.engine.calls if c[0] == "commit"], [])
        self.assertIsNone(self.h.live.last_applied)
        self.assertTrue(self.h.reply("req-1", {"status": "expired"})["ok"])
        self.h.mailbox.queued.append(self.h.request("edit", req_id="req-2"))
        self.h.next()
        self.h.engine.prepare_result = {"ok": True, "prepareId": "prep-2", "payload": {"ok": True}}
        self.assertTrue(self.h.prepare(req_id="req-2")["ok"])
        self.h.engine.commit_result = {"ok": False, "status": "stale", "errors": [{"path": "", "code": "stale", "message": "changed"}]}
        failed = self.h.commit(prepare_id="prep-2", req_id="req-2")
        self.assertFalse(failed["ok"])
        self.assertEqual(failed["status"], "stale")
        self.assertIsNone(self.h.live.last_applied)

    def test_insert_preview_prepare_and_apply_handle_commit(self):
        preview_req = self.h.request("insert.preview", args={"path": [], "moduleId": "mod_" + "a" * 12, "version": 1})
        self.h.start(preview_req)
        self.h.engine.prepare_result = {"ok": True, "preview": {"canApply": True, "token": {"kind": "insert"}}}
        preview = self.h.prepare(epoch=2)
        self.assertTrue(preview["ok"])
        self.assertIn("preview", preview)
        # insert.preview cannot be committed.
        self.assertFalse(self.h.commit()["ok"])
        self.assertTrue(self.h.reply("req-1", {"status": "ok", "revision": "R1", "preview": preview["preview"]})["ok"])
        delivered = self.h.mailbox.finish_calls[-1][1]
        self.assertEqual(delivered["preview"]["token"], {"kind": "insert"})
        self.assertNotIn("token", delivered)
        apply_req = self.h.request("insert.apply", req_id="req-3")
        self.h.mailbox.queued.append(apply_req)
        self.assertEqual(self.h.next()["request"]["reqId"], "req-3")
        self.h.engine.prepare_result = {"ok": True, "prepareId": "prep-3", "payload": {"ok": True, "applied": {"kind": "insert"}}}
        self.assertTrue(self.h.prepare(req_id="req-3", epoch=2)["ok"])
        self.h.engine.commit_result = {"ok": True, "payload": {"ok": True, "applied": {"kind": "insert"}}, "handle": "h-9"}
        committed = self.h.commit(prepare_id="prep-3", revision="R3", req_id="req-3")
        self.assertTrue(committed["ok"])
        self.assertEqual(committed["handle"], "h-9")
        self.assertEqual(self.h.live.last_applied, {"reqId": "req-3", "revision": "R3"})


class ReplyAndRestoreTests(unittest.TestCase):
    def setUp(self):
        self.h = Harness()
        self.addCleanup(self.h.cleanup)

    def test_snapshot_reply_adds_native_last_applied_and_library_and_strips_secrets(self):
        self.h.start(self.h.request("snapshot", req_id="req-s", if_revision=None))
        page_result = {
            "status": "ok", "revision": "R1", "doc": {"version": 2, "variables": {}, "modules": {}},
            "shapes": {}, "scope_shapes": {}, "bindings": [], "layout": {"positions": {}, "edgeStyles": {}},
            "busy": False, "pending": [], "dirty": False,
            "lastApplied": {"reqId": "forged", "revision": "forged"}, "library": {"forged": True},
            "handle": "forged-handle",
            "token": "forged-token", "sessionId": "forged-session", "nonce": "forged-nonce", "reqId": "forged",
        }
        result = self.h.reply("req-s", page_result)
        self.assertTrue(result["ok"])
        req_id, written = self.h.mailbox.finish_calls[-1]
        self.assertEqual(req_id, "req-s")
        self.assertIsNone(written["lastApplied"])
        self.assertIn("library", written)
        self.assertNotEqual(written["library"], {"forged": True})
        self.assertIn("modules", written["library"])
        self.assertNotIn("token", written)
        self.assertNotIn("handle", written)
        self.assertNotIn("sessionId", written)
        self.assertNotIn("nonce", written)
        self.assertEqual(written["reqId"], "req-s") if "reqId" in written else None
        self.assertEqual(written["status"], "ok")
        # The finished-Replay cache holds only a short digest, never the snapshot.
        finished = self.h.live._finished["req-s"]
        self.assertIsInstance(finished, dict)
        self.assertEqual(len(finished["digest"]), 64)
        self.assertNotIn("doc", finished)
        # Retrying an identical snapshot reply is idempotent even though the
        # native augmentation is not present in the page-supplied retry body.
        dup = self.h.reply("req-s", page_result)
        self.assertTrue(dup["ok"], dup)
        self.assertTrue(dup.get("duplicate"))
        self.assertEqual(len(self.h.mailbox.finish_calls), 1)

    def test_reply_idempotent_and_only_for_current_request(self):
        self.h.start(self.h.request("edit", req_id="req-1"))
        self.assertFalse(self.h.reply("req-other", {"status": "busy"})["ok"])
        self.assertTrue(self.h.reply("req-1", {"status": "busy", "revision": "R1"})["ok"])
        self.assertEqual(len(self.h.mailbox.finish_calls), 1)
        dup = self.h.reply("req-1", {"status": "busy", "revision": "R1"})
        self.assertTrue(dup["ok"])
        self.assertTrue(dup.get("duplicate"))
        self.assertEqual(len(self.h.mailbox.finish_calls), 1)
        mismatch = self.h.reply("req-1", {"status": "ok", "revision": "R9"})
        self.assertFalse(mismatch["ok"])
        self.assertEqual(mismatch["status"], "rejected")

    def test_snapshot_reply_after_edit_reports_last_applied(self):
        self.h.start(self.h.request("edit", req_id="req-e"))
        self.assertTrue(self.h.prepare(req_id="req-e")["ok"])
        self.assertTrue(self.h.commit(revision="R2", req_id="req-e")["ok"])
        self.assertTrue(self.h.reply("req-e", {"status": "applied", "revision": "R2"})["ok"])
        self.h.mailbox.queued.append(self.h.request("snapshot", req_id="req-s2", if_revision=None))
        self.assertEqual(self.h.next()["request"]["reqId"], "req-s2")
        self.assertTrue(self.h.reply("req-s2", {"status": "ok", "revision": "R2"})["ok"])
        written = self.h.mailbox.finish_calls[-1][1]
        self.assertEqual(written["lastApplied"], {"reqId": "req-e", "revision": "R2"})

    def test_history_restore_works_after_disable_but_uses_same_engine(self):
        self.h.start(self.h.request("insert.apply", req_id="req-i"))
        self.h.engine.prepare_result = {"ok": True, "prepareId": "prep-1", "payload": {"ok": True}}
        self.assertTrue(self.h.prepare(req_id="req-i")["ok"])
        self.h.engine.commit_result = {"ok": True, "payload": {"ok": True}, "handle": "h-1"}
        self.assertTrue(self.h.commit(req_id="req-i")["ok"])
        self.h.engine.restore_result = {"ok": True, "payload": {"ok": True, "doc": {"restored": 1}}}
        engine = self.h.engine
        self.h.live.set_enabled(False)
        self.assertFalse(self.h.live.enabled)
        result = self.h.restore(handle="h-1", direction="undo", epoch=3)
        self.assertTrue(result["ok"])
        self.assertEqual(result["payload"], {"ok": True, "doc": {"restored": 1}})
        self.assertIn(("restore", "h-1", "undo", 3), engine.calls)
        # Restore itself must not be blocked by disabled next/prepare.
        self.assertEqual(self.h.next()["status"], "stale")

    def test_restore_input_validation_and_engine_failure(self):
        self.h.enable()
        self.assertFalse(self.h.restore(direction="sideways")["ok"])
        self.assertEqual(self.h.restore(direction="sideways")["status"], "rejected")
        self.assertFalse(self.h.restore(epoch="0")["ok"])
        self.assertFalse(self.h.restore(handle="")["ok"])
        self.assertTrue(self.h.restore(handle="h-first")["ok"])
        self.h.engine.restore_result = {"ok": False, "status": "stale", "errors": [{"path": "handle", "code": "stale", "message": "nope"}]}
        result = self.h.restore(handle="missing")
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], "stale")

    def test_all_routes_reject_unknown_fields_and_never_expose_token(self):
        self.h.enable()
        boot = self.h.live.boot_id
        cases = [
            ("next", {"bootId": boot, "x": 1}),
            ("plan/prepare", {"bootId": boot, "reqId": "r", "epoch": 0, "x": 1}),
            ("plan/commit", {"bootId": boot, "reqId": "r", "prepareId": "p", "revision": "R", "x": 1}),
            ("history/restore", {"bootId": boot, "handle": "h", "direction": "undo", "epoch": 0, "x": 1}),
            ("reply", {"bootId": boot, "reqId": "r", "result": {"status": "ok"}, "x": 1}),
        ]
        for suffix, body in cases:
            with self.subTest(suffix=suffix):
                result = self.h.post(suffix, body)
                self.assertFalse(result["ok"])
                self.assertEqual(result["status"], "rejected")
        status_text = str(self.h.status())
        self.assertNotIn("token", status_text.lower())

    def test_reply_rejects_invalid_status_and_unknown_route_is_rejected(self):
        self.h.start(self.h.request("edit"))
        bad = self.h.reply("req-1", {"status": "made-up"})
        self.assertFalse(bad["ok"])
        self.assertEqual(bad["status"], "rejected")
        self.assertEqual(self.h.mailbox.finish_calls, [])
        unknown = self.h.live.handle("POST", "/api/ai/nope", {"bootId": self.h.live.boot_id})
        self.assertFalse(unknown["ok"])
        self.assertEqual(unknown["status"], "rejected")

    def test_lost_next_response_redelivers_same_request_then_expiry_releases_next(self):
        first = self.h.request("edit", req_id="req-1", ttl_ms=1000)
        self.h.start(first)
        again = self.h.next()
        self.assertEqual(again["request"]["reqId"], "req-1")
        self.assertEqual(self.h.mailbox.take_count, 1)
        self.assertEqual(self.h.mailbox.finish_calls, [])
        self.h.now[0] += 2.0
        self.h.mailbox.queued.append(self.h.request("snapshot", req_id="req-2", if_revision=None))
        advanced = self.h.next()
        self.assertEqual(advanced["request"]["reqId"], "req-2")
        expired_receipts = [r for rid, r in self.h.mailbox.finish_calls if rid == "req-1"]
        self.assertEqual(len(expired_receipts), 1)
        self.assertEqual(expired_receipts[0]["status"], "expired")
        self.assertIsNone(expired_receipts[0]["revision"])
        self.assertEqual(self.h.mailbox.take_count, 2)

    def test_next_after_expired_commit_writes_applied_receipt_not_expired(self):
        self.h.start(self.h.request("edit", req_id="req-1", ttl_ms=1000))
        self.assertTrue(self.h.prepare()["ok"])
        self.assertTrue(self.h.commit(revision="R2")["ok"])
        self.h.now[0] += 2.0
        self.h.mailbox.queued.append(self.h.request("snapshot", req_id="req-2", if_revision=None))
        advanced = self.h.next()
        self.assertEqual(advanced["request"]["reqId"], "req-2")
        receipts = [r for rid, r in self.h.mailbox.finish_calls if rid == "req-1"]
        self.assertEqual(len(receipts), 1)
        self.assertEqual(receipts[0]["status"], "applied")
        self.assertEqual(receipts[0]["revision"], "R2")
        self.assertTrue(receipts[0].get("recovered"))

    def test_lost_commit_response_retries_idempotently_without_second_engine_commit(self):
        self.h.start(self.h.request("edit", req_id="req-1"))
        self.assertTrue(self.h.prepare()["ok"])
        first = self.h.commit(revision="R2")
        self.assertTrue(first["ok"])
        engine = self.h.engine
        # Lost response: the page asks next again and gets the same request back.
        redelivered = self.h.next()
        self.assertEqual(redelivered["request"]["reqId"], "req-1")
        retry = self.h.commit(revision="R2")
        self.assertEqual(retry, first)
        self.assertEqual([c for c in engine.calls if c[0] == "commit"], [("commit", "prep-1")])
        self.assertEqual(self.h.live.last_applied, {"reqId": "req-1", "revision": "R2"})
        # Different revision is refused; a retried prepare replays the cached
        # envelope so a lost response never turns a committed fact into failure.
        self.assertFalse(self.h.commit(revision="R9")["ok"])
        self.assertEqual(self.h.commit(revision="R9")["status"], "stale")
        re_prepare = self.h.prepare()
        self.assertTrue(re_prepare["ok"], re_prepare)
        self.assertEqual(re_prepare["prepareId"], "prep-1")
        self.assertEqual(re_prepare["payload"], first["payload"])
        self.assertEqual([c for c in engine.calls if c[0] == "prepare"],
                         [("prepare", "edit", {"plan": [{"op": "solve", "value": True}]}, 0)])
        self.assertEqual([c for c in engine.calls if c[0] == "commit"], [("commit", "prep-1")])

    def test_reply_failure_keeps_current_for_next_redelivery_and_retry(self):
        self.h.start(self.h.request("edit", req_id="req-1"))
        self.assertTrue(self.h.prepare()["ok"])
        self.assertTrue(self.h.commit(revision="R2")["ok"])
        self.h.mailbox.finish_error = OSError("disk full")
        failed = self.h.reply("req-1", {"status": "applied", "revision": "R2"})
        self.assertFalse(failed["ok"])
        self.assertEqual(failed["status"], "rejected")
        # Not lost: next re-delivers the same request so reply/commit can retry.
        again = self.h.next()
        self.assertEqual(again["request"]["reqId"], "req-1")
        retried_commit = self.h.commit(revision="R2")
        self.assertTrue(retried_commit["ok"])
        self.h.mailbox.finish_error = None
        self.assertTrue(self.h.reply("req-1", {"status": "applied", "revision": "R2"})["ok"])
        self.assertEqual(len(self.h.mailbox.finish_calls), 1)
        self.assertEqual(self.h.next(), {"ok": True, "request": None})

    def test_committed_fact_survives_expiry_switch_off_and_next_release(self):
        self.h.start(self.h.request("edit", req_id="req-1", ttl_ms=1000))
        self.assertTrue(self.h.prepare()["ok"])
        first = self.h.commit(revision="R2")
        self.assertTrue(first["ok"])
        self.h.now[0] += 2.0
        # Expiry cannot turn an already committed request into expired.
        self.assertEqual(self.h.commit(revision="R2"), first)
        self.assertEqual(self.h.prepare()["prepareId"], "prep-1")
        # next releases the expired committed claim as applied, then takes the next.
        self.h.mailbox.queued.append(self.h.request("snapshot", req_id="req-2", if_revision=None))
        advanced = self.h.next()
        self.assertEqual(advanced["request"]["reqId"], "req-2")
        receipts = [r for rid, r in self.h.mailbox.finish_calls if rid == "req-1"]
        self.assertEqual(receipts[0]["status"], "applied")
        self.assertEqual(receipts[0]["revision"], "R2")
        # A late reply retry for the auto-released committed reqId is accepted
        # as a duplicate applied fact, not rejected or reported stale.
        late = self.h.reply("req-1", {"status": "applied", "revision": "R2"})
        self.assertTrue(late["ok"], late)
        self.assertTrue(late.get("duplicate"))
        self.assertEqual(self.h.commit(revision="R2"), first)
        # Even after disabling, the same boot can still retrieve the committed fact.
        self.h.live.set_enabled(False)
        self.assertEqual(self.h.commit(revision="R2"), first)
        self.assertTrue(self.h.prepare()["ok"])
        self.assertEqual(self.h.prepare()["prepareId"], "prep-1")


if __name__ == "__main__":
    unittest.main(verbosity=2)
