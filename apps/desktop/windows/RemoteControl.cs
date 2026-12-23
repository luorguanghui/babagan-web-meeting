using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;
using Interlocked = System.Threading.Interlocked;
using Volatile = System.Threading.Volatile;
using System.Windows.Forms;

namespace Babagan {
  internal sealed class RemoteCaptionButtons {
    internal const int Up = 0x00A2, ClientUp = 0x0202, Minimize = 8, Maximize = 9, Close = 20;
    private int pressed;
    private Point? pressedPosition;

    internal bool IsPressed { get { return pressed != 0; } }
    internal void Reset() { pressed = 0; pressedPosition = null; }

    internal static bool IsDown(int message) { return message == 0x00A1 || message == 0x00A3; } // WM_NCLBUTTONDOWN/DBLCLK.

    internal bool Handle(int message, int hit, bool hasGrant, out int action, Point? ownedPosition = null) {
      action = 0;
      if (IsDown(message)) {
        pressed = hasGrant && (hit == Minimize || hit == Maximize || hit == Close) ? hit : 0;
        pressedPosition = pressed != 0 ? ownedPosition : null;
        return pressed != 0;
      }
      if (message == Up || message == ClientUp) {
        // The routed nonclient down can disagree with a later WM_NCHITTEST at the same point.
        bool samePoint = pressedPosition.HasValue && pressedPosition == ownedPosition;
        if (hasGrant && pressed != 0 && (hit == pressed || samePoint)) action = pressed;
        Reset();
        return action != 0;
      }
      if (message == 0x001F || message == 0x0215) Reset(); // Cancel mode or capture changed.
      return false;
    }
  }

  internal sealed class RemoteControlLease {
    readonly Func<bool> eligible;
    readonly Func<long> now;
    readonly Action<string, bool> stopped;
    string session;
    long deadline;
    bool recoverInputOnLoss;
    internal bool Active { get; private set; }
    internal bool IsUnexpired { get { return now() < Interlocked.Read(ref deadline); } }

    internal RemoteControlLease(Func<bool> eligible, Func<long> now, Action<string, bool> stopped) {
      this.eligible = eligible;
      this.now = now;
      this.stopped = stopped;
    }
    internal bool Request(string id, bool recoverOnLoss = false) {
      Check();
      Guid parsed;
      if (session != null || !Guid.TryParseExact(id, "D", out parsed) || !eligible()) return false;
      session = id;
      recoverInputOnLoss = recoverOnLoss;
      Interlocked.Exchange(ref deadline, now() + 25000);
      return true;
    }
    internal bool Approve(string id) {
      Check();
      if (session == null || session != id || Active) return false;
      Active = true;
      Interlocked.Exchange(ref deadline, now() + 5000);
      return true;
    }
    internal bool IsCurrent(string id) {
      Check();
      return session != null && session == id;
    }

    internal bool AcceptsInput(string id) {
      Check();
      return Active && session == id;
    }
    internal bool Pulse(string id) {
      if (!AcceptsInput(id)) return false;
      Interlocked.Exchange(ref deadline, now() + 5000);
      return true;
    }
    internal void Check() { if (session != null && (!IsUnexpired || !eligible())) StopUnavailable(); }
    internal bool StopForTransportRecovery(string id) {
      if (!IsCurrent(id) || (!Active && !recoverInputOnLoss)) return false;
      End(id, true);
      return true;
    }

    internal void Stop(string id = null) { End(id, false); }
    internal void StopUnavailable(string id = null) { End(id, recoverInputOnLoss); }

    void End(string id, bool transportRecovery) {
      if (session == null || id != null && session != id) return;
      var former = session;
      Interlocked.Exchange(ref deadline, 0);
      session = null;
      Active = false;
      recoverInputOnLoss = false;
      stopped(former, transportRecovery);
    }
  }

  internal sealed class LocalRemoteInputBackend : IRemoteInputBackend {
    readonly RemoteInput input;
    readonly Func<bool> ordinaryDesktop;

    internal LocalRemoteInputBackend(RemoteInput input = null, Func<bool> ordinaryDesktop = null) {
      this.input = input ?? new RemoteInput();
      this.ordinaryDesktop = ordinaryDesktop ?? RemoteInput.IsOrdinaryDesktop;
    }

    public bool SupportsSecureDesktop { get { return false; } }
    public bool HasHeldInput { get { return input.HasHeldInput; } }
    public bool IsDesktopEligible() { return ordinaryDesktop(); }

    public RemoteInputResult Apply(Dictionary<string, object> command, bool protectStopHotkey) {
      bool ok = input.Apply(command, protectStopHotkey);
      return new RemoteInputResult {
        Accepted = ok,
        TransientFailure = false,
        HasHeldInput = input.HasHeldInput,
        IsSecureDesktop = false
      };
    }

    public bool Release() { return input.Release(); }
  }

  // The owner thread controls the lease. Only this serialized worker touches the
  // input backend, whose reply may depend on the owner's window pumping messages.
  internal sealed class RemoteControlDispatch {
    const int Ready = 0, Submitting = 1, Revoked = 2;
    readonly IRemoteInputBackend backend;
    readonly RemoteControlLease lease;
    readonly Func<bool> authorized;
    readonly object queueLock = new object();
    volatile Task<bool> tail = Task.FromResult(true);
    QueuedMove pendingMove;
    int authority;

    sealed class QueuedMove {
      internal Dictionary<string, object> Command;
    }

    internal RemoteControlDispatch(IRemoteInputBackend backend, RemoteControlLease lease, Func<bool> authorized = null) {
      this.backend = backend;
      this.lease = lease;
      this.authorized = authorized;
      Privileged = backend.SupportsSecureDesktop;
    }
    internal bool Privileged { get; private set; }
    internal bool Busy { get { return !tail.IsCompleted; } }
    // The UI watchdog may be delayed. Check the atomic deadline without calling
    // the UI-owned eligibility or stop callbacks from the input worker.
    internal bool AuthorizedForInput { get { return !IsRevoked && lease.IsUnexpired && (authorized == null || authorized()); } }
    bool IsRevoked { get { return Volatile.Read(ref authority) == Revoked; } }

    internal Task<bool> CheckReady() { return Enqueue(() => !backend.HasHeldInput && backend.IsDesktopEligible()); }
    internal Task<bool> CheckDesktop() { return Enqueue(backend.IsDesktopEligible); }

    internal Task<bool> Apply(Dictionary<string, object> command, bool protectStopHotkey) {
      if (!RemoteInput.IsAbsoluteMove(command)) return Enqueue(() => Submit(command, protectStopHotkey));
      lock (queueLock) {
        // Keep one pending absolute position until an ordered command intervenes.
        if (pendingMove != null) {
          pendingMove.Command = command;
          return tail;
        }
        var move = pendingMove = new QueuedMove { Command = command };
        return EnqueueLocked(() => {
          Dictionary<string, object> latest;
          lock (queueLock) {
            latest = move.Command;
            if (pendingMove == move) pendingMove = null;
          }
          return Submit(latest, protectStopHotkey);
        }, false);
      }
    }

    bool Submit(Dictionary<string, object> command, bool protectStopHotkey) {
      if (!backend.IsDesktopEligible() || !AuthorizedForInput
          || Interlocked.CompareExchange(ref authority, Submitting, Ready) != Ready) return false;
      try {
        var result = backend.Apply(command, protectStopHotkey);
        // Only a privileged backend may report a transient Default/Winlogon transition.
        return (result.Accepted || Privileged && result.TransientFailure) && AuthorizedForInput;
      } finally {
        Interlocked.CompareExchange(ref authority, Ready, Submitting);
      }
    }

    internal void Revoke() { Interlocked.Exchange(ref authority, Revoked); }
    internal Task<bool> Release(bool retry = false) {
      return Enqueue(() => {
        if (retry && !backend.HasHeldInput) return true;
        return (!retry || backend.IsDesktopEligible()) && (backend.Release() || !backend.HasHeldInput);
      }, true);
    }

    Task<bool> Enqueue(Func<bool> work, bool cleanup = false) {
      lock (queueLock) {
        pendingMove = null;
        return EnqueueLocked(work, cleanup);
      }
    }

    Task<bool> EnqueueLocked(Func<bool> work, bool cleanup) {
      tail = tail.ContinueWith(_ => {
        if (!cleanup && Volatile.Read(ref authority) == Revoked) return false;
        try { return work(); } catch { return false; }
      }, TaskScheduler.Default);
      return tail;
    }
  }

  internal sealed class RemoteControl : IDisposable {
    readonly Form meeting;
    readonly RemoteControlLease lease;
    readonly LocalRemoteInputBackend localBackend = new LocalRemoteInputBackend();
    readonly Func<IRemoteInputBackend> getPrivilegedBackend;
    readonly Timer watchdog = new Timer { Interval = 250 };
    readonly Timer cursorPoller = new Timer { Interval = 33 };
    readonly Action<string, bool> stopped;
    readonly Action<string, RemoteInput.CursorSemanticSnapshot> onCursorHint;
    readonly Action<string, ClipboardChangeNotification> onClipboardChanged;
    readonly Action<string, string, string> onClipboardRenderRequest;
    readonly RemoteFileTransfer fileTransfer = new RemoteFileTransfer();
    readonly Dictionary<string, MemoryStream> pendingRenderChunks = new Dictionary<string, MemoryStream>(StringComparer.Ordinal);
    readonly bool normalUser;
    RemoteControlDispatch current, releasing;
    RemoteClipboardMonitor clipboardMonitor;
    string activeSessionId;
    bool hasLastCursor;
    RemoteInput.CursorSemanticSnapshot lastCursor;
    int activeDropClipboardTaskId;
    Task<bool> releaseTask;
    DesktopConsentNotice consent;
    DesktopActivityNotice activity, personalActivity;
    DesktopActivityNotice releasedPersonalActivity;
    string releasedPersonalId;
    TaskCompletionSource<bool> approval;
    bool approving, disposed, clipboardBusy;

    internal RemoteControl(Form meeting, Func<bool> sharing, Action<string, bool> stopped, Func<IRemoteInputBackend> privilegedBackend = null,
        Action<string, RemoteInput.CursorSemanticSnapshot> onCursorHint = null,
        Action<string, ClipboardChangeNotification> onClipboardChanged = null,
        Action<string, string, string> onClipboardRenderRequest = null) {
      this.meeting = meeting;
      this.stopped = stopped;
      this.onCursorHint = onCursorHint;
      this.onClipboardChanged = onClipboardChanged;
      this.onClipboardRenderRequest = onClipboardRenderRequest;
      getPrivilegedBackend = privilegedBackend;
      normalUser = IsStandardUser();
      var clock = Stopwatch.StartNew();
      lease = new RemoteControlLease(() => !disposed && Environment.UserInteractive && sharing()
        && Screen.AllScreens.Length == 1 && SystemInformation.ScreenOrientation == ScreenOrientation.Angle0,
        () => clock.ElapsedMilliseconds, OnStopped);
      cursorPoller.Tick += (_, e) => PollCursorSemantic();
      watchdog.Tick += async (_, e) => {
        lease.Check();
        var session = current;
        if (session != null && !session.Busy) {
          var available = await session.CheckDesktop();
          if (session == current && !available) lease.StopUnavailable();
        }
        if (releasing != null && releaseTask == null) StartRelease(releasing, true);
        if (!disposed && current == null && releasing == null) watchdog.Stop();
      };
    }

    internal Task<bool> Request(string id, string nickname) {
      return Request(id, nickname, null);
    }

    internal Task<bool> RequestPersonal(string id, string nickname, DesktopActivityNotice notice, Func<bool> authorized,
        bool requireSecureDesktop) {
      return notice != null && notice.IsPresented
        ? Request(id, nickname, notice, authorized, requireSecureDesktop) : Task.FromResult(false);
    }

    async Task<bool> Request(string id, string nickname, DesktopActivityNotice personalNotice, Func<bool> authorized = null,
        bool requireSecureDesktop = false) {
      if (disposed || current != null || releasing != null || nickname == null || nickname.Length == 0 || nickname.Length > 80)
        return false;
      var backend = getPrivilegedBackend != null ? getPrivilegedBackend() : null;
      var session = new RemoteControlDispatch(backend ?? localBackend, lease, authorized);
      if (requireSecureDesktop && !session.Privileged) return false;
      if ((!session.Privileged && !normalUser) || !lease.Request(id, recoverOnLoss: personalNotice != null)) return false;
      current = session;
      personalActivity = personalNotice;
      var decision = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
      approval = decision;
      watchdog.Start();
      try {
        var ready = session.CheckReady();
        if (await Task.WhenAny(ready, decision.Task) == decision.Task) return await decision.Task;
        if (session != current || !lease.IsCurrent(id)) return false;
        if (!await ready) { lease.StopUnavailable(id); return false; }
        if (personalNotice != null) {
          if (!personalNotice.IsPresented || !lease.Approve(id)) { lease.Stop(id); return false; }
          approval = null;
          StartSessionAuxiliaries(id);
          return true;
        }
        var name = SanitizeDisplayName(nickname);
        if (name.Length == 0) name = "参会者";
        var detail = session.Privileged
          ? "请确认请求人身份。允许后，对方可用键盘和鼠标操作这台电脑（含管理员窗口与 UAC 弹窗），你可以随时停止控制。"
          : "请确认请求人身份。允许后，对方可用键盘和鼠标操作这台电脑，你可以随时停止控制。";
        detail += "远控期间，对方也可同步普通桌面剪贴板并传输文件。";
        consent = new DesktopConsentNotice(meeting, "允许远程控制？", detail,
          "允许远程控制", "拒绝", () => Approve(id, name, decision), () => lease.Stop(id), "请求人  " + name, "Babagan · 远程协助");
        consent.Show();
      } catch { if (session == current) lease.StopUnavailable(id); }
      return await decision.Task;
    }

    async void Approve(string id, string name, TaskCompletionSource<bool> decision) {
      var session = current;
      if (session == null || approving || !lease.IsCurrent(id)) return;
      approving = true;
      try {
        var available = await session.CheckDesktop();
        if (session != current) return;
        if (!available) { lease.Stop(id); return; }
        if (!lease.Approve(id)) return;
        DismissConsent();
        ActivityNotice().Present(name, () => lease.Stop(id));
        StartSessionAuxiliaries(id);
        approval = null;
        decision.TrySetResult(true);
      } catch { if (session == current) lease.Stop(id); }
      finally { if (session == current) approving = false; }
    }

    internal async Task<bool> Apply(string id, Dictionary<string, object> command) {
      if (!lease.AcceptsInput(id)) return false;
      var session = current;
      var notice = personalActivity ?? activity;
      var accepted = await session.Apply(command, notice != null && notice.HasStopHotkey);
      if (session != current || !lease.AcceptsInput(id)) return false;
      if (!accepted) lease.StopUnavailable(id);
      return accepted;
    }

    internal async Task<object> ProbeTextFocus(string id, int x, int y) {
      if (!lease.AcceptsInput(id) || x < 0 || x > 65535 || y < 0 || y > 65535) return new { };
      var session = current;
      // SendInput queues the click. Give the target's message pump a chance to update focus.
      await Task.Delay(24);
      if (session == null || session != current || !lease.AcceptsInput(id) || !session.AuthorizedForInput
          || !RemoteInput.IsOrdinaryDesktop()) return new { };
      int focusX, focusY;
      if (!RemoteInput.TryGetTextFocus(x, y, out focusX, out focusY) || !RemoteInput.IsOrdinaryDesktop()) return new { };
      return new { focus = new { x = focusX, y = focusY } };
    }

    internal bool Pulse(string id) { return lease.Pulse(id); }
    internal async Task<object> ExchangeClipboard(string id, string text = null) {
      if (!lease.AcceptsInput(id) || clipboardBusy || !meeting.IsHandleCreated
          || text != null && (!RemoteClipboard.ValidInstantText(text) || text.Length == 0)) return new { ok = false };
      var session = current;
      var monitor = clipboardMonitor;
      var owner = monitor != null && monitor.Handle != IntPtr.Zero ? monitor.Handle : meeting.Handle;
      clipboardBusy = true;
      try {
        if (text != null && monitor != null && monitor.Handle != IntPtr.Zero) {
          bool wrote = monitor.WriteInstantText(text);
          return session == current && lease.AcceptsInput(id) ? new { ok = wrote } : new { ok = false };
        }
        var response = await Task.Run<object>(() => {
          Func<bool> authorized = () => RemoteInput.IsOrdinaryDesktop() && session.AuthorizedForInput;
          if (text != null) return new { ok = RemoteClipboard.WriteBoundedText(owner, text, RemoteClipboard.InstantTextLimit, authorized) };
          var received = RemoteClipboard.Read(authorized);
          return new { ok = received != null, text = received };
        });
        return session == current && lease.AcceptsInput(id) ? response : new { ok = false };
      } finally { clipboardBusy = false; }
    }

    internal object SyncClipboardFormats(string id, IList<string> formats) {
      if (!lease.AcceptsInput(id) || clipboardMonitor == null || formats == null || formats.Count == 0) return new { ok = false };
      bool ok = clipboardMonitor.RegisterDelayedFormats(formats);
      return new { ok };
    }

    internal object DeliverClipboardRenderData(string id, string requestId, bool ok, string dataBase64, bool finalChunk) {
      if (!lease.AcceptsInput(id) || clipboardMonitor == null || String.IsNullOrEmpty(requestId)) return new { ok = false };
      if (!ok) {
        DisposePendingRender(requestId);
        clipboardMonitor.DeliverRenderResult(requestId, false, null);
        return new { ok = true };
      }
      try {
        byte[] chunk = String.IsNullOrEmpty(dataBase64) ? new byte[0] : Convert.FromBase64String(dataBase64);
        MemoryStream ms;
        if (!pendingRenderChunks.TryGetValue(requestId, out ms)) {
          if (pendingRenderChunks.Count >= 4) return new { ok = false };
          ms = new MemoryStream();
          pendingRenderChunks[requestId] = ms;
        }
        if (ms.Length + chunk.Length > RemoteClipboard.MaxPayloadBytes) {
          DisposePendingRender(requestId);
          clipboardMonitor.DeliverRenderResult(requestId, false, null);
          return new { ok = false };
        }
        if (chunk.Length > 0) ms.Write(chunk, 0, chunk.Length);
        if (finalChunk) {
          byte[] payload = ms.ToArray();
          DisposePendingRender(requestId);
          clipboardMonitor.DeliverRenderResult(requestId, true, payload);
        }
        return new { ok = true };
      } catch {
        DisposePendingRender(requestId);
        clipboardMonitor.DeliverRenderResult(requestId, false, null);
        return new { ok = false };
      }
    }

    internal async Task<object> ReadClipboardFormat(string id, string canonicalFormat) {
      if (!lease.AcceptsInput(id) || String.IsNullOrEmpty(canonicalFormat)) return new { ok = false };
      var session = current;
      var payload = await Task.Run(() => {
        Func<bool> authorized = () => RemoteInput.IsOrdinaryDesktop() && session.AuthorizedForInput;
        return RemoteClipboard.ReadCanonicalFormat(canonicalFormat, authorized);
      });
      if (session != current || !lease.AcceptsInput(id) || payload == null) return new { ok = false };
      if (payload.Length <= RemoteFileTransfer.MaxChunkRawBytes) {
        return new { ok = true, totalSize = payload.Length, data = Convert.ToBase64String(payload) };
      }
      string token = fileTransfer.StageBinaryBuffer(payload);
      if (token == null) return new { ok = false };
      return new { ok = true, totalSize = payload.Length, token };
    }

    internal object ReadClipboardChunk(string id, string token, int offset, int length) {
      if (!lease.AcceptsInput(id) || String.IsNullOrEmpty(token)) return new { ok = false };
      string data;
      bool done;
      if (!fileTransfer.ReadStagedChunk(token, offset, length, out data, out done)) return new { ok = false };
      return new { ok = true, data, done };
    }

    internal object FileOffer(string id, Dictionary<string, object> parameters) {
      if (!lease.AcceptsInput(id) || !RemoteInput.IsOrdinaryDesktop() || parameters == null) return new { ok = false, reason = "unauthorized" };
      var transferId = parameters.ContainsKey("transferId") ? parameters["transferId"] as string : null;
      var mode = parameters.ContainsKey("mode") ? parameters["mode"] as string : null;
      var rawFiles = parameters.ContainsKey("files") ? parameters["files"] as System.Collections.ArrayList : null;
      if (rawFiles == null) return new { ok = false, reason = "invalid-files" };
      bool hasDrop = parameters.ContainsKey("x") && parameters.ContainsKey("y") && parameters["x"] is int && parameters["y"] is int;
      int dropX = hasDrop ? (int)parameters["x"] : 0;
      int dropY = hasDrop ? (int)parameters["y"] : 0;
      var entries = new List<RemoteFileOfferEntry>(rawFiles.Count);
      for (int i = 0; i < rawFiles.Count; i++) {
        var item = rawFiles[i] as Dictionary<string, object>;
        if (item == null || !item.ContainsKey("fileIndex") || !item.ContainsKey("name") || !item.ContainsKey("size")) {
          return new { ok = false, reason = "invalid-files" };
        }
        entries.Add(new RemoteFileOfferEntry {
          FileIndex = Convert.ToInt32(item["fileIndex"]),
          Name = item["name"] as string,
          Size = Convert.ToInt64(item["size"]),
          LastModifiedMs = item.ContainsKey("lastModified") ? Convert.ToInt64(item["lastModified"]) : 0L
        });
      }
      var res = fileTransfer.BeginOffer(transferId, mode, entries, hasDrop, dropX, dropY);
      return new { ok = res.Ok, resumeOffsets = res.ResumeOffsets, reason = res.Reason };
    }

    internal object FileChunk(string id, Dictionary<string, object> parameters) {
      if (!lease.AcceptsInput(id) || !RemoteInput.IsOrdinaryDesktop() || parameters == null) return new { ok = false, reason = "unauthorized" };
      var transferId = parameters.ContainsKey("transferId") ? parameters["transferId"] as string : null;
      var data = parameters.ContainsKey("data") ? parameters["data"] as string : null;
      if (!parameters.ContainsKey("fileIndex") || !parameters.ContainsKey("offset")) return new { ok = false, reason = "invalid-chunk" };
      int fileIndex = Convert.ToInt32(parameters["fileIndex"]);
      long offset = Convert.ToInt64(parameters["offset"]);
      var res = fileTransfer.WriteChunk(transferId, fileIndex, offset, data);
      return new { ok = res.Ok, nextOffset = res.NextOffset, reason = res.Reason };
    }

    internal async Task<object> FileComplete(string id, string transferId) {
      if (!lease.AcceptsInput(id) || !RemoteInput.IsOrdinaryDesktop()) return new { ok = false, successCount = 0, totalCount = 0, reason = "unauthorized" };
      var session = current;
      var res = await Task.Run(() => fileTransfer.CompleteTransfer(transferId));
      if (session != current || !lease.AcceptsInput(id)) {
        return new { ok = false, successCount = 0, totalCount = res.TotalCount, reason = "cancelled" };
      }
      if (res.Ok && res.Mode == "ole-drop" && res.SavedPaths != null && res.SavedPaths.Count > 0 && clipboardMonitor != null) {
        int dropTaskId;
        if (clipboardMonitor.WriteDropFiles(res.SavedPaths, out dropTaskId)) {
          activeDropClipboardTaskId = dropTaskId;
          int pasteX = res.HasDropTarget ? res.DropX : (hasLastCursor ? lastCursor.NormX : 32768);
          int pasteY = res.HasDropTarget ? res.DropY : (hasLastCursor ? lastCursor.NormY : 32768);
          var notice = personalActivity ?? activity;
          await session.Apply(new Dictionary<string, object> {
            { "kind", "drag-drop-paste" }, { "x", pasteX }, { "y", pasteY }
          }, notice != null && notice.HasStopHotkey);
        }
      }
      return new {
        ok = res.Ok,
        successCount = res.SuccessCount,
        totalCount = res.TotalCount,
        savedNames = res.SavedNames != null ? res.SavedNames.ToArray() : new string[0],
        savedDirectory = res.SuccessCount > 0 ? fileTransfer.DestinationRoot : null,
        reason = res.Reason
      };
    }

    internal object FileCancel(string id, string transferId) {
      if (!lease.AcceptsInput(id) || String.IsNullOrEmpty(transferId)) return new { ok = false };
      bool cancelled = fileTransfer.CancelTransfer(transferId);
      if (clipboardMonitor != null && activeDropClipboardTaskId != 0) {
        clipboardMonitor.ClearBrokenClipboardObject(activeDropClipboardTaskId);
        activeDropClipboardTaskId = 0;
      }
      return new { ok = cancelled };
    }

    internal object FilePullOpen(string id, string transferId, IList<int> fileIndices) {
      if (!lease.AcceptsInput(id) || !RemoteInput.IsOrdinaryDesktop() || clipboardMonitor == null
          || fileIndices == null || fileIndices.Count == 0) {
        return new { ok = false, reason = "unavailable" };
      }
      var selected = new List<ClipboardFileEntry>(fileIndices.Count);
      for (int i = 0; i < fileIndices.Count; i++) {
        ClipboardFileEntry entry;
        if (!clipboardMonitor.TryGetClipboardFile(fileIndices[i], out entry)) {
          return new { ok = false, reason = "file-not-in-clipboard" };
        }
        selected.Add(entry);
      }
      var res = fileTransfer.OpenPullFromClipboard(transferId, selected);
      if (!res.Ok) return new { ok = false, reason = res.Reason };
      var wireFiles = new List<object>(res.Files.Count);
      for (int i = 0; i < res.Files.Count; i++) {
        var f = res.Files[i];
        wireFiles.Add(new { fileIndex = f.FileIndex, name = f.Name, size = f.Size, lastModified = f.LastModifiedMs });
      }
      return new { ok = true, files = wireFiles };
    }

    internal object FilePullChunk(string id, string transferId, int fileIndex, long offset, int length) {
      if (!lease.AcceptsInput(id) || !RemoteInput.IsOrdinaryDesktop()) return new { ok = false, reason = "unauthorized" };
      var res = fileTransfer.ReadPullChunk(transferId, fileIndex, offset, length);
      return new { ok = res.Ok, offset = res.Offset, data = res.DataBase64, eof = res.Eof, reason = res.Reason };
    }

    internal object FilePullClose(string id, string transferId) {
      if (!lease.AcceptsInput(id) || String.IsNullOrEmpty(transferId)) return new { ok = false };
      fileTransfer.ClosePull(transferId);
      return new { ok = true };
    }

    void StartSessionAuxiliaries(string id) {
      StopSessionAuxiliaries();
      activeSessionId = id;
      hasLastCursor = false;
      var session = current;
      if (meeting.IsHandleCreated && (onClipboardChanged != null || onClipboardRenderRequest != null)) {
        clipboardMonitor = new RemoteClipboardMonitor(
          () => !disposed && session != null && session == current && lease.AcceptsInput(id) && session.AuthorizedForInput && RemoteInput.IsOrdinaryDesktop(),
          note => { if (onClipboardChanged != null && activeSessionId == id) onClipboardChanged(id, note); },
          (reqId, format) => { if (onClipboardRenderRequest != null && activeSessionId == id) onClipboardRenderRequest(id, reqId, format); }
        );
      }
      if (onCursorHint != null) {
        cursorPoller.Interval = 33;
        cursorPoller.Start();
        PollCursorSemantic();
      }
    }

    void StopSessionAuxiliaries() {
      cursorPoller.Stop();
      activeSessionId = null;
      hasLastCursor = false;
      fileTransfer.CancelAll();
      foreach (var ms in pendingRenderChunks.Values) { try { ms.Dispose(); } catch {} }
      pendingRenderChunks.Clear();
      var monitor = clipboardMonitor;
      clipboardMonitor = null;
      if (monitor != null) {
        if (activeDropClipboardTaskId != 0) {
          monitor.ClearBrokenClipboardObject(activeDropClipboardTaskId);
          activeDropClipboardTaskId = 0;
        }
        monitor.Dispose();
      }
    }

    void DisposePendingRender(string requestId) {
      MemoryStream ms;
      if (pendingRenderChunks.TryGetValue(requestId, out ms)) {
        pendingRenderChunks.Remove(requestId);
        try { ms.Dispose(); } catch {}
      }
    }

    void PollCursorSemantic() {
      string id = activeSessionId;
      if (disposed || id == null || !lease.AcceptsInput(id) || onCursorHint == null) {
        cursorPoller.Stop();
        return;
      }
      if (!RemoteInput.IsOrdinaryDesktop()) {
        if (cursorPoller.Interval != 200) cursorPoller.Interval = 200; // Standby/secure desktop tier (16 §1.2(2)).
        return;
      }
      if (cursorPoller.Interval != 33) cursorPoller.Interval = 33; // Active 30Hz tier.
      RemoteInput.CursorSemanticSnapshot snap;
      if (!RemoteInput.TrySampleCursorSemantic(out snap)) return;
      bool shapeChanged = !hasLastCursor || lastCursor.CursorType != snap.CursorType || lastCursor.Locked != snap.Locked;
      bool posMoved = hasLastCursor && snap.CursorType == RemoteInput.IdcIBeam
        && (Math.Abs(snap.NormX - lastCursor.NormX) > 256 || Math.Abs(snap.NormY - lastCursor.NormY) > 256);
      if (shapeChanged || posMoved) {
        lastCursor = snap;
        hasLastCursor = true;
        onCursorHint(id, snap);
      }
    }
    internal void Stop(string id = null) { lease.Stop(id); }
    internal bool IsReleasePending { get { return releasing != null; } }
    internal void PausePersonalControl(DesktopActivityNotice notice) {
      if (notice != null && personalActivity == notice) lease.StopUnavailable();
    }
    internal bool WasPersonalGrantInterrupted(string id, DesktopActivityNotice notice) {
      return notice != null && releasedPersonalActivity == notice && releasedPersonalId == id;
    }
    internal bool ReleasePersonalControl(string id, DesktopActivityNotice notice) {
      if (notice == null || !notice.IsPresented) return false;
      // A desktop switch can delay key-up delivery. The revoked grant is already
      // unusable, and Request still waits for physical input cleanup before regranting.
      return (personalActivity == notice && lease.StopForTransportRecovery(id))
        || (current == null && WasPersonalGrantInterrupted(id, notice));
    }
    internal bool HasActiveGrant() {
      lease.Check();
      return lease.Active;
    }
    internal Task PendingLocalRelease() {
      return releasing != null && !releasing.Privileged && releaseTask != null ? releaseTask : Task.FromResult(true);
    }

    DesktopActivityNotice ActivityNotice() {
      if (activity == null) activity = new DesktopActivityNotice(meeting);
      return activity;
    }

    void DismissConsent() {
      var dialog = consent;
      consent = null;
      if (dialog != null) dialog.Dismiss();
    }

    async void StartRelease(RemoteControlDispatch session, bool retry = false) {
      releaseTask = session.Release(retry);
      var released = await releaseTask;
      releaseTask = null;
      if (released) releasing = null;
    }

    void OnStopped(string id, bool transportRecovery) {
      var session = current;
      current = null;
      approving = false;
      if (session != null) {
        session.Revoke();
        releasing = session;
        StartRelease(session);
      }
      StopSessionAuxiliaries();
      DismissConsent();
      var notice = activity;
      activity = null;
      releasedPersonalActivity = transportRecovery ? personalActivity : null;
      releasedPersonalId = releasedPersonalActivity != null ? id : null;
      personalActivity = null;
      if (notice != null) notice.Dispose();
      var pending = approval;
      approval = null;
      if (pending != null) pending.TrySetResult(false);
      else stopped(id, transportRecovery);
    }

    internal static string SanitizeDisplayName(string nickname) {
      var name = new StringBuilder(nickname.Length);
      for (var i = 0; i < nickname.Length;) {
        var length = Char.IsSurrogatePair(nickname, i) ? 2 : 1;
        var category = CharUnicodeInfo.GetUnicodeCategory(nickname, i);
        if (category != UnicodeCategory.Control && category != UnicodeCategory.Format && category != UnicodeCategory.Surrogate
            && category != UnicodeCategory.LineSeparator && category != UnicodeCategory.ParagraphSeparator) name.Append(nickname, i, length);
        i += length;
      }
      return name.ToString().Trim();
    }

    static bool IsStandardUser() {
      using (var identity = WindowsIdentity.GetCurrent()) {
        return Environment.UserInteractive && !new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
      }
    }

    public void Dispose() {
      if (disposed) return;
      disposed = true;
      lease.Stop();
      cursorPoller.Dispose();
      fileTransfer.Dispose();
      watchdog.Dispose();
    }
  }

  internal sealed class DesktopConsentNotice : Form {
    readonly Rectangle workArea;
    readonly Label heading, requester, explanation;
    readonly Button declineButton, allowButton;
    readonly Action decline;
    IntPtr previousForeground;
    Rectangle badge;

    internal DesktopConsentNotice(Form owner, string title, string detail, string allowText, string declineText,
        Action allow, Action decline, string requester = null, string windowTitle = "Babagan") {
      this.decline = decline;
      workArea = Screen.FromControl(owner).WorkingArea;
      previousForeground = GetForegroundWindow();
      Icon = owner.Icon;
      Text = windowTitle;
      AccessibleName = title;
      StartPosition = FormStartPosition.Manual;
      Location = workArea.Location;
      ShowInTaskbar = false;
      TopMost = true;
      FormBorderStyle = FormBorderStyle.FixedDialog;
      MinimizeBox = MaximizeBox = false;
      BackColor = DesktopNoticeStyle.Canvas;
      AutoScaleMode = AutoScaleMode.None;

      heading = DesktopNoticeStyle.TextLabel(title, DesktopNoticeStyle.Heading, DesktopNoticeStyle.Ink);
      this.requester = DesktopNoticeStyle.TextLabel(requester ?? "", DesktopNoticeStyle.Strong, DesktopNoticeStyle.Ink);
      this.requester.AccessibleName = requester;
      this.requester.TextAlign = ContentAlignment.TopLeft;
      this.requester.UseCompatibleTextRendering = true; // Wrap unbroken nicknames as well as words.
      this.requester.Visible = requester != null;
      explanation = DesktopNoticeStyle.TextLabel(detail, DesktopNoticeStyle.Body, DesktopNoticeStyle.Muted);
      explanation.TextAlign = ContentAlignment.TopLeft;
      declineButton = new LocalNoticeButton(declineText, false);
      allowButton = new LocalNoticeButton(allowText, true) { TabIndex = 1 };
      declineButton.Click += (_, e) => decline();
      allowButton.Click += (_, e) => allow();
      Controls.AddRange(new Control[] { heading, this.requester, explanation, declineButton, allowButton });
      CancelButton = declineButton;
      ActiveControl = declineButton;
    }

    protected override void OnLoad(EventArgs e) {
      using (var graphics = CreateGraphics()) {
        Func<int, int> px = value => DesktopNoticeStyle.Pixels(graphics, value);
        var width = Math.Min(px(480), workArea.Width - (Width - ClientSize.Width) - px(24));
        var padding = px(24);
        var gap = px(12);
        var badgeSize = px(40);
        var innerWidth = width - 2 * padding;
        var headingLeft = padding + badgeSize + gap;
        var headingWidth = innerWidth - badgeSize - gap;
        var headingHeight = DesktopNoticeStyle.Measure(graphics, heading, headingWidth).Height;
        var requesterHeight = requester.Text.Length == 0 ? 0 : (int)Math.Ceiling(graphics.MeasureString(requester.Text, requester.Font, headingWidth).Height);
        var requesterGap = requesterHeight > 0 ? px(4) : 0;
        var textHeight = headingHeight + requesterGap + requesterHeight;
        var headerHeight = Math.Max(badgeSize, textHeight);
        var headerTop = padding + (headerHeight - textHeight) / 2;
        badge = new Rectangle(padding, padding, badgeSize, badgeSize);
        heading.SetBounds(headingLeft, headerTop, headingWidth, headingHeight);
        requester.SetBounds(headingLeft, heading.Bottom + requesterGap, headingWidth, requesterHeight);
        var bodyHeight = DesktopNoticeStyle.Measure(graphics, explanation, innerWidth).Height;
        var bodyTop = padding + headerHeight + px(18);
        explanation.SetBounds(padding, bodyTop, innerWidth, bodyHeight);
        var buttonTop = bodyTop + bodyHeight + px(24);
        var buttonHeight = px(40);
        var buttonWidth = Math.Min((innerWidth - gap) / 2, Math.Max(px(128),
          Math.Max(DesktopNoticeStyle.Measure(graphics, allowButton).Width, DesktopNoticeStyle.Measure(graphics, declineButton).Width) + px(24)));
        allowButton.SetBounds(width - padding - buttonWidth, buttonTop, buttonWidth, buttonHeight);
        declineButton.SetBounds(allowButton.Left - gap - buttonWidth, buttonTop, buttonWidth, buttonHeight);
        ClientSize = new Size(width, buttonTop + buttonHeight + padding);
        Location = new Point(workArea.Left + (workArea.Width - Width) / 2, workArea.Top + (workArea.Height - Height) / 2);
      }
      base.OnLoad(e);
    }

    protected override void OnPaint(PaintEventArgs e) {
      base.OnPaint(e);
      e.Graphics.DrawIcon(Icon, badge);
    }

    protected override void OnFormClosing(FormClosingEventArgs e) {
      base.OnFormClosing(e);
      if (e.CloseReason != CloseReason.UserClosing) return;
      e.Cancel = true;
      BeginInvoke(decline);
    }

    // WinForms handles dialog keys before they reach a button's window procedure.
    protected override bool ProcessDialogKey(Keys keyData) {
      return LocalNoticeButton.IsInjected() || base.ProcessDialogKey(keyData);
    }

    protected override void WndProc(ref Message message) {
      if (message.Msg == 0x0021) {
        var foreground = GetForegroundWindow();
        if (foreground != Handle) previousForeground = foreground;
      }
      base.WndProc(ref message);
    }

    internal void Dismiss() {
      var restore = IsHandleCreated && GetForegroundWindow() == Handle;
      Dispose();
      if (restore && previousForeground != IntPtr.Zero) SetForegroundWindow(previousForeground);
    }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  }

  internal sealed class DesktopActivityNotice : Form {
    const int StopHotkeyId = 1;
    const string Shortcut = "Ctrl+Alt+F11";
    readonly Form meeting;
    readonly Label status = DesktopNoticeStyle.TextLabel("", DesktopNoticeStyle.Strong, DesktopNoticeStyle.Ink);
    readonly Label detail = DesktopNoticeStyle.TextLabel("", DesktopNoticeStyle.Body, DesktopNoticeStyle.Muted);
    readonly Label shortcut = DesktopNoticeStyle.TextLabel(Shortcut, DesktopNoticeStyle.Body, DesktopNoticeStyle.Muted);
    readonly Button stopButton = new LocalNoticeButton("", true);
    Action stop;
    IntPtr hotkeyWindow;
    NotifyIcon tray;
    ToolStripMenuItem stopItem;
    string previousTrayText;
    Rectangle badge;
    int cornerRadius;

    internal DesktopActivityNotice(Form meeting) {
      this.meeting = meeting;
      StartPosition = FormStartPosition.Manual;
      FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false;
      TopMost = true;
      BackColor = DesktopNoticeStyle.Canvas;
      AutoScaleMode = AutoScaleMode.None;
      DoubleBuffered = true;
      detail.AutoEllipsis = true;
      shortcut.TextAlign = ContentAlignment.MiddleCenter;
      shortcut.BackColor = DesktopNoticeStyle.SoftAccent;
      stopButton.Click += (_, e) => { if (stop != null) stop(); };
      Controls.AddRange(new Control[] { status, detail, shortcut, stopButton });
    }

    internal bool HasStopHotkey { get { return hotkeyWindow != IntPtr.Zero; } }

    internal bool IsPresented {
      get {
        if (IsDisposed || !IsHandleCreated || stop == null) return false;
        if (tray == null) return Visible;
        return tray.Visible && tray.Icon != null && stopItem != null && stopItem.Available
          && stopItem.Enabled && stopItem.Owner != null && stopItem.Owner == tray.ContextMenuStrip;
      }
    }

    void RegisterStop(Action stop) {
      // The form handle also receives WM_HOTKEY in tray mode.
      if (!HasStopHotkey && RegisterHotKey(Handle, StopHotkeyId, 0x4003, 0x7A)) hotkeyWindow = Handle;
      this.stop = stop;
    }

    internal void PresentPersonal(NotifyIcon icon, Action disconnect) {
      if (!icon.Visible || icon.Icon == null || icon.ContextMenuStrip == null) throw new InvalidOperationException();
      RegisterStop(disconnect);
      tray = icon;
      previousTrayText = tray.Text;
      tray.Text = "Babagan · 个人设备远控中";
      stopItem = new ToolStripMenuItem("停止个人设备远控");
      if (HasStopHotkey) stopItem.ShortcutKeyDisplayString = Shortcut;
      stopItem.Click += (_, e) => { if (!LocalNoticeButton.IsInjected() && stop != null) stop(); };
      tray.ContextMenuStrip.Items.Insert(0, stopItem);
    }

    internal void AnnouncePersonalConnection() {
      tray.ShowBalloonTip(5000, "Babagan · 个人设备已连接",
        "同账号已授权设备正在访问此电脑。右键单击托盘图标" + (HasStopHotkey ? "或按 " + Shortcut : "") + "可停止连接。",
        ToolTipIcon.Info);
    }

    protected override void Dispose(bool disposing) {
      if (disposing) {
        stop = null;
        if (tray != null) {
          if (stopItem != null) stopItem.Dispose();
          tray.Text = previousTrayText;
          tray = null;
        }
      }
      base.Dispose(disposing);
    }

    internal void Present(string nickname, Action stop) {
      var workArea = Screen.FromControl(meeting).WorkingArea;
      if (!IsHandleCreated) Location = workArea.Location;
      RegisterStop(stop);
      status.Text = "远程控制中";
      Text = "Babagan · " + status.Text;
      AccessibleName = Text;
      detail.Text = nickname;
      detail.AccessibleName = nickname;
      shortcut.Visible = HasStopHotkey;
      stopButton.Text = "停止远程控制";
      stopButton.AccessibleDescription = HasStopHotkey ? "快捷键 " + Shortcut : null;
      LayoutContents(workArea);
      if (!Visible) Show();
    }

    void LayoutContents(Rectangle workArea) {
      using (var graphics = CreateGraphics()) {
        Func<int, int> px = value => DesktopNoticeStyle.Pixels(graphics, value);
        var padding = px(16);
        var gap = px(12);
        var badgeSize = px(28);
        var buttonHeight = px(36);
        var iconGap = px(8);
        var titleSize = DesktopNoticeStyle.Measure(graphics, status);
        var detailSize = DesktopNoticeStyle.Measure(graphics, detail);
        var statusWidth = Math.Max(titleSize.Width, Math.Min(detailSize.Width, px(144)));
        var keySize = DesktopNoticeStyle.Measure(graphics, shortcut);
        var keyWidth = HasStopHotkey ? keySize.Width + px(12) : 0;
        var buttonWidth = DesktopNoticeStyle.Measure(graphics, stopButton).Width + px(24);
        var maxWidth = workArea.Width - px(24);
        var fixedWidth = 2 * padding + badgeSize + iconGap + gap + buttonWidth;
        var keyInline = HasStopHotkey && fixedWidth + titleSize.Width + gap + keyWidth <= maxWidth;
        var inlineWidth = keyInline ? gap + keyWidth : 0;
        if (HasStopHotkey && !keyInline) statusWidth = Math.Max(statusWidth, keyWidth);
        var width = Math.Min(fixedWidth + statusWidth + inlineWidth, maxWidth);
        var textHeight = titleSize.Height + detailSize.Height
          + (HasStopHotkey && !keyInline ? keySize.Height + px(4) : 0);
        var height = Math.Max(buttonHeight, textHeight) + px(16);
        var textTop = (height - textHeight) / 2;
        var labelLeft = padding + badgeSize + iconGap;
        var labelWidth = width - fixedWidth - inlineWidth;
        cornerRadius = Math.Min(height / 2, px(22));
        badge = new Rectangle(padding, (height - badgeSize) / 2, badgeSize, badgeSize);
        status.SetBounds(labelLeft, textTop, labelWidth, titleSize.Height);
        detail.SetBounds(labelLeft, status.Bottom, labelWidth, detailSize.Height);
        shortcut.SetBounds(keyInline ? status.Right + gap : labelLeft, keyInline ? (height - px(24)) / 2 : detail.Bottom + px(4),
          keyInline ? keyWidth : Math.Min(keyWidth, labelWidth), keyInline ? px(24) : keySize.Height);
        stopButton.SetBounds(width - padding - buttonWidth, (height - buttonHeight) / 2, buttonWidth, buttonHeight);
        ClientSize = new Size(width, height);
        using (var outline = RoundedOutline(new Rectangle(0, 0, width, height))) Region = new Region(outline);
        Location = new Point(workArea.Left + (workArea.Width - Width) / 2, workArea.Top + px(10));
        Invalidate();
      }
    }

    GraphicsPath RoundedOutline(Rectangle bounds) {
      var diameter = 2 * cornerRadius;
      var path = new GraphicsPath();
      path.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
      path.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
      path.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
      path.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90);
      path.CloseFigure();
      return path;
    }

    protected override void OnPaint(PaintEventArgs e) {
      base.OnPaint(e);
      if (cornerRadius == 0) return;
      e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
      using (var outline = RoundedOutline(Rectangle.Inflate(ClientRectangle, -1, -1)))
      using (var pen = new Pen(DesktopNoticeStyle.Edge)) e.Graphics.DrawPath(pen, outline);
      e.Graphics.DrawIcon(meeting.Icon, badge);
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams {
      get {
        var parameters = base.CreateParams;
        parameters.ExStyle |= 0x08000080; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
        return parameters;
      }
    }

    protected override void WndProc(ref Message message) {
      if (message.Msg == 0x0021) { // WM_MOUSEACTIVATE
        message.Result = new IntPtr(3); // MA_NOACTIVATE
        return;
      }
      if (message.Msg == 0x0312 && message.WParam.ToInt32() == StopHotkeyId) { // WM_HOTKEY
        if (HasStopHotkey && !LocalNoticeButton.IsInjected() && stop != null) stop();
        return;
      }
      base.WndProc(ref message);
    }

    protected override void OnHandleDestroyed(EventArgs e) {
      ReleaseHotkey();
      base.OnHandleDestroyed(e);
    }

    void ReleaseHotkey() {
      if (!HasStopHotkey) return;
      UnregisterHotKey(hotkeyWindow, StopHotkeyId);
      hotkeyWindow = IntPtr.Zero;
    }

    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr window, int id);
  }

  internal sealed class LocalNoticeButton : Button {
    internal LocalNoticeButton(string title, bool emphasized) {
      Text = title;
      Font = DesktopNoticeStyle.Strong;
      UseMnemonic = false;
      if (SystemInformation.HighContrast) { FlatStyle = FlatStyle.System; return; }
      FlatStyle = FlatStyle.Flat;
      UseVisualStyleBackColor = false;
      BackColor = emphasized ? DesktopNoticeStyle.Action : Color.White;
      ForeColor = emphasized ? Color.White : DesktopNoticeStyle.Ink;
      FlatAppearance.BorderColor = emphasized ? DesktopNoticeStyle.Action : DesktopNoticeStyle.Edge;
      FlatAppearance.MouseOverBackColor = emphasized ? DesktopNoticeStyle.ActionHover : DesktopNoticeStyle.SoftAccent;
      FlatAppearance.MouseDownBackColor = FlatAppearance.MouseOverBackColor;
    }

    protected override void WndProc(ref Message message) {
      // Keep local decisions and the Stop button out of the SendInput stream.
      if ((message.Msg >= 0x0100 && message.Msg <= 0x0109 || message.Msg >= 0x0201 && message.Msg <= 0x0203) && IsInjected()) return;
      base.WndProc(ref message);
    }

    internal static bool IsInjected() {
      InputSource source;
      return GetCurrentInputMessageSource(out source) && source.Origin == 2; // IMO_INJECTED
    }

    [StructLayout(LayoutKind.Sequential)]
    struct InputSource { internal uint Device; internal uint Origin; }
    [DllImport("user32.dll")] static extern bool GetCurrentInputMessageSource(out InputSource source);
  }

  internal static class DesktopNoticeStyle {
    internal static readonly Font Body = new Font("Microsoft YaHei UI", 10f);
    internal static readonly Font Strong = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold);
    internal static readonly Font Heading = new Font("Microsoft YaHei UI", 16f, FontStyle.Bold);
    internal static readonly Color Action = ColorTranslator.FromHtml("#a94300");
    internal static readonly Color ActionHover = ColorTranslator.FromHtml("#78350f");
    internal static Color Canvas { get { return SystemInformation.HighContrast ? SystemColors.Window : ColorTranslator.FromHtml("#fffcf8"); } }
    internal static Color Ink { get { return SystemInformation.HighContrast ? SystemColors.WindowText : ColorTranslator.FromHtml("#332923"); } }
    internal static Color Muted { get { return SystemInformation.HighContrast ? SystemColors.WindowText : ColorTranslator.FromHtml("#68412b"); } }
    internal static Color SoftAccent { get { return SystemInformation.HighContrast ? SystemColors.Window : ColorTranslator.FromHtml("#fff0df"); } }
    internal static Color Edge { get { return SystemInformation.HighContrast ? SystemColors.WindowText : ColorTranslator.FromHtml("#c75400"); } }

    internal static Label TextLabel(string text, Font font, Color color) {
      return new Label { Text = text, Font = font, ForeColor = color, UseMnemonic = false, TextAlign = ContentAlignment.MiddleLeft };
    }

    internal static int Pixels(Graphics graphics, int at96Dpi) { return (int)Math.Round(at96Dpi * graphics.DpiX / 96); }

    internal static Size Measure(Graphics graphics, Control control, int width = Int32.MaxValue) {
      var flags = width == Int32.MaxValue ? TextFormatFlags.SingleLine : TextFormatFlags.WordBreak;
      return TextRenderer.MeasureText(graphics, control.Text, control.Font, new Size(width, Int32.MaxValue), TextFormatFlags.NoPrefix | flags);
    }
  }
}
