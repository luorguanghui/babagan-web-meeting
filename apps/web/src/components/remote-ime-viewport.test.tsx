import { describe, expect, it } from 'vitest';

import { KeyboardViewportAvoider, remoteImePan } from './remote-ime-viewport.js';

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

describe('KeyboardViewportAvoider', () => {
  it('lifts bottom desktop inputs above the keyboard via overscroll unlock and restores on dismiss', () => {
    const avoider = new KeyboardViewportAvoider();
    const initial = { scale: 1, tx: 0, ty: 100 };
    // viewH=800, fitH=600, kbH=360, safePad=52 -> visibleBottom=388; inputY = 100 + 0.95*600 = 670 -> delta = -282 -> ty = -182
    const shifted = avoider.updateForKeyboard(initial, 400, 800, 400, 600, 0.5, 0.95, 360, 36, 52);
    expect(shifted.ty).toBeCloseTo(-182);
    expect(avoider.isImeActive()).toBe(true);

    // Secondary candidate-bar resize must not overwrite the pre-IME snapshot; dismissal restores exact initial ty.
    avoider.updateForKeyboard(shifted, 400, 800, 400, 600, 0.5, 0.95, 400, 36, 52);
    const restored = avoider.updateForKeyboard(shifted, 400, 800, 400, 600, 0.5, 0.95, 0, 36, 52);
    expect(restored).toEqual({ scale: 1, tx: 0, ty: 100 });
    expect(avoider.isImeActive()).toBe(false);
  });

  it('follows horizontal anchor when zoomed in and respects manual pan override', () => {
    const avoider = new KeyboardViewportAvoider();
    const zoomed = { scale: 2, tx: 0, ty: 0 };
    const shifted = avoider.updateForKeyboard(zoomed, 400, 800, 400, 600, 0.9, 0.5, 350, 36, 52);
    // canvasW=800, inputX=720, rightGuard=340 -> tx moves left by -380
    expect(shifted.tx).toBeCloseTo(-380);

    avoider.onUserManualPanDuringIme();
    const userDragged = { scale: 2, tx: -100, ty: -50 };
    const kept = avoider.updateForKeyboard(userDragged, 400, 800, 400, 600, 0.9, 0.9, 350, 36, 52);
    expect(kept.tx).toBe(-100);
    expect(kept.ty).toBe(-50);
  });
});
