package cloud.babagan.meeting;

import org.json.JSONObject;
import org.webrtc.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.*;

/** One viewer. All mutations and disposal run on the projection's RTC executor.
 * Each peer owns its adapted video source. Projection, playback track, EGL, ADM and factory
 * belong to ScreenCaptureService. */
final class ScreenRtpPeer implements PeerConnection.Observer {
    private final ScheduledExecutorService rtc;
    private final BooleanSupplier current;
    private final Consumer<JSONObject> emit;
    private final Runnable failed, refresh;
    private final ScreenLinkRate link = new ScreenLinkRate();
    private final List<IceCandidate> pending = new ArrayList<>();
    private PeerConnection peer;
    private RtpSender sender, audioSender;
    private final ScreenAudioBudget audioBudget = new ScreenAudioBudget();
    private ScreenFrameRouter frames;
    private VideoSource videoSource;
    private VideoTrack videoTrack;
    private int captureRate;
    private ScreenRepairBudget budget;
    private String codecName;
    private int transportCap;
    private boolean initialRate = true;
    private long lastAudioCheck = -1;
    private boolean answering, negotiated, closed;
    private ScheduledFuture<?> poll;
    private ScreenSenderStats stats;
    private String previousState;

    ScreenRtpPeer(ScheduledExecutorService rtc, BooleanSupplier current, Consumer<JSONObject> emit,
                  Runnable failed, Runnable refresh) {
        this.rtc = rtc;
        this.current = current;
        this.emit = emit;
        this.failed = failed;
        this.refresh = refresh;
    }

    void start(JSONObject command, PeerConnectionFactory factory, ScreenFrameRouter router, AudioTrack audio,
               int width, int height, int fps) throws Exception {
        codecName = command.getString("codec");
        if (peer != null || !("h264".equals(codecName) || "h265".equals(codecName)) || command.optBoolean("remoteControl")
                || command.optBoolean("hevcDataChannel")) throw new IllegalArgumentException("Invalid screen sender");
        boolean withAudio = command.getBoolean("audio");
        if (withAudio && audio == null) throw new IllegalStateException("Playback audio unavailable");
        transportCap = command.getInt("maxBitrate");
        budget = new ScreenRepairBudget(transportCap, fps);
        PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(
            ScreenRtpConfig.servers(command.getJSONArray("iceServers")));
        String policy = command.getString("iceTransportPolicy");
        if ("relay".equals(policy)) config.iceTransportsType = PeerConnection.IceTransportsType.RELAY;
        else if (!"all".equals(policy)) throw new IllegalArgumentException("Invalid ICE policy");
        config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        config.continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY;
        config.disableIPv6OnWifi = false;
        peer = factory.createPeerConnection(config,this);
        if (peer == null) throw new IllegalStateException("No peer connection");
        RtpTransceiver.RtpTransceiverInit init = new RtpTransceiver.RtpTransceiverInit(
            RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, Collections.singletonList("babagan-screen"));
        // Creating a second track on the same source would still share the preview cap.
        captureRate = fps;
        videoSource = factory.createVideoSource(true);
        resize(width, height);
        videoTrack = factory.createVideoTrack("babagan-screen", videoSource);
        frames = router;
        frames.attach(videoSource.getCapturerObserver());
        RtpTransceiver transceiver = peer.addTransceiver(videoTrack, init);
        sender = transceiver.getSender();
        List<RtpCapabilities.CodecCapability> codecs = new ArrayList<>();
        for (RtpCapabilities.CodecCapability codec :
                factory.getRtpSenderCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO).codecs) {
            if (codecName.equalsIgnoreCase(codec.name) || "rtx".equalsIgnoreCase(codec.name)
                    || "red".equalsIgnoreCase(codec.name) || "ulpfec".equalsIgnoreCase(codec.name)) codecs.add(codec);
        }
        if (codecs.stream().noneMatch(c -> codecName.equalsIgnoreCase(c.name)) || !transceiver.setCodecPreferences(codecs).isSuccess())
            throw new IllegalStateException("Unsupported video sender");
        if (withAudio) {
            RtpTransceiver sound = peer.addTransceiver(audio, init);
            if (sound == null) throw new IllegalStateException("No audio sender");
            audioSender = sound.getSender();
        }
        peer.createOffer(new Sdp() {
            @Override public void onCreateSuccess(SessionDescription value) {
                dispatch(() -> {
                    if (!ScreenRtpConfig.supportsRepair(value.description, codecName)) { fail(); return; }
                    String sdp = ScreenCaptureProfile.withFrameRate(value.description, fps);
                    peer.setLocalDescription(new Sdp() {
                        @Override public void onSetSuccess() {
                            dispatch(() -> emit.accept(Json.object("type","offer","sdp",sdp)));
                        }
                    }, new SessionDescription(value.type, sdp));
                });
            }
        }, new MediaConstraints());
    }

    void resize(int width, int height) {
        if (!closed && videoSource != null) videoSource.adaptOutputFormat(width, height, captureRate);
    }

    void command(JSONObject command) throws Exception {
        switch (command.getString("type")) {
            case "answer": {
                String sdp = command.getString("sdp");
                if (answering || !ScreenRtpConfig.supportsRepair(sdp, codecName)) { fail(); return; }
                answering = true;
                peer.setRemoteDescription(new Sdp() {
                    @Override public void onSetSuccess() {
                        dispatch(() -> {
                            negotiated = true;
                            configureTransport();
                            prioritizeAudio();
                            configure();
                            for (IceCandidate ice : pending) peer.addIceCandidate(ice);
                            pending.clear();
                            sample();
                        });
                    }
                }, new SessionDescription(SessionDescription.Type.ANSWER, sdp));
                break;
            }
            case "candidate": {
                if (command.isNull("candidate")) break;
                JSONObject data = command.getJSONObject("candidate");
                String line = data.getString("candidate");
                int index = data.getInt("sdpMLineIndex");
                if (line.length() > 8192 || index < 0 || index > 1 || !line.startsWith("candidate:")) return;
                IceCandidate ice = new IceCandidate(data.optString("sdpMid", ""), index, line);
                if (negotiated) peer.addIceCandidate(ice);
                else if (pending.size() < 128) pending.add(ice);
                break;
            }
            case "bitrate":
                transportCap = command.getInt("maxBitrate");
                budget.setCap(transportCap);
                if (negotiated) { configureTransport(); configure(); }
                break;
            default: throw new IllegalArgumentException("Invalid sender command");
        }
    }

    // The connection's start and ceiling belong to the viewer allocation, independent
    // of the local preview. Never reset the congestion estimate on a budget change.
    private void configureTransport() {
        // Avoid saturating a mobile uplink with a full-rate keyframe burst on each reconnect.
        boolean sharingAudio = audioSender != null || MicrophoneService.isRequestedActive();
        int video = videoLimit();
        Integer start = initialRate ? Integer.valueOf(sharingAudio ? Math.min(2_500_000, video) : video) : null;
        initialRate = false;
        // An older implementation may decline the optional connection hint. The RTP
        // sender still enforces the hard video cap in configure().
        // Limit padding/probing as well as video. Allow space for audio and RTX.
        int wire = Math.min(transportCap, video + Math.max(320_000, video / 5));
        peer.setBitrate(null, start, wire);
    }

    private void prioritizeAudio() {
        if (audioSender == null) return;
        try {
            RtpParameters parameters = audioSender.getParameters();
            for (RtpParameters.Encoding encoding : parameters.encodings) {
                encoding.bitratePriority = 4.0;
                encoding.networkPriority = Priority.HIGH;
            }
            // Optional on older WebRTC builds. The video budget remains in force.
            audioSender.setParameters(parameters);
        } catch (RuntimeException ignored) { /* Keep the negotiated audio track. */ }
    }

    private int videoLimit() { return link.limit(audioBudget.limit(budget.bitrate())); }
    private int videoRate() { return link.frameRate(budget.frameRate()); }

    private void configure() {
        RtpParameters parameters = sender.getParameters();
        if (parameters.encodings.isEmpty()) throw new IllegalStateException("Missing negotiated encoder");
        // Motion profiles should shed pixels before pacing all the way down to single-digit fps.
        parameters.degradationPreference = captureRate >= 60
            ? RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
            : RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION;
        for (RtpParameters.Encoding encoding : parameters.encodings) {
            encoding.maxBitrateBps = videoLimit();
            encoding.maxFramerate = videoRate();
            encoding.scaleResolutionDownBy = link.scale();
        }
        if (!sender.setParameters(parameters)) throw new IllegalStateException("Sender settings rejected");
    }

    private void sample() {
        if (closed || !current.getAsBoolean()) return;
        peer.getStats(report -> dispatch(() -> {
            stats = new ScreenSenderStats(report);
            int before = videoLimit();
            int fps = videoRate();
            double scale = link.scale();
            boolean requestKey = stats.updateLink(link, transportCap);
            stats.adjust(budget);
            // Keep the audio protection window at its original one-second cadence.
            long now = android.os.SystemClock.elapsedRealtime();
            if (lastAudioCheck < 0 || now - lastAudioCheck >= 950) {
                stats.updateAudioBudget(audioBudget, transportCap,
                    audioSender != null || MicrophoneService.isRequestedActive());
                lastAudioCheck = now;
            }
            if (videoLimit() != before) configureTransport();
            if (videoLimit() != before || videoRate() != fps || link.scale() != scale) configure();
            if (requestKey) refresh.run();
            state();
            if (stats.outbound != null) {
                emit.accept(Json.object("type","rtc-stats","entries",stats.entries,
                    "maxBitrate",videoLimit(),"maxFramerate",videoRate()));
            }
            poll = rtc.schedule(() -> dispatch(this::sample), 500, TimeUnit.MILLISECONDS);
        }));
    }

    private void state() {
        JSONObject event = Json.object("type","state","connectionState", lower(peer.connectionState()),
            "iceConnectionState",lower(peer.iceConnectionState()), "iceGatheringState",lower(peer.iceGatheringState()),
            "direct",stats != null && stats.direct(), "localCandidateType",stats == null ? null : stats.localType,
            "remoteCandidateType", stats == null ? null : stats.remoteType, "selectedAddressFamily",stats == null ? null : stats.family,
            "selectedRemoteIp",stats == null ? null : stats.remoteIp, "selectedRemotePort",stats == null ? null : stats.remotePort);
        String snapshot = event.toString();
        if (!snapshot.equals(previousState)) { previousState = snapshot; emit.accept(event); }
    }

    private static String lower(Enum<?> value) { return value.name().toLowerCase(Locale.ROOT); }

    private void dispatch(Runnable task) {
        try {
            rtc.execute(() -> {
                if (closed || !current.getAsBoolean()) return;
                try { task.run(); } catch (RuntimeException error) { fail(); }
            });
        } catch (RejectedExecutionException ignored) { /* Projection has stopped. */ }
    }
    private void fail() { if (!closed) failed.run(); }

    void close() {
        if (closed) return;
        closed = true;
        if (poll != null) poll.cancel(false);
        pending.clear();
        if (frames != null) { frames.detach(videoSource.getCapturerObserver()); frames = null; }
        if (peer != null) { peer.close(); peer.dispose(); peer = null; }
        if (videoTrack != null) { videoTrack.dispose(); videoTrack = null; }
        if (videoSource != null) { videoSource.dispose(); videoSource = null; }
    }

    private class Sdp implements SdpObserver {
        public void onCreateSuccess(SessionDescription value) {}
        public void onSetSuccess() {}
        public void onCreateFailure(String reason) { dispatch(ScreenRtpPeer.this::fail); }
        public void onSetFailure(String reason) { dispatch(ScreenRtpPeer.this::fail); }
    }
    public void onConnectionChange(PeerConnection.PeerConnectionState next) { dispatch(this::state); }
    public void onIceConnectionChange(PeerConnection.IceConnectionState next) { dispatch(this::state); }
    public void onIceGatheringChange(PeerConnection.IceGatheringState next) {
        dispatch(() -> {
            state();
            if (next == PeerConnection.IceGatheringState.COMPLETE)
                emit.accept(Json.object("type","candidate","candidate",null));
        });
    }
    public void onIceCandidate(IceCandidate ice) {
        dispatch(() -> emit.accept(Json.object("type","candidate","candidate",Json.object(
            "candidate",ice.sdp,"sdpMid",ice.sdpMid,"sdpMLineIndex",ice.sdpMLineIndex))));
    }
    public void onSignalingChange(PeerConnection.SignalingState state) {}
    public void onIceConnectionReceivingChange(boolean receiving) {}
    public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
    public void onAddStream(MediaStream stream) {}
    public void onRemoveStream(MediaStream stream) {}
    public void onDataChannel(DataChannel channel) { dispatch(channel::close); }
    public void onRenegotiationNeeded() {}
}
