using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  // The running client owns these events. The launcher must be ready and hold
  // the launch lock before the client commits to closing.
  internal sealed class UpdateRestart : IDisposable {
    internal const string Argument = "--apply-update";
    const int ReadyTimeout = 5000;
    internal readonly EventWaitHandle Ready, Foreground, Tray, Cancel;

    UpdateRestart(Guid nonce, bool create) {
      string prefix = Package.MutexName + ".restart." + nonce.ToString("N");
      Ready = Open(prefix + ".ready", create);
      Foreground = Open(prefix + ".foreground", create);
      Tray = Open(prefix + ".tray", create);
      Cancel = Open(prefix + ".cancel", create);
    }

    static EventWaitHandle Open(string name, bool create) {
      return create ? new EventWaitHandle(false, EventResetMode.ManualReset, name) : EventWaitHandle.OpenExisting(name);
    }

    internal static UpdateRestart Connect(Guid nonce) { return new UpdateRestart(nonce, false); }

    internal static async Task<bool> Request(string versionDirectory, Func<bool> canRestart,
        Func<bool> hidden, Action close, CancellationToken token) {
      using (var self = Process.GetCurrentProcess()) {
        var nonce = Guid.NewGuid();
        using (var handoff = new UpdateRestart(nonce, true)) {
          bool accepted = false;
          try {
            var executable = Package.Child(versionDirectory, "Babagan.exe");
            using (Process.Start(new ProcessStartInfo(executable, Argument + " " + self.Id + " " + nonce.ToString("N")) {
              UseShellExecute = false, WorkingDirectory = versionDirectory, CreateNoWindow = true
            })) {
              bool ready = await Task.Run(() => WaitHandle.WaitAny(new WaitHandle[] { handoff.Ready, token.WaitHandle }, ReadyTimeout) == 0);
              if (!ready || token.IsCancellationRequested || !canRestart()) return false;
              (hidden() ? handoff.Tray : handoff.Foreground).Set();
              close();
              accepted = true;
              return true;
            }
          } finally {
            if (!accepted) handoff.Cancel.Set();
          }
        }
      }
    }

    internal int WaitForClient() {
      return WaitHandle.WaitAny(new WaitHandle[] { Foreground, Tray, Cancel }, ReadyTimeout);
    }

    public void Dispose() {
      Ready.Dispose(); Foreground.Dispose(); Tray.Dispose(); Cancel.Dispose();
    }
  }
}
