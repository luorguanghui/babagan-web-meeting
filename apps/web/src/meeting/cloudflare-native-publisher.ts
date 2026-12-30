import type { CloudflareSfuPublishRequest, NativeVideoCodec } from '@meeting/contracts';
import { hasActiveMedia } from './native-screen-sdp.js';
import { getClientSnapshot } from '../client/client-host.js';
import { NativeRtpPeer, type NativeRtpSource, type NativeRtpState } from './native-rtp-peer.js';
import type { ScreenSharePublishOptions } from './screen-share.js';
import type { ScreenQualitySource } from './screen-share-quality.js';
import { ProjectAudioCapture } from './software-media/audio.js';

type Candidate = Pick<RTCIceCandidateInit, 'candidate' | 'sdpMLineIndex'>;
type Track = CloudflareSfuPublishRequest['tracks'][number];

// GStreamer trickles ICE over the loopback socket. Our SFU API accepts one
// complete offer, so keep the original media order, BUNDLE mids and payloads.
export function withGatheredNativeIce(sdp: string, candidates: Candidate[]): string {
  const [session, ...sections] = sdp.trimEnd().split(/\r?\n(?=m=)/);
  const media = sections.map((section, index) => {
    const lines = new Set(section.split(/\r?\n/));
    lines.delete('a=end-of-candidates');
    for (const c of candidates) {
      if (c.sdpMLineIndex === index && c.candidate && /^candidate:[^\r\n]+$/.test(c.candidate)) {
        lines.add('a=' + c.candidate);
      }
    }
    if ([...lines].some(line => line.startsWith('a=candidate:'))) lines.add('a=end-of-candidates');
    return [...lines].join('\r\n');
  });
  const gathered = [session, ...media, ''].join('\r\n');
  if (!/^a=candidate:/m.test(gathered) || gathered.length > 65536) throw new Error('Invalid native SFU ICE offer or answer.');
  return gathered;
}

function publication(sdp: string, candidates: Candidate[], audio: boolean): CloudflareSfuPublishRequest {
  const tracks = sdp.split(/\r?\nm=/).slice(1).map((section): Track => {
    const kind = /^(video|audio) /.exec(section)?.[1];
    const mid = /^a=mid:([A-Za-z0-9_-]{1,32})\r?$/m.exec(section)?.[1];
    if (!mid || (kind !== 'video' && kind !== 'audio') || !hasActiveMedia(sdp, kind, true)) {
      throw new Error('Invalid native SFU media section.');
    }
    return { kind, mid };
  });
  if (tracks.length !== (audio ? 2 : 1) || !tracks.some(t => t.kind === 'video')
    || tracks.some(t => t.kind === 'audio') !== audio || new Set(tracks.map(t => t.mid)).size !== tracks.length) {
    throw new Error('Incomplete native SFU offer.');
  }
  return { tracks, sessionDescription: { type: 'offer', sdp: withGatheredNativeIce(sdp, candidates) } };
}

function acceptsCodec(sdp: string, codec: NativeVideoCodec): boolean {
  const video = sdp.split(/\r?\nm=/).find(s => s.startsWith('video '));
  if (!video || !hasActiveMedia(sdp, 'video') || /^a=sendonly\r?$/m.test(video)) return false;
  const payloads = video.split(/\r?\n/, 1)[0].split(/\s+/).slice(3);
  return [...video.matchAll(/^a=rtpmap:(\d+)\s+(\w+)\/90000\r?$/gmi)]
    .some(([, pt, name]) => payloads.includes(pt) && name.toLowerCase() === codec);
}

// Legacy D3D11 senders otherwise use an unlimited GOP once the SFU
// advertises PLI/FIR. That feedback does not guarantee a keyframe reaches
// each late subscriber. Opt into the sender's two-second refresh locally.
// Keep ordinary NACK, RTX, congestion feedback and the SFU offer intact.
export function withSfuKeyframeRefresh(answer: string): string {
  return answer.split(/(?=^m=)/m).map(section => !section.startsWith('m=video ') ? section
    : section.replace(/^a=rtcp-fb:(?:\d+|\*)[ \t]+(?:nack[ \t]+pli|ccm[ \t]+fir)[ \t]*(?:\r?\n|$)/gim, '')
  ).join('');
}

/** A single view-only native WebRTC connection. The screen lease belongs to the room. */
export class CloudflareNativePublisher {
  private readonly peer: NativeRtpPeer;
  private readonly audio?: ProjectAudioCapture;
  private readonly candidates: Candidate[] = [];
  private offer?: string;
  private independentRefresh = false;
  private gathered = false;
  private candidateDrain?: ReturnType<typeof setTimeout>;
  private connected = false;
  private answered = false;
  private flowing = false;
  private active = false;
  private stopped = false;
  private failure?: Error;
  private check?: () => void;
  private disconnect?: ReturnType<typeof setTimeout>;

  constructor(source: NativeRtpSource, private readonly codec: NativeVideoCodec,
    private readonly options: ScreenSharePublishOptions, iceServers: RTCIceServer[],
    audio: boolean, private readonly onLoss: (error: Error) => void) {
    this.peer = new NativeRtpPeer(source, {
      codec, maxBitrate: options.maxBitrate, audio, remoteControl: false, iceServers, iceTransportPolicy: 'all',
      ...(getClientSnapshot().info?.nativeScreenSfuRate === 1 ? { cloudflareSfu: true } : {})
    }, {
      offer: (sdp, refresh) => {
        this.offer = sdp;
        this.independentRefresh = refresh === true;
        this.check?.();
      },
      candidate: c => {
        if (c && this.candidates.length < 128) this.candidates.push(c);
        if (!c || this.gathered || this.candidateDrain) this.finishGathering();
      },
      state: state => this.stateChanged(state),
      videoProgress: () => {
        if (this.answered && this.connected) { this.flowing = true; this.check?.(); }
      },
      error: () => this.fail('Native SFU sender failed.')
    });
    if (audio) this.audio = new ProjectAudioCapture((data, at) => this.peer.audio(data, at),
      () => this.fail('Native SFU audio failed.'), { localOpus: true });
  }

  async prepare(track?: MediaStreamTrack): Promise<CloudflareSfuPublishRequest> {
    let audioReady = !this.audio;
    if (this.audio && track) void this.audio.start(track).then(() => {
      audioReady = true; this.check?.();
    }, () => this.fail('Native SFU audio failed.'));
    // GStreamer can report gathering complete before queued candidates arrive.
    await this.wait(12000, timeout => audioReady && !!this.offer && (this.gathered || timeout)
      && (this.candidates.length > 0 || /^a=candidate:/m.test(this.offer)));
    return publication(this.offer!, this.candidates, !!this.audio);
  }

  async connect(answer: RTCSessionDescriptionInit): Promise<void> {
    if (this.stopped || this.failure || answer.type !== 'answer' || !answer.sdp || !acceptsCodec(answer.sdp, this.codec)
      || (this.audio && !hasActiveMedia(answer.sdp, 'audio'))) throw new Error('SFU rejected native media.');
    this.answered = true;
    const sdp = this.independentRefresh ? answer.sdp : withSfuKeyframeRefresh(answer.sdp);
    if (!this.peer.answer(sdp)) throw new Error('Native SFU answer failed.');
    await this.wait(15000, () => this.connected && this.flowing);
    this.active = true;
  }

  quality(): ScreenQualitySource {
    return { key: this.peer, transport: 'cloudflare-sfu', requestedEngine: this.options.encodingEngine,
      requestedCodec: this.options.codec, userCapBps: this.options.maxBitrate,
      encoding: { maxBitrate: this.options.maxBitrate, maxFramerate: this.options.frameRate },
      nativeRtpStats: this.peer.getVideoStats(), rtpLossWindows: this.peer.getRtpLossWindows(),
      actualVideo: this.active ? { codec: this.codec === 'h265' ? 'H265' : this.codec === 'h264' ? 'H264' : 'AV1',
        encoder: 'nvenc', mediaTransport: 'webrtc-rtp' } : undefined };
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.candidateDrain);
    clearTimeout(this.disconnect);
    this.check?.();
    this.peer.close();
    await Promise.all([this.peer.waitForClose(), this.audio?.close().catch(() => undefined)]);
  }

  // GLib posts individual candidate callbacks separately from state changes.
  // Wait for the queue to drain so the offer includes later interfaces too.
  private finishGathering() {
    if (this.answered || this.stopped) return;
    this.gathered = false;
    clearTimeout(this.candidateDrain);
    this.candidateDrain = setTimeout(() => {
      this.gathered = true;
      this.candidateDrain = undefined;
      this.check?.();
    }, 100);
  }

  private stateChanged(state: NativeRtpState) {
    if (state.iceGatheringState === 'complete') this.finishGathering();
    const states = [state.connectionState, state.iceConnectionState];
    this.connected = state.connectionState === 'connected' && ['connected', 'completed'].includes(state.iceConnectionState);
    if (states.includes('failed') || states.includes('closed')) return this.fail('Native SFU connection failed.');
    if (states.includes('disconnected')) {
      this.disconnect ??= setTimeout(() => this.fail('Native SFU disconnected.'), 2000);
    } else {
      clearTimeout(this.disconnect); this.disconnect = undefined;
    }
    this.check?.();
  }

  private fail(message: string) {
    if (this.stopped || this.failure) return;
    this.failure = new Error(message);
    this.check?.();
    if (this.active) this.onLoss(this.failure);
  }

  private wait(ms: number, done: (timeout: boolean) => boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = (timeout = false) => {
        const error = this.failure ?? (this.stopped ? new Error('Native SFU stopped.') : undefined);
        if (!error && !done(timeout) && !timeout) return;
        clearTimeout(timer);
        this.check = undefined;
        if (error) reject(error);
        else if (done(timeout)) resolve();
        else reject(new Error('Native SFU timed out.'));
      };
      const timer = setTimeout(() => check(true), ms);
      this.check = check;
      check();
    });
  }
}
