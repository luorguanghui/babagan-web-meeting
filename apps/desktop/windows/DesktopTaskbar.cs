using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Automation;

namespace Babagan {
  internal static class DesktopTaskbar {
    internal static readonly int CreatedMessage = RegisterWindowMessage("TaskbarCreated");

    internal static void MarkFullscreenWindow(IntPtr window, bool fullscreen) {
      Update(taskbar => taskbar.MarkFullscreenWindow(window, fullscreen));
    }

    internal static void RemoveButton(IntPtr window) {
      Update(taskbar => taskbar.DeleteTab(window));
    }

    static void Update(Action<ITaskbarList2> change) {
      // COM activation can block on a desktop where Explorer has no taskbar.
      if (FindWindow("Shell_TrayWnd", null) == IntPtr.Zero) return;
      try {
        var taskbar = (ITaskbarList2)new TaskbarList();
        try {
          taskbar.HrInit();
          change(taskbar);
        } finally { Marshal.FinalReleaseComObject(taskbar); }
      } catch (COMException) { /* Explorer can be unavailable during a session switch. */ }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int RegisterWindowMessage(string message);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string className, string title);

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
  }

  internal sealed class SharingTaskbar : IDisposable {
    const uint ObjectShow = 0x8002, OutOfContext = 0;
    const int WindowObject = 0, Self = 0, RootWindow = 2, Owner = 4;
    const int ExtendedStyle = -20, Topmost = 0x00000008;
    const string SharingViewClass = "ScreenCaptureNotificationUIViews";
    readonly WinEventCallback windowEvent;
    readonly Action<IntPtr> removeButton;
    uint browserProcessId;
    IntPtr hook;

    internal SharingTaskbar(Action<IntPtr> removeButton) {
      this.removeButton = removeButton;
      windowEvent = OnWindowShown;
    }

    // ScreenCaptureStarting happens before WebView2 opens its normal consent
    // picker. Each client uses its own WebView profile and browser process.
    internal void Observe(uint processId) {
      if (processId == 0 || (processId == browserProcessId && hook != IntPtr.Zero)) return;
      Dispose();
      browserProcessId = processId;
      hook = SetWinEventHook(ObjectShow, ObjectShow, IntPtr.Zero, windowEvent, processId, 0, OutOfContext);
    }

    // Explorer can rebuild the taskbar during a share without showing the bar again.
    internal void Refresh() {
      if (browserProcessId == 0) return;
      EnumWindows((window, data) => { CheckWindow(window); return true; }, IntPtr.Zero);
    }

    void OnWindowShown(IntPtr source, uint type, IntPtr window, int objectId, int childId, uint thread, uint time) {
      if (source == hook && objectId == WindowObject && childId == Self) CheckWindow(window);
    }

    async void CheckWindow(IntPtr window) {
      var processId = browserProcessId;
      if (!IsCandidate(window, processId)) return;

      // Avoid blocking the WinForms thread on cross-process accessibility calls.
      // The native Views class identifies the notification without localized titles.
      // Explorer also needs time to process the window's initial show.
      await Task.Delay(150);
      if (processId != browserProcessId || !IsCandidate(window, processId)) return;
      if (await Task.Run(() => HasSharingView(window, processId))
          && processId == browserProcessId && IsCandidate(window, processId)) removeButton(window);
    }

    static bool IsCandidate(IntPtr window, uint processId) {
      if (processId == 0 || window == IntPtr.Zero || !IsWindowVisible(window)) return false;
      uint ownerProcessId;
      GetWindowThreadProcessId(window, out ownerProcessId);
      if (ownerProcessId != processId || GetAncestor(window, RootWindow) != window || GetWindow(window, Owner) != IntPtr.Zero
          || (GetWindowLong(window, ExtendedStyle) & Topmost) == 0) return false;
      var name = new StringBuilder(64);
      return GetClassName(window, name, name.Capacity) > 0 && name.ToString() == "Chrome_WidgetWin_1";
    }

    static bool HasSharingView(IntPtr window, uint processId) {
      try {
        var root = AutomationElement.FromHandle(window);
        if (root.Current.ProcessId != processId) return false;
        var view = root.FindFirst(TreeScope.Descendants,
          new PropertyCondition(AutomationElement.ClassNameProperty, SharingViewClass));
        return view != null && view.Current.ProcessId == processId;
      } catch (ElementNotAvailableException) { return false; }
      catch (COMException) { return false; }
      catch (ArgumentException) { return false; } // The browser can close the HWND before FromHandle.
    }

    public void Dispose() {
      if (hook != IntPtr.Zero) UnhookWinEvent(hook);
      hook = IntPtr.Zero;
      browserProcessId = 0;
    }

    delegate void WinEventCallback(IntPtr hook, uint type, IntPtr window, int objectId, int childId, uint thread, uint time);
    delegate bool EnumWindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module,
      WinEventCallback callback, uint processId, uint thread, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, int flags);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, int command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int count);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  }
}
