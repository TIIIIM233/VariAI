"""Contract and isolated compile tests for the console-free GUI bootstrap (task-198).

These tests never start VariAI.exe, the CLI, the native host, a browser or a
service, and never read an example model, user library, installed skill or dist.
They read desktop/webview/QuietStart.cs, assert the launch/safety contract from
the task, and (when the framework csc.exe is present) compile it into a unique
temporary directory with only /r:System.Windows.Forms.dll. The compiled EXE is
only inspected (PE machine/subsystem), never run.
"""
from __future__ import annotations

import os
import re
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEBVIEW_DIR = ROOT / "desktop" / "webview"
CS_PATH = WEBVIEW_DIR / "QuietStart.cs"
CSC_EXE = Path(r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe")

CLI_COMMANDS = ("check", "library", "serve", "self-test", "--help", "-h", "/?")


def _mask_csharp(source: str) -> str:
    """Blank out comments, string/char contents, keeping offsets and braces."""
    out = []
    i = 0
    n = len(source)
    while i < n:
        c = source[i]
        if c == "/" and i + 1 < n and source[i + 1] == "/":
            j = source.find("\n", i)
            j = n if j == -1 else j
            out.append(" " * (j - i))
            i = j
            continue
        if c == "/" and i + 1 < n and source[i + 1] == "*":
            j = source.find("*/", i + 2)
            j = n if j == -1 else j + 2
            out.append("".join(ch if ch == "\n" else " " for ch in source[i:j]))
            i = j
            continue
        if c == "@" and i + 1 < n and source[i + 1] == '"':
            j = i + 2
            while j < n:
                if source[j] == '"':
                    if j + 1 < n and source[j + 1] == '"':
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            out.append('"' + " " * max(0, j - i - 2) + '"')
            i = j
            continue
        if c in ('"', "'"):
            quote = c
            j = i + 1
            while j < n:
                if source[j] == "\\":
                    j += 2
                    continue
                if source[j] == quote:
                    j += 1
                    break
                j += 1
            out.append(quote + " " * max(0, j - i - 2) + quote)
            i = j
            continue
        out.append(c)
        i += 1
    return "".join(out)


def _method(src: str, masked: str, name: str):
    """Return (raw_body, masked_body) of a static method body by brace matching."""
    pattern = re.compile(
        r"(?:private|internal|public)\s+static\s+[\w\.]+(?:\[\])?\s+"
        + re.escape(name) + r"\s*\(")
    match = pattern.search(masked)
    if match is None:
        raise AssertionError("missing static method: " + name)
    open_at = masked.find("{", match.end())
    if open_at == -1:
        raise AssertionError("missing method body: " + name)
    depth = 0
    i = open_at
    while i < len(masked):
        if masked[i] == "{":
            depth += 1
        elif masked[i] == "}":
            depth -= 1
            if depth == 0:
                return src[open_at + 1:i], masked[open_at + 1:i]
        i += 1
    raise AssertionError("unbalanced method body: " + name)


class QuietStartSourceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.exists = CS_PATH.is_file()
        cls.raw = CS_PATH.read_text(encoding="utf-8-sig") if cls.exists else ""
        cls.code = _mask_csharp(cls.raw) if cls.exists else ""

    def _body(self, name):
        return _method(self.raw, self.code, name)

    def test_01_source_present_and_pure_source_tree(self):
        self.assertTrue(self.exists, "missing desktop/webview/QuietStart.cs")
        for name in ("Window.cs", "Window.manifest", "QuietStart.cs"):
            self.assertTrue((WEBVIEW_DIR / name).is_file(), "missing " + name)
        artifacts = sorted(
            p.name for p in WEBVIEW_DIR.iterdir()
            if p.is_file() and p.suffix.lower() in {".exe", ".dll", ".pdb", ".obj", ".lib", ".exp"}
        )
        self.assertEqual(artifacts, [], "source tree must not contain build outputs")

    def test_02_winexe_entry_and_winforms_only(self):
        self.assertTrue(self.exists)
        self.assertIn("[STAThread]", self.raw)
        self.assertRegex(self.code, r"static\s+int\s+Main\s*\(\s*string\[\]\s+args\s*\)")
        self.assertIn("using System.Windows.Forms;", self.raw)
        self.assertIn("MessageBox.Show", self.raw)
        self.assertIn("namespace VariAI.Desktop.Bootstrap", self.raw)
        self.assertIn("QuietStartProgram", self.raw)
        for forbidden in ("System.Diagnostics.Process", "using System.Diagnostics;", "using System.Linq;"):
            self.assertNotIn(forbidden, self.raw)

    def test_03_cli_path_is_own_basename_plus_dot_cli_exe(self):
        self.assertTrue(self.exists)
        body, _ = self._body("ResolveCliPath")
        self.assertIn("Assembly.GetExecutingAssembly().Location", body)
        self.assertIn("Path.GetFileNameWithoutExtension", body)
        self.assertIn("Path.GetDirectoryName", body)
        self.assertIn("Path.Combine", body)
        self.assertIn('".CLI.exe"', body)
        self.assertIn("Environment.GetCommandLineArgs()[0]", body)
        self.assertIn("Path.GetFullPath", body)
        # No hardcoded product or CLI file names: custom --name must keep working.
        self.assertNotIn('"VariAI.CLI.exe"', self.raw)
        self.assertNotIn('"VariAI.exe"', self.raw)
        self.assertNotIn("VariAI.CLI.exe", self.code)
        self.assertNotIn("VariAI.exe", self.code)

    def test_04_explicit_cli_commands_use_exact_ordinal_routing(self):
        self.assertTrue(self.exists)
        self.assertIn("internal static readonly string[] CliCommands", self.raw)
        for token in CLI_COMMANDS:
            self.assertIn('"' + token + '"', self.raw)
        table = re.search(
            r"internal\s+static\s+readonly\s+string\[\]\s+CliCommands\s*=\s*\{([^}]*)\}",
            self.code,
        )
        self.assertIsNotNone(table, "missing CliCommands table")
        quotes = [i for i, ch in enumerate(table.group(1)) if ch == '"']
        self.assertEqual(len(quotes) % 2, 0, "unbalanced string literal in CliCommands table")
        base = table.start(1)
        table_tokens = [
            self.raw[base + quotes[i] + 1:base + quotes[i + 1]]
            for i in range(0, len(quotes), 2)
        ]
        self.assertCountEqual(table_tokens, CLI_COMMANDS,
                              "CliCommands table must list exactly the CLI command tokens")
        body, masked = self._body("IsCliCommand")
        self.assertIn("args.Length", masked)
        self.assertIn("string.Equals", masked)
        self.assertIn("StringComparison.Ordinal", masked)
        self.assertNotIn("StartsWith", masked)
        self.assertNotIn("ToLower", masked)
        self.assertNotIn("Contains", masked)
        main_body, _ = self._body("Main")
        self.assertIn("IsCliCommand(args)", main_body)
        self.assertIn("RunCli(", main_body)
        self.assertIn("RunGui(", main_body)

    def test_05_gui_never_attaches_console_and_always_uses_create_no_window(self):
        self.assertTrue(self.exists)
        self.assertRegex(self.code, r"CreateNoWindow\s*=\s*0x08000000")
        gui, gui_masked = self._body("RunGui")
        self.assertIn("CreateNoWindow", gui_masked)
        self.assertNotIn("AttachConsole", gui_masked)
        self.assertNotIn("SetConsoleCtrlHandler", gui_masked)
        self.assertNotIn("AllocConsole", gui_masked)
        self.assertNotIn("CreateNewConsole", gui_masked)
        # Never inherit the caller's console/pipe handles in GUI mode: NUL handles only.
        self.assertIn("OpenNulHandle", gui_masked)
        self.assertNotIn("MakeStandardHandle", gui_masked)
        self.assertNotIn("GetStdHandle", gui_masked)
        self.assertNotIn("DuplicateInheritable", gui_masked)
        cli, cli_masked = self._body("RunCli")
        self.assertIn("AttachConsole", cli_masked)
        self.assertIn("AttachParentProcess", cli_masked)
        self.assertRegex(cli_masked, r"attached\s*\?\s*0u?\s*:\s*CreateNoWindow")

    def test_06_cli_redirected_stdio_is_inherited_and_child_exit_code_is_returned(self):
        self.assertTrue(self.exists)
        cli, cli_masked = self._body("RunCli")
        for token in ("StartfUseStdHandles", "StdInputHandle", "StdOutputHandle", "StdErrorHandle"):
            self.assertIn(token, cli_masked)
        self.assertIn("MakeStandardHandle", cli_masked)
        self.assertIn("Spawn(", cli_masked)
        self.assertIn("WaitForChild", cli_masked)
        helper, helper_masked = self._body("DuplicateInheritable")
        self.assertIn("DuplicateHandle", helper_masked)
        self.assertIn("true", helper_masked)
        self.assertIn("DuplicateSameAccess", helper_masked)
        self.assertRegex(self.code, r"DuplicateSameAccess\s*=\s*0x00000002")
        wait, wait_masked = self._body("WaitForChild")
        self.assertIn("WaitForSingleObject", wait_masked)
        self.assertIn("Infinite", wait_masked)
        self.assertIn("GetExitCodeProcess", wait_masked)
        self.assertIn("return", wait_masked)
        self.assertNotIn("Thread.Sleep", self.code)
        spawn, spawn_masked = self._body("Spawn")
        self.assertIn("CreateProcessW", spawn_masked)
        self.assertIn("inheritHandles", spawn_masked)
        self.assertIn("creationFlags", spawn_masked)
        self.assertIn("GetLastWin32Error", spawn_masked)

    def test_07_no_shell_no_stdout_logging_no_stdout_writes(self):
        self.assertTrue(self.exists)
        for forbidden in ("cmd.exe", "cmd /c", "powershell", "ShellExecute", "UseShellExecute",
                          "Process.Start", "RedirectStandardOutput", "RedirectStandardError",
                          "RedirectStandardInput", "Console.WriteLine", "Console.Write(",
                          "Console.Out", "Console.OpenStandardOutput", "startinfo"):
            self.assertNotIn(forbidden, self.code, "bootstrap must not use " + forbidden)
        error, error_masked = self._body("WriteError")
        self.assertIn("StdErrorHandle", error_masked)
        self.assertIn("WriteFile", error_masked)
        self.assertIn("WriteConsoleW", error_masked)
        self.assertNotIn("StdOutputHandle", error_masked)
        self.assertNotIn("Console.Write", error_masked)
        main, main_masked = self._body("Main")
        self.assertNotIn("Console.Write", main_masked)
        self.assertNotIn("STD_OUTPUT_HANDLE", main_masked)
        self.assertNotIn("MessageBox", main_masked)
        self.assertIn("return 2", main_masked)

    def test_08_gui_dialog_only_on_gui_startup_failure_with_test_hook(self):
        self.assertTrue(self.exists)
        dialog, dialog_masked = self._body("ShowGuiStartupError")
        self.assertIn("MessageBox.Show", dialog)
        self.assertIn("无法启动", dialog)
        self.assertIn("VARIAI_QUIET_START_NO_DIALOG", self.raw)
        self.assertIn("NoDialogEnv", dialog)
        self.assertIn('"1"', dialog)
        self.assertIn("MessageBoxButtons.OK", dialog)
        self.assertIn("MessageBoxIcon.Error", dialog)
        # Every MessageBox.Show call lives in ShowGuiStartupError; every caller lives in RunGui.
        self.assertEqual(self.raw.count("MessageBox.Show"), 1)
        gui, gui_masked = self._body("RunGui")
        self.assertIn("ShowGuiStartupError(", gui_masked)
        for name in ("RunCli", "Main", "Spawn", "WaitForChild", "WriteError"):
            body, masked = self._body(name)
            self.assertNotIn("ShowGuiStartupError", masked, name + " must not show a dialog")
            self.assertNotIn("MessageBox", masked, name + " must not show a dialog")
        callers = [m.start() for m in re.finditer(r"ShowGuiStartupError\s*\(", self.code)]
        ranges = []
        for name in ("RunGui", "ShowGuiStartupError"):
            match = re.search(r"(?:private|internal|public)\s+static\s+[\w\.]+\s+" + name + r"\s*\(", self.code)
            self.assertIsNotNone(match, name)
            open_at = self.code.find("{", match.end())
            depth = 0
            end = open_at
            while end < len(self.code):
                if self.code[end] == "{":
                    depth += 1
                elif self.code[end] == "}":
                    depth -= 1
                    if depth == 0:
                        break
                end += 1
            ranges.append((match.start(), end + 1))
        for pos in callers:
            self.assertTrue(any(a <= pos < b for a, b in ranges), "dialog call outside GUI error path")
        self.assertIn("File.Exists", gui_masked)
        self.assertIn("ShowGuiStartupError", gui_masked)
        self.assertIn("error", gui_masked.lower())

    def test_09_cli_startup_failure_reports_stderr_only_and_returns_2(self):
        self.assertTrue(self.exists)
        cli, cli_masked = self._body("RunCli")
        self.assertIn("File.Exists", cli_masked)
        self.assertGreaterEqual(cli_masked.count("WriteError("), 2, "missing-file and spawn-failure must write stderr")
        self.assertIn("return 2", cli_masked)
        self.assertNotIn("MessageBox", cli_masked)
        self.assertNotIn("ShowGuiStartupError", cli_masked)
        self.assertNotIn("WriteError", self._body("RunGui")[1])
        body, masked = self._body("WriteError")
        self.assertIn("UTF8Encoding(false)", self.raw)
        self.assertIn("Utf8NoBom.GetBytes", body)
        self.assertIn("GetConsoleMode", masked)

    def test_10_arguments_are_requoted_losslessly_and_cwd_env_preserved(self):
        self.assertTrue(self.exists)
        quote, quote_masked = self._body("QuoteArgument")
        self.assertIn("'\\\\'", quote)
        self.assertIn("'\"'", quote)
        self.assertIn("backslashes * 2 + 1", quote)
        self.assertIn("backslashes * 2", quote)
        self.assertIn('return "\\"\\"";', quote)
        self.assertIn("char", quote_masked)
        build, build_masked = self._body("BuildCommandLine")
        self.assertIn("QuoteArgument", build_masked)
        self.assertIn("args.Length", build_masked)
        # Spawn keeps lpApplicationName=cliPath, inherits cwd/env (null/zero), never sets cwd/env.
        spawn, spawn_masked = self._body("Spawn")
        self.assertIn("CreateProcessW", spawn_masked)
        self.assertRegex(spawn_masked, r"CreateProcessW\([^;]*IntPtr\.Zero[^;]*null", "cwd must be null (inherit) and env inherited")
        for forbidden in ("SetCurrentDirectory", "Environment.SetEnvironmentVariable", "Environment.CurrentDirectory"):
            self.assertNotIn(forbidden, self.code)
        self.assertNotIn("UseShellExecute", self.code)

    def test_11_no_process_probing_killing_or_console_creation(self):
        self.assertTrue(self.exists)
        for forbidden in ("GetProcesses", "GetProcessById", "Process.GetCurrentProcess", ".Kill(",
                          "taskkill", "Stop-Process", "netstat", "Get-NetTCPConnection",
                          "AllocConsole", "FreeConsole", "CreateNewConsole", "CREATE_NEW_CONSOLE",
                          "GetFiles", "EnumerateFiles", "EnumerateDirectories", "Directory.Get",
                          "ManagementObjectSearcher", "WMI", "FindWindow", "ShowWindow(", "ShowWindowAsync",
                          "SetForegroundWindow", "SendMessage", "PostMessage"):
            self.assertNotIn(forbidden, self.code, "bootstrap must not use " + forbidden)
        self.assertIn("CreateNoWindow", self.code)
        self.assertNotIn("while", self.code, "no polling loops in the launcher")
        self.assertNotIn("TerminateProcess", self.code)

    def test_13_gui_returns_immediately_without_waiting_for_child(self):
        self.assertTrue(self.exists)
        gui, gui_masked = self._body("RunGui")
        self.assertNotIn("WaitForChild", gui_masked, "GUI must not keep the .NET bootstrap alive")
        self.assertIn("CloseIfValid(hProcess)", gui_masked)
        self.assertRegex(gui_masked, r"CloseIfValid\(hProcess\);\s*return 0;")
        self.assertNotIn(".Kill(", gui_masked)
        self.assertNotIn("TerminateProcess", self.code)
        cli, cli_masked = self._body("RunCli")
        self.assertIn("WaitForChild", cli_masked, "CLI must wait and return the child exit code")
        wait, wait_masked = self._body("WaitForChild")
        self.assertIn("CloseHandle", wait_masked)

    def test_12_csc_winexe_x64_compile_and_pe_subsystem(self):
        self.assertTrue(self.exists)
        if not CSC_EXE.is_file():
            self.skipTest("framework csc.exe not available")
        with tempfile.TemporaryDirectory(prefix="variai-qstart-build-") as td:
            out_exe = Path(td) / "QuietStartProbe.exe"
            argv = [
                str(CSC_EXE), "/nologo", "/target:winexe", "/platform:x64",
                "/out:" + str(out_exe),
                "/r:System.Windows.Forms.dll",
                str(CS_PATH),
            ]
            # Isolated profile/library paths only for this compile; never mutate os.environ.
            env_root = Path(td) / "env"
            (env_root / "localappdata").mkdir(parents=True, exist_ok=True)
            (env_root / "library").mkdir(parents=True, exist_ok=True)
            env = dict(os.environ)
            env["LOCALAPPDATA"] = str(env_root / "localappdata")
            env["VARI_AI_LIBRARY_DIR"] = str(env_root / "library")
            proc = subprocess.run(
                argv, cwd=td, env=env, capture_output=True, text=True, timeout=120,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            self.assertEqual(proc.returncode, 0, (proc.stdout or "") + (proc.stderr or ""))
            self.assertFalse(proc.stderr.strip(), proc.stderr)
            self.assertTrue(out_exe.is_file())
            data = out_exe.read_bytes()
            self.assertGreater(len(data), 1024)
            self.assertEqual(data[:2], b"MZ")
            pe = struct.unpack_from("<I", data, 0x3C)[0]
            self.assertEqual(data[pe:pe + 4], b"PE\x00\x00")
            machine = struct.unpack_from("<H", data, pe + 4)[0]
            self.assertEqual(machine, 0x8664, "must be an x64 PE")
            opt = pe + 24
            self.assertEqual(struct.unpack_from("<H", data, opt)[0], 0x20B, "PE32+")
            subsystem = struct.unpack_from("<H", data, opt + 68)[0]
            self.assertEqual(subsystem, 2, "winexe must be IMAGE_SUBSYSTEM_WINDOWS_GUI (no console)")
            # Compilation only wrote into the unique temp dir (probe + isolated env dirs).
            self.assertEqual(sorted(p.name for p in Path(td).iterdir()), ["QuietStartProbe.exe", "env"])
        self.assertEqual(
            sorted(p.name for p in WEBVIEW_DIR.iterdir() if p.is_file() and p.suffix.lower() in {".exe", ".dll", ".pdb", ".obj", ".lib", ".exp"}),
            [],
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
