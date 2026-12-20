"""Desktop-only loopback bridge: the in-page file menu and safe model import.

attach_desktop(server, dispatch) subclasses the running server instance
request handler (the global handler and the stock CLI/API are not changed),
injects a self-contained file menu into the homepage, and adds two POST
routes:

* /api/desktop/action - fixed menu actions open/new/demo/manage/visual/ai
* /api/desktop/import - a dropped model imported as an independent copy; the
  bridge only validates and enqueues ("import", text), it never writes disk or
  mutates the currently loaded model.

dispatch is the thread-safe actions.put callback: it receives either one of
the six action strings or the ("import", model_text) tuple.
"""

from __future__ import annotations

import html
import json
from http import HTTPStatus
from pathlib import Path
from typing import Any, Callable

_DESKTOP_ACTION_PATH = "/api/desktop/action"
_DESKTOP_IMPORT_PATH = "/api/desktop/import"
_DESKTOP_ACTIONS = frozenset({"open", "new", "demo", "manage", "visual", "ai"})
_MAX_ACTION_BODY = 4 * 1024
_MAX_IMPORT_BODY = 8 * 1024 * 1024
_MODEL_TOP_KEYS = frozenset({"version", "variables", "modules", "solve"})

def _desktop_actions(native=False):
    """Menu actions allowed for this page; the AI toggle is native-only."""
    return _DESKTOP_ACTIONS | ({"ai-live", "reopen"} if native else set())


def attach_desktop(server: Any, dispatch: Callable[..., Any], *, native: bool = False) -> Any:
    if not callable(dispatch):
        raise TypeError("dispatch 必须是可调用对象（通常是 actions.put）")
    if getattr(server, "_variai_desktop_attached", False):
        server._variai_desktop_dispatch = dispatch
        return server
    server._variai_desktop_dispatch = dispatch
    native_ai = bool(native)
    original_cls = server.RequestHandlerClass

    class DesktopHandler(original_cls):
        def do_GET(self) -> None:
            target = self._request_target()
            if target in (_DESKTOP_ACTION_PATH, _DESKTOP_IMPORT_PATH):
                if self._reject_forbidden():
                    return
                self._respond_json(
                    HTTPStatus.METHOD_NOT_ALLOWED,
                    {
                        "ok": False,
                        "errors": [
                            {
                                "path": "",
                                "code": "method",
                                "message": "桌面桥接接口只接受 POST 请求",
                            }
                        ],
                    },
                    {"Allow": "POST"},
                )
                return
            super().do_GET()

        def do_POST(self) -> None:
            target = self._request_target()
            if target == _DESKTOP_ACTION_PATH:
                self._handle_desktop_action()
                return
            if target == _DESKTOP_IMPORT_PATH:
                self._handle_desktop_import()
                return
            super().do_POST()

        def _handle_desktop_action(self) -> None:
            if self._reject_forbidden(drain=True):
                return
            body = self._read_body(limit=_MAX_ACTION_BODY)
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
                payload = json.loads(body.decode("utf-8"))
            except (ValueError, UnicodeDecodeError, RecursionError) as exc:
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "json",
                    f"桌面动作请求不是合法 JSON: {exc}",
                )
                return
            if not isinstance(payload, dict) or set(payload.keys()) != {"action"}:
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "request",
                    "请求体必须是只包含 action 的 JSON 对象，不接受路径或额外字段",
                )
                return
            action = payload.get("action")
            if not isinstance(action, str) or action not in _desktop_actions(native_ai):
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "action", "request",
                    "不支持的桌面动作",
                )
                return
            try:
                self._desktop_dispatch(action)
            except Exception as exc:
                self._respond_failure(
                    HTTPStatus.INTERNAL_SERVER_ERROR, "", "desktop",
                    f"桌面动作派发失败: {exc}",
                )
                return
            self._respond_json(HTTPStatus.OK, {"ok": True, "action": action})

        def _handle_desktop_import(self) -> None:
            if self._reject_forbidden(drain=True):
                return
            if not (self.headers.get("Origin") or "").strip():
                self._drain_small_body()
                self._respond_failure(
                    HTTPStatus.FORBIDDEN, "", "forbidden",
                    "导入接口要求严格的同源 Origin",
                )
                return
            body = self._read_body(limit=_MAX_IMPORT_BODY)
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
                text = body.decode("utf-8")
            except UnicodeDecodeError as exc:
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "encoding",
                    f"导入文件必须是 UTF-8 编码的 JSON: {exc}",
                )
                return
            try:
                payload = json.loads(text)
            except (ValueError, RecursionError) as exc:
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "json",
                    f"导入内容不是合法 JSON: {exc}",
                )
                return
            if not isinstance(payload, dict):
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "request",
                    "导入内容必须是单个 JSON 模型对象",
                )
                return
            if not payload:
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "empty",
                    "拒绝导入空文档",
                )
                return
            extra_keys = set(payload.keys()) - _MODEL_TOP_KEYS
            has_marker = any(
                key in payload for key in ("version", "variables", "modules")
            )
            if extra_keys or not has_marker:
                self._respond_failure(
                    HTTPStatus.BAD_REQUEST, "", "request",
                    "导入只接受单个模型 JSON 对象，不接受路径、文件名、伴随文件或包装字段",
                )
                return
            try:
                self._desktop_dispatch(("import", text))
            except Exception as exc:
                self._respond_failure(
                    HTTPStatus.INTERNAL_SERVER_ERROR, "", "desktop",
                    f"导入派发失败: {exc}",
                )
                return
            self._respond_json(HTTPStatus.OK, {"ok": True, "queued": "import"})

        def _respond(self, status, body, content_type, extra_headers=None):
            try:
                target = self._request_target()
                is_home = target in ("/", "/index.html")
                is_html = bool(content_type) and content_type.startswith("text/html")
                if status == HTTPStatus.OK and is_html and is_home and isinstance(body, (bytes, bytearray)):
                    name = ""
                    try:
                        name = Path(self.server.state.path).name
                    except Exception:
                        name = ""
                    body = _inject_homepage(bytes(body), name, native=native_ai)
            except Exception:
                pass
            super()._respond(status, body, content_type, extra_headers)

        def _desktop_dispatch(self, item: Any) -> None:
            callback = getattr(self.server, "_variai_desktop_dispatch", None)
            if not callable(callback):
                raise RuntimeError("桌面桥接未配置 dispatch")
            callback(item)

    server.RequestHandlerClass = DesktopHandler
    server._variai_desktop_attached = True
    return server


def _inject_homepage(body: bytes, model_name: str, *, native: bool = False) -> bytes:
    if not isinstance(body, (bytes, bytearray)):
        return body
    raw = bytes(body)
    if b"vai-dsk-menu" in raw:
        return raw
    name_attr = html.escape(model_name or "", quote=True)
    fragment = _INJECTION.replace("__VAI_DSK_NAME__", name_attr)
    if native:
        # Native-window only: the AI live toggle, header state badge and its
        # status polling bridge.  Older serve/GUI pages keep the original six
        # file-menu items and never receive an /api/ai surface.
        fragment = fragment + _AI_LIVE_CSS + _AI_LIVE_HTML + _AI_LIVE_JS + _REOPEN_HTML + _REOPEN_JS
    fragment = fragment.encode("utf-8")
    lower = raw.lower()
    idx = lower.rfind(b"</body>")
    if idx != -1:
        return raw[:idx] + fragment + raw[idx:]
    return raw + fragment


_CSS = r"""<style>
#vai-dsk-menu{display:inline-flex;align-items:center;gap:6px;position:relative;flex:none;z-index:70}
.vai-dsk-trigger{display:inline-flex;align-items:center;gap:5px;padding:5px 11px;font:inherit;font-size:13px;font-weight:600;color:var(--text);background:var(--button-bg);border:1px solid var(--button-border);border-radius:8px;cursor:pointer;white-space:nowrap}
.vai-dsk-trigger:hover,.vai-dsk-trigger[aria-expanded="true"]{background:var(--control-bg);border-color:var(--border)}
.vai-dsk-trigger:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.vai-dsk-caret{font-size:10px;color:var(--muted)}
.vai-dsk-panel{position:absolute;top:calc(100% + 6px);left:0;min-width:212px;padding:6px;background:var(--panel-bg);border:1px solid var(--border);border-radius:11px;box-shadow:var(--card-shadow);z-index:71}
.vai-dsk-panel[hidden]{display:none}
.vai-dsk-item{display:flex;width:100%;align-items:center;gap:8px;padding:7px 10px;font:inherit;font-size:13px;color:var(--text);text-align:left;background:transparent;border:0;border-radius:7px;cursor:pointer;white-space:nowrap}
.vai-dsk-item:hover,.vai-dsk-item:focus-visible{background:var(--accent-soft);color:var(--accent-deep);outline:none}
.vai-dsk-sep{height:1px;margin:4px 6px;background:var(--border-soft)}
.vai-dsk-name{display:inline-block;vertical-align:middle;max-width:170px;padding:3px 9px;font-size:12px;color:var(--muted);background:var(--canvas-bg);border:1px solid var(--border-soft);border-radius:7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vai-dsk-overlay{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(15,23,42,.34)}
.vai-dsk-overlay[hidden]{display:none}
.vai-dsk-modal{width:min(440px,100%);background:var(--panel-bg);border:1px solid var(--border);border-radius:14px;box-shadow:var(--card-shadow);padding:20px 22px}
.vai-dsk-modal-title{margin:0 0 10px;font-size:15px;font-weight:700;color:var(--text)}
.vai-dsk-modal-text{margin:0 0 8px;font-size:13px;line-height:1.6;color:var(--text)}
.vai-dsk-modal-file{margin:0 0 14px;font-size:12px;color:var(--muted);word-break:break-all}
.vai-dsk-modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.vai-dsk-btn{padding:7px 14px;font:inherit;font-size:13px;font-weight:600;color:var(--text);background:var(--button-bg);border:1px solid var(--button-border);border-radius:8px;cursor:pointer}
.vai-dsk-btn:hover{background:var(--control-bg)}
.vai-dsk-btn-primary{color:var(--save-fg);background:var(--save-bg);border-color:transparent}
.vai-dsk-btn-primary:hover{background:var(--save-bg);filter:brightness(1.05)}
.vai-dsk-btn:disabled{opacity:.6;cursor:default}
.vai-dsk-toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:90;max-width:min(520px,calc(100% - 32px));padding:9px 16px;font-size:13px;color:var(--text);background:var(--panel-bg);border:1px solid var(--border);border-radius:10px;box-shadow:var(--card-shadow)}
.vai-dsk-toast[hidden]{display:none}
.vai-dsk-toast[data-error="1"]{border-color:var(--error-border);color:var(--error-text);background:var(--error-bg)}
@media (max-width:900px){#vai-dsk-name{display:none}.vai-dsk-panel{min-width:184px}.vai-dsk-modal{padding:16px}}
</style>"""

_HTML = r"""
<div id="vai-dsk-menu" class="vai-dsk-menu" data-model-name="__VAI_DSK_NAME__">
  <button type="button" id="vai-dsk-trigger" class="vai-dsk-trigger" aria-haspopup="true" aria-expanded="false" aria-controls="vai-dsk-panel">文件<span class="vai-dsk-caret" aria-hidden="true">▾</span></button>
  <div id="vai-dsk-panel" class="vai-dsk-panel" role="menu" aria-label="文件" hidden>
    <button type="button" class="vai-dsk-item" role="menuitem" data-action="open">打开模型…</button>
    <button type="button" class="vai-dsk-item" role="menuitem" data-action="new">新建模型…</button>
    <button type="button" class="vai-dsk-item" role="menuitem" data-action="demo">体验示例…</button>
    <div class="vai-dsk-sep" role="separator"></div>
    <button type="button" class="vai-dsk-item" role="menuitem" data-action="manage">管理窗口</button>
    <div class="vai-dsk-sep" role="separator"></div>
    <button type="button" class="vai-dsk-item" role="menuitem" data-action="visual">人工编辑说明</button>
    <button type="button" class="vai-dsk-item" role="menuitem" data-action="ai">AI 编辑说明</button>
  </div>
  <span id="vai-dsk-name" class="vai-dsk-name" hidden></span>
</div>
<div id="vai-dsk-drop" class="vai-dsk-overlay" hidden>
  <div class="vai-dsk-modal" role="dialog" aria-modal="true" aria-labelledby="vai-dsk-drop-title">
    <h3 id="vai-dsk-drop-title" class="vai-dsk-modal-title">导入独立副本</h3>
    <p id="vai-dsk-drop-text" class="vai-dsk-modal-text">导入独立副本，不含布局、自定义算子和版本绑定；要编辑原件请用文件→打开模型或拖到快捷方式。</p>
    <p id="vai-dsk-drop-file" class="vai-dsk-modal-file" hidden></p>
    <div class="vai-dsk-modal-actions">
      <button type="button" id="vai-dsk-drop-cancel" class="vai-dsk-btn">取消</button>
      <button type="button" id="vai-dsk-drop-ok" class="vai-dsk-btn vai-dsk-btn-primary">导入副本</button>
    </div>
  </div>
</div>
<div id="vai-dsk-toast" class="vai-dsk-toast" role="status" aria-live="polite" hidden></div>
"""

_JS_A = r"""<script>
(function(){
  "use strict";
  if (window.__vaiDskInit) return;
  window.__vaiDskInit = true;
  var menu = document.getElementById("vai-dsk-menu");
  if (!menu) return;
  var trigger = document.getElementById("vai-dsk-trigger");
  var panel = document.getElementById("vai-dsk-panel");
  var nameEl = document.getElementById("vai-dsk-name");
  var toast = document.getElementById("vai-dsk-toast");
  var modelName = menu.getAttribute("data-model-name") || "";
  if (nameEl) {
    if (modelName) { nameEl.textContent = modelName; nameEl.hidden = false; }
    else { nameEl.textContent = ""; nameEl.hidden = true; }
  }
  try {
    var divider = document.querySelector(".brand-divider");
    var brand = document.querySelector(".brand");
    var anchor = divider || brand;
    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(menu, anchor.nextSibling);
    } else {
      var header = document.getElementById("toolbar");
      if (header) header.insertBefore(menu, header.firstChild);
    }
  } catch (e) {}
  var toastTimer = null;
  function showToast(message, isError) {
    if (!toast) return;
    toast.textContent = message || "";
    if (isError) toast.setAttribute("data-error", "1");
    else toast.removeAttribute("data-error");
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ toast.hidden = true; }, 5200);
  }
  function openMenu() {
    if (panel && panel.hidden === false) return;
    if (panel) panel.hidden = false;
    if (trigger) trigger.setAttribute("aria-expanded", "true");
  }
  function closeMenu() {
    if (panel && panel.hidden === true) return;
    if (panel) panel.hidden = true;
    if (trigger) trigger.setAttribute("aria-expanded", "false");
  }
  function toggleMenu() {
    if (panel && panel.hidden) openMenu(); else closeMenu();
  }
  if (trigger) {
    trigger.addEventListener("click", function(e){ e.stopPropagation(); toggleMenu(); });
  }
  if (panel) {
    panel.addEventListener("click", function(e){
      var item = e.target && e.target.closest ? e.target.closest(".vai-dsk-item") : null;
      if (!item) return;
      var action = item.getAttribute("data-action");
      closeMenu();
      if (action) postAction(action);
    });
  }
  document.addEventListener("pointerdown", function(e){
    if (panel && !panel.hidden && menu && !menu.contains(e.target)) closeMenu();
  }, true);
  if (menu) {
    menu.addEventListener("keydown", function(e){
      if (e.key === "Escape" || e.keyCode === 27) { closeMenu(); if (trigger) trigger.focus(); }
    });
    menu.addEventListener("focusout", function(e){
      if (panel && !panel.hidden && menu && !menu.contains(e.relatedTarget)) closeMenu();
    });
  }
  function postAction(action) {
    fetch("/api/desktop/action", {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-VariAI-Request": "1"},
      body: JSON.stringify({action: action}),
      credentials: "same-origin"
    }).then(function(r){
      if (r.ok) return;
      return r.json().catch(function(){ return {}; }).then(function(p){
        var msg = (p && p.errors && p.errors[0] && p.errors[0].message) || ("操作失败（HTTP " + r.status + "）");
        showToast(msg, true);
      });
    }).catch(function(){ showToast("无法连接本地桌面服务。", true); });
  }
"""

_JS_B = r"""
  var MAX_IMPORT = 8 * 1024 * 1024;
  var pendingText = null;
  var overlay = document.getElementById("vai-dsk-drop");
  var dropTitle = document.getElementById("vai-dsk-drop-title");
  var dropText = document.getElementById("vai-dsk-drop-text");
  var dropFile = document.getElementById("vai-dsk-drop-file");
  var dropOk = document.getElementById("vai-dsk-drop-ok");
  var dropCancel = document.getElementById("vai-dsk-drop-cancel");
  function hasFiles(e) {
    var dt = e.dataTransfer;
    if (!dt || !dt.types) return false;
    var types = dt.types;
    for (var i = 0; i < types.length; i++) { if (types[i] === "Files") return true; }
    return false;
  }
  function closeDrop() {
    if (overlay) overlay.hidden = true;
    pendingText = null;
    if (dropOk) { dropOk.disabled = false; dropOk.style.display = ""; dropOk.textContent = "导入副本"; }
    if (dropCancel) dropCancel.textContent = "取消";
    if (dropFile) { dropFile.textContent = ""; dropFile.hidden = true; }
  }
  function showImportConfirm(name, text) {
    pendingText = text;
    if (dropTitle) dropTitle.textContent = "导入独立副本";
    if (dropText) dropText.textContent = "导入独立副本，不含布局、自定义算子和版本绑定；要编辑原件请用文件→打开模型或拖到快捷方式。";
    if (dropFile) {
      if (name) { dropFile.textContent = "文件：" + name; dropFile.hidden = false; }
      else { dropFile.textContent = ""; dropFile.hidden = true; }
    }
    if (dropOk) { dropOk.style.display = ""; dropOk.disabled = false; dropOk.textContent = "导入副本"; }
    if (dropCancel) dropCancel.textContent = "取消";
    if (overlay) overlay.hidden = false;
  }
  function showImportError(message) {
    pendingText = null;
    if (dropTitle) dropTitle.textContent = "无法导入";
    if (dropText) dropText.textContent = message || "请改用文件→打开模型。";
    if (dropFile) { dropFile.textContent = ""; dropFile.hidden = true; }
    if (dropOk) dropOk.style.display = "none";
    if (dropCancel) dropCancel.textContent = "知道了";
    if (overlay) overlay.hidden = false;
  }
  if (dropCancel) dropCancel.addEventListener("click", closeDrop);
  if (overlay) overlay.addEventListener("click", function(e){ if (e.target === overlay) closeDrop(); });
  document.addEventListener("keydown", function(e){
    if (e.key === "Escape" && overlay && !overlay.hidden) closeDrop();
  });
  if (dropOk) {
    dropOk.addEventListener("click", function(){
      var text = pendingText;
      if (text == null) { closeDrop(); return; }
      dropOk.disabled = true;
      fetch("/api/desktop/import", {
        method: "POST",
        headers: {"Content-Type": "application/json", "X-VariAI-Request": "1"},
        body: text,
        credentials: "same-origin"
      }).then(function(r){
        return r.json().catch(function(){ return {}; }).then(function(p){
          if (r.ok && p && p.ok) {
            closeDrop();
            showToast("已提交导入，管理窗口将打开独立副本；原件保持不变。");
          } else {
            var msg = (p && p.errors && p.errors[0] && p.errors[0].message) || ("导入失败（HTTP " + r.status + "）");
            closeDrop();
            showImportError(msg + " 请改用文件→打开模型。");
          }
        });
      }).catch(function(){
        dropOk.disabled = false;
        showImportError("无法连接本地桌面服务；请改用文件→打开模型。");
      });
    });
  }
"""

_JS_C = r"""
  function handleDroppedFile(file) {
    var name = file.name || "";
    if (!/\.json$/i.test(name)) {
      showImportError("仅支持单个 UTF-8 JSON 模型文件；请改用文件→打开模型。");
      return;
    }
    if (file.size && file.size > MAX_IMPORT) {
      showImportError("文件超过 8 MiB 上限；请改用文件→打开模型。");
      return;
    }
    var readText = function(text) {
      var parsed = null;
      try { parsed = JSON.parse(text); } catch (err) {
        showImportError("文件不是合法的 JSON 模型；请改用文件→打开模型。");
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        showImportError("文件不是模型 JSON 对象；请改用文件→打开模型。");
        return;
      }
      showImportConfirm(name, text);
    };
    if (typeof file.text === "function") {
      file.text().then(readText).catch(function(){
        showImportError("无法读取拖入的文件；请改用文件→打开模型。");
      });
    } else {
      var reader = new FileReader();
      reader.onload = function(){ readText(String(reader.result || "")); };
      reader.onerror = function(){ showImportError("无法读取拖入的文件；请改用文件→打开模型。"); };
      reader.readAsText(file, "utf-8");
    }
  }
  window.addEventListener("dragenter", function(e){ if (hasFiles(e)) e.preventDefault(); }, true);
  window.addEventListener("dragover", function(e){
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  }, true);
  window.addEventListener("drop", function(e){
    if (!hasFiles(e)) return;
    e.preventDefault();
    try { e.stopImmediatePropagation(); } catch (err) {}
    var dt = e.dataTransfer;
    var files = dt && dt.files;
    if (!files || files.length !== 1) {
      showImportError("一次只能拖入一个模型 JSON；算子、布局、绑定等伴随文件不会一起导入。请改用文件→打开模型。");
      return;
    }
    handleDroppedFile(files[0]);
  }, true);
})();
</script>"""

_REOPEN_HTML = r"""
<button type="button" class="vai-dsk-item" role="menuitem" id="vai-reopen-current" data-reopen-request="1">重新打开当前模型</button>
"""

_REOPEN_JS = r"""<script>
(function(){
  "use strict";
  if (window.__vaiReopenMenu) return;
  window.__vaiReopenMenu = true;
  var btn = document.getElementById("vai-reopen-current");
  var panel = document.getElementById("vai-dsk-panel");
  if (!btn) return;
  var openBtn = panel ? panel.querySelector('[data-action="open"]') : null;
  if (openBtn && openBtn.insertAdjacentElement) {
    openBtn.insertAdjacentElement("afterend", btn);
  } else if (panel) {
    panel.appendChild(btn);
  } else if (btn.parentNode) {
    btn.parentNode.removeChild(btn);
  }
  btn.addEventListener("click", function(){
    try { document.dispatchEvent(new CustomEvent("vai:reopen-request")); } catch (e) {}
  });
})();
</script>"""

_INJECTION = _CSS + _HTML + _JS_A + _JS_B + _JS_C

_AI_LIVE_CSS = r"""<style>
.vai-ai-live-state{display:inline-block;vertical-align:middle;max-width:190px;padding:3px 9px;font-size:12px;font-weight:600;color:var(--accent-deep);background:var(--accent-soft);border:1px solid var(--accent);border-radius:7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vai-ai-live-state[hidden]{display:none}
#vai-ai-live[aria-checked="true"]{color:var(--accent-deep);font-weight:600}
</style>"""

_AI_LIVE_HTML = r"""
<button type="button" id="vai-ai-live" class="vai-dsk-item" role="menuitemcheckbox" aria-checked="false" data-action="ai-live">AI 实时协作（本模型）</button>
<span id="vai-ai-live-state" class="vai-ai-live-state" role="status" hidden>AI 实时协作已开启</span>
"""

_AI_LIVE_JS = r"""<script>
(function(){
  "use strict";
  if (window.__vaiAiLiveMenu) return;
  window.__vaiAiLiveMenu = true;
  var btn = document.getElementById("vai-ai-live");
  var badge = document.getElementById("vai-ai-live-state");
  var panel = document.getElementById("vai-dsk-panel");
  var menu = document.getElementById("vai-dsk-menu");
  var trigger = document.getElementById("vai-dsk-trigger");
  var toast = document.getElementById("vai-dsk-toast");
  if (btn && panel) panel.appendChild(btn);
  if (badge && menu && menu.parentNode) menu.parentNode.insertBefore(badge, menu.nextSibling);
  if (!btn) return;
  var current = {seen: false, bootId: "", enabled: false};
  var toastTimer = null;
  function paint(enabled) {
    btn.setAttribute("aria-checked", enabled ? "true" : "false");
    btn.textContent = enabled ? "AI 实时协作（本模型）· 已开启" : "AI 实时协作（本模型）";
    if (badge) badge.hidden = !enabled;
  }
  function emit(detail, force) {
    if (!detail || detail.ok !== true) return;
    var bootId = String(detail.bootId || "");
    var enabled = detail.enabled === true;
    if (!force && current.seen && current.bootId === bootId && current.enabled === enabled) return;
    current.seen = true; current.bootId = bootId; current.enabled = enabled;
    paint(enabled);
    try {
      document.dispatchEvent(new CustomEvent("variai-ai-status", {detail: {ok: true, bootId: bootId, enabled: enabled}}));
    } catch (e) {}
  }
  function showError(message) {
    if (!toast) return;
    toast.textContent = message || "AI 实时协作操作失败";
    toast.setAttribute("data-error", "1");
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ toast.hidden = true; toast.removeAttribute("data-error"); }, 5200);
  }
  function clearError() {
    if (toast && toast.getAttribute("data-error") === "1") { toast.hidden = true; toast.removeAttribute("data-error"); }
  }
  function getStatus() {
    return fetch("/api/ai/status", {method: "GET", headers: {"Accept": "application/json"}, credentials: "same-origin", cache: "no-store"})
      .then(function(r){ if (!r || !r.ok) throw new Error("无法读取 AI 实时协作状态"); return r.json(); })
      .then(function(p){ if (!p || p.ok !== true) throw new Error("AI 实时协作状态响应无效"); return p; });
  }
  function closeMenu() {
    if (panel) panel.hidden = true;
    if (trigger) trigger.setAttribute("aria-expanded", "false");
  }
  btn.addEventListener("click", function(e){
    // Own both the action POST and the status read: no fixed delays, no double
    // POST through the legacy menu handler, and no polling while unauthorized.
    if (e) { e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); }
    if (btn.getAttribute("data-busy") === "1") return;
    btn.setAttribute("data-busy", "1");
    btn.setAttribute("aria-disabled", "true");
    closeMenu();
    var actionOk = false;
    fetch("/api/desktop/action", {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-VariAI-Request": "1"},
      body: JSON.stringify({action: "ai-live"}),
      credentials: "same-origin"
    }).then(function(r){
      return r.json().catch(function(){ return {}; }).then(function(p){
        if (!r.ok || !p || p.ok !== true) {
          var msg = (p && p.errors && p.errors[0] && p.errors[0].message) || ("操作失败（HTTP " + r.status + "）");
          throw new Error(msg);
        }
      });
    }).then(function(){
      actionOk = true;
      // NativeSession drains its menu queue before the next request is read, so
      // this status read observes the toggle committed by the action response.
      return getStatus();
    }).then(function(p){
      emit(p, true);
      clearError();
    }).catch(function(err){
      var msg = err && err.message ? err.message : String(err);
      if (msg === "Failed to fetch") {
        showError(actionOk
          ? "AI 实时协作操作已提交，但状态未确认；请重新打开菜单查看"
          : "无法确认 AI 实时协作状态（无法连接本地桌面服务）；请重新打开菜单查看");
      } else {
        showError((actionOk ? "AI 实时协作操作已提交，但状态未确认：" : "AI 实时协作操作未确认：") + msg);
      }
      getStatus().then(function(p){ emit(p, false); }).catch(function(){});
    }).then(function(){
      btn.removeAttribute("data-busy");
      btn.removeAttribute("aria-disabled");
    });
  });
  // Only initialization (and an explicit click) reads status; no timer/polling.
  getStatus().then(function(p){ emit(p, false); }).catch(function(err){
    showError("无法读取 AI 实时协作状态：" + (err && err.message ? err.message : String(err)));
  });
})();
</script>"""
