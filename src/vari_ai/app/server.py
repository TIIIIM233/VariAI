"""Loopback HTTP server: the model API and the static web shell.

The server is the only authority for validation and shape inference; the
frontend holds nothing but the document the server last accepted.  It binds
loopback only, has no authentication, and serves the frontend straight from
`static/` so there is no build step.
"""

from __future__ import annotations

import json
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from ..document import Document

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


def _shape_table(document: Document) -> dict[str, list[Any]]:
    """Render every known shape as the JSON array the frontend expects."""
    return {name: list(shape) for name, shape in document.shapes().items()}


class AppState:
    """The model currently in memory: its text, graph, and shape table.

    Construction reads `path`; a missing file starts the empty document, so
    the app can open a model that does not exist yet.  An existing file must
    load: a broken document raises `DocumentError` and the CLI reports it
    instead of serving a half-valid graph.  `text` is always the canonical
    dump of the loaded document, so the API and a later save agree.
    """

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        source = (
            self.path.read_text(encoding="utf-8")
            if self.path.exists()
            else json.dumps(_EMPTY_DOCUMENT)
        )
        self.document = Document.load(source)
        self.text = self.document.dump()
        self.shapes = _shape_table(self.document)

    def payload(self) -> dict[str, Any]:
        """The one response envelope shared by GET and a successful PUT."""
        return {
            "ok": True,
            "doc": json.loads(self.text),
            "shapes": self.shapes,
            "errors": [],
        }


class _Server(HTTPServer):
    """An HTTP server that carries the app state through to its handler."""

    daemon_threads = True

    def __init__(self, address: tuple[str, int], state: AppState) -> None:
        self.state = state
        super().__init__(address, _Handler)


class _Handler(BaseHTTPRequestHandler):
    """Serve `/api/model` and the fixed files under `static/`."""

    server: _Server
    protocol_version = "HTTP/1.1"
    server_version = "VariAI"
    sys_version = ""

    def do_GET(self) -> None:
        try:
            target = urlsplit(self.path).path
        except ValueError:
            # A malformed URL must not take the request thread down with it.
            self._respond_missing(self.path)
            return
        if target == "/api/model":
            self._respond_json(HTTPStatus.OK, self.server.state.payload())
            return
        self._respond_static(target)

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

    def _respond_json(self, status: HTTPStatus, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._respond(status, body, "application/json; charset=utf-8")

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

    def _respond(
        self, status: HTTPStatus, body: bytes, content_type: str
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


def create_server(
    model_path: Path, host: str = "127.0.0.1", port: int = 0
) -> HTTPServer:
    """Bind a loopback server that serves `model_path` and the static shell.

    `port=0` picks a free port, which is how tests run without collisions.
    """
    return _Server((host, port), AppState(model_path))
