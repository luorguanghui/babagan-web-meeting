import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemoteControlViewer } from '../meeting/remote-control-viewer.js';
import { RemoteControlBar, useRemoteControlInput, useRemoteCursorResetAck, type RemoteTouchMode } from './remote-control.js';

// jsdom does not implement the browser dialog top layer.
function mockNativeDialog() {
  const proto = HTMLDialogElement.prototype;
  const showModal = Object.getOwnPropertyDescriptor(proto, 'showModal');
  const close = Object.getOwnPropertyDescriptor(proto, 'close');
  Object.defineProperties(proto, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; this.querySelector('button')?.focus(); } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } }
  });
  return () => {
    if (showModal) Object.defineProperty(proto, 'showModal', showModal);
    else Reflect.deleteProperty(proto, 'showModal');
    if (close) Object.defineProperty(proto, 'close', close);
    else Reflect.deleteProperty(proto, 'close');
  };
}

function setup(fullscreen = false, configure?: (video: HTMLVideoElement, viewer: RemoteControlViewer) => void, touchControls = true,
  nativeSize?: { width: number; height: number }) {
  const video = document.createElement('video');
  Object.defineProperties(video, {
    readyState: { value: nativeSize ? HTMLMediaElement.HAVE_NOTHING : HTMLMediaElement.HAVE_CURRENT_DATA },
    paused: { value: !!nativeSize },
    videoWidth: { value: nativeSize ? 0 : 1920 },
    videoHeight: { value: nativeSize ? 0 : 1080 }
  });
  const bounds = vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 20, 400, 300));
  const viewer = new RemoteControlViewer();
  configure?.(video, viewer);
  const send = vi.spyOn(viewer, 'sendInput').mockReturnValue(true);
  const props = { videoRef: { current: video }, viewer, onReleaseFocus: vi.fn() };
  function Input({ touchMode, fullscreen, showInput = true }: { touchMode: RemoteTouchMode; fullscreen: boolean; showInput?: boolean }) {
    useRemoteCursorResetAck(viewer);
    const input = useRemoteControlInput({ ...props, viewer: showInput ? viewer : undefined, touchMode, fullscreen, touchControls, nativeSize });
    return <>{input.screen}{input.touchpad}{input.wheel}</>;
  }
  const view = render(<Input touchMode="pointer" fullscreen={fullscreen} />);
  const surface = screen.getByRole('application', { name: /^Remote desktop/ });
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 10, 420, 320));
  fireEvent(window, new Event('resize'));

  type PointerPhase = 'down' | 'move' | 'up' | 'cancel';
  const pointer = (phase: PointerPhase, clientX: number, clientY: number, target: HTMLElement, pointerType: 'touch' | 'mouse', pointerId = 1) => {
    const event = new MouseEvent(`pointer${phase}`, { bubbles: true, clientX, clientY });
    fireEvent(target, Object.assign(event, { isPrimary: pointerId === 1, pointerId, pointerType }));
  };
  return {
    bounds, video,
    surface,
    finger: (id: number, phase: PointerPhase, x: number, y: number, target = surface) =>
      pointer(phase, x, y, target, 'touch', id),
    touch: (phase: PointerPhase, x: number, y: number, target = screen.queryByRole('application', { name: 'Touchpad' }) ?? surface) =>
      pointer(phase, x, y, target, 'touch'),
    mouse: (phase: PointerPhase, x: number, y: number) => pointer(phase, x, y, surface, 'mouse'),
    rejectNextInput: () => { send.mockReturnValueOnce(false); },
    inputs: () => send.mock.calls.map(([input]) => input),
    setMode: (touchMode: RemoteTouchMode) => view.rerender(<Input touchMode={touchMode} fullscreen={fullscreen} />),
    setFullscreen: (enabled: boolean) => view.rerender(<Input touchMode="pointer" fullscreen={enabled} />),
    hideOverlay: () => view.rerender(<Input touchMode="pointer" fullscreen={fullscreen} showInput={false} />)
  };
}

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

const center = { x: 32_768, y: 32_768 };
const click = (button: 0 | 2, point = center) => [
  { kind: 'button', ...point, button, down: true },
  { kind: 'button', ...point, button, down: false }
];

const directCursor = (surface: HTMLElement) => surface.style.getPropertyValue('--remote-control-direct-cursor');

it('keeps direct mouse input available on a PC without a separate touchpad', () => {
  const { mouse, inputs } = setup(false, undefined, false);
  try {
    expect(screen.queryByRole('application', { name: 'Touchpad' })).toBeNull();
    mouse('down', 160, 170);
    mouse('up', 160, 170);
    expect(inputs()).toEqual(click(0, { x: 16_384, y: 32_768 }));
  } finally {
    cleanup();
  }
});

describe('remote touchpad', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] }));
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('forwards all sixty mouse positions during a one-second title-bar drag', () => {
    const { mouse, inputs } = setup(false, undefined, false, { width: 1920, height: 1080 });
    mouse('down', 160, 170);
    for (let index = 0; index < 60; index++) {
      mouse('move', 161 + index, 170);
      advance(index % 3 === 0 ? 16 : 17);
    }
    mouse('up', 220, 170);
    const positions = inputs().flatMap(event => event.kind === 'move' ? [event.x] : []);
    expect(new Set(positions).size).toBe(60);
    expect(inputs().at(-1)).toMatchObject({ kind: 'button', button: 0, down: false, x: positions.at(-1) });
  });

  it('maps remote mouse clicks from the native frame size before the browser has video pixels', () => {
    const input = setup(false, undefined, false, { width: 1920, height: 1080 });
    input.mouse('down', 260, 170);
    input.mouse('up', 260, 170);
    expect(input.inputs()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'button', down: true, x: 32768, y: 32768 }),
      expect.objectContaining({ kind: 'button', down: false, x: 32768, y: 32768 })
    ]));
  });

  it('uses the cursor for windowed touchpad taps until switched to direct touch', () => {
    const { surface, touch, inputs, setMode } = setup();
    touch('down', 160, 170, surface);
    touch('up', 160, 170, surface);
    expect(inputs()).toEqual(click(0));
    setMode('direct');
    touch('down', 160, 170, surface);
    touch('up', 160, 170, surface);
    const point = { x: 16_384, y: 32_768 };
    expect(inputs().slice(-3)).toEqual([{ kind: 'move', ...point }, ...click(0, point)]);
    touch('down', 40, 500);
    touch('up', 40, 500);
    expect(inputs().slice(-2)).toEqual(click(0, point));
  });

  it('starts the touchpad at the last mouse click', () => {
    const { mouse, touch, inputs, surface } = setup();
    mouse('down', 160, 170);
    mouse('up', 160, 170);
    touch('down', 40, 500);
    const marker = surface.querySelector<HTMLElement>('.remote-control-cursor');
    expect(Number.parseFloat(marker?.style.transform.slice('translate('.length) ?? '')).toBeCloseTo(110);
    touch('up', 40, 500);
    const point = { x: 16_384, y: 32_768 };
    expect(inputs()).toEqual([...click(0, point), ...click(0, point)]);
  });

  it('switches from the touch marker to the mouse on letterboxed hover without forwarding a move', () => {
    const { mouse, touch, inputs, surface } = setup();
    touch('down', 40, 500);
    touch('up', 40, 500);
    const marker = surface.querySelector<HTMLElement>('.remote-control-cursor');
    expect(surface.dataset.pointer).toBe('touch');
    expect(marker?.hidden).toBe(false);
    mouse('move', 160, 50);
    expect(surface.dataset.pointer).toBe('direct');
    expect(marker?.hidden).toBe(true);
    expect(inputs()).toEqual(click(0));
  });

  it.each(['arrow', 'text', 'ew-resize', 'ns-resize', 'nwse-resize', 'nesw-resize'] as const)(
    'uses a closed silhouette and separate hotspot for %s in touch mode', shape => {
      const { touch, surface } = setup(false, (_video, viewer) => {
        vi.spyOn(viewer, 'getCursorSnapshot').mockReturnValue(shape);
      });
      touch('down', 40, 500);
      const icon = surface.querySelector<SVGSVGElement>('.remote-control-cursor svg');
      expect(icon?.getAttribute('data-shape')).toBe(shape);
      expect(icon?.querySelector('path')?.getAttribute('d')).toMatch(/Z$/);
      expect(icon?.getAttribute('fill')).toBe('#fff');
      expect(icon?.style.marginLeft).toBe(shape === 'arrow' ? '-4px' : '-12px');
    }
  );

  it('starts the touchpad at the last successfully queued mouse move', () => {
    const { mouse, touch, inputs, rejectNextInput } = setup();
    mouse('move', 160, 170);
    mouse('move', 360, 170);
    advance(35);
    rejectNextInput();
    mouse('move', 420, 170);
    advance(35);
    touch('down', 40, 500);
    touch('up', 40, 500);
    const point = { x: 49_151, y: 32_768 };
    expect(inputs()).toEqual([
      { kind: 'move', x: 16_384, y: 32_768 },
      { kind: 'move', ...point },
      { kind: 'move', x: 58_982, y: 32_768 },
      ...click(0, point)
    ]);
  });

  it('starts the touchpad at the last wheel position inside the shared image', () => {
    const { surface, touch, inputs } = setup();
    fireEvent.wheel(surface, { clientX: 310, clientY: 170, deltaY: 120 });
    fireEvent.wheel(surface, { clientX: 160, clientY: 50, deltaY: 120 });
    touch('down', 40, 500);
    touch('up', 40, 500);
    const point = { x: 40_959, y: 32_768 };
    expect(inputs()).toEqual([{ kind: 'wheel', ...point, dx: 0, dy: 120 }, ...click(0, point)]);
  });

  it('moves by the swipe delta and keeps it after lifting before the next frame', () => {
    const { touch, inputs } = setup();
    touch('down', 100, 140);
    touch('move', 140, 160);
    touch('up', 140, 160);
    advance(500);
    expect(inputs()).toEqual([{ kind: 'move', x: 39_321, y: 38_593 }]);
  });

  it('sends the first movement immediately and sends the newest position without waiting for a paint', () => {
    const { touch, inputs } = setup();
    touch('down', 100, 140);
    touch('move', 120, 140);
    expect(inputs()).toEqual([{ kind: 'move', x: 36_044, y: 32_768 }]);
    touch('move', 130, 140);
    touch('move', 140, 140);
    advance(15);
    expect(inputs()).toEqual([{ kind: 'move', x: 36_044, y: 32_768 }, { kind: 'move', x: 39_321, y: 32_768 }]);
    touch('up', 140, 140);
  });

  it('sends consecutive clicks at the cursor during a rapid double tap', () => {
    const { touch, inputs } = setup();
    touch('down', 100, 140);
    touch('up', 101, 141);
    expect(inputs()).toEqual(click(0));
    advance(80);
    touch('down', 400, 225);
    touch('up', 400, 225);
    expect(inputs()).toEqual([...click(0), ...click(0)]);
  });

  it('holds the button while dragging after a stationary long press', () => {
    const { touch, inputs } = setup();
    touch('down', 100, 140);
    advance(419);
    expect(inputs()).toEqual([]);
    advance(1);
    expect(inputs()).toEqual([{ kind: 'button', ...center, button: 0, down: true }]);
    touch('move', 140, 160);
    advance(35);
    touch('up', 140, 160);
    expect(inputs()).toEqual([
      { kind: 'button', ...center, button: 0, down: true },
      { kind: 'move', x: 39_321, y: 38_593 },
      { kind: 'button', x: 39_321, y: 38_593, button: 0, down: false }
    ]);
  });

  it('keeps a swipe out of drag mode even if the finger pauses before lifting', () => {
    const { touch, inputs } = setup();
    touch('down', 100, 140);
    touch('move', 140, 160);
    advance(500);
    expect(inputs()).toEqual([{ kind: 'move', x: 39_321, y: 38_593 }]);
    touch('up', 140, 160);
    expect(inputs()).toHaveLength(1);
  });

  it('cancels a pending hold and releases an active hold on loss of focus', () => {
    const { touch, inputs } = setup();
    touch('down', 100, 140);
    touch('cancel', 100, 140);
    advance(500);
    expect(inputs()).toEqual([]);
    touch('down', 100, 140);
    advance(500);
    fireEvent(window, new Event('blur'));
    touch('up', 100, 140);
    expect(inputs()).toEqual([{ kind: 'button', ...center, button: 0, down: true }, { kind: 'release' }]);
  });

  it('right-clicks the current touchpad position without entering scroll mode', () => {
    const { touch, finger, inputs } = setup();
    const pad = screen.getByRole('application', { name: 'Touchpad' });
    touch('down', 100, 140);
    touch('move', 140, 160);
    touch('up', 140, 160);
    const point = { x: 39_321, y: 38_593 };
    touch('down', 220, 160);
    finger(2, 'down', 250, 170, pad);
    touch('up', 220, 160);
    finger(2, 'up', 250, 170, pad);
    expect(inputs()).toEqual([{ kind: 'move', ...point }, ...click(2, point)]);
  });

  it('toggles once per tap even if the browser suppresses the click after a swipe', () => {
    const { touch, inputs } = setup(true);
    const wheel = screen.getByRole('button', { name: 'Middle mouse scrolling' });
    touch('down', 150, 200, wheel);
    advance(500);
    expect(wheel.getAttribute('aria-pressed')).toBe('false');
    touch('up', 150, 200, wheel);
    fireEvent.click(wheel, { detail: 1 });
    expect(wheel.getAttribute('aria-pressed')).toBe('true');
    touch('down', 150, 200, wheel);
    touch('move', 150, 270, wheel);
    touch('up', 150, 270, wheel);
    expect(wheel.getAttribute('aria-pressed')).toBe('true');
    touch('down', 150, 200, wheel);
    touch('up', 151, 201, wheel);
    expect(wheel.getAttribute('aria-pressed')).toBe('false');
    expect(inputs()).toEqual([]);
  });

  it.each([false, true])('toggles scrolling across multiple pointer swipes without holding the button (fullscreen=%s)', full => {
    const { touch, inputs, hideOverlay, setMode } = setup(full);
    const wheel = screen.getByRole('button', { name: 'Middle mouse scrolling' });
    expect(wheel.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(wheel);
    expect(wheel.getAttribute('aria-pressed')).toBe('true');
    expect(inputs()).toEqual([]);
    touch('down', 100, 140);
    advance(500);
    touch('move', 100, 180);
    touch('up', 100, 180);
    touch('down', 120, 170);
    touch('move', 120, 130);
    touch('up', 120, 130);
    expect(inputs()).toEqual([
      { kind: 'wheel', x: 32_768, y: 44_418, dx: 0, dy: 120 },
      { kind: 'wheel', ...center, dx: 0, dy: -120 }
    ]);
    expect(wheel.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(wheel);
    expect(wheel.getAttribute('aria-pressed')).toBe('false');
    touch('down', 100, 140);
    touch('move', 100, 160);
    touch('up', 100, 160);
    expect(inputs().slice(2)).toEqual([{ kind: 'move', x: 32_768, y: 38_593 }]);
    fireEvent.click(wheel);
    hideOverlay();
    setMode('pointer');
    expect(screen.getByRole('button', { name: 'Middle mouse scrolling' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps pinch local and switches back to panning a zoomed screen when scrolling is off', () => {
    const { video, finger, inputs, setMode } = setup(true);
    setMode('direct');
    const wheel = screen.getByRole('button', { name: 'Middle mouse scrolling' });
    fireEvent.click(wheel);
    finger(1, 'down', 160, 170);
    finger(2, 'down', 260, 170);
    finger(2, 'move', 360, 170);
    finger(2, 'up', 360, 170);
    finger(1, 'up', 160, 170);
    const zoom = video.style.transform;
    expect(zoom).toContain('scale(2)');
    finger(1, 'down', 160, 170);
    finger(1, 'move', 160, 130);
    finger(1, 'up', 160, 130);
    expect(video.style.transform).toBe(zoom);
    expect(inputs()).toEqual([expect.objectContaining({ kind: 'wheel', dy: -120 })]);
    fireEvent.click(wheel);
    finger(1, 'down', 160, 170);
    finger(1, 'move', 160, 130);
    finger(1, 'up', 160, 130);
    expect(video.style.transform).not.toBe(zoom);
    expect(inputs()).toHaveLength(1);
  });

  it.each([1, 2])('sends one right click at the first finger when contact %i lifts first', first => {
    const { finger, inputs } = setup(true);
    const point = (id: number) => id === 1 ? 160 : 260;
    finger(1, 'down', 160, 170);
    finger(2, 'down', 260, 170);
    advance(75);
    finger(first, 'up', point(first), 170);
    expect(inputs()).toEqual([]);
    finger(3 - first, 'up', point(3 - first), 170);
    expect(inputs()).toEqual(click(2));
  });

  it('never clicks after cancelled, held or interrupted multi-touch', () => {
    const { finger, inputs } = setup();
    for (const reason of ['cancel', 'hold', 'third', 'blur']) {
      finger(1, 'down', 160, 170);
      finger(2, 'down', 260, 170);
      if (reason === 'cancel') finger(2, 'cancel', 260, 170);
      if (reason === 'hold') advance(500);
      if (reason === 'third') finger(3, 'down', 220, 130);
      if (reason === 'blur') fireEvent(window, new Event('blur'));
      finger(2, 'up', 260, 170);
      finger(1, 'up', 160, 170);
    }
    expect(inputs()).toEqual([]);
  });

  it.each([false, true])('zooms and pans locally, then clicks the transformed video (fullscreen=%s)', full => {
    const { finger, inputs, video, bounds, setMode, setFullscreen } = setup(full);
    setMode('direct');
    finger(1, 'down', 160, 170);
    finger(2, 'down', 260, 170);
    finger(2, 'move', 360, 170);
    expect(video.style.transform).toBe('translate(100px, 0px) scale(2)');
    finger(1, 'up', 160, 170);
    finger(2, 'move', 340, 170);
    finger(2, 'up', 340, 170);
    expect(video.style.transform).toBe('translate(80px, 0px) scale(2)');
    finger(1, 'down', 240, 170);
    advance(500);
    finger(1, 'move', 160, 170);
    finger(1, 'up', 160, 170);
    expect(inputs()).toEqual([]);
    expect(video.style.transform).toBe('translate(0px, 0px) scale(2)');
    bounds.mockReturnValue(new DOMRect(-140, -130, 800, 600));
    finger(1, 'down', 160, 170);
    finger(1, 'up', 160, 170);
    const point = { x: 24_576, y: 32_768 };
    expect(inputs()).toEqual([{ kind: 'move', ...point }, ...click(0, point)]);
    finger(1, 'down', 160, 170);
    finger(2, 'down', 260, 170);
    finger(2, 'up', 260, 170);
    finger(1, 'up', 160, 170);
    expect(inputs().slice(-2)).toEqual(click(2, point));
    setFullscreen(!full);
    expect(video.style.transform).toBe('');
  });

  it('clamps to the visible video, supports a pinch from a letterbox and resets without a click', () => {
    const { finger, inputs, video } = setup(true);
    finger(1, 'down', 250, 45);
    finger(2, 'down', 270, 45);
    finger(2, 'move', 450, 45);
    finger(2, 'up', 450, 45);
    finger(1, 'up', 250, 45);
    expect(video.style.transform).toContain('scale(6)');
    finger(1, 'down', 260, 170);
    finger(1, 'up', -2000, 3000);
    expect(video.style.transform).toBe('translate(-1050px, 548.75px) scale(6)');
    finger(1, 'down', 160, 170);
    finger(2, 'down', 360, 170);
    finger(2, 'move', 170, 170);
    finger(1, 'up', 160, 170);
    finger(2, 'up', 170, 170);
    expect(video.style.transform).toBe('');
    expect(inputs()).toEqual([]);
  });

  it('pins the visible cursor to the contained image through a display resize', () => {
    const { bounds, surface, touch, inputs } = setup();
    touch('down', 100, 140);
    touch('move', 820, -210);
    touch('up', 820, -210);
    expect(inputs()).toEqual([{ kind: 'move', x: 65_535, y: 0 }]);
    const marker = surface.querySelector<HTMLElement>('.remote-control-cursor');
    expect(marker?.hidden).toBe(false);
    expect(marker?.style.transform).toBe('translate(410px, 47.5px)');
    bounds.mockReturnValue(new DOMRect(60, 20, 200, 225));
    fireEvent(window, new Event('resize'));
    expect(marker?.style.transform).toBe('translate(210px, 66.25px)');
  });
});

describe('fullscreen touchpad', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('renders the negotiated local cursor only after a matching presented video frame', () => {
    let stream = {} as MediaStream;
    const sent: Array<{ type: string; id: string }> = [];
    const channel = Object.assign(new EventTarget(), { readyState: 'open', bufferedAmount: 0,
      send: (data: string) => sent.push(JSON.parse(data)), close() {} });
    const pc = Object.assign(new EventTarget(), { connectionState: 'connected' });
    const receive = (message: unknown) => act(() => {
      channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    });
    let dispose!: () => void;
    let callback!: VideoFrameRequestCallback;
    let replaceStream!: () => void;
    const { surface } = setup(true, (video, viewer) => {
      Object.defineProperties(video, {
        srcObject: { value: stream, writable: true },
        requestVideoFrameCallback: { value: (next: VideoFrameRequestCallback) => { callback = next; return 1; } },
        cancelVideoFrameCallback: { value: vi.fn() }
      });
      replaceStream = () => { stream = {} as MediaStream; video.srcObject = stream; };
      dispose = viewer.attach(channel as unknown as RTCDataChannel, pc as unknown as RTCPeerConnection, () => stream,
        { supportsLocalCursor: true });
      viewer.setSignalingAvailable(true);
      receive({ type: 'availability', available: true });
      viewer.request();
    });
    try {
      const id = sent.at(-1)!.id;
      receive({ type: 'granted', id });
      receive({ type: 'cursor-mode', id, epoch: 1, mode: 'local', rtpTimestamp: 100, shape: 'text' });
      expect(directCursor(surface)).toBe('none');
      expect(surface.querySelector('.remote-control-cursor svg')).toBeNull();
      act(() => callback(0, { rtpTimestamp: 100 } as VideoFrameCallbackMetadata));
      expect(directCursor(surface)).toBe('text');
      expect(surface.querySelector('.remote-control-cursor svg')?.getAttribute('data-shape')).toBe('text');
      receive({ type: 'cursor-state', id, epoch: 1, shape: 'hidden' });
      expect(directCursor(surface)).toBe('none');
      expect(surface.querySelector('.remote-control-cursor svg')).toBeNull();
      replaceStream();
      receive({ type: 'cursor-mode', id, epoch: 2, mode: 'local', rtpTimestamp: 10, shape: 'arrow' });
      act(() => callback(0, { rtpTimestamp: 100 } as VideoFrameCallbackMetadata));
      expect(directCursor(surface)).toBe('none');
      act(() => callback(0, { rtpTimestamp: 10 } as VideoFrameCallbackMetadata));
      expect(directCursor(surface)).toBe('default');
      receive({ type: 'cursor-reset', id, epoch: 3 });
      expect(directCursor(surface)).toBe('none');
      expect(surface.querySelector('.remote-control-cursor svg')).toBeNull();
      expect(sent.at(-1)).toEqual({ type: 'cursor-reset-ack', id, epoch: 3 });
      receive({ type: 'ended', id, reason: 'ended' });
      expect(directCursor(surface)).toBe('');
    } finally { act(dispose); }
  });

  it('acknowledges a cancelled viewer reset from the mounted screen owner after removing the input overlay', () => {
    const stream = {} as MediaStream;
    const sent: Array<{ type: string; id: string }> = [];
    const surfacesAtAck: Array<Element | null> = [];
    const channel = Object.assign(new EventTarget(), { readyState: 'open', bufferedAmount: 0, close() {},
      send(data: string) {
        const message = JSON.parse(data) as { type: string; id: string };
        sent.push(message);
        if (message.type === 'cursor-reset-ack') surfacesAtAck.push(document.querySelector('.remote-control-surface'));
      }
    });
    const pc = Object.assign(new EventTarget(), { connectionState: 'connected' });
    const receive = (message: unknown) => channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    let dispose!: () => void;
    let viewer!: RemoteControlViewer;
    const { hideOverlay, surface } = setup(true, (_video, owner) => {
      viewer = owner;
      dispose = viewer.attach(channel as unknown as RTCDataChannel, pc as unknown as RTCPeerConnection, () => stream,
        { supportsLocalCursor: true });
      viewer.setSignalingAvailable(true);
      receive({ type: 'availability', available: true });
      viewer.request();
    });
    try {
      const id = sent.at(-1)!.id;
      act(() => {
        receive({ type: 'granted', id });
        viewer.observeVideoFrame(stream, 100);
        receive({ type: 'cursor-mode', id, epoch: 1, mode: 'local', rtpTimestamp: 100, shape: 'text' });
      });
      expect(directCursor(surface)).toBe('text');
      act(() => {
        viewer.stop();
        receive({ type: 'cursor-reset', id, epoch: 2 });
        expect(sent.at(-1)).toEqual({ type: 'cancel', id });
        expect(surfacesAtAck).toEqual([]);
        hideOverlay();
      });
      expect(sent.at(-1)).toEqual({ type: 'cursor-reset-ack', id, epoch: 2 });
      expect(surfacesAtAck).toEqual([null]);
    } finally { act(dispose); }
  });

  it('adds the swipe delta to the current cursor without pressing a button', () => {
    const { touch, inputs } = setup(true);
    touch('down', 100, 140);
    touch('move', 160, 170);
    touch('up', 160, 170);
    expect(inputs()).toEqual([{ kind: 'move', x: 42_598, y: 41_506 }]);
  });

  it('clicks the cursor on rapid taps at different places on the screen', () => {
    const { touch, inputs } = setup(true);
    touch('down', 160, 170);
    touch('up', 161, 171);
    advance(80);
    touch('down', 400, 210);
    touch('up', 400, 210);
    expect(inputs()).toEqual([...click(0), ...click(0)]);
  });

  it('uses the letterbox as part of the pad and releases a long press on fullscreen exit', () => {
    const { touch, inputs, setFullscreen } = setup(true);
    touch('down', 160, 50);
    advance(420);
    setFullscreen(false);
    touch('up', 160, 170, screen.getByRole('application', { name: /^Remote desktop/ }));
    expect(inputs()).toEqual([click(0)[0], { kind: 'release' }]);
  });
});

it('sends a complete remote shortcut and commits composed text only on submission', () => {
  const viewer = new RemoteControlViewer();
  const send = vi.spyOn(viewer, 'sendInput').mockReturnValue(true);
  const view = render(<RemoteControlBar viewer={viewer} status={{ phase: 'active' }} touchMode="pointer"
    onTouchMode={() => undefined} stopRef={{ current: null }} />);
  try {
    fireEvent.click(screen.getByRole('button', { name: /keyboard/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Ctrl+C' }));
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      { kind: 'key', code: 'ControlLeft', down: true }, { kind: 'key', code: 'KeyC', down: true },
      { kind: 'key', code: 'KeyC', down: false }, { kind: 'key', code: 'ControlLeft', down: false }
    ]);
    send.mockClear();
    const edit = screen.getByRole('textbox');
    expect(document.activeElement).toBe(edit);
    expect(edit.getAttribute('enterkeyhint')).toBe('send');
    fireEvent.compositionStart(edit);
    fireEvent.change(edit, { target: { value: 'ni' } });
    fireEvent.submit(edit.closest('form')!);
    expect(send).not.toHaveBeenCalled();
    fireEvent.compositionEnd(edit);
    fireEvent.change(edit, { target: { value: '你好' } });
    fireEvent.keyDown(edit, { key: 'Enter' });
    expect(send.mock.calls).toEqual([[{ kind: 'text', text: '你好' }]]);
  } finally { view.unmount(); }
});

it('streams mobile IME characters, compositions, Backspace and Enter directly without a Send button', () => {
  const viewer = new RemoteControlViewer();
  const send = vi.spyOn(viewer, 'sendInput').mockReturnValue(true);
  const view = render(<RemoteControlBar viewer={viewer} status={{ phase: 'active', clipboard: true, clipboardV2: true, fileTransfer: true }}
    touchMode="pointer" touchControls onTouchMode={() => undefined} stopRef={{ current: null }} />);
  try {
    fireEvent.click(screen.getByRole('button', { name: /keyboard/i }));
    expect(screen.queryByRole('button', { name: /send text/i })).toBeNull();
    const edit = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(edit);

    // Direct ASCII typing streams immediately without pressing Send.
    fireEvent.change(edit, { target: { value: '\u200Ba' } });
    expect(send).toHaveBeenLastCalledWith({ kind: 'text', text: 'a' });

    // IME composition waits until compositionEnd, then streams committed Chinese immediately.
    send.mockClear();
    fireEvent.compositionStart(edit);
    fireEvent.change(edit, { target: { value: '\u200Bni' } });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(edit, { key: 'Enter', keyCode: 229 });
    expect(send).not.toHaveBeenCalled();
    fireEvent.change(edit, { target: { value: '\u200B你好' } });
    fireEvent.compositionEnd(edit);
    expect(send).toHaveBeenCalledWith({ kind: 'text', text: '你好' });

    // Deleting the sentinel character emits a remote Backspace key tap.
    send.mockClear();
    fireEvent.change(edit, { target: { value: '' } });
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      { kind: 'key', code: 'Backspace', down: true },
      { kind: 'key', code: 'Backspace', down: false }
    ]);

    // Non-composing Enter immediately emits remote Enter.
    send.mockClear();
    fireEvent.keyDown(edit, { key: 'Enter', keyCode: 13 });
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      { kind: 'key', code: 'Enter', down: true },
      { kind: 'key', code: 'Enter', down: false }
    ]);
  } finally { view.unmount(); }
});

it('supports direct tap mode on mobile and opens the file transfer panel with semantic progress', () => {
  const restoreDialog = mockNativeDialog();
  const viewer = new RemoteControlViewer();
  const send = vi.spyOn(viewer, 'sendInput').mockReturnValue(true);
  const sendFiles = vi.spyOn(viewer, 'sendFiles').mockResolvedValue(true);
  const onTextTap = vi.fn();
  const video = document.createElement('video');
  Object.defineProperties(video, {
    readyState: { value: HTMLMediaElement.HAVE_CURRENT_DATA }, paused: { value: false },
    videoWidth: { value: 1920 }, videoHeight: { value: 1080 }
  });
  vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 20, 400, 300));
  function Harness() {
    const input = useRemoteControlInput({
      videoRef: { current: video }, viewer, touchMode: 'direct', touchControls: true,
      fullscreen: false, onReleaseFocus: vi.fn(), onTextTap
    });
    return <>
      {input.screen}
      <RemoteControlBar viewer={viewer} status={{ phase: 'active', clipboard: true, clipboardV2: true, fileTransfer: true }}
        touchMode="direct" touchControls onTouchMode={() => undefined} stopRef={{ current: null }} />
    </>;
  }
  const view = render(<Harness />);
  try {
    const surface = screen.getByRole('application', { name: /^Remote desktop/ });
    for (const phase of ['down', 'up']) {
      fireEvent(surface, Object.assign(
        new MouseEvent(`pointer${phase}`, { bubbles: true, clientX: 160, clientY: 170 }),
        { isPrimary: true, pointerId: 1, pointerType: 'touch' }
      ));
    }
    expect(send.mock.calls.map(([e]) => e)).toEqual([
      { kind: 'move', x: 16_384, y: 32_768 },
      { kind: 'button', x: 16_384, y: 32_768, button: 0, down: true },
      { kind: 'button', x: 16_384, y: 32_768, button: 0, down: false }
    ]);
    expect(onTextTap).toHaveBeenCalledExactlyOnceWith({ x: 16_384, y: 32_768 }, 'direct');

    fireEvent.click(screen.getByRole('button', { name: /control tools/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Files/i }));
    const fileInput = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const sample = new File(['hello'], 'note.txt', { type: 'text/plain' });
    fireEvent.change(fileInput, { target: { files: [sample] } });
    expect(sendFiles).toHaveBeenCalledWith([sample], 'auto-save');
  } finally { view.unmount(); restoreDialog(); }
});

it('keeps the fullscreen mobile IME surface invisible and opens remote keys only from tools', () => {
  const exitFullscreen = vi.fn();
  const viewer = new RemoteControlViewer();
  const send = vi.spyOn(viewer, 'sendInput').mockReturnValue(true);
  const keyboardControl = { current: null as import('./remote-control.js').RemoteKeyboardControl | null };
  const view = render(<RemoteControlBar viewer={viewer} status={{ phase: 'active' }} touchMode="pointer"
    fullscreen touchControls keyboardControl={keyboardControl} onTouchMode={vi.fn()} stopRef={{ current: null }}
    onToggleFullscreen={exitFullscreen} />);
  try {
    act(() => keyboardControl.current!.open(false));
    expect(view.container.querySelector('textarea')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Keyboard' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /control tools/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Exit full screen' }));
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /control tools/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard' }));
    const input = view.container.querySelector('textarea')!;
    expect(input.closest('form')?.className).toBe('remote-control-ime-proxy');
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('button', { name: 'Esc' })).toBeNull();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '\u200B测试' } });
    fireEvent.compositionEnd(input);
    expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'text', text: '测试' });

    fireEvent.click(screen.getByRole('button', { name: /control tools/i }));
    expect(view.container.querySelector('textarea')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remote keys' }));
    expect(screen.getByRole('button', { name: 'Esc' })).toBeTruthy();
  } finally { view.unmount(); }
});

it('shows the receiver-confirmed folder and collision-renamed file in the transfer receipt', () => {
  const restoreDialog = mockNativeDialog();
  const viewer = new RemoteControlViewer();
  const directory = 'D:\\Company downloads\\Babagan';
  vi.spyOn(viewer, 'getFileTransfers').mockReturnValue([{
    transferId: 'upload-1', direction: 'upload', mode: 'auto-save', status: 'completed',
    files: [{ name: 'note.txt', size: 5, transferredBytes: 5 }],
    totalBytes: 5, transferredBytes: 5, savedNames: ['note (1).txt'], savedDirectory: directory
  }]);
  const view = render(<RemoteControlBar viewer={viewer} status={{ phase: 'active', fileTransfer: true }}
    touchMode="pointer" touchControls onTouchMode={vi.fn()} stopRef={{ current: null }} />);
  try {
    fireEvent.click(screen.getByRole('button', { name: /control tools/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    expect(screen.getByText('The computer confirmed the files were saved.')).toBeTruthy();
    expect(screen.getByText('Saved as note (1).txt')).toBeTruthy();
    expect(screen.getByText(directory)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy path' })).toBeTruthy();
  } finally { view.unmount(); restoreDialog(); }
});

it('consumes Android Back at the open remote layer without sending a key or stopping control', () => {
  const restoreDialog = mockNativeDialog();
  const viewer = new RemoteControlViewer();
  const stop = vi.spyOn(viewer, 'stop');
  const send = vi.spyOn(viewer, 'sendInput');
  const view = render(<RemoteControlBar viewer={viewer} status={{ phase: 'active', clipboard: true }}
    touchMode="pointer" touchControls onTouchMode={vi.fn()} stopRef={{ current: null }} />);
  const back = () => fireEvent(window, new Event('babagan:back', { cancelable: true }));
  try {
    const tools = screen.getByRole('button', { name: /control tools/i });
    fireEvent.click(tools);
    expect(back()).toBe(false);
    expect(tools.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(tools);
    fireEvent.click(tools);
    fireEvent.click(screen.getByRole('button', { name: 'Clipboard' }));
    expect(back()).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(back()).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { view.unmount(); restoreDialog(); }
});

it('opens clipboard and files outside the collapsed menu, and returns focus to the dock', () => {
  const restoreDialog = mockNativeDialog();
  const viewer = new RemoteControlViewer();
  const view = render(<RemoteControlBar viewer={viewer} status={{ phase: 'active', clipboard: true, fileTransfer: true }}
    touchMode="pointer" touchControls onTouchMode={vi.fn()} stopRef={{ current: null }}
    touchpad={<div role="application" aria-label="Touchpad" />} />);
  try {
    const tools = screen.getByRole('button', { name: /control tools/i });
    const trackpad = screen.getByRole('application', { name: 'Touchpad' });
    expect(trackpad.closest('.remote-control-console')).toBe(tools.closest('.remote-control-console'));
    expect(tools.closest('.remote-control-bar')?.contains(trackpad)).toBe(false);

    for (const name of ['Clipboard', 'Files']) {
      fireEvent.click(tools);
      fireEvent.click(screen.getByRole('button', { name }));
      const dialog = screen.getByRole('dialog', { name });
      expect(dialog.closest('.remote-control-tool-panel')).toBeNull();
      expect(tools.getAttribute('aria-expanded')).toBe('false');
      fireEvent(dialog, new Event('cancel', { cancelable: true }));
      expect(screen.queryByRole('dialog', { name })).toBeNull();
      expect(document.activeElement).toBe(tools);
    }
  } finally { view.unmount(); restoreDialog(); }
});

it('requires a separate confirmation to stop from mobile tools and clears it on dismissal', () => {
  const viewer = new RemoteControlViewer();
  const stop = vi.spyOn(viewer, 'stop');
  const ui = render(<RemoteControlBar viewer={viewer} status={{ phase: 'active' }} touchControls
    touchMode="direct" onTouchMode={vi.fn()} stopRef={{ current: null }} />);
  try {
    const tools = screen.getByRole('button', { name: 'Remote control tools' });
    const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    fireEvent.click(tools);
    press('Stop remote control');
    expect(screen.getByRole('alert').textContent).toBe('Stop remote control?');
    press('Keep controlling');
    press('Stop remote control');
    fireEvent.pointerDown(document.body);
    fireEvent.click(tools);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    press('Stop remote control');
    press('Stop now');
    expect(stop).toHaveBeenCalledTimes(1);
  } finally { ui.unmount(); }
});

it('downloads finished remote files once even if the control toolbar remounts', () => {
  const viewer = new RemoteControlViewer();
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.spyOn(viewer, 'getFileTransfers').mockReturnValue([{
    transferId: 'download', direction: 'download', mode: 'pull', status: 'completed',
    files: [{ name: 'note.txt', size: 5, transferredBytes: 5 }],
    totalBytes: 5, transferredBytes: 5, downloads: [{ name: 'note.txt', size: 5, url: 'blob:sample' }]
  }]);
  const toolbar = <RemoteControlBar viewer={viewer} status={{ phase: 'active', fileTransfer: true }}
    touchMode="pointer" touchControls onTouchMode={vi.fn()} stopRef={{ current: null }} />;
  try {
    render(toolbar).unmount();
    render(toolbar).unmount();
    expect(click).toHaveBeenCalledTimes(1);
  } finally { click.mockRestore(); }
});
