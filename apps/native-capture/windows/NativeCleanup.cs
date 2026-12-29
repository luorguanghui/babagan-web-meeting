using System;
using System.Collections.Generic;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace Babagan {
  internal static class NativeCleanup {
    // Old helper installers had no version pointer. Only prune recognized
    // payloads after both shortcuts have switched to a smoke-tested version.
    static readonly HashSet<string> Known = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "BabaganLauncher.exe", "runtime.json", "install-receipt.json", "package.json", "manifest.json",
      "LICENSE-typebox.txt", "LICENSE-ws.txt", "使用说明.md", "启动本机共享.cmd",
      "apps", "apps/native-capture", "apps/native-capture/dist", "apps/native-capture/dist/cli.js",
      "scripts", "scripts/start-native-meeting.cmd", "scripts/start-native-meeting.ps1"
    };

    static bool OwnedTree(string directory, string prefix) {
      foreach (var entry in new DirectoryInfo(directory).GetFileSystemInfos()) {
        var name = prefix + entry.Name;
        if (!Known.Contains(name) || (entry.Attributes & FileAttributes.ReparsePoint) != 0) return false;
        if ((entry.Attributes & FileAttributes.Directory) != 0 && !OwnedTree(entry.FullName, name + "/")) return false;
      }
      return true;
    }

    internal static void AfterInstall(string root, string current) {
      try {
        try { using (Mutex.OpenExisting(Package.MutexName)) return; }
        catch (WaitHandleCannotBeOpenedException) {}
        Prune(root, current);
      } catch (IOException) {} catch (UnauthorizedAccessException) {} catch (InvalidDataException) {}
    }

    internal static void Prune(string root, string current) {
      var versions = Package.Child(root, "versions");
      if ((File.GetAttributes(versions) & FileAttributes.ReparsePoint) != 0 ||
          !String.Equals(Path.GetDirectoryName(current), versions, StringComparison.OrdinalIgnoreCase)) return;
      var runtime = RuntimeDependencies.Load(current);
      foreach (var directory in Directory.GetDirectories(versions)) {
        try {
          var match = Regex.Match(Path.GetFileName(directory), @"\A(\d+\.\d+\.\d+)-[a-f0-9]{8}\z");
          Version version;
          if (!match.Success || !Version.TryParse(match.Groups[1].Value, out version) || version > Version.Parse(Package.Version)
            || String.Equals(directory, current, StringComparison.OrdinalIgnoreCase)
            || (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0
            || !File.Exists(Path.Combine(directory, "BabaganLauncher.exe")) || !OwnedTree(directory, "")) continue;
          var prefix = directory + Path.DirectorySeparatorChar;
          if (Path.GetFullPath(runtime.node).StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
            || Path.GetFullPath(runtime.ffmpeg).StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
          var receipt = new FileInfo(Path.Combine(directory, "install-receipt.json"));
          if (!receipt.Exists || receipt.Length > 4096) continue;
          var fields = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(receipt.FullName));
          object recorded;
          if (fields != null && fields.TryGetValue("version", out recorded) && recorded as string == match.Groups[1].Value)
            Directory.Delete(directory, true);
        } catch (IOException) {} catch (UnauthorizedAccessException) {} catch (ArgumentException) {} catch (InvalidOperationException) {}
      }
      foreach (var hash in new[] { Package.NodeHash, Package.FfmpegHash }) {
        var archive = Package.Child(root, "downloads/" + hash + ".zip");
        if (File.Exists(archive) && (File.GetAttributes(archive) & FileAttributes.ReparsePoint) == 0) File.Delete(archive);
      }
    }
  }
}
