import { afterEach, expect, it, vi } from 'vitest';
import { ProjectPeerSender } from './peer-sender.js';
import { parseFragment } from './protocol.js';
import type { VideoPacket } from './encoder.js';
import { ProjectAudioCapture } from './audio.js';
afterEach(() => vi.useRealTimers());
it('reports live video stats while shared sound initializes and cleans up the timer if the viewer leaves', async () => {
  vi.useFakeTimers();
  const audioReady = Promise.withResolvers<void>();
  const sound = vi.spyOn(ProjectAudioCapture.prototype, 'start').mockReturnValue(audioReady.promise);
  const messages: string[] = [];
  const channel = { readyState: 'open', close() {}, send(raw: string) { messages.push(raw); } };
  const sender = new ProjectPeerSender({ pc: { createDataChannel: () => channel } as unknown as RTCPeerConnection,
    stream: { getVideoTracks: () => [{}], getAudioTracks: () => [{}] } as unknown as MediaStream,
    options: { codec: 'h264', frameRate: 60, maxBitrate: 8_000_000 }, onError: vi.fn() });
  const internal = sender as unknown as { encoder: { start(): Promise<void>; stats: { width: number } }; begin(): Promise<void> };
  vi.spyOn(internal.encoder, 'start').mockResolvedValue(); internal.encoder.stats.width = 1920;
  const pending = internal.begin();
  try {
    await vi.advanceTimersByTimeAsync(1001);
    expect(messages.map(raw => JSON.parse(raw).type)).toEqual(['stats']);
    await sender.close(); audioReady.resolve(); await pending;
    await vi.advanceTimersByTimeAsync(2000); expect(messages).toHaveLength(1);
  } finally { sound.mockRestore(); audioReady.resolve(); await sender.close(); }
});
it.each([false, true])('starts at 8 Mbps when the receiver can provide feedback (%s)', async feedback => {
  const control = { readyState: 'open', send() {}, close() {}, onmessage: vi.fn() }, media = { readyState: 'open', close() {} };
  const sender = new ProjectPeerSender({ nativeNvenc: true, pc: { createDataChannel: (l: string) => l.includes('control') ? control : media } as unknown as RTCPeerConnection,
    stream: { getVideoTracks: () => [{}], getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'auto', frameRate: 60, maxBitrate: 10_000_000 }, onError: vi.fn() });
  const internal = sender as unknown as { encoder: { start(): Promise<void> } };
  vi.spyOn(internal.encoder, 'start').mockResolvedValue();
  sender.setBudget(10_000_000, 2);
  if (feedback) control.onmessage({ data: JSON.stringify({ type: 'feedback', generation: 0, receivedBytes: 0, decodedFrames: 0 }) });
  control.onmessage({ data: JSON.stringify({ type: 'hello', version: 1, codecs: ['h264'], audio: false }) });
  await Promise.resolve();
  expect(sender.getStats().wireBps).toBe(feedback ? 8_000_000 : 10_000_000);
  expect(sender.getStats().viewerDecodedFps).toBeUndefined();
  await sender.close();
});
it('replays the last still-current IDR on explicit loss without reopening the native process or replaying stale motion', async () => {
  vi.useFakeTimers();
  const control = { readyState: 'open', send() {}, close() {}, onmessage: vi.fn() };
  const media = { readyState: 'open', bufferedAmount: 0, send: vi.fn<(b: ArrayBuffer) => void>(), close() {} };
  const sender = new ProjectPeerSender({ nativeNvenc: true, pc: { createDataChannel: (l: string) => l.includes('control') ? control : media } as unknown as RTCPeerConnection,
    stream: { getAudioTracks: () => [] } as unknown as MediaStream, options: { codec: 'h264', frameRate: 60, maxBitrate: 10_000_000 }, onError: vi.fn() });
  const internal = sender as unknown as { packet(p: VideoPacket): void; encoder: { requestKeyframe(): void } };
  const request = vi.spyOn(internal.encoder, 'requestKeyframe');
  const packet = { revision: 1, codec: 'avc1.42c02a', width: 1920, height: 1080, timestampUs: 23, keyframe: true, data: new ArrayBuffer(1200) } as VideoPacket;
  internal.packet(packet); control.onmessage({ data: '{"type":"ready","generation":2}' });
  await vi.advanceTimersByTimeAsync(500);
  control.onmessage({ data: '{"type":"keyframe","generation":2}' });
  await vi.advanceTimersByTimeAsync(50);
  expect(media.send.mock.calls.map(([b]) => parseFragment(b).id)).toEqual([0, 1]);
  expect(request).not.toHaveBeenCalled();
  expect(sender.getStats().keyframeRequests).toBe(1);
  internal.packet({ ...packet, timestampUs: 1000, keyframe: false });
  await vi.advanceTimersByTimeAsync(500);
  control.onmessage({ data: '{"type":"keyframe","generation":2}' });
  expect(request).toHaveBeenCalledOnce();
  expect(sender.getStats().keyframeRequests).toBe(2);
  await sender.close();
});
it('reduces the native encoder and pacer only for a viewer whose cold-path feedback shows undelivered bytes', async () => {
  vi.useFakeTimers();
  const control = { readyState: 'open', send: vi.fn(), onmessage: vi.fn(), close() {} };
  const media = { readyState: 'open', bufferedAmount: 0, send() {}, close() {} };
  const sender = new ProjectPeerSender({ nativeNvenc: true,
    pc: { createDataChannel: (label: string) => label.includes('control') ? control : media } as unknown as RTCPeerConnection,
    stream: { getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'h264', frameRate: 60, maxBitrate: 10_000_000 }, onError: vi.fn() });
  const internal = sender as unknown as { packet(p: VideoPacket): void;
    encoder: { stats: { encodedFrames: number; encodedBytes: number }; setBitrate(bps: number): void }; pacer: { sentBytes: number } };
  const setRate = vi.spyOn(internal.encoder, 'setBitrate');
  internal.packet({ revision: 1, codec: 'avc1.42c02a', width: 1920, height: 1080, keyframe: true,
    timestampUs: 1, data: new ArrayBuffer(1000) } as VideoPacket);
  control.onmessage({ data: JSON.stringify({ type: 'ready', generation: 2 }) });
  const feedback = (receivedBytes: number, decodedFrames: number) => control.onmessage({
    data: JSON.stringify({ type: 'feedback', generation: 2, receivedBytes, decodedFrames })
  });
  feedback(0, 0);
  // The first receiver snapshot can lag the sender. The next report still
  // misses most of the bytes submitted before the first report arrived.
  await vi.advanceTimersByTimeAsync(1000);
  Object.assign(internal.encoder.stats, { encodedFrames: 56, encodedBytes: 1_065_625 });
  internal.pacer.sentBytes = 650_370; feedback(82_583, 1);
  expect(setRate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  Object.assign(internal.encoder.stats, { encodedFrames: 112, encodedBytes: 2_131_250 });
  internal.pacer.sentBytes = 1_025_000; feedback(165_166, 2);
  expect(setRate).toHaveBeenCalledOnce();
  const constrained = sender.getStats();
  expect(constrained.wireBps).toBeLessThan(4_000_000);
  expect(constrained.videoBps).toBeLessThan(constrained.wireBps);
  expect(constrained.viewerDecodedFps).toBe(1);
  expect(constrained.viewerReceivedBps).toBe(82_583 * 8);
  sender.setBudget(10_000_000, 1);
  expect(sender.getStats().videoBps).toBe(constrained.videoBps);
  sender.setBudget(2_000_000, 1);
  expect(sender.getStats().wireBps).toBeLessThanOrEqual(2_000_000);
  await vi.advanceTimersByTimeAsync(3000);
  expect(sender.getStats().viewerReceivedBps).toBeUndefined();
  await sender.close();
});
it('submits an outsize cold-start IDR within the selected cap without starting another encoder', async () => {
  vi.useFakeTimers();
  const control = { readyState: 'open', send: vi.fn(), onmessage: vi.fn(), close() {} };
  const submitted = new Set<number>();
  const media = { readyState: 'open', bufferedAmount: 0, send(data: ArrayBuffer) { submitted.add(parseFragment(data).index); }, close() {} };
  const sender = new ProjectPeerSender({ nativeNvenc: true,
    pc: { createDataChannel: (label: string) => label.includes('control') ? control : media } as unknown as RTCPeerConnection,
    stream: { getVideoTracks: () => [{}], getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'auto', frameRate: 60, maxBitrate: 10_000_000 }, onError: vi.fn() });
  try {
    const internal = sender as unknown as { packet(p: VideoPacket): void; encoder: { start(): Promise<void> } };
    vi.spyOn(internal.encoder, 'start').mockResolvedValue();
    sender.setBudget(10_000_000, 2);
    const deliver = (message: object) => control.onmessage({ data: JSON.stringify(message) });
    deliver({ type: 'feedback', generation: 0, receivedBytes: 0, decodedFrames: 0 });
    deliver({ type: 'hello', version: 1, codecs: ['h264'], audio: false });
    internal.packet({ revision: 1, codec: 'avc1.42c02a', width: 1920, height: 1080, keyframe: true,
      timestampUs: 1, data: new ArrayBuffer(145_000) } as VideoPacket);
    deliver({ type: 'ready', generation: 2 });
    await vi.advanceTimersByTimeAsync(150);
    expect([...submitted]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(sender.getStats()).toMatchObject({ sentFrames: 1, videoBps: 7_014_857, droppedFrames: 0, keyframeRequests: 0 });
    expect(sender.getStats().wireBps).toBeLessThanOrEqual(10_000_000);
  } finally { await sender.close(); }
});
it.each([true, false])('keeps a static first NVENC keyframe until decoder ready and media open, in either order (ready first: %s)', async readyFirst => {
  vi.useFakeTimers();
  const control = { readyState: 'open', send: vi.fn(), onmessage: vi.fn(), close() {} };
  const media = { readyState: 'connecting', bufferedAmount: 0, send: vi.fn(), onopen: () => {}, close() {} };
  const sender = new ProjectPeerSender({ nativeNvenc: true,
    pc: { createDataChannel: (label: string) => label.includes('control') ? control : media } as unknown as RTCPeerConnection,
    stream: { getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'h264', frameRate: 60, maxBitrate: 10_000_000 }, onError: vi.fn() });
  const internal = sender as unknown as { packet(p: VideoPacket): void; encoder: { requestKeyframe(): void } };
  const key = vi.spyOn(internal.encoder, 'requestKeyframe');
  internal.packet({ revision: 1, codec: 'avc1.42c02a', width: 1920, height: 1080, keyframe: true,
    timestampUs: 1, data: new ArrayBuffer(1000) } as VideoPacket);
  expect(control.send.mock.calls.map(([s]) => JSON.parse(s).type)).toContain('config');
  const ready = () => control.onmessage({ data: JSON.stringify({ type: 'ready', generation: 2 }) });
  const open = () => { media.readyState = 'open'; media.onopen(); };
  (readyFirst ? ready : open)(); expect(media.send).not.toHaveBeenCalled();
  (readyFirst ? open : ready)(); await vi.advanceTimersByTimeAsync(1);
  expect(media.send).toHaveBeenCalledOnce(); expect(key).not.toHaveBeenCalled();
  await sender.close();
});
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
it.each([false, true])('keeps a moving startup GOP within the negotiated send window (native recovery: %s)', async keyframeRecovery => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
  const ids = new Set<number>();
  const control = { readyState: 'open', send: vi.fn(), close() {}, onmessage: vi.fn() };
  const media = { readyState: 'open', bufferedAmount: 0, send(data: ArrayBuffer) { ids.add(parseFragment(data).id); }, close() {} };
  const sender = new ProjectPeerSender({ nativeNvenc: true, nativeCodec: 'av1',
    pc: { createDataChannel: (label: string) => label.includes('control') ? control : media } as unknown as RTCPeerConnection,
    stream: { getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'auto', frameRate: 60, maxBitrate: 8_000_000 }, onError(message) { throw new Error(message); } });
  try {
    const internal = sender as unknown as { packet(packet: VideoPacket): void; encoder: { requestKeyframe(): void } };
    const request = vi.spyOn(internal.encoder, 'requestKeyframe');
    const packet = (id: number, bytes: number) => internal.packet({
      type: 'video', data: new ArrayBuffer(bytes), timestampUs: id * 16_667, keyframe: id === 0,
      codec: 'av01.0.09M.08', width: 1920, height: 1080, revision: 1
    } as VideoPacket);
    packet(0, 123_416);
    await vi.advanceTimersByTimeAsync(17);
    packet(1, 25_314);
    control.onmessage({ data: JSON.stringify({ type: 'ready', generation: 2, ...(keyframeRecovery ? { keyframeRecovery } : {}) }) });
    await vi.advanceTimersByTimeAsync(17);
    packet(2, 1_000);
    await vi.advanceTimersByTimeAsync(200);
    expect([...ids]).toEqual(keyframeRecovery ? [0, 1, 2] : [0]);
    expect(request).toHaveBeenCalledTimes(keyframeRecovery ? 0 : 1);
  } finally { await sender.close(); }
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
    encoder: { requestKeyframe(): void }; pacer: { send(): Promise<boolean>; setQueueWireBps(): void; close(): void } };
  const first = Promise.withResolvers<boolean>(), latest = Promise.withResolvers<boolean>();
  internal.pacer = { send: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise), setQueueWireBps() {}, close() {} };
  const request = vi.spyOn(internal.encoder, 'requestKeyframe');
  const packet = { timestampUs: 1000, keyframe: false, data: new ArrayBuffer(1000) } as VideoPacket;
  internal.sendVideo(packet, 5); internal.sendVideo({ ...packet, keyframe: true }, 6);
  first.resolve(false); await Promise.resolve();
  expect(request).not.toHaveBeenCalled();
  latest.resolve(false); await Promise.resolve(); expect(request).toHaveBeenCalledOnce();
  await sender.close();
});

it.each(['relay', 'srflx'] as const)('submits H.265 with the selected SCTP path fragment size (%s)', async route => {
  vi.useFakeTimers();
  const control = { readyState: 'open', send: vi.fn(), onmessage: vi.fn(), close() {} };
  const media = { readyState: 'open', bufferedAmount: 0, send: vi.fn<(data: ArrayBuffer) => void>(), close() {} };
  const pc = { createDataChannel: (label: string) => label.includes('control') ? control : media,
    sctp: { maxMessageSize: 262_144, transport: { iceTransport: {
      getSelectedCandidatePair: () => ({ local: { type: 'srflx' }, remote: { type: route } })
    } } } };
  const sender = new ProjectPeerSender({ nativeNvenc: true, nativeCodec: 'h265', pc: pc as unknown as RTCPeerConnection,
    stream: { getAudioTracks: () => [] } as unknown as MediaStream,
    options: { codec: 'auto', frameRate: 60, maxBitrate: 10_000_000 }, onError: vi.fn() });
  try {
    const internal = sender as unknown as { packet(p: VideoPacket): void };
    internal.packet({ revision: 1, codec: 'hev1.1.6.L123.90', width: 1920, height: 1080,
      timestampUs: 1, keyframe: true, data: new ArrayBuffer(12_000) } as VideoPacket);
    control.onmessage({ data: JSON.stringify({ type: 'ready', generation: 2, keyframeRecovery: true }) });
    await vi.advanceTimersByTimeAsync(200);
    const fragments = media.send.mock.calls.map(([data]) => ({ length: data.byteLength, frame: parseFragment(data) }));
    expect(fragments.map(fragment => fragment.frame.index)).toEqual(route === 'relay' ? [0, 1, 2] : [0]);
    expect(fragments.reduce((sum, fragment) => sum + fragment.frame.data.byteLength, 0)).toBe(12_000);
    if (route === 'relay') expect(fragments.every(fragment => fragment.length <= 4096)).toBe(true);
  } finally { await sender.close(); }
});
