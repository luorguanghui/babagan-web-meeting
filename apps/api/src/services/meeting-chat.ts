import { randomUUID } from 'node:crypto';
import {
  CHAT_IMAGE_EDGE, CHAT_LIMIT, CHAT_MAX_IMAGE_BYTES, CHAT_TTL_MS,
  type ChatMessage, type ChatPost
} from '@meeting/contracts';
import type { ParticipantSession } from '../repositories/models.js';

export const ROOM_IMAGE_BYTES = 6 * 1024 * 1024;
type Entry = { message: ChatMessage; bytes?: Buffer };

// Clients re-encode to baseline JPEG. Read the frame header without allocating
// decoded pixels, and never accept an arbitrary MIME type or remote URL.
function readImage(encoded: string) {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > CHAT_MAX_IMAGE_BYTES || bytes.length < 20 || bytes.toString('base64') !== encoded
    || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return;
  let image: ChatMessage['image'];
  for (let i = 2; i + 4 < bytes.length;) {
    if (bytes[i++] !== 0xff) return;
    const marker = bytes[i++];
    const size = bytes.readUInt16BE(i);
    if (size < 2 || i + size > bytes.length - 2) return;
    if (marker === 0xc0) {
      if (image || size < 11 || bytes[i + 2] !== 8) return;
      const height = bytes.readUInt16BE(i + 3), width = bytes.readUInt16BE(i + 5);
      if (!width || !height || Math.max(width, height) > CHAT_IMAGE_EDGE) return;
      image = { width, height };
    } else if (marker === 0xda) {
      return image && i + size < bytes.length - 2 ? { bytes, image } : undefined;
    } else if (marker !== 0xdb && marker !== 0xc4 && marker !== 0xdd && (marker < 0xe0 || marker > 0xef)) return;
    i += size;
  }
}

export class MeetingChat {
  private readonly rooms = new Map<string, Entry[]>();
  constructor(private readonly now: () => number = Date.now) {}

  private active(slug: string) {
    const entries = this.rooms.get(slug) ?? [];
    const cutoff = this.now() - CHAT_TTL_MS;
    while (entries.length && entries[0].message.sentAt <= cutoff) entries.shift();
    if (!entries.length) this.rooms.delete(slug);
    return entries;
  }

  sweep() { for (const slug of this.rooms.keys()) this.active(slug); }
  clear(slug: string) { this.rooms.delete(slug); }

  history(slug: string) {
    return { now: this.now(), messages: this.active(slug).map(entry => entry.message) };
  }

  image(slug: string, id: string) {
    return this.active(slug).find(entry => entry.message.id === id)?.bytes;
  }

  post(slug: string, sender: Pick<ParticipantSession, 'identity' | 'nickname'>, post: ChatPost) {
    const text = post.text.trim();
    const photo = post.jpeg ? readImage(post.jpeg) : undefined;
    if ((!text && !photo) || (post.jpeg !== undefined && !photo)) return;
    const message: ChatMessage = {
      id: randomUUID(), sender: sender.identity, name: sender.nickname, text, sentAt: this.now(),
      ...(photo ? { image: photo.image } : {})
    };
    const entries = this.active(slug);
    entries.push({ message, bytes: photo?.bytes });
    let total = entries.reduce((sum, entry) => sum + (entry.bytes?.length ?? 0), 0);
    while (entries.length > CHAT_LIMIT || total > ROOM_IMAGE_BYTES) total -= entries.shift()!.bytes?.length ?? 0;
    this.rooms.set(slug, entries);
    return message;
  }
}
