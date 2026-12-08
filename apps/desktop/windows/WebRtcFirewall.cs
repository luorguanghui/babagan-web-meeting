using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace Babagan {
  internal static class WebRtcFirewall {
    const string RuleGroup = "Babagan WebRTC UDP";
    const string RulePrefix = "Babagan.WebRTC.UDP.";
    static readonly object Sync = new object();

    internal sealed class RulePlan {
      internal readonly string Name, Program, LocalPorts;
      internal readonly int Protocol = 17;
      internal RulePlan(string name, string program) {
        Name = name;
        Program = program;
        LocalPorts = String.Format(CultureInfo.InvariantCulture, "{0}-{1}", Package.WebRtcUdpFirst, Package.WebRtcUdpLast);
      }
    }

    internal static string PermissionFile {
      get { return Path.Combine(PrivilegedProtocol.ServiceInstallDir, Package.WebRtcUdpConsentFile); }
    }

    internal static IEnumerable<RulePlan> PlansFor(IEnumerable<string> programFiles, Func<string, bool> trustedImage) {
      foreach (string root in programFiles.Where(path => !String.IsNullOrEmpty(path)).Distinct(StringComparer.OrdinalIgnoreCase)) {
        var application = Path.Combine(root, "Microsoft", "EdgeWebView", "Application");
        if (!Directory.Exists(application)) continue;
        foreach (var dir in Directory.EnumerateDirectories(application)) {
          Version version;
          if (!Version.TryParse(Path.GetFileName(dir), out version) || version.Major < Package.MinimumWebViewMajor) continue;
          string image = Path.Combine(dir, "msedgewebview2.exe");
          if (!File.Exists(image) || !trustedImage(image)) continue;
          string digest;
          using (var sha = SHA256.Create()) {
            digest = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(image.ToUpperInvariant()))).Replace("-", "");
          }
          yield return new RulePlan(RulePrefix + digest, image);
        }
      }
    }

    static RulePlan[] InstalledPlans() {
      return PlansFor(new[] {
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)
      }, IsTrustedMicrosoftImage).ToArray();
    }

    internal static void SetEnabled(bool enabled) {
      lock (Sync) {
        if (!enabled) {
          Reconcile(new RulePlan[0]);
          if (File.Exists(PermissionFile)) File.Delete(PermissionFile);
          return;
        }
        bool alreadyEnabled = File.Exists(PermissionFile);
        try {
          var wanted = InstalledPlans();
          if (wanted.Length == 0) throw new InvalidOperationException("No supported machine-wide WebView2 Runtime was found.");
          Reconcile(wanted);
          if (!alreadyEnabled) File.WriteAllText(PermissionFile, "enabled\n", Encoding.ASCII);
        } catch {
          if (!alreadyEnabled) {
            try { Reconcile(new RulePlan[0]); } catch (COMException) { }
          }
          throw;
        }
      }
    }

    internal static void RefreshIfEnabled() {
      if (!File.Exists(PermissionFile)) return;
      lock (Sync) {
        if (!File.Exists(PermissionFile)) return;
        try { Reconcile(InstalledPlans()); }
        catch (Exception e) { Trace.TraceWarning("Babagan WebRTC UDP firewall refresh failed: " + e.GetType().Name); }
      }
    }

    static void Reconcile(RulePlan[] desired) {
      dynamic policy = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2", true));
      dynamic rules = policy.Rules;
      var owned = new List<string>();
      foreach (dynamic rule in rules) {
        var name = rule.Name as string;
        if (name != null && name.StartsWith(RulePrefix, StringComparison.Ordinal) && (string)rule.Grouping == RuleGroup) {
          owned.Add(name);
        }
      }
      foreach (var plan in desired) {
        if (owned.Remove(plan.Name)) continue;
        dynamic rule = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FWRule", true));
        rule.Name = plan.Name;
        rule.Grouping = RuleGroup;
        rule.Description = "Allows inbound ICE and media on the UDP ports reserved by the Babagan client for WebRTC.";
        rule.ApplicationName = plan.Program;
        rule.Protocol = plan.Protocol;
        rule.LocalPorts = plan.LocalPorts;
        rule.Direction = 1;
        rule.Action = 1;
        rule.Profiles = Int32.MaxValue;
        rule.EdgeTraversal = false;
        rule.Enabled = true;
        rules.Add(rule);
      }
      foreach (string name in owned) rules.Remove(name);
    }

    static bool IsTrustedMicrosoftImage(string path) {
      try {
        for (var file = path; !String.IsNullOrEmpty(file); file = Path.GetDirectoryName(file)) {
          if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) return false;
        }
      } catch (IOException) { return false; }
      catch (UnauthorizedAccessException) { return false; }

      var fileInfo = new WinTrustFileInfo { Size = Marshal.SizeOf(typeof(WinTrustFileInfo)), Path = path };
      var buffer = Marshal.AllocHGlobal(fileInfo.Size);
      bool marshalled = false;
      try {
        Marshal.StructureToPtr(fileInfo, buffer, false);
        marshalled = true;
        var data = new WinTrustData {
          Size = Marshal.SizeOf(typeof(WinTrustData)), UIChoice = 2, UnionChoice = 1, File = buffer,
          ProviderFlags = 0x1000 // WTD_CACHE_ONLY_URL_RETRIEVAL: refresh must also work offline.
        };
        var action = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
        if (WinVerifyTrust(new IntPtr(-1), ref action, ref data) != 0) return false;
        using (var certificate = X509Certificate.CreateFromSignedFile(path))
        using (var signer = new X509Certificate2(certificate)) {
          return String.Equals(signer.GetNameInfo(X509NameType.SimpleName, false), "Microsoft Corporation", StringComparison.Ordinal);
        }
      } catch (CryptographicException) { return false; }
      finally {
        if (marshalled) Marshal.DestroyStructure(buffer, typeof(WinTrustFileInfo));
        Marshal.FreeHGlobal(buffer);
      }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WinTrustFileInfo {
      internal int Size;
      [MarshalAs(UnmanagedType.LPWStr)] internal string Path;
      internal IntPtr Handle, KnownSubject;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WinTrustData {
      internal int Size;
      internal IntPtr PolicyData, SipData;
      internal int UIChoice, RevocationChecks, UnionChoice;
      internal IntPtr File;
      internal int StateAction;
      internal IntPtr StateData, UrlReference;
      internal int ProviderFlags, UIContext;
      internal IntPtr SignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    static extern int WinVerifyTrust(IntPtr window, ref Guid action, ref WinTrustData data);
  }
}
