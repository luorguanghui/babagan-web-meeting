import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchVoicePlayout } from './voice-playout.js';

afterEach(() => vi.useRealTimers());

function fixture(original: number | null = null, source: 'default' | 'android' = 'default') {
  vi.useFakeTimers();
  const record = {
    id: 'mic', type: 'inbound-rtp', kind: 'audio', ssrc: 101, timestamp: 0, packetsReceived: 0, packetsLost: 0,
    totalSamplesReceived: 0, concealedSamples: 0, silentConcealedSamples: 0, concealmentEvents: 0, packetsDiscarded: 0, jitter: 0.004
  };
  const report = () => new Map([['mic', {...record}], ['other', {...record, kind:'video', jitter:.6}]]) as unknown as RTCStatsReport;
  const receiver = {jitterBufferTarget:original, getStats:vi.fn(async()=>report())};
  const stop = watchVoicePlayout(receiver, source);
  const tick = async (lost = 0, concealed = 0, silent = 0, discarded = 0) => {
    record.timestamp += 1000;
    record.packetsReceived += 50 - lost;
    record.packetsLost += lost;
    record.totalSamplesReceived += 48000;
    record.concealedSamples += concealed;
    record.silentConcealedSamples += silent;
    record.packetsDiscarded += discarded;
    await vi.advanceTimersByTimeAsync(1000);
  };
  return {receiver, record, tick, stop, report};
}

describe('remote speech', () => {
  it('reacts to audible concealment even when no packet loss is reported, then recovers gradually', async () => {
    const {receiver,tick,stop} = fixture();
    await tick();
    await tick(0,4800,4800);
    expect(receiver.jitterBufferTarget).toBe(40);
    await tick(0,4800);
    expect(receiver.jitterBufferTarget).toBeGreaterThanOrEqual(100);
    const peak = receiver.jitterBufferTarget!;
    for (let n=0; n<6; n++) await tick();
    expect(receiver.jitterBufferTarget).toBe(peak);
    for (let n=0; n<35; n++) await tick();
    expect(receiver.jitterBufferTarget).toBe(40);
    stop();
    expect(receiver.jitterBufferTarget).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('requires persistent moderate damage, limits extra delay and ignores counter replacement', async () => {
    const {receiver,record,tick,stop} = fixture();
    await tick(); await tick(1); await tick();
    expect(receiver.jitterBufferTarget).toBe(40);
    record.ssrc++;
    await tick(20);
    expect(receiver.jitterBufferTarget).toBe(40);
    await tick(0,0,0,2); await tick(0,0,0,2);
    expect(receiver.jitterBufferTarget).toBeGreaterThan(40);
    for (let n=0; n<20; n++) await tick(10,9600);
    expect(receiver.jitterBufferTarget).toBeLessThanOrEqual(140);
    stop();
  });

  it('keeps desktop cadence, thresholds, cap and existing larger overrides unchanged', async () => {
    const {receiver,record,tick,stop} = fixture();
    expect(receiver.getStats).not.toHaveBeenCalled();
    await tick();
    expect(receiver.getStats).toHaveBeenCalledOnce();
    record.concealmentEvents += 5;
    await tick(0,300);
    expect(receiver.jitterBufferTarget).toBe(40);
    await tick(1); await tick(1);
    expect(receiver.jitterBufferTarget).toBe(70);
    await tick(5);
    expect(receiver.jitterBufferTarget).toBe(100);
    record.jitter = .171;
    await tick();
    expect(receiver.jitterBufferTarget).toBe(140);
    stop();
    const preset = fixture(160);
    await preset.tick();
    expect(preset.receiver.getStats).not.toHaveBeenCalled();
    expect(preset.receiver.jitterBufferTarget).toBe(160);
    preset.stop();
  });

  it('responds to frequent short gaps and raises the Android microphone target for severe jitter only while needed', async () => {
    const {receiver,record,tick,stop} = fixture(null, 'android');
    expect(receiver.getStats).toHaveBeenCalledOnce();
    await tick();
    record.concealmentEvents += 5;
    await tick(0,300);
    expect(receiver.jitterBufferTarget).toBe(140);
    record.jitter = .171;
    await tick();
    expect(receiver.jitterBufferTarget).toBe(220);
    record.jitter = .005;
    for (let i=0; i<36;i++) await tick();
    expect(receiver.jitterBufferTarget).toBe(40);
    stop();
  });

  it('does not fight other playout settings or apply a stale stats result after detaching', async () => {
    const {receiver,record,tick,stop,report} = fixture(65);
    await tick();
    let resolve!: (report:RTCStatsReport)=>void;
    receiver.getStats.mockReturnValueOnce(new Promise(done=>{ resolve=done; }));
    const before=receiver.getStats.mock.calls.length;
    await tick(15);
    await vi.advanceTimersByTimeAsync(2000);
    expect(receiver.getStats.mock.calls.length).toBe(before+1);
    stop();
    record.jitter=.2;
    resolve(report());
    await Promise.resolve();
    expect(receiver.jitterBufferTarget).toBe(65);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses seconds for the older receiver API and tolerates unavailable delay control', () => {
    vi.useFakeTimers();
    const receiver = {playoutDelayHint:undefined as number | undefined};
    const stop = watchVoicePlayout(receiver);
    expect(receiver.playoutDelayHint).toBe(.04);
    stop();
    expect(receiver.playoutDelayHint).toBeUndefined();
    expect(()=>watchVoicePlayout({set jitterBufferTarget(_: number | null) { throw new Error('unsupported'); }})()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});
