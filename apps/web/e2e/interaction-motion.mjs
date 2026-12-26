/* global window, document, requestAnimationFrame, MutationObserver */
// node apps/web/e2e/interaction-motion.mjs [chrome|msedge]
// CSS timelines and the native video anchor need a layout engine, not jsdom.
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
  const page = await browser.newPage({ baseURL: server.resolvedUrls.local[0], viewport: { width: 1240, height: 800 } });
  await page.addInitScript(() => {
    window.effects = [];
    for (const event of ['animationstart', 'transitionstart']) {
      document.addEventListener(event, ({ target }) => window.effects.push(target));
    }
  });
  // Wait for style resolution and animation events, not a hard-coded duration.
  async function checkMotion(selector, reduced) {
    const region = page.locator(selector);
    await region.waitFor({ state: 'visible' });
    if (!reduced) {
      // A slow mount can span several frames on a busy CI machine.
      await page.waitForFunction(sel => {
        const root = document.querySelector(sel);
        return root && window.effects.some(target => root.contains(target));
      }, selector, { timeout: 2500 });
    }
    const active = await region.evaluate(async element => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return window.effects.some(target => element.contains(target));
    });
    assert.equal(active, !reduced, selector + (reduced ? ' should stay still' : ' should respond to the change'));
  }
  for (const reduced of [false, true]) {
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await page.goto('/qa/client.html?scene=three');
    await page.locator('.client-workspace-join-button').click();
    await checkMotion('#client-input-error', reduced);
    await page.locator('.client-workspace-meeting-link').first().click();
    const deviceCheck = page.locator('.device-check-disclosure');
    if (await deviceCheck.evaluate(el => el.open)) {
      await deviceCheck.locator('summary').click();
      await page.locator('.device-check').waitFor({ state: 'hidden' });
    }
    await page.evaluate(() => { window.effects.length = 0; });
    await deviceCheck.locator('summary').click();
    await checkMotion('.device-check', reduced);

    await page.goto('/qa/preview.html?scene=receiver');
    const video = page.locator('.screen-stage video');
    await video.waitFor();
    const original = await video.boundingBox();
    const mic = page.locator('.meeting-action-microphone');
    await page.evaluate(() => {
      // The room fixture blocks all unknown requests, including chat history.
      const fetch = window.fetch;
      window.fetch = (url, init) => String(url).endsWith('/chat')
        ? Promise.resolve(window.Response.json({ now: Date.now(), messages: [{
          id: '11111111-2222-3333-4444-555555555555', sender: 'demo-maya', name: 'Maya', text: 'Hello', sentAt: Date.now()
        }] }))
        : fetch(url, init);
      window.effects.length = 0;
    });
    await mic.click();
    await page.locator('.meeting-action-microphone[data-muted="false"]').waitFor();
    await checkMotion('.meeting-action-microphone .meeting-action-icon', reduced);
    await mic.click();
    await page.locator('.meeting-action-microphone[data-muted="true"]').waitFor();
    await page.locator('.meeting-chat-toggle').click();
    await checkMotion('.meeting-chat', reduced);
    await checkMotion('.chat-bubble', reduced);
    await page.keyboard.press('Escape');
    await page.locator('.meeting-chat').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.meeting-chat-toggle').evaluate(button => button === document.activeElement), true);
    assert.deepEqual(await video.boundingBox(), original);
    assert.equal(await video.evaluate(el => window.effects.some(target => target.contains(el))), false,
      'UI feedback must not animate the video or its ancestors');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.qaStageDetaches), undefined);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.meeting-members-toggle').click();
    await page.locator('.meeting-members-close').click();
    await page.locator('.meeting-chat-toggle').click();
    await checkMotion('.chat-composer', reduced);
    await page.locator('.chat-header button').click();
    await page.locator('.meeting-chat').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.qaStageDetaches), undefined);
    await page.setViewportSize({ width: 1240, height: 800 });

    await page.goto('/qa/preview.html?scene=host&design=sunny');
    const transfer = page.getByRole('button', { name: '将主持人转交给 小夏' });
    await transfer.waitFor({ timeout: 4000 });
    const sidebar = page.locator('.meeting-members-sidebar:not(.meeting-chat)');
    const management = sidebar.locator('.meeting-management > summary');
    const originalToggle = await management.boundingBox();
    assert.equal(await sidebar.locator('ul:visible').count(), 1, 'Host view must not duplicate the roster');
    await management.click();
    await sidebar.locator('.participant-list ul').waitFor();
    assert.equal(await sidebar.locator('ul:visible').count(), 1);
    assert.equal((await management.boundingBox()).y, originalToggle.y);
    await management.click();
    await transfer.waitFor();
    const shareBounds = await video.boundingBox();
    assert.equal(await page.locator('.host-transfer-trigger').count(), 3);
    await transfer.click();
    await checkMotion('.host-transfer-confirm', reduced);
    await page.keyboard.press('Escape');
    assert.equal(await transfer.evaluate(el => document.activeElement === el), true);
    await transfer.click();
    await page.evaluate(() => {
      window.exposedAdminForm = false;
      const root = document.querySelector('.meeting-members-sidebar:not(.meeting-chat)');
      const observer = new MutationObserver(() => {
        const admin = root.querySelector('.participant-admin-end');
        if (!admin) return;
        // A closed ::details-content can retain its child's intrinsic height.
        window.exposedAdminForm = admin.closest('details').open || admin.checkVisibility({ opacityProperty: true });
        observer.disconnect();
      });
      observer.observe(root, { subtree: true, childList: true });
    });
    await page.getByRole('button', { name: '确认转交' }).click();
    await page.locator('.host-menu').waitFor({ state: 'detached' });
    const badges = page.locator('.participant-list .participant-host-badge');
    assert.equal(await badges.count(), 1);
    assert.match(await badges.evaluate(el => el.closest('li').textContent), /小夏/);
    assert.deepEqual(await video.boundingBox(), shareBounds, 'Host feedback must not change the shared video rectangle');
    assert.equal(await page.locator('.meeting-management').evaluate(el => el.open), false);
    assert.equal(await page.evaluate(() => window.exposedAdminForm), false,
      'A role change must not briefly expose the administrator form in the previous open panel');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.qaStageDetaches), undefined);
  }
} finally {
  await browser?.close();
  await server.close();
}
