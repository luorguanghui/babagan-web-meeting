import { afterEach, expect, it, vi } from 'vitest';
import { ProjectPeerSender } from './peer-sender.js';
import { parseFragment } from './protocol.js';
import type { VideoPacket } from './encoder.js';
afterEach(() => vi.useRealTimers());
it.each([3, 18])('sends a complete short native startup GOP or requests recovery for an oversized one (%i frames)', async frames => {
  vi.useFakeTimers();
  const ids: number[] = [];
  const control = { readyState: 'open', send: vi.fn(), close() {}, onmessage: vi.fn() };
  const media = { readyState: 'open', bufferedAmount: 0, send(data: ArrayBuffer) { ids.push(parseFragment(data).id); }, close() {} };
  const sender = new ProjectPeerSender({ nativeNvenc: true,
    pc: { createDataChannel: (label: string) => label.includes('control') ? control : media } as unknown as RTCPeerConnection,
    stream: { getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'h264', frameRate: 60, maxBitrate: 8000000 }, onError(message) { throw new Error(message); } });
  const internal = sender as unknown as { packet(p: VideoPacket): void; encoder: { requestKeyframe(): void } };
  const key = vi.spyOn(internal.encoder, 'requestKeyframe');
  const packet = (idx: number) => internal.packet({ type: 'video', data: new ArrayBuffer(5000), timestampUs: idx * 16667,
    keyframe: idx === 0, codec: 'avc1.42c02a', width: 1920, height: 1080, revision: 1,
    stats: { encodedFrames: idx + 1, encodedBytes: (idx + 1) * 5000, encodeMs: 0, filter: 1, expiredDrops: 0, queueDrops: 0, skipped: 0 } });
  for (let i = 0; i < frames; i++) { packet(i); await vi.advanceTimersByTimeAsync(16); }
  control.onmessage({ data: JSON.stringify({ type: 'ready', generation: 2 }) });
  packet(frames); await vi.advanceTimersByTimeAsync(150);
  expect(ids).toEqual(frames === 3 ? [0, 1, 2, 3] : [0]);
  expect(key).toHaveBeenCalledTimes(frames === 3 ? 0 : 1);
  await sender.close();
});
it('reports capture and transport losses to the viewer using the existing stats message', async () => {
  vi.useFakeTimers();
  const messages: string[] = [];
  const control = { readyState: 'open', send(raw: string) { messages.push(raw); }, close() {} };
  const media = { readyState: 'open', close() {} };
  const sender = new ProjectPeerSender({ pc: { createDataChannel: (label: string) => label.includes('control') ? control : media } as unknown as RTCPeerConnection,
    stream: { getVideoTracks: () => [{}], getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'h264', frameRate: 60, maxBitrate: 8000000 }, onError(message) { throw new Error(message); } });
  const internal = sender as unknown as { encoder: { stats: Record<string, number>; start(): Promise<void> }; begin(): Promise<void> };
  vi.spyOn(internal.encoder, 'start').mockResolvedValue();
  Object.assign(internal.encoder.stats, { width: 1920, height: 1080, queueDrops: 3, expiredDrops: 2, droppedFrames: 41 });
  await internal.begin();
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.parse(messages[0])).toMatchObject({ type: 'stats', queueDrops: 44, expiredDrops: 2 });
  await sender.close();
});
it('does not suppress a newer GOP when an earlier paced frame reports failure asynchronously', async () => {
  const channel = { readyState: 'open', send() {}, close() {} };
  const sender = new ProjectPeerSender({ nativeNvenc: true, pc: { createDataChannel: () => channel } as unknown as RTCPeerConnection,
    stream: { getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'h264', frameRate: 60, maxBitrate: 8000000 }, onError: vi.fn() });
  const internal = sender as unknown as { sendVideo(packet: VideoPacket, id: number): void;
    encoder: { requestKeyframe(): void }; pacer: { send(): Promise<boolean>; close(): void } };
  const first = Promise.withResolvers<boolean>(), latest = Promise.withResolvers<boolean>();
  internal.pacer = { send: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise), close() {} };
  const request = vi.spyOn(internal.encoder, 'requestKeyframe');
  const packet = { timestampUs: 1000, keyframe: false, data: new ArrayBuffer(1000) } as VideoPacket;
  internal.sendVideo(packet, 5); internal.sendVideo({ ...packet, keyframe: true }, 6);
  first.resolve(false); await Promise.resolve();
  expect(request).not.toHaveBeenCalled();
  latest.resolve(false); await Promise.resolve(); expect(request).toHaveBeenCalledOnce();
  await sender.close();
});
