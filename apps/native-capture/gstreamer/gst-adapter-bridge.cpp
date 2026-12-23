#include "adapter-bridge.h"

#include <gst/base/gstbasetransform.h>
#include <gst/d3d11/gstd3d11.h>
#include <gst/video/video.h>

#include <d3d11_1.h>
#include <dxgi1_2.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <deque>
#include <new>
#include <string>
#include <string_view>
#include <utility>

GST_DEBUG_CATEGORY_STATIC(adapter_bridge_debug);
#define GST_CAT_DEFAULT adapter_bridge_debug

gboolean RegisterFrameChange(GstPlugin* plugin);

namespace {

enum class Route { Pending, Dma, Staging };

struct PendingFrame {
  Babagan::AdapterBridge::Frame frame;
  GstClockTime pts, dts, duration;
  guint64 offset, offsetEnd;
  guint flags;

  PendingFrame(Babagan::AdapterBridge::Frame surface, GstBuffer* input)
    : frame(std::move(surface)), pts(GST_BUFFER_PTS(input)), dts(GST_BUFFER_DTS(input)),
      duration(GST_BUFFER_DURATION(input)), offset(GST_BUFFER_OFFSET(input)),
      offsetEnd(GST_BUFFER_OFFSET_END(input)), flags(GST_BUFFER_FLAGS(input)) {}

  void CopyTiming(GstBuffer* output) const {
    GST_BUFFER_PTS(output) = pts;
    GST_BUFFER_DTS(output) = dts;
    GST_BUFFER_DURATION(output) = duration;
    GST_BUFFER_OFFSET(output) = offset;
    GST_BUFFER_OFFSET_END(output) = offsetEnd;
    GST_BUFFER_FLAGS(output) |= flags;
  }
};

struct TransferState {
  GstD3D11Device* source = nullptr;
  GstD3D11Device* dmaSource = nullptr;
  GstD3D11Device* destination = nullptr;
  GstCaps* caps = nullptr;
  GstBufferPool* staging = nullptr;
  GstVideoInfo info{};
  std::unique_ptr<Babagan::AdapterBridge> dma;
  std::deque<PendingFrame> pending;
  std::atomic<Route> route{Route::Pending};
  gsize landingSize = 0;
  guint landingStride = 0;

  void Reset() {
    route.store(Route::Pending);
    pending.clear();
    dma.reset();
    gst_clear_object(&dmaSource);
    if (staging) gst_buffer_pool_set_active(staging, FALSE);
    gst_clear_object(&staging);
    gst_clear_caps(&caps);
  }

  ~TransferState() {
    Reset();
    gst_clear_object(&source);
    gst_clear_object(&destination);
  }
};

class DeviceLock {
public:
  explicit DeviceLock(GstD3D11Device* device) : device_(device) {
    if (device_) gst_d3d11_device_lock(device_);
  }
  ~DeviceLock() { if (device_) gst_d3d11_device_unlock(device_); }
  DeviceLock(const DeviceLock&) = delete;
  DeviceLock& operator=(const DeviceLock&) = delete;
private:
  GstD3D11Device* device_;
};

enum { PropZero, PropSource, PropDestination, PropRoute };

typedef struct _GstBabaganAdapterBridge {
  GstBaseTransform base;
  TransferState* state;
} GstBabaganAdapterBridge;

typedef struct _GstBabaganAdapterBridgeClass {
  GstBaseTransformClass parent;
} GstBabaganAdapterBridgeClass;

G_DEFINE_TYPE(GstBabaganAdapterBridge, gst_babagan_adapter_bridge, GST_TYPE_BASE_TRANSFORM)

constexpr char adapterCaps[] = "video/x-raw(memory:D3D11Memory),format=NV12,width=(int)[2,4096],height=(int)[2,4096]";
GstStaticPadTemplate sinkTemplate = GST_STATIC_PAD_TEMPLATE("sink", GST_PAD_SINK, GST_PAD_ALWAYS, GST_STATIC_CAPS(adapterCaps));
GstStaticPadTemplate sourceTemplate = GST_STATIC_PAD_TEMPLATE("src", GST_PAD_SRC, GST_PAD_ALWAYS, GST_STATIC_CAPS(adapterCaps));

TransferState& State(GstBaseTransform* transform) {
  return *reinterpret_cast<GstBabaganAdapterBridge*>(transform)->state;
}

void SetProperty(GObject* object, guint property, const GValue* value, GParamSpec* spec) {
  auto& state = State(GST_BASE_TRANSFORM(object));
  auto* device = static_cast<GstD3D11Device*>(g_value_get_object(value));
  if (property == PropSource) gst_object_replace(reinterpret_cast<GstObject**>(&state.source), GST_OBJECT(device));
  else if (property == PropDestination) gst_object_replace(reinterpret_cast<GstObject**>(&state.destination), GST_OBJECT(device));
  else G_OBJECT_WARN_INVALID_PROPERTY_ID(object, property, spec);
}

void GetProperty(GObject* object, guint property, GValue* value, GParamSpec* spec) {
  const auto& state = State(GST_BASE_TRANSFORM(object));
  if (property == PropSource) g_value_set_object(value, state.source);
  else if (property == PropDestination) g_value_set_object(value, state.destination);
  else if (property == PropRoute) {
    const Route route = state.route.load();
    g_value_set_static_string(value, route == Route::Dma ? "dma-buffer" : route == Route::Staging ? "staging" : "pending");
  } else G_OBJECT_WARN_INVALID_PROPERTY_ID(object, property, spec);
}

bool LandingLayout(TransferState& state) {
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = GST_VIDEO_INFO_WIDTH(&state.info);
  desc.Height = GST_VIDEO_INFO_HEIGHT(&state.info);
  desc.Format = DXGI_FORMAT_NV12;
  desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
  desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED | D3D11_RESOURCE_MISC_SHARED_NTHANDLE;
  GstMemory* reference = gst_d3d11_allocator_alloc(nullptr, state.destination, &desc);
  if (!reference) return false;
  // The allocator measures the device's mapped pitch using an empty dummy
  // texture once at setup. Streaming frames never enter a CPU map in DMA mode.
  const bool hasStride = gst_d3d11_memory_get_resource_stride(GST_D3D11_MEMORY_CAST(reference), &state.landingStride);
  state.landingSize = gst_memory_get_sizes(reference, nullptr, nullptr);
  gst_memory_unref(reference);
  return hasStride && state.landingSize;
}

gboolean SetCaps(GstBaseTransform* transform, GstCaps* input, GstCaps* output) {
  auto& state = State(transform);
  if (!gst_caps_is_equal(input, output) || !state.source || !state.destination) return FALSE;
  if (state.caps && gst_caps_is_equal(state.caps, output)) return TRUE;
  state.Reset();
  if (!gst_video_info_from_caps(&state.info, output) || GST_VIDEO_INFO_FORMAT(&state.info) != GST_VIDEO_FORMAT_NV12) return FALSE;
  state.caps = gst_caps_ref(output);
  return TRUE;
}

gboolean ProposeAllocation(GstBaseTransform*, GstQuery*, GstQuery* request) {
  // An allocation pool offered by the downstream encoder belongs to a
  // different adapter. Leave upstream allocation on its own device.
  gst_query_add_allocation_meta(request, GST_VIDEO_META_API_TYPE, nullptr);
  return TRUE;
}

GstFlowReturn CopyStaged(TransferState& state, GstBuffer* input, GstBuffer** output) {
  if (!state.staging) {
    state.staging = gst_d3d11_buffer_pool_new(state.destination);
    GstStructure* config = gst_buffer_pool_get_config(state.staging);
    gst_buffer_pool_config_set_params(config, state.caps, static_cast<guint>(GST_VIDEO_INFO_SIZE(&state.info)), 0, 4);
    gst_buffer_pool_config_add_option(config, GST_BUFFER_POOL_OPTION_VIDEO_META);
    if (!gst_buffer_pool_set_config(state.staging, config) || !gst_buffer_pool_set_active(state.staging, TRUE)) return GST_FLOW_ERROR;
  }
  GstBufferPoolAcquireParams request{};
  request.flags = GST_BUFFER_POOL_ACQUIRE_FLAG_DONTWAIT;
  GstBuffer* result = nullptr;
  GstFlowReturn flow = gst_buffer_pool_acquire_buffer(state.staging, &result, &request);
  if (flow != GST_FLOW_OK) return flow == GST_FLOW_EOS ? GST_BASE_TRANSFORM_FLOW_DROPPED : flow;

  GstVideoFrame source{}, destination{};
  bool copied = false;
  if (gst_video_frame_map(&source, &state.info, input, GST_MAP_READ)) {
    if (gst_video_frame_map(&destination, &state.info, result, GST_MAP_WRITE)) {
      copied = gst_video_frame_copy(&destination, &source);
      gst_video_frame_unmap(&destination);
    }
    gst_video_frame_unmap(&source);
  }
  if (!copied) {
    gst_buffer_unref(result);
    return GST_FLOW_ERROR;
  }
  *output = result;
  return GST_FLOW_OK;
}

GstD3D11Memory* Nv12Memory(const TransferState& state, GstBuffer* input) {
  if (gst_buffer_n_memory(input) != 1) return nullptr;
  GstMemory* memory = gst_buffer_peek_memory(input, 0);
  if (!gst_is_d3d11_memory(memory)) return nullptr;
  auto* texture = GST_D3D11_MEMORY_CAST(memory);
  D3D11_TEXTURE2D_DESC desc{};
  if (!gst_d3d11_memory_get_texture_desc(texture, &desc) ||
      desc.Format != DXGI_FORMAT_NV12 || desc.Width < static_cast<UINT>(GST_VIDEO_INFO_WIDTH(&state.info)) ||
      desc.Height < static_cast<UINT>(GST_VIDEO_INFO_HEIGHT(&state.info))) return nullptr;
  return texture;
}

void OpenDma(GstBaseTransform* transform, TransferState& state, GstD3D11Memory* texture) {
  const char* failure = "a native NV12 texture on the capture adapter";
  if (texture) {
    gint64 expectedLuid = 0, actualLuid = 0;
    g_object_get(state.source, "adapter-luid", &expectedLuid, nullptr);
    g_object_get(texture->device, "adapter-luid", &actualLuid, nullptr);
    if (actualLuid == expectedLuid) {
      failure = "D3D11 landing texture layout";
      if (LandingLayout(state)) {
        try {
          // GStreamer can adopt a different device instance on the same
          // adapter. Bind the D3D11 context to the actual incoming texture.
          state.dma = Babagan::AdapterBridge::Create(gst_d3d11_device_get_device_handle(texture->device),
              gst_d3d11_device_get_device_handle(state.destination), GST_VIDEO_INFO_WIDTH(&state.info),
              GST_VIDEO_INFO_HEIGHT(&state.info), &failure);
          if (state.dma) state.dmaSource = GST_D3D11_DEVICE(gst_object_ref(texture->device));
        } catch (const std::bad_alloc&) {
          failure = "D3D12 bridge memory allocation";
        }
      }
    }
  }
  state.route.store(state.dma ? Route::Dma : Route::Staging);
  if (!state.dma) GST_INFO_OBJECT(transform, "Cross-adapter DMA unavailable at %s; using NV12 staging", failure);
}

Babagan::AdapterBridge::Result Transfer(TransferState& state, GstD3D11Memory* texture, Babagan::AdapterBridge::Frame& landing) {
  if (!texture || texture->device != state.dmaSource) return Babagan::AdapterBridge::Result::Failed;
  DeviceLock sourceLock(state.dmaSource);
  DeviceLock destinationLock(state.dmaSource != state.destination ? state.destination : nullptr);
  auto* resource = static_cast<ID3D11Texture2D*>(gst_d3d11_memory_get_resource_handle(texture));
  return state.dma->Transfer(resource, gst_d3d11_memory_get_subresource_index(texture), landing);
}

GstBuffer* WrapLanding(TransferState& state, Babagan::AdapterBridge::Frame frame) {
  auto* lease = new (std::nothrow) std::shared_ptr<void>(std::move(frame.lease));
  if (!lease) return nullptr;
  GstMemory* memory = gst_d3d11_allocator_alloc_wrapped(nullptr, state.destination, frame.texture, state.landingSize,
      lease, [](gpointer value) { delete static_cast<std::shared_ptr<void>*>(value); });
  if (!memory) {
    delete lease;
    return nullptr;
  }
  GstBuffer* result = gst_buffer_new();
  gst_buffer_append_memory(result, memory);
  const auto height = GST_VIDEO_INFO_HEIGHT(&state.info);
  gsize offsets[GST_VIDEO_MAX_PLANES] = {0, static_cast<gsize>(state.landingStride) * height};
  gint strides[GST_VIDEO_MAX_PLANES] = {static_cast<gint>(state.landingStride), static_cast<gint>(state.landingStride)};
  gst_buffer_add_video_meta_full(result, GST_VIDEO_FRAME_FLAG_NONE, GST_VIDEO_FORMAT_NV12,
      GST_VIDEO_INFO_WIDTH(&state.info), height, 2, offsets, strides);
  return result;
}

GstFlowReturn Prepare(GstBaseTransform* transform, GstBuffer* input, GstBuffer** output) {
  auto& state = State(transform);
  if (state.route.load() == Route::Pending) OpenDma(transform, state, Nv12Memory(state, input));
  if (state.route.load() == Route::Dma) {
    using Result = Babagan::AdapterBridge::Result;
    const GstClockTime nextPts = GST_BUFFER_PTS(input);
    if (!state.pending.empty() && GST_CLOCK_TIME_IS_VALID(nextPts) && GST_CLOCK_TIME_IS_VALID(state.pending.front().pts) &&
        nextPts > state.pending.front().pts && nextPts - state.pending.front().pts > GST_SECOND / 4) {
      state.pending.clear();
    }
    Babagan::AdapterBridge::Frame frame;
    auto result = Transfer(state, Nv12Memory(state, input), frame);
    if (result == Result::Ready) {
      try { state.pending.emplace_back(std::move(frame), input); }
      catch (const std::bad_alloc&) { result = Result::Failed; }
    }
    if (result != Result::Failed) {
      if (state.pending.empty()) return GST_BASE_TRANSFORM_FLOW_DROPPED;
      auto& next = state.pending.front();
      {
        DeviceLock lock(state.destination);
        result = state.dma->Complete(next.frame);
      }
      if (result == Result::Busy) return GST_BASE_TRANSFORM_FLOW_DROPPED;
      if (result == Result::Ready) {
        *output = WrapLanding(state, std::move(next.frame));
        if (*output) {
          next.CopyTiming(*output);
          state.pending.pop_front();
          return GST_FLOW_OK;
        }
      }
    }
    // Keep already-submitted resources alive until shutdown. The next output
    // stays on the same NVENC device and keeps its negotiated caps.
    GST_WARNING_OBJECT(transform, "Cross-adapter DMA stopped; continuing with NV12 staging");
    state.pending.clear();
    state.route.store(Route::Staging);
  }
  const GstFlowReturn flow = CopyStaged(state, input, output);
  if (flow != GST_FLOW_OK) return flow;
  gst_buffer_copy_into(*output, input, static_cast<GstBufferCopyFlags>(GST_BUFFER_COPY_FLAGS | GST_BUFFER_COPY_TIMESTAMPS),
                       0, static_cast<gsize>(-1));
  return GST_FLOW_OK;
}

gboolean Stop(GstBaseTransform* transform) {
  State(transform).Reset();
  return TRUE;
}

void Finalize(GObject* object) {
  delete reinterpret_cast<GstBabaganAdapterBridge*>(object)->state;
  G_OBJECT_CLASS(gst_babagan_adapter_bridge_parent_class)->finalize(object);
}

GstD3D11Device* TextureDevice(GstBabaganAdapterBridge*, GstMemory* memory, gpointer) {
  if (!memory || !gst_is_d3d11_memory(memory)) return nullptr;
  return GST_D3D11_DEVICE(gst_object_ref(GST_D3D11_MEMORY_CAST(memory)->device));
}

void gst_babagan_adapter_bridge_class_init(GstBabaganAdapterBridgeClass* klass) {
  auto* object = G_OBJECT_CLASS(klass);
  object->set_property = SetProperty;
  object->get_property = GetProperty;
  object->finalize = Finalize;
  auto flags = static_cast<GParamFlags>(G_PARAM_READWRITE | G_PARAM_STATIC_STRINGS | GST_PARAM_MUTABLE_READY);
  g_object_class_install_property(object, PropSource, g_param_spec_object("source-device", "Capture device",
      "D3D11 monitor adapter", GST_TYPE_D3D11_DEVICE, flags));
  g_object_class_install_property(object, PropDestination, g_param_spec_object("destination-device", "Encoder device",
      "D3D11 encoder adapter", GST_TYPE_D3D11_DEVICE, flags));
  g_object_class_install_property(object, PropRoute, g_param_spec_string("route", "Transfer route",
      "Active NV12 inter-adapter transfer", "pending", static_cast<GParamFlags>(G_PARAM_READABLE | G_PARAM_STATIC_STRINGS)));
  g_signal_new_class_handler("texture-device", G_TYPE_FROM_CLASS(klass),
      static_cast<GSignalFlags>(G_SIGNAL_RUN_LAST | G_SIGNAL_ACTION), G_CALLBACK(TextureDevice), nullptr, nullptr,
      g_cclosure_marshal_generic, GST_TYPE_D3D11_DEVICE, 1, GST_TYPE_MEMORY);

  auto* element = GST_ELEMENT_CLASS(klass);
  gst_element_class_set_static_metadata(element, "Babagan NV12 adapter bridge", "Filter/Video",
      "Transfers D3D11 NV12 textures between adapters", "Babagan");
  gst_element_class_add_static_pad_template(element, &sinkTemplate);
  gst_element_class_add_static_pad_template(element, &sourceTemplate);
  auto* transform = GST_BASE_TRANSFORM_CLASS(klass);
  transform->set_caps = SetCaps;
  transform->propose_allocation = ProposeAllocation;
  transform->prepare_output_buffer = Prepare;
  transform->transform = [](GstBaseTransform*, GstBuffer*, GstBuffer*) { return GST_FLOW_OK; };
  transform->stop = Stop;
}

void gst_babagan_adapter_bridge_init(GstBabaganAdapterBridge* self) {
  self->state = new TransferState();
  gst_base_transform_set_in_place(&self->base, FALSE);
  gst_base_transform_set_passthrough(&self->base, FALSE);
}

struct SecureTextureReader {
  std::string name;
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
  Microsoft::WRL::ComPtr<IDXGIKeyedMutex> mutex;
  D3D11_TEXTURE2D_DESC desc{};
  GstD3D11Device* device = nullptr;
  GstBufferPool* frames = nullptr;

  void Reset() {
    if (frames) gst_buffer_pool_set_active(frames, FALSE);
    gst_clear_object(&frames);
    texture.Reset();
    mutex.Reset();
    name.clear();
    device = nullptr;
  }

  ~SecureTextureReader() { Reset(); }

  bool Allocate(GstD3D11Device* target, guint width, guint height) {
    GstVideoInfo info{};
    if (!gst_video_info_set_format(&info, GST_VIDEO_FORMAT_BGRA, width, height)) return false;
    GstD3D11AllocationParams* params = gst_d3d11_allocation_params_new(target, &info,
        GST_D3D11_ALLOCATION_FLAG_DEFAULT, D3D11_BIND_SHADER_RESOURCE, 0);
    if (!params) return false;
    auto* caps = gst_video_info_to_caps(&info);
    gst_caps_set_features(caps, 0, gst_caps_features_new(GST_CAPS_FEATURE_MEMORY_D3D11_MEMORY, nullptr));
    frames = gst_d3d11_buffer_pool_new(target);
    auto* config = gst_buffer_pool_get_config(frames);
    gst_buffer_pool_config_set_params(config, caps, static_cast<guint>(info.size), 0, 8);
    gst_buffer_pool_config_add_option(config, GST_BUFFER_POOL_OPTION_VIDEO_META);
    gst_buffer_pool_config_set_d3d11_allocation_params(config, params);
    gst_d3d11_allocation_params_free(params);
    gst_caps_unref(caps);
    return gst_buffer_pool_set_config(frames, config) && gst_buffer_pool_set_active(frames, TRUE);
  }
};

typedef struct _GstBabaganSecureTexture {
  GstElement parent;
  SecureTextureReader* reader;
} GstBabaganSecureTexture;

typedef struct _GstBabaganSecureTextureClass {
  GstElementClass parent;
} GstBabaganSecureTextureClass;

G_DEFINE_TYPE(GstBabaganSecureTexture, gst_babagan_secure_texture, GST_TYPE_ELEMENT)

GstBuffer* ReadSecureTexture(GstBabaganSecureTexture* self, GstD3D11Device* device, const gchar* name,
                            guint width, guint height, gpointer) {
  if (!device || !name || width < 2 || height < 2 || width > 8192 || height > 8192) return nullptr;
  const std::string_view token(name);
  constexpr std::string_view prefix = "Local\\BabaganSecureTexture.";
  if (!token.starts_with(prefix) || token.size() != prefix.size() + 32 ||
      token.find_first_not_of("0123456789abcdef", prefix.size()) != std::string_view::npos) return nullptr;

  auto& reader = *self->reader;
  auto* d3d = gst_d3d11_device_get_device_handle(device);
  if (reader.name != token || reader.device != device) {
    reader.Reset();
    Microsoft::WRL::ComPtr<ID3D11Device1> device1;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
    const std::wstring wideName(token.begin(), token.end());
    if (FAILED(d3d->QueryInterface(IID_PPV_ARGS(&device1))) ||
        FAILED(device1->OpenSharedResourceByName(wideName.c_str(), DXGI_SHARED_RESOURCE_READ,
                                               IID_PPV_ARGS(&texture))) || FAILED(texture.As(&reader.mutex)))
      return nullptr;
    texture->GetDesc(&reader.desc);
    if (reader.desc.Width != width || reader.desc.Height != height || reader.desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM ||
        reader.desc.ArraySize != 1 || reader.desc.MipLevels != 1 || reader.desc.SampleDesc.Count != 1 ||
        (reader.desc.MiscFlags & D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX) == 0 ||
        !reader.Allocate(device, width, height)) return nullptr;
    reader.texture = std::move(texture);
    reader.name = token;
    reader.device = device;
  }
  if (reader.desc.Width != width || reader.desc.Height != height) return nullptr;

  // Copy into an encoder-owned texture on the same GPU. A slow encoder may
  // retain the private frame without ever holding the capture surface's mutex.
  GstBufferPoolAcquireParams request{};
  request.flags = GST_BUFFER_POOL_ACQUIRE_FLAG_DONTWAIT;
  GstBuffer* result = nullptr;
  if (gst_buffer_pool_acquire_buffer(reader.frames, &result, &request) != GST_FLOW_OK) return nullptr;
  auto* memory = gst_buffer_peek_memory(result, 0);
  GstMapInfo destination{};
  if (!gst_memory_map(memory, &destination, static_cast<GstMapFlags>(GST_MAP_WRITE | GST_MAP_D3D11))) {
    gst_buffer_unref(result);
    return nullptr;
  }
  bool copied = false;
  {
    DeviceLock lock(device);
    if (reader.mutex->AcquireSync(0, 0) == S_OK) {
      auto* context = gst_d3d11_device_get_device_context_handle(device);
      auto* target = GST_D3D11_MEMORY_CAST(memory);
      context->CopySubresourceRegion(gst_d3d11_memory_get_resource_handle(target),
          gst_d3d11_memory_get_subresource_index(target), 0, 0, 0, reader.texture.Get(), 0, nullptr);
      context->Flush();
      copied = SUCCEEDED(reader.mutex->ReleaseSync(0));
    }
  }
  gst_memory_unmap(memory, &destination);
  if (!copied) gst_clear_buffer(&result);
  return result;
}

void ResetSecureTexture(GstBabaganSecureTexture* self, gpointer) { self->reader->Reset(); }

void FinalizeSecureTexture(GObject* object) {
  delete reinterpret_cast<GstBabaganSecureTexture*>(object)->reader;
  G_OBJECT_CLASS(gst_babagan_secure_texture_parent_class)->finalize(object);
}

void gst_babagan_secure_texture_class_init(GstBabaganSecureTextureClass* klass) {
  G_OBJECT_CLASS(klass)->finalize = FinalizeSecureTexture;
  gst_element_class_set_static_metadata(GST_ELEMENT_CLASS(klass), "Babagan secure DXGI texture reader",
      "Video", "Reads a protected shared D3D11 surface without mapping video pixels", "Babagan");
  const auto flags = static_cast<GSignalFlags>(G_SIGNAL_RUN_LAST | G_SIGNAL_ACTION);
  g_signal_new_class_handler("read-texture", G_TYPE_FROM_CLASS(klass), flags, G_CALLBACK(ReadSecureTexture),
      nullptr, nullptr, g_cclosure_marshal_generic, GST_TYPE_BUFFER, 4,
      GST_TYPE_D3D11_DEVICE, G_TYPE_STRING, G_TYPE_UINT, G_TYPE_UINT);
  g_signal_new_class_handler("reset-reader", G_TYPE_FROM_CLASS(klass), flags, G_CALLBACK(ResetSecureTexture),
      nullptr, nullptr, g_cclosure_marshal_generic, G_TYPE_NONE, 0);
}

void gst_babagan_secure_texture_init(GstBabaganSecureTexture* self) {
  self->reader = new SecureTextureReader();
}

gboolean Init(GstPlugin* plugin) {
  GST_DEBUG_CATEGORY_INIT(adapter_bridge_debug, "babaganadapterbridge", 0, "Babagan NV12 adapter bridge");
  return gst_element_register(plugin, "babaganadapterbridge", GST_RANK_NONE, gst_babagan_adapter_bridge_get_type()) &&
         gst_element_register(plugin, "babagansecuretexture", GST_RANK_NONE, gst_babagan_secure_texture_get_type()) &&
         RegisterFrameChange(plugin);
}

} // namespace

GST_PLUGIN_DEFINE(GST_VERSION_MAJOR, GST_VERSION_MINOR, babaganadapterbridge, "Babagan NV12 adapter bridge",
                  Init, "1.0", GST_LICENSE_UNKNOWN, "Babagan", "https://meet.babagan.cloud")
