package cloud.babagan.meeting;

/** Per-viewer transport guard for burst loss. This is a ceiling, not a minimum
 * rate: libwebrtc can go lower immediately. Never infer spare capacity from idle frames. */
final class ScreenLinkRate {
    private static final int INITIAL = 3_000_000;
    private int ceiling = INITIAL, clean;
    private long lastTime, packets, lost, nacks, lastRefresh = -1;
    private String stream;
    private boolean damaged, repair;

    int limit(int allocation) { return Math.min(allocation, ceiling); }

    // After input continues but no encoded frames are sent, relying on packet
    // counts for every upshift makes the emergency cap self-perpetuating.
    void probe(int allocation) {
        ceiling = Math.min(allocation, Math.max(900_000, Math.min(ceiling, 1_500_000)));
        damaged = false;
        clean = 0;
        repair = true;
    }

    int frameRate(int configured) {
        if (!repair) return configured;
        return Math.min(configured, ceiling < 1_000_000 ? 24 : 30);
    }

    double scale() {
        if (!repair || ceiling >= 4_000_000) return 1.0;
        return ceiling < 1_500_000 ? 2.0 : 1.5;
    }

    /** True requests one recovery frame after rate changes. Do not send a
     * large IDR into a backed-up path. WebRTC still responds to regular PLIs. */
    boolean observe(String key, long now, long sent, long missing, long requests,
                    double rtt, double available, int allocation) {
        long dt = now - lastTime, count = sent - packets, gaps = missing - lost, feedback = requests - nacks;
        boolean same = key != null && key.equals(stream);
        if (same && dt >= 0 && dt < 350) return false;
        boolean reset = !same || dt <= 0 || dt > 3500 || sent < 0 || count < 0;
        if (missing < 0 || lost < 0 || gaps < 0) gaps = 0;
        if (requests < 0 || nacks < 0 || feedback < 0) feedback = 0;
        stream = key; lastTime = now; packets = sent; lost = missing; nacks = requests;
        if (reset) {
            clean = 0;
            if (!same) { ceiling = INITIAL; repair = damaged = false; lastRefresh = -1; }
            return false;
        }
        if (count < 8 && gaps < 3 && feedback < 3) {
            // A low-rate stream may produce fewer than eight packets per poll.
            // Require repeated positive progress and fresh, healthy feedback.
            if (repair && count > 0 && gaps == 0 && feedback == 0 && rtt > 0 && rtt < .2) {
                if (++clean >= 4) {
                    ceiling = Math.min(allocation, ceiling + Math.max(128_000, ceiling / 4));
                    clean = 0;
                    if (ceiling >= Math.min(4_000_000, allocation)) repair = false;
                }
            } else clean = 0;
            return false;
        }
        boolean heavy = gaps >= 5 && gaps >= count * .06 || feedback >= 10 && feedback >= count * .08;
        boolean loss = gaps >= 3 && gaps >= count * .012;
        boolean nackBurst = feedback >= 4 && feedback * 1000 >= 6 * dt && feedback >= count * .015;
        boolean queued = rtt >= .30;
        if (heavy || loss || nackBurst || queued) {
            clean = 0;
            damaged |= heavy || loss || nackBurst;
            int current = limit(allocation);
            double estimate = available > 0 ? Math.min(current, available) : current;
            double factor = heavy || queued ? .55 : .78;
            // An occasional NACK on an otherwise fast path should not keep
            // ratcheting the whole session down to the emergency ceiling.
            int minimum = heavy || queued ? 300_000 : 1_500_000;
            ceiling = Math.min(current, Math.max(minimum, (int)(estimate * factor)));
            repair = true;
        } else if (count >= 8 && gaps <= 1 && feedback <= 2 && rtt < .22) {
            if (++clean >= (repair ? 3 : 1)) {
                int step = Math.max(180_000, ceiling / (repair ? 4 : 3));
                ceiling = Math.min(allocation, ceiling + step);
                clean = 0;
                if (ceiling >= Math.min(4_000_000, allocation)) repair = false;
            }
        } else clean = 0;
        if (damaged && count >= 12 && !heavy && !queued && (lastRefresh < 0 || now - lastRefresh >= 2000)) {
            damaged = false;
            lastRefresh = now;
            return true;
        }
        return false;
    }
}
