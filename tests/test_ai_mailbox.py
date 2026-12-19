"""Isolated mailbox and skill-client tests for the AI live canvas.

Every test uses its own temporary model path, LOCALAPPDATA and VARI_AI_LIBRARY_DIR.
No model is parsed, no app/service/subprocess/browser is started, and no real
mailbox or example model is touched.  The client is exercised both through its
importable two-phase API and as a CLI main(argv) in this same process.
"""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import uuid
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

_ROOT = Path(__file__).resolve().parents[1]
for _p in (str(_ROOT), str(_ROOT / "src")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from desktop.ai_mailbox import (  # noqa: E402
    MAX_RECEIPT_BYTES,
    MAX_REQUEST_BYTES,
    MAX_TTL_MS,
    Mailbox,
    mailbox_dir,
    request_digest,
)

_LIVE_PATH = _ROOT / ".agents" / "skills" / "variai-edit" / "scripts" / "variai_live.py"
from desktop import ai_mailbox as mailbox_module  # noqa: E402


def _load_live():
    spec = importlib.util.spec_from_file_location("variai_live_under_test", _LIVE_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


live = _load_live()


def now_ms():
    return int(time.time() * 1000)


def result_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def snapshot_result(revision="rev-1"):
    return {
        "status": "ok",
        "revision": revision,
        "doc": {"version": 2, "variables": {"x": {"dtype": "float32"}}, "modules": {}},
        "shapes": {"x": [2, 3]},
        "scope_shapes": {"": {"x": [2, 3]}},
        "bindings": [],
        "layout": {"positions": {}, "edgeStyles": {}},
        "busy": False,
        "pending": False,
        "dirty": False,
        "lastApplied": None,
        "library": {"modules": []},
    }


class MailboxCase(unittest.TestCase):
    """A fresh synthetic model path and private mailbox root for each test."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="variai-ai-mailbox-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.local = self.tmp / "local"
        self.lib = self.tmp / "lib"
        self.local.mkdir()
        self.lib.mkdir()
        patcher = mock.patch.dict(os.environ, {
            "LOCALAPPDATA": str(self.local),
            "VARI_AI_LIBRARY_DIR": str(self.lib),
        })
        patcher.start()
        self.addCleanup(patcher.stop)
        self.models = self.tmp / "models"
        self.models.mkdir()
        self.model = self.models / "Synthetic.json"
        self.model_bytes = b"SYNTHETIC-MODEL-SENTINEL\n"
        self.model.write_bytes(self.model_bytes)
        self.mail = Mailbox(self.model)
        self.addCleanup(self._close_quietly, self.mail)

    @staticmethod
    def _close_quietly(mailbox):
        try:
            mailbox.close()
        except Exception:
            pass

    # -- request/receipt helpers -------------------------------------------

    def session(self, model=None):
        return json.loads((mailbox_dir(model or self.model) / "session.json").read_text("utf-8"))

    def envelope(self, op="snapshot", args=None, revision=None, req_id=None, nonce=None,
                 expires_at=None, **extra):
        session = self.session()
        request = {
            "v": 1,
            "sessionId": session["sessionId"],
            "token": session["token"],
            "reqId": req_id or ("r-" + uuid.uuid4().hex),
            "nonce": nonce or ("n-" + uuid.uuid4().hex),
            "ifRevision": revision,
            "expiresAt": now_ms() + 5000 if expires_at is None else expires_at,
            "op": op,
            "args": {} if args is None else args,
        }
        request.update(extra)
        return request

    def write_request(self, request, req_id=None):
        inbox = mailbox_dir(self.model) / "inbox"
        inbox.mkdir(parents=True, exist_ok=True)
        target = inbox / ("req-" + (req_id or request["reqId"]) + ".json")
        target.write_bytes(json.dumps(request, ensure_ascii=False).encode("utf-8"))
        return target

    def write_raw(self, req_id, raw):
        inbox = mailbox_dir(self.model) / "inbox"
        inbox.mkdir(parents=True, exist_ok=True)
        target = inbox / ("req-" + req_id + ".json")
        if isinstance(raw, dict):
            raw = json.dumps(raw, ensure_ascii=False)
        target.write_bytes(raw if isinstance(raw, bytes) else raw.encode("utf-8"))
        return target

    def receipt_path(self, req_id):
        return mailbox_dir(self.model) / "outbox" / ("res-" + req_id + ".json")

    def receipt(self, req_id):
        path = self.receipt_path(req_id)
        return json.loads(path.read_text("utf-8")) if path.is_file() else None

    def assert_model_untouched(self):
        self.assertEqual(self.model.read_bytes(), self.model_bytes)


class MailboxOpenTests(MailboxCase):
    def test_mailbox_dir_hash_is_private_deterministic_and_path_scoped(self):
        root = mailbox_dir(self.model)
        normalized = os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(self.model))))
        expected = hashlib.sha256(("variai-ai-live\0" + normalized).encode("utf-8")).hexdigest()
        self.assertEqual(root, self.local / "VariAI" / "ai-live" / expected)
        self.assertEqual(root.parent.parent, self.local / "VariAI")
        self.assertEqual(mailbox_dir(self.model), root)
        self.assertEqual(mailbox_dir(self.model.parent / "." / self.model.name), root)
        other = self.models / "Other.json"
        self.assertNotEqual(mailbox_dir(other), root)
        # Hashing only needs the path; it never opens or needs the model file.
        missing = self.tmp / "missing-dir" / "Ghost.json"
        self.assertNotEqual(mailbox_dir(missing), root)
        self.assertFalse(missing.exists())

    def test_open_creates_private_session_layout_without_touching_the_model(self):
        self.mail.open()
        root = mailbox_dir(self.model)
        self.assertTrue(root.is_dir())
        self.assertTrue((root / "inbox").is_dir())
        self.assertTrue((root / "outbox").is_dir())
        session = self.session()
        self.assertEqual(set(session), {"v", "sessionId", "token"})
        self.assertEqual(session["v"], 1)
        self.assertIsInstance(session["sessionId"], str)
        self.assertTrue(session["sessionId"])
        self.assertIsInstance(session["token"], str)
        self.assertGreaterEqual(len(session["token"]), 24)
        raw = (root / "session.json").read_text("utf-8")
        self.assertNotIn("Synthetic", raw)
        self.assertNotIn(str(self.models), raw)
        self.assertEqual(list((root / "inbox").iterdir()), [])
        self.assertEqual(list((root / "outbox").iterdir()), [])
        self.assertEqual(self.mail.session_id, session["sessionId"])
        self.assertEqual(self.mail.token, session["token"])
        self.assert_model_untouched()

    def test_open_is_idempotent_and_close_after_close_is_safe(self):
        self.mail.open()
        first = self.session()
        self.mail.open()
        second = self.session()
        self.assertEqual(first, second, "open while still current must keep the same session")
        self.mail.close()
        self.assertFalse((mailbox_dir(self.model) / "session.json").exists())
        self.assertIsNone(self.mail.take())
        self.mail.close()
        with self.assertRaises(ValueError):
            self.mail.finish("r-nope", {"status": "ok"})
        self.mail.open()
        third = self.session()
        self.assertNotEqual(third["sessionId"], first["sessionId"])
        self.assertNotEqual(third["token"], first["token"])

    def test_no_model_file_or_other_model_mailbox_is_created_by_hashing(self):
        missing = self.tmp / "virtual" / "NotThere.json"
        mailbox = Mailbox(missing)
        self.addCleanup(self._close_quietly, mailbox)
        mailbox.open()
        root = mailbox_dir(missing)
        self.assertTrue((root / "session.json").is_file())
        self.assertFalse(missing.exists())
        self.assertFalse((self.tmp / "virtual").exists())
        # Opening one model does not create or read a sibling model path.
        self.assertFalse((self.models / "Other.json").exists())
        self.assert_model_untouched()


class MailboxTakeFinishTests(MailboxCase):
    def setUp(self):
        super().setUp()
        self.mail.open()
        self.session_data = self.session()

    def test_take_returns_only_public_fields_and_finish_merges_envelope(self):
        request = self.envelope(
            op="edit", args={"plan": [{"op": "solve", "value": True}]}, revision="rev-1")
        self.write_request(request)
        pending = self.mail.take()
        self.assertEqual(set(pending), {"reqId", "op", "args", "ifRevision", "expiresAt"})
        self.assertEqual(pending["reqId"], request["reqId"])
        self.assertEqual(pending["op"], "edit")
        self.assertEqual(pending["args"], request["args"])
        self.assertEqual(pending["ifRevision"], "rev-1")
        self.assertEqual(pending["expiresAt"], request["expiresAt"])
        pending_text = json.dumps(pending, ensure_ascii=False)
        self.assertNotIn(request["token"], pending_text)
        self.assertNotIn(request["nonce"], pending_text)
        self.assertNotIn(self.session_data["sessionId"], pending_text)
        self.assertTrue((mailbox_dir(self.model) / "inbox" / ("req-" + request["reqId"] + ".json")).is_file())
        self.assertIsNone(self.mail.take(), "single flight: a second take before finish is empty")

        result = {"status": "applied", "revision": "rev-2", "applied": [{"op": "solve"}]}
        receipt = self.mail.finish(request["reqId"], result)
        self.assertEqual(receipt["v"], 1)
        self.assertEqual(receipt["reqId"], request["reqId"])
        self.assertEqual(receipt["nonce"], request["nonce"])
        self.assertEqual(receipt["sessionId"], self.session_data["sessionId"])
        self.assertEqual(receipt["requestDigest"], request_digest(request))
        self.assertEqual(receipt["status"], "applied")
        self.assertEqual(receipt["revision"], "rev-2")
        self.assertEqual(receipt["applied"], result["applied"])
        self.assertNotIn("token", receipt)
        self.assertEqual(self.receipt(request["reqId"]), receipt)
        self.assertFalse((mailbox_dir(self.model) / "inbox" / ("req-" + request["reqId"] + ".json")).exists())
        self.assertIsNone(self.mail.take())
        self.assertTrue((mailbox_dir(self.model) / "outbox" / ("res-" + request["reqId"] + ".json")).is_file())
        self.assert_model_untouched()

    def test_finish_strips_token_and_overrides_reserved_fields(self):
        request = self.envelope(op="snapshot", args={})
        self.write_request(request)
        self.mail.take()
        receipt = self.mail.finish(request["reqId"], {
            "status": "ok", "revision": "rev-1", "v": 99, "reqId": "evil",
            "nonce": "evil", "sessionId": "evil", "token": "leak", "requestDigest": "bad",
            "nested": {"ok": 1}, "preview": {"token": "pv-business-token"}, "errors": [],
        })
        self.assertEqual(receipt["v"], 1)
        self.assertEqual(receipt["reqId"], request["reqId"])
        self.assertEqual(receipt["nonce"], request["nonce"])
        self.assertEqual(receipt["sessionId"], self.session_data["sessionId"])
        self.assertEqual(receipt["requestDigest"], request_digest(request))
        self.assertNotIn("token", receipt)
        self.assertEqual(receipt["nested"], {"ok": 1})
        self.assertNotIn("token", receipt["nested"])
        self.assertEqual(receipt["preview"]["token"], "pv-business-token")
        self.assertNotIn(request["token"], result_json(receipt))

    def test_finish_is_idempotent_for_repeated_reply_and_rejects_unknown_req(self):
        request = self.envelope(op="edit", args={"plan": []}, revision="rev-1")
        self.write_request(request)
        self.mail.take()
        first = self.mail.finish(request["reqId"], {"status": "applied", "revision": "rev-2"})
        before = self.receipt_path(request["reqId"]).read_bytes()
        second = self.mail.finish(request["reqId"], {"status": "rejected", "errors": [{"code": "late"}]})
        self.assertEqual(second, first)
        self.assertEqual(self.receipt_path(request["reqId"]).read_bytes(), before)
        with self.assertRaises(ValueError):
            self.mail.finish("r-unknown", {"status": "ok"})
        with self.assertRaises(ValueError):
            self.mail.finish(request["reqId"] + "-other", {"status": "ok"})

    def test_finish_validates_result_json_and_leaves_request_pending_on_error(self):
        request = self.envelope(op="snapshot", args={})
        self.write_request(request)
        self.mail.take()
        for bad in ("not-an-object", [1, 2], None, 3):
            with self.subTest(bad=type(bad).__name__):
                with self.assertRaises(ValueError):
                    self.mail.finish(request["reqId"], bad)
        with self.assertRaises(ValueError):
            self.mail.finish(request["reqId"], {"status": "ok", "x": float("nan")})
        with self.assertRaises(ValueError):
            self.mail.finish(request["reqId"], {"status": "ok", "x": {1, 2}})
        self.assertFalse(self.receipt_path(request["reqId"]).exists())
        self.assertIsNone(self.mail.take(), "failed finish must not release single-flight")
        receipt = self.mail.finish(request["reqId"], {"status": "ok", "revision": "rev-1"})
        self.assertEqual(receipt["status"], "ok")

    def test_expired_request_is_answered_without_execution_and_next_is_taken(self):
        expired = self.envelope(op="snapshot", args={}, expires_at=now_ms() - 1000)
        self.write_request(expired)
        self.assertIsNone(self.mail.take())
        dead = self.receipt(expired["reqId"])
        self.assertEqual(dead["status"], "expired")
        self.assertIsNone(dead["revision"])
        self.assertEqual(dead["reqId"], expired["reqId"])
        self.assertEqual(dead["nonce"], expired["nonce"])
        self.assertEqual(dead["sessionId"], self.session_data["sessionId"])
        self.assertEqual(dead["requestDigest"], request_digest(expired))
        self.assertNotIn(expired["token"], result_json(dead))
        self.assertFalse((mailbox_dir(self.model) / "inbox" / ("req-" + expired["reqId"] + ".json")).exists())

        live_req = self.envelope(op="snapshot", args={}, expires_at=now_ms() + 5000)
        self.write_request(live_req)
        pending = self.mail.take()
        self.assertIsNotNone(pending)
        self.assertEqual(pending["reqId"], live_req["reqId"])
        self.mail.finish(live_req["reqId"], {"status": "ok", "revision": "rev-1"})
        self.assertEqual(self.receipt(live_req["reqId"])["status"], "ok")

    def test_excessive_future_expiry_is_rejected(self):
        request = self.envelope(op="snapshot", args={},
                                expires_at=now_ms() + MAX_TTL_MS + 30_000)
        self.write_request(request)
        self.assertIsNone(self.mail.take())
        receipt = self.receipt(request["reqId"])
        self.assertEqual(receipt["status"], "rejected")
        self.assertEqual(receipt["errors"][0]["path"], "expiresAt")
        self.assertEqual(receipt["errors"][0]["code"], "ttl")
        self.assertEqual(receipt["nonce"], request["nonce"])

    def test_wrong_session_or_token_is_ignored_without_receipt_and_does_not_block(self):
        wrong_session = self.envelope(op="snapshot", args={})
        wrong_session["sessionId"] = "sess_other"
        self.write_request(wrong_session)
        wrong_token = self.envelope(op="snapshot", args={})
        wrong_token["token"] = "x" * len(wrong_token["token"])
        self.write_request(wrong_token)
        self.assertIsNone(self.mail.take())
        self.assertFalse(self.receipt_path(wrong_session["reqId"]).exists())
        self.assertFalse(self.receipt_path(wrong_token["reqId"]).exists())
        self.assertTrue((mailbox_dir(self.model) / "inbox" / ("req-" + wrong_session["reqId"] + ".json")).is_file())
        good = self.envelope(op="snapshot", args={})
        self.write_request(good)
        pending = self.mail.take()
        self.assertEqual(pending["reqId"], good["reqId"])
        self.assertEqual(self.mail.take(), None)
        self.mail.finish(good["reqId"], {"status": "ok", "revision": "rev-1"})
        self.assertFalse(self.receipt_path(wrong_session["reqId"]).exists())

    def test_invalid_requests_are_rejected_with_structured_errors(self):
        cases = []
        a = self.envelope(op="snapshot", args={})
        a["op"] = "delete"
        cases.append((a, "op", "op"))
        b = self.envelope(op="snapshot", args={})
        b["bogus"] = 1
        cases.append((b, "fields", "unknown-field"))
        c = self.envelope(op="snapshot", args={})
        c.pop("args")
        cases.append((c, "args", "missing"))
        d = self.envelope(op="edit", args=[1], revision="rev-1")
        cases.append((d, "args", "type"))
        e = self.envelope(op="snapshot", args={})
        e["v"] = 2
        cases.append((e, "v", "version"))
        f = self.envelope(op="snapshot", args={}, revision=7)
        cases.append((f, "ifRevision", "type"))
        for request, path, code in cases:
            with self.subTest(code=code):
                self.write_request(request)
                self.assertIsNone(self.mail.take())
                receipt = self.receipt(request["reqId"])
                self.assertEqual(receipt["status"], "rejected")
                self.assertEqual(receipt["reqId"], request["reqId"])
                self.assertEqual(receipt["nonce"], request["nonce"])
                self.assertEqual(receipt["errors"][0]["path"], path)
                self.assertEqual(receipt["errors"][0]["code"], code)
                self.assertNotIn(request["token"], result_json(receipt))
                self.assertFalse((mailbox_dir(self.model) / "inbox" / ("req-" + request["reqId"] + ".json")).exists())
        # The rejected requests did not leave the mailbox stuck.
        good = self.envelope(op="snapshot", args={})
        self.write_request(good)
        self.assertIsNotNone(self.mail.take())

    def test_reqid_must_match_file_name(self):
        request = self.envelope(op="snapshot", args={}, req_id="r-kept")
        self.write_raw("r-file", request)
        self.assertIsNone(self.mail.take())
        receipt = self.receipt("r-file")
        self.assertEqual(receipt["status"], "rejected")
        self.assertEqual(receipt["reqId"], "r-file")
        self.assertEqual(receipt["nonce"], request["nonce"])
        self.assertEqual(receipt["errors"][0]["path"], "reqId")

    def test_oversize_request_is_rejected_before_take_and_gives_receipt(self):
        request = self.envelope(op="edit", args={"plan": [{"op": "solve", "value": True}]}, revision="rev-1")
        request["args"]["padding"] = "x" * (MAX_REQUEST_BYTES + 100)
        self.write_request(request)
        self.assertGreater((mailbox_dir(self.model) / "inbox" / ("req-" + request["reqId"] + ".json")).stat().st_size,
                           MAX_REQUEST_BYTES)
        self.assertIsNone(self.mail.take())
        receipt = self.receipt(request["reqId"])
        self.assertEqual(receipt["status"], "rejected")
        self.assertEqual(receipt["nonce"], request["nonce"])
        self.assertEqual(receipt["errors"][0]["code"], "too-large")
        self.assertFalse((mailbox_dir(self.model) / "inbox" / ("req-" + request["reqId"] + ".json")).exists())
        self.assertEqual(self.mail.take(), None)

    def test_oversize_receipt_is_refused_without_half_write_and_can_be_retried_smaller(self):
        request = self.envelope(op="snapshot", args={})
        self.write_request(request)
        self.mail.take()
        with self.assertRaises(ValueError):
            self.mail.finish(request["reqId"], {"status": "ok", "padding": "x" * (MAX_RECEIPT_BYTES + 100)})
        self.assertFalse(self.receipt_path(request["reqId"]).exists())
        self.assertIsNone(self.mail.take())
        receipt = self.mail.finish(request["reqId"], {"status": "ok", "revision": "rev-1"})
        self.assertEqual(receipt["revision"], "rev-1")

    def test_duplicate_retry_and_conflicting_body_never_reexecute(self):
        request = self.envelope(op="edit", args={"plan": [{"op": "solve", "value": True}]}, revision="rev-1")
        self.write_request(request)
        self.mail.take()
        self.assertEqual(self.mail.take(), None)
        # Same reqId re-arrives while the first execution is still in flight.
        conflicting = dict(request)
        conflicting["args"] = {"plan": [{"op": "solve", "value": False}]}
        self.write_request(conflicting)
        self.assertEqual(self.mail.take(), None)
        receipt = self.mail.finish(request["reqId"], {"status": "applied", "revision": "rev-2"})
        self.assertEqual(receipt["status"], "applied")
        before = self.receipt_path(request["reqId"]).read_bytes()

        # Identical retry and conflicting retry after the receipt exists are both
        # refused: original receipt is untouched and the duplicate inbox is dropped.
        self.write_request(request)
        self.assertIsNone(self.mail.take())
        self.assertEqual(self.receipt_path(request["reqId"]).read_bytes(), before)
        self.write_request(conflicting)
        self.assertIsNone(self.mail.take())
        self.assertEqual(self.receipt_path(request["reqId"]).read_bytes(), before)
        self.assertFalse((mailbox_dir(self.model) / "inbox" / ("req-" + request["reqId"] + ".json")).exists())
        fresh = self.envelope(op="snapshot", args={})
        self.write_request(fresh)
        self.assertEqual(self.mail.take()["reqId"], fresh["reqId"])

    def test_retry_with_extended_expiry_same_body_after_expired_is_not_reexecuted(self):
        request = self.envelope(op="snapshot", args={}, expires_at=now_ms() - 10)
        self.write_request(request)
        self.assertIsNone(self.mail.take())
        self.assertEqual(self.receipt(request["reqId"])["status"], "expired")
        retry = dict(request)
        retry["expiresAt"] = now_ms() + 5000
        self.write_request(retry)
        self.assertIsNone(self.mail.take())
        self.assertEqual(self.receipt(request["reqId"])["status"], "expired")

    def test_removed_receipt_still_blocks_same_and_conflicting_replay_by_tombstone(self):
        request = self.envelope(op="edit", args={"plan": [{"op": "solve", "value": True}]}, revision="rev-1")
        result = {"status": "applied", "revision": "rev-2", "payload": {"doc": {"big": "x" * 2000}}}
        self.write_request(request)
        self.mail.take()
        self.mail.finish(request["reqId"], result)
        tombstone_path = mailbox_dir(self.model) / "tombstones.json"
        tombstone = json.loads(tombstone_path.read_text("utf-8"))
        self.assertEqual(tombstone["sessionId"], self.session_data["sessionId"])
        self.assertEqual(tombstone["reqs"], {request["reqId"]: request_digest(request)})
        self.assertNotIn("big", tombstone_path.read_text("utf-8"), "tombstones must not contain snapshots")
        self.assertNotIn("payload", tombstone_path.read_text("utf-8"))
        # A client may remove the receipt after reading it; the tombstone must remain.
        self.receipt_path(request["reqId"]).unlink()
        self.write_request(request)
        self.assertIsNone(self.mail.take())
        refused = self.receipt(request["reqId"])
        self.assertEqual(refused["status"], "rejected")
        self.assertEqual(refused["nonce"], request["nonce"])
        self.assertEqual(refused["errors"][0]["code"], "req-already-handled")
        self.assertFalse((mailbox_dir(self.model) / "inbox" / ("req-" + request["reqId"] + ".json")).exists())

        # Conflicting reuse of a *different* reqId whose receipt was also removed.
        other = self.envelope(op="edit", args={"plan": [{"op": "solve", "value": True}]}, revision="rev-1")
        self.write_request(other)
        self.mail.take()
        self.mail.finish(other["reqId"], {"status": "applied", "revision": "rev-3"})
        self.receipt_path(other["reqId"]).unlink()
        conflicting = dict(other, args={"plan": [{"op": "solve", "value": False}]})
        conflicting["nonce"] = "n-conflict-" + uuid.uuid4().hex
        self.write_request(conflicting)
        self.assertIsNone(self.mail.take())
        rejected = self.receipt(other["reqId"])
        self.assertEqual(rejected["status"], "rejected")
        self.assertEqual(rejected["nonce"], conflicting["nonce"])
        self.assertEqual(rejected["errors"][0]["code"], "req-conflict")
        # Replaying the conflicting body again while a receipt exists is still refused.
        before = self.receipt_path(other["reqId"]).read_bytes()
        self.write_request(conflicting)
        self.assertIsNone(self.mail.take())
        self.assertEqual(self.receipt_path(other["reqId"]).read_bytes(), before)

    def test_tombstones_survive_outbox_pruning_and_block_replay_without_execution(self):
        requests = {}
        with mock.patch.object(mailbox_module, "MAX_OUTBOX_RECEIPTS", 2), \
                mock.patch.object(mailbox_module, "MAX_OUTBOX_BYTES", 20_000_000):
            for index in range(4):
                request = self.envelope(op="edit", args={
                    "plan": [{"op": "solve", "value": True}], "pad": "x" * 300,
                }, revision="rev-1")
                requests[index] = request
                self.write_request(request)
                self.mail.take()
                self.mail.finish(request["reqId"], {
                    "status": "applied", "revision": "rev-" + str(index + 2),
                    "payload": {"doc": {"pad": "y" * 600}},
                })
        outbox_names = sorted(p.name for p in (mailbox_dir(self.model) / "outbox").iterdir())
        self.assertEqual(outbox_names, sorted("res-" + requests[i]["reqId"] + ".json" for i in (2, 3)))
        self.assertFalse(self.receipt_path(requests[0]["reqId"]).exists())
        tombstone_path = mailbox_dir(self.model) / "tombstones.json"
        tombstone = json.loads(tombstone_path.read_text("utf-8"))
        self.assertEqual(set(tombstone["reqs"]), {requests[i]["reqId"] for i in range(4)})
        self.assertLess(tombstone_path.stat().st_size, 4096, "tombstones must stay lightweight")
        raw_tombstone = tombstone_path.read_text("utf-8")
        self.assertNotIn("payload", raw_tombstone)
        self.assertNotIn("doc", raw_tombstone)

        # Pruned receipt: same-body retry must not be taken or executed again.
        self.write_request(requests[0])
        self.assertIsNone(self.mail.take())
        refused = self.receipt(requests[0]["reqId"])
        self.assertEqual(refused["status"], "rejected")
        self.assertEqual(refused["errors"][0]["code"], "req-already-handled")
        # Pruned receipt: a different body under the same reqId is a conflict.
        conflict = dict(requests[1], args={"plan": [{"op": "solve", "value": False}]})
        self.write_request(conflict)
        self.assertIsNone(self.mail.take())
        refused = self.receipt(requests[1]["reqId"])
        self.assertEqual(refused["status"], "rejected")
        self.assertEqual(refused["errors"][0]["code"], "req-conflict")
        # A new reqId is still accepted normally.
        fresh = self.envelope(op="snapshot", args={})
        self.write_request(fresh)
        self.assertEqual(self.mail.take()["reqId"], fresh["reqId"])


    def test_outbox_receipts_are_count_bounded_and_old_ones_dropped(self):
        def exchange(index):
            request = self.envelope(op="snapshot", args={})
            self.write_request(request)
            self.mail.take()
            self.mail.finish(request["reqId"], {"status": "ok", "revision": "rev-" + str(index)})
            return request["reqId"]
        with mock.patch.object(mailbox_module, "MAX_OUTBOX_RECEIPTS", 2), \
                mock.patch.object(mailbox_module, "MAX_OUTBOX_BYTES", 10_000_000):
            ids = [exchange(index) for index in range(4)]
        outbox = mailbox_dir(self.model) / "outbox"
        self.assertEqual(sorted(p.name for p in outbox.iterdir()),
                         sorted(["res-" + req_id + ".json" for req_id in ids[-2:]]))
        self.assertEqual(self.receipt(ids[-1])["status"], "ok")
        self.assertIsNone(self.receipt(ids[0]))
        self.assertLessEqual(len(self.mail._done), 2)
        self.assertEqual(list((mailbox_dir(self.model) / "inbox").iterdir()), [])

    def test_outbox_total_bytes_cap_keeps_newest_large_receipts(self):
        def exchange(index):
            request = self.envelope(op="snapshot", args={})
            self.write_request(request)
            self.mail.take()
            self.mail.finish(request["reqId"], {"status": "applied", "revision": "rev-" + str(index),
                                              "padding": "x" * 400})
            return request["reqId"]
        with mock.patch.object(mailbox_module, "MAX_OUTBOX_RECEIPTS", 100), \
                mock.patch.object(mailbox_module, "MAX_OUTBOX_BYTES", 900):
            ids = [exchange(index) for index in range(3)]
        names = sorted(p.name for p in (mailbox_dir(self.model) / "outbox").iterdir())
        self.assertEqual(names, ["res-" + ids[-1] + ".json"])
        self.assertEqual(self.receipt(ids[-1])["status"], "applied")
        self.assertIsNone(self.receipt(ids[0]))

    def test_outbox_receipts_age_out_while_fresh_ones_survive(self):
        first = self.envelope(op="snapshot", args={})
        self.write_request(first)
        self.mail.take()
        self.mail.finish(first["reqId"], {"status": "ok", "revision": "rev-old"})
        old_receipt = self.receipt_path(first["reqId"])
        old = time.time() - 30
        os.utime(old_receipt, (old, old))
        second = self.envelope(op="snapshot", args={})
        with mock.patch.object(mailbox_module, "RECEIPT_RETENTION_MS", 5000):
            self.write_request(second)
            self.mail.take()
            self.mail.finish(second["reqId"], {"status": "ok", "revision": "rev-new"})
        self.assertFalse(old_receipt.exists())
        self.assertEqual(self.receipt(second["reqId"])["revision"], "rev-new")

    def test_malformed_json_and_unknown_files_are_ignored_or_removed_safely(self):
        inbox = mailbox_dir(self.model) / "inbox"
        (inbox / "notes.txt").write_text("not a request", encoding="utf-8")
        bad = self.write_raw("r-bad", "{not json")
        duplicate = self.write_raw("r-dup", '{"v":1,"v":1}')
        self.assertIsNone(self.mail.take())
        self.assertFalse(bad.exists())
        self.assertFalse(duplicate.exists())
        self.assertTrue((inbox / "notes.txt").is_file())
        self.assertFalse(self.receipt_path("r-bad").exists())
        good = self.envelope(op="snapshot", args={})
        self.write_request(good)
        self.assertEqual(self.mail.take()["reqId"], good["reqId"])

    def test_request_symlink_is_not_followed(self):
        target = self.tmp / "outside-request.json"
        request = self.envelope(op="snapshot", args={})
        target.write_bytes(json.dumps(request).encode("utf-8"))
        inbox = mailbox_dir(self.model) / "inbox"
        link = inbox / ("req-" + request["reqId"] + ".json")
        try:
            os.symlink(target, link)
        except (OSError, NotImplementedError):
            self.skipTest("symlink creation is not permitted on this platform")
        self.assertIsNone(self.mail.take())
        self.assertFalse(self.receipt_path(request["reqId"]).exists())
        self.assertEqual(json.loads(target.read_text("utf-8")), request)
        good = self.envelope(op="snapshot", args={})
        self.write_request(good)
        self.assertEqual(self.mail.take()["reqId"], good["reqId"])


class MailboxCloseTests(MailboxCase):
    def test_close_clears_current_session_only_and_is_idempotent(self):
        self.mail.open()
        applied = self.envelope(op="snapshot", args={})
        self.write_request(applied)
        self.mail.take()
        self.mail.finish(applied["reqId"], {"status": "ok", "revision": "rev-1"})
        pending = self.envelope(op="snapshot", args={})
        self.write_request(pending)
        self.mail.take()
        root = mailbox_dir(self.model)
        self.assertTrue((root / "tombstones.json").is_file())
        self.mail.close()
        self.assertFalse((root / "session.json").exists())
        self.assertFalse((root / "tombstones.json").exists())
        self.assertEqual(list((root / "inbox").iterdir()), [])
        self.assertEqual(list((root / "outbox").iterdir()), [])
        self.assertIsNone(self.mail.take())
        self.mail.close()
        self.assert_model_untouched()

    def test_close_does_not_touch_a_newer_sessions_files_or_session_json(self):
        self.mail.open()
        old = self.envelope(op="snapshot", args={})
        self.write_request(old)
        self.mail.take()
        root = mailbox_dir(self.model)
        new_session = {"v": 1, "sessionId": "sess_newer", "token": "t" * 40}
        (root / "session.json").write_text(json.dumps(new_session), encoding="utf-8")
        (root / "inbox" / "req-r-newer.json").write_text(json.dumps({
            "v": 1, "sessionId": "sess_newer", "token": "t" * 40, "reqId": "r-newer",
            "nonce": "n", "ifRevision": None, "expiresAt": now_ms() + 5000,
            "op": "snapshot", "args": {},
        }), encoding="utf-8")
        (root / "outbox" / "res-r-newer.json").write_text('{"v":1,"sessionId":"sess_newer"}', encoding="utf-8")
        self.mail.close()
        self.assertTrue((root / "session.json").is_file())
        self.assertEqual(self.session()["sessionId"], "sess_newer")
        self.assertTrue((root / "inbox" / "req-r-newer.json").is_file())
        self.assertTrue((root / "outbox" / "res-r-newer.json").is_file())
        # The old session's own request was removed.
        self.assertFalse((root / "inbox" / ("req-" + old["reqId"] + ".json")).exists())
        self.assertIsNone(self.mail.take())

    def test_reopen_rotates_session_and_discards_old_pending_mail(self):
        self.mail.open()
        first = self.session()
        old = self.envelope(op="snapshot", args={})
        self.write_request(old)
        self.mail.take()
        second = Mailbox(self.model)
        self.addCleanup(self._close_quietly, second)
        second.open()
        rotated = self.session()
        self.assertNotEqual(rotated["sessionId"], first["sessionId"])
        self.assertNotEqual(rotated["token"], first["token"])
        root = mailbox_dir(self.model)
        self.assertFalse((root / "inbox" / ("req-" + old["reqId"] + ".json")).exists())
        self.assertEqual(list((root / "outbox").iterdir()), [])
        # The old instance cannot take new mail or erase the newer session.
        old_again = self.envelope(op="snapshot", args={})
        self.write_request(old_again)
        self.assertIsNone(self.mail.take())
        self.mail.close()
        self.assertTrue((root / "session.json").is_file())
        self.assertEqual(self.session()["sessionId"], rotated["sessionId"])
        pending = second.take()
        self.assertEqual(pending["reqId"], old_again["reqId"])
        second.finish(pending["reqId"], {"status": "ok", "revision": "rev-1"})


# ---- skill client: scripts/variai_live.py ----------------------------------


class AppThread(threading.Thread):
    """Tiny in-process stand-in for the native app: take once, reply once."""

    def __init__(self, mailbox, responder, delay=0.0):
        super().__init__(daemon=True)
        self.mailbox = mailbox
        self.responder = responder
        self.delay = delay
        self.seen = []
        self.error = None

    def run(self):
        try:
            if self.delay:
                time.sleep(self.delay)
            deadline = time.monotonic() + 6.0
            while time.monotonic() < deadline:
                request = self.mailbox.take()
                if request is not None:
                    self.seen.append(request)
                    result = self.responder(request)
                    self.mailbox.finish(request["reqId"], result)
                    return
                time.sleep(0.01)
        except Exception as exc:  # surfaced by the test after join
            self.error = exc


class LiveClientCase(MailboxCase):
    def setUp(self):
        super().setUp()
        self.mail.open()

    def run_app(self, responder, delay=0.0):
        thread = AppThread(self.mail, responder, delay=delay)
        thread.start()
        self.addCleanup(thread.join, 2.0)
        return thread

    def run_main(self, argv):
        out = io.StringIO()
        with redirect_stdout(out):
            rc = live.main(argv)
        text = out.getvalue().strip()
        self.assertTrue(text, "client must print one JSON object")
        data = json.loads(text)
        self.assertIsInstance(data, dict)
        return rc, data, text

    def args_file(self, value, name="args.json"):
        path = self.tmp / name
        path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        return path

    def assert_no_secrets(self, text, request=None):
        session = self.session()
        self.assertNotIn(session["token"], text)
        self.assertNotIn(session["sessionId"], text)
        if request is not None:
            self.assertNotIn(request["nonce"], text)

    def test_make_publish_read_and_clean_snapshot_output(self):
        request = live.make_request(self.model, "snapshot", {})
        self.assertEqual(request["v"], 1)
        self.assertEqual(request["sessionId"], self.session()["sessionId"])
        self.assertEqual(request["token"], self.session()["token"])
        self.assertEqual(request["op"], "snapshot")
        self.assertIsNone(request["ifRevision"])
        self.assertEqual(request["args"], {})
        self.assertIsInstance(request["expiresAt"], int)
        self.assertGreater(request["expiresAt"], now_ms())
        live.publish_request(self.model, request)
        pending = self.mail.take()
        self.assertEqual(pending["reqId"], request["reqId"])
        self.assertEqual(pending["args"], {})
        result = snapshot_result("rev-1")
        receipts = self.mail.finish(request["reqId"], result)
        raw = live.read_receipt(self.model, request)
        self.assertEqual(raw, receipts)
        clean = live.clean_output(raw, "snapshot")
        self.assertIs(clean["ok"], True)
        self.assertEqual(clean["status"], "ok")
        self.assertEqual(clean["op"], "snapshot")
        self.assertEqual(clean["reqId"], request["reqId"])
        self.assertEqual(clean["revision"], "rev-1")
        self.assertEqual(clean["doc"], result["doc"])
        self.assertEqual(clean["layout"], result["layout"])
        self.assert_no_secrets(json.dumps(clean, ensure_ascii=False), request)
        for key in ("v", "nonce", "sessionId", "requestDigest", "token"):
            self.assertNotIn(key, clean)
        self.assert_model_untouched()

    def test_send_request_works_without_an_existing_model_file(self):
        ghost = self.tmp / "virtual-model" / "Ghost.json"
        mailbox = Mailbox(ghost)
        self.addCleanup(self._close_quietly, mailbox)
        mailbox.open()
        thread = AppThread(mailbox, lambda request: snapshot_result("rev-ghost"))
        thread.start()
        self.addCleanup(thread.join, 2.0)
        out = live.send_request(ghost, "snapshot", {}, timeout=3.0)
        thread.join(2.0)
        self.assertFalse(thread.is_alive())
        self.assertIsNone(thread.error)
        self.assertIs(out["ok"], True)
        self.assertEqual(out["revision"], "rev-ghost")
        self.assertFalse(ghost.exists(), "client must only hash the path, never create the model")
        self.assertFalse(ghost.parent.exists())

    def test_send_request_blocks_until_background_app_replies(self):
        plan = [{"op": "solve", "value": True}]
        thread = self.run_app(lambda request: {"status": "applied", "revision": "rev-2",
                                               "applied": [{"op": "solve"}]})
        out = live.send_request(self.model, "edit", {"plan": plan, "layout": {"positions": {}}},
                                revision="rev-1", timeout=3.0)
        thread.join(2.0)
        self.assertFalse(thread.is_alive())
        self.assertIsNone(thread.error)
        self.assertEqual(len(thread.seen), 1)
        seen = thread.seen[0]
        self.assertEqual(seen["op"], "edit")
        self.assertEqual(seen["ifRevision"], "rev-1")
        self.assertEqual(seen["args"], {"plan": plan, "layout": {"positions": {}}})
        self.assertIs(out["ok"], True)
        self.assertEqual(out["status"], "applied")
        self.assertEqual(out["revision"], "rev-2")
        self.assertNotIn("sessionId", out)
        self.assertNotIn("nonce", out)
        self.assert_model_untouched()

    def test_cli_snapshot_and_edit_print_one_json_and_exit_zero(self):
        thread = self.run_app(lambda request: snapshot_result("rev-1"))
        rc, data, text = self.run_main(["snapshot", str(self.model), "--timeout", "3"])
        thread.join(2.0)
        self.assertEqual(rc, 0)
        self.assertIs(data["ok"], True)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["revision"], "rev-1")
        self.assertEqual(data["op"], "snapshot")
        self.assertEqual(data["doc"], snapshot_result()["doc"])
        self.assert_no_secrets(text)
        self.assert_model_untouched()

        args = self.args_file({"plan": [{"op": "solve", "value": True}],
                               "layout": {"positions": {}}}, "edit-args.json")
        thread = self.run_app(lambda request: {"status": "applied", "revision": "rev-2"})
        rc, data, text = self.run_main([
            "edit", str(self.model), "--revision", "rev-1", "--request", str(args),
            "--timeout", "3",
        ])
        thread.join(2.0)
        self.assertEqual(rc, 0)
        self.assertIs(data["ok"], True)
        self.assertEqual(data["op"], "edit")
        self.assertEqual(data["status"], "applied")
        self.assertEqual(data["revision"], "rev-2")
        self.assertEqual(thread.seen[0]["args"], {"plan": [{"op": "solve", "value": True}],
                                                 "layout": {"positions": {}}})
        self.assertEqual(thread.seen[0]["ifRevision"], "rev-1")
        self.assert_no_secrets(text)
        self.assert_model_untouched()

    def test_insert_preview_and_apply_flattened_args(self):
        flat = {"path": ["sub"], "moduleId": "mod_test", "name": "inst", "version": 1,
                "bindings": {"p_in": "x"}, "layout": {"positions": {}}}
        preview_args = self.args_file(flat, "preview.json")
        thread = self.run_app(lambda request: {"status": "ok", "revision": "rev-1",
                                               "preview": {"token": "tok", "canApply": True}})
        rc, data, text = self.run_main([
            "insert.preview", str(self.model), "--request", str(preview_args), "--timeout", "3",
        ])
        thread.join(2.0)
        self.assertEqual(rc, 0)
        self.assertEqual(thread.seen[0]["op"], "insert.preview")
        self.assertIsNone(thread.seen[0]["ifRevision"])
        self.assertEqual(thread.seen[0]["args"], flat)
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["preview"]["token"], "tok")
        self.assert_no_secrets(text)

        applied = dict(flat, expected="tok")
        apply_args = self.args_file(applied, "apply.json")
        thread = self.run_app(lambda request: {"status": "applied", "revision": "rev-2",
                                               "handle": "h-1", "instance": {"name": "inst"}})
        rc, data, text = self.run_main([
            "insert.apply", str(self.model), "--revision", "rev-1",
            "--request", str(apply_args), "--timeout", "3",
        ])
        thread.join(2.0)
        self.assertEqual(rc, 0)
        self.assertEqual(thread.seen[0]["op"], "insert.apply")
        self.assertEqual(thread.seen[0]["ifRevision"], "rev-1")
        self.assertEqual(thread.seen[0]["args"], applied)
        self.assertEqual(data["status"], "applied")
        self.assertEqual(data["handle"], "h-1")
        self.assertEqual(data["instance"], {"name": "inst"})
        self.assert_no_secrets(text)

    def test_business_failure_status_exits_one_without_retrying_or_new_reqid(self):
        thread = self.run_app(lambda request: {
            "status": "stale", "revision": "rev-9",
            "errors": [{"path": "", "code": "stale", "message": "revision moved"}],
            "doc": snapshot_result("rev-9")["doc"],
        })
        args = self.args_file({"plan": [{"op": "solve", "value": True}]})
        rc, data, text = self.run_main([
            "edit", str(self.model), "--revision", "rev-1", "--request", str(args),
            "--timeout", "3",
        ])
        thread.join(2.0)
        self.assertEqual(rc, 1)
        self.assertIs(data["ok"], False)
        self.assertEqual(data["status"], "stale")
        self.assertEqual(data["revision"], "rev-9")
        self.assertEqual(data["errors"][0]["code"], "stale")
        self.assertEqual(len(thread.seen), 1)
        self.assertEqual(list((mailbox_dir(self.model) / "inbox").iterdir()), [])
        self.assert_no_secrets(text)
        self.assertEqual(self.receipt(thread.seen[0]["reqId"])["status"], "stale")

    def test_no_session_fails_safely_and_never_writes_the_model_or_offline_files(self):
        other = self.models / "Unopened.json"
        other.write_bytes(self.model_bytes)
        root = mailbox_dir(other)
        self.assertFalse(root.exists())
        rc, data, text = self.run_main(["snapshot", str(other), "--timeout", "0.2"])
        self.assertEqual(rc, 1)
        self.assertIs(data["ok"], False)
        self.assertEqual(data["status"], "no-session")
        self.assertIn("实时", data["error"])
        self.assertFalse(root.exists())
        self.assertEqual(other.read_bytes(), self.model_bytes)
        self.assertEqual(self.model.read_bytes(), self.model_bytes)

    def test_usage_errors_exit_two_before_touching_the_mailbox(self):
        root = mailbox_dir(self.model)
        before = sorted(p.relative_to(root).as_posix() for p in root.rglob("*"))
        bad_json = self.tmp / "bad.json"
        bad_json.write_text("[1, 2, 3]", encoding="utf-8")
        rc, data, text = self.run_main([
            "edit", str(self.model), "--revision", "rev-1", "--request", str(bad_json),
            "--timeout", "0.1",
        ])
        self.assertEqual(rc, 2)
        self.assertIs(data["ok"], False)
        self.assertEqual(data["status"], "usage")
        missing = self.tmp / "missing-args.json"
        rc, data, _ = self.run_main([
            "edit", str(self.model), "--revision", "rev-1", "--request", str(missing),
        ])
        self.assertEqual(rc, 2)
        # Oversize args are refused locally before any request is written.
        huge = self.args_file({"plan": [], "pad": "x" * (MAX_REQUEST_BYTES + 100)}, "huge.json")
        rc, data, _ = self.run_main([
            "edit", str(self.model), "--revision", "rev-1", "--request", str(huge),
            "--timeout", "0.1",
        ])
        self.assertEqual(rc, 2)
        after = sorted(p.relative_to(root).as_posix() for p in root.rglob("*"))
        self.assertEqual(after, before)
        self.assert_model_untouched()

    def test_timeout_republishes_same_reqid_then_reports_without_fallback(self):
        started = time.monotonic()
        out = live.send_request(self.model, "edit", {"plan": [{"op": "solve", "value": True}]},
                                revision="rev-1", timeout=0.25, ttl_ms=5000)
        elapsed = time.monotonic() - started
        self.assertIs(out["ok"], False)
        self.assertEqual(out["status"], "timeout")
        self.assertIn("error", out)
        self.assertEqual(out["op"], "edit")
        req_id = out["reqId"]
        inbox = mailbox_dir(self.model) / "inbox"
        files = sorted(p.name for p in inbox.iterdir())
        self.assertEqual(files, ["req-" + req_id + ".json"], "timeout must retry the same reqId only")
        self.assertFalse((mailbox_dir(self.model) / "outbox" / ("res-" + req_id + ".json")).exists())
        self.assertLess(elapsed, 3.0)
        self.assert_model_untouched()

    def test_timeout_retry_picks_up_a_receipt_that_arrives_during_the_retry_window(self):
        args = self.args_file({"plan": [{"op": "solve", "value": True}]})
        thread = self.run_app(lambda request: {"status": "applied", "revision": "rev-2"}, delay=0.5)
        out = live.send_request(self.model, "edit", {"plan": [{"op": "solve", "value": True}]},
                                revision="rev-1", timeout=0.25, ttl_ms=5000)
        thread.join(2.0)
        self.assertFalse(thread.is_alive())
        self.assertIsNone(thread.error)
        self.assertEqual(len(thread.seen), 1)
        self.assertIs(out["ok"], True)
        self.assertEqual(out["status"], "applied")
        self.assertEqual(out["revision"], "rev-2")
        self.assertEqual(out["reqId"], thread.seen[0]["reqId"])
        self.assertEqual(args.read_text("utf-8"), json.dumps({"plan": [{"op": "solve", "value": True}]}))

    def test_session_loss_stops_promptly_and_never_replays_to_a_new_session(self):
        closer = threading.Thread(target=lambda: (time.sleep(0.15), self.mail.close()), daemon=True)
        closer.start()
        started = time.monotonic()
        out = live.send_request(self.model, "snapshot", {}, timeout=1.5, ttl_ms=5000)
        elapsed = time.monotonic() - started
        closer.join(2.0)
        self.assertIs(out["ok"], False)
        self.assertEqual(out["status"], "session-lost")
        self.assertIn("error", out)
        self.assertLess(elapsed, 1.0, "must stop when the session disappears, not wait for timeout")
        self.assertEqual(list((mailbox_dir(self.model) / "inbox").iterdir()), [])
        self.assertEqual(list((mailbox_dir(self.model) / "outbox").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
