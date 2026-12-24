using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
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
  // Babagan owns its upstream socket. The relay never chooses an upstream from client input.
  internal sealed class PhysicalUpdateConnection : IDisposable {
    const string NoRoute = "Windows 未为更新服务器提供可用的物理网络路由。";
    const SocketOptionName UnicastInterface = (SocketOptionName)31;
    static readonly string Authority = new Uri(Package.Origin).Host + ":443";
    readonly TcpListener listener;
    readonly Socket upstream;
    readonly UpdateAdapter adapter;
    readonly string credentials;
    readonly CancellationTokenSource stop;
    readonly CancellationTokenRegistration closeSockets;
    internal WebProxy Proxy { get; private set; }

    PhysicalUpdateConnection(Socket socket, UpdateAdapter outbound, CancellationToken token) {
      upstream = socket; adapter = outbound;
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

    internal static async Task<PhysicalUpdateConnection> Open(Uri target, CancellationToken token, TimeSpan? connectionTimeout = null) {
      if (!Package.TrustedUrl(target.AbsoluteUri)) throw new InvalidDataException("更新地址无效。");
      using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(token)) {
        deadline.CancelAfter(connectionTimeout ?? TimeSpan.FromSeconds(15));
        try {
          var direct = await BeforeDeadline(Task.Run(() => {
            var appProxy = WebRequest.DefaultWebProxy;
            return (appProxy == null || appProxy.IsBypassed(target)) && WebRequest.GetSystemWebProxy().IsBypassed(target);
          }, deadline.Token), deadline.Token).ConfigureAwait(false);
          if (!direct) throw new PhysicalUpdateUnavailable("Windows 要求更新连接使用代理。物理网络更新暂不可用。");
          var route = await ConnectOnBoundAdapter(target.DnsSafeHost, deadline, false).ConfigureAwait(false);
          try { return new PhysicalUpdateConnection(route.Item2, route.Item1, token); }
          catch { route.Item2.Dispose(); throw; }
        } catch (OperationCanceledException) {
          token.ThrowIfCancellationRequested();
        } catch (NetworkInformationException) {
          token.ThrowIfCancellationRequested();
        }
        throw new PhysicalUpdateUnavailable(NoRoute);
      }
    }

    internal static async Task<Socket> ConnectPhysicalHttps(string host, CancellationToken token) {
      using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(token)) {
        deadline.CancelAfter(TimeSpan.FromSeconds(8));
        try { return (await ConnectOnBoundAdapter(host, deadline, true).ConfigureAwait(false)).Item2; }
        catch (OperationCanceledException) { token.ThrowIfCancellationRequested(); }
        catch (NetworkInformationException) { token.ThrowIfCancellationRequested(); }
      }
      throw new PhysicalUpdateUnavailable("Windows 未找到 Babagan 的可用物理网络路由。");
    }

    static async Task<Tuple<UpdateAdapter, Socket>> ConnectOnBoundAdapter(string host, CancellationTokenSource deadline, bool publicOnly) {
      var attempts = new List<Tuple<UpdateAdapter, Task<Socket>>>();
      var lifetime = deadline.Token;
      try {
        var adapters = await BeforeDeadline(Task.Run(() => BoundAdapters().ToArray(), lifetime), lifetime).ConfigureAwait(false);
        foreach (var adapter in adapters) attempts.Add(Tuple.Create(adapter, Connect(adapter, host, lifetime, publicOnly)));
        while (attempts.Count != 0) {
          var done = await BeforeDeadline(Task.WhenAny(attempts.Select(candidate => candidate.Item2)), lifetime).ConfigureAwait(false);
          var attempt = attempts.First(candidate => candidate.Item2 == done);
          attempts.Remove(attempt);
          var socket = await done.ConfigureAwait(false);
          if (socket == null) continue;
          try {
            lifetime.ThrowIfCancellationRequested();
            return Tuple.Create(attempt.Item1, socket);
          } catch {
            socket.Dispose();
            throw;
          }
        }
      } finally {
        deadline.Cancel();
        foreach (var pending in attempts) DisposeWhenFinished(pending.Item2);
      }
      throw new PhysicalUpdateUnavailable(NoRoute);
    }

    static void DisposeWhenFinished(Task<Socket> pending) {
      pending.ContinueWith(finished => {
        if (finished.Status == TaskStatus.RanToCompletion && finished.Result != null) finished.Result.Dispose();
        else if (finished.IsFaulted) GC.KeepAlive(finished.Exception);
      }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
    }

    static async Task<Socket> Connect(UpdateAdapter adapter, string host, CancellationToken token, bool publicOnly) {
      // Interface-scoped DNS resolves the same HTTPS hostname even when the TUN
      // adapter advertises synthetic answers through the system resolver.
      var addresses = await Task.Run(() => adapter.IsCurrent() ? Resolve(host, adapter) : new List<IPAddress>(), token).ConfigureAwait(false);
      foreach (var address in addresses) {
        token.ThrowIfCancellationRequested();
        if (!adapter.IsCurrent()) return null;
        if (publicOnly && !IsPublicWebAddress(address)) continue;
        Socket socket = null;
        try {
          socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp);
          int setting = adapter.Ipv4 ? IPAddress.HostToNetworkOrder(adapter.Index) : adapter.Index;
          socket.SetSocketOption(adapter.Level, UnicastInterface, setting);
          using (var attempt = CancellationTokenSource.CreateLinkedTokenSource(token)) {
            attempt.CancelAfter(TimeSpan.FromSeconds(4));
            using (attempt.Token.Register(socket.Dispose)) {
              var remote = new IPEndPoint(address, 443);
              await Task.Factory.FromAsync(socket.BeginConnect(remote, null, null), socket.EndConnect).ConfigureAwait(false);
            }
            attempt.Token.ThrowIfCancellationRequested();
          }
          if (!adapter.Owns(socket)) continue;
          var connected = socket;
          socket = null;
          return connected;
        } catch (SocketException) { token.ThrowIfCancellationRequested(); }
        catch (ObjectDisposedException) { token.ThrowIfCancellationRequested(); }
        catch (OperationCanceledException) { token.ThrowIfCancellationRequested(); }
        finally { if (socket != null) socket.Dispose(); }
      }
      return null;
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
            if (!adapter.Owns(upstream)) {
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

    internal static async Task<string> ReadHeaders(Stream client) {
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

    internal sealed class UpdateAdapter {
      internal readonly int Index;
      internal readonly bool Ipv4;
      readonly ulong luid;
      readonly IPAddress[] sources;
      internal SocketOptionLevel Level { get { return Ipv4 ? SocketOptionLevel.IP : SocketOptionLevel.IPv6; } }

      internal UpdateAdapter(int index, bool ipv4, ulong id, IPAddress[] addresses) {
        Index = index; Ipv4 = ipv4; luid = id; sources = addresses;
      }

      internal bool IsCurrent() { return BoundInterfaceId(Index, sources) == luid; }
      internal IEnumerable<IPAddress> TransportSources() {
        return sources.Where(address => address.AddressFamily == (Ipv4 ? AddressFamily.InterNetwork : AddressFamily.InterNetworkV6)
          && IsTransportSource(address));
      }
      internal List<IPAddress> ResolveHost(string host) {
        return IsCurrent() ? Resolve(host, this) : new List<IPAddress>();
      }
      internal bool Owns(Socket socket) {
        var source = socket.LocalEndPoint as IPEndPoint;
        return source != null && IsBindableSource(source.Address) && sources.Contains(source.Address) && IsCurrent()
          && (int)socket.GetSocketOption(Level, UnicastInterface) == Index;
      }
    }

    static bool IsTransportSource(IPAddress address) {
      // A physical NIC behind NAT66 may have only a ULA (fc00::/7).
      // Allow it for local media binds, never as an update or STUN destination.
      if (address.AddressFamily == AddressFamily.InterNetworkV6) {
        if (address.ScopeId != 0) return false;
        if ((address.GetAddressBytes()[0] & 0xfe) == 0xfc) return true;
      }
      return IsUpdateAddress(address);
    }

    static bool IsBindableSource(IPAddress address) {
      return !IPAddress.IsLoopback(address) && !address.IsIPv6LinkLocal;
    }

    internal static IEnumerable<UpdateAdapter> BoundAdapters() {
      foreach (var network in NetworkInterface.GetAllNetworkInterfaces()) {
        if (network.OperationalStatus != OperationalStatus.Up) continue;
        IPInterfaceProperties properties;
        IPAddress[] sources;
        try {
          properties = network.GetIPProperties();
          sources = properties.UnicastAddresses.Select(entry => entry.Address).ToArray();
        } catch (NetworkInformationException) { continue; }
        foreach (var ipv4 in new[] { true, false }) {
          if (!network.Supports(ipv4 ? NetworkInterfaceComponent.IPv4 : NetworkInterfaceComponent.IPv6)) continue;
          var family = ipv4 ? AddressFamily.InterNetwork : AddressFamily.InterNetworkV6;
          if (!sources.Any(address => address.AddressFamily == family && IsBindableSource(address))) continue;
          int index;
          try { index = ipv4 ? properties.GetIPv4Properties().Index : properties.GetIPv6Properties().Index; }
          catch (NetworkInformationException) { continue; }
          var luid = BoundInterfaceId(index, sources);
          if (luid != 0) yield return new UpdateAdapter(index, ipv4, luid, sources);
        }
      }
    }

    static ulong BoundInterfaceId(int index, IPAddress[] sources) {
      if (index <= 0) return 0;
      var row = new InterfaceRow { Index = (uint)index, Addresses = new byte[64], Counters = new ulong[20] };
      if (GetIfEntry2(ref row) != 0 || row.Luid == 0) return 0;
      return CanBindInterface(row.Type, row.OperStatus, row.Flags, () => WindowsPppoeConnection.IsConnected(row.Alias, sources))
        ? row.Luid : 0;
    }

    internal static bool CanBindInterface(uint type, uint status, byte flags, Func<bool> activePppoe) {
      const int HardwareInterface = 1, FilterInterface = 2;
      if (status != 1 || (flags & FilterInterface) != 0) return false;
      if (type == (uint)NetworkInterfaceType.Ppp) return activePppoe();
      return (flags & HardwareInterface) != 0 && (type == 6 || type == 71 || type == 243 || type == 244);
    }

    internal static bool IsUpdateAddress(IPAddress address) {
      var bytes = address.GetAddressBytes();
      if (address.AddressFamily == AddressFamily.InterNetworkV6) {
        if ((bytes[0] & 0xe0) == 0x20) return true;
        // The well-known DNS64 prefix embeds an IPv4 destination.
        return bytes[0] == 0 && bytes[1] == 0x64 && bytes[2] == 0xff && bytes[3] == 0x9b
          && bytes.Skip(4).Take(8).All(value => value == 0) && IsUpdateAddress(new IPAddress(bytes.Skip(12).ToArray()));
      }
      // 198.18/15 is commonly used for synthetic TUN addresses.
      return bytes[0] != 0 && bytes[0] != 127 && bytes[0] < 224
        && !(bytes[0] == 169 && bytes[1] == 254)
        && !(bytes[0] == 198 && (bytes[1] == 18 || bytes[1] == 19));
    }

    internal static bool IsPublicWebAddress(IPAddress address) {
      if (!IsUpdateAddress(address)) return false;
      var bytes = address.GetAddressBytes();
      if (bytes.Length == 16) {
        if ((bytes[0] & 0xe0) == 0x20) return true;
        return IsPublicWebAddress(new IPAddress(bytes.Skip(12).ToArray())); // Well-known DNS64 prefix.
      }
      return bytes[0] != 10 && !(bytes[0] == 100 && bytes[1] >= 64 && bytes[1] <= 127)
        && !(bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31)
        && !(bytes[0] == 192 && bytes[1] == 168);
    }

    static List<IPAddress> Resolve(string host, UpdateAdapter adapter) {
      const ulong BypassCache = 0x8, NoMulticast = 0x800, TreatAsFqdn = 0x1000;
      const int DnsFreeRecordList = 1;
      var request = new DnsRequest { Version = 1, Host = host, Type = (ushort)(adapter.Ipv4 ? 1 : 28),
        Options = BypassCache | NoMulticast | TreatAsFqdn, Interface = (uint)adapter.Index };
      var result = new DnsResult { Version = 1 };
      var addresses = new List<IPAddress>();
      try {
        if (DnsQueryEx(ref request, ref result, IntPtr.Zero) != 0 || result.Status != 0) return addresses;
        int bytesPerAddress = adapter.Ipv4 ? 4 : 16;
        int headerSize = Marshal.SizeOf(typeof(DnsRecord));
        for (var record = result.Records; record != IntPtr.Zero;) {
          var header = (DnsRecord)Marshal.PtrToStructure(record, typeof(DnsRecord));
          if (header.Type == request.Type && header.DataLength == bytesPerAddress) {
            var bytes = new byte[bytesPerAddress];
            Marshal.Copy(IntPtr.Add(record, headerSize), bytes, 0, bytes.Length);
            var address = new IPAddress(bytes);
            if (IsUpdateAddress(address) && !addresses.Contains(address)) addresses.Add(address);
          }
          record = header.Next;
        }
        return addresses;
      } finally {
        if (result.Records != IntPtr.Zero) DnsFree(result.Records, DnsFreeRecordList);
      }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DnsRequest {
      public uint Version;
      [MarshalAs(UnmanagedType.LPWStr)] public string Host;
      public ushort Type;
      public ulong Options;
      public IntPtr Servers;
      public uint Interface;
      public IntPtr Callback, Context;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct DnsResult {
      public uint Version;
      public int Status;
      public ulong Options;
      public IntPtr Records, Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct DnsRecord {
      public IntPtr Next, Name;
      public ushort Type, DataLength;
      public uint Flags, Ttl, Reserved;
    }

    [DllImport("dnsapi.dll", ExactSpelling = true)]
    static extern int DnsQueryEx(ref DnsRequest request, ref DnsResult result, IntPtr cancel);

    [DllImport("dnsapi.dll", ExactSpelling = true)]
    static extern void DnsFree(IntPtr record, int type);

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

  internal static class WindowsPppoeConnection {
    const uint BufferTooSmall = 603, RasApiVersion601 = 4;

    internal static bool IsConnected(string adapterAlias, IPAddress[] addresses) {
      if (String.IsNullOrEmpty(adapterAlias)) return false;
      var entrySize = Marshal.SizeOf(typeof(RasConnection));
      var capacity = (uint)entrySize;
      for (int attempt = 0; attempt < 2; attempt++) {
        var buffer = Marshal.AllocHGlobal((int)capacity);
        try {
          Marshal.WriteInt32(buffer, entrySize);
          uint count, required = capacity;
          var result = RasEnumConnectionsW(buffer, ref required, out count);
          if (result == BufferTooSmall && required > capacity && required <= Int32.MaxValue) {
            capacity = required;
            continue;
          }
          if (result != 0 || count > capacity / entrySize) return false;
          for (int i = 0; i < count; i++) {
            var entry = (RasConnection)Marshal.PtrToStructure(IntPtr.Add(buffer, i * entrySize), typeof(RasConnection));
            if (MatchesEntry(entry.Name, entry.DeviceType, adapterAlias) && MatchesProjection(entry.Handle, addresses)) return true;
          }
          return false;
        } finally { Marshal.FreeHGlobal(buffer); }
      }
      return false;
    }

    internal static bool MatchesEntry(string entryName, string deviceType, string adapterAlias) {
      return !String.IsNullOrEmpty(adapterAlias) && String.Equals(deviceType, "PPPoE", StringComparison.OrdinalIgnoreCase)
        && String.Equals(entryName, adapterAlias, StringComparison.OrdinalIgnoreCase);
    }

    static bool MatchesProjection(IntPtr connection, IPAddress[] addresses) {
      // The RAS connection LUID identifies the logon session. Correlate the
      // interface to the dial-up by its name and negotiated unicast address.
      var projection = new PppProjection { Version = RasApiVersion601, LinkOptions = new uint[15] };
      var size = (uint)Marshal.SizeOf(typeof(PppProjection));
      return RasGetProjectionInfoEx(connection, ref projection, ref size) == 0 && projection.Matches(addresses);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode, Pack = 4)]
    struct RasConnection {
      internal uint Size;
      internal IntPtr Handle;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 257)] internal string Name;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 17)] internal string DeviceType;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 129)] internal string DeviceName;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Phonebook;
      internal uint SubEntry;
      internal Guid EntryId;
      internal uint Flags;
      internal long LogonLuid;
      internal Guid CorrelationId;
    }

    // RAS_PROJECTION_INFO header and its RASPPP_PROJECTION_INFO member.
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    internal struct PppProjection {
      internal uint Version, Type;
      internal uint Ipv4Error, Ipv4Address, Ipv4Peer, Ipv4Options, Ipv4PeerOptions;
      internal uint Ipv6Error;
      internal ulong Ipv6Identifier, Ipv6PeerIdentifier;
      [MarshalAs(UnmanagedType.ByValArray, SizeConst = 15)] internal uint[] LinkOptions;

      internal bool Matches(IPAddress[] addresses) {
        if (Type != 1) return false; // PROJECTION_INFO_TYPE_PPP
        foreach (var address in addresses) {
          if (address.AddressFamily == AddressFamily.InterNetwork && Ipv4Error == 0 && Ipv4Address != 0
            && BitConverter.ToUInt32(address.GetAddressBytes(), 0) == Ipv4Address) return true;
          if (address.IsIPv6LinkLocal && Ipv6Error == 0 && Ipv6Identifier != 0
            && BitConverter.ToUInt64(address.GetAddressBytes(), 8) == Ipv6Identifier) return true;
        }
        return false;
      }
    }

    [DllImport("rasapi32.dll", ExactSpelling = true)]
    static extern uint RasEnumConnectionsW(IntPtr entries, ref uint bytes, out uint count);

    [DllImport("rasapi32.dll", ExactSpelling = true)]
    static extern uint RasGetProjectionInfoEx(IntPtr connection, ref PppProjection info, ref uint bytes);
  }
}
