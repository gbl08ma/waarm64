// Resize… on the Home page (web/app/ResizeDisk.svelte, docs/machines.md §4.5) in Chromium, without a guest: from the
// browser's Disks pane (a stored disk's card, an overlay's row in Overlays…, a ramdisk's card); what the overlays and
// stored disks hold of their sizes, where the page shows them. The size now, the box on by default (none for a ramdisk),
// the refusals as the size is typed (not larger, past `MAX_RESIZE`, a machine running), the machines and the orphaned
// snapshots in the confirmation, and the records' sizes and grow marks after. A machine's Disks tab (and its machine
// powered off from the dialog) is tests/page-resize-machine.test.ts's (heavy in the disks' area); the resize itself
// tests/resize.test.ts's.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { t } from '../web/i18n.ts';
import { bytesText } from '../web/app/bytes.ts';
import { MAX_RESIZE } from '../web/app/resize.ts';
import { answerAsks } from './page-ask.ts';
import { words } from './words.ts';
import { openHome } from './page-home.ts';
import { eventually } from './until.ts';
import { dialog, GiB, MiB, modal, records, resizeBrowser, typeSize } from './page-resize.ts';

const fx = resizeBrowser();

test("Resize… in the browser's Disks pane: a stored disk, an overlay's row, a ramdisk; the box, the refusals as typed, the machines and orphaned snapshots, the records after", async () => {
  const context = await fx.browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await answerAsks(page);
  await page.goto(`${fx.base}/web/app/?autostart=1`);
  // A URL disk U (overlays O1, chosen by A, and O2), a stored disk S (192 KiB, on A and B), a ramdisk R (4 MiB, on B);
  // a snapshot of A kept at the sizes now.
  const ids = await page.evaluate(async () => {
    const { Store } = await import('/web/app/store.ts' as string);
    const { attach, createDisk, createMachine } = await import('/web/app/machines.ts' as string);
    const { createOverlay, importStored, switchOverlay } = await import('/web/app/disks.ts' as string);
    const { shapeOf } = await import('/web/app/shape.ts' as string);
    const store = await Store.open();
    const a = await createMachine(store, { name: 'Machine A' });
    const b = await createMachine(store, { name: 'Machine B' });
    const u = await createDisk(store, { kind: 'url', url: '/tests/qcow2/deflate.qcow2', size: 1 << 20, bytes: 1 << 20, name: 'Disk U' });
    const file = new File([await (await fetch('/tests/qcow2/data.raw')).arrayBuffer()], 'data.raw');
    const s = await importStored(store, file, () => {});
    const r = await createDisk(store, { kind: 'ramdisk', size: 4 << 20, name: 'Disk R' });
    const o1 = await createOverlay(store, u, 'First');
    const o2 = await createOverlay(store, u, 'Second');
    const ua = await attach(store, a, u);
    await switchOverlay(store, a, ua.id, o1.id);
    await attach(store, a, s);
    await attach(store, b, s);
    await attach(store, b, r);
    const am = await store.get('machines', a.id);
    const ds = new Map((await store.all('disks')).map((d: { id: string }) => [d.id, d]));
    const os = new Map((await store.all('overlays')).map((o: { id: string }) => [o.id, o]));
    const shape = shapeOf(am, (i: string) => ds.get(i), { overlays: (i: string) => os.get(i) });
    await store.put('snapshots', { id: 'eeeeeeeeeee1', machine: a.id, name: 'Before', created: 0, bytes: 0, shape, shapeHash: '', pins: [] });
    store.close();
    return { a: a.id as string, b: b.id as string, u: u.id as string, s: s.id as string, r: r.id as string, o1: o1.id as string, o2: o2.id as string, sSize: s.size as number, sBytes: s.bytes as number };
  });
  assert.equal(ids.sSize, 196608);
  assert.ok(ids.sBytes > 0, 'the import says what the stored disk holds');
  // A stored disk's record from before it said so: the page reads it from its files when it opens.
  await page.evaluate(async (id) => {
    const { Store } = await import('/web/app/store.ts' as string);
    const store = await Store.open();
    const { bytes: _, ...d } = await store.get('disks', id);
    await store.put('disks', d);
    store.close();
  }, ids.s);
  await page.reload();
  await openHome(page);
  await modal(page).locator('nav [data-machine=disks]').click();
  const pane = modal(page).locator('section[data-selected=disks]');
  const card = (id: string) => pane.locator(`[data-disk="${id}"]`);
  await card(ids.s).waitFor();
  // On the stored disk and the ramdisk; not on the URL disk itself (its overlays grow).
  assert.equal(await card(ids.s).locator('[data-action=resize-disk]').count(), 1);
  assert.equal(await card(ids.r).locator('[data-action=resize-disk]').count(), 1);
  assert.equal(await card(ids.u).locator('[data-action=resize-disk]').count(), 0);
  // The stored disk's line: what it holds of its size.
  const heldLine = words('disks:DiskInfo.meta.held', { held: bytesText(ids.sBytes), size: bytesText(196608) });
  await page.waitForFunction(([sel, re]) => new RegExp(re).test(document.querySelector(sel)?.textContent ?? ''), [`[data-disk="${ids.s}"]`, heldLine.source] as const)
    .catch(async (e) => assert.fail(`${e}; the card says ${JSON.stringify(await card(ids.s).textContent())}; ${JSON.stringify(await page.evaluate(async (id) => {
      const { Store } = await import('/web/app/store.ts' as string);
      const store = await Store.open();
      const d = await store.get('disks', id);
      store.close();
      const q = await navigator.locks.query();
      return { bytes: d.bytes, held: q.held?.map((l) => l.name), pending: q.pending?.map((l) => l.name) };
    }, ids.s))}`));

  // B runs (its Web Lock held, as another tab's run holds it).
  await page.evaluate((name) => new Promise<void>((held) => {
    void navigator.locks.request(name, () => new Promise<void>((release) => {
      (window as unknown as { releaseB: () => void }).releaseB = release;
      held();
    }));
  }), `waarm64-machine:${ids.b}`);

  // The stored disk: its size now, 256 MiB offered (the next step past it), the box on, both machines, B running (no
  // Power off here: it isn't this page's), A's snapshot orphaned.
  await card(ids.s).locator('[data-action=resize-disk]').click();
  const d = dialog(page);
  await d.locator('[data-running]').waitFor();
  assert.equal(await d.locator('h2').textContent(), t('disks:ResizeDisk.title', { name: 'data.raw' }));
  assert.equal(await d.locator('[data-now]').textContent(), t('disks:ResizeDisk.nowHeld', { size: 196608, held: ids.sBytes }));
  assert.equal(await d.locator('[data-field=resize-size]').inputValue(), '256');
  assert.equal(await d.locator('[data-field=resize-unit]').inputValue(), 'MiB');
  assert.equal(await d.locator('[data-field=resize-grow]').isChecked(), true);
  assert.equal(await d.locator('[data-new]').textContent(), t('disks:ResizeDisk.newSize', { size: 256 * MiB }));
  assert.equal(await d.locator('[data-machines]').textContent(), t('disks:ResizeDisk.machines', { machines: ['Machine A', 'Machine B'] }));
  assert.equal(await d.locator('[data-running]').textContent(), t('machines:resize.running', { machines: ['Machine B'], count: 1 }));
  assert.equal(await d.locator('[data-action=resize-power-off]').count(), 0);
  assert.equal(await d.locator('[data-snapshots]').textContent(), t('disks:ResizeDisk.snapshots', { count: 1, list: [t('disks:ResizeDisk.snapshot', { name: 'Before', machine: 'Machine A' })] }));
  assert.ok(await d.locator('[data-action=resize-ok]').isDisabled());
  // Past the cap: refused as typed, with the limit.
  const big = 300_000;
  assert.equal(await typeSize(page, String(big), 'GiB', 'refusal'), t('machines:resize.tooLarge', { size: big * GiB, max: MAX_RESIZE }));
  assert.ok(await d.locator('[data-action=resize-ok]').isDisabled());
  // B off: 1.5 GiB, rounded to whole MiB, resizes it with the mark.
  await page.evaluate(() => (window as unknown as { releaseB: () => void }).releaseB());
  assert.equal(await typeSize(page, '1.5', 'GiB', 'new'), t('disks:ResizeDisk.newSize', { size: 1536 * MiB }));
  await d.locator('[data-action=resize-ok]:not([disabled])').click();
  await d.waitFor({ state: 'detached' });
  assert.deepEqual((await records(page))[ids.s], { size: 1536 * MiB, grow: { from: 196608, to: 1536 * MiB } });

  // An overlay's row: smaller refused, the box turned off, 2 GiB; only A (which has it chosen); the other overlay as it was.
  await card(ids.u).locator('[data-action=disk-overlays]').click();
  await page.locator(`#overlays [data-overlay="${ids.o1}"] [data-action=resize-overlay]`).click();
  await d.locator('[data-new]').waitFor();
  assert.equal(await d.locator('h2').textContent(), t('disks:ResizeDisk.title', { name: 'First' }));
  assert.equal(await d.locator('[data-now]').textContent(), t('disks:ResizeDisk.nowHeld', { size: MiB, held: 0 }));
  assert.equal(await d.locator('[data-machines]').textContent(), t('disks:ResizeDisk.machines', { machines: ['Machine A'] }));
  assert.equal(await typeSize(page, '1', 'MiB', 'refusal'), t('machines:resize.notLarger', { size: MiB, now: MiB }));
  await d.locator('[data-field=resize-grow]').uncheck();
  await typeSize(page, '2', 'GiB', 'new');
  await d.locator('[data-action=resize-ok]:not([disabled])').click();
  await d.waitFor({ state: 'detached' });
  // Its row says what it holds of the size it grew to; the other's, of the disk's.
  const row = (id: string) => page.locator(`#overlays [data-overlay="${id}"]`);
  await page.waitForFunction(([sel, s]) => (document.querySelector(sel)?.textContent ?? '').includes(s), [`#overlays [data-overlay="${ids.o1}"]`, bytesText(2 * GiB)] as const);
  assert.match((await row(ids.o1).textContent())!, words('disks:Overlays.meta', { held: bytesText(0), size: bytesText(2 * GiB) }));
  assert.match((await row(ids.o2).textContent())!, words('disks:Overlays.meta', { held: bytesText(0), size: bytesText(MiB) }));
  await page.locator('#overlays [data-action=close-overlays]').click();
  await page.locator('#overlays').waitFor({ state: 'detached' });
  const after1 = await records(page);
  assert.deepEqual(after1[ids.o1], { size: 2 * GiB, grow: null });
  assert.deepEqual(after1[ids.o2], { size: undefined, grow: null });

  // The ramdisk: no box (it's empty at every start), no mark.
  await card(ids.r).locator('[data-action=resize-disk]').click();
  await d.locator('[data-new]').waitFor();
  assert.equal(await d.locator('[data-field=resize-grow]').count(), 0);
  assert.equal(await d.locator('[data-machines]').textContent(), t('disks:ResizeDisk.machines', { machines: ['Machine B'] }));
  assert.equal(await d.locator('[data-snapshots]').count(), 0);
  assert.equal(await typeSize(page, '2', 'MiB', 'refusal'), t('machines:resize.notLarger', { size: 2 * MiB, now: 4 * MiB }));
  await typeSize(page, '64', 'MiB', 'new');
  await d.locator('[data-action=resize-ok]:not([disabled])').click();
  await d.waitFor({ state: 'detached' });
  assert.deepEqual((await records(page))[ids.r], { size: 64 * MiB, grow: null });
  assert.deepEqual(errors, []);
  await context.close();
});

test("the stored disks whose records don't say what they hold are all read at the page's opening, none skipped as in use by its own tidy (#337)", async () => {
  const context = await fx.browser.newContext();
  const page = await context.newPage();
  await answerAsks(page);
  await page.goto(`${fx.base}/web/app/?autostart=1`);
  // Many, so that the tidy's check of each for a cut-off import (which holds its lock) meets the read on one of them:
  // before the read waited for the tidy, 10 runs in 13 left one
  // unread (skipped as in use, its own lock held: the tidy's).
  const N = 24;
  await page.evaluate(async (N) => {
    const { Store } = await import('/web/app/store.ts' as string);
    const { importStored } = await import('/web/app/disks.ts' as string);
    const store = await Store.open();
    const raw = await (await fetch('/tests/qcow2/data.raw')).arrayBuffer();
    for (let i = 0; i < N; i++) {
      const s = await importStored(store, new File([raw], `d${i}.raw`), () => {});
      const { bytes: _, ...d } = await store.get('disks', s.id);
      await store.put('disks', d);
    }
    store.close();
  }, N);
  await page.reload();
  const unread = () => page.evaluate(async () => {
    const { Store } = await import('/web/app/store.ts' as string);
    const store = await Store.open();
    const n = (await store.all('disks')).filter((d: { bytes?: number }) => d.bytes === undefined).length;
    store.close();
    return n;
  });
  // Read from Node, a page.evaluate at a time: the timing the skip showed with (a waitForFunction in the page hid it).
  await eventually(async () => assert.equal(await unread(), 0, `stored disks never read, of ${N}`), 15_000);
  await context.close();
});
