using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace MKDramaStudioLauncher
{
    internal static class Program
    {
        private const string Host = "127.0.0.1";
        private const int Port = 8765;
        private const string Url = "http://127.0.0.1:8765";

        [STAThread]
        private static int Main(string[] args)
        {
            bool doRestart = false;
            bool doStop = false;
            bool noBrowser = false;
            int delayMs = 0;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i].Trim().ToLowerInvariant();
                if (a == "--restart" || a == "-restart") doRestart = true;
                else if (a == "--stop" || a == "-stop") doStop = true;
                else if (a == "--no-browser" || a == "-nobrowser") noBrowser = true;
                else if ((a == "--delay" || a == "-delay") && i + 1 < args.Length)
                {
                    int parsed;
                    if (int.TryParse(args[i + 1], out parsed) && parsed > 0) delayMs = parsed;
                    i++;
                }
            }

            if (delayMs > 0)
            {
                Thread.Sleep(delayMs);
            }

            string appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            string backendDir = Path.Combine(appDir, "backend");
            string dataDir = Path.Combine(backendDir, "app", "data");
            string pidPath = Path.Combine(dataDir, "server.pid");
            string logPath = Path.Combine(dataDir, "server.log");

            if (doStop)
            {
                StopStudioServer(pidPath);
                return 0;
            }

            if (doRestart)
            {
                StopStudioServer(pidPath);
            }
            else if (IsPortOpen(Host, Port, 250))
            {
                if (!noBrowser) OpenBrowser(Url);
                return 0;
            }

            string pythonExe = FindPythonExecutable(appDir, backendDir);
            if (string.IsNullOrEmpty(pythonExe))
            {
                MessageBox.Show(
                    "未找到 MK 短剧工坊内置运行环境，请重新运行安装程序修复安装。",
                    "MK 短剧工坊",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return 1;
            }

            string runScript = Path.Combine(backendDir, "run_server.py");
            string startArgs = File.Exists(runScript)
                ? "\"" + runScript + "\""
                : "-m uvicorn app.main:app --host 127.0.0.1 --port 8765 --no-use-colors";

            try
            {
                Directory.CreateDirectory(dataDir);
                bool isGuiPython = Path.GetFileName(pythonExe).Equals("pythonw.exe", StringComparison.OrdinalIgnoreCase);
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = pythonExe,
                    Arguments = startArgs,
                    WorkingDirectory = backendDir,
                    UseShellExecute = isGuiPython,
                    CreateNoWindow = !isGuiPython,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                if (!isGuiPython)
                {
                    psi.EnvironmentVariables["PYTHONUTF8"] = "1";
                    psi.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8";
                }

                Process proc = Process.Start(psi);
                bool ready = false;
                for (int i = 0; i < 120; i++)
                {
                    if (IsPortOpen(Host, Port, 200))
                    {
                        ready = true;
                        break;
                    }
                    if (proc != null && proc.HasExited)
                    {
                        break;
                    }
                    Thread.Sleep(150);
                }

                if (!ready)
                {
                    if (!noBrowser)
                    {
                        MessageBox.Show(
                            "本地服务启动超时，请查看日志文件排查：\n" + logPath,
                            "MK 短剧工坊",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Warning
                        );
                    }
                    return 2;
                }

                if (!noBrowser)
                {
                    OpenBrowser(Url);
                }
                return 0;
            }
            catch (Exception ex)
            {
                if (!noBrowser)
                {
                    MessageBox.Show(
                        "启动 MK 短剧工坊失败：\n" + ex.Message,
                        "MK 短剧工坊",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
                return 3;
            }
        }

        private static string FindPythonExecutable(string appDir, string backendDir)
        {
            string[] candidates = new[]
            {
                Path.Combine(appDir, "runtime", "python", "pythonw.exe"),
                Path.Combine(appDir, "runtime", "python", "python.exe"),
                Path.Combine(backendDir, ".venv", "Scripts", "pythonw.exe"),
                Path.Combine(backendDir, ".venv", "Scripts", "python.exe")
            };
            foreach (string path in candidates)
            {
                if (File.Exists(path)) return path;
            }
            return null;
        }

        private static bool IsPortOpen(string host, int port, int timeoutMs)
        {
            try
            {
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult ar = client.BeginConnect(host, port, null, null);
                    bool ok = ar.AsyncWaitHandle.WaitOne(timeoutMs, false);
                    if (ok && client.Connected)
                    {
                        client.EndConnect(ar);
                        return true;
                    }
                }
            }
            catch { }
            return false;
        }

        private static void OpenBrowser(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = url,
                    UseShellExecute = true
                });
            }
            catch { }
        }

        private static void StopStudioServer(string pidPath)
        {
            HashSet<int> pids = new HashSet<int>();
            try
            {
                if (File.Exists(pidPath))
                {
                    int savedPid;
                    if (int.TryParse(File.ReadAllText(pidPath).Trim(), out savedPid) && savedPid > 0)
                    {
                        pids.Add(savedPid);
                    }
                }
            }
            catch { }

            foreach (int pid in GetListeningPidsOnPort(Port))
            {
                pids.Add(pid);
            }

            int selfPid = Process.GetCurrentProcess().Id;
            foreach (int pid in pids)
            {
                if (pid <= 0 || pid == selfPid) continue;
                try
                {
                    Process p = Process.GetProcessById(pid);
                    string name = p.ProcessName.ToLowerInvariant();
                    if (name.Contains("python") || name.Contains("uvicorn"))
                    {
                        p.Kill();
                        p.WaitForExit(3000);
                    }
                }
                catch { }
            }

            for (int i = 0; i < 30; i++)
            {
                if (!IsPortOpen(Host, Port, 150)) break;
                Thread.Sleep(150);
            }
        }

        private const int AF_INET = 2;
        private const int TCP_TABLE_OWNER_PID_LISTENER = 3;

        [StructLayout(LayoutKind.Sequential)]
        private struct MIB_TCPROW_OWNER_PID
        {
            public uint state;
            public uint localAddr;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 4)]
            public byte[] localPort;
            public uint remoteAddr;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 4)]
            public byte[] remotePort;
            public int owningPid;
        }

        [DllImport("iphlpapi.dll", SetLastError = true)]
        private static extern uint GetExtendedTcpTable(
            IntPtr pTcpTable,
            ref int dwOutBufLen,
            bool sort,
            int ipVersion,
            int tblClass,
            uint reserved);

        private static List<int> GetListeningPidsOnPort(int port)
        {
            List<int> result = new List<int>();
            int buffSize = 0;
            GetExtendedTcpTable(IntPtr.Zero, ref buffSize, false, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0);
            if (buffSize <= 0) return result;

            IntPtr buff = Marshal.AllocHGlobal(buffSize);
            try
            {
                if (GetExtendedTcpTable(buff, ref buffSize, false, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0) == 0)
                {
                    int count = Marshal.ReadInt32(buff);
                    IntPtr rowPtr = (IntPtr)((long)buff + 4);
                    int rowSize = Marshal.SizeOf(typeof(MIB_TCPROW_OWNER_PID));
                    for (int i = 0; i < count; i++)
                    {
                        MIB_TCPROW_OWNER_PID row = (MIB_TCPROW_OWNER_PID)Marshal.PtrToStructure(rowPtr, typeof(MIB_TCPROW_OWNER_PID));
                        int localPort = (row.localPort[0] << 8) + row.localPort[1];
                        if (localPort == port && row.owningPid > 0)
                        {
                            result.Add(row.owningPid);
                        }
                        rowPtr = (IntPtr)((long)rowPtr + rowSize);
                    }
                }
            }
            catch { }
            finally
            {
                Marshal.FreeHGlobal(buff);
            }
            return result;
        }
    }
}
