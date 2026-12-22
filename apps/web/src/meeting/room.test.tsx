import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { JoinMeetingResponse } from '@meeting/contracts';

import * as desktop from '../client/client-host.js';
import { MeetingRoomPage } from '../pages/meeting-room-page.js';
import { AudioPlayback } from './audio-playback.js';
import * as voice from './voice-processor.js';
import {
  createRoomController,
  type LiveKitRoomAdapter,
  type MeetingParticipant,
  type MeetingRoomController,
  type MeetingRoomState
} from './room-controller.js';

const join: JoinMeetingResponse = {
  participantIdentity: 'participant-local',
  participantName: 'Ada',
  livekitUrl: 'wss://rtc.example',
  token: 'participant-token',
  meetingExpiresAt: 1_800_000_000_000,
  permissions: { publishSources: ['microphone'] }
};

afterEach(() => {
  cleanup();
  document.querySelectorAll('audio').forEach((element) => element.remove());
  window.localStorage.removeItem('babagan.viewer-transport');
  vi.unstubAllGlobals();
});

function roomAdapter(): LiveKitRoomAdapter {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
    remoteParticipants: new Map(),
    localParticipant: {
      identity: join.participantIdentity,
      name: join.participantName,
      isMicrophoneEnabled: false,
      isScreenShareEnabled: false,
      setMicrophoneEnabled: vi.fn().mockResolvedValue(undefined)
    },
    switchActiveDevice: vi.fn().mockResolvedValue(true)
  };
}

function remotePublications(room: LiveKitRoomAdapter) {
  const screenVideo = { source: 'screen_share', setSubscribed: vi.fn() };
  const screenAudio = { source: 'screen_share_audio', setSubscribed: vi.fn() };
  const microphone = { source: 'microphone', setSubscribed: vi.fn() };
  const camera = { source: 'camera', setSubscribed: vi.fn() };
  room.remoteParticipants.set('participant-2', {
    identity: 'participant-2', name: 'Ben',
    isMicrophoneEnabled: true, isScreenShareEnabled: true,
    trackPublications: new Map([
      ['screen-video', screenVideo], ['screen-audio', screenAudio],
      ['microphone', microphone], ['camera', camera]
    ])
  });
  return { screenVideo, screenAudio, microphone, camera };
}

describe('room controller', () => {
  it('keeps LiveKit media on the Windows meeting transport and preserves manual subscriptions', async () => {
    const route = { port: 56832, username: 'meeting', credential: 'A'.repeat(43) };
    const host = {platform:'windows', request:vi.fn().mockResolvedValue(route)};
    const spy = vi.spyOn(desktop,'getClientSnapshot').mockReturnValue({host,info:{physicalRtc:1}} as unknown as desktop.ClientSnapshot);
    const room = roomAdapter(), controller = createRoomController(()=>room);
    try {
      await controller.connect({...join,livekitUrl:'wss://rtc.babagan.cloud'});
      expect(room.connect).toHaveBeenCalledWith('wss://rtc.babagan.cloud',join.token,{
        autoSubscribe:false,rtcConfig:{iceTransportPolicy:'relay',iceServers:[{
          urls:'turn:127.0.0.1:56832?transport=tcp',username:'meeting',credential:route.credential
        }]}
      });
    } finally {spy.mockRestore(); await controller.disconnect();}
  });
  it('rejects invalid local media ports without opening an unbound peer', async () => {
    const host = {platform:'windows', request:vi.fn().mockResolvedValue({port:0,username:'meeting',credential:'A'.repeat(43)})};
    const spy = vi.spyOn(desktop,'getClientSnapshot').mockReturnValue({host,info:{physicalRtc:1}} as unknown as desktop.ClientSnapshot);
    const room = roomAdapter(), controller = createRoomController(()=>room);
    try {
      await expect(controller.connect({...join,livekitUrl:'wss://rtc.babagan.cloud'})).rejects.toThrow();
      expect(room.connect).not.toHaveBeenCalled();
    } finally {spy.mockRestore(); await controller.disconnect();}
  });
  it('leaves remote screen publications unsubscribed while receiving voice and other tracks', async () => {
    const room = roomAdapter();
    const { screenVideo, screenAudio, microphone, camera } = remotePublications(room);
    const participant = room.remoteParticipants.get('participant-2')!;
    room.remoteParticipants.clear();
    vi.mocked(room.connect).mockImplementation(async () => {
      room.remoteParticipants.set('participant-2', participant);
    });
    const controller = createRoomController(() => room);
    await controller.connect(join);

    expect(screenVideo.setSubscribed).toHaveBeenCalledWith(false);
    expect(screenAudio.setSubscribed).toHaveBeenCalledWith(false);
    expect(microphone.setSubscribed).toHaveBeenCalledWith(true);
    expect(camera.setSubscribed).toHaveBeenCalledWith(true);
  });

  it('toggles only remote LiveKit screen-share publications when the viewing transport changes', async () => {
    const room = roomAdapter();
    const { screenVideo, screenAudio, microphone } = remotePublications(room);
    const controller = createRoomController(() => room);
    await controller.connect(join);
    microphone.setSubscribed.mockClear();

    await controller.setRemoteScreenShareSubscribed(true);
    expect(screenVideo.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(screenAudio.setSubscribed).toHaveBeenLastCalledWith(true);
    await controller.setRemoteScreenShareSubscribed(false);

    expect(screenVideo.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(screenAudio.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(microphone.setSubscribed).not.toHaveBeenCalled();
  });

  it('keeps a screen subscription choice made before connecting across replacement rooms', async () => {
    const firstRoom = roomAdapter();
    const nextRoom = roomAdapter();
    const first = remotePublications(firstRoom);
    const next = remotePublications(nextRoom);
    const rooms = [firstRoom, nextRoom];
    const controller = createRoomController(() => rooms.shift()!);

    await controller.setRemoteScreenShareSubscribed(true);
    await controller.connect(join);
    await controller.connect(join);

    expect(first.screenVideo.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(first.screenAudio.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(next.screenVideo.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(next.screenAudio.setSubscribed).toHaveBeenLastCalledWith(true);
  });

  it('applies the current choice to later screen publications and subscribes later microphones', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    await controller.connect(join);
    const published = vi.mocked(room.on).mock.calls.find(([event]: [string, unknown]) => event === 'trackPublished')![1];
    const screenVideo = { source: 'screen_share', setSubscribed: vi.fn() };
    const screenAudio = { source: 'screen_share_audio', setSubscribed: vi.fn() };
    const microphone = { source: 'microphone', setSubscribed: vi.fn() };

    published(screenVideo);
    published(screenAudio);
    published(microphone);

    expect(screenVideo.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(screenAudio.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(microphone.setSubscribed).toHaveBeenLastCalledWith(true);

    await controller.setRemoteScreenShareSubscribed(true);
    published(screenVideo);
    published(screenAudio);
    expect(screenVideo.setSubscribed).toHaveBeenLastCalledWith(true);
    expect(screenAudio.setSubscribed).toHaveBeenLastCalledWith(true);
  });

  it.each([false, true])('reconciles restored publications after SDK reconnection with screen choice %s', async (subscribed: boolean) => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    await controller.setRemoteScreenShareSubscribed(subscribed);
    await controller.connect(join);
    const restored = remotePublications(room);
    const reconnected = vi.mocked(room.on).mock.calls.find(([event]: [string, unknown]) => event === 'reconnected')![1];

    reconnected();

    expect(restored.screenVideo.setSubscribed).toHaveBeenLastCalledWith(subscribed);
    expect(restored.screenAudio.setSubscribed).toHaveBeenLastCalledWith(subscribed);
    expect(restored.microphone.setSubscribed).toHaveBeenLastCalledWith(true);
  });

  it('ignores late screen subscription events and keeps microphone audio playing', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    const states: MeetingRoomState[] = [];
    controller.subscribe((state) => states.push(state));
    await controller.connect(join);
    const subscribed = vi.mocked(room.on).mock.calls.find(([event]: [string, unknown]) => event === 'trackSubscribed')![1];
    const participant = { identity: 'participant-2', name: 'Ben' };
    const video = { kind: 'video', attach: vi.fn(), detach: vi.fn() };
    const audio = { kind: 'audio', attach: vi.fn(), detach: vi.fn() };
    const screenVideo = { source: 'screen_share', setSubscribed: vi.fn() };
    const screenAudio = { source: 'screen_share_audio', setSubscribed: vi.fn() };
    const voiceElement = document.createElement('audio');
    vi.spyOn(voiceElement, 'play').mockResolvedValue(undefined);

    subscribed(video, screenVideo, participant);
    subscribed(audio, screenAudio, participant);
    subscribed({ kind: 'audio', attach: () => voiceElement, detach: () => voiceElement }, { source: 'microphone' }, participant);

    expect(states.at(-1)?.remoteScreenShare).toBeUndefined();
    expect(screenVideo.setSubscribed).toHaveBeenCalledWith(false);
    expect(screenAudio.setSubscribed).toHaveBeenCalledWith(false);
    expect(audio.attach).not.toHaveBeenCalled();
    expect(voiceElement).toBeInTheDocument();

    await controller.setRemoteScreenShareSubscribed(true);
    subscribed(video, screenVideo, participant);
    expect(states.at(-1)?.remoteScreenShare).toMatchObject({ track: video });
    expect(states.at(-1)?.remoteScreenShare?.audioTrack).toBeUndefined();

    await controller.setRemoteScreenShareSubscribed(false);
    expect(voiceElement).toBeInTheDocument();
    controller.setCallAudioVolume(0.4);
    expect(voiceElement.volume).toBe(0.4);
  });

  it('clears the current screen and shared audio immediately when screen reception is disabled', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    const states: MeetingRoomState[] = [];
    controller.subscribe((state) => states.push(state));
    await controller.connect(join);
    await controller.setRemoteScreenShareSubscribed(true);
    const subscribed = vi.mocked(room.on).mock.calls.find(([event]: [string, unknown]) => event === 'trackSubscribed')![1];
    const participant = { identity: 'participant-2', name: 'Ben' };
    const video = { kind: 'video', attach: vi.fn(), detach: vi.fn() };
    const audio = { kind: 'audio', attach: vi.fn(), detach: vi.fn() };
    subscribed(video, { source: 'screen_share' }, participant);
    subscribed(audio, { source: 'screen_share_audio' }, participant);
    expect(states.at(-1)?.remoteScreenShare?.audioTrack).toBe(audio);

    await controller.setRemoteScreenShareSubscribed(false);
    expect(states.at(-1)?.remoteScreenShare).toBeUndefined();
    await controller.setRemoteScreenShareSubscribed(true);
    subscribed(video, { source: 'screen_share' }, participant);
    expect(states.at(-1)?.remoteScreenShare?.audioTrack).toBeUndefined();
  });

  it('connects with subscription optimizations while keeping the local microphone muted', async () => {
    const room = roomAdapter();
    const createRoom = vi.fn(() => room);
    const controller = createRoomController(createRoom);

    await controller.connect(join);

    expect(createRoom).toHaveBeenCalledWith(expect.objectContaining({
      adaptiveStream: { pixelDensity: 'screen' },
      dynacast: true,
      audioCaptureDefaults: expect.objectContaining({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
        channelCount: 1
      })
    }));
    expect(room.connect).toHaveBeenCalledWith(join.livekitUrl, join.token, expect.objectContaining({ autoSubscribe: false }));
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
  });

  it('enforces voice constraints whenever a member enables a selected microphone', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    await controller.connect(join);

    await controller.setMicrophoneEnabled(true, 'microphone-2');

    expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true, {
      deviceId: { exact: 'microphone-2' },
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      channelCount: 1,
      sampleRate: 48_000
    }, {
      audioPreset: { maxBitrate: 32_000, priority: 'high' },
      red: true, dtx: true, forceStereo: false
    });
  });

  it.each([
    ['Android WebView with a desktop UA', 'android', 'Mozilla/5.0 (X11; Linux x86_64)', false],
    ['Android browser', undefined, 'Mozilla/5.0 (Linux; Android 16) Chrome/143 Mobile', false],
    ['iPhone browser', undefined, 'Mozilla/5.0 (iPhone) Mobile Safari', false],
    ['desktop browser', undefined, 'Mozilla/5.0 (Windows NT 10.0) Chrome/159', true],
    ['Windows client', 'windows', 'Mozilla/5.0 (Windows NT 10.0) Edg/159', true]
  ] as const)('preserves the microphone path across mute and unmute on %s', async (_, platform, userAgent, enhanced) => {
    const snapshot = vi.spyOn(desktop, 'getClientSnapshot').mockReturnValue({
      joined: true, update: 'idle',
      host: platform && { platform, request: vi.fn(), subscribe: vi.fn() }
    });
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    const enhance = vi.spyOn(voice, 'enhanceMicrophone');
    const room = roomAdapter(), controller = createRoomController(() => room);
    const track = { kind: 'audio' };
    vi.mocked(room.localParticipant.setMicrophoneEnabled!).mockResolvedValue({ track });
    try {
      await controller.connect(join);
      await controller.setMicrophoneEnabled(true);
      await controller.setMicrophoneEnabled(false);
      await controller.setMicrophoneEnabled(true);

      expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenLastCalledWith(true,
        expect.objectContaining({ echoCancellation: true, noiseSuppression: true, channelCount: 1 }),
        expect.objectContaining({ red: true, dtx: platform !== 'android', forceStereo: false,
          audioPreset: { maxBitrate: 32_000, priority: 'high' } }));
      for (const [, , options] of vi.mocked(room.localParticipant.setMicrophoneEnabled!).mock.calls) {
        expect(options?.name).toBe(platform === 'android' ? 'babagan.android.microphone.v1' : undefined);
      }
      expect(enhance.mock.calls.map(([input]) => input)).toEqual(enhanced ? [track, track] : []);
    } finally {
      enhance.mockRestore();
      ua.mockRestore();
      snapshot.mockRestore();
      await controller.disconnect();
    }
  });

  it('reasserts mute if an earlier microphone enable finishes late during recovery', async () => {
    const room = roomAdapter(), controller = createRoomController(() => room);
    await controller.connect(join);
    let complete!: () => void;
    const pending = new Promise<void>(resolve => { complete = resolve; });
    vi.mocked(room.localParticipant.setMicrophoneEnabled!).mockImplementation(async enabled => {
      if (enabled) await pending;
      room.localParticipant.isMicrophoneEnabled = enabled;
    });
    const enable = controller.setMicrophoneEnabled(true);
    const reconnect = vi.mocked(room.on).mock.calls.find(([event]) => event === 'reconnecting')!;
    reconnect[1]();
    await controller.setMicrophoneEnabled(false);
    complete();
    await enable;
    expect(room.localParticipant.isMicrophoneEnabled).toBe(false);
    await controller.disconnect();
  });

  it('remembers a microphone selected while muted for the next unmute', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    await controller.connect(join);

    await controller.setMicrophoneEnabled(false, 'microphone-2');
    await controller.setMicrophoneEnabled(true);

    expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenLastCalledWith(true, expect.objectContaining({
      deviceId: { exact: 'microphone-2' }
    }), expect.objectContaining({red:true}));
  });

  it('publishes a local-first roster with independent remote microphone states', async () => {
    const room = roomAdapter();
    room.remoteParticipants.set('participant-2', {
      identity: 'participant-2', name: 'Ben', isMicrophoneEnabled: true, isScreenShareEnabled: false
    });
    const controller = createRoomController(() => room);
    const states: MeetingRoomState[] = [];
    controller.subscribe((state) => states.push(state));

    await controller.connect(join);

    expect(states.at(-1)).toMatchObject({
      connection: 'connected',
      microphoneEnabled: false,
      participants: [
        { identity: join.participantIdentity, isLocal: true, microphoneEnabled: false },
        { identity: 'participant-2', isLocal: false, microphoneEnabled: true }
      ]
    });
  });

  it('reports unsupported speaker switching without touching the room', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room, { supportsAudioOutput: () => false });
    await controller.connect(join);

    await expect(controller.switchAudioOutput('speaker-2')).resolves.toBe('unsupported');
    expect(room.switchActiveDevice).not.toHaveBeenCalled();
  });

  it('refreshes participant states periodically so missed mute events converge', async () => {
    vi.useFakeTimers();
    try {
      const room = roomAdapter();
      const controller = createRoomController(() => room);
      const states: MeetingRoomState[] = [];
      controller.subscribe((state) => states.push(state));
      await controller.connect(join);
      expect(states.at(-1)?.microphoneEnabled).toBe(false);

      // A state change with no event (or an event lost to a reconnect window)
      // must still converge through the periodic snapshot refresh.
      room.localParticipant.isMicrophoneEnabled = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(states.at(-1)?.microphoneEnabled).toBe(true);

      await controller.disconnect();
      const snapshotCount = states.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(states.length).toBe(snapshotCount); // refresh timer was cleared
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnects the SDK room and clears the participant roster', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    const states: MeetingRoomState[] = [];
    controller.subscribe((state) => states.push(state));
    await controller.connect(join);

    await controller.disconnect();

    expect(room.disconnect).toHaveBeenCalledOnce();
    expect(states.at(-1)).toMatchObject({ connection: 'disconnected', participants: [] });
  });

  it('clears stale participants when the SDK reports an unexpected disconnect', async () => {
    const room = roomAdapter();
    room.remoteParticipants.set('participant-2', {
      identity: 'participant-2', name: 'Ben', isMicrophoneEnabled: true, isScreenShareEnabled: false
    });
    const controller = createRoomController(() => room);
    const states: MeetingRoomState[] = [];
    controller.subscribe((state) => states.push(state));
    await controller.connect(join);
    const disconnected = vi.mocked(room.on).mock.calls.find(([event]: [string, unknown]) => event === 'disconnected')?.[1];

    disconnected?.();

    expect(states.at(-1)).toMatchObject({ connection: 'disconnected', participants: [], microphoneEnabled: false });
  });

  it('fully releases the SDK room after a failed connection attempt', async () => {
    const room = roomAdapter();
    vi.mocked(room.connect).mockRejectedValue(new Error('SFU unavailable'));
    const controller = createRoomController(() => room);

    await expect(controller.connect(join)).rejects.toThrow('SFU unavailable');

    expect(room.off).toHaveBeenCalled();
    expect(room.disconnect).toHaveBeenCalledOnce();
    await expect(controller.setMicrophoneEnabled(true)).rejects.toThrow('not connected');
    await expect(controller.switchAudioOutput('speaker-2')).rejects.toThrow('not connected');
  });

  it('shows connecting until the initial SDK connection really completes', async () => {
    let resolveConnect!: () => void;
    const room = roomAdapter();
    vi.mocked(room.connect).mockImplementation(() => new Promise<void>((resolve) => { resolveConnect = resolve; }));
    const controller = createRoomController(() => room);
    render(<MeetingRoomPage
      slug="meeting-slug" join={join} controller={controller} listDevices={async () => []}
      meetingApi={{
        authorizeHost: async () => { throw new Error('not host'); }, verifyParticipantShare: async () => undefined,
        grantShare: async () => undefined, releaseOwnShare: async () => undefined, revokeShare: async () => undefined,
        kick: async () => undefined, end: async () => undefined
      }}
    />);
    expect(screen.queryByText('Connected', { exact: true })).not.toBeInTheDocument();
    expect(screen.getByText('Connecting to the meeting…')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Unmute microphone' })).toBeDisabled();
    await act(async () => { resolveConnect(); });
    await waitFor(() => expect(screen.getByText('Connected', { exact: true })).toBeVisible());
    expect(screen.getByRole('button', { name: 'Unmute microphone' })).toBeEnabled();
  });

  it('never claims to be connected after the initial SDK connection fails', async () => {
    const room = roomAdapter();
    vi.mocked(room.connect).mockRejectedValue(new Error('signaling unavailable'));
    const controller = createRoomController(() => room);
    render(<MeetingRoomPage
      slug="meeting-slug" join={join} controller={controller} listDevices={async () => []}
      meetingApi={{
        authorizeHost: async () => { throw new Error('not host'); }, verifyParticipantShare: async () => undefined,
        grantShare: async () => undefined, releaseOwnShare: async () => undefined, revokeShare: async () => undefined,
        kick: async () => undefined, end: async () => undefined
      }}
    />);
    await waitFor(() => expect(screen.getByText('The meeting connection could not be established.')).toBeVisible());
    expect(screen.queryByText('Connected', { exact: true })).not.toBeInTheDocument();
    expect(screen.getByText('Not connected to the meeting.')).toBeVisible();
  });

  it('does not restore a connected room after meeting UI unmounts during a pending SDK connect', async () => {
    let resolveConnect!: () => void;
    const room = roomAdapter();
    vi.mocked(room.connect).mockImplementation(() => new Promise<void>((resolve) => { resolveConnect = resolve; }));
    const controller = createRoomController(() => room);
    const states: MeetingRoomState[] = [];
    controller.subscribe((state) => states.push(state));
    const rendered = render(<MeetingRoomPage
      slug="meeting-slug" join={join} controller={controller} listDevices={async () => []}
      meetingApi={{
        authorizeHost: async () => { throw new Error('not host'); }, verifyParticipantShare: async () => undefined,
        grantShare: async () => undefined, releaseOwnShare: async () => undefined, revokeShare: async () => undefined,
        kick: async () => undefined, end: async () => undefined
      }}
    />);
    await waitFor(() => expect(states.at(-1)?.connection).toBe('connecting'));
    rendered.unmount();
    resolveConnect();
    await Promise.resolve();

    expect(states.at(-1)?.connection).toBe('disconnected');
    expect(room.disconnect).toHaveBeenCalledOnce();
  });

  it('fully releases the SDK room after an unexpected disconnect event', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    await controller.connect(join);
    const disconnected = vi.mocked(room.on).mock.calls.find(([event]: [string, unknown]) => event === 'disconnected')?.[1];

    disconnected?.();

    expect(room.off).toHaveBeenCalled();
    await expect(controller.setMicrophoneEnabled(true)).rejects.toThrow('not connected');
    await expect(controller.switchAudioOutput('speaker-2')).rejects.toThrow('not connected');
  });

  it('surfaces an attached remote audio autoplay rejection in room state', async () => {
    const room = roomAdapter();
    const playback = new AudioPlayback();
    const controller = createRoomController(() => room, { audioPlayback: playback });
    const states: MeetingRoomState[] = [];
    controller.subscribe((state) => states.push(state));
    await controller.connect(join);
    const element = document.createElement('audio');
    vi.spyOn(element, 'play').mockRejectedValue(new DOMException('Blocked', 'NotAllowedError'));
    const subscribed = vi.mocked(room.on).mock.calls.find(([event]: [string, unknown]) => event === 'trackSubscribed')?.[1];

    subscribed?.({ kind: 'audio', attach: () => element, detach: () => element });

    await waitFor(() => expect(states.at(-1)?.audioPlaybackBlocked).toBe(true));
  });

  it.each(['windows', undefined] as const)('isolates each voice in a mixed meeting on %s', async platform => {
    vi.useFakeTimers();
    const snapshot = vi.spyOn(desktop, 'getClientSnapshot').mockReturnValue({
      joined: true, update: 'idle', host: platform && { platform, request: vi.fn(), subscribe: vi.fn() }
    });
    const room = roomAdapter(), controller = createRoomController(() => room);
    try {
      await controller.connect(join);
      await controller.setRemoteScreenShareSubscribed(true);
      const subscribe = vi.mocked(room.on).mock.calls.find(([event]) => event === 'trackSubscribed')![1];
      const audio = () => {
        const el = document.createElement('audio');
        vi.spyOn(el, 'play').mockResolvedValue(undefined);
        let timestamp = 0;
        const receiver = { jitterBufferTarget: null as number | null, getStats: vi.fn(async () => {
          timestamp += 500;
          return new Map([['audio', { id: 'audio', kind: 'audio', type: 'inbound-rtp',
            timestamp, packetsReceived: timestamp / 20, jitter: .18 }]]);
        }) };
        return { kind: 'audio', receiver, attach: () => el, detach: () => el };
      };
      const mobile = audio(), pc = audio(), legacy = audio(), screenAudio = audio();
      const label = 'babagan.android.microphone.v1';
      subscribe(mobile, { source: 'microphone', trackName: label }, { identity: 'a' });
      subscribe(pc, { source: 'microphone' }, { identity: 'b' });
      subscribe(legacy, { source: 'microphone', trackName: label + '-other' }, { identity: 'c' });
      subscribe(screenAudio, { source: 'screen_share_audio', trackName: label }, { identity: 'a' });
      await vi.advanceTimersByTimeAsync(500);
      expect(mobile.receiver.jitterBufferTarget).toBe(220);
      expect(pc.receiver.getStats).not.toHaveBeenCalled();
      expect(legacy.receiver.getStats).not.toHaveBeenCalled();
      expect(screenAudio.receiver.getStats).not.toHaveBeenCalled();
      expect(screenAudio.receiver.jitterBufferTarget).toBe(120);
      await vi.advanceTimersByTimeAsync(1500);
      expect(pc.receiver.jitterBufferTarget).toBe(140);
      expect(legacy.receiver.jitterBufferTarget).toBe(140);
      expect(mobile.receiver.jitterBufferTarget).toBe(220);
      const replacement = audio();
      subscribe(replacement, { source: 'microphone' }, { identity: 'a' });
      expect(mobile.receiver.jitterBufferTarget).toBeNull();
      await vi.advanceTimersByTimeAsync(500);
      expect(replacement.receiver.getStats).not.toHaveBeenCalled();
      expect(replacement.receiver.jitterBufferTarget).toBe(40);
    } finally {
      await controller.disconnect();
      snapshot.mockRestore();
      vi.useRealTimers();
    }
  });

  it('protects only voice playout and detaches the previous microphone on resubscribe and exit', async () => {
    const room = roomAdapter();
    const controller = createRoomController(() => room);
    await controller.connect(join);
    const subscribe = vi.mocked(room.on).mock.calls.find(([event]) => event === 'trackSubscribed')![1];
    const unsubscribe = vi.mocked(room.on).mock.calls.find(([event]) => event === 'trackUnsubscribed')![1];
    const remote = { identity: 'voice-1' };
    const publication = { source:'microphone' };
    const mic = () => {
      const el = document.createElement('audio');
      vi.spyOn(el, 'play').mockResolvedValue(undefined);
      return { kind: 'audio', receiver: {jitterBufferTarget: null}, attach: vi.fn(() => el), detach: vi.fn(() => el) };
    };
    const first = mic(), second = mic(), screenAudio = mic();
    const video = { ...mic(), kind: 'video' };
    subscribe(first, publication, remote);
    subscribe(first, publication, remote);
    expect(first.attach).toHaveBeenCalledTimes(1);
    expect(first.receiver.jitterBufferTarget).toBe(40);
    first.detach.mockImplementationOnce(() => { throw new Error('old receiver closed'); });
    subscribe(second, publication, remote);
    unsubscribe(first, publication, remote);
    expect(first.detach).toHaveBeenCalledTimes(1);
    expect(first.receiver.jitterBufferTarget).toBeNull();
    expect(second.receiver.jitterBufferTarget).toBe(40);
    await controller.setRemoteScreenShareSubscribed(true);
    subscribe(screenAudio,{source:'screen_share_audio'},remote);
    subscribe(video,{source:'screen_share'},remote);
    expect(screenAudio.receiver.jitterBufferTarget).toBe(120);
    expect(video.receiver.jitterBufferTarget).toBe(120);
    await controller.disconnect();
    expect(screenAudio.receiver.jitterBufferTarget).toBeNull();
    expect(video.receiver.jitterBufferTarget).toBeNull();
    expect(second.detach).toHaveBeenCalledTimes(1);
    expect(second.receiver.jitterBufferTarget).toBeNull();
    expect(document.querySelector('audio')).toBeNull();
  });

  it('keeps the receiver call volume for microphone tracks after reconnecting', async () => {
    const firstRoom = roomAdapter();
    const reconnectedRoom = roomAdapter();
    const rooms = [firstRoom, reconnectedRoom];
    const controller = createRoomController(() => rooms.shift()!);
    await controller.connect(join);
    controller.setCallAudioVolume(0.4);
    controller.setParticipantAudioVolume('participant-3', 2);
    await controller.connect(join);
    const element = document.createElement('audio');
    vi.spyOn(element, 'play').mockResolvedValue(undefined);
    const subscribed = vi.mocked(reconnectedRoom.on).mock.calls
      .find(([event]: [string, unknown]) => event === 'trackSubscribed')?.[1];

    subscribed?.(
      { kind: 'audio', attach: () => element, detach: () => element },
      { source: 'microphone' },
      { identity: 'participant-2', name: 'Ben' }
    );

    await waitFor(() => expect(element.volume).toBe(0.4));
    const restored = document.createElement('audio');
    vi.spyOn(restored, 'play').mockResolvedValue(undefined);
    subscribed?.({ kind: 'audio', attach: () => restored, detach: () => restored },
      { source: 'microphone' }, { identity: 'participant-3', name: 'Chen' });
    expect(restored.volume).toBe(0.8);
    await controller.disconnect();
  });

  it('mixes remote voices by identity, including later subscriptions, without touching screen audio', async () => {
    const room = roomAdapter();
    const quiet = { identity: 'a', name: 'Alex', isMicrophoneEnabled: false, isScreenShareEnabled: true };
    const other = { ...quiet, identity: 'b', isScreenShareEnabled: false };
    room.remoteParticipants.set(quiet.identity, quiet);
    room.remoteParticipants.set(other.identity, other);
    const controller = createRoomController(() => room);
    const states: MeetingRoomState[] = [];
    controller.subscribe(state => states.push(state));
    await controller.connect(join);
    await controller.setRemoteScreenShareSubscribed(true);
    const subscribe = vi.mocked(room.on).mock.calls.find(([event]) => event === 'trackSubscribed')![1];
    const microphone = { source: 'microphone' };
    const audio = () => {
      const element = document.createElement('audio');
      vi.spyOn(element, 'play').mockResolvedValue(undefined);
      return { kind: 'audio', element, attach: vi.fn(() => element), detach: vi.fn(() => element) };
    };
    const first = audio(), second = audio(), replacement = audio(), shared = audio();
    controller.setParticipantAudioVolume(quiet.identity, 2);
    controller.setCallAudioVolume(0.4);
    subscribe(first, microphone, quiet);
    subscribe(second, microphone, other);
    subscribe(shared, { source: 'screen_share_audio' }, quiet);
    expect(first.element.volume).toBe(0.8);
    expect(second.element.volume).toBe(0.4);
    controller.setParticipantAudioVolume(other.identity, 0);
    controller.setCallAudioVolume(0.3);
    subscribe(replacement, microphone, quiet);
    expect(first.detach).toHaveBeenCalledOnce();
    expect(replacement.element.volume).toBe(0.6);
    expect(second.element.volume).toBe(0);
    expect(shared.attach).not.toHaveBeenCalled();
    expect(shared.element.volume).toBe(1);
    controller.setParticipantAudioVolume(quiet.identity, 4);
    expect(states.at(-1)?.participants.map(p => p.voiceVolume)).toEqual([undefined, 3, 0]);
    expect(replacement.element.volume).toBeCloseTo(0.9);
    controller.setCallAudioVolume(0);
    expect(replacement.element.volume).toBe(0);
    await controller.disconnect();
  });
});

const participants: MeetingParticipant[] = [
  { identity: join.participantIdentity, name: 'Ada', isLocal: true, microphoneEnabled: false, isSharing: false },
  { identity: 'participant-2', name: 'Ben', isLocal: false, microphoneEnabled: true, isSharing: false },
  { identity: 'participant-3', name: 'Chen', isLocal: false, microphoneEnabled: false, isSharing: false },
  { identity: 'participant-4', name: 'Dee', isLocal: false, microphoneEnabled: true, isSharing: false },
  { identity: 'participant-5', name: 'Eli', isLocal: false, microphoneEnabled: false, isSharing: false }
];

class FakeMeetingRoomController implements MeetingRoomController {
  state: MeetingRoomState = {
    connection: 'connected',
    participants,
    microphoneEnabled: false,
    audioPlaybackBlocked: false,
    screenShareAuthorized: false
  };
  readonly microphoneChanges: Array<{ enabled: boolean; deviceId?: string }> = [];
  readonly outputChanges: string[] = [];
  readonly callVolumes: number[] = [];
  disconnectCount = 0;
  private listeners = new Set<(state: MeetingRoomState) => void>();

  async connect() {}
  async setMicrophoneEnabled(enabled: boolean, deviceId?: string) {
    this.microphoneChanges.push({ enabled, deviceId });
    this.state = {
      ...this.state,
      microphoneEnabled: enabled,
      participants: this.state.participants.map((participant) => participant.isLocal ? { ...participant, microphoneEnabled: enabled } : participant)
    };
    this.emit();
  }
  async switchAudioOutput(deviceId: string) { this.outputChanges.push(deviceId); return 'changed' as const; }
  setCallAudioVolume(volume: number) { this.callVolumes.push(volume); }
  setParticipantAudioVolume(identity: string, voiceVolume: number) {
    this.state = { ...this.state, participants: this.state.participants.map(p => p.identity === identity ? { ...p, voiceVolume } : p) };
    this.emit();
  }
  async publishScreenShare() {}
  async releaseScreenShare() {}
  async setRemoteScreenShareSubscribed() {}
  async disconnect() { this.disconnectCount += 1; }
  async resumeAudioPlayback() { this.state = { ...this.state, audioPlaybackBlocked: false }; this.emit(); }
  subscribe(listener: (state: MeetingRoomState) => void) { this.listeners.add(listener); listener(this.state); return () => this.listeners.delete(listener); }
  blockAudio() { this.state = { ...this.state, audioPlaybackBlocked: true }; this.emit(); }
  private emit() { for (const listener of this.listeners) listener(this.state); }
}

const devices: MediaDeviceInfo[] = [
  { deviceId: 'microphone-1', groupId: 'input', kind: 'audioinput', label: 'Built-in microphone', toJSON: () => ({}) },
  { deviceId: 'microphone-2', groupId: 'input', kind: 'audioinput', label: 'USB microphone', toJSON: () => ({}) },
  { deviceId: 'speaker-1', groupId: 'output', kind: 'audiooutput', label: 'Built-in speakers', toJSON: () => ({}) },
  { deviceId: 'speaker-2', groupId: 'output', kind: 'audiooutput', label: 'Headset', toJSON: () => ({}) }
];

function renderRoom(controller = new FakeMeetingRoomController(), leaveMeeting = vi.fn().mockResolvedValue(undefined)) {
  render(<MeetingRoomPage slug="meeting-slug" join={join} controller={controller} leaveMeeting={leaveMeeting} listDevices={async () => devices} />);
  return { controller, leaveMeeting };
}

describe('meeting room UI', () => {
  it('warns before closing the meeting tab, but stops warning after explicit leave', async () => {
    renderRoom();
    await act(async () => {});
    const close = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(close);
    expect(close.defaultPrevented).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Leave meeting' }));
    const afterLeave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterLeave);
    expect(afterLeave.defaultPrevented).toBe(false);
  });
  it('keeps a complete participant sidebar visible without a modal or inert background', async () => {
    renderRoom();
    const sidebar = await screen.findByRole('complementary', { name: 'Participants' });
    expect(within(sidebar).getAllByRole('listitem')).toHaveLength(5);
    expect(screen.queryByRole('dialog', { name: 'Participants' })).not.toBeInTheDocument();
    expect(document.querySelector('.meeting-workspace')).not.toHaveAttribute('inert');
  });

  it('opens settings inside the stage while members and primary controls remain interactive', async () => {
    const { controller } = renderRoom();
    const trigger = screen.getByRole('button', { name: 'Settings' });
    await userEvent.click(trigger);
    const settings = screen.getByRole('dialog', { name: 'Meeting settings' });
    expect(settings.closest('.meeting-stage-shell')).not.toBeNull();
    expect(settings).not.toHaveAttribute('aria-modal');
    expect(document.querySelector('.meeting-workspace')).not.toHaveAttribute('inert');
    expect(within(screen.getByRole('complementary', { name: 'Participants' })).getAllByRole('listitem')).toHaveLength(5);
    await userEvent.click(screen.getByRole('button', { name: 'Unmute microphone' }));
    expect(controller.microphoneChanges).toContainEqual({ enabled: true });
    expect(controller.disconnectCount).toBe(0);
    await userEvent.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await waitFor(() => expect(settings).not.toBeInTheDocument());
  });

  it('preserves settings focus through live meeting updates and does not trap Tab', async () => {
    const { controller } = renderRoom();
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const language = screen.getByRole('combobox', { name: 'Language' });
    language.focus();
    await act(() => controller.setMicrophoneEnabled(true));
    expect(language).toHaveFocus();
    const toolbarButton = screen.getByRole('button', { name: 'Mute microphone' });
    toolbarButton.focus();
    expect(toolbarButton).toHaveFocus();
  });

  it.each([false, true])('moves focus from More to audio settings with reduced motion=%s', async (reducedMotion) => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: reducedMotion, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    renderRoom();
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    const menu = screen.getByRole('dialog', { name: 'More' });
    const menuAudio = within(menu).getByRole('button', { name: 'Audio and devices' });
    menuAudio.focus();
    await userEvent.keyboard('{Enter}');
    const trigger = within(screen.getByRole('toolbar')).getByRole('button', { name: 'Audio and devices' });
    expect(trigger).toHaveFocus();
    expect(screen.getByLabelText('Microphone device')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
  });

  it.each([
    { label: 'Audio and devices', field: 'Microphone device', panelLabel: 'Quick audio controls', reducedMotion: false },
    { label: 'Audio and devices', field: 'Microphone device', panelLabel: 'Quick audio controls', reducedMotion: true },
    { label: 'Screen sharing settings', field: 'Screen quality', panelLabel: 'Screen sharing settings', reducedMotion: false },
    { label: 'Screen sharing settings', field: 'Screen quality', panelLabel: 'Screen sharing settings', reducedMotion: true }
  ])('focuses mobile $label content and returns to More with reduced motion=$reducedMotion', async ({ label, field, panelLabel, reducedMotion }) => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: reducedMotion, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    renderRoom();
    const toolbar = screen.getByRole('toolbar');
    const trigger = within(toolbar).getByRole('button', { name: label });
    trigger.style.display = 'none';
    const more = within(toolbar).getByRole('button', { name: 'More' });
    await userEvent.click(more);
    within(screen.getByRole('dialog', { name: 'More' })).getByRole('button', { name: label }).focus();

    await userEvent.keyboard('{Enter}');

    expect(screen.getByRole('combobox', { name: field })).toHaveFocus();
    expect(trigger).not.toHaveFocus();
    expect(screen.queryByRole('dialog', { name: 'More' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: panelLabel })).not.toBeInTheDocument();
    expect(more).toHaveFocus();
  });

  it('moves focus into the member sidebar from More with reduced motion', async () => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    renderRoom();
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    const item = within(screen.getByRole('dialog', { name: 'More' })).getByRole('button', { name: 'Participants' });
    item.focus();
    await userEvent.keyboard('{Enter}');
    expect(document.querySelector('.meeting-members-sidebar')).toHaveFocus();
    expect(screen.queryByRole('dialog', { name: 'More' })).not.toBeInTheDocument();
  });

  it('keeps mobile audio volume focus through volume and live room updates', async () => {
    const { controller } = renderRoom();
    const toolbar = screen.getByRole('toolbar');
    within(toolbar).getByRole('button', { name: 'Audio and devices' }).style.display = 'none';
    const more = within(toolbar).getByRole('button', { name: 'More' });
    await userEvent.click(more);
    await userEvent.click(within(screen.getByRole('dialog', { name: 'More' })).getByRole('button', { name: 'Audio and devices' }));
    expect(screen.getByRole('combobox', { name: 'Microphone device' })).toHaveFocus();
    const volume = screen.getByRole('slider', { name: 'Call audio volume' });
    volume.focus();

    fireEvent.change(volume, { target: { value: '55' } });
    expect(volume).toHaveValue('55');
    expect(volume).toHaveFocus();
    await act(() => controller.setMicrophoneEnabled(true));
    expect(volume).toHaveFocus();

    await userEvent.keyboard('{Escape}');
    expect(more).toHaveFocus();
    await userEvent.click(more);
    await userEvent.click(within(screen.getByRole('dialog', { name: 'More' })).getByRole('button', { name: 'Audio and devices' }));
    expect(screen.getByRole('combobox', { name: 'Microphone device' })).toHaveFocus();
  });

  it('returns diagnostics opened from general settings to the Settings button', async () => {
    renderRoom();
    const settings = screen.getByRole('button', { name: 'Settings' });
    await userEvent.click(settings);
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Meeting settings' })).getByRole('button', { name: 'WebRTC data' }));
    await userEvent.keyboard('{Escape}');
    expect(settings).toHaveFocus();
  });

  it('keeps primary actions in a toolbar and opens low-frequency controls from More', async () => {
    renderRoom();
    const toolbar = await screen.findByRole('toolbar', { name: 'Primary meeting controls' });

    expect(within(toolbar).getByRole('button', { name: 'Unmute microphone' })).toBeVisible();
    expect(within(toolbar).getByRole('button', { name: 'Share screen' })).toBeVisible();
    expect(within(toolbar).getByRole('button', { name: 'More' })).toBeVisible();
    expect(screen.queryByLabelText('Screen-share codec')).not.toBeInTheDocument();

    await userEvent.click(within(toolbar).getByRole('button', { name: 'More' }));
    expect(screen.getByRole('dialog', { name: 'More' })).toBeVisible();
    expect(within(screen.getByRole('dialog', { name: 'More' })).getByRole('button', { name: 'Screen sharing settings' })).toBeVisible();

    await userEvent.click(within(screen.getByRole('dialog', { name: 'More' })).getByRole('button', { name: 'Screen sharing settings' }));
    expect(screen.getByRole('group', { name: 'Screen sharing settings' })).toBeVisible();
    expect(screen.queryByLabelText('Microphone device')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('dialog', { name: 'More' })).toBeVisible();

    await userEvent.click(within(screen.getByRole('dialog', { name: 'More' })).getByRole('button', { name: 'WebRTC data' }));
    expect(screen.getByRole('dialog', { name: 'WebRTC data' })).toBeVisible();
    expect(screen.getByText('No active screen-share data.')).toBeVisible();
  });

  it('uses a compact top bar and a dedicated stage shell', async () => {
    renderRoom();

    expect(await screen.findByRole('banner')).toHaveClass('meeting-topbar');
    expect(document.querySelector('.meeting-stage-shell')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Participants' }));
    expect(document.querySelector('.meeting-management')).toBeInTheDocument();
  });

  it('creates its default controller only once across page rerenders', async () => {
    const controller = new FakeMeetingRoomController();
    const controllerFactory = vi.fn(() => controller);
    render(<MeetingRoomPage
      slug="meeting-slug"
      join={join}
      controllerFactory={controllerFactory}
      leaveMeeting={vi.fn().mockResolvedValue(undefined)}
      listDevices={async () => devices}
    />);

    await userEvent.click(screen.getByRole('button', { name: 'Audio and devices' }));
    await screen.findByRole('option', { name: 'USB microphone' });

    expect(controllerFactory).toHaveBeenCalledOnce();
  });

  it('shows five participants with independent microphone states', async () => {
    renderRoom();

    expect(screen.getByRole('main')).not.toHaveClass('meeting-room-sharing');
    await userEvent.click(screen.getByRole('button', { name: 'Participants' }));
    const roster = await screen.findByRole('list', { name: 'Participants' });
    expect(within(roster).getAllByRole('listitem')).toHaveLength(5);
    expect(within(roster).getByRole('listitem', { name: 'Ada, you, microphone muted' })).toBeVisible();
    expect(within(roster).getByRole('listitem', { name: 'Ben, microphone on' })).toBeVisible();
    expect(within(roster).getByRole('listitem', { name: 'Chen, microphone muted' })).toBeVisible();
  });

  it('lets an ordinary member freely unmute their own microphone', async () => {
    renderRoom();

    await userEvent.click(await screen.findByRole('button', { name: 'Unmute microphone' }));

    expect(await screen.findByRole('button', { name: 'Mute microphone' })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Participants' }));
    expect(screen.getByRole('listitem', { name: 'Ada, you, microphone on' })).toBeVisible();
  });

  it('switches microphone and speaker devices without changing the microphone state', async () => {
    const { controller } = renderRoom();

    await userEvent.click(screen.getByRole('button', { name: 'Audio and devices' }));
    await userEvent.selectOptions(await screen.findByLabelText('Microphone device'), 'microphone-2');
    await userEvent.selectOptions(screen.getByLabelText('Speaker device'), 'speaker-2');

    expect(controller.microphoneChanges).toContainEqual({ enabled: false, deviceId: 'microphone-2' });
    expect(controller.outputChanges).toEqual(['speaker-2']);
  });

  it('routes the call-audio slider to the aggregate remote microphone volume', async () => {
    const { controller } = renderRoom();
    await userEvent.click(screen.getByRole('button', { name: 'Audio and devices' }));
    const slider = await screen.findByRole('slider', { name: 'Call audio volume' });

    fireEvent.change(slider, { target: { value: '35' } });

    expect(controller.callVolumes).toEqual([0.35]);
  });

  it('shows one personal slider per remote voice, keeps the master separate and resets just one person', async () => {
    const { controller } = renderRoom();
    const change = vi.spyOn(controller, 'setParticipantAudioVolume');
    const toggle = screen.getByRole('button', { name: 'Audio and devices' });
    await userEvent.click(toggle);
    const group = screen.getByRole('group', { name: 'Individual voices' });
    expect(within(group).getAllByRole('slider')).toHaveLength(participants.length - 1);
    expect(within(group).queryByRole('slider', { name: /Ada/ })).toBeNull();
    const ben = within(group).getByRole('slider', { name: /Ben/ });
    const chen = within(group).getByRole('slider', { name: /Chen/ });
    expect(ben).toHaveAttribute('max', '300');
    expect(ben).toHaveValue('100');
    fireEvent.change(ben, { target: { value: '300' } });
    expect(change).toHaveBeenCalledWith('participant-2', 3);
    expect(chen).toHaveValue('100');
    expect(controller.callVolumes).toEqual([]);
    fireEvent.change(chen, { target: { value: '0' } });
    fireEvent.change(screen.getByRole('slider', { name: 'Call audio volume' }), { target: { value: '50' } });
    await userEvent.click(toggle);
    await userEvent.click(toggle);
    expect(screen.getByRole('slider', { name: /Ben/ })).toHaveValue('300');
    await userEvent.click(screen.getByRole('button', { name: /Reset Ben/ }));
    expect(change).toHaveBeenLastCalledWith('participant-2', 1);
    expect(screen.getByRole('slider', { name: /Ben/ })).toHaveValue('100');
    expect(screen.getByRole('slider', { name: /Chen/ })).toHaveValue('0');
    expect(screen.getByRole('slider', { name: 'Call audio volume' })).toHaveValue('50');
  });

  it('routes the remote shared-audio slider into the active stage element volume', async () => {
    window.localStorage.setItem('babagan.viewer-transport', 'sfu');
    const attach = (element?: HTMLMediaElement) => {
      if (element instanceof HTMLAudioElement) vi.spyOn(element, 'play').mockResolvedValue(undefined);
      return element ?? document.createElement('video');
    };
    const detach = (element?: HTMLMediaElement) => element ?? [];
    const controller = new FakeMeetingRoomController();
    controller.state = {
      ...controller.state,
      remoteScreenShare: {
        track: { kind: 'video', attach, detach },
        audioTrack: { kind: 'audio', attach, detach },
        sharerIdentity: 'participant-2',
        sharerName: 'Ben'
      }
    };
    renderRoom(controller);

    await userEvent.click(screen.getByRole('button', { name: 'Audio and devices' }));
    const slider = await screen.findByRole('slider', { name: 'Shared audio volume' });
    expect(slider).toHaveAttribute('max', '100');
    fireEvent.change(slider, { target: { value: '40' } });
    fireEvent.change(screen.getByRole('slider', { name: /Ben/ }), { target: { value: '300' } });
    expect(slider).toHaveValue('40');

    const video = screen.getByLabelText("Ben's shared screen") as HTMLVideoElement;
    await waitFor(() => expect(video.volume).toBe(0.4));
  });

  it('notifies the leave API before disconnecting gracefully', async () => {
    const order: string[] = [];
    const controller = new FakeMeetingRoomController();
    controller.disconnect = vi.fn(async () => { order.push('disconnect'); });
    const leaveMeeting = vi.fn(async () => { order.push('leave-api'); });
    renderRoom(controller, leaveMeeting);

    await userEvent.click(await screen.findByRole('button', { name: 'Leave meeting' }));

    await waitFor(() => expect(order).toEqual(['leave-api', 'disconnect']));
  });

  it('posts the scoped leave endpoint with participant credentials', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<MeetingRoomPage
      slug="meeting slug"
      join={join}
      controller={new FakeMeetingRoomController()}
      listDevices={async () => devices}
    />);

    await userEvent.click(await screen.findByRole('button', { name: 'Leave meeting' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/meetings/meeting%20slug/leave', {
      method: 'POST', credentials: 'include'
    }));
  });

  it('offers a user-gesture recovery only while remote audio is autoplay-blocked', async () => {
    const { controller } = renderRoom();
    expect(screen.queryByRole('button', { name: '点击恢复声音' })).not.toBeInTheDocument();

    controller.blockAudio();
    const resumeAudio = await screen.findByRole('button', { name: 'Click to resume audio' });
    expect(resumeAudio).toBeVisible();
    await userEvent.click(resumeAudio);

    expect(screen.queryByRole('button', { name: 'Click to resume audio' })).not.toBeInTheDocument();
  });
});

describe('remote audio playback', () => {
  it('keeps playing and reports the 100% cap if the device cannot create a gain graph', async () => {
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('No audio context available'); } });
    const element = document.createElement('audio');
    const input = {} as MediaStream;
    element.srcObject = input;
    vi.spyOn(element, 'play').mockResolvedValue(undefined);
    const playback = new AudioPlayback();
    const status = vi.fn();
    playback.subscribe(status);
    await playback.add(element, 'quiet');
    playback.setParticipantVolume('quiet', 3);
    expect(status).toHaveBeenLastCalledWith(false, true);
    expect(element.srcObject).toBe(input);
    expect(element.volume).toBe(1);
    playback.setVolume(0.2);
    expect(status).toHaveBeenLastCalledWith(false, false);
    expect(element.volume).toBeCloseTo(0.6);
    playback.clear();
  });

  it('clamps call volume to the safe media-element range', async () => {
    const element = {
      play: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(),
      volume: 1
    } as unknown as HTMLMediaElement;
    const playback = new AudioPlayback();
    await playback.add(element);

    playback.setVolume(1.5);
    expect(element.volume).toBe(1);

    playback.setVolume(-0.5);
    expect(element.volume).toBe(0);
  });

  it('applies the selected call volume to current and future remote audio', async () => {
    const current = {
      play: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(),
      volume: 1
    } as unknown as HTMLMediaElement;
    const future = {
      play: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(),
      volume: 1
    } as unknown as HTMLMediaElement;
    const playback = new AudioPlayback();

    await playback.add(current);
    (playback as AudioPlayback & { setVolume?: (volume: number) => void }).setVolume?.(0.35);
    await playback.add(future);

    expect(current.volume).toBe(0.35);
    expect(future.volume).toBe(0.35);
  });

  it('reports a rejected media play attempt and recovers from a later user gesture', async () => {
    const play = vi.fn()
      .mockRejectedValueOnce(new DOMException('Blocked', 'NotAllowedError'))
      .mockResolvedValueOnce(undefined);
    const element = { play, remove: vi.fn() } as unknown as HTMLMediaElement;
    const playback = new AudioPlayback();
    const statuses: boolean[] = [];
    playback.subscribe((blocked) => statuses.push(blocked));

    await playback.add(element);
    expect(statuses.at(-1)).toBe(true);

    await playback.resume();
    expect(statuses.at(-1)).toBe(false);
  });

  it('recognizes a browser autoplay rejection from another JavaScript realm', async () => {
    const rejection = Object.assign(new Error('Blocked'), { name: 'NotAllowedError' });
    const element = { play: vi.fn().mockRejectedValue(rejection), remove: vi.fn() } as unknown as HTMLMediaElement;
    const playback = new AudioPlayback();
    const statuses: boolean[] = [];
    playback.subscribe((blocked) => statuses.push(blocked));

    await playback.add(element);

    expect(statuses.at(-1)).toBe(true);
  });

  it('stays blocked until every blocked remote element is released or recovers', async () => {
    const blocked = {
      play: vi.fn().mockRejectedValue(new DOMException('Blocked', 'NotAllowedError')),
      remove: vi.fn()
    } as unknown as HTMLMediaElement;
    const playing = {
      play: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn()
    } as unknown as HTMLMediaElement;
    const playback = new AudioPlayback();
    const statuses: boolean[] = [];
    playback.subscribe((status) => statuses.push(status));

    await playback.add(blocked);
    await playback.add(playing);
    expect(statuses.at(-1)).toBe(true);

    playback.remove(blocked);
    expect(statuses.at(-1)).toBe(false);
  });

  it('ignores a late autoplay rejection after playback ownership is cleared', async () => {
    let rejectPlay!: (reason: unknown) => void;
    const element = {
      play: vi.fn(() => new Promise<void>((_resolve, reject) => { rejectPlay = reject; })),
      remove: vi.fn()
    } as unknown as HTMLMediaElement;
    const playback = new AudioPlayback();
    const statuses: boolean[] = [];
    playback.subscribe((status) => statuses.push(status));
    const pendingAdd = playback.add(element);

    playback.clear();
    rejectPlay(new DOMException('Blocked late', 'NotAllowedError'));
    await pendingAdd;

    expect(statuses.at(-1)).toBe(false);
  });

  it('ignores an old rejection after the same element is removed and re-added', async () => {
    let rejectFirstPlay!: (reason: unknown) => void;
    const element = {
      play: vi.fn()
        .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectFirstPlay = reject; }))
        .mockResolvedValueOnce(undefined),
      remove: vi.fn()
    } as unknown as HTMLMediaElement;
    const playback = new AudioPlayback();
    const statuses: boolean[] = [];
    playback.subscribe((status) => statuses.push(status));
    const oldLifetime = playback.add(element);

    playback.remove(element);
    await playback.add(element);
    rejectFirstPlay(new DOMException('Old playback blocked', 'NotAllowedError'));
    await oldLifetime;

    expect(statuses.at(-1)).toBe(false);
  });
});
