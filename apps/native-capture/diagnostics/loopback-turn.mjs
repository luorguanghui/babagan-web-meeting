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
process.send({ urls: 'turn:127.0.0.1:' + port + '?transport=udp', username, credential });
const stop = () => { turn.stop(); process.exit(); };
process.once('message', stop); process.once('disconnect', stop);
