using System;
using System.IO;
using System.Threading;

namespace Babagan {
  internal static class HelperTests {
    const string SessionId = "aa1932e1-d350-401d-a078-821e9a7c2876";
    const int Port = 12345;
    const string PipeFixture = @"
import('node:readline').then(({ createInterface }) => {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const sessionId = '__SESSION_ID__';
  const origin = process.argv[process.argv.indexOf('--origin') + 1];
  let next = 'capture-grant';
  let personal = false;
  let secureConfigs = 0;
  const send = message => process.stdout.write(JSON.stringify({ v: 1, ...message }) + '\n');
  const fail = () => { process.exitCode = 1; input.close(); process.stdin.destroy(); };
  input.on('line', line => {
    const command = JSON.parse(line);
    if (command.v !== 1) return fail();
    if (command.type === 'secure-capture-config') {
      if (Object.keys(command).length !== 4 || next !== 'capture-grant' || personal) return fail();
      secureConfigs++;
      if (secureConfigs === 1 && command.pipe === 'BabaganCapture.' + 'a'.repeat(32) && command.token === 'B'.repeat(43)) return;
      if (secureConfigs === 2 && command.pipe === null && command.token === null) return;
      return fail();
    }
    if (command.type !== next || secureConfigs === 1) return fail();
    if (command.type === 'stop') {
      if (Object.keys(command).length !== 2) return fail();
      next = 'eof';
      return;
    }
    const privateGrant = personal && command.type === 'capture-grant';
    if (Object.keys(command).length !== (privateGrant ? 4 : 3) || command.sessionId !== sessionId) return fail();
    if (privateGrant && command.allowRelayControl !== true) return fail();
    if (command.type === 'capture-grant') {
      send({ type: 'capture-grant', sessionId: sessionId.toUpperCase(), port: 12346, token: 'B'.repeat(43) });
      send({ type: 'capture-grant', sessionId, port: 12345, token: 'A'.repeat(43) });
      send({ type: 'activity', sessionId, captureActive: true });
      next = 'capture-revoke';
    } else {
      send({ type: 'activity', sessionId, captureActive: false });
      next = personal ? 'stop' : 'capture-grant';
      personal = true;
    }
  });
  input.on('close', () => { if (next !== 'eof') process.exitCode = 1; });
  send({ type: 'ready', launchUrl: origin + '/', port: 12345 });
});";

    static void Check(bool condition, string message) {
      if (!condition) {
        Console.Error.WriteLine(message);
        throw new Exception(message);
      }
    }

    static int Main(string[] args) {
      var root = Path.GetFullPath(args[0]);
      Directory.CreateDirectory(root);
      var entry = Package.Child(root, "apps/native-capture/dist/desktop-host.js");
      Directory.CreateDirectory(Path.GetDirectoryName(entry));
      RuntimeDependencies.Save(root, new RuntimePaths { node = args[1], ffmpeg = args[1] });

      File.WriteAllText(entry, PipeFixture.Replace("__SESSION_ID__", SessionId));
      CheckPipeRoundTrip(root);
      File.WriteAllText(entry, "process.stdout.write(JSON.stringify({v:1,type:'ready',launchUrl:'" + Package.Origin + "/',port:12345})+'\\n'+"
        + "JSON.stringify({v:1,type:'activity',sessionId:'" + SessionId + "',captureActive:true})+'\\n');");
      CheckExitRaces(root);
      CheckRestart(root, entry);
      CheckStalledCleanup(root, entry);
      Console.WriteLine("Desktop helper IPC, restart, and 12 real-process exit races passed.");
      return 0;
    }

    static void CheckPipeRoundTrip(string root) {
      using (var started = new ManualResetEvent(false)) using (var stopped = new ManualResetEvent(false)) using (var helper = new DesktopHelper()) {
        helper.ActivityChanged += (id, active) => {
          if (id != SessionId) return;
          if (active) started.Set();
          else stopped.Set();
        };
        Check(helper.Start(root).GetAwaiter().GetResult() == Package.Origin + "/", "Helper ready must use the fragmentless meeting URL.");
        Check(!helper.SecureCaptureReady, "A running helper does not imply secure capture is configured.");
        Check(helper.SetSecureCaptureConfig("BabaganCapture." + new string('a', 32), new string('B', 43))
          && helper.SecureCaptureReady, "Secure capture readiness is bound to the configured helper.");
        Check(helper.SetSecureCaptureConfig(null, null) && !helper.SecureCaptureReady, "Clearing the pipe removes secure capture readiness.");
        var grant = helper.GrantCapture(SessionId).GetAwaiter().GetResult();
        Check(grant != null && grant.Port == Port && grant.Token == new string('A', 43), "The helper did not return the matching grant.");
        Check(started.WaitOne(3000) && helper.CaptureActive, "The helper did not report the active capture session.");
        helper.RevokeCapture(SessionId);
        Check(stopped.WaitOne(3000) && !helper.CaptureActive, "The helper did not report the revoked capture session.");
        started.Reset();
        stopped.Reset();
        grant = helper.GrantCapture(SessionId, true).GetAwaiter().GetResult();
        Check(grant != null && started.WaitOne(3000) && helper.CaptureActiveFor(SessionId),
          "Only the personal-device grant should opt in to relay control.");
        Check(!helper.CaptureActiveFor(SessionId.ToUpperInvariant()), "Capture activity must match the exact session.");
        helper.RevokeCapture(SessionId);
        Check(stopped.WaitOne(3000) && !helper.CaptureActiveFor(SessionId), "Revocation clears activity for the private session.");
        Check(helper.Stop(), "The helper did not exit after stop and parent EOF.");
      }
    }

    static void CheckExitRaces(string root) {
      for (int i = 0; i < 12; i++) {
        using (var ended = new ManualResetEvent(false)) using (var helper = new DesktopHelper()) {
          helper.Failed += () => ended.Set();
          try {
            Check(helper.Start(root).GetAwaiter().GetResult() == Package.Origin + "/", "The exit fixture returned an invalid meeting URL.");
          } catch (IOException error) {
            // Only the process-exited callback is allowed to win readiness.
            if (error.Message != "本机采集组件提前退出。") throw;
          }
          Check(ended.WaitOne(3000), "The owned helper did not exit.");
          Thread.Sleep(60);
          Check(!helper.CaptureActive, "Late activity revived a dead helper.");
        }
      }
    }

    static void CheckRestart(string root, string entry) {
      using (var ended = new ManualResetEvent(false)) using (var helper = new DesktopHelper()) {
        helper.Failed += () => ended.Set();
        try { helper.Start(root).GetAwaiter().GetResult(); }
        catch (IOException) { /* The simulated crash can beat readiness. */ }
        Check(ended.WaitOne(3000) && !helper.Available, "The original helper must have exited.");
        File.WriteAllText(entry, PipeFixture.Replace("__SESSION_ID__", SessionId));
        string launch = null;
        try { launch = helper.Start(root).GetAwaiter().GetResult(); }
        catch (IOException error) { Console.Error.WriteLine(error.Message); }
        Check(launch == Package.Origin + "/" && helper.Available,
          "A replacement helper must deliver fresh readiness after the first process exited.");
        var grant = helper.GrantCapture(SessionId).GetAwaiter().GetResult();
        Check(grant != null && grant.Port == Port, "The replacement helper must take a fresh capture grant.");
      }
    }

    static void CheckStalledCleanup(string root, string entry) {
      using (var active = new ManualResetEvent(false)) using (var helper = new DesktopHelper()) {
        File.WriteAllText(entry, PipeFixture.Replace("__SESSION_ID__", SessionId)
          .Replace("send({ type: 'activity', sessionId, captureActive: false });", "// Ignore revocation in this fixture."));
        helper.ActivityChanged += (id, capturing) => { if (id == SessionId && capturing) active.Set(); };
        helper.Start(root).GetAwaiter().GetResult();
        Check(helper.GrantCapture(SessionId).GetAwaiter().GetResult() != null && active.WaitOne(3000),
          "The fixture must hold a capture before cleanup.");
        helper.RevokeCapture(SessionId);
        helper.Stop(eofOnly: true, expectedCapture: SessionId.ToUpperInvariant());
        Check(helper.CaptureActiveFor(SessionId), "A delayed cleanup must not restart a different capture.");
        helper.Stop(eofOnly: true, expectedCapture: SessionId);
        Check(!helper.Available && !helper.CaptureActive, "A stuck revoked capture must be retired.");
        File.WriteAllText(entry, PipeFixture.Replace("__SESSION_ID__", SessionId));
        helper.Start(root).GetAwaiter().GetResult();
        Check(helper.GrantCapture(SessionId).GetAwaiter().GetResult() != null, "New grants can proceed after stalled cleanup.");
      }
    }
  }
}
