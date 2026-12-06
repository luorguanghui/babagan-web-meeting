using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Babagan {
  internal static class SharingTaskbarTests {
    const string SourceTitle = "Babagan isolated sharing test pattern";

    internal static void RunIsolated(string directory) {
      var root = Path.Combine(Path.GetFullPath(directory), "sharing-test-" + Guid.NewGuid().ToString("N"));
      Directory.CreateDirectory(root);
      var desktopName = Path.GetFileName(root);
      // Keep the user's input desktop active for the entire test.
      var desktop = CreateDesktop(desktopName, IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
      if (desktop == IntPtr.Zero) throw new Win32Exception();
      try {
        var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)), Desktop = @"WinSta0\" + desktopName };
        var command = new StringBuilder("\"" + Application.ExecutablePath + "\" --sharing-taskbar-child \"" + root + "\"");
        ProcessInfo process;
        if (!CreateProcess(Application.ExecutablePath, command, IntPtr.Zero, IntPtr.Zero, false, 0x08000000,
            IntPtr.Zero, root, ref startup, out process)) throw new Win32Exception();
        try {
          if (WaitForSingleObject(process.Process, 45000) != 0) {
            TerminateProcess(process.Process, 1);
            WaitForSingleObject(process.Process, 5000);
            throw new TimeoutException("The isolated WebView2 fixture did not exit.");
          }
        } finally { CloseHandle(process.Thread); CloseHandle(process.Process); }
        var result = File.ReadAllText(Path.Combine(root, "result.txt"));
        Check(result == "PASS", result);
        Console.WriteLine("WebView2 sharing taskbar scope, picker consent and native Stop sharing passed on an isolated Windows desktop.");
      } finally { CloseDesktop(desktop); }
    }

    internal static void RunWebView(string root) {
      string result = "Timed out waiting for the local WebView2 fixture.";
      using (var source = new Form { Text = SourceTitle, BackColor = Color.MediumPurple, Bounds = new Rectangle(30, 30, 450, 300), TopMost = true })
      using (var host = new Form { Text = "Isolated WebView2 capture host", Width = 700, Height = 560 })
      using (var web = new WebView2 { Dock = DockStyle.Fill })
      using (var deadline = new Timer { Interval = 35000 }) {
        host.Controls.Add(web);
        deadline.Tick += (_, e) => host.Close();
        host.Shown += async (_, e) => {
          try {
            deadline.Start();
            Check(FindWindow("Shell_TrayWnd", null) == IntPtr.Zero, "The fixture must run on its own desktop.");
            await CheckSharing(root, host.Handle, source.Handle, web);
            result = "PASS";
          } catch (Exception error) { result = error.ToString(); }
          finally { host.Close(); }
        };
        source.Show();
        Application.Run(host);
      }
      File.WriteAllText(Path.Combine(root, "result.txt"), result);
    }

    static async Task CheckSharing(string root, IntPtr host, IntPtr source, WebView2 web) {
      var removed = new List<IntPtr>();
      using (var taskbar = new SharingTaskbar(window => {
        DesktopTaskbar.RemoveButton(window);
        removed.Add(window);
      })) {
        var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(root, "profile"),
          new CoreWebView2EnvironmentOptions("--disable-background-networking", "en-US"));
        await web.EnsureCoreWebView2Async(environment);
        var core = web.CoreWebView2;
        var messages = new List<string>();
        core.WebMessageReceived += (_, e) => messages.Add(e.TryGetWebMessageAsString());
        core.ScreenCaptureStarting += (_, e) => taskbar.Observe(core.BrowserProcessId);
        var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        core.NavigationCompleted += (_, e) => loaded.TrySetResult(e.IsSuccess);
        var page = Directory.CreateDirectory(Path.Combine(root, "page")).FullName;
        File.WriteAllText(Path.Combine(page, "index.html"), @"<!doctype html><button id='start'>Share test window</button><script>
          start.onclick = async () => {
            try {
              const stream = await navigator.mediaDevices.getDisplayMedia({
                video: { displaySurface: 'window' }, monitorTypeSurfaces: 'exclude', audio: false,
              });
              window.stream = stream;
              const track = stream.getVideoTracks()[0];
              track.addEventListener('ended', () => chrome.webview.postMessage('ended'));
              chrome.webview.postMessage(track.getSettings().displaySurface);
            } catch (error) { chrome.webview.postMessage(error.name); }
          };
          </script>");
        core.SetVirtualHostNameToFolderMapping("taskbar-fixture.test", page, CoreWebView2HostResourceAccessKind.Deny);
        core.Navigate("https://taskbar-fixture.test/index.html");
        Check(await loaded.Task, "Local synthetic capture page failed to load.");
        await core.CallDevToolsProtocolMethodAsync("Runtime.evaluate",
          "{\"expression\":\"document.querySelector('button').click()\",\"userGesture\":true}");
        var target = await WaitForElement(host, "DesktopMediaSourceView", SourceTitle);
        Check(messages.Count == 0 && removed.Count == 0, "The picker must wait for consent and keep its own window.");
        await Task.Run(() => target.SetFocus());
        var share = await WaitForElement(host, "MdTextButton", "Share");
        await Task.Run(() => {
          Check(share.Current.IsEnabled, "The synthetic source must be selected before giving consent.");
          ((InvokePattern)share.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
        });
        await WaitUntil(() => messages.Contains("window"), "WebView2 did not capture the selected synthetic window.");
        await WaitUntil(() => removed.Count != 0, "The sharing bar was not selected for taskbar removal.");
        var indicator = removed[0];
        uint processId;
        GetWindowThreadProcessId(indicator, out processId);
        Check(indicator != host && indicator != source && processId == core.BrowserProcessId && IsWindowVisible(indicator),
          "Only the WebView2 browser's visible sharing bar may be selected.");
        taskbar.Refresh();
        await WaitUntil(() => removed.Count >= 2, "Explorer recreation should reapply taskbar removal to a live bar.");
        Check(removed.TrueForAll(window => window == indicator), "The picker, host and source must keep their taskbar behavior.");
        var stop = await WaitForElement(indicator, "MdTextButton", "Stop sharing");
        await Task.Run(() => ((InvokePattern)stop.GetCurrentPattern(InvokePattern.Pattern)).Invoke());
        await WaitUntil(() => messages.Contains("ended") && !IsWindow(indicator), "Native Stop sharing must end the track and dismiss the bar.");
        int before = removed.Count;
        taskbar.Refresh();
        await Task.Delay(500);
        Check(removed.Count == before, "A stopped share must leave no taskbar removal work.");
      }
    }

    static async Task<AutomationElement> WaitForElement(IntPtr hwnd, string className, string name) {
      for (int retry = 0; retry < 30; retry++) {
        var element = await Task.Run(() => AutomationElement.FromHandle(hwnd).FindFirst(TreeScope.Descendants,
          new AndCondition(new PropertyCondition(AutomationElement.ClassNameProperty, className),
            new PropertyCondition(AutomationElement.NameProperty, name))));
        if (element != null) return element;
        await Task.Delay(150);
      }
      throw new InvalidOperationException("Native control missing: " + name);
    }

    static async Task WaitUntil(Func<bool> condition, string message) {
      var timer = Stopwatch.StartNew();
      while (!condition() && timer.ElapsedMilliseconds < 5000) await Task.Delay(100);
      Check(condition(), message);
    }

    static void Check(bool condition, string message) {
      if (!condition) throw new InvalidOperationException(message);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo {
      public int Size;
      public string Reserved, Desktop, Title;
      public int X, Y, Width, Height, XChars, YChars, Fill, Flags;
      public short Show, ReservedSize;
      public IntPtr ReservedPointer, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr Process, Thread; public int ProcessId, ThreadId; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, int access, IntPtr security);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string path, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity,
      bool inherit, int flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll")] static extern int WaitForSingleObject(IntPtr handle, int timeout);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, int code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string className, string title);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  }
}
