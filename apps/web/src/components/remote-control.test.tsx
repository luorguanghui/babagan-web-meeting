import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemoteControlViewer } from '../meeting/remote-control-viewer.js';
import { RemoteControlSurface, type RemoteTouchMode } from './remote-control.js';

function setup() {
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
  const view = render(<RemoteControlSurface {...props} touchMode="pointer" />);
  const surface = screen.getByRole('application');
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 10, 420, 320));
  fireEvent(window, new Event('resize'));

  const touch = (phase: 'down' | 'move' | 'up' | 'cancel', clientX: number, clientY: number) => {
    const event = new MouseEvent(`pointer${phase}`, { bubbles: true, clientX, clientY });
    fireEvent(surface, Object.assign(event, { isPrimary: true, pointerId: 1, pointerType: 'touch' }));
  };
  return {
    bounds,
    surface,
    touch,
    inputs: () => send.mock.calls.map(([input]) => input),
    setMode: (touchMode: RemoteTouchMode) => view.rerender(<RemoteControlSurface {...props} touchMode={touchMode} />)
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

  it('moves by the swipe delta and keeps it after lifting before the next frame', () => {
    const { touch, inputs } = setup();
    touch('down', 100, 140);
    touch('move', 140, 160);
    touch('up', 140, 160);
    advance(500);
    expect(inputs()).toEqual([{ kind: 'move', x: 39_321, y: 38_593 }]);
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
