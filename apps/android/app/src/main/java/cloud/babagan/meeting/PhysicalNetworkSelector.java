package cloud.babagan.meeting;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;

final class PhysicalNetworkSelector {
    private PhysicalNetworkSelector() {}

    static <T> T select(T systemDefault, T current, Map<T, Integer> candidates, Set<T> blocked,
                        Predicate<T> bind) {
        List<T> ordered = new ArrayList<>(candidates.keySet());
        ordered.removeAll(blocked);
        ordered.sort(Comparator.<T>comparingInt(network -> network.equals(systemDefault) ? 0 : 1)
            .thenComparingInt(network -> -candidates.get(network))
            .thenComparingInt(network -> network.equals(current) ? 0 : 1));
        for (T network : ordered) {
            if (bind.test(network)) return network;
        }
        return null;
    }
}
