import { Type, type Static } from '@sinclair/typebox';

const exact = { additionalProperties: false } as const;
const count = Type.Integer({ minimum: 0, maximum: 1_000_000 });
const packets = Type.Object({ sent: count, lost: count, unknown: count }, exact);

export const RTP_LOSS_MAX_WINDOWS = 12;
export const RtpLossWindowSchema = Type.Object({
  streamId: Type.String({ pattern: '^[a-f0-9]{16}$' }),
  startedAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  durationMs: Type.Literal(2000),
  video: packets,
  fec: packets,
  rtx: packets
}, exact);
export const RtpLossWindowsSchema = Type.Array(RtpLossWindowSchema, { minItems: 1, maxItems: RTP_LOSS_MAX_WINDOWS });
export type RtpLossWindow = Static<typeof RtpLossWindowSchema>;

export function rtpLossCountsConsistent({ video, fec, rtx }: RtpLossWindow): boolean {
  return [video, fec, rtx].every(({ sent, lost, unknown }) => lost + unknown <= sent);
}
