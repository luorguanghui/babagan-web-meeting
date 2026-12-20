package cloud.babagan.meeting;

/** Share the uplink with the independent LiveKit microphone. The RTC bandwidth
 * estimate alone does not account for voice sent by WebView on another socket. */
final class ScreenAudioBudget {
    private int ceiling = Integer.MAX_VALUE;
    private int healthy;
    private long previousLost = -1, previousSent = -1;
    private String stream;

    int limit(int videoCap) { return Math.min(ceiling, videoCap); }

    void observe(boolean audioActive, String id, int cap, long sent, long lost,
                 double rttSeconds, double availableBps, double audioLoss) {
        boolean continuous = id != null && id.equals(stream) && previousSent >= 0 && sent >= previousSent;
        long packets = continuous ? sent - previousSent : 0;
        long missing = continuous && previousLost >= 0 ? Math.max(0, lost - previousLost) : 0;
        previousLost = lost;
        previousSent = sent;
        stream = id;
        if (!continuous || !audioActive) {
            healthy = 0;
            ceiling = Integer.MAX_VALUE;
        }
        if (!audioActive) return;

        boolean burst = packets >= 20 && missing >= 3 && missing >= packets * .04;
        boolean severe = rttSeconds >= .5 || audioLoss >= .1 || (burst && missing >= packets * .12);
        if (severe || burst || rttSeconds >= .25 || audioLoss >= .04) {
            healthy = 0;
            // Leave room for both audio streams, RTP headers and short retransmissions.
            double estimate = availableBps > 0 ? Math.min(cap,availableBps) : cap;
            double target = Math.min(estimate - 192_000,estimate * (severe ? .65 : .82));
            if (severe) target = Math.min(target, cap * .45);
            ceiling = Math.min(ceiling,Math.min(cap, Math.max(96_000, (int)target)));
        } else if (ceiling != Integer.MAX_VALUE && rttSeconds > 0 && rttSeconds < .20
                && packets >= 10 && missing <= 1 && audioLoss < .02) {
            if (++healthy >= 3) {
                // Probe upward without requiring a capped link to already show the higher rate.
                ceiling += Math.max(128_000, ceiling / 3);
                if (ceiling >= cap) ceiling = Integer.MAX_VALUE;
                healthy = 1;
            }
        } else healthy = 0;
    }
}
