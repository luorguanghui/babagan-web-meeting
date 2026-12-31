using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace Babagan {
  internal static class AgentProgram {
    [MTAThread]
    static int Main(string[] args) {
      try {
        SetProcessDPIAware();
        string line;
        using (var stdin = Console.OpenStandardInput()) {
          line = PrivilegedProtocol.ReadBoundedLine(stdin, 8192);
        }
        if (String.IsNullOrEmpty(line)) return 2;

        var config = Package.Json().Deserialize<Dictionary<string, object>>(line);
        if (config == null || !config.ContainsKey("v") || Convert.ToInt32(config["v"]) != PrivilegedProtocol.ServiceProtocolVersion) return 2;

        int clientPid = Convert.ToInt32(config["clientPid"]);
        int clientSessionId = Convert.ToInt32(config["clientSessionId"]);
        string clientUserSid = config["clientUserSid"] as string;
        string controlPipe = config["controlPipe"] as string;
        string capturePipe = config["capturePipe"] as string;
        string controlToken = config["controlToken"] as string;
        string captureToken = config["captureToken"] as string;

        if (clientPid <= 0 || clientSessionId <= 0
            || !PrivilegedProtocol.ValidSidString(clientUserSid)
            || !PrivilegedProtocol.ValidAgentPipeName(controlPipe)
            || !PrivilegedProtocol.ValidCapturePipeName(capturePipe)
            || !PrivilegedProtocol.ValidSecretToken(controlToken)
            || !PrivilegedProtocol.ValidSecretToken(captureToken)) {
          return 2;
        }

        using (var agent = new PrivilegedAgent(clientPid, (uint)clientSessionId, clientUserSid,
            controlPipe, capturePipe, controlToken, captureToken)) {
          agent.Run();
        }
        return 0;
      } catch {
        return 1;
      }
    }

    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  }

  internal sealed class PrivilegedAgent : IDisposable {
    readonly int clientPid;
    readonly uint clientSessionId;
    readonly string clientUserSid, controlPipe, capturePipe, controlToken, captureToken;
    readonly string pipeSddl;
    readonly ManualResetEventSlim shutdownEvent = new ManualResetEventSlim(false);
    readonly PureMtaInputWorker inputWorker = new PureMtaInputWorker();
    readonly SecureCaptureManager captureManager;
    volatile bool stopping;

    internal PrivilegedAgent(int clientPid, uint clientSessionId, string clientUserSid,
        string controlPipe, string capturePipe, string controlToken, string captureToken) {
      this.clientPid = clientPid;
      this.clientSessionId = clientSessionId;
      this.clientUserSid = clientUserSid;
      this.controlPipe = controlPipe;
      this.capturePipe = capturePipe;
      this.controlToken = controlToken;
      this.captureToken = captureToken;
      // Grant Full to SYSTEM and Read/Write ONLY to the authenticated owning user SID.
      pipeSddl = "D:(A;;GA;;;SY)(A;;GRGW;;;" + clientUserSid + ")";
      captureManager = new SecureCaptureManager(AppDomain.CurrentDomain.BaseDirectory);
    }

    internal void Run() {
      IntPtr hClient = OpenProcess(0x00100000 /* SYNCHRONIZE */, false, (uint)clientPid);
      if (hClient == IntPtr.Zero) return;

      var watchdog = new Thread(() => {
        try { WaitForSingleObject(hClient, 0xFFFFFFFF); }
        finally {
          CloseHandle(hClient);
          RequestShutdown();
        }
      }) { IsBackground = true, Name = "ClientWatchdog" };
      watchdog.SetApartmentState(ApartmentState.MTA);
      watchdog.Start();

      // Create the first pipe instances before signaling READY so client connects never race.
      var initialControlPipe = PrivilegedProtocol.CreateSecureNamedPipe(controlPipe, pipeSddl, 2, 16384, 16384);
      var initialCapturePipe = PrivilegedProtocol.CreateSecureNamedPipe(capturePipe, pipeSddl, 8, 262144, 16384);

      var controlThread = new Thread(() => ControlLoop(initialControlPipe)) { IsBackground = true, Name = "ControlPipe" };
      controlThread.SetApartmentState(ApartmentState.MTA);
      controlThread.Start();

      var captureThread = new Thread(() => CaptureAcceptLoop(initialCapturePipe)) { IsBackground = true, Name = "CapturePipe" };
      captureThread.SetApartmentState(ApartmentState.MTA);
      captureThread.Start();

      Console.Out.WriteLine("READY");
      Console.Out.Flush();

      shutdownEvent.Wait();
      inputWorker.ReleaseBlocking();
      captureManager.StopAll();
      WakePipe(controlPipe);
      WakePipe(capturePipe);
      try { controlThread.Join(1500); } catch {}
      try { captureThread.Join(1500); } catch {}
    }

    void RequestShutdown() {
      if (stopping) return;
      stopping = true;
      shutdownEvent.Set();
    }

    static void WakePipe(string name) {
      try {
        using (var c = new NamedPipeClientStream(".", name, PipeDirection.InOut)) c.Connect(200);
      } catch {}
    }

    void ControlLoop(SafePipeHandle firstPipe) {
      SafePipeHandle pending = firstPipe;
      while (!stopping) {
        SafePipeHandle handle = pending;
        pending = null;
        try {
          if (handle == null) handle = PrivilegedProtocol.CreateSecureNamedPipe(controlPipe, pipeSddl, 2, 16384, 16384);
          uint pid;
          if (!PrivilegedProtocol.WaitForPipeClient(handle, out pid)) {
            handle.Dispose();
            continue;
          }
          if (stopping || (int)pid != clientPid) {
            handle.Dispose();
            continue;
          }
          using (var stream = new NamedPipeServerStream(PipeDirection.InOut, false, true, handle)) {
            try { HandleControlSession(stream); }
            finally {
              // A broken reply pipe during input still needs to release any held keys/buttons.
              inputWorker.ReleaseBlocking();
            }
          }
        } catch {
          if (handle != null && !handle.IsClosed) handle.Dispose();
          if (!stopping) Thread.Sleep(100);
        }
      }
      if (pending != null && !pending.IsClosed) pending.Dispose();
    }

    void HandleControlSession(NamedPipeServerStream stream) {
      var authLine = PrivilegedProtocol.ReadBoundedLine(stream, 4096);
      if (String.IsNullOrEmpty(authLine)) return;
      var auth = Package.Json().Deserialize<Dictionary<string, object>>(authLine);
      if (auth == null || !auth.ContainsKey("v") || Convert.ToInt32(auth["v"]) != PrivilegedProtocol.ServiceProtocolVersion
          || !auth.ContainsKey("cmd") || auth["cmd"] as string != "auth"
          || !auth.ContainsKey("token") || !PrivilegedProtocol.FixedTimeEquals(auth["token"] as string, controlToken)) {
        PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new { v = 1, ok = false, error = "unauthorized" }));
        return;
      }
      PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new { v = 1, ok = true }));

      string line;
      while (!stopping && (line = PrivilegedProtocol.ReadBoundedLine(stream, 16384)) != null) {
        if (line.Length == 0) continue;
        Dictionary<string, object> req;
        try { req = Package.Json().Deserialize<Dictionary<string, object>>(line); }
        catch { return; }
        if (req == null || !req.ContainsKey("v") || Convert.ToInt32(req["v"]) != PrivilegedProtocol.ServiceProtocolVersion) return;

        object id = req.ContainsKey("id") ? req["id"] : null;
        string cmd = req.ContainsKey("cmd") ? req["cmd"] as string : null;
        if (cmd == "ping") {
          PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new { v = 1, id = id, ok = true }));
        } else if (cmd == "desktop_state") {
          var state = inputWorker.QueryDesktop();
          PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new {
            v = 1, id = id, ok = state.Available, desktop = state.DesktopName,
            secureDesktop = state.IsSecureDesktop, elevated = true
          }));
        } else if (cmd == "input") {
          var ev = req.ContainsKey("event") ? req["event"] as Dictionary<string, object> : null;
          bool protect = req.ContainsKey("protectStopHotkey") && req["protectStopHotkey"] is bool && (bool)req["protectStopHotkey"];
          var result = inputWorker.Apply(ev, protect);
          PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new {
            v = 1, id = id, ok = result.Ok, invalid = result.Invalid, timedOut = result.TimedOut,
            desktop = result.DesktopName, secureDesktop = result.IsSecureDesktop,
            hasHeldInput = result.HasHeldInput
          }));
        } else if (cmd == "release") {
          var result = inputWorker.Release();
          PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new {
            v = 1, id = id, ok = result.Ok, hasHeldInput = result.HasHeldInput
          }));
        } else if (cmd == "shutdown") {
          PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new { v = 1, id = id, ok = true }));
          RequestShutdown();
          return;
        } else {
          PrivilegedProtocol.WriteLine(stream, Package.Json().Serialize(new { v = 1, id = id, ok = false, error = "unsupported_cmd" }));
        }
      }
    }

    void CaptureAcceptLoop(SafePipeHandle firstPipe) {
      SafePipeHandle pending = firstPipe;
      while (!stopping) {
        SafePipeHandle handle = pending;
        pending = null;
        try {
          if (handle == null) handle = PrivilegedProtocol.CreateSecureNamedPipe(capturePipe, pipeSddl, 8, 262144, 16384);
          uint pid;
          if (!PrivilegedProtocol.WaitForPipeClient(handle, out pid)) {
            handle.Dispose();
            continue;
          }
          if (stopping) {
            handle.Dispose();
            break;
          }
          uint sidSession;
          string callerSid = PrivilegedProtocol.TryGetProcessUserSid(pid);
          if (!PrivilegedProtocol.TryGetProcessSessionId(pid, out sidSession)
              || sidSession != clientSessionId
              || !PrivilegedProtocol.FixedTimeEquals(callerSid, clientUserSid)) {
            handle.Dispose();
            continue;
          }
          var clientPipe = handle;
          var worker = new Thread(() => HandleCaptureClient(clientPipe)) { IsBackground = true };
          worker.SetApartmentState(ApartmentState.MTA);
          worker.Start();
        } catch {
          if (handle != null && !handle.IsClosed) handle.Dispose();
          if (!stopping) Thread.Sleep(100);
        }
      }
      if (pending != null && !pending.IsClosed) pending.Dispose();
    }

    void HandleCaptureClient(SafePipeHandle pipeHandle) {
      try {
        using (var stream = new NamedPipeServerStream(PipeDirection.InOut, false, true, pipeHandle)) {
          var reqLine = PrivilegedProtocol.ReadBoundedLine(stream, 2048);
          if (String.IsNullOrEmpty(reqLine)) return;
          var req = Package.Json().Deserialize<Dictionary<string, object>>(reqLine);
          if (req == null || !req.ContainsKey("v") || Convert.ToInt32(req["v"]) != PrivilegedProtocol.ServiceProtocolVersion
              || !req.ContainsKey("token") || !PrivilegedProtocol.FixedTimeEquals(req["token"] as string, captureToken)) {
            return;
          }
          string mode = req.ContainsKey("mode") ? req["mode"] as string : null;
          int width = req.ContainsKey("width") ? Convert.ToInt32(req["width"]) : 0;
          int height = req.ContainsKey("height") ? Convert.ToInt32(req["height"]) : 0;
          int fps = req.ContainsKey("fps") ? Convert.ToInt32(req["fps"]) : 30;
          bool onlySecure = req.ContainsKey("onlySecureDesktop") && req["onlySecureDesktop"] is bool && (bool)req["onlySecureDesktop"];

          if (fps < 1 || fps > 60) return;
          bool gpu = mode == "secure_dxgi";
          if (gpu && !onlySecure) return;
          if (mode == "secure_bgra" || mode == "secure_nv12" || gpu) {
            if (width < 160 || width > 4096 || (width & 1) != 0 || height < 64 || height > 4096 || (height & 1) != 0) return;
            captureManager.ServeSecureFrames(stream, width, height, fps, onlySecure, mode != "secure_bgra",
              gpu ? clientUserSid : null);
          } else if (mode == "y4m_i420" || mode == "y4m_i420_hdr") {
            if ((width != 0 || height != 0) && (width < 160 || width > 4096 || (width & 1) != 0 || height < 64 || height > 4096 || (height & 1) != 0)) return;
            captureManager.ServeY4mI420(stream, width, height, fps, mode == "y4m_i420_hdr");
          }
        }
      } catch {
        // Client disconnected cleanly.
      }
    }

    public void Dispose() {
      RequestShutdown();
      captureManager.StopAll();
      inputWorker.Dispose();
      shutdownEvent.Dispose();
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr hObject);
  }

  // Dedicated windowless MTA thread for SendInput with per-event input desktop checks.
  internal sealed class PureMtaInputWorker : IDisposable {
    internal struct InputOutcome {
      internal bool Ok;
      internal bool Invalid;
      internal bool TimedOut;
      internal string DesktopName;
      internal bool IsSecureDesktop;
      internal bool HasHeldInput;
    }

    internal struct DesktopOutcome {
      internal bool Available;
      internal string DesktopName;
      internal bool IsSecureDesktop;
    }

    readonly BlockingCollection<Action> queue = new BlockingCollection<Action>(256);
    readonly Thread workerThread;
    readonly RemoteInput input;
    readonly int inputTimeoutMs;
    volatile string lastDesktop = "Default";
    IntPtr assignedDesktop;
    string assignedDesktopName;
    bool lastInjectFailed;
    volatile bool disposed;

    internal PureMtaInputWorker(RemoteInput input = null, int inputTimeoutMs = 1200) {
      this.input = input ?? new RemoteInput(InjectWithDesktopSync);
      this.inputTimeoutMs = inputTimeoutMs;
      workerThread = new Thread(RunLoop) { IsBackground = true, Name = "PureMtaInputWorker" };
      workerThread.SetApartmentState(ApartmentState.MTA);
      workerThread.Start();
    }

    void RunLoop() {
      foreach (var work in queue.GetConsumingEnumerable()) {
        try { work(); } catch {}
      }
    }

    uint InjectWithDesktopSync(RemoteInput.NativeInput[] events) {
      lastInjectFailed = false;
      int size = Marshal.SizeOf(typeof(RemoteInput.NativeInput));
      uint sent = 0;
      for (int attempt = 0; attempt < 3 && sent == 0 && events.Length > 0; attempt++) {
        // Retry briefly if Windows is mid-transition between Default and Winlogon.
        if (attempt > 0) Thread.Sleep(15);
        if (!PrivilegedProtocol.SyncInputDesktopToCurrentThread(ref assignedDesktop, ref assignedDesktopName)) continue;
        lastDesktop = assignedDesktopName;
        sent = SendInput((uint)events.Length, events, size);
      }
      if (sent != events.Length) lastInjectFailed = true;
      return sent;
    }

    internal InputOutcome Apply(Dictionary<string, object> command, bool protectStopHotkey) {
      return RunOnWorker(() => {
        lastInjectFailed = false;
        bool ok = input.Apply(command, protectStopHotkey);
        return new InputOutcome {
          Ok = ok,
          // Distinguish an invalid command from a transient desktop-switch drop.
          Invalid = !ok && !lastInjectFailed,
          DesktopName = lastDesktop,
          IsSecureDesktop = !PrivilegedProtocol.IsDefaultDesktopName(lastDesktop),
          HasHeldInput = input.HasHeldInput
        };
      }, inputTimeoutMs, new InputOutcome { DesktopName = lastDesktop, TimedOut = true, HasHeldInput = true });
    }

    internal InputOutcome Release() {
      return RunOnWorker(() => new InputOutcome {
        Ok = input.Release(),
        DesktopName = lastDesktop,
        IsSecureDesktop = !PrivilegedProtocol.IsDefaultDesktopName(lastDesktop),
        HasHeldInput = input.HasHeldInput
      }, 1500, new InputOutcome { DesktopName = lastDesktop, TimedOut = true, HasHeldInput = true },
        discardIfLate: false); // A queued cleanup must still run if its caller times out.
    }

    internal void ReleaseBlocking() {
      Release();
    }

    internal DesktopOutcome QueryDesktop() {
      return RunOnWorker(() => {
        string desk;
        bool ok = PrivilegedProtocol.QueryInputDesktopName(out desk);
        if (ok && !String.IsNullOrEmpty(desk)) lastDesktop = desk;
        return new DesktopOutcome {
          Available = ok, DesktopName = ok ? desk : lastDesktop,
          IsSecureDesktop = ok && !PrivilegedProtocol.IsDefaultDesktopName(desk)
        };
      }, 1000, new DesktopOutcome());
    }

    T RunOnWorker<T>(Func<T> work, int timeoutMs, T unavailable, bool discardIfLate = true) {
      if (disposed) return unavailable;
      var result = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
      int claimed = 0;
      try {
        if (!queue.TryAdd(() => {
          if (discardIfLate && Interlocked.CompareExchange(ref claimed, 1, 0) != 0) return;
          try { result.TrySetResult(work()); }
          catch { result.TrySetResult(unavailable); }
        })) return unavailable;
      } catch (InvalidOperationException) { return unavailable; }
      if (result.Task.Wait(timeoutMs)) return result.Task.Result;
      // Do not inject an input command that was still queued when its request expired.
      if (discardIfLate) Interlocked.CompareExchange(ref claimed, 2, 0);
      return unavailable;
    }

    public void Dispose() {
      if (disposed) return;
      ReleaseBlocking();
      disposed = true;
      queue.CompleteAdding();
      if (workerThread.Join(1000)) {
        PrivilegedProtocol.CloseAssignedDesktop(assignedDesktop);
        queue.Dispose();
      }
    }

    [DllImport("user32.dll")] static extern uint SendInput(uint count, RemoteInput.NativeInput[] input, int size);
  }

  internal sealed class SecureCaptureManager {
    readonly string serviceDir;
    readonly object hubLock = new object();
    readonly Dictionary<string, BgraFanoutHub> bgraHubs = new Dictionary<string, BgraFanoutHub>(StringComparer.Ordinal);
    readonly List<Process> standaloneProcesses = new List<Process>();
    volatile bool stopping;

    internal SecureCaptureManager(string serviceDir) {
      this.serviceDir = serviceDir;
    }

    string CaptureExePath() {
      return Path.Combine(serviceDir, "Babagan.SecureCapture.exe");
    }

    internal void ServeSecureFrames(Stream clientStream, int width, int height, int fps, bool onlySecure, bool nv12,
        string shareUserSid = null) {
      if (stopping || !File.Exists(CaptureExePath())) return;
      string key = width + "x" + height + "@" + fps + ":" + onlySecure + ":" + nv12 + ":" + shareUserSid;
      BgraFanoutHub hub;
      BgraSubscriber subscriber;
      lock (hubLock) {
        if (stopping) return;
        if (!bgraHubs.TryGetValue(key, out hub) || hub.Stopped) {
          hub = new BgraFanoutHub(CaptureExePath(), width, height, fps, onlySecure, nv12, shareUserSid, () => {
            lock (hubLock) {
              BgraFanoutHub current;
              if (bgraHubs.TryGetValue(key, out current) && current == hub) bgraHubs.Remove(key);
            }
          });
          bgraHubs[key] = hub;
        }
        subscriber = hub.Subscribe(clientStream);
      }
      try {
        subscriber.RunUntilClosed();
      } finally {
        hub.Unsubscribe(subscriber);
      }
    }

    internal void ServeY4mI420(Stream clientStream, int width, int height, int fps, bool hdr) {
      if (stopping || !File.Exists(CaptureExePath())) return;
      var info = new ProcessStartInfo(CaptureExePath()) {
        UseShellExecute = false,
        CreateNoWindow = true,
        WindowStyle = ProcessWindowStyle.Hidden,
        RedirectStandardInput = true,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        WorkingDirectory = serviceDir,
        Arguments = "--mode " + (hdr ? "y4m-i420-hdr" : "y4m-i420") + " --width " + width + " --height " + height + " --fps " + fps
      };
      Process proc = null;
      try {
        proc = Process.Start(info);
        lock (hubLock) {
          if (stopping) { KillQuiet(proc); return; }
          standaloneProcesses.Add(proc);
        }
        var stderrDrain = new Thread(() => {
          try { var b = new byte[1024]; while (proc.StandardError.BaseStream.Read(b, 0, b.Length) > 0) {} } catch {}
        }) { IsBackground = true };
        stderrDrain.Start();

        var buffer = new byte[65536];
        var stdout = proc.StandardOutput.BaseStream;
        int read;
        while (!stopping && (read = stdout.Read(buffer, 0, buffer.Length)) > 0) {
          clientStream.Write(buffer, 0, read);
        }
      } catch {
        // Client disconnected or process ended.
      } finally {
        if (proc != null) {
          lock (hubLock) standaloneProcesses.Remove(proc);
          KillQuiet(proc);
          proc.Dispose();
        }
      }
    }

    internal void StopAll() {
      stopping = true;
      List<BgraFanoutHub> hubs;
      List<Process> procs;
      lock (hubLock) {
        hubs = new List<BgraFanoutHub>(bgraHubs.Values);
        bgraHubs.Clear();
        procs = new List<Process>(standaloneProcesses);
        standaloneProcesses.Clear();
      }
      foreach (var hub in hubs) hub.Stop();
      foreach (var proc in procs) { KillQuiet(proc); try { proc.Dispose(); } catch {} }
    }

    internal static void KillQuiet(Process proc) {
      if (proc == null) return;
      try { proc.StandardInput.Close(); } catch {}
      try {
        if (!proc.HasExited) {
          if (!proc.WaitForExit(400)) proc.Kill();
        }
      } catch {}
    }

    internal sealed class BgraSubscriber {
      readonly Stream stream;
      readonly object queueLock = new object();
      readonly ManualResetEventSlim hasData = new ManualResetEventSlim(false);
      byte[] pendingState;
      byte[] pendingFrame;
      volatile bool closed;

      internal BgraSubscriber(Stream stream) {
        this.stream = stream;
      }

      internal void Enqueue(byte[] packet, bool isStatePacket) {
        if (closed) return;
        lock (queueLock) {
          if (closed) return;
          if (isStatePacket) {
            // Deliver the current state ahead of its frame, even if the consumer stalls.
            pendingState = packet;
            pendingFrame = null;
          } else {
            pendingFrame = packet;
          }
          hasData.Set();
        }
      }

      internal void Close() {
        lock (queueLock) {
          if (closed) return;
          closed = true;
          hasData.Set();
        }
      }

      internal void RunUntilClosed() {
        try {
          while (!closed) {
            hasData.Wait(500);
            while (!closed) {
              byte[] next;
              lock (queueLock) {
                if (pendingState != null) {
                  next = pendingState;
                  pendingState = null;
                } else {
                  next = pendingFrame;
                  pendingFrame = null;
                }
                if (next == null) hasData.Reset();
              }
              if (next == null) break;
              stream.Write(next, 0, next.Length);
              stream.Flush();
            }
          }
        } catch {
          // The client disconnected.
        } finally {
          lock (queueLock) {
            closed = true;
            pendingState = pendingFrame = null;
            hasData.Dispose();
          }
        }
      }
    }

    sealed class BgraFanoutHub {
      readonly string exePath;
      readonly int width, height, fps;
      readonly bool onlySecure, nv12;
      readonly string shareUserSid;
      readonly Action onEmpty;
      readonly object subLock = new object();
      readonly List<BgraSubscriber> subscribers = new List<BgraSubscriber>();
      byte[] lastStatePacket;
      Process process;
      Thread pumpThread;
      volatile bool stopped;

      internal bool Stopped { get { return stopped; } }

      internal BgraFanoutHub(string exePath, int width, int height, int fps, bool onlySecure, bool nv12, string shareUserSid, Action onEmpty) {
        this.exePath = exePath;
        this.width = width;
        this.height = height;
        this.fps = fps;
        this.onlySecure = onlySecure;
        this.nv12 = nv12;
        this.shareUserSid = shareUserSid;
        this.onEmpty = onEmpty;
        StartProcess();
      }

      void StartProcess() {
        string mode = shareUserSid == null ? (nv12 ? "secure-nv12" : "secure-bgra") : "secure-dxgi";
        var args = "--mode " + mode + " --width " + width + " --height " + height + " --fps " + fps
          + (onlySecure ? " --only-secure-desktop" : "")
          + (shareUserSid == null ? "" : " --share-user-sid " + Package.Quote(shareUserSid));
        var info = new ProcessStartInfo(exePath) {
          UseShellExecute = false,
          CreateNoWindow = true,
          WindowStyle = ProcessWindowStyle.Hidden,
          RedirectStandardInput = true,
          RedirectStandardOutput = true,
          RedirectStandardError = true,
          WorkingDirectory = Path.GetDirectoryName(exePath),
          Arguments = args
        };
        process = Process.Start(info);
        var stderrThread = new Thread(() => {
          try { var b = new byte[1024]; while (process.StandardError.BaseStream.Read(b, 0, b.Length) > 0) {} } catch {}
        }) { IsBackground = true };
        stderrThread.Start();

        pumpThread = new Thread(PumpLoop) { IsBackground = true };
        pumpThread.Start();
      }

      internal BgraSubscriber Subscribe(Stream stream) {
        var sub = new BgraSubscriber(stream);
        lock (subLock) {
          if (stopped) { sub.Close(); return sub; }
          if (lastStatePacket != null) sub.Enqueue(lastStatePacket, true);
          subscribers.Add(sub);
        }
        return sub;
      }

      internal void Unsubscribe(BgraSubscriber sub) {
        sub.Close();
        bool empty;
        lock (subLock) {
          subscribers.Remove(sub);
          empty = subscribers.Count == 0;
        }
        if (empty) Stop();
      }

      void PumpLoop() {
        try {
          var stdout = process.StandardOutput.BaseStream;
          var header = new byte[25];
          while (!stopped) {
            if (!ReadExact(stdout, header, 0, 25)) break;
            uint magic = ((uint)header[0] << 24) | ((uint)header[1] << 16) | ((uint)header[2] << 8) | header[3];
            if (magic != 0x4247464Du) break;
            byte type = header[4];
            uint payloadLen = ((uint)header[21] << 24) | ((uint)header[22] << 16) | ((uint)header[23] << 8) | header[24];
            if (payloadLen > 64 * 1024 * 1024) break;
            var packet = new byte[25 + payloadLen];
            Buffer.BlockCopy(header, 0, packet, 0, 25);
            if (payloadLen > 0 && !ReadExact(stdout, packet, 25, (int)payloadLen)) break;

            bool isState = type == 1;
            List<BgraSubscriber> copy;
            lock (subLock) {
              if (isState) lastStatePacket = packet;
              copy = new List<BgraSubscriber>(subscribers);
            }
            for (int i = 0; i < copy.Count; i++) copy[i].Enqueue(packet, isState);
          }
        } catch {}
        finally { Stop(); }
      }

      static bool ReadExact(Stream stream, byte[] buffer, int offset, int count) {
        int remaining = count;
        int pos = offset;
        while (remaining > 0) {
          int read = stream.Read(buffer, pos, remaining);
          if (read <= 0) return false;
          pos += read;
          remaining -= read;
        }
        return true;
      }

      internal void Stop() {
        if (stopped) return;
        stopped = true;
        onEmpty();
        List<BgraSubscriber> copy;
        lock (subLock) {
          copy = new List<BgraSubscriber>(subscribers);
          subscribers.Clear();
        }
        foreach (var sub in copy) sub.Close();
        if (process != null) {
          KillQuiet(process);
          try { process.Dispose(); } catch {}
          process = null;
        }
      }
    }
  }
}
