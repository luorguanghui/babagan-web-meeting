import '@testing-library/jest-dom/vitest';
import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import * as clientHost from '../client/client-host.js';
import { RemoteControlViewer } from '../meeting/remote-control-viewer.js';
import { ScreenStage } from './screen-stage.js';
import { AndroidScreenPreview } from '../client/android-screen-preview.js';
import { NativeScreenPeer } from '../meeting/native-screen-peer.js';
import { panelCutouts, useNativeScreenSurface } from './native-screen-surface.js';

it.each(['fullscreen', 'viewport'])('excludes background chat and controls only during %s playback', async mode => {
  const setSurface = vi.fn();
  const peer = Object.assign(new EventTarget(), { setSurface, getStats: async () => new Map() }) as unknown as NativeScreenPeer;
  function Stage() {
    const video = useRef<HTMLVideoElement>(null);
    useNativeScreenSurface(peer, video, 1, () => {});
    return <main className="meeting-room" data-members-expanded>
      <section className="screen-stage">
        <video ref={video} />
        <div className="screen-viewer-controls">
          <button className="screen-stage-fullscreen-exit" />
          <div className="screen-viewer-request"><button /></div>
        </div>
      </section>
      <aside className="meeting-members-sidebar meeting-chat"><textarea defaultValue="draft" /></aside>
      <div className="meeting-quick-popover" />
    </main>;
  }
  const side = new DOMRect(2170, 103, 390, 1255);
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('video')) return new DOMRect(0, 0, 2560, 1440);
    if (this.matches('.screen-viewer-controls')) return new DOMRect(2506, 10, 44, 88);
    if (this.matches('button')) return new DOMRect(2506, 10, 44, 44);
    if (this.matches('aside')) return side;
    return new DOMRect(400, 600, 350, 300);
  });
  const view = render(<Stage />);
  const stage = view.container.querySelector('section')!;
  const last = () => setSurface.mock.calls.at(-1)?.[3];
  try {
    expect(last()).toHaveLength(3);
    const popover = view.container.querySelector<HTMLElement>('.meeting-quick-popover')!;
    const toggle = (active: boolean) => {
      if (mode === 'fullscreen') {
        Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: active ? stage : null });
        document.dispatchEvent(new Event('fullscreenchange'));
      } else stage.toggleAttribute('data-fullscreen', active);
    };
    toggle(true);
    await waitFor(() => expect(last()).toEqual([{ x: 2506, y: 10, width: 44, height: 88 }]));
    const tools = stage.querySelector<HTMLElement>('.screen-viewer-controls')!;
    tools.style.visibility = 'hidden';
    await waitFor(() => expect(last()).toEqual([]));
    tools.style.visibility = 'visible';
    toggle(false);
    await waitFor(() => expect(last()).toContainEqual({ x: 2170, y: 103, width: 390, height: 1255 }));
    expect(view.container.querySelector('textarea')).toHaveValue('draft');
    popover.style.setProperty('--meeting-panel-open', '.25');
    await waitFor(() => expect(last()).toContainEqual({ x: 400, y: 825, width: 350, height: 75 }));
    popover.className = 'meeting-stage-panel meeting-more-panel';
    popover.setAttribute('role', 'dialog');
    popover.style.setProperty('--meeting-panel-open', '.6');
    await waitFor(() => expect(last()).toContainEqual({ x: 400, y: 720, width: 350, height: 180 }));
    popover.className = 'meeting-quick-popover';
    popover.removeAttribute('role');
    popover.style.setProperty('--meeting-panel-open', '0');
    await waitFor(() => expect(last()).toHaveLength(2));
    // The strip at the bottom of the popup has not reached the video yet.
    view.container.querySelector('video')!.getBoundingClientRect = () => new DOMRect(0, 0, 2560, 720);
    popover.style.setProperty('--meeting-panel-open', '.25');
    await waitFor(() => expect(setSurface.mock.calls.at(-1)?.[2].height).toBe(720));
    expect(last()).toHaveLength(2);
  } finally {
    Reflect.deleteProperty(document, 'fullscreenElement');
    view.unmount();
    bounds.mockRestore();
  }
});

it.each(['windows', 'android'] as const)('hides the empty Cloudflare video behind the %s native surface, then restores browser video', platform => {
  vi.stubGlobal('MediaStream', class {});
  let receive!: (event: import('@meeting/contracts').ClientHostEvent) => void;
  const peer = new NativeScreenPeer({ platform, request: vi.fn().mockResolvedValue({}),
    subscribe: listener => { receive = listener; return () => {}; } }, [], 'all', 'cloudflare-sfu');
  const emit = (data: object) => receive({ v: 1, event: 'nativeReceiver.event', sessionId: peer.id, data });
  try {
    emit({ type: 'ready' });
    emit({ type: 'video', width: 1920, height: 1080 });
    const view = render(<ScreenStage stream={peer.stream} shareIdentity="first" />);
    const video = view.container.querySelector('video')!;
    expect(video.style.opacity).toBe('0');
    expect(video.poster).toMatch(/^data:image\/gif/);
    view.rerender(<ScreenStage />);
    view.rerender(<ScreenStage stream={makeStream()} shareIdentity="other" />);
    expect(view.container.querySelector('video')!.style.opacity).toBe('');
    view.unmount();
  } finally { peer.close(); vi.unstubAllGlobals(); }
});

it('keeps native video visible at rounded panel corners without gaps or overflowing the clip budget', () => {
  const rect = { x: 30, y: 45, width: 350, height: 220 };
  for (const slots of [5, 15, 32]) {
    const bands = panelCutouts(rect, 18, slots).sort((a, b) => a.y - b.y);
    expect(bands.length).toBeLessThanOrEqual(slots);
    expect(bands[0].x).toBeGreaterThan(rect.x);
    expect(bands.at(-1)?.x).toBe(bands[0].x);
    expect(bands.some(band => band.width === rect.width)).toBe(true);
    let next = rect.y;
    for (const band of bands) {
      expect(band.y).toBe(next);
      expect(band.height).toBeGreaterThan(0);
      next += band.height;
    }
    expect(next).toBe(rect.y + rect.height);
  }
  expect(panelCutouts(rect, 18, 1)).toEqual([rect]);
});

type AttachDetach = (element: HTMLMediaElement) => HTMLMediaElement;

interface FakeTrackLike {
  stream: unknown;
  attach: Mock<AttachDetach>;
  detach: Mock<AttachDetach>;
}

function makeStream(): MediaStream {
  return {} as unknown as MediaStream;
}

function makeTrack(): FakeTrackLike {
  const stream = { id: 'livekit-stream' };
  const attach = vi.fn<AttachDetach>((element) => {
    (element as unknown as { srcObject: unknown }).srcObject = stream;
    return element;
  });
  const detach = vi.fn<AttachDetach>((element) => {
    if ((element as unknown as { srcObject: unknown }).srcObject === stream) {
      (element as unknown as { srcObject: unknown }).srcObject = null;
    }
    return element;
  });
  return { stream, attach, detach };
}

it('uses the Android texture overlay only for its own stream and clears it when sharing stops', () => {
  const stream = makeStream();
  const request = vi.fn().mockResolvedValue({});
  const preview = new AndroidScreenPreview({ platform: 'android', request, subscribe: () => () => {} },
    'session', new AbortController().signal, { width: 1920, height: 1080 });
  preview.bind(stream);
  const bounds = vi.spyOn(HTMLVideoElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(12, 30, 320, 180));
  try {
    const { container, rerender } = render(<ScreenStage stream={stream} muted />);
    const video = getVisibleVideo(container);
    expect(video.srcObject).toBeNull();
    expect(video.closest('.screen-stage')).toHaveAttribute('data-native-playback');
    expect(request).toHaveBeenCalledWith('capture.sender', expect.objectContaining({
      command: { type: 'surface', rect: { x: 12, y: 30, width: 320, height: 180 }, holes: [] }
    }), expect.anything());
    expect(screen.getByText('1920 × 1080')).toBeInTheDocument();
    rerender(<ScreenStage />);
    expect(request).toHaveBeenLastCalledWith('capture.sender', expect.objectContaining({
      command: { type: 'surface', rect: null, holes: [] }
    }), expect.anything());
    const remote = makeStream();
    rerender(<ScreenStage stream={remote} />);
    expect(getVisibleVideo(container).srcObject).toBe(remote);
    expect(getVisibleVideo(container).closest('.screen-stage')).not.toHaveAttribute('data-native-playback');
  } finally { bounds.mockRestore(); }
});

it('keeps the same visible video when route improvement starts and ends', () => {
  const stream = makeStream();
  const { container, rerender } = render(<ScreenStage stream={stream} />);
  const video = getVisibleVideo(container);
  expect(screen.queryByText('Trying a better connection…')).not.toBeInTheDocument();
  rerender(<ScreenStage stream={stream} improvingRoute />);
  expect(screen.getByText('Trying a better connection…')).toHaveAttribute('role', 'status');
  expect(getVisibleVideo(container)).toBe(video);
  rerender(<ScreenStage stream={stream} />);
  expect(screen.queryByText('Trying a better connection…')).not.toBeInTheDocument();
  expect(getVisibleVideo(container)).toBe(video);
});

it('waits for a presented frame on an SFU handover and discards a callback after source replacement', () => {
  const stream = makeStream(), next = makeStream();
  const confirm = vi.fn();
  const { container, rerender } = render(<ScreenStage stream={stream} waitForVideoFrame onPlaybackConfirmed={confirm} />);
  const video = getVisibleVideo(container);
  const callbacks: VideoFrameRequestCallback[] = [];
  Object.defineProperties(video, {
    paused: { value: false }, readyState: { value: HTMLMediaElement.HAVE_CURRENT_DATA },
    requestVideoFrameCallback: { value: (fn: VideoFrameRequestCallback) => callbacks.push(fn) },
    cancelVideoFrameCallback: { value: vi.fn() }
  });
  fireEvent.loadedData(video);
  expect(confirm).not.toHaveBeenCalled();
  rerender(<ScreenStage stream={next} waitForVideoFrame onPlaybackConfirmed={confirm} />);
  callbacks[0](0, {} as VideoFrameCallbackMetadata);
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.loadedData(container.querySelector('video[data-stage-probe]')!);
  fireEvent.playing(video);
  callbacks.at(-1)!(1, {} as VideoFrameCallbackMetadata);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(next);
});

it('confirms remote playback only when the requested stream has a frame in the visible player', () => {
  const stream = makeStream();
  const confirm = vi.fn();
  const { container } = render(<ScreenStage stream={stream} onPlaybackConfirmed={confirm} />);
  const video = getVisibleVideo(container);
  Object.defineProperty(video, 'paused', { value: false });
  Object.defineProperty(video, 'readyState', { value: HTMLMediaElement.HAVE_METADATA, configurable: true });
  fireEvent.loadedMetadata(video);
  expect(confirm).not.toHaveBeenCalled();

  Object.defineProperty(video, 'readyState', { value: HTMLMediaElement.HAVE_CURRENT_DATA, configurable: true });
  video.srcObject = makeStream();
  fireEvent.loadedData(video);
  expect(confirm).not.toHaveBeenCalled();

  video.srcObject = stream;
  fireEvent.loadedData(video);
  fireEvent.playing(video);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(stream);
});

function makeVisibilityGatedTrack(): FakeTrackLike {
  const track = makeTrack();
  track.attach.mockImplementation((element) => {
    (element as unknown as { srcObject: unknown }).srcObject = track.stream;
    queueMicrotask(() => {
      if (!element.hidden) fireEvent(element, new Event('playing'));
    });
    return element;
  });
  return track;
}

/** Audio tracks join the element's existing stream; they must not replace srcObject. */
function makeAudioTrack() {
  return {
    attach: vi.fn<AttachDetach>((element) => element),
    detach: vi.fn<AttachDetach>((element) => element)
  };
}

function getVisibleVideo(container: HTMLElement): HTMLVideoElement {
  const video = container.querySelector<HTMLVideoElement>('video:not([data-stage-probe])');
  if (!video) throw new Error('no visible video in the stage');
  return video;
}

function getProbe(): HTMLVideoElement | null {
  return document.querySelector<HTMLVideoElement>('video[data-stage-probe]');
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('omits phone controls for a Windows browser with a touch screen', () => {
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  render(<ScreenStage stream={makeStream()} remoteControl={{ viewer: new RemoteControlViewer(), status: { phase: 'active' } }} />);
  expect(screen.queryByRole('application', { name: 'Touchpad' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Right click' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Scroll$/ })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Stop remote control' })).toBeInTheDocument();
});

it('starts phone device control on the touchpad, retaining the choice across fullscreen until a new grant', async () => {
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android Mobile');
  const viewer = new RemoteControlViewer();
  const stream = makeStream();
  const remoteControl = { viewer, status: { phase: 'active' }, defaultTouchMode: 'pointer', sessionHeader: <h1>Office PC</h1> } as const;
  try {
    const view = render(<ScreenStage stream={stream} />);
    const grant = () => view.rerender(<ScreenStage stream={stream} remoteControl={remoteControl} />);
    grant();
    const stage = screen.getByRole('region', { name: 'Shared screen stage' });
    expect(stage.previousElementSibling).toBe(screen.getByRole('heading', { name: 'Office PC' }));
    Object.assign(stage, { requestFullscreen: undefined, showPopover: vi.fn(), hidePopover: vi.fn() });
    const touchpadToggle = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remote control tools' }));
      return screen.getByRole('button', { name: 'Touchpad' });
    };
    expect(touchpadToggle()).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'View shared screen fullscreen' }));
    await waitFor(() => expect(stage).toHaveAttribute('data-fullscreen'));
    const toggle = touchpadToggle();
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Exit full screen' }));
    await waitFor(() => expect(stage).not.toHaveAttribute('data-fullscreen'));
    expect(touchpadToggle()).toHaveAttribute('aria-pressed', 'false');
    view.rerender(<ScreenStage stream={stream} />);
    grant();
    expect(touchpadToggle()).toHaveAttribute('aria-pressed', 'true');
  } finally { userAgent.mockRestore(); }
});

it('collapses the phone fullscreen tools and clears the ended notification', async () => {
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 16) Chrome/144.0.0.0 Mobile');
  const viewer = new RemoteControlViewer();
  const stream = makeStream();
  try {
    const view = render(<ScreenStage stream={stream} remoteControl={{ viewer, status: { phase: 'active', clipboard: true } }} />);
    const stage = screen.getByRole('region', { name: 'Shared screen stage' });
    Object.assign(stage, { requestFullscreen: undefined, showPopover: vi.fn(), hidePopover: vi.fn() });
    const enter = screen.getByRole('button', { name: 'View shared screen fullscreen' });
    const consoleTools = screen.getByRole('button', { name: 'Remote control tools' });
    fireEvent.click(consoleTools);
    const menu = screen.getByRole('group', { name: 'Remote control tools' });
    expect(screen.queryByRole('button', { name: 'Touchpad' })).toBeNull();
    expect(enter.parentElement).toBe(consoleTools.parentElement);
    expect(enter.parentElement).toBe(menu.parentElement);
    expect(menu.contains(enter)).toBe(false);
    fireEvent.click(enter);
    await waitFor(() => expect(stage).toHaveAttribute('data-fullscreen'));
    const tools = screen.getByRole('button', { name: 'Remote control tools' });
    expect(tools).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeVisible();
    expect(screen.getByRole('button', { name: /Middle mouse scrolling/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Keyboard' })).not.toBeInTheDocument();
    expect(tools).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Stop remote control' })).not.toBeInTheDocument();
    fireEvent.click(tools);
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keyboard' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Stop remote control' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Touchpad' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Touchpad' }));
    expect(tools).toHaveAttribute('aria-expanded', 'false');
    expect(tools).toHaveFocus();
    vi.useFakeTimers();
    view.rerender(<ScreenStage stream={stream} remoteControl={{ viewer, status: { phase: 'ready', reason: 'ended' } }} />);
    expect(screen.getByText('Remote control ended.')).toBeVisible();
    act(() => vi.advanceTimersByTime(3_000));
    expect(screen.queryByText('Remote control ended.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request remote control' })).toBeVisible();
  } finally {
    userAgent.mockRestore();
  }
});

it.each([false, true])('keeps continuous phone IME input when the host hides its pointer (fullscreen=%s)', async full => {
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android Mobile');
  const viewer = new RemoteControlViewer();
  const stream = makeStream();
  const sent: { type: string; id: string; event?: { kind: string; text?: string } }[] = [];
  const channel = Object.assign(new EventTarget(), {
    readyState: 'open', bufferedAmount: 0, send: (data: string) => sent.push(JSON.parse(data)), close() {}
  });
  const dispose = viewer.attach(channel as unknown as RTCDataChannel,
    Object.assign(new EventTarget(), { connectionState: 'connected' }) as RTCPeerConnection,
    () => stream, { initialAvailability: true });
  const receive = (message: unknown) => act(() => {
    channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  });
  viewer.setSignalingAvailable(true);
  viewer.request();
  const id = sent.at(-1)!.id;
  receive({ type: 'granted', id });
  try {
    const view = render(<ScreenStage stream={stream} remoteControl={{ viewer, status: { phase: 'active' } }} />);
    if (full) {
      const stage = screen.getByRole('region', { name: 'Shared screen stage' });
      Object.assign(stage, { requestFullscreen: undefined, showPopover: vi.fn(), hidePopover: vi.fn() });
      fireEvent.click(screen.getByRole('button', { name: 'View shared screen fullscreen' }));
      await waitFor(() => expect(stage).toHaveAttribute('data-fullscreen'));
      fireEvent.click(screen.getByRole('button', { name: 'Remote control tools' }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard' }));
    const editor = view.container.querySelector('textarea')!;
    expect(editor).toHaveFocus();
    fireEvent.change(editor, { target: { value: '\u200Ba' } });
    receive({ type: 'cursor-hint', id, cursorType: -1, shape: 'hidden', x: 32_768, y: 32_768, locked: true });
    expect(view.container.querySelector('textarea')).toBe(editor);
    expect(editor).toHaveFocus();
    fireEvent.compositionStart(editor);
    fireEvent.change(editor, { target: { value: '\u200B你好' } });
    fireEvent.compositionEnd(editor);
    fireEvent.change(editor, { target: { value: '\u200B!' } });
    expect(editor).toHaveFocus();
    expect(sent.flatMap(packet => packet.type === 'input' && packet.event?.kind === 'text' ? [packet.event.text] : []))
      .toEqual(['a', '你好', '!']);
    act(() => viewer.setGameCursorOnly(true));
    expect(editor).not.toBeInTheDocument();
  } finally {
    dispose();
    userAgent.mockRestore();
  }
});

it('opens the phone input panel only for the current granted tap and keeps manual IME focus available', () => {
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android Mobile');
  const viewport = Object.assign(new EventTarget(), { width: 400, height: 500, scale: 1, offsetTop: 0 });
  vi.stubGlobal('visualViewport', viewport);
  const viewer = new RemoteControlViewer();
  const stream = makeStream();
  const sent: { type: string; id: string; sequence?: number }[] = [];
  const channel = Object.assign(new EventTarget(), {
    readyState: 'open', bufferedAmount: 0, send: (text: string) => sent.push(JSON.parse(text)), close() {}
  });
  const connection = Object.assign(new EventTarget(), { connectionState: 'connected' });
  const dispose = viewer.attach(channel as unknown as RTCDataChannel, connection as unknown as RTCPeerConnection,
    () => stream, { initialAvailability: true });
  const receive = (message: unknown) => act(() => {
    channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  });
  viewer.setSignalingAvailable(true);
  viewer.request();
  const id = sent.at(-1)!.id;
  receive({ type: 'granted', id });
  try {
    const view = render(<ScreenStage stream={stream} remoteControl={{ viewer, status: { phase: 'active' } }} />);
    const stage = screen.getByRole('region', { name: 'Shared screen stage' });
    const video = getVisibleVideo(view.container);
    Object.defineProperties(video, {
      readyState: { value: HTMLMediaElement.HAVE_CURRENT_DATA }, paused: { value: false },
      videoWidth: { value: 1920 }, videoHeight: { value: 1080 }
    });
    vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 400));
    vi.spyOn(video.parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 400));
    const pad = screen.getByRole('application', { name: 'Touchpad' });
    const tap = () => {
      for (const phase of ['down', 'up']) fireEvent(pad, Object.assign(
        new MouseEvent(`pointer${phase}`, { bubbles: true, clientX: 50, clientY: 50 }),
        { pointerId: 1, isPrimary: true, pointerType: 'touch' }
      ));
    };
    tap();
    const probe = sent.at(-1)!;
    expect(probe).toEqual({ type: 'text-focus-probe', id, sequence: 2 });
    receive({ type: 'text-focus', id, sequence: 1, x: 32_768, y: 32_768 });
    expect(screen.queryByRole('textbox')).toBeNull();
    receive({ type: 'text-focus', id, sequence: 2, x: 32_768, y: 65_535 });
    const text = screen.getByRole('textbox');
    expect(text).not.toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard' }));
    expect(text).toHaveFocus();
    vi.spyOn(text.closest('form')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 170, 400, 64));
    viewport.height = 240;
    act(() => { viewport.dispatchEvent(new Event('resize')); });
    expect(stage.style.getPropertyValue('--remote-ime-inset')).toBe('160px');
    expect(stage.style.getPropertyValue('--remote-ime-pan')).toBe('-166.5px');
    viewport.height = 500;
    act(() => { viewport.dispatchEvent(new Event('resize')); });
    expect(stage.style.getPropertyValue('--remote-ime-pan')).toBe('0px');
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(text).not.toBeInTheDocument();
    act(() => viewer.setGameCursorOnly(true));
    tap();
    expect(sent.at(-1)?.type).toBe('input');
    expect(screen.queryByRole('textbox')).toBeNull();

    // Synchronous 0 ms auto-IME trigger when host cursor-hint is already IDC_IBEAM (32513).
    act(() => viewer.setGameCursorOnly(false));
    receive({ type: 'cursor-hint', id, cursorType: 32_513, shape: 'text', x: 32_768, y: 65_535 });
    // Hovering IDC_IBEAM alone must never pop up the keyboard.
    expect(screen.queryByRole('textbox')).toBeNull();
    // Single tap on IDC_IBEAM immediately opens and focuses the live IME synchronously (0 ms, no RTT wait).
    tap();
    const liveInput = screen.getByRole('textbox');
    expect(liveInput).toHaveFocus();
  } finally {
    dispose();
    userAgent.mockRestore();
  }
});

it.each(['windows', 'browser'])('hides all active desktop fullscreen controls on %s and handles Escape locally', async platform => {
  const host = vi.spyOn(clientHost, 'getClientHost').mockReturnValue(platform === 'windows'
    ? { platform } as ReturnType<typeof clientHost.getClientHost> : undefined);
  try {
    const viewer = new RemoteControlViewer();
    const send = vi.spyOn(viewer, 'sendInput').mockReturnValue(true);
    render(<ScreenStage stream={makeStream()} improvingRoute remoteControl={{ viewer, status: { phase: 'active', clipboard: true },
      sessionHeader: <h1>Office PC</h1>,
      extraActions: <button type="button">Video settings</button> }}><div role="dialog" aria-label="Video diagnostics" /></ScreenStage>);
    const stage = screen.getByRole('region', { name: 'Shared screen stage' });
    const header = screen.getByRole('heading', { name: 'Office PC' }).closest('header');
    const route = () => screen.getByText('Trying a better connection…');
    expect(header).toContainElement(route());
    const surface = stage.querySelector('.remote-control-surface');
    expect(surface).not.toBeNull();
    Object.assign(stage, { requestFullscreen: undefined, showPopover: vi.fn(), hidePopover: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'View shared screen fullscreen' }));
    await waitFor(() => expect(stage).toHaveAttribute('data-fullscreen'));
    expect(stage.querySelector('button')).toBeNull();
    expect(header).not.toBeVisible();
    expect(route()).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Video diagnostics' })).not.toBeInTheDocument();
    expect(stage.querySelector('.remote-control-surface')).toBe(surface);
    expect(surface).toHaveFocus();
    fireEvent.keyDown(surface!, { code: 'KeyA', key: 'a' });
    fireEvent.keyUp(surface!, { code: 'KeyA', key: 'a' });
    fireEvent.keyDown(surface!, { code: 'Escape', key: 'Escape' });
    expect(send.mock.calls.map(([input]) => input)).toEqual([
      { kind: 'key', code: 'KeyA', down: true }, { kind: 'key', code: 'KeyA', down: false }
    ]);
    expect(stage).not.toHaveAttribute('data-fullscreen');
    expect(header).toContainElement(route());
    expect(header).toBeVisible();
    expect(screen.getByRole('button', { name: 'Clipboard' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Stop remote control' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Video settings' })).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Video diagnostics' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'View shared screen fullscreen' })).toHaveFocus();
  } finally {
    host.mockRestore();
  }
});

it.each(['Android Mobile', 'Windows NT'])('retracts viewer tools on %s without triggering a request and keeps cancel available', async agent => {
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
  const viewer = new RemoteControlViewer();
  const request = vi.spyOn(viewer, 'request');
  const stream = makeStream();
  const renderStage = (phase: 'ready' | 'requesting') => <ScreenStage stream={stream} remoteControl={{ viewer, status: { phase } }} />;
  try {
    const view = render(renderStage('ready'));
    const stage = screen.getByRole('region', { name: 'Shared screen stage' });
    const video = stage.querySelector('video')!;
    Object.assign(stage, { requestFullscreen: undefined, showPopover: vi.fn(), hidePopover: vi.fn() });
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'View shared screen fullscreen' })); });
    const tools = stage.querySelector('.screen-viewer-controls');
    expect(tools).toContainElement(screen.getByRole('button', { name: 'Exit full screen' }));
    expect(tools).toContainElement(screen.getByRole('button', { name: 'Request remote control' }));
    act(() => vi.advanceTimersByTime(4000));
    expect(tools).toHaveAttribute('data-state', 'idle');
    fireEvent.click(video);
    expect(tools).toHaveAttribute('data-state', 'open');
    expect(request).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(4000));
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(tools).toHaveAttribute('data-state', 'open');
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toHaveFocus();
    view.rerender(renderStage('requesting'));
    act(() => vi.advanceTimersByTime(6000));
    expect(tools).toHaveAttribute('data-state', 'open');
    expect(tools).toContainElement(screen.getByRole('button', { name: 'Cancel request' }));
    expect(stage.querySelector('video')).toBe(video);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(stage).not.toHaveAttribute('data-fullscreen');
  } finally { userAgent.mockRestore(); }
});

it('offers a floating request in fullscreen and restores the normal controls on exit', async () => {
  const viewer = new RemoteControlViewer();
  const request = vi.spyOn(viewer, 'request');
  render(<ScreenStage stream={makeStream()} remoteControl={{ viewer, status: { phase: 'ready' } }} />);
  const stage = screen.getByRole('region', { name: 'Shared screen stage' });
  Object.assign(stage, { requestFullscreen: undefined, showPopover: vi.fn(), hidePopover: vi.fn() });
  expect(screen.getByRole('button', { name: 'Request remote control' }).closest('.remote-control-bar')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'View shared screen fullscreen' }));
  const exit = await screen.findByRole('button', { name: 'Exit full screen' });
  const floatingRequest = screen.getByRole('button', { name: 'Request remote control' });
  expect(floatingRequest.closest('.remote-control-bar')).toBeNull();
  fireEvent.click(floatingRequest);
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(exit);
  expect(screen.getByRole('button', { name: 'Request remote control' }).closest('.remote-control-bar')).not.toBeNull();
});

describe('screen stage dual-source rendering', () => {
  it('picks up late shared audio on a manually assembled stream without replacing the video', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    class Assembled extends EventTarget {
      constructor(readonly tracks: MediaStreamTrack[] = []) { super(); }
      getAudioTracks() { return this.tracks.slice(); }
    }
    vi.stubGlobal('MediaStream', Assembled);
    const stream = new Assembled();
    const { container } = render(<ScreenStage stream={stream as unknown as MediaStream} independentAudio muted={false} />);
    const video = getVisibleVideo(container);
    const sound = container.querySelector('audio')!;
    stream.tracks.push({ kind: 'audio' } as MediaStreamTrack);
    stream.dispatchEvent(new Event('babagan-screen-tracks'));
    expect((sound.srcObject as MediaStream)?.getAudioTracks()).toEqual(stream.tracks);
    stream.tracks.length = 0;
    stream.dispatchEvent(new Event('babagan-screen-tracks'));
    expect(sound.srcObject).toBeNull();
    expect(getVisibleVideo(container)).toBe(video);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it('keeps receiver audio on its own player when background video is paused', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const track = makeTrack();
    const audioTrack = makeAudioTrack();
    const { container, unmount } = render(<ScreenStage track={track} audioTrack={audioTrack} independentAudio muted={false} sharedAudioVolume={0.4} />);
    const video = getVisibleVideo(container);
    const audio = container.querySelector('audio');
    expect(audio).not.toBeNull();
    expect(audioTrack.attach).toHaveBeenCalledWith(audio);
    expect(audioTrack.attach).not.toHaveBeenCalledWith(video);
    expect(video.muted).toBe(true);
    expect(audio!.volume).toBe(0.4);
    fireEvent(video, new Event('pause'));
    fireEvent(document, new Event('visibilitychange'));
    expect(audioTrack.detach).not.toHaveBeenCalled();
    unmount();
    expect(audioTrack.detach).toHaveBeenCalledWith(audio);
    play.mockRestore();
  });
  it('removes stale audio and enforces muted video across SDK-mutated transport handovers', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const first = makeStream(), second = makeStream();
    const track = makeTrack();
    track.attach.mockImplementation(element => {
      if (!element.srcObject) element.srcObject = track.stream as MediaStream;
      // Mirrors SDK attachment changing the video element outside React.
      element.muted = false;
      return element;
    });
    const audio=makeAudioTrack();
    const view=render(<ScreenStage stream={first} muted={false} independentAudio />);
    const video=getVisibleVideo(view.container);
    view.rerender(<ScreenStage track={track} audioTrack={audio} muted={false} independentAudio />);
    fireEvent(getProbe()!,new Event('loadeddata'));
    expect(video.srcObject).toBe(track.stream);
    expect(video.muted).toBe(true);
    expect(audio.attach).not.toHaveBeenCalledWith(video);
    view.rerender(<ScreenStage stream={second} muted={false} independentAudio />);
    fireEvent(getProbe()!,new Event('loadeddata'));
    expect(video.muted).toBe(true);
    vi.restoreAllMocks();
  });
  it('retains matching screen sound until the foreground replacement has decoded video', () => {
    vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue();
    const first=makeTrack(),second=makeTrack(),audio1=makeAudioTrack(),audio2=makeAudioTrack();
    const view=render(<ScreenStage track={first} audioTrack={audio1} independentAudio muted={false} />);
    const audio=view.container.querySelector('audio');
    view.rerender(<ScreenStage track={second} audioTrack={audio2} independentAudio muted={false} />);
    const probe=getProbe()!;
    fireEvent(probe,new Event('loadedmetadata'));
    expect(audio1.detach).not.toHaveBeenCalled();
    expect(audio2.attach).not.toHaveBeenCalled();
    fireEvent(probe,new Event('loadeddata'));
    expect(audio1.detach).toHaveBeenCalledWith(audio);
    expect(audio2.attach).toHaveBeenCalledWith(audio);
    expect(getVisibleVideo(view.container).srcObject).toBe(second.stream);
    vi.restoreAllMocks();
  });
  it('switches audio to the new transport without waiting for suspended background video', () => {
    vi.spyOn(document,'hidden','get').mockReturnValue(true);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const first=makeTrack(),second=makeTrack(),audio1=makeAudioTrack(),audio2=makeAudioTrack();
    const view=render(<ScreenStage track={first} audioTrack={audio1} muted={false} independentAudio />);
    const video=getVisibleVideo(view.container),audio=view.container.querySelector('audio');
    view.rerender(<ScreenStage track={second} audioTrack={audio2} muted={false} independentAudio />);
    expect(video.srcObject).toBe(first.stream);
    expect(getProbe()).not.toBeNull();
    expect(audio1.detach).toHaveBeenCalledWith(audio);
    expect(audio2.attach).toHaveBeenCalledWith(audio);
    expect(audio2.attach).not.toHaveBeenCalledWith(video);
    vi.restoreAllMocks();
  });
  it('renders a P2P stream directly when no source was shown before', () => {
    const stream = makeStream();
    const { container } = render(<ScreenStage stream={stream} />);

    expect(getVisibleVideo(container).srcObject).toBe(stream);
  });

  it('attaches a LiveKit track (and its audio) directly when no source was shown before', () => {
    const track = makeTrack();
    const audio = makeAudioTrack();
    const { container } = render(<ScreenStage track={track} audioTrack={audio} />);
    const video = getVisibleVideo(container);

    expect(track.attach).toHaveBeenCalledWith(video);
    expect(audio.attach).toHaveBeenCalledWith(video);
    expect(video.srcObject).toBe(track.stream);
  });

  it('keeps the previous stream visible until the new LiveKit track renders its first frame', () => {
    const stream = makeStream();
    const track = makeTrack();
    const { container, rerender } = render(<ScreenStage stream={stream} />);
    const video = getVisibleVideo(container);

    rerender(<ScreenStage track={track} />);

    // The old stream stays on the visible video; the track is staged on a transparent probe.
    expect(video.srcObject).toBe(stream);
    const probe = getProbe();
    expect(probe).not.toBeNull();
    expect(track.attach).toHaveBeenCalledTimes(1);
    expect(track.attach).toHaveBeenCalledWith(probe);
    expect(track.attach).not.toHaveBeenCalledWith(video);

    // First frame on the probe commits the switch.
    fireEvent(probe!, new Event('loadedmetadata'));

    expect(track.attach).toHaveBeenCalledTimes(2);
    expect(track.attach).toHaveBeenLastCalledWith(video);
    expect(video.srcObject).toBe(track.stream);
    expect(track.detach).toHaveBeenCalledWith(probe);
    expect(getProbe()).toBeNull();
  });

  it('lets a visibility-gated LiveKit track render while preserving the previous stream', async () => {
    const stream = makeStream();
    const track = makeVisibilityGatedTrack();
    const { container, rerender } = render(<ScreenStage stream={stream} />);
    const video = getVisibleVideo(container);

    rerender(<ScreenStage track={track} />);

    expect(video.srcObject).toBe(stream);
    await waitFor(() => expect(video.srcObject).toBe(track.stream));
    expect(getProbe()).toBeNull();
  });

  it('keeps the previous LiveKit track visible until the new P2P stream renders its first frame', () => {
    const track = makeTrack();
    const { container, rerender } = render(<ScreenStage track={track} />);
    const video = getVisibleVideo(container);
    const stream = makeStream();

    rerender(<ScreenStage stream={stream} />);

    expect(video.srcObject).toBe(track.stream);
    const probe = getProbe();
    expect(probe).not.toBeNull();
    expect(probe!.srcObject).toBe(stream);

    // First frame can arrive via `playing` too.
    fireEvent(probe!, new Event('playing'));

    expect(video.srcObject).toBe(stream);
    expect(track.detach).toHaveBeenCalledWith(video);
    expect(getProbe()).toBeNull();
  });

  it('applies audio-only changes on the same LiveKit track immediately', () => {
    const track = makeTrack();
    const audio1 = makeAudioTrack();
    const audio2 = makeAudioTrack();
    const { container, rerender } = render(<ScreenStage track={track} audioTrack={audio1} />);
    const video = getVisibleVideo(container);

    rerender(<ScreenStage track={track} audioTrack={audio2} />);

    expect(audio2.attach).toHaveBeenCalledWith(video);
    expect(audio1.detach).toHaveBeenCalledWith(video);
    expect(video.srcObject).toBe(track.stream);
    expect(getProbe()).toBeNull();
  });

  it('clears the stage immediately when the share ends (stream -> none)', () => {
    const stream = makeStream();
    const { container, rerender } = render(<ScreenStage stream={stream} />);
    const video = getVisibleVideo(container);

    rerender(<ScreenStage />);

    expect(video.srcObject).toBeNull();
    expect(getProbe()).toBeNull();
  });

  it('clears the stage and detaches the track when the share ends (track -> none)', () => {
    const track = makeTrack();
    const audio = makeAudioTrack();
    const { container, rerender } = render(<ScreenStage track={track} audioTrack={audio} />);
    const video = getVisibleVideo(container);

    rerender(<ScreenStage />);

    expect(audio.detach).toHaveBeenCalledWith(video);
    expect(track.detach).toHaveBeenCalledWith(video);
    expect(video.srcObject).toBeNull();
  });

  it('shows the empty state when there is no source', () => {
    const { container } = render(<ScreenStage />);

    expect(container.querySelector('video')).toBeNull();
    expect(container.querySelector('.screen-stage-empty')).not.toBeNull();
  });

  it('keeps the old source visible when the new source never renders a frame', () => {
    const stream = makeStream();
    const track = makeTrack();
    const { container, rerender } = render(<ScreenStage stream={stream} />);
    const video = getVisibleVideo(container);

    rerender(<ScreenStage track={track} />);

    // No first frame on the probe: the previous stream stays visible.
    expect(video.srcObject).toBe(stream);
    expect(track.attach).toHaveBeenCalledTimes(1);
    expect(track.attach).not.toHaveBeenCalledWith(video);
  });

  it('forces a stalled LiveKit handover onto the visible stage after ten seconds', () => {
    vi.useFakeTimers();
    const stream = makeStream();
    const track = makeTrack();
    const onSourceReady = vi.fn();
    const { container, rerender } = render(<ScreenStage stream={stream} onSourceReady={onSourceReady} />);
    const video = getVisibleVideo(container);

    rerender(<ScreenStage track={track} onSourceReady={onSourceReady} />);
    act(() => { vi.advanceTimersByTime(9_999); });
    expect(video.srcObject).toBe(stream);
    expect(onSourceReady).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(1); });
    expect(video.srcObject).toBe(track.stream);
    expect(getProbe()).toBeNull();
    expect(onSourceReady).toHaveBeenCalledOnce();
  });

  it('respects an explicit muted prop for remote P2P audio', () => {
    const stream = makeStream();
    const { container } = render(<ScreenStage stream={stream} muted={false} />);
    const video = getVisibleVideo(container);

    expect(video.muted).toBe(false);
  });

  it.each([
    [1920, 1080, '1.7777777777777777', 'landscape'],
    [1920, 1200, '1.6', 'landscape'],
    [1024, 768, '1.3333333333333333', 'landscape'],
    [1080, 1920, '0.5625', 'portrait']
  ] as const)('uses source metadata %sx%s for the stage ratio', (width, height, ratio, orientation) => {
    const { container } = render(<ScreenStage stream={makeStream()} muted={false} />);
    const video = getVisibleVideo(container);
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: width });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: height });

    fireEvent.loadedMetadata(video);

    const stage = screen.getByRole('region', { name: 'Shared screen stage' });
    expect(stage).toHaveStyle(`--stage-aspect-ratio: ${ratio}`);
    expect(stage).toHaveAttribute('data-orientation', orientation);
    expect(video).toHaveStyle({ objectFit: 'contain' });
  });

  it('resets the preferred stage ratio after a share ends', () => {
    const rendered = render(<ScreenStage stream={makeStream()} muted={false} />);
    const video = getVisibleVideo(rendered.container);
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1080 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1920 });
    fireEvent.loadedMetadata(video);
    expect(screen.getByRole('region', { name: 'Shared screen stage' })).toHaveAttribute('data-orientation', 'portrait');

    rendered.rerender(<ScreenStage />);
    rendered.rerender(<ScreenStage stream={makeStream()} muted={false} />);

    expect(screen.getByRole('region', { name: 'Shared screen stage' })).toHaveStyle('--stage-aspect-ratio: 1.7777777777777777');
  });

  it('uses native shared-audio volume for live changes without WebAudio', () => {
    const stream = makeStream();
    const audioContext = vi.fn(function () { return {}; });
    vi.stubGlobal('AudioContext', audioContext);
    const { container, rerender } = render(
      <ScreenStage stream={stream} muted={false} sharedAudioVolume={1} />
    );
    const video = getVisibleVideo(container);
    expect(video.volume).toBe(1);

    rerender(<ScreenStage stream={stream} muted={false} sharedAudioVolume={0.4} />);
    expect(video.volume).toBe(0.4);
    expect(audioContext).not.toHaveBeenCalled();
  });

  it('keeps the selected native volume through a stream-to-track handover', () => {
    const stream = makeStream();
    const track = makeTrack();
    const { container, rerender } = render(
      <ScreenStage stream={stream} muted={false} sharedAudioVolume={0.4} />
    );
    const video = getVisibleVideo(container);

    rerender(<ScreenStage track={track} muted={false} sharedAudioVolume={0.4} />);
    fireEvent(getProbe()!, new Event('loadedmetadata'));

    expect(getVisibleVideo(container)).toBe(video);
    expect(video.volume).toBe(0.4);
  });

  it('fully mutes shared audio at zero percent', () => {
    const { container } = render(
      <ScreenStage stream={makeStream()} muted={false} sharedAudioVolume={0} />
    );

    expect(getVisibleVideo(container).volume).toBe(0);
  });

  it('applies a stored receive volume when an empty stage starts showing a remote share', () => {
    const rendered = render(<ScreenStage sharedAudioVolume={0.4} />);

    rendered.rerender(
      <ScreenStage stream={makeStream()} muted={false} sharedAudioVolume={0.4} />
    );

    expect(getVisibleVideo(rendered.container).volume).toBe(0.4);
  });

  it('keeps the local stream preview muted regardless of the stored receive volume', () => {
    const { container } = render(
      <ScreenStage stream={makeStream()} sharedAudioVolume={0.4} />
    );

    expect(getVisibleVideo(container).muted).toBe(true);
  });
});
