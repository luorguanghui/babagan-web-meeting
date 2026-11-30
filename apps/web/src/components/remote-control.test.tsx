import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemoteControlViewer } from '../meeting/remote-control-viewer.js';
import type { RemotePointerMode } from '../meeting/remote-control-protocol.js';
import { RemoteControlBar, useRemoteControlInput, type RemoteTouchMode } from './remote-control.js';

function setup(fullscreen = false, relativePointer = false) {
  const video = document.createElement('video');
  Object.defineProperties(video, {
    readyState: { value: HTMLMediaElement.HAVE_CURRENT_DATA },
    paused: { value: false },
    videoWidth: { value: 1920 },
    videoHeight: { value: 1080 }
  });
  const bounds = vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 20, 400, 300));
  const viewer = new RemoteControlViewer();
  const send = vi.spyOn(viewer, 'sendInput').mockReturnValue(true);
  const props = { videoRef: { current: video }, viewer, onReleaseFocus: vi.fn() };
  function Input({ touchMode, fullscreen, hostPointerMode }: { touchMode: RemoteTouchMode; fullscreen: boolean; hostPointerMode?: RemotePointerMode }) {
    const input = useRemoteControlInput({ ...props, touchMode, fullscreen, relativePointer, hostPointerMode });
    return <>{input.screen}{input.touchpad}<button onClick={input.toggleRelative}>Toggle relative input</button>
      <button onClick={() => input.setPointerPreference?.('desktop')}>Force desktop</button>
      <button onClick={() => input.setPointerPreference?.('auto')}>Follow host</button></>;
  }
  const view = render(<Input touchMode="pointer" fullscreen={fullscreen} />);
  const surface = screen.getByRole('application', { name: /^Remote desktop/ });
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 10, 420, 320));
  fireEvent(window, new Event('resize'));

  type PointerPhase = 'down' | 'move' | 'up' | 'cancel';
  const pointer = (phase: PointerPhase, clientX: number, clientY: number, target: HTMLElement, pointerType: 'touch' | 'mouse') => {
    const event = new MouseEvent(`pointer${phase}`, { bubbles: true, clientX, clientY });
    fireEvent(target, Object.assign(event, { isPrimary: true, pointerId: 1, pointerType }));
  };
  return {
    bounds,
    surface,
    touch: (phase: PointerPhase, x: number, y: number, target = screen.queryByRole('application', { name: 'Touchpad' }) ?? surface) =>
      pointer(phase, x, y, target, 'touch'),
    mouse: (phase: PointerPhase, x: number, y: number) => pointer(phase, x, y, surface, 'mouse'),
    rejectNextInput: () => { send.mockReturnValueOnce(false); },
    inputs: () => send.mock.calls.map(([input]) => input),
    setMode: (touchMode: RemoteTouchMode) => view.rerender(<Input touchMode={touchMode} fullscreen={fullscreen} />),
    setFullscreen: (enabled: boolean) => view.rerender(<Input touchMode="pointer" fullscreen={enabled} />),
    setHostPointerMode: (hostPointerMode: RemotePointerMode) => view.rerender(<Input touchMode="pointer" fullscreen={fullscreen} hostPointerMode={hostPointerMode} />)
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

describe('remote touchpad', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('lets the native desktop cursor lead the touchpad and preserves absolute direct clicks', () => {
    const { surface, mouse, touch, inputs } = setup(false, true);
    touch('down', 100, 140);
    touch('move', 110, 145);
    touch('up', 110, 145);
    touch('down', 100, 140);
    touch('up', 100, 140);
    expect(surface.querySelector('.remote-control-cursor')).toBeNull();
    mouse('down', 160, 170);
    mouse('up', 160, 170);
    expect(inputs()).toEqual([
      { kind: 'move-relative', dx: 48, dy: 24 },
      { kind: 'button-relative', button: 0, down: true },
      { kind: 'button-relative', button: 0, down: false },
      ...click(0, { x: 16_384, y: 32_768 })
    ]);
  });

  it('relays fullscreen game gestures as unbounded swipes and clicks without a screen position', () => {
    const { surface, touch, inputs } = setup(true, true);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle relative input' }));
    touch('down', 150, 170, surface);
    touch('move', 440, 170, surface);
    touch('move', 520, 190, surface);
    touch('up', 540, 190, surface);
    touch('down', 150, 170, surface);
    touch('up', 150, 170, surface);
    expect(inputs()).toEqual([
      { kind: 'move-relative', dx: 290, dy: 0 },
      { kind: 'move-relative', dx: 100, dy: 20 },
      { kind: 'button-relative', button: 0, down: true },
      { kind: 'button-relative', button: 0, down: false }
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle relative input' }));
    touch('down', 160, 170, surface);
    touch('up', 160, 170, surface);
    expect(inputs().slice(-2)).toEqual(click(0, { x: 16_384, y: 32_768 }));
  });

  it('flushes motion before a second mouse button fires and releases the held aim button on unlock', () => {
    const { surface, mouse, inputs } = setup(false, true);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle relative input' }));
    let locked: HTMLElement | null = null;
    Object.defineProperties(document, {
      pointerLockElement: { configurable: true, get: () => locked },
      exitPointerLock: { configurable: true, value: () => { locked = null; } }
    });
    try {
      Object.defineProperty(surface, 'requestPointerLock', { value: () => {
        locked = surface;
        fireEvent(document, new Event('pointerlockchange'));
      } });
      mouse('down', 160, 170);
      fireEvent.mouseUp(surface, { button: 0 });
      const movement = (dx: number, dy: number) => fireEvent(surface, Object.defineProperties(new MouseEvent('mousemove', { bubbles: true }), {
        movementX: { value: dx }, movementY: { value: dy }
      }));
      movement(12, 1);
      fireEvent.mouseDown(surface, { button: 2, buttons: 2 });
      movement(4, 2);
      fireEvent.mouseDown(surface, { button: 0, buttons: 3 });
      fireEvent.mouseUp(surface, { button: 0, buttons: 2 });
      fireEvent.keyDown(surface, { code: 'Escape' });
      expect(inputs()).toEqual([
        { kind: 'move-relative', dx: 12, dy: 1 },
        { kind: 'button-relative', button: 2, down: true },
        { kind: 'move-relative', dx: 4, dy: 2 },
        { kind: 'button-relative', button: 0, down: true },
        { kind: 'button-relative', button: 0, down: false },
        { kind: 'release' }
      ]);
    } finally {
      Reflect.deleteProperty(document, 'exitPointerLock');
      Reflect.deleteProperty(document, 'pointerLockElement');
    }
  });

  it('restores direct control when a browser reports an asynchronous pointer lock error', () => {
    const { mouse, surface, inputs } = setup(false, true);
    Object.defineProperty(surface, 'requestPointerLock', { value: () => undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Toggle relative input' }));
    mouse('down', 160, 170);
    fireEvent(document, new Event('pointerlockerror'));
    expect(surface.hasAttribute('data-relative-pointer')).toBe(false);
    expect(inputs()).toEqual([]);
    mouse('down', 160, 170);
    mouse('up', 160, 170);
    expect(inputs()).toEqual(click(0, { x: 16_384, y: 32_768 }));
  });

  it('automatically sends game motion without locking and releases before restoring desktop clicks', () => {
    const { mouse, surface, inputs, setHostPointerMode } = setup(false, true);
    const requestPointerLock = vi.fn();
    Object.defineProperty(surface, 'requestPointerLock', { value: requestPointerLock });
    setHostPointerMode('relative');
    fireEvent(surface, Object.defineProperties(new MouseEvent('mousemove', { bubbles: true, clientX: 200, clientY: 170 }), {
      movementX: { value: 12 }, movementY: { value: -3 }
    }));
    mouse('down', 200, 170);
    fireEvent.mouseDown(surface, { button: 0, clientX: 200, clientY: 170 });
    setHostPointerMode('absolute');
    mouse('down', 160, 170);
    mouse('up', 160, 170);
    expect(requestPointerLock).not.toHaveBeenCalled();
    expect(inputs()).toEqual([
      { kind: 'move-relative', dx: 12, dy: -3 },
      { kind: 'button-relative', button: 0, down: true },
      { kind: 'release' },
      ...click(0, { x: 16_384, y: 32_768 })
    ]);
  });

  it('allows desktop to override game detection and follows it again when set back to automatic', () => {
    const { mouse, surface, inputs, setHostPointerMode } = setup(false, true);
    setHostPointerMode('relative');
    fireEvent.click(screen.getByRole('button', { name: 'Force desktop' }));
    mouse('down', 160, 170);
    mouse('up', 160, 170);
    fireEvent.click(screen.getByRole('button', { name: 'Follow host' }));
    expect(inputs()).toEqual(click(0, { x: 16_384, y: 32_768 }));
    expect(surface.getAttribute('data-relative-pointer')).toBe('true');
  });

  it('only forwards phone touches from the separate pad in windowed mode', () => {
    const { surface, touch, inputs } = setup();
    touch('down', 160, 170, surface);
    touch('up', 160, 170, surface);
    expect(inputs()).toEqual([]);
    touch('down', 40, 500);
    touch('up', 40, 500);
    expect(inputs()).toEqual(click(0));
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

  it('sends the first movement immediately and coalesces a burst to its latest position', () => {
    const { touch, inputs } = setup();
    touch('down', 100, 140);
    touch('move', 120, 140);
    expect(inputs()).toEqual([{ kind: 'move', x: 36_044, y: 32_768 }]);
    touch('move', 130, 140);
    touch('move', 140, 140);
    advance(35);
    touch('up', 140, 140);
    expect(inputs()).toEqual([{ kind: 'move', x: 36_044, y: 32_768 }, { kind: 'move', x: 39_321, y: 32_768 }]);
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

  it('uses the same cursor for right clicks and scrolling', () => {
    const { touch, inputs, setMode } = setup();
    touch('down', 100, 140);
    touch('move', 140, 160);
    touch('up', 140, 160);
    const point = { x: 39_321, y: 38_593 };
    setMode('right');
    touch('down', 220, 160);
    touch('up', 220, 160);
    setMode('scroll');
    touch('down', 240, 160);
    touch('move', 240, 140);
    touch('up', 240, 140);
    expect(inputs()).toEqual([{ kind: 'move', ...point }, ...click(2, point), { kind: 'wheel', ...point, dx: 0, dy: 50 }]);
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

describe('fullscreen direct touch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('maps a swipe to the position on the rendered image without pressing a mouse button', () => {
    const { touch, inputs } = setup(true);
    touch('down', 100, 140);
    touch('move', 160, 170);
    touch('up', 160, 170);
    expect(inputs()).toEqual([{ kind: 'move', x: 16_384, y: 32_768 }]);
  });

  it('clicks the image and aligns rapid nearby taps for Windows double-click recognition', () => {
    const { touch, inputs } = setup(true);
    touch('down', 160, 170);
    touch('up', 161, 171);
    advance(80);
    touch('down', 167, 172);
    touch('up', 167, 172);
    const point = { x: 16_384, y: 32_768 };
    expect(inputs()).toEqual([...click(0, point), ...click(0, point)]);
  });

  it('ignores letterboxing and releases the held button when fullscreen ends', () => {
    const { touch, inputs, setFullscreen } = setup(true);
    touch('down', 160, 50);
    advance(500);
    touch('up', 160, 50);
    expect(inputs()).toEqual([]);
    touch('down', 160, 170);
    advance(420);
    setFullscreen(false);
    touch('up', 160, 170, screen.getByRole('application', { name: /^Remote desktop/ }));
    expect(inputs()).toEqual([{ kind: 'button', x: 16_384, y: 32_768, button: 0, down: true }, { kind: 'release' }]);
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
    fireEvent.compositionStart(edit);
    fireEvent.change(edit, { target: { value: 'ni' } });
    fireEvent.submit(edit.closest('form')!);
    expect(send).not.toHaveBeenCalled();
    fireEvent.compositionEnd(edit);
    fireEvent.change(edit, { target: { value: '你好' } });
    fireEvent.keyDown(edit, { key: 'Enter', ctrlKey: true });
    expect(send.mock.calls).toEqual([[{ kind: 'text', text: '你好' }]]);
  } finally { view.unmount(); }
});
