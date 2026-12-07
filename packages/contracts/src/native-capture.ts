import type { ScreenShareFrameCadence } from './screen-share-quality.js';

/** Loopback-only helper protocol. The capability travels in a URL fragment, never a server query. */
export const NATIVE_CAPTURE_PROTOCOL = 'babagan-native-v1';
export const NATIVE_RTP_PROTOCOL = 'meeting-native-rtp-v1';
export const NATIVE_CAPTURE_PACKET_MAGIC = 0x424e4331;
export const NATIVE_CAPTURE_HEADER_BYTES = 16;
export const NATIVE_CAPTURE_MAX_PIXELS = 8_294_400;
export const NATIVE_CAPTURE_RAW_PREVIEW_LEASE_MS = 3_000;
export const NATIVE_VIDEO_CODECS = ['av1', 'h265', 'h264'] as const;
export type NativeVideoCodec = typeof NATIVE_VIDEO_CODECS[number];

/** Leave room for packet overhead and the selected system-audio stream. */
export function screenVideoBitrateBudget(wireBps: number, audioBps = 128_000): number {
  return Math.floor(wireBps / 1.12 - audioBps);
}
export type NativeCaptureRawFrameRate = 15 | 'full';
export type NativeCaptureSourcePolicy = 'single-active-monitor';
export interface NativeCaptureSourceProof {
  kind: 'sole-active-monitor'; activeDisplayCount: 1; outputIndex: 0;
}
export type NativeCaptureVideoHeight = 1080 | 2160;
export interface NativeCaptureStart {
  frameRate: 30 | 60; sourcePolicy?: NativeCaptureSourcePolicy; gpuRtp?: true;
  /** Open an NVENC input under a personal GPU lease without delivering raw frames to the browser. */
  nvencPreview?: true;
  /** The requested short-edge limit for an authorized personal capture. */
  captureHeight?: NativeCaptureVideoHeight;
}
export interface NativeCaptureFormat {
  type: 'format'; format: 'I420'; width: number; height: number; frameRate: 30 | 60;
  source?: NativeCaptureSourceProof;
  /** The short-edge limit accepted for an authorized personal capture. */
  maxVideoHeight?: NativeCaptureVideoHeight;
  /** Present only when the helper serves per-capture HTTP diagnostics. */
  statsId?: string;
  /** Allows an authenticated PUT to /capture-raw-rate/{statsId}?fps=15 or ?fps=full. The preview limit requires renewal. */
  rawFrameRateControl?: true;
  /** Older clients use /nvenc/{statsId}?bitrate={bps} for H.264 Annex B units. */
  nativeEncoder?: 'h264_nvenc';
  /** Independently verified encoders selectable with an additional &codec= query. */
  nativeCodecs?: NativeVideoCodec[];
  /** Codecs available on a capture-bound GStreamer WebRTC sender. */
  nativeRtpCodecs?: NativeVideoCodec[];
}
/** A capture lease with no raw pixel records. The selected screen is captured by the native RTP sender. */
export interface NativeCaptureGpuFormat extends Omit<NativeCaptureFormat, 'format'> {
  format: 'D3D11';
  nvencPreview?: true;
}
export interface NativeCaptureCounters {
  type: 'stats'; capturedFrames: number; sentFrames: number; droppedFrames: number;
  dxgiFrames?: number;
  filteredFrames?: number;
  captureCadence?: ScreenShareFrameCadence;
  /** Actual pixel changes, distinct from periodically sampled unchanged desktop frames. */
  contentChangedFrames?: number;
  /** Preview frames coalesced by the raw delivery limit, separate from transport drops. */
  throttledFrames?: number;
}
export type NativeCaptureMessage = NativeCaptureFormat | NativeCaptureCounters
  | { type: 'error'; code: string; message: string } | { type: 'stopped' };
// Binary messages: BE uint32 magic, BE uint32 sequence, BE float64 capture Unix microseconds,
// followed by exactly width*height*3/2 bytes of planar I420 BT.709 limited-range pixels.
// NVENC record: BE uint32 record size, BE uint64 capture Unix microseconds, byte key flag (0/1),
// then one encoded frame (Annex B for H.264/HEVC or low-overhead OBUs for AV1).
// X-Native-Video-Codec identifies the active RFC 6381 codec for HEVC and AV1.
