package cloud.babagan.meeting;

/** One rebind per interruption after demonstrated motion. A static screen
 * and a hidden app window must not produce a repeated refresh loop. */
final class CaptureProgress {
    private long last = -1, lastRepair = -1;
    private int consecutive;
    private boolean visible = true;

    synchronized void visible(boolean value) {
        visible = value;
        consecutive = 0;
        last = -1;
    }

    synchronized void arrived(long now) {
        consecutive = last >= 0 && now > last && now - last <= 150 ? Math.min(8, consecutive + 1) : 1;
        last = now;
    }

    synchronized boolean shouldRebind(long now) {
        if (!visible || consecutive < 8 || now - last < 1200
                || (lastRepair >= 0 && now - lastRepair < 10000)) return false;
        consecutive = 0;
        lastRepair = now;
        return true;
    }
}
