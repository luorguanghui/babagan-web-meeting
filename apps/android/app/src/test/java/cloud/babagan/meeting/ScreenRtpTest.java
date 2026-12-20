package cloud.babagan.meeting;

import org.json.*;
import org.junit.Test;
import org.webrtc.*;
import java.util.*;
import static org.junit.Assert.*;

public class ScreenRtpTest {
    private static final String OFFER = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102 103 116 117\r\n"
        + "a=rtpmap:102 H264/90000\r\na=rtcp-fb:102 nack\r\na=rtcp-fb:102 nack pli\r\n"
        + "a=rtpmap:103 rtx/90000\r\na=fmtp:103 apt=102;rtx-time=200\r\n"
        + "a=rtpmap:116 red/90000\r\na=rtpmap:117 ulpfec/90000\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

    @Test public void requiresRealRtxAndNackForNegotiatedVideo() {
        assertTrue(ScreenRtpConfig.supportsRepair(OFFER,"h264"));
        assertTrue(ScreenRtpConfig.supportsRepair(OFFER.replace("102 nack","* nack").replace("\r",""),"h264"));
        assertFalse(ScreenRtpConfig.supportsRepair(OFFER.replace("apt=102","apt=116"),"h264"));
        assertFalse(ScreenRtpConfig.supportsRepair(OFFER.replace("102 nack\r\n","102 pli\r\n"),"h264"));
        assertFalse(ScreenRtpConfig.supportsRepair(OFFER.replace("103 116","116"),"h264"));
        assertFalse(ScreenRtpConfig.supportsRepair(OFFER.replace("video 9","video 0"),"h264"));
        assertFalse(ScreenRtpConfig.supportsRepair(OFFER.replace("H264","VP8"),"h264"));
        assertFalse(ScreenRtpConfig.supportsRepair(OFFER.replace("a=rtpmap:103","m=audio 9 RTP/AVP 103\r\na=rtpmap:103"),"h264"));
        assertFalse(ScreenRtpConfig.supportsRepair(OFFER.replace("a=rtpmap:102","a=inactive\r\na=rtpmap:102"),"h264"));
    }

    @Test public void hevcRequiresItsOwnRtxMappingAndCorrectCodec() {
        String hevc = OFFER.replace("H264","H265");
        assertTrue(ScreenRtpConfig.supportsRepair(hevc,"h265"));
        assertFalse(ScreenRtpConfig.supportsRepair(hevc,"h264"));
        assertFalse(ScreenRtpConfig.supportsRepair(hevc.replace("apt=102","apt=116"),"h265"));
        assertFalse(ScreenRtpConfig.supportsRepair(OFFER,"h265"));
    }

    @Test public void iceSupportsStunIpv6AndCredentialedTurn() throws Exception {
        JSONArray entries = new JSONArray().put(Json.object("urls","stun:[2001:db8::1]:3478"))
            .put(Json.object("urls",new JSONArray().put("turn:example.test:3478?transport=udp")
                .put("turns:example.test:443?transport=tcp"), "username","viewer","credential","test"));
        List<PeerConnection.IceServer> servers = ScreenRtpConfig.servers(entries);
        assertEquals(3,servers.size());
        assertEquals("viewer",servers.get(1).username);
        assertEquals("test",servers.get(2).password);
        assertThrows(IllegalArgumentException.class, () -> ScreenRtpConfig.servers(
            new JSONArray().put(Json.object("urls","https://example.test"))));
    }

    @Test public void reservesOnlyOnRepeatedRepairAndRecoversInSmallSteps() {
        ScreenRepairBudget b = new ScreenRepairBudget(8_000_000,60);
        for (int n=0;n<=6;n++) {
            b.observe("a",n*1000,n*100000,n*10000,n*6);
            if (n<2) assertEquals(8_000_000,b.bitrate());
            if (n==2) assertEquals(7_200_000,b.bitrate());
        }
        assertEquals(6_000_000,b.bitrate());
        assertEquals(30,b.frameRate());
        b.setCap(4_000_000);
        assertEquals(3_000_000,b.bitrate());
        for (int n=7;n<=26;n++) {
            b.observe("a",n*1000,n*100000,60000,36);
            if (n==10) assertEquals(3_200_000,b.bitrate());
        }
        assertEquals(4_000_000,b.bitrate());
        assertEquals(60,b.frameRate());
    }

    @Test public void noInferenceFromNacksAloneOrIdleOrDiscontinuousCounters() {
        ScreenRepairBudget b = new ScreenRepairBudget(10_000_000,30);
        for (int n=0;n<=6;n++) b.observe("a",n*1000,n*100000,0,n*15);
        assertEquals(10_000_000,b.bitrate());
        b.observe("a",7000,700000,20000,100);
        b.observe("a",8000,800000,40000,110);
        assertEquals(9_000_000,b.bitrate());
        b.observe("a",9000,800000,40000,110);
        assertEquals(9_000_000,b.bitrate());
        b.observe("b",10000,1400000,300000,700);
        assertEquals(10_000_000,b.bitrate());
        b.observe("b",11000,800,200,1);
        b.observe("b",12000,80000,20000,8);
        b.observe("b",18000,200000,40000,16);
        assertEquals(10_000_000,b.bitrate());
        assertThrows(IllegalArgumentException.class, () -> b.setCap(-1));
    }

    @Test public void reportsOnlyVideoAndItsChosenPairWithRealCounters() throws Exception {
        Map<String,RTCStats> entries = new LinkedHashMap<>();
        entries.put("a",new RTCStats(123000,"outbound-rtp","a",Map.of("kind","audio","nackCount",888)));
        entries.put("v",new RTCStats(123000,"outbound-rtp","v",Map.of("kind","video","ssrc",9,
            "transportId","t","nackCount",5,"bytesSent",10000,"retransmittedBytesSent",880)));
        entries.put("t",new RTCStats(123000,"transport","t",Map.of("selectedCandidatePairId","p")));
        entries.put("p",new RTCStats(123000,"candidate-pair","p",Map.of("localCandidateId","l","remoteCandidateId","r")));
        entries.put("l",new RTCStats(123000,"local-candidate","l",Map.of("candidateType","relay","url","private")));
        entries.put("r",new RTCStats(123000,"remote-candidate","r",Map.of("candidateType","host","address","2001:db8::1","port",5234)));
        ScreenSenderStats stats = new ScreenSenderStats(new RTCStatsReport(123000,entries));
        assertFalse(stats.direct());
        assertEquals("IPv6",stats.family);
        assertEquals(5234,stats.remotePort);
        assertEquals(5,stats.entries.length());
        assertFalse(stats.entries.toString().contains("private"));
        assertFalse(stats.entries.toString().contains("2001:db8"));
        assertEquals(123,stats.entries.getJSONObject(0).getInt("timestamp"));
        assertEquals(880,stats.entries.getJSONObject(0).getInt("retransmittedBytesSent"));
        assertEquals(5,stats.entries.getJSONObject(0).getInt("nackCount"));
    }
}
