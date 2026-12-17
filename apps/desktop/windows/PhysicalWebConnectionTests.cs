using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  internal static class PhysicalWebConnectionTests {
    static void Check(bool valid, string message) {
      if (!valid) throw new Exception(message);
    }

    static void Write(Stream stream, string text) {
      var bytes = Encoding.ASCII.GetBytes(text);
      stream.Write(bytes, 0, bytes.Length);
    }

    static string ReadResponse(Stream stream) {
      using (var bytes = new MemoryStream()) {
        stream.CopyTo(bytes);
        return Encoding.ASCII.GetString(bytes.ToArray());
      }
    }

    static TcpClient Open(Uri pac) {
      var socket = new TcpClient { ReceiveTimeout = 4000, SendTimeout = 4000 };
      socket.Connect(IPAddress.Loopback, pac.Port);
      return socket;
    }

    static string Request(Uri pac, string headers) {
      using (var socket = Open(pac)) {
        Write(socket.GetStream(), headers);
        return ReadResponse(socket.GetStream());
      }
    }

    static void TestStartupRecovery() {
      long now = 0;
      var startup = new ClientStartup(Package.Origin + "/", () => now);
      ulong count = 0;
      Action<string> navigate = url => {
        Check(url == Package.Origin + "/client?clientVersion=" + Package.Version, "Retry left the pinned client URL");
        startup.Started(++count);
      };
      startup.Tick(navigate);
      startup.Completed(1, false);
      now = 1999;
      startup.Tick(navigate);
      Check(count == 1 && startup.Retrying, "Offline startup created a tight retry loop");
      for (int i = 0; i < 6; i++) {
        now += 15000;
        startup.Tick(navigate);
        Check(count == (ulong)i + 2, "Retries stopped while still offline");
        startup.Completed(count, false);
      }
      startup.NetworkChanged();
      now += 500;
      startup.Tick(navigate);
      Check(count == 8, "New network did not accelerate pending retry");
      startup.Completed(7, true);
      startup.ClientInfo(7);
      startup.Completed(8, true); // HTTP success without working application scripts.
      Check(!startup.Ready, "Accepted a stale completion or a portal page");
      now += 10000;
      startup.Tick(navigate);
      Check(count == 9, "Did not retry after the app failed to start");
      startup.ClientInfo(9);
      startup.Completed(9, true);
      Check(startup.Ready, "Early bridge handshake was lost");
      startup.Started(10);
      startup.Completed(10, false);
      startup.NetworkChanged();
      now += 60000;
      startup.Tick(navigate);
      Check(count == 9, "Network changes interrupted an active app");

      startup = new ClientStartup(Package.Origin, () => now);
      startup.Tick(url => { throw new InvalidOperationException(); });
      now += 2000;
      startup.Tick(navigate);
      now += 30000;
      startup.Tick(navigate);
      Check(count == 11, "Navigation exception or hang blocked recovery");
      startup.Completed(11, true);
      startup.ClientInfo(11);
      Check(startup.Ready, "Late bridge handshake was lost");
    }

    static void Main() {
      TestStartupRecovery();
      foreach (var ip in new[] { "127.0.0.1", "10.0.0.2", "100.64.0.2", "172.16.0.2", "192.168.0.2", "198.18.0.2", "fd00::1", "64:ff9b::a00:2" })
        Check(!PhysicalUpdateConnection.IsPublicWebAddress(IPAddress.Parse(ip)), "Proxy accepted a non-public DNS result: " + ip);
      var echo = new TcpListener(IPAddress.Loopback, 0);
      echo.Start();
      try {
        int opened = 0;
        using (var route = new PhysicalWebConnection(CancellationToken.None, async (host, token) => {
          Check(host == "rtc.babagan.cloud", "Unexpected proxy destination");
          Interlocked.Increment(ref opened);
          var upstream = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
          await Task.Factory.FromAsync(upstream.BeginConnect(echo.LocalEndpoint, null, null), upstream.EndConnect);
          return upstream;
        })) {
          var pac = route.PacUrl;
          var pacResponse = Request(pac, "GET " + pac.PathAndQuery + " HTTP/1.1\r\nHost: " + pac.Authority + "\r\n\r\n");
          Check(pacResponse.StartsWith("HTTP/1.1 200 ") && pacResponse.Contains("meet.babagan.cloud")
            && pacResponse.Contains("rtc.babagan.cloud") && pacResponse.Contains("DIRECT"), "PAC routing rules missing");
          Check(Request(pac, "GET /other HTTP/1.1\r\n\r\n").StartsWith("HTTP/1.1 404 "), "Unexpected PAC URL was accepted");
          string connect = "CONNECT rtc.babagan.cloud:443 HTTP/1.1\r\n";
          Check(Request(pac, connect + "\r\n").StartsWith("HTTP/1.1 403 "), "Unregistered CONNECT process was accepted");
          using (var current = Process.GetCurrentProcess()) route.SetBrowserProcesses(new[] { current.Id });
          Check(Request(pac, connect.Replace("rtc.babagan.cloud", "other.example") + "\r\n").StartsWith("HTTP/1.1 403 "), "Unrelated host accepted");
          Check(Request(pac, connect.Replace(":443", ":444") + "\r\n").StartsWith("HTTP/1.1 403 "), "Unexpected port accepted");
          Check(opened == 0, "Rejected request opened an upstream connection");
          using (var client = Open(pac)) {
            var stream = client.GetStream();
            Write(stream, connect + "\r\n");
            string firstLine = new StreamReader(stream, Encoding.ASCII, false, 4096, true).ReadLine();
            Check(firstLine.StartsWith("HTTP/1.1 200 "), "Authorized CONNECT failed");
            using (var upstream = echo.AcceptTcpClient()) {
              upstream.ReceiveTimeout = 4000;
              Write(stream, "request");
              Check(upstream.GetStream().ReadByte() == 'r', "Client tunnel bytes were not relayed");
              Write(upstream.GetStream(), "response");
              Check(stream.ReadByte() == 'r', "Server tunnel bytes were not relayed");
            }
          }
          Check(opened == 1, "Unexpected number of outgoing connections");
        }
      } finally { echo.Stop(); }
      Console.WriteLine("WebView startup recovery, PAC scope, TCP process ownership and duplex CONNECT passed.");
    }
  }
}
