"""Portable VariAI entry point: read-only check, loopback serve, self-test, GUI.

Commands
--------
VariAI.exe                      open the native desktop window (run_native)
VariAI.exe <model.json>         open the native window with a dragged-in model path
VariAI.exe check <model.json>   read-only validation, one JSON object on stdout
VariAI.exe serve <model.json> [--port 0]
                                loopback-only local server, URL on first line
VariAI.exe self-test            isolated resource/server smoke test, no GUI
VariAI.exe library <command>    service-free library channel (see library --help)

The native window is imported lazily (desktop.native_window, owned by the
desktop window group); the retired desktop.gui launch chain and the
browser/serve fallback are never used, and a missing host/runtime is a hard
error. check/serve/self-test/library work before the compiled host or window
module exist. This launcher adds no application state beyond parsing argv and
dispatching to the real backend; the library channel lives in
desktop.library_cli and shares AppState/subgraph_service with the server.
"""

from __future__ import annotations

import contextlib
import importlib.util
import json
import sys
from pathlib import Path

from vari_ai.app.server import LoopbackOnlyError, create_server
from vari_ai.document import Document
from vari_ai.errors import DocumentError, VariError


_USAGE = """VariAI 用法:
  VariAI.exe [模型]                         打开桌面窗口（可带一个模型路径）
  VariAI.exe check <模型.json>              只读校验模型并输出 JSON
  VariAI.exe serve <模型.json> [--port 0]   启动仅本机访问的本地服务
  VariAI.exe self-test                      运行隔离自检（无窗口）
  VariAI.exe library <命令>                 无服务图库命令
  VariAI.exe library --help                 查看图库命令帮助
  VariAI.exe --help | -h | /?               显示本帮助"""


def _force_utf8_stdio():
    """Make stdout/stderr UTF-8 so non-ASCII paths and messages survive."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):
            # StringIO in tests, or an already closed/reconfigured stream.
            pass


def resource_root():
    """Repository root in development; the PyInstaller extraction dir when frozen."""
    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            return Path(meipass)
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent.parent


def _envelope(ok, shapes=None, issues=None, warnings=None):
    return {
        "ok": ok,
        "shapes": shapes if shapes is not None else {},
        "issues": issues if issues is not None else [],
        "warnings": warnings if warnings is not None else [],
    }


def _shape_table(document):
    return {name: list(shape) for name, shape in document.shapes().items()}


def _issue_dicts(exc):
    return [
        {"path": item.get("path", ""), "message": item.get("message", "")}
        for item in exc.issues
    ]


def validate_model_file(path):
    """Read-only validation of one existing model; returns (exit_code, envelope).

    Never writes beside the model and never touches the user subgraph library.
    A detected .subgraphs.json sidecar is only a cautious warning: its contents
    are not parsed, so an invalid index is never falsely reported as verified.
    """
    warnings = []
    try:
        is_file = path.is_file()
    except OSError:
        is_file = False
    if not is_file:
        envelope = _envelope(
            False,
            issues=[{
                "path": str(path),
                "message": "模型文件不存在或不是已有文件；check 只校验已存在的 .json 模型，不会新建文件。",
            }],
            warnings=warnings,
        )
        return 2, envelope

    # Companion subgraph index: existence only, never read or claimed valid.
    try:
        from vari_ai import subgraph_index as sidx
        index_path = sidx.index_path(path)
        if index_path.exists():
            warnings.append(
                f"检测到伴随子图索引 {index_path.name}；本次只读校验未核对其内容与模型绑定是否一致，"
                "也不代表索引有效。移动、重命名模型或通过快捷方式打开时，请将该文件与模型放在同一目录一并处理。"
            )
    except OSError:
        pass

    # Model-side restricted shape ops (<model>.ops.json), loaded before the
    # document so custom op names resolve. load_ops only reads and installs in
    # memory; it never writes the sidecar.
    try:
        from vari_ai.app import op_store
        op_store.load_ops(path)
    except DocumentError as exc:
        return 1, _envelope(False, issues=_issue_dicts(exc), warnings=warnings)
    except (OSError, UnicodeDecodeError) as exc:
        return 2, _envelope(
            False,
            issues=[{"path": str(path), "message": f"无法读取模型旁算子定义: {exc}"}],
            warnings=warnings,
        )

    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        return 2, _envelope(
            False,
            issues=[{"path": str(path), "message": f"模型不是有效的 UTF-8 文本: {exc}"}],
            warnings=warnings,
        )
    except OSError as exc:
        return 2, _envelope(
            False,
            issues=[{"path": str(path), "message": f"无法读取模型文件: {exc}"}],
            warnings=warnings,
        )

    try:
        document = Document.load(text)
    except DocumentError as exc:
        return 1, _envelope(False, issues=_issue_dicts(exc), warnings=warnings)
    except VariError as exc:
        return 1, _envelope(
            False,
            issues=[{"path": "", "message": str(exc)}],
            warnings=warnings,
        )

    return 0, _envelope(
        True,
        shapes=_shape_table(document),
        issues=[],
        warnings=warnings,
    )


def run_check(args):
    if not args:
        envelope = _envelope(
            False,
            issues=[{"path": "", "message": "用法: VariAI.exe check <模型路径.json>"}],
        )
        print(json.dumps(envelope, ensure_ascii=False, indent=2))
        return 2
    path = Path(args[0])
    try:
        code, envelope = validate_model_file(path)
    except Exception as exc:  # last resort: never leak a traceback as JSON
        envelope = _envelope(
            False,
            issues=[{"path": str(path), "message": f"校验失败: {type(exc).__name__}: {exc}"}],
        )
        code = 2
    print(json.dumps(envelope, ensure_ascii=False, indent=2))
    return code


def _url(host, port):
    if ":" in host:
        host = f"[{host}]"
    return f"http://{host}:{port}/"


def start_model_server(path, port=0, library_dir=None):
    """Create the loopback server for an existing model file via create_server."""
    path = Path(path)
    if not path.is_file():
        raise FileNotFoundError(f"模型文件不存在或不是已有文件: {path}")
    return create_server(
        path,
        host="127.0.0.1",
        port=int(port),
        library_dir=str(library_dir) if library_dir is not None else None,
    )


def _parse_serve_args(args):
    port = 0
    positional = []
    index = 0
    while index < len(args):
        token = args[index]
        if token == "--port":
            index += 1
            if index >= len(args):
                raise ValueError("--port 需要一个端口号")
            port = int(args[index])
        elif token.startswith("--port="):
            port = int(token.split("=", 1)[1])
        elif token.startswith("-"):
            raise ValueError(f"未知参数: {token}")
        else:
            positional.append(token)
        index += 1
    model = positional[0] if positional else None
    return model, port


def run_serve(args):
    try:
        model_path, port = _parse_serve_args(args)
    except ValueError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        print("用法: VariAI.exe serve <模型路径.json> [--port 0]", file=sys.stderr)
        return 2
    if not model_path:
        print("用法: VariAI.exe serve <模型路径.json> [--port 0]", file=sys.stderr)
        return 2
    path = Path(model_path)
    if not path.is_file():
        print(f"错误: 模型文件不存在或不是已有文件: {path}", file=sys.stderr)
        return 2
    try:
        server = start_model_server(path, port=port)
    except DocumentError as exc:
        for issue in exc.issues:
            location = issue.get("path", "") or "<document>"
            message = issue.get("message", "")
            print(f"{location}: {message}", file=sys.stderr)
        return 2
    except (LoopbackOnlyError, OSError, ValueError) as exc:
        print(f"无法启动本地服务: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    host, bound_port = server.server_address[0], server.server_address[1]
    print(_url(host, bound_port), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        with contextlib.suppress(Exception):
            server.server_close()
    return 0


def run_self_test(args=None):
    """No-GUI isolated smoke test; returns 0 when all required checks pass."""
    import http.client
    import shutil
    import tempfile
    import threading

    root = resource_root()
    print(f"[self-test] 资源根目录: {root}")
    starter = root / "desktop" / "Starter.json"
    if not starter.is_file():
        print(f"[self-test] 失败: 缺少内置样例 {starter}")
        return 1
    try:
        text = starter.read_text(encoding="utf-8")
        document = Document.load(text)
        print(f"[self-test] 内置样例 Starter.json 可加载，根变量形状 {len(document.shapes())} 个")
    except Exception as exc:
        print(f"[self-test] 失败: 内置样例无法加载: {type(exc).__name__}: {exc}")
        return 1

    # Manuals are optional in a dev checkout (ai.html is build-generated);
    # their absence is never a self-test failure.
    for relative in ("docs/desktop/visual.html", "docs/desktop/ai.html", "docs/desktop/AI.md"):
        present = (root / relative).exists()
        state = "存在" if present else "缺失（可选，开发态不视为失败）"
        print(f"[self-test] 资源 {relative}: {state}")

    z3_available = importlib.util.find_spec("z3") is not None
    z3_state = "可用" if z3_available else "未安装（可选，不影响）"
    print(f"[self-test] 可选 z3 求解器: {z3_state}")

    tmp = tempfile.mkdtemp(prefix="variai-selftest-")
    server = None
    thread = None
    try:
        model = Path(tmp) / "Starter.json"
        shutil.copy(starter, model)
        server = start_model_server(model, port=0, library_dir=Path(tmp) / "lib")
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/api/model")
        response = conn.getresponse()
        body = json.loads(response.read().decode("utf-8"))
        if response.status != 200 or not body.get("ok"):
            raise RuntimeError(f"/api/model 返回 {response.status}")
        y_shape = body.get("shapes", {}).get("y")
        conn.request("GET", "/")
        index = conn.getresponse()
        html = index.read().decode("utf-8", "ignore")
        if index.status != 200 or "VariAI" not in html:
            raise RuntimeError("静态首页不可读")
        conn.close()
        print(f"[self-test] 入口服务 127.0.0.1:{port} 已创建；静态首页与 /api/model 可读；y={y_shape}")

        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        server = None
        print("[self-test] 服务已正确释放")
    except Exception as exc:
        print(f"[self-test] 失败: 入口服务自检异常: {type(exc).__name__}: {exc}")
        if server is not None:
            with contextlib.suppress(Exception):
                server.shutdown()
                server.server_close()
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print("[self-test] 通过")
    return 0


def _gui_error_box(message, title="VariAI"):
    """Show a native error dialog only for the frozen Windows GUI build.

    The packaged exe is built with --hide-console, so a stderr-only message is
    invisible after a double-click. In a source checkout, the tests, and on
    non-Windows platforms this is a no-op: the error stays on stderr and no
    dialog or GUI toolkit is loaded. Returns True when a box was shown.
    """
    if sys.platform != "win32" or not getattr(sys, "frozen", False):
        return False
    try:
        import ctypes

        # MB_OK | MB_ICONERROR | MB_SETFOREGROUND | MB_TOPMOST
        flags = 0x00000000 | 0x00000010 | 0x00010000 | 0x00040000
        ctypes.windll.user32.MessageBoxW(0, message, title, flags)
        return True
    except Exception:
        # A dialog failure must never mask the original startup error.
        return False


def run_gui_action(model):
    """Launch the native WebView2 window via desktop.native_window.run_native.

    The old Tk desktop.gui launch chain and the browser/serve fallback are
    retired: a missing native host/runtime is a hard, explicit error. The
    native_window module is imported lazily so check/serve/library work from a
    source checkout before the compiled host or window module exist. GUI
    startup errors also raise a native message box only in the frozen Windows
    build (--hide-console); source/test runs report on stderr without a box.
    """
    root = resource_root()
    host_exe = root / "desktop" / "webview" / "VariAI.Window.exe"

    def runtime_message():
        return (
            "无法启动 VariAI 桌面窗口：缺少桌面运行时宿主程序（VariAI.Window.exe）。\n"
            f"预期位置：{host_exe}\n"
            "请使用完整打包的 VariAI（desktop/webview 目录需包含 VariAI.Window.exe），"
            "并确认已安装 Microsoft Edge WebView2 Runtime 与 .NET Framework 4.6.2 或更高版本（x64）。\n"
            "程序不会自动改用浏览器或旧版窗口；如需命令行模式，请显式运行 check、serve 或 library。"
        )

    if not host_exe.is_file():
        msg = runtime_message()
        print(msg, file=sys.stderr)
        _gui_error_box(msg)
        return 2
    try:
        from desktop.native_window import run_native
    except ImportError as exc:
        msg = (
            "无法加载桌面窗口组件 desktop.native_window"
            f"（{type(exc).__name__}: {exc}）。桌面主界面仅支持原生窗口，"
            "不会自动回退到浏览器或旧版窗口；命令行可显式运行 check、serve、library。"
        )
        print(msg, file=sys.stderr)
        _gui_error_box(msg)
        return 2
    try:
        result = run_native(model, root)
    except Exception as exc:
        # Any failure from the native session, including a missing model or
        # library FileNotFoundError, is a launch/session failure. Only the
        # host-exe pre-check reports the host/runtime as missing, so an
        # unrelated FileNotFoundError is never mislabelled as a missing host.
        msg = (
            f"桌面窗口运行失败: {type(exc).__name__}: {exc}。"
            "不会自动改用浏览器；如需命令行模式请显式运行 check、serve、library。"
        )
        print(msg, file=sys.stderr)
        _gui_error_box(msg)
        return 1
    return int(result) if result is not None else 0


def run_library(args):
    """Dispatch the service-free library subcommands to desktop.library_cli."""
    try:
        from desktop.library_cli import run_library as _run_library
    except ImportError:
        # Direct "python desktop/launcher.py" from a checkout: the script
        # directory (desktop/) is on sys.path but the repository root is not.
        from library_cli import run_library as _run_library
    return int(_run_library(list(args)))


def _dispatch(argv):
    if not argv:
        return run_gui_action(None)
    first = argv[0]
    if first in ("--help", "-h", "/?"):
        print(_USAGE)
        return 0
    if first == "check":
        return run_check(argv[1:])
    if first == "serve":
        return run_serve(argv[1:])
    if first == "self-test":
        return run_self_test(argv[1:])
    if first == "library":
        return run_library(argv[1:])
    # Drag-and-drop: a single path that is not a subcommand opens the GUI.
    return run_gui_action(Path(first))


def main(argv=None):
    _force_utf8_stdio()
    if argv is None:
        argv = sys.argv[1:]
    try:
        return _dispatch(argv)
    except SystemExit:
        raise
    except Exception as exc:
        print(f"错误: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
