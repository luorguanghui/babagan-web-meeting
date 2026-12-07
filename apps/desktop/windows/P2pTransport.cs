using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  // One adapter process per meeting window. Its stdin and stdout are private pipes.
  internal sealed class P2pTransport : IDisposable {
    readonly string executable;
    readonly Action<Action> dispatch;
    readonly Action<object> post;
    Process child;
    BlockingCollection<string> commands;
    CancellationTokenSource commandLifetime;
    internal event Action Resetting;
    internal event Action<string> SessionClosed;
    internal P2pTransport(string directory, Action<Action> dispatch, Action<object> post) {
      executable = Package.Child(directory, "Babagan.P2pTransport.exe");
      this.dispatch = dispatch;
      this.post = post;
    }
    internal bool Available { get { return File.Exists(executable); } }
    internal void Command(Dictionary<string, object> parameters) {
      object raw, op, id;
      if (parameters == null || parameters.Count != 1 || !parameters.TryGetValue("command", out raw))
        throw new InvalidDataException();
      var command = raw as Dictionary<string, object>;
      if (command == null || !command.TryGetValue("op", out op) || !command.TryGetValue("id", out id)
        || !(id is string) || ((string)id).Length == 0 || ((string)id).Length > 128
        || !(op as string == "start" || op as string == "peer" || op as string == "stop")) throw new InvalidDataException();
      var line = Package.Json().Serialize(command);
      if (Encoding.UTF8.GetByteCount(line) > 16384) throw new InvalidDataException();
      if (child == null) {
        if (op as string == "stop") return;
        if (op as string != "start") throw new InvalidOperationException();
        Start();
      }
      if (!commands.TryAdd(line)) { Reset("transport-closed"); throw new IOException(); }
    }

    internal static async Task<string> ResolveStartCommand(string line, Func<string, bool, IPAddress[]> resolve, CancellationToken token) {
      var command = Package.Json().Deserialize<Dictionary<string, object>>(line);
      if (!Equals(command["op"], "start")) return line;
      command.Remove("resolvedStun");
      command.Remove("physicalSources");
      object stunData, ipv4, witnessData, witnessUrl;
      var stun = command.TryGetValue("stun", out stunData) ? stunData as IList : null;
      if (stun == null || stun.Count == 0 || stun.Count > 8) return Package.Json().Serialize(command);
      bool ipv4Only = command.TryGetValue("ipv4Only", out ipv4) && Equals(ipv4, true);
      if (resolve == null) {
        var adapters = PhysicalUpdateConnection.BoundAdapters().Where(adapter => !ipv4Only || adapter.Ipv4)
          .Where(adapter => adapter.IsCurrent() && adapter.TransportSources().Any()).ToArray();
        command["physicalSources"] = adapters.SelectMany(adapter => adapter.TransportSources().Select(ip =>
          new { ip = ip.ToString(), index = adapter.Index })).Take(24).ToArray();
        resolve = (host, onlyV4) => adapters.SelectMany(adapter => adapter.ResolveHost(host)).Distinct().ToArray();
      }
      var hosts = new Dictionary<int, string>();
      for (var i = 0; i < stun.Count; i++) AddStunHost(hosts, i, stun[i]);
      var witness = command.TryGetValue("witness", out witnessData) ? witnessData as Dictionary<string, object> : null;
      if (witness != null && witness.TryGetValue("url", out witnessUrl)) AddStunHost(hosts, -1, witnessUrl);
      var lookups = hosts.Values.Distinct(StringComparer.OrdinalIgnoreCase).ToDictionary(host => host,
        host => Task.Run(() => TryResolve(resolve, host, ipv4Only), token), StringComparer.OrdinalIgnoreCase);
      await Task.WhenAny(Task.WhenAll(lookups.Values), Task.Delay(2000, token)).ConfigureAwait(false);
      token.ThrowIfCancellationRequested();
      var hints = new List<object>();
      foreach (var target in hosts) {
        var lookup = lookups[target.Value];
        if (lookup.Status != TaskStatus.RanToCompletion) continue;
        foreach (var ip in lookup.Result.Where(ip => PhysicalUpdateConnection.IsUpdateAddress(ip)
          && (!ipv4Only || ip.AddressFamily == AddressFamily.InterNetwork)).GroupBy(ip => ip.AddressFamily).Select(group => group.First()))
          hints.Add(new { server = target.Key, ip = ip.ToString() });
      }
      if (hints.Count != 0) command["resolvedStun"] = hints;
      return Package.Json().Serialize(command);
    }

    static void AddStunHost(Dictionary<int, string> hosts, int server, object input) {
      var url = input as string;
      if (url == null || url.Length > 512 || !url.StartsWith("stun:", StringComparison.Ordinal) || url.Length == 5) return;
      var endpoint = url.Substring(5);
      if (endpoint.IndexOfAny(new[] { '/', '\\', '?', '#', '@', '%', '\0', '\r', '\n', '\t', ' ' }) >= 0) return;
      Uri uri;
      if (Uri.TryCreate("udp://" + endpoint, UriKind.Absolute, out uri) && uri.HostNameType == UriHostNameType.Dns)
        hosts.Add(server, uri.DnsSafeHost);
    }

    static IPAddress[] TryResolve(Func<string, bool, IPAddress[]> resolve, string host, bool ipv4Only) {
      try { return resolve(host, ipv4Only); }
      catch (NetworkInformationException) { return new IPAddress[0]; }
      catch (SocketException) { return new IPAddress[0]; }
    }

    void Start() {
      var info = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
        RedirectStandardInput = true, RedirectStandardOutput = true, StandardOutputEncoding = new UTF8Encoding(false) };
      var process = Process.Start(info);
      var queue = new BlockingCollection<string>(64);
      var lifetime = new CancellationTokenSource();
      var token = lifetime.Token;
      child = process;
      commands = queue;
      commandLifetime = lifetime;
      Task.Run(async () => {
        try {
          using (var writer = new StreamWriter(process.StandardInput.BaseStream, new UTF8Encoding(false))) {
            writer.NewLine = "\n"; writer.AutoFlush = true;
            foreach (var line in queue.GetConsumingEnumerable(token))
              writer.WriteLine(await ResolveStartCommand(line, null, token).ConfigureAwait(false));
          }
        } catch (IOException) {} catch (InvalidOperationException) {} catch (OperationCanceledException) {}
        finally { queue.Dispose(); lifetime.Dispose(); }
      });
      Task.Run(() => {
        try {
          string line;
          while ((line = process.StandardOutput.ReadLine()) != null) {
            if (line.Length > 16384) break;
            var data = Package.Json().Deserialize<Dictionary<string, object>>(line);
            if (data == null) break;
            dispatch(() => {
              if (child != process) return;
              object kind, id;
              if (SessionClosed != null && data.TryGetValue("event",out kind) && kind as string == "closed" &&
                  data.TryGetValue("id",out id) && id is string) SessionClosed((string)id);
              post(new { v = 1, @event = "p2p.event", data });
            });
          }
        } catch (IOException) {} catch (InvalidOperationException) {} catch (ArgumentException) {}
        finally { dispatch(() => { if (child == process) Reset("transport-closed"); }); }
      });
    }
    internal void Reset(string reason) {
      if (Resetting != null) Resetting();
      var process = child;
      if (process == null) return;
      child = null;
      try { commandLifetime.Cancel(); } catch (ObjectDisposedException) {}
      commandLifetime = null;
      try { commands.CompleteAdding(); } catch (ObjectDisposedException) {}
      commands = null;
      try { if (!process.HasExited) process.Kill(); } catch (InvalidOperationException) {}
      catch (System.ComponentModel.Win32Exception) {}
      process.Dispose();
      if (reason != null) post(new { v = 1, @event = "p2p.reset", reason });
    }
    public void Dispose() { Reset(null); }
  }
}
