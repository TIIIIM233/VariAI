// Window.cs - native WebView2 host for VariAI desktop (task-212).
// C# 5 / .NET Framework 4.6.2+ / x64 / WinForms + Microsoft.Web.WebView2.
// stdin/stdout are the private UTF-8 (no BOM) JSON-lines pipes inherited from
// the Python launcher. There is no socket listener and no shell/browser start.
// Outgoing pipe lines go through a background serial writer queue so a slow
// parent never blocks the WebView2 UI thread.
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace VariAI.Desktop.WebView
{
    internal static class HostConfig
    {
        public const string VirtualHost = "variai.invalid";
        public const string HomeUrl = "https://variai.invalid/";
        public const string AllFilter = "https://variai.invalid/*";
        public const string CssMimeType = "text/css; charset=utf-8";
        public const string JsMimeType = "application/javascript; charset=utf-8";
        public const string HtmlMimeType = "text/html; charset=utf-8";
        public const string JsonMimeType = "application/json; charset=utf-8";
    }

    // Minimal dependency-free JSON reader/writer (mscorlib + System.Core only).
    internal static class Json
    {
        public static object Parse(string text)
        {
            if (text == null) return null;
            int i = 0;
            SkipWhite(text, ref i);
            return ParseValue(text, ref i);
        }

        private static void SkipWhite(string s, ref int i)
        {
            while (i < s.Length && char.IsWhiteSpace(s[i])) i++;
        }

        private static object ParseValue(string s, ref int i)
        {
            SkipWhite(s, ref i);
            if (i >= s.Length) return null;
            char c = s[i];
            if (c == '{') return ParseObject(s, ref i);
            if (c == '[') return ParseArray(s, ref i);
            if (c == '"') return ParseString(s, ref i);
            if (c == 't' || c == 'f') return ParseBool(s, ref i);
            if (c == 'n') { ExpectLiteral(s, ref i, "null"); return null; }
            return ParseNumber(s, ref i);
        }

        private static Dictionary<string, object> ParseObject(string s, ref int i)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            i++;
            SkipWhite(s, ref i);
            if (i < s.Length && s[i] == '}') { i++; return d; }
            while (i < s.Length)
            {
                SkipWhite(s, ref i);
                string key = ParseString(s, ref i);
                SkipWhite(s, ref i);
                if (i < s.Length && s[i] == ':') i++;
                object val = ParseValue(s, ref i);
                d[key] = val;
                SkipWhite(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == '}') { i++; break; }
                break;
            }
            return d;
        }

        private static List<object> ParseArray(string s, ref int i)
        {
            List<object> list = new List<object>();
            i++;
            SkipWhite(s, ref i);
            if (i < s.Length && s[i] == ']') { i++; return list; }
            while (i < s.Length)
            {
                object v = ParseValue(s, ref i);
                list.Add(v);
                SkipWhite(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == ']') { i++; break; }
                break;
            }
            return list;
        }

        private static string ParseString(string s, ref int i)
        {
            StringBuilder sb = new StringBuilder();
            if (i < s.Length && s[i] == '"') i++;
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') break;
                if (c == '\\' && i < s.Length)
                {
                    char e = s[i++];
                    switch (e)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (i + 4 <= s.Length)
                            {
                                string hex = s.Substring(i, 4);
                                i += 4;
                                int code;
                                if (int.TryParse(hex, System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out code))
                                    sb.Append((char)code);
                            }
                            break;
                        default: sb.Append(e); break;
                    }
                }
                else sb.Append(c);
            }
            return sb.ToString();
        }

        private static object ParseNumber(string s, ref int i)
        {
            int start = i;
            while (i < s.Length)
            {
                char c = s[i];
                if (char.IsDigit(c) || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E') i++;
                else break;
            }
            string num = s.Substring(start, i - start);
            double d;
            if (double.TryParse(num, System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out d))
            {
                if (num.IndexOf('.') < 0 && num.IndexOf('e') < 0 && num.IndexOf('E') < 0)
                {
                    long lv;
                    if (long.TryParse(num, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out lv)) return lv;
                }
                return d;
            }
            return 0L;
        }

        private static bool ParseBool(string s, ref int i)
        {
            if (s[i] == 't') { ExpectLiteral(s, ref i, "true"); return true; }
            ExpectLiteral(s, ref i, "false");
            return false;
        }

        private static void ExpectLiteral(string s, ref int i, string lit)
        {
            if (i + lit.Length <= s.Length && s.Substring(i, lit.Length) == lit) i += lit.Length;
            else i = s.Length;
        }

        public static string Serialize(object o)
        {
            StringBuilder sb = new StringBuilder();
            WriteValue(sb, o);
            return sb.ToString();
        }

        private static void WriteValue(StringBuilder sb, object o)
        {
            if (o == null) { sb.Append("null"); return; }
            if (o is bool) { sb.Append(((bool)o) ? "true" : "false"); return; }
            if (o is string) { WriteString(sb, (string)o); return; }
            if (o is IDictionary) { WriteObject(sb, (IDictionary)o); return; }
            if (o is IEnumerable) { WriteArray(sb, (IEnumerable)o); return; }
            if (o is int || o is long || o is double || o is float || o is decimal || o is short || o is byte)
            {
                sb.Append(Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture));
                return;
            }
            WriteString(sb, o.ToString());
        }

        private static void WriteObject(StringBuilder sb, IDictionary d)
        {
            sb.Append('{');
            bool first = true;
            foreach (DictionaryEntry kv in d)
            {
                if (!first) sb.Append(',');
                first = false;
                WriteString(sb, Convert.ToString(kv.Key, System.Globalization.CultureInfo.InvariantCulture));
                sb.Append(':');
                WriteValue(sb, kv.Value);
            }
            sb.Append('}');
        }

        private static void WriteArray(StringBuilder sb, IEnumerable a)
        {
            sb.Append('[');
            bool first = true;
            foreach (object v in a)
            {
                if (!first) sb.Append(',');
                first = false;
                WriteValue(sb, v);
            }
            sb.Append(']');
        }

        private static void WriteString(StringBuilder sb, string s)
        {
            if (s == null) s = "";
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", System.Globalization.CultureInfo.InvariantCulture));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }
    }

    internal sealed class PendingRequest
    {
        public int Id;
        public int Generation;
        public CoreWebView2Deferral Deferral;
        public TaskCompletionSource<Dictionary<string, object>> Tcs;
    }

    internal sealed class HostForm : Form
    {
        private readonly string _assets;
        private readonly string _profile;
        private WebView2 _web;
        private CoreWebView2 _core;

        private StreamWriter _out;
        private StreamReader _in;
        private Thread _reader;
        private Thread _writer;
        private BlockingCollection<string> _writeQueue;

        private readonly object _pendingLock = new object();
        private readonly Dictionary<int, PendingRequest> _pending = new Dictionary<int, PendingRequest>();
        private int _nextId = 0;
        private int _generation = 0;
        private bool _deferNavigation;
        private bool _pickOpenActive = false;
        private bool _switchConfirmActive = false;
        private bool _closeConfirmActive = false;
        private bool _nativeDialogActive;
        private long _lastNativeDialogId;
        private string _title = "";

        private volatile bool _allowClose = false;
        private volatile bool _shuttingDown = false;

        public HostForm(string assets, string profile, bool deferNavigation)
        {
            _assets = assets;
            _profile = profile;
            _deferNavigation = deferNavigation;
            Text = "VariAI";
            Width = 1280;
            Height = 820;
            StartPosition = FormStartPosition.CenterScreen;
        }

        protected override async void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            await InitAsync();
        }

        private async Task InitAsync()
        {
            try
            {
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, _profile, null);
                _web = new WebView2();
                _web.Dock = DockStyle.Fill;
                Controls.Add(_web);
                await _web.EnsureCoreWebView2Async(env);
                _core = _web.CoreWebView2;

                // Kiosk hardening (task-212): no DevTools, no native browser context menu, and no
                // browser feature accelerator keys (F5/Ctrl+R/Ctrl+F5 reload, F12/Ctrl+Shift-C,
                // Ctrl+P, zoom, Back/Forward...). Per the WebView2 docs this leaves DOM shortcuts
                // and editing/navigation keys intact: the in-page context menu, Ctrl+S save,
                // copy/cut/paste, select-all/undo and arrows/Home/End keep working. Host-driven
                // reload is the only refresh path: the Python reload event calls Navigate below,
                // independent of these user key accelerators.
                var settings = _core.Settings;
                settings.AreDevToolsEnabled = false;
                settings.AreDefaultContextMenusEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;

                // No virtual-host folder mapping: in the real WebView2 runtime it raised
                // ERR_ACCESS_DENIED. All same-origin requests are intercepted by one broad filter and
                // served explicitly in OnWebResourceRequested (doc/api over the Python pipe; local
                // .mjs/.css read from the assets folder; anything else refused 404/403).
                _core.AddWebResourceRequestedFilter(HostConfig.AllFilter, CoreWebView2WebResourceContext.All);
                _core.WebResourceRequested += OnWebResourceRequested;

                _core.NavigationStarting += OnNavigationStarting;
                _core.NewWindowRequested += OnNewWindowRequested;
                _core.DownloadStarting += OnDownloadStarting;

                StartPipe();
                // Recovery starts the pipe first so the same form can own the picker.
                if (!_deferNavigation) _core.Navigate(HostConfig.HomeUrl);
            }
            catch (Exception ex)
            {
                FailStartup(ex);
            }
        }

        private void FailStartup(Exception ex)
        {
            _allowClose = true;
            try
            {
                MessageBox.Show(this,
                    "WebView2 运行时初始化失败，无法打开 VariAI 窗口。\n"
                    + "请确认已安装 Microsoft Edge WebView2 Runtime（Evergreen），并检查 VariAI 程序文件是否完整。\n\n"
                    + "详细信息：" + ex.Message,
                    "VariAI", MessageBoxButtons.OK, MessageBoxIcon.Error, MessageBoxDefaultButton.Button1);
            }
            catch { }
            try { Application.Exit(); } catch { }
            Environment.Exit(3);
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            try
            {
                string raw = e.Uri ?? "";
                bool sameOrigin = raw.StartsWith(HostConfig.HomeUrl, StringComparison.OrdinalIgnoreCase)
                    || raw.StartsWith("https://" + HostConfig.VirtualHost + "/", StringComparison.OrdinalIgnoreCase);
                bool blank = raw.Equals("about:blank", StringComparison.OrdinalIgnoreCase);
                if (!sameOrigin && !blank) e.Cancel = true;
            }
            catch
            {
                try { e.Cancel = true; } catch { }
            }
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            // Block all popups / external windows (NewWindowRequested has no Cancel; Handled suffices).
            try { e.Handled = true; } catch { }
        }

        private void OnDownloadStarting(object sender, CoreWebView2DownloadStartingEventArgs e)
        {
            try { e.Cancel = true; e.Handled = true; } catch { }
        }

        // ---------------- pipe: background serial writer + reader ----------------

        private void StartPipe()
        {
            _in = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            _out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            _out.NewLine = "\n";
            _writeQueue = new BlockingCollection<string>(new ConcurrentQueue<string>());

            _writer = new Thread(WriterLoop);
            _writer.IsBackground = true;
            _writer.Start();

            _reader = new Thread(ReaderLoop);
            _reader.IsBackground = true;
            _reader.Start();
        }

        // Only the writer thread touches the stdout StreamWriter, so a blocked Python
        // menu dialog can never stall the WebView2 UI thread; lines are queued and drained serially.
        private void WriterLoop()
        {
            try
            {
                foreach (string line in _writeQueue.GetConsumingEnumerable())
                {
                    _out.WriteLine(line);
                    _out.Flush();
                }
            }
            catch
            {
                BeginShutdownFromEof();
            }
        }

        private void SendLine(string json)
        {
            try
            {
                if (_writeQueue != null && !_writeQueue.IsAddingCompleted)
                    _writeQueue.Add(json);
            }
            catch { }
        }

        private void ReaderLoop()
        {
            try
            {
                string line;
                while ((line = _in.ReadLine()) != null)
                {
                    if (line.Trim().Length == 0) continue;
                    try { HandleMessage(line); } catch { }
                }
            }
            catch { }
            BeginShutdownFromEof();
        }

        private void HandleMessage(string line)
        {
            Dictionary<string, object> msg = Json.Parse(line) as Dictionary<string, object>;
            if (msg == null) return;

            if (msg.ContainsKey("event"))
            {
                HandleEvent(msg);
                return;
            }

            int id = ToInt(msg, "id");
            PendingRequest p = null;
            lock (_pendingLock) { _pending.TryGetValue(id, out p); }
            if (p == null || p.Tcs == null) return; // late/unknown id after reload or completion: ignore
            p.Tcs.TrySetResult(msg);
        }

        private void HandleEvent(Dictionary<string, object> msg)
        {
            string ev = Str(msg, "event");
            if (ev == "startEditor")
            {
                Ui(() =>
                {
                    if (!_deferNavigation || _allowClose || _shuttingDown
                        || InvokeRequired || IsDisposed || !IsHandleCreated) return;
                    _deferNavigation = false;
                    try { _core.Navigate(HostConfig.HomeUrl); }
                    catch (Exception ex) { FailStartup(ex); }
                });
            }
            else if (ev == "reload")
            {
                int gen = _generation + 1;
                if (msg.ContainsKey("generation")) gen = ToInt(msg, "generation");
                string title = Str(msg, "title");
                Ui(() =>
                {
                    if (_deferNavigation) return;
                    _generation = gen;
                    if (!string.IsNullOrEmpty(title)) { _title = title; Text = title; }
                    AbortStale(gen);
                    try { if (_core != null) _core.Navigate(HostConfig.HomeUrl); } catch { }
                });
            }
            else if (ev == "title")
            {
                string title = Str(msg, "title");
                Ui(() =>
                {
                    if (!string.IsNullOrEmpty(title)) { _title = title; Text = title; }
                });
            }
            else if (ev == "close")
            {
                // Parent already decided to close: exit directly, no local prompt.
                Ui(() =>
                {
                    _allowClose = true;
                    try { Close(); } catch { }
                });
            }
            else if (ev == "nativeDialog")
            {
                Ui(() => ShowNativeDialog(msg));
            }
            else if (ev == "pickOpen")
            {
                // Parent asks the visible HostForm to own the native open dialog.
                // One modal dialog at a time: invalid ids and duplicates are ignored.
                int gen = ToInt(msg, "generation");
                int dialogId = ToInt(msg, "dialogId");
                if (dialogId > 0) Ui(() => ShowOwnedOpenDialog(gen, dialogId));
            }
            else if (ev == "confirmSwitch")
            {
                // Parent asks the visible HostForm to own the switch-model confirmation.
                // Invalid ids are ignored; a busy modal answers false from the UI thread
                // so the waiting parent is never left without a reply.
                int gen = ToInt(msg, "generation");
                int dialogId = ToInt(msg, "dialogId");
                object kindValue;
                bool reopen = msg.TryGetValue("kind", out kindValue)
                    && kindValue is string && (string)kindValue == "reopen";
                if (dialogId > 0) Ui(() => ShowOwnedSwitchConfirm(gen, dialogId, reopen));
            }
        }

        // The JSON reader represents integer literals as Int64. Do not coerce
        // booleans, decimals or strings into the id of a waiting request.
        private static long DialogNumber(Dictionary<string, object> msg, string key)
        {
            object value;
            return msg.TryGetValue(key, out value) && value is long ? (long)value : -1;
        }

        private bool CanShowDialog(long generation)
        {
            return !InvokeRequired && IsHandleCreated && !IsDisposed
                && !_shuttingDown && !_allowClose && generation == _generation;
        }

        private void ShowNativeDialog(Dictionary<string, object> msg)
        {
            long generation = DialogNumber(msg, "generation");
            long dialogId = DialogNumber(msg, "dialogId");
            bool ok = false;
            string file = "";
            if (dialogId > _lastNativeDialogId && CanShowDialog(generation)
                && !_pickOpenActive && !_switchConfirmActive && !_closeConfirmActive && !_nativeDialogActive)
            {
                _lastNativeDialogId = dialogId;
                _nativeDialogActive = true;
                try
                {
                    // A modal message loop can process a reload or close.
                    ok = RunNativeDialog(msg, out file) && CanShowDialog(generation);
                }
                catch { ok = false; }
                finally { _nativeDialogActive = false; }
            }

            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["event"] = "nativeDialogResult";
            reply["generation"] = generation;
            reply["dialogId"] = dialogId;
            reply["ok"] = ok;
            reply["file"] = ok ? file : "";
            SendLine(Json.Serialize(reply));
        }

        private static string DialogText(Dictionary<string, object> msg, string key)
        {
            object value;
            return msg.TryGetValue(key, out value) ? value as string : null;
        }

        private bool RunNativeDialog(Dictionary<string, object> msg, out string file)
        {
            file = "";
            string title = DialogText(msg, "title");
            string message = DialogText(msg, "message");
            if (title == null || message == null) return false;
            switch (DialogText(msg, "kind"))
            {
                case "saveNew":
                case "saveDemo":
                    using (SaveFileDialog dialog = new SaveFileDialog())
                    {
                        dialog.Title = title;
                        dialog.Filter = "JSON 模型|*.json|所有文件|*.*";
                        dialog.DefaultExt = "json";
                        dialog.AddExtension = true;
                        dialog.RestoreDirectory = true;
                        dialog.FileName = DialogText(msg, "defaultName") ?? "";
                        dialog.InitialDirectory = DialogText(msg, "initialDir") ?? "";
                        // Only select a candidate. Python rejects existing models and
                        // companions before exclusive creation; never offer to overwrite.
                        dialog.OverwritePrompt = false;
                        if (dialog.ShowDialog(this) != DialogResult.OK) return false;
                        file = dialog.FileName ?? "";
                        return !string.IsNullOrWhiteSpace(file);
                    }
                case "info":
                    return MessageBox.Show(this, message, title, MessageBoxButtons.OK,
                        MessageBoxIcon.Information) == DialogResult.OK;
                case "error":
                    return MessageBox.Show(this, message, title, MessageBoxButtons.OK,
                        MessageBoxIcon.Error) == DialogResult.OK;
                case "manual":
                    return ShowManual(title, message);
                case "importCopy":
                    return ShowImportCopy(title, message, DialogText(msg, "copyText"));
                default:
                    return false;
            }
        }

        private bool ShowImportCopy(string title, string message, string copyText)
        {
            if (string.IsNullOrWhiteSpace(copyText)) return false;
            try { Clipboard.SetText(copyText); }
            catch
            {
                MessageBox.Show(this, "已创建独立副本，但复制路径失败：" + copyText
                    + "。副本不含布局、自定义模块和版本绑定。", title,
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return false;
            }
            return MessageBox.Show(this, message, title, MessageBoxButtons.OK,
                MessageBoxIcon.Information) == DialogResult.OK;
        }

        private bool ShowManual(string title, string message)
        {
            using (Form dialog = new Form())
            {
                dialog.Text = title;
                dialog.StartPosition = FormStartPosition.CenterParent;
                dialog.ShowInTaskbar = false;
                dialog.Width = 820;
                dialog.Height = 640;
                dialog.Controls.Add(new TextBox()
                {
                    Dock = DockStyle.Fill,
                    Multiline = true,
                    ReadOnly = true,
                    ScrollBars = ScrollBars.Vertical,
                    Text = message.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", "\r\n")
                });
                dialog.Controls.Add(new Button
                {
                    Text = "关闭", Dock = DockStyle.Bottom, DialogResult = DialogResult.OK
                });
                return dialog.ShowDialog(this) == DialogResult.OK;
            }
        }

        /// <summary>
        /// Show the native "open model" picker owned by this HostForm on the UI
        /// thread and report exactly one pickedOpen result over the private pipe.
        /// The page never sees the path and cannot supply one. A cancelled,
        /// disposed or failed dialog reports an empty file; no always-on-top or
        /// global focus call is used - the owned ShowDialog is the only foreground action.
        /// </summary>
        private void ShowOwnedOpenDialog(int generation, int dialogId)
        {
            if (_pickOpenActive) return; // one modal dialog at a time; duplicates are ignored
            _pickOpenActive = true;
            string file = "";
            try
            {
                // Only the current generation of a live, non-closing host may show
                // the picker; stale or shutting-down requests keep the empty reply.
                if (!_nativeDialogActive && !_switchConfirmActive && !_closeConfirmActive
                    && !InvokeRequired && !IsDisposed && IsHandleCreated && !_shuttingDown && !_allowClose
                    && generation == _generation)
                {
                    using (OpenFileDialog dialog = new OpenFileDialog())
                    {
                        dialog.Title = "打开模型";
                        dialog.Filter = "JSON 模型|*.json|所有文件|*.*";
                        dialog.CheckFileExists = true;
                        dialog.Multiselect = false;
                        dialog.RestoreDirectory = true;
                        // Re-check after the modal loop: a reload/close may have
                        // changed host state or generation while the user chose.
                        if (dialog.ShowDialog(this) == DialogResult.OK
                            && !IsDisposed && IsHandleCreated && !_shuttingDown && !_allowClose
                            && generation == _generation)
                        {
                            file = dialog.FileName ?? "";
                        }
                    }
                }
            }
            catch
            {
                file = "";
            }
            finally
            {
                _pickOpenActive = false;
            }
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["event"] = "pickedOpen";
            reply["generation"] = generation;
            reply["dialogId"] = dialogId;
            reply["file"] = file;
            SendLine(Json.Serialize(reply));
        }

        /// <summary>
        /// Show the native "switch model" confirmation owned by this HostForm on
        /// the UI thread and report exactly one confirmedSwitch result over the
        /// private pipe. Only a live, current-generation host on its UI thread may
        /// show it; stale, closing, disposed or busy (another native modal) calls
        /// answer false at once instead of leaving the parent waiting. The reply
        /// carries no path and no always-on-top or global focus call is used.
        /// </summary>
        private void ShowOwnedSwitchConfirm(int generation, int dialogId, bool reopen)
        {
            if (_switchConfirmActive) return; // one confirmation at a time; duplicates are ignored
            if (_pickOpenActive || _closeConfirmActive || _nativeDialogActive)
            {
                // Another native modal owns the window: answer false immediately so
                // the waiting parent never blocks forever.
                SendSwitchConfirm(generation, dialogId, false);
                return;
            }
            _switchConfirmActive = true;
            bool confirmed = false;
            try
            {
                // Ui() calls back inline when the handle is gone: never show from a
                // destroyed/foreign thread. Stale generation or a closing host is No.
                if (!InvokeRequired && IsHandleCreated && !IsDisposed
                    && !_shuttingDown && !_allowClose && generation == _generation)
                {
                    DialogResult choice;
                    if (!reopen)
                    {
                        choice = MessageBox.Show(this,
                            "切换前请先在当前编辑窗口按 Ctrl+S 保存。\n"
                            + "若有尚未保存的修改，切换后将会丢失。\n\n"
                            + "确定要切换模型吗？",
                            "切换模型", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                            MessageBoxDefaultButton.Button2);
                    }
                    else
                    {
                        choice = MessageBox.Show(this,
                            "从磁盘重新读取当前模型？未保存的画布与布局修改将丢失。要保留本地修改，请取消并先按 Ctrl+S 保存。",
                            "重新打开当前模型", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                            MessageBoxDefaultButton.Button2);
                    }
                    // Re-check after the modal loop: a reload/close may have changed
                    // host state or generation while the user chose.
                    confirmed = choice == DialogResult.Yes
                        && !InvokeRequired && IsHandleCreated && !IsDisposed
                        && !_shuttingDown && !_allowClose && generation == _generation;
                }
            }
            catch
            {
                confirmed = false;
            }
            finally
            {
                _switchConfirmActive = false;
            }
            SendSwitchConfirm(generation, dialogId, confirmed);
        }

        private void SendSwitchConfirm(int generation, int dialogId, bool confirmed)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["event"] = "confirmedSwitch";
            reply["generation"] = generation;
            reply["dialogId"] = dialogId;
            reply["confirmed"] = confirmed;
            SendLine(Json.Serialize(reply));
        }

        private void AbortStale(int newGen)
        {
            List<PendingRequest> old = new List<PendingRequest>();
            lock (_pendingLock)
            {
                List<int> ids = new List<int>(_pending.Keys);
                foreach (int id in ids)
                {
                    PendingRequest p = _pending[id];
                    if (p.Generation < newGen)
                    {
                        old.Add(p);
                        _pending.Remove(id);
                    }
                }
            }
            foreach (PendingRequest p in old)
            {
                try { if (p.Tcs != null) p.Tcs.TrySetCanceled(); } catch { }
                TryComplete(p.Deferral);
            }
        }

        private void BeginShutdownFromEof()
        {
            if (_shuttingDown) return;
            _shuttingDown = true;
            try { if (_writeQueue != null) _writeQueue.CompleteAdding(); } catch { }
            Ui(() =>
            {
                _allowClose = true;
                try { Close(); } catch { }
                try { Application.Exit(); } catch { }
            });
        }

        private void Ui(Action a)
        {
            try
            {
                if (IsDisposed || !IsHandleCreated) { a(); return; }
                if (InvokeRequired) BeginInvoke(a);
                else a();
            }
            catch
            {
                try { a(); } catch { }
            }
        }

        // ---------------- web resources ----------------

        private async void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            CoreWebView2Deferral deferral = null;
            PendingRequest pending = null;
            try
            {
                CoreWebView2WebResourceRequest req = e.Request;
                string uri = req.Uri ?? "";
                Uri parsed;
                if (!Uri.TryCreate(uri, UriKind.Absolute, out parsed)
                    || !string.Equals(parsed.Scheme, "https", StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(parsed.Host, HostConfig.VirtualHost, StringComparison.OrdinalIgnoreCase)
                    || parsed.Port != 443
                    || !string.IsNullOrEmpty(parsed.UserInfo))
                {
                    deferral = e.GetDeferral();
                    RespondEmpty(e, 403, "Forbidden");
                    TryComplete(deferral);
                    return;
                }

                string path = parsed.AbsolutePath;
                bool isApi = path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase);
                bool isDoc = path == "/" || path.Equals("/index.html", StringComparison.OrdinalIgnoreCase);
                string ext = Path.GetExtension(path);
                bool isMjs = ext.Equals(".mjs", StringComparison.OrdinalIgnoreCase);
                bool isCss = ext.Equals(".css", StringComparison.OrdinalIgnoreCase);
                // The only on-disk static assets are module scripts and stylesheets; index.html is the
                // document and goes to Python for bridge injection, never read from disk here.
                bool isStaticAsset = !isApi && !isDoc && (isMjs || isCss);
                bool forwardToParent = isApi || isDoc;

                if (forwardToParent)
                {
                    // API calls and the homepage (Python bridge injects the file menu) both go over the pipe.
                    deferral = e.GetDeferral();

                    // Capture the page generation before any await: a reload during body read must not
                    // relabel an old document's PUT as the new generation.
                    int requestGeneration = _generation;

                    string method = req.Method ?? "GET";
                    string reqPath = parsed.PathAndQuery;
                    string bodyText = "";
                    if (req.Content != null)
                    {
                        using (StreamReader sr = new StreamReader(req.Content, new UTF8Encoding(false)))
                        {
                            bodyText = await sr.ReadToEndAsync();
                        }
                    }

                    // Model switched while the request body was being read: terminate the stale
                    // request locally with an empty 409; no old body to the new page, no network.
                    if (requestGeneration != _generation)
                    {
                        RespondEmpty(e, 409, "Conflict");
                        TryComplete(deferral);
                        return;
                    }

                    Dictionary<string, string> headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    try
                    {
                        foreach (KeyValuePair<string, string> hv in req.Headers)
                        {
                            if (hv.Key != null) headers[hv.Key] = hv.Value ?? "";
                        }
                    }
                    catch { }

                    // LocalTransport requires a Host header but WebResourceRequested does not guarantee one.
                    // The origin is already strictly validated (https + variai.invalid + port 443 + no userinfo);
                    // never overwrite a Host the request already provided. Origin and every other header are
                    // copied unchanged by the loop above, so the existing Origin/cross-origin checks remain.
                    if (!headers.ContainsKey("Host"))
                    {
                        headers["Host"] = parsed.Authority;
                    }

                    int id;
                    TaskCompletionSource<Dictionary<string, object>> tcs = new TaskCompletionSource<Dictionary<string, object>>();
                    lock (_pendingLock)
                    {
                        id = ++_nextId;
                        pending = new PendingRequest();
                        pending.Id = id;
                        pending.Generation = requestGeneration;
                        pending.Deferral = deferral;
                        pending.Tcs = tcs;
                        _pending[id] = pending;
                    }

                    SendLine(BuildRequestJson(id, requestGeneration, method, reqPath, headers, bodyText));

                    Dictionary<string, object> respMsg = await tcs.Task;

                    bool stale;
                    lock (_pendingLock)
                    {
                        stale = pending.Generation != _generation || !_pending.ContainsKey(id);
                        if (_pending.ContainsKey(id)) _pending.Remove(id);
                    }
                    if (stale)
                    {
                        // Late response from a pre-reload document: never backfill the new page.
                        // Empty 409 terminates the old request locally; no old body, no network fallback.
                        RespondEmpty(e, 409, "Conflict");
                        TryComplete(deferral);
                        return;
                    }

                    int status = 200;
                    if (respMsg != null && respMsg.ContainsKey("status")) status = ToInt(respMsg, "status");
                    string respBody = "";
                    if (respMsg != null && respMsg.ContainsKey("body")) respBody = Str(respMsg, "body");
                    Dictionary<string, object> respHeaders = null;
                    if (respMsg != null && respMsg.ContainsKey("headers"))
                        respHeaders = respMsg["headers"] as Dictionary<string, object>;

                    string defaultCt = isDoc ? HostConfig.HtmlMimeType : HostConfig.JsonMimeType;
                    MemoryStream stream = new MemoryStream(Encoding.UTF8.GetBytes(respBody ?? ""));
                    string headerString = BuildResponseHeaders(respHeaders, defaultCt);
                    CoreWebView2WebResourceResponse response = null;
                    try { response = _core.Environment.CreateWebResourceResponse(stream, status, ReasonPhrase(status), headerString); }
                    catch { response = null; }
                    if (response != null) e.Response = response;
                    else RespondEmpty(e, 502, "Bad Gateway");
                    TryComplete(deferral);
                }
                else if (isStaticAsset)
                {
                    // Same-origin static file (.mjs module/worker or .css stylesheet) from the assets
                    // folder. Extension is whitelisted (.mjs/.css); the resolved path must stay inside
                    // the assets root (traversal -> 403), missing file -> 404. Every path sets a response
                    // and completes the deferral, including exceptions.
                    deferral = e.GetDeferral();
                    try
                    {
                        string relPath = Uri.UnescapeDataString(parsed.AbsolutePath.TrimStart('/'));
                        string assetsFull = Path.GetFullPath(_assets);
                        string full = Path.GetFullPath(Path.Combine(assetsFull, relPath));
                        bool insideRoot = full.StartsWith(assetsFull + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
                        if (!insideRoot)
                        {
                            RespondEmpty(e, 403, "Forbidden");
                            TryComplete(deferral);
                            return;
                        }
                        if (!File.Exists(full))
                        {
                            RespondEmpty(e, 404, "Not Found");
                            TryComplete(deferral);
                            return;
                        }
                        string contentType = isCss ? HostConfig.CssMimeType : HostConfig.JsMimeType;
                        byte[] bytes = await Task.Run(delegate () { return File.ReadAllBytes(full); });
                        MemoryStream stream = new MemoryStream(bytes);
                        CoreWebView2WebResourceResponse response = _core.Environment.CreateWebResourceResponse(
                            stream, 200, "OK", "Content-Type: " + contentType + "\r\nCache-Control: no-cache");
                        if (response != null) e.Response = response;
                        else RespondEmpty(e, 500, "Internal Server Error");
                        TryComplete(deferral);
                    }
                    catch
                    {
                        RespondEmpty(e, 404, "Not Found");
                        TryComplete(deferral);
                    }
                }
                else
                {
                    // No virtual mapping: anything not piped (doc/api) or whitelisted (.mjs/.css) is
                    // explicitly refused rather than falling through to the network or leaking a deferral.
                    deferral = e.GetDeferral();
                    RespondEmpty(e, 404, "Not Found");
                    TryComplete(deferral);
                }
            }
            catch (OperationCanceledException)
            {
                if (pending != null) { lock (_pendingLock) { _pending.Remove(pending.Id); } }
                // Reload/navigation aborted this request: explicit empty 409, never fall through to network.
                RespondEmpty(e, 409, "Conflict");
                TryComplete(deferral);
            }
            catch (Exception)
            {
                if (pending != null) { lock (_pendingLock) { _pending.Remove(pending.Id); } }
                // Terminal local error response; RespondEmpty is best-effort and never throws, deferral always closed.
                RespondEmpty(e, 500, "Internal Server Error");
                TryComplete(deferral);
            }
        }

        // ---------------- user close: local unsaved-risk confirmation ----------------

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            base.OnFormClosing(e);
            if (_allowClose) return; // parent close event, EOF shutdown, or already confirmed
            if (_nativeDialogActive || _pickOpenActive || _switchConfirmActive || _closeConfirmActive)
            {
                e.Cancel = true;
                return;
            }

            // Local native confirmation only: no Python round-trip (the parent has no close RPC).
            // Default button is No so Enter/Escape cannot discard unsaved work. Yes closes and the
            // pipe then reaches EOF, where Python releases the model lock.
            // Mark the close confirmation as the active native modal so a switch
            // confirmation arriving meanwhile answers false instead of stacking.
            _closeConfirmActive = true;
            DialogResult r = DialogResult.No;
            try
            {
                r = MessageBox.Show(this,
                    "关闭前请确认已在 VariAI 中保存当前模型。\n未保存的修改将丢失，是否仍要关闭窗口？",
                    "VariAI", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
            }
            finally
            {
                _closeConfirmActive = false;
            }
            if (r == DialogResult.Yes)
            {
                _allowClose = true;
            }
            else
            {
                e.Cancel = true;
            }
        }

        // ---------------- helpers ----------------

        private static void TryComplete(CoreWebView2Deferral d)
        {
            if (d == null) return;
            try { d.Complete(); } catch { }
        }

        private void RespondEmpty(CoreWebView2WebResourceRequestedEventArgs e, int status, string reason)
        {
            try
            {
                MemoryStream stream = new MemoryStream(new byte[0]);
                CoreWebView2WebResourceResponse resp = _core.Environment.CreateWebResourceResponse(
                    stream, status, reason, "Content-Length: 0\r\n");
                e.Response = resp;
            }
            catch { }
        }

        private static string BuildRequestJson(int id, int gen, string method, string path,
            Dictionary<string, string> headers, string body)
        {
            Dictionary<string, object> o = new Dictionary<string, object>();
            o["id"] = id;
            o["generation"] = gen;
            // Host capability for the parent's open-model picker: a constant top-level
            // protocol fact, never derived from a web header/body or page-supplied path.
            o["ownedOpen"] = true;
            // Same host capability for the parent's switch-model confirmation: a
            // top-level constant, never taken from a web header/body.
            o["ownedSwitch"] = true;
            o["method"] = method;
            o["path"] = path;
            Dictionary<string, object> h = new Dictionary<string, object>();
            if (headers != null)
            {
                foreach (KeyValuePair<string, string> kv in headers)
                    h[kv.Key] = kv.Value ?? "";
            }
            o["headers"] = h;
            o["body"] = body ?? "";
            return Json.Serialize(o);
        }

        private static string BuildResponseHeaders(Dictionary<string, object> headers, string defaultContentType)
        {
            StringBuilder sb = new StringBuilder();
            bool hasContentType = false;
            HashSet<string> skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "content-length", "transfer-encoding", "connection", "content-encoding", "keep-alive"
            };
            if (headers != null)
            {
                foreach (KeyValuePair<string, object> kv in headers)
                {
                    if (string.IsNullOrEmpty(kv.Key)) continue;
                    if (skip.Contains(kv.Key)) continue;
                    string val = HeaderValueToString(kv.Value);
                    if (val == null) continue;
                    if (kv.Key.Equals("Content-Type", StringComparison.OrdinalIgnoreCase)) hasContentType = true;
                    sb.Append(kv.Key).Append(": ").Append(val).Append("\r\n");
                }
            }
            if (!hasContentType) sb.Append("Content-Type: ").Append(defaultContentType).Append("\r\n");
            return sb.ToString();
        }

        private static string HeaderValueToString(object v)
        {
            if (v == null) return null;
            IEnumerable list = v as IEnumerable;
            if (list != null && !(v is string))
            {
                List<string> parts = new List<string>();
                foreach (object o in list)
                    if (o != null) parts.Add(Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture));
                return string.Join(", ", parts.ToArray());
            }
            return Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture);
        }

        private static string ReasonPhrase(int status)
        {
            switch (status)
            {
                case 200: return "OK";
                case 201: return "Created";
                case 204: return "No Content";
                case 301: return "Moved Permanently";
                case 302: return "Found";
                case 304: return "Not Modified";
                case 400: return "Bad Request";
                case 401: return "Unauthorized";
                case 403: return "Forbidden";
                case 404: return "Not Found";
                case 405: return "Method Not Allowed";
                case 409: return "Conflict";
                case 413: return "Payload Too Large";
                case 500: return "Internal Server Error";
                case 501: return "Not Implemented";
                case 503: return "Service Unavailable";
                default: return "OK";
            }
        }

        private static int ToInt(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return 0;
            try { return Convert.ToInt32(v, System.Globalization.CultureInfo.InvariantCulture); }
            catch
            {
                int r;
                return int.TryParse(Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture),
                    System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out r) ? r : 0;
            }
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return "";
            return Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture) ?? "";
        }

        private static bool ToBool(Dictionary<string, object> d, string key)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return false;
            if (v is bool) return (bool)v;
            string s = Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture).Trim().ToLowerInvariant();
            return s == "true" || s == "1" || s == "yes";
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            string assets = null;
            string profile = null;
            bool deferNavigation = false;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--assets" && i + 1 < args.Length) { assets = args[++i]; }
                else if (a == "--profile" && i + 1 < args.Length) { profile = args[++i]; }
                else if (a == "--defer-navigation") { deferNavigation = true; }
                else if (a != null && a.StartsWith("--assets=", StringComparison.Ordinal)) { assets = a.Substring("--assets=".Length); }
                else if (a != null && a.StartsWith("--profile=", StringComparison.Ordinal)) { profile = a.Substring("--profile=".Length); }
            }

            if (string.IsNullOrEmpty(assets) || string.IsNullOrEmpty(profile)
                || !Directory.Exists(assets) || !File.Exists(Path.Combine(assets, "index.html")))
            {
                Environment.Exit(2);
            }
            try { Directory.CreateDirectory(profile); }
            catch { Environment.Exit(2); }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            HostForm form;
            try { form = new HostForm(Path.GetFullPath(assets), Path.GetFullPath(profile), deferNavigation); }
            catch (Exception ex)
            {
                try
                {
                    MessageBox.Show(
                        "VariAI 原生窗口启动失败。\n请检查 WebView2 Runtime 与程序完整性。\n\n" + ex.Message,
                        "VariAI", MessageBoxButtons.OK, MessageBoxIcon.Error, MessageBoxDefaultButton.Button1);
                }
                catch { }
                Environment.Exit(3);
                return;
            }

            Application.Run(form);
        }
    }
}
