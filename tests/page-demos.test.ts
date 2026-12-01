// The demo store's page (docs/frontend.md "The demo store"), in Chromium without a guest, the smoke set's cheap cases
// (the harness: tests/page-demos.ts): `?store=` another store warns before anything past its JSON is fetched; the
// failure paths in words (the store's server down and Try again, the demo's files gone, the download cut off); the list
// beside the chosen demo's pane, and one column when narrow. The rest, a page load or a download each and slower:
// tests/page-demos-tour.test.ts (heavy); with a guest: tests/page-demos-guest.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { t } from '../web/i18n.ts';
import { demoStore, env, focused, machines, NARROW, onPage, OTHER, text, visitor, type Site } from './page-demos.ts';

demoStore();

test("?store= another store: its warning before anything past its JSON; accepted, its demos", async () => {
  const other: Site = { requests: [] };
  const { ctx, page, errors } = await visitor(undefined, other);
  await page.goto(`${env.base}/demos?store=${encodeURIComponent(`${OTHER}/store.json`)}&id=alpine-term`);
  await page.locator('[data-field="not-ours"]').waitFor({ timeout: 30_000 });
  // What the warning's rendering asks for has reached the route by now: two frames past it, every image on the page
  // done, a settle (a check that nothing was fetched: docs/testing.md "Waiting in tests"), then a request of our own
  // to the store's server, routed after whatever went before it.
  const LAST = `${OTHER}/the-test-last`;
  await page.evaluate(async (last) => {
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
    await Promise.all([...document.images].map((i) => i.decode().catch(() => undefined)));
    await new Promise((r) => setTimeout(r, 500));
    await fetch(last).catch(() => undefined);
  }, LAST);
  assert.deepEqual(other.requests.filter((u) => u !== LAST), [`${OTHER}/store.json`], 'its JSON only');
  await page.locator('[data-action="accept-store"]').click();
  await page.locator('article[data-demo="alpine-term"] img').waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('img')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 10_000, polling: 50 });
  assert.ok(other.requests.includes(`${OTHER}/alpine/thumb.png`), 'its thumbnail once accepted');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("failures in words: the store's server down (Try again), the demo's files gone, the download cut off; none leaves a machine", async () => {
  const ours: Site = { requests: [], down: true };
  const { ctx, page, errors } = await visitor(ours);
  await page.goto(`${env.base}/demos?id=alpine-term`);
  await page.locator('[data-field="store-error"]').waitFor({ timeout: 30_000 });
  assert.match(await text(page, '[data-field="store-error"]'), new RegExp(t('machines:demo-store.failed')));
  ours.down = false;
  ours.gone = true;
  await page.locator('[data-action="retry"]').click();
  await page.locator('[data-action="start-demo"]:not([disabled])').click();
  await page.locator('.start [role="alert"]').waitFor({ timeout: 30_000 });
  assert.match(await text(page, '.start [role="alert"]'), new RegExp(t('machines:template.gone')));
  ours.gone = false;
  ours.cut = true;
  await page.locator('[data-action="start-demo"]:not([disabled])').click();
  await page.waitForFunction((w) => document.querySelector('.start [role="alert"]')?.textContent?.includes(w), t('machines:template.cutOff'), { timeout: 30_000, polling: 50 });
  assert.equal((await machines(page)).length, 0, 'no machine from a failed download');
  assert.equal(await onPage(page), 'demos');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("the list beside the chosen demo's pane: the first shown with none named, another a click on its row, no way back needed; one column when narrow", async () => {
  const { ctx, page, errors } = await visitor();
  await page.goto(`${env.base}/web/app/?autostart=1#demos`);
  await page.locator('article[data-demo="alpine-term"]').waitFor({ timeout: 30_000 });
  assert.match(page.url(), /#demos$/, "the address names no demo: the store's first shows by default");
  assert.equal(await page.locator('.cards [data-demo="alpine-term"]').getAttribute('aria-current'), 'true', 'its row is the chosen one');
  assert.equal(await page.locator('.cards [data-demo="alpine-two"]').getAttribute('aria-current'), 'false');
  assert.notEqual(await page.evaluate(() => document.activeElement?.closest('article')?.tagName), 'ARTICLE', 'shown by default, the pane takes no focus');
  await page.locator('.cards [data-demo="alpine-two"]').click();
  await page.locator('article[data-demo="alpine-two"]').waitFor();
  assert.match(page.url(), /#demos\?id=alpine-two$/);
  assert.equal(await page.locator('.cards [data-demo]').count(), 2, 'the list stays beside it');
  assert.equal(await page.locator('[data-action="all-demos"]').count(), 0, 'no trip back to make');
  assert.equal(await focused(page), 'alpine-two', 'the focus stays on the row');
  assert.equal(await page.locator('.cards [data-demo="alpine-two"]').getAttribute('aria-current'), 'true');
  await page.locator('.cards [data-demo="alpine-term"]').click();
  await page.locator('article[data-demo="alpine-term"]').waitFor();
  assert.equal(await page.locator('article[data-demo]').count(), 1, 'one pane, the chosen demo\'s');
  await page.goBack();
  await page.locator('article[data-demo="alpine-two"]').waitFor({ timeout: 10_000 });

  await page.setViewportSize(NARROW); // one column: the chosen demo's pane alone, with its way back
  await page.locator('[data-action="all-demos"]').waitFor();
  assert.equal(await page.locator('.cards').count(), 0);
  await page.locator('[data-action="all-demos"]').click();
  await page.locator('.cards [data-demo="alpine-two"]').waitFor();
  assert.equal(await page.locator('article[data-demo]').count(), 0, 'the list alone: none shown by default in one column');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('article[data-demo="alpine-term"]').waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
});
