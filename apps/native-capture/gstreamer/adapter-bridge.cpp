#include "adapter-bridge.h"

#include <d3d12.h>
#include <dxgi1_4.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <utility>

namespace Babagan {
namespace {

using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;
constexpr UINT planeCount = 2;
constexpr auto sharedHeapFlags = D3D12_HEAP_FLAG_SHARED | D3D12_HEAP_FLAG_SHARED_CROSS_ADAPTER;

template<typename Sender, typename Resource, typename Receiver, typename Open>
bool Share(Sender* sender, Resource* resource, Receiver* receiver, Open open) {
  HANDLE handle = nullptr;
  if (FAILED(sender->CreateSharedHandle(resource, nullptr, GENERIC_ALL, nullptr, &handle))) return false;
  const bool success = SUCCEEDED(open(receiver, handle));
  CloseHandle(handle);
  return success;
}

D3D12_HEAP_PROPERTIES LocalMemory() {
  D3D12_HEAP_PROPERTIES result{};
  result.Type = D3D12_HEAP_TYPE_DEFAULT;
  result.CreationNodeMask = 1;
  result.VisibleNodeMask = 1;
  return result;
}

D3D12_RESOURCE_DESC Nv12Texture(UINT width, UINT height) {
  D3D12_RESOURCE_DESC desc{};
  desc.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  desc.Width = width;
  desc.Height = height;
  desc.DepthOrArraySize = desc.MipLevels = 1;
  desc.SampleDesc.Count = 1;
  desc.Format = DXGI_FORMAT_NV12;
  desc.Flags = D3D12_RESOURCE_FLAG_ALLOW_SIMULTANEOUS_ACCESS;
  return desc;
}

struct Adapter {
  ComPtr<ID3D11Device5> d3d11;
  ComPtr<ID3D11DeviceContext4> context;
  ComPtr<ID3D12Device> d3d12;
  ComPtr<ID3D12CommandQueue> copyQueue;
  ComPtr<ID3D12Fence> localFence;
  ComPtr<ID3D11Fence> importedFence;

  bool Open(ID3D11Device* device) {
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<IDXGIAdapter> adapter;
    ComPtr<ID3D11DeviceContext> immediate;
    device->GetImmediateContext(&immediate);
    if (FAILED(device->QueryInterface(IID_PPV_ARGS(&d3d11))) ||
        FAILED(immediate.As(&context)) ||
        FAILED(device->QueryInterface(IID_PPV_ARGS(&dxgi))) ||
        FAILED(dxgi->GetAdapter(&adapter)) ||
        FAILED(D3D12CreateDevice(adapter.Get(), D3D_FEATURE_LEVEL_11_0, IID_PPV_ARGS(&d3d12)))) return false;
    D3D12_FEATURE_DATA_FORMAT_INFO format{DXGI_FORMAT_NV12, 0};
    if (FAILED(d3d12->CheckFeatureSupport(D3D12_FEATURE_FORMAT_INFO, &format, sizeof(format))) ||
        format.PlaneCount != planeCount) return false;
    D3D12_COMMAND_QUEUE_DESC queue{};
    queue.Type = D3D12_COMMAND_LIST_TYPE_COPY;
    if (FAILED(d3d12->CreateCommandQueue(&queue, IID_PPV_ARGS(&copyQueue))) ||
        FAILED(d3d12->CreateFence(0, D3D12_FENCE_FLAG_SHARED, IID_PPV_ARGS(&localFence)))) return false;
    return Share(d3d12.Get(), localFence.Get(), d3d11.Get(), [this](auto* device11, HANDLE handle) {
      return device11->OpenSharedFence(handle, IID_PPV_ARGS(&importedFence));
    });
  }

  bool OpenTexture(const D3D12_RESOURCE_DESC& desc, ComPtr<ID3D12Resource>& texture12,
                   ComPtr<ID3D11Texture2D>& texture11) const {
    D3D11_TEXTURE2D_DESC native{};
    native.Width = static_cast<UINT>(desc.Width);
    native.Height = desc.Height;
    native.Format = desc.Format;
    native.ArraySize = native.MipLevels = native.SampleDesc.Count = 1;
    native.MiscFlags = D3D11_RESOURCE_MISC_SHARED | D3D11_RESOURCE_MISC_SHARED_NTHANDLE;
    ComPtr<IDXGIResource1> shared;
    if (FAILED(d3d11->CreateTexture2D(&native, nullptr, &texture11)) ||
        FAILED(texture11.As(&shared))) return false;
    HANDLE handle = nullptr;
    if (FAILED(shared->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE,
                                           nullptr, &handle))) return false;
    const auto result = d3d12->OpenSharedHandle(handle, IID_PPV_ARGS(&texture12));
    CloseHandle(handle);
    return SUCCEEDED(result);
  }
};

using Footprints = std::array<D3D12_PLACED_SUBRESOURCE_FOOTPRINT, planeCount>;

bool SameFootprints(const Footprints& first, const Footprints& second) {
  for (UINT i = 0; i < planeCount; ++i) {
    const auto& a = first[i];
    const auto& b = second[i];
    if (a.Offset != b.Offset || a.Footprint.Format != b.Footprint.Format ||
        a.Footprint.Width != b.Footprint.Width || a.Footprint.Height != b.Footprint.Height ||
        a.Footprint.Depth != b.Footprint.Depth || a.Footprint.RowPitch != b.Footprint.RowPitch) return false;
  }
  return true;
}

bool RecordCopy(ID3D12Device* device, ID3D12Resource* texture, ID3D12Resource* buffer,
                const Footprints& footprints, bool toBuffer, ComPtr<ID3D12CommandAllocator>& allocator,
                ComPtr<ID3D12GraphicsCommandList>& commands) {
  if (FAILED(device->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_COPY, IID_PPV_ARGS(&allocator))) ||
      FAILED(device->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_COPY, allocator.Get(), nullptr,
                                      IID_PPV_ARGS(&commands)))) return false;
  for (UINT i = 0; i < planeCount; ++i) {
    D3D12_TEXTURE_COPY_LOCATION plane{};
    plane.pResource = texture;
    plane.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    plane.SubresourceIndex = i;
    D3D12_TEXTURE_COPY_LOCATION linear{};
    linear.pResource = buffer;
    linear.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    linear.PlacedFootprint = footprints[i];
    commands->CopyTextureRegion(toBuffer ? &linear : &plane, 0, 0, 0,
                                toBuffer ? &plane : &linear, nullptr);
  }
  // COPY queue resources decay to COMMON between submissions. The shared fence
  // orders the two queues before the next adapter accesses either plane.
  return SUCCEEDED(commands->Close());
}

struct Slot {
  ComPtr<ID3D11Texture2D> source11, destination11;
  ComPtr<ID3D12Resource> source12, destination12;
  ComPtr<ID3D12Heap> sharedSource, sharedDestination;
  ComPtr<ID3D12Resource> bufferSource, bufferDestination;
  ComPtr<ID3D12CommandAllocator> sourceAllocator, destinationAllocator;
  ComPtr<ID3D12GraphicsCommandList> sourceCommands, destinationCommands;
  UINT64 completion = 0;
  Clock::time_point submitted;

  bool Create(const Adapter& source, const Adapter& destination, const D3D12_RESOURCE_DESC& texture,
              const D3D12_RESOURCE_DESC& buffer, const D3D12_HEAP_DESC& heap, const Footprints& footprints,
              const char*& failure) {
    failure = "D3D11/D3D12 NV12 texture interop";
    if (!source.OpenTexture(texture, source12, source11) || !destination.OpenTexture(texture, destination12, destination11)) return false;
    failure = "D3D12 cross-adapter heap and buffer";
    if (FAILED(source.d3d12->CreateHeap(&heap, IID_PPV_ARGS(&sharedSource))) ||
        !Share(source.d3d12.Get(), sharedSource.Get(), destination.d3d12.Get(), [this](auto* device, HANDLE handle) {
          return device->OpenSharedHandle(handle, IID_PPV_ARGS(&sharedDestination));
        }) ||
        FAILED(source.d3d12->CreatePlacedResource(sharedSource.Get(), 0, &buffer, D3D12_RESOURCE_STATE_COMMON,
                                                nullptr, IID_PPV_ARGS(&bufferSource))) ||
        FAILED(destination.d3d12->CreatePlacedResource(sharedDestination.Get(), 0, &buffer, D3D12_RESOURCE_STATE_COMMON,
                                                     nullptr, IID_PPV_ARGS(&bufferDestination)))) return false;
    failure = "D3D12 plane copy command lists";
    return RecordCopy(source.d3d12.Get(), source12.Get(), bufferSource.Get(), footprints,
                      true, sourceAllocator, sourceCommands) &&
           RecordCopy(destination.d3d12.Get(), destination12.Get(), bufferDestination.Get(), footprints,
                      false, destinationAllocator, destinationCommands);
  }
};

bool Drain(ID3D12Fence* fence, UINT64 target) {
  if (!target || fence->GetCompletedValue() >= target) return true;
  HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  if (!event) return false;
  if (FAILED(fence->SetEventOnCompletion(target, event))) {
    CloseHandle(event);
    return false;
  }
  // A pending SetEventOnCompletion can still signal this handle. The helper
  // releases it when the process exits if the driver never completes the work.
  if (WaitForSingleObject(event, 500) != WAIT_OBJECT_0) return false;
  CloseHandle(event);
  return true;
}

} // namespace

struct AdapterBridge::Resources {
  Adapter source, destination;
  ComPtr<ID3D12Fence> sourceShared, destinationShared;
  std::array<std::shared_ptr<Slot>, slotCount> slots;
  UINT64 next = 0, sourceSubmitted = 0, destinationSubmitted = 0;
  UINT width = 0, height = 0;

  bool IsDrained() const {
    return Drain(destination.localFence.Get(), destinationSubmitted) && Drain(sourceShared.Get(), sourceSubmitted);
  }

  bool Open(ID3D11Device* sourceDevice, ID3D11Device* destinationDevice, UINT w, UINT h, const char*& failure) {
    width = w;
    height = h;
    failure = "D3D11/D3D12 device, COPY queue or local fence";
    if (!source.Open(sourceDevice) || !destination.Open(destinationDevice)) return false;
    failure = "D3D12 cross-adapter fence";
    if (FAILED(source.d3d12->CreateFence(0, D3D12_FENCE_FLAG_SHARED | D3D12_FENCE_FLAG_SHARED_CROSS_ADAPTER,
                                       IID_PPV_ARGS(&sourceShared))) ||
        !Share(source.d3d12.Get(), sourceShared.Get(), destination.d3d12.Get(), [this](auto* device, HANDLE handle) {
          return device->OpenSharedHandle(handle, IID_PPV_ARGS(&destinationShared));
        })) return false;

    // D3D12 row-major cross-adapter textures exclude YUV. The two NV12 planes
    // therefore use their native copy footprints in a shared linear buffer.
    failure = "compatible NV12 plane layouts";
    const auto texture = Nv12Texture(width, height);
    Footprints sourceLayout{}, destinationLayout{};
    UINT64 sourceBytes = 0, destinationBytes = 0;
    source.d3d12->GetCopyableFootprints(&texture, 0, planeCount, 0, sourceLayout.data(), nullptr, nullptr, &sourceBytes);
    destination.d3d12->GetCopyableFootprints(&texture, 0, planeCount, 0, destinationLayout.data(), nullptr, nullptr,
                                           &destinationBytes);
    if (!sourceBytes || sourceBytes == UINT64_MAX || sourceBytes != destinationBytes ||
        !SameFootprints(sourceLayout, destinationLayout)) return false;

    D3D12_RESOURCE_DESC buffer{};
    buffer.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    buffer.Width = sourceBytes;
    buffer.Height = buffer.DepthOrArraySize = buffer.MipLevels = 1;
    buffer.SampleDesc.Count = 1;
    buffer.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    buffer.Flags = D3D12_RESOURCE_FLAG_ALLOW_CROSS_ADAPTER;
    const auto sourceAllocation = source.d3d12->GetResourceAllocationInfo(0, 1, &buffer);
    const auto destinationAllocation = destination.d3d12->GetResourceAllocationInfo(0, 1, &buffer);
    D3D12_HEAP_DESC heap{};
    heap.SizeInBytes = std::max(sourceAllocation.SizeInBytes, destinationAllocation.SizeInBytes);
    heap.Alignment = std::max(sourceAllocation.Alignment, destinationAllocation.Alignment);
    heap.Properties = LocalMemory();
    heap.Flags = sharedHeapFlags;
    if (heap.SizeInBytes == UINT64_MAX) return false;

    for (auto& slot : slots) {
      slot = std::make_shared<Slot>();
      if (!slot->Create(source, destination, texture, buffer, heap, sourceLayout, failure)) return false;
    }
    return true;
  }
};

AdapterBridge::AdapterBridge(std::unique_ptr<Resources> state) : state_(std::move(state)) {}
AdapterBridge::~AdapterBridge() {
  // Command allocators and shared heaps must outlive outstanding commands.
  // In this per-viewer process a broken driver's one bounded ring is reclaimed
  // at process exit if its fences cannot be drained.
  if (!state_->IsDrained()) state_.release();
}

std::unique_ptr<AdapterBridge> AdapterBridge::Create(ID3D11Device* source, ID3D11Device* destination, UINT width, UINT height,
                                                      const char** failure) {
  const char* reason = "invalid devices or dimensions";
  auto state = std::make_unique<Resources>();
  if (!source || !destination || width < 2 || height < 2 || width % 2 || height % 2 ||
      !state->Open(source, destination, width, height, reason)) {
    if (failure) *failure = reason;
    return {};
  }
  if (failure) *failure = nullptr;
  return std::unique_ptr<AdapterBridge>(new AdapterBridge(std::move(state)));
}

AdapterBridge::Result AdapterBridge::Transfer(ID3D11Texture2D* input, UINT subresource, Frame& output) {
  if (!input) return Result::Failed;
  auto& state = *state_;
  const auto completed = state.destination.localFence->GetCompletedValue();
  if (completed == UINT64_MAX || FAILED(state.source.d3d12->GetDeviceRemovedReason()) ||
      FAILED(state.destination.d3d12->GetDeviceRemovedReason())) return Result::Failed;
  const auto now = Clock::now();
  auto free = state.slots.end();
  for (auto slot = state.slots.begin(); slot != state.slots.end(); ++slot) {
    if ((*slot)->completion > completed && now - (*slot)->submitted > std::chrono::milliseconds(500)) return Result::Failed;
    if (free == state.slots.end() && (*slot)->completion <= completed && slot->use_count() == 1) free = slot;
  }
  if (free == state.slots.end()) return Result::Busy;

  auto& slot = **free;
  const auto serial = ++state.next;
  const D3D11_BOX bounds{0, 0, 0, state.width, state.height, 1};
  state.source.context->CopySubresourceRegion(slot.source11.Get(), 0, 0, 0, 0, input, subresource, &bounds);
  if (FAILED(state.source.context->Signal(state.source.importedFence.Get(), serial))) return Result::Failed;
  // Flush queues work for the GPU without waiting on the CPU.
  state.source.context->Flush();
  if (FAILED(state.source.copyQueue->Wait(state.source.localFence.Get(), serial))) return Result::Failed;
  ID3D12CommandList* sourceCommands[] = {slot.sourceCommands.Get()};
  state.sourceSubmitted = serial;
  state.source.copyQueue->ExecuteCommandLists(1, sourceCommands);
  if (FAILED(state.source.copyQueue->Signal(state.sourceShared.Get(), serial))) return Result::Failed;

  if (FAILED(state.destination.copyQueue->Wait(state.destinationShared.Get(), serial))) return Result::Failed;
  ID3D12CommandList* destinationCommands[] = {slot.destinationCommands.Get()};
  state.destinationSubmitted = serial;
  state.destination.copyQueue->ExecuteCommandLists(1, destinationCommands);
  if (FAILED(state.destination.copyQueue->Signal(state.destination.localFence.Get(), serial))) return Result::Failed;
  slot.completion = serial;
  slot.submitted = now;
  output = {slot.destination11.Get(), *free, serial};
  return Result::Ready;
}

AdapterBridge::Result AdapterBridge::Complete(const Frame& frame) {
  auto& destination = state_->destination;
  const auto completed = destination.localFence->GetCompletedValue();
  if (completed == UINT64_MAX) return Result::Failed;
  if (completed < frame.completion) return Result::Busy;
  // Never put an unsignaled wait on the context that also runs NVENC and
  // staging fallback. This preserves GPU ordering on successful transfers.
  if (FAILED(destination.context->Wait(destination.importedFence.Get(), frame.completion))) return Result::Failed;
  destination.context->Flush();
  return Result::Ready;
}

}  // namespace Babagan
