"""Native-only AI live-canvas session: boot/authorization state and routes.

The native window drives this module through the listener-free LocalTransport.
It owns the page boot id, the per-model mailbox authorization, one claimed
request/prepare at a time, trusted undo/redo handles (inside LiveCommands) and
the receipt/`lastApplied` bridge.  It never touches the model file, the
layout sidecar, the network, a process or the ordinary `serve` handler.
"""

from __future__ import annotations

import copy
import hashlib
import json
import secrets
import time

AI_PREFIX = "/api/ai/"
AI_BODY_LIMIT = 4 * 1024 * 1024
AI_REPLY_PATH = "/api/ai/reply"
# The mailbox allows a 16 MiB receipt; the page POST carrying a snapshot reply
# needs headroom for JSON framing/identity fields (other AI POSTs stay at 4 MiB).
AI_REPLY_BODY_LIMIT = 20 * 1024 * 1024
AI_STATUS_PATH = "/api/ai/status"
AI_POST_PATHS = frozenset({
    "/api/ai/next",
    "/api/ai/plan/prepare",
    "/api/ai/plan/commit",
    "/api/ai/history/restore",
    "/api/ai/reply",
})
REPLY_STATUSES = frozenset({"applied", "ok", "busy", "stale", "expired", "rejected"})
_RESERVED_REPLY_FIELDS = ("v", "reqId", "nonce", "sessionId", "token", "handle")


def _error(status, code, message, path=""):
    return {
        "ok": False,
        "status": status,
        "errors": [{"path": path, "code": code, "message": message}],
    }


def _new_boot_id():
    return "boot_" + secrets.token_hex(16)


def is_ai_path(target):
    """Whether a request target belongs to the native AI route family."""
    try:
        path = str(target or "").split("?", 1)[0]
    except Exception:
        return False
    return path.startswith(AI_PREFIX)


class LiveSession:
    """One native window/model boot of the live-canvas protocol.

    ``mailbox_factory``/``commands_factory``/``now`` are injectable so the
    route, lifecycle and idempotency rules can be tested without a real
    mailbox, editor engine or wall clock.
    """

    def __init__(self, state, *, mailbox_factory=None, commands_factory=None, now=None):
        self.state = state
        self._mailbox_factory = mailbox_factory
        self._commands_factory = commands_factory
        self._now = now if callable(now) else time.time
        self.boot_id = _new_boot_id()
        self.enabled = False
        self.generation = 0
        self.mailbox = None
        self._commands = None
        self._current = None
        self._prepared = None
        self._commits = {}
        self._finished = {}
        self._last_applied = None
        self._closed = False

    # -- lifecycle ---------------------------------------------------------

    def status(self):
        return {"ok": True, "bootId": self.boot_id, "enabled": bool(self.enabled)}

    @property
    def last_applied(self):
        return copy.deepcopy(self._last_applied)

    def set_enabled(self, enabled):
        """Toggle the single-model authorization.  Only NativeSession calls this."""
        if self._closed:
            raise ValueError("AI 实时协作会话已关闭")
        wanted = bool(enabled)
        if wanted == self.enabled:
            return self.status()
        if wanted:
            mailbox = self._make_mailbox()
            mailbox.open()
            self.mailbox = mailbox
            self.enabled = True
            self._finished.clear()
            return self.status()
        self._revoke(clear_history=False)
        return self.status()

    def on_homepage(self):
        """A trusted native homepage load: rotate boot and revoke everything."""
        self._revoke(clear_history=True)
        self.boot_id = _new_boot_id()
        self._closed = False

    def set_generation(self, generation):
        """Bind this session to the native model generation; a change revokes."""
        if type(generation) is not int:
            return
        if generation == self.generation:
            return
        self._revoke(clear_history=True)
        self.generation = generation
        self.boot_id = _new_boot_id()
        self._closed = False

    def close(self):
        if self._closed:
            return
        self._revoke(clear_history=True)
        self.boot_id = _new_boot_id()
        self._closed = True

    def _revoke(self, *, clear_history):
        self._discard_prepared()
        self._current = None
        self._prepared = None
        self._finished.clear()
        self._close_mailbox()
        self.enabled = False
        if clear_history:
            self._commands = None
            self._last_applied = None
            self._commits.clear()
        else:
            # A disabled authorization leaves trusted undo/redo handles and the
            # recent applied marker and committed facts intact for the same boot.
            if self._commands is not None:
                try:
                    self._commands.discard()
                except Exception:
                    pass

    def _make_mailbox(self):
        if self._mailbox_factory is not None:
            return self._mailbox_factory(self.state.path)
        from desktop.ai_mailbox import Mailbox
        return Mailbox(self.state.path)

    def _close_mailbox(self):
        mailbox = self.mailbox
        self.mailbox = None
        if mailbox is not None:
            try:
                mailbox.close()
            except Exception:
                pass

    def _engine(self):
        if self._commands is None:
            if self._commands_factory is not None:
                self._commands = self._commands_factory(self.state)
            else:
                from desktop.ai_commands import LiveCommands
                self._commands = LiveCommands(self.state)
        return self._commands

    def _discard_prepared(self):
        if self._commands is not None:
            try:
                self._commands.discard()
            except Exception:
                pass
        self._prepared = None

    # -- route dispatch ----------------------------------------------------

    def handle(self, method, target, payload=None, *, before_take=None):
        """Answer one already-gated /api/ai/* request with a JSON object.

        All business failures use HTTP 200 at the transport layer with
        {ok:false,status,errors}; no token or mailbox secret is ever returned.

        ``before_take`` is an optional per-call hook for ``next`` only.  Once
        fields, boot, enabled and any claimed-current redelivery have been
        settled, and before ``mailbox.take``, a truthy return holds the queue
        and answers the normal idle shape with ``refreshNeeded`` so the page
        can refresh the catalog first.  It is never stored on the session.
        """
        path = str(target or "").split("?", 1)[0]
        method = str(method or "").upper()
        if method == "GET":
            if path == AI_STATUS_PATH:
                return self.status()
            return _error("rejected", "method", "不支持的 AI 状态请求")
        if method != "POST":
            return _error("rejected", "method", "只支持 GET 状态与 POST 操作")
        if path not in AI_POST_PATHS:
            return _error("rejected", "unknown-route", "未知的 AI 实时协作路由")
        suffix = path[len(AI_PREFIX):]
        if suffix == "next":
            return self._next(payload, before_take=before_take)
        if suffix == "plan/prepare":
            return self._prepare(payload)
        if suffix == "plan/commit":
            return self._commit(payload)
        if suffix == "history/restore":
            return self._restore(payload)
        return self._reply(payload)

    @staticmethod
    def _fields(payload, expected):
        if not isinstance(payload, dict):
            return _error("rejected", "body", "请求体必须是 JSON 对象")
        if set(payload.keys()) != set(expected):
            return _error("rejected", "fields", "请求字段不符合该路由的约定")
        return None

    def _boot_error(self, payload):
        if self._closed:
            return _error("stale", "closed", "AI 实时协作会话已关闭，请重新打开模型")
        if payload.get("bootId") != self.boot_id:
            return _error("stale", "stale-boot", "页面会话已失效，请重新加载页面", "bootId")
        return None

    def _enabled_error(self, payload):
        boot = self._boot_error(payload)
        if boot is not None:
            return boot
        if not self.enabled or self.mailbox is None:
            return _error("stale", "disabled", "AI 实时协作未开启", "bootId")
        return None

    @staticmethod
    def _nonempty_str(value):
        return isinstance(value, str) and len(value) > 0

    def _now_ms(self):
        return float(self._now()) * 1000.0

    def _expired(self, request):
        expires = request.get("expiresAt") if isinstance(request, dict) else None
        if type(expires) not in (int, float) or isinstance(expires, bool):
            return True
        return self._now_ms() >= float(expires)

    def _current_identity_error(self, req_id):
        current = self._current
        if current is None:
            return _error("stale", "not-current", "没有已领取的当前请求，可能已失效或已回复", "reqId")
        if current.get("reqId") != req_id:
            return _error("stale", "not-current", "请求序号不是当前已领取的请求", "reqId")
        return None

    def _expiry_error(self):
        if self._current is not None and self._expired(self._current):
            return _error("expired", "expired", "请求已过期，未执行", "reqId")
        return None

    def _commit_record(self, req_id):
        return self._commits.get(req_id)

    def _remember_commit(self, req_id, record):
        """Committed facts win over later expiry; keep a small bounded cache."""
        self._commits[req_id] = record
        while len(self._commits) > 8:
            self._commits.pop(next(iter(self._commits)))

    @staticmethod
    def _digest(value):
        canonical = LiveSession._canonical(value)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    # -- routes ------------------------------------------------------------

    def _next(self, payload, *, before_take=None):
        invalid = self._fields(payload, ("bootId",))
        if invalid is not None:
            return invalid
        if not self._nonempty_str(payload.get("bootId")):
            return _error("rejected", "bootId", "bootId 必须是非空字符串", "bootId")
        guard = self._enabled_error(payload)
        if guard is not None:
            return guard
        if self._current is not None:
            # Re-deliver the claimed request until the page replies: a lost
            # next/commit response is recovered by asking next again.  An
            # expired claim is released first so it can never block a later
            # snapshot forever.
            if not self._expired(self._current):
                return {"ok": True, "request": copy.deepcopy(self._current)}
            self._release_expired_current()
            if self._current is not None:
                return {"ok": True, "request": None}
        if before_take is not None and before_take():
            # Per-call hold: refresh the catalog before this queued request is
            # claimed.  Nothing is taken, claimed or prepared on this reply.
            return {"ok": True, "request": None, "refreshNeeded": True}
        try:
            request = self.mailbox.take()
        except (ValueError, OSError) as exc:
            return _error("rejected", "mailbox", "无法读取信箱: " + str(exc))
        if request is None:
            return {"ok": True, "request": None}
        if not isinstance(request, dict) or not self._nonempty_str(request.get("reqId")):
            return _error("rejected", "mailbox", "信箱请求格式无效")
        self._current = copy.deepcopy(request)
        self._prepared = None
        return {"ok": True, "request": request}

    def _prepare(self, payload):
        invalid = self._fields(payload, ("bootId", "reqId", "epoch"))
        if invalid is not None:
            return invalid
        if not self._nonempty_str(payload.get("reqId")):
            return _error("rejected", "reqId", "reqId 必须是非空字符串", "reqId")
        if type(payload.get("epoch")) is not int:
            return _error("rejected", "epoch", "epoch 必须是整数", "epoch")
        boot = self._boot_error(payload)
        if boot is not None:
            return boot
        # A commit is a fact: a retried prepare for the same request replays the
        # cached prepare envelope instead of failing after expiry / switch-off.
        committed = self._commit_record(payload["reqId"])
        if committed is not None:
            cached = {"ok": True, "prepareId": committed["prepareId"],
                      "payload": copy.deepcopy(committed["result"].get("payload"))}
            if "layout" in committed:
                cached["layout"] = copy.deepcopy(committed["layout"])
            return cached
        guard = self._enabled_error(payload)
        if guard is not None:
            return guard
        current_error = self._current_identity_error(payload["reqId"])
        if current_error is not None:
            return current_error
        expiry = self._expiry_error()
        if expiry is not None:
            return expiry
        op = self._current.get("op")
        if op not in ("edit", "insert.apply", "insert.preview"):
            return _error("rejected", "op", "该请求类型不支持预检", "op")
        try:
            result = self._engine().prepare(op, self._current.get("args"), payload.get("epoch"))
        except Exception as exc:
            return _error("rejected", "prepare-failed", "预检失败: " + str(exc))
        if not isinstance(result, dict):
            return _error("rejected", "prepare-failed", "预检没有返回有效结果")
        if result.get("ok") is True:
            prepare_id = result.get("prepareId")
            if op in ("edit", "insert.apply"):
                if not self._nonempty_str(prepare_id):
                    return _error("rejected", "prepare-failed", "预检没有返回 prepareId")
                self._prepared = {
                    "reqId": payload["reqId"],
                    "prepareId": prepare_id,
                    "epoch": payload["epoch"],
                    "layout": (copy.deepcopy(result.get("layout"))
                               if "layout" in result else None),
                }
            else:
                self._prepared = None
        return result

    def _commit(self, payload):
        invalid = self._fields(payload, ("bootId", "reqId", "prepareId", "revision"))
        if invalid is not None:
            return invalid
        if not self._nonempty_str(payload.get("reqId")):
            return _error("rejected", "reqId", "reqId 必须是非空字符串", "reqId")
        if not self._nonempty_str(payload.get("prepareId")):
            return _error("rejected", "prepareId", "prepareId 必须是非空字符串", "prepareId")
        if not self._nonempty_str(payload.get("revision")):
            return _error("rejected", "revision", "revision 必须是非空字符串", "revision")
        boot = self._boot_error(payload)
        if boot is not None:
            return boot
        # Committed facts win over expiry, missing current and a later switch-off:
        # a lost commit response can always retrieve the original result.
        committed = self._commit_record(payload["reqId"])
        if committed is not None:
            if (committed.get("prepareId") == payload["prepareId"]
                    and committed.get("revision") == payload["revision"]):
                return copy.deepcopy(committed["result"])
            return _error("stale", "already-committed", "该预检已提交；重发必须使用原 prepareId 与 revision", "prepareId")
        guard = self._enabled_error(payload)
        if guard is not None:
            return guard
        current_error = self._current_identity_error(payload["reqId"])
        if current_error is not None:
            return current_error
        expiry = self._expiry_error()
        if expiry is not None:
            return expiry
        prepared = self._prepared
        if (prepared is None or prepared.get("reqId") != payload["reqId"]
                or prepared.get("prepareId") != payload["prepareId"]):
            return _error("stale", "stale-prepare", "预检已失效，请重新预检", "prepareId")
        if self._current.get("op") not in ("edit", "insert.apply"):
            return _error("rejected", "op", "该请求类型不能提交", "op")
        # prepareId is one-shot: even a failed commit can never reuse it.
        layout = prepared.get("layout")
        self._prepared = None
        try:
            result = self._engine().commit(payload["prepareId"])
        except Exception as exc:
            return _error("rejected", "commit-failed", "提交失败: " + str(exc))
        if not isinstance(result, dict):
            return _error("rejected", "commit-failed", "提交没有返回有效结果")
        if result.get("ok") is True:
            self._last_applied = {"reqId": payload["reqId"], "revision": payload["revision"]}
            record = {
                "prepareId": payload["prepareId"],
                "revision": payload["revision"],
                "result": copy.deepcopy(result),
            }
            if layout is not None:
                record["layout"] = copy.deepcopy(layout)
            self._remember_commit(payload["reqId"], record)
        return result

    def _restore(self, payload):
        invalid = self._fields(payload, ("bootId", "handle", "direction", "epoch"))
        if invalid is not None:
            return invalid
        if not self._nonempty_str(payload.get("handle")):
            return _error("rejected", "handle", "handle 必须是非空字符串", "handle")
        if payload.get("direction") not in ("undo", "redo"):
            return _error("rejected", "direction", "direction 必须是 undo 或 redo", "direction")
        if type(payload.get("epoch")) is not int:
            return _error("rejected", "epoch", "epoch 必须是整数", "epoch")
        # history/restore stays available after the switch is turned off: the
        # same page boot keeps its trusted handles; only boot/epoch/handle match.
        boot = self._boot_error(payload)
        if boot is not None:
            return boot
        try:
            result = self._engine().restore(payload["handle"], payload["direction"], payload["epoch"])
        except Exception as exc:
            return _error("rejected", "restore-failed", "恢复失败: " + str(exc))
        if not isinstance(result, dict):
            return _error("rejected", "restore-failed", "恢复没有返回有效结果")
        return result

    def _remember_finished(self, req_id, digest, *, recovered=False):
        """Store only a short digest (never a whole snapshot) for dedupe."""
        self._finished[req_id] = {"digest": digest, "recovered": bool(recovered)}
        while len(self._finished) > 32:
            self._finished.pop(next(iter(self._finished)))

    @staticmethod
    def _receipt_limit():
        try:
            from desktop.ai_mailbox import MAX_RECEIPT_BYTES
            return int(MAX_RECEIPT_BYTES)
        except Exception:
            return 16 * 1024 * 1024

    @staticmethod
    def _serialized_size(value):
        try:
            return len(json.dumps(value, ensure_ascii=False, allow_nan=False,
                                  separators=(",", ":")).encode("utf-8"))
        except (TypeError, ValueError):
            return None

    def _finish_too_large_reply(self, req_id, result, raw_key):
        """Write a small terminal rejected receipt so the AI never waits forever."""
        revision = result.get("revision")
        if not isinstance(revision, str) or not revision:
            revision = None
        limit_mib = max(1, self._receipt_limit() // (1024 * 1024))
        small = {
            "status": "rejected",
            "revision": revision,
            "errors": [{
                "path": "",
                "code": "too-large",
                "message": f"快照回执超过信箱 {limit_mib} MiB 上限；已拒绝本次回执，请缩小画布后重新 snapshot",
            }],
        }
        self.mailbox.finish(req_id, small)
        self._remember_finished(req_id, raw_key)
        self._current = None
        self._discard_prepared()
        return {"ok": False, "status": "rejected", "errors": small["errors"]}

    def _reply(self, payload):
        invalid = self._fields(payload, ("bootId", "reqId", "result"))
        if invalid is not None:
            return invalid
        if not self._nonempty_str(payload.get("reqId")):
            return _error("rejected", "reqId", "reqId 必须是非空字符串", "reqId")
        if not isinstance(payload.get("result"), dict):
            return _error("rejected", "result", "result 必须是 JSON 对象", "result")
        boot = self._boot_error(payload)
        if boot is not None:
            return boot
        req_id = payload["reqId"]
        result = payload["result"]
        current = self._current
        committed = self._commit_record(req_id)
        merged = self._sanitize_result(result)
        raw_key = self._digest(merged)
        if current is None or current.get("reqId") != req_id:
            finished = self._finished.get(req_id)
            if finished is not None:
                if finished.get("recovered"):
                    return {"ok": True, "duplicate": True}
                if raw_key == finished.get("digest"):
                    return {"ok": True, "duplicate": True}
                if (committed is not None and result.get("status") == "applied"
                        and result.get("revision") == committed.get("revision")):
                    return {"ok": True, "duplicate": True, "applied": True}
                return _error("rejected", "duplicate-mismatch", "同一 reqId 的回执与此前不一致", "reqId")
            if committed is not None:
                # A committed fact always wins: if a recovered receipt exists it
                # was handled above; otherwise try to write the real receipt and
                # still report success if the mailbox is gone (switch-off).
                if self.mailbox is not None:
                    try:
                        self.mailbox.finish(req_id, merged)
                        self._remember_finished(req_id, raw_key)
                        return {"ok": True, "applied": result.get("status") == "applied"}
                    except (ValueError, OSError):
                        pass
                return {"ok": True, "duplicate": True, "applied": True, "receipt": False}
            return _error("stale", "not-current", "没有与 reqId 对应的已领取请求", "reqId")
        if result.get("status") not in REPLY_STATUSES:
            return _error("rejected", "status", "result.status 不在允许的回执状态内", "result.status")
        if current.get("op") == "snapshot":
            # Native-owned fields cannot be forged by the page; the trusted
            # lastApplied and the read-only library are appended here.
            merged["lastApplied"] = copy.deepcopy(self._last_applied)
            try:
                from vari_ai.app.subgraph_service import library_payload
                merged["library"] = library_payload(self.state)
            except Exception as exc:
                merged["library"] = {
                    "ok": True, "available": False, "modules": [],
                    "warning": {"path": "library.json", "code": "library-unavailable",
                                "message": "组合模块图库不可用: " + str(exc)},
                }
        if self.mailbox is None:
            return _error("stale", "disabled", "AI 实时协作未开启", "bootId")
        too_large = (self._serialized_size(merged) or 0) > self._receipt_limit()
        try:
            if too_large:
                return self._finish_too_large_reply(req_id, result, raw_key)
            self.mailbox.finish(req_id, merged)
        except ValueError as exc:
            if "超过大小上限" in str(exc):
                try:
                    return self._finish_too_large_reply(req_id, result, raw_key)
                except (ValueError, OSError) as exc2:
                    return _error("rejected", "mailbox", "无法写回执: " + str(exc2))
            return _error("rejected", "mailbox", "无法写回执: " + str(exc))
        except OSError as exc:
            return _error("rejected", "mailbox", "无法写回执: " + str(exc))
        self._remember_finished(req_id, raw_key)
        self._current = None
        self._discard_prepared()
        return {"ok": True}

    @staticmethod
    def _sanitize_result(result):
        merged = copy.deepcopy(result)
        for key in _RESERVED_REPLY_FIELDS:
            merged.pop(key, None)
        return merged

    @staticmethod
    def _canonical(value):
        try:
            return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        except (TypeError, ValueError):
            return repr(value)

    def _release_expired_current(self):
        """Release an expired claimed request; never lose a committed fact."""
        current = self._current
        if current is None:
            return
        req_id = current.get("reqId")
        committed = self._commit_record(req_id)
        if committed is not None:
            receipt = {"status": "applied", "revision": committed.get("revision"), "recovered": True}
        else:
            receipt = {
                "status": "expired", "revision": None, "recovered": True,
                "errors": [{"path": "reqId", "code": "expired", "message": "请求已过期，未执行"}],
            }
        if self.mailbox is None:
            return
        try:
            self.mailbox.finish(req_id, copy.deepcopy(receipt))
        except Exception:
            # Keep the claim so a later next can retry the release instead of
            # losing the only handle to the mailbox single-flight slot.
            return
        self._remember_finished(req_id, self._digest(receipt), recovered=True)
        self._current = None
        self._prepared = None
        if self._commands is not None:
            try:
                self._commands.discard()
            except Exception:
                pass
