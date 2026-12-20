// QuietStart.cs - console-free GUI bootstrap for the VariAI portable root (task-198).
//
// The portable root <name>.exe is this small C# 5 WinExe (winexe / x64). It never
// allocates or attaches a console in GUI mode and never goes through cmd.exe or
// ShellExecute. It locates the sibling PyInstaller CLI as <own basename>.CLI.exe
// in its own directory (no hardcoded product name, so a custom --name keeps
// working) and starts it with CreateProcessW:
//   - explicit check/library/serve/self-test or an exact first-argument help
//     token (--help, -h, /?) -> transparent CLI pass-through:
//     the script-redirected stdin/stdout/stderr handles are duplicated as
//     inheritable handles and handed over via STARTF_USESTDHANDLES; cwd/env are
//     inherited; the bootstrap waits and exits with the child exit code, writes
//     no stdout bytes and never shows a dialog. With a parent console it attaches
//     to that console (so Ctrl+C reaches the child) and ignores Ctrl+C/Break
//     itself while waiting. With no parent console it uses CREATE_NO_WINDOW so
//     no extra console window is created.
//   - everything else (double-click, dragged .json, unknown args) -> GUI mode:
//     CREATE_NO_WINDOW with only NUL standard handles (so Python still has
//     writable sys.stderr for its own Chinese error box); no console is created,
//     cwd/env are inherited. After a successful spawn the bootstrap closes its
//     own process handle and returns 0 immediately: it never waits for, signals
//     or terminates the GUI child, so no extra .NET process lingers. Only a
//     missing CLI executable or a failed CreateProcess shows a Chinese MessageBox.
//
// The bootstrap never enumerates, probes, signals or kills other processes, does
// no directory scans, uses no polling/sleep, and adds no log lines to stdout.
using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace VariAI.Desktop.Bootstrap
{
    internal static class QuietStartProgram
    {
        internal static readonly string[] CliCommands = { "check", "library", "serve", "self-test", "--help", "-h", "/?" };

        private const int StdInputHandle = -10;
        private const int StdOutputHandle = -11;
        private const int StdErrorHandle = -12;
        private const uint AttachParentProcess = 0xFFFFFFFF;
        private const uint CreateNoWindow = 0x08000000;
        private const uint Infinite = 0xFFFFFFFF;
        private const uint DuplicateSameAccess = 0x00000002;
        private const uint GenericRead = 0x80000000;
        private const uint GenericWrite = 0x40000000;
        private const uint FileShareRead = 0x00000001;
        private const uint FileShareWrite = 0x00000002;
        private const uint OpenExisting = 3;
        private const int StartfUseStdHandles = 0x00000100;
        private const string NoDialogEnv = "VARIAI_QUIET_START_NO_DIALOG";

        private static readonly IntPtr InvalidHandle = new IntPtr(-1);
        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);
        private static readonly ConsoleCtrlDelegate CtrlDelegate = IgnoreConsoleControl;

        [STAThread]
        private static int Main(string[] args)
        {
            if (IsCliCommand(args))
            {
                try
                {
                    return RunCli(args);
                }
                catch (Exception ex)
                {
                    WriteError("VariAI 启动失败：" + ex.GetType().Name + ": " + ex.Message);
                    return 2;
                }
            }
            try
            {
                return RunGui(args);
            }
            catch
            {
                // Last-resort guard: never let the CLR show its own unhandled-exception dialog.
                return 2;
            }
        }

        // The CLI lives next to this executable and keeps the PyInstaller onedir layout;
        // the bootloader resolves _internal from the CLI executable directory, not cwd.
        private static string ResolveCliPath()
        {
            string self = Assembly.GetExecutingAssembly().Location;
            if (string.IsNullOrEmpty(self))
            {
                self = Path.GetFullPath(Environment.GetCommandLineArgs()[0]);
            }
            string directory = Path.GetDirectoryName(self);
            string stem = Path.GetFileNameWithoutExtension(self);
            return Path.Combine(directory, stem + ".CLI.exe");
        }

        // Mirrors launcher._dispatch: only these exact, case-sensitive first tokens are CLI;
        // the help aliases are explicit table entries, never prefix or wildcard matches.
        private static bool IsCliCommand(string[] args)
        {
            if (args == null || args.Length == 0) return false;
            string first = args[0];
            for (int i = 0; i < CliCommands.Length; i++)
            {
                if (string.Equals(first, CliCommands[i], StringComparison.Ordinal)) return true;
            }
            return false;
        }

        // Explicit CLI pass-through for scripts and agents; never shows a MessageBox.
        private static int RunCli(string[] args)
        {
            bool attached = GetConsoleWindow() != IntPtr.Zero;
            if (!attached) attached = AttachConsole(AttachParentProcess);
            if (attached) SetConsoleCtrlHandler(CtrlDelegate, true);

            IntPtr hIn = IntPtr.Zero;
            IntPtr hOut = IntPtr.Zero;
            IntPtr hErr = IntPtr.Zero;
            try
            {
                string cliPath;
                try
                {
                    cliPath = ResolveCliPath();
                }
                catch (Exception ex)
                {
                    WriteError("无法定位同目录的命令行程序：" + ex.Message);
                    return 2;
                }
                if (!File.Exists(cliPath))
                {
                    WriteError("找不到同目录的命令行程序：" + cliPath + "。请保留完整的便携文件夹，不要只复制本程序。");
                    return 2;
                }

                hIn = MakeStandardHandle(StdInputHandle, false, "CONIN$", attached);
                hOut = MakeStandardHandle(StdOutputHandle, true, "CONOUT$", attached);
                hErr = MakeStandardHandle(StdErrorHandle, true, "CONOUT$", attached);

                STARTUPINFO si = NewStartupInfo();
                si.dwFlags = StartfUseStdHandles;
                si.hStdInput = hIn;
                si.hStdOutput = hOut;
                si.hStdError = hErr;

                // Parent console: let the child share it (Ctrl+C reaches it). No console:
                // CREATE_NO_WINDOW so redirected scripts never get an extra console window.
                uint flags = attached ? 0u : CreateNoWindow;
                IntPtr hProcess;
                int errorCode;
                if (!Spawn(cliPath, args, flags, true, si, out hProcess, out errorCode))
                {
                    WriteError("无法启动同目录的命令行程序：" + cliPath + "（Windows 错误 " + errorCode + "）。请确认文件完整且未被拦截。");
                    return 2;
                }
                return WaitForChild(hProcess);
            }
            finally
            {
                CloseIfValid(hIn);
                CloseIfValid(hOut);
                CloseIfValid(hErr);
            }
        }

        // Double-click / drag-and-drop: console-free GUI launch; only spawn failures inform the user.
        private static int RunGui(string[] args)
        {
            string cliPath = null;
            IntPtr hIn = IntPtr.Zero;
            IntPtr hOut = IntPtr.Zero;
            IntPtr hErr = IntPtr.Zero;
            try
            {
                cliPath = ResolveCliPath();
                if (!File.Exists(cliPath))
                {
                    ShowGuiStartupError("找不到同目录的命令行程序：\r\n" + cliPath + "\r\n\r\n请把整个便携文件夹完整解压（不要只复制本程序），并保持两个程序在同一目录。", cliPath);
                    return 2;
                }

                // NUL handles keep Python stdio writable (its own Chinese error box can run),
                // while CREATE_NO_WINDOW guarantees that no console is ever created.
                hIn = OpenNulHandle(true);
                hOut = OpenNulHandle(false);
                hErr = OpenNulHandle(false);

                STARTUPINFO si = NewStartupInfo();
                si.dwFlags = StartfUseStdHandles;
                si.hStdInput = hIn;
                si.hStdOutput = hOut;
                si.hStdError = hErr;
                bool inheritHandles = hIn != IntPtr.Zero && hOut != IntPtr.Zero && hErr != IntPtr.Zero;
                if (!inheritHandles)
                {
                    // Degrade safely if NUL handles could not be opened: inherit nothing at all.
                    si.dwFlags = 0;
                    si.hStdInput = IntPtr.Zero;
                    si.hStdOutput = IntPtr.Zero;
                    si.hStdError = IntPtr.Zero;
                }

                IntPtr hProcess;
                int errorCode;
                if (!Spawn(cliPath, args, CreateNoWindow, inheritHandles, si, out hProcess, out errorCode))
                {
                    ShowGuiStartupError("无法启动同目录的命令行程序：\r\n" + cliPath + "\r\nWindows 错误 " + errorCode + "。\r\n请确认文件完整、未被安全软件拦截，然后重试。", cliPath);
                    return 2;
                }

                // Fire-and-forget GUI: never wait for or terminate the child; only close
                // the process handle this bootstrap owns so no extra .NET process lingers.
                CloseIfValid(hProcess);
                return 0;
            }
            catch (Exception ex)
            {
                ShowGuiStartupError("启动时发生意外错误：" + ex.GetType().Name + ": " + ex.Message, cliPath);
                return 2;
            }
            finally
            {
                CloseIfValid(hIn);
                CloseIfValid(hOut);
                CloseIfValid(hErr);
            }
        }

        // Standard handle -> inheritable duplicate. Redirected script pipes are preserved
        // byte-for-byte; an attached console falls back to CONIN$/CONOUT$, else NUL.
        private static IntPtr MakeStandardHandle(int stdId, bool output, string consoleName, bool attached)
        {
            IntPtr inherited = DuplicateInheritable(GetStdHandle(stdId));
            if (inherited != IntPtr.Zero) return inherited;
            if (attached)
            {
                IntPtr console = CreateFileW(consoleName, GenericRead | GenericWrite, FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
                inherited = DuplicateInheritable(console);
                CloseIfValid(console);
                if (inherited != IntPtr.Zero) return inherited;
            }
            return OpenNulHandle(!output);
        }

        private static IntPtr DuplicateInheritable(IntPtr source)
        {
            if (source == IntPtr.Zero || source == InvalidHandle) return IntPtr.Zero;
            IntPtr duplicate;
            bool ok = DuplicateHandle(
                GetCurrentProcess(), source, GetCurrentProcess(),
                out duplicate, 0, true, DuplicateSameAccess);
            if (!ok) return IntPtr.Zero;
            return duplicate;
        }

        private static IntPtr OpenNulHandle(bool forRead)
        {
            uint access = forRead ? GenericRead : GenericWrite;
            IntPtr raw = CreateFileW("NUL", access, FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
            IntPtr inherited = DuplicateInheritable(raw);
            CloseIfValid(raw);
            return inherited;
        }

        private static void CloseIfValid(IntPtr handle)
        {
            if (handle != IntPtr.Zero && handle != InvalidHandle) CloseHandle(handle);
        }

        // Quote one argv element with the CommandLineToArgvW/CRT rules: backslashes before
        // a quote and trailing backslashes are doubled, embedded quotes are escaped.
        internal static string QuoteArgument(string arg)
        {
            if (arg == null) arg = "";
            if (arg.Length == 0) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes) return arg;
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                    continue;
                }
                if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                    continue;
                }
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        internal static string BuildCommandLine(string exePath, string[] args)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append(QuoteArgument(exePath));
            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    sb.Append(' ');
                    sb.Append(QuoteArgument(args[i]));
                }
            }
            return sb.ToString();
        }

        // CreateProcessW directly: no shell, no cmd.exe, no UseShellExecute. cwd (null) and
        // the environment block (zero) are inherited, so relative model paths keep working.
        private static bool Spawn(string cliPath, string[] args, uint creationFlags, bool inheritHandles, STARTUPINFO startupInfo, out IntPtr hProcess, out int errorCode)
        {
            string commandLine = BuildCommandLine(cliPath, args);
            StringBuilder mutableCommandLine = new StringBuilder(commandLine);
            PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
            bool ok = CreateProcessW(
                cliPath,
                mutableCommandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                inheritHandles,
                creationFlags,
                IntPtr.Zero,
                null,
                ref startupInfo,
                out pi);
            if (!ok)
            {
                errorCode = Marshal.GetLastWin32Error();
                hProcess = IntPtr.Zero;
                return false;
            }
            errorCode = 0;
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            hProcess = pi.hProcess;
            return true;
        }

        private static int WaitForChild(IntPtr hProcess)
        {
            try
            {
                uint wait = WaitForSingleObject(hProcess, Infinite);
                if (wait != 0) return 2;
                uint exitCode;
                if (!GetExitCodeProcess(hProcess, out exitCode)) return 2;
                return unchecked((int)exitCode);
            }
            finally
            {
                if (hProcess != IntPtr.Zero) CloseHandle(hProcess);
            }
        }

        private static bool IgnoreConsoleControl(uint ctrlType)
        {
            // CTRL_C_EVENT = 0, CTRL_BREAK_EVENT = 1: let the child CLI own the response.
            return ctrlType == 0 || ctrlType == 1;
        }

        // CLI startup failures are stderr-only and never a dialog. WriteConsoleW keeps
        // Chinese readable on a real console; redirected files/pipes get UTF-8 bytes.
        private static void WriteError(string message)
        {
            try
            {
                IntPtr h = GetStdHandle(StdErrorHandle);
                if (h == IntPtr.Zero || h == InvalidHandle)
                {
                    if (GetConsoleWindow() != IntPtr.Zero)
                    {
                        h = CreateFileW("CONOUT$", GenericWrite | GenericRead, FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
                    }
                }
                if (h == IntPtr.Zero || h == InvalidHandle) return;
                string line = message + "\r\n";
                uint mode;
                if (GetConsoleMode(h, out mode))
                {
                    uint written;
                    WriteConsoleW(h, line, (uint)line.Length, out written, IntPtr.Zero);
                }
                else
                {
                    byte[] bytes = Utf8NoBom.GetBytes(line);
                    uint written;
                    WriteFile(h, bytes, (uint)bytes.Length, out written, IntPtr.Zero);
                }
            }
            catch
            {
                // Best effort only: the CLI path must never fall back to a dialog.
            }
        }

        // GUI-only Chinese startup message. VARIAI_QUIET_START_NO_DIALOG=1 is an
        // automation hook (headless tests of the missing-CLI path) that suppresses it.
        private static void ShowGuiStartupError(string detail, string cliPath)
        {
            try
            {
                if (Environment.GetEnvironmentVariable(NoDialogEnv) == "1") return;
                string hint = "如需查看详细错误，请在命令提示符中运行同目录的命令行程序";
                if (!string.IsNullOrEmpty(cliPath)) hint += "：" + cliPath;
                hint += "。";
                MessageBox.Show(
                    "无法启动 VariAI。\r\n\r\n" + detail + "\r\n\r\n" + hint,
                    "VariAI 启动失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
            catch
            {
                // A dialog failure must never mask the original startup failure.
            }
        }

        private static STARTUPINFO NewStartupInfo()
        {
            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            return si;
        }

        private delegate bool ConsoleCtrlDelegate(uint ctrlType);

        [StructLayout(LayoutKind.Sequential)]
        private struct STARTUPINFO
        {
            public int cb;
            public IntPtr lpReserved;
            public IntPtr lpDesktop;
            public IntPtr lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AttachConsole(uint dwProcessId);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetConsoleWindow();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetConsoleCtrlHandler(ConsoleCtrlDelegate handler, bool add);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int nStdHandle);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DuplicateHandle(IntPtr hSourceProcessHandle, IntPtr hSourceHandle, IntPtr hTargetProcessHandle, out IntPtr lpTargetHandle, uint dwDesiredAccess, bool bInheritHandle, uint dwOptions);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool WriteConsoleW(IntPtr hConsoleOutput, string lpBuffer, uint nNumberOfCharsToWrite, out uint lpNumberOfCharsWritten, IntPtr lpReserved);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);
    }
}
