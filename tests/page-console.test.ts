// The serial terminal's size (docs/devices.md "The serial console's size"; docs/frontend.md "The serial terminal"): on
// the Buildroot guest with the tests' agent end (`?agentstub`, web/app/run/dev-knobs.ts), 80×25 until an agent whose
// HELLO says CAP.CONSOLE; then the terminal fits its view, the page says its columns and rows (CONSOLE), and says them
// again when the window's size changes; when the agent's connection ends, it keeps the size last said (the guest's tty
// keeps it: it no longer fits, but shows what the guest was told), and so for an agent without it that comes next.
// A refit waits while a cursor position report's exchange is open (a program's restore of the row it was told).
// ~30 s.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { type Browser, type Page } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { CAP, encodeFrame, encodeHello, FRAME, FrameReader } from '../web/agent-frame.ts';
import { PAGE_QUERY } from './page-query.ts';

const IMAGES = new URL('../target/images/', import.meta.url);
const skip = !(existsSync(new URL('buildroot/rootfs.ext4', IMAGES)) && existsSync(new URL('linux/Image', IMAGES))) && 'SKIPPED: run images/build.sh';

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

/** The agent's end, played by the test: what the page sends is kept (and taken at once). */
const stub = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __agentStub: MessagePort; __stubGot: number[]; __stubConn: number };
    w.__stubGot = [];
    w.__stubConn = 0;
    w.__agentStub.onmessage = (e: MessageEvent<{ type: string; bytes?: Uint8Array; conn: number }>) => {
      if (e.data.type !== 'data' || !e.data.bytes || e.data.conn !== w.__stubConn) return;
      w.__stubGot.push(...e.data.bytes);
      w.__agentStub.postMessage({ type: 'taken', n: e.data.bytes.length, conn: e.data.conn });
    };
  });
/** The "agent" connects (`open`), or its connection ends. */
const openPort = (page: Page, open = true) =>
  page.evaluate((open) => {
    const w = window as unknown as { __agentStub: MessagePort; __stubConn: number; __stubGot: number[] };
    if (open) {
      w.__stubConn++;
      w.__stubGot = [];
    }
    w.__agentStub.postMessage({ type: 'open', open, conn: w.__stubConn });
  }, open);
/** The "agent" says HELLO with `caps`. */
const hello = (page: Page, caps: number) =>
  page.evaluate((b) => {
    const w = window as unknown as { __agentStub: MessagePort; __stubConn: number };
    w.__agentStub.postMessage({ type: 'data', bytes: new Uint8Array(b), conn: w.__stubConn });
  }, [...encodeFrame(FRAME.HELLO, encodeHello({ version: 1, caps }))]);
/** The CONSOLE frames the page has sent on this connection: [columns, rows] each. */
const consoles = async (page: Page) =>
  new FrameReader()
    .push(new Uint8Array(await page.evaluate(() => (window as unknown as { __stubGot: number[] }).__stubGot)))
    .filter((f) => f.type === FRAME.CONSOLE)
    .map((f) => {
      const v = new DataView(f.payload.buffer, f.payload.byteOffset);
      return [v.getUint16(0, true), v.getUint16(2, true)];
    });
/** The terminal's rows as xterm.js draws them, and whether it fits its box. */
const shown = (page: Page) =>
  page.evaluate(() => ({
    rows: document.querySelectorAll('.xterm-rows > div').length,
    size: document.getElementById('terminal')?.dataset.size,
    fit: document.getElementById('terminal')?.dataset.fit !== undefined,
  }));
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("the serial terminal: 80×25 without an agent that sets the guest's size; with one (CAP.CONSOLE) it fits its view and says its size, again at a resize; the size last said kept when the agent goes, and for an agent without it", { skip, timeout: 120_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${base}/web/app/?autostart=1&${PAGE_QUERY}machine=buildroot&view=terminal&agentstub`);
  await page.waitForFunction(() => document.body.dataset.state === 'running' && /# $/.test(`${document.querySelector('.xterm-rows')?.textContent?.trimEnd()} `), null, { timeout: 60_000, polling: 200 });
  await stub(page);
  assert.deepEqual(await shown(page), { rows: 25, size: '80x25', fit: false }, 'no agent: 80×25');
  // An agent that sets the serial console's size: the terminal fits the view, and its size is said.
  await openPort(page);
  await hello(page, CAP.TIME | CAP.CONSOLE);
  const [first] = await until(() => consoles(page), (c) => c.length > 0, 'CONSOLE at the HELLO');
  const [cols, rows] = first;
  assert.ok(cols > 80 && rows > 25, `a 1400×1000 window fits more than 80×25: ${cols}×${rows}`);
  assert.deepEqual(await shown(page), { rows, size: `${cols}x${rows}`, fit: true }, "the terminal's rows are the size said");
  // The terminal's own view has no frame, as the screen's has none: its cells start at the window's edge.
  const frame = await page.evaluate(() => {
    const s = document.querySelector('#terminal .xterm-screen')!.getBoundingClientRect();
    const st = getComputedStyle(document.getElementById('terminal')!);
    return { left: s.left, top: s.top, padding: st.padding, border: st.borderTopWidth };
  });
  assert.equal(frame.padding, '0px', `no padding in the terminal's own view: ${JSON.stringify(frame)}`);
  assert.equal(frame.border, '0px', `no border: ${JSON.stringify(frame)}`);
  assert.ok(frame.left === 0, `the cells at the window's left edge: ${JSON.stringify(frame)}`);
  // At every window height (a cell's worth, 1 px apart) the rows fitted are all inside the box: none clipped, no scrollbar.
  for (let h = 1000; h < 1020; h++) {
    await page.setViewportSize({ width: 1400, height: h });
    await page.waitForTimeout(80);
    const f = await page.evaluate(() => {
      const box = document.getElementById('terminal')!, view = document.getElementById('terminal-view')!;
      const s = box.querySelector('.xterm-screen')!.getBoundingClientRect(), b = box.getBoundingClientRect();
      return { over: s.bottom - (b.top + box.clientTop + box.clientHeight), scroll: view.scrollHeight - view.clientHeight, size: box.dataset.size };
    });
    assert.ok(f.over <= 0 && f.scroll <= 0, `at ${h} px the rows fit the box: ${JSON.stringify(f)}`);
  }
  await page.setViewportSize({ width: 1400, height: 1000 });
  if (process.env.WAARM64_CONSOLE_SHOT) await page.screenshot({ path: `${process.env.WAARM64_CONSOLE_SHOT}/console-fit.png` });
  // A smaller window: a smaller size, said once it settles.
  await page.setViewportSize({ width: 900, height: 600 });
  const c = await until(() => consoles(page), (c) => c.length > 1 && c.at(-1)![0] < cols && c.at(-1)![1] < rows, 'CONSOLE after the resize');
  const [cols2, rows2] = c.at(-1)!;
  const said = { rows: rows2, size: `${cols2}x${rows2}` };
  assert.deepEqual(await shown(page), { ...said, fit: true });
  assert.ok(cols2 >= 20 && rows2 >= 5, `${cols2}×${rows2}`);
  // The agent's connection ends: the guest's tty keeps the size said, so the terminal does too (no longer fitting).
  await openPort(page, false);
  await until(() => shown(page), (s) => !s.fit, 'the agent gone');
  await page.waitForTimeout(500);
  assert.deepEqual(await shown(page), { ...said, fit: false }, 'the size said kept when the agent goes');
  // A resize meanwhile changes nothing: nothing can tell the guest.
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.waitForTimeout(500);
  assert.deepEqual(await shown(page), { ...said, fit: false }, 'the size said kept at a resize without the agent');
  // An agent without CAP.CONSOLE: nothing said, the same size.
  await openPort(page);
  await hello(page, CAP.TIME);
  await page.waitForTimeout(1000);
  assert.deepEqual(await consoles(page), [], 'no CONSOLE to an agent without it');
  assert.deepEqual(await shown(page), { ...said, fit: false });
  // An agent with it again, the terminal hidden (the screen's view): the size it says is the one kept, not 80×25.
  await page.click('[data-view-button="screen"]');
  await openPort(page, false);
  await openPort(page);
  await hello(page, CAP.TIME | CAP.CONSOLE);
  await until(() => consoles(page), (c) => c.length > 0, 'CONSOLE at the HELLO, hidden');
  await page.waitForTimeout(500);
  assert.ok((await consoles(page)).every(([c, r]) => c === cols2 && r === rows2), `the hidden terminal says the size kept: ${JSON.stringify(await consoles(page))}`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("a cursor position report's row is still the cursor's when the program uses it: a refit (an agent's HELLO) waits until the report's exchange is over (systemd 257's size probe, #153)", { skip, timeout: 120_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${base}/web/app/?autostart=1&${PAGE_QUERY}machine=buildroot&view=terminal&agentstub`);
  await page.waitForFunction(() => document.body.dataset.state === 'running' && /# $/.test(`${document.querySelector('.xterm-rows')?.textContent?.trimEnd()} `), null, { timeout: 60_000, polling: 200 });
  await stub(page);
  await openPort(page);
  // A full screen and more (the scrollback a taller terminal pulls back into view).
  await page.locator('.xterm').click();
  await page.keyboard.type('i=0; while [ $i -lt 60 ]; do echo "old line $i of the boot"; i=$((i+1)); done\n', { delay: 5 });
  await page.waitForFunction(() => /old line 59 of the boot/.test(document.querySelector('.xterm-rows')?.textContent ?? ''), null, { timeout: 10_000, polling: 100 });
  assert.deepEqual(await shown(page), { rows: 25, size: '80x25', fit: false });
  // The agent says HELLO the moment the terminal reports its cursor's position: the terminal is to fit a taller view
  // while the program that asked (as systemd's executor does before a getty) has yet to move the cursor back.
  await page.evaluate((b) => {
    const w = window as unknown as { __agentStub: MessagePort; __stubConn: number };
    const post = MessagePort.prototype.postMessage;
    let said = false;
    MessagePort.prototype.postMessage = function (this: MessagePort, ...args: Parameters<typeof post>) {
      post.apply(this, args);
      const msg: unknown = args[0];
      if (!said && typeof msg === 'string' && /\x1b\[\d+;\d+R/.test(msg)) {
        said = true;
        post.call(w.__agentStub, { type: 'data', bytes: new Uint8Array(b), conn: w.__stubConn });
      }
    } as typeof post;
  }, [...encodeFrame(FRAME.HELLO, encodeHello({ version: 1, caps: CAP.TIME | CAP.CONSOLE }))]);
  // The program: asks where the cursor is, takes a moment (its read of the report, a loaded guest), moves it back there
  // and writes MARK (`\101`: its echo isn't the mark).
  await page.keyboard.type(`stty -icanon -echo; printf '\\033[6n'; IFS='[;' read -r -d R _ row col; sleep 0.5; printf '\\033[%s;1HM\\101RK\\n' "$row"; stty icanon echo\n`, { delay: 5 });
  await until(() => shown(page), (s) => s.fit && s.rows > 25, 'the terminal fitted after the HELLO');
  await page.waitForFunction(() => /MARK/.test(document.querySelector('.xterm-rows')?.textContent ?? ''), null, { timeout: 10_000, polling: 100 })
    .catch(async (e) => assert.fail(`${e}; the terminal shows: ${await page.evaluate(() => document.querySelector('.xterm-rows')?.textContent)}`));
  const rows = await page.evaluate(() => [...document.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent!.replace(/\s+$/, '')));
  const mark = rows.findIndex((r) => r.includes('MARK'));
  assert.equal(rows[mark], 'MARK', `the program's line where the cursor was, not over an older one: ${JSON.stringify(rows.slice(Math.max(0, mark - 3), mark + 3))}`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("Both's divider: the terminal keeps 80 columns beside the screen until the user drags it; then it fits its share (told to the guest), the keys move it, a double click restores the default, and it's remembered", { skip, timeout: 120_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${base}/web/app/?autostart=1&${PAGE_QUERY}machine=buildroot&view=both&agentstub`);
  await page.waitForFunction(() => document.body.dataset.state === 'running' && /# $/.test(`${document.querySelector('.xterm-rows')?.textContent?.trimEnd()} `), null, { timeout: 60_000, polling: 200 });
  await stub(page);
  await openPort(page);
  await hello(page, CAP.TIME | CAP.CONSOLE);
  await until(() => consoles(page), (c) => c.length > 0, 'CONSOLE at the HELLO');
  const cols = async () => Number((await shown(page)).size?.split('x')[0]);
  assert.equal(await cols(), 80, 'the default layout: 80 columns beside the screen');
  const screenW = () => page.evaluate(() => document.getElementById('screen-view')!.getBoundingClientRect().width);
  const before = await screenW();
  // Dragged 300 px toward the screen: the terminal fits its new share, wider, and says it.
  const d = (await page.locator('#view-divider').boundingBox())!;
  await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
  await page.mouse.down();
  await page.mouse.move(d.x + d.width / 2 - 150, d.y + d.height / 2, { steps: 5 });
  await page.mouse.move(d.x + d.width / 2 - 300, d.y + d.height / 2, { steps: 5 });
  await page.mouse.up();
  // The drag's last fit runs at a frame and is said once it has held 150 ms: under load, a width read as soon as it
  // passes 100 can be one from mid-drag. Taken once the terminal shows what it last said, the same 500 ms later.
  const settled = async () => {
    const [c, said] = [await cols(), (await consoles(page)).at(-1)![0]];
    return c === said ? c : -1;
  };
  let wide = await until(settled, (c) => c > 100, 'the terminal wider after the drag, and the new size said');
  for (;;) {
    await page.waitForTimeout(500);
    const again = await until(settled, (c) => c > 100, 'the size after the drag settled');
    if (again === wide) break;
    wide = again;
  }
  assert.ok((await screenW()) < before - 250, "the screen's room smaller by the drag");
  const saved = () => page.evaluate(() => (JSON.parse(localStorage.getItem('waarm64.settings') ?? '{}') as { split?: { across?: number } }).split?.across);
  assert.ok((await saved()) !== undefined, 'the share remembered');
  // The arrow keys: right gives the screen more.
  await page.locator('#view-divider').focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
  await until(cols, (c) => c < wide, 'narrower after ArrowRight');
  await page.waitForTimeout(800); // the five presses' refits settled
  // An agent's new connection doesn't move it: the same share, the same size.
  const kept = await cols();
  await openPort(page, false);
  await openPort(page);
  await hello(page, CAP.TIME | CAP.CONSOLE);
  await page.waitForTimeout(800);
  assert.equal(await cols(), kept, 'the HELLO leaves the share as it is');
  // A double click: the default layout again.
  await page.locator('#view-divider').dblclick();
  await until(cols, (c) => c === 80, '80 columns again after the double click');
  assert.equal(await saved(), undefined, 'the default remembered');
  assert.deepEqual(errors, []);
  await ctx.close();
});
