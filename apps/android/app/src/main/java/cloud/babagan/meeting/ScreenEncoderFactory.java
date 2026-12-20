package cloud.babagan.meeting;

import org.webrtc.*;
import java.util.concurrent.atomic.AtomicLong;

/** A short-lived keyframe hint for Android's Java MediaCodec encoders. The
 * normal WebRTC encoder selection and native fallback wrappers are preserved. */
final class ScreenEncoderFactory extends DefaultVideoEncoderFactory {
    private final AtomicLong refresh = new AtomicLong();

    ScreenEncoderFactory(EglBase.Context context) { super(context, true, true); }

    void requestRefresh() { refresh.set(System.nanoTime()); }

    @Override public VideoEncoder createEncoder(VideoCodecInfo info) {
        VideoEncoder encoder = super.createEncoder(info);
        if (encoder == null || encoder instanceof WrappedNativeVideoEncoder || !encoder.isHardwareEncoder()
                || !("H264".equalsIgnoreCase(info.name) || "H265".equalsIgnoreCase(info.name))) return encoder;
        return new RefreshEncoder(encoder, refresh);
    }

    static final class RefreshEncoder implements VideoEncoder {
        private final VideoEncoder delegate;
        private final AtomicLong refresh;
        private long consumed, lastKey;
        RefreshEncoder(VideoEncoder delegate, AtomicLong refresh) {
            this.delegate = delegate;
            this.refresh = refresh;
            consumed = refresh.get();
        }

        @Override public VideoCodecStatus encode(VideoFrame frame, EncodeInfo info) {
            long request = refresh.get(), now = System.nanoTime();
            boolean key = false;
            for (EncodedImage.FrameType type : info.frameTypes) key |= type == EncodedImage.FrameType.VideoFrameKey;
            if (request != consumed) {
                consumed = request;
                if (!key && now - request < 1_000_000_000L && (lastKey == 0 || now - lastKey >= 1_000_000_000L)) {
                    info = new EncodeInfo(new EncodedImage.FrameType[]{EncodedImage.FrameType.VideoFrameKey});
                    key = true;
                }
            }
            if (key) lastKey = now;
            return delegate.encode(frame, info);
        }

        @Override public VideoCodecStatus initEncode(Settings settings, Callback callback) {
            return delegate.initEncode(settings, callback);
        }
        @Override public VideoCodecStatus release() { return delegate.release(); }
        @Override public VideoCodecStatus setRateAllocation(BitrateAllocation bitrate, int fps) {
            return delegate.setRateAllocation(bitrate, fps);
        }
        @Override public VideoCodecStatus setRates(RateControlParameters parameters) { return delegate.setRates(parameters); }
        @Override public boolean isHardwareEncoder() { return delegate.isHardwareEncoder(); }
        @Override public ScalingSettings getScalingSettings() { return delegate.getScalingSettings(); }
        @Override public ResolutionBitrateLimits[] getResolutionBitrateLimits() { return delegate.getResolutionBitrateLimits(); }
        @Override public String getImplementationName() { return delegate.getImplementationName(); }
        @Override public EncoderInfo getEncoderInfo() { return delegate.getEncoderInfo(); }
    }
}
