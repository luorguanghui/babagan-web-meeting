import type { NativeVideoCodec } from '@meeting/contracts';

export const nvencProtocols = { av1: 'av1_nvenc', h265: 'hevc_nvenc', h264: 'h264_nvenc' } as const;
export type ProjectVideoCodecName = NativeVideoCodec | 'vp8';
export type NvencImplementation = typeof nvencProtocols[NativeVideoCodec];

export function protocolCodec(protocol: string): NativeVideoCodec | undefined {
  if (protocol === nvencProtocols.av1) return 'av1';
  if (protocol === nvencProtocols.h265) return 'h265';
  if (protocol === nvencProtocols.h264) return 'h264';
}

export function decoderCodecName(codec: string): ProjectVideoCodecName | undefined {
  if (codec === 'vp8') return 'vp8';
  if (/^avc1\.[0-9a-fA-F]{6}$/.test(codec)) return 'h264';
  if (/^av01\.[0-2]\.(?:[0-2][0-9]|3[01])[MH]\.(?:08|10|12)$/.test(codec)) return 'av1';
  if (/^hev1\.[ABC]?[0-9]{1,2}\.[0-9a-fA-F]{1,8}\.[LH][0-9]{1,3}(?:\.[0-9a-fA-F]{1,2}){0,6}$/.test(codec)) return 'h265';
}
