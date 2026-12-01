using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.ServiceProcess;
using System.Threading;

namespace Babagan {
  internal struct RemoteInputResult {
    internal bool Accepted;
    internal bool TransientFailure;
    internal bool HasHeldInput;
    internal bool IsSecureDesktop;
  }

  internal interface IRemoteInputBackend {
    bool SupportsSecureDesktop { get; }
    bool HasHeldInput { get; }
    bool IsDesktopEligible();
    RemoteInputResult Apply(Dictionary<string, object> command, bool protectStopHotkey);
    bool Release();
  }

  internal sealed class PrivilegedServiceStatus {
    internal bool Installed;
    internal bool Running;
    internal bool UpToDate;
    internal string InstalledVersion;
    internal int InstalledProtocol;
  }

  internal sealed class PrivilegedHost : IRemoteInputBackend, IDisposable {
    readonly object ioLock = new object();
    volatile NamedPipeClientStream controlPipe;
    volatile string capturePipeName;
    volatile string captureToken;
    int nextId;
    volatile bool hasHeldInput;
    int disposed;
    readonly Stopwatch desktopClock = Stopwatch.StartNew();
    long lastDesktopVerifiedMs = -1000;
    bool lastDesktopAvailable;

    internal event Action StateChanged;

    bool Disposed { get { return Volatile.Read(ref disposed) != 0; } }

    internal bool Connected {
      get {
        var pipe = controlPipe;
        return !Disposed && pipe != null && pipe.IsConnected;
      }
    }

    internal string CapturePipeName { get { return Disposed ? null : capturePipeName; } }
    internal string CaptureToken { get { return Disposed ? null : captureToken; } }

    public bool SupportsSecureDesktop { get { return Connected; } }
    public bool HasHeldInput { get { return hasHeldInput; } }

    internal bool TryConnect(int timeoutMs = 2000) {
      lock (ioLock) {
        if (Disposed) return false;
        if (controlPipe != null && controlPipe.IsConnected) return true;
      }

      string agentControlPipe = null;
      string agentCapturePipe = null;
      string agentControlToken = null;
      string agentCaptureToken = null;

      try {
        using (var service = new NamedPipeClientStream(".", PrivilegedProtocol.ServicePipeName, PipeDirection.InOut)) {
          service.Connect(timeoutMs);
          PrivilegedProtocol.WriteLine(service, Package.Json().Serialize(new {
            v = PrivilegedProtocol.ServiceProtocolVersion,
            cmd = "start_agent",
            version = Package.Version
          }));
          var replyLine = PrivilegedProtocol.ReadBoundedLine(service, 8192);
          if (String.IsNullOrEmpty(replyLine)) return false;
          var reply = Package.Json().Deserialize<Dictionary<string, object>>(replyLine);
          if (reply == null || !reply.ContainsKey("ok") || !(reply["ok"] is bool) || !(bool)reply["ok"]) return false;

          agentControlPipe = reply.ContainsKey("controlPipe") ? reply["controlPipe"] as string : null;
          agentCapturePipe = reply.ContainsKey("capturePipe") ? reply["capturePipe"] as string : null;
          agentControlToken = reply.ContainsKey("controlToken") ? reply["controlToken"] as string : null;
          agentCaptureToken = reply.ContainsKey("captureToken") ? reply["captureToken"] as string : null;
        }
      } catch {
        return false;
      }

      if (!PrivilegedProtocol.ValidAgentPipeName(agentControlPipe)
          || !PrivilegedProtocol.ValidCapturePipeName(agentCapturePipe)
          || !PrivilegedProtocol.ValidSecretToken(agentControlToken)
          || !PrivilegedProtocol.ValidSecretToken(agentCaptureToken)) {
        return false;
      }

      NamedPipeClientStream pipe = null;
      try {
        pipe = new NamedPipeClientStream(".", agentControlPipe, PipeDirection.InOut);
        pipe.Connect(3000);
        PrivilegedProtocol.WriteLine(pipe, Package.Json().Serialize(new {
          v = PrivilegedProtocol.ServiceProtocolVersion,
          cmd = "auth",
          token = agentControlToken
        }));
        var authLine = PrivilegedProtocol.ReadBoundedLine(pipe, 2048);
        if (String.IsNullOrEmpty(authLine)) { pipe.Dispose(); return false; }
        var auth = Package.Json().Deserialize<Dictionary<string, object>>(authLine);
        if (auth == null || !auth.ContainsKey("ok") || !(auth["ok"] is bool) || !(bool)auth["ok"]) {
          pipe.Dispose();
          return false;
        }

        lock (ioLock) {
          if (Disposed) { pipe.Dispose(); return false; }
          ClosePipeLocked();
          capturePipeName = agentCapturePipe;
          captureToken = agentCaptureToken;
          hasHeldInput = false;
          lastDesktopVerifiedMs = -1000;
          lastDesktopAvailable = true;
          controlPipe = pipe;
        }
        NotifyChanged();
        return true;
      } catch {
        if (pipe != null) pipe.Dispose();
        return false;
      }
    }

    public bool IsDesktopEligible() {
      lock (ioLock) {
        if (Disposed || controlPipe == null || !controlPipe.IsConnected) return false;
        if (desktopClock.ElapsedMilliseconds - lastDesktopVerifiedMs < 250) return lastDesktopAvailable;
      }
      var reply = SendCommand(new Dictionary<string, object> { { "cmd", "desktop_state" } });
      bool ok = reply != null && reply.ContainsKey("ok") && reply["ok"] is bool && (bool)reply["ok"];
      lock (ioLock) {
        lastDesktopAvailable = ok;
        lastDesktopVerifiedMs = desktopClock.ElapsedMilliseconds;
      }
      return ok;
    }

    public RemoteInputResult Apply(Dictionary<string, object> command, bool protectStopHotkey) {
      var reply = SendCommand(new Dictionary<string, object> {
        { "cmd", "input" },
        { "event", command },
        { "protectStopHotkey", protectStopHotkey }
      });
      if (reply == null) {
        return new RemoteInputResult { Accepted = false, TransientFailure = false, HasHeldInput = HasHeldInput };
      }
      bool ok = reply.ContainsKey("ok") && reply["ok"] is bool && (bool)reply["ok"];
      bool invalid = reply.ContainsKey("invalid") && reply["invalid"] is bool && (bool)reply["invalid"];
      bool timedOut = reply.ContainsKey("timedOut") && reply["timedOut"] is bool && (bool)reply["timedOut"];
      bool secure = reply.ContainsKey("secureDesktop") && reply["secureDesktop"] is bool && (bool)reply["secureDesktop"];
      bool held = reply.ContainsKey("hasHeldInput") && reply["hasHeldInput"] is bool && (bool)reply["hasHeldInput"];
      lock (ioLock) {
        hasHeldInput = held;
        if (ok) {
          lastDesktopAvailable = true;
          lastDesktopVerifiedMs = desktopClock.ElapsedMilliseconds;
        }
      }
      return new RemoteInputResult {
        Accepted = ok,
        // Valid command whose SendInput temporarily dropped during a Default <-> Winlogon transition.
        TransientFailure = !ok && !invalid && !timedOut,
        HasHeldInput = held,
        IsSecureDesktop = secure
      };
    }

    public bool Release() {
      var reply = SendCommand(new Dictionary<string, object> { { "cmd", "release" } });
      if (reply == null) return false;
      bool ok = reply.ContainsKey("ok") && reply["ok"] is bool && (bool)reply["ok"];
      bool held = reply.ContainsKey("hasHeldInput") && reply["hasHeldInput"] is bool && (bool)reply["hasHeldInput"];
      lock (ioLock) hasHeldInput = held;
      return ok;
    }

    Dictionary<string, object> SendCommand(Dictionary<string, object> payload) {
      lock (ioLock) {
        if (Disposed || controlPipe == null || !controlPipe.IsConnected) return null;
        try {
          int id = ++nextId;
          payload["v"] = PrivilegedProtocol.ServiceProtocolVersion;
          payload["id"] = id;
          PrivilegedProtocol.WriteLine(controlPipe, Package.Json().Serialize(payload));
          var line = PrivilegedProtocol.ReadBoundedLine(controlPipe, 8192);
          if (String.IsNullOrEmpty(line)) {
            ClosePipeLocked();
            NotifyChangedAsync();
            return null;
          }
          var reply = Package.Json().Deserialize<Dictionary<string, object>>(line);
          if (reply == null || !reply.ContainsKey("id") || Convert.ToInt32(reply["id"]) != id) {
            ClosePipeLocked();
            NotifyChangedAsync();
            return null;
          }
          return reply;
        } catch {
          ClosePipeLocked();
          NotifyChangedAsync();
          return null;
        }
      }
    }

    void ClosePipeLocked() {
      var pipe = controlPipe;
      controlPipe = null;
      capturePipeName = null;
      captureToken = null;
      hasHeldInput = false;
      if (pipe != null) {
        try { pipe.Dispose(); } catch {}
      }
    }

    void NotifyChanged() {
      var handler = StateChanged;
      if (handler != null) handler();
    }

    void NotifyChangedAsync() {
      var handler = StateChanged;
      if (handler != null) ThreadPool.QueueUserWorkItem(_ => handler());
    }

    public void Dispose() {
      if (Interlocked.Exchange(ref disposed, 1) != 0) return;
      // Closing the window must not wait behind an input transaction.
      ThreadPool.QueueUserWorkItem(_ => ShutdownPipe());
    }

    void ShutdownPipe() {
      lock (ioLock) {
        if (controlPipe != null && controlPipe.IsConnected) {
          try {
            PrivilegedProtocol.WriteLine(controlPipe, Package.Json().Serialize(new {
              v = PrivilegedProtocol.ServiceProtocolVersion,
              id = ++nextId,
              cmd = "shutdown"
            }));
          } catch {}
        }
        ClosePipeLocked();
      }
    }

    internal static PrivilegedServiceStatus QueryServiceStatus() {
      var status = new PrivilegedServiceStatus();
      try {
        using (var sc = new ServiceController(PrivilegedProtocol.ServiceName)) {
          var state = sc.Status;
          status.Installed = true;
          status.Running = state == ServiceControllerStatus.Running;
        }
      } catch {}
      try {
        string verPath = Path.Combine(PrivilegedProtocol.ServiceInstallDir, "service-version.json");
        if (File.Exists(verPath)) {
          var meta = Package.Json().Deserialize<Dictionary<string, object>>(File.ReadAllText(verPath));
          if (meta != null) {
            if (meta.ContainsKey("version")) status.InstalledVersion = meta["version"] as string;
            if (meta.ContainsKey("serviceProtocol")) status.InstalledProtocol = Convert.ToInt32(meta["serviceProtocol"]);
          }
        }
      } catch {}
      status.UpToDate = status.Installed && status.Running
        && status.InstalledProtocol == PrivilegedProtocol.ServiceProtocolVersion
        && String.Equals(status.InstalledVersion, Package.Version, StringComparison.Ordinal);
      return status;
    }

    internal static bool HasServiceBinaries(string appDirectory) {
      if (String.IsNullOrEmpty(appDirectory)) return false;
      return File.Exists(Path.Combine(appDirectory, "Babagan.Service.exe"))
        && File.Exists(Path.Combine(appDirectory, "Babagan.Agent.exe"))
        && File.Exists(Path.Combine(appDirectory, "Babagan.SecureCapture.exe"));
    }

    internal static bool InstallOrUpgradeServiceElevated(string appDirectory) {
      if (!HasServiceBinaries(appDirectory)) return false;
      string serviceExe = Path.Combine(appDirectory, "Babagan.Service.exe");
      try {
        var info = new ProcessStartInfo(serviceExe, "--install " + Package.Quote(appDirectory)) {
          UseShellExecute = true,
          Verb = "runas",
          WindowStyle = ProcessWindowStyle.Hidden
        };
        using (var process = Process.Start(info)) {
          if (process == null) return false;
          if (!process.WaitForExit(45000)) return false;
          return process.ExitCode == 0;
        }
      } catch {
        // User cancelled UAC prompt or elevation unavailable.
        return false;
      }
    }
  }
}
