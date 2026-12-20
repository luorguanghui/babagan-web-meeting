import type { NativeSurfaceRect } from '../meeting/native-screen-peer.js';
import type { ClientHost } from './host-bridge.js';

const previews = new WeakMap<MediaStream, AndroidScreenPreview>();
export function androidPreviewFor(stream?: MediaStream) {
  return stream && previews.get(stream);
}

type Size = { width: number; height: number };

/** Only sends layout and fallback controls. Pixels stay on Android. */
export class AndroidScreenPreview extends EventTarget {
  private layout?: { rect: NativeSurfaceRect; holes: NativeSurfaceRect[] };
  private requested = false;
  private switchDone: Promise<void> = Promise.resolve();

  constructor(private host: ClientHost, private sessionId: string, private signal: AbortSignal, public size: Size) {
    super();
  }

  bind(stream: MediaStream) {
    previews.set(stream, this);
    this.signal.addEventListener('abort', () => previews.delete(stream), { once: true });
  }

  resize(size: Size) {
    this.size = size;
    this.dispatchEvent(new Event('video'));
    if (this.layout) this.setSurface(true, 0, this.layout.rect, this.layout.holes);
  }

  private async send(command: Record<string, unknown>) {
    if (this.signal.aborted) return;
    await this.host.request('capture.sender', {
      sessionId: this.sessionId, peerId: this.sessionId, command
    }, { signal: this.signal, timeoutMs: 5000 });
  }

  setSurface(selected: boolean, _volume: number, rect: NativeSurfaceRect | null, holes: NativeSurfaceRect[] = []) {
    this.layout = selected && rect ? { rect, holes } : undefined;
    let fitted: NativeSurfaceRect | null = null;
    if (this.layout) {
      const box = this.layout.rect;
      const scale = Math.min(box.width / this.size.width, box.height / this.size.height);
      const width = Math.max(1, Math.round(this.size.width * scale));
      const height = Math.max(1, Math.round(this.size.height * scale));
      fitted = { x: box.x + Math.round((box.width - width) / 2),
        y: box.y + Math.round((box.height - height) / 2), width, height };
    }
    void this.send({ type: 'surface', rect: fitted, holes }).catch(() => {});
  }

  /** Keep the raw bridge dormant through negotiation and native reconnects. */
  requireRaw(enabled: boolean) {
    if (this.requested === enabled || this.signal.aborted) return this.switchDone;
    this.requested = enabled;
    const operation = this.switchDone.catch(() => {}).then(() => this.send({ type: 'raw', enabled }));
    this.switchDone = operation;
    // Some observer calls are fire-and-forget. Publishers still await the
    // actual switch before starting a browser or SFU connection.
    void operation.catch(() => {
      if (this.switchDone === operation) this.requested = !enabled;
    });
    return operation;
  }
}
