import { execFile } from 'node:child_process';
import { NATIVE_CAPTURE_MAX_PIXELS, type NativeCaptureVideoHeight } from '@meeting/contracts';

export interface GpuMonitor { handle: string; width: number; height: number; hdr?: boolean }

/** Resolve the authorized sole active monitor to an actual DXGI output handle. */
export async function getWindowsGpuMonitor(): Promise<GpuMonitor | undefined> {
  if (process.platform !== 'win32') return undefined;
  const script = `Add-Type -TypeDefinition @'
using System;
using System.Globalization;
using System.Runtime.InteropServices;
public static class BabaganCaptureMonitor {
  [StructLayout(LayoutKind.Sequential)]
  struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  struct Info { public int Size; public Rect Monitor, Work; public uint Flags; }
  delegate bool MonitorCallback(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorCallback callback, IntPtr data);
  [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")] static extern bool GetMonitorInfo(IntPtr monitor, ref Info info);
  // Query the active display path, not the panel's advertised HDR capability.
  // LUID uses two 32-bit fields, including in a 64-bit process.
  [StructLayout(LayoutKind.Sequential)]
  struct Luid { public uint Low; public int High; }
  [StructLayout(LayoutKind.Explicit, Size=72)]
  struct PathInfo {
    [FieldOffset(20)] public Luid TargetAdapter;
    [FieldOffset(28)] public uint TargetId;
  }
  [StructLayout(LayoutKind.Sequential, Size=64)]
  struct ModeInfo { }
  [StructLayout(LayoutKind.Sequential)]
  struct ColorInfo {
    public uint Type, Size;
    public Luid Adapter;
    public uint Id, Flags, Encoding, BitsPerChannel, ActiveColorMode;
  }
  [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
  [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref uint paths, [Out] PathInfo[] pathInfo,
    ref uint modes, [Out] ModeInfo[] modeInfo, IntPtr topology);
  [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(ref ColorInfo info);
  static bool HdrActive() {
    const uint ActivePaths = 2, GetColorInfo2 = 15, GetColorInfo = 9, Hdr = 2;
    uint paths, modes;
    if (GetDisplayConfigBufferSizes(ActivePaths, out paths, out modes) != 0 || paths == 0) return false;
    var active = new PathInfo[paths];
    if (QueryDisplayConfig(ActivePaths, ref paths, active, ref modes, new ModeInfo[modes], IntPtr.Zero) != 0
        || paths != 1) return false;
    var color = new ColorInfo { Type = GetColorInfo2, Size = (uint)Marshal.SizeOf(typeof(ColorInfo)),
      Adapter = active[0].TargetAdapter, Id = active[0].TargetId };
    if (DisplayConfigGetDeviceInfo(ref color) == 0) return color.ActiveColorMode == Hdr;
    // Earlier Windows: advancedColorEnabled, excluding wideColorEnforced (SDR).
    color.Type = GetColorInfo;
    color.Size -= sizeof(uint);
    return DisplayConfigGetDeviceInfo(ref color) == 0 && (color.Flags & 6) == 2;
  }
  public static string SoleActive() {
    SetProcessDPIAware();
    int count = 0;
    IntPtr handle = IntPtr.Zero;
    bool listed = EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (monitor, dc, rect, data) => {
      handle = monitor;
      count++;
      return true;
    }, IntPtr.Zero);
    if (!listed || count != 1) return "";
    var info = new Info { Size = Marshal.SizeOf(typeof(Info)) };
    if (!GetMonitorInfo(handle, ref info) || (info.Flags & 1) == 0) return "";
    return String.Format(CultureInfo.InvariantCulture, "{0} {1} {2} {3}", unchecked((ulong)handle.ToInt64()),
      info.Monitor.Right - info.Monitor.Left, info.Monitor.Bottom - info.Monitor.Top, HdrActive() ? 1 : 0);
  }
}
'@
[BabaganCaptureMonitor]::SoleActive()`;
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, shell: false, timeout: 5000, maxBuffer: 4096 }, (error, stdout) => {
        const match = !error && /^([1-9]\d{0,19}) ([1-9]\d{0,4}) ([1-9]\d{0,4}) ([01])$/.exec(stdout.trim());
        resolve(match ? { handle: match[1]!, width: Number(match[2]), height: Number(match[3]), hdr: match[4] === '1' } : undefined);
      });
  });
}

export function captureOutputSize({ width, height }: Pick<GpuMonitor, 'width' | 'height'>,
  maxVideoHeight: NativeCaptureVideoHeight = 1080): { width: number; height: number } | undefined {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 192 || height < 128) return undefined;
  const ratio = Math.min(1, maxVideoHeight / Math.min(width, height), 4096 / Math.max(width, height),
    Math.sqrt(NATIVE_CAPTURE_MAX_PIXELS / (width * height)));
  const output = { width: Math.floor(width * ratio / 2) * 2, height: Math.floor(height * ratio / 2) * 2 };
  return output.width >= 192 && output.height >= 128 ? output : undefined;
}
