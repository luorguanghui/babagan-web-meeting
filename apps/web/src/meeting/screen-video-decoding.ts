import { NATIVE_VIDEO_CODECS } from '@meeting/contracts';
import { hasActiveMedia } from './native-screen-sdp.js';
import { screenShareQualityPresets } from './screen-share.js';

const compatibleCodec = /^video\/(?:H264|H265|VP8|VP9)$/i;
const av1Codec = /^video\/AV1$/i;

export async function supportsHevcWebCodecs(level: number | undefined): Promise<boolean> {
  if (level === undefined || typeof VideoDecoder === 'undefined') return false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<undefined>(resolve => { timeout = setTimeout(() => resolve(undefined), 750); });
    const info = await Promise.race([deadline, VideoDecoder.isConfigSupported({
      codec: `hev1.1.6.L${level}.B0`, codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true
    })]);
    return info?.supported === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

function activeVideoFormats(sdp: string, offer = false): Pick<RTCRtpCodec, 'mimeType' | 'sdpFmtpLine'>[] {
  if (!hasActiveMedia(sdp, 'video', offer)) return [];
  const section = sdp.split(/\r?\nm=/).find(part => part.startsWith('video '));
  if (!section) return [];
  const [media, ...attributes] = section.split(/\r?\n/);
  const payloads = new Set(media.split(/\s+/).slice(3));
  return attributes.flatMap(line => {
    const mapping = /^a=rtpmap:(\d+)\s+([\w-]+)\/90000$/i.exec(line);
    if (!mapping || !payloads.has(mapping[1])) return [];
    const prefix = `a=fmtp:${mapping[1]} `;
    return [{ mimeType: `video/${mapping[2]}`, sdpFmtpLine: attributes.find(value => value.startsWith(prefix))?.slice(prefix.length) }];
  });
}

/** A browser may advertise several choices. Only log a codec if the SDP is unambiguous. */
export function singleVideoCodec(sdp: string, offer: boolean) {
  const formats = new Set(activeVideoFormats(sdp, offer).map(({ mimeType }) => mimeType.toLowerCase())
    .filter(type => av1Codec.test(type) || compatibleCodec.test(type)));
  if (formats.size === 1) return NATIVE_VIDEO_CODECS.find(codec => formats.has('video/' + codec));
}

async function canDecodeAv1Efficiently(av1: Pick<RTCRtpCodec, 'mimeType' | 'sdpFmtpLine'>): Promise<boolean> {
  const capabilities = typeof navigator !== 'undefined' ? navigator.mediaCapabilities : undefined;
  if (!capabilities?.decodingInfo) return false;
  const { width, height, frameRate } = screenShareQualityPresets.motion;
  const contentType = [av1.mimeType, av1.sdpFmtpLine].filter(Boolean).join(';');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<undefined>(resolve => { timeout = setTimeout(() => resolve(undefined), 1_000); });
    const info = await Promise.race([deadline, capabilities.decodingInfo({
      type: 'webrtc', video: { contentType, width, height, framerate: frameRate, bitrate: 8_000_000 }
    })]);
    return !!(info?.supported && info.smooth && info.powerEfficient);
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export async function preferEfficientAv1Decoding(
  pc: RTCPeerConnection, answer: RTCSessionDescriptionInit, canRetryNativeCodec: boolean, isCurrent: () => boolean
): Promise<RTCSessionDescriptionInit> {
  if (!answer.sdp || !isCurrent()) return answer;
  const formats = activeVideoFormats(answer.sdp);
  const av1 = formats.find(codec => av1Codec.test(codec.mimeType));
  if (!av1 || (!canRetryNativeCodec && !formats.some(codec => compatibleCodec.test(codec.mimeType)))) return answer;

  const capabilities = typeof RTCRtpReceiver !== 'undefined' ? RTCRtpReceiver.getCapabilities?.('video')?.codecs : undefined;
  const compatible = capabilities?.filter(codec => !av1Codec.test(codec.mimeType));
  const transceiver = pc.getTransceivers().find(item => item.receiver.track.kind === 'video');
  if (!compatible?.some(codec => compatibleCodec.test(codec.mimeType)) || !transceiver?.setCodecPreferences
    || await canDecodeAv1Efficiently(av1) || !isCurrent()) return answer;

  try {
    transceiver.setCodecPreferences(compatible);
  } catch {
    return answer;
  }
  try {
    const preferred = await pc.createAnswer();
    if (preferred.sdp) {
      const negotiated = activeVideoFormats(preferred.sdp);
      if (negotiated.some(codec => compatibleCodec.test(codec.mimeType))
        && !negotiated.some(codec => av1Codec.test(codec.mimeType))) return preferred;
      if (canRetryNativeCodec && !hasActiveMedia(preferred.sdp, 'video')) return preferred;
    }
  } catch {
    // Keep the original answer if the browser cannot apply the receive preference.
  }
  if (isCurrent()) transceiver.setCodecPreferences([]);
  return answer;
}
