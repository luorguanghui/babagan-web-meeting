using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace Babagan {
  internal static class ShellIdentity {
    internal const string AppId = "Babagan.Meeting.Desktop";
    internal const string ShortcutName = "Babagan 客户端.lnk";
    internal const string UninstallShortcut = "卸载 Babagan 客户端.lnk";

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropertyValue value);

    internal static void ApplyToProcess() { SetCurrentProcessExplicitAppUserModelID(AppId); }

    internal static string Desktop { get { return Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory); } }
    internal static string Programs { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Babagan"); } }

    internal static void WriteShortcut(string executable, string folder, bool uninstall = false) {
      if (!Path.IsPathRooted(folder)) return;
      Directory.CreateDirectory(folder);
      var filename = Path.Combine(folder, uninstall ? UninstallShortcut : ShortcutName);
      if (File.Exists(filename) && !Targets(filename, executable)) return;
      dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
      dynamic shortcut = null;
      try {
        shortcut = shell.CreateShortcut(filename);
        shortcut.TargetPath = executable;
        shortcut.WorkingDirectory = Path.GetDirectoryName(executable);
        shortcut.Arguments = "";
        shortcut.Description = uninstall ? "卸载 Babagan 客户端" : "Babagan Windows 会议客户端";
        shortcut.IconLocation = executable + ",0";
        shortcut.Save();
      } finally {
        if (shortcut != null) Marshal.FinalReleaseComObject(shortcut);
        Marshal.FinalReleaseComObject(shell);
      }
      if (!uninstall) StampShortcut(filename, executable);
    }

    internal static bool Targets(string filename, string executable) {
      if (!File.Exists(filename) || (File.GetAttributes(filename) & FileAttributes.ReparsePoint) != 0) return false;
      var link = new ShellLink();
      try {
        ((IPersistFile)link).Load(filename, 0);
        return Targets(link, executable);
      } finally { Marshal.FinalReleaseComObject(link); }
    }

    static bool Targets(ShellLink link, string executable) {
      var target = new StringBuilder(32768);
      Marshal.ThrowExceptionForHR(((IShellLink)link).GetPath(target, target.Capacity, IntPtr.Zero, 4));
      return String.Equals(target.ToString(), executable, StringComparison.OrdinalIgnoreCase);
    }

    internal static void RemoveShortcut(string executable, string folder, string name) {
      if (!Path.IsPathRooted(folder)) return;
      var filename = Path.Combine(folder, name);
      if (Targets(filename, executable)) File.Delete(filename);
    }

    internal static void StampInstalledShortcuts() {
      var executable = Path.Combine(Package.Root, "Babagan.exe");
      foreach (var folder in new[] { Desktop, Programs }) {
        if (!Path.IsPathRooted(folder)) continue;
        try { StampShortcut(Path.Combine(folder, ShortcutName), executable); }
        catch (COMException) { /* A shortcut can be unavailable without preventing a meeting. */ }
        catch (IOException) {}
        catch (UnauthorizedAccessException) {}
      }
    }

    internal static bool StampShortcut(string filename, string executable) {
      if (!File.Exists(filename) || (File.GetAttributes(filename) & FileAttributes.ReparsePoint) != 0) return false;
      var link = new ShellLink();
      try {
        var persisted = (IPersistFile)link;
        persisted.Load(filename, 2); // STGM_READWRITE
        if (!Targets(link, executable)) return false;
        var store = (IPropertyStore)link;
        var key = AppIdKey();
        if (ReadAppId(store, ref key) == AppId) return true;
        var value = new PropertyValue { Type = 31, Pointer = Marshal.StringToCoTaskMemUni(AppId) };
        try { Marshal.ThrowExceptionForHR(store.SetValue(ref key, ref value)); }
        finally { PropVariantClear(ref value); }
        Marshal.ThrowExceptionForHR(store.Commit());
        persisted.Save(filename, true);
        return true;
      } finally { Marshal.FinalReleaseComObject(link); }
    }

    internal static string ReadShortcutAppId(string filename) {
      var link = new ShellLink();
      try {
        ((IPersistFile)link).Load(filename, 0);
        var key = AppIdKey();
        return ReadAppId((IPropertyStore)link, ref key);
      } finally { Marshal.FinalReleaseComObject(link); }
    }

    static PropertyKey AppIdKey() {
      return new PropertyKey { Format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Id = 5 };
    }

    static string ReadAppId(IPropertyStore store, ref PropertyKey key) {
      PropertyValue value;
      Marshal.ThrowExceptionForHR(store.GetValue(ref key, out value));
      try { return value.Type == 31 ? Marshal.PtrToStringUni(value.Pointer) : null; }
      finally { PropVariantClear(ref value); }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PropertyKey { public Guid Format; public uint Id; }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct PropertyValue {
      [FieldOffset(0)] public ushort Type;
      [FieldOffset(8)] public IntPtr Pointer;
    }

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLink {}

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLink {
      [PreserveSig] int GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int capacity, IntPtr data, uint flags);
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore {
      [PreserveSig] int GetCount(out uint count);
      [PreserveSig] int GetAt(uint index, out PropertyKey key);
      [PreserveSig] int GetValue(ref PropertyKey key, out PropertyValue value);
      [PreserveSig] int SetValue(ref PropertyKey key, ref PropertyValue value);
      [PreserveSig] int Commit();
    }
  }
}
