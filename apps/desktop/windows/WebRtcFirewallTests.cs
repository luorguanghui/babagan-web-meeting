using System;
using System.IO;
using System.Linq;

namespace Babagan {
  internal static class WebRtcFirewallTests {
    static int Main() {
      string root = Path.Combine(Path.GetTempPath(), "babagan-webrtc-firewall-" + Guid.NewGuid().ToString("N"));
      try {
        string current = MakeRuntime(root, "158.0.4370.61");
        string previous = MakeRuntime(root, "157.0.4314.31");
        string unsigned = MakeRuntime(root, "159.0.4400.15");
        string obsolete = MakeRuntime(root, "155.0.4240.31");
        string arbitrary = MakeRuntime(root, "Unrelated");
        var rules = WebRtcFirewall.PlansFor(new[] { root, root }, path => path != unsigned).ToArray();

        Check(rules.Length == 2 && rules.Any(r => r.Program == current) && rules.Any(r => r.Program == previous),
          "Allow only supported, trusted WebView2 runtime files across browser updates");
        Check(rules.All(r => r.Program != unsigned && r.Program != obsolete && r.Program != arbitrary),
          "Exclude unsigned, obsolete and non-WebView runtimes");
        Check(rules.All(r => r.Protocol == 17 && r.LocalPorts == "42000-42255"),
          "Open only the UDP range that Babagan reserves for WebRTC");
        Check(rules.Select(r => r.Name).Distinct().Count() == 2,
          "Retain separate rules during an Evergreen runtime replacement");
        Console.WriteLine("WebView2 firewall policy tests passed.");
        return 0;
      } finally {
        if (Directory.Exists(root)) Directory.Delete(root, true);
      }
    }

    static string MakeRuntime(string root, string version) {
      var dir = Path.Combine(root, "Microsoft", "EdgeWebView", "Application", version);
      Directory.CreateDirectory(dir);
      var image = Path.Combine(dir, "msedgewebview2.exe");
      File.WriteAllText(image, version);
      return image;
    }

    static void Check(bool condition, string message) {
      if (!condition) throw new InvalidOperationException(message);
    }
  }
}
