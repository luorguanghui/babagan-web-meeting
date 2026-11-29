import { expect, it } from 'vitest';
import { NativeLinkPressure } from './native-link-pressure.js';

function recordCorrelatedBursts(pressure: NativeLinkPressure): void {
  const totals = [20, 5, 20, 10];
  for (let index = 0; index < 12; index++) {
    const lost = Math.max(0, index - 7);
    const total = totals[index % totals.length];
    pressure.record({ at: index * 20, delayMs: -1_000_000_000_000 + lost * 24, missing: lost * total / 5, total });
  }
}

function recordScatteredBursts(pressure: NativeLinkPressure, delaySpread = 2): void {
  for (let index = 0; index < 36; index++) {
    const jitter = (index % 3 - 1) * delaySpread;
    pressure.record({ at: index * 20, delayMs: 35 + jitter, missing: index % 13 === 0 ? 1 : 0, total: 8 });
  }
}

it('detects loss fractions that rise with arrival delay across different burst sizes and clock origins', () => {
  const pressure = new NativeLinkPressure();
  recordCorrelatedBursts(pressure);

  const result = pressure.current(240);
  expect(result.kind).toBe('congested');
  expect(result.correlation).toBeCloseTo(1, 10);
});

it('detects scattered fragment losses independent of stable arrival delay', () => {
  const pressure = new NativeLinkPressure();
  recordScatteredBursts(pressure);

  const result = pressure.current(720);
  expect(result.kind).toBe('random-loss');
  expect(result.correlation).toBeCloseTo(0, 10);
});

it('waits for enough bursts to judge correlated loss', () => {
  const pressure = new NativeLinkPressure();
  for (let index = 0; index < 6; index++) {
    const missing = Math.max(0, index - 2);
    pressure.record({ at: index * 20, delayMs: 30 + missing * 20, missing, total: 8 });
  }

  expect(pressure.current(120)).toEqual({ kind: 'unknown' });
});

it('does not infer congestion from a single delayed burst with loss', () => {
  const pressure = new NativeLinkPressure();
  for (let index = 0; index < 24; index++) {
    const missing = index === 23 ? 1 : 0;
    pressure.record({ at: index * 20, delayMs: 30 + missing * 70, missing, total: 8 });
  }

  expect(pressure.current(480)).toEqual({ kind: 'unknown' });
});

it('keeps the result unknown when arrival delay is exactly flat', () => {
  const pressure = new NativeLinkPressure();
  recordScatteredBursts(pressure, 0);

  expect(pressure.current(720)).toEqual({ kind: 'unknown' });
});

it('keeps the result unknown when all bursts have the same loss fraction', () => {
  const pressure = new NativeLinkPressure();
  for (let index = 0; index < 24; index++) {
    pressure.record({ at: index * 20, delayMs: 35 + index % 3, missing: 1, total: 20 });
  }

  expect(pressure.current(480)).toEqual({ kind: 'unknown' });
});

it('requires meaningful delay variation before classifying correlated loss as congestion', () => {
  const pressure = new NativeLinkPressure();
  for (let index = 0; index < 24; index++) {
    const missing = index % 4 === 0 ? 1 : 0;
    pressure.record({ at: index * 20, delayMs: 35 + missing * 0.1, missing, total: 8 });
  }

  expect(pressure.current(480).kind).toBe('unknown');
});

it('requires stable arrival delay before judging uncorrelated loss as random', () => {
  const pressure = new NativeLinkPressure();
  recordScatteredBursts(pressure, 40);

  expect(pressure.current(720).kind).toBe('unknown');
});

it('requires a low fragment loss rate before judging uncorrelated loss as random', () => {
  const pressure = new NativeLinkPressure();
  for (let index = 0; index < 36; index++) {
    pressure.record({ at: index * 20, delayMs: 35 + index % 3, missing: index % 2 === 0 ? 3 : 0, total: 8 });
  }

  expect(pressure.current(720).kind).toBe('unknown');
});

it('drops old bursts from a window even after another loss is observed', () => {
  const pressure = new NativeLinkPressure();
  recordCorrelatedBursts(pressure);
  pressure.record({ at: 5000, delayMs: -1_000_000_000_000 + 24, missing: 1, total: 5 });

  expect(pressure.current(5000)).toEqual({ kind: 'unknown' });
});

it('expires the loss signal during an idle period', () => {
  const pressure = new NativeLinkPressure();
  recordScatteredBursts(pressure);

  expect(pressure.current(2800)).toEqual({ kind: 'unknown' });
});

it('bounds the number of bursts that contribute to the result', () => {
  const pressure = new NativeLinkPressure();
  recordCorrelatedBursts(pressure);
  for (let index = 0; index < 250; index++) {
    pressure.record({ at: 240 + index * 5, delayMs: -1_000_000_000_000, missing: 0, total: 8 });
  }

  expect(pressure.current(1500)).toEqual({ kind: 'unknown' });
});

it('ignores observations with no usable arrival sample', () => {
  const pressure = new NativeLinkPressure();
  recordCorrelatedBursts(pressure);
  pressure.record({ at: 240, delayMs: NaN, missing: 1, total: 8 });
  pressure.record({ at: 240, delayMs: -1_000_000_000_000, missing: 8, total: 8 });

  expect(pressure.current(240).kind).toBe('congested');
});

it('clears observations when the link is reset', () => {
  const pressure = new NativeLinkPressure();
  recordScatteredBursts(pressure);
  pressure.reset();

  expect(pressure.current(720)).toEqual({ kind: 'unknown' });
});
