package cloud.babagan.meeting;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import java.io.IOException;
import java.net.Socket;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import javax.net.ssl.HttpsURLConnection;

/** Process-wide because the embedded WebView's network service runs in this process. */
final class AppNetwork {
    static final String UNAVAILABLE = "Waiting for Wi-Fi, Ethernet, or cellular access permitted by Android.";
    private static AppNetwork instance;

    private final ConnectivityManager connectivity;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<Network, Integer> candidates = new LinkedHashMap<>();
    private final Set<Network> blocked = new HashSet<>();
    private final Set<Runnable> listeners = new HashSet<>();
    private final Runnable refresh = this::select;
    private Network systemDefault;
    private volatile Network selected;
    private long revision;

    // Activity and ConnectivityManager callbacks use the main thread. The updater reads selected.
    static AppNetwork get(Context context) {
        if (instance == null) instance = new AppNetwork(context.getApplicationContext());
        return instance;
    }

    private AppNetwork(Context context) {
        connectivity = context.getSystemService(ConnectivityManager.class);
        if (connectivity == null) return;
        try {
            connectivity.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) {
                    systemDefault = network;
                    scheduleSelection();
                }

                @Override public void onLost(Network network) {
                    if (network.equals(systemDefault)) systemDefault = null;
                    scheduleSelection();
                }

                @Override public void onBlockedStatusChanged(Network network, boolean isBlocked) {
                    scheduleSelection();
                }
            }, main);
            NetworkRequest physical = new NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                .build();
            connectivity.registerNetworkCallback(physical, new ConnectivityManager.NetworkCallback() {
                @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
                    int priority = priority(capabilities);
                    if (priority == 0) {
                        if (candidates.remove(network) != null) scheduleSelection();
                    } else if (!Objects.equals(candidates.put(network, priority), priority)) {
                        scheduleSelection();
                    }
                }

                @Override public void onBlockedStatusChanged(Network network, boolean isBlocked) {
                    if (isBlocked ? blocked.add(network) : blocked.remove(network)) scheduleSelection();
                }

                @Override public void onLost(Network network) {
                    candidates.remove(network);
                    blocked.remove(network);
                    scheduleSelection();
                }
            }, main);
        } catch (RuntimeException error) {
            Log.w("Babagan", "Android network monitoring could not start", error);
        }
    }

    void addListener(Runnable listener) { listeners.add(listener); }
    void removeListener(Runnable listener) { listeners.remove(listener); }
    boolean available() { return selected != null; }
    Network selectedNetwork() { return selected; }
    long revision() { return revision; }

    HttpsURLConnection openHttps(URL url) throws IOException {
        Network route = selected;
        if (route == null) throw new IOException(UNAVAILABLE);
        return (HttpsURLConnection) route.openConnection(url);
    }

    private void scheduleSelection() {
        main.removeCallbacks(refresh);
        main.post(refresh);
    }

    private void select() {
        Network next = PhysicalNetworkSelector.select(systemDefault, selected, candidates, blocked, this::bind);
        if (Objects.equals(next, selected)) return;
        // Leave the last physical binding in place on loss. Unbinding would send new WebView
        // sockets over the system default (potentially a VPN) while waiting for a replacement.
        selected = next;
        revision++;
        Log.i("Babagan", next == null ? UNAVAILABLE : "Physical network selected for Babagan");
        for (Runnable listener : new ArrayList<>(listeners)) listener.run();
    }

    private boolean bind(Network network) {
        try {
            if (!network.equals(connectivity.getBoundNetworkForProcess())) {
                return connectivity.bindProcessToNetwork(network);
            }
            // Android may change VPN access while the process binding still names this network.
            // The public socket factory asks Android whether this UID can still select it.
            try (Socket socket = network.getSocketFactory().createSocket()) {
                return !socket.isClosed();
            }
        } catch (IOException | SecurityException denied) {
            return false;
        }
    }

    private static int priority(NetworkCapabilities caps) {
        if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_RESTRICTED)
            || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            || (Build.VERSION.SDK_INT >= 28 && !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED))) return 0;
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return 3;
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return 2;
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) return 1;
        return 0;
    }
}
