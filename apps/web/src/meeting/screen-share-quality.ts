import {
  SCREEN_SHARE_QUALITY_BATCH_SIZE,
  SCREEN_SHARE_QUALITY_BODY_LIMIT,
  SCREEN_SHARE_QUALITY_MAX_LINKS,
  type ClientHostInfo,
  type RtpLossWindow,
  type ScreenShareActualVideo,
  type ScreenShareEncoding,
  type ScreenShareFrameCadence,
  type ScreenShareQualityLink,
  type ScreenShareQualityReport,
  type ScreenShareQualitySample,
  type ScreenShareRtcQuality
} from '@meeting/contracts';
import { apiNoContent, ApiRequestError } from '../api/client.js';
import { getNativePacingStats, isNativeCaptureTrack } from './native-capture.js';
import type { NativeRtpVideoStats } from './native-rtp-peer.js';
import { readScreenIceQuality, type ScreenIceSource } from './screen-ice-diagnostics.js';
import type { ScreenCaptureConstraintResult, ScreenSharePublishOptions } from './screen-share.js';
import type { ProjectStats } from './software-media/encoder.js';
import { FrameCadence, isNativePlaybackStream } from './software-media/frame-cadence.js';
import { sameCounter, summarizeWebRtcStats, toMbps, type WebRtcStatsSnapshot } from './webrtc-stats.js';

type Role = ScreenShareQualityReport['role'];
type Batch = Pick<ScreenShareQualityReport, 'sequence' | 'samples'>;
type Capture = NonNullable<ScreenShareQualitySample['capture']>;
type NativeStats = NonNullable<ReturnType<typeof getNativePacingStats>>;
type Transport = ScreenShareQualityLink['transport'];

export { viewerLinkKey } from '@meeting/contracts';

export interface ScreenQualitySource {
  matchedVideoTargetMs?: number;
  actualVideo?: ScreenShareActualVideo;
  rtpVideoEncoder?: import('./native-screen-sdp.js').RtpVideoEncoder;
  viewerLinkKey?: string;
  requestedEngine?: ScreenShareQualityLink['requestedEngine'];
  requestedCodec?: ScreenShareQualityLink['requestedCodec'];
  nativeFallback?: ScreenShareQualityLink['nativeFallback'];
  nativeFailure?: ScreenShareQualityLink['nativeFailure'];
  previousNativeCodec?: ScreenShareQualityLink['previousNativeCodec'];
  rejectedNativeCodecs?: ScreenShareQualityLink['rejectedNativeCodecs'];
  userCapBps?: number;
  key: object;
  transport: Transport;
  report?: RTCStatsReport;
  nativeRtpStats?: NativeRtpVideoStats;
  rtpLossWindows?: readonly RtpLossWindow[];
  ice?: ScreenIceSource;
  turnProvider?: ScreenShareQualityLink['turnProvider'];
  encoding?: ScreenShareEncoding;
  project?: ProjectStats;
}

export function readActualScreenVideo(source: ScreenQualitySource, role: Role,
  snapshot?: WebRtcStatsSnapshot): ScreenShareActualVideo | undefined {
  if (source.actualVideo) return source.actualVideo;
  const sender = role === 'sender';
  const rtc = sender ? snapshot?.sender : snapshot?.receiver;
  const codec = pick(rtc?.codec, 'H264', 'H265', 'AV1', 'VP8', 'VP9');
  const frames = sender ? rtc?.framesSent ?? rtc?.framesEncoded : rtc?.framesDecoded;
  if (codec && (frames ?? 0) > 0) {
    return { codec, encoder: source.rtpVideoEncoder ?? (sender ? 'browser' : undefined), mediaTransport: 'webrtc-rtp' };
  }
  const projectCodec = pick(source.project?.codec.toUpperCase(), 'H264', 'H265', 'AV1', 'VP8');
  if (projectCodec && (source.project?.decodedFrames ?? 0) > 0) {
    return { codec: projectCodec, encoder: source.project?.implementation ? 'nvenc' : 'legacy-project',
      mediaTransport: 'webrtc-datachannel' };
  }
}

// The deployed v1 collector only accepts desktop/browser encoder labels.
// Retain codec, transport and repair counters without mislabelling Android.
function reportedVideo(video?: ScreenShareActualVideo): ScreenShareActualVideo | undefined {
  return video?.encoder === 'android' ? { codec: video.codec, mediaTransport: video.mediaTransport } : video;
}

export function readScreenSenderEncoding(sender?: RTCRtpSender): ScreenShareEncoding | undefined {
  const parameters = sender?.getParameters?.();
  if (!parameters) return undefined;
  const encoding = parameters.encodings?.[0];
  return {
    maxBitrate: finite(encoding?.maxBitrate),
    maxFramerate: finite(encoding?.maxFramerate),
    scaleResolutionDownBy: finite(encoding?.scaleResolutionDownBy),
    degradationPreference: pick(parameters.degradationPreference, 'balanced', 'maintain-framerate', 'maintain-resolution')
  };
}

type SampleInput = Pick<ScreenShareQualitySample, 'at' | 'mode' | 'recovering' | 'moq'> & {
  links: ScreenQualitySource[];
  capture?: { track: MediaStreamTrack; options?: ScreenSharePublishOptions; android: boolean;
    constraint?: ScreenCaptureConstraintResult };
  playback?: HTMLVideoElement | null;
  /** Key of the native window currently displayed instead of the HTML video. */
  nativePlayback?: object;
};

export class ScreenShareQualityRecorder {
  private readonly traceId = crypto.randomUUID().replaceAll('-', '');
  private readonly connections = new WeakMap<object, { link: number; snapshot?: WebRtcStatsSnapshot;
    nativeRtpStats?: NativeRtpVideoStats; lastRtpLossAt?: number }>();
  private lastLink = 0;
  private sequence = 0;
  private samples: ScreenShareQualitySample[] = [];
  private native?: { track: MediaStreamTrack; at: number; stats: NativeStats };
  private playback?: { element: HTMLVideoElement; source: MediaProvider | null; at: number; rendered: number; dropped: number };
  private playbackCadence?: { element: HTMLVideoElement; source: MediaStream; cadence: FrameCadence; callback: number };
  private finished = false;
  private sending = false;
  private unavailable = false;
  private legacyQualitySchema = false;
  private legacyIceEvidence = false;
  private legacyActualVideo = false;
  private legacyRtpPacketization = false;
  private legacyNativeRecovery = false;
  private legacyRtpLoss = false;
  private legacyPlayout = false;
  private retry?: Batch;
  private retryAt = 0;

  static start(slug: string, owner: string, role: Role, client?: ClientHostInfo): ScreenShareQualityRecorder {
    const bytes = new TextEncoder().encode(JSON.stringify([slug, owner]));
    const sourceKey = crypto.subtle.digest('SHA-256', bytes).then(hash =>
      Array.from(new Uint8Array(hash, 0, 16), byte => byte.toString(16).padStart(2, '0')).join(''));
    return new ScreenShareQualityRecorder(slug, role, sourceKey, undefined, client);
  }

  constructor(
    slug: string,
    private readonly role: Role,
    private readonly sourceKey: Promise<string>,
    private readonly upload = (body: ScreenShareQualityReport) => apiNoContent(
      `/meetings/${encodeURIComponent(slug)}/screen-share-quality`, {
        method: 'POST',
        body: JSON.stringify(body),
        ...(body.final ? { keepalive: true } : { signal: AbortSignal.timeout(8_000) })
      }),
    private readonly client?: ClientHostInfo
  ) {}

  sample(input: SampleInput): void {
    if (this.finished || this.unavailable) return;
    const { at, mode, recovering } = input;
    const links = input.links.slice(0, SCREEN_SHARE_QUALITY_MAX_LINKS).map(source => this.readLink(source, at));
    const capture = input.capture && this.readCapture(input.capture, at);
    const cadence = this.readPlaybackCadence(input.playback);
    let playback: ScreenShareQualitySample['playback'];
    if (input.nativePlayback) {
      this.playback = undefined;
      const index = input.links.findIndex(source => source.key === input.nativePlayback);
      const snapshot = this.connections.get(input.nativePlayback)?.snapshot;
      const rendered = snapshot?.counters.inboundFrames?.framesRendered;
      if (links[index] && rendered !== undefined) {
        playback = {
          renderedFps: finite(snapshot?.receiver?.renderedFramesPerSecond),
          droppedFrames: links[index].rtc?.droppedFrames,
          paused: document.hidden || rendered === 0,
          readyState: rendered > 0 ? HTMLMediaElement.HAVE_CURRENT_DATA : HTMLMediaElement.HAVE_NOTHING
        };
      }
    } else if (input.playback) playback = this.readPlayback(input.playback, at, cadence);
    this.samples.push({ at, mode, recovering, hidden: document.hidden, links, capture, playback, moq: input.moq });
    if (this.samples.length > SCREEN_SHARE_QUALITY_BATCH_SIZE) this.samples.shift();
    if ((this.retry || this.samples.length === SCREEN_SHARE_QUALITY_BATCH_SIZE) && !this.sending && at >= this.retryAt) {
      void this.flush(false);
    }
  }

  finish(): Promise<void> | undefined {
    if (this.finished) return;
    this.finished = true;
    this.stopPlaybackCadence();
    return this.flush(true);
  }

  private flush(final: boolean): Promise<void> | undefined {
    const retry = !final || !this.samples.length ? this.retry : undefined;
    if (this.unavailable || (!retry && !this.samples.length)) return;
    const batch = retry ?? { sequence: this.sequence++, samples: this.samples };
    this.retry = undefined;
    if (!retry) this.samples = [];
    if (!final) this.sending = true;
    return this.sourceKey.then(sourceKey => this.uploadReport(fitQualityReport({
      version: 1, sourceKey, traceId: this.traceId, role: this.role, final, ...batch,
      browser: browserVersion(navigator.userAgent),
      client: this.client && /^\d{1,5}(\.\d{1,5}){1,3}$/.test(this.client.appVersion)
        ? `${this.client.platform}/${this.client.appVersion}` : undefined
    }))).catch(error => {
      if (error instanceof ApiRequestError && [400, 401, 403, 404, 410, 413].includes(error.status)) {
        this.unavailable = true;
        this.stopPlaybackCadence();
      } else if (!this.finished) {
        // Retry a failed batch once while keeping a separate, bounded recent tail.
        if (!retry) this.retry = batch;
        this.retryAt = Date.now() + 8_000;
      }
    }).finally(() => {
      if (!final) this.sending = false;
    });
  }

  private async uploadReport(report: ScreenShareQualityReport): Promise<void> {
    if (report.samples.some(sample => sample.links.some(link => link.rtc?.playout))) {
      if (!this.legacyPlayout && !this.legacyQualitySchema) {
        try { return await this.upload(report); }
        catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 400) throw error;
        }
      }
      await this.uploadReport({
        ...report, samples: report.samples.map(sample => ({
          ...sample, links: sample.links.map(link => link.rtc?.playout
            ? { ...link, rtc: { ...link.rtc, playout: undefined } } : link)
        }))
      });
      this.legacyPlayout = true;
      return;
    }
    if (report.samples.some(sample => sample.links.some(link => link.rtpLossWindows !== undefined))) {
      if (!this.legacyRtpLoss && !this.legacyQualitySchema) {
        try { return await this.upload(report); }
        catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 400) throw error;
        }
      }
      await this.uploadReport({
        ...report, samples: report.samples.map(sample => ({
          ...sample, links: sample.links.map(link => ({ ...link, rtpLossWindows: undefined }))
        }))
      });
      this.legacyRtpLoss = true;
      return;
    }
    if (report.samples.some(sample => sample.links.some(link =>
      link.rtc?.rtpRateRecovery !== undefined || link.rtc?.encoderOutputMbps !== undefined))) {
      if (!this.legacyNativeRecovery && !this.legacyQualitySchema) {
        try { return await this.upload(report); }
        catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 400) throw error;
        }
      }
      await this.uploadReport({
        ...report, samples: report.samples.map(sample => ({
          ...sample, links: sample.links.map(link => link.rtc ? ({
            ...link, rtc: { ...link.rtc, rtpRateRecovery: undefined, encoderOutputMbps: undefined }
          }) : link)
        }))
      });
      this.legacyNativeRecovery = true;
      return;
    }
    if (report.samples.some(sample => sample.links.some(link => link.rtc?.rtpPacketization !== undefined))) {
      if (!this.legacyRtpPacketization && !this.legacyQualitySchema) {
        try { return await this.upload(report); }
        catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 400) throw error;
        }
      }
      await this.uploadReport({
        ...report, samples: report.samples.map(sample => ({
          ...sample, links: sample.links.map(link => link.rtc?.rtpPacketization === undefined ? link : ({
            ...link, rtc: { ...link.rtc, rtpPacketization: undefined }
          }))
        }))
      });
      this.legacyRtpPacketization = true;
      return;
    }
    if (report.samples.some(sample => sample.links.some(link => link.actualVideo !== undefined))) {
      if (!this.legacyActualVideo && !this.legacyQualitySchema) {
        try { return await this.upload(report); }
        catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 400) throw error;
        }
      }
      await this.uploadReport({
        ...report, samples: report.samples.map(sample => ({
          ...sample, links: sample.links.map(link => ({ ...link, actualVideo: undefined }))
        }))
      });
      this.legacyActualVideo = true;
      return;
    }
    if (report.samples.some(sample => sample.links.some(link => link.ice?.evidence !== undefined))) {
      if (!this.legacyIceEvidence && !this.legacyQualitySchema) {
        try { return await this.upload(report); }
        catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 400) throw error;
        }
      }
      await this.uploadReport({
        ...report, samples: report.samples.map(sample => ({
          ...sample, links: sample.links.map(link => link.ice?.evidence === undefined ? link : ({
            ...link, ice: { ...link.ice, evidence: undefined }
          }))
        }))
      });
      this.legacyIceEvidence = true;
      return;
    }
    if (!report.samples.some(sample => sample.playback?.cadence
      || sample.links.some(link => link.project || link.viewerLinkKey || link.nativeFallback
        || link.nativeFailure || link.requestedEngine || link.requestedCodec))) {
      return this.upload(report);
    }
    if (!this.legacyQualitySchema) {
      try { return await this.upload(report); }
      catch (error) {
        if (!(error instanceof ApiRequestError) || error.status !== 400) throw error;
      }
    }
    // Older servers strictly validate field names. Keep their supported counters through a staggered deployment.
    await this.upload({ ...report, samples: report.samples.map(sample => ({
      ...sample,
      playback: sample.playback && {
        renderedFps: sample.playback.renderedFps, droppedFrames: sample.playback.droppedFrames,
        paused: sample.playback.paused, readyState: sample.playback.readyState
      },
      links: sample.links.map(link => {
        const { link: id, transport, turnProvider, ice, rtc, encoding, project: p } = link;
        const project = p && p.encodeMs !== undefined && (p.codec === 'h264' || p.codec === 'vp8') ? {
          codec: p.codec, width: p.width, height: p.height, captureFps: p.captureFps, encodedFps: p.encodedFps,
          decodedFps: p.decodedFps, renderedFps: p.renderedFps, encodeMs: p.encodeMs, sentBps: p.sentBps,
          queueDrops: p.queueDrops, expiredDrops: p.expiredDrops, droppedFrames: p.droppedFrames
        } : undefined;
        return { link: id, transport, turnProvider, ice, rtc, encoding, project };
      })
    })) });
    this.legacyQualitySchema = true;
  }

  private readLink(source: ScreenQualitySource, at: number): ScreenShareQualityLink {
    const entry = this.connections.get(source.key) ?? { link: ++this.lastLink };
    const previous = entry.snapshot;
    const snapshot = source.report ? summarizeWebRtcStats([source.report], previous, at) : undefined;
    entry.snapshot = snapshot;
    const previousNativeRtp = entry.nativeRtpStats;
    entry.nativeRtpStats = source.nativeRtpStats;
    this.connections.set(source.key, entry);
    const { transport, turnProvider, encoding, project } = source;
    const sending = this.role === 'sender';
    const loss = sending ? source.rtpLossWindows?.filter(window => window.startedAt > (entry.lastRtpLossAt ?? -1)) : undefined;
    if (loss?.length) entry.lastRtpLossAt = loss[loss.length - 1].startedAt;
    return { link: entry.link, transport, turnProvider, encoding, viewerLinkKey: source.viewerLinkKey,
      rtpLossWindows: loss?.length ? loss : undefined,
      actualVideo: reportedVideo(readActualScreenVideo(source, this.role, snapshot)),
      nativeFallback: source.nativeFallback, nativeFailure: source.nativeFailure,
      previousNativeCodec: source.previousNativeCodec, rejectedNativeCodecs: source.rejectedNativeCodecs,
      requestedEngine: source.requestedEngine, requestedCodec: source.requestedCodec,
      ice: source.ice && readScreenIceQuality(source.ice, source.report, transport),
      rtc: sending && source.nativeRtpStats
        ? readNativeRtpQuality(source.nativeRtpStats, previousNativeRtp)
        : readRtcQuality(this.role, snapshot, previous, source.matchedVideoTargetMs),
      project: project && {
        codec: project.codec, width: project.width, height: project.height, implementation: project.implementation,
        nativeCadence: project.implementation ? project.nativeCadence : undefined,
        keyframeRepair: project.implementation ? project.keyframeRepair : undefined,
        nativeEncoderReconnects: sending ? project.nativeEncoderReconnects : undefined,
        encodedFrames: finite(project.encodedFrames), encodedBytes: finite(project.encodedBytes), encodedBps: finite(project.encodedBps),
        channelFrames: sending ? finite(project.sentFrames) : undefined, channelFps: sending ? finite(project.sentFps) : undefined,
        keyframeRequests: finite(project.keyframeRequests), mediaBufferedBytes: sending ? finite(project.mediaBufferedBytes) : undefined,
        firstDecodeAfterChannelMs: sending ? undefined : finite(project.firstDecodeAfterChannelMs),
        channelBytes: sending ? finite(project.sentBytes) : undefined, receivedBytes: sending ? undefined : finite(project.receivedBytes),
        decodedFrames: sending ? undefined : finite(project.decodedFrames), renderedFrames: sending ? undefined : finite(project.renderedFrames),
        viewerDecodedFps: sending ? finite(project.viewerDecodedFps) : undefined, viewerReceivedBps: sending ? finite(project.viewerReceivedBps) : undefined,
        effectiveVideoBps: sending ? finite(project.nativeEffectiveVideoBps) : undefined,
        videoTargetBps: sending ? finite(project.videoBps) : undefined, wireBudgetBps: sending ? finite(project.wireBps) : undefined,
        userCapBps: finite(source.userCapBps),
        rateRecoveryRemainingMs: sending && project.nativeRateRecoveryUntil !== undefined
          ? Math.max(0, Math.min(3000, Math.ceil(project.nativeRateRecoveryUntil - performance.now()))) : undefined,
        captureFps: project.implementation !== undefined ? undefined : finite(project.rawFps), encodedFps: finite(project.encodedFps),
        decodedFps: sending ? undefined : finite(project.decodedFps), renderedFps: sending ? undefined : finite(project.renderedFps),
        sentBps: finite(project.sentBps), encodeMs: project.implementation ? undefined : finite(project.encodeMs), queueDrops: project.queueDrops,
        expiredDrops: project.expiredDrops, droppedFrames: project.droppedFrames
      }
    };
  }

  private readCapture({ track, options, android, constraint }: NonNullable<SampleInput['capture']>, at: number): Capture {
    const settings = track.getSettings?.();
    const stats = getNativePacingStats(track);
    const previous = this.native?.track === track ? this.native : undefined;
    this.native = stats ? { track, at, stats } : undefined;
    const duration = previous && at - previous.at;
    return {
      source: android ? 'android-native' : isNativeCaptureTrack(track) ? 'windows-native' : 'browser',
      displaySurface: pick(settings?.displaySurface, 'monitor', 'window', 'browser'),
      contentHint: pick(track.contentHint, 'motion', 'detail', 'text'),
      constraint,
      requestedFps: finite(options?.frameRate), requestedBitrate: finite(options?.maxBitrate),
      configuredFps: finite(settings?.frameRate), width: finite(settings?.width), height: finite(settings?.height),
      muted: track.muted === true,
      native: stats && {
        receivedFps: rate(stats.receivedFrames, previous?.stats.receivedFrames, duration),
        submittedFps: rate(stats.submittedFrames, previous?.stats.submittedFrames, duration),
        refreshFps: rate(stats.refreshFrames, previous?.stats.refreshFrames, duration),
        droppedFrames: delta(stats.droppedFrames, previous?.stats.droppedFrames),
        queuedFrames: stats.queuedFrames, inFlightFrames: stats.inFlightFrames,
        mode: stats.mode, scheduler: stats.scheduler,
        pipeline: readNativePipeline(stats.pipeline, previous?.stats.pipeline)
      }
    };
  }

  private readPlaybackCadence(element: SampleInput['playback']): ScreenShareFrameCadence | undefined {
    const source = element?.srcObject;
    const active = this.playbackCadence;
    if (active && active.element === element && active.source === source) return active.cadence.snapshot();

    this.stopPlaybackCadence();
    if (!element || !isNativePlaybackStream(source) || typeof element.requestVideoFrameCallback !== 'function'
      || typeof element.cancelVideoFrameCallback !== 'function') return undefined;

    const watch = { element, source, cadence: new FrameCadence(), callback: 0 };
    let previousPresentedFrames: number | undefined;
    const observe: VideoFrameRequestCallback = (_now, { presentationTime, presentedFrames }) => {
      if (this.playbackCadence !== watch) return;
      if (element.srcObject !== source) {
        this.stopPlaybackCadence();
        return;
      }
      // The compositor may present several frames before the browser runs another callback.
      const consecutive = previousPresentedFrames !== undefined && presentedFrames === previousPresentedFrames + 1;
      watch.cadence.note(performance.now(), presentationTime, consecutive);
      previousPresentedFrames = presentedFrames;
      watch.callback = element.requestVideoFrameCallback(observe);
    };
    this.playbackCadence = watch;
    watch.callback = element.requestVideoFrameCallback(observe);
    return undefined;
  }

  private stopPlaybackCadence(): void {
    const watch = this.playbackCadence;
    if (!watch) return;
    this.playbackCadence = undefined;
    watch.element.cancelVideoFrameCallback(watch.callback);
  }

  private readPlayback(element: HTMLVideoElement, at: number, cadence?: ScreenShareFrameCadence): ScreenShareQualitySample['playback'] {
    const quality = element.getVideoPlaybackQuality?.();
    const previous = this.playback?.element === element && this.playback.source === element.srcObject
      ? this.playback : undefined;
    const dropped = quality?.droppedVideoFrames;
    const rendered = quality && Math.max(0, quality.totalVideoFrames - quality.droppedVideoFrames);
    this.playback = quality && rendered !== undefined && dropped !== undefined
      ? { element, source: element.srcObject, at, rendered, dropped } : undefined;
    return {
      renderedFps: rate(rendered, previous?.rendered, previous && at - previous.at),
      droppedFrames: delta(dropped, previous?.dropped),
      paused: element.paused, readyState: element.readyState, cadence
    };
  }
}

function fitQualityReport(report: ScreenShareQualityReport): ScreenShareQualityReport {
  const encoder = new TextEncoder();
  // Keep the latest samples if the optional diagnostics push the batch over the API body limit.
  while (report.samples.length > 1 && encoder.encode(JSON.stringify(report)).byteLength > SCREEN_SHARE_QUALITY_BODY_LIMIT) {
    report = { ...report, samples: report.samples.slice(1) };
  }
  return report;
}

function readNativePipeline(current: NativeStats['pipeline'], previous: NativeStats['pipeline']) {
  if (!current || !previous || current.at <= previous.at) return undefined;
  const intervalMs = current.at - previous.at;
  const { counters: now } = current;
  const { counters: before } = previous;
  return {
    intervalMs: Math.round(intervalMs),
    dxgiFps: rate(now.dxgiFrames, before.dxgiFrames, intervalMs),
    filteredFps: rate(now.filteredFrames, before.filteredFrames, intervalMs),
    helperFps: rate(now.capturedFrames, before.capturedFrames, intervalMs),
    contentChangedFps: rate(now.contentChangedFrames, before.contentChangedFrames, intervalMs),
    loopbackSentFps: rate(now.sentFrames, before.sentFrames, intervalMs),
    loopbackDroppedFrames: delta(now.droppedFrames, before.droppedFrames)
  };
}

export function readNativeRtpQuality(current: NativeRtpVideoStats, previous?: NativeRtpVideoStats): ScreenShareRtcQuality {
  // The sidecar publishes about once per second. A short delivery burst can
  // carry buffered samples and cannot establish a trustworthy frame interval.
  const elapsed = previous && current.at - previous.at;
  const interval = elapsed !== undefined && elapsed >= 500 ? elapsed : undefined;
  const outputBytesPerSecond = rate(current.encodedBytes, previous?.encodedBytes, interval);
  const outputMbps = outputBytesPerSecond === undefined ? undefined : toMbps(outputBytesPerSecond * 8);
  return {
    encoderTargetMbps: toMbps(current.encoderBitrateBps),
    encoderOutputMbps: outputMbps !== undefined && outputMbps <= 100 ? outputMbps : undefined,
    availableOutgoingMbps: toMbps(current.congestionEstimateBps),
    rtpPacketization: previous?.at === current.at ? undefined : current.rtpPacketization,
    rtpRateRecovery: current.rtpRateRecovery,
    sourceFps: rate(current.capturedFrames, previous?.capturedFrames, interval),
    encodedFps: rate(current.encodedFrames, previous?.encodedFrames, interval)
  };
}

function readRtcQuality(role: Role, snapshot?: WebRtcStatsSnapshot, previous?: WebRtcStatsSnapshot,
  matchedVideoTargetMs?: number): ScreenShareRtcQuality | undefined {
  const sender = role === 'sender';
  const current = (sender ? snapshot?.sender : snapshot?.receiver) ?? snapshot?.connection;
  if (!current) return undefined;
  const before = sameCounter(sender ? snapshot?.counters.outboundFrames : snapshot?.counters.inboundFrames,
    sender ? previous?.counters.outboundFrames : previous?.counters.inboundFrames)
    ? (sender ? previous?.sender : previous?.receiver) : undefined;
  return {
    codec: pick(current.codec, 'H264', 'H265', 'AV1', 'VP8', 'VP9'),
    codecProfile: current.codecProfile && /^[\da-f]{6}$/i.test(current.codecProfile) ? current.codecProfile : undefined,
    powerEfficient: sender ? current.powerEfficientEncoder : current.powerEfficientDecoder,
    width: finite(current.width), height: finite(current.height),
    sourceFps: finite(current.sourceFramesPerSecond), reportedFps: finite(current.framesPerSecond),
    encodedFps: finite(current.encodedFramesPerSecond), sentFps: finite(current.sentFramesPerSecond),
    receivedFps: finite(current.receivedFramesPerSecond), decodedFps: finite(current.decodedFramesPerSecond),
    averageQp: finite(current.averageIntervalQp), encodeMs: finite(current.averageIntervalEncodeTimeMs),
    decodeMs: finite(current.averageDecodeTimeMs), assemblyMs: finite(current.averageAssemblyTimeMs),
    bitrateMbps: finite(current.bitrateMbps), encoderTargetMbps: finite(current.encoderTargetBitrateMbps),
    availableOutgoingMbps: finite(current.availableOutgoingBitrateMbps),
    limitation: pick(current.qualityLimitationReason, 'none', 'cpu', 'bandwidth', 'other'),
    packetsLost: delta(current.packetsLost, before?.packetsLost), packetsReceived: delta(current.packetsReceived, before?.packetsReceived),
    retransmittedBytes: delta(current.retransmittedBytes, before?.retransmittedBytes),
    nackCount: delta(current.nackCount, before?.nackCount), pliCount: delta(current.pliCount, before?.pliCount),
    droppedFrames: delta(current.framesDropped, before?.framesDropped),
    freezes: delta(current.freezeCount, before?.freezeCount), freezeMs: delta(current.totalFreezesMs, before?.totalFreezesMs),
    rttMs: finite(current.roundTripTimeMs), jitterMs: finite(current.jitterMs),
    jitterBufferMs: finite(current.averageIntervalJitterBufferDelayMs),
    playout: matchedVideoTargetMs === undefined ? current.playout : { ...current.playout, matchedVideoTargetMs },
    candidateType: pick(current.selectedCandidateType, 'host', 'srflx', 'prflx', 'relay'),
    relayProtocol: pick(current.relayProtocol, 'udp', 'tcp', 'tls')
  };
}

function browserVersion(userAgent: string): string | undefined {
  const family = /(?:Edg|EdgA|EdgiOS)\/(\d{1,4})\./.exec(userAgent);
  if (family) return `edge/${family[1]}`;
  const chromium = /(?:Chrome|CriOS)\/(\d{1,4})\./.exec(userAgent);
  if (chromium) return `chrome/${chromium[1]}`;
  const firefox = /(?:Firefox|FxiOS)\/(\d{1,4})\./.exec(userAgent);
  if (firefox) return `firefox/${firefox[1]}`;
  const safari = /Version\/(\d{1,4})\..*Safari\//.exec(userAgent);
  return safari ? `safari/${safari[1]}` : undefined;
}

function pick<T extends string>(value: string | undefined, ...allowed: T[]): T | undefined {
  return allowed.find(item => item === value);
}

function finite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

function delta(value: number | undefined, before: number | undefined): number | undefined {
  return value === undefined || before === undefined ? undefined : finite(value - before);
}

function rate(value: number | undefined, before: number | undefined, milliseconds: number | undefined): number | undefined {
  const count = delta(value, before);
  return count === undefined || !milliseconds || milliseconds < 0
    ? undefined : finite(Math.round(count * 10_000 / milliseconds) / 10);
}
