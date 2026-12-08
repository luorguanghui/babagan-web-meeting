/**
 * Chromium otherwise starts probing against a default 5Mbps maximum even when
 * the RTP sender has a higher per-viewer cap. These are startup/maximum hints,
 * never a minimum rate; congestion control and sender budgets remain active.
 */
export function withNativeScreenBitrateHints(sdp: string, maxBitrate: number): string {
  if (!Number.isFinite(maxBitrate) || maxBitrate < 1000 || maxBitrate > 40_000_000) return sdp;
  const kbps = Math.floor(maxBitrate / 1000);
  const ending = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const result: string[] = [];
  for (let index = 0; index < lines.length;) {
    if (!lines[index].startsWith('m=')) { result.push(lines[index++]); continue; }
    const start = index++;
    while (index < lines.length && !lines[index].startsWith('m=')) index++;
    const section = lines.slice(start, index);
    if (!/^m=video\s+(?!0(?:\s|\/))\d+\s/.test(section[0])) { result.push(...section); continue; }
    const payloads = new Set(section[0].split(/\s+/).slice(3));
    const codecs = new Set(section.flatMap(line => {
      const match = /^a=rtpmap:(\d+)\s+(H264|H265|AV1|VP8|VP9)\/90000(?:\s|$)/i.exec(line);
      return match && payloads.has(match[1]) ? [match[1]] : [];
    }));
    const configured = new Set<string>();
    const hints = `x-google-start-bitrate=${kbps};x-google-max-bitrate=${kbps}`;
    const updated = section.map(line => {
      const match = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
      if (!match || !codecs.has(match[1])) return line;
      configured.add(match[1]);
      const params = match[2].split(';').map(value => value.trim()).filter(value => value && !/^x-google-(start|max)-bitrate\s*=/i.test(value));
      return `a=fmtp:${match[1]} ${[...params, hints].join(';')}`;
    });
    for (const line of updated) {
      result.push(line);
      const match = /^a=rtpmap:(\d+)\s/.exec(line);
      if (match && codecs.has(match[1]) && !configured.has(match[1])) result.push(`a=fmtp:${match[1]} ${hints}`);
    }
  }
  return result.join(ending);
}

const videoEncoderAttribute = 'a=x-babagan-rtp-video-encoder:';
const nativeRtpRetryAttribute = 'a=x-babagan-native-rtp-retry:1';
const hevcDataChannelAttribute = 'a=x-babagan-hevc-datachannel:1';
type RtpVideoEncoder = 'nvenc' | 'browser';

export function advertiseRtpVideoEncoder(sdp: string, encoder: RtpVideoEncoder): string {
  if (!/^m=video /m.test(sdp)) return sdp;
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${videoEncoderAttribute}${encoder}$1`);
}

export function advertiseNativeRtpRetry(sdp: string): string {
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${nativeRtpRetryAttribute}$1`);
}

export function supportsNativeRtpRetry(sdp: string): boolean {
  return sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).includes(nativeRtpRetryAttribute);
}

export function advertiseHevcDataChannel(sdp: string): string {
  return sdp.replace(/(\r?\n)(?=m=)/, `$1${hevcDataChannelAttribute}$1`);
}

export function supportsHevcDataChannel(sdp: string): boolean {
  return sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/).includes(hevcDataChannelAttribute);
}

export function readRtpVideoEncoder(sdp: string): RtpVideoEncoder | undefined {
  const session = sdp.split(/\r?\nm=/, 1)[0].split(/\r?\n/);
  const values = session.filter(line => line.startsWith(videoEncoderAttribute));
  if (values.length !== 1) return;
  const encoder = values[0].slice(videoEncoderAttribute.length);
  return encoder === 'nvenc' || encoder === 'browser' ? encoder : undefined;
}

/** Give native screen audio its own WebRTC sync group so its buffer cannot hold back interactive video. */
export function withIndependentNativeScreenAudio(sdp: string): string {
  return sdp.split(/(?=^m=)/m).map(section => section.startsWith('m=audio ')
    ? section.replace(/^(a=msid:|a=ssrc:\d+ msid:)babagan-screen(?=[ \t]|\r?$)/gm, '$1babagan-screen-audio')
    : section).join('');
}

export function hasActiveMedia(sdp: string, kind: 'video' | 'audio' | 'application', offer = false): boolean {
  const section = sdp.split(/\r?\nm=/).find(part => part.startsWith(`${kind} `));
  if (!section) return false;
  const port = Number(section.split(' ', 2)[1]?.split('/')[0]);
  return Number.isInteger(port) && (port > 0 || offer && port === 0 && /^a=bundle-only\r?$/m.test(section))
    && !/^a=inactive\r?$/m.test(section);
}

export function readHevcLevel(sdp: string, receiver = false): number | undefined {
  const section = sdp.split(/\r?\nm=/).find(part => part.startsWith('video '));
  if (!section) return;
  const payload = /^a=rtpmap:(\d+) H265\/90000\r?$/im.exec(section)?.[1];
  if (!payload || !section.split(/\r?\n/, 1)[0].split(/\s+/).slice(3).includes(payload)) return;
  const fmtp = new RegExp(`^a=fmtp:${payload} ([^\\r\\n]+)`, 'm').exec(section)?.[1] ?? '';
  const level = /(?:^|;)\s*level-id=(\d{1,3})(?:\s*;|\s*$)/i.exec(fmtp)?.[1];
  const maximum = receiver ? /(?:^|;)\s*max-recv-level-id=(\d{1,3})(?:\s*;|\s*$)/i.exec(fmtp)?.[1] : undefined;
  return Number(maximum ?? level ?? 93);
}
