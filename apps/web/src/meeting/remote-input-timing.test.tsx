import { expect, it } from 'vitest';
import { RemoteInputTiming } from './remote-input-timing.js';

it('matches only recorded actions and publishes bounded round-trip samples', () => {
  const timing = new RemoteInputTiming();
  timing.track(4, 100);
  expect(timing.confirm(3, 110)).toBeUndefined();
  expect(timing.confirm(4, 125)).toEqual({ samples: 1, p90Ms: 25, p99Ms: 25 });
  expect(timing.confirm(4, 2000)).toBeUndefined();
  for (let n = 5; n <= 75; n++) timing.track(n, 2000);
  expect(timing.confirm(5, 2010)).toBeUndefined();
  expect(timing.confirm(75, 2040)).toEqual({ samples: 2, p90Ms: 40, p99Ms: 40 });
  timing.track(76, 2050);
  timing.reset();
  expect(timing.confirm(76, 2070)).toBeUndefined();
});
