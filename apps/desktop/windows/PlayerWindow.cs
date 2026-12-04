using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

namespace Babagan {
  internal abstract class PlayerWindow : Form {
    const int WmSysCommand = 0x0112, ScMaximize = 0xf030;
    const int WsSysMenu = 0x00080000, WsMinimizeBox = 0x00020000, WsMaximizeBox = 0x00010000;
    readonly Panel maximizedTitleBar = new Panel { Dock = DockStyle.Top, Visible = false };
    readonly Label maximizedTitle = new Label { Dock = DockStyle.Fill, Padding = new Padding(12, 0, 0, 0),
      TextAlign = ContentAlignment.MiddleLeft, AutoEllipsis = true };
    readonly Font captionButtonFont = new Font("Segoe MDL2 Assets", 10);
    Control playerFooter;
    FormBorderStyle normalBorder;
    FullscreenPlacement fullscreen;
    bool maximizedChrome, changingPlacement, chromeUpdateQueued, playerActive, taskbarCovered;

    sealed class FullscreenPlacement {
      internal FormWindowState State;
      internal Rectangle NormalBounds;
      internal Size MinimumSize;
    }

    protected void ConfigurePlayerWindow(Control footer) {
      playerFooter = footer;
      normalBorder = FormBorderStyle;
      maximizedTitleBar.Height = Math.Max(32, SystemInformation.CaptionHeight);
      maximizedTitleBar.BackColor = SystemColors.Control;
      maximizedTitleBar.ForeColor = SystemColors.ControlText;
      maximizedTitle.Text = Text;
      maximizedTitle.DoubleClick += (_, e) => WindowState = FormWindowState.Normal;
      maximizedTitleBar.Controls.Add(maximizedTitle);
      maximizedTitleBar.Controls.Add(CaptionButton("\ue921", "最小化", () => WindowState = FormWindowState.Minimized));
      maximizedTitleBar.Controls.Add(CaptionButton("\ue923", "向下还原", () => WindowState = FormWindowState.Normal));
      maximizedTitleBar.Controls.Add(CaptionButton("\ue8bb", "关闭", Close));
      Controls.Add(maximizedTitleBar);
    }

    Button CaptionButton(string glyph, string name, Action action) {
      var button = new Button { Text = glyph, AccessibleName = name, Font = captionButtonFont,
        Dock = DockStyle.Right, Width = Math.Max(44, SystemInformation.CaptionButtonSize.Width), FlatStyle = FlatStyle.Flat };
      button.FlatAppearance.BorderSize = 0;
      button.Click += (_, e) => action();
      return button;
    }

    protected override void OnTextChanged(EventArgs e) {
      base.OnTextChanged(e);
      if (maximizedTitle != null) maximizedTitle.Text = Text;
    }

    protected override CreateParams CreateParams {
      get {
        var parameters = base.CreateParams;
        if (maximizedChrome) parameters.Style |= WsSysMenu | WsMinimizeBox | WsMaximizeBox;
        return parameters;
      }
    }

    protected void ObservePlayerFullscreen(CoreWebView2 core) {
      core.ContainsFullScreenElementChanged += (_, e) => {
        if (Disposing || IsDisposed) return;
        if (core.ContainsFullScreenElement) EnterPlayerFullscreen();
        else RestorePlayerWindow();
      };
    }

    void EnterPlayerFullscreen() {
      if (fullscreen != null || !IsHandleCreated) return;
      var monitor = Screen.FromHandle(Handle).Bounds;
      fullscreen = new FullscreenPlacement {
        State = WindowState,
        NormalBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds,
        MinimumSize = MinimumSize
      };
      changingPlacement = true;
      SuspendLayout();
      try {
        WindowState = FormWindowState.Normal;
        SetChrome(borderless: true, titleBar: false);
        MinimumSize = Size.Empty;
        playerFooter.Hide();
        Bounds = monitor;
      } finally { ResumeLayout(); changingPlacement = false; }
      UpdateTaskbar();
    }

    protected void RestorePlayerWindow() {
      var previous = fullscreen;
      if (previous == null) return;
      fullscreen = null;
      var bounds = previous.NormalBounds;
      var workArea = Screen.FromRectangle(bounds).WorkingArea;
      if (!workArea.IntersectsWith(bounds)) bounds.Location = workArea.Location;
      MinimumSize = previous.MinimumSize;
      playerFooter.Show();
      PlaceWindow(bounds, previous.State);
    }

    protected void RefreshPlayerBounds() {
      if (fullscreen != null && WindowState == FormWindowState.Normal && IsHandleCreated)
        Bounds = Screen.FromHandle(Handle).Bounds;
    }

    protected override void WndProc(ref Message message) {
      if (message.Msg == WmSysCommand && (message.WParam.ToInt64() & 0xfff0) == ScMaximize &&
          fullscreen == null && WindowState == FormWindowState.Normal && playerFooter != null) {
        PlaceWindow(Bounds, FormWindowState.Maximized);
        message.Result = IntPtr.Zero;
        return;
      }
      base.WndProc(ref message);
    }

    protected override void OnResize(EventArgs e) {
      base.OnResize(e);
      if (WindowState == FormWindowState.Minimized) UpdateTaskbar();
      if (!IsHandleCreated || playerFooter == null || changingPlacement || chromeUpdateQueued || fullscreen != null ||
          WindowState == FormWindowState.Minimized || maximizedChrome == (WindowState == FormWindowState.Maximized)) return;
      // WindowState changes from keyboard shortcuts, the tray or native calls
      // may bypass WM_SYSCOMMAND. Wait for the current placement to finish.
      chromeUpdateQueued = true;
      BeginInvoke(new Action(() => {
        chromeUpdateQueued = false;
        if (fullscreen != null || WindowState == FormWindowState.Minimized || maximizedChrome == (WindowState == FormWindowState.Maximized)) return;
        PlaceWindow(WindowState == FormWindowState.Maximized ? RestoreBounds : Bounds, WindowState);
      }));
    }

    void PlaceWindow(Rectangle normalBounds, FormWindowState state) {
      changingPlacement = true;
      SuspendLayout();
      try {
        WindowState = FormWindowState.Normal;
        var maximize = state == FormWindowState.Maximized;
        // Win32 maximizes a captioned window into the work area. A borderless
        // maximized window covers the monitor and still has native restore state.
        SetChrome(borderless: maximize, titleBar: maximize);
        Bounds = normalBounds;
        WindowState = state;
      } finally { ResumeLayout(); changingPlacement = false; }
      UpdateTaskbar();
    }

    void SetChrome(bool borderless, bool titleBar) {
      maximizedChrome = titleBar;
      var border = borderless ? FormBorderStyle.None : normalBorder;
      if (FormBorderStyle != border) FormBorderStyle = border;
      else UpdateStyles();
      maximizedTitleBar.Visible = titleBar;
    }

    protected override void OnActivated(EventArgs e) {
      base.OnActivated(e);
      playerActive = true;
      UpdateTaskbar();
    }

    protected override void OnDeactivate(EventArgs e) {
      playerActive = false;
      UpdateTaskbar();
      base.OnDeactivate(e);
    }

    protected override void OnVisibleChanged(EventArgs e) {
      base.OnVisibleChanged(e);
      UpdateTaskbar();
    }

    protected override void OnHandleDestroyed(EventArgs e) {
      taskbarCovered = false;
      base.OnHandleDestroyed(e);
    }

    void UpdateTaskbar() {
      if (!IsHandleCreated || changingPlacement) return;
      var cover = playerActive && Visible && WindowState != FormWindowState.Minimized &&
        (fullscreen != null || WindowState == FormWindowState.Maximized);
      if (cover == taskbarCovered) return;
      taskbarCovered = cover;
      try {
        var taskbar = (ITaskbarList2)new TaskbarList();
        try {
          taskbar.HrInit();
          taskbar.MarkFullscreenWindow(Handle, cover);
        } finally { Marshal.FinalReleaseComObject(taskbar); }
      } catch (COMException) { /* Explorer can be unavailable during a session switch. */ }
    }

    [ComImport, Guid("56FDF344-FD6D-11D0-958A-006097C9A090")]
    class TaskbarList { }

    [ComImport, Guid("602D4995-B13A-429B-A66E-1935E44F4317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITaskbarList2 {
      void HrInit();
      void AddTab(IntPtr hwnd);
      void DeleteTab(IntPtr hwnd);
      void ActivateTab(IntPtr hwnd);
      void SetActiveAlt(IntPtr hwnd);
      void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fullscreen);
    }

    protected override void Dispose(bool disposing) {
      base.Dispose(disposing);
      if (disposing) captionButtonFont.Dispose();
    }
  }
}
