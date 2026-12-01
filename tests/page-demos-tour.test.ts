// The demo store's page (docs/frontend.md "The demo store"; DEMO loop 6), in Chromium without a guest, its slower cases:
// heavy in the machines' and the page's areas (the harness: tests/page-demos.ts; the smoke set's cheap cases:
// tests/page-demos.test.ts). A first visit opens the introduction, which leads to the store; a row opens the demo's
// pane (its checks), Start makes the machine, opens it in the demo's view and its first start is the template's
// restore; a reload keeps the machine and doesn't open the store; the store reached again by `/demos` marks the card,
// and asks Open my machine or Start a fresh copy (named with a suffix). `?id=` opens a demo, an unknown id says so over
// the cards. Home's Demos opens the store and its Back returns to Home. New machine offers the store's demo as a
// template (DEMO loop 13): a machine with its settings, cold, not the demo's; the store down, its empty machine still
// made. Started before says what changed; leaving a download asks; Back and Forward retrace the store; Things to try.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { t } from '../web/i18n.ts';
import { until } from './until.ts';
import { demoStore, env, focused, machines, NARROW, onPage, OTHER, OURS, ready, starts, text, visitor, type Site } from './page-demos.ts';

demoStore();

test("a first visit's introduction leads to the store; a card's Start makes the machine, opened in its view, restored at its first start; a reload keeps it; started before asks", async () => {
  const { ctx, page, errors } = await visitor();
  await page.goto(`${env.base}/web/app/?autostart=1&firstvisit=1`);
  await page.locator('[data-action="skip-intro"]').click({ timeout: 30_000 }); // the introduction first (tests/page-intro.test.ts)
  await page.locator('.cards [data-demo="alpine-term"]').waitFor({ timeout: 30_000 });
  assert.equal(await onPage(page), 'demos', "the first visit's introduction ends on the store");
  assert.equal(await page.locator('.cards [data-demo="alpine-term"] img').getAttribute('alt'), '', "decorative: the button's name is the demo's (#15)");
  await page.locator('.cards [data-demo="alpine-term"]').focus();
  await page.keyboard.press('Enter'); // the card is reached and opened by the keyboard
  await page.locator('[data-action="start-demo"]:not([disabled])').waitFor({ timeout: 10_000 });
  assert.match(page.url(), /#demos\?id=alpine-term$/, 'the address names the demo');
  assert.match(await text(page, '[data-field="checks-met"] summary'), new RegExp(t('machines:DemoChecks.met')), 'every check met: one line');
  assert.equal(await page.locator('[data-check="opfs"]').isVisible(), false, 'the checks folded under it');
  await page.locator('[data-field="checks-met"] summary').click();
  assert.equal(await page.locator('[data-check="opfs"]').getAttribute('data-level'), 'ok');
  assert.equal(await page.locator('[data-check="isolation"]').count(), 0, "the shared memory's check is said only when it fails");
  await page.locator('[data-action="start-demo"]').click();
  await page.waitForFunction(() => (window as unknown as { __starts: unknown[] }).__starts.length === 1, null, { timeout: 30_000, polling: 50 });
  const [start] = await starts(page);
  assert.equal(start.snapshot, true, "the first start is the template's restore");
  assert.equal(await onPage(page), 'machine');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'terminal', "the demo's view (serial)");
  const [m] = await machines(page);
  assert.deepEqual(m.fromDemo, { store: `${OURS}/store.json`, id: 'alpine-term' });
  assert.match(page.url(), new RegExp(`[?&]m=${m.id}$`));

  await page.reload();
  await ready(page);
  assert.equal(await onPage(page), 'machine', 'a reload keeps the machine, not the store');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'terminal', "a reload keeps the demo's view (this tab's, not the visitor's preference)");
  assert.equal((await starts(page))[0]?.snapshot, false, 'its own start now, no restore');

  await page.goto(`${env.base}/demos`);
  await page.locator('.cards [data-demo="alpine-term"] [data-mark="mine"]').waitFor({ timeout: 30_000 });
  assert.match(page.url(), /\/web\/app\/demos$/, "the store's own path");
  await page.locator('.cards [data-demo="alpine-term"]').click();
  await page.locator('[data-field="started-before"]').waitFor();
  assert.equal(await page.locator('[data-action="open-mine"]').evaluate((b) => b.classList.contains('primary')), true, 'Open my machine is the default');
  await page.locator('[data-action="fresh-copy"]:not([disabled])').click();
  await page.waitForFunction(() => document.body.dataset.page === 'machine', null, { timeout: 30_000, polling: 50 });
  await page.waitForURL(/\/web\/app\/\?m=/, { timeout: 30_000 }); // the page's own address again, the copy's
  const names = (await machines(page)).map((x) => x.name).sort();
  assert.deepEqual(names, ['Alpine', 'Alpine (2)'], 'the fresh copy named with a suffix');

  await page.setViewportSize(NARROW); // one column: the pane replaces the list, and its default button takes the focus
  await page.goto(`${env.base}/web/app/?autostart=1#demos?id=alpine-term`);
  await page.locator('[data-action="open-mine"]').waitFor({ timeout: 30_000 });
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-action') === 'open-mine', null, { timeout: 5_000, polling: 50 }).catch(() => undefined);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-action')), 'open-mine', 'Open my machine has the focus (Enter opens it)');
  await page.locator('[data-action="open-mine"]').click();
  await page.waitForFunction(() => document.body.dataset.page === 'machine', null, { timeout: 30_000, polling: 50 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('?id= opens a demo, an unknown one says so where its pane would be; Home\'s Demos opens the store; the toolbar\'s Home leads out to Home and its wordmark to the machine, and both toggle Home', async () => {
  const { ctx, page, errors } = await visitor();
  await page.goto(`${env.base}/demos?id=alpine-term`);
  await page.locator('article[data-demo="alpine-term"]').waitFor({ timeout: 30_000 });
  await page.goto(`${env.base}/demos?id=nope`);
  await page.locator('[data-field="unknown-id"]').waitFor({ timeout: 30_000 });
  assert.equal(await text(page, '[data-field="unknown-id"]'), t('machines:DemosPage.unknown', { id: 'nope' }));
  assert.equal(await page.locator('[data-field="no-demo"] [data-field="unknown-id"]').count(), 1, "said where the demo's pane would be");
  assert.equal(await page.locator('.cards [data-demo="alpine-term"]').count(), 1, 'the list beside it');
  assert.equal(await page.locator('article[data-demo]').count(), 0, 'no demo shown in its place');
  await page.goto(`${env.base}/web/app/?autostart=1#home`);
  await ready(page);
  await page.locator('[data-machine="demos"]').click();
  await page.locator('.cards [data-demo="alpine-term"]').waitFor({ timeout: 30_000 });
  await page.locator('#machines-open').click(); // the toolbar's Home leads out of the store to Home
  assert.equal(await onPage(page), 'machines', 'Home from the store');
  await page.locator('[data-machine="demos"]').click();
  await page.locator('.cards [data-demo="alpine-term"]').waitFor({ timeout: 30_000 });
  assert.equal(await page.locator('#wordmark').getAttribute('data-action'), 'back');
  await page.locator('#wordmark').click(); // the wordmark, back to the machine
  assert.equal(await onPage(page), 'machine', 'the machine from the store');
  assert.equal(await page.locator('#wordmark').getAttribute('title'), t('toolbar:Wordmark.home'));
  await page.locator('#wordmark').click();
  assert.equal(await onPage(page), 'machines', 'the wordmark opens Home from the machine');
  assert.equal(await page.locator('#machines-open').getAttribute('aria-pressed'), 'true');
  await page.locator('#machines-open').click(); // the Home button, pressed: a toggle
  assert.equal(await onPage(page), 'machine', 'Home pressed again goes back to the machine');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("New machine: a store's template makes a machine with its settings that boots (no snapshot, not the demo's); the store down, the empty machine still works", async () => {
  const s: Site = { requests: [] };
  const { ctx, page, errors } = await visitor(s);
  await page.goto(`${env.base}/web/app/?autostart=1#home`);
  await ready(page);
  await page.locator('[data-action="new-machine"]').click();
  await page.locator('#new-machine [data-template="alpine-term"]').click({ timeout: 30_000 });
  await page.locator('#new-machine').waitFor({ state: 'detached', timeout: 30_000 });
  const [m] = await machines(page);
  const r = m as typeof m & { ncpus: number; ramMiB: number; display: string; adapters?: { connection?: string }[] };
  assert.equal(r.name, 'Alpine');
  assert.deepEqual([r.ncpus, r.ramMiB, r.display], [(env.def.machine as { ncpus: number }).ncpus, (env.def.machine as { ramMiB: number }).ramMiB, (env.def.machine as { display: string }).display], "the definition's settings");
  assert.equal(r.fromDemo, undefined, "not the demo's");
  assert.equal(r.restoreFirst, undefined, 'no template snapshot to restore');
  assert.ok(!r.adapters?.some((a) => a.connection), 'no demo network');
  assert.equal(await page.locator(`[data-machine="${m.id}"]`).count(), 1, 'listed, and chosen');
  await page.locator('[data-action="open"]').click();
  await page.waitForFunction(() => (window as unknown as { __starts: unknown[] }).__starts.length === 1, null, { timeout: 30_000, polling: 50 });
  assert.equal((await starts(page))[0].snapshot, false, 'a cold boot');
  assert.ok(!s.requests.some((u) => u.includes('snapshot.json') || u.includes('/pieces/')), "the demo's snapshot never fetched");
  assert.deepEqual(errors, []);
  await ctx.close();

  const down = await visitor({ down: true, requests: [] });
  await down.page.goto(`${env.base}/web/app/?autostart=1#home`);
  await ready(down.page);
  await down.page.locator('[data-action="new-machine"]').click();
  await down.page.locator('[data-field="templates-error"]').waitFor({ timeout: 30_000 });
  assert.match(await text(down.page, '[data-field="templates-error"]'), new RegExp(t('machines:demo-store.failed')));
  await down.page.locator('#new-machine [data-template="empty"]').click();
  await down.page.locator('#new-machine').waitFor({ state: 'detached', timeout: 30_000 });
  const [blank] = await machines(down.page);
  assert.equal((blank as unknown as { attachments: unknown[] }).attachments.length, 0, 'an empty machine, no disks');
  assert.deepEqual(down.errors, []);
  await down.ctx.close();
});

test("started before says whether the machine has changes since the demo started; a start outside the store (its address, Home) of a demo machine whose files are gone says so", async () => {
  const ours: Site = { requests: [] };
  const { ctx, page, errors } = await visitor(ours);
  await page.goto(`${env.base}/demos?id=alpine-term`);
  await page.locator('[data-action="start-demo"]:not([disabled])').click({ timeout: 30_000 });
  await page.waitForFunction(() => document.body.dataset.page === 'machine', null, { timeout: 30_000, polling: 50 });
  const [m] = await machines(page);
  const changes = async () => {
    await page.goto(`${env.base}/demos?id=alpine-term`);
    await page.locator('[data-field="changes"]').waitFor({ timeout: 30_000 });
    return { said: await text(page, '[data-field="changes"]'), is: await page.locator('[data-field="changes"]').getAttribute('data-changes') };
  };
  // The stand-in fills nothing: a fork left at generation 0 is a restore cut off before its fill, which the next load
  // undoes (review cut-jobs 1). As the worker would leave it, filled (generation 1), then written by the guest (2): moved on.
  // Once the start reached the worker (the fork recorded and attached by then).
  await page.waitForFunction(() => (window as unknown as { __starts: unknown[] }).__starts.length === 1, null, { timeout: 30_000, polling: 50 });
  await page.evaluate(async (id) => {
    const { Store } = await import('/web/app/store.ts' as string);
    const { encodeMeta } = await import('/web/overlay.ts' as string);
    const store = await Store.open();
    const fork = (await store.get('machines', id)).attachments[0].overlay;
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('overlays', { create: true })).getDirectoryHandle(fork, { create: true });
    const w = await (await dir.getFileHandle('meta', { create: true })).createWritable();
    await w.write(encodeMeta({ generation: 2, merging: '', size: 0 }));
    await w.close();
    store.close();
  }, m.id);
  assert.deepEqual(await changes(), { said: t('machines:DemoChanges.disk'), is: 'disk' });
  const mark = (restoreFirst: string | undefined) => page.evaluate(async ([id, restoreFirst]) => {
    const { Store } = await import('/web/app/store.ts' as string);
    const store = await Store.open();
    await store.put('machines', { ...(await store.get('machines', id)), restoreFirst });
  }, [m.id, restoreFirst] as const);
  await mark('not-started'); // made, its first start not taken: the demo as it is
  assert.equal((await changes()).is, 'none');
  await mark(undefined);
  const suspend = (on: boolean) => page.evaluate(async ([id, on]) => {
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('machines', { create: true })).getDirectoryHandle(id, { create: true });
    if (!on) return dir.removeEntry('suspend');
    const w = await (await dir.getFileHandle('suspend', { create: true })).createWritable();
    await w.write(new Uint8Array([1, 2, 3]));
    await w.close();
  }, [m.id, on] as const);
  await suspend(true);
  assert.equal((await changes()).is, 'suspended');
  await suspend(false);

  ours.diskGone = true; // the demo retired: its disk's files gone from the server
  await page.goto(`${env.base}/web/app/?autostart=1&m=${m.id}`); // the machine's own address: its start, as Home's Start
  await page.waitForFunction((w) => document.querySelector('#message')?.textContent?.includes(w), t('machines:template.gone'), { timeout: 30_000, polling: 50 });
  assert.equal(await page.evaluate(() => document.body.dataset.state), 'failed');
  assert.equal((await starts(page)).length, 0, "no start reached the worker (this load's)");
  ours.diskGone = false;
  await page.locator('#message-actions button', { hasText: t('machine:problems.retry') }).click();
  await page.waitForFunction(() => (window as unknown as { __starts: unknown[] }).__starts.length === 1, null, { timeout: 30_000, polling: 50 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

// REVIEW.md (review/demo-page-2) #1, #2, #7, #8, #9, #15.
test("#1: a demo's start belongs to its pane: left mid-download (another demo's row, All demos in one column, the toolbar's Home and wordmark), the visitor is asked; kept, it goes on; stopped, its download stops and nothing opens", async () => {
  for (const [leave, viewport] of [['.cards [data-demo="alpine-two"]', undefined], ['[data-action="all-demos"]', NARROW], ['#machines-open', undefined], ['#wordmark', undefined]] as const) {
    let release!: () => void;
    const s: Site = { requests: [], held: new Promise((r) => (release = r)) };
    const { ctx, page, errors } = await visitor(s, undefined, false, viewport);
    const failed: string[] = [];
    page.on('requestfailed', (r) => failed.push(r.url()));
    await page.goto(`${env.base}/web/app/?autostart=1#home`);
    await ready(page);
    await page.locator('[data-machine="demos"]').click();
    await page.locator('.cards [data-demo="alpine-term"]').click({ timeout: 30_000 });
    await page.locator('[data-action="start-demo"]:not([disabled])').click({ timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('progress') || document.querySelector('[data-field="progress"]'), null, { timeout: 30_000, polling: 50 });
    await until(() => s.requests.some((u) => u.includes('/pieces/')), `${leave}: the piece's download`, 15_000);
    // The page's demo start in flight (web/app/areas/demos.svelte.ts), to wait for its end.
    // Its abort, as the page sees it (not the request's failure, which reaches the test later): whether Stop had been
    // clicked by then, so a Keep downloading that stopped the download, however late, isn't taken for Stop's.
    await page.evaluate(async () => {
      const w = window as unknown as { __demos: { starting: AbortController }; __stopClicked?: boolean; __aborted?: string };
      w.__demos = (await import('/web/app/areas/demos.svelte.ts' as string)).demos;
      document.addEventListener('click', (e) => (e.target as Element).closest('#ask [data-answer="ok"]') && (w.__stopClicked = true), true);
      w.__demos.starting.signal.addEventListener('abort', () => (w.__aborted = w.__stopClicked ? 'after-stop' : 'before-stop'));
    });
    const aborted = () => page.evaluate(() => (window as unknown as { __aborted?: string }).__aborted);
    await page.locator(leave).click(); // asked first: Keep downloading stays on the demo, its download going on
    await page.locator('#ask[open]').waitFor();
    assert.equal(await text(page, '#ask [data-answer="ok"]'), t('machines:demo-leave.stop.ok'));
    await page.locator('#ask [data-answer="cancel"]').click();
    // The answer taken (the question gone), then a settle: a check that the download didn't stop (docs/testing.md
    // "Waiting in tests").
    await page.locator('#ask[open]').waitFor({ state: 'detached' });
    await page.waitForTimeout(500);
    assert.equal(await page.locator('article[data-demo="alpine-term"] [data-field="progress"]').count(), 1, `${leave}: kept, the demo's pane stays`);
    assert.equal(await aborted(), undefined, `${leave}: kept, the download goes on`);
    assert.ok(!failed.some((u) => u.includes('/pieces/')), `${leave}: kept, the download goes on`);
    await page.locator(leave).click();
    await page.locator('#ask [data-answer="ok"]').click();
    await until(() => failed.some((u) => u.includes('/pieces/')), `${leave}: the download kept going`, 5_000);
    assert.equal(await aborted(), 'after-stop', `${leave}: the download stopped by Keep downloading, not Stop`);
    // The start's own end (its `finally`: web/app/DemoStart.svelte), with its download's answer let go: whatever it
    // would make or open is done by then.
    release();
    await page.waitForFunction(() => !(window as unknown as { __demos: { starting?: unknown } }).__demos.starting, null, { timeout: 10_000, polling: 50 });
    assert.equal((await machines(page)).length, 0, `${leave}: a machine made`);
    assert.equal((await starts(page)).length, 0, `${leave}: a machine opened`);
    // The wordmark leads to the machine by itself (the page's own, with nothing started); the others don't.
    if (leave !== '#wordmark') assert.notEqual(await onPage(page), 'machine', `${leave}: the page jumped to the machine`);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test("#2, #9, #15: Open my machine for the machine running here opens it, not Home; a demo's view isn't saved as the visitor's; focus and names", async () => {
  const { ctx, page, errors } = await visitor(undefined, undefined, true);
  await page.goto(`${env.base}/web/app/?autostart=1#demos?id=alpine-term`);
  await page.locator('[data-action="start-demo"]:not([disabled])').waitFor({ timeout: 30_000 });
  await page.locator('[data-action="start-demo"]').click();
  await page.waitForFunction(() => document.body.dataset.page === 'machine' && document.body.dataset.state === 'running', null, { timeout: 30_000, polling: 50 });
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'terminal');
  const kept = await page.evaluate(async () => ((await import('/web/app/settings.ts' as string)).settings() as { view?: string }).view);
  assert.notEqual(kept, 'terminal', "the demo's view saved as the visitor's (#9)");
  await page.locator('#machines-open').click();
  await page.locator('[data-machine="demos"]').click();
  await page.locator('.cards [data-demo="alpine-term"]').click({ timeout: 30_000 });
  await page.locator('[data-action="open-mine"]:not([disabled])').click({ timeout: 10_000 });
  await page.waitForFunction(() => document.body.dataset.page !== 'demos', null, { timeout: 10_000, polling: 50 });
  assert.equal(await onPage(page), 'machine', 'its machine, not Home (#2)');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("#15, one column: a row opens the demo's pane alone, which takes the focus; All demos gives it back to the demo's row; the download's progress has a name", async () => {
  let release!: () => void;
  const s: Site = { requests: [], held: new Promise((r) => (release = r)) };
  const { ctx, page } = await visitor(s, undefined, false, NARROW);
  await page.goto(`${env.base}/web/app/?autostart=1#demos`);
  await page.locator('.cards [data-demo="alpine-term"]').click({ timeout: 30_000 });
  await page.locator('article[data-demo="alpine-term"]').waitFor();
  assert.equal(await page.locator('.cards').count(), 0, "the list left for the demo's pane");
  assert.equal(await page.evaluate(() => document.activeElement?.matches('article[data-demo="alpine-term"]')), true, "the demo's pane, named after it, takes the focus (#15)");
  await page.locator('[data-action="all-demos"]').click();
  await page.locator('.cards [data-demo="alpine-term"]').waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-demo') === 'alpine-term', null, { timeout: 5_000, polling: 50 }).catch(() => undefined);
  assert.equal(await focused(page), 'alpine-term', 'the focus fell to the body');
  await page.locator('.cards [data-demo="alpine-term"]').click();
  await page.locator('[data-action="start-demo"]:not([disabled])').click({ timeout: 10_000 });
  await page.locator('[data-field="progress"] progress').waitFor({ timeout: 30_000 });
  assert.equal(await page.locator('[data-field="progress"] progress').getAttribute('aria-label'), t('machines:DemoStart.busy.download'));
  release();
  await ctx.close();
});

test("#7: a store's read that's no longer the one shown doesn't show its failure or its busy state", async () => {
  let answer!: (ok: boolean) => void;
  const other: Site = { requests: [], storeHeld: new Promise((r) => (answer = r)) };
  const { ctx, page, errors } = await visitor(undefined, other);
  // Their read's failure as the page's fetch sees it (this handler runs before the page's own, registered later).
  await page.addInitScript((url) => {
    const real = window.fetch;
    window.fetch = (...a: Parameters<typeof fetch>) => {
      const p = real(...a);
      if (String(a[0]) === url) p.catch(() => ((window as unknown as { __theirsFailed: boolean }).__theirsFailed = true));
      return p;
    };
  }, `${OTHER}/store.json`);
  await page.goto(`${env.base}/web/app/?autostart=1#demos?store=${encodeURIComponent(`${OTHER}/store.json`)}`);
  await page.locator('.demos [role="status"]').waitFor({ timeout: 30_000 });
  await until(() => other.requests.length, 'their store read');
  await page.evaluate(() => (location.hash = '#demos')); // our store instead, while theirs still loads
  await page.locator('.cards [data-demo="alpine-term"]').waitFor({ timeout: 30_000 });
  answer(false); // theirs fails now
  await page.waitForFunction(() => (window as unknown as { __theirsFailed?: boolean }).__theirsFailed, null, { timeout: 10_000, polling: 50 });
  // A frame after it: the page's handlers of that failure (microtasks behind the test's) and their rendering ran.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r))));
  assert.equal(await page.locator('[data-field="store-error"]').count(), 0, "the old read's failure shown over our store");
  assert.equal(await page.locator('.cards [data-demo="alpine-term"]').count(), 1);
  assert.equal(await page.locator('.demos [role="status"]').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("#8, one column: the browser's Back retraces the store: a demo's pane to the list, the list to Home; Forward again", async () => {
  const { ctx, page, errors } = await visitor(undefined, undefined, false, NARROW);
  await page.goto(`${env.base}/web/app/?autostart=1#home`);
  await ready(page);
  await page.locator('[data-machine="demos"]').click();
  await page.locator('.cards [data-demo="alpine-term"]').click({ timeout: 30_000 });
  await page.locator('article[data-demo="alpine-term"]').waitFor();
  await page.goBack();
  await page.locator('ul.cards [data-demo="alpine-term"]').waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('article[data-demo]').count(), 0, "the demo's panel left");
  assert.equal(await onPage(page), 'demos');
  await page.goBack();
  await page.waitForFunction(() => document.body.dataset.page === 'machines', null, { timeout: 10_000, polling: 50 });
  assert.match(page.url(), /#home$/);
  await page.goForward();
  await page.waitForFunction(() => document.body.dataset.page === 'demos', null, { timeout: 10_000, polling: 50 });
  await page.locator('ul.cards [data-demo="alpine-term"]').first().waitFor();
  await page.reload();
  await page.locator('ul.cards [data-demo="alpine-term"]').waitFor({ timeout: 30_000 });
  assert.equal(await onPage(page), 'demos', 'a reload keeps the store');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("Things to try: our store's list ends with a row that is no demo; its pane lists ideas and starts nothing; its address; one column; not on another store", async () => {
  const { ctx, page, errors } = await visitor();
  await page.goto(`${env.base}/web/app/?autostart=1#demos`);
  await page.locator('article[data-demo="alpine-term"]').waitFor({ timeout: 30_000 });
  const row = page.locator('nav [data-action="things-to-try"]');
  assert.equal((await row.locator('.name').innerText()).trim(), t('machines:DemoIdeas.title'));
  assert.equal(await row.getAttribute('aria-current'), 'false');
  await row.click();
  await page.locator('article[data-ideas]').waitFor();
  assert.match(page.url(), /#demos\?id=things-to-try$/);
  assert.equal(await row.getAttribute('aria-current'), 'true');
  assert.equal(await page.locator('article[data-demo]').count(), 0, "no demo's pane beside it");
  assert.equal(await page.locator('.cards [data-demo][aria-current="true"]').count(), 0, 'no demo is the chosen one');
  assert.equal(await page.locator('article[data-ideas] [data-action="start-demo"]').count(), 0, 'nothing starts from it');
  assert.equal(await page.locator('[data-field="unknown-id"]').count(), 0, "its id isn't an unknown demo's");
  assert.ok((await page.locator('article[data-ideas] dt').count()) >= 6, 'its ideas');
  // Its address opens it; a demo's row leaves it.
  await page.reload();
  await page.locator('article[data-ideas]').waitFor({ timeout: 30_000 });
  await page.setViewportSize(NARROW); // one column: the pane alone, with its way back
  await page.locator('article[data-ideas] [data-action="all-demos"]').click();
  await row.waitFor();
  assert.equal(await page.locator('article[data-ideas]').count(), 0);
  assert.equal(await page.locator('[data-field="unknown-id"]').count(), 0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('.cards [data-demo="alpine-two"]').click();
  await page.locator('article[data-demo="alpine-two"]').waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
  // Another store's list is its demos alone.
  const other = await visitor();
  await other.page.goto(`${env.base}/web/app/?autostart=1#demos?store=${encodeURIComponent(`${OTHER}/store.json`)}`);
  await other.page.locator('[data-action="accept-store"]').click();
  await other.page.locator('.cards [data-demo]').first().waitFor({ timeout: 30_000 });
  assert.equal(await other.page.locator('[data-action="things-to-try"]').count(), 0);
  await other.ctx.close();
});
