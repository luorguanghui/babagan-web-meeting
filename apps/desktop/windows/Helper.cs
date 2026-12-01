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
    Process process; readonly TaskCompletionSource<string> ready = new TaskCompletionSource<string>();
    readonly object activityLock = new object(); bool exited, captureActive;
    string pendingSession;
    TaskCompletionSource<DesktopCaptureGrant> pendingGrant;
    internal bool CaptureActive { get { lock(activityLock) return captureActive; } set { lock(activityLock) captureActive = value; } }
    internal event Action<string, bool> ActivityChanged;
    internal event Action Failed;
    internal async Task<string> Start(string directory) {
      var runtime = RuntimeDependencies.Load(directory);
      var info = new ProcessStartInfo(runtime.node) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, WorkingDirectory = directory, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
        Arguments = Package.Quote(Path.Combine(directory, "apps/native-capture/dist/desktop-host.js")) + " --origin " + Package.Quote(Package.Origin) + " --ffmpeg " + Package.Quote(runtime.ffmpeg) };
      info.EnvironmentVariables.Remove("NODE_OPTIONS"); info.EnvironmentVariables.Remove("NODE_PATH");
      info.EnvironmentVariables.Remove("BABAGAN_GSTREAMER_PYTHON"); info.EnvironmentVariables.Remove("BABAGAN_GSTREAMER_SCRIPT");
      info.EnvironmentVariables.Remove("BABAGAN_LIBWEBRTC_RTP");
      info.EnvironmentVariables.Remove("BABAGAN_DXGI_CURSOR_SEPARATION_VERIFIED");
      info.EnvironmentVariables.Remove("BABAGAN_GPU_HANDOFF_DIAGNOSTICS");
      info.EnvironmentVariables.Remove("BABAGAN_RTP_EVENT_LOG_DIR");
      info.EnvironmentVariables.Remove("BABAGAN_RTP_PACER_BURST_MS");
      info.EnvironmentVariables.Remove("BABAGAN_RTP_TEST_PLAYOUT_MAX_MS");
      var libwebrtc = Package.Child(directory, "runtime/libwebrtc/babagan_rtp.exe");
      if (File.Exists(libwebrtc)) info.EnvironmentVariables["BABAGAN_LIBWEBRTC_RTP"] = libwebrtc;
      var gstreamer = Package.Child(directory, "runtime/gstreamer/python.exe");
      if (File.Exists(gstreamer)) {
        foreach (var key in new[] { "GI_TYPELIB_PATH", "PYGI_DLL_DIRS", "GST_PYTHONPATH_1_0", "GST_PLUGIN_PATH", "GST_PLUGIN_PATH_1_0",
            "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "GST_PLUGIN_SCANNER", "GST_PLUGIN_SCANNER_1_0" })
          info.EnvironmentVariables.Remove(key);
        info.EnvironmentVariables["BABAGAN_GSTREAMER_PYTHON"] = gstreamer;
      }
      process = new Process { StartInfo = info, EnableRaisingEvents = true };
      process.OutputDataReceived += OnMessage;
      // Never put the capability-bearing stdout pipe in a file or diagnostic log.
      process.ErrorDataReceived += (_, e) => { /* Parent-owned helper sanitizes diagnostics; no content is persisted here. */ };
      process.Exited += (_, e) => {
        lock(activityLock) { exited = true; captureActive = false; if (pendingGrant != null) pendingGrant.TrySetResult(null); }
        var activity = ActivityChanged; if (activity != null) activity(null, false);
        ready.TrySetException(new IOException("本机采集组件提前退出。")); var handler = Failed; if (handler != null) handler();
      };
      process.Start(); process.BeginOutputReadLine(); process.BeginErrorReadLine();
      if (await Task.WhenAny(ready.Task, Task.Delay(20000)) != ready.Task) throw new IOException("本机采集组件启动超时。");
      return await ready.Task;
    }
    void OnMessage(object sender, DataReceivedEventArgs e) {
      if (e.Data == null) return;
      try {
        if (e.Data.Length > 8192) throw new InvalidDataException();
        var message = Package.Json().Deserialize<Dictionary<string, object>>(e.Data);
        if (message == null || !message.ContainsKey("v") || Convert.ToInt32(message["v"]) != 1) throw new InvalidDataException();
        var type = Convert.ToString(message["type"]);
        if (type == "ready") {
          var url = Convert.ToString(message["launchUrl"]);
          if (!Package.TrustedUrl(url) || !String.IsNullOrEmpty(new Uri(url).Fragment)) throw new InvalidDataException();
          ready.TrySetResult(url);
        } else if (type == "capture-grant") {
          var sessionId = message["sessionId"] as string;
          DesktopCaptureGrant grant = null;
          object rawPort, rawToken;
          if (message.TryGetValue("port", out rawPort) && rawPort is int && (int)rawPort >= 1024 && (int)rawPort <= 65535
              && message.TryGetValue("token", out rawToken) && rawToken is string && Regex.IsMatch((string)rawToken, @"\A[A-Za-z0-9_-]{43}\z"))
            grant = new DesktopCaptureGrant((int)rawPort, (string)rawToken);
          lock(activityLock) { if (!exited && pendingSession == sessionId && pendingGrant != null) pendingGrant.TrySetResult(grant); }
        } else if (type == "activity") {
          if (!(message["captureActive"] is bool)) throw new InvalidDataException();
          var active = (bool)message["captureActive"];
          object sessionId;
          message.TryGetValue("sessionId", out sessionId);
          lock(activityLock) { if (exited) return; captureActive = active; }
          var handler = ActivityChanged; if (handler != null) handler(sessionId as string, active);
        } else if (type == "error") { ready.TrySetException(new IOException("本机采集组件初始化失败。")); }
      } catch { ready.TrySetException(new InvalidDataException("本机采集组件响应无效。")); }
    }
    internal async Task<DesktopCaptureGrant> GrantCapture(string sessionId) {
      var completion = new TaskCompletionSource<DesktopCaptureGrant>(TaskCreationOptions.RunContinuationsAsynchronously);
      lock(activityLock) {
        if (exited || pendingGrant != null || captureActive) return null;
        pendingSession = sessionId;
        pendingGrant = completion;
      }
      try {
        if (!CaptureCommand("capture-grant", sessionId)) return null;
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
      try {
        var child = process;
        if (child == null || child.HasExited) return false;
        object payload = String.IsNullOrEmpty(pipeName) || String.IsNullOrEmpty(token)
          ? (object)new { v = 1, type = "secure-capture-config", pipe = (string)null, token = (string)null }
          : new { v = 1, type = "secure-capture-config", pipe = pipeName, token = token };
        child.StandardInput.WriteLine(Package.Json().Serialize(payload));
        child.StandardInput.Flush();
        return true;
      } catch (IOException) { return false; }
      catch (InvalidOperationException) { return false; }
    }
    bool CaptureCommand(string type, string sessionId) {
      try {
        var child = process;
        if (child == null || child.HasExited) return false;
        child.StandardInput.WriteLine(Package.Json().Serialize(new { v = 1, type = type, sessionId = sessionId }));
        child.StandardInput.Flush();
        return true;
      } catch (IOException) { return false; }
      catch (InvalidOperationException) { return false; }
    }
    internal bool Stop(bool eofOnly = false) {
      if (process == null) return true;
      var child = process; process = null;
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
