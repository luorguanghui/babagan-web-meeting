using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Threading;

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
      TestPhysicalTransportSources();
      TestPhysicalStunResolution();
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

    static void TestPhysicalTransportSources() {
      var addresses = new[] { "192.168.1.2", "fd83:1234::1", "fc00::2", "2606:4700::1",
        "fe80::1%17", "fd83:1234::2%17", "ff02::1", "::", "::1", "::ffff:192.168.1.2" }
        .Select(IPAddress.Parse).ToArray();
      var v6 = new PhysicalUpdateConnection.UpdateAdapter(17, false, 1, addresses);
      var v4 = new PhysicalUpdateConnection.UpdateAdapter(17, true, 1, addresses);
      if (!v6.TransportSources().SequenceEqual(addresses.Skip(1).Take(3))
          || !v4.TransportSources().SequenceEqual(addresses.Take(1)))
        throw new Exception("Physical media must allow unscoped ULA sources and keep address families separate");
      foreach (var ula in addresses.Skip(1).Take(2))
        if (PhysicalUpdateConnection.IsUpdateAddress(ula) || PhysicalUpdateConnection.IsPublicWebAddress(ula))
          throw new Exception("A local IPv6 source must not become a trusted destination");
    }

    static void TestPhysicalStunResolution() {
      var observedHostnames = new ConcurrentBag<string>();
      var start = new {
        op = "start", id = "probe", ipv4Only = true,
        stun = new[] { "stun:turn.babagan.cloud:3478", "stun:stun.example.net:19302", "stun:8.8.4.4:3478" },
        witness = new { url = "stun:turn.babagan.cloud:3479", token = "unchanged" },
        resolvedStun = new[] { new { server = 0, ip = "198.18.0.1" } }
      };
      var line = P2pTransport.ResolveStartCommand(Package.Json().Serialize(start), (host, ipv4Only) => {
        if (!ipv4Only) throw new Exception("IPv4-only probe resolved IPv6");
        observedHostnames.Add(host);
        return host == "turn.babagan.cloud"
          ? new[] { IPAddress.Parse("8.8.8.8"), IPAddress.Parse("198.18.0.1"), IPAddress.Parse("2001:4860::1") }
          : new IPAddress[0];
      }, CancellationToken.None).GetAwaiter().GetResult();
      var resolved = Package.Json().Deserialize<Dictionary<string, object>>(line);
      var hints = ((System.Collections.IList)resolved["resolvedStun"]).Cast<Dictionary<string, object>>().ToArray();
      if (hints.Length != 2 || hints.Any(row => !Equals(row["ip"], "8.8.8.8"))
          || !hints.Select(row => (int)row["server"]).OrderBy(index => index).SequenceEqual(new[] { -1, 0 }))
        throw new Exception("Transport and witness did not share the verified physical address");
      if (!observedHostnames.OrderBy(host => host).SequenceEqual(new[] { "stun.example.net", "turn.babagan.cloud" }))
        throw new Exception("Expected a single physical lookup per hostname and no lookup for literal addresses");
      if (!Equals(((Dictionary<string, object>)resolved["witness"])["token"], "unchanged"))
        throw new Exception("DNS rewrote the witness token");

      var empty = P2pTransport.ResolveStartCommand(Package.Json().Serialize(start), (_, __) => new IPAddress[0],
        CancellationToken.None).GetAwaiter().GetResult();
      if (Package.Json().Deserialize<Dictionary<string, object>>(empty).ContainsKey("resolvedStun"))
        throw new Exception("Empty lookups must leave normal resolution available without trusting supplied hints");
    }
  }
}
