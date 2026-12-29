using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Babagan {
  internal sealed class DesktopTray : IDisposable {
    const int SwRestore = 9;
    readonly Form window;
    readonly NotifyIcon icon;
    internal NotifyIcon StatusIcon { get { return icon; } }
    readonly ContextMenuStrip menu = new ContextMenuStrip();
    readonly ToolStripMenuItem startup = new ToolStripMenuItem("开机自启");
    bool restoringWindow;
    bool exiting;

    internal DesktopTray(Form window) {
      this.window = window;
      menu.Items.Add("打开 Babagan", null, (_, e) => ShowWindow());
      menu.Items.Add(startup);
      menu.Items.Add("关于 Babagan", null, (_, e) => MessageBox.Show(
        "Babagan Windows 客户端  " + Package.Version + "\n\n安装位置\n" + Package.Root +
        "\n\n关闭窗口后，客户端会留在托盘。可在托盘菜单中退出或卸载。", "关于 Babagan", MessageBoxButtons.OK, MessageBoxIcon.Information));
      menu.Items.Add(new ToolStripSeparator());
      menu.Items.Add("卸载 Babagan…", null, (_, e) => {
        try {
          using (Process.Start(new ProcessStartInfo(Package.Child(Package.Root, DesktopIntegration.Uninstaller)) {
            UseShellExecute = false, WorkingDirectory = Path.GetTempPath()
          })) {}
        } catch {
          MessageBox.Show("无法打开卸载程序。请重新运行新版安装器，选择「卸载客户端」。", "Babagan", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
      });
      menu.Items.Add("退出 Babagan", null, (_, e) => Exit());
      menu.Opening += (_, e) => RefreshStartup();
      startup.Click += (_, e) => ToggleStartup();
      icon = new NotifyIcon { Icon = window.Icon ?? SystemIcons.Application, Text = "Babagan 客户端", ContextMenuStrip = menu, Visible = true };
      icon.MouseDoubleClick += (_, e) => { if (e.Button == MouseButtons.Left) ShowWindow(); };
    }

    internal void ShowWindow() {
      if (restoringWindow) return;
      restoringWindow = true;
      try {
        // Show the hidden form before restoring its native placement, including maximized state.
        window.Show();
        if (window.WindowState == FormWindowState.Minimized) ShowWindow(window.Handle, SwRestore);
        window.Activate();
      } finally { restoringWindow = false; }
    }

    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr handle, int command);

    internal bool HideOnUserClosing(FormClosingEventArgs e) {
      if (e.CloseReason != CloseReason.UserClosing || exiting) return false;
      e.Cancel = true;
      window.Hide();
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
      icon.Dispose();
      menu.Dispose();
    }
  }
}
