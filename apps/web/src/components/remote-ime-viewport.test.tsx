import { act, render } from '@testing-library/react';
import { useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { remoteImePan, useRemoteImeViewport } from './remote-ime-viewport.js';

describe('remote keyboard occlusion', () => {
  const media = { left: 0, top: 0, width: 360, height: 400 };
  const image = { left: 0, top: 50, width: 360, height: 300 };

  it('moves a lower input above the keyboard and input panel', () => {
    expect(remoteImePan(image, media, { x: 0, y: 65_535 }, 0, 290)).toBe(-84);
  });

  it('leaves a visible input in place', () => {
    expect(remoteImePan(image, media, { x: 0, y: 32_768 }, 0, 290)).toBe(0);
  });

  it('keeps an upper input below a scrolled visual viewport edge', () => {
    expect(remoteImePan(image, media, { x: 0, y: 0 }, 94, 290)).toBe(68);
  });

  it('leaves the image in place when the input panel covers the media completely', () => {
    expect(remoteImePan(image, media, { x: 0, y: 65_535 }, 200, 200)).toBe(0);
  });
});

it('retains the fitted media dimensions during WebView resize and restores them after IME dismissal', () => {
  let visibleHeight = 360;
  const viewport = Object.assign(new EventTarget(), { scale: 1, offsetTop: 0 });
  Object.defineProperty(viewport, 'height', { get: () => visibleHeight });
  vi.stubGlobal('visualViewport', viewport);
  let controls: ReturnType<typeof useRemoteImeViewport>;
  function Harness() {
    const stage = useRef<HTMLElement>(null);
    const media = useRef<HTMLDivElement>(null);
    const video = useRef<HTMLVideoElement>(null);
    controls = useRemoteImeViewport(true, stage, media, video);
    return <section ref={stage}><div><div ref={media}><video ref={video} /></div></div></section>;
  }
  const rendered = render(<Harness />);
  try {
    const stage = rendered.container.querySelector('section')!;
    const media = rendered.container.querySelector('div > div')! as HTMLDivElement;
    const video = rendered.container.querySelector('video')!;
    Object.defineProperties(video, { videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
    vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 640, visibleHeight));
    const measureMedia = () => new DOMRect(0, 0, 640,
      stage.hasAttribute('data-remote-ime-open') ? parseFloat(stage.style.getPropertyValue('--remote-ime-media-height')) : visibleHeight);
    vi.spyOn(media, 'getBoundingClientRect').mockImplementation(measureMedia);
    act(() => {
      controls.setAnchor({ x: 32_768, y: 65_535 });
      controls.onFocus(true);
      visibleHeight = 220;
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(stage.style.getPropertyValue('--remote-ime-media-width')).toBe('640px');
    expect(stage.style.getPropertyValue('--remote-ime-media-height')).toBe('360px');
    expect(stage.style.getPropertyValue('--remote-ime-pan')).toBe('-164px');

    act(() => {
      visibleHeight = 190;
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(stage.style.getPropertyValue('--remote-ime-media-height')).toBe('360px');
    expect(stage.style.getPropertyValue('--remote-ime-pan')).toBe('-194px');

    act(() => {
      visibleHeight = 360;
      viewport.dispatchEvent(new Event('resize'));
    });
    expect(stage.hasAttribute('data-remote-ime-open')).toBe(false);
    expect(stage.style.getPropertyValue('--remote-ime-pan')).toBe('0px');
  } finally {
    rendered.unmount();
    vi.unstubAllGlobals();
  }
});
