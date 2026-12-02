import { afterEach, describe, expect, it, vi } from 'vitest';
import { advertiseRemoteControl, hasRemoteControl, parseRemoteControlMessage } from './remote-control-protocol.js';
import { RemoteControlViewer } from './remote-control-viewer.js';

const startOfVideo = 0xffff_fff0;

function link(supportsLocalCursor: boolean, onCancel?: (viewer: RemoteControlViewer) => void) {
  const viewer = new RemoteControlViewer();
  const messages: Array<{ type: string; id: string }> = [];
  const channel = Object.assign(new EventTarget(), { readyState: 'open', bufferedAmount: 0,
    send: (data: string) => {
      const message = JSON.parse(data) as { type: string; id: string };
      messages.push(message);
      if (message.type === 'cancel') onCancel?.(viewer);
    }, close() {} });
  const pc = Object.assign(new EventTarget(), { connectionState: 'connected' });
  const stream = {} as MediaStream;
  let currentStream = stream;
  const receive = (message: unknown) => channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  const dispose = viewer.attach(channel as unknown as RTCDataChannel, pc as unknown as RTCPeerConnection, () => currentStream, { supportsLocalCursor });
  viewer.setSignalingAvailable(true);
  receive({ type: 'availability', available: true });
  viewer.request();
  const id = messages.at(-1)!.id;
  return { viewer, stream, id, receive, dispose, messages, setStream: (next: MediaStream) => { currentStream = next; } };
}

describe('remote cursor metadata', () => {
  afterEach(() => vi.useRealTimers());

  it('clears the former grant and local cursor state before sending cancellation', () => {
    vi.useFakeTimers();
    const onCancel = vi.fn((viewer: RemoteControlViewer) => {
      expect(viewer.getSnapshot()?.phase).toBe('ready');
      expect(viewer.getCursorSnapshot()).toBeUndefined();
    });
    const { viewer, stream, id, receive, dispose } = link(true, onCancel);
    try {
      receive({ type: 'granted', id });
      viewer.observeVideoFrame(stream, 1);
      receive({ type: 'cursor-mode', id, mode: 'local', epoch: 1, rtpTimestamp: 1, shape: 'arrow' });
      expect(viewer.getCursorSnapshot()).toBe('arrow');
      viewer.stop();
      expect(onCancel).toHaveBeenCalledOnce();
    } finally { dispose(); }
  });

  it.each([false, true])('acknowledges reset for the retired grant after cancellation (reset arrived first: %s)', resetFirst => {
    vi.useFakeTimers();
    const { viewer, stream, id, receive, messages, dispose } = link(true);
    try {
      receive({ type: 'granted', id });
      viewer.observeVideoFrame(stream, 10);
      receive({ type: 'cursor-mode', id, mode: 'local', epoch: 1, rtpTimestamp: 10, shape: 'arrow' });
      const reset = { type: 'cursor-reset', id, epoch: 2 };
      if (resetFirst) receive(reset);
      viewer.stop();
      expect(viewer.getCursorSnapshot()).toBeUndefined();
      expect(viewer.sendInput({ kind: 'release' })).toBe(false);
      expect(messages.at(-1)).toEqual({ type: 'cancel', id });
      if (!resetFirst) receive(reset);
      expect(viewer.getCursorResetSnapshot()).toBe(2);
      expect(messages.at(-1)).toEqual({ type: 'cancel', id });
      viewer.acknowledgeCursorReset(1);
      expect(messages.at(-1)).toEqual({ type: 'cancel', id });
      receive({ type: 'cursor-mode', id, mode: 'local', epoch: 3, rtpTimestamp: 10, shape: 'hand' });
      expect(viewer.getCursorSnapshot()).toBeUndefined();
      viewer.acknowledgeCursorReset(2);
      expect(messages.at(-1)).toEqual({ type: 'cursor-reset-ack', id, epoch: 2 });
      receive({ type: 'ended', id, reason: 'ended' });
      expect(viewer.getCursorResetSnapshot()).toBeUndefined();
      viewer.request();
      expect(messages.at(-1)?.type).toBe('request');
    } finally { dispose(); }
  });

  it('preserves v1 capability and strictly validates bounded cursor messages', async () => {
    const { advertiseRemoteCursor, hasRemoteCursor } = await import('./remote-control-protocol.js');
    const sdp = advertiseRemoteControl('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n');
    expect(hasRemoteCursor(sdp)).toBe(false);
    expect(hasRemoteControl(advertiseRemoteCursor(sdp))).toBe(true);
    expect(hasRemoteCursor(advertiseRemoteCursor(sdp))).toBe(true);
    const id = '3b907392-8626-4dc3-93c7-e24c8efe6f9c';
    const mode = { type: 'cursor-mode', id, epoch: 1, mode: 'local', rtpTimestamp: startOfVideo, shape: 'arrow' };
    const state = { type: 'cursor-state', id, epoch: 1, shape: 'text' };
    for (const message of [mode, state]) expect(parseRemoteControlMessage(JSON.stringify(message))).toEqual(message);
    for (const message of [{ ...mode, epoch: 0 }, { ...mode, epoch: 0x8000_0000 },
      { ...mode, rtpTimestamp: 0x1_0000_0000 }, { ...mode, shape: 'url(test)' },
      { ...mode, mode: 'video' }, { ...state, extra: true }]) {
      expect(parseRemoteControlMessage(JSON.stringify(message))).toBeUndefined();
    }
  });

  it('uses the local cursor only for the granted stream after the marked frame appears', () => {
    vi.useFakeTimers();
    const { viewer, stream, id, receive, dispose } = link(true);
    try {
      const mode = { type: 'cursor-mode', id, epoch: 1, mode: 'local', rtpTimestamp: startOfVideo, shape: 'arrow' };
      receive(mode);
      expect(viewer.getCursorSnapshot()).toBeUndefined();
      receive({ type: 'granted', id });
      viewer.observeVideoFrame(stream, startOfVideo);
      expect(viewer.getCursorSnapshot()).toBe('video');

      receive({ ...mode, id: 'bbb4c2e2-e3fa-4ae4-8eb2-39364858a54d' });
      expect(viewer.getCursorSnapshot()).toBe('video');
      receive({ ...mode, rtpTimestamp: 5 });
      viewer.observeVideoFrame({} as MediaStream, 5);
      viewer.observeVideoFrame(stream, 4);
      expect(viewer.getCursorSnapshot()).toBe('video');
      receive({ type: 'cursor-state', id, epoch: 1, shape: 'text' });
      viewer.observeVideoFrame(stream, 6);
      expect(viewer.getCursorSnapshot()).toBe('text');
      viewer.setGameCursorOnly(true);
      expect(viewer.getCursorSnapshot()).toBe('hidden');
      receive({ type: 'cursor-state', id, epoch: 1, shape: 'hand' });
      expect(viewer.getCursorSnapshot()).toBe('hidden');
      viewer.setGameCursorOnly(false);
      expect(viewer.getCursorSnapshot()).toBe('hand');

      receive({ type: 'cursor-state', id, epoch: 1, shape: 'hidden' });
      expect(viewer.getCursorSnapshot()).toBe('hidden');
      receive({ type: 'cursor-mode', id, epoch: 2, mode: 'video', rtpTimestamp: 10 });
      receive({ ...mode, epoch: 1 });
      expect(viewer.getCursorSnapshot()).toBe('hidden');
      viewer.observeVideoFrame(stream, 11);
      expect(viewer.getCursorSnapshot()).toBe('video');

      receive({ ...mode, epoch: 3, rtpTimestamp: 11 });
      expect(viewer.getCursorSnapshot()).toBe('arrow');
      viewer.stop();
      viewer.observeVideoFrame(stream, 12);
      expect(viewer.getCursorSnapshot()).toBeUndefined();
    } finally { dispose(); }
  });

  it('ignores cursor metadata on an unnegotiated link', () => {
    vi.useFakeTimers();
    const { viewer, stream, id, receive, messages, dispose } = link(false);
    try {
      receive({ type: 'granted', id });
      receive({ type: 'cursor-mode', id, mode: 'local', epoch: 1, rtpTimestamp: 5, shape: 'arrow' });
      viewer.observeVideoFrame(stream, 5);
      expect(viewer.getSnapshot()?.phase).toBe('active');
      expect(viewer.getCursorSnapshot()).toBe('video');
      expect(messages).not.toContainEqual({ type: 'cursor-ready', id });
    } finally { dispose(); }
  });

  it('does not activate a new stream’s local cursor with a timestamp from the previous stream', () => {
    vi.useFakeTimers();
    const { viewer, stream, id, receive, dispose, setStream } = link(true);
    try {
      receive({ type: 'granted', id });
      receive({ type: 'cursor-mode', id, mode: 'local', epoch: 1, rtpTimestamp: 100, shape: 'arrow' });
      viewer.observeVideoFrame(stream, 100);
      expect(viewer.getCursorSnapshot()).toBe('arrow');

      const replacement = {} as MediaStream;
      setStream(replacement);
      receive({ type: 'cursor-mode', id, mode: 'local', epoch: 2, rtpTimestamp: 5, shape: 'text' });
      expect(viewer.getCursorSnapshot()).toBe('video');
      viewer.observeVideoFrame(replacement, 5);
      expect(viewer.getCursorSnapshot()).toBe('text');
    } finally { dispose(); }
  });

  it('reports real frame readiness and only acknowledges a cursor reset after local rendering is cleared', () => {
    vi.useFakeTimers();
    const { viewer, stream, id, receive, messages, dispose } = link(true);
    try {
      receive({ type: 'granted', id });
      viewer.observeVideoFrame(stream, undefined);
      expect(messages).not.toContainEqual({ type: 'cursor-ready', id });
      viewer.observeVideoFrame(stream, 100);
      expect(messages).toContainEqual({ type: 'cursor-ready', id });
      receive({ type: 'cursor-mode', id, epoch: 1, mode: 'local', rtpTimestamp: 100, shape: 'arrow' });
      expect(viewer.getCursorSnapshot()).toBe('arrow');
      receive({ type: 'cursor-reset', id, epoch: 2 });
      expect(viewer.getCursorSnapshot()).toBe('video');
      expect(messages).not.toContainEqual({ type: 'cursor-reset-ack', id, epoch: 2 });
      viewer.acknowledgeCursorReset(2);
      expect(messages).toContainEqual({ type: 'cursor-reset-ack', id, epoch: 2 });
      receive({ type: 'cursor-mode', id, epoch: 1, mode: 'local', rtpTimestamp: 100, shape: 'arrow' });
      expect(viewer.getCursorSnapshot()).toBe('video');
    } finally { dispose(); }
  });
});
