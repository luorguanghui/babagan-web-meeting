#pragma once

#include <windows.h>
#include <bcrypt.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_2.h>
#include <sddl.h>
#include <wrl/client.h>

#include <array>
#include <cstdint>
#include <cstdio>
#include <string>
#include <utility>
#include <vector>

#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "d3dcompiler.lib")

// The capture process owns these surfaces. Only the SID authenticated on the
// private Agent pipe can open the randomly named texture, with read access.
class SecureDesktopTexture {
 public:
  ~SecureDesktopTexture() { Reset(); }
  SecureDesktopTexture() = default;
  SecureDesktopTexture(const SecureDesktopTexture&) = delete;
  SecureDesktopTexture& operator=(const SecureDesktopTexture&) = delete;

  void Reset() {
    if (handle_) CloseHandle(handle_);
    handle_ = nullptr;
    name_.clear();
    base_.Reset();
    baseView_.Reset();
    output_.Reset();
    outputView_.Reset();
    mutex_.Reset();
    pointer_.Reset();
    pointerType_ = pointerWidth_ = pointerHeight_ = 0;
    width_ = height_ = 0;
    ready_ = dirty_ = false;
  }

  const std::string& Name() const { return name_; }
  bool Ready() const { return ready_; }

  bool UpdateDesktop(ID3D11Device* device, ID3D11DeviceContext* context,
                     ID3D11Texture2D* texture, const D3D11_TEXTURE2D_DESC& desc,
                     const std::wstring& userSid) {
    if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM || desc.SampleDesc.Count != 1 ||
        desc.Width < 2 || desc.Height < 2 || desc.Width > 8192 || desc.Height > 8192) return false;
    if (device != device_.Get()) {
      Reset();
      vertex_.Reset();
      pixel_.Reset();
      constants_.Reset();
      device_ = device;
    }
    if (!base_ || width_ != desc.Width || height_ != desc.Height) {
      Reset();
      if (!CreateSurfaces(desc.Width, desc.Height, userSid)) {
        Reset();
        return false;
      }
    }
    context->CopySubresourceRegion(base_.Get(), 0, 0, 0, 0, texture, 0, nullptr);
    dirty_ = true;
    return true;
  }

  bool UpdatePointer(const DXGI_OUTDUPL_POINTER_SHAPE_INFO& info, const std::vector<uint8_t>& shape) {
    pointer_.Reset();
    pointerType_ = pointerWidth_ = pointerHeight_ = 0;
    dirty_ = true;
    if (shape.empty()) return true;
    const bool monochrome = info.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME;
    const UINT height = monochrome ? info.Height / 2 : info.Height;
    if (!info.Width || !height || info.Width > 512 || height > 512 ||
        info.Pitch < (monochrome ? (info.Width + 7) / 8 : info.Width * 4) ||
        static_cast<uint64_t>(info.Pitch) * info.Height > shape.size()) return false;
    if (!monochrome && info.Type != DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR &&
        info.Type != DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) return false;

    std::vector<uint8_t> decoded;
    const uint8_t* pixels = shape.data();
    UINT pitch = info.Pitch;
    if (monochrome) {
      pitch = info.Width * 4;
      decoded.resize(static_cast<size_t>(pitch) * height);
      for (UINT y = 0; y < height; ++y) {
        const auto* andRow = pixels + static_cast<size_t>(y) * info.Pitch;
        const auto* xorRow = pixels + static_cast<size_t>(y + height) * info.Pitch;
        auto* row = decoded.data() + static_cast<size_t>(y) * pitch;
        for (UINT x = 0; x < info.Width; ++x) {
          const uint8_t bit = static_cast<uint8_t>(0x80u >> (x & 7));
          const uint8_t color = (xorRow[x / 8] & bit) ? 255 : 0;
          row[x * 4] = row[x * 4 + 1] = row[x * 4 + 2] = color;
          row[x * 4 + 3] = (andRow[x / 8] & bit) ? 255 : 0;
        }
      }
      pixels = decoded.data();
    }

    auto desc = TextureDesc(info.Width, height, D3D11_BIND_SHADER_RESOURCE);
    desc.Usage = D3D11_USAGE_IMMUTABLE;
    D3D11_SUBRESOURCE_DATA data{pixels, pitch, 0};
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
    if (FAILED(device_->CreateTexture2D(&desc, &data, &texture)) ||
        FAILED(device_->CreateShaderResourceView(texture.Get(), nullptr, &pointer_))) return false;
    pointerType_ = info.Type;
    pointerWidth_ = info.Width;
    pointerHeight_ = height;
    return true;
  }

  bool Present(ID3D11DeviceContext* context, bool visible, int x, int y) {
    if (!base_) return false;
    const PointerConstants next{x, y, pointerWidth_, pointerHeight_, visible && pointer_ ? pointerType_ : 0};
    if (!dirty_ && ready_ && next.x == drawn_.x && next.y == drawn_.y && next.type == drawn_.type) return true;
    const HRESULT acquired = mutex_->AcquireSync(0, 0);
    if (acquired == WAIT_TIMEOUT) return true; // Keep the last complete frame while an importer copies it.
    if (acquired != S_OK) return false;
    context->UpdateSubresource(constants_.Get(), 0, nullptr, &next, 0, 0);
    ID3D11RenderTargetView* output = outputView_.Get();
    context->OMSetRenderTargets(1, &output, nullptr);
    const D3D11_VIEWPORT viewport{0, 0, static_cast<float>(width_), static_cast<float>(height_), 0, 1};
    context->RSSetViewports(1, &viewport);
    context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    context->VSSetShader(vertex_.Get(), nullptr, 0);
    context->PSSetShader(pixel_.Get(), nullptr, 0);
    ID3D11ShaderResourceView* views[]{baseView_.Get(), pointer_.Get()};
    context->PSSetShaderResources(0, 2, views);
    ID3D11Buffer* constants = constants_.Get();
    context->PSSetConstantBuffers(0, 1, &constants);
    context->Draw(3, 0);
    ID3D11ShaderResourceView* empty[]{nullptr, nullptr};
    context->PSSetShaderResources(0, 2, empty);
    context->OMSetRenderTargets(0, nullptr, nullptr);
    context->Flush();
    if (FAILED(mutex_->ReleaseSync(0))) return false;
    drawn_ = next;
    dirty_ = false;
    ready_ = true;
    return true;
  }

 private:
  struct PointerConstants {
    int x = 0, y = 0;
    UINT width = 0, height = 0, type = 0;
    UINT padding[3]{};
  };

  static D3D11_TEXTURE2D_DESC TextureDesc(UINT width, UINT height, UINT bind) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.BindFlags = bind;
    return desc;
  }

  bool CreateSurfaces(UINT width, UINT height, const std::wstring& userSid) {
    if (!CreateShaders()) return false;
    auto desc = TextureDesc(width, height, D3D11_BIND_SHADER_RESOURCE);
    if (FAILED(device_->CreateTexture2D(&desc, nullptr, &base_)) ||
        FAILED(device_->CreateShaderResourceView(base_.Get(), nullptr, &baseView_))) return false;
    desc.BindFlags = D3D11_BIND_RENDER_TARGET;
    desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
    if (FAILED(device_->CreateTexture2D(&desc, nullptr, &output_)) ||
        FAILED(device_->CreateRenderTargetView(output_.Get(), nullptr, &outputView_)) ||
        FAILED(output_.As(&mutex_))) return false;
    Microsoft::WRL::ComPtr<IDXGIResource1> resource;
    if (FAILED(output_.As(&resource)) || !Share(resource.Get(), userSid)) return false;
    width_ = width;
    height_ = height;
    return true;
  }

  bool Share(IDXGIResource1* resource, const std::wstring& userSid) {
    // SID text comes from the Agent, never from the capture request. Check the
    // alphabet as well before adding it to the security descriptor.
    if (!userSid.starts_with(L"S-1-") || userSid.find_first_not_of(L"0123456789-", 4) != std::wstring::npos) return false;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const auto sddl = L"D:P(A;;GA;;;SY)(A;;GR;;;" + userSid + L")";
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) return false;
    SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor, FALSE};
    std::array<uint8_t, 16> nonce{};
    if (BCryptGenRandom(nullptr, nonce.data(), static_cast<ULONG>(nonce.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
      LocalFree(descriptor);
      return false;
    }
    std::string name = "Local\\BabaganSecureTexture.";
    for (const auto byte : nonce) {
      constexpr char hex[] = "0123456789abcdef";
      name.push_back(hex[byte >> 4]);
      name.push_back(hex[byte & 15]);
    }
    const std::wstring wideName(name.begin(), name.end());
    const HRESULT hr = resource->CreateSharedHandle(&attributes, DXGI_SHARED_RESOURCE_READ, wideName.c_str(), &handle_);
    LocalFree(descriptor);
    if (FAILED(hr)) return false;
    name_ = std::move(name);
    return true;
  }

  bool CreateShaders() {
    if (vertex_ && pixel_ && constants_) return true;
    // The desktop and cursor use the same BGRA semantics as the CPU fallback.
    static constexpr char code[] = R"hlsl(
      Texture2D<float4> desktop : register(t0);
      Texture2D<float4> pointerImage : register(t1);
      cbuffer Pointer : register(b0) { int2 origin; uint2 size; uint kind; };
      float4 Vertex(uint id : SV_VertexID) : SV_Position {
        float2 p = float2((id << 1) & 2, id & 2);
        return float4(p.x * 2 - 1, 1 - p.y * 2, 0, 1);
      }
      float4 Pixel(float4 position : SV_Position) : SV_Target {
        int2 location = int2(position.xy);
        float3 desktopColor = desktop.Load(int3(location, 0)).rgb;
        int2 pixelOffset = location - origin;
        if (kind == 0 || any(pixelOffset < 0) || any(pixelOffset >= int2(size))) return float4(desktopColor, 1);
        float4 cursor = pointerImage.Load(int3(pixelOffset, 0));
        if (kind == 2) return float4(lerp(desktopColor, cursor.rgb, cursor.a), 1);
        uint3 back = uint3(round(desktopColor * 255));
        uint3 front = uint3(round(cursor.rgb * 255));
        if (kind == 1) front = (back & (cursor.a > 0 ? 255u : 0u)) ^ front;
        else if (cursor.a > 0) front ^= back;
        return float4(float3(front) / 255.0, 1);
      }
    )hlsl";
    Microsoft::WRL::ComPtr<ID3DBlob> vs, ps, errors;
    if (FAILED(D3DCompile(code, sizeof(code) - 1, nullptr, nullptr, nullptr, "Vertex", "vs_4_0", 0, 0, &vs, &errors)) ||
        FAILED(D3DCompile(code, sizeof(code) - 1, nullptr, nullptr, nullptr, "Pixel", "ps_4_0", 0, 0, &ps, &errors))) {
      if (errors) std::fprintf(stderr, "Secure texture shader: %s\n", static_cast<const char*>(errors->GetBufferPointer()));
      return false;
    }
    if (FAILED(device_->CreateVertexShader(vs->GetBufferPointer(), vs->GetBufferSize(), nullptr, &vertex_)) ||
        FAILED(device_->CreatePixelShader(ps->GetBufferPointer(), ps->GetBufferSize(), nullptr, &pixel_))) return false;
    D3D11_BUFFER_DESC desc{};
    desc.ByteWidth = sizeof(PointerConstants);
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    return SUCCEEDED(device_->CreateBuffer(&desc, nullptr, &constants_));
  }

  Microsoft::WRL::ComPtr<ID3D11Device> device_;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> base_, output_;
  Microsoft::WRL::ComPtr<ID3D11ShaderResourceView> baseView_, pointer_;
  Microsoft::WRL::ComPtr<ID3D11RenderTargetView> outputView_;
  Microsoft::WRL::ComPtr<IDXGIKeyedMutex> mutex_;
  Microsoft::WRL::ComPtr<ID3D11VertexShader> vertex_;
  Microsoft::WRL::ComPtr<ID3D11PixelShader> pixel_;
  Microsoft::WRL::ComPtr<ID3D11Buffer> constants_;
  HANDLE handle_ = nullptr;
  std::string name_;
  UINT width_ = 0, height_ = 0, pointerWidth_ = 0, pointerHeight_ = 0, pointerType_ = 0;
  bool ready_ = false, dirty_ = false;
  PointerConstants drawn_{};
};
