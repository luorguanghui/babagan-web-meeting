import type { PersonalAccount, PersonalClientMessage, PersonalDevice, PersonalSession, PersonalSignal } from '@meeting/contracts';

import type { ClientHost } from '../client/host-bridge.js';
import { capturePersonalWindowsScreen } from '../meeting/native-capture.js';
import { createP2pShareController, type P2pShareController } from '../meeting/p2p-share-controller.js';
import { P2pViewerController, type ViewerP2pState } from '../meeting/p2p-viewer-controller.js';
import { RemoteControlHost } from '../meeting/remote-control-host.js';
import { RemoteControlViewer, type RemoteControlViewerStatus } from '../meeting/remote-control-viewer.js';

export interface PersonalViewerSnapshot {
  controller: RemoteControlViewer;
  transport: ViewerP2pState;
  stream?: MediaStream;
  control?: RemoteControlViewerStatus;
}

export class PersonalRemoteSession {
  readonly id: string;
  readonly role: PersonalSession['role'];
  readonly peer: PersonalDevice;
  private readonly lifetime = new AbortController();
  private viewer?: P2pViewerController;
  private remoteViewer?: RemoteControlViewer;
  private share?: P2pShareController;
  private remoteHost?: RemoteControlHost;
  private stream?: MediaStream;
  private screenEnded?: () => void;
  private unsubscribe: Array<() => void> = [];
  private requested = false;
  private mediaReady = false;
  private controlled = false;
  private readonly deadline: ReturnType<typeof setTimeout>;

  constructor(private readonly attachment: PersonalSession, private readonly options: {
    account: PersonalAccount;
    device: PersonalDevice;
    host?: ClientHost;
    send(message: PersonalClientMessage): boolean;
    changed(): void;
    ended(reason: 'stopped' | 'unavailable'): void;
  }) {
    this.id = attachment.sessionId;
    this.role = attachment.role;
    this.peer = attachment.peer;
    this.deadline = setTimeout(() => this.end('unavailable'), 60_000);
  }

  start(): void {
    const attachment = this.attachment;
    if (attachment.role === 'host') void this.startHost(attachment);
    else this.startViewer();
  }

  getPlayback(): PersonalViewerSnapshot | undefined {
    if (!this.viewer || !this.remoteViewer) return undefined;
    return { controller: this.remoteViewer, transport: this.viewer.getState(),
      stream: this.viewer.getStream() ?? undefined, control: this.remoteViewer.getSnapshot() };
  }

  async receive(message: PersonalSignal): Promise<void> {
    if (this.lifetime.signal.aborted || message.sessionId !== this.id) return;
    try {
      const from = this.peer.id;
      switch (message.type) {
        case 'offer':
          this.mediaReady = false;
          await this.viewer?.acceptOffer(from, message.sdp, message.generation);
          break;
        case 'answer': await this.share?.handleAnswer(from, message.sdp, message.generation); break;
        case 'ice':
          if (this.viewer) await this.viewer.handleIce(from, message.candidate, message.generation);
          else await this.share?.handleIce(from, message.candidate, message.generation);
          break;
        case 'media-ready': this.share?.handleMediaReady(from, message.generation); break;
        case 'retry': this.share?.handleRetry(from); break;
      }
    } catch { this.end('unavailable'); }
  }

  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    clearTimeout(this.deadline);
    for (const stop of this.unsubscribe.splice(0)) stop();
    this.remoteViewer?.setSignalingAvailable(false);
    this.remoteHost?.setSignalingAvailable(false);
    this.viewer?.close();
    void this.share?.stop().catch(() => undefined);
    for (const track of this.stream?.getTracks() ?? []) {
      if (this.screenEnded) track.removeEventListener('ended', this.screenEnded);
      track.stop();
    }
    this.stream = undefined;
  }

  private send(message: PersonalSignal): void {
    if (!this.lifetime.signal.aborted && !this.options.send(message)) this.end('unavailable');
  }

  private end(reason: 'stopped' | 'unavailable'): void {
    if (!this.lifetime.signal.aborted) this.options.ended(reason);
  }

  private get iceTransportPolicy(): RTCIceTransportPolicy {
    return this.attachment.relayOnly ? 'relay' : 'all';
  }

  private startViewer(): void {
    const sessionId = this.id;
    const remote = this.remoteViewer = new RemoteControlViewer();
    this.viewer = new P2pViewerController({
      sendAnswer: (_to, sdp, generation) => this.send({ type: 'answer', sessionId, sdp, generation }),
      sendIce: (_to, candidate, generation) => this.send({ type: 'ice', sessionId, candidate, generation }),
      sendMediaReady: (_to, generation) => {
        this.mediaReady = true;
        this.send({ type: 'media-ready', sessionId, generation });
        queueMicrotask(update);
      },
      sendRetry: () => this.send({ type: 'retry', sessionId }),
      sendBye: () => this.end('unavailable')
    }, this.attachment.iceServers, {
      iceTransportPolicy: this.iceTransportPolicy,
      attachRemoteControl: (channel, pc, getStream, options) => remote.attach(channel, pc, getStream, options),
      isRemoteControlEngaged: remote.isEngagedOn,
      onFallback: () => this.end('unavailable')
    });
    const update = () => {
      if (this.lifetime.signal.aborted) return;
      const view = this.getPlayback();
      if (view?.control?.phase === 'active') {
        this.controlled = true;
        clearTimeout(this.deadline);
      } else if (this.controlled || (this.requested && view?.control?.reason)) {
        this.end(view?.control?.reason ? 'unavailable' : 'stopped');
        return;
      }
      if (!this.requested && this.mediaReady && view?.control?.phase === 'ready' && view.stream) {
        this.requested = true;
        remote.request();
      }
      this.options.changed();
    };
    this.unsubscribe.push(remote.subscribe(update), this.viewer.subscribe(update));
    remote.setSignalingAvailable(true);
    this.options.changed();
  }

  private async startHost(attachment: Extract<PersonalSession, { role: 'host' }>): Promise<void> {
    const { host, account, device } = this.options;
    if (host?.platform !== 'windows') { this.end('unavailable'); return; }
    const sessionId = this.id;
    try {
      const stream = await capturePersonalWindowsScreen(host, {
        accountId: account.id, deviceId: device.id, sessionId, ticket: attachment.ticket
      }, this.lifetime.signal);
      if (this.lifetime.signal.aborted) { stream.getTracks().forEach(track => track.stop()); return; }
      this.stream = stream;
      const controlHost: ClientHost = {
        platform: host.platform,
        request: (method, params, options) => method === 'remoteControl.request'
          ? host.request('personal.request', { ...params, personalSessionId: sessionId }, options)
          : host.request(method, params, options),
        subscribe: listener => host.subscribe(listener)
      };
      const remote = this.remoteHost = new RemoteControlHost(
        () => controlHost, identity => identity === this.peer.id ? this.peer.label : undefined, true
      );
      this.unsubscribe.push(remote.subscribe(() => {
        if (remote.getSnapshot()?.phase === 'active') {
          this.controlled = true;
          clearTimeout(this.deadline);
        } else if (this.controlled && !remote.getSnapshot()) this.end('stopped');
      }));
      this.screenEnded = () => this.end('stopped');
      stream.getVideoTracks()[0].addEventListener('ended', this.screenEnded, { once: true });
      remote.setSignalingAvailable(true);
      this.share = createP2pShareController({
        slug: sessionId,
        // The viewer's relay-only policy guarantees a TURN hop. The host can use
        // its direct leg to the relay, which also works with the native RTP sender.
        fetchIceServers: async () => attachment.iceServers,
        signaling: {
          sendOffer: (_to, sdp, generation) => this.send({ type: 'offer', sessionId, sdp, generation }),
          sendIce: (_to, candidate, generation) => this.send({ type: 'ice', sessionId, candidate, generation }),
          sendBye: () => this.end('stopped')
        },
        attachRemoteControl: (...args) => remote.attach(...args),
        attachNativeRemoteControl: (...args) => remote.attachTransport(...args),
        isRemoteControlEngaged: remote.isEngagedOn,
        allowRelayedControl: true,
        onViewerFallback: () => this.end('unavailable')
      });
      await this.share.start(stream, {
        codec: 'auto', encodingEngine: 'native-auto', nativeCapture: true,
        frameRate: 60, maxBitrate: 8_000_000, degradationPreference: 'maintain-framerate'
      }, [{ identity: this.peer.id, nickname: this.peer.label }]);
    } catch { this.end('unavailable'); }
  }
}
