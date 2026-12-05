using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Babagan {
  internal sealed partial class MeetingWindow {
    readonly PersonalDeviceApprovals personalApprovals = new PersonalDeviceApprovals(Package.Root);
    readonly Stopwatch personalClock = Stopwatch.StartNew();
    readonly PersonalDesktopSession personalDesktop = new PersonalDesktopSession();
    ulong personalDocumentEpoch;
    PersonalCapture personalCapture;
    PersonalTransportGate personalTransport;
    DesktopConsentNotice personalConsent;
    TaskCompletionSource<bool> personalDecision;
    PersonalEnrollment personalEnrollment;

    sealed class PersonalEnrollment {
      internal readonly string AccountId, DeviceId;
      internal volatile bool Cancelled;

      internal PersonalEnrollment(string accountId, string deviceId) {
        AccountId = accountId; DeviceId = deviceId;
      }
    }

    sealed class PersonalCapture {
      internal readonly string AccountId, DeviceId, SessionId;
      internal readonly Screen Monitor;
      internal readonly PersonalHostLease Authorization;
      internal bool GrantRequested, InputSuspended;
      internal DesktopActivityNotice Notice;

      internal PersonalCapture(string accountId, string deviceId, string sessionId, Screen monitor, PersonalHostLease authorization) {
        AccountId = accountId; DeviceId = deviceId; SessionId = sessionId; Monitor = monitor; Authorization = authorization;
      }

      internal bool Matches(string accountId, string deviceId) {
        return AccountId == accountId && DeviceId == deviceId;
      }
    }

    static string PersonalParameter(Dictionary<string, object> values, string key) {
      object value;
      return values.TryGetValue(key, out value) ? value as string : null;
    }

    async Task<object> PersonalRequest(string method, Dictionary<string, object> values) {
      if (values == null) throw new InvalidDataException();
      if (!captureDocumentReady && method != "personal.status" && method != "personal.cancelEnrollment") throw new InvalidOperationException();
      if (method == "personal.transport") {
        await personalTransport.Command(values);
        return new { ok = true };
      }
      if (method == "personal.stop" || method == "personal.request" || method == "personal.releaseControl") {
        var sessionId = PersonalParameter(values, "sessionId");
        if (!DisplayPicker.ValidId(sessionId)) throw new InvalidDataException();
        if (method == "personal.stop" && values.Count == 1) {
          personalTransport.StopSession(sessionId);
          StopPersonalCapture(sessionId);
          return new { ok = true };
        }
        var captureId = PersonalParameter(values, "personalSessionId");
        if (!DisplayPicker.ValidId(captureId)) throw new InvalidDataException();
        var active = personalCapture;
        if (method == "personal.releaseControl" && values.Count == 2) {
          var released = active != null && active.SessionId == captureId && PersonalSharing()
            && remoteControl.ReleasePersonalControl(sessionId, active.Notice);
          return new { ok = released && IsCurrentPersonalCapture(active) && PersonalSharing() };
        }
        var nickname = PersonalParameter(values, "nickname");
        if (method != "personal.request" || values.Count != 3 || nickname == null)
          throw new InvalidDataException();
        if (active == null || active.SessionId != captureId || !active.Authorization.Active
            || !IsCurrentPersonalCapture(active) || active.Notice == null || !active.Notice.Visible)
          return new { allowed = false, clipboard = false };
        bool requireSecureDesktop = personalDesktop.RequiresSecureDesktop(RemoteInput.IsOrdinaryDesktop);
        if (!PersonalSharing() || (requireSecureDesktop && !PersonalSecureDesktopReady) || remoteControl.IsReleasePending)
          return new { allowed = false, clipboard = false, retryable = true };
        var allowed = await remoteControl.RequestPersonal(sessionId, nickname, active.Notice,
          () => active.Authorization.Active && (!personalDesktop.Suspended || PersonalSecureDesktopReady), requireSecureDesktop);
        var retryable = !allowed && remoteControl.WasPersonalGrantInterrupted(sessionId, active.Notice) && PersonalSharing();
        return new { allowed, clipboard = allowed, retryable };
      }

      var accountId = PersonalParameter(values, "accountId");
      var deviceId = PersonalParameter(values, "deviceId");
      if (!DisplayPicker.ValidId(accountId) || !DisplayPicker.ValidId(deviceId)) throw new InvalidDataException();
      if (method == "personal.status" && values.Count == 2) return PersonalStatus(accountId, deviceId);
      if (method == "personal.enroll" && values.Count == 3) {
        var username = PersonalParameter(values, "username");
        if (String.IsNullOrWhiteSpace(username) || username.Length > 40) throw new InvalidDataException();
        username = RemoteControl.SanitizeDisplayName(username);
        if (username.Length == 0) throw new InvalidDataException();
        return await EnrollPersonalDevice(accountId, deviceId, username);
      }
      if (method == "personal.capture" && values.Count == 4) {
        var sessionId = PersonalParameter(values, "sessionId");
        var ticket = PersonalParameter(values, "ticket");
        if (!DisplayPicker.ValidId(sessionId) || !PersonalDeviceVerification.ValidTicket(ticket)) throw new InvalidDataException();
        return await RequestPersonalCapture(accountId, deviceId, sessionId, ticket);
      }
      if (method == "personal.cancelEnrollment" && values.Count == 2) {
        CancelPersonalEnrollment(accountId, deviceId);
        return new { ok = true };
      }
      if (method == "personal.forget" && values.Count == 2) {
        CancelPersonalEnrollment(accountId, deviceId);
        if (personalCapture != null && personalCapture.Matches(accountId, deviceId)) StopPersonalCapture();
        personalApprovals.Forget(accountId, deviceId);
        return new { ok = true };
      }
      throw new InvalidDataException();
    }

    static Screen PersonalMonitor() {
      return Environment.UserInteractive && SystemInformation.ScreenOrientation == ScreenOrientation.Angle0 ? SoleMonitor() : null;
    }

    bool PersonalEnvironmentReady() {
      return !closing && captureDocumentReady && !joined && !enablingService && helper.Available;
    }

    bool PersonalSecureDesktopReady { get { return privilegedHost.Connected && helper.SecureCaptureReady; } }

    bool CanAccessPersonalDesktop() {
      return personalDesktop.CanAccess(RemoteInput.IsOrdinaryDesktop, PersonalSecureDesktopReady);
    }

    object PersonalStatus(string accountId, string deviceId) {
      var enrolled = personalApprovals.Contains(accountId, deviceId);
      return new {
        enrolled,
        ready = enrolled && PersonalEnvironmentReady() && PersonalMonitor() != null && CanAccessPersonalDesktop()
          && (personalCapture != null ? personalCapture.Matches(accountId, deviceId) : !helper.CaptureActive),
        privileged = privilegedHost.Connected
      };
    }

    async Task<object> EnrollPersonalDevice(string accountId, string deviceId, string username) {
      if (closing || joined || personalEnrollment != null || personalCapture != null || helper.CaptureActive)
        return PersonalStatus(accountId, deviceId);
      var enrollment = personalEnrollment = new PersonalEnrollment(accountId, deviceId);
      var epoch = personalDocumentEpoch;
      try {
        if (!personalApprovals.Contains(accountId, deviceId)) {
          if (!await ConfirmPersonalDevice(username) || closing || joined || epoch != personalDocumentEpoch || enrollment.Cancelled)
            return PersonalStatus(accountId, deviceId);
          personalApprovals.Approve(accountId, deviceId);
        }
        if (!privilegedHost.Connected && PrivilegedHost.HasServiceBinaries(AppDomain.CurrentDomain.BaseDirectory))
          await EnablePrivilegedServiceAsync(enrollment);
        return PersonalStatus(accountId, deviceId);
      } finally {
        personalEnrollment = null;
      }
    }

    Task<bool> ConfirmPersonalDevice(string username) {
      var pending = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
      personalDecision = pending;
      try {
        personalConsent = new DesktopConsentNotice(this, "启用个人设备连接？",
          "当前客户端打开并登录此账号时，同账号已授权设备可连接查看和操作屏幕，并交换纯文本剪贴板。连接时本机会显示停止按钮和可用快捷键。Windows 将单独确认管理员远控安装。",
          "允许个人设备连接", "取消", () => FinishPersonalConsent(true), () => FinishPersonalConsent(false),
          "账号  " + username, "Babagan · 个人设备");
        personalConsent.Show();
      } catch {
        FinishPersonalConsent(false);
      }
      return pending.Task;
    }

    void CancelPersonalEnrollment(string accountId = null, string deviceId = null) {
      var enrollment = personalEnrollment;
      if (enrollment == null || accountId != null && (enrollment.AccountId != accountId || enrollment.DeviceId != deviceId)) return;
      enrollment.Cancelled = true;
      FinishPersonalConsent(false);
    }

    void FinishPersonalConsent(bool approved) {
      var notice = personalConsent;
      var pending = personalDecision;
      personalConsent = null;
      personalDecision = null;
      if (notice != null) notice.Dismiss();
      if (pending != null) pending.TrySetResult(approved);
    }

    async Task<object> RequestPersonalCapture(string accountId, string deviceId, string sessionId, string ticket) {
      var monitor = PersonalMonitor();
      if (!PersonalEnvironmentReady() || monitor == null || personalEnrollment != null || personalCapture != null
          || helper.CaptureActive || !CanAccessPersonalDesktop() || !personalApprovals.Contains(accountId, deviceId))
        throw new InvalidOperationException();

      var authorization = new PersonalHostLease(() => personalClock.ElapsedMilliseconds, ticket, (renewal, proof, cancellation) => renewal
        ? PersonalDeviceVerification.RenewHost(accountId, deviceId, sessionId, proof, cancellation)
        : PersonalDeviceVerification.VerifyHost(accountId, deviceId, sessionId, proof, cancellation));
      var active = personalCapture = new PersonalCapture(accountId, deviceId, sessionId, monitor, authorization);
      var granted = false;
      try {
        if (!await authorization.Verify() || !IsCurrentPersonalCapture(active) || !CanAccessPersonalDesktop())
          throw new InvalidOperationException();

        active.Notice = new DesktopActivityNotice(this);
        active.Notice.Present("同账号已授权设备", () => StopPersonalCapture(sessionId), personalDevice: true);
        if (personalCapture != active || !active.Notice.Visible || !authorization.Active) throw new InvalidOperationException();

        active.GrantRequested = true;
        var grant = await helper.GrantCapture(sessionId, allowRelayControl: true);
        bool requireSecureDesktop = personalDesktop.RequiresSecureDesktop(RemoteInput.IsOrdinaryDesktop);
        if (grant == null || (requireSecureDesktop && !PersonalSecureDesktopReady)
            || !IsCurrentPersonalCapture(active) || !authorization.Active)
          throw new InvalidOperationException();
        captureStartup.Start();
        updater.ActivityChanged();
        granted = true;
        // A fresh DXGI source on the locked desktop can fail before its secure
        // branch starts. The existing raw frame path can start on the agent pipe.
        return new { sessionId, mode = "native", port = grant.Port, token = grant.Token,
          personalGpuPreview = !requireSecureDesktop, personalVideoResolution = true };
      } finally {
        if (!granted && personalCapture == active) StopPersonalCapture();
      }
    }

    bool IsCurrentPersonalCapture(PersonalCapture active) {
      return personalCapture == active && PersonalEnvironmentReady() && PersonalMonitorMatches(active)
        && personalApprovals.Contains(active.AccountId, active.DeviceId);
    }

    bool PersonalMonitorMatches(PersonalCapture active) {
      return personalDesktop.MonitorMatches(RemoteInput.IsOrdinaryDesktop, () => SameMonitor(active.Monitor, PersonalMonitor()));
    }

    bool PersonalSharing() {
      var active = personalCapture;
      return !closing && !joined && captureDocumentReady && active != null && active.Authorization.Active
        && active.Notice != null && active.Notice.Visible && helper.CaptureActiveFor(active.SessionId);
    }

    async void CheckPersonalCapture() {
      CheckPersonalDesktop();
      var active = personalCapture;
      if (active == null) return;
      try {
        if (IsCurrentPersonalCapture(active) && await active.Authorization.RenewIfDue()) return;
      } catch { /* A failed renewal closes the capture. */ }
      if (personalCapture == active) StopPersonalCapture();
    }

    void CheckPersonalDesktop() {
      bool resumed = personalDesktop.TryResume(RemoteInput.IsOrdinaryDesktop);
      var active = personalCapture;
      if (active == null) return;
      if (resumed && (!active.Authorization.Active || !IsCurrentPersonalCapture(active))) {
        StopPersonalCapture();
        return;
      }

      bool suspend = personalDesktop.Suspended && !PersonalSecureDesktopReady;
      if (suspend && !active.GrantRequested) {
        StopPersonalCapture();
        return;
      }
      if (active.InputSuspended == suspend) return;
      active.InputSuspended = suspend;
      Reply(new { v = 1, @event = "personal.desktop", sessionId = active.SessionId, locked = suspend });
      if (suspend) remoteControl.PausePersonalControl(active.Notice);
    }

    void StopPersonalCapture(string sessionId = null) {
      var active = personalCapture;
      if (active == null || sessionId != null && active.SessionId != sessionId) return;
      personalTransport.StopSession(active.SessionId);
      if (!joined && !personalTransport.InUse) p2p.Reset(null);
      personalCapture = null;
      captureStartup.Stop();
      active.Authorization.Dispose();
      remoteControl.Stop();
      if (active.Notice != null) active.Notice.Dispose();
      if (active.GrantRequested) {
        helper.RevokeCapture(active.SessionId);
        if (helper.CaptureActiveFor(active.SessionId)) RecoverRevokedCapture(active.SessionId);
      }
      updater.ActivityChanged();
      Reply(new { v = 1, @event = "capture.ended", sessionId = active.SessionId });
    }

    async void RecoverRevokedCapture(string sessionId) {
      try { await Task.Delay(5000, cancel.Token); }
      catch (OperationCanceledException) { return; }
      if (closing || recoveringHelper || !helper.CaptureActiveFor(sessionId)) return;
      recoveringHelper = true;
      try {
        await Task.Run(() => helper.Stop(eofOnly: true, expectedCapture: sessionId));
      } catch (System.ComponentModel.Win32Exception) {
        if (!closing) status.Text = "正在恢复本机采集组件…";
      } finally { recoveringHelper = false; }
    }

    void InvalidatePersonalDocument() {
      personalSessionActive = false;
      if (personalTransport.InUse) p2p.Reset(null);
      personalDocumentEpoch++;
      CancelPersonalEnrollment();
      StopPersonalCapture();
    }
  }
}
