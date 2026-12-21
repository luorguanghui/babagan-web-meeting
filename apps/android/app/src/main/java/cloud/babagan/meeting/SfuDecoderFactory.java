package cloud.babagan.meeting;

import org.webrtc.*;

/** Receive only. Screen capture and peer-to-peer video keep their own factories. */
final class SfuDecoderFactory extends DefaultVideoDecoderFactory {
    // A null shared context selects MediaCodec's byte-buffer output. Each decoded
    // picture owns its I420 data, so the WebRTC playout queue can retain a frame
    // without pinning the decoder's single SurfaceTexture and dropping successors.
    private final VideoDecoderFactory buffered = new HardwareVideoDecoderFactory(null);

    SfuDecoderFactory(EglBase.Context shared) {
        super(shared);
    }

    @Override public VideoDecoder createDecoder(VideoCodecInfo info) {
        VideoDecoder hardware = buffered.createDecoder(info);
        // Keep the SDK's Surface and software paths for devices that cannot
        // configure byte-buffer output for this format.
        VideoDecoder fallback = super.createDecoder(info);
        if (hardware == null) return fallback;
        VideoDecoder primary = new BufferedDecoder(hardware);
        return fallback == null ? primary : new VideoDecoderFallback(fallback, primary);
    }

    static final class BufferedDecoder implements VideoDecoder {
        private final VideoDecoder codec;

        BufferedDecoder(VideoDecoder codec) { this.codec = codec; }

        @Override public VideoCodecStatus initDecode(Settings settings, Callback target) {
            // The Java decoder times output by polling a FIFO of input times.
            // A skipped output offsets later samples. A null duration asks
            // libwebrtc to measure from the matching frame's decode start.
            return codec.initDecode(settings, (frame, elapsed, qp) -> target.onDecodedFrame(frame, null, qp));
        }

        @Override public VideoCodecStatus decode(EncodedImage frame, DecodeInfo info) {
            return codec.decode(frame, info);
        }

        @Override public String getImplementationName() { return codec.getImplementationName(); }
        @Override public VideoCodecStatus release() { return codec.release(); }
    }
}
