#include <gst/d3d11/gstd3d11.h>
#include <d3d11.h>
#include <wrl/client.h>
#include <chrono>
#include <mutex>
#include "frame-change-shader.h"

namespace {
using Microsoft::WRL::ComPtr;

// One outstanding comparison per viewer. Capture starts the comparison before
// colour conversion. The encoder may use it only for that exact pair of PTS.
// Never block on a GPU readback. On the idle path the result may still be
// finishing when conversion submits its work, so bound the polling budget.
struct FrameChange {
  std::mutex mutex;
  GstD3D11Device* device = nullptr;
  UINT width = 0, height = 0, next = 0;
  GstClockTime previous = GST_CLOCK_TIME_NONE, current = GST_CLOCK_TIME_NONE;
  ComPtr<ID3D11Texture2D> frames[2];
  ComPtr<ID3D11CommandList> compare;
  ComPtr<ID3D11Buffer> readback;

  ~FrameChange() { gst_clear_object(&device); }

  bool Initialize(GstD3D11Device* owner, const D3D11_TEXTURE2D_DESC& src) {
    auto* d3d = gst_d3d11_device_get_device_handle(owner);
    ComPtr<ID3D11DeviceContext> record;
    ComPtr<ID3D11ComputeShader> shader;
    if (FAILED(d3d->CreateDeferredContext(0, &record)) ||
        FAILED(d3d->CreateComputeShader(frameChangeShader, sizeof(frameChangeShader), nullptr, &shader)))
      return false;
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = src.Width;
    desc.Height = src.Height;
    desc.Format = src.Format;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    ComPtr<ID3D11ShaderResourceView> views[2];
    for (UINT i = 0; i < 2; ++i) {
      if (FAILED(d3d->CreateTexture2D(&desc, nullptr, &frames[i])) ||
          FAILED(d3d->CreateShaderResourceView(frames[i].Get(), nullptr, &views[i]))) return false;
    }
    D3D11_BUFFER_DESC word{};
    word.ByteWidth = sizeof(UINT);
    word.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
    ComPtr<ID3D11Buffer> flag;
    ComPtr<ID3D11UnorderedAccessView> output;
    D3D11_UNORDERED_ACCESS_VIEW_DESC uav{};
    uav.Format = DXGI_FORMAT_R32_UINT;
    uav.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
    uav.Buffer.NumElements = 1;
    if (FAILED(d3d->CreateBuffer(&word, nullptr, &flag)) ||
        FAILED(d3d->CreateUnorderedAccessView(flag.Get(), &uav, &output))) return false;
    word.BindFlags = 0;
    word.Usage = D3D11_USAGE_STAGING;
    word.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (FAILED(d3d->CreateBuffer(&word, nullptr, &readback))) return false;
    const UINT clear[4]{};
    ID3D11ShaderResourceView* inputs[] = {views[0].Get(), views[1].Get()};
    record->ClearUnorderedAccessViewUint(output.Get(), clear);
    record->CSSetShader(shader.Get(), nullptr, 0);
    record->CSSetShaderResources(0, 2, inputs);
    record->CSSetUnorderedAccessViews(0, 1, output.GetAddressOf(), nullptr);
    record->Dispatch((desc.Width + 15) / 16, (desc.Height + 15) / 16, 1);
    record->CopyResource(readback.Get(), flag.Get());
    if (FAILED(record->FinishCommandList(FALSE, &compare))) return false;
    width = desc.Width;
    height = desc.Height;
    device = GST_D3D11_DEVICE(gst_object_ref(owner));
    return true;
  }

  bool Submit(GstMemory* memory, GstClockTime pts) {
    std::unique_lock guard(mutex, std::try_to_lock);
    if (!guard) return true; // The mismatched timestamps make the next poll fail open.
    if (!memory || !gst_is_d3d11_memory(memory)) return false;
    auto* mem = GST_D3D11_MEMORY_CAST(memory);
    D3D11_TEXTURE2D_DESC desc{};
    if (!gst_d3d11_memory_get_texture_desc(mem, &desc) ||
        desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM || desc.SampleDesc.Count != 1 ||
        desc.MipLevels != 1 || UINT64(desc.Width) * desc.Height > 8294400) return false;
    if (!device && !Initialize(mem->device, desc)) return false;
    if (mem->device != device || width != desc.Width || height != desc.Height) return false;
    GstMapInfo map{};
    if (!gst_memory_map(memory, &map, static_cast<GstMapFlags>(GST_MAP_READ | GST_MAP_D3D11))) return false;
    previous = current;
    current = pts;
    gst_d3d11_device_lock(device);
    auto* ctx = gst_d3d11_device_get_device_context_handle(device);
    ctx->CopySubresourceRegion(frames[next].Get(), 0, 0, 0, 0, gst_d3d11_memory_get_resource_handle(mem),
                               gst_d3d11_memory_get_subresource_index(mem), nullptr);
    next ^= 1;
    if (GST_CLOCK_TIME_IS_VALID(previous)) {
      ctx->ExecuteCommandList(compare.Get(), TRUE);
      ctx->Flush();
    }
    gst_d3d11_device_unlock(device);
    gst_memory_unmap(memory, &map);
    return true;
  }

  int Poll(GstClockTime before, GstClockTime pts) {
    std::unique_lock guard(mutex, std::try_to_lock);
    if (!guard || !device || !GST_CLOCK_TIME_IS_VALID(previous) || before != previous ||
        pts != current || pts <= before) return -1;
    int result = -1;
    gst_d3d11_device_lock(device);
    auto* ctx = gst_d3d11_device_get_device_context_handle(device);
    D3D11_MAPPED_SUBRESOURCE data{};
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::microseconds(250);
    do {
      const HRESULT hr = ctx->Map(readback.Get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &data);
      if (hr == S_OK) {
        result = *static_cast<const UINT*>(data.pData) == 0 ? 1 : 0;
        ctx->Unmap(readback.Get(), 0);
        break;
      }
      if (hr != DXGI_ERROR_WAS_STILL_DRAWING) break;
      YieldProcessor();
    } while (std::chrono::steady_clock::now() < deadline);
    gst_d3d11_device_unlock(device);
    return result;
  }
};

struct GstBabaganFrameChange {
  GstElement parent;
  FrameChange* state;
};
struct GstBabaganFrameChangeClass { GstElementClass parent; };
G_DEFINE_TYPE(GstBabaganFrameChange, gst_babagan_frame_change, GST_TYPE_ELEMENT)

gboolean Submit(GstBabaganFrameChange* self, GstMemory* memory, guint64 pts, gpointer) {
  return self->state->Submit(memory, pts);
}
gint Poll(GstBabaganFrameChange* self, guint64 before, guint64 pts, gpointer) {
  return self->state->Poll(before, pts);
}
void Finalize(GObject* object) {
  delete reinterpret_cast<GstBabaganFrameChange*>(object)->state;
  G_OBJECT_CLASS(gst_babagan_frame_change_parent_class)->finalize(object);
}
void gst_babagan_frame_change_class_init(GstBabaganFrameChangeClass* klass) {
  G_OBJECT_CLASS(klass)->finalize = Finalize;
  gst_element_class_set_static_metadata(GST_ELEMENT_CLASS(klass), "Babagan frame change detector",
      "Video", "Checks D3D11 desktop frames for exact equality", "Babagan");
  const auto flags = static_cast<GSignalFlags>(G_SIGNAL_RUN_LAST | G_SIGNAL_ACTION);
  g_signal_new_class_handler("submit-frame", G_TYPE_FROM_CLASS(klass), flags, G_CALLBACK(Submit),
      nullptr, nullptr, g_cclosure_marshal_generic, G_TYPE_BOOLEAN, 2, GST_TYPE_MEMORY, G_TYPE_UINT64);
  g_signal_new_class_handler("poll-frame", G_TYPE_FROM_CLASS(klass), flags, G_CALLBACK(Poll),
      nullptr, nullptr, g_cclosure_marshal_generic, G_TYPE_INT, 2, G_TYPE_UINT64, G_TYPE_UINT64);
}
void gst_babagan_frame_change_init(GstBabaganFrameChange* self) { self->state = new FrameChange(); }
} // namespace

gboolean RegisterFrameChange(GstPlugin* plugin) {
  return gst_element_register(plugin, "babaganframechange", GST_RANK_NONE, gst_babagan_frame_change_get_type());
}
