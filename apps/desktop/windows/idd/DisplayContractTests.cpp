#include <windows.h>
#include <cassert>
#include <cstdio>
#include "DisplayContract.h"

int main() {
    using namespace babagan;
    static_assert(sizeof(Arrival) == 16);
    static_assert(AcquireDisplay == 0x0022e004);
    assert(AcceptRequest(AcquireDisplay, 0, 16));
    assert(!AcceptRequest(AcquireDisplay, 1, 16));
    assert(!AcceptRequest(AcquireDisplay, 0, 15));
    assert(!AcceptRequest(AcquireDisplay + 4, 0, 16));

    Slot monitor{};
    int first, other;
    assert(!monitor.Claim(nullptr));
    assert(monitor.Claim(&first));
    assert(!monitor.Claim(&first));
    assert(!monitor.Claim(&other));
    assert(!monitor.Release(&other));
    assert(monitor.Release(&first));
    assert(monitor.Claim(&other));
    assert(!monitor.Release(&first));
    assert(monitor.Release(&other));

    auto mode = Timing(false);
    auto target = Timing(true);
    assert(mode.activeSize.cx == 1920 && mode.activeSize.cy == 1080);
    assert(target.totalSize.cx * target.totalSize.cy * 60ull == target.pixelRate);
    assert(target.vSyncFreq.Numerator == 60 && target.vSyncFreq.Denominator == 1);
    assert(mode.AdditionalSignalInfo.vSyncFreqDivider == 0);
    assert(target.AdditionalSignalInfo.vSyncFreqDivider == 1);
    std::puts("Driver contract, exclusive ownership and signal timing passed.");
}
