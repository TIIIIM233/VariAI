"""Static contract tests for the native WebView2 host (task-212).

Never starts the host, an EXE, a browser or a service. Reads the C# source and
Win32 manifest and asserts the wire/security contract from the embedded plan.
"""
from __future__ import annotations

import ast
import json
import unittest
import re
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEBVIEW_DIR = ROOT / "desktop" / "webview"
CS_PATH = WEBVIEW_DIR / "Window.cs"
MANIFEST_PATH = WEBVIEW_DIR / "Window.manifest"
BRIDGE_PATH = ROOT / "desktop" / "bridge.py"
NATIVE_PATH = ROOT / "desktop" / "native_window.py"

VIRTUAL_HOST = "variai.invalid"
HOME_URL = "https://variai.invalid/"
Q = chr(34)


def brace_block(source: str, needle: str) -> str:
    """Return the balanced {...} block whose opening brace follows ``needle``."""
    at = source.find(needle)
    if at < 0:
        raise AssertionError("missing C# source: " + needle)
    start = source.index("{", at)
    depth = 0
    for index in range(start, len(source)):
        char = source[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return source[start:index + 1]
    raise AssertionError("unbalanced braces after " + needle)


def native_switch_message():
    """Return the literal message the Tk confirm_switch passes, when readable."""
    if not NATIVE_PATH.is_file():
        return None
    try:
        tree = ast.parse(NATIVE_PATH.read_text(encoding="utf-8"))
    except SyntaxError:
        return None
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == "confirm_switch":
            for sub in ast.walk(node):
                if isinstance(sub, ast.Call):
                    for kw in sub.keywords:
                        if kw.arg == "message":
                            try:
                                return ast.literal_eval(kw.value)
                            except Exception:
                                return None
    return None


class WindowHostSourceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cs_exists = CS_PATH.is_file()
        cls.manifest_exists = MANIFEST_PATH.is_file()
        cls.cs = CS_PATH.read_text(encoding="utf-8-sig") if cls.cs_exists else ""
        cls.manifest = MANIFEST_PATH.read_text(encoding="utf-8-sig") if cls.manifest_exists else ""
        cls.bridge = BRIDGE_PATH.read_text(encoding="utf-8") if BRIDGE_PATH.is_file() else ""

    def test_01_files_present(self):
        self.assertTrue(self.cs_exists, "missing desktop/webview/Window.cs")
        self.assertTrue(self.manifest_exists, "missing desktop/webview/Window.manifest")

    def test_02_no_compiled_artifacts_in_source_tree(self):
        if not WEBVIEW_DIR.is_dir():
            self.skipTest("desktop/webview not created")
        artifacts = sorted(
            p.name for p in WEBVIEW_DIR.iterdir()
            if p.is_file() and p.suffix.lower() in {".exe", ".dll", ".pdb", ".obj", ".lib", ".exp"}
        )
        self.assertEqual(artifacts, [], "source tree must not contain build outputs")

    def test_03_argv_assets_and_profile(self):
        self.assertIn("--assets", self.cs)
        self.assertIn("--profile", self.cs)
        self.assertTrue("string[] args" in self.cs or "GetCommandLineArgs" in self.cs)

    def test_04_unified_same_origin_interception_no_folder_mapping(self):
        # P0: virtual-host folder mapping raised ERR_ACCESS_DENIED and was fully removed; all
        # same-origin requests are intercepted by one broad filter and served explicitly.
        self.assertNotIn("SetVirtualHostNameToFolderMapping", self.cs)
        self.assertNotIn("CoreWebView2HostResourceAccessKind", self.cs)
        self.assertNotIn("DenyCors", self.cs)
        self.assertIn("AllFilter", self.cs)
        self.assertIn("https://variai.invalid/*", self.cs)
        self.assertIn("AddWebResourceRequestedFilter", self.cs)
        self.assertIn("CoreWebView2WebResourceContext.All", self.cs)
        self.assertIn(VIRTUAL_HOST, self.cs)
        self.assertIn(HOME_URL, self.cs)
        self.assertIn("Navigate(", self.cs)

    def test_05_unified_static_mime_fallbacks_and_deferral(self):
        self.assertIn("WebResourceRequested", self.cs)
        self.assertIn("/api/", self.cs)
        self.assertIn("/index.html", self.cs)
        self.assertIn(HOME_URL, self.cs)
        # Local module scripts and stylesheets are whitelisted static reads with correct MIME.
        self.assertIn(".mjs", self.cs)
        self.assertIn(".css", self.cs)
        self.assertIn("application/javascript", self.cs)
        self.assertIn("text/css", self.cs)
        self.assertIn("isStaticAsset", self.cs)
        self.assertIn("File.ReadAllBytes", self.cs)
        # Path traversal is refused; missing/unknown resources are explicit 404/403, no fallthrough.
        self.assertIn("Path.GetFullPath", self.cs)
        self.assertIn("DirectorySeparatorChar", self.cs)
        self.assertIn("RespondEmpty(e, 403", self.cs)
        self.assertIn("RespondEmpty(e, 404", self.cs)
        # Every intercepted request takes and completes a deferral.
        self.assertIn("GetDeferral", self.cs)
        self.assertIn("TryComplete", self.cs)
        self.assertIn("Complete()", self.cs)

    def test_06_homepage_forwarded_to_python_injection_no_csharp_copy(self):
        # The host forwards / and /index.html over the pipe; Python bridge injects the menu.
        self.assertIn("isApi", self.cs)
        self.assertIn("isDoc", self.cs)
        self.assertIn("isApi || isDoc", self.cs)
        self.assertIn("forwardToParent", self.cs)
        self.assertIn("PathAndQuery", self.cs)
        # No duplicated bridge fragment / invented close route in the C# host.
        for removed in ("vai-dsk-menu", "__VAI_DSK_NAME__", "InjectMenu", "Injection", "/api/desktop/close"):
            self.assertNotIn(removed, self.cs, "host must not duplicate/invent: " + removed)
        # The single source of the file menu remains the Python bridge.
        self.assertIn("/api/desktop/action", self.bridge)
        self.assertIn("/api/desktop/import", self.bridge)
        self.assertIn("vai-dsk-menu", self.bridge)

    def test_07_security_blocks(self):
        self.assertIn("NavigationStarting", self.cs)
        self.assertIn("Cancel = true", self.cs)
        self.assertIn("NewWindowRequested", self.cs)
        self.assertIn("Handled = true", self.cs)
        self.assertIn("DownloadStarting", self.cs)
        self.assertIn(VIRTUAL_HOST, self.cs)
        self.assertIn("https://", self.cs)
        for forbidden in ("HttpListener", "TcpListener", "Process.Start", "GetProcessById", ".Kill(", "cmd.exe"):
            self.assertNotIn(forbidden, self.cs, "host must not contain " + forbidden)

    def test_08_pipe_protocol_background_writer(self):
        self.assertIn("OpenStandardInput", self.cs)
        self.assertIn("OpenStandardOutput", self.cs)
        self.assertIn("UTF8Encoding(false)", self.cs)
        self.assertIn("ReadLine", self.cs)
        for name in ("id", "generation", "method", "path", "headers", "body"):
            self.assertIn(Q + name + Q, self.cs, "request missing field " + name)
        for token in ("status", "reload", "title", "close", "event"):
            self.assertIn(Q + token + Q, self.cs, "protocol missing " + token)
        self.assertTrue(
            "Application.Exit" in self.cs or "Environment.Exit" in self.cs or "Form.Close" in self.cs,
            "host must exit on EOF / close event")
        self.assertNotIn("Console.WriteLine", self.cs)
        self.assertNotIn("Console.Write(", self.cs)
        # Serial background write queue so a paused Python reader never blocks the UI thread.
        self.assertIn("BlockingCollection", self.cs)
        self.assertIn("GetConsumingEnumerable", self.cs)
        self.assertIn("_writeQueue", self.cs)
        self.assertIn("WriterLoop", self.cs)

    def test_09_generation_captured_before_body_read_and_stale_discarded(self):
        self.assertIn("generation", self.cs)
        self.assertIn("reload", self.cs)
        self.assertIn("_pending", self.cs)
        self.assertIn(".Remove(", self.cs)
        gi = self.cs.find("requestGeneration = _generation")
        ri = self.cs.find("ReadToEndAsync")
        self.assertNotEqual(gi, -1, "generation must be captured into requestGeneration")
        self.assertNotEqual(ri, -1, "request body must be read async")
        self.assertLess(gi, ri, "generation must be captured before await ReadToEndAsync")
        self.assertIn("requestGeneration != _generation", self.cs)
        self.assertIn("AbortStale", self.cs)

    def test_10_local_close_confirmation_and_parent_exit(self):
        # Local native Yes/No confirmation (default No); no invented Python close route.
        self.assertIn("MessageBox.Show(this,", self.cs)
        self.assertIn("MessageBoxButtons.YesNo", self.cs)
        self.assertIn("MessageBoxDefaultButton.Button2", self.cs)
        self.assertIn("未保存", self.cs)
        self.assertNotIn("/api/desktop/close", self.cs)
        # Parent close event / pipe EOF exits directly without prompting.
        self.assertIn(Q + "close" + Q, self.cs)
        self.assertIn("_allowClose = true", self.cs)
        self.assertTrue("BeginShutdownFromEof" in self.cs or "Application.Exit" in self.cs)

    def test_11_manifest_as_invoker_dpi_supported_os(self):
        self.assertTrue(self.manifest_exists, "Window.manifest missing")
        root = ET.fromstring(self.manifest)
        tags = [el.tag.rsplit("}", 1)[-1] for el in root.iter()]
        self.assertIn("assembly", tags)
        self.assertIn("requestedExecutionLevel", tags)
        level = None
        for el in root.iter():
            if el.tag.endswith("requestedExecutionLevel"):
                level = el.attrib.get("level")
        self.assertEqual(level, "asInvoker")
        os_ids = [el.attrib.get("Id", "") for el in root.iter() if el.tag.endswith("supportedOS")]
        self.assertTrue(any("{8e0f7a12" in i for i in os_ids), str(os_ids))
        dpi = [el for el in root.iter() if el.tag.endswith("dpiAware") or el.tag.endswith("dpiAwareness")]
        self.assertTrue(dpi, "manifest must declare DPI awareness")

    def test_12_strict_origin_port_userinfo_and_host_fallback(self):
        # Strict origin validation before any request is forwarded to Python.
        self.assertIn("Uri.TryCreate", self.cs)
        self.assertIn("UriKind.Absolute", self.cs)
        self.assertIn('parsed.Scheme, "https"', self.cs)
        self.assertIn("parsed.Host", self.cs)
        self.assertIn("parsed.Port != 443", self.cs)
        self.assertIn("parsed.UserInfo", self.cs)
        # LocalTransport requires Host; default it from Authority only when absent, never overwrite.
        guard = '!headers.ContainsKey("Host")'
        assign = 'headers["Host"] = parsed.Authority'
        self.assertIn(guard, self.cs)
        self.assertIn(assign, self.cs)
        gi = self.cs.find(guard)
        ai = self.cs.find(assign)
        self.assertNotEqual(gi, -1)
        self.assertNotEqual(ai, -1)
        self.assertLess(gi, ai, "Host guard must precede the Authority assignment")
        # Origin and every request header are copied unchanged; no header is stripped.
        self.assertIn("foreach (KeyValuePair<string, string> hv in req.Headers)", self.cs)
        self.assertIn('headers[hv.Key] = hv.Value ?? ""', self.cs)
        self.assertNotIn("headers.Remove", self.cs)
        # Navigation / download / popup defenses remain in place (folder mapping/CORS kind removed).
        self.assertIn("NavigationStarting", self.cs)
        self.assertIn("NewWindowRequested", self.cs)
        self.assertIn("DownloadStarting", self.cs)

    def test_13_kiosk_shortcuts_context_menu_devtools_hardening(self):
        # WebView2 master switches for browser feature keys, native default menu and DevTools.
        self.assertIn("_core.Settings", self.cs)
        self.assertIn("AreDevToolsEnabled = false", self.cs)
        self.assertIn("AreDefaultContextMenusEnabled = false", self.cs)
        self.assertIn("AreBrowserAcceleratorKeysEnabled = false", self.cs)
        # Settings-only hardening: no host key/mouse interceptor and no WinForms host context menu
        # that could swallow DOM shortcuts or replace the in-page custom (canvas-menu) menu.
        self.assertNotIn("AcceleratorKeyPressed", self.cs)
        self.assertNotIn("ContextMenuStrip", self.cs)
        # Host-controlled navigation/reload path is retained (Python reload event -> Navigate).
        self.assertIn('ev == "reload"', self.cs)
        self.assertIn(".Navigate(", self.cs)

    def test_14_stale_cancel_and_error_paths_return_empty_response(self):
        # Generation-stale aborts (pre-send and post-response) terminate locally with empty 409,
        # never forwarding an old document body to the new page or falling through to the network.
        self.assertIn("requestGeneration != _generation", self.cs)
        self.assertIn("if (stale)", self.cs)
        self.assertIn("RespondEmpty(e, 409", self.cs)
        # Outer cancellation / generic exception catches assign an explicit response before close.
        self.assertIn("catch (OperationCanceledException)", self.cs)
        self.assertIn("catch (Exception)", self.cs)
        self.assertIn("RespondEmpty(e, 500", self.cs)
        # Failed/null WebResourceResponse creation is retried as an explicit empty error response.
        self.assertIn("if (response != null) e.Response = response;", self.cs)
        self.assertIn("RespondEmpty(e, 502", self.cs)
        # Deferral is always completed on these terminal paths.
        self.assertIn("TryComplete(deferral)", self.cs)

    def test_15_build_request_announces_owned_open_capability(self):
        # The private pipe request carries a top-level capability flag meaning this
        # visible WinForms host can own the native open dialog. It is a constant
        # protocol fact, never derived from a web header/body, and no page-supplied
        # path is forwarded: the page only ever asks for the fixed "open" action.
        body = brace_block(self.cs, "private static string BuildRequestJson(")
        self.assertEqual(self.cs.count('"ownedOpen"'), 1,
                         "ownedOpen belongs only to the host request builder")
        match = re.search(r'o\["ownedOpen"\]\s*=\s*([^;]+);', body)
        self.assertIsNotNone(match, "BuildRequestJson must set the top-level ownedOpen field")
        self.assertEqual(match.group(1).strip(), "true")
        self.assertNotIn('h["ownedOpen"]', body, "capability must not be a web header")
        self.assertNotIn('"file"', body, "web requests must not carry a model file path")

    def test_16_pick_open_event_runs_on_ui_thread_with_hostform_owner(self):
        handle = brace_block(self.cs, "private void HandleEvent(")
        self.assertIn('ev == "pickOpen"', handle)
        branch = handle[handle.index('ev == "pickOpen"'):].split("else if", 1)[0]
        self.assertIn('ToInt(msg, "generation")', branch)
        self.assertIn('ToInt(msg, "dialogId")', branch)
        self.assertIn("dialogId > 0", branch)
        self.assertRegex(branch, r"Ui\s*\(\s*\(\)\s*=>\s*ShowOwnedOpenDialog\s*\(")
        # Ui marshals to the form's UI thread (BeginInvoke when required).
        ui = brace_block(self.cs, "private void Ui(")
        self.assertIn("InvokeRequired", ui)
        self.assertIn("BeginInvoke", ui)
        show = brace_block(self.cs, "private void ShowOwnedOpenDialog(")
        self.assertIn("dialog.ShowDialog(this)", show, "the HostForm must own the dialog")
        self.assertNotIn("ShowDialog()", self.cs, "never show an ownerless dialog")

    def test_17_open_dialog_keeps_title_filters_and_safe_options(self):
        show = brace_block(self.cs, "private void ShowOwnedOpenDialog(")
        self.assertIn('dialog.Title = "打开模型"', show)
        match = re.search(r'dialog\.Filter\s*=\s*"([^"]+)"', show)
        self.assertIsNotNone(match, "dialog must set the existing model file filter")
        parts = match.group(1).split("|")
        self.assertEqual(len(parts), 4, "exactly two filter entries: JSON model, all files")
        self.assertIn("JSON 模型", parts[0])
        self.assertEqual(parts[1], "*.json")
        self.assertIn("所有文件", parts[2])
        self.assertEqual(parts[3], "*.*")
        self.assertIn("dialog.CheckFileExists = true", show)
        self.assertIn("dialog.Multiselect = false", show)
        self.assertIn("dialog.RestoreDirectory = true", show)
        self.assertIn("using (OpenFileDialog dialog = new OpenFileDialog())", show)

    def test_18_pick_result_reply_is_single_empty_safe_pipe_event(self):
        show = brace_block(self.cs, "private void ShowOwnedOpenDialog(")
        # One modal dialog at a time: a duplicate pickOpen is ignored (no reply),
        # and the active flag is always released.
        self.assertLess(show.index("if (_pickOpenActive)"), show.index("ShowDialog(this)"))
        self.assertIn("_pickOpenActive = false", show)
        self.assertIn("finally", show)
        # Stale generation / closing host state never shows a picker, and a result
        # is discarded if host state or generation changed while the dialog was up.
        before, after = show.split("dialog.ShowDialog(this)", 1)
        for token in ("generation == _generation", "!_shuttingDown", "!_allowClose", "IsHandleCreated"):
            self.assertIn(token, before)
            self.assertIn(token, after)
        self.assertIn("!IsDisposed", before)
        self.assertIn("!IsDisposed", after)
        # Cancel keeps the empty default; only an accepted, still-current OK may
        # assign a path; exceptions also report "".
        self.assertIn('string file = "";', show)
        self.assertIn("DialogResult.OK", show)
        self.assertEqual(show.count("dialog.FileName"), 1)
        self.assertRegex(show, r"catch\s*\{\s*file\s*=\s*\"\"\s*;")
        # Exactly one pipe reply carrying numeric generation/dialogId and the file.
        self.assertIn('reply["event"] = "pickedOpen"', show)
        self.assertIn('reply["generation"] = generation;', show)
        self.assertIn('reply["dialogId"] = dialogId;', show)
        self.assertIn('reply["file"] = file;', show)
        self.assertIn("SendLine(Json.Serialize(reply))", show)
        self.assertEqual(show.count("SendLine("), 1, "exactly one pickedOpen reply per dialog")

    def test_19_owned_open_never_globally_steals_focus_or_uses_win32(self):
        for forbidden in ("TopMost", "SetForegroundWindow", "BringToFront", "Activate(",
                          "SetWindowPos", "AttachThreadInput", "DllImport", "User32",
                          "ShowWindow", "SetFocus", "AllowSetForegroundWindow"):
            self.assertNotIn(forbidden, self.cs, "owned open must not use " + forbidden)
        web = brace_block(self.cs, "private async void OnWebResourceRequested(")
        for token in ('"pickOpen"', '"pickedOpen"', '"file"'):
            self.assertNotIn(token, web, "web request path must not mention " + token)

    def test_20_build_request_announces_owned_switch_capability(self):
        # The same top-level, host-constant capability tells Python this visible
        # HostForm can own the switch-model confirmation too. It is never derived
        # from a web header/body and never adds a path or payload field.
        body = brace_block(self.cs, "private static string BuildRequestJson(")
        self.assertEqual(self.cs.count('"ownedSwitch"'), 1,
                         "ownedSwitch belongs only to the host request builder")
        match = re.search(r'o\["ownedSwitch"\]\s*=\s*([^;]+);', body)
        self.assertIsNotNone(match, "BuildRequestJson must set the top-level ownedSwitch field")
        self.assertEqual(match.group(1).strip(), "true")
        self.assertNotIn('h["ownedSwitch"]', body, "capability must not be a web header")
        web = brace_block(self.cs, "private async void OnWebResourceRequested(")
        self.assertNotIn("ownedSwitch", web)

    def test_21_confirm_switch_event_is_marshalled_to_ui_and_owned_by_hostform(self):
        handle = brace_block(self.cs, "private void HandleEvent(")
        self.assertIn('ev == "confirmSwitch"', handle)
        branch = handle[handle.index('ev == "confirmSwitch"'):].split("else if", 1)[0]
        self.assertIn('ToInt(msg, "generation")', branch)
        self.assertIn('ToInt(msg, "dialogId")', branch)
        self.assertIn("dialogId > 0", branch)
        self.assertRegex(branch, r"Ui\s*\(\s*\(\)\s*=>\s*ShowOwnedSwitchConfirm\s*\(")
        show = brace_block(self.cs, "private void ShowOwnedSwitchConfirm(")
        self.assertIn("MessageBox.Show(this,", show, "the HostForm must own the confirmation box")
        self.assertIn("MessageBoxButtons.YesNo", show)
        self.assertIn("MessageBoxIcon.Question", show)
        self.assertIn("MessageBoxDefaultButton.Button2", show, "the default answer stays No")
        # Same-path reopen is selected by the host event kind and uses reopen wording.
        self.assertIn("ShowOwnedSwitchConfirm(int generation, int dialogId, bool reopen)", self.cs)
        self.assertIn("if (!reopen)", show)
        self.assertIn("重新打开当前模型", show)
        self.assertIn("从磁盘重新读取当前模型？未保存的画布与布局修改将丢失。要保留本地修改，请取消并先按 Ctrl+S 保存。", show)
        self.assertIn("reopen", branch)
        self.assertIn("kind", branch)

    def test_22_switch_confirmation_text_is_exactly_the_original_tk_message(self):
        expected = (
            "切换前请先在当前编辑窗口按 Ctrl+S 保存。\n"
            "若有尚未保存的修改，切换后将会丢失。\n\n"
            "确定要切换模型吗？"
        )
        native = native_switch_message()
        if native is not None:
            self.assertEqual(native, expected, "the Tk switch confirmation text changed")
        show = brace_block(self.cs, "private void ShowOwnedSwitchConfirm(")
        self.assertIn('"切换模型"', show)
        call = show[show.index("MessageBox.Show(this,"):show.index('"切换模型"')]
        pieces = re.findall(r'"((?:[^"\\]|\\.)*)"', call)
        self.assertTrue(pieces, "MessageBox.Show must pass literal message text")
        decoded = "".join(json.loads('"' + piece + '"') for piece in pieces)
        self.assertEqual(decoded, expected, "C# confirmation text must match the Tk original exactly")
        self.assertNotIn('"VariAI", MessageBoxButtons.YesNo, MessageBoxIcon.Question', show)

    def test_23_switch_confirmation_busy_stale_exception_close_all_answer_no(self):
        show = brace_block(self.cs, "private void ShowOwnedSwitchConfirm(")
        before, after = show.split("MessageBox.Show(this,", 1)
        # Another native modal (picker / close confirmation) answers false at once
        # so the parent never waits forever; a duplicate confirmation is ignored.
        for token in ("_pickOpenActive", "_closeConfirmActive"):
            self.assertIn(token, before)
        self.assertRegex(before, r"SendSwitchConfirm\(generation,\s*dialogId,\s*false\)")
        self.assertIn("if (_switchConfirmActive) return;", before)
        # Never show from a destroyed/foreign thread (Ui() falls back inline) or
        # when stale/closing; and re-check after the modal loop before saying yes.
        self.assertIn("!_shuttingDown", before)
        self.assertIn("!_allowClose", before)
        self.assertIn("generation == _generation", before)
        self.assertIn("!InvokeRequired", before)
        self.assertIn("IsHandleCreated", before)
        self.assertIn("!IsDisposed", before)
        for token in ("!InvokeRequired", "IsHandleCreated", "!IsDisposed", "!_shuttingDown",
                      "!_allowClose", "generation == _generation"):
            self.assertIn(token, after)
        self.assertRegex(show, r"confirmed\s*=\s*choice\s*==\s*DialogResult\.Yes\s*&&")
        self.assertIn("bool confirmed = false;", show)
        self.assertRegex(show, r"catch\s*\{\s*confirmed\s*=\s*false\s*;")
        self.assertIn("_switchConfirmActive = true", show)
        self.assertIn("_switchConfirmActive = false", show)
        self.assertIn("finally", show)
        # The close confirmation also marks itself busy for the same check.
        closing = brace_block(self.cs, "protected override void OnFormClosing(")
        self.assertIn("_closeConfirmActive = true", closing)
        self.assertIn("_closeConfirmActive = false", closing)

    def test_24_confirmed_switch_reply_is_one_boolean_event_without_paths(self):
        show = brace_block(self.cs, "private void ShowOwnedSwitchConfirm(")
        reply = brace_block(self.cs, "private void SendSwitchConfirm(")
        self.assertIn('reply["event"] = "confirmedSwitch"', reply)
        self.assertIn('reply["generation"] = generation;', reply)
        self.assertIn('reply["dialogId"] = dialogId;', reply)
        self.assertIn('reply["confirmed"] = confirmed;', reply)
        self.assertIn("SendLine(Json.Serialize(reply))", reply)
        self.assertEqual(reply.count("SendLine("), 1)
        self.assertEqual(reply.count('reply["'), 4, "only the four protocol fields are sent")
        self.assertNotIn('"file"', reply + show)
        self.assertNotIn('"path"', reply + show)
        self.assertNotIn("GetFullPath", show)
        self.assertEqual(show.count("SendSwitchConfirm("), 2,
                         "busy-false and the single final result are the only reply paths")

    def test_25_deferred_start_waits_for_parent_without_disabling_pipe(self):
        main = brace_block(self.cs, "private static void Main(")
        self.assertIn("bool deferNavigation = false;", main)
        self.assertIn('a == "--defer-navigation"', main)
        self.assertIn("deferNavigation = true;", main)
        self.assertRegex(main, r"new HostForm\([^;]+, deferNavigation\)")
        self.assertIn("_deferNavigation = deferNavigation;", brace_block(self.cs, "public HostForm("))
        init = brace_block(self.cs, "private async Task InitAsync(")
        self.assertLess(init.index("StartPipe();"), init.index("if (!_deferNavigation)"))
        self.assertRegex(init, r"if \(!_deferNavigation\)\s+_core.Navigate\(HostConfig.HomeUrl\);")
        handle = brace_block(self.cs, "private void HandleEvent(")
        start = brace_block(handle, 'ev == "startEditor"')
        self.assertIn("Ui(", start)
        self.assertIn("!_deferNavigation", start)
        self.assertIn("_allowClose", start)
        self.assertIn("_shuttingDown", start)
        self.assertLess(start.index("_deferNavigation = false;"), start.index("_core.Navigate("))
        for branch in (init, start):
            self.assertIn("FailStartup(ex);", branch)
        failure = brace_block(self.cs, "private void FailStartup(")
        self.assertIn("MessageBox.Show(this,", failure)
        self.assertIn("Environment.Exit(3);", failure)
        reload = brace_block(handle, 'ev == "reload"')
        self.assertLess(reload.index("if (_deferNavigation) return;"), reload.index("_core.Navigate("))

    def test_26_private_native_dialog_has_one_scoped_fail_closed_reply(self):
        handle = brace_block(self.cs, "private void HandleEvent(")
        event = brace_block(handle, 'ev == "nativeDialog"')
        self.assertIn("Ui(() => ShowNativeDialog(msg))", event)
        for entry in ("private async void OnWebResourceRequested(", "private static string BuildRequestJson("):
            web = brace_block(self.cs, entry)
            for token in ("nativeDialog", "dialogId", "copyText", "defaultName", "initialDir", "startEditor"):
                self.assertNotIn(token, web)
        self.assertNotIn("WebMessageReceived", self.cs)
        show = brace_block(self.cs, "private void ShowNativeDialog(")
        self.assertIn('DialogNumber(msg, "generation")', show)
        self.assertIn('DialogNumber(msg, "dialogId")', show)
        self.assertIn("is long", brace_block(self.cs, "private static long DialogNumber("))
        live = brace_block(self.cs, "private bool CanShowDialog(")
        for guard in ("!InvokeRequired", "IsHandleCreated", "!IsDisposed", "!_shuttingDown",
                      "!_allowClose", "generation == _generation"):
            self.assertIn(guard, live)
        before, after = show.split("RunNativeDialog(", 1)
        self.assertIn("CanShowDialog(generation)", before)
        self.assertIn("CanShowDialog(generation)", after)
        for busy in ("_pickOpenActive", "_switchConfirmActive", "_closeConfirmActive", "_nativeDialogActive"):
            self.assertIn(busy, before)
        self.assertIn("dialogId > _lastNativeDialogId", before)
        self.assertIn("_lastNativeDialogId = dialogId;", before)
        self.assertIn("_nativeDialogActive = true;", before)
        self.assertIn("_nativeDialogActive = false;", brace_block(after, "finally"))
        self.assertIn("bool ok = false;", before)
        self.assertIn("ok = false;", brace_block(after, "catch"))
        self.assertEqual(show.count("SendLine("), 1)
        self.assertEqual(show.count('reply["'), 5)
        for key, value in (("event", '"nativeDialogResult"'), ("generation", "generation"),
                           ("dialogId", "dialogId"), ("ok", "ok"), ("file", 'ok ? file : ""')):
            self.assertIn(f'reply["{key}"] = {value};', show)
        for method in ("private void ShowOwnedOpenDialog(", "private void ShowOwnedSwitchConfirm(",
                       "protected override void OnFormClosing("):
            self.assertIn("_nativeDialogActive", brace_block(self.cs, method))
        run = brace_block(self.cs, "private bool RunNativeDialog(")
        for key in ("title", "message", "kind"):
            self.assertIn(f'msg, "{key}"', run)
        for kind, icon in (("info", "Information"), ("error", "Error")):
            self.assertIn(f'case "{kind}":', run)
            self.assertIn("MessageBoxIcon." + icon, run)
        self.assertIn("MessageBox.Show(this,", run)
        self.assertRegex(run, r"default:\s*return false;")

    def test_27_new_and_demo_pick_candidates_without_opening_or_overwriting(self):
        run = brace_block(self.cs, "private bool RunNativeDialog(")
        self.assertRegex(run, r'case "saveNew":\s*case "saveDemo":')
        self.assertIn("using (SaveFileDialog dialog = new SaveFileDialog())", run)
        for token in ('msg, "defaultName"', 'msg, "initialDir"', "dialog.Title = title;",
                      "dialog.InitialDirectory =", "dialog.FileName =", 'dialog.DefaultExt = "json";',
                      'dialog.Filter = "JSON 模型|*.json|所有文件|*.*";', "dialog.AddExtension = true;",
                      "dialog.RestoreDirectory = true;", "dialog.OverwritePrompt = false;"):
            self.assertIn(token, run)
        # The same Python path + companions check and exclusive create own both writes.
        self.assertRegex(run, r'if \(dialog.ShowDialog\(this\) != DialogResult.OK\) return false;\s*'
                              r'file = dialog.FileName[^;]*;\s*return !string.IsNullOrWhiteSpace\(file\);')
        for write in ("File.Write", "File.Create", "File.Open", "File.Delete", "FileStream", ".OpenFile("):
            self.assertNotIn(write, self.cs)

    def test_28_manual_is_owned_scrollable_local_plain_text(self):
        run = brace_block(self.cs, "private bool RunNativeDialog(")
        self.assertRegex(run, r'case "manual":\s*return ShowManual\(title, message\);')
        manual = brace_block(self.cs, "private bool ShowManual(")
        for token in ("new Form()", "FormStartPosition.CenterParent", "ShowInTaskbar = false",
                      "Text = title", "new TextBox()", "ReadOnly = true", "Multiline = true",
                      "ScrollBars = ScrollBars.Vertical", "Dock = DockStyle.Fill",
                      r'Replace("\n", "\r\n")', "ShowDialog(this) == DialogResult.OK"):
            self.assertIn(token, manual)
        for forbidden in ("WebView", "Navigate(", "File.", "RichTextBox", "Process.Start"):
            self.assertNotIn(forbidden, manual)

    def test_29_import_copy_never_claims_success_if_clipboard_fails(self):
        run = brace_block(self.cs, "private bool RunNativeDialog(")
        self.assertRegex(run, r'case "importCopy":\s*return ShowImportCopy\(title, message, DialogText\(msg, "copyText"\)\);')
        show = brace_block(self.cs, "private bool ShowImportCopy(")
        self.assertIn("string.IsNullOrWhiteSpace(copyText)", show)
        self.assertIn("Clipboard.SetText(copyText);", brace_block(show, "try"))
        self.assertEqual(self.cs.count("Clipboard."), 1)
        failure = brace_block(show, "catch")
        self.assertIn('MessageBox.Show(this, "已创建独立副本，但复制路径失败：" + copyText', failure)
        self.assertIn("副本不含布局、自定义模块和版本绑定。", failure)
        self.assertIn("return false;", failure)
        self.assertNotIn("message", failure)
        self.assertNotIn("已复制", failure)
        self.assertLess(show.index(failure), show.index("MessageBox.Show(this, message, title,"))

    def test_30_framework_compiler_can_identify_utf8_chinese_source(self):
        # The Framework compiler command has no explicit source code page.
        self.assertTrue(CS_PATH.read_bytes().startswith(b"\xef\xbb\xbf"), "retain the UTF-8 BOM")


if __name__ == "__main__":
    unittest.main(verbosity=2)
