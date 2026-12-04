package cloud.babagan.meeting;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.function.Consumer;

final class P2pTransport implements AutoCloseable {
    private final File executable;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Consumer<JSONObject> post;
    private final ConnectivityManager connectivity;
    private final AppNetwork appNetwork;
    private Network network;
    private List<String> addresses = Collections.emptyList();
    private Process process;
    private ArrayBlockingQueue<String> queue;
    private Thread writer;
    private boolean closed;
    private PersonalTransportGate personal;
    void setPersonalGate(PersonalTransportGate gate) { personal = gate; }

    P2pTransport(Context context, AppNetwork appNetwork, Consumer<JSONObject> post) {
        executable = new File(context.getApplicationInfo().nativeLibraryDir, "libbabagan_p2p.so");
        this.post = post;
        this.appNetwork = appNetwork;
        connectivity = context.getSystemService(ConnectivityManager.class);
        if (connectivity != null) {
            network = appNetwork.selectedNetwork();
            if (network != null) addresses = addressesOf(connectivity.getLinkProperties(network));
            NetworkRequest physical = new NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build();
            connectivity.registerNetworkCallback(physical, networkChanges, ui);
        }
    }

    void networkChanged() {
        Network next = appNetwork.selectedNetwork();
        if (java.util.Objects.equals(next, network)) return;
        network = next;
        addresses = addressesOf(next == null ? null : connectivity.getLinkProperties(next));
        reset("network-changed");
    }

    private static List<String> addressesOf(LinkProperties properties) {
        List<String> current = new ArrayList<>();
        if (properties != null) {
            current.add(properties.getInterfaceName());
            properties.getLinkAddresses().forEach(address -> current.add(address.toString()));
            Collections.sort(current, java.util.Comparator.nullsFirst(String::compareTo));
        }
        return current;
    }

    private final ConnectivityManager.NetworkCallback networkChanges = new ConnectivityManager.NetworkCallback() {
        @Override public void onLost(Network previous) {
            if (previous.equals(network)) {
                network = null;
                addresses = Collections.emptyList();
                reset("network-changed");
            }
        }
        @Override public void onLinkPropertiesChanged(Network current, LinkProperties properties) {
            if (!current.equals(network)) return;
            List<String> updated = addressesOf(properties);
            if (!updated.equals(addresses)) {
                addresses = updated;
                reset("network-changed");
            }
        }
    };

    boolean available() { return !closed && executable.isFile() && executable.canExecute(); }

    void command(JSONObject params) throws JSONException, IOException {
        if (closed || params.length() != 1) throw new IllegalStateException("Transport unavailable");
        JSONObject command = params.getJSONObject("command");
        String op = command.getString("op");
        Object id = command.get("id");
        String line = command.toString();
        if (!(id instanceof String) || ((String)id).isEmpty() || ((String)id).length() > 128
            || !("start".equals(op) || "peer".equals(op) || "stop".equals(op))
            || line.getBytes(StandardCharsets.UTF_8).length > 16384) throw new IllegalArgumentException("Invalid transport command");
        if (process == null) {
            if ("stop".equals(op)) return;
            if (!"start".equals(op) || !available()) throw new IllegalStateException("Transport unavailable");
            start();
        }
        if (!queue.offer(line)) { reset("transport-closed"); throw new IOException("Transport queue full"); }
    }

    private void start() throws IOException {
        // Android only permits execution from the APK's read-only installed native library directory.
        Network selected = appNetwork.selectedNetwork();
        if (selected == null || !selected.equals(network)) throw new IOException("Waiting for the meeting network");
        ProcessBuilder builder = new ProcessBuilder(executable.getAbsolutePath());
        builder.environment().put("BABAGAN_ANDROID_NETWORK_HANDLE", Long.toUnsignedString(selected.getNetworkHandle()));
        Process owner = builder.start();
        process = owner;
        ArrayBlockingQueue<String> lines = new ArrayBlockingQueue<>(64);
        queue = lines;
        writer = new Thread(() -> {
            try (BufferedWriter output = new BufferedWriter(new OutputStreamWriter(owner.getOutputStream(), StandardCharsets.UTF_8))) {
                while (!Thread.currentThread().isInterrupted()) {
                    output.write(lines.take());
                    output.newLine();
                    output.flush();
                }
            } catch (IOException ignored) { /* Closing a meeting interrupts both pipes. */ }
            catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
            finally { notifyClosed(owner); }
        }, "p2p-commands");
        writer.start();
        new Thread(() -> {
            try (BufferedReader input = new BufferedReader(new InputStreamReader(owner.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = input.readLine()) != null && line.length() <= 16384) {
                    JSONObject data = new JSONObject(line);
                    ui.post(() -> {
                        if (process != owner) return;
                        if (personal != null && "closed".equals(data.optString("event"))) personal.forget(data.optString("id"));
                        post.accept(Json.object("v", 1, "event", "p2p.event", "data", data));
                    });
                }
            } catch (IOException | JSONException ignored) { /* Report one reset for this process below. */ }
            finally { notifyClosed(owner); }
        }, "p2p-events").start();
    }

    private void notifyClosed(Process owner) {
        ui.post(() -> { if (process == owner) reset("transport-closed"); });
    }

    void reset(String reason) {
        if (personal != null) personal.reset();
        if (process == null) return;
        Process previous = process;
        process = null;
        queue.clear();
        queue = null;
        writer.interrupt();
        writer = null;
        previous.destroyForcibly();
        if (reason != null) post.accept(Json.object("v", 1, "event", "p2p.reset", "reason", reason));
    }

    @Override public void close() {
        if (closed) return;
        closed = true;
        if (connectivity != null) connectivity.unregisterNetworkCallback(networkChanges);
        reset(null);
    }
}
