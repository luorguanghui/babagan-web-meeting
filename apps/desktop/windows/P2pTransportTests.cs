using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;

namespace Babagan {
  internal static class P2pTransportTests {
    static Dictionary<string, object> Command(string op, string id) {
      return new Dictionary<string, object> { { "command", new Dictionary<string, object> { { "op", op }, { "id", id } } } };
    }
    static void Rejected(Action send) {
      try { send(); } catch (InvalidDataException) { return; } catch (InvalidOperationException) { return; }
      throw new Exception("Unexpected command accepted");
    }
    static void Main(string[] args) {
      var queued = new BlockingCollection<Action>();
      var events = new List<string>();
      using (var bridge = new P2pTransport(args[0], action => queued.Add(action), message => events.Add(Package.Json().Serialize(message)))) {
        if (!bridge.Available) throw new Exception("Transport missing");
        Rejected(() => bridge.Command(Command("peer", "a")));
        Rejected(() => bridge.Command(Command("exec", "a")));
        bridge.Command(Command("stop", "unused"));
        bridge.Command(Command("start", "会议-a")); // Intentionally missing ICE credentials. No UDP is sent.
        Action deliver;
        if (!queued.TryTake(out deliver, 5000)) throw new TimeoutException();
        deliver();
        if (events.Count != 1 || !events[0].Contains("会议-a") || !events[0].Contains("invalid-start")) throw new Exception("Bad process response");
        bridge.Command(Command("start", "old-page"));
        if (!queued.TryTake(out deliver, 5000)) throw new TimeoutException();
        bridge.Reset("network-changed");
        deliver();
        if (events.Count != 2 || !events[1].Contains("network-changed")) throw new Exception("Late event escaped a retired process");
        Rejected(() => bridge.Command(Command("peer", "old-page")));
        bridge.Command(Command("start", "new-page"));
        while (events.Count < 3) {
          if (!queued.TryTake(out deliver, 5000)) throw new TimeoutException();
          deliver();
        }
        if (!events[2].Contains("new-page")) throw new Exception("Transport could not restart");
      }
      Console.WriteLine("P2P transport bridge: validation, private-pipe IPC, epoch and restart passed.");
    }
  }
}
