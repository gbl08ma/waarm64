// A save asked while a restore waits for the page's record (review/names-pause-suspend finding P1; docs/frontend.md
// "Snapshots"): the restored machine's vCPUs wait for the page's answer to `loaded` (`recorded`), so the guest writes
// nothing before the restore is recorded. Snapshot and Suspend are enabled once the worker says `running`, which comes
// before that answer: a save there paused and resumed the VM, which started its vCPUs before the record. On Buildroot,
// the page's `recorded` held (the machine worker's messages watched): a Snapshot asked meanwhile waits for the run, and
// is saved once the answer went.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type Browser, type Page } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { PAGE_QUERY } from './page-query.ts';
import { answerAsks } from './page-ask.ts';

const IMAGES = new URL('../target/images/', import.meta.url);
const skip = !(existsSync(new URL('buildroot/rootfs.ext4', IMAGES)) && existsSync(new URL('linux/Image', IMAGES))) && 'SKIPPED: run images/build.sh';

let browser: Browser;
let base: string;
let close: () => void;
let dir: string;
before(async () => {
  if (skip) return;
  const server = await startServer();
  close = () => server.close();
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  dir = mkdtempSync(join(tmpdir(), 'waarm64-save-before-run-'));
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
});
after(async () => { await browser?.close(); close?.(); if (dir) rmSync(dir, { recursive: true }); });

const QUERY = `${PAGE_QUERY}machine=buildroot&ncpus=1&view=terminal`;
type Watch = { __hold: boolean; __held: (() => void)[]; __got: string[] };
const state = (page: Page, s: string, ms = 60_000) =>
  page.waitForFunction((s) => document.body.dataset.state === s, s, { timeout: ms, polling: 100 })
    .catch(async (e) => assert.fail(`${e}; the state is ${await page.evaluate(() => `${document.body.dataset.state}: ${document.getElementById('message-text')?.textContent}`)}`));
const got = (page: Page) => page.evaluate(() => (window as unknown as Watch).__got.slice());

test("a snapshot asked before a restore is recorded waits for the machine's run: nothing saved until the page's answer", { skip, timeout: 240_000 }, async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => {
    (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = undefined;
    const w = window as unknown as Watch;
    w.__hold = false;
    w.__held = [];
    w.__got = [];
    // The page's `recorded` held while `__hold`; the machine worker's messages' types noted.
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, m: unknown, ...rest: [StructuredSerializeOptions?]) {
      if (w.__hold && (m as { type?: string } | null)?.type === 'recorded') {
        w.__held.push(() => post.call(this, m, ...rest));
        return;
      }
      post.call(this, m, ...rest);
    } as typeof Worker.prototype.postMessage;
    const W = Worker;
    window.Worker = class extends W {
      constructor(url: string | URL, o?: WorkerOptions) {
        super(url, o);
        this.addEventListener('message', (e: MessageEvent<{ type?: string } | null>) => {
          if (typeof e.data?.type === 'string') w.__got.push(e.data.type);
        });
      }
    };
  });
  await answerAsks(page);
  await page.goto(`${base}/web/app/?autostart=1&${QUERY}`);
  await state(page, 'running');
  await page.waitForFunction(() => /# $/.test(`${document.querySelector('.xterm-rows')?.textContent?.trimEnd()} `), null, { timeout: 60_000, polling: 200 });
  const file = join(dir, 'booted.waarm64snap');
  const [first] = await Promise.all([page.waitForEvent('download', { timeout: 120_000 }), page.locator('#save-snapshot').click()]);
  await first.saveAs(file);
  await state(page, 'running');

  // The restore, its record's answer held: the worker said `running` and `loaded`, and waits.
  await page.evaluate(() => { const w = window as unknown as Watch; w.__hold = true; w.__got.length = 0; });
  await page.setInputFiles('#load-snapshot-input', file);
  await page.waitForFunction(() => (window as unknown as Watch).__held.length === 1 && document.body.dataset.state === 'running', null, { timeout: 60_000, polling: 50 });
  assert.ok((await got(page)).includes('loaded'), 'the worker said `loaded`');

  const download = page.waitForEvent('download', { timeout: 120_000 });
  await page.locator('#save-snapshot').click();
  // Nothing is to happen until the answer: a fixed settle before checking that nothing did (docs/testing.md).
  await new Promise((r) => setTimeout(r, 3000));
  const early = (await got(page)).filter((t) => t.startsWith('snapshot-'));
  assert.deepEqual(early, [], 'the save waits for the run: no progress, no chunk before the restore is recorded');

  await page.evaluate(() => { const w = window as unknown as Watch; w.__hold = false; for (const f of w.__held.splice(0)) f(); });
  await (await download).saveAs(join(dir, 'after.waarm64snap'));
  const after = await got(page);
  assert.ok(after.includes('snapshot-done'), 'saved once the answer went');
  await state(page, 'running');
  await context.close();
});
