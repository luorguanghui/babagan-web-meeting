import { afterEach, expect, it, vi } from 'vitest';
import { ProjectPeerReceiver } from './peer-receiver.js';
import { ProjectPeerSender } from './peer-sender.js';
import { CONTROL_LABEL, MEDIA_LABEL, fragmentFrame } from './protocol.js';
import { parseControl } from './control.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function channel(label: string, protocol = '') {
  return { label, protocol, readyState: 'open', send: vi.fn<(s: string) => void>(), close: vi.fn(),
    onmessage: vi.fn<(event: { data: unknown }) => void>() };
}

it.each(['', 'h264_nvenc', 'av1_nvenc', 'hevc_nvenc'])('uses a hello compatible with sender protocol %s', async protocol => {
  const probe = vi.fn(async ({ codec }: VideoDecoderConfig) => {
    if (codec.startsWith('hev1')) throw new Error('Unrecognized HEVC profile');
    return { supported: true };
  });
  vi.stubGlobal('VideoDecoder', { isConfigSupported: probe });
  const control = channel(CONTROL_LABEL, protocol);
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: vi.fn() });
  receiver.acceptChannel(control as unknown as RTCDataChannel);
  // A datachannel may already report open while its open event is still queued.
  (control as unknown as RTCDataChannel).onopen?.call(control as unknown as RTCDataChannel, new Event('open'));
  await vi.waitFor(() => expect(control.send).toHaveBeenCalledTimes(protocol ? 2 : 1));
  const selected = ({ av1_nvenc: 'av1', hevc_nvenc: 'h265', h264_nvenc: 'h264' } as Record<string,string>)[protocol];
  // A dimensionless guess returning false must not prevent negotiation of the actual NVENC stream.
  if (selected) expect(parseControl(control.send.mock.calls[0][0])).toMatchObject({ type: 'feedback', generation: 0, receivedBytes: 0, decodedFrames: 0 });
  expect(parseControl(control.send.mock.calls.at(-1)![0])).toMatchObject({ type: 'hello', codecs: selected ? [selected] : ['h264', 'vp8'] });
  expect(probe).toHaveBeenCalledTimes(selected ? 0 : 2);
  await receiver.close();
});

it('reports actual unsupported configuration to the publisher before closing the viewer connection', async () => {
  vi.stubGlobal('VideoDecoder', { isConfigSupported: vi.fn(async (c: VideoDecoderConfig) => ({ supported: !c.codedWidth })) });
  const error = vi.fn(), control = channel(CONTROL_LABEL, 'hevc_nvenc');
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: error });
  receiver.acceptChannel(control as unknown as RTCDataChannel);
  control.onmessage({ data: JSON.stringify({ type: 'config', codec: 'hev1.1.6.L123.90', width: 1920, height: 1080, generation: 2, audio: false }) });
  await vi.waitFor(() => expect(control.send.mock.calls.some(([s]) => parseControl(s).type === 'error')).toBe(true));
  expect(error).not.toHaveBeenCalled(); expect(control.close).not.toHaveBeenCalled();
  await receiver.close();
});

it.each(['av1', 'h265'] as const)('refuses to open a native %s encoder when a legacy viewer only advertises H264/VP8', codec => {
  const control = channel(CONTROL_LABEL), media = channel(MEDIA_LABEL), onError = vi.fn();
  const createDataChannel = vi.fn((label: string) => label === CONTROL_LABEL ? control : media);
  const sender = new ProjectPeerSender({ nativeNvenc: true, nativeCodec: codec, options: { codec: 'auto', frameRate: 60, maxBitrate: 8000000 },
    pc: { createDataChannel } as unknown as RTCPeerConnection, stream: {} as MediaStream, onError });
  expect(createDataChannel).toHaveBeenCalledWith(CONTROL_LABEL, { ordered: true, protocol: codec === 'av1' ? 'av1_nvenc' : 'hevc_nvenc' });
  expect(createDataChannel).toHaveBeenCalledWith(MEDIA_LABEL, { ordered: false, maxPacketLifeTime: 150 });
  control.onmessage({ data: JSON.stringify({ type: 'hello', version: 1, codecs: ['h264', 'vp8'], audio: true }) });
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('cannot decode'));
  return sender.close();
});

it.each([true, false])('requests fallback when the decoder rejects frames or gives no output (throws %s)', async throws => {
  vi.useFakeTimers();
  vi.stubGlobal('EncodedVideoChunk', class {});
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured'; decodeQueueSize = 0;
    configure() {} close() { this.state = 'closed'; }
    decode() { if (throws) throw new Error('Cannot decode this profile'); }
  });
  const error = vi.fn(), control = channel(CONTROL_LABEL, 'av1_nvenc'), media = channel(MEDIA_LABEL);
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: error });
  receiver.acceptChannel(control as unknown as RTCDataChannel); receiver.acceptChannel(media as unknown as RTCDataChannel);
  control.onmessage({ data: JSON.stringify({ type: 'config', codec: 'av01.0.09M.08', width: 1920, height: 1080, generation: 2, audio: false }) });
  await vi.advanceTimersByTimeAsync(1);
  expect(receiver.getStats()).toMatchObject({ codec: 'av1', implementation: 'av1_nvenc' });
  for (let id = 1; id <= 2; id++) {
    const data = fragmentFrame({ kind: 'video', id, keyframe: true, timestampUs: id * 16667, data: new Uint8Array([1]) }, 2, 12288)[0];
    media.onmessage({ data });
  }
  if (!throws) await vi.advanceTimersByTimeAsync(4000);
  const failures = control.send.mock.calls.map(([s]) => parseControl(s)).filter(m => m.type === 'error');
  expect(failures).toHaveLength(1); expect(error).not.toHaveBeenCalled();
  await receiver.close();
});
