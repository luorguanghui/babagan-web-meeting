package cloud.babagan.meeting;

import android.app.*;
import android.Manifest;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Point;
import android.media.projection.MediaProjection;
import android.os.*;
import android.view.WindowManager;
import org.json.JSONObject;
import org.webrtc.*;
import org.webrtc.audio.AudioProcessingOptions;
import org.webrtc.audio.JavaAudioDeviceModule;
import java.util.*;
import java.util.concurrent.*;

/** Owns capture beyond Activity backgrounding; never captures before an explicit consent result. */
public final class ScreenCaptureService extends Service {
    interface Listener {
        void started(String sessionId, JSONObject result);
        void failed(String sessionId, String message);
        void event(JSONObject event);
    }
    final class LocalBinder extends Binder { ScreenCaptureService service() { return ScreenCaptureService.this; } }
    private final ScheduledExecutorService rtc = Executors.newSingleThreadScheduledExecutor();
    private final Map<String, ScreenRtpPeer> senders = new HashMap<>();
    private boolean previewOnly, contentSized;
    private int widthLimit, heightLimit;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final LocalBinder binder = new LocalBinder();
    private final OwnerLease<Listener> listeners = new OwnerLease<>();
    private static final java.util.concurrent.atomic.AtomicInteger ACTIVE_CAPTURE_SERVICES = new java.util.concurrent.atomic.AtomicInteger();
    private boolean resourcesActive;
    private volatile String sessionId;
    private PeerConnectionFactory factory;
    private ScreenEncoderFactory encoders;
    private EglBase egl;
    private PeerConnection peer;
    private VideoSource source;
    private ScreenFrameRouter frames;
    private boolean activityVisible = true;
    private VideoTrack track;
    private JavaAudioDeviceModule audioDevice;
    private PlaybackAudioSession playbackAudio;
    private AudioSource playbackSource;
    private AudioTrack playbackTrack;
    private RtpSender screenSender, localAudioSender;
    private ScreenThumbnail thumbnail;
    private ScreenCapturerAndroid capturer;
    private SurfaceTextureHelper texture;
    private ScreenTexturePool texturePool;
    private ScheduledFuture<?> displayCheck;
    private ScheduledFuture<?> synthetic;
    private int frameRate, captureWidth, captureHeight;
    private boolean descriptionSet, foreground;
    private final ArrayList<IceCandidate> earlyIce = new ArrayList<>();

    @Override public IBinder onBind(Intent intent) { return binder; }
    boolean attachListener(Listener value) { return listeners.attach(value); }
    void detachListener(Listener value) { listeners.detach(value); }
    boolean ownedBy(Listener value) { return listeners.owns(value); }
    static boolean hasActiveCapture() { return ACTIVE_CAPTURE_SERVICES.get() > 0; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && "stop".equals(intent.getAction())) { stop(intent.getStringExtra("sessionId"), "notification"); return START_NOT_STICKY; }
        if (intent == null || !"capture".equals(intent.getAction())) { stopSelf(); return START_NOT_STICKY; }
        String id = intent.getStringExtra("sessionId");
        if (id == null || !id.equals(sessionId)) { stopSelf(); return START_NOT_STICKY; }
        try { createNotification(); }
        catch (RuntimeException denied) { fail(id,"Screen sharing could not start in the background"); return START_NOT_STICKY; }
        Intent permission = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra("permission", Intent.class) : intent.getParcelableExtra("permission");
        int width = intent.getIntExtra("width", 1920), height = intent.getIntExtra("height", 1080);
        int rate = intent.getIntExtra("frameRate", 30);
        boolean audio = intent.getBooleanExtra("audio", false);
        boolean gpu = intent.getBooleanExtra("texturePreview", false);
        rtc.execute(() -> begin(id, permission, width, height, rate, false, audio, gpu));
        return START_NOT_STICKY;
    }

    synchronized void prepare(String id) { sessionId = id; if(!resourcesActive){resourcesActive=true;ACTIVE_CAPTURE_SERVICES.incrementAndGet();} }
    void beginSynthetic(String id, boolean gpu) {
        prepare(id);
        rtc.execute(() -> begin(id, null, 640, 360, 15, true, false, gpu));
    }

    private void createNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel("sharing", getString(R.string.share_channel), NotificationManager.IMPORTANCE_LOW));
        Intent stopIntent = new Intent(this, ScreenCaptureService.class).setAction("stop")
            .setData(android.net.Uri.parse("babagan:share/" + sessionId)).putExtra("sessionId",sessionId);
        PendingIntent stop = PendingIntent.getService(this, 1, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(this, "sharing").setSmallIcon(R.drawable.ic_babagan)
            .setContentTitle(getString(R.string.share_title)).setContentText(getString(R.string.share_details))
            .setUsesChronometer(true).setOnlyAlertOnce(true)
            .setContentIntent(open).setOngoing(true).addAction(new Notification.Action.Builder(null, getString(R.string.stop_share), stop).build()).build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(10, notification, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        else startForeground(10, notification);
        foreground = true;
    }

    private boolean owns(String id) { return id != null && id.equals(sessionId); }

    private void begin(String id, Intent permission, int maxWidth, int maxHeight, int rate, boolean test,
                       boolean requestedAudio, boolean gpu) {
        if (!owns(id)) return;
        try {
            initializeWebRtc(getApplicationContext());
            egl = EglBase.create();
            // Bind the callback to this session, never to a successor's mutable service fields.
            java.util.concurrent.atomic.AtomicReference<PlaybackAudioSession> audioInput = new java.util.concurrent.atomic.AtomicReference<>();
            PlaybackAudioSession.Pacer idlePacer = PlaybackAudioSession.realtimePacer();
            audioDevice = JavaAudioDeviceModule.builder(this)
                .setInputSampleRate(PlaybackAudioSession.SAMPLE_RATE).setUseStereoInput(true)
                .setUseHardwareAcousticEchoCanceler(false).setUseHardwareNoiseSuppressor(false)
                .setAudioRecordErrorCallback(new JavaAudioDeviceModule.AudioRecordErrorCallback() {
                    public void onWebRtcAudioRecordInitError(String message) { postAudioFailure(id); }
                    public void onWebRtcAudioRecordStartError(JavaAudioDeviceModule.AudioRecordStartErrorCode code,String message) { postAudioFailure(id); }
                    public void onWebRtcAudioRecordError(String message) { postAudioFailure(id); }
                })
                .setAudioBufferCallback((buffer, format, channels, sampleRate, bytesRead, timestamp) -> {
                    PlaybackAudioSession input=audioInput.get();
                    if(input!=null)return input.onBuffer(buffer,format,channels,sampleRate,bytesRead,timestamp);
                    idlePacer.awaitFrame();buffer.clear();while(buffer.hasRemaining())buffer.put((byte)0);buffer.rewind();return 0;
                }).createAudioDeviceModule();
            // Public API in pinned SDK 144.7559.15: callback-only input, no microphone opened.
            audioDevice.setAudioRecordEnabled(false);
            encoders = new ScreenEncoderFactory(egl.getEglBaseContext());
            factory = PeerConnectionFactory.builder()
                .setAudioDeviceModule(audioDevice)
                .setVideoEncoderFactory(encoders)
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext())).createPeerConnectionFactory();
            source = factory.createVideoSource(true);
            frames = new ScreenFrameRouter(source.getCapturerObserver());
            frames.visible(activityVisible);
            frameRate = test ? 15 : ScreenCaptureProfile.frameRate(rate);
            widthLimit = maxWidth; heightLimit = maxHeight;
            int[] size = test ? new int[]{640,360} : displaySize(maxWidth, maxHeight);
            captureWidth = size[0]; captureHeight = size[1];
            source.adaptOutputFormat(captureWidth, captureHeight, frameRate);
            track = factory.createVideoTrack("babagan-screen", source);
            PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(Collections.emptyList());
            config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
            config.continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY;
            peer = factory.createPeerConnection(config, new Observer(id));
            if (peer == null) throw new IllegalStateException("Could not create the local media connection");
            if (gpu) {
                thumbnail = new ScreenThumbnail(egl.getEglBaseContext());
                thumbnail.visible(activityVisible);
                frames.useTexturePreview();
                previewOnly = true;
                // Negotiate a dormant fallback track. No video source is
                // attached to the loopback encoder during native sharing.
                screenSender = dormantSender(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO);
            } else {
                screenSender = peer.addTrack(track, Collections.singletonList("babagan-screen"));
                configureSender(false);
            }
            if (test) startSynthetic(id);
            else {
                if (permission == null) throw new SecurityException("Screen sharing permission is missing");
                texture = SurfaceTextureHelper.create("BabaganScreen", egl.getEglBaseContext());
                if (texture == null) throw new IllegalStateException("Could not create capture context");
                ScreenTexturePool input = texturePool = new ScreenTexturePool(texture.getHandler(), frames, thumbnail);
                capturer = new ScreenCapturerAndroid(permission, new MediaProjection.Callback() {
                    @Override public void onCapturedContentVisibilityChanged(boolean visible) {
                        input.progress.visible(visible);
                    }
                    @Override public void onStop() { stop(id, "permission-revoked"); }
                    @Override public void onCapturedContentResize(int width, int height) {
                        try { rtc.execute(() -> {
                            if (owns(id) && width >= 2 && height >= 2) {
                                contentSized = true;
                                resize(id,width,height);
                            }
                        }); } catch (RejectedExecutionException ignored) { /* Stopped projection. */ }
                    }
                });
                capturer.initialize(texture, ScreenCaptureService.this, input);
                if (!owns(id)) { cleanup(); return; }
                capturer.startCapture(captureWidth, captureHeight, frameRate);
                // SDK 144 reuses the approved VirtualDisplay on API 31+. Older SDK
                // paths create a display, which is inappropriate for stall repair.
                if (Build.VERSION.SDK_INT >= 31) displayCheck = rtc.scheduleWithFixedDelay(() -> {
                    if (!owns(id) || capturer == null || !input.progress.shouldRebind(SystemClock.elapsedRealtime())) return;
                    try { capturer.changeCaptureFormat(captureWidth, captureHeight, frameRate); }
                    catch (RuntimeException ignored) { /* Do not consume a second consent token. */ }
                }, 500, 500, TimeUnit.MILLISECONDS);
            }
            if (!owns(id)) { cleanup(); return; }
            playbackAudio = new PlaybackAudioSession(requestedAudio&&!test,Build.VERSION.SDK_INT,
                checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED,
                // Reuse the ScreenCapturer's projection. Redeeming its consent Intent twice fails on Android 14+.
                () -> {
                    if(Build.VERSION.SDK_INT<29)throw new UnsupportedOperationException("Playback audio requires Android 10");
                    return new BufferedPlaybackRecorder(new AndroidPlaybackRecorder(this,capturer.getMediaProjection()));
                },
                () -> postAudioFailure(id),PlaybackAudioSession.realtimePacer());
            audioInput.set(playbackAudio);
            if(playbackAudio.isActive()) {
                try {
                    playbackSource=factory.createAudioSource(new MediaConstraints());
                    playbackTrack=factory.createAudioTrack("babagan-screen-audio",playbackSource);
                    if(!playbackTrack.setAudioProcessingOptions(AudioProcessingOptions.raw()).isSuccess())throw new IllegalStateException("Raw playback audio is unavailable");
                    localAudioSender = gpu ? dormantSender(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO)
                        : peer.addTrack(playbackTrack, Collections.singletonList("babagan-screen"));
                    if (localAudioSender == null) throw new IllegalStateException("Playback audio sender is unavailable");
                } catch(RuntimeException error) {
                    playbackAudio.close();
                    if(playbackTrack!=null){playbackTrack.dispose();playbackTrack=null;}
                    if(playbackSource!=null){playbackSource.dispose();playbackSource=null;}
                }
            }
            final boolean systemAudio=playbackAudio.isActive()&&playbackTrack!=null;
            final String systemAudioReason=requestedAudio&&!systemAudio?(playbackAudio.unavailableReason()==null?"unavailable":playbackAudio.unavailableReason()):null;
            if(!owns(id)) { cleanup();return; }
            final org.json.JSONArray nativeCodecs = ScreenRtpConfig.advertisedCodecs(factory);
            PeerConnection current = peer;
            current.createOffer(new SimpleSdpObserver() {
                @Override public void onCreateSuccess(SessionDescription offer) {
                    if (!owns(id)) return;
                    SessionDescription configuredOffer = new SessionDescription(offer.type, ScreenCaptureProfile.withFrameRate(offer.description,frameRate));
                    current.setLocalDescription(new SimpleSdpObserver() {
                        @Override public void onSetSuccess() {
                            if (!owns(id)) return;
                            main.post(() -> {
                                Listener sink = listeners.get();
                                if (sink != null && owns(id)) sink.started(id, Json.object("sessionId",id,
                                    "offer",Json.object("type","offer","sdp",configuredOffer.description),
                                    "width",captureWidth,"height",captureHeight,"frameRate",frameRate,"nativeCodecs",nativeCodecs,
                                    "texturePreview",gpu,
                                    "systemAudio",systemAudio,"systemAudioExcludesOwnApp",systemAudio,"systemAudioReason",systemAudioReason));
                            });
                        }
                        @Override public void onSetFailure(String error) { fail(id, error); }
                    }, configuredOffer);
                }
                @Override public void onCreateFailure(String error) { fail(id,error); }
            }, new MediaConstraints());
        } catch (Exception error) { fail(id, error.getMessage() == null ? "Screen capture failed" : error.getMessage()); }
    }

    private RtpSender dormantSender(MediaStreamTrack.MediaType type) {
        RtpTransceiver.RtpTransceiverInit init = new RtpTransceiver.RtpTransceiverInit(
            RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, Collections.singletonList("babagan-screen"),
            Collections.singletonList(new RtpParameters.Encoding("", false, null)));
        RtpTransceiver transceiver = peer.addTransceiver(type, init);
        if (transceiver == null) throw new IllegalStateException("Cannot negotiate fallback");
        return transceiver.getSender();
    }

    void previewSurface(String id, android.graphics.SurfaceTexture target, boolean attach) {
        try {
            rtc.execute(() -> {
                if (!owns(id) || thumbnail == null) {
                    if (!attach) target.release();
                    return;
                }
                if (attach) {
                    thumbnail.attach(target);
                    if (texture != null) texture.forceFrame();
                } else thumbnail.detach(target);
            });
        } catch (RejectedExecutionException ignored) {
            if (!attach) target.release();
        }
    }

    private void setLocalInputs(boolean enabled) {
        if (!screenSender.setTrack(enabled ? track : null, false))
            throw new IllegalStateException("Cannot switch local video input");
        if (localAudioSender != null && !localAudioSender.setTrack(enabled ? playbackTrack : null, false))
            throw new IllegalStateException("Cannot switch local audio input");
        previewOnly = !enabled;
        frames.previewOnly(previewOnly);
        if (descriptionSet) configureLocalBridge();
        if (enabled && texture != null) texture.forceFrame();
    }

    private void configureLocalBridge() {
        configureSender(true);
        if (thumbnail == null || localAudioSender == null) return;
        RtpParameters parameters = localAudioSender.getParameters();
        for (RtpParameters.Encoding encoding : parameters.encodings) encoding.active = !previewOnly;
        if (!localAudioSender.setParameters(parameters)) throw new IllegalStateException("Cannot configure local audio");
    }

    void rawDemand(String id, boolean required, java.util.function.Consumer<Boolean> done) {
        rtc.execute(() -> {
            boolean accepted = false;
            try {
                if (!owns(id) || thumbnail == null || screenSender == null) return;
                if (required == previewOnly) setLocalInputs(required);
                accepted = true;
            } catch (RuntimeException error) {
                try { setLocalInputs(!required); }
                catch (RuntimeException rollbackFailed) { fail(id, "Cannot restore local media"); }
            } finally {
                boolean result = accepted;
                main.post(() -> done.accept(result && owns(id)));
            }
        });
    }

    private static boolean initialized;
    static void initializeWebRtc(Context context) {
        synchronized (ScreenCaptureService.class) {
            if (initialized) return;
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions());
            initialized = true;
        }
    }

    private void postAudioFailure(String id) {
        try { rtc.execute(() -> audioFailed(id)); } catch(RejectedExecutionException ignored) { /* Service already destroyed. */ }
    }
    private void audioFailed(String id) {
        if(!owns(id)||playbackTrack==null)return;
        // Keep the screen publication alive. The web side stops/removes only its audio track.
        if(playbackAudio!=null)playbackAudio.close();
        playbackTrack.setEnabled(false);
        emit(Json.object("v",1,"event","capture.audio-ended","sessionId",id,"reason","unavailable"));
    }

    private void configureSender(boolean negotiated) {
        ScreenCaptureProfile.applySenderConfiguration(negotiated, () -> {
        RtpParameters parameters = screenSender.getParameters();
        if (parameters.encodings.isEmpty()) throw new IllegalStateException("Native video sender has no negotiated encoding");
        parameters.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION;
        // Keep fallback available. Lower only the on-device preview, never the shared source.
        boolean legacyPreview = thumbnail == null && previewOnly;
        int localRate = legacyPreview ? 15 : frameRate;
        for (RtpParameters.Encoding encoding : parameters.encodings) {
            if (thumbnail != null) encoding.active = !previewOnly;
            encoding.maxBitrateBps = legacyPreview ? 1_000_000 : 12_000_000;
            encoding.maxFramerate = localRate;
            encoding.scaleResolutionDownBy = legacyPreview ? 2.0 : 1.0;
        }
        if (!screenSender.setParameters(parameters)) throw new IllegalStateException("Native video sender rejected the selected frame rate");
        if (!negotiated) return;
        RtpParameters applied = screenSender.getParameters();
        if (applied.encodings.isEmpty()) throw new IllegalStateException("Native video sender lost its negotiated encoding");
        for (RtpParameters.Encoding encoding : applied.encodings) {
            if (!Integer.valueOf(localRate).equals(encoding.maxFramerate)) throw new IllegalStateException("Native video sender did not retain the selected frame rate");
        }
        });
    }

    private void resize(String id, int width, int height) {
        if (!owns(id) || capturer == null || width < 2 || height < 2) return;
        int[] size = boundSize(width,height,widthLimit,heightLimit);
        if (captureWidth == size[0] && captureHeight == size[1]) return;
        captureWidth=size[0]; captureHeight=size[1];
        try {
            capturer.changeCaptureFormat(captureWidth,captureHeight,frameRate);
            source.adaptOutputFormat(captureWidth,captureHeight,frameRate);
        } catch (RuntimeException error) { fail(id,"Could not resize the shared screen"); return; }
        for (String key : new ArrayList<>(senders.keySet())) {
            try { senders.get(key).resize(captureWidth,captureHeight); }
            catch (RuntimeException error) { senderFailed(id,key); }
        }
        emit(Json.object("v",1,"event","capture.resized","sessionId",id,"width",captureWidth,"height",captureHeight,"frameRate",frameRate));
    }

    private int[] displaySize(int maxWidth, int maxHeight) {
        WindowManager manager = getSystemService(WindowManager.class);
        if (Build.VERSION.SDK_INT >= 30) { android.graphics.Rect bounds=manager.getMaximumWindowMetrics().getBounds(); return boundSize(bounds.width(),bounds.height(),maxWidth,maxHeight); }
        Point point = new Point(); manager.getDefaultDisplay().getRealSize(point);
        return boundSize(point.x,point.y,maxWidth,maxHeight);
    }
    static int[] boundSize(int width,int height,int maxWidth,int maxHeight) {
        int shortLimit=Math.min(Math.min(maxWidth,maxHeight),1080), longLimit=Math.min(Math.max(maxWidth,maxHeight),1920);
        double scale=Math.min(1.0,Math.min((double)shortLimit/Math.min(width,height),(double)longLimit/Math.max(width,height)));
        return new int[]{Math.max(2,((int)(width*scale)/2)*2),Math.max(2,((int)(height*scale)/2)*2)};
    }

    void activityVisible(Listener owner, boolean visible) {
        if (!ownedBy(owner)) return;
        try {
            rtc.execute(() -> {
                activityVisible = visible;
                if (frames != null) frames.visible(visible);
                if (thumbnail != null) thumbnail.visible(visible);
                if (visible && previewOnly && texture != null) texture.forceFrame();
            });
        } catch (RejectedExecutionException ignored) { /* Service destroyed. */ }
    }

    private void preview(boolean reduce) {
        if (thumbnail != null || previewOnly == reduce) return;
        previewOnly = reduce;
        frames.previewOnly(reduce);
        if (descriptionSet) {
            try { configureSender(true); }
            catch (RuntimeException unsupported) {
                previewOnly = false;
                frames.previewOnly(false);
                configureSender(true);
            }
        }
        if (!previewOnly && texture != null) texture.forceFrame();
    }

    void senderCommand(String id, String key, JSONObject command) {
        rtc.execute(() -> {
            if (!owns(id) || factory == null || track == null) return;
            String type = command.optString("type");
            ScreenRtpPeer sender = senders.get(key);
            try {
                if ("preview".equals(type)) {
                    preview(!senders.isEmpty() && command.getBoolean("reduce"));
                } else if ("close".equals(type)) {
                    closeSender(key);
                } else if ("start".equals(type)) {
                    if (sender != null || senders.size() >= 4) throw new IllegalStateException("Sender limit");
                    sender = new ScreenRtpPeer(rtc, () -> owns(id),
                        data -> senderEvent(id,key,data), () -> senderFailed(id,key),
                        () -> {
                            // A session-wide refresh must not make other viewers burst.
                            if (owns(id) && senders.size() == 1 && senders.containsKey(key)) encoders.requestRefresh();
                        });
                    senders.put(key,sender);
                    sender.start(command, factory, frames,
                        playbackAudio != null && playbackAudio.isActive() ? playbackTrack : null,
                        captureWidth, captureHeight, frameRate);
                    if (thumbnail != null && texture != null) texture.forceFrame();
                } else if (sender != null) sender.command(command);
            } catch (Exception invalid) { senderFailed(id,key); }
        });
    }

    private void closeSender(String key) {
        ScreenRtpPeer sender = senders.remove(key);
        if (sender != null) sender.close();
        if (thumbnail == null && senders.isEmpty() && previewOnly) {
            try { preview(false); } catch (RuntimeException error) { fail(sessionId,"Could not restore screen quality"); }
        }
    }

    private void senderFailed(String id, String key) {
        closeSender(key);
        senderEvent(id,key,Json.object("type","error","message","Android screen sender unavailable"));
    }

    private void senderEvent(String id, String key, JSONObject data) {
        if (owns(id)) emit(Json.object("v",1,"event","capture.sender","sessionId",id,"peerId",key,"data",data));
    }

    void signal(String id, JSONObject params) {
        rtc.execute(() -> {
            if (!owns(id) || peer == null) return;
            try {
                if (params.has("description")) {
                    JSONObject description=params.getJSONObject("description");
                    if (!"answer".equals(description.getString("type"))) throw new IllegalArgumentException("Expected an answer");
                    peer.setRemoteDescription(new SimpleSdpObserver() {
                        @Override public void onSetSuccess() {
                            rtc.execute(() -> {
                                if (!owns(id) || peer == null) return;
                                try {
                                    configureLocalBridge();
                                    descriptionSet = true;
                                    for (IceCandidate ice : earlyIce) peer.addIceCandidate(ice);
                                    earlyIce.clear();
                                } catch (Exception error) { fail(id,error.getMessage()); }
                            });
                        }
                        @Override public void onSetFailure(String error) { fail(id,error); }
                    },new SessionDescription(SessionDescription.Type.ANSWER,description.getString("sdp")));
                } else if (!params.isNull("candidate")) {
                    JSONObject candidate=params.getJSONObject("candidate");
                    IceCandidate ice=new IceCandidate(candidate.optString("sdpMid","0"),candidate.optInt("sdpMLineIndex",0),candidate.getString("candidate"));
                    if(descriptionSet)peer.addIceCandidate(ice); else if(earlyIce.size()<128)earlyIce.add(ice);
                }
            } catch(Exception error) { fail(id,"Invalid local media signal"); }
        });
    }

    synchronized void stop(String id,String reason) {
        if(!owns(id))return;
        sessionId=null;
        rtc.execute(this::cleanup);
        emit(Json.object("v",1,"event","capture.ended","sessionId",id,"reason",reason));
        main.post(() -> { if(sessionId==null){if(foreground){stopForeground(STOP_FOREGROUND_REMOVE);foreground=false;}stopSelf();} });
    }
    private void fail(String id,String message) {
        if(!owns(id))return;
        main.post(() -> { Listener sink=listeners.get(); if(sink!=null)sink.failed(id,message); });
        stop(id,"error");
    }
    private void emit(JSONObject message) { main.post(() -> { Listener sink=listeners.get();if(sink!=null)sink.event(message); }); }

    private void cleanup() {
        if(displayCheck!=null){displayCheck.cancel(false);displayCheck=null;}
        if(synthetic!=null){synthetic.cancel(false);synthetic=null;}
        // Unblock the callback before peer/factory disposal waits for WebRTC's audio thread.
        if(playbackAudio!=null){playbackAudio.close();playbackAudio=null;}
        for (ScreenRtpPeer sender : senders.values()) sender.close();
        senders.clear();
        previewOnly = contentSized = false;
        if(capturer!=null){try{capturer.stopCapture();}catch(Exception ignored){}capturer.dispose();capturer=null;}
        if(frames!=null){frames.onCapturerStopped();frames=null;}
        if(peer!=null){peer.close();peer.dispose();peer=null;}
        if(playbackTrack!=null){playbackTrack.dispose();playbackTrack=null;}
        if(playbackSource!=null){playbackSource.dispose();playbackSource=null;}
        screenSender=null;
        localAudioSender=null;
        if(track!=null){track.dispose();track=null;}
        if(source!=null){source.dispose();source=null;}
        if (thumbnail != null) { thumbnail.release(); thumbnail = null; }
        if(texturePool!=null){texturePool.dispose();texturePool=null;}
        if(texture!=null){texture.dispose();texture=null;}
        if(factory!=null){factory.dispose();factory=null;}
        encoders=null;
        if(audioDevice!=null){audioDevice.release();audioDevice=null;}
        if(egl!=null){egl.release();egl=null;}
        descriptionSet=false;earlyIce.clear();
        synchronized(this){if(sessionId==null&&resourcesActive){resourcesActive=false;ACTIVE_CAPTURE_SERVICES.decrementAndGet();}}
        MainActivity.servicesChanged();
    }

    private void startSynthetic(String id) {
        if(!BuildConfig.DEBUG)throw new SecurityException("Synthetic source is only available in debug builds");
        frames.onCapturerStarted(true);
        byte[] yRamp = new byte[640+220];
        for (int x=0;x<yRamp.length;x++) yRamp[x]=(byte)(16+x%220);
        byte[] uPlane=new byte[320*180], vPlane=new byte[320*180];
        Arrays.fill(uPlane,(byte)96); Arrays.fill(vPlane,(byte)160);
        final int[] count={0};
        synthetic=rtc.scheduleWithFixedDelay(() -> {
            if(!owns(id)||source==null)return;
            JavaI420Buffer buffer=JavaI420Buffer.allocate(640,360);
            int index=count[0]++;
            java.nio.ByteBuffer yPlane=buffer.getDataY();
            for (int y=0;y<360;y++) yPlane.put(yRamp,(y+index*5)%220,640);
            buffer.getDataU().put(uPlane); buffer.getDataV().put(vPlane);
            VideoFrame frame=new VideoFrame(buffer,0,System.nanoTime());
            try {
                frames.onFrameCaptured(frame);
                if (thumbnail != null && thumbnail.due(SystemClock.elapsedRealtimeNanos())) thumbnail.draw(frame);
            } finally { frame.release(); }
        },0,67,TimeUnit.MILLISECONDS);
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        String id = sessionId;
        if (id != null) rtc.execute(() -> {
            // On Android 14+ an individual app's content bounds can differ from the device.
            if (!owns(id) || contentSized || capturer == null) return;
            int[] size = displaySize(widthLimit,heightLimit);
            resize(id,size[0],size[1]);
        });
    }
    @Override public void onDestroy() { String id=sessionId;if(id!=null)stop(id,"service-destroyed");rtc.shutdown();super.onDestroy(); }

    private final class Observer implements PeerConnection.Observer {
        private final String id; Observer(String id){this.id=id;}
        public void onSignalingChange(PeerConnection.SignalingState state){}
        public void onIceConnectionChange(PeerConnection.IceConnectionState state){if(state==PeerConnection.IceConnectionState.FAILED)fail(id,"Local media connection failed");}
        public void onIceConnectionReceivingChange(boolean receiving){}
        public void onIceGatheringChange(PeerConnection.IceGatheringState state){if(state==PeerConnection.IceGatheringState.COMPLETE&&owns(id))emit(Json.object("v",1,"event","capture.signal","sessionId",id,"candidate",null));}
        public void onIceCandidate(IceCandidate candidate){if(owns(id))emit(Json.object("v",1,"event","capture.signal","sessionId",id,"candidate",Json.object("candidate",candidate.sdp,"sdpMid",candidate.sdpMid,"sdpMLineIndex",candidate.sdpMLineIndex)));}
        public void onIceCandidatesRemoved(IceCandidate[] candidates){}
        public void onAddStream(MediaStream stream){}
        public void onRemoveStream(MediaStream stream){}
        public void onDataChannel(DataChannel channel){}
        public void onRenegotiationNeeded(){}
        public void onAddTrack(RtpReceiver receiver,MediaStream[] streams){}
    }
    private static class SimpleSdpObserver implements SdpObserver {
        public void onCreateSuccess(SessionDescription sdp){}public void onSetSuccess(){}public void onCreateFailure(String error){}public void onSetFailure(String error){}
    }
}
