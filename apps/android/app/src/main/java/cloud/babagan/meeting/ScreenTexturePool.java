package cloud.babagan.meeting;

import android.graphics.Matrix;
import android.opengl.GLES20;
import android.os.Handler;
import android.os.SystemClock;
import org.webrtc.*;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * SurfaceTextureHelper lends just one OES texture. Passing it directly to a
 * WebRTC sink lets an encoder retaining its last frame stall the producer.
 * Blit on the existing capture GL context, returning the original immediately.
 */
final class ScreenTexturePool implements CapturerObserver {
    private static final class Slot {
        final GlTextureFrameBuffer target = new GlTextureFrameBuffer(GLES20.GL_RGBA);
        final AtomicBoolean busy = new AtomicBoolean();
    }
    private final Slot[] slots = new Slot[3];
    private final Handler gl;
    private final ScreenFrameRouter output;
    private final ScreenThumbnail thumbnail;
    private Slot thumbnailSlot;
    private final int[] previousFbo = new int[1], previousViewport = new int[4];
    private final Matrix identity = new Matrix();
    private GlRectDrawer drawer;
    private YuvConverter converter;
    private boolean gpuFailed;
    final CaptureProgress progress = new CaptureProgress();

    ScreenTexturePool(Handler gl, ScreenFrameRouter output, ScreenThumbnail thumbnail) {
        this.gl = gl;
        this.output = output;
        this.thumbnail = thumbnail;
    }

    @Override public void onCapturerStarted(boolean success) { output.onCapturerStarted(success); }
    @Override public void onCapturerStopped() { output.onCapturerStopped(); }

    @Override public void onFrameCaptured(VideoFrame frame) {
        progress.arrived(SystemClock.elapsedRealtime());
        if (!(frame.getBuffer() instanceof VideoFrame.TextureBuffer texture)) {
            output.onFrameCaptured(frame);
            return;
        }
        // The preview has its own small texture. A blocked UI can only
        // drop a thumbnail, never pin an encoder slot or the original OES.
        VideoFrame.TextureBuffer small = null;
        if (thumbnail != null && thumbnail.due(SystemClock.elapsedRealtimeNanos())) {
            try {
                if (thumbnailSlot == null) thumbnailSlot = new Slot();
                int longest = Math.max(texture.getWidth(), texture.getHeight());
                small = blit(texture, thumbnailSlot, ScreenThumbnail.dimension(texture.getWidth(), longest),
                    ScreenThumbnail.dimension(texture.getHeight(), longest));
            } catch (RuntimeException skipped) {
                android.util.Log.w("Babagan", "Skipped screen thumbnail");
            }
        }
        boolean full = output.needsVideoTrack();
        VideoFrame.Buffer buffer = null;
        if (full && !gpuFailed) {
            try { buffer = copy(texture); }
            catch (RuntimeException unsupported) {
                gpuFailed = true;
                android.util.Log.w("Babagan", "Screen texture copy unavailable, using I420");
            }
        }
        // One fence for both shared contexts, even on a preview-only frame.
        if (small != null || buffer != null) GLES20.glFinish();
        if (small != null) {
            VideoFrame preview = new VideoFrame(small, frame.getRotation(), frame.getTimestampNs());
            try { thumbnail.draw(preview); }
            catch (RuntimeException unavailable) { android.util.Log.w("Babagan", "Preview surface unavailable"); }
            finally { preview.release(); }
        }
        if (!full) return;
        // Never overwrite a retained slot. CPU readback is a bounded escape
        // path for incompatible GL drivers or all three slots in use.
        if (buffer == null) {
            try { buffer = texture.toI420(); }
            catch (RuntimeException unavailable) { /* Use the SDK's original path below. */ }
        }
        if (buffer == null) { output.onFrameCaptured(frame); return; }
        VideoFrame independent = new VideoFrame(buffer, frame.getRotation(), frame.getTimestampNs());
        try { output.onFrameCaptured(independent); }
        finally { independent.release(); }
    }

    private VideoFrame.TextureBuffer copy(VideoFrame.TextureBuffer input) {
        for (int i = 0; i < slots.length; i++) {
            if (slots[i] == null) slots[i] = new Slot();
            VideoFrame.TextureBuffer copy = blit(input, slots[i], input.getWidth(), input.getHeight());
            if (copy != null) return copy;
        }
        return null;
    }

    private VideoFrame.TextureBuffer blit(VideoFrame.TextureBuffer input, Slot slot, int w, int h) {
        if (drawer == null) drawer = new GlRectDrawer();
        if (converter == null) converter = new YuvConverter();
        if (!slot.busy.compareAndSet(false, true)) return null;
        boolean handedOff = false;
        GLES20.glGetIntegerv(GLES20.GL_FRAMEBUFFER_BINDING, previousFbo, 0);
        GLES20.glGetIntegerv(GLES20.GL_VIEWPORT, previousViewport, 0);
        try {
            slot.target.setSize(w, h);
            GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, slot.target.getFrameBufferId());
            // Apply the SurfaceTexture transform exactly once. The copied
            // RGB texture keeps an identity transform and the frame rotation.
            VideoFrameDrawer.drawTexture(drawer, input, identity, w, h, 0, 0, w, h);
            GlUtil.checkNoGLES2Error("copy screen");
            VideoFrame.TextureBuffer result = new TextureBufferImpl(w, h, VideoFrame.TextureBuffer.Type.RGB,
                slot.target.getTextureId(), new Matrix(), gl, converter, () -> slot.busy.set(false));
            handedOff = true;
            return result;
        } finally {
            GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, previousFbo[0]);
            GLES20.glViewport(previousViewport[0], previousViewport[1], previousViewport[2], previousViewport[3]);
            if (!handedOff) slot.busy.set(false);
        }
    }

    /** Called after capture is stopped and peers, tracks and sources are disposed. */
    void dispose() {
        ThreadUtils.invokeAtFrontUninterruptibly(gl, () -> {
            for (Slot slot : slots) if (slot != null) slot.target.release();
            if (thumbnailSlot != null) thumbnailSlot.target.release();
            if (drawer != null) drawer.release();
            if (converter != null) converter.release();
        });
    }
}
