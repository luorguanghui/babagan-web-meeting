import { PunchWitness } from './punch-witness.js';

const url = process.env.P2P_PUNCH_ALTERNATE_WITNESS_URL?.trim();
const key = process.env.P2P_PUNCH_ALTERNATE_WITNESS_KEY?.trim();
if (!url || !/^stun:(?:\[[a-f0-9:]+\]|[a-z0-9_.-]+):\d{1,5}$/i.test(url)
  || Number(url.slice(url.lastIndexOf(':') + 1)) < 1 || Number(url.slice(url.lastIndexOf(':') + 1)) > 65535
  || !key || !/^[a-f0-9]{64}$/i.test(key)) {
  throw new Error('Configure the alternate UDP witness URL with an explicit port and a 32-byte hex key');
}
const witness = new PunchWitness(url, Buffer.from(key, 'hex'));
await witness.listen();
process.once('SIGINT', () => { void witness.close(); });
process.once('SIGTERM', () => { void witness.close(); });
