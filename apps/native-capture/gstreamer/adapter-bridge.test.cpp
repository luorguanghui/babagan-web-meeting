#include "adapter-bridge.h"

#include <dxgi.h>
#include <wrl/client.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;

int main() {
  constexpr UINT width = 320, height = 180;
  std::vector<BYTE> pattern(width * height * 3 / 2);
  for (size_t i = 0; i < pattern.size(); ++i) pattern[i] = static_cast<BYTE>((i * 3 + i / width) % 251);

  ComPtr<ID3D11Device> source, destination;
  ComPtr<ID3D11DeviceContext> context;
  if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0,
                               D3D11_SDK_VERSION, &source, nullptr, nullptr)) ||
      FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0,
                               D3D11_SDK_VERSION, &destination, nullptr, &context))) {
    std::puts("A hardware D3D11 device is unavailable for this test");
    return 77;
  }
  const char* failure = nullptr;
  auto bridge = Babagan::AdapterBridge::Create(source.Get(), destination.Get(), width, height, &failure);
  if (!bridge) {
    std::printf("Shared NV12 DMA is unavailable: %s\n", failure);
    return 77;
  }

  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = width;
  desc.Height = height;
  desc.Format = DXGI_FORMAT_NV12;
  desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
  D3D11_SUBRESOURCE_DATA data{pattern.data(), width, 0};
  ComPtr<ID3D11Texture2D> input;
  if (FAILED(source->CreateTexture2D(&desc, &data, &input))) return 2;
  desc.Usage = D3D11_USAGE_STAGING;
  desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
  ComPtr<ID3D11Texture2D> readback;
  if (FAILED(destination->CreateTexture2D(&desc, nullptr, &readback))) return 3;

  std::vector<Babagan::AdapterBridge::Frame> held;
  for (size_t i = 0; i < Babagan::AdapterBridge::slotCount; ++i) {
    Babagan::AdapterBridge::Frame output;
    if (bridge->Transfer(input.Get(), 0, output) != Babagan::AdapterBridge::Result::Ready) return 4;
    held.push_back(std::move(output));
  }
  Babagan::AdapterBridge::Frame latest;
  if (bridge->Transfer(input.Get(), 0, latest) != Babagan::AdapterBridge::Result::Busy) return 5;

  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
  auto completion = bridge->Complete(held.front());
  while (completion == Babagan::AdapterBridge::Result::Busy && std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
    completion = bridge->Complete(held.front());
  }
  if (completion != Babagan::AdapterBridge::Result::Ready) return 6;
  context->CopyResource(readback.Get(), held.front().texture);
  D3D11_MAPPED_SUBRESOURCE mapping{};
  HRESULT read = DXGI_ERROR_WAS_STILL_DRAWING;
  while (read == DXGI_ERROR_WAS_STILL_DRAWING && std::chrono::steady_clock::now() < deadline) {
    context->Flush();
    read = context->Map(readback.Get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &mapping);
    if (read == DXGI_ERROR_WAS_STILL_DRAWING) std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  if (FAILED(read)) return 7;
  bool pixelsMatch = true;
  for (UINT row = 0; row < height * 3 / 2; ++row) {
    const auto* actual = static_cast<const BYTE*>(mapping.pData) + row * mapping.RowPitch;
    pixelsMatch &= std::equal(actual, actual + width, pattern.data() + row * width);
  }
  context->Unmap(readback.Get(), 0);
  if (!pixelsMatch) return 8;
  held.clear();
  while (std::chrono::steady_clock::now() < deadline) {
    const auto result = bridge->Transfer(input.Get(), 0, latest);
    if (result == Babagan::AdapterBridge::Result::Ready) {
      std::puts("Shared NV12 DMA preserved both planes and respected buffer ownership");
      return 0;
    }
    if (result == Babagan::AdapterBridge::Result::Failed) break;
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  return 9;
}
