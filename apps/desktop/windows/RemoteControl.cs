using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Babagan {
  internal sealed class RemoteControlLease {
    readonly Func<bool> eligible;
    readonly Func<long> now;
    readonly Action<string> stopped;
    string session;
    long deadline;
    internal bool Active { get; private set; }

    internal RemoteControlLease(Func<bool> eligible, Func<long> now, Action<string> stopped) {
      this.eligible = eligible;
      this.now = now;
      this.stopped = stopped;
    }
    internal bool Request(string id) {
      Check();
      Guid parsed;
      if (session != null || !Guid.TryParseExact(id, "D", out parsed) || !eligible()) return false;
      session = id;
      deadline = now() + 25000;
      return true;
    }
    internal bool Approve(string id) {
      Check();
      if (session == null || session != id || Active) return false;
      Active = true;
      deadline = now() + 5000;
      return true;
    }
    internal bool AcceptsInput(string id) {
      Check();
      return Active && session == id;
    }
    internal bool Pulse(string id) {
      if (!AcceptsInput(id)) return false;
      deadline = now() + 5000;
      return true;
    }
    internal void Check() { if (session != null && (now() >= deadline || !eligible())) Stop(); }
    internal void Stop(string id = null) {
      if (session == null || id != null && session != id) return;
      var former = session;
      session = null;
      Active = false;
      stopped(former);
    }
  }

  internal sealed class RemoteControl : IDisposable {
    readonly RemoteControlLease lease;
    readonly RemoteInput input = new RemoteInput();
    readonly Timer watchdog = new Timer { Interval = 250 };
    readonly Action<string> stopped;
    RemoteControlNotice notice;
    TaskCompletionSource<bool> approval;

    internal RemoteControl(Func<bool> sharing, Action<string> stopped) {
      this.stopped = stopped;
      var normalUser = IsStandardUser();
      var clock = Stopwatch.StartNew();
      lease = new RemoteControlLease(() => normalUser && sharing() && Screen.AllScreens.Length == 1
        && SystemInformation.ScreenOrientation == ScreenOrientation.Angle0 && RemoteInput.IsOrdinaryDesktop(),
        () => clock.ElapsedMilliseconds, OnStopped);
      watchdog.Tick += (_, e) => {
        lease.Check();
        if (!lease.Active && input.HasHeldInput && RemoteInput.IsOrdinaryDesktop()) input.Release();
        if (notice == null && !input.HasHeldInput) watchdog.Stop();
      };
    }

    internal Task<bool> Request(string id, string nickname) {
      if (nickname == null || nickname.Length == 0 || nickname.Length > 80 || input.HasHeldInput && !lease.Active || !lease.Request(id)) return Task.FromResult(false);
      var decision = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
      approval = decision;
      try {
        string name = new string(nickname.Where(character => !Char.IsControl(character) && Char.GetUnicodeCategory(character) != UnicodeCategory.Format).ToArray()).Trim();
        notice = new RemoteControlNotice(name.Length == 0 ? "参会者" : name, () => {
          if (!lease.Approve(id)) return;
          notice.ShowActive();
          approval = null;
          decision.TrySetResult(true);
        }, () => lease.Stop(id));
        notice.Show();
        watchdog.Start();
      } catch { lease.Stop(id); }
      return decision.Task;
    }

    internal bool Apply(string id, Dictionary<string, object> command) {
      if (!lease.AcceptsInput(id)) return false;
      if (input.Apply(command)) return true;
      lease.Stop(id);
      return false;
    }
    internal bool Pulse(string id) { return lease.Pulse(id); }
    internal void Stop(string id = null) { lease.Stop(id); }

    void OnStopped(string id) {
      input.Release();
      var window = notice;
      notice = null;
      if (window != null) window.Dispose();
      var pending = approval;
      approval = null;
      if (pending != null) pending.TrySetResult(false);
      else stopped(id);
    }

    static bool IsStandardUser() {
      using (var identity = WindowsIdentity.GetCurrent()) {
        return Environment.UserInteractive && !new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
      }
    }

    public void Dispose() { lease.Stop(); watchdog.Dispose(); }
  }

  internal sealed class RemoteControlNotice : Form {
    const int HotKeyId = 1;
    readonly Label message = new Label();
    readonly Button allow = new Button { Text = "允许", AutoSize = true };
    readonly Button stop = new Button { Text = "拒绝", AutoSize = true };
    readonly string nickname;
    readonly Action revoke;
    IntPtr hotkeyWindow;
    IntPtr lastForeground;

    internal RemoteControlNotice(string nickname, Action approve, Action revoke) {
      this.nickname = nickname;
      this.revoke = revoke;
      lastForeground = GetForegroundWindow();
      Text = "Babagan 远程协助";
      AccessibleName = Text;
      Font = SystemFonts.MessageBoxFont;
      StartPosition = FormStartPosition.Manual;
      FormBorderStyle = FormBorderStyle.FixedToolWindow;
      TopMost = true;
      ShowInTaskbar = false;
      AutoScaleMode = AutoScaleMode.Dpi;
      ClientSize = new Size(345, 128);
      var workArea = Screen.PrimaryScreen.WorkingArea;
      Location = new Point(workArea.Right - Width - 12, workArea.Top + 12);
      message.Dock = DockStyle.Fill;
      message.Padding = new Padding(12, 10, 12, 4);
      message.Text = nickname + " 请求通过键盘和鼠标操作这台电脑。\r\n请确认对方身份，再决定是否允许。";
      var buttons = new FlowLayoutPanel { Dock = DockStyle.Bottom, FlowDirection = FlowDirection.RightToLeft, Height = 39, Padding = new Padding(6, 0, 6, 6) };
      buttons.Controls.Add(stop);
      buttons.Controls.Add(allow);
      Controls.Add(message);
      Controls.Add(buttons);
      CancelButton = stop;
      allow.Click += (_, e) => approve();
      stop.Click += (_, e) => revoke();
      FormClosing += (_, e) => { e.Cancel = true; BeginInvoke(revoke); };
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    internal void ShowActive() {
      allow.Hide();
      stop.Text = "停止远控";
      ClientSize = new Size(ClientSize.Width, 94);
      // MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_F11.
      if (RegisterHotKey(Handle, HotKeyId, 0x4003, 0x7A)) hotkeyWindow = Handle;
      message.Text = nickname + " 正在远程控制这台电脑。" + (hotkeyWindow != IntPtr.Zero ? "\r\n按 Ctrl+Alt+F11 可立即停止。" : "");
      if (lastForeground != IntPtr.Zero && lastForeground != Handle) SetForegroundWindow(lastForeground);
    }

    protected override void WndProc(ref Message message) {
      if (message.Msg == 0x0312 && message.WParam.ToInt32() == HotKeyId) { revoke(); return; }
      if (message.Msg == 0x0021) {
        var foreground = GetForegroundWindow();
        if (foreground != Handle) lastForeground = foreground;
      }
      base.WndProc(ref message);
    }

    protected override void OnHandleDestroyed(EventArgs e) {
      if (hotkeyWindow != IntPtr.Zero) { UnregisterHotKey(hotkeyWindow, HotKeyId); hotkeyWindow = IntPtr.Zero; }
      base.OnHandleDestroyed(e);
    }

    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  }
}
