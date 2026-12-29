// Feed the native loopback stats through the same policy as a granted, clocked Windows session.
import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { InteractiveVideoPlayout } from '../../web/src/meeting/interactive-video-playout.ts';
import { inspectP2pMediaHealth } from '../../web/src/meeting/p2p-media-health.ts';

let change;
const policy = new InteractiveVideoPlayout({
  setInteractivePlayout(enabled, active) { change = { enabled, active }; }
}, true);

for await (const line of createInterface({ input: stdin })) {
  const report = new Map(JSON.parse(line).map(entry => [entry.id, entry]));
  change = undefined;
  policy.observe(true, inspectP2pMediaHealth(report));
  stdout.write(JSON.stringify(change ?? null) + '\n');
}
