using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace Babagan {
  internal static class DisplayPickerTests {
    const string First = "3b907392-8626-4dc3-93c7-e24c8efe6f9c";
    const string Second = "bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d";
    const string FirstPicker = "10508a93-9adf-4ef9-8e88-9bbded0dcab6";
    const string SecondPicker = "56ba3066-f178-4807-9046-714f6bb47a81";
    static int assertions;

    static void Check(bool condition, string message) {
      if (!condition) throw new Exception(message);
      assertions++;
    }

    public static void Main() {
      long now = 100;
      var revocations = new List<string>();
      var picker = new DisplayPicker(() => now, (id, notify) => revocations.Add(id + ":" + notify));
      var completion = new TaskCompletionSource<string>();
      string credential = null;
      var registration = picker.Register(script => {
        credential = Regex.Match(script, "[0-9a-f]{64}").Value;
        Check(credential.Length == 64 && script.Contains(Package.Origin), "The early script is bound to a View credential and the production origin");
        return completion.Task;
      });
      Check(!picker.Registered, "Picker capability waits for registration");
      picker.Receive(Message(credential, null, "selected", First, FirstPicker), true);
      Check(picker.Consume(First) == null, "An unregistered script can never authorize a grant");
      completion.SetResult("webview-script-id");
      registration.GetAwaiter().GetResult();
      Check(picker.Registered, "Successful early registration advertises capability");
      var unavailable = new DisplayPicker(() => now, (id, notify) => {});
      var failed = new TaskCompletionSource<string>();
      failed.SetException(new InvalidOperationException("Registration failed"));
      unavailable.Register(script => failed.Task).GetAwaiter().GetResult();
      Check(!unavailable.Registered, "Failed registration leaves the browser path available");

      var epoch = picker.RotateEpoch(true);
      picker.Receive(Message(new string('0', 64), epoch, "selected", First, FirstPicker), true);
      picker.Receive(Message(credential, epoch, "selected", First, FirstPicker), false);
      picker.Receive(Message(credential, epoch, "live", First, FirstPicker), true);
      Check(picker.Consume(First) == null, "A forged, ineligible or heartbeat-only message cannot authorize a grant");
      picker.Receive(Message(credential, epoch, "selected", First, FirstPicker), true);
      Check(picker.Consume(Second) == null, "A capture session may only use its own picker selection");
      var selection = picker.Consume(First);
      Check(selection != null && picker.IsCurrent(selection) && picker.Consume(First) == null, "A live selection is consumed once");

      picker.Receive(Message(credential, epoch, "ended", First, SecondPicker), true);
      picker.Stop(Second);
      Check(picker.HasCapture(First) && revocations.Count == 0, "An unrelated stop cannot revoke the active grant");
      now += 6000;
      picker.Receive(Message(credential, epoch, "live", First, FirstPicker), true);
      now += 6000;
      picker.Check();
      Check(picker.HasCapture(First), "A live matched picker renews the native grant");
      picker.Receive(Message(credential, epoch, "ended", First, FirstPicker), true);
      Check(!picker.IsCurrent(selection) && revocations.Count == 1 && revocations[0] == First + ":True", "Browser Stop directly revokes the matching native grant");

      picker.Receive(Message(credential, epoch, "selected", Second, SecondPicker), true);
      var expiring = picker.Consume(Second);
      Check(expiring != null, "A fresh selection may start after stop");
      now += 13000;
      picker.Check();
      Check(picker.HasCapture(Second), "A temporary renderer delay leaves the picker lease active");
      now += 2000;
      picker.Receive(Message(credential, epoch, "live", Second, SecondPicker), true);
      Check(!picker.IsCurrent(expiring) && revocations.Count == 2 && revocations[1] == Second + ":True", "Renderer silence revokes a grant without accepting late renewal");

      picker.Receive(Message(credential, epoch, "selected", First, FirstPicker), true);
      now += 6000;
      picker.Receive(Message(credential, epoch, "live", First, FirstPicker), true);
      now += 6000;
      Check(picker.Consume(First) == null, "A live unclaimed selection still has a finite claim window");

      picker.Receive(Message(credential, epoch, "selected", First, SecondPicker), true);
      selection = picker.Consume(First);
      picker.Stop(First, false);
      Check(!picker.IsCurrent(selection) && revocations.Count == 3 && revocations[2] == First + ":False", "An explicit stop revokes during grant startup without notifying the requester");
      picker.Receive(Message(credential, epoch, "selected", Second, SecondPicker), true);
      selection = picker.Consume(Second);
      var newEpoch = picker.RotateEpoch(true);
      Check(!picker.IsCurrent(selection) && revocations.Count == 4 && revocations[3] == Second + ":True", "Navigation, session or topology changes can revoke all authorization");
      picker.Receive(Message(credential, epoch, "selected", Second, SecondPicker), true);
      picker.Receive(Message(credential, epoch, "live", Second, SecondPicker), true);
      Check(picker.Consume(Second) == null, "Old picker results and heartbeats cannot reopen in a new epoch");
      picker.Receive(Message(credential, newEpoch, "selected", First, FirstPicker), true);
      selection = picker.Consume(First);
      Check(selection != null, "The new epoch permits a fresh genuine selection");
      picker.Release(First);
      Check(!picker.IsCurrent(selection) && selection.BackendUnavailable && revocations.Count == 5
        && revocations[4] == First + ":False", "Backend failure releases the pipe without canceling browser fallback");
      picker.RotateEpoch(false);
      picker.Receive(Message(credential, newEpoch, "selected", First, FirstPicker), true);
      Check(picker.Consume(First) == null, "Leaving a room clears picker authorization");
      Console.WriteLine("Display picker tests passed (" + assertions + " assertions).");
    }

    static Dictionary<string, object> Message(string credential, string epoch, string state, string sessionId, string selectionId) {
      return new Dictionary<string, object> { { "v", 1 }, { "type", "displayPicker" }, { "credential", credential },
        { "epoch", epoch }, { "state", state }, { "sessionId", sessionId }, { "selectionId", selectionId } };
    }
  }
}
