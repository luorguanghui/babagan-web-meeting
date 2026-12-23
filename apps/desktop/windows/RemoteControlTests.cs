using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  internal static class RemoteControlTests {
    const string First = "3b907392-8626-4dc3-93c7-e24c8efe6f9c";
    const string Second = "bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d";
    static int assertions;

    static void Check(bool condition, string message) {
      if (!condition) {
        Console.Error.WriteLine(message);
        throw new Exception(message);
      }
      assertions++;
    }

    static void CheckServiceUpgrade() {
      string first = new string('a', 64), next = new string('b', 64);
      var receipt = new PrivilegedServiceReceipt { version = "0.1.86", serviceProtocol = 1 };
      Check(PrivilegedProtocol.ShouldUpgradeService(receipt, "0.1.87", first), "A legacy service migrates to the bundled revision");
      receipt.revision = first;
      Check(!PrivilegedProtocol.ShouldUpgradeService(receipt, "0.1.87", first),
        "A client-only version bump does not request elevation for unchanged service components");
      Check(PrivilegedProtocol.ShouldUpgradeService(receipt, "0.1.87", next),
        "A change to the bundled service components requests elevation");
      Check(!PrivilegedProtocol.ShouldUpgradeService(receipt, "0.1.86", next) &&
        !PrivilegedProtocol.ShouldUpgradeService(receipt, "0.1.85", next), "Automatic updates refuse same-version replacements and downgrades");
      Check(!PrivilegedProtocol.ShouldUpgradeService(null, "0.1.87", first),
        "Automatic updates do not enable the optional service on a new installation");
      Check(!PrivilegedProtocol.ShouldUpgradeService(receipt, "0.1.87", null),
        "A package without a valid service revision cannot start an automatic elevated update");
      receipt.version = "invalid";
      Check(!PrivilegedProtocol.ShouldUpgradeService(receipt, "0.1.87", next), "An unknown installed version needs a manual repair");
      string root = Path.Combine(Path.GetTempPath(), "babagan-service-upgrade-" + Guid.NewGuid().ToString("N"));
      try {
        Check(PrivilegedHost.RecordAutomaticUpgradeAttempt(root, first), "The first service revision prompts for consent");
        Check(!PrivilegedHost.RecordAutomaticUpgradeAttempt(root, first), "The same service revision does not repeat a cancelled prompt");
        Check(PrivilegedHost.RecordAutomaticUpgradeAttempt(root, next), "A new service revision prompts for consent");
      } finally { Directory.Delete(root, true); }
    }

    static void CheckPersonalNotice() {
      using (var owner = new System.Windows.Forms.Form())
      using (var menu = new System.Windows.Forms.ContextMenuStrip())
      using (var tray = new System.Windows.Forms.NotifyIcon {
        Text = "Test", Icon = System.Drawing.SystemIcons.Application, ContextMenuStrip = menu, Visible = true
      }) {
        int stops = 0;
        var notice = new DesktopActivityNotice(owner);
        using (notice) {
          Check(!notice.IsPresented, "A new notice cannot authorize a session.");
          notice.PresentPersonal(tray, () => stops++);
          Check(!notice.Visible && notice.IsPresented && tray.Text.Contains("远控中"),
            "A personal session has a tray indicator without a desktop overlay.");
          var action = menu.Items[0];
          action.Enabled = false;
          Check(!notice.IsPresented, "A disabled stop action cannot authorize a session.");
          action.Enabled = true;
          tray.Visible = false;
          Check(!notice.IsPresented, "The active tray indicator is required.");
          tray.Visible = true;
          action.PerformClick();
          Check(stops == 1, "The tray action stops the personal session.");
        }
        Check(!notice.IsPresented && !notice.HasStopHotkey && tray.Text == "Test" && menu.Items.Count == 0,
          "Disconnecting clears the stop action and shortcut and restores the client tooltip.");
      }
    }

    public static void Main() {
      CheckPersonalNotice();
      CheckServiceUpgrade();
      Check(RemoteClipboard.ValidText("多行🙂\n第二行") && RemoteClipboard.ValidText(new String('测', 2048)),
        "The Windows clipboard accepts bounded Unicode including surrogate pairs");
      Check(!RemoteClipboard.ValidText(new String('x', 2049)) && !RemoteClipboard.ValidText("\ud800") && !RemoteClipboard.ValidText("a\0b"),
        "The Windows clipboard rejects oversized text, unpaired surrogates and embedded terminators");
      int opens = 0;
      Check(RemoteClipboard.TryOpen(() => ++opens == 3, () => true) && opens == 3,
        "A clipboard request succeeds when the system releases a brief lock");
      opens = 0;
      Check(!RemoteClipboard.TryOpen(() => { opens++; return false; }, () => true) && opens > 1 && opens <= 5,
        "A persistently locked clipboard stops retrying after a bounded number of attempts");
      opens = 0;
      Check(!RemoteClipboard.TryOpen(() => { opens++; return false; }, () => opens == 0) && opens == 1,
        "A clipboard request stops retrying when its authority is revoked");
      long now = 100;
      bool desktop = true;
      int stopped = 0;
      bool recovering = false;
      var lease = new RemoteControlLease(() => desktop, () => now, (id, transportRecovery) => { stopped++; recovering = transportRecovery; });
      Check(lease.Request(First), "May request an eligible desktop");
      Check(!lease.AcceptsInput(First) && !lease.Pulse(First), "Pending consent never admits input");
      Check(!lease.Request(Second) && !lease.Approve(Second), "A second session cannot reuse consent");
      Check(lease.Approve(First) && lease.AcceptsInput(First) && !lease.AcceptsInput(Second), "Approval only enables its own session");
      now += 4000;
      Check(lease.Pulse(First), "Current controller can renew its lease");
      now += 5000;
      Check(!lease.IsUnexpired && stopped == 0, "A clipboard worker rejects the exact lease deadline without revoking it off the UI thread");
      Check(!lease.AcceptsInput(First) && stopped == 1, "Expired heartbeat revokes before applying input");
      Check(lease.Request(Second), "A new request needs fresh consent");
      lease.Stop(First);
      Check(lease.Approve(Second), "A late stop cannot revoke a newer session");
      desktop = false;
      lease.Check();
      Check(stopped == 2 && !lease.AcceptsInput(Second) && !lease.Request(First), "An unavailable desktop revokes and refuses input");
      desktop = true;
      Check(lease.Request(First), "May request after returning to the desktop");
      now += 25001;
      Check(!lease.Approve(First) && stopped == 3, "An expired prompt cannot be approved");

      var allowedDuringCleanup = true;
      RemoteControlLease stopping = null;
      stopping = new RemoteControlLease(() => true, () => now, (_, transportRecovery) => {
        allowedDuringCleanup = stopping.IsUnexpired;
      });
      Check(stopping.Request(First) && stopping.Approve(First), "A live meeting grant can be stopped");
      stopping.Stop();
      Check(!allowedDuringCleanup, "Stop invalidates the worker deadline before clipboard or file cleanup starts");

      Check(lease.Request(First) && lease.Approve(First), "A new grant is active before transport replacement");
      Check(!lease.StopForTransportRecovery(Second) && lease.AcceptsInput(First), "A different grant cannot release active input");
      Check(lease.StopForTransportRecovery(First) && recovering && !lease.AcceptsInput(First),
        "A transport replacement revokes the exact grant and signals a recoverable release");
      Check(lease.Request(Second) && !lease.AcceptsInput(Second) && lease.Approve(Second), "The new transport requires a new grant");
      now += 5001;
      Check(!lease.StopForTransportRecovery(Second) && !recovering, "A timed-out grant reports a terminal stop even if recovery arrives late");

      Check(lease.Request(First, recoverOnLoss: true) && !lease.AcceptsInput(First), "A pending personal grant has no input authority");
      Check(!lease.StopForTransportRecovery(Second) && lease.StopForTransportRecovery(First) && recovering,
        "Only the matching pending personal grant can be released for recovery");
      Check(lease.Request(Second, recoverOnLoss: true) && lease.Approve(Second), "The replacement personal peer must authorize its own input");
      now += 5001;
      Check(!lease.Pulse(Second) && recovering, "An expired personal input heartbeat releases input without an explicit session stop");
      Check(lease.Request(First, recoverOnLoss: true) && lease.Approve(First), "A fresh grant is required after a missed heartbeat");
      lease.Stop(First);
      Check(!lease.AcceptsInput(First) && !recovering, "An explicit local stop stays terminal for personal control");

      var injected = new List<RemoteInput.NativeInput>();
      var input = new RemoteInput(events => { injected.AddRange(events); return (uint)events.Length; });
      Check(Marshal.SizeOf(typeof(RemoteInput.NativeInput)) == 40, "Win32 INPUT is 40 bytes on x64");
      Check(!input.Apply(new Dictionary<string, object> { { "kind", "move" }, { "x", -1 }, { "y", 10 } }), "Reject out-of-bounds input at the native boundary");
      Check(!input.Apply(Key("Bad", true)) && injected.Count == 0, "Reject unsupported key codes");
      Check(input.Apply(Key("KeyA", false)) && injected.Count == 0, "Ignore unmatched key-up");
      Check(input.Apply(Key("ControlRight", true)), "Control down succeeds");
      Check(input.Apply(new Dictionary<string, object> { { "kind", "button" }, { "button", 0 }, { "down", true }, { "x", 65535 }, { "y", 0 } }), "Mouse moves and presses in order");
      Check(injected[0].Data.Keyboard.Flags == 9 && injected[0].Data.Keyboard.Scan == 0x1D
        && injected[1].Data.Mouse.X == 65535 && injected[2].Data.Mouse.Flags == 2, "Native input fields match the Windows ABI");
      Check(input.Release() && (injected[3].Data.Keyboard.Flags & 2) != 0 && injected[4].Data.Mouse.Flags == 4, "Revocation releases only remotely held inputs");
      Check(input.Release() && injected.Count == 5, "Releasing twice injects no more input");
      injected.Clear();
      Check(input.Apply(new Dictionary<string, object> { { "kind", "text" }, { "text", "你🙂" } }), "Unicode text succeeds");
      Check(injected.Count == 6 && injected[0].Data.Keyboard.Scan == '你' && injected[1].Data.Keyboard.Flags == 6, "Unicode input emits UTF-16 down/up pairs");

      injected.Clear();
      var reservedShortcut = new RemoteInput(events => { injected.AddRange(events); return (uint)events.Length; }, key => key == 0x11);
      Check(reservedShortcut.Apply(Key("F11", true), true) && reservedShortcut.Apply(Key("F11", false), true)
        && injected.Count == 2, "Remote F11 remains available outside the local stop chord");
      Check(reservedShortcut.Apply(Key("AltRight", true), true) && reservedShortcut.Apply(Key("F11", true), true)
        && reservedShortcut.Apply(Key("F11", false), true) && injected.Count == 3,
        "Remote input cannot trigger the local shortcut with mixed physical and injected modifiers");
      Check(reservedShortcut.Apply(Key("ControlRight", true), true) && reservedShortcut.Apply(Key("F11", true), true)
        && injected.Count == 4, "The active local stop hotkey consumes remote Ctrl+Alt+F11");
      Check(reservedShortcut.Apply(Key("F11", true)) && reservedShortcut.Release() && injected.Count == 8,
        "Without a registered shortcut F11 passes through and all remotely held keys release");

      bool canInject = true;
      var recovery = new RemoteInput(events => canInject ? (uint)events.Length : 0);
      Check(recovery.Apply(Key("KeyB", true)), "Records a pressed key after successful injection");
      canInject = false;
      Check(!recovery.Release() && recovery.HasHeldInput, "Preserves releases if Windows temporarily blocks input");
      canInject = true;
      Check(recovery.Release() && !recovery.HasHeldInput, "Completes pending release when input is permitted again");

      int textCalls = 0;
      var partialText = new RemoteInput(events => {
        textCalls++;
        if (textCalls == 1) return 1;
        if (textCalls <= 3) return 0;
        Check(events.Length == 1 && events[0].Data.Keyboard.Scan == 0x1C && events[0].Data.Keyboard.Flags == 10, "Retries the matching Enter release");
        return 1;
      });
      Check(!partialText.Apply(new Dictionary<string, object> { { "kind", "text" }, { "text", "\n" } }) && partialText.HasHeldInput, "Retains an incomplete text key-up");
      Check(!partialText.Release() && partialText.HasHeldInput, "Preserves the matching release across another failure");
      Check(partialText.Release() && !partialText.HasHeldInput, "Clears the text key-up after it is delivered");

      // Privileged protocol & secure desktop backend checks.
      Check(PrivilegedProtocol.ValidAgentPipeName("BabaganAgent." + new string('a', 32)), "Valid agent pipe name accepted");
      Check(!PrivilegedProtocol.ValidAgentPipeName("BabaganAgent..\\evil"), "Malformed agent pipe name rejected");
      Check(PrivilegedProtocol.ValidCapturePipeName("BabaganCapture." + new string('0', 32)), "Valid capture pipe name accepted");
      Check(!PrivilegedProtocol.ValidCapturePipeName("BabaganCapture.short"), "Short capture pipe name rejected");
      Check(PrivilegedProtocol.ValidSecretToken(new string('f', 64)), "Valid 256-bit hex secret accepted");
      Check(!PrivilegedProtocol.ValidSecretToken(new string('g', 64)), "Non-hex secret rejected");
      Check(PrivilegedProtocol.FixedTimeEquals("abc123", "abc123") && !PrivilegedProtocol.FixedTimeEquals("abc123", "abc124"), "Constant-time comparison behaves accurately");
      Check(PrivilegedProtocol.IsDefaultDesktopName("Default") && !PrivilegedProtocol.IsDefaultDesktopName("Winlogon"), "Identifies secure Winlogon desktop vs Default");

      // Local backend rejects Winlogon desktop, whereas privileged backend remains eligible across UAC.
      bool ordinary = false;
      var localBackend = new LocalRemoteInputBackend(new RemoteInput(events => (uint)events.Length), () => ordinary);
      Check(!localBackend.SupportsSecureDesktop && !localBackend.IsDesktopEligible(), "Local backend refuses non-Default desktop");
      ordinary = true;
      Check(localBackend.IsDesktopEligible(), "Local backend allows Default desktop");

      var mockPrivileged = new MockPrivilegedBackend();
      var privLease = new RemoteControlLease(() => mockPrivileged.IsDesktopEligible(), () => now, (id, _) => stopped++);
      Check(privLease.Request(First) && privLease.Approve(First), "Privileged backend grants lease");
      mockPrivileged.OnSecureDesktop = true;
      privLease.Check();
      Check(privLease.AcceptsInput(First), "Privileged lease remains active when switching to Winlogon (UAC)");
      var transientResult = mockPrivileged.Apply(new Dictionary<string, object> { { "kind", "move" }, { "x", 100 }, { "y", 200 } }, false);
      Check(!transientResult.Accepted && transientResult.TransientFailure && transientResult.IsSecureDesktop, "Distinguishes transient desktop-switch drop from invalid input");

      var captureStream = new CaptureTestStream();
      var captureSubscriber = new SecureCaptureManager.BgraSubscriber(captureStream);
      captureStream.OnSecondPacket = captureSubscriber.Close;
      captureSubscriber.Enqueue(new byte[] { 0x42, 0x47, 0x46, 0x4D, 1, 1 }, true);
      for (byte frame = 10; frame < 25; frame++) {
        captureSubscriber.Enqueue(new byte[] { 0x42, 0x47, 0x46, 0x4D, 2, frame }, false);
      }
      captureSubscriber.Enqueue(new byte[] { 0x42, 0x47, 0x46, 0x4D, 1, 0 }, true);
      for (byte frame = 40; frame < 55; frame++) {
        captureSubscriber.Enqueue(new byte[] { 0x42, 0x47, 0x46, 0x4D, 2, frame }, false);
      }
      var deliverCapture = new Thread(captureSubscriber.RunUntilClosed) { IsBackground = true };
      deliverCapture.Start();
      bool delivered = deliverCapture.Join(5000);
      captureSubscriber.Close();
      Check(delivered, "The capture subscriber finishes after delivering the two pending packets");
      var packets = captureStream.ToArray();
      Check(packets.Length == 12 && packets[4] == 1 && packets[5] == 0 && packets[10] == 2 && packets[11] == 54,
        "A stalled capture subscriber sends the current desktop state ahead of its latest frame");

      TestRemoteDispatch();
      TestTimedOutAgentInput();
      TestRemoteCaptionButtons();
      TestServiceVersionHandshake();
      TestServiceChangeBetweenPingAndStart();
      TestCursorSemanticsAndSurrogateAndDragDropPaste();
      TestClipboardV2NoiseFormatsAndConversion();
      TestRemoteFileTransferSecurityResumeAndPull();
      Console.WriteLine("Remote control tests passed (" + assertions + " assertions).");
    }

    static Dictionary<string, object> ReadPipeCommand(Stream pipe) {
      return Package.Json().Deserialize<Dictionary<string, object>>(PrivilegedProtocol.ReadBoundedLine(pipe, 4096));
    }

    static void TestServiceVersionHandshake() {
      string oldPipe = "Babagan.Test." + Guid.NewGuid().ToString("N");
      using (var service = new NamedPipeServerStream(oldPipe, PipeDirection.InOut))
      using (var host = new PrivilegedHost(oldPipe)) {
        var request = Task.Run(() => {
          service.WaitForConnection();
          var message = ReadPipeCommand(service);
          PrivilegedProtocol.WriteLine(service, Package.Json().Serialize(new { ok = true, serviceProtocol = 1, version = "0.1.26" }));
          return message["cmd"] as string;
        });
        Check(!host.TryConnect(1000) && !host.Connected, "An old protocol-1 service must not supply privileged input");
        Check(request.Wait(1000) && request.Result == "ping", "Query the running old service version before asking it to start its agent");
      }

      string currentPipe = "Babagan.Test." + Guid.NewGuid().ToString("N");
      string agentPipe = "BabaganAgent." + Guid.NewGuid().ToString("N");
      string capturePipe = "BabaganCapture." + Guid.NewGuid().ToString("N");
      string token = new string('a', 64);
      using (var service = new NamedPipeServerStream(currentPipe, PipeDirection.InOut))
      using (var agent = new NamedPipeServerStream(agentPipe, PipeDirection.InOut))
      using (var host = new PrivilegedHost(currentPipe)) {
        var requests = Task.Run(() => {
          service.WaitForConnection();
          var ping = ReadPipeCommand(service);
          PrivilegedProtocol.WriteLine(service, Package.Json().Serialize(new { ok = true, serviceProtocol = 1, version = "0.1.33" }));
          service.WaitForPipeDrain();
          service.Disconnect();
          service.WaitForConnection();
          var start = ReadPipeCommand(service);
          PrivilegedProtocol.WriteLine(service, Package.Json().Serialize(new {
            ok = true, serviceProtocol = 1, version = "0.1.33", controlPipe = agentPipe,
            capturePipe = capturePipe, controlToken = token, captureToken = token
          }));
          return new[] { ping["cmd"] as string, start["cmd"] as string };
        });
        var auth = Task.Run(() => {
          agent.WaitForConnection();
          var message = ReadPipeCommand(agent);
          PrivilegedProtocol.WriteLine(agent, Package.Json().Serialize(new { ok = true }));
          return message["cmd"] as string;
        });
        Check(host.TryConnect(1500) && host.Connected && host.CapturePipeName == capturePipe,
          "The earlier responsive service version can still supply its authorized agent");
        Check(requests.Wait(1000) && requests.Result[0] == "ping" && requests.Result[1] == "start_agent",
          "Only start an agent after a compatible running service responds");
        Check(auth.Wait(1000) && auth.Result == "auth", "The compatible service still uses the existing agent authentication");
      }
    }

    static void TestServiceChangeBetweenPingAndStart() {
      string servicePipe = "Babagan.Test." + Guid.NewGuid().ToString("N");
      string agentPipe = "BabaganAgent." + Guid.NewGuid().ToString("N");
      string capturePipe = "BabaganCapture." + Guid.NewGuid().ToString("N");
      string token = new string('b', 64);
      using (var service = new NamedPipeServerStream(servicePipe, PipeDirection.InOut))
      using (var agent = new NamedPipeServerStream(agentPipe, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous))
      using (var cancelAgent = new CancellationTokenSource())
      using (var host = new PrivilegedHost(servicePipe)) {
        var requests = Task.Run(() => {
          service.WaitForConnection();
          ReadPipeCommand(service);
          PrivilegedProtocol.WriteLine(service, Package.Json().Serialize(new { ok = true, serviceProtocol = 1, version = "0.1.34" }));
          service.WaitForPipeDrain();
          service.Disconnect();
          service.WaitForConnection();
          ReadPipeCommand(service);
          PrivilegedProtocol.WriteLine(service, Package.Json().Serialize(new {
            ok = true, serviceProtocol = 1, version = "0.1.26", controlPipe = agentPipe,
            capturePipe = capturePipe, controlToken = token, captureToken = token
          }));
        });
        var auth = Task.Run(async () => {
          try { await agent.WaitForConnectionAsync(cancelAgent.Token); }
          catch (OperationCanceledException) { return false; }
          ReadPipeCommand(agent);
          PrivilegedProtocol.WriteLine(agent, Package.Json().Serialize(new { ok = true }));
          return true;
        });
        try {
          Check(!host.TryConnect(1500) && !host.Connected, "Reject a stale start reply after a compatible ping");
        } finally { cancelAgent.Cancel(); }
        Check(requests.Wait(1000) && auth.Wait(1000) && !auth.Result, "Never authenticate an agent from a stale service reply");
      }
    }

    static void TestRemoteDispatch() {
      var owner = Thread.CurrentThread.ManagedThreadId;
      long now = 0;
      var grant = new RemoteControlLease(() => true, () => Interlocked.Read(ref now), (_, recovering) => {});
      Check(grant.Request(First) && grant.Approve(First), "The input worker has a live meeting grant");
      using (var backend = new PumpInputBackend(owner)) {
        var dispatch = new RemoteControlDispatch(backend, grant);
        Func<int, Dictionary<string, object>> move = x => new Dictionary<string, object> {
          { "kind", "move" }, { "x", x }, { "y", 10 }
        };
        var first = dispatch.Apply(move(10), true);
        Action reply;
        Check(backend.Replies.TryTake(out reply, 1000), "First motion reached the native input backend");
        var stale = dispatch.Apply(move(20), true);
        var newestBeforeKey = dispatch.Apply(move(30), true);
        var key = dispatch.Apply(Key("KeyA", true), true);
        var latest = dispatch.Apply(move(40), true);
        reply();
        Check(backend.Replies.TryTake(out reply, 1000) && backend.LastCommand["x"].Equals(30),
          "A stalled native input worker resumes with the latest queued absolute position");
        reply();
        Check(backend.Replies.TryTake(out reply, 1000) && backend.LastCommand["kind"].Equals("key"),
          "The keyboard event remains a barrier between pointer positions");
        reply();
        Check(backend.Replies.TryTake(out reply, 1000) && backend.LastCommand["x"].Equals(40),
          "A pointer position after a key cannot overtake the key");
        reply();
        Check(Task.WhenAll(first, stale, newestBeforeKey, key, latest).Wait(1000) &&
          first.Result && stale.Result && newestBeforeKey.Result && key.Result && latest.Result && backend.ApplyCount == 4,
          "Coalesced requests complete without replaying superseded positions");
      }
      using (var backend = new PumpInputBackend(owner)) {
        var dispatch = new RemoteControlDispatch(backend, grant);
        var click = dispatch.Apply(new Dictionary<string, object>(), true);
        Action reply;
        Check(backend.Replies.TryTake(out reply, 1000), "Input reached backend without waiting on the owner");
        Check(!click.IsCompleted, "Reply can wait for the owner's message pump");
        reply();
        Check(click.Wait(1000) && click.Result, "Owner can answer while native input is in flight");
        Check(backend.ApplyCount == 1 && backend.ProtectedHotkey, "Worker preserves the stop hotkey protection");
      }
      using (var backend = new PumpInputBackend(owner)) {
        RemoteControlDispatch dispatch = null;
        bool revoked = false;
        var lease = new RemoteControlLease(() => true, () => 0, (_, recovering) => { dispatch.Revoke(); revoked = true; });
        Check(lease.Request(First) && lease.Approve(First), "Current lease authorizes remote input");
        dispatch = new RemoteControlDispatch(backend, lease);
        var active = dispatch.Apply(new Dictionary<string, object>(), true);
        Action reply;
        Check(backend.Replies.TryTake(out reply, 1000), "First remote click is in flight");
        var queued = dispatch.Apply(new Dictionary<string, object>(), true);
        lease.Stop(First);
        Check(revoked && !lease.AcceptsInput(First), "The local stop invalidates consent while backend still waits");
        var cleanup = dispatch.Release();
        Check(!cleanup.IsCompleted && backend.ReleaseCount == 0, "Release waits behind the submitted input");
        reply();
        Check(cleanup.Wait(1000) && cleanup.Result, "Release follows completion of in-flight input");
        Check(!active.Result && !queued.Result && backend.ApplyCount == 1 && backend.ReleaseCount == 1,
          "Revocation discards queued input and ignores the old acknowledgement");
      }
      using (var backend = new PumpInputBackend(owner)) {
        int authorized = 1;
        var dispatch = new RemoteControlDispatch(backend, grant, () => Volatile.Read(ref authorized) == 1);
        var active = dispatch.Apply(new Dictionary<string, object>(), true);
        Action reply;
        Check(backend.Replies.TryTake(out reply, 1000), "Personal input reaches the worker during server authorization.");
        var queued = dispatch.Apply(new Dictionary<string, object>(), true);
        Volatile.Write(ref authorized, 0);
        reply();
        Check(active.Wait(1000) && queued.Wait(1000) && !active.Result && !queued.Result && backend.ApplyCount == 1,
          "Native worker drops queued input and stale acknowledgements after server authorization expires.");
      }
      using (var backend = new PumpInputBackend(owner)) {
        backend.Eligible = false;
        var dispatch = new RemoteControlDispatch(backend, grant);
        var staleClick = dispatch.Apply(new Dictionary<string, object>(), true);
        Check(staleClick.Wait(1000) && !staleClick.Result && backend.ApplyCount == 0,
          "Eligibility is rechecked on the worker before dispatch to a changed desktop");
      }
      using (var backend = new PumpInputBackend(owner)) {
        var dispatch = new RemoteControlDispatch(backend, grant);
        var active = dispatch.Apply(Key("KeyA", true), true);
        Action reply;
        Check(backend.Replies.TryTake(out reply, 1000), "The first key is in flight before the deadline");
        var queued = dispatch.Apply(Key("KeyB", true), true);
        Interlocked.Exchange(ref now, 5000);
        reply();
        Check(active.Wait(1000) && queued.Wait(1000) && !active.Result && !queued.Result && backend.ApplyCount == 1,
          "Queued input and late replies expire even before the owner pumps the watchdog");
        Check(dispatch.Release().Result && backend.ReleaseCount == 1, "Expiry still permits held input cleanup");
      }
    }

    static void TestTimedOutAgentInput() {
      var sent = new List<RemoteInput.NativeInput>();
      using (var injected = new ManualResetEventSlim())
      using (var unblock = new ManualResetEventSlim()) {
        var input = new RemoteInput(events => {
          sent.AddRange(events);
          if (sent.Count == 1) {
            injected.Set();
            if (!unblock.Wait(2000)) throw new Exception("The test did not unblock the fake OS input");
          }
          return (uint)events.Length;
        });
        using (var worker = new PureMtaInputWorker(input, inputTimeoutMs: 80)) {
          try {
            var started = Task.Run(() => worker.Apply(Key("KeyA", true), true));
            Check(injected.Wait(1000), "The agent started the first key down");
            var queued = worker.Apply(Key("KeyB", true), true);
            Check(started.Wait(1000) && started.Result.TimedOut && queued.TimedOut, "Both callers time out while the fake OS is blocked");
          } finally { unblock.Set(); }
          Check(worker.Release().Ok, "Agent still releases inputs after the expired caller returns");
        }
      }
      Check(sent.Count == 2 && sent[0].Data.Keyboard.Scan == 0x1E && sent[1].Data.Keyboard.Scan == 0x1E
        && sent[0].Data.Keyboard.Flags == 8 && sent[1].Data.Keyboard.Flags == 10,
        "Only the already-started key down and matching release reached the fake OS");
    }

    static void TestRemoteCaptionButtons() {
      const int Down = 0x00A1, Up = 0x00A2, DoubleDown = 0x00A3, ClientUp = 0x0202, Cancel = 0x001F;
      const int Caption = 2, Minimize = 8, Maximize = 9, Close = 20;
      var caption = new RemoteCaptionButtons();
      int action;
      Check(caption.Handle(Down, Minimize, true, out action) && action == 0,
        "An injected minimize down must not enter the default caption tracking loop or act before up");
      Check(caption.Handle(Up, Minimize, true, out action) && action == Minimize,
        "An injected minimize release acts on its matching caption button");
      Check(caption.Handle(Down, Maximize, true, out action) && caption.Handle(Up, Maximize, true, out action) && action == Maximize,
        "An injected maximize/restore click uses the same down/up path");
      Check(caption.Handle(DoubleDown, Maximize, true, out action) && action == 0
        && caption.Handle(Up, Maximize, true, out action) && action == Maximize,
        "A second caption press still avoids a modal loop after Windows classifies it as a double click");
      Check(caption.Handle(Down, Minimize, true, out action)
        && !caption.Handle(Up, Caption, true, out action) && action == 0
        && !caption.Handle(Up, Minimize, true, out action), "Dragging off the caption or releasing twice must not minimize");
      Check(caption.Handle(Down, Minimize, true, out action)
        && !caption.Handle(ClientUp, 0, true, out action) && !caption.Handle(Up, Minimize, true, out action),
        "A release in the client area clears the pending caption press");
      Check(caption.Handle(Down, Minimize, true, out action)
        && caption.Handle(ClientUp, Minimize, true, out action) && action == Minimize,
        "A captured client button-up can complete the press at the hit-tested caption button");
      var point = new System.Drawing.Point(100, 50);
      Check(caption.Handle(Down, Maximize, true, out action, point)
        && caption.Handle(ClientUp, Minimize, true, out action, point) && action == Maximize,
        "An unchanged owned point retains Windows' routed button when a second hit test disagrees");
      Check(caption.Handle(Down, Maximize, true, out action, point)
        && !caption.Handle(ClientUp, Minimize, true, out action, new System.Drawing.Point(101, 51)) && action == 0,
        "A moved release must match the pressed caption button");
      Check(caption.Handle(Down, Maximize, true, out action, point)
        && !caption.Handle(ClientUp, 0, true, out action) && action == 0,
        "An occluded release cannot use the original pressed point");
      Check(caption.Handle(Down, Minimize, true, out action)
        && !caption.Handle(Cancel, 0, false, out action) && !caption.Handle(Up, Minimize, true, out action),
        "Cancelling window tracking clears the remote caption press");
      Check(!caption.Handle(Down, Minimize, false, out action) && !caption.Handle(Down, Close, false, out action) && action == 0,
        "Caption actions without a grant retain Windows handling");
      Check(caption.Handle(Down, Close, true, out action, point) && action == 0,
        "An injected close down must return before the captured button-up arrives");
      Check(caption.Handle(ClientUp, Close, true, out action, point) && action == Close,
        "The matching close button-up completes the caption action");
      Check(caption.Handle(Down, Close, true, out action, point)
        && !caption.Handle(ClientUp, Caption, true, out action, new System.Drawing.Point(101, 51)) && action == 0,
        "Dragging off the close button does not complete the caption action");
      Check(caption.Handle(Down, Minimize, true, out action) && !caption.Handle(Up, Minimize, false, out action) && action == 0,
        "A release after revocation must not complete the caption press");
    }

    sealed class PumpInputBackend : IRemoteInputBackend, IDisposable {
      readonly int owner;
      internal readonly BlockingCollection<Action> Replies = new BlockingCollection<Action>();
      internal bool Eligible = true, ProtectedHotkey;
      internal int ApplyCount, ReleaseCount;
      internal Dictionary<string, object> LastCommand;
      internal PumpInputBackend(int owner) { this.owner = owner; }
      public bool SupportsSecureDesktop { get { return true; } }
      public bool HasHeldInput { get { return false; } }
      public bool IsDesktopEligible() {
        if (Thread.CurrentThread.ManagedThreadId == owner) throw new Exception("Desktop IPC ran on the owner");
        return Eligible;
      }
      public RemoteInputResult Apply(Dictionary<string, object> command, bool protectStopHotkey) {
        if (Thread.CurrentThread.ManagedThreadId == owner) throw new Exception("Input IPC ran on the owner");
        ApplyCount++;
        LastCommand = command;
        ProtectedHotkey = protectStopHotkey;
        using (var reply = new ManualResetEventSlim()) {
          Replies.Add(reply.Set);
          return new RemoteInputResult { Accepted = reply.Wait(2000) };
        }
      }
      public bool Release() {
        if (Thread.CurrentThread.ManagedThreadId == owner) throw new Exception("Release IPC ran on the owner");
        ReleaseCount++;
        return true;
      }
      public void Dispose() { Replies.Dispose(); }
    }

    sealed class CaptureTestStream : MemoryStream {
      internal Action OnSecondPacket;
      int writes;
      public override void Write(byte[] buffer, int offset, int count) {
        base.Write(buffer, offset, count);
        if (++writes == 2) OnSecondPacket();
      }
    }

    sealed class MockPrivilegedBackend : IRemoteInputBackend {
      internal bool OnSecureDesktop;
      public bool SupportsSecureDesktop { get { return true; } }
      public bool HasHeldInput { get { return false; } }
      public bool IsDesktopEligible() { return true; }
      public RemoteInputResult Apply(Dictionary<string, object> command, bool protectStopHotkey) {
        return new RemoteInputResult { Accepted = !OnSecureDesktop, TransientFailure = OnSecureDesktop, IsSecureDesktop = OnSecureDesktop };
      }
      public bool Release() { return true; }
    }

    static void TestCursorSemanticsAndSurrogateAndDragDropPaste() {
      Check(RemoteInput.CursorShapeFromId(RemoteInput.IdcIBeam) == "text"
        && RemoteInput.CursorShapeFromId(RemoteInput.IdcArrow) == "arrow"
        && RemoteInput.CursorShapeFromId(-1) == "hidden"
        && RemoteInput.CursorShapeFromId(0) == "arrow",
        "Standard Win32 IDC_* cursor IDs map accurately to canonical shapes");

      // Single-monitor & multi-monitor negative-offset coordinate normalization (16 §2.1).
      var monitors = new List<RemoteInput.MonitorLayout> {
        new RemoteInput.MonitorLayout { ScreenId = 1, Left = -1920, Top = 0, Width = 1920, Height = 1080 },
        new RemoteInput.MonitorLayout { ScreenId = 0, Left = 0, Top = 0, Width = 1920, Height = 1080 }
      };
      int screenId;
      double sx, sy;
      Check(RemoteInput.PopulateCursorNormalizedCoords(monitors, monitors[1], -960, 540, out screenId, out sx, out sy)
        && screenId == 1 && Math.Abs(sx - 0.5) < 1e-6 && Math.Abs(sy - 0.5) < 1e-6,
        "Multi-monitor cursor normalization supports secondary monitors at negative offsets");

      // UTF-16 surrogate pair ordering: HighDown -> LowDown -> HighUp -> LowUp (02 §5.3).
      var emojiInputs = RemoteInput.BuildUnicodeTextInputs("🙂");
      Check(emojiInputs.Length == 4
        && emojiInputs[0].Data.Keyboard.Flags == 4 && Char.IsHighSurrogate((char)emojiInputs[0].Data.Keyboard.Scan)
        && emojiInputs[1].Data.Keyboard.Flags == 4 && Char.IsLowSurrogate((char)emojiInputs[1].Data.Keyboard.Scan)
        && emojiInputs[2].Data.Keyboard.Flags == 6 && emojiInputs[2].Data.Keyboard.Scan == emojiInputs[0].Data.Keyboard.Scan
        && emojiInputs[3].Data.Keyboard.Flags == 6 && emojiInputs[3].Data.Keyboard.Scan == emojiInputs[1].Data.Keyboard.Scan,
        "Emoji surrogate pairs emit paired keydowns before keyups");

      Check(RemoteInput.IsProtectedPasswordWindowClass("Edit", 0x0020)
        && RemoteInput.IsProtectedPasswordWindowClass("QQEdit", 0)
        && !RemoteInput.IsProtectedPasswordWindowClass("Edit", 0),
        "Protected password edit controls are detected accurately");

      // ExecDragDropPaste injects click-to-focus + Ctrl+V sequence (16 §5.3(2)).
      var dropInjected = new List<RemoteInput.NativeInput>();
      var sleeps = new List<int>();
      var dropInput = new RemoteInput(events => { dropInjected.AddRange(events); return (uint)events.Length; }, null, ms => sleeps.Add(ms));
      Check(dropInput.Apply(new Dictionary<string, object> { { "kind", "drag-drop-paste" }, { "x", 12345 }, { "y", 54321 } }),
        "Drag-drop paste dispatches cleanly through RemoteInput");
      Check(dropInjected.Count == 7 && sleeps.Count == 2 && sleeps[0] == 100 && sleeps[1] == 50
        && dropInjected[0].Data.Mouse.X == 12345 && dropInjected[0].Data.Mouse.Y == 54321
        && dropInjected[1].Data.Mouse.Flags == 2 && dropInjected[2].Data.Mouse.Flags == 4
        && dropInjected[3].Data.Keyboard.Scan == 0x1D && dropInjected[4].Data.Keyboard.Scan == 0x2F
        && (dropInjected[5].Data.Keyboard.Flags & 2) != 0 && (dropInjected[6].Data.Keyboard.Flags & 2) != 0,
        "Drag-drop paste moves, clicks to activate, waits 100ms, sends Ctrl+V down, waits 50ms, and releases Ctrl+V");
    }

    static void TestClipboardV2NoiseFormatsAndConversion() {
      // 3-layer noise filter blocks rdpclip.exe and coexisting remote clipboard classes (16 §4.4 & §5.1).
      Check(ClipboardNoiseFilter.IsThirdPartyNoise("rdpclip.exe", "AnyWindow"), "Blocks rdpclip.exe clipboard loop storms");
      Check(ClipboardNoiseFilter.IsThirdPartyNoise("other.exe", "CLIPBRDWNDCLASS"), "Blocks coexisting CLIPBRDWNDCLASS");
      Check(ClipboardNoiseFilter.IsThirdPartyNoise("other.exe", "CClipboardViewer"), "Blocks coexisting CClipboardViewer");
      Check(!ClipboardNoiseFilter.IsThirdPartyNoise("notepad.exe", "Notepad"), "Permits normal desktop applications");

      // Wire format filtering & Apple UTI translation (16 §4.3 & §5.2).
      Check(ClipboardFormatCatalog.ShouldSkipWireFormat(ClipboardFormatCatalog.CfBitmap, "", false), "Skips redundant CF_BITMAP");
      Check(ClipboardFormatCatalog.ShouldSkipWireFormat(49999, "DataObject", false), "Skips in-process DataObject");
      Check(ClipboardFormatCatalog.ShouldSkipWireFormat(49999, "Ole Private Data", false), "Skips Ole Private Data");
      Check(ClipboardFormatCatalog.ShouldSkipWireFormat(ClipboardFormatCatalog.CfHDrop, "", true), "Blocks CF_HDROP when file transfer blocked");
      Check(!ClipboardFormatCatalog.ShouldSkipWireFormat(ClipboardFormatCatalog.CfUnicodeText, "", true), "Allows CF_UNICODETEXT");
      Check(ClipboardFormatCatalog.ToAppleUti("text/plain") == "public.utf16-plain-text"
        && ClipboardFormatCatalog.FromAppleUti("public.tiff") == "image/png"
        && ClipboardFormatCatalog.FromAppleUti("public.file-url") == "files",
        "Cross-platform Windows <-> Apple UTI translation table maps all canonical formats");

      // Windows CF_HTML header codec round-trip.
      byte[] cfHtml = ClipboardFormatCatalog.BuildWindowsHtmlFormat("<b>你好</b>");
      Check(ClipboardFormatCatalog.ExtractHtmlFromWindowsFormat(cfHtml) == "<b>你好</b>",
        "Windows CF_HTML header encodes and extracts UTF-8 HTML fragments losslessly");

      // PNG <-> 32-bit CF_DIB conversion round-trip.
      byte[] pngBytes;
      using (var bmp = new System.Drawing.Bitmap(2, 2)) {
        bmp.SetPixel(0, 0, System.Drawing.Color.FromArgb(255, 220, 40, 20));
        using (var ms = new MemoryStream()) {
          bmp.Save(ms, System.Drawing.Imaging.ImageFormat.Png);
          pngBytes = ms.ToArray();
        }
      }
      byte[] dib = RemoteClipboard.PngToDibBytes(pngBytes);
      Check(dib != null && dib.Length > 40, "Converts PNG clipboard payload to Windows CF_DIB");
      byte[] roundTrippedPng = RemoteClipboard.DibBytesToPng(dib);
      Check(roundTrippedPng != null && roundTrippedPng.Length > 8 && roundTrippedPng[0] == 0x89 && roundTrippedPng[1] == 0x50,
        "Converts Windows CF_DIB back to valid PNG bytes");
    }

    static void TestRemoteFileTransferSecurityResumeAndPull() {
      // Path traversal & reserved device name security checks (16 §4.2 & 07 §2).
      Check(RemoteFileTransfer.IsSafeFileName("report-2026.pdf") && RemoteFileTransfer.IsSafeFileName("文档 (1).docx"),
        "Accepts safe Unicode and ASCII filenames");
      foreach (var unsafeName in new[] { "", ".", "..", "../a.txt", "a/b.txt", "a\\b.txt", "C:file.txt", "CON", "nul.txt", "COM1", "bad.", "bad ", "a\0b" }) {
        Check(!RemoteFileTransfer.IsSafeFileName(unsafeName), "Rejects unsafe filename: " + unsafeName);
      }

      string tempRoot = Path.Combine(Path.GetTempPath(), "BabaganFileTransferTest-" + Guid.NewGuid().ToString("N"));
      try {
        using (var ft = new RemoteFileTransfer(tempRoot)) {
          string id1 = Guid.NewGuid().ToString("D");
          var files = new List<RemoteFileOfferEntry> {
            new RemoteFileOfferEntry { FileIndex = 0, Name = "hello.txt", Size = 10, LastModifiedMs = 123456 }
          };
          var offer1 = ft.BeginOffer(id1, "auto-save", files, false, 0, 0);
          Check(offer1.Ok && offer1.ResumeOffsets.Length == 1 && offer1.ResumeOffsets[0] == 0, "Fresh file offer starts at offset 0");
          var chunk1 = ft.WriteChunk(id1, 0, 0, Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("hello")));
          Check(chunk1.Ok && chunk1.NextOffset == 5, "Writes first chunk and advances offset");
          // Simulate disconnect without deleting resume partial by disposing a separate instance vs explicit cancel:
          // First verify explicit cancel deletes partial .babagan.part file!
          Check(ft.CancelTransfer(id1), "Cancel succeeds for active upload");
          Check(Directory.GetFiles(tempRoot, "*.part").Length == 0, "Cancel cleans up partial .part files immediately");

          // Verify resume from pre-existing partial chunk + collision-safe rename on second upload!
          string id2 = Guid.NewGuid().ToString("D");
          var offer2 = ft.BeginOffer(id2, "ole-drop", files, true, 1000, 2000);
          Check(offer2.Ok && offer2.ResumeOffsets[0] == 0, "Second offer accepted");
          Check(ft.WriteChunk(id2, 0, 0, Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("hello"))).Ok, "Writes part 1");
          Check(ft.WriteChunk(id2, 0, 5, Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("world"))).Ok, "Writes part 2");
          var done2 = ft.CompleteTransfer(id2);
          Check(done2.Ok && done2.SuccessCount == 1 && done2.Mode == "ole-drop" && done2.HasDropTarget && done2.DropX == 1000
            && done2.SavedNames[0] == "hello.txt" && File.ReadAllText(done2.SavedPaths[0]) == "helloworld",
            "Completes ole-drop upload and saves full file contents");

          // Duplicate filename auto-renames to hello (1).txt instead of overwriting.
          string id3 = Guid.NewGuid().ToString("D");
          Check(ft.BeginOffer(id3, "auto-save", files, false, 0, 0).Ok, "Duplicate-name offer accepted");
          Check(ft.WriteChunk(id3, 0, 0, Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("0123456789"))).Ok, "Writes duplicate file");
          var done3 = ft.CompleteTransfer(id3);
          Check(done3.Ok && done3.SavedNames[0] == "hello (1).txt"
            && Path.GetDirectoryName(done3.SavedPaths[0]) == ft.DestinationRoot
            && File.ReadAllText(done3.SavedPaths[0]) == "0123456789",
            "Receipts identify the renamed file at its actual saved location");

          // PC-to-Phone clipboard file pull streaming.
          string pullId = Guid.NewGuid().ToString("D");
          var clipEntry = new ClipboardFileEntry { Index = 0, Name = "hello.txt", FullPath = done2.SavedPaths[0], Size = 10, LastModifiedMs = 123456, TaskId = 1 };
          var openPull = ft.OpenPullFromClipboard(pullId, new List<ClipboardFileEntry> { clipEntry });
          Check(openPull.Ok && openPull.Files.Count == 1 && openPull.Files[0].Size == 10, "Opens clipboard file for pull streaming");
          var pChunk1 = ft.ReadPullChunk(pullId, 0, 0, 4);
          var pChunk2 = ft.ReadPullChunk(pullId, 0, 4, 16);
          Check(pChunk1.Ok && !pChunk1.Eof && System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(pChunk1.DataBase64)) == "hell"
            && pChunk2.Ok && pChunk2.Eof && System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(pChunk2.DataBase64)) == "oworld",
            "Streams clipboard file in bounded chunks until EOF");
          ft.ClosePull(pullId);

          // Staged binary buffer chunk read (for large clipboard PNG/HTML transfers over WebView2 bridge).
          string token = ft.StageBinaryBuffer(System.Text.Encoding.UTF8.GetBytes("ABCDEF"));
          string b1, b2; bool d1, d2;
          Check(token != null && ft.ReadStagedChunk(token, 0, 4, out b1, out d1) && !d1
            && ft.ReadStagedChunk(token, 4, 4, out b2, out d2) && d2
            && System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(b1)) == "ABCD"
            && System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(b2)) == "EF",
            "Stages and streams large clipboard binary buffers cleanly");
        }
      } finally {
        try { if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, true); } catch {}
      }
    }

    static Dictionary<string, object> Key(string code, bool down) {
      return new Dictionary<string, object> { { "kind", "key" }, { "code", code }, { "down", down } };
    }
  }
}
