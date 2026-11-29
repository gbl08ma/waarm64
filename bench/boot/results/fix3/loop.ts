// FIX loop 3 (#286): the core's 404 section of "the page says what's wrong" repeated N times in one long-lived browser
// (as the whole file has one), each page closed with a bound; prints a line an iteration.
// node bench/boot/results/fix3/loop.ts <n> (loops.sh runs copies of it)
import { chromium, type Page } from 'playwright-core';
import { startServer } from '../../../../tools/serve.ts';

const n = Number(process.argv[2] ?? 20);
const server = await startServer();
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium' });
const settled = (page: Page, ms = 30_000, from?: string) =>
  page.waitForFunction((from) => document.body.dataset.state !== from && ['running', 'failed', 'crashed', 'idle', 'off'].includes(document.body.dataset.state!), from, { timeout: ms, polling: 50 })
    .then(() => page.evaluate(() => document.body.dataset.state));
const bounded = async <T>(what: string, p: Promise<T>, ms = 20_000) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t0 = performance.now();
  const r = await Promise.race([p, new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), ms); })]);
  clearTimeout(timer);
  if (r === 'late') { console.log(`STALL ${what} past ${ms} ms`); process.exit(3); }
  return [r, performance.now() - t0] as const;
};
let ctx = await browser.newContext();
for (let i = 0; i < n; i++) {
  const t0 = performance.now();
  const [page, tNew] = await bounded('newPage', ctx.newPage());
  await bounded('route', page.route('**/waarm64_core.wasm', (r) => r.fulfill({ status: 404 })));
  await page.goto(`${base}/web/app/?autostart=1&machine=buildroot&ncpus=1`);
  const s1 = await settled(page);
  await page.unroute('**/waarm64_core.wasm');
  await page.locator('#message-actions button').click();
  const s2 = await settled(page, 30_000, 'failed');
  const [, tClose] = await bounded('close', page.close());
  console.log(`${i} ${s1} ${s2} newPage ${tNew.toFixed(0)} close ${tClose.toFixed(0)} all ${(performance.now() - t0).toFixed(0)} ms`);
  if (i % 4 === 3) { await ctx.close(); ctx = await browser.newContext(); }
}
await browser.close();
server.close();
process.exit(0);
