"""Loopback HTTP server: the model API and the static web shell.

The server is the only authority for validation and shape inference; the
frontend holds nothing but the document the server last accepted.  It binds
loopback only, has no authentication, and serves the frontend straight from
`static/` so there is no build step.
"""

from __future__ import annotations

import contextlib
import copy
import ipaddress
import json
import socket
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from .. import subgraph_index as sidx
from .. import subgraph_ports as sp
from .. import subgraph_store as store
from ..document import Document
from ..errors import DocumentError
from ..graph import BaseGraph
from ..shape_ops import ShapeOp, ShapeOpError, installed_shape_ops
from . import layout_store
from . import op_store
from . import subgraph_service
from .catalog import catalog

_STATIC_ROOT = Path(__file__).resolve().parent / "static"

_EMPTY_DOCUMENT: dict[str, Any] = {"version": 2, "variables": {}, "modules": {}}

_CONTENT_TYPES = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
}

_INDEX = "index.html"

#: Hard cap for the JSON bodies of the new /api/ops endpoints (16 KiB).
_MAX_OP_BODY = 16 * 1024
_OPS_PATH = "/api/ops"
_OPS_PREVIEW_PATH = "/api/ops/preview"
#: Top-level keys the ops endpoints accept.  ``inputs`` is meaningful for
#: preview and tolerated (ignored) on register, as the pre-beta.3 handler did.
#: ``ports`` declares optional dynamic ports; ``outputCount`` is preview-only.
_OPS_REQUEST_FIELDS = frozenset(
    {"source", "inputs", "paramDefs", "description", "params", "ports",
     "outputCount"}
)


def _ops_with_origin(ops: list[dict[str, object]]) -> list[dict[str, object]]:
    """Shallow-copy catalog entries and add the read-only HTTP `origin`.

    Public `catalog()` stays exactly as before; only the two HTTP responses
    carry the extra field so the palette can split web-registered shape ops
    from builtin/imported modules without touching model data.
    """
    installed = installed_shape_ops()
    return [
        {**entry, "origin": "shape" if entry.get("op") in installed else "module"}
        for entry in ops
    ]


#: Hard cap for versioned subgraph request bodies (64 KiB).
_MAX_SUBGRAPH_BODY = 64 * 1024
_SUBGRAPH_PREFIX = "/api/subgraphs/"
_SUBGRAPH_ROUTES = {
    "publish/preview": subgraph_service.publish_preview,
    "publish": subgraph_service.publish,
    "insert/preview": subgraph_service.insert_preview,
    "insert": subgraph_service.insert,
    "upgrade/preview": subgraph_service.upgrade_preview,
    "upgrade": subgraph_service.upgrade,
    "detach": subgraph_service.detach,
    "edit-copy": subgraph_service.edit_copy,
    "embedded/preview": subgraph_service.embedded_preview,
    "embedded": subgraph_service.embedded,
}
_SUBGRAPH_STATUS = {
    "module-not-found": HTTPStatus.NOT_FOUND,
    "version-not-found": HTTPStatus.NOT_FOUND,
    "instance-not-found": HTTPStatus.NOT_FOUND,
    "stale-preview": HTTPStatus.CONFLICT,
    "stale-binding": HTTPStatus.CONFLICT,
    "publish-conflict": HTTPStatus.CONFLICT,
    "module-exists": HTTPStatus.CONFLICT,
    "definition-mismatch": HTTPStatus.CONFLICT,
    "source-missing": HTTPStatus.CONFLICT,
    "upgrade-target": HTTPStatus.CONFLICT,
    "locked-ancestor": HTTPStatus.CONFLICT,
    "bound-instance": HTTPStatus.CONFLICT,
    "binding-locked": HTTPStatus.CONFLICT,
    "embedded-incompatible": HTTPStatus.CONFLICT,
    "embedded-input": HTTPStatus.BAD_REQUEST,
    "embedded-invalid": HTTPStatus.BAD_REQUEST,
    "embedded-unknown": HTTPStatus.BAD_REQUEST,
    "library-unavailable": HTTPStatus.SERVICE_UNAVAILABLE,
    "io": HTTPStatus.INTERNAL_SERVER_ERROR,
    "index-io": HTTPStatus.INTERNAL_SERVER_ERROR,
}


#: Hard cap for the independent layout sidecar POST body (256 KiB).
_MAX_LAYOUT_BODY = 256 * 1024
_LAYOUT_PATH = "/api/layout"


class LoopbackOnlyError(ValueError):
    """A bind host outside loopback was requested; the app has no authentication."""


def _is_loopback(host: str) -> bool:
    """Accept only names and addresses that no other machine can reach."""
    name = host.strip().lower()
    if name == "localhost":
        return True
    try:
        return ipaddress.ip_address(name).is_loopback
    except ValueError:
        return False


def _is_ipv6(host: str) -> bool:
    """Decide which socket family a loopback host needs; ::1 is IPv6."""
    try:
        return ipaddress.ip_address(host.strip().lower()).version == 6
    except ValueError:
        return False


def _host_name(value: str) -> str | None:
    """Extract the host part of a Host header, rejecting malformed values."""
    host = value.strip()
    if not host:
        return None
    if host.startswith("["):
        end = host.find("]")
        if end < 0:
            return None
        name = host[1:end]
        rest = host[end + 1:]
        if rest and (not rest.startswith(":") or not rest[1:].isdigit()):
            return None
        return name
    if host.count(":") == 1:
        name, port = host.rsplit(":", 1)
        if not port.isdigit():
            return None
        return name
    return host


def _host_allowed(value: str | None) -> bool:
    """Every loopback name or address is allowed, including 127/8 and [::1]."""
    if value is None:
        return False
    name = _host_name(value)
    return name is not None and _is_loopback(name)


def _origin_allowed(origin: str | None, host: str) -> bool:
    """A present Origin must be exactly http:// plus this request's Host."""
    if origin is None:
        return True
    return origin.strip().lower() == f"http://{host.strip()}".lower()


def _fetch_site_allowed(value: str | None) -> bool:
    """Sec-Fetch-Site, when sent, must be same-origin or none."""
    if value is None:
        return True
    return value.strip().lower() in ("same-origin", "none")


def _op_error_issue(exc: ShapeOpError) -> dict[str, object]:
    """Render one ShapeOpError as the shared located issue envelope."""
    if exc.path is not None:
        path = exc.path
    elif exc.line is not None:
        path = f"第 {exc.line} 行第 {exc.column or 1} 列"
    else:
        path = ""
    issue: dict[str, object] = {
        "path": path,
        "code": exc.code,
        "message": exc.message,
    }
    if exc.line is not None:
        issue["line"] = exc.line
        issue["column"] = exc.column or 1
    return issue


def _metadata_error_path(message: str) -> str:
    """Best-effort field location for a raw ValueError from parameters.py.

    ShapeOpError normally carries an explicit path (paramDefs.<name>,
    params.<name>, description); this helper is only the fallback envelope
    for unexpected ValueError escapes, keeping the message intact.
    """
    lowered = message.lower()
    if "ports" in lowered or "端口" in message:
        return "ports"
    if "description" in lowered or "描述" in message or "说明" in message:
        return "description"
    if "params." in lowered or ("params" in lowered and "paramdefs" not in lowered):
        return "params"
    return "paramDefs"


def _shape_table(document: Document) -> dict[str, list[Any]]:
    """Render every known shape as the JSON array the frontend expects."""
    return {name: list(shape) for name, shape in document.shapes().items()}


def _scope_shapes(document: Document) -> dict[str, dict[str, list[Any]]]:
    """Render per-scope shape tables keyed by the scope path.

    The root table (key ``""``) stays root-compatible with the flat ``shapes``
    field.  Every nested subgraph gets its own table holding the shapes visible
    from that scope: the nearest declaration wins, so a private variable that
    shadows an outer name reports its own shape instead of the outer one.  A
    shape counts as known when the variable was declared with one or inference
    produced a non-empty shape, exactly as :meth:`Document.shapes` decides.
    """
    table: dict[str, dict[str, list[Any]]] = {}
    _walk_scope_shapes(document.graph, "", {}, table)
    return table


def _walk_scope_shapes(
    graph: BaseGraph,
    key: str,
    inherited: dict[str, Any],
    table: dict[str, dict[str, list[Any]]],
) -> None:
    """Record one scope's visible shapes, then recurse into every subgraph."""
    visible = dict(inherited)
    variables = [*graph.variables.values(), *getattr(graph, "detached", {}).values()]
    for variable in variables:
        visible[variable.name] = variable
    table[key] = {
        name: list(variable.shape)
        for name, variable in visible.items()
        if variable.declared is not None or variable.shape
    }
    for name, node in graph.modules.items():
        if isinstance(node, BaseGraph):
            child = f"{key}/{name}" if key else name
            _walk_scope_shapes(node, child, visible, table)


def _unreadable(path: Path, exc: Exception) -> DocumentError:
    """Locate a model-file read failure by path, so the CLI can report it."""
    code = "encoding" if isinstance(exc, UnicodeDecodeError) else "io"
    message = f"无法读取模型文件: {exc}"
    return DocumentError(
        message, [{"path": str(path), "code": code, "message": message}]
    )


class AppState:
    """The model currently in memory: its text, graph, and shape table.

    Construction reads `path`; a missing file starts the empty document, so
    the app can open a model that does not exist yet.  An existing file must
    load: a document that cannot be read (permissions, a directory, bytes
    that are not UTF-8) or fails to parse raises `DocumentError` with a
    located issue, and the CLI reports it instead of serving a half-valid
    graph.  `text` is always the canonical dump of the loaded document, so
    the API and a later save agree.
    """

    def __init__(self, path: Path, library_dir: "Path | str | None" = None) -> None:
        self.path = Path(path)
        self.ops_path = op_store.ops_path(self.path)
        # Layout sidecar path only; read on demand so a bad or missing file
        # never blocks model startup, open or save.
        self.layout_path = layout_store.layout_path(self.path)
        # Shape ops load before the model: their names must be registered
        # before Document.load rebuilds and infers nodes that reference them.
        self.ops: dict[str, ShapeOp] = op_store.load_ops(self.path)
        # Startup only resolves the library location; it never reads or creates it.
        self.library_dir = (
            Path(library_dir) if library_dir is not None else store.default_library_dir()
        )
        existed = self.path.exists()
        try:
            source = (
                self.path.read_text(encoding="utf-8")
                if existed
                else json.dumps(_EMPTY_DOCUMENT)
            )
        except (OSError, UnicodeDecodeError) as exc:
            raise _unreadable(self.path, exc) from exc
        self.document = Document.load(source)
        self.text = self.document.dump()
        self.shapes = _shape_table(self.document)
        self.scope_shapes = _scope_shapes(self.document)
        # A file already in canonical dump form has no pending model rewrite;
        # a missing or non-canonical file keeps digest None so first save writes.
        self.saved_model_digest = (
            sp.model_digest(self.text) if existed and source == self.text else None
        )
        index = sidx.read_index(self.path, self.text)
        self.bindings: list[dict[str, Any]] = index["bindings"]
        self.index_warning = index["warning"]
        self.saved_bindings: list[dict[str, Any]] = copy.deepcopy(self.bindings)
        self.index_present = sidx.index_path(self.path).exists()
        self.index_pending = False

    def payload(self) -> dict[str, Any]:
        """The one response envelope shared by GET and a successful PUT."""
        return {
            "ok": True,
            "doc": json.loads(self.text),
            "shapes": self.shapes,
            "scope_shapes": self.scope_shapes,
            "errors": [],
            "subgraphs": {
                "bindings": self.bindings,
                "warnings": [self.index_warning] if self.index_warning else [],
            },
        }

    def replace(self, payload: object) -> dict[str, Any]:
        """Validate a whole document and adopt it only when it loads.

        A description-only edit takes the Document fast path first: it
        updates the text without re-inferring the graph.  Anything else (or
        a decline) is re-serialised and fully reloaded exactly as before, so
        validation always sees the same JSON text a reload would.  Binding
        reconciliation runs for both paths; on failure old state is untouched.
        """
        document = (
            self.document.try_description_update(payload)
            if isinstance(payload, dict)
            else None
        )
        if document is None:
            try:
                text = json.dumps(payload)
            except (TypeError, ValueError) as exc:
                message = f"文档无法序列化为 JSON: {exc}"
                raise DocumentError(
                    message, [{"path": "", "code": "json", "message": message}]
                ) from exc
            document = Document.load(text)
        # Reconcile bindings only after the whole document loads; a locked
        # instance change rejects the entire PUT before any state is adopted.
        new_bindings = subgraph_service.reconcile_after_put(
            self.document, document, self.bindings
        )
        self._adopt_document(document, new_bindings)
        return self.payload()

    def _adopt_document(self, document: Document, bindings: list | None = None) -> None:
        """Atomically replace the loaded document, text and shape tables."""
        self.document = document
        self.text = document.dump()
        self.shapes = _shape_table(document)
        self.scope_shapes = _scope_shapes(document)
        if bindings is not None:
            self.bindings = bindings

    def _write_model(self) -> None:
        """Write the canonical text atomically: a temp file then a replace.

        Writing beside the target keeps the rename on one filesystem, so a
        reader never observes a half-written model file; a failed write
        removes its temp file and propagates the OSError for a 500.
        """
        temporary = self.path.with_suffix(self.path.suffix + ".tmp")
        try:
            temporary.write_text(self.text, encoding="utf-8")
            temporary.replace(self.path)
        except OSError:
            with contextlib.suppress(OSError):
                temporary.unlink()
            raise

    def save(self) -> dict[str, Any]:
        """Delegate model-then-index persistence and pending retry to service."""
        return subgraph_service.save_state(self)

    def register_op(
        self,
        source: str,
        param_defs: "dict[str, object] | None" = None,
        description: str = "",
        params: "dict[str, object] | None" = None,
        ports: "dict[str, object] | None" = None,
    ) -> ShapeOp:
        """Persist and install one web-registered shape op.

        The ops file is written before the op is installed; any failure leaves
        `self.ops`, the file, and the registry untouched.  The model document
        itself is never modified here.  Optional metadata (`paramDefs`,
        `description`, and new-mode `ports`) is part of the stored definition;
        `params` are preview instance values, validated but never persisted.
        """
        op = op_store.register_op(
            self.ops_path,
            self.ops,
            source,
            param_defs=param_defs,
            description=description,
            params=params,
            ports=ports,
        )
        self.ops[op.name] = op
        return op


class _Server(HTTPServer):
    """An HTTP server that carries the app state through to its handler."""

    daemon_threads = True

    def __init__(self, address: tuple[str, int], state: AppState) -> None:
        self.state = state
        # HTTPServer defaults to IPv4; ::1 needs the IPv6 family to bind.
        if _is_ipv6(address[0]):
            self.address_family = socket.AF_INET6
        super().__init__(address, _Handler)


class _Handler(BaseHTTPRequestHandler):
    """Serve `/api/model`, `/api/ops`, and the fixed files under `static/`."""

    server: _Server
    protocol_version = "HTTP/1.1"
    server_version = "VariAI"
    sys_version = ""

    def do_GET(self) -> None:
        if self._reject_forbidden():
            return
        try:
            target = urlsplit(self.path).path
        except ValueError:
            # A malformed URL must not take the request thread down with it.
            self._respond_missing(self.path)
            return
        if target == "/api/model":
            self._respond_json(
                HTTPStatus.OK,
                self.server.state.payload(),
                extra_headers={"X-VariAI-Layout": "1"},
            )
            return
        if target == _LAYOUT_PATH:
            self._handle_layout_get()
            return
        if target == "/api/ops":
            self._respond_ops()
            return
        if target == "/api/library":
            self._respond_json(
                HTTPStatus.OK, subgraph_service.library_payload(self.server.state)
            )
            return
        self._respond_static(target)

    def do_PUT(self) -> None:
        """Replace the whole document in memory; nothing touches the file.

        Host and same-origin guards run first; the body is then read before
        route and content checks so a client that is still sending it finishes
        cleanly before the response closes the connection.  A rejected request
        is never left half-read.
        """
        if self._reject_forbidden(drain=True):
            return
        body = self._read_body()
        if body is None:
            return
        target = self._request_target()
        if target != "/api/model":
            self._respond_missing(target)
            return
        if not self._is_json_request():
            self._respond_failure(
                HTTPStatus.BAD_REQUEST,
                "",
                "content-type",
                "请求必须使用 Content-Type: application/json",
            )
            return
        try:
            payload = json.loads(body)
        except ValueError as exc:
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "json",
                f"文档不是合法 JSON: {exc}",
            )
            return
        try:
            envelope = self.server.state.replace(payload)
        except (DocumentError, sp.SubgraphError) as exc:
            self._respond_json(
                HTTPStatus.BAD_REQUEST, {"ok": False, "errors": exc.issues}
            )
            return
        except Exception as exc:  # any other bug becomes a JSON 500
            self._respond_failure(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                "/api/model",
                "internal",
                f"无法更新文档: {exc}",
            )
            return
        self._respond_json(HTTPStatus.OK, envelope)

    def do_POST(self) -> None:
        """Save the model, register shape ops, or run versioned subgraph actions."""
        if self._reject_forbidden(drain=True):
            return
        target = self._request_target()
        if target in (_OPS_PATH, _OPS_PREVIEW_PATH):
            self._handle_ops_post(target)
            return
        if target.startswith(_SUBGRAPH_PREFIX):
            self._handle_subgraph_post(target)
            return
        if target == _LAYOUT_PATH:
            self._handle_layout_post(target)
            return
        if self._read_body() is None:
            return
        if target != "/api/model/save":
            self._respond_missing(target)
            return
        try:
            result = self.server.state.save()
        except OSError as exc:
            self._respond_failure(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                str(self.server.state.path),
                "io",
                f"无法保存模型文件: {exc}",
            )
            return
        except Exception as exc:  # any other bug becomes a JSON 500
            self._respond_failure(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                str(self.server.state.path),
                "internal",
                f"无法保存模型文件: {exc}",
            )
            return
        if result.get("errors"):
            self._respond_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"ok": False, "errors": result["errors"]},
            )
            return
        payload = self.server.state.payload()
        payload["saved"] = {
            "model": result.get("model"), "bindings": result.get("bindings")
        }
        self._respond_json(HTTPStatus.OK, payload)

    def _respond_layout_failure(self, message: str) -> None:
        self._respond_json(
            HTTPStatus.INTERNAL_SERVER_ERROR,
            {
                "ok": False,
                "warning": message,
                "errors": [
                    {"path": _LAYOUT_PATH, "code": "io", "message": message}
                ],
            },
        )

    def _handle_layout_get(self) -> None:
        """Return the optional layout sidecar; corruption only warns."""
        state = self.server.state
        try:
            data = layout_store.load_layout(state.path, state.text)
        except Exception as exc:  # a sidecar bug must never drop the request
            self._respond_layout_failure(f"无法读取布局: {exc}")
            return
        self._respond_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "version": data.get("version", layout_store.LAYOUT_VERSION),
                "model": data.get("model", ""),
                "positions": data.get("positions", {}),
                "edgeStyles": data.get("edgeStyles", {}),
                "warning": data.get("warning", ""),
            },
        )

    def _handle_layout_post(self, target: str) -> None:
        """Bounded, JSON-only, request-headered save of the fixed sidecar."""
        body = self._read_body(limit=_MAX_LAYOUT_BODY)
        if body is None:
            return
        if not self._is_json_request():
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "content-type",
                "请求必须使用 Content-Type: application/json",
            )
            return
        if self.headers.get("X-VariAI-Request") != "1":
            self._respond_failure(
                HTTPStatus.FORBIDDEN, "", "forbidden",
                "缺少或错误的 X-VariAI-Request 请求头",
            )
            return
        try:
            payload = json.loads(body)
        except (ValueError, RecursionError) as exc:
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "json",
                f"布局请求不是合法 JSON: {exc}",
            )
            return
        if not isinstance(payload, dict):
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "request",
                "布局请求体必须是 JSON 对象",
            )
            return
        positions = payload.get("positions")
        edge_styles = payload.get("edgeStyles")
        if not isinstance(positions, dict) or not isinstance(edge_styles, dict):
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "request",
                "布局请求体必须包含 positions 和 edgeStyles 对象",
            )
            return
        state = self.server.state
        try:
            result = layout_store.save_layout(
                state.path, state.text, positions, edge_styles
            )
        except Exception as exc:  # layout failures never disturb the model
            self._respond_layout_failure(f"无法保存布局: {exc}")
            return
        if not result.get("ok"):
            message = result.get("warning") or "无法保存布局"
            self._respond_layout_failure(message)
            return
        self._respond_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "saved": bool(result.get("saved")),
                "cleared": bool(result.get("cleared")),
                "noop": bool(result.get("noop")),
                "warning": result.get("warning", ""),
            },
        )

    def _reject_forbidden(self, *, drain: bool = False) -> bool:
        """Enforce loopback Host, same-origin Origin and Sec-Fetch-Site."""
        host = self.headers.get("Host")
        if not _host_allowed(host):
            if drain:
                self._drain_small_body()
            self._respond_failure(
                HTTPStatus.FORBIDDEN, "", "forbidden",
                "只接受回环主机访问（Host 必须是回环地址）",
            )
            return True
        origin = self.headers.get("Origin")
        if not _origin_allowed(origin, host or ""):
            if drain:
                self._drain_small_body()
            self._respond_failure(
                HTTPStatus.FORBIDDEN, "", "forbidden",
                "请求来源（Origin）不被允许",
            )
            return True
        site = self.headers.get("Sec-Fetch-Site")
        if not _fetch_site_allowed(site) and not self._is_homepage_navigation():
            if drain:
                self._drain_small_body()
            self._respond_failure(
                HTTPStatus.FORBIDDEN, "", "forbidden",
                "不允许跨站请求（Sec-Fetch-Site）",
            )
            return True
        return False

    def _is_homepage_navigation(self) -> bool:
        """Whether this is a top-level browser navigation to the editor shell.

        Opening the editor from a link on another local port sends
        Sec-Fetch-Site: same-site or cross-site, so only a GET document
        navigation whose path is / or /index.html is exempt from the
        Sec-Fetch-Site gate.  Host and Origin are still enforced above; no
        API, asset, non-navigation or embedded request is exempt.
        """
        if self.command != "GET":
            return False
        mode = self.headers.get("Sec-Fetch-Mode", "")
        dest = self.headers.get("Sec-Fetch-Dest", "")
        if mode.strip().lower() != "navigate" or dest.strip().lower() != "document":
            return False
        try:
            target = urlsplit(self.path).path
        except ValueError:
            return False
        return target in ("/", "/index.html")

    def _drain_small_body(self) -> None:
        """Consume a small rejected body so closing the socket does not reset.

        Only used after a request was already refused before routing; bodies
        over the ops limit are never read.
        """
        raw = self.headers.get("Content-Length")
        if raw is None:
            return
        try:
            length = int(raw)
        except ValueError:
            return
        if 0 <= length <= _MAX_OP_BODY:
            with contextlib.suppress(OSError):
                self.rfile.read(length)

    def _handle_ops_post(self, target: str) -> None:
        """Serve POST /api/ops/preview and POST /api/ops as bounded JSON."""
        body = self._read_body(limit=_MAX_OP_BODY)
        if body is None:
            return
        if not self._is_json_request():
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "content-type",
                "请求必须使用 Content-Type: application/json",
            )
            return
        if self.headers.get("X-VariAI-Request") != "1":
            self._respond_failure(
                HTTPStatus.FORBIDDEN, "", "forbidden",
                "缺少或错误的 X-VariAI-Request 请求头",
            )
            return
        try:
            payload = json.loads(body)
        except ValueError as exc:
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "json",
                f"请求不是合法 JSON: {exc}",
            )
            return
        if not isinstance(payload, dict):
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "request",
                "请求体必须是 JSON 对象",
            )
            return
        previewing = target == _OPS_PREVIEW_PATH
        unknown = sorted(set(payload) - _OPS_REQUEST_FIELDS)
        if unknown:
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, unknown[0], "unknown-field",
                f"请求包含未知字段: {unknown[0]}",
            )
            return
        if not previewing and "outputCount" in payload:
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "outputCount", "unknown-field",
                "注册请求不接受 outputCount 字段",
            )
            return
        source = payload.get("source")
        if not isinstance(source, str):
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "source", "request",
                "source 必须是字符串",
            )
            return
        # beta.3 optional metadata + preview instance values.  An omitted key
        # means no metadata / no values; an explicit null is a bad value, not
        # absence (stored values never use null for 'not configured').
        param_defs = None
        if "paramDefs" in payload:
            param_defs = payload["paramDefs"]
            if not isinstance(param_defs, dict):
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "paramDefs", "param",
                    "paramDefs 必须是对象（参数名到参数定义的映射）",
                )
                return
        description = ""
        if "description" in payload:
            description = payload["description"]
            if not isinstance(description, str):
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "description", "param",
                    "description 必须是字符串（多行纯文本）",
                )
                return
        params = None
        if "params" in payload:
            params = payload["params"]
            if not isinstance(params, dict):
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "params", "param",
                    "params 必须是对象（参数名到预览实例值的映射）",
                )
                return
        # Optional dynamic port metadata.  An explicit null is a bad value,
        # never "absent": omission is the only legacy spelling.
        ports = None
        if "ports" in payload:
            ports = payload["ports"]
            if not isinstance(ports, dict):
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "ports", "param",
                    "ports 必须是对象（端口规则；旧模式请省略该字段）",
                )
                return
        if previewing:
            raw_inputs = payload.get("inputs", [])
            if not isinstance(raw_inputs, list) or any(
                not isinstance(item, str) for item in raw_inputs
            ):
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "inputs", "request",
                    "inputs 必须是形状字符串数组",
                )
                return
            output_count = None
            if "outputCount" in payload:
                output_count = payload["outputCount"]
                if output_count is None:
                    self._respond_failure(
                        HTTPStatus.BAD_REQUEST, "outputCount", "param",
                        "outputCount 不能为 null；请省略该字段或给出非负整数",
                    )
                    return
            try:
                preview = op_store.preview_op(
                    source,
                    raw_inputs,
                    param_defs=param_defs,
                    description=description,
                    params=params,
                    ports=ports,
                    output_count=output_count,
                )
            except ShapeOpError as exc:
                self._respond_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "errors": [_op_error_issue(exc)]},
                )
                return
            except ValueError as exc:
                # parameters.validate_defs/validate_description may surface a
                # raw ValueError; keep the same located error envelope.
                self._respond_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "errors": [
                        {"path": _metadata_error_path(str(exc)), "code": "param",
                         "message": str(exc)}
                    ]},
                )
                return
            except Exception as exc:
                self._respond_failure(
                    HTTPStatus.INTERNAL_SERVER_ERROR, "/api/ops/preview",
                    "internal", f"无法预览形状: {exc}",
                )
                return
            response: dict[str, object] = {
                "ok": True,
                "name": preview["name"],
                "params": preview["params"],
                "output": preview["output"],
            }
            if "outputs" in preview:
                response["outputs"] = preview["outputs"]
            self._respond_json(HTTPStatus.OK, response)
            return
        try:
            op = self.server.state.register_op(
                source,
                param_defs=param_defs,
                description=description,
                params=params,
                ports=ports,
            )
        except ShapeOpError as exc:
            status = (
                HTTPStatus.CONFLICT
                if exc.code == "op-exists"
                else HTTPStatus.BAD_REQUEST
            )
            self._respond_json(
                status, {"ok": False, "errors": [_op_error_issue(exc)]}
            )
            return
        except ValueError as exc:
            self._respond_json(
                HTTPStatus.BAD_REQUEST,
                {"ok": False, "errors": [
                    {"path": _metadata_error_path(str(exc)), "code": "param",
                     "message": str(exc)}
                ]},
            )
            return
        except OSError as exc:
            self._respond_failure(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                str(self.server.state.ops_path), "io",
                f"无法保存算子定义: {exc}",
            )
            return
        except Exception as exc:
            self._respond_failure(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                str(self.server.state.ops_path), "internal",
                f"无法注册算子: {exc}",
            )
            return
        try:
            ops = catalog()
        except Exception as exc:
            self._respond_failure(
                HTTPStatus.INTERNAL_SERVER_ERROR, "/api/ops", "internal",
                f"无法生成算子目录: {exc}",
            )
            return
        self._respond_json(
            HTTPStatus.OK,
            {"ok": True, "op": op.name, "ops": _ops_with_origin(ops)},
        )

    def _handle_subgraph_post(self, target: str) -> None:
        """Bounded, JSON-only, request-headered dispatch for /api/subgraphs/*."""
        body = self._read_body(limit=_MAX_SUBGRAPH_BODY)
        if body is None:
            return
        if not self._is_json_request():
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "content-type",
                "请求必须使用 Content-Type: application/json",
            )
            return
        if self.headers.get("X-VariAI-Request") != "1":
            self._respond_failure(
                HTTPStatus.FORBIDDEN, "", "forbidden",
                "缺少或错误的 X-VariAI-Request 请求头",
            )
            return
        try:
            payload = json.loads(body)
        except ValueError as exc:
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "json", f"请求不是合法 JSON: {exc}"
            )
            return
        if not isinstance(payload, dict):
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "request", "请求体必须是 JSON 对象"
            )
            return
        action = target[len(_SUBGRAPH_PREFIX):]
        handler = _SUBGRAPH_ROUTES.get(action)
        if handler is None:
            self._respond_missing(target)
            return
        try:
            result = handler(self.server.state, payload)
        except sp.SubgraphError as exc:
            code = exc.issues[0].get("code") if exc.issues else "subgraph"
            status = _SUBGRAPH_STATUS.get(code, HTTPStatus.BAD_REQUEST)
            self._respond_json(status, {"ok": False, "errors": exc.issues})
            return
        except OSError as exc:
            self._respond_failure(
                HTTPStatus.INTERNAL_SERVER_ERROR, str(self.server.state.path),
                "io", f"无法写入: {exc}",
            )
            return
        except Exception as exc:  # any other bug becomes a JSON 500
            self._respond_failure(
                HTTPStatus.INTERNAL_SERVER_ERROR, target,
                "internal", f"子图操作失败: {exc}",
            )
            return
        self._respond_json(HTTPStatus.OK, result)

    def _respond_ops(self) -> None:
        """Answer the op catalog; a bug there must not drop the connection."""
        try:
            ops = catalog()
        except Exception as exc:  # any catalog bug becomes a JSON 500
            self._respond_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {
                    "ok": False,
                    "errors": [
                        {
                            "path": "/api/ops",
                            "code": "internal",
                            "message": f"无法生成算子目录: {exc}",
                        }
                    ],
                },
            )
            return
        self._respond_json(HTTPStatus.OK, {"ops": _ops_with_origin(ops)})

    def _respond_static(self, target: str) -> None:
        """Map one URL onto `static/`, refusing anything outside it."""
        name = _INDEX if target in ("", "/") else unquote(target).lstrip("/")
        try:
            candidate = (_STATIC_ROOT / name).resolve()
            candidate.relative_to(_STATIC_ROOT)
        except (OSError, ValueError):
            self._respond_missing(target)
            return
        # Directories are never listed, and only real files are served.
        if candidate.is_dir() or not candidate.is_file():
            self._respond_missing(target)
            return
        content_type = _CONTENT_TYPES.get(
            candidate.suffix.lower(), "application/octet-stream"
        )
        try:
            body = candidate.read_bytes()
        except OSError:
            self._respond_missing(target)
            return
        self._respond(HTTPStatus.OK, body, content_type)

    def _respond_json(
        self,
        status: HTTPStatus,
        payload: Any,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._respond(
            status,
            body,
            "application/json; charset=utf-8",
            extra_headers=extra_headers,
        )

    def _respond_missing(self, target: str) -> None:
        self._respond_json(
            HTTPStatus.NOT_FOUND,
            {
                "ok": False,
                "errors": [
                    {"path": "", "code": "not-found",
                     "message": f"未知路径: {target}"}
                ],
            },
        )

    def _request_target(self) -> str:
        """The URL path of this request; a malformed URL reads as itself."""
        try:
            return urlsplit(self.path).path
        except ValueError:
            return self.path

    def _read_body(self, limit: int | None = None) -> bytes | None:
        """Consume the declared body; over `limit` answers 413 before reading."""
        raw = self.headers.get("Content-Length", "0")
        try:
            length = int(raw)
        except ValueError:
            length = -1
        if length < 0:
            self.close_connection = True
            self._respond_failure(
                HTTPStatus.BAD_REQUEST, "", "length",
                "Content-Length 必须是非负整数",
            )
            return None
        if limit is not None and length > limit:
            self.close_connection = True
            self._respond_failure(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "", "too-large",
                f"请求体过大（上限 {limit} 字节）",
            )
            return None
        try:
            return self.rfile.read(length)
        except OSError:
            self.close_connection = True
            return None

    def _is_json_request(self) -> bool:
        """Accept `application/json`, with or without a charset parameter."""
        content_type = self.headers.get("Content-Type", "")
        media_type = content_type.split(";", 1)[0].strip().lower()
        return media_type == "application/json"

    def _respond_failure(
        self, status: HTTPStatus, path: str, code: str, message: str
    ) -> None:
        """The shared invalid-request envelope: one located issue."""
        self._respond_json(
            status,
            {
                "ok": False,
                "errors": [
                    {"path": path, "code": code, "message": message}
                ],
            },
        )

    def _respond(
        self,
        status: HTTPStatus,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        # One request per connection: the server is single-threaded, so an idle
        # keep-alive socket would block a second browser connection forever.
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        self.wfile.write(body)


def create_server(
    model_path: Path, host: str = "127.0.0.1", port: int = 0,
    library_dir: "Path | str | None" = None,
) -> HTTPServer:
    """Bind a loopback server that serves `model_path` and the static shell.

    Only loopback hosts are accepted: the app has no authentication, so any
    other interface would expose the model and its edits to the network.
    `port=0` picks a free port, which is how tests run without collisions.
    `library_dir` overrides the user-level subgraph library for tests.
    """
    if not _is_loopback(host):
        raise LoopbackOnlyError(
            f"只允许绑定回环地址（127.0.0.0/8、::1、localhost），收到 {host!r}；"
            "本应用没有鉴权，不能暴露到网络"
        )
    return _Server((host, port), AppState(model_path, library_dir=library_dir))
