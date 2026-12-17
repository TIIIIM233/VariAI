"""VariAI 中文桌面管理浮窗与可测试控制器。

双击 EXE 或拖放模型到快捷方式时，launcher 调用 run_gui：管理窗口最小化到任务栏，
本地回环服务直接开启网页画布。网页文件菜单经 bridge 队列回传六个字符串动作与
("import", text) 元组；本模块只实现 GUI、控制器与导入副本逻辑，不写 bridge.py。
"""

from __future__ import annotations

import contextlib
import ctypes
import hashlib
import json
import os
import queue
import sys
import threading
import uuid
from datetime import datetime
from pathlib import Path

import tkinter as tk
from tkinter import filedialog, messagebox, ttk

from vari_ai import module as _module
from vari_ai.app.layout_store import layout_path
from vari_ai.app.op_store import load_ops, ops_path
from vari_ai.app.server import create_server
from vari_ai.document import Document
from vari_ai.subgraph_index import index_path
import vari_ai.shape_ops as _shape_ops

DATA_DIRNAME = "VariAI"
PROJECTS_DIRNAME = "Projects"
IMPORTS_DIRNAME = "Imports"
WELCOME_FILENAME = "Welcome.json"
STARTER_REL = ("desktop", "Starter.json")
VISUAL_REL = ("docs", "desktop", "visual.html")
AI_HTML_REL = ("docs", "desktop", "ai.html")
AI_MD_REL = ("docs", "desktop", "AI.md")

ACTION_OPEN = "open"
ACTION_NEW = "new"
ACTION_DEMO = "demo"
ACTION_MANAGE = "manage"
ACTION_VISUAL = "visual"
ACTION_AI = "ai"
IMPORT_ACTION = "import"

NEW_MODEL_TEXT = json.dumps(
    {"version": 2, "variables": {}, "modules": {}}, ensure_ascii=False, indent=2
)

ERROR_ALREADY_EXISTS = 183

# 导入本模块时（任何用户算子加载前）的内置注册表基线，用于切换项目后隔离全局算子。
_BASELINE_SHAPE = dict(_shape_ops._INSTALLED)
_BASELINE_MODULE = dict(_module._REGISTRY)


class WelcomeUnavailable(Exception):
    """首次欢迎模型无法安全初始化（缺样例或存在伴随文件）。"""


class ImportModelError(Exception):
    """网页拖入的模型文本无法作为独立副本导入。"""


class ModelLockError(Exception):
    """同一模型已在另一个 VariAI 进程或窗口中打开。"""


def default_data_root(environ=None):
    """VariAI 每用户数据根目录；LOCALAPPDATA 可覆盖以便隔离测试。"""
    env = os.environ if environ is None else environ
    local = env.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(local) / DATA_DIRNAME


def welcome_path(root):
    return Path(root) / PROJECTS_DIRNAME / WELCOME_FILENAME


def imports_dir(root):
    return Path(root) / IMPORTS_DIRNAME


def starter_path(resource_root):
    return Path(resource_root).joinpath(*STARTER_REL)


def visual_doc(resource_root):
    return Path(resource_root).joinpath(*VISUAL_REL)


def ai_doc(resource_root):
    html = Path(resource_root).joinpath(*AI_HTML_REL)
    if html.is_file():
        return html
    markdown = Path(resource_root).joinpath(*AI_MD_REL)
    if markdown.is_file():
        return markdown
    return None


def companion_paths(model_path):
    path = Path(model_path)
    return [ops_path(path), layout_path(path), index_path(path)]


def has_companions(model_path):
    return any(side.exists() for side in companion_paths(model_path))


def readable(exc):
    """把异常转成不泄漏调用栈的中文短句；DocumentError 取第一条 issue。"""
    issues = getattr(exc, "issues", None)
    if issues:
        try:
            return str(issues[0].get("message") or exc)
        except Exception:
            return str(exc)
    text = str(exc)
    return text or exc.__class__.__name__


def restore_baseline_registries():
    """旧服务线程停止后，把 shape_ops 与 module 注册表还原到导入基线。

    自定义算子在本进程全局注册；上一项目的算子若残留，可能让下一项目缺失算子
    误判通过，或同名异源算子冲突。切换项目后调用本函数隔离。
    """
    try:
        _shape_ops._INSTALLED.clear()
        _shape_ops._INSTALLED.update(_BASELINE_SHAPE)
    except Exception:
        pass
    try:
        _module._REGISTRY.clear()
        _module._REGISTRY.update(_BASELINE_MODULE)
    except Exception:
        pass


class _NullLock:
    def __init__(self, path):
        self.path = Path(path)

    def release(self):
        pass


class _WinMutexLock:
    def __init__(self, handle, path, kernel32):
        self._handle = handle
        self.path = Path(path)
        self._kernel32 = kernel32
        self._released = False

    def release(self):
        if self._released:
            return
        self._released = True
        try:
            if self._handle:
                self._kernel32.CloseHandle(self._handle)
        except Exception:
            pass


def acquire_path_lock(model_path):
    """按模型绝对路径取跨进程轻量互斥；已被他进程持有时抛 ModelLockError。"""
    path = Path(model_path).resolve()
    if sys.platform != "win32":
        return _NullLock(path)
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
        kernel32.CreateMutexW.restype = ctypes.c_void_p
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_bool
        name = "VariAI-ModelLock-" + hashlib.sha1(
            str(path).lower().encode("utf-8")
        ).hexdigest()
        handle = kernel32.CreateMutexW(None, False, name)
        last_error = ctypes.get_last_error()
        if not handle:
            raise ModelLockError("无法创建模型锁：" + str(path))
        if last_error == ERROR_ALREADY_EXISTS:
            try:
                kernel32.CloseHandle(handle)
            except Exception:
                pass
            raise ModelLockError(
                "该模型已在另一个 VariAI 进程或管理窗口中打开：" + str(path)
                + "。同一时间请勿用两个进程编辑同一模型，以免写入冲突。"
            )
        return _WinMutexLock(handle, path, kernel32)
    except ModelLockError:
        raise
    except Exception:
        # ctypes 不可用时退化为不阻止启动，不影响单进程内的重入保护。
        return _NullLock(path)


def ensure_welcome(base, resource_root):
    """无参双击的默认模型：仅首次从 Starter.json 独占初始化，已有或伴随文件存在则不动。"""
    target = welcome_path(base)
    if target.exists():
        return target
    if has_companions(target):
        raise WelcomeUnavailable(
            "检测到欢迎模型的伴随文件（自定义算子、布局或版本索引）但缺少 Welcome.json，"
            "为避免覆盖已有数据，未自动创建。请用「打开模型」选择已有模型。"
        )
    starter = starter_path(resource_root)
    if not starter.is_file():
        raise WelcomeUnavailable("内置示例 Starter.json 缺失：" + str(starter))
    data = starter.read_bytes()
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        with open(target, "xb") as fh:
            fh.write(data)
    except FileExistsError:
        pass  # 另一进程已完成首次初始化；已有文件绝不覆盖。
    return target


def validate_model_text(text):
    """校验网页拖入的模型原文；返回解析后的 dict，失败抛 ImportModelError。"""
    if not isinstance(text, str) or not text.strip():
        raise ImportModelError("导入内容为空。")
    try:
        doc = json.loads(text)
    except ValueError as exc:
        raise ImportModelError("模型不是合法的 UTF-8 JSON：" + str(exc)) from exc
    if not isinstance(doc, dict):
        raise ImportModelError("模型必须是 JSON 对象。")
    variables = doc.get("variables")
    modules = doc.get("modules")
    if not isinstance(variables, dict) or not isinstance(modules, dict):
        raise ImportModelError(
            "模型缺少 variables 或 modules 对象，可能不是完整的 v2 模型，或缺少伴随文件。"
            "独立副本不包含布局、自定义算子和版本绑定；请改用「打开模型」或将原件拖到快捷方式打开原件。"
        )
    try:
        Document.load(text)
    except Exception as exc:
        raise ImportModelError(
            "模型无法加载：" + readable(exc)
            + "。独立副本不含布局、自定义算子和版本绑定；若它依赖伴随文件或自定义算子，"
            "请改用「打开模型」或将原件拖到快捷方式打开原件。"
        ) from exc
    return doc


def write_import_copy(base, text):
    """在 Imports 下以时间加唯一后缀独占创建副本，绝不覆盖任何已有文件。"""
    imports = imports_dir(base)
    imports.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    for _ in range(8):
        token = uuid.uuid4().hex[:8]
        path = imports / ("import-" + stamp + "-" + token + ".json")
        try:
            with open(path, "xb") as fh:
                fh.write(text.encode("utf-8"))
            return path.resolve()
        except FileExistsError:
            continue
    raise OSError("无法生成唯一的导入副本文件名")


def _default_server_factory(path, host="127.0.0.1", port=0, library_dir=None):
    return create_server(path, host=host, port=port, library_dir=library_dir)


def _default_attach(server, dispatch):
    # bridge.py 由独立代理提供；延迟导入，缺失时不影响 gui 模块本身被测试导入。
    from desktop.bridge import attach_desktop
    attach_desktop(server, dispatch)


class DesktopController:
    """所有状态与流程逻辑；视图通过 services 边界被动接收调用，便于离屏测试。"""

    def __init__(self, base, resource_root, services, *,
                 server_factory=None, attacher=None, queue=None):
        self.base = Path(base)
        self.resource_root = Path(resource_root)
        self.services = services
        self.server_factory = server_factory or _default_server_factory
        self.attacher = attacher or _default_attach
        if queue is None:
            import queue as _queue_mod
            queue = _queue_mod.Queue()
        self.queue = queue
        self.model_path = None
        self.server = None
        self.thread = None
        self.lock = None
        self.url = None
        self.running = False
        self.browser_ok = True
        self.last_error = ""
        self.last_info = ""

    def startup(self, initial_model=None):
        """双击/拖放入口：解析模型（无参用 Welcome），起服务开浏览器；失败给安全选择。"""
        if initial_model is not None:
            path = Path(initial_model)
            if not path.is_file():
                msg = "模型文件不存在或不是文件：" + str(path)
                self.last_error = msg
                self.services.show_error("无法打开模型", msg)
                self.services.restore_window()
                chosen = self.services.ask_open_model()
                if chosen is not None and self._switch_to(Path(chosen)) in ("switched", "same") and self.running:
                    return "started"
                return "safe-selection"
            target = path
        else:
            try:
                target = ensure_welcome(self.base, self.resource_root)
            except WelcomeUnavailable as exc:
                self.last_error = str(exc)
                self.services.show_error("欢迎模型初始化失败", str(exc))
                self.services.restore_window()
                chosen = self.services.ask_open_model()
                if chosen is not None and self._switch_to(Path(chosen)) in ("switched", "same") and self.running:
                    return "started"
                return "safe-selection"
        return "started" if self.start_and_serve(target) else "start-failed"


    @staticmethod
    def _same_path(a, b):
        try:
            return Path(a).resolve() == Path(b).resolve()
        except Exception:
            return str(a).lower() == str(b).lower()

    def start_and_serve(self, path):
        path = Path(path)
        if self.running:
            if self.model_path and self._same_path(path, self.model_path):
                if self.url:
                    self.services.open_url(self.url)
                return True
            self.services.show_error("已有服务运行", "请先停止当前服务，或通过网页文件菜单切换模型。")
            return False
        try:
            lock = acquire_path_lock(path)
        except ModelLockError as exc:
            self.last_error = str(exc)
            self.services.show_error("模型已在其他进程打开", str(exc))
            self.services.restore_window()
            return False
        try:
            server = self.server_factory(path, "127.0.0.1", 0, None)
        except Exception as exc:
            lock.release()
            msg = readable(exc)
            self.last_error = msg
            self.services.show_error("无法启动服务", msg)
            self.services.restore_window()
            return False
        return self._commit_server(path, server, lock)

    def _commit_server(self, path, server, lock):
        try:
            # 契约要求：运行 serve 线程之前挂载 bridge 队列分发。
            self.attacher(server, self.queue.put)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
        except Exception as exc:
            with contextlib.suppress(Exception):
                server.server_close()
            lock.release()
            msg = readable(exc)
            self.last_error = msg
            self.services.show_error("无法启动本地服务", msg)
            self.services.restore_window()
            return False
        port = int(server.server_address[1])
        url = "http://127.0.0.1:" + str(port) + "/"
        self.server = server
        self.thread = thread
        self.lock = lock
        self.model_path = path
        self.url = url
        self.running = True
        self.browser_ok = True
        if not self.services.open_url(url):
            self.browser_ok = False
            self.services.restore_window()
            self.services.show_info("浏览器未自动打开", "服务已在运行：" + url + "，可点管理窗口的「打开画布」重试。")
        return True


    def _do_stop(self):
        server, thread, lock = self.server, self.thread, self.lock
        try:
            if server is not None:
                with contextlib.suppress(Exception):
                    server.shutdown()
                with contextlib.suppress(Exception):
                    server.server_close()
            if thread is not None:
                thread.join(timeout=5)
            restore_baseline_registries()
        finally:
            if lock is not None:
                with contextlib.suppress(Exception):
                    lock.release()
            self.server = None
            self.thread = None
            self.lock = None
            self.url = None
            self.running = False
            self.browser_ok = True

    def request_stop(self):
        if not self.running or self.server is None:
            return "idle"
        if not self.services.confirm_stop(self.model_path):
            return "cancelled"
        self._do_stop()
        return "stopped"

    def request_close(self):
        if self.running:
            if not self.services.confirm_stop(self.model_path):
                return False
            self._do_stop()
        return True

    def open_canvas(self):
        if self.running and self.url:
            if not self.services.open_url(self.url):
                self.services.restore_window()
                self.services.show_info("无法打开浏览器", "服务地址：" + str(self.url))
            return
        if self.model_path and not self.running:
            self.start_and_serve(self.model_path)
            return
        self.services.show_error("尚未选择模型", "请先从网页「文件」菜单打开或新建模型，或把模型拖到快捷方式上。")


    def _isolated_registries(self):
        return dict(_shape_ops._INSTALLED), dict(_module._REGISTRY)

    def _restore_registries(self, saved):
        saved_shape, saved_module = saved
        with contextlib.suppress(Exception):
            _shape_ops._INSTALLED.clear()
            _shape_ops._INSTALLED.update(saved_shape)
        with contextlib.suppress(Exception):
            _module._REGISTRY.clear()
            _module._REGISTRY.update(saved_module)

    def _preflight_target(self, path):
        """隔离注册表（内置 + 目标自身 sidecar 算子，不含当前项目算子）校验目标。

        成功返回 None；失败返回可读错误。finally 还原当前运行项目注册表，旧服务不受影响。
        """
        saved = self._isolated_registries()
        try:
            restore_baseline_registries()
            try:
                load_ops(path)
            except Exception as exc:
                return readable(exc)
            try:
                text = Path(path).read_text(encoding="utf-8")
            except (OSError, UnicodeError) as exc:
                return readable(exc)
            try:
                Document.load(text)
            except Exception as exc:
                return readable(exc)
            return None
        finally:
            self._restore_registries(saved)

    def _validate_import_isolated(self, text):
        """导入文本只按内置算子判定，不带当前运行项目的受限/自定义算子；失败抛 ImportModelError。"""
        saved = self._isolated_registries()
        try:
            restore_baseline_registries()
            validate_model_text(text)
        finally:
            self._restore_registries(saved)
    def _switch_to(self, new_path, *, is_import=False):
        new_path = Path(new_path)
        if self.running and self.model_path is not None and self._same_path(new_path, self.model_path):
            if self.url:
                self.services.open_url(self.url)
            self.services.show_info("已在服务", "当前已在服务该模型：" + str(self.model_path))
            return "same"
        # 跨进程同模型锁：在动旧服务之前先取新路径锁，失败则旧服务完全不动。
        try:
            new_lock = acquire_path_lock(new_path)
        except ModelLockError as exc:
            self.last_error = str(exc)
            self.services.show_error("模型已在其他进程打开", str(exc))
            self.services.restore_window()
            return "locked"
        preflight_err = self._preflight_target(new_path)
        if preflight_err is not None:
            new_lock.release()
            self.last_error = preflight_err
            self.services.show_error(
                "无法打开模型",
                preflight_err + " 当前服务保持运行，未保存内容不受影响；可点管理窗口「打开模型…」重新选择。",
            )
            self.services.restore_window()
            # 失败不递归弹选择框：管理窗口「打开模型…」按钮即安全重选入口，避免持续选同个坏文件触发 RecursionError。
            return "error"
        if self.running and self.server is not None:
            if not self.services.confirm_switch(self.model_path, new_path):
                new_lock.release()
                self.services.show_info("已取消切换", "当前服务与未保存内容保持不变。")
                return "cancelled"
            # 确认后停旧服务、join 线程，再隔离全局算子注册表。
            self._do_stop()
        restore_baseline_registries()
        try:
            server = self.server_factory(new_path, "127.0.0.1", 0, None)
        except Exception as exc:
            new_lock.release()
            msg = readable(exc)
            self.last_error = msg
            self.services.show_error("无法打开模型", msg)
            self.services.restore_window()
            return "error"
        ok = self._commit_server(new_path, server, new_lock)
        return "switched" if ok else "commit-failed"


    def action_open(self):
        chosen = self.services.ask_open_model()
        if not chosen:
            return "cancel"
        path = Path(chosen)
        if not path.is_file():
            self.services.show_error("模型不存在", "请选择已有的 .json 模型文件：" + str(path))
            return "missing"
        return self._switch_to(path)

    def action_new(self):
        initial_dir = self.model_path.parent if self.model_path else None
        chosen = self.services.ask_save_new("新模型.json", initial_dir)
        if not chosen:
            return "cancel"
        path = Path(chosen)
        if path.exists() or has_companions(path):
            self.services.show_error("拒绝覆盖", "文件或其伴随文件已存在，新建只写全新路径，请换一个文件名：" + str(path))
            return "exists"
        try:
            with open(path, "xb") as fh:
                fh.write(NEW_MODEL_TEXT.encode("utf-8"))
        except OSError as exc:
            self.services.show_error("写入失败", readable(exc))
            return "error"
        return self._switch_to(path)

    def action_demo(self):
        initial_dir = self.model_path.parent if self.model_path else None
        chosen = self.services.ask_save_demo("Starter.json", initial_dir)
        if not chosen:
            return "cancel"
        path = Path(chosen)
        if path.exists() or has_companions(path):
            self.services.show_error("拒绝覆盖", "示例只另存为全新文件，不覆盖已有文件或伴随文件：" + str(path))
            return "exists"
        starter = starter_path(self.resource_root)
        if not starter.is_file():
            self.services.show_error("示例资源缺失", "内置示例不存在：" + str(starter))
            return "missing-resource"
        try:
            data = starter.read_bytes()
            with open(path, "xb") as fh:
                fh.write(data)
        except OSError as exc:
            self.services.show_error("写入失败", readable(exc))
            return "error"
        return self._switch_to(path)


    def handle_import(self, text):
        try:
            self._validate_import_isolated(text)
        except ImportModelError as exc:
            self.last_error = str(exc)
            self.services.show_error("无法导入独立副本", str(exc))
            return "invalid"
        except Exception as exc:
            msg = readable(exc)
            self.last_error = msg
            self.services.show_error("无法导入独立副本", msg)
            return "invalid"
        try:
            path = write_import_copy(self.base, text)
        except Exception as exc:
            msg = readable(exc)
            self.last_error = msg
            self.services.show_error("创建副本失败", msg)
            return "io"
        resolved = str(path.resolve())
        self.services.copy_text(resolved)
        self.services.show_info(
            "已创建独立副本",
            "副本绝对路径已复制：" + resolved
            + "。副本不含布局、自定义算子和版本绑定；要编辑原件请用「打开模型」或拖到快捷方式打开。"
            + "在网页按 Ctrl+S 保存副本。"
        )
        return self._switch_to(path, is_import=True)

    def open_doc(self, kind):
        if kind == "visual":
            path = visual_doc(self.resource_root)
            if not path.is_file():
                self.services.show_info("说明书未生成", "人工编辑说明书尚未生成：" + str(path))
                return "missing"
        else:
            path = ai_doc(self.resource_root)
            if path is None or not path.is_file():
                self.services.show_info("说明书未生成", "AI 编辑说明书尚未生成。")
                return "missing"
        uri = path.resolve().as_uri()
        if not self.services.open_url(uri):
            self.services.show_error("无法打开说明书", uri)
            return "error"
        return "opened"

    def view_restore(self):
        self.services.restore_window()


    def dispatch(self, item):
        try:
            if isinstance(item, tuple):
                if item and item[0] == IMPORT_ACTION:
                    text = item[1] if len(item) > 1 else ""
                    self.handle_import(text)
                return
            if not isinstance(item, str):
                return
            if item == ACTION_OPEN:
                self.action_open()
            elif item == ACTION_NEW:
                self.action_new()
            elif item == ACTION_DEMO:
                self.action_demo()
            elif item == ACTION_MANAGE:
                self.view_restore()
            elif item == ACTION_VISUAL:
                self.open_doc("visual")
            elif item == ACTION_AI:
                self.open_doc("ai")
        except Exception as exc:
            msg = readable(exc)
            self.last_error = msg
            with contextlib.suppress(Exception):
                self.services.show_error("操作失败", msg)

    def drain_queue(self):
        while True:
            try:
                item = self.queue.get_nowait()
            except queue.Empty:
                break
            self.dispatch(item)


class TkServices:
    """真实 Tk 被动视图：系统文件管理器、确认框、浏览器、剪贴板与窗口还原。"""

    def __init__(self, root):
        self.root = root

    def _front(self):
        try:
            self.root.deiconify()
            self.root.lift()
            self.root.focus_force()
        except Exception:
            pass

    def ask_open_model(self):
        self._front()
        name = filedialog.askopenfilename(
            parent=self.root, title="打开模型",
            filetypes=[("JSON 模型", "*.json"), ("所有文件", "*.*")],
        )
        return Path(name) if name else None

    def ask_save_new(self, default_name, initial_dir):
        self._front()
        name = filedialog.asksaveasfilename(
            parent=self.root, title="新建模型：另存为全新文件",
            initialfile=default_name,
            initialdir=str(initial_dir) if initial_dir else None,
            defaultextension=".json",
            filetypes=[("JSON 模型", "*.json"), ("所有文件", "*.*")],
        )
        return Path(name) if name else None

    def ask_save_demo(self, default_name, initial_dir):
        self._front()
        name = filedialog.asksaveasfilename(
            parent=self.root, title="体验示例：另存为全新文件",
            initialfile=default_name,
            initialdir=str(initial_dir) if initial_dir else None,
            defaultextension=".json",
            filetypes=[("JSON 模型", "*.json"), ("所有文件", "*.*")],
        )
        return Path(name) if name else None

    def confirm_stop(self, model_path):
        self._front()
        return messagebox.askyesno(
            parent=self.root, title="停止服务",
            message="停止或关闭前，请先在网页按 Ctrl+S 保存模型。\n\n是否已保存，并停止本地服务？",
        )

    def confirm_switch(self, old_path, new_path):
        self._front()
        return messagebox.askyesno(
            parent=self.root, title="切换模型",
            message="切换前请先在当前网页按 Ctrl+S 保存。\n将停止当前服务并打开新模型，是否继续？",
        )

    def show_error(self, title, message):
        try:
            messagebox.showerror(parent=self.root, title=title, message=message)
        except Exception:
            pass

    def show_info(self, title, message):
        try:
            messagebox.showinfo(parent=self.root, title=title, message=message)
        except Exception:
            pass

    def restore_window(self):
        self._front()

    def copy_text(self, text):
        try:
            self.root.clipboard_clear()
            self.root.clipboard_append(text)
        except Exception:
            pass

    def open_url(self, uri):
        try:
            import webbrowser
            return bool(webbrowser.open(uri))
        except Exception:
            return False


def run_gui(initial_model=None, resource_root=None):
    """launcher 调用：构建中文管理浮窗与控制器，起服务开浏览器，进入 Tk 主循环，返回退出码。"""
    resource_root = Path(resource_root) if resource_root else Path.cwd()
    try:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except Exception:
            ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass
    root = tk.Tk()
    root.title("VariAI 管理窗口")
    bg = "#f4f7ff"
    accent = "#2563eb"
    try:
        style = ttk.Style(root)
        try:
            style.theme_use("clam")
        except Exception:
            pass
        root.configure(bg=bg)
        style.configure("TFrame", background=bg)
        style.configure("TLabel", background=bg, foreground="#0f172a", font=("Microsoft YaHei UI", 10))
        style.configure("Title.TLabel", background=bg, foreground="#1d4ed8", font=("Microsoft YaHei UI", 14, "bold"))
        style.configure("Status.TLabel", background=bg, foreground="#1e3a8a", font=("Microsoft YaHei UI", 10))
        style.configure("Hint.TLabel", background=bg, foreground="#475569", font=("Microsoft YaHei UI", 9))
        style.configure("TButton", font=("Microsoft YaHei UI", 10), padding=6)
        style.configure("Accent.TButton", foreground="white", background=accent, padding=8)
        style.map("Accent.TButton", background=[("active", "#1d4ed8"), ("disabled", "#9db4e8")])
    except Exception:
        root.configure(bg=bg)
    services = TkServices(root)
    controller = DesktopController(default_data_root(), resource_root, services)
    frame = ttk.Frame(root, padding=18)
    frame.grid(row=0, column=0, sticky="nsew")
    root.columnconfigure(0, weight=1)
    root.rowconfigure(0, weight=1)
    frame.columnconfigure(1, weight=1)
    ttk.Label(frame, text="VariAI 本地模型服务", style="Title.TLabel").grid(row=0, column=0, columnspan=3, sticky="w", pady=(0, 10))
    ttk.Label(frame, text="模型文件").grid(row=1, column=0, sticky="w", padx=(0, 8), pady=4)
    path_var = tk.StringVar(value="")
    ttk.Entry(frame, textvariable=path_var, state="readonly", width=48).grid(row=1, column=1, sticky="ew", pady=4)
    ttk.Button(frame, text="复制路径", command=lambda: services.copy_text(str(controller.model_path or ""))).grid(row=1, column=2, padx=(8, 0), pady=4)
    ttk.Label(frame, text="服务地址").grid(row=2, column=0, sticky="w", padx=(0, 8), pady=4)
    url_var = tk.StringVar(value="未启动")
    ttk.Entry(frame, textvariable=url_var, state="readonly", width=48).grid(row=2, column=1, sticky="ew", pady=4)
    ttk.Button(frame, text="复制地址", command=lambda: services.copy_text(str(controller.url or ""))).grid(row=2, column=2, padx=(8, 0), pady=4)
    status_var = tk.StringVar(value="正在准备…")
    ttk.Label(frame, textvariable=status_var, style="Status.TLabel", wraplength=470).grid(row=3, column=0, columnspan=3, sticky="w", pady=(8, 6))
    buttons = ttk.Frame(frame)
    buttons.grid(row=4, column=0, columnspan=3, sticky="w", pady=(6, 4))
    open_btn = ttk.Button(buttons, text="打开画布", style="Accent.TButton", command=controller.open_canvas)
    open_btn.grid(row=0, column=0, padx=(0, 10))
    pick_btn = ttk.Button(buttons, text="打开模型…", command=controller.action_open)
    pick_btn.grid(row=0, column=1, padx=(0, 10))
    stop_btn = ttk.Button(buttons, text="停止服务", command=controller.request_stop)
    stop_btn.grid(row=0, column=2)
    hint = "关闭浏览器不会退出服务。停止或关闭窗口前，请先在网页按 Ctrl+S 保存；同一模型请勿用两个进程同时编辑。"
    ttk.Label(frame, text=hint, style="Hint.TLabel", wraplength=500).grid(row=5, column=0, columnspan=3, sticky="w", pady=(10, 0))
    root.minsize(440, 300)
    root.geometry("600x340")


    def refresh():
        try:
            controller.drain_queue()
        except Exception:
            pass
        try:
            path_var.set(str(controller.model_path or "尚未选择模型"))
            url_var.set(controller.url or "服务未运行")
            if controller.running:
                status_var.set("服务运行中，浏览器应已打开画布。关闭浏览器不影响服务。")
                stop_btn.state(["!disabled"])
            else:
                status_var.set("服务已停止。可点「打开画布」重新启动，或从网页文件菜单选择模型。")
                stop_btn.state(["disabled"])
        except Exception:
            pass
        root.after(200, refresh)

    def on_close():
        if controller.request_close():
            root.destroy()

    root.protocol("WM_DELETE_WINDOW", on_close)
    controller.startup(initial_model)
    if controller.running and controller.browser_ok:
        root.iconify()
    else:
        root.deiconify()
    root.after(200, refresh)
    root.mainloop()
    return 0