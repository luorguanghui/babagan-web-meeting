import { expect, it } from 'vitest';
import { PersonalVideoBitrate, type PersonalVideoLoss } from './personal-video-bitrate.js';

const loss: PersonalVideoLoss = { type: 'video-loss', sessionId: 'test', generation: 'first',
  lost: 50, received: 1950, receivedBitsPerSecond: 9_000_000 };

it('responds to measured delivery rather than only reducing a much higher configured cap', () => {
  const cap = new PersonalVideoBitrate(15_000_000);
  expect(cap.observe(loss, 2_000)).toBeUndefined();
  expect(cap.observe(loss, 4_000)).toBeUndefined();
  expect(cap.observe(loss, 6_000)).toBe(8_100_000);
  const next = { ...loss, receivedBitsPerSecond: 6_000_000 };
  [8_000, 10_000].forEach(time => cap.observe(next, time));
  expect(cap.observe(next, 12_000)).toBe(5_400_000);
  const smaller = { ...loss, receivedBitsPerSecond: 4_100_000 };
  [14_000, 16_000].forEach(time => cap.observe(smaller, time));
  expect(cap.observe(smaller, 18_000)).toBe(4_000_000);
  [20_000, 22_000, 24_000, 26_000, 28_000, 30_000, 32_000, 34_000, 36_000]
    .forEach(time => expect(cap.observe({ ...smaller, lost: 0 }, time)).toBeUndefined());
  expect(cap.observe({ ...smaller, lost: 0 }, 38_000)).toBe(5_000_000);
});

it('does not combine sparse, stale, or different-generation samples', () => {
  const cap = new PersonalVideoBitrate(8_000_000);
  cap.observe(loss, 2_000);
  cap.observe(loss, 4_000);
  expect(cap.observe({ ...loss, generation: 'second' }, 6_000)).toBeUndefined();
  expect(cap.observe({ ...loss, generation: 'second' }, 6_001)).toBeUndefined();
  expect(cap.observe({ ...loss, generation: 'second', lost: 5, received: 60 }, 8_000)).toBeUndefined();
  expect(cap.observe({ ...loss, generation: 'second' }, 20_000)).toBeUndefined();
});
