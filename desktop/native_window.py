"""Native WebView2 window session for VariAI (desktop phase two, task-213).

`run_native(initial_model, resource_root)` is the no-service desktop entry:
the C# host (``desktop/webview/VariAI.Window.exe``) is started over private
anonymous pipes instead of a loopback port, and the parent speaks UTF-8 JSON
lines with it.  Requests are handled in memory by
``desktop.local_transport.LocalTransport(state, dispatch)`` (task-214); this
module owns the pipe loop, the file-menu queue, model switching with unsaved
confirmation and lock/registry rollback, generation-guarded reload events,
EOF lock release, the host-owned Open/switch dialogs (top-level ownedOpen and
ownedSwitch capabilities on the pipe), and HostForm-owned dialogs run over the
private JSON-line pipe; no Tk root is created by native mode.

The old ``desktop.gui`` startup chain (management Tk main loop, accept loop,
external browser auto-open) is not used; only its locks, welcome/import,
registry baseline and file-dialog helpers are reused.  The real host EXE,
LocalTransport and launcher rewiring land in parallel tasks (212/214/210);
every side effect is injectable so this module is fully testable with fake
streams and never opens a real window or subprocess in unit tests.
"""

from __future__ import annotations

import contextlib
import json
import os
import queue
import sys
from collections import deque
from html.parser import HTMLParser
from pathlib import Path

from desktop.native_dialogs import (
    NativeDialogServices,
    make_native_dialog_request,
    parse_native_dialog_result,
)

# Wire protocol action names; identical to desktop.bridge._DESKTOP_ACTIONS and
# the desktop.gui action constants.  Kept as literals so the session does not
# depend on the old controller lifecycle.
ACTION_OPEN = "open"
ACTION_NEW = "new"
ACTION_DEMO = "demo"
ACTION_MANAGE = "manage"
ACTION_VISUAL = "visual"
ACTION_AI = "ai"
ACTION_REOPEN = "reopen"
IMPORT_ACTION = "import"

IMPORT_COPY_TITLE = "已创建独立副本"

WRITE_METHODS = frozenset({"PUT", "POST", "PATCH", "DELETE"})

HOST_EXE_REL = ("desktop", "webview", "VariAI.Window.exe")
_INVALID_PICK = object()
STATIC_REL = ("vari_ai", "app", "static")


def _readable(gui, exc):
    fn = getattr(gui, "readable", None)
    if callable(fn):
        try:
            return str(fn(exc))
        except Exception:
            pass
    return str(exc)


def _same_path(x, y):
    try:
        return Path(x).resolve() == Path(y).resolve()
    except Exception:
        return str(x).lower() == str(y).lower()


def _import_copy_notice(path):
    """Single source for the import-copy success title and message text."""
    return (IMPORT_COPY_TITLE,
            "副本绝对路径已复制：" + str(path) + "。副本不含布局、自定义模块和版本绑定。")


def _notify_import_copy(services, path):
    """Clipboard write + success notice, one temporary root when the service batches it.

    Native host importCopy requests keep clipboard and success messaging in HostForm;
    injected legacy services keep the existing copy_text + show_info contract.
    """
    notify = getattr(services, "notify_import_copy", None)
    if callable(notify):
        notify(path)
        return
    services.copy_text(str(path))
    services.show_info(*_import_copy_notice(path))


def _parse_message(line):
    if isinstance(line, (bytes, bytearray)):
        raw = bytes(line)
        try:
            text = raw.decode("utf-8-sig")  # tolerate a stray BOM on read
        except UnicodeDecodeError:
            text = raw.decode("utf-8", errors="replace")
    else:
        text = str(line)
    text = text.strip()
    if not text:
        return None
    try:
        msg = json.loads(text)
    except (ValueError, RecursionError):
        return None
    return msg if isinstance(msg, dict) else None


def _error_response(mid, status, code, message):
    body = json.dumps(
        {"ok": False, "errors": [{"path": "", "code": code, "message": message}]},
        ensure_ascii=False,
    )
    return {
        "id": mid,
        "status": status,
        "headers": {"Content-Type": "application/json"},
        "body": body,
    }


class _ManualTextParser(HTMLParser):
    """Visible manual text only: skips script/style and images (incl. base64)."""

    _BLOCK = {"p", "div", "li", "tr", "section", "article", "h1", "h2", "h3", "h4", "h5", "h6", "br"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self._parts = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        low = tag.lower()
        if low in ("script", "style"):
            self._skip += 1
        elif low == "img":
            alt = next((v for k, v in attrs if k == "alt" and v), "")
            if alt:
                self._parts.append(alt)
        elif low in self._BLOCK:
            self._parts.append("\n")

    def handle_endtag(self, tag):
        low = tag.lower()
        if low in ("script", "style"):
            self._skip = max(0, self._skip - 1)
        elif low in self._BLOCK:
            self._parts.append("\n")

    def handle_data(self, data):
        if self._skip <= 0 and data:
            self._parts.append(data)

    def text(self):
        out = "".join(self._parts)
        lines = [" ".join(ln.split()) for ln in out.splitlines()]
        return "\n".join(ln for ln in lines if ln).strip()


def _html_to_text(raw):
    parser = _ManualTextParser()
    try:
        parser.feed(raw or "")
        parser.close()
    except Exception:
        pass
    return parser.text()


def _read_doc_text(path):
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    if path.suffix.lower() in (".html", ".htm"):
        return _html_to_text(raw)
    return raw


def _real_gui():
    from desktop import gui as _gui
    return _gui


def _resolve_static_dir(resource_root):
    """Absolute path of the read-only static assets handed to the host."""
    try:
        import vari_ai
        pkg_static = Path(vari_ai.__file__).resolve().parent / "app" / "static"
        if pkg_static.is_dir():
            return pkg_static
    except Exception:
        pass
    root = Path(resource_root) if resource_root is not None else Path.cwd()
    candidates = (root.joinpath(*STATIC_REL), root / "src" / "vari_ai" / "app" / "static")
    for cand in candidates:
        if cand.is_dir():
            return cand
    return root.joinpath(*STATIC_REL)


def _real_popen(argv, **_kwargs):
    import subprocess
    # Private anonymous pipes, no shell, absolute EXE path.  The host self-exits
    # when its stdin reaches EOF; the parent never signals or reaps by PID.
    return subprocess.Popen(
        list(argv),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        shell=False,
        close_fds=True,
    )


_HOST_EXIT_WAIT_TIMEOUT = 5.0


def _wait_host_exit(proc):
    """Reap only the host handle this process started; never kill or PID-wait."""
    if proc is None:
        return 0
    wait = getattr(proc, "wait", None)
    if not callable(wait):
        return 0
    try:
        return wait(timeout=_HOST_EXIT_WAIT_TIMEOUT)
    except Exception:
        code = getattr(proc, "returncode", None)
        return code if isinstance(code, int) else None


@contextlib.contextmanager
def _real_registry_isolation():
    """Snapshot op registries, validate the target in isolation, restore on exit."""
    from vari_ai import module as _module
    import vari_ai.shape_ops as _shape_ops
    from desktop import gui as _gui
    saved_shape = dict(getattr(_shape_ops, "_INSTALLED", {}))
    saved_module = dict(getattr(_module, "_REGISTRY", {}))
    try:
        _gui.restore_baseline_registries()
        yield
    finally:
        with contextlib.suppress(Exception):
            _shape_ops._INSTALLED.clear()
            _shape_ops._INSTALLED.update(saved_shape)
        with contextlib.suppress(Exception):
            _module._REGISTRY.clear()
            _module._REGISTRY.update(saved_module)


def _real_activate_ops(path):
    """Commit a model sidecar ops file into the live global registry.

    Called after a successful switch once the builtin baseline is active.
    Unlike the isolated preflight load (which is rolled back), these
    registrations are intentionally kept for the newly active model.
    Re-loading the same definition is idempotent.
    """
    from vari_ai.app.op_store import load_ops
    load_ops(path)


def _snapshot_live_registries():
    """In-memory copy of the live op/shape registries before a commit reset."""
    from vari_ai import module as _module
    import vari_ai.shape_ops as _shape_ops
    return (dict(getattr(_shape_ops, "_INSTALLED", {})),
            dict(getattr(_module, "_REGISTRY", {})))


def _restore_live_registries(snapshot):
    """Restore registries from an in-memory snapshot without any disk read."""
    from vari_ai import module as _module
    import vari_ai.shape_ops as _shape_ops
    installed, registry = snapshot
    _shape_ops._INSTALLED.clear()
    _shape_ops._INSTALLED.update(installed)
    _module._REGISTRY.clear()
    _module._REGISTRY.update(registry)


def _real_transport_factory(dispatch, path, library_dir=None):
    """Build in-memory AppState + LocalTransport for one model path.

    LocalTransport is task-214 (desktop.local_transport); AppState constructs
    without binding a port.  Imported lazily so fake tests do not require that
    parallel module to be present.
    """
    from vari_ai.app.server import AppState
    from desktop.local_transport import LocalTransport
    state = AppState(path, library_dir=library_dir)
    return LocalTransport(state, dispatch)


def _build_native_services(gui, resource_root):
    return NativeDialogServices()


class NativeSession:
    """Single-threaded pipe, menu queue and switch state for one host."""

    def __init__(self, *, gui, services, transport, transport_factory, dispatch,
                 queue_obj, model_path, lock, resource_root, base, library_dir,
                 registry_isolation, activate_ops=None):
        self.gui = gui
        self.services = services
        self.transport = transport
        self.transport_factory = transport_factory
        self.dispatch = dispatch
        self.queue = queue_obj
        self.model_path = Path(model_path) if model_path is not None else None
        self.lock = lock
        self.resource_root = Path(resource_root) if resource_root is not None else None
        self.base = Path(base) if base is not None else None
        self.library_dir = library_dir
        self.registry_isolation = registry_isolation
        self.activate_ops = activate_ops
        self.native_mode = bool(getattr(services, "use_native_dialogs", False))
        self.generation = 0
        self.proc = None
        self._next_dialog_id = 0
        self._pending_open = None
        self._owned_open_request = False
        self._owned_switch_request = False
        self._deferred_lines = deque()

    def _new_dialog_id(self):
        self._next_dialog_id += 1
        return self._next_dialog_id

    def _matches_dialog(self, message, event, dialog_id, generation=None):
        generation = self.generation if generation is None else generation
        return (isinstance(message, dict) and message.get("event") == event
                and type(generation) is int and type(dialog_id) is int
                and type(message.get("generation")) is int
                and type(message.get("dialogId")) is int
                and message.get("generation") == generation
                and message.get("dialogId") == dialog_id)

    def run_loop(self, proc):
        self.proc = proc
        stdin = proc.stdin
        stdout = proc.stdout
        if self.model_path is not None:
            self._write(stdin, {"event": "title", "title": self.model_path.name})
        while True:
            if self._deferred_lines:
                line = self._deferred_lines.popleft()
            else:
                try:
                    line = stdout.readline()
                except (OSError, ValueError):
                    break
                if not line:
                    break  # host closed stdout after the user confirmed close
            msg = _parse_message(line)
            if msg is None:
                continue
            if "event" in msg:
                # Host-originated events are not web requests and get no HTTP reply.
                if msg.get("event") == "pickedOpen":
                    self._handle_picked_open(msg, stdin)
                continue
            mid = msg.get("id")
            if self._is_stale_write(msg):
                self._write(stdin, _error_response(
                    mid, 409, "stale-generation",
                    "模型已切换，旧页面滞后的保存或布局请求已忽略；请使用新窗口。"))
                continue
            # Capabilities come only from the host-built top-level fields of this
            # request (never headers/body and never the web page), and only the
            # transport-authorised actions dispatched below can use them.
            self._owned_open_request = msg.get("ownedOpen") is True
            self._owned_switch_request = msg.get("ownedSwitch") is True
            try:
                try:
                    self._sync_live_generation()
                    resp = self.transport.request(msg)
                except Exception as exc:
                    resp = _error_response(mid, 500, "desktop",
                                           "请求处理失败: " + _readable(self.gui, exc))
                if not isinstance(resp, dict):
                    resp = _error_response(mid, 502, "transport", "传输层返回了无效响应。")
                resp["id"] = mid
                resp.setdefault("status", 200)
                resp.setdefault("headers", {"Content-Type": "application/json"})
                resp.setdefault("body", "")
                # Reply is flushed before any modal menu/dialog work runs.
                self._write(stdin, resp)
                for ev in self._drain_queue():
                    self._write_event(stdin, ev)
            finally:
                self._owned_open_request = False
                self._owned_switch_request = False
        return 0

    def cleanup(self, proc=None):
        p = proc or self.proc
        if p is not None:
            for stream in (getattr(p, "stdin", None), getattr(p, "stdout", None)):
                if stream is not None:
                    with contextlib.suppress(Exception):
                        stream.close()
        self._close_live()
        if self.lock is not None:
            with contextlib.suppress(Exception):
                self.lock.release()
            self.lock = None
        with contextlib.suppress(Exception):
            self.gui.restore_baseline_registries()

    def _write(self, stdin, obj):
        """Write one UTF-8 JSON line and report whether the whole line was flushed."""
        if stdin is None:
            return False
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8") + b"\n"
        try:
            written = stdin.write(data)
            if isinstance(written, int) and written != len(data):
                return False  # short write: the host did not get the whole event
            stdin.flush()
            return True
        except (OSError, ValueError):
            return False  # host gone; the next readline reaches EOF and exits

    def _write_event(self, stdin, ev):
        if isinstance(ev, dict) and ev.get("event") == "reload":
            ev["generation"] = self.generation
        self._write(stdin, ev)

    def _native_dialog(self, kind, title, message, *, default_name=None,
                       initial_dir=None, copy_text=None, expect_file=True):
        """Send one HostForm dialog and consume only its matching result.

        Ordinary pipe messages are deferred FIFO while a modal HostForm is
        active.  The dialog id is shared with pickOpen/confirmSwitch and is
        never reset when the host starts navigation.
        """
        if not self.native_mode or self.proc is None:
            return "failed", None
        stdin = getattr(self.proc, "stdin", None)
        stdout = getattr(self.proc, "stdout", None)
        if stdin is None or stdout is None:
            return "failed", None
        dialog_id = self._new_dialog_id()
        try:
            request = make_native_dialog_request(
                self.generation, dialog_id, kind, title, message,
                default_name=default_name, initial_dir=initial_dir,
                copy_text=copy_text)
        except (TypeError, ValueError):
            return "failed", None
        if not self._write(stdin, request):
            return "failed", None
        def accept(msg):
            value = parse_native_dialog_result(
                msg, self.generation, dialog_id, require_file=expect_file)
            return True if not expect_file and value is not None else value
        return self._wait_pipe_result(
            "nativeDialogResult", dialog_id, accept)

    def _wait_pipe_result(self, expected_event, dialog_id, accept):
        """Wait for one matching modal result; defer ordinary requests FIFO."""
        stdout = getattr(self.proc, "stdout", None)
        if stdout is None:
            return "failed", None
        protocol_events = {"nativeDialogResult", "confirmedSwitch", "pickedOpen"}
        while True:
            try:
                line = stdout.readline()
            except (OSError, ValueError):
                return "failed", None
            if not line:
                return "failed", None
            msg = _parse_message(line)
            if msg is None:
                continue
            event = msg.get("event")
            if isinstance(event, str) and event in protocol_events:
                if event == "pickedOpen" and event != expected_event:
                    pending = self._pending_open
                    if (pending is not None and self._matches_dialog(
                            msg, event, pending.get("dialogId"), pending.get("generation"))):
                        self._deferred_lines.append(line)
                    continue
                if event != expected_event:
                    continue
                if not self._matches_dialog(msg, event, dialog_id):
                    continue
                value = accept(msg)
                return ("ok", value) if value is not None else ("cancel", None)
            self._deferred_lines.append(line)

    def _show_message(self, kind, title, message):
        if self.native_mode:
            status, _ = self._native_dialog(
                kind, str(title), str(message), expect_file=False)
            if status != "failed":
                return
        fallback = self.services.show_error if kind == "error" else self.services.show_info
        fallback(title, message)

    def _show_native_info(self, title, message):
        self._show_message("info", title, message)

    def _show_native_error(self, title, message):
        self._show_message("error", title, message)



    def _show_manual(self, kind):
        if not self.native_mode:
            self.services.view_doc(kind, self.resource_root)
            return
        try:
            from desktop.gui import ai_doc, visual_doc
            path = (visual_doc(self.resource_root) if kind == ACTION_VISUAL
                    else ai_doc(self.resource_root))
        except Exception:
            path = None
        if path is None or not Path(path).is_file():
            self._show_native_info("说明书未生成", "内置说明书尚未生成。")
            return
        raw_text = _read_doc_text(Path(path))
        text = raw_text if raw_text.strip() else "（说明书内容为空）"
        self._show_message("manual", Path(path).name, text)

    def _native_save(self, kind, title, default_name, initial_dir):
        if self.native_mode:
            status, selected = self._native_dialog(
                kind, title, "", default_name=default_name,
                initial_dir=str(initial_dir) if initial_dir is not None else None)
            return Path(selected) if status == "ok" and selected else None
        fn = getattr(self.services, "ask_save_new" if kind == "saveNew"
                     else "ask_save_demo")
        return fn(default_name, initial_dir)

    def _close_host(self, proc):
        """Ask the host to close; a dead pipe needs no second error path."""
        self._write(getattr(proc, "stdin", None), {"event": "close"})

    def _run_deferred_start(self, proc, title, message):
        """Recover from a missing startup model using one HostForm session."""
        status, acknowledged = self._native_dialog(
            "error", title, message, expect_file=False)
        if status != "ok" or acknowledged is not True:
            self._close_host(proc)
            return 1

        pick_id = self._new_dialog_id()
        if not self._write(proc.stdin, {"event": "pickOpen",
                                        "generation": self.generation,
                                        "dialogId": pick_id}):
            self._close_host(proc)
            return 1
        status, chosen = self._wait_pipe_result(
            "pickedOpen", pick_id,
            lambda msg: (_INVALID_PICK if "file" not in msg
                         or not isinstance(msg.get("file"), str)
                         else msg.get("file")))
        if status == "failed":
            self._close_host(proc)
            return 1
        if status == "cancel" or chosen == "":
            self._close_host(proc)
            return 0
        if chosen is _INVALID_PICK:
            self._close_host(proc)
            return 1

        selected = Path(chosen)
        if not selected.is_file():
            self._show_native_error("无法打开模型", "模型文件不存在：" + str(selected))
            self._close_host(proc)
            return 1
        try:
            lock = self.gui.acquire_path_lock(selected)
        except Exception as exc:
            self._show_native_error("无法打开模型", _readable(self.gui, exc))
            self._close_host(proc)
            return 1
        try:
            transport = self.transport_factory(
                self.dispatch, selected, library_dir=self.library_dir)
        except Exception as exc:
            with contextlib.suppress(Exception):
                lock.release()
            self._show_native_error("无法启动原生会话", _readable(self.gui, exc))
            self._close_host(proc)
            return 1

        self.model_path = selected
        self.lock = lock
        self.transport = transport
        if not self._write(proc.stdin, {"event": "startEditor"}):
            self._close_host(proc)
            return 1
        return self.run_loop(proc)

    def _ask_owned_switch(self, *, reopen=False):
        """Owned confirmation at the _switch_model point: send and wait for one matching reply.

        Called after the target lock and preflight succeeded.  While waiting no
        other action runs: non-confirmation lines are stored FIFO in
        _deferred_lines for the main loop.  Only a strict bool True with the same
        generation and dialogId confirms; False cancels silently.  EOF, send/flush
        failure, read errors or a non-bool matching reply return False so the
        caller releases the target lock and never switches.  Confirmation
        protocol events are consumed here and never cached for a later wait.
        """
        stdin = getattr(self.proc, "stdin", None)
        stdout = getattr(self.proc, "stdout", None)
        if stdin is None or stdout is None:
            return False
        generation = self.generation
        dialog_id = self._new_dialog_id()
        confirm_event = {"event": "confirmSwitch",
                          "generation": generation, "dialogId": dialog_id}
        if reopen:
            confirm_event["kind"] = "reopen"
        if not self._write(stdin, confirm_event):
            return False  # send/flush failed: cancel instead of waiting for a reply
        status, result = self._wait_pipe_result(
            "confirmedSwitch", dialog_id,
            lambda msg: msg.get("confirmed") is True)
        return status == "ok" and result is True

    def _handle_picked_open(self, msg, stdin):
        """Accept exactly one matching host dialog result; ignore forged/stale/replay.

        A result is usable only while one owned pick is pending and its integer
        generation+dialogId strictly match that pending entry (booleans/floats/
        strings are rejected by the type check). Empty file means cancelled and
        has no side effects; a non-empty path goes through the same existence
        check and _switch_model confirmation/lock/rollback/reload as the Tk path.
        """
        pending = self._pending_open
        if pending is None:
            return
        generation = msg.get("generation")
        dialog_id = msg.get("dialogId")
        if type(generation) is not int or type(dialog_id) is not int:
            return
        if (generation != self.generation or generation != pending["generation"]
                or dialog_id != pending["dialogId"]):
            return
        self._pending_open = None  # one-shot: the same result can never be replayed
        owned_switch = bool(pending.get("ownedSwitch"))
        chosen = msg.get("file")
        if not isinstance(chosen, str) or not chosen:
            return  # cancelled (or malformed empty result): no side effects
        try:
            ev = self._open_chosen(chosen, owned_switch=owned_switch)
        except Exception as exc:
            with contextlib.suppress(Exception):
                self._show_native_error("操作失败", _readable(self.gui, exc))
            ev = None
        if ev:
            self._write_event(stdin, ev)

    def _is_stale_write(self, msg):
        if not isinstance(msg, dict):
            return False
        method = str(msg.get("method", "")).upper()
        if method not in WRITE_METHODS:
            return False
        gen = msg.get("generation")
        if isinstance(gen, bool) or not isinstance(gen, int):
            return False  # absent generation stays compatible with older hosts
        return gen < self.generation

    def _drain_queue(self):
        events = []
        while True:
            try:
                item = self.queue.get_nowait()
            except queue.Empty:
                break
            try:
                ev = self._dispatch_item(item)
            except Exception as exc:
                ev = None
                with contextlib.suppress(Exception):
                    self._show_native_error("操作失败", _readable(self.gui, exc))
            if ev:
                events.append(ev)
        return events

    def _dispatch_item(self, item):
        if isinstance(item, tuple):
            if item and item[0] == IMPORT_ACTION:
                text = item[1] if len(item) > 1 else ""
                return self._handle_import(text)
            return None
        if not isinstance(item, str):
            return None
        if item == ACTION_OPEN:
            return self._action_open()
        if item == ACTION_NEW:
            return self._action_new()
        if item == ACTION_DEMO:
            return self._action_demo()
        if item == ACTION_MANAGE:
            self._show_manage_info()
            return None
        if item == ACTION_VISUAL:
            self._show_manual(ACTION_VISUAL)
            return None
        if item == ACTION_AI:
            self._show_manual(ACTION_AI)
            return None
        if item == "ai-live":
            self._toggle_ai_live()
            return None
        if item == ACTION_REOPEN:
            return self._action_reopen()
        return None

    def _live_session(self):
        return getattr(self.transport, "live", None)

    def _sync_live_generation(self):
        """Keep any live session bound to the current model generation."""
        live = self._live_session()
        sync = getattr(live, "set_generation", None)
        if callable(sync):
            with contextlib.suppress(Exception):
                sync(self.generation)

    def _close_live(self, transport=None):
        """Close only the live session attached to this (or the given) transport."""
        target = self.transport if transport is None else transport
        live = getattr(target, "live", None)
        close = getattr(live, "close", None)
        if callable(close):
            with contextlib.suppress(Exception):
                close()

    def _toggle_ai_live(self):
        """Native-only switch: the page can only ask, NativeSession owns state."""
        live = self._live_session()
        if live is None or not callable(getattr(live, "set_enabled", None)):
            with contextlib.suppress(Exception):
                self._show_native_error(
                    "AI 实时协作不可用", "当前窗口未启用原生 AI 实时协作。")
            return
        wanted = not bool(getattr(live, "enabled", False))
        try:
            live.set_enabled(wanted)
        except Exception as exc:
            with contextlib.suppress(Exception):
                self._show_native_error(
                    "无法开启 AI 实时协作" if wanted else "无法关闭 AI 实时协作",
                    _readable(self.gui, exc))
            if wanted:
                # A failed open must never leave a half-open authorization.
                with contextlib.suppress(Exception):
                    live.set_enabled(False)

    def _show_manage_info(self):
        name = str(self.model_path) if self.model_path is not None else "尚未选择模型"
        with contextlib.suppress(Exception):
            self._show_native_info(
                "当前模型",
                "模型文件：" + name
                + "\n\n切换、新建或关闭窗口前，请先在编辑窗口按 Ctrl+S 保存；未保存的修改可能丢失。")

    def _action_open(self):
        if self._owned_open_request:
            pending = self._pending_open
            if pending is not None and pending.get("generation") != self.generation:
                self._pending_open = None  # defensive: never keep a stale pending
                pending = None
            if pending is not None:
                return None  # one dialog at a time; extra open requests are ignored
            dialog_id = self._new_dialog_id()
            # Keep the switch-confirm capability with the pending pick: the later
            # pickedOpen event itself carries no top-level ownedSwitch field.
            self._pending_open = {"generation": self.generation, "dialogId": dialog_id,
                                  "ownedSwitch": self._owned_switch_request}
            return {"event": "pickOpen", "generation": self.generation,
                    "dialogId": dialog_id}
        chosen = self.services.ask_open_model()
        return self._open_chosen(chosen)

    def _action_reopen(self):
        """Re-read the current model from disk for the host reopen action."""
        if self.model_path is None or self.transport is None:
            with contextlib.suppress(Exception):
                self._show_native_info("没有可重新打开的模型", "请先打开一个模型。")
            return None
        # Share _open_chosen so the existence guard, reopen confirmation, lock
        # reuse and reload event are identical; never build an empty AppState for
        # a model that was moved or removed on disk.
        return self._open_chosen(self.model_path)

    def _open_chosen(self, chosen, owned_switch=None):
        """Existence check + switch/reload shared by the Tk and owned-dialog paths."""
        if not chosen:
            return None
        path = Path(chosen)
        if not path.is_file():
            with contextlib.suppress(Exception):
                self._show_native_error("模型不存在", "请选择已有的 .json 模型文件：" + str(path))
            return None
        is_reopen = self.model_path is not None and _same_path(path, self.model_path)
        if self._switch_model(path, force=True, reopen=is_reopen, owned_switch=owned_switch) == "switched":
            return {"event": "reload", "title": self.model_path.name}
        return None

    def _action_new(self):
        initial_dir = self.model_path.parent if self.model_path else None
        chosen = self._native_save("saveNew", "新建模型：另存为全新文件", "新模型.json", initial_dir)
        if not chosen:
            return None
        path = Path(chosen)
        if path.exists() or self._has_companions(path):
            with contextlib.suppress(Exception):
                self._show_native_error("拒绝覆盖", "文件或其伴随文件已存在，新建只写全新路径：" + str(path))
            return None
        try:
            with open(path, "xb") as fh:
                fh.write(self.gui.NEW_MODEL_TEXT.encode("utf-8"))
        except OSError as exc:
            with contextlib.suppress(Exception):
                self._show_native_error("写入失败", _readable(self.gui, exc))
            return None
        if self._switch_model(path) == "switched":
            return {"event": "reload", "title": path.name}
        return None

    def _action_demo(self):
        initial_dir = self.model_path.parent if self.model_path else None
        chosen = self._native_save("saveDemo", "体验示例：另存为全新文件", "Starter.json", initial_dir)
        if not chosen:
            return None
        path = Path(chosen)
        if path.exists() or self._has_companions(path):
            with contextlib.suppress(Exception):
                self._show_native_error("拒绝覆盖", "示例只另存为全新文件，不覆盖已有文件：" + str(path))
            return None
        starter = None
        fn = getattr(self.gui, "starter_path", None)
        if callable(fn):
            with contextlib.suppress(Exception):
                starter = fn(self.resource_root)
        if starter is None or not Path(starter).is_file():
            with contextlib.suppress(Exception):
                self._show_native_error("示例资源缺失", "内置示例不存在：" + str(starter))
            return None
        try:
            data = Path(starter).read_bytes()
            with open(path, "xb") as fh:
                fh.write(data)
        except OSError as exc:
            with contextlib.suppress(Exception):
                self._show_native_error("写入失败", _readable(self.gui, exc))
            return None
        if self._switch_model(path) == "switched":
            return {"event": "reload", "title": path.name}
        return None

    def _handle_import(self, text):
        try:
            with self.registry_isolation():
                self.gui.validate_model_text(text)
        except self.gui.ImportModelError as exc:
            with contextlib.suppress(Exception):
                self._show_native_error("无法导入独立副本", _readable(self.gui, exc))
            return None
        except Exception as exc:
            with contextlib.suppress(Exception):
                self._show_native_error("无法导入独立副本", _readable(self.gui, exc))
            return None
        try:
            path = self.gui.write_import_copy(self.base, text)
        except Exception as exc:
            with contextlib.suppress(Exception):
                self._show_native_error("创建副本失败", _readable(self.gui, exc))
            return None
        with contextlib.suppress(Exception):
            if self.native_mode:
                title, message = _import_copy_notice(path)
                self._native_dialog("importCopy", title, message, copy_text=str(path), expect_file=False)
            else:
                _notify_import_copy(self.services, path)
        if self._switch_model(Path(path), is_import=True) == "switched":
            return {"event": "reload", "title": Path(path).name}
        return None

    def _has_companions(self, path):
        fn = getattr(self.gui, "has_companions", None)
        if callable(fn):
            try:
                return bool(fn(path))
            except Exception:
                return False
        p = Path(path)
        for suf in (".ops.json", ".layout.json", ".subgraphs.json"):
            if Path(str(p) + suf).exists():
                return True
        return False

    def _switch_model(self, new_path, *, is_import=False, owned_switch=None,
                      force=False, reopen=False):
        new_path = Path(new_path)
        # Explicit per-action capability (open carries it in pending_open; other
        # actions inherit the top-level field of the request being dispatched).
        use_owned_switch = (self._owned_switch_request if owned_switch is None
                            else bool(owned_switch))
        same_path = self.model_path is not None and _same_path(new_path, self.model_path)
        if same_path and not force:
            with contextlib.suppress(Exception):
                self._show_native_info("已在当前模型", "当前已打开该模型：" + str(self.model_path))
            return "same"
        # A same-path reopen already holds the per-model lock: reuse it and never
        # release/re-acquire it. A different path takes a new cross-process lock;
        # failure leaves the old model/lock/transport intact.
        reused_lock = same_path and self.lock is not None
        if reused_lock:
            new_lock = self.lock
        else:
            try:
                new_lock = self.gui.acquire_path_lock(new_path)
            except self.gui.ModelLockError as exc:
                with contextlib.suppress(Exception):
                    self._show_native_error("模型已在其他进程打开", _readable(self.gui, exc))
                return "locked"
        # Isolated preflight plus candidate transport/state; registries roll back on failure.
        new_transport = None
        try:
            with self.registry_isolation():
                new_transport = self.transport_factory(
                    self.dispatch, new_path, library_dir=self.library_dir)
        except Exception as exc:
            if not reused_lock:
                with contextlib.suppress(Exception):
                    new_lock.release()
            with contextlib.suppress(Exception):
                self._show_native_error(
                    "无法打开模型", _readable(self.gui, exc) + " 当前模型与未保存内容保持不变。")
            return "error"
        if not new_path.is_file():
            # The file vanished during the isolated load. AppState treats a missing
            # path as an empty model; discard that transport and never swap, or the
            # current canvas would be cleared. Old transport/lock/path stay intact.
            new_transport = None
            if not reused_lock:
                with contextlib.suppress(Exception):
                    new_lock.release()
            with contextlib.suppress(Exception):
                self._show_native_error(
                    "模型已被移走", "重新打开前文件已不存在，当前模型与未保存内容保持不变：" + str(new_path))
            return "missing"
        # Explicit unsaved-changes confirmation before the old model is swapped.
        if self.transport is not None and self.model_path is not None:
            if use_owned_switch:
                # Host-owned confirm: wait on the private pipe (non-confirm
                # messages are deferred FIFO).  No Tk dialog and, on No/EOF,
                # no hidden-Tk "已取消切换" info; the target lock is released.
                confirmed = self._ask_owned_switch(reopen=reopen)
                if not confirmed:
                    if not reused_lock:
                        with contextlib.suppress(Exception):
                            new_lock.release()
                    return "cancelled"
            else:
                try:
                    confirmed = self.services.confirm_switch(self.model_path, new_path)
                except Exception:
                    confirmed = False
                if not confirmed:
                    if not reused_lock:
                        with contextlib.suppress(Exception):
                            new_lock.release()
                    with contextlib.suppress(Exception):
                        self._show_native_info("已取消切换", "当前模型与未保存内容保持不变。")
                    return "cancelled"
        old_lock = self.lock
        old_path = self.model_path
        old_transport = self.transport
        # In-memory snapshot of the live registries before the commit reset.
        saved_registries = _snapshot_live_registries()
        try:
            self.gui.restore_baseline_registries()
            # Commit: the new model sidecar ops become the live registrations.
            # Unlike the isolated preflight load, these are intentionally kept.
            if callable(self.activate_ops):
                self.activate_ops(new_path)
            self.transport = new_transport
            self.model_path = new_path
            self.lock = new_lock
            self.generation += 1
            self._pending_open = None  # a generation switch invalidates any old dialog
            self._close_live(old_transport)
            self._sync_live_generation()
        except Exception as exc:
            # Activation failed after the baseline reset: best-effort restore
            # the previous model registrations and keep the old transport/lock.
            # Rollback restores the previous in-memory registry snapshot and keeps
            # the old transport/path/lock. It must NOT re-activate old_path from disk:
            # for a same-path reopen that file has already changed on disk.
            with contextlib.suppress(Exception):
                _restore_live_registries(saved_registries)
            self.transport = old_transport
            self.model_path = old_path
            self.lock = old_lock
            if new_lock is not None and new_lock is not old_lock:
                with contextlib.suppress(Exception):
                    new_lock.release()
            with contextlib.suppress(Exception):
                self._show_native_error("无法切换模型", _readable(self.gui, exc))
            return "error"
        if old_lock is not None and old_lock is not new_lock:
            with contextlib.suppress(Exception):
                old_lock.release()
        return "switched"


def run_native(initial_model=None, resource_root=None, *,
               gui=None, transport_factory=None, popen=None, services=None,
               registry_isolation=None, activate_ops=None, exe_path=None, static_dir=None,
               profile_dir=None, data_root=None, library_dir=None, environ=None):
    """Launch the native WebView2 host and drive one JSON-lines session.

    Returns 0 on host EOF/clean close, 2 when the host executable/runtime is
    missing or cannot start, 1 for model/state startup failure.  Never falls
    back to an external browser or a loopback service.
    """
    environ = environ if environ is not None else dict(os.environ)
    root = Path(resource_root) if resource_root is not None else Path.cwd()
    if gui is None:
        gui = _real_gui()
    base = Path(data_root) if data_root is not None else gui.default_data_root(environ)
    if library_dir is None:
        library_dir = environ.get("VARI_AI_LIBRARY_DIR")
    exe = Path(exe_path) if exe_path is not None else root.joinpath(*HOST_EXE_REL)
    static = Path(static_dir) if static_dir is not None else _resolve_static_dir(root)
    profile = Path(profile_dir) if profile_dir is not None else (base / "webview2-profile")

    def report_error(title, message):
        reporter = services if services is not None else NativeDialogServices()
        with contextlib.suppress(Exception):
            reporter.show_error(title, message)

    if not exe.is_file():
        msg = ("找不到窗口宿主 VariAI.Window.exe：" + str(exe)
               + "。请确认桌面组件完整；命令行 check/serve/library 模式仍可使用。")
        print(msg, file=sys.stderr)
        report_error("无法启动原生窗口", msg)
        return 2

    if services is None:
        try:
            services = _build_native_services(gui, root)
        except Exception as exc:
            print("无法初始化原生窗口对话框：" + str(exc), file=sys.stderr)
            report_error("无法启动原生窗口", "无法初始化原生窗口对话框：" + str(exc))
            return 1

    assets_index = static / "index.html"
    if not assets_index.is_file():
        msg = ("界面资源缺失：未找到 " + str(assets_index)
               + "，请确认桌面组件与 vari_ai/app/static 资源完整。")
        print(msg, file=sys.stderr)
        report_error("无法启动原生窗口", msg)
        return 2

    def _startup_open_fallback():
        # Both startup fallbacks share this: a normal cancel returns 0; an
        # unexpected dialog-service failure prints a Chinese error and returns 1.
        try:
            chosen = services.ask_open_model()
        except Exception as exc:
            msg = "无法初始化原生窗口对话框：" + _readable(gui, exc)
            print(msg, file=sys.stderr)
            report_error("无法启动原生窗口", msg)
            return None, 1
        if chosen is not None and Path(chosen).is_file():
            return Path(chosen), 0
        return None, 0

    model_path = None
    deferred_start = False
    deferred_error = None
    if initial_model is not None:
        candidate = Path(initial_model)
        if candidate.is_file():
            model_path = candidate
        else:
            if getattr(services, "use_native_dialogs", False):
                deferred_start = True
                deferred_error = ("无法打开模型", "模型文件不存在或不是文件：" + str(candidate))
            else:
                report_error("无法打开模型", "模型文件不存在或不是文件：" + str(candidate))
                fallback_path, fallback_rc = _startup_open_fallback()
                if fallback_path is None:
                    return fallback_rc
                model_path = fallback_path
    else:
        try:
            model_path = gui.ensure_welcome(base, root)
        except gui.WelcomeUnavailable as exc:
            if getattr(services, "use_native_dialogs", False):
                deferred_start = True
                deferred_error = ("欢迎模型初始化失败", _readable(gui, exc))
            else:
                report_error("欢迎模型初始化失败", _readable(gui, exc))
                fallback_path, fallback_rc = _startup_open_fallback()
                if fallback_path is None:
                    return fallback_rc
                model_path = fallback_path

    lock = None
    if model_path is not None:
        try:
            lock = gui.acquire_path_lock(model_path)
        except gui.ModelLockError as exc:
            report_error("模型已在其他进程打开", _readable(gui, exc))
            return 1

    q = queue.Queue()
    dispatch = q.put
    if transport_factory is None:
        transport_factory = _real_transport_factory
    transport = None
    if model_path is not None:
        try:
            transport = transport_factory(dispatch, model_path, library_dir=library_dir)
        except Exception as exc:
            with contextlib.suppress(Exception):
                lock.release()
            report_error("无法启动原生会话", _readable(gui, exc))
            print("原生会话初始化失败：" + _readable(gui, exc), file=sys.stderr)
            return 1

    if registry_isolation is None:
        registry_isolation = _real_registry_isolation
    if activate_ops is None:
        activate_ops = _real_activate_ops
    if popen is None:
        popen = _real_popen

    argv = [str(exe), "--assets", str(static), "--profile", str(profile)]
    if deferred_start:
        argv.append("--defer-navigation")

    session = NativeSession(
        gui=gui, services=services, transport=transport,
        transport_factory=transport_factory, dispatch=dispatch, queue_obj=q,
        model_path=model_path, lock=lock, resource_root=root, base=base,
        library_dir=library_dir, registry_isolation=registry_isolation,
        activate_ops=activate_ops)

    proc = None
    try:
        try:
            profile.mkdir(parents=True, exist_ok=True)
            proc = popen(argv)
            session.proc = proc
        except OSError as exc:
            msg = "无法启动窗口宿主或其运行时：" + _readable(gui, exc)
            print(msg, file=sys.stderr)
            report_error("无法启动原生窗口", msg)
            return 2
        if deferred_start:
            loop_rc = session._run_deferred_start(
                proc, deferred_error[0], deferred_error[1])
        else:
            loop_rc = session.run_loop(proc)
    finally:
        session.cleanup(proc)

    exit_code = _wait_host_exit(proc)
    if exit_code:
        msg = "窗口宿主已退出，返回代码 " + str(exit_code) + "；如窗口未正常显示，请检查桌面组件。"
        print(msg, file=sys.stderr)
        # Host code 3 is its own runtime failure whose native dialog was already
        # shown by the C# host; do not pop a duplicate Python modal for that code.
        if exit_code != 3 and services is not None:
            report_error("窗口宿主异常退出", msg)
        return int(exit_code) if isinstance(exit_code, int) and exit_code > 0 else 1
    return int(loop_rc) if loop_rc else 0
