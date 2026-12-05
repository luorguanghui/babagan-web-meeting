using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace Babagan {
  internal sealed class ClipboardFileEntry {
    internal int Index;
    internal string Name;
    internal string FullPath;
    internal long Size;
    internal long LastModifiedMs;
    internal int TaskId;
  }

  internal sealed class ClipboardChangeNotification {
    internal int Seq;
    internal string Mode; // "text" | "formats"
    internal string Text;
    internal List<string> Formats;
    internal List<ClipboardFileEntry> Files;
  }

  internal static class ClipboardFormatCatalog {
    internal const uint CfText = 1;
    internal const uint CfBitmap = 2;
    internal const uint CfDib = 8;
    internal const uint CfUnicodeText = 13;
    internal const uint CfEnhMetaFile = 14;
    internal const uint CfHDrop = 15;
    internal const uint CfDspEnhMetaFile = 0x8E;

    internal static readonly uint CfHtmlFormat = RegisterClipboardFormat("HTML Format");
    internal static readonly uint CfPng = RegisterClipboardFormat("PNG");
    internal static readonly uint CfFileGroupDescriptorW = RegisterClipboardFormat("FileGroupDescriptorW");
    internal static readonly uint CfFileContents = RegisterClipboardFormat("FileContents");
    internal static readonly uint CfPreferredDropEffect = RegisterClipboardFormat("Preferred DropEffect");

    internal static bool ShouldSkipWireFormat(uint formatId, string formatName, bool fileTransferBlocked) {
      if (formatId == CfBitmap) return true; // Skip redundant DDB handle; use CF_DIB / PNG.
      if (!String.IsNullOrEmpty(formatName)) {
        if (String.Equals(formatName, "DataObject", StringComparison.OrdinalIgnoreCase)
            || String.Equals(formatName, "Ole Private Data", StringComparison.OrdinalIgnoreCase)) {
          return true;
        }
      }
      if (fileTransferBlocked && IsFileRelatedFormat(formatId, formatName)) return true;
      return false;
    }

    internal static bool IsFileRelatedFormat(uint formatId, string formatName) {
      if (formatId == CfHDrop || formatId == CfFileGroupDescriptorW || formatId == CfFileContents
          || formatId == CfPreferredDropEffect) {
        return true;
      }
      if (String.IsNullOrEmpty(formatName)) return false;
      return String.Equals(formatName, "FileGroupDescriptorW", StringComparison.OrdinalIgnoreCase)
        || String.Equals(formatName, "FileGroupDescriptor", StringComparison.OrdinalIgnoreCase)
        || String.Equals(formatName, "FileContents", StringComparison.OrdinalIgnoreCase)
        || String.Equals(formatName, "Preferred DropEffect", StringComparison.OrdinalIgnoreCase);
    }

    internal static string ToAppleUti(string canonicalFormat) {
      switch (canonicalFormat) {
        case "text/plain": return "public.utf16-plain-text";
        case "text/html": return "public.html";
        case "image/png": return "public.tiff";
        case "files": return "public.file-url";
        default: return null;
      }
    }

    internal static string FromAppleUti(string uti) {
      if (String.IsNullOrEmpty(uti)) return null;
      switch (uti.ToLowerInvariant()) {
        case "public.utf16-plain-text":
        case "public.utf8-plain-text":
        case "public.plain-text":
          return "text/plain";
        case "public.html":
          return "text/html";
        case "public.tiff":
        case "public.png":
          return "image/png";
        case "public.file-url":
          return "files";
        default:
          return null;
      }
    }

    internal static string ToCanonicalFormat(uint formatId, string formatName) {
      if (formatId == CfUnicodeText || formatId == CfText) return "text/plain";
      if (formatId == CfDib || (CfPng != 0 && formatId == CfPng)
          || String.Equals(formatName, "PNG", StringComparison.OrdinalIgnoreCase)) return "image/png";
      if ((CfHtmlFormat != 0 && formatId == CfHtmlFormat)
          || String.Equals(formatName, "HTML Format", StringComparison.OrdinalIgnoreCase)) return "text/html";
      if (IsFileRelatedFormat(formatId, formatName)) return "files";
      return null;
    }

    internal static byte[] BuildWindowsHtmlFormat(string htmlUtf8) {
      string body = htmlUtf8 ?? String.Empty;
      const string prefix = "<html>\r\n<body>\r\n<!--StartFragment-->";
      const string suffix = "<!--EndFragment-->\r\n</body>\r\n</html>";
      const string headerTemplate = "Version:0.9\r\nStartHTML:{0:0000000000}\r\nEndHTML:{1:0000000000}\r\nStartFragment:{2:0000000000}\r\nEndFragment:{3:0000000000}\r\n";
      int headerLen = String.Format(CultureInfo.InvariantCulture, headerTemplate, 0, 0, 0, 0).Length;
      byte[] prefixBytes = Encoding.UTF8.GetBytes(prefix);
      byte[] bodyBytes = Encoding.UTF8.GetBytes(body);
      byte[] suffixBytes = Encoding.UTF8.GetBytes(suffix);
      int startHtml = headerLen;
      int startFragment = startHtml + prefixBytes.Length;
      int endFragment = startFragment + bodyBytes.Length;
      int endHtml = endFragment + suffixBytes.Length;
      string header = String.Format(CultureInfo.InvariantCulture, headerTemplate, startHtml, endHtml, startFragment, endFragment);
      byte[] headerBytes = Encoding.UTF8.GetBytes(header);
      byte[] result = new byte[endHtml + 1]; // Null-terminated UTF-8 CF_HTML payload.
      Buffer.BlockCopy(headerBytes, 0, result, 0, headerBytes.Length);
      Buffer.BlockCopy(prefixBytes, 0, result, startHtml, prefixBytes.Length);
      Buffer.BlockCopy(bodyBytes, 0, result, startFragment, bodyBytes.Length);
      Buffer.BlockCopy(suffixBytes, 0, result, endFragment, suffixBytes.Length);
      result[endHtml] = 0;
      return result;
    }

    internal static string ExtractHtmlFromWindowsFormat(byte[] raw) {
      if (raw == null || raw.Length == 0) return String.Empty;
      int len = raw.Length;
      while (len > 0 && raw[len - 1] == 0) len--;
      string full = Encoding.UTF8.GetString(raw, 0, len);
      int startFrag = ParseHeaderOffset(full, "StartFragment:");
      int endFrag = ParseHeaderOffset(full, "EndFragment:");
      if (startFrag >= 0 && endFrag > startFrag && endFrag <= len) {
        return Encoding.UTF8.GetString(raw, startFrag, endFrag - startFrag);
      }
      int startHtml = ParseHeaderOffset(full, "StartHTML:");
      int endHtml = ParseHeaderOffset(full, "EndHTML:");
      if (startHtml >= 0 && endHtml > startHtml && endHtml <= len) {
        return Encoding.UTF8.GetString(raw, startHtml, endHtml - startHtml);
      }
      return full;
    }

    static int ParseHeaderOffset(string header, string key) {
      int idx = header.IndexOf(key, StringComparison.OrdinalIgnoreCase);
      if (idx < 0) return -1;
      idx += key.Length;
      int end = idx;
      while (end < header.Length && header[end] >= '0' && header[end] <= '9') end++;
      int value;
      return end > idx && Int32.TryParse(header.Substring(idx, end - idx), NumberStyles.None, CultureInfo.InvariantCulture, out value) ? value : -1;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern uint RegisterClipboardFormat(string name);
  }

  internal static class ClipboardNoiseFilter {
    internal struct NoiseRule {
      internal string ProcessName;
      internal string WindowClass;
    }

    // 3rd-party clipboard noise / loop-storm filter table (16 §4.4 & §5.1).
    static readonly NoiseRule[] Rules = {
      new NoiseRule { ProcessName = "rdpclip.exe", WindowClass = "" },
      new NoiseRule { ProcessName = "", WindowClass = "CLIPBRDWNDCLASS" },
      new NoiseRule { ProcessName = "", WindowClass = "CClipboardViewer" },
      new NoiseRule { ProcessName = "", WindowClass = "CClipboardThread" },
      new NoiseRule { ProcessName = "sogoucloud.exe", WindowClass = "" },
      new NoiseRule { ProcessName = "wetype_service.exe", WindowClass = "" }
    };

    internal static bool IsThirdPartyNoise(string processName, string windowClass) {
      string proc = processName ?? String.Empty;
      string cls = windowClass ?? String.Empty;
      for (int i = 0; i < Rules.Length; i++) {
        var rule = Rules[i];
        bool procMatch = String.IsNullOrEmpty(rule.ProcessName)
          || String.Equals(proc, rule.ProcessName, StringComparison.OrdinalIgnoreCase);
        if (!procMatch) continue;
        bool clsMatch = String.IsNullOrEmpty(rule.WindowClass)
          || String.Equals(cls, rule.WindowClass, StringComparison.OrdinalIgnoreCase);
        if (clsMatch) return true;
      }
      return false;
    }

    internal static bool IsThirdPartyNoise(IntPtr ownerHwnd) {
      if (ownerHwnd == IntPtr.Zero) return false;
      var cls = new StringBuilder(256);
      GetClassName(ownerHwnd, cls, cls.Capacity);
      uint pid;
      GetWindowThreadProcessId(ownerHwnd, out pid);
      string imagePath = pid != 0 ? PrivilegedProtocol.TryGetProcessImagePath(pid) : null;
      string baseName = !String.IsNullOrEmpty(imagePath) ? Path.GetFileName(imagePath) : String.Empty;
      return IsThirdPartyNoise(baseName, cls.ToString());
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  }

  internal static class RemoteClipboard {
    internal const int TextLimit = 2048;
    internal const int InstantTextLimit = 8192;
    internal const int MaxPayloadBytes = 16 * 1024 * 1024;
    internal const long MaxFileBytes = 200L * 1024 * 1024;
    internal const int MaxFileCount = 32;
    const uint MovableMemory = 2;
    const int OpenAttempts = 5, OpenRetryDelayMs = 15;
    internal static int SelfWriting;
    static readonly object ClipboardSyncLock = new object();
    static int dropFileTaskCounter;
    static int currentDropFileTaskId;

    internal static bool IsSelfWriting { get { return Volatile.Read(ref SelfWriting) != 0; } }

    internal static bool ValidText(string text) {
      return ValidBoundedText(text, TextLimit);
    }

    internal static bool ValidInstantText(string text) {
      return ValidBoundedText(text, InstantTextLimit);
    }

    internal static bool ValidBoundedText(string text, int maxChars) {
      if (text == null || text.Length > maxChars || text.IndexOf('\0') >= 0) return false;
      for (int i = 0; i < text.Length; i++) {
        if (!Char.IsSurrogate(text[i])) continue;
        if (!Char.IsSurrogatePair(text, i)) return false;
        i++;
      }
      return true;
    }

    internal static bool TryOpen(Func<bool> open, Func<bool> authorized) {
      for (int attempt = 0; attempt < OpenAttempts; attempt++) {
        if (attempt > 0) Thread.Sleep(OpenRetryDelayMs);
        if (!authorized()) return false;
        if (open()) return true;
      }
      return false;
    }

    // Legacy pull read: null signals refused access, a busy clipboard, or invalid data.
    internal static string Read(Func<bool> authorized) {
      return ReadTextBounded(authorized, TextLimit);
    }

    internal static string ReadTextBounded(Func<bool> authorized, int maxChars) {
      lock (ClipboardSyncLock) {
        if (!TryOpen(() => OpenClipboard(IntPtr.Zero), authorized)) return null;
        try {
          if (!authorized()) return null;
          if (!IsClipboardFormatAvailable(ClipboardFormatCatalog.CfUnicodeText)) return String.Empty;
          var memory = GetClipboardData(ClipboardFormatCatalog.CfUnicodeText);
          if (memory == IntPtr.Zero) return null;
          var count = (int)Math.Min((ulong)maxChars * 2 + 1, GlobalSize(memory).ToUInt64() / 2);
          if (count == 0) return null;
          var data = GlobalLock(memory);
          if (data == IntPtr.Zero) return null;
          try {
            var buffer = Marshal.PtrToStringUni(data, count);
            var end = buffer.IndexOf('\0');
            if (end < 0) return null;
            var text = LineFeeds(buffer.Substring(0, end));
            return ValidBoundedText(text, maxChars) ? text : null;
          } finally { GlobalUnlock(memory); }
        } finally { CloseClipboard(); }
      }
    }

    internal static bool Write(IntPtr owner, string text, Func<bool> authorized) {
      return WriteBoundedText(owner, text, TextLimit, authorized);
    }

    internal static bool WriteBoundedText(IntPtr owner, string text, int maxChars, Func<bool> authorized) {
      if (!ValidBoundedText(text, maxChars) || text.Length == 0 || owner == IntPtr.Zero) return false;
      IntPtr memory = AllocUnicodeGlobal(LineFeeds(text).Replace("\n", "\r\n"));
      if (memory == IntPtr.Zero) return false;
      lock (ClipboardSyncLock) {
        try {
          if (!TryOpen(() => OpenClipboard(owner), authorized)) return false;
          Interlocked.Increment(ref SelfWriting);
          try {
            if (!authorized()) return false;
            if (!EmptyClipboard() || SetClipboardData(ClipboardFormatCatalog.CfUnicodeText, memory) == IntPtr.Zero) return false;
            memory = IntPtr.Zero; // Windows owns the handle after SetClipboardData succeeds.
            return true;
          } finally {
            CloseClipboard();
            Interlocked.Decrement(ref SelfWriting);
          }
        } finally { if (memory != IntPtr.Zero) GlobalFree(memory); }
      }
    }

    internal static bool RegisterDelayedFormats(IntPtr owner, IList<uint> formatIds, Func<bool> authorized) {
      if (owner == IntPtr.Zero || formatIds == null || formatIds.Count == 0) return false;
      lock (ClipboardSyncLock) {
        if (!TryOpen(() => OpenClipboard(owner), authorized)) return false;
        Interlocked.Increment(ref SelfWriting);
        try {
          if (!authorized() || !EmptyClipboard()) return false;
          for (int i = 0; i < formatIds.Count; i++) {
            if (formatIds[i] != 0) SetClipboardData(formatIds[i], IntPtr.Zero); // 0-byte delayed rendering placeholder.
          }
          return true;
        } finally {
          CloseClipboard();
          Interlocked.Decrement(ref SelfWriting);
        }
      }
    }

    internal static bool WriteDropFiles(IntPtr owner, IList<string> filePaths, Func<bool> authorized, out int taskId) {
      taskId = 0;
      if (owner == IntPtr.Zero || filePaths == null || filePaths.Count == 0) return false;
      IntPtr hDrop = AllocDropFilesGlobal(filePaths);
      if (hDrop == IntPtr.Zero) return false;
      lock (ClipboardSyncLock) {
        try {
          if (!TryOpen(() => OpenClipboard(owner), authorized)) return false;
          Interlocked.Increment(ref SelfWriting);
          try {
            if (!authorized()) return false;
            if (!EmptyClipboard() || SetClipboardData(ClipboardFormatCatalog.CfHDrop, hDrop) == IntPtr.Zero) return false;
            hDrop = IntPtr.Zero;
            taskId = Interlocked.Increment(ref dropFileTaskCounter);
            Volatile.Write(ref currentDropFileTaskId, taskId);
            return true;
          } finally {
            CloseClipboard();
            Interlocked.Decrement(ref SelfWriting);
          }
        } finally { if (hDrop != IntPtr.Zero) GlobalFree(hDrop); }
      }
    }

    // Clear stale/broken file clipboard object so Explorer never hangs on an expired task (16 §5.3(3)).
    internal static bool ClearBrokenClipboardObject(IntPtr owner, int taskId) {
      if (taskId == 0 || Volatile.Read(ref currentDropFileTaskId) != taskId) return false;
      lock (ClipboardSyncLock) {
        if (Volatile.Read(ref currentDropFileTaskId) != taskId) return false;
        if (owner != IntPtr.Zero && GetClipboardOwner() != owner) {
          Volatile.Write(ref currentDropFileTaskId, 0);
          return false;
        }
        if (!OpenClipboard(owner)) return false;
        Interlocked.Increment(ref SelfWriting);
        try {
          bool ok = EmptyClipboard();
          if (ok) Volatile.Write(ref currentDropFileTaskId, 0);
          return ok;
        } finally {
          CloseClipboard();
          Interlocked.Decrement(ref SelfWriting);
        }
      }
    }

    // Safe multi-type local clipboard read (16 §5.2(4): CF_ENHMETAFILE, CF_BITMAP->32b DIB, HGLOBAL).
    internal static byte[] ReadRawFormatBytes(IntPtr owner, uint fmt, Func<bool> authorized) {
      lock (ClipboardSyncLock) {
        if (!TryOpen(() => OpenClipboard(owner), authorized)) return null;
        try {
          if (!authorized()) return null;
          return ReadRawFormatBytesLocked(fmt);
        } finally { CloseClipboard(); }
      }
    }

    static byte[] ReadRawFormatBytesLocked(uint fmt) {
      IntPtr handle = GetClipboardData(fmt);
      if (handle == IntPtr.Zero) return null;
      if (fmt == ClipboardFormatCatalog.CfEnhMetaFile || fmt == ClipboardFormatCatalog.CfDspEnhMetaFile) {
        IntPtr copy = CopyEnhMetaFile(handle, null);
        if (copy == IntPtr.Zero) return null;
        try {
          uint size = GetEnhMetaFileBits(copy, 0, null);
          if (size == 0 || size > MaxPayloadBytes) return null;
          var bytes = new byte[size];
          return GetEnhMetaFileBits(copy, size, bytes) == size ? bytes : null;
        } finally { DeleteEnhMetaFile(copy); }
      }
      if (fmt == ClipboardFormatCatalog.CfBitmap) {
        var bm = new GdiBitmap();
        if (GetObject(handle, Marshal.SizeOf(typeof(GdiBitmap)), ref bm) <= 0 || bm.bmWidth <= 0 || bm.bmHeight == 0) return null;
        int height = Math.Abs(bm.bmHeight);
        int stride = ((bm.bmWidth * 32 + 31) / 32) * 4;
        long totalBytes = Marshal.SizeOf(typeof(BitmapInfoHeader)) + (long)stride * height;
        if (totalBytes <= 0 || totalBytes > MaxPayloadBytes) return null;
        var bih = new BitmapInfoHeader {
          biSize = (uint)Marshal.SizeOf(typeof(BitmapInfoHeader)),
          biWidth = bm.bmWidth,
          biHeight = bm.bmHeight,
          biPlanes = 1,
          biBitCount = 32,
          biCompression = 0 // BI_RGB
        };
        var result = new byte[totalBytes];
        IntPtr hdc = GetDC(IntPtr.Zero);
        if (hdc == IntPtr.Zero) return null;
        try {
          IntPtr headerPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(BitmapInfoHeader)));
          try {
            Marshal.StructureToPtr(bih, headerPtr, false);
            Marshal.Copy(headerPtr, result, 0, Marshal.SizeOf(typeof(BitmapInfoHeader)));
          } finally { Marshal.FreeHGlobal(headerPtr); }
          var pixelHandle = GCHandle.Alloc(result, GCHandleType.Pinned);
          try {
            IntPtr basePtr = pixelHandle.AddrOfPinnedObject();
            IntPtr bitsPtr = new IntPtr(basePtr.ToInt64() + Marshal.SizeOf(typeof(BitmapInfoHeader)));
            int lines = GetDIBits(hdc, handle, 0, (uint)height, bitsPtr, basePtr, 0);
            return lines > 0 ? result : null;
          } finally { pixelHandle.Free(); }
        } finally { ReleaseDC(IntPtr.Zero, hdc); }
      }
      ulong sz = GlobalSize(handle).ToUInt64();
      if (sz == 0 || sz > (ulong)MaxPayloadBytes) return null;
      IntPtr ptr = GlobalLock(handle);
      if (ptr == IntPtr.Zero) return null;
      try {
        var bytes = new byte[(int)sz];
        Marshal.Copy(ptr, bytes, 0, bytes.Length);
        return bytes;
      } finally { GlobalUnlock(handle); }
    }

    internal static byte[] ReadCanonicalFormat(string canonicalFormat, Func<bool> authorized) {
      if (String.IsNullOrEmpty(canonicalFormat)) return null;
      lock (ClipboardSyncLock) {
        if (!TryOpen(() => OpenClipboard(IntPtr.Zero), authorized)) return null;
        try {
          if (!authorized()) return null;
          if (canonicalFormat == "text/plain") {
            byte[] raw = ReadRawFormatBytesLocked(ClipboardFormatCatalog.CfUnicodeText);
            if (raw == null || raw.Length < 2) return null;
            string s = Encoding.Unicode.GetString(raw);
            int nul = s.IndexOf('\0');
            if (nul >= 0) s = s.Substring(0, nul);
            return Encoding.UTF8.GetBytes(LineFeeds(s));
          }
          if (canonicalFormat == "text/html" && ClipboardFormatCatalog.CfHtmlFormat != 0) {
            byte[] raw = ReadRawFormatBytesLocked(ClipboardFormatCatalog.CfHtmlFormat);
            if (raw == null) return null;
            return Encoding.UTF8.GetBytes(ClipboardFormatCatalog.ExtractHtmlFromWindowsFormat(raw));
          }
          if (canonicalFormat == "image/png") {
            if (ClipboardFormatCatalog.CfPng != 0 && IsClipboardFormatAvailable(ClipboardFormatCatalog.CfPng)) {
              byte[] png = ReadRawFormatBytesLocked(ClipboardFormatCatalog.CfPng);
              if (png != null && png.Length > 0) return png;
            }
            if (IsClipboardFormatAvailable(ClipboardFormatCatalog.CfDib)) {
              byte[] dib = ReadRawFormatBytesLocked(ClipboardFormatCatalog.CfDib);
              if (dib != null) return DibBytesToPng(dib);
            }
            if (IsClipboardFormatAvailable(ClipboardFormatCatalog.CfBitmap)) {
              byte[] dib = ReadRawFormatBytesLocked(ClipboardFormatCatalog.CfBitmap);
              if (dib != null) return DibBytesToPng(dib);
            }
          }
          return null;
        } finally { CloseClipboard(); }
      }
    }

    internal static byte[] DibBytesToPng(byte[] dib) {
      if (dib == null || dib.Length < 40) return null;
      try {
        uint headerSize = BitConverter.ToUInt32(dib, 0);
        int width = BitConverter.ToInt32(dib, 4);
        int height = BitConverter.ToInt32(dib, 8);
        ushort bitCount = BitConverter.ToUInt16(dib, 14);
        uint compression = BitConverter.ToUInt32(dib, 16);
        uint clrUsed = BitConverter.ToUInt32(dib, 32);
        if (headerSize < 40 || width <= 0 || width > 16384 || height == 0 || Math.Abs(height) > 16384) return null;
        uint paletteColors = clrUsed;
        if (paletteColors == 0 && bitCount <= 8) paletteColors = 1u << bitCount;
        uint extraMasks = (compression == 3 && headerSize == 40) ? 12u : 0u; // BI_BITFIELDS masks
        uint pixelOffset = 14u + headerSize + extraMasks + paletteColors * 4u;
        byte[] bmp = new byte[14 + dib.Length];
        bmp[0] = (byte)'B';
        bmp[1] = (byte)'M';
        BitConverter.GetBytes((uint)bmp.Length).CopyTo(bmp, 2);
        BitConverter.GetBytes(pixelOffset).CopyTo(bmp, 10);
        Buffer.BlockCopy(dib, 0, bmp, 14, dib.Length);
        using (var ms = new MemoryStream(bmp))
        using (var img = Image.FromStream(ms))
        using (var outMs = new MemoryStream()) {
          img.Save(outMs, ImageFormat.Png);
          return outMs.ToArray();
        }
      } catch {
        return null;
      }
    }

    internal static byte[] PngToDibBytes(byte[] pngBytes) {
      if (pngBytes == null || pngBytes.Length == 0) return null;
      try {
        using (var ms = new MemoryStream(pngBytes))
        using (var src = Image.FromStream(ms))
        using (var bmp = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb)) {
          using (var g = Graphics.FromImage(bmp)) g.DrawImage(src, 0, 0, src.Width, src.Height);
          using (var outMs = new MemoryStream()) {
            bmp.Save(outMs, ImageFormat.Bmp);
            byte[] fullBmp = outMs.ToArray();
            if (fullBmp.Length <= 14) return null;
            byte[] dib = new byte[fullBmp.Length - 14];
            Buffer.BlockCopy(fullBmp, 14, dib, 0, dib.Length);
            return dib;
          }
        }
      } catch {
        return null;
      }
    }

    internal static IntPtr AllocBytesGlobal(byte[] bytes) {
      if (bytes == null || bytes.Length == 0) return IntPtr.Zero;
      IntPtr memory = GlobalAlloc(MovableMemory, new UIntPtr((uint)bytes.Length));
      if (memory == IntPtr.Zero) return IntPtr.Zero;
      IntPtr ptr = GlobalLock(memory);
      if (ptr == IntPtr.Zero) { GlobalFree(memory); return IntPtr.Zero; }
      try { Marshal.Copy(bytes, 0, ptr, bytes.Length); }
      finally { GlobalUnlock(memory); }
      return memory;
    }

    internal static IntPtr AllocUnicodeGlobal(string text) {
      var chars = ((text ?? String.Empty) + '\0').ToCharArray();
      IntPtr memory = GlobalAlloc(MovableMemory, new UIntPtr((uint)(chars.Length * 2)));
      if (memory == IntPtr.Zero) return IntPtr.Zero;
      IntPtr ptr = GlobalLock(memory);
      if (ptr == IntPtr.Zero) { GlobalFree(memory); return IntPtr.Zero; }
      try { Marshal.Copy(chars, 0, ptr, chars.Length); }
      finally { GlobalUnlock(memory); }
      return memory;
    }

    static IntPtr AllocDropFilesGlobal(IList<string> filePaths) {
      var sb = new StringBuilder();
      for (int i = 0; i < filePaths.Count; i++) {
        sb.Append(filePaths[i]);
        sb.Append('\0');
      }
      sb.Append('\0');
      byte[] pathBytes = Encoding.Unicode.GetBytes(sb.ToString());
      const int dropFilesHeaderBytes = 20;
      byte[] payload = new byte[dropFilesHeaderBytes + pathBytes.Length];
      BitConverter.GetBytes(dropFilesHeaderBytes).CopyTo(payload, 0); // pFiles
      BitConverter.GetBytes(1).CopyTo(payload, 16); // fWide = TRUE
      Buffer.BlockCopy(pathBytes, 0, payload, dropFilesHeaderBytes, pathBytes.Length);
      return AllocBytesGlobal(payload);
    }

    internal static List<ClipboardFileEntry> ReadDropFilesLocked(int taskId) {
      var entries = new List<ClipboardFileEntry>();
      if (!IsClipboardFormatAvailable(ClipboardFormatCatalog.CfHDrop)) return entries;
      IntPtr hDrop = GetClipboardData(ClipboardFormatCatalog.CfHDrop);
      if (hDrop == IntPtr.Zero) return entries;
      uint count = DragQueryFile(hDrop, 0xFFFFFFFF, null, 0);
      if (count == 0) return entries;
      int limit = (int)Math.Min(count, (uint)MaxFileCount);
      var pathBuf = new StringBuilder(1024);
      int index = 0;
      for (uint i = 0; i < limit; i++) {
        pathBuf.Length = 0;
        uint chars = DragQueryFile(hDrop, i, pathBuf, (uint)pathBuf.Capacity);
        if (chars == 0) continue;
        string fullPath = pathBuf.ToString();
        try {
          var info = new FileInfo(fullPath);
          if (!info.Exists) continue;
          if ((info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0) continue;
          if (info.Length < 0 || info.Length > MaxFileBytes) continue;
          string safeName = Path.GetFileName(fullPath);
          if (!RemoteFileTransfer.IsSafeFileName(safeName)) continue;
          long lastModMs = (long)(info.LastWriteTimeUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
          entries.Add(new ClipboardFileEntry {
            Index = index++,
            Name = safeName,
            FullPath = fullPath,
            Size = info.Length,
            LastModifiedMs = Math.Max(0, lastModMs),
            TaskId = taskId
          });
        } catch { /* Skip inaccessible or transient paths. */ }
      }
      return entries;
    }

    internal static string FingerprintText(string text) {
      using (var sha = SHA256.Create()) {
        byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(text ?? String.Empty));
        return BitConverter.ToString(hash);
      }
    }

    internal static string LineFeeds(string text) { return (text ?? String.Empty).Replace("\r\n", "\n").Replace('\r', '\n'); }

    internal static ClipboardChangeNotification InspectCurrentClipboard(Func<bool> authorized, bool fileTransferBlocked, int seq, int fileTaskId) {
      lock (ClipboardSyncLock) {
        if (!TryOpen(() => OpenClipboard(IntPtr.Zero), authorized)) return null;
        try {
          if (!authorized()) return null;
          if (!fileTransferBlocked && IsClipboardFormatAvailable(ClipboardFormatCatalog.CfHDrop)) {
            var files = ReadDropFilesLocked(fileTaskId);
            if (files.Count == 0) return null;
            return new ClipboardChangeNotification {
              Seq = seq,
              Mode = "formats",
              Formats = new List<string> { "files" },
              Files = files
            };
          }
          var canonical = new List<string>();
          var seen = new HashSet<string>(StringComparer.Ordinal);
          var nameBuf = new StringBuilder(256);
          for (uint fmt = EnumClipboardFormats(0); fmt != 0; fmt = EnumClipboardFormats(fmt)) {
            nameBuf.Length = 0;
            string name = GetClipboardFormatName(fmt, nameBuf, nameBuf.Capacity) > 0 ? nameBuf.ToString() : String.Empty;
            if (ClipboardFormatCatalog.ShouldSkipWireFormat(fmt, name, fileTransferBlocked)) continue;
            string mapped = ClipboardFormatCatalog.ToCanonicalFormat(fmt, name);
            if (mapped != null && mapped != "files" && seen.Add(mapped)) canonical.Add(mapped);
          }
          if (canonical.Count == 0) return null;
          // Track A: lightweight instant UTF-8 text push when clipboard holds plain text <= 8192 chars.
          if (canonical.Count == 1 && canonical[0] == "text/plain") {
            byte[] raw = ReadRawFormatBytesLocked(ClipboardFormatCatalog.CfUnicodeText);
            if (raw != null && raw.Length >= 2) {
              string s = Encoding.Unicode.GetString(raw);
              int nul = s.IndexOf('\0');
              if (nul >= 0) s = s.Substring(0, nul);
              s = LineFeeds(s);
              if (s.Length > 0 && ValidInstantText(s)) {
                return new ClipboardChangeNotification {
                  Seq = seq,
                  Mode = "text",
                  Text = s,
                  Formats = canonical
                };
              }
            }
          }
          return new ClipboardChangeNotification {
            Seq = seq,
            Mode = "formats",
            Formats = canonical
          };
        } finally { CloseClipboard(); }
      }
    }

    internal static bool RenderCanonicalFormatToOpenClipboard(uint requestedFormat, string canonicalFormat, byte[] payload) {
      if (payload == null) return false;
      IntPtr hMem = IntPtr.Zero;
      if (canonicalFormat == "text/plain" && requestedFormat == ClipboardFormatCatalog.CfUnicodeText) {
        string text = LineFeeds(Encoding.UTF8.GetString(payload)).Replace("\n", "\r\n");
        hMem = AllocUnicodeGlobal(text);
      } else if (canonicalFormat == "text/html" && requestedFormat == ClipboardFormatCatalog.CfHtmlFormat) {
        string html = Encoding.UTF8.GetString(payload);
        hMem = AllocBytesGlobal(ClipboardFormatCatalog.BuildWindowsHtmlFormat(html));
      } else if (canonicalFormat == "image/png") {
        if (requestedFormat == ClipboardFormatCatalog.CfPng && ClipboardFormatCatalog.CfPng != 0) {
          hMem = AllocBytesGlobal(payload);
        } else if (requestedFormat == ClipboardFormatCatalog.CfDib) {
          byte[] dib = PngToDibBytes(payload);
          if (dib != null) hMem = AllocBytesGlobal(dib);
        }
      }
      if (hMem == IntPtr.Zero) return false;
      if (SetClipboardData(requestedFormat, hMem) == IntPtr.Zero) {
        GlobalFree(hMem); // Free on failure to avoid handle leak (16 §5.2(2)).
        return false;
      }
      return true;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct GdiBitmap {
      internal int bmType, bmWidth, bmHeight, bmWidthBytes;
      internal ushort bmPlanes, bmBitsPixel;
      internal IntPtr bmBits;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BitmapInfoHeader {
      internal uint biSize;
      internal int biWidth, biHeight;
      internal ushort biPlanes, biBitCount;
      internal uint biCompression, biSizeImage;
      internal int biXPelsPerMeter, biYPelsPerMeter;
      internal uint biClrUsed, biClrImportant;
    }

    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern bool EmptyClipboard();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] static extern uint EnumClipboardFormats(uint format);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClipboardFormatName(uint format, StringBuilder name, int maxCount);
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr memory);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr memory);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);
    [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr memory);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CopyEnhMetaFile(IntPtr hEmf, string fileName);
    [DllImport("gdi32.dll")] static extern uint GetEnhMetaFileBits(IntPtr hEmf, uint size, byte[] buffer);
    [DllImport("gdi32.dll")] static extern bool DeleteEnhMetaFile(IntPtr hEmf);
    [DllImport("gdi32.dll")] static extern int GetObject(IntPtr hGdiObj, int cbBuffer, ref GdiBitmap bitmap);
    [DllImport("gdi32.dll")] static extern int GetDIBits(IntPtr hdc, IntPtr hbmp, uint start, uint lines, IntPtr bits, IntPtr bmi, uint usage);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern uint DragQueryFile(IntPtr hDrop, uint fileIndex, StringBuilder fileName, uint cch);
  }

  // Dedicated hidden STA clipboard window (16 §4.1, §4.4, §5.1-5.2):
  // Runs in the Medium-IL interactive desktop process so Explorer/apps can paste freely.
  internal sealed class RemoteClipboardMonitor : NativeWindow, IDisposable {
    const int WmClipboardUpdate = 0x031D;
    const int WmRenderFormat = 0x0305;
    const int WmRenderAllFormats = 0x0306;
    const int WmWtsSessionChange = 0x02B1;
    const int WtsSessionLock = 0x7;
    const int WtsSessionUnlock = 0x8;
    const int RenderWaitTimeoutMs = 4000;

    readonly Func<bool> authorized;
    readonly Action<ClipboardChangeNotification> onLocalChanged;
    readonly Action<string, string> onRenderRequested;
    readonly Dictionary<uint, string> delayedFormatMap = new Dictionary<uint, string>();
    readonly Dictionary<string, PendingRender> pendingRenders = new Dictionary<string, PendingRender>(StringComparer.Ordinal);
    readonly object filesLock = new object();
    List<ClipboardFileEntry> cachedClipboardFiles = new List<ClipboardFileEntry>();
    int clipboardFileTaskId;
    int sequence;
    string lastRemoteTextFingerprint;
    long lastRemoteWriteAtMs;
    bool listenerInstalled;
    bool wtsRegistered;
    volatile bool stopping;
    volatile bool syncBlocked;
    volatile bool fileTransferBlocked;

    sealed class PendingRender {
      internal bool Completed;
      internal bool Ok;
      internal byte[] Payload;
    }

    internal RemoteClipboardMonitor(Func<bool> authorized, Action<ClipboardChangeNotification> onLocalChanged,
        Action<string, string> onRenderRequested) {
      this.authorized = authorized;
      this.onLocalChanged = onLocalChanged;
      this.onRenderRequested = onRenderRequested;
      var cp = new CreateParams { Caption = "BabaganClipboardMonitor", Style = 0, ExStyle = 0 };
      CreateHandle(cp);
      if (Handle != IntPtr.Zero) {
        listenerInstalled = AddClipboardFormatListener(Handle);
        try { wtsRegistered = WTSRegisterSessionNotification(Handle, 0 /* NOTIFY_FOR_THIS_SESSION */); } catch {}
      }
    }

    internal bool FileTransferBlocked {
      get { return fileTransferBlocked; }
      set { fileTransferBlocked = value; }
    }

    internal bool WriteInstantText(string text) {
      if (stopping || Handle == IntPtr.Zero || !RemoteClipboard.ValidInstantText(text) || text.Length == 0) return false;
      lastRemoteTextFingerprint = RemoteClipboard.FingerprintText(RemoteClipboard.LineFeeds(text));
      lastRemoteWriteAtMs = Environment.TickCount;
      delayedFormatMap.Clear();
      return RemoteClipboard.WriteBoundedText(Handle, text, RemoteClipboard.InstantTextLimit, authorized);
    }

    internal bool RegisterDelayedFormats(IList<string> canonicalFormats) {
      if (stopping || Handle == IntPtr.Zero || canonicalFormats == null || canonicalFormats.Count == 0) return false;
      var formatIds = new List<uint>();
      delayedFormatMap.Clear();
      for (int i = 0; i < canonicalFormats.Count; i++) {
        string canonical = canonicalFormats[i];
        if (canonical == "text/plain") {
          formatIds.Add(ClipboardFormatCatalog.CfUnicodeText);
          delayedFormatMap[ClipboardFormatCatalog.CfUnicodeText] = "text/plain";
        } else if (canonical == "text/html" && ClipboardFormatCatalog.CfHtmlFormat != 0) {
          formatIds.Add(ClipboardFormatCatalog.CfHtmlFormat);
          delayedFormatMap[ClipboardFormatCatalog.CfHtmlFormat] = "text/html";
        } else if (canonical == "image/png") {
          if (ClipboardFormatCatalog.CfPng != 0) {
            formatIds.Add(ClipboardFormatCatalog.CfPng);
            delayedFormatMap[ClipboardFormatCatalog.CfPng] = "image/png";
          }
          formatIds.Add(ClipboardFormatCatalog.CfDib);
          delayedFormatMap[ClipboardFormatCatalog.CfDib] = "image/png";
        }
      }
      if (formatIds.Count == 0) return false;
      return RemoteClipboard.RegisterDelayedFormats(Handle, formatIds, authorized);
    }

    internal void DeliverRenderResult(string requestId, bool ok, byte[] payload) {
      PendingRender pending;
      if (String.IsNullOrEmpty(requestId) || !pendingRenders.TryGetValue(requestId, out pending)) return;
      pending.Ok = ok;
      pending.Payload = payload;
      pending.Completed = true;
    }

    internal bool WriteDropFiles(IList<string> paths, out int taskId) {
      delayedFormatMap.Clear();
      return RemoteClipboard.WriteDropFiles(Handle, paths, authorized, out taskId);
    }

    internal void ClearBrokenClipboardObject(int taskId) {
      if (Handle != IntPtr.Zero) RemoteClipboard.ClearBrokenClipboardObject(Handle, taskId);
    }

    internal List<ClipboardFileEntry> SnapshotClipboardFiles() {
      lock (filesLock) {
        return new List<ClipboardFileEntry>(cachedClipboardFiles);
      }
    }

    internal bool TryGetClipboardFile(int index, out ClipboardFileEntry entry) {
      lock (filesLock) {
        for (int i = 0; i < cachedClipboardFiles.Count; i++) {
          if (cachedClipboardFiles[i].Index == index) {
            entry = cachedClipboardFiles[i];
            return true;
          }
        }
      }
      entry = null;
      return false;
    }

    protected override void WndProc(ref Message m) {
      switch (m.Msg) {
        case WmWtsSessionChange: {
          int code = m.WParam.ToInt32();
          if (code == WtsSessionLock) syncBlocked = true;
          else if (code == WtsSessionUnlock) syncBlocked = false;
          return;
        }
        case WmClipboardUpdate: {
          HandleClipboardUpdate();
          return;
        }
        case WmRenderFormat: {
          HandleRenderFormat((uint)m.WParam.ToInt64());
          return;
        }
        case WmRenderAllFormats: {
          // Avoid blocking process exit on remote fetches.
          return;
        }
      }
      base.WndProc(ref m);
    }

    void HandleClipboardUpdate() {
      // Layer 1: Atomic self-writing lock + owner == self.
      if (RemoteClipboard.IsSelfWriting) return;
      IntPtr owner = GetClipboardOwner();
      if (owner == Handle) return;
      // Layer 2: Third-party noise / coexisting remote / RDP loop filter.
      if (ClipboardNoiseFilter.IsThirdPartyNoise(owner)) return;
      // Layer 3: Stopping / session lock / authorization / desktop gate.
      if (stopping || syncBlocked || !authorized()) return;

      int nextSeq = Interlocked.Increment(ref sequence);
      int nextFileTask = Interlocked.Increment(ref clipboardFileTaskId);
      var note = RemoteClipboard.InspectCurrentClipboard(authorized, fileTransferBlocked, nextSeq, nextFileTask);
      if (note == null) return;
      if (note.Mode == "text" && note.Text != null) {
        string fp = RemoteClipboard.FingerprintText(note.Text);
        if (fp == lastRemoteTextFingerprint && unchecked(Environment.TickCount - lastRemoteWriteAtMs) < 1500) {
          return; // Suppress immediate echo of a remote write re-copied by another utility.
        }
      }
      lock (filesLock) {
        cachedClipboardFiles = note.Files != null ? new List<ClipboardFileEntry>(note.Files) : new List<ClipboardFileEntry>();
      }
      onLocalChanged(note);
    }

    void HandleRenderFormat(uint fmt) {
      if (stopping || syncBlocked || !authorized()) return;
      if (fileTransferBlocked && ClipboardFormatCatalog.IsFileRelatedFormat(fmt, null)) return;
      string canonical;
      if (!delayedFormatMap.TryGetValue(fmt, out canonical)) return;

      string requestId = Guid.NewGuid().ToString("D");
      var pending = new PendingRender();
      pendingRenders[requestId] = pending;
      try {
        onRenderRequested(requestId, canonical);
        int deadline = Environment.TickCount + RenderWaitTimeoutMs;
        while (!pending.Completed && !stopping && authorized() && unchecked(deadline - Environment.TickCount) > 0) {
          Application.DoEvents();
          Thread.Sleep(5);
        }
        if (pending.Completed && pending.Ok && pending.Payload != null && !stopping && authorized()) {
          RemoteClipboard.RenderCanonicalFormatToOpenClipboard(fmt, canonical, pending.Payload);
        }
      } finally {
        pendingRenders.Remove(requestId);
      }
    }

    public void Dispose() {
      if (stopping) return;
      stopping = true;
      foreach (var item in pendingRenders.Values) item.Completed = true;
      pendingRenders.Clear();
      if (Handle != IntPtr.Zero) {
        if (listenerInstalled) {
          try { RemoveClipboardFormatListener(Handle); } catch {}
          listenerInstalled = false;
        }
        if (wtsRegistered) {
          try { WTSUnRegisterSessionNotification(Handle); } catch {}
          wtsRegistered = false;
        }
        DestroyHandle();
      }
    }

    [DllImport("user32.dll", SetLastError = true)] static extern bool AddClipboardFormatListener(IntPtr hwnd);
    [DllImport("user32.dll", SetLastError = true)] static extern bool RemoveClipboardFormatListener(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
    [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSRegisterSessionNotification(IntPtr hWnd, int dwFlags);
    [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSUnRegisterSessionNotification(IntPtr hWnd);
  }
}
