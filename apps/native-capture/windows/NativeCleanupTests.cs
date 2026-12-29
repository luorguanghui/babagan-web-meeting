using System;
using System.IO;

namespace Babagan {
  internal static class NativeCleanupTests {
    static string VersionFolder(string root, string name) {
      var path = Directory.CreateDirectory(Path.Combine(root, "versions", name)).FullName;
      File.WriteAllText(Path.Combine(path, "BabaganLauncher.exe"), "test");
      File.WriteAllText(Path.Combine(path, "install-receipt.json"), "{\"version\":\"" + name.Split('-')[0] + "\"}");
      return path;
    }

    static void Main(string[] args) {
      var root = Path.Combine(Path.GetFullPath(args[0]), "native-test-" + Guid.NewGuid().ToString("N"));
      var old = VersionFolder(root, "0.2.8-11111111");
      var dependency = VersionFolder(root, "0.2.9-22222222");
      var current = VersionFolder(root, Package.Version + "-33333333");
      var foreign = VersionFolder(root, "0.2.8-44444444");
      var later = VersionFolder(root, "99.0.0-55555555");
      File.WriteAllText(Path.Combine(foreign, "user.txt"), "keep");
      var shared = Directory.CreateDirectory(Path.Combine(root, "runtime")).FullName;
      var ffmpeg = Path.Combine(shared, "ffmpeg.exe");
      File.WriteAllText(ffmpeg, "test");
      RuntimeDependencies.Save(current, new RuntimePaths { node = Path.Combine(dependency, "BabaganLauncher.exe"), ffmpeg = ffmpeg });
      NativeCleanup.Prune(root, current);
      if (Directory.Exists(old) || !Directory.Exists(dependency) || !Directory.Exists(current) ||
          !Directory.Exists(foreign) || !Directory.Exists(later) || !File.Exists(ffmpeg))
        throw new InvalidOperationException("Incorrect NativeShare version cleanup.");
      Console.WriteLine("NativeShare cleanup preserves active runtimes, newer versions and unknown files.");
    }
  }
}
