#pragma once

#include <d3d11_4.h>
#include <memory>

namespace Babagan {

// Transfers an already-converted NV12 texture between the caller's D3D11 devices.
// The caller serializes access to their immediate contexts during Transfer().
class AdapterBridge {
public:
  enum class Result { Ready, Busy, Failed };
  static constexpr size_t slotCount = 3;

  struct Frame {
    ID3D11Texture2D* texture = nullptr;
    std::shared_ptr<void> lease;
    UINT64 completion = 0;
  };

  static std::unique_ptr<AdapterBridge> Create(ID3D11Device* source, ID3D11Device* destination,
                                               UINT width, UINT height, const char** failure = nullptr);
  ~AdapterBridge();
  Result Transfer(ID3D11Texture2D* input, UINT subresource, Frame& output);
  Result Complete(const Frame& frame);

private:
  struct Resources;
  explicit AdapterBridge(std::unique_ptr<Resources> state);
  std::unique_ptr<Resources> state_;
};

}  // namespace Babagan
