package cloud.babagan.meeting;

import android.graphics.Canvas;
import android.graphics.Rect;
import android.graphics.SurfaceTexture;
import android.opengl.GLES20;
import android.opengl.Matrix;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.widget.FrameLayout;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.webrtc.*;

/** Created exclusively by the SFU receiver. Bounds are physical pixels from
 * the WebView's left edge, independent of the Activity's layout direction. */
@android.annotation.SuppressLint({"ViewConstructor", "RtlHardcoded"})
final class SfuVideoView extends FrameLayout implements TextureView.SurfaceTextureListener {
    private final TextureView view;
    private final ArrayList<Rect> holes = new ArrayList<>();
    private final Renderer renderer;
    private Rect box;
    private int width, height;

    SfuVideoView(FrameLayout parent, Renderer renderer) {
        super(parent.getContext());
        this.renderer = renderer;
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        view = new TextureView(getContext());
        view.setOpaque(false);
        view.setSurfaceTextureListener(this);
        addView(view, new LayoutParams(1, 1, Gravity.TOP | Gravity.LEFT));
        parent.addView(this, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    }

    private static Rect bounds(JSONObject p, int dx, int dy) throws JSONException {
        int x = p.getInt("x"), y = p.getInt("y"), w = p.getInt("width"), h = p.getInt("height");
        if (x < -32768 || x > 32768 || y < -32768 || y > 32768
                || w <= 0 || h <= 0 || w > 16384 || h > 16384) throw new JSONException("Invalid bounds");
        return new Rect(x + dx, y + dy, x + dx + w, y + dy + h);
    }

    void place(JSONObject params, View web, boolean fullscreen) throws JSONException {
        int[] webAt = new int[2], parentAt = new int[2];
        web.getLocationInWindow(webAt);
        ((View)getParent()).getLocationInWindow(parentAt);
        int dx = fullscreen ? 0 : webAt[0] - parentAt[0], dy = fullscreen ? 0 : webAt[1] - parentAt[1];
        box = bounds(params.getJSONObject("rect"), dx, dy);
        JSONArray cutouts = params.getJSONArray("holes");
        if (cutouts.length() > 32) throw new JSONException("Too many cutouts");
        holes.clear();
        for (int i = 0; i < cutouts.length(); i++) holes.add(bounds(cutouts.getJSONObject(i), dx, dy));
        fit(width, height);
        bringToFront();
        invalidate();
    }

    void fit(int w, int h) {
        width = w; height = h;
        if (box == null || width <= 0 || height <= 0) return;
        double scale = Math.min((double)box.width() / width, (double)box.height() / height);
        LayoutParams layout = (LayoutParams)view.getLayoutParams();
        layout.width = Math.max(1, (int)Math.round(width * scale));
        layout.height = Math.max(1, (int)Math.round(height * scale));
        layout.leftMargin = box.left + (box.width() - layout.width) / 2;
        layout.topMargin = box.top + (box.height() - layout.height) / 2;
        view.setLayoutParams(layout);
    }

    @Override protected void dispatchDraw(Canvas canvas) {
        int save = canvas.save();
        for (Rect hole : holes) canvas.clipOutRect(hole);
        super.dispatchDraw(canvas);
        canvas.restoreToCount(save);
    }
    void remove() {
        if (getParent() instanceof FrameLayout parent) parent.removeView(this);
    }
    @Override public void onSurfaceTextureAvailable(SurfaceTexture target, int w, int h) {
        renderer.attach(target);
    }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture target, int w, int h) {}
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture target) {
        renderer.detach(target);
        return false;
    }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture target) {
        renderer.rendered.incrementAndGet();
    }

    /** Never queue decoder-owned OES textures. A queued frame uses an independent
     * RGB texture on the same GL thread as presentation. Only the newest input
     * can be pending while SurfaceFlinger or a device driver blocks a swap. */
    static final class Renderer implements VideoSink {
        private static final class Slot {
            final GlTextureFrameBuffer texture = new GlTextureFrameBuffer(GLES20.GL_RGBA);
            long due;
        }
        interface Listener {
            void video(int width, int height);
            void failed();
        }
        private final Listener listener;
        private final HandlerThread thread = new HandlerThread("SfuPresentation");
        private final Handler gl;
        private final EglBase.Context shared;
        private final float[] identity = new float[16];
        private final AtomicReference<VideoFrame> pending = new AtomicReference<>();
        private final ArrayDeque<Slot> ready = new ArrayDeque<>(), free = new ArrayDeque<>();
        private SfuPlayout.Clock clock = new SfuPlayout.Clock();
        private EglBase egl;
        private GlRectDrawer drawer;
        private VideoFrameDrawer frames;
        private SurfaceTexture surface;
        private int sourceWidth, sourceHeight;
        private volatile boolean closed;
        volatile int delayMs;
        final AtomicLong rendered = new AtomicLong();
        private final Runnable display = this::present;
        private final Runnable consume = this::draw;

        Renderer(EglBase.Context shared, Listener listener) {
            this.shared = shared;
            this.listener = listener;
            Matrix.setIdentityM(identity, 0);
            thread.start();
            gl = new Handler(thread.getLooper());
        }

        void attach(SurfaceTexture target) {
            if (closed) return;
            gl.post(() -> {
                if (closed) return;
                try {
                    clearSurface();
                    egl = EglBase.create(shared, EglBase.CONFIG_PLAIN);
                    egl.createSurface(target);
                    egl.makeCurrent();
                    surface = target;
                    drawer = new GlRectDrawer();
                    frames = new VideoFrameDrawer();
                } catch (RuntimeException error) { listener.failed(); }
            });
        }

        void detach(SurfaceTexture target) {
            if (!gl.post(() -> {
                try { if (surface == target) clearSurface(); }
                finally { target.release(); }
            })) target.release();
        }

        @Override public void onFrame(VideoFrame input) {
            if (closed) return;
            input.retain();
            VideoFrame previous = pending.getAndSet(input);
            if (previous != null) previous.release();
            else if (closed || !gl.post(consume)) discardInput();
        }

        private void discardInput() {
            VideoFrame input = pending.getAndSet(null);
            if (input != null) input.release();
        }

        private void draw() {
            VideoFrame frame = pending.getAndSet(null);
            if (frame == null) return;
            try {
                if (closed) return;
                int w = frame.getRotatedWidth(), h = frame.getRotatedHeight();
                if (w != sourceWidth || h != sourceHeight) {
                    sourceWidth = w; sourceHeight = h;
                    listener.video(w, h);
                    flush();
                }
                if (surface == null) return;
                int sw = egl.surfaceWidth(), sh = egl.surfaceHeight();
                if (sw < 1 || sh < 1) return;
                int delay = delayMs;
                if (delay == 0) {
                    if (!ready.isEmpty()) flush();
                    frames.drawFrame(frame, drawer, null, 0, 0, sw, sh);
                    // Let the decoder reuse its SurfaceTexture even if Android
                    // blocks the swap on the next vsync.
                    GLES20.glFlush();
                    frame.release();
                    frame = null;
                    egl.swapBuffers();
                    return;
                }
                // Bound the ring to six 1080p RGBA textures, even for an
                // ultrawide sender. Smaller viewports do not need a full copy.
                double scale = Math.min(1, Math.min(Math.sqrt(2073600.0 / w / h),
                    Math.max((double)sw / w, (double)sh / h)));
                int textureWidth = Math.max(1, (int)Math.round(w * scale));
                int textureHeight = Math.max(1, (int)Math.round(h * scale));
                Slot slot = !free.isEmpty() ? free.removeFirst() : ready.size() == 6 ? ready.removeFirst() : new Slot();
                slot.texture.setSize(textureWidth, textureHeight);
                GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, slot.texture.getFrameBufferId());
                try { frames.drawFrame(frame, drawer, null, 0, 0, textureWidth, textureHeight); }
                finally { GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0); }
                slot.due = clock.schedule(frame.getTimestampNs(), SystemClock.uptimeMillis(), delay);
                ready.addLast(slot);
                if (ready.size() == 1) gl.postAtTime(display, slot.due);
            } catch (RuntimeException error) { listener.failed(); }
            finally { if (frame != null) frame.release(); }
        }

        private void present() {
            if (closed || surface == null || ready.isEmpty()) return;
            long now = SystemClock.uptimeMillis();
            Slot latest = null;
            while (!ready.isEmpty() && ready.peekFirst().due <= now) {
                latest = ready.removeFirst();
                free.addLast(latest);
            }
            if (latest != null) {
                try {
                    GlTextureFrameBuffer t = latest.texture;
                    drawer.drawRgb(t.getTextureId(), identity, t.getWidth(), t.getHeight(), 0, 0,
                        egl.surfaceWidth(), egl.surfaceHeight());
                    egl.swapBuffers();
                } catch (RuntimeException error) { listener.failed(); return; }
            }
            if (!ready.isEmpty()) gl.postAtTime(display, ready.peekFirst().due);
        }

        private void flush() {
            gl.removeCallbacks(display);
            free.addAll(ready);
            ready.clear();
            clock = new SfuPlayout.Clock();
        }

        private void clearSurface() {
            flush();
            surface = null;
            while (!free.isEmpty()) free.removeFirst().texture.release();
            if (frames != null) { frames.release(); frames = null; }
            if (drawer != null) { drawer.release(); drawer = null; }
            if (egl != null) { egl.release(); egl = null; }
        }

        void close() {
            closed = true;
            discardInput();
            ThreadUtils.invokeAtFrontUninterruptibly(gl, this::clearSurface);
            thread.quitSafely();
        }
    }
}
