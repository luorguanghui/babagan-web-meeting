package cloud.babagan.meeting;

/** Playout policy for the receive-only Cloudflare WebRTC factory. */
final class SfuPlayout {
    // A repaired reference frame must arrive before decoding, not just before
    // the TextureView draw. Allow one ~210 ms round trip plus gap detection.
    // This SDK exposes the receive playout limits per factory, not per track.
    static final int MIN_PLAYOUT_MS = 260;
    static final String REPAIR_FIELD_TRIALS = "WebRTC-ForcePlayoutDelay/min_ms:" + MIN_PLAYOUT_MS + ",max_ms:1000/";

    private long lastAt = -1, received, lost, nacks, freezes, holdUntil;
    private double delayTotal;
    private long drainUntil;
    private long emitted;
    private String stream;
    private int target;
    private double jitter;
    private double rtt;
    private long decodeAt = -1, receivedFrames, decodedFrames, renderedFrames, directUntil;
    private int slowWindows;

    int targetMs() { return target; }
    double rttMs() { return rtt; }

    /** Avoid an extra GPU blit on a decoder- or compositor-bound device.
     * Require two bad windows to ignore normal burst delivery and startup. */
    int renderDelay(long now, long received, long decoded, long rendered, boolean visible) {
        if (!visible || decodeAt < 0 || now - decodeAt > 4000 || received < receivedFrames
                || decoded < decodedFrames || rendered < renderedFrames) {
            slowWindows = 0;
            directUntil = 0;
        } else {
            long input = received - receivedFrames;
            long output = decoded - decodedFrames;
            long shown = rendered - renderedFrames;
            boolean slow = (input >= 20 && output * 4 < input * 3)
                || (output >= 15 && shown * 5 < output * 4);
            slowWindows = slow ? slowWindows + 1 : 0;
            if (slowWindows >= 2) directUntil = now + 5000;
        }
        decodeAt = visible ? now : -1;
        receivedFrames = received;
        decodedFrames = decoded;
        renderedFrames = rendered;
        return !visible || now < directUntil || target < 12 ? 0 : target;
    }

    void sample(long now, String id, long packets, long missing, long requests, long frozen,
                double jitterMs, double roundTripMs, double bufferSeconds, long output, boolean paired) {
        int limit = paired ? 45 : 80;
        target = Math.min(target, limit);
        if (lastAt >= 0 && now - lastAt < 450 && id.equals(stream)) return;
        boolean reset = lastAt < 0 || now - lastAt > 4000 || !id.equals(stream) || packets < received
            || requests < nacks || frozen < freezes || output < emitted || bufferSeconds < delayTotal;
        if (reset) {
            target = 0;
            holdUntil = drainUntil = 0;
            jitter = rtt = 0;
        }
        if (Double.isFinite(roundTripMs) && roundTripMs > 0 && roundTripMs < 5000)
            rtt = rtt == 0 ? roundTripMs : 0.75 * rtt + 0.25 * roundTripMs;
        if (Double.isFinite(jitterMs) && jitterMs >= 0)
            jitter = Math.max(Math.min(jitterMs, 100), jitter * 0.7);
        if (!reset && packets > received) {
            long dropped = Math.max(0, missing - lost);
            long repair = requests - nacks;
            boolean pressure = frozen > freezes || dropped > 0 || (repair >= 2 && repair * 100 >= packets - received);
            double existing = output > emitted ? (bufferSeconds - delayTotal) * 1000 / (output - emitted) : 0;
            // Repaired packets may already have spent a round trip waiting
            // in WebRTC. Let that queue drain before adding presentation delay.
            // Missing frames produce no jitter-buffer delay samples at all.
            // Don't add a second queue while waiting for those retransmissions.
            if ((output - emitted >= 8 && existing >= 140) || (pressure && output == emitted)) drainUntil = now + 2250;
            double desired = Math.max(0, jitter * 2 - 6);
            if (pressure) {
                double fraction = (double) dropped / (packets - received + dropped);
                desired = Math.max(desired, 18 + rtt * .22 + Math.min(30, fraction * 1500)
                    + (frozen > freezes ? 18 : 0) - Math.min(35, existing * .20));
                holdUntil = now + 3000;
            }
            int next = Math.min(limit, (int) Math.ceil(desired / 5) * 5);
            if (now < drainUntil) target = 0;
            else if (next > target) target = next;
            else if (now >= holdUntil) target = Math.max(next, target - 5);
        }
        stream = id; lastAt = now; received = packets; lost = missing; nacks = requests;
        freezes = frozen; emitted = output; delayTotal = bufferSeconds;
    }

    /** Map media time to the local display clock without accumulating a backlog. */
    static final class Clock {
        private long previous, origin, due;
        private int applied;

        long schedule(long timestampNs, long now, int targetMs) {
            long media = timestampNs / 1_000_000L;
            long delta = media - previous;
            if (previous == 0 || delta <= 0 || delta > 250 || now - due > 250) {
                origin = now - media;
                applied = 0;
                due = now;
            } else {
                // Follow drift gradually. Coalesce bursts and never make a late
                // frame wait for another full delay on top of the existing one.
                long difference = now - media - origin;
                if (difference < 0) origin = now - media;
                else if (difference > 8) origin += Math.min(2, difference / 8);
                applied += Math.max(-1, Math.min(2, targetMs - applied));
                due = Math.min(now + targetMs, Math.max(now, origin + media + applied));
            }
            previous = media;
            return due;
        }
    }
}
