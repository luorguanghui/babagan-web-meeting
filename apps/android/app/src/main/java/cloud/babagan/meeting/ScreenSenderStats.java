package cloud.babagan.meeting;

import org.json.JSONArray;
import org.json.JSONObject;
import org.webrtc.RTCStats;
import org.webrtc.RTCStatsReport;
import java.util.*;

/** Export only media counters and the selected ICE pair. No SDP, credentials or unrelated candidates. */
final class ScreenSenderStats {
    private static final Set<String> FIELDS = new HashSet<>(Arrays.asList(
        "kind","ssrc","remoteId","localId","codecId","transportId","mediaSourceId","mimeType","sdpFmtpLine",
        "frames","framesEncoded","framesSent","framesPerSecond","frameWidth","frameHeight","totalEncodeTime",
        "encoderImplementation","powerEfficientEncoder","qualityLimitationReason","targetBitrate","qpSum",
        "bytesSent","packetsSent","retransmittedPacketsSent","retransmittedBytesSent","nackCount","pliCount","firCount",
        "packetsReceived","packetsLost","roundTripTime","selectedCandidatePairId","state","nominated",
        "localCandidateId","remoteCandidateId","candidateType","relayProtocol","availableOutgoingBitrate",
        "currentRoundTripTime","packetsDiscardedOnSend"));
    final JSONArray entries = new JSONArray();
    final RTCStats outbound;
    private final RTCStats selectedPair, remoteVideo, remoteAudio;
    final String localType, remoteType, remoteIp, family;
    final int remotePort;

    ScreenSenderStats(RTCStatsReport report) {
        Map<String, RTCStats> items = report.getStatsMap();
        RTCStats video = null, pair = null;
        for (RTCStats item : items.values()) {
            if ("outbound-rtp".equals(item.getType()) && "video".equals(field(item,"kind"))) {
                video = item;
                RTCStats transport = items.get(field(item,"transportId"));
                pair = items.get(field(transport,"selectedCandidatePairId"));
                add(item);
                add(transport);
                add(items.get(field(item,"remoteId")));
                add(items.get(field(item,"codecId")));
                add(items.get(field(item,"mediaSourceId")));
                break;
            }
        }
        outbound = video;
        selectedPair = pair;
        remoteVideo = items.get(field(video,"remoteId"));
        RTCStats audioFeedback = null;
        for (RTCStats item : items.values()) {
            if ("outbound-rtp".equals(item.getType()) && "audio".equals(field(item,"kind"))) {
                audioFeedback = items.get(field(item,"remoteId"));
                break;
            }
        }
        remoteAudio = audioFeedback;
        RTCStats local = items.get(field(pair,"localCandidateId")), remote = items.get(field(pair,"remoteCandidateId"));
        add(pair); add(local); add(remote);
        localType = field(local,"candidateType");
        remoteType = field(remote,"candidateType");
        String address = field(remote,"address");
        remoteIp = address.matches("[0-9a-fA-F:.]{2,45}") ? address : "";
        remotePort = (int) number(remote, "port");
        family = remoteIp.isEmpty() ? "" : remoteIp.contains(":") ? "IPv6" : "IPv4";
    }

    private void add(RTCStats item) {
        if (item == null) return;
        JSONObject json = Json.object("type",item.getType(),"id",item.getId(),"timestamp",item.getTimestampUs()/1000);
        for (Map.Entry<String,Object> field : item.getMembers().entrySet()) {
            if (!FIELDS.contains(field.getKey())) continue;
            try { json.put(field.getKey(),field.getValue()); } catch (org.json.JSONException ignored) { /* Non-finite sample. */ }
        }
        entries.put(json);
    }

    boolean direct() {
        return !localType.isEmpty() && !remoteType.isEmpty() && !"relay".equals(localType) && !"relay".equals(remoteType);
    }

    ScreenOutputRecovery.Action checkOutput(ScreenOutputRecovery recovery, long now, long inputs, boolean connected) {
        double rtt = decimal(selectedPair, "currentRoundTripTime");
        if (rtt < 0) rtt = decimal(remoteVideo, "roundTripTime");
        return recovery.observe(now, inputs, number(outbound,"framesSent"), number(outbound,"framesEncoded"),
            number(outbound,"packetsSent"), connected, rtt, decimal(remoteAudio,"fractionLost"));
    }

    void updateAudioBudget(ScreenAudioBudget budget, int cap, boolean audioActive) {
        if (outbound == null) return;
        double rtt = decimal(selectedPair, "currentRoundTripTime");
        if (rtt <= 0) rtt = decimal(remoteVideo, "roundTripTime");
        budget.observe(audioActive, outbound.getId() + "/" + field(outbound,"ssrc"), cap,
            number(outbound,"packetsSent"), number(remoteVideo,"packetsLost"), rtt,
            decimal(selectedPair,"availableOutgoingBitrate"), decimal(remoteAudio,"fractionLost"));
    }

    private static double decimal(RTCStats item, String key) {
        Object value = item == null ? null : item.getMembers().get(key);
        return value instanceof Number ? ((Number)value).doubleValue() : -1;
    }

    boolean updateLink(ScreenLinkRate link, int allocation) {
        if (outbound == null) return false;
        double rtt = decimal(selectedPair, "currentRoundTripTime");
        if (rtt <= 0) rtt = decimal(remoteVideo, "roundTripTime");
        return link.observe(outbound.getId() + "/" + field(outbound,"ssrc") + "/" + field(selectedPair,"remoteCandidateId"),
            (long)(outbound.getTimestampUs()/1000), number(outbound,"packetsSent"), number(remoteVideo,"packetsLost"),
            number(outbound,"nackCount"), rtt, decimal(selectedPair,"availableOutgoingBitrate"), allocation);
    }

    boolean adjust(ScreenRepairBudget budget) {
        return outbound != null && budget.observe(outbound.getId() + "/" + field(outbound,"ssrc"),
            (long)(outbound.getTimestampUs()/1000), number(outbound,"bytesSent"),
            number(outbound,"retransmittedBytesSent"), number(outbound,"nackCount"));
    }

    static String field(RTCStats item, String key) {
        Object value = item == null ? null : item.getMembers().get(key);
        return value == null ? "" : value.toString();
    }
    static long number(RTCStats item, String key) {
        Object value = item == null ? null : item.getMembers().get(key);
        return value instanceof Number ? ((Number)value).longValue() : -1;
    }
}
