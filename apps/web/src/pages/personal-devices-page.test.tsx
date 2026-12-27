import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClientHost } from '../client/host-bridge.js';
import { LanguageProvider } from '../i18n/i18n.js';
import { RemoteControlHost, type RemoteCaptureCursorEvent, type RemoteControlTransport, type RemoteCursorTransport } from '../meeting/remote-control-host.js';
import { RemoteControlViewer } from '../meeting/remote-control-viewer.js';
import { PersonalRemoteLog } from '../personal/personal-remote-log.js';
import { PersonalDevicesPage } from './personal-devices-page.js';

const remote = vi.hoisted(() => ({
  setVideoHeight: vi.fn(),
  switchToTurn: vi.fn(),
  turnSwitchState: 'available' as 'available' | 'switching' | 'failed' | 'pinned',
  controller: undefined as RemoteControlViewer | undefined,
  stream: {} as MediaStream,
  getVideoStatsSource: vi.fn(),
  lastLog: undefined as string | undefined,
  log: undefined as PersonalRemoteLog | undefined,
  readStats: vi.fn(() => ({
    mode: 'turn',
    snapshot: { receiver: { frameWidth: 1920, frameHeight: 1080, roundTripTimeMs: 15 } },
    actualVideo: { codec: 'H264', encoder: 'nvenc', mediaTransport: 'webrtc-rtp' }
  }))
}));

vi.mock('../account/account-context.js', () => ({ useAccount: () => ({ state: { kind: 'ready', account: { username: 'Owner' } } }) }));
vi.mock('../client/client-host.js', () => ({ useClientHost: () => ({ host: { platform: 'android' } }) }));
vi.mock('../personal/personal-devices-context.js', () => ({
  usePersonalDevices: () => ({
    directory: {}, snapshot: { devices: [],
      lastRemoteLog: remote.lastLog,
      sessionEnded: remote.lastLog ? 'unavailable' : undefined,
      active: remote.lastLog ? undefined : { role: 'viewer', peer: { id: 'pc', label: 'Office PC' }, log: remote.log, viewer: {
        stream: remote.stream, transport: 'turn', control: { phase: 'active' }, videoHeight: 1080, maxVideoHeight: 2160,
        controller: remote.controller, setVideoHeight: remote.setVideoHeight, getVideoStatsSource: remote.getVideoStatsSource,
        turnSwitchState: remote.turnSwitchState, switchToTurn: remote.switchToTurn
      } }
    }
  })
}));
vi.mock('../components/screen-stage.js', () => ({
  ScreenStage: ({ children, remoteControl }: { children: ReactNode; remoteControl?: { sessionHeader?: ReactNode; extraActions?: ReactNode } }) =>
    <section aria-label="Remote screen">{remoteControl?.sessionHeader}{remoteControl?.extraActions}{children}</section>
}));
vi.mock('../personal/use-personal-rtc-stats.js', () => ({ usePersonalRtcStats: remote.readStats }));

beforeEach(() => {
  remote.controller = new RemoteControlViewer();
  remote.lastLog = undefined;
  remote.turnSwitchState = 'available';
  remote.log = new PersonalRemoteLog('test-session', 'viewer', 'android');
  remote.log.record('session-start');
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function renderDevices() {
  return render(<LanguageProvider initialLocale="en"><MemoryRouter><PersonalDevicesPage /></MemoryRouter></LanguageProvider>);
}

it('shows connection and encoder statistics on demand and can request 2160p from the remote screen', () => {
  renderDevices();
  const stage = screen.getByRole('region', { name: 'Remote screen' });
  expect(stage).toContainElement(screen.getByRole('heading', { name: 'Office PC' }));
  expect(stage).toContainElement(screen.getByText('Connected through TURN'));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(remote.readStats).toHaveBeenLastCalledWith(false, remote.getVideoStatsSource);
  fireEvent.click(screen.getByRole('button', { name: 'Video quality and connection' }));
  expect(screen.getByRole('dialog')).toBeVisible();
  expect(remote.readStats).toHaveBeenLastCalledWith(true, remote.getVideoStatsSource);
  expect(screen.getByText('NVENC')).toBeVisible();
  const resolution = screen.getByRole('combobox', { name: 'Remote resolution' });
  expect(resolution).toHaveValue('1080');
  fireEvent.change(resolution, { target: { value: '2160' } });
  expect(remote.setVideoHeight).toHaveBeenCalledExactlyOnceWith(2160);
  fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
  expect(remote.readStats).toHaveBeenLastCalledWith(false, remote.getVideoStatsSource);
});

it('lets the viewer choose TURN from the active connection panel', () => {
  renderDevices();
  fireEvent.click(screen.getByRole('button', { name: 'Video quality and connection' }));
  fireEvent.click(screen.getByRole('button', { name: 'Switch to TURN relay' }));
  expect(remote.switchToTurn).toHaveBeenCalledTimes(1);
});

it('keeps the completed connection log accessible and copyable on the device list', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const { rerender } = renderDevices();

  fireEvent.click(screen.getByRole('button', { name: 'Video quality and connection' }));
  expect(screen.getByLabelText('Remote control log')).toHaveValue(remote.log!.toJson());

  remote.log!.record('session-ended', { reason: 'unavailable', detail: 'control-recovery-timeout' });
  remote.lastLog = remote.log!.toJson();
  rerender(<LanguageProvider initialLocale="en"><MemoryRouter><PersonalDevicesPage /></MemoryRouter></LanguageProvider>);
  expect(screen.getByRole('heading', { name: 'My devices' })).toBeVisible();
  fireEvent.click(screen.getByText('Remote control log'));
  expect(screen.getByLabelText('Remote control log')).toHaveValue(remote.lastLog);
  fireEvent.click(screen.getByRole('button', { name: 'Copy log' }));
  expect(await screen.findByText('Log copied.')).toBeVisible();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(remote.lastLog);
});

it('acknowledges a secure desktop cursor reset and restores the local cursor on the same grant', async () => {
  vi.useFakeTimers();
  const viewer = remote.controller!;
  const nativeHost = {
    request: async (method: string) => method === 'remoteControl.request' ? { allowed: true } : { ok: true },
    subscribe: () => () => undefined
  } as unknown as ClientHost;
  const transportLost = vi.fn();
  const host = new RemoteControlHost(() => nativeHost, () => 'Phone', true, transportLost);
  let receiveControl!: (message: unknown) => void;
  let receiveCursor!: (event: RemoteCaptureCursorEvent) => void;
  const channel = Object.assign(new EventTarget(), {
    readyState: 'open', bufferedAmount: 0, close() {},
    send(payload: string) { queueMicrotask(() => receiveControl(payload)); }
  });
  const requestMode = vi.fn<RemoteCursorTransport['requestMode']>().mockReturnValue(true);
  const abandon = vi.fn();
  const transport: RemoteControlTransport = {
    key: {}, available: () => true,
    send(message) {
      queueMicrotask(() => channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })));
      return true;
    },
    subscribe(receive) { receiveControl = receive; return () => undefined; },
    cursor: {
      requestMode, abandon,
      subscribe(receive) { receiveCursor = receive; return () => undefined; }
    }
  };
  const peer = Object.assign(new EventTarget(), { connectionState: 'connected' });
  const track = Object.assign(new EventTarget(), { readyState: 'live' }) as unknown as MediaStreamTrack;
  const detachViewer = viewer.attach(channel as unknown as RTCDataChannel, peer as unknown as RTCPeerConnection,
    () => remote.stream, { supportsLocalCursor: true });
  viewer.setSignalingAvailable(true);
  host.setSignalingAvailable(true);
  const detachHost = host.attachTransport('viewer', transport, track);
  const view = renderDevices();
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { viewer.request(); });
    expect(viewer.getSnapshot()?.phase).toBe('active');

    await act(async () => { viewer.observeVideoFrame(remote.stream, 100); });
    expect(requestMode).toHaveBeenLastCalledWith(false, 1);
    await act(async () => { receiveCursor({ type: 'cursor-mode-applied', showCursor: false, epoch: 1, shape: 'arrow', rtpTimestamp: 100 }); });
    expect(viewer.getCursorSnapshot()).toBe('arrow');

    await act(async () => { receiveCursor({ type: 'cursor-unavailable', epoch: 1 }); });
    expect(viewer.getCursorSnapshot()).toBe('video');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(requestMode).toHaveBeenLastCalledWith(true, 2);
    expect(host.getSnapshot()?.phase).toBe('active');
    expect(transportLost).not.toHaveBeenCalled();
    expect(abandon).not.toHaveBeenCalled();

    await act(async () => {
      receiveCursor({ type: 'cursor-mode-applied', showCursor: true, epoch: 2, rtpTimestamp: 200 });
      receiveCursor({ type: 'cursor-available', epoch: 2 });
    });
    expect(requestMode).toHaveBeenLastCalledWith(false, 3);
    await act(async () => { receiveCursor({ type: 'cursor-mode-applied', showCursor: false, epoch: 3, shape: 'hand', rtpTimestamp: 300 }); });
    expect(viewer.getCursorSnapshot()).toBe('video');
    await act(async () => { viewer.observeVideoFrame(remote.stream, 300); });
    expect(viewer.getCursorSnapshot()).toBe('hand');
    expect(viewer.getSnapshot()?.phase).toBe('active');
  } finally {
    view.unmount();
    detachHost();
    detachViewer();
  }
});
