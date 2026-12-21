#!/usr/bin/env python3
"""variai_live.py — offline skill client for the native AI live-canvas mailbox.

This script is a pure standard-library client.  It never starts a server,
browser, EXE or listener, never reads/writes the model file, and never falls
back to editing the model when live collaboration is unavailable.

It only hashes the user-supplied model path to locate the private mailbox:

    %LOCALAPPDATA%/VariAI/ai-live/<sha256("variai-ai-live\0" + canonical path)>/

The native VariAI window must have the model open and the user must have enabled
「文件 → AI 实时协作（本模型）」.  Commands submit one request into inbox/ and
wait for the native page to apply it and write outbox/res-<reqId>.json.

CLI:
    variai_live.py snapshot MODEL [--timeout S] [--ttl S]
    variai_live.py edit MODEL --revision R --request ARGS.json [...]
    variai_live.py insert.preview MODEL --request ARGS.json [--revision R] [...]
    variai_live.py insert.apply MODEL --revision R --request ARGS.json [...]

--request always contains only the "args" object (edit: {plan?, layout?};
insert: the flattened insert request body, with expected for apply).  stdout is
one JSON object; exit 0 = receipt status ok/applied, 1 = business/timeout/no
session, 2 = usage / request JSON / size error.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import tempfile
import time
import uuid

VERSION = 1
OPS = ("snapshot", "edit", "insert.preview", "insert.apply")
MAX_REQUEST_BYTES = 1_048_576
MAX_RECEIPT_BYTES = 16 * 1024 * 1024
MAX_TTL_MS = 300_000
DEFAULT_TTL_MS = 30_000
DEFAULT_TIMEOUT = 12.0
RETRY_WINDOW = 2.0
POLL_SECONDS = 0.03
_OK_STATUSES = ("ok", "applied")
_LINK_TAGS = {0xA0000003, 0xA000000C}
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400
_REQ_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")


class LiveError(Exception):
    """Expected business/usage failure carrying the output status."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = str(message)


# ---------------------------------------------------------------------------
# Private mailbox location and safe file helpers
# ---------------------------------------------------------------------------


def _local_appdata():
    local = os.environ.get("LOCALAPPDATA") or str(os.path.join(os.path.expanduser("~"), "AppData", "Local"))
    return os.path.abspath(local)


def canonical_model_path(model_path):
    return os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(model_path))))


def mailbox_dir(model_path):
    digest = hashlib.sha256(("variai-ai-live\0" + canonical_model_path(model_path)).encode("utf-8")).hexdigest()
    return os.path.join(_local_appdata(), "VariAI", "ai-live", digest)


def _is_link_stat(st):
    if stat.S_ISLNK(st.st_mode):
        return True
    if getattr(st, "st_reparse_tag", 0) in _LINK_TAGS:
        return True
    return bool(getattr(st, "st_file_attributes", 0) & _FILE_ATTRIBUTE_REPARSE_POINT)


def _is_link(path):
    try:
        return _is_link_stat(os.lstat(path))
    except OSError:
        return False


def _strict_json(data):
    if isinstance(data, (bytes, bytearray)):
        text = bytes(data).decode("utf-8")
    else:
        text = data
    if text.startswith("\ufeff"):
        raise ValueError("JSON 不接受 UTF-8 BOM")

    def pairs(items):
        out = {}
        for key, value in items:
            if key in out:
                raise ValueError("JSON 含重复键: " + str(key))
            out[key] = value
        return out

    def constant(token):
        raise ValueError("JSON 不接受非有限数: " + str(token))

    return json.loads(text, object_pairs_hook=pairs, parse_constant=constant)


def _dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":")).encode("utf-8")


def _read_regular(path, limit):
    before = os.lstat(path)
    if _is_link_stat(before):
        raise ValueError("拒绝链接/重解析文件: " + os.path.basename(path))
    if not stat.S_ISREG(before.st_mode):
        raise ValueError("不是常规文件: " + os.path.basename(path))
    if before.st_size > limit:
        raise ValueError("文件超过大小上限: " + os.path.basename(path))
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("不是常规文件: " + os.path.basename(path))
        chunks = []
        remaining = limit + 1
        while remaining > 0:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b"".join(chunks)
        if len(raw) > limit:
            raise ValueError("文件超过大小上限: " + os.path.basename(path))
        return raw
    finally:
        os.close(fd)


def _request_digest(request):
    payload = {
        "reqId": request["reqId"],
        "op": request["op"],
        "ifRevision": request.get("ifRevision"),
        "args": request["args"],
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True,
                     separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def read_session(model_path):
    """Return {v,sessionId,token} or None; never reads the model itself."""
    root = mailbox_dir(model_path)
    session_path = os.path.join(root, "session.json")
    if _is_link(session_path):
        return None
    try:
        raw = _read_regular(session_path, 4096)
        parsed = _strict_json(raw)
    except (OSError, ValueError):
        return None
    if not isinstance(parsed, dict) or parsed.get("v") != 1:
        return None
    sid, token = parsed.get("sessionId"), parsed.get("token")
    if not isinstance(sid, str) or not sid or not isinstance(token, str) or not token:
        return None
    return parsed


def _session_error(model_path):
    return LiveError(
        "no-session",
        "找不到实时会话；请用户先打开模型，并在「文件」菜单点「AI 实时协作（本模型）」开启。"
        "本客户端不会改模型文件，也不会静默回落离线写入。",
    )


def _session_lost_error():
    return LiveError(
        "session-lost",
        "实时会话已失效（模型可能已切换/重载，或用户已关闭授权）；请让用户在目标模型上重新开启"
        "「AI 实时协作（本模型）」后再 snapshot。本次未重放，也未改模型文件。",
    )


# ---------------------------------------------------------------------------
# Two-phase API (handy for deterministic in-process acceptance)
# ---------------------------------------------------------------------------


def make_request(model_path, op, args=None, revision=None, ttl_ms=DEFAULT_TTL_MS):
    """Build one full request envelope (contains session token; do not print)."""
    if op not in OPS:
        raise LiveError("usage", "不支持的 op: " + repr(op))
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise LiveError("usage", "args 必须是 JSON 对象")
    if revision is not None and (not isinstance(revision, str) or not revision):
        raise LiveError("usage", "revision 必须是非空字符串或 null")
    if type(ttl_ms) is not int or ttl_ms <= 0 or ttl_ms > MAX_TTL_MS:
        raise LiveError("usage", "ttl_ms 必须在 1.." + str(MAX_TTL_MS) + " 之间")
    session = read_session(model_path)
    if session is None:
        raise _session_error(model_path)
    now = time.time_ns() // 1_000_000
    request = {
        "v": VERSION,
        "sessionId": session["sessionId"],
        "token": session["token"],
        "reqId": "r-" + uuid.uuid4().hex,
        "nonce": "n-" + secrets.token_hex(16),
        "ifRevision": revision,
        "expiresAt": now + ttl_ms,
        "op": op,
        "args": args,
    }
    try:
        size = len(_dump(request))
    except (TypeError, ValueError) as exc:
        raise LiveError("usage", "请求 args 无法序列化为 JSON: " + str(exc)) from exc
    if size > MAX_REQUEST_BYTES:
        raise LiveError("usage", "请求超过大小上限（" + str(MAX_REQUEST_BYTES) + " 字节）")
    return request


def publish_request(model_path, request):
    """Atomically publish one request envelope to inbox/req-<reqId>.json."""
    if not isinstance(request, dict):
        raise LiveError("usage", "请求必须是 JSON 对象")
    req_id = request.get("reqId")
    if not isinstance(req_id, str) or not _REQ_ID_RE.match(req_id):
        raise LiveError("usage", "reqId 无效")
    session = read_session(model_path)
    if session is None:
        raise _session_error(model_path)
    if request.get("sessionId") != session["sessionId"] or request.get("token") != session["token"]:
        raise _session_lost_error()
    root = mailbox_dir(model_path)
    inbox = os.path.join(root, "inbox")
    if _is_link(root) or _is_link(inbox):
        raise LiveError("session-lost", "信箱目录不可信（链接/重解析）；未写入请求。")
    if not os.path.isdir(inbox):
        raise LiveError("no-session", "信箱 inbox 不存在；请用户重新开启「AI 实时协作」。")
    try:
        data = _dump(request)
    except (TypeError, ValueError) as exc:
        raise LiveError("usage", "请求无法序列化为 JSON: " + str(exc)) from exc
    if len(data) > MAX_REQUEST_BYTES:
        raise LiveError("usage", "请求超过大小上限（" + str(MAX_REQUEST_BYTES) + " 字节）")
    target = os.path.join(inbox, "req-" + req_id + ".json")
    if _is_link(target):
        raise LiveError("session-lost", "请求目标路径是链接；拒绝写入。")
    fd, temp = tempfile.mkstemp(prefix=".tmp-" + req_id + "-", suffix=".tmp", dir=inbox)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, target)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise
    return target


def read_receipt(model_path, request):
    """Return the matching receipt dict or None.  Raises LiveError on mismatch."""
    if not isinstance(request, dict):
        raise LiveError("usage", "请求必须是 JSON 对象")
    req_id = request.get("reqId")
    root = mailbox_dir(model_path)
    outbox = os.path.join(root, "outbox")
    if _is_link(root) or _is_link(outbox):
        raise LiveError("receipt-mismatch", "回执目录不可信（链接/重解析）；未采纳回执。")
    path = os.path.join(outbox, "res-" + str(req_id) + ".json")
    if _is_link(path):
        raise LiveError("receipt-mismatch", "回执是链接/重解析文件；拒绝采纳。")
    try:
        raw = _read_regular(path, MAX_RECEIPT_BYTES)
    except FileNotFoundError:
        return None
    except ValueError as exc:
        if "大小上限" in str(exc):
            raise LiveError("receipt-too-large", "回执超过大小上限；未采纳。") from exc
        raise LiveError("receipt-mismatch", "回执不可读: " + str(exc)) from exc
    except OSError:
        return None
    try:
        receipt = _strict_json(raw)
    except ValueError as exc:
        raise LiveError("receipt-mismatch", "回执不是有效 JSON；未采纳。") from exc
    if not isinstance(receipt, dict):
        raise LiveError("receipt-mismatch", "回执不是 JSON 对象；未采纳。")
    if (receipt.get("reqId") != req_id
            or receipt.get("nonce") != request.get("nonce")
            or receipt.get("sessionId") != request.get("sessionId")):
        raise LiveError("receipt-mismatch", "回执身份与本请求不匹配（reqId/nonce/session 不同）；未采纳，请重新 snapshot。")
    stored = receipt.get("requestDigest")
    if stored is not None:
        try:
            expected = _request_digest(request)
        except (KeyError, TypeError, ValueError):
            expected = None
        if stored != expected:
            raise LiveError("receipt-mismatch", "回执的请求摘要与本请求不匹配（同 reqId 异体请求）；未采纳，请重新 snapshot。")
    return receipt


def clean_output(receipt, op, req_id=None):
    """Strip envelope/secrets for stdout while preserving nested business fields."""
    if not isinstance(receipt, dict):
        raise ValueError("receipt 必须是对象")
    out = {key: value for key, value in receipt.items()
           if key not in ("v", "nonce", "sessionId", "requestDigest")}
    # Only the envelope-level token is a secret; preview.token is a business
    # token the caller must return as expected for insert.apply.
    out.pop("token", None)
    if req_id is not None:
        out["reqId"] = req_id
    status = receipt.get("status")
    if not isinstance(status, str) or not status:
        status = "ok" if receipt.get("ok") is True else "rejected"
    out["status"] = status
    out["op"] = op
    out["ok"] = status in _OK_STATUSES
    return out


def _failure(op, status, message, req_id=None, **extra):
    out = {"ok": False, "op": op, "status": status, "error": str(message)}
    if req_id:
        out["reqId"] = req_id
    out.update(extra)
    return out


def _same_session(model_path, session):
    current = read_session(model_path)
    return bool(current and current.get("sessionId") == session.get("sessionId")
                and current.get("token") == session.get("token"))


def _poll_receipt(model_path, request, deadline):
    """Return (receipt|None, LiveError|None) polling until monotonic deadline."""
    while True:
        try:
            receipt = read_receipt(model_path, request)
        except LiveError as exc:
            return None, exc
        if receipt is not None:
            return receipt, None
        if not _same_session(model_path, request):
            return None, _session_lost_error()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None, None
        time.sleep(min(POLL_SECONDS, remaining))


def wait_for_receipt(model_path, request, timeout=DEFAULT_TIMEOUT):
    """Block for the receipt of an already published request; raises LiveError."""
    try:
        deadline = time.monotonic() + max(0.0, float(timeout))
        receipt, error = _poll_receipt(model_path, request, deadline)
        if error is not None:
            raise error
        if receipt is None:
            raise LiveError("timeout", _timeout_message())
        return receipt
    except LiveError:
        raise
    except (OSError, ValueError) as exc:
        raise LiveError("io-error", "读取回执失败: " + str(exc)) from exc


def _timeout_message():
    return ("等待回执超时（已先查 outbox，并以同一 reqId 原样重发一次后仍无回执）。"
            "请确认模型仍打开且用户已开启「文件 → AI 实时协作（本模型）」，或重新 snapshot；"
            "本次未确认执行，未改模型文件，绝不回落离线写入。")


def send_request(model_path, op, args=None, revision=None, timeout=DEFAULT_TIMEOUT, ttl_ms=DEFAULT_TTL_MS):
    """Publish one request and block for its receipt; returns a clean output dict.

    Never raises for expected mailbox/business states; callers inspect
    {ok,status,...}.  Timeout first re-checks outbox, then re-publishes the exact
    same reqId/nonce/body once while the session/expiry still permit it.
    """
    op_name = op if isinstance(op, str) else str(op)
    try:
        request = make_request(model_path, op, args, revision, ttl_ms=ttl_ms)
    except LiveError as exc:
        return _failure(op_name, exc.status, exc.message)
    except (OSError, ValueError) as exc:
        return _failure(op_name, "io-error", "构造/定位请求失败: " + str(exc))
    try:
        publish_request(model_path, request)
    except LiveError as exc:
        return _failure(op_name, exc.status, exc.message, request["reqId"])
    except (OSError, ValueError) as exc:
        return _failure(op_name, "io-error", "写入请求失败: " + str(exc), request["reqId"])

    try:
        receipt, error = _poll_receipt(model_path, request, time.monotonic() + max(0.0, float(timeout)))
        if error is not None:
            return _failure(op_name, error.status, error.message, request["reqId"])
        if receipt is not None:
            return clean_output(receipt, op_name)
        # Timeout path: re-check receipt, session and expiry before the single
        # same-reqId retry; never mint a new reqId and never touch the model.
        try:
            receipt = read_receipt(model_path, request)
        except LiveError as exc:
            return _failure(op_name, exc.status, exc.message, request["reqId"])
        if receipt is not None:
            return clean_output(receipt, op_name)
        if not _same_session(model_path, request):
            return _failure(op_name, "session-lost", _session_lost_error().message, request["reqId"])
        now = time.time_ns() // 1_000_000
        if now >= request["expiresAt"]:
            return _failure(op_name, "timeout", _timeout_message() + " 请求已过期，请重新 snapshot。",
                            request["reqId"])
        try:
            publish_request(model_path, request)
        except LiveError as exc:
            return _failure(op_name, exc.status, exc.message, request["reqId"])
        retry_deadline = time.monotonic() + RETRY_WINDOW
        receipt, error = _poll_receipt(model_path, request, retry_deadline)
        if error is not None:
            return _failure(op_name, error.status, error.message, request["reqId"])
        if receipt is not None:
            return clean_output(receipt, op_name)
        return _failure(op_name, "timeout", _timeout_message(), request["reqId"])
    except (OSError, ValueError) as exc:
        return _failure(op_name, "io-error", "等待回执失败: " + str(exc), request["reqId"])


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise LiveError("usage", "参数错误: " + message)


def _add_common(parser):
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT,
                        help="等待回执的秒数（默认 " + str(DEFAULT_TIMEOUT) + "）")
    parser.add_argument("--ttl", type=float, default=DEFAULT_TTL_MS / 1000.0,
                        help="请求存活秒数（默认 " + str(DEFAULT_TTL_MS // 1000) + "，最多 300）")


def build_parser():
    parser = _Parser(
        prog="variai_live.py",
        description="通过本机私有信箱向已打开并授权的 VariAI 实时画布提交一步编辑；不改模型文件、不起服务。",
        epilog="--request 文件只含 args 对象：edit 为 {plan?, layout?}；insert.* 为平铺的插入请求体（apply 含 expected）。",
    )
    sub = parser.add_subparsers(dest="command", metavar="COMMAND")
    sub.required = True
    p = sub.add_parser("snapshot", help="读取当前实时画布快照、revision 与库信息")
    p.add_argument("model", help="已打开并授权实时协作的模型路径（只用于定位信箱哈希）")
    _add_common(p)
    p = sub.add_parser("edit", help="按 ifRevision 提交 plan/layout 一步编辑")
    p.add_argument("model")
    p.add_argument("--revision", required=True, help="snapshot 得到的当前 revision")
    p.add_argument("--request", required=True, help="仅含 args 的 JSON 文件：{plan?, layout?}")
    _add_common(p)
    p = sub.add_parser("insert.preview", help="预览从组合模块库插入实例（不改画布）")
    p.add_argument("model")
    p.add_argument("--request", required=True, help="平铺 insert 请求体 JSON（不含 token）")
    p.add_argument("--revision", default=None, help="可选 ifRevision")
    _add_common(p)
    p = sub.add_parser("insert.apply", help="带 expected 提交组合模块插入（一步可撤销）")
    p.add_argument("model")
    p.add_argument("--revision", required=True, help="snapshot 得到的当前 revision")
    p.add_argument("--request", required=True, help="平铺 insert 请求体 JSON（含 expected）")
    _add_common(p)
    return parser


def _load_args_file(path, op):
    try:
        raw = _read_regular(path, MAX_REQUEST_BYTES)
    except FileNotFoundError as exc:
        raise LiveError("usage", "找不到 --request 文件: " + str(path)) from exc
    except (OSError, ValueError) as exc:
        raise LiveError("usage", "无法读取 --request 文件: " + str(exc)) from exc
    try:
        value = _strict_json(raw)
    except ValueError as exc:
        raise LiveError("usage", " --request 不是有效 JSON: " + str(exc)) from exc
    if not isinstance(value, dict):
        raise LiveError("usage", "--request JSON 顶层必须是对象（仅含 args，不含 op/session/token）")
    return value


def _emit(value):
    text = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
    try:
        sys.stdout.write(text)
    except UnicodeEncodeError:
        sys.stdout.write(json.dumps(value, ensure_ascii=True, indent=2) + "\n")
    sys.stdout.flush()


def main(argv=None):
    """CLI entry.  Returns 0 success, 1 business/timeout/no-session, 2 usage."""
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    op_for_error = next((a for a in raw_argv if a in OPS), "unknown")
    try:
        args = build_parser().parse_args(raw_argv)
        op = args.command
        op_for_error = op
        if args.timeout is None or args.timeout < 0:
            raise LiveError("usage", "--timeout 必须是非负秒数")
        ttl_ms = int(round(args.ttl * 1000))
        if ttl_ms > MAX_TTL_MS:
            raise LiveError("usage", "--ttl 不能超过 " + str(MAX_TTL_MS // 1000) + " 秒")
        revision = getattr(args, "revision", None)
        request_args = _load_args_file(args.request, op) if getattr(args, "request", None) else {}
        result = send_request(args.model, op, request_args, revision=revision,
                              timeout=args.timeout, ttl_ms=ttl_ms)
        _emit(result)
        if result.get("ok") is True:
            return 0
        return 2 if result.get("status") == "usage" else 1
    except LiveError as exc:
        _emit(_failure(op_for_error, exc.status, exc.message))
        return 2 if exc.status == "usage" else 1
    except SystemExit as exc:
        code = exc.code
        if code is None:
            return 0
        if isinstance(code, int):
            return code
        return 2
    except KeyboardInterrupt:
        _emit(_failure(op_for_error, "interrupted", "已中断；请求若已发送，请重新 snapshot 核实，不要盲目重放。"))
        return 1
    except Exception as exc:  # never leak a traceback instead of the one JSON object
        _emit(_failure(op_for_error, "error", type(exc).__name__ + ": " + str(exc)))
        return 1


if __name__ == "__main__":
    sys.exit(main())
