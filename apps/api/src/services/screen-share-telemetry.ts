import { createHmac } from 'node:crypto';

const maxLoggedSdpLength = 4_096;
const videoMediaLine = /^m=video[ \t]+\d{1,5}(?:\/\d{1,5})?[ \t]+(?:UDP\/TLS\/|TCP\/TLS\/)?RTP\/(?:S?AVPF?)[ \t]+(\d{1,3}(?:[ \t]+\d{1,3})*)$/;
const mediaDirection = /^a=(?:sendonly|recvonly|sendrecv|inactive|bundle-only)$/;
const videoRtpMap = /^(?:AV1|H264|H265|VP8|VP9|rtx|red|ulpfec|flexfec-03)\/90000$/i;
const numericFmtp = /^(?:profile|profile-id|profile-space|tier|tier-flag|level-idx|level-id|max-recv-level-id|level-asymmetry-allowed|packetization-mode|apt|max-fs|max-fr|max-mbps|x-google-(?:start|max)-bitrate)=\d{1,8}$/i;
const otherFmtp = /^(?:profile-level-id=[0-9a-f]{6}|interop-constraints=[0-9a-f]{12}|tx-mode=(?:SRST|MRST|MRMT))$/i;

export function screenShareMeetingKey(cookieSecret: string, meetingId: string): string {
  return createHmac('sha256', cookieSecret).update('screen-share-quality:').update(meetingId).digest('hex').slice(0, 32);
}

function videoAttributeForLog(line: string, payloads: ReadonlySet<string>): string | undefined {
  if (mediaDirection.test(line)) return line;
  const attribute = /^a=(rtpmap|fmtp):(\d{1,3})[ \t]+(.+)$/.exec(line);
  if (!attribute || !payloads.has(attribute[2])) return;
  const [, type, payload, value] = attribute;
  if (type === 'rtpmap') return videoRtpMap.test(value) ? `a=rtpmap:${payload} ${value}` : undefined;
  const parameters = value.split(';').map(parameter => parameter.trim().replace(/[ \t]*=[ \t]*/, '='))
    .filter(parameter => numericFmtp.test(parameter) || otherFmtp.test(parameter));
  if (parameters.length) return `a=fmtp:${payload} ${parameters.join(';')}`;
}

/** Keep only the fields needed to explain screen video codec negotiation. */
export function videoSdpForLogging(sdp: string): string {
  const section = sdp.split(/(?=^m=)/m).find(part => /^m=video[ \t]/.test(part));
  const [header, ...attributes] = section?.split(/\r?\n/) ?? [];
  const media = videoMediaLine.exec(header?.trimEnd() ?? '');
  if (!media || media[0].length > maxLoggedSdpLength) return '';
  const payloads = new Set(media[1].split(/[ \t]+/));
  let result = media[0];
  for (const line of attributes) {
    const attribute = videoAttributeForLog(line.trimEnd(), payloads);
    if (attribute && result.length + attribute.length + 1 <= maxLoggedSdpLength) result += '\n' + attribute;
  }
  return result;
}
