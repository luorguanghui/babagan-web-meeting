using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Babagan {
  internal static class DesktopTrayTests {
    [STAThread] static int Main(string[] args) {
      Application.EnableVisualStyles();
      CheckStartup(Path.GetFullPath(args[0]));
      CheckWindowLifetime();
      Console.WriteLine("Desktop startup registration and tray window lifecycle passed.");
      return 0;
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
        tray.ShowWindow();
        Check(window.Visible, "Open shows the main window.");
        var normalBounds = window.Bounds;
        var originalHandle = window.Handle;
        window.WindowState = FormWindowState.Minimized;
        Application.DoEvents();
        Check(!window.Visible && !window.IsDisposed, "A normal window minimizes to the tray.");
        tray.ShowWindow();
        Application.DoEvents();
        Check(window.Visible && window.WindowState == FormWindowState.Normal && window.Bounds == normalBounds && window.Handle == originalHandle,
          "The first tray reopen restores the existing normal window to its original bounds.");

        window.WindowState = FormWindowState.Maximized;
        window.WindowState = FormWindowState.Minimized;
        Application.DoEvents();
        Check(!window.Visible && !window.IsDisposed, "Minimize sends the main window to the tray.");
        tray.ShowWindow();
        Check(window.Visible && window.WindowState == FormWindowState.Maximized, "The tray restores the previous window state.");

        window.Close();
        Check(!window.Visible && !window.IsDisposed, "Clicking Close keeps the same window alive in the tray.");
        var shutdown = new FormClosingEventArgs(CloseReason.WindowsShutDown, false);
        Check(!tray.HideOnUserClosing(shutdown) && !shutdown.Cancel, "Windows sign-out and shutdown must be allowed to close.");
        tray.Exit();
        Check(window.IsDisposed, "Explicit tray exit really closes the form.");
      }
    }

    static void Check(bool condition, string message) {
      if (condition) return;
      Console.Error.WriteLine(message);
      throw new InvalidOperationException(message);
    }
  }
}
