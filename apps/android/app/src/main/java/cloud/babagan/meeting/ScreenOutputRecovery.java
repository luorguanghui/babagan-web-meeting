package cloud.babagan.meeting;

/** Per native viewer. Input is counted before WebRTC adaptation. No WebView
 * timer or delivered-packet minimum is required to recover a stopped encoder. */
final class ScreenOutputRecovery {
    enum Action { NONE, PROBE, REPLACE_VIDEO, FALLBACK }
    private long lastMs = -1, inputs, sent, encoded, packets;
    private long weakMs, zeroMs, healthyMs, lastAction = -1;
    private int stage;
    private boolean recovering;
    private boolean alternateCodec;

    void enableCodecFallback() { alternateCodec = true; }

    boolean recovering() { return recovering; }

    Action observe(long now, long input, long framesSent, long framesEncoded, long packetsSent,
                   boolean connected, double rtt, double audioLoss) {
        long dt = now - lastMs, incoming = input - inputs;
        long delivered = framesSent - sent, processed = framesEncoded - encoded;
        boolean comparable = lastMs >= 0 && dt > 0 && dt <= 2500 && incoming >= 0
            && framesSent >= 0 && sent >= 0 && delivered >= 0
            && (framesEncoded < 0 || encoded < 0 || processed >= 0);
        boolean transportProgress = packetsSent >= 0 && packets >= 0 && packetsSent > packets;
        lastMs = now;
        inputs = input;
        sent = framesSent;
        encoded = framesEncoded;
        packets = packetsSent;
        if (!comparable || !connected || incoming * 1000 < 8 * dt) {
            weakMs = zeroMs = healthyMs = 0;
            return Action.NONE;
        }

        // A live but poorly delivered stream is first handled by congestion
        // control. Avoid turning a deep queue or a silent screen into an IDR burst.
        boolean frozen = delivered == 0 && (framesEncoded < 0 || processed == 0);
        boolean starved = delivered * 1000 < 5 * dt && incoming >= 4 * delivered;
        if (!frozen && !starved) {
            weakMs = zeroMs = 0;
            if (delivered * 1000 >= 6 * dt) healthyMs += dt;
            else healthyMs = 0;
            if (healthyMs >= 3000) {
                recovering = false;
                stage = 0;
            }
            return Action.NONE;
        }
        healthyMs = 0;
        if (!Double.isFinite(rtt) || rtt < 0 || rtt >= .25 || audioLoss >= .04 || (!frozen && !transportProgress)) {
            weakMs = zeroMs = 0;
            return Action.NONE;
        }
        weakMs += dt;
        zeroMs = frozen ? zeroMs + dt : 0;
        if ((zeroMs < 1000 && weakMs < 2500) || (lastAction >= 0 && now - lastAction < 1000)) return Action.NONE;
        // After replacing the source, require a new continuous outage. A slow
        // stream may only retry another codec when that alternative exists.
        if (stage >= 2 && zeroMs < 2000 && !(alternateCodec && weakMs >= 5000)) return Action.NONE;
        weakMs = zeroMs = 0;
        lastAction = now;
        recovering = true;
        if (stage++ == 0) return Action.PROBE;
        return stage == 2 ? Action.REPLACE_VIDEO : Action.FALLBACK;
    }
}
