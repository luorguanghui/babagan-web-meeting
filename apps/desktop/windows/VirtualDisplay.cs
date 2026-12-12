using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

namespace Babagan {
  // Null denotes a topology that cannot be shared. None means Windows has
  // positively reported that no display target is connected.
  internal sealed class DisplayOutput {
    internal static readonly DisplayOutput None = new DisplayOutput(0, 0, null, Rectangle.Empty);
    internal readonly long Adapter;
    internal readonly uint Target;
    internal readonly bool Identified;
    readonly string name;
    readonly Rectangle bounds;

    internal DisplayOutput(long adapter, uint target, string name, Rectangle bounds) {
      Adapter = adapter; Target = target; this.name = name; this.bounds = bounds;
      Identified = name != null;
    }
    DisplayOutput(string name, Rectangle bounds) { this.name = name; this.bounds = bounds; }
    internal static DisplayOutput Existing(string name, Rectangle bounds) { return new DisplayOutput(name, bounds); }
    internal bool Matches(DisplayOutput other) {
      return this != None && other != null && other != None && name == other.name && bounds == other.bounds
        && (!Identified || (other.Identified && Adapter == other.Adapter && Target == other.Target));
    }
  }

  internal sealed class DisplayLease : IDisposable {
    readonly long adapter;
    readonly uint target;
    IDisposable handle;
    internal DisplayLease(long adapter, uint target, IDisposable handle) {
      this.adapter = adapter; this.target = target; this.handle = handle;
    }
    internal bool Owns(DisplayOutput output) {
      return output != null && output.Identified && output.Adapter == adapter && output.Target == target;
    }
    public void Dispose() {
      var held = Interlocked.Exchange(ref handle, null);
      if (held != null) held.Dispose();
    }
  }

  internal static class WindowsDisplay {
    // Babagan.Idd v1. No third party adapter is opened by this client.
    static Guid InterfaceId = new Guid("ffe78ed5-3f45-4488-994f-fb591a7e41df");
    const uint AcquireDisplay = 0x0022e004;
    const uint ActivePaths = 2;
    const int MoreData = 122;

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct DisplayPath {
      internal long SourceAdapter;
      internal uint SourceId, SourceMode, SourceFlags;
      internal long TargetAdapter;
      internal uint TargetId, TargetMode, Technology, Rotation, Scaling, RefreshNumerator, RefreshDenominator;
      internal uint Scanline, Available, TargetFlags, Flags;
    }
    [StructLayout(LayoutKind.Sequential, Size = 64)]
    struct Mode {}
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode, Pack = 4)]
    struct SourceName {
      internal uint Type, Size;
      internal long Adapter;
      internal uint Id;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] internal string Name;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Arrival {
      internal uint Version, Target;
      internal long Adapter;
    }

    [DllImport("user32.dll")]
    static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
    [DllImport("user32.dll")]
    static extern int QueryDisplayConfig(uint flags, ref uint pathCount, [Out] DisplayPath[] paths,
      ref uint modeCount, [Out] Mode[] modes, IntPtr topology);
    [DllImport("user32.dll")]
    static extern int DisplayConfigGetDeviceInfo(ref SourceName name);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern uint CM_Get_Device_Interface_List_SizeW(out uint size, ref Guid id, string device, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern uint CM_Get_Device_Interface_ListW(ref Guid id, string device, [Out] char[] buffer, uint size, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition,
      uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle handle, uint control, IntPtr input, uint inBytes,
      out Arrival result, uint outBytes, out uint returned, IntPtr overlapped);

    internal static DisplayOutput TopologyFallback(int error, bool secureSession) {
      // QueryDisplayConfig may deny the console query on the lock screen.
      // Preserve only the pre-existing single-screen check in that case.
      // It cannot authorize an IDD attachment or match a previously bound IDD.
      if (error != 5 || !secureSession || SystemInformation.TerminalServerSession ||
          SystemInformation.ScreenOrientation != ScreenOrientation.Angle0 || Screen.AllScreens.Length != 1) return null;
      var primary = Screen.PrimaryScreen;
      return primary == null ? null : DisplayOutput.Existing(primary.DeviceName, primary.Bounds);
    }

    internal static DisplayOutput Read() { return Read(false); }
    internal static DisplayOutput Read(bool secureSession) {
      if (!Environment.UserInteractive) return null;
      for (var attempt = 0; attempt < 3; attempt++) {
        uint count, modes;
        var query = GetDisplayConfigBufferSizes(ActivePaths, out count, out modes);
        if (query != 0) return TopologyFallback(query, secureSession);
        if (count > 256 || modes > 1024) return null;
        count = Math.Max(count, 1u);
        modes = Math.Max(modes, 1u);
        var paths = new DisplayPath[count];
        var status = QueryDisplayConfig(ActivePaths, ref count, paths, ref modes, new Mode[modes], IntPtr.Zero);
        if (status == MoreData) continue;
        if (status != 0) return TopologyFallback(status, secureSession);
        if (count > 1) return null;
        // WinForms can expose a synthetic primary screen when there is no
        // connected target. Only a successful topology query can prove absence.
        if (count == 0 || paths[0].Available == 0) return DisplayOutput.None;
        var path = paths[0];
        if (path.Rotation != 1 || Screen.AllScreens.Length != 1) return null;
        var primary = Screen.PrimaryScreen;
        var name = new SourceName { Type = 1, Size = (uint)Marshal.SizeOf(typeof(SourceName)),
          Adapter = path.SourceAdapter, Id = path.SourceId };
        if (primary == null || DisplayConfigGetDeviceInfo(ref name) != 0 ||
            !String.Equals(name.Name, primary.DeviceName, StringComparison.OrdinalIgnoreCase)) return null;
        return new DisplayOutput(path.TargetAdapter, path.TargetId, name.Name, primary.Bounds);
      }
      return null;
    }

    static string FindInterface() {
      uint size;
      if (CM_Get_Device_Interface_List_SizeW(out size, ref InterfaceId, null, 0) != 0 || size < 3 || size > 32768) return null;
      var buffer = new char[size];
      if (CM_Get_Device_Interface_ListW(ref InterfaceId, null, buffer, size, 0) != 0) return null;
      var end = Array.IndexOf(buffer, '\0');
      return end > 0 && end + 1 < size && buffer[end + 1] == '\0' ? new string(buffer, 0, end) : null;
    }

    internal static bool Present { get { return FindInterface() != null; } }
    internal static bool CanStart(DisplayOutput current) {
      return PersonalDisplay.CanStart(current, current == DisplayOutput.None && Present);
    }

    internal static Task<DisplayLease> Acquire(CancellationToken cancel) {
      return Task.Run<DisplayLease>(() => {
        string path = FindInterface();
        if (path == null || cancel.IsCancellationRequested) return null;
        var handle = CreateFileW(path, 0xc0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        try {
          Arrival arrival;
          uint used, size = (uint)Marshal.SizeOf(typeof(Arrival));
          if (handle.IsInvalid || cancel.IsCancellationRequested ||
              !DeviceIoControl(handle, AcquireDisplay, IntPtr.Zero, 0, out arrival, size, out used, IntPtr.Zero)
              || used != size || arrival.Version != 1) return null;
          var lease = new DisplayLease(arrival.Adapter, arrival.Target, handle);
          handle = null;
          return lease;
        } finally { if (handle != null) handle.Dispose(); }
      }, cancel);
    }
  }

  internal sealed class PersonalDisplay : IDisposable {
    readonly Func<DisplayOutput> read;
    readonly Func<CancellationToken, Task<DisplayLease>> acquire;
    readonly int timeoutMs;
    readonly CancellationTokenSource stopped = new CancellationTokenSource();
    DisplayLease lease;
    bool started, disposed;
    DisplayOutput expected;
    internal bool Preparing { get; private set; }

    internal PersonalDisplay(DisplayOutput initial, Func<DisplayOutput> read,
        Func<CancellationToken, Task<DisplayLease>> acquire, int timeoutMs) {
      expected = initial; this.read = read; this.acquire = acquire; this.timeoutMs = timeoutMs;
      Preparing = true;
    }

    internal static bool CanStart(DisplayOutput current, bool driverPresent) {
      return current != null && (current != DisplayOutput.None || driverPresent);
    }

    internal async Task<bool> Prepare(Func<bool> authorized) {
      if (disposed || started) return false;
      started = true;
      try {
        if (expected == null || !authorized()) return false;
        if (expected != DisplayOutput.None) return Matches();
        if (read() != DisplayOutput.None) return false;
        var token = stopped.Token;
        var clock = Stopwatch.StartNew();
        var pending = acquire(token);
        if (await Task.WhenAny(pending, Task.Delay(timeoutMs, token)) != pending) {
          // Device initialization can finish after a stop or driver timeout.
          DiscardWhenReady(pending);
          return false;
        }
        var arrived = await pending;
        if (arrived == null) return false;
        if (disposed) { arrived.Dispose(); return false; }
        lease = arrived;
        while (!disposed && clock.ElapsedMilliseconds < timeoutMs && authorized()) {
          var current = read();
          if (current != null && current != DisplayOutput.None) {
            if (!lease.Owns(current)) return false;
            expected = current;
            return authorized();
          }
          await Task.Delay(50, token);
        }
        return false;
      } catch (OperationCanceledException) {
        return false;
      } finally { Preparing = false; }
    }

    static void DiscardWhenReady(Task<DisplayLease> pending) {
      pending.ContinueWith(ReleaseLate, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
    }

    static void ReleaseLate(Task<DisplayLease> task) {
      if (task.IsFaulted) task.Exception.Handle(_ => true);
      else if (!task.IsCanceled && task.Result != null) task.Result.Dispose();
    }

    internal bool Matches() { return expected != null && expected.Matches(read()); }
    public void Dispose() {
      if (disposed) return;
      disposed = true;
      expected = null;
      stopped.Cancel();
      stopped.Dispose();
      if (lease != null) lease.Dispose();
    }
  }
}
