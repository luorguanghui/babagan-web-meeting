import { afterEach, expect, it, vi } from 'vitest';
import { getClientSnapshot } from '../client/client-host.js';
import { watchMoqAnnouncement } from './screen-moq-announcement.js';
import { createMoqTransport, mediaRoutes } from './screen-moq-transport.js';

const { create, snapshot } = vi.hoisted(() => ({ create: vi.fn(), snapshot: vi.fn() }));
vi.mock('@moq/qmux', () => ({ default: class {
  constructor(...args: unknown[]) { create(...args); }
} }));
vi.mock('../client/client-host.js', () => ({ getClientSnapshot: snapshot }));

const grant = { slug: 'room', shareId: 'opaque', namespace: 'screen.hang', url: 'https://draft-18.cloudflare.mediaoverquic.com/temporary-secret' };
const signal = new AbortController().signal;

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('keeps Cloudflare secrets out of WebSocket URLs and only offers the same-origin bridge without WebTransport', async () => {
  vi.stubGlobal('WebTransport', undefined);
  vi.mocked(getClientSnapshot).mockReturnValue({ joined: true, update: 'idle' });
  expect(mediaRoutes(grant)).toEqual(['bridge']);
  await createMoqTransport(grant, 'bridge', signal);
  const [url, options] = create.mock.calls[0];
  expect(url.host).toBe(location.host);
  expect(url.pathname).toBe('/api/v1/meetings/room/screen-moq/publications/opaque/transport');
  expect(url.search).toBe('');
  expect(options).toEqual({ protocols: ['qmux-02.moqt-18'], requireProtocol: true });
  expect(JSON.stringify(create.mock.calls)).not.toContain('temporary-secret');
});

it('prioritizes physical Windows routes, with no system-default QUIC attempt on a capable host', async () => {
  const request = vi.fn().mockResolvedValue({ port: 51234, credential: 'x'.repeat(43) });
  snapshot.mockReturnValue({ host: { platform: 'windows', request }, info: { physicalMoq: 1 } });
  vi.stubGlobal('WebTransport', class { get protocol() { return 'moqt-18'; } });
  const socket = vi.fn();
  vi.stubGlobal('WebSocket', class { constructor(...args: unknown[]) { socket(...args); } });
  expect(mediaRoutes(grant)).toEqual(['physical', 'bridge']);
  expect(mediaRoutes({ ...grant, preferBridge: true })).toEqual(['bridge', 'physical']);
  await createMoqTransport(grant, 'physical', signal);
  expect(request).toHaveBeenCalledWith('meeting.moq', { token: 'temporary-secret' }, expect.objectContaining({ signal }));
  expect(socket).toHaveBeenCalledWith('ws://127.0.0.1:51234/moq', ['qmux-02.moqt-18', 'auth.' + 'x'.repeat(43)]);
  expect(JSON.stringify(socket.mock.calls)).not.toContain('temporary-secret');
  request.mockResolvedValueOnce({ port: 443, credential: 'x'.repeat(43) });
  await expect(createMoqTransport(grant, 'physical', signal)).rejects.toThrow('Invalid physical');
  expect(socket).toHaveBeenCalledOnce();
});

it('rejects an arbitrary relay, path extension, or aborted connection before contacting the host', async () => {
  const request = vi.fn();
  snapshot.mockReturnValue({ host: { platform: 'windows', request }, info: { physicalMoq: 1 } });
  for (const url of ['https://example.org/test', grant.url + '/extra', grant.url + '?more', grant.url + '#test']) {
    await expect(createMoqTransport({ ...grant, url }, 'physical', signal)).rejects.toThrow('Invalid MoQ');
  }
  await expect(createMoqTransport(grant, 'physical', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).not.toHaveBeenCalled();
});

it('allows the SDK to read the complete namespace reply even when the header is fragmented', async () => {
  const data = [7, 0, 2, 1, 2];
  const source = new ReadableStream<Uint8Array>({ start(controller) {
    for (const value of data) controller.enqueue(Uint8Array.of(value));
    controller.close();
  } });
  const original = { createBidirectionalStream: vi.fn(async () => ({ readable: source, writable: new WritableStream() })) };
  const observation = watchMoqAnnouncement(original as unknown as WebTransport);
  const stream = await observation.transport.createBidirectionalStream();
  await expect(observation.accepted).resolves.toBe(true);
  const reader = stream.readable.getReader();
  const received: number[] = [];
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    received.push(...part.value);
  }
  expect(received).toEqual(data);
});

it('does not mark a truncated REQUEST_OK as ready', async () => {
  const source = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(Uint8Array.of(7, 0, 3, 0));
    controller.close();
  } });
  const original = { createBidirectionalStream: async () => ({ readable: source, writable: new WritableStream() }) };
  const observer = watchMoqAnnouncement(original as unknown as WebTransport);
  const stream = await observer.transport.createBidirectionalStream();
  await expect(observer.accepted).resolves.toBe(false);
  await stream.readable.cancel();
});
