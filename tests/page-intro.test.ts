// The introduction (web/app/IntroPage.svelte; docs/frontend.md "The introduction"), in Chromium without a guest, its
// cheap cases (the smoke set: a page load each, three in all to stay under its 20 s in scripts/ci.sh; the others, a
// visit's way in and out, the sections, the deep dives, the comparison's day, How it was made:
// tests/page-intro-tour.test.ts): the introduction's path `/intro`, a path's Pause and its stepping only in a tab that
// shows, the wording. Our store is answered empty by the test (no request leaves the machine).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type Browser } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { t } from '../web/i18n.ts';
import { pathClock, visitor } from './page-intro.ts';

let browser: Browser;
let base: string;
let close: () => void;
before(async () => {
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
});
after(async () => {
  await browser?.close();
  close?.();
});

test('the introduction\'s path, /intro, opens it at the page\'s own address with #intro; Skip leaves from there', async () => {
  const { ctx, page, errors } = await visitor(browser);
  await page.goto(`${base}/intro`);
  await page.locator('[data-intro] h1').waitFor({ timeout: 30_000 });
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, '/web/app/#intro');
  await page.locator('[data-action="skip-intro"]').click();
  await page.locator('[data-intro]').waitFor({ state: 'detached', timeout: 10_000 });
  assert.ok(!/intro/.test(page.url()), page.url());
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("a path's Pause holds it, Play lets it step again; a hidden tab's path stands still (#146, #150)", async () => {
  const { ctx, page, errors } = await visitor(browser);
  await page.clock.install(); // the path's interval is the test's to run
  await page.goto(`${base}/web/app/?autostart=1#intro`);
  await page.locator('[data-intro] h1').waitFor({ timeout: 30_000 });
  await page.locator('[data-action="intro-how"]').click();
  const path = page.locator('[data-topic="intro-how-cpu"] .path');
  await path.scrollIntoViewIfNeeded();
  const { steps, stands } = await pathClock(page, path);
  await steps();
  const play = path.locator('[data-action="path-play"]');
  assert.equal(await play.getAttribute('aria-label'), t('intro:IntroPath.pause'));
  await play.click();
  assert.equal(await play.getAttribute('aria-label'), t('intro:IntroPath.play'));
  assert.ok(await stands(), 'it stepped after its Pause');
  await play.click();
  await steps(); // Play lets it step again
  // The tab hidden: its interval doesn't run on unseen.
  const hide = (hidden: boolean) =>
    page.evaluate((h) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await hide(true);
  assert.ok(await stands(), 'it stepped in a hidden tab');
  await hide(false);
  await steps(); // again once the tab shows
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('wording: the introduction', async () => {
  const { ctx, page } = await visitor(browser);
  await page.goto(`${base}/web/app/?autostart=1#intro`);
  await page.locator('[data-intro] h1').waitFor({ timeout: 30_000 });
  assert.equal(await page.locator('[data-intro] h1').innerText(), 'A whole 64-bit ARM computer in a browser tab');
  assert.equal((await page.locator('[data-action="skip-intro"]').innerText()).trim(), 'Skip to the demos');
  assert.equal((await page.locator('[data-action="intro-demos"]').innerText()).trim(), 'Try a demo');
  await ctx.close();
});
