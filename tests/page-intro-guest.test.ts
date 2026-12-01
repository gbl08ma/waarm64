// The small machine in the introduction's first screen (web/app/intro/IntroGuest.svelte; docs/frontend.md "The
// introduction"), in Chromium with the real guest (images/build.sh intro; skips without it): it boots by itself and
// its first picture comes before its terminal says anything; a key in the terminal ends the tour and the shell runs a
// command; it stops running while scrolled out of view and while its Pause holds it; a keyboard alone reaches its
// terminal by a button and leaves by Esc; a narrow window's terminal fits; `poweroff` leaves a button that boots it again; leaving the
// introduction ends its worker. With less motion asked for, it waits for its button. Where it can't run (no shared
// memory, or its file missing), the machine's plate shows in its place.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { type Browser, type BrowserContextOptions, type Page } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { OUR_STORE } from '../web/app/demo-store.ts';
import { t } from '../web/i18n.ts';

const skip = existsSync(new URL('../target/images/intro/intro.img.gz', import.meta.url)) ? false : 'SKIPPED: run images/build.sh intro';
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

/** A fresh profile's page on the introduction, our store answered empty. */
async function intro(options: BrowserContextOptions = {}, setup?: (page: Page) => Promise<unknown>) {
  const ctx = await browser.newContext(options);
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await ctx.route(OUR_STORE, (r) => r.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: { type: 'waarm64-store', version: 1, demos: [] } }));
  await page.addInitScript(() => {
    // The guest's stats as its worker posts them (one a second, paused too: web/app/intro/guest-control.ts), to wait
    // on them rather than on the clock.
    const ticks: number[] = [];
    (window as unknown as { __ticks: number[] }).__ticks = ticks;
    const Real = window.Worker;
    window.Worker = class extends Real {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (!/guest-worker/.test(String(url))) return;
        this.addEventListener('message', (e: MessageEvent<{ type: string; stats?: { steps: number } }>) => {
          if (e.data.type === 'stats' && e.data.stats) ticks.push(e.data.stats.steps);
        });
      }
    };
  });
  await setup?.(page);
  await page.goto(`${base}/web/app/?autostart=1#intro`);
  await page.locator('[data-intro] h1').waitFor({ timeout: 30_000 });
  return { ctx, page, errors };
}
const frame = (page: Page) => page.locator('[data-intro] figure[data-guest]');
const state = (page: Page, s: string) => page.locator(`[data-intro] figure[data-guest="${s}"]`).waitFor({ timeout: 30_000 });
const mark = (page: Page, m: string) => page.locator(`[data-intro] figure[data-mark="${m}"]`).waitFor({ timeout: 30_000 });
const terminalText = (page: Page) => frame(page).locator('.xterm-rows').innerText();
const guestWorkers = (page: Page) => page.workers().filter((w) => /guest-worker/.test(w.url())).length;
/**
 * The guest's workers that still run code. Playwright's list alone isn't enough: about one run in five it keeps a
 * worker the page ended (`terminate()` right after the worker's last message), which then answers nothing.
 */
async function answering(page: Page) {
  const alive = await Promise.all(
    page.workers().filter((w) => /guest-worker/.test(w.url())).map((w) =>
      Promise.race([w.evaluate(() => true).catch(() => false), new Promise<boolean>((r) => setTimeout(() => r(false), 2000))]),
    ),
  );
  return alive.filter(Boolean).length;
}
/**
 * Waits until the guest stands still (paused, or out of view) and stays so: two stats in a row with the same steps,
 * then a third, all sent after `since` ticks. Each stat is the worker's (one a second), so a guest that still ran would
 * show it in the next; no wait on the clock. Returns the steps it stood at.
 */
async function stoodStill(page: Page, since: number, what: string): Promise<number> {
  const stood = await page.waitForFunction((since) => {
    const t = (window as unknown as { __ticks: number[] }).__ticks.slice(since);
    for (let i = 1; i < t.length; i++) if (t[i] === t[i - 1]) return { at: since + i, steps: t[i] };
    return false;
  }, since, { timeout: 15_000, polling: 50 }).then((h) => h.jsonValue() as Promise<{ at: number; steps: number }>)
    .catch(async () => assert.fail(`${what}: its steps never stood still: ${await page.evaluate(() => (window as unknown as { __ticks: number[] }).__ticks.join(', '))}`));
  await page.waitForFunction((n) => (window as unknown as { __ticks: number[] }).__ticks.length > n, stood.at + 1, { timeout: 10_000, polling: 50 });
  assert.equal(await page.evaluate((n) => (window as unknown as { __ticks: number[] }).__ticks[n], stood.at + 1), stood.steps, `the guest ran ${what}: ${await page.evaluate(() => (window as unknown as { __ticks: number[] }).__ticks.join(', '))} (stood at ${stood.at})`);
  return stood.steps;
}
const ticks = (page: Page) => page.evaluate(() => (window as unknown as { __ticks: number[] }).__ticks.length);
/** A message's words without its markers. */
const plain = (key: string) => t(key).replace(/<\/?[a-z-]+>/g, '');

test('the machine boots by itself, a key gives its shell, it rests out of view, powers off and starts again, and ends with the introduction', { skip }, async () => {
  const { ctx, page, errors } = await intro();
  await state(page, 'running');
  await mark(page, 'scope');
  assert.equal((await terminalText(page)).trim(), '', 'nothing on the terminal while the first picture runs alone');
  assert.equal((await frame(page).locator('.caption').innerText()).trim(), plain('intro:IntroGuest.caption.scope'));
  // Nor its counters, which would give the picture away before the tour does.
  await page.waitForFunction(() => Number(document.querySelector<HTMLElement>('[data-intro] figure .counters')?.dataset.steps) > 0, null, { timeout: 10_000 });
  assert.equal((await frame(page).locator('.counters').innerText()).trim(), '', 'the counters show before the reveal');

  // A key typed in the terminal ends the tour; the shell answers.
  await frame(page).locator('.serial').click();
  await page.keyboard.press('Space');
  await mark(page, 'shell');
  // The terminal has the keyboard: the shell's line says how to leave it.
  assert.equal((await frame(page).locator('.caption').innerText()).trim().replace(/\s+/g, ' '), plain('intro:IntroGuest.caption.typing'));
  await page.waitForFunction(() => /\d/.test(document.querySelector('[data-intro] figure .counters')?.textContent ?? ''), null, { timeout: 10_000 }); // the counters, now
  await page.keyboard.type('echo ok-$((6*7))\n');
  await page.waitForFunction(() => /ok-42/.test(document.querySelector('[data-intro] figure .xterm-rows')?.textContent ?? ''), null, { timeout: 30_000 });
  await page.waitForFunction(() => Number(document.querySelector<HTMLElement>('[data-intro] figure .counters')?.dataset.steps) > 0, null, { timeout: 10_000 });

  // Out of view it runs nothing: its counters stand still; back in view they move.
  const shown = await ticks(page);
  await page.locator('[data-action="intro-end-demos"]').scrollIntoViewIfNeeded();
  const rested = await stoodStill(page, shown, 'while out of view');
  await page.waitForFunction((n) => Number(document.querySelector<HTMLElement>('[data-intro] figure .counters')?.dataset.steps) === n, rested, { timeout: 10_000 });
  await frame(page).scrollIntoViewIfNeeded();
  await page.waitForFunction((n) => Number(document.querySelector<HTMLElement>('[data-intro] figure .counters')?.dataset.steps) > n, rested, { timeout: 10_000 });

  // Powered off from its shell: a button boots it again.
  await frame(page).locator('.serial').click();
  await page.keyboard.type('poweroff\n');
  await state(page, 'off');
  for (const end = Date.now() + 5000; (await answering(page)) && Date.now() < end; ) await page.waitForTimeout(100); // its teardown answers, or 2 s pass
  assert.equal(await answering(page), 0, 'the worker of the run that ended is gone');
  await page.locator('[data-action="intro-guest-start"]').click();
  await state(page, 'running');
  assert.equal(await answering(page), 1, 'one worker for the new run');

  // Leaving the introduction ends it.
  await page.locator('[data-action="skip-intro"]').click();
  await page.waitForFunction(() => document.body.dataset.page === 'demos', null, { timeout: 30_000 });
  for (const end = Date.now() + 5000; guestWorkers(page) && Date.now() < end; ) await page.waitForTimeout(100);
  assert.equal(await answering(page), 0, "the guest's worker outlived the introduction");
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("the keyboard reaches the terminal by its button alone: Tab never lands in the terminal, Esc leaves it (#147)", { skip }, async () => {
  const { ctx, page, errors } = await intro();
  await state(page, 'running');
  await mark(page, 'scope');
  await page.locator('[data-action="intro-demos"]').focus();
  const focused = () => page.evaluate(() => {
    const a = document.activeElement;
    if (a?.closest('[data-intro] figure .serial')) return 'terminal';
    return a?.getAttribute('data-action') ?? (a?.closest('[data-section]') ? 'section' : '');
  });
  const seen: string[] = [];
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    seen.push(await focused());
  }
  assert.ok(!seen.includes('terminal'), `Tab stopped in the terminal: it keeps the keys, and the first one ends the tour (${seen.join(', ')})`);
  assert.ok(seen.includes('intro-guest-pause') && seen.includes('intro-guest-type'), `Tab passed the frame's buttons by: ${seen.join(', ')}`);
  assert.ok(seen.includes('section'), 'Tab went on into the sections');
  assert.equal(await frame(page).getAttribute('data-mark'), 'scope', 'the tour goes on');
  // Its button gives the terminal the keyboard; a key there ends the tour, and the shell's line says how to leave.
  await page.locator('[data-action="intro-guest-type"]').focus();
  await page.keyboard.press('Enter');
  assert.equal(await focused(), 'terminal', "the button didn't give the terminal the keyboard");
  await page.keyboard.press('ArrowUp');
  await mark(page, 'shell');
  const caption = () => frame(page).locator('.caption').innerText().then((s) => s.trim().replace(/\s+/g, ' '));
  assert.equal(await caption(), plain('intro:IntroGuest.caption.typing'));
  await page.keyboard.type('echo ok-$((6*7))\n');
  // A key of several bytes ended the tour whole: none of it was left on the shell's line (#150).
  await page.waitForFunction(() => /ok-42/.test(document.querySelector('[data-intro] figure .xterm-rows')?.textContent ?? ''), null, { timeout: 30_000 });
  assert.doesNotMatch(await terminalText(page), /not found/);
  // Esc gives the keyboard back, to the button; Tab goes on from there.
  await page.keyboard.press('Escape');
  assert.equal(await focused(), 'intro-guest-type', "Esc didn't leave the terminal for its button");
  assert.equal(await caption(), plain('intro:IntroGuest.caption.shell'));
  await page.keyboard.press('Tab');
  assert.notEqual(await focused(), 'terminal');
  // A click still gives the terminal the keyboard.
  await frame(page).locator('.serial').click();
  assert.equal(await focused(), 'terminal');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('its Pause holds the machine until Continue (#146)', { skip }, async () => {
  const { ctx, page, errors } = await intro();
  await state(page, 'running');
  await page.waitForFunction(() => Number(document.querySelector<HTMLElement>('[data-intro] figure .counters')?.dataset.steps) > 0, null, { timeout: 10_000 });
  const button = page.locator('[data-action="intro-guest-pause"]');
  assert.equal((await button.innerText()).trim(), t('intro:IntroGuest.pause'));
  const running = await ticks(page);
  await button.click();
  assert.equal((await button.innerText()).trim(), t('intro:IntroGuest.continue'));
  const held = await stoodStill(page, running, 'while paused');
  await button.click();
  await page.waitForFunction((n) => Number(document.querySelector<HTMLElement>('[data-intro] figure .counters')?.dataset.steps) > n, held, { timeout: 10_000 });
  assert.equal((await button.innerText()).trim(), t('intro:IntroGuest.pause'));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('in a narrow window the terminal fits: fewer columns, told to the guest (#145)', { skip }, async () => {
  const { ctx, page, errors } = await intro({ viewport: { width: 400, height: 900 } });
  await state(page, 'running');
  const fit = await frame(page).locator('.serial').evaluate((box) => {
    const inner = box.getBoundingClientRect().right - parseFloat(getComputedStyle(box).paddingRight);
    return { inner, screen: box.querySelector('.xterm-screen')!.getBoundingClientRect().right };
  });
  assert.ok(fit.screen <= fit.inner + 0.5, `the terminal's right end is cut: it ends at ${fit.screen}, its room at ${fit.inner}`);
  await frame(page).locator('.serial').click();
  await page.keyboard.press('Space');
  await mark(page, 'shell');
  await page.keyboard.type('stty size\n');
  await page.waitForFunction(() => /\n8 \d+/.test(document.querySelector<HTMLElement>('[data-intro] figure .xterm-rows')?.innerText ?? ''), null, { timeout: 30_000 });
  const cols = Number(/\n8 (\d+)/.exec(await terminalText(page))![1]);
  assert.ok(cols >= 20 && cols < 64, `the guest was told ${cols} columns`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with less motion asked for, the machine waits for its button', { skip }, async () => {
  const { ctx, page, errors } = await intro({ reducedMotion: 'reduce' });
  await state(page, 'waiting');
  await page.waitForTimeout(1500);
  assert.equal(await frame(page).getAttribute('data-guest'), 'waiting', 'it started by itself');
  assert.equal(guestWorkers(page), 0);
  assert.equal((await page.locator('[data-action="intro-guest-start"]').innerText()).trim(), t('intro:IntroGuest.start'));
  await page.locator('[data-action="intro-guest-start"]').click();
  await state(page, 'running');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("where the machine can't run, its plate shows instead: no shared memory; its file missing", async () => {
  // A browser without cross-origin isolation's shared memory.
  const a = await intro({}, (page) => page.addInitScript(() => Object.defineProperty(window, 'crossOriginIsolated', { get: () => false })));
  await a.page.locator('[data-intro] .hero dl').waitFor({ timeout: 30_000 });
  assert.equal(await frame(a.page).count(), 0);
  assert.equal(guestWorkers(a.page), 0);
  assert.deepEqual(a.errors, []);
  await a.ctx.close();
  // The guest's file isn't there (a build without the image): the frame gives way to the plate.
  const b = await intro({}, (page) => page.context().route('**/intro.img.gz*', (r) => r.fulfill({ status: 404, body: 'none' })));
  await b.page.locator('[data-intro] .hero dl').waitFor({ timeout: 30_000 });
  assert.equal(await frame(b.page).count(), 0);
  assert.deepEqual(b.errors, []);
  await b.ctx.close();
});
