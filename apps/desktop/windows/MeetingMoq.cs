using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  // One private process per MoQ media connection. The page supplies a short-lived
  // connection token, never a destination, an interface or a process argument.
  internal sealed class MeetingMoq : IDisposable {
    const string Host = "draft-18.cloudflare.mediaoverquic.com";
    readonly string worker;
    Process process;
    CancellationTokenSource lifetime;

    internal MeetingMoq(string directory) { worker = Package.Child(directory, "Babagan.MoqTransport.exe"); }
    internal bool Available { get { return File.Exists(worker); } }

    internal static bool ValidToken(string value) {
      return value != null && value.Length <= 4000 && Regex.IsMatch(value, @"\A[A-Za-z0-9_-][A-Za-z0-9_.-]*\z");
    }

    internal static object[] Routes(PhysicalUpdateConnection.UpdateAdapter adapter) {
      if (!adapter.IsCurrent()) return new object[0];
      var targets = adapter.ResolveHost(Host).Where(PhysicalUpdateConnection.IsPublicWebAddress).Take(2).ToArray();
      if (!adapter.IsCurrent()) return new object[0];
      return adapter.TransportSources().Take(2).SelectMany(source => targets.Select(target =>
        (object)new { source = source.ToString(), index = adapter.Index, target = target.ToString() })).ToArray();
    }

    internal static async Task<object[]> Resolve(CancellationToken token) {
      var adapters = await Task.Run(() => PhysicalUpdateConnection.BoundAdapters().Take(12).ToArray(), token);
      var pending = adapters.Select(adapter => Task.Run(() => Routes(adapter), token)).ToList();
      var routes = new List<object>();
      Task deadline = Task.Delay(2200, token);
      while (pending.Count > 0 && routes.Count < 12) {
        var first = Task.WhenAny(pending);
        if (await Task.WhenAny(first, deadline) != first) break;
        var finished = await first;
        pending.Remove(finished);
        if (finished.IsFaulted) { GC.KeepAlive(finished.Exception); continue; }
        var found = await finished;
        if (found.Length != 0 && routes.Count == 0) deadline = Task.Delay(200, token);
        routes.AddRange(found);
      }
      foreach (var item in pending) Observe(item);
      token.ThrowIfCancellationRequested();
      return routes.Take(12).ToArray();
    }

    static void Observe(Task pending) {
      pending.ContinueWith(item => GC.KeepAlive(item.Exception), TaskContinuationOptions.OnlyOnFaulted);
    }

    internal async Task<object> Open(string credential, CancellationToken outer) {
      if (!ValidToken(credential) || !Available) throw new InvalidOperationException();
      Reset();
      lifetime = CancellationTokenSource.CreateLinkedTokenSource(outer);
      var token = lifetime.Token;
      var routes = await Resolve(token);
      token.ThrowIfCancellationRequested();
      if (routes.Length == 0) throw new IOException("No physical route to the MoQ relay.");
      var info = new ProcessStartInfo(worker) {
        UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
      };
      var child = process = Process.Start(info);
      try {
        child.StandardInput.WriteLine(Package.Json().Serialize(new { token = credential, routes = routes }));
        var pending = child.StandardOutput.ReadLineAsync();
        if (await Task.WhenAny(pending, Task.Delay(3000, token)) != pending) {
          Observe(pending);
          throw new IOException("MoQ transport startup timed out");
        }
        token.ThrowIfCancellationRequested();
        var line = await pending;
        if (line == null || line.Length > 512 || process != child) throw new IOException("MoQ route unavailable");
        var response = Package.Json().Deserialize<Dictionary<string, string>>(line);
        int port = MeetingRtc.ParseEndpoint(response["address"]);
        if (!Regex.IsMatch(response["credential"], @"\A[A-Za-z0-9_-]{43}\z")) throw new InvalidDataException();
        return new { port, credential = response["credential"] };
      } catch {
        if (process == child) Reset();
        throw;
      }
    }

    internal void Reset() {
      if (lifetime != null) { lifetime.Cancel(); lifetime.Dispose(); lifetime = null; }
      var child = process;
      process = null;
      if (child == null) return;
      try { child.StandardInput.Close(); } catch (IOException) { }
      child.Dispose();
    }

    public void Dispose() { Reset(); }
  }
}
