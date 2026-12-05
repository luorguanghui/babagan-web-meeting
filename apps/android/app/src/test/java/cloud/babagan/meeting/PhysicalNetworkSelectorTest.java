package cloud.babagan.meeting;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;

public class PhysicalNetworkSelectorTest {
    @Test public void usesTheAndroidDefaultWhenItIsAnEligiblePhysicalNetwork() {
        assertEquals("wifi", PhysicalNetworkSelector.select("wifi", "ethernet",
            Map.of("ethernet", 3, "wifi", 2, "cellular", 1), Set.of(), network -> true));
    }

    @Test public void keepsAnEqualPriorityRouteAndFallsThroughWhenAndroidDeniesBinding() {
        Map<String, Integer> candidates = new LinkedHashMap<>();
        candidates.put("wifi-new", 2);
        candidates.put("wifi-current", 2);
        candidates.put("ethernet", 3);
        candidates.put("cellular", 1);
        List<String> attempted = new ArrayList<>();

        assertEquals("wifi-current", PhysicalNetworkSelector.select("vpn", "wifi-current", candidates,
            Set.of(), network -> { attempted.add(network); return !network.equals("ethernet"); }));
        assertEquals(List.of("ethernet", "wifi-current"), attempted);
    }

    @Test public void keepsTheSamePhysicalRouteAsTheVpnDefaultDisconnects() {
        Map<String, Integer> candidates = Map.of("wifi", 2, "cellular", 1);
        String current = PhysicalNetworkSelector.select("vpn", null, candidates, Set.of(), network -> true);
        assertEquals("wifi", current);
        current = PhysicalNetworkSelector.select(null, current, candidates, Set.of(), network -> true);
        assertEquals("wifi", current);
        assertEquals("wifi", PhysicalNetworkSelector.select("wifi", current, candidates, Set.of(), network -> true));
    }

    @Test public void switchesWhenTheSelectedPhysicalNetworkIsLostUnderVpn() {
        assertEquals("cellular", PhysicalNetworkSelector.select("vpn", "wifi",
            Map.of("cellular", 1), Set.of(), network -> true));
    }

    @Test public void returnsNoRouteWhenTheOnlyPhysicalNetworksAreBlockedOrDenied() {
        List<String> attempted = new ArrayList<>();

        assertNull(PhysicalNetworkSelector.select("vpn", "wifi", Map.of("wifi", 2, "cellular", 1),
            Set.of("wifi"), network -> { attempted.add(network); return false; }));
        assertEquals(List.of("cellular"), attempted);
    }
}
