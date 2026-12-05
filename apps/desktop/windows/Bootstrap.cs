using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Windows.Forms;

namespace Babagan {
  internal static class Bootstrap {
    [STAThread] static int Main(string[] args) {
      if (args.Length > 0 && args[0] == UpdateRestart.Argument) {
        try { return Restart(args) ? 0 : 1; } catch { return 1; }
      }
      bool startInTray = args.Length == 1 && String.Equals(args[0], Package.StartInTrayArgument, StringComparison.OrdinalIgnoreCase);
      try {
        using (var launchLock = new Mutex(false, Package.MutexName + ".bootstrap")) {
        bool locked = false;
        try {
          try { locked = launchLock.WaitOne(45000); } catch (AbandonedMutexException) { locked = true; }
          if (!locked) throw new IOException("另一个启动请求尚未结束。");
        try {
          using (var existing = Mutex.OpenExisting(Package.MutexName)) {
            if (!startInTray) using (var signal = EventWaitHandle.OpenExisting(Package.MutexName + ".open")) signal.Set();
            return 0;
          }
        } catch (WaitHandleCannotBeOpenedException) {}
        if (LaunchInstalled(AppDomain.CurrentDomain.BaseDirectory, startInTray)) return 0;
        throw new IOException();
        } finally { if (locked) launchLock.ReleaseMutex(); }
        }
      } catch {
        if (!startInTray) MessageBox.Show("客户端未能启动，已保留原版本。请重新运行安装器修复。", "Babagan", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
      }
    }
    static bool Restart(string[] args) {
      int oldPid; Guid nonce;
      if (args.Length != 3 || !Int32.TryParse(args[1], out oldPid) || !Guid.TryParseExact(args[2], "N", out nonce)) return false;
      string directory = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
      string root = Path.GetDirectoryName(Path.GetDirectoryName(directory));
      using (var old = Process.GetProcessById(oldPid))
      using (var handoff = UpdateRestart.Connect(nonce))
      using (var launchLock = new Mutex(false, Package.MutexName + ".bootstrap"))
      using (var installLock = new Mutex(false, Package.MutexName + ".install")) {
        // Opening the process handle now pins it independently of PID reuse.
        if (old.Handle == IntPtr.Zero || old.HasExited ||
            !String.Equals(old.MainModule.FileName, Package.Child(directory, "Babagan.Client.exe"), StringComparison.OrdinalIgnoreCase))
          return false;
        if (!Acquire(launchLock, 2500)) return false;
        try {
          if (!Acquire(installLock, 0)) return false;
          try {
            var previous = VersionStore.Read(root);
            if (previous == null || previous.pendingHealth ||
                !String.Equals(Package.Child(root, previous.current), directory, StringComparison.OrdinalIgnoreCase)) return false;
            var pending = CheckPending(root, previous);
            if (pending == null) return false;
            handoff.Ready.Set();
            int choice = handoff.WaitForClient();
            if (choice > 1 || !old.WaitForExit(30000)) return false;
            if (old.ExitCode == 0) {
              try {
                VersionStore.Activate(root, pending.relative, pending.version, pending.sequence, false, false);
                File.Delete(Package.Child(root, "pending.json"));
              } catch (IOException) { /* The current pointer still identifies the version to launch. */ }
              catch (UnauthorizedAccessException) { }
            }
            return LaunchInstalled(root, choice == 1);
          } finally { installLock.ReleaseMutex(); }
        } finally { launchLock.ReleaseMutex(); }
      }
    }

    static PendingUpdate CheckPending(string root, InstalledVersion current) {
      try {
        var pending = PendingUpdate.Read(root);
        if (pending == null) return null;
        Version version;
        if (pending.sequence <= current.sequence || !Version.TryParse(pending.version, out version) ||
            version <= Version.Parse(current.version)) throw new InvalidDataException();
        InstalledReceipt.Validate(Package.Child(root, pending.relative), pending.version, pending.sequence);
        VersionStore.Validate(root, new InstalledVersion { current = pending.relative });
        return pending;
      } catch (InvalidDataException) { }
      catch (ArgumentException) { }
      catch (InvalidOperationException) { }
      // A stale or incomplete candidate must not block the next signed-feed check.
      File.Delete(Package.Child(root, "pending.json"));
      return null;
    }

    static bool Acquire(Mutex gate, int timeout) {
      try { return gate.WaitOne(timeout); }
      catch (AbandonedMutexException) { return true; }
    }

    static bool LaunchInstalled(string root, bool startInTray) {
      var record = VersionStore.Read(root);
      if (record == null) return false;
      if (Launch(root, record, startInTray)) return true;
      return record.pendingHealth && VersionStore.Rollback(root, record) &&
        Launch(root, VersionStore.Read(root), startInTray);
    }

    static bool Launch(string root, InstalledVersion record, bool startInTray) {
      var health = Package.Child(root, "health-" + Guid.NewGuid().ToString("N") + ".txt");
      try {
        var executable = Package.Child(root, record.current + "/Babagan.Client.exe");
        var launch = new ProcessStartInfo(executable, "--health-file " + Package.Quote(health)) {
          UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(executable)
        };
        // The health arguments also work if this launch rolls back to an older client.
        if (startInTray) launch.EnvironmentVariables[Package.StartInTrayVariable] = "1";
        else launch.EnvironmentVariables.Remove(Package.StartInTrayVariable);
        using (var process = Process.Start(launch)) {
          bool ready = false;
          try {
            var until = Stopwatch.StartNew();
            while (!process.HasExited && until.ElapsedMilliseconds < 35000) {
              if (Ready(health)) {
                if (record.pendingHealth) VersionStore.Healthy(root, record);
                ready = true; return true;
              }
              Thread.Sleep(100);
            }
            return false;
          } finally {
            // Startup health precedes navigation and capture. Only stop our own failed child.
            if (!ready && !process.HasExited) {
              try { process.Kill(); process.WaitForExit(5000); } catch (InvalidOperationException) { }
            }
          }
        }
      } catch (System.ComponentModel.Win32Exception) { return false; }
      catch (IOException) { return false; }
      catch (UnauthorizedAccessException) { return false; }
      finally { if (File.Exists(health)) File.Delete(health); }
    }

    static bool Ready(string health) {
      try { return File.Exists(health) && new FileInfo(health).Length == 5 && File.ReadAllText(health) == "ready"; }
      catch (IOException) { return false; }
    }
  }
}
