import { CloudflareSfuSessionResponseSchema, type CloudflareSfuPublication, type CloudflareSfuSessionResponse } from '@meeting/contracts';
import { apiNoContent, apiRequest, ApiRequestError } from '../api/client.js';
import { getNativeRtpSource } from './native-capture.js';
import { CloudflareNativePublisher, withGatheredNativeIce } from './cloudflare-native-publisher.js';
import { androidSfuReceiver, NativeScreenPeer, offersNativeRtpVideo, windowsScreenReceiver, windowsSfuReceiver } from './native-screen-peer.js';
import { isTerminalCloudflareError, SfuRouteUnavailable } from './cloudflare-recovery.js';
import { getClientSnapshot } from '../client/client-host.js';
import type { ScreenSharePublishOptions } from './screen-share.js';
import { applyBrowserVideoCodecPreference, setScreenVideoEncoding, type BrowserEncodingPreference } from './browser-video-encoding.js';
import { changeScreenTrack } from './screen-stream.js';
import { CloudflarePlayout } from './screen-playout.js';
import { hasActiveMedia, readHevcLevel, withNativeScreenBitrateHints } from './native-screen-sdp.js';
import { computeResolutionScale } from './screen-resolution.js';
import { readScreenSenderEncoding, type ScreenQualitySource } from './screen-share-quality.js';
export interface CloudflareScreenApi {
  publish(body: unknown): Promise<CloudflareSfuSessionResponse>;
  ready(sessionId: string): Promise<void>;
  subscribe(shareId: string): Promise<CloudflareSfuSessionResponse>;
  answer(sessionId: string, answer: RTCSessionDescriptionInit): Promise<void>;
  close(sessionId: string): Promise<void>;
}

// An ICE-lite SFU may not accept connectivity checks until the answer has
// reached it. Keep the full libnice check window even on a slow API hop.
function nativeSubscriptionOffer(sdp: string) {
  const candidates: RTCIceCandidateInit[] = [];
  let index = -1;
  let complete = false;
  const lines = sdp.split(/\r?\n/).filter(line => {
    if (line.startsWith('m=')) index++;
    if (index < 0) return true;
    if (line === 'a=end-of-candidates') { complete = true; return false; }
    if (!line.startsWith('a=candidate:')) return true;
    candidates.push({ candidate: line.slice(2), sdpMLineIndex: index });
    return false;
  });
  return { sdp: candidates.length ? lines.join('\r\n') : sdp, candidates, complete };
}
export class CloudflareScreenSession {
  private native?: CloudflareNativePublisher;
  private receiver?: NativeScreenPeer;
  private attemptedAndroid = false;
  get usedAndroidReceiver() { return this.attemptedAndroid; }
  private readonly rejected: Array<'h265' | 'h264'> = [];
  private pc?: RTCPeerConnection;
  private sessionId?: string;
  private epoch = 0;
  private tail: Promise<void> = Promise.resolve();
  private readonly abort = new AbortController();
  private readonly clones: MediaStreamTrack[] = [];
  private readonly remoteTracks = new Set<MediaStreamTrack>();
  private readonly playout = new CloudflarePlayout();
  private shown = false;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private lossReported = false;
  private pinned = false;
  private connected = false;
  constructor(private readonly deps: {
    physicalSfu?: boolean;
    api: CloudflareScreenApi;
    fetchIceServers(): Promise<RTCIceServer[]>;
    createPeerConnection?(ice: RTCIceServer[]): RTCPeerConnection;
    createMediaStream?(): MediaStream;
    onStream?(stream: MediaStream): void;
    onError?(error: Error): void;
  }) { }
  publish(stream: MediaStream, options: ScreenSharePublishOptions, preference: BrowserEncodingPreference = 'hardware'): Promise<void> {
    return this.negotiate(async (epoch) => {
      const tracks = [stream.getVideoTracks()[0], stream.getAudioTracks()[0]].filter((t): t is MediaStreamTrack => Boolean(t));
      if (tracks.filter(t => t.kind === 'video').length !== 1)
        throw new Error('Cloudflare SFU requires one screen video track.');
      const [video, audio] = tracks;
      const source = options.nativeCapture && getNativeRtpSource(video);
      if (source && !source.platform && options.codec !== 'vp8'
        && (options.encodingEngine === 'native-hevc-first' || options.encodingEngine === 'native-auto')) {
        const ice = await this.deps.fetchIceServers();
        const codecs = options.encodingEngine === 'native-hevc-first' ? ['h265', 'h264'] as const : ['h264', 'h265'] as const;
        for (const codec of codecs) {
          if (!this.current(epoch)) return;
          if (source.signal.aborted) throw new Error('Screen capture ended.');
          if (!source.codecs.includes(codec) || (options.codec !== 'auto' && options.codec !== codec)) continue;
          try {
            const publisher = this.native = new CloudflareNativePublisher(source, codec, options, ice, !!audio,
              error => { if (this.current(epoch) && this.native === publisher) this.deps.onError?.(error); });
            const body = await publisher.prepare(audio);
            if (!this.current(epoch)) return;
            const allocation = await this.deps.api.publish(body);
            this.sessionId = allocation.sessionId;
            if (!this.current(epoch)) return;
            await publisher.connect(allocation.sessionDescription);
          } catch (error) {
            await this.closeNative();
            await this.cleanup();
            if (!this.current(epoch)) return;
            if (isTerminalCloudflareError(error) || (error instanceof ApiRequestError && [409, 429].includes(error.status))) throw error;
            this.rejected.push(codec);
            continue;
          }
          if (this.current(epoch)) await this.deps.api.ready(this.sessionId!);
          return;
        }
      }
      const pc = await this.create(epoch);
      if (!pc) return;
      await this.pinBrowserSfu(pc);
      if (!this.current(epoch)) return;
      // The Windows D3D11 lease can retain the original picker track for
      // preview. Its browser fallback needs the same 60 fps request as web.
      if (source && !source.platform && options.frameRate === 60 && video.applyConstraints && !source.openBrowserVideo) {
        const constraints = video.getConstraints?.() ?? {};
        await video.applyConstraints({ ...constraints, frameRate: { min: 60, ideal: 60, max: 60 } })
          .catch(() => video.applyConstraints({ ...constraints, frameRate: { ideal: 60 } }).catch(() => undefined));
        if (!this.current(epoch)) return;
      }
      const browserOptions = this.rejected.length && options.codec === 'auto' ? { ...options, codec: 'h264' as const } : options;
      const transceivers = await Promise.all(tracks.map(async track => {
        const clone = track.clone();
        clone.contentHint = track.contentHint;
        this.clones.push(clone);
        const transceiver = pc.addTransceiver(clone, { direction: 'sendonly', streams: [stream], sendEncodings: [{ maxBitrate: track.kind === 'video' ? options.maxBitrate : 128000, ...(track.kind === 'video' ? { maxFramerate: options.frameRate } : {}) }] });
        const codecSelection = track.kind === 'video'
          ? await applyBrowserVideoCodecPreference(transceiver, browserOptions, preference, track.getSettings?.() ?? {},
            options.preferCloudflareHevc ? 'cloudflare-hevc' : undefined) : undefined;
        return { track, transceiver, codecSelection };
      }));
      if (!this.current(epoch)) return;
      const offer = await pc.createOffer();
      await pc.setLocalDescription(options.nativeCapture && offer.sdp !== undefined
        ? { ...offer, sdp: withNativeScreenBitrateHints(offer.sdp, options.maxBitrate) } : offer);
      await waitForGatheredIce(pc, this.abort.signal);
      if (!this.current(epoch))
        return;
      const allocation = await this.deps.api.publish({ sessionDescription: description(pc, 'offer'), tracks: transceivers.map(({ track, transceiver }) => {
          if (transceiver.mid === null)
            throw new Error('Cloudflare SFU offer has no media MID.');
          return { kind: track.kind, mid: transceiver.mid };
        }) });
      this.sessionId = allocation.sessionId;
      if (!this.current(epoch))
        return;
      if (allocation.sessionDescription.type !== 'answer')
        throw new Error('Cloudflare SFU returned an invalid publisher answer.');
      if (this.pinned && !supportsPinnedSfu(allocation.sessionDescription.sdp)) {
        throw new SfuRouteUnavailable('Cloudflare SFU is using another media address.');
      }
      await pc.setRemoteDescription(options.nativeCapture
        ? { ...allocation.sessionDescription, sdp: withNativeScreenBitrateHints(allocation.sessionDescription.sdp, options.maxBitrate) }
        : allocation.sessionDescription);
      for (const { track, transceiver, codecSelection } of transceivers) {
        if (track.kind !== 'video')
          continue;
        await setScreenVideoEncoding(transceiver.sender, {
          maxBitrate: options.maxBitrate, maxFramerate: options.frameRate,
          scaleResolutionDownBy: computeResolutionScale(track.getSettings?.() ?? {}) ?? 1
        }, codecSelection);
      }
      await this.waitForBrowser(pc);
      await waitForVideo(pc, this.abort.signal, 'send');
      if (this.current(epoch))
        await this.deps.api.ready(allocation.sessionId);
    });
  }
  subscribe(publication: CloudflareSfuPublication, browserOnlyOnAndroid = false): Promise<void> {
    return this.negotiate(async (epoch) => {
      const pc = await this.create(epoch);
      if (!pc)
        return;
      const stream = this.deps.createMediaStream?.() ?? new MediaStream();
      const pending: RTCTrackEvent[] = [];
      const mapping: {
        tracks?: CloudflareSfuSessionResponse['tracks'];
      } = {};
      const accept = (event: RTCTrackEvent) => {
        if (!this.current(epoch) || this.pc !== pc)
          return;
        const expected = mapping.tracks?.find(t => t.mid === event.transceiver.mid);
        if (!expected || expected.kind !== event.track.kind)
          return;
        if (event.receiver) this.playout.attach(event.receiver);
        if (!stream.getTracks().includes(event.track))
          changeScreenTrack(stream, 'addTrack', event.track);
        const show = () => { if (this.current(epoch) && this.pc === pc && !this.shown && event.track.kind === 'video' && !event.track.muted && event.track.readyState === 'live') {
          this.shown = true;
          this.deps.onStream?.(stream);
        } };
        event.track.addEventListener('unmute', show, { once: true });
        show();
      };
      pc.ontrack = event => {
        if (this.pc !== pc || !this.current(epoch)) return;
        this.remoteTracks.add(event.track);
        if (mapping.tracks) accept(event);
        else pending.push(event);
      };
      const allocation = await this.deps.api.subscribe(publication.shareId);
      this.sessionId = allocation.sessionId;
      if (!this.current(epoch))
        return;
      if (allocation.shareId !== publication.shareId || allocation.sessionDescription.type !== 'offer')
        throw new Error('Cloudflare SFU returned a stale subscription.');
      await pc.setRemoteDescription(allocation.sessionDescription);
      const answer = await pc.createAnswer();
      if (!this.current(epoch)) return;
      // Cloudflare advertises multiple codecs even for a single HEVC publisher.
      // A WebView answer accepting only H264 can still have an active video MID.
      const rejected = !!answer.sdp && /^m=video /m.test(answer.sdp) && !hasActiveMedia(answer.sdp, 'video');
      const missingHevc = readHevcLevel(allocation.sessionDescription.sdp) !== undefined
        && (rejected || readHevcLevel(answer.sdp ?? '') === undefined);
      const adaptive = offersNativeRtpVideo(allocation.sessionDescription.sdp)
        && (windowsSfuReceiver() ?? (browserOnlyOnAndroid ? undefined : androidSfuReceiver()));
      const host = adaptive || (missingHevc && windowsScreenReceiver());
      if (host) {
        this.attemptedAndroid = host.platform === 'android';
        // WebView may lack HEVC even when the Windows player can decode it.
        // Reuse this subscription, never add a P2P control or data channel.
        const ice = pc.getConfiguration().iceServers ?? [];
        this.releasePeer();
        const receiver = this.receiver = new NativeScreenPeer(host, ice, 'all', 'cloudflare-sfu');
        this.observeConnection(receiver, epoch);
        receiver.addEventListener('video', () => {
          if (this.current(epoch) && this.receiver === receiver && receiver.stream && !this.shown) {
            this.shown = true;
            this.deps.onStream?.(receiver.stream);
          }
        });
        const candidates: RTCIceCandidate[] = [];
        receiver.onicecandidate = ({ candidate }) => {
          if (candidate && candidates.length < 128) candidates.push(candidate);
        };
        const remote = nativeSubscriptionOffer(allocation.sessionDescription.sdp);
        await receiver.setRemoteDescription({ type: 'offer', sdp: remote.sdp });
        const local = await receiver.createAnswer();
        // The SFU offer lists H.265 even for an H.264 publication. Let a
        // phone without HEVC accept the other payloads and verify a real frame.
        if (!local.sdp || !hasActiveMedia(local.sdp, 'video') || (!this.attemptedAndroid && missingHevc && readHevcLevel(local.sdp) === undefined)
          || (allocation.tracks.some(t => t.kind === 'audio') && !hasActiveMedia(local.sdp, 'audio'))) {
          throw new Error('Native player rejected Cloudflare media.');
        }
        await receiver.setLocalDescription(local);
        await waitForPc(receiver, 'icegatheringstatechange', () => receiver.iceGatheringState === 'complete',
          this.abort.signal, 8000, () => candidates.length > 0);
        // GLib can report completion just before its final queued callbacks.
        await new Promise(resolve => setTimeout(resolve, 100));
        if (!this.current(epoch)) return;
        await this.deps.api.answer(allocation.sessionId, { type: 'answer', sdp: withGatheredNativeIce(local.sdp, candidates) });
        if (!this.current(epoch)) return;
        for (const candidate of remote.candidates) await receiver.addIceCandidate(candidate);
        if (remote.candidates.length && remote.complete) await receiver.addIceCandidate(null);
        await waitForPc(receiver, 'connectionstatechange', () => receiver.connectionState === 'connected', this.abort.signal, 20000);
        return;
      }
      if (rejected) throw new Error('Cloudflare SFU video codec unavailable.');
      const acceptTracks = () => {
        mapping.tracks = allocation.tracks;
        for (const event of pending.splice(0)) accept(event);
      };
      if (!missingHevc) acceptTracks();
      if (supportsPinnedSfu(allocation.sessionDescription.sdp)) await this.pinBrowserSfu(pc);
      if (!this.current(epoch)) return;
      await pc.setLocalDescription(answer);
      await waitForGatheredIce(pc, this.abort.signal);
      if (!this.current(epoch))
        return;
      await this.deps.api.answer(allocation.sessionId, description(pc, 'answer'));
      await this.waitForBrowser(pc);
      if (missingHevc) {
        // An unmute event alone does not establish that this browser can
        // decode the forwarded payload. Keep the relay until the first frame.
        await waitForVideo(pc, this.abort.signal, 'decode');
        acceptTracks();
      }
    });
  }
  async getStatsReport(): Promise<RTCStatsReport | undefined> { return (this.pc ?? this.receiver)?.getStats(); }
  async getQualitySource(): Promise<ScreenQualitySource | undefined> {
    const rejectedNativeCodecs = this.rejected.length ? [...this.rejected] : undefined;
    if (this.native) return { ...this.native.quality(), rejectedNativeCodecs };
    if (this.receiver) {
      const key = this.receiver;
      const report = await key.getStats().catch(() => undefined);
      if (this.attemptedAndroid && this.receiver === key && report && key.presentationStalled(report, performance.now())) {
        key.reportRenderFailure();
        return undefined;
      }
      return this.receiver === key ? { key, transport: 'cloudflare-sfu', report } : undefined;
    }
    const pc = this.pc;
    if (!pc) return undefined;
    const report = await pc.getStats().catch(() => undefined);
    if (pc !== this.pc) return undefined;
    this.playout.observe(report);
    const sender = pc.getSenders?.().find(value => value.track?.kind === 'video');
    return { key: pc, transport: 'cloudflare-sfu', report, encoding: readScreenSenderEncoding(sender),
      matchedVideoTargetMs: this.playout.requestedVideoMs,
      ...(rejectedNativeCodecs ? { rejectedNativeCodecs, nativeFallback: 'codec-options-exhausted' as const } : {}) };
  }
  private async closeNative() {
    const publisher = this.native;
    this.native = undefined;
    await publisher?.close();
  }
  private releasePeer() {
    this.receiver?.close();
    this.receiver = undefined;
    this.playout.close();
    this.pc?.close();
    this.pc = undefined;
    for (const track of this.clones) track.stop();
    this.clones.length = 0;
    for (const track of this.remoteTracks) track.stop();
    this.remoteTracks.clear();
  }
  async close(): Promise<void> {
    this.epoch++;
    clearTimeout(this.disconnectTimer);
    this.abort.abort();
    this.releasePeer();
    await Promise.all([this.closeNative(), this.tail.catch(() => undefined)]);
    await this.cleanup();
  }
  private current(epoch: number): boolean { return epoch === this.epoch && !this.abort.signal.aborted; }
  private async pinBrowserSfu(pc: RTCPeerConnection) {
    const { host, info } = getClientSnapshot();
    if (this.deps.physicalSfu === false || host?.platform !== 'windows' || info?.physicalSfu !== 1) return;
    const route = await host.request<{port: number; username: string; credential: string}>('meeting.sfu', undefined, {
      signal: this.abort.signal, timeoutMs: 15_000
    }).catch(() => undefined);
    if (this.abort.signal.aborted || !route || !Number.isInteger(route.port) || route.port < 1024 || route.port > 65535
        || route.username !== 'meeting' || !/^[\w-]{43}$/.test(route.credential)) return;
    // Only the browser peer uses the loopback endpoint. Native libnice
    // binds its own physical sockets and must retain the original ICE list.
    pc.setConfiguration({ ...pc.getConfiguration(), iceTransportPolicy: 'relay', iceServers: [{
      urls: `turn:127.0.0.1:${route.port}?transport=tcp`, username: route.username, credential: route.credential
    }] });
    this.pinned = true;
  }
  private async waitForBrowser(pc: RTCPeerConnection) {
    try {
      await waitForPc(pc, 'connectionstatechange', () => pc.connectionState === 'connected', this.abort.signal, this.pinned ? 8_000 : 20_000);
      this.connected = true;
    } catch (error) {
      if (this.pinned && !this.abort.signal.aborted) throw new SfuRouteUnavailable('Physical Cloudflare SFU route unavailable.');
      throw error;
    }
  }
  private async create(epoch: number): Promise<RTCPeerConnection | undefined> {
    if (this.pc || this.native || this.receiver || this.abort.signal.aborted)
      throw new Error('Cloudflare SFU session is already used.');
    const ice = await this.deps.fetchIceServers();
    if (!this.current(epoch))
      return;
    const pc = this.deps.createPeerConnection?.(ice) ?? new RTCPeerConnection({ iceServers: ice });
    this.pc = pc;
    this.observeConnection(pc, epoch);
    return pc;
  }
  private observeConnection(pc: RTCPeerConnection | NativeScreenPeer, epoch: number) {
    const reportLoss = () => {
      if (!this.current(epoch) || this.lossReported || (this.pc !== pc && this.receiver !== pc)) return;
      this.lossReported = true;
      this.deps.onError?.(this.pinned && !this.connected ? new SfuRouteUnavailable('Physical Cloudflare SFU route unavailable.')
        : new Error(`Cloudflare SFU media connection ${pc.connectionState}. Reconnecting automatically.`));
    };
    pc.addEventListener('connectionstatechange', () => {
      if (!this.current(epoch)) return;
      if (pc.connectionState === 'disconnected') {
        this.disconnectTimer ??= setTimeout(reportLoss, 2000);
      } else {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = undefined;
        if (pc.connectionState === 'failed') reportLoss();
      }
    });
  }
  private negotiate(operation: (epoch: number) => Promise<void>): Promise<void> {
    const epoch = this.epoch;
    const task = this.tail.then(() => operation(epoch)).catch(async (error) => {
      this.releasePeer();
      await this.closeNative();
      await this.cleanup();
      if (this.current(epoch))
        throw error;
    }).finally(async () => { if (!this.current(epoch))
      await this.cleanup(); });
    this.tail = task.catch(() => undefined);
    return task;
  }
  private async cleanup(): Promise<void> {
    const id = this.sessionId;
    this.sessionId = undefined;
    if (id)
      await this.deps.api.close(id).catch(() => undefined);
  }
}
// Match the worker's narrow destination check; never forward an SDP-selected
// target to the host. A changed address uses regular WebRTC on the next try.
function supportsPinnedSfu(sdp: string): boolean {
  return /^a=candidate:\S+ 1 udp \d+ 141\.101\.90\.0 1473 typ host\b/im.test(sdp);
}

function description(pc: RTCPeerConnection, type: 'offer' | 'answer'): RTCSessionDescriptionInit {
  if (!pc.localDescription?.sdp)
    throw new Error('Cloudflare SFU SDP is missing.');
  return { type, sdp: pc.localDescription.sdp };
}
function waitForGatheredIce(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  // A stalled STUN request may keep gathering active despite usable candidates.
  // Cloudflare's bounded gathering pattern sends the candidates already in SDP;
  // the subsequent connected/video deadlines still verify an actual media path.
  return waitForPc(pc, 'icegatheringstatechange', () => pc.iceGatheringState === 'complete', signal, 8000,
    () => /^a=candidate:/m.test(pc.localDescription?.sdp ?? ''));
}
function waitForPc(pc: RTCPeerConnection | NativeScreenPeer, event: string, done: () => boolean, signal: AbortSignal, timeout: number, readyAtTimeout?: () => boolean): Promise<void> {
  if (signal.aborted)
    return Promise.reject(new Error('Cloudflare SFU session stopped.'));
  if (done())
    return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); pc.removeEventListener(event, check); signal.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(new Error('Cloudflare SFU session stopped.')); };
    const check = () => { if (done()) {
      cleanup();
      resolve();
    }
    else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      cleanup();
      reject(new Error('Cloudflare SFU connection failed.'));
    } };
    const timer = setTimeout(() => {
      cleanup();
      if (!signal.aborted && pc.connectionState !== 'closed' && pc.connectionState !== 'failed' && readyAtTimeout?.()) resolve();
      else reject(new Error('Cloudflare SFU negotiation timed out.'));
    }, timeout);
    pc.addEventListener(event, check);
    signal.addEventListener('abort', abort, { once: true });
    check();
  });
}
export function createCloudflareScreenApi(slug: string): CloudflareScreenApi {
  const base = `/meetings/${encodeURIComponent(slug)}/screen-sfu`;
  // Allocation can use two 10s upstream calls, followed by bounded cleanup.
  // Do not abandon a valid allocation before that server-side budget finishes.
  const request = (method: string, body?: unknown) => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(45000) });
  return {
    publish: body => apiRequest(`${base}/publish`, CloudflareSfuSessionResponseSchema, request('POST', body)),
    ready: sessionId => apiNoContent(`${base}/publish/ready`, request('POST', { sessionId })),
    subscribe: shareId => apiRequest(`${base}/subscribe`, CloudflareSfuSessionResponseSchema, request('POST', { shareId })),
    answer: (id, sessionDescription) => apiNoContent(`${base}/sessions/${encodeURIComponent(id)}/answer`, request('PUT', { sessionDescription })),
    close: id => apiNoContent(`${base}/sessions/${encodeURIComponent(id)}`, request('DELETE'))
  };
}
async function waitForVideo(pc: RTCPeerConnection, signal: AbortSignal, direction: 'send' | 'decode'): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!signal.aborted && pc.connectionState === 'connected') {
    const report = await pc.getStats();
    let ready = false;
    report.forEach(stat => {
      if (stat.kind !== 'video' && stat.mediaType !== 'video') return;
      if (direction === 'send' ? stat.type === 'outbound-rtp' && (stat.framesSent > 0 || stat.bytesSent > 0)
        : stat.type === 'inbound-rtp' && stat.framesDecoded > 0) ready = true;
    });
    if (ready)
      return;
    if (Date.now() >= deadline)
      break;
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(new Error('Cloudflare SFU session stopped.')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 250);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted)
        abort();
    });
  }
  throw new Error(direction === 'send' ? 'Cloudflare SFU publisher did not send video before the media deadline.'
    : 'Cloudflare SFU viewer could not decode video.');
}
