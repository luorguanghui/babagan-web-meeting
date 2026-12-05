using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace Babagan {
  internal sealed class DesktopCaptureGrant {
    internal readonly int Port;
    internal readonly string Token;
    internal DesktopCaptureGrant(int port, string token) { Port = port; Token = token; }
  }

  internal sealed class DesktopHelper : IDisposable {
    Process process; TaskCompletionSource<string> ready;
    volatile Process secureCaptureProcess;
    readonly object activityLock = new object(); bool exited, captureActive;
    string pendingSession, activeSession;
    TaskCompletionSource<DesktopCaptureGrant> pendingGrant;
    internal bool Available { get { lock(activityLock) return !exited && ready != null && ready.Task.Status == TaskStatus.RanToCompletion; } }
    internal bool SecureCaptureReady {
      get {
        var configured = secureCaptureProcess;
        return configured != null && configured == process && Available;
      }
    }
    internal bool CaptureActive { get { lock(activityLock) return captureActive; } }
    internal bool CaptureActiveFor(string sessionId) {
      lock(activityLock) return captureActive && activeSession == sessionId;
    }
    internal event Action<string, bool> ActivityChanged;
    internal event Action Failed;
    internal async Task<string> Start(string directory) {
      var runtime = RuntimeDependencies.Load(directory);
      var info = new ProcessStartInfo(runtime.node) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, WorkingDirectory = directory, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
        Arguments = Package.Quote(Path.Combine(directory, "apps/native-capture/dist/desktop-host.js")) + " --origin " + Package.Quote(Package.Origin) + " --ffmpeg " + Package.Quote(runtime.ffmpeg) };
      info.EnvironmentVariables.Remove("NODE_OPTIONS"); info.EnvironmentVariables.Remove("NODE_PATH");
      info.EnvironmentVariables.Remove("BABAGAN_GSTREAMER_PYTHON"); info.EnvironmentVariables.Remove("BABAGAN_GSTREAMER_SCRIPT");
      var gstreamer = Package.Child(directory, "runtime/gstreamer/python.exe");
      if (File.Exists(gstreamer)) {
        foreach (var key in new[] { "GI_TYPELIB_PATH", "PYGI_DLL_DIRS", "GST_PYTHONPATH_1_0", "GST_PLUGIN_PATH", "GST_PLUGIN_PATH_1_0",
            "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "GST_PLUGIN_SCANNER", "GST_PLUGIN_SCANNER_1_0" })
          info.EnvironmentVariables.Remove(key);
        info.EnvironmentVariables["BABAGAN_GSTREAMER_PYTHON"] = gstreamer;
      }
      var child = new Process { StartInfo = info, EnableRaisingEvents = true };
      var startup = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
      child.OutputDataReceived += OnMessage;
      // Never put the capability-bearing stdout pipe in a file or diagnostic log.
      child.ErrorDataReceived += (_, e) => { /* Parent-owned helper sanitizes diagnostics; no content is persisted here. */ };
      child.Exited += (_, e) => {
        lock(activityLock) {
          if (process != child) return;
          exited = true; captureActive = false; activeSession = null;
          if (pendingGrant != null) pendingGrant.TrySetResult(null);
        }
        startup.TrySetException(new IOException("本机采集组件提前退出。"));
        var activity = ActivityChanged; if (activity != null) activity(null, false);
        var handler = Failed; if (handler != null) handler();
      };
      try {
        lock(activityLock) {
          if (process != null && !exited) throw new InvalidOperationException("采集组件已启动。");
          if (process != null) process.Dispose();
          process = child; ready = startup; exited = false;
          child.Start(); child.BeginOutputReadLine(); child.BeginErrorReadLine();
        }
        if (await Task.WhenAny(startup.Task, Task.Delay(20000)) != startup.Task) throw new IOException("本机采集组件启动超时。");
        return await startup.Task;
      } catch {
        if (process == child) Stop(true);
        else child.Dispose();
        throw;
      }
    }
    void OnMessage(object sender, DataReceivedEventArgs e) {
      if (e.Data == null) return;
      TaskCompletionSource<string> startup;
      lock(activityLock) {
        if (process != sender || exited) return;
        startup = ready;
      }
      try {
        if (e.Data.Length > 8192) throw new InvalidDataException();
        var message = Package.Json().Deserialize<Dictionary<string, object>>(e.Data);
        if (message == null || !message.ContainsKey("v") || Convert.ToInt32(message["v"]) != 1) throw new InvalidDataException();
        var type = Convert.ToString(message["type"]);
        if (type == "ready") {
          var url = Convert.ToString(message["launchUrl"]);
          if (!Package.TrustedUrl(url) || !String.IsNullOrEmpty(new Uri(url).Fragment)) throw new InvalidDataException();
          startup.TrySetResult(url);
        } else if (type == "capture-grant") {
          var sessionId = message["sessionId"] as string;
          DesktopCaptureGrant grant = null;
          object rawPort, rawToken;
          if (message.TryGetValue("port", out rawPort) && rawPort is int && (int)rawPort >= 1024 && (int)rawPort <= 65535
              && message.TryGetValue("token", out rawToken) && rawToken is string && Regex.IsMatch((string)rawToken, @"\A[A-Za-z0-9_-]{43}\z"))
            grant = new DesktopCaptureGrant((int)rawPort, (string)rawToken);
          lock(activityLock) { if (process == sender && !exited && pendingSession == sessionId && pendingGrant != null) pendingGrant.TrySetResult(grant); }
        } else if (type == "activity") {
          if (!(message["captureActive"] is bool)) throw new InvalidDataException();
          var active = (bool)message["captureActive"];
          object sessionId;
          message.TryGetValue("sessionId", out sessionId);
          lock(activityLock) {
            if (process != sender || exited) return;
            captureActive = active; activeSession = active ? sessionId as string : null;
          }
          var handler = ActivityChanged; if (handler != null) handler(sessionId as string, active);
        } else if (type == "error") { startup.TrySetException(new IOException("本机采集组件初始化失败。")); }
      } catch { startup.TrySetException(new InvalidDataException("本机采集组件响应无效。")); }
    }
    internal async Task<DesktopCaptureGrant> GrantCapture(string sessionId, bool allowRelayControl = false) {
      var completion = new TaskCompletionSource<DesktopCaptureGrant>(TaskCreationOptions.RunContinuationsAsynchronously);
      lock(activityLock) {
        if (exited || ready == null || ready.Task.Status != TaskStatus.RanToCompletion || pendingGrant != null || captureActive) return null;
        pendingSession = sessionId;
        pendingGrant = completion;
      }
      try {
        if (!CaptureCommand("capture-grant", sessionId, allowRelayControl)) return null;
        return await Task.WhenAny(completion.Task, Task.Delay(3000)) == completion.Task ? await completion.Task : null;
      } finally {
        lock(activityLock) {
          if (pendingGrant == completion) { pendingSession = null; pendingGrant = null; }
        }
      }
    }
    internal void RevokeCapture(string sessionId) {
      lock(activityLock) { if (pendingSession == sessionId && pendingGrant != null) pendingGrant.TrySetResult(null); }
      if (!CaptureCommand("capture-revoke", sessionId)) Stop(true);
    }
    internal bool SetSecureCaptureConfig(string pipeName, string token) {
      secureCaptureProcess = null;
      try {
        var child = process;
        if (child == null || child.HasExited) return false;
        bool configured = !String.IsNullOrEmpty(pipeName) && !String.IsNullOrEmpty(token);
        object payload = !configured
          ? (object)new { v = 1, type = "secure-capture-config", pipe = (string)null, token = (string)null }
          : new { v = 1, type = "secure-capture-config", pipe = pipeName, token = token };
        child.StandardInput.WriteLine(Package.Json().Serialize(payload));
        child.StandardInput.Flush();
        if (configured) secureCaptureProcess = child;
        return true;
      } catch (IOException) { return false; }
      catch (InvalidOperationException) { return false; }
    }
    bool CaptureCommand(string type, string sessionId, bool allowRelayControl = false) {
      try {
        var child = process;
        if (child == null || child.HasExited) return false;
        object payload = allowRelayControl
          ? (object)new { v = 1, type, sessionId, allowRelayControl = true }
          : new { v = 1, type, sessionId };
        child.StandardInput.WriteLine(Package.Json().Serialize(payload));
        child.StandardInput.Flush();
        return true;
      } catch (IOException) { return false; }
      catch (InvalidOperationException) { return false; }
    }
    internal bool Stop(bool eofOnly = false, string expectedCapture = null) {
      Process child;
      lock(activityLock) {
        child = process;
        if (child == null) return true;
        if (expectedCapture != null && (!captureActive || activeSession != expectedCapture)) return false;
        process = null;
        exited = true; captureActive = false; activeSession = null;
        if (ready != null) ready.TrySetCanceled();
        if (pendingGrant != null) pendingGrant.TrySetResult(null);
      }
      try {
        if (!child.HasExited) {
          if (!eofOnly) child.StandardInput.WriteLine("{\"v\":1,\"type\":\"stop\"}");
          child.StandardInput.Close();
          if (!child.WaitForExit(5000)) { child.Kill(); child.WaitForExit(2000); return false; }
        }
        return child.ExitCode == 0;
      } catch (InvalidOperationException) { return false; }
      catch (IOException) { try { if (!child.HasExited) child.Kill(); } catch {} return false; }
      finally { child.Dispose(); }
    }
    public void Dispose() { Stop(); }
  }
}
