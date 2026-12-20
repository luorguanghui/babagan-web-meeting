package cloud.babagan.meeting;

import org.junit.Test;
import org.webrtc.*;
import java.util.concurrent.atomic.AtomicLong;
import static org.junit.Assert.*;

public class ScreenVideoRecoveryTest {
    private static final int CAP = 10_000_000;
    private static final class Link {
        final ScreenLinkRate rate = new ScreenLinkRate();
        long time, packets, lost, nack;
        boolean tick(int sent, int gaps, int requests, double rtt) {
            return rate.observe("peer",time+=500,packets+=sent,lost+=gaps,nack+=requests,rtt,CAP,CAP);
        }
        void clean(int count) { for(int i=0;i<count;i++) tick(100,0,0,.03); }
    }

    @Test public void reactsToTheTurnBurstEvenBelowTheOldFourPercentThreshold() {
        Link link = new Link();
        assertEquals(3_000_000, link.rate.limit(CAP));
        link.clean(8);
        assertEquals(CAP,link.rate.limit(CAP));
        // 15:13:16-17: steady 98 ms RTT, 29 lost / about 1000 packets.
        assertTrue(link.tick(1029,29,5,.098));
        assertEquals(7_800_000,link.rate.limit(CAP));
        assertFalse(link.tick(1033,21,11,.097));
        assertEquals(30,link.rate.frameRate(60));
        for (int n=0;n<15;n++) link.tick(300,5,9,.096);
        assertEquals(1_500_000,link.rate.limit(CAP));
        assertEquals(1.5,link.rate.scale(),0);
        link.clean(60);
        assertEquals(CAP,link.rate.limit(CAP));
        assertEquals(60,link.rate.frameRate(60));
        assertEquals(1,link.rate.scale(),0);
    }

    @Test public void damagedPathDefersKeyframeUntilFirstViableWindow() {
        Link link = new Link();
        link.clean(7);
        assertFalse(link.tick(194,28,17,1.714));
        assertFalse(link.tick(130,52,30,.41));
        assertTrue(link.rate.limit(CAP)<4_000_000);
        assertTrue(link.tick(54,0,0,.08));
        assertFalse(link.tick(71,4,4,.09));
        assertFalse(link.tick(75,6,11,.41));
        assertFalse(link.tick(80,0,0,.07));
        assertTrue(link.tick(81,0,0,.06));
        assertFalse(link.tick(74,0,0,.05));
    }

    @Test public void nackFeedbackWorksWithoutRtxBytesAndIdleIsNotSpareCapacity() {
        Link link = new Link();
        link.clean(7);
        assertFalse(link.tick(500,1,1,.05));
        assertEquals(CAP,link.rate.limit(CAP));
        link.tick(300,0,14,.1);
        int reduced = link.rate.limit(CAP);
        assertTrue(reduced<CAP);
        for(int i=0;i<20;i++) link.tick(0,0,0,.02);
        assertEquals(reduced,link.rate.limit(CAP));
        assertEquals(500_000,link.rate.limit(500_000));
        assertFalse(link.rate.observe("new",15000,2,0,0,.1,500000,CAP));
        assertEquals(3_000_000,link.rate.limit(CAP));
        assertEquals(60,link.rate.frameRate(60));
    }

    @Test public void emergencyCeilingDoesNotTrapALowPacketRateStream() {
        Link link = new Link();
        link.clean(7);
        for (int i=0;i<10;i++) link.tick(80,25,10,.70);
        assertEquals(300_000,link.rate.limit(CAP));
        assertEquals(24,link.rate.frameRate(60));
        assertEquals(2,link.rate.scale(),0);
        for(int i=0;i<65;i++) link.tick(10,0,0,.08);
        assertEquals(CAP,link.rate.limit(CAP));
        assertEquals(30,link.rate.frameRate(30));
    }

    @Test public void onlyRebindsAfterMotionAndNeverLoopsOnStaticOrHiddenContent() {
        CaptureProgress progress = new CaptureProgress();
        assertFalse(progress.shouldRebind(9000));
        for (int i=0;i<8;i++) progress.arrived(10000+20*i);
        assertFalse(progress.shouldRebind(11100));
        assertTrue(progress.shouldRebind(11400));
        assertFalse(progress.shouldRebind(24000));
        for(int i=0;i<20;i++) progress.arrived(25000+i*4000);
        assertFalse(progress.shouldRebind(110000));
        progress.visible(false);
        for(int i=0;i<9;i++) progress.arrived(111000+i*16);
        assertFalse(progress.shouldRebind(113000));
        progress.visible(true);
        assertFalse(progress.shouldRebind(114000));
    }

    @Test public void aRepairRequestIsConsumedOnceAndDoesNotOverrideWebRtcKeyframes() {
        AtomicLong request = new AtomicLong();
        FakeEncoder target = new FakeEncoder();
        ScreenEncoderFactory.RefreshEncoder encoder = new ScreenEncoderFactory.RefreshEncoder(target,request);
        VideoEncoder.EncodeInfo delta = new VideoEncoder.EncodeInfo(new EncodedImage.FrameType[]{EncodedImage.FrameType.VideoFrameDelta});
        encoder.encode(null,delta);
        assertEquals(0,target.keys);
        request.set(System.nanoTime());
        encoder.encode(null,delta);
        encoder.encode(null,delta);
        assertEquals(1,target.keys);
        assertEquals(EncodedImage.FrameType.VideoFrameDelta,delta.frameTypes[0]);
        encoder.encode(null,new VideoEncoder.EncodeInfo(new EncodedImage.FrameType[]{EncodedImage.FrameType.VideoFrameKey}));
        assertEquals(2,target.keys);
    }

    private static final class FakeEncoder implements VideoEncoder {
        int keys;
        public VideoCodecStatus encode(VideoFrame frame, EncodeInfo info) {
            if(info.frameTypes[0]==EncodedImage.FrameType.VideoFrameKey) keys++;
            return VideoCodecStatus.OK;
        }
        public VideoCodecStatus initEncode(Settings settings,Callback callback){return VideoCodecStatus.OK;}
        public VideoCodecStatus release(){return VideoCodecStatus.OK;}
        public VideoCodecStatus setRateAllocation(BitrateAllocation rates,int fps){return VideoCodecStatus.OK;}
        public ScalingSettings getScalingSettings(){return ScalingSettings.OFF;}
        public String getImplementationName(){return "test";}
    }
}
