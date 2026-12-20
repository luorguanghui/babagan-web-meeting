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
    private final CapturerObserver output;
    private final int[] previousFbo = new int[1], previousViewport = new int[4];
    private final Matrix identity = new Matrix();
    private GlRectDrawer drawer;
    private YuvConverter converter;
    private boolean gpuFailed;
    final CaptureProgress progress = new CaptureProgress();

    ScreenTexturePool(Handler gl, CapturerObserver output) {
        this.gl = gl;
        this.output = output;
    }

    @Override public void onCapturerStarted(boolean success) { output.onCapturerStarted(success); }
    @Override public void onCapturerStopped() { output.onCapturerStopped(); }

    @Override public void onFrameCaptured(VideoFrame frame) {
        progress.arrived(SystemClock.elapsedRealtime());
        if (!(frame.getBuffer() instanceof VideoFrame.TextureBuffer texture)) {
            output.onFrameCaptured(frame);
            return;
        }
        VideoFrame.Buffer buffer = null;
        if (!gpuFailed) {
            try { buffer = copy(texture); }
            catch (RuntimeException unsupported) {
                gpuFailed = true;
                android.util.Log.w("Babagan", "Screen texture copy unavailable, using I420");
            }
        }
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
        if (drawer == null) drawer = new GlRectDrawer();
        if (converter == null) converter = new YuvConverter();
        for (int i = 0; i < slots.length; i++) {
            if (slots[i] == null) slots[i] = new Slot();
            Slot slot = slots[i];
            if (!slot.busy.compareAndSet(false, true)) continue;
            int w = input.getWidth(), h = input.getHeight();
            boolean handedOff = false;
            GLES20.glGetIntegerv(GLES20.GL_FRAMEBUFFER_BINDING, previousFbo, 0);
            GLES20.glGetIntegerv(GLES20.GL_VIEWPORT, previousViewport, 0);
            try {
                slot.target.setSize(w, h);
                GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, slot.target.getFrameBufferId());
                // Apply the SurfaceTexture transform exactly once. The copied
                // RGB texture keeps an identity transform and the frame rotation.
                VideoFrameDrawer.drawTexture(drawer, input, identity, w, h, 0, 0, w, h);
                // An encoder can access this texture from a different shared context.
                GLES20.glFinish();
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
        return null;
    }

    /** Called after capture is stopped and peers, tracks and sources are disposed. */
    void dispose() {
        ThreadUtils.invokeAtFrontUninterruptibly(gl, () -> {
            for (Slot slot : slots) if (slot != null) slot.target.release();
            if (drawer != null) drawer.release();
            if (converter != null) converter.release();
        });
    }
}
