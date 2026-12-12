#pragma once

namespace babagan {
    constexpr DWORD AcquireDisplay = CTL_CODE(FILE_DEVICE_UNKNOWN, 0x801, METHOD_BUFFERED, FILE_READ_ACCESS | FILE_WRITE_ACCESS);
    struct Arrival {
        UINT version;
        UINT target;
        LUID adapter;
    };
    inline bool AcceptRequest(DWORD code, size_t input, size_t output) {
        return code == AcquireDisplay && input == 0 && output == sizeof(Arrival);
    }
    struct Slot {
        void* volatile owner;
        bool Claim(void* file) {
            return file && InterlockedCompareExchangePointer(&owner, file, nullptr) == nullptr;
        }
        bool Release(void* file) {
            return file && InterlockedCompareExchangePointer(&owner, nullptr, file) == file;
        }
    };
    inline DISPLAYCONFIG_VIDEO_SIGNAL_INFO Timing(bool target) {
        DISPLAYCONFIG_VIDEO_SIGNAL_INFO mode{};
        mode.activeSize = {1920, 1080};
        mode.totalSize = {2200, 1125};
        mode.pixelRate = 148500000;
        mode.hSyncFreq = {67500, 1};
        mode.vSyncFreq = {60, 1};
        mode.AdditionalSignalInfo.vSyncFreqDivider = target ? 1 : 0;
        mode.scanLineOrdering = DISPLAYCONFIG_SCANLINE_ORDERING_PROGRESSIVE;
        return mode;
    }
}
