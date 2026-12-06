using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Babagan {
  internal static class PlayerWindowTests {
    [STAThread] static int Main(string[] args) {
      Application.EnableVisualStyles();
      try {
        if (args.Length == 2 && args[0] == "--sharing-taskbar") SharingTaskbarTests.RunIsolated(args[1]);
        else if (args.Length == 2 && args[0] == "--sharing-taskbar-child") SharingTaskbarTests.RunWebView(args[1]);
        else if (args.Length == 2 && args[0] == "--webview") CheckWebViewFullscreen(args[1]);
        else CheckMaximize();
        return 0;
      } catch (Exception error) {
        Console.Error.WriteLine(error);
        return 1;
      }
    }

    static void CheckMaximize() {
      using (var window = new Fixture { Opacity = 0, NoActivation = true }) {
        window.Show();
        foreach (var screen in Screen.AllScreens) {
          var work = screen.WorkingArea;
          var normal = new Rectangle(work.Left + 80, work.Top + 60, work.Width / 2, work.Height / 2);
          window.Bounds = normal;
          SendMessage(window.Handle, 0x0112, new IntPtr(0xf030), IntPtr.Zero); // WM_SYSCOMMAND, SC_MAXIMIZE
          var client = window.RectangleToScreen(window.ClientRectangle);
          Check(window.WindowState == FormWindowState.Maximized && Screen.FromHandle(window.Handle).DeviceName == screen.DeviceName,
            "Maximize keeps the Windows maximized state on the current monitor.");
          Check(client.Left <= screen.Bounds.Left && client.Right >= screen.Bounds.Right && client.Bottom >= screen.Bounds.Bottom,
            "The maximized client covers the monitor on the sides and bottom. Client: " + client + ", window: " + window.Bounds + ", monitor: " + screen.Bounds);
          Check(window.RestoreButton.Visible && window.RestoreButton.AccessibleName == "向下还原" && window.ShowInTaskbar,
            "The maximized window retains a discoverable Restore action and a taskbar entry.");
          window.CaptionButton("最小化").PerformClick();
          Check(window.Visible && window.ShowInTaskbar && window.WindowState == FormWindowState.Minimized,
            "The maximized window's custom minimize button leaves it in the taskbar.");
          SendMessage(window.Handle, 0x0112, new IntPtr(0xf120), IntPtr.Zero);
          Check(window.WindowState == FormWindowState.Maximized && window.RestoreButton.Visible,
            "The taskbar restores the maximized window and its custom caption.");
          SendMessage(window.Handle, 0x0112, new IntPtr(0xf120), IntPtr.Zero); // SC_RESTORE
          Application.DoEvents();
          Check(window.Bounds == normal && window.FormBorderStyle == FormBorderStyle.Sizable && !window.RestoreButton.Visible,
            "System restore returns to the original window bounds and caption.");
        }
      }
      Console.WriteLine("Windows maximize and restore passed on " + Screen.AllScreens.Length + " monitor(s).");
    }

    static void CheckWebViewFullscreen(string testDirectory) {
      var profile = Path.Combine(testDirectory, "player-webview-" + Guid.NewGuid().ToString("N"));
      var previousForeground = GetForegroundWindow();
      Exception failure = null;
      using (var window = new Fixture())
      using (var deadline = new Timer { Interval = 25000 }) {
        deadline.Tick += (_, e) => { failure = new TimeoutException("Timed out waiting for WebView2 fullscreen."); window.Close(); };
        window.Shown += async (_, e) => {
          try {
            deadline.Start();
            var environment = await CoreWebView2Environment.CreateAsync(null, profile);
            await window.Web.EnsureCoreWebView2Async(environment);
            window.ObserveFullscreen();
            var core = window.Web.CoreWebView2;
            var normalBounds = window.Bounds;
            var originalHandle = window.Handle;
            var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            core.NavigationCompleted += (sender, args) => loaded.TrySetResult(args.IsSuccess);
            core.NavigateToString("<!doctype html><style>body { margin: 0 } #stage { width: 100%; height: 100vh }</style><main id=stage>Player</main>");
            Check(await loaded.Task, "The isolated fullscreen fixture loaded.");
            window.Activate();
            window.Web.Focus();
            foreach (var previousState in new[] { FormWindowState.Normal, FormWindowState.Maximized }) {
              window.WindowState = previousState;
              var monitor = Screen.FromHandle(window.Handle);
              if (previousState == FormWindowState.Maximized) {
                await CheckTaskbarCovered(window, monitor);
                Check(window.RestoreButton.Visible, "The maximized window exposes a Restore button.");
              }
              await EvaluateFullscreen(core, "document.querySelector('main').requestFullscreen()");
              Check(core.ContainsFullScreenElement, "WebView2 reports the DOM fullscreen element.");
              Check(!window.Footer.Visible && !window.RestoreButton.Visible && window.FormBorderStyle == FormBorderStyle.None,
                "DOM fullscreen hides the Windows caption and footer.");
              Check(window.Web.RectangleToScreen(window.Web.ClientRectangle) == monitor.Bounds && window.Handle == originalHandle,
                "The same WebView2 fills the complete monitor.");
              await CheckTaskbarCovered(window, monitor);
              await EvaluateFullscreen(core, "document.exitFullscreen()");
              Check(!core.ContainsFullScreenElement && window.Footer.Visible &&
                  (previousState == FormWindowState.Maximized ? window.RestoreButton.Visible : window.FormBorderStyle == FormBorderStyle.Sizable),
                "DOM fullscreen exit restores the previous caption and footer.");
              Check(window.WindowState == previousState && window.RestoreBounds == normalBounds,
                "DOM fullscreen exit restores the previous state and normal bounds.");
              if (previousState == FormWindowState.Maximized) {
                await CheckTaskbarCovered(window, monitor);
                using (var other = new Form { Text = "Babagan focus test", Size = new Size(320, 200), StartPosition = FormStartPosition.CenterScreen }) {
                  other.Show();
                  other.Activate();
                  await CheckTaskbarCovered(window, monitor, covered: false);
                }
              }
            }
            window.RestoreButton.PerformClick();
            Check(window.WindowState == FormWindowState.Normal && window.Bounds == normalBounds,
              "The maximized Restore button returns to the original window bounds.");
          } catch (Exception error) { failure = error; }
          finally { deadline.Stop(); window.Close(); }
        };
        Application.Run(window);
      }
      if (previousForeground != IntPtr.Zero) SetForegroundWindow(previousForeground);
      if (failure != null) throw failure;
      Console.WriteLine("WebView2 fullscreen and exit passed from normal and maximized windows.");
    }

    static async Task CheckTaskbarCovered(Form window, Screen monitor, bool covered = true) {
      var bounds = monitor.Bounds;
      var workArea = monitor.WorkingArea;
      var probe = new Point(bounds.Left + bounds.Width / 2, bounds.Top + bounds.Height / 2);
      if (workArea.Bottom < bounds.Bottom) probe.Y = bounds.Bottom - 2;
      else if (workArea.Top > bounds.Top) probe.Y = bounds.Top + 2;
      else if (workArea.Right < bounds.Right) probe.X = bounds.Right - 2;
      else if (workArea.Left > bounds.Left) probe.X = bounds.Left + 2;
      else return; // This monitor has no persistent taskbar reservation.
      for (int attempt = 0; attempt < 20; attempt++) {
        var hit = GetAncestor(WindowFromPoint(probe), 2);
        if (covered ? hit == window.Handle : hit != window.Handle && GetForegroundWindow() != window.Handle) return;
        await Task.Delay(50);
      }
      throw new InvalidOperationException(covered ? "The foreground window must cover the reserved taskbar area."
        : "The background window must give up the reserved taskbar area.");
    }

    static async Task EvaluateFullscreen(CoreWebView2 core, string expression) {
      var changed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
      EventHandler<object> handler = (_, e) => changed.TrySetResult(true);
      core.ContainsFullScreenElementChanged += handler;
      try {
        var result = await core.CallDevToolsProtocolMethodAsync("Runtime.evaluate",
          "{\"expression\":\"" + expression + "\",\"userGesture\":true,\"awaitPromise\":true}");
        Check(!result.Contains("exceptionDetails"), "Fullscreen API failed: " + result);
        await changed.Task;
      } finally { core.ContainsFullScreenElementChanged -= handler; }
    }

    sealed class Fixture : PlayerWindow {
      internal readonly WebView2 Web = new WebView2 { Dock = DockStyle.Fill };
      internal readonly Control Footer = new Panel { Dock = DockStyle.Bottom, Height = 28 };
      internal bool NoActivation;
      internal Button RestoreButton { get { return CaptionButton("向下还原"); } }
      internal Button CaptionButton(string name) { return Controls.OfType<Panel>().SelectMany(control => control.Controls.OfType<Button>())
        .Single(button => button.AccessibleName == name); }

      internal Fixture() {
        Text = "Babagan player fullscreen test";
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(720, 540);
        Controls.Add(Web);
        Controls.Add(Footer);
        ConfigurePlayerWindow(Footer);
      }

      protected override bool ShowWithoutActivation { get { return NoActivation; } }

      internal void ObserveFullscreen() { ObservePlayerFullscreen(Web.CoreWebView2); }
    }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll", EntryPoint = "SendMessageW")] static extern IntPtr SendMessage(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);

    static void Check(bool condition, string message) {
      if (!condition) throw new InvalidOperationException(message);
    }
  }
}
