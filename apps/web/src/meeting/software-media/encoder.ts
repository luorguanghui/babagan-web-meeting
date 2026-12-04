import type { ScreenShareKeyframeRepair, ScreenShareNativeCadence } from '@meeting/contracts';
import type { NvencImplementation, ProjectVideoCodecName } from './video-codecs.js';
export interface ProjectStats {
  /** Sender's local performance.now() deadline for the first measured rate correction in this episode. */
  nativeRateRecoveryUntil?: number;
  /** Bitrate of the current helper stream, confirmed by its first accepted encoded keyframe. */
  nativeEffectiveVideoBps?: number;
  nativeEncoderReconnects?: number;
  viewerDecodedFps?: number; viewerReceivedBps?: number;
  /** Generation of the video decoder configuration observed by the viewer. */
  receiveGeneration?: number;
  implementation?: NvencImplementation;
  nativeCadence?: ScreenShareNativeCadence;
  keyframeRepair?: ScreenShareKeyframeRepair;
  sentFrames?: number; sentFps?: number;
  mediaBufferedBytes?: number; keyframeRequests?: number; firstDecodeAfterChannelMs?: number;
  audioBlocked?: boolean;
  rawFps?: number; encodedFps?: number; decodedFps?: number; renderedFps?: number; encodedBps?: number; sentBps?: number;
  codec: ProjectVideoCodecName; width: number; height: number; rawFrames: number; encodedFrames: number;
  encodedBytes: number; queueDrops: number; expiredDrops: number; encodeMs: number; filter: number;
  sentBytes: number; receivedBytes: number; decodedFrames: number; renderedFrames: number; droppedFrames: number;
  videoBps: number; wireBps: number;
}
export function emptyStats(codec: ProjectVideoCodecName = 'h264'): ProjectStats {
  return { codec, width: 0, height: 0, rawFrames: 0, encodedFrames: 0, encodedBytes: 0, queueDrops: 0, expiredDrops: 0,
    encodeMs: 0, filter: 1, sentBytes: 0, receivedBytes: 0, decodedFrames: 0, renderedFrames: 0, droppedFrames: 0, videoBps: 0, wireBps: 0 };
}
