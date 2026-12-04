using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;

namespace Babagan {
  // One adapter process per meeting window. Its stdin and stdout are private pipes.
  internal sealed class P2pTransport : IDisposable {
    readonly string executable;
    readonly Action<Action> dispatch;
    readonly Action<object> post;
    Process child;
    BlockingCollection<string> commands;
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
    void Start() {
      var info = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
        RedirectStandardInput = true, RedirectStandardOutput = true, StandardOutputEncoding = new UTF8Encoding(false) };
      var process = Process.Start(info);
      var queue = new BlockingCollection<string>(64);
      child = process;
      commands = queue;
      Task.Run(() => {
        try {
          using (var writer = new StreamWriter(process.StandardInput.BaseStream, new UTF8Encoding(false))) {
            writer.NewLine = "\n"; writer.AutoFlush = true;
            foreach (var line in queue.GetConsumingEnumerable()) writer.WriteLine(line);
          }
        } catch (IOException) {} catch (InvalidOperationException) {}
        finally { queue.Dispose(); }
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
