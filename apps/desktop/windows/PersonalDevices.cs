using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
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
            request.Content = new StringContent(Package.Json().Serialize(new { accountId, deviceId, sessionId, ticket }), Encoding.UTF8, "application/json");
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
