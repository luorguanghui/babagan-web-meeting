using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Babagan {
  internal static class DesktopInstaller {
    const string ExitBeforeInstall = "请先退出 Babagan 客户端。托盘中的客户端可以通过右键菜单退出。";
    [STAThread] static int Main(string[] args) {
      if (args.Length == 3 && args[0] == "--verify-package") {
        try { Task.Run(() => Install(Path.GetFullPath(args[1]), Path.GetFullPath(args[2]), new Progress<string>(), CancellationToken.None)).GetAwaiter().GetResult(); return 0; }
        catch (Exception error) { Directory.CreateDirectory(args[1]); File.WriteAllText(Path.Combine(args[1], "verify-error.txt"), error.ToString()); return 1; }
      }
      Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false); Application.Run(new SetupWindow()); return 0;
    }
    internal static bool Running() { try { using (var running = Mutex.OpenExisting(Package.MutexName)) return true; } catch (WaitHandleCannotBeOpenedException) { return false; } }
    internal static async Task<string> Install(string root, string cache, IProgress<string> progress, CancellationToken token) {
      if (!Environment.Is64BitOperatingSystem) throw new IOException("需要64位 Windows 10 或更新系统。");
      if (Running()) throw new IOException(ExitBeforeInstall);
      Directory.CreateDirectory(root); Directory.CreateDirectory(cache);
      var stage = Package.Child(root, "stage-" + Guid.NewGuid().ToString("N")); Directory.CreateDirectory(stage);
      try {
        progress.Report("正在准备 Babagan 桌面客户端…");
        using (var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("client.zip")) Package.Extract(payload, stage);
        ClientUpdater.ValidatePayload(stage);
        var receipt = Package.Json().Deserialize<InstalledReceipt>(File.ReadAllText(Package.Child(stage, "release.json")));
        if (receipt == null || receipt.version != Package.Version || receipt.sequence < 1) throw new InvalidDataException("安装包版本无效。");
        var old = VersionStore.Read(root);
        if (old != null && System.Version.Parse(old.version) > System.Version.Parse(Package.Version)) throw new InvalidOperationException("已安装更新版本；请使用新版安装器。");
        await InstallRuntime.Ensure(stage, root, cache, progress, token);
        progress.Report("正在检查客户端与原生共享组件…"); await ClientUpdater.Smoke(stage, Package.Version, token);
        token.ThrowIfCancellationRequested(); if (Running()) throw new IOException(ExitBeforeInstall);
        var relative = "versions/" + Package.Version + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
        Directory.CreateDirectory(Package.Child(root, "versions")); Directory.Move(stage, Package.Child(root, relative));
        var launcher = Package.Child(root, "Babagan.exe");
        if (!File.Exists(launcher)) File.Copy(Package.Child(root, relative + "/Babagan.exe"), launcher);
        Package.AtomicJson(Package.Child(root, "current.json"), new InstalledVersion { current = relative, previous = old == null ? null : old.current, version = Package.Version, sequence = Math.Max(receipt.sequence, old == null ? 0 : old.sequence), pendingHealth = true });
        return launcher;
      } finally { Package.RemoveStage(stage, root); }
    }
  }
  internal sealed class SetupWindow : Form {
    readonly Label status; readonly Button install; readonly CheckBox installService, allowWebRtcUdp; readonly CancellationTokenSource cancel = new CancellationTokenSource(); bool busy; string executable;
    internal SetupWindow() {
      Text = "安装 Babagan 客户端"; ClientSize = new Size(560, 426); StartPosition = FormStartPosition.CenterScreen; FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false;
      BackColor = ColorTranslator.FromHtml("#fff7ed"); ForeColor = ColorTranslator.FromHtml("#4b2d1e"); Font = new Font("Microsoft YaHei UI", 10); Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
      var title = new Label { Text = "在桌面相聚", Location = new Point(30, 26), Size = new Size(480, 45), Font = new Font(Font.FontFamily, 22, FontStyle.Bold) };
      var detail = new Label { Text = "独立会议窗口 · 原生高质量共享 · 自动更新\n\n客户端安装在当前用户目录；兼容的 Node.js、FFmpeg 和 WebView2 会直接复用。\n缺少的组件只从 Babagan 服务下载并校验。", Location = new Point(32, 84), Size = new Size(496, 108) };
      installService = new CheckBox { Text = "同时安装高权限远控服务（支持远程查看/点击 UAC 弹窗及操作管理员窗口，需一次管理员确认）", Location = new Point(32, 198), Size = new Size(496, 44), Checked = true };
      allowWebRtcUdp = new CheckBox { Text = "允许 Babagan 的 WebRTC UDP 直连（Windows 防火墙仅放行专用端口）", Location = new Point(32, 247), Size = new Size(496, 36), Checked = true };
      installService.CheckedChanged += (_, e) => allowWebRtcUdp.Enabled = installService.Checked && !busy;
      status = new Label { Text = "已安装运行依赖的电脑通常只需下载客户端。", Location = new Point(32, 289), Size = new Size(496, 64) };
      install = new Button { Text = "安装客户端", Location = new Point(310, 361), Size = new Size(215, 38), BackColor = ColorTranslator.FromHtml("#f4ad6b"), ForeColor = ColorTranslator.FromHtml("#3d2417"), FlatStyle = FlatStyle.Flat };
      install.Click += async (_, e) => {
        if (executable != null) { Process.Start(new ProcessStartInfo(executable) { UseShellExecute = true }); Close(); return; }
        bool first;
        using (var gate = new Mutex(true, Package.MutexName + ".install", out first)) {
          if (!first) { MessageBox.Show("另一个客户端安装器正在运行。", "Babagan"); return; }
          busy = true; install.Enabled = false; installService.Enabled = false; allowWebRtcUdp.Enabled = false;
          try {
            var installed = await DesktopInstaller.Install(Package.Root, Package.Child(Package.Root, "downloads"), new Progress<string>(text => { if (!IsDisposed) status.Text = text; }), cancel.Token);
            foreach (var folder in ShellIdentity.ShortcutFolders()) {
              if (Path.IsPathRooted(folder)) ShellIdentity.WriteShortcut(installed, folder);
            }
            bool serviceReady = false;
            if (installService.Checked) {
              var current = VersionStore.Read(Package.Root);
              if (current != null) {
                if (!IsDisposed) status.Text = "正在安装高权限远控服务（请在系统弹窗中确认）…";
                var versionDir = Package.Child(Package.Root, current.current);
                bool directUdp = allowWebRtcUdp.Checked;
                serviceReady = await Task.Run(() => PrivilegedHost.InstallOrUpgradeServiceElevated(versionDir, directUdp));
              }
            }
            executable = installed;
            status.Text = serviceReady
              ? "安装完成，高权限远控服务已就绪。" + (allowWebRtcUdp.Checked
                ? (File.Exists(Path.Combine(PrivilegedProtocol.ServiceInstallDir, Package.WebRtcUdpConsentFile))
                  ? "WebRTC UDP 直连权限已启用。" : "本机未能启用 WebRTC UDP 直连权限。") : "")
              : (installService.Checked
                ? "客户端安装完成（未启用高权限远控服务，可随时在客户端底部状态栏启用）。"
                : "安装完成。客户端会在空闲时自动安装更新并重启。");
            install.Text = "打开 Babagan";
          } catch (OperationCanceledException) { status.Text = "安装已取消。"; }
          catch (Exception error) { status.Text = "安装未完成，可以重试。"; MessageBox.Show(error.Message, "Babagan", MessageBoxButtons.OK, MessageBoxIcon.Error); }
          finally { busy = false; install.Enabled = true; installService.Enabled = executable == null; allowWebRtcUdp.Enabled = executable == null && installService.Checked; gate.ReleaseMutex(); if (cancel.IsCancellationRequested) Close(); }
        }
      };
      FormClosing += (_, e) => { if (busy) { e.Cancel = true; cancel.Cancel(); status.Text = "正在取消下载并清理…"; } };
      Controls.AddRange(new Control[] { title, detail, installService, allowWebRtcUdp, status, install });
    }
  }
}
