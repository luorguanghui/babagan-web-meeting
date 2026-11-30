// Translate only the ICE host ports of these local test browsers. DTLS/SCTP and the ICE credentials are unchanged.
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { networkInterfaces } from 'node:os';
export function localHostShaper(profile) {
  const allowed = new Set(['127.0.0.1', ...Object.values(networkInterfaces()).flat().filter(x => x?.family === 'IPv4').map(x => x.address)]);
  const pairs = new Map(), sockets = [], timers = new Set();
  const stats = { start: null, packets: 0, dropped: 0, enqueuedBytes: 0, proxyPorts: [] };
  let next = 0, closed = false;
  async function bind(address) {
    const socket = createSocket('udp4');
    sockets.push(socket);
    socket.bind(0, address);
    await once(socket, 'listening');
    stats.proxyPorts.push(socket.address().port);
    return socket;
  }
  function forward(socket, packet, destination) {
    if (closed)
      return;
    const now = globalThis.performance.now(), stun = packet.length >= 20 && (packet[0] & 0xc0) === 0 && packet.readUInt32BE(4) === 0x2112a442;
    if (stats.start === null && !stun && packet.length > 600)
      stats.start = Date.now();
    const elapsed = stats.start === null ? 0 : Date.now() - stats.start;
    const inPulse = profile.pulseAtMs !== undefined && elapsed >= profile.pulseAtMs && elapsed < profile.pulseAtMs + profile.pulseMs;
    const mbps = inPulse ? profile.pulseMbps : elapsed < profile.coldMs ? profile.coldMbps : profile.steadyMbps;
    let wait = 0;
    stats.packets++;
    if (!(profile.icePriority && stun)) {
      const finish = Math.max(now, next) + packet.length * .008 / mbps;
      if (finish - now > profile.queueMs) {
        stats.dropped++;
        return;
      }
      next = finish;
      wait = finish - now + profile.rttMs / 2;
    }
    stats.enqueuedBytes += packet.length;
    const timer = globalThis.setTimeout(() => {
      timers.delete(timer);
      if (!closed)
        socket.send(packet, destination.port, destination.address);
    }, wait);
    timers.add(timer);
  }
  return { stats, async route(message, deliver) {
      if (message.type === 'offer' || message.type === 'answer') {
        return deliver({ ...message, value: message.value.replace(/^a=candidate:.*\r?\n/gm, '').replace(/^a=end-of-candidates\r?\n/gm, '') });
      }
      if (message.type !== 'ice')
        return deliver(message);
      if (!message.value)
        return;
      const original = JSON.parse(message.value), fields = original.candidate.split(/\s+/);
      if (fields[2]?.toLowerCase() !== 'udp' || fields[7] !== 'host' || !allowed.has(fields[4]))
        return;
      const isSender = message.from === 'sender', id = [isSender ? message.to : message.from, message.generation].join('/');
      let pair = pairs.get(id);
      if (!pair) {
        pair = {};
        pairs.set(id, pair);
      }
      const side = isSender ? 'sender' : 'viewer';
      if (pair[side])
        return;
      pair[side] = { address: fields[4], port: Number(fields[5]), fields, original, message };
      if (!pair.sender || !pair.viewer || pair.started)
        return;
      pair.started = true;
      const [a, b] = await Promise.all([bind(pair.sender.address), bind(pair.viewer.address)]);
      a.on('message', (packet, from) => { if (from.address === pair.sender.address && from.port === pair.sender.port)
        forward(b, packet, pair.viewer); });
      b.on('message', (packet, from) => { if (from.address === pair.viewer.address && from.port === pair.viewer.port)
        forward(a, packet, pair.sender); });
      const rewrite = (peer, proxy) => {
        const fields = [...peer.fields];
        fields[4] = proxy.address().address;
        fields[5] = String(proxy.address().port);
        return { ...peer.message, value: JSON.stringify({ ...peer.original, candidate: fields.join(' ') }) };
      };
      await Promise.all([deliver(rewrite(pair.sender, b)), deliver(rewrite(pair.viewer, a))]);
    }, close() {
      closed = true;
      for (const timer of timers)
        globalThis.clearTimeout(timer);
      timers.clear();
      for (const socket of sockets)
        socket.close();
    } };
}
