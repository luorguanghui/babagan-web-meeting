package cloud.babagan.meeting;

import org.junit.Test;
import static org.junit.Assert.*;

public class ScreenAudioBudgetTest {
    @Test public void protectsVoiceWithoutSystemAudioAndRecoversOnStableSamples() {
        ScreenAudioBudget budget = new ScreenAudioBudget();
        int cap = 10_000_000;
        budget.observe(true,"a",cap,100,0,.030,cap,0);
        assertEquals(cap,budget.limit(cap));
        budget.observe(true,"a",cap,500,0,1.63,1_070_000,0);
        assertTrue(budget.limit(cap) < 800_000);
        int low=budget.limit(cap);
        for(int i=0;i<10;i++) budget.observe(true,"a",cap,500,0,.050,cap,0);
        assertEquals(low,budget.limit(cap));
        for(int i=1;i<=35;i++) budget.observe(true,"a",cap,500+i*40,0,.050,cap,0);
        assertEquals(cap,budget.limit(cap));
    }

    @Test public void audioLossAloneTriggersHeadroomAndRespectsViewerCap() {
        ScreenAudioBudget budget=new ScreenAudioBudget();
        budget.observe(true,"a",5_000_000,200,0,.05,600_000,.08);
        assertEquals(408_000,budget.limit(5_000_000));
        assertEquals(300_000,budget.limit(300_000));
        budget.observe(false,"a",5_000_000,300,0,2.9,250_000,.60);
        assertEquals(5_000_000,budget.limit(5_000_000));
    }

    @Test public void aBurstProtectsBothAudioPathsWithoutReadingOldPeerCounters() {
        ScreenAudioBudget budget=new ScreenAudioBudget();
        int cap=10_000_000;
        budget.observe(true,"a",cap,100,0,.03,cap,-1);
        budget.observe(true,"a",cap,250,49,.03,cap,-1);
        assertTrue(budget.limit(cap) <= 4_500_000);
        budget.observe(true,"b",cap,5000,900,.05,cap,-1);
        assertEquals(cap,budget.limit(cap));
    }
}
