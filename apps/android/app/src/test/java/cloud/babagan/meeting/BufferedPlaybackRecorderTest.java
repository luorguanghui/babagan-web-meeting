package cloud.babagan.meeting;

import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.Test;
import static org.junit.Assert.*;

public class BufferedPlaybackRecorderTest {
    private static final int BYTES = PlaybackAudioSession.FRAME_BYTES;

    @Test public void timingDoesNotAccumulateSchedulerOversleepOrBurstAfterSuspension() {
        AtomicLong time = new AtomicLong(1_000_000_000L);
        PlaybackAudioSession.AudioClock clock = new PlaybackAudioSession.AudioClock(time::get,
            delay -> time.addAndGet(delay + 800_000L));
        clock.awaitFrame();
        for (int i=0; i<1000; i++) { time.addAndGet(400_000L); clock.awaitFrame(); }
        assertEquals(11_000_800_000L, time.get());
        long wake = time.addAndGet(400_000_000L);
        clock.awaitFrame();
        assertEquals(wake, time.get());
        clock.awaitFrame();
        assertEquals(wake + 10_800_000L, time.get());
    }

    @Test public void prebufferAbsorbsBatchedReadsAndNeverReplaysStaleAudio() {
        BufferedPlaybackRecorder.Queue queue = new BufferedPlaybackRecorder.Queue();
        ByteBuffer out = ByteBuffer.allocateDirect(BYTES);
        byte[] input = new byte[BYTES];
        for (int n=1; n<=3; n++) {
            Arrays.fill(input,(byte)n);queue.offer(input);
            out.clear();queue.poll(out);
            assertEquals(n<3?0:1,out.get(0));
        }
        for (int n=2;n<=4;n++) {
            out.clear();queue.poll(out);assertEquals(n==4?0:n,out.get(BYTES-1));
        }
        for (int n=10;n<30;n++) { Arrays.fill(input,(byte)n); queue.offer(input); }
        for (int n=22;n<30;n++) {
            out.clear();queue.poll(out);
            assertEquals(n,out.get(0));assertEquals(n,out.get(BYTES-1));
        }
    }

    @Test public void stalledDeviceCannotBlockCallbackOrReleaseBeforeItsLastRead() throws Exception {
        CountDownLatch blocked = new CountDownLatch(1), unblock = new CountDownLatch(1);
        CountDownLatch released = new CountDownLatch(1);
        PlaybackAudioSession.Recorder raw = new PlaybackAudioSession.Recorder() {
            int reads;
            public void start() {}
            public int read(ByteBuffer dest, int size) {
                if (++reads > 6) {
                    blocked.countDown();
                    try { unblock.await(3,TimeUnit.SECONDS); } catch (InterruptedException e) { return -1; }
                    return -1;
                }
                for (int i=0;i<960;i++) dest.put(i,(byte)reads);
                return 960;
            }
            public void stop() {}
            public void release() { released.countDown(); }
        };
        BufferedPlaybackRecorder reader = new BufferedPlaybackRecorder(raw);
        reader.start();
        try {
            assertTrue(blocked.await(2,TimeUnit.SECONDS));
            ByteBuffer dest = ByteBuffer.allocateDirect(BYTES);
            for(int i=1;i<=3;i++){
                dest.clear();
                assertEquals(BYTES,reader.read(dest,BYTES));
                assertEquals(i*2-1,dest.get(0));
                assertEquals(i*2,dest.get(BYTES-1));
            }
            dest.clear();
            reader.read(dest,BYTES);
            assertEquals(0,dest.get(0));
            reader.stop(); reader.release();
            assertEquals(1,released.getCount());
        } finally { unblock.countDown(); }
        assertTrue(released.await(2,TimeUnit.SECONDS));
    }

    @Test public void asynchronousFailureSilencesOneTrackAndReportsOnce() throws Exception {
        CountDownLatch released = new CountDownLatch(1);
        java.util.concurrent.atomic.AtomicInteger errors = new java.util.concurrent.atomic.AtomicInteger();
        PlaybackAudioSession session = new PlaybackAudioSession(true, 34, true, () ->
            new BufferedPlaybackRecorder(new PlaybackAudioSession.Recorder() {
                public void start() {}
                public int read(ByteBuffer dest, int size) { return -6; }
                public void stop() {}
                public void release() { released.countDown(); }
            }), errors::incrementAndGet, () -> {});
        ByteBuffer dest=ByteBuffer.allocateDirect(BYTES);
        for(int i=0;i<100 && session.isActive();i++){
            session.onBuffer(dest,2,2,48000,0,0);
            Thread.sleep(2);
        }
        session.onBuffer(dest,2,2,48000,0,0);
        assertTrue(released.await(2,TimeUnit.SECONDS));
        assertFalse(session.isActive());
        assertEquals(0,dest.get(0)); assertEquals(1,errors.get());
    }
}
