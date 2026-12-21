package cloud.babagan.meeting;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.widget.FrameLayout;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Consumer;
import org.json.*;
import org.webrtc.*;
import org.webrtc.audio.JavaAudioDeviceModule;

/** A single, receive-only Cloudflare subscription. No projection, capture tracks or data channels. */
final class SfuReceiver implements PeerConnection.Observer, SfuVideoView.Renderer.Listener {
    final String id;
    private final Context context;
    private final Consumer<JSONObject> events;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ScheduledExecutorService rtc = Executors.newSingleThreadScheduledExecutor();
    private final SfuPlayout playout = new SfuPlayout();
    private volatile boolean closed;
    private volatile boolean visible;
    private PeerConnectionFactory factory;
    private PeerConnection peer;
    private EglBase egl;
    private JavaAudioDeviceModule audioDevice;
    private AudioTrack audio;
    private VideoTrack video;
    private double volume;
    private SfuVideoView.Renderer renderer;
    private SfuVideoView overlay;
    private int width, height;
    private boolean reading;
    private JSONArray snapshot = new JSONArray();
    private String answer;
    private String lastState;
    private boolean failed;

    SfuReceiver(Context context, String id, Consumer<JSONObject> events) {
        this.context = context.getApplicationContext();
        this.id = id;
        this.events = events;
    }

    void start(JSONObject params) throws JSONException {
        if (!Boolean.TRUE.equals(params.opt("cloudflareSfu")) || !"all".equals(params.getString("policy")))
            throw new IllegalArgumentException("Only SFU viewing is available");
        JSONArray servers = params.getJSONArray("iceServers");
        dispatch(() -> {
            ScreenCaptureService.initializeWebRtc(context);
            egl = EglBase.create();
            renderer = new SfuVideoView.Renderer(egl.getEglBaseContext(), this);
            audioDevice = JavaAudioDeviceModule.builder(context).setUseStereoOutput(true).createAudioDeviceModule();
            audioDevice.setSpeakerMute(true);
            // DefaultVideoDecoderFactory selects MediaCodec first on supported
            // hardware and keeps libwebrtc's codec-specific software fallback.
            factory = PeerConnectionFactory.builder()
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext()))
                .setAudioDeviceModule(audioDevice).createPeerConnectionFactory();
            PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(ScreenRtpConfig.servers(servers));
            config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
            config.bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE;
            config.disableIPv6OnWifi = false;
            peer = factory.createPeerConnection(config, this);
            if (peer == null) throw new IllegalStateException("Cannot start native playback");
            peer.setAudioRecording(false);
            emit(Json.object("type","ready"));
            rtc.scheduleWithFixedDelay(() -> dispatch(this::sample), 0, 750, TimeUnit.MILLISECONDS);
        });
    }

    interface Action { void run() throws JSONException; }

    private void dispatch(Action action) {
        if (closed) return;
        try {
            rtc.execute(() -> {
                if (closed || failed) return;
                try { action.run(); }
                catch (RuntimeException | JSONException | LinkageError ex) { fail(); }
            });
        } catch (RejectedExecutionException ignored) { /* Subscription released. */ }
    }

    private void emit(JSONObject value) {
        ui.post(() -> {
            if (!closed) events.accept(Json.object("v",1,"event","nativeReceiver.event","sessionId",id,"data",value));
        });
    }
    private void fail() {
        if (closed || failed) return;
        failed = true;
        emit(Json.object("type","error"));
    }
    @Override public void failed() { dispatch(this::fail); }
    @Override public void video(int w, int h) {
        ui.post(() -> {
            if (closed) return;
            width = w; height = h;
            if (overlay != null) overlay.fit(w, h);
            emit(Json.object("type","video","width",w,"height",h));
        });
    }

    private void reply(int request, Object value) {
        emit(Json.object("type","reply","id",request,"ok",true,"value",value));
    }

    private final class Description implements SdpObserver {
        private final int request;
        Description(int request) { this.request = request; }
        public void onCreateSuccess(SessionDescription description) {
            dispatch(() -> { answer = description.description; reply(request, answer); });
        }
        public void onSetSuccess() { dispatch(() -> reply(request, null)); }
        public void onSetFailure(String reason) { failed(); }
        public void onCreateFailure(String reason) { failed(); }
    }

    void command(JSONObject cmd) throws JSONException {
        int request = cmd.getInt("id");
        String type = cmd.getString("type");
        dispatch(() -> {
            if (peer == null) throw new IllegalStateException();
            switch (type) {
                case "offer": {
                    String sdp = cmd.getString("sdp");
                    if (!validOffer(sdp) || peer.getRemoteDescription() != null)
                        throw new IllegalArgumentException("Invalid receive offer");
                    peer.setRemoteDescription(new Description(request),
                        new SessionDescription(SessionDescription.Type.OFFER, sdp));
                    break;
                }
                case "answer":
                    peer.createAnswer(new Description(request), new MediaConstraints());
                    break;
                case "local":
                    if (answer == null || !answer.equals(cmd.getString("sdp"))) throw new IllegalArgumentException();
                    peer.setLocalDescription(new Description(request),
                        new SessionDescription(SessionDescription.Type.ANSWER, answer));
                    answer = null;
                    break;
                case "candidate":
                    if (!cmd.isNull("candidate")) {
                        JSONObject candidate = cmd.getJSONObject("candidate");
                        String text = candidate.getString("candidate");
                        int line = candidate.getInt("sdpMLineIndex");
                        if (line < 0 || line > 1 || text.length() > 4096 || !text.startsWith("candidate:")
                            || text.indexOf('\n') >= 0 || text.indexOf('\r') >= 0
                            || !peer.addIceCandidate(new IceCandidate(candidate.optString("sdpMid",""), line, text)))
                            throw new IllegalArgumentException("Rejected SFU ICE");
                    }
                    reply(request, null);
                    break;
                case "stats": reply(request, snapshot); break;
                default: throw new IllegalArgumentException("Unsupported receiver command");
            }
        });
    }

    static boolean validOffer(String sdp) {
        if (sdp.length() > 65536 || !sdp.startsWith("v=0")) return false;
        int videos = 0, sounds = 0;
        for (String line : sdp.split("\\r?\\n")) {
            if (line.startsWith("m=video ")) videos++;
            else if (line.startsWith("m=audio ")) sounds++;
            else if (line.startsWith("m=")) return false;
        }
        return videos == 1 && sounds <= 1;
    }

    void surface(JSONObject params, FrameLayout parent, View web, boolean fullscreen) throws JSONException {
        boolean selected = params.getBoolean("selected");
        double gain = selected ? params.getDouble("volume") : 0;
        if (!Double.isFinite(gain)) throw new IllegalArgumentException();
        if (!selected || params.isNull("rect")) {
            visible = false;
            if (overlay != null) { overlay.remove(); overlay = null; }
        } else {
            if (renderer == null) throw new IllegalStateException();
            if (overlay == null) overlay = new SfuVideoView(parent, renderer);
            overlay.fit(width, height);
            overlay.place(params, web, fullscreen);
            visible = true;
        }
        dispatch(() -> {
            volume = Math.max(0, Math.min(1, gain));
            if (audio != null) audio.setVolume(volume);
            audioDevice.setSpeakerMute(volume == 0);
        });
    }

    private void sample() {
        if (reading || peer == null || video == null) return;
        reading = true;
        peer.getStats(report -> dispatch(() -> {
            reading = false;
            snapshot = readStats(report);
        }));
    }

    private static double number(JSONObject o, String key) {
        return o.optDouble(key, 0);
    }

    private JSONArray readStats(RTCStatsReport report) throws JSONException {
        JSONArray rows = new JSONArray();
        JSONObject inbound = null;
        String selected = null;
        Map<String, JSONObject> pairs = new HashMap<>();
        for (RTCStats stat : report.getStatsMap().values()) {
            String type = stat.getType();
            if (!("inbound-rtp".equals(type) || "codec".equals(type) || "candidate-pair".equals(type)
                    || "transport".equals(type))) continue;
            JSONObject row = Json.object("id", stat.getId(), "type", type, "timestamp", stat.getTimestampUs()/1000);
            for (Map.Entry<String,Object> field : stat.getMembers().entrySet()) {
                Object v = field.getValue();
                if (v instanceof String || v instanceof Boolean || (v instanceof Number n && Double.isFinite(n.doubleValue())))
                    row.put(field.getKey(), v);
            }
            if ("candidate-pair".equals(type)) { pairs.put(stat.getId(), row); continue; }
            if ("transport".equals(type) && row.has("selectedCandidatePairId")) selected = row.getString("selectedCandidatePairId");
            if ("inbound-rtp".equals(type) && "video".equals(row.optString("kind"))) inbound = row;
            rows.put(row);
        }
        JSONObject pair = pairs.get(selected);
        if (pair != null) rows.put(pair);
        if (inbound != null) {
            long now = SystemClock.elapsedRealtime();
            playout.sample(now, inbound.getString("id"), inbound.optLong("packetsReceived",0),
                inbound.optLong("packetsLost",0), inbound.optLong("nackCount",0), inbound.optLong("freezeCount",0),
                number(inbound,"jitter")*1000, pair == null ? 0 : number(pair,"currentRoundTripTime")*1000,
                number(inbound,"jitterBufferDelay"), inbound.optLong("jitterBufferEmittedCount",0), audio != null);
            long rendered = renderer.rendered.get();
            renderer.delayMs = playout.renderDelay(now, inbound.optLong("framesReceived",0),
                inbound.optLong("framesDecoded",0), rendered, visible);
            inbound.put("sfuRenderDelayMs", renderer.delayMs);
            inbound.put("framesRendered", rendered);
        }
        return rows;
    }

    @Override public void onAddTrack(RtpReceiver receiver, MediaStream[] streams) {
        MediaStreamTrack track = receiver.track();
        dispatch(() -> {
            if (track instanceof VideoTrack picture && video == null) {
                video = picture;
                video.addSink(renderer);
            } else if (track instanceof AudioTrack sound && audio == null) {
                audio = sound;
                audio.setVolume(volume);
            }
        });
    }

    private void state() {
        if (peer == null) return;
        JSONObject value = Json.object("type","state","connection",peer.connectionState().name().toLowerCase(Locale.ROOT),
            "ice",peer.iceConnectionState().name().toLowerCase(Locale.ROOT),
            "gathering",peer.iceGatheringState().name().toLowerCase(Locale.ROOT));
        if (!value.toString().equals(lastState)) { lastState = value.toString(); emit(value); }
    }
    public void onSignalingChange(PeerConnection.SignalingState value) {}
    public void onConnectionChange(PeerConnection.PeerConnectionState value) { dispatch(this::state); }
    public void onIceConnectionChange(PeerConnection.IceConnectionState value) { dispatch(this::state); }
    public void onIceGatheringChange(PeerConnection.IceGatheringState value) {
        dispatch(() -> { state(); if (value == PeerConnection.IceGatheringState.COMPLETE)
            emit(Json.object("type","candidate","candidate",null)); });
    }
    public void onIceCandidate(IceCandidate ice) {
        dispatch(() -> emit(Json.object("type","candidate","candidate",Json.object(
            "candidate", ice.sdp, "sdpMid", ice.sdpMid, "sdpMLineIndex", ice.sdpMLineIndex))));
    }
    public void onIceConnectionReceivingChange(boolean value) {}
    public void onIceCandidatesRemoved(IceCandidate[] values) {}
    public void onAddStream(MediaStream stream) {}
    public void onRemoveStream(MediaStream stream) {}
    public void onDataChannel(DataChannel channel) { dispatch(channel::close); }
    public void onRenegotiationNeeded() {}

    void close() {
        if (closed) return;
        closed = true;
        if (overlay != null) { overlay.remove(); overlay = null; }
        rtc.execute(() -> {
            if (video != null) video.removeSink(renderer);
            if (peer != null) peer.dispose();
            if (renderer != null) renderer.close();
            if (factory != null) factory.dispose();
            if (audioDevice != null) audioDevice.release();
            if (egl != null) egl.release();
        });
        rtc.shutdown();
    }
}
