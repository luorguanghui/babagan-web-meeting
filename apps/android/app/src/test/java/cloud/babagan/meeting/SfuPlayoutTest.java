package cloud.babagan.meeting;

import org.junit.Test;
import static org.junit.Assert.*;

public final class SfuPlayoutTest {
    private final SfuPlayout policy = new SfuPlayout();
    private long now, lost, nacks, frames, packets;
    private double dwell;

    private int tick(int missing, int requests, double rtt, double jitter, int prior, boolean audio) {
        now += 750;
        lost += missing;
        nacks += requests;
        packets += 500;
        frames += 45;
        dwell += 45 * prior / 1000.0;
        policy.sample(now, "a", packets, lost, nacks, 0, jitter, rtt, dwell, frames, audio);
        return policy.targetMs();
    }

    @Test public void stableLinkDoesNotWaitForUnusedRoundTrip() {
        for (int i = 0; i < 50; i++) assertEquals(0, tick(0, 0, 320, 1, 100, false));
        assertEquals(320, policy.rttMs(), .01);
    }

    @Test public void lossRaisesDelayAndCleanLinkDrainsSlowly() {
        tick(0,0,200,1,60,false);
        int high = tick(5,12,260,25,90,false);
        assertTrue(high >= 55 && high <= 80);
        for (int i = 0; i < 3; i++) assertEquals(high,tick(0,0,200,1,60,false));
        assertEquals(high-5,tick(0,0,200,1,60,false));
        for (int i = 0; i < 25; i++) tick(0,0,60,1,60,false);
        assertEquals(0,policy.targetMs());
    }

    @Test public void considersExistingJitterBufferAndBoundsAudioSkew() {
        SfuPlayout slow = new SfuPlayout();
        slow.sample(0,"a",500,0,0,0,0,150,0,0,false);
        slow.sample(750,"a",1000,1,6,0,1,150,9,45,false);
        tick(0,0,150,0,0,false);
        assertTrue(slow.targetMs() < tick(1,6,150,1,0,false));
        assertEquals(45,tick(40,100,1700,70,0,true));
        assertEquals(80,tick(40,100,1700,70,0,false));
    }

    @Test public void longRepairQueueSuppressesExtraDelayUntilItDrains() {
        tick(0,0,207,2,0,true);
        assertEquals(45,tick(20,80,207,4,75,true));
        assertEquals(0,tick(76,90,207,2,200,true));
        assertEquals(0,tick(15,40,207,4,177,true));
        assertEquals(0,tick(10,40,207,4,65,true));
        assertEquals(0,tick(10,40,207,4,65,true));
        assertEquals(45,tick(10,40,207,4,65,true));
    }

    @Test public void missingFramesDoNotBuildAnotherQueueBehindNetworkRepair() {
        policy.sample(0,"a",700,0,0,0,7,203,0,0,true);
        policy.sample(750,"a",1465,1,21,0,7,203,0,0,true);
        assertEquals(0, policy.renderDelay(750, 0, 0, 0, true));
        policy.sample(1500,"a",2100,1,28,1,7,203,.78,3,true);
        assertEquals(0, policy.renderDelay(1500, 3, 3, 2, true));
        policy.sample(2250,"a",2800,1,28,1,7,203,12.48,48,true);
        assertEquals(0, policy.renderDelay(2250, 48, 48, 47, true));
    }

    @Test public void resetsOnStreamReplacementOrRegressionAndIgnoresRepeatedPolls() {
        tick(0,0,160,1,0,false);
        int raised = tick(1,6,180,9,0,false);
        policy.sample(now+50,"a",packets,0,0,0,0,0,0,0,false);
        assertEquals(raised, policy.targetMs());
        policy.sample(now+800,"b",0,0,0,0,0,0,0,0,false);
        assertEquals(0,policy.targetMs());
        policy.sample(now+1600,"b",99,5,18,1,30,100,1,5,false);
        assertTrue(policy.targetMs()>0);
        policy.sample(now+2400,"b",1,0,0,0,0,0,0,0,false);
        assertEquals(0,policy.targetMs());
    }

    @Test public void twoOverloadedWindowsBypassExtraRenderingUntilStable() {
        tick(0,0,200,0,0,true);
        tick(4,12,200,6,0,true);
        assertEquals(45,policy.renderDelay(now,10,8,7,true));
        assertEquals(45,policy.renderDelay(now+750,55,48,15,true));
        assertEquals(0,policy.renderDelay(now+1500,100,92,23,true));
        for(int i=1;i<=6;i++)assertEquals(0,policy.renderDelay(now+1500+i*750,100+i*45,92+i*45,23+i*45,true));
        assertEquals(45,policy.renderDelay(now+6750,415,407,338,true));
        assertEquals(0,policy.renderDelay(now+7500,460,452,338,false));
    }

    @Test public void clockSpreadsBurstsAndNeverQueuesAStaleFrame() {
        SfuPlayout.Clock clock = new SfuPlayout.Clock();
        for (int i=1;i<=200;i++) {
            long at = i*16L;
            long due = clock.schedule(at*1_000_000,at,45);
            assertTrue(due>=at && due<=at+45);
            if(i>=25)assertEquals(45,due-at);
        }
        long one=clock.schedule(3216_000_000L,3240,45);
        long two=clock.schedule(3232_000_000L,3240,45);
        assertTrue(two>one);
        assertEquals(3810,clock.schedule(3800_000_000L,3810,45));
        assertEquals(3826,clock.schedule(10_000_000L,3826,45));
    }

    @Test public void rejectsDataChannelsAndMultipleMediaBeforeStartingReceiver() {
        String video="v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n";
        String audio="m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
        assertTrue(SfuReceiver.validOffer(video+audio));
        assertFalse(SfuReceiver.validOffer(video+video));
        assertFalse(SfuReceiver.validOffer(video+audio+audio));
        assertFalse(SfuReceiver.validOffer(video+"m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"));
        assertFalse(SfuReceiver.validOffer("v=0\r\n"+audio));
    }
}
