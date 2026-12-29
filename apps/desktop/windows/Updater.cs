using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  internal sealed class ClientUpdateState {
    public string state, status, message, phase;
    public long updateRevision;
    public long? downloadedBytes, totalBytes;
  }
  internal sealed class ClientUpdater {
    readonly string root, currentDirectory;
    readonly Func<bool> busy;
    readonly Action<string, string> changed;
    readonly Func<CancellationToken, Task<bool>> restart;
    bool checking, restarting;
    DateTime retryRestartAt;
    CancellationTokenSource downloading;
    internal ClientUpdateState State { get; private set; }
    internal ClientUpdater(string installationRoot, string directory, Func<bool> isBusy, Action<string, string> stateChanged, Func<CancellationToken, Task<bool>> restartClient) {
      root = installationRoot; currentDirectory = directory; busy = isBusy; changed = stateChanged; restart = restartClient;
      State = new ClientUpdateState { state = "current", status = "current" };
    }
    void Change(string state, string text, DownloadProgress progress = null) {
      State = new ClientUpdateState { state = state, status = state, message = text, updateRevision = State.updateRevision + 1,
        phase = progress != null ? progress.phase : state == "installing" ? "installing" : null,
        downloadedBytes = progress != null ? (long?)progress.downloadedBytes : null, totalBytes = progress != null ? (long?)progress.totalBytes : null };
      changed(state, text);
    }
    internal async Task Check(CancellationToken token) {
      if (checking) return; checking = true;
      try {
        token.ThrowIfCancellationRequested();
        await PruneAfterLaunch(token);
        if (await TryActivate(token)) return;
        Change("checking", "正在检查更新…"); UpdateKey key;
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("update-key.json")) using (var reader = new StreamReader(stream)) key = Package.Json().Deserialize<UpdateKey>(reader.ReadToEnd());
        var release = ReleaseVerifier.Verify(await Downloads.Manifest(Package.FeedUrl, token), key);
        token.ThrowIfCancellationRequested();
        await Task.Run(() => InstallationCleanup.PruneDownloads(root, currentDirectory, release, token), token);
        var installed = VersionStore.Read(root); long sequence = installed == null ? 1 : installed.sequence;
        if (release.sequence <= sequence || System.Version.Parse(release.version) <= System.Version.Parse(Package.Version)) { Change("current", "已是最新版本"); return; }
        if (busy()) { Change("available", "新版本可用，将在当前会话结束后下载。"); return; }
        Change("downloading", "发现新版本，正在后台下载…", new DownloadProgress(0, release.artifact.bytes, "downloading"));
        downloading = CancellationTokenSource.CreateLinkedTokenSource(token); var downloadToken = downloading.Token;
        var zip = await Downloads.Get(release.artifact.url, release.artifact.sha256, release.artifact.bytes, Package.Child(root, "downloads"), new Progress<string>(_ => {}), downloadToken, progress => {
          downloadToken.ThrowIfCancellationRequested();
          if (busy()) { downloading.Cancel(); downloadToken.ThrowIfCancellationRequested(); }
          Change("downloading", progress.phase == "verifying" ? "正在验证更新…" : "发现新版本，正在后台下载…", progress);
        }, physicalOnly: true);
        downloadToken.ThrowIfCancellationRequested();
        var stage = Package.Child(root, "stage-" + Guid.NewGuid().ToString("N")); Directory.CreateDirectory(stage);
        try {
          using (var stream = File.OpenRead(zip)) Package.Extract(stream, stage);
          ValidatePayload(stage, release.version); ValidateReceipt(stage, release.version, release.sequence);
          RuntimeDependencies.Save(stage, RuntimeDependencies.Load(currentDirectory));
          // A helper-only smoke check cannot steal the WebView profile or start capture.
          await Smoke(stage, release.version, downloadToken); downloadToken.ThrowIfCancellationRequested();
          var relative = "versions/" + release.version + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
          Directory.CreateDirectory(Package.Child(root, "versions")); Directory.Move(stage, Package.Child(root, relative));
          Package.AtomicJson(Package.Child(root, "pending.json"), new PendingUpdate { relative = relative, version = release.version, sequence = release.sequence });
          InstallationCleanup.DiscardArchive(root, release.artifact.sha256);
          await TryActivate(token);
        } finally { Package.RemoveStage(stage, root); }
      } catch (OperationCanceledException) { if (!token.IsCancellationRequested) Change("available", "新版本可用，将在当前会话结束后下载。"); }
      catch (PhysicalUpdateUnavailable error) { if (!token.IsCancellationRequested) Change("error", error.Message); }
      catch { if (!token.IsCancellationRequested) Change("error", "暂时无法更新，稍后会自动重试。"); }
      finally { if (downloading != null) { downloading.Dispose(); downloading = null; } checking = false; }
    }
    async Task PruneAfterLaunch(CancellationToken token) {
      // The installed launcher records health just after the running client signals readiness.
      for (int attempt = 0; attempt < 15; attempt++) {
        if (await Task.Run(() => InstallationCleanup.PruneVersions(root, currentDirectory, token), token)) return;
        await Task.Delay(100, token);
      }
    }
    internal void ActivityChanged() {
      if (busy() && downloading != null && !downloading.IsCancellationRequested && !restarting) {
        downloading.Cancel();
        Change("available", "新版本可用，将在当前会话结束后下载。");
      }
    }
    internal async Task<bool> TryActivate(CancellationToken token) {
      if (token.IsCancellationRequested || restarting) return true;
      try {
        if (!File.Exists(Package.Child(root, "pending.json"))) return false;
        if (busy() || restart == null) {
          if (State.state != "ready") Change("ready", "更新已准备好，将在当前会话结束后安装。");
          return true;
        }
        if (DateTime.UtcNow < retryRestartAt) return true;
        restarting = true;
        Change("installing", "正在安装更新…");
        if (!await restart(token) && !token.IsCancellationRequested) {
          if (busy()) Change("ready", "更新已准备好，将在当前会话结束后安装。");
          else {
            retryRestartAt = DateTime.UtcNow.AddSeconds(15);
            Change("error", "暂时无法重启客户端，稍后会自动重试。");
          }
        }
      } catch (Exception) {
        if (!token.IsCancellationRequested) {
          retryRestartAt = DateTime.UtcNow.AddSeconds(15);
          Change("error", "更新准备失败，稍后会自动重试。");
        }
      } finally { restarting = false; }
      return true;
    }
    internal static void ValidatePayload(string stage, string version = Package.Version) {
      if (Version.Parse(version) >= new Version(0, 1, 108) && !File.Exists(Package.Child(stage, "Babagan.Uninstall.exe")))
        throw new InvalidDataException("客户端安装包缺少卸载程序。");
      foreach (var file in new[] { "Babagan.Client.exe", "Babagan.exe", "Babagan.Service.exe", "Babagan.Agent.exe", "Babagan.SecureCapture.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll", "apps/native-capture/dist/desktop-host.js" })
        if (!File.Exists(Package.Child(stage, file))) throw new InvalidDataException("客户端安装包不完整。");
    }
    internal static void ValidateReceipt(string stage, string expectedVersion, long expectedSequence) {
      InstalledReceipt.Validate(stage, expectedVersion, expectedSequence);
    }
    internal static void ValidateSmokeReport(string report, string expectedVersion) {
      if (report == null || report.Length > 4096) throw new InvalidDataException("客户端启动检查报告无效。");
      var value = Package.Json().Deserialize<System.Collections.Generic.Dictionary<string, object>>(report);
      object ready, version, captureStarted;
      if (value == null || !value.TryGetValue("ready", out ready) || !(ready is bool) || !(bool)ready
        || !value.TryGetValue("version", out version) || !(version is string) || (string)version != expectedVersion
        || !value.TryGetValue("captureStarted", out captureStarted) || !(captureStarted is bool) || (bool)captureStarted)
        throw new InvalidDataException("客户端实际版本或启动检查结果不符合预期。");
    }
    internal static async Task Smoke(string stage, string expectedVersion, CancellationToken token) {
      var report = Package.Child(stage, "smoke-" + Guid.NewGuid().ToString("N") + ".json");
      try {
        using (var process = Process.Start(new ProcessStartInfo(Package.Child(stage, "Babagan.Client.exe"), "--smoke-test " + Package.Quote(report)) { UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden, WorkingDirectory = stage })) {
          using (token.Register(() => { try { if (!process.HasExited) process.Kill(); } catch (InvalidOperationException) {} })) {
            bool ended = await Task.Run(() => process.WaitForExit(30000));
            if (!ended) { process.Kill(); throw new IOException("客户端启动检查超时。"); }
            token.ThrowIfCancellationRequested();
            if (process.ExitCode != 0 || !File.Exists(report) || new FileInfo(report).Length > 4096) throw new IOException("客户端启动检查失败。");
            ValidateSmokeReport(File.ReadAllText(report), expectedVersion);
          }
        }
      } finally { if (File.Exists(report)) File.Delete(report); }
    }
  }

  internal static class InstallationCleanup {
    const string Retired = "retired";
    static readonly Regex DownloadName = new Regex(@"\A[a-f0-9]{64}(?:\.bin|\.[a-f0-9]{32}\.part)\z");

    internal static bool PruneVersions(string root, string runningDirectory, CancellationToken token) {
      return WithHealthyInstall(root, runningDirectory, installed => {
        token.ThrowIfCancellationRequested();
        var runtime = RuntimeDependencies.Load(runningDirectory);
        var retired = Package.Child(root, Retired);
        if (Directory.Exists(retired)) RemoveRetired(retired, token);
        var versions = Package.Child(root, "versions");
        foreach (var directory in Directory.EnumerateDirectories(versions)) {
          token.ThrowIfCancellationRequested();
          string name = Path.GetFileName(directory), relative = "versions/" + name;
          if (!VersionStore.IsVersionDirectory(relative) || relative == installed.current
            || IsWithin(directory, runtime.node) || IsWithin(directory, runtime.ffmpeg)) continue;
          TryMaintenance(() => {
            var path = Package.Child(root, relative);
            var receiptPath = Package.Child(path, "release.json");
            if (!File.Exists(Package.Child(path, "Babagan.Client.exe")) || !File.Exists(receiptPath)
              || new FileInfo(receiptPath).Length > 4096) return;
            var receipt = Package.Json().Deserialize<InstalledReceipt>(File.ReadAllText(receiptPath));
            if (receipt == null || receipt.sequence < 1 || receipt.sequence > installed.sequence
              || receipt.version != name.Substring(0, name.LastIndexOf('-')) || !IsOrdinaryTree(path, token)) return;
            Directory.CreateDirectory(retired);
            var retiredPath = Package.Child(retired, name);
            Directory.Move(path, retiredPath);
            RemoveVersionTree(retiredPath, token);
          });
        }
        if (installed.previous != null && !Directory.Exists(Package.Child(root, installed.previous))) {
          installed.previous = null;
          Package.AtomicJson(Package.Child(root, "current.json"), installed);
        }
      });
    }

    internal static void PruneDownloads(string root, string runningDirectory, ClientRelease release, CancellationToken token) {
      WithHealthyInstall(root, runningDirectory, installed => {
        var downloads = Package.Child(root, "downloads");
        if (!Directory.Exists(downloads)) return;
        var keep = release.sequence > installed.sequence && Version.Parse(release.version) > Version.Parse(installed.version)
          ? release.artifact.sha256 + ".bin" : null;
        foreach (var file in Directory.EnumerateFiles(downloads)) {
          token.ThrowIfCancellationRequested();
          var name = Path.GetFileName(file);
          if (name != keep && DownloadName.IsMatch(name)) TryMaintenance(() => DeleteRegularFile(downloads, name));
        }
      });
    }

    internal static void DiscardArchive(string root, string sha256) {
      var name = sha256 + ".bin";
      if (DownloadName.IsMatch(name)) TryMaintenance(() => DeleteRegularFile(Package.Child(root, "downloads"), name));
    }

    static bool WithHealthyInstall(string root, string runningDirectory, Action<InstalledVersion> work) {
      var ready = true;
      TryMaintenance(() => {
        // Use the same gate as the installer so its verified cache and payload can
        // never be pruned while it is setting up an installation.
        using (var gate = new Mutex(false, Package.MutexName + ".install")) {
          bool acquired;
          try { acquired = gate.WaitOne(0); } catch (AbandonedMutexException) { acquired = true; }
          if (!acquired) { ready = false; return; }
          try {
            var installed = VersionStore.Read(root);
            if (installed == null || !String.Equals(Package.Child(root, installed.current),
              Path.GetFullPath(runningDirectory).TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) return;
            if (installed.pendingHealth) { ready = false; return; }
            if (!File.Exists(Package.Child(root, "pending.json"))) work(installed);
          } finally { gate.ReleaseMutex(); }
        }
      });
      return ready;
    }

    static void RemoveRetired(string directory, CancellationToken token) {
      foreach (var candidate in Directory.EnumerateDirectories(directory)) {
        var name = Path.GetFileName(candidate);
        if (VersionStore.IsVersionDirectory("versions/" + name))
          TryMaintenance(() => RemoveVersionTree(Package.Child(directory, name), token));
      }
    }

    static bool IsWithin(string directory, string file) {
      return Path.GetFullPath(file).StartsWith(Path.GetFullPath(directory) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    static bool IsOrdinaryTree(string directory, CancellationToken token) {
      var paths = new Stack<string>(); paths.Push(directory);
      while (paths.Count != 0) {
        token.ThrowIfCancellationRequested();
        var path = paths.Pop();
        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReparsePoint) != 0) return false;
        if ((attributes & FileAttributes.Directory) != 0)
          foreach (var child in Directory.EnumerateFileSystemEntries(path)) paths.Push(child);
      }
      return true;
    }

    static void RemoveVersionTree(string path, CancellationToken token) {
      if (IsOrdinaryTree(path, token)) Directory.Delete(path, true);
    }

    static void DeleteRegularFile(string directory, string name) {
      var path = Package.Child(directory, name);
      if ((File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0) File.Delete(path);
    }

    static void TryMaintenance(Action action) {
      try { action(); }
      catch (IOException) { }
      catch (InvalidDataException) { }
      catch (UnauthorizedAccessException) { }
      catch (ArgumentException) { }
      catch (InvalidOperationException) { }
      catch (FormatException) { }
    }
  }
}
