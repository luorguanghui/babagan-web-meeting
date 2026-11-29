import { describe, expect, it } from 'vitest';
import { FrameCadence } from './frame-cadence.js';

describe('frame cadence', () => {
  it('measures frame timestamps independently of observation time and counts gaps above 50 ms', () => {
    const cadence = new FrameCadence();
    cadence.note(100, 1000);
    expect(cadence.snapshot(100)).toBeUndefined();
    cadence.note(110, 1050);
    cadence.note(120, 1101);
    cadence.note(130, 1101);
    cadence.note(140, 1050);
    cadence.note(150, 1117);
    expect(cadence.snapshot(150)).toEqual({ maxGapMs: 51, gapsOver50Ms: 1 });
  });

  it('expires old gaps while keeping more recent observations', () => {
    const cadence = new FrameCadence();
    for (const timestamp of [0, 80, 96]) cadence.note(timestamp);
    expect(cadence.snapshot(2_090)).toEqual({ maxGapMs: 16, gapsOver50Ms: 0 });
    expect(cadence.snapshot(2_100)).toBeUndefined();
  });

  it('bounds dense observation history within the time window', () => {
    const cadence = new FrameCadence();
    cadence.note(0);
    for (let timestamp = 80; timestamp <= 380; timestamp++) cadence.note(timestamp);
    expect(cadence.snapshot(380)).toEqual({ maxGapMs: 1, gapsOver50Ms: 0 });
  });

  it('preserves known gaps across a discontinuity in the observation sequence', () => {
    const cadence = new FrameCadence();
    cadence.note(0);
    cadence.note(70);
    cadence.note(170, 170, false);
    cadence.note(186);
    expect(cadence.snapshot(190)).toEqual({ maxGapMs: 70, gapsOver50Ms: 1 });
  });

  it('clears the history and frame baseline when reset', () => {
    const cadence = new FrameCadence();
    cadence.note(0);
    cadence.note(80);
    cadence.reset();
    cadence.note(500);
    expect(cadence.snapshot(500)).toBeUndefined();
    cadence.note(516);
    expect(cadence.snapshot(516)).toEqual({ maxGapMs: 16, gapsOver50Ms: 0 });
  });
});
