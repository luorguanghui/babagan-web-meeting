package cloud.babagan.meeting;

import org.webrtc.CapturerObserver;
import org.webrtc.VideoFrame;
import java.util.ArrayList;

/**
 * One projection, one independently adapted source per connection. WebRTC combines
 * sink requests on a shared VideoSource using the lowest frame-rate ceiling.
 * Deliver borrowed frames synchronously, without copying pixels or queuing textures.
 * Detach waits for a frame callback to finish before the caller disposes its source.
 */
final class ScreenFrameRouter implements CapturerObserver {
    private final CapturerObserver local;
    private final ArrayList<CapturerObserver> viewers = new ArrayList<>();
    private boolean started, previewOnly, visible = true, texturePreview;
    private volatile long inputFrames;

    long inputFrames() { return inputFrames; }

    ScreenFrameRouter(CapturerObserver local) { this.local = local; }

    synchronized void attach(CapturerObserver receiver) {
        if (viewers.contains(receiver)) return;
        if (started) receiver.onCapturerStarted(true);
        viewers.add(receiver);
    }

    synchronized void detach(CapturerObserver receiver) {
        if (viewers.remove(receiver) && started) receiver.onCapturerStopped();
    }

    synchronized void useTexturePreview() {
        texturePreview = true;
        previewOnly = true;
    }

    synchronized boolean needsVideoTrack() {
        return !texturePreview || !previewOnly || !viewers.isEmpty();
    }

    synchronized void previewOnly(boolean value) { previewOnly = value; }
    synchronized void visible(boolean value) { visible = value; }

    @Override public synchronized void onCapturerStarted(boolean success) {
        started = success;
        local.onCapturerStarted(success);
        for (CapturerObserver viewer : viewers) viewer.onCapturerStarted(success);
    }

    @Override public synchronized void onFrameCaptured(VideoFrame frame) {
        if (!started) return;
        inputFrames++;
        for (int i = 0; i < viewers.size(); i++) viewers.get(i).onFrameCaptured(frame);
        // Keep full input for browser/SFU viewers even if the Activity is hidden.
        if (!previewOnly || (!texturePreview && (visible || viewers.isEmpty()))) local.onFrameCaptured(frame);
    }

    @Override public synchronized void onCapturerStopped() {
        if (!started) return;
        started = false;
        for (CapturerObserver viewer : viewers) viewer.onCapturerStopped();
        local.onCapturerStopped();
    }
}
