using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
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
      bool startInTray = Environment.GetEnvironmentVariable(Package.StartInTrayVariable) == "1";
      try {
        bool first;
        using (var mutex = new Mutex(true, Package.MutexName, out first)) {
          if (!first) {
            if (!startInTray) using (var signal = EventWaitHandle.OpenExisting(Package.MutexName + ".open")) signal.Set();
            return health == null ? 0 : 1;
          }
          ShellIdentity.StampInstalledShortcuts();
          using (var form = new MeetingWindow(health))
          using (var context = new ApplicationContext()) {
            form.FormClosed += (_, e) => context.ExitThread();
            form.Start(startInTray);
            Application.Run(context);
          }
          mutex.ReleaseMutex(); return 0;
        }
      } catch {
        if (!startInTray) MessageBox.Show("无法启动 Babagan 客户端。请重新运行安装器修复，或使用普通网页。", "Babagan", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
      }
    }
  }
  internal sealed partial class MeetingWindow : PlayerWindow {
    readonly WebView2 web = new WebView2(); readonly DesktopHelper helper = new DesktopHelper(); readonly PrivilegedHost privilegedHost = new PrivilegedHost(); readonly CancellationTokenSource cancel = new CancellationTokenSource();
    readonly ClientUpdater updater; readonly RemoteControl remoteControl; readonly string health;
    readonly RemoteCaptionButtons remoteCaption = new RemoteCaptionButtons();
    readonly Panel footer = new Panel { Dock = DockStyle.Bottom, Height = 28 };
    readonly Label status = new Label();
    readonly LinkLabel serviceAction = new LinkLabel();
    readonly DesktopTray tray;
    readonly SharingTaskbar sharingTaskbar = new SharingTaskbar(DesktopTaskbar.RemoveButton);
    PhysicalWebConnection webRoute;
    ClientStartup startup;
    const string RetryingStatus = "暂时无法打开会议页，正在自动重试。请检查网络或完成 Wi-Fi 登录。";
    readonly EventWaitHandle open, exitForUninstall; readonly System.Windows.Forms.Timer poll;
    bool integrationChecked;
    readonly DisplayPicker displayPicker;
    readonly P2pTransport p2p;
    readonly MeetingRtc meetingRtc = new MeetingRtc(AppDomain.CurrentDomain.BaseDirectory);
    readonly MeetingRtc screenRtc = new MeetingRtc(AppDomain.CurrentDomain.BaseDirectory, true);
    readonly MeetingMoq meetingMoq = new MeetingMoq(AppDomain.CurrentDomain.BaseDirectory);
    readonly NativeScreenReceiver screenReceiver;
    readonly System.Windows.Forms.Timer captureStartup = new System.Windows.Forms.Timer { Interval = 18000 };
    readonly Dictionary<CoreWebView2PermissionKind, CoreWebView2PermissionState> permissions = new Dictionary<CoreWebView2PermissionKind, CoreWebView2PermissionState>();
    ulong navigationId;
    bool captureDocumentReady;
    bool personalSessionActive;
    Screen pickerMonitor;
    bool joined, closing, closeReady, initialized, resourcesDisposed, enablingService; string updateState = "current";
    bool recoveringHelper;
    bool checkedAutomaticServiceUpgrade;
    DateTime nextHelperAttempt;
    internal MeetingWindow(string healthFile) {
      health = healthFile; Text = "Babagan · 会议"; Width = 1240; Height = 840; MinimumSize = new Size(860, 620); StartPosition = FormStartPosition.CenterScreen;
      Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
      BackColor = SystemInformation.HighContrast ? SystemColors.Window : ColorTranslator.FromHtml("#f8f8f7");
      Font = new Font("Microsoft YaHei UI", 9);
      web.Dock = DockStyle.Fill;
      status.Dock = DockStyle.Fill;
      status.Padding = new Padding(16, 0, 8, 0);
      status.TextAlign = ContentAlignment.MiddleLeft;
      status.AutoEllipsis = true;
      status.ForeColor = SystemInformation.HighContrast ? SystemColors.ControlText : ColorTranslator.FromHtml("#655e58");
      status.Text = "正在准备会议…";
      serviceAction.Dock = DockStyle.Right; serviceAction.AutoSize = true;
      serviceAction.TextAlign = ContentAlignment.MiddleRight;
      serviceAction.Padding = new Padding(8, 0, 16, 0);
      serviceAction.LinkColor = SystemInformation.HighContrast ? SystemColors.HotTrack : ColorTranslator.FromHtml("#a94300");
      serviceAction.ActiveLinkColor = SystemInformation.HighContrast ? SystemColors.HotTrack : ColorTranslator.FromHtml("#78350f");
      serviceAction.LinkBehavior = LinkBehavior.HoverUnderline; serviceAction.Visible = false;
      serviceAction.LinkClicked += async (_, e) => await EnablePrivilegedServiceAsync();
      footer.BackColor = SystemInformation.HighContrast ? SystemColors.Control : ColorTranslator.FromHtml("#f1f0ee");
      footer.Controls.Add(status); footer.Controls.Add(serviceAction);
      Controls.Add(web); Controls.Add(footer);
      ConfigurePlayerWindow(footer);
      tray = new DesktopTray(this);
      screenReceiver = new NativeScreenReceiver(AppDomain.CurrentDomain.BaseDirectory, this, web, Ui, Reply, tray.ShowWindow);
      open = new EventWaitHandle(false, EventResetMode.AutoReset, Package.MutexName + ".open");
      exitForUninstall = new EventWaitHandle(false, EventResetMode.AutoReset, Package.MutexName + ".uninstall");
      updater = new ClientUpdater(Package.Root, AppDomain.CurrentDomain.BaseDirectory,
        UpdateBusy, UpdateChanged, RestartForUpdate);
      var clock = Stopwatch.StartNew();
      p2p = new P2pTransport(AppDomain.CurrentDomain.BaseDirectory, Ui, Reply);
      personalTransport = new PersonalTransportGate(
        cmd => p2p.Command(new Dictionary<string,object> { { "command",cmd } }),
        (session,device,role) => !closing && !joined && captureDocumentReady &&
          (role == "viewer" || (personalCapture != null && personalCapture.SessionId == session &&
            personalCapture.DeviceId == device && PersonalSharing())),
        (session,device,id,ticket,role,token) => PersonalDeviceVerification.VerifyTransport(session,device,id,ticket,role,token));
      p2p.Resetting += personalTransport.Reset;
      p2p.SessionClosed += personalTransport.Forget;
      displayPicker = new DisplayPicker(() => clock.ElapsedMilliseconds, RevokeDesktopCapture);
      remoteControl = new RemoteControl(this, () => MeetingSharing() || PersonalSharing(),
        (id, transportRecovery) => {
          ResetRemoteCaption();
          Reply(new { v = 1, @event = "remoteControl.stopped", sessionId = id, recoverable = transportRecovery });
          if (personalCapture != null && !transportRecovery) StopPersonalCapture();
        },
        () => privilegedHost.Connected ? (IRemoteInputBackend)privilegedHost : null,
        (id, snap) => Reply(new {
          v = 1, @event = "remoteControl.cursor", sessionId = id,
          cursorType = snap.CursorType, shape = snap.Shape, x = snap.NormX, y = snap.NormY, locked = snap.Locked
        }),
        (id, note) => {
          var files = note.Files != null ? new List<object>(note.Files.Count) : null;
          if (note.Files != null) {
            for (int i = 0; i < note.Files.Count; i++) {
              var f = note.Files[i];
              files.Add(new { index = f.Index, name = f.Name, size = f.Size, lastModified = f.LastModifiedMs });
            }
          }
          Reply(new {
            v = 1, @event = "remoteControl.clipboardChanged", sessionId = id,
            seq = note.Seq, mode = note.Mode, text = note.Text, formats = note.Formats, files = files
          });
        },
        (id, reqId, format) => Reply(new {
          v = 1, @event = "remoteControl.clipboardRenderRequest", sessionId = id,
          requestId = reqId, format = format
        }));
      privilegedHost.StateChanged += () => Ui(SyncPrivilegedState);
      SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged;
      SystemEvents.SessionSwitch += OnSessionSwitch;
      if (PersonalDesktopSession.CurrentSessionIsLocked()) personalDesktop.KeepCapture(SessionSwitchReason.SessionLock);
      helper.ActivityChanged += (sessionId, capturing) => {
        Ui(() => {
          if (personalCapture != null && personalCapture.SessionId == sessionId) {
            if (capturing) captureStartup.Stop(); else StopPersonalCapture(sessionId);
          } else if (displayPicker.HasCapture(sessionId)) {
            if (capturing) captureStartup.Stop(); else displayPicker.Release(sessionId);
          }
          updater.ActivityChanged();
        });
      };
      helper.Failed += () => Ui(() => {
        if (helper.Available) return;
        StopPersonalCapture();
        displayPicker.Release();
        status.Text = "本机采集组件已退出，正在尝试恢复…";
      });
      captureStartup.Tick += (_, e) => { if (personalCapture != null) StopPersonalCapture(); else displayPicker.Release(); };
      poll = new System.Windows.Forms.Timer { Interval = 500 };
      var nextCheck = DateTime.UtcNow.AddMinutes(30);
      poll.Tick += async (_, e) => {
        displayPicker.Check();
        CheckPersonalCapture();
        if (initialized && !helper.Available) RecoverCaptureHelper();
        if (open.WaitOne(0)) tray.ShowWindow();
        if (exitForUninstall.WaitOne(0) && !UpdateBusy() && !closing) { tray.Exit(); return; }
        if (!initialized || closing) return;
        if (!integrationChecked) {
          try { integrationChecked = DesktopIntegration.RefreshHealthy(Package.Root, AppDomain.CurrentDomain.BaseDirectory,
            Registry.CurrentUser, ShellIdentity.Programs); }
          catch (Exception error) {
            // A restricted Start menu or registry must not break meetings.
            integrationChecked = true;
            Trace.TraceWarning("Babagan uninstall registration failed: " + error.Message);
          }
        }
        if (!startup.Ready && !joined && !personalSessionActive && personalCapture == null) CheckStartup();
        if (await updater.TryActivate(cancel.Token) || closing) return;
        if (await TryUpgradeInstalledServiceAsync() || closing) return;
        if ((!UpdateBusy() && updateState == "available") || DateTime.UtcNow >= nextCheck) {
          nextCheck = DateTime.UtcNow.AddMinutes(30);
          await updater.Check(cancel.Token);
        }
      };
      FormClosing += async (_, e) => {
        if (closeReady) return;
        bool shuttingDown = e.CloseReason == CloseReason.WindowsShutDown;
        if (closing) { e.Cancel = !shuttingDown; return; }
        if (tray.HideOnUserClosing(e)) return;
        var closeMessage = personalCapture != null ? "关闭客户端会停止个人设备连接。是否继续？" : "关闭客户端会离开会议并停止本机共享。是否继续？";
        if (e.CloseReason == CloseReason.UserClosing && (joined || helper.CaptureActive || personalCapture != null)
            && MessageBox.Show(closeMessage, "Babagan", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) { e.Cancel = true; return; }
        InvalidatePersonalDocument();
        displayPicker.RotateEpoch(false); remoteControl.Stop(); p2p.Reset(null); closing = true; cancel.Cancel(); poll.Stop();
        var release = remoteControl.PendingLocalRelease();
        if (!shuttingDown && !release.IsCompleted) {
          e.Cancel = true;
          // Keep pumping messages until buttons and keys from the local backend are released.
          await release;
          if (IsDisposed) return;
        }
        helper.Dispose(); privilegedHost.Dispose();
        closeReady = true;
        if (e.Cancel) Close();
      };
    }

    internal void Start(bool startInTray) {
      if (!IsHandleCreated) CreateHandle();
      if (!startInTray) tray.ShowWindow();
      poll.Start();
      BeginInvoke(new Action(async () => await Initialize()));
    }

    protected override void WndProc(ref Message message) {
      if (message.Msg == DesktopTaskbar.CreatedMessage && DesktopTaskbar.CreatedMessage != 0 && sharingTaskbar != null)
        sharingTaskbar.Refresh();
      if (remoteCaption != null) {
        bool pressing = remoteCaption.IsPressed;
        bool down = RemoteCaptionButtons.IsDown(message.Msg);
        bool captionButton = down || message.Msg == RemoteCaptionButtons.Up;
        bool capturedRelease = pressing && message.Msg == RemoteCaptionButtons.ClientUp;
        // Windows can route nonclient mouse messages with a different input source than the original press.
        // During a grant keep both local and remote caption clicks out of DefWindowProc's modal input loop.
        bool hasGrant = (captionButton || capturedRelease) && remoteControl != null && remoteControl.HasActiveGrant();
        Point? ownedPosition = null;
        if (hasGrant) {
          var packed = message.LParam.ToInt64();
          var point = new Point(unchecked((short)packed), unchecked((short)(packed >> 16)));
          if (capturedRelease) point = PointToScreen(point);
          if (WindowFromPoint(point) == Handle) ownedPosition = point;
        }
        int hit = down || (message.Msg == RemoteCaptionButtons.Up && ownedPosition.HasValue)
          ? message.WParam.ToInt32() : capturedRelease && ownedPosition.HasValue ? HitTestRemoteCaptionRelease(ownedPosition.Value) : 0;
        int action;
        // DefWindowProc tracks a caption press in a modal loop until the button is released.
        // Remote releases are serialized behind the WebView's acknowledgement of button down.
        bool handled = remoteCaption.Handle(message.Msg, hit, hasGrant, out action, ownedPosition);
        if (handled && down) {
          // Receive the eventual up even when the pointer leaves the window.
          Capture = true;
          if (!Capture) remoteCaption.Reset();
        } else if (pressing && !remoteCaption.IsPressed && Capture) Capture = false;
        if (handled) {
          message.Result = IntPtr.Zero;
          if (action != 0) Ui(() => {
            if (!remoteControl.HasActiveGrant()) return;
            if (action == RemoteCaptionButtons.Minimize) WindowState = FormWindowState.Minimized;
            else if (action == RemoteCaptionButtons.Close) Close();
            else WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
          });
          return;
        }
      }
      base.WndProc(ref message);
    }

    void ResetRemoteCaption() {
      bool pressing = remoteCaption.IsPressed;
      remoteCaption.Reset();
      if (pressing && IsHandleCreated && Capture) Capture = false;
    }

    int HitTestRemoteCaptionRelease(Point point) {
      var screen = unchecked((int)(((uint)point.X & 0xffff) | ((uint)point.Y & 0xffff) << 16));
      var hitTest = Message.Create(Handle, 0x0084, IntPtr.Zero, new IntPtr(screen)); // WM_NCHITTEST.
      base.WndProc(ref hitTest);
      return hitTest.Result.ToInt32();
    }

    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);

    void Ui(Action action) { if (closing || IsDisposed || !IsHandleCreated) return; try { BeginInvoke(action); } catch (InvalidOperationException) {} }
    async void RecoverCaptureHelper() {
      if (closing || recoveringHelper || DateTime.UtcNow < nextHelperAttempt) return;
      recoveringHelper = true;
      try {
        await helper.Start(AppDomain.CurrentDomain.BaseDirectory);
        if (!closing && helper.Available) SyncPrivilegedState();
      } catch {
        if (!closing) status.Text = "本机采集组件暂不可用，稍后自动重试。";
      } finally {
        nextHelperAttempt = DateTime.UtcNow.AddSeconds(5);
        recoveringHelper = false;
      }
    }

    void OnNetworkChanged(object sender, EventArgs e) {
      Ui(() => startup.NetworkChanged());
    }
    void CheckStartup() {
      startup.Tick(url => web.CoreWebView2.Navigate(url));
      if (startup.Retrying && !startup.Ready && status.Text != RetryingStatus) status.Text = RetryingStatus;
    }
    async Task Initialize() {
      if (closing) return;
      try {
        if (!Package.SupportedWebView(CoreWebView2Environment.GetAvailableBrowserVersionString())) throw new IOException("WebView2 运行时过旧。");
        var launch = await helper.Start(AppDomain.CurrentDomain.BaseDirectory);
        if (closing) return;
        var route = webRoute = new PhysicalWebConnection(cancel.Token);
        var options = new CoreWebView2EnvironmentOptions("--disable-features=MediaFoundationUseSWBRCForH264Camera,MediaFoundationUseSWBRCForH264Desktop --enable-features=WebRtcAV1HWEncode --disable-background-timer-throttling --disable-renderer-backgrounding --proxy-pac-url=" + route.PacUrl.AbsoluteUri);
        if (File.Exists(Path.Combine(PrivilegedProtocol.ServiceInstallDir, Package.WebRtcUdpConsentFile))) {
          try {
            options.SetAllowedPortRange(CoreWebView2AllowedPortRangeScope.WebRtc, CoreWebView2TransportProtocolKind.Udp,
              Package.WebRtcUdpFirst, Package.WebRtcUdpLast);
          } catch (NotImplementedException) { }
          catch (COMException) { }
        }
        var environment = await CoreWebView2Environment.CreateAsync(null, Package.Child(Package.Root, "webview-profile"), options);
        if (closing) return;
        environment.NewBrowserVersionAvailable += (_, e) => Ui(() => status.Text = "浏览器组件已更新，退出并重新启动客户端后生效。");
        await web.EnsureCoreWebView2Async(environment);
        if (closing) return;
        ObservePlayerFullscreen(web.CoreWebView2);
        Action refreshBrowserProcesses = () => {
          if (closing) return;
          route.SetBrowserProcesses(environment.GetProcessInfos().Where(process => process.Kind == CoreWebView2ProcessKind.Browser
            || process.Kind == CoreWebView2ProcessKind.Utility).Select(process => process.ProcessId));
        };
        environment.ProcessInfosChanged += (_, e) => refreshBrowserProcesses();
        refreshBrowserProcesses();
        web.CoreWebView2.ScreenCaptureStarting += (_, e) => sharingTaskbar.Observe(web.CoreWebView2.BrowserProcessId);
        web.CoreWebView2.Settings.AreHostObjectsAllowed = false;
        web.CoreWebView2.Settings.AreDevToolsEnabled = false;
        web.CoreWebView2.Settings.IsStatusBarEnabled = false;
        web.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
        web.CoreWebView2.Settings.IsPasswordAutosaveEnabled = false;
        web.CoreWebView2.Settings.IsGeneralAutofillEnabled = false;
        var startupClock = Stopwatch.StartNew();
        startup = new ClientStartup(launch, () => startupClock.ElapsedMilliseconds);
        web.CoreWebView2.NavigationStarting += (_, e) => {
          InvalidatePersonalDocument();
          var trusted = Package.TrustedUrl(e.Uri);
          if (trusted) {
            RestorePlayerWindow();
            p2p.Reset(null);
            meetingRtc.Reset();
            screenRtc.Reset();
            meetingMoq.Reset();
            joined = false;
            captureDocumentReady = false;
            navigationId = e.NavigationId;
            startup.Started(navigationId);
            RefreshPickerEpoch();
          } else e.Cancel = true;
          remoteControl.Stop();
          if (!trusted && (startup.Ready || e.IsUserInitiated)) External(e.Uri);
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
        web.CoreWebView2.WindowCloseRequested += (_, e) => InvalidatePersonalDocument();
        web.CoreWebView2.ProcessFailed += (_, e) => {
          RestorePlayerWindow();
          InvalidatePersonalDocument();
          p2p.Reset(null);
          meetingRtc.Reset();
          screenRtc.Reset();
          meetingMoq.Reset();
          captureDocumentReady = false;
          RefreshPickerEpoch();
          remoteControl.Stop();
        };
        web.CoreWebView2.NavigationCompleted += (_, e) => {
          if (closing || e.NavigationId != navigationId) return;
          captureDocumentReady = e.IsSuccess && e.HttpStatusCode < 400 && Package.TrustedUrl(web.CoreWebView2.Source);
          startup.Completed(e.NavigationId, captureDocumentReady);
          RefreshPickerEpoch();
          status.Text = !startup.Ready ? (startup.Retrying ? RetryingStatus : "正在准备会议…")
            : captureDocumentReady ? DefaultStatusText() : "Babagan 网页连接失败，请检查物理网络。";
        };
        await displayPicker.Register(web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync);
        if (closing) return;
        if (health != null) File.WriteAllText(health, "ready");
        NetworkChange.NetworkAddressChanged += OnNetworkChanged;
        initialized = true;
        CheckStartup();
        StartPrivilegedConnect();
        await updater.Check(cancel.Token);
      } catch { if (!closing) status.Text = "客户端启动失败。请检查网络，或重新运行安装器修复。"; }
    }
    string DefaultStatusText() {
      return "Babagan · Windows 客户端 " + Package.Version + (privilegedHost.Connected ? " · 高权限远控已就绪" : "");
    }
    Task<bool> privilegedConnection;
    Task<bool> ConnectPrivilegedService(int timeout) {
      if (closing) return Task.FromResult(false);
      if (privilegedConnection == null || privilegedConnection.IsCompleted)
        privilegedConnection = Task.Run(() => privilegedHost.TryConnect(timeout));
      return privilegedConnection;
    }
    void StartPrivilegedConnect() {
      ConnectPrivilegedService(1500).ContinueWith(t => Ui(SyncPrivilegedState), TaskScheduler.Default);
    }
    void SyncPrivilegedState() {
      if (closing || IsDisposed) return;
      bool connected = privilegedHost.Connected;
      if (connected) {
        helper.SetSecureCaptureConfig(privilegedHost.CapturePipeName, privilegedHost.CaptureToken);
      } else {
        helper.SetSecureCaptureConfig(null, null);
      }
      var svc = PrivilegedHost.QueryServiceStatus();
      serviceAction.Text = svc.Installed && !svc.UpToDate ? "更新 UAC/管理员远控服务" : "启用 UAC/管理员远控";
      serviceAction.Enabled = !enablingService;
      serviceAction.Visible = (svc.NeedsUpgrade || !connected) && PrivilegedHost.HasServiceBinaries(AppDomain.CurrentDomain.BaseDirectory);
      if (captureDocumentReady && !enablingService) status.Text = DefaultStatusText();
    }
    async Task<bool> TryUpgradeInstalledServiceAsync() {
      if (checkedAutomaticServiceUpgrade || UpdateBusy() || !RemoteInput.IsOrdinaryDesktop()) return false;
      try {
        var installed = VersionStore.Read(Package.Root);
        if (installed == null || installed.pendingHealth || installed.version != Package.Version ||
          !String.Equals(Package.Child(Package.Root, installed.current).TrimEnd(Path.DirectorySeparatorChar),
            AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) return false;
        checkedAutomaticServiceUpgrade = true;
        if (!PrivilegedHost.QueryServiceStatus().NeedsUpgrade ||
          !PrivilegedHost.HasServiceBinaries(AppDomain.CurrentDomain.BaseDirectory) ||
          !PrivilegedHost.RecordAutomaticUpgradeAttempt(Package.Root, PrivilegedProtocol.BundledServiceRevision)) return false;
      } catch (IOException) { return false; }
      catch (UnauthorizedAccessException) { return false; }
      catch (ArgumentException) { return false; }
      catch (InvalidOperationException) { return false; }
      await EnablePrivilegedServiceAsync(onlyUpgrade: true);
      return true;
    }
    async Task EnablePrivilegedServiceAsync(PersonalEnrollment enrollment = null, bool onlyUpgrade = false) {
      if (closing || enablingService) return;
      bool upgrade = PrivilegedHost.QueryServiceStatus().NeedsUpgrade;
      if ((onlyUpgrade && !upgrade) || (privilegedHost.Connected && !upgrade)) return;
      if (upgrade && enrollment == null && UpdateBusy()) return;
      enablingService = true;
      serviceAction.Enabled = false;
      status.Text = upgrade ? "正在随客户端更新 UAC／管理员远控服务（请在系统弹窗中确认）…"
        : "正在启用 UAC／管理员远控服务（请在系统弹窗中确认）…";
      try {
        if (!upgrade && await ConnectPrivilegedService(1000)) return;
        if (privilegedConnection != null) await privilegedConnection;
        if (closing || enrollment != null && enrollment.Cancelled) return;
        bool installed = await Task.Run(() => {
          if (enrollment != null && enrollment.Cancelled) return false;
          bool applied = PrivilegedHost.InstallOrUpgradeServiceElevated(AppDomain.CurrentDomain.BaseDirectory, onlyUpgrade: upgrade);
          if (upgrade || applied) privilegedHost.Disconnect();
          return applied;
        });
        if (upgrade || installed) await ConnectPrivilegedService(3000);
      } finally {
        enablingService = false;
        SyncPrivilegedState();
      }
    }
    void External(string value) {
      Uri uri; if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Scheme != "https" || uri.UserInfo.Length != 0) return;
      try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); } catch {}
    }
    async void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e) {
      object id = null;
      bool personal = false;
      var documentEpoch = personalDocumentEpoch;
      try {
        if (!Package.TrustedUrl(e.Source) || !Package.TrustedUrl(web.CoreWebView2.Source)) return;
        var json = e.WebMessageAsJson;
        if (json.Length > 131072) throw new InvalidDataException();
        var request = Package.Json().Deserialize<Dictionary<string, object>>(json);
        object type;
        if (request != null && request.TryGetValue("type", out type) && type as string == "displayPicker") {
          if (json.Length > 8192) throw new InvalidDataException();
          displayPicker.Receive(request, !closing && joined && captureDocumentReady);
          return;
        }
        if (request == null || !request.ContainsKey("v") || Convert.ToInt32(request["v"]) != 1 || !request.ContainsKey("id")) throw new InvalidDataException();
        id = request["id"]; if (!(id is string) || ((string)id).Length > 128) throw new InvalidDataException();
        var method = Convert.ToString(request["method"]); object result;
        if (json.Length > 18000 && method != "nativeReceiver.command") throw new InvalidDataException();
        if (json.Length > 8192 && method != "p2p.command" && method != "personal.transport" && method != "nativeReceiver.command" &&
            ((method != "remoteControl.clipboardWrite" && method != "remoteControl.clipboardRenderData"
              && method != "remoteControl.fileChunk" && method != "remoteControl.fileOffer") || json.Length > 16384)) throw new InvalidDataException();
        if (method == "client.info") {
          if (!startup.Ready && String.Equals(e.Source, web.CoreWebView2.Source, StringComparison.Ordinal)) {
            startup.ClientInfo(navigationId);
            if (startup.Ready) status.Text = DefaultStatusText();
          }
          var machineName = Environment.MachineName;
          var deviceName = RemoteControl.SanitizeDisplayName(machineName.Length > 80 ? machineName.Substring(0, 80) : machineName);
          var info = new Dictionary<string, object> {
            { "protocol", 1 }, { "platform", "windows" }, { "appVersion", Package.Version },
            { "screenCapture", true }, { "systemAudio", false }, { "nativeDisplayPicker", displayPicker.Registered },
            { "personalDevices", true }, { "deviceName", deviceName }, { "remoteControl", true }, { "autoUpdate", true }, { "updateState", updater.State }
          };
          if (meetingMoq.Available) info.Add("physicalMoq", 1);
          if (p2p.Available) {
            info.Add("p2pTransport", 1);
            info.Add("physicalRtc", 1);
            info.Add("physicalSfu", 1);
            info.Add("personalP2pTransport", 1);
            info.Add("p2pProbeRound", 1);
          }
          if (screenReceiver.Available) {
            info.Add("nativeScreenReceiver", 1);
            info.Add("nativeScreenSfuBuffer", 1);
            info.Add("nativeScreenSfuRate", 1);
            info.Add("nativeScreenClockedControl", 1);
            info.Add("nativeScreenCursor", 1);
            info.Add("nativeScreenPictureInPicture", 1);
          }
          result = info;
        }
        else if (method.StartsWith("nativeReceiver.", StringComparison.Ordinal)) {
          if (closing || !String.Equals(e.Source, web.CoreWebView2.Source, StringComparison.Ordinal)) return;
          screenReceiver.Request(method, request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null,
            captureDocumentReady && (joined || personalSessionActive));
          result = new { ok = true };
        }
        else if (method == "meeting.moq") {
          var parameters = request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null;
          if (closing || !captureDocumentReady || !joined || parameters == null || parameters.Count != 1 ||
              !parameters.ContainsKey("token") || !String.Equals(e.Source, web.CoreWebView2.Source, StringComparison.Ordinal))
            throw new InvalidOperationException();
          var epoch = navigationId;
          result = await meetingMoq.Open(parameters["token"] as string, cancel.Token);
          if (closing || navigationId != epoch || !joined) return;
        }
        else if (method == "meeting.rtc" || method == "meeting.sfu") {
          if (closing || !captureDocumentReady || !joined || request.ContainsKey("params") ||
              !String.Equals(e.Source, web.CoreWebView2.Source, StringComparison.Ordinal)) throw new InvalidOperationException();
          var epoch = navigationId;
          result = await (method == "meeting.sfu" ? screenRtc : meetingRtc).Open(cancel.Token);
          if (closing || navigationId != epoch || !joined) return;
        }
        else if (method == "p2p.command") {
          if (closing || !captureDocumentReady || !joined) throw new InvalidOperationException();
          p2p.Command(request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null);
          result = new { ok = true };
        }
        else if (method == "personal.sessionState") {
          personal = true;
          if (closing || !String.Equals(e.Source, web.CoreWebView2.Source, StringComparison.Ordinal)) return;
          var parameters = request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null;
          object active;
          if (parameters == null || parameters.Count != 1 ||
              !parameters.TryGetValue("active", out active) || !(active is bool)) throw new InvalidDataException();
          personalSessionActive = (bool)active;
          if (!personalSessionActive && !joined) screenReceiver.Reset();
          updater.ActivityChanged();
          result = new { active = personalSessionActive };
        } else if (method.StartsWith("personal.", StringComparison.Ordinal)) {
          personal = true;
          if (closing || !String.Equals(e.Source, web.CoreWebView2.Source, StringComparison.Ordinal)) return;
          result = await PersonalRequest(method, request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null);
        } else if (method == "meeting.state") {
          var parameters = request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null;
          if (parameters == null || parameters.Count != 1 || !parameters.ContainsKey("joined") || !(parameters["joined"] is bool)) throw new InvalidDataException();
          var nextJoined = (bool)parameters["joined"];
          if (joined != nextJoined) {
            joined = nextJoined;
            if (joined) {
              if (personalTransport.InUse) p2p.Reset("personal-session-ended");
              CancelPersonalEnrollment();
              StopPersonalCapture();
            }
            RefreshPickerEpoch();
          }
          if (!joined) { meetingRtc.Reset(); screenRtc.Reset(); meetingMoq.Reset(); }
          if (!joined && !personalTransport.InUse) p2p.Reset(null);
          if (!joined && !personalSessionActive) screenReceiver.Reset();
          if (!joined && personalCapture == null) remoteControl.Stop();
          updater.ActivityChanged(); result = new { joined = joined };
        } else if (method == "update.check") { await updater.Check(cancel.Token); result = updater.State; }
        else if (method == "capture.start" || method == "capture.stop") {
          var parameters = request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null;
          if (parameters == null || parameters.Count != 1 || !parameters.ContainsKey("sessionId")) throw new InvalidDataException();
          var sessionId = parameters["sessionId"] as string;
          if (!DisplayPicker.ValidId(sessionId)) throw new InvalidDataException();
          if (method == "capture.start") result = await RequestDesktopCapture(sessionId);
          else { displayPicker.Stop(sessionId, false); result = new { ok = true }; }
        }
        else if (method.StartsWith("remoteControl.", StringComparison.Ordinal)) {
          var parameters = request.ContainsKey("params") ? request["params"] as Dictionary<string, object> : null;
          if (parameters == null || !parameters.ContainsKey("sessionId") || !(parameters["sessionId"] is string)) throw new InvalidDataException();
          var sessionId = (string)parameters["sessionId"];
          Guid parsed;
          if (!Guid.TryParseExact(sessionId, "D", out parsed)) throw new InvalidDataException();
          if (method == "remoteControl.request" && parameters.Count == 2 && parameters.ContainsKey("nickname")) {
            var allowed = MeetingSharing() && await remoteControl.Request(sessionId, parameters["nickname"] as string);
            result = new { allowed, clipboard = allowed, clipboardV2 = allowed, fileTransfer = allowed, cursorHint = allowed };
          } else if (method == "remoteControl.input" && parameters.Count == 2 && parameters.ContainsKey("event")) {
            result = new { ok = await remoteControl.Apply(sessionId, parameters["event"] as Dictionary<string, object>) };
          } else if (method == "remoteControl.textFocus" && parameters.Count == 3 && parameters.ContainsKey("x")
              && parameters["x"] is int && parameters.ContainsKey("y") && parameters["y"] is int) {
            result = await remoteControl.ProbeTextFocus(sessionId, (int)parameters["x"], (int)parameters["y"]);
          } else if (method == "remoteControl.pulse" && parameters.Count == 1) {
            result = new { ok = remoteControl.Pulse(sessionId) };
          } else if (method == "remoteControl.clipboardRead" && parameters.Count == 1) {
            result = await remoteControl.ExchangeClipboard(sessionId);
          } else if (method == "remoteControl.clipboardWrite" && parameters.Count == 2 && parameters.ContainsKey("text") && parameters["text"] is string) {
            result = await remoteControl.ExchangeClipboard(sessionId, (string)parameters["text"]);
          } else if (method == "remoteControl.clipboardSyncFormats" && parameters.Count == 2 && parameters.ContainsKey("formats")
              && parameters["formats"] is System.Collections.ArrayList) {
            var list = (System.Collections.ArrayList)parameters["formats"];
            var formats = new List<string>(list.Count);
            for (int i = 0; i < list.Count; i++) { var s = list[i] as string; if (s != null) formats.Add(s); }
            result = remoteControl.SyncClipboardFormats(sessionId, formats);
          } else if (method == "remoteControl.clipboardRenderData" && parameters.ContainsKey("requestId") && parameters["requestId"] is string
              && parameters.ContainsKey("ok") && parameters["ok"] is bool) {
            var reqId = (string)parameters["requestId"];
            var ok = (bool)parameters["ok"];
            var data = parameters.ContainsKey("data") ? parameters["data"] as string : null;
            var finalChunk = !parameters.ContainsKey("final") || (parameters["final"] is bool && (bool)parameters["final"]);
            result = remoteControl.DeliverClipboardRenderData(sessionId, reqId, ok, data, finalChunk);
          } else if (method == "remoteControl.clipboardReadFormat" && parameters.Count == 2 && parameters.ContainsKey("format") && parameters["format"] is string) {
            result = await remoteControl.ReadClipboardFormat(sessionId, (string)parameters["format"]);
          } else if (method == "remoteControl.clipboardReadChunk" && parameters.Count == 4 && parameters.ContainsKey("token") && parameters["token"] is string
              && parameters.ContainsKey("offset") && parameters.ContainsKey("length")) {
            result = remoteControl.ReadClipboardChunk(sessionId, (string)parameters["token"], Convert.ToInt32(parameters["offset"]), Convert.ToInt32(parameters["length"]));
          } else if (method == "remoteControl.fileOffer") {
            result = remoteControl.FileOffer(sessionId, parameters);
          } else if (method == "remoteControl.fileChunk") {
            result = remoteControl.FileChunk(sessionId, parameters);
          } else if (method == "remoteControl.fileComplete" && parameters.Count == 2 && parameters.ContainsKey("transferId") && parameters["transferId"] is string) {
            result = await remoteControl.FileComplete(sessionId, (string)parameters["transferId"]);
          } else if (method == "remoteControl.fileCancel" && parameters.Count == 2 && parameters.ContainsKey("transferId") && parameters["transferId"] is string) {
            result = remoteControl.FileCancel(sessionId, (string)parameters["transferId"]);
          } else if (method == "remoteControl.filePullOpen" && parameters.Count == 3 && parameters.ContainsKey("transferId") && parameters["transferId"] is string
              && parameters.ContainsKey("fileIndices") && parameters["fileIndices"] is System.Collections.ArrayList) {
            var rawIndices = (System.Collections.ArrayList)parameters["fileIndices"];
            var indices = new List<int>(rawIndices.Count);
            for (int i = 0; i < rawIndices.Count; i++) indices.Add(Convert.ToInt32(rawIndices[i]));
            result = remoteControl.FilePullOpen(sessionId, (string)parameters["transferId"], indices);
          } else if (method == "remoteControl.filePullChunk" && parameters.Count == 5 && parameters.ContainsKey("transferId") && parameters["transferId"] is string
              && parameters.ContainsKey("fileIndex") && parameters.ContainsKey("offset") && parameters.ContainsKey("length")) {
            result = remoteControl.FilePullChunk(sessionId, (string)parameters["transferId"], Convert.ToInt32(parameters["fileIndex"]),
              Convert.ToInt64(parameters["offset"]), Convert.ToInt32(parameters["length"]));
          } else if (method == "remoteControl.filePullClose" && parameters.Count == 2 && parameters.ContainsKey("transferId") && parameters["transferId"] is string) {
            result = remoteControl.FilePullClose(sessionId, (string)parameters["transferId"]);
          } else if (method == "remoteControl.stop" && parameters.Count == 1) {
            remoteControl.Stop(sessionId); result = new { ok = true };
          } else throw new InvalidDataException();
        }
        else throw new InvalidDataException();
        if (!personal || documentEpoch == personalDocumentEpoch) Reply(new { v = 1, id = id, ok = true, result = result });
      } catch {
        if (id != null && (!personal || documentEpoch == personalDocumentEpoch)) {
          var error = personal ? new { code = "personal_unavailable", message = "此个人设备暂时无法连接。" }
            : new { code = "unsupported_request", message = "客户端不支持此请求。" };
          Reply(new { v = 1, id = id, ok = false, error });
        }
      }
    }

    bool MeetingSharing() {
      return !closing && joined && displayPicker.Capturing && helper.CaptureActive;
    }

    static Screen SoleMonitor() {
      return Screen.AllScreens.Length == 1 ? Screen.PrimaryScreen : null;
    }
    static bool SameMonitor(Screen expected, Screen current) {
      return expected != null && current != null && current.DeviceName == expected.DeviceName && current.Bounds == expected.Bounds;
    }
    void RefreshPickerEpoch() {
      // Tie the epoch sent before the picker opens to the current monitor topology.
      pickerMonitor = !closing && joined && captureDocumentReady && displayPicker.Registered ? SoleMonitor() : null;
      var epoch = displayPicker.RotateEpoch(pickerMonitor != null);
      if (captureDocumentReady && displayPicker.Registered)
        Reply(new { v = 1, type = "displayPicker.epoch", epoch = epoch });
    }
    async Task<object> RequestDesktopCapture(string id) {
      var browser = new { sessionId = id, mode = "browser" };
      var monitor = pickerMonitor;
      if (closing || !joined || !captureDocumentReady || personalCapture != null || helper.CaptureActive || !SameMonitor(monitor, SoleMonitor())) return browser;
      var selection = displayPicker.Consume(id);
      if (selection == null) return browser;
      var ready = false;
      try {
        var grant = await helper.GrantCapture(id);
        if (!displayPicker.IsCurrent(selection)) {
          if (selection.BackendUnavailable) return browser;
          return new { sessionId = id, mode = "cancel" };
        }
        if (grant == null || !SameMonitor(monitor, SoleMonitor())) return browser;
        captureStartup.Start();
        ready = true;
        return new { sessionId = id, mode = "native", port = grant.Port, token = grant.Token };
      } finally {
        if (!ready && displayPicker.IsCurrent(selection)) displayPicker.Release(id);
      }
    }
    void RevokeDesktopCapture(string id, bool notify) {
      captureStartup.Stop();
      helper.RevokeCapture(id);
      remoteControl.Stop();
      if (notify) Reply(new { v = 1, @event = "capture.ended", sessionId = id });
    }
    void Reply(object value) {
      if (closing || !initialized) return;
      try {
        var core = web.CoreWebView2;
        if (core != null && Package.TrustedUrl(core.Source)) core.PostWebMessageAsJson(Package.Json().Serialize(value));
      } catch (InvalidOperationException) {} catch (COMException) { /* The renderer may have stopped. */ }
    }
    void OnDisplaySettingsChanged(object sender, EventArgs e) {
      Ui(() => {
        RefreshPlayerBounds();
        var active = personalCapture;
        if (active == null) remoteControl.Stop();
        else if (!PersonalMonitorMatches(active)) StopPersonalCapture();
        RefreshPickerEpoch();
      });
    }
    void OnSessionSwitch(object sender, SessionSwitchEventArgs e) {
      Ui(() => {
        if (personalDesktop.KeepCapture(e.Reason)) CheckPersonalDesktop();
        else StopPersonalCapture();
        if (personalCapture == null) remoteControl.Stop();
        RefreshPickerEpoch();
      });
    }
    void UpdateChanged(string state, string text) {
      updateState = state; if (closing || IsDisposed) return;
      if (startup != null && startup.Ready) status.Text = text;
      var current = updater.State;
      Reply(new { v = 1, @event = "update.state", state = current.state, message = current.message, phase = current.phase,
        downloadedBytes = current.downloadedBytes, totalBytes = current.totalBytes, updateRevision = current.updateRevision });
    }
    bool UpdateBusy() {
      return joined || helper.CaptureActive || personalCapture != null || personalEnrollment != null ||
        personalSessionActive || personalTransport.InUse || enablingService || recoveringHelper;
    }
    Task<bool> RestartForUpdate(CancellationToken token) {
      return UpdateRestart.Request(AppDomain.CurrentDomain.BaseDirectory, () => !closing && !UpdateBusy(),
        () => !Visible, tray.Exit, token);
    }
    protected override void Dispose(bool disposing) {
      if (disposing && !resourcesDisposed) {
        resourcesDisposed = true;
        InvalidatePersonalDocument();
        closing = true;
        screenReceiver.Dispose();
        meetingRtc.Dispose();
        screenRtc.Dispose();
        meetingMoq.Dispose();
        p2p.Dispose();
        if (webRoute != null) webRoute.Dispose();
        NetworkChange.NetworkAddressChanged -= OnNetworkChanged;
        SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged; SystemEvents.SessionSwitch -= OnSessionSwitch;
        displayPicker.Stop(null, false); captureStartup.Dispose(); remoteControl.Dispose(); cancel.Cancel();
        helper.Dispose(); privilegedHost.Dispose(); poll.Dispose(); open.Dispose(); exitForUninstall.Dispose(); tray.Dispose(); sharingTaskbar.Dispose(); web.Dispose(); cancel.Dispose();
      }
      base.Dispose(disposing);
    }
  }
}
