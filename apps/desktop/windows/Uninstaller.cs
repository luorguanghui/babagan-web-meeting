using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Babagan {
  internal static class DesktopUninstaller {
    [STAThread] static int Main() {
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      try {
        // Windows locks the running image. Only the interactive copy outside
        // the installation can remove it. No arguments can select a target.
        if (Application.ExecutablePath.StartsWith(Package.Root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) {
          var tempRoot = Path.GetTempPath();
          if (tempRoot.StartsWith(Package.Root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new IOException("临时文件夹不能放在客户端目录中。");
          var temp = Path.Combine(tempRoot, "Babagan.Uninstall-" + Guid.NewGuid().ToString("N") + ".exe");
          File.Copy(Application.ExecutablePath, temp);
          using (Process.Start(new ProcessStartInfo(temp) { UseShellExecute = false, WorkingDirectory = Path.GetTempPath() })) {}
          return 0;
        }
        using (var window = new UninstallWindow()) return window.ShowDialog() == DialogResult.OK ? 0 : 1;
      } catch (Exception error) {
        MessageBox.Show(error.Message, "无法卸载 Babagan", MessageBoxButtons.OK, MessageBoxIcon.Error);
        return 1;
      }
    }

    static bool Acquire(Mutex gate, int timeout) {
      try { return gate.WaitOne(timeout); } catch (AbandonedMutexException) { return true; }
    }

    static void ExitIdleClient() {
      try {
        using (var client = Mutex.OpenExisting(Package.MutexName))
        using (var request = EventWaitHandle.OpenExisting(Package.MutexName + ".uninstall")) {
          request.Set();
          if (Acquire(client, 8000)) { client.ReleaseMutex(); return; }
          request.Reset();
        }
      } catch (WaitHandleCannotBeOpenedException) {
        if (!Running()) return;
      }
      throw new IOException("请先结束会议、共享或远控，再右键单击托盘图标，选择「退出 Babagan」后重试。");
    }

    internal static bool Running() {
      try { using (Mutex.OpenExisting(Package.MutexName)) return true; }
      catch (WaitHandleCannotBeOpenedException) { return false; }
    }

    internal static void Run(bool removeData, bool removeService) {
      using (var launch = new Mutex(false, Package.MutexName + ".bootstrap"))
      using (var install = new Mutex(false, Package.MutexName + ".install")) {
        const string busy = "客户端正在启动、安装或更新，请稍后重试。";
        if (!Acquire(launch, 0)) throw new IOException(busy);
        try {
          if (!Acquire(install, 0)) throw new IOException(busy);
          try {
            ExitIdleClient();
            Remove(Package.Root, Registry.CurrentUser, ShellIdentity.Desktop, ShellIdentity.Programs, removeData,
              removeService ? (Func<bool>)RemoveService : null);
          } finally { install.ReleaseMutex(); }
        } finally { launch.ReleaseMutex(); }
      }
    }

    static bool RemoveService() {
      if (!ServicePresent()) return true;
      var current = VersionStore.Read(Package.Root);
      return current != null && PrivilegedHost.UninstallServiceElevated(Package.Child(Package.Root, current.current));
    }

    internal static bool ServicePresent() {
      return PrivilegedHost.QueryServiceStatus().Installed || Directory.Exists(PrivilegedProtocol.ServiceInstallDir);
    }

    internal static void Remove(string root, RegistryKey user, string desktop, string programs, bool removeData, Func<bool> removeService) {
      var tool = Package.Child(root, DesktopIntegration.Uninstaller);
      var launcher = Package.Child(root, "Babagan.exe");
      if (!File.Exists(tool) && !File.Exists(launcher)) throw new IOException("当前用户没有安装 Babagan 客户端。");
      // Keep the signed payload and all retry entry points until UAC succeeds.
      if (removeService != null && !removeService())
        throw new IOException("高权限远控服务未能卸载。请确认管理员提示后重试，或取消勾选以保留服务。");

      if (removeData) {
        foreach (var name in new[] { "webview-profile", "personal-devices", "logs" })
          RemoveTree(Package.Child(root, name));
      }
      foreach (var name in new[] { "downloads", "runtime" }) RemoveTree(Package.Child(root, name));
      foreach (var name in new[] { "retired", "versions" }) {
        var parent = Package.Child(root, name);
        if (!Directory.Exists(parent)) continue;
        foreach (var path in Directory.GetDirectories(parent)) {
          var version = Path.GetFileName(path);
          if (VersionStore.IsVersionDirectory("versions/" + version)) RemoveTree(Package.Child(parent, version));
        }
        DeleteIfEmpty(parent);
      }
      foreach (var path in Directory.GetDirectories(root)) {
        var name = Path.GetFileName(path);
        if (Regex.IsMatch(name, @"\Astage-[a-f0-9]{32}\z")) RemoveTree(Package.Child(root, name));
      }
      foreach (var name in new[] { "current.json", "pending.json", "failed-update.json", "service-update-attempt.json" })
        File.Delete(Package.Child(root, name));
      File.Delete(Package.Child(root, DesktopStartup.LauncherName));
      File.Delete(launcher);
      DesktopIntegration.Unregister(root, user, desktop, programs);
      DeleteIfEmpty(root);
    }

    static void DeleteIfEmpty(string directory) {
      if (Directory.GetFileSystemEntries(directory).Length == 0) Directory.Delete(directory);
    }

    static void RemoveTree(string path) {
      if (!Directory.Exists(path)) return;
      foreach (var entry in new DirectoryInfo(path).GetFileSystemInfos()) {
        if ((entry.Attributes & FileAttributes.ReparsePoint) != 0)
          throw new InvalidDataException("目录中存在链接，已停止清理。请检查 " + entry.FullName);
        if ((entry.Attributes & FileAttributes.Directory) != 0) RemoveTree(entry.FullName);
        else {
          // WebView2 and the client can still be releasing files after the
          // application mutex is released. Do not kill unrelated processes.
          for (int attempt = 0; ; attempt++) {
            try { entry.Delete(); break; }
            catch (IOException) { if (attempt >= 8) throw; Thread.Sleep(250); }
          }
        }
      }
      Directory.Delete(path);
    }
  }

  internal sealed class UninstallWindow : Form {
    readonly CheckBox data, service;
    readonly Button remove, cancel;
    readonly Label status;
    bool busy;

    internal UninstallWindow() {
      Text = "卸载 Babagan 客户端";
      Font = new Font("Microsoft YaHei UI", 10);
      Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
      StartPosition = FormStartPosition.CenterScreen;
      FormBorderStyle = FormBorderStyle.FixedDialog;
      MaximizeBox = MinimizeBox = false;
      ClientSize = new Size(550, 340);
      var title = new Label { Text = "卸载 Babagan 客户端？", Font = new Font(Font, FontStyle.Bold),
        Location = new Point(26, 22), Size = new Size(500, 26) };
      var detail = new Label { Text = "将退出空闲的客户端，移除当前用户的程序、快捷方式和开机自启。\n不影响系统运行库、单独安装的原生共享组件或服务器上的账号。",
        Location = new Point(26, 56), Size = new Size(500, 54) };
      data = new CheckBox { Text = "同时删除本机登录状态、缓存、日志和个人设备授权（不可恢复）",
        Location = new Point(28, 112), Size = new Size(496, 44) };
      bool installed = DesktopUninstaller.ServicePresent();
      service = new CheckBox { Text = "同时移除高权限远控服务及其防火墙规则\n需要管理员确认，会影响这台电脑上的所有 Windows 用户。",
        Location = new Point(28, 164), Size = new Size(496, 52), Checked = installed, Visible = installed };
      status = new Label { Text = "如正在开会、共享或远控，请先结束会话。", Location = new Point(26, 230), Size = new Size(500, 42) };
      remove = new Button { Text = "卸载", Location = new Point(296, 280), Size = new Size(106, 36) };
      cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Location = new Point(414, 280), Size = new Size(106, 36) };
      CancelButton = AcceptButton = cancel;
      remove.Click += async (_, e) => {
        bool clear = data.Checked, revoke = service.Checked;
        busy = true;
        data.Enabled = service.Enabled = remove.Enabled = cancel.Enabled = false;
        status.Text = revoke ? "正在卸载，请在 Windows 提示时确认管理员权限…" : "正在卸载…";
        try {
          await Task.Run(() => DesktopUninstaller.Run(clear, revoke));
          busy = false;
          MessageBox.Show(this, "已卸载 Babagan 客户端。" + (!clear ? "\n本机数据已保留。" : "") +
            (installed && !revoke ? "\n已保留高权限远控服务。" : ""), Text, MessageBoxButtons.OK, MessageBoxIcon.Information);
          DialogResult = DialogResult.OK;
        } catch (Exception error) {
          busy = false;
          data.Enabled = service.Enabled = remove.Enabled = cancel.Enabled = true;
          status.Text = "卸载未完成，请重试。";
          MessageBox.Show(this, error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
      };
      FormClosing += (_, e) => { if (busy) e.Cancel = true; };
      Controls.AddRange(new Control[] { title, detail, data, service, status, cancel, remove });
    }
  }
}
