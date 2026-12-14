"""The local web app: a loopback model API plus a static, build-free shell."""

from .server import AppState, create_server

__all__ = ["AppState", "create_server"]
