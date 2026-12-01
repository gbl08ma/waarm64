// A template's owed renewal kept through a save (docs/devices.md "A template's identity"; #154, #268): on Buildroot
// with the tests' agent end (`?agentstub`, web/app/run/dev-knobs.ts), a template restored, then saved before its agent
// renewed the guest's identity (no HELLO yet: a visitor's Suspend in the restore's first second, a snapshot taken
// meanwhile). The save carries the template's flag (its restore renews), the suspended copy's resume sends RENEW at
// the agent's HELLO; once RENEWED came, a save is the guest's own (no flag). A boot before RENEWED owes RENEW too.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, openAsBlob, readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type Browser, type Page } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { CAP, encodeFrame, encodeHello, FRAME, FrameReader, RENEWED, type Frame } from '../web/agent-frame.ts';
import { pageCaps } from '../web/app/agent-link.ts';
import { asTemplate, openSnapshot } from '../web/snapshot-file.ts';
import { storedCodec } from './snapshot-codecs.ts';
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
  dir = mkdtempSync(join(tmpdir(), 'waarm64-renew-'));
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
});
after(async () => { await browser?.close(); close?.(); if (dir) rmSync(dir, { recursive: true }); });

const QUERY = `${PAGE_QUERY}machine=buildroot&ncpus=1&view=terminal&agentstub`;
const state = (page: Page, s: string, ms = 60_000) =>
  page.waitForFunction((s) => document.body.dataset.state === s, s, { timeout: ms, polling: 100 })
    .catch(async (e) => assert.fail(`${e}; the state is ${await page.evaluate(() => `${document.body.dataset.state}: ${document.getElementById('message-text')?.textContent}`)}`));
/** The agent's device end, played by the test: the bytes the page sends collected (and taken at once). */
const stub = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { __agentStub: MessagePort; __stubGot: number[]; __stubConn: number };
  w.__stubGot = [];
  w.__stubConn = 0;
  w.__agentStub.onmessage = (e: MessageEvent<{ type: string; bytes?: Uint8Array; conn: number }>) => {
    if (e.data.type !== 'data' || !e.data.bytes || e.data.conn !== w.__stubConn) return;
    w.__stubGot.push(...e.data.bytes);
    w.__agentStub.postMessage({ type: 'taken', n: e.data.bytes.length, conn: e.data.conn });
  };
});
const openPort = (page: Page) => page.evaluate(() => { const w = window as unknown as { __agentStub: MessagePort; __stubConn: number }; w.__stubConn++; w.__agentStub.postMessage({ type: 'open', open: true, conn: w.__stubConn }); });
const guestWrites = (page: Page, bytes: Uint8Array) => page.evaluate((b) => { const w = window as unknown as { __agentStub: MessagePort; __stubConn: number }; w.__agentStub.postMessage({ type: 'data', bytes: new Uint8Array(b), conn: w.__stubConn }); }, [...bytes]);
async function guestReads(page: Page, n: number): Promise<Frame[]> {
  await page.waitForFunction((n) => (window as unknown as { __stubGot: number[] }).__stubGot.length >= n, n, { timeout: 10_000, polling: 50 })
    .catch(async () => assert.fail(`the agent's end got ${await page.evaluate(() => (window as unknown as { __stubGot: number[] }).__stubGot.length)} bytes, not ${n}`));
  return new FrameReader().push(new Uint8Array(await page.evaluate((n) => (window as unknown as { __stubGot: number[] }).__stubGot.splice(0, n), n)));
}
const PAGE_HELLO = encodeFrame(FRAME.HELLO, encodeHello({ version: 1, caps: pageCaps(false) })).length;
const RENEW_FRAME = encodeFrame(FRAME.RENEW, new Uint8Array(64)).length;

/** Save snapshot as a download, kept in `name`: its header's `template`. */
async function save(page: Page, name: string) {
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 120_000 }).catch(async (e) => assert.fail(`${name}: ${e}; the state is ${await page.evaluate(() => `${document.body.dataset.state}: ${document.getElementById('message-text')?.textContent}`)}`)),
    page.locator('#save-snapshot').click(),
  ]);
  const file = join(dir, name);
  await download.saveAs(file);
  await state(page, 'running');
  return { file, template: (await openSnapshot(new Blob([readFileSync(file)]), { codec: storedCodec })).header.template };
}
async function fresh() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => { (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = undefined; });
  await answerAsks(page);
  return { context, page };
}

/** The template, made once: Buildroot booted, saved, flagged (tools/snapshot-template.ts's way). */
let made: Promise<string> | undefined;
const templateFile = () => (made ??= (async () => {
  const a = await fresh();
  await a.page.goto(`${base}/web/app/?autostart=1&${QUERY}`);
  await state(a.page, 'running');
  await a.page.waitForFunction(() => /# $/.test(`${document.querySelector('.xterm-rows')?.textContent?.trimEnd()} `), null, { timeout: 60_000, polling: 200 });
  const plain = await save(a.page, 'plain.waarm64snap');
  assert.equal(plain.template, undefined, 'the page never flags a snapshot of its own');
  await a.context.close();
  const template = join(dir, 'template.waarm64snap');
  await writeFile(template, (await asTemplate(await openAsBlob(plain.file))).stream());
  return template;
})());

/** A visitor's page with the template restored; its agent hasn't said HELLO yet: RENEW owed. */
async function restored() {
  const template = await templateFile();
  const b = await fresh();
  await b.page.goto(`${base}/web/app/?autostart=1&${QUERY}`);
  await state(b.page, 'running');
  // The first boot's stub is cleared first: the restored run sets its own (`running` and a stub before the restore began
  // let the save below go to the run the restore then replaced, which drops it without a download: #338).
  await b.page.evaluate(() => { (window as unknown as { __agentStub?: MessagePort }).__agentStub = undefined; });
  await b.page.setInputFiles('#load-snapshot-input', template);
  await b.page.waitForFunction(() => !!(window as unknown as { __agentStub?: MessagePort }).__agentStub && document.body.dataset.state === 'running', null, { timeout: 60_000, polling: 100 });
  return b;
}

test("a template saved or suspended before its agent renewed it keeps the renewal owed: the save flagged, the resume's RENEW at the HELLO; after RENEWED, the guest's own", { skip, timeout: 240_000 }, async () => {
  const b = await restored();
  const early = await save(b.page, 'early.waarm64snap');
  assert.equal(early.template, true, 'a snapshot taken while RENEW is owed is a template still');

  // Suspend, still owed; Start resumes it, and the agent's HELLO gets RENEW.
  await b.page.locator('#suspend').click();
  await state(b.page, 'suspended', 120_000);
  await b.page.locator('#restart').click();
  await state(b.page, 'running', 120_000);
  await stub(b.page);
  await openPort(b.page);
  assert.deepEqual((await guestReads(b.page, PAGE_HELLO)).map((f) => f.type), [FRAME.HELLO]);
  await guestWrites(b.page, encodeFrame(FRAME.HELLO, encodeHello({ version: 1, caps: CAP.RENEW })));
  assert.deepEqual((await guestReads(b.page, RENEW_FRAME)).map((f) => f.type), [FRAME.RENEW], "the resumed copy's renewal");
  await guestWrites(b.page, encodeFrame(FRAME.RENEWED, new Uint8Array([RENEWED.ENTROPY | RENEWED.MACHINE_ID, 0])));
  await b.page.waitForFunction(() => !!(window as unknown as { __agent?: { renewed?: unknown } }).__agent?.renewed, null, { timeout: 10_000, polling: 50 });

  // Renewed: a save is the guest's own.
  const late = await save(b.page, 'late.waarm64snap');
  assert.equal(late.template, undefined, 'after RENEWED, no flag');
  await b.context.close();
});

// Review template-gate-tidy-names 3: the renewal was owed by the restored run's link alone, so a boot before RENEWED
// (here Restart; the guest's own reboot, Off then Start alike) ran on with the template's identity, for good.
test('a template restored, then restarted before its agent renewed it: the boot owes RENEW, until RENEWED', { skip, timeout: 240_000 }, async () => {
  const b = await restored();
  await b.page.evaluate(() => { (window as unknown as { __agentStub?: MessagePort }).__agentStub = undefined; });
  await b.page.locator('#restart').click();
  await b.page.waitForFunction(() => !!(window as unknown as { __agentStub?: MessagePort }).__agentStub && document.body.dataset.state === 'running', null, { timeout: 120_000, polling: 100 });
  await stub(b.page);
  await openPort(b.page);
  assert.deepEqual((await guestReads(b.page, PAGE_HELLO)).map((f) => f.type), [FRAME.HELLO]);
  await guestWrites(b.page, encodeFrame(FRAME.HELLO, encodeHello({ version: 1, caps: CAP.RENEW })));
  assert.deepEqual((await guestReads(b.page, RENEW_FRAME)).map((f) => f.type), [FRAME.RENEW], "the boot's renewal");
  await guestWrites(b.page, encodeFrame(FRAME.RENEWED, new Uint8Array([RENEWED.ENTROPY | RENEWED.MACHINE_ID, 0])));
  await b.page.waitForFunction(() => !!(window as unknown as { __agent?: { renewed?: unknown } }).__agent?.renewed, null, { timeout: 10_000, polling: 50 });

  // Renewed: the next boot owes nothing.
  await b.page.evaluate(() => { (window as unknown as { __agentStub?: MessagePort }).__agentStub = undefined; });
  await b.page.locator('#restart').click();
  await b.page.waitForFunction(() => !!(window as unknown as { __agentStub?: MessagePort }).__agentStub && document.body.dataset.state === 'running', null, { timeout: 120_000, polling: 100 });
  assert.equal(await b.page.evaluate(() => (window as unknown as { __agent?: { owesRenew: boolean } }).__agent?.owesRenew), false, 'after RENEWED, a boot owes nothing');
  await b.context.close();
});
