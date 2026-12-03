using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Babagan {
  internal sealed class PhysicalUpdateUnavailable : IOException {
    internal PhysicalUpdateUnavailable(string reason) : base(reason) {}
  }

  // One private CONNECT connection lets .NET Framework keep its normal HTTPS stack while
  // the updater owns its upstream socket. The relay never chooses an upstream from client input.
  internal sealed class PhysicalUpdateConnection : IDisposable {
    const string NoRoute = "Windows 未为更新服务器提供可用的物理网络路由。";
    const SocketOptionName UnicastInterface = (SocketOptionName)31;
    static readonly string Authority = new Uri(Package.Origin).Host + ":443";
    readonly TcpListener listener;
    readonly Socket upstream;
    readonly uint interfaceIndex;
    readonly string credentials;
    readonly CancellationTokenSource stop;
    readonly CancellationTokenRegistration closeSockets;
    internal WebProxy Proxy { get; private set; }

    PhysicalUpdateConnection(Socket socket, uint index, CancellationToken token) {
      upstream = socket; interfaceIndex = index;
      var random = new byte[32];
      using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(random);
      var password = Convert.ToBase64String(random);
      credentials = "Basic " + Convert.ToBase64String(Encoding.ASCII.GetBytes("babagan:" + password));
      listener = new TcpListener(IPAddress.Loopback, 0) { ExclusiveAddressUse = true };
      listener.Start(4);
      Proxy = new WebProxy(new Uri("http://" + listener.LocalEndpoint)) {
        Credentials = new NetworkCredential("babagan", password)
      };
      stop = CancellationTokenSource.CreateLinkedTokenSource(token);
      closeSockets = stop.Token.Register(() => { listener.Stop(); upstream.Dispose(); });
      var lifetime = stop.Token;
      ObserveFailure(Task.Run(() => Relay(lifetime)));
    }

    internal static async Task<PhysicalUpdateConnection> Open(Uri target, CancellationToken token) {
      if (!Package.TrustedUrl(target.AbsoluteUri)) throw new InvalidDataException("更新地址无效。");
      using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(token)) {
        deadline.CancelAfter(TimeSpan.FromSeconds(15));
        try {
          var direct = await BeforeDeadline(Task.Run(() => {
            var appProxy = WebRequest.DefaultWebProxy;
            return (appProxy == null || appProxy.IsBypassed(target)) && WebRequest.GetSystemWebProxy().IsBypassed(target);
          }, deadline.Token), deadline.Token).ConfigureAwait(false);
          if (!direct) throw new PhysicalUpdateUnavailable("Windows 要求更新连接使用代理。物理网络更新暂不可用。");
          var addresses = await BeforeDeadline(Dns.GetHostAddressesAsync(target.DnsSafeHost), deadline.Token).ConfigureAwait(false);
          foreach (var address in addresses) {
            deadline.Token.ThrowIfCancellationRequested();
            var index = PhysicalInterface(address);
            if (index == 0) continue;
            Socket socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp);
            try {
              var ipv4 = address.AddressFamily == AddressFamily.InterNetwork;
              var level = ipv4 ? SocketOptionLevel.IP : SocketOptionLevel.IPv6;
              int setting = ipv4 ? IPAddress.HostToNetworkOrder((int)index) : (int)index;
              socket.SetSocketOption(level, UnicastInterface, setting);
              if ((int)socket.GetSocketOption(level, UnicastInterface) != (int)index) continue;
              using (deadline.Token.Register(socket.Dispose)) {
                var destination = new IPEndPoint(address, 443);
                await Task.Factory.FromAsync(socket.BeginConnect(destination, null, null), socket.EndConnect).ConfigureAwait(false);
              }
              deadline.Token.ThrowIfCancellationRequested();
              if (PhysicalInterface(address) != index) continue;
              var connection = new PhysicalUpdateConnection(socket, index, token);
              socket = null;
              return connection;
            } catch (SocketException) {
              deadline.Token.ThrowIfCancellationRequested();
            } catch (ObjectDisposedException) {
              deadline.Token.ThrowIfCancellationRequested();
            } finally { if (socket != null) socket.Dispose(); }
          }
        } catch (OperationCanceledException) {
          token.ThrowIfCancellationRequested();
        } catch (SocketException) {
          token.ThrowIfCancellationRequested();
        }
        throw new PhysicalUpdateUnavailable(NoRoute);
      }
    }

    static async Task<T> BeforeDeadline<T>(Task<T> task, CancellationToken token) {
      if (await Task.WhenAny(task, Task.Delay(Timeout.Infinite, token)).ConfigureAwait(false) != task) {
        ObserveFailure(task);
        token.ThrowIfCancellationRequested();
      }
      return await task.ConfigureAwait(false);
    }

    static void ObserveFailure(Task task) {
      task.ContinueWith(failed => GC.KeepAlive(failed.Exception), CancellationToken.None,
        TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
    }

    async Task Relay(CancellationToken lifetime) {
      try {
        while (!lifetime.IsCancellationRequested) {
          using (var peer = await listener.AcceptTcpClientAsync().ConfigureAwait(false))
          using (lifetime.Register(peer.Close)) {
            var client = peer.GetStream();
            int status;
            using (var headers = new CancellationTokenSource(TimeSpan.FromSeconds(3)))
            using (headers.Token.Register(peer.Close)) {
              try { status = Authorize(await ReadHeaders(client).ConfigureAwait(false), credentials); }
              catch (IOException) { continue; }
              catch (ObjectDisposedException) { continue; }
            }
            if (status != 200) {
              var rejected = status == 407
                ? "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"Babagan update\"\r\n"
                : "HTTP/1.1 403 Forbidden\r\n";
              try { await Write(client, rejected + "Content-Length: 0\r\nConnection: close\r\n\r\n").ConfigureAwait(false); }
              catch (IOException) { }
              continue;
            }

            listener.Stop();
            var address = ((IPEndPoint)upstream.RemoteEndPoint).Address;
            if (PhysicalInterface(address) != interfaceIndex) {
              await Write(client, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").ConfigureAwait(false);
              return;
            }
            await Write(client, "HTTP/1.1 200 Connection Established\r\n\r\n").ConfigureAwait(false);
            using (var server = new NetworkStream(upstream, true)) {
              var outgoing = client.CopyToAsync(server, 16384, lifetime);
              var incoming = server.CopyToAsync(client, 65536, lifetime);
              await Task.WhenAny(outgoing, incoming).ConfigureAwait(false);
              peer.Close(); server.Close();
              await Task.WhenAll(outgoing, incoming).ConfigureAwait(false);
            }
            return;
          }
        }
      } catch (IOException) { }
      catch (SocketException) { }
      catch (ObjectDisposedException) { }
      catch (OperationCanceledException) { }
    }

    static async Task<string> ReadHeaders(Stream client) {
      var bytes = new byte[8192];
      int size = 0;
      while (size < bytes.Length) {
        int count = await client.ReadAsync(bytes, size, bytes.Length - size).ConfigureAwait(false);
        if (count == 0) return null;
        int end = size + count;
        for (int i = Math.Max(3, size); i < end; i++) {
          if (bytes[i - 3] == 13 && bytes[i - 2] == 10 && bytes[i - 1] == 13 && bytes[i] == 10)
            return i + 1 == end ? Encoding.ASCII.GetString(bytes, 0, end) : null;
        }
        size = end;
      }
      return null;
    }

    internal static int Authorize(string headers, string credentials) {
      if (headers == null || !headers.EndsWith("\r\n\r\n", StringComparison.Ordinal)) return 403;
      var fields = headers.Split(new[] { "\r\n" }, StringSplitOptions.None);
      var request = fields[0].Split(' ');
      if (request.Length != 3 || request[0] != "CONNECT" || !Authority.Equals(request[1], StringComparison.OrdinalIgnoreCase)
        || (request[2] != "HTTP/1.1" && request[2] != "HTTP/1.0")) return 403;
      string authorization = null;
      for (int i = 1; i < fields.Length - 2; i++) {
        var field = fields[i];
        var separator = field.IndexOf(':');
        if (separator <= 0 || Char.IsWhiteSpace(field[0])) return 403;
        var name = field.Substring(0, separator);
        if (name.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase)) return 403;
        if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase) && field.Substring(separator + 1).Trim() != "0") return 403;
        if (!name.Equals("Proxy-Authorization", StringComparison.OrdinalIgnoreCase)) continue;
        if (authorization != null) return 403;
        authorization = field.Substring(separator + 1).Trim();
      }
      if (authorization == null || authorization.Length != credentials.Length) return 407;
      int different = 0;
      for (int i = 0; i < credentials.Length; i++) different |= credentials[i] ^ authorization[i];
      return different == 0 ? 200 : 407;
    }

    static Task Write(Stream stream, string message) {
      var bytes = Encoding.ASCII.GetBytes(message);
      return stream.WriteAsync(bytes, 0, bytes.Length);
    }

    internal static uint PhysicalInterface(IPAddress address) {
      if (IPAddress.IsLoopback(address)) return 0;
      var endpoint = new IPEndPoint(address, 443).Serialize();
      var destination = new byte[endpoint.Size];
      for (int i = 0; i < endpoint.Size; i++) destination[i] = endpoint[i];
      uint index;
      // Query Windows' current best route. Selecting a different route could circumvent an
      // administrator's ForceTunnel profile even when the alternate socket can connect.
      if (GetBestInterfaceEx(destination, out index) != 0 || index == 0) return 0;
      var row = new InterfaceRow { Index = index, Addresses = new byte[64], Counters = new ulong[20] };
      if (GetIfEntry2(ref row) != 0 || row.OperStatus != 1 || (row.Flags & 3) != 1) return 0;
      switch (row.Type) {
        case 6: case 71: case 243: case 244: return index; // Ethernet, Wi-Fi, mobile broadband
        default: return 0;
      }
    }

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    static extern uint GetBestInterfaceEx(byte[] destination, out uint bestInterface);

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    static extern uint GetIfEntry2(ref InterfaceRow row);

    // MIB_IF_ROW2 from netioapi.h, with adjacent fixed-size fields grouped by storage type.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct InterfaceRow {
      public ulong Luid;
      public uint Index;
      public Guid Id;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 257)] public string Alias;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 257)] public string Description;
      public uint AddressLength;
      [MarshalAs(UnmanagedType.ByValArray, SizeConst = 64)] public byte[] Addresses;
      public uint Mtu, Type, TunnelType, MediaType, PhysicalMediumType, AccessType, DirectionType;
      public byte Flags;
      public uint OperStatus, AdminStatus, MediaConnectState;
      public Guid NetworkId;
      public uint ConnectionType;
      [MarshalAs(UnmanagedType.ByValArray, SizeConst = 20)] public ulong[] Counters;
    }

    public void Dispose() { stop.Cancel(); closeSockets.Dispose(); stop.Dispose(); }
  }
}
