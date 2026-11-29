using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Babagan {
  internal static class Client {
    [STAThread] static int Main(string[] args) {
      ShellIdentity.ApplyToProcess();
      Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
      if (args.Length == 2 && args[0] == "--smoke-test") {
        try {
          using (var helper = new DesktopHelper()) {
            Task.Run(() => helper.Start(AppDomain.CurrentDomain.BaseDirectory)).GetAwaiter().GetResult();
            if (!helper.Stop(true)) throw new IOException("本机组件在父进程管道关闭后未能正常退出。");
          }
          var version = CoreWebView2Environment.GetAvailableBrowserVersionString();
          if (!Package.SupportedWebView(version)) throw new Exception("需要 WebView2 156 或更新版本。");
          File.WriteAllText(args[1], "{\"ready\":true,\"captureStarted\":false,\"version\":\"" + Package.Version + "\"}"); return 0;
        } catch (Exception error) { try { File.WriteAllText(args[1], Package.Json().Serialize(new { ready = false, error = error.GetType().Name, message = error.Message })); } catch {} return 1; }
      }
      string health = args.Length == 2 && args[0] == "--health-file" ? args[1] : null;
      try {
        bool first;
        using (var mutex = new Mutex(true, Package.MutexName, out first)) {
          if (!first) { using (var signal = EventWaitHandle.OpenExisting(Package.MutexName + ".open")) signal.Set(); if (health != null) File.WriteAllText(health, "ready"); return 0; }
          ShellIdentity.StampInstalledShortcuts();
          using (var form = new MeetingWindow(health)) Application.Run(form);
          mutex.ReleaseMutex(); return 0;
        }
      } catch { MessageBox.Show("无法启动 Babagan 客户端。请重新运行安装器修复，或使用普通网页。", "Babagan", MessageBoxButtons.OK, MessageBoxIcon.Error); return 1; }
    }
  }
  internal sealed class MeetingWindow : Form {
    sealed class DesktopCaptureRequest {
      internal readonly string Id;
      internal readonly TaskCompletionSource<bool> Decision = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
      internal DesktopConsentNotice Notice;
      internal bool GrantRequested;
      internal DesktopCaptureRequest(string id) { Id = id; }
    }

    readonly WebView2 web = new WebView2(); readonly DesktopHelper helper = new DesktopHelper(); readonly CancellationTokenSource cancel = new CancellationTokenSource();
    readonly ClientUpdater updater; readonly RemoteControl remoteControl; readonly string health; readonly Label status = new Label(); readonly EventWaitHandle open; readonly System.Windows.Forms.Timer poll;
    readonly System.Windows.Forms.Timer captureStartup = new System.Windows.Forms.Timer { Interval = 18000 };
    readonly Dictionary<CoreWebView2PermissionKind, CoreWebView2PermissionState> permissions = new Dictionary<CoreWebView2PermissionKind, CoreWebView2PermissionState>();
    DesktopCaptureRequest desktopCapture;
    bool joined, closing, initialized, resourcesDisposed; string updateState = "current";
    internal MeetingWindow(string healthFile) {
      health = healthFile; Text = "Babagan · 会议"; Width = 1240; Height = 840; MinimumSize = new Size(860, 620); StartPosition = FormStartPosition.CenterScreen;
      Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath); BackColor = ColorTranslator.FromHtml("#fff7ed");
      Font = new Font("Microsoft YaHei UI", 9);
      web.Dock = DockStyle.Fill; status.Dock = DockStyle.Bottom; status.Height = 28; status.Padding = new Padding(12, 5, 0, 0); status.ForeColor = ColorTranslator.FromHtml("#68412b"); status.Text = "正在准备会议…";
      Controls.Add(web); Controls.Add(status);
      open = new EventWaitHandle(false, EventResetMode.AutoReset, Package.MutexName + ".open");
      updater = new ClientUpdater(Package.Root, AppDomain.CurrentDomain.BaseDirectory, () => joined || helper.CaptureActive, UpdateChanged);
      remoteControl = new RemoteControl(this, () => !closing && joined && helper.CaptureActive,
        id => Reply(new { v = 1, @event = "remoteControl.stopped", sessionId = id }));
      SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged;
      SystemEvents.SessionSwitch += OnSessionSwitch;
      helper.ActivityChanged += (sessionId, capturing) => {
        Ui(async () => {
          if (sessionId != null && desktopCapture != null && desktopCapture.Id == sessionId) {
            if (capturing) captureStartup.Stop(); else StopDesktopCapture(sessionId);
          }
          updater.ActivityChanged();
          if (!joined && !helper.CaptureActive && updateState == "available") await updater.Check(cancel.Token);
        });
      };
      helper.Failed += () => Ui(() => {
        StopDesktopCapture();
        status.Text = "本机采集组件已退出；重新打开客户端可恢复高质量共享。";
      });
      captureStartup.Tick += (_, e) => StopDesktopCapture();
      poll = new System.Windows.Forms.Timer { Interval = 500 };
      var nextCheck = DateTime.UtcNow.AddMinutes(30);
      poll.Tick += async (_, e) => {
        if (open.WaitOne(0)) { if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal; Show(); Activate(); }
        if (initialized && DateTime.UtcNow >= nextCheck) { nextCheck = DateTime.UtcNow.AddMinutes(30); await updater.Check(cancel.Token); }
      };
      poll.Start(); Shown += async (_, e) => await Initialize();
      FormClosing += (_, e) => {
        if (closing) return;
        if ((joined || helper.CaptureActive) && MessageBox.Show("关闭客户端会离开会议并停止本机共享。是否继续？", "Babagan", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) { e.Cancel = true; return; }
        StopDesktopCapture(); remoteControl.Stop(); closing = true; cancel.Cancel(); poll.Stop();
        // Stop our own helper before permitting a pending update to activate.
        helper.Dispose(); joined = false; helper.CaptureActive = false; updater.TryActivate();
      };
    }
    void Ui(Action action) { if (closing || IsDisposed || !IsHandleCreated) return; try { BeginInvoke(action); } catch (InvalidOperationException) {} }
    async Task Initialize() {
      try {
        if (!Package.SupportedWebView(CoreWebView2Environment.GetAvailableBrowserVersionString())) throw new IOException("WebView2 运行时过旧。");
        var launch = await helper.Start(AppDomain.CurrentDomain.BaseDirectory);
        var options = new CoreWebView2EnvironmentOptions("--disable-features=MediaFoundationUseSWBRCForH264Camera,MediaFoundationUseSWBRCForH264Desktop --enable-features=WebRtcAV1HWEncode --disable-background-timer-throttling --disable-renderer-backgrounding");
        var environment = await CoreWebView2Environment.CreateAsync(null, Package.Child(Package.Root, "webview-profile"), options);
        environment.NewBrowserVersionAvailable += (_, e) => Ui(() => status.Text = "浏览器组件已更新，下次打开客户端生效。");
        await web.EnsureCoreWebView2Async(environment);
        web.CoreWebView2.Settings.AreHostObjectsAllowed = false;
        web.CoreWebView2.Settings.AreDevToolsEnabled = false;
        web.CoreWebView2.Settings.IsStatusBarEnabled = false;
        web.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
        web.CoreWebView2.Settings.IsPasswordAutosaveEnabled = false;
        web.CoreWebView2.Settings.IsGeneralAutofillEnabled = false;
        web.CoreWebView2.NavigationStarting += (_, e) => {
          remoteControl.Stop();
          if (!Package.TrustedUrl(e.Uri)) { e.Cancel = true; External(e.Uri); }
          else { joined = false; StopDesktopCapture(); }
        };
        web.CoreWebView2.FrameNavigationStarting += (_, e) => { if (!Package.TrustedUrl(e.Uri) && e.Uri != "about:blank") e.Cancel = true; };
        web.CoreWebView2.NewWindowRequested += (_, e) => { e.Handled = true; if (Package.TrustedUrl(e.Uri)) web.CoreWebView2.Navigate(e.Uri); else External(e.Uri); };
        web.CoreWebView2.PermissionRequested += (_, e) => {
          if (!Package.TrustedUrl(e.Uri)) { e.State = CoreWebView2PermissionState.Deny; return; }
          string kind = e.PermissionKind.ToString();
          if (kind == "LocalNetworkAccess" || kind == "LoopbackNetwork") { e.State = CoreWebView2PermissionState.Allow; return; }
          if (e.PermissionKind != CoreWebView2PermissionKind.Microphone && e.PermissionKind != CoreWebView2PermissionKind.Camera) { e.State = CoreWebView2PermissionState.Default; return; }
          CoreWebView2PermissionState decision;
          if (!permissions.TryGetValue(e.PermissionKind, out decision)) {
            string name = e.PermissionKind == CoreWebView2PermissionKind.Microphone ? "麦克风" : "摄像头";
            decision = MessageBox.Show("允许 Babagan 在会议中使用" + name + "？", "设备权限", MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny; permissions[e.PermissionKind] = decision;
          }
          e.State = decision;
        };
        web.CoreWebView2.WebMessageReceived += OnMessage;
        web.CoreWebView2.ProcessFailed += (_, e) => { StopDesktopCapture(); remoteControl.Stop(); };
        web.CoreWebView2.NavigationCompleted += (_, e) => { if (!closing) status.Text = e.IsSuccess ? "Babagan · Windows 客户端 " + Package.Version : "网页连接失败，请检查网络后重新打开客户端。"; };
        if (health != null) File.WriteAllText(health, "ready");
        initialized = true; web.CoreWebView2.Navigate(Package.ClientStartUrl(launch));
        updater.TryActivate(); await updater.Check(cancel.Token);
      } catch { status.Text = "客户端启动失败。请检查网络，或重新运行安装器修复。"; }
    }
    void External(string value) {
      Uri uri; if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Scheme != "https" || uri.UserInfo.Length != 0) return;
      try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); } catch {}
    }
    async void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e) {
      object id = null;
      try {
        if (!Package.TrustedUrl(e.Source) || !Package.TrustedUrl(web.CoreWebView2.Source)) return;
        if (e.WebMessageAsJson.Length > 8192) throw new InvalidDataException();
        var request = Package.Json().Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
        if (request == null || !request.ContainsKey("v") || Convert.ToInt32(request["v"]) != 1 || !request.ContainsKey("id")) throw new InvalidDataException();
        id = request["id"]; if (!(id is string) || ((string)id).Length > 128) throw new InvalidDataException();
        var method = Convert.ToString(request["method"]); object result;
        if (method == "client.info") result = new { protocol = 1, platform = "windows", appVersion = Package.Version, screenCapture = true, systemAudio = false, nativeDisplayConsent = true, remoteControl = true, autoUpdate = true, updateState = updater.State };
        else if (method == "meeting.state") {
          var parameters = request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null;
          if (parameters == null || parameters.Count != 1 || !parameters.ContainsKey("joined") || !(parameters["joined"] is bool)) throw new InvalidDataException();
          joined = (bool)parameters["joined"];
          if (!joined) { StopDesktopCapture(); remoteControl.Stop(); }
          updater.ActivityChanged(); if (!joined && !helper.CaptureActive && updateState == "available") await updater.Check(cancel.Token); result = new { joined = joined };
        } else if (method == "update.check") { await updater.Check(cancel.Token); result = updater.State; }
        else if (method == "capture.start" || method == "capture.stop") {
          var parameters = request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null;
          if (parameters == null || parameters.Count != 1 || !parameters.ContainsKey("sessionId")) throw new InvalidDataException();
          var sessionId = parameters["sessionId"] as string;
          Guid parsed;
          if (!Guid.TryParseExact(sessionId, "D", out parsed) || sessionId != parsed.ToString("D")) throw new InvalidDataException();
          if (method == "capture.start") result = await RequestDesktopCapture(sessionId);
          else { StopDesktopCapture(sessionId, false); result = new { ok = true }; }
        }
        else if (method.StartsWith("remoteControl.", StringComparison.Ordinal)) {
          var parameters = request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null;
          if (parameters == null || !parameters.ContainsKey("sessionId") || !(parameters["sessionId"] is string)) throw new InvalidDataException();
          var sessionId = (string)parameters["sessionId"];
          Guid parsed;
          if (!Guid.TryParseExact(sessionId, "D", out parsed)) throw new InvalidDataException();
          if (method == "remoteControl.request" && parameters.Count == 2 && parameters.ContainsKey("nickname")) {
            result = new { allowed = await remoteControl.Request(sessionId, parameters["nickname"] as string) };
          } else if (method == "remoteControl.input" && parameters.Count == 2 && parameters.ContainsKey("event")) {
            result = new { ok = remoteControl.Apply(sessionId, parameters["event"] as Dictionary<string, object>) };
          } else if (method == "remoteControl.pulse" && parameters.Count == 1) {
            result = new { ok = remoteControl.Pulse(sessionId) };
          } else if (method == "remoteControl.stop" && parameters.Count == 1) {
            remoteControl.Stop(sessionId); result = new { ok = true };
          } else throw new InvalidDataException();
        }
        else throw new InvalidDataException();
        Reply(new { v = 1, id = id, ok = true, result = result });
      } catch { if (id != null) Reply(new { v = 1, id = id, ok = false, error = new { code = "unsupported_request", message = "客户端不支持此请求。" } }); }
    }
    async Task<object> RequestDesktopCapture(string id) {
      if (closing || !joined || desktopCapture != null || helper.CaptureActive) throw new InvalidOperationException();
      if (Screen.AllScreens.Length != 1) return new { sessionId = id, mode = "browser" };
      var monitor = Screen.PrimaryScreen;
      var request = new DesktopCaptureRequest(id);
      desktopCapture = request;
      var ready = false;
      try {
        // Modeless consent keeps the WebView message loop available for cancellation.
        request.Notice = new DesktopConsentNotice(this, "共享整个屏幕？",
          "会议中的其他人将能看到主显示器上的画面。你可以通过屏幕顶部的按钮停止共享。", "开始共享", "取消",
          () => request.Decision.TrySetResult(true), () => request.Decision.TrySetResult(false),
          "主显示器 · 仅画面", "Babagan · 屏幕共享");
        request.Notice.Show();
        var decided = await Task.WhenAny(request.Decision.Task, Task.Delay(40000, cancel.Token));
        if (desktopCapture != request || decided != request.Decision.Task || !await request.Decision.Task)
          return new { sessionId = id, mode = "cancel" };
        request.Notice.Dismiss();
        request.Notice = null;
        if (closing || !joined || Screen.AllScreens.Length != 1 || Screen.PrimaryScreen.DeviceName != monitor.DeviceName
            || Screen.PrimaryScreen.Bounds != monitor.Bounds) return new { sessionId = id, mode = "cancel" };
        remoteControl.SetSharingNotice(true, () => StopDesktopCapture(id));
        request.GrantRequested = true;
        var grant = await helper.GrantCapture(id);
        if (desktopCapture != request) return new { sessionId = id, mode = "cancel" };
        if (grant == null) throw new IOException("本机组件未能授权本次共享。");
        captureStartup.Start();
        ready = true;
        return new { sessionId = id, mode = "native", port = grant.Port, token = grant.Token };
      } finally {
        if (!ready && desktopCapture == request) StopDesktopCapture(id, false);
      }
    }
    void StopDesktopCapture(string id = null, bool notify = true) {
      var request = desktopCapture;
      if (request == null || (id != null && request.Id != id)) return;
      desktopCapture = null;
      captureStartup.Stop();
      request.Decision.TrySetResult(false);
      if (request.Notice != null) request.Notice.Dismiss();
      if (request.GrantRequested) helper.RevokeCapture(request.Id);
      remoteControl.SetSharingNotice(false, null);
      remoteControl.Stop();
      if (notify) Reply(new { v = 1, @event = "capture.ended", sessionId = request.Id });
    }
    void Reply(object value) {
      if (closing || !initialized) return;
      try {
        var core = web.CoreWebView2;
        if (core != null && Package.TrustedUrl(core.Source)) core.PostWebMessageAsJson(Package.Json().Serialize(value));
      } catch (InvalidOperationException) {} catch (COMException) { /* The renderer may have stopped. */ }
    }
    void OnDisplaySettingsChanged(object sender, EventArgs e) { Ui(() => { StopDesktopCapture(); remoteControl.Stop(); }); }
    void OnSessionSwitch(object sender, SessionSwitchEventArgs e) { Ui(() => { StopDesktopCapture(); remoteControl.Stop(); }); }
    void UpdateChanged(string state, string text) {
      updateState = state; if (closing || IsDisposed) return; status.Text = text;
      var current = updater.State;
      Reply(new { v = 1, @event = "update.state", state = current.state, message = current.message, phase = current.phase,
        downloadedBytes = current.downloadedBytes, totalBytes = current.totalBytes, updateRevision = current.updateRevision });
    }
    protected override void Dispose(bool disposing) {
      if (disposing && !resourcesDisposed) { resourcesDisposed = true; closing = true; SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged; SystemEvents.SessionSwitch -= OnSessionSwitch; StopDesktopCapture(null, false); captureStartup.Dispose(); remoteControl.Dispose(); cancel.Cancel(); helper.Dispose(); poll.Dispose(); open.Dispose(); web.Dispose(); cancel.Dispose(); }
      base.Dispose(disposing);
    }
  }
}
