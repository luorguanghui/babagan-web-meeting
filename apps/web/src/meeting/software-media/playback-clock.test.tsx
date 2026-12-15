import { expect, it } from 'vitest';
import { PlaybackClock } from './playback-clock.js';
it('changes interactive delay on the shared timeline, never on the video track alone', () => {
  const clock = new PlaybackClock();
  clock.reset(true);
  clock.anchor(0, 1000);
  clock.anchorAudio(0,1100);
  clock.setInteractive(true);
  expect(clock.dueAt(0)).toBe(1100); // already queued audio cannot be moved
  for (let n=1; n<=100; n++) {
    clock.observeAudio(n*20000,1000+n*20,true);
    const due=clock.audioDueAt(n*20000);
    clock.anchorAudio(n*20000,due);
    expect(clock.dueAt(n*20000)).toBe(due);
  }
  expect(clock.dueAt(2_000_000)-3000).toBeLessThan(55);
  clock.setInteractive(false);
  for (let n=101; n<=201; n++) clock.observeAudio(n*20000,1000+n*20,true);
  expect(clock.audioDueAt(4_000_000)-5000).toBeGreaterThanOrEqual(60);
});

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

it('keeps continuous native audio on time when video freezes and returns late', () => {
  const clock = new PlaybackClock();
  clock.reset(true);
  const arrivals = Array.from({ length: 163 }, (_, i) => ({ video: false, source: i * 20, at: i * 20 }));
  for (let i = 0; i < 195; i++) {
    const source = i * 1000 / 60;
    if (source >= 920 && source < 1750) continue;
    const videoDelay = source >= 1750 && source < 2250 ? 170 : 10;
    arrivals.push({ video: true, source, at: source + videoDelay });
  }
  arrivals.sort((a, b) => a.at - b.at);
  let previousAudioDue: number | undefined;
  let largestGapMs = 0;
  for (const { video, source, at } of arrivals) {
    const timestamp = Math.round(source * 1000);
    if (video) clock.anchor(timestamp, at);
    else {
      clock.observeAudio(timestamp, at, true);
      const due = clock.audioDueAt(timestamp);
      clock.anchorAudio(timestamp, due);
      if (at > 600 && previousAudioDue !== undefined) largestGapMs = Math.max(largestGapMs, due - previousAudioDue - 20);
      previousAudioDue = due;
    }
  }
  expect(largestGapMs).toBeLessThan(1);
});

it('maps native video to the scheduled PCM phase until a new media generation', () => {
  const clock = new PlaybackClock();
  clock.reset(true);
  clock.observeAudio(0, 10, false);
  expect(clock.isAnchored).toBe(false);
  clock.anchor(0, 350);
  clock.observeAudio(0, 900, true); // An expired Opus block is observed but never scheduled.
  clock.anchor(920_000, 930);
  expect(clock.dueAt(920_000)).toBe(1030);
  clock.observeAudio(940_000, 955, true);
  expect(clock.audioDueAt(940_000)).toBe(1050);
  clock.anchorAudio(940_000, 1000);
  expect(clock.dueAt(960_000)).toBe(1020);
  expect(clock.audioDueAt(960_000)).toBe(1070);
  clock.anchorAudio(960_000, 1025);
  expect(clock.dueAt(980_000)).toBe(1045);
  clock.reset(true);
  expect(clock.isAnchored).toBe(false);
  clock.anchor(0, 2000);
  expect(clock.dueAt(0)).toBe(2100);
});

it('keeps non-native project playback on the existing shared arrival clock', () => {
  const clock = new PlaybackClock();
  clock.observeAudio(0, 100, false);
  clock.anchorAudio(0, 500);
  expect(clock.dueAt(20_000)).toBe(220);
  expect(clock.audioDueAt(20_000)).toBe(220);
});

it('returns to fresh video timing when all scheduled PCM has drained', () => {
  const clock = new PlaybackClock();
  clock.reset(true);
  clock.anchor(0, 100);
  clock.anchorAudio(0, 140);
  clock.anchor(40_000, 175);
  expect(clock.dueAt(40_000)).toBe(180);
  clock.anchor(100_000, 200);
  expect(clock.dueAt(100_000)).toBe(300);
  clock.anchorAudio(100_000, 250);
  expect(clock.dueAt(100_000)).toBe(250);
});
