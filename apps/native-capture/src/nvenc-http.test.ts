import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { CaptureNvencStreams } from './nvenc-http.js';
import type { NvencOptions } from './nvenc.js';
import type { TimedFrame } from './timestamps.js';

function viewer() {
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  const writes = vi.spyOn(res, 'write').mockReturnValue(true);
  return { res, received: () => writes.mock.calls.filter((_, i) => i % 2 === 1).map(([data]) => (data as Buffer)[0]) };
}

function fixture() {
  function encoder(options: NvencOptions) {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    return { done, stop: vi.fn(finish), clearWaitingFrame() {}, push: vi.fn<(frame: TimedFrame) => boolean>().mockReturnValue(true),
      output(index: number, keyframe: boolean) {
        options.onFrame({ index, captureUs: 1000 + index * 16_667, keyframe, data: Buffer.from([index]),
          ...(options.codec === 'av1' ? { codecString: 'av01.0.09M.08' } : {}) });
      } };
  }
  const processes: ReturnType<typeof encoder>[] = [];
  const pool = new CaptureNvencStreams('ffmpeg', ['av1', 'h264'], options => {
    const process = encoder(options); processes.push(process); return process;
  });
  pool.format = { type: 'format', format: 'I420', width: 16, height: 16, frameRate: 60 };
  const capture = (index: number) => pool.push({ index, frame: Buffer.alloc(384, index), captureUs: 1000 + index * 16_667 });
  return { pool, capture, processes };
}

describe('simultaneous native viewers', () => {
  it('encodes a captured frame once for matching starts and seeds a static reconnect with a current keyframe', async () => {
    const { pool, capture, processes } = fixture();
    const a = viewer(), b = viewer(), c = viewer();
    capture(0);
    pool.open(a.res, 10_000_000, 'av1'); pool.open(b.res, 10_000_000, 'av1');
    expect(processes).toHaveLength(1);
    const first = processes[0];
    expect(first.push.mock.calls.map(([f]) => f.index)).toEqual([0]);
    first.output(0, true); capture(1); first.output(1, false);
    expect(a.received()).toEqual([0, 1]); expect(b.received()).toEqual([0, 1]);
    expect(first.push.mock.calls.map(([f]) => f.index)).toEqual([0, 1]);
    b.res.emit('close');
    expect(first.stop).not.toHaveBeenCalled();
    // Frame 1 is a delta; a viewer recovering on a still desktop needs its own IDR now.
    pool.open(c.res, 10_000_000, 'av1');
    expect(processes).toHaveLength(2);
    expect(processes[1].push.mock.calls.map(([f]) => f.index)).toEqual([1]);
    processes[1].output(1, true); expect(c.received()).toEqual([1]);
    const d = viewer();
    pool.open(d.res, 10_000_000, 'av1');
    expect(processes).toHaveLength(2);
    expect(d.received()).toEqual([1]); expect(d.res.getHeader('X-Native-Video-Codec')).toBe('av01.0.09M.08');
    capture(2); first.output(2, false); processes[1].output(2, false);
    expect(a.received()).toEqual([0, 1, 2]); expect(b.received()).toEqual([0, 1]);
    expect(c.received()).toEqual([1, 2]); expect(d.received()).toEqual([1, 2]);
    await pool.stop(); for (const child of processes) expect(child.stop).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps distinct encodes separate and invalidates pre-interruption frames (initial IDR delivered: %s)', async delivered => {
    const { pool, capture, processes } = fixture();
    const a = viewer(), b = viewer(), c = viewer(), d = viewer();
    capture(3);
    pool.open(a.res, 10_000_000, 'av1'); pool.open(b.res, 5_000_000, 'av1'); pool.open(c.res, 10_000_000, 'h264');
    expect(processes).toHaveLength(3);
    if (delivered) processes[0].output(3, true);
    pool.clearLatest();
    // A new viewer must not receive the old keyframe, even while an existing viewer keeps playing.
    pool.open(d.res, 10_000_000, 'av1');
    expect(processes).toHaveLength(4); expect(processes[3].push).not.toHaveBeenCalled(); expect(d.received()).toEqual([]);
    if (!delivered) { processes[0].output(3, true); expect(d.received()).toEqual([]); }
    capture(4); processes[3].output(4, true); expect(d.received()).toEqual([4]);
    await pool.stop();
  });

  it('disconnects a backpressured HTTP viewer independently of the shared encoder', async () => {
    const { pool, capture, processes } = fixture();
    const fast = viewer(), slow = viewer();
    capture(0); pool.open(fast.res, 5_000_000, 'h264'); pool.open(slow.res, 5_000_000, 'h264');
    const encoder = processes[0];
    encoder.output(0, true);
    vi.spyOn(slow.res, 'writableLength', 'get').mockReturnValue(512 * 1024 + 1);
    capture(1); encoder.output(1, false);
    expect(slow.res.destroyed).toBe(true); slow.res.emit('close');
    capture(2); encoder.output(2, false);
    expect(fast.received()).toEqual([0, 1, 2]); expect(slow.received()).toEqual([0]);
    expect(processes).toHaveLength(1); expect(encoder.stop).not.toHaveBeenCalled();
    await pool.stop();
  });
});
