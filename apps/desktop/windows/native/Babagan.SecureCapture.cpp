// Babagan.SecureCapture.cpp
// Native Win32 DXGI Desktop Duplication + GDI Secure Desktop (Winlogon) capturer.
// Designed to run inside an interactive session under SYSTEM + TokenUIAccess=1
// (launched by Babagan.Service.exe -> Babagan.Agent.exe), on a pure windowless MTA thread.

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <d3d11.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <emmintrin.h>
#include <fcntl.h>
#include <io.h>
#include <string>
#include <thread>
#include <vector>

#include "SecureDesktopTexture.h"

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "ole32.lib")

using Microsoft::WRL::ComPtr;

namespace {

constexpr uint32_t kFrameMagic = 0x4247464Du; // 'BGFM'
constexpr uint8_t kPacketState = 1;
constexpr uint8_t kPacketBgraFrame = 2;
constexpr uint8_t kPacketNv12Frame = 3;
constexpr uint8_t kPacketSharedTexture = 4;
constexpr int kInitialDxgiTimeouts = 3;
constexpr int kGdiDxgiRecoveryIntervalMs = 2000;
constexpr int kKeepaliveIntervalMs = 200;

std::atomic<bool> g_stop{false};

uint64_t NowMicros() {
  using namespace std::chrono;
  return static_cast<uint64_t>(
      duration_cast<microseconds>(steady_clock::now().time_since_epoch()).count());
}

class SecureFrameTimer {
 public:
  SecureFrameTimer()
      : timer_(CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                                      TIMER_MODIFY_STATE | SYNCHRONIZE)) {
    if (!timer_) timer_ = CreateWaitableTimerExW(nullptr, nullptr, 0, TIMER_MODIFY_STATE | SYNCHRONIZE);
  }
  ~SecureFrameTimer() { if (timer_) CloseHandle(timer_); }
  SecureFrameTimer(const SecureFrameTimer&) = delete;
  SecureFrameTimer& operator=(const SecureFrameTimer&) = delete;

  void WaitUntil(uint64_t deadlineUs) const {
    const uint64_t now = NowMicros();
    if (now >= deadlineUs) return;
    const uint64_t remainingUs = deadlineUs - now;
    LARGE_INTEGER due{};
    due.QuadPart = -static_cast<LONGLONG>(remainingUs * 10); // Relative, in 100 ns units.
    if (timer_ && SetWaitableTimer(timer_, &due, 0, nullptr, nullptr, FALSE) &&
        WaitForSingleObject(timer_, INFINITE) == WAIT_OBJECT_0) {
      return;
    }
    Sleep(static_cast<DWORD>((remainingUs + 999) / 1000));
  }

  void WaitForNextFrame(uint64_t frameIntervalUs) {
    // Small wake-up errors must not accumulate, and a slow frame must not
    // schedule a burst of catch-up captures.
    nextFrameUs_ = std::max(nextFrameUs_ + frameIntervalUs, NowMicros());
    WaitUntil(nextFrameUs_);
  }

 private:
  HANDLE timer_;
  uint64_t nextFrameUs_ = NowMicros();
};

void EnableDpiAwareness() {
  using SetDpiContextFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (user32) {
    auto fn = reinterpret_cast<SetDpiContextFn>(
        GetProcAddress(user32, "SetProcessDpiAwarenessContext"));
    if (fn && fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
      return;
    }
  }
  SetProcessDPIAware();
}

std::string WideToUtf8(const std::wstring& w) {
  if (w.empty()) return {};
  int needed = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()),
                                   nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return {};
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()),
                      out.data(), needed, nullptr, nullptr);
  return out;
}

bool IsDefaultDesktopName(const std::wstring& name) {
  return _wcsicmp(name.c_str(), L"Default") == 0;
}

bool ReadDesktopName(HDESK desktop, std::wstring& name) {
  wchar_t buf[128] = {};
  DWORD needed = 0;
  if (!GetUserObjectInformationW(desktop, UOI_NAME, buf, sizeof(buf), &needed) || !buf[0]) return false;
  name.assign(buf);
  return true;
}

bool QueryInputDesktopName(std::wstring& outName) {
  HDESK hDesk = OpenInputDesktop(DF_ALLOWOTHERACCOUNTHOOK, FALSE, GENERIC_ALL);
  if (!hDesk) {
    hDesk = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  }
  if (!hDesk) return false;
  const bool ok = ReadDesktopName(hDesk, outName);
  CloseDesktop(hDesk);
  return ok;
}

bool SyncInputDesktopToCurrentThread(std::wstring& outName) {
  // CloseDesktop cannot close a handle while the thread is assigned to it.
  // Retain only the active assignment for the lifetime of the capture thread.
  static thread_local HDESK boundDesktop = nullptr;
  static thread_local std::wstring boundName;
  HDESK hDesk = OpenInputDesktop(DF_ALLOWOTHERACCOUNTHOOK, FALSE, GENERIC_ALL);
  if (!hDesk) {
    hDesk = OpenInputDesktop(0, FALSE, GENERIC_ALL);
  }
  if (!hDesk) return false;
  if (!ReadDesktopName(hDesk, outName)) {
    CloseDesktop(hDesk);
    return false;
  }
  if (boundDesktop && _wcsicmp(outName.c_str(), boundName.c_str()) == 0) {
    if (hDesk != boundDesktop) CloseDesktop(hDesk);
    return true;
  }
  if (!SetThreadDesktop(hDesk)) {
    CloseDesktop(hDesk);
    return false;
  }
  if (boundDesktop && boundDesktop != hDesk) {
    CloseDesktop(boundDesktop);
  }
  boundDesktop = hDesk;
  boundName = outName;
  return true;
}

bool WriteAllStdout(const void* data, size_t size) {
  const uint8_t* ptr = static_cast<const uint8_t*>(data);
  size_t remaining = size;
  while (remaining > 0) {
    size_t written = std::fwrite(ptr, 1, remaining, stdout);
    if (written == 0) return false;
    ptr += written;
    remaining -= written;
  }
  return true;
}

void WriteBE32(uint8_t* dst, uint32_t v) {
  dst[0] = static_cast<uint8_t>((v >> 24) & 0xFF);
  dst[1] = static_cast<uint8_t>((v >> 16) & 0xFF);
  dst[2] = static_cast<uint8_t>((v >> 8) & 0xFF);
  dst[3] = static_cast<uint8_t>(v & 0xFF);
}

void WriteBE64(uint8_t* dst, uint64_t v) {
  for (int i = 0; i < 8; ++i) {
    dst[i] = static_cast<uint8_t>((v >> (56 - i * 8)) & 0xFF);
  }
}

bool EmitBinaryPacket(uint8_t type, uint32_t width, uint32_t height,
                      uint64_t timestampUs, const void* payload, uint32_t payloadLen,
                      const uint8_t* frameInfo = nullptr) {
  uint8_t header[25];
  WriteBE32(header + 0, kFrameMagic);
  header[4] = type;
  WriteBE32(header + 5, width);
  WriteBE32(header + 9, height);
  WriteBE64(header + 13, timestampUs);
  WriteBE32(header + 21, payloadLen + (frameInfo ? 4 : 0));
  if (!WriteAllStdout(header, sizeof(header))) return false;
  if (frameInfo && !WriteAllStdout(frameInfo, 4)) return false;
  if (payloadLen > 0 && !WriteAllStdout(payload, payloadLen)) return false;
  return std::fflush(stdout) == 0;
}

bool EmitStatePacket(bool secure, const std::wstring& desktopName) {
  std::string utf8 = WideToUtf8(desktopName);
  std::vector<uint8_t> payload(1 + utf8.size());
  payload[0] = secure ? 1 : 0;
  if (!utf8.empty()) {
    std::memcpy(payload.data() + 1, utf8.data(), utf8.size());
  }
  return EmitBinaryPacket(kPacketState, 0, 0, NowMicros(),
                          payload.data(), static_cast<uint32_t>(payload.size()));
}

void ComputeAutoOutputSize(int srcW, int srcH, int& outW, int& outH) {
  if (srcW <= 0 || srcH <= 0) {
    outW = 1920;
    outH = 1080;
    return;
  }
  double minDim = static_cast<double>(std::min(srcW, srcH));
  double maxDim = static_cast<double>(std::max(srcW, srcH));
  double ratio = std::min({1.0, 1080.0 / minDim, 4096.0 / maxDim,
                           std::sqrt(8294400.0 / (static_cast<double>(srcW) * srcH))});
  outW = std::max(192, (static_cast<int>(std::floor(srcW * ratio)) / 2) * 2);
  outH = std::max(128, (static_cast<int>(std::floor(srcH * ratio)) / 2) * 2);
}

__m128i LoadBgra(const uint8_t* pixel) {
  int32_t bgra;
  std::memcpy(&bgra, pixel, sizeof(bgra));
  return _mm_cvtsi32_si128(bgra);
}

// Fast aspect-preserving bilinear scaler with centered black letterbox/pillarbox.
void ScaleBgraFit(const uint8_t* src, int srcW, int srcH, int srcStride,
                  uint8_t* dst, int dstW, int dstH) {
  if (srcW == dstW && srcH == dstH) {
    for (int y = 0; y < dstH; ++y) {
      std::memcpy(dst + static_cast<size_t>(y) * dstW * 4,
                  src + static_cast<size_t>(y) * srcStride,
                  static_cast<size_t>(dstW) * 4);
    }
    return;
  }

  double scale = std::min(static_cast<double>(dstW) / srcW,
                          static_cast<double>(dstH) / srcH);
  int fitW = std::max(1, std::min(dstW, static_cast<int>(std::lround(srcW * scale))));
  int fitH = std::max(1, std::min(dstH, static_cast<int>(std::lround(srcH * scale))));
  int padX = (dstW - fitW) / 2;
  int padY = (dstH - fitH) / 2;

  if (fitW != dstW || fitH != dstH) {
    std::memset(dst, 0, static_cast<size_t>(dstW) * dstH * 4);
  }

  // Precompute the columns and their weights with eight fractional bits.
  std::vector<int> x0(static_cast<size_t>(fitW));
  std::vector<int> x1(static_cast<size_t>(fitW));
  std::vector<int> xw(static_cast<size_t>(fitW));
  for (int dx = 0; dx < fitW; ++dx) {
    double fx = ((dx + 0.5) * srcW / fitW) - 0.5;
    fx = std::clamp(fx, 0.0, static_cast<double>(srcW - 1));
    int ix = static_cast<int>(fx);
    x0[dx] = ix * 4;
    x1[dx] = std::min(ix + 1, srcW - 1) * 4;
    xw[dx] = static_cast<int>((fx - ix) * 256.0 + 0.5);
  }

  for (int dy = 0; dy < fitH; ++dy) {
    double fy = ((dy + 0.5) * srcH / fitH) - 0.5;
    fy = std::clamp(fy, 0.0, static_cast<double>(srcH - 1));
    int iy0 = static_cast<int>(fy);
    int iy1 = std::min(iy0 + 1, srcH - 1);
    int wy = static_cast<int>((fy - iy0) * 256.0 + 0.5);
    const __m128i verticalWeights = _mm_set1_epi32((wy << 16) | (256 - wy));
    const __m128i zero = _mm_setzero_si128();
    const __m128i signBit = _mm_set1_epi16(INT16_MIN);
    const __m128i roundingWithBias = _mm_set1_epi32((32768 * 256) + 32768);

    const uint8_t* row0 = src + static_cast<size_t>(iy0) * srcStride;
    const uint8_t* row1 = src + static_cast<size_t>(iy1) * srcStride;
    uint8_t* outRow = dst + (static_cast<size_t>(dy + padY) * dstW + padX) * 4;

    for (int dx = 0; dx < fitW; ++dx) {
      int wx = xw[dx];
      const __m128i left = _mm_unpacklo_epi8(_mm_unpacklo_epi32(LoadBgra(row0 + x0[dx]), LoadBgra(row1 + x0[dx])), zero);
      const __m128i right = _mm_unpacklo_epi8(_mm_unpacklo_epi32(LoadBgra(row0 + x1[dx]), LoadBgra(row1 + x1[dx])), zero);
      const __m128i rows = _mm_add_epi16(_mm_mullo_epi16(left, _mm_set1_epi16(static_cast<short>(256 - wx))),
                                        _mm_mullo_epi16(right, _mm_set1_epi16(static_cast<short>(wx))));
      // Bias the unsigned horizontal sums for the signed multiply-add, then
      // restore the bias before the original bilinear rounding step.
      const __m128i channels = _mm_unpacklo_epi16(rows, _mm_srli_si128(rows, 8));
      const __m128i mixed = _mm_madd_epi16(_mm_xor_si128(channels, signBit), verticalWeights);
      const __m128i rounded = _mm_srli_epi32(_mm_add_epi32(mixed, roundingWithBias), 16);
      const uint32_t bgra = static_cast<uint32_t>(_mm_cvtsi128_si32(_mm_packus_epi16(_mm_packs_epi32(rounded, zero), zero))) | 0xff000000u;
      std::memcpy(outRow + dx * 4, &bgra, sizeof(bgra));
    }
  }
}

// BT.709 limited range. NV12 uses GStreamer's default four-byte row alignment.
template <bool Nv12>
void BgraToYuv420Bt709(const uint8_t* bgra, int width, int height, uint8_t* dst) {
  const int yStride = Nv12 ? (width + 3) & ~3 : width;
  const int chromaStride = Nv12 ? yStride : width / 2;
  uint8_t* uPlane = dst + static_cast<size_t>(yStride) * height;
  uint8_t* vPlane = Nv12 ? uPlane + 1 : uPlane + static_cast<size_t>(chromaStride) * (height / 2);

  for (int y = 0; y < height; ++y) {
    const uint8_t* row = bgra + static_cast<size_t>(y) * width * 4;
    uint8_t* yOut = dst + static_cast<size_t>(y) * yStride;
    for (int x = 0; x < width; ++x) {
      int b = row[x * 4 + 0];
      int g = row[x * 4 + 1];
      int r = row[x * 4 + 2];
      int yVal = 16 + ((47 * r + 157 * g + 16 * b + 128) >> 8);
      yOut[x] = static_cast<uint8_t>(std::clamp(yVal, 16, 235));
    }
  }

  int halfW = width / 2;
  int halfH = height / 2;
  for (int y = 0; y < halfH; ++y) {
    const uint8_t* row0 = bgra + static_cast<size_t>(y * 2) * width * 4;
    const uint8_t* row1 = bgra + static_cast<size_t>(y * 2 + 1) * width * 4;
    uint8_t* uOut = uPlane + static_cast<size_t>(y) * chromaStride;
    uint8_t* vOut = vPlane + static_cast<size_t>(y) * chromaStride;
    for (int x = 0; x < halfW; ++x) {
      int x0 = x * 8;
      int x1 = x0 + 4;
      int b = (row0[x0 + 0] + row0[x1 + 0] + row1[x0 + 0] + row1[x1 + 0] + 2) >> 2;
      int g = (row0[x0 + 1] + row0[x1 + 1] + row1[x0 + 1] + row1[x1 + 1] + 2) >> 2;
      int r = (row0[x0 + 2] + row0[x1 + 2] + row1[x0 + 2] + row1[x1 + 2] + 2) >> 2;
      int uVal = 128 + ((-26 * r - 87 * g + 112 * b + 128) >> 8);
      int vVal = 128 + ((112 * r - 102 * g - 10 * b + 128) >> 8);
      uOut[x * (Nv12 ? 2 : 1)] = static_cast<uint8_t>(std::clamp(uVal, 16, 240));
      vOut[x * (Nv12 ? 2 : 1)] = static_cast<uint8_t>(std::clamp(vVal, 16, 240));
    }
  }
}

// scRGB 1.0 is 80 nits. Windows scales ordinary desktop content by the
// target's SDR white level on HDR outputs. Undo that scale before clipping.
ULONG DesktopWhiteLevel(IDXGIOutput* output) {
  ComPtr<IDXGIOutput6> advanced;
  DXGI_OUTPUT_DESC1 desc{};
  if (FAILED(output->QueryInterface(IID_PPV_ARGS(&advanced))) || FAILED(advanced->GetDesc1(&desc)) ||
      desc.ColorSpace != DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020) return 1000;
  UINT32 paths = 0, modes = 0;
  if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &paths, &modes) != ERROR_SUCCESS) return 1000;
  std::vector<DISPLAYCONFIG_PATH_INFO> active(paths);
  std::vector<DISPLAYCONFIG_MODE_INFO> info(modes);
  if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &paths, active.data(), &modes, info.data(), nullptr)
      != ERROR_SUCCESS) return 1000;
  for (UINT32 i = 0; i < paths; ++i) {
    const auto& path = active[i];
    DISPLAYCONFIG_SOURCE_DEVICE_NAME source{};
    source.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, sizeof(source),
                     path.sourceInfo.adapterId, path.sourceInfo.id};
    if (DisplayConfigGetDeviceInfo(&source.header) != ERROR_SUCCESS ||
        _wcsicmp(source.viewGdiDeviceName, desc.DeviceName) != 0) continue;
    DISPLAYCONFIG_SDR_WHITE_LEVEL white{};
    white.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL, sizeof(white),
                    path.targetInfo.adapterId, path.targetInfo.id};
    if (DisplayConfigGetDeviceInfo(&white.header) == ERROR_SUCCESS && white.SDRWhiteLevel)
      return white.SDRWhiteLevel;
  }
  return 1000;
}

uint8_t HalfFloatToByte(uint16_t h, float inverseWhite = 1.0f) {
  // IEEE 754 binary16 -> linear float -> clamped sRGB-ish 8-bit.
  uint32_t sign = (h >> 15) & 1u;
  if (sign) return 0;
  uint32_t exp = (h >> 10) & 0x1Fu;
  uint32_t frac = h & 0x3FFu;
  float val = 0.0f;
  if (exp == 0) {
    val = std::ldexp(static_cast<float>(frac), -24);
  } else if (exp < 31) {
    val = std::ldexp(static_cast<float>(frac | 0x400u), static_cast<int>(exp) - 25);
  } else {
    return 255;
  }
  val = std::clamp(val * inverseWhite, 0.0f, 1.0f);
  // Apply standard sRGB transfer for linear scRGB Desktop Duplication textures.
  float srgb = (val <= 0.0031308f) ? (12.92f * val)
                                   : (1.055f * std::pow(val, 1.0f / 2.4f) - 0.055f);
  return static_cast<uint8_t>(std::clamp(static_cast<int>(srgb * 255.0f + 0.5f), 0, 255));
}

struct CursorState {
  bool visible = false;
  int x = 0;
  int y = 0;
  DXGI_OUTDUPL_POINTER_SHAPE_INFO info{};
  std::vector<uint8_t> shape;

  void DrawOntoBgra(uint8_t* frame, int frameW, int frameH) const {
    if (!visible || shape.empty() || info.Width == 0 || info.Height == 0) return;
    int ptrW = static_cast<int>(info.Width);
    int ptrH = static_cast<int>(info.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME
                                    ? info.Height / 2
                                    : info.Height);
    if (ptrW <= 0 || ptrH <= 0) return;

    int pitch = static_cast<int>(info.Pitch);
    for (int py = 0; py < ptrH; ++py) {
      int fy = y + py;
      if (fy < 0 || fy >= frameH) continue;
      uint8_t* dstRow = frame + static_cast<size_t>(fy) * frameW * 4;
      for (int px = 0; px < ptrW; ++px) {
        int fx = x + px;
        if (fx < 0 || fx >= frameW) continue;
        uint8_t* dst = dstRow + static_cast<size_t>(fx) * 4;

        if (info.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
          size_t andIdx = static_cast<size_t>(py) * pitch + (px / 8);
          size_t xorIdx = static_cast<size_t>(py + ptrH) * pitch + (px / 8);
          if (xorIdx >= shape.size()) continue;
          uint8_t mask = static_cast<uint8_t>(0x80u >> (px & 7));
          uint8_t andBit = (shape[andIdx] & mask) ? 0xFFu : 0x00u;
          uint8_t xorBit = (shape[xorIdx] & mask) ? 0xFFu : 0x00u;
          dst[0] = (dst[0] & andBit) ^ xorBit;
          dst[1] = (dst[1] & andBit) ^ xorBit;
          dst[2] = (dst[2] & andBit) ^ xorBit;
          dst[3] = 255;
        } else if (info.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR) {
          size_t idx = static_cast<size_t>(py) * pitch + static_cast<size_t>(px) * 4;
          if (idx + 3 >= shape.size()) continue;
          uint8_t sb = shape[idx + 0];
          uint8_t sg = shape[idx + 1];
          uint8_t sr = shape[idx + 2];
          uint8_t sa = shape[idx + 3];
          uint8_t invA = static_cast<uint8_t>(255 - sa);
          dst[0] = static_cast<uint8_t>((sb * sa + dst[0] * invA + 127) / 255);
          dst[1] = static_cast<uint8_t>((sg * sa + dst[1] * invA + 127) / 255);
          dst[2] = static_cast<uint8_t>((sr * sa + dst[2] * invA + 127) / 255);
          dst[3] = 255;
        } else if (info.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
          size_t idx = static_cast<size_t>(py) * pitch + static_cast<size_t>(px) * 4;
          if (idx + 3 >= shape.size()) continue;
          uint8_t sb = shape[idx + 0];
          uint8_t sg = shape[idx + 1];
          uint8_t sr = shape[idx + 2];
          uint8_t mask = shape[idx + 3];
          if (mask) {
            dst[0] ^= sb;
            dst[1] ^= sg;
            dst[2] ^= sr;
          } else {
            dst[0] = sb;
            dst[1] = sg;
            dst[2] = sr;
          }
          dst[3] = 255;
        }
      }
    }
  }
};

enum class CaptureStatus {
  Ok,
  Timeout,
  AccessLost,
  Error
};

class DxgiCapturer {
 public:
  explicit DxgiCapturer(std::wstring shareUserSid = {}, bool meetingHdr = false)
      : meetingHdr_(meetingHdr), shareUserSid_(std::move(shareUserSid)), useSharedTexture_(!shareUserSid_.empty()) {}

  void ResetDesktop() {
    Reset();
    useSharedTexture_ = !shareUserSid_.empty();
  }

  bool DisableSharedTexture() {
    if (!useSharedTexture_) return false;
    useSharedTexture_ = false;
    ReleaseDuplicatorOnly();
    return true;
  }

  void Reset() {
    ReleaseDuplicatorOnly();
    staging_.Reset();
    output_.Reset();
    context_.Reset();
    device_.Reset();
    stagingW_ = 0;
    stagingH_ = 0;
    stagingFmt_ = DXGI_FORMAT_UNKNOWN;
  }

  void ReleaseDuplicatorOnly() {
    dupl_.Reset();
    nextWhiteCheck_ = 0;
    sharedTexture_.Reset();
    hasBaseFrame_ = false;
    cursor_ = {};
  }

  bool IsInitialized() const { return dupl_ != nullptr; }
  bool HasFrame() const { return hasBaseFrame_; }
  int Width() const { return width_; }
  int Height() const { return height_; }
  const std::wstring& DesktopName() const { return desktopName_; }
  const std::string& SharedTextureName() const { return sharedTexture_.Name(); }

  bool InitOrRecreate() {
    ReleaseDuplicatorOnly();
    if (!SyncInputDesktopToCurrentThread(desktopName_)) return false;

    if (!device_ || !output_ || FAILED(device_->GetDeviceRemovedReason())) {
      Reset();
      if (!CreateDeviceAndOutput()) {
        return false;
      }
    }

    // 1. Prefer IDXGIOutput5::DuplicateOutput1 (HDR + SDR formats).
    ComPtr<IDXGIOutput5> output5;
    if (SUCCEEDED(output_.As(&output5))) {
      const DXGI_FORMAT formats[] = {
          DXGI_FORMAT_B8G8R8A8_UNORM,
          DXGI_FORMAT_R16G16B16A16_FLOAT,
          DXGI_FORMAT_R10G10B10A2_UNORM,
      };
      // The shared-texture path uses a BGRA render target. Ask DXGI to do
      // the format conversion on the GPU, including on HDR displays.
      if (!useSharedTexture_) {
        const HRESULT hr = output5->DuplicateOutput1(device_.Get(), 0,
                                                     static_cast<UINT>(std::size(formats)),
                                                     formats, &dupl_);
        if (SUCCEEDED(hr) && dupl_) {
          UpdateOutputDims();
          return true;
        }
      }

      // 2. Retry single-format SDR (some drivers reject HDR format lists on Winlogon).
      if (!SyncInputDesktopToCurrentThread(desktopName_)) return false;
      const DXGI_FORMAT sdrOnly[] = {DXGI_FORMAT_B8G8R8A8_UNORM};
      const HRESULT hr = output5->DuplicateOutput1(device_.Get(), 0, 1, sdrOnly, &dupl_);
      if (SUCCEEDED(hr) && dupl_) {
        UpdateOutputDims();
        return true;
      }
    }

    // 3. Fallback to IDXGIOutput1::DuplicateOutput.
    ComPtr<IDXGIOutput1> output1;
    if (FAILED(output_.As(&output1))) return false;
    if (!SyncInputDesktopToCurrentThread(desktopName_)) return false;
    HRESULT hr = output1->DuplicateOutput(device_.Get(), &dupl_);
    if (FAILED(hr) || !dupl_) {
      return false;
    }
    UpdateOutputDims();
    return true;
  }

  CaptureStatus CaptureFrame(int timeoutMs, std::vector<uint8_t>& outBgra, int& outW, int& outH) {
    if (!dupl_) return CaptureStatus::AccessLost;

    DXGI_OUTDUPL_FRAME_INFO frameInfo{};
    ComPtr<IDXGIResource> desktopRes;
    HRESULT hr = dupl_->AcquireNextFrame(static_cast<UINT>(timeoutMs), &frameInfo, &desktopRes);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
      std::wstring currentDesk;
      if (QueryInputDesktopName(currentDesk) && !currentDesk.empty() &&
          _wcsicmp(currentDesk.c_str(), desktopName_.c_str()) != 0) {
        return CaptureStatus::AccessLost;
      }
      return CaptureStatus::Timeout;
    }
    if (FAILED(hr)) {
      if (hr == DXGI_ERROR_ACCESS_LOST || hr == DXGI_ERROR_DEVICE_REMOVED ||
          hr == DXGI_ERROR_DEVICE_RESET || hr == E_ACCESSDENIED ||
          hr == DXGI_ERROR_SESSION_DISCONNECTED) {
        return CaptureStatus::AccessLost;
      }
      return CaptureStatus::Error;
    }

    struct FrameReleaser {
      IDXGIOutputDuplication* d;
      ~FrameReleaser() { if (d) d->ReleaseFrame(); }
    } releaser{dupl_.Get()};

    bool mouseUpdated = false;
    bool pointerShapeUpdated = false;
    if (frameInfo.LastMouseUpdateTime.QuadPart != 0) {
      cursor_.visible = frameInfo.PointerPosition.Visible != FALSE;
      cursor_.x = frameInfo.PointerPosition.Position.x;
      cursor_.y = frameInfo.PointerPosition.Position.y;
      mouseUpdated = true;

      if (frameInfo.PointerShapeBufferSize > 0) {
        pointerShapeUpdated = true;
        cursor_.shape.resize(frameInfo.PointerShapeBufferSize);
        UINT required = 0;
        HRESULT shapeHr = dupl_->GetFramePointerShape(
            frameInfo.PointerShapeBufferSize, cursor_.shape.data(), &required, &cursor_.info);
        if (FAILED(shapeHr)) {
          cursor_.shape.clear();
        }
      }
    }

    const bool contentUpdated = frameInfo.LastPresentTime.QuadPart != 0 && desktopRes;
    if (useSharedTexture_) {
      if (contentUpdated) {
        ComPtr<ID3D11Texture2D> texture;
        if (FAILED(desktopRes.As(&texture))) return CaptureStatus::Error;
        D3D11_TEXTURE2D_DESC desc{};
        texture->GetDesc(&desc);
        pointerShapeUpdated |= !hasBaseFrame_ || width_ != static_cast<int>(desc.Width) || height_ != static_cast<int>(desc.Height);
        if (!sharedTexture_.UpdateDesktop(device_.Get(), context_.Get(), texture.Get(), desc, shareUserSid_))
          return CaptureStatus::Error;
        width_ = static_cast<int>(desc.Width);
        height_ = static_cast<int>(desc.Height);
        hasBaseFrame_ = true;
      }
      if (!hasBaseFrame_) return CaptureStatus::Timeout;
      if (pointerShapeUpdated && !sharedTexture_.UpdatePointer(cursor_.info, cursor_.shape)) return CaptureStatus::Error;
      if (!contentUpdated && !mouseUpdated) return CaptureStatus::Timeout;
      if (!sharedTexture_.Present(context_.Get(), cursor_.visible, cursor_.x, cursor_.y)) return CaptureStatus::Error;
      if (!sharedTexture_.Ready()) return CaptureStatus::Timeout;
      outW = width_;
      outH = height_;
      return CaptureStatus::Ok;
    }
    if (contentUpdated) {
      ComPtr<ID3D11Texture2D> tex;
      if (FAILED(desktopRes.As(&tex))) return CaptureStatus::Error;
      D3D11_TEXTURE2D_DESC desc{};
      tex->GetDesc(&desc);
      if (!EnsureStaging(desc)) return CaptureStatus::Error;

      if (meetingHdr_ && desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT) UpdateScRgbTable();
      context_->CopyResource(staging_.Get(), tex.Get());
      D3D11_MAPPED_SUBRESOURCE mapped{};
      if (FAILED(context_->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
        return CaptureStatus::Error;
      }

      width_ = static_cast<int>(desc.Width);
      height_ = static_cast<int>(desc.Height);
      baseBgra_.resize(static_cast<size_t>(width_) * height_ * 4);

      if (desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM) {
        for (int y = 0; y < height_; ++y) {
          std::memcpy(baseBgra_.data() + static_cast<size_t>(y) * width_ * 4,
                      static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch,
                      static_cast<size_t>(width_) * 4);
        }
      } else if (desc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT) {
        const auto toByte = [this](uint16_t value) {
          return meetingHdr_ ? scRgb_[value] : HalfFloatToByte(value);
        };
        for (int y = 0; y < height_; ++y) {
          const uint16_t* srcRow = reinterpret_cast<const uint16_t*>(
              static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch);
          uint8_t* dstRow = baseBgra_.data() + static_cast<size_t>(y) * width_ * 4;
          for (int x = 0; x < width_; ++x) {
            dstRow[x * 4 + 0] = toByte(srcRow[x * 4 + 2]);
            dstRow[x * 4 + 1] = toByte(srcRow[x * 4 + 1]);
            dstRow[x * 4 + 2] = toByte(srcRow[x * 4 + 0]);
            dstRow[x * 4 + 3] = 255;
          }
        }
      } else if (desc.Format == DXGI_FORMAT_R10G10B10A2_UNORM) {
        for (int y = 0; y < height_; ++y) {
          const uint32_t* srcRow = reinterpret_cast<const uint32_t*>(
              static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch);
          uint8_t* dstRow = baseBgra_.data() + static_cast<size_t>(y) * width_ * 4;
          for (int x = 0; x < width_; ++x) {
            uint32_t p = srcRow[x];
            dstRow[x * 4 + 2] = static_cast<uint8_t>((p & 0x3FFu) >> 2);
            dstRow[x * 4 + 1] = static_cast<uint8_t>(((p >> 10) & 0x3FFu) >> 2);
            dstRow[x * 4 + 0] = static_cast<uint8_t>(((p >> 20) & 0x3FFu) >> 2);
            dstRow[x * 4 + 3] = 255;
          }
        }
      } else {
        context_->Unmap(staging_.Get(), 0);
        return CaptureStatus::Error;
      }

      context_->Unmap(staging_.Get(), 0);
      hasBaseFrame_ = true;
    }

    if (!hasBaseFrame_) {
      return CaptureStatus::Timeout;
    }

    if (contentUpdated || mouseUpdated) {
      outBgra = baseBgra_;
      cursor_.DrawOntoBgra(outBgra.data(), width_, height_);
      outW = width_;
      outH = height_;
      return CaptureStatus::Ok;
    }
    return CaptureStatus::Timeout;
  }

  bool CopyLatestWithCursor(std::vector<uint8_t>& outBgra, int& outW, int& outH) {
    if (!hasBaseFrame_ || width_ <= 0 || height_ <= 0) return false;
    if (useSharedTexture_) {
      if (!sharedTexture_.Present(context_.Get(), cursor_.visible, cursor_.x, cursor_.y)) {
        DisableSharedTexture();
        return false;
      }
      if (!sharedTexture_.Ready()) return false;
    } else {
      outBgra = baseBgra_;
      cursor_.DrawOntoBgra(outBgra.data(), width_, height_);
    }
    outW = width_;
    outH = height_;
    return true;
  }

 private:
  void UpdateScRgbTable() {
    const auto now = GetTickCount64();
    if (now < nextWhiteCheck_) return;
    nextWhiteCheck_ = now + 1000;
    const ULONG white = DesktopWhiteLevel(output_.Get());
    if (white == whiteLevel_) return;
    whiteLevel_ = white;
    // One lookup per component instead of three power functions per pixel.
    scRgb_.resize(1u << 16);
    for (size_t i = 0; i < scRgb_.size(); ++i)
      scRgb_[i] = HalfFloatToByte(static_cast<uint16_t>(i), 1000.0f / white);
  }

  bool CreateDeviceAndOutput() {
    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;

    ComPtr<IDXGIAdapter1> chosenAdapter;
    ComPtr<IDXGIOutput> chosenOutput;
    ComPtr<IDXGIAdapter1> fallbackAdapter;
    ComPtr<IDXGIOutput> fallbackOutput;

    for (UINT a = 0;; ++a) {
      ComPtr<IDXGIAdapter1> adapter;
      if (FAILED(factory->EnumAdapters1(a, &adapter))) break;
      for (UINT o = 0;; ++o) {
        ComPtr<IDXGIOutput> output;
        if (FAILED(adapter->EnumOutputs(o, &output))) break;
        DXGI_OUTPUT_DESC desc{};
        if (FAILED(output->GetDesc(&desc)) || !desc.AttachedToDesktop) continue;
        if (!fallbackOutput) {
          fallbackAdapter = adapter;
          fallbackOutput = output;
        }
        MONITORINFO mi{sizeof(mi)};
        if (desc.Monitor && GetMonitorInfoW(desc.Monitor, &mi) &&
            (mi.dwFlags & MONITORINFOF_PRIMARY) != 0) {
          chosenAdapter = adapter;
          chosenOutput = output;
          break;
        }
      }
      if (chosenOutput) break;
    }

    if (!chosenOutput) {
      chosenAdapter = fallbackAdapter;
      chosenOutput = fallbackOutput;
    }
    if (!chosenAdapter || !chosenOutput) return false;

    const D3D_FEATURE_LEVEL levels[] = {
        D3D_FEATURE_LEVEL_11_1,
        D3D_FEATURE_LEVEL_11_0,
        D3D_FEATURE_LEVEL_10_1,
        D3D_FEATURE_LEVEL_10_0,
    };
    D3D_FEATURE_LEVEL createdLevel{};
    HRESULT hr = D3D11CreateDevice(
        chosenAdapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        levels, static_cast<UINT>(std::size(levels)), D3D11_SDK_VERSION,
        &device_, &createdLevel, &context_);
    if (FAILED(hr)) return false;

    output_ = chosenOutput;
    return true;
  }

  void UpdateOutputDims() {
    if (!dupl_) return;
    DXGI_OUTDUPL_DESC d{};
    dupl_->GetDesc(&d);
    if (d.ModeDesc.Width > 0 && d.ModeDesc.Height > 0) {
      width_ = static_cast<int>(d.ModeDesc.Width);
      height_ = static_cast<int>(d.ModeDesc.Height);
    }
  }

  bool EnsureStaging(const D3D11_TEXTURE2D_DESC& srcDesc) {
    if (staging_ && stagingW_ == srcDesc.Width && stagingH_ == srcDesc.Height &&
        stagingFmt_ == srcDesc.Format) {
      return true;
    }
    staging_.Reset();
    D3D11_TEXTURE2D_DESC desc = srcDesc;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.MiscFlags = 0;
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    if (FAILED(device_->CreateTexture2D(&desc, nullptr, &staging_))) return false;
    stagingW_ = desc.Width;
    stagingH_ = desc.Height;
    stagingFmt_ = desc.Format;
    return true;
  }

  ComPtr<ID3D11Device> device_;
  ComPtr<ID3D11DeviceContext> context_;
  ComPtr<IDXGIOutput> output_;
  ComPtr<IDXGIOutputDuplication> dupl_;
  ComPtr<ID3D11Texture2D> staging_;
  UINT stagingW_ = 0;
  UINT stagingH_ = 0;
  DXGI_FORMAT stagingFmt_ = DXGI_FORMAT_UNKNOWN;
  int width_ = 0;
  int height_ = 0;
  bool hasBaseFrame_ = false;
  std::wstring desktopName_;
  std::vector<uint8_t> baseBgra_;
  const bool meetingHdr_;
  std::vector<uint8_t> scRgb_;
  ULONG whiteLevel_ = 0;
  ULONGLONG nextWhiteCheck_ = 0;
  CursorState cursor_;
  std::wstring shareUserSid_;
  bool useSharedTexture_;
  SecureDesktopTexture sharedTexture_;
};

class GdiCapturer {
 public:
  ~GdiCapturer() { Reset(); }

  void Reset() {
    if (oldBitmap_ && memDc_) {
      SelectObject(memDc_, oldBitmap_);
      oldBitmap_ = nullptr;
    }
    if (dib_) {
      DeleteObject(dib_);
      dib_ = nullptr;
    }
    if (memDc_) {
      DeleteDC(memDc_);
      memDc_ = nullptr;
    }
    dibBits_ = nullptr;
    width_ = 0;
    height_ = 0;
  }

  bool CaptureFrame(std::vector<uint8_t>& outBgra, int& outW, int& outH,
                    std::wstring& outDesktopName, int targetW = 0, int targetH = 0,
                    const std::wstring* expectedDesktop = nullptr) {
    if (!SyncInputDesktopToCurrentThread(outDesktopName)
        || (expectedDesktop && _wcsicmp(outDesktopName.c_str(), expectedDesktop->c_str()) != 0)) {
      return false;
    }

    int w = GetSystemMetrics(SM_CXSCREEN);
    int h = GetSystemMetrics(SM_CYSCREEN);
    if (w <= 0 || h <= 0) return false;

    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return false;
    if (GetObjectType(screenDc) != OBJ_DC || GetDeviceCaps(screenDc, HORZRES) <= 0) {
      ReleaseDC(nullptr, screenDc);
      return false;
    }

    bool ok = EnsureDib(screenDc, w, h);
    if (ok) {
      if (!BitBlt(memDc_, 0, 0, w, h, screenDc, 0, 0, SRCCOPY | CAPTUREBLT) &&
          !BitBlt(memDc_, 0, 0, w, h, screenDc, 0, 0, SRCCOPY)) {
        ok = false;
      } else {
        DrawCursorGdi(memDc_);
        GdiFlush();
        const bool scale = targetW > 0 && targetH > 0 && (targetW != w || targetH != h);
        outW = scale ? targetW : w;
        outH = scale ? targetH : h;
        const size_t byteCount = static_cast<size_t>(outW) * outH * 4;
        outBgra.resize(byteCount);
        if (scale) {
          ScaleBgraFit(static_cast<const uint8_t*>(dibBits_), w, h, w * 4, outBgra.data(), outW, outH);
        } else {
          std::memcpy(outBgra.data(), dibBits_, byteCount);
          for (size_t i = 3; i < byteCount; i += 4) outBgra[i] = 255;
        }
      }
    }
    ReleaseDC(nullptr, screenDc);
    return ok;
  }

 private:
  bool EnsureDib(HDC screenDc, int w, int h) {
    if (memDc_ && dib_ && dibBits_ && width_ == w && height_ == h) return true;
    Reset();
    memDc_ = CreateCompatibleDC(screenDc);
    if (!memDc_) return false;
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h; // Top-down DIB.
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    dib_ = CreateDIBSection(memDc_, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!dib_ || !bits) {
      Reset();
      return false;
    }
    oldBitmap_ = SelectObject(memDc_, dib_);
    if (!oldBitmap_ || oldBitmap_ == HGDI_ERROR) {
      oldBitmap_ = nullptr;
      Reset();
      return false;
    }
    dibBits_ = bits;
    width_ = w;
    height_ = h;
    return true;
  }

  static void DrawCursorGdi(HDC targetDc) {
    CURSORINFO ci{};
    ci.cbSize = sizeof(ci);
    if (!GetCursorInfo(&ci) || (ci.flags & CURSOR_SHOWING) == 0 || !ci.hCursor) return;
    ICONINFO ii{};
    int x = ci.ptScreenPos.x;
    int y = ci.ptScreenPos.y;
    if (GetIconInfo(ci.hCursor, &ii)) {
      x -= static_cast<int>(ii.xHotspot);
      y -= static_cast<int>(ii.yHotspot);
      if (ii.hbmMask) DeleteObject(ii.hbmMask);
      if (ii.hbmColor) DeleteObject(ii.hbmColor);
    }
    DrawIconEx(targetDc, x, y, ci.hCursor, 0, 0, 0, nullptr, DI_NORMAL);
  }

  HDC memDc_ = nullptr;
  HBITMAP dib_ = nullptr;
  HGDIOBJ oldBitmap_ = nullptr;
  void* dibBits_ = nullptr;
  int width_ = 0;
  int height_ = 0;
};

struct Config {
  std::string mode = "secure-bgra"; // "secure-bgra", "y4m-i420", "self-test"
  int width = 0;
  int height = 0;
  int fps = 30;
  bool onlySecureDesktop = false;
  std::wstring shareUserSid;
};

bool ParseArgs(int argc, wchar_t** argv, Config& cfg) {
  for (int i = 1; i < argc; ++i) {
    std::wstring arg(argv[i]);
    if (arg == L"--self-test") {
      cfg.mode = "self-test";
    } else if (arg == L"--only-secure-desktop") {
      cfg.onlySecureDesktop = true;
    } else if (arg == L"--share-user-sid" && i + 1 < argc) {
      cfg.shareUserSid = argv[++i];
    } else if (arg == L"--mode" && i + 1 < argc) {
      std::wstring val(argv[++i]);
      cfg.mode = WideToUtf8(val);
    } else if (arg == L"--width" && i + 1 < argc) {
      cfg.width = _wtoi(argv[++i]);
    } else if (arg == L"--height" && i + 1 < argc) {
      cfg.height = _wtoi(argv[++i]);
    } else if (arg == L"--fps" && i + 1 < argc) {
      cfg.fps = _wtoi(argv[++i]);
    } else {
      return false;
    }
  }
  if (cfg.fps < 1 || cfg.fps > 120) cfg.fps = 30;
  if (cfg.width < 0 || cfg.width > 4096 || cfg.height < 0 || cfg.height > 4096) return false;
  if (cfg.mode == "secure-dxgi") return !cfg.shareUserSid.empty();
  if (!cfg.shareUserSid.empty()) return false;
  return cfg.mode == "secure-bgra" || cfg.mode == "secure-nv12" ||
         cfg.mode == "y4m-i420" || cfg.mode == "y4m-i420-hdr" || cfg.mode == "self-test";
}

void StartStdinWatchdog() {
  std::thread([]() {
    char buf[64];
    while (std::fread(buf, 1, sizeof(buf), stdin) > 0) {
      // Drain until parent closes stdin pipe.
    }
    g_stop.store(true, std::memory_order_release);
  }).detach();
}

int RunSelfTest() {
  // 240-nit SDR white: 1.0 and 2.0 must still be distinguishable from 3.0.
  if (HalfFloatToByte(0x3c00, 1.0f) != 255 || HalfFloatToByte(0x3800, 1.0f) != 188 ||
      HalfFloatToByte(0x3c00, 1.0f / 3) != 156 || HalfFloatToByte(0x4000, 1.0f / 3) != 213 ||
      HalfFloatToByte(0x4200, 1.0f / 3) != 255 || HalfFloatToByte(0xbc00, 1.0f / 3) != 0) return 1;
  DxgiCapturer dxgi;
  GdiCapturer gdi;
  std::vector<uint8_t> dxgiFrame, gdiFrame;
  int dw = 0, dh = 0, gw = 0, gh = 0;
  bool dxgiOk = false;
  if (dxgi.InitOrRecreate()) {
    for (int i = 0; i < 10; ++i) {
      auto st = dxgi.CaptureFrame(50, dxgiFrame, dw, dh);
      if (st == CaptureStatus::Ok && dw > 0 && dh > 0) {
        dxgiOk = true;
        break;
      }
      if (st == CaptureStatus::AccessLost) {
        dxgi.InitOrRecreate();
      }
    }
  }
  std::wstring gdiDesk;
  bool gdiOk = gdi.CaptureFrame(gdiFrame, gw, gh, gdiDesk) && gw > 0 && gh > 0;
  std::string deskUtf8 = WideToUtf8(gdiDesk);
  std::printf("{\"dxgiOk\":%s,\"dxgiWidth\":%d,\"dxgiHeight\":%d,"
              "\"gdiOk\":%s,\"gdiWidth\":%d,\"gdiHeight\":%d,\"desktop\":\"%s\"}\n",
              dxgiOk ? "true" : "false", dw, dh,
              gdiOk ? "true" : "false", gw, gh, deskUtf8.c_str());
  return gdiOk ? 0 : 1;
}

class UnifiedCapturer {
 public:
  enum class FrameSource { Dxgi, DxgiCached, Gdi };

  explicit UnifiedCapturer(std::wstring shareUserSid = {}, bool meetingHdr = false)
      : dxgi_(std::move(shareUserSid), meetingHdr) {}

  FrameSource Source() const { return source_; }
  const std::string& SharedTextureName() const { return dxgi_.SharedTextureName(); }
  bool HasDxgiFrame() const { return dxgi_.HasFrame(); }

  void Reset() {
    dxgi_.ResetDesktop();
    gdi_.Reset();
    useGdi_ = false;
    initialTimeouts_ = 0;
    nextDxgiRetryUs_ = 0;
  }

  bool GrabFrame(int timeoutMs, std::vector<uint8_t>& outBgra,
                 int& outW, int& outH, bool useCached,
                 int gdiW = 0, int gdiH = 0, const std::wstring* expectedDesktop = nullptr) {
    if (!useGdi_ || NowMicros() >= nextDxgiRetryUs_) {
      auto status = GrabDxgi(timeoutMs, outBgra, outW, outH, expectedDesktop);
      if (status == CaptureStatus::AccessLost) {
        dxgi_.ReleaseDuplicatorOnly();
        status = GrabDxgi(timeoutMs, outBgra, outW, outH, expectedDesktop);
      }
      if (status == CaptureStatus::Error && dxgi_.DisableSharedTexture())
        status = GrabDxgi(timeoutMs, outBgra, outW, outH, expectedDesktop);
      if (status == CaptureStatus::Ok) {
        if (useGdi_ || initialTimeouts_ != 0) gdi_.Reset();
        useGdi_ = false;
        initialTimeouts_ = 0;
        source_ = FrameSource::Dxgi;
        return true;
      }
      if (status == CaptureStatus::Timeout && dxgi_.HasFrame()) {
        source_ = FrameSource::DxgiCached;
        return useCached && dxgi_.CopyLatestWithCursor(outBgra, outW, outH);
      }
      // A newly created duplicator can time out before its initial image.
      // Supply a GDI picture while giving it a few frame intervals to warm up.
      if (status != CaptureStatus::Timeout || ++initialTimeouts_ >= kInitialDxgiTimeouts) {
        dxgi_.ReleaseDuplicatorOnly();
        useGdi_ = true;
        initialTimeouts_ = 0;
        nextDxgiRetryUs_ = NowMicros() + kGdiDxgiRecoveryIntervalMs * 1000ULL;
      }
    }

    std::wstring deskName;
    source_ = FrameSource::Gdi;
    return gdi_.CaptureFrame(outBgra, outW, outH, deskName, gdiW, gdiH, expectedDesktop);
  }

 private:
  CaptureStatus GrabDxgi(int timeoutMs, std::vector<uint8_t>& outBgra, int& outW, int& outH,
                         const std::wstring* expectedDesktop) {
    if (!dxgi_.IsInitialized() && !dxgi_.InitOrRecreate()) return CaptureStatus::Error;
    if (expectedDesktop && _wcsicmp(dxgi_.DesktopName().c_str(), expectedDesktop->c_str()) != 0) {
      return CaptureStatus::Error;
    }
    return dxgi_.CaptureFrame(timeoutMs, outBgra, outW, outH);
  }

  DxgiCapturer dxgi_;
  GdiCapturer gdi_;
  FrameSource source_ = FrameSource::Dxgi;
  bool useGdi_ = false;
  int initialTimeouts_ = 0;
  uint64_t nextDxgiRetryUs_ = 0;
};

int RunSecureFrameMode(const Config& cfg) {
  if (cfg.width < 2 || cfg.height < 2 || (cfg.width & 1) || (cfg.height & 1)) {
    return 2;
  }
  const int outW = cfg.width;
  const int outH = cfg.height;
  const bool nv12 = cfg.mode != "secure-bgra";
  const uint64_t frameIntervalUs = 1000000ULL / static_cast<uint64_t>(cfg.fps);
  const int acquireTimeoutMs = static_cast<int>(std::clamp(frameIntervalUs / 2000, 1ULL, 8ULL));

  UnifiedCapturer capturer(cfg.shareUserSid);
  SecureFrameTimer frameTimer;
  std::vector<uint8_t> rawBgra;
  std::vector<uint8_t> scaledBgra;
  std::vector<uint8_t> packedNv12;
  if (nv12) packedNv12.resize(static_cast<size_t>((outW + 3) & ~3) * outH * 3 / 2);

  std::wstring activeDesktop;
  bool inSecure = false;
  uint64_t lastEmitUs = 0;

  while (!g_stop.load(std::memory_order_acquire)) {
    const uint64_t tickStart = NowMicros();
    std::wstring deskName;
    const bool queried = QueryInputDesktopName(deskName);

    if (queried && _wcsicmp(activeDesktop.c_str(), deskName.c_str()) != 0) {
      capturer.Reset();
      activeDesktop = deskName;
      inSecure = !IsDefaultDesktopName(deskName);
      if (!EmitStatePacket(inSecure, deskName)) return 0;
      lastEmitUs = 0;
    }

    if (!queried || (cfg.onlySecureDesktop && !inSecure)) {
      frameTimer.WaitForNextFrame(frameIntervalUs);
      continue;
    }

    int srcW = 0, srcH = 0;
    // DXGI only reports changes. Keep the negotiated cadence while the
    // secure desktop is static, using the current desktop's cached frame
    // if no new picture or cursor update is available on this tick.
    const bool useCached = inSecure || lastEmitUs == 0 ||
                           tickStart - lastEmitUs >= kKeepaliveIntervalMs * 1000ULL;
    const int timeoutMs = inSecure && capturer.HasDxgiFrame() ? 0 : acquireTimeoutMs;
    const uint64_t captureStart = NowMicros();
    const bool haveFrame = capturer.GrabFrame(timeoutMs, rawBgra, srcW, srcH, useCached,
                                            outW, outH, &activeDesktop);
    const uint64_t now = NowMicros();

    if (haveFrame && srcW > 0 && srcH > 0) {
      // The input desktop may have switched while acquiring or reading back the image.
      if (!QueryInputDesktopName(deskName) || _wcsicmp(activeDesktop.c_str(), deskName.c_str()) != 0) {
        frameTimer.WaitForNextFrame(frameIntervalUs);
        continue;
      }
      const auto& textureName = capturer.SharedTextureName();
      if (capturer.Source() != UnifiedCapturer::FrameSource::Gdi && !textureName.empty()) {
        uint8_t frameInfo[4];
        const auto source = static_cast<uint32_t>(capturer.Source());
        WriteBE32(frameInfo, (source << 30) | static_cast<uint32_t>(std::min<uint64_t>(now - captureStart, 0x3fffffff)));
        if (!EmitBinaryPacket(kPacketSharedTexture, static_cast<uint32_t>(srcW), static_cast<uint32_t>(srcH), now,
                              textureName.data(), static_cast<uint32_t>(textureName.size()), frameInfo)) return 0;
        lastEmitUs = now;
        frameTimer.WaitForNextFrame(frameIntervalUs);
        continue;
      }
      const auto* pixels = &rawBgra;
      if (srcW != outW || srcH != outH) {
        scaledBgra.resize(static_cast<size_t>(outW) * outH * 4);
        ScaleBgraFit(rawBgra.data(), srcW, srcH, srcW * 4, scaledBgra.data(), outW, outH);
        pixels = &scaledBgra;
      }
      uint8_t frameInfo[4];
      if (nv12) {
        BgraToYuv420Bt709<true>(pixels->data(), outW, outH, packedNv12.data());
        pixels = &packedNv12;
        // Two source bits and the elapsed GrabFrame time (including DXGI wait).
        const auto source = static_cast<uint32_t>(capturer.Source());
        WriteBE32(frameInfo, (source << 30) | static_cast<uint32_t>(std::min<uint64_t>(now - captureStart, 0x3fffffff)));
      }
      if (!EmitBinaryPacket(nv12 ? kPacketNv12Frame : kPacketBgraFrame, static_cast<uint32_t>(outW),
                            static_cast<uint32_t>(outH), now,
                            pixels->data(), static_cast<uint32_t>(pixels->size()), nv12 ? frameInfo : nullptr)) {
        return 0;
      }
      lastEmitUs = now;
    }

    frameTimer.WaitForNextFrame(frameIntervalUs);
  }
  return 0;
}

int RunY4mI420Mode(const Config& cfg) {
  const uint64_t frameIntervalUs = 1000000ULL / static_cast<uint64_t>(cfg.fps);
  const int acquireTimeoutMs = static_cast<int>(std::clamp(frameIntervalUs / 2000, 1ULL, 8ULL));
  UnifiedCapturer capturer({}, cfg.mode == "y4m-i420-hdr");
  SecureFrameTimer frameTimer;
  std::vector<uint8_t> rawBgra;
  std::vector<uint8_t> scaledBgra;
  std::vector<uint8_t> i420;

  int outW = cfg.width;
  int outH = cfg.height;
  bool headerSent = false;
  uint64_t lastEmitUs = 0;

  while (!g_stop.load(std::memory_order_acquire)) {
    uint64_t tickStart = NowMicros();
    int srcW = 0, srcH = 0;
    const bool keepalive = lastEmitUs == 0 || tickStart - lastEmitUs >= kKeepaliveIntervalMs * 1000ULL;
    const bool haveFrame = capturer.GrabFrame(acquireTimeoutMs, rawBgra, srcW, srcH, keepalive);
    uint64_t now = NowMicros();

    if (haveFrame && srcW > 0 && srcH > 0) {
      if (!headerSent) {
        if (outW < 2 || outH < 2 || (outW & 1) || (outH & 1)) {
          ComputeAutoOutputSize(srcW, srcH, outW, outH);
        }
        scaledBgra.resize(static_cast<size_t>(outW) * outH * 4);
        i420.resize(static_cast<size_t>(outW) * outH * 3 / 2);
        char header[128];
        int len = std::snprintf(header, sizeof(header),
                                "YUV4MPEG2 W%d H%d F%d:1 Ip A1:1 C420mpeg2\n",
                                outW, outH, cfg.fps);
        if (len <= 0 || !WriteAllStdout(header, static_cast<size_t>(len))) return 0;
        headerSent = true;
      }

      ScaleBgraFit(rawBgra.data(), srcW, srcH, srcW * 4, scaledBgra.data(), outW, outH);
      BgraToYuv420Bt709<false>(scaledBgra.data(), outW, outH, i420.data());
      if (!WriteAllStdout("FRAME\n", 6) ||
          !WriteAllStdout(i420.data(), i420.size()) ||
          std::fflush(stdout) != 0) {
        return 0;
      }
      lastEmitUs = now;
    }

    frameTimer.WaitUntil(tickStart + frameIntervalUs);
  }
  return 0;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
  EnableDpiAwareness();
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  _setmode(_fileno(stdout), _O_BINARY);
  _setmode(_fileno(stdin), _O_BINARY);

  Config cfg;
  if (!ParseArgs(argc, argv, cfg)) {
    std::fprintf(stderr, "Invalid arguments\n");
    CoUninitialize();
    return 2;
  }

  if (cfg.mode == "self-test") {
    int rc = RunSelfTest();
    CoUninitialize();
    return rc;
  }

  StartStdinWatchdog();
  int rc = 0;
  if (cfg.mode == "secure-bgra" || cfg.mode == "secure-nv12" || cfg.mode == "secure-dxgi") {
    rc = RunSecureFrameMode(cfg);
  } else {
    rc = RunY4mI420Mode(cfg);
  }

  CoUninitialize();
  return rc;
}
