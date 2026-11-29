using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Threading.Tasks;

namespace Babagan {
  internal sealed class DisplayPicker {
    const long ClaimWindow = 10000;
    const long LiveTimeout = 15000;
    readonly string credential;
    readonly Func<long> now;
    readonly Action<string, bool> revoke;
    string epoch;
    Selection selection;

    internal sealed class Selection {
      internal readonly string SessionId, Id, Epoch;
      internal readonly long ClaimDeadline;
      internal long Deadline;
      internal bool Consumed, BackendUnavailable;

      internal Selection(string sessionId, string id, string epoch, long created) {
        SessionId = sessionId;
        Id = id;
        Epoch = epoch;
        ClaimDeadline = created + ClaimWindow;
        Deadline = created + LiveTimeout;
      }
    }

    internal bool Registered { get; private set; }
    internal bool Capturing { get { return selection != null && selection.Consumed; } }

    internal DisplayPicker(Func<long> now, Action<string, bool> revoke) {
      this.now = now;
      this.revoke = revoke;
      var bytes = new byte[32];
      using (var random = RandomNumberGenerator.Create()) random.GetBytes(bytes);
      credential = BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    internal async Task Register(Func<string, Task<string>> addScript) {
      try {
        using (var resource = typeof(DisplayPicker).Assembly.GetManifestResourceStream("display-picker.js"))
        using (var reader = new StreamReader(resource)) {
          var json = Package.Json();
          var script = reader.ReadToEnd()
            .Replace("\"__BABAGAN_PICKER_ORIGIN__\"", json.Serialize(Package.Origin))
            .Replace("\"__BABAGAN_PICKER_CREDENTIAL__\"", json.Serialize(credential));
          Registered = !String.IsNullOrEmpty(await addScript(script));
        }
      } catch {
        // The standard browser capture remains available if registration fails.
        Registered = false;
      }
    }

    internal string RotateEpoch(bool enabled) {
      epoch = enabled && Registered ? Guid.NewGuid().ToString("D") : null;
      Stop();
      return epoch;
    }

    internal void Receive(Dictionary<string, object> message, bool canSelect) {
      object version, type, key, rawEpoch, state, rawSessionId, rawSelectionId;
      if (epoch == null || message.Count != 7 || !message.TryGetValue("v", out version) || !(version is int) || (int)version != 1
          || !message.TryGetValue("type", out type) || type as string != "displayPicker"
          || !message.TryGetValue("epoch", out rawEpoch) || rawEpoch as string != epoch
          || !message.TryGetValue("credential", out key) || !MatchesCredential(key as string)
          || !message.TryGetValue("state", out state)
          || !message.TryGetValue("sessionId", out rawSessionId) || !message.TryGetValue("selectionId", out rawSelectionId)) return;

      var sessionId = rawSessionId as string;
      var selectionId = rawSelectionId as string;
      if (!ValidId(sessionId) || !ValidId(selectionId)) return;
      Check();
      if (state as string == "selected") {
        if (canSelect && selection == null) selection = new Selection(sessionId, selectionId, epoch, now());
      } else if (selection != null && selection.SessionId == sessionId && selection.Id == selectionId) {
        if (state as string == "live") selection.Deadline = now() + LiveTimeout;
        else if (state as string == "ended") Stop(sessionId);
      }
    }

    internal Selection Consume(string sessionId) {
      Check();
      if (selection == null || selection.Epoch != epoch || selection.SessionId != sessionId || selection.Consumed) return null;
      selection.Consumed = true;
      return selection;
    }

    internal bool IsCurrent(Selection candidate) {
      Check();
      return candidate != null && selection == candidate;
    }

    internal bool HasCapture(string sessionId) { return Capturing && selection.SessionId == sessionId; }

    internal void Check() {
      if (selection == null) return;
      var time = now();
      if (time >= selection.Deadline || !selection.Consumed && time >= selection.ClaimDeadline) Stop();
    }

    internal void Stop(string sessionId = null, bool notify = true) {
      End(sessionId, notify, false);
    }

    internal void Release(string sessionId = null) {
      End(sessionId, false, true);
    }

    void End(string sessionId, bool notify, bool backendUnavailable) {
      var current = selection;
      if (current == null || sessionId != null && current.SessionId != sessionId) return;
      selection = null;
      current.BackendUnavailable = backendUnavailable;
      if (current.Consumed) revoke(current.SessionId, notify);
    }

    internal static bool ValidId(string id) {
      Guid parsed;
      return Guid.TryParseExact(id, "D", out parsed) && id == parsed.ToString("D");
    }

    bool MatchesCredential(string key) {
      if (key == null || key.Length != credential.Length) return false;
      var difference = 0;
      for (var i = 0; i < credential.Length; i++) difference |= key[i] ^ credential[i];
      return difference == 0;
    }
  }
}
