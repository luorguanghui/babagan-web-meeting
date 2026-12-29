using System;
using System.Globalization;
using System.IO;
using Microsoft.Win32;

namespace Babagan {
  internal static class DesktopStartup {
    internal const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    internal const string EntryName = ShellIdentity.AppId;
    internal const string LauncherName = "Babagan.Startup.exe";

    static string LaunchCommand(string launcher) {
      return Package.Quote(launcher) + " " + Package.StartInTrayArgument;
    }

    internal static bool OwnsEntry(string root, RegistryKey entries) {
      return entries != null && String.Equals(entries.GetValue(EntryName) as string,
        LaunchCommand(Package.Child(root, LauncherName)), StringComparison.OrdinalIgnoreCase);
    }

    internal static bool IsEnabled(string root, RegistryKey entries) {
      return OwnsEntry(root, entries) && File.Exists(Package.Child(root, LauncherName));
    }

    internal static void SetEnabled(string root, string versionDirectory, RegistryKey entries, bool enabled) {
      if (!enabled) {
        entries.DeleteValue(EntryName, throwOnMissingValue: false);
        return;
      }

      var launcher = Package.Child(root, LauncherName);
      var command = LaunchCommand(launcher);
      if (!File.Exists(Package.Child(root, "Babagan.exe")) || command.Length > 260)
        throw new IOException("无法为此安装目录注册开机自启。");

      // The normal launcher is kept across updates. Install a stable background
      // entry point from the current package even when that launcher is older.
      DesktopIntegration.CopyTool(Package.Child(versionDirectory, "Babagan.exe"), launcher);
      entries.SetValue(EntryName, command, RegistryValueKind.String);
    }
  }

  internal static class DesktopIntegration {
    internal const string Uninstaller = "Babagan.Uninstall.exe";
    internal const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + ShellIdentity.AppId;

    internal static void CopyTool(string source, string target) {
      if (File.Exists(target) && Package.Hash(target) == Package.Hash(source)) return;
      var staging = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
      try {
        File.Copy(source, staging);
        if (File.Exists(target)) File.Replace(staging, target, null);
        else File.Move(staging, target);
      } finally { if (File.Exists(staging)) File.Delete(staging); }
    }

    // Older launchers stay installed across updates. Register a standalone
    // uninstaller outside versions/ so pruning or a failed launch cannot strand it.
    internal static void Register(string root, string versionDirectory, RegistryKey user, string programs) {
      var launcher = Package.Child(root, "Babagan.exe");
      var tool = Package.Child(root, Uninstaller);
      CopyTool(Package.Child(versionDirectory, Uninstaller), tool);
      using (var key = user.CreateSubKey(UninstallKey)) {
        key.SetValue("DisplayName", "Babagan 客户端");
        key.SetValue("DisplayVersion", Package.Version);
        key.SetValue("Publisher", "Babagan");
        key.SetValue("DisplayIcon", Package.Quote(launcher) + ",0");
        key.SetValue("InstallLocation", root);
        key.SetValue("URLInfoAbout", Package.Origin);
        key.SetValue("UninstallString", Package.Quote(tool));
        key.SetValue("NoModify", 1);
        key.SetValue("NoRepair", 1);
        if (key.GetValue("InstallDate") == null)
          key.SetValue("InstallDate", DateTime.Now.ToString("yyyyMMdd", CultureInfo.InvariantCulture));
      }
      ShellIdentity.WriteShortcut(tool, programs, true);
    }

    internal static bool RefreshHealthy(string root, string directory, RegistryKey user, string programs) {
      var installed = VersionStore.Read(root);
      if (installed == null || installed.version != Package.Version || !String.Equals(Package.Child(root, installed.current),
          Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) return true;
      if (installed.pendingHealth) return false;
      using (var key = user.OpenSubKey(UninstallKey)) {
        if (key != null && (string)key.GetValue("DisplayVersion") == Package.Version &&
            (string)key.GetValue("UninstallString") == Package.Quote(Package.Child(root, Uninstaller)) &&
            File.Exists(Package.Child(root, Uninstaller))) return true;
      }
      Register(root, directory, user, programs);
      return true;
    }

    internal static void Unregister(string root, RegistryKey user, string desktop, string programs) {
      var launcher = Package.Child(root, "Babagan.exe");
      var tool = Package.Child(root, Uninstaller);
      using (var entries = user.OpenSubKey(DesktopStartup.RunKey, true)) {
        if (DesktopStartup.OwnsEntry(root, entries)) entries.DeleteValue(DesktopStartup.EntryName, false);
      }
      ShellIdentity.RemoveShortcut(launcher, desktop, ShellIdentity.ShortcutName);
      ShellIdentity.RemoveShortcut(launcher, programs, ShellIdentity.ShortcutName);
      ShellIdentity.RemoveShortcut(tool, programs, ShellIdentity.UninstallShortcut);
      if (Path.IsPathRooted(programs) && Directory.Exists(programs) &&
          (File.GetAttributes(programs) & FileAttributes.ReparsePoint) == 0 &&
          Directory.GetFileSystemEntries(programs).Length == 0) Directory.Delete(programs);
      File.Delete(tool);
      using (var key = user.OpenSubKey(UninstallKey)) {
        if (key == null || !String.Equals(key.GetValue("UninstallString") as string, Package.Quote(tool),
            StringComparison.OrdinalIgnoreCase)) return;
      }
      user.DeleteSubKey(UninstallKey, false);
    }
  }
}
