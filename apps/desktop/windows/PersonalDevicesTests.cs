using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace Babagan {
  internal static class PersonalDevicesTests {
    const string Account = "68fd0679-a65f-43bc-a1c3-17ef26cf1e87";
    const string Device = "7e2ce90e-73bb-4b20-87fe-e4b7566d50dc";
    const string Session = "3f54c949-2283-4948-a2ec-ae01ce48d092";
    static readonly string Ticket = new string('a', 43);
    static int assertions;

    static void Check(bool condition, string message) {
      if (!condition) {
        Console.Error.WriteLine(message);
        throw new Exception(message);
      }
      assertions++;
    }

    static int Main(string[] args) {
      var root = Path.Combine(Path.GetFullPath(args[0]), Guid.NewGuid().ToString("N"));
      var devices = new PersonalDeviceApprovals(root);
      Check(!devices.Contains(Account, Device), "New account/device pairs require approval.");
      devices.Approve(Account, Device);
      Check(new PersonalDeviceApprovals(root).Contains(Account, Device), "Approval persists across a client restart.");
      Check(!devices.Contains(Device, Account) && !devices.Contains(Account.ToUpperInvariant(), Device),
        "Approval is tied to the exact account and device.");
      devices.Approve(Account, Session);
      devices.Forget(Account, Device);
      Check(!devices.Contains(Account, Device) && devices.Contains(Account, Session), "Forgetting revokes only that pair.");
      devices.Forget(Account, Device);

      var verification = new VerifyHostHandler(HttpStatusCode.NoContent);
      Check(Verify(verification), "Only explicit server verification authorizes capture.");
      Check(verification.Calls == 1, "The one-use ticket is sent once.");
      Check(!Verify(new VerifyHostHandler(HttpStatusCode.OK)) && !Verify(new VerifyHostHandler(HttpStatusCode.Redirect))
        && !Verify(new VerifyHostHandler(HttpStatusCode.Forbidden)), "Success pages, redirects, and refused tickets cannot grant capture.");
      using (var cancelled = new CancellationTokenSource()) {
        cancelled.Cancel();
        Check(!Verify(new VerifyHostHandler(HttpStatusCode.NoContent), cancelled.Token), "An abandoned capture is never authorized.");
      }
      var malformed = new VerifyHostHandler(HttpStatusCode.NoContent);
      Check(!Verify(malformed, ticket: Ticket + "\n") && !Verify(malformed, deviceId: Device.ToUpperInvariant()) && malformed.Calls == 0,
        "Invalid ticket and UUID syntax is rejected before making a request.");
      CheckRenewals();
      CheckDesktopTransitions();
      CheckConfiguredProxy();
      CheckPersonalTransport().GetAwaiter().GetResult();
      Console.WriteLine("Personal device enrollment, verification, transport and renewal passed (" + assertions + " assertions).");
      return 0;
    }

    static void CheckDesktopTransitions() {
      var desktop = new PersonalDesktopSession();
      bool ordinary = true, sameMonitor = true;
      Func<bool> isOrdinary = () => ordinary;
      Func<bool> monitorMatches = () => sameMonitor;
      Check(!desktop.Suspended && desktop.MonitorMatches(isOrdinary, monitorMatches), "The ordinary desktop validates the approved monitor.");
      Check(desktop.CanAccess(isOrdinary, false) && !desktop.RequiresSecureDesktop(isOrdinary),
        "The ordinary desktop is available with ordinary capture and input.");
      Check(desktop.KeepCapture(SessionSwitchReason.SessionLock) && desktop.Suspended, "Locking Windows preserves capture.");
      Check(desktop.RequiresSecureDesktop(isOrdinary) && !desktop.CanAccess(isOrdinary, false)
        && desktop.CanAccess(isOrdinary, true), "A locked session requires both secure capture and input.");
      Check(!new PersonalDesktopSession().CanAccess(() => false, false)
        && !new PersonalDesktopSession().CanAccess(() => false, true),
        "A non-Default desktop without a Windows lock does not allow a new personal session.");
      sameMonitor = false;
      Check(desktop.MonitorMatches(isOrdinary, monitorMatches), "A transient monitor mismatch while locked does not end capture.");
      Check(!desktop.TryResume(isOrdinary) && desktop.Suspended, "An ordinary desktop probe cannot replace Windows unlock.");
      ordinary = false;
      Check(desktop.KeepCapture(SessionSwitchReason.SessionUnlock) && desktop.Suspended && !desktop.TryResume(isOrdinary),
        "An early unlock notification waits for the ordinary desktop to return.");
      Check(desktop.MonitorMatches(isOrdinary, monitorMatches), "An unavailable desktop defers monitor validation.");
      Check(!desktop.CanAccess(isOrdinary, true), "An already unlocked session waits for the ordinary desktop before admitting a new peer.");
      ordinary = true;
      Check(desktop.TryResume(isOrdinary) && !desktop.Suspended && !desktop.MonitorMatches(isOrdinary, monitorMatches),
        "Returning to Windows revalidates the approved monitor.");
      Check(!desktop.TryResume(isOrdinary), "A desktop return is announced only once.");
      Check(!desktop.KeepCapture(SessionSwitchReason.SessionLogoff) && !desktop.KeepCapture(SessionSwitchReason.ConsoleDisconnect)
        && !desktop.KeepCapture(SessionSwitchReason.RemoteDisconnect), "Logging off or leaving the session still ends capture.");
    }

    static bool Verify(VerifyHostHandler handler, CancellationToken cancellation = default(CancellationToken),
        string ticket = null, string deviceId = Device) {
      return PersonalDeviceVerification.VerifyHost(Account, deviceId, Session, ticket ?? Ticket, cancellation, handler)
        .GetAwaiter().GetResult() == PersonalHostCheck.Accepted;
    }

    static Dictionary<string,object> TransportCommand(string op, string session = Session, string device = Device,
        string role = "viewer", string ticket = null) {
      var command = new Dictionary<string,object> { {"op",op}, {"id",Account} };
      if (op=="start") command.Add("role",role);
      return new Dictionary<string,object> { {"sessionId",session}, {"deviceId",device}, {"ticket",ticket ?? Ticket}, {"command",command} };
    }
    static async Task Refused(Task task) {
      try { await task; } catch (InvalidOperationException) { assertions++; return; }
      throw new Exception("Unauthorized personal transport operation accepted");
    }
    static async Task CheckPersonalTransport() {
      var verify = new TaskCompletionSource<bool>();
      var sent = new List<string>();
      bool canShare=false;
      var gate = new PersonalTransportGate(cmd=>sent.Add((string)cmd["op"]), (s,d,r)=>r=="viewer" || canShare,
        (s,d,id,t,r,token)=>verify.Task);
      var pending=gate.Command(TransportCommand("start"));
      await Refused(gate.Command(TransportCommand("peer")));
      await gate.Command(TransportCommand("stop")); verify.SetResult(true); await Refused(pending);
      Check(!gate.InUse && sent.Count==0,"Stopping a pending check must invalidate its late 204.");
      await Refused(gate.Command(TransportCommand("start",role:"sharer")));
      await gate.Command(TransportCommand("start"));
      await Refused(gate.Command(TransportCommand("peer",device:Account)));
      await Refused(gate.Command(TransportCommand("stop",session:Account)));
      await gate.Command(TransportCommand("peer")); gate.StopSession(Session);
      Check(String.Join(",",sent)=="start,peer,stop" && !gate.InUse,"Only the bound viewer may operate or stop this ID.");
      verify=new TaskCompletionSource<bool>(); canShare=true; pending=gate.Command(TransportCommand("start",role:"sharer"));
      canShare=false;verify.SetResult(true);await Refused(pending);
      verify=new TaskCompletionSource<bool>();pending=gate.Command(TransportCommand("start"));gate.Reset();verify.SetResult(true);await Refused(pending);
      Check(sent.Count==3 && !gate.InUse,"Capture loss and document reset must defeat stale tickets.");
      foreach (var status in new[]{HttpStatusCode.NoContent,HttpStatusCode.OK,HttpStatusCode.Redirect,HttpStatusCode.Forbidden}) {
        var result=await PersonalDeviceVerification.VerifyTransport(Session,Device,Account,Ticket,"viewer",CancellationToken.None,
          new TransportHandler(status));
        Check(result==(status==HttpStatusCode.NoContent),"Only a fixed-endpoint 204 may enable personal UDP.");
      }
    }
    sealed class TransportHandler : HttpMessageHandler {
      readonly HttpStatusCode status;
      internal TransportHandler(HttpStatusCode status) { this.status=status; }
      protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken token) {
        Check(req.Method==HttpMethod.Post && req.RequestUri.AbsoluteUri==Package.Origin+"/api/v1/personal/verify-transport",
          "Personal transport must use the fixed trusted verification endpoint.");
        var body=Package.Json().Deserialize<Dictionary<string,string>>(await req.Content.ReadAsStringAsync());
        Check(body.Count==5 && body["punchId"]==Account && body["sessionId"]==Session && body["deviceId"]==Device &&
          body["ticket"]==Ticket && body["role"]=="viewer","The server must receive exactly the assigned transport scope.");
        return new HttpResponseMessage(status);
      }
    }

    static void CheckConfiguredProxy() {
      var savedProxy = WebRequest.DefaultWebProxy;
      var listener = new TcpListener(IPAddress.Loopback, 0);
      try {
        listener.Start();
        WebRequest.DefaultWebProxy = new WebProxy("http://" + listener.LocalEndpoint);
        var incoming = listener.AcceptTcpClientAsync();
        var renewal = PersonalDeviceVerification.RenewHost(Account, Device, Session, Ticket, CancellationToken.None);
        Check(Task.WhenAny(incoming, renewal).GetAwaiter().GetResult() == incoming,
          "A configured proxy is used when a direct authorization route is unavailable.");
        using (var socket = incoming.GetAwaiter().GetResult())
        using (var network = socket.GetStream())
        using (var reader = new StreamReader(network, Encoding.ASCII)) {
          network.ReadTimeout = 2000;
          Check(reader.ReadLine() == "CONNECT " + new Uri(Package.Origin).Host + ":443 HTTP/1.1",
            "The configured proxy sees only a CONNECT to the trusted HTTPS origin before TLS.");
          var response = Encoding.ASCII.GetBytes("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
          network.Write(response, 0, response.Length);
        }
        Check(renewal.GetAwaiter().GetResult() == PersonalHostCheck.Retry, "A failed proxy does not renew the lease.");
      } finally {
        WebRequest.DefaultWebProxy = savedProxy;
        listener.Stop();
      }
    }

    static void CheckRenewals() {
      long now = 0;
      int requests = 0;
      var status = HttpStatusCode.NoContent;
      using (var lease = new PersonalHostLease(() => now, Ticket, (renewal, proof, cancellation) => {
        requests++;
        return renewal
          ? PersonalDeviceVerification.RenewHost(Account, Device, Session, proof, cancellation, new VerifyHostHandler(status, renewal: true))
          : PersonalDeviceVerification.VerifyHost(Account, Device, Session, proof, cancellation, new VerifyHostHandler(status));
      })) {
        Check(!lease.Active && lease.RenewIfDue().GetAwaiter().GetResult() && requests == 0,
          "An unverified session does not renew or authorize input.");
        Check(lease.Verify().GetAwaiter().GetResult() && lease.Active, "A verified session starts with a bounded lease.");
        now = 2999;
        Check(lease.RenewIfDue().GetAwaiter().GetResult() && requests == 1, "The lease waits until renewal is due.");
        now = 3000;
        Check(lease.RenewIfDue().GetAwaiter().GetResult() && requests == 2, "Renewal uses the same proof at the fixed endpoint.");
        now = 6500;
        status = HttpStatusCode.Forbidden;
        Check(!lease.RenewIfDue().GetAwaiter().GetResult() && !lease.Active,
          "Explicit server revocation immediately ends the locally authorized session.");
        status = HttpStatusCode.NoContent;
        Check(!lease.RenewIfDue().GetAwaiter().GetResult() && requests == 3, "Revocation discards the proof and never retries.");
      }

      now = 0;
      requests = 0;
      var delayed = new TaskCompletionSource<PersonalHostCheck>();
      CancellationToken holding = CancellationToken.None;
      using (var lease = new PersonalHostLease(() => now, Ticket, (renewal, _, cancellation) => {
        requests++;
        if (!renewal) return Task.FromResult(PersonalHostCheck.Accepted);
        holding = cancellation;
        return delayed.Task;
      })) {
        Check(lease.Verify().GetAwaiter().GetResult(), "The original ticket authorized the test session.");
        now = 3000;
        var pending = lease.RenewIfDue();
        Check(!pending.IsCompleted && lease.RenewIfDue().GetAwaiter().GetResult() && requests == 2,
          "A stalled server reply cannot start overlapping renewals.");
        now = 6999;
        Check(lease.Active, "The current lease survives a pending check until its deadline.");
        now = 7000;
        Check(!lease.Active && !lease.RenewIfDue().GetAwaiter().GetResult() && holding.IsCancellationRequested,
          "The monotonic deadline fences off a half-open connection and cancels renewal.");
        delayed.SetResult(PersonalHostCheck.Accepted);
        Check(!pending.GetAwaiter().GetResult() && !lease.Active, "A late reply cannot resurrect a stopped session.");
      }

      now = 0;
      delayed = new TaskCompletionSource<PersonalHostCheck>();
      using (var lease = new PersonalHostLease(() => now, Ticket,
          (renewal, _, __) => renewal ? delayed.Task : Task.FromResult(PersonalHostCheck.Accepted))) {
        Check(lease.Verify().GetAwaiter().GetResult(), "Initial verifier response succeeds.");
        now = 3000;
        var pending = lease.RenewIfDue();
        now = 5900;
        delayed.SetResult(PersonalHostCheck.Accepted);
        Check(pending.GetAwaiter().GetResult(), "A successful renewal arriving before expiration is accepted.");
        now = 9999;
        Check(lease.Active, "Renewal advances the expiry.");
        now = 10000;
        Check(!lease.Active, "Network delivery delay cannot extend the hard deadline.");
      }

      now = 0;
      var transportFailure = true;
      using (var lease = new PersonalHostLease(() => now, Ticket, (renewal, proof, cancellation) => renewal
          ? PersonalDeviceVerification.RenewHost(Account, Device, Session, proof, cancellation,
            transportFailure ? (HttpMessageHandler)new UnreachableHostHandler() : new VerifyHostHandler(HttpStatusCode.NoContent, renewal: true))
          : Task.FromResult(PersonalHostCheck.Accepted))) {
        Check(lease.Verify().GetAwaiter().GetResult(), "A network-loss test starts with a valid lease.");
        now = 3000;
        Check(lease.RenewIfDue().GetAwaiter().GetResult() && lease.Active,
          "A transient HTTPS failure leaves the existing lease valid.");
        transportFailure = false;
        now = 3500;
        Check(lease.RenewIfDue().GetAwaiter().GetResult() && lease.Active,
          "A retry before expiry renews the existing session.");
        now = 7000;
        Check(lease.Active, "Successful recovery advances the original deadline.");
      }

      now = 0;
      using (var lease = new PersonalHostLease(() => now, Ticket, (renewal, proof, cancellation) => renewal
          ? PersonalDeviceVerification.RenewHost(Account, Device, Session, proof, cancellation, new UnreachableHostHandler())
          : Task.FromResult(PersonalHostCheck.Accepted))) {
        Check(lease.Verify().GetAwaiter().GetResult(), "Persistent network-loss test starts with a valid lease.");
        now = 3000;
        Check(lease.RenewIfDue().GetAwaiter().GetResult(), "A failed retry cannot advance the existing lease.");
        now = 7000;
        Check(!lease.RenewIfDue().GetAwaiter().GetResult() && !lease.Active,
          "The same hard deadline still revokes access after persistent network failure.");
      }
    }

    sealed class UnreachableHostHandler : HttpMessageHandler {
      protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation) {
        throw new HttpRequestException("Test network failure.");
      }
    }

    sealed class VerifyHostHandler : HttpMessageHandler {
      readonly HttpStatusCode status;
      readonly string endpoint;
      internal int Calls;
      internal VerifyHostHandler(HttpStatusCode status, bool renewal = false) {
        this.status = status;
        endpoint = renewal ? "renew-host" : "verify-host";
      }

      protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation) {
        cancellation.ThrowIfCancellationRequested();
        Calls++;
        Check(request.Method == HttpMethod.Post && request.RequestUri.AbsoluteUri == Package.Origin + "/api/v1/personal/" + endpoint,
          "The ticket goes only to the fixed HTTPS verification endpoint.");
        Check(String.Join("", request.Headers.GetValues("Origin")) == Package.Origin && request.Headers.Authorization == null
          && !request.Headers.Contains("Cookie") && request.Content.Headers.ContentType.MediaType == "application/json",
          "Verification sends a fixed origin and needs no browser cookies or authorization headers.");
        var body = Package.Json().Deserialize<Dictionary<string, string>>(await request.Content.ReadAsStringAsync());
        Check(body.Count == 4 && body["accountId"] == Account && body["deviceId"] == Device && body["sessionId"] == Session
          && body["ticket"] == Ticket, "Verification is bound to the exact capture and locally approved pair.");
        return new HttpResponseMessage(status);
      }
    }
  }
}
