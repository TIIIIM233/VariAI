"""Listener-free in-memory request transport for the native WebView2 window.

LocalTransport reuses the real vari_ai.app.server._Handler routing and the
desktop.bridge.attach_desktop menu/import semantics over the private parent to
host JSON-lines pipe.  It never binds a network listener, starts a thread or a
process: every protocol message is dispatched through an in-memory handler
instance whose response is captured from an in-memory wfile.

The pipe replaces the loopback TCP gate with a virtual-host gate:
* Host must be exactly the app virtual host variai.invalid (default https port).
* Origin, when present, must be exactly https://variai.invalid; an absent Origin
  is tolerated for top-level navigation and same-pipe messages.
* State-changing routes still require the real X-VariAI-Request: 1 header; this
  transport never synthesises that header, Origin or Host for a forged request.
* Only the home page (/ and /index.html) and /api/* are reachable; absolute,
  scheme/netloc, traversal or arbitrary local file paths are refused and never
  read from disk.  The host owns its own close confirmation; no close route is
  added here.
"""

from __future__ import annotations

import http.client
import inspect
import io
import json
import os
from http import HTTPStatus
from pathlib import Path
from urllib.parse import unquote, urlsplit

from vari_ai import subgraph_store as store
from vari_ai.app.server import _Handler
from vari_ai.errors import DocumentError
from desktop.bridge import attach_desktop
from desktop.ai_live import (
    AI_BODY_LIMIT,
    AI_POST_PATHS,
    AI_PREFIX,
    AI_REPLY_BODY_LIMIT,
    AI_REPLY_PATH,
    AI_STATUS_PATH,
    LiveSession,
)

_CR = chr(13)
_LF = chr(10)
_CRLF = _CR + _LF
_CRLF_B = _CRLF.encode("ascii")
_BACKSLASH = chr(92)

_VIRTUAL_HOST = "variai.invalid"
_VIRTUAL_HOST_AUTHORITIES = frozenset({"variai.invalid", "variai.invalid:443"})
_VIRTUAL_ORIGIN = "https://variai.invalid"
_HOME_TARGETS = frozenset({"/", "/index.html"})
_API_PREFIX = "/api/"
_ALLOWED_METHODS = frozenset({"GET", "PUT", "POST"})
_DESKTOP_REFRESH_PATH = "/api/desktop/refresh"
_REFRESH_BODY_LIMIT = 4 * 1024
_AI_NEXT_PATH = "/api/ai/next"
_ABSENT = object()

# Native-window copy adaptations applied ONLY to the home page served through
# this pipe transport.  desktop/bridge.py and the old explicit serve path keep
# their original browser-oriented copy; these replacements never touch them.
_COPY_REPLACEMENTS = (
    (">管理窗口</button>", ">当前模型信息</button>"),
    ("管理窗口将打开", "将在此窗口打开"),
    ("连接本地桌面服务", "访问桌面应用"),
)


class _TransportServer:
    """Minimal non-listening stand-in for the running app server the handler expects."""

    def __init__(self, state, dispatch):
        self.state = state
        self.RequestHandlerClass = _Handler
        self._variai_desktop_dispatch = dispatch


def _file_signature(path):
    """(mtime_ns, size, ino) for one fixed file, or None when unstatable."""
    if path is None:
        return None
    try:
        info = os.stat(path)
    except OSError:
        return None
    return (info.st_mtime_ns, info.st_size, info.st_ino)


def _catalog_signature(state):
    """Metadata of the two fixed catalog files; missing attrs mean absent."""
    ops_path = getattr(state, "ops_path", None)
    library_dir = getattr(state, "library_dir", None)
    library_path = (
        Path(library_dir) / store.LIBRARY_FILE if library_dir is not None else None
    )
    return (_file_signature(ops_path), _file_signature(library_path))


def _accepts_before_take(live):
    """Whether ``live.handle`` accepts the optional per-call refresh hook."""
    try:
        parameter = inspect.signature(live.handle).parameters.get("before_take")
    except (AttributeError, TypeError, ValueError):
        return False
    return parameter is not None and parameter.kind in (
        inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)


def _pipe_reject_forbidden(handler, *, drain=False):
    """Virtual-host/Origin/Sec-Fetch gate for the private pipe.

    Mirrors the structure and Chinese envelopes of _Handler._reject_forbidden,
    but the authority is the WebView2 virtual host rather than a loopback TCP
    address.  Returns True when the response was already written and dispatch
    must stop; False when the request may continue to the native route checks.
    """
    raw_host = (handler.headers.get("Host") or "").strip().lower()
    if raw_host not in _VIRTUAL_HOST_AUTHORITIES:
        if drain:
            handler._drain_small_body()
        handler._respond_failure(
            HTTPStatus.FORBIDDEN, "", "forbidden",
            "只接受应用虚拟主机访问（Host 必须是 variai.invalid）",
        )
        return True

    origin = handler.headers.get("Origin")
    if origin is not None and origin.strip():
        if origin.strip().lower() != _VIRTUAL_ORIGIN:
            if drain:
                handler._drain_small_body()
            handler._respond_failure(
                HTTPStatus.FORBIDDEN, "", "forbidden",
                "请求来源（Origin）不被允许",
            )
            return True

    site = handler.headers.get("Sec-Fetch-Site")
    if site is not None and site.strip():
        site_allowed = site.strip().lower() in ("same-origin", "none")
        if not site_allowed and not handler._is_homepage_navigation():
            if drain:
                handler._drain_small_body()
            handler._respond_failure(
                HTTPStatus.FORBIDDEN, "", "forbidden",
                "不允许跨站请求（Sec-Fetch-Site）",
            )
            return True
    return False


def _build_pipe_handler_class(server, dispatch, live):
    """Attach the desktop bridge once, then adapt the transport-level gate."""
    attach_desktop(server, dispatch, native=True)
    desktop_cls = server.RequestHandlerClass
    seen = _catalog_signature(server.state)
    # After one refresh hint withheld the queue, the next poll must let it
    # through even without a refresh (the page may be busy), so hints never
    # starve queued work or repeat back-to-back.
    held = False
    held_boot = None
    with_probe = _accepts_before_take(live)

    class _PipeHandler(desktop_cls):
        def log_message(self, *args, **kwargs):
            return None

        def log_request(self, *args, **kwargs):
            return None

        def _reject_forbidden(self, *, drain=False):
            return _pipe_reject_forbidden(self, drain=drain)

        def do_GET(self):
            target = self._request_target()
            if target.startswith(AI_PREFIX):
                if self._reject_forbidden():
                    return
                if target != AI_STATUS_PATH:
                    self._respond_missing(target)
                    return
                self._respond_json(HTTPStatus.OK, live.handle("GET", target, None))
                return
            if target == _DESKTOP_REFRESH_PATH:
                if self._reject_forbidden():
                    return
                self._respond_json(
                    HTTPStatus.METHOD_NOT_ALLOWED,
                    {"ok": False, "errors": [{"path": "", "code": "method",
                                              "message": "刷新接口只接受 POST 请求"}]},
                    {"Allow": "POST"},
                )
                return
            super().do_GET()

        def do_POST(self):
            target = self._request_target()
            if target.startswith(AI_PREFIX):
                if self._reject_forbidden(drain=True):
                    return
                self._handle_ai_post(target)
                return
            if target == _DESKTOP_REFRESH_PATH:
                self._handle_refresh()
                return
            super().do_POST()

        def _read_gated_body(self, limit):
            """Shared Host/Origin/body/JSON-type/marker gate for native POSTs."""
            if self._reject_forbidden(drain=True):
                return None
            body = self._read_body(limit=limit)
            if body is None:
                return None
            if not self._is_json_request():
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "content-type",
                    "请求必须使用 Content-Type: application/json",
                )
                return None
            if self.headers.get("X-VariAI-Request") != "1":
                self._respond_failure(
                    HTTPStatus.FORBIDDEN, "", "forbidden",
                    "缺少或错误的 X-VariAI-Request 请求头",
                )
                return None
            return body

        def _parse_json_object(self, body, label):
            try:
                payload = json.loads(body.decode("utf-8"))
            except (ValueError, UnicodeDecodeError, RecursionError) as exc:
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "json",
                    f"{label}不是合法 JSON: {exc}",
                )
                return None
            if not isinstance(payload, dict):
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "request",
                    f"{label}体必须是 JSON 对象",
                )
                return None
            return payload

        def _handle_refresh(self):
            """Reload only the in-memory catalog on the fixed native route."""
            nonlocal seen, held
            body = self._read_gated_body(_REFRESH_BODY_LIMIT)
            if body is None:
                return
            payload = self._parse_json_object(body, "刷新请求")
            if payload is None:
                return
            if payload:
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "request",
                    "刷新请求体必须严格是空的 JSON 对象 {}，不接受路径或额外字段",
                )
                return
            if getattr(live, "_current", None) is not None:
                self._respond_failure(
                    HTTPStatus.CONFLICT, "", "busy",
                    "AI 实时协作正在处理请求，请在它完成后再刷新",
                )
                return
            # Remember before loading so a write racing the load still prompts.
            seen = _catalog_signature(server.state)
            held = False
            try:
                from desktop.catalog_refresh import refresh_catalog
                result = refresh_catalog(server.state)
            except DocumentError as exc:
                self._respond_json(
                    HTTPStatus.BAD_REQUEST, {"ok": False, "errors": exc.issues})
                return
            except Exception as exc:
                self._respond_failure(
                    HTTPStatus.INTERNAL_SERVER_ERROR, "", "internal",
                    "无法刷新算子与图库: " + str(exc),
                )
                return
            if not isinstance(result, dict):
                self._respond_failure(
                    HTTPStatus.INTERNAL_SERVER_ERROR, "", "internal",
                    "刷新算子与图库没有返回有效结果",
                )
                return
            self._respond_json(HTTPStatus.OK, result)

        def _handle_ai_post(self, target):
            nonlocal held
            # Only /reply can carry a full snapshot; every other AI POST keeps
            # the small 4 MiB limit.  A reply may be up to 20 MiB so a >16 MiB
            # snapshot reaches the explicit rejected/too-large receipt path.
            limit = AI_REPLY_BODY_LIMIT if target == AI_REPLY_PATH else AI_BODY_LIMIT
            body = self._read_gated_body(limit)
            if body is None:
                return
            if target == AI_STATUS_PATH:
                self._respond_json(HTTPStatus.METHOD_NOT_ALLOWED, {
                    "ok": False, "status": "rejected",
                    "errors": [{"path": "", "code": "method",
                                "message": "AI 状态接口只接受 GET 请求"}],
                })
                return
            if target not in AI_POST_PATHS:
                self._respond_missing(target)
                return
            payload = self._parse_json_object(body, "AI 实时协作请求")
            if payload is None:
                return
            probe = {"checked": False, "changed": False}
            before_take = None
            if target == _AI_NEXT_PATH and with_probe:
                def before_take():
                    nonlocal held, held_boot
                    probe["checked"] = True
                    probe["changed"] = _catalog_signature(server.state) != seen
                    if not probe["changed"]:
                        held = False
                        return False
                    boot = getattr(live, "boot_id", None)
                    if held and boot == held_boot:
                        # The page already got a hint and did not refresh;
                        # never preempt twice in a row, let the queue through.
                        held = False
                        return False
                    held = True
                    held_boot = boot
                    return True
            try:
                if before_take is None:
                    result = live.handle("POST", target, payload)
                else:
                    result = live.handle("POST", target, payload,
                                         before_take=before_take)
            except Exception as exc:
                self._respond_failure(
                    HTTPStatus.INTERNAL_SERVER_ERROR, target, "internal",
                    "AI 实时协作请求处理失败: " + str(exc),
                )
                return
            if (target == _AI_NEXT_PATH and isinstance(result, dict)
                    and result.get("ok") is True
                    and result.get("request", _ABSENT) is None):
                if before_take is not None:
                    # The per-call probe already read both files once.
                    changed = probe["checked"] and probe["changed"]
                else:
                    changed = _catalog_signature(server.state) != seen
                if changed:
                    result = dict(result)
                    result["refreshNeeded"] = True
            self._respond_json(HTTPStatus.OK, result)

    server.RequestHandlerClass = _PipeHandler
    return _PipeHandler


class LocalTransport:
    """Dispatch native host protocol messages through the real app handler."""

    def __init__(self, state, dispatch, *, live=None):
        if not callable(dispatch):
            raise TypeError("dispatch 必须是可调用对象（通常是 actions.put）")
        self.state = state
        self.dispatch = dispatch
        self.live = live if live is not None else LiveSession(state)
        self._server = _TransportServer(state, dispatch)
        self._handler_cls = _build_pipe_handler_class(
            self._server, dispatch, self.live)

    def request(self, message):
        mid = message.get("id") if isinstance(message, dict) else None
        envelope_error = self._envelope_error(message)
        if envelope_error is not None:
            return self._error_response(mid, HTTPStatus.BAD_REQUEST, "request",
                                        envelope_error)

        method = message["method"]
        path = message["path"]
        raw_headers = message.get("headers") or {}
        body_text = message.get("body") or ""

        try:
            handler = self._new_handler(method, path, raw_headers, body_text)
        except ValueError as exc:
            return self._error_response(mid, HTTPStatus.BAD_REQUEST, "request",
                                        str(exc))

        if method not in _ALLOWED_METHODS:
            handler._respond_json(
                HTTPStatus.METHOD_NOT_ALLOWED,
                {"ok": False, "errors": [{"path": "", "code": "method",
                                          "message": "本地传输只接受 GET、PUT、POST 请求"}]},
                {"Allow": "GET, PUT, POST"},
            )
            return self._collect(mid, handler)

        rejection = self._path_rejection(path)
        if rejection is not None:
            kind, target = rejection
            if kind == "missing":
                handler._respond_missing(target)
            else:
                handler._respond_failure(
                    HTTPStatus.FORBIDDEN, "", "forbidden",
                    "请求必须是应用内相对路径，不接受绝对地址、主机名、目录跳转或本地文件路径",
                )
            return self._collect(mid, handler)

        try:
            if method == "GET":
                handler.do_GET()
            elif method == "PUT":
                handler.do_PUT()
            else:
                handler.do_POST()
        except Exception as exc:  # never let one message kill the read loop
            if not handler.wfile.getvalue():
                try:
                    handler._respond_failure(
                        HTTPStatus.INTERNAL_SERVER_ERROR, "", "internal",
                        "本地请求处理失败: " + str(exc),
                    )
                except Exception:
                    pass
        return self._collect(mid, handler)

    # -- internals ---------------------------------------------------------

    def _envelope_error(self, message):
        if not isinstance(message, dict):
            return "请求消息必须是 JSON 对象"
        mid = message.get("id")
        if not isinstance(mid, int) or isinstance(mid, bool) or mid <= 0:
            return "请求 id 必须是正整数"
        if not isinstance(message.get("method"), str):
            return "请求 method 必须是字符串"
        if not isinstance(message.get("path"), str):
            return "请求 path 必须是字符串"
        headers = message.get("headers")
        if headers is not None and not isinstance(headers, dict):
            return "请求 headers 必须是对象"
        body = message.get("body")
        if body is not None and not isinstance(body, str):
            return "请求 body 必须是 UTF-8 文本"
        return None

    def _error_response(self, mid, status, code, message):
        return {
            "id": mid,
            "status": status,
            "headers": {"Content-Type": "application/json; charset=utf-8"},
            "body": json.dumps(
                {"ok": False, "errors": [{"path": "", "code": code, "message": message}]},
                ensure_ascii=False),
        }

    def _new_handler(self, method, path, raw_headers, body_text):
        body_bytes = body_text.encode("utf-8") if isinstance(body_text, str) else bytes(body_text)
        safe_headers = {}
        for key, value in (raw_headers or {}).items():
            if not isinstance(key, str) or not isinstance(value, str):
                raise ValueError("请求头名称和值必须是字符串")
            if _CR in key or _LF in key or _CR in value or _LF in value:
                raise ValueError("请求头包含非法控制字符")
            lower_key = key.lower()
            # Framing headers are re-derived from the JSON message body.  They
            # are transport metadata, never security credentials; Host, Origin,
            # X-VariAI-Request and Sec-Fetch-* pass through untouched.
            if lower_key in ("content-length", "transfer-encoding"):
                continue
            safe_headers[key] = value
        safe_headers["Content-Length"] = str(len(body_bytes))

        header_lines = [key + ": " + value for key, value in safe_headers.items()]
        header_block = _CRLF.join(header_lines) + _CRLF + _CRLF
        parsed_headers = http.client.parse_headers(
            io.BytesIO(header_block.encode("utf-8")))

        handler = self._handler_cls.__new__(self._handler_cls)
        handler.server = self._server
        handler.rfile = io.BytesIO(body_bytes)
        handler.wfile = io.BytesIO()
        handler.headers = parsed_headers
        handler.command = method
        handler.path = path
        handler.request_version = "HTTP/1.1"
        handler.requestline = method + " " + path + " HTTP/1.1"
        handler.raw_requestline = handler.requestline.encode("ascii", "replace")
        handler.close_connection = True
        handler.client_address = ("pipe", 0)
        handler.request = None
        handler._headers_buffer = []
        return handler

    def _path_rejection(self, path):
        """Return ("forbidden", path), ("missing", target), or None."""
        try:
            parsed = urlsplit(path)
        except ValueError:
            return ("forbidden", path)
        if parsed.scheme or parsed.netloc or not path.startswith("/"):
            return ("forbidden", path)
        target = parsed.path
        try:
            decoded = unquote(target)
        except Exception:
            decoded = target
        if _BACKSLASH in decoded or any(seg == ".." for seg in decoded.split("/")):
            return ("forbidden", path)
        if target not in _HOME_TARGETS and not target.startswith(_API_PREFIX):
            return ("missing", target)
        return None

    def _collect(self, mid, handler):
        raw = handler.wfile.getvalue()
        status, headers, body = self._parse_raw(raw)
        if status == 200 and self._is_home_html(handler, headers):
            # Serving the trusted native homepage starts a new page boot: every
            # prior authorization, claim and trusted handle is revoked here.
            self.live.on_homepage()
            body = self._adapt_home(body)
            headers["Content-Length"] = str(len(body.encode("utf-8")))
        return {"id": mid, "status": status, "headers": headers, "body": body}

    def _is_home_html(self, handler, headers):
        content_type = ""
        for key, value in headers.items():
            if key.lower() == "content-type":
                content_type = value
                break
        if not content_type.startswith("text/html"):
            return False
        try:
            target = urlsplit(handler.path).path
        except ValueError:
            target = handler.path
        return target in _HOME_TARGETS

    def _adapt_home(self, body):
        for old, new in _COPY_REPLACEMENTS:
            body = body.replace(old, new)
        return body

    def _parse_raw(self, raw):
        if not raw:
            return (500, {"Content-Type": "application/json; charset=utf-8"},
                    json.dumps({"ok": False, "errors": [{"path": "", "code": "internal",
                                "message": "本地传输未产生响应"}]}, ensure_ascii=False))
        separator = _CRLF_B + _CRLF_B
        idx = raw.find(separator)
        if idx < 0:
            return (502, {"Content-Type": "application/json; charset=utf-8"},
                    json.dumps({"ok": False, "errors": [{"path": "", "code": "bad-gateway",
                                "message": "本地响应格式无效"}]}, ensure_ascii=False))
        head = raw[:idx]
        body_bytes = raw[idx + len(separator):]
        lines = head.split(_CRLF_B)
        status = 500
        if lines:
            parts = lines[0].decode("latin-1", "replace").split(" ", 2)
            if len(parts) >= 2:
                try:
                    status = int(parts[1])
                except ValueError:
                    status = 502
        header_block = _CRLF_B.join(lines[1:]) + _CRLF_B + _CRLF_B
        headers = {}
        try:
            msg = http.client.parse_headers(io.BytesIO(header_block))
            headers = {key: value for key, value in msg.items()}
        except Exception:
            headers = {}
        body = body_bytes.decode("utf-8", errors="replace")
        return status, headers, body
