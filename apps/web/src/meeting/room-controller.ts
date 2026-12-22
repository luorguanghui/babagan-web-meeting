import type { JoinMeetingResponse, ScreenShareCodec } from '@meeting/contracts';
import {
  AudioPresets,
  Room,
  RoomEvent,
  Track,
  VideoPreset,
  supportsAudioOutputSelection,
  type AudioCaptureOptions,
  type LocalAudioTrack,
  type RoomConnectOptions,
  type RoomOptions,
  type TrackPublishOptions
} from 'livekit-client';

import { getClientSnapshot } from '../client/client-host.js';
import { watchAndroidMicrophone } from '../client/android-microphone.js';
import { enhanceMicrophone } from './voice-processor.js';
import { screenSharePlayoutMs, setSubscriptionDelay } from './screen-playout.js';
import { watchVoicePlayout, type VoiceReceiver } from './voice-playout.js';
import { AudioPlayback } from './audio-playback.js';

export type MeetingConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface MeetingParticipant {
  identity: string;
  name: string;
  isLocal: boolean;
  /** Local playback multiplier for this participant's microphone. */
  voiceVolume?: number;
  microphoneEnabled: boolean;
  isSharing: boolean;
  canShareScreen?: boolean;
}

export interface RemoteScreenShare {
  track: LiveKitTrackAdapter;
  audioTrack?: LiveKitTrackAdapter;
  sharerIdentity: string;
  sharerName: string;
}

export interface MeetingRoomState {
  connection: MeetingConnectionState;
  participants: MeetingParticipant[];
  microphoneEnabled: boolean;
  audioPlaybackBlocked: boolean;
  voiceBoostLimited?: boolean;
  microphoneProcessingLimited?: boolean;
  screenShareAuthorized: boolean;
  remoteScreenShare?: RemoteScreenShare;
}

export interface MeetingRoomController {
  connect(join: JoinMeetingResponse, signal?: AbortSignal): Promise<void>;
  setMicrophoneEnabled(enabled: boolean, deviceId?: string): Promise<void>;
  switchAudioOutput(deviceId: string): Promise<'changed' | 'unsupported'>;
  setCallAudioVolume(volume: number): void;
  setParticipantAudioVolume(identity: string, volume: number): void;
  publishScreenShare(stream: MediaStream, options: {
    maxBitrate: number;
    frameRate: number;
    degradationPreference: RTCDegradationPreference;
    codec: ScreenShareCodec;
  }): Promise<void>;
  releaseScreenShare(stream: MediaStream): Promise<void>;
  setRemoteScreenShareSubscribed(subscribed: boolean): Promise<void>;
  getScreenShareStatsReports?(): Promise<RTCStatsReport[]>;
  disconnect(): Promise<void>;
  subscribe(listener: (state: MeetingRoomState) => void): () => void;
  resumeAudioPlayback(): Promise<void>;
}

export interface LiveKitParticipantAdapter {
  identity: string;
  name?: string;
  isMicrophoneEnabled: boolean;
  isScreenShareEnabled: boolean;
  permissions?: { canPublishSources?: number[] };
  setMicrophoneEnabled?(enabled: boolean, options?: AudioCaptureOptions, publishOptions?: TrackPublishOptions): Promise<unknown>;
  publishTrack?(track: MediaStreamTrack, options?: TrackPublishOptions): Promise<unknown>;
  unpublishTrack?(track: MediaStreamTrack, stopOnUnpublish?: boolean): Promise<unknown>;
  trackPublications?: Map<string, LiveKitTrackPublicationAdapter>;
}

export interface LiveKitTrackAdapter {
  kind: string;
  mediaStreamTrack?: MediaStreamTrack;
  receiver?: VoiceReceiver;
  attach(element?: HTMLMediaElement): HTMLMediaElement;
  detach(element?: HTMLMediaElement): HTMLMediaElement | HTMLMediaElement[];
  setPlayoutDelay?(delayInSeconds: number): void;
  getRTCStatsReport?(): Promise<RTCStatsReport | undefined>;
}

interface LiveKitLocalPublicationAdapter {
  track?: { getRTCStatsReport?(): Promise<RTCStatsReport | undefined> };
}

export interface LiveKitTrackPublicationAdapter {
  source?: string;
  trackName?: string;
  setSubscribed?(subscribed: boolean): void;
}

export interface LiveKitRoomAdapter {
  connect(url: string, token: string, options?: RoomConnectOptions): Promise<void>;
  disconnect(): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  remoteParticipants: Map<string, LiveKitParticipantAdapter>;
  localParticipant: LiveKitParticipantAdapter;
  switchActiveDevice(kind: MediaDeviceKind, deviceId: string): Promise<boolean>;
}

export type LiveKitRoomFactory = (options: RoomOptions) => LiveKitRoomAdapter;

const voiceConstraints: AudioCaptureOptions = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: false,
  channelCount: 1,
  sampleRate: 48_000
};

const voicePublish: TrackPublishOptions = {
  audioPreset: { maxBitrate: 32_000, priority: 'high' },
  red: true, dtx: true, forceStereo: false
};

// A quiet Android utterance must not be broken up by DTX on top of platform
// noise suppression. Keep redundant Opus, mono and high transport priority.
// A per-publication playout hint only. Never infer the sender from the local
// platform, another participant in the room, or an earlier subscription.
const androidMicrophoneName = 'babagan.android.microphone.v1';
const androidVoicePublish: TrackPublishOptions = { ...voicePublish, dtx: false, name: androidMicrophoneName };

function isMobileMicrophone(): boolean {
  const platform = getClientSnapshot().host?.platform;
  if (platform) return platform === 'android';
  return /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent);
}

const screenShareFallback = new VideoPreset(1280, 720, 3_500_000, 30, 'medium');
const e2eFakeLiveKitPublication = import.meta.env.VITE_E2E_FAKE_LIVEKIT === 'true';
/**
 * Safety net for participant-state display: LiveKit state events can be
 * missed (tracks arriving before subscription, reconnect windows, dynacast
 * pauses), so the local snapshot refreshes on this interval to converge the
 * mic/share indicators.
 */
const PARTICIPANT_REFRESH_INTERVAL_MS = 5_000;

function isScreenSharePublication(publication?: LiveKitTrackPublicationAdapter): boolean {
  return publication?.source === Track.Source.ScreenShare
    || publication?.source === Track.Source.ScreenShareAudio;
}

class RoomController implements MeetingRoomController {
  private room?: LiveKitRoomAdapter;
  private state: MeetingRoomState = {
    connection: 'disconnected',
    participants: [],
    microphoneEnabled: false,
    audioPlaybackBlocked: false,
    screenShareAuthorized: false
  };
  private readonly listeners = new Set<(state: MeetingRoomState) => void>();
  private readonly roomListeners = new Map<string, (...args: unknown[]) => void>();
  private roomGeneration = 0;
  private selectedMicrophoneId?: string;
  private releaseMicrophoneWatch?: () => void;
  private microphoneRevision = 0;
  private microphoneRequested = false;
  private publishedScreenTracks: MediaStreamTrack[] = [];
  private localScreenStatsSources: Array<{ getRTCStatsReport?(): Promise<RTCStatsReport | undefined> }> = [];
  private readonly screenDelays = new Map<LiveKitTrackAdapter, () => void>();
  private readonly voices = new Map<LiveKitTrackAdapter, { identity?: string; stop: () => void }>();
  private readonly remoteScreenAudioTracks = new Map<string, LiveKitTrackAdapter>();
  private remoteScreenShareSubscribed = false;
  private participantRefreshTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly createRoom: LiveKitRoomFactory,
    private readonly audioPlayback: AudioPlayback,
    private readonly supportsAudioOutput: () => boolean
  ) {
    this.audioPlayback.subscribe((blocked, voiceBoostLimited) => {
      this.state = { ...this.state, audioPlaybackBlocked: blocked, voiceBoostLimited };
      this.emit();
    });
  }

  async connect(join: JoinMeetingResponse, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.room) await this.disconnect();
    signal?.throwIfAborted();
    const generation = ++this.roomGeneration;
    const room = this.createRoom({
      adaptiveStream: { pixelDensity: 'screen' },
      dynacast: true,
      audioCaptureDefaults: voiceConstraints
    });
    this.room = room;
    this.bindRoomEvents(room);
    this.update({ connection: 'connecting' });
    const cancel = () => {
      if (!this.ownsRoom(room, generation)) return;
      this.releaseRoom(room);
      void room.disconnect().catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const options: RoomConnectOptions = { autoSubscribe: false };
      const {host, info} = getClientSnapshot();
      if (host?.platform === 'windows' && info?.physicalRtc === 1 && new URL(join.livekitUrl).origin === 'wss://rtc.babagan.cloud') {
        // The meeting lease is acquired by the page in the same effect cycle.
        await Promise.resolve();
        if (!this.ownsRoom(room, generation)) return;
        const route = await host.request<{port: number; username: string; credential: string}>('meeting.rtc', undefined,
          {signal, timeoutMs: 15_000});
        if (!this.ownsRoom(room, generation)) return;
        if (!route || !Number.isInteger(route.port) || route.port < 1024 || route.port > 65535
          || route.username !== 'meeting' || !/^[\w-]{43}$/.test(route.credential)) throw new Error('Invalid physical RTC route');
        options.rtcConfig = { iceTransportPolicy: 'relay', iceServers: [{
          urls: `turn:127.0.0.1:${route.port}?transport=tcp`, username: route.username, credential: route.credential
        }] };
      }
      await room.connect(join.livekitUrl, join.token, options);
      if (!this.ownsRoom(room, generation)) return;
      this.reconcileRemoteSubscriptions(room);
      this.refreshParticipants();
      this.startParticipantRefresh();
      this.update({ connection: 'connected' });
    } catch (reason) {
      if (!this.ownsRoom(room, generation)) return;
      this.releaseRoom(room);
      await room.disconnect().catch(() => undefined);
      throw reason;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  async setMicrophoneEnabled(enabled: boolean, deviceId?: string): Promise<void> {
    if (!this.room?.localParticipant.setMicrophoneEnabled) throw new Error('The meeting room is not connected.');
    if (deviceId) this.selectedMicrophoneId = deviceId;
    const room = this.room;
    const host = getClientSnapshot().host;
    const android = host?.platform === 'android';
    const revision = ++this.microphoneRevision;
    this.microphoneRequested = enabled;
    const publication = await this.room.localParticipant.setMicrophoneEnabled(enabled, {
      ...voiceConstraints,
      ...(this.selectedMicrophoneId ? { deviceId: { exact: this.selectedMicrophoneId } } : {})
    }, android ? androidVoicePublish : voicePublish) as {track?: LocalAudioTrack} | undefined;
    if (room !== this.room) return;
    if (revision !== this.microphoneRevision) {
      // An old device switch or permission prompt can complete after mute.
      if (enabled && !this.microphoneRequested && room.localParticipant.isMicrophoneEnabled) {
        await this.setMicrophoneEnabled(false);
      }
      return;
    }
    if (android) {
      this.releaseMicrophoneWatch?.();
      this.releaseMicrophoneWatch = undefined;
      if (this.state.microphoneProcessingLimited) this.update({ microphoneProcessingLimited: false });
      if (enabled && publication?.track) {
        this.releaseMicrophoneWatch = watchAndroidMicrophone(host, publication.track, limited => {
          if (limited !== !!this.state.microphoneProcessingLimited) this.update({ microphoneProcessingLimited: limited });
        });
      }
    }
    // Mobile Web Audio can stall while the capture track keeps running. Keep
    // WebRTC's echo-cancelled, noise-suppressed track on the sender there.
    if (enabled && publication?.track && !isMobileMicrophone()) {
      void enhanceMicrophone(publication.track, () => room === this.room);
    }
    this.refreshParticipants();
  }

  async switchAudioOutput(deviceId: string): Promise<'changed' | 'unsupported'> {
    if (!this.room) throw new Error('The meeting room is not connected.');
    if (!this.supportsAudioOutput()) return 'unsupported';
    await this.room.switchActiveDevice('audiooutput', deviceId);
    return 'changed';
  }

  setCallAudioVolume(volume: number): void {
    this.audioPlayback.setVolume(volume);
  }

  setParticipantAudioVolume(identity: string, volume: number): void {
    if (!this.room || identity === this.room.localParticipant.identity) return;
    this.audioPlayback.setParticipantVolume(identity, volume);
    this.refreshParticipants();
  }

  async publishScreenShare(
    stream: MediaStream,
    options: {
      maxBitrate: number;
      frameRate: number;
      degradationPreference: RTCDegradationPreference;
      codec: ScreenShareCodec;
    }
  ): Promise<void> {
    // The local Playwright harness has no LiveKit process. Its dedicated build
    // flag preserves the publish-before-P2P call while replacing only the SDK
    // publication side effect; production builds compile this branch false.
    if (e2eFakeLiveKitPublication) {
      this.publishedScreenTracks = stream.getTracks();
      return;
    }
    const participant = this.room?.localParticipant;
    if (!participant?.publishTrack || !participant.unpublishTrack) {
      throw new Error('The meeting room is not connected for screen sharing.');
    }
    const [videoTrack] = stream.getVideoTracks();
    if (!videoTrack) throw new Error('Screen sharing requires a video track.');
    const tracks: Array<{ track: MediaStreamTrack; options: TrackPublishOptions }> = [{
      track: videoTrack,
      options: {
        source: Track.Source.ScreenShare,
        stream: 'screen-share',
        simulcast: true,
        backupCodec: false,
        screenShareEncoding: { maxBitrate: options.maxBitrate, maxFramerate: options.frameRate },
        screenShareSimulcastLayers: [screenShareFallback],
        degradationPreference: options.degradationPreference,
        ...(options.codec === 'auto' ? {} : { videoCodec: options.codec })
      }
    }, ...stream.getAudioTracks().map((track) => {
      track.contentHint = 'music';
      return {
        track,
        options: {
          source: Track.Source.ScreenShareAudio,
          stream: 'screen-share',
          audioPreset: AudioPresets.musicStereo,
          dtx: false
        }
      };
    })];
    const published: MediaStreamTrack[] = [];
    try {
      for (const value of tracks) {
        const publication = await participant.publishTrack(value.track, value.options) as LiveKitLocalPublicationAdapter | undefined;
        published.push(value.track);
        if (publication?.track) this.localScreenStatsSources.push(publication.track);
      }
      this.publishedScreenTracks = published;
    } catch (error) {
      await Promise.allSettled(published.map((track) => participant.unpublishTrack!(track, false)));
      this.localScreenStatsSources = [];
      throw error;
    }
  }

  async releaseScreenShare(stream: MediaStream): Promise<void> {
    if (e2eFakeLiveKitPublication) {
      const owned = new Set(stream.getTracks());
      this.publishedScreenTracks = this.publishedScreenTracks.filter((track) => !owned.has(track));
      return;
    }
    const participant = this.room?.localParticipant;
    if (!participant?.unpublishTrack) return;
    const owned = new Set(stream.getTracks());
    const tracks = this.publishedScreenTracks.filter((track) => owned.has(track));
    this.publishedScreenTracks = this.publishedScreenTracks.filter((track) => !owned.has(track));
    await Promise.allSettled(tracks.map((track) => participant.unpublishTrack!(track, true)));
    this.localScreenStatsSources = [];
    this.refreshParticipants();
  }

  async setRemoteScreenShareSubscribed(subscribed: boolean): Promise<void> {
    this.remoteScreenShareSubscribed = subscribed;
    if (!subscribed) {
      this.resetScreenDelays();
      this.remoteScreenAudioTracks.clear();
      if (this.state.remoteScreenShare) this.update({ remoteScreenShare: undefined });
    }
    const room = this.room;
    if (!room) return;
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications?.values() ?? []) {
        if (isScreenSharePublication(publication)) {
          publication.setSubscribed?.(subscribed);
        }
      }
    }
  }

  async getScreenShareStatsReports(): Promise<RTCStatsReport[]> {
    const sources = [
      ...this.localScreenStatsSources,
      ...(this.state.remoteScreenShare
        ? [this.state.remoteScreenShare.track, this.state.remoteScreenShare.audioTrack].filter(Boolean)
        : [])
    ];
    const reports = await Promise.all(sources.map((source) => source?.getRTCStatsReport?.()));
    return reports.filter((report): report is RTCStatsReport => Boolean(report));
  }

  async disconnect(): Promise<void> {
    const room = this.room;
    if (!room) return;
    this.releaseRoom(room);
    await room.disconnect();
  }

  subscribe(listener: (state: MeetingRoomState) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  async resumeAudioPlayback(): Promise<void> {
    await this.audioPlayback.resume();
  }

  private bindRoomEvents(room: LiveKitRoomAdapter): void {
    const refresh = () => this.refreshParticipants();
    this.listen(room, RoomEvent.ParticipantConnected, refresh);
    this.listen(room, RoomEvent.ParticipantDisconnected, refresh);
    this.listen(room, RoomEvent.ParticipantNameChanged, refresh);
    // Mic/share state arrives through several events: a track can be
    // published (muted or not) before it is subscribed, and dynacast can
    // pause/resume subscriptions without a mute transition, so every track
    // lifecycle signal refreshes the snapshot instead of only mute events.
    this.listen(room, RoomEvent.TrackPublished, (publicationValue) => {
      this.applyRemoteSubscription(publicationValue as LiveKitTrackPublicationAdapter);
      refresh();
    });
    this.listen(room, RoomEvent.TrackUnpublished, refresh);
    this.listen(room, RoomEvent.TrackMuted, refresh);
    this.listen(room, RoomEvent.TrackUnmuted, refresh);
    this.listen(room, RoomEvent.TrackSubscriptionStatusChanged, refresh);
    this.listen(room, RoomEvent.TrackSubscriptionPermissionChanged, refresh);
    this.listen(room, RoomEvent.LocalTrackPublished, refresh);
    this.listen(room, RoomEvent.LocalTrackUnpublished, refresh);
    this.listen(room, RoomEvent.ParticipantPermissionsChanged, refresh);
    this.listen(room, RoomEvent.Reconnecting, () => this.update({ connection: 'reconnecting' }));
    this.listen(room, RoomEvent.SignalReconnecting, () => this.update({ connection: 'reconnecting' }));
    this.listen(room, RoomEvent.Reconnected, () => {
      this.reconcileRemoteSubscriptions(room);
      this.refreshParticipants();
      this.update({ connection: 'connected' });
    });
    this.listen(room, RoomEvent.Disconnected, () => this.releaseRoom(room));
    this.listen(room, RoomEvent.TrackSubscribed, (value, publicationValue, participantValue) => {
      const track = value as LiveKitTrackAdapter;
      const publication = publicationValue as LiveKitTrackPublicationAdapter;
      const participant = participantValue as LiveKitParticipantAdapter;
      if (isScreenSharePublication(publication) && !this.remoteScreenShareSubscribed) {
        publication.setSubscribed?.(false);
        return;
      }
      if (track.kind === Track.Kind.Video
        && publication.source === Track.Source.ScreenShare) {
        this.bufferScreen(track);
        this.update({
          remoteScreenShare: {
            track,
            audioTrack: this.remoteScreenAudioTracks.get(participant.identity),
            sharerIdentity: participant.identity,
            sharerName: participant.name?.trim() || participant.identity
          }
        });
        return;
      }
      if (track.kind !== Track.Kind.Audio) return;
      if (publication?.source === Track.Source.ScreenShareAudio) {
        this.bufferScreen(track);
        this.remoteScreenAudioTracks.set(participant.identity, track);
        if (this.state.remoteScreenShare?.sharerIdentity === participant.identity) {
          this.update({
            remoteScreenShare: { ...this.state.remoteScreenShare, audioTrack: track }
          });
        }
        return;
      }
      if (this.voices.has(track)) return;
      const identity = participant?.identity;
      for (const voice of this.voices.values()) {
        if (identity && voice.identity === identity) voice.stop();
      }
      const element = track.attach();
      const androidMic = publication?.source === Track.Source.Microphone && publication.trackName === androidMicrophoneName;
      const release = watchVoicePlayout(track.receiver, androidMic ? 'android' : 'default');
      this.voices.set(track, { identity, stop: () => {
        this.voices.delete(track);
        release();
        this.audioPlayback.remove(element);
        try { track.detach(element); } catch { /* A reconnect can close the previous receiver first. */ }
      } });
      element.autoplay = true;
      element.hidden = true;
      document.body.append(element);
      void this.audioPlayback.add(element, identity).catch(() => undefined);
    });
    this.listen(room, RoomEvent.TrackUnsubscribed, (value, publicationValue, participantValue) => {
      const track = value as LiveKitTrackAdapter;
      const publication = publicationValue as LiveKitTrackPublicationAdapter;
      const participant = participantValue as LiveKitParticipantAdapter;
      this.screenDelays.get(track)?.();
      this.screenDelays.delete(track);
      if (track.kind === Track.Kind.Video && publication.source === Track.Source.ScreenShare) {
        if (this.state.remoteScreenShare?.sharerIdentity === participant.identity) {
          this.update({ remoteScreenShare: undefined });
        }
        return;
      }
      if (track.kind === Track.Kind.Audio && publication?.source === Track.Source.ScreenShareAudio) {
        this.remoteScreenAudioTracks.delete(participant.identity);
        if (this.state.remoteScreenShare?.sharerIdentity === participant.identity
          && this.state.remoteScreenShare.audioTrack === track) {
          const { track: videoTrack, sharerIdentity, sharerName } = this.state.remoteScreenShare;
          this.update({
            remoteScreenShare: { track: videoTrack, sharerIdentity, sharerName }
          });
        }
        return;
      }
      if (track.kind === Track.Kind.Audio) {
        this.voices.get(track)?.stop();
        return;
      }
      const detached = track.detach();
      for (const element of Array.isArray(detached) ? detached : [detached]) this.audioPlayback.remove(element);
    });
  }

  private bufferScreen(track: LiveKitTrackAdapter) {
    if (this.screenDelays.has(track)) return;
    const restore = setSubscriptionDelay(track.receiver);
    if (restore) this.screenDelays.set(track, restore);
    else if (!track.receiver) track.setPlayoutDelay?.(screenSharePlayoutMs / 1000);
  }

  private resetScreenDelays() {
    for (const restore of this.screenDelays.values()) restore();
    this.screenDelays.clear();
  }

  private applyRemoteSubscription(publication: LiveKitTrackPublicationAdapter): void {
    publication.setSubscribed?.(isScreenSharePublication(publication) ? this.remoteScreenShareSubscribed : true);
  }

  private reconcileRemoteSubscriptions(room: LiveKitRoomAdapter): void {
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications?.values() ?? []) {
        this.applyRemoteSubscription(publication);
      }
    }
  }

  private listen(room: LiveKitRoomAdapter, event: string, listener: (...args: unknown[]) => void): void {
    const guardedListener = (...args: unknown[]) => {
      if (this.room === room) listener(...args);
    };
    this.roomListeners.set(event, guardedListener);
    room.on(event, guardedListener);
  }

  private releaseRoom(room: LiveKitRoomAdapter): void {
    if (this.room !== room) return;
    this.roomGeneration++;
    this.releaseMicrophoneWatch?.();
    this.releaseMicrophoneWatch = undefined;
    for (const [event, listener] of this.roomListeners) room.off(event, listener);
    this.roomListeners.clear();
    this.stopParticipantRefresh();
    for (const voice of this.voices.values()) voice.stop();
    this.audioPlayback.clear();
    this.publishedScreenTracks = [];
    this.localScreenStatsSources = [];
    this.resetScreenDelays();
    this.remoteScreenAudioTracks.clear();
    this.room = undefined;
    this.update({
      connection: 'disconnected',
      participants: [],
      microphoneEnabled: false,
      ...(this.state.microphoneProcessingLimited !== undefined ? { microphoneProcessingLimited: false } : {}),
      screenShareAuthorized: false,
      remoteScreenShare: undefined
    });
  }

  private startParticipantRefresh(): void {
    this.stopParticipantRefresh();
    this.participantRefreshTimer = setInterval(
      () => this.refreshParticipants(),
      PARTICIPANT_REFRESH_INTERVAL_MS
    );
  }

  private stopParticipantRefresh(): void {
    if (this.participantRefreshTimer !== undefined) {
      clearInterval(this.participantRefreshTimer);
      this.participantRefreshTimer = undefined;
    }
  }

  private ownsRoom(room: LiveKitRoomAdapter, generation: number): boolean {
    return this.room === room && this.roomGeneration === generation;
  }

  private refreshParticipants(): void {
    if (!this.room) return;
    const local = this.room.localParticipant;
    const participants = [this.toParticipant(local, true), ...[...this.room.remoteParticipants.values()].map((participant) => this.toParticipant(participant, false))];
    this.update({
      participants,
      microphoneEnabled: local.isMicrophoneEnabled,
      screenShareAuthorized: local.permissions?.canPublishSources?.includes(3) ?? false
    });
  }

  private toParticipant(participant: LiveKitParticipantAdapter, isLocal: boolean): MeetingParticipant {
    return {
      identity: participant.identity,
      name: participant.name?.trim() || participant.identity,
      isLocal,
      voiceVolume: isLocal ? undefined : this.audioPlayback.participantVolume(participant.identity),
      microphoneEnabled: participant.isMicrophoneEnabled,
      isSharing: participant.isScreenShareEnabled,
      canShareScreen: participant.permissions?.canPublishSources?.includes(3) ?? false
    };
  }

  private update(change: Partial<MeetingRoomState>): void {
    this.state = { ...this.state, ...change };
    this.emit();
  }

  private snapshot(): MeetingRoomState {
    return {
      ...this.state,
      participants: this.state.participants.map((participant) => ({ ...participant })),
      ...(this.state.remoteScreenShare
        ? { remoteScreenShare: { ...this.state.remoteScreenShare } }
        : {})
    };
  }

  private emit(): void {
    const state = this.snapshot();
    for (const listener of this.listeners) listener(state);
  }
}

const defaultRoomFactory: LiveKitRoomFactory = (options) => new Room(options) as unknown as LiveKitRoomAdapter;

export function createRoomController(
  createRoom: LiveKitRoomFactory = defaultRoomFactory,
  dependencies: { audioPlayback?: AudioPlayback; supportsAudioOutput?: () => boolean } = {}
): MeetingRoomController {
  return new RoomController(
    createRoom,
    dependencies.audioPlayback ?? new AudioPlayback(),
    dependencies.supportsAudioOutput ?? supportsAudioOutputSelection
  );
}
