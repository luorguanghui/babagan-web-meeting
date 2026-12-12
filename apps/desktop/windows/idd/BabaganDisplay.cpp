// A single, temporary 1080p60 monitor for an enrolled personal device.
// The IDD never exports pixels. The existing desktop capture and input grants
// remain responsible for sharing and controlling the resulting Windows output.
#define WIN32_NO_STATUS
#include <windows.h>
#undef WIN32_NO_STATUS
#include <wdf.h>
#include <iddcx.h>
#include <dxgi1_5.h>
#include <wrl/client.h>
#include "DisplayContract.h"

using Microsoft::WRL::ComPtr;
using namespace babagan;

namespace {
constexpr GUID InterfaceId = {0xffe78ed5,0x3f45,0x4488,{0x99,0x4f,0xfb,0x59,0x1a,0x7e,0x41,0xdf}};
constexpr GUID MonitorId = {0xaa0dba2b,0xb4cd,0x49ca,{0x87,0xc2,0xee,0x13,0xb2,0xab,0x18,0xd2}};

// WDF allocates and zeroes the object contexts. No C++ constructors are required.
struct DeviceState { IDDCX_ADAPTER adapter; Slot slot; };
struct AdapterState { volatile LONG ready; };
struct FileState { SRWLOCK lock; bool closing; IDDCX_MONITOR monitor; };
struct MonitorState { IDARG_IN_SETSWAPCHAIN chain; HANDLE stop; HANDLE worker; };
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(DeviceState, DeviceData)
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(AdapterState, AdapterData)
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(FileState, FileData)
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(MonitorState, MonitorData)

EVT_WDF_DRIVER_DEVICE_ADD AddDevice;
EVT_WDF_DEVICE_D0_ENTRY StartDevice;
EVT_WDF_FILE_CLEANUP CloseDisplay;
EVT_IDD_CX_DEVICE_IO_CONTROL Control;
EVT_IDD_CX_ADAPTER_INIT_FINISHED Ready;
EVT_IDD_CX_ADAPTER_COMMIT_MODES Commit;
EVT_IDD_CX_PARSE_MONITOR_DESCRIPTION Parse;
EVT_IDD_CX_MONITOR_GET_DEFAULT_DESCRIPTION_MODES Modes;
EVT_IDD_CX_MONITOR_QUERY_TARGET_MODES Targets;
EVT_IDD_CX_MONITOR_ASSIGN_SWAPCHAIN Assign;
EVT_IDD_CX_MONITOR_UNASSIGN_SWAPCHAIN Unassign;
EVT_WDF_OBJECT_CONTEXT_CLEANUP CleanupMonitor;

NTSTATUS AddDevice(WDFDRIVER, PWDFDEVICE_INIT init) {
    WDF_PNPPOWER_EVENT_CALLBACKS power;
    WDF_PNPPOWER_EVENT_CALLBACKS_INIT(&power);
    power.EvtDeviceD0Entry = StartDevice;
    WdfDeviceInitSetPnpPowerEventCallbacks(init, &power);

    WDF_FILEOBJECT_CONFIG files;
    WDF_FILEOBJECT_CONFIG_INIT(&files, nullptr, nullptr, CloseDisplay);
    WDF_OBJECT_ATTRIBUTES fileAttributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&fileAttributes, FileState);
    WdfDeviceInitSetFileObjectConfig(init, &files, &fileAttributes);

    IDD_CX_CLIENT_CONFIG config;
    IDD_CX_CLIENT_CONFIG_INIT(&config);
    config.EvtIddCxDeviceIoControl = Control;
    config.EvtIddCxAdapterInitFinished = Ready;
    config.EvtIddCxAdapterCommitModes = Commit;
    config.EvtIddCxParseMonitorDescription = Parse;
    config.EvtIddCxMonitorGetDefaultDescriptionModes = Modes;
    config.EvtIddCxMonitorQueryTargetModes = Targets;
    config.EvtIddCxMonitorAssignSwapChain = Assign;
    config.EvtIddCxMonitorUnassignSwapChain = Unassign;
    NTSTATUS status = IddCxDeviceInitConfig(init, &config);
    if (!NT_SUCCESS(status)) return status;

    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, DeviceState);
    WDFDEVICE device{};
    status = WdfDeviceCreate(&init, &attributes, &device);
    if (!NT_SUCCESS(status)) return status;
    status = IddCxDeviceInitialize(device);
    if (!NT_SUCCESS(status)) return status;
    return WdfDeviceCreateDeviceInterface(device, &InterfaceId, nullptr);
}

NTSTATUS StartDevice(WDFDEVICE device, WDF_POWER_DEVICE_STATE) {
    auto state = DeviceData(device);
    if (state->adapter) return STATUS_SUCCESS;
    IDDCX_ENDPOINT_VERSION version{};
    version.Size = sizeof(version);
    version.MajorVer = 1;
    IDDCX_ADAPTER_CAPS caps{};
    caps.Size = sizeof(caps);
    caps.MaxMonitorsSupported = 1;
    auto& info = caps.EndPointDiagnostics;
    info.Size = sizeof(info);
    info.TransmissionType = IDDCX_TRANSMISSION_TYPE_WIRED_OTHER;
    info.GammaSupport = IDDCX_FEATURE_IMPLEMENTATION_NONE;
    info.pEndPointFriendlyName = L"Babagan Remote Display";
    info.pEndPointModelName = L"Babagan IDD";
    info.pEndPointManufacturerName = L"Babagan";
    info.pHardwareVersion = info.pFirmwareVersion = &version;
    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, AdapterState);
    IDARG_IN_ADAPTER_INIT input{device, &caps, &attributes};
    IDARG_OUT_ADAPTER_INIT result{};
    NTSTATUS status = IddCxAdapterInitAsync(&input, &result);
    if (NT_SUCCESS(status)) state->adapter = result.AdapterObject;
    return status;
}

NTSTATUS Ready(IDDCX_ADAPTER adapter, const IDARG_IN_ADAPTER_INIT_FINISHED* result) {
    if (NT_SUCCESS(result->AdapterInitStatus)) InterlockedExchange(&AdapterData(adapter)->ready, 1);
    return STATUS_SUCCESS;
}

NTSTATUS Plug(IDDCX_ADAPTER adapter, FileState* file, Arrival* reply) {
    IDDCX_MONITOR_INFO monitor{};
    monitor.Size = sizeof(monitor);
    monitor.MonitorType = DISPLAYCONFIG_OUTPUT_TECHNOLOGY_HDMI;
    monitor.MonitorContainerId = MonitorId;
    monitor.MonitorDescription.Size = sizeof(monitor.MonitorDescription);
    monitor.MonitorDescription.Type = IDDCX_MONITOR_DESCRIPTION_TYPE_EDID;
    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, MonitorState);
    attributes.EvtCleanupCallback = CleanupMonitor;
    IDARG_IN_MONITORCREATE create{&attributes, &monitor};
    IDARG_OUT_MONITORCREATE created{};
    NTSTATUS status = IddCxMonitorCreate(adapter, &create, &created);
    if (!NT_SUCCESS(status)) return status;
    IDARG_OUT_MONITORARRIVAL arrived{};
    status = IddCxMonitorArrival(created.MonitorObject, &arrived);
    if (!NT_SUCCESS(status)) {
        WdfObjectDelete(created.MonitorObject);
        return status;
    }
    file->monitor = created.MonitorObject;
    *reply = {1, arrived.OsTargetId, arrived.OsAdapterLuid};
    return STATUS_SUCCESS;
}

void Control(WDFDEVICE device, WDFREQUEST request, size_t output, size_t input, ULONG code) {
    NTSTATUS status = STATUS_INVALID_DEVICE_REQUEST;
    auto owner = WdfRequestGetFileObject(request);
    if (owner && AcceptRequest(code, input, output)) {
        auto state = DeviceData(device);
        auto file = FileData(owner);
        Arrival* reply = nullptr;
        status = WdfRequestRetrieveOutputBuffer(request, sizeof(Arrival), reinterpret_cast<void**>(&reply), nullptr);
        if (NT_SUCCESS(status)) {
            AcquireSRWLockExclusive(&file->lock);
            if (file->closing || !state->adapter || !InterlockedCompareExchange(&AdapterData(state->adapter)->ready, 0, 0)) {
                status = STATUS_DEVICE_NOT_READY;
            } else if (!state->slot.Claim(owner)) {
                status = STATUS_DEVICE_BUSY;
            } else {
                status = Plug(state->adapter, file, reply);
                if (!NT_SUCCESS(status)) state->slot.Release(owner);
            }
            ReleaseSRWLockExclusive(&file->lock);
        }
    }
    WdfRequestCompleteWithInformation(request, status, NT_SUCCESS(status) ? sizeof(Arrival) : 0);
}

// File cleanup also runs when the client dies. Another file cannot detach the display.
void CloseDisplay(WDFFILEOBJECT owner) {
    auto file = FileData(owner);
    AcquireSRWLockExclusive(&file->lock);
    file->closing = true;
    auto monitor = file->monitor;
    file->monitor = nullptr;
    ReleaseSRWLockExclusive(&file->lock);
    if (monitor) {
        auto device = WdfFileObjectGetDevice(owner);
        NTSTATUS status = IddCxMonitorDeparture(monitor);
        if (NT_SUCCESS(status)) DeviceData(device)->slot.Release(owner);
        else WdfDeviceSetFailed(device, WdfDeviceFailedAttemptRestart);
    }
}

NTSTATUS Commit(IDDCX_ADAPTER, const IDARG_IN_COMMITMODES*) { return STATUS_SUCCESS; }
NTSTATUS Parse(const IDARG_IN_PARSEMONITORDESCRIPTION*, IDARG_OUT_PARSEMONITORDESCRIPTION*) {
    return STATUS_NOT_SUPPORTED; // No EDID, use the fixed mode below.
}

NTSTATUS Modes(IDDCX_MONITOR, const IDARG_IN_GETDEFAULTDESCRIPTIONMODES* in,
               IDARG_OUT_GETDEFAULTDESCRIPTIONMODES* out) {
    out->DefaultMonitorModeBufferOutputCount = 1;
    out->PreferredMonitorModeIdx = 0;
    if (in->DefaultMonitorModeBufferInputCount) {
        if (!in->pDefaultMonitorModes) return STATUS_INVALID_PARAMETER;
        auto& mode = in->pDefaultMonitorModes[0];
        mode = {};
        mode.Size = sizeof(mode);
        mode.Origin = IDDCX_MONITOR_MODE_ORIGIN_DRIVER;
        mode.MonitorVideoSignalInfo = Timing(false);
    }
    return STATUS_SUCCESS;
}

NTSTATUS Targets(IDDCX_MONITOR, const IDARG_IN_QUERYTARGETMODES* in, IDARG_OUT_QUERYTARGETMODES* out) {
    out->TargetModeBufferOutputCount = 1;
    if (in->TargetModeBufferInputCount) {
        if (!in->pTargetModes) return STATUS_INVALID_PARAMETER;
        auto& target = in->pTargetModes[0];
        target = {};
        target.Size = sizeof(target);
        target.TargetVideoSignalInfo.targetVideoSignalInfo = Timing(true);
    }
    return STATUS_SUCCESS;
}

void Consume(const IDARG_IN_SETSWAPCHAIN& chain, HANDLE stop) {
    ComPtr<IDXGIFactory4> factory;
    ComPtr<IDXGIAdapter> adapter;
    ComPtr<ID3D11Device> device;
    ComPtr<IDXGIDevice> dxgi;
    if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory))) ||
        FAILED(factory->EnumAdapterByLuid(chain.RenderAdapterLuid, IID_PPV_ARGS(&adapter))) ||
        FAILED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, nullptr)) || FAILED(device.As(&dxgi))) return;
    IDARG_IN_SWAPCHAINSETDEVICE binding{dxgi.Get()};
    if (FAILED(IddCxSwapChainSetDevice(chain.hSwapChain, &binding))) return;
    HANDLE events[] = {stop, chain.hNextSurfaceAvailable};
    while (WaitForSingleObject(stop, 0) == WAIT_TIMEOUT) {
        IDARG_OUT_RELEASEANDACQUIREBUFFER frame{};
        HRESULT hr = IddCxSwapChainReleaseAndAcquireBuffer(chain.hSwapChain, &frame);
        if (hr == E_PENDING) {
            if (WaitForMultipleObjects(2, events, FALSE, INFINITE) != WAIT_OBJECT_0 + 1) break;
            continue;
        }
        if (FAILED(hr)) break;
        if (frame.MetaData.pSurface) frame.MetaData.pSurface->Release();
        if (FAILED(IddCxSwapChainFinishedProcessingFrame(chain.hSwapChain))) break;
    }
}

DWORD WINAPI Pump(void* context) {
    auto state = static_cast<MonitorState*>(context);
    auto chain = state->chain;
    Consume(chain, state->stop);
    WdfObjectDelete(chain.hSwapChain);
    return 0;
}

void StopPump(MonitorState* state) {
    if (state->worker) {
        SetEvent(state->stop);
        WaitForSingleObject(state->worker, INFINITE);
        CloseHandle(state->worker);
        state->worker = nullptr;
    }
    if (state->stop) { CloseHandle(state->stop); state->stop = nullptr; }
}

NTSTATUS Assign(IDDCX_MONITOR monitor, const IDARG_IN_SETSWAPCHAIN* in) {
    auto state = MonitorData(monitor);
    StopPump(state);
    state->chain = *in;
    state->stop = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (state->stop) state->worker = CreateThread(nullptr, 0, Pump, state, 0, nullptr);
    if (state->worker) return STATUS_SUCCESS;
    StopPump(state);
    return STATUS_GRAPHICS_INDIRECT_DISPLAY_ABANDON_SWAPCHAIN;
}

NTSTATUS Unassign(IDDCX_MONITOR monitor) {
    StopPump(MonitorData(monitor));
    return STATUS_SUCCESS;
}

void CleanupMonitor(WDFOBJECT monitor) { StopPump(MonitorData(monitor)); }
} // namespace

extern "C" DRIVER_INITIALIZE DriverEntry;
extern "C" NTSTATUS DriverEntry(PDRIVER_OBJECT driver, PUNICODE_STRING registry) {
    WDF_DRIVER_CONFIG config;
    WDF_DRIVER_CONFIG_INIT(&config, AddDevice);
    return WdfDriverCreate(driver, registry, WDF_NO_OBJECT_ATTRIBUTES, &config, WDF_NO_HANDLE);
}
