import { describe, expect, it } from 'vitest';
import { MotionDeliveryWindow } from './motion-delivery.js';

describe('native per-viewer delivery on moving screens', () => {
  it('detects sustained 60-to-35 throughput but tolerates one short window', () => {
    const watch = new MotionDeliveryWindow();
    const seen = [0, 1, 2, 3, 4].map(second => watch.sample(second * 1000, second * 60, second * 35));
    expect(seen).toEqual([false, false, false, false, true]);
  });
  it('ignores static desktops, healthy motion, missing observations and a suspended timer', () => {
    const watch = new MotionDeliveryWindow();
    const samples = [[0,0,0],[2000,120,68],[4000,240,188],[6000,240,188],[8000,244,188],
      [10000,364,250],[30000,1564,770],[32000,1684,830]];
    for (const [t, captured, displayed] of samples) expect(watch.sample(t, captured, displayed)).toBe(false);
    watch.reset();
    expect(watch.sample(34000,1804,890)).toBe(false);
  });
  it('recognizes two severely incomplete transitions separated by idle desktop time', () => {
    const watch = new MotionDeliveryWindow();
    expect(watch.sample(0, 0, 0)).toBe(false);
    expect(watch.sample(2000, 12, 3)).toBe(false);
    expect(watch.sample(4000, 12, 3)).toBe(false);
    expect(watch.sample(6000, 24, 6)).toBe(true);
  });
});
