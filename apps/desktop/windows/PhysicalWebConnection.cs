using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  // A loopback CONNECT relay for this WebView2 profile and the app's own HTTPS/WSS origins.
  // WebView2 still negotiates TLS and validates the original origin's certificate.
  internal sealed class PhysicalWebConnection : IDisposable {
    static readonly string WebHost = new Uri(Package.Origin).Host;
    const string RtcHost = "rtc.babagan.cloud";
    const int MaxConnections = 32;
    readonly TcpListener listener;
    readonly CancellationTokenSource stop;
    readonly Task serving;
    readonly Func<string, CancellationToken, Task<Socket>> connect;
    readonly string pacBody;
    Dictionary<int, long> browserProcesses = new Dictionary<int, long>();
    int disposed;

    internal Uri PacUrl { get; private set; }

    internal PhysicalWebConnection(CancellationToken token, Func<string, CancellationToken, Task<Socket>> connect = null) {
      this.connect = connect ?? PhysicalUpdateConnection.ConnectPhysicalHttps;
      var random = new byte[16];
      using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(random);
      string path = BitConverter.ToString(random).Replace("-", "").ToLowerInvariant();
      listener = new TcpListener(IPAddress.Loopback, 0) { ExclusiveAddressUse = true };
      listener.Start(MaxConnections);
      PacUrl = new Uri("http://" + listener.LocalEndpoint + "/" + path + ".pac");
      pacBody = "function FindProxyForURL(url,host){host=host.toLowerCase();"
        + "if((url.indexOf('https:')===0||url.indexOf('wss:')===0)&&(host==='" + WebHost + "'||host==='" + RtcHost + "'))"
        + "return 'PROXY " + PacUrl.Authority + "';return 'DIRECT';}";
      stop = CancellationTokenSource.CreateLinkedTokenSource(token);
      serving = Serve(stop.Token);
    }

    internal void SetBrowserProcesses(IEnumerable<int> ids) {
      var snapshot = new Dictionary<int, long>();
      foreach (int id in ids) {
        long started = ProcessStarted(id);
        if (started != 0) snapshot[id] = started;
      }
      Volatile.Write(ref browserProcesses, snapshot);
    }

    static long ProcessStarted(int id) {
      if (id <= 0) return 0;
      try { using (var process = Process.GetProcessById(id)) return process.StartTime.ToUniversalTime().Ticks; }
      catch (ArgumentException) { return 0; }
      catch (InvalidOperationException) { return 0; }
      catch (Win32Exception) { return 0; }
    }

    async Task<bool> OwnsConnection(Socket socket, CancellationToken token) {
      var processId = TcpPeerProcess(socket);
      if (processId <= 0) return false;
      // A newly started WebView2 network process can connect before ProcessInfosChanged runs.
      for (int retry = 0; retry < 6; retry++) {
        long started;
        if (Volatile.Read(ref browserProcesses).TryGetValue(processId, out started)) return started == ProcessStarted(processId);
        if (retry < 5) await Task.Delay(50, token).ConfigureAwait(false);
      }
      return false;
    }

    async Task Serve(CancellationToken token) {
      var peers = new List<Task>();
      using (token.Register(listener.Stop)) {
        try {
          while (!token.IsCancellationRequested) {
            var peer = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
            peers.RemoveAll(task => task.IsCompleted);
            if (peers.Count >= MaxConnections) peer.Close();
            else peers.Add(ServePeer(peer, token));
          }
        } catch (ObjectDisposedException) { }
        catch (SocketException) { }
        await Task.WhenAll(peers).ConfigureAwait(false);
      }
    }

    async Task ServePeer(TcpClient peer, CancellationToken token) {
      using (peer) using (token.Register(peer.Close)) {
        try {
          var client = peer.GetStream();
          string headers;
          using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(4)))
          using (deadline.Token.Register(peer.Close)) {
            headers = await PhysicalUpdateConnection.ReadHeaders(client).ConfigureAwait(false);
            if (deadline.IsCancellationRequested || headers == null) return;
          }
          var first = headers.Substring(0, headers.IndexOf("\r\n", StringComparison.Ordinal)).Split(' ');
          if (first.Length == 3 && first[0] == "GET") {
            if (first[1] != PacUrl.PathAndQuery) await Send(client, "404 Not Found", "", "", token).ConfigureAwait(false);
            else await Send(client, "200 OK", "Content-Type: application/x-ns-proxy-autoconfig\r\nCache-Control: no-store\r\n", pacBody, token).ConfigureAwait(false);
            return;
          }
          string host = first.Length == 3 && first[0] == "CONNECT" ? ConnectHost(first[1]) : null;
          if (host == null) {
            await Send(client, "403 Forbidden", "", "", token).ConfigureAwait(false);
            return;
          }
          if ((first[2] != "HTTP/1.1" && first[2] != "HTTP/1.0") || !await OwnsConnection(peer.Client, token).ConfigureAwait(false)) {
            await Send(client, "403 Forbidden", "", "", token).ConfigureAwait(false);
            return;
          }

          Socket socket = null;
          try { socket = await connect(host, token).ConfigureAwait(false); }
          catch (PhysicalUpdateUnavailable) { }
          if (socket == null) {
            await Send(client, "502 Bad Gateway", "", "", token).ConfigureAwait(false);
            return;
          }
          using (socket) using (var upstream = new NetworkStream(socket, false)) using (token.Register(socket.Dispose)) {
            await Write(client, "HTTP/1.1 200 Connection Established\r\n\r\n", token).ConfigureAwait(false);
            var request = client.CopyToAsync(upstream, 16384, token);
            var response = upstream.CopyToAsync(client, 16384, token);
            await Task.WhenAny(request, response).ConfigureAwait(false);
            peer.Close();
            socket.Dispose();
            await Task.WhenAll(request, response).ConfigureAwait(false);
          }
        } catch (IOException) { }
        catch (SocketException) { }
        catch (ObjectDisposedException) { }
        catch (OperationCanceledException) { }
      }
    }

    static string ConnectHost(string authority) {
      if (String.Equals(authority, WebHost + ":443", StringComparison.OrdinalIgnoreCase)) return WebHost;
      if (String.Equals(authority, RtcHost + ":443", StringComparison.OrdinalIgnoreCase)) return RtcHost;
      return null;
    }

    static Task Send(Stream client, string status, string headers, string content, CancellationToken token) {
      return Write(client, "HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: "
        + Encoding.ASCII.GetByteCount(content) + "\r\n" + headers + "\r\n" + content, token);
    }

    static Task Write(Stream client, string response, CancellationToken token) {
      var data = Encoding.ASCII.GetBytes(response);
      return client.WriteAsync(data, 0, data.Length, token);
    }

    static int TcpPeerProcess(Socket socket) {
      var client = socket.RemoteEndPoint as IPEndPoint;
      var server = socket.LocalEndPoint as IPEndPoint;
      if (client == null || server == null || !IPAddress.Loopback.Equals(client.Address)
        || !IPAddress.Loopback.Equals(server.Address)) return 0;
      const int IPv4 = 2, OwnerPidConnections = 4, InsufficientBuffer = 122, Established = 5;
      const int RowSize = 24, MaxTableBytes = 16 * 1024 * 1024;
      int size = 0;
      if (GetExtendedTcpTable(IntPtr.Zero, ref size, false, IPv4, OwnerPidConnections, 0) != InsufficientBuffer) return 0;
      int clientPort = (ushort)IPAddress.HostToNetworkOrder((short)client.Port);
      int serverPort = (ushort)IPAddress.HostToNetworkOrder((short)server.Port);
      int loopback = BitConverter.ToInt32(IPAddress.Loopback.GetAddressBytes(), 0);
      for (int attempt = 0; attempt < 3 && size >= sizeof(int) && size <= MaxTableBytes; attempt++) {
        int capacity = size;
        var table = Marshal.AllocHGlobal(capacity);
        try {
          uint result = GetExtendedTcpTable(table, ref size, false, IPv4, OwnerPidConnections, 0);
          if (result == InsufficientBuffer) continue;
          if (result != 0) return 0;
          int count = Marshal.ReadInt32(table);
          if (count < 0 || count > (capacity - sizeof(int)) / RowSize) return 0;
          for (int i = 0; i < count; i++) {
            var row = IntPtr.Add(table, sizeof(int) + i * RowSize);
            if (Marshal.ReadInt32(row) == Established && Marshal.ReadInt32(row, 4) == loopback
              && (Marshal.ReadInt32(row, 8) & 0xffff) == clientPort && Marshal.ReadInt32(row, 12) == loopback
              && (Marshal.ReadInt32(row, 16) & 0xffff) == serverPort) return Marshal.ReadInt32(row, 20);
          }
          return 0;
        } finally { Marshal.FreeHGlobal(table); }
      }
      return 0;
    }

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sorted, int addressFamily, int tableClass, int reserved);

    public void Dispose() {
      if (Interlocked.Exchange(ref disposed, 1) != 0) return;
      stop.Cancel();
      serving.ContinueWith(done => {
        if (done.IsFaulted) GC.KeepAlive(done.Exception);
        stop.Dispose();
      }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
    }
  }
}
