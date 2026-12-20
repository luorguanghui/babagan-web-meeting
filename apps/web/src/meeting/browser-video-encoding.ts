import { NATIVE_VIDEO_CODECS } from '@meeting/contracts';
import { hevcFirstVideoCodecs, type ScreenSharePublishOptions } from './screen-share.js';
import { applyScreenVideoCodecPreference } from './video-codec-preference.js';
import { computeResolutionScale } from './screen-resolution.js';

export type BrowserEncodingPreference = 'hardware' | 'compatible';
export interface NativeAutoCodecSelection {
  hardwareAv1Profiles: string[];
  hardwareProfiles?: string[];
  offerHevc?: boolean;
  preferHevc?: boolean;
}

interface NegotiatedScreenEncoding { codec: RTCRtpCodecParameters; scalabilityMode?: 'L1T1' }

function nativeAutoTypes(offerHevc: boolean, preferHevc = false) {
  const codecs = preferHevc ? hevcFirstVideoCodecs : NATIVE_VIDEO_CODECS;
  return [...codecs.filter(codec => offerHevc || codec !== 'h265'), 'vp8'].map(codec => 'video/' + codec);
}
const repairCodec = /^video\/(?:rtx|red|ulpfec|flexfec-03)$/i;

function av1Profile(codec: RTCRtpCodec): string {
  return /(?:^|;)\s*profile\s*=\s*(\d+)\s*(?:;|$)/i.exec(codec.sdpFmtpLine ?? '')?.[1] ?? '0';
}

// SDP answers may lower the level or reorder fmtp parameters while retaining the same codec profile.
function profileKey(codec: RTCRtpCodec): string {
  const mime = codec.mimeType.toLowerCase();
  const params = new URLSearchParams((codec.sdpFmtpLine ?? '').toLowerCase().split(';').map(p => p.trim()).join('&'));
  if (mime === 'video/av1') return mime + '/' + av1Profile(codec);
  if (mime === 'video/h264') return [mime, params.get('packetization-mode') ?? '0', (params.get('profile-level-id') ?? '42e01f').slice(0, 4)].join('/');
  if (mime === 'video/h265') return [mime, params.get('profile-id') ?? '1', params.get('tier-flag') ?? '0'].join('/');
  return mime;
}

function negotiatedChoices(selection: NativeAutoCodecSelection, codecs: RTCRtpCodecParameters[]): NegotiatedScreenEncoding[] {
  const types = nativeAutoTypes(selection.offerHevc === true, selection.preferHevc);
  const byCodec = types.flatMap(type => codecs.filter(c => c.mimeType.toLowerCase() === type));
  const hardware = selection.hardwareProfiles ?? selection.hardwareAv1Profiles.map(p => 'video/av1/' + p);
  const efficient = hardware.flatMap(key => byCodec.filter(c => profileKey(c) === key));
  const ordered = [...new Set([...efficient, ...byCodec])];
  if (selection.preferHevc) {
    ordered.sort((a, b) => types.indexOf(a.mimeType.toLowerCase()) - types.indexOf(b.mimeType.toLowerCase()));
  }
  return ordered.map(codec => {
    if (codec.mimeType.toLowerCase() === 'video/av1' && efficient.includes(codec)) return { codec, scalabilityMode: 'L1T1' };
    return { codec };
  });
}

export function negotiatedNativeScreenEncoding(selection: NativeAutoCodecSelection, codecs: RTCRtpCodecParameters[]) {
  return negotiatedChoices(selection, codecs)[0];
}

export async function setScreenVideoEncoding(sender: RTCRtpSender, limits: RTCRtpEncodingParameters, selection?: NativeAutoCodecSelection): Promise<void> {
  const write = (parameters: RTCRtpSendParameters, choice?: NegotiatedScreenEncoding) => sender.setParameters({
    ...parameters,
    encodings: [{ ...parameters.encodings[0], ...limits, ...choice }],
    degradationPreference: 'maintain-resolution'
  });
  let parameters = sender.getParameters();
  const choices = selection ? negotiatedChoices(selection, parameters.codecs ?? []) : [];
  for (const selected of choices) {
    // The answerer can reorder the offer. Pin a common codec on the sending encoding.
    // Older senders may reject a scalability hint or the explicit codec itself.
    const attempts = selected.scalabilityMode ? [selected, { codec: selected.codec }] : [selected];
    for (const choice of attempts) {
      try { await write(parameters, choice); return; }
      catch { parameters = sender.getParameters(); }
    }
  }
  await write(parameters);
}

export async function applyBrowserVideoCodecPreference(
  transceiver: RTCRtpTransceiver, options: ScreenSharePublishOptions,
  preference: BrowserEncodingPreference, settings: MediaTrackSettings, transport?: 'p2p' | 'cloudflare-hevc'
): Promise<NativeAutoCodecSelection | undefined> {
  const capabilities = typeof RTCRtpSender !== 'undefined' ? RTCRtpSender.getCapabilities?.('video')?.codecs : undefined;
  const nativeAuto = (options.nativeCapture === true || transport === 'cloudflare-hevc') && options.codec === 'auto';
  if ((nativeAuto || (preference === 'hardware' && options.codec === 'h264')) && capabilities?.length
    && typeof transceiver.setCodecPreferences === 'function') {
    const allowHevc = nativeAuto && (transport === 'p2p' || transport === 'cloudflare-hevc');
    const preferHevc = nativeAuto && (options.encodingEngine === 'native-hevc-first' || transport === 'cloudflare-hevc');
    const candidates = capabilities.filter(c => {
      const type = c.mimeType.toLowerCase();
      if (type === 'video/av1' || type === 'video/vp8') return nativeAuto;
      if (type === 'video/h265') return allowHevc;
      return type === 'video/h264' && /(?:^|;)\s*packetization-mode\s*=\s*1\s*(?:;|$)/i.test(c.sdpFmtpLine ?? '');
    });
    const support = await probeEncoders(candidates, options, settings);
    // Explicit H264 hardware mode restricts the offer to verified profiles if available.
    const preferred = nativeAuto ? orderNativeAutoCodecs(capabilities, support, allowHevc, preferHevc)
      : candidates.filter(c => support.get(c)?.powerEfficient && support.get(c)?.supported)
        .sort((a, b) => Number(/profile-level-id\s*=\s*64/i.test(b.sdpFmtpLine ?? '')) - Number(/profile-level-id\s*=\s*64/i.test(a.sdpFmtpLine ?? '')));
    try {
      if (preferred.length) {
        transceiver.setCodecPreferences(preferred.concat(capabilities.filter(c => repairCodec.test(c.mimeType))));
        if (!nativeAuto) return;
        const hardwareAv1 = preferred.filter(c => c.mimeType.toLowerCase() === 'video/av1' && support.get(c)?.powerEfficient);
        const hardwareProfiles = preferred.filter(codec => support.get(codec)?.powerEfficient && support.get(codec)?.supported);
        return { hardwareAv1Profiles: hardwareAv1.map(av1Profile), hardwareProfiles: hardwareProfiles.map(profileKey),
          offerHevc: preferred.some(c => c.mimeType.toLowerCase() === 'video/h265'), ...(preferHevc ? { preferHevc } : {}) };
      }
    } catch { /* An unsupported hint must retain the established codec path. */ }
  }
  applyScreenVideoCodecPreference(transceiver, options.codec);
}

async function probeEncoders(codecs: RTCRtpCodec[], options: ScreenSharePublishOptions, settings: MediaTrackSettings) {
  const support = new Map<RTCRtpCodec, MediaCapabilitiesInfo>();
  const mediaCapabilities = typeof navigator !== 'undefined' ? navigator.mediaCapabilities : undefined;
  if (!codecs.length || !mediaCapabilities?.encodingInfo) return support;
  const scale = computeResolutionScale(settings) ?? 1;
  const width = Math.round((settings.width || 1920) / scale);
  const height = Math.round((settings.height || 1080) / scale);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1000); });
  try {
    // Each profile races the same deadline so a slow query cannot discard a completed one.
    await Promise.all(codecs.map(async codec => {
      try {
        const info = await Promise.race([deadline, mediaCapabilities.encodingInfo({ type: 'webrtc', video: {
          contentType: [codec.mimeType, codec.sdpFmtpLine].filter(Boolean).join(';'),
          width, height, bitrate: options.maxBitrate, framerate: options.frameRate
        } })]);
        if (info) support.set(codec, info);
      } catch { /* A failed probe leaves this advertised profile unclassified. */ }
    }));
  } finally { clearTimeout(timer); }
  return support;
}

function orderNativeAutoCodecs(capabilities: RTCRtpCodec[], support: Map<RTCRtpCodec, MediaCapabilitiesInfo>, allowHevc: boolean, preferHevc: boolean) {
  const probeRank = (codec: RTCRtpCodec) => {
    const info = support.get(codec);
    return info ? Number(!(info.supported && info.powerEfficient)) : 2;
  };
  const byCodec = nativeAutoTypes(allowHevc, preferHevc).flatMap(type => capabilities
    .filter(c => c.mimeType.toLowerCase() === type && (type === 'video/vp8' || support.get(c)?.supported !== false)
      && (type !== 'video/h265' || (support.get(c)?.supported && support.get(c)?.powerEfficient && support.get(c)?.smooth !== false)))
    .sort((a, b) => probeRank(a) - probeRank(b) || h264ProfileRank(a) - h264ProfileRank(b)));
  return preferHevc ? byCodec : byCodec.sort((a, b) => Number(probeRank(b) === 0) - Number(probeRank(a) === 0));
}

function h264ProfileRank(codec: RTCRtpCodec): number {
  if (/profile-level-id\s*=\s*64/i.test(codec.sdpFmtpLine ?? '')) return 1;
  if (/profile-level-id\s*=\s*42/i.test(codec.sdpFmtpLine ?? '')) return 2;
  return 3;
}
