/* global document, getComputedStyle, innerWidth, innerHeight */
// node apps/web/e2e/fullscreen-viewer.mjs [chrome|msedge]
import assert from 'node:assert/strict';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const server = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: process.argv[2] ?? 'chrome' });
  for (const mobile of [true, false]) {
    const page = await browser.newPage({
      baseURL: server.resolvedUrls.local[0], viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 720 },
      isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1,
      userAgent: mobile ? 'Mozilla/5.0 (Linux; Android 15) Chrome/140.0 Mobile' : undefined,
    });
    page.setDefaultTimeout(7000);
    const press = el => mobile ? el.tap() : el.click();
    const stage = page.locator('.screen-stage');
    const rail = stage.locator('.screen-viewer-controls');
    const exit = rail.getByRole('button', { name: '退出全屏' });
    const request = rail.getByRole('button', { name: '请求远控' });
    const cancel = rail.getByRole('button', { name: '取消请求' });
    const video = stage.locator('video');
    await page.goto('/qa/preview.html?scene=viewer&design=sunny' + (mobile ? '&fullscreen=emulated' : ''));
    await press(stage.locator('.screen-stage-fullscreen'));
    await request.waitFor();
    const geometry = async () => {
      const buttons = await rail.locator('button').evaluateAll(nodes => nodes.map(el => {
        const box = el.getBoundingClientRect();
        return { width: box.width, height: box.height, x: box.x, y: box.y,
          topmost: el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
          inside: box.right <= innerWidth && box.bottom <= innerHeight && box.x >= 0 && box.y >= 0,
          icon: el.querySelector('svg')?.getBoundingClientRect().width, color: getComputedStyle(el).color };
      }));
      assert.equal(buttons.length, 2);
      for (const b of buttons) {
        assert.ok(b.topmost && b.inside && b.icon >= 16, JSON.stringify(b));
        assert.equal(b.color, 'rgb(255, 255, 255)');
        assert.ok(b.height >= (mobile ? 44 : 36) && b.width === b.height);
      }
      assert.equal(buttons[0].x, buttons[1].x);
      assert.ok(buttons[1].y >= buttons[0].y + buttons[0].height);
    };
    await geometry();
    if (mobile) {
      await page.setViewportSize({ width: 844, height: 390 });
      await geometry();
      await page.setViewportSize({ width: 320, height: 640 });
      await geometry();
    }
    const bounds = await video.boundingBox();
    await rail.waitFor({ state: 'hidden' });
    if (mobile) await page.touchscreen.tap(160, 300);
    else await page.mouse.move(300, 300);
    await request.waitFor();
    await press(request);
    await cancel.waitFor();
    await rail.getByRole('status').waitFor();
    await page.waitForTimeout(3150);
    assert.ok(await cancel.isVisible(), 'a pending request must keep the cancel action visible');
    assert.deepEqual(await video.boundingBox(), bounds);
    await press(cancel);
    await request.waitFor();
    await press(exit);
    await stage.locator('.screen-stage-fullscreen').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.qaStageDetaches), undefined);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
