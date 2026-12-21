package cloud.babagan.meeting;

import java.nio.ByteBuffer;
import org.junit.Test;
import org.webrtc.*;
import static org.junit.Assert.*;

public final class SfuDecoderFactoryTest {
    private static final class Codec implements VideoDecoder {
        Callback output;
        boolean released;
        @Override public VideoCodecStatus initDecode(Settings settings, Callback callback) {
            output = callback;
            return VideoCodecStatus.OK;
        }
        @Override public VideoCodecStatus decode(EncodedImage image, DecodeInfo info) {
            return VideoCodecStatus.NO_OUTPUT;
        }
        @Override public String getImplementationName() { return "test.hevc"; }
        @Override public VideoCodecStatus release() {
            released = true;
            return VideoCodecStatus.OK;
        }
    }

    @Test public void skippedOutputDoesNotShiftDecodeTimingForLaterPictures() {
        Codec codec = new Codec();
        VideoDecoder decoder = new SfuDecoderFactory.BufferedDecoder(codec);
        VideoFrame picture = new VideoFrame(JavaI420Buffer.wrap(2, 2,
            ByteBuffer.allocateDirect(4), 2, ByteBuffer.allocateDirect(1), 1,
            ByteBuffer.allocateDirect(1), 1, null), 90, 900_000_000L);
        try {
            int[] calls = {0};
            assertEquals("test.hevc", decoder.getImplementationName());
            assertEquals(VideoCodecStatus.OK, decoder.initDecode(new VideoDecoder.Settings(4, 2, 2),
                (frame, duration, qp) -> {
                    calls[0]++;
                    assertSame(picture, frame);
                    assertNull(duration);
                    assertEquals(Integer.valueOf(25), qp);
                }));
            assertEquals(VideoCodecStatus.NO_OUTPUT, decoder.decode(null, new VideoDecoder.DecodeInfo(false, 0)));
            codec.output.onDecodedFrame(picture, 183, 25);
            assertEquals(1, calls[0]);
        } finally {
            picture.release();
            decoder.release();
        }
        assertTrue(codec.released);
    }
}
