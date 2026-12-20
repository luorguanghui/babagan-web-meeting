package cloud.babagan.meeting;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.webrtc.PeerConnection;
import java.util.*;
import java.util.regex.*;

/** The page can configure only a send-only screen peer for an existing projection. */
final class ScreenRtpConfig {
    static List<PeerConnection.IceServer> servers(JSONArray entries) throws JSONException {
        List<PeerConnection.IceServer> servers = new ArrayList<>();
        if (entries.length() > 32) throw new IllegalArgumentException("Too many ICE servers");
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.getJSONObject(i);
            JSONArray urls = entry.optJSONArray("urls");
            if (urls == null) urls = new JSONArray().put(entry.getString("urls"));
            for (int j = 0; j < urls.length(); j++) {
                String url = urls.getString(j);
                if (servers.size() >= 64 || url.length() > 1024 ||
                        !url.matches("(?i)(stun|turn|turns):([a-z0-9_.-]+|\\[[a-f0-9:.]+\\])(:[0-9]{1,5})?(\\?transport=(tcp|udp))?"))
                    throw new IllegalArgumentException("Invalid ICE URL");
                servers.add(PeerConnection.IceServer.builder(url).setUsername(entry.optString("username",""))
                    .setPassword(entry.optString("credential","")).createIceServer());
            }
        }
        return servers;
    }

    static JSONArray advertisedCodecs(org.webrtc.PeerConnectionFactory factory) {
        JSONArray advertised = new JSONArray();
        try {
            List<org.webrtc.RtpCapabilities.CodecCapability> capabilities = factory.getRtpSenderCapabilities(
                org.webrtc.MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO).codecs;
            for (String name : Arrays.asList("h265","h264")) {
                if (capabilities.stream().anyMatch(codec -> name.equalsIgnoreCase(codec.name))) advertised.put(name);
            }
        } catch (RuntimeException ignored) { /* An older device may only support the preview path. */ }
        return advertised;
    }

    // Never manufacture payload types or feedback. Match apt and plain NACK to
    // the same negotiated video payload, in the active video section alone.
    static boolean supportsRepair(String sdp, String expected) {
        if (!"h264".equals(expected) && !"h265".equals(expected)) return false;
        if (sdp.isEmpty() || sdp.length() > 65536) return false;
        for (String section : sdp.split("\\r?\\nm=")) {
            if (!section.startsWith("video ")) continue;
            String[] line = section.split("\\r?\\n", 2)[0].split("\\s+");
            if (line.length < 5 || "0".equals(line[1]) || section.contains("\na=inactive")) return false;
            Set<String> payloads = new HashSet<>(Arrays.asList(line).subList(3, line.length));
            Set<String> primary = new HashSet<>(), rtx = new HashSet<>(), nack = new HashSet<>();
            Map<String,String> apt = new HashMap<>();
            for (String row : section.toLowerCase(Locale.ROOT).split("\\r?\\n")) {
                Matcher codec = CODEC.matcher(row), feedback = NACK.matcher(row), mapping = APT.matcher(row);
                if (codec.matches()) {
                    String pt = codec.group(1);
                    if (!payloads.contains(pt)) continue;
                    if (codec.group(2).equals(expected)) primary.add(pt);
                    else if (codec.group(2).equals("rtx")) rtx.add(pt);
                    else if (!Arrays.asList("red","ulpfec","flexfec-03").contains(codec.group(2))) return false;
                }
                if (feedback.matches()) nack.add(feedback.group(1));
                if (mapping.matches()) apt.put(mapping.group(1), mapping.group(2));
            }
            if (primary.isEmpty()) return false;
            for (String pt : primary) {
                if (!nack.contains("*") && !nack.contains(pt)) return false;
                boolean paired = false;
                for (String repair : rtx) if (pt.equals(apt.get(repair))) paired = true;
                if (!paired) return false;
            }
            return true;
        }
        return false;
    }

    private static final Pattern CODEC = Pattern.compile("a=rtpmap:(\\d+)\\s+([^/]+)/90000\\s*");
    private static final Pattern NACK = Pattern.compile("a=rtcp-fb:(\\d+|\\*)\\s+nack\\s*");
    private static final Pattern APT = Pattern.compile("a=fmtp:(\\d+)\\s+(?:.*;\\s*)?apt=(\\d+)\\s*(?:;.*)?");
}
