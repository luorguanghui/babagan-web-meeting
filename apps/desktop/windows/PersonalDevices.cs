using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace Babagan {
  internal sealed class PersonalDesktopSession {
    enum State { Ordinary, Locked, Unlocking }
    volatile State state;

    internal bool Suspended { get { return state != State.Ordinary; } }

    internal bool RequiresSecureDesktop(Func<bool> isOrdinaryDesktop) {
      return Suspended || !isOrdinaryDesktop();
    }

    internal bool CanAccess(Func<bool> isOrdinaryDesktop, bool secureDesktopReady) {
      return state == State.Locked ? secureDesktopReady : state == State.Ordinary && isOrdinaryDesktop();
    }

    internal static bool CurrentSessionIsLocked() {
      const uint currentSession = UInt32.MaxValue;
      const int sessionInfoEx = 25, active = 0, locked = 0;
      IntPtr buffer;
      uint bytes;
      if (!WTSQuerySessionInformationW(IntPtr.Zero, currentSession, sessionInfoEx, out buffer, out bytes)) return false;
      try {
        // Windows x64 aligns the WTSINFOEXW Data union at byte 8. Read
        // level 1's SessionState and SessionFlags without copying user data.
        return buffer != IntPtr.Zero && bytes >= 20 && Marshal.ReadInt32(buffer, 0) == 1
          && Marshal.ReadInt32(buffer, 12) == active && Marshal.ReadInt32(buffer, 16) == locked;
      } finally { WTSFreeMemory(buffer); }
    }

    [DllImport("wtsapi32.dll", ExactSpelling = true)]
    static extern bool WTSQuerySessionInformationW(IntPtr server, uint session, int infoClass, out IntPtr buffer, out uint bytes);

    [DllImport("wtsapi32.dll")]
    static extern void WTSFreeMemory(IntPtr buffer);

    internal bool KeepCapture(SessionSwitchReason reason) {
      switch (reason) {
        case SessionSwitchReason.SessionLock: state = State.Locked; return true;
        case SessionSwitchReason.SessionUnlock: state = State.Unlocking; return true;
        default: state = State.Ordinary; return false;
      }
    }

    internal bool MonitorMatches(Func<bool> isOrdinaryDesktop, Func<bool> monitorMatches) {
      // Secure desktop transitions can report a temporary display topology.
      return Suspended || !isOrdinaryDesktop() || monitorMatches();
    }

    internal bool TryResume(Func<bool> isOrdinaryDesktop) {
      if (state != State.Unlocking || !isOrdinaryDesktop()) return false;
      state = State.Ordinary;
      return true;
    }
  }

  internal sealed class PersonalDeviceApprovals {
    readonly string root;

    internal PersonalDeviceApprovals(string root) { this.root = root; }

    string ApprovalPath(string accountId, string deviceId) {
      if (!DisplayPicker.ValidId(accountId) || !DisplayPicker.ValidId(deviceId)) throw new InvalidDataException();
      return Package.Child(root, "personal-devices/" + accountId + "/" + deviceId + ".json");
    }

    internal bool Contains(string accountId, string deviceId) {
      try {
        var file = new FileInfo(ApprovalPath(accountId, deviceId));
        if (!file.Exists || file.Length > 512) return false;
        var approval = Package.Json().Deserialize<Dictionary<string, object>>(File.ReadAllText(file.FullName));
        object version, account, device;
        return approval != null && approval.Count == 3 && approval.TryGetValue("v", out version) && version is int && (int)version == 1
          && approval.TryGetValue("accountId", out account) && account as string == accountId
          && approval.TryGetValue("deviceId", out device) && device as string == deviceId;
      } catch (IOException) { return false; }
      catch (UnauthorizedAccessException) { return false; }
      catch (InvalidDataException) { return false; }
      catch (ArgumentException) { return false; }
      catch (InvalidOperationException) { return false; }
    }

    internal void Approve(string accountId, string deviceId) {
      Package.AtomicJson(ApprovalPath(accountId, deviceId), new { v = 1, accountId, deviceId });
    }

    internal void Forget(string accountId, string deviceId) {
      try { File.Delete(ApprovalPath(accountId, deviceId)); }
      catch (DirectoryNotFoundException) { }
    }
  }

  internal enum PersonalHostCheck { Accepted, Denied, Retry }

  internal static class PersonalDeviceVerification {
    internal static bool ValidTicket(string ticket) {
      return ticket != null && Regex.IsMatch(ticket, @"\A[A-Za-z0-9_-]{43}\z");
    }

    internal static Task<PersonalHostCheck> VerifyHost(string accountId, string deviceId, string sessionId, string ticket,
        CancellationToken cancellation, HttpMessageHandler transport = null) {
      return CheckHost(accountId, deviceId, sessionId, ticket, renewal: false, cancellation: cancellation, transport: transport);
    }

    internal static Task<PersonalHostCheck> RenewHost(string accountId, string deviceId, string sessionId, string ticket,
        CancellationToken cancellation, HttpMessageHandler transport = null) {
      return CheckHost(accountId, deviceId, sessionId, ticket, renewal: true, cancellation: cancellation, transport: transport);
    }

    static async Task<PersonalHostCheck> CheckHost(string accountId, string deviceId, string sessionId, string ticket,
        bool renewal, CancellationToken cancellation, HttpMessageHandler transport) {
      if (cancellation.IsCancellationRequested || !DisplayPicker.ValidId(accountId) || !DisplayPicker.ValidId(deviceId)
          || !DisplayPicker.ValidId(sessionId) || !ValidTicket(ticket))
        return PersonalHostCheck.Denied;
      var endpoint = renewal ? "/api/v1/personal/renew-host" : "/api/v1/personal/verify-host";
      return await PostCheck(endpoint, new { accountId, deviceId, sessionId, ticket }, renewal, cancellation, transport).ConfigureAwait(false);
    }

    internal static async Task<bool> VerifyTransport(string sessionId, string deviceId, string punchId, string ticket,
        string role, CancellationToken cancellation, HttpMessageHandler transport = null) {
      if (!DisplayPicker.ValidId(sessionId) || !DisplayPicker.ValidId(deviceId) || !DisplayPicker.ValidId(punchId) ||
          !ValidTicket(ticket) || (role != "viewer" && role != "sharer")) return false;
      return await PostCheck("/api/v1/personal/verify-transport", new { sessionId, deviceId, punchId, ticket, role },
        false, cancellation, transport).ConfigureAwait(false) == PersonalHostCheck.Accepted;
    }

    static async Task<PersonalHostCheck> PostCheck(string endpoint, object body, bool renewal,
        CancellationToken cancellation, HttpMessageHandler transport) {
      var target = new Uri(Package.Origin + endpoint);
      try {
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation)) {
          timeout.CancelAfter(TimeSpan.FromSeconds(renewal ? 3 : 5));
          using (var route = transport == null ? await OpenAuthorizationRoute(target, timeout.Token).ConfigureAwait(false) : null)
          using (var client = new HttpClient(transport ?? new HttpClientHandler {
            AllowAutoRedirect = false, UseCookies = false, Proxy = route == null ? null : route.Proxy
          }) { Timeout = Timeout.InfiniteTimeSpan })
          using (var request = new HttpRequestMessage(HttpMethod.Post, target)) {
            timeout.Token.ThrowIfCancellationRequested();
            request.Headers.Add("Origin", Package.Origin);
            request.Content = new StringContent(Package.Json().Serialize(body), Encoding.UTF8, "application/json");
            using (var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false)) {
              if (cancellation.IsCancellationRequested) return PersonalHostCheck.Denied;
              if (response.StatusCode == HttpStatusCode.NoContent)
                return timeout.IsCancellationRequested ? PersonalHostCheck.Retry : PersonalHostCheck.Accepted;
              int status = (int)response.StatusCode;
              return status == 408 || status == 429 || status >= 500 ? PersonalHostCheck.Retry : PersonalHostCheck.Denied;
            }
          }
        }
      } catch (HttpRequestException) { return cancellation.IsCancellationRequested ? PersonalHostCheck.Denied : PersonalHostCheck.Retry; }
      catch (OperationCanceledException) { return cancellation.IsCancellationRequested ? PersonalHostCheck.Denied : PersonalHostCheck.Retry; }
    }

    static async Task<PhysicalUpdateConnection> OpenAuthorizationRoute(Uri target, CancellationToken cancellation) {
      ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
      try {
        // Pick the route before sending the one-use proof, within the same request budget.
        return await PhysicalUpdateConnection.Open(target, cancellation, TimeSpan.FromSeconds(1)).ConfigureAwait(false);
      } catch (PhysicalUpdateUnavailable) { return null; }
    }
  }

  // The window's UI thread owns all entries, including verify completions.
  internal sealed class PersonalTransportGate {
    sealed class Grant {
      internal string Session, Device, Role, Ticket;
      internal bool Started;
      internal readonly CancellationTokenSource Cancellation = new CancellationTokenSource();
    }
    readonly Dictionary<string, Grant> grants = new Dictionary<string, Grant>();
    readonly Action<Dictionary<string, object>> send;
    readonly Func<string, string, string, bool> allowed;
    readonly Func<string, string, string, string, string, CancellationToken, Task<bool>> verify;

    internal PersonalTransportGate(Action<Dictionary<string, object>> send, Func<string, string, string, bool> allowed,
        Func<string, string, string, string, string, CancellationToken, Task<bool>> verify) {
      this.send = send; this.allowed = allowed; this.verify = verify;
    }
    internal bool InUse { get { return grants.Count != 0; } }
    static string Text(Dictionary<string,object> values, string name) {
      object value;
      return values.TryGetValue(name, out value) ? value as string : null;
    }
    internal async Task Command(Dictionary<string, object> values) {
      object raw;
      if (values == null || values.Count != 4 || !values.TryGetValue("command", out raw)) throw new InvalidDataException();
      var cmd = raw as Dictionary<string,object>;
      if (cmd == null || Encoding.UTF8.GetByteCount(Package.Json().Serialize(cmd)) > 16384) throw new InvalidDataException();
      var id = Text(cmd,"id"); var op = Text(cmd,"op");
      var session = Text(values,"sessionId"); var device = Text(values,"deviceId"); var ticket = Text(values,"ticket");
      if (!DisplayPicker.ValidId(id) || !DisplayPicker.ValidId(session) || !DisplayPicker.ValidId(device) ||
          !PersonalDeviceVerification.ValidTicket(ticket)) throw new InvalidDataException();
      Grant grant;
      if (op != "start") {
        if (op != "stop" && op != "peer") throw new InvalidDataException();
        if (!grants.TryGetValue(id, out grant)) {
          if (op == "stop") return;
          throw new InvalidOperationException();
        }
        if (grant.Session != session || grant.Device != device || grant.Ticket != ticket) throw new InvalidOperationException();
        if (op == "stop") { Stop(id); return; }
        if (!grant.Started || !allowed(session, device, grant.Role)) throw new InvalidOperationException();
        send(cmd); return;
      }
      var role = Text(cmd,"role");
      if ((role != "viewer" && role != "sharer") || !allowed(session, device, role) || grants.Count >= 12 || grants.ContainsKey(id))
        throw new InvalidOperationException();
      grant = new Grant { Session=session, Device=device, Ticket=ticket, Role=role };
      grants.Add(id, grant);
      try {
        bool verified = await verify(session, device, id, ticket, role, grant.Cancellation.Token);
        Grant current;
        if (!verified || !grants.TryGetValue(id, out current) || current != grant || !allowed(session, device, role))
          throw new InvalidOperationException();
        send(cmd);
        grant.Started = true;
      } finally {
        Grant current;
        if (!grant.Started && grants.TryGetValue(id, out current) && current == grant) grants.Remove(id);
        grant.Cancellation.Dispose();
      }
    }
    internal void Forget(string id) {
      Grant grant;
      if (!grants.TryGetValue(id, out grant)) return;
      grants.Remove(id);
      if (!grant.Started) grant.Cancellation.Cancel();
    }
    void Stop(string id) {
      Grant grant = grants[id];
      Forget(id);
      if (grant.Started) {
        try { send(new Dictionary<string,object> { {"op","stop"}, {"id",id} }); }
        catch (IOException) { /* Queue failure already reset the worker. */ }
        catch (InvalidOperationException) { /* The worker has exited. */ }
      }
    }
    internal void StopSession(string session) {
      foreach (var id in new List<string>(grants.Keys)) {
        Grant grant;
        if (grants.TryGetValue(id,out grant) && grant.Session == session) Stop(id);
      }
    }
    internal void Reset() { foreach (var id in new List<string>(grants.Keys)) Forget(id); }
  }

  // The window owns the lease. Dispatch workers may read Active before submitting input.
  internal sealed class PersonalHostLease : IDisposable {
    const long LifetimeMs = 7000, RenewalIntervalMs = 3000, RetryIntervalMs = 500;
    readonly Func<long> clock;
    readonly Func<bool, string, CancellationToken, Task<PersonalHostCheck>> verify;
    readonly CancellationTokenSource cancellation = new CancellationTokenSource();
    string ticket;
    long deadline;
    long nextRenewal;
    bool checking;

    internal PersonalHostLease(Func<long> clock, string ticket, Func<bool, string, CancellationToken, Task<PersonalHostCheck>> verify) {
      this.clock = clock;
      this.ticket = ticket;
      this.verify = verify;
    }

    internal bool Active {
      get { return clock() < Interlocked.Read(ref deadline) && Volatile.Read(ref ticket) != null; }
    }

    internal Task<bool> Verify() {
      return ticket != null && !checking && deadline == 0 ? Check(false) : Task.FromResult(false);
    }

    internal Task<bool> RenewIfDue() {
      if (ticket == null) return Task.FromResult(false);
      if (deadline == 0) return Task.FromResult(true);
      var now = clock();
      if (now >= deadline) {
        Dispose();
        return Task.FromResult(false);
      }
      return !checking && now >= nextRenewal ? Check(true) : Task.FromResult(true);
    }

    async Task<bool> Check(bool renew) {
      checking = true;
      var started = clock();
      var keepLease = false;
      try {
        var result = await verify(renew, ticket, cancellation.Token);
        var now = clock();
        if (ticket == null || now >= started + LifetimeMs || renew && !Active) return false;
        if (renew && result == PersonalHostCheck.Retry) {
          nextRenewal = now + RetryIntervalMs;
          keepLease = true;
          return true;
        }
        if (result != PersonalHostCheck.Accepted) return false;
        // Time spent in transit cannot extend the time authorized by a server check.
        Interlocked.Exchange(ref deadline, started + LifetimeMs);
        nextRenewal = started + RenewalIntervalMs;
        keepLease = true;
        return true;
      } finally {
        if (!keepLease) Dispose();
        checking = false;
        if (ticket == null) cancellation.Dispose();
      }
    }

    public void Dispose() {
      if (Interlocked.Exchange(ref ticket, null) == null) return;
      cancellation.Cancel();
      if (!checking) cancellation.Dispose();
    }
  }
}
