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

    @Test public void lateWakeupsDoNotTurnEachTenMillisecondBlockIntoAFullSchedulerTick() {
        AtomicLong time = new AtomicLong(1_000_000_000L);
        PlaybackAudioSession.AudioClock clock = new PlaybackAudioSession.AudioClock(time::get,
            delay -> time.addAndGet(Math.max(16_000_000L, delay)));
        clock.awaitFrame();
        for (int i=0; i<1000; i++) clock.awaitFrame();
        assertTrue("Elapsed " + time.get(), time.get() <= 11_016_000_000L);
    }

    @Test public void shortCallbackStallsCatchUpGraduallyWithoutLosingTheSampleClock() {
        AtomicLong time = new AtomicLong(1_000_000_000L);
        PlaybackAudioSession.AudioClock clock = new PlaybackAudioSession.AudioClock(time::get, time::addAndGet);
        clock.awaitFrame();
        long prior = time.get(), previous = prior;
        for (int i=1; i<=1000; i++) {
            if (i % 50 == 10) time.addAndGet(45_000_000L);
            clock.awaitFrame();
            assertTrue(time.get() - prior >= 10_000_000L);
            prior = previous;
            previous = time.get();
        }
        assertEquals(11_000_000_000L, time.get());
    }

    @Test public void backloggedCaptureRecoversHeadroomAfterLongSuspensionWithoutBursting() {
        AtomicLong time = new AtomicLong(1_000_000_000L);
        PlaybackAudioSession.AudioClock clock = new PlaybackAudioSession.AudioClock(time::get, time::addAndGet);
        clock.awaitFrame();
        long resumed = time.addAndGet(500_000_000L);
        clock.awaitFrame();
        assertEquals(resumed, time.get());
        int pending = 23;
        for (int consumed = 1; consumed <= 60; consumed++) {
            long previous = time.get();
            clock.afterRead(pending);
            clock.awaitFrame();
            assertTrue(time.get() - previous >= 5_000_000L);
            pending = 23 - consumed + (int)((time.get() - resumed) / 10_000_000L);
        }
        assertTrue(pending >= 11 && pending <= 13);
    }

    @Test public void periodicLateBatchesDoNotCauseRecurringSilenceOrSkippedPcm() {
        BufferedPlaybackRecorder.Queue queue = new BufferedPlaybackRecorder.Queue();
        ByteBuffer output = ByteBuffer.allocate(BYTES);
        byte[] input = new byte[BYTES];
        int offered = 0, last = 0, gaps = 0, missing = 0;
        // 40 ms device batches with an extra 55 ms every 800 ms. The
        // accumulated blocks are delivered together after each stall.
        for (int ms = 0; ms < 60_000; ms += 10) {
            while ((offered / 4 + 1) * 40 + (offered % 80 == 40 ? 55 : 0) <= ms) {
                ByteBuffer.wrap(input).putInt(++offered);
                queue.offer(input);
            }
            output.clear(); queue.poll(output);
            int n = output.getInt(0);
            if (n == 0) {
                if (last != 0) gaps++;
                continue;
            }
            missing += n - last - 1;
            last = n;
        }
        assertTrue("Callback never started", last >= 5980);
        assertTrue("Silent blocks: " + gaps, gaps <= 3);
        assertEquals("Lost blocks", 0, missing);
    }

    @Test public void capturePacingKeepsBatchedPcmContinuousUnderCallbackJitter() {
        BufferedPlaybackRecorder.Queue queue = new BufferedPlaybackRecorder.Queue();
        ByteBuffer output = ByteBuffer.allocate(BYTES);
        byte[] input = new byte[BYTES];
        long start = 1_000_000_000L;
        AtomicLong time = new AtomicLong(start);
        PlaybackAudioSession.AudioClock clock = new PlaybackAudioSession.AudioClock(time::get, time::addAndGet);
        int offered = 0, last = 0, silence = 0;
        for (int i = 0; i < 6000; i++) {
            if (i % 180 == 100) time.addAndGet(95_000_000L);
            clock.awaitFrame();
            long ms = (time.get() - start) / 1_000_000L;
            while ((offered / 4 + 1) * 40 + (offered % 80 == 40 ? 55 : 0) <= ms) {
                ByteBuffer.wrap(input).putInt(++offered);
                queue.offer(input);
            }
            output.clear();
            queue.poll(output);
            clock.afterRead(queue.size());
            int n = output.getInt(0);
            if (n != 0) assertEquals(++last, n);
            else if (last > 0) silence++;
        }
        assertTrue(last > 5980);
        assertTrue("Silence introduced during playback: " + silence, silence <= 3);
    }

    @Test public void aLongPauseAndReconnectDoNotReplayAudioFromThePreviousBurst() {
        BufferedPlaybackRecorder.Queue queue = new BufferedPlaybackRecorder.Queue();
        ByteBuffer out = ByteBuffer.allocateDirect(BYTES);
        byte[] input = new byte[BYTES];
        for (int n=1; n<=80; n++) { Arrays.fill(input,(byte)n); queue.offer(input); }
        out.clear();queue.poll(out);
        int first = out.get(0);
        assertTrue(first >= 73 && first <= 80);
        for (int n=first+1; n<=80; n++) {
            out.clear();queue.poll(out);
            assertEquals(n, out.get(BYTES-1));
        }
        for (int n=0; n<50; n++) { out.clear();queue.poll(out);assertEquals(0, out.get(0)); }
        Arrays.fill(input,(byte)99);queue.offer(input);
        out.clear();queue.poll(out);assertEquals(0, out.get(0));
    }

    @Test public void prebufferAbsorbsBatchedReadsAndNeverReplaysStaleAudio() {
        BufferedPlaybackRecorder.Queue queue = new BufferedPlaybackRecorder.Queue();
        ByteBuffer out = ByteBuffer.allocateDirect(BYTES);
        byte[] input = new byte[BYTES];
        for (int n=1; n<=8; n++) {
            Arrays.fill(input,(byte)n);queue.offer(input);
            out.clear();queue.poll(out);
            assertEquals(n<8?0:1,out.get(0));
        }
        for (int n=2;n<=9;n++) {
            out.clear();queue.poll(out);assertEquals(n==9?0:n,out.get(BYTES-1));
        }
        for (int n=10;n<40;n++) { Arrays.fill(input,(byte)n); queue.offer(input); }
        for (int n=16;n<40;n++) {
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
                if (++reads > 16) {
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
            for(int i=1;i<=8;i++){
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
