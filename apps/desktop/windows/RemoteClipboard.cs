using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace Babagan {
  internal static class RemoteClipboard {
    internal const int TextLimit = 2048;
    const uint UnicodeText = 13, MovableMemory = 2;
    const int OpenAttempts = 5, OpenRetryDelayMs = 15;

    internal static bool ValidText(string text) {
      if (text == null || text.Length > TextLimit || text.IndexOf('\0') >= 0) return false;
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

    // Null signals refused access, a busy clipboard, or invalid data.
    internal static string Read(Func<bool> authorized) {
      if (!TryOpen(() => OpenClipboard(IntPtr.Zero), authorized)) return null;
      try {
        if (!authorized()) return null;
        if (!IsClipboardFormatAvailable(UnicodeText)) return String.Empty;
        var memory = GetClipboardData(UnicodeText);
        if (memory == IntPtr.Zero) return null;
        var count = (int)Math.Min((ulong)TextLimit * 2 + 1, GlobalSize(memory).ToUInt64() / 2);
        if (count == 0) return null;
        var data = GlobalLock(memory);
        if (data == IntPtr.Zero) return null;
        try {
          var buffer = Marshal.PtrToStringUni(data, count);
          var end = buffer.IndexOf('\0');
          if (end < 0) return null;
          var text = LineFeeds(buffer.Substring(0, end));
          return ValidText(text) ? text : null;
        } finally { GlobalUnlock(memory); }
      } finally { CloseClipboard(); }
    }

    internal static bool Write(IntPtr owner, string text, Func<bool> authorized) {
      if (!ValidText(text) || text.Length == 0 || owner == IntPtr.Zero) return false;
      var buffer = (LineFeeds(text).Replace("\n", "\r\n") + '\0').ToCharArray();
      var memory = GlobalAlloc(MovableMemory, new UIntPtr((uint)(buffer.Length * 2)));
      if (memory == IntPtr.Zero) return false;
      try {
        var data = GlobalLock(memory);
        if (data == IntPtr.Zero) return false;
        try { Marshal.Copy(buffer, 0, data, buffer.Length); }
        finally { GlobalUnlock(memory); }
        if (!TryOpen(() => OpenClipboard(owner), authorized)) return false;
        try {
          if (!authorized()) return false;
          if (!EmptyClipboard() || SetClipboardData(UnicodeText, memory) == IntPtr.Zero) return false;
          memory = IntPtr.Zero; // Windows owns the handle after SetClipboardData succeeds.
          return true;
        } finally { CloseClipboard(); }
      } finally { if (memory != IntPtr.Zero) GlobalFree(memory); }
    }

    static string LineFeeds(string text) { return text.Replace("\r\n", "\n").Replace('\r', '\n'); }

    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern bool EmptyClipboard();
    [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr memory);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr memory);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);
    [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr memory);
  }
}
