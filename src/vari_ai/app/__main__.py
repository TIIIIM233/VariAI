"""CLI: `python -m vari_ai.app model.json` serves one model locally."""

from __future__ import annotations

import argparse
import importlib
import sys
from pathlib import Path

from ..errors import DocumentError
from .server import LoopbackOnlyError, create_server


def import_modules(names: list[str]) -> None:
    """Import user modules so their custom ops register before the model loads."""
    for name in names:
        importlib.import_module(name)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m vari_ai.app",
        description="在本地浏览器里查看并编辑一份 v2 模型文档。",
    )
    parser.add_argument("model", type=Path, help="模型文档路径；不存在则从空文档开始")
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="监听地址，仅允许回环（默认 127.0.0.1）",
    )
    parser.add_argument("--port", type=int, default=8000, help="监听端口（默认 8000）")
    parser.add_argument(
        "--import",
        dest="imports",
        action="append",
        default=[],
        metavar="MODULE",
        help="在加载模型前导入的模块，可重复",
    )
    return parser


def _url(host: str, port: int) -> str:
    """The URL a browser can open; an IPv6 literal needs square brackets."""
    if ":" in host:
        host = f"[{host}]"
    return f"http://{host}:{port}/"


def main(argv: list[str] | None = None) -> int:
    """Run the server until interrupted; returns the process exit code."""
    args = _parser().parse_args(argv)
    try:
        import_modules(args.imports)
    except (ImportError, OSError) as exc:
        print(f"无法导入模块: {exc}", file=sys.stderr)
        return 2
    try:
        server = create_server(args.model, host=args.host, port=args.port)
    except DocumentError as exc:
        for issue in exc.issues:
            location = issue["path"] or "<document>"
            print(f"{location}: {issue['message']}", file=sys.stderr)
        return 2
    except LoopbackOnlyError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"无法监听 {args.host}:{args.port}: {exc}", file=sys.stderr)
        return 1
    host, port = server.server_address[0], server.server_address[1]
    print(_url(host, port), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
