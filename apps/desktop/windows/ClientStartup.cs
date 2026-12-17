using System;
using System.Runtime.InteropServices;

namespace Babagan {
  // Driven by the window's existing UI timer, including while hidden in the tray.
  // A portal or a cached shell with missing scripts can return HTTP 200. Only
  // the meeting app sends client.info, sometimes before NavigationCompleted.
  internal sealed class ClientStartup {
    readonly Func<long> now;
    readonly string url;
    long deadline;
    int retryDelay = 2000;
    bool loaded, bridgeReady;
    ulong? navigation;
    internal bool Ready { get; private set; }
    internal bool Retrying { get; private set; }

    internal ClientStartup(string launch, Func<long> milliseconds) {
      url = Package.ClientStartUrl(launch);
      now = milliseconds;
    }

    internal void Tick(Action<string> navigate) {
      if (Ready || now() < deadline) return;
      if (deadline != 0) Retrying = true;
      navigation = null;
      loaded = bridgeReady = false;
      deadline = now() + 30000; // Also recover if navigation never completes.
      try { navigate(url); }
      catch (InvalidOperationException) { Failed(); }
      catch (COMException) { Failed(); }
    }

    internal void Started(ulong id) {
      if (Ready || navigation == id) return;
      navigation = id;
      loaded = bridgeReady = false;
      deadline = now() + 30000;
    }

    internal void Completed(ulong id, bool success) {
      if (Ready || navigation != id) return;
      if (!success) { Failed(); return; }
      loaded = true;
      Ready = bridgeReady;
      deadline = now() + 10000;
    }

    internal void ClientInfo(ulong id) {
      if (Ready || navigation != id) return;
      bridgeReady = true;
      Ready = loaded;
    }

    internal void NetworkChanged() {
      if (!Ready && Retrying && navigation == null) deadline = Math.Min(deadline, now() + 500);
    }

    void Failed() {
      navigation = null;
      Retrying = true;
      deadline = now() + retryDelay;
      retryDelay = Math.Min(15000, retryDelay * 2);
    }
  }
}
