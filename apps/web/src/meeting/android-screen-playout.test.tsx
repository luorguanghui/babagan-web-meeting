import { describe, expect, it, vi } from 'vitest';
import { AndroidScreenPlayout } from './android-screen-playout.js';

function fixture() {
  let time = 0;
  let audioLag = 0;
  let videoLag = 0;
  let frames = 0;
  let samples = 0;
  let audioDelay = 0;
  let videoDelay = 0;
  const receiver = (kind: string, rate: number, source: number) => ({
    track: { kind }, jitterBufferTarget: null as number | null,
    getSynchronizationSources: vi.fn(() => [{ source, timestamp: time,
      // Different RTP origins; the audio timestamp wraps during the test.
      rtpTimestamp: ((source === 1 ? 0xfffc0000 : 10000) + rate * (time - (source === 1 ? audioLag : videoLag))) >>> 0 }])
  });
  const audio = receiver('audio', 48, 1);
  const video = receiver('video', 90, 2);
  const playout = new AndroidScreenPlayout();
  playout.attach(video as unknown as RTCRtpReceiver);
  playout.attach(audio as unknown as RTCRtpReceiver);
  function tick(v = 80, a = 60, elapsed = 1000, valid = true) {
    time += elapsed;
    frames += 60; samples += 48000;
    audioDelay += a * 48; videoDelay += v * .06;
    const report = new Map([
      ['v', { type: 'inbound-rtp', kind: 'video', id: 'v', ssrc: 2, timestamp: time,
        framesDecoded: frames, jitterBufferDelay: videoDelay, jitterBufferEmittedCount: frames }],
      ['a', { type: 'inbound-rtp', kind: 'audio', id: 'a', ssrc: 1, timestamp: time,
        jitterBufferDelay: valid ? audioDelay : undefined, jitterBufferEmittedCount: samples }]
    ]) as unknown as RTCStatsReport;
    playout.observe(report);
  }
  return { tick, video, audio, playout, lag: (a: number, v: number) => { audioLag = a; videoLag = v; } };
}

describe('Android meeting playout', () => {
  it('reduces excess video wait in bounded steps, leaving Opus alone', () => {
    const { tick, video, audio, playout } = fixture();
    tick(); tick(); tick();
    const initial = video.jitterBufferTarget!;
    tick();
    expect(video.jitterBufferTarget).toBeLessThan(initial);
    expect(video.jitterBufferTarget).toBeGreaterThanOrEqual(initial - 16);
    expect(audio.jitterBufferTarget).toBeNull();
    playout.reset();
    expect(video.jitterBufferTarget).toBeNull();
  });

  it('follows relative RTP progress across wrap even when audio buffering itself is unchanged', () => {
    const { tick, video, lag } = fixture();
    for (let i = 0; i < 6; i++) tick(48);
    const initial = video.jitterBufferTarget!;
    lag(100, 0);
    tick(48); tick(48);
    expect(video.jitterBufferTarget).toBeGreaterThan(initial);
    lag(0, 20);
    for (let i = 0; i < 6; i++) tick(48);
    expect(video.jitterBufferTarget).toBeLessThan(initial);
  });

  it('ignores incomplete windows and cannot wind up against a network buffer floor', () => {
    const { tick, video } = fixture();
    tick(); tick(); tick();
    const initial = video.jitterBufferTarget;
    tick(200, 20, 1000, false);
    expect(video.jitterBufferTarget).toBe(initial);
    for (let i = 0; i < 40; i++) tick(200, 20);
    expect(video.jitterBufferTarget).toBeGreaterThanOrEqual(30);
  });

  it('does not anchor to the audio backlog while a new connection is draining', () => {
    const { tick, video } = fixture();
    for (const ms of [350, 310, 240, 170, 90, 60]) tick(40, ms);
    expect(video.jitterBufferTarget).toBe(60);
    for (let i = 0; i < 5; i++) tick(48, 60);
    expect(video.jitterBufferTarget).toBe(60);
  });

  it('does not abort connection health checks if WebView loses its timing source', () => {
    const { tick, audio } = fixture();
    tick(); tick(); tick();
    audio.getSynchronizationSources.mockImplementation(() => { throw new Error('receiver closed'); });
    expect(() => tick()).not.toThrow();
  });

  it('waits out isolated video stalls and releases extra audio delay once video catches up', () => {
    const { tick, video, audio, lag, playout } = fixture();
    for (let i = 0; i < 5; i++) tick(48);
    lag(0, 130);
    tick(48);
    expect(audio.jitterBufferTarget).toBeNull();
    for (let i = 0; i < 5; i++) tick(48);
    expect(video.jitterBufferTarget).toBe(30);
    expect(audio.jitterBufferTarget).toBeGreaterThan(60);
    lag(120, 0);
    for (let i = 0; i < 8; i++) tick(48);
    expect(audio.jitterBufferTarget).toBeNull();
    playout.reset();
    expect(video.jitterBufferTarget).toBeNull();
  });

  it('clears accumulated delay when a suspended page resumes', () => {
    const { tick, video, lag } = fixture();
    for (let i = 0; i < 5; i++) tick(48);
    lag(180, 0);
    for (let i = 0; i < 10; i++) tick(48);
    expect(video.jitterBufferTarget).toBeGreaterThan(180);
    tick(225, 60, 8000);
    expect(video.jitterBufferTarget).toBe(60);
  });
});
