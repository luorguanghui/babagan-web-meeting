using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace Babagan {
  internal static class UpdaterTests {
    sealed class CancelOnWrite : MemoryStream {
      readonly CancellationTokenSource cancellation;
      internal CancelOnWrite(CancellationTokenSource source) { cancellation = source; }
      public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken token) {
        Write(buffer, offset, count); cancellation.Cancel(); return Task.FromResult(0);
      }
    }
    static int count;
    static void Check(bool valid, string name) { if (!valid) { Console.Error.WriteLine(name); throw new Exception(name); } count++; }
    static void Reject(Action action, string name) { bool rejected = false; try { action(); } catch (Exception) { rejected = true; } Check(rejected, name); }
    static string Envelope(ClientRelease release, RSACryptoServiceProvider rsa, string keyId) {
      var bytes = Encoding.UTF8.GetBytes(Package.Json().Serialize(release));
      return Package.Json().Serialize(new UpdateEnvelope { schema = 1, keyId = keyId, payloadBase64 = Convert.ToBase64String(bytes), signatureBase64 = Convert.ToBase64String(rsa.SignData(bytes, CryptoConfig.MapNameToOID("SHA256"))) });
    }
    [STAThread] static int Main(string[] args) {
      if (args.Length == 2 && args[0] == "--health-file") return FixtureHealth(args[1]);
      if (args.Length == 2 && args[0] == "--restart-fixture") return FixtureRestart(args[1]);
      var root = Path.GetFullPath(args[0]); Directory.CreateDirectory(root);
      const string connect = "CONNECT meet.babagan.cloud:443 HTTP/1.1\r\n";
      const string credentials = "Basic dGVzdDpzZWNyZXQ=";
      Check(PhysicalUpdateConnection.Authorize(connect + "\r\n", credentials) == 407, "Update relay accepted a connection without authorization");
      Check(PhysicalUpdateConnection.Authorize(connect + "Proxy-Authorization: " + credentials + "\r\n\r\n", credentials) == 200, "Authorized update tunnel was rejected");
      Check(PhysicalUpdateConnection.Authorize(connect + "Proxy-Authorization: Basic other\r\n\r\n", credentials) == 407, "Update relay accepted incorrect credentials");
      Check(PhysicalUpdateConnection.Authorize(connect.Replace(":443", ":444") + "Proxy-Authorization: " + credentials + "\r\n\r\n", credentials) == 403, "Update relay accepted a different port");
      Check(PhysicalUpdateConnection.Authorize(connect.Replace("meet.babagan.cloud", "example.com") + "Proxy-Authorization: " + credentials + "\r\n\r\n", credentials) == 403, "Update relay accepted a different host");
      Check(PhysicalUpdateConnection.Authorize(connect + "Proxy-Authorization: " + credentials + "\r\nProxy-Authorization: Basic other\r\n\r\n", credentials) == 403, "Update relay accepted an ambiguous authorization header");
      foreach (var address in new[] { "127.0.0.1", "198.18.0.146", "198.19.255.254", "fdfe:dcba:9876::1", "fe80::1", "::1", "64:ff9b::c612:92" })
        Check(!PhysicalUpdateConnection.IsUpdateAddress(IPAddress.Parse(address)), "Invalid physical update destination accepted: " + address);
      foreach (var address in new[] { "47.110.43.33", "2001:4860::1", "64:ff9b::2f6e:2b21" })
        Check(PhysicalUpdateConnection.IsUpdateAddress(IPAddress.Parse(address)), "Unicast update destination incorrectly rejected: " + address);
      CheckPppoeRouting();
      var launcher = Path.GetFullPath(Environment.GetCommandLineArgs()[0]);
      ShellIdentity.WriteShortcut(launcher, root);
      var shortcut = Path.Combine(root, ShellIdentity.ShortcutName);
      Check(ShellIdentity.ReadShortcutAppId(shortcut) == ShellIdentity.AppId, "Shortcut does not use the same shell identity as the client");
      Check(!ShellIdentity.StampShortcut(shortcut, Path.Combine(root, "unrelated.exe")), "A shortcut to a different program was treated as a Babagan shortcut");
      var reports = new List<DownloadProgress>();
      var progress = new DownloadProgressReporter(100, reports.Add, CancellationToken.None);
      progress.Report(0, "downloading", 0); progress.Report(10, "downloading", 100); progress.Report(25, "downloading", 200);
      Check(reports.Count == 2 && reports[1].downloadedBytes == 25 && reports[1].totalBytes == 100, "Real byte progress missing or not throttled");
      progress.Report(100, "verifying", 210);
      Check(reports.Count == 3 && reports[2].phase == "verifying", "Verification was hidden by download throttle");
      Reject(() => progress.Report(101, "downloading", 400), "Oversized progress accepted");
      Reject(() => new DownloadProgressReporter(long.MaxValue, reports.Add, CancellationToken.None), "Unsafe byte total accepted");
      using (var cancelled = new CancellationTokenSource()) {
        var stale = new DownloadProgressReporter(100, reports.Add, cancelled.Token); int before = reports.Count;
        cancelled.Cancel(); Reject(() => stale.Report(50, "downloading", 500), "Cancelled download emitted progress");
        Check(reports.Count == before, "Late progress escaped cancellation");
      }
      using (var input = new MemoryStream(new byte[123])) using (var output = new MemoryStream()) {
        var transfer = new List<DownloadProgress>();
        Downloads.Copy(input, output, 123, CancellationToken.None, transfer.Add).GetAwaiter().GetResult();
        Check(output.Length == 123 && transfer[transfer.Count - 1].downloadedBytes == 123 && transfer[transfer.Count - 1].phase == "verifying", "Downloaded byte count was not reported before verification");
      }
      using (var input = new MemoryStream(new byte[124])) using (var output = new MemoryStream())
        Reject(() => Downloads.Copy(input, output, 123, CancellationToken.None, reports.Add).GetAwaiter().GetResult(), "Copy exceeded signed byte total");
      using (var input = new MemoryStream(new byte[122])) using (var output = new MemoryStream())
        Reject(() => Downloads.Copy(input, output, 123, CancellationToken.None, reports.Add).GetAwaiter().GetResult(), "Copy accepted truncated artifact");
      using (var cancelled = new CancellationTokenSource()) using (var input = new MemoryStream(new byte[123])) using (var output = new CancelOnWrite(cancelled)) {
        var transfer = new List<DownloadProgress>();
        Reject(() => Downloads.Copy(input, output, 123, cancelled.Token, transfer.Add).GetAwaiter().GetResult(), "Cancellation during final write returned a complete download");
        Check(transfer.Count == 1 && transfer[0].downloadedBytes == 0, "Cancellation during final write emitted late verification");
      }
      using (var rsa = new RSACryptoServiceProvider(2048)) {
        rsa.PersistKeyInCsp = false; var publicKey = rsa.ExportParameters(false);
        var key = new UpdateKey { schema = 1, keyId = "test", algorithm = "RS256", modulusBase64 = Convert.ToBase64String(publicKey.Modulus), exponentBase64 = Convert.ToBase64String(publicKey.Exponent) };
        var release = new ClientRelease { schema = 1, product = "babagan-client", platform = "windows", channel = "stable", sequence = 2, version = "0.2.0", releasedAt = "2026-11-07T00:00:00Z", minHostProtocol = 1,
          artifact = new UpdateArtifact { url = Package.Origin + "/downloads/clients/windows/0.2.0/client.zip", sha256 = new string('a', 64), bytes = 500 } };
        var signed = Envelope(release, rsa, key.keyId); Check(ReleaseVerifier.Verify(signed, key).version == "0.2.0", "Valid signed update");
        var envelope = Package.Json().Deserialize<UpdateEnvelope>(signed); var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(envelope.payloadBase64));
        envelope.payloadBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(decoded.Replace("0.2.0", "0.3.0")));
        Reject(() => ReleaseVerifier.Verify(Package.Json().Serialize(envelope), key), "Tampered manifest accepted");
        envelope = Package.Json().Deserialize<UpdateEnvelope>(signed); envelope.keyId = "unknown"; Reject(() => ReleaseVerifier.Verify(Package.Json().Serialize(envelope), key), "Unknown signing key accepted");
        release.artifact.url = "https://example.com/client.zip"; Reject(() => ReleaseVerifier.Verify(Envelope(release, rsa, key.keyId), key), "Foreign artifact accepted");
        release.artifact.url = Package.Origin + "/downloads/clients/windows/0.2.0/client.zip"; release.minHostProtocol = 2; Reject(() => ReleaseVerifier.Verify(Envelope(release, rsa, key.keyId), key), "Future protocol accepted");
        release.minHostProtocol = 1; release.sequence = 0; Reject(() => ReleaseVerifier.Verify(Envelope(release, rsa, key.keyId), key), "Invalid sequence accepted");
      }
      Check(!Package.TrustedUrl("https://meet.babagan.cloud.evil.test/"), "Host suffix accepted");
      Check(!Package.TrustedUrl("https://user@meet.babagan.cloud/"), "Credentials accepted");
      Check(!Package.TrustedUrl("https://meet.babagan.cloud:8443/"), "Alternative port accepted");
      Check(!Package.TrustedUrl("http://meet.babagan.cloud/"), "Plain HTTP accepted");
      var startFragment = "#nativeCapture=1.12345." + new string('a', 43);
      var start = new Uri(Package.ClientStartUrl(Package.Origin + "/"));
      Check(start.AbsolutePath == "/client" && start.Query == "?clientVersion=" + Package.Version, "Client opened marketing page or stale document URL");
      Check(String.IsNullOrEmpty(start.Fragment), "Client startup exposed a native capture capability");
      Reject(() => Package.ClientStartUrl("https://example.com/" + startFragment), "Untrusted client startup origin accepted");
      Reject(() => Package.ClientStartUrl(Package.Origin + "/" + startFragment), "Unexpected launch-wide capability accepted");
      Check(!Package.SupportedWebView("119.0.0.0"), "Old runtime accepted");
      Check(Package.SupportedWebView("156.0.4314.58"), "Validated runtime refused");
      Check(!Package.SupportedWebView("not-a-version"), "Invalid runtime accepted");
      Reject(() => Package.Child(root, "../outside"), "Zip traversal accepted");
      Reject(() => Package.Child(root, "file:stream"), "Alternate stream accepted");
      var receiptRoot = Package.Child(root, "receipt-check"); Directory.CreateDirectory(receiptRoot);
      Package.AtomicJson(Path.Combine(receiptRoot, "release.json"), new InstalledReceipt { version = "0.1.1", sequence = 2 });
      ClientUpdater.ValidateReceipt(receiptRoot, "0.1.1", 2); count++;
      Reject(() => ClientUpdater.ValidateReceipt(receiptRoot, "0.1.2", 2), "Old code receipt accepted as a new version");
      Reject(() => ClientUpdater.ValidateReceipt(receiptRoot, "0.1.1", 3), "Wrong release sequence accepted");
      ClientUpdater.ValidateSmokeReport("{\"ready\":true,\"captureStarted\":false,\"version\":\"0.1.1\"}", "0.1.1"); count++;
      Reject(() => ClientUpdater.ValidateSmokeReport("{\"ready\":true,\"captureStarted\":false,\"version\":\"0.1.0\"}", "0.1.1"), "Wrong executable version accepted");
      Reject(() => ClientUpdater.ValidateSmokeReport("{\"ready\":true,\"captureStarted\":false}", "0.1.1"), "Missing executable version accepted");
      Reject(() => ClientUpdater.ValidateSmokeReport("{\"ready\":false,\"captureStarted\":false,\"version\":\"0.1.1\",\"details\":{\"ready\":true}}", "0.1.1"), "Nested ready marker bypassed smoke check");
      Reject(() => ClientUpdater.ValidateSmokeReport("{\"ready\":true,\"captureStarted\":true,\"version\":\"0.1.1\"}", "0.1.1"), "Unexpected capture accepted in smoke check");
      var first = "versions/0.1.0-aaaaaaaa"; var second = "versions/0.2.0-bbbbbbbb";
      foreach (var path in new[] { first, second }) { Directory.CreateDirectory(Package.Child(root, path)); File.WriteAllText(Package.Child(root, path + "/Babagan.Client.exe"), "test"); }
      Package.AtomicJson(Package.Child(root, first + "/release.json"), new InstalledReceipt { version = "0.1.0", sequence = 1 });
      VersionStore.Activate(root, first, "0.1.0", 1, false, false);
      Reject(() => VersionStore.Activate(root, second, "0.2.0", 2, true, false), "Joined meeting allowed activation");
      Reject(() => VersionStore.Activate(root, second, "0.2.0", 2, false, true), "Active capture allowed activation");
      Check(VersionStore.Read(root).current == first, "Busy update changed pointer");
      VersionStore.Activate(root, second, "0.2.0", 2, false, false);
      Check(VersionStore.Read(root).previous == first, "Previous version not retained");
      var pending = VersionStore.Read(root);
      VersionStore.Healthy(root, pending);
      Check(!VersionStore.Rollback(root, new InstalledVersion { current = pending.current, previous = pending.previous, version = pending.version, sequence = pending.sequence, pendingHealth = true }), "Stale bootstrap rolled back a healthy version");
      // Separate fresh-failure scenario for the normal rollback assertions.
      pending.pendingHealth = true; Package.AtomicJson(Package.Child(root, "current.json"), pending);
      Reject(() => VersionStore.Activate(root, first, "0.1.0", 1, false, false), "Replay accepted");
      Check(VersionStore.Rollback(root, VersionStore.Read(root)), "Rollback failed");
      Check(VersionStore.Read(root).current == first && VersionStore.Read(root).sequence == 2, "Rollback lost monotonic sequence");
      Reject(() => VersionStore.Activate(root, second, "0.2.0", 2, false, false), "Failed release retried");
      Reject(() => VersionStore.Validate(root, new InstalledVersion { current = "versions/../other" }), "Malformed pointer accepted");
      CheckInstallationCleanup(root);
      CheckRestartDeferral(root);
      if (args.Length == 2) {
        try {
          CheckRestartProcess(root, args[1], false, "tray");
          CheckRestartProcess(root, args[1], true, "window");
          CheckRestartProcess(root, args[1], false, "busy");
        } catch (Exception error) {
          Console.Error.WriteLine(error.GetType().Name + ": " + error.Message);
          return 1;
        }
      }
      Console.WriteLine("PASS: " + count + " update signature, origin, path, activity, replay and rollback checks"); return 0;
    }

    static void CheckPppoeRouting() {
      const uint Ethernet = 6, Wifi = 71, Ppp = 23, Tunnel = 131, Up = 1;
      const byte Hardware = 1, Filter = 2;
      const string Broadband = "宽带连接";
      var wiredAddress = IPAddress.Parse("100.64.10.42");
      var otherAddress = IPAddress.Parse("100.64.10.43");
      var linkLocal = IPAddress.Parse("fe80::1234:5678%42");
      var ppp = new WindowsPppoeConnection.PppProjection {
        Type = 1,
        Ipv4Address = BitConverter.ToUInt32(wiredAddress.GetAddressBytes(), 0),
        Ipv6Identifier = BitConverter.ToUInt64(linkLocal.GetAddressBytes(), 8)
      };
      Func<bool> active = () => WindowsPppoeConnection.MatchesEntry(Broadband, "PPPoE", Broadband)
        && ppp.Matches(new[] { wiredAddress, linkLocal });
      Check(PhysicalUpdateConnection.CanBindInterface(Ppp, Up, 0, active),
        "An active Windows PPPoE dial-up can carry bound updates without a physical flag on its logical interface");
      Check(PhysicalUpdateConnection.CanBindInterface(Ethernet, Up, Hardware, () => false)
        && PhysicalUpdateConnection.CanBindInterface(Wifi, Up, Hardware, () => false), "Both physical Ethernet and Wi-Fi remain eligible");
      Check(!PhysicalUpdateConnection.CanBindInterface(Ppp, Up, 0, () => false)
        && !PhysicalUpdateConnection.CanBindInterface(Tunnel, Up, 0, active), "Unverified PPP and tunnel adapters remain ineligible");
      Check(!PhysicalUpdateConnection.CanBindInterface(Ppp, Up, Filter, active)
        && !PhysicalUpdateConnection.CanBindInterface(Ppp, 2, 0, active), "A filtered or disconnected dial-up is not eligible");
      Check(!WindowsPppoeConnection.MatchesEntry(Broadband, "vpn", Broadband)
        && !WindowsPppoeConnection.MatchesEntry(Broadband, "PPPoE", "VPN"), "Dial-up identity is tied to the PPPoE entry and interface alias");
      Check(!ppp.Matches(new[] { otherAddress }) && ppp.Matches(new[] { linkLocal }),
        "The adapter needs an address negotiated by the connection, including IPv6-only PPP");
      ppp.Ipv4Error = ppp.Ipv6Error = 1;
      Check(!ppp.Matches(new[] { wiredAddress, linkLocal }), "Failed IP negotiations cannot authorize a route");
      ppp.Type = 2; ppp.Ipv4Error = ppp.Ipv6Error = 0;
      Check(!ppp.Matches(new[] { wiredAddress, linkLocal }), "An IKEv2 projection cannot identify Ethernet dial-up");
    }

    static void CheckInstallationCleanup(string root) {
      var install = Package.Child(root, "cleanup-install");
      var old = "versions/0.1.0-aaaaaaaa";
      var dependency = "versions/0.1.1-bbbbbbbb";
      var current = "versions/0.2.0-cccccccc";
      var staged = "versions/0.3.0-dddddddd";
      WriteTestVersion(install, old, "0.1.0", 1);
      WriteTestVersion(install, dependency, "0.1.1", 2);
      WriteTestVersion(install, current, "0.2.0", 3);
      WriteTestVersion(install, staged, "0.3.0", 4);
      var currentDirectory = Package.Child(install, current);
      var runtime = Package.Child(install, dependency + "/node.exe");
      var ffmpeg = Package.Child(install, current + "/ffmpeg.exe");
      File.WriteAllText(runtime, "shared dependency"); File.WriteAllText(ffmpeg, "current dependency");
      RuntimeDependencies.Save(currentDirectory, new RuntimePaths { node = runtime, ffmpeg = ffmpeg });
      var unrelated = Package.Child(install, "versions/user-data");
      Directory.CreateDirectory(unrelated);
      VersionStore.Activate(install, old, "0.1.0", 1, false, false);
      VersionStore.Activate(install, current, "0.2.0", 3, false, false);
      Check(!InstallationCleanup.PruneVersions(install, currentDirectory, CancellationToken.None)
        && Directory.Exists(Package.Child(install, old)), "An unconfirmed launch must keep its rollback version");
      VersionStore.Healthy(install, VersionStore.Read(install));
      File.WriteAllText(Package.Child(install, "pending.json"), "{}");
      InstallationCleanup.PruneVersions(install, currentDirectory, CancellationToken.None);
      Check(Directory.Exists(Package.Child(install, old)), "A staged update was not left alone");
      File.Delete(Package.Child(install, "pending.json"));
      InstallationCleanup.PruneVersions(install, currentDirectory, CancellationToken.None);
      Check(!Directory.Exists(Package.Child(install, old)), "A confirmed launch left an obsolete version on disk");
      Check(VersionStore.Read(install).previous == null, "Pruning left a stale fallback pointer");
      Check(File.Exists(runtime) && File.Exists(ffmpeg) && Directory.Exists(Package.Child(install, staged))
        && Directory.Exists(unrelated), "Pruning removed a dependency, staged version or unrelated directory");

      var downloads = Package.Child(install, "downloads"); Directory.CreateDirectory(downloads);
      var oldArchive = Path.Combine(downloads, new string('a', 64) + ".bin");
      var neededArchive = Path.Combine(downloads, new string('b', 64) + ".bin");
      var interrupted = Path.Combine(downloads, new string('c', 64) + "." + new string('1', 32) + ".part");
      var manualFile = Path.Combine(downloads, "manual-installer.exe");
      foreach (var path in new[] { oldArchive, neededArchive, interrupted, manualFile }) File.WriteAllText(path, "fixture");
      var offer = new ClientRelease { version = "0.3.0", sequence = 4, artifact = new UpdateArtifact { sha256 = new string('b', 64) } };
      using (File.Open(oldArchive, FileMode.Open, FileAccess.Read, FileShare.None)) {
        InstallationCleanup.PruneDownloads(install, currentDirectory, offer, CancellationToken.None);
        Check(File.Exists(oldArchive) && File.Exists(neededArchive) && File.Exists(manualFile) && !File.Exists(interrupted),
          "Cleanup did not preserve a cached newer update or skip an archive in use");
      }
      InstallationCleanup.PruneDownloads(install, currentDirectory, offer, CancellationToken.None);
      Check(!File.Exists(oldArchive) && File.Exists(neededArchive) && File.Exists(manualFile),
        "A stale archive was not removed on retry or unrelated downloads were touched");
    }

    static void CheckRestartDeferral(string root) {
      var install = Package.Child(root, "restart-install");
      var first = "versions/0.1.0-aaaaaaaa";
      var second = "versions/0.2.0-bbbbbbbb";
      WriteTestVersion(install, first, "0.1.0", 1);
      WriteTestVersion(install, second, "0.2.0", 2);
      VersionStore.Activate(install, first, "0.1.0", 1, false, false);
      VersionStore.Healthy(install, VersionStore.Read(install));
      var pending = Package.Child(install, "pending.json");
      Package.AtomicJson(pending, new PendingUpdate { relative = second, version = "0.2.0", sequence = 2 });
      bool busy = true;
      int handoffs = 0;
      var updater = new ClientUpdater(install, Package.Child(install, first), () => busy, (_, __) => {}, token => {
        handoffs++; return Task.FromResult(false);
      });
      updater.TryActivate(CancellationToken.None).GetAwaiter().GetResult();
      Check(handoffs == 0 && updater.State.state == "ready" && VersionStore.Read(install).current == first, "Busy client activated a staged update");
      busy = false;
      updater.TryActivate(CancellationToken.None).GetAwaiter().GetResult();
      Check(handoffs == 1 && File.Exists(pending) && VersionStore.Read(install).current == first, "An open application changed the version pointer before a successful handoff");
    }

    static void CheckRestartProcess(string root, string bootstrap, bool rejectNewClient, string mode) {
      var install = Package.Child(root, "restart-" + mode);
      var first = "versions/0.1.0-aaaaaaaa";
      var second = "versions/0.2.0-bbbbbbbb";
      string fixture = Path.GetFullPath(Environment.GetCommandLineArgs()[0]);
      foreach (var version in new[] { first, second }) {
        WriteTestVersion(install, version, version == first ? "0.1.0" : "0.2.0", version == first ? 1 : 2);
        File.Copy(fixture, Package.Child(install, version + "/Babagan.Client.exe"), true);
      }
      var launcher = Package.Child(install, first + "/Babagan.exe");
      File.Copy(bootstrap, launcher);
      if (rejectNewClient) File.WriteAllText(Package.Child(install, second + "/reject"), "");
      VersionStore.Activate(install, first, "0.1.0", 1, false, false);
      VersionStore.Healthy(install, VersionStore.Read(install));
      var pending = Package.Child(install, "pending.json");
      Package.AtomicJson(pending, new PendingUpdate { relative = second, version = "0.2.0", sequence = 2 });
      using (var old = Process.Start(new ProcessStartInfo(Package.Child(install, first + "/Babagan.Client.exe"),
          "--restart-fixture " + mode) { UseShellExecute = false, CreateNoWindow = true })) {
        Check(old.WaitForExit(10000) && old.ExitCode == 0, "The old client failed to finish a clean handoff");
      }
      using (var gate = new Mutex(false, Package.MutexName + ".bootstrap")) {
        if (!gate.WaitOne(10000)) throw new TimeoutException("Bootstrap did not finish the update check");
        gate.ReleaseMutex();
      }
      string expected = (rejectNewClient ? "0.1.0" : "0.2.0") + "/" + mode;
      var started = Package.Child(install, "started.txt");
      var installed = VersionStore.Read(install);
      if (mode == "busy") {
        Check(installed.current == first && installed.sequence == 1 && !File.Exists(started) && File.Exists(pending),
          "Activity starting during the handoff stopped the client or changed the pending update");
      } else {
        Check(installed.sequence == 2 && !installed.pendingHealth && File.Exists(started) &&
          File.ReadAllText(started) == expected && !File.Exists(pending) &&
          installed.current == (rejectNewClient ? first : second),
          "Bootstrap launched the wrong client or lost the original window visibility");
      }
    }

    static int FixtureRestart(string mode) {
      var directory = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
      var root = Path.GetDirectoryName(Path.GetDirectoryName(directory));
      var previous = VersionStore.Read(root).current;
      bool asked = false, closed = false, wasUnchanged = false;
      bool accepted = UpdateRestart.Request(directory, () => { asked = true; return mode != "busy"; }, () => mode == "tray", () => {
        closed = true;
        wasUnchanged = VersionStore.Read(root).current == previous;
        File.WriteAllText(Package.Child(root, "old-exiting.txt"), "closed");
      }, CancellationToken.None).GetAwaiter().GetResult();
      if (mode == "busy") return asked && !accepted && !closed ? 0 : 1;
      return accepted && wasUnchanged ? 0 : 1;
    }

    static int FixtureHealth(string health) {
      var directory = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
      var root = Path.GetDirectoryName(Path.GetDirectoryName(directory));
      if (File.Exists(Package.Child(directory, "reject")) || !File.Exists(Package.Child(root, "old-exiting.txt"))) return 1;
      var receipt = Package.Json().Deserialize<InstalledReceipt>(File.ReadAllText(Package.Child(directory, "release.json")));
      string mode = Environment.GetEnvironmentVariable(Package.StartInTrayVariable) == "1" ? "tray" : "window";
      File.WriteAllText(Package.Child(root, "started.txt"), receipt.version + "/" + mode);
      File.WriteAllText(health, "ready");
      Thread.Sleep(1200);
      return 0;
    }
    static void WriteTestVersion(string root, string relative, string version, long sequence) {
      Directory.CreateDirectory(Package.Child(root, relative));
      File.WriteAllText(Package.Child(root, relative + "/Babagan.Client.exe"), "fixture");
      Package.AtomicJson(Package.Child(root, relative + "/release.json"), new InstalledReceipt { version = version, sequence = sequence });
    }
  }
}
