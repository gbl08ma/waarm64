// The RAM map live (web/app/RamWindow.svelte, docs/frontend.md "RAM's map"), on Debian: opened from the status bar's
// RAM while the machine runs, it shows RAM's pages with data at their guest addresses and, from its second look, what
// changed; 64 MiB the guest writes into a tmpfs adds to both, and once the file is gone the guest gives the memory back
// (the balloon's free page reporting zeroes it) and the map counts it cleared; a pinned square's pages and addresses;
// powered off, the window says the map needs a running machine and RAM is no longer a link. Its pure parts are
// tests/ram-scan.test.ts's. scripts/ci-debian.sh runs it (WAARM64_DISTROS=debian); a Debian page boot is ~40 s in the
// dev VM, ~2.5 min in a cloud session.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { startServer } from '../tools/serve.ts';
import { unattendedQuery } from './debian-unattended.ts';
import { withDebianLock } from './debian-lock.ts';
import { PAGE_QUERY } from './page-query.ts';
import { answerAsks } from './page-ask.ts';
import { t } from '../web/i18n.ts';
import { words } from './words.ts';

const debian = (process.env.WAARM64_DISTROS ?? '').split(',').includes('debian');
const IMAGE = new URL('../target/images/debian/disk.qcow2', import.meta.url);
const FIRMWARE = new URL('../target/images/edk2/QEMU_EFI.fd', import.meta.url);
const skip = !debian ? 'SKIPPED: scripts/ci-debian.sh runs it (WAARM64_DISTROS=debian)' : (!existsSync(IMAGE) || !existsSync(FIRMWARE)) && 'SKIPPED: run images/build.sh debian edk2';
const BOOT_MS = 420_000;
const MiB = 2 ** 20;

let browser: Browser;
let base: string;
let close: () => void;
before(async () => {
  if (skip) return;
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
});
after(async () => { await browser?.close(); close?.(); });

const terminal = (page: Page) => page.evaluate(() => document.querySelector('.xterm-rows')?.textContent ?? '');
const shows = (page: Page, re: RegExp, ms = 60_000) =>
  page.waitForFunction((src) => new RegExp(src).test(document.querySelector('.xterm-rows')?.textContent ?? ''), re.source, { timeout: ms, polling: 100 })
    .catch(async (e) => { throw new Error(`${e}; the terminal shows: ${await terminal(page)}`); });
// The terminal's top left: the window floats over the middle of the page.
const type = async (page: Page, text: string) => {
  await page.locator('.xterm').click({ position: { x: 12, y: 12 } });
  await page.keyboard.type(text, { delay: 5 });
};
let tag = 0;
async function ok(page: Page, cmd: string, ms = 120_000) {
  const n = ++tag;
  await type(page, `o=$( { ${cmd} ; } 2>&1 ); s=$?; echo "<$((${n}*1))<"$o">$s>${n}>"\n`);
  const re = new RegExp(`<${n}<(.*?)>(\\d+)>${n}>`);
  await shows(page, re, ms);
  const m = re.exec(await terminal(page))!;
  assert.equal(m[2], '0', `${cmd}: ${m[1]}`);
  return m[1].trim();
}

/** The map now: its pages with data, changed and cleared at the last look, its looks, the answers taken. */
const now = (page: Page) => page.evaluate(() => {
  const r = window.__ram;
  const sum = (a?: Uint32Array) => (a ? a.reduce((n, k) => n + k, 0) : -1);
  const layer = (id: string) => r?.surface?.layers.find((l) => l.id === id);
  return {
    live: r?.live, size: r?.surface?.size ?? 0, cellBytes: r?.surface?.cellBytes ?? 0, layout: r?.layout ?? [],
    data: sum(layer('ram')?.held), changed: sum(layer('changed')?.held), cleared: sum(layer('changed')?.zero),
    cores: r?.look ? r.look.core.filter((c) => c > 0).length : 0, answers: r?.answers() ?? 0,
  };
});
async function until(page: Page, what: string, f: (v: Awaited<ReturnType<typeof now>>) => boolean, ms = 60_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await now(page);
    if (f(v)) return v;
    if (Date.now() - t0 > ms) throw new Error(`${what}: ${JSON.stringify(v)}`);
    await page.waitForTimeout(100);
  }
}

test("the RAM map, live on Debian: data and changes counted, a guest's 64 MiB written and given back; a pinned square; off after the power-off", { skip, timeout: 15 * 60_000 }, () => withDebianLock(async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: process.env.RAM_SHOTS ? 2 : 1 });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await answerAsks(page);
  await page.goto(`${base}/web/app/?autostart=1&${PAGE_QUERY}${unattendedQuery()}&ncpus=2&ram=1024&view=terminal&display=simple`);
  assert.equal(await page.locator('[data-action=ram-open]').count(), 0, 'RAM is no link before the machine runs');
  await page.waitForFunction(() => ['running', 'failed', 'crashed', 'off'].includes(document.body.dataset.state!), null, { timeout: BOOT_MS, polling: 250 });
  assert.equal(await page.evaluate(() => document.body.dataset.state), 'running', await terminal(page));
  await shows(page, /login: /, 120_000);
  await type(page, 'root\n');
  await shows(page, /root@\S+:~# /);

  // The RAM link's words on the status bar's line, as its other pieces' are (a link's frame once pushed them down).
  const lines = await page.evaluate(() => {
    const walk = document.createTreeWalker(document.getElementById('status')!, NodeFilter.SHOW_TEXT);
    const out: [boolean, number][] = [];
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (!n.textContent!.trim() || !n.parentElement!.closest('.group')) continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      out.push([!!n.parentElement!.closest('[data-action=ram-open]'), Math.round(r.getBoundingClientRect().bottom)]);
    }
    return out;
  });
  assert.ok(lines.some(([ram]) => ram) && new Set(lines.map(([, bottom]) => bottom)).size === 1, `the pieces' lines: ${JSON.stringify(lines)}`);
  // Opened from the status bar's RAM: all of RAM at its guest address, data in it; from the second look, changes.
  await page.locator('#status [data-action=ram-open]').click();
  await page.locator('#ram-window').waitFor();
  const first = await until(page, 'a first look with data', (v) => v.live === true && v.data > 0);
  assert.equal(first.size, 1024 * MiB);
  assert.deepEqual(first.layout, [{ off: 0, pa: 0x4000_0000, size: 1024 * MiB }]);
  assert.ok(first.data < first.size / 4096, 'not every page holds data');
  const second = await until(page, 'a second look, with changes', (v) => v.changed >= 0);
  assert.match((await page.locator('#ram-window [data-legend]').getAttribute('data-legend'))!, /zero some full changed cleared/);
  assert.match((await page.locator('#ram-window [data-field=ram-every]').textContent())!, /\d|second/);
  // The next look: on a 1 GiB machine under CI's load one can take longer than a fixed wait (3 s once failed).
  await until(page, 'looked again', (v) => v.answers >= second.answers + 1, 30_000);

  // 64 MiB of random bytes in a tmpfs: its pages hold data, and changed since the look before.
  // Every look's changed pages, summed as they come (the write may span two looks).
  await page.evaluate(() => {
    const w = window as unknown as { __changed: number };
    w.__changed = 0;
    let last: unknown;
    setInterval(() => {
      const r = window.__ram;
      const c = r?.surface?.layers.find((l) => l.id === 'changed');
      if (!c || r?.surface === last) return;
      last = r?.surface;
      w.__changed += c.held.reduce((n, k) => n + k, 0);
    }, 50);
  });
  const changedSum = () => page.evaluate(() => (window as unknown as { __changed: number }).__changed);
  // Free memory the guest hasn't given back keeps its old data: free page reporting hands over free blocks of its order
  // and up only (2 MiB), so the smaller free pieces (buddyinfo's lower orders) and the per-CPU lists (zoneinfo's
  // `count:`) aren't zeroed, and the kernel hands those out first. The write's pages that land there change but add no
  // pages with data: 2,816 of its 16,384 once, while the wait asked for 14,000 more (#339). The guest's own churn over
  // the write's looks clears a few hundred more.
  const kept = Number(await ok(page, `r=$(cat /sys/module/page_reporting/parameters/page_reporting_order); awk -v r=$r '/^Node/ { for (i = 5; i < 5 + r; i++) n += $i * 2 ^ (i - 5) } /^ +count:/ { n += $2 } END { print n }' /proc/buddyinfo /proc/zoneinfo`));
  assert.ok(kept >= 0 && kept < 16_384, `free pages not given back: ${String(kept)}`);
  const counted = await now(page);
  await until(page, 'a look after the count', (v) => v.answers >= counted.answers + 2, 30_000);
  const before = await now(page);
  const ahead = await changedSum();
  await ok(page, 'head -c 64M /dev/urandom > /dev/shm/x');
  // Counted at a look that started after the write ended (a look in flight may have seen part of it).
  const done = await now(page);
  const written = await until(page, `64 MiB written counted (${String(kept)} free pages not given back, ${String(before.data)} with data before)`, (v) => v.answers >= done.answers + 2 && v.data >= before.data + 16_384 - kept - 1_024);
  // The looks after the write's last pages: waited for, not a fixed 3 s (the same wait as the one above).
  const t0 = Date.now();
  let moved = (await changedSum()) - ahead;
  while (moved < 16_384 && Date.now() - t0 < 30_000) {
    await page.waitForTimeout(100);
    moved = (await changedSum()) - ahead;
  }
  assert.ok(moved >= 16_384, `64 MiB of pages seen changed over the looks: ${String(moved)}`);
  if (process.env.RAM_SHOTS) await page.screenshot({ path: `${process.env.RAM_SHOTS}/ram-live.png` });
  // Gone: the guest gives the memory back (free page reporting zeroes it, ~2 s after the free), and it's cleared.
  await ok(page, 'rm /dev/shm/x');
  const cleared = await until(page, 'the freed memory cleared', (v) => v.data <= written.data - 8_000, 90_000);
  console.log(`# RAM pages with data ${before.data} -> ${written.data} (${String(moved)} changed over the looks; ${String(kept)} free pages not given back) -> ${cleared.data}; squares of ${first.cellBytes / MiB} MiB`);

  // The line under the map: the whole, then a square pointed at; a click pins it, with its pages and addresses.
  assert.match((await page.locator('#ram-window [data-field=ram-line]').textContent())!, words('machine:ram-look.hint'));
  const grid = page.locator('#ram-window [role=application] canvas');
  const box = (await grid.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.waitForFunction(() => /0x4000_0000/.test(document.querySelector('#ram-window [data-field=ram-line]')?.textContent ?? ''));
  await page.mouse.click(box.x + 4, box.y + 4);
  await page.locator('#ram-square [data-field=ram-range-words]').waitFor();
  assert.match((await page.locator('#ram-square [data-field=ram-range-words]').textContent())!, /0x4000_0000.*0x4040_0000/);
  assert.equal(await page.evaluate(() => window.__ram?.pinned), 0);

  // Powered off: the window says why it shows nothing, and RAM isn't a link.
  await type(page, 'poweroff\n');
  await page.waitForFunction(() => document.body.dataset.state === 'off', null, { timeout: 180_000 });
  await page.locator('#ram-window [data-field=ram-why]').waitFor();
  assert.equal((await page.locator('#ram-window [data-field=ram-why]').textContent())!.trim(), t('machine:ram-source.notRunning'));
  assert.equal(await page.locator('#ram-square').count(), 0, 'the pinned square closed');
  assert.equal(await page.locator('[data-action=ram-open]').count(), 0);
  await page.locator('#ram-window [data-action=close]').click();
  assert.deepEqual(errors, []);
  await context.close();
}));
