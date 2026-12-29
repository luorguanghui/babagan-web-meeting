using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Babagan {
  internal static class DesktopTrayTests {
    [STAThread] static int Main(string[] args) {
      Application.EnableVisualStyles();
      CheckStartup(Path.GetFullPath(args[0]));
      CheckUninstall(Path.GetFullPath(args[0]), false);
      CheckUninstall(Path.GetFullPath(args[0]), true);
      CheckWindowLifetime();
      Console.WriteLine("Desktop startup, upgrade registration, removal and tray lifecycle passed.");
      return 0;
    }

    static void CheckUninstall(string folder, bool clearData) {
      var sandbox = Path.Combine(folder, "卸载 测试 " + Guid.NewGuid().ToString("N"));
      var root = Path.Combine(sandbox, "DesktopClient");
      var desktop = Path.Combine(sandbox, "Desktop");
      var programs = Path.Combine(sandbox, "Programs", "Babagan");
      var launcher = Path.Combine(root, "Babagan.exe");
      var tool = Path.Combine(root, DesktopIntegration.Uninstaller);
      var relative = "versions/" + Package.Version + "-1234abcd";
      var version = Package.Child(root, relative);
      var registryPath = @"Software\Babagan.UninstallTests." + Guid.NewGuid().ToString("N");
      Directory.CreateDirectory(version);
      File.WriteAllText(launcher, "legacy launcher");
      File.WriteAllText(Path.Combine(version, "Babagan.exe"), "new launcher");
      File.WriteAllText(Path.Combine(version, "Babagan.Client.exe"), "application");
      File.WriteAllText(Path.Combine(version, DesktopIntegration.Uninstaller), "new uninstaller");
      File.WriteAllText(Path.Combine(sandbox, "unrelated.exe"), "unrelated");
      var profile = Path.Combine(root, "webview-profile");
      Directory.CreateDirectory(profile);
      File.WriteAllText(Path.Combine(profile, "preferences"), "user profile");
      Directory.CreateDirectory(Path.Combine(root, "personal-devices"));
      Directory.CreateDirectory(Path.Combine(root, "downloads"));
      VersionStore.Activate(root, relative, Package.Version, 2, false, false);
      try {
        using (var user = Registry.CurrentUser.CreateSubKey(registryPath)) {
          ShellIdentity.WriteShortcut(launcher, programs);
          var target = clearData ? launcher : Path.Combine(sandbox, "unrelated.exe");
          ShellIdentity.WriteShortcut(target, desktop);
          Check(!DesktopIntegration.RefreshHealthy(root, version, user, programs) && !File.Exists(tool),
            "Pending upgrades cannot replace the registered uninstaller.");
          VersionStore.Healthy(root, VersionStore.Read(root));
          Check(DesktopIntegration.RefreshHealthy(root, version, user, programs), "Healthy upgrade did not register.");
          Check(File.ReadAllText(launcher) == "legacy launcher" && File.ReadAllText(tool) == "new uninstaller",
            "Updating an older installation must work with the original bootstrap.");
          using (var key = user.OpenSubKey(DesktopIntegration.UninstallKey, true)) {
            Check(key != null && (string)key.GetValue("DisplayVersion") == Package.Version &&
              (string)key.GetValue("UninstallString") == Package.Quote(tool) &&
              (string)key.GetValue("InstallLocation") == root && (int)key.GetValue("NoModify") == 1,
              "Installed Apps needs one current, quoted per-user uninstall command.");
            key.SetValue("DisplayVersion", "0.0.1");
          }
          File.WriteAllText(tool, "obsolete uninstaller");
          DesktopIntegration.RefreshHealthy(root, version, user, programs);
          Check(File.ReadAllText(tool) == "new uninstaller" &&
            ShellIdentity.Targets(Path.Combine(programs, ShellIdentity.UninstallShortcut), tool), "Stale uninstall tool or Start menu entry.");
          using (var entries = user.CreateSubKey(DesktopStartup.RunKey)) {
            DesktopStartup.SetEnabled(root, version, entries, true);
            entries.SetValue("OtherApp", "keep");
            if (!clearData) entries.SetValue(DesktopStartup.EntryName, "different launcher");
          }
          bool refused = false;
          try { DesktopUninstaller.Remove(root, user, desktop, programs, true, () => false); }
          catch (IOException) { refused = true; }
          Check(refused && File.Exists(launcher) && File.Exists(tool) && VersionStore.Read(root) != null &&
            File.Exists(Path.Combine(profile, "preferences")), "Declining service removal must preserve the installation and data.");
          using (var locked = File.Open(Path.Combine(root, "downloads", "locked"), FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None)) {
            refused = false;
            try { DesktopUninstaller.Remove(root, user, desktop, programs, false, null); }
            catch (IOException) { refused = true; }
            using (var key = user.OpenSubKey(DesktopIntegration.UninstallKey))
              Check(refused && key != null && File.Exists(tool), "A locked file must leave a retryable removal entry.");
          }
          if (!clearData) File.WriteAllText(Path.Combine(root, "user.txt"), "keep");
          DesktopUninstaller.Remove(root, user, desktop, programs, clearData, null);
          using (var entries = user.OpenSubKey(DesktopStartup.RunKey)) {
            Check((string)entries.GetValue("OtherApp") == "keep" &&
              (string)entries.GetValue(DesktopStartup.EntryName) == (clearData ? null : "different launcher"),
              "Cleanup removed an unrelated startup command or left ours behind.");
          }
          Check(user.OpenSubKey(DesktopIntegration.UninstallKey) == null && !File.Exists(launcher) && !File.Exists(tool)
            && !Directory.Exists(version) && !Directory.Exists(programs), "Client registration, binaries or shortcuts remain.");
          Check(File.Exists(Path.Combine(desktop, ShellIdentity.ShortcutName)) == !clearData,
            "The shortcut target must be checked before deletion.");
          Check(clearData ? !Directory.Exists(root) : File.Exists(Path.Combine(profile, "preferences")) &&
            Directory.Exists(Path.Combine(root, "personal-devices")) && File.Exists(Path.Combine(root, "user.txt")),
            "Removal must respect the local data choice and unrelated files.");
        }
      } finally { Registry.CurrentUser.DeleteSubKeyTree(registryPath, false); }
    }

    static void CheckStartup(string folder) {
      var root = Path.Combine(folder, "startup test " + Guid.NewGuid().ToString("N"));
      var payload = Path.Combine(root, "versions", "candidate");
      Directory.CreateDirectory(payload);
      File.WriteAllText(Path.Combine(root, "Babagan.exe"), "installed shortcut target");
      File.WriteAllText(Path.Combine(payload, "Babagan.exe"), "verified version launcher");
      var registryPath = @"Software\Babagan.DesktopTrayTests." + Guid.NewGuid().ToString("N");
      try {
        using (var entries = Registry.CurrentUser.CreateSubKey(registryPath)) {
          Check(!DesktopStartup.IsEnabled(root, entries), "Startup is opt-in for this Windows account.");
          entries.SetValue("OtherApp", "untouched");
          DesktopStartup.SetEnabled(root, payload, entries, true);
          var startup = Path.Combine(root, "Babagan.Startup.exe");
          Check(File.ReadAllText(startup) == "verified version launcher", "Startup works even when the normal installed launcher is older.");
          Check((string)entries.GetValue(DesktopStartup.EntryName) == Package.Quote(startup) + " --startup",
            "Windows starts the stable launcher in background mode, including paths with spaces.");
          Check(DesktopStartup.IsEnabled(root, entries), "The startup setting persists across launches.");

          DesktopStartup.SetEnabled(root, payload, entries, false);
          Check(!DesktopStartup.IsEnabled(root, entries) && (string)entries.GetValue("OtherApp") == "untouched",
            "Disabling startup removes only Babagan's entry.");
        }
      } finally { Registry.CurrentUser.DeleteSubKey(registryPath, false); }
    }

    static void CheckWindowLifetime() {
      using (var window = new Form { Icon = SystemIcons.Application, Opacity = 0 })
      using (var tray = new DesktopTray(window)) {
        window.FormClosing += (_, e) => tray.HideOnUserClosing(e);
        Check(!window.Visible, "Starting in the tray leaves the meeting window hidden.");
        tray.ShowWindow();
        Check(window.Visible, "Open shows the main window.");
        var normalBounds = window.Bounds;
        var originalHandle = window.Handle;
        SystemCommand(window, 0xf020); // SC_MINIMIZE, used by the native caption.
        Application.DoEvents();
        Check(window.Visible && window.ShowInTaskbar && IsIconic(originalHandle), "System minimize leaves the window available in the taskbar.");
        SystemCommand(window, 0xf120); // SC_RESTORE, also sent by the taskbar.
        Application.DoEvents();
        Check(window.Visible && window.WindowState == FormWindowState.Normal && window.Bounds == normalBounds && window.Handle == originalHandle,
          "System restore reuses the normal window and its original bounds.");

        window.WindowState = FormWindowState.Maximized;
        // Custom caption controls set WindowState directly.
        window.WindowState = FormWindowState.Minimized;
        Application.DoEvents();
        Check(window.Visible && window.ShowInTaskbar && IsIconic(originalHandle), "Custom minimize leaves the maximized window available in the taskbar.");
        SystemCommand(window, 0xf120);
        Check(window.WindowState == FormWindowState.Maximized, "System restore returns a previously maximized window to maximized.");

        SystemCommand(window, 0xf060); // SC_CLOSE, used by the native caption and system menu.
        Check(!window.Visible && !window.IsDisposed, "System close keeps the same window alive in the tray.");
        tray.ShowWindow();
        Check(window.Visible && window.WindowState == FormWindowState.Maximized && window.Handle == originalHandle,
          "The tray reopens the same maximized window.");

        window.WindowState = FormWindowState.Minimized;
        window.Close();
        Check(!window.Visible && !window.IsDisposed, "Closing a minimized window hides it to the tray.");
        tray.ShowWindow();
        Check(window.Visible && window.WindowState == FormWindowState.Maximized && window.Handle == originalHandle,
          "Closing from the taskbar still allows the tray to restore the previous placement.");
        var shutdown = new FormClosingEventArgs(CloseReason.WindowsShutDown, false);
        Check(!tray.HideOnUserClosing(shutdown) && !shutdown.Cancel, "Windows sign-out and shutdown must be allowed to close.");
        tray.Exit();
        Check(window.IsDisposed, "Explicit tray exit really closes the form.");
      }
    }

    static void SystemCommand(Form window, int command) { SendMessage(window.Handle, 0x0112, new IntPtr(command), IntPtr.Zero); }
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);

    static void Check(bool condition, string message) {
      if (condition) return;
      Console.Error.WriteLine(message);
      throw new InvalidOperationException(message);
    }
  }
}
