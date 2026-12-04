package cloud.babagan.meeting;

import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

final class PersonalTransportVerifier implements AutoCloseable {
    private final ThreadPoolExecutor checks = new ThreadPoolExecutor(2,4,20,TimeUnit.SECONDS,new ArrayBlockingQueue<>(12));
    private final AppNetwork network;
    private final Consumer<Runnable> ui;
    PersonalTransportVerifier(AppNetwork network, Consumer<Runnable> ui) { this.network=network; this.ui=ui; }

    Runnable verify(JSONObject proof, Consumer<Boolean> complete) {
        byte[] payload = proof.toString().getBytes(StandardCharsets.UTF_8);
        AtomicBoolean cancelled = new AtomicBoolean();
        AtomicReference<HttpsURLConnection> socket = new AtomicReference<>();
        Future<?> task=checks.submit(() -> {
            boolean accepted=false;
            try {
                HttpsURLConnection request=network.openHttps(new URL(UpdateVerifier.ORIGIN+"/api/v1/personal/verify-transport"));
                socket.set(request);
                if (!cancelled.get()) {
                    request.setInstanceFollowRedirects(false);
                    request.setUseCaches(false);
                    request.setConnectTimeout(5000);
                    request.setReadTimeout(5000);
                    request.setRequestMethod("POST");
                    request.setRequestProperty("Origin",UpdateVerifier.ORIGIN);
                    request.setRequestProperty("Content-Type","application/json");
                    request.setDoOutput(true);
                    request.setFixedLengthStreamingMode(payload.length);
                    try (OutputStream stream=request.getOutputStream()) { stream.write(payload); }
                    accepted=request.getResponseCode()==204;
                }
            } catch (Exception ignored) { /* A failed check does not start a worker. */ }
            finally { HttpsURLConnection request=socket.getAndSet(null); if (request!=null) request.disconnect(); }
            boolean result=accepted && !cancelled.get();
            ui.accept(() -> complete.accept(result));
        });
        return () -> {
            cancelled.set(true);
            task.cancel(true);
            checks.purge();
            HttpsURLConnection request=socket.getAndSet(null);
            if (request!=null) request.disconnect();
        };
    }
    @Override public void close() { checks.shutdownNow(); }
}
