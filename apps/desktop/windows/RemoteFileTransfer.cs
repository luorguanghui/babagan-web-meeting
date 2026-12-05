using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace Babagan {
  internal sealed class RemoteFileOfferEntry {
    internal int FileIndex;
    internal string Name;
    internal long Size;
    internal long LastModifiedMs;
  }

  internal sealed class RemoteFileOfferResult {
    internal bool Ok;
    internal long[] ResumeOffsets;
    internal string Reason;
  }

  internal sealed class RemoteFileChunkResult {
    internal bool Ok;
    internal long NextOffset;
    internal string Reason;
  }

  internal sealed class RemoteFileCompleteResult {
    internal bool Ok;
    internal int SuccessCount;
    internal int TotalCount;
    internal List<string> SavedPaths;
    internal List<string> SavedNames;
    internal string Mode;
    internal bool HasDropTarget;
    internal int DropX;
    internal int DropY;
    internal string Reason;
  }

  internal sealed class RemoteFilePullOpenResult {
    internal bool Ok;
    internal List<RemoteFileOfferEntry> Files;
    internal string Reason;
  }

  internal sealed class RemoteFilePullChunkResult {
    internal bool Ok;
    internal string DataBase64;
    internal long Offset;
    internal bool Eof;
    internal string Reason;
  }

  internal sealed class RemoteFileTransfer : IDisposable {
    internal const int MaxChunkRawBytes = 8192;
    internal const int MaxFilesPerTransfer = 32;
    internal const long MaxFileSizeBytes = 200L * 1024 * 1024;
    const int MaxActiveTransfers = 4;

    static readonly HashSet<string> ReservedDeviceNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "CON", "PRN", "AUX", "NUL",
      "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
      "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
    };

    readonly object gate = new object();
    readonly string destinationRoot;
    readonly Dictionary<string, UploadTransfer> uploads = new Dictionary<string, UploadTransfer>(StringComparer.Ordinal);
    readonly Dictionary<string, PullTransfer> pulls = new Dictionary<string, PullTransfer>(StringComparer.Ordinal);
    readonly Dictionary<string, StagedBuffer> stagedBuffers = new Dictionary<string, StagedBuffer>(StringComparer.Ordinal);
    bool disposed;

    sealed class UploadFileState : IDisposable {
      internal int FileIndex;
      internal string Name;
      internal long ExpectedSize;
      internal long WrittenBytes;
      internal string TempPath;
      internal FileStream Stream;

      public void Dispose() {
        var s = Stream;
        Stream = null;
        if (s != null) { try { s.Dispose(); } catch {} }
      }
    }

    sealed class UploadTransfer : IDisposable {
      internal string TransferId;
      internal string Mode;
      internal bool HasDropTarget;
      internal int DropX;
      internal int DropY;
      internal readonly Dictionary<int, UploadFileState> Files = new Dictionary<int, UploadFileState>();

      internal void CleanupTempFiles() {
        foreach (var file in Files.Values) {
          file.Dispose();
          try { if (!String.IsNullOrEmpty(file.TempPath) && File.Exists(file.TempPath)) File.Delete(file.TempPath); } catch {}
        }
      }

      public void Dispose() {
        foreach (var file in Files.Values) file.Dispose();
      }
    }

    sealed class PullFileState : IDisposable {
      internal int FileIndex;
      internal string Name;
      internal string FullPath;
      internal long Size;
      internal long LastModifiedMs;
      internal FileStream Stream;

      public void Dispose() {
        var s = Stream;
        Stream = null;
        if (s != null) { try { s.Dispose(); } catch {} }
      }
    }

    sealed class PullTransfer : IDisposable {
      internal string TransferId;
      internal readonly Dictionary<int, PullFileState> Files = new Dictionary<int, PullFileState>();

      public void Dispose() {
        foreach (var file in Files.Values) file.Dispose();
      }
    }

    sealed class StagedBuffer {
      internal byte[] Data;
      internal long CreatedAtMs;
    }

    internal RemoteFileTransfer(string destinationRoot = null) {
      this.destinationRoot = String.IsNullOrEmpty(destinationRoot) ? DefaultDestinationRoot() : Path.GetFullPath(destinationRoot);
    }

    internal string DestinationRoot { get { return destinationRoot; } }

    [DllImport("shell32.dll", ExactSpelling = true)]
    static extern int SHGetKnownFolderPath(ref Guid folderId, uint flags, IntPtr token, out IntPtr path);

    static string DefaultDestinationRoot() {
      var downloadsId = new Guid("374DE290-123F-4565-9164-39C4925E467B");
      const uint dontVerify = 0x00004000;
      IntPtr path = IntPtr.Zero;
      try {
        if (SHGetKnownFolderPath(ref downloadsId, dontVerify, IntPtr.Zero, out path) == 0 && path != IntPtr.Zero) {
          string downloads = Marshal.PtrToStringUni(path);
          if (!String.IsNullOrEmpty(downloads)) return Path.Combine(downloads, "Babagan");
        }
      } finally {
        if (path != IntPtr.Zero) Marshal.FreeCoTaskMem(path);
      }
      string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
      return String.IsNullOrEmpty(profile) ? null : Path.Combine(profile, "Downloads", "Babagan");
    }

    // Strict filename validation (16 §4.2 & 07 §2 file_receive_security).
    internal static bool IsSafeFileName(string name) {
      if (String.IsNullOrEmpty(name) || name.Length > 255) return false;
      if (name == "." || name == ".." || name.EndsWith(".", StringComparison.Ordinal) || name.EndsWith(" ", StringComparison.Ordinal)) return false;
      for (int i = 0; i < name.Length; i++) {
        char c = name[i];
        if (c < 0x20 || c == '/' || c == '\\' || c == ':' || c == '<' || c == '>' || c == '"' || c == '|' || c == '?' || c == '*') {
          return false;
        }
      }
      int dot = name.IndexOf('.');
      string stem = dot >= 0 ? name.Substring(0, dot) : name;
      if (stem.Length > 0 && ReservedDeviceNames.Contains(stem)) return false;
      return true;
    }

    internal string ResolveSafeSubPath(string fileName) {
      if (destinationRoot == null || !IsSafeFileName(fileName)) return null;
      string full = Path.GetFullPath(Path.Combine(destinationRoot, fileName));
      string prefix = destinationRoot.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)
        ? destinationRoot
        : destinationRoot + Path.DirectorySeparatorChar;
      return full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? full : null;
    }

    internal string ResolveUniqueDestinationPath(string fileName) {
      string basePath = ResolveSafeSubPath(fileName);
      if (basePath == null) return null;
      if (!File.Exists(basePath) && !Directory.Exists(basePath)) return basePath;
      string ext = Path.GetExtension(fileName);
      string stem = Path.GetFileNameWithoutExtension(fileName);
      for (int n = 1; n <= 999; n++) {
        string candidateName = String.Format(CultureInfo.InvariantCulture, "{0} ({1}){2}", stem, n, ext);
        string candidate = ResolveSafeSubPath(candidateName);
        if (candidate != null && !File.Exists(candidate) && !Directory.Exists(candidate)) return candidate;
      }
      string fallback = ResolveSafeSubPath(stem + "-" + Guid.NewGuid().ToString("N").Substring(0, 8) + ext);
      return fallback;
    }

    static string BuildResumeTempFileName(string name, long size, long lastModifiedMs) {
      string key = name + "|" + size.ToString(CultureInfo.InvariantCulture) + "|" + lastModifiedMs.ToString(CultureInfo.InvariantCulture);
      using (var sha = SHA256.Create()) {
        byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(key));
        string hex = BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant().Substring(0, 24);
        return "babagan-" + hex + ".part";
      }
    }

    internal RemoteFileOfferResult BeginOffer(string transferId, string mode, IList<RemoteFileOfferEntry> files,
        bool hasDropTarget, int dropX, int dropY) {
      Guid parsed;
      if (disposed || !Guid.TryParseExact(transferId, "D", out parsed)) {
        return new RemoteFileOfferResult { Ok = false, Reason = "invalid-transfer-id" };
      }
      if (mode != "auto-save" && mode != "ole-drop") {
        return new RemoteFileOfferResult { Ok = false, Reason = "invalid-mode" };
      }
      if (hasDropTarget && (dropX < 0 || dropX > 65535 || dropY < 0 || dropY > 65535)) {
        return new RemoteFileOfferResult { Ok = false, Reason = "invalid-drop-point" };
      }
      if (files == null || files.Count == 0 || files.Count > MaxFilesPerTransfer) {
        return new RemoteFileOfferResult { Ok = false, Reason = "invalid-file-count" };
      }

      lock (gate) {
        if (disposed) return new RemoteFileOfferResult { Ok = false, Reason = "disposed" };
        if (uploads.ContainsKey(transferId) || uploads.Count >= MaxActiveTransfers) {
          return new RemoteFileOfferResult { Ok = false, Reason = "busy" };
        }

        try {
          Directory.CreateDirectory(destinationRoot);
        } catch {
          return new RemoteFileOfferResult { Ok = false, Reason = "destination-unavailable" };
        }

        var transfer = new UploadTransfer {
          TransferId = transferId,
          Mode = mode,
          HasDropTarget = hasDropTarget,
          DropX = dropX,
          DropY = dropY
        };
        var offsets = new long[files.Count];
        try {
          for (int i = 0; i < files.Count; i++) {
            var item = files[i];
            if (item == null || item.FileIndex != i || !IsSafeFileName(item.Name)
                || item.Size < 0 || item.Size > MaxFileSizeBytes) {
              transfer.Dispose();
              return new RemoteFileOfferResult { Ok = false, Reason = "unsafe-file-path" };
            }
            string tempName = BuildResumeTempFileName(item.Name, item.Size, item.LastModifiedMs);
            string tempPath = ResolveSafeSubPath(tempName);
            if (tempPath == null) {
              transfer.Dispose();
              return new RemoteFileOfferResult { Ok = false, Reason = "unsafe-file-path" };
            }
            var stream = new FileStream(tempPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            long existing = stream.Length;
            if (existing > item.Size) {
              stream.SetLength(0);
              existing = 0;
            }
            stream.Seek(existing, SeekOrigin.Begin);
            offsets[i] = existing;
            transfer.Files[i] = new UploadFileState {
              FileIndex = i,
              Name = item.Name,
              ExpectedSize = item.Size,
              WrittenBytes = existing,
              TempPath = tempPath,
              Stream = stream
            };
          }
          uploads[transferId] = transfer;
          return new RemoteFileOfferResult { Ok = true, ResumeOffsets = offsets };
        } catch {
          transfer.Dispose();
          return new RemoteFileOfferResult { Ok = false, Reason = "io-error" };
        }
      }
    }

    internal RemoteFileChunkResult WriteChunk(string transferId, int fileIndex, long offset, string dataBase64) {
      if (disposed || String.IsNullOrEmpty(transferId) || dataBase64 == null) {
        return new RemoteFileChunkResult { Ok = false, Reason = "invalid-chunk" };
      }
      byte[] raw;
      try {
        raw = dataBase64.Length == 0 ? new byte[0] : Convert.FromBase64String(dataBase64);
      } catch {
        return new RemoteFileChunkResult { Ok = false, Reason = "invalid-base64" };
      }
      if (raw.Length > MaxChunkRawBytes) {
        return new RemoteFileChunkResult { Ok = false, Reason = "chunk-too-large" };
      }

      lock (gate) {
        UploadTransfer transfer;
        UploadFileState file;
        if (disposed || !uploads.TryGetValue(transferId, out transfer) || !transfer.Files.TryGetValue(fileIndex, out file) || file.Stream == null) {
          return new RemoteFileChunkResult { Ok = false, Reason = "unknown-transfer" };
        }
        if (offset != file.WrittenBytes || offset + raw.Length > file.ExpectedSize) {
          return new RemoteFileChunkResult { Ok = false, Reason = "offset-mismatch", NextOffset = file.WrittenBytes };
        }
        try {
          if (raw.Length > 0) file.Stream.Write(raw, 0, raw.Length);
          file.WrittenBytes += raw.Length;
          return new RemoteFileChunkResult { Ok = true, NextOffset = file.WrittenBytes };
        } catch {
          return new RemoteFileChunkResult { Ok = false, Reason = "io-error" };
        }
      }
    }

    internal RemoteFileCompleteResult CompleteTransfer(string transferId) {
      UploadTransfer transfer;
      lock (gate) {
        if (disposed || !uploads.TryGetValue(transferId, out transfer)) {
          return new RemoteFileCompleteResult { Ok = false, Reason = "unknown-transfer" };
        }
        uploads.Remove(transferId);
      }

      int total = transfer.Files.Count;
      var savedPaths = new List<string>(total);
      var savedNames = new List<string>(total);
      try {
        for (int i = 0; i < total; i++) {
          UploadFileState file;
          if (!transfer.Files.TryGetValue(i, out file) || file.WrittenBytes != file.ExpectedSize) {
            transfer.CleanupTempFiles();
            return new RemoteFileCompleteResult { Ok = false, SuccessCount = 0, TotalCount = total, Reason = "incomplete-file" };
          }
        }
        for (int i = 0; i < total; i++) {
          var file = transfer.Files[i];
          if (file.Stream != null) {
            file.Stream.Flush();
            file.Dispose();
          }
          string finalPath;
          lock (gate) {
            finalPath = ResolveUniqueDestinationPath(file.Name);
            if (finalPath == null) throw new IOException("A safe destination name could not be allocated.");
            File.Move(file.TempPath, finalPath);
          }
          file.TempPath = null;
          savedPaths.Add(finalPath);
          savedNames.Add(Path.GetFileName(finalPath));
        }
        return new RemoteFileCompleteResult {
          Ok = true,
          SuccessCount = savedPaths.Count,
          TotalCount = total,
          SavedPaths = savedPaths,
          SavedNames = savedNames,
          Mode = transfer.Mode,
          HasDropTarget = transfer.HasDropTarget,
          DropX = transfer.DropX,
          DropY = transfer.DropY
        };
      } catch {
        transfer.CleanupTempFiles();
        return new RemoteFileCompleteResult {
          Ok = false, SuccessCount = savedPaths.Count, TotalCount = total, SavedNames = savedNames, Reason = "finalize-failed"
        };
      }
    }

    internal bool CancelTransfer(string transferId) {
      UploadTransfer upload = null;
      PullTransfer pull = null;
      lock (gate) {
        if (uploads.TryGetValue(transferId, out upload)) uploads.Remove(transferId);
        if (pulls.TryGetValue(transferId, out pull)) pulls.Remove(transferId);
      }
      if (upload != null) upload.CleanupTempFiles();
      if (pull != null) pull.Dispose();
      return upload != null || pull != null;
    }

    internal RemoteFilePullOpenResult OpenPullFromClipboard(string transferId, IList<ClipboardFileEntry> entries) {
      Guid parsed;
      if (disposed || !Guid.TryParseExact(transferId, "D", out parsed) || entries == null || entries.Count == 0 || entries.Count > MaxFilesPerTransfer) {
        return new RemoteFilePullOpenResult { Ok = false, Reason = "invalid-pull-request" };
      }

      lock (gate) {
        if (disposed || pulls.ContainsKey(transferId) || pulls.Count >= MaxActiveTransfers) {
          return new RemoteFilePullOpenResult { Ok = false, Reason = "busy" };
        }
        var pull = new PullTransfer { TransferId = transferId };
        var resultFiles = new List<RemoteFileOfferEntry>(entries.Count);
        try {
          for (int i = 0; i < entries.Count; i++) {
            var item = entries[i];
            if (item == null || String.IsNullOrEmpty(item.FullPath) || !IsSafeFileName(item.Name)) {
              pull.Dispose();
              return new RemoteFilePullOpenResult { Ok = false, Reason = "unsafe-file-path" };
            }
            var info = new FileInfo(item.FullPath);
            if (!info.Exists || (info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0
                || info.Length < 0 || info.Length > MaxFileSizeBytes) {
              pull.Dispose();
              return new RemoteFilePullOpenResult { Ok = false, Reason = "file-unavailable" };
            }
            var stream = new FileStream(item.FullPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            pull.Files[i] = new PullFileState {
              FileIndex = i,
              Name = item.Name,
              FullPath = item.FullPath,
              Size = info.Length,
              LastModifiedMs = item.LastModifiedMs,
              Stream = stream
            };
            resultFiles.Add(new RemoteFileOfferEntry {
              FileIndex = i,
              Name = item.Name,
              Size = info.Length,
              LastModifiedMs = item.LastModifiedMs
            });
          }
          pulls[transferId] = pull;
          return new RemoteFilePullOpenResult { Ok = true, Files = resultFiles };
        } catch {
          pull.Dispose();
          return new RemoteFilePullOpenResult { Ok = false, Reason = "io-error" };
        }
      }
    }

    internal RemoteFilePullChunkResult ReadPullChunk(string transferId, int fileIndex, long offset, int length) {
      int clampedLen = Math.Max(0, Math.Min(MaxChunkRawBytes, length));
      lock (gate) {
        PullTransfer pull;
        PullFileState file;
        if (disposed || !pulls.TryGetValue(transferId, out pull) || !pull.Files.TryGetValue(fileIndex, out file) || file.Stream == null) {
          return new RemoteFilePullChunkResult { Ok = false, Reason = "unknown-transfer" };
        }
        if (offset < 0 || offset > file.Size) {
          return new RemoteFilePullChunkResult { Ok = false, Reason = "offset-out-of-range" };
        }
        try {
          if (file.Stream.Position != offset) file.Stream.Seek(offset, SeekOrigin.Begin);
          var buf = new byte[clampedLen];
          int read = clampedLen > 0 ? file.Stream.Read(buf, 0, clampedLen) : 0;
          bool eof = offset + read >= file.Size || read == 0;
          return new RemoteFilePullChunkResult {
            Ok = true,
            Offset = offset,
            DataBase64 = read > 0 ? Convert.ToBase64String(buf, 0, read) : String.Empty,
            Eof = eof
          };
        } catch {
          return new RemoteFilePullChunkResult { Ok = false, Reason = "io-error" };
        }
      }
    }

    internal void ClosePull(string transferId) {
      PullTransfer pull = null;
      lock (gate) {
        if (pulls.TryGetValue(transferId, out pull)) pulls.Remove(transferId);
      }
      if (pull != null) pull.Dispose();
    }

    internal string StageBinaryBuffer(byte[] data) {
      if (disposed || data == null || data.Length > RemoteClipboard.MaxPayloadBytes) return null;
      string token = Guid.NewGuid().ToString("D");
      lock (gate) {
        PruneStagedBuffersLocked();
        if (stagedBuffers.Count >= 8) return null;
        stagedBuffers[token] = new StagedBuffer { Data = data, CreatedAtMs = Environment.TickCount };
      }
      return token;
    }

    internal bool ReadStagedChunk(string token, int offset, int length, out string base64, out bool done) {
      base64 = String.Empty;
      done = true;
      int clamped = Math.Max(1, Math.Min(MaxChunkRawBytes, length));
      lock (gate) {
        StagedBuffer buf;
        if (disposed || String.IsNullOrEmpty(token) || !stagedBuffers.TryGetValue(token, out buf)) return false;
        if (offset < 0 || offset > buf.Data.Length) {
          stagedBuffers.Remove(token);
          return false;
        }
        int take = Math.Min(clamped, buf.Data.Length - offset);
        base64 = take > 0 ? Convert.ToBase64String(buf.Data, offset, take) : String.Empty;
        done = offset + take >= buf.Data.Length;
        if (done) stagedBuffers.Remove(token);
        return true;
      }
    }

    void PruneStagedBuffersLocked() {
      var expired = new List<string>();
      int now = Environment.TickCount;
      foreach (var pair in stagedBuffers) {
        if (unchecked(now - (int)pair.Value.CreatedAtMs) > 30000) expired.Add(pair.Key);
      }
      for (int i = 0; i < expired.Count; i++) stagedBuffers.Remove(expired[i]);
    }

    internal void CancelAll() {
      List<UploadTransfer> allUploads;
      List<PullTransfer> allPulls;
      lock (gate) {
        allUploads = new List<UploadTransfer>(uploads.Values);
        uploads.Clear();
        allPulls = new List<PullTransfer>(pulls.Values);
        pulls.Clear();
        stagedBuffers.Clear();
      }
      for (int i = 0; i < allUploads.Count; i++) allUploads[i].CleanupTempFiles();
      for (int i = 0; i < allPulls.Count; i++) allPulls[i].Dispose();
    }

    public void Dispose() {
      if (disposed) return;
      disposed = true;
      CancelAll();
    }
  }
}
