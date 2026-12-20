package cloud.babagan.meeting;

import org.junit.Test;
import static org.junit.Assert.*;
import static cloud.babagan.meeting.ScreenOutputRecovery.Action.*;

public class ScreenOutputRecoveryTest {
    private static final int ALLOCATION = 10_000_000;
    private static final class Feed {
        final ScreenOutputRecovery recovery = new ScreenOutputRecovery();
        long time = 100, frames, sent, encoded, packets;
        boolean connected = true;
        double rtt = .027, audioLoss = 0;
        ScreenOutputRecovery.Action tick(int input, int output) {
            return recovery.observe(time += 500,frames += input,sent += output,encoded += output,
                packets += output*3,connected,rtt,audioLoss);
        }
    }

    @Test public void directPathRecoversWhenVideoPacketsStopAfterBurst() {
        ScreenLinkRate link = new ScreenLinkRate();
        link.observe("direct",0,1000,0,0,.03,ALLOCATION,ALLOCATION);
        link.observe("direct",500,1170,65,18,1.122,410000,ALLOCATION);
        assertEquals(300000,link.limit(ALLOCATION));
        Feed feed = new Feed();
        feed.tick(12,0);
        assertEquals(NONE,feed.tick(12,0));
        assertEquals(PROBE,feed.tick(12,0));
        link.probe(ALLOCATION);
        assertEquals(900000,link.limit(ALLOCATION));
        assertEquals(350000,link.limit(350000));
        assertTrue(feed.recovery.recovering());
        for (int i=0;i<6;i++) assertEquals(NONE,feed.tick(12,11));
        assertFalse(feed.recovery.recovering());
    }

    @Test public void connectedRelayWithContinuousInputAndZeroEncodedFramesHasBoundedRetries() {
        Feed feed=new Feed();
        feed.rtt=.100;
        feed.tick(0,0);
        for (int n=1;n<=8;n++) {
            assertEquals(n==2?PROBE:n==4?REPLACE_VIDEO:n==8?FALLBACK:NONE,feed.tick(30,0));
        }
    }

    @Test public void sustainedLowOutputCanTryAvcOnlyAfterLocalRepairIsExhausted() {
        Feed feed = new Feed();
        feed.recovery.enableCodecFallback();
        feed.tick(0,0);
        for(int i=1;i<=20;i++) {
            assertEquals(i==5?PROBE:i==10?REPLACE_VIDEO:i==20?FALLBACK:NONE,feed.tick(30,1));
        }
    }

    @Test public void noProbeForAnIdleScreenOrWhileAudioOrNetworkIsImpaired() {
        Feed feed=new Feed();
        for(int n=0;n<20;n++)assertEquals(NONE,feed.tick(1,0));
        feed.rtt=.800;
        for(int n=0;n<20;n++)assertEquals(NONE,feed.tick(30,0));
        feed.rtt=.060;
        feed.audioLoss=.10;
        for(int n=0;n<20;n++)assertEquals(NONE,feed.tick(30,0));
        feed.audioLoss=0;
        feed.connected=false;
        for(int n=0;n<20;n++)assertEquals(NONE,feed.tick(30,0));
        assertFalse(feed.recovery.recovering());
    }

    @Test public void sporadicFramesDoNotTriggerFallbackOrUndoHealthyRecovery() {
        Feed feed=new Feed();
        feed.tick(0,0);
        for(int i=1;i<=20;i++) {
            assertEquals(i==5?PROBE:i==10?REPLACE_VIDEO:NONE,feed.tick(30,1));
        }
        assertEquals(NONE,feed.tick(30,0));
        assertEquals(NONE,feed.tick(30,1));
        for(int i=0;i<6;i++) assertEquals(NONE,feed.tick(24,17));
        assertFalse(feed.recovery.recovering());
        assertEquals(NONE,feed.tick(24,0));
        assertEquals(PROBE,feed.tick(24,0));
    }

    @Test public void ignoresClockGapsCounterResetsAndFreshEncodingWithNoDelivery() {
        Feed feed=new Feed();
        feed.tick(25,20); feed.tick(25,0);
        feed.time+=5000;
        assertEquals(NONE,feed.tick(25,0));
        feed.sent=feed.encoded=0;
        assertEquals(NONE,feed.tick(25,0));
        for(int n=0;n<12;n++){
            feed.encoded+=15;
            assertEquals(NONE,feed.tick(25,0));
        }
    }

    @Test public void sparseButSuccessfulVideoCanClimbWithoutEightPacketsPerSample() {
        ScreenLinkRate link=new ScreenLinkRate();
        link.observe("peer",0,1000,0,0,.030,ALLOCATION,ALLOCATION);
        link.observe("peer",500,1220,100,20,.8,400000,ALLOCATION);
        assertEquals(300000,link.limit(ALLOCATION));
        for(int n=1;n<=8;n++)link.observe("peer",500+n*500,1220+n*4,100,20,.03,750000,ALLOCATION);
        assertTrue(link.limit(ALLOCATION)>300000);
        int before=link.limit(ALLOCATION);
        for(int n=9;n<=30;n++)link.observe("peer",500+n*500,1252,100,20,.03,750000,ALLOCATION);
        assertEquals(before,link.limit(ALLOCATION));
    }
}
