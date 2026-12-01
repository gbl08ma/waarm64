// The demo store's Chromium tests without a guest (tests/page-demos.test.ts, the smoke set's cheap cases;
// tests/page-demos-tour.test.ts, the slower ones: heavy in the machines' and the page's areas): the machine worker a
// stand-in that records each start (tests/demo-fixture.ts), and our store (disks.waarm64.com) and another answered by
// the test with a demo whose template is made on the page in a fresh profile (and a second demo of it, for the list).
import { createHash } from 'node:crypto';
import { after, before } from 'node:test';
import { type Browser, type BrowserContext, type Page, type Route } from 'playwright-core';
import { chromium } from '../tools/chromium.ts';
import { startServer } from '../tools/serve.ts';
import { makeTemplate, standIn, type Start } from './demo-fixture.ts';

export const OURS = 'https://disks.waarm64.com';
export const OTHER = 'https://other.example';
/** A 1×1 PNG, the cards' thumbnail. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const CORS = { 'Access-Control-Allow-Origin': '*' };
/** A window of one column (720 px and under): the list, then the chosen demo's pane alone. */
export const NARROW = { width: 720, height: 900 };

/** What the file's `before` made: the browser, the page's server, the demo's definition and its snapshot. */
export const env = {
  browser: undefined as unknown as Browser,
  base: '',
  snapshot: new Uint8Array(),
  /** The snapshot's one piece's hash. */
  piece: '',
  def: {} as Record<string, unknown>,
  /** A second demo in the stores (the same files under another id), for the list beside a demo's pane. */
  second: {} as Record<string, unknown>,
};

/** The server, the browser and the demo, made once for the file (its `before` and `after`). */
export function demoStore() {
  let close: (() => void) | undefined;
  before(async () => {
    const server = await startServer();
    close = () => server.close();
    env.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    env.browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
    const made = await makeTemplate(env.browser, env.base);
    env.snapshot = new Uint8Array(made.snapshot);
    env.piece = createHash('sha256').update(env.snapshot).digest('hex');
    // The snapshot's content id: its one piece's hash's (web/chunked.ts `contentId`).
    const snap = createHash('sha256').update(env.piece).digest('hex');
    const demo = { id: 'alpine-term', summary: 'A terminal.', thumbnail: 'alpine/thumb.png', download: env.snapshot.length, view: 'serial', snapshot: { manifest: 'alpine/snapshot.json', id: snap }, template: true };
    env.def = { ...made.def, version: 2, disks: made.def.disks.map((x) => ({ ...x, url: 'alpine/manifest.json' })), demo };
    env.second = { ...env.def, machine: { ...(env.def.machine as object), name: 'Alpine two' }, demo: { ...demo, id: 'alpine-two', summary: 'Another terminal.', template: false } };
  });
  after(async () => {
    await env.browser?.close();
    close?.();
  });
}

export type Site = { down?: boolean; gone?: boolean; diskGone?: boolean; cut?: boolean; requests: string[]; held?: Promise<void>; storeHeld?: Promise<boolean> };
/** A store with the demo (`down`: unreachable; `gone`: its snapshot 404s; `diskGone`: its disk's manifest 404s; `cut`: its piece's download fails). */
const site = (s: Site) => async (r: Route) => {
  const url = r.request().url();
  s.requests.push(url);
  const path = new URL(url).pathname;
  const { piece, snapshot, def, second } = env;
  if (s.down) return r.abort('connectionrefused');
  if (path === '/store.json' && s.storeHeld && !(await s.storeHeld)) return r.abort('connectionrefused').catch(() => undefined);
  if (path === `/pieces/${piece}.bin` && s.held) await s.held;
  if (path === '/store.json') return r.fulfill({ headers: CORS, json: { type: 'waarm64-store', version: 1, name: 'Another', demos: [def, second] } });
  if (path === '/alpine/manifest.json' && !s.diskGone) return r.fulfill({ headers: CORS, json: {} }); // there (Open my machine and a start check it)
  if (path === '/alpine/thumb.png') return r.fulfill({ headers: CORS, contentType: 'image/png', body: PNG });
  if (path === '/alpine/snapshot.json' && !s.gone)
    return r.fulfill({ headers: CORS, json: { format: 'waarm64-chunked-1', size: snapshot.length, piece: 2 << 20, pieces: '../pieces/{hash}.bin', hashes: [piece], id: (def.demo as { snapshot: { id: string } }).snapshot.id } });
  if (path === `/pieces/${piece}.bin`) return (s.cut ? r.abort('connectionreset') : r.fulfill({ headers: CORS, body: Buffer.from(snapshot) })).catch(() => undefined); // aborted by the page meanwhile
  return r.fulfill({ status: 404, headers: CORS });
};

/** A fresh profile's page with the stand-in worker and the stores answered. */
export async function visitor(s: Site = { requests: [] }, other: Site = { requests: [] }, live = false, viewport?: { width: number; height: number }): Promise<{ ctx: BrowserContext; page: Page; errors: string[] }> {
  const ctx = await env.browser.newContext(viewport ? { viewport } : {});
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('dialog', (d) => { errors.push(`asked: ${d.message()}`); void d.dismiss(); });
  await standIn(page, live);
  await ctx.route(`${OURS}/**`, site(s));
  await ctx.route(`${OTHER}/**`, site(other));
  return { ctx, page, errors };
}
export const ready = (page: Page) => page.waitForFunction(() => document.body.dataset.state === 'idle' || document.body.dataset.state === 'off', null, { timeout: 30_000, polling: 50 });
export const onPage = (page: Page) => page.evaluate(() => document.body.dataset.page);
export const starts = (page: Page) => page.evaluate(() => (window as unknown as { __starts: Start[] }).__starts);
export const machines = (page: Page) => page.evaluate(async () => {
  const { Store } = await import('/web/app/store.ts' as string);
  return ((await (await Store.open()).all('machines')) as { id: string; name: string; fromDemo?: object; restoreFirst?: string }[]);
});
export const text = (page: Page, sel: string) => page.locator(sel).innerText();
export const focused = (page: Page) => page.evaluate(() => { const a = document.activeElement; return a?.getAttribute('data-demo') ?? a?.tagName; });
