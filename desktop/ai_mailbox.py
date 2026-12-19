"""Private, listener-free mailbox for AI live canvas collaboration.

The native window owns the mailbox for the currently opened model; the bundled
agent skill reads/writes the same files directly.  Layout (per user, per model):

    %LOCALAPPDATA%/VariAI/ai-live/<sha256("variai-ai-live\0" + canonical path)>/
        session.json                  {v, sessionId, token} only
        inbox/req-<reqId>.json        written by the AI client
        outbox/res-<reqId>.json       written by the native app through finish()

Files are published atomically (temp file in the same directory + os.replace)
and only regular files below the private root are ever read.  This module has
no server, thread, network, subprocess or model-file access; the given model
path is used solely to locate the mailbox hash.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import stat
import tempfile
import time
from pathlib import Path

VERSION = 1
OPS = frozenset({"snapshot", "edit", "insert.preview", "insert.apply"})
REQUEST_FIELDS = frozenset({
    "v", "sessionId", "token", "reqId", "nonce", "ifRevision", "expiresAt", "op", "args",
})
REQUIRED_REQUEST_FIELDS = REQUEST_FIELDS - {"ifRevision"}
MAX_REQUEST_BYTES = 1_048_576          # 1 MiB serialized request envelope
MAX_RECEIPT_BYTES = 16 * 1024 * 1024   # 16 MiB serialized receipt (snapshot/payload)
MAX_TTL_MS = 300_000                   # native tolerance for expiresAt (5 minutes)
FUTURE_SKEW_MS = 5_000                 # allowance for client/server clock skew
MAX_OUTBOX_RECEIPTS = 24               # bounded receipt/dedupe cache per session
MAX_OUTBOX_BYTES = 32 * 1024 * 1024    # total outbox receipt bytes kept per session
RECEIPT_RETENTION_MS = 10 * 60 * 1000  # old receipts (all requests expired) are dropped
TOMBSTONE_FILE = "tombstones.json"
TOMBSTONE_MAX_BYTES = 8 * 1024 * 1024   # lightweight reqId -> digest only, never snapshots
HARD_REQUEST_READ = MAX_REQUEST_BYTES + 512 * 1024  # peek at an oversize envelope only
SESSION_MAX_BYTES = 4096
SESSION_FILE = "session.json"

_LINK_TAGS = {0xA0000003, 0xA000000C}  # Windows junction / symlink reparse tags
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400
_REQ_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")


class MailboxError(ValueError):
    """Invalid mailbox call or malformed protocol file (ValueError-compatible)."""


# ---------------------------------------------------------------------------
# Location and canonical helpers (shared by the native app/test code)
# ---------------------------------------------------------------------------


def _local_appdata():
    local = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(os.path.abspath(local))


def canonical_model_path(model_path):
    """Return the normalised absolute model path used only for mailbox hashing."""
    return os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(model_path))))


def mailbox_dir(model_path):
    """Private mailbox directory for one model path; never touches the model file."""
    normalized = canonical_model_path(model_path)
    digest = hashlib.sha256(("variai-ai-live\0" + normalized).encode("utf-8")).hexdigest()
    return _local_appdata() / "VariAI" / "ai-live" / digest


def request_digest(request):
    """Stable digest of the semantic request body (identity/expiry fields excluded)."""
    if not isinstance(request, dict):
        raise ValueError("请求必须是对象")
    try:
        payload = {
            "reqId": request["reqId"],
            "op": request["op"],
            "ifRevision": request.get("ifRevision"),
            "args": request["args"],
        }
        raw = json.dumps(payload, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":"), allow_nan=False)
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("无法计算请求摘要: " + str(exc)) from exc
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Strict, bounded file helpers
# ---------------------------------------------------------------------------


def _now_ms():
    return time.time_ns() // 1_000_000


def _is_link_stat(st):
    if stat.S_ISLNK(st.st_mode):
        return True
    if getattr(st, "st_reparse_tag", 0) in _LINK_TAGS:
        return True
    return bool(getattr(st, "st_file_attributes", 0) & _FILE_ATTRIBUTE_REPARSE_POINT)


def _link(path):
    try:
        return _is_link_stat(os.lstat(path))
    except OSError:
        return False


def _strict_json(data):
    """Parse JSON rejecting BOM, duplicate keys, NaN/Infinity and non-UTF-8."""
    if isinstance(data, (bytes, bytearray)):
        try:
            text = bytes(data).decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("不是有效的 UTF-8: " + str(exc)) from exc
    elif isinstance(data, str):
        text = data
    else:
        raise ValueError("JSON 内容类型无效")
    if text.startswith("\ufeff"):
        raise ValueError("不接受 UTF-8 BOM")

    def pairs(items):
        out = {}
        for key, value in items:
            if key in out:
                raise ValueError("JSON 含重复键: " + str(key))
            out[key] = value
        return out

    def constant(token):
        raise ValueError("不接受非有限数: " + str(token))

    try:
        return json.loads(text, object_pairs_hook=pairs, parse_constant=constant)
    except ValueError as exc:
        raise ValueError("JSON 无效: " + str(exc)) from exc


def _dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":")).encode("utf-8")


def _read_regular(path, limit):
    """Read at most limit+1 bytes from a regular non-link file (fd is not followed)."""
    path = Path(path)
    before = os.lstat(path)
    if _is_link_stat(before):
        raise ValueError("拒绝链接/重解析对象: " + path.name)
    if not stat.S_ISREG(before.st_mode):
        raise ValueError("不是常规文件: " + path.name)
    if before.st_size > limit:
        raise ValueError("文件超过大小上限: " + path.name)
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(os.fspath(path), flags)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("不是常规文件: " + path.name)
        chunks = []
        remaining = limit + 1
        while remaining > 0:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
        if len(data) > limit:
            raise ValueError("文件超过大小上限: " + path.name)
        return data
    finally:
        os.close(fd)


def _ensure_private_dir(target, boundary):
    """Create target (and intermediate dirs) under boundary, refusing links."""
    target = Path(target)
    boundary = Path(boundary)
    try:
        relative = target.relative_to(boundary)
    except ValueError as exc:
        raise ValueError("信箱目录不在用户私有根下") from exc
    current = boundary
    for segment in relative.parts:
        current = current / segment
        try:
            st = os.lstat(current)
        except FileNotFoundError:
            os.mkdir(current, 0o700)
            continue
        if _is_link_stat(st):
            raise ValueError("信箱目录含链接/重解析: " + str(current))
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError("信箱目录不是目录: " + str(current))
    return target


def _atomic_write(target, data, directory, session_id):
    """Atomically publish data to target via a session-scoped temp file."""
    target = Path(target)
    directory = Path(directory)
    if os.path.lexists(target) and _link(target):
        raise ValueError("拒绝覆盖链接/重解析文件: " + target.name)
    prefix = ".tmp-" + str(session_id) + "-"
    fd, temp = tempfile.mkstemp(prefix=prefix, suffix=".tmp", dir=str(directory))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if os.path.lexists(target) and _link(target):
            raise ValueError("拒绝覆盖链接/重解析文件: " + target.name)
        os.replace(temp, target)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def _unlink_quiet(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def _entry_regular(entry):
    try:
        st = entry.stat(follow_symlinks=False)
    except OSError:
        return None
    if _is_link_stat(st) or not stat.S_ISREG(st.st_mode):
        return None
    return st


# ---------------------------------------------------------------------------
# Mailbox
# ---------------------------------------------------------------------------


class Mailbox:
    """One model's private session mailbox.  All I/O stays inside mailbox_dir."""

    def __init__(self, model_path):
        self.model_path = os.fspath(model_path)
        self.root = mailbox_dir(self.model_path)
        self.inbox = self.root / "inbox"
        self.outbox = self.root / "outbox"
        self.session_path = self.root / SESSION_FILE
        self.tombstones_path = self.root / TOMBSTONE_FILE
        # The env LOCALAPPDATA root captured at construction (for link-chain checks).
        self._boundary = self.root.parents[2]
        self.session_id = None
        self.token = None
        self._open = False
        self._active = None
        self._active_meta = None
        self._done = {}

    # -- session lifecycle -------------------------------------------------

    def _reset_memory(self):
        self._open = False
        self.session_id = None
        self.token = None
        self._active = None
        self._active_meta = None
        self._done = {}

    def _read_session_file(self):
        try:
            raw = _read_regular(self.session_path, SESSION_MAX_BYTES)
            parsed = _strict_json(raw)
        except (OSError, ValueError):
            return None
        if not isinstance(parsed, dict) or parsed.get("v") != 1:
            return None
        sid, token = parsed.get("sessionId"), parsed.get("token")
        if not isinstance(sid, str) or not sid or not isinstance(token, str) or not token:
            return None
        return parsed

    def _session_is_current(self):
        if not self._open or not self.session_id or not self.token or _link(self.session_path):
            return False
        parsed = self._read_session_file()
        if parsed is None or parsed.get("sessionId") != self.session_id:
            return False
        try:
            return hmac.compare_digest(parsed.get("token", ""), self.token)
        except TypeError:
            return False

    def _purge_stale_messages(self):
        """On a fresh open, drop old mail and temp files (all sessions for this model)."""
        for directory in (self.inbox, self.outbox):
            if _link(directory):
                raise ValueError("信箱目录含链接/重解析: " + str(directory))
            try:
                entries = list(os.scandir(directory))
            except FileNotFoundError:
                continue
            for entry in entries:
                name = entry.name
                if not (name.startswith("req-") or name.startswith("res-") or name.startswith(".tmp-")):
                    continue
                if _entry_regular(entry) is not None:
                    _unlink_quiet(entry.path)
        try:
            entries = list(os.scandir(self.root))
        except FileNotFoundError:
            entries = []
        for entry in entries:
            if entry.name.startswith(".tmp-") and _entry_regular(entry) is not None:
                _unlink_quiet(entry.path)
        try:
            st = os.lstat(self.tombstones_path)
            if not _is_link_stat(st) and stat.S_ISREG(st.st_mode):
                _unlink_quiet(self.tombstones_path)
        except FileNotFoundError:
            pass

    def open(self):
        """Create/rotate the mailbox session.  Idempotent while still current."""
        try:
            if self._open and self._session_is_current():
                return None
            if self._open:
                self._reset_memory()
            _ensure_private_dir(self.root, self._boundary)
            _ensure_private_dir(self.inbox, self._boundary)
            _ensure_private_dir(self.outbox, self._boundary)
            if _link(self.session_path):
                raise ValueError("session.json 不能是链接/重解析对象")
            if _link(self.tombstones_path):
                raise ValueError("tombstones.json 不能是链接/重解析对象")
            self._purge_stale_messages()
            session_id = "sess_" + secrets.token_hex(12)
            token = secrets.token_urlsafe(32)
            data = _dump({"v": VERSION, "sessionId": session_id, "token": token})
            _atomic_write(self.session_path, data, self.root, session_id)
            self.session_id = session_id
            self.token = token
            self._open = True
            self._active = None
            self._active_meta = None
            self._done = {}
            return None
        except OSError:
            self._reset_memory()
            raise
        except ValueError:
            self._reset_memory()
            raise

    def _cleanup_session_messages(self, session_id):
        for directory in (self.inbox, self.outbox):
            if _link(directory):
                continue
            try:
                entries = list(os.scandir(directory))
            except OSError:
                continue
            for entry in entries:
                name = entry.name
                if name.startswith(".tmp-" + session_id + "-"):
                    try:
                        if entry.stat(follow_symlinks=False) is not None:
                            _unlink_quiet(entry.path)
                    except OSError:
                        pass
                    continue
                if not (name.startswith("req-") or name.startswith("res-")):
                    continue
                if _entry_regular(entry) is None:
                    continue
                # Our active request may be mid-write/invalid; match its path too.
                if self._active_meta and os.path.normcase(os.path.abspath(entry.path)) == \
                        os.path.normcase(os.path.abspath(self._active_meta["path"])):
                    _unlink_quiet(entry.path)
                    continue
                try:
                    raw = _read_regular(entry.path, MAX_RECEIPT_BYTES)
                    parsed = _strict_json(raw)
                except (OSError, ValueError):
                    continue
                if isinstance(parsed, dict) and parsed.get("sessionId") == session_id:
                    _unlink_quiet(entry.path)
        try:
            entries = list(os.scandir(self.root))
        except OSError:
            entries = []
        for entry in entries:
            if entry.name.startswith(".tmp-" + session_id + "-"):
                try:
                    if entry.stat(follow_symlinks=False) is not None:
                        _unlink_quiet(entry.path)
                except OSError:
                    pass
        try:
            raw = _read_regular(self.tombstones_path, TOMBSTONE_MAX_BYTES)
            parsed = _strict_json(raw)
        except (OSError, ValueError):
            parsed = None
        if isinstance(parsed, dict) and parsed.get("sessionId") == session_id:
            _unlink_quiet(self.tombstones_path)

    def close(self):
        """Remove only this session's messages, temp files and session.json."""
        session_id = self.session_id
        if not session_id:
            self._reset_memory()
            return
        self._cleanup_session_messages(session_id)
        current = self._read_session_file()
        if current is not None and current.get("sessionId") == session_id:
            _unlink_quiet(self.session_path)
        elif _link(self.session_path):
            # Never follow or remove a link planted as session.json.
            pass
        self._reset_memory()

    # -- receipt helpers ---------------------------------------------------

    @staticmethod
    def _receipt_path(outbox, req_id):
        return Path(outbox) / ("res-" + req_id + ".json")

    def _make_receipt(self, req_id, nonce, result, digest):
        if not isinstance(result, dict):
            raise ValueError("回执 result 必须是 JSON 对象")
        receipt = dict(result)
        receipt.pop("token", None)
        receipt["v"] = VERSION
        receipt["reqId"] = req_id
        receipt["nonce"] = nonce
        receipt["sessionId"] = self.session_id
        if digest is not None:
            receipt["requestDigest"] = digest
        return receipt

    def _write_receipt(self, req_id, nonce, result, digest):
        if _link(self.outbox):
            raise ValueError("回执目录含链接/重解析")
        receipt = self._make_receipt(req_id, nonce, result, digest)
        try:
            data = _dump(receipt)
        except (TypeError, ValueError) as exc:
            raise ValueError("回执无法序列化为 JSON: " + str(exc)) from exc
        if len(data) > MAX_RECEIPT_BYTES:
            raise ValueError("回执超过大小上限（" + str(MAX_RECEIPT_BYTES) + " 字节）")
        _atomic_write(self._receipt_path(self.outbox, req_id), data, self.outbox, self.session_id)
        self._prune_outbox(req_id)
        self._record_tombstone(req_id, digest)
        return receipt

    def _prune_outbox(self, keep_req_id=None):
        """Bound receipts (which can embed a whole unsaved snapshot) and the dedupe map.

        Newest receipts are kept first; the just-written receipt is always kept.
        Receipts older than RECEIPT_RETENTION_MS can be dropped because every
        request they answered has expired by then (max TTL 5 minutes).
        """
        try:
            entries = list(os.scandir(self.outbox))
        except OSError:
            return
        rows = []
        for entry in entries:
            name = entry.name
            if not (name.startswith("res-") and name.endswith(".json")):
                continue
            st = _entry_regular(entry)
            if st is None:
                continue
            rows.append((st.st_mtime_ns, st.st_size, name[4:-5], entry.path))
        rows.sort(key=lambda row: (row[0], row[2]), reverse=True)
        now = _now_ms()
        kept = 0
        total = 0
        kept_ids = set()
        for mtime_ns, size, req_id, path in rows:
            if req_id == keep_req_id:
                kept += 1
                total += size
                kept_ids.add(req_id)
                continue
            if now - (mtime_ns // 1_000_000) > RECEIPT_RETENTION_MS:
                _unlink_quiet(path)
                continue
            if kept < MAX_OUTBOX_RECEIPTS and total + size <= MAX_OUTBOX_BYTES:
                kept += 1
                total += size
                kept_ids.add(req_id)
            else:
                _unlink_quiet(path)
        self._done = {key: value for key, value in self._done.items() if key in kept_ids}

    def _load_receipt(self, req_id):
        path = self._receipt_path(self.outbox, req_id)
        try:
            raw = _read_regular(path, MAX_RECEIPT_BYTES)
            parsed = _strict_json(raw)
        except FileNotFoundError:
            return None
        except (OSError, ValueError) as exc:
            raise ValueError("回执不可读: " + str(exc)) from exc
        if not isinstance(parsed, dict):
            raise ValueError("回执不是 JSON 对象")
        return parsed

    # -- durable lightweight request tombstones -----------------------------

    def _load_tombstones(self):
        """Load {reqId: requestDigest} for this session; never contains payloads."""
        try:
            raw = _read_regular(self.tombstones_path, TOMBSTONE_MAX_BYTES)
            parsed = _strict_json(raw)
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as exc:
            raise ValueError("墓碑文件不可读: " + str(exc)) from exc
        if not isinstance(parsed, dict) or parsed.get("v") != VERSION:
            raise ValueError("墓碑文件格式无效")
        if parsed.get("sessionId") != self.session_id:
            raise ValueError("墓碑文件不属于当前会话")
        reqs = parsed.get("reqs")
        if not isinstance(reqs, dict):
            raise ValueError("墓碑文件 reqs 无效")
        entries = {}
        for key, value in reqs.items():
            if isinstance(key, str) and _REQ_ID_RE.match(key) and isinstance(value, str):
                entries[key] = value
        return entries

    def _save_tombstones(self, entries):
        if _link(self.tombstones_path):
            raise ValueError("墓碑文件是链接/重解析对象")
        data = _dump({"v": VERSION, "sessionId": self.session_id,
                      "reqs": {key: entries[key] for key in sorted(entries)}})
        if len(data) > TOMBSTONE_MAX_BYTES:
            raise ValueError("reqId 墓碑超过大小上限")
        _atomic_write(self.tombstones_path, data, self.root, self.session_id)

    def _record_tombstone(self, req_id, digest):
        entries = self._load_tombstones()
        if req_id in entries:
            return
        entries[req_id] = digest if isinstance(digest, str) else ""
        self._save_tombstones(entries)

    # -- request validation ------------------------------------------------

    def _reject(self, req_id, nonce, path, code, message, parsed=None):
        digest = None
        if isinstance(parsed, dict):
            try:
                digest = request_digest(parsed)
            except ValueError:
                digest = None
        self._write_receipt(req_id, nonce, {
            "status": "rejected",
            "revision": None,
            "errors": [{"path": path, "code": code, "message": message}],
        }, digest)

    def _validate_request(self, parsed, file_req_id):
        """Return (error, request) where error is (path, code, message) or None."""
        extra = sorted(set(parsed) - REQUEST_FIELDS)
        if extra:
            return ("fields", "unknown-field", "请求包含未知字段: " + ", ".join(extra))
        missing = sorted(REQUIRED_REQUEST_FIELDS - set(parsed))
        if missing:
            return (missing[0], "missing", "请求缺少字段: " + ", ".join(missing))
        version = parsed.get("v")
        if type(version) is not int or version != VERSION:
            return ("v", "version", "请求 v 必须是整数 " + str(VERSION))
        req_id = parsed.get("reqId")
        if not isinstance(req_id, str) or not _REQ_ID_RE.match(req_id):
            return ("reqId", "type", "reqId 必须是 1..80 位字母数字/._-")
        if req_id != file_req_id:
            return ("reqId", "mismatch", "请求 reqId 与文件名不一致")
        nonce = parsed.get("nonce")
        if not isinstance(nonce, str) or not nonce or len(nonce) > 128:
            return ("nonce", "type", "nonce 必须是非空字符串（最长 128）")
        if_revision = parsed.get("ifRevision")
        if if_revision is not None and (not isinstance(if_revision, str) or not if_revision
                                        or len(if_revision) > 512):
            return ("ifRevision", "type", "ifRevision 必须是 null 或非空字符串")
        expires = parsed.get("expiresAt")
        if type(expires) is not int or expires <= 0:
            return ("expiresAt", "type", "expiresAt 必须是正的 epoch 毫秒整数")
        op = parsed.get("op")
        if not isinstance(op, str) or op not in OPS:
            return ("op", "op", "不支持的 op: " + repr(op)
                    + "（可用: snapshot/edit/insert.preview/insert.apply）")
        if not isinstance(parsed.get("args"), dict):
            return ("args", "type", "args 必须是 JSON 对象")
        return (None, None, None)

    # -- take / finish -----------------------------------------------------

    def take(self):
        """Return one valid pending request (without secrets) or None.

        Expired, invalid and duplicate requests are answered/dropped here; a
        currently active request keeps this method in single-flight mode until
        finish() (or close()) releases it.
        """
        if not self._open or self._active is not None or not self._session_is_current():
            return None
        if _link(self.inbox) or _link(self.outbox):
            return None
        try:
            entries = list(os.scandir(self.inbox))
        except OSError:
            return None
        candidates = []
        for entry in entries:
            name = entry.name
            if not (name.startswith("req-") and name.endswith(".json")) or len(name) <= 9:
                continue
            if _entry_regular(entry) is None:
                continue
            candidates.append((name, entry.path))
        candidates.sort()

        for name, path in candidates:
            file_req_id = name[4:-5]
            if not _REQ_ID_RE.match(file_req_id):
                _unlink_quiet(path)
                continue
            try:
                st = os.lstat(path)
                if st.st_size > HARD_REQUEST_READ:
                    _unlink_quiet(path)
                    continue
                raw = _read_regular(path, HARD_REQUEST_READ)
            except (OSError, ValueError):
                continue
            try:
                parsed = _strict_json(raw)
            except ValueError:
                _unlink_quiet(path)
                continue
            if not isinstance(parsed, dict):
                _unlink_quiet(path)
                continue

            # Session/token gate comes before any response or deletion decision.
            session_id = parsed.get("sessionId")
            token = parsed.get("token")
            if session_id != self.session_id or not isinstance(token, str):
                continue
            try:
                if not hmac.compare_digest(token, self.token):
                    continue
            except TypeError:
                continue

            nonce = parsed.get("nonce") if isinstance(parsed.get("nonce"), str) else None

            # Never reuse a terminal reqId, even after its receipt was pruned or
            # removed by a client: a durable digest tombstone gates all replays.
            digest = None
            try:
                digest = request_digest(parsed)
            except ValueError:
                digest = None
            tombstones = self._load_tombstones()
            has_receipt = os.path.lexists(self._receipt_path(self.outbox, file_req_id))
            if file_req_id in tombstones or has_receipt:
                original = tombstones.get(file_req_id)
                if original is None:
                    stored = None
                    try:
                        stored = self._load_receipt(file_req_id)
                    except ValueError:
                        stored = None
                    derived = stored.get("requestDigest") if isinstance(stored, dict) else None
                    if not isinstance(derived, str) or not derived:
                        derived = digest if digest is not None else ""
                    self._record_tombstone(file_req_id, derived)
                    original = derived
                if has_receipt:
                    # Original receipt (same or conflicting retry) stays untouched.
                    _unlink_quiet(path)
                    continue
                # Receipt was removed/pruned: still never execute; tell the caller
                # to re-snapshot instead of replaying.
                if nonce is not None and digest is not None:
                    same = (original == digest)
                    code = "req-already-handled" if same else "req-conflict"
                    message = ("该 reqId 已处理且原回执已清理，不会重复执行；请重新 snapshot 核实状态。"
                               if same else "该 reqId 已用于其他请求，不能复用；请使用新 reqId 重新 snapshot。")
                    self._write_receipt(file_req_id, nonce, {
                        "status": "rejected", "revision": None,
                        "errors": [{"path": "reqId", "code": code, "message": message}],
                    }, digest)
                _unlink_quiet(path)
                continue

            if st.st_size > MAX_REQUEST_BYTES:
                self._reject(file_req_id, nonce, "file", "too-large",
                             "请求文件超过大小上限（" + str(MAX_REQUEST_BYTES) + " 字节）", parsed)
                _unlink_quiet(path)
                continue

            err_path, err_code, err_message = self._validate_request(parsed, file_req_id)
            if err_path is not None:
                self._reject(file_req_id, nonce, err_path, err_code, err_message, parsed=parsed)
                _unlink_quiet(path)
                continue

            if digest is None:
                digest = request_digest(parsed)

            now = _now_ms()
            if parsed["expiresAt"] <= now:
                self._write_receipt(file_req_id, nonce, {"status": "expired", "revision": None}, digest)
                _unlink_quiet(path)
                continue
            if parsed["expiresAt"] - now > MAX_TTL_MS + FUTURE_SKEW_MS:
                self._reject(file_req_id, nonce, "expiresAt", "ttl",
                             "expiresAt 超出允许的存活上限（" + str(MAX_TTL_MS) + " ms）", parsed)
                _unlink_quiet(path)
                continue

            self._active = file_req_id
            self._active_meta = {
                "reqId": file_req_id,
                "nonce": nonce,
                "digest": digest,
                "path": path,
                "expiresAt": parsed["expiresAt"],
            }
            return {
                "reqId": file_req_id,
                "op": parsed["op"],
                "args": parsed["args"],
                "ifRevision": parsed.get("ifRevision"),
                "expiresAt": parsed["expiresAt"],
            }
        return None

    def finish(self, req_id, result):
        """Write the receipt for a taken request, merging envelope identity fields."""
        if not self._open or not self.session_id or not self.token:
            raise ValueError("信箱未打开")
        if not isinstance(req_id, str) or not _REQ_ID_RE.match(req_id):
            raise ValueError("reqId 无效")
        if not isinstance(result, dict):
            raise ValueError("回执 result 必须是 JSON 对象")
        existing = self._load_receipt(req_id)
        if existing is not None:
            if existing.get("sessionId") != self.session_id:
                raise ValueError("回执不属于当前会话: " + req_id)
            entries = self._load_tombstones()
            if req_id not in entries:
                derived = existing.get("requestDigest")
                if not isinstance(derived, str) or not derived:
                    derived = self._active_meta["digest"] if self._active == req_id and self._active_meta else ""
                self._record_tombstone(req_id, derived)
            return existing
        meta = self._active_meta if self._active == req_id else None
        if meta is None:
            raise ValueError("没有待回执的请求: " + req_id)
        receipt = self._make_receipt(req_id, meta["nonce"], result, meta["digest"])
        try:
            data = _dump(receipt)
        except (TypeError, ValueError) as exc:
            raise ValueError("回执无法序列化为 JSON: " + str(exc)) from exc
        if len(data) > MAX_RECEIPT_BYTES:
            raise ValueError("回执超过大小上限（" + str(MAX_RECEIPT_BYTES) + " 字节）")
        if not self._session_is_current():
            raise ValueError("当前会话已失效，不能写入回执")
        _atomic_write(self._receipt_path(self.outbox, req_id), data, self.outbox, self.session_id)
        _unlink_quiet(meta["path"])
        self._prune_outbox(req_id)
        self._record_tombstone(req_id, meta["digest"])
        self._done[req_id] = meta["digest"]
        self._active = None
        self._active_meta = None
        return receipt


__all__ = [
    "Mailbox", "MailboxError", "VERSION", "OPS", "MAX_REQUEST_BYTES", "MAX_RECEIPT_BYTES",
    "MAX_TTL_MS", "FUTURE_SKEW_MS", "canonical_model_path", "mailbox_dir", "request_digest",
    "MAX_OUTBOX_RECEIPTS", "MAX_OUTBOX_BYTES", "RECEIPT_RETENTION_MS",
    "TOMBSTONE_FILE", "TOMBSTONE_MAX_BYTES",
]
