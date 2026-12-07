import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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
const ticketLifetimeMs = 30_000;
const maxRemoteTickets = 2048;

function signedTicket(key: Buffer, expires: number): string {
  const bytes = randomBytes(32);
  bytes.writeUInt32BE(Math.ceil(expires / 1000));
  const signature = createHmac('sha256', key).update('babagan-punch-ticket-v1\0').update(bytes.subarray(0, 16)).digest();
  bytes.set(signature.subarray(0, 16), 16);
  return bytes.toString('hex');
}

function signedTicketExpiry(key: Buffer, token: string, now: number): number | undefined {
  if (!/^[a-f0-9]{64}$/.test(token)) return;
  const bytes = Buffer.from(token, 'hex');
  const expires = bytes.readUInt32BE() * 1000;
  if (expires <= now || expires > now + ticketLifetimeMs + 5000) return;
  const mac = createHmac('sha256', key).update('babagan-punch-ticket-v1\0').update(bytes.subarray(0, 16)).digest();
  return timingSafeEqual(mac.subarray(0, 16), bytes.subarray(16)) ? expires : undefined;
}

function signedAddress(key: Buffer, token: string, ip: string, port: number): Buffer {
  const proof = Buffer.alloc(32);
  proof.writeUInt16BE(port);
  const mac = createHmac('sha256', key).update('babagan-punch-address-v1\0').update(token)
    .update(addressBytes(ip)).update(proof.subarray(0, 2)).digest();
  proof.set(mac.subarray(0, 30), 2);
  return proof;
}

/** Per participant AND ICE generation. A bearer ticket can obtain proof only by receiving a UDP reply. */
export class PunchWitness {
  private readonly tickets = new Map<string, Ticket>();
  private sockets: Socket[] = [];
  private pruneRemoteTicketsAfter = 0;
  constructor(readonly url: string, private readonly signingKey?: Buffer) {
    if (signingKey && signingKey.length !== 32) throw new Error('The UDP witness key must be 32 bytes');
  }

  issue(): string {
    const expires = Date.now() + ticketLifetimeMs;
    const token = this.signingKey ? signedTicket(this.signingKey, expires) : randomBytes(32).toString('hex');
    this.tickets.set(token, { expires, replies: 0, proofs: new Map() });
    return token;
  }
  revoke(token: string): void { this.tickets.delete(token); }
  verifies(token: string, ip: string, proof: string | undefined, hostPort?: number): boolean {
    const ticket = this.tickets.get(token);
    if (!proof || !ticket || ticket.expires <= Date.now()) return false;
    if (this.signingKey) {
      if (!/^[a-zA-Z0-9_-]{43}$/.test(proof) || !publicIp(ip)) return false;
      const bytes = Buffer.from(proof, 'base64url');
      const port = bytes.readUInt16BE();
      return (hostPort === undefined || hostPort === port) && timingSafeEqual(bytes, signedAddress(this.signingKey, token, ip, port));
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
    const ip = publicIp(remote.address);
    if (!token || !ip) return;
    const now = Date.now();
    let ticket = this.tickets.get(token);
    if (!ticket && this.signingKey) {
      const expires = signedTicketExpiry(this.signingKey, token, now);
      if (!expires) return;
      if (now >= this.pruneRemoteTicketsAfter) {
        this.pruneRemoteTicketsAfter = now + 1000;
        for (const [old, entry] of this.tickets) if (entry.expires <= now) this.tickets.delete(old);
      }
      if (this.tickets.size >= maxRemoteTickets) return;
      ticket = { expires, replies: 0, proofs: new Map() };
      this.tickets.set(token, ticket);
    }
    if (!ticket || ticket.expires <= now || ticket.replies >= 32) return;
    let ports = ticket.proofs.get(ip);
    if (!ports) ticket.proofs.set(ip, ports = new Map());
    const proof = ports.get(remote.port) ?? (this.signingKey ? signedAddress(this.signingKey, token, ip, remote.port) : randomBytes(32)).toString('base64url');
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

  async listen(): Promise<void> {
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
    if (results.every(r => r.status === 'rejected')) throw new Error('Could not bind the P2P UDP witness port');
  }
  async close(): Promise<void> {
    this.tickets.clear();
    await Promise.all(this.sockets.splice(0).map(socket => new Promise<void>(resolve => socket.close(resolve))));
  }
}
