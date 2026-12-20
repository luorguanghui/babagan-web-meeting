package cloud.babagan.meeting;

import android.graphics.SurfaceTexture;
import org.webrtc.*;

/** RTC owns EGL lifetime. Only the capture thread calls due() and draw(). */
final class ScreenThumbnail {
    static final int LONG_EDGE = 480;
    static final long INTERVAL_NS = 1_000_000_000L / 12;
    private final EglRenderer renderer = new EglRenderer("ScreenThumbnail");
    private volatile boolean showing;
    private SurfaceTexture surface;
    private boolean visible = true;
    private volatile long lastNs = Long.MIN_VALUE;

    ScreenThumbnail(EglBase.Context shared) {
        renderer.init(shared, EglBase.CONFIG_PLAIN, new GlRectDrawer());
    }

    static int dimension(int side, int longest) {
        return Math.max(1, Math.round(side * Math.min(1f, (float) LONG_EDGE / longest)));
    }

    void attach(SurfaceTexture target) {
        if (surface == target) return;
        if (surface != null) renderer.releaseEglSurface(() -> {});
        renderer.createEglSurface(target);
        surface = target;
        lastNs = Long.MIN_VALUE;
        showing = visible;
    }

    void detach(SurfaceTexture target) {
        if (surface != target) {
            target.release();
            return;
        }
        showing = false;
        surface = null;
        renderer.releaseEglSurface(target::release);
    }

    void visible(boolean value) {
        visible = value;
        if (value) lastNs = Long.MIN_VALUE;
        showing = visible && surface != null;
    }

    boolean due(long now) {
        if (!showing || (lastNs != Long.MIN_VALUE && now >= lastNs && now - lastNs < INTERVAL_NS)) return false;
        lastNs = now;
        return true;
    }

    void draw(VideoFrame frame) {
        if (showing) renderer.onFrame(frame);
    }

    void release() {
        showing = false;
        surface = null;
        renderer.release();
    }
}
