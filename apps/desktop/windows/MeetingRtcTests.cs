using System;
using System.IO;
using System.Threading;

namespace Babagan {
  internal static class MeetingRtcTests {
    static void Main(string[] args) {
      if (!MeetingMoq.ValidToken("sample_7.url-safe.payload")) throw new Exception("Rejected MoQ token");
      foreach (string token in new[] {null, "", "a/b", "https://example.org", "?q", "test\n", new string('z', 4001)}) {
        if (MeetingMoq.ValidToken(token)) throw new Exception("Accepted unsafe MoQ token");
      }
      if (MeetingRtc.ParseEndpoint("127.0.0.1:50600") != 50600) throw new Exception("Invalid local port");
      foreach (string value in new[] {"127.0.0.1:80","127.0.0.1:65536","10.0.0.2:50600","localhost:50700","127.0.0.1:0"}) {
        try { MeetingRtc.ParseEndpoint(value); throw new Exception("Non-local or invalid endpoint"); }
        catch (InvalidDataException) {}
      }
      if (args.Length < 1) return;
      using (var route = new MeetingRtc(args[0])) {
        var active = route.Open(CancellationToken.None).GetAwaiter().GetResult();
        if (active == null || !Object.ReferenceEquals(active,route.Open(CancellationToken.None).GetAwaiter().GetResult()))
          throw new Exception("Replaced a usable physical route");
        route.Reset();
        var next = route.Open(CancellationToken.None).GetAwaiter().GetResult();
        if (next == null || Object.ReferenceEquals(next,active)) throw new Exception("Reused a closed session");
        Console.WriteLine("Physical meeting session, reuse and close passed.");
      }
    }
  }
}
