// Opening a machine on the page, without a guest to boot (docs/machines.md §1, §2):
// - a stored machine opened in a second tab while it runs in another: the page takes the machine's Web Lock before it
//   opens the disks, and when another tab holds it says so at once, without waiting out the overlay's lock
//   (`OVERLAY_WAIT_MS`). The "other tab" is another page of the profile holding the lock, as a running machine's does;
// - Open disk… (the first-run message's, the Home page's From a disk image…) through the browser's file picker,
//   so the machine's file disk keeps its handle. Headless Chromium's picker can't be answered (Playwright aborts it),
//   so the page's `showOpenFilePicker` gives a file in OPFS, as a picked file's handle;
// - a disk image the OS opens with the installed app (web/app/launch.ts): headless Chromium installs nothing, so the
//   page's `launchQueue` is a stand-in that hands its consumer a file in OPFS, as a launch's handle.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type Browser } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { PAGE_QUERY } from './page-query.ts';
import { t } from '../web/i18n.ts';
import { answerAsks } from './page-ask.ts';
import { words } from './words.ts';
import { openHome } from './page-home.ts';

let browser: Browser;
let base: string;
let close: () => void;
let dir: string;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'waarm64-open-'));
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
});
after(async () => { await browser?.close(); close?.(); if (dir) rmSync(dir, { recursive: true }); });

const message = (page: import('playwright-core').Page) => page.evaluate(() => document.getElementById('message-text')?.textContent ?? '');

test('a machine running in another tab: a second tab says so at once, and starts it once that tab lets it go', { timeout: 120_000 }, async () => {
  const context = await browser.newContext();
  try {
    const holder = await context.newPage();
    await holder.goto(`${base}/tests/browser/core.html`);
    const id = await holder.evaluate(async () => {
      const { Store } = await import('/web/app/store.ts' as string);
      const { createDisk, createMachine, attach } = await import('/web/app/machines.ts' as string);
      const store = await Store.open();
      const m = await createMachine(store, { name: 'Elsewhere', ncpus: 1, ramMiB: 512, display: '2d', network: false });
      await attach(store, m, await createDisk(store, { kind: 'url', url: '/tests/qcow2/deflate.qcow2', size: 1 << 20, bytes: 106496 }));
      store.close();
      return m.id as string;
    });
    // The lock a page running the machine holds, held until told.
    await holder.evaluate((id) => {
      navigator.locks.request(`waarm64-machine:${id}`, () => new Promise<void>((resolve) => { (window as unknown as { release: () => void }).release = resolve; }));
    }, id);

    const page = await context.newPage();
    // Timed from the page's load: what's measured is the start's answer, not Vite compiling the page (seconds under load).
    await page.goto(`${base}/web/app/?autostart=1&${PAGE_QUERY}m=${id}`);
    const t0 = Date.now();
    await page.waitForFunction(() => document.body.dataset.state === 'failed', null, { timeout: 30_000 })
      .catch(async (e) => { throw new Error(`${e}; the page is ${await page.evaluate(() => document.body.dataset.state)}: ${await message(page)}`); });
    const waited = Date.now() - t0;
    assert.match(await message(page), words('machine:machine-hold.runsElsewhere', { name: 'Elsewhere' }));
    assert.ok(waited < 8_000, `said after ${waited} ms (the overlay's wait is 10 s)`);
    // The page didn't queue for the lock behind the other tab: only the holder has it, and no one waits.
    const locks = await holder.evaluate(async (id) => {
      const q = await navigator.locks.query();
      const name = `waarm64-machine:${id}`;
      return { held: (q.held ?? []).filter((l) => l.name === name).length, pending: (q.pending ?? []).filter((l) => l.name === name).length };
    }, id);
    assert.deepEqual(locks, { held: 1, pending: 0 });

    // The other tab lets it go: Retry starts it here (the page holds the lock while it's starting).
    await holder.evaluate(() => (window as unknown as { release: () => void }).release());
    await page.locator('#message-actions button', { hasText: t('machine:problems.retry') }).click();
    await page.waitForFunction((src) => !new RegExp(src).test(document.getElementById('message-text')?.textContent ?? '') && document.body.dataset.state !== 'failed', words('machine:machine-hold.runsElsewhere', { name: 'Elsewhere' }).source, { timeout: 30_000 })
      .catch(async (e) => { throw new Error(`${e}; the page is ${await page.evaluate(() => document.body.dataset.state)}: ${await message(page)}`); });
  } finally {
    await context.close();
  }
});

test('Open disk… and From a disk image… pick through the file picker: the machine keeps the file\'s handle', { timeout: 120_000 }, async () => {
  // An on-disk profile: Chromium 153 crashes reading a file handle back from IndexedDB off the record (https://github.com/gbl08ma/waarm64/issues/172).
  const context = await chromium.launchPersistentContext(mkdtempSync(join(dir, 'profile-')), { executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    // The picker: the next name in `window.pick` as a file in OPFS (its bytes the fixture's), or a cancel when there's none.
    await page.addInitScript(() => {
      const w = window as unknown as { pick: string[]; picked: number; showOpenFilePicker: () => Promise<FileSystemFileHandle[]> };
      w.pick = [];
      w.picked = 0;
      w.showOpenFilePicker = async () => {
        w.picked++;
        const name = w.pick.shift();
        if (!name) throw new DOMException('The user aborted a request.', 'AbortError');
        const h = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
        const out = await h.createWritable();
        await out.write(await (await fetch('/tests/qcow2/data.raw')).arrayBuffer());
        await out.close();
        return [h];
      };
    });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await answerAsks(page); // "Open the other machine? This one stops…"
    await page.goto(`${base}/web/app/?autostart=1&${PAGE_QUERY}`);
    await page.waitForFunction((src) => document.body.dataset.state === 'idle' && new RegExp(src).test(document.getElementById('message-text')?.textContent ?? ''), words('machine:power-actions.openDisk.prompt').source, { timeout: 30_000 });
    const openDisk = page.locator('#message-actions button', { hasText: t('machine:power-actions.openDisk') });

    // Cancelled: nothing happens.
    await openDisk.click();
    await page.waitForFunction(() => (window as unknown as { picked: number }).picked === 1);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => document.body.dataset.state), 'idle');
    assert.equal(await page.locator('#machine').textContent(), t('machine:page-disks.title.noDisk', { machine: t('machines:machine.uefi') }));

    // Picked: a machine named after the file, its disk with the handle.
    await page.evaluate(() => { (window as unknown as { pick: string[] }).pick.push('first.raw'); });
    await openDisk.click();
    await page.waitForFunction(() => (document.getElementById('machine')?.textContent ?? '') === 'first', null, { timeout: 10_000 });

    // The Home page's From a disk image…: the same.
    await page.evaluate(() => { (window as unknown as { pick: string[] }).pick.push('second.raw'); });
    await openHome(page);
    await page.locator('.machines button', { hasText: t('machines:MachinesNav.fromImage') }).click();
    await page.waitForFunction(() => (document.getElementById('machine')?.textContent ?? '') === 'second', null, { timeout: 10_000 });

    const disks = await page.evaluate(async () => {
      const { Store } = await import('/web/app/store.ts' as string);
      const store = await Store.open();
      const out = (await store.all('disks')).map((d: { name: string; kind: string; handle?: unknown }) => ({ name: d.name, kind: d.kind, handle: d.handle instanceof FileSystemFileHandle }));
      store.close();
      return out.sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));
    });
    assert.deepEqual(disks, [{ name: 'first.raw', kind: 'file', handle: true }, { name: 'second.raw', kind: 'file', handle: true }]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a file the OS opens with the installed app: a machine named after it, its disk with the file's handle", { timeout: 120_000 }, async () => {
  // An on-disk profile, as above: the handle is kept in IndexedDB.
  const context = await chromium.launchPersistentContext(mkdtempSync(join(dir, 'profile-')), { executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    // The File Handling API's queue: `window.launch(names)` launches with those OPFS files (the fixture's bytes).
    await page.addInitScript(() => {
      const w = window as unknown as { launch: (names: string[]) => Promise<void> };
      let consumer: ((p: { files: FileSystemHandle[] }) => void) | undefined;
      Object.defineProperty(window, 'launchQueue', { value: { setConsumer: (c: typeof consumer) => (consumer = c) } });
      w.launch = async (names) => {
        const files: FileSystemHandle[] = [];
        for (const name of names) {
          const h = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
          const out = await h.createWritable();
          await out.write(await (await fetch('/tests/qcow2/data.raw')).arrayBuffer());
          await out.close();
          files.push(h);
        }
        consumer!({ files });
      };
    });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await answerAsks(page);
    await page.goto(`${base}/web/app/?autostart=1&${PAGE_QUERY}`);
    await page.waitForFunction((src) => document.body.dataset.state === 'idle' && new RegExp(src).test(document.getElementById('message-text')?.textContent ?? ''), words('machine:power-actions.openDisk.prompt').source, { timeout: 30_000 });

    // A launch without a file (the app's icon): nothing happens.
    await page.evaluate(() => (window as unknown as { launch: (n: string[]) => Promise<void> }).launch([]));
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#machine').textContent(), t('machine:page-disks.title.noDisk', { machine: t('machines:machine.uefi') }));

    // With files: the first is the machine's, as a drop of several.
    await page.evaluate(() => (window as unknown as { launch: (n: string[]) => Promise<void> }).launch(['launched.qcow2', 'other.raw']));
    await page.waitForFunction(() => (document.getElementById('machine')?.textContent ?? '') === 'launched', null, { timeout: 10_000 });
    const disks = await page.evaluate(async () => {
      const { Store } = await import('/web/app/store.ts' as string);
      const store = await Store.open();
      const out = (await store.all('disks')).map((d: { name: string; kind: string; handle?: unknown }) => ({ name: d.name, kind: d.kind, handle: d.handle instanceof FileSystemFileHandle }));
      store.close();
      return out;
    });
    assert.deepEqual(disks, [{ name: 'launched.qcow2', kind: 'file', handle: true }]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

