import { afterEach, expect, it, vi } from 'vitest';
import { ProjectPeerReceiver } from './peer-receiver.js';
import { ProjectPeerSender } from './peer-sender.js';
import { CONTROL_LABEL, MEDIA_LABEL, NATIVE_KEYFRAME_RECOVERY_PROTOCOL, fragmentFrame, stampMediaFragment } from './protocol.js';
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
  expect(createDataChannel).toHaveBeenCalledWith(MEDIA_LABEL, { ordered: false, maxPacketLifeTime: 150, protocol: NATIVE_KEYFRAME_RECOVERY_PROTOCOL });
  control.onmessage({ data: JSON.stringify({ type: 'hello', version: 1, codecs: ['h264', 'vp8'], audio: true }) });
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('cannot decode'));
  return sender.close();
});

it.each(['', NATIVE_KEYFRAME_RECOVERY_PROTOCOL])('acknowledges native recovery only when the publisher advertises media protocol %s', async protocol => {
  vi.useFakeTimers();
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured';
    configure() {} close() { this.state = 'closed'; }
  });
  const control = channel(CONTROL_LABEL, 'av1_nvenc'), media = channel(MEDIA_LABEL, protocol);
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: vi.fn() });
  receiver.acceptChannel(control as unknown as RTCDataChannel);
  control.onmessage({ data: JSON.stringify({ type: 'config', codec: 'av01.0.09M.08', width: 1920, height: 1080, generation: 2, audio: false }) });
  await vi.advanceTimersByTimeAsync(15);
  expect(control.send.mock.calls.map(([s]) => parseControl(s)).some(message => message.type === 'ready')).toBe(false);
  receiver.acceptChannel(media as unknown as RTCDataChannel);
  expect(parseControl(control.send.mock.lastCall![0])).toEqual({ type: 'ready', generation: 2, ...(protocol ? { keyframeRecovery: true } : {}) });
  await vi.advanceTimersByTimeAsync(50);
  expect(parseControl(control.send.mock.lastCall![0])).toEqual({ type: 'feedback', generation: 2, decodedFrames: 0, receivedBytes: 0,
    ...(protocol ? { pressure: 'unknown' } : {}) });
  await receiver.close();
});

it.each([false, true])('requests only the missing keyframe fragment under sparse loss (growing delay: %s)', async growingDelay => {
  vi.useFakeTimers();
  vi.stubGlobal('EncodedVideoChunk', class {});
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'configured'; decodeQueueSize = 0;
    configure() {} decode() {} close() { this.state = 'closed'; }
  });
  const control = channel(CONTROL_LABEL, 'av1_nvenc'), media = channel(MEDIA_LABEL, NATIVE_KEYFRAME_RECOVERY_PROTOCOL);
  const receiver = new ProjectPeerReceiver({ pc: {} as RTCPeerConnection, onStream: vi.fn(), onError: vi.fn() });
  receiver.acceptChannel(control as unknown as RTCDataChannel);
  receiver.acceptChannel(media as unknown as RTCDataChannel);
  control.onmessage({ data: JSON.stringify({ type: 'config', codec: 'av01.0.09M.08', width: 1920, height: 1080, generation: 2, audio: false }) });
  await vi.advanceTimersByTimeAsync(100);
  const burst = (id: number, keyframe: boolean, delayMs: number, lose: boolean) => {
    const parts = fragmentFrame({ kind: 'video', id, keyframe, timestampUs: id * 16_667, data: new Uint8Array(40_000) }, 2, 12_288, true);
    parts.forEach((data, index) => {
      stampMediaFragment(data, performance.now() - delayMs);
      if (!lose || index !== 1) media.onmessage({ data });
    });
    return parts;
  };
  for (let id = 0; id < 24; id++) {
    const lose = id === 6 || id === 13 || id === 20;
    burst(id, id === 0, 5 + 2 * (id % 3) + (growingDelay && lose ? 30 : 0), lose);
    await vi.advanceTimersByTimeAsync(20);
  }
  await vi.advanceTimersByTimeAsync(500);
  expect(receiver.getStats().keyframeRepair?.pressure).toBe(growingDelay ? 'congested' : 'random-loss');
  const missingKeyframe = burst(24, true, 7, true);
  await vi.advanceTimersByTimeAsync(80);
  const requests = control.send.mock.calls.map(([s]) => parseControl(s)).filter(message => message.type === 'keyframe-repair');
  expect(requests).toEqual(growingDelay ? [] : [{ type: 'keyframe-repair', generation: 2, id: 24, missing: [1] }]);
  if (!growingDelay) {
    media.onmessage({ data: missingKeyframe[1] });
    expect(receiver.getStats().keyframeRepair).toMatchObject({ requested: 1, completedAfterRequest: 1 });
  }
  await receiver.close();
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
