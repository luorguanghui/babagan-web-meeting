package cloud.babagan.meeting;

/** Reserve headroom for libwebrtc RTX only while repair traffic is sustained.
 * Congestion control can always send less. Each viewer has its own counters. */
final class ScreenRepairBudget {
    private long lastMs, bytes, retries, requests;
    private String stream;
    private int pressure, clean, reserve;
    private final int fps;
    private int cap;

    ScreenRepairBudget(int cap, int fps) { setCap(cap); this.fps = fps; }

    void setCap(int value) {
        if (value < 1 || value > 40_000_000) throw new IllegalArgumentException("Invalid video budget");
        cap = value;
    }

    int bitrate() { return (int) Math.max(1, (long) cap * (100 - reserve) / 100); }
    int frameRate() { return reserve >= 20 ? Math.min(30, fps) : fps; }

    boolean observe(String key, long now, long total, long rtx, long nack) {
        long elapsed = now - lastMs, sent = total - bytes, repaired = rtx - retries, feedback = nack - requests;
        boolean same = key != null && key.equals(stream);
        if (same && elapsed >= 0 && elapsed < 500) return false;
        stream = key;
        lastMs = now;
        bytes = total;
        retries = rtx;
        requests = nack;
        int before = reserve;
        if (!same || elapsed <= 0 || elapsed > 3500 || sent < 0 || repaired < 0 || feedback < 0
                || rtx < 0 || nack < 0 || repaired > sent) {
            pressure = clean = reserve = 0;
        } else if (sent < 8192) {
            // A static screen provides no new evidence about available capacity.
            pressure = clean = 0;
        } else if (repaired >= sent * .08 || (feedback * 1000 >= 5 * elapsed && repaired >= sent * .03)) {
            clean = 0;
            if (++pressure >= 2) {
                reserve = Math.min(25, reserve + 10);
                pressure = 0;
            }
        } else {
            pressure = 0;
            if (repaired > sent * .02 || feedback * 1000 >= 3 * elapsed) clean = 0;
            else if (++clean >= 4) {
                reserve = Math.max(0, reserve - 5);
                clean = 0;
            }
        }
        return before != reserve;
    }
}
