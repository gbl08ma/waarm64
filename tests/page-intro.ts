// The introduction's Chromium tests (tests/page-intro.test.ts, the smoke set's cheap cases; tests/page-intro-tour.test.ts,
// the slower ones: heavy in the page's and the machines' areas): a fresh profile's page with our store answered empty
// (no request leaves the machine), where the page is, and a path's stepping on the test's clock.
import type { Browser, Locator, Page } from 'playwright-core';
import { OUR_STORE } from '../web/app/demo-store.ts';
import { until } from './until.ts';

/** A fresh profile's page, our store answered empty. */
export async function visitor(browser: Browser) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await ctx.route(OUR_STORE, (r) => r.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: { type: 'waarm64-store', version: 1, demos: [] } }));
  return { ctx, page, errors };
}
export const onPage = (page: Page) => page.evaluate(() => document.body.dataset.page);
export const becomes = (page: Page, name: string) => page.waitForFunction((n) => document.body.dataset.page === n, name, { timeout: 30_000, polling: 50 });
export const hash = (page: Page) => new URL(page.url()).hash;

/**
 * A path's stepping on the test's clock (Playwright's, installed before the page's load): paused once the path is on
 * screen, run on by the test, so neither check waits out the path's 3.2 s steps in real time. `steps` runs the clock a
 * step at a time until the path moves on from where it is (its IntersectionObserver says it's on screen in a frame of
 * its own: a wait on that, not on time), then one step's time more, in which it must step again: a path slower than
 * its 3.2 s would make `stands` pass whatever stopped it; `stands` runs it three steps' time on and says whether the
 * path stayed.
 */
export async function pathClock(page: Page, path: Locator) {
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  const at = () => path.locator('[data-stage][aria-pressed="true"]').getAttribute('data-stage');
  const steps = async () => {
    const from = await at();
    await until(async () => (await page.clock.runFor(3200), (await at()) !== from), `the path to step on from stage ${from}`);
    const next = await at();
    await page.clock.runFor(3200);
    if ((await at()) === next) throw new Error(`the path stood at stage ${next} longer than a step's 3.2 s`);
  };
  const stands = async () => {
    const from = await at();
    await page.clock.runFor(3 * 3200);
    return (await at()) === from;
  };
  return { steps, stands };
}
