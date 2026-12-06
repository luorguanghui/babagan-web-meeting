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
