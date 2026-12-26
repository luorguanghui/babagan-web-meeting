import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { BlockList, isIP } from 'node:net';

// Require globally routable unicast addresses even for the optional direct-WS check.
const excluded = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]
] as const) excluded.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  excluded.addSubnet(ip, bits, 'ipv6');
}

function addressBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split('.').map(Number));
  const [left, right] = ip.split('::').map(part => part ? part.split(':') : []);
  const words = right ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right] : left;
  const bytes = Buffer.alloc(16);
  words.forEach((word, i) => bytes.writeUInt16BE(parseInt(word, 16), 2 * i));
  return bytes;
}

export function observedPunchIp(direct: boolean | undefined, address: string | undefined,
  headers: Record<string, unknown>): string | undefined {
  return direct && !['forwarded','x-forwarded-for','cf-connecting-ip','via'].some(name => headers[name] !== undefined)
    ? publicIp(address) : undefined;
}

export function publicIp(value: string | undefined): string | undefined {
  if (!value || value.includes('%') || !isIP(value)) return;
  let ip = value;
  if (isIP(value) === 6) {
    ip = new URL(`http://[${value}]`).hostname.slice(1, -1);
    if (ip.startsWith('::ffff:')) ip = Array.from(addressBytes(ip).subarray(12)).join('.');
  }
  if (isIP(ip) === 4) return excluded.check(ip, 'ipv4') ? undefined : ip;
  return /^[23]/.test(ip) && !excluded.check(ip, 'ipv6') ? ip : undefined;
}

const cookie = 0x2112a442;
const proofAttribute = 0xc061;
type Ticket = { expires: number; replies: number; proofs: Map<string, Map<number, string>> };

interface IPv6Witness { host: string; key: Buffer; address?: string; ipv4Address?: string }

// Opt-in alongside the persistent DB. No key material in the client configuration,
// compose environment, process arguments or release metadata.
export function readIPv6Witness(databasePath: string): IPv6Witness | undefined {
  let text: string;
  try { text = readFileSync(join(dirname(databasePath), 'punch-witness-v6.json'), 'utf8'); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Cannot read IPv6 witness configuration');
  }
  try {
    const {host, key, address, ipv4Address} = JSON.parse(text);
    if (typeof host === 'string' && host.length <= 253 && /^(?:[a-z0-9][a-z0-9-]*\.)+[a-z0-9-]+$/i.test(host)
      && typeof key === 'string' && /^[a-f0-9]{64}$/i.test(key)
      && (address === undefined || (isIP(address) === 6 && publicIp(address) === address))
      && (ipv4Address === undefined || (isIP(ipv4Address) === 4 && publicIp(ipv4Address) === ipv4Address))) {
      return {host, key: Buffer.from(key, 'hex'), address, ipv4Address};
    }
  } catch { /* Do not log the JSON parser's input. */ }
  throw new Error('Invalid IPv6 witness configuration');
}

/** Per participant AND ICE generation. A bearer ticket can obtain proof only by receiving a UDP reply. */
export class PunchWitness {
  private readonly tickets = new Map<string, Ticket>();
  private sockets: Socket[] = [];
  readonly url: string;
  readonly ipv6Url: string;
  readonly ipv4Url?: string;
  constructor(readonly localUrl: string, private readonly edge?: IPv6Witness) {
    const port = new URL(localUrl.replace(/^stun:/i, 'udp://')).port || '3478';
    this.url = edge ? `stun:${edge.host}:${port}` : localUrl;
    this.ipv6Url = edge?.address ? `stun:[${edge.address}]:${port}` : this.url;
    if (edge?.ipv4Address) this.ipv4Url = `stun:${edge.ipv4Address}:${port}`;
  }

  issue(): string {
    const expires = Date.now() + 30_000;
    const raw = randomBytes(32);
    if (this.edge) {
      raw.writeUInt32BE(Math.floor(expires / 1000));
      createHmac('sha256', this.edge.key).update('babagan/v6-ticket/1\0')
        .update(raw.subarray(0, 16)).digest().copy(raw, 16, 0, 16);
    }
    const token = raw.toString('hex');
    this.tickets.set(token, { expires, replies: 0, proofs: new Map() });
    return token;
  }
  revoke(token: string): void { this.tickets.delete(token); }
  verifies(token: string, ip: string, proof: string | undefined, hostPort?: number): boolean {
    const ticket = this.tickets.get(token);
    if (!proof || !ticket || ticket.expires <= Date.now()) return false;
    // Bind the receipt to the observed port. IPv4 mappings can vary
    // by destination, so their STUN samples are verified as an IP group.
    const family = isIP(ip);
    if (this.edge && hostPort !== undefined && (family === 6 || (family === 4 && this.ipv4Url)) && publicIp(ip) === ip
      && Number.isInteger(hostPort) && hostPort >= 1024 && hostPort <= 65535 && /^[\w-]{43}$/.test(proof)) {
      const bytes = addressBytes(ip);
      const endpoint = Buffer.alloc(bytes.length + 2);
      bytes.copy(endpoint);
      endpoint.writeUInt16BE(hostPort, bytes.length);
      const expected = createHmac('sha256', this.edge.key).update(`babagan/v${family}-receipt/1\0`)
        .update(Buffer.from(token, 'hex')).update(endpoint).digest('base64url');
      if (timingSafeEqual(Buffer.from(expected), Buffer.from(proof))) return true;
    }
    const ports = ticket.proofs.get(ip);
    return !!ports && (hostPort === undefined ? [...ports.values()].includes(proof) : ports.get(hostPort) === proof);
  }

  /** Only the fixed-size authenticated Binding walk is supported. Other STUN and TURN requests get no response. */
  response(packet: Buffer, remote: Pick<RemoteInfo, 'address' | 'port'>): Buffer | undefined {
    if (packet.length < 88 || packet.length > 256 || packet.length % 4 || packet.readUInt16BE(0) !== 1
      || packet.readUInt16BE(2) !== packet.length - 20 || packet.readUInt32BE(4) !== cookie) return;
    let token: string | undefined;
    for (let offset = 20; offset < packet.length;) {
      const size = packet.readUInt16BE(offset + 2);
      if (offset + 4 + size > packet.length) return;
      if (packet.readUInt16BE(offset) === 6) {
        if (size !== 64 || token !== undefined) return;
        token = packet.toString('latin1', offset + 4, offset + 4 + size);
      }
      offset += 4 + Math.ceil(size / 4) * 4;
    }
    const ticket = token && this.tickets.get(token);
    if (!ticket || ticket.expires <= Date.now() || ticket.replies >= 32) return;
    const ip = publicIp(remote.address);
    if (!ip) return;
    let ports = ticket.proofs.get(ip);
    if (!ports) ticket.proofs.set(ip, ports = new Map());
    const proof = ports.get(remote.port) ?? randomBytes(32).toString('base64url');
    ports.set(remote.port, proof);
    ticket.replies += 1;
    const bytes = addressBytes(ip);
    const length = 8 + bytes.length;
    const reply = Buffer.alloc(20 + length + 48);
    reply.writeUInt16BE(0x101); reply.writeUInt16BE(reply.length - 20, 2);
    packet.copy(reply, 4, 4, 20);
    reply.writeUInt16BE(0x0020, 20); reply.writeUInt16BE(4 + bytes.length, 22);
    reply[25] = bytes.length === 4 ? 1 : 2;
    reply.writeUInt16BE(remote.port ^ (cookie >>> 16), 26);
    for (let i = 0; i < bytes.length; i++) reply[28 + i] = bytes[i] ^ reply[4 + i];
    reply.writeUInt16BE(proofAttribute, 20 + length); reply.writeUInt16BE(43, 22 + length);
    reply.write(proof, 24 + length, 'ascii');
    return reply;
  }

  async listen(): Promise<{ ipv4: boolean; ipv6: boolean }> {
    const port = Number(new URL(this.url.replace(/^stun:/i, 'udp://')).port) || 3478;
    // Separate sockets let IPv4-only kernels serve IPv4 and dual-stack kernels serve both families.
    const results = await Promise.allSettled((['udp4', 'udp6'] as const).map(type => new Promise<void>((resolve, reject) => {
      const socket = createSocket({ type, ipv6Only: type === 'udp6' });
      const failed = (err: Error) => { try { socket.close(); } catch { /* Bind may have failed before opening an fd. */ } reject(err); };
      socket.once('error', failed);
      socket.on('message', (data, remote) => {
        const reply = this.response(data, remote);
        if (reply) socket.send(reply, remote.port, remote.address, () => { /* Unreachable peers time out. */ });
      });
      socket.bind(port, type === 'udp4' ? '0.0.0.0' : '::', () => {
        socket.removeListener('error', failed);
        socket.on('error', () => { /* Datagram errors leave standard ICE available. */ });
        this.sockets.push(socket);
        resolve();
      });
    })));
    const [ipv4, ipv6] = results.map(result => result.status === 'fulfilled');
    if (!ipv4 && !ipv6) throw new Error('Could not bind the P2P UDP witness port');
    return { ipv4, ipv6 };
  }
  async close(): Promise<void> {
    this.tickets.clear();
    await Promise.all(this.sockets.splice(0).map(socket => new Promise<void>(resolve => socket.close(resolve))));
  }
}
