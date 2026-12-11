using System;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace Babagan {
  internal sealed class PrivilegedServiceReceipt {
    public string version;
    public int serviceProtocol;
    public string revision;
  }

  internal static class PrivilegedProtocol {
    internal const string ServiceName = "BabaganRemoteService";
    internal const string ServiceDisplayName = "Babagan Remote Assistance Service";
    internal const string ServiceDescription = "Provides secure desktop (UAC) screen capture and elevated window remote input for Babagan desktop client.";
    internal const string ServicePipeName = "BabaganRemoteService.v1";
    internal const int ServiceProtocolVersion = 1;
    internal const string ServiceReceiptFile = "service-version.json";
    internal static readonly string BundledServiceRevision = ReadBundledServiceRevision();

    internal static string ServiceInstallDir {
      get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Babagan", "Service"); }
    }

    static string ReadBundledServiceRevision() {
      using (var resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("service-revision.txt")) {
        if (resource == null || resource.Length > 128) return null;
        using (var reader = new StreamReader(resource)) {
          var digest = reader.ReadToEnd().Trim();
          return ValidServiceRevision(digest) ? digest : null;
        }
      }
    }

    internal static bool ValidServiceRevision(string value) {
      return value != null && Regex.IsMatch(value, @"\A[a-f0-9]{64}\z");
    }

    internal static PrivilegedServiceReceipt ReadServiceReceipt(string directory) {
      try {
        var path = Package.Child(directory, ServiceReceiptFile);
        if (File.Exists(path) && new FileInfo(path).Length <= 4096)
          return Package.Json().Deserialize<PrivilegedServiceReceipt>(File.ReadAllText(path));
      } catch (IOException) {}
      catch (UnauthorizedAccessException) {}
      catch (ArgumentException) {}
      catch (InvalidOperationException) {}
      return null;
    }

    internal static bool ShouldUpgradeService(PrivilegedServiceReceipt receipt, string clientVersion, string revision) {
      Version installed, bundled;
      return receipt != null && ValidServiceRevision(revision) && receipt.revision != revision
        && Version.TryParse(receipt.version, out installed) && Version.TryParse(clientVersion, out bundled) && installed < bundled;
    }

    internal static string RandomHex(int byteCount) {
      var bytes = new byte[byteCount];
      using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
      return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    internal static bool FixedTimeEquals(string a, string b) {
      if (a == null || b == null || a.Length != b.Length) return false;
      int diff = 0;
      for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
      return diff == 0;
    }

    internal static bool ValidAgentPipeName(string value) {
      return !String.IsNullOrEmpty(value) && Regex.IsMatch(value, @"\ABabaganAgent\.[a-f0-9]{32}\z");
    }

    internal static bool ValidCapturePipeName(string value) {
      return !String.IsNullOrEmpty(value) && Regex.IsMatch(value, @"\ABabaganCapture\.[a-f0-9]{32}\z");
    }

    internal static bool ValidSecretToken(string value) {
      return !String.IsNullOrEmpty(value) && Regex.IsMatch(value, @"\A[a-f0-9]{64}\z");
    }

    internal static bool ValidSidString(string value) {
      return !String.IsNullOrEmpty(value) && Regex.IsMatch(value, @"\AS-1-[0-9-]{3,120}\z");
    }

    internal static bool IsAdministrator() {
      using (var identity = WindowsIdentity.GetCurrent()) {
        return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
      }
    }

    internal static bool IsDefaultDesktopName(string name) {
      return String.Equals(name, "Default", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool QueryInputDesktopName(out string desktopName) {
      desktopName = null;
      var desk = OpenInputDesktop(0x0001, false, 0x10000000);
      if (desk == IntPtr.Zero) desk = OpenInputDesktop(0, false, 0x0001);
      if (desk == IntPtr.Zero) return false;
      try {
        desktopName = ReadDesktopName(desk);
        return !String.IsNullOrEmpty(desktopName);
      } finally { CloseDesktop(desk); }
    }

    // Keep the thread's assigned handle open until the next successful switch or thread exit.
    internal static bool SyncInputDesktopToCurrentThread(ref IntPtr assignedDesktop, ref string assignedName) {
      var desk = OpenInputDesktop(0x0001, false, 0x10000000);
      if (desk == IntPtr.Zero) desk = OpenInputDesktop(0, false, 0x10000000);
      if (desk == IntPtr.Zero) return false;
      try {
        var name = ReadDesktopName(desk);
        if (String.IsNullOrEmpty(name)) return false;
        if (assignedDesktop != IntPtr.Zero && String.Equals(name, assignedName, StringComparison.OrdinalIgnoreCase)) return true;
        if (!SetThreadDesktop(desk)) return false;
        CloseAssignedDesktop(assignedDesktop);
        assignedDesktop = desk;
        assignedName = name;
        return true;
      } finally {
        if (desk != assignedDesktop) CloseDesktop(desk);
      }
    }

    internal static void CloseAssignedDesktop(IntPtr desk) {
      if (desk != IntPtr.Zero) CloseDesktop(desk);
    }

    static string ReadDesktopName(IntPtr desk) {
      var name = new StringBuilder(128);
      uint needed;
      if (!GetUserObjectInformation(desk, 2, name, 256, out needed)) return null;
      return name.ToString();
    }

    internal static SafePipeHandle CreateSecureNamedPipe(string pipeName, string sddl, int maxInstances = 8, int outBuffer = 65536, int inBuffer = 65536) {
      IntPtr sd = IntPtr.Zero;
      uint sdLen;
      if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out sd, out sdLen)) {
        throw new IOException("Unable to construct pipe security descriptor: " + Marshal.GetLastWin32Error());
      }
      try {
        var sa = new SECURITY_ATTRIBUTES {
          nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
          lpSecurityDescriptor = sd,
          bInheritHandle = false
        };
        // PIPE_ACCESS_DUPLEX (3), PIPE_TYPE_BYTE (0) | PIPE_READMODE_BYTE (0) | PIPE_WAIT (0) | PIPE_REJECT_REMOTE_CLIENTS (8)
        var handle = CreateNamedPipe(
          @"\\.\pipe\" + pipeName,
          0x00000003,
          0x00000008,
          (uint)maxInstances,
          (uint)outBuffer,
          (uint)inBuffer,
          5000,
          ref sa);
        if (handle.IsInvalid) {
          throw new IOException("CreateNamedPipe failed: " + Marshal.GetLastWin32Error());
        }
        return handle;
      } finally {
        if (sd != IntPtr.Zero) LocalFree(sd);
      }
    }

    internal static bool WaitForPipeClient(SafePipeHandle pipe, out uint clientPid) {
      clientPid = 0;
      if (!ConnectNamedPipe(pipe, IntPtr.Zero)) {
        int err = Marshal.GetLastWin32Error();
        if (err != 535) return false; // ERROR_PIPE_CONNECTED is normal if client connected before ConnectNamedPipe.
      }
      return GetNamedPipeClientProcessId(pipe, out clientPid) && clientPid != 0;
    }

    internal static bool TryGetProcessSessionId(uint pid, out uint sessionId) {
      return ProcessIdToSessionId(pid, out sessionId);
    }

    internal static string TryGetProcessUserSid(uint pid) {
      IntPtr proc = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
      if (proc == IntPtr.Zero) return null;
      try {
        IntPtr token;
        if (!OpenProcessToken(proc, 0x0008 /* TOKEN_QUERY */, out token)) return null;
        try {
          uint needed = 0;
          GetTokenInformation(token, 1 /* TokenUser */, IntPtr.Zero, 0, out needed);
          if (needed == 0 || needed > 4096) return null;
          IntPtr buf = Marshal.AllocHGlobal((int)needed);
          try {
            if (!GetTokenInformation(token, 1, buf, needed, out needed)) return null;
            IntPtr sidPtr = Marshal.ReadIntPtr(buf);
            IntPtr sidStrPtr;
            if (!ConvertSidToStringSid(sidPtr, out sidStrPtr)) return null;
            try { return Marshal.PtrToStringUni(sidStrPtr); }
            finally { LocalFree(sidStrPtr); }
          } finally { Marshal.FreeHGlobal(buf); }
        } finally { CloseHandle(token); }
      } finally { CloseHandle(proc); }
    }

    internal static string TryGetProcessImagePath(uint pid) {
      IntPtr proc = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
      if (proc == IntPtr.Zero) return null;
      try {
        var sb = new StringBuilder(1024);
        uint size = (uint)sb.Capacity;
        if (!QueryFullProcessImageName(proc, 0, sb, ref size)) return null;
        return sb.ToString();
      } finally { CloseHandle(proc); }
    }

    internal static string ReadBoundedLine(Stream stream, int maxBytes = 16384) {
      var bytes = new MemoryStream();
      int b;
      while ((b = stream.ReadByte()) != -1) {
        if (b == '\n') break;
        if (b == '\r') continue;
        if (bytes.Length >= maxBytes) throw new InvalidDataException("IPC line exceeded limit.");
        bytes.WriteByte((byte)b);
      }
      if (b == -1 && bytes.Length == 0) return null;
      return Encoding.UTF8.GetString(bytes.ToArray());
    }

    internal static void WriteLine(Stream stream, string line) {
      var data = Encoding.UTF8.GetBytes(line + "\n");
      stream.Write(data, 0, data.Length);
      stream.Flush();
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct SECURITY_ATTRIBUTES {
      internal int nLength;
      internal IntPtr lpSecurityDescriptor;
      [MarshalAs(UnmanagedType.Bool)] internal bool bInheritHandle;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint revision, out IntPtr sd, out uint sdSize);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr stringSid);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr LocalFree(IntPtr hMem);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafePipeHandle CreateNamedPipe(string lpName, uint dwOpenMode, uint dwPipeMode, uint nMaxInstances, uint nOutBufferSize, uint nInBufferSize, uint nDefaultTimeOut, ref SECURITY_ATTRIBUTES lpSecurityAttributes);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool ConnectNamedPipe(SafePipeHandle hNamedPipe, IntPtr lpOverlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint clientProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool CloseHandle(IntPtr hObject);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr tokenHandle, int tokenInformationClass, IntPtr tokenInformation, uint tokenInformationLength, out uint returnLength);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);
    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetThreadDesktop(IntPtr hDesktop);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  }
}
