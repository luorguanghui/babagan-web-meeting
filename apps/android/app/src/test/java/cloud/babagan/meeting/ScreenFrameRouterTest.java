package cloud.babagan.meeting;

import org.junit.Test;
import org.webrtc.CapturerObserver;
import org.webrtc.VideoFrame;
import static org.junit.Assert.*;

public class ScreenFrameRouterTest {
    private static final class Receiver implements CapturerObserver {
        int starts, stops, delivered;
        public void onCapturerStarted(boolean ok) { if (ok) starts++; }
        public void onCapturerStopped() { stops++; }
        public void onFrameCaptured(VideoFrame frame) {
            assertEquals("frame outside projection lifetime", starts, stops + 1);
            delivered++;
        }
    }

    @Test public void independentConsumersSeeEveryFrameEvenWhenPreviewIsReduced() {
        Receiver local = new Receiver(), one = new Receiver(), two = new Receiver();
        ScreenFrameRouter router = new ScreenFrameRouter(local);
        router.onCapturerStarted(true);
        router.attach(one);
        router.previewOnly(true);
        for (int n=0; n<60; n++) {
            if (n==10) router.attach(two);
            if (n==15) router.visible(false);
            if (n==30) router.detach(two);
            router.onFrameCaptured(null);
        }
        assertEquals(15,local.delivered);
        assertEquals(60,one.delivered);
        assertEquals(20,two.delivered);
        router.visible(true);
        router.onFrameCaptured(null);
        assertEquals(16,local.delivered);
        assertEquals(61,one.delivered);
        router.onCapturerStopped();
        router.detach(one);
        assertEquals(1,one.stops);
        assertEquals(1,two.stops);
    }

    @Test public void backgroundBrowserAndSfuDemandAlwaysReceiveFrames() {
        Receiver local = new Receiver(), viewer = new Receiver();
        ScreenFrameRouter router = new ScreenFrameRouter(local);
        router.visible(false);
        router.onCapturerStarted(true);
        router.onFrameCaptured(null);
        router.attach(viewer);
        router.onFrameCaptured(null);
        router.previewOnly(true);
        router.onFrameCaptured(null);
        router.previewOnly(false);
        router.onFrameCaptured(null);
        assertEquals(3,local.delivered);
        assertEquals(3,viewer.delivered);
        router.previewOnly(true);
        router.detach(viewer);
        router.onFrameCaptured(null);
        assertEquals(4,local.delivered);
        assertEquals(3,viewer.delivered);
    }

    @Test public void gpuPreviewAndFallbackDoNotChangeRemoteDelivery() {
        Receiver local = new Receiver(), viewer = new Receiver();
        ScreenFrameRouter router = new ScreenFrameRouter(local);
        router.useTexturePreview();
        router.onCapturerStarted(true);
        assertFalse(router.needsVideoTrack());
        router.attach(viewer);
        assertTrue(router.needsVideoTrack());
        for (int frame = 0; frame < 180; frame++) {
            if (frame == 40) router.visible(false);
            if (frame == 60) router.previewOnly(false);
            if (frame == 120) router.previewOnly(true);
            if (frame == 140) router.visible(true);
            router.onFrameCaptured(null);
        }
        assertEquals(180, viewer.delivered);
        assertEquals(60, local.delivered);
        router.detach(viewer);
        assertFalse(router.needsVideoTrack());
        router.previewOnly(false);
        assertTrue(router.needsVideoTrack());
    }

    @Test public void thumbnailRespectsRotationAndDoesNotUpscaleSmallSurfaces() {
        assertEquals(480, ScreenThumbnail.dimension(1920, 1920));
        assertEquals(270, ScreenThumbnail.dimension(1080, 1920));
        assertEquals(339, ScreenThumbnail.dimension(1080, 1528));
        assertEquals(180, ScreenThumbnail.dimension(180, 320));
    }

    @Test public void failedStartAndDuplicateDetachCannotFeedStoppedSource() {
        Receiver local = new Receiver(), viewer = new Receiver();
        ScreenFrameRouter router = new ScreenFrameRouter(local);
        router.attach(viewer);
        router.onCapturerStarted(false);
        router.onFrameCaptured(null);
        router.onCapturerStarted(true);
        router.attach(viewer);
        router.onFrameCaptured(null);
        router.detach(viewer);
        router.detach(viewer);
        router.onFrameCaptured(null);
        router.onCapturerStopped();
        router.onCapturerStopped();
        router.onFrameCaptured(null);
        assertEquals(1,viewer.delivered);
        assertEquals(1,viewer.stops);
        assertEquals(2,local.delivered);
        assertEquals(1,local.stops);
    }
}
