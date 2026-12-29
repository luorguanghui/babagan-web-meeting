using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  // The trusted window requests a session, never a host or a peer address.
  // The local TURN endpoint is ephemeral and lives only for this meeting.
  internal sealed class MeetingRtc : IDisposable {
    readonly string worker;
    readonly bool screen;
    CancellationTokenSource lifetime;
    Task<object> opening;
    Process process;
    PhysicalUpdateConnection.UpdateAdapter adapter;
    IPAddress source;

    internal MeetingRtc(string directory, bool screen = false) {
      worker = Package.Child(directory, "Babagan.P2pTransport.exe");
      this.screen = screen;
    }

    internal static int ParseEndpoint(string address) {
      const string prefix = "127.0.0.1:";
      int port;
      if (address == null || !address.StartsWith(prefix, StringComparison.Ordinal)
          || !int.TryParse(address.Substring(prefix.Length), NumberStyles.None, CultureInfo.InvariantCulture, out port)
          || port < 1024 || port > 65535) throw new InvalidDataException();
      return port;
    }

    // Called on the form's UI thread. Ignore unrelated interface notifications.
    internal Task<object> Open(CancellationToken token) {
      if (opening != null && (!opening.IsCompleted ||
          (opening.Status == TaskStatus.RanToCompletion && process != null && !process.HasExited && adapter.IsCurrent()
           && PhysicalUpdateConnection.BoundAdapters().Any(a => a.Ipv4 && a.Index == adapter.Index && a.TransportSources().Contains(source)))))
        return opening;
      Reset();
      lifetime = CancellationTokenSource.CreateLinkedTokenSource(token);
      return opening = Start(lifetime.Token);
    }

    async Task<object> Start(CancellationToken token) {
      using (var connection = await PhysicalUpdateConnection.ConnectPhysicalHttps("rtc.babagan.cloud", token)) {
        token.ThrowIfCancellationRequested();
        if (connection.AddressFamily != AddressFamily.InterNetwork) throw new IOException("RTC requires a physical IPv4 route.");
        var remote = ((IPEndPoint)connection.RemoteEndPoint).Address;
        source = ((IPEndPoint)connection.LocalEndPoint).Address;
        adapter = PhysicalUpdateConnection.BoundAdapters().First(a => a.Ipv4 && a.Owns(connection));
        var info = new ProcessStartInfo(worker, screen ? "--screen-sfu" : "--meeting-rtc") {
          UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
        };
        var child = process = Process.Start(info);
        try {
          child.StandardInput.WriteLine(Package.Json().Serialize(new {
            source = new { ip = source.ToString(), index = adapter.Index }, peer = remote.ToString()
          }));
          var pending = child.StandardOutput.ReadLineAsync();
          if (await Task.WhenAny(pending, Task.Delay(5000, token)) != pending) throw new IOException("RTC adapter startup timed out");
          token.ThrowIfCancellationRequested();
          var line = await pending;
          if (line == null || line.Length > 512 || process != child || !adapter.IsCurrent()) throw new IOException("RTC adapter unavailable");
          var response = Package.Json().Deserialize<Dictionary<string, string>>(line);
          int port = ParseEndpoint(response["address"]);
          if (response["username"] != "meeting" || response["credential"].Length != 43) throw new InvalidDataException();
          return new { port, username = response["username"], credential = response["credential"] };
        } catch {
          if (process == child) StopChild();
          throw;
        }
      }
    }

    void StopChild() {
      var child = process;
      process = null;
      if (child == null) return;
      try { child.StandardInput.Close(); } catch (IOException) { }
      child.Dispose();
    }
    internal void Reset() {
      if (lifetime != null) { lifetime.Cancel(); lifetime.Dispose(); lifetime = null; }
      opening = null;
      StopChild();
    }
    public void Dispose() { Reset(); }
  }
}
