import { CHAT_LIMIT, CHAT_MAX_IMAGE_BYTES, CHAT_TTL_MS } from '@meeting/contracts';
import { expect, it } from 'vitest';
import { MeetingChat, ROOM_IMAGE_BYTES } from '../src/services/meeting-chat.js';
import { jpeg } from './fakes/chat-jpeg.js';

const sender = { identity: 'test', nickname: 'Ada' };
const post = { participantIdentity: sender.identity, text: 'hello' };

it('expires text and images at the same boundary, even in an idle room', () => {
  let now = 0;
  const chat = new MeetingChat(() => now);
  const message = chat.post('a', sender, { ...post, jpeg })!;
  expect(message.image).toEqual({ width: 2, height: 1 });
  now = CHAT_TTL_MS - 1;
  chat.post('a', sender, post);
  expect(chat.image('a', message.id)).toEqual(Buffer.from(jpeg, 'base64'));
  now++;
  chat.sweep();
  expect(chat.image('a', message.id)).toBeUndefined();
  expect(chat.history('a').messages).toHaveLength(1);
  chat.clear('a');
  expect(chat.history('a').messages).toEqual([]);
});

it('bounds message count and retained image bytes independently for each room', () => {
  const chat = new MeetingChat();
  for (let i = 0; i <= CHAT_LIMIT; i++) chat.post('one', sender, { ...post, text: String(i) });
  const messages = chat.history('one').messages;
  expect(messages).toHaveLength(CHAT_LIMIT);
  expect(messages[0].text).toBe('1');
  const src = Buffer.from(jpeg, 'base64');
  const full = Buffer.concat([src.subarray(0, -2), Buffer.alloc(CHAT_MAX_IMAGE_BYTES - src.length), src.subarray(-2)]);
  const image = { ...post, jpeg: full.toString('base64') };
  const first = chat.post('two', sender, image)!;
  const limit = ROOM_IMAGE_BYTES / CHAT_MAX_IMAGE_BYTES;
  for (let i = 0; i < limit; i++) chat.post('two', sender, image);
  expect(chat.history('two').messages).toHaveLength(limit);
  expect(chat.image('two', first.id)).toBeUndefined();
  expect(chat.history('one').messages).toEqual(messages);
});

it('rejects arbitrary data, damaged frames, and oversized image dimensions', () => {
  const chat = new MeetingChat();
  const wide = Buffer.from(jpeg, 'base64');
  wide.writeUInt16BE(65535, wide.indexOf(Buffer.from([0xff, 0xc0])) + 7);
  for (const bad of ['YWJjZA==', jpeg.slice(0, -8), wide.toString('base64')]) {
    expect(chat.post('room', sender, { ...post, jpeg: bad })).toBeUndefined();
  }
  expect(chat.history('room').messages).toEqual([]);
});
