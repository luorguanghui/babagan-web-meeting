import { describe, expect, it } from 'vitest';

import { remoteImePan } from './remote-ime-viewport.js';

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
