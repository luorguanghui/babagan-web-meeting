import { NATIVE_RTP_PROTOCOL } from '@meeting/contracts';
import type { NativeRtpSocket, NativeRtpSource } from '../meeting/native-rtp-peer.js';
import type { ClientHost } from './host-bridge.js';
import type { AndroidScreenPreview } from './android-screen-preview.js';

/** Reuse the room's per-viewer negotiation, route selection and fallback. Media stays in the service. */
class AndroidScreenSocket extends EventTarget implements NativeRtpSocket {
  readonly protocol = NATIVE_RTP_PROTOCOL;
  private readonly peerId = crypto.randomUUID();
  private readonly unsubscribe: () => void;
  readyState = 0;
  bufferedAmount = 0;
  report?: RTCStatsReport;
  limits?: { maxBitrate: number; maxFramerate: number };

  constructor(private host: ClientHost, private sessionId: string) {
    super();
    this.unsubscribe = host.subscribe(event => {
      if (this.readyState !== 1 || event.event !== 'capture.sender' || event.peerId !== this.peerId
        || event.sessionId !== sessionId || !event.data || typeof event.data !== 'object') return;
      const data = event.data as Record<string, unknown>;
      if (data.type === 'rtc-stats') {
        if (!Array.isArray(data.entries) || data.entries.length > 16) return;
        const entries = new Map<string, RTCStats>();
        for (const entry of data.entries) {
          if (!entry || typeof entry.id !== 'string' || typeof entry.type !== 'string' || !Number.isFinite(entry.timestamp)) return;
          entries.set(entry.id, entry);
        }
        this.report = entries;
        if (typeof data.maxBitrate === 'number' && typeof data.maxFramerate === 'number') {
          this.limits = { maxBitrate: data.maxBitrate, maxFramerate: data.maxFramerate };
        }
        return;
      }
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    });
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(message: string | ArrayBuffer) {
    if (this.readyState !== 1 || typeof message !== 'string') throw new Error('Invalid Android signaling command');
    const command = JSON.parse(message);
    this.bufferedAmount += message.length;
    void this.host.request('capture.sender', { sessionId: this.sessionId, peerId: this.peerId, command }, { timeoutMs: 5000 })
      .catch(() => { if (this.readyState === 1) this.dispatchEvent(new Event('error')); })
      .finally(() => { this.bufferedAmount -= message.length; });
  }

  close() {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.unsubscribe();
    void this.host.request('capture.sender', {
      sessionId: this.sessionId, peerId: this.peerId, command: { type: 'close' }
    }, { timeoutMs: 3000 }).catch(() => undefined);
    this.dispatchEvent(new Event('close'));
  }
}

export function androidScreenSender(host: ClientHost, sessionId: string, signal: AbortSignal,
  codecs: readonly ('h264' | 'h265')[], preview?: AndroidScreenPreview): NativeRtpSource {
  let reduced = false;
  return {
    signal, codecs, platform: 'android', texturePreview: Boolean(preview),
    open: () => new AndroidScreenSocket(host, sessionId),
    setRawFrameRate(rate) {
      if (preview) return preview.requireRaw(rate === 'full');
      if (signal.aborted || reduced === (rate === 15)) return Promise.resolve();
      reduced = rate === 15;
      return host.request<void>('capture.sender', { sessionId, peerId: sessionId, command: { type: 'preview', reduce: reduced } })
        .catch(() => { reduced = false; });
    }
  };
}
