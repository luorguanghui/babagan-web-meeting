/* global document, getComputedStyle, CSSTransition, requestAnimationFrame */
// node apps/web/e2e/meeting-panels.mjs [chrome|msedge]
// Inspect the browser's actual transition timeline rather than sleeping for a
// presumed CSS duration. QA fixtures never connect to a room or capture media.
import assert from 'node:assert/strict';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const server = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 46412, hmr: false } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: process.argv[2] ?? 'chrome' });
  const page = await browser.newPage({ baseURL: server.resolvedUrls.local[0] });
  page.setDefaultTimeout(4000);
  await page.goto('/qa/preview.html?scene=receiver&lang=en');
  await page.locator('.screen-stage video').waitFor();
  const more = '.meeting-action-more';
  const drawer = '.meeting-stage-panel';
  const quick = '.meeting-quick-popover';
  const chevrons = ['.meeting-split-microphone .meeting-action-chevron', '.meeting-split-share .meeting-action-chevron'];
  const opener = page.locator(more);

  async function cycle(trigger, panel, native) {
    const result = await page.evaluate(async ({ trigger, panel, native }) => {
      const button = document.querySelector(trigger);
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const click = async () => { button.click(); await Promise.resolve(); };
      const motion = el => el.getAnimations().find(a => a instanceof CSSTransition
        && a.transitionProperty === (native ? '--meeting-panel-open' : 'translate'));
      const position = el => {
        const style = getComputedStyle(el);
        return native ? +style.getPropertyValue('--meeting-panel-open') : parseFloat(style.translate.split(' ')[1] ?? '0');
      };
      function sample(el) {
        const transition = motion(el);
        if (!transition) throw Error(panel + ': missing ' + el.dataset.state + ' motion, ' + getComputedStyle(el).transition);
        transition.pause();
        const duration = transition.effect.getTiming().duration;
        const positions = [0, .25, .5, .75, 1].map(fraction => {
          transition.currentTime = duration * fraction;
          return position(el);
        });
        transition.currentTime = duration / 2;
        return { duration, positions };
      }
      await click();
      const el = document.querySelector(panel);
      if (button.getAttribute('aria-expanded') !== 'true') throw Error('Missing expanded state on ' + trigger);
      const enter = sample(el);
      for (const a of el.getAnimations()) a.finish();
      await frame();
      await click();
      if (!el.inert || el.dataset.state !== 'exiting') throw Error('Second press should close ' + trigger);
      const exit = sample(el);
      // Reverse while partway closed. Retaining the same node is insufficient
      // if the next CSS transition jumps to the hidden end before restarting.
      const before = position(el);
      await click();
      const reopened = document.querySelector(panel) === el && !el.inert;
      const after = position(el);
      if (Math.abs(before - after) > .01 || !motion(el)) throw Error(panel + ' jumped on reversal: ' + before + ' → ' + after);
      await Promise.all(el.getAnimations().map(a => a.finished));
      if (position(el) !== enter.positions[4]) throw Error('Reopened ' + panel + ' did not settle');
      return { enter, exit, reopened };
    }, { trigger, panel, native });
    const progress = points => (points[2] - points[0]) / (points[4] - points[0]);
    assert.equal(result.reopened, true);
    assert.ok(progress(result.enter.positions) > .72, 'Noticeable ease-out on opening ' + JSON.stringify(result.enter));
    assert.ok(progress(result.exit.positions) < .42, 'Noticeable ease-in on closing ' + JSON.stringify(result.exit));
    if (native) {
      assert.equal(result.enter.positions[0], 0);
      assert.equal(result.exit.positions[4], 0);
      assert.equal(await page.locator(panel).evaluate(el => getComputedStyle(el).opacity), '1');
    }
    await page.keyboard.press('Escape');
    await page.locator(panel).waitFor({ state: 'detached' });
    assert.equal(await page.locator(trigger).evaluate(el => el === document.activeElement), true);
  }
  for (const native of [false, true]) {
    await page.locator('.screen-stage').evaluate((el, active) => el.toggleAttribute('data-native-playback', active), native);
    for (const trigger of chevrons) await cycle(trigger, quick, native);
    for (const [width, height] of [[1240, 800], [390, 844], [844, 390]]) {
      await page.setViewportSize({ width, height });
      await cycle(more, drawer, native);
      await opener.click();
      const openPanel = page.locator(drawer + '[data-state="open"]');
      await openPanel.getByRole('button', { name: /WebRTC/ }).click();
      await openPanel.locator('.meeting-drawer-back').click();
      await openPanel.getByRole('button', { name: 'Audio and devices' }).click();
      await page.locator(quick + '[data-state="open"]').waitFor();
      await page.keyboard.press('Escape');
      await page.locator(quick).waitFor({ state: 'detached' });
      await page.locator(drawer).waitFor({ state: 'detached' });
    }
    await page.setViewportSize({ width: 1240, height: 800 });
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [trigger, panel] of [[more, drawer], ...chevrons.map(t => [t, quick])]) {
    await page.locator(trigger).click();
    assert.equal(await page.locator(panel).evaluate(el => el.getAnimations({ subtree: true }).length), 0);
    await page.locator(trigger).click();
    assert.equal(await page.locator(panel).count(), 0);
  }
} finally {
  await browser?.close();
  await server.close();
}
