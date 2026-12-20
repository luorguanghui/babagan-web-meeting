package cloud.babagan.meeting;

import android.os.Process;
import java.nio.ByteBuffer;

/** Drain the playback device on its own clock. The SDK thread only dequeues
 * completed 10 ms blocks, even if an OEM AudioRecord batches several reads. */
final class BufferedPlaybackRecorder implements PlaybackAudioSession.Recorder {
    private static final int BYTES = PlaybackAudioSession.FRAME_BYTES;
    private final PlaybackAudioSession.Recorder device;
    private final Queue queue = new Queue();
    private volatile boolean stopping;
    private boolean running, releaseRequested, released;
    private volatile boolean failed;

    BufferedPlaybackRecorder(PlaybackAudioSession.Recorder device) {
        this.device = device;
    }

    @Override public synchronized void start() {
        device.start();
        Thread reader = new Thread(this::capture, "BabaganPlayback");
        reader.start();
        running = true;
    }

    private void capture() {
        try {
            try { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO); }
            catch (RuntimeException ignored) { /* Keep recording at the system priority. */ }
            ByteBuffer input = ByteBuffer.allocateDirect(BYTES);
            byte[] frame = new byte[BYTES];
            while (!stopping) {
                int offset = 0;
                while (offset < BYTES && !stopping) {
                    input.clear();
                    int count = device.read(input, BYTES - offset);
                    if (count <= 0 || count > BYTES - offset || (count & 3) != 0) {
                        failed = !stopping;
                        return;
                    }
                    // Android reads direct buffers from their start, independent of position.
                    input.rewind();
                    input.get(frame, offset, count);
                    offset += count;
                }
                if (!stopping) queue.offer(frame);
            }
        } catch (RuntimeException error) {
            failed = !stopping;
        } finally {
            synchronized (this) {
                running = false;
                releaseIfIdle();
            }
        }
    }

    @Override public int read(ByteBuffer output, int size) {
        if (failed || stopping || size != BYTES) return -1;
        queue.poll(output);
        return BYTES;
    }

    @Override public int bufferedFrames() { return queue.size(); }

    @Override public void stop() {
        stopping = true;
        device.stop();
    }

    @Override public synchronized void release() {
        releaseRequested = true;
        releaseIfIdle();
    }

    private void releaseIfIdle() {
        if (running || released || !releaseRequested) return;
        released = true;
        device.release();
    }

    static final class Queue {
        // A device can deliver four 10 ms blocks together. Leave another
        // four batches of space for a late read or a delayed SDK callback.
        static final int PREBUFFER = 8;
        static final int CAPACITY = 24;
        private final byte[][] blocks = new byte[CAPACITY][BYTES];
        private final byte[] silence = new byte[BYTES];
        private int first, count, emptyReads;
        private boolean primed;

        synchronized int size() { return count; }

        synchronized void offer(byte[] data) {
            if (count == blocks.length) {
                // A stalled consumer must not leave the meeting behind live audio.
                first = (first + 1) % blocks.length;
                count--;
            }
            System.arraycopy(data, 0, blocks[(first + count) % blocks.length], 0, BYTES);
            count++;
        }

        synchronized void poll(ByteBuffer output) {
            if (!primed && count >= PREBUFFER) {
                // Capture starts before negotiation. Do not play back the
                // time spent connecting, even when the queue is full.
                first = (first + count - PREBUFFER) % blocks.length;
                count = PREBUFFER;
                primed = true;
            }
            if (!primed || count == 0) {
                // A short underrun is already an increase in buffering.
                // Re-priming for every late batch would insert a longer gap.
                if (primed && ++emptyReads >= PREBUFFER) primed = false;
                output.put(silence);
                return;
            }
            emptyReads = 0;
            output.put(blocks[first]);
            first = (first + 1) % blocks.length;
            count--;
        }
    }
}
