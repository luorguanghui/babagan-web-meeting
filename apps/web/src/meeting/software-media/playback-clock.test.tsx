import { expect, it } from 'vitest';
import { PlaybackClock } from './playback-clock.js';
it('uses a common audio/video clock with 100ms initial buffer', () => {
  const clock = new PlaybackClock();
  clock.anchor(1000000, 2000);
  expect(clock.dueAt(1000000)).toBe(2100);
  expect(clock.dueAt(1020000)).toBe(2120);
  expect(clock.dueAt(1033333)).toBeCloseTo(2133.333);
});
it('resets a new generation and bounds late recovery without replaying old audio', () => {
  const clock = new PlaybackClock();
  clock.anchor(1000000, 2000);
  clock.reset(); clock.anchor(3000000, 5000);
  expect(clock.dueAt(3000000)).toBe(5100);
  expect(clock.isLate(3000000, 5301)).toBe(true);
});
it('releases an old startup IDR anchor and schedules steady LAN audio and video within the actual queues', () => {
  const clock = new PlaybackClock();
  const epoch = 1_795_958_000_000_000;
  clock.anchor(epoch, 173.49);
  let lead = 0;
  for (let i = 10; i < 190; i++) {
    const capture = Math.round(i * 1_000_000 / 60);
    const now = capture / 1000 + 42.96 + i % 4;
    clock.anchor(epoch + capture, now);
    lead = clock.dueAt(epoch + capture) - now;
    expect(lead).toBeLessThan(190);
  }
  expect(lead).toBeGreaterThan(15);
  expect(lead).toBeLessThan(60);
  // Opus captured 20ms after a video frame shares its playout spacing.
  expect(clock.dueAt(epoch + 3_020_000) - clock.dueAt(epoch + 3_000_000)).toBeCloseTo(20);
});
it('keeps headroom for recurrent WAN jitter and follows a sustained change in network delay', () => {
  const clock = new PlaybackClock();
  const epoch = 1_795_958_000_000_000;
  let late = 0, leadOnFastPacket = 0, now = 0;
  for (let i = 0; i < 450; i++) {
    const capture = i * 20, slow = i % 5 === 0;
    now = Math.max(now + 1, capture + (i < 120 ? 35 : 280) + (slow ? 60 : 0));
    clock.anchor(epoch + capture * 1000, now);
    const lead = clock.dueAt(epoch + capture * 1000) - now;
    if (i > 350 && lead < 0) late++;
    if (!slow) leadOnFastPacket = lead;
  }
  expect(late).toBe(0);
  expect(leadOnFastPacket).toBeGreaterThanOrEqual(60);
  expect(leadOnFastPacket).toBeLessThan(180);
});
