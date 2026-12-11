using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Babagan {
  internal static class ServiceProgram {
    static int Main(string[] args) {
      if (args.Length >= 1) {
        if (args[0] == "--install") {
          string sourceDir = args.Length >= 2 ? args[1] : AppDomain.CurrentDomain.BaseDirectory;
          bool? webRtcUdp = null;
          if (args.Length == 3 && args[2] == "--allow-webrtc-udp") webRtcUdp = true;
          else if (args.Length == 3 && args[2] == "--revoke-webrtc-udp") webRtcUdp = false;
          else if (args.Length > 2) return 2;
          return ServiceInstaller.RunMaintenance(() => ServiceInstaller.Install(sourceDir, webRtcUdp));
        }
        if (args[0] == "--upgrade" && args.Length == 2) {
          return ServiceInstaller.RunMaintenance(() => ServiceInstaller.Install(args[1], onlyUpgrade: true));
        }
        if (args[0] == "--uninstall") {
          return ServiceInstaller.RunMaintenance(ServiceInstaller.Uninstall);
        }
        if (args[0] == "--status") {
          return ServiceInstaller.PrintStatus();
        }
        return 2;
      }
      ServiceBase.Run(new BabaganRemoteService());
      return 0;
    }
  }

  internal sealed class BabaganRemoteService : ServiceBase {
    readonly object agentLock = new object();
    readonly List<TrackedAgent> agents = new List<TrackedAgent>();
    volatile bool stopping;
    Thread listenerThread;
    Timer webRtcFirewallRefresh;

    sealed class TrackedAgent {
      internal uint SessionId;
      internal int Pid;
      internal IntPtr ProcessHandle;
    }

    internal BabaganRemoteService() {
      ServiceName = PrivilegedProtocol.ServiceName;
      CanStop = true;
      CanShutdown = true;
      CanHandleSessionChangeEvent = true;
    }

    protected override void OnStart(string[] args) {
      EnableServicePrivileges();
      stopping = false;
      listenerThread = new Thread(ListenLoop) { IsBackground = true, Name = "BabaganServicePipe" };
      listenerThread.SetApartmentState(ApartmentState.MTA);
      listenerThread.Start();
      webRtcFirewallRefresh = new Timer(_ => { if (!stopping) WebRtcFirewall.RefreshIfEnabled(); }, null, 60000, 60000);
    }

    static void EnableServicePrivileges() {
      string[] names = {
        "SeDebugPrivilege",
        "SeTcbPrivilege",
        "SeAssignPrimaryTokenPrivilege",
        "SeIncreaseQuotaPrivilege"
      };
      IntPtr hToken;
      if (!OpenProcessToken(GetCurrentProcess(), 0x0028 /* TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY */, out hToken)) return;
      try {
        foreach (var name in names) {
          LUID luid;
          if (!LookupPrivilegeValueW(null, name, out luid)) continue;
          var tp = new TOKEN_PRIVILEGES { PrivilegeCount = 1, Luid = luid, Attributes = 2 /* SE_PRIVILEGE_ENABLED */ };
          AdjustTokenPrivileges(hToken, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero);
        }
      } finally { CloseHandle(hToken); }
    }

    protected override void OnStop() {
      StopAll();
    }

    protected override void OnShutdown() {
      StopAll();
    }

    protected override void OnSessionChange(SessionChangeDescription changeDescription) {
      base.OnSessionChange(changeDescription);
      var reason = changeDescription.Reason;
      if (reason == SessionChangeReason.SessionLogoff || reason == SessionChangeReason.ConsoleDisconnect) {
        CleanupSessionAgents((uint)changeDescription.SessionId);
      }
    }

    void StopAll() {
      stopping = true;
      var refresh = Interlocked.Exchange(ref webRtcFirewallRefresh, null);
      if (refresh != null) refresh.Dispose();
      // Wake blocking ConnectNamedPipe on our listener pipe.
      try {
        using (var wake = new NamedPipeClientStream(".", PrivilegedProtocol.ServicePipeName, PipeDirection.InOut)) {
          wake.Connect(300);
        }
      } catch {}
      CleanupAllAgents();
      try { if (listenerThread != null && listenerThread.IsAlive) listenerThread.Join(2000); } catch {}
    }

    void ListenLoop() {
      // Allow SYSTEM full, Administrators full, Interactive console users read/write.
      const string sddl = "D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;IU)";
      while (!stopping) {
        SafePipeHandle rawPipe = null;
        try {
          rawPipe = PrivilegedProtocol.CreateSecureNamedPipe(PrivilegedProtocol.ServicePipeName, sddl, 16, 16384, 16384);
          uint clientPid;
          if (!PrivilegedProtocol.WaitForPipeClient(rawPipe, out clientPid)) {
            rawPipe.Dispose();
            continue;
          }
          if (stopping) {
            rawPipe.Dispose();
            break;
          }
          var pipe = rawPipe;
          rawPipe = null;
          var worker = new Thread(() => HandleClient(pipe, clientPid)) { IsBackground = true };
          worker.SetApartmentState(ApartmentState.MTA);
          worker.Start();
        } catch {
          if (rawPipe != null) rawPipe.Dispose();
          if (!stopping) Thread.Sleep(250);
        }
      }
    }

    void HandleClient(SafePipeHandle pipeHandle, uint clientPid) {
      try {
        using (var stream = new NamedPipeServerStream(PipeDirection.InOut, false, true, pipeHandle)) {
          var line = PrivilegedProtocol.ReadBoundedLine(stream, 4096);
          if (String.IsNullOrEmpty(line)) return;

          var request = Package.Json().Deserialize<Dictionary<string, object>>(line);
          if (request == null || !request.ContainsKey("v") || Convert.ToInt32(request["v"]) != PrivilegedProtocol.ServiceProtocolVersion) {
            ReplyError(stream, "invalid_request");
            return;
          }
          var cmd = request.ContainsKey("cmd") ? request["cmd"] as string : null;
          if (cmd == "ping") {
            PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new {
              v = PrivilegedProtocol.ServiceProtocolVersion,
              ok = true,
              serviceProtocol = PrivilegedProtocol.ServiceProtocolVersion,
              version = Package.Version
            }));
            return;
          }

          uint clientSession;
          if (!PrivilegedProtocol.TryGetProcessSessionId(clientPid, out clientSession) || clientSession == 0) {
            ReplyError(stream, "invalid_session");
            return;
          }
          uint activeSession = WTSGetActiveConsoleSessionId();
          if (activeSession == 0xFFFFFFFF || clientSession != activeSession) {
            ReplyError(stream, "inactive_session");
            return;
          }

          string clientSid = PrivilegedProtocol.TryGetProcessUserSid(clientPid);
          if (!PrivilegedProtocol.ValidSidString(clientSid)) {
            ReplyError(stream, "invalid_caller");
            return;
          }

          if (!IsAuthorizedCaller(clientPid)) {
            ReplyError(stream, "unauthorized_caller");
            return;
          }

          if (cmd == "send_sas") {
            bool sent = TrySendSas();
            PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new {
              v = PrivilegedProtocol.ServiceProtocolVersion,
              ok = sent
            }));
            return;
          }

          if (cmd == "start_agent") {
            string controlPipe = "BabaganAgent." + PrivilegedProtocol.RandomHex(16);
            string capturePipe = "BabaganCapture." + PrivilegedProtocol.RandomHex(16);
            string controlToken = PrivilegedProtocol.RandomHex(32);
            string captureToken = PrivilegedProtocol.RandomHex(32);
            int agentPid;
            string error;
            if (!LaunchAgentWithWinlogonToken(clientSession, (int)clientPid, clientSid,
                controlPipe, capturePipe, controlToken, captureToken, out agentPid, out error)) {
              ReplyError(stream, error ?? "launch_failed");
              return;
            }
            PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new {
              v = PrivilegedProtocol.ServiceProtocolVersion,
              ok = true,
              serviceProtocol = PrivilegedProtocol.ServiceProtocolVersion,
              version = Package.Version,
              agentPid = agentPid,
              controlPipe = controlPipe,
              capturePipe = capturePipe,
              controlToken = controlToken,
              captureToken = captureToken
            }));
            return;
          }

          ReplyError(stream, "unsupported_cmd");
        }
      } catch {
        // Ignore transient disconnect / malformed client.
      }
    }

    static bool IsAuthorizedCaller(uint pid) {
      string imagePath = PrivilegedProtocol.TryGetProcessImagePath(pid);
      if (String.IsNullOrEmpty(imagePath)) return false;
      string fileName = Path.GetFileName(imagePath);
      if (String.Equals(fileName, "Babagan.Client.exe", StringComparison.OrdinalIgnoreCase)) {
        return !HasReparsePoint(imagePath);
      }
      // Also allow Administrator-owned Babagan test/diagnostic executables.
      if (String.Equals(fileName, "PrivilegedHostTests.exe", StringComparison.OrdinalIgnoreCase) && IsProcessElevatedAdmin(pid)) {
        return !HasReparsePoint(imagePath);
      }
      return false;
    }

    static bool HasReparsePoint(string path) {
      try {
        for (string p = Path.GetFullPath(path); !String.IsNullOrEmpty(p); p = Path.GetDirectoryName(p)) {
          if ((File.Exists(p) || Directory.Exists(p)) && (File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0) return true;
        }
      } catch { return true; }
      return false;
    }

    static bool IsProcessElevatedAdmin(uint pid) {
      IntPtr proc = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
      if (proc == IntPtr.Zero) return false;
      try {
        IntPtr token;
        if (!OpenProcessToken(proc, 0x0008 /* TOKEN_QUERY */, out token)) return false;
        try {
          using (var id = new WindowsIdentity(token)) {
            return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
          }
        } finally { CloseHandle(token); }
      } finally { CloseHandle(proc); }
    }

    static void ReplyError(Stream stream, string code) {
      try {
        PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new {
          v = PrivilegedProtocol.ServiceProtocolVersion,
          ok = false,
          error = code
        }));
      } catch {}
    }

    static bool TrySendSas() {
      try { SendSAS(false); return true; }
      catch { return false; }
    }

    static uint FindWinlogonPidInSession(uint targetSessionId) {
      IntPtr snap = CreateToolhelp32Snapshot(0x00000002 /* TH32CS_SNAPPROCESS */, 0);
      if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return 0;
      try {
        var pe = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
        if (Process32FirstW(snap, ref pe)) {
          do {
            if (String.Equals(pe.szExeFile, "winlogon.exe", StringComparison.OrdinalIgnoreCase)) {
              uint procSession;
              if (PrivilegedProtocol.TryGetProcessSessionId(pe.th32ProcessID, out procSession) && procSession == targetSessionId) {
                return pe.th32ProcessID;
              }
            }
          } while (Process32NextW(snap, ref pe));
        }
      } finally { CloseHandle(snap); }
      return 0;
    }

    bool LaunchAgentWithWinlogonToken(uint sessionId, int clientPid, string clientSid,
        string controlPipe, string capturePipe, string controlToken, string captureToken,
        out int agentPid, out string error) {
      agentPid = 0;
      error = null;

      string serviceDir = AppDomain.CurrentDomain.BaseDirectory;
      string agentExe = Path.Combine(serviceDir, "Babagan.Agent.exe");
      if (!File.Exists(agentExe)) { error = "agent_missing"; return false; }

      uint winlogonPid = FindWinlogonPidInSession(sessionId);
      if (winlogonPid == 0) { error = "winlogon_not_found"; return false; }

      IntPtr hWinlogon = OpenProcess(0x0400 /* PROCESS_QUERY_INFORMATION */, false, winlogonPid);
      if (hWinlogon == IntPtr.Zero) { error = "open_winlogon_failed"; return false; }

      IntPtr hToken = IntPtr.Zero;
      IntPtr hDupToken = IntPtr.Zero;
      try {
        // TOKEN_DUPLICATE (0x0002) | TOKEN_ASSIGN_PRIMARY (0x0001) | TOKEN_QUERY (0x0008)
        if (!OpenProcessToken(hWinlogon, 0x000B, out hToken)) {
          error = "open_token_failed";
          return false;
        }
        // MAXIMUM_ALLOWED (0x02000000), SecurityIdentification (1), TokenPrimary (1)
        if (!DuplicateTokenEx(hToken, 0x02000000, IntPtr.Zero, 1, 1, out hDupToken) || hDupToken == IntPtr.Zero) {
          error = "duplicate_token_failed";
          return false;
        }

        // 1. Bind explicitly to the target interactive user session.
        if (!SetTokenInformation(hDupToken, 12 /* TokenSessionId */, ref sessionId, 4)) {
          error = "set_session_failed";
          return false;
        }
        // 2. Enable TokenUIAccess = 1 to bypass UIPI on High-IL windows and Winlogon secure desktop.
        uint uiAccess = 1;
        if (!SetTokenInformation(hDupToken, 26 /* TokenUIAccess */, ref uiAccess, 4)) {
          error = "set_uiaccess_failed";
          return false;
        }

        var inheritSa = new PrivilegedProtocol.SECURITY_ATTRIBUTES {
          nLength = Marshal.SizeOf(typeof(PrivilegedProtocol.SECURITY_ATTRIBUTES)),
          lpSecurityDescriptor = IntPtr.Zero,
          bInheritHandle = true
        };
        IntPtr childStdinRead, childStdinWrite, childStdoutRead, childStdoutWrite;
        if (!CreatePipe(out childStdinRead, out childStdinWrite, ref inheritSa, 0)) {
          error = "pipe_stdin_failed";
          return false;
        }
        if (!CreatePipe(out childStdoutRead, out childStdoutWrite, ref inheritSa, 0)) {
          CloseHandle(childStdinRead);
          CloseHandle(childStdinWrite);
          error = "pipe_stdout_failed";
          return false;
        }

        // Parent ends must not be inherited by the child.
        SetHandleInformation(childStdinWrite, 1 /* HANDLE_FLAG_INHERIT */, 0);
        SetHandleInformation(childStdoutRead, 1 /* HANDLE_FLAG_INHERIT */, 0);

        var si = new STARTUPINFOW {
          cb = Marshal.SizeOf(typeof(STARTUPINFOW)),
          lpDesktop = @"winsta0\default",
          dwFlags = 0x00000100 /* STARTF_USESTDHANDLES */,
          hStdInput = childStdinRead,
          hStdOutput = childStdoutWrite,
          hStdError = IntPtr.Zero
        };
        PROCESS_INFORMATION pi;
        var cmdLine = new StringBuilder(Package.Quote(agentExe) + " --agent");

        // NORMAL_PRIORITY_CLASS (0x20) | CREATE_NO_WINDOW (0x08000000)
        bool created = CreateProcessAsUserW(
          hDupToken,
          agentExe,
          cmdLine,
          IntPtr.Zero,
          IntPtr.Zero,
          true,
          0x08000020,
          IntPtr.Zero,
          serviceDir,
          ref si,
          out pi);

        // Close child-side handles in parent regardless of creation result.
        CloseHandle(childStdinRead);
        CloseHandle(childStdoutWrite);

        if (!created) {
          CloseHandle(childStdinWrite);
          CloseHandle(childStdoutRead);
          error = "create_process_failed_" + Marshal.GetLastWin32Error();
          return false;
        }

        CloseHandle(pi.hThread);
        agentPid = (int)pi.dwProcessId;
        TrackAgent(sessionId, agentPid, pi.hProcess);

        try {
          var bootstrap = Package.Json().Serialize(new {
            v = PrivilegedProtocol.ServiceProtocolVersion,
            clientPid = clientPid,
            clientSessionId = (int)sessionId,
            clientUserSid = clientSid,
            controlPipe = controlPipe,
            capturePipe = capturePipe,
            controlToken = controlToken,
            captureToken = captureToken
          });
          using (var stdinStream = new FileStream(new SafeFileHandle(childStdinWrite, true), FileAccess.Write)) {
            PrivilegedProtocol.WriteLine(stdinStream, bootstrap);
          }

          string readyLine = null;
          using (var stdoutStream = new FileStream(new SafeFileHandle(childStdoutRead, true), FileAccess.Read)) {
            var readDone = new ManualResetEventSlim(false);
            var readerThread = new Thread(() => {
              try { readyLine = PrivilegedProtocol.ReadBoundedLine(stdoutStream, 256); } catch {}
              finally { readDone.Set(); }
            }) { IsBackground = true };
            readerThread.Start();
            if (!readDone.Wait(8000) || readyLine != "READY") {
              TerminateProcess(pi.hProcess, 1);
              error = "agent_ready_timeout";
              return false;
            }
          }
          return true;
        } catch {
          try { TerminateProcess(pi.hProcess, 1); } catch {}
          error = "agent_handshake_failed";
          return false;
        }
      } finally {
        if (hDupToken != IntPtr.Zero) CloseHandle(hDupToken);
        if (hToken != IntPtr.Zero) CloseHandle(hToken);
        CloseHandle(hWinlogon);
      }
    }

    void TrackAgent(uint sessionId, int pid, IntPtr handle) {
      lock (agentLock) {
        PruneExitedAgentsLocked();
        agents.Add(new TrackedAgent { SessionId = sessionId, Pid = pid, ProcessHandle = handle });
      }
    }

    void PruneExitedAgentsLocked() {
      for (int i = agents.Count - 1; i >= 0; i--) {
        if (WaitForSingleObject(agents[i].ProcessHandle, 0) == 0) {
          CloseHandle(agents[i].ProcessHandle);
          agents.RemoveAt(i);
        }
      }
    }

    void CleanupSessionAgents(uint sessionId) {
      lock (agentLock) {
        for (int i = agents.Count - 1; i >= 0; i--) {
          if (agents[i].SessionId == sessionId) {
            try { TerminateProcess(agents[i].ProcessHandle, 0); } catch {}
            CloseHandle(agents[i].ProcessHandle);
            agents.RemoveAt(i);
          }
        }
      }
    }

    void CleanupAllAgents() {
      lock (agentLock) {
        for (int i = 0; i < agents.Count; i++) {
          try { TerminateProcess(agents[i].ProcessHandle, 0); } catch {}
          CloseHandle(agents[i].ProcessHandle);
        }
        agents.Clear();
      }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W {
      internal uint dwSize;
      internal uint cntUsage;
      internal uint th32ProcessID;
      internal IntPtr th32DefaultHeapID;
      internal uint th32ModuleID;
      internal uint cntThreads;
      internal uint th32ParentProcessID;
      internal int pcPriClassBase;
      internal uint dwFlags;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
      internal string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFOW {
      internal int cb;
      internal string lpReserved;
      internal string lpDesktop;
      internal string lpTitle;
      internal int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
      internal short wShowWindow, cbReserved2;
      internal IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
      internal IntPtr hProcess;
      internal IntPtr hThread;
      internal uint dwProcessId;
      internal uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct LUID { internal uint LowPart; internal int HighPart; }
    [StructLayout(LayoutKind.Sequential)]
    struct TOKEN_PRIVILEGES { internal uint PrivilegeCount; internal LUID Luid; internal uint Attributes; }

    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LookupPrivilegeValueW(string lpSystemName, string lpName, out LUID lpLuid);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool AdjustTokenPrivileges(IntPtr tokenHandle, bool disableAllPrivileges, ref TOKEN_PRIVILEGES newState, uint bufferLength, IntPtr previousState, IntPtr returnLength);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr hObject);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref PrivilegedProtocol.SECURITY_ATTRIBUTES lpPipeAttributes, uint nSize);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes, int impersonationLevel, int tokenType, out IntPtr phNewToken);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr tokenHandle, int tokenInformationClass, ref uint tokenInformation, uint tokenInformationLength);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessAsUserW(IntPtr hToken, string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOW lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("sas.dll")] static extern void SendSAS(bool asUser);
  }

  internal static class ServiceInstaller {
    static readonly string[] RequiredFiles = {
      "Babagan.Service.exe",
      "Babagan.Agent.exe",
      "Babagan.SecureCapture.exe"
    };

    internal static int RunMaintenance(Func<int> operation) {
      if (!PrivilegedProtocol.IsAdministrator()) {
        Console.Error.WriteLine("Administrator privileges are required to maintain BabaganRemoteService.");
        return 5;
      }
      try {
        using (var gate = new Mutex(false, @"Global\Babagan.RemoteService.Maintenance")) {
          try {
            if (!gate.WaitOne(0)) return 1;
          } catch (AbandonedMutexException) {}
          try { return operation(); }
          finally { gate.ReleaseMutex(); }
        }
      } catch (Exception error) {
        Console.Error.WriteLine(error.Message);
        return 1;
      }
    }

    internal static int Install(string sourceDir, bool? webRtcUdp = null, bool onlyUpgrade = false) {
      byte[][] previousFiles = null;
      bool wasRunning = false;
      string targetDir = PrivilegedProtocol.ServiceInstallDir;
      var receipt = Path.Combine(targetDir, "service-version.json");
      try {
        sourceDir = Path.GetFullPath(sourceDir);
        foreach (var file in RequiredFiles) {
          if (!File.Exists(Path.Combine(sourceDir, file))) {
            Console.Error.WriteLine("Missing required service binary: " + file);
            return 2;
          }
        }

        if (onlyUpgrade) {
          if (!String.Equals(sourceDir.TrimEnd(Path.DirectorySeparatorChar),
            AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) return 2;
          using (var sc = new ServiceController(PrivilegedProtocol.ServiceName)) {
            wasRunning = sc.Status == ServiceControllerStatus.Running;
          }
          var metadata = Package.Json().Deserialize<Dictionary<string, object>>(File.ReadAllText(receipt));
          object version;
          if (metadata == null || !metadata.TryGetValue("version", out version) ||
            !PrivilegedProtocol.IsOlderServiceVersion(version as string)) return 2;
        }
        Directory.CreateDirectory(targetDir);
        HardenDirectoryAcl(targetDir);

        if (onlyUpgrade) {
          var backup = new byte[RequiredFiles.Length][];
          for (int i = 0; i < RequiredFiles.Length; i++) backup[i] = File.ReadAllBytes(Package.Child(targetDir, RequiredFiles[i]));
          previousFiles = backup;
        }
        StopServiceIfRunning();
        StopLingeringProcesses(targetDir);

        foreach (var file in RequiredFiles) {
          string src = Path.Combine(sourceDir, file);
          string dst = Path.Combine(targetDir, file);
          if (!String.Equals(Path.GetFullPath(src), Path.GetFullPath(dst), StringComparison.OrdinalIgnoreCase)) {
            File.Copy(src, dst, true);
          }
        }
        string serviceBinary = Path.Combine(targetDir, "Babagan.Service.exe");
        if (!onlyUpgrade) CreateOrUpdateScmService(serviceBinary);
        StartServiceAndWait();
        Package.AtomicJson(receipt, new { serviceProtocol = PrivilegedProtocol.ServiceProtocolVersion, version = Package.Version });
        if (webRtcUdp.HasValue) {
          try { WebRtcFirewall.SetEnabled(webRtcUdp.Value); }
          catch (Exception error) { Console.Error.WriteLine("WebRTC UDP permission: " + error.Message); }
        }
        return 0;
      } catch (Exception ex) {
        Console.Error.WriteLine(ex.Message);
        if (previousFiles != null) {
          try {
            StopServiceIfRunning();
            StopLingeringProcesses(targetDir);
            for (int i = 0; i < RequiredFiles.Length; i++)
              File.WriteAllBytes(Package.Child(targetDir, RequiredFiles[i]), previousFiles[i]);
            if (wasRunning) StartServiceAndWait();
          } catch (Exception rollbackError) {
            Console.Error.WriteLine(rollbackError.Message);
          }
        }
        return 1;
      }
    }

    internal static int Uninstall() {
      try {
        StopServiceIfRunning();
        string targetDir = PrivilegedProtocol.ServiceInstallDir;
        StopLingeringProcesses(targetDir);
        WebRtcFirewall.SetEnabled(false);
        DeleteScmService();
        if (Directory.Exists(targetDir)) {
          try { Directory.Delete(targetDir, true); } catch {}
        }
        return 0;
      } catch (Exception ex) {
        Console.Error.WriteLine(ex.Message);
        return 1;
      }
    }

    internal static int PrintStatus() {
      bool installed = false;
      bool running = false;
      string version = null;
      int protocol = 0;
      try {
        using (var sc = new ServiceController(PrivilegedProtocol.ServiceName)) {
          var st = sc.Status;
          installed = true;
          running = st == ServiceControllerStatus.Running;
        }
      } catch {}
      try {
        string verFile = Path.Combine(PrivilegedProtocol.ServiceInstallDir, "service-version.json");
        if (File.Exists(verFile)) {
          var meta = Package.Json().Deserialize<Dictionary<string, object>>(File.ReadAllText(verFile));
          if (meta != null) {
            if (meta.ContainsKey("version")) version = meta["version"] as string;
            if (meta.ContainsKey("serviceProtocol")) protocol = Convert.ToInt32(meta["serviceProtocol"]);
          }
        }
      } catch {}
      Console.WriteLine(Package.Json().Serialize(new {
        installed = installed,
        running = running,
        serviceProtocol = protocol,
        version = version
      }));
      return 0;
    }

    static void HardenDirectoryAcl(string dir) {
      var security = new DirectorySecurity();
      security.SetAccessRuleProtection(true, false);
      const InheritanceFlags inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
      security.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
      security.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
      security.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null), FileSystemRights.ReadAndExecute, inherit, PropagationFlags.None, AccessControlType.Allow));
      Directory.SetAccessControl(dir, security);
    }

    static void StopServiceIfRunning() {
      try {
        using (var sc = new ServiceController(PrivilegedProtocol.ServiceName)) {
          if (sc.Status != ServiceControllerStatus.Stopped && sc.Status != ServiceControllerStatus.StopPending) {
            sc.Stop();
          }
          sc.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(10));
        }
      } catch {}
    }

    static void StopLingeringProcesses(string targetDir) {
      int myPid = Process.GetCurrentProcess().Id;
      string prefix = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
      foreach (var name in new[] { "Babagan.SecureCapture", "Babagan.Agent", "Babagan.Service" }) {
        foreach (var proc in Process.GetProcessesByName(name)) {
          try {
            if (proc.Id == myPid) continue;
            string img = PrivilegedProtocol.TryGetProcessImagePath((uint)proc.Id);
            if (!String.IsNullOrEmpty(img) && img.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) {
              proc.Kill();
              proc.WaitForExit(3000);
            }
          } catch {}
          finally { proc.Dispose(); }
        }
      }
    }

    static void CreateOrUpdateScmService(string binaryPath) {
      string quotedPath = Package.Quote(binaryPath);
      IntPtr scm = OpenSCManagerW(null, null, 0xF003F /* SC_MANAGER_ALL_ACCESS */);
      if (scm == IntPtr.Zero) throw new IOException("OpenSCManager failed: " + Marshal.GetLastWin32Error());
      try {
        IntPtr svc = OpenServiceW(scm, PrivilegedProtocol.ServiceName, 0xF01FF /* SERVICE_ALL_ACCESS */);
        if (svc == IntPtr.Zero) {
          svc = CreateServiceW(
            scm,
            PrivilegedProtocol.ServiceName,
            PrivilegedProtocol.ServiceDisplayName,
            0xF01FF,
            0x00000010 /* SERVICE_WIN32_OWN_PROCESS */,
            0x00000002 /* SERVICE_AUTO_START */,
            0x00000001 /* SERVICE_ERROR_NORMAL */,
            quotedPath,
            null, IntPtr.Zero, null, "LocalSystem", null);
          if (svc == IntPtr.Zero) throw new IOException("CreateService failed: " + Marshal.GetLastWin32Error());
        } else {
          if (!ChangeServiceConfigW(svc, 0x00000010, 0x00000002, 0x00000001, quotedPath, null, IntPtr.Zero, null, "LocalSystem", null, PrivilegedProtocol.ServiceDisplayName)) {
            CloseServiceHandle(svc);
            throw new IOException("ChangeServiceConfig failed: " + Marshal.GetLastWin32Error());
          }
        }
        try {
          var desc = new SERVICE_DESCRIPTIONW { lpDescription = PrivilegedProtocol.ServiceDescription };
          ChangeServiceConfig2W(svc, 1 /* SERVICE_CONFIG_DESCRIPTION */, ref desc);
          ConfigureFailureRecovery(svc);
        } finally { CloseServiceHandle(svc); }
      } finally { CloseServiceHandle(scm); }
    }

    static void ConfigureFailureRecovery(IntPtr svc) {
      var actions = new[] {
        new SC_ACTION { Type = 1 /* SC_ACTION_RESTART */, Delay = 5000 },
        new SC_ACTION { Type = 1, Delay = 10000 },
        new SC_ACTION { Type = 0 /* SC_ACTION_NONE */, Delay = 0 }
      };
      int actionSize = Marshal.SizeOf(typeof(SC_ACTION));
      IntPtr ptr = Marshal.AllocHGlobal(actionSize * actions.Length);
      try {
        for (int i = 0; i < actions.Length; i++) {
          Marshal.StructureToPtr(actions[i], new IntPtr(ptr.ToInt64() + i * actionSize), false);
        }
        var fa = new SERVICE_FAILURE_ACTIONSW {
          dwResetPeriod = 86400,
          lpRebootMsg = null,
          lpCommand = null,
          cActions = actions.Length,
          lpsaActions = ptr
        };
        ChangeServiceConfig2W(svc, 2 /* SERVICE_CONFIG_FAILURE_ACTIONS */, ref fa);
      } finally { Marshal.FreeHGlobal(ptr); }
    }

    static void StartServiceAndWait() {
      using (var sc = new ServiceController(PrivilegedProtocol.ServiceName)) {
        if (sc.Status != ServiceControllerStatus.Running) {
          sc.Start();
        }
        sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(15));
      }
    }

    static void DeleteScmService() {
      IntPtr scm = OpenSCManagerW(null, null, 0xF003F);
      if (scm == IntPtr.Zero) return;
      try {
        IntPtr svc = OpenServiceW(scm, PrivilegedProtocol.ServiceName, 0x00010000 /* DELETE */);
        if (svc == IntPtr.Zero) return;
        try { DeleteService(svc); }
        finally { CloseServiceHandle(svc); }
      } finally { CloseServiceHandle(scm); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct SERVICE_DESCRIPTIONW { internal string lpDescription; }
    [StructLayout(LayoutKind.Sequential)]
    struct SC_ACTION { internal int Type; internal int Delay; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct SERVICE_FAILURE_ACTIONSW {
      internal int dwResetPeriod;
      internal string lpRebootMsg;
      internal string lpCommand;
      internal int cActions;
      internal IntPtr lpsaActions;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenSCManagerW(string lpMachineName, string lpDatabaseName, uint dwDesiredAccess);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenServiceW(IntPtr hSCManager, string lpServiceName, uint dwDesiredAccess);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateServiceW(IntPtr hSCManager, string lpServiceName, string lpDisplayName, uint dwDesiredAccess, uint dwServiceType, uint dwStartType, uint dwErrorControl, string lpBinaryPathName, string lpLoadOrderGroup, IntPtr lpdwTagId, string lpDependencies, string lpServiceStartName, string lpPassword);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ChangeServiceConfigW(IntPtr hService, uint dwServiceType, uint dwStartType, uint dwErrorControl, string lpBinaryPathName, string lpLoadOrderGroup, IntPtr lpdwTagId, string lpDependencies, string lpServiceStartName, string lpPassword, string lpDisplayName);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ChangeServiceConfig2W(IntPtr hService, int dwInfoLevel, ref SERVICE_DESCRIPTIONW lpInfo);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ChangeServiceConfig2W(IntPtr hService, int dwInfoLevel, ref SERVICE_FAILURE_ACTIONSW lpInfo);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool DeleteService(IntPtr hService);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool CloseServiceHandle(IntPtr hSCObject);
  }
}
