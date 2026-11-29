// Optional test dependency lives under output/native-validation/local-turn, outside the application.
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
const require = createRequire(fileURLToPath(new URL('../../../output/native-validation/local-turn/package.json', import.meta.url)));
const Turn = require('node-turn');
const probe = createSocket('udp4');
probe.bind(0, '127.0.0.1'); await once(probe, 'listening');
const port = probe.address().port;
const closed = once(probe, 'close'); probe.close(); await closed;
const username = randomBytes(8).toString('hex'), credential = randomBytes(24).toString('hex');
const turn = new Turn({ listeningIps: ['127.0.0.1'], relayIps: ['127.0.0.1'], listeningPort: port,
  realm: 'local-verification', authMech: 'long-term', credentials: { [username]: credential }, debugLevel: 'OFF' });
turn.start(); await once(turn.network.sockets[0], 'listening');
// Optional shared queue on this process's loopback TURN ChannelData egress. ICE allocation/authentication
// uses the real server. Both viewers share serialization bandwidth, including SCTP retransmissions.
const shaping = process.env.BABAGAN_TURN_SHAPING ? JSON.parse(process.env.BABAGAN_TURN_SHAPING) : undefined;
const load = { channelPackets: 0, dropped: 0, enqueuedBytes: 0, start: null };
if (shaping) {
  const socket = turn.network.sockets[0], send = socket.send.bind(socket);
  let next = 0;
  socket.send = function(bytes, port, address, callback) {
    if ((bytes[0] & 0xc0) !== 0x40) return send(bytes, port, address, callback);
    // The low-RTT experiment gives embedded ICE connectivity checks a small priority queue. This
    // decouples the reported candidate-pair RTT from sustained media goodput; SCTP data is still shaped.
    if (shaping.icePriority && bytes.length >= 24 && (bytes[4] & 0xc0) === 0 && bytes.readUInt32BE(8) === 0x2112a442) {
      globalThis.setTimeout(() => send(bytes, port, address, callback), 3);
      return;
    }
    const now = globalThis.performance.now();
    if (load.start === null && bytes.length > 600) load.start = Date.now();
    const elapsed = load.start === null ? 0 : Date.now() - load.start;
    const mbps = elapsed < shaping.coldMs ? shaping.coldMbps : shaping.steadyMbps;
    load.channelPackets++;
    const finish = Math.max(next, now) + bytes.length * .008 / mbps;
    if (finish - now > shaping.queueMs) { load.dropped++; callback?.(null, bytes.length); return; }
    next = finish; load.enqueuedBytes += bytes.length;
    globalThis.setTimeout(() => send(bytes, port, address, callback), finish - now + shaping.rttMs / 2);
  };
}
process.send({ urls: 'turn:127.0.0.1:' + port + '?transport=udp', username, credential });
const stop = () => { turn.stop(); process.exit(); };
process.on('message', m => m === 'stats' ? process.send(load) : stop()); process.once('disconnect', stop);
