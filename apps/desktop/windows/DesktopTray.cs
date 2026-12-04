using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Babagan {
  internal static class DesktopStartup {
    internal const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    internal const string EntryName = "Babagan.Meeting.Desktop";
    const string LauncherName = "Babagan.Startup.exe";

    static string LaunchCommand(string launcher) {
      return Package.Quote(launcher) + " " + Package.StartInTrayArgument;
    }

    internal static bool IsEnabled(string root, RegistryKey entries) {
      var launcher = Package.Child(root, LauncherName);
      return entries != null && File.Exists(launcher)
        && String.Equals(entries.GetValue(EntryName) as string, LaunchCommand(launcher), StringComparison.OrdinalIgnoreCase);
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
      var source = Package.Child(versionDirectory, "Babagan.exe");
      if (!File.Exists(launcher) || Package.Hash(launcher) != Package.Hash(source)) {
        var staging = launcher + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
          File.Copy(source, staging);
          if (File.Exists(launcher)) File.Replace(staging, launcher, null);
          else File.Move(staging, launcher);
        } finally { if (File.Exists(staging)) File.Delete(staging); }
      }
      entries.SetValue(EntryName, command, RegistryValueKind.String);
    }
  }

  internal sealed class DesktopTray : IDisposable {
    readonly Form window;
    readonly NotifyIcon icon;
    readonly ContextMenuStrip menu = new ContextMenuStrip();
    readonly ToolStripMenuItem startup = new ToolStripMenuItem("开机自启");
    FormWindowState restoreState = FormWindowState.Normal;
    bool restoringWindow;
    bool exiting;

    internal DesktopTray(Form window) {
      this.window = window;
      menu.Items.Add("打开 Babagan", null, (_, e) => ShowWindow());
      menu.Items.Add(startup);
      menu.Items.Add(new ToolStripSeparator());
      menu.Items.Add("退出 Babagan", null, (_, e) => Exit());
      menu.Opening += (_, e) => RefreshStartup();
      startup.Click += (_, e) => ToggleStartup();
      icon = new NotifyIcon { Icon = window.Icon ?? SystemIcons.Application, Text = "Babagan 客户端", ContextMenuStrip = menu, Visible = true };
      icon.MouseDoubleClick += (_, e) => { if (e.Button == MouseButtons.Left) ShowWindow(); };
      window.Resize += OnResize;
    }

    internal void ShowWindow() {
      if (restoringWindow) return;
      restoringWindow = true;
      try {
        // A hidden form can retain its native minimized placement. Show it before
        // changing WindowState so WinForms applies the restore to the real window.
        window.Show();
        if (window.WindowState == FormWindowState.Minimized) window.WindowState = restoreState;
        window.Activate();
      } finally { restoringWindow = false; }
    }

    internal void HideToTray() { window.Hide(); }

    void OnResize(object sender, EventArgs e) {
      if (restoringWindow) return;
      if (window.WindowState != FormWindowState.Minimized) restoreState = window.WindowState;
      else if (window.Visible) HideToTray();
    }

    internal bool HideOnUserClosing(FormClosingEventArgs e) {
      if (e.CloseReason != CloseReason.UserClosing || exiting) return false;
      e.Cancel = true;
      HideToTray();
      return true;
    }

    internal void Exit() {
      exiting = true;
      try { window.Close(); }
      finally { exiting = false; }
    }

    void RefreshStartup() {
      try {
        using (var entries = Registry.CurrentUser.OpenSubKey(DesktopStartup.RunKey))
          startup.Checked = DesktopStartup.IsEnabled(Package.Root, entries);
        startup.Enabled = File.Exists(Package.Child(Package.Root, "Babagan.exe"));
      } catch { startup.Enabled = false; }
    }

    void ToggleStartup() {
      try {
        using (var entries = Registry.CurrentUser.CreateSubKey(DesktopStartup.RunKey)) {
          var enabled = !DesktopStartup.IsEnabled(Package.Root, entries);
          DesktopStartup.SetEnabled(Package.Root, AppDomain.CurrentDomain.BaseDirectory, entries, enabled);
          startup.Checked = enabled;
        }
      } catch {
        MessageBox.Show("暂时无法更改开机自启设置。", "Babagan", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        RefreshStartup();
      }
    }

    public void Dispose() {
      window.Resize -= OnResize;
      icon.Dispose();
      menu.Dispose();
    }
  }
}
